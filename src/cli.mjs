import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectAllSessions } from './adapters/registry.mjs';
import { loadConfig, resolveVaultDir } from './config.mjs';
import { startMcpServer } from './mcp/server.mjs';
import { runSetupMcp } from './setup-mcp.mjs';
import {
  listSessions,
  readSession,
  rebuildIndex,
  searchSessions,
  writeSessionsToVault,
} from './vault/store.mjs';
import { initVault, syncVault } from './vault/sync.mjs';
import {
  checkDshRunning,
  listDshSessions,
  packDshSession,
  unpackDshSession,
} from './vault/dsh-relay.mjs';
import { startViewerServer } from './viewer/server.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const VALUE_FLAGS = new Set([
  '--vault',
  '--config',
  '--machine',
  '--remote',
  '--agents',
  '--agent',
  '--project',
  '--since',
  '--limit',
  '--mode',
  '--max-chars',
  '--port',
  '--host',
  '--target',
  '--message',
  '--dsh-dir',
  '--workspace',
]);

const BOOLEAN_FLAGS = new Set([
  '--help',
  '-h',
  '--json',
  '--no-redact',
  '--no-pull',
  '--no-export',
  '--push',
  '--apply',
  '--force',
]);

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=');
      const name = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags[name] = val;
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${token}`);
      }
      flags[token] = argv[i + 1];
      i += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      flags[token] = true;
      continue;
    }

    if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`);
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

export function formatHelpText() {
  return [
    'agent-vault — Cross-machine & Cross-agent AI Session Memory Vault (跨电脑 / 跨 Agent 记忆库)',
    '',
    'Usage / 用法:',
    '  agent-vault <command> [options]',
    '',
    'Commands / 命令:',
    '  init                    Initialize vault directory, index, Git repo & config (初始化记忆库与 Git)',
    '  export                  Export local agent sessions to the vault without Git sync (仅导出本地会话)',
    '  sync                    Pull (rebase), export local sessions, rebuild index, commit & optional push (全量同步)',
    '  list                    List sessions in the vault (列出记忆库会话)',
    '  search <query>          Search sessions by keyword across metadata & content (全文检索会话)',
    '  show <id>               Show a session by ID or unique prefix (查看会话内容 / Resume Pack)',
    '  serve                   Start local offline web viewer UI (启动本地 Web 查看器)',
    '  mcp                     Start stdio JSON-RPC 2.0 MCP server (启动 MCP 服务)',
    '  setup-mcp               Preview or apply Antigravity/Claude/Codex MCP config (配置 MCP 客户端)',
    '  dsh-relay <subcommand>  Relay native DSH sessions: list | pack <id> | unpack <id> (DSH 原生会话中转)',
    '  --help, -h              Show this help message (显示帮助)',
    '',
    'Common Options / 常用参数:',
    '  --vault <dir>           Override vault directory (覆盖记忆库目录)',
    '  --config <path>         Override config file path (覆盖配置文件路径)',
    '  --machine <name>        Override machine name (覆盖当前机器名)',
    '  --json                  Output machine-readable JSON (输出 JSON 格式)',
    '',
    'Command Options / 子命令参数:',
    '  init:       --remote <url>',
    '  export:     --agents <a,b> --since <iso> --limit <n> --no-redact',
    '  sync:       --no-pull --no-export --push --agents <a,b> --message <msg>',
    '  list:       --agent <name> --machine <name> --project <text> --limit <n>',
    '  search:     --agent <name> --machine <name> --project <text> --limit <n>',
    '  show:       --mode <resume_pack|compact|full> --max-chars <n>',
    '  serve:      --port <n> --host <addr>',
    '  setup-mcp:  --apply --target <path>',
    '  dsh-relay:  list | pack <id> | unpack <id> [--dsh-dir <dir>] [--workspace <slug>] [--force]',
    '',
  ].join('\n');
}

function buildConfigOverrides(flags) {
  const overrides = {};
  if (flags['--config']) overrides.configPath = flags['--config'];
  if (flags['--vault']) overrides.vaultDir = flags['--vault'];
  if (flags['--machine']) overrides.machine = flags['--machine'];
  if (flags['--no-redact']) overrides.redactSecrets = false;
  return overrides;
}

function parseOptionalInt(val, label) {
  if (val === undefined) return undefined;
  const num = Number.parseInt(String(val), 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid positive integer for ${label}: "${val}"`);
  }
  return num;
}

function parseAgentsList(val) {
  if (!val) return undefined;
  const list = String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function writeLine(stream, text = '') {
  stream.write(`${text}\n`);
}

/**
 * Run the agent-vault CLI with the given argument vector and output streams.
 */
export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const { positionals, flags } = parseCliArgs(argv);
  const command = positionals[0];

  if (flags['--help'] || flags['-h'] || !command || command === 'help') {
    stdout.write(formatHelpText());
    return 0;
  }

  const overrides = buildConfigOverrides(flags);
  const jsonOutput = Boolean(flags['--json']);

  switch (command) {
    case 'init': {
      const vaultDir = flags['--vault'] || resolveVaultDir(overrides);
      const res = await initVault(vaultDir, {
        remoteUrl: flags['--remote'],
        machine: flags['--machine'],
        configPath: flags['--config'],
      });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify(res, null, 2));
      } else {
        writeLine(stdout, `Vault initialized / 记忆库初始化完成: ${res.vaultDir}`);
        writeLine(stdout, `Git repo: ${res.gitInitialized ? 'ready' : 'not initialized'}${res.remoteUrl ? ` | origin: ${res.remoteUrl}` : ''}`);
        writeLine(stdout, `Config saved: ${res.configPath}`);
      }
      return 0;
    }

    case 'export': {
      const config = loadConfig(overrides);
      const agents = parseAgentsList(flags['--agents']);
      const limit = parseOptionalInt(flags['--limit'], '--limit');
      const collected = await collectAllSessions(config, {
        agents,
        since: flags['--since'],
        limit,
      });
      const writeRes = writeSessionsToVault(config.vaultDir, collected.sessions, {
        redact: config.redactSecrets !== false,
      });
      const indexRes = rebuildIndex(config.vaultDir);
      const result = {
        vaultDir: config.vaultDir,
        ...writeRes,
        indexed: indexRes.count,
        agents: indexRes.agents,
        warnings: collected.warnings,
      };
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify(result, null, 2));
      } else {
        writeLine(
          stdout,
          `Exported / 已导出: ${writeRes.written} new, ${writeRes.updated} updated, ${writeRes.unchanged} unchanged, ${writeRes.skipped} skipped (total indexed: ${indexRes.count}).`,
        );
        for (const w of collected.warnings) {
          writeLine(stderr, `Warning: ${w}`);
        }
      }
      return 0;
    }

    case 'sync': {
      const config = loadConfig(overrides);
      const res = await syncVault(config, {
        pull: !flags['--no-pull'],
        exportLocal: !flags['--no-export'],
        push: Boolean(flags['--push']),
        agents: parseAgentsList(flags['--agents']),
        commitMessage: flags['--message'],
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

    case 'list': {
      const vaultDir = resolveVaultDir(overrides);
      const limit = parseOptionalInt(flags['--limit'], '--limit') ?? 30;
      const sessions = listSessions(vaultDir, {
        agent: flags['--agent'],
        machine: flags['--machine'],
        project: flags['--project'],
        limit,
      });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify({ vaultDir, total: sessions.length, sessions }, null, 2));
      } else if (sessions.length === 0) {
        writeLine(stdout, `No sessions found in ${vaultDir}`);
      } else {
        for (const s of sessions) {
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
        throw new Error('Usage: agent-vault search <query>');
      }
      const vaultDir = resolveVaultDir(overrides);
      const limit = parseOptionalInt(flags['--limit'], '--limit') ?? 20;
      const results = searchSessions(vaultDir, {
        query,
        agent: flags['--agent'],
        machine: flags['--machine'],
        project: flags['--project'],
        limit,
      });
      if (jsonOutput) {
        writeLine(stdout, JSON.stringify({ vaultDir, query, total: results.length, results }, null, 2));
      } else if (results.length === 0) {
        writeLine(stdout, `No matching sessions for "${query}".`);
      } else {
        for (const r of results) {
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
        throw new Error('Usage: agent-vault show <id-or-prefix> [--mode resume_pack|compact|full]');
      }
      const vaultDir = resolveVaultDir(overrides);
      const mode = flags['--mode'] || 'resume_pack';
      const maxChars = parseOptionalInt(flags['--max-chars'], '--max-chars');
      const res = readSession(vaultDir, id, {
        mode,
        ...(maxChars ? { maxChars } : {}),
      });
      if (jsonOutput) {
        writeLine(
          stdout,
          JSON.stringify(
            { meta: res.meta, mode: res.mode, relPath: res.relPath, content: res.content },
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

    case 'serve': {
      const vaultDir = resolveVaultDir(overrides);
      const port = parseOptionalInt(flags['--port'], '--port') ?? 4789;
      const host = flags['--host'] || '127.0.0.1';
      const { url } = await startViewerServer({
        port,
        host,
        vaultDir,
        configOverrides: overrides,
      });
      writeLine(stdout, `Agent Vault Viewer running at / 查看器已启动: ${url}`);
      return 0;
    }

    case 'mcp': {
      await startMcpServer({ configOverrides: overrides });
      return 0;
    }

    case 'setup-mcp': {
      const vaultDir = resolveVaultDir(overrides);
      const res = runSetupMcp({
        vaultDir,
        projectRoot: PROJECT_ROOT,
        apply: Boolean(flags['--apply']),
        targetPath: flags['--target'],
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
        writeLine(stdout, '\n--- Claude Code ---');
        writeLine(stdout, res.snippets.claude.command);
        writeLine(stdout, '\n--- Codex TOML ---');
        writeLine(stdout, res.snippets.codex.toml);
        writeLine(stdout, `\n--- DSH ---\n${res.snippets.dshGuide}`);
      }
      return 0;
    }

    case 'dsh-relay': {
      const sub = positionals[1];
      const dshDir = flags['--dsh-dir'] || '~/.dsh';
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
          throw new Error('Usage: agent-vault dsh-relay pack <session-id>');
        }
        const vaultDir = resolveVaultDir(overrides);
        const res = packDshSession(dshDir, sessionId, vaultDir);
        if (jsonOutput) {
          writeLine(stdout, JSON.stringify(res, null, 2));
        } else {
          writeLine(
            stdout,
            `Packed DSH session ${res.sessionId} -> ${res.bundleDir} (${res.filesCopied.length} files)`,
          );
        }
        return 0;
      }

      if (sub === 'unpack') {
        const sessionId = positionals[2];
        if (!sessionId) {
          throw new Error('Usage: agent-vault dsh-relay unpack <session-id> [--workspace <slug>] [--force]');
        }
        const vaultDir = resolveVaultDir(overrides);
        const runningStatus = checkDshRunning();
        const res = unpackDshSession(vaultDir, sessionId, dshDir, {
          targetWorkspaceSlug: flags['--workspace'],
          force: Boolean(flags['--force']),
        });
        if (jsonOutput) {
          writeLine(stdout, JSON.stringify({ ...res, dshProcess: runningStatus }, null, 2));
        } else {
          writeLine(
            stdout,
            `Unpacked DSH session ${res.sessionId} -> ${res.targetDir} (${res.filesRestored.length} files)`,
          );
        }
        return 0;
      }

      throw new Error(`Unknown dsh-relay subcommand "${sub}". Expected list, pack, or unpack.`);
    }

    default:
      throw new Error(`Unknown command "${command}". Run "agent-vault --help" for usage.`);
  }
}
