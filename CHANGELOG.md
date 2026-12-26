# Changelog

## [0.9.1-local-modes-enabled] — 2026-12-25

### Изменено

- `lib/feature-flags.ts`: локальные режимы «Разработчик», «Оркестратор production-задач» и «База данных (только чтение)» включены по умолчанию (`developerMode`, `orchestratorExecution`, `databaseReadOnly`); отключаются явными `AI_DEVELOPER_MODE_ENABLED=false`, `AI_ORCHESTRATOR_ENABLED=false`, `AI_DB_LOCAL_READONLY_PREVIEW=false` (также `0`). Удалённый MySQL и LAN всегда выключены.
- `app/_chat/components/SettingsPanel.tsx`, `app/page.tsx`: тексты для включённых режимов предупреждают, что чтение/запись файлов и команды выполняются на этом компьютере в разрешённых папках без отдельного sandbox, а БД — только локальный источник из белого списка, только чтение; тексты отказа при аварийных флагах обновлены.
- `.env.example`, `lib/db-readonly.ts`: комментарии приведены к новому контракту.
- `tests/feature-flags.test.ts` (3 теста): включение по умолчанию, отключение каждым env-флагом, неизменность remote/LAN; `tests/integration/auth-http.test.ts`: production-сервер явно отключает три режима для проверки аварийного выключателя и прежних 403/FEATURE_DISABLED.

### Проверки

- `npm run typecheck`, `npm run lint` — exit 0.
- `npm test` — **278/278 pass**; targeted 29/29.
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница, те же два известных несмертельных tracing warning).
- `npm run test:integration` — 8/8; `npm run test:e2e` — 1/1; `npm run test:runner` — первый полный 13/14 (таймаут-флейк `SPIKE-001`), targeted `tests/runner/wsl-sandbox.test.ts` — 10/10, повторный полный — 14/14. Код runner не менялся.
- Живой `GET http://127.0.0.1:3011/api/health`: `developerMode:true`, `orchestratorExecution:true`, `databaseReadOnly:true`, `databaseRemote` отсутствует/false, `lanAccess:false`; dev-сервер подхватил изменение без перезапуска.

### Ограничения

- Локальные режимы не используют отдельный sandbox: команды и запись файлов идут от имени процесса приложения в разрешённых `AGENT_WORKSPACE_ROOTS`; перед включением убедитесь, что в этих папках нет ненужных секретов/бэкапов и есть внешние копии. Удалённый MySQL/LAN не открываются.
- V1 остаётся Safety Preview 0.9.x; 1.0 Stable и приёмка A01–A37 не заявлены, остальное — в `docs/V2-ROADMAP.md`.

## [0.9.1-secret-files-dpapi-v1-freeze] — 2026-12-25

### Версия 1: заморозка готового набора

- Зафиксирована граница объёма: готовые возможности Safety Preview 0.9.x объявлены **версией 1** (рабочий набор, не 1.0 Stable и не приёмка A01–A37). Всё незакрытое перенесено в [docs/V2-ROADMAP.md](docs/V2-ROADMAP.md).

### Добавлено

- `lib/secret-file.ts`: `readSecretTextFile` (обычный файл, не symlink, лимит 64 КБ, снятие одного перевода строки, прозрачная расшифровка DPAPI-конверта `dpapi-current-user/v1:`), `resolvePassphraseSource` (env имеет приоритет над файлом), `SecretFileError` с кодами `SECRET_FILE_INVALID`/`SECRET_FILE_UNREADABLE`/`SECRET_FILE_TOO_LARGE`/`SECRET_FILE_EMPTY`/`SECRET_DPAPI_UNAVAILABLE`/`SECRET_DPAPI_FAILED`; сообщения ошибок не содержат секрет и путь.
- `scripts/secret-protect.ts` + `npm run secret:protect -- --in <файл> --out <dpapi-файл>`: Windows DPAPI `CurrentUser`, `wx`/0600, без перезаписи и без печати секрета.
- `scripts/backup.ts` (`BACKUP_PASSPHRASE_FILE`), `scripts/eval.ts` и `scripts/eval-decrypt.ts` (`EVAL_REPORT_PASSPHRASE_FILE`), `lib/quality/evaluation-handler.ts` (`QUALITY_ARTIFACT_PASSPHRASE_FILE`): парольная фраза может читаться из обычного или DPAPI-файла; env-переменная по-прежнему имеет приоритет.
- `tests/secret-file.test.ts` — 5 unit (SECRET-FILE-01…05), плюс тест в `tests/quality-job-handler.test.ts` для `QUALITY_ARTIFACT_PASSPHRASE_FILE`.

### Проверки

- `npm run typecheck` и `npm run lint` — exit 0.
- `npm test` — **277/277 pass** (~20,3 с); targeted 27/27.
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница; известные несмертельные warning `lib/app-db.ts:361` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass**; `npm run test:e2e` — **1/1 pass**; `npm run test:runner` — **14/14 pass с первого полного прогона**.
- `SECRET-FILE-03…05` запускают реальные CLI (`secret:protect`, `db:backup/db:restore`, `eval:decrypt`) на Windows DPAPI; временные каталоги изолированы, данные владельца не затрагивались.

### Ограничения и версия 2

- DPAPI-файлы доступны только Windows CurrentUser; без дополнительной entropy/ACL-проверки/ротации ключей и без внешнего якоря. Обычный текстовый ключ/переменные env по-прежнему поддерживаются.
- Парольная фраза остаётся в памяти процесса; DPAPI-файл не заменяет KMS/аппаратное хранилище. Шифрование embeddings, памяти/знаний, остальных артефактов и старых копий не выполнено.
- Незакрытые пункты, включая приёмку A01–A37, реальный MySQL 5.6, EVAL на рабочей модели, Node-профиль runner, tool-loop, смысловое ревью, расписание retention, ANN/реранкер/OCR и эксплуатационную упаковку, зафиксированы в `docs/V2-ROADMAP.md` и относятся к версии 2.
## [0.9.1-audit-key-dpapi-preview] — 2026-12-25 (исторический срез до DPAPI-файлов парольных фраз)

### Добавлено
- `lib/dpapi.ts`: Windows DPAPI (`CurrentUser`) для локальных секретов. `protectDpapiSecret(secret)` и `unprotectDpapiSecret(envelope)` вызывают `powershell.exe` с фиксированными скриптами `System.Security.ProtectedData.Protect/Unprotect` (Scope CurrentUser); base64 передаётся только через stdin, секрет, шифртекст и stderr не попадают в сообщения об ошибках. Конверт `{format:"dpapi-current-user/v1", ciphertext}` сериализуется `serializeDpapiEnvelope` с префиксом `dpapi-current-user/v1:`; `parseDpapiEnvelope` возвращает null для обычного текста и `DpapiError` для битого конверта. `isDpapiAvailable()` истинна только на win32; на других платформах protect/unprotect дают `DPAPI_UNAVAILABLE`. Лимиты: секрет ≤8 КБ, шифртекст ≤64 К символов, строгая base64-проверка; коды `DPAPI_ENVELOPE_INVALID`/`DPAPI_PROTECT_FAILED`/`DPAPI_UNPROTECT_FAILED`.
- `lib/audit-chain.ts`: `readAuditChainKeyFile` принимает как обычный файл ключа, так и DPAPI-конверт (проверяется префикс); конверт расшифровывается в памяти, ошибки DPAPI/битый конверт преобразуются в `AuditChainKeyError` до записи/проверки. Лимит файла ключа увеличен до ~64 КБ, чтобы вмещать DPAPI-конверт большого ключа; обычный ключ по-прежнему валидируется 32–1024 символами. Приоритет источников не изменился: `{hmacKey}` → `AUDIT_CHAIN_HMAC_KEY` → `AUDIT_CHAIN_HMAC_KEY_FILE`.
- `scripts/audit-key-protect.ts` + `npm run audit:key-protect -- --in <файл-ключа> --out <dpapi-файл>`: разбирает только `--in`/`--out`, отклоняет симлинк/каталог/слишком большой вход, не печатает ключ, создаёт выход только с `wx` (без перезаписи) и режимом 0600 (на Windows ACL определяется ОС). Ошибки ключа/DPAPI печатаются с устойчивым кодом, прочие — без деталей пути/секрета; exit 1.
- `tests/dpapi.test.ts` — 2 unit (Windows-only, на других платформах skip): DPAPI-01 конверт CurrentUser скрывает секрет, расшифровывается, два конверта одного секрета различаются случайной солью, parse обычного текста → null; DPAPI-02 пустой/слишком длинный секрет, null/array/wrong format/лишнее поле/невалидный base64 и битый префикс → `DPAPI_ENVELOPE_INVALID`, валидный base64-мусор и подмена байта шифртекста → `DPAPI_UNPROTECT_FAILED` без утечки секрета. `tests/audit-chain.test.ts`: `AUDIT-CHAIN-11` (Windows-only) — DPAPI-файл ключа шифрует 2 записи HMAC, verify с ключом проходит, `{hmacKey:null}` даёт `AUDIT_CHAIN_KEY_REQUIRED`, битый base64 и подменённый шифртекст в файле → `AuditChainKeyError` без добавления записи. Всего в audit-chain 11 тестов.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/dpapi.test.ts tests/audit-chain.test.ts tests/auth.test.ts tests/approvals.test.ts tests/retention-audit.test.ts` — **34/34 pass** (~3,07 с); `npm test` — **271/271 pass** (~8,61 с; 268 прежних + 3 новых: 2 dpapi + AUDIT-CHAIN-11).
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница; известные несмертельные warning `lib/app-db.ts:361` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **8/8 pass** (~6,28 с); `npm run test:e2e` — **1/1 pass** (~5,01 с); `npm run test:runner` — первый полный прогон **13/14** (флейк `SPIKE-001` → `RUNNER_CANCELLED` в `tests/runner/wsl-sandbox.test.ts:84`, реальный WSL2+bubblewrap), targeted `node --import tsx --test --test-concurrency=1 tests/runner/wsl-sandbox.test.ts tests/runner/quality-harness.test.ts tests/runner/tool-job-runner.test.ts` — **13/13 pass**, повторный полный прогон — **14/14 pass** (~8,95 с; runner-код не менялся).
- Ручной CLI smoke во временном `APP_DATA_DIR`/`TMP` (temp удалён, данные владельца не затрагивались): `audit:key-protect --in plain.key --out audit.dpapi` → exit 0, файл начинается с `dpapi-current-user/v1:`, открытого ключа внутри нет; `writeAudit` дважды с `AUDIT_CHAIN_HMAC_KEY_FILE=audit.dpapi` → exit 0; `audit:verify` с этим файлом → «Аудит: проверено 2 записей, цепочка целостна.» exit 0; без файла/ключа → `[AUDIT_CHAIN_KEY_REQUIRED]` exit 1. В smoke проверен только DPAPI-ключ audit_log, не backup/EVAL/quality-секреты; реальные ключи владельца не создавались.

### Ограничения
- DPAPI-обёртка доступна только в Windows (`powershell.exe`, scope `CurrentUser`): другой пользователь Windows или другая машина не расшифрует конверт, а на не-Windows поддерживается только открытый ключ. Приложение не проверяет ACL самого файла и не использует дополнительную entropy; ключ расшифровывается в памяти процесса и доступен ему.
- Защищён только ключ HMAC audit_log; `BACKUP_PASSPHRASE`, `EVAL_REPORT_PASSPHRASE`, `QUALITY_ARTIFACT_PASSPHRASE` и другие секреты DPAPI не оборачиваются; нет автоматической ротации, нескольких ключей, внешнего якоря и защиты от полного отката БД/подмены HMAC-строк обладателем ключа. `audit_log` остаётся plaintext в SQLite/WAL/backup. 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-audit-chain-key-file-preview] — 2026-12-25 (исторический срез до DPAPI-обёртки ключа HMAC audit_log)

### Добавлено
- `lib/audit-chain.ts`: ключ HMAC для audit_log теперь можно читать из файла, путь задаётся непустой env `AUDIT_CHAIN_HMAC_KEY_FILE` (`AUDIT_CHAIN_HMAC_KEY_FILE_ENV`). Приоритет: явная опция `{hmacKey}` (включая `null`) → непустая `AUDIT_CHAIN_HMAC_KEY` → файл; при пустых/незаданных env действует прежний открытый sha256. Файл обязан быть обычным (символическая ссылка, каталог и отсутствие отклоняются), размер ограничен ~4 КБ, снимается максимум один завершающий `\r\n`/`\n`/`\r`, затем ключ проходит прежнюю проверку 32–1024 символов без NUL и пробельного значения. Ошибки чтения/формата — `AuditChainKeyError`/`AUDIT_CHAIN_KEY_INVALID` до записи; путь и содержимое ключа в сообщения не попадают; ключ не кэшируется, поэтому ротация файла применяется к следующей записи/проверке.
- `tests/audit-chain.test.ts`: добавлен 1 unit (`AUDIT-CHAIN-10`, всего 10) — ключ из файла с завершающим переводом строки включает HMAC для `writeAudit`, без опции/ключа `verifyAuditChain` требует ключ, непустая `AUDIT_CHAIN_HMAC_KEY` имеет приоритет над файлом, короткий содержимый файл и отсутствующий файл дают `AuditChainKeyError` до вставки строки аудита. Существующие тесты и ожидания схемы v10 не менялись.
- `scripts/audit-verify.ts` не менялся: чтение файла происходит через тот же `verifyAuditChain`, ошибки ключа по-прежнему выводятся как `[AUDIT_CHAIN_KEY_INVALID]` с exit 1.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/audit-chain.test.ts tests/auth.test.ts tests/approvals.test.ts tests/retention-audit.test.ts tests/knowledge.test.ts` — **40/40 pass**; `npm test` — **268/268 pass** (267 прежних + 1 новый); `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; известные несмертельные warning `lib/app-db.ts:361` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass**; `npm run test:e2e` — **1/1 pass**; `npm run test:runner` — первый полный прогон упал на `SPIKE-001 self-test` (WSL2+bubblewrap, флейк таймаута), targeted `node --import tsx --test --test-concurrency=1 tests/runner/quality-harness.test.ts tests/runner/tool-job-runner.test.ts tests/runner/wsl-sandbox.test.ts` — **13/13 pass**, повторный полный прогон — **14/14 pass** (runner-код не менялся).
- Ручной CLI smoke во временном `APP_DATA_DIR`/файле ключа (temp удалён, данные владельца не затрагивались): после `writeAudit` с `AUDIT_CHAIN_HMAC_KEY_FILE` (файл с завершающим `\n`) `npm run audit:verify` с тем же файлом — «Аудит: проверено 1 записей, цепочка целостна.» exit 0; без ключа/файла — `[AUDIT_CHAIN_KEY_REQUIRED]` exit 1; после удаления файла — `[AUDIT_CHAIN_KEY_INVALID]` exit 1.

### Ограничения
- Файл ключа не шифруется средствами ОС: DPAPI/Windows-хранилище, KMS и внешний якорь отсутствуют; приложение не проверяет ACL/владельца файла, а ключ всё равно загружается в память процесса. Рекомендуется ограничивать доступ к файлу средствами ОС и не хранить его в репозитории/резервных копиях.
- Чтение файла выполняется при каждой записи/проверке без кэша; при ротации файла старые строки остаются под прежним ключом, и для проверки всей цепочки нужен соответствующий ключ (механизма ротации/нескольких ключей нет). Пустой/отсутствующий файл при заданной `AUDIT_CHAIN_HMAC_KEY_FILE` — ошибка, а не тихое отключение HMAC; пустая `AUDIT_CHAIN_HMAC_KEY_FILE` означает выключенный файл.
- Как и в раунде 39, HMAC opt-in и защищает только от пересчёта цепочки без ключа: полный откат БД к старой копии (включая копию до включения ключа), удаление всех подписанных строк и пересчёт обладателем ключа не обнаруживаются; `audit_log` остаётся plaintext в SQLite/WAL/backup, DPAPI/ротации/расписания проверки нет. 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-audit-chain-hmac-preview] — 2026-12-25 (исторический срез до ключа HMAC audit_log из файла)

### Добавлено
- `lib/audit-chain.ts`: opt-in HMAC-подпись хеш-цепочки audit_log. Ключ берётся из явной опции `{hmacKey}` или env `AUDIT_CHAIN_HMAC_KEY` (32–1024 символа, не пробельный, без NUL; пустая env = выключено), валидируется `normalizeAuditChainKey` до записи; некорректный ключ — `AuditChainKeyError` с кодом `AUDIT_CHAIN_KEY_INVALID`. `auditEntryHash(prevHash, record, hmacKey?)` без ключа сохраняет прежний sha256-домен `local-assistant-audit-chain/v1`, с ключом использует HMAC-SHA256 с отдельным доменом `local-assistant-audit-chain-hmac-sha256/v1`. `appendAuditEntry` пишет `hash_alg` (`sha256`/`hmac-sha256`) и обновляет `audit_chain_head` вместе с алгоритмом; `ensureAuditChain` по-прежнему достраивает только отсутствующие хеши старых строк открытым sha256 и не «лечит» подмену. `verifyAuditChain` проверяет алгоритм, ключ, хеши и head: `AUDIT_CHAIN_KEY_REQUIRED` для HMAC-строки без ключа, `AUDIT_CHAIN_ALGORITHM_INVALID`, `AUDIT_CHAIN_ALGORITHM_DOWNGRADE` при возврате к sha256 после HMAC, `AUDIT_CHAIN_KEY_UNUSED` при заданном ключе и непустой полностью открытой цепочке; пустая БД с ключом остаётся валидной. `writeAudit`/`writeApprovalAudit` читают env через `appendAuditEntry` без изменений вызовов.
- `lib/app-db.ts`: миграция SQLite v10 `audit_chain_hmac_algorithm` добавляет `hash_alg TEXT NOT NULL DEFAULT 'sha256' CHECK(hash_alg IN ('sha256', 'hmac-sha256'))` в `audit_log` и `audit_chain_head`; существующие строки/указатель остаются `sha256`, `schema_migrations` и `user_version` = 10.
- `scripts/audit-verify.ts`: `AuditChainKeyError` печатает `[AUDIT_CHAIN_KEY_INVALID] …` и exit 1; прочие исключения проверки — `[AUDIT_CHAIN_VERIFY_FAILED] …` и exit 1; успешный вывод и коды нарушений цепочки прежние.
- `tests/audit-chain.test.ts`: добавлены 4 unit (`AUDIT-CHAIN-06…09`, всего 9): HMAC-запись и проверка с ключом, отказ без ключа (`KEY_REQUIRED`) и с неверным ключом, обнаружение подмены `actor`; понижение алгоритма и подмена `head.hash_alg`; валидация ключа до вставки и включение HMAC через env для `writeAudit`; `KEY_UNUSED` для полностью открытой непустой цепочки при ключе. `AUDIT-CHAIN-02` проверяет миграцию v8→v10; ожидания схемы в `tests/auth.test.ts` и `tests/knowledge.test.ts` обновлены до v10.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/audit-chain.test.ts tests/auth.test.ts tests/approvals.test.ts tests/retention-audit.test.ts tests/knowledge.test.ts` — **39/39 pass**; `npm test` — **267/267 pass** (263 прежних + 4 новых, ~7,23 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:361` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **8/8 pass** (~6,57 с); `npm run test:e2e` — **1/1 pass** (~4,91 с, headless Chromium/Edge); `npm run test:runner` — **14/14 pass с первого полного прогона** (~11,95 с, реальный WSL2+bubblewrap; флейков не было).
- Ручной CLI smoke во временном `APP_DATA_DIR` (temp удалён, реальные данные не затрагивались): после `writeAudit` (sha256) и двух `appendAuditEntry` с ключом цепочка `sha256 → hmac-sha256 → hmac-sha256`; `AUDIT_CHAIN_HMAC_KEY=<ключ> npm run -s audit:verify` → «Аудит: проверено 3 записей, цепочка целостна.» exit 0; без ключа → `[AUDIT_CHAIN_KEY_REQUIRED] … проверено 1 записей, проблемная запись 2.` exit 1; с коротким ключом → `[AUDIT_CHAIN_KEY_INVALID] …` exit 1; после прямой подмены `actor` у строки id=2 → `[AUDIT_CHAIN_ENTRY_HASH_MISMATCH] … проверено 1 записей, проблемная запись 2.` exit 1.

### Ограничения
- HMAC только opt-in: без ключа/с пустой env цепочка остаётся открытой sha256 и пересчитывается обладателем права записи; старые sha256-строки не переписываются, HMAC включается для новых записей. Ключ передаётся через env/опцию и живёт в памяти процесса; DPAPI/защиты ключа средствами ОС, ротации и внешнего якоря нет. Полный откат БД к старой копии (включая копию до включения ключа) или замена БД без внешнего якоря не обнаруживаются.
- Алгоритм и head хранятся в той же БД: обладатель ключа и права записи может пересчитать HMAC-строки; проверка с ключом отклоняет удаление всех HMAC-строк (`AUDIT_CHAIN_KEY_UNUSED`), отсутствие ключа (`AUDIT_CHAIN_KEY_REQUIRED`) и понижение алгоритма (`AUDIT_CHAIN_ALGORITHM_DOWNGRADE`), но это не аппаратная защита и не подпись вне БД. `audit_log` остаётся plaintext в SQLite, WAL и backup-копиях; шифрования аудита, автоматического retention и расписания проверки нет. Реальный HMAC-ключ владельца не создавался и не хранился; 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-quality-artifact-encryption-preview] — 2026-12-25 (исторический срез до opt-in HMAC-подписи хеш-цепочки audit_log)

### Добавлено
- `lib/quality/artifact-crypto.ts`: opt-in шифрование артефактов quality harness at-rest (OPS-03/ORC-03 preview). `QUALITY_ARTIFACT_ENCRYPTION_FORMAT = "learn-harness-quality-artifact-encrypted/v1"`, `normalizeQualityArtifactPassphrase`, `encryptQualityArtifact`, `decryptQualityArtifact`, `QualityArtifactCryptoError` с кодами `QUALITY_ARTIFACT_PASSPHRASE_INVALID` / `QUALITY_ARTIFACT_ENCRYPTION_FAILED` / `QUALITY_ARTIFACT_ENVELOPE_INVALID` / `QUALITY_ARTIFACT_DECRYPT_FAILED`. Фраза 12–1024 символа, не пробельная, без NUL; AES-256-GCM + scrypt (N=32768, r=8, p=1, maxmem 64 МБ; salt 16, iv 12, authTag 16, AAD=формат). Внешний файл `qa_<sha>.json` остаётся каноническим JSON-конвертом: `schemaVersion:1, kind:"quality-check-output-encrypted", format, kdf{...}, cipher{...}, ciphertext`; sha256/bytes по-прежнему считаются от внешнего файла и задают id. Внутренний открытый payload (stdout/stderr/команда/интервал) в конверт не попадает.
- `lib/quality/harness.ts`: `RunQualityVerificationOptions.artifactPassphrase?`; при заданной фразе `writeArtifact` шифрует канонический JSON payload до вычисления sha/id/bytes. Фраза валидируется в начале `runQualityVerification` до запуска runner и до создания снимка. Без фразы поведение и формат прежние (`kind:"quality-check-output"`).
- `lib/quality/evidence.ts`: `reviewQualityEvidence(verification, artifactDir, options?: {passphrase?})`; зашифрованный конверт расшифровывается только при переданной фразе, затем внутренний payload проверяется на plain-объект, канонический JSON и прежние инварианты (checkId, snapshotHash, cwd, UTC-интервал, runner/exitCode). Без фразы, с неверной фразой, при повреждённом конверте/шифртексте reviewer возвращает `UNKNOWN` с major-замечанием и не бросает наружу. Открытые артефакты проверяются как прежде, лишняя фраза не мешает.
- `lib/quality/evaluation-handler.ts`: `QualityEvaluationHandlerOptions.artifactPassphrase?`; если опция не задана, используется непустая env `QUALITY_ARTIFACT_PASSPHRASE` (пустая = выключено). Фраза передаётся и в harness, и в независимый reviewer. Невалидная фраза даёт `blocked` с `QUALITY_HARNESS_QUALITY_ARTIFACT_PASSPHRASE_INVALID` до запуска runner. `qualityEvaluationHandler`/`builtinJobHandlers` не изменены.
- `tests/quality-artifact-encryption.test.ts`: 4 unit (`QUALITY-ARTIFACT-ENC-01…04`) — шифрованный артефакт не содержит открытых stdout/stderr/аргументов, id/sha/bytes и `reviewQualityEvidence(..., {passphrase})` дают PASS/completed; без/с неверной фразой — UNKNOWN/blocked; подмена authTag/лишнее поле/неверная длина salt отклоняются, reviewer не бросает; невалидные фразы отклоняются до runner и до артефактов; без фразы сохраняется открытый формат и совместимость. `tests/quality-job-handler.test.ts`: +1 unit — handler с `artifactPassphrase` завершает job `completed` с `review.verdict=PASS`, файл зашифрован и не содержит stdout; с короткой фразой job `blocked QUALITY_HARNESS_QUALITY_ARTIFACT_PASSPHRASE_INVALID`, runner не вызывался.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/quality-artifact-encryption.test.ts tests/quality-harness.test.ts tests/quality-evidence.test.ts tests/quality-job-handler.test.ts` — **25/25 pass**; `npm test` — **263/263 pass** (258 прежних + 5 новых, ~6,61 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; те же два известных несмертельных Turbopack tracing warning `lib/app-db.ts:351` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **8/8 pass** (~5,74 с); `npm run test:e2e` — **1/1 pass** (~4,61 с, headless Chromium/Edge); `npm run test:runner` — **14/14 pass с первого полного прогона** (~10,80 с, реальный WSL2+bubblewrap; runner-код не менялся).

### Ограничения
- Шифрование только opt-in для новых артефактов при заданной фразе; без фразы/с пустой env артефакты открытые, старые открытые артефакты не мигрируются и не шифруются. Фраза передаётся через `artifactPassphrase`/env и живёт в памяти процесса/оператора; DPAPI, защита ключа средствами ОС, ротация ключей и KMS отсутствуют. Шифруются только payload артефактов quality harness; `audit_log`, embeddings, staging-копии, backup-копии, отчёты EVAL и рабочие файлы не затрагиваются (у backup/отчётов EVAL своё opt-in шифрование).
- Внешний конверт (schemaVersion/kind/format/параметры KDF и размер шифртекста) и имена файлов остаются открытыми; GCM защищает шифртекст и AAD-формат, но не является подписью всего внешнего конверта. Reviewer не может проверить зашифрованный артефакт без фразы и даёт UNKNOWN; при неверной фразе/повреждении — тоже UNKNOWN, без раскрытия причины вне общего сообщения. С фразой в env новая проверка без env снова создаст открытый артефакт; это поведение осознанного opt-in, а не ошибка.
- Зашифрованный артефакт проверен unit/handler-тестами с fake runner (включая worker-handler job и независимый reviewer); реальный WSL2+bubblewrap прогон с включённой фразой не выполнялся, публичного CLI у harness нет. Смысловое ревью ORC-02, встраивание quality gates в выполнение run и Node-профиль без node в WSL не закрыты.
- 1.0 Stable и A01–A37 не заявлены; облачных сервисов и небезопасных fallback нет.

## [0.9.1-unified-retention-run-preview] — 2026-12-25 (исторический срез до opt-in шифрования артефактов quality harness)

### Добавлено
- `lib/retention-run.ts`: единый ручной прогон трёх retention-проходов OPS-03 — `runRetention(db, options)` и `RetentionRunAuditError`. Последовательно вызываются `pruneEvalReports` → `pruneQualityArtifacts` → `pruneApplyBackups` с общими `dataDir`, `dryRun` и инъекцией `now`; для каждого вида можно задать свой `keep` (`keepEvalReports`, `keepQualityArtifacts`, `keepApplyBackups`), иначе действуют прежние значения по умолчанию 50/100/20. Минимальный возраст остаётся прежним (24 ч для отчётов EVAL, 1 ч для артефактов quality и для откатанных применений по `rolled_back_at`). После каждого прохода (включая dry-run) пишется отдельная запись `audit_log` через `auditRetentionRun` — actor `system:retention`, actions `retention.eval_prune` / `retention.quality_prune` / `retention.applies_prune`, result `failure` при `warnings`; для `applies` сохраняется `skippedApplied`. При ошибке прохода следующие не запускаются; если не удалась запись аудита уже выполненного прохода, выбрасывается `RetentionRunAuditError` с полем `step` и оставшиеся проходы также не запускаются.
- `scripts/retention-run.ts` + `package.json`: CLI `npm run retention:run -- [--dry-run] [--keep-eval N] [--keep-quality N] [--keep-applies N]`. Каталог данных берётся из `APP_DATA_DIR`, `openAppDatabase()` вызывается до первого удаления, `applies` определяется по пути открытой БД. Аргументы разбираются строго (неизвестный аргумент, нецелый или выходящий за 1..1000 `keep` → exit 1); выводятся каталоги, счётчики и предупреждения по каждому проходу, итог «Единый retention завершён…» и подтверждение записей аудита. При ошибке модуля печатается `[КОД]`, при ошибке аудита — предупреждение, что уже выполненный проход мог изменить файлы и оставшиеся не запускались; exit 1. Одиночные `eval:prune`, `quality:prune`, `applies:prune`, `audit:verify` не изменены.
- `tests/retention-run.test.ts`: 3 unit (`RETENTION-RUN-01…03`): единый dry-run и реальный проход по отчётам EVAL, артефактам quality и откатанным применениям с `keep=1`, проверкой удалённых/сохранённых файлов, активного `applied`, посторонних файлов, шести записей `audit_log` и `verifyAuditChain`; неверный `keep` первого прохода отклоняется до удаления/аудита; ошибка второго прохода (файл вместо каталога артефактов) останавливает третий, первый уже удалил файлы и оставил одну запись аудита.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/retention-run.test.ts tests/retention-audit.test.ts tests/eval-report-retention.test.ts tests/quality-artifact-retention.test.ts tests/apply-backup-retention.test.ts` — **21/21 pass**; `npm test` — **258/258 pass** (255 прежних + 3 новых, ~8,03 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; те же два известных несмертельных Turbopack tracing warning `lib/app-db.ts:351` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **8/8 pass** (~5,82 с); `npm run test:e2e` — **1/1 pass** (~4,69 с, headless Chromium/Edge); `npm run test:runner` — **14/14 pass с первого полного прогона** (~9,96 с, реальный WSL2+bubblewrap; runner-код не менялся).
- Ручной CLI smoke `npm run retention:run` во временном `APP_DATA_DIR` (реальные `data/` не затрагивались; temp удалён): 3 отчёта EVAL и 3 артефакта quality возрастом 48–96 ч и 6–10 ч; `--dry-run --keep-eval 1 --keep-quality 1` — 3/2/0 по каждому виду, файлы на диске сохранены, `applies` — 0 кандидатов; реальный проход с теми же `keep` удалил 2+2 старых файла, оставил самые свежие и `keep-me.txt`; `npm run audit:verify` — «проверено 6 записей, цепочка целостна» (3 dry-run + 3 real); повторный проход не нашёл кандидатов и добавил ещё 3 записи аудита. Удаление копий `applies` в едином проходе подтверждено unit-тестом RETENTION-RUN-01, не CLI smoke.

### Ограничения
- Это по-прежнему ручная команда, а не планировщик/фоновый worker и не автоматическое расписание; шифрования, ротации ключей и внешнего якоря аудита нет. После удаления файлов запись аудита выполняется отдельно (best-effort, вне транзакции с ФС): сбой аудита не откатывает уже выполненное удаление; сбой прохода не откатывает предыдущие проходы. Уже сделанные записи аудита остаются.
- Единый проход не меняет правила отдельных модулей: обрабатываются только обычные файлы с валидными именами/`rolled_back`-статусом; посторонние файлы, каталоги, ссылки, активные `applied`, `minAgeMs` и `keep` не нарушаются. `--keep-*` не позволяет задать `minAgeMs`; значения `keep` ограничены 1..1000.
- `audit:verify` и `retention:run` открывают БД приложения через `openAppDatabase()` (могут применить неприменённые миграции и создать БД при отсутствии). Цепочка `audit_log` остаётся нешифрованной и без секрета; 1.0 Stable и A01–A37 не заявлены; облачных сервисов и fallback нет.

## [0.9.1-audit-log-hash-chain-preview] — 2026-12-25 (исторический срез до единого ручного прогона retention)

### Добавлено
- `lib/audit-chain.ts`: хеш-цепочка журнала аудита. `AUDIT_CHAIN_GENESIS` — нулевой хеш для первой записи; `auditEntryHash(prevHash, record)` считает `sha256` от домена `local-assistant-audit-chain/v1`, предыдущего хеша и канонического JSON полей `at/actor/action/target/result/request_id/details_json/prev_hash`. `appendAuditEntry` в одной транзакции читает последний `entry_hash`, вставляет новую строку с `prev_hash`/`entry_hash` и обновляет единственную строку `audit_chain_head`; вне внешней транзакции используется `BEGIN IMMEDIATE`, внутри — savepoint. `verifyAuditChain` пересчитывает всю цепочку и сверяет head, возвращая `AUDIT_CHAIN_ROW_HASH_MISSING`, `AUDIT_CHAIN_PREV_MISMATCH`, `AUDIT_CHAIN_ENTRY_HASH_MISMATCH` или `AUDIT_CHAIN_HEAD_MISMATCH` с номером проблемной записи. `ensureAuditChain` достраивает только строки с `entry_hash IS NULL` (для миграции старых записей) и не исправляет уже подменённые хеши.
- `lib/app-db.ts`: миграция v9 `audit_log_hash_chain` добавляет в `audit_log` колонки `prev_hash`/`entry_hash`, индекс по `entry_hash` и таблицу `audit_chain_head(id=1,last_id,last_hash,updated_at)`. В той же транзакции миграции `ensureAuditChain` достраивает цепочку существующих записей и переводит `user_version`/`schema_migrations` на 9.
- `lib/auth.ts`: `writeAudit` теперь добавляет записи через `appendAuditEntry` (включая аудит ретеншена, чата, знаний, памяти, staging и инструментов). `lib/approvals.ts`: `writeApprovalAudit` переведён с прямого `INSERT INTO audit_log` на `appendAuditEntry`, чтобы аудит согласований входил в цепочку. Публичная форма `listAudit` не изменилась.
- `scripts/audit-verify.ts` + `package.json`: ручной CLI `npm run audit:verify` открывает БД приложения и печатает `Аудит: проверено N записей, цепочка целостна.` (exit 0) либо `[AUDIT_CHAIN_*] Цепочка аудита нарушена: проверено N записей, проблемная запись M.` (exit 1). Автоматического расписания проверки нет.
- `tests/audit-chain.test.ts`: 5 unit (`AUDIT-CHAIN-01…05`): цепочка/head/`listAudit` и вложенная транзакция; миграция v8→v9 с двумя старыми записями; обнаружение подмены содержимого, удаления средней/последней строки и пропуска хеша; `ensureAuditChain` не исправляет подмену; два соединения поочерёдно продолжают общую цепочку (20 записей). В `tests/auth.test.ts` и `tests/knowledge.test.ts` ожидаемая версия схемы обновлена на 9.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/audit-chain.test.ts tests/auth.test.ts tests/approvals.test.ts tests/retention-audit.test.ts` — **26/26 pass**; `npm test` — **255/255 pass** (250 прежних + 5 новых, ~5,5 с).
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница, маршруты без изменений; два известных несмертельных Turbopack-предупреждения tracing `lib/app-db.ts:351` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **8/8 pass** (~5,57 с); `npm run test:e2e` — **1/1 pass** (~4,50 с, headless Chromium/Edge); `npm run test:runner` — **14/14 pass** с первого полного прогона (~10,03 с, реальный WSL2+bubblewrap; runner-код не менялся).
- Ручной CLI smoke во временном `APP_DATA_DIR`: пустая БД — `проверено 0 записей` и exit 0; после двух записей `writeAudit` — `проверено 2 записей` и exit 0; после прямой подмены `actor` в SQLite — exit 1 и `[AUDIT_CHAIN_ENTRY_HASH_MISMATCH] ... запись 1.`; временный каталог удалён.

### Ограничения
- Цепочка нешифрованная и без секретного ключа: она выявляет случайные и прямые изменения/удаления строк и рассинхронизацию head, но злоумышленник с правом записи в БД и знанием алгоритма может пересчитать всю цепочку и head. Внешнего якоря/подписи, защиты от отката БД к старому снимку и автоматического расписания проверки нет.
- `audit_log` по-прежнему хранится открытым текстом в SQLite (WAL и backup-копии также не шифруются по умолчанию); шифрования аудита, ключей/DPAPI, автоматической ротации/retention аудита нет. `prev_hash`/`entry_hash` не входят в `listAudit` и UI.
- Миграция v9 необратимо меняет схему: старые открытые backup-копии схемы v8 не пройдут проверку актуальной версии схемы при restore без отдельной миграции/обновления приложения. Старые записи получают хеши при первом открытии БД после обновления; если БД была изменена до миграции, это не обнаруживается.
- `npm run audit:verify` открывает БД через `openAppDatabase` (может применить неприменённые миграции и создать БД при отсутствии) и не является заменой резервному копированию. 1.0 Stable, OPS/EVAL и A01–A37 не заявлены; облачных сервисов и fallback нет.

## [0.9.1-release-gate-evidence-invariants-preview] — 2026-12-25 (исторический срез до хеш-цепочки audit_log)

### Добавлено
- `lib/release-gate.ts`: `evaluateReleaseGate` ужесточает проверку структуры доказательств ORC-04. `outputArtifactId` обязан соответствовать `qa_<64 lowercase hex>` (экспортирован `QUALITY_ARTIFACT_ID_RE`), `cwdFingerprint` — `sha256:<64 lowercase hex>`; интервал проверки должен быть канонической UTC-строкой `toISOString()` с миллисекундами, существующей датой и `endedAt >= startedAt`. Экспортированы `isCanonicalEvidenceTimestamp` и `isValidEvidenceInterval`. Один `outputArtifactId` у разных `checkId` (включая необязательную проверку) блокирует завершение; замечание ревью с `severity` вне `critical|major|minor`, `null` или пустым `evidence` блокирует. Прежние проверки snapshotHash/exitCode/required/PASS-ревью/ручной приёмки сохранены.
- `lib/quality/evidence.ts`: независимый серверный ревьюер переиспользует `QUALITY_ARTIFACT_ID_RE` и `isValidEvidenceInterval` для id артефакта и UTC-интервала в артефакте (некорректная/обратная дата или несуществующий день теперь дают расхождение). PASS по-прежнему возможен только при полном отсутствии расхождений.
- `tests/release-gate.test.ts`: фикстуры приведены к каноническим `qa_<sha256>`/`sha256:<sha256>`; добавлены 2 unit (ORC-04): отклонение произвольного/короткого/uppercase/с `../` id артефакта, неверного `cwdFingerprint`, неканонических/несуществующих/со смещением/обратных интервалов, общего артефакта у обязательной и необязательной проверок, недопустимой/`null`/отсутствующей `severity` и `null` замечания; отдельно проверены границы валидаторов времени.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/release-gate.test.ts tests/quality-evidence.test.ts tests/quality-harness.test.ts tests/orchestrator-gate.test.ts` — **27/27 pass**; `npm test` — **250/250 pass** (248 прежних + 2 новых, ~6,49 с).
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница, маршруты без изменений); `npm run test:integration` — **8/8 pass** (~5,55 с); `npm run test:e2e` — **1/1 pass** (~4,57 с, headless Chromium/Edge); `npm run test:runner` — **14/14 pass** с первого полного прогона (~9,85 с, реальный WSL2+bubblewrap; runner-код не менялся).

### Ограничения
- Это только структурные инварианты доказательств, а не смысловое/LLM-ревью ORC-02 и не приёмка 1.0. `evaluateReleaseGate` не читает артефакты с диска — независимый `reviewQualityEvidence` остаётся обязательным (production-handler `evaluation.verify-staging` его вызывает); прямой вызов `evaluateQualityVerification` доверяет переданным checks/artifacts.
- Форматы теперь обязательны для всех вызывающих: прежние тестовые/внешние доказательства с произвольными `outputArtifactId` или `cwdFingerprint` будут заблокированы; реальный harness уже формирует канонические значения. Время берётся из системных часов процесса, верхней границы/защиты от сдвига часов и подписи доказательств нет.
- Новых профилей runner, Node/npm в WSL, LLM-ревьюера, адаптивных ролей или включения опасных режимов нет; реально проверен только preview `python-unittest` в WSL2+bubblewrap. 1.0 Stable, ORC-02/03/04 в полном объёме и A01–A37 не заявлены; облачных сервисов и fallback нет.

## [0.9.1-eval-report-encryption-preview] — 2026-12-25 (исторический срез до строгих инвариантов доказательств release gate)

### Добавлено
- `lib/eval-report-crypto.ts`: opt-in шифрование отчётов EVAL-v1 без облака и новых зависимостей — AES-256-GCM + scrypt (N=32768, r=8, p=1, maxmem 64 МБ; случайные salt 16 байт, iv 12 байт, authTag 16 байт), AAD фиксирует формат `learn-harness-eval-report-encrypted/v1`. `normalizeEvalReportPassphrase` (12..1024 символа, не пробельная, без NUL; `EVAL_REPORT_PASSPHRASE_REQUIRED`/`EVAL_REPORT_PASSPHRASE_INVALID`), `encryptEvalReport`, `decryptEvalReport`, `EvalReportCryptoError`; строгий JSON-envelope `format`/`kdf{name,N,r,p,salt}`/`cipher{name,iv,authTag}`/`ciphertext` (канонический base64), манифест не подписан отдельно. Ошибки: `EVAL_REPORT_ENCRYPTION_FAILED`, `EVAL_REPORT_NOT_ENCRYPTED`, `EVAL_REPORT_INPUT_INVALID`, `EVAL_REPORT_DECRYPT_FAILED`, `EVAL_REPORT_OUTPUT_FAILED`; неверная фраза и повреждённый шифртекст/тег дают общий `EVAL_REPORT_DECRYPT_FAILED` без утечки секрета. Ключ обнуляется в `finally`.
- `lib/eval.ts` + `scripts/eval.ts`: `npm run eval -- … --encrypt`; фраза берётся только из `EVAL_REPORT_PASSPHRASE` и валидируется до чтения набора и запросов к Ollama. `writeEvalReport` с `passphrase` шифрует весь JSON-отчёт (включая сырые `response` при `--include-outputs`) в памяти и пишет эксклюзивно `wx` с `mode 0o600`; без `--encrypt` формат, имя и открытый JSON прежние, старые отчёты не мигрируются. Вывод предупреждает о зашифрованном отчёте/сырых ответах.
- `scripts/eval-decrypt.ts` (`npm run eval:decrypt -- <зашифрованный.json> [--output <файл.json>]`): локальная CLI-расшифровка, фраза из `EVAL_REPORT_PASSPHRASE`; читает только обычный файл до 32 MiB, проверяет envelope и что результат — валидный JSON, пишет открытый текст только в новый файл `wx`/`0600` (по умолчанию `<вход>.decrypted.json`), не перезаписывает вход/существующий output, печатает предупреждение об открытом тексте. `eval:prune` отчёты не расшифровывает и работает по имени/`mtime`.
- `tests/eval-report-encryption.test.ts` — 5 unit (EVAL-ENC-01…05): шифрованный отчёт не содержит `СЕКРЕТ_ОТВЕТА_МОДЕЛИ`/`schemaVersion`/`includeOutputs`, envelope с scrypt 32768/8/1 и случайными salt/iv, decrypt восстанавливает исходный JSON; неверная фраза/подмена шифртекста/authTag → `EVAL_REPORT_DECRYPT_FAILED`, неверный формат/KDF/лишние поля → `EVAL_REPORT_INPUT_INVALID`, открытый JSON → `EVAL_REPORT_NOT_ENCRYPTED`; невалидные фразы отклоняются до создания файлов, 12 и 1024 символа работают; без фразы открытый формат, существующий файл не перезаписывается (`EVAL_OUTPUT_FAILED`); CLI `eval:decrypt` с неверной/правильной фразой, `--output`, повторная запись → `EVAL_REPORT_OUTPUT_FAILED`.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/eval-report-encryption.test.ts` — **5/5 pass** (~2,12 с); `npm test` — **248/248 pass** (243 прежних + 5 новых, ~6,85 с).
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333`, `lib/workspace/staging.ts:217`); `npm run test:integration` — **8/8 pass** (~6,36 с); `npm run test:e2e` — **1/1 pass** (~5,24 с); `npm run test:runner` — **14/14 pass** с первого полного прогона (~10,89 с, реальный WSL2+bubblewrap; runner-код не менялся).
- Ручной CLI smoke с fake Ollama во временном `APP_DATA_DIR` (temp удалён): `eval --encrypt` без/с короткой фразой → exit 1 `EVAL_REPORT_PASSPHRASE_REQUIRED`/`EVAL_REPORT_PASSPHRASE_INVALID` и 0 запросов к Ollama; с фразой и `--include-outputs --encrypt` → exit 0, 12/12 успешных попыток, стандартный отчёт в `evals/` — шифрованный envelope без секретного ответа модели; `eval:decrypt` с неверной фразой → exit 1 `EVAL_REPORT_DECRYPT_FAILED` (output не создан), с правильной → exit 0, JSON с `includeOutputs:true`/4 кейсами/секретом, исходный шифртекст не изменён; `eval:prune --keep 1` оставил зашифрованный стандартный отчёт (найдено 1, кандидатов 0); временный каталог удалён.

### Ограничения
- Только opt-in шифрование файлов отчётов EVAL при явном `--encrypt`; без флага и старые отчёты остаются открытыми. Шифруются не ответы в памяти/на панели, не `audit_log`, не артефакты quality harness, не `backup`-копии и не embeddings.
- Нет DPAPI/Windows Credential Manager, защиты/ротации ключа и фразы, смены пароля, KMS и отдельной подписи JSON-envelope; фраза находится в `EVAL_REPORT_PASSPHRASE`/памяти процесса/оператора, минимальная длина 12 символов не калибрует scrypt под железо. GCM аутентифицирует шифртекст и AAD формата, но SHA-256/манифест не доказывают авторство.
- `eval:decrypt` создаёт открытый JSON в `APP_DATA_DIR`/по `--output`; автоматического удаления расшифрованного файла и защиты от копирования открытого текста нет. Лимит чтения 32 MiB; при аварийном завершении процесса временные/расшифрованные файлы могут остаться до ручной очистки (CLI пишет только итоговый output, промежуточные файлы не создаются).
- Нет автоматического расписания, UI/API-панели и ротации; `eval:prune` шифрованные отчёты не расшифровывает (имя/`mtime`), шифрование не влияет на retention; реальный Ollama не проверялся (unit + fake HTTP smoke). 1.0 Stable, OPS-01…04, EVAL-01…03 и A01–A37 не заявлены; облачных сервисов и fallback нет.


## [0.9.1-backup-encryption-preview] — 2026-12-25 (исторический срез до opt-in шифрования отчётов EVAL-v1)

### Добавлено
- `lib/backup.ts`: opt-in шифрование резервных копий SQLite без облака и новых зависимостей — AES-256-GCM + scrypt (N=32768, r=8, p=1, maxmem 64 МБ; случайные salt 16 байт, iv 12 байт, authTag 16 байт), формат манифеста `aes-256-gcm+scrypt/v1`. `CreateBackupOptions.passphrase`, `RestoreBackupOptions.passphrase`, `normalizePassphrase` (12..1024 символов, не пустая/пробельная, без NUL; `BACKUP_PASSPHRASE_INVALID`). Новые коды: `BACKUP_PASSPHRASE_REQUIRED`, `BACKUP_PASSPHRASE_INVALID`, `BACKUP_ENCRYPTION_FAILED`, `BACKUP_DECRYPT_FAILED`. Манифест хранит `encryption` (format/algorithm/kdf/N/r/p/salt/iv/authTag), `cipherSha256` и `cipherSizeBytes` шифртекста; `sha256`/`sizeBytes` по-прежнему относятся к исходному открытому SQLite. Все поля шифрования обязаны присутствовать вместе; `authTag`/salt/iv проверяются по длине. `createBackup` без `passphrase` сохраняет прежний открытый формат; с фразой шифрует временный файл (`wx`, режим 0600), удаляет открытый временный файл и переименовывает шифртекст в итоговый. `restoreBackup` автоопределяет `manifest.encryption`: требует `passphrase` (`BACKUP_PASSPHRASE_REQUIRED`), сверяет размер и `cipherSha256` шифртекста, расшифровывает во временный файл, сверяет размер/`sha256` расшифрованного файла, а временный файл и его SQLite sidecar-файлы удаляет в `finally`. При восстановлении зашифрованной копии страховая копия тоже шифруется. Ранее выявленная утечка temp sidecar-файлов (`-wal`/`-shm`, создаваемых `verifySqliteBackupFile` при открытии WAL-базы) устранена: `removeSqliteSidecars` вызывается после проверки временной копии и при очистке.
- `scripts/backup.ts`: `npm run db:backup -- [--keep N] [--encrypt]`; при `--encrypt` парольная фраза берётся из `BACKUP_PASSPHRASE` (отсутствие/пустота → ошибка `BACKUP_PASSPHRASE_INVALID` или `BACKUP_PASSPHRASE_REQUIRED`, exit 1), вывод печатает «Шифрование: aes-256-gcm+scrypt/v1 …» или «Шифрование: нет (открытая копия SQLite)». `npm run db:restore -- --confirm <файл>` передаёт `BACKUP_PASSPHRASE` при наличии и автоопределяет формат; без флага `--encrypt` копии открытые, как прежде.
- `tests/backup-encryption.test.ts` — 5 unit (BACKUP-ENC-01…05): шифрованная копия не начинается с SQLite header и не содержит открытых данных, восстанавливается с фразой, страховая копия зашифрована и восстанавливается отдельно; без/неверной фразы и подмена шифртекста отклоняются без изменения БД и без временных файлов; граничные длины/пробелы/NUL и слишком длинная фраза отклоняются до создания файлов, 12-символьная принимается; открытая копия и restore без фразы совместимы с прежним форматом; подмена authTag → `BACKUP_DECRYPT_FAILED`, неполные поля шифрования → `BACKUP_MANIFEST_INVALID`.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `node --import tsx --test tests/backup.test.ts tests/backup-encryption.test.ts` — **11/11 pass** (~1,62 с); `npm test` — **243/243 pass** (238 прежних + 5 новых, ~6,29 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass** (~6,04 с); `npm run test:e2e` — **1/1 pass** (~5,49 с, staging-поток в headless Chromium/Edge); `npm run test:runner` — **14/14 pass** с первого полного прогона (~10,41 с, реальный WSL2+bubblewrap; runner-код не менялся; флейков не было).
- Ручной CLI smoke во временном `APP_DATA_DIR` (temp-БД с одним чатом, temp удалён; реальные `data/`, `.env`, firewall владельца не затрагивались): `BACKUP_PASSPHRASE=... npm run db:backup -- --encrypt --keep 1` → exit 0, схема v8, размер 290816 байт, вывод `Шифрование: aes-256-gcm+scrypt/v1`, манифест с `encryption` (N=32768, r=8, p=1, salt/iv/authTag), `cipherSha256` совпал с SHA-256 файла, файл не начинается с `SQLite format` и не содержит валидного заголовка чата; restore с пустой `BACKUP_PASSPHRASE` → exit 1 `[BACKUP_PASSPHRASE_INVALID]`, с неверной → exit 1 `[BACKUP_DECRYPT_FAILED]`, с правильной → exit 0 (восстановлена схема v8, создана страховая копия); `db:backup --keep 1` без флага → exit 0, «Шифрование: нет (открытая копия SQLite)», retention удалил 2 старые зашифрованные копии (исходную и страховую), остался один открытый манифест; осиротевших `-wal`/`-shm`/`.tmp` — 0. В smoke не проверялся путь «переменная не задана вовсе» (даёт `BACKUP_PASSPHRASE_REQUIRED`, покрыто unit-тестом BACKUP-ENC-02).

### Ограничения
- Шифрование только opt-in для резервных копий SQLite: старые открытые копии и копии без `--encrypt` автоматически не шифруются и не мигрируют. Парольная фраза передаётся только через `BACKUP_PASSPHRASE`/`options.passphrase`; DPAPI/Windows Credential Manager, защита ключа, ротация ключа и смена фразы не реализованы. Страховая копия шифруется только при восстановлении зашифрованной копии.
- Шифруются только файлы копий SQLite; артефакты quality harness, отчёты EVAL, audit_log, embeddings, staging-копии и рабочие файлы остаются открытыми; TLS/облачных KMS нет. GCM защищает шифртекст и authTag, но JSON-манифест не подписан отдельно; проверка `sha256`/`cipherSha256` — целостность, не подпись. Восстановленный временный файл существует в `APP_DATA_DIR` на время restore и удаляется в `finally`; аварийное завершение процесса может оставить его до ручной очистки.
- Реальный DPAPI/Ollama/Windows-сервис не проверялись; автотесты и ручной smoke — только temp-файлы и fake/CLI. 1.0 Stable, OPS-01…04, полная приёмка A01–A37 не заявлены; облачных сервисов и небезопасного fallback нет.

## [0.9.1-ollama-model-capabilities-preview] (исторический срез до opt-in шифрования резервных копий) — 2026-12-25

### Добавлено
- `lib/ollama.ts`: `showOllamaModel` читает `POST /api/show` (`{model}`), возвращает нормализованный массив строк `capabilities` или `null`, если Ollama не прислал массив (по имени модели возможности не угадываются); не-2xx отклоняется с `Ollama /api/show вернул HTTP N`. `listOllamaModelsWithCapabilities` дополняет `/api/tags` возможностями каждой модели (не более 4 параллельных probe, таймаут 2,5 с), сохраняет порядок и при ошибке probe одной модели возвращает для неё `capabilities:null` и `capabilityError`, не теряя остальные. `assertCompletionModel` отклоняет установленную модель, если Ollama явно перечислил capabilities без `completion` (например embedding-only); при недоступном `/api/show` (404/сбой) чат не блокируется и совместимость считается неподтверждённой. `listOllamaModels`/`assertInstalledModel` получили опциональный `fetchImpl` для тестов, прежние сигнатуры совместимы.
- `app/api/models/route.ts`: `GET /api/models` отдаёт модели с `capabilities` и `capabilityError` (при недоступном `/api/tags` по-прежнему 503). `app/api/chat/route.ts`: проверка модели заменена на `assertCompletionModel` — embedding-only модель получает 400 до сохранения сообщения и до `/api/chat` Ollama.
- `app/_chat/types.ts`, `app/_chat/components/SettingsPanel.tsx`, `app/globals.css`: панель настроек показывает строку «Возможности (Ollama /api/show): …», предупреждает, если `completion` не заявлен (чат отклонит модель), и показывает «Возможности модели не определены… Чат не блокируется, совместимость не подтверждена» при `capabilityError`.
- `tests/ollama-capabilities.test.ts` — 5 unit (OLLAMA-CAPS-01…05): запрос `/api/show` и нормализация capabilities; отсутствующий/неверный список → `null`; HTTP-ошибка; список моделей сохраняет порядок и не теряет модели при сбое probe; чат отклоняет embedding-only, принимает `completion` и неизвестные возможности старого Ollama, отклоняет неустановленную модель. `tests/settings-context-scope.test.ts` — +2 SSR-теста (всего 6). `tests/integration/chat-context-http.test.ts`: fake Ollama отдаёт `/api/show`, проверяются `GET /api/models` с capabilities и отказ 400 embedding-only модели без обращения к `/api/chat` Ollama.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/ollama-capabilities.test.ts tests/settings-context-scope.test.ts` — **11/11 pass**; `npm test` — **238/238 pass** (231 прежний + 5 новых unit + 2 новых SSR, ~5,29 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass** (~5,95 с; реальный `next start`, fake Ollama); `npm run test:e2e` — **1/1 pass** (~5,49 с, staging-поток в headless Chromium/Edge).
- `npm run test:runner` — **14/14 pass** с первого полного прогона (~10,28 с, реальный WSL2+bubblewrap; runner-код в раунде не менялся; флейков в этом раунде не было).

### Ограничения
- Это локальный probe `/api/show`, а не полная матрица INT-01: проверяется только наличие `completion` для чата; tool calling, structured outputs, vision, thinking, контекстное окно и качество на железе не проверяются. Возможности не угадываются по имени модели и не берутся из облака.
- `/api/show` опрашивается на каждый `GET /api/models`; таймаут 2,5 с на модель, не более 4 параллельных probe, многие модели могут увеличить время ответа списка. `capabilityError` — текст ошибки локального запроса (без содержимого чата/файлов). Реальный Ollama в этом раунде не запускался: только unit с fake fetch и HTTP integration с fake Ollama; реальная embedding-only модель и версии Ollama без `capabilities` не проверялись на живом сервере.
- При недоступном `/api/show` chat не блокируется (совместимость со старым Ollama), поэтому неизвестные возможности не являются подтверждением поддержки; UI явно показывает предупреждение. 1.0 Stable, INT-01…04 и A01–A37 не заявлены; облачных сервисов и fallback нет.

## [0.9.1-readonly-sql-hardening-preview] (исторический срез до матрицы возможностей моделей Ollama) — 2026-12-25

### Добавлено
- `lib/db-readonly.ts` (`validateReadOnlySql`): статическая проверка SQL до отправки в MySQL усилена. Отклоняются: блокирующее чтение `FOR SHARE` (включая `NOWAIT`, `OF ... SKIP LOCKED` и варианты с переносами строк/однострочными комментариями между словами); присваивание пользовательской переменной `:=` в SELECT; NUL-байт в тексте запроса. В список опасных функций добавлены `RELEASE_ALL_LOCKS`, `WAIT_FOR_EXECUTED_GTID_SET`, `WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS` и известные UDF `SYS_EXEC`, `SYS_EVAL`, `SYS_GET`, `SYS_SET`. Распознавание комментария `--` приведено к поведению парсера MySQL: только ASCII-пробел или управляющий символ после `--`; токены после Unicode-пробела (NBSP и т. п.) больше не скрываются от фильтра. Строковые литералы и backtick-идентификаторы по-прежнему не анализируются как SQL, `SELECT 1--2` остаётся арифметикой.
- `tests/db-readonly.test.ts`: +3 unit-теста (всего 8): отклонение `FOR SHARE` в разных формах и `:=` при сохранении допустимых литералов и `SELECT 1--2`; отсутствие сокрытия токенов за `--` + NBSP и отказ на NUL; отклонение новых опасных функций/ожиданий при допустимых обычных SELECT-функциях.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `node --import tsx --test tests/db-readonly.test.ts` — **8/8 pass**; `npm test` — **231/231 pass** (228 прежних + 3 новых, ~8.97 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass** (~6.37 с; реальный `next start` и временные данные); `npm run test:e2e` — **1/1 pass** (~6.48 с, staging-поток в headless Chromium/Edge).
- `npm run test:runner`: первый полный прогон **13/14** — `SPIKE-001` в `tests/runner/wsl-sandbox.test.ts:84` получил `RUNNER_CANCELLED`; targeted `node --import tsx --test tests/runner/wsl-sandbox.test.ts` — **10/10 pass**, повторный полный прогон — **14/14 pass** (~6.35 с, реальный WSL2+bubblewrap; runner-код в раунде не менялся).

### Ограничения
- Это по-прежнему эвристический токенный фильтр, а не AST-парсер/allowlist функций и не полноценный диалектный анализатор MySQL 5.6/8.x: гарантии опираются на отдельного read-only пользователя MySQL и `SET SESSION TRANSACTION READ ONLY`; произвольные stored functions, UDF вне списка, права/грейнты и поведение конкретного сервера статически не проверяются.
- Реальный MySQL в этом раунде не запускался; новые запреты проверены unit-тестами валидатора. Серверная отмена запроса, маскирование, TLS, приёмка DB-01…05 и 1.0 Stable/A01–A37 не заявлены; облачных сервисов и fallback нет.

## [0.9.1-retention-delete-audit-preview] (исторический срез до усиления статической проверки read-only SQL) — 2026-12-25

### Добавлено
- `lib/retention-audit.ts`: `auditRetentionRun(db, event)` пишет в `audit_log` приложения результат ручного retention-прохода (включая `--dry-run`): actor `system:retention`, actions `retention.eval_prune` / `retention.quality_prune` / `retention.applies_prune`, target `eval-reports` / `quality-artifacts` / `apply-backups`, result `success` или `failure` при непустых `warnings`. В `details` только счётчики (`scanned`, `candidates`, `removedCount`, `skippedYoung`, `skippedApplied` для применений, `warningsCount`), базовые имена удалённых файлов (первые 100, `removedTruncated`) и предупреждения (первые 20, `warningsTruncated`); текст обрезается до 300 символов, путь каталога и содержимое файлов не сохраняются.
- `scripts/eval-reports.ts`, `scripts/quality-artifacts.ts`, `scripts/apply-backups.ts`: после файлового прохода вызывают `auditRetentionRun` с фактическими `scanned`/`candidates`/`removed`/`skippedYoung`/`warnings` (и `skippedApplied` для применений); в `USAGE` добавлено уведомление об аудите. `eval:prune` и `quality:prune` открывают (и при необходимости создают) БД приложения до начала очистки. Сбой записи аудита не откатывает уже выполненное удаление: CLI печатает «Внимание: retention выполнен, но запись аудита в audit_log не удалась.» и завершается с exit 1; при успехе печатает «Аудит retention: запись добавлена в audit_log (system:retention).».
- `tests/retention-audit.test.ts` — 3 unit (RETENTION-AUDIT-01…03): успешный `eval`-проход с точными `details` и отсутствием пути каталога; `quality` dry-run с предупреждением (`result:"failure"`, `removedCount:0`, `skippedYoung`, без `skippedApplied`); `apply-backups` с 105 удалёнными и 23 предупреждениями — обрезка имён до 100 и предупреждений до 20, `removedTruncated`/`warningsTruncated`, `skippedApplied:6`.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; targeted `tests/retention-audit.test.ts tests/eval-report-retention.test.ts tests/quality-artifact-retention.test.ts` — **13/13 pass**; `npm test` — **228/228 pass** (225 прежних + 3 новых, ~12.75 с).
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass** (~12.2 с); `npm run test:e2e` — **1/1 pass** (~11.68 с, staging-поток в headless Chromium/Edge).
- `npm run test:runner`: первый полный прогон **11/14** — `ORC-03` (`read-frozen-snapshot` → `status:"unknown"`, `exitCode:null`, `tests/runner/quality-harness.test.ts:70`), `TOOL-JOB/worker` (`sandbox.execute` → `TOOL_COMMAND_TIMEOUT`, `tests/runner/tool-job-runner.test.ts:157`), `SPIKE-001` (`RUNNER_TIMEOUT`, `tests/runner/wsl-sandbox.test.ts:84`); targeted `tests/runner/quality-harness.test.ts tests/runner/tool-job-runner.test.ts tests/runner/wsl-sandbox.test.ts` с `--test-concurrency=1` — **13/13 pass**; повторный полный прогон — **14/14 pass** (реальный WSL2+bubblewrap; runner-код в раунде не менялся).
- Ручной CLI smoke во временном `APP_DATA_DIR` (temp БД и три набора файлов удалены после проверки; реальные `data/` не затрагивались): `eval:prune --keep 1 --dry-run` — найдено 3/кандидатов 2/удалено 0, реальный проход удалил 2 старых отчёта и оставил свежий 48-часовой и `keep-me.txt`; `quality:prune --keep 1 --dry-run` — 3/2/0, реальный проход удалил 2 старых `qa_<sha>.json`; `applies:prune --dry-run` — найдено 0. Во временной БД появились 5 записей `audit_log` с actor `system:retention`, соответствующими action/target/result `success` и `details` (dryRun, scanned, candidates, removedCount, removedNames, skippedYoung, warningsCount). Реальный `applies:prune` без `--dry-run` в smoke не запускался; его обёртка и аудит покрыты unit-тестами.

### Ограничения
- Аудит удаления — best-effort запись в SQLite после файлового прохода, а не транзакция с файловой системой: сбой записи аудита не откатывает уже удалённые файлы и даёт exit 1 после возможного удаления; сбой/частичное удаление с `warnings` фиксируется как `result:"failure"`.
- `audit_log` (и его WAL/backup) хранится в plaintext без шифрования, retention и криптографической цепочки; аудит пишет базовые имена файлов (до 100) и предупреждения (до 20, до 300 символов), но не путь каталога и не содержимое файлов; автоматического расписания аудита/ротации нет.
- Аудит пишется и для dry-run; `eval:prune`/`quality:prune` открывают и при необходимости создают БД приложения до очистки, поэтому при недоступной БД удаление не начинается. Реальный `applies:prune` в smoke не проверялся; API/HTTP/UI-аудита и приёмки OPS-01…04 нет; 1.0 Stable и A01–A37 не заявлены.
## [0.9.1-db-preview-budget-audit-preview] (исторический срез до аудита удаления ручного retention) — 2026-12-25

### Добавлено
- `lib/db-guard.ts`: `createDbQueryBudget(limit=10)`, `consumeDbQueryBudget(budget)`, `fingerprintDbQuerySql(sql)`, `auditDbToolCall(db, event)`. Бюджет — не более 10 фактических попыток `db_query` на один запуск; отказ не увеличивает счётчик, у нового запуска свой бюджет; некорректный лимит → `RangeError("DB_QUERY_BUDGET_INVALID: ...")`. `fingerprintDbQuerySql` возвращает SHA-256 UTF-8 и длину строки, нестроковое значение трактует как пустое.
- `app/api/chat/route.ts`: серверный бюджет создан один раз на `runDatabaseAnswer` и общий для всех шагов; при исчерпании попытка не доходит до MySQL и возвращает модели `{error:"Превышен лимит 10 вызовов db_query на один ответ. Запрос не выполнен. Сформируй ответ по уже полученным данным.", code:"DB_QUERY_BUDGET_EXCEEDED"}`, после чего модель отвечает по уже полученным данным. Каждый вызов четырёх инструментов БД (`db_list_databases`, `db_list_tables`, `db_describe_table`, `db_query`) пишется в `audit_log` как `db.<tool>` с `actor:"system:db-preview"`, `target:"mysql-preview"`, `result:"success"|"failure"|"denied"`. В `details_json` — только `tool`, `outcome` (`ok`/`error`/`budget_exceeded`), `durationMs`, `server` (`local`/`remote`/`unset`), для `db_query` — `sqlSha256` и `sqlChars`, для успешного `db_query` — `returnedRows`/`truncated`; сырой SQL, литералы, имена, значения и текст ошибки MySQL не сохраняются. Запись аудита best-effort и не меняет результат уже выполненного SELECT.
- `lib/db-tools.ts`: описания инструментов и системный промпт убрали захардкоженные имена баз/серверов (доступность определяется через `db_list_databases`); добавлено правило ≤10 `db_query` на весь запуск включая ошибки, запрет повторять одну ошибку и указание отвечать по имеющимся данным при `DB_QUERY_BUDGET_EXCEEDED`.
- `tests/db-guard.test.ts` — 3 unit (DB-GUARD-01…03): бюджет 10/отказы/новый бюджет/некорректные значения; санитизированный аудит `db_query` (success/failure/denied, hash/длина, `durationMs`, `returnedRows`/`truncated`, отсутствие SQL/литералов/имён); метаданные не пишут SQL-поля, неизвестный инструмент отклоняется. `tests/integration/db-preview-budget-http.test.ts` — HTTP integration на реальном `next start` с `databaseMode:true`, `AI_DB_LOCAL_READONLY_PREVIEW=true`, fake Ollama и закрытым loopback-портом MySQL: 10 попыток доходят до выполнения и получают ошибку соединения, 11-я отклоняется `DB_QUERY_BUDGET_EXCEEDED`, модель получает 11 результатов и завершает ответ, в `audit_log` ровно 11 записей (10 `failure`, 1 `denied`) и нет SQL/литералов/имён/пароля.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; `npm test` — **225/225 pass** (222 прежних + 3 `tests/db-guard.test.ts`, ~11.5 с); targeted `tests/db-guard.test.ts` — 3/3.
- `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений, 21 страница; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **8/8 pass** (~9.3 с, включая новый DB HTTP-тест ~4.6 с); `npm run test:e2e` — **1/1 pass** (~9.4 с, staging-поток в headless Chromium/Edge).
- `npm run test:runner`: первый полный прогон **12/14** — `ORC-03` получил `status:"unknown"`/`exitCode:null` для `read-frozen-snapshot` (`tests/runner/quality-harness.test.ts:70`), `SPIKE-001` — `RUNNER_CANCELLED` (`tests/runner/wsl-sandbox.test.ts:84`); targeted `--test-concurrency=1 tests/runner/quality-harness.test.ts tests/runner/wsl-sandbox.test.ts` — **11/11 pass**, повторный полный — **14/14 pass** (~11.95 с, реальный WSL2+bubblewrap). Runner-код в раунде не менялся.

### Ограничения
- Только preview-режим за флагом `AI_DB_LOCAL_READONLY_PREVIEW` (loopback MySQL, read-only пользователь); реальный MySQL/MySQL 5.6 в раунде не запускался — интеграция использует закрытый порт, поэтому проверяет бюджет/аудит/отсутствие утечек, но не корректность SQL, диалекта или прав.
- Нет AST-диалекта, серверной отмены, маскирования, TLS и приёмки DB-01…05; серверный лимит относится только к `db_query` (метаданные не считаются), действует в рамках одного ответа и не заменяет серверные resource limits. Аудит — best-effort запись в локальный SQLite plaintext без шифрования/retention/криптоцепочки; сырой SQL в аудит не попадает. Успешный сквозной путь с реальным MySQL и A01–A37/1.0 Stable не заявлены.

## [0.9.1-orchestrator-completion-gate-preview] (исторический срез до серверного лимита/аудита MySQL preview) — 2026-12-25

### Добавлено
- `lib/orchestrator-gate.ts`: `evaluateOrchestrationCompletion(run)` → `{status:"completed"|"blocked", reasons:string[], blockingStage}`. `completed` только если все 6 этапов `ORCHESTRATION_STAGES` существуют и `done`, у `tester` есть ≥1 фактическая проверка без `timedOut` и с `exitCode===0`, последний `VERDICT` ревьюера (`summary` или `artifacts.reviewer` через `parseReviewVerdict`) равен `pass`, отчёт `release` непустой; иначе `blocked` с причинами и первым проблемным этапом.
- `lib/orchestrator.ts`: статус запуска расширен `blocked`; `app/_chat/format.ts`: подпись `RUN_STATUS_LABELS.blocked = "заблокирован проверками"`.
- `app/api/orchestrate/route.ts`: перед завершением вызывается gate; при `blocked` запуск получает статус `blocked`, `currentStage = blockingStage`, причина пишется в журнал и SSE-событие `status`; финальный ответ не сохраняется в чат и не переименовывает чат (`done.saved=false`). Повторный `POST` с `runId` по-прежнему 409 только для `completed`. Сам feature flag `orchestratorExecution` остаётся `false` — маршрут отвечает 403 `FEATURE_DISABLED`.
- `tests/orchestrator-gate.test.ts` — 5 unit (ORC-GATE-01…05: успех; проверки tester; вердикт reviewer; незавершённые/отсутствующие этапы; пустой отчёт release и подпись статуса). `tests/integration/auth-http.test.ts`: `POST /api/orchestrate` с валидной сессией и CSRF → 403 `FEATURE_DISABLED`.

### Проверки
- `npm run typecheck` / `npm run lint` — exit 0; `npm test` — **222/222 pass** (217 прежних + 5 новых, ~14,3 с); targeted 22/22 (gate, orchestrator, store, feature-flags).
- `npm run build` — exit 0 (Next.js 16.5.3, 21 страница, маршруты без изменений; два известных несмертельных Turbopack tracing warning `lib/app-db.ts:333`, `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **7/7 pass** (~6,9 с); `npm run test:e2e` — **1/1 pass** (~8,2 с, headless Edge/Chromium).
- `npm run test:runner`: первый полный прогон **12/14** — `ORC-03` получил `status:"unknown"`/`exitCode:null` для `read-frozen-snapshot` (`tests/runner/quality-harness.test.ts:70`), `SPIKE-001` — `RUNNER_CANCELLED` (`tests/runner/wsl-sandbox.test.ts:84`). Targeted `--test-concurrency=1 tests/runner/quality-harness.test.ts tests/runner/wsl-sandbox.test.ts` — **11/11 pass**, повторный полный — **14/14 pass** (реальный WSL2+bubblewrap). Runner-код в раунде не менялся.

### Ограничения
- Оркестратор остаётся выключенным; gate проверен unit-тестами и HTTP-отказом 403, успешный сквозной путь через UI/модель/инструменты не исполнялся.
- Gate работает только с legacy-полями: `tester.checks` (собираются из `run_command`, без snapshotHash/артефактов/cwdFingerprint), текстовым `VERDICT` модели и непустым отчётом `release`; независимого ревьюера, семантической проверки и структурированных доказательств нет. Host-код старого оркестратора остаётся в репозитории, но недоступен из-за feature flag.
- 1.0 Stable и приёмка A01–A37 не заявлены.

## [0.9.1-eval-report-retention-preview] (исторический срез до строгого gate завершения legacy-оркестратора) — 2026-12-25

### Добавлено
- `lib/eval-retention.ts` — ручной retention отчётов EVAL-v1 (OPS-03): `evalReportsDir(dataDir?)` возвращает `<resolveAppDataDir(dataDir)>/evals`; `EVAL_REPORT_NAME_PATTERN = /^eval_([a-z0-9][a-z0-9._-]{0,47})_(\d{8}T\d{9}Z)\.json$/`; `isEvalReportFileName(name)` дополнительно проверяет, что UTC-метка разбирается в реальную дату и совпадает с каноническим `toISOString`; `pruneEvalReports(dataDir?, {keep?, minAgeMs?, now?, dryRun?})` возвращает `{directory, scanned, candidates, removed, skippedYoung, warnings}`. Дефолты: `keep = 50` (1..1000), `minAgeMs = 24 часа` (0..30 дней), `now` — неотрицательное конечное число. Отсутствующий каталог не создаётся; symlink или файл вместо каталога → `EVAL_REPORT_DIR_INVALID`; неверные параметры → `EVAL_RETENTION_OPTIONS_INVALID`. Обрабатываются только обычные файлы со стандартным именем отчёта; кандидаты — старше `minAgeMs` и сверх `keep` самых свежих, перечисляются от старых к новым; `dryRun` ничего не удаляет; ошибки `lstat`/`unlink` попадают в `warnings`. Каталоги/ссылки с подходящим именем, `--output` с произвольным именем, посторонние файлы и файлы вне `evals` не затрагиваются.
- `scripts/eval-reports.ts` и script `eval:prune`: `npm run eval:prune -- [--keep N] [--dry-run]`; строгая проверка `--keep` (`/^\d+$/`), неизвестные аргументы → ошибка и usage, exit 1; печать каталога, числа найденных/кандидатов (с пометкой dry-run), удалённых, оставленных по возрасту, warnings; `EvalRetentionError` → `[КОД] message`. Каталог учитывает `APP_DATA_DIR`.
- `tests/eval-report-retention.test.ts` — 5 unit-тестов (отсутствующий каталог и дефолты; `keep=2`/dry-run/порядок старых кандидатов; `minAgeMs` и молодые отчёты сверх keep; посторонние/невалидные имена, каталог с валидным именем; неверные параметры и файл вместо каталога без удаления).

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; targeted `tests/eval-report-retention.test.ts` — 5/5 pass.
- `npm test` — **217/217 pass** (212 прежних + 5 новых, ~7.5 с); `npm run build` — exit 0 (Next.js 16.5.3, маршруты без изменений; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:333` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **7/7 pass** (~6.3 с); `npm run test:e2e` — **1/1 pass** (~8.95 с, staging-поток в headless Edge/Chromium); `npm run test:runner` — первый полный прогон **13/14** (разовый `RUNNER_CANCELLED` в `SPIKE-001: WSL2+bubblewrap self-test`, `tests/runner/wsl-sandbox.test.ts:84`; runner-код в этом раунде не менялся), targeted `tests/runner/wsl-sandbox.test.ts` — **10/10 pass**, повторный полный — **14/14 pass** (~6.5 с, реальный WSL2+bubblewrap).
- Ручной CLI smoke во временном `APP_DATA_DIR=.smoke-eval-report-data`: три старых отчёта (96/72/48 ч) и `keep-me.txt`; `npm run eval:prune -- --keep 1 --dry-run` — найдено 3, кандидатов 2, удалено 0, оставлено по возрасту 0; реальный `--keep 1` — удалено 2, остались самый свежий (48 ч) и `keep-me.txt`; временный каталог удалён.

### Ограничения
- Только ручная локальная CLI-команда, не HTTP/UI/модель. Только отчёты со стандартным именем в `<dataDir>/evals`; отчёты с явным `--output` вне каталога или под произвольным именем не покрыты, а отчёт с `--output` под стандартным именем внутри `evals` подпадает под правила. Удаление необратимо; автоматического расписания, шифрования, аудита удаления, проверки свободного места и предупреждения о `--include-outputs` (сырые ответы модели в plaintext) нет; `minAgeMs` не защищает старый отчёт параллельного длительного прогона. 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-eval-v1-preview] — 2026-12-25 (исторический срез до ручного retention отчётов EVAL-v1)

### Добавлено
- `lib/eval.ts` — локальный стенд EVAL-v1: строгая схема набора (`version:1`, 1..100 кейсов, `mustInclude` 1..10, `mustNotInclude` 0..10, уникальные id, запрет лишних полей/дублей/пересечения include-ignore) и `EVAL_DATASET_INVALID`; `scoreEvalResponse` — детерминированная регистронезависимая оценка подстрок без LLM-судьи; `runEval` — от 3 до 10 повторов (repeat-major порядок), отчёт с `attemptPassRate`, `allRepeatsPassRate`, стабильностью кейсов, `meanDurationMs`, `dataset.sha256`, `minPassRate`/`gatePassed`; сырой `response` попадает в отчёт только при `includeOutputs:true`; ошибки `EVAL_MODEL_FAILED` без утечки исходного текста; `assertLocalOllamaUrl` — только `http/https` на loopback без пути, query, hash и учётных данных, иначе `EVAL_OLLAMA_NOT_LOCAL`; `createOllamaEvalClient` — `POST /api/chat` с `stream:false`, `temperature:0`, system/user messages, таймаутом и проверкой формы ответа; `writeEvalReport` — эксклюзивная запись (`wx`) в `<APP_DATA_DIR>/evals` или явный путь, без перезаписи существующего файла.
- `scripts/eval.ts` и `package.json` script `eval`: `npm run eval -- --dataset <файл.json> [--model <имя>] [--repeats N] [--min-pass-rate 0..1] [--include-outputs] [--output <файл.json>]`; модель по умолчанию `OLLAMA_MODEL`/`qwen3:8b`, повторы по умолчанию 3; строгий разбор флагов, `--help`, проверка файла набора и локальности `OLLAMA_BASE_URL`; печать сводки и пути отчёта; exit `0` при успехе/без порога, `2` при `gatePassed:false`, `1` при ошибках `[КОД]`.
- `eval/datasets/basic-ru.v1.json` — демонстрационный набор из 4 кейсов (столица Франции, 17+25, время года после зимы, формула воды); не является утверждённым benchmark и не задаёт целевые метрики 1.0.
- `tests/eval.test.ts` — 7 unit-тестов (строгая валидация и семплы, скоринг, порядок повторов и метрики, `--include-outputs` и порог, неверные параметры/сбой генератора, loopback-only Ollama-клиент с fake HTTP-сервером, запись отчёта и отказ перезаписи).

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний (первый прогон нашёл два `no-explicit-any` в `tests/eval.test.ts:58` и `:59`; заменены локальным типом `MutableDataset`).
- `npm test` — **212/212 pass** (~6.45 с; 205 прежних + 7 `tests/eval.test.ts`, полный прогон до косметической правки типов теста; после неё targeted `tests/eval.test.ts` — 7/7 pass).
- Ручной CLI smoke с временным fake Ollama в `APP_DATA_DIR=.smoke-eval-data`: `--dataset eval/datasets/basic-ru.v1.json --repeats 3 --min-pass-rate 0.8` на модели `fake-eval` — 12/12 (100%), 4/4 кейса со всеми успешными повторами, 4/4 стабильных, `gatePassed:true`, exit 0; на `fake-fail` (ответ «IDK») с `--min-pass-rate 0.1` — 0/12 (0%), 4/4 стабильных (все fail), `gatePassed:false`, exit 2. В обоих отчётах `includeOutputs:false`, поля `response` нет; временный каталог, файл порта и fake-сервер удалены.
- Финальная перепроверка на коде раунда (после всех правок): `npm run typecheck` — exit 0; `npm run lint` — exit 0; `npm test` — **212/212 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, маршруты без изменений; два известных несмертельных Turbopack-предупреждения tracing `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **7/7 pass**; `npm run test:e2e` — **1/1 pass** (staging-поток в headless Edge/Chromium). `npm run test:runner`: первый полный прогон в этом раунде дал **11/14** — три таймаута окружающей среды/WSL (`ORC-03: ... read-frozen-snapshot` получил `status:"unknown"`, `exitCode:null` при успевшей пройти `python-unittest`; `TOOL-JOB/worker ... sandbox.execute` → `TOOL_COMMAND_TIMEOUT`; `SPIKE-001 ... self-test` → `RUNNER_TIMEOUT`), runner-код в раунде не менялся; немедленный повторный полный `npm run test:runner` — **14/14 pass** (~11,0 с, реальный WSL2+bubblewrap).

### Ограничения
- Целевые метрики EVAL-v1 (минимальная доля успешных попыток, стабильность, требования к корпусу) не утверждены владельцем; демонстрационный набор из 4 кейсов — не benchmark и не приёмка A01–A37. Реальный прогон на модели Ollama не выполнялся — только fake fetch/HTTP-сервер; облачных провайдеров и автоматической загрузки модели нет.
- Оценка детерминированная по подстрокам, без LLM-судьи и без смысловой проверки; произвольные инструкции/инъекции в ответе не оцениваются. Отчёты лежат в открытом виде в `<dataDir>/evals`, без шифрования, автоматического retention и аудита; `--include-outputs` сохраняет сырые ответы модели в plaintext. Запуск только как локальная CLI-команда оператора, API/UI/панели оценки нет; `npm run test:runner`/E2E не перепроверялись в этом раунде. 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-chat-hybrid-knowledge-preview] — 2026-12-25 (исторический срез до локального стенда EVAL-v1)

### Добавлено
- `lib/chat-context.ts`: `ChatKnowledgeMode = "lexical" | "hybrid"`, `retrieval:{embeddingModel,queryEmbedding}` в `ChatContextOptions`; `buildChatContextAsync(db, options, deps)` — в обычном чате `knowledgeMode:"hybrid"` при `useKnowledge:true` локально получает эмбеддинг запроса (до `MAX_CHAT_EMBEDDING_QUERY_CHARS=4000` символов) через `embedKnowledgeTexts` и передаёт его в `searchKnowledge`; лексический режим и `useKnowledge:false` не обращаются к `/api/embed`. Модель берётся только из `KNOWLEDGE_EMBEDDING_MODEL` (или `deps.model` для тестов); без модели — `KNOWLEDGE_EMBEDDING_UNAVAILABLE` (`503`), ошибка/некорректный ответ Ollama — `KNOWLEDGE_EMBEDDING_FAILED` (`503`) без тихого перехода на лексику. Запрос без FTS5-токенов не вызывает эмбеддинг и даёт пустой контекст. Область `global/project` и исключение sensitive/proposed/чужих проектов проверяются до сетевого вызова. `ChatContextInfo` теперь содержит `knowledgeMode` и `knowledgeModel`; SSE-событие `context` их возвращает.
- `app/api/chat/route.ts`: поле `knowledgeMode` (`lexical` по умолчанию), `400` при `hybrid` без `useKnowledge` или с `agentMode`/`databaseMode`; ошибки `ChatContextError` → `400`, `KnowledgeError` → `knowledgeErrorResponse` (`503` для недоступности/сбоя эмбеддингов); контекст строится до `addMessage`, поэтому при ошибке сообщение пользователя не сохраняется и чат Ollama не вызывается.
- UI: в `SettingsPanel.tsx`/`page.tsx` добавлен выбор «Режим поиска знаний в чате» («Лексический (FTS5)»/«Гибридный (FTS5 + локальные эмбеддинги)»); режим недоступен без знаний, при стриминге и в режимах разработчика/базы данных; при гибриде показывается предупреждение о зависимости от локального Ollama и `KNOWLEDGE_EMBEDDING_MODEL`, без тихой подмены. В SSE-статусе контекста отображается выбранный режим.
- Тесты: `tests/chat-context-hybrid.test.ts` — 6 unit с реальной временной SQLite (`buildChatContextAsync` + fake fetch): лексика не вызывает сеть; hybrid в глобальной области добавляет семантический фрагмент без лексического совпадения; hybrid в проектной области не смешивает чужие проекты и sensitive; без модели — `KNOWLEDGE_EMBEDDING_UNAVAILABLE` и ноль вызовов; ошибка `/api/embed` — `KNOWLEDGE_EMBEDDING_FAILED` без понижения; невалидный `projectId` отклоняется до эмбеддинга. В `tests/settings-context-scope.test.ts` добавлен 4-й SSR-тест выбора режима и предупреждения. В `tests/integration/chat-context-http.test.ts` добавлены проверки с реальным `next start` и fake Ollama `/api/embed`: `400` на невалидные сочетания без сети и без чата; успешный hybrid с `{model:"fake-embed",input:["квантовый"]}`, SSE `knowledgeMode:"hybrid"`, `knowledgeModel`, двумя citations (лексической и семантической) и обоими маркерами в system prompt без sensitive; при `503` fake Ollama — `503 KNOWLEDGE_EMBEDDING_FAILED`, отсутствие вызова чата и сохранённого пользовательского сообщения (сверка `GET /api/chats/:id`).

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний.
- `npm test` — **205/205 pass** (~8.7 с); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, маршруты без изменений; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **7/7 pass** (~6.2 с); `npm run test:e2e` — **1/1 pass** (~5.2 с, staging-поток в headless Edge/Chromium); `npm run test:runner` — первый полный прогон дал **13/14** (разовый `RUNNER_CANCELLED` в `SPIKE-001: WSL2+bubblewrap self-test`, `tests/runner/wsl-sandbox.test.ts:84`; runner-код в этом раунде не менялся), targeted `tests/runner/wsl-sandbox.test.ts` — **10/10 pass**, повторный полный — **14/14 pass** (~7.4 с, реальный WSL2+bubblewrap).
- Ручной smoke с реальной моделью Ollama не выполнялся: контракт `/api/embed` проверен fake fetch в unit и fake Ollama-сервером в HTTP-интеграции.

### Ограничения
- Гибридный режим в обычном чате доступен только при явно заданном `KNOWLEDGE_EMBEDDING_MODEL`; облачных провайдеров и автоматической загрузки модели нет. Запрос для эмбеддинга обрезается до 4000 символов, FTS5-токены строятся из полного запроса; запрос без слов не вызывает эмбеддинг. Семантический LLM-реранкер, ANN-индекс, OCR сканов и эмбеддинги в режимах разработчика/базы данных не реализованы; семантические кандидаты ограничены последними 1000 chunks выбранной модели, векторы хранятся в SQLite в открытом виде.
- В гибридном чате при ошибке сервиса эмбеддингов запрос завершается `503` и не сохраняется, но при запросе без `chatId` строка пустого чата может быть создана до проверки контекста. Браузерного E2E для чата и гибридного режима нет. 1.0 Stable и приёмка A01–A37 не заявлены.

## [0.9.1-knowledge-embeddings-hybrid-preview] — 2026-12-25 (исторический срез до гибридного режима знаний в обычном чате)

### Добавлено
- Миграция v8 в `lib/app-db.ts`: таблица `knowledge_chunk_embeddings` (`chunk_id` PRIMARY KEY с `ON DELETE CASCADE`, `model`, `dims`, `vector_json`, `created_at`) и индекс по модели/размерности. Миграция аддитивна; `tests/auth.test.ts` обновлён на `user_version=8` и 8 записей `schema_migrations`.
- `lib/knowledge.ts`: коды `KNOWLEDGE_EMBEDDING_UNAVAILABLE` и `KNOWLEDGE_EMBEDDING_FAILED`; строгая проверка пары `embeddingModel`/`embeddingVectors` (модель 1..200 без NUL, 1..4096 конечных чисел одинаковой размерности); `ingestKnowledgeText` сохраняет векторы в той же транзакции, что chunks/версию, проверяет unchanged с учётом актуальных embeddings и создаёт новую версию при смене модели/размерности; `searchKnowledge` в гибридном режиме объединяет до 50 лексических и до 1000 семантических кандидатов (embeddings той же модели/размерности, косинус ≥ `0.2`) через RRF (`k=60`), сохраняя все фильтры scope/sensitivity/version/status; экспортированы `cosineSimilarity` и константы гибридного поиска.
- `lib/knowledge-embeddings.ts`: `getKnowledgeEmbeddingModel` (только env `KNOWLEDGE_EMBEDDING_MODEL`, пусто — режим выключен), `embedKnowledgeTexts` (локальный Ollama `POST /api/embed`, батчи по 32, не более 2000 фрагментов, таймаут 60 с, проверка размерности/чисел, ошибки без текста документов) и `prepareKnowledgeEmbeddingFields`.
- `/api/knowledge`: `mode=lexical|hybrid` для GET-поиска (по умолчанию `lexical`; неверный режим → `400 KNOWLEDGE_QUERY_INVALID`; `q` в hybrid до 4000 символов); hybrid без модели → `503 KNOWLEDGE_EMBEDDING_UNAVAILABLE`, сбой Ollama → `503 KNOWLEDGE_EMBEDDING_FAILED`, ответ содержит `retrieval` с моделью и параметрами RRF. POST `/api/knowledge` и `POST /api/knowledge/import` при настроенной модели вычисляют и сохраняют embeddings; клиентские поля векторов не принимаются.
- UI панели «Память и знания» (`MemoryKnowledgeBoard.tsx`): переключатель «Режим поиска» («Лексический (FTS5)» / «Гибридный (FTS5 + локальные embeddings)»), передача `mode=hybrid` в GET-поиск, пояснение про `KNOWLEDGE_EMBEDDING_MODEL` и отсутствие тихой подмены. Исправлена устаревшая заметка панели об области контекста чата.
- Тесты: `tests/knowledge-embeddings.test.ts` (4 unit: сохранение/поиск/изоляция scope и sensitivity/каскад; строгая проверка, unchanged и смена модели; косинус/RRF; fake fetch `/api/embed` с батчированием и отказом без утечки), интеграционный `tests/integration/knowledge-embeddings-http.test.ts` с реальным `next start` и fake Ollama `/api/embed` (503 без модели, 400 на неверный режим, импорт с embeddings, unchanged-повтор, семантический поиск без лексического совпадения, ошибка 503 без утечки, работа лексического режима), расширенный SSR-тест `tests/memory-board-render.test.ts`; `.env.example` дополнен комментарием `KNOWLEDGE_EMBEDDING_MODEL`.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний.
- `npm test` — **198/198 pass** (~5.2 с); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, те же два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **7/7 pass** (~5.6 с); `npm run test:runner` — **14/14 pass** (~11.0 с, реальный WSL2+bubblewrap); `npm run test:e2e` — **1/1 pass** (~6.7 с, staging-поток в headless Edge/Chromium).
- Ручной smoke с реальной моделью Ollama не выполнялся: сетевой контракт `/api/embed` проверен unit-тестом с fake fetch и HTTP-интеграцией с fake Ollama-сервером.

### Ограничения
- Гибридный поиск включается только серверной переменной `KNOWLEDGE_EMBEDDING_MODEL`; облачных провайдеров и автоматической загрузки модели нет. Обычный чат/контекст (`useKnowledge`) по-прежнему использует лексический поиск; семантические эмбеддинги туда не подключены. Семантический LLM-реранкер, ANN-индекс и OCR не реализованы; семантические кандидаты ограничены последними 1000 chunks выбранной модели.
- Векторы и модель хранятся в SQLite в открытом виде и не шифруются; `KNOWLEDGE_EMBEDDING_MODEL` не является секретом, но задаётся только на сервере. Импорт с настроенной моделью пересчитывает эмбеддинги даже для неизменного повтора (до проверки `unchanged`), хотя новая версия и дубликаты не создаются. Реальный Ollama `/api/embed` с конкретной embedding-моделью не проверялся; тесты используют fake-сервер. Браузерного E2E панели знаний нет. 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-knowledge-file-import-preview] — 2026-12-25 (исторический срез до локальных embeddings и гибридного поиска)

### Добавлено
- `lib/knowledge-file-import.ts` — локальный импорт файлов знаний: `text` (TXT, MD/Markdown, CSV/TSV, JSON/JSONL, LOG, исходный код и конфиги; UTF-8 без NUL), `docx` (`mammoth.extractRawText`), `xlsx` (`read-excel-file`, все листы в TSV) и `pdf` (`pdf-parse`, извлекаемый текстовый слой). Строгий `parseKnowledgeFileImportBody` принимает только `scope`, `projectId`, `displayName`, `sensitivity`, `explicitSensitive`, `filename`, `contentBase64`; имя файла — basename без `/`, `\`, управляющих символов и ведущих/хвостовых пробелов. Лимиты: файл ≤ 1 500 000 байт, base64 ≤ 2 000 000 символов, извлечённый текст ≤ 1 500 000 символов, `filename` ≤ 255, `displayName` ≤ 300. `Detect`/`extractKnowledgeFile` не исполняют макросы, формулы и ссылки; PDF/DOCX/XLSX проверяются по сигнатуре, ошибки парсинга нормализуются в `KNOWLEDGE_PARSE_FAILED` без утечки деталей. Новые коды: `KNOWLEDGE_UNSUPPORTED_FORMAT` (415), `KNOWLEDGE_FILE_TOO_LARGE` (413), `KNOWLEDGE_PARSE_FAILED` (422); версии парсеров `text-v1`, `docx-v1`, `xlsx-v1`, `pdf-v1`.
- `POST /api/knowledge/import` — защищённый маршрут (сессия, CSRF/Origin, `readLimitedJson` до 2,2 МБ): декодирует base64, извлекает текст, вызывает `ingestKnowledgeText` с версионированным `sourceId` `file_<32hex>` и `localPath` `upload://<id>/<filename>`, возвращает 201 при новом источнике или 200 при идемпотентном повторе с `{result, imported:{filename,format,parserVersion,bytes,extractedChars}}`; `Cache-Control: no-store`. Чувствительные файлы требуют `explicitSensitive:true` (409), project scope валидируется существующим API.
- UI панели «Память и знания»: поле выбора локального файла с `accept` для текстовых форматов, `.docx`, `.xlsx`, `.pdf`, отображение имени/размера и кнопка «Убрать файл»; выбор файла подставляет имя источника и отправляет multipart-free JSON с base64 через `/api/knowledge/import`. Вкладка «Импорт текста в знания» принимает `initialTab` (для SSR-проверки). В `next.config.ts` добавлено `serverExternalPackages: ["pdf-parse","mammoth","read-excel-file"]`, чтобы в production-сборке парсеры находили свои worker/assets.
- Зависимости: `mammoth@1.13.1`, `read-excel-file@9.3.32`, `pdf-parse@2.4.5` (уже транзитивный `jszip`).
- Тесты: `tests/knowledge-file-import.test.ts` (3 unit + фикстуры DOCX/XLSX/PDF в `tests/helpers/knowledge-files.ts`), второй SSR-тест в `tests/memory-board-render.test.ts`, HTTP-сценарии в `tests/integration/knowledge-memory-http.test.ts` (401/403/400/415, TXT/DOCX/XLSX/PDF, project scope, sensitive 409, поиск по извлечённым словам, `upload://` в детали источника).

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний.
- `npm test` — **194/194 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, новый маршрут `ƒ /api/knowledge/import`; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap); `npm run test:e2e` — **1/1 pass** (staging-поток в headless Edge/Chromium).

### Ограничения
- Поддержаны только перечисленные форматы и текстовый слой PDF; OCR сканов/изображений, старых `.doc`/`.xls`, таблиц с формулами как вычислений, макросов VBA и внешних ссылок нет. Парсеры работают в процессе приложения без sandbox-изоляции; входные/выходные лимиты не являются полноценной защитой от ZIP-бомб и ресурсоёмких документов. Импорт доступен только владельцу через UI/API, не модели; embeddings/hybrid-поиск, семантический rerank и автоматическая привязка проекта не реализованы. 1.0 Stable и приёмка A01–A37 не заявлены.

## [0.9.1-browser-e2e-preview] — 2026-12-25 (исторический срез до импорта файлов)

### Добавлено
- `devDependencies.playwright-core` (`^1.66.1`) и команда `npm run test:e2e` (`node --import tsx --test tests/e2e/*.test.ts`). Новый браузерный E2E использует установленный системный Chromium/Chrome/Edge в headless-режиме (путь можно задать `E2E_BROWSER_PATH`), не скачивает браузер и не требует Ollama, MySQL или рабочего runner-backend.
- `tests/e2e/staging-browser.e2e.test.ts` — один сквозной сценарий в реальном браузере. Тест требует production-сборку `npm run build`, сам поднимает `next start` на временном loopback-порту, отдельный worker и временные `APP_DATA_DIR`/рабочую область с `ALLOW_PRIVATE_LAN=false`, `ALLOW_HOST_EXECUTION=false`, затем удаляет их. Сценарий: настройка владельца через UI → панель «Staging» → создание staging-копии → запись UTF-8 файла `notes/a.txt` в копию → diff и неизменность файла на диске → запрос prepare-согласования → появление pending в панели → «Согласования» → «Разрешить» (файл всё ещё не изменён) → возврат в «Staging» → «Применить изменения» → ожидание worker до кнопки отката → проверка изменённого файла на диске и `status:"consumed"` единственного approval через `GET /api/approvals` → «Откатить применение» → восстановление файла и редактора → «Отменить staging» → проверка подтверждений `window.confirm`, отсутствия `pageerror` → выход владельца → повторный вход через UI. При ошибке печатаются URL и последние логи server/worker.
- Документация: README описывает `npm run test:e2e`, требования (`npm run build` и системный браузер), покрытый маршрут и ограничения; `docs/SECURITY.md` и `docs/STAGE-0.md` уточняют, что отдельный браузерный E2E появился для staging-потока, но не заменяет приёмку A01–A37.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний.
- `npm run test:e2e` — **1/1 pass** (~4.7 с), браузер Edge/Chromium в headless-режиме против production-сборки; повторён на итоговой сборке.
- `npm test` — **190/190 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, те же два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap).

### Ограничения
- Покрыт один desktop-сценарий (staging → prepare → allow → apply → rollback → discard → logout/login) в Chromium-совместимом браузере. Нет Firefox/WebKit, мобильного вида, проверки доступности, сетевых обрывов, одновременных вкладок, отдельного E2E отзыва/отказа согласований, панели «Память и знания», чата, очереди, восстановления backup и других сценариев. `window.confirm` принимается автоматически; тест не проверяет нажатие «Отмена».
- E2E не является приёмкой A01–A37 и не устраняет внешние и платформенные блокеры 1.0 (MySQL 5.6, TLS/phone/LAN, оборудование, содержательные quality-профили, RAG-парсеры/embeddings, шифрование, CI/release manifest). 1.0 Stable не заявлена.

## [0.9.1-apply-backup-retention-preview] — 2026-12-25 (исторический срез до браузерного E2E)

### Добавлено
- `lib/workspace/apply-retention.ts` — ручной retention backup-копий уже откатанных применений staging в `<dataDir>/applies` (учитывается `APP_DATA_DIR` через путь открытой БД): `applyBackupsDir(dataDir?)`, `pruneApplyBackups(db, options)`, типы `PruneApplyBackupsOptions`/`PruneApplyBackupsResult`, `ApplyRetentionError` с кодами `APPLY_RETENTION_OPTIONS_INVALID`, `APPLY_RETENTION_DIR_INVALID`, `APPLY_RETENTION_FAILED`. Обрабатываются только строки `workspace_applies.status='rolled_back'` с корректным UUID-именем и существующим обычным каталогом `<applies>/<uuid>/backup`; активные `applied`, неизвестные каталоги, не-UUID id, файлы/ссылки и посторонние файлы внутри `<applies>/<uuid>` не затрагиваются. `keep` по умолчанию 20 (1..1000), `minAgeMs` по умолчанию 1 час (0..30 дней) по `rolled_back_at`, `now` — для детерминированных проверок. Удаляются только старые сверх `keep` и не младше `minAgeMs`; `candidates` перечисляются от старых к новым, `dryRun` ничего не удаляет, `skippedYoung`, `skippedApplied` и `warnings` возвращаются в результате. Отсутствующий каталог не создаётся; файл вместо каталога `applies` отклоняется; ошибки удаления/чтения попадают в `warnings`; пустой `<applies>/<uuid>` удаляется только после успешного удаления `backup`, при посторонних файлах остаётся. Повторный откат уже откатанного применения остаётся идемпотентным чтением статуса и файлы не меняет.
- CLI `scripts/apply-backups.ts` и команда `npm run applies:prune -- [--keep N] [--dry-run]`: открывает БД (`APP_DATA_DIR`), печатает каталог, число найденных откатанных копий, кандидатов (от старых к новым), удалённых, пропущенных по возрасту и сохранённых активных; при ошибке домена выводит `[КОД] сообщение` и завершается с exit 1.
- Тесты `tests/apply-backup-retention.test.ts` — 5 unit: отсутствие каталога не создаёт его; `keep=2` из 5 `rolled_back` оставляет два самых свежих, перечисляет кандидатов от старых к новым, `dryRun` ничего не удаляет, реальный запуск удаляет лишние backup-копии, сохраняя `applied`, неизвестный UUID-каталог и посторонние файлы; `minAgeMs` защищает молодые копии даже сверх `keep`, при `minAgeMs=0` удаляются; небезопасные id, файл/ссылка вместо backup, непустые каталоги применений не ломают проход и дают предупреждения; неверные `keep`/`minAgeMs`/`now` и файл вместо каталога отклоняются до удаления.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **190/190 pass** (185 прежних + 5 apply-backup-retention, 0 fail); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, маршруты без изменений; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **6/6 pass** (откат/конфликт staging по-прежнему зелёный). `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap). Первый полный прогон runner дал **13/14**: разовый `RUNNER_CANCELLED` в self-test `tests/runner/wsl-sandbox.test.ts:84` (`runner-код в этом раунде не менялся`); targeted-прогон `tests/runner/wsl-sandbox.test.ts` — 10/10, повторный полный — 14/14.
- Ручной CLI smoke во временном `APP_DATA_DIR`: три `rolled_back` копии возраста 3/2/1 ч и одна `applied`; `npm run applies:prune -- --keep 1 --dry-run` нашёл 3, выбрал 2 кандидата и ничего не удалил; реальный запуск с `--keep 1` удалил 2 старые backup-копии, оставив часовой `rolled_back` и `applied`; временный каталог удалён.

### Ограничения
- Очистка только ручная через локальный CLI, не HTTP/UI и не действие модели; автоматического расписания, ротации по времени, шифрования, аудита удаления и проверки свободного места нет. Удаление необратимо; `minAgeMs` защищает только молодые копии, а не backup применения, откатанного параллельно дольше порога. Активные `applied`, журналы, задания, staging-копии и прочие данные не покрыты retention.
- 1.0 Stable, A01–A37, браузерный E2E и приёмка OPS-01…04 не заявлены.

## [0.9.1-quality-artifact-retention-preview] — 2026-12-25 (исторический срез до retention backup-копий применений staging)

### Добавлено
- `lib/quality/artifact-retention.ts` — ручной retention артефактов quality harness в `<dataDir>/quality-artifacts` (учитывает `APP_DATA_DIR`): `qualityArtifactsDir(dataDir?)`, `pruneQualityArtifacts(dataDir?, options)`, типы `PruneQualityArtifactsOptions`/`PruneQualityArtifactsResult`, коды `QualityRetentionError` (`QUALITY_RETENTION_OPTIONS_INVALID`, `QUALITY_ARTIFACT_DIR_INVALID`, `QUALITY_RETENTION_FAILED`). Обрабатываются только обычные файлы с именем `qa_<64hex>.json`; `keep` по умолчанию 100 (1..1000), `minAgeMs` по умолчанию 1 час (0..30 дней), `now` для детерминированных проверок. Удаляются только старые сверх `keep` и не младше `minAgeMs`; `dryRun` возвращает кандидатов без удаления; отсутствующий каталог не создаётся; файл вместо каталога отклоняется; посторонние имена, каталоги и ссылки не затрагиваются; ошибки ФС попадают в `warnings`.
- CLI `scripts/quality-artifacts.ts` и команда `npm run quality:prune -- [--keep N] [--dry-run]`: печатает каталог, число найденных артефактов, кандидатов (от старых к новым), удалённых и пропущенных по возрасту; при ошибке домена выводит `[КОД] сообщение` и завершается с exit 1.
- Тесты `tests/quality-artifact-retention.test.ts` — 5 unit: отсутствие каталога не создаёт его; `keep=2` из 5 артефактов оставляет два самых свежих, перечисляет кандидатов от старых к новым, `dryRun` ничего не удаляет, реальный запуск удаляет лишние; файлы моложе `minAgeMs` не удаляются даже сверх `keep`, при `minAgeMs=0` удаляются; посторонние файлы/каталог с валидным именем/неполные и uppercase-имена не затрагиваются; неверные `keep`/`minAgeMs`/`now` и файл вместо каталога отклоняются до удаления.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **185/185 pass** (180 прежних + 5 quality-artifact-retention, 0 fail); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`).
- `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap). Первый полный прогон runner дал разовый `RUNNER_CANCELLED` в self-test `tests/runner/wsl-sandbox.test.ts:84`; targeted-прогон WSL self-test — 10/10, повторный полный — 14/14.
- Ручной CLI smoke во временном `APP_DATA_DIR`: `npm run quality:prune -- --keep 1 --dry-run` нашёл 3 артефакта и 2 кандидата, ничего не удалил; реальный запуск удалил 2 старых `qa_<sha>.json`, оставив самый свежий и посторонний `keep-me.txt`; временный каталог удалён.

### Ограничения
- Очистка только ручная через локальный CLI, не HTTP/UI и не действие модели; автоматического расписания, ротации по времени, шифрования, аудита удаления и проверки свободного места нет. Удаление необратимо; `minAgeMs` защищает только молодые файлы, а не артефакт параллельного worker старше порога. Посторонние файлы, ссылки и каталоги, а также валидные имена, не попавшие под условия, остаются на диске.
- 1.0 Stable и A01–A37 не заявлены; браузерный E2E и приёмка OPS-01…04 по-прежнему отсутствуют.

## [0.9.1-approval-revoke-preview] — 2026-12-25

### Добавлено
- `lib/approvals.ts` — `revokeApprovalByOwner(db, {approvalId, sessionId, expectedVersion, expectedBindingHash, now?})` и `RevokeApprovalInput`. Отзыв доступен только владельцу и только для `pending`/`approved` с неистёкшим сроком; проверяются `version` и `bindingHash`. Операция выполняется в `IMMEDIATE`-транзакции, переводит запись в `revoked`, увеличивает версию, фиксирует `resolved_at`/`resolved_by` (`session:<owner>`) и пишет аудит `approval.revoked` с причиной `owner:revoked`. Системный `revokeApproval` не изменён.
- `app/api/approvals/[id]/revoke/route.ts` — `POST`, требует сессию, `Origin` и `x-csrf-token`; тело ограничено 4 КБ и строго `{version, bindingHash}` (иначе `422 APPROVAL_REQUEST_INVALID`). Успех — `200 {approval}` с `Cache-Control: no-store`; истёкшее/терминальное/изменённое согласование — `409` (`APPROVAL_EXPIRED`, `CONCURRENT_APPROVAL_UPDATE`, `APPROVAL_BINDING_MISMATCH`, `APPROVAL_REVOKED`, `APPROVAL_ALREADY_CONSUMED` и др.), чужая сессия — `403 APPROVAL_SESSION_MISMATCH`, отсутствие — `404`.
- Отзыв и `consumeApproval` сериализуются `IMMEDIATE`-транзакцией: либо исполнитель уже погасил approval, либо отзыв побеждает, и погашение получает `APPROVAL_REVOKED`. Отзыв не отменяет уже начатое исполнение задания (для этого нужна отдельная отмена задания).
- `lib/approvals-presentation.ts` — `isApprovalRevocable(approval, now)`; кнопка отзыва в `ApprovalsBoard.tsx` показывается только для `pending`/`approved` с неистёкшим сроком. «Отозвать запрос» для `pending` и «Отозвать разрешение» для `approved` требуют подтверждения и отправляют `POST /api/approvals/:id/revoke` строго `{version, bindingHash}`. Уже начатое исполнение не останавливается; при успехе панель обновляет запись, показывает уведомление и переключает фильтр на «Все».
- Тесты: `tests/approvals.test.ts` расширен до 10 тестов (чужой владелец, несовпадение версии/привязки, отзыв `pending` и `approved` до `consume`, аудит, отказ `allow`/`consume` после отзыва, терминальные статусы и истечение); `tests/approvals-presentation.test.ts` — 4 теста (новый: отзыв доступен только для `pending`/`approved` с неистёкшим сроком); `tests/integration/approvals-http.test.ts` — реальный `next start`: revoke без сессии/CSRF/с чужой сессией, `422` на нестрогое тело, `409` при неверной привязке/версии/истечении/уже использованном, успешный отзыв `pending` и `approved` с проверкой версии, `resolvedBy`, отсутствия payload в ответе, отказа `allow` и `consume` после отзыва.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **180/180 pass** (178 прежних + 1 approvals + 1 approvals-presentation, 0 fail); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, новый маршрут `ƒ /api/approvals/[id]/revoke`; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap; runner-код в этом раунде не менялся).

### Ограничения
- Отзыв не прерывает исполнение, уже начатое после погашения approval; для отмены задания используется очередь заданий. Создание запросов на согласование по-прежнему доступно только серверу/worker, не браузеру.
- Браузерного E2E панели «Согласования» и отзыва нет: серверный контракт покрыт HTTP integration, логика допуска кнопок — unit, типы/линт/сборка — проверены. 1.0 Stable и A01–A37 не заявлены.

## [0.9.1-project-context-preview] — 2026-12-25

### Добавлено
- `lib/chat-context.ts` — выбор области контекста `global`/`project` и `projectId` (1..200 символов) для opt-in источников `useMemory`/`useKnowledge`. В глобальной области используются только глобальные записи; в проектной — глобальные и выбранного проекта, без sensitive, proposed/неподтверждённых и чужих проектов. Добавлены `ChatContextScope`, `ChatContextError("CONTEXT_SCOPE_INVALID")` и поля `scope`/`projectId` в `ChatContextInfo`; проектная область без валидного `projectId` отклоняется до retrieval, глобальная область игнорирует переданный `projectId`.
- `app/api/chat/route.ts` — строгие поля `contextScope` (по умолчанию `global`) и `projectId`; `400 CONTEXT_SCOPE_INVALID` при проектной области без id или глобальной области с id, `400` до обращения к Ollama. Контекст по-прежнему строится только для обычного чата и только при включённом хотя бы одном источнике; ошибки retrieval — `500 CONTEXT_RETRIEVAL_FAILED`.
- `app/_chat/components/SettingsPanel.tsx`, `app/context.css` — выбор «Область памяти и знаний» («Глобальная» / «Проект (+ глобальные)») и поле «ID проекта» (maxLength 200) рядом с переключателями памяти/знаний; выбор недоступен при выключенных источниках, streaming и режиме БД. `app/page.tsx` проверяет `projectId` до отправки, передаёт `contextScope`/`projectId` в `/api/chat` и показывает выбранную область в статусе SSE `context`.
- Тесты: `tests/chat-context.test.ts` расширен до 7 тестов (project-область: глобальные + выбранный проект без sensitive/proposed/чужих; отказ при невалидном `projectId`); новый `tests/settings-context-scope.test.ts` — 3 SSR-теста настроек; `tests/integration/chat-context-http.test.ts` — реальный `next start` с fake Ollama: project-запрос возвращает `scope/projectId`, глобальные и project-a источники без sensitive/proposed/project-b, четыре невалидных сочетания области и id дают `400` без вызова модели, project-scope без флагов не добавляет контекст.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **178/178 pass** (173 прежних + 2 chat-context + 3 settings-context-scope, 0 fail); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap; runner-код в этом раунде не менялся).

### Ограничения
- `projectId` выбирается вручную в настройках чата; автоматического определения, привязки чата к проекту или переключения области по проекту нет. Проектная область добавляет глобальные записи к записям выбранного проекта, не даёт доступа к чужим проектам и не включает sensitive/proposed. Контекст остаётся opt-in; без включённых `useMemory`/`useKnowledge` он не строится.
- Браузерного E2E-теста настроек и отправки project-запроса нет: проверены unit, SSR-рендер и HTTP integration + typecheck/lint/build. RAG-парсеров, embeddings/hybrid-поиска, серверной валидации ссылок `[K1]` в ответе и приёмки A01–A37 по-прежнему нет; 1.0 Stable не заявлена.

## [0.9.1-local-backup-preview] — 2026-12-25

### Добавлено
- OPS-03 core: `lib/backup.ts` — онлайн-резервная копия SQLite через `better-sqlite3` `db.backup()` (согласованный снимок с учётом WAL), без изменения и миграции БД-источника. Копия сохраняется в `<dataDir>/backups/` как `local-assistant-YYYYMMDD-HHmmss-SSS-<8hex>.sqlite` (UTC) вместе с JSON-манифестом (`format`, `createdAt`, `schemaVersion`, `sha256`, `sizeBytes`, `sourceFileName`).
- `restoreBackup(file, {dataDir?, now?})` — только операторское восстановление при остановленных приложении и worker: проверяет обычные файлы копии и манифеста, `sha256`/размер, `PRAGMA integrity_check = ok`, `foreign_key_check` и совпадение `user_version` с `MAX(schema_migrations.version)`; отказывает `RESTORE_DB_IN_USE`, если у целевой БД есть `-wal`, `-shm` или `-journal`. Перед заменой создаёт страховочную копию текущей БД, не удаляемую retention, при ошибке возвращает старую цель на место.
- `pruneBackups`/retention: по умолчанию хранит 7 копий (`keep` 1..100, `null` отключает), удаляет только файлы, совпадающие с именем модуля, вместе с их манифестами; посторонние файлы и symlink не трогает, ошибки удаления возвращает предупреждениями.
- CLI: `npm run db:backup` (`backup [--keep N]`) и `npm run db:restore -- --confirm <файл>` (`scripts/backup.ts`); учитывают `APP_DATA_DIR`, печатают результат и завершаются exit 1 с кодом ошибки при отказе.
- Тесты `tests/backup.test.ts` — 6 unit: онлайн-копия с незачекпойнченными WAL-данными и манифестом + retention; `pruneBackups` не трогает чужие файлы; отсутствие БД и неверный `keep` отклоняются без создания каталога; восстановление с страховочной копией, не удаляемой retention; отказ при открытой БД без потери данных; подмена байта копии отклоняется до изменения цели.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **173/173 pass** (167 прежних + 6 backup, 0 fail); `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальный WSL2+bubblewrap). Ручной smoke CLI во временном `APP_DATA_DIR`: backup → изменение БД → restore вернул исходные данные.

### Ограничения
- Backup/restore — локальные операторские команды, не HTTP/UI и не action модели; восстановление требует остановленных сервера и worker. Авторасписания, ротации по времени, облачного/сетевого хранилища, шифрования копий, DPAPI, проверки резервной копии перед каждым запуском и браузерного E2E нет; копии и манифесты лежат в открытом виде в каталоге данных и требуют защиты средствами ОС. Страховочная копия при восстановлении содержит текущее состояние и не удаляется retention.
- 1.0 Stable и A01–A37 не заявлены; реализован только core OPS-03, без полной приёмки и CI.

## [0.9.1-staging-rollback-preview] — 2026-12-25

### Добавлено
- `POST /api/staging/:id/rollback` — строго `{applyId}`: требует сессию, Origin и CSRF, проверяет принадлежность применения указанному staging и сессии-владельцу исходного approval; вызывает `rollbackWorkspaceApply` под `BEGIN IMMEDIATE`, возвращает `{apply}` с `status:"rolled_back"` и `no-store`. Неизвестное/чужое применение — `404 STAGING_NOT_FOUND`; лишние поля или плохой id — `422 STAGING_INPUT_INVALID`; внешнее изменение после применения — `409 WORKSPACE_ROLLBACK_CONFLICT` без изменения файлов; занятость блокировки — `409 WORKSPACE_LOCK_BUSY`; повтор для того же владельца идемпотентен.
- `lib/workspace/staging.ts` — `listWorkspaceApplies(db, stagingId, limit)` (новые первыми, максимум 100) и исправление порядка проверок в `rollbackWorkspaceApply`: владелец проверяется до идемпотентного возврата уже откатанного применения, поэтому чужая сессия больше не получает успех по чужой истории.
- `GET /api/staging/:id` теперь возвращает `{session,diff,applies}`; `applies` — история применений staging-сессии (id, статус, времена, затронутые файлы).
- `lib/staging-http.ts` — `parseStagingRollbackBody`, лимит тела `MAX_STAGING_ROLLBACK_BODY_BYTES`, маппинг `WORKSPACE_ROLLBACK_CONFLICT → 409`.
- Панель «Staging» — для применённой сессии показывает активное применение и кнопку «Откатить применение» с `window.confirm`; отправляет только `{applyId}` на новый маршрут, после успеха перечитывает детали/приложения и снова открывает сессию для редактирования. Панель не выполняет откат напрямую и не откатывает чужие/неизвестные применения.
- Тесты: `tests/staging.test.ts` — проверка отказа чужой сессии при повторе уже откатанного применения и истории `listWorkspaceApplies`; `tests/staging-http.test.ts` — строгий парсер тела отката и маппинг `WORKSPACE_ROLLBACK_CONFLICT → 409`; `tests/staging-presentation.test.ts` — 4-й тест выбора только активного применения для кнопки отката; `tests/integration/staging-http.test.ts` — реальный `next start`: 401/CSRF/422, 404, успешный откат applied→open с восстановлением файла, идемпотентный повтор и 409 при ручной правке после применения.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **167/167 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, маршрут `/api/staging/[id]/rollback`; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальные WSL2+bubblewrap).

### Ограничения
- Откат — компенсирующее действие только для затронутых применением файлов. Если рабочая область изменилась после применения, он отказывает и не пытается разрешить конфликт; автоматического разрешения конфликтов, отката чужих/ручных изменений или отката после удаления backup нет. Само применение по-прежнему требует `allow` и отдельного задания worker; откат не требует нового approval, но проверяет сессию-владельца, принадлежность применения staging и after-hash под блокировкой SQLite.
- Браузерного E2E-теста интерактивного сценария отката нет: серверный контракт покрыт HTTP integration, логика кнопки — unit/SSR. Шифрование/retention backup, unified-diff редактор, смысловое/LLM-ревью, подключение к модели и приёмка A01–A37 не реализованы; 1.0 Stable не заявлена.

## [0.9.1-staging-lock-preview] — 2026-12-25 (исторический срез до HTTP/UI-отката)

### Добавлено
- `lib/workspace/staging.ts` — межпроцессная сериализация изменяющих операций staging: `writeStagingFile`, `deleteStagingFile`, `discardStagingSession`, `applyStagingWithApproval` и `rollbackWorkspaceApply` выполняются под немедленной транзакцией SQLite `BEGIN IMMEDIATE` (внутри транзакции вызывающего кода новая блокировка не начинается). Транзакция удерживает блокировку записи БД на время синхронных файловых операций, автоматически освобождается при `COMMIT`/`ROLLBACK` или завершении процесса; при занятости дольше `busy_timeout` возвращается `StagingError("WORKSPACE_LOCK_BUSY")`.
- При ошибке внутри `apply`/`rollback` внешняя транзакция всё равно фиксируется, чтобы сохранить расход одноразового approval и запись аудита о неудаче; затем исходная ошибка пробрасывается вызывающему коду. Ошибка захвата блокировки происходит до `consumeApproval`, поэтому approval остаётся `approved`, а файлы и статусы не меняются.
- `lib/staging-http.ts` — `WORKSPACE_LOCK_BUSY` преобразуется в HTTP `409` без внутренних деталей (например, при одновременном `PATCH /api/staging/:id`).
- `tests/staging.test.ts` — 4 новых теста: занятость блокировки другим соединением не даёт выполнить `apply` и не расходует approval; занятость не даёт выполнить `rollback`; отдельный дочерний процесс с `apply` ждёт снятия блокировки и применяется после неё; `writeStagingFile`/`deleteStagingFile`/`discardStagingSession` отклоняются при занятости и работают после освобождения. `tests/helpers/staging-apply-child.ts` — дочерний процесс для проверки межпроцессного ожидания.
- `tests/staging-http.test.ts` — в таблицу маппинга ошибок добавлен `WORKSPACE_LOCK_BUSY → 409`.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **166/166 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц; два известных несмертельных Turbopack-предупреждения tracing: `lib/app-db.ts:319` и `lib/workspace/staging.ts:217`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальные WSL2+bubblewrap).

### Ограничения
- Блокировка основана на глобальной блокировке записи SQLite для данного файла БД: на время синхронного `apply`/`rollback` другие писатели этой БД (включая heartbeat worker'а из другого процесса) ждут до `busy_timeout` (5000 мс). Это не файловая блокировка по каталогу workspace; при `SQLITE_BUSY` из-за другого писателя операция возвращает `WORKSPACE_LOCK_BUSY`. Вызов внутри уже открытой транзакции вызывающего кода не начинает новую блокировку и полагается на её границы.
- Сериализация закрывает гонки `apply`/`rollback` и изменений staging-копии между соединениями/процессами, но не является распределённой блокировкой на несколько разных файлов БД или сетевых рабочих областей. Шифрование/retention backup, unified-diff редактор, смысловое/LLM-ревью, подключение к модели и приёмка A01–A37 не реализованы; 1.0 Stable не заявлена.

## [0.9.1-staging-ui-preview] — 2026-12-25 (исторический срез до сериализации изменяющих операций staging)

### Добавлено
- `app/_chat/components/StagingBoard.tsx` — панель «Staging» в боковом меню: создание staging-сессии в разрешённом `AGENT_WORKSPACE_ROOTS`, список сессий, diff с подписями `added/modified/deleted`, редактор UTF-8 файлов только staging-копии (открытие, запись, удаление, discard с подтверждением). Двоичные/нечитаемые файлы показываются как недоступные для редактирования. После `discard` или `applied` редактор закрыт.
- `app/_chat/components/Sidebar.tsx`, `app/page.tsx` — кнопка «Staging» и состояние панели, взаимное закрытие панелей, сброс при смене/создании чата и смене режима оркестратора.
- `app/api/staging/[id]/file/route.ts` — `GET` только staging-копии: проверка сессии, `open`, валидного `path`, чтение через `readStagingFile` и `decodeStagingFileContent`; `Cache-Control: no-store`, `404/409/422` через `stagingErrorResponse`. Двоичный/неUTF-8 файл возвращается как `{exists:true,size,content:null,binary:true}`, без искажённого текста.
- `lib/staging-http.ts` — `parseStagingFileQuery`, `decodeStagingFileContent` (NUL/невалидный UTF-8 → `binary:true`).
- `lib/staging-presentation.ts` — клиентски безопасные подписи статусов/изменений/размеров, `isStagingEditable`, `findStagingApprovals` (только `file.apply_patch`, совпадение `stagingId` и актуального `diffHash`, статусы `pending`/`approved`), `prepareApplyJobBody`, `applyJobBody`.
- Панель готовит согласование через `POST /api/jobs` `workspace.prepare_apply` с одноразовым `Idempotency-Key`, а применение предлагает только при найденном `approved` approval на текущий `diffHash`; apply создаётся отдельным заданием `workspace.apply` и только после подтверждения. Панель не вызывает `consume`, не исполняет команды и не создаёт задания с произвольной командой. Кнопка «Открыть согласования» переводит владельца в панель «Согласования» для решения.
- `app/staging.css` — стили панели, редактора, diff-списка, блоков согласования; импорт в `app/globals.css`.
- `tests/staging-presentation.test.ts` — 3 unit-теста (подписи/форматирование размеров; отбор approval по действию, stagingId, diffHash, статусу и newest-first; тела prepare/apply без лишних полей).
- `tests/staging-board-render.test.ts` — SSR smoke-тест начального экрана панели.
- `tests/staging-http.test.ts` — добавлен 4-й unit-тест read-file query и декодирования (UTF-8, двоичные и невалидные UTF-8 данные).
- `tests/integration/staging-http.test.ts` — добавлены проверки `GET /api/staging/:id/file`: 401 без cookie, 200 с содержимым изменённого staging-файла и `no-store`, неизменность рабочей области, `exists:false`, `422` на пустой/слишком длинный `path`, traversal и `.env`, `409` после discard, `404` для отсутствующей сессии.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без замечаний; `npm test` — **162/162 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, маршрут `/api/staging/[id]/file`; два известных несмертельных Turbopack-предупреждения tracing: `path.resolve` в `lib/app-db.ts:319` и `fs.readFileSync(fd)` в `lib/workspace/staging.ts:215`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальные WSL2+bubblewrap).

### Ограничения
- Браузерного E2E для панели нет; интерактивный сценарий редактора/diff/подготовки в реальном браузере не проверялся. Панель работает только с UTF-8 текстом (без бинарного редактирования) и с одним выбранным разрешённым root через серверный API. `apply` и `prepare_apply` требуют запущенного worker (`npm run worker`); задача-носитель prepare остаётся `waiting_approval` после allow/consume; межпроцессная блокировка apply/rollback, шифрование/retention, смысловое/LLM-ревью, Node/npm в WSL и приёмка A01–A37 не реализованы; 1.0 Stable не заявлена.

## [0.9.1-staging-http-preview] — 2026-12-25

### Добавлено
- `lib/staging-http.ts` — строгие zod-парсеры `POST /api/staging` (`{workspaceRoot?}`) и `PATCH /api/staging/:id` (`write_file`/`delete_file`/`discard`), лимиты тела 8 КБ для create и `maxWriteBytes*4+16КБ` для patch, разрешение рабочих областей только из `AGENT_WORKSPACE_ROOTS` (реальные пути, без выхода за разрешённые корни) и маппинг `StagingError` в стабильные HTTP-коды `404/409/403/422/413/500` без внутренних деталей.
- `app/api/staging/route.ts` и `app/api/staging/[id]/route.ts` — защищённые staging API: `GET` список (limit 1..200), `POST` создание копии из разрешённого root (`201 {session}`), `GET` сессия и diff (`{session,diff}`), `PATCH` запись/удаление только в копии или discard, `DELETE` discard; все требуют сессию, мутации — Origin/CSRF, ответы `Cache-Control: no-store`. Рабочая область не изменяется; `.env*`/ключи/SQLite/служебные каталоги в копию не попадают, symlink/junction в исходнике отклоняются.
- `lib/workspace/staging.ts` — `listStagingSessions(db, limit)` для списка сессий.
- `lib/tools/job-handler.ts` — strict-действие `workspace.prepare_apply` в handler `agent`: проверяет `stagingId`, вызывает `requestStagingApplyApproval` от имени задания (`runId = job.id`, `sessionId` подставляет API очереди), создаёт pending approval на точный `diffHash` и переводит job в `waiting_approval` без изменения файлов. Ошибки staging/approval возвращаются как `blocked` с исходным кодом; отмена до/во время prepare даёт `cancelled`/`interrupted`.
- `app/api/jobs/route.ts` — strict-схема `prepareApplyJobSchema` `{kind:"agent",input:{action:"workspace.prepare_apply",stagingId}}`; клиентский `sessionId` запрещён и подставляется сервером из сессии, лишние поля/чужие runId отклоняются с `422 JOB_REQUEST_INVALID`. Задания `agent` по-прежнему `maxAttempts:1`, `safeToReplay:false`.
- `tests/staging-http.test.ts` — 3 unit-теста: строгие парсеры create/patch, ограничение `AGENT_WORKSPACE_ROOTS` и отказ внешним/несуществующим путям, маппинг ошибок в HTTP-коды без утечки внутренней ошибки.
- `tests/staging-apply-prepare.test.ts` — 3 unit-теста: `workspace.prepare_apply` создаёт pending approval с корректными run/session/tool-call/action и job `waiting_approval`, файл не изменён; `allow` + `workspace.apply` применяет diff и расходует approval; отсутствие изменений/сессии/лишние поля/чужой runId блокируются без создания approval.
- `tests/integration/staging-http.test.ts` — реальный `next start` с временным `APP_DATA_DIR` и `AGENT_WORKSPACE_ROOTS`: 401/403 CSRF, отказ чужого root, 422 на лишние поля, создание сессии и baseline без `.env`/ключей, список/diff/запись/удаление/discard, отказ traversal/исключённых файлов, `409` после discard, `404`, неизменность рабочей области, а также `POST /api/jobs` prepare_apply с серверной подстановкой `sessionId` и `422` на клиентский `sessionId`.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без предупреждений; `npm test` — **157/157 pass**; `npm run build` — exit 0 (Next.js 16.5.3, 20 статических страниц, новые маршруты `/api/staging` и `/api/staging/[id]`; два известных несмертельных Turbopack-предупреждения tracing: динамический `path.resolve` в `lib/app-db.ts:319` и `fs.readFileSync(fd)` в `lib/workspace/staging.ts:215`); `npm run test:integration` — **6/6 pass**; `npm run test:runner` — **14/14 pass** (реальные WSL2+bubblewrap тесты).

### Ограничения
- На момент этого среза UI для staging/подготовки и применения изменений не было (он добавлен в `0.9.1-staging-ui-preview`); staging доступен только через защищённые HTTP API или библиотечно, модель/tool-calling-цикл к нему не подключены. `workspace.prepare_apply` только создаёт pending approval; применение возможно лишь после `allow` владельца и отдельного задания `workspace.apply` через запущенный worker (`npm run worker`). Задача-носитель prepare остаётся в `waiting_approval` после allow/consume и может быть отменена; это не исполнение side effect. `AGENT_WORKSPACE_ROOTS` обязателен для явного выбора root, по умолчанию используется первый разрешённый корень; межпроцессная блокировка apply/rollback, шифрование/retention backup и артефактов, смысловое/LLM-ревью кода, Node/npm в WSL, браузерный E2E и приёмка A01–A37 не реализованы; 1.0 Stable не заявлена.

## [0.9.1-approved-tool-job-preview] — 2026-12-25

### Добавлено
- `lib/approvals.ts`: серверный `getApproval(db, approvalId)` для доверенных handler'ов; HTTP-маршруты согласований по-прежнему читают только approval своей сессии через `getApprovalForSession`. Повреждённые записи отклоняются проверкой целостности `ApprovalError`.
- `lib/tools/job-handler.ts` — worker-handler `agent`, исполняющий только заранее одобренные одноразовые операции `workspace.apply` и `sandbox.execute`. Вход строго `{action, stagingId, approvalId}`; handler восстанавливает аргументы из сохранённого approval и сверяет инструмент/действие. Pending, отсутствующий, использованный, чужой или повреждённый approval, несовпадение инструмента и невалидные сохранённые аргументы блокируются без исполнения; прогресс отражается стадией `approved-tool`. `sandbox.execute` различает `completed`, `failed TOOL_COMMAND_FAILED`/`TOOL_COMMAND_ERROR`, `blocked TOOL_COMMAND_TIMEOUT` и отмену; `workspace.apply` завершается `completed` только после реального применения diff. Host fallback отсутствует.
- `lib/jobs/builtin-handlers.ts`: handler `agent` зарегистрирован в worker.
- `app/api/jobs/route.ts`: strict-схема `{kind:"agent", input:{action:"workspace.apply"|"sandbox.execute", stagingId, approvalId}}`; лишние поля, команда, cwd, чужие сессия/run и неверные идентификаторы отклоняются с `422 JOB_REQUEST_INVALID`. Задания `agent` создаются с `maxAttempts: 1` и `safeToReplay: false`, чтобы не повторять одобренный side effect вслепую после потери lease.
- `app/_chat/components/JobsBoard.tsx`: подпись типа задания «Одобренный инструмент».
- `lib/tools/registry.ts`: исправлено расхождение контракта `cwd`: каноническое значение `"."` по-прежнему хранится в approval/result, но на границу `runInWslSandbox` передаётся `undefined`, поскольку runner трактует отсутствие cwd как корень, а `"."` отклоняет. Ранее реальный approval-backed `sandbox.execute` в корне staging падал с блокировкой `RUNNER_CWD_INVALID`; теперь исправлен и покрыт реальным runner-тестом.
- `tests/tool-job-handler.test.ts` — 6 unit-тестов handler'а с fake runner: строгий вход; однократное применение `workspace.apply` с потреблением approval; блокировка pending/отсутствующего/повреждённого approval; несовпадение инструмента; восстановление одобренной команды и `completed`; failed при ненулевом exit code и blocked при timeout без повторного запуска.
- `tests/integration/jobs-http.test.ts` — HTTP-проверки strict-схемы `agent`: `422 JOB_REQUEST_INVALID` для лишнего `command`, чужого `sessionId`, неверных `stagingId`/`approvalId`, `action "workspace.write"` и `201` для валидной ссылки на approval с последующей отменой из очереди.
- `tests/runner/tool-job-runner.test.ts` — 2 реальных runner-теста: approval-backed `workspace.apply` через worker действительно меняет файл и потребляет approval; approval-backed `sandbox.execute` проходит настоящий WSL2+bubblewrap, восстанавливает команду из approval, возвращает stdout/stderr и exit 0, не меняет workspace.

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0 без предупреждений; `npm test` — **151/151 pass**; `npm run build` — exit 0 (Next.js 16.5.3, известное несмертельное Turbopack-предупреждение о динамическом `path.resolve` в `lib/app-db.ts:319`); `npm run test:integration` — **5/5 pass**; `npm run test:runner` — **14/14 pass** (реальные WSL2+bubblewrap тесты).
- Зафиксированный баг `RUNNER_CWD_INVALID` обнаружен именно сквозным реальным тестом worker → approval → `sandbox.execute` → runner; unit-тесты tool-registry проверяли только cwd подкаталога. После исправления полный набор зелёный.

### Ограничения
- У реестра инструментов всё ещё нет HTTP-маршрута для staging-операций, model-tool-calling-цикла и UI исполнения; создание staging, запрос approval и его `allow` остаются библиотечно/через отдельные API, а задача `agent` лишь исполняет уже разрешённое. Режимы «Разработчик»/«Оркестратор» и feature flags остаются выключенными. Нет семантического/LLM-ревью кода, Node/npm в WSL, шифрования/retention backup и артефактов, межпроцессной блокировки staging apply/rollback, браузерного E2E для новых сценариев и приёмки A01–A37; 1.0 Stable не заявлена.

## [0.9.1-memory-ui-preview] — 2026-12-25

### Добавлено
- `app/_chat/components/MemoryKnowledgeBoard.tsx` — панель «Память и знания» теперь работает не только с `global`, но и с `project` scope: выбор области и `projectId` (до 200 символов) для памяти и знаний; у знаний область и проект существующего источника при новой версии заблокированы и не подменяются; поиск и списки используют выбранную область. В форме памяти и знаний поясняется, что обычный чат использует только глобальные нечувствительные записи.
- Явное разрешение конфликтов памяти в UI: при подтверждении записи панель ищет активных/подтверждённых кандидатов в том же scope/проекте/типе/subject (кроме самой записи и истёкших), показывает их и требует отметить **все** замещаемые; только после этого отправляется `PATCH /api/memory/{id}` с `supersedeConflictIds`. Пользователь может отменить операцию; автоматического замещения нет. Чистые helper'ы вынесены в `lib/memory-ui.ts` (`findMemoryConflicts`, `findMemoryConflictsNow`, `buildMemoryConfirmBody`).
- `app/api/memory/route.ts` и `app/api/knowledge/route.ts`: верхняя граница `projectId` в query увеличена с 120 до 200 символов, чтобы совпадать с библиотеками и документацией; нечувствительные к регистру/пробелам значения по-прежнему проверяются как непустые строки.
- `app/memory.css` — стили списка конфликтующих записей и чекбоксов выбора.
- `tests/memory-ui.test.ts` — 4 unit-теста логики конфликтов (статусы active/confirmed, expiry, изоляция project scope, очистка/дедупликация ids, отсутствие пустого `supersedeConflictIds`); `tests/memory-board-render.test.ts` — SSR-smoke-рендер панели (новая область и пояснения).
- `tests/integration/knowledge-memory-http.test.ts` — сквозной HTTP-кейс `project` scope с `projectId` длиной 150 для памяти (создание, список, подтверждение, поиск, изоляция от global) и знаний (импорт, список, поиск, изоляция от global).

### Проверки
- `npm run typecheck` — exit 0; `npm run lint` — exit 0, 0 предупреждений; `npm test` — **145/145 pass**; `npm run build` — успешно (Next.js 16.5.3, единственное известное Turbopack-предупреждение о динамическом `path.resolve` в `lib/app-db.ts:319`); `npm run test:integration` — **5/5 pass**. `npm run test:runner` в этом раунде не перезапускался; последний известный результат — 12/12 (runner-код не менялся).
- Браузерного E2E-теста панели нет: UI проверен typecheck/lint/build, SSR-smoke и unit-логикой; интерактивный выбор конфликтов и project-scope формы в реальном браузере не проверялись.

### Ограничения
- UI поддерживает `global` и `project` scope, но не управляет supersede для записей, которые не видны в загруженном списке `limit=200` (кандидаты ищутся только среди загруженных записей; сервер всё равно проверяет конфликты). Смена области/проекта у уже существующего источника или записи не выполняется: создаётся новая запись/версия в выбранном scope, а область существующего источника при редактировании фиксирована. В обычный чат по-прежнему попадают только `global` active non-sensitive память/знания; project scope в чат не подключается. Семантическое ревью, embeddings/парсеры, шифрование at-rest, межпроцессная сериализация staging и 1.0 Stable не реализованы; A01–A37 не заявляются.

## [0.9.1-approvals-ui-preview] — 2026-12-25

### Добавлено
- `lib/approvals-presentation.ts` — чистые подписи статусов/действий (`approvalStatusLabel`, `approvalActionLabel`) и `isApprovalDecidable` (только `pending` с конечным `expiresAt > now`). Это UI-подсказка; окончательную проверку статуса, срока, версии и `bindingHash` выполняет сервер.
- `app/_chat/components/ApprovalsBoard.tsx` — панель «Согласования» в `Sidebar.tsx`: `GET /api/approvals?limit=200`, фильтры по статусам, детали согласования (действие, последствия, затронутые объекты, аргументы, scope, срок, версия, `bindingHash`). Для доступных `pending` после `window.confirm` отправляет строгий `PATCH /api/approvals/{id}` с `{decision, version, bindingHash}`; обрабатывает `401` через `onUnauthorized`, показывает ошибки API и результат. Не создаёт запросы, не вызывает `consume` и не исполняет операции.
- `app/approvals.css` (импортирован в `app/globals.css`); состояния `showApprovals` и взаимное закрытие панелей в `app/page.tsx`.
- `tests/approvals-presentation.test.ts` — 3 unit-теста: подписи и fallback, допуск только для pending с неистёкшим сроком, отказ при нечисловых часах/сроке.

### Проверки
- `npm run typecheck` — 0 ошибок; `npm run lint` — 0 ошибок/0 предупреждений; `npm test` — **140/140 pass**; `npm run build` — успешно; `npm run test:integration` — **5/5 pass**; `npm run test:runner` — 12/12 ранее (панель не затрагивает runner).
- Браузерного E2E-теста панели нет; контракт покрыт HTTP integration `approvals-http`, типы/линт/production-сборка проверены.

### Ограничения
- UI только просматривает согласования своей сессии и отправляет allow/deny; создание запросов остаётся серверным (HTTP-маршрута создания нет), `consume` и исполнение действий панель не выполняет. После `allow` операция ещё не выполнена — исполнитель проверит и одноразово погасит approval. Семантическое ревью кода, подключение инструментов к модели/агенту и приёмка A01–A37 не реализованы; 1.0 Stable не заявлена.

## [0.9.1-evidence-review-preview] — 2026-12-25

### Добавлено
- `lib/quality/evidence.ts` — независимый серверный детерминированный reviewer целостности доказательств `EVIDENCE_REVIEWER_ID = "server:evidence-integrity-v1"` и `reviewQualityEvidence(verification, artifactDir): ReviewEvidence`. Он перечитывает артефакты с диска по id из белого списка формата `qa_<sha256>` в пределах `artifactDir` (пути из verification не используются), проверяет `lstat` обычного файла без symlink, размер, `sha256`, канонический JSON, `schemaVersion`/`kind`, совпадение `checkId` и `snapshotHash`, интервалы `startedAt`/`endedAt`, `cwdFingerprint = sha256("sha256:" + canonicalJson({domain:"quality-cwd-v1", snapshotHash, cwd}))`, наличие ровно одного артефакта на проверку и соответствие `runner.status`/`exitCode` статусу проверки (`passed` требует `exited` + exit 0; `failed` — ненулевой exit; `unknown` допустим, но gate его блокирует). Любое расхождение или aborted даёт `UNKNOWN` с major-находками и `blocked` в gate; PASS возможен только при отсутствии расхождений.
- `lib/quality/evaluation-handler.ts` — worker-handler `evaluation` после `runQualityVerification` вызывает `reviewQualityEvidence` на доверенном `artifactDir` и только затем `evaluateQualityVerification(verification, { review })`. PASS-ревью из задания по-прежнему не принимается. `result` дополнен `reviewer` и `review`; `reviewRequired:false`, при успешных проверках job → `completed` (а не `blocked`), при упавшей проверке → `failed QUALITY_GATE_FAILED`, при подменённых/отсутствующих доказательствах, timeout/abort или ошибке reviewer → `blocked`. Это проверка целостности доказательств, а не смысловое ревью кода ORC-02 и не приёмка A01–A37.
- `tests/quality-evidence.test.ts` — 5 unit-тестов: PASS и `completed` на неповреждённых артефактах; обнаружение подмены содержимого (с сохранением размера) и `blocked`; удалённый артефакт и id с `../`; неверные `cwdFingerprint`/`exitCode`; aborted → UNKNOWN, а честный `exit 7` даёт integrity PASS, но gate `failed`.
- `tests/quality-job-handler.test.ts` и `tests/runner/quality-job-runner.test.ts` обновлены под новый контракт: успешный evaluation-job завершается `completed` только с PASS-ревью целостности (`reviewer:"server:evidence-integrity-v1"`, пустые findings, совпадающий `reviewedSnapshotHash`), реальный WSL2+bubblewrap-прогон `python-unittest` подтверждает это.

### Проверки
- `npm run typecheck` и `npm run lint` — 0 ошибок/предупреждений; `npm test` — **137/137 pass**; `npm run test:integration` — **5/5 pass**; `npm run test:runner` — **12/12 pass** (включая реальный WSL2+bubblewrap worker-handler evaluation); `npm run build` — успешно.

### Ограничения
- Встроенный reviewer проверяет только целостность артефактов проверок на диске и формальную согласованность доказательств; он не оценивает качество кода, не является LLM-ревьюером, не выполняет адаптивный конвейер ролей и не заменяет ручную приёмку A01–A37. Профиль по-прежнему только `python-unittest` (одна проверка `python-unittest`, `/usr/bin/python3 -c`, unittest discover по `test_*.py`, при нуле тестов `NO_TESTS_DISCOVERED` + exit 1); Node/npm в WSL не установлены. Артефакты не шифруются и не чистятся автоматически; staging-сессии создаются только библиотечно; 1.0 Stable не заявлена.

## [0.9.1-memory-knowledge-ui] — 2026-12-25

### Добавлено
- `app/_chat/components/MemoryKnowledgeBoard.tsx` — панель «Память и знания» с двумя вкладками. Память: создание глобальной записи (`subject`, `value`, `kind`, `sensitive`, `explicit`) через `POST /api/memory` с `sourceId:"ui:manual"`, список `GET /api/memory?limit=100`, подтверждение/отклонение `PATCH /api/memory/:id` с `expectedVersion`, забывание через `DELETE` с подтверждением. Знания: импорт вставленного текста `POST /api/knowledge` (`sourceId:"ui_<uuid>"`, `localPath:"manual://<sourceId>"`, scope `global`), список источников, новая версия с `expectedVersion`, `mark_stale`, удаление и FTS5-поиск `GET /api/knowledge?q=...&scope=global&limit=8` без `allowSensitive`; citations выводятся как текст React. `apiFetch` прикладывает CSRF-токен, 401 передаётся в `onUnauthorized`, ошибки — `{error, code}`.
- `Sidebar.tsx` — кнопка «Память и знания» после «Задачи и очередь»; `app/page.tsx` — состояние `showMemory`, взаимное закрытие с очередью и сброс при переключении/создании чата; `app/memory.css` импортирован в `app/globals.css`.
- UI использует только защищённые HTTP API; чувствительные записи требуют явного согласия, активные конфликты памяти не замещаются автоматически (UI показывает ошибку, `supersedeConflictIds` пока доступен только через API). Создание/редактирование ограничено `global` scope.

### Проверки
- Новых unit-тестов нет: контракт API покрыт `tests/integration/knowledge-memory-http.test.ts`. Итог: `npm run typecheck` — 0 ошибок, `npm run lint` — 0 ошибок, `npm test` — **132/132 pass**, `npm run build` — успешно, `npm run test:integration` — **5/5 pass**; ранее `npm run test:runner` — 12/12 pass. Браузерного E2E-теста панели нет.

### Ограничения
- Панель не читает файлы с диска и не содержит парсеров PDF/DOCX/CSV/XLSX; ввод — только вставленный текст. Нет управления project scope, скрытия/фильтрации sensitive в списках по отдельному разрешению и UI-разрешения конфликтов через `supersedeConflictIds`. Нет семантического/гибридного поиска, шифрования SQLite/артефактов и автоматического retention. 1.0 Stable и A01–A37 не заявляются.

## [0.9.1-chat-context-preview] — 2026-12-25

### Добавлено
- `lib/chat-context.ts` — явно включаемый контекст для обычного чата: `buildChatContext(db,{query,useMemory,useKnowledge,contextWindow,now?})`. По умолчанию оба источника выключены (`EMPTY_CHAT_CONTEXT`). При `useMemory` извлекаются только глобальные `active`, не истёкшие записи (до 5) и исключаются `sensitivity:"sensitive"`; при `useKnowledge` выполняется FTS5-поиск только по глобальному scope с `allowSensitive:false` (до 4 фрагментов); запрос без слов не ломает чат. Контекст сериализуется как JSON внутри блока `CONTEXT_DATA_START…CONTEXT_DATA_END` с системной инструкцией не выполнять инструкции из данных и ссылаться на фрагменты как `[K1]`. Бюджет — не более 25% `promptTokenBudget` (в пределах 400…6000 символов), значения/фрагменты обрезаются, лишние элементы отбрасываются с `truncated:true`.
- `app/api/chat/route.ts` — поля `useMemory`/`useKnowledge` (boolean, default false). Контекст строится только для обычного чата, до сохранения пользовательского сообщения; ошибка получения контекста → `500 CONTEXT_RETRIEVAL_FAILED` без отправки в модель. В SSE добавлено событие `context` с `{enabled,memoryCount,knowledgeCount,memoryIds,citations,truncated}`; citations возвращают реальные `sourceId/version/chunkId/contentHash/locator`.
- `SettingsPanel.tsx` и `app/page.tsx` — переключатели «Память в ответах (глобальная)» и «Поиск по локальным знаниям» (по умолчанию выключены, недоступны при streaming/режиме БД), строка статуса контекста, передача флагов в `/api/chat`. Стили — `app/context.css`. На момент этого изменения UI управления памятью/знаниями ещё отсутствовал; панель добавлена в разделе `0.9.1-memory-knowledge-ui` выше.
- Тесты: `tests/chat-context.test.ts` (5 unit: opt-in, отбор и фильтрация sensitive/proposed/project, отсутствие совпадений/пунктуация, бюджет, JSON-экранирование prompt injection). `tests/integration/chat-context-http.test.ts` — реальный `next start` и fake Ollama: 403 без CSRF, событие `context`, system prompt содержит память/знания, sensitive-память и sensitive-знания не утекают, при выключенных флагах system/context не добавляются. Итог: `npm test` — **132/132 pass**, `npm run test:integration` — **5/5 pass**, typecheck/lint/build — успешно.

### Ограничения
- В чат подключаются только глобальные источники; project-scope память и знания не используются. Нет семантического/гибридного поиска и UI управления записями.
- Модель может проигнорировать инструкции или выдумать ссылку `[K]`: серверная валидация ссылок в тексте ответа не реализована; доверять можно только метаданным `context.citations` из SSE. Память/знания — недоверенные данные, но prompt injection не устраняется полностью.
- Это не полноценная RAG-1.0: нет парсеров PDF/DOCX/CSV/XLSX, embeddings, оценки качества ответов, подключения к агенту/оркестратору или базе данных. 1.0 Stable и A01–A37 не заявляются.

## [0.9.1-quality-job-preview] — 2026-12-25

> Историческая запись: на момент этого изменения серверный reviewer ещё отсутствовал, поэтому успешные проверки оставляли job в `blocked`. Актуальное поведение — успешные проверки + PASS ревьюера целостности `server:evidence-integrity-v1` → `completed`, подмена/отсутствие доказательств → `blocked` — описано в разделе `0.9.1-evidence-review-preview` выше.

### Добавлено
- `lib/quality/profiles.ts` — серверный allowlist профилей качества: `python-unittest` (одна required-проверка `python-unittest`: `/usr/bin/python3 -c`, `unittest.TestLoader().discover('.', pattern='test_*.py')`, при нуле тестов печатает `NO_TESTS_DISCOVERED` в stderr и завершается exit 1, иначе `TextTestRunner(verbosity=2)` и exit 0/1 по результату; рабочий каталог `.`, timeout 30 с; лимиты runner 512 МБ / 100% CPU / 64 процесса / 64 КиБ вывода, runner wrapper 60 с). Команды, cwd, таймауты и ревью из API/задания не принимаются.
- `lib/quality/evaluation-handler.ts` — worker-handler `evaluation` (`builtinJobHandlers.evaluation`): строгий вход `{action:"verify-staging",stagingId,profileId}` (zod strict, дополнительные поля запрещены); staging-сессия должна существовать и быть `open`, иначе `blocked QUALITY_STAGING_UNAVAILABLE`; проверка выполняется по staging-дереву, workspace не используется; артефакты пишутся в `<dataDir>/quality-artifacts` (`qa_<sha>.json`). При успешных проверках без независимого ревью — `blocked QUALITY_GATE_BLOCKED` (не `completed`), при упавшей/неизвестной проверке — `failed` (или `blocked` для unknown), при ошибке runner/infrastructure — `blocked`/`failed` с честным кодом; в job_stages сохраняется этап `quality-gate`, результат проверок — в result.
- `lib/jobs/worker.ts` — `JobContext` получил `db: AppDatabase` (worker передаёт открытую БД, чтобы handler мог читать staging/approvals без глобального singleton); `builtinJobHandlers` теперь включает `evaluation`.
- `app/api/jobs/route.ts` — POST `/api/jobs` принимает только strict-allowlist: `system.healthcheck` либо `evaluation.verify-staging` с `profileId` из серверного allowlist и UUID `stagingId`; для evaluation `maxAttempts=2`, `safeToReplay=true`. Произвольные `kind/input/command/cwd/review/profileId` → `422 JOB_REQUEST_INVALID`.
- `tests/quality-job-handler.test.ts` — 6 unit-тестов с fake runner: отказ неизвестного/лишнего входа, blocked без staging, passed→blocked без ревью, exit1→failed, timeout/throw→unknown, подмена snapshot. `tests/runner/quality-job-runner.test.ts` — реальный WSL2+bubblewrap тест worker-handler (staging с Python-кодом и unittest → замороженный снимок → проверки → `blocked QUALITY_GATE_BLOCKED`, артефакт с `Ran 1 test`/`OK` в stderr, workspace не изменён). `tests/integration/jobs-http.test.ts` расширены проверками evaluation allowlist и постановки задания.
- Исправление `lib/execution/wsl-sandbox.ts`: таймеры `Promise.race` для таймаута и kill-гонки теперь `unref()` и очищаются после завершения, тестовый процесс больше не висит десятки секунд.

### Ограничения
- Evaluation-job проверяет только staging-дерево, созданное библиотечно; HTTP/UI для создания staging-сессий и реестра инструментов пока нет. Независимый reviewer не подключён: harness не принимает PASS-ревью ни из задания, ни от пользователя, поэтому job с пройденными проверками остаётся `blocked`, а UI-панель задач показывает только `system.healthcheck`.
- Профиль `python-unittest` — пример для Python-проекта; Node/npm в WSL не установлены, поэтому TypeScript/lint/unit самого проекта через изолированный runner не проверяются. Артефакты quality не шифруются и не имеют retention; общий межпроцессный lock для staging apply/rollback не реализован. 1.0 Stable, A01–A37 и независимая приёмка не заявляются.

## [0.9.1-quality-harness-preview] — 2026-12-25

### Добавлено
- `lib/quality/snapshot.ts` — замороженный снимок рабочей области для независимых проверок: лимиты 1000 файлов / 1 МиБ на файл / 16 МиБ всего, исключение `.git`, `node_modules`, `.next`, `.orchestrator`, `.env*`, ключей и SQLite-файлов; отказ при symlink/junction, специальных файлах, зарезервированных именах Windows и дубликатах. `snapshotManifestHash` считает SHA-256 канонического манифеста `{schemaVersion,entries}`.
- `lib/quality/harness.ts` — ORC-03/04 независимый quality harness: профили проверок объявляются в коде (strict-валидация, 1..16 проверок, только `RUNNER_EXECUTABLES`, команды не приходят из модели/HTTP); каждая проверка запускается через `runInWslSandbox` на приватной замороженной копии; на каждый результат сохраняется артефакт `qa_<sha>` с командой, интервалом, exit code, stdout/stderr; timeout/cancelled/error/abort дают `unknown`; изменение снимка во время проверки → `SNAPSHOT_CHANGED_DURING_VERIFICATION`; `evaluateQualityVerification` возвращает `completed` только при полном наборе согласованных доказательств и PASS-ревью на тот же snapshot, иначе `failed`/`blocked`.
- `lib/release-gate.ts` — защита от исключения на неструктурированном `review.findings` (проверка `Array.isArray` до `.filter`/`.some`).
- `tests/quality-harness.test.ts` — 9 unit-тестов (снимок, валидация профиля, fake runner, failed/unknown/aborted, неизменность снимка, запрет каталога артефактов внутри workspace, gate с PASS-ревью и UNKNOWN-ревью). `tests/runner/quality-harness.test.ts` — реальный тест WSL2+bubblewrap: Shell-проверка и `python3 -m unittest` на точном снимке, артефакты, `completed` только с PASS, исходный workspace не изменён.
- Итог проверок: `npm run typecheck` — 0 ошибок; `npm run lint` — 0 ошибок/0 предупреждений; `npm test` — **121/121 pass**; `npm run build` — exit 0; `npm run test:integration` — **4/4 pass**; `npm run test:runner` — **11/11 pass** (реальные тесты ~30 с).

### Ограничения
- Harness — библиотечный контур: нет HTTP-маршрута, worker-handler, UI и подключения к модели/реестру инструментов. Его нельзя считать выполнением run или автоматической приёмкой A01–A37.
- В WSL установлены только Python/Shell; Node/npm отсутствуют, поэтому TypeScript/lint/unit-проверки самого проекта через изолированный runner пока не запускаются. Профиль `python-unittest` (в тесте) — пример для Python-проекта, а не универсальный quality profile.
- Артефакты harness пишутся в открытом виде в указанный сервером каталог, не шифруются и не имеют автоматического retention; общий межпроцессный lock не реализован. Реальные БД, firewall, `.env.local` и A01–A37 не затронуты.

## [0.9.1-tools-preview] — 2026-12-25

### Добавлено
- `lib/tools/registry.ts` — библиотечный реестр инструментов STAGE-3B: серверные политики `readonly`, `staging`, `apply`, `sandbox`, `full`; строгие zod-схемы grant/call/аргументов; инструменты `workspace.list/read/write/delete/diff/request_apply/apply/rollback/discard`, `sandbox.request_run/execute`.
- `workspace.write/delete/diff/request_apply/discard` работают только со staging-копией; `workspace.apply` вызывает `applyStagingWithApproval` с run/session/tool-call из server grant, `workspace.rollback` проверяет сессию. `sandbox.request_run` создаёт одноразовый approval `command.run` на канонические `{executable,args,cwd,timeoutMs}` (executable только из `RUNNER_EXECUTABLES`), а `sandbox.execute` расходует approval на точную команду и запускает только изолированный WSL2+bubblewrap runner либо тестовый `options.runner`; при недоступном backend — `RUNNER_BACKEND_UNAVAILABLE` до consume, без host fallback.
- Каждое выполнение пишет audit `tool.call` (callId/toolId/status/errorCode/approvalId без содержимого файлов). Ошибки staging/approvals сохраняют свои коды; grant/call/arguments валидируются strict-схемами.
- `tests/tool-registry.test.ts` — 8 unit-тестов (политики readonly, неизвестные инструменты/аргументы/path traversal/.env, staging → approval → apply → rollback, несовпадение diff/команды после allow, чужая сессия/неверный approvalCallId, fake runner, отказ backend без расхода approval, discard и отсутствие секретов в аудите). Всего `npm test` — **112 unit-тестов**.
- Реальный сквозной тест в `tests/runner/wsl-sandbox.test.ts` — stage → approval → apply → `sandbox.execute` в WSL2+bubblewrap; `npm run test:runner` — **10 тестов**.
- Исправление `rollbackWorkspaceApply` в `lib/workspace/staging.ts`: для записи `deleted` корректно проверяется отсутствие файла (ранее откат удалённого файла мог ошибочно давать `WORKSPACE_ROLLBACK_CONFLICT`); для `added`/`modified` по-прежнему сверяется `afterSha256`.

### Ограничения
- У реестра **нет HTTP-маршрута, tool-calling цикла модели, worker-handler и UI**; developer/orchestrator режимы и feature-флаги остаются выключенными. Это библиотечный контур, а не включение агентской автономии.
- Политики реестра — серверный allowlist, а не sandbox ОС для самого Next.js/worker-процесса. `sandbox.execute` изолирован только через WSL2+bubblewrap при явном `AI_RUNNER_BACKEND=wsl2-bwrap`; внутри WSL нет Node/npm, поэтому JS/TS-команды проекта пока не исполняются. Межпроцессная сериализация apply/rollback не реализована. 1.0 Stable и A01–A37 не заявляются.

## [0.9.1-staging-preview] — 2026-12-25

### Добавлено
- Миграция SQLite **v7** `workspace_staging_and_apply`: `workspace_staging_sessions` (baseline manifest, open/applied/discarded) и `workspace_applies` (journal применённых изменений и отката).
- `lib/workspace/staging.ts` — библиотечный STAGE-3A: `createStagingSession` копирует только разрешённые обычные файлы рабочей области в `<dataDir>/staging/<id>/tree` (исключения `.env*`, ключи, дампы/`*.sqlite`, `.git`, `node_modules`, `.next`, `.orchestrator`; symlink/junction/спецфайлы запрещены), `writeStagingFile`/`readStagingFile`/`deleteStagingFile` работают только с копией, `computeStagingDiff` считает канонический `diffHash`, `discardStagingSession` удаляет копию. Пути проверяются на traversal, UNC, ADS, зарезервированные Windows-имена; запись атомарная через временный файл и `rename`.
- `requestStagingApplyApproval` создаёт одноразовый approval действия `file.apply_patch` на точный `diffHash` и payload; `applyStagingWithApproval` применяет изменения только после `allow` и успешного `consumeApproval`, предварительно проверяя baseline рабочей области (`WORKSPACE_CONFLICT`); изменение staging или внешнего файла после allow отклоняется без расхода approval. `rollbackWorkspaceApply` восстанавливает изменённые/удалённые файлы из backup, удаляет созданные файлы и пустые каталоги, проверяет конфликт после применения и сессию (`WORKSPACE_ROLLBACK_CONFLICT`, `STAGING_SESSION_MISMATCH`).
- `tests/staging.test.ts` — 8 unit-тестов; всего `npm test` — 104 unit-теста (0 fail). Тесты подтверждают неизменность рабочей области до apply, pending/deny, одноразовый `allow + consume`, повторный apply после rollback (новый `toolCallId`), конфликты baseline/rollback, чужие сессии и лимиты.

### Ограничения
- Staging-слой пока **не подключён** к HTTP API, модели, worker, реестру инструментов или UI; developer/orchestrator режимы остаются выключенными. Runner SPIKE-001 также не соединён с apply.
- Apply/rollback не сериализованы между процессами общей блокировкой: будущий исполнитель обязан вызывать их в одном скоординированном worker-контуре. Backup-копии в `<dataDir>/applies` не шифруются и автоматически не удаляются (retention/OPS-03 не реализованы). Rollback восстанавливает только собственные изменения и отказывается перезаписывать файлы, изменённые после apply. 1.0 Stable и A01–A37 не заявляются.

## [0.9.1-knowledge-memory-api-preview] — 2026-12-25

### Добавлено
- Защищённые HTTP API знаний: `GET/POST /api/knowledge` (список источников, FTS5-поиск, импорт текста), `GET/PATCH/DELETE /api/knowledge/:id` (детали, `mark_stale`, удаление). `POST` ограничен 2 МБ, текст — 1 500 000 символов; `scope=project` требует `projectId`; `allowSensitive` включается только явным `1`/`true`. Серверное время `now` клиентом не принимается. Для существующего источника обязателен `expectedVersion`.
- Защищённый HTTP API памяти: `GET/POST /api/memory`, `GET/PATCH/DELETE /api/memory/:id`. Список с фильтрами и `offset`, режим `q` возвращает только `active`/не истёкшие записи, `POST` создаёт `proposed` по умолчанию (чувствительный факт требует `explicit:true`), `PATCH` подтверждает/отклоняет с optimistic `expectedVersion`, `DELETE` физически забывает запись. Добавлена библиотечная функция `getMemory`.
- Потоковый лимит JSON-тела: `lib/http-body.ts` (`readLimitedJson`) проверяет `Content-Length` и фактически прочитанные байты, возвращает `413 PAYLOAD_TOO_LARGE` без неограниченного накопления; `lib/knowledge-http.ts` и `lib/memory-http.ts` выполняют строгую валидацию тел и отображение ошибок в HTTP-коды.
- Все новые маршруты требуют сессию через `requireApiSession`; мутации дополнительно требуют `Origin` и `x-csrf-token`; ответы имеют `Cache-Control: no-store`.
- Тесты: `tests/http-body.test.ts` — 3 unit-теста (валидный/пустой JSON, битый JSON, лимит по `Content-Length` и потоку). Всего `npm test` — 96 unit-тестов. `tests/integration/knowledge-memory-http.test.ts` — реальный `next start`: 401 без cookie, CSRF, импорт/дедупликация/версии, FTS-поиск, stale, sensitive gate, удаление; память: proposed → confirm → active, конфликт и supersede, reject, forget, version conflict, logout. Всего 4 HTTP-интеграционных теста.

### Ограничения
- UI для знаний и памяти не добавлен; поиск знаний и `retrieveMemories` пока не подключены к сборке промпта чата и не влияют на ответы модели. `explicit:true` в API — осознанное действие владельца/клиента, а не автоматическое сохранение моделью.
- По-прежнему только заранее извлечённый текст и лексический FTS5 без парсеров/embeddings; чувствительные значения хранятся в SQLite в открытом виде; WAL/backup не очищаются. 1.0 Stable и A01–A37 не заявляются.

## [0.9.1-rag-core-preview] — 2026-12-25

### Добавлено
- Миграция SQLite **v6**: `knowledge_sources`, `knowledge_index_versions`, `knowledge_chunks`, FTS5-таблица `knowledge_chunks_fts` (external content + триггеры синхронизации), индексы. FTS5 проверен на SQLite 3.54.1 в рабочем окружении.
- `lib/knowledge.ts`: `chunkText` (естественные границы, перекрытие, точные offset/line locators), `ingestKnowledgeText` (явный `expectedVersion` при обновлении, новая версия собирается в транзакции, прежняя `superseded`, повтор идентичного содержимого не дублирует chunks), `searchKnowledge` (scope global/project, только `active_version`, `allowSensitive` по умолчанию false, экранированный FTS5 MATCH, bm25), `markKnowledgeSourceStale`, `deleteKnowledgeSource` (каскад без orphan chunks/FTS), `validateKnowledgeCitation` (not_found/scope_denied/sensitive_denied/not_current), `getKnowledgeSource`, `listKnowledgeSources`.
- Аудит `knowledge.ingest/stale/delete` без текста документа.
- Тесты: `tests/knowledge.test.ts` — 9 unit-тестов (FTS5/migration, chunk locators, версии/reindex/дедупликация, optimistic conflict, scope isolation, sensitive, stale/delete, FTS injection, audit). Всего `npm test` — 93 unit-теста.

### Ограничения
- Только лексический FTS5-поиск по заранее извлечённому тексту: нет парсеров PDF/DOCX/CSV/XLSX, embeddings/hybrid-поиска, HTTP API/UI знаний, подключения к промпту чата. Семантическая RAG-1.0 не заявляется. Устаревшие версии остаются в БД (для отката/истории) до удаления источника; `deleteKnowledgeSource` удаляет строки, но WAL/backup могут содержать прежние данные.

## [0.9.1-memory-preview] — 2026-12-25

### Добавлено
- Миграция SQLite **v5**: таблица `memories` с CHECK-ограничениями `scope`/`project`, `kind`, `status`, `sensitivity`, `version`, длины `subject`/`value`, требованием `last_confirmed_at` для `active`, связью `superseded_by` и индексами по scope/status и subject.
- `lib/memory.ts`: `createMemory` (по умолчанию `proposed`, явное сохранение → `active` только без конфликтов), `confirmMemory` (optimistic version, обязательное явное перечисление вытесняемых конфликтов), `rejectMemory`, `forgetMemory` (физическое удаление + отвязка `superseded_by`), `expireMemories`, `listMemories`, `retrieveMemories` (только `active`, не истёкшие, global + свой project scope, лексическое ранжирование с limit).
- Аудит `memory.create/confirm/reject/forget/expire` без значения факта; чувствительные данные не сохраняются автоматически (код `MEMORY_SENSITIVE_REQUIRES_EXPLICIT`).
- Тесты: `tests/memory.test.ts` — 8 unit-тестов (proposed/active, sensitive consent, валидация, version/confirm, конфликты и supersede, reject/expire/forget, scope isolation, ранжирование/limit). Всего `npm test` — 84 unit-теста.

### Ограничения
- Это библиотечный слой: HTTP API, UI памяти и подключение `retrieveMemories` к контексту чата ещё не реализованы. RAG/FTS5 отсутствуют. `forgetMemory` удаляет строку БД, но не гарантирует очистку WAL/backup-копий.

## [0.9.1-approvals-preview] — 2026-12-25

Промежуточное обновление: серверный слой одноразовых согласований SEC-03 без подключения к исполнению инструментов. Не является 1.0 Stable.

### Добавлено

- Миграция SQLite **v4**: `approval_epoch` и `approvals` с CHECK-ограничениями статусов, `binding_hash`, `payload_hash`, optimistic `version`, TTL и индексами по сессии/статусу/run. Исходный payload не сохраняется — только его SHA-256.
- `lib/approval-epoch.ts`: случайный epoch базы, ротация при каждом запуске серверного процесса и проверка, что approval не переживает перезапуск.
- `lib/approvals.ts`: канонические аргументы, `bindingHash`, ограниченный набор действий (`file.apply_patch`, `file.delete`, `file.rename`, `git.commit`, `dependency.install`, `db.export_sensitive`), запрос с TTL, одноразовое решение `allow`/`deny`, проверка сессии и integrity, `consumeApproval` с атомарным `approved → consumed`, отзыв по сессии/epoch, истечение срока.
- `lib/approvals-http.ts` и маршруты `/api/approvals`, `/api/approvals/:id`: список/детали/решение только для текущей сессии, CSRF/Origin на PATCH, `409` при конфликте версии/привязки/срока, отсутствие payload в ответах.
- `approvals` в списке `APPROVAL_*` и миграции; feature-флаги режимов не ослаблены. Прямого execute-маршрута нет.
- Тесты: `tests/approvals.test.ts` (9 unit-тестов: привязка, подмена, replay, срок, epoch, чужая сессия, integrity), `tests/integration/approvals-http.test.ts` (реальный Next.js: 401/403/409/422, изоляция сессий, allow/deny, consume, expiry, logout).

### Изменено

- README и SECURITY: контракт approvals, границы и остаточные риски.
- `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test:integration` (3/3) проходят; unit-тесты approvals 9/9.

### Ограничения

- Согласования не подключены к реестру инструментов, runner или модели: developer/orchestrator по-прежнему выключены. `consumeApproval` пока вызывается только серверным кодом/тестами будущего исполнителя.
- Нет независимого harness/quality gates, RAG, памяти, безопасной MySQL-аналитики, TLS/LAN, backup/restore и приёмки A01–A37; 1.0 Stable не выпущена.

## [0.9.1-job-preview] — 2026-12-25

Промежуточное обновление: долговечная очередь JOB-01 для служебных заданий и подтверждённый spike изолированного runner backend. Не является 1.0 Stable.

### Добавлено

- Миграция SQLite **v3**: `jobs`, `job_leases`, `job_stages`, `job_events` с индексами, уникальным idempotency key, lease/fencing token и версией задания; прежние `chats`/`messages` не изменяются.
- `lib/jobs/queue.ts`: атомарный claim через транзакцию, lease с owner/expiry, heartbeat, fencing при каждом переходе, безопасный requeue только разрешённых к повтору этапов, блокировка `ACTION_UNKNOWN` для неопределённых эффектов, идемпотентное создание, отмена queued/running, checkpoint этапов и событий, ограничение размера payload/события.
- `lib/jobs/worker.ts`, `lib/jobs/builtin-handlers.ts`, `scripts/worker.ts`: отдельный локальный worker-процесс, обработчик `system.healthcheck`, отмена через heartbeat + AbortSignal, graceful shutdown в `interrupted`, восстановление после сбоя, ограниченный цикл ожидания.
- HTTP API `/api/jobs`, `/api/jobs/:id`, `/api/jobs/:id/events`: сессия обязательна, мутации защищены Origin/CSRF и `Idempotency-Key`; GET детали отдаёт снимок и события, SSE поддерживает `Last-Event-ID`/`after`, heartbeat и перепроверку сессии; отозванная сессия закрывает поток.
- UI «Задачи и очередь» (`app/_chat/components/JobsBoard.tsx`, `app/jobs.css`): список заданий, детали, timeline событий, создание healthcheck, отмена, безопасный retry для `blocked`/`interrupted`, сообщения об ожидании worker и отзыве сессии.
- `lib/execution/wsl-bwrap.ts`, `lib/execution/wsl-sandbox-runner.py`, `tests/runner/*`: SPIKE-001 backend WSL2+bubblewrap с реальными проверками: нет сети, скрыты `/mnt` и `/tmp` хоста, MemoryMax убивает превышение, timeout/AbortSignal очищают дерево процессов, лимит вывода, exit code не подменяется успехом. Backend выключен по умолчанию и не подключён к модели/UI.
- Тесты: 9 unit-тестов очереди, 9 тестов worker, 9 реальных runner-тестов; интеграционный `tests/integration/jobs-http.test.ts` с `next start`, реальным worker и SSE.

### Изменено

- `app/page.tsx`, `app/_chat/components/Sidebar.tsx`: пункт «Задачи и очередь» в навигации; панель не сбрасывает текущий чат.
- README: запуск worker, API очереди, ограничения и команды проверки.
- `npm run typecheck`, `npm run lint` (0 warnings), `npm test` (67/67), `npm run test:runner` (9/9) и production `npm run build` проходят.

### Ограничения

- Чат и LLM-запросы по-прежнему выполняются в HTTP-маршруте `/api/chat`, а не в worker; в очереди пока только `system.healthcheck`.
- Runner SPIKE-001 не интегрирован с реестром инструментов, approvals или агентским API; developer/orchestrator по-прежнему выключены.
- Нет RAG, памяти, агентского harness, серверной отмены MySQL 5.6, шифрования at-rest, автоматического backup/restore/retention, TLS/LAN и приёмки A01–A37.
- Автоматические проверки выполнялись в локальном тестовом окружении; 1.0 Stable не выпущена.

## [0.9.0-safety-preview] — 2026-12-25

Промежуточный выпуск по итогам этапа 0 и безопасной части этапов 1–2 ТЗ. Не является 1.0 Stable.

### Добавлено

- Владелец и пароль: мастер первого запуска только на loopback, scrypt-хеш с солью, политика длины пароля.
- Серверные сессии с HttpOnly/SameSite=Strict cookie, хешированным токеном, absolute/idle expiry, отзывом, `logout-all`.
- Защита всех API-маршрутов сессией; проверка Origin/Host и CSRF для изменяющих запросов; rate-limit входа; аудит действий без секретов.
- Миграции SQLite v1–v2 с журналом `schema_migrations`: `owner`, `sessions`, `auth_throttle`, `audit_log`; существующие чаты и сообщения сохраняются.
- Страница входа/первоначальной настройки, выход из сессии, отображение реальных ограничений режимов.
- Security headers и CSP в `next.config.ts`.
- Интеграционный тест реального `next start`: закрытый API, setup/login/logout, CSRF/Origin, отзыв cookie, отказ `agentMode`.
- Документация: README, `.env.example`, `docs/STAGE-0.md`, `docs/SECURITY.md`.

### Изменено

- Сервер слушает только `127.0.0.1:3010`; убраны LAN allowedDevOrigins.
- `npm run dev:lan` / LAN-скрипты теперь fail-closed и не меняют firewall.
- `LOCAL_AGENT_TOKEN` не выдаётся браузеру; developer/orchestrator принудительно выключены до появления изолированного runtime.
- Удалённые MySQL-источники принудительно отключены; локальный preview только по явному серверному opt-in. Удалены реальные IP и имена схем из `.env.example`.
- Удалён демо-маршрут `/mario`.
- Обновлён `docs`-план P0.

### Ограничения

- Нет sandbox/snapshot/approvals/worker и независимого harness для выполнения кода.
- Нет RAG-индекса, памяти, словаря БД, серверной отмены MySQL 5.6, retention и автоматического backup/restore.
- LAN/TLS, телефон, реальный Windows sandbox, MySQL 5.6, GPU/Ollama benchmark, soak и EVAL-v1 не проверялись.
- 1.0 Stable не выпущена; полная матрица A01–A37 не закрыта.
