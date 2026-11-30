import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';

import { runCli, parseCliArgs } from '../src/cli.mjs';
import {
  checkDshRunning,
  listDshSessions,
  packDshSession,
  unpackDshSession,
} from '../src/vault/dsh-relay.mjs';
import {
  getSessionRelPath,
  listSessions,
  loadIndex,
  readSession,
  rebuildIndex,
  searchSessions,
  writeSessionsToVault,
} from '../src/vault/store.mjs';
import { initVault, syncVault } from '../src/vault/sync.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  return {
    stream,
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function gitCmd(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('store: writeSessionsToVault keeps filenames stable, prevents regression, skips unchanged, rebuilds index & searches', async (t) => {
  const root = makeTempDir('av-store-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const s1 = {
    id: 'session-alpha-1111',
    agent: 'antigravity',
    title: 'Fix Zstd multi-frame parser',
    machine: 'PC-A',
    project: 'D:/Code/agent-vault',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:30:00.000Z',
    turns: [
      { role: 'user', timestamp: '2026-11-28T10:00:00.000Z', text: 'Please debug Zstd decompression.' },
      {
        role: 'assistant',
        timestamp: '2026-11-28T10:05:00.000Z',
        text: 'Found concatenated Zstd frames and fixed multi-frame scanning.',
        tools: ['read_file', 'edit_file'],
      },
    ],
    artifacts: [{ name: 'plan.md', content: '# Plan\n- Scan magic bytes\n' }],
  };

  assert.equal(
    getSessionRelPath(s1),
    'sessions/antigravity/2026-11-28_session-alpha-1111.md',
  );

  const firstWrite = writeSessionsToVault(root, [s1]);
  assert.equal(firstWrite.written, 1);
  assert.equal(firstWrite.updated, 0);
  assert.equal(firstWrite.unchanged, 0);
  assert.equal(firstWrite.skipped, 0);

  // Re-writing identical session should be unchanged.
  const secondWrite = writeSessionsToVault(root, [s1]);
  assert.equal(secondWrite.written, 0);
  assert.equal(secondWrite.unchanged, 1);

  // Older timestamp must not regress existing file.
  const stale = {
    ...s1,
    updatedAt: '2026-11-28T09:00:00.000Z',
    turns: [{ role: 'user', timestamp: '2026-11-28T09:00:00.000Z', text: 'Stale overwrite' }],
  };
  const staleWrite = writeSessionsToVault(root, [stale]);
  assert.equal(staleWrite.skipped, 1);

  // Newer timestamp with changed createdAt keeps existing filename stable.
  const updated = {
    ...s1,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-28T11:00:00.000Z',
    turns: [
      ...s1.turns,
      { role: 'user', timestamp: '2026-11-28T11:00:00.000Z', text: 'Add regression tests too.' },
    ],
  };
  const updateWrite = writeSessionsToVault(root, [updated]);
  assert.equal(updateWrite.updated, 1);
  assert.deepEqual(updateWrite.files, ['sessions/antigravity/2026-11-28_session-alpha-1111.md']);

  const idx = rebuildIndex(root);
  assert.equal(idx.count, 1);
  assert.equal(idx.agents.antigravity, 1);
  assert.ok(fs.existsSync(idx.indexPath));
  assert.ok(fs.existsSync(idx.readmePath));

  const readmeText = fs.readFileSync(idx.readmePath, 'utf8');
  assert.match(readmeText, /\[Fix Zstd multi-frame parser\]\(sessions\/antigravity\/2026-11-28_session-alpha-1111\.md\)/);

  // Deleting index.json triggers auto-rebuild on loadIndex().
  fs.rmSync(idx.indexPath);
  const loaded = loadIndex(root);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'session-alpha-1111');

  // Add second session for prefix/filter/search checks.
  const s2 = {
    id: 'session-beta-2222',
    agent: 'codex',
    title: 'Windows PowerShell script review',
    machine: 'PC-B',
    project: 'D:/Code/other',
    createdAt: '2026-11-28T12:00:00.000Z',
    updatedAt: '2026-11-28T12:15:00.000Z',
    turns: [{ role: 'user', timestamp: '2026-11-28T12:00:00.000Z', text: 'Check sync.ps1 flags.' }],
  };
  writeSessionsToVault(root, [s2]);
  rebuildIndex(root);

  const codexOnly = listSessions(root, { agent: 'codex' });
  assert.equal(codexOnly.length, 1);
  assert.equal(codexOnly[0].id, 'session-beta-2222');

  const hits = searchSessions(root, { query: 'concatenated Zstd' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'session-alpha-1111');
  assert.ok(hits[0].score > 0);
  assert.match(hits[0].snippet, /Zstd/i);

  const full = readSession(root, 'session-alpha', { mode: 'full' });
  assert.equal(full.meta.id, 'session-alpha-1111');
  assert.match(full.content, /Add regression tests too/);

  const compact = readSession(root, 'session-alpha', { mode: 'compact', maxChars: 2000 });
  assert.match(compact.content, /Compact Transcript/);

  const resume = readSession(root, 'session-alpha', { mode: 'resume_pack', maxChars: 4000 });
  assert.ok(resume.content.length > 0);

  assert.throws(() => readSession(root, 'session-'), /Ambiguous session prefix/);
  assert.throws(() => readSession(root, 'does-not-exist'), /Session not found/);
});

test('dsh-relay: lists, packs, unpacks sessions without touching credentials or runtimes', async (t) => {
  const root = makeTempDir('av-dsh-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sourceDsh = path.join(root, 'dsh-pc-a');
  const targetDsh = path.join(root, 'dsh-pc-b');
  const vaultDir = path.join(root, 'vault');

  const slug = '--D-Code-study--';
  const sessionId = 'session-dsh-9999';
  const sessDir = path.join(sourceDsh, 'sessions', slug, sessionId);
  fs.mkdirSync(sessDir, { recursive: true });
  const compressed = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"session-dsh-9999"}\n'));
  fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), compressed);

  const projDir = path.join(sourceDsh, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, `${sessionId}.json`),
    JSON.stringify({ version: 7, record: { rows: { title: { val: 'DSH Relay Test' } } } }),
    'utf8',
  );

  // Sensitive/disallowed files that must never be copied into relay bundles.
  fs.writeFileSync(path.join(sourceDsh, '.credentials.yaml'), 'api_key: super-secret\n', 'utf8');
  fs.writeFileSync(path.join(sourceDsh, '.anonymous-user-id'), 'anon-12345\n', 'utf8');
  fs.mkdirSync(path.join(sourceDsh, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(sourceDsh, 'profiles', 'default.yaml'), 'token: secret\n', 'utf8');
  fs.mkdirSync(path.join(sourceDsh, 'dsh-runtimes'), { recursive: true });
  fs.writeFileSync(path.join(sourceDsh, 'dsh-runtimes', 'bin.txt'), 'runtime\n', 'utf8');

  const proc = checkDshRunning();
  assert.equal(typeof proc.running, 'boolean');
  assert.equal(typeof proc.details, 'string');

  const listed = listDshSessions(sourceDsh);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, sessionId);
  assert.equal(listed[0].workspaceSlug, slug);
  assert.deepEqual(listed[0].files, ['session.v4.jsonl.zstd']);

  const packed = packDshSession(sourceDsh, sessionId, vaultDir);
  assert.equal(packed.sessionId, sessionId);
  assert.ok(fs.existsSync(path.join(packed.bundleDir, 'manifest.json')));
  assert.ok(fs.existsSync(path.join(packed.bundleDir, 'session', 'session.v4.jsonl.zstd')));
  assert.ok(fs.existsSync(path.join(packed.bundleDir, 'projcache', `${sessionId}.json`)));

  // Ensure zero credential leakage in bundle.
  const bundleTree = fs.readdirSync(packed.bundleDir, { recursive: true });
  assert.ok(!bundleTree.some((f) => String(f).includes('.credentials') || String(f).includes('.anonymous-user-id')));

  const unpacked = unpackDshSession(vaultDir, sessionId, targetDsh, { force: false });
  assert.equal(unpacked.sessionId, sessionId);
  assert.ok(
    fs.existsSync(path.join(targetDsh, 'sessions', slug, sessionId, 'session.v4.jsonl.zstd')),
  );
  assert.ok(
    fs.existsSync(
      path.join(targetDsh, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`),
    ),
  );
  assert.ok(!fs.existsSync(path.join(targetDsh, '.credentials.yaml')));
  assert.ok(!fs.existsSync(path.join(targetDsh, '.anonymous-user-id')));
});

test('sync: real 2-PC bare Git remote sync resolves index/README conflicts cleanly', async (t) => {
  const root = makeTempDir('av-sync-2pc-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bareRemote = path.join(root, 'remote.git');
  fs.mkdirSync(bareRemote, { recursive: true });
  gitCmd(bareRemote, ['init', '--bare', '-b', 'main']);

  const vaultA = path.join(root, 'pc-a-vault');
  const vaultB = path.join(root, 'pc-b-vault');
  const configA = path.join(root, 'config-a.json');
  const configB = path.join(root, 'config-b.json');

  const srcA = path.join(root, 'sources-a', 'claude');
  const srcB = path.join(root, 'sources-b', 'codex');
  fs.mkdirSync(srcA, { recursive: true });
  fs.mkdirSync(srcB, { recursive: true });

  // Claude fixture for PC-A.
  fs.writeFileSync(
    path.join(srcA, 'sess-a.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'pc-a-session-001',
        cwd: 'D:/Code/project-a',
        timestamp: '2026-11-28T08:00:00.000Z',
        message: { role: 'user', content: 'Build module A on PC-A' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'pc-a-session-001',
        cwd: 'D:/Code/project-a',
        timestamp: '2026-11-28T08:05:00.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Module A completed on PC-A.' }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Codex fixture for PC-B.
  fs.writeFileSync(
    path.join(srcB, 'sess-b.jsonl'),
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-11-28T09:00:00.000Z',
        payload: { id: 'pc-b-session-002', cwd: 'D:/Code/project-b' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-28T09:01:00.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Build module B on PC-B' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-28T09:02:00.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Module B completed on PC-B.' }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const initA = await initVault(vaultA, {
    remoteUrl: bareRemote,
    machine: 'PC-A',
    configPath: configA,
  });
  assert.equal(initA.gitInitialized, true);

  const cfgA = {
    vaultDir: vaultA,
    machine: 'PC-A',
    redactSecrets: true,
    agents: {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      claude: { enabled: true, paths: [srcA] },
      codex: { enabled: false, paths: [] },
    },
  };
  const syncA = await syncVault(cfgA, { pull: true, exportLocal: true, push: true });
  assert.equal(syncA.exported.written, 1);
  assert.equal(syncA.committed, true);
  assert.equal(syncA.pushed, true);

  // PC-B initializes against the same bare remote, exports locally first (offline commit),
  // then syncs with pull + rebase + push — which must auto-resolve index.json/README.md conflict!
  await initVault(vaultB, {
    remoteUrl: bareRemote,
    machine: 'PC-B',
    configPath: configB,
  });
  const cfgB = {
    vaultDir: vaultB,
    machine: 'PC-B',
    redactSecrets: true,
    agents: {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      claude: { enabled: false, paths: [] },
      codex: { enabled: true, paths: [srcB] },
    },
  };

  // Offline local export & commit on PC-B before pulling PC-A's push.
  const offlineB = await syncVault(cfgB, { pull: false, exportLocal: true, push: false });
  assert.equal(offlineB.exported.written, 1);
  assert.equal(offlineB.committed, true);

  // Now PC-B pulls PC-A's work (causing an index.json/README.md rebase conflict) and pushes.
  const syncB = await syncVault(cfgB, { pull: true, exportLocal: true, push: true });
  assert.equal(syncB.pulled, true);
  assert.equal(syncB.pushed, true);
  assert.equal(syncB.indexed.count, 2);

  // PC-A pulls PC-B's pushed commit and sees both sessions too.
  const syncA2 = await syncVault(cfgA, { pull: true, exportLocal: false, push: false });
  assert.equal(syncA2.pulled, true);
  assert.equal(syncA2.indexed.count, 2);

  const indexA = loadIndex(vaultA);
  const indexB = loadIndex(vaultB);
  assert.equal(indexA.length, 2);
  assert.equal(indexB.length, 2);

  const readmeB = fs.readFileSync(path.join(vaultB, 'README.md'), 'utf8');
  assert.match(readmeB, /pc-a-session-001/);
  assert.match(readmeB, /pc-b-session-002/);
});

test('cli: parses options, prints bilingual help, and runs init/list/search/show', async (t) => {
  const root = makeTempDir('av-cli-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const parsed = parseCliArgs([
    'search',
    'zstd',
    'frame',
    '--vault=C:\\Temp\\Vault',
    '--limit',
    '5',
    '--json',
  ]);
  assert.deepEqual(parsed.positionals, ['search', 'zstd', 'frame']);
  assert.equal(parsed.flags['--vault'], 'C:\\Temp\\Vault');
  assert.equal(parsed.flags['--limit'], '5');
  assert.equal(parsed.flags['--json'], true);

  const helpOut = captureStream();
  const helpErr = captureStream();
  const helpCode = await runCli(['--help'], { stdout: helpOut.stream, stderr: helpErr.stream });
  assert.equal(helpCode, 0);
  assert.match(helpOut.text(), /agent-vault/);
  assert.match(helpOut.text(), /记忆库/);
  assert.match(helpOut.text(), /dsh-relay/);

  const vaultDir = path.join(root, 'vault');
  const configPath = path.join(root, 'config.json');

  const initOut = captureStream();
  const initCode = await runCli(['init', '--vault', vaultDir, '--config', configPath, '--json'], {
    stdout: initOut.stream,
    stderr: captureStream().stream,
  });
  assert.equal(initCode, 0);
  const initJson = JSON.parse(initOut.text());
  assert.equal(initJson.vaultDir, path.resolve(vaultDir));
  assert.equal(initJson.gitInitialized, true);

  writeSessionsToVault(vaultDir, [
    {
      id: 'cli-test-sess-1',
      agent: 'antigravity',
      title: 'CLI Smoke Session',
      machine: 'TEST-PC',
      project: 'D:/Code/cli-demo',
      createdAt: '2026-11-28T15:00:00.000Z',
      updatedAt: '2026-11-28T15:10:00.000Z',
      turns: [{ role: 'user', timestamp: '2026-11-28T15:00:00.000Z', text: 'Hello CLI vault test' }],
    },
  ]);
  rebuildIndex(vaultDir);

  const listOut = captureStream();
  await runCli(['list', '--vault', vaultDir, '--config', configPath, '--json'], {
    stdout: listOut.stream,
    stderr: captureStream().stream,
  });
  const listed = JSON.parse(listOut.text());
  assert.equal(listed.total, 1);
  assert.equal(listed.sessions[0].id, 'cli-test-sess-1');

  const searchOut = captureStream();
  await runCli(['search', 'CLI', '--vault', vaultDir, '--config', configPath, '--json'], {
    stdout: searchOut.stream,
    stderr: captureStream().stream,
  });
  const searched = JSON.parse(searchOut.text());
  assert.equal(searched.total, 1);

  const showOut = captureStream();
  await runCli(['show', 'cli-test', '--vault', vaultDir, '--config', configPath, '--mode', 'full'], {
    stdout: showOut.stream,
    stderr: captureStream().stream,
  });
  assert.match(showOut.text(), /Hello CLI vault test/);

  const setupOut = captureStream();
  await runCli(['setup-mcp', '--vault', vaultDir, '--config', configPath, '--json'], {
    stdout: setupOut.stream,
    stderr: captureStream().stream,
  });
  const setupJson = JSON.parse(setupOut.text());
  assert.equal(setupJson.applied, false);
  assert.ok(setupJson.snippets.antigravity.mcpServers['agent-vault']);
});

test('sync: supports non-git vault, local-only git vault, and aborts cleanly on non-index rebase conflict', async (t) => {
  const root = makeTempDir('av-sync-modes-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) Non-git vault
  const nonGitVault = path.join(root, 'plain-vault');
  const srcClaude = path.join(root, 'claude-src');
  fs.mkdirSync(srcClaude, { recursive: true });
  fs.writeFileSync(
    path.join(srcClaude, 'plain.jsonl'),
    JSON.stringify({
      type: 'user',
      sessionId: 'plain-sess-1',
      cwd: 'D:/Code/plain',
      timestamp: '2026-11-28T10:00:00.000Z',
      message: { role: 'user', content: 'Plain vault test' },
    }) + '\n',
    'utf8',
  );

  const plainCfg = {
    vaultDir: nonGitVault,
    machine: 'PLAIN-PC',
    redactSecrets: true,
    agents: {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      claude: { enabled: true, paths: [srcClaude] },
      codex: { enabled: false, paths: [] },
    },
  };
  const plainRes = await syncVault(plainCfg, { pull: true, exportLocal: true, push: true });
  assert.equal(plainRes.pulled, false);
  assert.equal(plainRes.committed, false);
  assert.equal(plainRes.pushed, false);
  assert.equal(plainRes.indexed.count, 1);
  assert.ok(plainRes.warnings.some((w) => w.includes('not a Git repository')));

  // 2) Local-only git repo (no remote)
  const localVault = path.join(root, 'local-git-vault');
  await initVault(localVault, {
    machine: 'LOCAL-PC',
    configPath: path.join(root, 'local-cfg.json'),
  });
  const localRes = await syncVault(
    { ...plainCfg, vaultDir: localVault, machine: 'LOCAL-PC' },
    { pull: true, exportLocal: true, push: true },
  );
  assert.equal(localRes.pulled, false);
  assert.equal(localRes.committed, true);
  assert.equal(localRes.pushed, false);
  assert.ok(localRes.warnings.some((w) => w.includes('no Git remote')));

  // 3) Conflicting non-index session file aborts rebase cleanly without leaving repo mid-rebase
  const bare = path.join(root, 'conflict-bare.git');
  fs.mkdirSync(bare, { recursive: true });
  gitCmd(bare, ['init', '--bare', '-b', 'main']);

  const cloneA = path.join(root, 'clone-a');
  const cloneB = path.join(root, 'clone-b');
  await initVault(cloneA, { remoteUrl: bare, machine: 'A', configPath: path.join(root, 'cfgA.json') });
  fs.writeFileSync(path.join(cloneA, 'sessions', 'shared.txt'), 'from A\n', 'utf8');
  gitCmd(cloneA, ['add', '-A']);
  gitCmd(cloneA, ['-c', 'user.name=A', '-c', 'user.email=a@local', 'commit', '-m', 'init A']);
  gitCmd(cloneA, ['push', '-u', 'origin', 'main']);

  await initVault(cloneB, { remoteUrl: bare, machine: 'B', configPath: path.join(root, 'cfgB.json') });
  await syncVault({ ...plainCfg, vaultDir: cloneB, agents: {} }, { pull: true, exportLocal: false, push: false });

  // Diverge same non-index file on both A and B.
  fs.writeFileSync(path.join(cloneA, 'sessions', 'shared.txt'), 'edit from A\n', 'utf8');
  gitCmd(cloneA, ['add', '-A']);
  gitCmd(cloneA, ['-c', 'user.name=A', '-c', 'user.email=a@local', 'commit', '-m', 'edit A']);
  gitCmd(cloneA, ['push', 'origin', 'main']);

  fs.writeFileSync(path.join(cloneB, 'sessions', 'shared.txt'), 'edit from B\n', 'utf8');
  gitCmd(cloneB, ['add', '-A']);
  gitCmd(cloneB, ['-c', 'user.name=B', '-c', 'user.email=b@local', 'commit', '-m', 'edit B']);

  await assert.rejects(
    () => syncVault({ ...plainCfg, vaultDir: cloneB, agents: {} }, { pull: true, exportLocal: false, push: false }),
    /non-index files/i,
  );
  // Confirm rebase was aborted cleanly.
  assert.ok(!fs.existsSync(path.join(cloneB, '.git', 'rebase-merge')));
});

test('dsh-relay & cli: blocks traversal, supports CLI export/dsh-relay, and bin/agent-vault.mjs runs cleanly', async (t) => {
  const root = makeTempDir('av-cli-bin-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const dshDir = path.join(root, 'dsh');
  const configPath = path.join(root, 'config.json');

  const sessId = 'session-relay-abc';
  const slug = '--D-Code-demo--';
  const sessDir = path.join(dshDir, 'sessions', slug, sessId);
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessDir, 'session.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"session-relay-abc"}\n')),
  );

  // Path traversal guard on unpack
  const packed = packDshSession(dshDir, sessId, vaultDir);
  const manifestPath = path.join(packed.bundleDir, 'manifest.json');
  const badManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  badManifest.workspaceSlug = '../../outside';
  fs.writeFileSync(manifestPath, JSON.stringify(badManifest), 'utf8');
  assert.throws(
    () => unpackDshSession(vaultDir, sessId, dshDir, { force: true }),
    /Invalid targetWorkspaceSlug/,
  );

  // Restore valid workspaceSlug and test CLI dsh-relay subcommands
  badManifest.workspaceSlug = slug;
  fs.writeFileSync(manifestPath, JSON.stringify(badManifest), 'utf8');

  const relayListOut = captureStream();
  await runCli(['dsh-relay', 'list', '--dsh-dir', dshDir, '--json'], {
    stdout: relayListOut.stream,
    stderr: captureStream().stream,
  });
  assert.equal(JSON.parse(relayListOut.text()).total, 1);

  const relayPackOut = captureStream();
  await runCli(['dsh-relay', 'pack', 'session-relay', '--dsh-dir', dshDir, '--vault', vaultDir, '--config', configPath, '--json'], {
    stdout: relayPackOut.stream,
    stderr: captureStream().stream,
  });
  assert.equal(JSON.parse(relayPackOut.text()).sessionId, sessId);

  const targetDsh = path.join(root, 'dsh-target');
  const relayUnpackOut = captureStream();
  await runCli(['dsh-relay', 'unpack', 'session-relay', '--dsh-dir', targetDsh, '--vault', vaultDir, '--config', configPath, '--force', '--json'], {
    stdout: relayUnpackOut.stream,
    stderr: captureStream().stream,
  });
  assert.equal(JSON.parse(relayUnpackOut.text()).sessionId, sessId);

  // Real subprocess check of bin/agent-vault.mjs
  const binPath = path.resolve('bin/agent-vault.mjs');
  const helpStdout = execFileSync(process.execPath, [binPath, '--help'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(helpStdout, /agent-vault/);
});

test('sync: refreshes active branch before push after adopting alternate remote branch (master)', async (t) => {
  const root = makeTempDir('av-sync-master-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bareRemote = path.join(root, 'remote-master.git');
  fs.mkdirSync(bareRemote, { recursive: true });
  gitCmd(bareRemote, ['init', '--bare', '-b', 'master']);

  // Seed bare remote on `master` from a seed repo.
  const seedRepo = path.join(root, 'seed');
  fs.mkdirSync(path.join(seedRepo, 'sessions'), { recursive: true });
  gitCmd(seedRepo, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(seedRepo, '.gitignore'), '*.tmp\n', 'utf8');
  gitCmd(seedRepo, ['add', '-A']);
  gitCmd(seedRepo, ['-c', 'user.name=Seed', '-c', 'user.email=seed@local', 'commit', '-m', 'seed master']);
  gitCmd(seedRepo, ['remote', 'add', 'origin', bareRemote]);
  gitCmd(seedRepo, ['push', '-u', 'origin', 'master']);

  // New vault initializes `main` (unborn HEAD), then syncs with `master` remote and pushes back to `master`.
  const vaultB = path.join(root, 'vault-b');
  const srcCodex = path.join(root, 'codex-src');
  fs.mkdirSync(srcCodex, { recursive: true });
  fs.writeFileSync(
    path.join(srcCodex, 'm.jsonl'),
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-11-28T10:00:00.000Z',
        payload: { id: 'master-sess-1', cwd: 'D:/Code/master-demo' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-28T10:01:00.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Push to master branch' }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  await initVault(vaultB, {
    remoteUrl: bareRemote,
    machine: 'PC-MASTER',
    configPath: path.join(root, 'cfg-b.json'),
  });

  const res = await syncVault(
    {
      vaultDir: vaultB,
      machine: 'PC-MASTER',
      redactSecrets: true,
      agents: {
        antigravity: { enabled: false, paths: [] },
        dsh: { enabled: false, paths: [] },
        claude: { enabled: false, paths: [] },
        codex: { enabled: true, paths: [srcCodex] },
      },
    },
    { pull: true, exportLocal: true, push: true },
  );

  assert.equal(res.pulled, true);
  assert.equal(res.pushed, true);
  assert.equal(res.indexed.count, 1);

  const currentBranch = gitCmd(vaultB, ['symbolic-ref', '--short', 'HEAD']).trim();
  assert.equal(currentBranch, 'master');
  const remoteHeads = gitCmd(bareRemote, ['branch', '--list']).trim();
  assert.match(remoteHeads, /\bmaster\b/);
  assert.doesNotMatch(remoteHeads, /\bmain\b/);
});
