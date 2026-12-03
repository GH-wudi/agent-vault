/**
 * SessionDock HTTP Web 工作台服务端与离线 UI 构建产物测试套件
 *
 * 覆盖范围：
 * 1. `GET /` 与 `ui.html`：SessionDock 品牌与内联 SVG Logo、零 `>AV<` 残留、零外部 CDN、Dark/Light 主题、Projects/Timeline 切换与 Markdown/highlight.js/DOMPurify；
 * 2. `GET /api/projects`：精确项目分组聚合、计数、Git 分支、Unassigned 处理、搜索/Agent 过滤；
 * 3. `GET /api/sessions`：`projectExact` 精确隔离（含 `""` 未归属与前缀不串台）、`project` 子串过滤、facets、since、全文检索、分页与非法参数 `400`；
 * 4. `GET /api/sessions/:agent/:id` 与 `GET /api/sessions/:id`：4 种模式、跨 Agent 相同 ID 消歧（`409` vs `200`）、路径穿越 `400`；
 * 5. 安全中间件：DNS Rebinding (`Host` -> `403`)、CSRF (`Origin` / `Sec-Fetch-Site` -> `403`、缺失 `application/json` -> `415`)；
 * 6. `POST /api/sync`：本地 Codex 夹具导出、`fullRescan`、错误码校验（`400`/`404`/`405`）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { ProjectGroupSummary, SessionInput } from '../src/types.ts';
import { writeSessionsToVault } from '../src/vault/store.ts';
import { startViewerServer } from '../src/viewer/server.ts';

interface ViewerFixture {
  root: string;
  vaultDir: string;
  codexDir: string;
  configPath: string;
}

function makeViewerFixture(): ViewerFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-dock-viewer-test-'));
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

  const sessions: SessionInput[] = [
    {
      id: 'shared-prefix-001',
      agent: 'antigravity',
      title: 'Build Offline Viewer SPA',
      machine: 'PC-OFFICE',
      project: 'D:/Code/app',
      git: { branch: 'feat/ui', commit: 'abc1234567' },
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
          text: 'Built server.ts and bundled offline ui.html with zero CDN imports.',
          tools: ['write_file'],
        },
      ],
      artifacts: [
        {
          name: 'walkthrough.md',
          content: '# Walkthrough\nVerified offline routes and clipboard fallback.',
        },
      ],
    },
    {
      id: 'shared-prefix-002',
      agent: 'dsh',
      title: 'Zstd Multi-Frame Decompression',
      machine: 'PC-HOME',
      project: 'D:/Code/app-v2',
      git: { branch: 'main', commit: 'def9876543' },
      createdAt: '2026-11-29T11:00:00.000Z',
      updatedAt: '2026-11-29T11:30:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-29T11:00:00.000Z',
          text: 'Decompress concatenated Zstd frames cleanly.',
        },
        {
          role: 'assistant',
          timestamp: '2026-11-29T11:30:00.000Z',
          text: 'Implemented magic header scanning across concatenated frames.',
          tools: ['edit_file', 'run_command'],
        },
      ],
      artifacts: [],
    },
    {
      id: 'dup-cross-agent',
      agent: 'antigravity',
      title: 'Duplicate ID on Antigravity',
      machine: 'PC-OFFICE',
      project: 'D:/Code/shared-proj',
      createdAt: '2026-11-30T08:00:00.000Z',
      updatedAt: '2026-11-30T08:10:00.000Z',
      turns: [{ role: 'user', timestamp: '', text: 'Antigravity duplicate body' }],
    },
    {
      id: 'dup-cross-agent',
      agent: 'dsh',
      title: 'Duplicate ID on DSH',
      machine: 'PC-HOME',
      project: 'D:/Code/shared-proj',
      createdAt: '2026-11-30T09:00:00.000Z',
      updatedAt: '2026-11-30T09:10:00.000Z',
      turns: [{ role: 'user', timestamp: '', text: 'DSH duplicate body' }],
    },
    {
      id: 'unassigned-sess-001',
      agent: 'claude',
      title: 'Scratchpad Without Project',
      machine: 'PC-HOME',
      project: '',
      createdAt: '2026-11-27T07:00:00.000Z',
      updatedAt: '2026-11-27T07:15:00.000Z',
      turns: [{ role: 'user', timestamp: '', text: 'Quick standalone question.' }],
    },
  ];

  writeSessionsToVault(vaultDir, sessions, { redact: true });

  return { root, vaultDir, codexDir, configPath };
}

function sendRawHttpRequest(options: {
  baseUrl: string;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(options.baseUrl);
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: options.method ?? 'GET',
        path: options.reqPath,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('SessionDock HTTP Viewer Server & Offline UI (v0.2.0)', () => {
  let fixture: ViewerFixture;
  let server: http.Server;
  let baseUrl: string;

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
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  test('GET / returns SessionDock offline UI with inline SVG branding, dark/light themes, zero >AV<, and zero CDN', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^text\/html/i);
    const html = await res.text();
    assert.match(html, /SessionDock/);
    assert.match(html, /<svg\b/);
    assert.equal(/>AV</.test(html), false, 'Must not contain legacy >AV< badge');
    assert.match(html, /Copy Resume Pack/);
    assert.match(html, /Sync Local/);
    assert.match(html, /Pull &amp; Sync/);
    assert.match(html, /Sync &amp; Push/);
    assert.match(html, /id="modeProjectsBtn"/);
    assert.match(html, /id="modeTimelineBtn"/);
    assert.match(html, /id="themeToggleBtn"/);
    assert.match(html, /id="expandToggleBtn"/);
    assert.match(html, /\[data-theme="light"\]/);
    assert.match(html, /\.hljs-keyword/);
    assert.match(html, /markdown-body/);
    assert.match(html, /code-copy-btn/);
    assert.equal(/\/\*__SESSION_DOCK_CLIENT_BUNDLE__\*\//.test(html), false);
    assert.equal(
      /https?:\/\/[^"'\s]*(?:cdn\.|unpkg|jsdelivr|googleapis|cdnjs)/i.test(html),
      false,
    );
  });

  test('GET /api/projects aggregates by exact project, supports search/agent filters, and handles Unassigned', async () => {
    const res = await fetch(`${baseUrl}/api/projects`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      projects: ProjectGroupSummary[];
      totalSessions: number;
      facets: { agents: string[]; machines: string[]; projects: string[] };
      vaultDir: string;
    };
    assert.equal(data.totalSessions, 5);
    assert.equal(data.projects.length, 4);
    assert.equal(data.vaultDir, path.resolve(fixture.vaultDir));

    // 按 latestUpdatedAt 倒序：shared-proj (Nov 30) 排在首位
    assert.equal(data.projects[0].project, 'D:/Code/shared-proj');
    assert.equal(data.projects[0].displayName, 'shared-proj');
    assert.equal(data.projects[0].sessionCount, 2);
    assert.deepEqual(data.projects[0].agents, ['antigravity', 'dsh']);

    const appGroup = data.projects.find((p) => p.project === 'D:/Code/app');
    assert.ok(appGroup);
    assert.equal(appGroup.displayName, 'app');
    assert.equal(appGroup.sessionCount, 1);
    assert.equal(appGroup.gitBranch, 'feat/ui');

    const unassignedGroup = data.projects.find((p) => p.project === '');
    assert.ok(unassignedGroup);
    assert.equal(unassignedGroup.displayName, 'Unassigned');
    assert.equal(unassignedGroup.sessionCount, 1);

    // 搜索关键词时仅返回命中项目及精准命中计数
    const searchProjRes = await fetch(`${baseUrl}/api/projects?q=concatenated`);
    const searchProjData = (await searchProjRes.json()) as {
      projects: ProjectGroupSummary[];
      totalSessions: number;
    };
    assert.equal(searchProjData.totalSessions, 1);
    assert.equal(searchProjData.projects.length, 1);
    assert.equal(searchProjData.projects[0].project, 'D:/Code/app-v2');
  });

  test('GET /api/sessions supports projectExact (including empty Unassigned) alongside substring project, facets, since, and pagination', async () => {
    // 精确匹配 D:/Code/app 不得串台命中 D:/Code/app-v2
    const exactAppRes = await fetch(
      `${baseUrl}/api/sessions?projectExact=${encodeURIComponent('D:/Code/app')}`,
    );
    assert.equal(exactAppRes.status, 200);
    const exactAppData = (await exactAppRes.json()) as {
      total: number;
      sessions: Array<{ id: string; project: string }>;
    };
    assert.equal(exactAppData.total, 1);
    assert.equal(exactAppData.sessions[0].id, 'shared-prefix-001');

    // 空 ?projectExact= 精确匹配未归属项目的会话
    const unassignedRes = await fetch(`${baseUrl}/api/sessions?projectExact=`);
    assert.equal(unassignedRes.status, 200);
    const unassignedData = (await unassignedRes.json()) as {
      total: number;
      sessions: Array<{ id: string; project: string }>;
    };
    assert.equal(unassignedData.total, 1);
    assert.equal(unassignedData.sessions[0].id, 'unassigned-sess-001');

    // 原有 ?project= 子串过滤同时命中 D:/Code/app 与 D:/Code/app-v2
    const subProjRes = await fetch(`${baseUrl}/api/sessions?project=Code/app`);
    const subProjData = (await subProjRes.json()) as { total: number };
    assert.equal(subProjData.total, 2);

    const allRes = await fetch(`${baseUrl}/api/sessions`);
    const allData = (await allRes.json()) as {
      total: number;
      offset: number;
      sessions: Array<{ id: string }>;
      facets: { agents: string[]; machines: string[]; projects: string[] };
    };
    assert.equal(allData.total, 5);
    assert.equal(allData.offset, 0);
    assert.deepEqual(allData.facets.agents, ['antigravity', 'claude', 'dsh']);
    assert.deepEqual(allData.facets.machines, ['PC-HOME', 'PC-OFFICE']);

    const pagedRes = await fetch(`${baseUrl}/api/sessions?limit=2&offset=2`);
    const pagedData = (await pagedRes.json()) as {
      total: number;
      offset: number;
      limit: number;
      sessions: Array<{ id: string }>;
    };
    assert.equal(pagedData.total, 5);
    assert.equal(pagedData.offset, 2);
    assert.equal(pagedData.limit, 2);
    assert.equal(pagedData.sessions.length, 2);

    const sinceRes = await fetch(
      `${baseUrl}/api/sessions?since=${encodeURIComponent('2026-11-30T00:00:00.000Z')}`,
    );
    const sinceData = (await sinceRes.json()) as { total: number };
    assert.equal(sinceData.total, 2);

    const badLimitRes = await fetch(`${baseUrl}/api/sessions?limit=abc`);
    assert.equal(badLimitRes.status, 400);

    const badOffsetRes = await fetch(`${baseUrl}/api/sessions?offset=-1`);
    assert.equal(badOffsetRes.status, 400);
  });

  test('GET /api/sessions/:agent/:id & :id handle disambiguation, modes, and traversal protection', async () => {
    const dupAmbig = await fetch(`${baseUrl}/api/sessions/dup-cross-agent`);
    assert.equal(dupAmbig.status, 409);

    const dupAg = await fetch(`${baseUrl}/api/sessions/antigravity/dup-cross-agent?mode=full`);
    assert.equal(dupAg.status, 200);
    const dupAgData = (await dupAg.json()) as { session: { agent: string; content: string } };
    assert.equal(dupAgData.session.agent, 'antigravity');
    assert.match(dupAgData.session.content, /Antigravity duplicate body/);

    const dupDsh = await fetch(`${baseUrl}/api/sessions/dsh/dup-cross-agent?mode=full`);
    assert.equal(dupDsh.status, 200);
    const dupDshData = (await dupDsh.json()) as { session: { agent: string; content: string } };
    assert.equal(dupDshData.session.agent, 'dsh');
    assert.match(dupDshData.session.content, /DSH duplicate body/);

    const dupQuery = await fetch(`${baseUrl}/api/sessions/dup-cross-agent?agent=dsh&mode=json`);
    assert.equal(dupQuery.status, 200);
    const dupQueryData = (await dupQuery.json()) as {
      session: { mode: string; content: string };
    };
    assert.equal(dupQueryData.session.mode, 'json');
    assert.equal(JSON.parse(dupQueryData.session.content).agent, 'dsh');

    const fullRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-001?mode=full`);
    assert.equal(fullRes.status, 200);
    const fullData = (await fullRes.json()) as {
      session: { turns: unknown[]; artifacts: Array<{ name: string }> };
    };
    assert.equal(fullData.session.turns.length, 2);
    assert.equal(fullData.session.artifacts[0].name, 'walkthrough.md');

    const resumeRes = await fetch(
      `${baseUrl}/api/sessions/shared-prefix-001?mode=resume_pack&maxChars=5000`,
    );
    assert.equal(resumeRes.status, 200);

    const badModeRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-001?mode=xml`);
    assert.equal(badModeRes.status, 400);

    const notFoundRes = await fetch(`${baseUrl}/api/sessions/nonexistent-id`);
    assert.equal(notFoundRes.status, 404);

    const ambiguousPrefixRes = await fetch(`${baseUrl}/api/sessions/shared-prefix-`);
    assert.equal(ambiguousPrefixRes.status, 409);

    const encodedSlashRes = await fetch(`${baseUrl}/api/sessions/bad%2fid`);
    assert.equal(encodedSlashRes.status, 400);

    const rawTraversal = await sendRawHttpRequest({
      baseUrl,
      reqPath: '/api/sessions/%2e%2e',
    });
    assert.equal(rawTraversal.statusCode, 400);
  });

  test('security middleware blocks DNS rebinding (Host) and CSRF (Origin / Sec-Fetch-Site / Content-Type)', async () => {
    const evilHostSessions = await sendRawHttpRequest({
      baseUrl,
      reqPath: '/api/sessions',
      headers: { Host: 'evil.example:4789' },
    });
    assert.equal(evilHostSessions.statusCode, 403);

    const evilHostProjects = await sendRawHttpRequest({
      baseUrl,
      reqPath: '/api/projects',
      headers: { Host: 'attacker.invalid' },
    });
    assert.equal(evilHostProjects.statusCode, 403);

    const evilOriginRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pull: false, exportLocal: false, push: false }),
    });
    assert.equal(evilOriginRes.status, 403);

    const crossSiteRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pull: false, exportLocal: false, push: false }),
    });
    assert.equal(crossSiteRes.status, 403);

    const missingCtRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(missingCtRes.status, 415);

    const textPlainRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(textPlainRes.status, 415);

    const sameOriginRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ pull: false, exportLocal: false, push: false }),
    });
    assert.equal(sameOriginRes.status, 200);
  });

  test('POST /api/sync exports local fixture and validates inputs & HTTP methods', async () => {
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
      body: JSON.stringify({ pull: false, exportLocal: true, push: false, fullRescan: true }),
    });
    assert.equal(syncRes.status, 200);
    const syncData = (await syncRes.json()) as { indexed: { count: number } };
    assert.ok(syncData.indexed.count >= 6);

    const afterRes = await fetch(`${baseUrl}/api/sessions?agent=codex`);
    const afterData = (await afterRes.json()) as { sessions: Array<{ id: string }> };
    assert.equal(
      afterData.sessions.some((s) => s.id === 'codex-003-eeee'),
      true,
    );

    const badJsonRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJsonRes.status, 400);

    const badFlagRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullRescan: 'yes' }),
    });
    assert.equal(badFlagRes.status, 400);

    const wrongMethodRes = await fetch(`${baseUrl}/api/sessions`, { method: 'DELETE' });
    assert.equal(wrongMethodRes.status, 405);

    const unknownRouteRes = await fetch(`${baseUrl}/api/unknown`);
    assert.equal(unknownRouteRes.status, 404);
  });

  test('viewer API cleans un-sanitized legacy DSH JSON on disk during listing, search, full & resume_pack read', async () => {
    const dshDir = path.join(fixture.vaultDir, 'sessions', 'dsh', '2026-11');
    fs.mkdirSync(dshDir, { recursive: true });
    const dirtyId = 'dirty-remote-dsh';
    fs.writeFileSync(
      path.join(dshDir, `${dirtyId}.json`),
      JSON.stringify(
        {
          schemaVersion: 2,
          id: dirtyId,
          agent: 'dsh',
          title: 'Dirty Remote DSH Viewer Test',
          machine: 'REMOTE-HOME',
          project: 'D:/Code/dsh-viewer-clean',
          createdAt: '2026-11-29T12:00:00.000Z',
          updatedAt: '2026-11-29T12:05:00.000Z',
          sourceHash: 'oldhash000000',
          turnCount: 6,
          turns: [
            { role: 'user', timestamp: '2026-11-29T12:00:00.000Z', text: '<system-reminder>\nSkill dump', tools: [] },
            { role: 'user', timestamp: '2026-11-29T12:01:00.000Z', text: 'Real viewer question', tools: [] },
            { role: 'user', timestamp: '2026-11-29T12:01:10.000Z', text: 'Current runtime context. Snapshot', tools: [] },
            { role: 'assistant', timestamp: '2026-11-29T12:02:00.000Z', text: 'Thinking aloud before grep...', tools: ['grep'] },
            { role: 'assistant', timestamp: '2026-11-29T12:03:00.000Z', text: '', tools: ['read'] },
            { role: 'assistant', timestamp: '2026-11-29T12:05:00.000Z', text: '<think>hidden viewer thought</think>Clean viewer answer.', tools: [] },
          ],
          artifacts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const listRes = await fetch(`${baseUrl}/api/sessions?agent=dsh&projectExact=${encodeURIComponent('D:/Code/dsh-viewer-clean')}`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as {
      sessions: Array<{ id: string; turn_count: number; preview: string }>;
    };
    assert.equal(listData.sessions.length, 1);
    assert.equal(listData.sessions[0]!.turn_count, 2);
    assert.equal(listData.sessions[0]!.preview, 'Real viewer question');

    const fullRes = await fetch(`${baseUrl}/api/sessions/dsh/${dirtyId}?mode=full`);
    assert.equal(fullRes.status, 200);
    const fullData = (await fullRes.json()) as {
      session: {
        turn_count: number;
        content: string;
        turns: Array<{ role: string; text: string; tools: string[] }>;
      };
    };
    assert.equal(fullData.session.turn_count, 2);
    assert.equal(fullData.session.turns.length, 2);
    assert.equal(fullData.session.turns[0]!.text, 'Real viewer question');
    assert.equal(fullData.session.turns[1]!.text, 'Clean viewer answer.');
    assert.deepEqual(fullData.session.turns[1]!.tools, ['grep', 'read']);
    assert.doesNotMatch(fullData.session.content, /Thinking aloud before grep/);
    assert.doesNotMatch(fullData.session.content, /hidden viewer thought/);
    assert.doesNotMatch(fullData.session.content, /Skill dump/);

    const resumeRes = await fetch(`${baseUrl}/api/sessions/dsh/${dirtyId}?mode=resume_pack`);
    assert.equal(resumeRes.status, 200);
    const resumeData = (await resumeRes.json()) as { session: { content: string } };
    assert.doesNotMatch(resumeData.session.content, /Thinking aloud before grep/);
    assert.match(resumeData.session.content, /Clean viewer answer\./);
  });
});
