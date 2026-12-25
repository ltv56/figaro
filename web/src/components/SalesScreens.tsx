import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  apiRequest,
  idempotentRequest,
  type CatalogProductView,
  type CustomerListItem,
  type OrderView,
  type StaffRole,
} from '../api';
import {
  formatVnd,
  normalizeVi,
  shortOrderId,
  statusInfo,
  tierLabel,
  unitPriceForTier,
} from '../format';
import { useArmedAction } from '../hooks/useArmedAction';
import { CheckIcon, CloseIcon, PlusIcon, RefreshIcon } from './Icons';

interface SalesOrdersProps {
  token: string;
  role: StaffRole;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}

function lineSummary(o: OrderView): string {
  return o.lines
    .map(
      (l) =>
        `${l.qty ?? '?'} ${l.unit_name ?? ''} ${l.product_name ?? l.raw_text}`,
    )
    .join(' · ');
}

// The same things the order slip makes staff check before approving
function reviewWarnings(o: OrderView): string[] {
  const warnings: string[] = [];
  const unseen = o.unseen_customer_messages_count ?? 0;
  if (unseen > 0) warnings.push(`${unseen} tin mới sau khi khách xác nhận`);
  const unsure = o.lines.filter(
    (l) =>
      l.match_status !== 'sales_edited' &&
      l.match_score !== null &&
      l.match_score < 0.95,
  ).length;
  if (unsure > 0) warnings.push(`${unsure} dòng chưa chắc đúng hàng`);
  return warnings;
}

interface DraftLine {
  productId: string;
  productUnitId: string;
  qty: number;
}

export function SalesOrdersScreen({
  token,
  role,
  isMobile,
  onNotify,
  onChanged,
}: SalesOrdersProps) {
  const [statusFilter, setStatusFilter] = useState<'awaiting_review' | 'all'>(
    'awaiting_review',
  );
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [customers, setCustomers] = useState<CustomerListItem[]>([]);
  const [products, setProducts] = useState<CatalogProductView[]>([]);
  const [loading, setLoading] = useState(false);

  const [creating, setCreating] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [draftLines, setDraftLines] = useState<DraftLine[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const [overrideOrder, setOverrideOrder] = useState<{
    order: OrderView;
    detail: string;
  } | null>(null);
  const [overrideReason, setOverrideReason] = useState('');
  const [rejectOrder, setRejectOrder] = useState<OrderView | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [actionErr, setActionErr] = useState<string | null>(null);
  const { armedKey, armOrRun } = useArmedAction();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ordRes, custRes, prodRes] = await Promise.all([
        apiRequest<{ orders: OrderView[] }>(
          `/review-queue?status=${statusFilter}`,
          { token },
        ),
        apiRequest<{ customers: CustomerListItem[] }>('/customers?limit=200', {
          token,
        }),
        apiRequest<{ products: CatalogProductView[] }>('/products', { token }),
      ]);
      setOrders(ordRes.orders);
      setCustomers(custRes.customers);
      setProducts(prodRes.products);
      if (!customerId && custRes.customers[0]) {
        setCustomerId(custRes.customers[0].id);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải đơn hàng', true);
    } finally {
      setLoading(false);
    }
  }, [token, statusFilter, customerId, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  function addDraftLine() {
    const firstProd = products[0];
    const firstUnit =
      firstProd?.units.find((u) => u.isDefault) ?? firstProd?.units[0];
    if (!firstProd || !firstUnit) return;
    setDraftLines((prev) => [
      ...prev,
      { productId: firstProd.id, productUnitId: firstUnit.id, qty: 1 },
    ]);
  }

  async function submitManualOrder(e: React.FormEvent) {
    e.preventDefault();
    if (!customerId || draftLines.length === 0) return;
    setSubmitting(true);
    setActionErr(null);
    try {
      await idempotentRequest('/orders', {
        token,
        body: { customerId, lines: draftLines },
      });
      onNotify('Đã tạo đơn hàng mới (chờ duyệt)');
      setCreating(false);
      setDraftLines([]);
      await load();
      onChanged();
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : 'Không tạo được đơn');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleApprove(order: OrderView, withOverride = false) {
    setActionErr(null);
    try {
      await idempotentRequest(`/orders/${order.id}/approve`, {
        token,
        headers: { 'if-match': String(order.version) },
        body: withOverride
          ? { overrideCreditLimit: true, overrideReason: overrideReason.trim() }
          : {},
      });
      onNotify(`Đã duyệt đơn #${shortOrderId(order.id)}`);
      setOverrideOrder(null);
      setOverrideReason('');
      await load();
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (err.creditLimitVnd !== undefined) {
          const msg = `Vượt hạn mức nợ (${formatVnd(err.creditLimitVnd)}). Đang nợ ${formatVnd(err.currentDebtVnd ?? 0)} + chờ giao ${formatVnd(err.committedOrdersVnd ?? 0)} + đơn này ${formatVnd(err.orderTotalVnd ?? 0)}.`;
          if (role === 'admin') {
            setOverrideOrder({ order, detail: msg });
          } else {
            setActionErr(`${msg} Cần Admin duyệt vượt hạn mức.`);
          }
          return;
        }
        if (err.shortfalls && err.shortfalls.length > 0) {
          setActionErr(
            `Không đủ tồn kho cho ${err.shortfalls.length} dòng hàng. Không có hàng nào bị giữ.`,
          );
          return;
        }
      }
      setActionErr(err instanceof Error ? err.message : 'Duyệt đơn thất bại');
    }
  }

  async function handleReject(e: React.FormEvent) {
    e.preventDefault();
    if (!rejectOrder || !rejectReason.trim()) return;
    try {
      await apiRequest(`/orders/${rejectOrder.id}/reject`, {
        method: 'POST',
        token,
        headers: { 'if-match': String(rejectOrder.version) },
        body: { reason: rejectReason.trim() },
      });
      onNotify(`Đã từ chối đơn #${shortOrderId(rejectOrder.id)}`);
      setRejectOrder(null);
      setRejectReason('');
      await load();
      onChanged();
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : 'Từ chối thất bại');
    }
  }

  const selectedCustomer = customers.find((c) => c.id === customerId);
  const prodQNorm = normalizeVi(productQuery.trim());
  const filteredCatalog = prodQNorm
    ? products.filter(
        (p) =>
          normalizeVi(p.name).includes(prodQNorm) ||
          normalizeVi(p.sku).includes(prodQNorm),
      )
    : products;

  const estimatedTotal = draftLines.reduce((sum, line) => {
    const prod = products.find((p) => p.id === line.productId);
    const unit = prod?.units.find((u) => u.id === line.productUnitId);
    const price = unit ? unitPriceForTier(unit, selectedCustomer?.tier) : null;
    return sum + (price !== null ? price * line.qty : 0);
  }, 0);

  const manualOrderForm = creating ? (
    <form className="v2-card" onSubmit={(e) => void submitManualOrder(e)}>
      <div className="v2-row">
        <h3 className="v2-h3">Tạo đơn tay (giá do server tính)</h3>
        <button
          type="button"
          className="v2-ibtn"
          aria-label="Đóng biểu mẫu tạo đơn"
          title="Đóng"
          onClick={() => setCreating(false)}
        >
          <CloseIcon />
        </button>
      </div>
      <div className={isMobile ? 'v2-mobile-stack' : 'v2-grid2'}>
        <label className="v2-field">
          Khách hàng
          <select
            className="v2-input"
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
          >
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({tierLabel(c.tier)}) — Nợ {formatVnd(c.balanceVnd)}
              </option>
            ))}
          </select>
        </label>
        <label className="v2-field">
          Lọc sản phẩm nhanh (tên hoặc SKU)
          <input
            className="v2-input"
            value={productQuery}
            onChange={(e) => setProductQuery(e.target.value)}
            placeholder="Ví dụ: tc den, siro dao…"
          />
        </label>
      </div>
      <div className="v2-mobile-stack">
        {draftLines.map((line, idx) => {
          const prod = products.find((p) => p.id === line.productId);
          const unit = prod?.units.find((u) => u.id === line.productUnitId);
          const unitPrice = unit
            ? unitPriceForTier(unit, selectedCustomer?.tier)
            : null;
          const options =
            prod && !filteredCatalog.some((p) => p.id === prod.id)
              ? [prod, ...filteredCatalog]
              : filteredCatalog;
          return (
            <div key={idx} className="v2-row">
              <select
                className="v2-input"
                style={{ flex: 2, minWidth: 160 }}
                value={line.productId}
                onChange={(e) => {
                  const nextProd = products.find(
                    (p) => p.id === e.target.value,
                  );
                  const nextUnit =
                    nextProd?.units.find((u) => u.isDefault) ??
                    nextProd?.units[0];
                  setDraftLines((prev) =>
                    prev.map((l, i) =>
                      i === idx
                        ? {
                            ...l,
                            productId: e.target.value,
                            productUnitId: nextUnit?.id ?? '',
                          }
                        : l,
                    ),
                  );
                }}
              >
                {/* The chosen product must stay listed, or the select shows another one */}
                {(prod && !options.slice(0, 100).includes(prod)
                  ? [prod, ...options.slice(0, 99)]
                  : options.slice(0, 100)
                ).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.sku})
                  </option>
                ))}
              </select>
              <select
                className="v2-input"
                style={{ flex: 1, minWidth: 100 }}
                value={line.productUnitId}
                onChange={(e) =>
                  setDraftLines((prev) =>
                    prev.map((l, i) =>
                      i === idx ? { ...l, productUnitId: e.target.value } : l,
                    ),
                  )
                }
              >
                {(prod?.units ?? []).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.unitName}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                className="v2-input"
                style={{ width: 84 }}
                value={line.qty}
                onChange={(e) =>
                  setDraftLines((prev) =>
                    prev.map((l, i) =>
                      i === idx
                        ? {
                            ...l,
                            qty: Math.max(1, Number(e.target.value) || 1),
                          }
                        : l,
                    ),
                  )
                }
              />
              <span
                className="v2-mut num"
                style={{ minWidth: 96, textAlign: 'right' }}
              >
                {unitPrice !== null ? formatVnd(unitPrice * line.qty) : '—'}
              </span>
              <button
                type="button"
                className="v2-ibtn d"
                aria-label="Xóa dòng hàng"
                title="Xóa dòng hàng"
                onClick={() =>
                  setDraftLines((prev) => prev.filter((_, i) => i !== idx))
                }
              >
                <CloseIcon />
              </button>
            </div>
          );
        })}
      </div>
      <div className="v2-row">
        <span className="v2-mut">
          Tạm tính theo bảng giá (server chốt giá khi tạo):{' '}
          <strong className="num">{formatVnd(estimatedTotal)}</strong>
        </span>
      </div>
      <div className="v2-row">
        <button type="button" className="v2-btn q" onClick={addDraftLine}>
          <PlusIcon /> Thêm dòng
        </button>
        <button
          type="submit"
          className="v2-btn"
          disabled={submitting || draftLines.length === 0}
        >
          {submitting ? 'Đang tạo…' : 'Tạo đơn chờ duyệt'}
        </button>
      </div>
    </form>
  ) : null;

  const modals = (
    <>
      {actionErr ? <div className="v2-err">{actionErr}</div> : null}
      {overrideOrder ? (
        <div className="v2-card">
          <div className="v2-warn">{overrideOrder.detail}</div>
          <label className="v2-field">
            Lý do duyệt vượt hạn mức (bắt buộc)
            <input
              className="v2-input"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
              placeholder="Khách cam kết thanh toán trong tuần"
            />
          </label>
          <div className="v2-row">
            <button
              type="button"
              className="v2-btn q"
              onClick={() => setOverrideOrder(null)}
            >
              Hủy
            </button>
            <button
              type="button"
              className="v2-btn"
              disabled={!overrideReason.trim()}
              onClick={() => void handleApprove(overrideOrder.order, true)}
            >
              Duyệt vượt hạn mức
            </button>
          </div>
        </div>
      ) : null}
      {rejectOrder ? (
        <form className="v2-card" onSubmit={(e) => void handleReject(e)}>
          <h3 className="v2-h3">Từ chối đơn #{shortOrderId(rejectOrder.id)}</h3>
          <label className="v2-field">
            Lý do từ chối (bắt buộc)
            <input
              className="v2-input"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              required
            />
          </label>
          <div className="v2-row">
            <button
              type="button"
              className="v2-btn q"
              onClick={() => setRejectOrder(null)}
            >
              Hủy
            </button>
            <button type="submit" className="v2-btn d">
              Xác nhận từ chối
            </button>
          </div>
        </form>
      ) : null}
    </>
  );

  const toolbar = (
    <div className="v2-row">
      <div className="v2-seg">
        <button
          type="button"
          className={statusFilter === 'awaiting_review' ? 'on' : ''}
          onClick={() => setStatusFilter('awaiting_review')}
        >
          Chờ duyệt
        </button>
        <button
          type="button"
          className={statusFilter === 'all' ? 'on' : ''}
          onClick={() => setStatusFilter('all')}
        >
          Tất cả
        </button>
      </div>
      <div className="btn-group">
        <button
          type="button"
          className="v2-btn"
          onClick={() => {
            setCreating(true);
            if (draftLines.length === 0) addDraftLine();
          }}
        >
          <PlusIcon /> Tạo đơn tay
        </button>
        <button
          type="button"
          className="v2-ibtn"
          aria-label="Làm mới danh sách đơn"
          title="Làm mới"
          onClick={() => void load()}
          disabled={loading}
        >
          <RefreshIcon />
        </button>
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {toolbar}
        {manualOrderForm}
        {modals}
        {orders.map((o) => {
          const st = statusInfo(o.status);
          return (
            <div key={o.id} className="v2-card">
              <div className="v2-row">
                <strong>{o.customer_name ?? 'Khách hàng'}</strong>
                <span className="v2-tag">{st.label}</span>
              </div>
              <div className="v2-mut">
                #{shortOrderId(o.id)} · {o.lines.length} dòng · v{o.version}
              </div>
              <div>{lineSummary(o)}</div>
              {o.status === 'awaiting_review'
                ? reviewWarnings(o).map((w) => (
                    <div key={w} className="v2-warn">
                      {w}
                    </div>
                  ))
                : null}
              <div className="v2-big num">{formatVnd(o.total_vnd)}</div>
              {o.status === 'awaiting_review' ? (
                <div className="v2-row">
                  <button
                    type="button"
                    className="v2-btn d"
                    onClick={() => setRejectOrder(o)}
                  >
                    Từ chối
                  </button>
                  <button
                    type="button"
                    className="v2-btn"
                    onClick={() =>
                      armOrRun(`approve:${o.id}`, () => void handleApprove(o))
                    }
                  >
                    {armedKey === `approve:${o.id}`
                      ? 'Bấm lần nữa để duyệt'
                      : 'Duyệt & giữ hàng'}
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
        {!loading && orders.length === 0 ? (
          <div className="v2-card">
            <span className="v2-mut">Không có đơn hàng nào.</span>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      {toolbar}
      {manualOrderForm}
      {modals}
      <div className="v2-table-wrap">
        <table className="v2-table">
          <thead>
            <tr>
              <th>Đơn</th>
              <th>Khách hàng</th>
              <th>Mặt hàng</th>
              <th className="n">Tổng tiền</th>
              <th>Trạng thái</th>
              <th>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => {
              const st = statusInfo(o.status);
              return (
                <tr key={o.id}>
                  <td className="mono">#{shortOrderId(o.id)}</td>
                  <td>
                    <strong>{o.customer_name ?? 'Khách hàng'}</strong>
                    <div className="v2-mut">{tierLabel(o.customer_tier)}</div>
                  </td>
                  <td>
                    {lineSummary(o)}
                    {o.status === 'awaiting_review'
                      ? reviewWarnings(o).map((w) => (
                          <div key={w} className="v2-warn">
                            {w}
                          </div>
                        ))
                      : null}
                  </td>
                  <td className="n">{formatVnd(o.total_vnd)}</td>
                  <td>
                    <span className="v2-tag">{st.label}</span>
                  </td>
                  <td>
                    {o.status === 'awaiting_review' ? (
                      <div className="btn-group">
                        <button
                          type="button"
                          className={
                            armedKey === `approve:${o.id}`
                              ? 'v2-btn'
                              : 'v2-ibtn ok'
                          }
                          aria-label="Duyệt và giữ hàng"
                          title="Duyệt và giữ hàng"
                          onClick={() =>
                            armOrRun(
                              `approve:${o.id}`,
                              () => void handleApprove(o),
                            )
                          }
                        >
                          <CheckIcon />
                          {armedKey === `approve:${o.id}` ? 'Duyệt?' : null}
                        </button>
                        <button
                          type="button"
                          className="v2-ibtn d"
                          aria-label="Từ chối đơn hàng"
                          title="Từ chối đơn hàng"
                          onClick={() => setRejectOrder(o)}
                        >
                          <CloseIcon />
                        </button>
                      </div>
                    ) : (
                      <span className="v2-mut">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {!loading && orders.length === 0 ? (
              <tr>
                <td colSpan={6} className="v2-mut">
                  Không có đơn hàng nào.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function SalesCustomersScreen({
  token,
  isMobile,
  onNotify,
}: {
  token: string;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [customers, setCustomers] = useState<CustomerListItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ customers: CustomerListItem[] }>(
        '/customers?limit=200',
        { token },
      );
      setCustomers(res.customers);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải khách hàng', true);
    } finally {
      setLoading(false);
    }
  }, [token, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = customers.filter((c) => {
    const q = query.trim().toLowerCase();
    return (
      !q ||
      c.name.toLowerCase().includes(q) ||
      c.phone.toLowerCase().includes(q)
    );
  });

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        <input
          className="v2-input"
          placeholder="Tìm theo tên hoặc SĐT…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {filtered.map((c) => (
          <div key={c.id} className="v2-card">
            <div className="v2-row">
              <strong>{c.name}</strong>
              <span className="v2-tag">{tierLabel(c.tier)}</span>
            </div>
            <div className="v2-mut">{c.phone}</div>
            <div className="v2-row">
              <span className="v2-mut">Đang nợ</span>
              <strong className="num">{formatVnd(c.balanceVnd)}</strong>
            </div>
            <div className="v2-row">
              <span className="v2-mut">Hạn mức</span>
              <span className="num">
                {c.creditLimitVnd === null
                  ? 'Không giới hạn'
                  : formatVnd(c.creditLimitVnd)}
              </span>
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      <div className="v2-row">
        <h2 className="v2-h2">Khách hàng ({filtered.length})</h2>
        <div className="btn-group">
          <input
            className="v2-input"
            style={{ width: 240 }}
            placeholder="Tìm theo tên hoặc SĐT…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="v2-ibtn"
            aria-label="Làm mới danh sách khách hàng"
            title="Làm mới"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>
      <div className="v2-table-wrap">
        <table className="v2-table">
          <thead>
            <tr>
              <th>Khách hàng</th>
              <th>SĐT</th>
              <th>Cấp giá</th>
              <th className="n">Đang nợ</th>
              <th className="n">Hạn mức</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((c) => (
              <tr key={c.id}>
                <td>
                  <strong>{c.name}</strong>
                </td>
                <td>{c.phone}</td>
                <td>{tierLabel(c.tier)}</td>
                <td className="n">{formatVnd(c.balanceVnd)}</td>
                <td className="n">
                  {c.creditLimitVnd === null
                    ? 'Không giới hạn'
                    : formatVnd(c.creditLimitVnd)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
