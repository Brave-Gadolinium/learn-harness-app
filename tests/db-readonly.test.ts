import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalDatabase, validateReadOnlySql, type DbServerConfig } from '../lib/db-readonly';

test('разрешает одиночные запросы чтения', () => {
  assert.equal(validateReadOnlySql('SELECT 1').kind, 'select');
  assert.equal(validateReadOnlySql('SELECT * FROM users;').sql, 'SELECT * FROM users');
  assert.equal(validateReadOnlySql('  WITH x AS (SELECT 1 AS n) SELECT * FROM x  ').kind, 'select');
  assert.equal(validateReadOnlySql('SHOW TABLES').kind, 'show');
  assert.equal(validateReadOnlySql('DESCRIBE users').kind, 'show');
  assert.equal(validateReadOnlySql('DESC users').kind, 'show');
  assert.equal(validateReadOnlySql('EXPLAIN SELECT * FROM users').kind, 'explain');
  assert.equal(validateReadOnlySql('select lower(name) from users').wrapForLimit, true);
  assert.equal(validateReadOnlySql('SHOW TABLES').wrapForLimit, false);
});

test('строковые литералы и quoted-идентификаторы не вызывают ложных срабатываний', () => {
  assert.doesNotThrow(() => validateReadOnlySql("SELECT 'insert update delete drop' AS message"));
  assert.doesNotThrow(() => validateReadOnlySql('SELECT * FROM users WHERE note = "create table"'));
  assert.doesNotThrow(() => validateReadOnlySql('SELECT `update`, `delete` FROM `drop`'));
  assert.doesNotThrow(() => validateReadOnlySql("SELECT 'оно''с ; UPDATE users' AS x"));
  assert.doesNotThrow(() => validateReadOnlySql('SELECT * FROM users -- update users set x=1\n'));
});

test('отклоняет изменяющие команды', () => {
  const cases = [
    'INSERT INTO users VALUES (1)',
    'UPDATE users SET name = \'x\'',
    'DELETE FROM users',
    'REPLACE INTO users VALUES (1)',
    'CREATE TABLE t (id int)',
    'ALTER TABLE users ADD COLUMN x int',
    'DROP TABLE users',
    'TRUNCATE TABLE users',
    'RENAME TABLE a TO b',
    'GRANT ALL ON *.* TO x',
    'REVOKE SELECT ON *.* FROM x',
    'CALL p()',
    'SET GLOBAL read_only = 0',
    'SET @a = 1',
    'BEGIN',
    'COMMIT',
    'ROLLBACK',
    'LOAD DATA INFILE \'x\' INTO TABLE users',
    'SELECT 1 INTO OUTFILE \'/tmp/x\'',
    'SELECT * FROM users FOR UPDATE',
    'SELECT * FROM users LOCK IN SHARE MODE',
    'SELECT SLEEP(100)',
    'SELECT GET_LOCK(\'x\', 10)',
    'HANDLER users OPEN',
    'OPTIMIZE TABLE users',
    'ANALYZE TABLE users',
    'WITH x AS (SELECT 1) DELETE FROM users',
    'WITH x AS (SELECT 1) UPDATE users SET a = 1',
  ];
  for (const sql of cases) {
    assert.throws(() => validateReadOnlySql(sql), new RegExp('запрещ|отклонён|Доступен только'), sql);
  }
});

test('отклоняет множественные операторы и комментарии-трюки', () => {
  assert.throws(() => validateReadOnlySql('SELECT 1; SELECT 2'), /один SQL-оператор/);
  assert.throws(() => validateReadOnlySql('SELECT 1; DROP TABLE users'), /один SQL-оператор/);
  assert.throws(() => validateReadOnlySql('SELECT 1 /*!50000 , SLEEP(10) */'), /Комментарии/);
  assert.throws(() => validateReadOnlySql('/*!50000 DROP TABLE users */'), /Комментарии/);
  assert.throws(() => validateReadOnlySql(''), /Пустой/);
  assert.throws(() => validateReadOnlySql(';;'), /Пустой|один SQL-оператор/);
  assert.throws(() => validateReadOnlySql("SELECT 'unterminated"), /незакрытая кавычка/);
  assert.throws(() => validateReadOnlySql('TABLE users'), /Запросы типа/);
  assert.throws(() => validateReadOnlySql('VALUES ROW(1)'), /Запросы типа/);
});

test('отклоняет блокирующее чтение FOR SHARE и присваивание переменных в SELECT', () => {
  const cases = [
    'SELECT * FROM users FOR SHARE',
    'SELECT * FROM users FOR SHARE NOWAIT',
    'SELECT * FROM users FOR SHARE OF users SKIP LOCKED',
    'SELECT * FROM users FOR\nSHARE',
    'SELECT * FROM users FOR -- комментарий\nSHARE',
    'WITH x AS (SELECT 1) SELECT * FROM x FOR SHARE',
    'SELECT @x := 1',
    'SELECT @x:=@x+1, @y := \'a\'',
  ];
  for (const sql of cases) {
    assert.throws(() => validateReadOnlySql(sql), /FOR SHARE|присваивание|отклонён/, sql);
  }
  assert.doesNotThrow(() => validateReadOnlySql("SELECT 'FOR SHARE' AS note, 'a := b' AS value"));
  assert.doesNotThrow(() => validateReadOnlySql("SELECT * FROM users WHERE note = 'FOR SHARE' OR note = ':='"));
  assert.doesNotThrow(() => validateReadOnlySql('SELECT 1--2 AS arithmetic'));
});

test('не скрывает токены за Unicode-пробелом после -- и отклоняет NUL-байт', () => {
  assert.throws(() => validateReadOnlySql('SELECT 1 --\u00a0FOR SHARE'), /FOR SHARE/);
  assert.throws(() => validateReadOnlySql("SELECT 1 --\u00a0INTO OUTFILE '/tmp/x'"), /отклонён|запрещ/);
  assert.throws(() => validateReadOnlySql('SELECT 1\u0000'), /NUL/);
});

test('отклоняет дополнительные опасные функции и ожидания', () => {
  const cases = [
    'SELECT RELEASE_ALL_LOCKS()',
    "SELECT WAIT_FOR_EXECUTED_GTID_SET('x', 1)",
    "SELECT WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS('x', 1)",
    "SELECT sys_eval('id')",
    "SELECT SYS_EXEC('id')",
    "SELECT sys_get('x')",
    "SELECT sys_set('x', 'y')",
  ];
  for (const sql of cases) {
    assert.throws(() => validateReadOnlySql(sql), /отклонён/, sql);
  }
  assert.doesNotThrow(() => validateReadOnlySql("SELECT LOWER(name), COALESCE(name, 'x') FROM users"));
  assert.doesNotThrow(() => validateReadOnlySql('SELECT LAST_INSERT_ID() AS id'));
});

test('canonicalDatabase допускает только настроенные базы без учёта регистра', () => {
  const config: DbServerConfig = { id: 'local', label: 'Локальный MySQL', host: '127.0.0.1', port: 3306, user: 'ai_readonly', password: 'x', databases: ['bestportal_copy', 'ya_market'], maxRows: 100, queryTimeoutMs: 15000 };
  assert.equal(canonicalDatabase(config, 'BESTPORTAL_COPY'), 'bestportal_copy');
  assert.equal(canonicalDatabase(config, 'ya_market'), 'ya_market');
  assert.throws(() => canonicalDatabase(config, 'mysql'), /недоступна/);
  assert.throws(() => canonicalDatabase(config, 'ya_market; DROP DATABASE ya_market'), /недоступна/);
});
