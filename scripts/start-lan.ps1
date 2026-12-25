# 0.9 Safety Preview: запуск на 0.0.0.0 запрещён (SEC-02).
# Не запускает Next.js и не печатает LAN URL, чтобы не создать ложное ощущение защищённого доступа.
$ErrorActionPreference = 'Stop'
Write-Error @'
Запуск LAN-режима отключён в 0.9 Safety Preview.

Безопасного HTTPS reverse proxy с доверенным сертификатом и явного подтверждения владельца ещё нет.
Используйте docs/README-раздел «Запуск только на этом ПК» (127.0.0.1). Ollama, worker и SQLite в LAN не публикуются.
'@
exit 1
