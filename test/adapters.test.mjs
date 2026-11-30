import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  DEFAULT_CONFIG_PATH,
  defaultConfig,
  expandHome,
  loadConfig,
  resolveVaultDir,
  saveConfig,
} from '../src/config.mjs';
import { redactSecrets } from '../src/utils/redact.mjs';
import {
  buildResumePack,
  parseSessionMarkdown,
  sanitizeId,
  sessionToMarkdown,
} from '../src/utils/markdown.mjs';
import { antigravityAdapter } from '../src/adapters/antigravity.mjs';
import { decodeWorkspaceSlug, dshAdapter } from '../src/adapters/dsh.mjs';
import { claudeAdapter } from '../src/adapters/claude.mjs';
import { codexAdapter } from '../src/adapters/codex.mjs';
import {
  ADAPTERS,
  collectAllSessions,
  listAdapters,
  registerAdapter,
} from '../src/adapters/registry.mjs';

function makeTempDir(t, prefix = 'agent-vault-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n',
    'utf8',
  );
}

test('config: expandHome, defaultConfig, loadConfig merge, saveConfig, resolveVaultDir', (t) => {
  const tmp = makeTempDir(t);
  const configPath = path.join(tmp, 'nested', 'config.json');

  assert.equal(expandHome('~'), path.normalize(os.homedir()));
  assert.equal(
    expandHome('~/sub/dir'),
    path.normalize(path.join(os.homedir(), 'sub', 'dir')),
  );
  assert.equal(
    expandHome('~\\win\\dir'),
    path.normalize(path.join(os.homedir(), 'win', 'dir')),
  );
  assert.ok(DEFAULT_CONFIG_PATH.endsWith(path.join('.agent-vault', 'config.json')));

  const def = defaultConfig();
  assert.equal(def.redactSecrets, true);
  assert.ok(def.agents.antigravity && def.agents.dsh && def.agents.claude && def.agents.codex);

  const customVault = path.join(tmp, 'vault-from-file');
  saveConfig(
    {
      vaultDir: customVault,
      machine: 'PC-FILE',
      agents: {
        dsh: { enabled: false },
      },
    },
    configPath,
  );

  const prevEnvConfig = process.env.AGENT_VAULT_CONFIG;
  const prevEnvDir = process.env.AGENT_VAULT_DIR;
  t.after(() => {
    if (prevEnvConfig === undefined) delete process.env.AGENT_VAULT_CONFIG;
    else process.env.AGENT_VAULT_CONFIG = prevEnvConfig;
    if (prevEnvDir === undefined) delete process.env.AGENT_VAULT_DIR;
    else process.env.AGENT_VAULT_DIR = prevEnvDir;
  });

  process.env.AGENT_VAULT_CONFIG = configPath;
  delete process.env.AGENT_VAULT_DIR;

  const loaded = loadConfig();
  assert.equal(loaded.vaultDir, path.resolve(customVault));
  assert.equal(loaded.machine, 'PC-FILE');
  assert.equal(loaded.redactSecrets, true);
  // Partial agent override preserves default dsh.paths and other agents
  assert.equal(loaded.agents.dsh.enabled, false);
  assert.deepEqual(loaded.agents.dsh.paths, ['~/.dsh']);
  assert.equal(loaded.agents.claude.enabled, true);

  const envVault = path.join(tmp, 'vault-from-env');
  process.env.AGENT_VAULT_DIR = envVault;
  assert.equal(resolveVaultDir(), path.resolve(envVault));

  const overrideVault = path.join(tmp, 'vault-override');
  const overridden = loadConfig({
    vaultDir: overrideVault,
    machine: 'PC-OVERRIDE',
    redactSecrets: false,
  });
  assert.equal(overridden.vaultDir, path.resolve(overrideVault));
  assert.equal(overridden.machine, 'PC-OVERRIDE');
  assert.equal(overridden.redactSecrets, false);
});

test('redactSecrets scrubs provider tokens, PEM keys, Bearer headers, and assignments without breaking types', () => {
  const sample = [
    'const openai = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";',
    'const anthropic = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";',
    'const google = "AIzaSyDummyKeyValue1234567890abcdef";',
    'const gh = "ghp_1234567890abcdefghijklmnopqr";',
    'const ghPat = "github_pat_1234567890abcdefghijklmnopqr";',
    'const slack = "xoxb-123456789012-1234567890123-abcdef";',
    'const aws = "AKIAIOSFODNN7EXAMPLE";',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeybody\n-----END RSA PRIVATE KEY-----',
    'api_key = "my_custom_key_999"',
    'DATABASE_PASSWORD=super_secret_pw!',
    'function auth(token: string, apiKey: string | null, retries: number) { return token; }',
    'const template = `${API_KEY}`;',
  ].join('\n');

  const redacted = redactSecrets(sample);

  assert.ok(!redacted.includes('sk-proj-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!redacted.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!redacted.includes('AIzaSyDummyKeyValue'));
  assert.ok(!redacted.includes('ghp_1234567890'));
  assert.ok(!redacted.includes('github_pat_1234567890'));
  assert.ok(!redacted.includes('xoxb-123456789012'));
  assert.ok(!redacted.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
  assert.ok(!redacted.includes('MIIEowIBAAKCAQEAtestkeybody'));
  assert.ok(!redacted.includes('my_custom_key_999'));
  assert.ok(!redacted.includes('super_secret_pw!'));

  // Key names and TypeScript annotations are preserved
  assert.ok(redacted.includes('api_key = "[REDACTED]"'));
  assert.ok(redacted.includes('DATABASE_PASSWORD=[REDACTED]'));
  assert.ok(redacted.includes('Authorization: Bearer [REDACTED]'));
  assert.ok(redacted.includes('token: string'));
  assert.ok(redacted.includes('apiKey: string | null'));
  assert.ok(redacted.includes('${API_KEY}'));
});

test('markdown: sanitizeId, sessionToMarkdown/parseSessionMarkdown round-trip, and buildResumePack', () => {
  assert.equal(sanitizeId('../weird:id/with spaces?'), 'weird_id_with_spaces');
  assert.equal(sanitizeId('768d8ca9-cb03-4999-b856-27a4c94b26f6'), '768d8ca9-cb03-4999-b856-27a4c94b26f6');

  const session = {
    id: 'sess-1',
    agent: 'antigravity',
    title: 'Fix: "quoted" #hash \\ backslash',
    machine: 'WIN-PC1',
    project: 'D:\\Code\\my:repo\\app',
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:05:00.000Z',
    artifacts: [
      {
        name: 'implementation_plan.md',
        content: '# Plan\n\n## Conversation\n\n### User (fake)\n\n```js\nconst x = 1;\n```',
      },
    ],
    turns: [
      {
        role: 'user',
        timestamp: '2026-11-28T10:00:00.000Z',
        text: 'Inspect this snippet:\n```markdown\n### Assistant (fake)\n## Conversation\n```\nAnd token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      },
      {
        role: 'assistant',
        timestamp: '2026-11-28T10:02:00.000Z',
        tools: ['read_file', 'run_command'],
        text: 'Done fixing it.',
      },
    ],
  };

  const md = sessionToMarkdown(session, { redact: true });
  assert.ok(!md.includes('sk-proj-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(md.indexOf('## Artifacts') < md.indexOf('## Conversation'));

  const parsed = parseSessionMarkdown(md);
  assert.equal(parsed.meta.id, 'sess-1');
  assert.equal(parsed.meta.agent, 'antigravity');
  assert.equal(parsed.meta.title, 'Fix: "quoted" #hash \\ backslash');
  assert.equal(parsed.meta.project, 'D:\\Code\\my:repo\\app');
  assert.equal(parsed.meta.turn_count, 2);
  assert.equal(parsed.artifacts.length, 1);
  assert.equal(parsed.artifacts[0].name, 'implementation_plan.md');
  assert.ok(parsed.artifacts[0].content.includes('## Conversation'));
  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.turns[0].role, 'user');
  assert.ok(parsed.turns[0].text.includes('### Assistant (fake)'));
  assert.equal(parsed.turns[1].role, 'assistant');
  assert.deepEqual(parsed.turns[1].tools, ['read_file', 'run_command']);
  assert.equal(parsed.turns[1].text, 'Done fixing it.');

  // Resume pack respects maxChars and omits middle turns cleanly
  const manyTurns = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    timestamp: `2026-11-28T10:${String(i).padStart(2, '0')}:00.000Z`,
    text: `Turn ${i + 1}: ` + 'detail '.repeat(40),
    tools: [],
  }));
  const largeParsed = parseSessionMarkdown(
    sessionToMarkdown({ ...session, turns: manyTurns }, { redact: true }),
  );
  const pack = buildResumePack(largeParsed, { maxChars: 2200 });
  assert.ok(pack.length <= 2200);
  assert.ok(pack.includes('## Initial Goal'));
  assert.ok(pack.includes('Omitted'));
  assert.ok(pack.includes('Turn 40:'));
  assert.ok(pack.includes('## Continuation Request'));
});

test('antigravityAdapter parses USER_INPUT tags, accumulates tool_calls, skips GENERIC/SYSTEM, and reads top-level artifacts', (t) => {
  const tmp = makeTempDir(t);
  const brainDir = path.join(tmp, 'brain');
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const sessDir = path.join(brainDir, sessionId);

  writeJsonl(path.join(sessDir, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-11-28T01:00:00Z',
      content: 'system init',
    },
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-28T01:00:05Z',
      content:
        '<ADDITIONAL_METADATA>\nActive Workspaces:\n- D:\\Code\\proj\n</ADDITIONAL_METADATA>\n<USER_REQUEST>\nBuild feature X\n</USER_REQUEST>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T01:00:10Z',
      model: 'gemini-3-pro',
      tool_calls: [{ name: 'read_file', args: {} }],
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-28T01:00:12Z',
      content: 'raw internal tool output',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T01:00:15Z',
      tool_calls: [{ name: 'write_file', args: {} }],
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T01:00:20Z',
      content: 'Implemented feature X cleanly.',
    },
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-28T01:01:00Z',
      content:
        '<USER_SETTINGS_CHANGE>theme=dark</USER_SETTINGS_CHANGE>\nFollow-up question\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
    },
  ]);

  fs.writeFileSync(path.join(sessDir, 'task.md'), '# Tasks\n- [x] Done\n', 'utf8');
  fs.mkdirSync(path.join(sessDir, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'scratch', 'ignore.md'), 'should ignore', 'utf8');
  fs.mkdirSync(path.join(sessDir, '.user_uploaded'), { recursive: true });
  fs.writeFileSync(path.join(sessDir, '.user_uploaded', 'ignore2.md'), 'ignore2', 'utf8');

  const sessions = antigravityAdapter.collectSessions({ paths: [brainDir] }, { machine: 'PC-AG' });
  assert.equal(sessions.length, 1);
  const s = sessions[0];
  assert.equal(s.id, sessionId);
  assert.equal(s.project, 'D:/Code/proj');
  assert.equal(s.turns.length, 3);
  assert.equal(s.turns[0].text, 'Build feature X');
  assert.equal(s.turns[1].text, 'Implemented feature X cleanly.');
  assert.deepEqual(s.turns[1].tools, ['read_file', 'write_file']);
  assert.equal(s.turns[2].text, 'Follow-up question');
  assert.deepEqual(
    s.artifacts.map((a) => a.name),
    ['task.md'],
  );
});

test('dshAdapter reads multi-frame zstd (prefers v4), resolves title/project fallbacks, and ignores credentials', (t) => {
  assert.equal(decodeWorkspaceSlug('--D-Code-study--'), 'D:/Code/study');

  const tmp = makeTempDir(t);
  const dshDir = path.join(tmp, '.dsh');
  const sid1 = 'dsh-sess-v4';
  const sid2 = 'dsh-sess-v1';
  const dir1 = path.join(dshDir, 'sessions', '--D-Code-study--', sid1);
  const dir2 = path.join(dshDir, 'sessions', '--D-Code-other--', sid2);
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });

  // Place sensitive files that must NEVER be read
  fs.writeFileSync(path.join(dshDir, '.credentials.yaml'), 'token: secret_do_not_read', 'utf8');
  fs.writeFileSync(path.join(dshDir, '.anonymous-user-id'), 'anon-123', 'utf8');

  const packFrames = (events) =>
    Buffer.concat(events.map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`))));

  // v1 has stale title; v4 should win
  fs.writeFileSync(
    path.join(dir1, 'session.jsonl.zstd'),
    packFrames([
      { type: 'session', id: sid1, createdAt: 1786646916000 },
      { type: 'session/title', data: { title: 'Stale v1 title' } },
      { type: 'user/message', time: 1786646917000, data: { content: [{ type: 'text', text: 'v1' }] } },
    ]),
  );

  fs.writeFileSync(
    path.join(dir1, 'session.v4.jsonl.zstd'),
    packFrames([
      { type: 'session', id: sid1, createdAt: 1786646916000 },
      { type: 'assistant/chunk', time: 1786646916500, data: { chunk: 'ignored' } },
      { type: 'reasoning-chunks', time0: 1786646916600, data: { texts: ['ignored'] } },
      { type: 'user/message', time: 1786646917000, data: { content: [{ type: 'text', text: 'Hello DSH' }] } },
      { type: 'tool/result', time: 1786646918000, data: {} },
      { type: 'request/header', time: 1786646918500, data: {} },
      { type: 'agent/inbox/spliced', time: 1786646918600, data: {} },
      {
        type: 'assistant/message',
        time: 1786646919000,
        data: {
          message: {
            content: [
              { type: 'reasoning', text: 'internal thoughts' },
              { type: 'tool-call', name: 'bash' },
              { type: 'text', text: 'DSH v4 answer' },
            ],
          },
        },
      },
    ]),
  );

  // Cached title fallback in session_projcache
  const cacheDir = path.join(dshDir, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, `${sid1}.json`),
    JSON.stringify({ version: 1, record: { rows: { title: { ver: 1, seq: 10, val: 'Cached DSH Title' } } } }),
    'utf8',
  );

  // Second session with explicit session/title and cwd
  fs.writeFileSync(
    path.join(dir2, 'session.jsonl.zstd'),
    packFrames([
      { type: 'session', id: sid2, createdAt: 1786647000000, cwd: 'D:\\Code\\CustomCwd' },
      { type: 'session/title', data: { title: 'Explicit Title' } },
      { type: 'user/message', time: 1786647001000, data: { content: [{ type: 'text', text: 'Second session' }] } },
    ]),
  );

  const sessions = dshAdapter.collectSessions({ paths: [dshDir] }, { machine: 'PC-DSH' });
  assert.equal(sessions.length, 2);
  const s1 = sessions.find((s) => s.id === sid1);
  assert.equal(s1.title, 'Cached DSH Title');
  assert.equal(s1.project, 'D:/Code/study');
  assert.equal(s1.turns.length, 2);
  assert.equal(s1.turns[0].text, 'Hello DSH');
  assert.equal(s1.turns[1].text, 'DSH v4 answer');
  assert.deepEqual(s1.turns[1].tools, ['bash']);

  const s2 = sessions.find((s) => s.id === sid2);
  assert.equal(s2.title, 'Explicit Title');
  assert.equal(s2.project, 'D:/Code/CustomCwd');
});

test('claudeAdapter skips pure tool_result and thinking blocks, and ignores subagent sidechains', (t) => {
  const tmp = makeTempDir(t);
  const projectsDir = path.join(tmp, 'projects', 'my-proj');
  const mainFile = path.join(projectsDir, 'claude-1.jsonl');
  const subagentFile = path.join(projectsDir, 'claude-1', 'subagents', 'agent-sub1.jsonl');

  writeJsonl(mainFile, [
    { type: 'permission-mode', sessionId: 'claude-1' },
    {
      type: 'user',
      sessionId: 'claude-1',
      cwd: 'D:\\Code\\ClaudeApp',
      timestamp: '2026-11-28T05:00:00Z',
      message: { role: 'user', content: 'Audit auth module' },
    },
    {
      type: 'assistant',
      sessionId: 'claude-1',
      timestamp: '2026-11-28T05:00:05Z',
      message: {
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'thinking', thinking: 'secret thought' },
          { type: 'tool_use', name: 'Read', input: {} },
        ],
      },
    },
    {
      type: 'user',
      sessionId: 'claude-1',
      timestamp: '2026-11-28T05:00:06Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: '1', content: 'file content' }],
      },
    },
    {
      type: 'assistant',
      sessionId: 'claude-1',
      timestamp: '2026-11-28T05:00:10Z',
      message: {
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Auth looks solid.' }],
      },
    },
  ]);

  writeJsonl(subagentFile, [
    {
      type: 'user',
      sessionId: 'claude-1',
      isSidechain: true,
      agentId: 'sub1',
      timestamp: '2026-11-28T05:00:07Z',
      message: { role: 'user', content: 'Sidechain task' },
    },
  ]);

  const sessions = claudeAdapter.collectSessions({ paths: [path.join(tmp, 'projects')] });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'claude-1');
  assert.equal(sessions[0].project, 'D:/Code/ClaudeApp');
  assert.equal(sessions[0].model, 'claude-sonnet-4-5');
  assert.equal(sessions[0].turns.length, 2);
  assert.equal(sessions[0].turns[0].text, 'Audit auth module');
  assert.equal(sessions[0].turns[1].text, 'Auth looks solid.');
  assert.deepEqual(sessions[0].turns[1].tools, ['Read']);
});

test('codexAdapter parses response_item messages without developer/system and falls back to event_msg only when absent', (t) => {
  const tmp = makeTempDir(t);
  const sessionsDir = path.join(tmp, 'codex', '2026');

  // File 1: has response_item AND event_msg -> must not duplicate turns
  writeJsonl(path.join(sessionsDir, 'rollout-1.jsonl'), [
    {
      timestamp: '2026-11-28T06:00:00Z',
      type: 'session_meta',
      payload: { session_id: 'codex-1', cwd: 'D:\\Code\\CodexProj' },
    },
    {
      timestamp: '2026-11-28T06:00:01Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'Developer instructions' }],
      },
    },
    {
      timestamp: '2026-11-28T06:00:02Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Write tests' }],
      },
    },
    {
      timestamp: '2026-11-28T06:00:02Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Write tests' },
    },
    {
      timestamp: '2026-11-28T06:00:05Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Tests written.' }],
      },
    },
    {
      timestamp: '2026-11-28T06:00:05Z',
      type: 'event_msg',
      payload: { type: 'agent_message', message: 'Tests written.' },
    },
  ]);

  // File 2: only event_msg turns -> uses fallback
  writeJsonl(path.join(sessionsDir, 'rollout-2.jsonl'), [
    {
      timestamp: '2026-11-28T07:00:00Z',
      type: 'session_meta',
      payload: { id: 'codex-2', cwd: 'D:\\Code\\FallbackProj' },
    },
    {
      timestamp: '2026-11-28T07:00:01Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Fallback prompt' },
    },
    {
      timestamp: '2026-11-28T07:00:03Z',
      type: 'event_msg',
      payload: { type: 'agent_message', message: 'Fallback answer' },
    },
  ]);

  const sessions = codexAdapter.collectSessions({ paths: [path.join(tmp, 'codex')] });
  assert.equal(sessions.length, 2);
  const s1 = sessions.find((s) => s.id === 'codex-1');
  assert.equal(s1.project, 'D:/Code/CodexProj');
  assert.equal(s1.turns.length, 2);
  assert.equal(s1.turns[0].text, 'Write tests');
  assert.equal(s1.turns[1].text, 'Tests written.');

  const s2 = sessions.find((s) => s.id === 'codex-2');
  assert.equal(s2.turns.length, 2);
  assert.equal(s2.turns[0].text, 'Fallback prompt');
  assert.equal(s2.turns[1].text, 'Fallback answer');

  // File 3: synthetic <environment_context>, <permissions instructions>, <INSTRUCTIONS> wrappers
  writeJsonl(path.join(sessionsDir, 'rollout-3.jsonl'), [
    {
      timestamp: '2026-11-28T08:00:00Z',
      type: 'session_meta',
      payload: { id: 'codex-3' },
    },
    {
      timestamp: '2026-11-28T08:00:01Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<environment_context>\n  <cwd>D:\\Code\\CodexEnvProj</cwd>\n  <shell>powershell</shell>\n</environment_context>',
          },
        ],
      },
    },
    {
      timestamp: '2026-11-28T08:00:02Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<permissions instructions>read-only</permissions instructions>\n<INSTRUCTIONS>Follow rules</INSTRUCTIONS>\nActual user prompt',
          },
        ],
      },
    },
    {
      timestamp: '2026-11-28T08:00:03Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<environment_context>\n  <current_date>2026-11-28</current_date>\n</environment_context>',
          },
        ],
      },
    },
    {
      timestamp: '2026-11-28T08:00:04Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Real assistant reply' }],
      },
    },
  ]);

  const withWrapper = codexAdapter.collectSessions({ paths: [path.join(tmp, 'codex')] });
  const s3 = withWrapper.find((s) => s.id === 'codex-3');
  assert.ok(s3);
  assert.equal(s3.title, 'Actual user prompt');
  assert.equal(s3.project, 'D:/Code/CodexEnvProj');
  assert.equal(s3.turns.length, 2);
  assert.equal(s3.turns[0].text, 'Actual user prompt');
  assert.equal(s3.turns[1].text, 'Real assistant reply');
});

test('registry: ADAPTERS, registerAdapter, listAdapters, and collectAllSessions isolation/sorting/filtering', (t) => {
  const tmp = makeTempDir(t);
  const corruptDir = path.join(tmp, 'claude');
  writeJsonl(path.join(corruptDir, 'broken.jsonl'), [
    '{not valid json',
    JSON.stringify({
      type: 'user',
      sessionId: 'good-after-bad-line',
      timestamp: '2026-11-28T08:00:00Z',
      message: { role: 'user', content: 'Recovered turn' },
    }),
  ]);

  const customName = 'custom-test-adapter';
  t.after(() => {
    delete ADAPTERS[customName];
  });

  registerAdapter({
    name: customName,
    collectSessions() {
      return [
        {
          id: 'custom-older',
          agent: customName,
          title: 'Older Custom',
          project: 'D:/Code/custom',
          createdAt: '2026-11-28T01:00:00Z',
          updatedAt: '2026-11-28T01:00:00Z',
          turns: [{ role: 'user', timestamp: '2026-11-28T01:00:00Z', text: 'Hi', tools: [] }],
        },
        {
          id: 'custom-newer',
          agent: customName,
          title: 'Newer Custom',
          project: 'D:/Code/custom',
          createdAt: '2026-11-28T09:00:00Z',
          updatedAt: '2026-11-28T09:00:00Z',
          turns: [{ role: 'user', timestamp: '2026-11-28T09:00:00Z', text: 'Latest', tools: [] }],
        },
      ];
    },
  });

  assert.ok(listAdapters().some((a) => a.name === customName));

  const failingName = 'failing-test-adapter';
  t.after(() => {
    delete ADAPTERS[failingName];
  });
  registerAdapter({
    name: failingName,
    collectSessions() {
      throw new Error('boom');
    },
  });

  const cfg = {
    machine: 'TEST-HOST',
    agents: {
      antigravity: { enabled: false, paths: [] },
      dsh: { enabled: false, paths: [] },
      codex: { enabled: false, paths: [] },
      claude: { enabled: true, paths: [corruptDir] },
    },
  };

  const res = collectAllSessions(cfg, { since: '2026-11-28T05:00:00Z', limit: 2 });
  assert.equal(res.sessions.length, 2);
  assert.equal(res.sessions[0].id, 'custom-newer');
  assert.equal(res.sessions[1].id, 'good-after-bad-line');
  assert.equal(res.sessions[0].machine, 'TEST-HOST');
  assert.ok(res.warnings.some((w) => w.includes('failing-test-adapter')));
  assert.ok(res.warnings.some((w) => w.includes('malformed JSONL line')));
});
