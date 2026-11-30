import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config.mjs';

/**
 * Normalize a numeric epoch (ms or sec) or ISO timestamp string into ISO-8601.
 */
export function normalizeTimestamp(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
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
 * Normalize a workspace/project path cleanly with forward slashes.
 */
export function normalizeProjectPath(p) {
  if (!p || typeof p !== 'string') return '';
  let out = p.trim().replace(/\\/g, '/');
  if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

/**
 * Extract readable text from string or structured content blocks.
 */
export function extractTextBlocks(content, allowedTypes = ['text', 'input_text', 'output_text']) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const allowed = new Set(allowedTypes);
  const parts = [];
  for (const item of content) {
    if (!item) continue;
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    if (typeof item === 'object' && (!item.type || allowed.has(item.type))) {
      if (typeof item.text === 'string' && item.text.length > 0) {
        parts.push(item.text);
      } else if (typeof item.content === 'string' && item.content.length > 0) {
        parts.push(item.content);
      }
    }
  }
  return parts.join('\n\n').trim();
}

/**
 * Recursively walk a directory and collect file paths matching `predicate`.
 */
export function walkFiles(rootDir, predicate, out = []) {
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  let entries;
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
 * Resolve configured agent root paths, expanding leading `~` and deduping.
 */
export function resolveAgentPaths(agentConfig, fallbackPaths = []) {
  const raw =
    Array.isArray(agentConfig?.paths) && agentConfig.paths.length > 0
      ? agentConfig.paths
      : fallbackPaths;
  const seen = new Set();
  const resolved = [];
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
 * Derive a concise single-line session title from the first user turn or fallback.
 */
export function deriveTitle(explicitTitle, turns, fallback = 'Untitled Session') {
  const cleanExplicit = String(explicitTitle ?? '').replace(/\s+/g, ' ').trim();
  if (cleanExplicit) {
    return cleanExplicit.length > 120 ? `${cleanExplicit.slice(0, 117)}...` : cleanExplicit;
  }
  const firstUser = (turns || []).find((t) => t.role === 'user' && t.text && t.text.trim());
  if (firstUser) {
    const firstLine = firstUser.text.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
    if (firstLine) {
      return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
    }
  }
  return fallback;
}

/**
 * Build a canonical normalized session record ready for markdown serialization.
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
  sourcePath = '',
}) {
  const normalizedTurns = (turns || [])
    .map((t) => ({
      role: t.role === 'assistant' ? 'assistant' : 'user',
      timestamp: normalizeTimestamp(t.timestamp),
      text: String(t.text ?? '').trim(),
      tools: Array.isArray(t.tools)
        ? [...new Set(t.tools.map((x) => String(x).trim()).filter(Boolean))]
        : [],
    }))
    .filter((t) => t.text.length > 0 || t.tools.length > 0);

  const firstTs = normalizedTurns.find((t) => t.timestamp)?.timestamp || '';
  const lastTs =
    [...normalizedTurns].reverse().find((t) => t.timestamp)?.timestamp || firstTs;

  const created = normalizeTimestamp(createdAt) || firstTs;
  const updated = normalizeTimestamp(updatedAt) || lastTs || created;

  return {
    id: String(id),
    agent: String(agent),
    title: deriveTitle(title, normalizedTurns, String(id)),
    machine: String(machine || os.hostname()),
    project: normalizeProjectPath(project),
    createdAt: created,
    updatedAt: updated,
    turns: normalizedTurns,
    artifacts: (artifacts || []).filter((a) => a && a.name),
    ...(model ? { model } : {}),
    ...(sourcePath ? { sourcePath } : {}),
  };
}

/**
 * Parse a JSONL string safely, yielding parsed objects and recording line-level
 * warnings for corrupt lines without aborting the entire file.
 */
export function parseJsonlLines(text, sourceLabel, warnings = []) {
  const items = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed));
    } catch (err) {
      warnings.push(`${sourceLabel}:${i + 1}: malformed JSONL line (${err.message})`);
    }
  }
  return items;
}
