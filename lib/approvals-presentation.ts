/**
 * Чистые подписи и правила отображения согласований для интерфейса.
 *
 * Модуль намеренно не импортирует серверный lib/approvals.ts (node:crypto и БД),
 * чтобы его можно было безопасно использовать в клиентском компоненте.
 */

export type ApprovalStatusView =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "revoked"
  | "consumed";

const STATUS_LABELS: Record<ApprovalStatusView, string> = {
  pending: "Ожидает решения",
  approved: "Разрешено",
  denied: "Отклонено",
  expired: "Истекло",
  revoked: "Отозвано",
  consumed: "Использовано",
};

const ACTION_LABELS: Record<string, string> = {
  "file.delete": "Удаление файла",
  "file.move": "Перемещение файла",
  "file.apply_patch": "Изменение файла",
  "command.run": "Запуск команды",
  "git.commit": "Создание коммита",
  "dependency.install": "Установка зависимости",
  "data.export": "Экспорт данных",
};

export function approvalStatusLabel(status: string): string {
  return STATUS_LABELS[status as ApprovalStatusView] ?? status;
}

export function approvalActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

/**
 * Кнопки решения доступны только для ожидающего согласования, срок которого
 * ещё не истёк по часам клиента. Это лишь удобство интерфейса: окончательную
 * проверку статуса, срока, версии и bindingHash всегда выполняет сервер.
 */
export function isApprovalDecidable(
  approval: { status: string; expiresAt: number },
  now: number,
): boolean {
  return (
    approval.status === "pending" &&
    Number.isFinite(approval.expiresAt) &&
    Number.isFinite(now) &&
    approval.expiresAt > now
  );
}

/**
 * Отзыв владельцем доступен для ожидающего или уже разрешённого согласования
 * с неистёкшим сроком. Это лишь отображение: сервер сам проверяет статус,
 * срок, версию, bindingHash и сессию-владельца, а также сериализует отзыв
 * с одноразовым погашением approval исполнителем.
 */
export function isApprovalRevocable(
  approval: { status: string; expiresAt: number },
  now: number,
): boolean {
  return (
    (approval.status === "pending" || approval.status === "approved") &&
    Number.isFinite(approval.expiresAt) &&
    Number.isFinite(now) &&
    approval.expiresAt > now
  );
}
