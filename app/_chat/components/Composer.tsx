'use client';

import type { RefObject } from 'react';
import { Send, Square } from 'lucide-react';

type ComposerProps = {
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onForceSend: () => void;
  onStop: () => void;
  streaming: boolean;
  context: number;
  sensitiveWarning: boolean;
  onDismissWarning: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
};

export default function Composer({
  draft,
  onDraftChange,
  onSend,
  onForceSend,
  onStop,
  streaming,
  context,
  sensitiveWarning,
  onDismissWarning,
  textareaRef,
}: ComposerProps) {
  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      onSend();
    }
  }

  return (
    <div className="composer-wrap">
      {sensitiveWarning && (
        <div className="sensitive-warning">
          <div>
            <b>В сообщении могут быть приватные данные.</b>
            <span>Проверьте текст. Он останется на этом компьютере, но его получит локальная модель.</span>
          </div>
          <div className="warning-actions">
            <button onClick={onDismissWarning}>Изменить</button>
            <button className="danger-button" onClick={onForceSend}>
              Отправить всё равно
            </button>
          </div>
        </div>
      )}
      <div className="composer">
        <textarea
          ref={textareaRef}
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Напишите сообщение…"
          rows={3}
          disabled={streaming}
          aria-label="Сообщение"
        />
        <div className="composer-bottom">
          <span>Ctrl + Enter — отправить · {context.toLocaleString('ru-RU')} токенов контекста</span>
          {streaming ? (
            <button className="stop-button" onClick={onStop}>
              <Square size={15} /> Остановить
            </button>
          ) : (
            <button className="send-button" onClick={onSend} disabled={!draft.trim()}>
              <Send size={16} /> Отправить
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
