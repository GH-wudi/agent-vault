/**
 * SessionDock 适配器注册表与统一采集调度模块 (Adapter Registry & Unified Collector)
 *
 * 集中管理内置及运行时注册的 Agent 适配器，负责：
 * - 故障隔离：单个适配器或单个文件异常不会阻塞其余适配器；
 * - 显式禁用告警：当调用方显式指定了配置中 `enabled === false` 的适配器时输出明确告警；
 * - 增量扫描透传：向各适配器传递 `sourceCache`、`fullRescan` 并汇总 `skippedUnchanged` 计数；
 * - 本地 Git 上下文补全：为项目目录存在于本机且尚未携带 `git` 字段的会话附加缓存化 `{ branch, commit }`。
 */

import os from 'node:os';
import { loadConfig } from '../config.ts';
import type {
  AgentAdapter,
  SessionDockConfig,
  SessionGitContext,
  SessionInput,
  SourceFileCache,
} from '../types.ts';
import { antigravityAdapter } from './antigravity.ts';
import { formatErrorMessage, getProjectGitContext } from './base.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { dshAdapter } from './dsh.ts';

/** `collectAllSessions()` 可选过滤与增量控制参数 */
export interface CollectAllSessionsOptions {
  agents?: string[];
  since?: string | number;
  limit?: number;
  sourceCache?: SourceFileCache;
  fullRescan?: boolean;
}

/** `collectAllSessions()` 返回的汇总结果 */
export interface CollectAllSessionsResult {
  sessions: SessionInput[];
  warnings: string[];
  skippedUnchanged: number;
}

/** 已注册的所有 Agent 适配器映射表 */
export const ADAPTERS: Record<string, AgentAdapter> = {
  antigravity: antigravityAdapter,
  dsh: dshAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
};

/**
 * 在运行时注册自定义 Agent 适配器。
 */
export function registerAdapter(adapter: AgentAdapter): AgentAdapter {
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
 * 返回当前已注册的全部适配器描述符列表。
 */
export function listAdapters(): AgentAdapter[] {
  return Object.values(ADAPTERS);
}

function toTimeMs(ts: string | undefined): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * 遍历启用的适配器采集规范化会话，按最新时间倒序排列，应用 `since` / `limit` 过滤，
 * 并为本地存在的项目目录附加缓存化的 Git 分支与提交上下文。
 */
export function collectAllSessions(
  config?: Partial<SessionDockConfig> | null,
  { agents, since, limit, sourceCache, fullRescan = false }: CollectAllSessionsOptions = {},
): CollectAllSessionsResult {
  const cfg = config ?? loadConfig();
  const machine = cfg.machine || os.hostname();
  const warnings: string[] = [];
  const sessions: SessionInput[] = [];
  let skippedUnchanged = 0;

  const explicitAgents = Array.isArray(agents) && agents.length > 0;
  const targetNames = explicitAgents ? agents : Object.keys(ADAPTERS);

  for (const name of targetNames) {
    const adapter = ADAPTERS[name];
    if (!adapter) {
      warnings.push(`Unknown agent adapter: ${name}`);
      continue;
    }

    const agentConfig = cfg.agents?.[name];
    if (agentConfig && agentConfig.enabled === false) {
      // 调用方显式点名了被禁用的 Agent 时给出清晰告警，而非静默忽略
      if (explicitAgents) {
        warnings.push(`${name}: skipped because disabled in config`);
      }
      continue;
    }

    try {
      const collected = adapter.collectSessions(agentConfig ?? {}, {
        machine,
        warnings,
        sourceCache,
        fullRescan,
        onSkippedUnchanged: () => {
          skippedUnchanged += 1;
        },
      });
      if (Array.isArray(collected)) {
        for (const s of collected) {
          if (!s) continue;
          if (!s.machine) s.machine = machine;
          sessions.push(s);
        }
      }
    } catch (err) {
      warnings.push(`${name}: adapter failed (${formatErrorMessage(err)})`);
    }
  }

  let filtered = sessions;
  if (since !== undefined && since !== null && since !== '') {
    const sinceMs = typeof since === 'number' ? since : Date.parse(since);
    if (!Number.isNaN(sinceMs)) {
      filtered = filtered.filter((s) => {
        const ts = toTimeMs(s.updatedAt ?? s.updated_at ?? s.createdAt ?? s.created_at);
        return ts >= sinceMs;
      });
    } else {
      warnings.push(`Invalid "since" filter ignored: ${String(since)}`);
    }
  }

  filtered.sort((a, b) => {
    const diff =
      toTimeMs(b.updatedAt ?? b.updated_at ?? b.createdAt ?? b.created_at) -
      toTimeMs(a.updatedAt ?? a.updated_at ?? a.createdAt ?? a.created_at);
    if (diff !== 0) return diff;
    return String(a.id).localeCompare(String(b.id));
  });

  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    filtered = filtered.slice(0, Math.floor(limit));
  }

  // 在过滤与截断完成后再统一补全本地 Git 上下文，避免对丢弃会话浪费子进程开销
  const gitCache = new Map<string, SessionGitContext | null>();
  for (const s of filtered) {
    if (!s.git && s.project) {
      const gitCtx = getProjectGitContext(s.project, gitCache);
      if (gitCtx) {
        s.git = gitCtx;
      }
    }
  }

  return { sessions: filtered, warnings, skippedUnchanged };
}
