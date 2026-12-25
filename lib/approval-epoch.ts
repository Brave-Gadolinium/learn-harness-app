import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./app-db";

/**
 * Эпоха согласований меняется при старте HTTP-сервера. Согласования,
 * выданные в предыдущей эпохе, недействительны: это исключает их повторное
 * использование после перезапуска. Worker читает эпоху из SQLite и не меняет её.
 */
export function rotateApprovalEpoch(
  db: AppDatabase,
  epoch: string = randomUUID(),
  now: number = Date.now(),
): string {
  db.prepare(
    `INSERT INTO approval_epoch (id, epoch, started_at)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch, started_at = excluded.started_at`,
  ).run(epoch, now);
  return epoch;
}

export function currentApprovalEpoch(db: AppDatabase, now: number = Date.now()): string {
  const row = db.prepare("SELECT epoch FROM approval_epoch WHERE id = 1").get() as
    | { epoch: string }
    | undefined;
  if (row?.epoch) return row.epoch;
  return rotateApprovalEpoch(db, randomUUID(), now);
}
