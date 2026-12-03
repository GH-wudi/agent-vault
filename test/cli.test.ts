/**
 * SessionDock CLI 参数解析与命令执行测试套件 (`test/cli.test.ts`)
 *
 * 覆盖范围：
 * 1. `parseCliArgs`（基于 `util.parseArgs`）：`--no-push`、`--push=false`（安全解析为 false）、
 *    `--push=true`、非法布尔值拒绝、未知参数严格报错、`--` 透传；
 * 2. CLI 子命令端到端测试：`init`、`export`（增量缓存 + `--full`）、`list`（`--since`/`--offset`）、
 *    `search`（`--since`/`--offset`）、`show`（`--agent` 消歧 + 4 种 mode）、`migrate-md`（含 `--remove-legacy`）、
 *    `serve --port 0`（含 `AbortSignal` 优雅关闭）、`setup-mcp`（键名 `'session-dock'`）、`dsh-relay`（`list` / `pack` / `unpack` / `clean`）；
 * 3. 真实子进程调用 `bin/session-dock.ts --help`。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { parseCliArgs, runCli } from '../src/cli.ts';
import { sessionToMarkdown } from '../src/utils/markdown.ts';
import { writeSessionsToVault } from '../src/vault/store.ts';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'session-dock.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureStream(): { stream: PassThrough; text: () => string } {
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  });
  return {
    stream,
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('SessionDock CLI Parser & Commands (v0.2.0)', () => {
  test('parseCliArgs handles --no-push, --push=false safely, rejects invalid booleans and unknown flags', () => {
    const parsed = parseCliArgs([
      'search',
      'zstd',
      'frame',
      '--vault=C:\\Temp\\SessionDock',
      '--limit',
      '5',
      '--offset',
      '10',
      '--json',
    ]);
    assert.deepEqual(parsed.positionals, ['search', 'zstd', 'frame']);
    assert.equal(parsed.values.vault, 'C:\\Temp\\SessionDock');
    assert.equal(parsed.values.limit, '5');
    assert.equal(parsed.values.offset, '10');
    assert.equal(parsed.values.json, true);

    const noPush = parseCliArgs(['sync', '--no-push', '--no-pull', '--no-export']);
    assert.equal(noPush.values.push, false);
    assert.equal(noPush.values.pull, false);
    assert.equal(noPush.values.export, false);

    const pushEqFalse = parseCliArgs(['sync', '--push=false', '--redact=false']);
    assert.equal(pushEqFalse.values.push, false);
    assert.equal(pushEqFalse.values.redact, false);

    const pushEqTrue = parseCliArgs(['sync', '--push=true']);
    assert.equal(pushEqTrue.values.push, true);

    const watchLog = parseCliArgs([
      'watch',
      '--log-file',
      '~/.session-dock/watch.log',
      '--debounce',
      '30',
      '--no-push',
    ]);
    assert.equal(watchLog.values['log-file'], '~/.session-dock/watch.log');
    assert.equal(watchLog.values.debounce, '30');
    assert.equal(watchLog.values.push, false);

    const pruneDry = parseCliArgs(['prune', '--agent', 'antigravity', '--dry-run', '--json']);
    assert.equal(pruneDry.values.agent, 'antigravity');
    assert.equal(pruneDry.values['dry-run'], true);
    assert.equal(pruneDry.values.json, true);

    const pruneNotDry = parseCliArgs(['prune', '--dry-run=false']);
    assert.equal(pruneNotDry.values['dry-run'], false);

    assert.throws(() => parseCliArgs(['sync', '--push=maybe']), /Invalid boolean value/i);
    assert.throws(() => parseCliArgs(['sync', '--unknown-option']), /Unknown option/i);

    const afterSep = parseCliArgs(['search', '--', '--push=false']);
    assert.deepEqual(afterSep.positionals, ['search', '--push=false']);
  });

  test('CLI init, export (--full), list, search, show (--agent), migrate-md, and setup-mcp work end-to-end', async (t) => {
    const root = makeTempDir('sd-cli-e2e-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const vaultDir = path.join(root, 'vault');
    const configPath = path.join(root, 'config.json');
    const claudeDir = path.join(root, 'claude-src');
    fs.mkdirSync(claudeDir, { recursive: true });

    const helpOut = captureStream();
    const helpCode = await runCli(['--help'], {
      stdout: helpOut.stream,
      stderr: captureStream().stream,
    });
    assert.equal(helpCode, 0);
    assert.match(helpOut.text(), /session-dock v0\.2\.0/);
    assert.match(helpOut.text(), /SESSION_DOCK_RELAY_KEY/);
    assert.match(helpOut.text(), /migrate-md/);
    assert.match(helpOut.text(), /watch/);

    const initOut = captureStream();
    const initCode = await runCli(
      ['init', '--vault', vaultDir, '--config', configPath, '--machine', 'CLI-PC', '--json'],
      { stdout: initOut.stream, stderr: captureStream().stream },
    );
    assert.equal(initCode, 0);
    const initJson = JSON.parse(initOut.text()) as { vaultDir: string; gitInitialized: boolean };
    assert.equal(initJson.vaultDir, path.resolve(vaultDir));
    assert.equal(initJson.gitInitialized, true);

    const cfgObj = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      agents: Record<string, { enabled: boolean; paths: string[] }>;
    };
    cfgObj.agents.antigravity = { enabled: false, paths: [] };
    cfgObj.agents.dsh = { enabled: false, paths: [] };
    cfgObj.agents.codex = { enabled: false, paths: [] };
    cfgObj.agents.claude = { enabled: true, paths: [claudeDir] };
    fs.writeFileSync(configPath, JSON.stringify(cfgObj, null, 2), 'utf8');

    fs.writeFileSync(
      path.join(claudeDir, 'exp-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'cli-export-001',
          cwd: 'D:/Code/cli-demo',
          timestamp: '2026-11-29T10:00:00.000Z',
          message: { role: 'user', content: 'Hello CLI incremental export test' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'cli-export-001',
          cwd: 'D:/Code/cli-demo',
          timestamp: '2026-11-29T10:05:00.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Exported via CLI successfully.' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const exp1Out = captureStream();
    await runCli(['export', '--vault', vaultDir, '--config', configPath, '--json'], {
      stdout: exp1Out.stream,
      stderr: captureStream().stream,
    });
    const exp1 = JSON.parse(exp1Out.text()) as { written: number; indexed: number };
    assert.equal(exp1.written, 1);
    assert.equal(exp1.indexed, 1);

    const exp2Out = captureStream();
    await runCli(['export', '--vault', vaultDir, '--config', configPath, '--json'], {
      stdout: exp2Out.stream,
      stderr: captureStream().stream,
    });
    const exp2 = JSON.parse(exp2Out.text()) as { written: number; skippedUnchanged: number };
    assert.equal(exp2.written, 0);
    assert.equal(exp2.skippedUnchanged >= 1, true);

    const expFullOut = captureStream();
    await runCli(['export', '--vault', vaultDir, '--config', configPath, '--full', '--json'], {
      stdout: expFullOut.stream,
      stderr: captureStream().stream,
    });
    const expFull = JSON.parse(expFullOut.text()) as { unchanged: number; skippedUnchanged: number };
    assert.equal(expFull.skippedUnchanged, 0);
    assert.equal(expFull.unchanged, 1);

    writeSessionsToVault(vaultDir, [
      {
        id: 'dup-cli-id',
        agent: 'antigravity',
        title: 'Antigravity CLI Dup',
        machine: 'PC-1',
        project: 'D:/Code/proj-a',
        createdAt: '2026-11-30T08:00:00.000Z',
        updatedAt: '2026-11-30T08:10:00.000Z',
        turns: [{ role: 'user', timestamp: '', text: 'Unique antigravity CLI content' }],
      },
      {
        id: 'dup-cli-id',
        agent: 'codex',
        title: 'Codex CLI Dup',
        machine: 'PC-2',
        project: 'D:/Code/proj-b',
        createdAt: '2026-11-30T09:00:00.000Z',
        updatedAt: '2026-11-30T09:10:00.000Z',
        turns: [{ role: 'user', timestamp: '', text: 'Unique codex CLI content' }],
      },
    ]);

    const listOut = captureStream();
    await runCli(
      [
        'list',
        '--vault',
        vaultDir,
        '--config',
        configPath,
        '--since',
        '2026-11-30T00:00:00.000Z',
        '--limit',
        '1',
        '--offset',
        '1',
        '--json',
      ],
      { stdout: listOut.stream, stderr: captureStream().stream },
    );
    const listed = JSON.parse(listOut.text()) as {
      total: number;
      offset: number;
      sessions: Array<{ id: string }>;
    };
    assert.equal(listed.total, 2);
    assert.equal(listed.offset, 1);
    assert.equal(listed.sessions.length, 1);

    const searchOut = captureStream();
    await runCli(
      [
        'search',
        'Unique',
        '--vault',
        vaultDir,
        '--config',
        configPath,
        '--limit',
        '1',
        '--offset',
        '0',
        '--json',
      ],
      { stdout: searchOut.stream, stderr: captureStream().stream },
    );
    const searched = JSON.parse(searchOut.text()) as { total: number; results: unknown[] };
    assert.equal(searched.total, 2);
    assert.equal(searched.results.length, 1);

    await assert.rejects(
      () =>
        runCli(['show', 'dup-cli-id', '--vault', vaultDir, '--config', configPath], {
          stdout: captureStream().stream,
          stderr: captureStream().stream,
        }),
      /Ambiguous/i,
    );

    const showOut = captureStream();
    await runCli(
      [
        'show',
        'dup-cli-id',
        '--agent',
        'codex',
        '--mode',
        'full',
        '--vault',
        vaultDir,
        '--config',
        configPath,
      ],
      { stdout: showOut.stream, stderr: captureStream().stream },
    );
    assert.match(showOut.text(), /Unique codex CLI content/);

    const legacyDir = path.join(vaultDir, 'sessions', 'dsh');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyMdPath = path.join(legacyDir, '2026-11-20_legacy-md-001.md');
    fs.writeFileSync(
      legacyMdPath,
      sessionToMarkdown({
        id: 'legacy-md-001',
        agent: 'dsh',
        title: 'Legacy Markdown Session',
        machine: 'OLD-PC',
        project: 'D:/Code/legacy',
        createdAt: '2026-11-20T10:00:00.000Z',
        updatedAt: '2026-11-20T10:30:00.000Z',
        turns: [{ role: 'user', timestamp: '2026-11-20T10:00:00.000Z', text: 'Migrate me!' }],
      }),
      'utf8',
    );

    const migOut = captureStream();
    await runCli(
      ['migrate-md', '--remove-legacy', '--vault', vaultDir, '--config', configPath, '--json'],
      { stdout: migOut.stream, stderr: captureStream().stream },
    );
    const migJson = JSON.parse(migOut.text()) as {
      scanned: number;
      migrated: number;
      removed: number;
    };
    assert.equal(migJson.scanned, 1);
    assert.equal(migJson.migrated, 1);
    assert.equal(migJson.removed, 1);
    assert.equal(fs.existsSync(legacyMdPath), false);

    const setupDefaultOut = captureStream();
    await runCli(['setup-mcp', '--config', configPath, '--use-path-node', '--json'], {
      stdout: setupDefaultOut.stream,
      stderr: captureStream().stream,
    });
    const setupDefaultJson = JSON.parse(setupDefaultOut.text()) as {
      applied: boolean;
      snippets: {
        antigravity: {
          serverName: string;
          mcpServers: Record<string, { command: string; args: string[] }>;
        };
        claudeHook: { command: string };
      };
    };
    assert.equal(setupDefaultJson.applied, false);
    assert.equal(setupDefaultJson.snippets.antigravity.serverName, 'session-dock');
    assert.equal(setupDefaultJson.snippets.antigravity.mcpServers['session-dock'].command, 'node');
    assert.equal(
      setupDefaultJson.snippets.antigravity.mcpServers['session-dock'].args.includes('--vault'),
      false,
    );
    assert.match(setupDefaultJson.snippets.claudeHook.command, /export --agents claude/);
  });

  test('CLI serve supports --port 0 and shuts down cleanly on AbortSignal', async (t) => {
    const root = makeTempDir('sd-cli-serve-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });

    const ac = new AbortController();
    const out = captureStream();

    const servePromise = runCli(
      ['serve', '--port', '0', '--host', '127.0.0.1', '--vault', vaultDir, '--json'],
      {
        stdout: out.stream,
        stderr: captureStream().stream,
        signal: ac.signal,
      },
    );

    let listenInfo: { url: string; port: number } | null = null;
    for (let i = 0; i < 50; i += 1) {
      const text = out.text().trim();
      if (text) {
        listenInfo = JSON.parse(text) as { url: string; port: number };
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.ok(listenInfo && listenInfo.port > 0, 'Expected serve --port 0 to bind a real port');
    const res = await fetch(`${listenInfo.url}/api/projects`);
    assert.equal(res.status, 200);

    ac.abort();
    const exitCode = await servePromise;
    assert.equal(exitCode, 0);
  });

  test('CLI dsh-relay supports list, encrypted pack/unpack, clean, and bin/session-dock.ts subprocess', async (t) => {
    const root = makeTempDir('sd-cli-relay-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const vaultDir = path.join(root, 'vault');
    const sourceDsh = path.join(root, 'dsh-src');
    const targetDsh = path.join(root, 'dsh-dst');
    const configPath = path.join(root, 'config.json');

    const sessId = 'session-cli-relay-01';
    const slug = '--D-Code-cli-relay--';
    const sessDir = path.join(sourceDsh, 'sessions', slug, sessId);
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from(`{"type":"session","id":"${sessId}"}\n`)),
    );

    const listOut = captureStream();
    await runCli(['dsh-relay', 'list', '--dsh-dir', sourceDsh, '--json'], {
      stdout: listOut.stream,
      stderr: captureStream().stream,
    });
    assert.equal(JSON.parse(listOut.text()).total, 1);

    const packOut = captureStream();
    await runCli(
      [
        'dsh-relay',
        'pack',
        'session-cli-relay',
        '--dsh-dir',
        sourceDsh,
        '--vault',
        vaultDir,
        '--config',
        configPath,
        '--passphrase',
        'test-relay-secret-2026',
        '--json',
      ],
      { stdout: packOut.stream, stderr: captureStream().stream },
    );
    const packed = JSON.parse(packOut.text()) as {
      sessionId: string;
      encrypted: boolean;
      bundlePath: string;
    };
    assert.equal(packed.sessionId, sessId);
    assert.equal(packed.encrypted, true);
    assert.ok(packed.bundlePath.endsWith('.enc.json'));

    const unpackOut = captureStream();
    await runCli(
      [
        'dsh-relay',
        'unpack',
        'session-cli-relay',
        '--dsh-dir',
        targetDsh,
        '--vault',
        vaultDir,
        '--config',
        configPath,
        '--passphrase',
        'test-relay-secret-2026',
        '--force',
        '--json',
      ],
      { stdout: unpackOut.stream, stderr: captureStream().stream },
    );
    const unpacked = JSON.parse(unpackOut.text()) as {
      sessionId: string;
      encrypted: boolean;
      filesRestored: string[];
    };
    assert.equal(unpacked.sessionId, sessId);
    assert.equal(unpacked.encrypted, true);
    assert.ok(unpacked.filesRestored.length >= 1);

    const cleanOut = captureStream();
    await runCli(
      ['dsh-relay', 'clean', sessId, '--vault', vaultDir, '--config', configPath, '--json'],
      { stdout: cleanOut.stream, stderr: captureStream().stream },
    );
    const cleaned = JSON.parse(cleanOut.text()) as { count: number };
    assert.equal(cleaned.count, 1);
    assert.equal(fs.existsSync(packed.bundlePath), false);

    // 真实子进程验证 bin/session-dock.ts --help
    const helpStdout = execFileSync(process.execPath, [CLI_BIN_PATH, '--help'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.match(helpStdout, /session-dock v0\.2\.0/);
    assert.match(helpStdout, /dsh-relay/);
    assert.match(helpStdout, /prune/);
    assert.match(helpStdout, /clean-dsh/);
    assert.match(helpStdout, /--log-file/);
  });

  test('CLI prune supports --dry-run preview and actual removal of zero-user UUID subagent noise', async (t) => {
    const root = makeTempDir('sd-cli-prune-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const vaultDir = path.join(root, 'vault');
    const configPath = path.join(root, 'config.json');
    const noiseId = '11111111-2222-3333-4444-555555555555';

    writeSessionsToVault(vaultDir, [
      {
        id: 'human-sess-001',
        agent: 'antigravity',
        title: 'Real Human Conversation',
        machine: 'PC-1',
        project: 'D:/Code/real-app',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:10:00.000Z',
        turns: [
          { role: 'user', timestamp: '2026-12-01T10:00:00.000Z', text: 'Please fix the bug.' },
          { role: 'assistant', timestamp: '2026-12-01T10:10:00.000Z', text: 'Fixed!' },
        ],
      },
      {
        id: noiseId,
        agent: 'antigravity',
        title: noiseId,
        machine: 'PC-1',
        project: '',
        createdAt: '2026-12-01T11:00:00.000Z',
        updatedAt: '2026-12-01T11:05:00.000Z',
        turns: [
          { role: 'assistant', timestamp: '2026-12-01T11:05:00.000Z', text: 'Swarm worker output' },
        ],
      },
    ]);

    // 1. --dry-run 仅预览不删除
    const dryOut = captureStream();
    const dryCode = await runCli(
      ['prune', '--agent', 'antigravity', '--dry-run', '--vault', vaultDir, '--config', configPath, '--json'],
      { stdout: dryOut.stream, stderr: captureStream().stream },
    );
    assert.equal(dryCode, 0);
    const dryJson = JSON.parse(dryOut.text()) as {
      scanned: number;
      matched: number;
      removed: number;
      dryRun: boolean;
      files: string[];
    };
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.scanned, 2);
    assert.equal(dryJson.matched, 1);
    assert.equal(dryJson.removed, 0);
    assert.equal(dryJson.files.length, 1);
    assert.equal(fs.existsSync(path.join(vaultDir, dryJson.files[0])), true);

    // 2. 实际执行 prune 清理噪音并更新 SQLite 索引
    const runOut = captureStream();
    const runCode = await runCli(
      ['prune', '--vault', vaultDir, '--config', configPath, '--json'],
      { stdout: runOut.stream, stderr: captureStream().stream },
    );
    assert.equal(runCode, 0);
    const runJson = JSON.parse(runOut.text()) as {
      matched: number;
      removed: number;
      dryRun: boolean;
      files: string[];
    };
    assert.equal(runJson.dryRun, false);
    assert.equal(runJson.matched, 1);
    assert.equal(runJson.removed, 1);
    assert.equal(fs.existsSync(path.join(vaultDir, runJson.files[0])), false);

    // 确认人类会话完好无损且 list 仅剩 1 条
    const listOut = captureStream();
    await runCli(['list', '--vault', vaultDir, '--config', configPath, '--json'], {
      stdout: listOut.stream,
      stderr: captureStream().stream,
    });
    const listed = JSON.parse(listOut.text()) as { total: number; sessions: Array<{ id: string }> };
    assert.equal(listed.total, 1);
    assert.equal(listed.sessions[0].id, 'human-sess-001');
  });

  test('CLI clean-dsh supports --dry-run preview and idempotent rewrite of dirty DSH vault JSONs', async (t) => {
    const root = makeTempDir('sd-cli-clean-dsh-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const vaultDir = path.join(root, 'vault');
    const configPath = path.join(root, 'config.json');
    const dshDir = path.join(vaultDir, 'sessions', 'dsh', '2026-11');
    fs.mkdirSync(dshDir, { recursive: true });

    const dirtyPath = path.join(dshDir, 'session-cli-dirty-1.json');
    fs.writeFileSync(
      dirtyPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          id: 'session-cli-dirty-1',
          agent: 'dsh',
          title: 'CLI Dirty DSH',
          machine: 'PC-REMOTE',
          project: 'D:/Code/cli-dsh',
          createdAt: '2026-11-25T08:00:00.000Z',
          updatedAt: '2026-11-25T08:05:00.000Z',
          sourceHash: 'legacyhash1',
          turnCount: 5,
          turns: [
            { role: 'user', timestamp: '2026-11-25T08:00:00.000Z', text: 'Current runtime context. Old', tools: [] },
            { role: 'user', timestamp: '2026-11-25T08:01:00.000Z', text: 'CLI DSH user question', tools: [] },
            { role: 'assistant', timestamp: '2026-11-25T08:02:00.000Z', text: 'Narration step...', tools: ['bash'] },
            { role: 'user', timestamp: '2026-11-25T08:03:00.000Z', text: 'Time sampled while preparing turn 1, step 2: 2026-11-25', tools: [] },
            { role: 'assistant', timestamp: '2026-11-25T08:05:00.000Z', text: '<think>reasoning</think>CLI DSH final answer', tools: [] },
          ],
          artifacts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const dryOut = captureStream();
    const dryCode = await runCli(
      ['clean-dsh', '--dry-run', '--vault', vaultDir, '--config', configPath, '--json'],
      { stdout: dryOut.stream, stderr: captureStream().stream },
    );
    assert.equal(dryCode, 0);
    const dryJson = JSON.parse(dryOut.text()) as {
      scanned: number;
      matched: number;
      cleaned: number;
      turnsBefore: number;
      turnsAfter: number;
      dryRun: boolean;
    };
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.scanned, 1);
    assert.equal(dryJson.matched, 1);
    assert.equal(dryJson.cleaned, 0);
    assert.equal(dryJson.turnsBefore, 5);
    assert.equal(dryJson.turnsAfter, 2);

    const cleanOut = captureStream();
    const cleanCode = await runCli(
      ['clean-dsh', '--vault', vaultDir, '--config', configPath, '--json'],
      { stdout: cleanOut.stream, stderr: captureStream().stream },
    );
    assert.equal(cleanCode, 0);
    const cleanJson = JSON.parse(cleanOut.text()) as {
      matched: number;
      cleaned: number;
      turnsBefore: number;
      turnsAfter: number;
      dryRun: boolean;
    };
    assert.equal(cleanJson.dryRun, false);
    assert.equal(cleanJson.matched, 1);
    assert.equal(cleanJson.cleaned, 1);
    assert.equal(cleanJson.turnsBefore, 5);
    assert.equal(cleanJson.turnsAfter, 2);

    const showOut = captureStream();
    await runCli(
      ['show', 'session-cli-dirty-1', '--agent', 'dsh', '--mode', 'full', '--vault', vaultDir, '--config', configPath],
      { stdout: showOut.stream, stderr: captureStream().stream },
    );
    assert.match(showOut.text(), /CLI DSH final answer/);
    assert.doesNotMatch(showOut.text(), /Narration step/);
    assert.doesNotMatch(showOut.text(), /Current runtime context/);
  });
});
