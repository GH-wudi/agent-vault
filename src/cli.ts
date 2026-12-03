/**
 * SessionDock v0.2.0 命令行接口模块 (CLI Parser & Command Dispatcher)
 *
 * 使用 Node 26 原生 `util.parseArgs({ allowPositionals: true, allowNegative: true, strict: true })`
 * 解析命令行参数，支持全部子命令：
 * - `init` / `export` / `sync` / `watch`
 * - `list` / `search` / `show` / `migrate-md` / `prune` / `clean-dsh`
 * - `serve` / `mcp` / `setup-mcp` / `dsh-relay` (`list | pack | unpack | clean`)
 *
 * 参数解析安全说明：
 * - 对布尔选项同时支持标准 `--no-<flag>`（由 `util.parseArgs` 原生 `allowNegative: true` 处理）
 *   以及显式 `--<flag>=true|false`（预处理归一化为 `--<flag>` / `--no-<flag>`，避免旧版把 `"false"`
 *   当作 truthy 字符串导致 `--push=false` 误推送的缺陷）；非法值如 `--push=maybe` 会明确报错。
 * - 任何未声明选项均由 `strict: true` 严格拒绝。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { collectAllSessions } from './adapters/registry.ts';
import { expandHome, loadConfig, resolveVaultDir } from './config.ts';
import { startMcpServer } from './mcp/server.ts';
import { runSetupMcp } from './setup-mcp.ts';
import type { ConfigOverrides, ReadSessionMode } from './types.ts';
import { withFileLock } from './utils/fs.ts';
import { withVaultDb } from './vault/db.ts';
import {
  cleanDshRelay,
  listDshSessions,
  packDshSession,
  unpackDshSession,
} from './vault/dsh-relay.ts';
import {
  cleanDshSessionsInVault,
  listSessionsPaged,
  migrateLegacyMarkdown,
  pruneSubagentNoise,
  readSession,
  searchSessionsPaged,
  writeSessionsToVault,
} from './vault/store.ts';
import { initVault, syncVault } from './vault/sync.ts';
import { startWatchDaemon } from './vault/watch.ts';
import { startViewerServer } from './viewer/server.ts';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_SHOW_MODES = new Set<ReadSessionMode>(['resume_pack', 'compact', 'full', 'json']);

/**
 * CLI 参数配置表：所有字符串值参数与布尔开关均集中声明，供 `util.parseArgs` 严格校验。
 */
const CLI_OPTIONS = {
  vault: { type: 'string' },
  config: { type: 'string' },
  machine: { type: 'string' },
  remote: { type: 'string' },
  agents: { type: 'string' },
  agent: { type: 'string' },
  project: { type: 'string' },
  since: { type: 'string' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  mode: { type: 'string' },
  'max-chars': { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  target: { type: 'string' },
  message: { type: 'string' },
  debounce: { type: 'string' },
  'max-wait': { type: 'string' },
  'log-file': { type: 'string' },
  'dsh-dir': { type: 'string' },
  workspace: { type: 'string' },
  passphrase: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
  redact: { type: 'boolean' },
  pull: { type: 'boolean' },
  export: { type: 'boolean' },
  push: { type: 'boolean' },
  full: { type: 'boolean' },
  apply: { type: 'boolean' },
  force: { type: 'boolean' },
  all: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'remove-legacy': { type: 'boolean' },
  'use-path-node': { type: 'boolean' },
} as const satisfies ParseArgsOptionsConfig;

type CliOptionKey = keyof typeof CLI_OPTIONS;

const BOOLEAN_OPTION_NAMES = new Set<string>(
  Object.entries(CLI_OPTIONS)
    .filter(([, spec]) => spec.type === 'boolean')
    .map(([name]) => name),
);

/** 解析后的 CLI 参数结构 */
export interface ParsedCliArgs {
  positionals: string[];
  values: Partial<Record<CliOptionKey, string | boolean>>;
}

/** `runCli()` 运行选项（允许测试注入自定义输出流与取消信号） */
export interface RunCliOptions {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** 可选取消信号，用于在测试或宿主进程中优雅停止 `serve` / `watch` */
  signal?: AbortSignal;
}

/**
 * 预处理显式 `--<boolFlag>=true|false` 语法，转换为 `util.parseArgs` 可原生处理的
 * `--<boolFlag>` 或 `--no-<boolFlag>`；对非法布尔值立即报错，且遇到 `--` 后停止改写。
 */
function normalizeBooleanInlineValues(argv: readonly string[]): string[] {
  const normalized: string[] = [];
  let afterDoubleDash = false;

  for (const token of argv) {
    if (afterDoubleDash) {
      normalized.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      normalized.push(token);
      continue;
    }
    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=');
      const rawName = token.slice(2, eqIdx);
      const rawVal = token.slice(eqIdx + 1);
      if (BOOLEAN_OPTION_NAMES.has(rawName)) {
        const lower = rawVal.toLowerCase();
        if (lower === 'true' || lower === '1') {
          normalized.push(`--${rawName}`);
          continue;
        }
        if (lower === 'false' || lower === '0') {
          normalized.push(`--no-${rawName}`);
          continue;
        }
        throw new Error(
          `Invalid boolean value "${rawVal}" for option --${rawName}. Expected true or false (or use --no-${rawName}).`,
        );
      }
    }
    normalized.push(token);
  }

  return normalized;
}

/**
 * 使用 Node 26 原生 `util.parseArgs` 严格解析命令行参数。
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const normalizedArgv = normalizeBooleanInlineValues(argv);
  const { positionals, values } = parseArgs({
    args: normalizedArgv,
    options: CLI_OPTIONS,
    allowPositionals: true,
    allowNegative: true,
    strict: true,
  });

  return {
    positionals,
    values: values as Partial<Record<CliOptionKey, string | boolean>>,
  };
}

/**
 * 生成中英双语 SessionDock CLI 帮助文档。
 */
export function formatHelpText(): string {
  return [
    'session-dock v0.2.0 (SessionDock) — Cross-machine & Cross-agent AI Session Workbench (跨电脑 / 跨 Agent 会话记忆库)',
    '',
    'Usage / 用法:',
    '  session-dock <command> [options]',
    '',
    'Commands / 命令:',
    '  init                    Initialize vault directory, SQLite index, Git repo & config (初始化记忆库与 Git)',
    '  export                  Export local agent sessions to the vault without Git sync (仅导出本地会话)',
    '  sync                    Pull (rebase), export local sessions, update SQLite index, commit & optional push (全量同步)',
    '  watch                   Watch local agent folders and auto-sync with debounce (后台监听并自动同步)',
    '  list                    List sessions in the vault (列出记忆库会话)',
    '  search <query>          Full-text search sessions via SQLite FTS5 (全文检索会话)',
    '  show <id>               Show a session by ID or unique prefix (查看会话内容 / Resume Pack)',
    '  migrate-md              Convert legacy v0.1 Markdown sessions to canonical JSON v2 (迁移旧版 Markdown 会话)',
    '  prune                   Remove zero-user-turn subagent/Swarm UUID noise sessions (清理子 Agent 噪音会话)',
    '  clean-dsh               Strip thinking, narration & system injections from DSH vault files (清洗 DSH 存量思考过程)',
    '  serve                   Start local offline web workbench UI (启动本地离线 Web 工作台)',
    '  mcp                     Start official SDK stdio MCP server (启动标准 MCP 服务)',
    '  setup-mcp               Preview or apply Antigravity/Claude/Codex MCP & Hook config (配置 MCP 客户端)',
    '  dsh-relay <subcommand>  Relay native DSH sessions: list | pack <id> | unpack <id> | clean [id] (DSH 会话接力)',
    '  --help, -h              Show this help message (显示帮助)',
    '',
    'Common Options / 常用参数:',
    '  --vault <dir>           Override vault directory (覆盖记忆库目录; env: SESSION_DOCK_DIR)',
    '  --config <path>         Override config file path (覆盖配置文件路径; env: SESSION_DOCK_CONFIG)',
    '  --machine <name>        Override machine name (覆盖当前机器名)',
    '  --json                  Output machine-readable JSON (输出 JSON 格式)',
    '',
    'Command Options / 子命令参数:',
    '  init:       --remote <url>',
    '  export:     --agents <a,b> --since <iso> --limit <n> --full --no-redact',
    '  sync:       --no-pull --no-export --push --full --agents <a,b> --message <msg>',
    '  watch:      --debounce <sec> --max-wait <sec> --log-file <path> --no-push --agents <a,b>',
    '  list:       --agent <name> --machine <name> --project <text> --since <iso> --limit <n> --offset <n>',
    '  search:     --agent <name> --machine <name> --project <text> --since <iso> --limit <n> --offset <n>',
    '  show:       --agent <name> --mode <resume_pack|compact|full|json> --max-chars <n>',
    '  migrate-md: --remove-legacy',
    '  prune:      --agent <name|all> --dry-run',
    '  clean-dsh:  --dry-run',
    '  serve:      --port <0-65535> --host <addr>',
    '  setup-mcp:  --apply --target <path> --use-path-node',
    '  dsh-relay:  list | pack <id> | unpack <id> | clean [id] [--all] [--passphrase <key>] [--dsh-dir <dir>] [--workspace <slug>] [--force]',
    '              (E2EE passphrase env: SESSION_DOCK_RELAY_KEY)',
    '',
  ].join('\n');
}

function getStringOption(
  values: ParsedCliArgs['values'],
  key: CliOptionKey,
): string | undefined {
  const val = values[key];
  return typeof val === 'string' ? val : undefined;
}

function getBooleanOption(
  values: ParsedCliArgs['values'],
  key: CliOptionKey,
): boolean | undefined {
  const val = values[key];
  return typeof val === 'boolean' ? val : undefined;
}

function buildConfigOverrides(values: ParsedCliArgs['values']): ConfigOverrides {
  const overrides: ConfigOverrides = {};
  const configPath = getStringOption(values, 'config');
  const vaultDir = getStringOption(values, 'vault');
  const machine = getStringOption(values, 'machine');
  const redact = getBooleanOption(values, 'redact');

  if (configPath) overrides.configPath = configPath;
  if (vaultDir) overrides.vaultDir = vaultDir;
  if (machine) overrides.machine = machine;
  if (redact !== undefined) overrides.redactSecrets = redact;
  return overrides;
}

function parseOptionalPositiveInt(val: string | undefined, label: string): number | undefined {
  if (val === undefined) return undefined;
  if (!/^\d+$/.test(val.trim())) {
    throw new Error(`Invalid positive integer for ${label}: "${val}"`);
  }
  const num = Number.parseInt(val.trim(), 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid positive integer for ${label}: "${val}"`);
  }
  return num;
}

function parseOptionalNonNegativeInt(val: string | undefined, label: string): number | undefined {
  if (val === undefined) return undefined;
  if (!/^\d+$/.test(val.trim())) {
    throw new Error(`Invalid non-negative integer for ${label}: "${val}"`);
  }
  const num = Number.parseInt(val.trim(), 10);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid non-negative integer for ${label}: "${val}"`);
  }
  return num;
}

function parseOptionalPort(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  if (!/^\d+$/.test(val.trim())) {
    throw new Error(`Invalid port for --port: "${val}". Expected integer 0-65535.`);
  }
  const num = Number.parseInt(val.trim(), 10);
  if (!Number.isFinite(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid port for --port: "${val}". Expected integer 0-65535.`);
  }
  return num;
}

function parseAgentsList(val: string | undefined): string[] | undefined {
  if (!val) return undefined;
  const list = val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function writeLine(stream: NodeJS.WritableStream, text = ''): void {
  stream.write(`${text}\n`);
}

/**
 * 注册 `SIGINT` / `SIGTERM` 及可选 `AbortSignal` 监听，直到收到关闭信号后执行 `onShutdown`。
 */
function waitForShutdownSignal(
  onShutdown: () => Promise<void> | void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let shuttingDown = false;

    const cleanup = (): void => {
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      signal?.removeEventListener('abort', handleSignal);
    };

    const handleSignal = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      cleanup();
      Promise.resolve()
        .then(() => onShutdown())
        .then(() => resolve())
        .catch(reject);
    };

    if (signal?.aborted) {
      handleSignal();
      return;
    }

    process.once('SIGINT', handleSignal);
    process.once('SIGTERM', handleSignal);
    signal?.addEventListener('abort', handleSignal, { once: true });
  });
}

/**
 * 执行 SessionDock CLI 命令并返回进程退出码。
 */
export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  options: RunCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const { positionals, values } = parseCliArgs(argv);
  const command = positionals[0];

  if (getBooleanOption(values, 'help') || !command || command === 'help') {
    stdout.write(formatHelpText());
    return 0;
  }

  const overrides = buildConfigOverrides(values);
  const jsonOutput = Boolean(getBooleanOption(values, 'json'));

  switch (command) {
    case 'init': {
      const vaultDir = getStringOption(values, 'vault') || resolveVaultDir(overrides);
      const res = await initVault(vaultDir, {
        remoteUrl: getStringOption(values, 'remote'),
        machine: getStringOption(values, 'machine'),
        configPath: getStringOption(values, 'config'),
      });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify(res, null, 2));
      } else {
        writeLine(stdout, `SessionDock vault initialized / 记忆库初始化完成: ${res.vaultDir}`);
        writeLine(
          stdout,
          `Git repo: ${res.gitInitialized ? 'ready' : 'not initialized'}${res.remoteUrl ? ` | origin: ${res.remoteUrl}` : ''}`,
        );
        writeLine(stdout, `Config saved: ${res.configPath}`);
      }
      return 0;
    }

    case 'export': {
      const config = loadConfig(overrides);
      const agents = parseAgentsList(getStringOption(values, 'agents'));
      const since = getStringOption(values, 'since');
      const limit = parseOptionalPositiveInt(getStringOption(values, 'limit'), '--limit');
      const fullRescan = Boolean(getBooleanOption(values, 'full'));

      fs.mkdirSync(path.join(config.vaultDir, 'sessions'), { recursive: true });
      const lockPath = path.join(config.vaultDir, '.local', 'sync.lock');

      const result = await withFileLock(lockPath, () =>
        withVaultDb(config.vaultDir, (db) => {
          db.syncFromDisk(config.vaultDir, { force: fullRescan });
          const sourceCache = fullRescan ? undefined : db.createSourceFileCache();
          const collected = collectAllSessions(config, {
            agents,
            since,
            limit,
            sourceCache,
            fullRescan,
          });
          const writeRes = writeSessionsToVault(config.vaultDir, collected.sessions, {
            redact: config.redactSecrets !== false,
            db,
          });
          const indexedAgents = db.getAgentCounts();
          const indexedCount = Object.values(indexedAgents).reduce((sum, n) => sum + n, 0);
          return {
            vaultDir: config.vaultDir,
            ...writeRes,
            indexed: indexedCount,
            agents: indexedAgents,
            skippedUnchanged: collected.skippedUnchanged,
            warnings: collected.warnings,
          };
        }),
      );

      if (jsonOutput) {
        writeLine(stdout, JSON.stringify(result, null, 2));
      } else {
        const cachedNote =
          result.skippedUnchanged > 0 ? `, ${result.skippedUnchanged} cached` : '';
        writeLine(
          stdout,
          `Exported / 已导出: ${result.written} new, ${result.updated} updated, ${result.unchanged} unchanged, ${result.skipped} skipped${cachedNote} (total indexed: ${result.indexed}).`,
        );
        for (const w of result.warnings) {
          writeLine(stderr, `Warning: ${w}`);
        }
      }
      return 0;
    }

    case 'sync': {
      const config = loadConfig(overrides);
      const res = await syncVault(config, {
        pull: getBooleanOption(values, 'pull') ?? true,
        exportLocal: getBooleanOption(values, 'export') ?? true,
        push: getBooleanOption(values, 'push') ?? false,
        fullRescan: Boolean(getBooleanOption(values, 'full')),
        agents: parseAgentsList(getStringOption(values, 'agents')),
        commitMessage: getStringOption(values, 'message'),
      });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify(res, null, 2));
      } else {
        writeLine(stdout, res.summary);
        for (const w of res.warnings) {
          writeLine(stderr, `Warning: ${w}`);
        }
      }
      return 0;
    }

    case 'watch': {
      const config = loadConfig(overrides);
      const debounceSec = parseOptionalPositiveInt(
        getStringOption(values, 'debounce'),
        '--debounce',
      );
      const maxWaitSec = parseOptionalPositiveInt(
        getStringOption(values, 'max-wait'),
        '--max-wait',
      );
      const rawLogFile = getStringOption(values, 'log-file');
      const logFile = rawLogFile ? path.resolve(expandHome(rawLogFile)) : undefined;
      const pushOpt = getBooleanOption(values, 'push');
      const agents = parseAgentsList(getStringOption(values, 'agents'));

      const handle = startWatchDaemon(config, {
        debounceMs: debounceSec !== undefined ? debounceSec * 1000 : undefined,
        maxWaitMs: maxWaitSec !== undefined ? maxWaitSec * 1000 : undefined,
        push: pushOpt,
        agents,
        logFile,
        onEvent: (ev) => {
          if (jsonOutput) {
            writeLine(stdout, JSON.stringify(ev));
            return;
          }
          const prefix = `[${ev.timestamp}] [session-dock watch]`;
          if (ev.type === 'started') {
            writeLine(
              stdout,
              `${prefix} Watching ${ev.watchedPaths?.length ?? 0} folder(s) for ${config.vaultDir} (push=${pushOpt ?? config.watch.push}). Press Ctrl+C to stop.`,
            );
          } else if (ev.type === 'sync_complete' && ev.result) {
            writeLine(stdout, `${prefix} ${ev.result.summary}`);
            for (const w of ev.result.warnings) {
              writeLine(stderr, `${prefix} Warning: ${w}`);
            }
          } else if (ev.type === 'sync_error') {
            writeLine(stderr, `${prefix} Sync error: ${ev.error ?? 'unknown error'}`);
          } else if (ev.type === 'warning' && ev.message) {
            writeLine(stderr, `${prefix} Warning: ${ev.message}`);
          } else if (ev.type === 'stopped') {
            writeLine(stdout, `${prefix} Stopped gracefully.`);
          }
        },
      });

      await waitForShutdownSignal(async () => {
        await handle.close();
      }, options.signal);
      return 0;
    }

    case 'list': {
      const vaultDir = resolveVaultDir(overrides);
      const limit = parseOptionalPositiveInt(getStringOption(values, 'limit'), '--limit') ?? 30;
      const offset = parseOptionalNonNegativeInt(getStringOption(values, 'offset'), '--offset') ?? 0;
      const paged = listSessionsPaged(vaultDir, {
        agent: getStringOption(values, 'agent'),
        machine: getStringOption(values, 'machine'),
        project: getStringOption(values, 'project'),
        since: getStringOption(values, 'since'),
        limit,
        offset,
      });
      if (jsonOutput) {
        writeLine(
          stdout,
          JSON.stringify(
            {
              vaultDir,
              total: paged.total,
              offset,
              limit,
              sessions: paged.sessions,
              facets: paged.facets,
            },
            null,
            2,
          ),
        );
      } else if (paged.sessions.length === 0) {
        writeLine(stdout, `No sessions found in ${vaultDir}`);
      } else {
        for (const s of paged.sessions) {
          const shortId = String(s.id || '').slice(0, 14);
          const date = String(s.updated_at || s.created_at || '').slice(0, 10);
          writeLine(
            stdout,
            `[${s.agent}] ${shortId} | ${date} | ${s.machine || '-'} | ${s.title || '(Untitled)'} (${s.turn_count ?? 0} turns)`,
          );
        }
      }
      return 0;
    }

    case 'search': {
      const query = positionals.slice(1).join(' ').trim();
      if (!query) {
        throw new Error('Usage: session-dock search <query>');
      }
      const vaultDir = resolveVaultDir(overrides);
      const limit = parseOptionalPositiveInt(getStringOption(values, 'limit'), '--limit') ?? 20;
      const offset = parseOptionalNonNegativeInt(getStringOption(values, 'offset'), '--offset') ?? 0;
      const paged = searchSessionsPaged(vaultDir, {
        query,
        agent: getStringOption(values, 'agent'),
        machine: getStringOption(values, 'machine'),
        project: getStringOption(values, 'project'),
        since: getStringOption(values, 'since'),
        limit,
        offset,
      });
      if (jsonOutput) {
        writeLine(
          stdout,
          JSON.stringify(
            {
              vaultDir,
              query,
              total: paged.total,
              offset,
              limit,
              results: paged.results,
              facets: paged.facets,
            },
            null,
            2,
          ),
        );
      } else if (paged.results.length === 0) {
        writeLine(stdout, `No matching sessions for "${query}".`);
      } else {
        for (const r of paged.results) {
          const shortId = String(r.id || '').slice(0, 14);
          writeLine(
            stdout,
            `[${r.agent}] ${shortId} (score ${r.score}) | ${r.title || '(Untitled)'}\n  ${r.snippet || ''}`,
          );
        }
      }
      return 0;
    }

    case 'show': {
      const id = positionals[1];
      if (!id) {
        throw new Error(
          'Usage: session-dock show <id-or-prefix> [--agent <name>] [--mode resume_pack|compact|full|json]',
        );
      }
      const vaultDir = resolveVaultDir(overrides);
      const rawMode = getStringOption(values, 'mode') || 'resume_pack';
      if (!VALID_SHOW_MODES.has(rawMode as ReadSessionMode)) {
        throw new Error(
          `Invalid --mode "${rawMode}". Expected one of: resume_pack, compact, full, json.`,
        );
      }
      const mode = rawMode as ReadSessionMode;
      const maxChars = parseOptionalPositiveInt(
        getStringOption(values, 'max-chars'),
        '--max-chars',
      );
      const res = readSession(vaultDir, id, {
        agent: getStringOption(values, 'agent'),
        mode,
        ...(maxChars !== undefined ? { maxChars } : {}),
      });
      if (jsonOutput) {
        writeLine(
          stdout,
          JSON.stringify(
            {
              meta: res.meta,
              mode: res.mode,
              relPath: res.relPath,
              content: res.content,
            },
            null,
            2,
          ),
        );
      } else {
        stdout.write(res.content);
        if (!res.content.endsWith('\n')) {
          stdout.write('\n');
        }
      }
      return 0;
    }

    case 'migrate-md': {
      const vaultDir = resolveVaultDir(overrides);
      const removeLegacy = Boolean(getBooleanOption(values, 'remove-legacy'));
      const res = migrateLegacyMarkdown(vaultDir, { removeLegacy });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify({ vaultDir, ...res }, null, 2));
      } else {
        writeLine(
          stdout,
          `Migrated / 迁移完成: ${res.migrated} converted, ${res.skipped} skipped, ${res.removed} legacy .md removed (scanned ${res.scanned}).`,
        );
        for (const errMsg of res.errors) {
          writeLine(stderr, `Error: ${errMsg}`);
        }
      }
      return 0;
    }

    case 'prune': {
      const vaultDir = resolveVaultDir(overrides);
      const agent = getStringOption(values, 'agent') || 'antigravity';
      const dryRun = Boolean(getBooleanOption(values, 'dry-run'));
      const res = pruneSubagentNoise(vaultDir, { agent, dryRun });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify({ vaultDir, agent, ...res }, null, 2));
      } else if (dryRun) {
        writeLine(
          stdout,
          `[dry-run] Found ${res.matched} subagent/noise session(s) across ${res.scanned} scanned file(s) for agent="${agent}" (pass without --dry-run to remove).`,
        );
        for (const rel of res.files) {
          writeLine(stdout, `  - ${rel}`);
        }
      } else {
        writeLine(
          stdout,
          `Pruned / 已清理: removed ${res.removed} of ${res.matched} matched noise session(s) across ${res.scanned} scanned file(s) for agent="${agent}".`,
        );
      }
      return 0;
    }

    case 'clean-dsh': {
      const vaultDir = resolveVaultDir(overrides);
      const dryRun = Boolean(getBooleanOption(values, 'dry-run'));
      const res = dryRun
        ? cleanDshSessionsInVault(vaultDir, { dryRun: true })
        : await withFileLock(path.join(vaultDir, '.local', 'sync.lock'), () =>
            cleanDshSessionsInVault(vaultDir, { dryRun: false }),
          );
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify({ vaultDir, ...res }, null, 2));
      } else if (dryRun) {
        writeLine(
          stdout,
          `[dry-run] Matched ${res.matched} DSH session(s) across ${res.scanned} scanned file(s); turns: ${res.turnsBefore} -> ${res.turnsAfter} (pass without --dry-run to rewrite).`,
        );
        for (const rel of res.files) {
          writeLine(stdout, `  - ${rel}`);
        }
      } else {
        writeLine(
          stdout,
          `Cleaned DSH / 已清洗 DSH: updated ${res.cleaned} of ${res.matched} matched session(s) across ${res.scanned} scanned file(s); turns: ${res.turnsBefore} -> ${res.turnsAfter}.`,
        );
      }
      return 0;
    }

    case 'serve': {
      const vaultDir = resolveVaultDir(overrides);
      const port = parseOptionalPort(getStringOption(values, 'port')) ?? 4789;
      const host = getStringOption(values, 'host') || '127.0.0.1';
      const { server, url, port: actualPort } = await startViewerServer({
        port,
        host,
        vaultDir,
        configOverrides: overrides,
      });

      if (jsonOutput) {
        writeLine(stdout, JSON.stringify({ url, host, port: actualPort, vaultDir }));
      } else {
        writeLine(stdout, `SessionDock Workbench running at / 本地工作台已启动: ${url}`);
      }

      await waitForShutdownSignal(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
          }),
        options.signal,
      );
      return 0;
    }

    case 'mcp': {
      await startMcpServer({ configOverrides: overrides });
      return 0;
    }

    case 'setup-mcp': {
      const explicitVaultDir = getStringOption(values, 'vault');
      const res = runSetupMcp({
        vaultDir: explicitVaultDir,
        projectRoot: PROJECT_ROOT,
        apply: Boolean(getBooleanOption(values, 'apply')),
        targetPath: getStringOption(values, 'target'),
        usePathNode: Boolean(getBooleanOption(values, 'use-path-node')),
      });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify(res, null, 2));
      } else {
        if (res.applied) {
          writeLine(stdout, `Applied Antigravity MCP config / 已写入配置: ${res.targetPath}`);
          if (res.backupPath) {
            writeLine(stdout, `Backup saved / 原配置已备份至: ${res.backupPath}`);
          }
        } else {
          writeLine(stdout, `Dry-run preview (pass --apply to write ${res.targetPath}):`);
        }
        writeLine(stdout, '\n--- Antigravity JSON ---');
        writeLine(stdout, res.snippets.antigravity.json);
        writeLine(stdout, '\n--- Claude Code MCP ---');
        writeLine(stdout, res.snippets.claude.command);
        writeLine(stdout, '\n--- Claude Code Stop Hook (~/.claude/settings.json) ---');
        writeLine(stdout, res.snippets.claudeHook.json);
        writeLine(stdout, '\n--- Codex TOML ---');
        writeLine(stdout, res.snippets.codex.toml);
        writeLine(stdout, `\n--- DSH ---\n${res.snippets.dshGuide}`);
      }
      return 0;
    }

    case 'dsh-relay': {
      const sub = positionals[1];
      const dshDir = getStringOption(values, 'dsh-dir') || '~/.dsh';

      if (!sub || sub === 'list') {
        const sessions = listDshSessions(dshDir);
        if (jsonOutput) {
          writeLine(stdout, JSON.stringify({ dshDir, total: sessions.length, sessions }, null, 2));
        } else if (sessions.length === 0) {
          writeLine(stdout, `No DSH sessions found in ${dshDir}`);
        } else {
          for (const s of sessions) {
            writeLine(stdout, `${s.id} | ${s.workspaceSlug} | ${s.files.join(', ')} | ${s.mtime}`);
          }
        }
        return 0;
      }

      if (sub === 'pack') {
        const sessionId = positionals[2];
        if (!sessionId) {
          throw new Error(
            'Usage: session-dock dsh-relay pack <session-id> [--passphrase <key>] (or set SESSION_DOCK_RELAY_KEY)',
          );
        }
        const config = loadConfig(overrides);
        const res = packDshSession(dshDir, sessionId, config.vaultDir, {
          passphrase: getStringOption(values, 'passphrase'),
          passphraseEnv: config.relay.passphraseEnv,
        });
        if (jsonOutput) {
          writeLine(stdout, JSON.stringify(res, null, 2));
        } else {
          const modeLabel = res.encrypted ? 'encrypted (Argon2id + AES-256-GCM)' : 'plaintext';
          writeLine(
            stdout,
            `Packed DSH session ${res.sessionId} [${modeLabel}] -> ${res.bundlePath} (${res.filesCopied.length} files)`,
          );
          for (const w of res.warnings) {
            writeLine(stderr, `Warning: ${w}`);
          }
        }
        return 0;
      }

      if (sub === 'unpack') {
        const sessionId = positionals[2];
        if (!sessionId) {
          throw new Error(
            'Usage: session-dock dsh-relay unpack <session-id> [--passphrase <key>] [--workspace <slug>] [--force]',
          );
        }
        const config = loadConfig(overrides);
        const res = unpackDshSession(config.vaultDir, sessionId, dshDir, {
          targetWorkspaceSlug: getStringOption(values, 'workspace'),
          force: Boolean(getBooleanOption(values, 'force')),
          passphrase: getStringOption(values, 'passphrase'),
          passphraseEnv: config.relay.passphraseEnv,
        });
        if (jsonOutput) {
          writeLine(stdout, JSON.stringify(res, null, 2));
        } else {
          const modeLabel = res.encrypted ? 'decrypted' : 'plaintext';
          writeLine(
            stdout,
            `Unpacked DSH session ${res.sessionId} [${modeLabel}] -> ${res.targetDir} (${res.filesRestored.length} files)`,
          );
        }
        return 0;
      }

      if (sub === 'clean') {
        const sessionId = positionals[2];
        const all = Boolean(getBooleanOption(values, 'all'));
        if (!sessionId && !all) {
          throw new Error('Usage: session-dock dsh-relay clean <session-id> | --all');
        }
        const vaultDir = resolveVaultDir(overrides);
        const res = cleanDshRelay(vaultDir, { sessionId, all });
        if (jsonOutput) {
          writeLine(stdout, JSON.stringify({ vaultDir, ...res }, null, 2));
        } else if (res.count === 0) {
          writeLine(stdout, 'No matching DSH relay bundles found to clean.');
        } else {
          writeLine(
            stdout,
            `Cleaned ${res.count} DSH relay bundle(s) / 已清理中转包: ${res.removed.join(', ')}`,
          );
        }
        return 0;
      }

      throw new Error(
        `Unknown dsh-relay subcommand "${sub}". Expected list, pack, unpack, or clean.`,
      );
    }

    default:
      throw new Error(`Unknown command "${command}". Run "session-dock --help" for usage.`);
  }
}
