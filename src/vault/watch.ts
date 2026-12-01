/**
 * SessionDock 后台文件监听与自动防抖同步守护模块 (Chokidar Watch Daemon)
 *
 * 监听配置中已启用的本地 Agent 会话目录：
 * - 通过 `debounceMs` 合并连续高频写入（如 AI 流式输出 JSONL）；
 * - 通过 `maxWaitMs` 防止持续活跃会话无限推迟同步；
 * - 每次触发均调用带跨进程文件锁的 `syncVault()`，保障与 CLI / MCP / Web Viewer 并发安全；
 * - 提供 `triggerNow()` 主动立即同步与 `close()` 优雅停止并等待在途同步完成。
 */

import fs from 'node:fs';
import path from 'node:path';
import { watch as chokidarWatch, type FSWatcher } from 'chokidar';
import { defaultConfig, expandHome, loadConfig } from '../config.ts';
import type { SessionDockConfig, SyncResult } from '../types.ts';
import { syncVault } from './sync.ts';

/** `startWatchDaemon()` 可选项 */
export interface WatchDaemonOptions {
  /** 防抖等待毫秒数，默认取 `config.watch.debounceMs` (60_000) */
  debounceMs?: number;
  /** 最大延迟毫秒数（即使持续有变更到达也会强制触发一次），默认取 `config.watch.maxWaitMs` (300_000) */
  maxWaitMs?: number;
  /** 同步后是否推送至远端，默认取 `config.watch.push` (`true`) */
  push?: boolean;
  /** 可选限定监听与导出的 Agent 列表 */
  agents?: string[];
  /** 可选生命周期事件回调，供 CLI 日志输出或测试观测 */
  onEvent?: (event: WatchDaemonEvent) => void;
}

/** 监听守护进程向外发射的结构化事件 */
export interface WatchDaemonEvent {
  type: 'started' | 'change' | 'sync_start' | 'sync_complete' | 'sync_error' | 'warning' | 'stopped';
  timestamp: string;
  event?: string;
  path?: string;
  watchedPaths?: string[];
  result?: SyncResult;
  error?: string;
  message?: string;
}

/** `startWatchDaemon()` 返回的守护句柄 */
export interface WatchDaemonHandle {
  /** 优雅关闭文件监听器、取消待执行定时器并等待当前在途同步结束 */
  close(): Promise<void>;
  /** 立即执行一次同步（并取消当前排队的防抖定时器） */
  triggerNow(): Promise<SyncResult>;
  /** 实际已挂接监听的绝对目录列表 */
  readonly watchedPaths: string[];
}

function normalizeWatchConfig(config?: Partial<SessionDockConfig> | null): SessionDockConfig {
  if (!config || typeof config !== 'object') {
    return loadConfig();
  }
  const base = defaultConfig();
  return {
    vaultDir: path.resolve(expandHome(config.vaultDir || base.vaultDir)),
    machine: config.machine || base.machine,
    redactSecrets:
      config.redactSecrets !== undefined ? Boolean(config.redactSecrets) : base.redactSecrets,
    agents: config.agents ?? base.agents,
    sync: { ...base.sync, ...(config.sync ?? {}) },
    watch: { ...base.watch, ...(config.watch ?? {}) },
    mcp: { ...base.mcp, ...(config.mcp ?? {}) },
    relay: { ...base.relay, ...(config.relay ?? {}) },
  };
}

/**
 * 收集需要监听的 Agent 源目录（仅包含配置启用且当前磁盘存在的路径，自动去重）。
 */
function resolveWatchedAgentPaths(
  config: SessionDockConfig,
  filterAgents?: string[],
): string[] {
  const allowed =
    Array.isArray(filterAgents) && filterAgents.length > 0
      ? new Set(filterAgents.map((a) => a.trim().toLowerCase()))
      : null;

  const seen = new Set<string>();
  const resolvedPaths: string[] = [];

  for (const [agentName, entry] of Object.entries(config.agents || {})) {
    if (!entry || entry.enabled === false) continue;
    if (allowed && !allowed.has(agentName.toLowerCase())) continue;
    if (!Array.isArray(entry.paths)) continue;

    for (const rawPath of entry.paths) {
      if (!rawPath || !rawPath.trim()) continue;
      const abs = path.resolve(expandHome(rawPath));
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seen.has(key)) continue;
      if (fs.existsSync(abs)) {
        seen.add(key);
        resolvedPaths.push(abs);
      }
    }
  }

  return resolvedPaths;
}

/**
 * 过滤明显无需触发会话同步的噪声路径（Git 元数据、锁文件、临时文件、DSH 凭据与运行时等）。
 */
function shouldIgnoreWatchPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.includes('/.git/') ||
    normalized.endsWith('/.git') ||
    normalized.includes('/node_modules/') ||
    normalized.includes('/.local/') ||
    normalized.includes('/dsh-runtimes/') ||
    normalized.includes('/profiles/')
  ) {
    return true;
  }
  const base = path.posix.basename(normalized);
  if (
    base === '.credentials.yaml' ||
    base === '.anonymous-user-id' ||
    base.endsWith('.tmp') ||
    base.endsWith('.lock') ||
    base.endsWith('.bak') ||
    base.endsWith('.sqlite-wal') ||
    base.endsWith('.sqlite-shm')
  ) {
    return true;
  }
  return false;
}

/**
 * 启动基于 `chokidar` 的后台监听守护进程：
 * 监听本地各 Agent 会话目录变化，合并防抖并在上限 `maxWaitMs` 内自动执行加锁同步。
 */
export function startWatchDaemon(
  config?: Partial<SessionDockConfig> | null,
  options: WatchDaemonOptions = {},
): WatchDaemonHandle {
  const effectiveConfig = normalizeWatchConfig(config);
  const debounceMs = Math.max(
    20,
    options.debounceMs ?? effectiveConfig.watch.debounceMs ?? 60_000,
  );
  const maxWaitMs = Math.max(
    debounceMs,
    options.maxWaitMs ?? effectiveConfig.watch.maxWaitMs ?? 300_000,
  );
  const push = options.push ?? effectiveConfig.watch.push ?? true;
  const agents = options.agents;
  const onEvent = options.onEvent;

  const emit = (payload: Omit<WatchDaemonEvent, 'timestamp'>): void => {
    if (!onEvent) return;
    try {
      onEvent({
        ...payload,
        timestamp: new Date().toISOString(),
      });
    } catch {
      // 防止调用方日志回调异常中断守护进程
    }
  };

  const watchedPaths = resolveWatchedAgentPaths(effectiveConfig, agents);

  let closed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightSync: Promise<SyncResult> | null = null;
  let rerunRequested = false;

  const clearTimers = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  };

  const executeSync = async (): Promise<SyncResult> => {
    clearTimers();
    if (inFlightSync) {
      rerunRequested = true;
      return inFlightSync;
    }

    const runOnce = async (): Promise<SyncResult> => {
      emit({ type: 'sync_start' });
      try {
        const result = await syncVault(effectiveConfig, {
          pull: true,
          exportLocal: true,
          push,
          agents,
        });
        emit({ type: 'sync_complete', result });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emit({ type: 'sync_error', error: msg });
        throw err;
      }
    };

    const currentPromise = runOnce();
    inFlightSync = currentPromise;

    try {
      return await currentPromise;
    } finally {
      if (inFlightSync === currentPromise) {
        inFlightSync = null;
      }
      // 若同步期间又捕获到新变更且守护进程未关闭，自动调度一次尾随同步以免漏导出
      if (rerunRequested && !closed) {
        rerunRequested = false;
        scheduleSync();
      }
    }
  };

  const scheduleSync = (): void => {
    if (closed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      void executeSync().catch(() => {
        // 错误已通过 `sync_error` 事件上报，此处防止未捕获 Promise rejection
      });
    }, debounceMs);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        void executeSync().catch(() => {
          // 同上
        });
      }, maxWaitMs);
    }
  };

  let watcher: FSWatcher | null = null;
  if (watchedPaths.length > 0) {
    // 根据防抖窗口自适应缩放写入稳定阈值：生产环境（60s 防抖）取 500ms，快速测试取较小值
    const stabilityThreshold = Math.min(500, Math.max(40, Math.floor(debounceMs / 2)));
    const pollInterval = Math.min(100, Math.max(20, Math.floor(stabilityThreshold / 2)));

    watcher = chokidarWatch(watchedPaths, {
      ignoreInitial: true,
      persistent: true,
      ignored: shouldIgnoreWatchPath,
      awaitWriteFinish: {
        stabilityThreshold,
        pollInterval,
      },
    });

    const handleFsEvent = (eventName: string, changedPath: string): void => {
      if (closed) return;
      emit({ type: 'change', event: eventName, path: changedPath });
      scheduleSync();
    };

    watcher.on('add', (p) => handleFsEvent('add', p));
    watcher.on('change', (p) => handleFsEvent('change', p));
    watcher.on('unlink', (p) => handleFsEvent('unlink', p));
    watcher.on('error', (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ type: 'warning', message: `Watcher error: ${msg}` });
    });

    emit({ type: 'started', watchedPaths });
  } else {
    emit({
      type: 'warning',
      message: 'No existing local agent session directories found to watch.',
      watchedPaths: [],
    });
    emit({ type: 'started', watchedPaths: [] });
  }

  return {
    watchedPaths,
    async triggerNow(): Promise<SyncResult> {
      return executeSync();
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      rerunRequested = false;
      clearTimers();

      if (watcher) {
        try {
          await watcher.close();
        } catch {
          // 忽略关闭时的底层句柄异常
        }
        watcher = null;
      }

      // 等待可能正在进行的同步完成，确保 SQLite 连接与文件锁在 close() 返回前彻底释放
      if (inFlightSync) {
        try {
          await inFlightSync;
        } catch {
          // 忽略同步异常，保障 close() 稳定收尾
        }
      }

      emit({ type: 'stopped' });
    },
  };
}
