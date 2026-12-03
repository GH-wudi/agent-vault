/**
 * SessionDock 配置加载、合并、持久化与运行环境校验模块
 *
 * 优先级（从高到低）：
 * 1. 调用方显式传入的 `overrides`
 * 2. 环境变量（`SESSION_DOCK_DIR` / `SESSION_DOCK_CONFIG`，向后兼容旧版 `AGENT_VAULT_DIR` / `AGENT_VAULT_CONFIG`）
 * 3. 磁盘配置文件（优先 `~/.session-dock/config.json`，若不存在且存在旧版 `~/.agent-vault/config.json` 则自动回退）
 * 4. 内置默认配置 `defaultConfig()`（默认仓库目录 `~/SessionDock`，若不存在且存在旧版 `~/AgentVault` 则自动回退）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentConfigEntry,
  ConfigOverrides,
  McpConfig,
  RelayConfig,
  SessionDockConfig,
  SyncConfig,
  WatchConfig,
} from './types.ts';
import { atomicWriteFileSync } from './utils/fs.ts';

/** 默认全局配置文件路径（SessionDock） */
export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.session-dock', 'config.json');

/** 旧版兼容全局配置文件路径（历史 `.agent-vault` 目录，仅用于无痛回退迁移） */
export const LEGACY_CONFIG_PATH = path.join(os.homedir(), '.agent-vault', 'config.json');

/** 默认 Vault 目录路径（SessionDock） */
export const DEFAULT_VAULT_DIR = path.join(os.homedir(), 'SessionDock');

/** 旧版兼容 Vault 目录路径（历史 `AgentVault` 目录，仅用于无痛回退迁移） */
export const LEGACY_VAULT_DIR = path.join(os.homedir(), 'AgentVault');

/**
 * 校验当前 Node.js 主版本号是否满足最低要求（v0.2 要求 Node.js >= 26 LTS）。
 * 用于 CLI / MCP 入口启动时给出清晰可操作的升级提示，避免后续因原生 SQLite / Argon2 / TS 擦除缺失报晦涩错误。
 */
export function assertSupportedNodeVersion(minMajor = 26): void {
  const versionStr = process.versions?.node ?? '0.0.0';
  const major = Number.parseInt(versionStr.split('.')[0] ?? '0', 10);
  if (!Number.isFinite(major) || major < minMajor) {
    throw new Error(
      `SessionDock v0.2 requires Node.js >= ${minMajor} (current: v${versionStr}). ` +
        `Please upgrade to Node.js ${minMajor} LTS or later.`,
    );
  }
}

/**
 * 将路径开头的 `~`、`~/` 或 `~\` 展开为当前用户主目录，并按当前平台规范化路径分隔符。
 */
export function expandHome(p: string): string {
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
 * 构建默认 SessionDock 配置对象（每次调用返回全新深拷贝副本，避免外部修改污染默认值）。
 */
export function defaultConfig(): SessionDockConfig {
  return {
    vaultDir: path.join(os.homedir(), 'SessionDock'),
    machine: os.hostname(),
    redactSecrets: true,
    agents: {
      antigravity: {
        enabled: true,
        paths: ['~/.gemini/antigravity/brain', '~/.gemini/antigravity-ide/brain'],
        includeSubagents: false,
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
    sync: {
      backend: 'git',
      timeoutMs: 60_000,
      autoRetryPush: true,
    },
    watch: {
      debounceMs: 60_000,
      maxWaitMs: 300_000,
      push: true,
    },
    mcp: {
      lazyPullTtlSeconds: 180,
    },
    relay: {
      passphraseEnv: 'SESSION_DOCK_RELAY_KEY',
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeAgentMaps(
  ...maps: Array<Record<string, Partial<AgentConfigEntry>> | undefined>
): Record<string, AgentConfigEntry> {
  const merged: Record<string, AgentConfigEntry> = {};
  for (const map of maps) {
    if (!isPlainRecord(map)) continue;
    for (const [key, val] of Object.entries(map)) {
      if (!isPlainRecord(val)) continue;
      const prev = merged[key];
      const enabled =
        typeof val.enabled === 'boolean'
          ? val.enabled
          : prev
            ? prev.enabled
            : true;
      const paths = Array.isArray(val.paths)
        ? val.paths.map((item) => String(item))
        : prev
          ? [...prev.paths]
          : [];
      const includeSubagents =
        typeof val.includeSubagents === 'boolean'
          ? val.includeSubagents
          : prev?.includeSubagents;
      merged[key] =
        includeSubagents !== undefined
          ? { enabled, paths, includeSubagents }
          : { enabled, paths };
    }
  }
  return merged;
}

function mergeSyncConfig(
  base: SyncConfig,
  fileVal: unknown,
  overrideVal: Partial<SyncConfig> | undefined,
): SyncConfig {
  const f = isPlainRecord(fileVal) ? (fileVal as Partial<SyncConfig>) : {};
  const o = overrideVal ?? {};
  return {
    backend: typeof o.backend === 'string' ? o.backend : typeof f.backend === 'string' ? f.backend : base.backend,
    timeoutMs:
      typeof o.timeoutMs === 'number' && Number.isFinite(o.timeoutMs)
        ? o.timeoutMs
        : typeof f.timeoutMs === 'number' && Number.isFinite(f.timeoutMs)
          ? f.timeoutMs
          : base.timeoutMs,
    autoRetryPush:
      typeof o.autoRetryPush === 'boolean'
        ? o.autoRetryPush
        : typeof f.autoRetryPush === 'boolean'
          ? f.autoRetryPush
          : base.autoRetryPush,
  };
}

function mergeWatchConfig(
  base: WatchConfig,
  fileVal: unknown,
  overrideVal: Partial<WatchConfig> | undefined,
): WatchConfig {
  const f = isPlainRecord(fileVal) ? (fileVal as Partial<WatchConfig>) : {};
  const o = overrideVal ?? {};
  return {
    debounceMs:
      typeof o.debounceMs === 'number' && Number.isFinite(o.debounceMs)
        ? o.debounceMs
        : typeof f.debounceMs === 'number' && Number.isFinite(f.debounceMs)
          ? f.debounceMs
          : base.debounceMs,
    maxWaitMs:
      typeof o.maxWaitMs === 'number' && Number.isFinite(o.maxWaitMs)
        ? o.maxWaitMs
        : typeof f.maxWaitMs === 'number' && Number.isFinite(f.maxWaitMs)
          ? f.maxWaitMs
          : base.maxWaitMs,
    push:
      typeof o.push === 'boolean'
        ? o.push
        : typeof f.push === 'boolean'
          ? f.push
          : base.push,
  };
}

function mergeMcpConfig(
  base: McpConfig,
  fileVal: unknown,
  overrideVal: Partial<McpConfig> | undefined,
): McpConfig {
  const f = isPlainRecord(fileVal) ? (fileVal as Partial<McpConfig>) : {};
  const o = overrideVal ?? {};
  return {
    lazyPullTtlSeconds:
      typeof o.lazyPullTtlSeconds === 'number' && Number.isFinite(o.lazyPullTtlSeconds)
        ? o.lazyPullTtlSeconds
        : typeof f.lazyPullTtlSeconds === 'number' && Number.isFinite(f.lazyPullTtlSeconds)
          ? f.lazyPullTtlSeconds
          : base.lazyPullTtlSeconds,
  };
}

function mergeRelayConfig(
  base: RelayConfig,
  fileVal: unknown,
  overrideVal: Partial<RelayConfig> | undefined,
): RelayConfig {
  const f = isPlainRecord(fileVal) ? (fileVal as Partial<RelayConfig>) : {};
  const o = overrideVal ?? {};
  return {
    passphraseEnv:
      typeof o.passphraseEnv === 'string' && o.passphraseEnv.trim()
        ? o.passphraseEnv.trim()
        : typeof f.passphraseEnv === 'string' && f.passphraseEnv.trim()
          ? f.passphraseEnv.trim()
          : base.passphraseEnv,
  };
}

/**
 * 动态按当前 `os.homedir()` 解析默认配置文件路径：
 * 优先使用 `~/.session-dock/config.json`，若不存在但存在历史 `~/.agent-vault/config.json` 则平滑回退。
 */
function resolveAutoConfigPath(): string {
  const home = os.homedir();
  const primary = path.join(home, '.session-dock', 'config.json');
  if (fs.existsSync(primary)) {
    return primary;
  }
  const legacy = path.join(home, '.agent-vault', 'config.json');
  if (fs.existsSync(legacy)) {
    return legacy;
  }
  return primary;
}

/**
 * 当调用方、环境变量与配置文件均未指定 `vaultDir` 时，按当前 `os.homedir()` 选择默认目录：
 * 若 `~/SessionDock` 尚不存在但历史 `~/AgentVault` 已存在，则自动回退至 `~/AgentVault` 避免丢失既有数据。
 */
function resolveFallbackVaultDir(): string {
  const home = os.homedir();
  const primary = path.join(home, 'SessionDock');
  const legacy = path.join(home, 'AgentVault');
  if (!fs.existsSync(primary) && fs.existsSync(legacy)) {
    return legacy;
  }
  return primary;
}

/**
 * 从磁盘加载配置（若存在）并与默认配置、环境变量以及调用方覆写项深度合并。
 * 全面支持 `SESSION_DOCK_*` 新环境变量与 `.session-dock` 默认目录，同时平滑兼容旧版 `AGENT_VAULT_*` 与 `.agent-vault`。
 */
export function loadConfig(overrides: ConfigOverrides = {}): SessionDockConfig {
  const base = defaultConfig();
  const rawConfigPath =
    overrides.configPath ||
    process.env.SESSION_DOCK_CONFIG ||
    process.env.AGENT_VAULT_CONFIG ||
    resolveAutoConfigPath();
  const configPath = expandHome(rawConfigPath);

  let fileConfig: Record<string, unknown> = {};
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw.length > 0) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isPlainRecord(parsed)) {
          fileConfig = parsed;
        } else {
          throw new Error('Config root must be a JSON object');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to parse config file at ${configPath}: ${msg}`);
      }
    }
  }

  const hasFileVaultDir =
    typeof fileConfig.vaultDir === 'string' && fileConfig.vaultDir.trim().length > 0;
  const envVaultDir = process.env.SESSION_DOCK_DIR || process.env.AGENT_VAULT_DIR;
  const hasOverrideVaultDir = overrides.vaultDir !== undefined;

  let vaultDir: string;
  if (hasOverrideVaultDir && overrides.vaultDir) {
    vaultDir = overrides.vaultDir;
  } else if (envVaultDir) {
    vaultDir = envVaultDir;
  } else if (hasFileVaultDir) {
    vaultDir = fileConfig.vaultDir as string;
  } else {
    vaultDir = resolveFallbackVaultDir();
  }

  let machine =
    typeof fileConfig.machine === 'string' && fileConfig.machine.trim()
      ? fileConfig.machine
      : base.machine;
  let redactSecrets =
    typeof fileConfig.redactSecrets === 'boolean'
      ? fileConfig.redactSecrets
      : base.redactSecrets;

  if (overrides.machine !== undefined) {
    machine = overrides.machine;
  }
  if (overrides.redactSecrets !== undefined) {
    redactSecrets = Boolean(overrides.redactSecrets);
  }

  const fileAgents = isPlainRecord(fileConfig.agents)
    ? (fileConfig.agents as Record<string, Partial<AgentConfigEntry>>)
    : undefined;

  return {
    vaultDir: path.resolve(expandHome(vaultDir || base.vaultDir)),
    machine,
    redactSecrets,
    agents: mergeAgentMaps(base.agents, fileAgents, overrides.agents),
    sync: mergeSyncConfig(base.sync, fileConfig.sync, overrides.sync),
    watch: mergeWatchConfig(base.watch, fileConfig.watch, overrides.watch),
    mcp: mergeMcpConfig(base.mcp, fileConfig.mcp, overrides.mcp),
    relay: mergeRelayConfig(base.relay, fileConfig.relay, overrides.relay),
  };
}

/**
 * 将配置以格式化 JSON 原子持久化到磁盘（自动创建父目录）。
 */
export function saveConfig(
  config: SessionDockConfig,
  configPath?: string,
): string {
  const effectivePath =
    configPath || path.join(os.homedir(), '.session-dock', 'config.json');
  const resolvedPath = expandHome(effectivePath);
  atomicWriteFileSync(resolvedPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return resolvedPath;
}

/**
 * 根据覆写项、环境变量与磁盘配置解析最终的绝对 Vault 目录路径。
 */
export function resolveVaultDir(overrides: ConfigOverrides = {}): string {
  if (overrides && overrides.vaultDir) {
    return path.resolve(expandHome(overrides.vaultDir));
  }
  return loadConfig(overrides).vaultDir;
}
