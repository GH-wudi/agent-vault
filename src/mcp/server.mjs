import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { loadConfig, resolveVaultDir } from '../config.mjs';
import { listSessions, loadIndex, readSession, searchSessions } from '../vault/store.mjs';
import { syncVault } from '../vault/sync.mjs';

const VALID_MODES = new Set(['resume_pack', 'compact', 'full']);

const TOOLS = [
  {
    name: 'vault_list_sessions',
    description: 'List synced AI agent sessions in the local Agent Vault (supports filtering by agent, machine, project, and limit).',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Filter by agent name (e.g. antigravity, dsh, claude, codex)',
        },
        machine: {
          type: 'string',
          description: 'Filter by machine hostname',
        },
        project: {
          type: 'string',
          description: 'Filter by project path or name substring',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of sessions to return (default: 30)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vault_search_sessions',
    description: 'Search across synced AI agent sessions by keyword in titles, projects, and conversation transcripts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords',
        },
        agent: {
          type: 'string',
          description: 'Filter by agent name',
        },
        machine: {
          type: 'string',
          description: 'Filter by machine hostname',
        },
        project: {
          type: 'string',
          description: 'Filter by project path or name substring',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum number of matching sessions to return (default: 20)',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'vault_get_session',
    description: 'Retrieve a session by ID or unique ID prefix. Defaults to resume_pack mode for compact cross-machine or cross-agent continuation.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Session ID or unique prefix',
        },
        mode: {
          type: 'string',
          enum: ['resume_pack', 'compact', 'full'],
          description: 'Output mode: resume_pack (default), compact, or full',
        },
        maxChars: {
          type: 'integer',
          minimum: 500,
          maximum: 200000,
          description: 'Maximum characters for resume_pack or compact output (default: 24000)',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'vault_sync',
    description: 'Synchronize Agent Vault: optionally pull from Git remote, export local sessions, rebuild index, commit, and optionally push.',
    inputSchema: {
      type: 'object',
      properties: {
        pull: {
          type: 'boolean',
          description: 'Pull from remote before exporting (default: true)',
        },
        exportLocal: {
          type: 'boolean',
          description: 'Export local agent sessions into the vault (default: true)',
        },
        push: {
          type: 'boolean',
          description: 'Push committed changes to remote (default: false)',
        },
        agents: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of agent names to export',
        },
      },
      additionalProperties: false,
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return { jsonrpc: '2.0', id, error };
}

function formatToolError(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function formatToolSuccess(text) {
  return {
    content: [{ type: 'text', text }],
    isError: false,
  };
}

function parseResourceUri(uri) {
  if (typeof uri !== 'string') {
    return null;
  }
  const match = uri.trim().match(/^vault:\/\/sessions\/([^/]+)\/(.+)$/);
  if (!match) {
    return null;
  }
  try {
    return {
      agent: decodeURIComponent(match[1]),
      id: decodeURIComponent(match[2]),
    };
  } catch {
    return null;
  }
}

async function listRecentSafely(vaultDir, limit = 50) {
  if (!fs.existsSync(vaultDir)) {
    return [];
  }
  return (await listSessions(vaultDir, { limit })) || [];
}

/**
 * Create a JSON-RPC 2.0 MCP request handler bound to optional config overrides.
 */
export function createMcpHandler({ configOverrides } = {}) {
  async function executeTool(name, args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return formatToolError('Tool arguments must be a JSON object.');
    }

    const vaultDir = await resolveVaultDir(configOverrides);

    switch (name) {
      case 'vault_list_sessions': {
        const sessions = await listSessions(vaultDir, {
          agent: args.agent,
          machine: args.machine,
          project: args.project,
          limit: args.limit,
        });
        return formatToolSuccess(
          JSON.stringify({ vaultDir, total: sessions.length, sessions }, null, 2),
        );
      }

      case 'vault_search_sessions': {
        if (typeof args.query !== 'string' || !args.query.trim()) {
          return formatToolError('Parameter "query" must be a non-empty string.');
        }
        const results = await searchSessions(vaultDir, {
          query: args.query,
          agent: args.agent,
          machine: args.machine,
          project: args.project,
          limit: args.limit,
        });
        return formatToolSuccess(
          JSON.stringify(
            { vaultDir, query: args.query, total: results.length, results },
            null,
            2,
          ),
        );
      }

      case 'vault_get_session': {
        if (typeof args.id !== 'string' || !args.id.trim()) {
          return formatToolError('Parameter "id" must be a non-empty string.');
        }
        const mode = args.mode || 'resume_pack';
        if (!VALID_MODES.has(mode)) {
          return formatToolError(
            `Invalid mode "${mode}". Expected one of: resume_pack, compact, full.`,
          );
        }
        const opts = { mode };
        if (typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)) {
          opts.maxChars = args.maxChars;
        }
        const session = await readSession(vaultDir, args.id.trim(), opts);
        return formatToolSuccess(session.content || '');
      }

      case 'vault_sync': {
        const config = await loadConfig(configOverrides);
        const result = await syncVault(config, {
          pull: args.pull ?? true,
          exportLocal: args.exportLocal ?? true,
          push: args.push ?? false,
          agents: Array.isArray(args.agents) ? args.agents : undefined,
        });
        return formatToolSuccess(JSON.stringify(result, null, 2));
      }

      default:
        return formatToolError(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }
    if (typeof msg.method !== 'string' || !msg.method) {
      return jsonRpcError(msg.id ?? null, -32600, 'Invalid Request: missing method');
    }

    if (msg.method.startsWith('notifications/')) {
      return null;
    }

    const id = msg.id ?? null;
    const params = msg.params ?? {};

    try {
      switch (msg.method) {
        case 'initialize': {
          return jsonRpcResult(id, {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: 'agent-vault',
              version: '0.1.0',
            },
          });
        }

        case 'ping':
          return jsonRpcResult(id, {});

        case 'tools/list':
          return jsonRpcResult(id, { tools: TOOLS });

        case 'tools/call': {
          const toolName = params?.name;
          if (typeof toolName !== 'string' || !toolName) {
            return jsonRpcError(id, -32602, 'Invalid params: missing tool name');
          }
          try {
            const toolResult = await executeTool(toolName, params?.arguments || {});
            return jsonRpcResult(id, toolResult);
          } catch (err) {
            return jsonRpcResult(id, formatToolError(err?.message || String(err)));
          }
        }

        case 'resources/list': {
          const vaultDir = await resolveVaultDir(configOverrides);
          const sessions = await listRecentSafely(vaultDir, 50);
          const resources = sessions.map((s) => ({
            uri: `vault://sessions/${encodeURIComponent(s.agent)}/${encodeURIComponent(s.id)}`,
            name: s.title || s.id,
            description: `[${s.agent}] ${s.machine || 'unknown'} | ${s.project || 'unknown'} | ${s.updated_at || ''} (${s.turn_count ?? 0} turns)`,
            mimeType: 'text/markdown',
          }));
          return jsonRpcResult(id, { resources });
        }

        case 'resources/read': {
          const uri = params?.uri;
          const parsedUri = parseResourceUri(uri);
          if (!parsedUri) {
            return jsonRpcError(
              id,
              -32602,
              'Invalid resource URI. Expected vault://sessions/<agent>/<id>',
            );
          }
          const vaultDir = await resolveVaultDir(configOverrides);
          if (!fs.existsSync(vaultDir)) {
            return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
          }

          const entries = (await loadIndex(vaultDir)) || [];
          const exact = entries.find(
            (e) => e.agent === parsedUri.agent && e.id === parsedUri.id,
          );
          const targetRef = exact ? exact.relPath : parsedUri.id;

          let session;
          try {
            session = await readSession(vaultDir, targetRef, { mode: 'full' });
          } catch (err) {
            return jsonRpcError(id, -32002, err?.message || `Resource not found: ${uri}`);
          }

          if (
            session?.meta?.agent &&
            parsedUri.agent &&
            session.meta.agent !== parsedUri.agent
          ) {
            return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
          }

          return jsonRpcResult(id, {
            contents: [
              {
                uri,
                mimeType: 'text/markdown',
                text: session.content || '',
              },
            ],
          });
        }

        default:
          return jsonRpcError(id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (err) {
      return jsonRpcError(id, -32603, err?.message || 'Internal error');
    }
  }

  return { handleMessage };
}

/**
 * Start the line-delimited JSON-RPC 2.0 MCP server over stdio (or custom streams).
 */
export function startMcpServer({
  configOverrides,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const { handleMessage } = createMcpHandler({ configOverrides });
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let queue = Promise.resolve();

  function emit(obj) {
    if (obj !== null && obj !== undefined) {
      output.write(`${JSON.stringify(obj)}\n`);
    }
  }

  async function processLine(rawLine) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      emit(jsonRpcError(null, -32700, 'Parse error', err?.message));
      return;
    }

    try {
      const response = await handleMessage(parsed);
      emit(response);
    } catch (err) {
      process.stderr.write(
        `[agent-vault-mcp] Unhandled error: ${err?.stack || err?.message || err}\n`,
      );
      emit(
        jsonRpcError(
          parsed && typeof parsed === 'object' ? (parsed.id ?? null) : null,
          -32603,
          err?.message || 'Internal error',
        ),
      );
    }
  }

  function enqueueLine(line) {
    queue = queue.then(() => processLine(line));
  }

  return new Promise((resolve, reject) => {
    let settled = false;

    function finish() {
      if (settled) {
        return;
      }
      settled = true;
      if (buffer) {
        const tail = buffer;
        buffer = '';
        enqueueLine(tail);
      }
      queue.then(() => resolve(), reject);
    }

    input.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      buffer += text;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        enqueueLine(line);
      }
    });

    input.on('end', () => {
      const rest = decoder.end();
      if (rest) {
        buffer += rest;
      }
      finish();
    });

    input.on('close', () => {
      finish();
    });

    input.on('error', (err) => {
      process.stderr.write(`[agent-vault-mcp] Input stream error: ${err?.message || err}\n`);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (typeof input.resume === 'function') {
      input.resume();
    }
  });
}
