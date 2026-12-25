/**
 * Клиент-безопасная логика панели памяти: поиск конфликтующих записей
 * для явного разрешения и сборка строгого тела подтверждения.
 * Не импортирует серверный код и не заменяет серверную проверку конфликтов.
 */
export type MemoryConflictCandidate = {
  id: string;
  scope: string;
  projectId: string | null;
  kind: string;
  subject: string;
  value: string;
  status: string;
  expiresAt: number | null;
};

export type MemoryConflictTarget = Pick<
  MemoryConflictCandidate,
  "id" | "scope" | "projectId" | "kind" | "subject"
>;

export type MemoryConfirmBody = {
  action: "confirm";
  expectedVersion: number;
  supersedeConflictIds?: string[];
};

/**
 * Возвращает записи, которые сервер потребует явно заместить при подтверждении
 * target: та же область, проект, вид и subject, статус active/confirmed и
 * неистёкший срок. Сервер остаётся единственным источником истины.
 */
export function findMemoryConflicts<T extends MemoryConflictCandidate>(
  memories: readonly T[],
  target: MemoryConflictTarget,
  now: number,
): T[] {
  return memories.filter(
    (item) =>
      item.id !== target.id &&
      (item.status === "active" || item.status === "confirmed") &&
      item.scope === target.scope &&
      (item.projectId ?? null) === (target.projectId ?? null) &&
      item.kind === target.kind &&
      item.subject === target.subject &&
      (item.expiresAt === null || item.expiresAt > now),
  );
}

/** Вариант для обработчика события UI: текущее время берётся вне рендера. */
export function findMemoryConflictsNow<T extends MemoryConflictCandidate>(
  memories: readonly T[],
  target: MemoryConflictTarget,
): T[] {
  return findMemoryConflicts(memories, target, Date.now());
}

/**
 * Тело PATCH /api/memory/[id] для подтверждения. Пустой список замещения
 * не отправляется: обычное подтверждение без конфликтов не должно выглядеть
 * как разрешение на замещение.
 */
export function buildMemoryConfirmBody(
  expectedVersion: number,
  supersedeConflictIds: readonly string[] = [],
): MemoryConfirmBody {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const rawId of supersedeConflictIds) {
    const id = rawId.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (unique.length === 0) {
    return { action: "confirm", expectedVersion };
  }
  return { action: "confirm", expectedVersion, supersedeConflictIds: unique };
}
