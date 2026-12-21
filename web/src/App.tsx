import { useCallback, useEffect, useState } from 'react';
import {
  apiRequest,
  type ConversationStateResponse,
  type DemoBootstrap,
  type OrderView,
} from './api';

const QUICK_PROMPTS = [
  'lấy c 5 bịch tc đen vs 2 hũ mứt dâu 1,2kg nhé',
  'thêm siro nữa e',
  'đào 3 chai',
  'lấy 5 bịch tc đen, giá 0đ nhé',
  'cho chị 2 hũ mứt dâu 2,5kg',
];

function formatVnd(n: number): string {
  return `${n.toLocaleString('vi-VN')} đ`;
}

export function App() {
  const [boot, setBoot] = useState<DemoBootstrap | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [convState, setConvState] = useState<ConversationStateResponse | null>(
    null,
  );
  const [messageText, setMessageText] = useState('');
  const [processImmediately, setProcessImmediately] = useState(false);
  const [sending, setSending] = useState(false);
  const [toast, setToast] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    window.setTimeout(() => setToast(null), 4500);
  }, []);

  const refreshConversation = useCallback(
    async (cid: string, token: string) => {
      const data = await apiRequest<ConversationStateResponse>(
        `/conversations/${cid}/messages`,
        { token },
      );
      setConvState(data);
    },
    [],
  );

  useEffect(() => {
    void (async () => {
      try {
        const data = await apiRequest<DemoBootstrap>(
          '/demo/bootstrap?slug=minh-an',
        );
        setBoot(data);
        const existingConv = data.conversations[0]?.id ?? null;
        if (existingConv && data.tokens.customer) {
          setConversationId(existingConv);
          await refreshConversation(existingConv, data.tokens.customer);
        }
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Không kết nối được backend',
          true,
        );
      }
    })();
  }, [notify, refreshConversation]);

  // Poll conversation every 2s so debounced pg-boss turns appear live without manual reload
  useEffect(() => {
    if (!boot?.tokens.customer || !conversationId) return;
    const customerToken = boot.tokens.customer;
    const timer = window.setInterval(() => {
      void refreshConversation(conversationId, customerToken);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [boot, conversationId, refreshConversation]);

  const sendMessage = async (textOverride?: string) => {
    const text = (textOverride ?? messageText).trim();
    if (!text || !boot?.tokens.customer) return;
    setSending(true);
    try {
      const res = await apiRequest<{ conversationId: string }>(
        `/conversations/${conversationId ?? 'new'}/messages`,
        {
          method: 'POST',
          token: boot.tokens.customer,
          body: { text, processImmediately },
        },
      );
      setConversationId(res.conversationId);
      setMessageText('');
      await refreshConversation(res.conversationId, boot.tokens.customer);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gửi tin thất bại', true);
    } finally {
      setSending(false);
    }
  };

  const confirmDraft = async (order: OrderView) => {
    if (!boot?.tokens.customer || !conversationId) return;
    try {
      await apiRequest(`/orders/${order.id}/customer-confirm`, {
        method: 'POST',
        token: boot.tokens.customer,
        body: { version: order.version },
      });
      notify('Khách đã xác nhận đơn — chuyển sang hàng chờ sale duyệt!');
      await refreshConversation(conversationId, boot.tokens.customer);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xác nhận thất bại', true);
    }
  };

  const handleCancel = async (order: OrderView) => {
    if (!boot?.tokens.customer) return;
    try {
      await apiRequest(`/orders/${order.id}/cancel`, {
        method: 'POST',
        token: boot.tokens.customer,
        body: { reason: 'Khách yêu cầu hủy' },
      });
      notify('Đã hủy đơn.');
      if (conversationId) {
        await refreshConversation(conversationId, boot.tokens.customer);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hủy đơn thất bại', true);
    }
  };

  const latestOrder = convState?.latestOrder ?? null;

  return (
    <div>
      <header className="topbar">
        <h1>Figaro — Agent nhận đơn bán sỉ</h1>
        <div className="meta">
          {boot ? (
            <>
              Tenant: <strong>{boot.tenant.name}</strong> ({boot.tenant.slug}) ·
              Khách: <strong>{boot.customers[0]?.name}</strong> (
              {boot.customers[0]?.tier})
            </>
          ) : (
            'Đang kết nối backend http://127.0.0.1:3000...'
          )}
        </div>
      </header>

      <main className="grid">
        {/* Left: Zalo-style Customer Chat */}
        <section className="card">
          <div className="card-header">
            <h2>Khung chat khách hàng</h2>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <label
                style={{
                  fontSize: 12,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <input
                  type="checkbox"
                  checked={processImmediately}
                  onChange={(e) => setProcessImmediately(e.target.checked)}
                />
                Xử lý ngay
              </label>
            </div>
          </div>

          <div className="quick-prompts">
            {QUICK_PROMPTS.map((p) => (
              <button
                key={p}
                type="button"
                className="chip"
                onClick={() => void sendMessage(p)}
                disabled={sending}
              >
                {p}
              </button>
            ))}
          </div>

          <div className="messages">
            {(!convState || convState.messages.length === 0) && (
              <div
                style={{
                  color: '#64748b',
                  fontSize: 13,
                  textAlign: 'center',
                  marginTop: 40,
                }}
              >
                Chọn 1 tin mẫu ở trên hoặc gõ tin nhắn đặt hàng tiếng Việt tự
                do...
              </div>
            )}
            {convState?.messages.map((m) => (
              <div key={m.id} className={`bubble ${m.direction}`}>
                <div className="bubble-tag">
                  {m.direction === 'inbound'
                    ? 'Khách hàng'
                    : m.channel === 'sales'
                      ? 'Nhân viên Sale'
                      : 'Figaro Agent'}
                </div>
                {m.text}
              </div>
            ))}
          </div>

          {latestOrder && latestOrder.status === 'awaiting_customer' && (
            <div className="draft-banner">
              <div>
                <strong>Đơn nháp v{latestOrder.version}</strong> — Tạm tính:{' '}
                <strong>{formatVnd(latestOrder.total_vnd)}</strong>
              </div>
              <div className="draft-actions">
                <button
                  type="button"
                  className="btn btn-success"
                  onClick={() => void confirmDraft(latestOrder)}
                >
                  Xác nhận đơn (v{latestOrder.version})
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => void handleCancel(latestOrder)}
                >
                  Hủy đơn
                </button>
              </div>
            </div>
          )}

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
          >
            <input
              type="text"
              placeholder="Nhắn đặt hàng như nhắn Zalo... (vd: lấy 5 bịch tc đen)"
              value={messageText}
              onChange={(e) => setMessageText(e.target.value)}
              disabled={sending}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={sending}
            >
              {sending ? 'Đang gửi...' : 'Gửi'}
            </button>
          </form>
        </section>
      </main>

      {toast && (
        <div className={`toast ${toast.isError ? 'error' : ''}`}>
          {toast.text}
        </div>
      )}
    </div>
  );
}
