/**
 * SessionDock MCP 客户端一键配置工具 (MCP Client Setup & Snippet Generator)
 *
 * 为 Antigravity、Claude Code（含 Stop Hook 增量导出片段）、Codex 与 DSH 生成
 * 指向 `bin/session-dock-mcp.ts`、服务键名为 `'session-dock'` 的配置片段，
 * 并以“先校验 -> 再备份 -> 原子写入”的安全流程合并写入 Antigravity 全局 `mcp_config.json`。
 *
 * 关键设计：
 * - 默认将 `command` 设为 `process.execPath`（当前 Node 26 绝对路径），避免 GUI 客户端
 *   找不到 nvm/fnm/volta 中的 Node 26；可通过 `usePathNode: true` 切换为 `'node'`。
 * - 默认不在 `args` 中硬编码 `--vault`，使 MCP Server 动态遵循 `~/.session-dock/config.json`
 *   与 `SESSION_DOCK_DIR`（及旧版 `~/.agent-vault/config.json` / `AGENT_VAULT_DIR`）；
 *   仅当调用方显式传入 `vaultDir` 时才附加 `['--vault', resolvedVaultDir]`。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from './config.ts';
import { atomicWriteFileSync } from './utils/fs.ts';

const DEFAULT_PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const MCP_SERVER_NAME = 'session-dock';

export interface McpServerEntry {
  command: string;
  args: string[];
}

export interface AntigravityMcpSnippet {
  primaryConfigPath: string;
  legacyConfigPath: string;
  serverName: string;
  mcpServers: Record<string, McpServerEntry>;
  json: string;
}

export interface ClaudeMcpSnippet {
  configPath: string;
  command: string;
  mcpServers: Record<string, McpServerEntry>;
  json: string;
}

export interface ClaudeHookSnippet {
  settingsPath: string;
  command: string;
  hooks: {
    Stop: Array<{
      hooks: Array<{
        type: 'command';
        command: string;
      }>;
    }>;
  };
  json: string;
}

export interface CodexMcpSnippet {
  configPath: string;
  command: string;
  toml: string;
}

export interface McpSnippets {
  antigravity: AntigravityMcpSnippet;
  claude: ClaudeMcpSnippet;
  claudeHook: ClaudeHookSnippet;
  codex: CodexMcpSnippet;
  dshGuide: string;
}

export interface BuildMcpSnippetsOptions {
  /** 仅在调用方显式传入时才在 args 中附加 `--vault <dir>`；省略则让 MCP 动态读取配置 */
  vaultDir?: string;
  /** 覆盖项目根目录（默认自动定位到当前包根目录） */
  projectRoot?: string;
  /** 为 true 时使用 `'node'` 而非 `process.execPath` */
  usePathNode?: boolean;
}

export interface RunSetupMcpOptions extends BuildMcpSnippetsOptions {
  /** 为 true 时将合并后的配置原子写入磁盘；默认 false（仅 dry-run 预览） */
  apply?: boolean;
  /** 自定义目标 `mcp_config.json` 路径；默认写入 Antigravity 主配置路径 */
  targetPath?: string;
}

export interface RunSetupMcpResult {
  snippets: McpSnippets;
  applied: boolean;
  targetPath: string;
  backupPath: string | null;
}

function createBackupPath(targetPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${targetPath}.bak.${stamp}`;
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${targetPath}.bak.${stamp}-${counter++}`;
  }
  return candidate;
}

function formatShellArg(value: string): string {
  if (/^[a-zA-Z0-9._-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * 构建 Antigravity、Claude Code（含 Stop Hook）、Codex 与 DSH 的 SessionDock MCP 配置片段。
 */
export function buildMcpSnippets(options: BuildMcpSnippetsOptions = {}): McpSnippets {
  const root = options.projectRoot
    ? path.resolve(expandHome(options.projectRoot))
    : DEFAULT_PROJECT_ROOT;
  const explicitVaultDir =
    typeof options.vaultDir === 'string' && options.vaultDir.trim().length > 0
      ? path.resolve(expandHome(options.vaultDir.trim()))
      : null;

  const nodeCommand = options.usePathNode ? 'node' : process.execPath;
  const mcpBinPath = path.resolve(root, 'bin', 'session-dock-mcp.ts');
  const cliBinPath = path.resolve(root, 'bin', 'session-dock.ts');

  // 仅当调用方显式指定 vaultDir 时附加 --vault，避免锁死后续 config.json / SESSION_DOCK_DIR 变更
  const args = explicitVaultDir ? [mcpBinPath, '--vault', explicitVaultDir] : [mcpBinPath];

  const primaryConfigPath = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
  const legacyConfigPath = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json');
  const serverEntry: McpServerEntry = {
    command: nodeCommand,
    args,
  };
  const mcpServers: Record<string, McpServerEntry> = {
    [MCP_SERVER_NAME]: serverEntry,
  };

  const cliNodePrefix = formatShellArg(nodeCommand);
  const mcpCmdLine = [cliNodePrefix, ...args.map(formatShellArg)].join(' ');

  const antigravity: AntigravityMcpSnippet = {
    primaryConfigPath,
    legacyConfigPath,
    serverName: MCP_SERVER_NAME,
    mcpServers,
    json: JSON.stringify({ mcpServers }, null, 2),
  };

  const claude: ClaudeMcpSnippet = {
    configPath: path.join(os.homedir(), '.claude.json'),
    command: `claude mcp add ${MCP_SERVER_NAME} -- ${mcpCmdLine}`,
    mcpServers,
    json: JSON.stringify({ mcpServers }, null, 2),
  };

  const hookArgs = [cliBinPath, 'export', '--agents', 'claude'];
  if (explicitVaultDir) {
    hookArgs.push('--vault', explicitVaultDir);
  }
  const hookCommand = [cliNodePrefix, ...hookArgs.map(formatShellArg)].join(' ');
  const claudeHookObj = {
    Stop: [
      {
        hooks: [
          {
            type: 'command' as const,
            command: hookCommand,
          },
        ],
      },
    ],
  };
  const claudeHook: ClaudeHookSnippet = {
    settingsPath: path.join(os.homedir(), '.claude', 'settings.json'),
    command: hookCommand,
    hooks: claudeHookObj,
    json: JSON.stringify({ hooks: claudeHookObj }, null, 2),
  };

  const codex: CodexMcpSnippet = {
    configPath: path.join(os.homedir(), '.codex', 'config.toml'),
    command: `codex mcp add ${MCP_SERVER_NAME} -- ${mcpCmdLine}`,
    toml: [
      `[mcp_servers.${MCP_SERVER_NAME}]`,
      `command = ${JSON.stringify(nodeCommand)}`,
      `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
    ].join('\n'),
  };

  const cliPrefix = `${cliNodePrefix} ${formatShellArg(cliBinPath)}`;
  const dshGuide = [
    'DSH MCP / Encrypted Relay Guide (SessionDock):',
    `- MCP Command: ${mcpCmdLine}`,
    '- MCP Tools: vault_list_sessions, vault_search_sessions, vault_get_session, vault_sync',
    '- MCP Resource Template: vault://sessions/{agent}/{id}',
    '- For native same-session handoff across PCs in DSH (close DSH on both PCs; set SESSION_DOCK_RELAY_KEY for E2EE):',
    `  ${cliPrefix} dsh-relay list`,
    `  ${cliPrefix} dsh-relay pack <session-id>`,
    `  ${cliPrefix} dsh-relay unpack <session-id>`,
    `  ${cliPrefix} dsh-relay clean <session-id>`,
  ].join('\n');

  return {
    antigravity,
    claude,
    claudeHook,
    codex,
    dshGuide,
  };
}

/**
 * 预览或安全写入 Antigravity 全局 MCP 配置（键名 `'session-dock'`）。
 */
export function runSetupMcp(options: RunSetupMcpOptions = {}): RunSetupMcpResult {
  const {
    vaultDir,
    projectRoot,
    usePathNode = false,
    apply = false,
    targetPath,
  } = options;

  const snippets = buildMcpSnippets({ vaultDir, projectRoot, usePathNode });
  const resolvedTarget = targetPath
    ? path.resolve(expandHome(targetPath))
    : snippets.antigravity.primaryConfigPath;

  if (!apply) {
    return {
      snippets,
      applied: false,
      targetPath: resolvedTarget,
      backupPath: null,
    };
  }

  let existing: Record<string, unknown> = {};
  let backupPath: string | null = null;
  let existingRaw: string | null = null;

  if (fs.existsSync(resolvedTarget)) {
    existingRaw = fs.readFileSync(resolvedTarget, 'utf8');
    if (existingRaw.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(existingRaw);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Existing MCP config at "${resolvedTarget}" contains malformed JSON (${msg}). Aborting without modifying file.`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(
          `Existing MCP config at "${resolvedTarget}" must be a JSON object. Aborting without modifying file.`,
        );
      }
      const parsedObj = parsed as Record<string, unknown>;
      if (
        parsedObj.mcpServers !== undefined &&
        (parsedObj.mcpServers === null ||
          typeof parsedObj.mcpServers !== 'object' ||
          Array.isArray(parsedObj.mcpServers))
      ) {
        throw new Error(
          `Existing MCP config at "${resolvedTarget}" has a non-object "mcpServers" field. Aborting without modifying file.`,
        );
      }
      existing = parsedObj;
    }
  }

  if (existingRaw !== null && existingRaw.trim().length > 0) {
    backupPath = createBackupPath(resolvedTarget);
    atomicWriteFileSync(backupPath, existingRaw, 'utf8');
  }

  const existingServers =
    existing.mcpServers &&
    typeof existing.mcpServers === 'object' &&
    !Array.isArray(existing.mcpServers)
      ? (existing.mcpServers as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = {
    ...existing,
    mcpServers: {
      ...existingServers,
      [MCP_SERVER_NAME]: snippets.antigravity.mcpServers[MCP_SERVER_NAME],
    },
  };

  atomicWriteFileSync(resolvedTarget, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');

  return {
    snippets,
    applied: true,
    targetPath: resolvedTarget,
    backupPath,
  };
}
