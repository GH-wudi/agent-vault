/**
 * SessionDock 端到端同步调度与延迟拉取模块 (Init, Locked Sync & Lazy Pull)
 *
 * 协调适配器采集、规范化 JSON 落盘、本地 SQLite 增量索引与异步同步后端：
 * 1. `DEFAULT_VAULT_GITIGNORE`：忽略 `.local/`、`index.json`、`README.md` 及临时/锁文件；
 * 2. `initVault()`：初始化目录、`sessions/`、`.gitignore`、本地 SQLite 索引、Git 仓库与全局配置；
 * 3. `syncVault()`：全程受 `withFileLock(<vaultDir>/.local/sync.lock)` 串行互斥保护，
 *    支持增量 `source_cache` 跳过未变源文件、`fullRescan` 强制全量扫描、更新 `kv_meta.last_pull_at`；
 * 4. `maybeLazyPull()`：供 MCP Server 等读取入口调用，按 `config.mcp.lazyPullTtlSeconds`
 *    决定是否静默拉取远端更新；离线或远端异常时绝不抛出错误，仅返回 `warning`。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectAllSessions } from '../adapters/registry.ts';
import {
  DEFAULT_CONFIG_PATH,
  defaultConfig,
  expandHome,
  loadConfig,
  resolveVaultDir,
  saveConfig,
} from '../config.ts';
import type { SessionDockConfig, SyncResult, WriteSessionsResult } from '../types.ts';
import { atomicWriteFileSync, withFileLock } from '../utils/fs.ts';
import { getVaultDbPath, withVaultDb } from './db.ts';
import { DEFAULT_VAULT_GITIGNORE, GitBackend } from './git-backend.ts';
import { rebuildIndex, writeSessionsToVault } from './store.ts';
import { createSyncBackend } from './sync-backend.ts';

export { DEFAULT_VAULT_GITIGNORE };

/** `initVault()` 可选项 */
export interface InitVaultOptions {
  remoteUrl?: string;
  machine?: string;
  configPath?: string;
}

/** `initVault()` 返回结果 */
export interface InitVaultResult {
  vaultDir: string;
  gitInitialized: boolean;
  remoteUrl: string | null;
  configPath: string;
}

/** `syncVault()` 可选项 */
export interface SyncVaultOptions {
  pull?: boolean;
  exportLocal?: boolean;
  push?: boolean;
  agents?: string[];
  commitMessage?: string;
  fullRescan?: boolean;
}

/** `maybeLazyPull()` 返回结果 */
export interface LazyPullResult {
  pulled: boolean;
  skippedReason?: string;
  warning?: string;
}

const LAST_PULL_META_KEY = 'last_pull_at';

/**
 * 将调用方传入的部分配置与内置默认值合并，确保单测传入精简配置对象时各子节完整可用。
 */
function normalizeEffectiveConfig(config?: Partial<SessionDockConfig> | null): SessionDockConfig {
  if (!config || typeof config !== 'object') {
    return loadConfig();
  }
  const base = defaultConfig();
  const rawVaultDir = config.vaultDir || resolveVaultDir();
  return {
    vaultDir: path.resolve(expandHome(rawVaultDir)),
    machine: config.machine || base.machine,
    redactSecrets: config.redactSecrets !== undefined ? Boolean(config.redactSecrets) : base.redactSecrets,
    agents: config.agents ?? base.agents,
    sync: {
      ...base.sync,
      ...(config.sync ?? {}),
    },
    watch: {
      ...base.watch,
      ...(config.watch ?? {}),
    },
    mcp: {
      ...base.mcp,
      ...(config.mcp ?? {}),
    },
    relay: {
      ...base.relay,
      ...(config.relay ?? {}),
    },
  };
}

function getSyncLockPath(vaultDir: string): string {
  return path.join(path.resolve(vaultDir), '.local', 'sync.lock');
}

function readLastPullEpochMs(vaultDir: string): number {
  const dbPath = getVaultDbPath(vaultDir);
  if (!fs.existsSync(dbPath)) {
    return Number.NaN;
  }
  try {
    return withVaultDb(vaultDir, (db) => {
      const val = db.getMeta(LAST_PULL_META_KEY);
      return val ? Date.parse(val) : Number.NaN;
    });
  } catch {
    return Number.NaN;
  }
}

/**
 * 初始化 SessionDock 仓库目录、`.gitignore`、本地 SQLite 索引、Git 仓库（含可选远端）以及全局配置文件。
 */
export async function initVault(
  vaultDir?: string,
  options: InitVaultOptions = {},
): Promise<InitVaultResult> {
  const { remoteUrl, machine, configPath } = options;
  const effectiveConfigPath = configPath ? expandHome(configPath) : DEFAULT_CONFIG_PATH;
  const resolvedVaultDir = path.resolve(
    expandHome(vaultDir || resolveVaultDir(configPath ? { configPath: effectiveConfigPath } : {})),
  );

  fs.mkdirSync(resolvedVaultDir, { recursive: true });
  fs.mkdirSync(path.join(resolvedVaultDir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(resolvedVaultDir, '.local'), { recursive: true });

  const gitignorePath = path.join(resolvedVaultDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    atomicWriteFileSync(gitignorePath, DEFAULT_VAULT_GITIGNORE, 'utf8');
  }

  // 初始化本地 SQLite 索引（不再生成纳入 Git 的 index.json / README.md）
  rebuildIndex(resolvedVaultDir);

  const gitBackend = new GitBackend(resolvedVaultDir);
  const { gitInitialized, remoteUrl: effectiveRemoteUrl } =
    await gitBackend.initRepository(remoteUrl);
  if (gitInitialized) {
    await gitBackend.ensureLocalExclude();
  }

  const cfg = loadConfig(configPath ? { configPath: effectiveConfigPath } : {});
  cfg.vaultDir = resolvedVaultDir;
  if (machine) {
    cfg.machine = machine;
  }
  const savedConfigPath = saveConfig(cfg, effectiveConfigPath);

  return {
    vaultDir: resolvedVaultDir,
    gitInitialized,
    remoteUrl: effectiveRemoteUrl,
    configPath: savedConfigPath,
  };
}

/**
 * 在跨进程文件锁保护下执行完整 Vault 同步流程：
 * 可选拉取变基 -> 增量/全量采集本地会话并落盘 -> 更新本地 SQLite 索引 -> 提交并可选推送。
 */
export async function syncVault(
  config?: Partial<SessionDockConfig> | null,
  options: SyncVaultOptions = {},
): Promise<SyncResult> {
  const {
    pull = true,
    exportLocal = true,
    push = false,
    agents,
    commitMessage,
    fullRescan = false,
  } = options;

  const effectiveConfig = normalizeEffectiveConfig(config);
  const vaultDir = effectiveConfig.vaultDir;
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'sessions'), { recursive: true });

  const lockPath = getSyncLockPath(vaultDir);

  return withFileLock(lockPath, async () => {
    const warnings: string[] = [];
    const backend = createSyncBackend(vaultDir, effectiveConfig.sync);

    let pulled = false;
    const remoteConfigured = await backend.isConfigured();
    if (pull && remoteConfigured) {
      const pullRes = await backend.pull(warnings);
      pulled = pullRes.pulled;
    }

    let exported: WriteSessionsResult | null = null;
    let skippedUnchanged = 0;
    let indexedCount = 0;
    let indexedAgents: Record<string, number> = {};

    // 在独立作用域内打开并关闭 SQLite 连接，确保后续 Git 操作前彻底释放所有文件句柄
    withVaultDb(vaultDir, (db) => {
      db.syncFromDisk(vaultDir, { force: fullRescan });
      // 只要本次对已配置远端执行了 pull（包含空远端首次 fetch 成功），即刷新 last_pull_at
      if (pulled || (pull && remoteConfigured)) {
        db.setMeta(LAST_PULL_META_KEY, new Date().toISOString());
      }

      if (exportLocal) {
        const sourceCache = fullRescan ? undefined : db.createSourceFileCache();
        const collected = collectAllSessions(effectiveConfig, {
          agents,
          sourceCache,
          fullRescan,
        });
        if (collected.warnings.length > 0) {
          warnings.push(...collected.warnings);
        }
        skippedUnchanged = collected.skippedUnchanged;
        exported = writeSessionsToVault(vaultDir, collected.sessions, {
          redact: effectiveConfig.redactSecrets !== false,
          db,
        });
      }

      indexedAgents = db.getAgentCounts();
      indexedCount = Object.values(indexedAgents).reduce((sum, n) => sum + n, 0);
    });

    const msg =
      commitMessage ||
      `sync(${effectiveConfig.machine || os.hostname()}): ${indexedCount} sessions`;
    const pushRes = await backend.commitAndPush({
      message: msg,
      push,
      warnings,
    });

    // 若推送遇 non-fast-forward 触发了自动 pull-rebase 重试，把新拉回的远端会话刷入本地 SQLite；
    // 若推送成功，同样刷新 last_pull_at 表示已与远端同步
    if (pushRes.retried || pushRes.pushed) {
      withVaultDb(vaultDir, (db) => {
        if (pushRes.retried) {
          db.syncFromDisk(vaultDir);
          indexedAgents = db.getAgentCounts();
          indexedCount = Object.values(indexedAgents).reduce((sum, n) => sum + n, 0);
        }
        db.setMeta(LAST_PULL_META_KEY, new Date().toISOString());
      });
    }

    const exportedResult = exported as WriteSessionsResult | null;
    const exportPart = exportedResult
      ? `exported ${exportedResult.written} new, ${exportedResult.updated} updated, ${exportedResult.unchanged} unchanged` +
        (skippedUnchanged > 0 ? `, ${skippedUnchanged} cached` : '')
      : 'export skipped';
    const summary = `SessionDock sync complete (${indexedCount} total): pulled=${pulled}, ${exportPart}, committed=${pushRes.committed}, pushed=${pushRes.pushed}.`;

    return {
      pulled,
      exported: exportedResult,
      indexed: {
        count: indexedCount,
        agents: indexedAgents,
      },
      committed: pushRes.committed,
      pushed: pushRes.pushed,
      skippedUnchanged,
      warnings,
      summary,
    };
  });
}

/**
 * 按需延迟拉取远端变更（Lazy Pull）：
 * - 检查 `kv_meta.last_pull_at` 与 `config.mcp.lazyPullTtlSeconds`，未过期则零开销跳过；
 * - 若 Vault 缺失或未配置远端则静默跳过；
 * - 离线、认证失败或锁超时等任何异常均被捕获并以 `warning` 返回，绝不阻断 MCP / 只读检索流程。
 */
export async function maybeLazyPull(
  config?: Partial<SessionDockConfig> | null,
): Promise<LazyPullResult> {
  try {
    const effectiveConfig = normalizeEffectiveConfig(config);
    const ttlSeconds = effectiveConfig.mcp.lazyPullTtlSeconds;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      return { pulled: false, skippedReason: 'disabled' };
    }

    const vaultDir = effectiveConfig.vaultDir;
    if (!fs.existsSync(vaultDir)) {
      return { pulled: false, skippedReason: 'vault_missing' };
    }

    const backend = createSyncBackend(vaultDir, effectiveConfig.sync);
    if (!(await backend.isConfigured())) {
      return { pulled: false, skippedReason: 'no_remote' };
    }

    const nowMs = Date.now();
    const lastPullMs = readLastPullEpochMs(vaultDir);
    if (Number.isFinite(lastPullMs) && nowMs - lastPullMs < ttlSeconds * 1000) {
      return { pulled: false, skippedReason: 'ttl_fresh' };
    }

    const lockPath = getSyncLockPath(vaultDir);
    return await withFileLock(
      lockPath,
      async () => {
        // 双重检查：持锁后再核对一次 last_pull_at，避免并发请求重复拉取
        const freshCheckMs = readLastPullEpochMs(vaultDir);
        if (Number.isFinite(freshCheckMs) && Date.now() - freshCheckMs < ttlSeconds * 1000) {
          return { pulled: false, skippedReason: 'ttl_fresh' };
        }

        const warnings: string[] = [];
        const pullRes = await backend.pull(warnings);
        withVaultDb(vaultDir, (db) => {
          db.syncFromDisk(vaultDir);
          db.setMeta(LAST_PULL_META_KEY, new Date().toISOString());
        });

        return {
          pulled: pullRes.pulled,
          ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
        };
      },
      { timeoutMs: 5_000 },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      pulled: false,
      warning: `Lazy pull skipped due to error: ${msg}`,
    };
  }
}
