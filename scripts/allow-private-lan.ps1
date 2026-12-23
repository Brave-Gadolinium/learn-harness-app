# Требует запуска PowerShell от имени администратора.
$ErrorActionPreference = 'Stop'
$ruleName = 'Local Qwen Assistant - TCP 3000 - Private LAN'
$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
  Set-NetFirewallRule -DisplayName $ruleName -Enabled True -Action Allow -Direction Inbound -Profile Private -RemoteAddress LocalSubnet
} else {
  New-NetFirewallRule -DisplayName $ruleName -Group 'Local Qwen Assistant' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private -RemoteAddress LocalSubnet | Out-Null
}
Write-Host "Firewall-разрешение включено: $ruleName" -ForegroundColor Green
