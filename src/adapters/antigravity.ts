/**
 * SessionDock — Antigravity 会话适配器 (Antigravity Brain Transcript & Artifacts Adapter)
 *
 * 读取 `~/.gemini/antigravity/brain/<session-id>` 与 `~/.gemini/antigravity-ide/brain/<session-id>` 下的：
 * - `.system_generated/logs/transcript.jsonl` 对话日志；
 * - 会话目录顶层的 `.md` 产物（如 `implementation_plan.md`、`walkthrough.md`、`task.md`）。
 *
 * v0.2.0 关键改进：
 * 1. 引入 `flushPendingTools()`，在下一条用户输入前与文件末尾（EOF）正确落盘纯工具调用轮次，
 *    不再静默丢失无文字回复的 tool-only planner 轮次；
 * 2. 当 `USER_INPUT` 中缺失 `Active Workspaces:` / `Command Working Directory:` 时，
 *    自动从 `tool_calls` 参数（支持解包 Antigravity 双重 JSON 编码的字符串值及 `file:///` URI）
 *    推断项目目录（优先匹配磁盘上最近的 `.git` 祖先目录，其次计算绝对路径的公共父目录）；
 * 3. 默认跳过不含任何 `role === 'user'` 轮次的内部 Swarm Worker / Subagent 噪声会话
 *    （可通过 `agentConfig.includeSubagents = true` 显式开启采集）；
 * 4. 基于 `transcript.jsonl` + 顶层 `.md` 产物联合指纹支持 `sourceCache` 增量跳过；
 * 5. 多路径同 ID 会话去重改用 `compareSessionFreshness`。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AdapterCollectContext,
  AgentAdapter,
  AgentConfigEntry,
  SessionArtifact,
  SessionTurnInput,
} from '../types.ts';
import {
  buildFileFingerprint,
  compareSessionFreshness,
  createSessionRecord,
  extractTextBlocks,
  findNearestGitRoot,
  formatErrorMessage,
  normalizeProjectPath,
  parseJsonlLines,
  resolveAgentPaths,
  type AdapterSessionRecord,
} from './base.ts';

const EXCLUDED_TOP_ENTRIES = new Set(['.system_generated', '.user_uploaded', 'scratch']);

/** 可能携带目录路径的 tool_calls 参数名（小写匹配） */
const TOOL_DIR_KEYS = new Set([
  'cwd',
  'directorypath',
  'searchpath',
  'targetdirectory',
  'searchdirectory',
  'projectpath',
  'workspacepath',
]);
/** 可能携带文件或目录路径的 tool_calls 参数名（小写匹配） */
const TOOL_FILE_KEYS = new Set([
  'path',
  'targetfile',
  'absolutepath',
  'filepath',
  'absoluteuri',
]);

interface ToolPathCandidate {
  rawPath: string;
  isDirHint: boolean;
}

function cleanAntigravityUserText(rawContent: unknown): string {
  const text =
    typeof rawContent === 'string'
      ? rawContent
      : extractTextBlocks(rawContent, ['text', 'input_text']);

  if (!text) return '';

  const reqMatch = text.match(/<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/);
  if (reqMatch) {
    return reqMatch[1]!.trim();
  }

  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function extractProjectHint(rawContent: unknown): string {
  if (typeof rawContent !== 'string') return '';
  const wsMatch = rawContent.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/);
  if (wsMatch) {
    return wsMatch[1]!.trim();
  }
  const cwdMatch = rawContent.match(/Command Working Directory:\s*([^\r\n]+)/);
  if (cwdMatch) {
    return cwdMatch[1]!.trim();
  }
  return '';
}

function isAbsoluteFileSystemPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Windows 盘符绝对路径，例如 D:\Code\app 或 D:/Code/app
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  // POSIX 绝对路径（排除协议相对 URL `//host/...`）
  if (/^\/[^/]/.test(trimmed)) return true;
  return false;
}

function parseToolCallArgs(tc: Record<string, unknown>): Record<string, unknown> | null {
  const rawArgs = tc.args ?? tc.arguments ?? tc.input;
  if (!rawArgs) return null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 解包 Antigravity `transcript.jsonl` 中被双重 JSON 编码的 `tool_calls[].args` 字符串值。
 * 例如：`args.Path === "\"d:\\\\Code\\\\antigravity\\\\会话同步\\\\package.json\""`
 * 经解包后还原为 `d:\Code\antigravity\会话同步\package.json`。
 */
export function unwrapToolArgString(val: string): string {
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed.trim();
      }
    } catch {
      // 非合法 JSON 编码字符串时安全回退到原始去空白值
    }
  }
  return trimmed;
}

/**
 * 将 `file:///` URI 还原为本地文件系统路径（兼容 Windows `file:///d:/...` 与 POSIX `file:///home/...`，
 * 并正确解码百分号编码的中文或空格路径）。
 */
function stripFileUri(val: string): string {
  if (!/^file:\/\//i.test(val)) return val;
  try {
    return fileURLToPath(val);
  } catch {
    // 在 Windows 上解析 POSIX 样式 `file:///home/user/...` 时 `fileURLToPath` 会报错，手动安全剥离
    let stripped = val.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:[\\/]/.test(stripped)) {
      stripped = stripped.slice(1);
    }
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}

function collectToolPathCandidates(
  toolCalls: unknown,
  out: ToolPathCandidate[],
): void {
  if (!Array.isArray(toolCalls)) return;
  for (const rawTc of toolCalls) {
    if (!rawTc || typeof rawTc !== 'object') continue;
    const args = parseToolCallArgs(rawTc as Record<string, unknown>);
    if (!args) continue;
    for (const [key, val] of Object.entries(args)) {
      if (typeof val !== 'string' || !val.trim()) continue;
      const lowerKey = key.toLowerCase();
      const isDirKey = TOOL_DIR_KEYS.has(lowerKey);
      const isFileKey = TOOL_FILE_KEYS.has(lowerKey);
      if (!isDirKey && !isFileKey) continue;

      let candidatePath = unwrapToolArgString(val);
      if (lowerKey === 'absoluteuri' || /^file:\/\//i.test(candidatePath)) {
        candidatePath = stripFileUri(candidatePath);
      }

      if (isAbsoluteFileSystemPath(candidatePath)) {
        out.push({ rawPath: candidatePath, isDirHint: isDirKey });
      }
    }
  }
}

function isInsideDir(normPath: string, normDir: string): boolean {
  if (!normDir) return false;
  const a = process.platform === 'win32' ? normPath.toLowerCase() : normPath;
  const b = process.platform === 'win32' ? normDir.toLowerCase() : normDir;
  return a === b || a.startsWith(`${b}/`);
}

function parentDirOfNormalized(normPath: string): string {
  if (/^[A-Za-z]:\/?$/.test(normPath) || normPath === '/') {
    return normPath;
  }
  const idx = normPath.lastIndexOf('/');
  if (idx <= 0) return '/';
  const parent = normPath.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
}

function getRootBucket(normDir: string): string {
  const winDrive = normDir.match(/^([A-Za-z]):/);
  if (winDrive) return `${winDrive[1]!.toUpperCase()}:`;
  if (normDir.startsWith('/')) return '/';
  return '';
}

function splitNormalizedSegments(normDir: string): string[] {
  if (normDir.startsWith('/')) {
    return ['', ...normDir.slice(1).split('/').filter(Boolean)];
  }
  return normDir.split('/').filter(Boolean);
}

function joinNormalizedSegments(segments: string[], isPosixRoot: boolean): string {
  if (isPosixRoot) {
    const rest = segments.slice(1);
    return rest.length === 0 ? '/' : `/${rest.join('/')}`;
  }
  if (segments.length === 0) return '';
  if (segments.length === 1 && /^[A-Za-z]:$/.test(segments[0]!)) {
    return `${segments[0]!}/`;
  }
  return segments.join('/');
}

/**
 * 当 `USER_INPUT` 缺少显式 `Active Workspaces:` 元数据时，根据 `tool_calls` 中访问的绝对路径推断项目目录：
 * 1. 过滤掉位于 Antigravity 会话自身 `sessionDir` 内的产物读写路径；
 * 2. 将每条路径解析为其所在目录，若目录在本地磁盘存在则向上寻找最近的 `.git` 根目录（按频次择优）；
 * 3. 若磁盘上无 `.git` 命中（例如跨机迁移路径或非 Git 项目），则计算主盘符/根路径下各候选目录的最长公共父目录。
 */
function inferProjectFromToolCalls(
  candidates: readonly ToolPathCandidate[],
  sessionDir: string,
): string {
  if (candidates.length === 0) return '';

  const normSessionDir = normalizeProjectPath(path.resolve(sessionDir));
  const resolvedDirs: Array<{ normDir: string; fsDir: string | null; isDirHint: boolean }> = [];

  for (const cand of candidates) {
    const normRaw = normalizeProjectPath(cand.rawPath);
    if (!normRaw || isInsideDir(normRaw, normSessionDir)) {
      continue;
    }

    let dirNorm = '';
    let fsDir: string | null = null;

    // 优先检查本地磁盘上的真实文件/目录类型
    try {
      if (fs.existsSync(cand.rawPath)) {
        const stat = fs.statSync(cand.rawPath);
        const actualDir = stat.isDirectory() ? cand.rawPath : path.dirname(cand.rawPath);
        fsDir = path.resolve(actualDir);
        dirNorm = normalizeProjectPath(fsDir);
      }
    } catch {
      // 无法 stat 时按纯路径规则降级
    }

    if (!dirNorm) {
      dirNorm = cand.isDirHint ? normRaw : parentDirOfNormalized(normRaw);
      try {
        if (dirNorm && fs.existsSync(dirNorm) && fs.statSync(dirNorm).isDirectory()) {
          fsDir = path.resolve(dirNorm);
        }
      } catch {
        // 忽略权限或非法路径错误
      }
    }

    if (dirNorm && !isInsideDir(dirNorm, normSessionDir)) {
      resolvedDirs.push({ normDir: dirNorm, fsDir, isDirHint: cand.isDirHint });
    }
  }

  if (resolvedDirs.length === 0) return '';

  // 1. 优先命中本地磁盘上最近的 `.git` 祖先目录（取出现次数最多者）
  const gitRootCounts = new Map<string, { norm: string; count: number }>();
  for (const item of resolvedDirs) {
    if (!item.fsDir) continue;
    const gitRoot = findNearestGitRoot(item.fsDir);
    if (!gitRoot) continue;
    const normGitRoot = normalizeProjectPath(gitRoot);
    const key = process.platform === 'win32' ? normGitRoot.toLowerCase() : normGitRoot;
    const prev = gitRootCounts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      gitRootCounts.set(key, { norm: normGitRoot, count: 1 });
    }
  }

  if (gitRootCounts.size > 0) {
    let best: { norm: string; count: number } | null = null;
    for (const entry of gitRootCounts.values()) {
      if (!best || entry.count > best.count) {
        best = entry;
      }
    }
    if (best) return best.norm;
  }

  // 2. 按盘符/根目录分组，选择样本最多的一组计算公共父目录，避免跨盘符零交集
  const groups = new Map<
    string,
    Array<{ normDir: string; isDirHint: boolean }>
  >();
  for (const item of resolvedDirs) {
    const bucket = getRootBucket(item.normDir);
    const list = groups.get(bucket);
    if (list) {
      list.push(item);
    } else {
      groups.set(bucket, [item]);
    }
  }

  let dominantGroup: Array<{ normDir: string; isDirHint: boolean }> = [];
  for (const list of groups.values()) {
    if (list.length > dominantGroup.length) {
      dominantGroup = list;
    }
  }
  if (dominantGroup.length === 0) return '';

  const firstDir = dominantGroup[0]!.normDir;
  const isPosixRoot = firstDir.startsWith('/');
  const caseInsensitive = !isPosixRoot;
  let common = splitNormalizedSegments(firstDir);

  for (let i = 1; i < dominantGroup.length; i += 1) {
    const segs = splitNormalizedSegments(dominantGroup[i]!.normDir);
    let k = 0;
    const maxLen = Math.min(common.length, segs.length);
    while (k < maxLen) {
      const left = caseInsensitive ? common[k]!.toLowerCase() : common[k]!;
      const right = caseInsensitive ? segs[k]!.toLowerCase() : segs[k]!;
      if (left !== right) break;
      k += 1;
    }
    common = common.slice(0, k);
  }

  // 若公共前缀已退化为纯盘符 `D:/` 或 `/`（深度 <= 1），则回退到显式目录提示或首个候选目录
  if (common.length <= 1) {
    const preferredDir = dominantGroup.find((d) => d.isDirHint) ?? dominantGroup[0]!;
    return preferredDir.normDir;
  }

  return normalizeProjectPath(joinNormalizedSegments(common, isPosixRoot));
}

function listTopLevelArtifactPaths(sessionDir: string, warnings: string[]): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch (err) {
    warnings.push(
      `antigravity:${sessionDir}: failed to list artifacts (${formatErrorMessage(err)})`,
    );
    return [];
  }

  const paths: string[] = [];
  for (const entry of entries) {
    if (EXCLUDED_TOP_ENTRIES.has(entry.name)) continue;
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    paths.push(path.join(sessionDir, entry.name));
  }
  paths.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return paths;
}

function readTopLevelArtifacts(
  artifactPaths: readonly string[],
  warnings: string[],
): SessionArtifact[] {
  const artifacts: SessionArtifact[] = [];
  for (const artPath of artifactPaths) {
    try {
      const content = fs.readFileSync(artPath, 'utf8');
      artifacts.push({ name: path.basename(artPath), content });
    } catch (err) {
      warnings.push(
        `antigravity:${artPath}: failed to read artifact (${formatErrorMessage(err)})`,
      );
    }
  }
  artifacts.sort((a, b) => a.name.localeCompare(b.name));
  return artifacts;
}

function parseAntigravitySessionDir(
  sessionDir: string,
  sessionId: string,
  transcriptPath: string,
  artifactPaths: readonly string[],
  {
    machine,
    warnings,
    includeSubagents = false,
  }: { machine: string; warnings: string[]; includeSubagents?: boolean },
): AdapterSessionRecord | null {
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const items = parseJsonlLines(raw, transcriptPath, warnings);

  const turns: SessionTurnInput[] = [];
  const toolPathCandidates: ToolPathCandidate[] = [];
  let pendingTools: string[] = [];
  let pendingToolTs = '';
  let project = '';
  let model = '';
  let createdAt = '';
  let updatedAt = '';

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

  for (const item of items) {
    const source = typeof item.source === 'string' ? item.source : typeof item.role === 'string' ? item.role : '';
    const type = typeof item.type === 'string' ? item.type : '';
    const key = `${source}|${type}`;
    const itemTs = typeof item.created_at === 'string' ? item.created_at : '';

    if (itemTs) {
      if (!createdAt) createdAt = itemTs;
      updatedAt = itemTs;
    }

    if (source === 'SYSTEM' || key === 'MODEL|GENERIC') {
      continue;
    }

    if (key === 'USER_EXPLICIT|USER_INPUT') {
      if (!project && typeof item.content === 'string') {
        project = extractProjectHint(item.content);
      }
      const userText = cleanAntigravityUserText(item.content);
      if (userText) {
        // 先落盘之前尚未配对文本的纯工具调用，避免被后续用户输入静默清空
        flushPendingTools();
        turns.push({
          role: 'user',
          timestamp: itemTs,
          text: userText,
          tools: [],
        });
      }
      continue;
    }

    if (key === 'MODEL|PLANNER_RESPONSE') {
      if (!model && typeof item.model === 'string' && item.model.trim()) {
        model = item.model.trim();
      }
      if (Array.isArray(item.tool_calls)) {
        collectToolPathCandidates(item.tool_calls, toolPathCandidates);
        for (const tc of item.tool_calls) {
          if (tc && typeof tc === 'object' && typeof (tc as Record<string, unknown>).name === 'string') {
            const toolName = ((tc as Record<string, unknown>).name as string).trim();
            if (toolName) {
              pendingTools.push(toolName);
              if (!pendingToolTs && itemTs) {
                pendingToolTs = itemTs;
              }
            }
          }
        }
      }
      const assistantText =
        typeof item.content === 'string'
          ? item.content.trim()
          : extractTextBlocks(item.content, ['text', 'output_text']).trim();

      if (assistantText) {
        turns.push({
          role: 'assistant',
          timestamp: itemTs || pendingToolTs,
          text: assistantText,
          tools: pendingTools,
        });
        pendingTools = [];
        pendingToolTs = '';
      }
    }
  }

  // 文件末尾若仍有未配对文本的工具调用（例如任务在工具执行后中断），保留为工具轮次
  flushPendingTools();

  // 默认跳过不含任何真实用户输入（`role === 'user'`）的内部 Swarm Worker / Subagent 噪声日志
  const hasUserTurn = turns.some((t) => t.role === 'user');
  if (!includeSubagents && !hasUserTurn) {
    return null;
  }

  const artifacts = readTopLevelArtifacts(artifactPaths, warnings);
  if (turns.length === 0 && artifacts.length === 0) {
    return null;
  }

  if (!project && toolPathCandidates.length > 0) {
    project = inferProjectFromToolCalls(toolPathCandidates, sessionDir);
  }

  let fallbackStatMtime = '';
  if (!updatedAt) {
    try {
      fallbackStatMtime = fs.statSync(transcriptPath).mtime.toISOString();
    } catch {
      fallbackStatMtime = '';
    }
  }

  return createSessionRecord({
    id: sessionId,
    agent: 'antigravity',
    title: '',
    machine,
    project,
    createdAt: createdAt || fallbackStatMtime,
    updatedAt: updatedAt || fallbackStatMtime,
    turns,
    artifacts,
    model,
    sourcePath: transcriptPath,
  });
}

/** Antigravity 会话适配器实例 */
export const antigravityAdapter = {
  name: 'antigravity',
  displayName: 'Antigravity',
  defaultPaths: ['~/.gemini/antigravity/brain', '~/.gemini/antigravity-ide/brain'],

  collectSessions(
    agentConfig: Partial<AgentConfigEntry> | undefined,
    context: Partial<AdapterCollectContext> = {},
  ): AdapterSessionRecord[] {
    const machine = context.machine ?? '';
    const warnings = context.warnings ?? [];
    const { sourceCache, fullRescan = false, onSkippedUnchanged } = context;
    const includeSubagents = agentConfig?.includeSubagents === true;

    const roots = resolveAgentPaths(agentConfig, antigravityAdapter.defaultPaths);
    const byId = new Map<string, AdapterSessionRecord>();

    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch (err) {
        warnings.push(
          `antigravity:${root}: failed to read directory (${formatErrorMessage(err)})`,
        );
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const sessionDir = path.join(root, entry.name);
        const transcriptPath = path.join(
          sessionDir,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        if (!fs.existsSync(transcriptPath)) continue;

        try {
          const artifactPaths = listTopLevelArtifactPaths(sessionDir, warnings);
          const fingerprint = buildFileFingerprint([transcriptPath, ...artifactPaths]);

          if (!fullRescan && sourceCache) {
            const cached = sourceCache.get(transcriptPath);
            if (cached && cached.fingerprint === fingerprint) {
              onSkippedUnchanged?.();
              continue;
            }
          }

          const session = parseAntigravitySessionDir(
            sessionDir,
            entry.name,
            transcriptPath,
            artifactPaths,
            { machine, warnings, includeSubagents },
          );
          if (!session) continue;

          sourceCache?.set(transcriptPath, {
            agent: 'antigravity',
            sessionId: session.id,
            fingerprint,
            updatedAt: session.updatedAt,
          });

          const prev = byId.get(session.id);
          if (!prev || compareSessionFreshness(session, prev) > 0) {
            byId.set(session.id, session);
          }
        } catch (err) {
          warnings.push(`antigravity:${sessionDir}: ${formatErrorMessage(err)}`);
        }
      }
    }

    return [...byId.values()];
  },
} satisfies AgentAdapter;
