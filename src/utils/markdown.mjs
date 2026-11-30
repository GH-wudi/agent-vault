import crypto from 'node:crypto';
import { redactSecrets } from './redact.mjs';

/**
 * Convert an arbitrary session ID into a filesystem-safe identifier restricted
 * to `[A-Za-z0-9._-]`.
 */
export function sanitizeId(id) {
  const raw = String(id ?? '').trim();
  if (!raw) return 'session';
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  return cleaned || 'session';
}

function yamlQuote(value) {
  return JSON.stringify(String(value ?? ''));
}

function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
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

function escapeTableCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');
}

function makeCodeFence(text, lang = 'markdown') {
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

function unwrapOuterFence(text) {
  const lines = text.split('\n');
  if (lines.length < 2) return text;
  const openMatch = lines[0].match(/^(`{3,}|~{3,})[A-Za-z0-9_-]*\s*$/);
  if (!openMatch) return text;
  const fenceToken = openMatch[1];
  const fenceChar = fenceToken[0];
  const fenceLen = fenceToken.length;
  const lastLine = lines[lines.length - 1];
  const closeMatch = lastLine.match(/^(`{3,}|~{3,})\s*$/);
  if (
    closeMatch &&
    closeMatch[1][0] === fenceChar &&
    closeMatch[1].length >= fenceLen
  ) {
    return lines.slice(1, -1).join('\n');
  }
  return text;
}

function computeSourceHash(payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Serialize a normalized session object into a Markdown vault document with
 * YAML frontmatter, metadata table, optional artifacts, and conversation turns.
 */
export function sessionToMarkdown(session, { redact = true } = {}) {
  const maybeRedact = (val) => {
    const s = String(val ?? '');
    return redact ? redactSecrets(s) : s;
  };

  const id = String(session.id ?? '');
  const agent = String(session.agent ?? '');
  const rawTitle = maybeRedact(session.title || id || 'Untitled Session');
  const title = rawTitle.replace(/\r?\n+/g, ' ').trim() || 'Untitled Session';
  const machine = String(session.machine ?? '');
  const project = maybeRedact(session.project ?? '').replace(/\r?\n+/g, ' ').trim();
  const createdAt = String(session.createdAt ?? session.created_at ?? '');
  const updatedAt = String(session.updatedAt ?? session.updated_at ?? createdAt);

  const turns = Array.isArray(session.turns)
    ? session.turns.map((turn) => ({
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        timestamp: String(turn.timestamp ?? ''),
        text: maybeRedact(turn.text ?? '').replace(/\r\n/g, '\n').trim(),
        tools: Array.isArray(turn.tools)
          ? [...new Set(turn.tools.map((t) => String(t).trim()).filter(Boolean))]
          : [],
      }))
    : [];

  const artifacts = Array.isArray(session.artifacts)
    ? session.artifacts
        .filter((art) => art && art.name)
        .map((art) => ({
          name: maybeRedact(art.name).replace(/\r?\n+/g, ' ').trim(),
          content: maybeRedact(art.content ?? '')
            .replace(/\r\n/g, '\n')
            .replace(/\n+$/, ''),
        }))
    : [];

  const sourceHash =
    session.sourceHash ||
    session.source_hash ||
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

  const lines = [
    '---',
    `id: ${yamlQuote(id)}`,
    `agent: ${yamlQuote(agent)}`,
    `title: ${yamlQuote(title)}`,
    `machine: ${yamlQuote(machine)}`,
    `project: ${yamlQuote(project)}`,
    `created_at: ${yamlQuote(createdAt)}`,
    `updated_at: ${yamlQuote(updatedAt)}`,
    `turn_count: ${turns.length}`,
    `source_hash: ${yamlQuote(sourceHash)}`,
    '---',
    '',
    `# ${title}`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Agent | ${escapeTableCell(agent)} |`,
    `| Machine | ${escapeTableCell(machine)} |`,
    `| Project | ${escapeTableCell(project || '-')} |`,
    `| Created | ${escapeTableCell(createdAt || '-')} |`,
    `| Updated | ${escapeTableCell(updatedAt || '-')} |`,
    `| Turns | ${turns.length} |`,
  ];

  if (artifacts.length > 0) {
    lines.push('', '## Artifacts');
    for (const art of artifacts) {
      const fence = makeCodeFence(art.content, 'markdown');
      lines.push('', `### ${art.name}`, '', fence.open, art.content, fence.close);
    }
  }

  lines.push('', '## Conversation');
  for (const turn of turns) {
    const label = turn.role === 'assistant' ? 'Assistant' : 'User';
    const tsPart = turn.timestamp ? ` (${turn.timestamp})` : '';
    lines.push('', `### ${label}${tsPart}`, '');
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

function nextFenceState(currentFence, line) {
  if (!currentFence) {
    const open = line.match(/^\s*(`{3,}|~{3,})/);
    if (open) {
      return { char: open[1][0], len: open[1].length };
    }
    return null;
  }
  const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (
    close &&
    close[1][0] === currentFence.char &&
    close[1].length >= currentFence.len
  ) {
    return null;
  }
  return currentFence;
}

function finalizeTurn(turn) {
  const bodyLines = [...turn.lines];
  while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') {
    bodyLines.pop();
  }

  let tools = [];
  if (bodyLines.length > 0) {
    const toolMatch = bodyLines[0].match(/^_Tools:\s*(.+?)_\s*$/);
    if (toolMatch) {
      tools = toolMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      bodyLines.shift();
      while (bodyLines.length > 0 && bodyLines[0].trim() === '') {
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

function finalizeArtifact(artifact) {
  const bodyLines = [...artifact.lines];
  while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') {
    bodyLines.pop();
  }
  const content = unwrapOuterFence(bodyLines.join('\n'));
  return {
    name: artifact.name,
    content,
  };
}

/**
 * Parse a vault Markdown session document back into structured metadata,
 * turns, and artifacts while respecting fenced code blocks.
 */
export function parseSessionMarkdown(markdownText) {
  const raw = String(markdownText ?? '');
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const meta = {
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
      const match = lines[i].match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (match) {
        const [, key, val] = match;
        meta[key] = parseYamlScalar(val);
      }
    }
  }

  const turns = [];
  const artifacts = [];

  let section = null; // 'artifacts' | 'conversation' | null
  let currentTurn = null;
  let currentArtifact = null;
  let fence = null;

  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];

    if (!fence) {
      if (/^##\s+Artifacts\s*$/.test(line)) {
        if (currentTurn) {
          turns.push(finalizeTurn(currentTurn));
          currentTurn = null;
        }
        if (currentArtifact) {
          artifacts.push(finalizeArtifact(currentArtifact));
          currentArtifact = null;
        }
        section = 'artifacts';
        continue;
      }

      if (/^##\s+Conversation\s*$/.test(line)) {
        if (currentArtifact) {
          artifacts.push(finalizeArtifact(currentArtifact));
          currentArtifact = null;
        }
        if (currentTurn) {
          turns.push(finalizeTurn(currentTurn));
          currentTurn = null;
        }
        section = 'conversation';
        continue;
      }

      if (section === 'artifacts') {
        const artHeading = line.match(/^###\s+(.+?)\s*$/);
        if (artHeading) {
          if (currentArtifact) {
            artifacts.push(finalizeArtifact(currentArtifact));
          }
          currentArtifact = { name: artHeading[1], lines: [] };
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
            role: turnHeading[1].toLowerCase(),
            timestamp: (turnHeading[2] || '').trim(),
            lines: [],
          };
          continue;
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

  if (currentArtifact) {
    artifacts.push(finalizeArtifact(currentArtifact));
  }
  if (currentTurn) {
    turns.push(finalizeTurn(currentTurn));
  }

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

function formatSingleTurn(turn, index) {
  const roleLabel = turn.role === 'assistant' ? 'Assistant' : 'User';
  const ts = turn.timestamp ? ` (${turn.timestamp})` : '';
  const tools =
    Array.isArray(turn.tools) && turn.tools.length > 0
      ? `_Tools: ${turn.tools.join(', ')}_\n\n`
      : '';
  return `### [${index + 1}] ${roleLabel}${ts}\n\n${tools}${turn.text || ''}`.trimEnd();
}

function truncateText(text, limit) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  if (limit <= 3) return clean.slice(0, limit);
  return `${clean.slice(0, limit - 3)}...`;
}

/**
 * Build a context-bounded continuation prompt ("Resume Pack") from a parsed or
 * raw session so another machine or agent can resume seamlessly.
 */
export function buildResumePack(parsedSession, { maxChars = 24000 } = {}) {
  const meta = parsedSession?.meta || {
    id: parsedSession?.id || '',
    agent: parsedSession?.agent || '',
    title: parsedSession?.title || '',
    machine: parsedSession?.machine || '',
    project: parsedSession?.project || '',
    created_at: parsedSession?.createdAt || parsedSession?.created_at || '',
    updated_at: parsedSession?.updatedAt || parsedSession?.updated_at || '',
    turn_count: parsedSession?.turns?.length || 0,
  };
  const turns = Array.isArray(parsedSession?.turns) ? parsedSession.turns : [];
  const artifacts = Array.isArray(parsedSession?.artifacts)
    ? parsedSession.artifacts
    : [];

  const headerLines = [
    `# Session Resume Pack: ${meta.title || meta.id || 'Untitled Session'}`,
    '',
    `- **Session ID**: ${meta.id || 'unknown'}`,
    `- **Source Agent**: ${meta.agent || 'unknown'}`,
    `- **Machine**: ${meta.machine || 'unknown'}`,
    `- **Project**: ${meta.project || '-'}`,
    `- **Created**: ${meta.created_at || '-'}`,
    `- **Updated**: ${meta.updated_at || '-'}`,
    `- **Total Turns**: ${turns.length || meta.turn_count || 0}`,
  ];

  const firstUserIdx = turns.findIndex((t) => t.role === 'user' && t.text);
  const goalBlock =
    firstUserIdx >= 0
      ? `\n## Initial Goal\n\n${truncateText(turns[firstUserIdx].text, 1200)}`
      : '';

  let artifactsBlock = '';
  if (artifacts.length > 0) {
    const artLines = ['', '## Key Artifacts', ''];
    for (const art of artifacts.slice(0, 10)) {
      artLines.push(`- **${art.name}**: ${truncateText(art.content, 240)}`);
    }
    artifactsBlock = artLines.join('\n');
  }

  const footer = [
    '',
    '## Continuation Request',
    '',
    'Please continue helping on this task from the current state shown above. Summarize your understanding briefly only if needed, verify workspace files if relevant, and proceed with the next step.',
  ].join('\n');

  const header = `${headerLines.join('\n')}${goalBlock}${artifactsBlock}\n\n## Conversation Context\n\n`;
  const budgetForTurns = Math.max(0, maxChars - header.length - footer.length);

  // Try fitting all turns verbatim first
  const allFormatted = turns.map((t, idx) => formatSingleTurn(t, idx));
  const fullBody = allFormatted.join('\n\n');
  if (fullBody.length <= budgetForTurns) {
    const combined = `${header}${fullBody}${footer}`;
    return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
  }

  // Fit as many recent turns verbatim as possible, plus a condensed summary of omitted turns
  const keptIndices = [];
  let usedChars = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const block = allFormatted[i];
    const extra = keptIndices.length > 0 ? block.length + 2 : block.length;
    if (usedChars + extra <= budgetForTurns * 0.78 || keptIndices.length === 0) {
      if (usedChars + extra <= budgetForTurns) {
        keptIndices.unshift(i);
        usedChars += extra;
      } else {
        // Even the final turn exceeds budget: keep a tail-truncated version
        if (keptIndices.length === 0 && budgetForTurns > 80) {
          keptIndices.unshift(i);
          usedChars = budgetForTurns;
        }
        break;
      }
    } else {
      break;
    }
  }

  const firstKept = keptIndices.length > 0 ? keptIndices[0] : turns.length;
  const omittedTurns = turns.slice(0, firstKept);

  let omittedBlock = '';
  if (omittedTurns.length > 0) {
    const summaryBudget = Math.max(0, budgetForTurns - usedChars - 80);
    if (summaryBudget > 60) {
      const summaryLines = [
        `_[Omitted ${omittedTurns.length} earlier turns; condensed timeline:]_`,
        '',
      ];
      let sumLen = summaryLines.join('\n').length;
      for (let i = 0; i < omittedTurns.length; i += 1) {
        const t = omittedTurns[i];
        const role = t.role === 'assistant' ? 'Assistant' : 'User';
        const line = `- Turn ${i + 1} (${role}): ${truncateText(t.text, 140)}`;
        if (sumLen + line.length + 1 > summaryBudget) {
          summaryLines.push(`- ... (${omittedTurns.length - i} more turns omitted)`);
          break;
        }
        summaryLines.push(line);
        sumLen += line.length + 1;
      }
      omittedBlock = `${summaryLines.join('\n')}\n\n`;
    } else {
      omittedBlock = `_[${omittedTurns.length} earlier turns omitted due to size limit]_\n\n`;
    }
  }

  const remainingForRecent = Math.max(0, budgetForTurns - omittedBlock.length);
  let recentBody = keptIndices.map((idx) => allFormatted[idx]).join('\n\n');
  if (recentBody.length > remainingForRecent) {
    recentBody =
      remainingForRecent > 24
        ? `${recentBody.slice(0, remainingForRecent - 15)}\n...[truncated]`
        : recentBody.slice(0, remainingForRecent);
  }

  const result = `${header}${omittedBlock}${recentBody}${footer}`;
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}
