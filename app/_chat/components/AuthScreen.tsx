'use client';

import { useState, type FormEvent } from 'react';
import { LockKeyhole, ShieldCheck } from 'lucide-react';
import type { AuthSession } from '../types';

type AuthScreenProps = {
  initialized: boolean;
  onAuthenticated: (session: AuthSession) => void;
};

export default function AuthScreen({ initialized, onAuthenticated }: AuthScreenProps) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isSetup = !initialized;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (isSetup && password !== confirm) {
      setError('Пароли не совпадают.');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(isSetup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-local-ai-client': '1' },
        body: JSON.stringify(isSetup ? { name, password } : { password }),
      });
      const data = await response.json().catch(() => ({})) as Partial<AuthSession> & { error?: string; retryAfterSeconds?: number };
      if (!response.ok) {
        if (response.status === 429 && data.retryAfterSeconds) {
          throw new Error(`Слишком много попыток. Повторите через ${data.retryAfterSeconds} с.`);
        }
        throw new Error(data.error || `Ошибка входа HTTP ${response.status}`);
      }
      if (!data.authenticated || !data.csrfToken || !data.capabilities) {
        throw new Error('Сервер вернул неполный ответ входа.');
      }
      setPassword('');
      setConfirm('');
      onAuthenticated({
        initialized: true,
        authenticated: true,
        owner: data.owner,
        csrfToken: data.csrfToken,
        expiresAt: data.expiresAt,
        idleExpiresAt: data.idleExpiresAt,
        capabilities: data.capabilities,
      });
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'Не удалось выполнить вход.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen">
      <section className="auth-card" aria-labelledby="auth-title">
        <div className="auth-brand">
          <div className="brand-mark">⌁</div>
          <div>
            <strong>Локальный AI</strong>
            <span>0.9 SAFETY PREVIEW · ТОЛЬКО LOCALHOST</span>
          </div>
        </div>
        <div className="auth-heading">
          <LockKeyhole size={22} />
          <div>
            <h1 id="auth-title">{isSetup ? 'Настройка владельца' : 'Вход владельца'}</h1>
            <p>
              {isSetup
                ? 'Создайте единственную локальную учётную запись. Пароль хранится только как солёный хеш.'
                : 'Интерфейс, история чатов и результаты доступны только после входа.'}
            </p>
          </div>
        </div>
        <form className="auth-form" onSubmit={(event) => void submit(event)}>
          {isSetup && (
            <label>
              Имя владельца
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="username"
                maxLength={80}
                required
                disabled={busy}
                placeholder="Например, владелец"
              />
            </label>
          )}
          <label>
            Пароль
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={isSetup ? 'new-password' : 'current-password'}
              minLength={isSetup ? 12 : 1}
              maxLength={200}
              required
              disabled={busy}
            />
          </label>
          {isSetup && (
            <>
              <label>
                Повторите пароль
                <input
                  type="password"
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                  autoComplete="new-password"
                  minLength={12}
                  maxLength={200}
                  required
                  disabled={busy}
                />
              </label>
              <p className="auth-hint">Не менее 12 символов. Не используйте пароль от Windows или других сервисов.</p>
            </>
          )}
          {error && <div className="auth-error" role="alert" aria-live="assertive">{error}</div>}
          <button className="auth-submit" type="submit" disabled={busy}>
            {busy ? 'Подождите…' : isSetup ? 'Создать владельца и войти' : 'Войти'}
          </button>
        </form>
        <div className="auth-note">
          <ShieldCheck size={16} />
          <span>
            Доступ по локальной сети в этой версии отключён. Настройка первого запуска не публикуется в LAN.
          </span>
        </div>
      </section>
    </div>
  );
}
