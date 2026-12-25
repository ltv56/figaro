import { useCallback, useEffect, useState } from 'react';
import {
  apiRequest,
  type AuditEventView,
  type CustomerListItem,
  type DailyStockCountsResponse,
  type FulfillmentOrderView,
  type HomeSummaryResponse,
  type OrderView,
  type StaffConversationItem,
  type StockMovementView,
} from '../api';
import {
  actorLabel,
  auditEventLabel,
  formatDateTime,
  formatTime,
  formatVnd,
  movementLabel,
  shortOrderId,
} from '../format';
import { PlusIcon, RefreshIcon } from './Icons';

export interface RoleHomeProps {
  token: string;
  summary: HomeSummaryResponse | null;
  loading: boolean;
  isMobile: boolean;
  onNavigate: (tab: string) => void;
  onRefresh: () => void;
  onOpenDemoChat?: () => void;
}

interface HomeFeeds {
  orders: OrderView[];
  conversations: StaffConversationItem[];
  fulfillment: FulfillmentOrderView[];
  movements: StockMovementView[];
  customers: CustomerListItem[];
  pendingCounts: DailyStockCountsResponse['counts'];
  audit: AuditEventView[];
}

const EMPTY_FEEDS: HomeFeeds = {
  orders: [],
  conversations: [],
  fulfillment: [],
  movements: [],
  customers: [],
  pendingCounts: [],
  audit: [],
};

export function RoleHome({
  token,
  summary,
  loading,
  isMobile,
  onNavigate,
  onRefresh,
  onOpenDemoChat,
}: RoleHomeProps) {
  const [feeds, setFeeds] = useState<HomeFeeds>(EMPTY_FEEDS);
  const [loadingFeeds, setLoadingFeeds] = useState(false);

  const role = summary?.role;

  const loadFeeds = useCallback(async () => {
    if (!role) return;
    setLoadingFeeds(true);
    try {
      if (role === 'sales') {
        const [ord, conv] = await Promise.all([
          apiRequest<{ orders: OrderView[] }>(
            '/review-queue?status=awaiting_review',
            { token },
          ),
          apiRequest<{ conversations: StaffConversationItem[] }>(
            '/conversations?limit=6',
            { token },
          ),
        ]);
        setFeeds({
          ...EMPTY_FEEDS,
          orders: ord.orders.slice(0, 6),
          conversations: conv.conversations.slice(0, 6),
        });
      } else if (role === 'warehouse') {
        const [ful, mov] = await Promise.all([
          apiRequest<{ orders: FulfillmentOrderView[] }>(
            '/fulfillment/orders?status=confirmed&limit=6',
            { token },
          ),
          apiRequest<{ movements: StockMovementView[] }>(
            '/stock/movements?limit=6',
            { token },
          ),
        ]);
        setFeeds({
          ...EMPTY_FEEDS,
          fulfillment: ful.orders,
          movements: mov.movements,
        });
      } else if (role === 'accountant') {
        const cust = await apiRequest<{ customers: CustomerListItem[] }>(
          '/customers?limit=100',
          { token },
        );
        const sorted = [...cust.customers]
          .filter((c) => c.balanceVnd > 0 || c.creditLimitVnd !== null)
          .sort((a, b) => b.balanceVnd - a.balanceVnd)
          .slice(0, 8);
        setFeeds({ ...EMPTY_FEEDS, customers: sorted });
      } else {
        const [ord, cnt, aud] = await Promise.all([
          apiRequest<{ orders: OrderView[] }>(
            '/review-queue?status=awaiting_review',
            { token },
          ),
          apiRequest<DailyStockCountsResponse>('/stock/counts', { token }),
          apiRequest<{ events: AuditEventView[] }>('/audit', { token }),
        ]);
        setFeeds({
          ...EMPTY_FEEDS,
          orders: ord.orders.slice(0, 5),
          pendingCounts: cnt.counts
            .filter((c) => c.status === 'pending')
            .slice(0, 5),
          audit: aud.events.slice(0, 6),
        });
      }
    } catch {
      // summary error handling already notifies on auth/network issues
    } finally {
      setLoadingFeeds(false);
    }
  }, [role, token]);

  useEffect(() => {
    void loadFeeds();
  }, [loadFeeds]);

  function handleRefreshAll() {
    onRefresh();
    void loadFeeds();
  }

  if (!summary) {
    return (
      <div className="v2-pad">
        <div className="v2-card">
          <p className="v2-mut">
            {loading ? 'Đang tải tóm tắt…' : 'Chưa có dữ liệu trang chủ.'}
          </p>
        </div>
      </div>
    );
  }

  const header = (title: string, subtitle: string) => (
    <div className="v2-row v2-mb">
      <div>
        <h2 className="v2-h2">{title}</h2>
        <div className="v2-mut">{subtitle}</div>
      </div>
      <button
        type="button"
        className="v2-ibtn"
        aria-label="Làm mới trang chủ"
        title="Làm mới trang chủ"
        onClick={handleRefreshAll}
        disabled={loading || loadingFeeds}
      >
        <RefreshIcon />
      </button>
    </div>
  );

  if (summary.role === 'sales') {
    const m = summary.metrics;
    const pendingOrdersCard = (
      <div className="v2-card">
        <div className="v2-row">
          <h3 className="v2-h3">Đơn chờ duyệt gần nhất</h3>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('orders')}
          >
            Xem tất cả
          </button>
        </div>
        {feeds.orders.length === 0 ? (
          <span className="v2-mut">Không có đơn chờ duyệt.</span>
        ) : (
          feeds.orders.map((o) => (
            <div key={o.id} className="v2-row">
              <div>
                <strong>{o.customer_name ?? 'Khách hàng'}</strong>
                <div className="v2-mut">
                  #{shortOrderId(o.id)} · {o.lines.length} dòng
                </div>
              </div>
              <strong className="num">{formatVnd(o.total_vnd)}</strong>
            </div>
          ))
        )}
      </div>
    );

    const convCard = (
      <div className="v2-card">
        <div className="v2-row">
          <h3 className="v2-h3">Hội thoại mới nhất</h3>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('inbox')}
          >
            Mở hộp thư
          </button>
        </div>
        {feeds.conversations.length === 0 ? (
          <span className="v2-mut">Chưa có hội thoại nào.</span>
        ) : (
          feeds.conversations.map((c) => (
            <div key={c.id} className="v2-row">
              <div>
                <strong>{c.customerName}</strong>
                <div className="v2-mut">
                  {c.lastMessage?.text ?? 'Chưa có tin nhắn'}
                </div>
              </div>
              <span className="v2-mut">{formatTime(c.updatedAt)}</span>
            </div>
          ))
        )}
      </div>
    );

    if (isMobile) {
      return (
        <div className="v2-mobile-stack">
          {header('Trang chủ Sale', 'Việc cần xử lý hôm nay')}
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Đơn chờ duyệt</span>
            <span className="v2-big num">{m.awaitingReviewOrders}</span>
            <div className="v2-row">
              <button
                type="button"
                className="v2-btn"
                onClick={() => onNavigate('orders')}
              >
                <PlusIcon /> Tạo / duyệt đơn
              </button>
              <button
                type="button"
                className="v2-btn q"
                onClick={() => onNavigate('inbox')}
              >
                Hộp thư ({m.openConversations})
              </button>
            </div>
          </div>
          {pendingOrdersCard}
          {convCard}
        </div>
      );
    }

    return (
      <div className="v2-pad">
        {header('Trang chủ Sale', 'Tổng quan đơn hàng và hội thoại khách hàng')}
        <div className="v2-grid3">
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('orders')}
          >
            <span className="v2-mut">Đơn chờ duyệt</span>
            <span className="v2-big num">{m.awaitingReviewOrders}</span>
            <span className="v2-tag">Xem hàng đợi</span>
          </button>
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('inbox')}
          >
            <span className="v2-mut">Hội thoại đang mở</span>
            <span className="v2-big num">{m.openConversations}</span>
            <span className="v2-tag warn">Mở hộp thư</span>
          </button>
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('customers')}
          >
            <span className="v2-mut">Đơn đã duyệt (chờ kho)</span>
            <span className="v2-big num">{m.confirmedOrders}</span>
            <span className="v2-tag ok">Xem khách hàng</span>
          </button>
        </div>
        <div className="v2-grid2">
          {pendingOrdersCard}
          {convCard}
        </div>
      </div>
    );
  }

  if (summary.role === 'warehouse') {
    const m = summary.metrics;
    const toShipCard = (
      <div className="v2-card">
        <div className="v2-row">
          <h3 className="v2-h3">Đơn cần xuất ngay (cũ nhất trước)</h3>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('fulfillment')}
          >
            Mở xuất giao
          </button>
        </div>
        {feeds.fulfillment.length === 0 ? (
          <span className="v2-mut">Hiện không có đơn chờ xuất.</span>
        ) : (
          feeds.fulfillment.map((o) => (
            <div key={o.id} className="v2-row">
              <div>
                <strong>{o.customerName}</strong>
                <div className="v2-mut">
                  #{shortOrderId(o.id)} · {o.customerPhone} · {o.lines.length}{' '}
                  mặt hàng
                </div>
              </div>
              <span className="v2-tag">Cần xuất</span>
            </div>
          ))
        )}
      </div>
    );

    const movCard = (
      <div className="v2-card">
        <div className="v2-row">
          <h3 className="v2-h3">Biến động kho gần đây</h3>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('stock')}
          >
            Nhập kho
          </button>
        </div>
        {feeds.movements.length === 0 ? (
          <span className="v2-mut">Chưa có biến động kho.</span>
        ) : (
          feeds.movements.map((mv) => (
            <div key={mv.id} className="v2-row">
              <div>
                <strong>{mv.productName}</strong>
                <div className="v2-mut">
                  {movementLabel(mv.type)} · {formatDateTime(mv.createdAt)}
                </div>
              </div>
              <strong className="num">
                {mv.qty > 0 ? `+${mv.qty}` : mv.qty}
              </strong>
            </div>
          ))
        )}
      </div>
    );

    if (isMobile) {
      return (
        <div className="v2-mobile-stack">
          {header('Trang chủ Kho', 'Xuất giao và kiểm kê hôm nay')}
          <div className="v2-card v2-kpi">
            <span className="v2-mut">
              Cần xuất: {m.confirmedOrders} · Đang giao: {m.shippingOrders} ·
              Chưa kiểm: {m.uncheckedToday}
            </span>
            <div className="v2-row">
              <button
                type="button"
                className="v2-btn"
                onClick={() => onNavigate('fulfillment')}
              >
                Soạn & xuất kho
              </button>
              <button
                type="button"
                className="v2-btn q"
                onClick={() => onNavigate('counts')}
              >
                Kiểm kê ({m.uncheckedToday})
              </button>
            </div>
          </div>
          {toShipCard}
          {movCard}
        </div>
      );
    }

    return (
      <div className="v2-pad">
        {header(
          'Trang chủ Kho',
          'Không hiển thị tiền — chỉ số lượng, xuất giao và kiểm kê',
        )}
        <div className="v2-grid3">
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('fulfillment')}
          >
            <span className="v2-mut">Đơn cần xuất</span>
            <span className="v2-big num">{m.confirmedOrders}</span>
            <span className="v2-tag">Ưu tiên</span>
          </button>
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('fulfillment')}
          >
            <span className="v2-mut">Đơn đang giao</span>
            <span className="v2-big num">{m.shippingOrders}</span>
            <span className="v2-tag warn">Chờ xác nhận</span>
          </button>
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('counts')}
          >
            <span className="v2-mut">Chưa kiểm kê hôm nay</span>
            <span className="v2-big num">{m.uncheckedToday}</span>
            <span className="v2-tag ok">
              {m.pendingStockCounts} lệch chờ duyệt
            </span>
          </button>
        </div>
        <div className="v2-grid2">
          {toShipCard}
          {movCard}
        </div>
      </div>
    );
  }

  if (summary.role === 'accountant') {
    const m = summary.metrics;
    const topDebtCard = (
      <div className="v2-card">
        <div className="v2-row">
          <h3 className="v2-h3">Khách hàng cần theo dõi công nợ</h3>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('ledger')}
          >
            Mở sổ công nợ
          </button>
        </div>
        {feeds.customers.length === 0 ? (
          <span className="v2-mut">Hiện chưa có khách hàng có dư nợ.</span>
        ) : (
          feeds.customers.map((c) => {
            const near =
              c.creditLimitVnd !== null &&
              c.balanceVnd > 0 &&
              c.balanceVnd * 10 >= c.creditLimitVnd * 8;
            return (
              <div key={c.id} className="v2-row">
                <div>
                  <strong>{c.name}</strong>
                  <div className="v2-mut">
                    {c.phone} · Hạn mức:{' '}
                    {c.creditLimitVnd === null
                      ? 'Không giới hạn'
                      : formatVnd(c.creditLimitVnd)}
                  </div>
                </div>
                <div className="btn-group">
                  {near ? <span className="v2-tag no">≥ 80%</span> : null}
                  <strong className="num">{formatVnd(c.balanceVnd)}</strong>
                </div>
              </div>
            );
          })
        )}
      </div>
    );

    if (isMobile) {
      return (
        <div className="v2-mobile-stack">
          {header('Trang chủ Kế toán', 'Theo dõi công nợ và thu tiền')}
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Tổng công nợ hiện tại</span>
            <span className="v2-big num">{formatVnd(m.totalDebtVnd)}</span>
            <button
              type="button"
              className="v2-btn"
              onClick={() => onNavigate('ledger')}
            >
              Mở danh sách công nợ
            </button>
          </div>
          {topDebtCard}
        </div>
      );
    }

    return (
      <div className="v2-pad">
        {header('Trang chủ Kế toán', 'Số dư được tính trực tiếp từ sổ công nợ')}
        <div className="v2-grid3">
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('ledger')}
          >
            <span className="v2-mut">Tổng công nợ</span>
            <span className="v2-big num">{formatVnd(m.totalDebtVnd)}</span>
            <span className="v2-tag">Xem sổ nợ</span>
          </button>
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('ledger')}
          >
            <span className="v2-mut">Khách đang có dư nợ</span>
            <span className="v2-big num">{m.customersWithDebt}</span>
            <span className="v2-tag ok">Ghi thu tiền</span>
          </button>
          <button
            type="button"
            className="v2-card v2-kpi v2-click"
            onClick={() => onNavigate('ledger')}
          >
            <span className="v2-mut">Gần / vượt hạn mức (≥ 80%)</span>
            <span className="v2-big num">{m.customersNearLimit}</span>
            <span className="v2-tag no">Cần chú ý</span>
          </button>
        </div>
        {topDebtCard}
      </div>
    );
  }

  // admin
  const m = summary.metrics;
  const adminQueueCard = (
    <div className="v2-card">
      <div className="v2-row">
        <h3 className="v2-h3">Việc cần duyệt ngay</h3>
        <div className="btn-group">
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('orders')}
          >
            Đơn hàng
          </button>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('counts')}
          >
            Kiểm kê
          </button>
        </div>
      </div>
      {feeds.pendingCounts.length === 0 && feeds.orders.length === 0 ? (
        <span className="v2-mut">
          Không có đơn hàng hay phiếu kiểm kê nào đang chờ duyệt.
        </span>
      ) : (
        <>
          {feeds.pendingCounts.map((c) => (
            <div key={c.id} className="v2-row">
              <div>
                <strong>Kiểm kê: {c.productName}</strong>
                <div className="v2-mut">
                  Sổ {c.bookQty} → Đếm {c.countedQty}
                </div>
              </div>
              <span className="v2-tag warn">
                Lệch {c.delta > 0 ? `+${c.delta}` : c.delta}
              </span>
            </div>
          ))}
          {feeds.orders.map((o) => (
            <div key={o.id} className="v2-row">
              <div>
                <strong>Đơn: {o.customer_name ?? 'Khách hàng'}</strong>
                <div className="v2-mut">
                  #{shortOrderId(o.id)} · {o.lines.length} dòng
                </div>
              </div>
              <strong className="num">{formatVnd(o.total_vnd)}</strong>
            </div>
          ))}
        </>
      )}
    </div>
  );

  const adminAuditCard = (
    <div className="v2-card">
      <div className="v2-row">
        <h3 className="v2-h3">Hoạt động gần đây</h3>
        {summary.demoMode && onOpenDemoChat ? (
          <button type="button" className="v2-btn q" onClick={onOpenDemoChat}>
            Mở chat demo
          </button>
        ) : null}
      </div>
      {feeds.audit.length === 0 ? (
        <span className="v2-mut">Chưa có nhật ký hoạt động.</span>
      ) : (
        feeds.audit.map((ev) => (
          <div key={ev.id} className="v2-row">
            <div>
              <strong>{auditEventLabel(ev)}</strong>
              <div className="v2-mut">{actorLabel(ev.actor)}</div>
            </div>
            <span className="v2-mut">{formatDateTime(ev.created_at)}</span>
          </div>
        ))
      )}
    </div>
  );

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {header('Trang chủ Admin', 'Tổng quan vận hành')}
        <div className="v2-card v2-kpi">
          <span className="v2-mut">
            Nhân viên: {m.activeStaff} · AI: {m.aiEnabled ? 'Bật' : 'Tắt'} ·
            Công nợ: {formatVnd(m.totalDebtVnd)}
          </span>
          <div className="v2-row">
            <button
              type="button"
              className="v2-btn"
              onClick={() => onNavigate('counts')}
            >
              Kiểm kê ({m.pendingStockCounts})
            </button>
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('orders')}
            >
              Đơn ({m.awaitingReviewOrders})
            </button>
          </div>
          <div className="v2-row">
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('ledger')}
            >
              Công nợ
            </button>
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('staff')}
            >
              Tài khoản
            </button>
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('settings')}
            >
              Cài đặt
            </button>
          </div>
        </div>
        {adminQueueCard}
        {adminAuditCard}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      {header(
        'Trang chủ Admin',
        'Duyệt kiểm kê, đơn vượt hạn mức, công nợ, nhân sự và cấu hình',
      )}
      <div className="v2-grid4">
        <button
          type="button"
          className="v2-card v2-kpi v2-click"
          onClick={() => onNavigate('counts')}
        >
          <span className="v2-mut">Phiếu kiểm kê chờ duyệt</span>
          <span className="v2-big num">{m.pendingStockCounts}</span>
          <span className="v2-tag warn">Duyệt lệch kho</span>
        </button>
        <button
          type="button"
          className="v2-card v2-kpi v2-click"
          onClick={() => onNavigate('orders')}
        >
          <span className="v2-mut">Đơn chờ duyệt</span>
          <span className="v2-big num">{m.awaitingReviewOrders}</span>
          <span className="v2-tag">Duyệt / vượt hạn mức</span>
        </button>
        <button
          type="button"
          className="v2-card v2-kpi v2-click"
          onClick={() => onNavigate('ledger')}
        >
          <span className="v2-mut">Tổng công nợ</span>
          <span className="v2-big num">{formatVnd(m.totalDebtVnd)}</span>
          <span className="v2-tag">Quản lý hạn mức</span>
        </button>
        <button
          type="button"
          className="v2-card v2-kpi v2-click"
          onClick={() => onNavigate('staff')}
        >
          <span className="v2-mut">Tài khoản hoạt động</span>
          <span className="v2-big num">{m.activeStaff}</span>
          <span className={`v2-tag ${m.aiEnabled ? 'ok' : 'no'}`}>
            AI: {m.aiEnabled ? 'Đang bật' : 'Đã tắt'}
          </span>
        </button>
      </div>
      <div className="v2-grid2">
        {adminQueueCard}
        {adminAuditCard}
      </div>
    </div>
  );
}
