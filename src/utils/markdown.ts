/**
 * SessionDock 会话 Markdown 序列化、反序列化、Resume Pack 与 Compact 渲染模块
 *
 * 核心特性（v0.2.0）：
 * 1. `sessionToMarkdown` 写入防碰撞 HTML 注释锚点（`<!-- sd:artifacts -->`、`<!-- sd:artifact ... -->`、
 *    `<!-- sd:conversation -->`、`<!-- sd:turn role="..." ts="..." -->`），以及可选 Git 分支/提交行；
 * 2. `parseSessionMarkdown` 修复 `nextFenceState` 遵循 CommonMark 规则（单行内联反引号
 *    ```` ```code``` ```` 不再误开围栏代码块），同时兼容新版 `<!-- sd:... -->` 锚点、历史
 *    `<!-- av:... -->` 锚点（无损防止正文中 `## Artifacts` / `### User` 碰撞）以及旧版 v0.1 `.md` 文件；
 *    旧版导出器偶发遗漏代码围栏闭合，若围栏内出现带时间戳的 `### User/Assistant (...)` 轮次标题，
 *    会自动隐式收尾该围栏，避免后续真实轮次被误当作代码吞掉；
 * 3. `buildResumePack` 支持展示 Git 上下文、为关键 Artifacts 分配更充裕的自适应配额
 *    （最高占 `maxChars` 的 25%，单个上限 2000 字符），并以 UTF-16 代理对安全方式截断，
 *    始终保留末尾的 `## Continuation Request` 提示；
 * 4. `buildCompactContent` 保留首个用户目标（Initial Goal）+ 尽可能多的**最近轮次**，
 *    并根据 `maxChars` 自适应缩放单轮字符上限。
 */

import crypto from 'node:crypto';
import type {
  CanonicalSession,
  ParsedMarkdownMeta,
  ParsedMarkdownSession,
  SessionArtifact,
  SessionGitContext,
  SessionInput,
  SessionTurn,
  TurnRole,
} from '../types.ts';
import { redactSecrets } from './redact.ts';

/** `sessionToMarkdown` 可选项 */
export interface SessionToMarkdownOptions {
  redact?: boolean;
}

/** `buildResumePack` / `buildCompactContent` 渲染预算可选项 */
export interface RenderBudgetOptions {
  maxChars?: number;
}

/** 可被 Resume Pack / Compact 渲染器接受的会话形态 */
export type RenderableSession = ParsedMarkdownSession | CanonicalSession | SessionInput;

interface FenceState {
  char: '`' | '~';
  len: number;
}

interface PendingTurn {
  role: TurnRole;
  timestamp: string;
  lines: string[];
}

interface PendingArtifact {
  name: string;
  lines: string[];
}

/**
 * 将任意会话 ID 清洗为跨平台安全的文件名标识符，仅保留 `[A-Za-z0-9._-]`。
 */
export function sanitizeId(id: string | number | null | undefined): string {
  const raw = String(id ?? '').trim();
  if (!raw) return 'session';
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  return cleaned || 'session';
}

/**
 * 对规范化载荷计算 16 位十六进制 SHA-256 摘要，用于去重与变更判定。
 */
export function computeSourceHash(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * UTF-16 安全切片：若截断点恰好落在高代理项（High Surrogate `0xD800-0xDBFF`）上，
 * 则回退 1 个码元，避免截断 emoji 或扩展汉字产生损坏的孤立代理字符。
 */
function safeSliceUtf16(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  const lastCode = text.charCodeAt(maxLen - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return text.slice(0, maxLen - 1);
  }
  return text.slice(0, maxLen);
}

function yamlQuote(value: unknown): string {
  return JSON.stringify(String(value ?? ''));
}

function parseYamlScalar(raw: string): string | number {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'string' || typeof parsed === 'number' ? parsed : String(parsed ?? '');
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed === 'null' || trimmed === '~') return '';
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return trimmed;
}

function escapeTableCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');
}

function escapeAttrValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/--/g, '\\u002d\\u002d')
    .replace(/\r?\n/g, ' ');
}

function unescapeAttrValue(value: string): string {
  return value
    .replace(/\\u002d\\u002d/g, '--')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function makeCodeFence(text: string, lang = 'markdown'): { open: string; close: string } {
  let maxRun = 3;
  const matches = String(text ?? '').match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  return { open: `${fence}${lang}`, close: fence };
}

function unwrapOuterFence(text: string): string {
  const lines = text.split('\n');
  if (lines.length < 2) return text;
  const openMatch = lines[0]!.match(/^(`{3,}|~{3,})[A-Za-z0-9_-]*\s*$/);
  if (!openMatch) return text;
  const fenceToken = openMatch[1]!;
  const fenceChar = fenceToken[0]!;
  const fenceLen = fenceToken.length;
  const lastLine = lines[lines.length - 1]!;
  const closeMatch = lastLine.match(/^(`{3,}|~{3,})\s*$/);
  if (
    closeMatch &&
    closeMatch[1]![0] === fenceChar &&
    closeMatch[1]!.length >= fenceLen
  ) {
    return lines.slice(1, -1).join('\n');
  }
  return text;
}

function formatGitSummary(branch?: string, commit?: string): string {
  const b = (branch ?? '').trim();
  const c = (commit ?? '').trim();
  if (b && c) return `${b} @ ${c}`;
  return b || c || '';
}

/**
 * 将规范化或输入会话对象序列化为带有 YAML Frontmatter、元数据表、防碰撞锚点、
 * 可选 Artifacts 与完整对话轮次的 Markdown 文档。
 */
export function sessionToMarkdown(
  session: SessionInput | CanonicalSession,
  { redact = true }: SessionToMarkdownOptions = {},
): string {
  const maybeRedact = (val: unknown): string => {
    const s = String(val ?? '');
    return redact ? redactSecrets(s) : s;
  };

  const id = String(session.id ?? '');
  const agent = String(session.agent ?? '');
  const rawTitle = maybeRedact(session.title || id || 'Untitled Session');
  const title = rawTitle.replace(/\r?\n+/g, ' ').trim() || 'Untitled Session';
  const machine = String(session.machine ?? '');
  const project = maybeRedact(session.project ?? '').replace(/\r?\n+/g, ' ').trim();
  const createdAt = String(
    session.createdAt ?? ('created_at' in session ? session.created_at : '') ?? '',
  );
  const updatedAt = String(
    session.updatedAt ?? ('updated_at' in session ? session.updated_at : '') ?? createdAt,
  );
  const model = session.model ? String(session.model).trim() : '';
  const gitBranch = session.git?.branch ? String(session.git.branch).trim() : '';
  const gitCommit = session.git?.commit ? String(session.git.commit).trim() : '';

  const turns: SessionTurn[] = Array.isArray(session.turns)
    ? session.turns.map((turn) => ({
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        timestamp: String(turn.timestamp ?? ''),
        text: maybeRedact(turn.text ?? '').replace(/\r\n/g, '\n').trim(),
        tools: Array.isArray(turn.tools)
          ? [...new Set(turn.tools.map((t) => String(t).trim()).filter(Boolean))]
          : [],
      }))
    : [];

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

  const sourceHash =
    session.sourceHash ||
    ('source_hash' in session ? session.source_hash : '') ||
    computeSourceHash({
      id,
      agent,
      title,
      project,
      createdAt,
      updatedAt,
      turns,
      artifacts,
    });

  const frontmatter: string[] = [
    '---',
    `id: ${yamlQuote(id)}`,
    `agent: ${yamlQuote(agent)}`,
    `title: ${yamlQuote(title)}`,
    `machine: ${yamlQuote(machine)}`,
    `project: ${yamlQuote(project)}`,
  ];
  if (model) {
    frontmatter.push(`model: ${yamlQuote(model)}`);
  }
  if (gitBranch) {
    frontmatter.push(`git_branch: ${yamlQuote(gitBranch)}`);
  }
  if (gitCommit) {
    frontmatter.push(`git_commit: ${yamlQuote(gitCommit)}`);
  }
  frontmatter.push(
    `created_at: ${yamlQuote(createdAt)}`,
    `updated_at: ${yamlQuote(updatedAt)}`,
    `turn_count: ${turns.length}`,
    `source_hash: ${yamlQuote(sourceHash)}`,
    '---',
  );

  const lines: string[] = [
    ...frontmatter,
    '',
    `# ${title}`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Agent | ${escapeTableCell(agent)} |`,
    `| Machine | ${escapeTableCell(machine)} |`,
    `| Project | ${escapeTableCell(project || '-')} |`,
  ];

  const gitSummary = formatGitSummary(gitBranch, gitCommit);
  if (gitSummary) {
    lines.push(`| Git | ${escapeTableCell(gitSummary)} |`);
  }
  if (model) {
    lines.push(`| Model | ${escapeTableCell(model)} |`);
  }
  lines.push(
    `| Created | ${escapeTableCell(createdAt || '-')} |`,
    `| Updated | ${escapeTableCell(updatedAt || '-')} |`,
    `| Turns | ${turns.length} |`,
  );

  if (artifacts.length > 0) {
    lines.push('', '<!-- sd:artifacts -->', '## Artifacts');
    for (const art of artifacts) {
      const fence = makeCodeFence(art.content, 'markdown');
      lines.push(
        '',
        `<!-- sd:artifact name="${escapeAttrValue(art.name)}" -->`,
        `### ${art.name}`,
        '',
        fence.open,
        art.content,
        fence.close,
      );
    }
  }

  lines.push('', '<!-- sd:conversation -->', '## Conversation');
  for (const turn of turns) {
    const label = turn.role === 'assistant' ? 'Assistant' : 'User';
    const tsPart = turn.timestamp ? ` (${turn.timestamp})` : '';
    lines.push(
      '',
      `<!-- sd:turn role="${turn.role}" ts="${escapeAttrValue(turn.timestamp)}" -->`,
      `### ${label}${tsPart}`,
      '',
    );
    if (turn.tools.length > 0) {
      lines.push(`_Tools: ${turn.tools.join(', ')}_`, '');
    }
    if (turn.text.length > 0) {
      lines.push(turn.text);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * 依据 CommonMark 围栏代码块规则推进围栏状态：
 * - 反引号开围栏的 info string 中绝不能再次出现反引号（因此单行内联代码 ```` ```code``` ```` 不会误开围栏）；
 * - 波浪号开围栏若同行包含连续 3 个以上 `~` 也不误开围栏；
 * - 闭围栏必须使用相同字符且长度不小于开围栏，且行尾仅允许空白。
 */
function nextFenceState(currentFence: FenceState | null, line: string): FenceState | null {
  if (!currentFence) {
    const open = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!open) return null;
    const token = open[1]!;
    const rest = open[2] ?? '';
    const char = token[0] as '`' | '~';
    if (char === '`' && rest.includes('`')) {
      return null;
    }
    if (char === '~' && /~{3,}/.test(rest)) {
      return null;
    }
    return { char, len: token.length };
  }

  const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (
    close &&
    close[1]![0] === currentFence.char &&
    close[1]!.length >= currentFence.len
  ) {
    return null;
  }
  return currentFence;
}

function finalizeTurn(turn: PendingTurn): SessionTurn {
  const bodyLines = [...turn.lines];
  while (bodyLines.length > 0 && bodyLines[0]!.trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === '') {
    bodyLines.pop();
  }

  let tools: string[] = [];
  if (bodyLines.length > 0) {
    const toolMatch = bodyLines[0]!.match(/^_Tools:\s*(.+?)_\s*$/);
    if (toolMatch) {
      tools = toolMatch[1]!
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      bodyLines.shift();
      while (bodyLines.length > 0 && bodyLines[0]!.trim() === '') {
        bodyLines.shift();
      }
    }
  }

  return {
    role: turn.role,
    timestamp: turn.timestamp,
    text: bodyLines.join('\n'),
    tools,
  };
}

function finalizeArtifact(artifact: PendingArtifact): SessionArtifact {
  const bodyLines = [...artifact.lines];
  while (bodyLines.length > 0 && bodyLines[0]!.trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === '') {
    bodyLines.pop();
  }
  const content = unwrapOuterFence(bodyLines.join('\n'));
  return {
    name: artifact.name,
    content,
  };
}

/** 同时识别新版 `<!-- sd:... -->` 与历史兼容 `<!-- av:... -->` 防碰撞注释锚点 */
const SD_ARTIFACTS_MARKER_RE = /^<!--\s*(?:sd|av):artifacts\s*-->$/;
const SD_ARTIFACT_MARKER_RE = /^<!--\s*(?:sd|av):artifact\s+name="((?:\\.|[^"\\])*)"\s*-->$/;
const SD_CONVERSATION_MARKER_RE = /^<!--\s*(?:sd|av):conversation\s*-->$/;
const SD_TURN_MARKER_RE =
  /^<!--\s*(?:sd|av):turn\s+role="(user|assistant)"(?:\s+ts="((?:\\.|[^"\\])*)")?\s*-->$/i;

/**
 * 旧版 v0.1 Markdown 的轮次标题（必须带 ISO 时间戳）。
 * 仅用于在旧版文档中判定“围栏内出现的真实轮次标题”，避免误伤正文/代码块里的同名裸标题。
 */
const LEGACY_TURN_HEADING_WITH_TS_RE =
  /^###\s+(User|Assistant)\s*\(\s*\d{4}-\d{2}-\d{2}[T ][^)]*\)\s*$/i;

/**
 * 预扫描文档正文（跳过围栏代码块内部）以判断是否采用防碰撞注释锚点格式（`sd:` 或旧版 `av:`）。
 */
function detectCommentMarkerMode(lines: string[], bodyStart: number): boolean {
  let fence: FenceState | null = null;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!fence) {
      if (
        SD_CONVERSATION_MARKER_RE.test(line) ||
        SD_ARTIFACTS_MARKER_RE.test(line) ||
        SD_TURN_MARKER_RE.test(line)
      ) {
        return true;
      }
    }
    fence = nextFenceState(fence, line);
  }
  return false;
}

/**
 * 将 SessionDock Markdown 会话文档反序列化为结构化元数据、轮次和产物列表。
 *
 * - 当文档包含 `<!-- sd:... -->`（或历史 `<!-- av:... -->`）锚点时启用防碰撞模式：仅以锚点切分区段与轮次，
 *   正文中裸露的 `## Artifacts`、`## Conversation`、`### User` 均作为普通文本原样保留；
 * - 当读取旧版 v0.1 `.md` 文档时自动回退到标题解析，同时享有修复后的围栏状态机保护。
 */
export function parseSessionMarkdown(markdownText: string | null | undefined): ParsedMarkdownSession {
  const raw = String(markdownText ?? '');
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const meta: ParsedMarkdownMeta = {
    id: '',
    agent: '',
    title: '',
    machine: '',
    project: '',
    created_at: '',
    updated_at: '',
    turn_count: 0,
    source_hash: '',
  };

  let bodyStart = 0;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === '---') {
        bodyStart = i + 1;
        break;
      }
      const match = lines[i]!.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (match) {
        const key = match[1]!;
        const val = match[2]!;
        meta[key] = parseYamlScalar(val);
      }
    }
  }

  const turns: SessionTurn[] = [];
  const artifacts: SessionArtifact[] = [];
  const useMarkerMode = detectCommentMarkerMode(lines, bodyStart);

  let section: 'artifacts' | 'conversation' | null = null;
  let currentTurn: PendingTurn | null = null;
  let currentArtifact: PendingArtifact | null = null;
  let fence: FenceState | null = null;

  const flushCurrent = (): void => {
    if (currentTurn) {
      turns.push(finalizeTurn(currentTurn));
      currentTurn = null;
    }
    if (currentArtifact) {
      artifacts.push(finalizeArtifact(currentArtifact));
      currentArtifact = null;
    }
  };

  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i]!;

    // 旧版导出器偶发遗漏代码围栏闭合：仅在旧版标题解析模式下，带时间戳的真实轮次标题可隐式结束围栏，
    // 避免围栏后的轮次被整体吞入上一条消息（正文与代码围栏内容仍完整保留在上一条消息的 text 中）。
    if (
      fence &&
      !useMarkerMode &&
      section === 'conversation' &&
      LEGACY_TURN_HEADING_WITH_TS_RE.test(line)
    ) {
      fence = null;
    }

    if (!fence) {
      if (useMarkerMode) {
        if (SD_ARTIFACTS_MARKER_RE.test(line)) {
          flushCurrent();
          section = 'artifacts';
          if (i + 1 < lines.length && /^##\s+Artifacts\s*$/.test(lines[i + 1]!)) {
            i += 1;
          }
          continue;
        }

        if (SD_CONVERSATION_MARKER_RE.test(line)) {
          flushCurrent();
          section = 'conversation';
          if (i + 1 < lines.length && /^##\s+Conversation\s*$/.test(lines[i + 1]!)) {
            i += 1;
          }
          continue;
        }

        if (section === 'artifacts') {
          const artMarker = line.match(SD_ARTIFACT_MARKER_RE);
          if (artMarker) {
            if (currentArtifact) {
              artifacts.push(finalizeArtifact(currentArtifact));
            }
            const name = unescapeAttrValue(artMarker[1]!);
            currentArtifact = { name, lines: [] };
            if (i + 1 < lines.length && /^###\s+/.test(lines[i + 1]!)) {
              i += 1;
            }
            continue;
          }
          // 兼容存在 `<!-- sd:artifacts -->` 但未逐个标注 `<!-- sd:artifact -->` 的手写文档
          const legacyArtHeading = line.match(/^###\s+(.+?)\s*$/);
          if (legacyArtHeading && !currentArtifact) {
            currentArtifact = { name: legacyArtHeading[1]!, lines: [] };
            continue;
          }
        }

        if (section === 'conversation') {
          const turnMarker = line.match(SD_TURN_MARKER_RE);
          if (turnMarker) {
            if (currentTurn) {
              turns.push(finalizeTurn(currentTurn));
            }
            currentTurn = {
              role: turnMarker[1]!.toLowerCase() === 'assistant' ? 'assistant' : 'user',
              timestamp: unescapeAttrValue(turnMarker[2] ?? '').trim(),
              lines: [],
            };
            if (
              i + 1 < lines.length &&
              /^###\s+(User|Assistant)(?:\s*\([^)]*\))?\s*$/i.test(lines[i + 1]!)
            ) {
              i += 1;
            }
            continue;
          }
        }
      } else {
        // 旧版 v0.1 标题解析回退路径
        if (/^##\s+Artifacts\s*$/.test(line)) {
          flushCurrent();
          section = 'artifacts';
          continue;
        }

        if (/^##\s+Conversation\s*$/.test(line)) {
          flushCurrent();
          section = 'conversation';
          continue;
        }

        if (section === 'artifacts') {
          const artHeading = line.match(/^###\s+(.+?)\s*$/);
          if (artHeading) {
            if (currentArtifact) {
              artifacts.push(finalizeArtifact(currentArtifact));
            }
            currentArtifact = { name: artHeading[1]!, lines: [] };
            continue;
          }
        }

        if (section === 'conversation') {
          const turnHeading = line.match(/^###\s+(User|Assistant)(?:\s*\(([^)]*)\))?\s*$/i);
          if (turnHeading) {
            if (currentTurn) {
              turns.push(finalizeTurn(currentTurn));
            }
            currentTurn = {
              role: turnHeading[1]!.toLowerCase() === 'assistant' ? 'assistant' : 'user',
              timestamp: (turnHeading[2] ?? '').trim(),
              lines: [],
            };
            continue;
          }
        }
      }
    }

    fence = nextFenceState(fence, line);

    if (section === 'artifacts' && currentArtifact) {
      currentArtifact.lines.push(line);
    } else if (section === 'conversation' && currentTurn) {
      currentTurn.lines.push(line);
    }
  }

  flushCurrent();

  if (typeof meta.turn_count !== 'number' || Number.isNaN(meta.turn_count)) {
    meta.turn_count = turns.length;
  }

  return {
    meta,
    turns,
    artifacts,
    raw,
  };
}

interface NormalizedRenderView {
  id: string;
  agent: string;
  title: string;
  machine: string;
  project: string;
  model: string;
  git: SessionGitContext;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  turns: SessionTurn[];
  artifacts: SessionArtifact[];
}

function normalizeForRender(session: RenderableSession | null | undefined): NormalizedRenderView {
  if (!session) {
    return {
      id: '',
      agent: '',
      title: '',
      machine: '',
      project: '',
      model: '',
      git: {},
      createdAt: '',
      updatedAt: '',
      turnCount: 0,
      turns: [],
      artifacts: [],
    };
  }

  const turns: SessionTurn[] = Array.isArray(session.turns)
    ? session.turns.map((t) => ({
        role: t.role === 'assistant' ? 'assistant' : 'user',
        timestamp: String(t.timestamp ?? ''),
        text: String(t.text ?? ''),
        tools: Array.isArray(t.tools) ? t.tools.map((tool) => String(tool)) : [],
      }))
    : [];

  const artifacts: SessionArtifact[] = Array.isArray(session.artifacts)
    ? session.artifacts.map((a) => ({
        name: String(a.name ?? ''),
        content: String(a.content ?? ''),
      }))
    : [];

  if ('meta' in session && session.meta) {
    const m = session.meta;
    return {
      id: String(m.id ?? ''),
      agent: String(m.agent ?? ''),
      title: String(m.title ?? ''),
      machine: String(m.machine ?? ''),
      project: String(m.project ?? ''),
      model: String(m.model ?? ''),
      git: {
        branch: m.git_branch ? String(m.git_branch) : undefined,
        commit: m.git_commit ? String(m.git_commit) : undefined,
      },
      createdAt: String(m.created_at ?? ''),
      updatedAt: String(m.updated_at ?? ''),
      turnCount:
        typeof m.turn_count === 'number' && Number.isFinite(m.turn_count)
          ? m.turn_count
          : turns.length,
      turns,
      artifacts,
    };
  }

  const s = session as SessionInput | CanonicalSession;
  return {
    id: String(s.id ?? ''),
    agent: String(s.agent ?? ''),
    title: String(s.title ?? ''),
    machine: String(s.machine ?? ''),
    project: String(s.project ?? ''),
    model: String(s.model ?? ''),
    git: {
      branch: s.git?.branch,
      commit: s.git?.commit,
    },
    createdAt: String(s.createdAt ?? ('created_at' in s ? s.created_at : '') ?? ''),
    updatedAt: String(s.updatedAt ?? ('updated_at' in s ? s.updated_at : '') ?? ''),
    turnCount: 'turnCount' in s && typeof s.turnCount === 'number' ? s.turnCount : turns.length,
    turns,
    artifacts,
  };
}

function formatSingleTurn(turn: SessionTurn, index: number): string {
  const roleLabel = turn.role === 'assistant' ? 'Assistant' : 'User';
  const ts = turn.timestamp ? ` (${turn.timestamp})` : '';
  const tools =
    Array.isArray(turn.tools) && turn.tools.length > 0
      ? `_Tools: ${turn.tools.join(', ')}_\n\n`
      : '';
  return `### [${index + 1}] ${roleLabel}${ts}\n\n${tools}${turn.text || ''}`.trimEnd();
}

function truncateSingleLine(text: string, limit: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  if (limit <= 3) return safeSliceUtf16(clean, limit);
  return `${safeSliceUtf16(clean, limit - 3)}...`;
}

function truncateMultiline(text: string, limit: number): string {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (clean.length <= limit) return clean;
  if (limit <= 15) return safeSliceUtf16(clean, limit);
  return `${safeSliceUtf16(clean, limit - 15).trimEnd()}\n...[truncated]`;
}

function resolveMaxChars(
  optionsOrNum: RenderBudgetOptions | number | undefined,
  fallback: number,
): number {
  const raw = typeof optionsOrNum === 'number' ? optionsOrNum : optionsOrNum?.maxChars;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return fallback;
}

/**
 * 构建有界上下文续接提示词（"Resume Pack"），便于另一台电脑或另一款 Agent 无缝接力：
 * - 包含元数据与可选 Git 分支/提交上下文；
 * - 为关键 Artifacts 分配高达总预算 25%（单件上限 2000 字符）的充足配额，保留计划/结论细节；
 * - 优先完整保留最新轮次，压缩更早轮次为时间线摘要；
 * - 全程使用 UTF-16 安全截断，并在空间允许时始终完整保留 `## Continuation Request` 尾部指令。
 */
export function buildResumePack(
  parsedSession: RenderableSession,
  options: RenderBudgetOptions | number = {},
): string {
  const maxChars = resolveMaxChars(options, 24_000);
  const view = normalizeForRender(parsedSession);
  const { turns, artifacts } = view;

  const headerLines = [
    `# Session Resume Pack: ${view.title || view.id || 'Untitled Session'}`,
    '',
    `- **Session ID**: ${view.id || 'unknown'}`,
    `- **Source Agent**: ${view.agent || 'unknown'}`,
    `- **Machine**: ${view.machine || 'unknown'}`,
    `- **Project**: ${view.project || '-'}`,
  ];

  const gitSummary = formatGitSummary(view.git.branch, view.git.commit);
  if (gitSummary) {
    headerLines.push(`- **Git**: ${gitSummary}`);
  }
  if (view.model) {
    headerLines.push(`- **Model**: ${view.model}`);
  }
  headerLines.push(
    `- **Created**: ${view.createdAt || '-'}`,
    `- **Updated**: ${view.updatedAt || '-'}`,
    `- **Total Turns**: ${turns.length || view.turnCount || 0}`,
  );

  const footer = [
    '',
    '## Continuation Request',
    '',
    'Please continue helping on this task from the current state shown above. Summarize your understanding briefly only if needed, verify workspace files if relevant, and proceed with the next step.',
  ].join('\n');

  // 极端小预算保底：若连 footer 都放不下，执行 UTF-16 安全截断
  if (maxChars <= footer.length + 32) {
    return safeSliceUtf16(`${headerLines.join('\n')}${footer}`, maxChars);
  }

  const firstUserIdx = turns.findIndex((t) => t.role === 'user' && t.text.trim().length > 0);
  const goalCap = Math.min(1200, Math.max(120, Math.floor(maxChars * 0.12)));
  const goalBlock =
    firstUserIdx >= 0
      ? `\n\n## Initial Goal\n\n${truncateSingleLine(turns[firstUserIdx]!.text, goalCap)}`
      : '';

  // 关键产物预算：最高占 maxChars 的 25%，单个产物最高 2000 字符，最多展示前 10 份产物
  let artifactsBlock = '';
  if (artifacts.length > 0) {
    const maxArtifactsBudget = Math.floor(maxChars * 0.25);
    if (maxArtifactsBudget >= 120) {
      const shown = artifacts.slice(0, 10);
      const perArtCap = Math.min(
        2000,
        Math.max(160, Math.floor((maxArtifactsBudget - 40) / shown.length) - 24),
      );
      const artSections: string[] = ['', '## Key Artifacts'];
      let usedArtChars = '\n## Key Artifacts'.length;
      let includedCount = 0;

      for (const art of shown) {
        const snippet = truncateMultiline(art.content, perArtCap);
        const block = `\n\n### ${art.name}\n\n${snippet}`;
        if (usedArtChars + block.length > maxArtifactsBudget && includedCount > 0) {
          break;
        }
        const fittedBlock =
          usedArtChars + block.length > maxArtifactsBudget
            ? safeSliceUtf16(block, Math.max(40, maxArtifactsBudget - usedArtChars))
            : block;
        artSections.push(fittedBlock);
        usedArtChars += fittedBlock.length;
        includedCount += 1;
      }

      if (includedCount < artifacts.length) {
        const omittedNotice = `\n\n_(+${artifacts.length - includedCount} more artifact(s) omitted)_`;
        if (usedArtChars + omittedNotice.length <= maxArtifactsBudget + 64) {
          artSections.push(omittedNotice);
        }
      }
      artifactsBlock = `\n${artSections.join('')}`;
    }
  }

  const convHeading = '\n\n## Conversation Context\n\n';
  let header = `${headerLines.join('\n')}${goalBlock}${artifactsBlock}${convHeading}`;

  // 确保 header + footer 绝不挤占掉 footer 本身
  const maxHeaderBudget = maxChars - footer.length;
  if (header.length > maxHeaderBudget) {
    // 优先收缩或省略 artifactsBlock / goalBlock，保住元信息与 Continuation Request
    const slimHeader = `${headerLines.join('\n')}${goalBlock}${convHeading}`;
    if (slimHeader.length <= maxHeaderBudget) {
      header = slimHeader;
    } else {
      const bareHeader = `${headerLines.join('\n')}${convHeading}`;
      header =
        bareHeader.length <= maxHeaderBudget
          ? bareHeader
          : safeSliceUtf16(bareHeader, maxHeaderBudget);
    }
  }

  const budgetForTurns = Math.max(0, maxChars - header.length - footer.length);

  // 1. 尝试原样容纳所有轮次
  const allFormatted = turns.map((t, idx) => formatSingleTurn(t, idx));
  const fullBody = allFormatted.join('\n\n');
  if (fullBody.length <= budgetForTurns) {
    return `${header}${fullBody}${footer}`;
  }

  // 2. 优先从后往前保留尽可能多的最新轮次（最多占 78% 轮次预算，为早期摘要留出空间）
  const keptIndices: number[] = [];
  let usedChars = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const block = allFormatted[i]!;
    const extra = keptIndices.length > 0 ? block.length + 2 : block.length;
    if (usedChars + extra <= budgetForTurns * 0.78 || keptIndices.length === 0) {
      if (usedChars + extra <= budgetForTurns) {
        keptIndices.unshift(i);
        usedChars += extra;
      } else {
        if (keptIndices.length === 0 && budgetForTurns > 40) {
          keptIndices.unshift(i);
          usedChars = budgetForTurns;
        }
        break;
      }
    } else {
      break;
    }
  }

  const firstKept = keptIndices.length > 0 ? keptIndices[0]! : turns.length;
  const omittedTurns = turns.slice(0, firstKept);

  let omittedBlock = '';
  if (omittedTurns.length > 0) {
    const summaryBudget = Math.max(0, budgetForTurns - usedChars - 40);
    if (summaryBudget > 80) {
      const summaryLines = [
        `_[Omitted ${omittedTurns.length} earlier turns; condensed timeline:]_`,
        '',
      ];
      let sumLen = summaryLines.join('\n').length;
      for (let i = 0; i < omittedTurns.length; i += 1) {
        const t = omittedTurns[i]!;
        const role = t.role === 'assistant' ? 'Assistant' : 'User';
        const line = `- Turn ${i + 1} (${role}): ${truncateSingleLine(t.text, 140)}`;
        const moreNotice = `- ... (${omittedTurns.length - i} more turns omitted)`;
        if (sumLen + line.length + 1 + moreNotice.length + 1 > summaryBudget) {
          summaryLines.push(moreNotice);
          break;
        }
        summaryLines.push(line);
        sumLen += line.length + 1;
      }
      omittedBlock = `${summaryLines.join('\n')}\n\n`;
    } else if (budgetForTurns > 60) {
      omittedBlock = `_[${omittedTurns.length} earlier turns omitted due to size limit]_\n\n`;
    }
  }

  const remainingForRecent = Math.max(0, budgetForTurns - omittedBlock.length);
  let recentBody = keptIndices.map((idx) => allFormatted[idx]!).join('\n\n');
  if (recentBody.length > remainingForRecent) {
    recentBody =
      remainingForRecent > 20
        ? `${safeSliceUtf16(recentBody, remainingForRecent - 15).trimEnd()}\n...[truncated]`
        : safeSliceUtf16(recentBody, remainingForRecent);
  }

  let body = `${omittedBlock}${recentBody}`;
  if (body.length > budgetForTurns) {
    body = safeSliceUtf16(body, budgetForTurns);
  }

  return `${header}${body}${footer}`;
}

function formatCompactTurn(turn: SessionTurn, index: number, perTurnCap: number): string {
  const label = turn.role === 'assistant' ? 'Assistant' : 'User';
  const ts = turn.timestamp ? ` (${turn.timestamp})` : '';
  const toolsLine =
    Array.isArray(turn.tools) && turn.tools.length > 0
      ? `\n_Tools: ${turn.tools.join(', ')}_`
      : '';
  const rawText = String(turn.text ?? '').trim();
  const cappedText =
    rawText.length > perTurnCap
      ? `${safeSliceUtf16(rawText, Math.max(16, perTurnCap - 3)).trimEnd()}...`
      : rawText;
  return `### [${index + 1}] ${label}${ts}\n${cappedText}${toolsLine}`;
}

/**
 * 构建紧凑对话视图（Compact Mode）：
 * - 优先保留首个用户目标轮次（Head）+ 尽可能多的**最近轮次**（Tail）；
 * - 单轮文本上限随 `maxChars` 自适应缩放（400~4000 字符），避免大预算下被死板截断；
 * - 全程使用 UTF-16 安全截断，严格满足 `result.length <= maxChars`。
 */
export function buildCompactContent(
  session: RenderableSession,
  options: RenderBudgetOptions | number = {},
): string {
  const maxChars = Math.max(200, resolveMaxChars(options, 16_000));
  const view = normalizeForRender(session);
  const { turns, artifacts } = view;

  const headerLines = [
    `# ${view.title || view.id || 'Session'}`,
    '',
    `- **ID**: \`${view.id || ''}\``,
    `- **Agent**: ${view.agent || ''} | **Machine**: ${view.machine || ''} | **Project**: ${view.project || ''}`,
  ];
  const gitSummary = formatGitSummary(view.git.branch, view.git.commit);
  if (gitSummary) {
    headerLines.push(`- **Git**: ${gitSummary}`);
  }
  headerLines.push(
    `- **Updated**: ${view.updatedAt || view.createdAt || ''} | **Turns**: ${turns.length || view.turnCount || 0}`,
  );
  if (artifacts.length > 0) {
    headerLines.push(`- **Artifacts**: ${artifacts.map((a) => a.name).join(', ')}`);
  }
  headerLines.push('', '## Compact Transcript', '');

  const header = `${headerLines.join('\n')}\n`;
  if (turns.length === 0) {
    return safeSliceUtf16(header, maxChars);
  }

  // 单轮字符上限随总预算线性缩放：小预算紧凑，大预算更完整
  const perTurnCap = Math.max(400, Math.min(4000, Math.floor(maxChars * 0.15)));
  const bodyBudget = Math.max(0, maxChars - header.length - 1);

  const allBlocks = turns.map((turn, idx) => formatCompactTurn(turn, idx, perTurnCap));
  const fullJoined = allBlocks.join('\n\n');
  if (fullJoined.length <= bodyBudget) {
    return `${header}${fullJoined}\n`;
  }

  // 预算不足以装下全部轮次：执行 Head（首个用户目标）+ Tail（最近若干轮次）策略
  const firstUserIdx = turns.findIndex((t) => t.role === 'user' && t.text.trim().length > 0);
  const headIdx = firstUserIdx >= 0 ? firstUserIdx : 0;

  let headBlock = '';
  let usedByHead = 0;
  if (turns.length > 1 && headIdx < turns.length - 1 && bodyBudget >= 160) {
    const headBudget = Math.min(allBlocks[headIdx]!.length, Math.max(120, Math.floor(bodyBudget * 0.25)));
    headBlock =
      allBlocks[headIdx]!.length <= headBudget
        ? allBlocks[headIdx]!
        : `${safeSliceUtf16(allBlocks[headIdx]!, Math.max(24, headBudget - 15)).trimEnd()}\n...[truncated]`;
    usedByHead = headBlock.length + 2;
  }

  const noticeReserve = 56;
  const tailBudget = Math.max(0, bodyBudget - usedByHead - noticeReserve);
  const recentIndices: number[] = [];
  let usedByTail = 0;

  const stopExclusive = headBlock ? headIdx : -1;
  for (let i = turns.length - 1; i > stopExclusive; i -= 1) {
    const block = allBlocks[i]!;
    const extra = recentIndices.length > 0 ? block.length + 2 : block.length;
    if (usedByTail + extra <= tailBudget) {
      recentIndices.unshift(i);
      usedByTail += extra;
    } else {
      break;
    }
  }

  // 至少保底展示最后一轮（若单轮即超预算，则做安全截断）
  let recentBlocks: string[];
  if (recentIndices.length === 0) {
    const lastIdx = turns.length - 1;
    const lastBlock = allBlocks[lastIdx]!;
    recentIndices.push(lastIdx);
    const clipped =
      tailBudget > 24
        ? `${safeSliceUtf16(lastBlock, tailBudget - 15).trimEnd()}\n...[truncated]`
        : safeSliceUtf16(lastBlock, tailBudget);
    recentBlocks = [clipped];
  } else {
    recentBlocks = recentIndices.map((idx) => allBlocks[idx]!);
  }

  const firstRecentIdx = recentIndices[0]!;
  const omittedCount = headBlock
    ? Math.max(0, firstRecentIdx - headIdx - 1) + headIdx
    : Math.max(0, firstRecentIdx);

  const parts: string[] = [];
  if (headBlock) {
    parts.push(headBlock);
  }
  if (omittedCount > 0) {
    parts.push(`_... (${omittedCount} earlier/middle turns omitted)_`);
  }
  parts.push(...recentBlocks);

  const combined = `${header}${parts.join('\n\n')}\n`;
  if (combined.length <= maxChars) {
    return combined;
  }
  return `${safeSliceUtf16(combined, maxChars - 1).trimEnd()}\n`;
}
