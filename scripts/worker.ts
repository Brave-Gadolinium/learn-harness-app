import { openAppDatabase } from "../lib/app-db";
import { builtinJobHandlers } from "../lib/jobs/builtin-handlers";
import { defaultWorkerId, startWorker } from "../lib/jobs/worker";

/**
 * Отдельный локальный worker: запускается `npm run worker` и не зависит от
 * вкладки браузера или HTTP-процесса Next.js.
 */
async function main(): Promise<void> {
  if (process.env.WORKER_DISABLED === "1") {
    console.log("[worker] disabled by WORKER_DISABLED=1");
    return;
  }
  const db = openAppDatabase();
  const workerId = process.env.WORKER_ID?.trim() || defaultWorkerId();
  const leaseMs = Number(process.env.WORKER_LEASE_MS ?? "15000");
  const pollMs = Number(process.env.WORKER_POLL_MS ?? "500");
  if (!Number.isFinite(leaseMs) || leaseMs < 1000 || leaseMs > 600000) {
    throw new Error("WORKER_LEASE_MS must be between 1000 and 600000");
  }
  const loop = startWorker(db, {
    workerId,
    leaseMs,
    pollMs,
    handlers: builtinJobHandlers,
  });
  console.log(`[worker] started id=${workerId} leaseMs=${leaseMs} db=${db.name}`);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] stopping (${signal})`);
    await loop.stop();
    try {
      db.close();
    } catch {
      // Соединение могло быть уже закрыто.
    }
    console.log("[worker] stopped");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("[worker] fatal:", error instanceof Error ? error.message : "unknown");
  process.exitCode = 1;
});
