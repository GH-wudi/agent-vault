param(
    [string]$VaultDir = "",
    [string]$RemoteUrl = "",
    [string]$ConfigPath = "",
    [string]$Agents = "",
    [switch]$NoPush,
    [switch]$Init
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$CliEntry = Join-Path $RepoRoot "bin\agent-vault.mjs"

if (-not (Test-Path $CliEntry)) {
    Write-Error "Cannot find CLI entrypoint: $CliEntry"
    exit 1
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Error "Node.js >= 22 is required on PATH. / 请先安装 Node.js >= 22。"
    exit 1
}

if ($Init) {
    Write-Host "[agent-vault] Initializing vault / 正在初始化记忆库..." -ForegroundColor Cyan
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
    & node @initArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Error "[agent-vault] Initialization failed (exit code $LASTEXITCODE) / 初始化失败。"
        exit $LASTEXITCODE
    }
}

Write-Host "[agent-vault] Syncing sessions across local agents & Git / 正在同步本地会话与 Git 仓库..." -ForegroundColor Cyan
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
if (-not $NoPush) {
    $syncArgs += "--push"
}

& node @syncArgs
if ($LASTEXITCODE -ne 0) {
    Write-Error "[agent-vault] Sync failed (exit code $LASTEXITCODE) / 同步失败，请检查上述提示。"
    exit $LASTEXITCODE
}

Write-Host "[agent-vault] Sync completed successfully / 同步完成！" -ForegroundColor Green
exit 0
