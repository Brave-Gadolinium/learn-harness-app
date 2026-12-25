import { z } from 'zod';
import { createChat, listChats } from '@/lib/chat-db';
import { configuredModel } from '@/lib/ollama';
import { isErrorResponse, requireApiSession } from '@/lib/api-security';

const createSchema = z.object({ model: z.string().trim().min(1).max(120).optional() });

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  return Response.json({ chats: listChats() }, { headers: { 'cache-control': 'no-store' } });
}

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const parsed = createSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return Response.json({ error: 'Некорректные данные чата' }, { status: 400 });
  const chat = createChat(parsed.data.model || configuredModel);
  return Response.json({ chat }, { status: 201 });
}
