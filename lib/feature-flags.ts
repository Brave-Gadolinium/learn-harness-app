/**
 * Возможности окружения 0.9 Safety Preview.
 *
 * Опасные режимы (host execution, оркестратор, удалённый MySQL, LAN)
 * намеренно не включаются переменными окружения: у них ещё нет доказанных
 * изолированного runtime, утверждённых профилей проверок и TLS-границы.
 * Значение true в env не является разрешением.
 */

export type RuntimeCapability =
  | "developerMode"
  | "orchestratorExecution"
  | "databaseReadOnly"
  | "databaseRemote"
  | "lanAccess";

export type RuntimeCapabilities = {
  releaseStage: "0.9-safety-preview";
  authRequired: true;
  developerMode: boolean;
  orchestratorExecution: boolean;
  databaseReadOnly: boolean;
  databaseRemote: boolean;
  lanAccess: boolean;
};

export const RELEASE_STAGE = "0.9-safety-preview" as const;

function isEnabled(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

/**
 * Возвращает фактически доступные возможности.
 *
 * `databaseReadOnly` остаётся явным локальным preview-opt-in для синтетической
 * или согласованной локальной БД. Он не открывает удалённые источники и не
 * считается доказательством готовности DB-01..05.
 */
export function getRuntimeCapabilities(
  env: Record<string, string | undefined> = process.env,
): RuntimeCapabilities {
  return {
    releaseStage: RELEASE_STAGE,
    authRequired: true,
    developerMode: false,
    orchestratorExecution: false,
    databaseReadOnly: isEnabled(env.AI_DB_LOCAL_READONLY_PREVIEW),
    databaseRemote: false,
    lanAccess: false,
  };
}

export function isCapabilityEnabled(
  capability: RuntimeCapability,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const caps = getRuntimeCapabilities(env);
  switch (capability) {
    case "developerMode":
      return caps.developerMode;
    case "orchestratorExecution":
      return caps.orchestratorExecution;
    case "databaseReadOnly":
      return caps.databaseReadOnly;
    case "databaseRemote":
      return caps.databaseRemote;
    case "lanAccess":
      return caps.lanAccess;
  }
}

export const FEATURE_DISABLED_MESSAGES: Record<RuntimeCapability, string> = {
  developerMode:
    "Режим разработчика отключён в 0.9 Safety Preview: изолированный runtime и утверждённый профиль проверок ещё не подтверждены на целевом ПК.",
  orchestratorExecution:
    "Оркестратор выполнения отключён в 0.9 Safety Preview: независимые quality gates и изолированный runtime ещё не внедрены. Доступен только просмотр сохранённых журналов.",
  databaseReadOnly:
    "Режим базы данных отключён. Для локального preview задайте AI_DB_LOCAL_READONLY_PREVIEW=true только после проверки read-only прав и подтверждённой отмены запросов.",
  databaseRemote:
    "Удалённый MySQL отключён в 0.9 Safety Preview: TLS-политика, минимальные права и доказуемая отмена запросов не подтверждены.",
  lanAccess:
    "Доступ по LAN отключён в 0.9 Safety Preview: доверенный TLS и утверждённая политика публикации ещё не настроены. Работайте через localhost.",
};
