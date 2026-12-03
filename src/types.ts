/**
 * SessionDock 核心类型定义模块 (Core Shared Types)
 *
 * 集中声明跨模块共享的会话数据结构、项目聚合模型、配置模型、索引与检索结果、同步后端契约、
 * 适配器上下文以及端到端加密信封格式，供 adapters / vault / mcp / viewer / cli 统一复用。
 *
 * 注意：严格遵循 Node 26 原生 TypeScript 擦除模式（erasableSyntaxOnly + verbatimModuleSyntax），
 * 仅使用 `type` / `interface`，不使用 `enum` 或 `namespace`。
 */

/** 支持的 Agent 名称；保留开放字符串联合以兼容自定义适配器 */
export type AgentName = 'antigravity' | 'dsh' | 'claude' | 'codex' | (string & {});

/** 对话轮次角色 */
export type TurnRole = 'user' | 'assistant';

/** 规范化后的单轮对话记录 */
export interface SessionTurn {
  role: TurnRole;
  timestamp: string;
  text: string;
  tools: string[];
}

/** 写入前的宽松轮次输入（允许省略 timestamp / tools，写入时自动规范化） */
export interface SessionTurnInput {
  role: TurnRole;
  timestamp?: string;
  text?: string;
  tools?: string[];
}

/** 规范化后的会话产物（例如 Antigravity brain 中的 plan / walkthrough 文档） */
export interface SessionArtifact {
  name: string;
  content: string;
}

/** 写入前的宽松产物输入 */
export interface SessionArtifactInput {
  name: string;
  content?: string;
}

/** 项目关联的 Git 上下文快照（可选） */
export interface SessionGitContext {
  branch?: string;
  commit?: string;
}

/**
 * Vault v0.2 规范化会话 JSON 结构（schemaVersion: 2）。
 * 作为 `sessions/<agent>/<YYYY-MM>/<id>.json` 的磁盘权威存储格式。
 */
export interface CanonicalSession {
  schemaVersion: 2;
  id: string;
  agent: string;
  title: string;
  machine: string;
  project: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  git?: SessionGitContext;
  sourceHash: string;
  turnCount: number;
  turns: SessionTurn[];
  artifacts: SessionArtifact[];
}

/**
 * 适配器采集或外部导入产生的写入前会话对象。
 * 兼容 camelCase 与 snake_case 时间/哈希字段，便于迁移旧版数据与单元测试构造。
 */
export interface SessionInput {
  id: string;
  agent: string;
  title?: string;
  machine?: string;
  project?: string;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
  model?: string;
  git?: SessionGitContext;
  sourceHash?: string;
  source_hash?: string;
  sourcePath?: string;
  turns?: SessionTurnInput[];
  artifacts?: SessionArtifactInput[];
}

/** 本地 SQLite 索引表 `sessions` 返回的单条会话摘要 */
export interface SessionIndexRow {
  id: string;
  agent: string;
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
  preview: string;
}

/** 全文检索返回结果（包含 BM25 / 相关性评分与命中片段） */
export interface SearchResultRow extends SessionIndexRow {
  score: number;
  snippet: string;
}

/** 跨整个 Vault 聚合得到的筛选维度（不受分页截断影响） */
export interface VaultFacets {
  agents: string[];
  machines: string[];
  projects: string[];
}

/**
 * 按项目路径聚合的会话分组摘要，用于 Web Viewer 左侧项目树（Project Accordion）与 `/api/projects`。
 */
export interface ProjectGroupSummary {
  /** 规范化后的完整项目路径；无关联项目时为空字符串 `""` */
  project: string;
  /** 项目展示名称（最后一段非空路径名，空项目时为 `'Unassigned'`） */
  displayName: string;
  /** 该项目下匹配的会话总数 */
  sessionCount: number;
  /** 该项目下匹配会话的累计对话轮次 */
  totalTurns: number;
  /** 该项目下最近一次更新的 ISO 时间戳 */
  latestUpdatedAt: string;
  /** 该项目下出现过的去重排序 Agent 列表 */
  agents: string[];
  /** 该项目下出现过的去重排序机器名列表 */
  machines: string[];
  /** 该项目下最近非空 Git 分支名（无记录时为空字符串） */
  gitBranch: string;
}

/** 读取会话内容时的渲染模式 */
export type ReadSessionMode = 'resume_pack' | 'compact' | 'full' | 'json';

/** `readSession()` 的结构化返回对象 */
export interface ReadSessionResult {
  meta: Record<string, unknown>;
  content: string;
  mode: ReadSessionMode;
  relPath: string;
  filePath: string;
  session: CanonicalSession;
}

/** 单个 Agent 适配器的配置项 */
export interface AgentConfigEntry {
  enabled: boolean;
  paths: string[];
  /**
   * 是否采集不含任何用户输入（`role === 'user'`）的内部子代理 / Swarm Worker 会话记录。
   * 默认为 `false`（仅采集真实用户发起的主对话，过滤系统内部子任务噪声）。
   */
  includeSubagents?: boolean;
}

/** Git / 同步后端配置 */
export interface SyncConfig {
  backend: 'git' | (string & {});
  timeoutMs: number;
  autoRetryPush: boolean;
}

/** 后台文件监听守护进程 (`watch`) 配置 */
export interface WatchConfig {
  debounceMs: number;
  maxWaitMs: number;
  push: boolean;
}

/** MCP Server 相关配置（含延迟拉取 TTL） */
export interface McpConfig {
  lazyPullTtlSeconds: number;
}

/** DSH 会话中继加密配置 */
export interface RelayConfig {
  passphraseEnv: string;
}

/** SessionDock 完整运行时配置 */
export interface SessionDockConfig {
  vaultDir: string;
  machine: string;
  redactSecrets: boolean;
  agents: Record<string, AgentConfigEntry>;
  sync: SyncConfig;
  watch: WatchConfig;
  mcp: McpConfig;
  relay: RelayConfig;
}

/** 向后兼容别名（保留以平滑兼容旧版 `AgentVaultConfig` 引用） */
export type AgentVaultConfig = SessionDockConfig;

/** 调用 `loadConfig()` / `resolveVaultDir()` 时可传入的部分覆盖参数 */
export interface ConfigOverrides {
  configPath?: string;
  vaultDir?: string;
  machine?: string;
  redactSecrets?: boolean;
  agents?: Record<string, Partial<AgentConfigEntry>>;
  sync?: Partial<SyncConfig>;
  watch?: Partial<WatchConfig>;
  mcp?: Partial<McpConfig>;
  relay?: Partial<RelayConfig>;
}

/** `SourceFileCache.get()` 返回的已缓存源文件指纹记录 */
export interface SourceFileCacheHit {
  fingerprint: string;
  sessionId: string;
}

/** 写入 `SourceFileCache.set()` 的条目 */
export interface SourceFileCacheEntry {
  agent: string;
  sessionId: string;
  fingerprint: string;
  updatedAt: string;
}

/**
 * 增量扫描缓存接口，由 SQLite `source_cache` 表实现，
 * 允许适配器在源文件的 `mtimeMs:size` 指纹未变时跳过昂贵的 JSONL / Zstd 解析。
 */
export interface SourceFileCache {
  get(sourcePath: string): SourceFileCacheHit | null;
  set(sourcePath: string, entry: SourceFileCacheEntry): void;
}

/** 传递给每个 `AgentAdapter.collectSessions()` 的执行上下文 */
export interface AdapterCollectContext {
  machine: string;
  warnings: string[];
  sourceCache?: SourceFileCache;
  fullRescan?: boolean;
  /** 可选回调：适配器因指纹命中而跳过未变更源文件时调用，便于汇总统计 */
  onSkippedUnchanged?: () => void;
}

/** Agent 会话采集适配器契约 */
export interface AgentAdapter {
  name: string;
  displayName?: string;
  defaultPaths?: string[];
  collectSessions(
    agentConfig: Partial<AgentConfigEntry> | undefined,
    context: AdapterCollectContext,
  ): SessionInput[];
}

/** 同步后端 `pull()` 操作结果 */
export interface PullResult {
  pulled: boolean;
  branch: string;
  warnings: string[];
  conflictsResolved?: number;
}

/** 同步后端 `commitAndPush()` 操作结果 */
export interface PushResult {
  committed: boolean;
  pushed: boolean;
  branch: string;
  retried?: boolean;
  warnings: string[];
}

/** 同步后端状态快照 */
export interface SyncBackendStatus {
  configured: boolean;
  backend: string;
  branch?: string;
  remote?: string | null;
  dirty?: boolean;
  hasHead?: boolean;
}

/** 同步后端抽象接口（v0.2 默认实现为 `GitBackend`，预留扩展点） */
export interface SyncBackend {
  readonly name: string;
  isConfigured(): Promise<boolean>;
  pull(warnings?: string[]): Promise<PullResult>;
  commitAndPush(options: {
    message: string;
    push: boolean;
    warnings?: string[];
  }): Promise<PushResult>;
  getStatus(): Promise<SyncBackendStatus>;
}

/** `writeSessionsToVault()` 的写入统计 */
export interface WriteSessionsResult {
  written: number;
  updated: number;
  unchanged: number;
  skipped: number;
  total: number;
  files: string[];
}

/** `syncVault()` 的端到端同步结果 */
export interface SyncResult {
  pulled: boolean;
  exported: WriteSessionsResult | null;
  indexed: {
    count: number;
    agents: Record<string, number>;
  };
  committed: boolean;
  pushed: boolean;
  skippedUnchanged?: number;
  warnings: string[];
  summary: string;
}

/** 支持的端到端加密信封格式标识（新版 `session-dock-e2ee-v1` + 兼容旧版 `agent-vault-e2ee-v1`） */
export type EncryptedEnvelopeFormat = 'session-dock-e2ee-v1' | 'agent-vault-e2ee-v1';

/**
 * 端到端加密信封格式（Argon2id 密钥派生 + AES-256-GCM 认证加密）。
 * 主要用于 `dsh-relay` 加密会话包 (`relay/dsh/<id>.enc.json`)。
 */
export interface EncryptedEnvelope {
  format: EncryptedEnvelopeFormat;
  kdf: 'argon2id';
  kdfParams: {
    memory: number;
    passes: number;
    parallelism: number;
    tagLength: number;
  };
  cipher: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  aad?: string;
}

/** Markdown Frontmatter 解析后的元数据字段 */
export interface ParsedMarkdownMeta {
  id: string;
  agent: string;
  title: string;
  machine: string;
  project: string;
  created_at: string;
  updated_at: string;
  turn_count: number;
  source_hash: string;
  model?: string;
  git_branch?: string;
  git_commit?: string;
  [key: string]: string | number | undefined;
}

/** `parseSessionMarkdown()` 返回的解析结果 */
export interface ParsedMarkdownSession {
  meta: ParsedMarkdownMeta;
  turns: SessionTurn[];
  artifacts: SessionArtifact[];
  raw: string;
}
