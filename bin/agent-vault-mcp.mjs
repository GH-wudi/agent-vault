#!/usr/bin/env node
import { startMcpServer } from '../src/mcp/server.mjs';

function parseArgs(argv) {
  const configOverrides = {};
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--vault') {
      const val = argv[++i];
      if (!val) {
        throw new Error('Missing value for --vault');
      }
      configOverrides.vaultDir = val;
    } else if (arg.startsWith('--vault=')) {
      configOverrides.vaultDir = arg.slice('--vault='.length);
    } else if (arg === '--config') {
      const val = argv[++i];
      if (!val) {
        throw new Error('Missing value for --config');
      }
      configOverrides.configPath = val;
    } else if (arg.startsWith('--config=')) {
      configOverrides.configPath = arg.slice('--config='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { configOverrides, help };
}

try {
  const { configOverrides, help } = parseArgs(process.argv.slice(2));
  if (help) {
    process.stderr.write(
      'Usage: agent-vault-mcp [--vault <dir>] [--config <path>]\n' +
        'Runs the Agent Vault MCP server over stdio (line-delimited JSON-RPC 2.0).\n',
    );
    process.exit(0);
  }
  await startMcpServer({ configOverrides });
} catch (err) {
  process.stderr.write(`[agent-vault-mcp] ${err?.message || err}\n`);
  process.exit(1);
}
