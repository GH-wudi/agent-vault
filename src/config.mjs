import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.agent-vault', 'config.json');

/**
 * Expand a leading `~`, `~/`, or `~\` to the current user's home directory
 * and normalize the path separators for the current platform.
 */
export function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) {
    return p;
  }
  if (p === '~') {
    return path.normalize(os.homedir());
  }
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.normalize(path.join(os.homedir(), p.slice(2)));
  }
  return path.normalize(p);
}

/**
 * Build the default agent-vault configuration object.
 */
export function defaultConfig() {
  return {
    vaultDir: path.join(os.homedir(), 'AgentVault'),
    machine: os.hostname(),
    redactSecrets: true,
    agents: {
      antigravity: {
        enabled: true,
        paths: ['~/.gemini/antigravity/brain', '~/.gemini/antigravity-ide/brain'],
      },
      dsh: {
        enabled: true,
        paths: ['~/.dsh'],
      },
      claude: {
        enabled: true,
        paths: ['~/.claude/projects'],
      },
      codex: {
        enabled: true,
        paths: ['~/.codex/sessions'],
      },
    },
  };
}

function mergeAgentMaps(...maps) {
  const merged = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object') continue;
    for (const [key, val] of Object.entries(map)) {
      if (!val || typeof val !== 'object') continue;
      const prev = merged[key] || {};
      merged[key] = {
        ...prev,
        ...val,
        ...(Array.isArray(val.paths)
          ? { paths: [...val.paths] }
          : Array.isArray(prev.paths)
            ? { paths: [...prev.paths] }
            : {}),
      };
    }
  }
  return merged;
}

/**
 * Load config from disk (if present) and deep-merge with defaults, environment
 * variables, and caller-provided overrides.
 */
export function loadConfig(overrides = {}) {
  const base = defaultConfig();
  const rawConfigPath =
    overrides.configPath || process.env.AGENT_VAULT_CONFIG || DEFAULT_CONFIG_PATH;
  const configPath = expandHome(rawConfigPath);

  let fileConfig = {};
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw.length > 0) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fileConfig = parsed;
        } else {
          throw new Error('Config root must be a JSON object');
        }
      } catch (err) {
        throw new Error(`Failed to parse config file at ${configPath}: ${err.message}`);
      }
    }
  }

  const merged = {
    ...base,
    ...fileConfig,
    agents: mergeAgentMaps(base.agents, fileConfig.agents, overrides.agents),
  };

  if (process.env.AGENT_VAULT_DIR) {
    merged.vaultDir = process.env.AGENT_VAULT_DIR;
  }
  if (overrides.vaultDir !== undefined) {
    merged.vaultDir = overrides.vaultDir;
  }
  if (overrides.machine !== undefined) {
    merged.machine = overrides.machine;
  }
  if (overrides.redactSecrets !== undefined) {
    merged.redactSecrets = Boolean(overrides.redactSecrets);
  }

  merged.vaultDir = path.resolve(expandHome(merged.vaultDir || base.vaultDir));
  return merged;
}

/**
 * Persist config JSON cleanly to disk, creating parent directories if needed.
 */
export function saveConfig(config, configPath = DEFAULT_CONFIG_PATH) {
  const resolvedPath = expandHome(configPath || DEFAULT_CONFIG_PATH);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return resolvedPath;
}

/**
 * Resolve the effective vault directory given optional overrides/env/config.
 */
export function resolveVaultDir(overrides = {}) {
  if (overrides && overrides.vaultDir) {
    return path.resolve(expandHome(overrides.vaultDir));
  }
  return loadConfig(overrides).vaultDir;
}
