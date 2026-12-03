# SessionDock (v0.2.0)

**SessionDock** 是一个本地优先（Local-first）的 AI 编程助手会话记忆库、跨电脑无冲突同步引擎、离线项目工作台（Web Viewer）与标准 MCP Server。它把你在多台电脑上使用 **Antigravity**、**DSH**、**Claude Code**、**Codex** 产生的对话记录脱敏并归一化为结构化 JSON v2 文件，通过私有 Git 仓库在多台设备间无冲突同步，并借助内置 **SQLite FTS5** 全文检索与 **MCP Server**，让你随时在任意电脑、任意 Agent 中无缝接续之前的开发会话。

> **旧版平滑兼容**：若你曾使用旧名称 `Agent Vault`，SessionDock 会自动向下兼容旧路径与旧格式：当 `~/.session-dock/config.json` 或 `~/SessionDock` 尚未创建时，会自动回退读取 `~/.agent-vault/config.json`、`~/AgentVault`、环境变量 `AGENT_VAULT_DIR` / `AGENT_VAULT_CONFIG` / `AGENT_VAULT_RELAY_KEY`，并无缝解析旧版 `<!-- av:... -->` Markdown 标记与 `agent-vault-e2ee-v1` 加密中转包。

---

## 目录

- [1. v0.2.0 系统架构与核心特性](#1-v020-系统架构与核心特性)
- [2. 支持的 Agent 与扩展指南](#2-支持的-agent-与扩展指南)
- [3. Windows 双电脑快速上手指南](#3-windows-双电脑快速上手指南)
- [4. 无感自动同步（Watch 守护进程 / 开机自启 / Claude Hook / MCP Lazy Pull）](#4-无感自动同步watch-守护进程--开机自启--claude-hook--mcp-lazy-pull)
- [5. 跨电脑 / 跨 Agent 通过 MCP 恢复会话](#5-跨电脑--跨-agent-通过-mcp-恢复会话)
- [6. 本地离线 Web 工作台 (Viewer)](#6-本地离线-web-工作台-viewer)
- [7. DSH 原生会话加密接力 (`dsh-relay`)](#7-dsh-原生会话加密接力-dsh-relay)
- [8. 敏感信息脱敏保障](#8-敏感信息脱敏保障)
- [9. 常用 CLI 命令与脚本速查](#9-常用-cli-命令与脚本速查)

---

## 1. v0.2.0 系统架构与核心特性

SessionDock v0.2.0 基于 **Node.js >= 26.0.0 LTS** 原生 TypeScript 运行时与内置能力（`node:sqlite`、`crypto.argon2Sync`、`zlib.zstdDecompressSync`、`util.parseArgs`、`URLPattern`）构建：

- **规范 JSON v2 存储**：会话主存储格式为 `sessions/<agent>/<YYYY-MM>/<id>.json`（`schemaVersion: 2`，记录 `model` 与 `git` 分支/提交上下文），向下兼容读取 v0.1 遗留 `.md` 文件并提供 `migrate-md` 一键迁移命令。
- **本地 SQLite + FTS5 检索引擎**：索引数据库位于 `.local/vault.sqlite`（WAL 模式，Git 忽略），使用 FTS5 `trigram` 分词器实现毫秒级全文与中文子串检索（`< 3` 字符查询自动回退转义 `LIKE`），支持按精确项目聚合统计（`GET /api/projects`）与增量源文件指纹缓存（`source_cache`）。
- **零索引冲突同步**：`.local/`、`index.json`、`README.md` 默认写入 `.gitignore`，多电脑并行同步不再产生索引冲突；若两台电脑修改同一条会话 JSON，异步 `GitBackend` 会保留较新的 `updatedAt` 版本并将分叉历史另存为 `<stem>.conflict.<machine>.json`。
- **标准 MCP SDK Server**：基于官方 `@modelcontextprotocol/sdk` + `zod` 构建（服务名 `session-dock`），支持 Tools、Resources 与 `resources/templates/list`。
- **现代离线 Web 工作台**：通过 `esbuild` 将 `marked` + `highlight.js`（14 种常用语言）+ `DOMPurify` 编译为 100% 离线、零外部 CDN 的单文件 `src/viewer/ui.html`，提供**按项目折叠分组左侧栏（Projects / Timeline 双模式）**、**Dark / Light 主题切换**、内联 SVG 图标，以及 DNS Rebinding (`Host`) 与 CSRF (`Origin` / `Content-Type`) 防护。

### 核心目录结构

Vault 默认位于 `~/SessionDock`（按优先级读取 `--vault` > `SESSION_DOCK_DIR` > `AGENT_VAULT_DIR` > `~/.session-dock/config.json` > 自动回退 `~/.agent-vault/config.json` / `~/AgentVault`）：

```text
SessionDock/
├── .gitignore                           # 忽略 .local/、index.json、README.md、*.tmp、*.lock
├── .local/                              # 本机私有状态（不提交到 Git）
│   ├── vault.sqlite                     # SQLite + FTS5 检索索引、source_cache 与 kv_meta
│   └── sync.lock                        # 进程/文件级同步互斥锁
├── sessions/
│   ├── antigravity/
│   │   └── 2026-12/<id>.json            # Canonical JSON v2 会话归档
│   ├── dsh/
│   │   └── 2026-12/<id>.json
│   ├── claude/
│   │   └── 2026-12/<id>.json
│   └── codex/
│       └── 2026-12/<id>.json
└── relay/
    └── dsh/                             # 可选：DSH 原生会话接力包（Argon2id + AES-256-GCM 加密）
        └── <session-id>.enc.json
```

---

## 2. 支持的 Agent 与扩展指南

### 已内置支持的 Agent

| Agent | 默认扫描路径 | 数据格式与处理说明 |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/antigravity/brain`<br>`~/.gemini/antigravity-ide/brain` | 解析 `<uuid>/.system_generated/logs/transcript.jsonl`，提取用户输入、模型回复、工具调用名称与顶层 `*.md` Artifacts，并从工具调用路径推断所属 Git 项目目录。 |
| **DSH** | `~/.dsh` | 解析 `sessions/<workspace-slug>/<session-id>/session.v4.jsonl.zstd`（优先）或 `session.jsonl.zstd`。内置 RFC 8878 **多帧 Zstd 流解压器**（支持跳过 skippable frame 与抢救尾部截断帧），并从 `session_projcache` 读取回退标题。 |
| **Claude Code** | `~/.claude/projects` | 递归扫描 `*.jsonl`，提取 `user` / `assistant` 文本、模型名、Git 分支与 `tool_use` 工具名，跳过纯 `tool_result`、`isMeta` 与内部 `thinking` 块。 |
| **Codex** | `~/.codex/sessions` | 递归扫描 `*.jsonl`，解析 `session_meta` 与 `response_item`（剥离 `<AGENTS.md>` 与 `<collaboration_mode>` 系统包裹，无 `response_item` 时回退 `event_msg`）。 |

### 如何扩展新的 Agent Adapter

1. 在 `src/adapters/` 下新建 TypeScript 适配器文件，实现 `src/types.ts` 中的 `AgentAdapter` 接口（可利用 `ctx.sourceCache` 跳过未变源文件）。
2. 在 `src/adapters/registry.ts` 中注册到内置适配器表（或运行期调用 `registerAdapter(adapter)`）。
3. 在 `~/.session-dock/config.json` 的 `agents` 字段中启用对应配置即可被 `export` / `sync` / `watch` 自动采集。

---

## 3. Windows 双电脑快速上手指南

> **前提条件**：两台 Windows 电脑均已安装 **Node.js >= 26.0.0 LTS**、**Git**（已配置 `git config user.name` / `git config user.email` 及凭据），并准备好一个**私有 Git 仓库**（强烈建议仅使用 Private Repo）。

### 第 0 步：安装依赖并构建离线 Viewer（仅首次克隆后执行）

```powershell
npm install
npm run build:viewer
```

### 第 1 步：初始化 Vault 并关联私有 Git 仓库 (`init`)

在 **PC-A** 上进入本项目目录执行：

```powershell
# 初始化本地 Vault 并关联私有远程仓库
node .\bin\session-dock.ts init --remote https://github.com/<你的用户名>/<私有仓库>.git

# 可选：自定义 Vault 目录或机器名
node .\bin\session-dock.ts init --vault D:\SessionDock --machine Work-PC --remote <你的私有仓库URL>
```

在 **PC-B** 上先克隆私有仓库（或直接执行 `init --remote <同上URL>` 后再 `sync`）：

```powershell
git clone https://github.com/<你的用户名>/<私有仓库>.git "$HOME\SessionDock"
node .\bin\session-dock.ts init
```

> 若从旧版 v0.1 升级，可在任一电脑执行一次迁移将旧 `.md` 会话转为 `.json`：
> ```powershell
> node .\bin\session-dock.ts migrate-md                 # 保留旧 .md 仅生成 .json
> node .\bin\session-dock.ts migrate-md --remove-legacy # 转换后移除旧 .md
> ```

### 第 2 步：一键安装全局 MCP 配置 (`setup-mcp --apply`)

```powershell
# 先预览 Antigravity / Claude Code / Codex / Claude Stop Hook / DSH 配置片段（不写入）
node .\bin\session-dock.ts setup-mcp

# 写入 Antigravity 全局 MCP 配置（原文件非空会自动生成 .bak.<timestamp> 备份并原子写入）
node .\bin\session-dock.ts setup-mcp --apply
```

- 默认将 `command` 固化为当前 `node.exe` 绝对路径（避免 GUI 客户端找不到 NVM/fnm 中的 Node 26），如需使用 PATH 中的 `node` 可加 `--use-path-node`。
- 默认**不在 `args` 中硬编码 `--vault`**，使 MCP 服务动态遵循 `~/.session-dock/config.json` 与 `SESSION_DOCK_DIR`（及旧版 `AGENT_VAULT_DIR`）；仅当显式传入 `--vault <dir>` 时才会写入参数。
- MCP 服务器键名为 `session-dock`，Antigravity 主配置路径为 `~/.gemini/config/mcp_config.json`（旧版路径可通过 `--target ~/.gemini/antigravity/mcp_config.json` 指定）。

### 第 3 步：首次双向同步 (`sync --push`)

```powershell
# 使用 CLI 直接同步
node .\bin\session-dock.ts sync --push

# 或使用 PowerShell 便捷脚本
.\scripts\sync.ps1
.\scripts\sync.ps1 -NoPush -Full
.\scripts\sync.ps1 -Init -RemoteUrl "https://github.com/<user>/<private-repo>.git" -Machine "Work-PC"
```

---

## 4. 无感自动同步（Watch 守护进程 / 开机自启 / Claude Hook / MCP Lazy Pull）

1. **后台文件监听守护进程 (`watch`)**：
   ```powershell
   # 前台运行文件监听，默认防抖 60 秒并自动 push
   node .\bin\session-dock.ts watch

   # 自定义防抖时间（秒）、UTF-8 自动轮转日志文件或仅本地同步不推送
   node .\bin\session-dock.ts watch --debounce 90 --log-file "$HOME\.session-dock\watch.log" --no-push
   ```
2. **Windows 登录自动启动 + 15 分钟保活 (`scripts/install-autostart.ps1`)**：
   ```powershell
   # 注册当前用户的 Windows 计划任务 SessionDockWatch（AtLogOn + 每 15 分钟保活双触发器，
   # 通过 --log-file 原生写入 UTF-8 自动轮转日志至 ~\.session-dock\watch.log，并默认立即启动）
   .\scripts\install-autostart.ps1 -Install

   # 仅注册不立即启动 / 查看任务状态 / 卸载自启任务
   .\scripts\install-autostart.ps1 -Install -NoStart
   .\scripts\install-autostart.ps1 -Status
   .\scripts\install-autostart.ps1 -Uninstall
   ```
3. **Claude Code `Stop` Hook**：运行 `node .\bin\session-dock.ts setup-mcp` 即可复制 `claudeHook` 配置片段到 `~/.claude/settings.json`，每次 Claude Code 回合结束立即触发增量导出。
4. **MCP 自动懒拉取（Lazy Pull TTL）**：调用 `vault_list_sessions` 或 `vault_search_sessions` 时，若距离上次拉取超过 `mcp.lazyPullTtlSeconds`（默认 180 秒）且已配置 Git 远程，会自动静默拉取最新记录（离线时降级为本地结果并附带 `lazyPull.warning`）。

---

## 5. 跨电脑 / 跨 Agent 通过 MCP 恢复会话

配置好 `session-dock` MCP Server 后，任意 MCP 客户端均可调用以下稳定工具与资源（保持 `vault_*` 工具名与 `vault://` URI 协议稳定，确保已有 Prompt 与工作流零破坏）：

### 提供的 MCP Tools

| 工具名 | 参数 | 用途 |
| --- | --- | --- |
| `vault_list_sessions` | `agent`, `machine`, `project`, `since`, `limit`, `offset` | 先按 TTL 执行静默懒拉取，再按条件分页列出 Vault 会话摘要 |
| `vault_search_sessions` | `query` (必填), `agent`, `machine`, `project`, `since`, `limit`, `offset` | 先按 TTL 执行静默懒拉取，再通过 SQLite FTS5 检索标题、项目与对话正文 |
| `vault_get_session` | `id` (必填), `agent`, `mode` (`resume_pack` \| `compact` \| `full` \| `json`), `maxChars` | 获取指定会话（支持 ID 前缀与 `agent` 消歧）；默认 `resume_pack` 输出高密度上下文恢复包 |
| `vault_sync` | `pull`, `exportLocal`, `push`, `fullRescan`, `agents` | 在对话中主动触发一次同步（支持全量重扫 `fullRescan`） |

### 提供的 MCP Resources & Templates

- `resources/templates/list`：暴露资源模板 `vault://sessions/{agent}/{id}`（`mimeType: text/markdown`）。
- `resources/list`：列出最近会话资源 URI（对含特殊字符的段进行安全 URI 编码）。
- `resources/read`：解码 `{agent}` 与 `{id}` 并精确读取对应会话的完整 Markdown 内容。

---

## 6. 本地离线 Web 工作台 (Viewer)

启动本地 Web 界面（默认仅监听 `127.0.0.1:4789`，支持 `--port 0` 随机端口与 `SIGINT`/`SIGTERM` 优雅关闭）：

```powershell
node .\bin\session-dock.ts serve
# 或自定义端口
node .\bin\session-dock.ts serve --port 4789 --host 127.0.0.1
```

主要特性：
- **按项目折叠分组左侧栏（Projects / Timeline 双模式）**：
  - 默认 **Projects** 模式通过 `GET /api/projects` 按精确项目聚合展示手风琴分组卡片（项目名、会话数徽章、完整路径提示、Git 分支、活跃 Agent 圆点、相对更新时间），点击展开后按 `GET /api/sessions?projectExact=...` 懒加载树形会话列表并支持每项目分页、一键 `Expand all / Collapse all`、搜索自动展开命中项目以及 `/` 与 `Esc` 快捷键；
  - 可随时切换至 **Timeline** 模式按时间倒序浏览全库会话。
- **Dark / Light 现代工作台主题**：默认深色曜石主题，顶部一键切换亮色主题并持久化至 `localStorage`，两套主题均内置离线 `highlight.js` 代码高亮配色与内联 SVG 图标（零外部 CDN）。
- **舒适阅读窗格**：居中 `920px` 阅读容器、粘性头部（项目面包屑 + Git `branch @ commit` 徽章 + `Copy Resume Pack`）、可折叠工具徽章、支持一键 Copy 与 Markdown/Raw 预览切换的 Artifacts 面板，以及带语言标签和 Copy 按钮的 GFM 代码块。
- **本地安全加固**：强制校验 `Host` 白名单防御 DNS Rebinding（`403`），并在 `POST /api/sync` 校验 `Origin` / `Sec-Fetch-Site`（`403`）与 `Content-Type: application/json`（`415`）防御跨站请求伪造。

---

## 7. DSH 原生会话加密接力 (`dsh-relay`)

```powershell
# 1. 在 PC-A 设置接力口令（优先读取 SESSION_DOCK_RELAY_KEY，亦兼容旧环境变量 AGENT_VAULT_RELAY_KEY 或 --passphrase）
$env:SESSION_DOCK_RELAY_KEY = "your-strong-passphrase"

# 2. 列出并加密打包指定 DSH 会话（Argon2id + AES-256-GCM -> Vault/relay/dsh/<id>.enc.json）
node .\bin\session-dock.ts dsh-relay list
node .\bin\session-dock.ts dsh-relay pack <session-id>
node .\bin\session-dock.ts sync --push

# 3. 在 PC-B 完全关闭 DSH 后拉取并解密解包恢复到 ~/.dsh
$env:SESSION_DOCK_RELAY_KEY = "your-strong-passphrase"
node .\bin\session-dock.ts sync --no-push
node .\bin\session-dock.ts dsh-relay unpack <session-id>

# 4. 接力完成后清理中转包
node .\bin\session-dock.ts dsh-relay clean <session-id>
node .\bin\session-dock.ts dsh-relay clean --all
```

> 安全规范：`unpack` 前必须完全关闭目标电脑上的 DSH 进程；DSH Adapter 与 `dsh-relay` 严格隔离 `.credentials.yaml`、`.anonymous-user-id`、`profiles/`、`dsh-runtimes/`。

---

## 8. 敏感信息脱敏保障

在将任何会话写入 Vault 前，脱敏引擎（`src/utils/redact.ts`，默认 `redactSecrets: true`）会自动扫描并替换高危凭据（OpenAI/Anthropic/Stripe/GitLab/npm/PyPI/HuggingFace/GitHub/Google/Slack/AWS Key、URL 凭据、Bearer/Basic Auth、JWT、私钥块、环境变量密文）为 `[REDACTED]`，同时避免误伤 TypeScript 类型注解（如 `token: MyType`）与本地路径（如 `pwd: /path`）。仍建议始终将同步仓库设为**私有 Git 仓库**。

---

## 9. 常用 CLI 命令与脚本速查

```powershell
# 查看帮助
node .\bin\session-dock.ts --help

# 初始化 Vault 与远程 Git
node .\bin\session-dock.ts init [--vault <dir>] [--remote <url>] [--machine <name>]

# 仅导出本地会话（默认增量扫描，--full 强制全量重扫）
node .\bin\session-dock.ts export [--agents antigravity,dsh,claude,codex] [--since <iso>] [--limit <n>] [--full] [--no-redact]

# 完整双向同步（拉取 -> 导出 -> SQLite 索引 -> 提交 -> 可选推送）
node .\bin\session-dock.ts sync [--no-pull] [--no-export] [--push] [--full] [--agents <a,b>] [--message <msg>]

# 后台文件监听自动同步（支持 UTF-8 自动轮转日志文件）
node .\bin\session-dock.ts watch [--debounce <sec>] [--log-file <path>] [--no-push] [--agents <a,b>]

# 清理无用户输入轮次的内部子 Agent / Swarm UUID 噪音会话
node .\bin\session-dock.ts prune [--agent antigravity|all] [--dry-run] [--json]

# 清洗存量 DSH 会话中的思考过程、中间旁白与系统注入消息
node .\bin\session-dock.ts clean-dsh [--dry-run] [--json]

# 列出与全文检索会话
node .\bin\session-dock.ts list [--agent dsh] [--machine PC-A] [--project <text>] [--since <iso>] [--limit 30] [--offset 0]
node .\bin\session-dock.ts search "关键词" [--agent claude] [--since <iso>] [--limit 20] [--offset 0]

# 查看单条会话（支持 agent 消歧与 4 种模式）
node .\bin\session-dock.ts show <id-or-prefix> [--agent antigravity] [--mode resume_pack|compact|full|json] [--max-chars 24000]

# 迁移旧版 Markdown 会话到 JSON v2
node .\bin\session-dock.ts migrate-md [--remove-legacy]

# 启动本地离线 Web 工作台
node .\bin\session-dock.ts serve [--port 4789] [--host 127.0.0.1]

# 预览 / 写入 MCP 客户端配置（含 Claude Code Stop Hook）
node .\bin\session-dock.ts setup-mcp [--apply] [--target <path>] [--use-path-node]

# 直接启动 stdio MCP Server
node .\bin\session-dock-mcp.ts [--vault <dir>] [--config <path>]

# DSH 原生会话加密接力
node .\bin\session-dock.ts dsh-relay list [--dsh-dir <dir>]
node .\bin\session-dock.ts dsh-relay pack <session-id> [--passphrase <key>] [--dsh-dir <dir>]
node .\bin\session-dock.ts dsh-relay unpack <session-id> [--passphrase <key>] [--workspace <slug>] [--force]
node .\bin\session-dock.ts dsh-relay clean [<session-id>] [--all]

# 开发构建与测试
npm run build:viewer    # 重新打包 src/viewer/ui.html
npm run typecheck       # 同时校验 Node 端与 Viewer 前端 TypeScript 类型
npm test                # 运行全部测试套件
```
