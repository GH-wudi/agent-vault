import fs from 'node:fs';
import path from 'node:path';
import {
  createSessionRecord,
  extractTextBlocks,
  normalizeTimestamp,
  parseJsonlLines,
  resolveAgentPaths,
  walkFiles,
} from './base.mjs';

const CODEX_SYNTHETIC_BLOCKS = [
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
];

function stripCodexSyntheticWrappers(rawText) {
  let cwdHint = '';
  const cwdMatch = rawText.match(/<environment_context>[\s\S]*?<cwd>([^<\r\n]+)<\/cwd>[\s\S]*?<\/environment_context>/i);
  if (cwdMatch) {
    cwdHint = cwdMatch[1].trim();
  }
  let cleaned = rawText;
  for (const re of CODEX_SYNTHETIC_BLOCKS) {
    cleaned = cleaned.replace(re, '');
  }
  return { text: cleaned.trim(), cwdHint };
}

function parseCodexFile(filePath, { machine, warnings }) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const items = parseJsonlLines(raw, filePath, warnings);
  if (items.length === 0) return null;

  let sessionId = path.basename(filePath, '.jsonl');
  let cwd = '';
  let model = '';
  let createdAt = '';
  let updatedAt = '';

  const responseTurns = [];
  const fallbackTurns = [];
  let pendingTools = [];

  for (const item of items) {
    const ts = item.timestamp || item.payload?.timestamp;
    if (ts) {
      const norm = normalizeTimestamp(ts);
      if (norm) {
        if (!createdAt) createdAt = norm;
        updatedAt = norm;
      }
    }

    if (item.type === 'session_meta' && item.payload) {
      const p = item.payload;
      if (p.session_id || p.id) {
        sessionId = String(p.session_id || p.id);
      }
      if (p.cwd) cwd = p.cwd;
      if (p.timestamp) {
        const norm = normalizeTimestamp(p.timestamp);
        if (norm) createdAt = norm;
      }
      continue;
    }

    if (item.type === 'turn_context' && item.payload) {
      if (!cwd && item.payload.cwd) cwd = item.payload.cwd;
      if (!model && item.payload.model) model = item.payload.model;
      continue;
    }

    if (item.type === 'response_item' && item.payload) {
      const p = item.payload;
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        if (p.name) pendingTools.push(String(p.name));
        continue;
      }

      if (p.type === 'message') {
        const role = p.role;
        if (role !== 'user' && role !== 'assistant') {
          // Skip developer / system messages
          continue;
        }
        const allowed = role === 'user' ? ['input_text', 'text'] : ['output_text', 'text'];
        const rawText = extractTextBlocks(p.content, allowed).trim();
        if (rawText) {
          if (role === 'user') {
            const { text, cwdHint } = stripCodexSyntheticWrappers(rawText);
            if (!cwd && cwdHint) cwd = cwdHint;
            if (text) {
              pendingTools = [];
              responseTurns.push({ role: 'user', timestamp: ts, text, tools: [] });
            }
          } else {
            responseTurns.push({
              role: 'assistant',
              timestamp: ts,
              text: rawText,
              tools: pendingTools,
            });
            pendingTools = [];
          }
        }
      }
      continue;
    }

    if (item.type === 'event_msg' && item.payload) {
      const p = item.payload;
      if (p.type === 'user_message') {
        const text = String(p.message ?? p.text ?? '').trim();
        if (text) {
          fallbackTurns.push({ role: 'user', timestamp: ts, text, tools: [] });
        }
      } else if (p.type === 'agent_message') {
        const text = String(p.message ?? p.text ?? '').trim();
        if (text) {
          fallbackTurns.push({ role: 'assistant', timestamp: ts, text, tools: [] });
        }
      }
    }
  }

  // Only use event_msg turns if no response_item user/assistant messages were recorded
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

export const codexAdapter = {
  name: 'codex',
  description: 'OpenAI Codex CLI local JSONL rollout sessions',
  defaultPaths: ['~/.codex/sessions'],

  collectSessions(agentConfig, { machine, warnings = [] } = {}) {
    const roots = resolveAgentPaths(agentConfig, codexAdapter.defaultPaths);
    const byId = new Map();

    for (const root of roots) {
      const files = walkFiles(root, (full, name) => name.toLowerCase().endsWith('.jsonl'));
      for (const filePath of files) {
        try {
          const session = parseCodexFile(filePath, { machine, warnings });
          if (!session) continue;
          const prev = byId.get(session.id);
          if (!prev || session.turns.length >= prev.turns.length) {
            byId.set(session.id, session);
          }
        } catch (err) {
          warnings.push(`codex:${filePath}: ${err.message}`);
        }
      }
    }

    return [...byId.values()];
  },
};
