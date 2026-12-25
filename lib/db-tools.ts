import { dbDescribeTable, dbListDatabases, dbListTables, dbQuery } from '@/lib/db-readonly';
import type { OrchestrationTool } from '@/lib/orchestrator-runtime';

/** Инструменты модели для чтения MySQL. Только просмотр — ни один инструмент не изменяет данные. */
export const dbReadOnlyTools: OrchestrationTool[] = [
  {
    type: 'function',
    function: {
      name: 'db_list_databases',
      description: 'Показать настроенные серверы MySQL, их версии и список доступных баз данных с количеством таблиц. Вызывай первым, чтобы узнать серверы и базы.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'db_list_tables',
      description: 'Показать таблицы и представления выбранной базы данных (или всех доступных баз сервера). Возвращает имя, тип, движок, примерное число строк и комментарий.',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', enum: ['local', 'remote'], description: 'Идентификатор сервера из результата db_list_databases. Если сервер не показан среди доступных, он недоступен.' },
          database: { type: 'string', description: 'Точное имя базы данных из db_list_databases. Если не указано — список по всем доступным базам сервера.' },
        },
        required: ['server'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'db_describe_table',
      description: 'Показать структуру таблицы или представления: колонки, типы, ключи, индексы и DDL (SHOW CREATE TABLE/VIEW). Всегда вызывай перед составлением SELECT, чтобы не угадывать имена и типы колонок.',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', enum: ['local', 'remote'] },
          database: { type: 'string', description: 'Имя базы данных.' },
          table: { type: 'string', description: 'Точное имя таблицы или представления.' },
        },
        required: ['server', 'database', 'table'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'db_query',
      description: 'Выполнить ОДИН SQL-запрос только на чтение (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN) к выбранной базе. Любые INSERT/UPDATE/DELETE/DDL и изменение переменных запрещены. Результат ограничен max_rows строками; для больших таблиц используй агрегаты (COUNT, SUM, GROUP BY) или LIMIT/OFFSET. На один ответ пользователя разрешено не более 10 вызовов db_query; вызовы сверх лимита не выполняются и возвращают код DB_QUERY_BUDGET_EXCEEDED.',
      parameters: {
        type: 'object',
        properties: {
          server: { type: 'string', enum: ['local', 'remote'] },
          database: { type: 'string', description: 'Имя базы данных.' },
          sql: { type: 'string', description: 'Один корректный SQL-запрос только на чтение, без завершающей точки с запятой.' },
          max_rows: { type: 'integer', minimum: 1, maximum: 1000, description: 'Сколько строк вернуть (по умолчанию 100).' },
        },
        required: ['server', 'database', 'sql'],
        additionalProperties: false,
      },
    },
  },
];

export function dbSystemPrompt(): string {
  return [
    'Ты — аналитик данных, который работает с базами MySQL через инструменты ТОЛЬКО ДЛЯ ЧТЕНИЯ (db_list_databases, db_list_tables, db_describe_table, db_query).',
    'Правила:',
    '1. У тебя нет права изменять данные или структуру. Никогда не пытайся выполнять INSERT, UPDATE, DELETE, REPLACE, DDL (CREATE/ALTER/DROP/TRUNCATE/RENAME), GRANT, SET, CALL, управление транзакциями, запись в файлы или любые другие изменяющие команды. Если пользователь просит изменить базу — вежливо откажись: доступ только на чтение.',
    '2. Работай по шагам: сначала db_list_databases → затем db_list_tables → db_describe_table для нужных таблиц → затем db_query. Не выдумывай имена таблиц, колонок и значения — проверяй их через инструменты.',
    '3. Идентификаторы серверов (local, remote) и доступность баз определяй только через db_list_databases. Если сервер или база отсутствуют среди доступных, не выдумывай данные. Удалённый сервер может работать на старой версии MySQL без CTE (WITH), оконных функций (OVER), JSON_TABLE — проверяй версию и используй совместимый SQL или сообщи об ограничении.',
    '4. Каждый вызов db_query — ровно один оператор чтения. Если MySQL вернул ошибку, прочитай её и исправь запрос (обычно помогает проверка имён колонок через db_describe_table), но не трать попытки на повтор одной и той же ошибки. За один ответ пользователю разрешено не более 10 вызовов db_query; лимит считается по всему запуску и не сбрасывается после ошибки. Вызов сверх лимита не выполняется и возвращает DB_QUERY_BUDGET_EXCEEDED — после этого отвечай по уже полученным данным и не повторяй запрос.',
    '5. Результат обрезается по числу строк и размеру. Для больших таблиц не делай SELECT * без LIMIT — сначала COUNT(*), затем агрегаты или LIMIT/OFFSET. approx_rows — только приблизительная оценка.',
    '6. В ответе пользователю укажи, какие данные получены (сервер, база, таблицы), приведи ключевые цифры/строки и при необходимости сам SQL-запрос. Отвечай по-русски, кратко и по делу. Если данных нет — скажи об этом, не выдумывай.',
  ].join('\n');
}

export function dbCommandPreview(name: string, args: Record<string, unknown>): string | undefined {
  if (name !== 'db_query') return undefined;
  const sql = String(args.sql || '').replace(/\s+/g, ' ').trim();
  return sql.length > 500 ? `${sql.slice(0, 500)}…` : sql;
}

export async function executeDbReadOnlyTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'db_list_databases') return dbListDatabases();
  if (name === 'db_list_tables') return dbListTables(args.server as string | undefined, args.database as string | undefined);
  if (name === 'db_describe_table') return dbDescribeTable(args.server as string | undefined, String(args.database ?? ''), String(args.table ?? ''));
  if (name === 'db_query') return dbQuery(args.server as string | undefined, String(args.database ?? ''), String(args.sql ?? ''), args.max_rows === undefined ? undefined : Number(args.max_rows));
  throw new Error(`Инструмент недоступен в режиме базы данных: ${name}`);
}
