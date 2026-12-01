/**
 * SessionDock — DSH 会话适配器 (DSH Multi-Frame Zstd Session Adapter)
 *
 * 扫描 `~/.dsh/sessions/<workspace-slug>/<session-id>/` 中的多帧 Zstd 会话流
 * （优先 `session.v4.jsonl.zstd`，回退 `session.jsonl.zstd`），绝不触碰
 * `.credentials.yaml` 或 `.anonymous-user-id` 等敏感凭据文件。
 *
 * v0.2.0 关键改进：
 * 1. `readCachedDshTitle` 同时检查 `storages/session_projcache/sessions/<id>.json`
 *    以及根目录 `session_projcache/sessions/<id>.json` 两种历史/新版布局；
 * 2. 解压多帧 Zstd 时启用 `{ allowTruncatedTail: true, onWarning }`，
 *    当 DSH 正在实时追加写入尾部帧时仍可安全挽救前面全部完整帧；
 * 3. 支持 `sourceCache` 增量指纹跳过与 `compareSessionFreshness` 去重。
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  AdapterCollectContext,
  AgentAdapter,
  AgentConfigEntry,
  SessionTurnInput,
} from '../types.ts';
import { decompressZstdMultiFrameText } from '../utils/zstd.ts';
import {
  buildFileFingerprint,
  compareSessionFreshness,
  createSessionRecord,
  extractTextBlocks,
  formatErrorMessage,
  normalizeProjectPath,
  normalizeTimestamp,
  parseJsonlLines,
  resolveAgentPaths,
  type AdapterSessionRecord,
} from './base.ts';

/**
 * 将 DSH 工作区目录 slug 解码为可读项目路径（例如 `--D-Code-study--` -> `D:/Code/study`）。
 */
export function decodeWorkspaceSlug(slug: string | null | undefined): string {
  if (!slug || typeof slug !== 'string') return '';
  const stripped = slug.replace(/^-+|-+$/g, '');
  if (!stripped) return '';
  const parts = stripped.split('-').filter(Boolean);
  if (parts.length === 0) return '';
  if (/^[A-Za-z]$/.test(parts[0]!)) {
    return parts.length === 1
      ? `${parts[0]!}:/`
      : `${parts[0]!}:/${parts.slice(1).join('/')}`;
  }
  return `/${parts.join('/')}`;
}

function getDshTitleCacheCandidates(
  dshDir: string,
  ids: readonly (string | undefined)[],
): string[] {
  const uniqueIds = new Set(
    ids
      .flatMap((id) => (id ? [id, id.replace(/^session-/, '')] : []))
      .filter((id): id is string => Boolean(id)),
  );
  const paths: string[] = [];
  for (const id of uniqueIds) {
    // 兼容新版 storages/session_projcache 与旧版/根级 session_projcache 两种路径
    paths.push(
      path.join(dshDir, 'storages', 'session_projcache', 'sessions', `${id}.json`),
      path.join(dshDir, 'session_projcache', 'sessions', `${id}.json`),
    );
  }
  return paths;
}

function readCachedDshTitle(dshDir: string, sessionId: string, dirName: string): string {
  const cachePaths = getDshTitleCacheCandidates(dshDir, [sessionId, dirName]);
  for (const cachePath of cachePaths) {
    if (!fs.existsSync(cachePath)) continue;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') continue;
      const root = parsed as Record<string, unknown>;
      const record = root.record as Record<string, unknown> | undefined;
      const rows = record?.rows as Record<string, unknown> | undefined;
      const rawTitle = rows?.title;

      if (typeof rawTitle === 'string' && rawTitle.trim()) {
        return rawTitle.trim();
      }
      if (rawTitle && typeof rawTitle === 'object') {
        const titleObj = rawTitle as Record<string, unknown>;
        if (typeof titleObj.val === 'string' && titleObj.val.trim()) {
          return titleObj.val.trim();
        }
        if (typeof titleObj.title === 'string' && titleObj.title.trim()) {
          return titleObj.title.trim();
        }
      }
    } catch {
      // 损坏的标题缓存文件直接忽略，继续尝试下一个候选位置
    }
  }
  return '';
}

function shouldSkipDshEvent(type: unknown): boolean {
  if (typeof type !== 'string' || !type) return true;
  if (type.endsWith('/chunk') || type.endsWith('-chunks')) return true;
  if (type === 'tool/result') return true;
  if (type.startsWith('request/') || type.startsWith('agent/inbox/')) return true;
  return false;
}

function extractDshAssistantContent(message: unknown): { text: string; tools: string[] } {
  if (!message || typeof message !== 'object') {
    return { text: '', tools: [] };
  }
  const content = (message as Record<string, unknown>).content;
  if (typeof content === 'string') {
    return { text: content.trim(), tools: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', tools: [] };
  }
  const texts: string[] = [];
  const tools: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'reasoning') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      texts.push(b.text.trim());
    } else if (b.type === 'tool-call') {
      const toolName = b.name ?? b.toolName;
      if (toolName) tools.push(String(toolName));
    }
  }
  return { text: texts.join('\n\n').trim(), tools };
}

function parseDshSessionDir({
  dshDir,
  workspaceSlug,
  dirName,
  zstdPath,
  machine,
  warnings,
}: {
  dshDir: string;
  workspaceSlug: string;
  dirName: string;
  zstdPath: string;
  machine: string;
  warnings: string[];
}): AdapterSessionRecord | null {
  const compressed = fs.readFileSync(zstdPath);
  // 允许尾部截断帧优雅挽救，防止 DSH 正在写盘时整份会话解析失败
  const decompressedText = decompressZstdMultiFrameText(compressed, {
    allowTruncatedTail: true,
    onWarning: (msg) => warnings.push(`dsh:${zstdPath}: ${msg}`),
  });
  const events = parseJsonlLines(decompressedText, zstdPath, warnings);

  let sessionId = dirName;
  let createdAt = '';
  let updatedAt = '';
  let cwd = '';
  let title = '';
  let model = '';

  const turns: SessionTurnInput[] = [];
  let pendingTools: string[] = [];
  let pendingToolTs = '';

  const flushPendingTools = (): void => {
    if (pendingTools.length > 0) {
      turns.push({
        role: 'assistant',
        timestamp: pendingToolTs,
        text: '',
        tools: pendingTools,
      });
      pendingTools = [];
      pendingToolTs = '';
    }
  };

  for (const ev of events) {
    const type = ev.type;
    if (shouldSkipDshEvent(type)) continue;

    const rawEvTs = ev.time ?? ev.timestamp;
    const evTs = normalizeTimestamp(rawEvTs);
    if (evTs) {
      if (!createdAt) createdAt = evTs;
      updatedAt = evTs;
    }

    if (type === 'session') {
      if (ev.id) sessionId = String(ev.id);
      if (ev.createdAt !== undefined) {
        const norm = normalizeTimestamp(ev.createdAt);
        if (norm) createdAt = norm;
      }
      if (typeof ev.cwd === 'string' && ev.cwd.trim()) {
        cwd = ev.cwd;
      }
      continue;
    }

    const data =
      ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : undefined;

    if (type === 'session/title') {
      const rawTitle = data?.title;
      const cand =
        typeof rawTitle === 'string'
          ? rawTitle
          : rawTitle && typeof rawTitle === 'object'
            ? (rawTitle as Record<string, unknown>).val
            : undefined;
      if (cand !== undefined && cand !== null && String(cand).trim()) {
        title = String(cand).trim();
      }
      continue;
    }

    if (type === 'user/message') {
      flushPendingTools();
      const userText = extractTextBlocks(data?.content, ['text']).trim();
      if (userText) {
        turns.push({
          role: 'user',
          timestamp: evTs,
          text: userText,
          tools: [],
        });
      }
      continue;
    }

    if (type === 'assistant/message') {
      const msg = data?.message ?? data;
      if (!model && typeof data?.model === 'string' && data.model.trim()) {
        model = data.model.trim();
      }
      const { text, tools } = extractDshAssistantContent(msg);
      if (tools.length > 0) {
        pendingTools.push(...tools);
        if (!pendingToolTs && evTs) pendingToolTs = evTs;
      }
      if (text) {
        turns.push({
          role: 'assistant',
          timestamp: evTs || pendingToolTs,
          text,
          tools: pendingTools,
        });
        pendingTools = [];
        pendingToolTs = '';
      }
    }
  }

  flushPendingTools();

  if (turns.length === 0) {
    return null;
  }

  if (!title) {
    title = readCachedDshTitle(dshDir, sessionId, dirName);
  }

  const project = normalizeProjectPath(cwd) || decodeWorkspaceSlug(workspaceSlug);

  return createSessionRecord({
    id: sessionId,
    agent: 'dsh',
    title,
    machine,
    project,
    createdAt,
    updatedAt,
    turns,
    model,
    sourcePath: zstdPath,
  });
}

/** DSH 会话适配器实例 */
export const dshAdapter = {
  name: 'dsh',
  displayName: 'DSH',
  defaultPaths: ['~/.dsh'],

  collectSessions(
    agentConfig: Partial<AgentConfigEntry> | undefined,
    context: Partial<AdapterCollectContext> = {},
  ): AdapterSessionRecord[] {
    const machine = context.machine ?? '';
    const warnings = context.warnings ?? [];
    const { sourceCache, fullRescan = false, onSkippedUnchanged } = context;

    const roots = resolveAgentPaths(agentConfig, dshAdapter.defaultPaths);
    const byId = new Map<string, AdapterSessionRecord>();

    for (const root of roots) {
      if (!fs.existsSync(root)) continue;

      // 同时支持配置 `~/.dsh` 或直接配置 `~/.dsh/sessions`
      const isSessionsDir = path.basename(root).toLowerCase() === 'sessions';
      const dshDir = isSessionsDir ? path.dirname(root) : root;
      const sessionsRoot = isSessionsDir ? root : path.join(root, 'sessions');
      if (!fs.existsSync(sessionsRoot)) continue;

      let workspaceDirs: fs.Dirent[];
      try {
        workspaceDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      } catch (err) {
        warnings.push(
          `dsh:${sessionsRoot}: failed to read sessions (${formatErrorMessage(err)})`,
        );
        continue;
      }

      for (const wsEntry of workspaceDirs) {
        if (!wsEntry.isDirectory()) continue;
        const wsPath = path.join(sessionsRoot, wsEntry.name);
        let sessionDirs: fs.Dirent[];
        try {
          sessionDirs = fs.readdirSync(wsPath, { withFileTypes: true });
        } catch (err) {
          warnings.push(
            `dsh:${wsPath}: failed to read workspace (${formatErrorMessage(err)})`,
          );
          continue;
        }

        for (const sEntry of sessionDirs) {
          if (!sEntry.isDirectory()) continue;
          const sessionDir = path.join(wsPath, sEntry.name);
          const v4Path = path.join(sessionDir, 'session.v4.jsonl.zstd');
          const v1Path = path.join(sessionDir, 'session.jsonl.zstd');
          const zstdPath = fs.existsSync(v4Path)
            ? v4Path
            : fs.existsSync(v1Path)
              ? v1Path
              : null;
          if (!zstdPath) continue;

          try {
            // 将实际存在的标题缓存文件也纳入指纹，确保 DSH 异步写入标题缓存时可触发增量刷新
            const existingTitleCaches = getDshTitleCacheCandidates(dshDir, [sEntry.name]).filter(
              (p) => fs.existsSync(p),
            );
            const fingerprint = buildFileFingerprint([zstdPath, ...existingTitleCaches]);

            if (!fullRescan && sourceCache) {
              const cached = sourceCache.get(zstdPath);
              if (cached && cached.fingerprint === fingerprint) {
                onSkippedUnchanged?.();
                continue;
              }
            }

            const session = parseDshSessionDir({
              dshDir,
              workspaceSlug: wsEntry.name,
              dirName: sEntry.name,
              zstdPath,
              machine,
              warnings,
            });
            if (!session) continue;

            sourceCache?.set(zstdPath, {
              agent: 'dsh',
              sessionId: session.id,
              fingerprint,
              updatedAt: session.updatedAt,
            });

            const prev = byId.get(session.id);
            if (!prev || compareSessionFreshness(session, prev) > 0) {
              byId.set(session.id, session);
            }
          } catch (err) {
            warnings.push(`dsh:${sessionDir}: ${formatErrorMessage(err)}`);
          }
        }
      }
    }

    return [...byId.values()];
  },
} satisfies AgentAdapter;
