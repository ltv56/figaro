import { useCallback, useEffect, useState } from 'react';
import {
  apiRequest,
  type AuditEventView,
  type ConversationStateResponse,
  type DemoBootstrap,
  type OrderView,
  type SearchCandidateView,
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

function statusBadgeClass(status: string): string {
  if (status === 'awaiting_review') return 'badge badge-review';
  if (status === 'confirmed') return 'badge badge-confirmed';
  if (status === 'cancelled') return 'badge badge-cancelled';
  if (status === 'rejected') return 'badge badge-rejected';
  return 'badge badge-awaiting';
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

  const [tab, setTab] = useState<'queue' | 'all' | 'search' | 'audit'>('queue');
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEventView[]>([]);
  const [auditOrderId, setAuditOrderId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('tc den');
  const [searchResults, setSearchResults] = useState<SearchCandidateView[]>([]);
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

  const refreshOrders = useCallback(
    async (salesToken: string, status: 'awaiting_review' | 'all') => {
      const data = await apiRequest<{ orders: OrderView[] }>(
        `/review-queue?status=${status}`,
        { token: salesToken },
      );
      setOrders(data.orders);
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
        await refreshOrders(data.tokens.sales, 'awaiting_review');
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Không kết nối được backend',
          true,
        );
      }
    })();
  }, [notify, refreshConversation, refreshOrders]);

  useEffect(() => {
    if (!boot) return;
    if (tab === 'queue') {
      void refreshOrders(boot.tokens.sales, 'awaiting_review');
    } else if (tab === 'all') {
      void refreshOrders(boot.tokens.sales, 'all');
    }
  }, [boot, tab, refreshOrders]);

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
      await refreshOrders(
        boot.tokens.sales,
        tab === 'all' ? 'all' : 'awaiting_review',
      );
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
        headers: {
          'idempotency-key': `ui-confirm-${order.id}-v${order.version}`,
        },
        body: { version: order.version },
      });
      notify('Khách đã xác nhận đơn — chuyển sang hàng chờ sale duyệt!');
      await refreshConversation(conversationId, boot.tokens.customer);
      await refreshOrders(
        boot.tokens.sales,
        tab === 'all' ? 'all' : 'awaiting_review',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xác nhận thất bại', true);
    }
  };

  const handleApprove = async (order: OrderView) => {
    if (!boot) return;
    try {
      await apiRequest(`/orders/${order.id}/approve`, {
        method: 'POST',
        token: boot.tokens.sales,
        headers: {
          'idempotency-key': `ui-approve-${order.id}-v${order.version}-${crypto.randomUUID()}`,
          'if-match': String(order.version),
        },
      });
      notify(`Đã duyệt đơn & giữ hàng (${formatVnd(order.total_vnd)})`);
      if (conversationId && boot.tokens.customer) {
        await refreshConversation(conversationId, boot.tokens.customer);
      }
      await refreshOrders(
        boot.tokens.sales,
        tab === 'all' ? 'all' : 'awaiting_review',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Duyệt đơn thất bại', true);
    }
  };

  const handleReject = async (order: OrderView) => {
    if (!boot) return;
    try {
      await apiRequest(`/orders/${order.id}/reject`, {
        method: 'POST',
        token: boot.tokens.sales,
        headers: { 'if-match': String(order.version) },
        body: { reason: 'Sale từ chối từ màn hình duyệt' },
      });
      notify('Đã trả lại đơn.');
      await refreshOrders(
        boot.tokens.sales,
        tab === 'all' ? 'all' : 'awaiting_review',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Từ chối thất bại', true);
    }
  };

  const handleCancel = async (order: OrderView, asCustomer: boolean) => {
    if (!boot) return;
    try {
      await apiRequest(`/orders/${order.id}/cancel`, {
        method: 'POST',
        token: asCustomer ? boot.tokens.customer : boot.tokens.sales,
        body: {
          reason: asCustomer ? 'Khách yêu cầu hủy' : 'Sale hủy đơn & nhả kho',
        },
      });
      notify(asCustomer ? 'Đã hủy đơn.' : 'Đã hủy đơn và nhả hàng về kho.');
      if (conversationId && boot.tokens.customer) {
        await refreshConversation(conversationId, boot.tokens.customer);
      }
      await refreshOrders(
        boot.tokens.sales,
        tab === 'all' ? 'all' : 'awaiting_review',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Hủy đơn thất bại', true);
    }
  };

  const toggleTakeover = async () => {
    if (!boot || !conversationId || !convState) return;
    const paused = convState.conversation.bot_paused;
    try {
      await apiRequest(
        `/conversations/${conversationId}/${paused ? 'release' : 'takeover'}`,
        {
          method: 'POST',
          token: boot.tokens.sales,
        },
      );
      notify(
        paused
          ? 'Đã bật lại Bot cho cuộc chat'
          : 'Sale đã tiếp quản — Bot tạm dừng',
      );
      if (boot.tokens.customer) {
        await refreshConversation(conversationId, boot.tokens.customer);
      }
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Đổi trạng thái bot thất bại',
        true,
      );
    }
  };

  const openAudit = async (orderId: string) => {
    if (!boot) return;
    try {
      const data = await apiRequest<{ events: AuditEventView[] }>(
        `/orders/${orderId}/audit`,
        {
          token: boot.tokens.sales,
        },
      );
      setAuditOrderId(orderId);
      setAuditEvents(data.events);
      setTab('audit');
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Không tải được audit log',
        true,
      );
    }
  };

  const runDebugSearch = async () => {
    if (!boot) return;
    try {
      const data = await apiRequest<{ results: SearchCandidateView[] }>(
        `/products/search?q=${encodeURIComponent(searchQuery)}`,
        { token: boot.tokens.sales },
      );
      setSearchResults(data.results);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Tìm kiếm lỗi', true);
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
              {conversationId && (
                <button
                  className="btn btn-ghost"
                  type="button"
                  onClick={toggleTakeover}
                >
                  {convState?.conversation.bot_paused
                    ? 'Bật lại Bot'
                    : 'Sale vào chat'}
                </button>
              )}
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
                  onClick={() => void handleCancel(latestOrder, true)}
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

        {/* Right: Sales Review & Search Debug */}
        <section className="card">
          <div className="card-header">
            <div className="tabs">
              <button
                type="button"
                className={`tab ${tab === 'queue' ? 'active' : ''}`}
                onClick={() => setTab('queue')}
              >
                Chờ duyệt
              </button>
              <button
                type="button"
                className={`tab ${tab === 'all' ? 'active' : ''}`}
                onClick={() => setTab('all')}
              >
                Tất cả đơn
              </button>
              <button
                type="button"
                className={`tab ${tab === 'search' ? 'active' : ''}`}
                onClick={() => setTab('search')}
              >
                Gỡ lỗi tìm kiếm
              </button>
              <button
                type="button"
                className={`tab ${tab === 'audit' ? 'active' : ''}`}
                onClick={() => setTab('audit')}
              >
                Audit Log
              </button>
            </div>
            {boot && (tab === 'queue' || tab === 'all') && (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() =>
                  void refreshOrders(
                    boot.tokens.sales,
                    tab === 'all' ? 'all' : 'awaiting_review',
                  )
                }
              >
                Làm mới
              </button>
            )}
          </div>

          <div className="panel-body">
            {(tab === 'queue' || tab === 'all') &&
              (orders.length === 0 ? (
                <div style={{ color: '#64748b', fontSize: 13 }}>
                  Chưa có đơn nào trong mục này.
                </div>
              ) : (
                orders.map((order) => (
                  <div key={order.id} className="order-item">
                    <div className="order-head">
                      <div>
                        <strong>{order.customer_name}</strong>{' '}
                        <span style={{ color: '#64748b', fontSize: 12 }}>
                          ({order.customer_tier}) · v{order.version}
                        </span>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: 6,
                          alignItems: 'center',
                        }}
                      >
                        {(order.unseen_customer_messages_count ?? 0) > 0 && (
                          <span className="badge badge-awaiting">
                            +{order.unseen_customer_messages_count} tin mới
                          </span>
                        )}
                        <span className={statusBadgeClass(order.status)}>
                          {order.status}
                        </span>
                      </div>
                    </div>

                    <table className="lines-table">
                      <thead>
                        <tr>
                          <th>Khách viết</th>
                          <th>Sản phẩm</th>
                          <th>SL</th>
                          <th>Đơn giá</th>
                          <th>Điểm</th>
                        </tr>
                      </thead>
                      <tbody>
                        {order.lines.map((l) => (
                          <tr key={l.line_no}>
                            <td>{l.raw_text}</td>
                            <td>{l.product_name ?? '—'}</td>
                            <td>
                              {l.qty ?? '?'} {l.unit_name ?? ''}
                            </td>
                            <td>
                              {l.unit_price_vnd !== null
                                ? formatVnd(l.unit_price_vnd)
                                : '—'}
                            </td>
                            <td>
                              {l.match_score !== null
                                ? l.match_score.toFixed(2)
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginTop: 8,
                        gap: 8,
                      }}
                    >
                      <strong>Tổng: {formatVnd(order.total_vnd)}</strong>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {order.status === 'awaiting_review' && (
                          <>
                            <button
                              type="button"
                              className="btn btn-success"
                              onClick={() => void handleApprove(order)}
                            >
                              Duyệt & Giữ hàng
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger"
                              onClick={() => void handleReject(order)}
                            >
                              Trả lại
                            </button>
                          </>
                        )}
                        {order.status === 'confirmed' && (
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => void handleCancel(order, false)}
                          >
                            Hủy & Nhả kho
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => void openAudit(order.id)}
                        >
                          Audit
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              ))}

            {tab === 'search' && (
              <div>
                <form
                  style={{ display: 'flex', gap: 8, marginBottom: 12 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runDebugSearch();
                  }}
                >
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Gõ từ khóa tiếng Việt (vd: tc den, mut dau 2,5kg, siro)"
                    style={{
                      flex: 1,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: '1px solid #cbd5e1',
                    }}
                  />
                  <button type="submit" className="btn btn-primary">
                    Tìm
                  </button>
                </form>

                <table className="lines-table">
                  <thead>
                    <tr>
                      <th>SKU</th>
                      <th>Tên sản phẩm</th>
                      <th>word_sim</th>
                      <th>Alias</th>
                      <th>Spec</th>
                    </tr>
                  </thead>
                  <tbody>
                    {searchResults.map((c) => (
                      <tr key={c.productId}>
                        <td>{c.sku}</td>
                        <td>{c.name}</td>
                        <td>{c.wordSimilarity.toFixed(2)}</td>
                        <td>{c.aliasMatchType}</td>
                        <td>{c.specMatch}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {tab === 'audit' && (
              <div>
                <div
                  style={{ fontSize: 13, color: '#64748b', marginBottom: 10 }}
                >
                  {auditOrderId
                    ? `Lịch sử sự kiện cho đơn ${auditOrderId}`
                    : 'Chọn nút "Audit" trên một đơn bất kỳ để xem toàn bộ lịch sử.'}
                </div>
                {auditEvents.map((ev) => (
                  <div
                    key={ev.id}
                    className="order-item"
                    style={{ marginBottom: 8 }}
                  >
                    <div className="order-head">
                      <strong>{ev.type}</strong>
                      <span style={{ fontSize: 12, color: '#64748b' }}>
                        {ev.actor} ·{' '}
                        {new Date(ev.created_at).toLocaleTimeString('vi-VN')}
                      </span>
                    </div>
                    <pre style={{ margin: 0, fontSize: 12, overflowX: 'auto' }}>
                      {JSON.stringify(ev.payload, null, 2)}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </div>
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
