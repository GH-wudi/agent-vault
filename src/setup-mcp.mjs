import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, resolveVaultDir } from './config.mjs';

const DEFAULT_PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function createBackupPath(targetPath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${targetPath}.bak.${stamp}`;
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${targetPath}.bak.${stamp}-${counter++}`;
  }
  return candidate;
}

/**
 * Build MCP configuration snippets for Antigravity, Claude Code, Codex, and DSH.
 */
export function buildMcpSnippets({ vaultDir, projectRoot } = {}) {
  const root = projectRoot ? path.resolve(expandHome(projectRoot)) : DEFAULT_PROJECT_ROOT;
  const resolvedVaultDir = vaultDir
    ? path.resolve(expandHome(vaultDir))
    : path.resolve(resolveVaultDir());
  const mcpBinPath = path.resolve(root, 'bin', 'agent-vault-mcp.mjs');
  const args = [mcpBinPath, '--vault', resolvedVaultDir];

  const primaryConfigPath = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
  const legacyConfigPath = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json');
  const serverEntry = {
    command: 'node',
    args,
  };
  const mcpServers = {
    'agent-vault': serverEntry,
  };

  const antigravity = {
    primaryConfigPath,
    legacyConfigPath,
    serverName: 'agent-vault',
    mcpServers,
    json: JSON.stringify({ mcpServers }, null, 2),
  };

  const claude = {
    configPath: path.join(os.homedir(), '.claude.json'),
    command: `claude mcp add agent-vault -- node "${mcpBinPath}" --vault "${resolvedVaultDir}"`,
    mcpServers,
    json: JSON.stringify({ mcpServers }, null, 2),
  };

  const codex = {
    configPath: path.join(os.homedir(), '.codex', 'config.toml'),
    command: `codex mcp add agent-vault -- node "${mcpBinPath}" --vault "${resolvedVaultDir}"`,
    toml: [
      '[mcp_servers.agent-vault]',
      'command = "node"',
      `args = [${JSON.stringify(mcpBinPath)}, "--vault", ${JSON.stringify(resolvedVaultDir)}]`,
    ].join('\n'),
  };

  const dshGuide = [
    'DSH MCP / Relay Guide:',
    `- Command: node "${mcpBinPath}" --vault "${resolvedVaultDir}"`,
    '- Use MCP tools (vault_list_sessions, vault_search_sessions, vault_get_session, vault_sync) in any MCP-compatible client.',
    '- For native same-session handoff across PCs in DSH, close DSH completely on both PCs and use:',
    `  node "${path.resolve(root, 'bin', 'agent-vault.mjs')}" dsh-relay list`,
    `  node "${path.resolve(root, 'bin', 'agent-vault.mjs')}" dsh-relay pack <session-id>`,
    `  node "${path.resolve(root, 'bin', 'agent-vault.mjs')}" dsh-relay unpack <session-id>`,
  ].join('\n');

  return {
    antigravity,
    claude,
    codex,
    dshGuide,
  };
}

/**
 * Preview or apply Antigravity global MCP configuration for agent-vault.
 */
export function runSetupMcp({
  vaultDir,
  projectRoot,
  apply = false,
  targetPath,
} = {}) {
  const snippets = buildMcpSnippets({ vaultDir, projectRoot });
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

  let existing = {};
  let backupPath = null;
  let existingRaw = null;

  if (fs.existsSync(resolvedTarget)) {
    existingRaw = fs.readFileSync(resolvedTarget, 'utf8');
    if (existingRaw.trim().length > 0) {
      let parsed;
      try {
        parsed = JSON.parse(existingRaw);
      } catch (err) {
        throw new Error(
          `Existing MCP config at "${resolvedTarget}" contains malformed JSON (${err?.message || err}). Aborting without modifying file.`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(
          `Existing MCP config at "${resolvedTarget}" must be a JSON object. Aborting without modifying file.`,
        );
      }
      if (
        parsed.mcpServers !== undefined &&
        (parsed.mcpServers === null ||
          typeof parsed.mcpServers !== 'object' ||
          Array.isArray(parsed.mcpServers))
      ) {
        throw new Error(
          `Existing MCP config at "${resolvedTarget}" has a non-object "mcpServers" field. Aborting without modifying file.`,
        );
      }
      existing = parsed;
    }
  }

  if (existingRaw !== null && existingRaw.trim().length > 0) {
    backupPath = createBackupPath(resolvedTarget);
    fs.writeFileSync(backupPath, existingRaw, 'utf8');
  }

  const merged = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers || {}),
      'agent-vault': snippets.antigravity.mcpServers['agent-vault'],
    },
  };

  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
  fs.writeFileSync(resolvedTarget, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');

  return {
    snippets,
    applied: true,
    targetPath: resolvedTarget,
    backupPath,
  };
}
