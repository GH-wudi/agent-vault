import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { rebuildIndex, writeSessionsToVault } from '../src/vault/store.mjs';
import { startViewerServer } from '../src/viewer/server.mjs';

function makeViewerFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-viewer-test-'));
  const vaultDir = path.join(root, 'vault');
  const codexDir = path.join(root, 'codex-sessions');
  const configPath = path.join(root, 'config.json');

  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const config = {
    vaultDir,
    machine: 'VIEWER-TEST-PC',
    redactSecrets: true,
    agents: {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      claude: { enabled: false, paths: [] },
      codex: { enabled: true, paths: [codexDir] },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  const sessions = [
    {
      id: 'shared-prefix-001',
      agent: 'antigravity',
      title: 'Build Offline Viewer SPA',
      machine: 'PC-OFFICE',
      project: 'D:/Code/agent-vault',
      createdAt: '2026-11-28T08:00:00.000Z',
      updatedAt: '2026-11-28T09:00:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-28T08:00:00.000Z',
          text: 'Create an offline HTTP viewer with Copy Resume Pack button.',
        },
        {
          role: 'assistant',
          timestamp: '2026-11-28T09:00:00.000Z',
          text: 'Built server.mjs and ui.html with zero CDN imports.',
          tools: ['write_file'],
        },
      ],
      artifacts: [
        {
          name: 'walkthrough.md',
          content: 'Verified offline routes and clipboard fallback.',
        },
      ],
    },
    {
      id: 'shared-prefix-002',
      agent: 'dsh',
      title: 'Zstd Multi-Frame Decompression',
      machine: 'PC-HOME',
      project: 'D:/Code/dsh-tools',
      createdAt: '2026-11-28T11:00:00.000Z',
      updatedAt: '2026-11-28T11:30:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-28T11:00:00.000Z',
          text: 'Decompress concatenated Zstd frames cleanly.',
        },
        {
          role: 'assistant',
          timestamp: '2026-11-28T11:30:00.000Z',
          text: 'Implemented magic header scanning across concatenated frames.',
          tools: ['edit_file', 'run_command'],
        },
      ],
      artifacts: [],
    },
  ];

  writeSessionsToVault(vaultDir, sessions, { redact: true });
  rebuildIndex(vaultDir);

  return { root, vaultDir, codexDir, configPath };
}

describe('HTTP Viewer Server & UI', () => {
  let fixture;
  let server;
  let baseUrl;

  before(async () => {
    fixture = makeViewerFixture();
    const started = await startViewerServer({
      port: 0,
      host: '127.0.0.1',
      vaultDir: fixture.vaultDir,
      configOverrides: { configPath: fixture.configPath },
    });
    server = started.server;
    baseUrl = started.url;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  test('GET / returns self-contained HTML UI with zero CDN imports', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^text\/html/i);
    const html = await res.text();
    assert.match(html, /Agent Vault/);
    assert.match(html, /Copy Resume Pack/);
    assert.match(html, /Sync Local/);
    assert.equal(/https?:\/\/[^"'\s]*(?:cdn|unpkg|jsdelivr|googleapis)/i.test(html), false);
  });

  test('GET /api/sessions supports listing, filtering, search, and limit validation', async () => {
    const allRes = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(allRes.status, 200);
    const allData = await allRes.json();
    assert.equal(allData.total, 2);
    assert.equal(allData.sessions.length, 2);
    assert.equal(allData.vaultDir, path.resolve(fixture.vaultDir));

    const limitedRes = await fetch(`${baseUrl}/api/sessions?limit=1`);
    const limitedData = await limitedRes.json();
    assert.equal(limitedData.total, 2);
    assert.equal(limitedData.sessions.length, 1);

    const filterRes = await fetch(`${baseUrl}/api/sessions?agent=dsh&machine=PC-HOME`);
    const filterData = await filterRes.json();
    assert.equal(filterData.total, 1);
    assert.equal(filterData.sessions[0].id, 'shared-prefix-002');

    const searchRes = await fetch(`${baseUrl}/api/sessions?q=concatenated`);
    const searchData = await searchRes.json();
    assert.equal(searchData.total, 1);
    assert.equal(searchData.sessions[0].id, 'shared-prefix-002');

    const badLimitRes = await fetch(`${baseUrl}/api/sessions?limit=abc`);
    assert.equal(badLimitRes.status, 400);
    const badLimitData = await badLimitRes.json();
    assert.match(badLimitData.error, /Invalid limit/i);
  });

  test('GET /api/sessions/:id returns modes, turns, artifacts, and clean error codes', async () => {
    const fullRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-001?mode=full`);
    assert.equal(fullRes.status, 200);
    const fullData = await fullRes.json();
    assert.equal(fullData.session.id, 'shared-prefix-001');
    assert.equal(fullData.session.mode, 'full');
    assert.equal(fullData.session.turns.length, 2);
    assert.equal(fullData.session.artifacts.length, 1);
    assert.equal(fullData.session.artifacts[0].name, 'walkthrough.md');

    const resumeRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-001?mode=resume_pack`);
    assert.equal(resumeRes.status, 200);
    const resumeData = await resumeRes.json();
    assert.equal(resumeData.session.mode, 'resume_pack');
    assert.match(resumeData.session.content, /Build Offline Viewer SPA/);

    const compactRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-002?mode=compact`);
    assert.equal(compactRes.status, 200);
    const compactData = await compactRes.json();
    assert.equal(compactData.session.mode, 'compact');

    const badModeRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-001?mode=xml`);
    assert.equal(badModeRes.status, 400);

    const notFoundRes = await fetch(`${baseUrl}/api/sessions/nonexistent-id`);
    assert.equal(notFoundRes.status, 404);

    const ambiguousRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-`);
    assert.equal(ambiguousRes.status, 409);

    const encodedSlashRes = await fetch(`${baseUrl}/api/sessions/bad%2fid`);
    assert.equal(encodedSlashRes.status, 400);

    const rawTraversalStatus = await new Promise((resolve, reject) => {
      const target = new URL(baseUrl);
      const req = http.get(
        {
          hostname: target.hostname,
          port: target.port,
          path: '/api/sessions/%2e%2e',
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
    });
    assert.equal(rawTraversalStatus, 400);
  });

  test('POST /api/sync exports local fixture and handles method/JSON errors', async () => {
    const codexFile = path.join(fixture.codexDir, 'rollout-codex-003.jsonl');
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-11-28T16:00:00.000Z',
        payload: {
          id: 'codex-003-eeee',
          cwd: 'D:\\Code\\codex-app',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-28T16:01:00.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Write tests for viewer server.' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-28T16:02:00.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Added comprehensive HTTP viewer tests.' }],
        },
      }),
    ];
    fs.writeFileSync(codexFile, `${lines.join('\n')}\n`, 'utf8');

    const syncRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pull: false, exportLocal: true, push: false }),
    });
    assert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    assert.ok(syncData.indexed.count >= 3);

    const afterRes = await fetch(`${baseUrl}/api/sessions?agent=codex`);
    const afterData = await afterRes.json();
    assert.equal(afterData.sessions.some((s) => s.id === 'codex-003-eeee'), true);

    const badJsonRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJsonRes.status, 400);

    const wrongMethodRes = await fetch(`${baseUrl}/api/sessions`, { method: 'DELETE' });
    assert.equal(wrongMethodRes.status, 405);

    const unknownRouteRes = await fetch(`${baseUrl}/api/unknown`);
    assert.equal(unknownRouteRes.status, 404);
  });
});
