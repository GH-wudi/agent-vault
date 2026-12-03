/**
 * SessionDock 本地 SQLite + FTS5 全文检索索引引擎 (Local SQLite FTS5 Index)
 *
 * 架构职责（v0.2.0）：
 * 1. 在 `<vaultDir>/.local/vault.sqlite` 维护纯本地、不纳入 Git 追踪的派生索引库，
 *    彻底消除多机 Git 同步时 `index.json` / `README.md` 的合并冲突；
 * 2. 使用 Node.js 26 内置 `node:sqlite` (`DatabaseSync`)，开启 WAL 模式与 `busy_timeout`，
 *    严格实现 `close()` 与 `[Symbol.dispose]()`，确保 Windows 下绝不遗留锁句柄导致 `EBUSY`；
 * 3. `sessions_fts` 采用 FTS5 `trigram` 分词器支持中英文任意子串检索与 BM25 加权排序；
 *    对长度 `< 3` 字符的短词（如 `"AI"`、`"会话"`）自动无缝降级为 `LIKE '%...%' ESCAPE '\'`；
 * 4. 提供按项目精确分组的 `listProjects()` 聚合查询与 `projectExact` 精确筛选，支撑侧边栏项目树；
 * 5. 维护 `source_cache` 表供适配器按 `(mtimeMs:size)` 指纹执行增量采集，
 *    并维护 `kv_meta` 表存储 `last_pull_at` 等本地状态（用于 MCP Lazy Pull TTL）；
 * 6. 索引 DSH 会话时自动通过 `cleanDshTurns()` 剔除思考过程与系统注入内容，并依据
 *    `INDEX_SANITIZER_VERSION` 在规则升级后自动触发一次性增量重索引。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  CanonicalSession,
  ProjectGroupSummary,
  SearchResultRow,
  SessionArtifact,
  SessionIndexRow,
  SessionTurn,
  SourceFileCache,
  SourceFileCacheEntry,
  SourceFileCacheHit,
  VaultFacets,
} from '../types.ts';
import { cleanDshTurns } from '../utils/dsh-clean.ts';
import { parseSessionMarkdown, sanitizeId } from '../utils/markdown.ts';

/** 索引清洗规则版本号：升级后会自动触发对本地缓存 DSH 会话行的一次性重索引 */
const INDEX_SANITIZER_META_KEY = 'index_sanitizer_version';
const INDEX_SANITIZER_VERSION = 'dsh-clean-v1';

/** 列表/检索过滤条件 */
export interface SessionQueryFilter {
  agent?: string;
  machine?: string;
  /** 项目路径子串模糊筛选（大小写不敏感） */
  project?: string;
  /** 项目路径精确匹配（支持传入 `""` 精确筛选未分配项目的会话，避免前缀误命中） */
  projectExact?: string;
  since?: string;
  limit?: number;
  offset?: number;
}

/** 全文检索参数 */
export interface SessionSearchFilter extends SessionQueryFilter {
  query: string;
}

/** 项目分组聚合筛选参数 */
export interface ProjectListFilter {
  query?: string;
  agent?: string;
  machine?: string;
  since?: string;
}

/** 写入/更新 SQLite 索引行所需的完整字段 */
export interface UpsertSessionRowInput {
  agent: string;
  id: string;
  relPath: string;
  format: 'json' | 'md';
  title: string;
  machine: string;
  project: string;
  git_branch: string;
  git_commit: string;
  created_at: string;
  updated_at: string;
  turn_count: number;
  source_hash: string;
  file_mtime_ms: number;
  file_size: number;
  preview: string;
  body_text: string;
}

/** `syncFromDisk()` 返回统计 */
export interface SyncFromDiskResult {
  scanned: number;
  upserted: number;
  unchanged: number;
  removed: number;
}

/** 内部数据库行映射结构 */
interface DbSessionRow {
  agent: string;
  id: string;
  rel_path: string;
  format: string;
  title: string;
  machine: string;
  project: string;
  git_branch: string;
  git_commit: string;
  created_at: string;
  updated_at: string;
  turn_count: number;
  source_hash: string;
  file_mtime_ms?: number;
  file_size?: number;
  preview: string;
  body_text?: string;
  bm25_score?: number;
  like_score?: number;
}

interface DiskSessionFile {
  filePath: string;
  relPath: string;
  format: 'json' | 'md';
  mtimeMs: number;
  size: number;
}

/**
 * 计算本地 SQLite 数据库文件路径：`<vaultDir>/.local/vault.sqlite`。
 */
export function getVaultDbPath(vaultDir: string): string {
  return path.join(path.resolve(vaultDir), '.local', 'vault.sqlite');
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * UTF-16 安全切片，避免在代理对（emoji / 扩展汉字）中间截断产生乱码。
 */
function safeSliceUtf16(text: string, start: number, end: number): string {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    // 若起始位置落在低代理项上，前进 1 位以避开半个字符
    if (code >= 0xdc00 && code <= 0xdfff) {
      s += 1;
    }
  }
  if (e > s && e < text.length) {
    const prev = text.charCodeAt(e - 1);
    // 若结束位置落在高代理项上，回退 1 位
    if (prev >= 0xd800 && prev <= 0xdbff) {
      e -= 1;
    }
  }
  return text.slice(s, e);
}

/**
 * 转义 SQL `LIKE` 通配符（`\`、`%`、`_`），配合 `ESCAPE '\'` 使用。
 */
function escapeLikePattern(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * 从项目路径推导友好的展示名称（取最后一段非空路径段；空路径归类为 `'Unassigned'`）。
 */
export function deriveProjectDisplayName(project: string): string {
  const trimmed = String(project ?? '').trim();
  if (!trimmed) return 'Unassigned';
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return trimmed;
  return segments[segments.length - 1]!;
}

/**
 * 将 `since` 参数规范化为 ISO-8601 UTC 字符串以便与索引列做字典序比较。
 */
function normalizeSinceBound(since: string | undefined): string | null {
  if (!since || !since.trim()) return null;
  const trimmed = since.trim();
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  return trimmed;
}

/**
 * 规范化源文件路径作为 `source_cache` 主键（Windows 下不区分大小写）。
 */
function normalizeSourceCacheKey(sourcePath: string): string {
  const resolved = path.resolve(sourcePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 从对话轮次中提取最多 200 字符的纯文本摘要（优先取首个非空 user 轮次）。
 */
export function buildSessionPreview(turns: readonly SessionTurn[]): string {
  const preferred =
    turns.find((t) => t.role === 'user' && collapseWhitespace(t.text).length > 0) ??
    turns.find((t) => collapseWhitespace(t.text).length > 0);
  if (!preferred) return '';
  const clean = collapseWhitespace(preferred.text);
  return clean.length > 200 ? `${safeSliceUtf16(clean, 0, 197)}...` : clean;
}

/**
 * 将会话的轮次正文、工具调用名以及 Artifacts 合并为可供 FTS5 / LIKE 检索的纯文本体。
 */
export function buildSessionBodyText(
  turns: readonly SessionTurn[],
  artifacts: readonly SessionArtifact[],
): string {
  const parts: string[] = [];
  for (const art of artifacts) {
    if (art.name) parts.push(art.name);
    if (art.content) parts.push(art.content);
  }
  for (const turn of turns) {
    if (Array.isArray(turn.tools) && turn.tools.length > 0) {
      parts.push(turn.tools.join(' '));
    }
    if (turn.text) {
      parts.push(turn.text);
    }
  }
  return parts.join('\n\n');
}

/**
 * 从规范化会话对象提取用于写入 SQLite `sessions` / `sessions_fts` 的索引行数据。
 */
export function buildUpsertRowFromCanonical(
  session: CanonicalSession,
  relPath: string,
  format: 'json' | 'md',
  fileMtimeMs: number,
  fileSize: number,
): UpsertSessionRowInput {
  const turns = Array.isArray(session.turns) ? session.turns : [];
  const artifacts = Array.isArray(session.artifacts) ? session.artifacts : [];
  return {
    agent: String(session.agent || 'unknown'),
    id: String(session.id || ''),
    relPath: toForwardSlash(relPath),
    format,
    title: String(session.title || session.id || '(Untitled)'),
    machine: String(session.machine || ''),
    project: String(session.project || ''),
    git_branch: String(session.git?.branch || ''),
    git_commit: String(session.git?.commit || ''),
    created_at: String(session.createdAt || ''),
    updated_at: String(session.updatedAt || session.createdAt || ''),
    turn_count: Number.isFinite(session.turnCount) ? session.turnCount : turns.length,
    source_hash: String(session.sourceHash || ''),
    file_mtime_ms: fileMtimeMs,
    file_size: fileSize,
    preview: buildSessionPreview(turns),
    body_text: buildSessionBodyText(turns, artifacts),
  };
}

/**
 * 在文本中围绕命中位置截取上下文摘要片段（前后约 60 / 120 字符）。
 */
function extractMatchSnippet(
  bodyText: string,
  title: string,
  project: string,
  fallbackPreview: string,
  rawQuery: string,
  tokens: readonly string[],
): string {
  const candidates = [bodyText, title, project].filter((s) => s.length > 0);
  const queryLower = rawQuery.toLowerCase();
  const lowerTokens = tokens.map((t) => t.toLowerCase());

  for (const source of candidates) {
    const lower = source.toLowerCase();
    let matchIdx = queryLower ? lower.indexOf(queryLower) : -1;
    if (matchIdx === -1) {
      for (const tok of lowerTokens) {
        const idx = lower.indexOf(tok);
        if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
          matchIdx = idx;
        }
      }
    }
    if (matchIdx !== -1) {
      const start = Math.max(0, matchIdx - 60);
      const end = Math.min(source.length, matchIdx + 120);
      let snippet = collapseWhitespace(safeSliceUtf16(source, start, end));
      if (start > 0) snippet = `...${snippet}`;
      if (end < source.length) snippet = `${snippet}...`;
      return snippet;
    }
  }

  return fallbackPreview;
}

/**
 * 递归扫描 `<vaultDir>/sessions/` 下的所有 `.json` 与旧版 `.md` 会话文件。
 */
function walkSessionFiles(vaultDir: string): DiskSessionFile[] {
  const sessionsRoot = path.join(vaultDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return [];
  }

  const results: DiskSessionFile[] = [];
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
        continue;
      }
      if (!entry.isFile()) continue;

      const lower = entry.name.toLowerCase();
      let format: 'json' | 'md' | null = null;
      if (lower.endsWith('.json')) {
        format = 'json';
      } else if (lower.endsWith('.md')) {
        format = 'md';
      }
      if (!format) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      const relPath = toForwardSlash(path.relative(vaultDir, fullPath));
      results.push({
        filePath: fullPath,
        relPath,
        format,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  }

  // 稳定排序：同格式按路径排序，且优先处理 `.json` 再处理 `.md`，确保规范化 JSON 始终优先于同名旧版 Markdown
  results.sort((a, b) => {
    if (a.format !== b.format) {
      return a.format === 'json' ? -1 : 1;
    }
    return a.relPath.localeCompare(b.relPath);
  });

  return results;
}

/**
 * 解析磁盘上的 `.json` 或旧版 `.md` 会话文件为索引写入行。
 */
function parseDiskSessionFile(file: DiskSessionFile): UpsertSessionRowInput | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file.filePath, 'utf8');
  } catch {
    return null;
  }

  const segments = file.relPath.split('/');
  const fallbackAgent = segments.length >= 2 ? segments[1]! : 'unknown';

  if (file.format === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Partial<CanonicalSession> & Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim()
      : path.posix.basename(file.relPath, '.json');
    const agent = typeof obj.agent === 'string' && obj.agent.trim()
      ? obj.agent.trim()
      : fallbackAgent;
    const rawTurns: SessionTurn[] = Array.isArray(obj.turns)
      ? obj.turns.map((t) => ({
          role: t?.role === 'assistant' ? 'assistant' : 'user',
          timestamp: String(t?.timestamp ?? ''),
          text: String(t?.text ?? ''),
          tools: Array.isArray(t?.tools) ? t.tools.map((tool) => String(tool)) : [],
        }))
      : [];
    const isDsh = agent.toLowerCase() === 'dsh';
    const turns = isDsh ? cleanDshTurns(rawTurns) : rawTurns;
    const artifacts: SessionArtifact[] = Array.isArray(obj.artifacts)
      ? obj.artifacts
          .filter((a) => Boolean(a && a.name))
          .map((a) => ({
            name: String(a.name),
            content: String(a.content ?? ''),
          }))
      : [];

    const canonical: CanonicalSession = {
      schemaVersion: 2,
      id,
      agent,
      title: String(obj.title || id || '(Untitled)'),
      machine: String(obj.machine || ''),
      project: String(obj.project || ''),
      createdAt: String(obj.createdAt ?? obj.created_at ?? ''),
      updatedAt: String(obj.updatedAt ?? obj.updated_at ?? obj.createdAt ?? obj.created_at ?? ''),
      model: typeof obj.model === 'string' ? obj.model : undefined,
      git:
        obj.git && typeof obj.git === 'object'
          ? {
              branch: typeof obj.git.branch === 'string' ? obj.git.branch : undefined,
              commit: typeof obj.git.commit === 'string' ? obj.git.commit : undefined,
            }
          : undefined,
      sourceHash: String(obj.sourceHash ?? obj.source_hash ?? ''),
      turnCount: isDsh
        ? turns.length
        : typeof obj.turnCount === 'number' && Number.isFinite(obj.turnCount)
          ? obj.turnCount
          : turns.length,
      turns,
      artifacts,
    };

    return buildUpsertRowFromCanonical(canonical, file.relPath, 'json', file.mtimeMs, file.size);
  }

  // 旧版 v0.1 Markdown 会话文件兼容解析
  let parsedMd;
  try {
    parsedMd = parseSessionMarkdown(raw);
  } catch {
    return null;
  }
  const meta = parsedMd.meta;
  const id = String(meta.id || path.posix.basename(file.relPath, '.md'));
  const agent = String(meta.agent || fallbackAgent);
  const isDsh = agent.toLowerCase() === 'dsh';
  const effectiveTurns = isDsh ? cleanDshTurns(parsedMd.turns) : parsedMd.turns;
  const createdAt = String(meta.created_at || '');
  const updatedAt = String(meta.updated_at || createdAt || '');
  const turnCount = isDsh
    ? effectiveTurns.length
    : typeof meta.turn_count === 'number' && Number.isFinite(meta.turn_count)
      ? meta.turn_count
      : effectiveTurns.length;

  return {
    agent,
    id,
    relPath: file.relPath,
    format: 'md',
    title: String(meta.title || id || '(Untitled)'),
    machine: String(meta.machine || ''),
    project: String(meta.project || ''),
    git_branch: String(meta.git_branch || ''),
    git_commit: String(meta.git_commit || ''),
    created_at: createdAt,
    updated_at: updatedAt,
    turn_count: turnCount,
    source_hash: String(meta.source_hash || ''),
    file_mtime_ms: file.mtimeMs,
    file_size: file.size,
    preview: buildSessionPreview(effectiveTurns),
    body_text: buildSessionBodyText(effectiveTurns, parsedMd.artifacts),
  };
}

function mapDbRowToIndexRow(row: DbSessionRow): SessionIndexRow {
  return {
    id: row.id,
    agent: row.agent,
    relPath: row.rel_path,
    format: row.format === 'md' ? 'md' : 'json',
    title: row.title,
    machine: row.machine,
    project: row.project,
    git_branch: row.git_branch,
    git_commit: row.git_commit,
    created_at: row.created_at,
    updated_at: row.updated_at,
    turn_count: Number(row.turn_count) || 0,
    source_hash: row.source_hash,
    preview: row.preview,
  };
}

/**
 * 封装 `<vaultDir>/.local/vault.sqlite` 的同步连接与所有索引、全文检索、增量缓存及元数据操作。
 * 实现 `Disposable` 接口，支持 `using` 或 `try ... finally { db.close(); }` 确定性释放文件锁。
 */
export class VaultDb implements Disposable {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath, { timeout: 5000 });
    this.initialize();
  }

  private initialize(): void {
    // 启用 WAL 提升并发读写性能，NORMAL 同步级别兼顾持久化与速度，busy_timeout 缓解瞬时并发竞争
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        agent TEXT NOT NULL,
        id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        format TEXT NOT NULL,
        title TEXT NOT NULL,
        machine TEXT NOT NULL,
        project TEXT NOT NULL,
        git_branch TEXT NOT NULL,
        git_commit TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        turn_count INTEGER NOT NULL,
        source_hash TEXT NOT NULL,
        file_mtime_ms REAL NOT NULL,
        file_size INTEGER NOT NULL,
        preview TEXT NOT NULL,
        body_text TEXT NOT NULL,
        PRIMARY KEY (agent, id)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_rel_path ON sessions(rel_path);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent);

      CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
        agent UNINDEXED,
        id UNINDEXED,
        title,
        project,
        body_text,
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS source_cache (
        source_path TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  /**
   * 显式关闭 SQLite 连接（幂等），确保 Windows 释放 `.sqlite` / `-wal` / `-shm` 文件锁。
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * 在事务中执行回调，异常时自动回滚。
   */
  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败，保留原始错误
      }
      throw err;
    }
  }

  /**
   * 单条写入或更新 `sessions` 与 `sessions_fts`（保持 `rowid` 一致以加速联表检索）。
   */
  private upsertSessionRowInternal(row: UpsertSessionRowInput): void {
    const existing = this.db
      .prepare('SELECT rowid FROM sessions WHERE agent = ? AND id = ?')
      .get(row.agent, row.id) as { rowid: number } | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE sessions SET
            rel_path = ?,
            format = ?,
            title = ?,
            machine = ?,
            project = ?,
            git_branch = ?,
            git_commit = ?,
            created_at = ?,
            updated_at = ?,
            turn_count = ?,
            source_hash = ?,
            file_mtime_ms = ?,
            file_size = ?,
            preview = ?,
            body_text = ?
          WHERE rowid = ?`,
        )
        .run(
          row.relPath,
          row.format,
          row.title,
          row.machine,
          row.project,
          row.git_branch,
          row.git_commit,
          row.created_at,
          row.updated_at,
          row.turn_count,
          row.source_hash,
          row.file_mtime_ms,
          row.file_size,
          row.preview,
          row.body_text,
          existing.rowid,
        );

      this.db.prepare('DELETE FROM sessions_fts WHERE rowid = ?').run(existing.rowid);
      this.db
        .prepare(
          'INSERT INTO sessions_fts(rowid, agent, id, title, project, body_text) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(existing.rowid, row.agent, row.id, row.title, row.project, row.body_text);
      return;
    }

    const insertRes = this.db
      .prepare(
        `INSERT INTO sessions(
          agent, id, rel_path, format, title, machine, project,
          git_branch, git_commit, created_at, updated_at, turn_count,
          source_hash, file_mtime_ms, file_size, preview, body_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.agent,
        row.id,
        row.relPath,
        row.format,
        row.title,
        row.machine,
        row.project,
        row.git_branch,
        row.git_commit,
        row.created_at,
        row.updated_at,
        row.turn_count,
        row.source_hash,
        row.file_mtime_ms,
        row.file_size,
        row.preview,
        row.body_text,
      );

    this.db
      .prepare(
        'INSERT INTO sessions_fts(rowid, agent, id, title, project, body_text) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        insertRes.lastInsertRowid,
        row.agent,
        row.id,
        row.title,
        row.project,
        row.body_text,
      );
  }

  /**
   * 写入或更新单条会话记录（带事务保护，同时同步 FTS5 索引）。
   */
  upsertSessionRow(row: UpsertSessionRowInput): void {
    this.runInTransaction(() => {
      this.upsertSessionRowInternal(row);
    });
  }

  /**
   * 从磁盘 `<vaultDir>/sessions/` 同步索引（递归扫描 `.json` 与旧版 `.md`）。
   *
   * - 默认采用增量同步：若 `(rel_path, file_mtime_ms, file_size)` 未变化则直接跳过磁盘读取与解析；
   * - 若同一 `(agent, id)` 同时存在 `.json` 和旧版 `.md`，规范化 `.json` 始终优先生效；
   * - 磁盘上已被删除的文件会自动从 `sessions` 与 `sessions_fts` 中移除；
   * - `force: true` 时在事务内重建全部索引记录。
   */
  syncFromDisk(vaultDir: string, options: { force?: boolean } = {}): SyncFromDiskResult {
    const resolvedVault = path.resolve(vaultDir);
    const force = Boolean(options.force);
    const diskFiles = walkSessionFiles(resolvedVault);
    const currentSanitizerVer = this.getMeta(INDEX_SANITIZER_META_KEY);
    const needsDshReindex = currentSanitizerVer !== INDEX_SANITIZER_VERSION;

    const existingByRelPath = new Map<
      string,
      { rowid: number; agent: string; id: string; format: string; mtimeMs: number; size: number }
    >();
    if (!force) {
      const existingRows = this.db
        .prepare('SELECT rowid, agent, id, rel_path, format, file_mtime_ms, file_size FROM sessions')
        .all() as Array<{
        rowid: number;
        agent: string;
        id: string;
        rel_path: string;
        format: string;
        file_mtime_ms: number;
        file_size: number;
      }>;
      for (const r of existingRows) {
        existingByRelPath.set(r.rel_path, {
          rowid: r.rowid,
          agent: r.agent,
          id: r.id,
          format: r.format,
          mtimeMs: r.file_mtime_ms,
          size: r.file_size,
        });
      }
    }

    const claimedJsonKeys = new Set<string>();
    const liveRelPaths = new Set<string>();
    const toUpsert: UpsertSessionRowInput[] = [];
    let unchanged = 0;

    for (const file of diskFiles) {
      const existing = !force ? existingByRelPath.get(file.relPath) : undefined;
      // 增量快速路径：文件路径、修改时间戳与字节大小均未变时直接复用现有索引行
      // 仅当索引清洗版本升级时对 DSH 缓存行重算 turn_count / preview / body_text
      if (
        existing &&
        !(needsDshReindex && existing.agent.toLowerCase() === 'dsh') &&
        Math.abs(existing.mtimeMs - file.mtimeMs) < 0.001 &&
        existing.size === file.size
      ) {
        const key = `${existing.agent}::${existing.id}`;
        if (file.format === 'json') {
          claimedJsonKeys.add(key);
          liveRelPaths.add(file.relPath);
          unchanged += 1;
        } else if (!claimedJsonKeys.has(key)) {
          liveRelPaths.add(file.relPath);
          unchanged += 1;
        }
        continue;
      }

      const parsed = parseDiskSessionFile(file);
      if (!parsed || !parsed.id) {
        continue;
      }

      const key = `${parsed.agent}::${parsed.id}`;
      if (file.format === 'json') {
        claimedJsonKeys.add(key);
      } else if (claimedJsonKeys.has(key)) {
        // 同 (agent, id) 已有规范化 JSON，跳过旧版 Markdown 以免覆盖
        continue;
      }

      liveRelPaths.add(file.relPath);
      toUpsert.push(parsed);
    }

    const removedRowIds: number[] = [];
    if (!force) {
      for (const [relPath, info] of existingByRelPath.entries()) {
        if (!liveRelPaths.has(relPath)) {
          removedRowIds.push(info.rowid);
        }
      }
    }

    let removedCount = removedRowIds.length;
    if (force || toUpsert.length > 0 || removedRowIds.length > 0 || needsDshReindex) {
      this.runInTransaction(() => {
        if (force) {
          const prevCountRow = this.db
            .prepare('SELECT COUNT(*) AS cnt FROM sessions')
            .get() as { cnt: number };
          removedCount = Math.max(0, Number(prevCountRow?.cnt || 0) - toUpsert.length);
          this.db.exec('DELETE FROM sessions; DELETE FROM sessions_fts;');
        } else if (removedRowIds.length > 0) {
          const delSess = this.db.prepare('DELETE FROM sessions WHERE rowid = ?');
          const delFts = this.db.prepare('DELETE FROM sessions_fts WHERE rowid = ?');
          for (const rowid of removedRowIds) {
            delSess.run(rowid);
            delFts.run(rowid);
          }
        }

        for (const row of toUpsert) {
          this.upsertSessionRowInternal(row);
        }

        if (needsDshReindex) {
          this.db
            .prepare('INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)')
            .run(INDEX_SANITIZER_META_KEY, INDEX_SANITIZER_VERSION);
        }
      });
    }

    return {
      scanned: diskFiles.length,
      upserted: toUpsert.length,
      unchanged,
      removed: removedCount,
    };
  }

  /**
   * 构造复用于列表与检索的公共元信息 `WHERE` 子句与绑定参数。
   */
  private buildFilterClauses(
    filter: SessionQueryFilter,
    alias: string,
  ): { clauses: string[]; params: SQLInputValue[] } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    const prefix = alias ? `${alias}.` : '';

    if (filter.agent && filter.agent.trim()) {
      clauses.push(`LOWER(${prefix}agent) = LOWER(?)`);
      params.push(filter.agent.trim());
    }
    if (filter.machine && filter.machine.trim()) {
      clauses.push(`LOWER(${prefix}machine) LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLikePattern(filter.machine.trim().toLowerCase())}%`);
    }
    if (filter.projectExact !== undefined) {
      // 精确项目匹配：支持空串 "" 匹配未分配项目的会话，且 "D:/Code/app" 绝不误命中 "D:/Code/app-v2"
      clauses.push(`TRIM(COALESCE(${prefix}project, '')) = ?`);
      params.push(filter.projectExact.trim());
    }
    if (filter.project && filter.project.trim()) {
      clauses.push(`LOWER(${prefix}project) LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLikePattern(filter.project.trim().toLowerCase())}%`);
    }
    const sinceIso = normalizeSinceBound(filter.since);
    if (sinceIso) {
      clauses.push(`COALESCE(NULLIF(${prefix}updated_at, ''), ${prefix}created_at) >= ?`);
      params.push(sinceIso);
    }

    return { clauses, params };
  }

  /**
   * 按条件列出并分页返回会话索引记录与总条数。
   */
  listSessions(
    filter: SessionQueryFilter = {},
  ): { sessions: SessionIndexRow[]; total: number } {
    const { clauses, params } = this.buildFilterClauses(filter, '');
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM sessions ${whereSql}`)
      .get(...params) as { total: number } | undefined;
    const total = Number(countRow?.total ?? 0);

    const orderSql = `ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC, rel_path ASC`;
    const limitVal =
      typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
        ? Math.floor(filter.limit)
        : null;
    const offsetVal =
      typeof filter.offset === 'number' && Number.isFinite(filter.offset) && filter.offset > 0
        ? Math.floor(filter.offset)
        : 0;

    let sql = `
      SELECT agent, id, rel_path, format, title, machine, project,
             git_branch, git_commit, created_at, updated_at, turn_count,
             source_hash, preview
      FROM sessions
      ${whereSql}
      ${orderSql}
    `;
    const queryParams: SQLInputValue[] = [...params];
    if (limitVal !== null) {
      sql += ' LIMIT ? OFFSET ?';
      queryParams.push(limitVal, offsetVal);
    } else if (offsetVal > 0) {
      sql += ' LIMIT -1 OFFSET ?';
      queryParams.push(offsetVal);
    }

    const rows = this.db.prepare(sql).all(...queryParams) as unknown as DbSessionRow[];
    return {
      sessions: rows.map(mapDbRowToIndexRow),
      total,
    };
  }

  /**
   * 全文检索会话：
   * - 长度 >= 3 个 Unicode 码点的分词走 FTS5 `trigram` 倒排索引 + BM25 加权（title:10, project:5, body:1），
   *   并用双引号转义每个分词防止 `-`/`*`/`:`/`NOT` 等特殊符号触发 FTS5 语法错误；
   * - 长度 < 3 的短词（如 `"AI"`、`"会话"`）自动走 `LIKE '%...%' ESCAPE '\'` 兜底，
   *   支持纯短词查询以及“长词 FTS5 + 短词 LIKE”混合查询。
   */
  searchSessions(
    filter: SessionSearchFilter,
  ): { results: SearchResultRow[]; total: number } {
    const rawQuery = String(filter.query ?? '').trim();
    if (!rawQuery) {
      const listed = this.listSessions(filter);
      return {
        results: listed.sessions.map((row) => ({
          ...row,
          score: 1,
          snippet: row.preview,
        })),
        total: listed.total,
      };
    }

    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    // 使用 Array.from 按 Unicode 码点计数（trigram 分词器以 3 个码点为最小索引单元）
    const ftsTokens = tokens.filter((t) => Array.from(t).length >= 3);
    const shortTokens = tokens.filter((t) => Array.from(t).length < 3);

    const limitVal =
      typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
        ? Math.floor(filter.limit)
        : null;
    const offsetVal =
      typeof filter.offset === 'number' && Number.isFinite(filter.offset) && filter.offset > 0
        ? Math.floor(filter.offset)
        : 0;

    if (ftsTokens.length > 0) {
      // 将每个长词包装为双引号字面短语（内部 `"` 翻倍），彻底免疫 FTS5 特殊操作符语法报错
      const ftsMatchExpr = ftsTokens
        .map((tok) => `"${tok.replace(/"/g, '""')}"`)
        .join(' ');

      const { clauses, params } = this.buildFilterClauses(filter, 's');
      clauses.unshift('sessions_fts MATCH ?');
      const baseParams: SQLInputValue[] = [ftsMatchExpr, ...params];

      for (const shortTok of shortTokens) {
        const pattern = `%${escapeLikePattern(shortTok.toLowerCase())}%`;
        clauses.push(
          `(LOWER(s.title) LIKE ? ESCAPE '\\' OR LOWER(s.project) LIKE ? ESCAPE '\\' OR LOWER(s.body_text) LIKE ? ESCAPE '\\')`,
        );
        baseParams.push(pattern, pattern, pattern);
      }

      const whereSql = `WHERE ${clauses.join(' AND ')}`;
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM sessions_fts
           JOIN sessions s ON s.rowid = sessions_fts.rowid
           ${whereSql}`,
        )
        .get(...baseParams) as { total: number } | undefined;
      const total = Number(countRow?.total ?? 0);

      let sql = `
        SELECT s.agent, s.id, s.rel_path, s.format, s.title, s.machine, s.project,
               s.git_branch, s.git_commit, s.created_at, s.updated_at, s.turn_count,
               s.source_hash, s.preview, s.body_text,
               bm25(sessions_fts, 0, 0, 10.0, 5.0, 1.0) AS bm25_score
        FROM sessions_fts
        JOIN sessions s ON s.rowid = sessions_fts.rowid
        ${whereSql}
        ORDER BY bm25_score ASC, COALESCE(NULLIF(s.updated_at, ''), s.created_at) DESC, s.rel_path ASC
      `;
      const queryParams: SQLInputValue[] = [...baseParams];
      if (limitVal !== null) {
        sql += ' LIMIT ? OFFSET ?';
        queryParams.push(limitVal, offsetVal);
      } else if (offsetVal > 0) {
        sql += ' LIMIT -1 OFFSET ?';
        queryParams.push(offsetVal);
      }

      const rows = this.db.prepare(sql).all(...queryParams) as unknown as DbSessionRow[];
      const results: SearchResultRow[] = rows.map((row) => {
        const rawBm25 = Number(row.bm25_score);
        // SQLite bm25() 返回负值且越负相关性越高，转换为正数便于调用方排序与展示
        const score = Number.isFinite(rawBm25)
          ? Math.max(0.01, Number((-rawBm25).toFixed(4)))
          : 1;
        const snippet = extractMatchSnippet(
          row.body_text ?? '',
          row.title,
          row.project,
          row.preview,
          rawQuery,
          tokens,
        );
        return {
          ...mapDbRowToIndexRow(row),
          score,
          snippet,
        };
      });

      return { results, total };
    }

    // 纯短词查询（全部 token 长度 < 3，如 "AI" / "会话"）：直接走 LIKE 匹配与相关性加权
    const { clauses, params } = this.buildFilterClauses(filter, 's');
    const scoreTerms: string[] = [];
    const scoreParams: SQLInputValue[] = [];
    const whereParams: SQLInputValue[] = [...params];

    for (const shortTok of shortTokens) {
      const pattern = `%${escapeLikePattern(shortTok.toLowerCase())}%`;
      clauses.push(
        `(LOWER(s.title) LIKE ? ESCAPE '\\' OR LOWER(s.project) LIKE ? ESCAPE '\\' OR LOWER(s.body_text) LIKE ? ESCAPE '\\')`,
      );
      whereParams.push(pattern, pattern, pattern);

      scoreTerms.push(
        `(CASE WHEN LOWER(s.title) LIKE ? ESCAPE '\\' THEN 10 ELSE 0 END + ` +
          `CASE WHEN LOWER(s.project) LIKE ? ESCAPE '\\' THEN 5 ELSE 0 END + ` +
          `CASE WHEN LOWER(s.body_text) LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END)`,
      );
      scoreParams.push(pattern, pattern, pattern);
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM sessions s ${whereSql}`)
      .get(...whereParams) as { total: number } | undefined;
    const total = Number(countRow?.total ?? 0);

    const scoreExpr = scoreTerms.length > 0 ? scoreTerms.join(' + ') : '1';
    let sql = `
      SELECT s.agent, s.id, s.rel_path, s.format, s.title, s.machine, s.project,
             s.git_branch, s.git_commit, s.created_at, s.updated_at, s.turn_count,
             s.source_hash, s.preview, s.body_text,
             (${scoreExpr}) AS like_score
      FROM sessions s
      ${whereSql}
      ORDER BY like_score DESC, COALESCE(NULLIF(s.updated_at, ''), s.created_at) DESC, s.rel_path ASC
    `;
    const queryParams: SQLInputValue[] = [...scoreParams, ...whereParams];
    if (limitVal !== null) {
      sql += ' LIMIT ? OFFSET ?';
      queryParams.push(limitVal, offsetVal);
    } else if (offsetVal > 0) {
      sql += ' LIMIT -1 OFFSET ?';
      queryParams.push(offsetVal);
    }

    const rows = this.db.prepare(sql).all(...queryParams) as unknown as DbSessionRow[];
    const results: SearchResultRow[] = rows.map((row) => ({
      ...mapDbRowToIndexRow(row),
      score: Math.max(1, Number(row.like_score ?? 1)),
      snippet: extractMatchSnippet(
        row.body_text ?? '',
        row.title,
        row.project,
        row.preview,
        rawQuery,
        tokens,
      ),
    }));

    return { results, total };
  }

  /**
   * 按精确 `project` 路径聚合全部匹配会话，返回按最新活跃时间降序排列的项目摘要列表。
   * 当提供 `query` 时复用与 `searchSessions()` 完全一致的 FTS5 trigram + `< 3` 字符 LIKE 过滤逻辑，
   * 确保仅返回包含命中会话的项目及精确的匹配会话计数。
   */
  listProjects(filter: ProjectListFilter = {}): ProjectGroupSummary[] {
    const rawQuery = String(filter.query ?? '').trim();
    const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    const ftsTokens = tokens.filter((t) => Array.from(t).length >= 3);
    const shortTokens = tokens.filter((t) => Array.from(t).length < 3);

    const { clauses, params } = this.buildFilterClauses(
      {
        agent: filter.agent,
        machine: filter.machine,
        since: filter.since,
      },
      's',
    );

    let fromSql = 'FROM sessions s';
    const queryParams: SQLInputValue[] = [];

    if (ftsTokens.length > 0) {
      const ftsMatchExpr = ftsTokens
        .map((tok) => `"${tok.replace(/"/g, '""')}"`)
        .join(' ');
      fromSql = 'FROM sessions_fts JOIN sessions s ON s.rowid = sessions_fts.rowid';
      clauses.unshift('sessions_fts MATCH ?');
      queryParams.push(ftsMatchExpr, ...params);
    } else {
      queryParams.push(...params);
    }

    for (const shortTok of shortTokens) {
      const pattern = `%${escapeLikePattern(shortTok.toLowerCase())}%`;
      clauses.push(
        `(LOWER(s.title) LIKE ? ESCAPE '\\' OR LOWER(s.project) LIKE ? ESCAPE '\\' OR LOWER(s.body_text) LIKE ? ESCAPE '\\')`,
      );
      queryParams.push(pattern, pattern, pattern);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    // 仅读取轻量元信息列并按时间倒序排列，使首个非空 git_branch 即为该项目最近活跃分支
    const rows = this.db
      .prepare(
        `SELECT COALESCE(s.project, '') AS project,
                s.agent,
                s.machine,
                s.git_branch,
                s.turn_count,
                COALESCE(NULLIF(s.updated_at, ''), s.created_at) AS effective_ts
         ${fromSql}
         ${whereSql}
         ORDER BY effective_ts DESC, s.rel_path ASC`,
      )
      .all(...queryParams) as Array<{
      project: string;
      agent: string;
      machine: string;
      git_branch: string;
      turn_count: number;
      effective_ts: string;
    }>;

    const grouped = new Map<
      string,
      {
        project: string;
        sessionCount: number;
        totalTurns: number;
        latestUpdatedAt: string;
        agents: Set<string>;
        machines: Set<string>;
        gitBranch: string;
      }
    >();

    for (const row of rows) {
      const projectKey = row.project ? row.project.trim() : '';
      let bucket = grouped.get(projectKey);
      if (!bucket) {
        bucket = {
          project: projectKey,
          sessionCount: 0,
          totalTurns: 0,
          latestUpdatedAt: row.effective_ts || '',
          agents: new Set<string>(),
          machines: new Set<string>(),
          gitBranch: '',
        };
        grouped.set(projectKey, bucket);
      }

      bucket.sessionCount += 1;
      bucket.totalTurns += Number(row.turn_count) || 0;
      if (row.effective_ts && row.effective_ts > bucket.latestUpdatedAt) {
        bucket.latestUpdatedAt = row.effective_ts;
      }
      if (row.agent) {
        bucket.agents.add(row.agent);
      }
      if (row.machine) {
        bucket.machines.add(row.machine);
      }
      if (!bucket.gitBranch && row.git_branch && row.git_branch.trim()) {
        bucket.gitBranch = row.git_branch.trim();
      }
    }

    const summaries: ProjectGroupSummary[] = [];
    for (const bucket of grouped.values()) {
      summaries.push({
        project: bucket.project,
        displayName: deriveProjectDisplayName(bucket.project),
        sessionCount: bucket.sessionCount,
        totalTurns: bucket.totalTurns,
        latestUpdatedAt: bucket.latestUpdatedAt,
        agents: [...bucket.agents].sort(),
        machines: [...bucket.machines].sort(),
        gitBranch: bucket.gitBranch,
      });
    }

    summaries.sort((a, b) => {
      if (a.latestUpdatedAt !== b.latestUpdatedAt) {
        return a.latestUpdatedAt > b.latestUpdatedAt ? -1 : 1;
      }
      if (a.project !== b.project) {
        return a.project < b.project ? -1 : 1;
      }
      return 0;
    });

    return summaries;
  }

  /**
   * 聚合整个 Vault 内所有去重排序后的 `agents`、`machines`、`projects` 筛选项。
   */
  getFacets(): VaultFacets {
    const agents = (
      this.db
        .prepare("SELECT DISTINCT agent AS val FROM sessions WHERE agent != '' ORDER BY agent ASC")
        .all() as Array<{ val: string }>
    ).map((r) => r.val);

    const machines = (
      this.db
        .prepare(
          "SELECT DISTINCT machine AS val FROM sessions WHERE machine != '' ORDER BY machine ASC",
        )
        .all() as Array<{ val: string }>
    ).map((r) => r.val);

    const projects = (
      this.db
        .prepare(
          "SELECT DISTINCT project AS val FROM sessions WHERE project != '' ORDER BY project ASC",
        )
        .all() as Array<{ val: string }>
    ).map((r) => r.val);

    return { agents, machines, projects };
  }

  /**
   * 统计每个 Agent 在 Vault 中的会话数。
   */
  getAgentCounts(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT agent, COUNT(*) AS cnt FROM sessions GROUP BY agent ORDER BY agent ASC')
      .all() as Array<{ agent: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[row.agent] = Number(row.cnt) || 0;
    }
    return counts;
  }

  /**
   * 返回按更新时间降序排列的全量会话索引列表。
   */
  getAllSessions(): SessionIndexRow[] {
    const rows = this.db
      .prepare(
        `SELECT agent, id, rel_path, format, title, machine, project,
                git_branch, git_commit, created_at, updated_at, turn_count,
                source_hash, preview
         FROM sessions
         ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC, rel_path ASC`,
      )
      .all() as unknown as DbSessionRow[];
    return rows.map(mapDbRowToIndexRow);
  }

  /**
   * 获取当前索引中所有已占用的 `relPath` 集合（用于写入新会话时检测文件名碰撞）。
   */
  getUsedRelPaths(): Set<string> {
    const rows = this.db.prepare('SELECT rel_path FROM sessions').all() as Array<{
      rel_path: string;
    }>;
    return new Set(rows.map((r) => r.rel_path));
  }

  /**
   * 按精确联合主键 `(agent, id)` 查找单条会话索引记录。
   */
  findByKey(agent: string, id: string): SessionIndexRow | null {
    const row = this.db
      .prepare(
        `SELECT agent, id, rel_path, format, title, machine, project,
                git_branch, git_commit, created_at, updated_at, turn_count,
                source_hash, preview
         FROM sessions
         WHERE agent = ? AND id = ?`,
      )
      .get(agent, id) as unknown as DbSessionRow | undefined;
    return row ? mapDbRowToIndexRow(row) : null;
  }

  /**
   * 按精确 ID、精确 relPath、无扩展文件名、或前缀查找匹配的会话列表。
   * 当同一优先级命中多条记录（例如跨 Agent 同名 ID 且未传 `agent`）时，完整返回所有命中项交由上层判重报错。
   */
  findMatches(needle: string, agent?: string): SessionIndexRow[] {
    const trimmed = String(needle ?? '').trim();
    if (!trimmed) return [];

    const normalizedRel = toForwardSlash(trimmed);
    const agentFilter = agent?.trim() || '';
    const agentClause = agentFilter ? ' AND LOWER(agent) = LOWER(?)' : '';
    const agentParams: SQLInputValue[] = agentFilter ? [agentFilter] : [];

    const selectCols = `
      SELECT agent, id, rel_path, format, title, machine, project,
             git_branch, git_commit, created_at, updated_at, turn_count,
             source_hash, preview
      FROM sessions
    `;

    // 第 1 优先级：精确 ID 或精确 rel_path
    const exactRows = this.db
      .prepare(`${selectCols} WHERE (id = ? OR rel_path = ?)${agentClause} ORDER BY agent ASC, id ASC`)
      .all(trimmed, normalizedRel, ...agentParams) as unknown as DbSessionRow[];
    if (exactRows.length > 0) {
      return exactRows.map(mapDbRowToIndexRow);
    }

    // 第 2 优先级：无扩展名 basename 或 sanitized ID 精确命中
    const safeNeedle = sanitizeId(trimmed);
    const allScoped = (
      agentFilter
        ? (this.db
            .prepare(`${selectCols} WHERE LOWER(agent) = LOWER(?) ORDER BY agent ASC, id ASC`)
            .all(agentFilter) as unknown as DbSessionRow[])
        : (this.db
            .prepare(`${selectCols} ORDER BY agent ASC, id ASC`)
            .all() as unknown as DbSessionRow[])
    ).map(mapDbRowToIndexRow);

    const exactSecondary = allScoped.filter((row) => {
      const ext = path.posix.extname(row.relPath);
      const base = path.posix.basename(row.relPath, ext);
      return base === trimmed || sanitizeId(row.id) === safeNeedle;
    });
    if (exactSecondary.length > 0) {
      return exactSecondary;
    }

    // 第 3 优先级：区分大小写的 ID 或 sanitized ID 前缀匹配
    const prefixCs = allScoped.filter(
      (row) => row.id.startsWith(trimmed) || sanitizeId(row.id).startsWith(safeNeedle),
    );
    if (prefixCs.length > 0) {
      return prefixCs;
    }

    // 第 4 优先级：忽略大小写的 ID 前缀匹配
    const lowerNeedle = trimmed.toLowerCase();
    return allScoped.filter((row) => row.id.toLowerCase().startsWith(lowerNeedle));
  }

  /**
   * 创建基于 SQLite `source_cache` 表的增量源文件指纹缓存适配器。
   */
  createSourceFileCache(): SourceFileCache {
    const getStmt = this.db.prepare(
      'SELECT fingerprint, session_id FROM source_cache WHERE source_path = ?',
    );
    const setStmt = this.db.prepare(
      `INSERT INTO source_cache(source_path, agent, session_id, fingerprint, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_path) DO UPDATE SET
         agent = excluded.agent,
         session_id = excluded.session_id,
         fingerprint = excluded.fingerprint,
         updated_at = excluded.updated_at`,
    );

    return {
      get(sourcePath: string): SourceFileCacheHit | null {
        const key = normalizeSourceCacheKey(sourcePath);
        const row = getStmt.get(key) as { fingerprint: string; session_id: string } | undefined;
        if (!row) return null;
        return {
          fingerprint: row.fingerprint,
          sessionId: row.session_id,
        };
      },
      set(sourcePath: string, entry: SourceFileCacheEntry): void {
        const key = normalizeSourceCacheKey(sourcePath);
        setStmt.run(key, entry.agent, entry.sessionId, entry.fingerprint, entry.updatedAt);
      },
    };
  }

  /**
   * 读取 `kv_meta` 键值元数据（例如 `last_pull_at`）。
   */
  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  /**
   * 写入或更新 `kv_meta` 键值元数据。
   */
  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO kv_meta(key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }
}

/**
 * 打开指定 Vault 目录对应的本地 SQLite 索引库（调用方须负责关闭连接）。
 */
export function openVaultDb(vaultDir: string): VaultDb {
  return new VaultDb(getVaultDbPath(vaultDir));
}

/**
 * 打开 Vault SQLite 连接执行同步回调，并在 `finally` 中确定性关闭连接释放文件锁。
 */
export function withVaultDb<T>(vaultDir: string, fn: (db: VaultDb) => T): T {
  const db = openVaultDb(vaultDir);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * 打开 Vault SQLite 连接执行异步回调，并在 `finally` 中确定性关闭连接释放文件锁。
 */
export async function withVaultDbAsync<T>(
  vaultDir: string,
  fn: (db: VaultDb) => Promise<T>,
): Promise<T> {
  const db = openVaultDb(vaultDir);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}
