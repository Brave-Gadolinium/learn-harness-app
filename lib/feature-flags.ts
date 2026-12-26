/**
 * Возможности локального окружения.
 *
 * Локальные режимы (host execution в разрешённых папках, оркестратор и
 * локальная БД только на чтение) включены по умолчанию для владельца
 * этого однопользовательского приложения. Владелец может отключить каждый
 * из них явным `false`/`0` в env.
 *
 * Удалённый MySQL и LAN по-прежнему недоступны: для них нет подтверждённой
 * TLS-границы, минимальных прав и политики публикации.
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

export const DEVELOPER_MODE_ENABLED_ENV = "AI_DEVELOPER_MODE_ENABLED";
export const ORCHESTRATOR_ENABLED_ENV = "AI_ORCHESTRATOR_ENABLED";
export const DB_READONLY_PREVIEW_ENV = "AI_DB_LOCAL_READONLY_PREVIEW";

/**
 * Локальный режим включён, пока владелец явно не выключил его в env.
 * Это позволяет использовать уже реализованные режимы без правки `.env.local`
 * и одновременно оставляет аварийный выключатель `false`/`0`.
 */
function isEnabledByDefault(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

export function getRuntimeCapabilities(
  env: Record<string, string | undefined> = process.env,
): RuntimeCapabilities {
  return {
    releaseStage: RELEASE_STAGE,
    authRequired: true,
    developerMode: isEnabledByDefault(env[DEVELOPER_MODE_ENABLED_ENV]),
    orchestratorExecution: isEnabledByDefault(env[ORCHESTRATOR_ENABLED_ENV]),
    databaseReadOnly: isEnabledByDefault(env[DB_READONLY_PREVIEW_ENV]),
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
    "Режим разработчика отключён настройкой сервера. Включите его, удалив AI_DEVELOPER_MODE_ENABLED=false (или задав 1/true) и перезапустив приложение.",
  orchestratorExecution:
    "Оркестратор production-задач отключён настройкой сервера. Включите его, удалив AI_ORCHESTRATOR_ENABLED=false (или задав 1/true) и перезапустив приложение.",
  databaseReadOnly:
    "Режим базы данных (только чтение) отключён настройкой сервера. Включите его, удалив AI_DB_LOCAL_READONLY_PREVIEW=false (или задав 1/true) и перезапустив приложение.",
  databaseRemote:
    "Удалённый MySQL отключён в 0.9 Safety Preview: TLS-политика, минимальные права и доказуемая отмена запросов не подтверждены.",
  lanAccess:
    "Доступ по LAN отключён в 0.9 Safety Preview: доверенный TLS и утверждённая политика публикации ещё не настроены. Работайте через localhost.",
};
