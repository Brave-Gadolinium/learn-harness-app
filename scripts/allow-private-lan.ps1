# 0.9 Safety Preview: LAN-профиль заблокирован до реализации проверенного TLS reverse proxy (SEC-02).
# Скрипт намеренно не вызывает Get-NetFirewallRule/New-NetFirewallRule/Set-NetFirewallRule и ничего не меняет.
$ErrorActionPreference = 'Stop'
Write-Error @'
LAN-доступ отключён в 0.9 Safety Preview.

Причины:
- приложение слушает только 127.0.0.1;
- доверенный TLS reverse proxy и проверка клиентского сертификата ещё не реализованы и не приняты;
- открывать HTTP-порт 3010 в LAN или пробрасывать 11434/worker нельзя.

Правило firewall не создано и не изменено. Включать LAN-режим можно только после принятия A05 и docs/SECURITY.md.
'@
exit 1
