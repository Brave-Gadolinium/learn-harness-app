import test from 'node:test';
import assert from 'node:assert/strict';
import { clipText, estimateTokens, fitMessages, promptTokenBudget, totalTokens, type BudgetMessage } from '../lib/context-budget';

test('оценка токенов растёт с длиной текста', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('привет') >= 2);
  assert.ok(estimateTokens('a'.repeat(300)) > estimateTokens('a'.repeat(30)));
});

test('бюджет промпта оставляет запас на ответ модели', () => {
  assert.ok(promptTokenBudget(8192) < 8192);
  assert.ok(promptTokenBudget(8192) >= 512);
  assert.equal(promptTokenBudget(100), 512);
});

test('fitMessages сохраняет системный промпт и самые свежие сообщения', () => {
  const history: BudgetMessage[] = [
    { role: 'system', content: 'Ты локальный помощник.' },
    { role: 'user', content: 'старый вопрос '.repeat(200) },
    { role: 'assistant', content: 'старый ответ '.repeat(200) },
    { role: 'user', content: 'новый вопрос' },
  ];
  const fitted = fitMessages(history, 200);
  assert.equal(fitted[0].role, 'system');
  assert.equal(fitted[fitted.length - 1].content, 'новый вопрос');
  assert.ok(totalTokens(fitted) <= 200);
});

test('fitMessages обрезает слишком длинное последнее сообщение, но не теряет его', () => {
  const fitted = fitMessages([{ role: 'user', content: 'очень длинный текст '.repeat(1000) }], 200);
  assert.equal(fitted.length, 1);
  assert.ok(fitted[0].content.length > 0);
  assert.ok(totalTokens(fitted) <= 200);
});

test('clipText сохраняет начало и конец длинного вывода инструмента', () => {
  const text = `НАЧАЛО ${'x'.repeat(3000)} КОНЕЦ`;
  const clipped = clipText(text, 500);
  assert.ok(clipped.length <= 500);
  assert.match(clipped, /^НАЧАЛО/);
  assert.match(clipped, /КОНЕЦ$/);
});
