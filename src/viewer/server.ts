/**
 * SessionDock 本地离线 Web 工作台 HTTP 服务端 (Offline Web Workbench HTTP Server)
 *
 * 核心路由与能力（v0.2.0）：
 * 1. 使用 Node 26 原生全局 `URLPattern` 分发路由：
 *    - `GET /`, `GET /index.html`：返回由 `scripts/build-viewer.ts` 构建的离线 `ui.html`
 *    - `GET /api/projects`：按精确项目分组聚合统计（支持 `q` / `agent` / `machine` / `since`），
 *      返回 `{ projects, totalSessions, facets, vaultDir }`
 *    - `GET /api/sessions`：支持 `q` / `agent` / `machine` / `project` / `projectExact` / `since` / `limit` / `offset`，
 *      返回 `{ sessions, total, offset, limit, facets, vaultDir }`
 *    - `GET /api/sessions/:agent/:id` 与 `GET /api/sessions/:id`：支持 `?agent=...&mode=...&maxChars=...`，
 *      跨 Agent 撞名返回 `409`，未命中返回 `404`，非法或路径穿越参数返回 `400`
 *    - `POST /api/sync`：异步触发带文件锁的 `syncVault`（支持 `pull`, `exportLocal`, `push`, `fullRescan`, `agents`）
 * 2. 安全中间件：
 *    - `Host` 白名单校验：仅放行 `127.0.0.1`、`localhost`、`[::1]` 及显式绑定的本地主机，阻断 DNS Rebinding（`403`）；
 *    - `POST /api/sync` CSRF 防护：拒绝跨站 `Origin` 与 `Sec-Fetch-Site: cross-site`（`403`），
 *      强制要求 `Content-Type` 以 `application/json` 开头（否则 `415`）。
 */

import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, loadConfig, resolveVaultDir } from '../config.ts';
import type { ConfigOverrides, ReadSessionMode } from '../types.ts';
import {
  listProjects,
  listSessionsPaged,
  readSession,
  searchSessionsPaged,
} from '../vault/store.ts';
import { syncVault } from '../vault/sync.ts';

const UI_HTML_PATH = fileURLToPath(new URL('./ui.html', import.meta.url));
const VALID_MODES = new Set<ReadSessionMode>(['full', 'compact', 'resume_pack', 'json']);
const MAX_BODY_BYTES = 1024 * 1024;

// 使用 Node 26 全局 URLPattern 定义所有 HTTP 路由模式
const ROUTE_ROOT = new URLPattern({ pathname: '/' });
const ROUTE_INDEX = new URLPattern({ pathname: '/index.html' });
const ROUTE_PROJECTS = new URLPattern({ pathname: '/api/projects' });
const ROUTE_SESSIONS = new URLPattern({ pathname: '/api/sessions' });
const ROUTE_SESSION_BY_AGENT_ID = new URLPattern({ pathname: '/api/sessions/:agent/:id' });
const ROUTE_SESSION_BY_ID = new URLPattern({ pathname: '/api/sessions/:id' });
const ROUTE_SYNC = new URLPattern({ pathname: '/api/sync' });

/** 创建 Viewer HTTP Server 的选项 */
export interface CreateViewerServerOptions {
  vaultDir?: string;
  configOverrides?: ConfigOverrides;
  /** 绑定主机名，会自动纳入 Host 白名单 */
  host?: string;
  /** 额外允许的 Host 白名单（不含端口） */
  allowedHosts?: string[];
}

/** 启动 Viewer HTTP Server 的选项 */
export interface StartViewerServerOptions extends CreateViewerServerOptions {
  port?: number;
}

/** 启动后返回的服务器实例与实际监听地址 */
export interface StartedViewerServer {
  server: http.Server;
  url: string;
  port: number;
}

interface HttpError extends Error {
  statusCode?: number;
}

function createHttpError(statusCode: number, message: string): HttpError {
  const err = new Error(message) as HttpError;
  err.statusCode = statusCode;
  return err;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

function buildAllowedHostSet(boundHost?: string, extraAllowed?: string[]): Set<string> {
  const set = new Set<string>(['127.0.0.1', 'localhost', '[::1]', '::1']);
  const candidates = [boundHost, ...(extraAllowed ?? [])];
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = raw.trim().toLowerCase();
    if (!norm || norm === '0.0.0.0' || norm === '::') continue;
    set.add(norm);
    if (norm.includes(':') && !norm.startsWith('[')) {
      set.add(`[${norm}]`);
    } else if (norm.startsWith('[') && norm.endsWith(']')) {
      set.add(norm.slice(1, -1));
    }
  }
  return set;
}

function extractHostHeaderHostname(hostHeader: string | undefined): string | null {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s@/\\]/.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const hostPart = trimmed.slice(0, closeIdx + 1).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) {
      return null;
    }
    return hostPart;
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return trimmed.toLowerCase();
  }
  const hostPart = trimmed.slice(0, colonIdx).toLowerCase();
  const portPart = trimmed.slice(colonIdx + 1);
  if (!hostPart || !/^\d+$/.test(portPart)) {
    return null;
  }
  return hostPart;
}

function isAllowedHostHeader(hostHeader: string | undefined, allowedHosts: Set<string>): boolean {
  const hostname = extractHostHeaderHostname(hostHeader);
  if (!hostname) return false;
  return allowedHosts.has(hostname);
}

/**
 * 校验状态变更请求（`POST /api/sync`）的 CSRF 与 Content-Type 约束。
 */
function validateMutationSecurity(req: IncomingMessage): void {
  const secFetchSiteRaw = req.headers['sec-fetch-site'];
  if (typeof secFetchSiteRaw === 'string' && secFetchSiteRaw.trim().length > 0) {
    const secFetchSite = secFetchSiteRaw.trim().toLowerCase();
    if (secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      throw createHttpError(
        403,
        `Forbidden: cross-site request blocked (Sec-Fetch-Site: ${secFetchSite}).`,
      );
    }
  }

  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    const rawOrigin = originHeader.trim();
    if (rawOrigin.toLowerCase() === 'null') {
      throw createHttpError(403, 'Forbidden: null Origin is not allowed.');
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawOrigin);
    } catch {
      throw createHttpError(403, 'Forbidden: invalid Origin header.');
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      throw createHttpError(403, 'Forbidden: unsupported Origin protocol.');
    }
    const reqHost = (req.headers.host || '').trim().toLowerCase();
    if (!reqHost || parsedOrigin.host.toLowerCase() !== reqHost) {
      throw createHttpError(
        403,
        `Forbidden: cross-origin request rejected (Origin "${parsedOrigin.origin}" does not match Host "${reqHost}").`,
      );
    }
  }

  const contentType = req.headers['content-type'];
  if (
    typeof contentType !== 'string' ||
    !/^application\/json(?:\s*;|$)/i.test(contentType.trim())
  ) {
    throw createHttpError(
      415,
      'Unsupported Media Type: Content-Type must start with application/json.',
    );
  }
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;

    req.on('data', (chunk: Buffer | string) => {
      if (rejected) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        rejected = true;
        reject(createHttpError(413, 'Request body exceeds 1 MB limit.'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(createHttpError(400, 'JSON body must be an object.'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reject(createHttpError(400, `Invalid JSON body: ${msg}`));
      }
    });

    req.on('error', (err) => {
      if (!rejected) {
        reject(err);
      }
    });
  });
}

function decodeSafeUrlSegment(rawSegment: string | undefined): string | null {
  if (!rawSegment) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.includes(':') ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('..') ||
    /[\x00-\x1f\x7f]/.test(decoded)
  ) {
    return null;
  }
  return decoded;
}

/**
 * 在 `URLPattern` 路径规范化前拦截 `/api/sessions/` 下的编码穿越段（如 `%2e%2e`、`%2f`），
 * 确保客户端明确获得 `400 Bad Request`。
 */
function hasUnsafeSessionSubpath(rawPathname: string): boolean {
  if (!rawPathname.startsWith('/api/sessions/')) {
    return false;
  }
  const rest = rawPathname.slice('/api/sessions/'.length);
  if (!rest) return true;
  const rawSegments = rest.split('/');
  if (rawSegments.length > 2) {
    return true;
  }
  for (const seg of rawSegments) {
    if (decodeSafeUrlSegment(seg) === null) {
      return true;
    }
  }
  return false;
}

function parsePositiveIntParam(
  raw: string | null,
  label: string,
  defaultValue: number,
  maxValue: number,
): number {
  if (raw === null || raw === '') {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    throw createHttpError(400, `Invalid ${label} "${raw}". Expected a positive integer.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw createHttpError(400, `Invalid ${label} "${raw}". Expected a positive integer.`);
  }
  return Math.min(parsed, maxValue);
}

function parseOptionalPositiveIntParam(
  raw: string | null,
  label: string,
  minValue: number,
  maxValue: number,
): number | undefined {
  if (raw === null || raw === '') {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw createHttpError(400, `Invalid ${label} "${raw}". Expected a positive integer.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < minValue || parsed > maxValue) {
    throw createHttpError(
      400,
      `Invalid ${label} "${raw}". Expected an integer between ${minValue} and ${maxValue}.`,
    );
  }
  return parsed;
}

function parseOffsetParam(raw: string | null): number {
  if (raw === null || raw === '') {
    return 0;
  }
  if (!/^\d+$/.test(raw)) {
    throw createHttpError(400, `Invalid offset "${raw}". Expected a non-negative integer.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw createHttpError(400, `Invalid offset "${raw}". Expected a non-negative integer.`);
  }
  return parsed;
}

/**
 * 创建提供 SessionDock 离线 Web 工作台页面与 JSON API 的 HTTP 服务器。
 */
export function createViewerServer(options: CreateViewerServerOptions = {}): http.Server {
  const { vaultDir, configOverrides, host, allowedHosts: extraAllowedHosts } = options;
  const allowedHosts = buildAllowedHostSet(host, extraAllowedHosts);

  const effectiveOverrides: ConfigOverrides = {
    ...(configOverrides ?? {}),
    ...(vaultDir ? { vaultDir: expandHome(vaultDir) } : {}),
  };

  function getVaultDir(): string {
    if (vaultDir) {
      return path.resolve(expandHome(vaultDir));
    }
    return path.resolve(resolveVaultDir(effectiveOverrides));
  }

  async function handleReadSessionRoute(
    res: ServerResponse,
    rawAgent: string | undefined,
    rawId: string | undefined,
    searchParams: URLSearchParams,
  ): Promise<void> {
    const id = decodeSafeUrlSegment(rawId);
    if (!id) {
      sendJson(res, 400, { error: 'Invalid session ID.' });
      return;
    }

    let agent: string | undefined;
    if (rawAgent !== undefined) {
      const decodedAgent = decodeSafeUrlSegment(rawAgent);
      if (!decodedAgent) {
        sendJson(res, 400, { error: 'Invalid agent segment.' });
        return;
      }
      agent = decodedAgent;
    } else {
      const queryAgent = searchParams.get('agent')?.trim();
      if (queryAgent) {
        const safeQueryAgent = decodeSafeUrlSegment(queryAgent);
        if (!safeQueryAgent) {
          sendJson(res, 400, { error: 'Invalid agent query parameter.' });
          return;
        }
        agent = safeQueryAgent;
      }
    }

    const modeRaw = searchParams.get('mode')?.trim() || 'full';
    if (!VALID_MODES.has(modeRaw as ReadSessionMode)) {
      sendJson(res, 400, {
        error: `Invalid mode "${modeRaw}". Expected one of: full, compact, resume_pack, json.`,
      });
      return;
    }
    const mode = modeRaw as ReadSessionMode;
    const maxChars = parseOptionalPositiveIntParam(
      searchParams.get('maxChars'),
      'maxChars',
      500,
      200_000,
    );

    const currentVaultDir = getVaultDir();
    let result;
    try {
      result = readSession(currentVaultDir, id, {
        agent,
        mode,
        ...(maxChars !== undefined ? { maxChars } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to read session';
      if (/ambiguous/i.test(msg)) {
        sendJson(res, 409, { error: msg });
      } else if (/not found|no session|enoent|missing/i.test(msg)) {
        sendJson(res, 404, { error: msg });
      } else if (/traversal|escape|invalid/i.test(msg)) {
        sendJson(res, 400, { error: msg });
      } else {
        sendJson(res, 500, { error: msg });
      }
      return;
    }

    const canonical = result.session;
    sendJson(res, 200, {
      session: {
        ...result.meta,
        id: canonical.id,
        agent: canonical.agent,
        title: canonical.title,
        machine: canonical.machine,
        project: canonical.project,
        created_at: canonical.createdAt,
        updated_at: canonical.updatedAt,
        turn_count: canonical.turnCount,
        ...(canonical.model ? { model: canonical.model } : {}),
        ...(canonical.git ? { git: canonical.git } : {}),
        relPath: result.relPath,
        mode: result.mode,
        content: result.content,
        turns: canonical.turns,
        artifacts: canonical.artifacts,
      },
    });
  }

  return http.createServer(async (req, res) => {
    try {
      // 安全中间件 1：校验 Host 白名单防御 DNS Rebinding
      if (!isAllowedHostHeader(req.headers.host, allowedHosts)) {
        sendJson(res, 403, {
          error: `Forbidden: Host "${req.headers.host ?? ''}" is not allowed.`,
        });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      const queryIdx = rawUrl.indexOf('?');
      const rawPathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);
      const urlObj = new URL(rawUrl, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (hasUnsafeSessionSubpath(rawPathname)) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        sendJson(res, 400, { error: 'Invalid session path or traversal sequence rejected.' });
        return;
      }

      // 路由 1：离线 HTML 查看器首页
      if (ROUTE_ROOT.test({ pathname }) || ROUTE_INDEX.test({ pathname })) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const html = await fs.promises.readFile(UI_HTML_PATH, 'utf8');
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendHtml(res, 200, html);
        return;
      }

      // 路由 2：按项目聚合分组目录 (`GET /api/projects`)
      if (ROUTE_PROJECTS.test({ pathname })) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const currentVaultDir = getVaultDir();
        const query = urlObj.searchParams.get('q')?.trim() || undefined;
        const agent = urlObj.searchParams.get('agent')?.trim() || undefined;
        const machine = urlObj.searchParams.get('machine')?.trim() || undefined;
        const since = urlObj.searchParams.get('since')?.trim() || undefined;

        if (!fs.existsSync(currentVaultDir)) {
          sendJson(res, 200, {
            projects: [],
            totalSessions: 0,
            facets: { agents: [], machines: [], projects: [] },
            vaultDir: currentVaultDir,
          });
          return;
        }

        const grouped = listProjects(currentVaultDir, {
          query,
          agent,
          machine,
          since,
        });
        sendJson(res, 200, {
          projects: grouped.projects,
          totalSessions: grouped.totalSessions,
          facets: grouped.facets,
          vaultDir: currentVaultDir,
        });
        return;
      }

      // 路由 3：会话分页列表与全文检索（同时支持 `project` 子串与 `projectExact` 精确路径匹配）
      if (ROUTE_SESSIONS.test({ pathname })) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const currentVaultDir = getVaultDir();
        const agent = urlObj.searchParams.get('agent')?.trim() || undefined;
        const machine = urlObj.searchParams.get('machine')?.trim() || undefined;
        const project = urlObj.searchParams.get('project')?.trim() || undefined;
        // 必须通过 has('projectExact') 判定，确保 ?projectExact=（空字符串）精确查询未归属项目的会话
        const projectExact = urlObj.searchParams.has('projectExact')
          ? (urlObj.searchParams.get('projectExact') ?? '').trim()
          : undefined;
        const since = urlObj.searchParams.get('since')?.trim() || undefined;
        const query = urlObj.searchParams.get('q')?.trim() || '';
        const limit = parsePositiveIntParam(urlObj.searchParams.get('limit'), 'limit', 100, 1000);
        const offset = parseOffsetParam(urlObj.searchParams.get('offset'));

        if (!fs.existsSync(currentVaultDir)) {
          sendJson(res, 200, {
            sessions: [],
            total: 0,
            offset,
            limit,
            facets: { agents: [], machines: [], projects: [] },
            vaultDir: currentVaultDir,
          });
          return;
        }

        if (query) {
          const paged = searchSessionsPaged(currentVaultDir, {
            query,
            agent,
            machine,
            project,
            projectExact,
            since,
            limit,
            offset,
          });
          sendJson(res, 200, {
            sessions: paged.results,
            total: paged.total,
            offset,
            limit,
            facets: paged.facets,
            vaultDir: currentVaultDir,
          });
          return;
        }

        const paged = listSessionsPaged(currentVaultDir, {
          agent,
          machine,
          project,
          projectExact,
          since,
          limit,
          offset,
        });
        sendJson(res, 200, {
          sessions: paged.sessions,
          total: paged.total,
          offset,
          limit,
          facets: paged.facets,
          vaultDir: currentVaultDir,
        });
        return;
      }

      // 路由 4：按 `:agent/:id` 读取会话（跨 Agent 消歧）
      const agentIdMatch = ROUTE_SESSION_BY_AGENT_ID.exec({ pathname: rawPathname });
      if (agentIdMatch) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        await handleReadSessionRoute(
          res,
          agentIdMatch.pathname.groups.agent,
          agentIdMatch.pathname.groups.id,
          urlObj.searchParams,
        );
        return;
      }

      // 路由 5：按 `:id`（可选 `?agent=`）读取会话
      const idMatch = ROUTE_SESSION_BY_ID.exec({ pathname: rawPathname });
      if (idMatch) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        await handleReadSessionRoute(
          res,
          undefined,
          idMatch.pathname.groups.id,
          urlObj.searchParams,
        );
        return;
      }

      // 路由 6：触发异步同步（受 Origin / Sec-Fetch-Site / Content-Type 防护）
      if (ROUTE_SYNC.test({ pathname })) {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        validateMutationSecurity(req);

        const body = await readJsonBody(req);
        for (const flag of ['pull', 'exportLocal', 'push', 'fullRescan'] as const) {
          if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
            sendJson(res, 400, { error: `Field "${flag}" must be a boolean.` });
            return;
          }
        }
        if (
          body.agents !== undefined &&
          (!Array.isArray(body.agents) ||
            body.agents.some((a) => typeof a !== 'string' || !a.trim()))
        ) {
          sendJson(res, 400, {
            error: 'Field "agents" must be an array of non-empty agent strings.',
          });
          return;
        }

        const config = loadConfig(effectiveOverrides);
        const summary = await syncVault(config, {
          pull: (body.pull as boolean | undefined) ?? true,
          exportLocal: (body.exportLocal as boolean | undefined) ?? true,
          push: (body.push as boolean | undefined) ?? false,
          fullRescan: (body.fullRescan as boolean | undefined) ?? false,
          agents: body.agents as string[] | undefined,
        });
        sendJson(res, 200, summary);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${pathname}` });
    } catch (err) {
      const status =
        err &&
        typeof err === 'object' &&
        'statusCode' in err &&
        typeof (err as HttpError).statusCode === 'number' &&
        Number.isInteger((err as HttpError).statusCode)
          ? (err as HttpError).statusCode!
          : 500;
      const msg = err instanceof Error ? err.message : 'Internal server error';
      sendJson(res, status, { error: msg });
    }
  });
}

/**
 * 启动 SessionDock HTTP 查看器服务并在监听就绪后返回地址与端口信息（支持 `port: 0` 随机端口）。
 */
export function startViewerServer(
  options: StartViewerServerOptions = {},
): Promise<StartedViewerServer> {
  const {
    port = 4789,
    host = '127.0.0.1',
    vaultDir,
    configOverrides,
    allowedHosts,
  } = options;

  const server = createViewerServer({ vaultDir, configOverrides, host, allowedHosts });

  return new Promise((resolve, reject) => {
    function onStartupError(err: Error): void {
      server.removeListener('listening', onListening);
      reject(err);
    }

    function onListening(): void {
      server.removeListener('error', onStartupError);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      const formattedHost = displayHost.includes(':') ? `[${displayHost}]` : displayHost;
      const url = `http://${formattedHost}:${actualPort}`;
      resolve({ server, url, port: actualPort });
    }

    server.once('error', onStartupError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
