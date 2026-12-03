/**
 * SessionDock 适配器、配置、脱敏与 Markdown 工具单元测试套件 (Adapters & Core Utils Unit Tests)
 *
 * 覆盖范围：
 * 1. `src/config.ts`: `expandHome`、`defaultConfig`（含 v0.2 深度合并字段）、`loadConfig`、`saveConfig`、`resolveVaultDir`、`assertSupportedNodeVersion`、`SESSION_DOCK_*` 优先级及旧版 `~/.agent-vault`/`~/AgentVault`/`AGENT_VAULT_*` 向后兼容回退；
 * 2. `src/utils/redact.ts`: 厂商 Token、PEM、URL 内嵌密码、Authorization Basic/Token/ApiKey、独立 JWT、反引号赋值、Stripe/GitLab/npm/PyPI/HF 凭据，以及防误杀（TS 类型、属性访问、函数调用、`pwd` 文件路径）；
 * 3. `src/utils/markdown.ts`: `sanitizeId`、防碰撞 `<!-- sd:... -->` 与兼容旧版 `<!-- av:... -->` 往返解析、单行内联三反引号 ```` ```code``` ```` 不误开围栏、Resume Pack 的 Git/Artifact 预算与 Footer 保底、Compact 的 Head+Tail 策略；
 * 4. `src/adapters/base.ts`: `compareSessionFreshness`、`buildFileFingerprint`、`getProjectGitContext` 缓存；
 * 5. `src/adapters/{antigravity,dsh,claude,codex}.ts`: 既有能力回归 + `flushPendingTools()` + `tool_calls` 项目目录推断 + DSH 根级 `session_projcache` 与截断尾帧挽救 + Claude `isMeta` 跳过 / `summary` 标题 / 同 `message.id` 分组 + Codex 新合成块剥离 + 增量 `sourceCache` 跳过与 `fullRescan` 绕过；
 * 6. `src/adapters/registry.ts`: 注册表、错误隔离、禁用适配器显式点名告警、`skippedUnchanged` 统计与自动 Git 上下文附着。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import zlib from 'node:zlib';

import { antigravityAdapter, unwrapToolArgString } from '../src/adapters/antigravity.ts';
import {
  buildFileFingerprint,
  compareSessionFreshness,
  getProjectGitContext,
  normalizeProjectPath,
} from '../src/adapters/base.ts';
import { claudeAdapter } from '../src/adapters/claude.ts';
import { codexAdapter } from '../src/adapters/codex.ts';
import { decodeWorkspaceSlug, dshAdapter } from '../src/adapters/dsh.ts';
import {
  cleanDshTurns,
  isDshSyntheticUserText,
  stripThinkingTags,
} from '../src/utils/dsh-clean.ts';
import {
  ADAPTERS,
  collectAllSessions,
  listAdapters,
  registerAdapter,
} from '../src/adapters/registry.ts';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_VAULT_DIR,
  LEGACY_CONFIG_PATH,
  LEGACY_VAULT_DIR,
  assertSupportedNodeVersion,
  defaultConfig,
  expandHome,
  loadConfig,
  resolveVaultDir,
  saveConfig,
} from '../src/config.ts';
import type {
  SessionDockConfig,
  SessionGitContext,
  SourceFileCache,
  SourceFileCacheEntry,
  SourceFileCacheHit,
} from '../src/types.ts';
import {
  buildCompactContent,
  buildResumePack,
  parseSessionMarkdown,
  sanitizeId,
  sessionToMarkdown,
} from '../src/utils/markdown.ts';
import { redactSecrets } from '../src/utils/redact.ts';

function makeTempDir(t: TestContext, prefix = 'session-dock-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeJsonl(filePath: string, rows: readonly unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`,
    'utf8',
  );
}

function createMemorySourceCache(): SourceFileCache & {
  entries: Map<string, SourceFileCacheEntry>;
} {
  const entries = new Map<string, SourceFileCacheEntry>();
  return {
    entries,
    get(sourcePath: string): SourceFileCacheHit | null {
      const hit = entries.get(sourcePath);
      return hit ? { fingerprint: hit.fingerprint, sessionId: hit.sessionId } : null;
    },
    set(sourcePath: string, entry: SourceFileCacheEntry): void {
      entries.set(sourcePath, entry);
    },
  };
}

function initTempGitRepo(repoDir: string, branch = 'feature/adapters-test'): string {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (args: string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  git(['init', '-b', branch]);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# temp repo\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
  return git(['rev-parse', '--short', 'HEAD']);
}

test('config: expandHome, defaultConfig, loadConfig merge, saveConfig, resolveVaultDir, assertSupportedNodeVersion', (t) => {
  const tmp = makeTempDir(t);
  const configPath = path.join(tmp, 'nested', 'config.json');

  assert.doesNotThrow(() => assertSupportedNodeVersion(26));
  assert.throws(() => assertSupportedNodeVersion(999), /Node\.js >= 999/);

  assert.equal(expandHome('~'), path.normalize(os.homedir()));
  assert.equal(
    expandHome('~/sub/dir'),
    path.normalize(path.join(os.homedir(), 'sub', 'dir')),
  );
  assert.equal(
    expandHome('~\\win\\dir'),
    path.normalize(path.join(os.homedir(), 'win', 'dir')),
  );
  assert.ok(DEFAULT_CONFIG_PATH.endsWith(path.join('.session-dock', 'config.json')));
  assert.ok(LEGACY_CONFIG_PATH.endsWith(path.join('.agent-vault', 'config.json')));
  assert.ok(DEFAULT_VAULT_DIR.endsWith('SessionDock'));
  assert.ok(LEGACY_VAULT_DIR.endsWith('AgentVault'));

  const def = defaultConfig();
  assert.equal(def.redactSecrets, true);
  assert.ok(def.agents.antigravity && def.agents.dsh && def.agents.claude && def.agents.codex);
  assert.equal(def.agents.antigravity.includeSubagents, false);
  assert.equal(def.sync.backend, 'git');
  assert.equal(def.sync.timeoutMs, 60_000);
  assert.equal(def.sync.autoRetryPush, true);
  assert.equal(def.watch.debounceMs, 60_000);
  assert.equal(def.watch.maxWaitMs, 300_000);
  assert.equal(def.watch.push, true);
  assert.equal(def.mcp.lazyPullTtlSeconds, 180);
  assert.equal(def.relay.passphraseEnv, 'SESSION_DOCK_RELAY_KEY');

  const customVault = path.join(tmp, 'vault-from-file');
  const toSave: SessionDockConfig = {
    ...def,
    vaultDir: customVault,
    machine: 'PC-FILE',
    agents: {
      dsh: { enabled: false, paths: ['~/.dsh'] },
    },
  };
  saveConfig(toSave, configPath);

  const prevSdConfig = process.env.SESSION_DOCK_CONFIG;
  const prevSdDir = process.env.SESSION_DOCK_DIR;
  const prevLegacyConfig = process.env.AGENT_VAULT_CONFIG;
  const prevLegacyDir = process.env.AGENT_VAULT_DIR;
  t.after(() => {
    if (prevSdConfig === undefined) delete process.env.SESSION_DOCK_CONFIG;
    else process.env.SESSION_DOCK_CONFIG = prevSdConfig;
    if (prevSdDir === undefined) delete process.env.SESSION_DOCK_DIR;
    else process.env.SESSION_DOCK_DIR = prevSdDir;
    if (prevLegacyConfig === undefined) delete process.env.AGENT_VAULT_CONFIG;
    else process.env.AGENT_VAULT_CONFIG = prevLegacyConfig;
    if (prevLegacyDir === undefined) delete process.env.AGENT_VAULT_DIR;
    else process.env.AGENT_VAULT_DIR = prevLegacyDir;
  });

  process.env.SESSION_DOCK_CONFIG = configPath;
  delete process.env.SESSION_DOCK_DIR;
  delete process.env.AGENT_VAULT_CONFIG;
  delete process.env.AGENT_VAULT_DIR;

  const loaded = loadConfig();
  assert.equal(loaded.vaultDir, path.resolve(customVault));
  assert.equal(loaded.machine, 'PC-FILE');
  assert.equal(loaded.redactSecrets, true);
  // 部分覆盖代理配置时应保留默认路径与其他代理
  assert.equal(loaded.agents.dsh?.enabled, false);
  assert.deepEqual(loaded.agents.dsh?.paths, ['~/.dsh']);
  assert.equal(loaded.agents.claude?.enabled, true);

  // SESSION_DOCK_DIR 优先于 AGENT_VAULT_DIR
  const legacyEnvVault = path.join(tmp, 'vault-from-legacy-env');
  const sdEnvVault = path.join(tmp, 'vault-from-sd-env');
  process.env.AGENT_VAULT_DIR = legacyEnvVault;
  assert.equal(resolveVaultDir(), path.resolve(legacyEnvVault));
  process.env.SESSION_DOCK_DIR = sdEnvVault;
  assert.equal(resolveVaultDir(), path.resolve(sdEnvVault));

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

test('config: SESSION_DOCK_* precedence and backward-compatible fallback to legacy ~/.agent-vault & ~/AgentVault', (t) => {
  const fakeHome = makeTempDir(t, 'session-dock-home-');

  const savedEnv = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    SESSION_DOCK_CONFIG: process.env.SESSION_DOCK_CONFIG,
    SESSION_DOCK_DIR: process.env.SESSION_DOCK_DIR,
    AGENT_VAULT_CONFIG: process.env.AGENT_VAULT_CONFIG,
    AGENT_VAULT_DIR: process.env.AGENT_VAULT_DIR,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  delete process.env.SESSION_DOCK_CONFIG;
  delete process.env.SESSION_DOCK_DIR;
  delete process.env.AGENT_VAULT_CONFIG;
  delete process.env.AGENT_VAULT_DIR;

  // 1. 全新环境（主路径与旧路径均不存在）-> 默认指向 ~/SessionDock
  const fresh = loadConfig();
  assert.equal(fresh.vaultDir, path.resolve(path.join(fakeHome, 'SessionDock')));

  // 2. 仅存在旧版 ~/AgentVault 目录且无配置文件 -> 自动回退到 ~/AgentVault
  const legacyVault = path.join(fakeHome, 'AgentVault');
  fs.mkdirSync(legacyVault, { recursive: true });
  const fallbackVaultOnly = loadConfig();
  assert.equal(fallbackVaultOnly.vaultDir, path.resolve(legacyVault));

  // 3. 仅存在旧版 ~/.agent-vault/config.json -> 自动读取旧版配置
  const legacyCfgPath = path.join(fakeHome, '.agent-vault', 'config.json');
  saveConfig(
    {
      ...defaultConfig(),
      vaultDir: path.join(fakeHome, 'LegacyConfiguredVault'),
      machine: 'LEGACY-PC',
    },
    legacyCfgPath,
  );
  const fromLegacyCfg = loadConfig();
  assert.equal(fromLegacyCfg.machine, 'LEGACY-PC');
  assert.equal(fromLegacyCfg.vaultDir, path.resolve(path.join(fakeHome, 'LegacyConfiguredVault')));

  // 4. 新版 ~/.session-dock/config.json 创建后优先于旧版 ~/.agent-vault/config.json
  const primaryCfgPath = path.join(fakeHome, '.session-dock', 'config.json');
  saveConfig(
    {
      ...defaultConfig(),
      vaultDir: path.join(fakeHome, 'PrimaryConfiguredVault'),
      machine: 'PRIMARY-PC',
    },
    primaryCfgPath,
  );
  const fromPrimaryCfg = loadConfig();
  assert.equal(fromPrimaryCfg.machine, 'PRIMARY-PC');
  assert.equal(
    fromPrimaryCfg.vaultDir,
    path.resolve(path.join(fakeHome, 'PrimaryConfiguredVault')),
  );

  // 5. 环境变量优先级：SESSION_DOCK_CONFIG > AGENT_VAULT_CONFIG；SESSION_DOCK_DIR > AGENT_VAULT_DIR
  const envLegacyCfg = path.join(fakeHome, 'env-legacy.json');
  const envSdCfg = path.join(fakeHome, 'env-sd.json');
  saveConfig({ ...defaultConfig(), machine: 'ENV-LEGACY' }, envLegacyCfg);
  saveConfig({ ...defaultConfig(), machine: 'ENV-SD' }, envSdCfg);

  process.env.AGENT_VAULT_CONFIG = envLegacyCfg;
  assert.equal(loadConfig().machine, 'ENV-LEGACY');

  process.env.SESSION_DOCK_CONFIG = envSdCfg;
  assert.equal(loadConfig().machine, 'ENV-SD');

  process.env.AGENT_VAULT_DIR = path.join(fakeHome, 'DirFromLegacyEnv');
  assert.equal(loadConfig().vaultDir, path.resolve(path.join(fakeHome, 'DirFromLegacyEnv')));

  process.env.SESSION_DOCK_DIR = path.join(fakeHome, 'DirFromSdEnv');
  assert.equal(loadConfig().vaultDir, path.resolve(path.join(fakeHome, 'DirFromSdEnv')));
});

test('redactSecrets: scrubs provider tokens, URL creds, Basic auth, JWT, backticks while preserving safe code and pwd paths', () => {
  const sample = [
    'const openai = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";',
    'const anthropic = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";',
    'const stripeLive = "sk_live_51AbCdEfGhIjKlMnOpQrStUv";',
    'const stripeTest = "sk_test_51TestKeyValue1234567890";',
    'const gitlab = "glpat-AbCdEf1234567890xyz";',
    'const npmTok = "npm_1234567890abcdefghij";',
    'const pypiTok = "pypi-AgEIcHlwaS5vcmc1234567890";',
    'const hfTok = "hf_abcdefghijklmnopqrstuvwx";',
    'const google = "AIzaSyDummyKeyValue1234567890abcdef";',
    'const gh = "ghp_1234567890abcdefghijklmnopqr";',
    'const ghPat = "github_pat_1234567890abcdefghijklmnopqr";',
    'const slack = "xoxb-123456789012-1234567890123-abcdef";',
    'const aws = "AKIAIOSFODNN7EXAMPLE";',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigValue123456',
    'Authorization: Basic dXNlcjpzZWNyZXRQYXNz',
    'Authorization: Token customTokenValue987654',
    'Authorization: ApiKey apiKeyHeaderValue987654',
    'Standalone JWT: eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjoiYWxpY2UiLCJyb2xlIjoiYWRtaW4ifQ.signaturePart123456',
    'https://alice:topSecretPass99@git.example.com/org/repo.git',
    'postgres://dbadmin:pgSecret123@db.internal:5432/prod',
    'redis://default:redisPass888@cache.internal:6379/0',
    'mongodb+srv://root:mongoPass777@cluster0.example.net/app',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeybody\n-----END RSA PRIVATE KEY-----',
    'api_key = "my_custom_key_999"',
    'DATABASE_PASSWORD=super_secret_pw!',
    'Markdown inline password=`backtick_secret_42` here',
    // 以下均应作为安全代码/路径原样保留
    'function auth(token: string, apiKey: string | null, retries: number) { return token; }',
    'interface Session { token: MyType; password: AuthConfig; }',
    'const ctx = { token: req.token, password: user.password };',
    'const dynamic = { token: getToken(), secret: loadSecret("a") };',
    'pwd: /home/user/workspace',
    'pwd: D:\\Code\\session-dock',
    'const template = `${API_KEY}`;',
  ].join('\n');

  const redacted = redactSecrets(sample);

  assert.ok(!redacted.includes('sk-proj-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!redacted.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!redacted.includes('sk_live_51AbCdEfGhIjKlMnOpQrStUv'));
  assert.ok(!redacted.includes('sk_test_51TestKeyValue1234567890'));
  assert.ok(!redacted.includes('glpat-AbCdEf1234567890xyz'));
  assert.ok(!redacted.includes('npm_1234567890abcdefghij'));
  assert.ok(!redacted.includes('pypi-AgEIcHlwaS5vcmc1234567890'));
  assert.ok(!redacted.includes('hf_abcdefghijklmnopqrstuvwx'));
  assert.ok(!redacted.includes('AIzaSyDummyKeyValue'));
  assert.ok(!redacted.includes('ghp_1234567890'));
  assert.ok(!redacted.includes('github_pat_1234567890'));
  assert.ok(!redacted.includes('xoxb-123456789012'));
  assert.ok(!redacted.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!redacted.includes('dXNlcjpzZWNyZXRQYXNz'));
  assert.ok(!redacted.includes('customTokenValue987654'));
  assert.ok(!redacted.includes('apiKeyHeaderValue987654'));
  assert.ok(!redacted.includes('signaturePart123456'));
  assert.ok(!redacted.includes('topSecretPass99'));
  assert.ok(!redacted.includes('pgSecret123'));
  assert.ok(!redacted.includes('redisPass888'));
  assert.ok(!redacted.includes('mongoPass777'));
  assert.ok(!redacted.includes('MIIEowIBAAKCAQEAtestkeybody'));
  assert.ok(!redacted.includes('my_custom_key_999'));
  assert.ok(!redacted.includes('super_secret_pw!'));
  assert.ok(!redacted.includes('backtick_secret_42'));

  // URL 协议与用户名应保留，仅密码脱敏
  assert.ok(redacted.includes('https://alice:[REDACTED]@git.example.com/org/repo.git'));
  assert.ok(redacted.includes('postgres://dbadmin:[REDACTED]@db.internal:5432/prod'));
  assert.ok(redacted.includes('redis://default:[REDACTED]@cache.internal:6379/0'));
  assert.ok(redacted.includes('mongodb+srv://root:[REDACTED]@cluster0.example.net/app'));
  assert.ok(redacted.includes('Authorization: Basic [REDACTED]'));
  assert.ok(redacted.includes('Authorization: Token [REDACTED]'));
  assert.ok(redacted.includes('Authorization: ApiKey [REDACTED]'));
  assert.ok(redacted.includes('password=`[REDACTED]`'));
  assert.ok(redacted.includes('api_key = "[REDACTED]"'));
  assert.ok(redacted.includes('DATABASE_PASSWORD=[REDACTED]'));

  // 防误杀断言
  assert.ok(redacted.includes('token: string'));
  assert.ok(redacted.includes('apiKey: string | null'));
  assert.ok(redacted.includes('token: MyType'));
  assert.ok(redacted.includes('password: AuthConfig'));
  assert.ok(redacted.includes('token: req.token'));
  assert.ok(redacted.includes('password: user.password'));
  assert.ok(redacted.includes('token: getToken()'));
  assert.ok(redacted.includes('pwd: /home/user/workspace'));
  assert.ok(redacted.includes('pwd: D:\\Code\\session-dock'));
  assert.ok(redacted.includes('${API_KEY}'));
});

test('markdown: sanitizeId, collision-safe round-trip, inline triple-backtick safety, Resume Pack & Compact', () => {
  assert.equal(sanitizeId('../weird:id/with spaces?'), 'weird_id_with_spaces');
  assert.equal(
    sanitizeId('768d8ca9-cb03-4999-b856-27a4c94b26f6'),
    '768d8ca9-cb03-4999-b856-27a4c94b26f6',
  );

  // 正文含裸露的 `## Artifacts` / `### User` 标题碰撞与单行内联三反引号 ```` ```code``` ````
  const session = {
    id: 'sess-1',
    agent: 'antigravity',
    title: 'Fix: "quoted" #hash \\ backslash',
    machine: 'WIN-PC1',
    project: 'D:\\Code\\my:repo\\app',
    git: { branch: 'feat/v02', commit: 'abc1234' },
    createdAt: '2026-11-28T10:00:00.000Z',
    updatedAt: '2026-11-28T10:05:00.000Z',
    artifacts: [
      {
        name: 'implementation_plan.md',
        content:
          '# Plan\n\n## Conversation\n\n### User (fake)\n\n' +
          'Long important design notes: ' +
          'detail '.repeat(120) +
          '\n```js\nconst x = 1;\n```',
      },
    ],
    turns: [
      {
        role: 'user' as const,
        timestamp: '2026-11-28T10:00:00.000Z',
        text: [
          'Inline triple backticks like ```inline_code()``` must not open a fence.',
          '## Artifacts',
          '### User (colliding heading in plain body)',
          '```markdown',
          '### Assistant (fake in fence)',
          '## Conversation',
          '```',
          'And token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
        ].join('\n'),
        tools: [],
      },
      {
        role: 'assistant' as const,
        timestamp: '2026-11-28T10:02:00.000Z',
        tools: ['read_file', 'run_command'],
        text: 'Done fixing it.\n### User (not a real turn)\nStill same assistant turn.',
      },
    ],
  };

  const md = sessionToMarkdown(session, { redact: true });
  assert.ok(!md.includes('sk-proj-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(md.includes('<!-- sd:artifacts -->'));
  assert.ok(md.includes('<!-- sd:conversation -->'));
  assert.ok(md.includes('<!-- sd:turn role="user"'));
  assert.ok(md.includes('feat/v02 @ abc1234'));
  assert.ok(md.indexOf('## Artifacts') < md.indexOf('## Conversation'));

  const parsed = parseSessionMarkdown(md);
  assert.equal(parsed.meta.id, 'sess-1');
  assert.equal(parsed.meta.agent, 'antigravity');
  assert.equal(parsed.meta.title, 'Fix: "quoted" #hash \\ backslash');
  assert.equal(parsed.meta.project, 'D:\\Code\\my:repo\\app');
  assert.equal(parsed.meta.git_branch, 'feat/v02');
  assert.equal(parsed.meta.git_commit, 'abc1234');
  assert.equal(parsed.meta.turn_count, 2);
  assert.equal(parsed.artifacts.length, 1);
  assert.equal(parsed.artifacts[0]!.name, 'implementation_plan.md');
  assert.ok(parsed.artifacts[0]!.content.includes('## Conversation'));
  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.turns[0]!.role, 'user');
  assert.ok(parsed.turns[0]!.text.includes('```inline_code()```'));
  assert.ok(parsed.turns[0]!.text.includes('## Artifacts'));
  assert.ok(parsed.turns[0]!.text.includes('### User (colliding heading in plain body)'));
  assert.ok(parsed.turns[0]!.text.includes('### Assistant (fake in fence)'));
  assert.equal(parsed.turns[1]!.role, 'assistant');
  assert.deepEqual(parsed.turns[1]!.tools, ['read_file', 'run_command']);
  assert.ok(parsed.turns[1]!.text.includes('### User (not a real turn)'));

  // 同时兼容解析旧版 `<!-- av:... -->` 防碰撞注释锚点，确保升级前后双向无损
  const legacyAvMarkerMd = md
    .replaceAll('<!-- sd:artifacts -->', '<!-- av:artifacts -->')
    .replaceAll('<!-- sd:artifact ', '<!-- av:artifact ')
    .replaceAll('<!-- sd:conversation -->', '<!-- av:conversation -->')
    .replaceAll('<!-- sd:turn ', '<!-- av:turn ');
  assert.ok(legacyAvMarkerMd.includes('<!-- av:artifacts -->'));
  assert.ok(legacyAvMarkerMd.includes('<!-- av:conversation -->'));
  const parsedLegacyAv = parseSessionMarkdown(legacyAvMarkerMd);
  assert.equal(parsedLegacyAv.artifacts.length, 1);
  assert.equal(parsedLegacyAv.artifacts[0]!.name, 'implementation_plan.md');
  assert.equal(parsedLegacyAv.turns.length, 2);
  assert.ok(parsedLegacyAv.turns[0]!.text.includes('## Artifacts'));
  assert.ok(parsedLegacyAv.turns[0]!.text.includes('### User (colliding heading in plain body)'));
  assert.deepEqual(parsedLegacyAv.turns[1]!.tools, ['read_file', 'run_command']);
  assert.ok(parsedLegacyAv.turns[1]!.text.includes('### User (not a real turn)'));

  // 旧版 v0.1 无锚点格式中，单行内联 ```code``` 也不应误开围栏导致后续 ### Assistant 丢失
  const legacyMd = [
    '---',
    'id: "legacy-1"',
    'agent: "claude"',
    'title: "Legacy"',
    'machine: "PC"',
    'project: "D:/repo"',
    'created_at: "2026-11-28T10:00:00.000Z"',
    'updated_at: "2026-11-28T10:02:00.000Z"',
    'turn_count: 2',
    'source_hash: "1234567890abcdef"',
    '---',
    '',
    '## Conversation',
    '',
    '### User (2026-11-28T10:00:00.000Z)',
    '',
    '```inline_expr()```',
    '',
    '### Assistant (2026-11-28T10:02:00.000Z)',
    '',
    'Recovered cleanly after inline backticks.',
  ].join('\n');
  const parsedLegacy = parseSessionMarkdown(legacyMd);
  assert.equal(parsedLegacy.turns.length, 2);
  assert.equal(parsedLegacy.turns[1]!.role, 'assistant');
  assert.equal(parsedLegacy.turns[1]!.text, 'Recovered cleanly after inline backticks.');

  // 旧版 v0.1 文档若遗漏代码围栏闭合，围栏内后续带时间戳的轮次标题仍应被识别，
  // 避免真实轮次被整体吞入上一条消息。
  const unclosedFenceLegacyMd = [
    '---',
    'id: "legacy-2"',
    'agent: "antigravity"',
    'title: "Unclosed fence"',
    'machine: "PC"',
    'project: "D:/repo"',
    'created_at: "2026-11-28T10:00:00.000Z"',
    'updated_at: "2026-11-28T10:04:00.000Z"',
    'turn_count: 4',
    'source_hash: "abcdef1234567890"',
    '---',
    '',
    '## Conversation',
    '',
    '### User (2026-11-28T10:00:00.000Z)',
    '',
    'Draw the topology.',
    '',
    '### Assistant (2026-11-28T10:01:00.000Z)',
    '',
    'Here it is:',
    '',
    '   ```text',
    '   [A] -> [B]',
    '',
    '### User (2026-11-28T10:02:00.000Z)',
    '',
    'Thanks, continue.',
    '',
    '### Assistant (2026-11-28T10:03:00.000Z)',
    '',
    'Continuing after the malformed fence.',
  ].join('\n');
  const parsedUnclosedFence = parseSessionMarkdown(unclosedFenceLegacyMd);
  assert.equal(parsedUnclosedFence.turns.length, 4);
  assert.ok(parsedUnclosedFence.turns[1]!.text.includes('```text'));
  assert.ok(parsedUnclosedFence.turns[1]!.text.includes('[A] -> [B]'));
  assert.equal(parsedUnclosedFence.turns[2]!.role, 'user');
  assert.equal(parsedUnclosedFence.turns[2]!.text, 'Thanks, continue.');
  assert.equal(parsedUnclosedFence.turns[3]!.role, 'assistant');
  assert.equal(parsedUnclosedFence.turns[3]!.text, 'Continuing after the malformed fence.');

  // Resume Pack: 校验预算、Git 展示、产物充裕配额（>500 字符不被过早截断）以及 Footer 保底
  const manyTurns = Array.from({ length: 40 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    timestamp: `2026-11-28T10:${String(i).padStart(2, '0')}:00.000Z`,
    text: `Turn ${i + 1}: ` + 'detail '.repeat(40),
    tools: [] as string[],
  }));
  const largeSession = { ...session, turns: manyTurns };
  const largeParsed = parseSessionMarkdown(sessionToMarkdown(largeSession, { redact: true }));

  const packLarge = buildResumePack(largeParsed, { maxChars: 6000 });
  assert.ok(packLarge.length <= 6000);
  assert.ok(packLarge.includes('feat/v02 @ abc1234'));
  assert.ok(packLarge.includes('## Key Artifacts'));
  // 在 6000 预算下，25% 预算约 1500 字符，应保留超过 600 字符的产物正文
  const artStart = packLarge.indexOf('### implementation_plan.md');
  const convStart = packLarge.indexOf('## Conversation Context');
  assert.ok(artStart > 0 && convStart > artStart);
  assert.ok(convStart - artStart > 600);
  assert.ok(packLarge.includes('## Continuation Request'));

  // 紧凑预算下仍保留 Initial Goal、Omitted、最近轮次与 Continuation Request footer
  const packTight = buildResumePack(largeParsed, { maxChars: 2200 });
  assert.ok(packTight.length <= 2200);
  assert.ok(packTight.includes('## Initial Goal'));
  assert.ok(packTight.includes('Omitted'));
  assert.ok(packTight.includes('Turn 40:'));
  assert.ok(packTight.includes('## Continuation Request'));

  // Compact 模式：保留 Head（首个用户目标 Turn 1）+ Tail（最近轮次 Turn 40）+ 省略提示，严格不超 maxChars
  const compact = buildCompactContent(largeSession, { maxChars: 1800 });
  assert.ok(compact.length <= 1800);
  assert.ok(compact.includes('### [1] User'));
  assert.ok(compact.includes('omitted'));
  assert.ok(compact.includes('### [40] Assistant'));
});

test('base: compareSessionFreshness prioritizes updatedAt over turns.length, then turns.length, then artifacts.length', () => {
  const olderMoreTurns = {
    updatedAt: '2026-11-28T10:00:00.000Z',
    turns: [1, 2, 3, 4, 5],
    artifacts: [{ name: 'a.md' }],
  };
  const newerFewerTurns = {
    updatedAt: '2026-11-28T11:00:00.000Z',
    turns: [1, 2],
    artifacts: [],
  };
  assert.ok(compareSessionFreshness(newerFewerTurns, olderMoreTurns) > 0);
  assert.ok(compareSessionFreshness(olderMoreTurns, newerFewerTurns) < 0);

  const sameTimeMoreTurns = {
    updatedAt: '2026-11-28T11:00:00.000Z',
    turns: [1, 2, 3],
    artifacts: [],
  };
  assert.ok(compareSessionFreshness(sameTimeMoreTurns, newerFewerTurns) > 0);

  const sameTimeAndTurnsMoreArts = {
    updatedAt: '2026-11-28T11:00:00.000Z',
    turns: [1, 2, 3],
    artifacts: [{ name: 'plan.md' }],
  };
  assert.ok(compareSessionFreshness(sameTimeAndTurnsMoreArts, sameTimeMoreTurns) > 0);
  assert.equal(compareSessionFreshness(sameTimeMoreTurns, sameTimeMoreTurns), 0);
});

test('antigravityAdapter: parses USER_INPUT tags, flushes pending tool-only turns before user/EOF, and reads top-level artifacts', (t) => {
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
    // 纯工具调用（无文字回复）后紧跟下一条用户输入 -> 必须在用户轮次之前落盘
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T01:00:40Z',
      tool_calls: [{ name: 'run_command', args: {} }],
    },
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-28T01:01:00Z',
      content:
        '<USER_SETTINGS_CHANGE>theme=dark</USER_SETTINGS_CHANGE>\nFollow-up question\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
    },
    // 文件末尾纯工具调用（无文字回复） -> 必须在 EOF 落盘
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T01:01:10Z',
      tool_calls: [{ name: 'grep_search', args: {} }],
    },
  ]);

  fs.writeFileSync(path.join(sessDir, 'task.md'), '# Tasks\n- [x] Done\n', 'utf8');
  fs.mkdirSync(path.join(sessDir, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'scratch', 'ignore.md'), 'should ignore', 'utf8');
  fs.mkdirSync(path.join(sessDir, '.user_uploaded'), { recursive: true });
  fs.writeFileSync(path.join(sessDir, '.user_uploaded', 'ignore2.md'), 'ignore2', 'utf8');

  const sessions = antigravityAdapter.collectSessions(
    { paths: [brainDir] },
    { machine: 'PC-AG' },
  );
  assert.equal(sessions.length, 1);
  const s = sessions[0]!;
  assert.equal(s.id, sessionId);
  assert.equal(s.project, 'D:/Code/proj');
  assert.equal(s.turns.length, 5);
  assert.equal(s.turns[0]!.text, 'Build feature X');
  assert.equal(s.turns[1]!.text, 'Implemented feature X cleanly.');
  assert.deepEqual(s.turns[1]!.tools, ['read_file', 'write_file']);
  assert.equal(s.turns[2]!.role, 'assistant');
  assert.equal(s.turns[2]!.text, '');
  assert.deepEqual(s.turns[2]!.tools, ['run_command']);
  assert.equal(s.turns[3]!.role, 'user');
  assert.equal(s.turns[3]!.text, 'Follow-up question');
  assert.equal(s.turns[4]!.role, 'assistant');
  assert.equal(s.turns[4]!.text, '');
  assert.deepEqual(s.turns[4]!.tools, ['grep_search']);
  assert.deepEqual(
    s.artifacts.map((a) => a.name),
    ['task.md'],
  );
});

test('antigravityAdapter: infers project from tool_calls paths (.git ancestor & common parent fallback)', (t) => {
  const tmp = makeTempDir(t);
  const brainDir = path.join(tmp, 'brain');

  // 场景 A：本地真实存在 .git 目录 -> 向上回溯到 .git 根目录，同时忽略写入自身 sessionDir 的产物路径
  const gitRepoDir = path.join(tmp, 'real-git-repo');
  const nestedSrc = path.join(gitRepoDir, 'packages', 'core', 'src');
  fs.mkdirSync(path.join(gitRepoDir, '.git'), { recursive: true });
  fs.mkdirSync(nestedSrc, { recursive: true });
  const targetFile = path.join(nestedSrc, 'engine.ts');
  fs.writeFileSync(targetFile, 'export const ok = true;\n', 'utf8');

  const sessGitDir = path.join(brainDir, 'ag-infer-git');
  writeJsonl(path.join(sessGitDir, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-28T02:00:00Z',
      content: '<USER_REQUEST>Refactor engine</USER_REQUEST>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T02:00:05Z',
      tool_calls: [
        { name: 'write_file', args: { Path: path.join(sessGitDir, 'task.md') } },
        { name: 'read_file', args: { TargetFile: targetFile } },
      ],
      content: 'Checked engine.ts.',
    },
  ]);

  // 场景 B：磁盘上不存在的路径 -> 根据绝对路径计算最长公共父目录
  const sessCommonDir = path.join(brainDir, 'ag-infer-common');
  writeJsonl(path.join(sessCommonDir, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-28T03:00:00Z',
      content: '<USER_REQUEST>Check cross-machine paths</USER_REQUEST>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T03:00:05Z',
      tool_calls: [
        { name: 'read_file', args: { AbsolutePath: 'Z:\\NonExistent\\awesome-app\\src\\a.ts' } },
        { name: 'grep_search', args: { SearchPath: 'Z:\\NonExistent\\awesome-app\\test' } },
      ],
      content: 'Analyzed.',
    },
  ]);

  const sessions = antigravityAdapter.collectSessions({ paths: [brainDir] }, { machine: 'PC-AG' });
  const sGit = sessions.find((s) => s.id === 'ag-infer-git');
  const sCommon = sessions.find((s) => s.id === 'ag-infer-common');
  assert.ok(sGit);
  assert.equal(sGit.project, normalizeProjectPath(gitRepoDir));
  assert.ok(sCommon);
  assert.equal(sCommon.project, 'Z:/NonExistent/awesome-app');
});

test('base: normalizeProjectPath uppercases Windows drive letters and cleans trailing slashes', () => {
  assert.equal(normalizeProjectPath('d:\\Code\\app\\'), 'D:/Code/app');
  assert.equal(normalizeProjectPath('d:/Code/foo///'), 'D:/Code/foo');
  assert.equal(normalizeProjectPath('c:\\'), 'C:/');
  assert.equal(normalizeProjectPath('d:'), 'D:');
  assert.equal(normalizeProjectPath('D:\\Code\\App'), 'D:/Code/App');
  assert.equal(normalizeProjectPath('/home/dev/repo/'), '/home/dev/repo');
  assert.equal(normalizeProjectPath('/'), '/');
  assert.equal(normalizeProjectPath(''), '');
});

test('antigravityAdapter: unwraps double-JSON-encoded tool_calls args & file URIs and normalizes drive letter', (t) => {
  // 直接验证双重 JSON 编码解包逻辑
  assert.equal(
    unwrapToolArgString('"d:\\\\Code\\\\repo\\\\a.ts"'),
    'd:\\Code\\repo\\a.ts',
  );
  assert.equal(unwrapToolArgString('d:\\Code\\plain.ts'), 'd:\\Code\\plain.ts');

  const tmp = makeTempDir(t);
  const brainDir = path.join(tmp, 'brain');

  // 场景 A：真实 Antigravity 格式 —— args.Path 被双重 JSON 编码，且盘符为小写 d:
  const sessDoubleEncoded = path.join(brainDir, 'ag-double-json');
  writeJsonl(path.join(sessDoubleEncoded, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-03T01:00:00Z',
      content: '<USER_REQUEST>Inspect package.json</USER_REQUEST>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:00:05Z',
      tool_calls: [
        {
          name: 'read_file',
          args: { Path: JSON.stringify('d:\\Code\\repo\\a.ts') },
        },
      ],
      content: 'Read a.ts.',
    },
  ]);

  // 场景 B：扩展字段 FilePath / TargetDirectory / AbsoluteUri (`file:///`) 同样支持解包与统一大写盘符
  const sessUriAndExtended = path.join(brainDir, 'ag-uri-keys');
  writeJsonl(path.join(sessUriAndExtended, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-03T01:05:00Z',
      content: '<USER_REQUEST>Check URI paths</USER_REQUEST>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:05:05Z',
      tool_calls: [
        {
          name: 'view_file',
          args: {
            AbsoluteUri: JSON.stringify('file:///e:/Work/sync-proj/src/index.ts'),
            TargetDirectory: JSON.stringify('e:\\Work\\sync-proj\\test'),
          },
        },
      ],
      content: 'Inspected URI paths.',
    },
  ]);

  const sessions = antigravityAdapter.collectSessions({ paths: [brainDir] }, { machine: 'PC-AG' });
  const sDouble = sessions.find((s) => s.id === 'ag-double-json');
  const sUri = sessions.find((s) => s.id === 'ag-uri-keys');
  assert.ok(sDouble);
  assert.equal(sDouble.project, 'D:/Code/repo');
  assert.ok(sUri);
  assert.equal(sUri.project, 'E:/Work/sync-proj');
});

test('antigravityAdapter: skips zero-user-turn Swarm/subagent sessions by default and includes them when includeSubagents=true', (t) => {
  const tmp = makeTempDir(t);
  const brainDir = path.join(tmp, 'brain');

  // 真实用户会话
  const humanDir = path.join(brainDir, 'human-sess-001');
  writeJsonl(path.join(humanDir, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-03T02:00:00Z',
      content: '<USER_REQUEST>Real human prompt</USER_REQUEST>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:00:05Z',
      content: 'Real assistant reply.',
    },
  ]);

  // 内部 Swarm Worker / Subagent 噪声会话（仅有 SYSTEM_MESSAGE + MODEL 响应，零 user 轮次）
  const workerId = 'f78019fc-80c1-4722-ad5c-7ee8f702148c';
  const workerDir = path.join(brainDir, workerId);
  writeJsonl(path.join(workerDir, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-03T02:01:00Z',
      content: 'You are a swarm worker. Your assignment...',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:01:05Z',
      tool_calls: [{ name: 'read_board', args: { limit: '20' } }],
      content: 'Completed internal worker task.',
    },
  ]);
  fs.writeFileSync(path.join(workerDir, 'notes.md'), '# internal scratch note\n', 'utf8');

  // 默认（未传 includeSubagents）应跳过零用户轮次子代理会话
  const defaultSessions = antigravityAdapter.collectSessions(
    { paths: [brainDir] },
    { machine: 'PC-AG' },
  );
  assert.deepEqual(
    defaultSessions.map((s) => s.id),
    ['human-sess-001'],
  );

  // 显式 includeSubagents: false 同样跳过
  const explicitFalse = antigravityAdapter.collectSessions(
    { paths: [brainDir], includeSubagents: false },
    { machine: 'PC-AG' },
  );
  assert.deepEqual(
    explicitFalse.map((s) => s.id),
    ['human-sess-001'],
  );

  // 显式 includeSubagents: true 时应完整保留子代理会话
  const withSubagents = antigravityAdapter.collectSessions(
    { paths: [brainDir], includeSubagents: true },
    { machine: 'PC-AG' },
  );
  assert.deepEqual(
    withSubagents.map((s) => s.id).sort(),
    [workerId, 'human-sess-001'].sort(),
  );
  const workerSess = withSubagents.find((s) => s.id === workerId)!;
  assert.equal(workerSess.turns.length, 1);
  assert.equal(workerSess.turns[0]!.role, 'assistant');
});

test('dshAdapter: reads multi-frame zstd, root session_projcache fallback, salvages truncated tail, ignores credentials', (t) => {
  assert.equal(decodeWorkspaceSlug('--D-Code-study--'), 'D:/Code/study');

  const tmp = makeTempDir(t);
  const dshDir = path.join(tmp, '.dsh');
  const sid1 = 'dsh-sess-v4';
  const sid2 = 'dsh-sess-v1';
  const sid3 = 'dsh-sess-rootcache';
  const dir1 = path.join(dshDir, 'sessions', '--D-Code-study--', sid1);
  const dir2 = path.join(dshDir, 'sessions', '--D-Code-other--', sid2);
  const dir3 = path.join(dshDir, 'sessions', '--D-Code-live--', sid3);
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  fs.mkdirSync(dir3, { recursive: true });

  // 敏感文件绝不能被读取
  fs.writeFileSync(path.join(dshDir, '.credentials.yaml'), 'token: secret_do_not_read', 'utf8');
  fs.writeFileSync(path.join(dshDir, '.anonymous-user-id'), 'anon-123', 'utf8');

  const packFrames = (events: unknown[]): Buffer =>
    Buffer.concat(events.map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`))));

  // v1 过期标题；v4 优先胜出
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
      { type: 'user/message', time: 1786646917000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello DSH' }] } },
      {
        type: 'assistant/message',
        time: 1786646917500,
        data: {
          message: {
            content: [
              { type: 'reasoning', text: 'internal thoughts step 1' },
              { type: 'text', text: 'Let me run bash to inspect first.' },
              { type: 'tool-call', name: 'bash' },
            ],
          },
        },
      },
      { type: 'tool/result', time: 1786646918000, data: {} },
      { type: 'request/header', time: 1786646918500, data: {} },
      { type: 'agent/inbox/spliced', time: 1786646918600, data: {} },
      {
        type: 'assistant/message',
        time: 1786646919000,
        data: {
          message: {
            content: [
              { type: 'reasoning', text: 'internal thoughts final' },
              { type: 'text', text: 'DSH v4 answer' },
            ],
          },
        },
      },
    ]),
  );

  // storages/session_projcache 标题缓存
  const cacheDir = path.join(dshDir, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, `${sid1}.json`),
    JSON.stringify({
      version: 1,
      record: { rows: { title: { ver: 1, seq: 10, val: 'Cached DSH Title' } } },
    }),
    'utf8',
  );

  // 第二个会话：显式 session/title 与 cwd
  fs.writeFileSync(
    path.join(dir2, 'session.jsonl.zstd'),
    packFrames([
      { type: 'session', id: sid2, createdAt: 1786647000000, cwd: 'D:\\Code\\CustomCwd' },
      { type: 'session/title', data: { title: 'Explicit Title' } },
      { type: 'user/message', time: 1786647001000, data: { content: [{ type: 'text', text: 'Second session' }] } },
    ]),
  );

  // 第三个会话：使用根目录 `session_projcache/sessions/<id>.json` 回退 + 末尾截断 Zstd 帧挽救
  const goodFrames = packFrames([
    { type: 'session', id: sid3, createdAt: 1786648000000 },
    { type: 'user/message', time: 1786648001000, data: { content: [{ type: 'text', text: 'Live write prompt' }] } },
  ]);
  const trailingFrame = zlib.zstdCompressSync(
    Buffer.from(`${JSON.stringify({ type: 'assistant/message', time: 1786648002000, data: { content: 'half-written' } })}\n`),
  );
  // 截取半截末尾帧模拟 DSH 正在实时追加写盘
  const truncatedStream = Buffer.concat([goodFrames, trailingFrame.subarray(0, 7)]);
  fs.writeFileSync(path.join(dir3, 'session.v4.jsonl.zstd'), truncatedStream);

  const rootCacheDir = path.join(dshDir, 'session_projcache', 'sessions');
  fs.mkdirSync(rootCacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(rootCacheDir, `${sid3}.json`),
    JSON.stringify({
      version: 1,
      record: { rows: { title: { val: 'Root Projcache Title' } } },
    }),
    'utf8',
  );

  const warnings: string[] = [];
  const sessions = dshAdapter.collectSessions({ paths: [dshDir] }, { machine: 'PC-DSH', warnings });
  assert.equal(sessions.length, 3);

  const s1 = sessions.find((s) => s.id === sid1)!;
  assert.equal(s1.title, 'Cached DSH Title');
  assert.equal(s1.project, 'D:/Code/study');
  assert.equal(s1.turns.length, 2);
  assert.equal(s1.turns[0]!.text, 'Hello DSH');
  assert.equal(s1.turns[1]!.text, 'DSH v4 answer');
  assert.deepEqual(s1.turns[1]!.tools, ['bash']);

  const s2 = sessions.find((s) => s.id === sid2)!;
  assert.equal(s2.title, 'Explicit Title');
  assert.equal(s2.project, 'D:/Code/CustomCwd');

  const s3 = sessions.find((s) => s.id === sid3)!;
  assert.equal(s3.title, 'Root Projcache Title');
  assert.equal(s3.turns.length, 1);
  assert.equal(s3.turns[0]!.text, 'Live write prompt');
  assert.ok(warnings.some((w) => w.includes('Salvaged') && w.includes(sid3)));
});

test('dshAdapter & dsh-clean: strips thinking blocks, inline <think> tags, intermediate narration, synthetic users & aborted steps', (t) => {
  // 1. stripThinkingTags 单元测试：剥离正文思考标签并保留代码块示例
  const rawTagged = [
    '<think>\nHidden internal chain of thought\n</think>',
    'Real prose with `<think>inline-code-preserved</think>` intact.',
    '',
    '```xml',
    '<thinking>code-fence-preserved</thinking>',
    '```',
    '',
    '<thought>more hidden reasoning</thought>',
    'Trailing line',
    '<reasoning>unclosed tail reasoning',
  ].join('\n');
  const stripped = stripThinkingTags(rawTagged);
  assert.match(stripped, /Real prose with `<think>inline-code-preserved<\/think>` intact\./);
  assert.match(stripped, /<thinking>code-fence-preserved<\/thinking>/);
  assert.doesNotMatch(stripped, /Hidden internal chain of thought/);
  assert.doesNotMatch(stripped, /more hidden reasoning/);
  assert.doesNotMatch(stripped, /unclosed tail reasoning/);

  // 2. isDshSyntheticUserText 规则覆盖检查
  assert.equal(isDshSyntheticUserText('<system-reminder>\nSkill list'), true);
  assert.equal(isDshSyntheticUserText('Current runtime context. Snapshot'), true);
  assert.equal(isDshSyntheticUserText('Time sampled while preparing turn 2, step 1: 2026-12-01'), true);
  assert.equal(isDshSyntheticUserText('Background subagent abcdef12-3456 finished'), true);
  assert.equal(isDshSyntheticUserText('请帮我写一段 XML 解析 `<system-reminder>`'), false);

  // 3. cleanDshTurns 直接测试：跨系统插入事件合并助手链，丢弃中断空卡片
  const directCleaned = cleanDshTurns([
    { role: 'user', timestamp: 't0', text: 'The approval policy changed from "ask" to "never".', tools: [] },
    { role: 'user', timestamp: 't1', text: 'Question 1', tools: [] },
    { role: 'assistant', timestamp: 't2', text: 'Let me check...', tools: ['read'] },
    { role: 'user', timestamp: 't3', text: 'Background subagent 12345678-aaaa finished', tools: [] },
    { role: 'assistant', timestamp: 't4', text: '<think>secret</think>Answer 1 with `<code>`', tools: ['grep'] },
    { role: 'user', timestamp: 't5', text: 'Aborted question', tools: [] },
    { role: 'assistant', timestamp: 't6', text: '', tools: ['pwsh'] },
  ]);
  assert.equal(directCleaned.length, 3);
  assert.deepEqual(directCleaned[0], { role: 'user', timestamp: 't1', text: 'Question 1', tools: [] });
  assert.deepEqual(directCleaned[1], {
    role: 'assistant',
    timestamp: 't4',
    text: 'Answer 1 with `<code>`',
    tools: ['read', 'grep'],
  });
  assert.deepEqual(directCleaned[2], { role: 'user', timestamp: 't5', text: 'Aborted question', tools: [] });

  // 4. dshAdapter 端到端解析真实风格 v4 Zstd 事件流
  const tmp = makeTempDir(t);
  const dshDir = path.join(tmp, '.dsh');
  const sid = 'session-think-filter-001';
  const sessDir = path.join(dshDir, 'sessions', '--D-Code-clean--', sid);
  fs.mkdirSync(sessDir, { recursive: true });

  const packFrames = (events: unknown[]): Buffer =>
    Buffer.concat(events.map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`))));

  const stream = packFrames([
    { type: 'session', id: sid, createdAt: 1786650000000 },
    { type: 'turn/start', time: 1786650000500 },
    // 各类非 user 来源注入必须全部跳过
    { type: 'user/message', time: 1786650001000, data: { source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'Policy updated' }] } },
    { type: 'user/message', time: 1786650002000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Explain how DSH thinking works.' }] } },
    { type: 'user/message', time: 1786650002100, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context. Snapshot' }] } },
    { type: 'user/message', time: 1786650002200, data: { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<system-reminder>\nskills' }] } },
    { type: 'user/message', time: 1786650002300, data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-12-01' }] } },
    // 旧版无 source 字段但匹配合成文本，也应跳过
    { type: 'user/message', time: 1786650002400, data: { content: [{ type: 'text', text: 'Current runtime context. Legacy snapshot' }] } },
    // 独立推理事件 + 中间旁白工具调用步骤
    { type: 'assistant/thinking', time: 1786650002500, data: { text: 'Ignored thinking event' } },
    {
      type: 'assistant/message',
      time: 1786650003000,
      data: {
        message: {
          content: [
            { type: 'reasoning', text: 'Secret step 1 reasoning' },
            { type: 'thinking', text: 'Secret thinking block' },
            { type: 'thought', text: 'Secret thought block' },
            { type: 'analysis', text: 'Secret analysis block' },
            { type: 'text', text: 'I will check the files first.' },
            { type: 'tool-call', name: 'read' },
          ],
        },
      },
    },
    { type: 'user/message', time: 1786650003500, data: { source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'Background subagent abcdef12-3456 finished' }] } },
    {
      type: 'assistant/message',
      time: 1786650004000,
      data: {
        message: {
          content: [
            { type: 'reasoning', text: 'Secret step 2 reasoning' },
            { type: 'text', text: 'Now searching symbols.' },
            { type: 'tool-call', name: 'grep' },
          ],
        },
      },
    },
    {
      type: 'assistant/message',
      time: 1786650005000,
      data: {
        message: {
          content: [
            { type: 'redacted_thinking', text: 'Redacted thoughts' },
            { type: 'text', text: '<think>inline hidden</think>Final clean DSH answer with `<think>literal</think>`.' },
          ],
        },
      },
    },
    { type: 'turn/end', time: 1786650005500 },
    // 第二轮中断（仅工具调用旁白，无最终答复）：不应泄漏 tools 或产生空助手卡
    { type: 'turn/start', time: 1786650006000 },
    { type: 'user/message', time: 1786650006100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Second aborted question' }] } },
    {
      type: 'assistant/message',
      time: 1786650007000,
      data: {
        message: {
          content: [
            { type: 'text', text: 'Starting pwsh before abort...' },
            { type: 'tool-call', name: 'pwsh' },
          ],
        },
      },
    },
    { type: 'turn/end', time: 1786650007500 },
    // 第三轮正常回复：验证没有泄漏上一轮中断的 pwsh 工具
    { type: 'turn/start', time: 1786650008000 },
    { type: 'user/message', time: 1786650008100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Third clean question' }] } },
    {
      type: 'assistant/message',
      time: 1786650009000,
      data: {
        message: {
          content: [{ type: 'text', text: 'Third clean answer' }],
        },
      },
    },
    { type: 'turn/end', time: 1786650009500 },
  ]);

  fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), stream);

  const collected = dshAdapter.collectSessions({ paths: [dshDir] }, { machine: 'PC-CLEAN', warnings: [] });
  assert.equal(collected.length, 1);
  const s = collected[0]!;
  assert.equal(s.turns.length, 5);
  assert.equal(s.turns[0]!.role, 'user');
  assert.equal(s.turns[0]!.text, 'Explain how DSH thinking works.');
  assert.equal(s.turns[1]!.role, 'assistant');
  assert.equal(s.turns[1]!.text, 'Final clean DSH answer with `<think>literal</think>`.');
  assert.deepEqual(s.turns[1]!.tools, ['read', 'grep']);
  // 第二轮用户提问保留，被中断的工具旁白未产生任何空卡片，也未把 pwsh 泄漏给第三轮
  assert.equal(s.turns[2]!.role, 'user');
  assert.equal(s.turns[2]!.text, 'Second aborted question');
  assert.equal(s.turns[3]!.role, 'user');
  assert.equal(s.turns[3]!.text, 'Third clean question');
  assert.equal(s.turns[4]!.role, 'assistant');
  assert.equal(s.turns[4]!.text, 'Third clean answer');
  assert.deepEqual(s.turns[4]!.tools, []);
});

test('claudeAdapter: skips tool_result/thinking/subagents/isMeta, extracts summary title, groups same message.id', (t) => {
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

  // 第二个文件：测试 isMeta 跳过、summary 显式标题、以及同 message.id 分组聚合
  const groupedFile = path.join(projectsDir, 'claude-2.jsonl');
  writeJsonl(groupedFile, [
    {
      type: 'summary',
      sessionId: 'claude-2',
      summary: 'Refactor OAuth Token Refresh Flow',
    },
    {
      type: 'user',
      sessionId: 'claude-2',
      isMeta: true,
      cwd: 'D:\\Code\\OAuthApp',
      timestamp: '2026-11-28T06:00:00Z',
      message: {
        role: 'user',
        content: '<local-command-caveat>Synthetic wrapper should never be a turn or title</local-command-caveat>',
      },
    },
    {
      type: 'user',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:01Z',
      message: { role: 'user', content: 'Fix token refresh race condition' },
    },
    // 同一 message.id = msg_01 拆成 3 条 JSONL 记录（thinking + text + tool_use）
    {
      type: 'assistant',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:02Z',
      message: {
        id: 'msg_01',
        model: 'claude-opus-4-6',
        content: [{ type: 'thinking', thinking: 'analyzing race...' }],
      },
    },
    {
      type: 'assistant',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:03Z',
      message: {
        id: 'msg_01',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'Let me inspect the refresh lock first.' }],
      },
    },
    {
      type: 'assistant',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:04Z',
      message: {
        id: 'msg_01',
        model: 'claude-opus-4-6',
        content: [{ type: 'tool_use', name: 'Read', input: {} }],
      },
    },
    {
      type: 'user',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:05Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
      },
    },
    // 新 message.id = msg_02 -> 应先刷出 msg_01，再单独形成一条助手轮次
    {
      type: 'assistant',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:08Z',
      message: {
        id: 'msg_02',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'Added mutex guard around refresh.' }],
      },
    },
    {
      type: 'assistant',
      sessionId: 'claude-2',
      timestamp: '2026-11-28T06:00:09Z',
      message: {
        id: 'msg_02',
        model: 'claude-opus-4-6',
        content: [{ type: 'tool_use', name: 'Edit', input: {} }],
      },
    },
  ]);

  const sessions = claudeAdapter.collectSessions({ paths: [path.join(tmp, 'projects')] });
  assert.equal(sessions.length, 2);

  const s1 = sessions.find((s) => s.id === 'claude-1')!;
  assert.equal(s1.project, 'D:/Code/ClaudeApp');
  assert.equal(s1.model, 'claude-sonnet-4-5');
  assert.equal(s1.turns.length, 2);
  assert.equal(s1.turns[0]!.text, 'Audit auth module');
  assert.equal(s1.turns[1]!.text, 'Auth looks solid.');
  assert.deepEqual(s1.turns[1]!.tools, ['Read']);

  const s2 = sessions.find((s) => s.id === 'claude-2')!;
  assert.equal(s2.title, 'Refactor OAuth Token Refresh Flow');
  assert.equal(s2.project, 'D:/Code/OAuthApp');
  assert.equal(s2.turns.length, 3);
  assert.equal(s2.turns[0]!.role, 'user');
  assert.equal(s2.turns[0]!.text, 'Fix token refresh race condition');
  // msg_01 文本与 Read 工具绑定在同一个助手轮次中
  assert.equal(s2.turns[1]!.role, 'assistant');
  assert.equal(s2.turns[1]!.text, 'Let me inspect the refresh lock first.');
  assert.deepEqual(s2.turns[1]!.tools, ['Read']);
  // msg_02 文本与 Edit 工具在 EOF 刷出为独立轮次
  assert.equal(s2.turns[2]!.role, 'assistant');
  assert.equal(s2.turns[2]!.text, 'Added mutex guard around refresh.');
  assert.deepEqual(s2.turns[2]!.tools, ['Edit']);
});

test('codexAdapter: parses response_item, strips AGENTS.md/collaboration_mode, flushes pending tools before user & EOF', (t) => {
  const tmp = makeTempDir(t);
  const sessionsDir = path.join(tmp, 'codex', '2026');

  // File 1: response_item 与 event_msg 并存时不重复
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

  // File 2: 仅 event_msg 时回退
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

  // File 3: 剥离合成包装块（含 <AGENTS.md> 与 <collaboration_mode>）+ 工具轮次在用户前与 EOF 刷新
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
            text: [
              '<permissions instructions>read-only</permissions instructions>',
              '<INSTRUCTIONS>Follow rules</INSTRUCTIONS>',
              '<AGENTS.md>Project agent conventions</AGENTS.md>',
              '<collaboration_mode>default</collaboration_mode>',
              'Actual user prompt',
            ].join('\n'),
          },
        ],
      },
    },
    // 纯工具调用后紧跟新用户发言 -> 应落盘工具轮次
    {
      timestamp: '2026-11-28T08:00:03Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell_command' },
    },
    {
      timestamp: '2026-11-28T08:00:04Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Continue with patch' }],
      },
    },
    // 文件末尾纯工具调用 -> 应在 EOF 落盘
    {
      timestamp: '2026-11-28T08:00:05Z',
      type: 'response_item',
      payload: { type: 'custom_tool_call', name: 'apply_patch' },
    },
  ]);

  const sessions = codexAdapter.collectSessions({ paths: [path.join(tmp, 'codex')] });
  assert.equal(sessions.length, 3);

  const s1 = sessions.find((s) => s.id === 'codex-1')!;
  assert.equal(s1.project, 'D:/Code/CodexProj');
  assert.equal(s1.turns.length, 2);
  assert.equal(s1.turns[0]!.text, 'Write tests');
  assert.equal(s1.turns[1]!.text, 'Tests written.');

  const s2 = sessions.find((s) => s.id === 'codex-2')!;
  assert.equal(s2.turns.length, 2);
  assert.equal(s2.turns[0]!.text, 'Fallback prompt');
  assert.equal(s2.turns[1]!.text, 'Fallback answer');

  const s3 = sessions.find((s) => s.id === 'codex-3')!;
  assert.equal(s3.title, 'Actual user prompt');
  assert.equal(s3.project, 'D:/Code/CodexEnvProj');
  assert.equal(s3.turns.length, 4);
  assert.equal(s3.turns[0]!.text, 'Actual user prompt');
  assert.equal(s3.turns[1]!.role, 'assistant');
  assert.equal(s3.turns[1]!.text, '');
  assert.deepEqual(s3.turns[1]!.tools, ['shell_command']);
  assert.equal(s3.turns[2]!.role, 'user');
  assert.equal(s3.turns[2]!.text, 'Continue with patch');
  assert.equal(s3.turns[3]!.role, 'assistant');
  assert.equal(s3.turns[3]!.text, '');
  assert.deepEqual(s3.turns[3]!.tools, ['apply_patch']);
});

test('incremental sourceCache skips unchanged files, invalidates on edit/artifact change, and fullRescan bypasses cache', (t) => {
  const tmp = makeTempDir(t);
  const agBrain = path.join(tmp, 'ag-brain');
  const agSessDir = path.join(agBrain, 'ag-inc-1');
  const agTranscript = path.join(agSessDir, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(agTranscript, [
    {
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-28T09:00:00Z',
      content: '<USER_REQUEST>Initial AG turn</USER_REQUEST>',
    },
  ]);

  const claudeRoot = path.join(tmp, 'claude');
  const claudeFile = path.join(claudeRoot, 'proj', 'c-inc-1.jsonl');
  writeJsonl(claudeFile, [
    {
      type: 'user',
      sessionId: 'c-inc-1',
      timestamp: '2026-11-28T09:05:00Z',
      message: { role: 'user', content: 'Initial Claude turn' },
    },
  ]);

  const codexRoot = path.join(tmp, 'codex');
  writeJsonl(path.join(codexRoot, 'r-inc-1.jsonl'), [
    {
      timestamp: '2026-11-28T09:06:00Z',
      type: 'session_meta',
      payload: { id: 'codex-inc-1' },
    },
    {
      timestamp: '2026-11-28T09:06:01Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Initial Codex turn' },
    },
  ]);

  const dshRoot = path.join(tmp, 'dsh');
  const dshSessDir = path.join(dshRoot, 'sessions', '--D-Code-inc--', 'dsh-inc-1');
  fs.mkdirSync(dshSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(dshSessDir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({ type: 'session', id: 'dsh-inc-1', createdAt: 1786650000000 })}\n` +
          `${JSON.stringify({ type: 'user/message', time: 1786650001000, data: { content: [{ type: 'text', text: 'Initial DSH turn' }] } })}\n`,
      ),
    ),
  );

  const cfg: Partial<SessionDockConfig> = {
    machine: 'INC-HOST',
    agents: {
      antigravity: { enabled: true, paths: [agBrain] },
      claude: { enabled: true, paths: [claudeRoot] },
      codex: { enabled: true, paths: [codexRoot] },
      dsh: { enabled: true, paths: [dshRoot] },
    },
  };

  const cache = createMemorySourceCache();

  // 第 1 次扫描：全量解析并填充 sourceCache
  const pass1 = collectAllSessions(cfg, { sourceCache: cache });
  assert.equal(pass1.sessions.length, 4);
  assert.equal(pass1.skippedUnchanged, 0);
  assert.equal(cache.entries.size, 4);

  // 第 2 次扫描（无变更）：全部 4 个源文件均应跳过
  const pass2 = collectAllSessions(cfg, { sourceCache: cache });
  assert.equal(pass2.sessions.length, 0);
  assert.equal(pass2.skippedUnchanged, 4);

  // 第 3 次扫描（fullRescan: true）：绕过缓存全部重扫
  const pass3 = collectAllSessions(cfg, { sourceCache: cache, fullRescan: true });
  assert.equal(pass3.sessions.length, 4);
  assert.equal(pass3.skippedUnchanged, 0);

  // 第 4 次扫描：在 Antigravity 会话目录新增顶层 .md 产物 -> 仅 Antigravity 指纹失效被重扫，其余 3 个跳过
  fs.writeFileSync(path.join(agSessDir, 'walkthrough.md'), '# Walkthrough\nUpdated!', 'utf8');
  const pass4 = collectAllSessions(cfg, { sourceCache: cache });
  assert.equal(pass4.sessions.length, 1);
  assert.equal(pass4.sessions[0]!.id, 'ag-inc-1');
  assert.equal(pass4.sessions[0]!.artifacts?.length, 1);
  assert.equal(pass4.skippedUnchanged, 3);

  // 验证 buildFileFingerprint 对单文件与多文件的确定性
  const fpSingle1 = buildFileFingerprint([claudeFile]);
  const fpSingle2 = buildFileFingerprint([claudeFile]);
  assert.equal(fpSingle1, fpSingle2);
  assert.match(fpSingle1, /^\d+(?:\.\d+)?:\d+$/);
});

test('multi-root dedup uses compareSessionFreshness so newer updatedAt beats older copy with more turns', (t) => {
  const tmp = makeTempDir(t);
  const rootOld = path.join(tmp, 'root-old');
  const rootNew = path.join(tmp, 'root-new');

  // 旧副本：3 轮对话但 updatedAt 较早
  writeJsonl(path.join(rootOld, 'dup.jsonl'), [
    {
      type: 'user',
      sessionId: 'dup-id',
      timestamp: '2026-11-28T01:00:00Z',
      message: { role: 'user', content: 'Turn 1 old' },
    },
    {
      type: 'assistant',
      sessionId: 'dup-id',
      timestamp: '2026-11-28T01:01:00Z',
      message: { content: [{ type: 'text', text: 'Turn 2 old' }] },
    },
    {
      type: 'user',
      sessionId: 'dup-id',
      timestamp: '2026-11-28T01:02:00Z',
      message: { role: 'user', content: 'Turn 3 old' },
    },
  ]);

  // 新副本：仅 1 轮对话但 updatedAt 更新 -> 应胜出
  writeJsonl(path.join(rootNew, 'dup.jsonl'), [
    {
      type: 'user',
      sessionId: 'dup-id',
      timestamp: '2026-11-28T05:00:00Z',
      message: { role: 'user', content: 'Fresh rewritten turn' },
    },
  ]);

  const sessions = claudeAdapter.collectSessions({ paths: [rootOld, rootNew] });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.updatedAt, '2026-11-28T05:00:00.000Z');
  assert.equal(sessions[0]!.turns[0]!.text, 'Fresh rewritten turn');
});

test('registry: ADAPTERS, isolation, explicit disabled-agent warning, and cached Git context attachment', (t) => {
  const tmp = makeTempDir(t);
  const corruptDir = path.join(tmp, 'claude');
  const gitRepoDir = path.join(tmp, 'demo-git-proj');
  const expectedShortCommit = initTempGitRepo(gitRepoDir, 'feat/git-ctx-check');

  writeJsonl(path.join(corruptDir, 'broken.jsonl'), [
    '{not valid json',
    JSON.stringify({
      type: 'user',
      sessionId: 'good-after-bad-line',
      cwd: gitRepoDir,
      timestamp: '2026-11-28T08:00:00Z',
      message: { role: 'user', content: 'Recovered turn' },
    }),
  ]);

  // 独立测试 getProjectGitContext 及其缓存行为
  const gitCache = new Map<string, SessionGitContext | null>();
  const ctx1 = getProjectGitContext(gitRepoDir, gitCache);
  assert.deepEqual(ctx1, { branch: 'feat/git-ctx-check', commit: expectedShortCommit });
  // 命中缓存
  const ctx2 = getProjectGitContext(gitRepoDir, gitCache);
  assert.deepEqual(ctx2, ctx1);
  // 不存在的路径与非 Git 目录均返回 null 且不抛错
  assert.equal(getProjectGitContext(path.join(tmp, 'does-not-exist'), gitCache), null);
  assert.equal(getProjectGitContext(corruptDir, gitCache), null);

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

  const cfg: Partial<SessionDockConfig> = {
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
  assert.equal(res.sessions[0]!.id, 'custom-newer');
  assert.equal(res.sessions[1]!.id, 'good-after-bad-line');
  assert.equal(res.sessions[0]!.machine, 'TEST-HOST');
  // 本地存在的 Git 项目应自动附着 branch 与 commit
  assert.deepEqual(res.sessions[1]!.git, {
    branch: 'feat/git-ctx-check',
    commit: expectedShortCommit,
  });
  assert.ok(res.warnings.some((w) => w.includes('failing-test-adapter')));
  assert.ok(res.warnings.some((w) => w.includes('malformed JSONL line')));
  // 未显式指定 agents 时，不应对禁用代理产生噪音告警
  assert.ok(!res.warnings.some((w) => w.includes('skipped because disabled in config')));

  // 显式指定被禁用的代理时，必须给出明确告警
  const explicitDisabled = collectAllSessions(cfg, { agents: ['dsh', 'claude'] });
  assert.ok(
    explicitDisabled.warnings.some((w) => w === 'dsh: skipped because disabled in config'),
  );
  assert.equal(explicitDisabled.sessions.length, 1);
  assert.equal(explicitDisabled.sessions[0]!.id, 'good-after-bad-line');
});
