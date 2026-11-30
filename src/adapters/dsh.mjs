import fs from 'node:fs';
import path from 'node:path';
import { decompressZstdMultiFrameText } from '../utils/zstd.mjs';
import {
  createSessionRecord,
  extractTextBlocks,
  normalizeProjectPath,
  normalizeTimestamp,
  parseJsonlLines,
  resolveAgentPaths,
} from './base.mjs';

/**
 * Decode a DSH workspace directory slug (e.g. `--D-Code-study--` -> `D:/Code/study`).
 */
export function decodeWorkspaceSlug(slug) {
  if (!slug || typeof slug !== 'string') return '';
  const stripped = slug.replace(/^-+|-+$/g, '');
  if (!stripped) return '';
  const parts = stripped.split('-').filter(Boolean);
  if (parts.length === 0) return '';
  if (/^[A-Za-z]$/.test(parts[0])) {
    return parts.length === 1
      ? `${parts[0]}:/`
      : `${parts[0]}:/${parts.slice(1).join('/')}`;
  }
  return `/${parts.join('/')}`;
}

function readCachedDshTitle(dshDir, sessionId, dirName) {
  const candidates = new Set(
    [sessionId, dirName, sessionId?.replace(/^session-/, '')].filter(Boolean),
  );
  for (const id of candidates) {
    const cachePath = path.join(
      dshDir,
      'storages',
      'session_projcache',
      'sessions',
      `${id}.json`,
    );
    if (!fs.existsSync(cachePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const rawTitle = parsed?.record?.rows?.title;
      if (typeof rawTitle === 'string' && rawTitle.trim()) return rawTitle.trim();
      if (rawTitle && typeof rawTitle.val === 'string' && rawTitle.val.trim()) {
        return rawTitle.val.trim();
      }
      if (rawTitle && typeof rawTitle.title === 'string' && rawTitle.title.trim()) {
        return rawTitle.title.trim();
      }
    } catch {
      // Ignore corrupt cache file and try next candidate
    }
  }
  return '';
}

function shouldSkipDshEvent(type) {
  if (!type) return true;
  if (type.endsWith('/chunk') || type.endsWith('-chunks')) return true;
  if (type === 'tool/result') return true;
  if (type.startsWith('request/') || type.startsWith('agent/inbox/')) return true;
  return false;
}

function extractDshAssistantContent(message) {
  const content = message?.content;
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
    if (block.type === 'reasoning') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text.trim());
    } else if (block.type === 'tool-call') {
      const toolName = block.name || block.toolName;
      if (toolName) tools.push(String(toolName));
    }
  }
  return { text: texts.join('\n\n').trim(), tools };
}

function parseDshSessionDir({ dshDir, workspaceSlug, dirName, sessionDir, machine, warnings }) {
  const v4Path = path.join(sessionDir, 'session.v4.jsonl.zstd');
  const v1Path = path.join(sessionDir, 'session.jsonl.zstd');
  const zstdPath = fs.existsSync(v4Path) ? v4Path : fs.existsSync(v1Path) ? v1Path : null;
  if (!zstdPath) return null;

  const compressed = fs.readFileSync(zstdPath);
  const decompressedText = decompressZstdMultiFrameText(compressed);
  const events = parseJsonlLines(decompressedText, zstdPath, warnings);

  let sessionId = dirName;
  let createdAt = '';
  let updatedAt = '';
  let cwd = '';
  let title = '';
  let model = '';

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

  for (const ev of events) {
    const type = ev.type;
    if (shouldSkipDshEvent(type)) continue;

    const evTs = ev.time ?? ev.timestamp;
    if (evTs !== undefined && evTs !== null) {
      const norm = normalizeTimestamp(evTs);
      if (norm) {
        if (!createdAt) createdAt = norm;
        updatedAt = norm;
      }
    }

    if (type === 'session') {
      if (ev.id) sessionId = String(ev.id);
      if (ev.createdAt !== undefined) {
        const norm = normalizeTimestamp(ev.createdAt);
        if (norm) createdAt = norm;
      }
      if (ev.cwd) cwd = ev.cwd;
      continue;
    }

    if (type === 'session/title') {
      const t = ev.data?.title;
      const cand = typeof t === 'string' ? t : t?.val;
      if (cand && String(cand).trim()) {
        title = String(cand).trim();
      }
      continue;
    }

    if (type === 'user/message') {
      flushPendingTools();
      const userText = extractTextBlocks(ev.data?.content, ['text']).trim();
      if (userText) {
        turns.push({
          role: 'user',
          timestamp: evTs,
          text: userText,
          tools: [],
        });
      }
      continue;
    }

    if (type === 'assistant/message') {
      const msg = ev.data?.message || ev.data;
      if (!model && ev.data?.model) model = ev.data.model;
      const { text, tools } = extractDshAssistantContent(msg);
      if (tools.length > 0) {
        pendingTools.push(...tools);
        if (!pendingToolTs && evTs !== undefined) pendingToolTs = evTs;
      }
      if (text) {
        turns.push({
          role: 'assistant',
          timestamp: evTs ?? pendingToolTs,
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

  if (!title) {
    title = readCachedDshTitle(dshDir, sessionId, dirName);
  }

  const project = normalizeProjectPath(cwd) || decodeWorkspaceSlug(workspaceSlug);

  return createSessionRecord({
    id: sessionId,
    agent: 'dsh',
    title,
    machine,
    project,
    createdAt,
    updatedAt,
    turns,
    model,
    sourcePath: zstdPath,
  });
}

export const dshAdapter = {
  name: 'dsh',
  description: 'DSH local compressed session streams (.jsonl.zstd)',
  defaultPaths: ['~/.dsh'],

  collectSessions(agentConfig, { machine, warnings = [] } = {}) {
    const roots = resolveAgentPaths(agentConfig, dshAdapter.defaultPaths);
    const byId = new Map();

    for (const root of roots) {
      if (!fs.existsSync(root)) continue;

      // Support either ~/.dsh or ~/.dsh/sessions explicitly configured
      const isSessionsDir = path.basename(root).toLowerCase() === 'sessions';
      const dshDir = isSessionsDir ? path.dirname(root) : root;
      const sessionsRoot = isSessionsDir ? root : path.join(root, 'sessions');
      if (!fs.existsSync(sessionsRoot)) continue;

      let workspaceDirs;
      try {
        workspaceDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      } catch (err) {
        warnings.push(`dsh:${sessionsRoot}: failed to read sessions (${err.message})`);
        continue;
      }

      for (const wsEntry of workspaceDirs) {
        if (!wsEntry.isDirectory()) continue;
        const wsPath = path.join(sessionsRoot, wsEntry.name);
        let sessionDirs;
        try {
          sessionDirs = fs.readdirSync(wsPath, { withFileTypes: true });
        } catch (err) {
          warnings.push(`dsh:${wsPath}: failed to read workspace (${err.message})`);
          continue;
        }

        for (const sEntry of sessionDirs) {
          if (!sEntry.isDirectory()) continue;
          const sessionDir = path.join(wsPath, sEntry.name);
          try {
            const session = parseDshSessionDir({
              dshDir,
              workspaceSlug: wsEntry.name,
              dirName: sEntry.name,
              sessionDir,
              machine,
              warnings,
            });
            if (!session) continue;
            const prev = byId.get(session.id);
            if (!prev || session.turns.length >= prev.turns.length) {
              byId.set(session.id, session);
            }
          } catch (err) {
            warnings.push(`dsh:${sessionDir}: ${err.message}`);
          }
        }
      }
    }

    return [...byId.values()];
  },
};
