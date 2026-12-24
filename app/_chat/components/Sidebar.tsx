import { MessageSquare, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import type { Chat } from '../types';

type SidebarProps = {
  chats: Chat[];
  currentChatId: number | null;
  open: boolean;
  ollamaAvailable: boolean | null;
  onClose: () => void;
  onNewChat: () => void;
  onSelectChat: (id: number) => void;
  onRemoveChat: (id: number) => void;
};

export default function Sidebar({
  chats,
  currentChatId,
  open,
  ollamaAvailable,
  onClose,
  onNewChat,
  onSelectChat,
  onRemoveChat,
}: SidebarProps) {
  return (
    <aside className={`sidebar ${open ? 'is-open' : ''}`}>
      <div className="sidebar-head">
        <div className="brand-mark">⌁</div>
        <div>
          <strong>Локальный AI</strong>
          <span>QWEN WORKSPACE</span>
        </div>
        <button className="icon-button mobile-only" onClick={onClose} aria-label="Закрыть меню">
          <X size={18} />
        </button>
      </div>
      <button className="new-chat-button" onClick={onNewChat}>
        <Plus size={18} /> Новый чат
      </button>
      <div className="history-label">ИСТОРИЯ ДИАЛОГОВ</div>
      <div className="chat-list">
        {chats.length === 0 && <div className="empty-history">Здесь появятся сохранённые чаты.</div>}
        {chats.map((chat) => (
          <div className={`chat-list-row ${chat.id === currentChatId ? 'active' : ''}`} key={chat.id}>
            <button onClick={() => onSelectChat(chat.id)}>
              <MessageSquare size={15} />
              <span>{chat.title}</span>
            </button>
            <button className="delete-chat" onClick={() => onRemoveChat(chat.id)} aria-label="Удалить чат">
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="sidebar-foot">
        <div className="local-badge">
          <ShieldCheck size={17} />
          <div>
            <b>Данные локально</b>
            <span>Запросы не уходят в облако</span>
          </div>
        </div>
        <div className="runtime-line">
          <span className={ollamaAvailable ? 'status-dot online' : 'status-dot'} /> Ollama {ollamaAvailable ? 'подключён' : 'недоступен'}
        </div>
      </div>
    </aside>
  );
}
