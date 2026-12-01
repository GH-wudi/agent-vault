/**
 * SessionDock — OpenAI Codex CLI 会话适配器 (Codex Rollout JSONL Adapter)
 *
 * 递归扫描 `~/.codex/sessions` 下的 `.jsonl` rollout 日志：
 * - 优先解析 `response_item` 中的 `user` / `assistant` 消息与工具调用，跳过 `developer` / `system` 提示；
 * - 仅当文件缺失 `response_item` 对话记录时回退使用 `event_msg` (`user_message` / `agent_message`)。
 *
 * v0.2.0 关键改进：
 * 1. 引入 `flushPendingTools()`，在下一条用户输入前与文件末尾（EOF）保留纯工具调用轮次；
 * 2. 扩展 `CODEX_SYNTHETIC_BLOCKS`，额外剥离 `<AGENTS.md>...</AGENTS.md>` 与
 *    `<collaboration_mode>...</collaboration_mode>` 合成包装块；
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

/** Codex CLI 注入到首条/后续用户消息中的合成系统包装块，需在抽取前剥离 */
const CODEX_SYNTHETIC_BLOCKS: readonly RegExp[] = [
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<AGENTS\.md>[\s\S]*?<\/AGENTS\.md>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
];

function stripCodexSyntheticWrappers(rawText: string): { text: string; cwdHint: string } {
  let cwdHint = '';
  const cwdMatch = rawText.match(
    /<environment_context>[\s\S]*?<cwd>([^<\r\n]+)<\/cwd>[\s\S]*?<\/environment_context>/i,
  );
  if (cwdMatch) {
    cwdHint = cwdMatch[1]!.trim();
  }
  let cleaned = rawText;
  for (const re of CODEX_SYNTHETIC_BLOCKS) {
    cleaned = cleaned.replace(re, '');
  }
  return { text: cleaned.trim(), cwdHint };
}

function parseCodexFile(
  filePath: string,
  { machine, warnings }: { machine: string; warnings: string[] },
): AdapterSessionRecord | null {
  const raw = fs.readFileSync(filePath, 'utf8');
  const items = parseJsonlLines(raw, filePath, warnings);
  if (items.length === 0) return null;

  let sessionId = path.basename(filePath, '.jsonl');
  let cwd = '';
  let model = '';
  let createdAt = '';
  let updatedAt = '';

  const responseTurns: SessionTurnInput[] = [];
  const fallbackTurns: SessionTurnInput[] = [];
  let pendingTools: string[] = [];
  let pendingToolTs = '';

  const flushPendingTools = (): void => {
    if (pendingTools.length > 0) {
      responseTurns.push({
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
    const payload =
      item.payload && typeof item.payload === 'object'
        ? (item.payload as Record<string, unknown>)
        : undefined;
    const rawTs = item.timestamp ?? payload?.timestamp;
    const normTs = rawTs !== undefined ? normalizeTimestamp(rawTs) : '';
    if (normTs) {
      if (!createdAt) createdAt = normTs;
      updatedAt = normTs;
    }

    if (item.type === 'session_meta' && payload) {
      if (payload.session_id || payload.id) {
        sessionId = String(payload.session_id ?? payload.id);
      }
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
        cwd = payload.cwd;
      }
      if (payload.timestamp !== undefined) {
        const norm = normalizeTimestamp(payload.timestamp);
        if (norm) createdAt = norm;
      }
      continue;
    }

    if (item.type === 'turn_context' && payload) {
      if (!cwd && typeof payload.cwd === 'string' && payload.cwd.trim()) {
        cwd = payload.cwd;
      }
      if (!model && typeof payload.model === 'string' && payload.model.trim()) {
        model = payload.model.trim();
      }
      continue;
    }

    if (item.type === 'response_item' && payload) {
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        if (typeof payload.name === 'string' && payload.name.trim()) {
          pendingTools.push(payload.name.trim());
          if (!pendingToolTs && normTs) {
            pendingToolTs = normTs;
          }
        }
        continue;
      }

      if (payload.type === 'message') {
        const role = payload.role;
        if (role !== 'user' && role !== 'assistant') {
          // 跳过 developer / system 消息
          continue;
        }
        const allowed = role === 'user' ? ['input_text', 'text'] : ['output_text', 'text'];
        const rawText = extractTextBlocks(payload.content, allowed).trim();
        if (rawText) {
          if (role === 'user') {
            const { text, cwdHint } = stripCodexSyntheticWrappers(rawText);
            if (!cwd && cwdHint) cwd = cwdHint;
            if (text) {
              // 新的真实用户输入到来前先落盘之前未配对文本的工具调用
              flushPendingTools();
              responseTurns.push({ role: 'user', timestamp: normTs, text, tools: [] });
            }
          } else {
            responseTurns.push({
              role: 'assistant',
              timestamp: normTs || pendingToolTs,
              text: rawText,
              tools: pendingTools,
            });
            pendingTools = [];
            pendingToolTs = '';
          }
        }
      }
      continue;
    }

    if (item.type === 'event_msg' && payload) {
      if (payload.type === 'user_message') {
        const text = String(payload.message ?? payload.text ?? '').trim();
        if (text) {
          fallbackTurns.push({ role: 'user', timestamp: normTs, text, tools: [] });
        }
      } else if (payload.type === 'agent_message') {
        const text = String(payload.message ?? payload.text ?? '').trim();
        if (text) {
          fallbackTurns.push({ role: 'assistant', timestamp: normTs, text, tools: [] });
        }
      }
    }
  }

  // 若已有 response_item 对话记录，或完全没有 fallbackTurns，则在 EOF 刷新末尾悬挂工具调用
  if (responseTurns.length > 0 || fallbackTurns.length === 0) {
    flushPendingTools();
  }

  // 仅当未采集到任何 response_item 轮次时才回退到 event_msg，避免重复记录
  const turns = responseTurns.length > 0 ? responseTurns : fallbackTurns;
  if (turns.length === 0) {
    return null;
  }

  return createSessionRecord({
    id: sessionId,
    agent: 'codex',
    title: '',
    machine,
    project: cwd,
    createdAt,
    updatedAt,
    turns,
    model,
    sourcePath: filePath,
  });
}

/** Codex CLI 会话适配器实例 */
export const codexAdapter = {
  name: 'codex',
  displayName: 'Codex CLI',
  defaultPaths: ['~/.codex/sessions'],

  collectSessions(
    agentConfig: Partial<AgentConfigEntry> | undefined,
    context: Partial<AdapterCollectContext> = {},
  ): AdapterSessionRecord[] {
    const machine = context.machine ?? '';
    const warnings = context.warnings ?? [];
    const { sourceCache, fullRescan = false, onSkippedUnchanged } = context;

    const roots = resolveAgentPaths(agentConfig, codexAdapter.defaultPaths);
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

          const session = parseCodexFile(filePath, { machine, warnings });
          if (!session) continue;

          sourceCache?.set(filePath, {
            agent: 'codex',
            sessionId: session.id,
            fingerprint,
            updatedAt: session.updatedAt,
          });

          const prev = byId.get(session.id);
          if (!prev || compareSessionFreshness(session, prev) > 0) {
            byId.set(session.id, session);
          }
        } catch (err) {
          warnings.push(`codex:${filePath}: ${formatErrorMessage(err)}`);
        }
      }
    }

    return [...byId.values()];
  },
} satisfies AgentAdapter;
