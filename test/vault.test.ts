/**
 * SessionDock 核心存储、SQLite FTS5、项目分组聚合、Git 异步同步、DSH 加密中转与 Watch 守护进程测试套件
 *
 * 严格遵循 Windows SQLite 句柄释放原则：所有数据库连接均在作用域内显式关闭，
 * 确保 `t.after(() => fs.rmSync(root, { recursive: true, force: true }))` 零 `EBUSY` 报错。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import type { SessionDockConfig, SessionInput } from '../src/types.ts';
import { sessionToMarkdown } from '../src/utils/markdown.ts';
import { getVaultDbPath, openVaultDb, withVaultDb } from '../src/vault/db.ts';
import {
  checkDshRunning,
  cleanDshRelay,
  listDshSessions,
  listRelayBundles,
  packDshSession,
  unpackDshSession,
} from '../src/vault/dsh-relay.ts';
import { GitBackend } from '../src/vault/git-backend.ts';
import {
  cleanDshSessionsInVault,
  exportVaultReadme,
  getSessionRelPath,
  getVaultFacets,
  listProjects,
  listSessions,
  listSessionsPaged,
  loadIndex,
  migrateLegacyMarkdown,
  normalizeSessionToCanonical,
  pruneSubagentNoise,
  readSession,
  rebuildIndex,
  searchSessions,
  searchSessionsPaged,
  writeSessionsToVault,
} from '../src/vault/store.ts';
import { initVault, maybeLazyPull, syncVault } from '../src/vault/sync.ts';
import { startWatchDaemon, type WatchDaemonEvent } from '../src/vault/watch.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gitCmd(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeTestConfig(
  vaultDir: string,
  machine: string,
  agents: SessionDockConfig['agents'],
): Partial<SessionDockConfig> {
  return {
    vaultDir,
    machine,
    redactSecrets: true,
    agents,
    sync: {
      backend: 'git',
      timeoutMs: 30_000,
      autoRetryPush: true,
    },
    mcp: {
      lazyPullTtlSeconds: 180,
    },
  };
}

test('store: canonical JSON writes, monotonic update, exact (agent, id) dedup & deterministic suffix, read-only loadIndex', (t) => {
  const root = makeTempDir('av-store-v2-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 未初始化目录执行只读 loadIndex / list / search / facets 绝不创建任何目录或 sqlite 文件
  const nonExistentVault = path.join(root, 'never-created-vault');
  assert.deepEqual(loadIndex(nonExistentVault), []);
  assert.deepEqual(listSessions(nonExistentVault), []);
  assert.deepEqual(searchSessions(nonExistentVault, { query: 'anything' }), []);
  assert.deepEqual(getVaultFacets(nonExistentVault), { agents: [], machines: [], projects: [] });
  assert.equal(fs.existsSync(nonExistentVault), false);

  const vaultDir = path.join(root, 'vault');
  const s1: SessionInput = {
    id: 'session-alpha-1111',
    agent: 'antigravity',
    title: 'Fix Zstd multi-frame parser',
    machine: 'PC-A',
    project: 'D:/Code/agent-vault',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:30:00.000Z',
    git: { branch: 'feat/v0.2', commit: 'abc1234' },
    turns: [
      {
        role: 'user',
        timestamp: '2026-11-28T10:00:00.000Z',
        text: 'Please debug Zstd decompression with sk-ant-secret1234567890.',
      },
      {
        role: 'assistant',
        timestamp: '2026-11-28T10:05:00.000Z',
        text: 'Found concatenated Zstd frames and fixed multi-frame scanning.',
        tools: ['read_file', 'edit_file'],
      },
    ],
    artifacts: [{ name: 'plan.md', content: '# Plan\n- Scan magic bytes\n' }],
  };

  assert.equal(getSessionRelPath(s1), 'sessions/antigravity/2026-11/session-alpha-1111.json');

  const firstWrite = writeSessionsToVault(vaultDir, [s1]);
  assert.equal(firstWrite.written, 1);
  assert.equal(firstWrite.updated, 0);
  assert.equal(firstWrite.unchanged, 0);
  assert.equal(firstWrite.skipped, 0);
  assert.deepEqual(firstWrite.files, ['sessions/antigravity/2026-11/session-alpha-1111.json']);

  // 验证落盘为 schemaVersion: 2 JSON 且凭据已脱敏
  const diskJson = JSON.parse(
    fs.readFileSync(path.join(vaultDir, 'sessions', 'antigravity', '2026-11', 'session-alpha-1111.json'), 'utf8'),
  ) as { schemaVersion: number; turns: Array<{ text: string }>; git?: { branch?: string } };
  assert.equal(diskJson.schemaVersion, 2);
  assert.equal(diskJson.git?.branch, 'feat/v0.2');
  assert.doesNotMatch(diskJson.turns[0]!.text, /sk-ant-secret/);
  assert.match(diskJson.turns[0]!.text, /\[REDACTED\]/);

  // 重复写入相同内容应标记为 unchanged
  const secondWrite = writeSessionsToVault(vaultDir, [s1]);
  assert.equal(secondWrite.written, 0);
  assert.equal(secondWrite.unchanged, 1);

  // 更旧时间戳绝不允许覆盖较新记录
  const stale: SessionInput = {
    ...s1,
    updatedAt: '2026-11-28T09:00:00.000Z',
    turns: [{ role: 'user', timestamp: '2026-11-28T09:00:00.000Z', text: 'Stale overwrite' }],
  };
  const staleWrite = writeSessionsToVault(vaultDir, [stale]);
  assert.equal(staleWrite.skipped, 1);

  // 更新时间戳且 createdAt 变动时，应保持原有文件路径稳定
  const updated: SessionInput = {
    ...s1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-11-28T11:00:00.000Z',
    turns: [
      ...(s1.turns ?? []),
      { role: 'user', timestamp: '2026-11-28T11:00:00.000Z', text: 'Add regression tests too.' },
    ],
  };
  const updateWrite = writeSessionsToVault(vaultDir, [updated]);
  assert.equal(updateWrite.updated, 1);
  assert.deepEqual(updateWrite.files, ['sessions/antigravity/2026-11/session-alpha-1111.json']);

  // 修复旧版 safeKey 撞车 bug：两个不同原始 ID（清洗后同为 feat_auth）共存且各自落盘
  const collideA: SessionInput = {
    id: 'feat/auth',
    agent: 'claude',
    title: 'Slash ID session',
    machine: 'PC-A',
    project: 'D:/Code/app',
    createdAt: '2026-11-28T12:00:00.000Z',
    updatedAt: '2026-11-28T12:00:00.000Z',
    turns: [{ role: 'user', timestamp: '2026-11-28T12:00:00.000Z', text: 'Session with slash ID' }],
  };
  const collideB: SessionInput = {
    id: 'feat_auth',
    agent: 'claude',
    title: 'Underscore ID session',
    machine: 'PC-A',
    project: 'D:/Code/app',
    createdAt: '2026-11-28T12:05:00.000Z',
    updatedAt: '2026-11-28T12:05:00.000Z',
    turns: [{ role: 'user', timestamp: '2026-11-28T12:05:00.000Z', text: 'Session with underscore ID' }],
  };
  const collideWrite = writeSessionsToVault(vaultDir, [collideA, collideB]);
  assert.equal(collideWrite.written, 2);
  assert.equal(collideWrite.files.length, 2);
  assert.notEqual(collideWrite.files[0], collideWrite.files[1]);
  assert.match(collideWrite.files[1]!, /^sessions\/claude\/2026-11\/feat_auth_[0-9a-f]{6}\.json$/);

  // rebuildIndex 仅刷新本地 SQLite，绝不生成 Git 追踪的 index.json / README.md
  const idx = rebuildIndex(vaultDir);
  assert.equal(idx.count, 3);
  assert.equal(idx.agents.antigravity, 1);
  assert.equal(idx.agents.claude, 2);
  assert.ok(fs.existsSync(idx.dbPath));
  assert.equal(fs.existsSync(path.join(vaultDir, 'index.json')), false);
  assert.equal(fs.existsSync(path.join(vaultDir, 'README.md')), false);

  // 确认精确原始 ID 读取互不干扰
  const readSlash = readSession(vaultDir, 'feat/auth', { agent: 'claude', mode: 'json' });
  const readUnder = readSession(vaultDir, 'feat_auth', { agent: 'claude', mode: 'json' });
  assert.equal(readSlash.session.id, 'feat/auth');
  assert.equal(readUnder.session.id, 'feat_auth');

  // 按需导出本地 README.md（使用 SessionDock 品牌标题）
  const readmeRes = exportVaultReadme(vaultDir);
  assert.equal(readmeRes.count, 3);
  const readmeText = fs.readFileSync(readmeRes.readmePath, 'utf8');
  assert.match(readmeText, /^# SessionDock\b/);
  assert.match(readmeText, /Fix Zstd multi-frame parser/);
});

test('db & search: SQLite FTS5 trigram, 2-char Chinese/ASCII LIKE fallback, special chars, facets, pagination & mtime skip', (t) => {
  const root = makeTempDir('av-db-fts-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  writeSessionsToVault(vaultDir, [
    {
      id: 'sess-cn-01',
      agent: 'antigravity',
      title: 'AI 会话同步架构设计',
      machine: 'PC-HOME',
      project: 'D:/Code/memory-vault',
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:30:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-25T10:00:00.000Z',
          text: '请设计跨电脑 AI 会话记忆库，兼容 foo-bar 与 c++ 代码片段以及 100% 离线查看。',
        },
      ],
    },
    {
      id: 'sess-en-02',
      agent: 'codex',
      title: 'Optimize SQLite trigram indexing',
      machine: 'PC-WORK',
      project: 'D:/Code/sqlite-lab',
      createdAt: '2026-11-28T08:00:00.000Z',
      updatedAt: '2026-11-28T09:00:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-28T08:00:00.000Z',
          text: 'Use BM25 weights and quote "NOT" operator or a:b tokens safely.',
        },
      ],
    },
    {
      id: 'sess-en-03',
      agent: 'claude',
      title: 'PowerShell deploy automation',
      machine: 'PC-WORK',
      project: 'D:/Code/ops-tools',
      createdAt: '2026-11-29T14:00:00.000Z',
      updatedAt: '2026-11-29T15:00:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-29T14:00:00.000Z',
          text: 'Write scheduled task script for Windows background watcher.',
        },
      ],
    },
  ]);

  // 1) >= 3 字符走 FTS5 trigram（英文 + 中文 3 字）
  const trigramEn = searchSessions(vaultDir, { query: 'trigram indexing' });
  assert.equal(trigramEn.length, 1);
  assert.equal(trigramEn[0]!.id, 'sess-en-02');
  assert.ok(trigramEn[0]!.score > 0);
  assert.match(trigramEn[0]!.snippet, /trigram/i);

  const trigramCn = searchSessions(vaultDir, { query: '记忆库' });
  assert.equal(trigramCn.length, 1);
  assert.equal(trigramCn[0]!.id, 'sess-cn-01');

  // 2) < 3 字符（2 字中文 "会话"、2 字母 "AI"）自动降级 LIKE 检索
  const shortCn = searchSessions(vaultDir, { query: '会话' });
  assert.equal(shortCn.length, 1);
  assert.equal(shortCn[0]!.id, 'sess-cn-01');
  assert.ok(shortCn[0]!.score > 0);
  assert.match(shortCn[0]!.snippet, /会话/);

  const shortEn = searchSessions(vaultDir, { query: 'AI' });
  assert.equal(shortEn.length, 1);
  assert.equal(shortEn[0]!.id, 'sess-cn-01');

  // 3) 混合长词 FTS5 + 短词 LIKE 查询
  const mixedHits = searchSessions(vaultDir, { query: '记忆库 AI' });
  assert.equal(mixedHits.length, 1);
  assert.equal(mixedHits[0]!.id, 'sess-cn-01');

  // 4) FTS5 特殊字符 & LIKE 通配符安全转义，绝不抛语法错误
  for (const tricky of ['foo-bar', 'c++', '"NOT"', 'a:b', '100%', 'non_existent_100%']) {
    const res = searchSessions(vaultDir, { query: tricky });
    assert.ok(Array.isArray(res));
  }
  assert.equal(searchSessions(vaultDir, { query: 'foo-bar' }).length, 1);
  assert.equal(searchSessions(vaultDir, { query: 'c++' }).length, 1);
  assert.equal(searchSessions(vaultDir, { query: 'a:b' }).length, 1);

  // 5) 分页、since 过滤与全库 facets（不受 limit 截断影响）
  const paged = listSessionsPaged(vaultDir, { limit: 1, offset: 1 });
  assert.equal(paged.total, 3);
  assert.equal(paged.sessions.length, 1);
  assert.equal(paged.sessions[0]!.id, 'sess-en-02');
  assert.deepEqual(paged.facets.agents, ['antigravity', 'claude', 'codex']);
  assert.deepEqual(paged.facets.machines, ['PC-HOME', 'PC-WORK']);
  assert.equal(paged.facets.projects.length, 3);

  const sinceFiltered = listSessions(vaultDir, { since: '2026-11-28T00:00:00.000Z' });
  assert.equal(sinceFiltered.length, 2);

  const searchPaged = searchSessionsPaged(vaultDir, { query: 'PC', limit: 10 });
  assert.ok(Array.isArray(searchPaged.facets.agents));

  // 6) 增量 mtime/size 缓存跳过 + 删除磁盘文件后同步清除 FTS5 + Disposable 关闭校验
  {
    const db = openVaultDb(vaultDir);
    try {
      const skipRes = db.syncFromDisk(vaultDir);
      assert.equal(skipRes.scanned, 3);
      assert.equal(skipRes.upserted, 0);
      assert.equal(skipRes.unchanged, 3);
      assert.equal(skipRes.removed, 0);

      // 删除一条磁盘文件后，syncFromDisk 应同步移除主表与 FTS5
      fs.rmSync(path.join(vaultDir, 'sessions', 'claude', '2026-11', 'sess-en-03.json'));
      const afterDel = db.syncFromDisk(vaultDir);
      assert.equal(afterDel.removed, 1);
      assert.equal(afterDel.unchanged, 2);
      assert.equal(db.searchSessions({ query: 'PowerShell' }).total, 0);

      // force: true 全量重扫
      const forced = db.syncFromDisk(vaultDir, { force: true });
      assert.equal(forced.upserted, 2);
    } finally {
      db[Symbol.dispose]();
    }
  }
});

test('store: legacy .md compatibility, migrateLegacyMarkdown, cross-agent duplicate ID ambiguity & disambiguation', (t) => {
  const root = makeTempDir('av-legacy-ambig-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const legacyDir = path.join(vaultDir, 'sessions', 'claude');
  fs.mkdirSync(legacyDir, { recursive: true });

  const legacyMdPath = path.join(legacyDir, '2026-11-20_legacy-sess-777.md');
  const legacyMd = sessionToMarkdown({
    id: 'legacy-sess-777',
    agent: 'claude',
    title: 'Legacy Markdown Session',
    machine: 'OLD-PC',
    project: 'D:/Code/legacy-app',
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-20T09:00:00.000Z',
    turns: [
      { role: 'user', timestamp: '2026-11-20T08:00:00.000Z', text: 'Migrate old markdown smoothly.' },
      {
        role: 'assistant',
        timestamp: '2026-11-20T08:10:00.000Z',
        text: 'Legacy markdown content preserved.',
        tools: ['read_file'],
      },
    ],
    artifacts: [{ name: 'notes.md', content: 'Artifact body from v0.1' }],
  });
  fs.writeFileSync(legacyMdPath, legacyMd, 'utf8');

  // 1) 未迁移前即可直接索引、检索并按全部 4 种模式读取旧版 .md
  const idxBefore = loadIndex(vaultDir);
  assert.equal(idxBefore.length, 1);
  assert.equal(idxBefore[0]!.format, 'md');

  const legacyFull = readSession(vaultDir, 'legacy-sess-777', { mode: 'full' });
  assert.match(legacyFull.content, /Legacy markdown content preserved/);
  const legacyJson = readSession(vaultDir, 'legacy-sess-777', { mode: 'json' });
  assert.equal(JSON.parse(legacyJson.content).schemaVersion, 2);
  const legacyCompact = readSession(vaultDir, 'legacy-sess-777', { mode: 'compact', maxChars: 2000 });
  assert.match(legacyCompact.content, /Compact Transcript/);
  const legacyResume = readSession(vaultDir, 'legacy-sess-777', { mode: 'resume_pack', maxChars: 4000 });
  assert.match(legacyResume.content, /Continuation Request/);

  // 2) migrateLegacyMarkdown 保留原文件模式 -> 写出 .json 且索引切换为 json
  const migKeep = migrateLegacyMarkdown(vaultDir, { removeLegacy: false });
  assert.equal(migKeep.scanned, 1);
  assert.equal(migKeep.migrated, 1);
  assert.equal(migKeep.removed, 0);
  assert.ok(fs.existsSync(legacyMdPath));
  assert.equal(loadIndex(vaultDir)[0]!.format, 'json');

  // 3) migrateLegacyMarkdown 删除旧文件模式 -> 安全删除 .md 且 .json 完好可读
  const migDel = migrateLegacyMarkdown(vaultDir, { removeLegacy: true });
  assert.equal(migDel.removed, 1);
  assert.equal(fs.existsSync(legacyMdPath), false);
  const afterMig = readSession(vaultDir, 'legacy-sess-777', { mode: 'json' });
  assert.equal(afterMig.session.turns.length, 2);
  assert.equal(afterMig.session.artifacts[0]!.name, 'notes.md');

  // 4) 跨 Agent 相同 ID 碰撞保护 + 指定 agent 消歧
  writeSessionsToVault(vaultDir, [
    {
      id: 'shared-id-9000',
      agent: 'claude',
      title: 'Claude Shared Session',
      machine: 'PC-A',
      project: 'D:/Code/p1',
      createdAt: '2026-11-28T10:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
      turns: [{ role: 'user', timestamp: '2026-11-28T10:00:00.000Z', text: 'From Claude' }],
    },
    {
      id: 'shared-id-9000',
      agent: 'codex',
      title: 'Codex Shared Session',
      machine: 'PC-B',
      project: 'D:/Code/p2',
      createdAt: '2026-11-28T11:00:00.000Z',
      updatedAt: '2026-11-28T11:00:00.000Z',
      turns: [{ role: 'user', timestamp: '2026-11-28T11:00:00.000Z', text: 'From Codex' }],
    },
  ]);

  assert.throws(
    () => readSession(vaultDir, 'shared-id-9000'),
    /Ambiguous session "shared-id-9000".*claude\/shared-id-9000.*codex\/shared-id-9000/,
  );

  const claudeOnly = readSession(vaultDir, 'shared-id-9000', { agent: 'claude', mode: 'full' });
  assert.equal(claudeOnly.session.agent, 'claude');
  assert.match(claudeOnly.content, /From Claude/);

  const codexOnly = readSession(vaultDir, 'shared-id-9000', { agent: 'codex', mode: 'full' });
  assert.equal(codexOnly.session.agent, 'codex');
  assert.match(codexOnly.content, /From Codex/);

  assert.throws(() => readSession(vaultDir, 'non-existent-id'), /Session not found/);
});

test('dsh-relay: encrypted (Argon2id+AES-256-GCM), wrong passphrase rejection, plaintext warning, legacy unpack & clean', (t) => {
  const root = makeTempDir('av-dsh-v2-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sourceDsh = path.join(root, 'dsh-pc-a');
  const targetDsh = path.join(root, 'dsh-pc-b');
  const vaultDir = path.join(root, 'vault');

  const slug = '--D-Code-study--';
  const sessionId = 'session-dsh-9999';
  const sessDir = path.join(sourceDsh, 'sessions', slug, sessionId);
  fs.mkdirSync(sessDir, { recursive: true });
  const rawPayload = '{"type":"session","id":"session-dsh-9999","secret":"super-private"}\n';
  fs.writeFileSync(
    path.join(sessDir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(rawPayload)),
  );

  const projDir = path.join(sourceDsh, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, `${sessionId}.json`),
    JSON.stringify({ version: 7, record: { rows: { title: { val: 'DSH Relay Test' } } } }),
    'utf8',
  );

  // 敏感凭据与运行时文件绝不可进入中转包
  fs.writeFileSync(path.join(sourceDsh, '.credentials.yaml'), 'api_key: super-secret\n', 'utf8');
  fs.writeFileSync(path.join(sourceDsh, '.anonymous-user-id'), 'anon-12345\n', 'utf8');
  fs.mkdirSync(path.join(sourceDsh, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(sourceDsh, 'profiles', 'default.yaml'), 'token: secret\n', 'utf8');
  fs.mkdirSync(path.join(sourceDsh, 'dsh-runtimes'), { recursive: true });
  fs.writeFileSync(path.join(sourceDsh, 'dsh-runtimes', 'bin.txt'), 'runtime\n', 'utf8');

  const proc = checkDshRunning();
  assert.equal(typeof proc.running, 'boolean');
  assert.equal(typeof proc.uncertain, 'boolean');
  assert.equal(typeof proc.details, 'string');

  const listed = listDshSessions(sourceDsh);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.id, sessionId);

  // 1) 端到端加密打包（Argon2id + AES-256-GCM + Zstd）
  const fastKdf = { memory: 1024, passes: 1, parallelism: 1 };
  const packedEnc = packDshSession(sourceDsh, sessionId, vaultDir, {
    passphrase: 'correct-horse-battery-staple',
    kdfParams: fastKdf,
  });
  assert.equal(packedEnc.encrypted, true);
  assert.equal(packedEnc.warnings.length, 0);
  assert.ok(packedEnc.bundlePath.endsWith(`${sessionId}.enc.json`));
  assert.ok(fs.existsSync(packedEnc.bundlePath));

  const encText = fs.readFileSync(packedEnc.bundlePath, 'utf8');
  assert.match(encText, /session-dock-e2ee-v1/);
  assert.doesNotMatch(encText, /super-private/);
  assert.doesNotMatch(encText, /super-secret/);

  // 缺少口令或错误口令必须明确拒解
  assert.throws(
    () => unpackDshSession(vaultDir, sessionId, targetDsh, { force: true, passphrase: '' }),
    /requires a passphrase/i,
  );
  assert.throws(
    () =>
      unpackDshSession(vaultDir, sessionId, targetDsh, {
        force: true,
        passphrase: 'wrong-passphrase',
      }),
    /wrong passphrase|Failed to decrypt/i,
  );

  // 正确口令成功还原，且不泄露敏感文件
  const unpackedEnc = unpackDshSession(vaultDir, 'session-dsh', targetDsh, {
    force: false,
    passphrase: 'correct-horse-battery-staple',
  });
  assert.equal(unpackedEnc.encrypted, true);
  assert.equal(unpackedEnc.sessionId, sessionId);
  assert.equal(typeof unpackedEnc.dshProcess.running, 'boolean');
  assert.ok(
    fs.existsSync(path.join(targetDsh, 'sessions', slug, sessionId, 'session.v4.jsonl.zstd')),
  );
  assert.ok(
    fs.existsSync(
      path.join(targetDsh, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`),
    ),
  );
  assert.equal(fs.existsSync(path.join(targetDsh, '.credentials.yaml')), false);

  // 1b) 向后兼容：无缝解密旧版 `'agent-vault-e2ee-v1'` 信封，并支持 `SESSION_DOCK_RELAY_KEY` 优先、回退 `AGENT_VAULT_RELAY_KEY`
  const legacyPass = 'legacy-compat-passphrase';
  const legacySessionId = 'session-legacy-enc-1';
  const legacyPayloadBuf = zlib.zstdCompressSync(
    Buffer.from(
      JSON.stringify({
        version: 2,
        manifest: {
          version: 2,
          sessionId: legacySessionId,
          workspaceSlug: slug,
          packedAt: '2026-11-28T00:00:00.000Z',
          sourceMachine: 'LEGACY-PC',
          sessionFiles: ['session.v4.jsonl.zstd'],
          projcacheFile: null,
        },
        sessionFiles: {
          'session.v4.jsonl.zstd': zlib
            .zstdCompressSync(Buffer.from('{"type":"session","id":"session-legacy-enc-1"}\n'))
            .toString('base64'),
        },
      }),
      'utf8',
    ),
  );
  const legacySalt = crypto.randomBytes(16);
  const legacyIv = crypto.randomBytes(12);
  const legacyKey = crypto.argon2Sync('argon2id', {
    message: Buffer.from(legacyPass, 'utf8'),
    nonce: legacySalt,
    memory: 1024,
    passes: 1,
    parallelism: 1,
    tagLength: 32,
  });
  const legacyCipher = crypto.createCipheriv('aes-256-gcm', legacyKey, legacyIv);
  const legacyAad = `dsh-relay:${legacySessionId}`;
  legacyCipher.setAAD(Buffer.from(`agent-vault-e2ee-v1\0${legacyAad}`, 'utf8'));
  const legacyEncrypted = Buffer.concat([
    legacyCipher.update(legacyPayloadBuf),
    legacyCipher.final(),
  ]);
  const legacyTag = legacyCipher.getAuthTag();
  const legacyEncPath = path.join(vaultDir, 'relay', 'dsh', `${legacySessionId}.enc.json`);
  fs.writeFileSync(
    legacyEncPath,
    JSON.stringify(
      {
        format: 'agent-vault-e2ee-v1',
        kdf: 'argon2id',
        kdfParams: { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 },
        cipher: 'aes-256-gcm',
        salt: legacySalt.toString('base64'),
        iv: legacyIv.toString('base64'),
        tag: legacyTag.toString('base64'),
        ciphertext: legacyEncrypted.toString('base64'),
        aad: legacyAad,
      },
      null,
      2,
    ),
    'utf8',
  );

  const prevSdKey = process.env.SESSION_DOCK_RELAY_KEY;
  const prevAvKey = process.env.AGENT_VAULT_RELAY_KEY;
  const legacyTarget = path.join(root, 'dsh-legacy-enc-target');
  try {
    delete process.env.SESSION_DOCK_RELAY_KEY;
    process.env.AGENT_VAULT_RELAY_KEY = legacyPass;
    // 未设置 SESSION_DOCK_RELAY_KEY 时，自动回退读取旧版 AGENT_VAULT_RELAY_KEY 并解密旧格式信封
    const unpackedLegacyEnc = unpackDshSession(vaultDir, legacySessionId, legacyTarget, {
      force: true,
    });
    assert.equal(unpackedLegacyEnc.encrypted, true);
    assert.equal(unpackedLegacyEnc.sessionId, legacySessionId);
    assert.ok(
      fs.existsSync(
        path.join(legacyTarget, 'sessions', slug, legacySessionId, 'session.v4.jsonl.zstd'),
      ),
    );

    // 当同时设置 SESSION_DOCK_RELAY_KEY 与 AGENT_VAULT_RELAY_KEY 时，优先使用 SESSION_DOCK_RELAY_KEY
    process.env.SESSION_DOCK_RELAY_KEY = 'wrong-primary-overrides-legacy';
    assert.throws(
      () => unpackDshSession(vaultDir, legacySessionId, legacyTarget, { force: true }),
      /wrong passphrase|Failed to decrypt/i,
    );
  } finally {
    if (prevSdKey === undefined) delete process.env.SESSION_DOCK_RELAY_KEY;
    else process.env.SESSION_DOCK_RELAY_KEY = prevSdKey;
    if (prevAvKey === undefined) delete process.env.AGENT_VAULT_RELAY_KEY;
    else process.env.AGENT_VAULT_RELAY_KEY = prevAvKey;
    fs.rmSync(legacyEncPath, { force: true });
  }

  // 2) 明文回退模式：输出安全警告，清理陈旧 session/ 文件，拦截路径穿越
  const plainTarget = path.join(root, 'dsh-plain-target');
  const staleDir = path.join(vaultDir, 'relay', 'dsh', sessionId, 'session');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'stale-leftover.txt'), 'old', 'utf8');

  const packedPlain = packDshSession(sourceDsh, sessionId, vaultDir, { passphrase: '' });
  assert.equal(packedPlain.encrypted, false);
  assert.ok(packedPlain.warnings.length > 0);
  assert.equal(fs.existsSync(path.join(staleDir, 'stale-leftover.txt')), false);
  assert.equal(fs.existsSync(packedEnc.bundlePath), false);

  // 篡改 manifest.workspaceSlug 应被路径穿越校验拦截
  const manifestPath = path.join(packedPlain.bundleDir, 'manifest.json');
  const badManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { workspaceSlug: string };
  badManifest.workspaceSlug = '../../outside';
  fs.writeFileSync(manifestPath, JSON.stringify(badManifest), 'utf8');
  assert.throws(
    () => unpackDshSession(vaultDir, sessionId, plainTarget, { force: true }),
    /Invalid targetWorkspaceSlug/i,
  );

  // 恢复合法 manifest 后明文解包成功
  badManifest.workspaceSlug = slug;
  fs.writeFileSync(manifestPath, JSON.stringify(badManifest), 'utf8');
  const unpackedPlain = unpackDshSession(vaultDir, sessionId, plainTarget, { force: true });
  assert.equal(unpackedPlain.encrypted, false);
  assert.ok(
    fs.existsSync(path.join(plainTarget, 'sessions', slug, sessionId, 'session.v4.jsonl.zstd')),
  );

  // 3) 清理单个中转包与全量清理（含旧版 dsh-relay/ 目录）
  const legacyRelayDir = path.join(vaultDir, 'dsh-relay', 'legacy-relay-1');
  fs.mkdirSync(path.join(legacyRelayDir, 'session'), { recursive: true });
  fs.writeFileSync(
    path.join(legacyRelayDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      sessionId: 'legacy-relay-1',
      workspaceSlug: slug,
      packedAt: new Date().toISOString(),
      sourceMachine: 'OLD',
      sessionFiles: [],
      projcacheFile: null,
    }),
    'utf8',
  );
  assert.equal(listRelayBundles(vaultDir).length, 2);

  const cleanOne = cleanDshRelay(vaultDir, { sessionId: 'session-dsh' });
  assert.equal(cleanOne.count, 1);
  assert.equal(listRelayBundles(vaultDir).length, 1);

  const cleanAll = cleanDshRelay(vaultDir, { all: true });
  assert.equal(cleanAll.count, 1);
  assert.equal(listRelayBundles(vaultDir).length, 0);
});

test('sync: 2-PC bare Git sync (zero index conflicts, incremental cache, same-session JSON conflict auto-merge, push retry & lazy pull)', async (t) => {
  const root = makeTempDir('av-sync-2pc-v2-');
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

  const cfgA = makeTestConfig(vaultA, 'PC-A', {
    antigravity: { enabled: false, paths: [] },
    dsh: { enabled: false, paths: [] },
    claude: { enabled: true, paths: [srcA] },
    codex: { enabled: false, paths: [] },
  });
  const syncA = await syncVault(cfgA, { pull: true, exportLocal: true, push: true });
  assert.equal(syncA.exported?.written, 1);
  assert.equal(syncA.committed, true);
  assert.equal(syncA.pushed, true);

  // 确认 Git 仓库中绝不追踪 .local/、index.json 或 README.md
  const trackedA = gitCmd(vaultA, ['ls-files']).split(/\r?\n/).filter(Boolean);
  assert.ok(!trackedA.some((f) => f.startsWith('.local/') || f === 'index.json' || f === 'README.md'));

  // 再次同步 PC-A（源文件未变）：增量 source_cache 应直接跳过解析
  const syncACached = await syncVault(cfgA, { pull: false, exportLocal: true, push: false });
  assert.equal(syncACached.skippedUnchanged, 1);
  assert.equal(syncACached.exported?.total, 0);

  // fullRescan: true 强制绕过缓存重扫
  const syncAFull = await syncVault(cfgA, {
    pull: false,
    exportLocal: true,
    push: false,
    fullRescan: true,
  });
  assert.equal(syncAFull.skippedUnchanged, 0);
  assert.equal(syncAFull.exported?.unchanged, 1);

  // PC-B 初始化、先离线提交、再拉取合并并推送（零索引冲突）
  await initVault(vaultB, {
    remoteUrl: bareRemote,
    machine: 'PC-B',
    configPath: configB,
  });
  const cfgB = makeTestConfig(vaultB, 'PC-B', {
    antigravity: { enabled: false, paths: [] },
    dsh: { enabled: false, paths: [] },
    claude: { enabled: false, paths: [] },
    codex: { enabled: true, paths: [srcB] },
  });

  const offlineB = await syncVault(cfgB, { pull: false, exportLocal: true, push: false });
  assert.equal(offlineB.exported?.written, 1);
  assert.equal(offlineB.committed, true);

  // 测试推送遇 non-fast-forward 自动 pull-rebase 重试一次（pull: false 刻意触发远端拒绝）
  const retryPushB = await syncVault(cfgB, { pull: false, exportLocal: false, push: true });
  assert.equal(retryPushB.pushed, true);
  assert.equal(retryPushB.indexed.count, 2);
  assert.ok(retryPushB.warnings.some((w) => /non-fast-forward/i.test(w)));

  // PC-A 通过 maybeLazyPull：先因 TTL 未过期跳过，再将 last_pull_at 拨回过去触发静默拉取
  const lazySkip = await maybeLazyPull(cfgA);
  assert.equal(lazySkip.pulled, false);
  assert.equal(lazySkip.skippedReason, 'ttl_fresh');

  withVaultDb(vaultA, (db) => {
    db.setMeta('last_pull_at', '2020-01-01T00:00:00.000Z');
  });
  const lazyPulled = await maybeLazyPull(cfgA);
  assert.equal(lazyPulled.pulled, true);
  assert.equal(loadIndex(vaultA).length, 2);

  // 同会话 JSON 并发修改冲突自动解决：PC-A 与 PC-B 分叉修改同一 sessions/**/*.json
  const sharedRel = 'sessions/claude/2026-11/pc-a-session-001.json';
  const fileA = path.join(vaultA, ...sharedRel.split('/'));
  const fileB = path.join(vaultB, ...sharedRel.split('/'));

  const jsonA = JSON.parse(fs.readFileSync(fileA, 'utf8')) as Record<string, unknown>;
  jsonA.updatedAt = '2026-11-28T10:00:00.000Z';
  jsonA.machine = 'PC-A';
  jsonA.turns = [
    ...(jsonA.turns as unknown[]),
    {
      role: 'user',
      timestamp: '2026-11-28T10:00:00.000Z',
      text: 'AlphaOnlyDivergedTurn from PC-A',
      tools: [],
    },
  ];
  fs.writeFileSync(fileA, `${JSON.stringify(jsonA, null, 2)}\n`, 'utf8');
  await syncVault(cfgA, { pull: false, exportLocal: false, push: true });

  const jsonB = JSON.parse(fs.readFileSync(fileB, 'utf8')) as Record<string, unknown>;
  jsonB.updatedAt = '2026-11-28T11:30:00.000Z';
  jsonB.machine = 'PC-B';
  jsonB.turns = [
    ...(jsonB.turns as unknown[]),
    { role: 'user', timestamp: '2026-11-28T11:30:00.000Z', text: 'Newer diverged turn from PC-B', tools: [] },
  ];
  fs.writeFileSync(fileB, `${JSON.stringify(jsonB, null, 2)}\n`, 'utf8');

  const conflictSyncB = await syncVault(cfgB, { pull: true, exportLocal: false, push: true });
  assert.equal(conflictSyncB.pulled, true);
  assert.equal(conflictSyncB.pushed, true);
  assert.ok(conflictSyncB.warnings.some((w) => /Resolved session conflict/i.test(w)));

  // 规范路径保留更新的 PC-B 版本，且 PC-A 分叉版本被无损保留在 .conflict.PC-A.json
  const resolvedCanonical = JSON.parse(fs.readFileSync(fileB, 'utf8')) as {
    updatedAt: string;
    turns: Array<{ text: string }>;
  };
  assert.equal(resolvedCanonical.updatedAt, '2026-11-28T11:30:00.000Z');
  assert.ok(resolvedCanonical.turns.some((turn) => turn.text.includes('Newer diverged turn from PC-B')));

  const conflictCopyPath = path.join(
    vaultB,
    'sessions',
    'claude',
    '2026-11',
    'pc-a-session-001.conflict.PC-A.json',
  );
  assert.ok(fs.existsSync(conflictCopyPath));
  const conflictCopy = JSON.parse(fs.readFileSync(conflictCopyPath, 'utf8')) as {
    turns: Array<{ text: string }>;
  };
  assert.ok(conflictCopy.turns.some((turn) => turn.text.includes('AlphaOnlyDivergedTurn')));

  // 两条会话均被 SQLite 索引，无主键冲突，且分叉内容可独立检索
  assert.equal(loadIndex(vaultB).length, 3);
  const conflictHits = searchSessions(vaultB, { query: 'AlphaOnlyDivergedTurn' });
  assert.equal(conflictHits.length, 1);
  assert.equal(conflictHits[0]!.id, 'pc-a-session-001.conflict.PC-A');

  // 二次同机同会话冲突：验证冲突文件名与 preservedLoser.id 均附带 .<suffix> 且在 SQLite 共存不撞主键
  await syncVault(cfgA, { pull: true, exportLocal: false, push: false });
  const jsonA2 = JSON.parse(fs.readFileSync(fileA, 'utf8')) as Record<string, unknown>;
  jsonA2.updatedAt = '2026-11-28T12:00:00.000Z';
  jsonA2.machine = 'PC-A';
  jsonA2.turns = [
    ...(jsonA2.turns as unknown[]),
    {
      role: 'user',
      timestamp: '2026-11-28T12:00:00.000Z',
      text: 'SecondDivergedTurnFromPCA',
      tools: [],
    },
  ];
  fs.writeFileSync(fileA, `${JSON.stringify(jsonA2, null, 2)}\n`, 'utf8');
  await syncVault(cfgA, { pull: false, exportLocal: false, push: true });

  const jsonB2 = JSON.parse(fs.readFileSync(fileB, 'utf8')) as Record<string, unknown>;
  jsonB2.updatedAt = '2026-11-28T13:00:00.000Z';
  jsonB2.machine = 'PC-B';
  jsonB2.turns = [
    ...(jsonB2.turns as unknown[]),
    {
      role: 'user',
      timestamp: '2026-11-28T13:00:00.000Z',
      text: 'SecondNewerTurnFromPCB',
      tools: [],
    },
  ];
  fs.writeFileSync(fileB, `${JSON.stringify(jsonB2, null, 2)}\n`, 'utf8');
  await syncVault(cfgB, { pull: true, exportLocal: false, push: true });

  assert.equal(loadIndex(vaultB).length, 4);
  const secondConflictHits = searchSessions(vaultB, { query: 'SecondDivergedTurnFromPCA' });
  assert.equal(secondConflictHits.length, 1);
  assert.match(secondConflictHits[0]!.id, /^pc-a-session-001\.conflict\.PC-A\.[0-9a-f]{6}$/);
  assert.equal(searchSessions(vaultB, { query: 'AlphaOnlyDivergedTurn' }).length, 1);

  // maybeLazyPull 在远端不可达（离线）时绝不抛异常
  gitCmd(vaultA, ['remote', 'set-url', 'origin', path.join(root, 'missing-offline-remote.git')]);
  withVaultDb(vaultA, (db) => {
    db.setMeta('last_pull_at', '2020-01-01T00:00:00.000Z');
  });
  const offlineLazy = await maybeLazyPull(cfgA);
  assert.equal(offlineLazy.pulled, false);
  assert.ok(offlineLazy.warning && offlineLazy.warning.length > 0);
});

test('sync: non-git vault, local-only git, non-session conflict aborts cleanly, non-rebase failure throws & alternate master branch', async (t) => {
  const root = makeTempDir('av-sync-edge-v2-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) 非 Git 目录 Vault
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

  const plainCfg = makeTestConfig(nonGitVault, 'PLAIN-PC', {
    antigravity: { enabled: false, paths: [] },
    dsh: { enabled: false, paths: [] },
    claude: { enabled: true, paths: [srcClaude] },
    codex: { enabled: false, paths: [] },
  });
  const plainRes = await syncVault(plainCfg, { pull: true, exportLocal: true, push: true });
  assert.equal(plainRes.pulled, false);
  assert.equal(plainRes.committed, false);
  assert.equal(plainRes.pushed, false);
  assert.equal(plainRes.indexed.count, 1);
  assert.ok(plainRes.warnings.some((w) => w.includes('not a Git repository')));

  // 2) 本地 Git 仓库（无 remote）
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

  // 3) 非会话文件冲突（如 sessions/shared.txt）立即 abort rebase 并抛错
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
  await syncVault(
    { ...plainCfg, vaultDir: cloneB, agents: {} },
    { pull: true, exportLocal: false, push: false },
  );

  fs.writeFileSync(path.join(cloneA, 'sessions', 'shared.txt'), 'edit from A\n', 'utf8');
  gitCmd(cloneA, ['add', '-A']);
  gitCmd(cloneA, ['-c', 'user.name=A', '-c', 'user.email=a@local', 'commit', '-m', 'edit A']);
  gitCmd(cloneA, ['push', 'origin', 'main']);

  fs.writeFileSync(path.join(cloneB, 'sessions', 'shared.txt'), 'edit from B\n', 'utf8');
  gitCmd(cloneB, ['add', '-A']);
  gitCmd(cloneB, ['-c', 'user.name=B', '-c', 'user.email=b@local', 'commit', '-m', 'edit B']);

  await assert.rejects(
    () =>
      syncVault(
        { ...plainCfg, vaultDir: cloneB, agents: {} },
        { pull: true, exportLocal: false, push: false },
      ),
    /non-session files/i,
  );
  assert.equal(fs.existsSync(path.join(cloneB, '.git', 'rebase-merge')), false);

  // 4) 非冲突 rebase 失败（!rebaseRes.ok && !isRebaseInProgress）必须显式抛错，不可静默返回 pulled: true
  const failingBackend = new GitBackend(cloneB);
  const origRunGit = failingBackend.runGit.bind(failingBackend);
  failingBackend.runGit = async (args, opts) => {
    if (args.includes('rebase') && !args.includes('--abort')) {
      return {
        ok: false,
        code: 128,
        stdout: '',
        stderr: 'fatal: simulated non-conflict rebase failure',
        message: 'fatal: simulated non-conflict rebase failure',
      };
    }
    return origRunGit(args, opts);
  };
  await assert.rejects(
    () => failingBackend.pull([]),
    /Git rebase against "origin\/main" failed:.*simulated non-conflict rebase failure/i,
  );

  // 5) 领养非默认远端分支 `master`（且远端 .gitignore 不含 .local/ 时仍绝不提交 .local/）
  const bareMaster = path.join(root, 'remote-master.git');
  fs.mkdirSync(bareMaster, { recursive: true });
  gitCmd(bareMaster, ['init', '--bare', '-b', 'master']);

  const seedRepo = path.join(root, 'seed');
  fs.mkdirSync(path.join(seedRepo, 'sessions'), { recursive: true });
  gitCmd(seedRepo, ['init', '-b', 'master']);
  fs.writeFileSync(path.join(seedRepo, '.gitignore'), '*.tmp\n', 'utf8');
  gitCmd(seedRepo, ['add', '-A']);
  gitCmd(seedRepo, ['-c', 'user.name=Seed', '-c', 'user.email=seed@local', 'commit', '-m', 'seed master']);
  gitCmd(seedRepo, ['remote', 'add', 'origin', bareMaster]);
  gitCmd(seedRepo, ['push', '-u', 'origin', 'master']);

  const vaultMaster = path.join(root, 'vault-master');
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

  await initVault(vaultMaster, {
    remoteUrl: bareMaster,
    machine: 'PC-MASTER',
    configPath: path.join(root, 'cfg-master.json'),
  });

  const masterRes = await syncVault(
    makeTestConfig(vaultMaster, 'PC-MASTER', {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      claude: { enabled: false, paths: [] },
      codex: { enabled: true, paths: [srcCodex] },
    }),
    { pull: true, exportLocal: true, push: true },
  );
  assert.equal(masterRes.pulled, true);
  assert.equal(masterRes.pushed, true);
  assert.equal(masterRes.indexed.count, 1);

  assert.equal(gitCmd(vaultMaster, ['symbolic-ref', '--short', 'HEAD']).trim(), 'master');
  const remoteHeads = gitCmd(bareMaster, ['branch', '--list']).trim();
  assert.match(remoteHeads, /\bmaster\b/);
  assert.doesNotMatch(remoteHeads, /\bmain\b/);

  // 确认 .git/info/exclude 保护生效，.local/ 从未被提交到远端
  const trackedMaster = gitCmd(vaultMaster, ['ls-files']).split(/\r?\n/).filter(Boolean);
  assert.ok(!trackedMaster.some((f) => f.startsWith('.local/')));
});

test('watch: chokidar daemon detects new session files, debounces sync, supports triggerNow & clean close', async (t) => {
  const root = makeTempDir('av-watch-v2-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const claudeDir = path.join(root, 'claude-watch');
  fs.mkdirSync(claudeDir, { recursive: true });

  await initVault(vaultDir, {
    machine: 'WATCH-PC',
    configPath: path.join(root, 'watch-cfg.json'),
  });

  const events: WatchDaemonEvent[] = [];
  let resolveSyncDone!: () => void;
  const syncDonePromise = new Promise<void>((resolve) => {
    resolveSyncDone = resolve;
  });

  const cfg = makeTestConfig(vaultDir, 'WATCH-PC', {
    antigravity: { enabled: false, paths: [] },
    dsh: { enabled: false, paths: [] },
    claude: { enabled: true, paths: [claudeDir] },
    codex: { enabled: false, paths: [] },
  });

  const daemon = startWatchDaemon(cfg, {
    debounceMs: 120,
    maxWaitMs: 600,
    push: false,
    onEvent: (ev) => {
      events.push(ev);
      if (ev.type === 'sync_complete' && (ev.result?.indexed.count ?? 0) >= 1) {
        resolveSyncDone();
      }
    },
  });

  try {
    assert.deepEqual(daemon.watchedPaths, [path.resolve(claudeDir)]);

    // 稍等 watcher 就绪后再写入新会话文件
    await new Promise((r) => setTimeout(r, 150));

    fs.writeFileSync(
      path.join(claudeDir, 'live.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'watch-live-sess-1',
        cwd: 'D:/Code/watch-demo',
        timestamp: '2026-11-29T10:00:00.000Z',
        message: { role: 'user', content: 'Triggered by chokidar watch daemon' },
      }) + '\n',
      'utf8',
    );

    await Promise.race([
      syncDonePromise,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error('Watch daemon timed out waiting for sync_complete')), 8000),
      ),
    ]);

    assert.ok(events.some((e) => e.type === 'change'));
    assert.ok(events.some((e) => e.type === 'sync_complete'));
    assert.equal(loadIndex(vaultDir).length, 1);
    assert.equal(loadIndex(vaultDir)[0]!.id, 'watch-live-sess-1');

    // 验证 triggerNow() 也可立即同步
    const manualRes = await daemon.triggerNow();
    assert.equal(manualRes.indexed.count, 1);
    assert.ok(fs.existsSync(getVaultDbPath(vaultDir)));
  } finally {
    await daemon.close();
  }

  assert.ok(events.some((e) => e.type === 'stopped'));
});

test('projects & projectExact: listProjects grouping, gitBranch, Unassigned, FTS5/LIKE search filter & exact project isolation', (t) => {
  const root = makeTempDir('av-projects-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 未初始化目录执行 listProjects 应只读返回空且不创建任何目录或 SQLite
  const missingVault = path.join(root, 'missing-vault');
  const emptyProjects = listProjects(missingVault);
  assert.deepEqual(emptyProjects, {
    projects: [],
    totalSessions: 0,
    facets: { agents: [], machines: [], projects: [] },
  });
  assert.equal(fs.existsSync(missingVault), false);

  const vaultDir = path.join(root, 'vault');
  writeSessionsToVault(vaultDir, [
    {
      id: 'proj-app-old',
      agent: 'antigravity',
      title: 'App initial architecture',
      machine: 'PC-A',
      project: 'D:/Code/app',
      git: { branch: 'feat/dock', commit: '111aaaa' },
      createdAt: '2026-11-28T09:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
      turns: [
        { role: 'user', timestamp: '2026-11-28T09:00:00.000Z', text: 'Design SessionDock backend.' },
        { role: 'assistant', timestamp: '2026-11-28T10:00:00.000Z', text: 'Backend architecture ready.' },
      ],
    },
    {
      id: 'proj-app-new',
      agent: 'claude',
      title: 'App follow-up without git metadata',
      machine: 'PC-B',
      project: 'D:/Code/app',
      createdAt: '2026-11-28T11:30:00.000Z',
      updatedAt: '2026-11-28T12:00:00.000Z',
      turns: [
        { role: 'user', timestamp: '2026-11-28T11:30:00.000Z', text: '讨论会话分组视图实现。' },
        { role: 'assistant', timestamp: '2026-11-28T11:45:00.000Z', text: '分组视图方案已确认。' },
        { role: 'user', timestamp: '2026-11-28T12:00:00.000Z', text: '补充单元测试。' },
      ],
    },
    {
      id: 'proj-app-v2-only',
      agent: 'codex',
      title: 'App V2 SQLite migration',
      machine: 'PC-B',
      project: 'D:/Code/app-v2',
      git: { branch: 'main', commit: '222bbbb' },
      createdAt: '2026-11-28T10:30:00.000Z',
      updatedAt: '2026-11-28T11:00:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-28T10:30:00.000Z',
          text: 'Optimize SQLite trigram search for 会话同步.',
        },
      ],
    },
    {
      id: 'proj-unassigned-1',
      agent: 'dsh',
      title: 'Quick standalone scratchpad',
      machine: 'PC-A',
      project: '',
      createdAt: '2026-11-28T08:00:00.000Z',
      updatedAt: '2026-11-28T08:30:00.000Z',
      turns: [
        { role: 'user', timestamp: '2026-11-28T08:00:00.000Z', text: 'Unassigned session check.' },
      ],
    },
  ]);

  // 1) 全量聚合：按 latestUpdatedAt DESC 排序，校验 count / totalTurns / agents / machines / gitBranch / Unassigned
  const allProjects = listProjects(vaultDir);
  assert.equal(allProjects.totalSessions, 4);
  assert.equal(allProjects.projects.length, 3);
  assert.deepEqual(
    allProjects.projects.map((p) => p.project),
    ['D:/Code/app', 'D:/Code/app-v2', ''],
  );

  const appGroup = allProjects.projects[0]!;
  assert.equal(appGroup.displayName, 'app');
  assert.equal(appGroup.sessionCount, 2);
  assert.equal(appGroup.totalTurns, 5);
  assert.equal(appGroup.latestUpdatedAt, '2026-11-28T12:00:00.000Z');
  assert.deepEqual(appGroup.agents, ['antigravity', 'claude']);
  assert.deepEqual(appGroup.machines, ['PC-A', 'PC-B']);
  // 即便最新一条会话缺少 git_branch，仍回溯取该项目最近一条非空 git_branch
  assert.equal(appGroup.gitBranch, 'feat/dock');

  const appV2Group = allProjects.projects[1]!;
  assert.equal(appV2Group.displayName, 'app-v2');
  assert.equal(appV2Group.sessionCount, 1);
  assert.equal(appV2Group.gitBranch, 'main');

  const unassignedGroup = allProjects.projects[2]!;
  assert.equal(unassignedGroup.project, '');
  assert.equal(unassignedGroup.displayName, 'Unassigned');
  assert.equal(unassignedGroup.sessionCount, 1);
  assert.deepEqual(unassignedGroup.agents, ['dsh']);

  // 2) 搜索 query 过滤（长词 FTS5 trigram + 2 字中文 LIKE 降级）
  const ftsProjects = listProjects(vaultDir, { query: 'SQLite' });
  assert.equal(ftsProjects.totalSessions, 1);
  assert.equal(ftsProjects.projects.length, 1);
  assert.equal(ftsProjects.projects[0]!.project, 'D:/Code/app-v2');

  const shortCnProjects = listProjects(vaultDir, { query: '会话' });
  assert.equal(shortCnProjects.totalSessions, 2);
  assert.deepEqual(
    shortCnProjects.projects.map((p) => ({ project: p.project, count: p.sessionCount })),
    [
      { project: 'D:/Code/app', count: 1 },
      { project: 'D:/Code/app-v2', count: 1 },
    ],
  );

  // 3) agent / machine / since 过滤
  const claudeProjects = listProjects(vaultDir, { agent: 'claude' });
  assert.equal(claudeProjects.projects.length, 1);
  assert.equal(claudeProjects.projects[0]!.project, 'D:/Code/app');
  assert.equal(claudeProjects.projects[0]!.sessionCount, 1);

  const sinceProjects = listProjects(vaultDir, { since: '2026-11-28T11:30:00.000Z' });
  assert.equal(sinceProjects.totalSessions, 1);
  assert.equal(sinceProjects.projects[0]!.project, 'D:/Code/app');

  // 4) projectExact 精确隔离：D:/Code/app 绝不误命中 D:/Code/app-v2，且 "" 精确匹配未分配会话
  const substringApp = listSessions(vaultDir, { project: 'D:/Code/app' });
  assert.equal(substringApp.length, 3);

  const exactApp = listSessionsPaged(vaultDir, { projectExact: 'D:/Code/app' });
  assert.equal(exactApp.total, 2);
  assert.ok(exactApp.sessions.every((s) => s.project === 'D:/Code/app'));

  const exactUnassigned = listSessionsPaged(vaultDir, { projectExact: '' });
  assert.equal(exactUnassigned.total, 1);
  assert.equal(exactUnassigned.sessions[0]!.id, 'proj-unassigned-1');

  const exactSearch = searchSessionsPaged(vaultDir, {
    query: '会话',
    projectExact: 'D:/Code/app-v2',
  });
  assert.equal(exactSearch.total, 1);
  assert.equal(exactSearch.results[0]!.id, 'proj-app-v2-only');
});

test('store: Windows drive-letter normalization & pruneSubagentNoise (dryRun vs delete + SQLite sync)', (t) => {
  const root = makeTempDir('av-prune-noise-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) 验证 Windows 盘符大小写与斜杠统一规范化
  const normA = normalizeSessionToCanonical({
    id: 'drive-case-1',
    agent: 'antigravity',
    project: 'd:\\Code\\antigravity\\会话同步\\',
    turns: [{ role: 'user', text: 'hello' }],
  });
  assert.equal(normA.project, 'D:/Code/antigravity/会话同步');

  const normDriveOnly = normalizeSessionToCanonical({
    id: 'drive-case-2',
    agent: 'antigravity',
    project: 'd:',
    turns: [{ role: 'user', text: 'hello' }],
  });
  assert.equal(normDriveOnly.project, 'D:');

  const vaultDir = path.join(root, 'vault');
  const noiseUuid1 = '11111111-2222-3333-4444-555555555555';
  const noiseUuid2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const codexNoiseUuid = '99999999-8888-7777-6666-555555555555';

  writeSessionsToVault(vaultDir, [
    // Antigravity Swarm/子代理噪声 1：仅 assistant 轮次、标题为原始 UUID
    {
      id: noiseUuid1,
      agent: 'antigravity',
      title: noiseUuid1,
      machine: 'PC-A',
      project: 'd:/Code/unified-proj',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:05:00.000Z',
      turns: [{ role: 'assistant', timestamp: '2026-12-01T10:00:00.000Z', text: 'Worker output only.' }],
    },
    // Antigravity Swarm/子代理噪声 2：空轮次、仅产物、标题为 UUID
    {
      id: noiseUuid2,
      agent: 'antigravity',
      title: noiseUuid2,
      machine: 'PC-A',
      project: '',
      createdAt: '2026-12-01T10:10:00.000Z',
      updatedAt: '2026-12-01T10:10:00.000Z',
      turns: [],
      artifacts: [{ name: 'scratch.md', content: 'internal note' }],
    },
    // 真实人类会话（包含 user 轮次，且 lowercase 盘符会被规范为 D:/Code/unified-proj）
    {
      id: 'real-human-session-1',
      agent: 'antigravity',
      title: 'Fix Windows drive normalization',
      machine: 'PC-A',
      project: 'd:/Code/unified-proj',
      createdAt: '2026-12-01T11:00:00.000Z',
      updatedAt: '2026-12-01T11:10:00.000Z',
      turns: [
        { role: 'user', timestamp: '2026-12-01T11:00:00.000Z', text: 'Please unify drive casing.' },
        { role: 'assistant', timestamp: '2026-12-01T11:10:00.000Z', text: 'Done!' },
      ],
    },
    // 带显式人工标题的零 user 轮次会话：安全防误删，不应被 prune 清理
    {
      id: 'manual-import-1',
      agent: 'antigravity',
      title: 'Manual Notes Import',
      machine: 'PC-A',
      project: 'D:/Code/unified-proj',
      createdAt: '2026-12-01T11:20:00.000Z',
      updatedAt: '2026-12-01T11:20:00.000Z',
      turns: [{ role: 'assistant', timestamp: '2026-12-01T11:20:00.000Z', text: 'Imported summary.' }],
    },
    // 其他 Agent 的零 user 轮次 UUID 会话：默认仅扫 antigravity 时不触碰，agent='all' 时可清理
    {
      id: codexNoiseUuid,
      agent: 'codex',
      title: codexNoiseUuid,
      machine: 'PC-A',
      project: 'D:/Code/unified-proj',
      createdAt: '2026-12-01T11:30:00.000Z',
      updatedAt: '2026-12-01T11:30:00.000Z',
      turns: [],
    },
  ]);

  // 验证 d:/Code/unified-proj 与 D:/Code/unified-proj 在 SQLite 项目分组中已合并为同一个分组
  const groupedBefore = listProjects(vaultDir);
  const unifiedGroups = groupedBefore.projects.filter((p) => p.project.toLowerCase().includes('unified-proj'));
  assert.equal(unifiedGroups.length, 1);
  assert.equal(unifiedGroups[0]!.project, 'D:/Code/unified-proj');
  assert.equal(loadIndex(vaultDir).length, 5);

  // 2) dryRun: true 仅预演匹配列表，不删文件也不改动索引
  const dryRes = pruneSubagentNoise(vaultDir, { agent: 'antigravity', dryRun: true });
  assert.equal(dryRes.scanned, 4);
  assert.equal(dryRes.matched, 2);
  assert.equal(dryRes.removed, 0);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.files.length, 2);
  assert.equal(loadIndex(vaultDir).length, 5);

  // 3) dryRun: false 实际删除 2 条 Antigravity 噪声并刷新 SQLite
  const pruneRes = pruneSubagentNoise(vaultDir, { agent: 'antigravity', dryRun: false });
  assert.equal(pruneRes.scanned, 4);
  assert.equal(pruneRes.matched, 2);
  assert.equal(pruneRes.removed, 2);
  assert.equal(pruneRes.dryRun, false);
  for (const rel of pruneRes.files) {
    assert.equal(fs.existsSync(path.join(vaultDir, ...rel.split('/'))), false);
  }
  const remaining = loadIndex(vaultDir);
  assert.equal(remaining.length, 3);
  assert.ok(remaining.some((r) => r.id === 'real-human-session-1'));
  assert.ok(remaining.some((r) => r.id === 'manual-import-1'));
  assert.ok(remaining.some((r) => r.id === codexNoiseUuid));

  // 4) agent: 'all' 清理其余 Agent 的噪声会话
  const pruneAll = pruneSubagentNoise(vaultDir, { agent: 'all', dryRun: false });
  assert.equal(pruneAll.matched, 1);
  assert.equal(pruneAll.removed, 1);
  assert.equal(loadIndex(vaultDir).length, 2);
});

test('watch: UTF-8 ISO-timestamped logFile creation and maxLogBytes rotation to .1', async (t) => {
  const root = makeTempDir('av-watch-log-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const claudeDir = path.join(root, 'claude-src');
  fs.mkdirSync(claudeDir, { recursive: true });
  await initVault(vaultDir, {
    machine: 'LOG-PC',
    configPath: path.join(root, 'cfg.json'),
  });

  const logFile = path.join(root, 'nested-logs', 'watch.log');
  const rotatedLogFile = `${logFile}.1`;

  const cfg = makeTestConfig(vaultDir, 'LOG-PC', {
    antigravity: { enabled: false, paths: [] },
    dsh: { enabled: false, paths: [] },
    claude: { enabled: true, paths: [claudeDir] },
    codex: { enabled: false, paths: [] },
  });

  const daemon = startWatchDaemon(cfg, {
    debounceMs: 100,
    maxWaitMs: 400,
    push: false,
    logFile,
    // 单条日志约 120~175 字节；设 320 字节上限，使 started + 第1次 sync 写入后，第2次 sync 稳定触发一次轮转至 .1
    maxLogBytes: 320,
  });

  try {
    await daemon.triggerNow();
    await daemon.triggerNow();
  } finally {
    await daemon.close();
  }

  assert.ok(fs.existsSync(logFile), 'watch.log should be created automatically with parent dir');
  assert.ok(fs.existsSync(rotatedLogFile), 'watch.log.1 should exist after exceeding maxLogBytes');

  const rawCurrent = fs.readFileSync(logFile);
  const rawRotated = fs.readFileSync(rotatedLogFile);
  // 确认纯 UTF-8 编码（无 UTF-16LE 空字节）
  assert.equal(rawCurrent.includes(0x00), false);
  assert.equal(rawRotated.includes(0x00), false);
  assert.ok(rawCurrent.length <= 320);

  const currentText = rawCurrent.toString('utf8');
  const rotatedText = rawRotated.toString('utf8');

  assert.match(rotatedText, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[session-dock watch\]/m);
  assert.match(rotatedText, /\[session-dock watch\] started /);
  assert.match(rotatedText, /\[session-dock watch\] SessionDock sync complete/);
  assert.match(currentText, /\[session-dock watch\] SessionDock sync complete/);
  assert.match(currentText, /\[session-dock watch\] stopped/);
});

test('dsh sanitization: store readSession (all modes & legacy .md), SQLite FTS5 index & idempotent cleanDshSessionsInVault', (t) => {
  const root = makeTempDir('av-clean-dsh-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const dshMonthDir = path.join(vaultDir, 'sessions', 'dsh', '2026-11');
  fs.mkdirSync(dshMonthDir, { recursive: true });

  // 直接落盘一份模拟从远端机器同步下来的未清洗历史 DSH JSON
  const dirtyJsonPath = path.join(dshMonthDir, 'session-remote-dirty-001.json');
  fs.writeFileSync(
    dirtyJsonPath,
    JSON.stringify(
      {
        schemaVersion: 2,
        id: 'session-remote-dirty-001',
        agent: 'dsh',
        title: 'Remote Uncleaned DSH Session',
        machine: 'Home-PC',
        project: 'D:/Code/dsh-proj',
        createdAt: '2026-11-20T09:00:00.000Z',
        updatedAt: '2026-11-20T09:10:00.000Z',
        sourceHash: 'legacyhash123456',
        turnCount: 8,
        turns: [
          {
            role: 'user',
            timestamp: '2026-11-20T09:00:00.000Z',
            text: 'The approval policy changed from "ask" to "never" (changed by the user).',
            tools: [],
          },
          {
            role: 'user',
            timestamp: '2026-11-20T09:01:00.000Z',
            text: 'How do I check WSL2 status?',
            tools: [],
          },
          {
            role: 'user',
            timestamp: '2026-11-20T09:01:05.000Z',
            text: '<system-reminder>\nSkill catalog dump should not appear',
            tools: [],
          },
          {
            role: 'user',
            timestamp: '2026-11-20T09:01:10.000Z',
            text: 'Time sampled while preparing turn 1, step 1: 2026-11-20T09:01:10+08:00',
            tools: [],
          },
          {
            role: 'assistant',
            timestamp: '2026-11-20T09:02:00.000Z',
            text: 'Let me inspect WSL with pwsh first.',
            tools: ['pwsh'],
          },
          {
            role: 'user',
            timestamp: '2026-11-20T09:03:00.000Z',
            text: 'Background subagent 12345678-90ab-cdef-1234-567890abcdef finished and will do no further work unless you send it more.',
            tools: [],
          },
          {
            role: 'assistant',
            timestamp: '2026-11-20T09:04:00.000Z',
            text: '',
            tools: ['read'],
          },
          {
            role: 'assistant',
            timestamp: '2026-11-20T09:05:00.000Z',
            text: '<think>secret internal thought process</think>\nRun `wsl --status` to inspect your setup.',
            tools: [],
          },
        ],
        artifacts: [],
      },
      null,
      2,
    ),
    'utf8',
  );

  // 同时落盘一份旧版 v0.1 Markdown DSH 文件（包含思考旁白与系统注入）
  const legacyMdPath = path.join(vaultDir, 'sessions', 'dsh', '2026-10_legacy-dirty-dsh.md');
  fs.writeFileSync(
    legacyMdPath,
    sessionToMarkdown({
      id: 'legacy-dirty-dsh',
      agent: 'dsh',
      title: 'Legacy Dirty DSH MD',
      machine: 'LAPTOP-OLD',
      project: 'D:/Code/legacy-dsh',
      createdAt: '2026-10-15T10:00:00.000Z',
      updatedAt: '2026-10-15T10:05:00.000Z',
      turns: [
        { role: 'user', timestamp: '2026-10-15T10:00:00.000Z', text: 'Current runtime context. Snapshot', tools: [] },
        { role: 'user', timestamp: '2026-10-15T10:01:00.000Z', text: 'Legacy real question?', tools: [] },
        { role: 'assistant', timestamp: '2026-10-15T10:02:00.000Z', text: 'Intermediate narration before grep.', tools: ['grep'] },
        { role: 'assistant', timestamp: '2026-10-15T10:03:00.000Z', text: '<think>md hidden</think>Legacy final answer.', tools: [] },
      ],
    }),
    'utf8',
  );

  // 1) SQLite 索引应自动清洗 turn_count、preview 与 FTS5 body_text（即使磁盘尚未原地重写）
  const indexed = listSessions(vaultDir, { agent: 'dsh' });
  assert.equal(indexed.length, 2);
  const remoteRow = indexed.find((r) => r.id === 'session-remote-dirty-001')!;
  assert.equal(remoteRow.turn_count, 2);
  assert.equal(remoteRow.preview, 'How do I check WSL2 status?');

  const legacyRow = indexed.find((r) => r.id === 'legacy-dirty-dsh')!;
  assert.equal(legacyRow.turn_count, 2);
  assert.equal(legacyRow.preview, 'Legacy real question?');

  // 思考过程与系统注入词不得进入 FTS5 全文检索；真实答复可命中
  assert.equal(searchSessions(vaultDir, { query: 'secret internal thought process' }).length, 0);
  assert.equal(searchSessions(vaultDir, { query: 'Skill catalog dump should not appear' }).length, 0);
  assert.equal(searchSessions(vaultDir, { query: 'wsl --status' }).length, 1);

  // 2) readSession 全部 4 种模式与 legacy .md full 模式均返回去思考后的干净内容
  for (const mode of ['full', 'compact', 'resume_pack', 'json'] as const) {
    const readRes = readSession(vaultDir, 'session-remote-dirty-001', { agent: 'dsh', mode });
    assert.equal(readRes.session.turnCount, 2);
    assert.equal(readRes.session.turns.length, 2);
    assert.deepEqual(readRes.session.turns[1]!.tools, ['pwsh', 'read']);
    assert.doesNotMatch(readRes.content, /secret internal thought process/);
    assert.doesNotMatch(readRes.content, /Let me inspect WSL with pwsh first/);
    assert.doesNotMatch(readRes.content, /Skill catalog dump/);
    assert.match(readRes.content, /wsl --status/);
  }
  const legacyFull = readSession(vaultDir, 'legacy-dirty-dsh', { agent: 'dsh', mode: 'full' });
  assert.doesNotMatch(legacyFull.content, /md hidden/);
  assert.doesNotMatch(legacyFull.content, /Intermediate narration before grep/);
  assert.match(legacyFull.content, /Legacy final answer\./);

  // 3) cleanDshSessionsInVault: dryRun -> rewrite -> 二次运行完全幂等
  const dry = cleanDshSessionsInVault(vaultDir, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.scanned, 1);
  assert.equal(dry.matched, 1);
  assert.equal(dry.cleaned, 0);
  assert.equal(dry.turnsBefore, 8);
  assert.equal(dry.turnsAfter, 2);

  const cleaned = cleanDshSessionsInVault(vaultDir, { dryRun: false });
  assert.equal(cleaned.dryRun, false);
  assert.equal(cleaned.matched, 1);
  assert.equal(cleaned.cleaned, 1);
  assert.equal(cleaned.turnsBefore, 8);
  assert.equal(cleaned.turnsAfter, 2);

  const onDisk = JSON.parse(fs.readFileSync(dirtyJsonPath, 'utf8')) as {
    turnCount: number;
    turns: Array<{ role: string; text: string; tools: string[] }>;
  };
  assert.equal(onDisk.turnCount, 2);
  assert.equal(onDisk.turns[0]!.text, 'How do I check WSL2 status?');
  assert.equal(onDisk.turns[1]!.text, 'Run `wsl --status` to inspect your setup.');
  assert.deepEqual(onDisk.turns[1]!.tools, ['pwsh', 'read']);

  const secondPass = cleanDshSessionsInVault(vaultDir, { dryRun: false });
  assert.equal(secondPass.scanned, 1);
  assert.equal(secondPass.matched, 0);
  assert.equal(secondPass.cleaned, 0);
  assert.equal(secondPass.turnsBefore, 2);
  assert.equal(secondPass.turnsAfter, 2);
});
