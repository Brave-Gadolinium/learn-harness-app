export function formatBytes(bytes: number) {
  return bytes ? `${(bytes / 1024 ** 3).toFixed(1)} ГБ` : '';
}

export function formatDuration(milliseconds: number) {
  return milliseconds < 1000 ? `${milliseconds} мс` : `${(milliseconds / 1000).toFixed(1)} с`;
}

export function looksSensitive(value: string) {
  return [
    /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i,
    /(?:\+?\d[\d ()-]{8,}\d)/,
    /(?:парол|password|секрет|secret|токен|token|api[_ -]?key)/i,
    /(?:sk-[a-z0-9]{20,}|ghp_[a-z0-9]{20,})/i,
  ].some((pattern) => pattern.test(value));
}

const RUN_STATUS_LABELS: Record<string, string> = {
  running: 'выполняется',
  waiting_for_clarification: 'ждут уточнений',
  completed: 'завершён',
  blocked: 'заблокирован проверками',
  error: 'ошибка',
  stopped: 'остановлен',
};

export function runStatusLabel(status: string) {
  return RUN_STATUS_LABELS[status] ?? status;
}
