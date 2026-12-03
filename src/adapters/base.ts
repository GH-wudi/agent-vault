/**
 * SessionDock 适配器共享基础工具模块 (Adapter Base Utilities)
 *
 * 为 Antigravity / DSH / Claude / Codex 等所有会话适配器提供统一的能力：
 * - 时间戳与项目路径规范化、内容块文本抽取、JSONL 容错解析；
 * - 递归目录遍历与代理根目录展开；
 * - 会话新鲜度比较（`compareSessionFreshness`），用于多路径去重时择优保留；
 * - 多文件确定性指纹（`buildFileFingerprint`），驱动 `sourceCache` 增量跳过；
 * - 带内存缓存与超时保护的本地 Git 上下文探测（`getProjectGitContext`）。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config.ts';
import type {
  AgentConfigEntry,
  SessionArtifact,
  SessionArtifactInput,
  SessionGitContext,
  SessionInput,
  SessionTurn,
  SessionTurnInput,
} from '../types.ts';

/** 适配器归一化后产出的标准会话记录（保证核心字段与数组均非空，兼容 `SessionInput`） */
export interface AdapterSessionRecord extends SessionInput {
  id: string;
  agent: string;
  title: string;
  machine: string;
  project: string;
  createdAt: string;
  updatedAt: string;
  turns: SessionTurn[];
  artifacts: SessionArtifact[];
  model?: string;
  git?: SessionGitContext;
  sourcePath?: string;
}

/** 构造规范化会话记录所需的参数 */
export interface CreateSessionRecordInput {
  id: string | number;
  agent: string;
  title?: string;
  machine?: string;
  project?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  turns?: readonly SessionTurnInput[];
  artifacts?: readonly SessionArtifactInput[];
  model?: string;
  git?: SessionGitContext;
  sourcePath?: string;
}

/** 可参与新鲜度比较的会话结构（兼容 camelCase 与 snake_case 字段） */
export interface ComparableSessionLike {
  updatedAt?: string;
  updated_at?: string;
  createdAt?: string;
  created_at?: string;
  turns?: readonly unknown[];
  artifacts?: readonly unknown[];
}

/** 将未知异常对象安全格式化为可读字符串 */
export function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 将数字时间戳（秒或毫秒）或 ISO 字符串规范化为标准 ISO-8601 字符串。
 * 无法解析的空值返回 `''`；无法转为有效日期的非空字符串保留原值便于排障。
 */
export function normalizeTimestamp(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    // 1e11 约为 1973 年毫秒时间戳或 5138 年秒时间戳，可可靠区分秒级与毫秒级 epoch
    const ms = value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const str = String(value).trim();
  if (!str) return '';
  if (/^\d{10,16}$/.test(str)) {
    const num = Number(str);
    const ms = str.length <= 10 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? str : d.toISOString();
}

/**
 * 规范化项目/工作区路径：
 * - 统一转为正斜杠 `/`；
 * - 将 Windows 盘符小写字母规范为大写（例如 `d:/Code/foo` -> `D:/Code/foo`、`d:` -> `D:`），
 *   避免 Antigravity（常见 `d:\...`）与 DSH/Codex/Claude（常见 `D:\...`）被拆分成两个重复项目分组；
 * - 移除末尾多余斜杠（保留 `/` 与 `C:/` 根目录）。
 */
export function normalizeProjectPath(p: string | null | undefined): string {
  if (!p || typeof p !== 'string') return '';
  let out = p.trim().replace(/\\/g, '/');
  if (/^[a-z]:(?:\/|$)/.test(out)) {
    out = `${out[0]!.toUpperCase()}${out.slice(1)}`;
  }
  if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

/**
 * 从字符串或结构化内容块数组中提取可读文本。
 * 仅保留 `type` 未定义或命中 `allowedTypes` 的文本块，忽略推理/二进制等无关块。
 */
export function extractTextBlocks(
  content: unknown,
  allowedTypes: readonly string[] = ['text', 'input_text', 'output_text'],
): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const allowed = new Set(allowedTypes);
  const parts: string[] = [];
  for (const item of content) {
    if (!item) continue;
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    if (typeof item === 'object') {
      const block = item as Record<string, unknown>;
      const blockType = typeof block.type === 'string' ? block.type : '';
      if (!blockType || allowed.has(blockType)) {
        if (typeof block.text === 'string' && block.text.length > 0) {
          parts.push(block.text);
        } else if (typeof block.content === 'string' && block.content.length > 0) {
          parts.push(block.content);
        }
      }
    }
  }
  return parts.join('\n\n').trim();
}

/**
 * 递归遍历目录并收集满足 `predicate` 的文件路径（权限受限或目录不存在时安全降级为空）。
 */
export function walkFiles(
  rootDir: string,
  predicate?: (fullPath: string, entryName: string) => boolean,
  out: string[] = [],
): string[] {
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (entry.isFile()) {
      if (!predicate || predicate(full, entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * 解析 Agent 配置的扫描根目录列表：展开开头的 `~`、转为绝对路径并按顺序去重。
 */
export function resolveAgentPaths(
  agentConfig: Partial<AgentConfigEntry> | undefined,
  fallbackPaths: readonly string[] = [],
): string[] {
  const raw =
    Array.isArray(agentConfig?.paths) && agentConfig.paths.length > 0
      ? agentConfig.paths
      : fallbackPaths;
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const p of raw) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const expanded = path.resolve(expandHome(p.trim()));
    if (!seen.has(expanded)) {
      seen.add(expanded);
      resolved.push(expanded);
    }
  }
  return resolved;
}

/**
 * 生成单行简洁标题：优先使用显式标题（上限 120 字符），否则取首条用户发言的首行（上限 80 字符）。
 */
export function deriveTitle(
  explicitTitle: string | null | undefined,
  turns: readonly SessionTurnInput[] | undefined,
  fallback = 'Untitled Session',
): string {
  const cleanExplicit = String(explicitTitle ?? '').replace(/\s+/g, ' ').trim();
  if (cleanExplicit) {
    return cleanExplicit.length > 120 ? `${cleanExplicit.slice(0, 117)}...` : cleanExplicit;
  }
  const firstUser = (turns ?? []).find(
    (t) => t.role === 'user' && typeof t.text === 'string' && t.text.trim().length > 0,
  );
  if (firstUser && firstUser.text) {
    const firstLine = (firstUser.text.trim().split(/\r?\n/)[0] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (firstLine) {
      return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
    }
  }
  return fallback;
}

/**
 * 构建规范化的会话记录对象，清洗空轮次、去重工具列表并回填缺失的创建/更新时间。
 */
export function createSessionRecord({
  id,
  agent,
  title,
  machine,
  project,
  createdAt,
  updatedAt,
  turns,
  artifacts = [],
  model = '',
  git,
  sourcePath = '',
}: CreateSessionRecordInput): AdapterSessionRecord {
  const normalizedTurns: SessionTurn[] = (turns ?? [])
    .map((t): SessionTurn => ({
      role: t.role === 'assistant' ? 'assistant' : 'user',
      timestamp: normalizeTimestamp(t.timestamp),
      text: String(t.text ?? '').trim(),
      tools: Array.isArray(t.tools)
        ? [...new Set(t.tools.map((x) => String(x).trim()).filter(Boolean))]
        : [],
    }))
    .filter((t) => t.text.length > 0 || t.tools.length > 0);

  const normalizedArtifacts: SessionArtifact[] = (artifacts ?? [])
    .filter((a): a is SessionArtifactInput => Boolean(a && a.name))
    .map((a) => ({
      name: String(a.name),
      content: String(a.content ?? ''),
    }));

  const firstTs = normalizedTurns.find((t) => t.timestamp)?.timestamp ?? '';
  const lastTs =
    [...normalizedTurns].reverse().find((t) => t.timestamp)?.timestamp ?? firstTs;

  const created = normalizeTimestamp(createdAt) || firstTs;
  const updated = normalizeTimestamp(updatedAt) || lastTs || created;

  const record: AdapterSessionRecord = {
    id: String(id),
    agent: String(agent),
    title: deriveTitle(title, normalizedTurns, String(id)),
    machine: String(machine || os.hostname()),
    project: normalizeProjectPath(project),
    createdAt: created,
    updatedAt: updated,
    turns: normalizedTurns,
    artifacts: normalizedArtifacts,
  };

  if (model) {
    record.model = model;
  }
  if (git && (git.branch || git.commit)) {
    record.git = git;
  }
  if (sourcePath) {
    record.sourcePath = sourcePath;
  }
  return record;
}

/**
 * 容错解析 JSONL 文本：跳过空行与损坏行，记录行号告警而不中断整个文件解析。
 */
export function parseJsonlLines(
  text: string | null | undefined,
  sourceLabel: string,
  warnings: string[] = [],
): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        items.push(parsed as Record<string, unknown>);
      }
    } catch (err) {
      warnings.push(
        `${sourceLabel}:${i + 1}: malformed JSONL line (${formatErrorMessage(err)})`,
      );
    }
  }
  return items;
}

function toEpochMs(ts: string | undefined): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * 比较两条同 ID 会话记录的新鲜度，用于在多个源目录命中同一会话时决定保留哪一份。
 * 优先级：`updatedAt` 时间戳 > `turns.length` > `artifacts.length`。
 * 返回值 > 0 表示 `a` 更新，返回值 < 0 表示 `b` 更新，0 表示完全等价。
 */
export function compareSessionFreshness(
  a: ComparableSessionLike,
  b: ComparableSessionLike,
): number {
  const epochA = toEpochMs(a.updatedAt ?? a.updated_at ?? a.createdAt ?? a.created_at);
  const epochB = toEpochMs(b.updatedAt ?? b.updated_at ?? b.createdAt ?? b.created_at);
  if (epochA !== epochB) {
    return epochA - epochB;
  }

  const turnsA = Array.isArray(a.turns) ? a.turns.length : 0;
  const turnsB = Array.isArray(b.turns) ? b.turns.length : 0;
  if (turnsA !== turnsB) {
    return turnsA - turnsB;
  }

  const artsA = Array.isArray(a.artifacts) ? a.artifacts.length : 0;
  const artsB = Array.isArray(b.artifacts) ? b.artifacts.length : 0;
  return artsA - artsB;
}

/**
 * 为一个或多个源文件生成确定性的 `mtimeMs:size` 指纹签名，供 `sourceCache` 增量跳过判定使用。
 *
 * - 单文件直接返回 `${mtimeMs}:${size}`；
 * - 多文件（例如 Antigravity 的 `transcript.jsonl` + 顶层 `.md` 产物）按规范化路径字典序排序后拼接，
 *   确保任意文件的新增、删除、重命名或内容变更都会使指纹失效。
 */
export function buildFileFingerprint(filePaths: readonly string[]): string {
  const unique = [...new Set(filePaths.filter((p) => typeof p === 'string' && p.length > 0))];
  if (unique.length === 0) return '';

  if (unique.length === 1) {
    const filePath = unique[0]!;
    try {
      const stat = fs.statSync(filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return 'missing';
    }
  }

  // 使用无 locale 依赖的 UTF-16 字典序排序，确保跨平台指纹完全确定
  const sorted = unique
    .map((raw) => ({ raw, norm: normalizeProjectPath(raw) }))
    .sort((a, b) => (a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0));

  const parts: string[] = [];
  for (const { raw, norm } of sorted) {
    try {
      const stat = fs.statSync(raw);
      parts.push(`${norm}=${stat.mtimeMs}:${stat.size}`);
    } catch {
      parts.push(`${norm}=missing`);
    }
  }
  return parts.join('|');
}

/**
 * 从指定目录向上查找最近的 Git 仓库根目录（包含 `.git` 目录或 worktree `.git` 文件）。
 * 找不到或目录不可访问时返回 `null`。
 */
export function findNearestGitRoot(startDir: string): string | null {
  if (!startDir) return null;
  let cur: string;
  try {
    cur = path.resolve(startDir);
  } catch {
    return null;
  }

  // 限制最大回溯深度，防止符号链接环造成死循环
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) {
        return cur;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return null;
}

function runGitReadOnly(cwd: string, args: readonly string[]): string {
  try {
    const out = execFileSync('git', args, {
      cwd,
      timeout: 2000,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
      },
    });
    return typeof out === 'string' ? out.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 快速查询本地项目目录对应的 Git 上下文（`{ branch, commit }`），并将结果写入 `cache` 复用。
 *
 * 性能与安全保障：
 * - 优先查缓存；
 * - 仅在目录实际存在于本地磁盘且向上可定位到 `.git` 时才调用 `git`，非 Git 目录零子进程开销；
 * - 每次 `execFileSync` 强制 2 秒超时、`windowsHide: true` 且禁用交互提示，任何失败均返回 `null` 且绝不抛异常。
 */
export function getProjectGitContext(
  projectDir: string,
  cache: Map<string, SessionGitContext | null>,
): SessionGitContext | null {
  if (!projectDir || typeof projectDir !== 'string') return null;
  const rawKey = projectDir.trim();
  if (!rawKey) return null;

  if (cache.has(rawKey)) {
    return cache.get(rawKey) ?? null;
  }

  const normKey = normalizeProjectPath(rawKey);
  if (cache.has(normKey)) {
    return cache.get(normKey) ?? null;
  }

  let fsPath: string;
  try {
    fsPath = path.resolve(expandHome(rawKey));
  } catch {
    cache.set(normKey, null);
    return null;
  }

  try {
    if (!fs.existsSync(fsPath) || !fs.statSync(fsPath).isDirectory()) {
      cache.set(normKey, null);
      return null;
    }
  } catch {
    cache.set(normKey, null);
    return null;
  }

  const gitRoot = findNearestGitRoot(fsPath);
  if (!gitRoot) {
    cache.set(normKey, null);
    return null;
  }

  // 若同一仓库根目录已探测过，直接复用其 Git 状态避免重复启动子进程
  const rootKey = normalizeProjectPath(gitRoot);
  if (rootKey !== normKey && cache.has(rootKey)) {
    const cachedRoot = cache.get(rootKey) ?? null;
    cache.set(normKey, cachedRoot);
    return cachedRoot;
  }

  let branch = runGitReadOnly(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === 'HEAD') {
    // Detached HEAD 状态没有分支名，仅保留短提交哈希
    branch = '';
  } else if (!branch) {
    // 刚 git init 尚无提交的 unborn 分支可通过 symbolic-ref 获取当前默认分支名
    branch = runGitReadOnly(gitRoot, ['symbolic-ref', '--short', 'HEAD']);
  }

  const commit = runGitReadOnly(gitRoot, ['rev-parse', '--short', 'HEAD']);

  const ctx: SessionGitContext | null =
    branch || commit
      ? {
          ...(branch ? { branch } : {}),
          ...(commit ? { commit } : {}),
        }
      : null;

  cache.set(normKey, ctx);
  if (rootKey !== normKey) {
    cache.set(rootKey, ctx);
  }
  return ctx;
}
