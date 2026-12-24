'use client';

import { memo } from 'react';
import { Copy } from 'lucide-react';
import MessageBody from './MessageBody';
import type { Message } from '../types';

type MessageListProps = {
  messages: Message[];
  streaming: boolean;
  orchestratorMode: boolean;
  onCopy: (content: string) => void;
  onQuickPrompt: (text: string) => void;
};

type MessageItemProps = {
  message: Message;
  streamingTarget: boolean;
  orchestratorMode: boolean;
  onCopy: (content: string) => void;
};

const MessageItem = memo(function MessageItem({ message, streamingTarget, orchestratorMode, onCopy }: MessageItemProps) {
  return (
    <article className={`message ${message.role}`}>
      <div className="avatar">{message.role === 'user' ? 'Вы' : 'AI'}</div>
      <div className="message-content">
        <div className="message-label">
          {message.role === 'user' ? 'Вы' : orchestratorMode ? 'Оркестратор · локально' : 'Qwen · локально'}
        </div>
        <div className="markdown">
          <MessageBody content={message.content} />
          {streamingTarget && <span className="cursor" />}
        </div>
        {message.role === 'assistant' && message.content && (
          <button className="copy-button" onClick={() => onCopy(message.content)}>
            <Copy size={14} /> Копировать
          </button>
        )}
      </div>
    </article>
  );
});

export default function MessageList({ messages, streaming, orchestratorMode, onCopy, onQuickPrompt }: MessageListProps) {
  if (messages.length === 0) {
    return (
      <div className="messages-panel">
        <div className="welcome-card">
          <div className="welcome-icon">✦</div>
          <h2>{orchestratorMode ? 'Оркестратор production-задач' : 'Приватный помощник на Qwen'}</h2>
          <p>
            {orchestratorMode
              ? 'Опишите задачу целиком. Аналитик уточнит требования, а затем роли по очереди доведут проект до проверенного результата.'
              : 'Задайте вопрос, попросите объяснить код или помогите себе с идеей. Ответ генерируется локальной моделью через Ollama.'}
          </p>
          <div className="quick-prompts">
            <button
              onClick={() =>
                onQuickPrompt(
                  orchestratorMode
                    ? 'Создай production-приложение каталога товаров с поиском и тестами.'
                    : 'Объясни простыми словами, как работает рекурсия.',
                )
              }
            >
              {orchestratorMode ? 'Запустить проект' : 'Объяснить тему'}
            </button>
            <button onClick={() => onQuickPrompt('Проверь этот план и предложи улучшения.')}>Проверить план</button>
            <button
              onClick={() =>
                onQuickPrompt(
                  orchestratorMode
                    ? 'Сделай веб-приложение для учёта продаж и подготовь его к запуску.'
                    : 'Напиши небольшой пример на TypeScript.',
                )
              }
            >
              {orchestratorMode ? 'Учёт продаж' : 'Написать код'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="messages-panel">
      {messages.map((message, index) =>
        message.role === 'system' ? null : (
          <MessageItem
            key={message.id}
            message={message}
            streamingTarget={streaming && index === messages.length - 1}
            orchestratorMode={orchestratorMode}
            onCopy={onCopy}
          />
        ),
      )}
    </div>
  );
}
