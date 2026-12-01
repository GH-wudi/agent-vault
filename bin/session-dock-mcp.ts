#!/usr/bin/env node
/**
 * SessionDock MCP Server 可执行入口 (`bin/session-dock-mcp.ts`)
 *
 * 通过 stdio JSON-RPC 2.0 暴露 SessionDock MCP 工具与资源模板。
 * 注意：stdout 必须严格专供 MCP JSON-RPC 协议帧，任何帮助文案或诊断日志仅写入 stderr。
 */

import { parseArgs } from 'node:util';
import { assertSupportedNodeVersion } from '../src/config.ts';
import { startMcpServer } from '../src/mcp/server.ts';
import type { ConfigOverrides } from '../src/types.ts';

function parseMcpCliArgs(argv: readonly string[]): {
  configOverrides: ConfigOverrides;
  help: boolean;
} {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      vault: { type: 'string' },
      config: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
    strict: true,
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument: ${positionals[0]}`);
  }

  const configOverrides: ConfigOverrides = {};
  if (typeof values.vault === 'string') {
    if (!values.vault.trim()) {
      throw new Error('Option --vault must not be empty');
    }
    configOverrides.vaultDir = values.vault;
  }
  if (typeof values.config === 'string') {
    if (!values.config.trim()) {
      throw new Error('Option --config must not be empty');
    }
    configOverrides.configPath = values.config;
  }

  return {
    configOverrides,
    help: Boolean(values.help),
  };
}

try {
  assertSupportedNodeVersion(26);
  const { configOverrides, help } = parseMcpCliArgs(process.argv.slice(2));
  if (help) {
    process.stderr.write(
      'Usage: session-dock-mcp [--vault <dir>] [--config <path>]\n' +
        'Runs the SessionDock MCP server over stdio using @modelcontextprotocol/sdk.\n',
    );
    process.exit(0);
  }
  await startMcpServer({ configOverrides });
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[session-dock-mcp] ${msg}\n`);
  process.exit(1);
}
