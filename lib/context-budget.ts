/**
 * Оценка размера контекста и обрезка истории сообщений.
 *
 * Токенизатор модели недоступен до запроса к Ollama, поэтому используем
 * консервативную эвристику: в смешанном русском/английском тексте и коде
 * один токен занимает примерно 3 символа. Наша цель — не точный подсчёт,
 * а гарантия того, что запрос не вытеснит системный промпт и задачу.
 */

export type BudgetMessage = { role: string; content: string };

export const CHARS_PER_TOKEN = 3;
export const MIN_PROMPT_BUDGET = 512;
export const TOOL_RESULT_LIMIT = 16_000;
const TRUNCATION_MARKER = '\n\n[… фрагмент сокращён из-за лимита контекста …]\n\n';

export function estimateTokens(text: string): number {
  return text ? Math.ceil(text.length / CHARS_PER_TOKEN) : 0;
}

export function messageTokens(message: BudgetMessage): number {
  return estimateTokens(message.content) + 4;
}

export function totalTokens(messages: BudgetMessage[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}

/** Сколько токенов можно отдать истории, оставив запас на ответ модели. */
export function promptTokenBudget(contextWindow: number): number {
  return Math.max(MIN_PROMPT_BUDGET, Math.floor(contextWindow * 0.75));
}

/** Обрезает слишком длинный текст, сохраняя начало и конец. */
export function clipText(text: string, maxChars = TOOL_RESULT_LIMIT): string {
  if (text.length <= maxChars) return text;
  const room = Math.max(0, maxChars - TRUNCATION_MARKER.length);
  const head = Math.ceil(room * 0.7);
  const tail = Math.max(0, room - head);
  return `${text.slice(0, head)}${TRUNCATION_MARKER}${tail ? text.slice(-tail) : ''}`;
}

/**
 * Оставляет системные сообщения и наиболее свежую часть истории.
 * Если самое новое сообщение не влезает целиком, оно обрезается.
 */
export function fitMessages<T extends BudgetMessage>(messages: T[], maxTokens: number): T[] {
  if (messages.length === 0 || totalTokens(messages) <= maxTokens) return [...messages];

  const system = messages.filter((message) => message.role === 'system');
  const rest = messages.filter((message) => message.role !== 'system');
  let remaining = maxTokens - totalTokens(system);
  if (remaining < MIN_PROMPT_BUDGET) remaining = Math.floor(maxTokens / 2);

  const keptNewestFirst: T[] = [];
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const message = rest[index];
    const cost = messageTokens(message);
    if (cost <= remaining) {
      keptNewestFirst.push(message);
      remaining -= cost;
      continue;
    }
    if (keptNewestFirst.length === 0) {
      const chars = Math.max(0, remaining * CHARS_PER_TOKEN);
      keptNewestFirst.push({ ...message, content: clipText(message.content, chars) });
    }
    break;
  }
  const kept = keptNewestFirst.reverse();
  // Не начинаем историю с «висячего» результата инструмента без его ассистента.
  while (kept.length > 0 && kept[0].role === 'tool') kept.shift();
  return [...system, ...kept];
}
