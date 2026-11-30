import fs from 'node:fs';
import path from 'node:path';
import {
  buildResumePack,
  parseSessionMarkdown,
  sanitizeId,
  sessionToMarkdown,
} from '../utils/markdown.mjs';

const DEFAULT_READ_MAX_CHARS = 24000;

function toForwardSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function parseEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(value.trim())) {
      return num;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Number.NaN;
}

function formatDatePrefix(value) {
  const ms = parseEpochMs(value);
  const date = Number.isFinite(ms) ? new Date(ms) : new Date();
  return date.toISOString().slice(0, 10);
}

function collapseWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function escapeTableCell(text) {
  return collapseWhitespace(text)
    .replace(/\|/g, '\\|')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function extractPreview(parsed) {
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const preferred =
    turns.find((t) => t.role === 'user' && collapseWhitespace(t.text)) ||
    turns.find((t) => collapseWhitespace(t.text));
  if (!preferred) {
    return '';
  }
  const clean = collapseWhitespace(preferred.text);
  return clean.length > 200 ? `${clean.slice(0, 197)}...` : clean;
}

function stripFrontmatter(raw) {
  const normalized = normalizeLf(raw);
  if (!normalized.startsWith('---\n')) {
    return normalized;
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  if (endIdx === -1) {
    return normalized;
  }
  return normalized.slice(endIdx + 5);
}

function scanExistingSessionFiles(vaultDir) {
  const byKey = new Map();
  const usedRelPaths = new Set();
  const sessionsRoot = path.join(vaultDir, 'sessions');

  if (!fs.existsSync(sessionsRoot)) {
    return { byKey, usedRelPaths };
  }

  const agentDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  for (const dirEntry of agentDirs) {
    if (!dirEntry.isDirectory()) continue;
    const agentDirName = dirEntry.name;
    const agentPath = path.join(sessionsRoot, agentDirName);
    const files = fs.readdirSync(agentPath, { withFileTypes: true });

    for (const fileEntry of files) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.md')) continue;
      const filePath = path.join(agentPath, fileEntry.name);
      const relPath = toForwardSlash(path.posix.join('sessions', agentDirName, fileEntry.name));
      usedRelPaths.add(relPath);

      let raw = '';
      let parsed = null;
      try {
        raw = fs.readFileSync(filePath, 'utf8');
        parsed = parseSessionMarkdown(raw);
      } catch {
        continue;
      }

      const meta = parsed?.meta || {};
      const id = meta.id ? String(meta.id) : '';
      const agent = meta.agent ? String(meta.agent) : agentDirName;
      if (!id) continue;

      const record = { filePath, relPath, meta, raw, parsed };
      const exactKey = `${agent}::${id}`;
      const safeKey = `${sanitizeId(agent)}::${sanitizeId(id)}`;
      if (!byKey.has(exactKey)) {
        byKey.set(exactKey, record);
      }
      if (!byKey.has(safeKey)) {
        byKey.set(safeKey, record);
      }
    }
  }

  return { byKey, usedRelPaths };
}

function allocateUniqueRelPath(baseRelPath, usedRelPaths) {
  if (!usedRelPaths.has(baseRelPath)) {
    return baseRelPath;
  }
  const ext = path.posix.extname(baseRelPath);
  const stem = baseRelPath.slice(0, baseRelPath.length - ext.length);
  let counter = 2;
  let candidate = `${stem}_${counter}${ext}`;
  while (usedRelPaths.has(candidate)) {
    counter += 1;
    candidate = `${stem}_${counter}${ext}`;
  }
  return candidate;
}

/**
 * Compute canonical vault-relative path for a session markdown file.
 */
export function getSessionRelPath(session) {
  const agent = sanitizeId(session?.agent || 'unknown');
  const id = sanitizeId(session?.id || 'session');
  const dateSource =
    session?.createdAt ?? session?.created_at ?? session?.updatedAt ?? session?.updated_at;
  const datePrefix = formatDatePrefix(dateSource);
  return `sessions/${agent}/${datePrefix}_${id}.md`;
}

/**
 * Write or update normalized sessions inside `<vaultDir>/sessions/<agent>/`.
 */
export function writeSessionsToVault(vaultDir, sessions, { redact = true } = {}) {
  const resolvedVault = path.resolve(vaultDir);
  fs.mkdirSync(path.join(resolvedVault, 'sessions'), { recursive: true });

  const list = Array.isArray(sessions) ? sessions : [];
  const { byKey, usedRelPaths } = scanExistingSessionFiles(resolvedVault);

  let written = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  const files = [];

  for (const session of list) {
    if (!session || !session.id || !session.agent) {
      skipped += 1;
      continue;
    }

    const agentStr = String(session.agent);
    const idStr = String(session.id);
    const exactKey = `${agentStr}::${idStr}`;
    const safeKey = `${sanitizeId(agentStr)}::${sanitizeId(idStr)}`;
    const existing = byKey.get(exactKey) || byKey.get(safeKey) || null;

    const incomingMs = parseEpochMs(session.updatedAt ?? session.updated_at);
    const existingMs = existing ? parseEpochMs(existing.meta?.updated_at) : Number.NaN;

    if (
      existing &&
      Number.isFinite(incomingMs) &&
      Number.isFinite(existingMs) &&
      incomingMs < existingMs
    ) {
      skipped += 1;
      continue;
    }

    const markdown = sessionToMarkdown(session, { redact });
    const parsedNew = parseSessionMarkdown(markdown);
    const newHash = parsedNew?.meta?.source_hash ? String(parsedNew.meta.source_hash) : '';

    if (existing) {
      if (normalizeLf(markdown) === normalizeLf(existing.raw)) {
        unchanged += 1;
        continue;
      }
      if (
        newHash &&
        existing.meta?.source_hash &&
        String(existing.meta.source_hash) === newHash &&
        (!Number.isFinite(incomingMs) || !Number.isFinite(existingMs) || incomingMs <= existingMs)
      ) {
        unchanged += 1;
        continue;
      }

      fs.mkdirSync(path.dirname(existing.filePath), { recursive: true });
      fs.writeFileSync(existing.filePath, markdown, 'utf8');
      existing.raw = markdown;
      existing.parsed = parsedNew;
      existing.meta = parsedNew.meta;
      updated += 1;
      files.push(existing.relPath);
      continue;
    }

    const baseRelPath = getSessionRelPath(session);
    const relPath = allocateUniqueRelPath(baseRelPath, usedRelPaths);
    const filePath = path.join(resolvedVault, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, markdown, 'utf8');

    usedRelPaths.add(relPath);
    const record = {
      filePath,
      relPath,
      meta: parsedNew?.meta || {},
      raw: markdown,
      parsed: parsedNew,
    };
    byKey.set(exactKey, record);
    byKey.set(safeKey, record);
    written += 1;
    files.push(relPath);
  }

  return {
    written,
    updated,
    unchanged,
    skipped,
    total: list.length,
    files,
  };
}

function buildVaultReadme(entries, agents) {
  const lines = [
    '# Agent Vault',
    '',
    `Total sessions: **${entries.length}**`,
    '',
  ];

  const agentNames = Object.keys(agents).sort();
  if (agentNames.length > 0) {
    lines.push('## Agents', '');
    lines.push('| Agent | Sessions |');
    lines.push('| --- | ---: |');
    for (const agent of agentNames) {
      lines.push(`| ${escapeTableCell(agent)} | ${agents[agent]} |`);
    }
    lines.push('');
  }

  lines.push('## Sessions', '');
  if (entries.length === 0) {
    lines.push('_No sessions exported yet._', '');
    return `${lines.join('\n')}\n`;
  }

  lines.push('| Updated | Agent | Title | Project | Machine | Turns |');
  lines.push('| --- | --- | --- | --- | --- | ---: |');

  for (const entry of entries) {
    const updated = entry.updated_at ? String(entry.updated_at).slice(0, 10) : '';
    const title = escapeTableCell(entry.title || entry.id || '(Untitled)');
    const encodedRelPath = entry.relPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const link = `[${title}](${encodedRelPath})`;
    const project = escapeTableCell(entry.project || '');
    const machine = escapeTableCell(entry.machine || '');
    const turns = Number.isFinite(Number(entry.turn_count)) ? Number(entry.turn_count) : 0;
    lines.push(
      `| ${escapeTableCell(updated)} | ${escapeTableCell(entry.agent)} | ${link} | ${project} | ${machine} | ${turns} |`,
    );
  }

  lines.push('');
  return `${lines.join('\n')}\n`;
}

/**
 * Scan all `sessions/<agent>/*.md` files, rebuild `index.json` and root `README.md`.
 */
export function rebuildIndex(vaultDir) {
  const resolvedVault = path.resolve(vaultDir);
  fs.mkdirSync(resolvedVault, { recursive: true });

  const sessionsRoot = path.join(resolvedVault, 'sessions');
  const entries = [];
  const agents = {};

  if (fs.existsSync(sessionsRoot)) {
    const agentDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
    for (const dirEntry of agentDirs) {
      if (!dirEntry.isDirectory()) continue;
      const agentDirName = dirEntry.name;
      const agentPath = path.join(sessionsRoot, agentDirName);
      const files = fs.readdirSync(agentPath, { withFileTypes: true });

      for (const fileEntry of files) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.md')) continue;
        const filePath = path.join(agentPath, fileEntry.name);
        const relPath = toForwardSlash(path.posix.join('sessions', agentDirName, fileEntry.name));

        let raw = '';
        let parsed = null;
        try {
          raw = fs.readFileSync(filePath, 'utf8');
          parsed = parseSessionMarkdown(raw);
        } catch {
          continue;
        }

        const meta = parsed?.meta || {};
        const agent = String(meta.agent || agentDirName);
        const id = String(meta.id || path.basename(fileEntry.name, '.md'));
        const createdAt = String(meta.created_at || '');
        const updatedAt = String(meta.updated_at || createdAt || '');
        const turnCount = Number.isFinite(Number(meta.turn_count))
          ? Number(meta.turn_count)
          : Array.isArray(parsed?.turns)
            ? parsed.turns.length
            : 0;

        entries.push({
          id,
          agent,
          title: String(meta.title || id || '(Untitled)'),
          machine: String(meta.machine || ''),
          project: String(meta.project || ''),
          created_at: createdAt,
          updated_at: updatedAt,
          turn_count: turnCount,
          relPath,
          preview: extractPreview(parsed),
        });

        agents[agent] = (agents[agent] || 0) + 1;
      }
    }
  }

  entries.sort((a, b) => {
    const msA = parseEpochMs(a.updated_at);
    const msB = parseEpochMs(b.updated_at);
    const fallA = Number.isFinite(msA) ? msA : parseEpochMs(a.created_at);
    const fallB = Number.isFinite(msB) ? msB : parseEpochMs(b.created_at);
    const valA = Number.isFinite(fallA) ? fallA : 0;
    const valB = Number.isFinite(fallB) ? fallB : 0;
    if (valB !== valA) {
      return valB - valA;
    }
    return a.relPath.localeCompare(b.relPath);
  });

  const indexPath = path.join(resolvedVault, 'index.json');
  const readmePath = path.join(resolvedVault, 'README.md');

  fs.writeFileSync(indexPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  fs.writeFileSync(readmePath, buildVaultReadme(entries, agents), 'utf8');

  return {
    count: entries.length,
    agents,
    indexPath,
    readmePath,
    entries,
  };
}

/**
 * Load `index.json` from the vault, automatically rebuilding it if missing or corrupt.
 */
export function loadIndex(vaultDir) {
  const resolvedVault = path.resolve(vaultDir);
  const indexPath = path.join(resolvedVault, 'index.json');

  if (fs.existsSync(indexPath)) {
    try {
      const raw = fs.readFileSync(indexPath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed;
        }
        if (parsed && Array.isArray(parsed.entries)) {
          return parsed.entries;
        }
      }
    } catch {
      // Rebuild below if index.json is unreadable or malformed.
    }
  }

  if (!fs.existsSync(resolvedVault) && !fs.existsSync(path.join(resolvedVault, 'sessions'))) {
    return [];
  }

  return rebuildIndex(resolvedVault).entries;
}

function filterEntries(entries, { agent, machine, project } = {}) {
  const agentNeedle = agent ? String(agent).trim().toLowerCase() : '';
  const machineNeedle = machine ? String(machine).trim().toLowerCase() : '';
  const projectNeedle = project ? String(project).trim().toLowerCase() : '';

  return entries.filter((entry) => {
    if (agentNeedle && String(entry.agent || '').toLowerCase() !== agentNeedle) {
      return false;
    }
    if (machineNeedle && !String(entry.machine || '').toLowerCase().includes(machineNeedle)) {
      return false;
    }
    if (projectNeedle && !String(entry.project || '').toLowerCase().includes(projectNeedle)) {
      return false;
    }
    return true;
  });
}

/**
 * List indexed sessions with optional filters and limit.
 */
export function listSessions(vaultDir, { agent, machine, project, limit = 30 } = {}) {
  const entries = loadIndex(vaultDir);
  const filtered = filterEntries(entries, { agent, machine, project });
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    return filtered.slice(0, limit);
  }
  return filtered;
}

function extractSnippet(text, queryLower, tokens) {
  const cleanBody = stripFrontmatter(text);
  const lowerBody = cleanBody.toLowerCase();

  let matchIdx = queryLower ? lowerBody.indexOf(queryLower) : -1;
  if (matchIdx === -1) {
    for (const tok of tokens) {
      const idx = lowerBody.indexOf(tok);
      if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
        matchIdx = idx;
      }
    }
  }

  if (matchIdx === -1) {
    return '';
  }

  const start = Math.max(0, matchIdx - 60);
  const end = Math.min(cleanBody.length, matchIdx + 120);
  let slice = collapseWhitespace(cleanBody.slice(start, end));
  if (start > 0) slice = `...${slice}`;
  if (end < cleanBody.length) slice = `${slice}...`;
  return slice;
}

/**
 * Search sessions across metadata and full markdown bodies.
 */
export function searchSessions(vaultDir, { query, agent, machine, project, limit = 20 } = {}) {
  const resolvedVault = path.resolve(vaultDir);
  const candidates = filterEntries(loadIndex(resolvedVault), { agent, machine, project });
  const rawQuery = String(query || '').trim();

  if (!rawQuery) {
    const sliced =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? candidates.slice(0, limit)
        : candidates;
    return sliced.map((entry) => ({
      ...entry,
      score: 1,
      snippet: entry.preview || '',
    }));
  }

  const queryLower = rawQuery.toLowerCase();
  const tokens = queryLower.split(/\s+/).filter(Boolean);
  const scored = [];

  for (const entry of candidates) {
    const titleLower = String(entry.title || '').toLowerCase();
    const projectLower = String(entry.project || '').toLowerCase();
    const idLower = String(entry.id || '').toLowerCase();
    const metaBlob = `${titleLower}\n${projectLower}\n${idLower}\n${String(entry.agent || '').toLowerCase()}\n${String(entry.machine || '').toLowerCase()}`;

    const filePath = path.join(resolvedVault, ...String(entry.relPath || '').split('/'));
    let rawBody = '';
    try {
      if (fs.existsSync(filePath)) {
        rawBody = fs.readFileSync(filePath, 'utf8');
      }
    } catch {
      rawBody = '';
    }
    const bodyText = stripFrontmatter(rawBody);
    const bodyLower = bodyText.toLowerCase();

    let score = 0;
    if (titleLower.includes(queryLower)) score += 20;
    if (projectLower.includes(queryLower)) score += 12;
    if (bodyLower.includes(queryLower)) score += 10;

    let matchedTokens = 0;
    for (const tok of tokens) {
      let tokenHit = false;
      if (titleLower.includes(tok)) {
        score += 8;
        tokenHit = true;
      }
      if (metaBlob.includes(tok)) {
        score += 4;
        tokenHit = true;
      }
      if (bodyLower.includes(tok)) {
        score += 2;
        tokenHit = true;
      }
      if (tokenHit) {
        matchedTokens += 1;
      }
    }

    if (score === 0) {
      continue;
    }
    if (tokens.length > 1 && matchedTokens === tokens.length) {
      score += 30;
    }

    const snippet = extractSnippet(rawBody, queryLower, tokens) || entry.preview || '';
    scored.push({
      ...entry,
      score,
      snippet,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const msA = parseEpochMs(a.updated_at || a.created_at);
    const msB = parseEpochMs(b.updated_at || b.created_at);
    return (Number.isFinite(msB) ? msB : 0) - (Number.isFinite(msA) ? msA : 0);
  });

  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    return scored.slice(0, limit);
  }
  return scored;
}

function buildCompactContent(parsed, maxChars) {
  const meta = parsed?.meta || {};
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const artifacts = Array.isArray(parsed?.artifacts) ? parsed.artifacts : [];

  const headerLines = [
    `# ${meta.title || meta.id || 'Session'}`,
    '',
    `- **ID**: \`${meta.id || ''}\``,
    `- **Agent**: ${meta.agent || ''} | **Machine**: ${meta.machine || ''} | **Project**: ${meta.project || ''}`,
    `- **Updated**: ${meta.updated_at || meta.created_at || ''} | **Turns**: ${meta.turn_count ?? turns.length}`,
  ];

  if (artifacts.length > 0) {
    headerLines.push(`- **Artifacts**: ${artifacts.map((a) => a.name).join(', ')}`);
  }

  headerLines.push('', '## Compact Transcript', '');
  const header = headerLines.join('\n');
  const budget = Math.max(400, Number.isFinite(maxChars) ? maxChars : DEFAULT_READ_MAX_CHARS);
  let remaining = budget - header.length;

  const turnBlocks = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const label = turn.role === 'assistant' ? 'Assistant' : 'User';
    const ts = turn.timestamp ? ` (${turn.timestamp})` : '';
    const toolsLine =
      Array.isArray(turn.tools) && turn.tools.length > 0
        ? `\n_Tools: ${turn.tools.join(', ')}_`
        : '';
    const rawText = String(turn.text || '').trim();
    const cappedText = rawText.length > 800 ? `${rawText.slice(0, 797)}...` : rawText;
    const block = `### ${label}${ts}\n${cappedText}${toolsLine}\n`;

    if (block.length + 1 <= remaining) {
      turnBlocks.push(block);
      remaining -= block.length + 1;
    } else if (remaining > 120) {
      const clipped = `${block.slice(0, remaining - 24).trimEnd()}\n... [truncated]\n`;
      turnBlocks.push(clipped);
      remaining = 0;
      break;
    } else {
      turnBlocks.push(`_... (${turns.length - i} more turns omitted)_`);
      break;
    }
  }

  return `${header}${turnBlocks.join('\n')}`.trimEnd() + '\n';
}

/**
 * Read a session by exact ID or unique prefix in `resume_pack`, `compact`, or `full` mode.
 */
export function readSession(
  vaultDir,
  idOrPrefix,
  { mode = 'resume_pack', maxChars = DEFAULT_READ_MAX_CHARS } = {},
) {
  const needle = String(idOrPrefix || '').trim();
  if (!needle) {
    throw new Error('Session ID or prefix is required.');
  }

  const resolvedVault = path.resolve(vaultDir);
  const entries = loadIndex(resolvedVault);
  const safeNeedle = sanitizeId(needle);

  let match =
    entries.find(
      (e) =>
        e.id === needle ||
        sanitizeId(e.id) === safeNeedle ||
        e.relPath === needle ||
        path.posix.basename(e.relPath, '.md') === needle,
    ) || null;

  if (!match) {
    let prefixMatches = entries.filter(
      (e) => String(e.id || '').startsWith(needle) || sanitizeId(e.id).startsWith(safeNeedle),
    );
    if (prefixMatches.length === 0) {
      const lowerNeedle = needle.toLowerCase();
      prefixMatches = entries.filter((e) => String(e.id || '').toLowerCase().startsWith(lowerNeedle));
    }

    if (prefixMatches.length === 0) {
      throw new Error(`Session not found for "${needle}" in vault "${resolvedVault}".`);
    }
    if (prefixMatches.length > 1) {
      const sample = prefixMatches
        .slice(0, 5)
        .map((m) => `${m.id} (${m.agent})`)
        .join(', ');
      throw new Error(
        `Ambiguous session prefix "${needle}" matched ${prefixMatches.length} sessions: ${sample}`,
      );
    }
    match = prefixMatches[0];
  }

  const filePath = path.join(resolvedVault, ...String(match.relPath || '').split('/'));
  if (!fs.existsSync(filePath)) {
    throw new Error(`Indexed session file is missing on disk: "${filePath}".`);
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = parseSessionMarkdown(raw);
  const effectiveMaxChars =
    typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0
      ? maxChars
      : DEFAULT_READ_MAX_CHARS;

  let content;
  if (mode === 'full') {
    content = raw;
  } else if (mode === 'resume_pack') {
    content = buildResumePack(parsed, { maxChars: effectiveMaxChars });
  } else if (mode === 'compact') {
    content = buildCompactContent(parsed, effectiveMaxChars);
  } else {
    throw new Error(
      `Unsupported readSession mode "${mode}". Expected "resume_pack", "compact", or "full".`,
    );
  }

  return {
    meta: parsed.meta,
    content,
    mode,
    relPath: match.relPath,
    filePath,
    parsed,
  };
}
