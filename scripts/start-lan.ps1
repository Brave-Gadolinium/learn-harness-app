$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notmatch '^(127|169\.254)' } |
  Where-Object { (Get-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -ErrorAction SilentlyContinue).NetworkCategory -eq 'Private' } |
  Select-Object -First 1 -ExpandProperty IPAddress

if (-not $ip) {
  Write-Warning 'No IPv4 address found on a Private network.'
} else {
  Write-Host "Phone URL: http://${ip}:3010" -ForegroundColor Cyan
}
Write-Host 'LAN mode is for a trusted private network only.' -ForegroundColor Yellow

$nextCli = Join-Path $projectRoot 'node_modules\next\dist\bin\next'
if (-not (Test-Path -LiteralPath $nextCli)) { throw 'Dependencies are missing. Run npm install first.' }
Set-Location $projectRoot
& node $nextCli start --hostname 0.0.0.0 --port 3010
