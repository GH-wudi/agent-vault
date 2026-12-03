<#
.SYNOPSIS
    SessionDock Windows 登录自启与定期保活后台守护任务管理脚本 (Scheduled Task Installer)

.DESCRIPTION
    注册或卸载当前用户的 Windows 计划任务（默认任务名 SessionDockWatch）：
    - 双重触发器：用户登录时自动启动（AtLogOn）+ 每 15 分钟无限重复保活触发（配合 MultipleInstances=IgnoreNew，
      若休眠唤醒或异常退出，最多 15 分钟内自动拉起）；
    - 以隐藏窗口方式运行 `node bin\session-dock.ts watch --log-file <watch.log>`，由 Node 进程原生写入
      带 ISO 时间戳的 UTF-8 轮转日志（默认 `~\.session-dock\watch.log`，单文件上限 5 MiB 自动轮转 `.1`），
      不再使用会生成 UTF-16LE 且无法轮转的 PowerShell `*>>` 重定向；
    - 默认在 `-Install` 后立即启动任务（可传 `-NoStart` 仅注册不立即启动）。

.EXAMPLE
    # 安装并立即启动开机自启 + 15 分钟保活任务（默认推送至远程 Git）
    .\scripts\install-autostart.ps1 -Install

    # 安装仅本地同步（不自动 push）、防抖 120 秒且暂不立即启动
    .\scripts\install-autostart.ps1 -Install -DebounceSec 120 -NoPush -NoStart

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
    [switch]$NoPush,
    [switch]$NoStart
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
    Write-Host "  .\scripts\install-autostart.ps1 -Install [-TaskName SessionDockWatch] [-VaultDir <dir>] [-ConfigPath <path>] [-DebounceSec 60] [-NoPush] [-NoStart]"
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
    Write-Host "  Triggers:       $($existing.Triggers.Count)"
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

# 预先创建日志目录，由 Node 侧通过 --log-file 直接写 UTF-8 轮转日志（避免 PowerShell *>> 写 UTF-16LE）
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$watchTokens = @(
    "&",
    (Quote-PowerShellArg $NodeExe),
    (Quote-PowerShellArg $CliEntry),
    "watch",
    "--debounce",
    "$DebounceSec",
    "--log-file",
    (Quote-PowerShellArg $LogFile)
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

$watchCmd = $watchTokens -join " "
$psArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"$watchCmd`""

$action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument $psArgs `
    -WorkingDirectory $RepoRoot

# 双重触发器：1) 当前用户登录时启动；2) 每 15 分钟无限保活检查（搭配 IgnoreNew 避免重复多开）
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$keepaliveTrigger = New-ScheduledTaskTrigger `
    -Once `
    -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 15)
$keepaliveTrigger.Repetition.StopAtDurationEnd = $false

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
    -Trigger @($logonTrigger, $keepaliveTrigger) `
    -Principal $principal `
    -Settings $settings `
    -Description "SessionDock v0.2.0 background file watcher and auto-sync daemon (AtLogOn + 15m keepalive)" `
    -Force | Out-Null

Write-Host "[session-dock] Installed scheduled task '$TaskName' successfully! / 已注册登录自启与 15 分钟保活任务。" -ForegroundColor Green
Write-Host "  Node:      $NodeExe (v$NodeVersionRaw)"
Write-Host "  LogFile:   $LogFile (UTF-8, auto-rotating)"
Write-Host "  Command:   $watchCmd"

if (-not $NoStart) {
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "[session-dock] Started scheduled task '$TaskName'. / 已立即启动后台守护任务。" -ForegroundColor Green
} else {
    Write-Host "  Start now: Start-ScheduledTask -TaskName '$TaskName'"
}
exit 0
