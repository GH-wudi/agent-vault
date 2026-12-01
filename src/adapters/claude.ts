/**
 * SessionDock — Claude Code 会话适配器 (Claude Code JSONL Session Adapter)
 *
 * 递归扫描 `~/.claude/projects` 下的 `.jsonl` 对话日志，自动忽略独立的 `subagents/` 侧链文件。
 *
 * v0.2.0 关键改进：
 * 1. 跳过 `item.isMeta === true` 的合成用户记录（如 `<local-command-caveat>`、Skill 注入包装器），
 *    避免污染对话轮次或被误提取为会话标题；
 * 2. 提取 `item.type === 'summary'` 中的 `item.summary` 作为显式会话标题；
 * 3. 将共享同一 `item.message?.id` 的连续 `assistant` JSONL 记录合并为单条助手轮次，
 *    保证同一条模型响应中拆行落盘的 `text` 与 `tool_use` 绑定在同一轮次中，
 *    并在 `message.id` 切换、用户轮次到达或文件结束时可靠刷新；
 * 4. 支持 `sourceCache` 增量指纹跳过与 `compareSessionFreshness` 去重。
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  AdapterCollectContext,
  AgentAdapter,
  AgentConfigEntry,
  SessionTurnInput,
} from '../types.ts';
import {
  buildFileFingerprint,
  compareSessionFreshness,
  createSessionRecord,
  extractTextBlocks,
  formatErrorMessage,
  normalizeTimestamp,
  parseJsonlLines,
  resolveAgentPaths,
  walkFiles,
  type AdapterSessionRecord,
} from './base.ts';

interface ActiveAssistantGroup {
  messageId: string;
  timestamp: string;
  texts: string[];
  tools: string[];
}

function extractClaudeAssistantContent(content: unknown): { text: string; tools: string[] } {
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
    if (b.type === 'thinking' || b.type === 'redacted_thinking') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      texts.push(b.text.trim());
    } else if (b.type === 'tool_use' && b.name) {
      tools.push(String(b.name));
    }
  }
  return { text: texts.join('\n\n').trim(), tools };
}

function parseClaudeFile(
  filePath: string,
  { machine, warnings }: { machine: string; warnings: string[] },
): AdapterSessionRecord | null {
  const raw = fs.readFileSync(filePath, 'utf8');
  const items = parseJsonlLines(raw, filePath, warnings);
  if (items.length === 0) return null;

  // 跳过专用的 subagents 侧链日志文件，防止子代理记录覆盖主 sessionId
  const inSubagentsDir = path.basename(path.dirname(filePath)).toLowerCase() === 'subagents';
  const allSidechain =
    items.some((x) => x.isSidechain === true) &&
    items.every((x) => x.isSidechain === true || (x.type !== 'user' && x.type !== 'assistant'));
  if (inSubagentsDir && allSidechain) {
    return null;
  }

  let sessionId = path.basename(filePath, '.jsonl');
  let explicitTitle = '';
  let cwd = '';
  let model = '';
  let createdAt = '';
  let updatedAt = '';

  const turns: SessionTurnInput[] = [];
  let pendingTools: string[] = [];
  let pendingToolTs = '';
  let activeAssistant: ActiveAssistantGroup | null = null;

  /**
   * 刷新当前按 `message.id` 聚合中的助手消息组：
   * - 若组内包含文本，则连同已收集的工具一次性落盘为一条完整的助手轮次；
   * - 若组内仅有工具调用而无文本，则把工具并入 `pendingTools`，使其能自然附着到下一条助手回复，
   *   或在用户打断 / EOF 时由 `flushPendingTools` 落盘为纯工具轮次。
   */
  const flushActiveAssistant = (): void => {
    if (!activeAssistant) return;
    const combinedText = activeAssistant.texts.join('\n\n').trim();
    if (combinedText) {
      turns.push({
        role: 'assistant',
        timestamp: activeAssistant.timestamp || pendingToolTs,
        text: combinedText,
        tools: [...pendingTools, ...activeAssistant.tools],
      });
      pendingTools = [];
      pendingToolTs = '';
    } else if (activeAssistant.tools.length > 0) {
      pendingTools.push(...activeAssistant.tools);
      if (!pendingToolTs && activeAssistant.timestamp) {
        pendingToolTs = activeAssistant.timestamp;
      }
    }
    activeAssistant = null;
  };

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
    if (item.sessionId) sessionId = String(item.sessionId);
    if (!cwd && typeof item.cwd === 'string' && item.cwd.trim()) {
      cwd = item.cwd;
    }
    const normTs = item.timestamp ? normalizeTimestamp(item.timestamp) : '';
    if (normTs) {
      if (!createdAt) createdAt = normTs;
      updatedAt = normTs;
    }

    // Claude Code 摘要记录提供显式会话标题（若出现多条则以较新的覆盖）
    if (item.type === 'summary') {
      if (typeof item.summary === 'string' && item.summary.trim()) {
        explicitTitle = item.summary.trim();
      }
      continue;
    }

    if (item.type === 'user') {
      // 跳过 Claude 注入的合成元数据消息（如 <local-command-caveat>、技能提示包装器）
      if (item.isMeta === true) {
        continue;
      }

      const msg =
        item.message && typeof item.message === 'object'
          ? (item.message as Record<string, unknown>)
          : undefined;
      const content = msg?.content;
      let userText = '';
      if (typeof content === 'string') {
        userText = content.trim();
      } else if (Array.isArray(content)) {
        // 纯 tool_result 的 user 记录不含人类输入，跳过且不打断当前助手轮次上下文
        const hasText = content.some(
          (b) =>
            (typeof b === 'string' && b.trim().length > 0) ||
            (Boolean(b) &&
              typeof b === 'object' &&
              (b as Record<string, unknown>).type === 'text' &&
              typeof (b as Record<string, unknown>).text === 'string' &&
              ((b as Record<string, unknown>).text as string).trim().length > 0),
        );
        if (hasText) {
          userText = extractTextBlocks(content, ['text']).trim();
        }
      }

      if (userText) {
        flushActiveAssistant();
        flushPendingTools();
        turns.push({
          role: 'user',
          timestamp: normTs,
          text: userText,
          tools: [],
        });
      }
      continue;
    }

    if (item.type === 'assistant') {
      const msg =
        item.message && typeof item.message === 'object'
          ? (item.message as Record<string, unknown>)
          : {};
      if (!model && typeof msg.model === 'string' && msg.model.trim()) {
        model = msg.model.trim();
      }
      const messageId = typeof msg.id === 'string' ? msg.id.trim() : '';
      const { text, tools } = extractClaudeAssistantContent(msg.content);

      if (messageId) {
        // 同一 `message.id` 下的连续流式条目聚合为单条轮次；ID 变化时先刷新上一组
        if (activeAssistant && activeAssistant.messageId !== messageId) {
          flushActiveAssistant();
        }
        if (!activeAssistant) {
          activeAssistant = {
            messageId,
            timestamp: normTs || pendingToolTs,
            texts: [],
            tools: [],
          };
        } else if (!activeAssistant.timestamp && normTs) {
          activeAssistant.timestamp = normTs;
        }
        if (text) {
          activeAssistant.texts.push(text);
        }
        if (tools.length > 0) {
          activeAssistant.tools.push(...tools);
        }
      } else {
        // 缺少 `message.id` 的旧式/合成条目：先刷新已有分组，再按文本+挂起工具规则处理
        flushActiveAssistant();
        if (tools.length > 0) {
          pendingTools.push(...tools);
          if (!pendingToolTs && normTs) pendingToolTs = normTs;
        }
        if (text) {
          turns.push({
            role: 'assistant',
            timestamp: normTs || pendingToolTs,
            text,
            tools: pendingTools,
          });
          pendingTools = [];
          pendingToolTs = '';
        }
      }
    }
  }

  flushActiveAssistant();
  flushPendingTools();

  if (turns.length === 0) {
    return null;
  }

  return createSessionRecord({
    id: sessionId,
    agent: 'claude',
    title: explicitTitle,
    machine,
    project: cwd,
    createdAt,
    updatedAt,
    turns,
    model,
    sourcePath: filePath,
  });
}

/** Claude Code 会话适配器实例 */
export const claudeAdapter = {
  name: 'claude',
  displayName: 'Claude Code',
  defaultPaths: ['~/.claude/projects'],

  collectSessions(
    agentConfig: Partial<AgentConfigEntry> | undefined,
    context: Partial<AdapterCollectContext> = {},
  ): AdapterSessionRecord[] {
    const machine = context.machine ?? '';
    const warnings = context.warnings ?? [];
    const { sourceCache, fullRescan = false, onSkippedUnchanged } = context;

    const roots = resolveAgentPaths(agentConfig, claudeAdapter.defaultPaths);
    const byId = new Map<string, AdapterSessionRecord>();

    for (const root of roots) {
      const files = walkFiles(root, (_full, name) => name.toLowerCase().endsWith('.jsonl'));
      for (const filePath of files) {
        try {
          const fingerprint = buildFileFingerprint([filePath]);
          if (!fullRescan && sourceCache) {
            const cached = sourceCache.get(filePath);
            if (cached && cached.fingerprint === fingerprint) {
              onSkippedUnchanged?.();
              continue;
            }
          }

          const session = parseClaudeFile(filePath, { machine, warnings });
          if (!session) continue;

          sourceCache?.set(filePath, {
            agent: 'claude',
            sessionId: session.id,
            fingerprint,
            updatedAt: session.updatedAt,
          });

          const prev = byId.get(session.id);
          if (!prev || compareSessionFreshness(session, prev) > 0) {
            byId.set(session.id, session);
          }
        } catch (err) {
          warnings.push(`claude:${filePath}: ${formatErrorMessage(err)}`);
        }
      }
    }

    return [...byId.values()];
  },
} satisfies AgentAdapter;
