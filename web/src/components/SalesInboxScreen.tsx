import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiRequest,
  type ConversationStateResponse,
  type StaffConversationItem,
} from '../api';
import { formatTime, formatVnd, shortOrderId, tierLabel } from '../format';
import { BackIcon, RefreshIcon, SendIcon } from './Icons';

export function SalesInboxScreen({
  token,
  isMobile,
  onNotify,
  onOpenOrderTab,
}: {
  token: string;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onOpenOrderTab: () => void;
}) {
  const [conversations, setConversations] = useState<StaffConversationItem[]>(
    [],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [thread, setThread] = useState<ConversationStateResponse | null>(null);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);

  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ conversations: StaffConversationItem[] }>(
        '/conversations?limit=50',
        { token },
      );
      setConversations(res.conversations);
      if (!selectedId && !isMobile && res.conversations[0]) {
        setSelectedId(res.conversations[0].id);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải hộp thư', true);
    } finally {
      setLoading(false);
    }
  }, [token, selectedId, isMobile, onNotify]);

  const loadThread = useCallback(
    async (convId: string) => {
      try {
        const res = await apiRequest<ConversationStateResponse>(
          `/conversations/${convId}/messages`,
          { token },
        );
        // A late answer for another conversation is dropped
        if (selectedRef.current === convId) setThread(res);
      } catch (err) {
        onNotify(
          err instanceof Error ? err.message : 'Lỗi tải hội thoại',
          true,
        );
      }
    },
    [token, onNotify],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    setThread(null);
    setReply('');
    if (selectedId) void loadThread(selectedId);
  }, [selectedId, loadThread]);

  function refresh() {
    void loadList();
    if (selectedId) void loadThread(selectedId);
  }

  async function sendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId || !reply.trim()) return;
    setSending(true);
    try {
      await apiRequest(`/conversations/${selectedId}/messages`, {
        method: 'POST',
        token,
        body: { text: reply.trim() },
      });
      setReply('');
      await Promise.all([loadThread(selectedId), loadList()]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Gửi tin thất bại', true);
    } finally {
      setSending(false);
    }
  }

  async function toggleBot(pause: boolean) {
    if (!selectedId) return;
    try {
      await apiRequest(
        `/conversations/${selectedId}/${pause ? 'takeover' : 'release'}`,
        { method: 'POST', token },
      );
      onNotify(
        pause ? 'Đã tiếp quản hội thoại (tạm dừng bot)' : 'Đã bật lại bot',
      );
      await Promise.all([loadThread(selectedId), loadList()]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Thao tác thất bại', true);
    }
  }

  const selectedConv = conversations.find((c) => c.id === selectedId);

  const threadPanel =
    selectedId && thread ? (
      <div className="v2-card">
        <div className="v2-row">
          <div>
            <strong>{selectedConv?.customerName ?? 'Hội thoại'}</strong>
            <div className="v2-mut">
              {selectedConv ? tierLabel(selectedConv.customerTier) : ''} ·{' '}
              {thread.conversation.bot_paused
                ? 'Bot đang tạm dừng'
                : 'Bot đang bật'}
            </div>
          </div>
          <div className="btn-group">
            <button
              type="button"
              className="v2-btn q"
              onClick={() => void toggleBot(!thread.conversation.bot_paused)}
            >
              {thread.conversation.bot_paused ? 'Bật lại bot' : 'Tiếp quản'}
            </button>
            {thread.latestOrder ? (
              <button type="button" className="v2-btn" onClick={onOpenOrderTab}>
                Đơn #{shortOrderId(thread.latestOrder.id)} (
                {formatVnd(thread.latestOrder.total_vnd)})
              </button>
            ) : null}
          </div>
        </div>
        <div
          className="v2-mobile-stack"
          style={{ maxHeight: 380, overflowY: 'auto', padding: '4px 0' }}
        >
          {thread.messages.map((m) => (
            <div
              key={m.id}
              className={`v2-card ${m.direction === 'outbound' ? 'sel' : ''}`}
            >
              <div className="v2-row">
                <span className="v2-mut">
                  {m.direction === 'inbound'
                    ? 'Khách'
                    : `Nhân viên/Bot (${m.channel})`}
                </span>
                <span className="v2-mut">{formatTime(m.created_at)}</span>
              </div>
              <div>{m.text}</div>
            </div>
          ))}
          {thread.messages.length === 0 ? (
            <span className="v2-mut">Chưa có tin nhắn.</span>
          ) : null}
        </div>
        <form className="v2-row" onSubmit={(e) => void sendReply(e)}>
          <input
            className="v2-input"
            style={{ flex: 1 }}
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder="Nhắn trả lời khách (tự động tạm dừng bot)…"
          />
          <button
            type="submit"
            className="v2-ibtn p"
            aria-label="Gửi tin nhắn"
            title="Gửi tin nhắn"
            disabled={sending || !reply.trim()}
          >
            <SendIcon />
          </button>
        </form>
      </div>
    ) : (
      <div className="v2-card">
        <span className="v2-mut">Chọn một hội thoại để xem tin nhắn.</span>
      </div>
    );

  if (isMobile) {
    if (selectedId) {
      return (
        <div className="v2-mobile-stack">
          <button
            type="button"
            className="v2-btn q"
            onClick={() => setSelectedId(null)}
          >
            <BackIcon /> Danh sách hội thoại
          </button>
          {threadPanel}
        </div>
      );
    }
    return (
      <div className="v2-mobile-stack">
        <div className="v2-row">
          <h2 className="v2-h2">Hộp thư ({conversations.length})</h2>
          <button
            type="button"
            className="v2-ibtn"
            aria-label="Làm mới hộp thư"
            title="Làm mới"
            onClick={refresh}
            disabled={loading}
          >
            <RefreshIcon />
          </button>
        </div>
        {conversations.map((c) => (
          <button
            key={c.id}
            type="button"
            className="v2-card v2-click"
            onClick={() => setSelectedId(c.id)}
          >
            <div className="v2-row">
              <strong>{c.customerName}</strong>
              <span className="v2-mut">{formatTime(c.updatedAt)}</span>
            </div>
            <div className="v2-mut">
              {c.lastMessage?.text ?? 'Chưa có tin nhắn'}
            </div>
          </button>
        ))}
        {!loading && conversations.length === 0 ? (
          <div className="v2-card">
            <span className="v2-mut">Chưa có hội thoại nào.</span>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      <div className="v2-row">
        <h2 className="v2-h2">Hộp thư khách hàng ({conversations.length})</h2>
        <button
          type="button"
          className="v2-ibtn"
          aria-label="Làm mới hộp thư"
          title="Làm mới"
          onClick={refresh}
          disabled={loading}
        >
          <RefreshIcon />
        </button>
      </div>
      <div
        style={{
          display: 'grid',
          gap: 16,
          gridTemplateColumns: '300px minmax(0, 1fr)',
          alignItems: 'start',
        }}
      >
        <div className="v2-mobile-stack">
          {conversations.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`v2-card v2-click ${selectedId === c.id ? 'sel' : ''}`}
              onClick={() => setSelectedId(c.id)}
            >
              <div className="v2-row">
                <strong>{c.customerName}</strong>
                <span className="v2-mut">{formatTime(c.updatedAt)}</span>
              </div>
              <div className="v2-mut">
                {c.botPaused ? 'Đã tiếp quản · ' : ''}
                {c.lastMessage?.text ?? 'Chưa có tin nhắn'}
              </div>
            </button>
          ))}
          {!loading && conversations.length === 0 ? (
            <div className="v2-card">
              <span className="v2-mut">Chưa có hội thoại nào.</span>
            </div>
          ) : null}
        </div>
        {threadPanel}
      </div>
    </div>
  );
}
