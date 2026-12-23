import { z } from 'zod';
import { deleteChat, getChat, listMessages } from '@/lib/chat-db';

const idSchema = z.coerce.number().int().positive();

export async function GET(_request: Request, context: RouteContext<'/api/chats/[id]'>) {
  const { id: rawId } = await context.params;
  const id = idSchema.safeParse(rawId);
  if (!id.success) return Response.json({ error: 'Некорректный id чата' }, { status: 400 });
  const chat = getChat(id.data);
  if (!chat) return Response.json({ error: 'Чат не найден' }, { status: 404 });
  return Response.json({ chat, messages: listMessages(id.data) }, { headers: { 'cache-control': 'no-store' } });
}

export async function DELETE(_request: Request, context: RouteContext<'/api/chats/[id]'>) {
  const { id: rawId } = await context.params;
  const id = idSchema.safeParse(rawId);
  if (!id.success) return Response.json({ error: 'Некорректный id чата' }, { status: 400 });
  if (!getChat(id.data)) return Response.json({ error: 'Чат не найден' }, { status: 404 });
  deleteChat(id.data);
  return Response.json({ ok: true });
}
