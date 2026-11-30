# Agent Vault

**Agent Vault** 是一个零外部依赖的本地优先（Local-first）AI 编程助手会话归档与跨设备同步工具。它把你在多台电脑上使用 **Antigravity**、**DSH**、**Claude Code**、**Codex** 产生的对话记录统一导出为脱敏后的 Markdown 文件，通过私有 Git 仓库在双电脑之间无冲突同步，并提供 **MCP Server** 与本地 **Web Viewer**，让你随时在任意电脑、任意 Agent 中搜索并无缝接续之前的开发会话。

---

## 目录

- [1. 系统架构](#1-系统架构)
- [2. 支持的 Agent 与扩展指南](#2-支持的-agent-与扩展指南)
- [3. Windows 双电脑 3 步配置指南](#3-windows-双电脑-3-步配置指南)
- [4. 跨电脑 / 跨 Agent 通过 MCP 恢复会话](#4-跨电脑--跨-agent-通过-mcp-恢复会话)
- [5. 本地 Web 可视化浏览器 (Viewer)](#5-本地-web-可视化浏览器-viewer)
- [6. DSH 原生会话接力 (`dsh-relay`) 工作流与安全规范](#6-dsh-原生会话接力-dsh-relay-工作流与安全规范)
- [7. 敏感信息脱敏保障](#7-敏感信息脱敏保障)
- [8. 常用 CLI 命令速查](#8-常用-cli-命令速查)

---

## 1. 系统架构

Agent Vault 基于 **Node.js >= 22 (ESM)** 构建，**零第三方运行时依赖**（直接利用 Node 22 内置 `zlib.zstdDecompressSync` 与原生 `http`/`crypto`/`test` 模块）。

### 核心目录结构

Vault 默认位于 `~/AgentVault`（可通过配置文件 `~/.agent-vault/config.json` 或环境变量 `AGENT_VAULT_DIR` 自定义）：

```text
AgentVault/
├── .gitignore
├── index.json                           # 全局会话元数据索引（本地/拉取后可随时重建）
├── README.md                            # 自动生成的 Vault 会话目录索引（含可点击相对链接）
├── sessions/
│   ├── antigravity/
│   │   └── 2026-11-29_<id>.md           # YAML Frontmatter + Artifacts + 对话轮次
│   ├── dsh/
│   │   └── 2026-11-29_<id>.md
│   ├── claude/
│   │   └── 2026-11-29_<id>.md
│   └── codex/
│       └── 2026-11-29_<id>.md
└── dsh-relay/                           # 可选：DSH 原生会话接力包（不含任何凭据）
    └── <session-id>/
```

### 为什么双电脑同步不容易产生 Git 冲突？

1. **按 Agent + 日期 + 会话 ID 分文件存储**：每条会话独立保存为 `sessions/<agent>/<YYYY-MM-DD>_<id>.md`，A 电脑与 B 电脑新产生的会话天然落在不同文件中。
2. **单调不回退写入**：按 Frontmatter 中的 `id` 定位已有文件，仅当新导出的 `updatedAt` 更新且内容哈希变化时才覆写。
3. **索引自动重建解决冲突**：`git pull --rebase` 如遇 `index.json` 或 `README.md` 合并冲突，同步引擎会自动通过 `rebuildIndex()` 重新扫描 `sessions/*/*.md` 生成最新索引并继续 rebase。

---

## 2. 支持的 Agent 与扩展指南

### 已内置支持的 Agent

| Agent | 默认扫描路径 | 数据格式与处理说明 |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/antigravity/brain`<br>`~/.gemini/antigravity-ide/brain` | 解析 `<uuid>/.system_generated/logs/transcript.jsonl`，提取用户输入、模型回复、工具调用名称，以及顶层 `*.md` Artifacts（自动跳过 `.system_generated`、`.user_uploaded`、`scratch`）。 |
| **DSH** | `~/.dsh` | 解析 `sessions/<workspace-slug>/<session-id>/session.v4.jsonl.zstd`（优先）或 `session.jsonl.zstd`。内置**多帧 Zstd 流解压器**，可完整还原多帧拼接的会话历史，并从 `session_projcache` 读取回退标题。 |
| **Claude Code** | `~/.claude/projects` | 递归扫描 `*.jsonl`，提取 `user` / `assistant` 消息文本与 `tool_use` 工具名，跳过纯 `tool_result` 与内部 `thinking` 块。 |
| **Codex** | `~/.codex/sessions` | 递归扫描 `*.jsonl`，解析 `session_meta` 与 `response_item`（自动跳过 `system`/`developer` 提示，无 `response_item` 时回退 `event_msg`）。 |

### 如何扩展新的 Agent Adapter

1. 在 `src/adapters/` 下新建适配器文件（例如 `myagent.mjs`），导出适配器对象（包含 `name` 与 `collectSessions(agentConfig, { machine, warnings })` 方法，返回标准 Session 对象列表）：
   ```js
   {
     id,          // 唯一会话 ID
     agent,       // 适配器名称
     title,       // 会话标题
     machine,     // 来源主机名
     project,     // 项目路径
     createdAt,   // ISO 8601 时间
     updatedAt,   // ISO 8601 时间
     turns: [
       { role: 'user' | 'assistant', timestamp, text, tools: [] }
     ],
     artifacts: [
       { name, content }
     ]
   }
   ```
2. 在 `src/adapters/registry.mjs` 中引入并注册到 `ADAPTERS`（或运行期调用 `registerAdapter(adapter)`）。
3. 在 `~/.agent-vault/config.json` 的 `agents` 字段中配置对应的 `enabled` 与 `paths` 即可被 `export` / `sync` 自动识别。

---

## 3. Windows 双电脑 3 步配置指南

> **前提条件**：两台 Windows 电脑均已安装 **Node.js >= 22.0.0**、**Git**（且已配置 `git config user.name` / `git config user.email`），并准备好一个**私有 Git 仓库**（GitHub / GitLab / Gitea Private Repo，强烈建议仅使用私有仓库）。

### 第 1 步：初始化 Vault 并关联私有 Git 仓库 (`init`)

在 **PC-A** 上打开 PowerShell，进入本项目目录执行：

```powershell
# 1. 初始化本地 Vault 并关联私有远程仓库
node .\bin\agent-vault.mjs init --remote https://github.com/<你的用户名>/<私有仓库>.git

# 可选：自定义 Vault 目录或机器名
node .\bin\agent-vault.mjs init --vault D:\AgentVault --machine Work-PC --remote <你的私有仓库URL>
```

在 **PC-B** 上如果远程已有数据，可以直接先克隆私有仓库到 `~/AgentVault` 再运行 `init`（或直接执行 `init --remote <同上URL>` 后再 `sync`）：

```powershell
git clone https://github.com/<你的用户名>/<私有仓库>.git "$HOME\AgentVault"
node .\bin\agent-vault.mjs init
```

### 第 2 步：一键安装全局 MCP 配置 (`setup-mcp --apply`)

在两台电脑上分别执行：

```powershell
# 先预览各工具的配置片段（不写入磁盘）
node .\bin\agent-vault.mjs setup-mcp

# 写入 Antigravity 全局 MCP 配置（写入前如原文件非空会自动生成 .bak.<timestamp> 备份）
node .\bin\agent-vault.mjs setup-mcp --apply
```

- **Antigravity 主配置路径**：`~/.gemini/config/mcp_config.json`（`setup-mcp --apply` 默认写入此路径）
- **Antigravity 旧版兼容路径**：`~/.gemini/antigravity/mcp_config.json`（如你的环境仍使用旧路径，可传 `--target ~/.gemini/antigravity/mcp_config.json`）
- **Claude Code / Codex**：`setup-mcp` 输出中已附带带绝对路径的 `claude mcp add ...` 命令与 `~/.codex/config.toml` 配置片段，直接复制执行即可。

### 第 3 步：导出本地会话并推送同步 (`sync --push`)

在 **PC-A** 上导出本地记录并推送到私有仓库：

```powershell
node .\bin\agent-vault.mjs sync --push
```

切换到 **PC-B** 后执行同样命令拉取 PC-A 的记录并合并上传 PC-B 的记录：

```powershell
node .\bin\agent-vault.mjs sync --push
```

你也可以使用提供的 PowerShell 便捷脚本 `scripts/sync.ps1`：

```powershell
# 拉取 -> 导出本地 -> 重建索引 -> 提交 -> 推送
.\scripts\sync.ps1

# 仅本地同步不推送远程
.\scripts\sync.ps1 -NoPush

# 首次初始化并关联远程
.\scripts\sync.ps1 -Init -RemoteUrl "https://github.com/<user>/<private-repo>.git"
```

---

## 4. 跨电脑 / 跨 Agent 通过 MCP 恢复会话

配置好 MCP Server (`agent-vault`) 后，你在任意一台电脑打开 **Antigravity**、**Claude Code** 或 **Codex**，AI 助手即可直接调用以下 MCP 工具与资源：

### 提供的 MCP 工具

| 工具名 | 参数 | 用途 |
| --- | --- | --- |
| `vault_list_sessions` | `agent`, `machine`, `project`, `limit` | 列出最近同步的会话摘要（可按 Agent、电脑名、项目过滤） |
| `vault_search_sessions` | `query` (必填), `agent`, `machine`, `project`, `limit` | 按关键词全文检索会话标题、项目与对话内容 |
| `vault_get_session` | `id` (必填), `mode` (`resume_pack` \| `compact` \| `full`), `maxChars` | 获取指定会话（支持 ID 前缀）。默认 `resume_pack` 会生成浓缩的上下文恢复包（目标、关键产物、省略的中间过程摘要与最近完整对话） |
| `vault_sync` | `pull`, `exportLocal`, `push`, `agents` | 在对话中直接触发一次拉取/导出/同步 |

### 提供的 MCP Resources

- `resources/list`：返回最近会话列表，URI 格式为 `vault://sessions/<agent>/<id>`，MIME 类型为 `text/markdown`。
- `resources/read`：直接读取指定会话的完整 Markdown 归档内容。

### 实战恢复示例

在 **PC-B** 上新开一个会话时，只需对 Agent 说：

> “请调用 `vault_search_sessions` 搜索我在 `PC-A` 上关于 `auth refactor` 的最近会话，并用 `vault_get_session`（`resume_pack` 模式）读取上下文，然后继续未完成的修改。”

或者将 PC-A 上某个 **Claude Code** / **DSH** 会话的 `Resume Pack` 交给 **Antigravity** 继续推进，实现真正的**跨电脑 + 跨 Agent** 接力。

---

## 5. 本地 Web 可视化浏览器 (Viewer)

启动离线本地 Web 界面（纯内嵌 HTML/CSS/JS，无任何外部 CDN 依赖）：

```powershell
node .\bin\agent-vault.mjs serve
# 默认监听 http://127.0.0.1:4789
```

在浏览器中你可以：
- 按关键词实时搜索会话，并按 **Agent** 与 **Machine (电脑)** 下拉筛选；
- 阅读完整双色对话流（User / Assistant）、查看工具调用徽章（Tool Badges）、展开折叠的 **Artifacts**；
- 切换 `Conversation` / `Resume Pack` / `Compact` / `Raw Markdown` 视图；
- 一键点击 **Copy Resume Pack** 复制恢复提示词，或点击 **Sync Local** 就地刷新本地导出。

---

## 6. DSH 原生会话接力 (`dsh-relay`) 工作流与安全规范

如果你不仅想“读取摘要”，而是想把 **PC-A 的 DSH 原生会话状态** 完整迁移到 **PC-B 的 DSH** 中继续原生会话，可以使用 `dsh-relay` 子命令：

### 操作流程

1. **在 PC-A 查看本地 DSH 会话列表**：
   ```powershell
   node .\bin\agent-vault.mjs dsh-relay list
   ```
2. **打包指定会话到 Vault**（会复制到 `AgentVault/dsh-relay/<session-id>/`）：
   ```powershell
   node .\bin\agent-vault.mjs dsh-relay pack <session-id>
   node .\bin\agent-vault.mjs sync --push
   ```
3. **在 PC-B 拉取并解包恢复到本机 `~/.dsh`**：
   ```powershell
   node .\bin\agent-vault.mjs sync --no-push
   node .\bin\agent-vault.mjs dsh-relay unpack <session-id>
   ```
   （如需映射到不同工作区 slug，可使用 `--workspace <target-slug>`。）

### 必须遵守的安全规范

1. **执行 `unpack` 前必须完全关闭目标电脑上的 DSH 进程**。`dsh-relay` 会检测运行中的 DSH 进程；若 DSH 正在运行将默认拒绝解包以防止覆盖或损坏本地会话索引。
2. **严格隔离敏感凭据**：无论是 DSH Adapter 还是 `dsh-relay`，**绝对不会读取或复制**以下敏感与运行时目录/文件：
   - `.credentials.yaml`
   - `.anonymous-user-id`
   - `profiles/`
   - `dsh-runtimes/`

---

## 7. 敏感信息脱敏保障

在将任何会话写入 Vault Markdown 文件前，脱敏模块（`src/utils/redact.mjs`，默认 `redactSecrets: true`）会自动扫描并替换以下高危凭据模式为 `[REDACTED]`（同时保留键名及常见 TypeScript 类型注解如 `token: string`）：

- **OpenAI / Anthropic**：`sk-*`、`sk-ant-*`、`sk-proj-*`、`sk-svcacct-*`
- **Google API Key**：`AIza...`
- **GitHub Token**：`ghp_`、`gho_`、`ghu_`、`ghs_`、`ghr_`、`github_pat_`
- **Slack Token**：`xoxb-` / `xoxa-` / `xoxp-` / `xoxr-` / `xoxs-`
- **AWS Access Key**：`AKIA...` / `ASIA...`
- **HTTP Authorization**：`Bearer <token>`
- **私钥块**：`-----BEGIN ... PRIVATE KEY----- ... -----END ... PRIVATE KEY-----`
- **常见环境变量/配置赋值**：`api_key`、`secret`、`access_token`、`auth_token`、`refresh_token`、`private_key`、`token`、`password` 等键对应的真实值

> **安全提示**：脱敏机制作为纵深防御能拦截绝大部分常见密钥格式，但仍强烈建议始终将 Vault 托管在**私有 Git 仓库**中，避免公开暴露内部代码片段或业务上下文。

---

## 8. 常用 CLI 命令速查

```powershell
# 查看帮助
node .\bin\agent-vault.mjs --help

# 初始化 Vault 与远程 Git
node .\bin\agent-vault.mjs init [--vault <dir>] [--remote <url>] [--machine <name>]

# 仅导出本地会话并重建索引
node .\bin\agent-vault.mjs export [--agents antigravity,dsh,claude,codex]

# 完整双向同步（拉取 -> 导出 -> 索引 -> 提交 -> 推送）
node .\bin\agent-vault.mjs sync [--no-pull] [--no-export] [--push]

# 列出与搜索会话
node .\bin\agent-vault.mjs list [--agent dsh] [--machine PC-A] [--limit 20]
node .\bin\agent-vault.mjs search "关键词"

# 查看单条会话（支持 resume_pack / compact / full）
node .\bin\agent-vault.mjs show <session-id-or-prefix> [--mode resume_pack]

# 启动 Web Viewer
node .\bin\agent-vault.mjs serve [--port 4789] [--host 127.0.0.1]

# 配置 MCP
node .\bin\agent-vault.mjs setup-mcp [--apply] [--target <path>]

# 启动 stdio MCP Server
node .\bin\agent-vault-mcp.mjs [--vault <dir>] [--config <path>]
```
