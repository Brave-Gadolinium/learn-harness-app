import mysql, { type Pool, type PoolConnection } from 'mysql2/promise';
import { isCapabilityEnabled } from './feature-flags';

/**
 * Доступ локальной модели к MySQL — только чтение.
 *
 * Защита строится на двух независимых уровнях:
 *  1) отдельный MySQL-пользователь с правами только SELECT / SHOW VIEW на перечисленные БД;
 *  2) проверка SQL до отправки на сервер и принудительно READ ONLY транзакция сессии.
 *
 * Пароли и подключения приходят только из переменных окружения AI_DB_* и никогда не попадают в промпт.
 */

export type DbServerId = 'local' | 'remote';

export type DbServerConfig = {
  id: DbServerId;
  label: string;
  host: string;
  port: number;
  user: string;
  password: string;
  databases: string[];
  maxRows: number;
  queryTimeoutMs: number;
};

export type DbQueryResult = {
  server: DbServerId;
  database: string;
  columns: string[];
  rows: Record<string, unknown>[];
  returnedRows: number;
  maxRows: number;
  truncated: boolean;
  note?: string;
};

const DEFAULT_MAX_ROWS = 100;
const MAX_ALLOWED_ROWS = 1000;
const MAX_RESULT_CHARS = 14_000;
const MAX_CELL_CHARS = 2_000;

function parseList(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

/** Возвращает настроенные серверы. Пароль не обязан быть задан, но без хоста/пользователя/списка БД сервер не подключается. */
export function listDbConfigs(): DbServerConfig[] {
  const maxRows = positiveInt(process.env.AI_DB_MAX_ROWS, DEFAULT_MAX_ROWS, MAX_ALLOWED_ROWS);
  const queryTimeoutMs = positiveInt(process.env.AI_DB_QUERY_TIMEOUT_MS, 15_000, 120_000);
  const configs: DbServerConfig[] = [];
  for (const [id, prefix, fallbackLabel] of [
    ['local', 'AI_DB_LOCAL', 'Локальный MySQL'],
    ['remote', 'AI_DB_REMOTE', 'Удалённый MySQL'],
  ] as const) {
    // Удалённый MySQL всегда отключён; локальный источник можно выключить через
    // AI_DB_LOCAL_READONLY_PREVIEW=false.
    if (id === 'remote') continue;
    if (id === 'local' && !isCapabilityEnabled('databaseReadOnly')) continue;
    const host = (process.env[`${prefix}_HOST`] || '').trim();
    const databases = parseList(process.env[`${prefix}_DATABASES`]);
    const user = (process.env[`${prefix}_USER`] || '').trim();
    if (!host || !user || !databases.length) continue;
    configs.push({
      id,
      label: (process.env[`${prefix}_LABEL`] || fallbackLabel).trim(),
      host,
      port: positiveInt(process.env[`${prefix}_PORT`], 3306, 65535),
      user,
      password: process.env[`${prefix}_PASSWORD`] || '',
      databases,
      maxRows,
      queryTimeoutMs,
    });
  }
  return configs;
}

export function getDbConfig(server: string | undefined): DbServerConfig {
  const configs = listDbConfigs();
  if (!configs.length) throw new Error('Подключение к базе данных не настроено: добавьте переменные AI_DB_LOCAL_* / AI_DB_REMOTE_* в .env.local и перезапустите приложение.');
  const id = String(server || 'local').trim().toLowerCase();
  const found = configs.find((config) => config.id === id);
  if (!found) throw new Error(`Сервер «${server}» не настроен. Доступные серверы: ${configs.map((config) => `${config.id} (${config.label})`).join(', ')}.`);
  return found;
}

export function canonicalDatabase(config: DbServerConfig, database: string): string {
  const wanted = String(database || '').trim();
  const found = config.databases.find((name) => name.toLowerCase() === wanted.toLowerCase());
  if (!found) throw new Error(`База «${database}» недоступна на сервере ${config.id} (${config.label}). Разрешённые базы: ${config.databases.join(', ')}.`);
  return found;
}

// ---------------------------------------------------------------------------
// Пул соединений
// ---------------------------------------------------------------------------

const poolStore = globalThis as typeof globalThis & { __aiReadOnlyMysqlPools?: Map<string, Pool> };

function getPool(config: DbServerConfig): Pool {
  if (!poolStore.__aiReadOnlyMysqlPools) poolStore.__aiReadOnlyMysqlPools = new Map();
  const key = [config.id, config.host, config.port, config.user, config.password].join('\u0000');
  let pool = poolStore.__aiReadOnlyMysqlPools.get(key);
  if (!pool) {
    pool = mysql.createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      waitForConnections: true,
      connectionLimit: 2,
      maxIdle: 2,
      idleTimeout: 60_000,
      queueLimit: 20,
      connectTimeout: 8_000,
      multipleStatements: false,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
    poolStore.__aiReadOnlyMysqlPools.set(key, pool);
  }
  return pool;
}

function mysqlErrorMessage(error: unknown): string {
  const err = error as { code?: string; errno?: number; sqlMessage?: string; message?: string };
  if (err?.code && err?.sqlMessage) return `${err.sqlMessage} (${err.code})`;
  return err?.message || 'Неизвестная ошибка MySQL';
}

/**
 * Выполняет функцию на соединении с принудительно включённой READ ONLY транзакцией и выбранной БД.
 * Недоступность сервера преобразуется в понятную ошибку с текстом MySQL.
 */
async function withReadOnlyConnection<T>(config: DbServerConfig, database: string, fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const pool = getPool(config);
  let conn: PoolConnection | undefined;
  try {
    conn = await pool.getConnection();
    await conn.query('SET SESSION TRANSACTION READ ONLY');
    await conn.query('USE ??', [database]);
    return await fn(conn);
  } catch (error) {
    throw new Error(mysqlErrorMessage(error));
  } finally {
    conn?.release();
  }
}

// ---------------------------------------------------------------------------
// Проверка SQL до отправки на сервер
// ---------------------------------------------------------------------------

const READ_FIRST_KEYWORDS = new Set(['select', 'with', 'show', 'describe', 'desc', 'explain']);
const WRAPPABLE_FIRST_KEYWORDS = new Set(['select', 'with']);
const BANNED_KEYWORDS = new Set([
  'insert', 'update', 'delete', 'replace', 'merge', 'upsert',
  'create', 'alter', 'drop', 'truncate', 'rename',
  'grant', 'revoke', 'call', 'do', 'handler',
  'load', 'lock', 'unlock', 'set', 'begin', 'start', 'commit', 'rollback', 'savepoint', 'release', 'xa',
  'purge', 'reset', 'flush', 'kill', 'shutdown', 'restart',
  'prepare', 'execute', 'deallocate', 'install', 'uninstall',
  'into', 'outfile', 'dumpfile',
  'sleep', 'benchmark', 'get_lock', 'release_lock', 'load_file', 'wait_for_delay',
  'master_pos_wait', 'source_pos_wait', 'wait_for_executed_gtid_set', 'wait_until_sql_thread_after_gtids',
  'release_all_locks', 'sys_exec', 'sys_eval', 'sys_get', 'sys_set',
  'optimize', 'analyze', 'repair', 'checksum',
]);

type SqlToken = { kind: 'word' | 'semicolon' | 'string' | 'quoted' | 'other'; value: string; start: number; end: number };

/**
 * Разбирает SQL на токены, игнорируя содержимое строк и quoted-идентификаторов.
 * Блочные комментарии и управляющие последовательности `/*!` запрещены целиком: они позволяют
 * прятать ключевые слова от наивных проверок. Однострочные `--`/`#` комментарии отбрасываются.
 */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '#') { while (i < n && sql[i] !== '\n') i += 1; continue; }
    if (ch === '-' && sql[i + 1] === '-') {
      const next = sql[i + 2];
      // MySQL считает комментарием только ASCII-пробел или управляющий символ после `--`;
      // Unicode-пробелы (например NBSP) сервер может не принять за пробел, поэтому не скрываем за ними токены.
      if (next === undefined || /[\u0000-\u0020\u007f]/.test(next)) {
        while (i < n && sql[i] !== '\n') i += 1;
        continue;
      }
    }
    if (ch === '/' && sql[i + 1] === '*') throw new Error('Комментарии /* ... */ в запросах запрещены.');
    if (ch === '*' && sql[i + 1] === '/') throw new Error('Некорректный SQL: закрывающий комментарий без открывающего.');
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i += 1;
      let closed = false;
      while (i < n) {
        const c = sql[i];
        if (c === '\\' && quote !== '`') { i += 2; continue; }
        if (c === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i += 1; closed = true; break;
        }
        i += 1;
      }
      if (!closed) throw new Error('Некорректный SQL: незакрытая кавычка.');
      tokens.push({ kind: quote === '`' ? 'quoted' : 'string', value: sql.slice(start, i), start, end: i });
      continue;
    }
    if (/[A-Za-z0-9_$\u0080-\uffff]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i])) i += 1;
      tokens.push({ kind: 'word', value: sql.slice(start, i), start, end: i });
      continue;
    }
    if (ch === ';') { tokens.push({ kind: 'semicolon', value: ';', start: i, end: i + 1 }); i += 1; continue; }
    tokens.push({ kind: 'other', value: ch, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

export type ValidatedSql = { sql: string; kind: 'select' | 'show' | 'explain'; wrapForLimit: boolean };

/**
 * Проверяет, что запрос — одиночный оператор чтения. Возвращает очищенный SQL без завершающей `;`.
 * @throws Error с понятным сообщением, если запрос не является безопасным чтением.
 */
export function validateReadOnlySql(input: string): ValidatedSql {
  const source = String(input ?? '').trim();
  if (!source) throw new Error('Пустой SQL-запрос.');
  if (source.length > 200_000) throw new Error('Слишком длинный SQL-запрос.');
  if (source.includes('\u0000')) throw new Error('Некорректный SQL: NUL-байт в запросе запрещён.');
  const all = tokenizeSql(source);
  if (!all.length) throw new Error('Пустой SQL-запрос.');
  // Разрешаем ровно одну завершающую точку с запятой; всё остальное — множественные операторы.
  let tokens = all;
  let sql = source;
  if (tokens[tokens.length - 1].kind === 'semicolon') {
    const semi = tokens[tokens.length - 1];
    tokens = tokens.slice(0, -1);
    sql = source.slice(0, semi.start).trimEnd();
  }
  if (!tokens.length) throw new Error('Пустой SQL-запрос.');
  if (tokens.some((token) => token.kind === 'semicolon')) throw new Error('Разрешён только один SQL-оператор за запрос.');

  const first = tokens.find((token) => token.kind === 'word');
  if (!first) throw new Error('Запрос должен начинаться с SELECT, WITH, SHOW, DESCRIBE или EXPLAIN.');
  const firstWord = first.value.toLowerCase();
  if (!READ_FIRST_KEYWORDS.has(firstWord)) {
    throw new Error(`Запросы типа «${first.value}» запрещены: доступен только просмотр данных (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN).`);
  }
  for (const token of tokens) {
    if (token.kind !== 'word') continue;
    const word = token.value.toLowerCase();
    if (BANNED_KEYWORDS.has(word)) {
      throw new Error(`SQL-запрос отклонён: слово «${token.value}» не относится к безопасному чтению. Доступен только просмотр данных.`);
    }
  }
  // Блокирующее чтение FOR SHARE (MySQL 8.0+) и присваивание пользовательской переменной в SELECT
  // не меняют данные, но создают блокировки/побочный эффект сессии. Проверяем пары токенов без учёта комментариев.
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const current = tokens[index];
    const next = tokens[index + 1];
    if (current.kind === 'word' && next.kind === 'word'
      && current.value.toLowerCase() === 'for' && next.value.toLowerCase() === 'share') {
      throw new Error('SQL-запрос отклонён: блокирующее чтение FOR SHARE запрещено. Доступен только безопасный просмотр данных.');
    }
    if (current.kind === 'other' && next.kind === 'other'
      && current.value === ':' && next.value === '=') {
      throw new Error('SQL-запрос отклонён: присваивание переменной (:=) в запросе запрещено. Доступен только безопасный просмотр данных.');
    }
  }
  const normalized = sql.trim();
  if (!/^(select|with|show|describe|desc|explain)\b/i.test(normalized)) {
    throw new Error('Запрос должен начинаться с SELECT, WITH, SHOW, DESCRIBE или EXPLAIN.');
  }
  return {
    sql: normalized,
    kind: firstWord === 'select' || firstWord === 'with' ? 'select' : firstWord === 'show' || firstWord === 'describe' || firstWord === 'desc' ? 'show' : 'explain',
    wrapForLimit: WRAPPABLE_FIRST_KEYWORDS.has(firstWord),
  };
}

// ---------------------------------------------------------------------------
// Ограничение и упаковка результата
// ---------------------------------------------------------------------------

function stringifyCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return `<binary ${value.length} байт>`;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > MAX_CELL_CHARS) return `${value.slice(0, MAX_CELL_CHARS)}… [обрезано, всего ${value.length} симв.]`;
  if (typeof value === 'object') {
    try { return JSON.stringify(value).slice(0, MAX_CELL_CHARS); } catch { return String(value); }
  }
  return value;
}

function normalizeRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) out[key] = stringifyCell(value);
    return out;
  });
}

/** Уменьшает число строк, чтобы JSON-результат гарантированно уместился в лимит токенов инструмента. */
function fitResultSize(result: DbQueryResult): DbQueryResult {
  const size = () => JSON.stringify(result).length;
  if (size() <= MAX_RESULT_CHARS) return result;
  let low = 0;
  let high = result.rows.length;
  // Ищем максимальное количество строк, при котором результат помещается в лимит.
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = { ...result, rows: result.rows.slice(0, mid) };
    if (JSON.stringify(candidate).length <= MAX_RESULT_CHARS) { best = mid; low = mid + 1; } else { high = mid - 1; }
  }
  return {
    ...result,
    rows: result.rows.slice(0, best),
    returnedRows: best,
    truncated: true,
    note: 'Результат сокращён по размеру ответа. Используйте COUNT(*), GROUP BY, агрегатные функции или LIMIT/OFFSET, чтобы получить нужные данные по частям.',
  };
}

// ---------------------------------------------------------------------------
// Публичные операции чтения
// ---------------------------------------------------------------------------

export async function dbListDatabases(): Promise<unknown> {
  const configs = listDbConfigs();
  if (!configs.length) throw new Error('Подключение к базе данных не настроено: добавьте переменные AI_DB_LOCAL_* / AI_DB_REMOTE_* в .env.local и перезапустите приложение.');
  const servers = [];
  for (const config of configs) {
    try {
      const info = await withReadOnlyConnection(config, config.databases[0], async (conn) => {
        const [versionRows] = await conn.query('SELECT VERSION() AS version');
        const version = (versionRows as Record<string, unknown>[])[0]?.version ?? 'неизвестно';
        const placeholders = config.databases.map(() => '?').join(', ');
        const [tableRows] = await conn.query(
          `SELECT TABLE_SCHEMA AS db, COUNT(*) AS objects, SUM(TABLE_TYPE = 'VIEW') AS views FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (${placeholders}) GROUP BY TABLE_SCHEMA`,
          config.databases,
        );
        return { version, tableRows: tableRows as Record<string, unknown>[] };
      });
      const stats = new Map(info.tableRows.map((row) => [String(row.db), { objects: Number(row.objects), views: Number(row.views || 0) }]));
      servers.push({
        server: config.id,
        label: config.label,
        host: config.host,
        version: String(info.version),
        status: 'ok',
        databases: config.databases.map((name) => ({ database: name, tables: stats.get(name)?.objects ?? 0, views: stats.get(name)?.views ?? 0 })),
      });
    } catch (error) {
      servers.push({ server: config.id, label: config.label, host: config.host, status: 'error', error: error instanceof Error ? error.message : 'Ошибка подключения' });
    }
  }
  return { servers, hint: 'Для запроса выберите server (local или remote) и database из списка.' };
}

export async function dbListTables(server: string | undefined, database: string | undefined): Promise<unknown> {
  const config = getDbConfig(server);
  const databases = database ? [canonicalDatabase(config, database)] : config.databases;
  return withReadOnlyConnection(config, databases[0], async (conn) => {
    const placeholders = databases.map(() => '?').join(', ');
    const [rows] = await conn.query(
      `SELECT TABLE_SCHEMA AS database_name, TABLE_NAME AS table_name, TABLE_TYPE AS table_type, ENGINE AS engine, TABLE_ROWS AS approx_rows, TABLE_COMMENT AS comment
       FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (${placeholders}) ORDER BY TABLE_SCHEMA, TABLE_NAME`,
      databases,
    );
    const list = (rows as Record<string, unknown>[]).map((row) => ({
      database: row.database_name,
      table: row.table_name,
      type: row.table_type === 'VIEW' ? 'VIEW' : 'TABLE',
      engine: row.engine ?? null,
      approx_rows: row.approx_rows === null || row.approx_rows === undefined ? null : Number(row.approx_rows),
      comment: row.comment ? String(row.comment) : '',
    }));
    return {
      server: config.id,
      label: config.label,
      databases,
      tables: list,
      note: 'approx_rows — приблизительная оценка числа строк из метаданных (для InnoDB может отличаться). Точное число даёт SELECT COUNT(*).',
    };
  });
}

function quoteIdentifier(name: string): string {
  return `\`${String(name).replace(/`/g, '``')}\``;
}

export async function dbDescribeTable(server: string | undefined, database: string, table: string): Promise<unknown> {
  const config = getDbConfig(server);
  const db = canonicalDatabase(config, database);
  const tableName = String(table || '').trim();
  if (!tableName) throw new Error('Не указано имя таблицы.');
  return withReadOnlyConnection(config, db, async (conn) => {
    const [found] = await conn.query('SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_ROWS, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, tableName]);
    const meta = (found as Record<string, unknown>[])[0];
    if (!meta) throw new Error(`Таблица «${tableName}» не найдена в базе ${db}. Сначала вызовите db_list_tables.`);
    const [columns] = await conn.query(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [db, tableName],
    );
    let indexes: Record<string, unknown>[] = [];
    let ddl: string | null = null;
    try {
      const [indexRows] = await conn.query(
        `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, CARDINALITY, INDEX_TYPE
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [db, tableName],
      );
      indexes = indexRows as Record<string, unknown>[];
    } catch { /* у представлений и некоторых движков индексов нет */ }
    try {
      const isView = String(meta.TABLE_TYPE).toUpperCase() === 'VIEW';
      const [ddlRows] = await conn.query(`SHOW CREATE ${isView ? 'VIEW' : 'TABLE'} ${quoteIdentifier(db)}.${quoteIdentifier(String(meta.TABLE_NAME))}`);
      const row = (ddlRows as Record<string, unknown>[])[0];
      ddl = String(row?.[isView ? 'Create View' : 'Create Table'] ?? '');
    } catch (error) {
      ddl = `DDL недоступен: ${error instanceof Error ? error.message : 'ошибка'}`;
    }
    return {
      server: config.id,
      database: db,
      table: meta.TABLE_NAME,
      type: meta.TABLE_TYPE,
      engine: meta.ENGINE ?? null,
      approx_rows: meta.TABLE_ROWS === null || meta.TABLE_ROWS === undefined ? null : Number(meta.TABLE_ROWS),
      comment: meta.TABLE_COMMENT ?? '',
      columns: (columns as Record<string, unknown>[]).map((col) => ({
        name: col.COLUMN_NAME,
        type: col.COLUMN_TYPE,
        nullable: col.IS_NULLABLE === 'YES',
        key: col.COLUMN_KEY || '',
        default: col.COLUMN_DEFAULT,
        extra: col.EXTRA || '',
        comment: col.COLUMN_COMMENT || '',
      })),
      indexes: indexes.map((idx) => ({
        name: idx.INDEX_NAME,
        unique: Number(idx.NON_UNIQUE) === 0,
        column: idx.COLUMN_NAME,
        seq: idx.SEQ_IN_INDEX,
        cardinality: idx.CARDINALITY === null || idx.CARDINALITY === undefined ? null : Number(idx.CARDINALITY),
        type: idx.INDEX_TYPE,
      })),
      ddl,
    };
  });
}

export async function dbQuery(server: string | undefined, database: string, sqlInput: string, maxRowsArg?: number): Promise<DbQueryResult> {
  const config = getDbConfig(server);
  const db = canonicalDatabase(config, database);
  const validated = validateReadOnlySql(sqlInput);
  const maxRows = Number.isFinite(Number(maxRowsArg)) && Number(maxRowsArg) > 0 ? Math.min(MAX_ALLOWED_ROWS, Math.floor(Number(maxRowsArg))) : config.maxRows;
  return withReadOnlyConnection(config, db, async (conn) => {
    // Ограничение строк добавляется только к SELECT/WITH; SHOW/DESCRIBE/EXPLAIN возвращают немного строк сами.
    const finalSql = validated.wrapForLimit ? `SELECT * FROM (${validated.sql}) AS _ai_readonly_limit LIMIT ${maxRows + 1}` : validated.sql;
    const [raw] = await conn.query({ sql: finalSql, timeout: config.queryTimeoutMs });
    const allRows = normalizeRows((raw as Record<string, unknown>[]) || []);
    const columns = allRows.length ? Object.keys(allRows[0]) : [];
    const tooMany = allRows.length > maxRows;
    let rows = tooMany ? allRows.slice(0, maxRows) : allRows;
    let truncated = tooMany;
    let note: string | undefined = tooMany
      ? `Показаны первые ${maxRows} строк из как минимум ${maxRows + 1}. Чтобы получить остальные, используйте LIMIT/OFFSET или уточните запрос (WHERE, агрегаты).`
      : undefined;
    // SHOW/DESCRIBE без обёртки могут вернуть больше строк, чем maxRows — подрежем и их.
    if (!validated.wrapForLimit && rows.length > maxRows) { rows = rows.slice(0, maxRows); truncated = true; note = `Показаны первые ${maxRows} строк(и).`; }
    const result: DbQueryResult = { server: config.id, database: db, columns, rows, returnedRows: rows.length, maxRows, truncated };
    if (note) result.note = note;
    return fitResultSize(result);
  });
}

/** Проверка подключения без раскрытия секретов (для диагностики). */
export async function dbHealth(): Promise<unknown> {
  return dbListDatabases();
}
