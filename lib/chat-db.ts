import { getAppDb } from './app-db';

export type Chat = {
  id: number;
  title: string;
  model: string;
  createdAt: string;
  updatedAt: string;
};

export type ChatMessage = {
  id: number;
  chatId: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model: string | null;
  createdAt: string;
};

const now = () => new Date().toISOString();

export function listChats(): Chat[] {
  const sqlite = getAppDb();
  return sqlite.prepare(`
    SELECT id, title, model, created_at AS createdAt, updated_at AS updatedAt
    FROM chats ORDER BY updated_at DESC, id DESC
  `).all() as Chat[];
}

export function getChat(id: number): Chat | undefined {
  const sqlite = getAppDb();
  return sqlite.prepare(`
    SELECT id, title, model, created_at AS createdAt, updated_at AS updatedAt
    FROM chats WHERE id = ?
  `).get(id) as Chat | undefined;
}

export function createChat(model: string, title = 'Новый чат'): Chat {
  const sqlite = getAppDb();
  const timestamp = now();
  const result = sqlite.prepare(`
    INSERT INTO chats(title, model, created_at, updated_at) VALUES (?, ?, ?, ?)
  `).run(title, model, timestamp, timestamp);
  return getChat(Number(result.lastInsertRowid))!;
}

export function updateChat(id: number, patch: { title?: string; model?: string }): Chat {
  const sqlite = getAppDb();
  const current = getChat(id);
  if (!current) throw new Error('Чат не найден');
  const title = patch.title ?? current.title;
  const model = patch.model ?? current.model;
  sqlite.prepare(`UPDATE chats SET title = ?, model = ?, updated_at = ? WHERE id = ?`)
    .run(title, model, now(), id);
  return getChat(id)!;
}

export function deleteChat(id: number): void {
  const sqlite = getAppDb();
  sqlite.prepare('DELETE FROM chats WHERE id = ?').run(id);
}

export function listMessages(chatId: number): ChatMessage[] {
  const sqlite = getAppDb();
  return sqlite.prepare(`
    SELECT id, chat_id AS chatId, role, content, model, created_at AS createdAt
    FROM messages WHERE chat_id = ? ORDER BY created_at ASC, id ASC
  `).all(chatId) as ChatMessage[];
}

export function addMessage(chatId: number, role: ChatMessage['role'], content: string, model?: string): ChatMessage {
  const sqlite = getAppDb();
  const result = sqlite.prepare(`
    INSERT INTO messages(chat_id, role, content, model, created_at) VALUES (?, ?, ?, ?, ?)
  `).run(chatId, role, content, model ?? null, now());
  sqlite.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), chatId);
  return sqlite.prepare(`
    SELECT id, chat_id AS chatId, role, content, model, created_at AS createdAt
    FROM messages WHERE id = ?
  `).get(Number(result.lastInsertRowid)) as ChatMessage;
}

export function renameFromFirstPrompt(chatId: number, prompt: string): Chat {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  const title = clean.length > 48 ? `${clean.slice(0, 48)}…` : clean || 'Новый чат';
  return updateChat(chatId, { title });
}
