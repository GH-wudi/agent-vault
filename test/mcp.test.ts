/**
 * SessionDock MCP Server（官方 `@modelcontextprotocol/sdk`）与 `setup-mcp` 集成测试套件
 *
 * 覆盖范围：
 * 1. 通过 SDK `Client` + `InMemoryTransport` 测试全部 4 个 Tools（list / search / get / sync）及 `serverInfo.name === 'session-dock'`；
 * 2. 跨 Agent 相同 ID 消歧（不传 `agent` 报错，传 `agent` 精确命中）与 4 种 mode；
 * 3. `resources/templates/list`、`resources/list`、`resources/read`（含 URI 特殊字符编码/解码）；
 * 4. 真实裸 Git 仓库下的 MCP Lazy Pull TTL（过期触发拉取、TTL 内跳过）；
 * 5. 真实子进程 `bin/session-dock-mcp.ts` stdio JSON-RPC 零 stdout 污染验证；
 * 6. `setup-mcp`（键名 `'session-dock'`、默认 `process.execPath`、省略 `--vault`、`--use-path-node`、`claudeHook`、备份与畸形 JSON 保护）。
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startMcpServer } from '../src/mcp/server.ts';
import { buildMcpSnippets, runSetupMcp } from '../src/setup-mcp.ts';
import type { SessionInput } from '../src/types.ts';
import { writeSessionsToVault } from '../src/vault/store.ts';
import { initVault, syncVault } from '../src/vault/sync.ts';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'session-dock-mcp.ts');
const CLI_BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'session-dock.ts');

function gitCmd(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function getFirstTextContent(result: { content?: unknown[] }): string {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  assert.ok(first && typeof first === 'object' && 'text' in first);
  return String((first as { text: unknown }).text);
}

interface TempFixture {
  root: string;
  vaultDir: string;
  claudeDir: string;
  configPath: string;
}

function makeTempFixture(): TempFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-dock-mcp-test-'));
  const vaultDir = path.join(root, 'vault');
  const claudeDir = path.join(root, 'claude-projects');
  const configPath = path.join(root, 'config.json');

  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  const config = {
    vaultDir,
    machine: 'TEST-PC-A',
    redactSecrets: true,
    agents: {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      claude: { enabled: true, paths: [claudeDir] },
      codex: { enabled: false, paths: [] },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  const sessions: SessionInput[] = [
    {
      id: 'ag-1111-aaaa',
      agent: 'antigravity',
      title: 'Fix OAuth Token Refresh Bug',
      machine: 'PC-ALPHA',
      project: 'D:/Code/auth-service',
      createdAt: '2026-11-28T10:00:00.000Z',
      updatedAt: '2026-11-28T10:30:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-28T10:00:00.000Z',
          text: 'Please debug the OAuth refresh token rotation bug in auth-service.',
        },
        {
          role: 'assistant',
          timestamp: '2026-11-28T10:15:00.000Z',
          text: 'Found race condition in refreshToken() when concurrent requests arrive.',
          tools: ['read_file', 'run_command'],
        },
      ],
      artifacts: [
        {
          name: 'implementation_plan.md',
          content: '# Plan\nAdd mutex around refresh token exchange.',
        },
      ],
    },
    {
      id: 'dsh-2222-bbbb',
      agent: 'dsh',
      title: 'Optimize WebSocket Reconnect Logic',
      machine: 'PC-BETA',
      project: 'D:/Code/realtime-gateway',
      createdAt: '2026-11-29T12:00:00.000Z',
      updatedAt: '2026-11-29T12:45:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-29T12:00:00.000Z',
          text: 'Implement exponential backoff for WebSocket reconnects. 优化断线重连策略。',
        },
        {
          role: 'assistant',
          timestamp: '2026-11-29T12:45:00.000Z',
          text: 'Added jittered backoff with max delay 30s.',
          tools: ['edit_file'],
        },
      ],
      artifacts: [],
    },
  ];

  writeSessionsToVault(vaultDir, sessions, { redact: true });

  return { root, vaultDir, claudeDir, configPath };
}

describe('SessionDock Official SDK MCP Server & Setup Utility (v0.2.0)', () => {
  let fixture: TempFixture;
  let client: Client;
  let closeServer: () => Promise<void>;

  before(async () => {
    fixture = makeTempFixture();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const started = await startMcpServer({
      configOverrides: {
        vaultDir: fixture.vaultDir,
        configPath: fixture.configPath,
      },
      transport: serverTransport,
    });
    closeServer = () => started.server.close();

    client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  after(async () => {
    await client?.close();
    await closeServer?.();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  test('server info reports session-dock name and dynamic package.json version', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'),
    ) as { version: string };
    const serverVersion = client.getServerVersion();
    assert.equal(serverVersion?.name, 'session-dock');
    assert.equal(serverVersion?.version, pkg.version);

    const caps = client.getServerCapabilities();
    assert.ok(caps?.tools);
    assert.ok(caps?.resources);

    const pong = await client.ping();
    assert.ok(pong !== undefined);
  });

  test('tools/list exposes all 4 stable vault_* tools with Zod v4 schemas', async () => {
    const res = await client.listTools();
    const names = res.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'vault_list_sessions',
      'vault_search_sessions',
      'vault_get_session',
      'vault_sync',
    ]);

    const listTool = res.tools.find((t) => t.name === 'vault_list_sessions');
    assert.ok(listTool?.inputSchema.properties?.since);
    assert.ok(listTool?.inputSchema.properties?.offset);

    const searchTool = res.tools.find((t) => t.name === 'vault_search_sessions');
    assert.deepEqual(searchTool?.inputSchema.required, ['query']);

    const getTool = res.tools.find((t) => t.name === 'vault_get_session');
    assert.deepEqual(getTool?.inputSchema.required, ['id']);
    assert.ok(getTool?.inputSchema.properties?.agent);
    const modeProp = getTool?.inputSchema.properties?.mode as { enum?: string[] } | undefined;
    assert.deepEqual(modeProp?.enum, ['resume_pack', 'compact', 'full', 'json']);

    const syncTool = res.tools.find((t) => t.name === 'vault_sync');
    assert.ok(syncTool?.inputSchema.properties?.fullRescan);
  });

  test('vault_list_sessions & vault_search_sessions support filters, since, pagination, and Chinese queries', async () => {
    const listRes = await client.callTool({
      name: 'vault_list_sessions',
      arguments: { agent: 'antigravity' },
    });
    assert.equal(listRes.isError, false);
    const listPayload = JSON.parse(getFirstTextContent(listRes as { content?: unknown[] })) as {
      total: number;
      sessions: Array<{ id: string }>;
      facets: { agents: string[]; machines: string[]; projects: string[] };
    };
    assert.equal(listPayload.total, 1);
    assert.equal(listPayload.sessions[0].id, 'ag-1111-aaaa');
    assert.ok(listPayload.facets.agents.includes('dsh'));

    const sinceRes = await client.callTool({
      name: 'vault_list_sessions',
      arguments: { since: '2026-11-29T00:00:00.000Z', limit: 10, offset: 0 },
    });
    const sincePayload = JSON.parse(getFirstTextContent(sinceRes as { content?: unknown[] })) as {
      total: number;
      sessions: Array<{ id: string }>;
    };
    assert.equal(sincePayload.total, 1);
    assert.equal(sincePayload.sessions[0].id, 'dsh-2222-bbbb');

    const pagedRes = await client.callTool({
      name: 'vault_list_sessions',
      arguments: { limit: 1, offset: 1 },
    });
    const pagedPayload = JSON.parse(getFirstTextContent(pagedRes as { content?: unknown[] })) as {
      total: number;
      offset: number;
      limit: number;
      sessions: Array<{ id: string }>;
    };
    assert.equal(pagedPayload.total, 2);
    assert.equal(pagedPayload.offset, 1);
    assert.equal(pagedPayload.sessions.length, 1);

    const searchRes = await client.callTool({
      name: 'vault_search_sessions',
      arguments: { query: 'jittered backoff' },
    });
    assert.equal(searchRes.isError, false);
    const searchPayload = JSON.parse(getFirstTextContent(searchRes as { content?: unknown[] })) as {
      total: number;
      results: Array<{ id: string }>;
    };
    assert.equal(searchPayload.total, 1);
    assert.equal(searchPayload.results[0].id, 'dsh-2222-bbbb');

    const cnRes = await client.callTool({
      name: 'vault_search_sessions',
      arguments: { query: '重连' },
    });
    assert.equal(cnRes.isError, false);
    const cnPayload = JSON.parse(getFirstTextContent(cnRes as { content?: unknown[] })) as {
      total: number;
      results: Array<{ id: string }>;
    };
    assert.equal(cnPayload.total, 1);
    assert.equal(cnPayload.results[0].id, 'dsh-2222-bbbb');

    const badSearchRes = await client.callTool({
      name: 'vault_search_sessions',
      arguments: { query: '   ' },
    });
    assert.equal(badSearchRes.isError, true);
  });

  test('vault_get_session supports all 4 modes and cross-agent disambiguation', async () => {
    const resumeRes = await client.callTool({
      name: 'vault_get_session',
      arguments: { id: 'ag-1111', mode: 'resume_pack' },
    });
    assert.equal(resumeRes.isError, false);
    assert.match(getFirstTextContent(resumeRes as { content?: unknown[] }), /Fix OAuth Token Refresh Bug/);

    const jsonRes = await client.callTool({
      name: 'vault_get_session',
      arguments: { id: 'ag-1111-aaaa', mode: 'json' },
    });
    assert.equal(jsonRes.isError, false);
    const parsedJson = JSON.parse(getFirstTextContent(jsonRes as { content?: unknown[] })) as {
      schemaVersion: number;
      id: string;
    };
    assert.equal(parsedJson.schemaVersion, 2);
    assert.equal(parsedJson.id, 'ag-1111-aaaa');

    writeSessionsToVault(
      fixture.vaultDir,
      [
        {
          id: 'shared-id-999',
          agent: 'antigravity',
          title: 'Antigravity Shared ID Session',
          machine: 'PC-ALPHA',
          project: 'D:/Code/app',
          createdAt: '2026-11-28T16:00:00.000Z',
          updatedAt: '2026-11-28T16:05:00.000Z',
          turns: [{ role: 'user', timestamp: '', text: 'Antigravity specific prompt' }],
        },
        {
          id: 'shared-id-999',
          agent: 'dsh',
          title: 'DSH Shared ID Session',
          machine: 'PC-BETA',
          project: 'D:/Code/app',
          createdAt: '2026-11-28T16:10:00.000Z',
          updatedAt: '2026-11-28T16:15:00.000Z',
          turns: [{ role: 'user', timestamp: '', text: 'DSH specific prompt' }],
        },
        {
          id: 'special id#1',
          agent: 'claude',
          title: 'Encoded URI Session',
          machine: 'PC-GAMMA',
          project: 'D:/Code/app',
          createdAt: '2026-11-28T16:20:00.000Z',
          updatedAt: '2026-11-28T16:25:00.000Z',
          turns: [{ role: 'user', timestamp: '', text: 'Encoded URI round-trip prompt' }],
        },
      ],
      { redact: true },
    );

    const ambigRes = await client.callTool({
      name: 'vault_get_session',
      arguments: { id: 'shared-id-999', mode: 'full' },
    });
    assert.equal(ambigRes.isError, true);
    assert.match(getFirstTextContent(ambigRes as { content?: unknown[] }), /Ambiguous/i);

    const agRes = await client.callTool({
      name: 'vault_get_session',
      arguments: { id: 'shared-id-999', agent: 'antigravity', mode: 'full' },
    });
    assert.equal(agRes.isError, false);
    assert.match(getFirstTextContent(agRes as { content?: unknown[] }), /Antigravity specific prompt/);

    const dshRes = await client.callTool({
      name: 'vault_get_session',
      arguments: { id: 'shared-id-999', agent: 'dsh', mode: 'full' },
    });
    assert.equal(dshRes.isError, false);
    assert.match(getFirstTextContent(dshRes as { content?: unknown[] }), /DSH specific prompt/);

    const missingRes = await client.callTool({
      name: 'vault_get_session',
      arguments: { id: 'does-not-exist' },
    });
    assert.equal(missingRes.isError, true);
  });

  test('resources/templates/list, resources/list, and resources/read work with URI encoding and disambiguation', async () => {
    const templatesRes = await client.listResourceTemplates();
    assert.equal(templatesRes.resourceTemplates.length, 1);
    assert.equal(templatesRes.resourceTemplates[0].uriTemplate, 'vault://sessions/{agent}/{id}');
    assert.equal(templatesRes.resourceTemplates[0].mimeType, 'text/markdown');

    const listRes = await client.listResources();
    const uris = new Set(listRes.resources.map((r) => r.uri));
    assert.equal(uris.has('vault://sessions/antigravity/ag-1111-aaaa'), true);
    assert.equal(uris.has('vault://sessions/antigravity/shared-id-999'), true);
    assert.equal(uris.has('vault://sessions/dsh/shared-id-999'), true);
    assert.equal(uris.has('vault://sessions/claude/special%20id%231'), true);

    const agRead = await client.readResource({
      uri: 'vault://sessions/antigravity/shared-id-999',
    });
    assert.equal(agRead.contents[0].mimeType, 'text/markdown');
    assert.ok('text' in agRead.contents[0]);
    assert.match(agRead.contents[0].text, /Antigravity specific prompt/);

    const dshRead = await client.readResource({
      uri: 'vault://sessions/dsh/shared-id-999',
    });
    assert.ok('text' in dshRead.contents[0]);
    assert.match(dshRead.contents[0].text, /DSH specific prompt/);

    const encodedRead = await client.readResource({
      uri: 'vault://sessions/claude/special%20id%231',
    });
    assert.ok('text' in encodedRead.contents[0]);
    assert.match(encodedRead.contents[0].text, /Encoded URI round-trip prompt/);

    await assert.rejects(() => client.readResource({ uri: 'file:///etc/passwd' }));
    await assert.rejects(() =>
      client.readResource({ uri: 'vault://sessions/antigravity/missing-id' }),
    );
  });

  test('vault_sync exports local Claude fixture into vault', async () => {
    const projectSubdir = path.join(fixture.claudeDir, 'demo-project');
    fs.mkdirSync(projectSubdir, { recursive: true });
    const jsonlPath = path.join(projectSubdir, 'claude-3333-cccc.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-3333-cccc',
        cwd: 'D:\\Code\\demo-project',
        timestamp: '2026-11-28T15:00:00.000Z',
        message: { role: 'user', content: 'Add health check endpoint.' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-3333-cccc',
        cwd: 'D:\\Code\\demo-project',
        timestamp: '2026-11-28T15:05:00.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet',
          content: [
            { type: 'text', text: 'Implemented GET /healthz returning 200 OK.' },
            { type: 'tool_use', name: 'Write' },
          ],
        },
      }),
    ];
    fs.writeFileSync(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

    const syncRes = await client.callTool({
      name: 'vault_sync',
      arguments: { pull: false, exportLocal: true, push: false, fullRescan: true },
    });
    assert.equal(syncRes.isError, false);
    const summary = JSON.parse(getFirstTextContent(syncRes as { content?: unknown[] })) as {
      exported: { written: number };
      indexed: { count: number };
    };
    assert.equal(summary.exported.written >= 1 || summary.indexed.count >= 6, true);

    const listRes = await client.callTool({
      name: 'vault_list_sessions',
      arguments: { agent: 'claude' },
    });
    const listPayload = JSON.parse(getFirstTextContent(listRes as { content?: unknown[] })) as {
      sessions: Array<{ id: string }>;
    };
    assert.equal(
      listPayload.sessions.some((s) => s.id === 'claude-3333-cccc'),
      true,
    );
  });

  test('lazy pull TTL fetches remote updates on demand and skips within TTL window', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-dock-mcp-lazy-'));
    try {
      const bareRemote = path.join(tmp, 'remote.git');
      fs.mkdirSync(bareRemote, { recursive: true });
      gitCmd(bareRemote, ['init', '--bare', '-b', 'main']);

      const vaultA = path.join(tmp, 'vault-a');
      const vaultB = path.join(tmp, 'vault-b');
      const cfgA = path.join(tmp, 'cfg-a.json');
      const cfgB = path.join(tmp, 'cfg-b.json');

      await initVault(vaultA, { remoteUrl: bareRemote, machine: 'PC-A', configPath: cfgA });
      await initVault(vaultB, { remoteUrl: bareRemote, machine: 'PC-B', configPath: cfgB });

      writeSessionsToVault(vaultA, [
        {
          id: 'remote-lazy-001',
          agent: 'antigravity',
          title: 'Remote Lazy Pull Session 1',
          machine: 'PC-A',
          project: 'D:/Code/lazy',
          createdAt: '2026-12-01T08:00:00.000Z',
          updatedAt: '2026-12-01T08:05:00.000Z',
          turns: [{ role: 'user', timestamp: '', text: 'Synced from PC-A' }],
        },
      ]);
      await syncVault(
        { vaultDir: vaultA, machine: 'PC-A', agents: {} },
        { pull: false, exportLocal: false, push: true },
      );

      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      const started = await startMcpServer({
        configOverrides: {
          vaultDir: vaultB,
          configPath: cfgB,
          mcp: { lazyPullTtlSeconds: 600 },
        },
        transport: sTrans,
      });
      const lazyClient = new Client({ name: 'lazy-test-client', version: '1.0.0' });
      await lazyClient.connect(cTrans);

      try {
        const firstList = await lazyClient.callTool({
          name: 'vault_list_sessions',
          arguments: {},
        });
        assert.equal(firstList.isError, false);
        const firstPayload = JSON.parse(
          getFirstTextContent(firstList as { content?: unknown[] }),
        ) as {
          sessions: Array<{ id: string }>;
          lazyPull?: { pulled: boolean };
        };
        assert.equal(firstPayload.lazyPull?.pulled, true);
        assert.equal(
          firstPayload.sessions.some((s) => s.id === 'remote-lazy-001'),
          true,
        );

        writeSessionsToVault(vaultA, [
          {
            id: 'remote-lazy-002',
            agent: 'antigravity',
            title: 'Remote Lazy Pull Session 2',
            machine: 'PC-A',
            project: 'D:/Code/lazy',
            createdAt: '2026-12-01T09:00:00.000Z',
            updatedAt: '2026-12-01T09:05:00.000Z',
            turns: [{ role: 'user', timestamp: '', text: 'Second commit from PC-A' }],
          },
        ]);
        await syncVault(
          { vaultDir: vaultA, machine: 'PC-A', agents: {} },
          { pull: false, exportLocal: false, push: true },
        );

        const secondList = await lazyClient.callTool({
          name: 'vault_list_sessions',
          arguments: {},
        });
        const secondPayload = JSON.parse(
          getFirstTextContent(secondList as { content?: unknown[] }),
        ) as {
          sessions: Array<{ id: string }>;
          lazyPull?: { pulled: boolean };
        };
        assert.equal(secondPayload.lazyPull, undefined);
        assert.equal(
          secondPayload.sessions.some((s) => s.id === 'remote-lazy-002'),
          false,
        );
      } finally {
        await lazyClient.close();
        await started.server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('bin/session-dock-mcp.ts stdio subprocess speaks clean JSON-RPC with zero stdout pollution', async () => {
    const child = spawn(
      process.execPath,
      [MCP_BIN_PATH, '--vault', fixture.vaultDir, '--config', fixture.configPath],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );

    let stdoutData = '';
    let stderrData = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutData += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrData += chunk.toString('utf8');
    });

    const requests = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'stdio-probe', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'vault_list_sessions', arguments: {} },
      },
      { jsonrpc: '2.0', id: 4, method: 'resources/templates/list', params: {} },
      { jsonrpc: '2.0', id: 5, method: 'resources/list', params: {} },
    ];

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });

    assert.equal(exitCode, 0, `stderr was: ${stderrData}`);
    const responseLines = stdoutData
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    assert.equal(responseLines.length, 5, `stdout was:\n${stdoutData}`);

    const parsed = responseLines.map(
      (line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> },
    );
    const byId = new Map(parsed.map((p) => [p.id, p]));
    assert.deepEqual([...byId.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
    assert.equal((byId.get(1)?.result as { serverInfo?: { name: string } })?.serverInfo?.name, 'session-dock');
    assert.equal((byId.get(3)?.result as { isError?: boolean })?.isError, false);
    const templates = (byId.get(4)?.result as { resourceTemplates?: Array<{ uriTemplate: string }> })
      ?.resourceTemplates;
    assert.equal(templates?.[0]?.uriTemplate, 'vault://sessions/{agent}/{id}');
    const resources = (byId.get(5)?.result as { resources?: unknown[] })?.resources;
    assert.ok((resources?.length ?? 0) >= 2);
  });

  test('setup-mcp uses session-dock server key, process.execPath default, omits --vault unless explicit, includes claudeHook, backs up & rejects malformed JSON', () => {
    const defaultSnippets = buildMcpSnippets({ projectRoot: PROJECT_ROOT });
    assert.equal(defaultSnippets.antigravity.serverName, 'session-dock');
    assert.equal(defaultSnippets.antigravity.mcpServers['session-dock'].command, process.execPath);
    assert.deepEqual(defaultSnippets.antigravity.mcpServers['session-dock'].args, [MCP_BIN_PATH]);
    assert.match(defaultSnippets.claude.command, /claude mcp add session-dock --/);
    assert.match(defaultSnippets.claude.command, /session-dock-mcp\.ts/);
    assert.doesNotMatch(defaultSnippets.claude.command, /--vault/);
    assert.match(defaultSnippets.codex.toml, /\[mcp_servers\.session-dock\]/);
    assert.match(defaultSnippets.dshGuide, /SESSION_DOCK_RELAY_KEY/);

    assert.ok(defaultSnippets.claudeHook.hooks.Stop.length === 1);
    assert.match(defaultSnippets.claudeHook.command, /export --agents claude/);
    assert.ok(defaultSnippets.claudeHook.command.includes(CLI_BIN_PATH));
    assert.match(defaultSnippets.claudeHook.settingsPath, /\.claude[\\/]+settings\.json$/);

    const explicitSnippets = buildMcpSnippets({
      vaultDir: fixture.vaultDir,
      projectRoot: PROJECT_ROOT,
      usePathNode: true,
    });
    assert.equal(explicitSnippets.antigravity.mcpServers['session-dock'].command, 'node');
    assert.deepEqual(explicitSnippets.antigravity.mcpServers['session-dock'].args, [
      MCP_BIN_PATH,
      '--vault',
      fixture.vaultDir,
    ]);
    assert.match(explicitSnippets.claude.command, /--vault/);

    const targetPath = path.join(fixture.root, 'mcp', 'mcp_config.json');
    const dryRun = runSetupMcp({
      projectRoot: PROJECT_ROOT,
      apply: false,
      targetPath,
    });
    assert.equal(dryRun.applied, false);
    assert.equal(dryRun.backupPath, null);
    assert.equal(fs.existsSync(targetPath), false);

    const firstApply = runSetupMcp({
      projectRoot: PROJECT_ROOT,
      apply: true,
      targetPath,
    });
    assert.equal(firstApply.applied, true);
    assert.equal(firstApply.backupPath, null);
    assert.equal(fs.existsSync(targetPath), true);

    fs.writeFileSync(
      targetPath,
      JSON.stringify({ mcpServers: { other: { command: 'echo', args: ['hi'] } } }, null, 2),
      'utf8',
    );
    const secondApply = runSetupMcp({
      vaultDir: fixture.vaultDir,
      projectRoot: PROJECT_ROOT,
      apply: true,
      targetPath,
    });
    assert.equal(secondApply.applied, true);
    assert.ok(secondApply.backupPath && fs.existsSync(secondApply.backupPath));
    const merged = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    assert.ok(merged.mcpServers.other);
    assert.deepEqual(merged.mcpServers['session-dock'].args, [
      MCP_BIN_PATH,
      '--vault',
      fixture.vaultDir,
    ]);

    const badJsonPath = path.join(fixture.root, 'mcp', 'broken.json');
    fs.writeFileSync(badJsonPath, '{ invalid json', 'utf8');
    assert.throws(
      () =>
        runSetupMcp({
          vaultDir: fixture.vaultDir,
          projectRoot: PROJECT_ROOT,
          apply: true,
          targetPath: badJsonPath,
        }),
      /malformed JSON/i,
    );
    assert.equal(fs.readFileSync(badJsonPath, 'utf8'), '{ invalid json');
  });
});
