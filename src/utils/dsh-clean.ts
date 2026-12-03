/**
 * SessionDock — DSH 思考过程与系统注入消息清洗工具 (DSH Thinking & Noise Sanitizer)
 *
 * 集中提供纯粹、无 Node 内置模块依赖（可同时运行于 Node 服务端与 esbuild 浏览器端）的 DSH 会话清洗函数：
 * 1. `stripThinkingTags`: 剥离正文中残余的 XML 思考标签（`<think>` / `<thinking>` / `<thought>` /
 *    `<reasoning>`），同时严格保护围栏代码块（```` ```...``` ```` / `~~~...~~~`）与行内反引号代码；
 * 2. `isDshSyntheticUserText`: 识别 DSH 自动注入的系统 `user/message` 消息（runtime context、
 *    `<system-reminder>` 技能目录、采样时间、审批策略变更、子 Agent / 后台任务完成回执等）；
 * 3. `cleanDshTurns`: 丢弃合成系统用户消息与中断造成的空文本 tool-only 卡片，并将两次真实人类提问之间的
 *    所有连续助手步骤（含工具调用前的中间思考旁白）折叠为仅保留最终回答，同时合并去重全部工具名。
 */

import type { SessionTurn } from '../types.ts';

/** DSH 助手内容块中属于思考过程、在同步和展示时应直接忽略的 `block.type`（小写匹配） */
export const DSH_THINKING_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'reasoning',
  'thinking',
  'thought',
  'redacted_thinking',
  'analysis',
]);

/** 可传入 `cleanDshTurns()` 的宽松对话轮次结构 */
export interface DshTurnLike {
  role?: string;
  timestamp?: string;
  text?: string;
  tools?: readonly string[];
}

/** DSH 自动注入、非真实人类输入的系统 `user` 消息前缀规则（均严格锚定开头） */
const DSH_SYNTHETIC_USER_PATTERNS: readonly RegExp[] = [
  // DSH 运行时上下文快照（cwd、文件策略等）
  /^Current runtime context\./i,
  // 系统提醒与技能目录注入块（`<system-reminder>`）
  /^<system-reminder(?:\s[^>]*)?>/i,
  // 每轮发送给模型前的采样时间戳与时区快照
  /^Time sampled while preparing turn\s+\d+/i,
  // 审批策略切换提示（ask <-> never）
  /^The (?:user changed the approval policy|approval policy changed) from\b/i,
  // 后台子代理结束或汇报回执（不应打断主助手回答链）
  /^Background subagent\s+[0-9a-f-]{8,}\s+(?:finished|reported)\b/i,
  // Agent 间异步消息递送通知
  /^Agent\s+[0-9a-f-]{8,}\s+sent a message:/i,
  // 后台 Shell/工具作业完成通知
  /^background job\s+\S+\s+\(/i,
  // DSH 防死循环系统提示（重复调用同一工具参数）
  /^You are repeating the exact same tool call with identical arguments\./i,
  // DSH 重复工具调用告警前缀
  /^Repeated tool call detected:\s*/i,
];

const PAIRED_THINK_TAG_RE = /<(think|thinking|thought|reasoning)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const UNCLOSED_LINE_THINK_TAG_RE = /(?:^|\n)[ \t]*<(think|thinking|thought|reasoning)(?:\s[^>]*)?>[\s\S]*$/i;
const CLOSING_THINK_TAG_RE = /<\/(?:think|thinking|thought|reasoning)>/i;

/**
 * 在非代码块正文中按顺序替换为零冲突占位符：
 * - 先保护合法闭合的围栏代码块（以及后续不含闭合思考标签的尾部未闭合围栏），避免代码块内示例标签被误删；
 * - 再在非围栏区域内按 CommonMark 反引号数量规则保护行内代码 span；
 * - 返回脱敏后的待处理文本及对应的代码片段还原数组。
 */
function maskMarkdownCodeSegments(normalizedText: string): {
  masked: string;
  segments: string[];
  marker: string;
} {
  let marker = '__SD_CODE_MASK_';
  while (normalizedText.includes(marker)) {
    marker = `_${marker}`;
  }

  const segments: string[] = [];
  const pushCode = (code: string): string => {
    const token = `${marker}${segments.length}__`;
    segments.push(code);
    return token;
  };

  // 第一阶段：线性扫描围栏代码块（遵循 0-3 空格缩进 + 3+ 个 ` 或 ~）
  const lines = normalizedText.split('\n');
  const stage1Parts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const fenceChar = openMatch[1]![0]!;
      const fenceLen = openMatch[1]!.length;
      const infoString = openMatch[2] ?? '';
      // CommonMark 规定反引号围栏的 info string 不能再包含反引号（否则实际属于行内代码而非围栏）
      if (fenceChar === '`' && infoString.includes('`')) {
        stage1Parts.push(line);
        i += 1;
        continue;
      }

      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const cand = lines[j]!;
        const closeMatch = cand.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
        if (
          closeMatch &&
          closeMatch[1]![0] === fenceChar &&
          closeMatch[1]!.length >= fenceLen
        ) {
          closeIdx = j;
          break;
        }
      }

      if (closeIdx !== -1) {
        stage1Parts.push(pushCode(lines.slice(i, closeIdx + 1).join('\n')));
        i = closeIdx + 1;
        continue;
      }

      // 若未闭合围栏一直到文末，仅当后续不再包含 `</think>` 等闭合标签时才视作代码块，以免吞掉思考闭合标签
      const restText = lines.slice(i + 1).join('\n');
      if (!CLOSING_THINK_TAG_RE.test(restText)) {
        stage1Parts.push(pushCode(lines.slice(i).join('\n')));
        i = lines.length;
        continue;
      }
    }

    stage1Parts.push(line);
    i += 1;
  }

  const withoutFences = stage1Parts.join('\n');

  // 第二阶段：保护行内反引号代码 span（精确匹配等长连续反引号 `k`）
  const outChunks: string[] = [];
  let cursor = 0;
  while (cursor < withoutFences.length) {
    const tickPos = withoutFences.indexOf('`', cursor);
    if (tickPos === -1) {
      outChunks.push(withoutFences.slice(cursor));
      break;
    }

    if (tickPos > cursor) {
      outChunks.push(withoutFences.slice(cursor, tickPos));
    }

    let openEnd = tickPos;
    while (openEnd < withoutFences.length && withoutFences[openEnd] === '`') {
      openEnd += 1;
    }
    const tickCount = openEnd - tickPos;

    // 向后查找精确长度为 tickCount 的闭合反引号序列
    let searchPos = openEnd;
    let closeStart = -1;
    let closeEnd = -1;
    while (searchPos < withoutFences.length) {
      const nextTick = withoutFences.indexOf('`', searchPos);
      if (nextTick === -1) break;
      let nextEnd = nextTick;
      while (nextEnd < withoutFences.length && withoutFences[nextEnd] === '`') {
        nextEnd += 1;
      }
      if (nextEnd - nextTick === tickCount) {
        closeStart = nextTick;
        closeEnd = nextEnd;
        break;
      }
      searchPos = nextEnd;
    }

    if (closeStart !== -1) {
      outChunks.push(pushCode(withoutFences.slice(tickPos, closeEnd)));
      cursor = closeEnd;
    } else {
      // 未闭合的孤立反引号序列按原样保留为普通文本
      outChunks.push(withoutFences.slice(tickPos, openEnd));
      cursor = openEnd;
    }
  }

  return {
    masked: outChunks.join(''),
    segments,
    marker,
  };
}

/**
 * 剥离文本中可能残留的内联思考标签块（`<think>` / `<thinking>` / `<thought>` / `<reasoning>`），
 * 同时保留 Markdown 围栏代码块与行内代码中的示例标签，并规范化多余空行。
 */
export function stripThinkingTags(text: string): string {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';

  const normalized = raw.replace(/\r\n/g, '\n');
  if (!/<\/?(?:think|thinking|thought|reasoning)\b/i.test(normalized)) {
    return normalized.trim();
  }

  const { masked, segments, marker } = maskMarkdownCodeSegments(normalized);

  let cleaned = masked.replace(PAIRED_THINK_TAG_RE, '');
  cleaned = cleaned.replace(UNCLOSED_LINE_THINK_TAG_RE, '');
  // 仅在非代码部分压缩多余连续空行，确保代码块内部空行不受任何影响
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  if (segments.length > 0) {
    cleaned = cleaned.replace(new RegExp(`${marker}(\\d+)__`, 'g'), (_full, idxStr: string) => {
      const idx = Number.parseInt(idxStr, 10);
      return segments[idx] ?? '';
    });
  }

  return cleaned.trim();
}

/**
 * 判断一条 `user` 角色文本是否属于 DSH 自动注入的非人类系统消息（或空消息）。
 */
export function isDshSyntheticUserText(text: string): boolean {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return true;
  return DSH_SYNTHETIC_USER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * 提取并按首次出现顺序去重连续助手步骤中调用过的所有工具名称。
 */
function dedupeToolNames(turns: readonly DshTurnLike[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const turn of turns) {
    if (!Array.isArray(turn.tools)) continue;
    for (const raw of turn.tools) {
      const name = String(raw ?? '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      merged.push(name);
    }
  }
  return merged;
}

/**
 * 清洗 DSH 会话的对话轮次序列：
 * - 剥离正文残余 `<think>` 等思考标签；
 * - 过滤全部 DSH 系统注入 `user` 消息，且遇到它们时**不切断**当前连续的助手调用链；
 * - 将两次真实人类提问之间的连续 `assistant` 轮次（工具调用前的中间思考/过程旁白及空文本 tool-only
 *   占位卡片）折叠为仅保留最终非空助手回复，同时合并保留期间所有去重工具名称。
 */
export function cleanDshTurns(turns: readonly DshTurnLike[]): SessionTurn[] {
  if (!Array.isArray(turns) || turns.length === 0) {
    return [];
  }

  const result: SessionTurn[] = [];
  let assistantRun: DshTurnLike[] = [];

  const flushAssistantRun = (): void => {
    if (assistantRun.length === 0) return;

    let finalCandidate: { timestamp: string; text: string } | null = null;
    for (const entry of assistantRun) {
      const cleanedText = stripThinkingTags(entry.text ?? '');
      if (cleanedText.length > 0) {
        finalCandidate = {
          timestamp: String(entry.timestamp ?? '').trim(),
          text: cleanedText,
        };
      }
    }

    if (finalCandidate) {
      result.push({
        role: 'assistant',
        timestamp: finalCandidate.timestamp,
        text: finalCandidate.text,
        tools: dedupeToolNames(assistantRun),
      });
    }

    assistantRun = [];
  };

  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    const role = turn.role === 'assistant' ? 'assistant' : 'user';
    if (role === 'assistant') {
      assistantRun.push(turn);
      continue;
    }

    const cleanedUserText = stripThinkingTags(turn.text ?? '');
    if (isDshSyntheticUserText(cleanedUserText)) {
      // 穿插在工具调用中间的系统注入用户事件绝不 flush assistantRun，保证整条助手链折叠为一轮最终回复
      continue;
    }

    flushAssistantRun();
    result.push({
      role: 'user',
      timestamp: String(turn.timestamp ?? '').trim(),
      text: cleanedUserText,
      tools: [],
    });
  }

  flushAssistantRun();
  return result;
}

/**
 * 逐项比对两组规范化轮次是否在角色、时间戳、文本及工具列表上完全一致。
 */
export function areTurnsEqual(a: readonly SessionTurn[], b: readonly SessionTurn[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.role !== right.role ||
      left.timestamp !== right.timestamp ||
      left.text !== right.text
    ) {
      return false;
    }
    const leftTools = Array.isArray(left.tools) ? left.tools : [];
    const rightTools = Array.isArray(right.tools) ? right.tools : [];
    if (leftTools.length !== rightTools.length) return false;
    for (let j = 0; j < leftTools.length; j += 1) {
      if (leftTools[j] !== rightTools[j]) return false;
    }
  }
  return true;
}
