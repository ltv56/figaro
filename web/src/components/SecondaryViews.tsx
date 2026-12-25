import { useEffect, useState } from 'react';
import {
  apiRequest,
  type AuditEventView,
  type CatalogProductView,
  type OrderView,
  type SearchCandidateView,
} from '../api';
import {
  actorLabel,
  auditEventLabel,
  formatDateTime,
  formatTime,
  formatVnd,
  shortOrderId,
  statusInfo,
  tierLabel,
  unitPriceForTier,
} from '../format';

interface OrdersViewProps {
  orders: OrderView[];
  onSelectOrder: (order: OrderView) => void;
}

const ORDER_FILTERS: Array<[string, string]> = [
  ['all', 'Tất cả'],
  ['awaiting_customer', 'Chờ khách'],
  ['awaiting_review', 'Chờ duyệt'],
  ['confirmed', 'Đã giữ hàng'],
  ['rejected', 'Đã trả lại'],
  ['cancelled', 'Đã hủy'],
];

export function OrdersView({ orders, onSelectOrder }: OrdersViewProps) {
  const [filter, setFilter] = useState('all');
  const shown =
    filter === 'all' ? orders : orders.filter((o) => o.status === filter);

  return (
    <div className="page-wrap">
      <div className="page-inner">
        <div className="page-top">
          <h1 className="page-h">Đơn hàng</h1>
          <div className="filter-bar">
            {ORDER_FILTERS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`f-btn ${filter === key ? 'active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="table-box">
          <table>
            <thead>
              <tr>
                <th>Mã đơn</th>
                <th>Khách hàng</th>
                <th>Sản phẩm</th>
                <th className="r">Tổng tiền</th>
                <th>Trạng thái</th>
                <th className="r">Cập nhật</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    style={{
                      textAlign: 'center',
                      color: 'var(--ink-3)',
                      padding: 28,
                    }}
                  >
                    Không có đơn nào trong mục này.
                  </td>
                </tr>
              ) : (
                shown.map((o) => {
                  const st = statusInfo(o.status);
                  return (
                    <tr
                      key={o.id}
                      className="clickable"
                      onClick={() => onSelectOrder(o)}
                    >
                      <td className="num">
                        <button
                          type="button"
                          className="text-link"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectOrder(o);
                          }}
                        >
                          #{shortOrderId(o.id)}
                        </button>{' '}
                        <span className="cust-meta">v{o.version}</span>
                      </td>
                      <td>
                        <strong>{o.customer_name ?? 'Khách hàng'}</strong>{' '}
                        <span className="cust-meta">
                          · {tierLabel(o.customer_tier)}
                        </span>
                      </td>
                      <td>
                        {o.lines
                          .map(
                            (l) =>
                              `${l.product_name ?? l.raw_text} ×${l.qty ?? '?'}`,
                          )
                          .join(', ')}
                      </td>
                      <td className="r num">
                        <strong>{formatVnd(o.total_vnd)}</strong>
                      </td>
                      <td>
                        <span className="status-text">
                          <span className={`dot dot-${st.dot}`} />
                          {st.label}
                        </span>
                      </td>
                      <td className="r cust-meta num">
                        {formatTime(o.updated_at)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

interface ProductsViewProps {
  salesToken: string;
  products: CatalogProductView[];
}

export function ProductsView({ salesToken, products }: ProductsViewProps) {
  const [query, setQuery] = useState('');
  const [diagnostics, setDiagnostics] = useState(false);
  const [searchRows, setSearchRows] = useState<SearchCandidateView[] | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchRows(null);
      setError('');
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void apiRequest<{ results: SearchCandidateView[] }>(
        `/products/search?q=${encodeURIComponent(trimmed)}`,
        { token: salesToken },
      )
        .then((res) => {
          if (!cancelled) {
            setSearchRows(res.results);
            setError('');
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(
              err instanceof Error ? err.message : 'Tìm kiếm sản phẩm lỗi.',
            );
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, salesToken]);

  const byId = new Map(products.map((p) => [p.id, p]));

  return (
    <div className="page-wrap">
      <div className="page-inner">
        <div className="page-top">
          <h1 className="page-h">Tra cứu sản phẩm</h1>
        </div>

        <div className="lookup">
          <input
            className="composer-input"
            type="search"
            aria-label="Tìm sản phẩm"
            placeholder="Tên hoặc mã sản phẩm, ví dụ tc den, mut dau…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => setDiagnostics((v) => !v)}
          >
            {diagnostics ? 'Ẩn chi tiết' : 'Chi tiết kỹ thuật'}
          </button>
        </div>

        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}

        <div className="table-box">
          {searchRows !== null ? (
            searchRows.length === 0 ? (
              <div className="tl-item cust-meta">
                {loading
                  ? 'Đang tìm kiếm…'
                  : 'Không tìm thấy sản phẩm. Thử từ khóa ngắn hơn.'}
              </div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Sản phẩm</th>
                    <th>Quy cách</th>
                    <th className="r">Giá chuẩn</th>
                    {diagnostics && (
                      <>
                        <th className="r">word_sim</th>
                        <th>Alias</th>
                        <th>Spec</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {searchRows.map((c) => {
                    const full = byId.get(c.productId);
                    const defUnit =
                      full?.units.find((u) => u.isDefault) ?? full?.units[0];
                    const stdPrice = defUnit
                      ? unitPriceForTier(defUnit, 'standard')
                      : null;
                    return (
                      <tr key={c.productId}>
                        <td className="mono">{c.sku}</td>
                        <td>
                          <strong>{c.name}</strong>
                        </td>
                        <td>
                          {c.units
                            .map((u) => `${u.unitName} (${u.baseQty})`)
                            .join(', ')}
                        </td>
                        <td className="r num">
                          {stdPrice !== null && defUnit
                            ? `${formatVnd(stdPrice)}/${defUnit.unitName}`
                            : '—'}
                        </td>
                        {diagnostics && (
                          <>
                            <td className="r num">
                              {c.wordSimilarity.toFixed(2)}
                            </td>
                            <td className="mono">{c.aliasMatchType}</td>
                            <td className="mono">{c.specMatch}</td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          ) : products.length === 0 ? (
            <div className="tl-item cust-meta">Chưa có sản phẩm nào.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Sản phẩm</th>
                  <th>Quy cách</th>
                  <th className="r">Giá chuẩn</th>
                  <th className="r">Giá VIP</th>
                  {diagnostics && <th>Ghi chú tìm kiếm</th>}
                </tr>
              </thead>
              <tbody>
                {products.map((p) => {
                  const defUnit =
                    p.units.find((u) => u.isDefault) ?? p.units[0];
                  const stdPrice = defUnit
                    ? unitPriceForTier(defUnit, 'standard')
                    : null;
                  const vipPrice = defUnit
                    ? (defUnit.pricesByTier?.['vip'] ?? null)
                    : null;
                  return (
                    <tr key={p.id}>
                      <td className="mono">{p.sku}</td>
                      <td>
                        <strong>{p.name}</strong>
                      </td>
                      <td>
                        {p.units
                          .map((u) => `${u.unitName} (${u.baseQty})`)
                          .join(', ')}
                      </td>
                      <td className="r num">
                        {stdPrice !== null && defUnit
                          ? `${formatVnd(stdPrice)}/${defUnit.unitName}`
                          : '—'}
                      </td>
                      <td className="r num">
                        {vipPrice !== null && defUnit
                          ? `${formatVnd(vipPrice)}/${defUnit.unitName}`
                          : '—'}
                      </td>
                      {diagnostics && (
                        <td className="cust-meta">
                          Nhập từ khóa để xem điểm word_sim / Alias / Spec
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

interface AuditViewProps {
  events: AuditEventView[];
  auditOrderId: string | null;
  onReturnToOrder: () => void;
  onShowAllEvents: () => void;
}

export function AuditView({
  events,
  auditOrderId,
  onReturnToOrder,
  onShowAllEvents,
}: AuditViewProps) {
  const [showJson, setShowJson] = useState(false);

  return (
    <div className="page-wrap">
      <div className="page-inner">
        <div className="page-top">
          <h1 className="page-h">
            {auditOrderId
              ? `Nhật ký đơn #${shortOrderId(auditOrderId)}`
              : 'Nhật ký hoạt động'}
          </h1>
          <div className="btn-group">
            {auditOrderId && (
              <>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={onReturnToOrder}
                >
                  Về đơn hàng
                </button>
                <button
                  type="button"
                  className="btn btn-text btn-sm"
                  onClick={onShowAllEvents}
                >
                  Tất cả sự kiện
                </button>
              </>
            )}
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={() => setShowJson((v) => !v)}
            >
              {showJson ? 'Ẩn JSON' : 'Xem JSON'}
            </button>
          </div>
        </div>

        <div className="table-box">
          {events.length === 0 ? (
            <div className="tl-item cust-meta">Chưa có sự kiện nào.</div>
          ) : (
            events.map((ev) => (
              <div key={ev.id} className="tl-item">
                <div className="tl-head">
                  <div>
                    <strong>{auditEventLabel(ev)}</strong>{' '}
                    {showJson && <span className="mono">{ev.type}</span>}
                  </div>
                  <span className="cust-meta num">
                    {actorLabel(ev.actor)} · {formatDateTime(ev.created_at)}
                  </span>
                </div>
                <div className="cust-meta" style={{ marginTop: 2 }}>
                  {ev.customer_name ? `${ev.customer_name} · ` : ''}
                  {ev.order_id
                    ? `Đơn #${shortOrderId(ev.order_id)}`
                    : 'Hội thoại'}
                </div>
                {showJson && (
                  <pre className="tl-json">
                    {JSON.stringify(ev.payload, null, 2)}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
