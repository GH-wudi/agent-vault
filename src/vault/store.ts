/**
 * SessionDock 会话存储与检索门面模块 (Canonical JSON Store & Read/Search/Projects API)
 *
 * 架构职责（v0.2.0）：
 * 1. 以规范化 JSON (`schemaVersion: 2`) 作为磁盘权威存储格式，存放于
 *    `sessions/<sanitizeId(agent)>/<YYYY-MM>/<sanitizeId(id)>.json`；
 * 2. 写入时通过 SQLite `VaultDb` 按精确 `(agent, id)` 主键查找，彻底修复旧版 `safeKey`
 *    导致不同原始 ID 互相覆盖的缺陷；当两个不同原始 ID 清洗后路径撞车时，自动附加
 *    确定性 6 位 SHA-256 后缀，保证跨机文件名稳定；
 * 3. 写入后直接 `upsertSessionRow` 更新本地 SQLite + FTS5，无需全盘重扫，也不再生成
 *    纳入 Git 的 `index.json` / `README.md`；
 * 4. 完整兼容读取与迁移旧版 v0.1 `.md` 会话文件；提供 `listProjects()` 项目分组聚合、
 *    `projectExact` 精确筛选、带跨 Agent 撞名保护与防路径穿越校验的 `readSession()`；
 * 5. 在规范化、读取与存量批量清洗 (`cleanDshSessionsInVault`) 中移除 DSH 思考过程与系统注入消息，
 *    并提供 `pruneSubagentNoise()` 清理内部子代理 / Swarm Worker 无用户输入噪声会话。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CanonicalSession,
  ProjectGroupSummary,
  ReadSessionMode,
  ReadSessionResult,
  SearchResultRow,
  SessionArtifact,
  SessionGitContext,
  SessionIndexRow,
  SessionInput,
  SessionTurn,
  VaultFacets,
  WriteSessionsResult,
} from '../types.ts';
import { assertInsideBase, atomicWriteFileSync } from '../utils/fs.ts';
import { areTurnsEqual, cleanDshTurns } from '../utils/dsh-clean.ts';
import {
  buildCompactContent,
  buildResumePack,
  computeSourceHash,
  parseSessionMarkdown,
  sanitizeId,
  sessionToMarkdown,
} from '../utils/markdown.ts';
import { redactSecrets } from '../utils/redact.ts';
import {
  buildUpsertRowFromCanonical,
  getVaultDbPath,
  type ProjectListFilter,
  type SessionQueryFilter,
  type SessionSearchFilter,
  type VaultDb,
  withVaultDb,
} from './db.ts';

const DEFAULT_READ_MAX_CHARS = 24_000;

/** `writeSessionsToVault()` 可选项 */
export interface WriteSessionsOptions {
  /** 是否在落盘前执行敏感凭据脱敏，默认 `true` */
  redact?: boolean;
  /** 可选：复用调用方已打开的 `VaultDb` 实例（调用方负责关闭） */
  db?: VaultDb;
}

/** `rebuildIndex()` 返回结构 */
export interface RebuildIndexResult {
  count: number;
  agents: Record<string, number>;
  dbPath: string;
  entries: SessionIndexRow[];
}

/** `listSessionsPaged()` 返回结构 */
export interface PagedSessionsResult {
  sessions: SessionIndexRow[];
  total: number;
  facets: VaultFacets;
}

/** `searchSessionsPaged()` 返回结构 */
export interface PagedSearchResult {
  results: SearchResultRow[];
  total: number;
  facets: VaultFacets;
}

/** `listProjects()` 返回结构 */
export interface ProjectListResult {
  projects: ProjectGroupSummary[];
  totalSessions: number;
  facets: VaultFacets;
}

/** `readSession()` 可选项 */
export interface ReadSessionOptions {
  agent?: string;
  mode?: ReadSessionMode;
  maxChars?: number;
}

/** `migrateLegacyMarkdown()` 可选项 */
export interface MigrateLegacyOptions {
  /** 是否在成功写出对应 `.json` 后删除旧版 `.md` 文件，默认 `false` */
  removeLegacy?: boolean;
}

/** `migrateLegacyMarkdown()` 返回统计 */
export interface MigrateLegacyResult {
  scanned: number;
  migrated: number;
  skipped: number;
  removed: number;
  files: string[];
  errors: string[];
}

/** `pruneSubagentNoise()` 可选项 */
export interface PruneSubagentNoiseOptions {
  /** 要扫描的 Agent 名称（默认 `'antigravity'`；传 `'all'` 或 `'*'` 扫描全部 Agent） */
  agent?: string;
  /** 是否仅预演匹配列表而不删除磁盘文件（默认 `false`） */
  dryRun?: boolean;
}

/** `pruneSubagentNoise()` 返回统计 */
export interface PruneSubagentNoiseResult {
  scanned: number;
  matched: number;
  removed: number;
  dryRun: boolean;
  files: string[];
}

/** `cleanDshSessionsInVault()` 可选项 */
export interface CleanDshSessionsOptions {
  /** 是否仅预演清洗结果而不覆写磁盘文件或更新 SQLite 索引（默认 `false`） */
  dryRun?: boolean;
}

/** `cleanDshSessionsInVault()` 返回统计 */
export interface CleanDshSessionsResult {
  scanned: number;
  matched: number;
  cleaned: number;
  turnsBefore: number;
  turnsAfter: number;
  dryRun: boolean;
  files: string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EMPTY_FACETS: VaultFacets = {
  agents: [],
  machines: [],
  projects: [],
};

function parseEpochMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && /^\d+(\.\d+)?$/.test(trimmed)) {
      return asNum;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Number.NaN;
}

function normalizeIsoTimestamp(value: unknown): string {
  if (value == null) return '';
  const str = String(value).trim();
  if (!str) return '';
  const ms = parseEpochMs(str);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : str;
}

function formatYearMonth(value: unknown): string {
  const ms = parseEpochMs(value);
  const date = Number.isFinite(ms) ? new Date(ms) : new Date();
  return date.toISOString().slice(0, 7);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function escapeTableCell(text: string): string {
  return collapseWhitespace(text)
    .replace(/\|/g, '\\|')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

/**
 * 规范化会话项目路径：压缩换行、统一正斜杠、去除非根目录尾斜杠，并将 Windows 小写盘符
 * 统一转为大写（如 `d:/Code/foo` -> `D:/Code/foo`、`d:` -> `D:`），防止跨 Agent 因盘符大小写分裂分组。
 */
function normalizeVaultProjectPath(raw: string): string {
  let out = raw.replace(/\r?\n+/g, ' ').trim();
  if (!out) return '';
  if (/^[a-zA-Z]:/.test(out) || out.includes('\\')) {
    out = out.replace(/\\/g, '/');
  }
  if (/^[a-z]:(?:\/|$)/.test(out)) {
    out = `${out[0]!.toUpperCase()}${out.slice(1)}`;
  }
  if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

/**
 * 判断只读查询前是否应直接返回空结果，避免在未初始化目录上创建 `.local/vault.sqlite`。
 */
function hasReadableVaultData(resolvedVault: string): boolean {
  if (!fs.existsSync(resolvedVault)) {
    return false;
  }
  const sessionsRoot = path.join(resolvedVault, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return false;
  }
  if (fs.existsSync(getVaultDbPath(resolvedVault))) {
    return true;
  }
  // 若尚无 SQLite 文件，仅当 `sessions/` 下确实存在会话文件时才按需建立本地索引
  return hasAnySessionFile(sessionsRoot);
}

function hasAnySessionFile(dir: string): boolean {
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (lower.endsWith('.json') || lower.endsWith('.md')) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 计算会话的规范化 Vault 相对路径：`sessions/<sanitizeId(agent)>/<YYYY-MM>/<sanitizeId(id)>.json`。
 */
export function getSessionRelPath(
  session: Pick<
    SessionInput,
    'agent' | 'id' | 'createdAt' | 'created_at' | 'updatedAt' | 'updated_at'
  >,
): string {
  const agent = sanitizeId(session?.agent || 'unknown');
  const id = sanitizeId(session?.id || 'session');
  const dateSource =
    session?.createdAt ?? session?.created_at ?? session?.updatedAt ?? session?.updated_at;
  const yearMonth = formatYearMonth(dateSource);
  return `sessions/${agent}/${yearMonth}/${id}.json`;
}

/**
 * 当目标相对路径已被另一条不同 `(agent, id)` 占用时，使用 `agent::id` 的确定性 6 位 SHA-256
 * 后缀避免撞名，确保多台机器生成完全一致的文件名。
 */
function allocateDeterministicRelPath(
  baseRelPath: string,
  agent: string,
  id: string,
  usedRelPaths: Set<string>,
): string {
  if (!usedRelPaths.has(baseRelPath)) {
    return baseRelPath;
  }
  const ext = path.posix.extname(baseRelPath);
  const stem = baseRelPath.slice(0, baseRelPath.length - ext.length);
  const fullHash = crypto
    .createHash('sha256')
    .update(`${agent}::${id}`, 'utf8')
    .digest('hex');

  for (const len of [6, 8, 12, 16]) {
    const candidate = `${stem}_${fullHash.slice(0, len)}${ext}`;
    if (!usedRelPaths.has(candidate)) {
      return candidate;
    }
  }

  let counter = 2;
  let candidate = `${stem}_${fullHash.slice(0, 6)}_${counter}${ext}`;
  while (usedRelPaths.has(candidate)) {
    counter += 1;
    candidate = `${stem}_${fullHash.slice(0, 6)}_${counter}${ext}`;
  }
  return candidate;
}

/**
 * 将 `SessionInput`（或 `CanonicalSession`）规范化为 `schemaVersion: 2` 的 `CanonicalSession` 对象，
 * 并按需对标题、项目路径、轮次正文及 Artifacts 执行敏感凭据脱敏。
 */
export function normalizeSessionToCanonical(
  session: SessionInput | CanonicalSession,
  options: { redact?: boolean } = {},
): CanonicalSession {
  const redact = options.redact !== false;
  const maybeRedact = (val: unknown): string => {
    const s = String(val ?? '');
    return redact ? redactSecrets(s) : s;
  };

  const id = String(session.id ?? '').trim();
  const agent = String(session.agent ?? '').trim() || 'unknown';
  const rawTitle = maybeRedact(session.title || id || 'Untitled Session');
  const title = rawTitle.replace(/\r?\n+/g, ' ').trim() || id || 'Untitled Session';
  const machine = String(session.machine ?? '').trim();
  const project = normalizeVaultProjectPath(maybeRedact(session.project ?? ''));

  const rawCreated =
    session.createdAt ?? ('created_at' in session ? session.created_at : undefined);
  const rawUpdated =
    session.updatedAt ?? ('updated_at' in session ? session.updated_at : undefined);
  const createdAt = normalizeIsoTimestamp(rawCreated) || normalizeIsoTimestamp(rawUpdated);
  const updatedAt = normalizeIsoTimestamp(rawUpdated) || createdAt;

  const model = typeof session.model === 'string' && session.model.trim()
    ? session.model.trim()
    : undefined;

  const gitBranch = session.git?.branch?.trim() || undefined;
  const gitCommit = session.git?.commit?.trim() || undefined;
  const git: SessionGitContext | undefined =
    gitBranch || gitCommit
      ? {
          ...(gitBranch ? { branch: gitBranch } : {}),
          ...(gitCommit ? { commit: gitCommit } : {}),
        }
      : undefined;

  const rawTurns: SessionTurn[] = Array.isArray(session.turns)
    ? session.turns.map((turn) => ({
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        timestamp: normalizeIsoTimestamp(turn.timestamp),
        text: maybeRedact(turn.text ?? '').replace(/\r\n/g, '\n').trim(),
        tools: Array.isArray(turn.tools)
          ? [...new Set(turn.tools.map((t) => String(t).trim()).filter(Boolean))]
          : [],
      }))
    : [];

  // 针对 DSH 会话在落盘规范化与读取展示时统一移除思考过程、中间旁白与系统注入消息
  const isDsh = agent.toLowerCase() === 'dsh';
  const turns: SessionTurn[] = isDsh ? cleanDshTurns(rawTurns) : rawTurns;
  const dshTurnsChanged = isDsh && !areTurnsEqual(rawTurns, turns);

  const artifacts: SessionArtifact[] = Array.isArray(session.artifacts)
    ? session.artifacts
        .filter((art) => Boolean(art && art.name))
        .map((art) => ({
          name: maybeRedact(art.name).replace(/\r?\n+/g, ' ').trim(),
          content: maybeRedact(art.content ?? '')
            .replace(/\r\n/g, '\n')
            .replace(/\n+$/, ''),
        }))
    : [];

  const explicitHash = !dshTurnsChanged
    ? session.sourceHash || ('source_hash' in session ? session.source_hash : '') || ''
    : '';
  const sourceHash =
    explicitHash ||
    computeSourceHash({
      id,
      agent,
      title,
      project,
      model,
      git,
      createdAt,
      updatedAt,
      turns,
      artifacts,
    });

  const canonical: CanonicalSession = {
    schemaVersion: 2,
    id,
    agent,
    title,
    machine,
    project,
    createdAt,
    updatedAt,
    ...(model ? { model } : {}),
    ...(git ? { git } : {}),
    sourceHash,
    turnCount: turns.length,
    turns,
    artifacts,
  };

  return canonical;
}

/**
 * 将 `CanonicalSession` 映射为兼容旧版调用方的 `meta` 字段视图（含 snake_case 与扩展元数据）。
 */
function buildMetaFromCanonical(session: CanonicalSession): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    id: session.id,
    agent: session.agent,
    title: session.title,
    machine: session.machine,
    project: session.project,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    turn_count: session.turnCount,
    source_hash: session.sourceHash,
  };
  if (session.model) {
    meta.model = session.model;
  }
  if (session.git?.branch) {
    meta.git_branch = session.git.branch;
  }
  if (session.git?.commit) {
    meta.git_commit = session.git.commit;
  }
  return meta;
}

/**
 * 批量将规范化会话写入 `<vaultDir>/sessions/<agent>/<YYYY-MM>/<id>.json`，并实时同步至本地 SQLite：
 * - 按精确 `(agent, id)` 主键查找既有会话，避免清洗后文件名相同的不同原始 ID 互相覆写；
 * - 单调时间戳保护：更旧的 `updatedAt` 绝不回退覆盖磁盘上的较新版本；
 * - 同 `sourceHash` 且时间未前进或序列化内容完全一致时跳过写盘（`unchanged`）；
 * - 使用 `atomicWriteFileSync` 落盘，随后直接调用 `db.upsertSessionRow` 避免全盘重扫。
 */
export function writeSessionsToVault(
  vaultDir: string,
  sessions: readonly SessionInput[],
  options: WriteSessionsOptions = {},
): WriteSessionsResult {
  const resolvedVault = path.resolve(vaultDir);
  const redact = options.redact !== false;
  fs.mkdirSync(path.join(resolvedVault, 'sessions'), { recursive: true });

  const list = Array.isArray(sessions) ? sessions : [];

  const execute = (db: VaultDb): WriteSessionsResult => {
    // 增量同步确保 DB 了解磁盘上已有的会话（热库仅比对 mtime/size，耗时极低）
    db.syncFromDisk(resolvedVault);
    const usedRelPaths = db.getUsedRelPaths();

    let written = 0;
    let updated = 0;
    let unchanged = 0;
    let skipped = 0;
    const files: string[] = [];

    for (const input of list) {
      if (!input || !input.id || !input.agent) {
        skipped += 1;
        continue;
      }

      const agentStr = String(input.agent).trim();
      const idStr = String(input.id).trim();
      if (!agentStr || !idStr) {
        skipped += 1;
        continue;
      }

      // 精确 (agent, id) 查找，彻底杜绝旧版 safeKey 撞车覆盖 bug
      const existing = db.findByKey(agentStr, idStr);
      const incomingMs = parseEpochMs(input.updatedAt ?? input.updated_at);
      const existingMs = existing ? parseEpochMs(existing.updated_at) : Number.NaN;

      // 单调更新保护：不允许更旧时间戳覆写已有较新会话
      if (
        existing &&
        Number.isFinite(incomingMs) &&
        Number.isFinite(existingMs) &&
        incomingMs < existingMs
      ) {
        skipped += 1;
        continue;
      }

      const canonical = normalizeSessionToCanonical(input, { redact });
      const serialized = `${JSON.stringify(canonical, null, 2)}\n`;

      if (existing && existing.format === 'json') {
        const targetPath = assertInsideBase(
          resolvedVault,
          path.join(resolvedVault, ...existing.relPath.split('/')),
        );

        // 若哈希、项目路径均一致且时间未前进，视为未变更
        if (
          canonical.sourceHash &&
          existing.source_hash &&
          existing.source_hash === canonical.sourceHash &&
          existing.project === canonical.project &&
          (!Number.isFinite(incomingMs) || !Number.isFinite(existingMs) || incomingMs <= existingMs)
        ) {
          unchanged += 1;
          continue;
        }

        // 若落盘文本完全一致，同样跳过写盘
        if (fs.existsSync(targetPath)) {
          try {
            const currentDisk = fs.readFileSync(targetPath, 'utf8');
            if (currentDisk.replace(/\r\n/g, '\n') === serialized) {
              unchanged += 1;
              continue;
            }
          } catch {
            // 读取失败则继续覆写修复
          }
        }

        // 保持既有文件路径稳定（即使 createdAt 在后续采集发生变化也不搬迁文件）
        atomicWriteFileSync(targetPath, serialized, 'utf8');
        const stat = fs.statSync(targetPath);
        db.upsertSessionRow(
          buildUpsertRowFromCanonical(canonical, existing.relPath, 'json', stat.mtimeMs, stat.size),
        );
        updated += 1;
        files.push(existing.relPath);
        continue;
      }

      // 新会话（或将已有旧版 `.md` 会话升级写入为规范化 `.json`）
      const baseRelPath = getSessionRelPath(canonical);
      const relPath = allocateDeterministicRelPath(baseRelPath, agentStr, idStr, usedRelPaths);
      const filePath = assertInsideBase(
        resolvedVault,
        path.join(resolvedVault, ...relPath.split('/')),
      );

      atomicWriteFileSync(filePath, serialized, 'utf8');
      const stat = fs.statSync(filePath);
      usedRelPaths.add(relPath);
      db.upsertSessionRow(
        buildUpsertRowFromCanonical(canonical, relPath, 'json', stat.mtimeMs, stat.size),
      );

      if (existing) {
        updated += 1;
      } else {
        written += 1;
      }
      files.push(relPath);
    }

    return {
      written,
      updated,
      unchanged,
      skipped,
      total: list.length,
      files,
    };
  };

  if (options.db) {
    return execute(options.db);
  }
  return withVaultDb(resolvedVault, execute);
}

/**
 * 强制全量扫描 `<vaultDir>/sessions/` 并重建本地 SQLite + FTS5 索引。
 * 注意：v0.2 不再写出 Git 追踪的 `index.json` 或 `README.md`。
 */
export function rebuildIndex(vaultDir: string): RebuildIndexResult {
  const resolvedVault = path.resolve(vaultDir);
  fs.mkdirSync(resolvedVault, { recursive: true });

  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault, { force: true });
    const entries = db.getAllSessions();
    const agents = db.getAgentCounts();
    return {
      count: entries.length,
      agents,
      dbPath: db.dbPath,
      entries,
    };
  });
}

/**
 * 只读加载 Vault 会话索引列表。
 * 若 `vaultDir` 或 `sessions/` 不存在（或尚无会话文件与索引库），直接返回 `[]` 且不创建任何文件或目录。
 */
export function loadIndex(vaultDir: string): SessionIndexRow[] {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return [];
  }
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    return db.getAllSessions();
  });
}

/**
 * 列出符合筛选条件的会话（返回数组形态，默认上限 30 条）。
 */
export function listSessions(
  vaultDir: string,
  options: SessionQueryFilter = {},
): SessionIndexRow[] {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return [];
  }
  const effectiveLimit = options.limit === undefined ? 30 : options.limit;
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    return db.listSessions({ ...options, limit: effectiveLimit }).sessions;
  });
}

/**
 * 分页列出符合筛选条件的会话，同时返回不受分页影响的 `total` 与全库 `facets`。
 */
export function listSessionsPaged(
  vaultDir: string,
  options: SessionQueryFilter = {},
): PagedSessionsResult {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return { sessions: [], total: 0, facets: { ...EMPTY_FACETS } };
  }
  const effectiveLimit = options.limit === undefined ? 50 : options.limit;
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    const { sessions, total } = db.listSessions({ ...options, limit: effectiveLimit });
    const facets = db.getFacets();
    return { sessions, total, facets };
  });
}

/**
 * 全文检索 Vault 会话（返回数组形态，默认上限 20 条）。
 */
export function searchSessions(
  vaultDir: string,
  options: SessionSearchFilter,
): SearchResultRow[] {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return [];
  }
  const effectiveLimit = options.limit === undefined ? 20 : options.limit;
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    return db.searchSessions({ ...options, limit: effectiveLimit }).results;
  });
}

/**
 * 分页全文检索 Vault 会话，同时返回匹配总数 `total` 与全库 `facets`。
 */
export function searchSessionsPaged(
  vaultDir: string,
  options: SessionSearchFilter,
): PagedSearchResult {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return { results: [], total: 0, facets: { ...EMPTY_FACETS } };
  }
  const effectiveLimit = options.limit === undefined ? 50 : options.limit;
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    const { results, total } = db.searchSessions({ ...options, limit: effectiveLimit });
    const facets = db.getFacets();
    return { results, total, facets };
  });
}

/**
 * 按精确项目路径聚合匹配会话，返回项目摘要列表、总匹配会话数与全库 `facets`。
 * 只读安全：若 `vaultDir` 或 `sessions/` 不存在，直接返回空结果而不创建任何目录或数据库文件。
 */
export function listProjects(
  vaultDir: string,
  options: ProjectListFilter = {},
): ProjectListResult {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return {
      projects: [],
      totalSessions: 0,
      facets: { agents: [], machines: [], projects: [] },
    };
  }
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    const projects = db.listProjects(options);
    const totalSessions = projects.reduce((sum, p) => sum + p.sessionCount, 0);
    const facets = db.getFacets();
    return { projects, totalSessions, facets };
  });
}

/**
 * 获取整个 Vault 的去重筛选维度（`agents`、`machines`、`projects`）。
 */
export function getVaultFacets(vaultDir: string): VaultFacets {
  const resolvedVault = path.resolve(vaultDir);
  if (!hasReadableVaultData(resolvedVault)) {
    return { agents: [], machines: [], projects: [] };
  }
  return withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    return db.getFacets();
  });
}

/**
 * 读取指定会话的磁盘内容并还原为 `CanonicalSession` 对象（兼容 `.json` 与旧版 `.md`）。
 */
function loadCanonicalSessionFromDisk(
  filePath: string,
  match: SessionIndexRow,
): { session: CanonicalSession; raw: string; isLegacyMd: boolean } {
  const raw = fs.readFileSync(filePath, 'utf8');
  const isLegacyMd = match.format === 'md' || filePath.toLowerCase().endsWith('.md');

  if (!isLegacyMd) {
    const parsed = JSON.parse(raw) as Partial<CanonicalSession>;
    const session = normalizeSessionToCanonical(
      {
        ...parsed,
        id: parsed.id || match.id,
        agent: parsed.agent || match.agent,
      },
      { redact: false },
    );
    return { session, raw, isLegacyMd: false };
  }

  const parsedMd = parseSessionMarkdown(raw);
  const meta = parsedMd.meta;
  const session = normalizeSessionToCanonical(
    {
      id: String(meta.id || match.id),
      agent: String(meta.agent || match.agent),
      title: String(meta.title || match.title),
      machine: String(meta.machine || match.machine),
      project: String(meta.project || match.project),
      createdAt: String(meta.created_at || match.created_at),
      updatedAt: String(meta.updated_at || match.updated_at),
      model: typeof meta.model === 'string' ? meta.model : undefined,
      git:
        meta.git_branch || meta.git_commit
          ? {
              branch: meta.git_branch ? String(meta.git_branch) : undefined,
              commit: meta.git_commit ? String(meta.git_commit) : undefined,
            }
          : undefined,
      sourceHash: String(meta.source_hash || match.source_hash),
      turns: parsedMd.turns,
      artifacts: parsedMd.artifacts,
    },
    { redact: false },
  );
  return { session, raw, isLegacyMd: true };
}

/**
 * 按精确 `(agent, id)`、精确 `relPath`、唯一 `id` 或唯一前缀读取会话内容：
 * - 跨 Agent 撞名保护：未指定 `agent` 且多个 Agent 拥有相同 `id` 或相同前缀时，
 *   明确抛出 `Ambiguous session ...` 并列出匹配的 `agent/id` 清单；
 * - 安全防护：读取磁盘前使用 `assertInsideBase()` 拦截路径穿越；
 * - 同时支持 v0.2 `.json` 与旧版 v0.1 `.md`，按需渲染为 `resume_pack` / `compact` / `full` / `json`。
 */
export function readSession(
  vaultDir: string,
  idOrPrefix: string,
  options: ReadSessionOptions = {},
): ReadSessionResult {
  const needle = String(idOrPrefix ?? '').trim();
  if (!needle) {
    throw new Error('Session ID or prefix is required.');
  }

  const mode: ReadSessionMode = options.mode ?? 'resume_pack';
  if (mode !== 'resume_pack' && mode !== 'compact' && mode !== 'full' && mode !== 'json') {
    throw new Error(
      `Unsupported readSession mode "${String(mode)}". Expected "resume_pack", "compact", "full", or "json".`,
    );
  }

  const resolvedVault = path.resolve(vaultDir);
  const agentFilter = options.agent?.trim() || undefined;

  if (!hasReadableVaultData(resolvedVault)) {
    throw new Error(`Session not found for "${needle}" in vault "${resolvedVault}".`);
  }

  const matches = withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);
    return db.findMatches(needle, agentFilter);
  });

  if (matches.length === 0) {
    throw new Error(
      `Session not found for "${needle}"${agentFilter ? ` (agent: ${agentFilter})` : ''} in vault "${resolvedVault}".`,
    );
  }

  if (matches.length > 1) {
    const sample = matches
      .slice(0, 8)
      .map((m) => `${m.agent}/${m.id}`)
      .join(', ');
    throw new Error(
      `Ambiguous session "${needle}" matched ${matches.length} sessions: ${sample}. Specify agent to disambiguate.`,
    );
  }

  const match = matches[0]!;
  const filePath = assertInsideBase(
    resolvedVault,
    path.join(resolvedVault, ...match.relPath.split('/')),
  );
  if (!fs.existsSync(filePath)) {
    throw new Error(`Indexed session file is missing on disk: "${filePath}".`);
  }

  const { session, raw, isLegacyMd } = loadCanonicalSessionFromDisk(filePath, match);
  const effectiveMaxChars =
    typeof options.maxChars === 'number' &&
    Number.isFinite(options.maxChars) &&
    options.maxChars > 0
      ? options.maxChars
      : DEFAULT_READ_MAX_CHARS;

  let content: string;
  if (mode === 'json') {
    content = `${JSON.stringify(session, null, 2)}\n`;
  } else if (mode === 'full') {
    // DSH 旧版 .md 也按清洗后的 Markdown 重新渲染，确保不泄露原始思考过程
    content =
      isLegacyMd && session.agent.toLowerCase() !== 'dsh'
        ? raw
        : sessionToMarkdown(session, { redact: false });
  } else if (mode === 'resume_pack') {
    content = buildResumePack(session, { maxChars: effectiveMaxChars });
  } else {
    content = buildCompactContent(session, { maxChars: effectiveMaxChars });
  }

  return {
    meta: buildMetaFromCanonical(session),
    content,
    mode,
    relPath: match.relPath,
    filePath,
    session,
  };
}

/**
 * 将旧版 v0.1 `sessions/<agent>/*.md` 文件批量迁移转换为 v0.2 规范化 `.json`，
 * 并强制刷新 SQLite 索引。默认保留原 `.md` 文件，传入 `{ removeLegacy: true }` 后安全删除。
 */
export function migrateLegacyMarkdown(
  vaultDir: string,
  options: MigrateLegacyOptions = {},
): MigrateLegacyResult {
  const resolvedVault = path.resolve(vaultDir);
  const sessionsRoot = path.join(resolvedVault, 'sessions');
  const removeLegacy = Boolean(options.removeLegacy);

  const result: MigrateLegacyResult = {
    scanned: 0,
    migrated: 0,
    skipped: 0,
    removed: 0,
    files: [],
    errors: [],
  };

  if (!fs.existsSync(sessionsRoot)) {
    return result;
  }

  const mdFiles: string[] = [];
  const stack: string[] = [sessionsRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        mdFiles.push(fullPath);
      }
    }
  }
  mdFiles.sort();
  result.scanned = mdFiles.length;

  if (mdFiles.length === 0) {
    return result;
  }

  withVaultDb(resolvedVault, (db) => {
    db.syncFromDisk(resolvedVault);

    for (const mdPath of mdFiles) {
      const relMd = path.relative(resolvedVault, mdPath).replace(/\\/g, '/');
      const segs = relMd.split('/');
      const fallbackAgent = segs.length >= 2 ? segs[1]! : 'unknown';

      try {
        const raw = fs.readFileSync(mdPath, 'utf8');
        const parsed = parseSessionMarkdown(raw);
        const meta = parsed.meta;
        const id = String(meta.id || path.basename(mdPath, '.md')).trim();
        const agent = String(meta.agent || fallbackAgent).trim() || 'unknown';
        if (!id) {
          result.skipped += 1;
          continue;
        }

        const input: SessionInput = {
          id,
          agent,
          title: String(meta.title || id),
          machine: String(meta.machine || ''),
          project: String(meta.project || ''),
          createdAt: String(meta.created_at || ''),
          updatedAt: String(meta.updated_at || meta.created_at || ''),
          model: typeof meta.model === 'string' ? meta.model : undefined,
          git:
            meta.git_branch || meta.git_commit
              ? {
                  branch: meta.git_branch ? String(meta.git_branch) : undefined,
                  commit: meta.git_commit ? String(meta.git_commit) : undefined,
                }
              : undefined,
          sourceHash: String(meta.source_hash || ''),
          turns: parsed.turns,
          artifacts: parsed.artifacts,
        };

        // 旧版 Markdown 导出时已脱敏，迁移时关闭二次脱敏以保持无损转换
        const writeRes = writeSessionsToVault(resolvedVault, [input], { redact: false, db });
        if (writeRes.written > 0 || writeRes.updated > 0) {
          result.migrated += 1;
          result.files.push(...writeRes.files);
        } else {
          result.skipped += 1;
        }

        if (removeLegacy) {
          // 仅在确认对应规范化 `.json` 已存在索引且文件在盘后删除旧 `.md`
          const currentRow = db.findByKey(agent, id);
          if (currentRow && currentRow.format === 'json') {
            const jsonDiskPath = assertInsideBase(
              resolvedVault,
              path.join(resolvedVault, ...currentRow.relPath.split('/')),
            );
            if (fs.existsSync(jsonDiskPath)) {
              fs.rmSync(mdPath, { force: true });
              result.removed += 1;
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result.errors.push(`${relMd}: ${msg}`);
      }
    }

    db.syncFromDisk(resolvedVault, { force: true });
  });

  return result;
}

/**
 * 可选按需生成本地可读目录 `README.md`（不参与默认同步，且已被 `.gitignore` 忽略）。
 */
export function exportVaultReadme(vaultDir: string): { readmePath: string; count: number } {
  const resolvedVault = path.resolve(vaultDir);
  fs.mkdirSync(resolvedVault, { recursive: true });

  const entries = loadIndex(resolvedVault);
  const agents: Record<string, number> = {};
  for (const entry of entries) {
    agents[entry.agent] = (agents[entry.agent] || 0) + 1;
  }

  const lines: string[] = [
    '# SessionDock',
    '',
    `Total sessions: **${entries.length}**`,
    '',
  ];

  const agentNames = Object.keys(agents).sort();
  if (agentNames.length > 0) {
    lines.push('## Agents', '');
    lines.push('| Agent | Sessions |');
    lines.push('| --- | ---: |');
    for (const agent of agentNames) {
      lines.push(`| ${escapeTableCell(agent)} | ${agents[agent]} |`);
    }
    lines.push('');
  }

  lines.push('## Sessions', '');
  if (entries.length === 0) {
    lines.push('_No sessions exported yet._', '');
  } else {
    lines.push('| Updated | Agent | Title | Project | Machine | Turns |');
    lines.push('| --- | --- | --- | --- | --- | ---: |');
    for (const entry of entries) {
      const updated = entry.updated_at ? entry.updated_at.slice(0, 10) : '';
      const title = escapeTableCell(entry.title || entry.id || '(Untitled)');
      const encodedRelPath = entry.relPath
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      const link = `[${title}](${encodedRelPath})`;
      const project = escapeTableCell(entry.project || '');
      const machine = escapeTableCell(entry.machine || '');
      lines.push(
        `| ${escapeTableCell(updated)} | ${escapeTableCell(entry.agent)} | ${link} | ${project} | ${machine} | ${entry.turn_count} |`,
      );
    }
    lines.push('');
  }

  const readmePath = path.join(resolvedVault, 'README.md');
  atomicWriteFileSync(readmePath, `${lines.join('\n')}\n`, 'utf8');
  return { readmePath, count: entries.length };
}

/**
 * 判断一条已落盘的会话 JSON 是否为内部子代理 / Swarm Worker 噪声会话：
 * 必须同时满足：
 * 1. 不包含任何 `role === 'user'` 的人类提问轮次；
 * 2. 标题为空、等于原始 ID、为 UUID 或 `'Untitled Session'`（防止误删任何人工命名会话）。
 */
function isSubagentNoiseSession(obj: Record<string, unknown>): boolean {
  const turns = Array.isArray(obj.turns) ? obj.turns : [];
  const hasUserTurn = turns.some(
    (t) => Boolean(t && typeof t === 'object' && (t as { role?: unknown }).role === 'user'),
  );
  if (hasUserTurn) {
    return false;
  }
  const id = String(obj.id ?? '').trim();
  const title = String(obj.title ?? '').trim();
  return !title || title === id || UUID_PATTERN.test(title) || title === 'Untitled Session';
}

/**
 * 深度优先遍历目录收集所有非隐藏 `.json` 会话文件路径（按字典序稳定排序）。
 */
function collectJsonFilesSorted(scanRoot: string): string[] {
  const jsonFiles: string[] = [];
  const stack: string[] = [scanRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) {
        jsonFiles.push(fullPath);
      }
    }
  }
  jsonFiles.sort();
  return jsonFiles;
}

/**
 * 清理 Vault 中由内部子代理 / Swarm Worker 产生的零用户轮次噪声 JSON 会话，并刷新本地 SQLite 索引。
 *
 * - 默认仅扫描 `sessions/antigravity/`；传入 `{ agent: 'all' }` 时扫描全部 Agent 目录；
 * - 传入 `{ dryRun: true }` 时仅返回匹配清单而不修改磁盘文件或打开 SQLite。
 */
export function pruneSubagentNoise(
  vaultDir: string,
  options: PruneSubagentNoiseOptions = {},
): PruneSubagentNoiseResult {
  const resolvedVault = path.resolve(vaultDir);
  const dryRun = Boolean(options.dryRun);
  const rawAgent = String(options.agent ?? 'antigravity').trim() || 'antigravity';
  const sessionsRoot = path.join(resolvedVault, 'sessions');

  const result: PruneSubagentNoiseResult = {
    scanned: 0,
    matched: 0,
    removed: 0,
    dryRun,
    files: [],
  };

  if (!fs.existsSync(sessionsRoot)) {
    return result;
  }

  let scanRoot: string;
  if (rawAgent.toLowerCase() === 'all' || rawAgent === '*') {
    scanRoot = sessionsRoot;
  } else {
    scanRoot = assertInsideBase(sessionsRoot, path.join(sessionsRoot, sanitizeId(rawAgent)));
    if (!fs.existsSync(scanRoot)) {
      return result;
    }
  }

  const jsonFiles = collectJsonFilesSorted(scanRoot);
  result.scanned = jsonFiles.length;

  const matchedAbsPaths: string[] = [];
  for (const filePath of jsonFiles) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    if (isSubagentNoiseSession(parsed as Record<string, unknown>)) {
      const safeAbs = assertInsideBase(resolvedVault, filePath);
      const relPath = path.relative(resolvedVault, safeAbs).replace(/\\/g, '/');
      matchedAbsPaths.push(safeAbs);
      result.files.push(relPath);
    }
  }

  result.matched = matchedAbsPaths.length;
  if (dryRun || matchedAbsPaths.length === 0) {
    return result;
  }

  for (const absPath of matchedAbsPaths) {
    fs.rmSync(absPath, { force: true });
    result.removed += 1;
  }

  // 删除磁盘噪声文件后立即刷新本地 SQLite 索引并确定性关闭连接，避免 Windows EBUSY
  if (fs.existsSync(getVaultDbPath(resolvedVault))) {
    withVaultDb(resolvedVault, (db) => {
      db.syncFromDisk(resolvedVault);
    });
  }

  return result;
}

/**
 * 批量原地清洗 Vault 中已归档的 `sessions/dsh/*.json` 会话文件（包括无法从本机重采集的他机历史记录）：
 * - 移除 DSH 思考标签、工具调用前中间思考旁白、系统注入 `user` 消息及空白 tool-only 占位卡片；
 * - 若文件本已纯净且 `turnCount` 吻合则完全跳过，保证多次执行 100% 幂等；
 * - 实际写入后自动增量刷新本地 SQLite + FTS5 索引（仅当数据库已存在时）。
 */
export function cleanDshSessionsInVault(
  vaultDir: string,
  options: CleanDshSessionsOptions = {},
): CleanDshSessionsResult {
  const resolvedVault = path.resolve(vaultDir);
  const dryRun = Boolean(options.dryRun);
  const sessionsRoot = path.join(resolvedVault, 'sessions');

  const result: CleanDshSessionsResult = {
    scanned: 0,
    matched: 0,
    cleaned: 0,
    turnsBefore: 0,
    turnsAfter: 0,
    dryRun,
    files: [],
  };

  if (!fs.existsSync(sessionsRoot)) {
    return result;
  }

  const dshRoot = assertInsideBase(sessionsRoot, path.join(sessionsRoot, 'dsh'));
  if (!fs.existsSync(dshRoot)) {
    return result;
  }

  const jsonFiles = collectJsonFilesSorted(dshRoot);
  result.scanned = jsonFiles.length;

  const updates: Array<{ absPath: string; relPath: string; serialized: string }> = [];

  for (const filePath of jsonFiles) {
    const safeAbs = assertInsideBase(resolvedVault, filePath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(safeAbs, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }

    const obj = parsed as Partial<CanonicalSession> & Record<string, unknown>;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : path.basename(safeAbs, '.json');

    const rawTurns: SessionTurn[] = Array.isArray(obj.turns)
      ? obj.turns.map((turn) => ({
          role: turn?.role === 'assistant' ? 'assistant' : 'user',
          timestamp: normalizeIsoTimestamp(turn?.timestamp),
          text: String(turn?.text ?? '').replace(/\r\n/g, '\n').trim(),
          tools: Array.isArray(turn?.tools)
            ? [...new Set(turn.tools.map((item) => String(item).trim()).filter(Boolean))]
            : [],
        }))
      : [];

    const canonical = normalizeSessionToCanonical(
      {
        ...obj,
        id,
        agent: 'dsh',
      },
      { redact: false },
    );

    result.turnsBefore += rawTurns.length;
    result.turnsAfter += canonical.turns.length;

    const needsRewrite =
      !areTurnsEqual(rawTurns, canonical.turns) || obj.turnCount !== canonical.turnCount;
    if (!needsRewrite) {
      continue;
    }

    const relPath = path.relative(resolvedVault, safeAbs).replace(/\\/g, '/');
    result.files.push(relPath);
    updates.push({
      absPath: safeAbs,
      relPath,
      serialized: `${JSON.stringify(canonical, null, 2)}\n`,
    });
  }

  result.matched = updates.length;
  if (dryRun || updates.length === 0) {
    return result;
  }

  for (const item of updates) {
    atomicWriteFileSync(item.absPath, item.serialized, 'utf8');
    result.cleaned += 1;
  }

  if (fs.existsSync(getVaultDbPath(resolvedVault))) {
    withVaultDb(resolvedVault, (db) => {
      db.syncFromDisk(resolvedVault);
    });
  }

  return result;
}
