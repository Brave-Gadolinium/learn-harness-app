import { z } from 'zod';
import { deleteChat, getChat, listMessages } from '@/lib/chat-db';
import { isErrorResponse, requireApiSession } from '@/lib/api-security';

const idSchema = z.coerce.number().int().positive();
type ChatRouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: ChatRouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const { id: rawId } = await context.params;
  const id = idSchema.safeParse(rawId);
  if (!id.success) return Response.json({ error: 'Некорректный id чата' }, { status: 400 });
  const chat = getChat(id.data);
  if (!chat) return Response.json({ error: 'Чат не найден' }, { status: 404 });
  return Response.json({ chat, messages: listMessages(id.data) }, { headers: { 'cache-control': 'no-store' } });
}

export async function DELETE(request: Request, context: ChatRouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const { id: rawId } = await context.params;
  const id = idSchema.safeParse(rawId);
  if (!id.success) return Response.json({ error: 'Некорректный id чата' }, { status: 400 });
  if (!getChat(id.data)) return Response.json({ error: 'Чат не найден' }, { status: 404 });
  deleteChat(id.data);
  return Response.json({ ok: true });
}
