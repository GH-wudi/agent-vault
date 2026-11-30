import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMcpHandler, startMcpServer } from '../src/mcp/server.mjs';
import { buildMcpSnippets, runSetupMcp } from '../src/setup-mcp.mjs';
import { rebuildIndex, writeSessionsToVault } from '../src/vault/store.mjs';

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const MCP_BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'agent-vault-mcp.mjs');

function makeTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-mcp-test-'));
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

  const sessions = [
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
      createdAt: '2026-11-28T12:00:00.000Z',
      updatedAt: '2026-11-28T12:45:00.000Z',
      turns: [
        {
          role: 'user',
          timestamp: '2026-11-28T12:00:00.000Z',
          text: 'Implement exponential backoff for WebSocket reconnects.',
        },
        {
          role: 'assistant',
          timestamp: '2026-11-28T12:45:00.000Z',
          text: 'Added jittered backoff with max delay 30s.',
          tools: ['edit_file'],
        },
      ],
      artifacts: [],
    },
  ];

  writeSessionsToVault(vaultDir, sessions, { redact: true });
  rebuildIndex(vaultDir);

  return { root, vaultDir, claudeDir, configPath };
}

describe('MCP Server & Setup Utility', () => {
  let fixture;
  let handler;

  before(() => {
    fixture = makeTempFixture();
    handler = createMcpHandler({
      configOverrides: {
        vaultDir: fixture.vaultDir,
        configPath: fixture.configPath,
      },
    });
  });

  after(() => {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  test('initialize, notifications/*, ping, and unknown method handling', async () => {
    const initRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(initRes.jsonrpc, '2.0');
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.protocolVersion, '2025-03-26');
    assert.deepEqual(initRes.result.capabilities, { tools: {}, resources: {} });
    assert.equal(initRes.result.serverInfo.name, 'agent-vault');

    const notifRes = await handler.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifRes, null);

    const anyNotifRes = await handler.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 99 },
    });
    assert.equal(anyNotifRes, null);

    const pingRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'ping',
    });
    assert.equal(pingRes.id, 0);
    assert.deepEqual(pingRes.result, {});

    const unknownRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'nonexistent/method',
    });
    assert.equal(unknownRes.error.code, -32601);
  });

  test('tools/list exposes all 4 tools with expected schemas', async () => {
    const res = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/list',
    });
    const names = res.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'vault_list_sessions',
      'vault_search_sessions',
      'vault_get_session',
      'vault_sync',
    ]);

    const searchTool = res.result.tools.find((t) => t.name === 'vault_search_sessions');
    assert.deepEqual(searchTool.inputSchema.required, ['query']);

    const getTool = res.result.tools.find((t) => t.name === 'vault_get_session');
    assert.deepEqual(getTool.inputSchema.required, ['id']);
    assert.deepEqual(getTool.inputSchema.properties.mode.enum, [
      'resume_pack',
      'compact',
      'full',
    ]);
  });

  test('tools/call handles list, search, get, and error conditions', async () => {
    const listRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'vault_list_sessions',
        arguments: { agent: 'antigravity' },
      },
    });
    assert.equal(listRes.result.isError, false);
    const listPayload = JSON.parse(listRes.result.content[0].text);
    assert.equal(listPayload.total, 1);
    assert.equal(listPayload.sessions[0].id, 'ag-1111-aaaa');

    const searchRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'vault_search_sessions',
        arguments: { query: 'jittered backoff' },
      },
    });
    assert.equal(searchRes.result.isError, false);
    const searchPayload = JSON.parse(searchRes.result.content[0].text);
    assert.equal(searchPayload.total, 1);
    assert.equal(searchPayload.results[0].id, 'dsh-2222-bbbb');

    const badSearchRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'vault_search_sessions',
        arguments: { query: '   ' },
      },
    });
    assert.equal(badSearchRes.result.isError, true);

    const getResumeRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'vault_get_session',
        arguments: { id: 'ag-1111', mode: 'resume_pack' },
      },
    });
    assert.equal(getResumeRes.result.isError, false);
    assert.match(getResumeRes.result.content[0].text, /Fix OAuth Token Refresh Bug/);

    const missingGetRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: {
        name: 'vault_get_session',
        arguments: { id: 'does-not-exist' },
      },
    });
    assert.equal(missingGetRes.result.isError, true);
  });

  test('tools/call vault_sync exports local fixture into temp vault', async () => {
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

    const syncRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: {
        name: 'vault_sync',
        arguments: { pull: false, exportLocal: true, push: false },
      },
    });
    assert.equal(syncRes.result.isError, false);
    const summary = JSON.parse(syncRes.result.content[0].text);
    assert.equal(summary.exported.written >= 1 || summary.indexed.count >= 3, true);

    const listRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name: 'vault_list_sessions',
        arguments: { agent: 'claude' },
      },
    });
    const listPayload = JSON.parse(listRes.result.content[0].text);
    assert.equal(listPayload.sessions.some((s) => s.id === 'claude-3333-cccc'), true);
  });

  test('resources/list and resources/read work for vault://sessions/<agent>/<id>', async () => {
    const listRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'resources/list',
    });
    assert.ok(listRes.result.resources.length >= 2);
    const agResource = listRes.result.resources.find(
      (r) => r.uri === 'vault://sessions/antigravity/ag-1111-aaaa',
    );
    assert.ok(agResource);
    assert.equal(agResource.mimeType, 'text/markdown');

    const readRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'resources/read',
      params: { uri: agResource.uri },
    });
    assert.equal(readRes.result.contents[0].uri, agResource.uri);
    assert.equal(readRes.result.contents[0].mimeType, 'text/markdown');
    assert.match(readRes.result.contents[0].text, /race condition in refreshToken/);

    const badUriRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'resources/read',
      params: { uri: 'file:///etc/passwd' },
    });
    assert.equal(badUriRes.error.code, -32602);
  });

  test('resources/list and resources/read disambiguate shared IDs across agents and encode URI segments', async () => {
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
    rebuildIndex(fixture.vaultDir);

    const listRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 23,
      method: 'resources/list',
    });
    const uris = new Set(listRes.result.resources.map((r) => r.uri));
    assert.equal(uris.has('vault://sessions/antigravity/shared-id-999'), true);
    assert.equal(uris.has('vault://sessions/dsh/shared-id-999'), true);
    assert.equal(uris.has('vault://sessions/claude/special%20id%231'), true);

    const agRead = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 24,
      method: 'resources/read',
      params: { uri: 'vault://sessions/antigravity/shared-id-999' },
    });
    assert.match(agRead.result.contents[0].text, /Antigravity specific prompt/);

    const dshRead = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 25,
      method: 'resources/read',
      params: { uri: 'vault://sessions/dsh/shared-id-999' },
    });
    assert.match(dshRead.result.contents[0].text, /DSH specific prompt/);

    const encodedRead = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 26,
      method: 'resources/read',
      params: { uri: 'vault://sessions/claude/special%20id%231' },
    });
    assert.match(encodedRead.result.contents[0].text, /Encoded URI round-trip prompt/);
  });

  test('startMcpServer handles chunked lines, CRLF, and malformed JSON cleanly', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let stdoutText = '';
    output.on('data', (chunk) => {
      stdoutText += chunk.toString('utf8');
    });

    const serverPromise = startMcpServer({
      configOverrides: {
        vaultDir: fixture.vaultDir,
        configPath: fixture.configPath,
      },
      input,
      output,
    });

    const msg1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const msg2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });

    input.write(msg1.slice(0, 12));
    input.write(`${msg1.slice(12)}\r\n${notif}\n`);
    input.write('{bad json}\n');
    input.write(`${msg2}\r\n`);
    input.end();

    await serverPromise;

    const lines = stdoutText.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].id, 1);
    assert.equal(lines[0].result.serverInfo.name, 'agent-vault');
    assert.equal(lines[1].error.code, -32700);
    assert.equal(lines[2].id, 2);
    assert.deepEqual(lines[2].result, {});
  });

  test('bin/agent-vault-mcp.mjs stdio process speaks clean JSON-RPC with zero stdout pollution', async () => {
    const child = spawn(
      process.execPath,
      [MCP_BIN_PATH, '--vault', fixture.vaultDir, '--config', fixture.configPath],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stdoutData = '';
    let stderrData = '';
    child.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderrData += chunk.toString('utf8');
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'vault_list_sessions', arguments: {} },
      },
      { jsonrpc: '2.0', id: 4, method: 'resources/list' },
    ];

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\r\n`);
    }
    child.stdin.end();

    const exitCode = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });

    assert.equal(exitCode, 0, `stderr was: ${stderrData}`);
    const responseLines = stdoutData.trim().split('\n');
    assert.equal(responseLines.length, 4);
    const parsed = responseLines.map((line) => JSON.parse(line));
    assert.deepEqual(
      parsed.map((p) => p.id),
      [1, 2, 3, 4],
    );
    assert.equal(parsed[2].result.isError, false);
    assert.ok(parsed[3].result.resources.length >= 2);
  });

  test('setup-mcp builds snippets, dry-runs safely, backs up existing JSON, and rejects malformed JSON', () => {
    const snippets = buildMcpSnippets({
      vaultDir: fixture.vaultDir,
      projectRoot: PROJECT_ROOT,
    });
    assert.match(snippets.antigravity.primaryConfigPath, /\.gemini[\\/]+config[\\/]+mcp_config\.json$/);
    assert.match(snippets.antigravity.legacyConfigPath, /\.gemini[\\/]+antigravity[\\/]+mcp_config\.json$/);
    assert.deepEqual(snippets.antigravity.mcpServers['agent-vault'].args, [
      MCP_BIN_PATH,
      '--vault',
      fixture.vaultDir,
    ]);
    assert.match(snippets.claude.command, /agent-vault-mcp\.mjs/);
    assert.match(snippets.codex.toml, /\[mcp_servers\.agent-vault\]/);
    assert.match(snippets.dshGuide, /dsh-relay/);

    const targetPath = path.join(fixture.root, 'mcp', 'mcp_config.json');
    const dryRun = runSetupMcp({
      vaultDir: fixture.vaultDir,
      projectRoot: PROJECT_ROOT,
      apply: false,
      targetPath,
    });
    assert.equal(dryRun.applied, false);
    assert.equal(dryRun.backupPath, null);
    assert.equal(fs.existsSync(targetPath), false);

    const firstApply = runSetupMcp({
      vaultDir: fixture.vaultDir,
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
    const merged = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    assert.ok(merged.mcpServers.other);
    assert.ok(merged.mcpServers['agent-vault']);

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
