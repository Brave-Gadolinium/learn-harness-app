import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { AppDatabase } from "./app-db";
import { appendAuditEntry } from "./audit-chain";

export const SESSION_COOKIE = "local_ai_session";
export const CSRF_HEADER = "x-csrf-token";
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_MAX_MEM = 96 * 1024 * 1024;
const SALT_BYTES = 16;

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_IDLE_MS = 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const THROTTLE_KEY = "login:owner";

export type OwnerRecord = {
  id: number;
  name: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
};

export type SessionPolicy = {
  ttlMs: number;
  idleMs: number;
};

export type SessionRecord = {
  sessionId: string;
  ownerId: number;
  ownerName: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleExpiresAt: number;
};

export type IssuedSession = {
  token: string;
  csrfToken: string;
  session: SessionRecord;
};

export type AuthContext = {
  sessionId: string;
  ownerId: number;
  ownerName: string;
  csrfToken: string;
  expiresAt: number;
  idleExpiresAt: number;
};

export type CreateSessionOptions = {
  now?: number;
  ttlMs?: number;
  idleMs?: number;
  userAgent?: string | null;
  ip?: string | null;
};

export type AuditEventInput = {
  actor?: string;
  action: string;
  target?: string | null;
  result: "success" | "failure" | "denied";
  requestId?: string | null;
  details?: Record<string, unknown> | null;
  at?: number;
};

function cryptoError(): never {
  throw new Error("AUTH_CRYPTO_FAILED");
}

export function sessionTimeoutPolicy(
  env: Record<string, string | undefined> = process.env,
): SessionPolicy {
  const ttlHours = Number(env.SESSION_TTL_HOURS);
  const idleMinutes = Number(env.SESSION_IDLE_MINUTES);
  const ttlMs =
    Number.isFinite(ttlHours) && ttlHours >= 1 && ttlHours <= 168
      ? Math.floor(ttlHours * 60 * 60 * 1000)
      : DEFAULT_TTL_MS;
  const requestedIdle =
    Number.isFinite(idleMinutes) && idleMinutes >= 5 && idleMinutes <= 1440
      ? Math.floor(idleMinutes * 60 * 1000)
      : DEFAULT_IDLE_MS;
  return { ttlMs, idleMs: Math.min(requestedIdle, ttlMs) };
}

/** Минимальная политика пароля: длина и отказ от тривиальных повторов. */
export function passwordPolicyError(password: unknown): string | null {
  if (typeof password !== "string") return "Пароль обязателен.";
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Пароль должен содержать не менее ${MIN_PASSWORD_LENGTH} символов.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Пароль слишком длинный (максимум ${MAX_PASSWORD_LENGTH} символов).`;
  }
  if (!password.trim()) return "Пароль не может состоять из одних пробелов.";
  if (/^(.)\1+$/u.test(password)) return "Пароль слишком простой: используйте разные символы.";
  const lower = password.toLowerCase();
  const trivial = new Set([
    "passwordpassword",
    "qwertyqwerty",
    "123456789012",
    "1234567890123",
    "000000000000",
    "111111111111",
    "local-assistant",
    "localassistant",
  ]);
  if (trivial.has(lower)) return "Пароль слишком распространённый.";
  return null;
}

export function hashPassword(password: string, salt?: Buffer): string {
  if (passwordPolicyError(password)) throw new Error("WEAK_PASSWORD");
  const actualSalt = salt ?? randomBytes(SALT_BYTES);
  if (actualSalt.length < SALT_BYTES) throw new Error("WEAK_SALT");
  const derived = scryptSync(password, actualSalt, SCRYPT_KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAX_MEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${actualSalt.toString("base64")}$${derived.toString("base64")}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  try {
    const parts = storedHash.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P) return false;
    const salt = Buffer.from(parts[4], "base64");
    const expected = Buffer.from(parts[5], "base64");
    if (salt.length < SALT_BYTES || expected.length !== SCRYPT_KEY_LENGTH) return false;
    const actual = scryptSync(password, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAX_MEM,
    });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function deriveCsrfToken(sessionToken: string): string {
  return createHmac("sha256", Buffer.from(sessionToken, "utf8"))
    .update("local-ai-csrf-v1")
    .digest("base64url");
}

export function verifyCsrfToken(ctx: Pick<AuthContext, "csrfToken">, candidate: string | null): boolean {
  if (!candidate) return false;
  try {
    const expected = Buffer.from(ctx.csrfToken, "utf8");
    const actual = Buffer.from(candidate, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

type OwnerRow = {
  id: number;
  name: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
};

export function getOwner(db: AppDatabase): OwnerRecord | null {
  const row = db.prepare("SELECT * FROM owner WHERE id = 1").get() as OwnerRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    passwordHash: row.password_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isOwnerInitialized(db: AppDatabase): boolean {
  return Boolean(db.prepare("SELECT 1 FROM owner WHERE id = 1").get());
}

/**
 * Создаёт единственного владельца. Повторная попытка отклоняется, включая гонку:
 * ограничение id=1 обеспечивается схемой.
 */
export function createOwner(
  db: AppDatabase,
  input: { name: string; password: string },
  now: number = Date.now(),
): OwnerRecord {
  const name = input.name.trim();
  if (!name || name.length > 80) throw new Error("OWNER_NAME_INVALID");
  const policy = passwordPolicyError(input.password);
  if (policy) throw new Error(`PASSWORD_WEAK:${policy}`);
  if (getOwner(db)) throw new Error("OWNER_ALREADY_INITIALIZED");
  const passwordHash = hashPassword(input.password);
  const timestamp = new Date(now).toISOString();
  try {
    db.prepare(
      "INSERT INTO owner (id, name, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?, ?)",
    ).run(name, passwordHash, timestamp, timestamp);
  } catch (error) {
    if (error instanceof Error && /UNIQUE|CONSTRAINT/i.test(error.message)) {
      throw new Error("OWNER_ALREADY_INITIALIZED");
    }
    throw error;
  }
  return {
    id: 1,
    name,
    passwordHash,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function authenticateOwner(
  db: AppDatabase,
  password: string,
): OwnerRecord | null {
  const owner = getOwner(db);
  if (!owner) return null;
  if (!verifyPassword(password, owner.passwordHash)) return null;
  return owner;
}

type SessionRow = {
  id: string;
  owner_id: number;
  owner_name: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  idle_expires_at: number;
  revoked_at: number | null;
};

export function cleanupExpiredSessions(db: AppDatabase, now: number = Date.now()): number {
  const info = db
    .prepare("DELETE FROM sessions WHERE expires_at <= ? OR idle_expires_at <= ?")
    .run(now, now);
  return info.changes;
}

export function createSession(
  db: AppDatabase,
  owner: Pick<OwnerRecord, "id" | "name">,
  options: CreateSessionOptions = {},
): IssuedSession {
  const now = options.now ?? Date.now();
  const globalPolicy = sessionTimeoutPolicy();
  const ttlMs = options.ttlMs ?? globalPolicy.ttlMs;
  const idleMs = Math.min(options.idleMs ?? globalPolicy.idleMs, ttlMs);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(token);
  const sessionId = randomUUID();
  const expiresAt = now + ttlMs;
  const idleExpiresAt = now + idleMs;
  const userAgent = (options.userAgent ?? "").slice(0, 300) || null;
  const ip = (options.ip ?? "").slice(0, 64) || null;

  cleanupExpiredSessions(db, now);
  db.prepare(
    `INSERT INTO sessions
      (id, owner_id, token_hash, created_at, last_seen_at, expires_at, idle_expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(sessionId, owner.id, tokenHash, now, now, expiresAt, idleExpiresAt, userAgent, ip);

  return {
    token,
    csrfToken: deriveCsrfToken(token),
    session: {
      sessionId,
      ownerId: owner.id,
      ownerName: owner.name,
      tokenHash,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      idleExpiresAt,
    },
  };
}

/**
 * Проверяет cookie-токен по хешу, абсолютный и скользящий срок.
 * В БД сохраняется только SHA-256 токена; исходный токен обновляет last_seen.
 */
export function validateSessionToken(
  db: AppDatabase,
  token: string | null | undefined,
  now: number = Date.now(),
  policy: SessionPolicy = sessionTimeoutPolicy(),
): AuthContext | null {
  if (!token || token.length < 32 || token.length > 200) return null;
  const tokenHash = hashSessionToken(token);
  const row = db
    .prepare(
      `SELECT s.id, s.owner_id, o.name AS owner_name, s.token_hash,
              s.created_at, s.last_seen_at, s.expires_at, s.idle_expires_at, s.revoked_at
       FROM sessions s JOIN owner o ON o.id = s.owner_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL`,
    )
    .get(tokenHash) as SessionRow | undefined;
  if (!row) return null;
  if (now >= row.expires_at || now >= row.idle_expires_at) return null;

  const idleMs = Math.min(policy.idleMs, policy.ttlMs);
  const renewedIdle = Math.min(now + idleMs, row.expires_at);
  db.prepare(
    "UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ? AND revoked_at IS NULL",
  ).run(now, renewedIdle, row.id);

  return {
    sessionId: row.id,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    csrfToken: deriveCsrfToken(token),
    expiresAt: row.expires_at,
    idleExpiresAt: renewedIdle,
  };
}

export function revokeSessionByToken(
  db: AppDatabase,
  token: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!token) return false;
  const info = db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
    .run(now, hashSessionToken(token));
  return info.changes > 0;
}

export function revokeSessionById(
  db: AppDatabase,
  sessionId: string,
  now: number = Date.now(),
): boolean {
  const info = db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .run(now, sessionId);
  return info.changes > 0;
}

export function revokeAllSessions(
  db: AppDatabase,
  ownerId: number = 1,
  now: number = Date.now(),
): number {
  const info = db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL")
    .run(now, ownerId);
  return info.changes;
}

type ThrottleRow = {
  failures: number;
  window_started_at: number;
  locked_until: number | null;
};

export type LoginThrottleState = {
  allowed: boolean;
  retryAfterSeconds: number;
  failures: number;
};

export function getLoginThrottle(
  db: AppDatabase,
  now: number = Date.now(),
): LoginThrottleState {
  const row = db
    .prepare("SELECT failures, window_started_at, locked_until FROM auth_throttle WHERE key = ?")
    .get(THROTTLE_KEY) as ThrottleRow | undefined;
  if (!row) return { allowed: true, retryAfterSeconds: 0, failures: 0 };
  if (row.locked_until && row.locked_until > now) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((row.locked_until - now) / 1000)),
      failures: row.failures,
    };
  }
  if (now - row.window_started_at >= LOGIN_WINDOW_MS) {
    return { allowed: true, retryAfterSeconds: 0, failures: 0 };
  }
  return { allowed: true, retryAfterSeconds: 0, failures: row.failures };
}

/** Фиксирует неуспешный вход; после порога блокирует даже корректный пароль до истечения окна. */
export function registerLoginFailure(
  db: AppDatabase,
  now: number = Date.now(),
): LoginThrottleState {
  const apply = db.transaction((): LoginThrottleState => {
    const row = db
      .prepare("SELECT failures, window_started_at, locked_until FROM auth_throttle WHERE key = ?")
      .get(THROTTLE_KEY) as ThrottleRow | undefined;
    const resetWindow =
      !row ||
      now - row.window_started_at >= LOGIN_WINDOW_MS ||
      (row.locked_until !== null && row.locked_until <= now);
    const failures = resetWindow ? 1 : row.failures + 1;
    const windowStartedAt = resetWindow ? now : row.window_started_at;
    const locked = failures >= MAX_LOGIN_FAILURES;
    const lockedUntil = locked ? now + LOGIN_LOCK_MS : null;
    db.prepare(
      `INSERT INTO auth_throttle (key, failures, window_started_at, locked_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         failures = excluded.failures,
         window_started_at = excluded.window_started_at,
         locked_until = excluded.locked_until`,
    ).run(THROTTLE_KEY, failures, windowStartedAt, lockedUntil);
    return {
      allowed: !locked,
      retryAfterSeconds: locked ? Math.ceil(LOGIN_LOCK_MS / 1000) : 0,
      failures,
    };
  });
  return apply();
}

export function clearLoginFailures(db: AppDatabase): void {
  db.prepare("DELETE FROM auth_throttle WHERE key = ?").run(THROTTLE_KEY);
}

/** Добавляет запись аудита. Вызывающий код обязан передавать только безопасные метаданные. */
export function writeAudit(db: AppDatabase, event: AuditEventInput): void {
  let detailsJson: string | null = null;
  if (event.details) {
    try {
      detailsJson = JSON.stringify(event.details);
    } catch {
      detailsJson = null;
    }
  }
  appendAuditEntry(db, {
    at: event.at ?? Date.now(),
    actor: event.actor ?? "anonymous",
    action: event.action,
    target: event.target ?? null,
    result: event.result,
    requestId: event.requestId ?? null,
    detailsJson,
  });
}

export function listAudit(
  db: AppDatabase,
  limit: number = 100,
): Array<{
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  result: string;
  requestId: string | null;
  details: unknown;
}> {
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 50, 1), 500);
  const rows = db
    .prepare(
      "SELECT id, at, actor, action, target, result, request_id, details_json FROM audit_log ORDER BY id DESC LIMIT ?",
    )
    .all(safeLimit) as Array<{
    id: number;
    at: number;
    actor: string;
    action: string;
    target: string | null;
    result: string;
    request_id: string | null;
    details_json: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action,
    target: row.target,
    result: row.result,
    requestId: row.request_id,
    details: row.details_json ? JSON.parse(row.details_json) : null,
  }));
}

export function assertAuthCryptoAvailable(): void {
  if (typeof scryptSync !== "function") cryptoError();
}
