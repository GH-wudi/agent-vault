/**
 * SessionDock MCP Server（基于官方 `@modelcontextprotocol/sdk` + `zod`）
 *
 * 对外提供 4 个稳定 MCP 工具与 1 个动态会话资源模板，供 Antigravity、Claude Code、Codex、DSH
 * 等 MCP 客户端跨电脑、跨 Agent 检索与恢复会话上下文：
 * - 服务名称：`session-dock`（版本号从 `package.json` 动态读取）
 * - Tools（保持 `vault_*` 工具名兼容已有工作流）：
 *   1. `vault_list_sessions`（按 TTL 执行静默 `maybeLazyPull`，支持多维筛选与分页）
 *   2. `vault_search_sessions`（按 TTL 执行静默 `maybeLazyPull`，基于 SQLite FTS5 全文检索）
 *   3. `vault_get_session`（支持 `agent` 消歧与 `resume_pack` / `compact` / `full` / `json` 四种模式）
 *   4. `vault_sync`（触发带文件锁的拉取/导出/索引/提交/可选推送，支持 `fullRescan`）
 * - Resources：
 *   - 注册 `ResourceTemplate('vault://sessions/{agent}/{id}', { list })`，同时完整支持
 *     `resources/list`、`resources/templates/list` 与 `resources/read`（`mimeType: text/markdown`）。
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { loadConfig, resolveVaultDir } from '../config.ts';
import type { ConfigOverrides, ReadSessionMode } from '../types.ts';
import {
  listSessions,
  listSessionsPaged,
  readSession,
  searchSessionsPaged,
} from '../vault/store.ts';
import { maybeLazyPull, syncVault, type LazyPullResult } from '../vault/sync.ts';

const PACKAGE_JSON_PATH = fileURLToPath(new URL('../../package.json', import.meta.url));

/** 创建或启动 MCP Server 的配置覆写项 */
export interface CreateVaultMcpServerOptions {
  configOverrides?: ConfigOverrides;
}

/** `startMcpServer()` 参数：允许测试或宿主注入自定义 Transport（如 `InMemoryTransport`） */
export interface StartMcpServerOptions extends CreateVaultMcpServerOptions {
  transport?: Transport;
}

/** `startMcpServer()` 返回的已连接实例句柄 */
export interface StartedMcpServer {
  server: McpServer;
  transport: Transport;
}

/** 从项目根目录 `package.json` 动态读取版本号，避免硬编码漂移 */
function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(PACKAGE_JSON_PATH, 'utf8');
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // 读取失败时回退至默认语义版本
  }
  return '0.2.0';
}

function formatToolSuccess(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    isError: false,
  };
}

function formatToolError(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true,
  };
}

function attachLazyPullInfo(lazyPull: LazyPullResult): { lazyPull?: LazyPullResult } {
  if (lazyPull.pulled || lazyPull.warning) {
    return { lazyPull };
  }
  return {};
}

function extractTemplateVariable(
  variables: Record<string, string | string[]>,
  key: string,
): string | null {
  const raw = variables[key];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * 创建并注册好全部 Tools 与 ResourceTemplate 的 SessionDock `McpServer` 实例。
 */
export function createVaultMcpServer(options: CreateVaultMcpServerOptions = {}): McpServer {
  const { configOverrides } = options;

  const server = new McpServer(
    {
      name: 'session-dock',
      version: readPackageVersion(),
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // 1. 工具：vault_list_sessions
  server.registerTool(
    'vault_list_sessions',
    {
      title: 'List SessionDock Sessions',
      description:
        'List synced AI agent sessions in the local SessionDock vault (supports filtering by agent, machine, project, since, limit, and offset; silently lazy-pulls from Git when TTL expires).',
      inputSchema: {
        agent: z
          .string()
          .optional()
          .describe('Filter by agent name (e.g. antigravity, dsh, claude, codex)'),
        machine: z.string().optional().describe('Filter by machine hostname'),
        project: z.string().optional().describe('Filter by project path or name substring'),
        since: z
          .string()
          .optional()
          .describe('Only return sessions updated at or after this ISO 8601 timestamp'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Maximum number of sessions to return (default: 30)'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Pagination offset (default: 0)'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const config = loadConfig(configOverrides);
        const lazyPull = await maybeLazyPull(config);
        const limit = args.limit ?? 30;
        const offset = args.offset ?? 0;

        if (!fs.existsSync(config.vaultDir)) {
          return formatToolSuccess(
            JSON.stringify(
              {
                vaultDir: config.vaultDir,
                total: 0,
                offset,
                limit,
                sessions: [],
                facets: { agents: [], machines: [], projects: [] },
                ...attachLazyPullInfo(lazyPull),
              },
              null,
              2,
            ),
          );
        }

        const paged = listSessionsPaged(config.vaultDir, {
          agent: args.agent?.trim() || undefined,
          machine: args.machine?.trim() || undefined,
          project: args.project?.trim() || undefined,
          since: args.since?.trim() || undefined,
          limit,
          offset,
        });

        return formatToolSuccess(
          JSON.stringify(
            {
              vaultDir: config.vaultDir,
              total: paged.total,
              offset,
              limit,
              sessions: paged.sessions,
              facets: paged.facets,
              ...attachLazyPullInfo(lazyPull),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return formatToolError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 2. 工具：vault_search_sessions
  server.registerTool(
    'vault_search_sessions',
    {
      title: 'Search SessionDock Sessions',
      description:
        'Full-text search across synced AI agent sessions in SessionDock (titles, projects, transcripts, artifacts) using SQLite FTS5; silently lazy-pulls from Git when TTL expires.',
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(1, 'Parameter "query" must be a non-empty string.')
          .describe('Search keywords'),
        agent: z.string().optional().describe('Filter by agent name'),
        machine: z.string().optional().describe('Filter by machine hostname'),
        project: z.string().optional().describe('Filter by project path or name substring'),
        since: z
          .string()
          .optional()
          .describe('Only return sessions updated at or after this ISO 8601 timestamp'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum number of matching sessions to return (default: 20)'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Pagination offset (default: 0)'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const config = loadConfig(configOverrides);
        const lazyPull = await maybeLazyPull(config);
        const limit = args.limit ?? 20;
        const offset = args.offset ?? 0;

        if (!fs.existsSync(config.vaultDir)) {
          return formatToolSuccess(
            JSON.stringify(
              {
                vaultDir: config.vaultDir,
                query: args.query,
                total: 0,
                offset,
                limit,
                results: [],
                facets: { agents: [], machines: [], projects: [] },
                ...attachLazyPullInfo(lazyPull),
              },
              null,
              2,
            ),
          );
        }

        const paged = searchSessionsPaged(config.vaultDir, {
          query: args.query,
          agent: args.agent?.trim() || undefined,
          machine: args.machine?.trim() || undefined,
          project: args.project?.trim() || undefined,
          since: args.since?.trim() || undefined,
          limit,
          offset,
        });

        return formatToolSuccess(
          JSON.stringify(
            {
              vaultDir: config.vaultDir,
              query: args.query,
              total: paged.total,
              offset,
              limit,
              results: paged.results,
              facets: paged.facets,
              ...attachLazyPullInfo(lazyPull),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return formatToolError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 3. 工具：vault_get_session
  server.registerTool(
    'vault_get_session',
    {
      title: 'Get SessionDock Session',
      description:
        'Retrieve a SessionDock session by ID or unique ID prefix (pass agent to disambiguate duplicate IDs across agents). Defaults to resume_pack mode for compact cross-machine or cross-agent handoff.',
      inputSchema: {
        id: z
          .string()
          .trim()
          .min(1, 'Parameter "id" must be a non-empty string.')
          .describe('Session ID or unique prefix'),
        agent: z
          .string()
          .optional()
          .describe('Optional agent name to disambiguate identical session IDs across agents'),
        mode: z
          .enum(['resume_pack', 'compact', 'full', 'json'])
          .optional()
          .describe('Output mode: resume_pack (default), compact, full, or json'),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(200_000)
          .optional()
          .describe('Maximum characters for resume_pack or compact output (default: 24000)'),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const vaultDir = resolveVaultDir(configOverrides);
        const mode: ReadSessionMode = args.mode ?? 'resume_pack';
        const session = readSession(vaultDir, args.id, {
          agent: args.agent?.trim() || undefined,
          mode,
          ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
        });
        return formatToolSuccess(session.content || '');
      } catch (err) {
        return formatToolError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 4. 工具：vault_sync
  server.registerTool(
    'vault_sync',
    {
      title: 'Sync SessionDock Vault',
      description:
        'Synchronize SessionDock vault: optionally pull from Git remote, export local agent sessions (incremental by default or fullRescan), update SQLite FTS5 index, commit, and optionally push.',
      inputSchema: {
        pull: z
          .boolean()
          .optional()
          .describe('Pull from remote before exporting (default: true)'),
        exportLocal: z
          .boolean()
          .optional()
          .describe('Export local agent sessions into the vault (default: true)'),
        push: z
          .boolean()
          .optional()
          .describe('Push committed changes to remote (default: false)'),
        fullRescan: z
          .boolean()
          .optional()
          .describe('Ignore incremental mtime/size source cache and re-parse all local files (default: false)'),
        agents: z
          .array(z.string().trim().min(1))
          .optional()
          .describe('Optional list of agent names to export'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const config = loadConfig(configOverrides);
        const result = await syncVault(config, {
          pull: args.pull ?? true,
          exportLocal: args.exportLocal ?? true,
          push: args.push ?? false,
          fullRescan: args.fullRescan ?? false,
          agents: args.agents,
        });
        return formatToolSuccess(JSON.stringify(result, null, 2));
      } catch (err) {
        return formatToolError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 5. 动态资源模板：vault://sessions/{agent}/{id}（保持 URI 协议稳定）
  const sessionTemplate = new ResourceTemplate('vault://sessions/{agent}/{id}', {
    list: async () => {
      const vaultDir = resolveVaultDir(configOverrides);
      if (!fs.existsSync(vaultDir)) {
        return { resources: [] };
      }
      const sessions = listSessions(vaultDir, { limit: 50 });
      return {
        resources: sessions.map((s) => ({
          uri: `vault://sessions/${encodeURIComponent(s.agent)}/${encodeURIComponent(s.id)}`,
          name: s.title || s.id,
          description: `[${s.agent}] ${s.machine || 'unknown'} | ${s.project || 'unknown'} | ${s.updated_at || ''} (${s.turn_count ?? 0} turns)`,
          mimeType: 'text/markdown',
        })),
      };
    },
  });

  server.registerResource(
    'vault-sessions',
    sessionTemplate,
    {
      title: 'SessionDock Session',
      description: 'Synced AI agent conversation transcript stored in SessionDock (Markdown format).',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const rawAgent = extractTemplateVariable(variables, 'agent');
      const rawId = extractTemplateVariable(variables, 'id');
      if (!rawAgent || !rawId) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid resource URI. Expected vault://sessions/<agent>/<id>, got "${uri.href}"`,
        );
      }

      // SDK 的 UriTemplate.match 不会自动 decodeURIComponent，需在此显式解码 URI 段
      let agent: string;
      let id: string;
      try {
        agent = decodeURIComponent(rawAgent);
        id = decodeURIComponent(rawId);
      } catch {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Invalid percent-encoding in resource URI: "${uri.href}"`,
        );
      }

      const vaultDir = resolveVaultDir(configOverrides);
      if (!fs.existsSync(vaultDir)) {
        throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri.href}`);
      }

      let result;
      try {
        result = readSession(vaultDir, id, { agent, mode: 'full' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : `Resource not found: ${uri.href}`;
        throw new McpError(ErrorCode.InvalidParams, msg);
      }

      if (result.session.agent !== agent || result.session.id !== id) {
        throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri.href}`);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: result.content || '',
          },
        ],
      };
    },
  );

  return server;
}

/**
 * 创建并启动 SessionDock MCP Server（默认绑定 `StdioServerTransport`，测试可注入 `InMemoryTransport`）。
 */
export async function startMcpServer(
  options: StartMcpServerOptions = {},
): Promise<StartedMcpServer> {
  const server = createVaultMcpServer({ configOverrides: options.configOverrides });
  const transport = options.transport ?? new StdioServerTransport();
  await server.connect(transport);
  return { server, transport };
}
