<#
.SYNOPSIS
    SessionDock v0.2.0 Windows 一键同步脚本 (PowerShell Sync Helper)

.DESCRIPTION
    检查 Node.js >= 26 运行环境，并调用 bin\session-dock.ts 执行可选初始化（-Init）及
    双向会话同步（拉取 -> 增量/全量导出 -> SQLite 索引更新 -> 提交 -> 可选推送）。

.EXAMPLE
    .\scripts\sync.ps1
    .\scripts\sync.ps1 -NoPush -Full
    .\scripts\sync.ps1 -Init -RemoteUrl "https://github.com/<user>/<private-repo>.git" -Machine "Work-PC"
#>

param(
    [string]$VaultDir = "",
    [string]$RemoteUrl = "",
    [string]$ConfigPath = "",
    [string]$Agents = "",
    [string]$Machine = "",
    [switch]$NoPull,
    [switch]$NoPush,
    [switch]$Full,
    [switch]$Init
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$CliEntry = Join-Path $RepoRoot "bin\session-dock.ts"

if (-not (Test-Path $CliEntry)) {
    Write-Error "Cannot find CLI entrypoint: $CliEntry"
    exit 1
}

# 校验 Node.js 存在且主版本号 >= 26（Node 26 原生执行 TypeScript 与 node:sqlite）
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Error "Node.js >= 26 is required on PATH. / 请先安装 Node.js >= 26。"
    exit 1
}

$NodeVersionRaw = (& node -p "process.versions.node").Trim()
$NodeMajor = 0
if ($NodeVersionRaw -match '^(\d+)\.') {
    $NodeMajor = [int]$Matches[1]
}
if ($NodeMajor -lt 26) {
    Write-Error "Node.js >= 26 is required, found v$NodeVersionRaw. / 需要 Node.js >= 26，当前为 v$NodeVersionRaw。"
    exit 1
}

if ($Init) {
    Write-Host "[session-dock] Initializing SessionDock vault / 正在初始化记忆库..." -ForegroundColor Cyan
    $initArgs = @($CliEntry, "init")
    if ($VaultDir) {
        $initArgs += @("--vault", $VaultDir)
    }
    if ($RemoteUrl) {
        $initArgs += @("--remote", $RemoteUrl)
    }
    if ($ConfigPath) {
        $initArgs += @("--config", $ConfigPath)
    }
    if ($Machine) {
        $initArgs += @("--machine", $Machine)
    }
    & node @initArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Error "[session-dock] Initialization failed (exit code $LASTEXITCODE) / 初始化失败。"
        exit $LASTEXITCODE
    }
}

Write-Host "[session-dock] Syncing sessions across local agents & Git / 正在同步本地会话与 Git 仓库..." -ForegroundColor Cyan
$syncArgs = @($CliEntry, "sync")
if ($VaultDir) {
    $syncArgs += @("--vault", $VaultDir)
}
if ($ConfigPath) {
    $syncArgs += @("--config", $ConfigPath)
}
if ($Agents) {
    $syncArgs += @("--agents", $Agents)
}
if ($Machine) {
    $syncArgs += @("--machine", $Machine)
}
if ($NoPull) {
    $syncArgs += "--no-pull"
}
if ($Full) {
    $syncArgs += "--full"
}
if (-not $NoPush) {
    $syncArgs += "--push"
}

& node @syncArgs
if ($LASTEXITCODE -ne 0) {
    Write-Error "[session-dock] Sync failed (exit code $LASTEXITCODE) / 同步失败，请检查上述提示。"
    exit $LASTEXITCODE
}

Write-Host "[session-dock] Sync completed successfully / 同步完成！" -ForegroundColor Green
exit 0
