import { createHmac } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { canonicalJson, sha256Hex } from "./canonical-json";
import { parseDpapiEnvelope, unprotectDpapiSecret } from "./dpapi";
import type { AppDatabase } from "./app-db";

/** Нулевой хеш для первой записи цепочки аудита. */
export const AUDIT_CHAIN_GENESIS = "0".repeat(64);
const AUDIT_CHAIN_DOMAIN = "local-assistant-audit-chain/v1";
const AUDIT_CHAIN_HMAC_DOMAIN = "local-assistant-audit-chain-hmac-sha256/v1";

/** Имя переменной окружения с opt-in ключом HMAC для новых записей audit_log. */
export const AUDIT_CHAIN_HMAC_KEY_ENV = "AUDIT_CHAIN_HMAC_KEY";
/** Имя переменной окружения с путём к файлу, содержащему opt-in ключ HMAC. */
export const AUDIT_CHAIN_HMAC_KEY_FILE_ENV = "AUDIT_CHAIN_HMAC_KEY_FILE";
export const AUDIT_CHAIN_HMAC_MIN_KEY_CHARS = 32;
export const AUDIT_CHAIN_HMAC_MAX_KEY_CHARS = 1024;
const MAX_KEY_FILE_BYTES = 64 * 1024 + 256;

export const AUDIT_CHAIN_PLAIN_ALGORITHM = "sha256" as const;
export const AUDIT_CHAIN_HMAC_ALGORITHM = "hmac-sha256" as const;
export type AuditChainAlgorithm = typeof AUDIT_CHAIN_PLAIN_ALGORITHM | typeof AUDIT_CHAIN_HMAC_ALGORITHM;

export type AuditChainRecord = {
  at: number;
  actor: string;
  action: string;
  target: string | null;
  result: string;
  requestId: string | null;
  detailsJson: string | null;
};

export type AuditChainIssue =
  | "AUDIT_CHAIN_ROW_HASH_MISSING"
  | "AUDIT_CHAIN_PREV_MISMATCH"
  | "AUDIT_CHAIN_ENTRY_HASH_MISMATCH"
  | "AUDIT_CHAIN_HEAD_MISMATCH"
  | "AUDIT_CHAIN_KEY_REQUIRED"
  | "AUDIT_CHAIN_ALGORITHM_INVALID"
  | "AUDIT_CHAIN_ALGORITHM_DOWNGRADE"
  | "AUDIT_CHAIN_KEY_UNUSED";

export type AuditChainVerification =
  | { ok: true; checked: number; lastId: number | null; lastHash: string }
  | { ok: false; checked: number; brokenAtId: number | null; reason: AuditChainIssue };

export class AuditChainKeyError extends Error {
  readonly code = "AUDIT_CHAIN_KEY_INVALID" as const;
  constructor(message = "Ключ HMAC для audit_log некорректен.") {
    super(message);
    this.name = "AuditChainKeyError";
  }
}

type AuditRow = {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  result: string;
  request_id: string | null;
  details_json: string | null;
  prev_hash: string | null;
  entry_hash: string | null;
};

type AuditStoredRow = AuditRow & { hash_alg: string };

type HeadRow = {
  last_id: number;
  last_hash: string;
  hash_alg?: string;
};

/**
 * Нормализует opt-in ключ HMAC. `undefined`, `null` и пустая строка означают
 * «режим ключа выключен». Заданный ключ обязан быть строкой 32..1024 символов
 * без NUL; пробельный ключ отклоняется. Сам ключ не обрезается: HMAC считается
 * по точным UTF-8 байтам значения.
 */
export function normalizeAuditChainKey(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    value.length < AUDIT_CHAIN_HMAC_MIN_KEY_CHARS ||
    value.length > AUDIT_CHAIN_HMAC_MAX_KEY_CHARS ||
    value.trim().length < AUDIT_CHAIN_HMAC_MIN_KEY_CHARS ||
    value.includes("\0")
  ) {
    throw new AuditChainKeyError();
  }
  return value;
}

/**
 * Читает ключ из обычного файла (не символической ссылки): либо открытый
 * текст (снимается максимум один завершающий перевод строки), либо конверт
 * Windows DPAPI CurrentUser с префиксом `dpapi-current-user/v1:`. Содержимое
 * файла и путь не попадают в сообщения об ошибках; ключ не кэшируется, чтобы
 * ротация файла применялась к следующей записи/проверке.
 */
function readAuditChainKeyFile(filePath: string): string {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular file");
    if (stat.size > MAX_KEY_FILE_BYTES) throw new Error("key file too large");
    const raw = readFileSync(filePath);
    if (raw.length > MAX_KEY_FILE_BYTES) throw new Error("key file too large");
    let text = raw.toString("utf8");
    const envelope = parseDpapiEnvelope(text);
    if (envelope) {
      text = unprotectDpapiSecret(envelope);
    } else if (text.endsWith("\r\n")) {
      text = text.slice(0, -2);
    } else if (text.endsWith("\n") || text.endsWith("\r")) {
      text = text.slice(0, -1);
    }
    const key = normalizeAuditChainKey(text);
    if (key === null) throw new AuditChainKeyError();
    return key;
  } catch (error) {
    if (error instanceof AuditChainKeyError) throw error;
    throw new AuditChainKeyError();
  }
}

function currentHmacKey(): string | null {
  const envKey = normalizeAuditChainKey(process.env[AUDIT_CHAIN_HMAC_KEY_ENV]);
  if (envKey !== null) return envKey;
  const filePath = process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV];
  if (filePath === undefined || filePath === "") return null;
  return readAuditChainKeyFile(filePath);
}

/**
 * Хеш записи зависит от предыдущего хеша и всех сохраняемых полей строки.
 * Без ключа используется прежний SHA-256 с доменом v1; с ключом — HMAC-SHA256
 * с отдельным доменом, поэтому подменить запись или дописать новую без ключа
 * нельзя, пересчитав только публичный SHA-256.
 */
export function auditEntryHash(prevHash: string, record: AuditChainRecord, hmacKey?: string | null): string {
  const key = normalizeAuditChainKey(hmacKey);
  const payload = {
    at: record.at,
    actor: record.actor,
    action: record.action,
    target: record.target,
    result: record.result,
    request_id: record.requestId,
    details_json: record.detailsJson,
    prev_hash: prevHash,
  };
  const material = `${key ? AUDIT_CHAIN_HMAC_DOMAIN : AUDIT_CHAIN_DOMAIN}\n${prevHash}\n${canonicalJson(payload)}`;
  return key ? createHmac("sha256", key).update(material).digest("hex") : sha256Hex(material);
}

function hasHeadAlgorithmColumn(db: AppDatabase): boolean {
  const columns = db.prepare("PRAGMA table_info(audit_chain_head)").all() as Array<{ name: string }>;
  return columns.some((column) => column.name === "hash_alg");
}

function setHead(
  db: AppDatabase,
  lastId: number,
  lastHash: string,
  at: number,
  algorithm: AuditChainAlgorithm,
): void {
  if (!hasHeadAlgorithmColumn(db)) {
    // Вызывается только из ensureAuditChain в транзакции миграции v9, когда
    // колонки hash_alg ещё нет; после миграции v10 она получит DEFAULT 'sha256'.
    db.prepare(
      `INSERT INTO audit_chain_head (id, last_id, last_hash, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         last_id = excluded.last_id,
         last_hash = excluded.last_hash,
         updated_at = excluded.updated_at`,
    ).run(lastId, lastHash, at);
    return;
  }
  db.prepare(
    `INSERT INTO audit_chain_head (id, last_id, last_hash, hash_alg, updated_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       last_id = excluded.last_id,
       last_hash = excluded.last_hash,
       hash_alg = excluded.hash_alg,
       updated_at = excluded.updated_at`,
  ).run(lastId, lastHash, algorithm, at);
}

/**
 * Достраивает отсутствующие хеши у строк, созданных до появления цепочки.
 * Вызывается один раз в транзакции миграции v9; при уже заполненной цепочке
 * ничего не меняет и не «лечит» обнаруженные позже несоответствия. Достроенные
 * здесь строки получают алгоритм `sha256` (без ключа).
 */
export function ensureAuditChain(db: AppDatabase): void {
  const run = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, at, actor, action, target, result, request_id, details_json, prev_hash, entry_hash
           FROM audit_log ORDER BY id`,
      )
      .all() as AuditRow[];
    let previous = AUDIT_CHAIN_GENESIS;
    let previousId = 0;
    let changed = false;
    const update = db.prepare(
      "UPDATE audit_log SET prev_hash = ?, entry_hash = ? WHERE id = ? AND entry_hash IS NULL",
    );
    for (const row of rows) {
      if (row.entry_hash === null) {
        const record: AuditChainRecord = {
          at: row.at,
          actor: row.actor,
          action: row.action,
          target: row.target,
          result: row.result,
          requestId: row.request_id,
          detailsJson: row.details_json,
        };
        const hash = auditEntryHash(previous, record);
        update.run(previous, hash, row.id);
        previous = hash;
        previousId = row.id;
        changed = true;
      } else {
        previous = row.entry_hash;
        previousId = row.id;
      }
    }
    const head = db
      .prepare("SELECT last_id, last_hash, updated_at FROM audit_chain_head WHERE id = 1")
      .get() as HeadRow | undefined;
    if (changed || !head) {
      setHead(db, previousId, previous, Date.now(), AUDIT_CHAIN_PLAIN_ALGORITHM);
    }
  });
  if (db.inTransaction) run();
  else run.immediate();
}

export type AuditChainOptions = {
  /** Явный ключ HMAC; `null` отключает чтение env, `undefined` — читать env. */
  hmacKey?: string | null;
};

function resolveHmacKey(options?: AuditChainOptions): string | null {
  if (options && Object.prototype.hasOwnProperty.call(options, "hmacKey") && options.hmacKey !== undefined) {
    return normalizeAuditChainKey(options.hmacKey);
  }
  return currentHmacKey();
}

/**
 * Добавляет запись аудита с хеш-цепочкой. BEGIN IMMEDIATE (вне внешней
 * транзакции) сериализует чтение предыдущего хеша и вставку между
 * процессами сервера, worker и CLI; внутри уже открытой транзакции
 * используется savepoint better-sqlite3.
 *
 * При заданном ключе (опция `hmacKey` или непустая env AUDIT_CHAIN_HMAC_KEY)
 * новая запись подписывается HMAC-SHA256 и получает hash_alg='hmac-sha256'.
 * Старые строки не переписываются; цепочка может переходить с sha256 на
 * hmac-sha256, но не обратно.
 */
export function appendAuditEntry(db: AppDatabase, record: AuditChainRecord, options?: AuditChainOptions): void {
  const key = resolveHmacKey(options);
  const algorithm: AuditChainAlgorithm = key ? AUDIT_CHAIN_HMAC_ALGORITHM : AUDIT_CHAIN_PLAIN_ALGORITHM;
  const run = db.transaction(() => {
    const last = db
      .prepare("SELECT id, entry_hash FROM audit_log ORDER BY id DESC LIMIT 1")
      .get() as { id: number; entry_hash: string | null } | undefined;
    if (last && last.entry_hash === null) {
      throw new Error("AUDIT_CHAIN_NOT_INITIALIZED");
    }
    const prevHash = last?.entry_hash ?? AUDIT_CHAIN_GENESIS;
    const entryHash = auditEntryHash(prevHash, record, key);
    const inserted = db
      .prepare(
        `INSERT INTO audit_log
           (at, actor, action, target, result, request_id, details_json, prev_hash, entry_hash, hash_alg)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.at,
        record.actor,
        record.action,
        record.target,
        record.result,
        record.requestId,
        record.detailsJson,
        prevHash,
        entryHash,
        algorithm,
      );
    setHead(db, Number(inserted.lastInsertRowid), entryHash, record.at, algorithm);
  });
  if (db.inTransaction) run();
  else run.immediate();
}

/**
 * Проверяет всю цепочку от первой записи до сохранённого указателя head.
 * Обнаруживает изменение/удаление строк, подмену алгоритма и рассинхронизацию
 * указателя. С ключом HMAC подтверждает подлинность новых записей; без ключа
 * (или при потере ключа) HMAC-строки недоказуемы, и проверка возвращает
 * AUDIT_CHAIN_KEY_REQUIRED. При заданном ключе непустая цепочка обязана
 * содержать HMAC-строки, иначе AUDIT_CHAIN_KEY_UNUSED (защита от удаления
 * всех подписанных записей и возврата к полностью открытой цепочке). Цепочка
 * не защищена от полного отката БД к более старой копии без внешнего якоря.
 */
export function verifyAuditChain(db: AppDatabase, options?: AuditChainOptions): AuditChainVerification {
  const key = resolveHmacKey(options);
  const rows = db
    .prepare(
      `SELECT id, at, actor, action, target, result, request_id, details_json, prev_hash, entry_hash, hash_alg
         FROM audit_log ORDER BY id`,
    )
    .all() as AuditStoredRow[];
  let previous = AUDIT_CHAIN_GENESIS;
  let checked = 0;
  let seenHmac = false;
  for (const row of rows) {
    if (row.prev_hash === null || row.entry_hash === null) {
      return { ok: false, checked, brokenAtId: row.id, reason: "AUDIT_CHAIN_ROW_HASH_MISSING" };
    }
    if (row.hash_alg !== AUDIT_CHAIN_PLAIN_ALGORITHM && row.hash_alg !== AUDIT_CHAIN_HMAC_ALGORITHM) {
      return { ok: false, checked, brokenAtId: row.id, reason: "AUDIT_CHAIN_ALGORITHM_INVALID" };
    }
    if (row.hash_alg === AUDIT_CHAIN_HMAC_ALGORITHM) {
      if (key === null) {
        return { ok: false, checked, brokenAtId: row.id, reason: "AUDIT_CHAIN_KEY_REQUIRED" };
      }
      seenHmac = true;
    } else if (seenHmac) {
      return { ok: false, checked, brokenAtId: row.id, reason: "AUDIT_CHAIN_ALGORITHM_DOWNGRADE" };
    }
    if (row.prev_hash !== previous) {
      return { ok: false, checked, brokenAtId: row.id, reason: "AUDIT_CHAIN_PREV_MISMATCH" };
    }
    const expected = auditEntryHash(
      previous,
      {
        at: row.at,
        actor: row.actor,
        action: row.action,
        target: row.target,
        result: row.result,
        requestId: row.request_id,
        detailsJson: row.details_json,
      },
      row.hash_alg === AUDIT_CHAIN_HMAC_ALGORITHM ? key : null,
    );
    if (row.entry_hash !== expected) {
      return { ok: false, checked, brokenAtId: row.id, reason: "AUDIT_CHAIN_ENTRY_HASH_MISMATCH" };
    }
    previous = row.entry_hash;
    checked += 1;
  }
  const last = rows.at(-1);
  if (key !== null && last && !seenHmac) {
    return { ok: false, checked, brokenAtId: last.id, reason: "AUDIT_CHAIN_KEY_UNUSED" };
  }
  const head = db
    .prepare("SELECT last_id, last_hash, hash_alg FROM audit_chain_head WHERE id = 1")
    .get() as HeadRow | undefined;
  if (!head) {
    return { ok: false, checked, brokenAtId: last?.id ?? null, reason: "AUDIT_CHAIN_HEAD_MISMATCH" };
  }
  const headAlgorithm = head.hash_alg ?? AUDIT_CHAIN_PLAIN_ALGORITHM;
  const lastAlgorithm = last?.hash_alg ?? AUDIT_CHAIN_PLAIN_ALGORITHM;
  if (
    head.last_id !== (last?.id ?? 0) ||
    head.last_hash !== (last?.entry_hash ?? AUDIT_CHAIN_GENESIS) ||
    headAlgorithm !== lastAlgorithm
  ) {
    return { ok: false, checked, brokenAtId: last?.id ?? null, reason: "AUDIT_CHAIN_HEAD_MISMATCH" };
  }
  return { ok: true, checked, lastId: last?.id ?? null, lastHash: previous };
}
