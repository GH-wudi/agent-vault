import os from 'node:os';
import { loadConfig } from '../config.mjs';
import { antigravityAdapter } from './antigravity.mjs';
import { claudeAdapter } from './claude.mjs';
import { codexAdapter } from './codex.mjs';
import { dshAdapter } from './dsh.mjs';

export const ADAPTERS = {
  antigravity: antigravityAdapter,
  dsh: dshAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
};

/**
 * Register a custom agent adapter at runtime.
 */
export function registerAdapter(adapter) {
  if (!adapter || typeof adapter.name !== 'string' || !adapter.name.trim()) {
    throw new TypeError('Adapter must provide a non-empty string `name`');
  }
  if (typeof adapter.collectSessions !== 'function') {
    throw new TypeError(`Adapter "${adapter.name}" must implement collectSessions()`);
  }
  ADAPTERS[adapter.name] = adapter;
  return adapter;
}

/**
 * Return all registered adapter descriptors.
 */
export function listAdapters() {
  return Object.values(ADAPTERS);
}

function toTimeMs(ts) {
  if (!ts) return 0;
  const ms = new Date(ts).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Collect normalized sessions across enabled adapters, gracefully isolating
 * adapter and file errors, sorting newest-first, and applying `since` / `limit`.
 */
export function collectAllSessions(config, { agents, since, limit } = {}) {
  const cfg = config || loadConfig();
  const machine = cfg.machine || os.hostname();
  const warnings = [];
  const sessions = [];

  const targetNames =
    Array.isArray(agents) && agents.length > 0 ? agents : Object.keys(ADAPTERS);

  for (const name of targetNames) {
    const adapter = ADAPTERS[name];
    if (!adapter) {
      warnings.push(`Unknown agent adapter: ${name}`);
      continue;
    }

    const agentConfig = cfg.agents?.[name];
    if (agentConfig && agentConfig.enabled === false) {
      continue;
    }

    try {
      const collected = adapter.collectSessions(agentConfig || {}, {
        machine,
        warnings,
      });
      if (Array.isArray(collected)) {
        for (const s of collected) {
          if (!s) continue;
          if (!s.machine) s.machine = machine;
          sessions.push(s);
        }
      }
    } catch (err) {
      warnings.push(`${name}: adapter failed (${err.message})`);
    }
  }

  let filtered = sessions;
  if (since !== undefined && since !== null && since !== '') {
    const sinceMs = typeof since === 'number' ? since : new Date(since).getTime();
    if (!Number.isNaN(sinceMs)) {
      filtered = filtered.filter((s) => {
        const ts = toTimeMs(s.updatedAt || s.createdAt);
        return ts >= sinceMs;
      });
    } else {
      warnings.push(`Invalid "since" filter ignored: ${since}`);
    }
  }

  filtered.sort((a, b) => {
    const diff = toTimeMs(b.updatedAt || b.createdAt) - toTimeMs(a.updatedAt || a.createdAt);
    if (diff !== 0) return diff;
    return String(a.id).localeCompare(String(b.id));
  });

  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    filtered = filtered.slice(0, Math.floor(limit));
  }

  return { sessions: filtered, warnings };
}
