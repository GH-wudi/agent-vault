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

function extractClaudeAssistantContent(content) {
  if (typeof content === 'string') {
    return { text: content.trim(), tools: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', tools: [] };
  }
  const texts = [];
  const tools = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text.trim());
    } else if (block.type === 'tool_use' && block.name) {
      tools.push(String(block.name));
    }
  }
  return { text: texts.join('\n\n').trim(), tools };
}

function parseClaudeFile(filePath, { machine, warnings }) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const items = parseJsonlLines(raw, filePath, warnings);
  if (items.length === 0) return null;

  // Skip dedicated subagent sidechain files so they never clobber the main sessionId
  const inSubagentsDir = path.basename(path.dirname(filePath)).toLowerCase() === 'subagents';
  const allSidechain =
    items.some((x) => x.isSidechain === true) &&
    items.every((x) => x.isSidechain === true || (x.type !== 'user' && x.type !== 'assistant'));
  if (inSubagentsDir && allSidechain) {
    return null;
  }

  let sessionId = path.basename(filePath, '.jsonl');
  let cwd = '';
  let model = '';
  let createdAt = '';
  let updatedAt = '';

  const turns = [];
  let pendingTools = [];
  let pendingToolTs = '';

  const flushPendingTools = () => {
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
    if (!cwd && item.cwd) cwd = item.cwd;
    if (item.timestamp) {
      const norm = normalizeTimestamp(item.timestamp);
      if (norm) {
        if (!createdAt) createdAt = norm;
        updatedAt = norm;
      }
    }

    if (item.type === 'user') {
      const content = item.message?.content;
      let userText = '';
      if (typeof content === 'string') {
        userText = content.trim();
      } else if (Array.isArray(content)) {
        // Pure tool_result user records contain no human prompt text -> skip
        const hasText = content.some(
          (b) =>
            (typeof b === 'string' && b.trim()) ||
            (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && b.text.trim()),
        );
        if (hasText) {
          userText = extractTextBlocks(content, ['text']).trim();
        }
      }

      if (userText) {
        flushPendingTools();
        turns.push({
          role: 'user',
          timestamp: item.timestamp,
          text: userText,
          tools: [],
        });
      }
      continue;
    }

    if (item.type === 'assistant') {
      const msg = item.message || {};
      if (!model && msg.model) model = msg.model;
      const { text, tools } = extractClaudeAssistantContent(msg.content);
      if (tools.length > 0) {
        pendingTools.push(...tools);
        if (!pendingToolTs && item.timestamp) pendingToolTs = item.timestamp;
      }
      if (text) {
        turns.push({
          role: 'assistant',
          timestamp: item.timestamp || pendingToolTs,
          text,
          tools: pendingTools,
        });
        pendingTools = [];
        pendingToolTs = '';
      }
    }
  }

  flushPendingTools();

  if (turns.length === 0) {
    return null;
  }

  return createSessionRecord({
    id: sessionId,
    agent: 'claude',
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

export const claudeAdapter = {
  name: 'claude',
  description: 'Claude Code local JSONL project sessions',
  defaultPaths: ['~/.claude/projects'],

  collectSessions(agentConfig, { machine, warnings = [] } = {}) {
    const roots = resolveAgentPaths(agentConfig, claudeAdapter.defaultPaths);
    const byId = new Map();

    for (const root of roots) {
      const files = walkFiles(root, (full, name) => name.toLowerCase().endsWith('.jsonl'));
      for (const filePath of files) {
        try {
          const session = parseClaudeFile(filePath, { machine, warnings });
          if (!session) continue;
          const prev = byId.get(session.id);
          if (!prev || session.turns.length >= prev.turns.length) {
            byId.set(session.id, session);
          }
        } catch (err) {
          warnings.push(`claude:${filePath}: ${err.message}`);
        }
      }
    }

    return [...byId.values()];
  },
};
