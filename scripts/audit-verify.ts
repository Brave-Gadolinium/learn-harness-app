import { openAppDatabase } from "../lib/app-db";
import { AuditChainKeyError, verifyAuditChain } from "../lib/audit-chain";

const db = openAppDatabase();
try {
  try {
    const result = verifyAuditChain(db);
    if (result.ok) {
      console.log(`Аудит: проверено ${result.checked} записей, цепочка целостна.`);
    } else {
      console.error(
        `[${result.reason}] Цепочка аудита нарушена: проверено ${result.checked} записей, проблемная запись ${result.brokenAtId ?? "не определена"}.`,
      );
      process.exitCode = 1;
    }
  } catch (error) {
    if (error instanceof AuditChainKeyError) {
      console.error(`[${error.code}] ${error.message}`);
    } else if (error instanceof Error) {
      console.error(`[AUDIT_CHAIN_VERIFY_FAILED] Не удалось проверить цепочку аудита: ${error.message}`);
    } else {
      console.error("[AUDIT_CHAIN_VERIFY_FAILED] Не удалось проверить цепочку аудита.");
    }
    process.exitCode = 1;
  }
} finally {
  db.close();
}
