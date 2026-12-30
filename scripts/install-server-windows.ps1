# GalmaDesk signaling server on Windows, for a private network (LAN, VPN, Tailscale...).
# Plain ws:// on port 42562: no domain, no TLS proxy, no TURN relay.
# Run in PowerShell AS ADMINISTRATOR on the machine that will be the server:
#   powershell -ExecutionPolicy Bypass -File install-server-windows.ps1 -Address 100.90.19.67
param(
  [Parameter(Mandatory = $true)][string]$Address,
  [int]$Port = 42562
)
$ErrorActionPreference = 'Stop'

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host 'Node.js is not installed. Installing the LTS version with winget...'
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { throw 'Node.js was installed but is not on PATH yet. Close this window, open a new one and run the script again.' }
}
$major = [int]((& node -p 'process.versions.node.split(".")[0]'))
if ($major -lt 22) { throw "Node.js 22 or newer is needed (found $major). Update it from https://nodejs.org and run again." }

$dir = Join-Path $env:ProgramData 'GalmaDeskServer'
New-Item -ItemType Directory -Force -Path $dir, (Join-Path $dir 'data') | Out-Null
$bundle = Join-Path $dir 'galmadesk-server.mjs'
Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/gusseo20-glitch/galmadesk/releases/download/latest/galmadesk-server.mjs' -OutFile $bundle

$cmd = Join-Path $dir 'start.cmd'
@"
@echo off
set GALMADESK_HOST=0.0.0.0
set GALMADESK_PORT=$Port
set GALMADESK_DATA_DIR=$dir\data
set GALMADESK_PUBLIC_NAMES=${Address}:$Port
"$($node.Source)" --disable-warning=ExperimentalWarning "$bundle" >> "$dir\server.log" 2>&1
"@ | Set-Content -Encoding ASCII $cmd

if (-not (Get-NetFirewallRule -DisplayName 'GalmaDesk server' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName 'GalmaDesk server' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port | Out-Null
}

$task = 'GalmaDeskServer'
Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute $cmd
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest | Out-Null
Start-ScheduledTask -TaskName $task

Start-Sleep -Seconds 4
try {
  $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
  Write-Host ''
  Write-Host 'GalmaDesk server is running and will start with Windows.'
  Write-Host "In every device (Ajustes > Red) use:  ws://${Address}:$Port/ws"
} catch {
  Write-Host "The server did not answer on port $Port. Last log lines:"
  Get-Content (Join-Path $dir 'server.log') -Tail 20 -ErrorAction SilentlyContinue
  exit 1
}
