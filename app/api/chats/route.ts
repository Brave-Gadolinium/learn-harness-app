import { z } from 'zod';
import { createChat, listChats } from '@/lib/chat-db';
import { configuredModel } from '@/lib/ollama';

const createSchema = z.object({ model: z.string().trim().min(1).max(120).optional() });

export async function GET() {
  return Response.json({ chats: listChats() }, { headers: { 'cache-control': 'no-store' } });
}

export async function POST(request: Request) {
  const parsed = createSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return Response.json({ error: 'Некорректные данные чата' }, { status: 400 });
  const chat = createChat(parsed.data.model || configuredModel);
  return Response.json({ chat }, { status: 201 });
}
