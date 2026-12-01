<#
.SYNOPSIS
    SessionDock Windows 登录自启后台守护任务管理脚本 (Scheduled Task Installer)

.DESCRIPTION
    注册或卸载当前用户的 Windows 计划任务（默认任务名 SessionDockWatch），在登录系统后以隐藏窗口方式运行
    `node bin\session-dock.ts watch`，自动监听各 Agent 会话目录变动并防抖同步至 Git 仓库，
    并将运行日志追加记录到 `~\.session-dock\watch.log`。

.EXAMPLE
    # 安装开机登录自启任务（默认推送至远程 Git）
    .\scripts\install-autostart.ps1 -Install

    # 安装仅本地同步（不自动 push）且防抖 120 秒的任务
    .\scripts\install-autostart.ps1 -Install -DebounceSec 120 -NoPush

    # 查看当前自启任务状态
    .\scripts\install-autostart.ps1 -Status

    # 卸载自启任务
    .\scripts\install-autostart.ps1 -Uninstall
#>

param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [string]$TaskName = "SessionDockWatch",
    [string]$VaultDir = "",
    [string]$ConfigPath = "",
    [int]$DebounceSec = 60,
    [switch]$NoPush
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$CliEntry = Join-Path $RepoRoot "bin\session-dock.ts"
$LogDir = Join-Path $HOME ".session-dock"
$LogFile = Join-Path $LogDir "watch.log"

function Quote-PowerShellArg {
    param([string]$Value)
    return "'" + $Value.Replace("'", "''") + "'"
}

if (-not $Install -and -not $Uninstall -and -not $Status) {
    Write-Host "SessionDock Autostart Manager / 后台监听自启管理" -ForegroundColor Cyan
    Write-Host "Usage:"
    Write-Host "  .\scripts\install-autostart.ps1 -Install [-TaskName SessionDockWatch] [-VaultDir <dir>] [-ConfigPath <path>] [-DebounceSec 60] [-NoPush]"
    Write-Host "  .\scripts\install-autostart.ps1 -Status  [-TaskName SessionDockWatch]"
    Write-Host "  .\scripts\install-autostart.ps1 -Uninstall [-TaskName SessionDockWatch]"
    exit 0
}

if ($Install -and $Uninstall) {
    Write-Error "Cannot specify both -Install and -Uninstall at the same time."
    exit 1
}

if ($Status) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "[session-dock] Scheduled task '$TaskName' is NOT installed. / 未安装自启任务。" -ForegroundColor Yellow
        exit 0
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host "[session-dock] Task '$TaskName' State: $($existing.State)" -ForegroundColor Green
    Write-Host "  LogFile:        $LogFile"
    if ($info) {
        Write-Host "  LastRunTime:    $($info.LastRunTime)"
        Write-Host "  LastTaskResult: $($info.LastTaskResult)"
    }
    exit 0
}

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "[session-dock] Scheduled task '$TaskName' does not exist. / 计划任务不存在，无需卸载。" -ForegroundColor Yellow
        exit 0
    }
    try {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    } catch {
        # 任务未运行时忽略停止异常
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[session-dock] Uninstalled scheduled task '$TaskName'. / 已卸载自启任务。" -ForegroundColor Green
    exit 0
}

# -Install 分支：校验 CLI 入口与 Node.js >= 26
if (-not (Test-Path $CliEntry)) {
    Write-Error "Cannot find CLI entrypoint: $CliEntry"
    exit 1
}

if ($DebounceSec -lt 1) {
    Write-Error "-DebounceSec must be a positive integer."
    exit 1
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Error "Node.js >= 26 is required on PATH. / 请先安装 Node.js >= 26。"
    exit 1
}

$NodeExe = $NodeCmd.Source
$NodeVersionRaw = (& $NodeExe -p "process.versions.node").Trim()
$NodeMajor = 0
if ($NodeVersionRaw -match '^(\d+)\.') {
    $NodeMajor = [int]$Matches[1]
}
if ($NodeMajor -lt 26) {
    Write-Error "Node.js >= 26 is required, found v$NodeVersionRaw. / 需要 Node.js >= 26，当前为 v$NodeVersionRaw。"
    exit 1
}

# 预先创建日志目录，并将 watch 守护输出追加写入 ~\.session-dock\watch.log
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$watchTokens = @(
    "&",
    (Quote-PowerShellArg $NodeExe),
    (Quote-PowerShellArg $CliEntry),
    "watch",
    "--debounce",
    "$DebounceSec"
)
if ($VaultDir) {
    $watchTokens += @("--vault", (Quote-PowerShellArg $VaultDir))
}
if ($ConfigPath) {
    $watchTokens += @("--config", (Quote-PowerShellArg $ConfigPath))
}
if ($NoPush) {
    $watchTokens += "--no-push"
}

$quotedLogDir = Quote-PowerShellArg $LogDir
$quotedLogFile = Quote-PowerShellArg $LogFile
$watchCmd = $watchTokens -join " "
$psCommand = "New-Item -ItemType Directory -Force -Path $quotedLogDir | Out-Null; $watchCmd *>> $quotedLogFile"
$psArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"$psCommand`""

$action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument $psArgs `
    -WorkingDirectory $RepoRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description "SessionDock v0.2.0 background file watcher and auto-sync daemon" `
    -Force | Out-Null

Write-Host "[session-dock] Installed scheduled task '$TaskName' successfully! / 已注册登录自启任务。" -ForegroundColor Green
Write-Host "  Node:      $NodeExe (v$NodeVersionRaw)"
Write-Host "  LogFile:   $LogFile"
Write-Host "  Command:   $watchCmd"
Write-Host "  Start now: Start-ScheduledTask -TaskName '$TaskName'"
exit 0
