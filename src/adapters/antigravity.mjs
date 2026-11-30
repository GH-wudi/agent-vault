import fs from 'node:fs';
import path from 'node:path';
import {
  createSessionRecord,
  extractTextBlocks,
  parseJsonlLines,
  resolveAgentPaths,
} from './base.mjs';

const EXCLUDED_TOP_ENTRIES = new Set(['.system_generated', '.user_uploaded', 'scratch']);

function cleanAntigravityUserText(rawContent) {
  const text =
    typeof rawContent === 'string'
      ? rawContent
      : extractTextBlocks(rawContent, ['text', 'input_text']);

  if (!text) return '';

  const reqMatch = text.match(/<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/);
  if (reqMatch) {
    return reqMatch[1].trim();
  }

  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function extractProjectHint(rawContent) {
  if (typeof rawContent !== 'string') return '';
  const wsMatch = rawContent.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/);
  if (wsMatch) {
    return wsMatch[1].trim();
  }
  const cwdMatch = rawContent.match(/Command Working Directory:\s*([^\r\n]+)/);
  if (cwdMatch) {
    return cwdMatch[1].trim();
  }
  return '';
}

function readTopLevelArtifacts(sessionDir, warnings) {
  const artifacts = [];
  let entries;
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch (err) {
    warnings.push(`antigravity:${sessionDir}: failed to list artifacts (${err.message})`);
    return artifacts;
  }

  for (const entry of entries) {
    if (EXCLUDED_TOP_ENTRIES.has(entry.name)) continue;
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    const artPath = path.join(sessionDir, entry.name);
    try {
      const content = fs.readFileSync(artPath, 'utf8');
      artifacts.push({ name: entry.name, content });
    } catch (err) {
      warnings.push(`antigravity:${artPath}: failed to read artifact (${err.message})`);
    }
  }

  artifacts.sort((a, b) => a.name.localeCompare(b.name));
  return artifacts;
}

function parseAntigravitySessionDir(sessionDir, sessionId, { machine, warnings }) {
  const transcriptPath = path.join(
    sessionDir,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!fs.existsSync(transcriptPath)) {
    return null;
  }

  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const items = parseJsonlLines(raw, transcriptPath, warnings);

  const turns = [];
  let pendingTools = [];
  let project = '';
  let model = '';
  let createdAt = '';
  let updatedAt = '';

  for (const item of items) {
    const source = item.source || item.role || '';
    const type = item.type || '';
    const key = `${source}|${type}`;

    if (item.created_at) {
      if (!createdAt) createdAt = item.created_at;
      updatedAt = item.created_at;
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
        pendingTools = [];
        turns.push({
          role: 'user',
          timestamp: item.created_at,
          text: userText,
          tools: [],
        });
      }
      continue;
    }

    if (key === 'MODEL|PLANNER_RESPONSE') {
      if (!model && item.model) {
        model = item.model;
      }
      if (Array.isArray(item.tool_calls)) {
        for (const tc of item.tool_calls) {
          if (tc && tc.name) {
            pendingTools.push(tc.name);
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
          timestamp: item.created_at,
          text: assistantText,
          tools: pendingTools,
        });
        pendingTools = [];
      }
    }
  }

  const artifacts = readTopLevelArtifacts(sessionDir, warnings);
  if (turns.length === 0 && artifacts.length === 0) {
    return null;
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

export const antigravityAdapter = {
  name: 'antigravity',
  description: 'Antigravity local brain transcripts and top-level markdown artifacts',
  defaultPaths: ['~/.gemini/antigravity/brain', '~/.gemini/antigravity-ide/brain'],

  collectSessions(agentConfig, { machine, warnings = [] } = {}) {
    const roots = resolveAgentPaths(agentConfig, antigravityAdapter.defaultPaths);
    const byId = new Map();

    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      let entries;
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch (err) {
        warnings.push(`antigravity:${root}: failed to read directory (${err.message})`);
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const sessionDir = path.join(root, entry.name);
        try {
          const session = parseAntigravitySessionDir(sessionDir, entry.name, {
            machine,
            warnings,
          });
          if (!session) continue;
          const prev = byId.get(session.id);
          if (!prev || session.turns.length >= prev.turns.length) {
            byId.set(session.id, session);
          }
        } catch (err) {
          warnings.push(`antigravity:${sessionDir}: ${err.message}`);
        }
      }
    }

    return [...byId.values()];
  },
};
