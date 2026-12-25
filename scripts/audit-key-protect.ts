import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { AuditChainKeyError, normalizeAuditChainKey } from "../lib/audit-chain";
import {
  DpapiError,
  protectDpapiSecret,
  serializeDpapiEnvelope,
} from "../lib/dpapi";

const USAGE = `Использование:
  npm run audit:key-protect -- --in <обычный-файл-ключа> --out <dpapi-файл-ключа>

Создаёт Windows DPAPI (CurrentUser) конверт для ключа HMAC audit_log.
Исходный ключ: не менее 32 и не более 1024 символов, без NUL. Выходной файл
создаётся только если его ещё нет; путь и содержимое ключа не печатаются.`;

function parseArgs(argv: string[]): { input: string; output: string } {
  let input: string | null = null;
  let output: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--in" || arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new ArgError();
      if (arg === "--in") {
        if (input !== null) throw new ArgError();
        input = value;
      } else {
        if (output !== null) throw new ArgError();
        output = value;
      }
      i += 1;
    } else {
      throw new ArgError();
    }
  }
  if (!input || !output) throw new ArgError();
  return { input, output };
}

class ArgError extends Error {}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  try {
    const { input, output } = parseArgs(argv);
    const stat = lstatSync(input);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("input is not a regular file");
    if (stat.size > 16 * 1024) throw new Error("input is too large");
    const raw = readFileSync(input, "utf8");
    if (raw.length > 16 * 1024) throw new Error("input is too large");
    let text = raw;
    if (text.endsWith("\r\n")) text = text.slice(0, -2);
    else if (text.endsWith("\n") || text.endsWith("\r")) text = text.slice(0, -1);
    const key = normalizeAuditChainKey(text);
    if (key === null) throw new AuditChainKeyError();
    const serialized = serializeDpapiEnvelope(protectDpapiSecret(key));
    writeFileSync(output, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    console.log("DPAPI-файл ключа создан (Windows CurrentUser).");
  } catch (error) {
    if (error instanceof AuditChainKeyError) {
      console.error(`[${error.code}] ${error.message}`);
    } else if (error instanceof DpapiError) {
      console.error(`[${error.code}] ${error.message}`);
    } else if (error instanceof ArgError) {
      console.error(USAGE);
    } else {
      console.error("Не удалось создать DPAPI-файл ключа: проверьте аргументы и права доступа.");
    }
    process.exitCode = 1;
  }
}

main();
