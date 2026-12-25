import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  apiRequest,
  idempotentRequest,
  type CatalogProductView,
  type DailyStockCountsResponse,
  type FulfillmentOrderView,
  type StaffRole,
  type StockCountItem,
  type StockMovementView,
} from '../api';
import {
  countStatusLabel,
  formatDateTime,
  movementLabel,
  movementNote,
  normalizeVi,
  shortOrderId,
} from '../format';
import { useArmedAction } from '../hooks/useArmedAction';
import { CheckIcon, CloseIcon, RefreshIcon } from './Icons';

export function WarehouseFulfillmentScreen({
  token,
  isMobile,
  onNotify,
  onChanged,
}: {
  token: string;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}) {
  const [status, setStatus] = useState<
    'confirmed' | 'shipping' | 'delivered' | 'returned'
  >('confirmed');
  const [orders, setOrders] = useState<FulfillmentOrderView[]>([]);
  const [loading, setLoading] = useState(false);
  const [returnTarget, setReturnTarget] = useState<FulfillmentOrderView | null>(
    null,
  );
  const [returnReason, setReturnReason] = useState('');
  const { armedKey, armOrRun } = useArmedAction();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ orders: FulfillmentOrderView[] }>(
        `/fulfillment/orders?status=${status}&limit=100`,
        { token },
      );
      setOrders(res.orders);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải đơn kho', true);
    } finally {
      setLoading(false);
    }
  }, [token, status, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(
    order: FulfillmentOrderView,
    action: 'ship' | 'deliver' | 'return',
    reason?: string,
  ) {
    try {
      await idempotentRequest(`/orders/${order.id}/${action}`, {
        token,
        headers: { 'if-match': String(order.version) },
        body:
          action === 'return' ? { reason: reason?.trim() || undefined } : {},
      });
      const label =
        action === 'ship'
          ? 'Đã xuất kho'
          : action === 'deliver'
            ? 'Đã giao xong'
            : 'Đã nhập lại hàng trả';
      onNotify(`${label} đơn #${shortOrderId(order.id)}`);
      setReturnTarget(null);
      setReturnReason('');
      await load();
      onChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Thao tác thất bại', true);
    }
  }

  const tabs = (
    <div className="v2-row">
      <div className="v2-seg">
        {(
          [
            ['confirmed', 'Cần xuất'],
            ['shipping', 'Đang giao'],
            ['delivered', 'Đã giao'],
            ['returned', 'Trả về'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={status === key ? 'on' : ''}
            onClick={() => setStatus(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="v2-ibtn"
        aria-label="Làm mới đơn kho"
        title="Làm mới"
        onClick={() => void load()}
        disabled={loading}
      >
        <RefreshIcon />
      </button>
    </div>
  );

  const returnBox = returnTarget ? (
    <div className="v2-card">
      <h3 className="v2-h3">
        Hàng trả về · #{shortOrderId(returnTarget.id)} (
        {returnTarget.customerName})
      </h3>
      <label className="v2-field">
        Lý do trả (không bắt buộc)
        <input
          className="v2-input"
          value={returnReason}
          onChange={(e) => setReturnReason(e.target.value)}
          placeholder="Khách đóng cửa / hàng móp"
        />
      </label>
      <div className="v2-row">
        <button
          type="button"
          className="v2-btn q"
          onClick={() => setReturnTarget(null)}
        >
          Đóng
        </button>
        <button
          type="button"
          className="v2-btn d"
          onClick={() => void act(returnTarget, 'return', returnReason)}
        >
          Xác nhận nhập lại kho
        </button>
      </div>
    </div>
  ) : null;

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {tabs}
        {returnBox}
        {orders.map((o) => (
          <div key={o.id} className="v2-card">
            <div className="v2-row">
              <strong>{o.customerName}</strong>
              <span className="v2-mut mono">#{shortOrderId(o.id)}</span>
            </div>
            <div className="v2-mut">{o.customerPhone}</div>
            <div>
              {o.lines.map((l) => (
                <div key={l.lineNo}>
                  <strong>
                    {l.qty} {l.unitName}
                  </strong>{' '}
                  · {l.productName}
                </div>
              ))}
            </div>
            {status === 'confirmed' ? (
              <button
                type="button"
                className="v2-btn"
                onClick={() =>
                  armOrRun(`ship:${o.id}`, () => void act(o, 'ship'))
                }
              >
                {armedKey === `ship:${o.id}`
                  ? 'Bấm lần nữa để xuất kho'
                  : 'Xuất kho'}
              </button>
            ) : null}
            {status === 'shipping' ? (
              <div className="v2-row">
                <button
                  type="button"
                  className="v2-btn d"
                  onClick={() => setReturnTarget(o)}
                >
                  Hàng trả về
                </button>
                <button
                  type="button"
                  className="v2-btn"
                  onClick={() =>
                    armOrRun(`deliver:${o.id}`, () => void act(o, 'deliver'))
                  }
                >
                  {armedKey === `deliver:${o.id}`
                    ? 'Bấm lần nữa để xác nhận giao'
                    : 'Đã giao xong'}
                </button>
              </div>
            ) : null}
          </div>
        ))}
        {!loading && orders.length === 0 ? (
          <div className="v2-card">
            <span className="v2-mut">Không có đơn trong mục này.</span>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      {tabs}
      {returnBox}
      <div className="v2-table-wrap">
        <table className="v2-table">
          <thead>
            <tr>
              <th>Đơn</th>
              <th>Khách hàng</th>
              <th>SĐT</th>
              <th>Mặt hàng</th>
              <th>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.id}>
                <td className="mono">#{shortOrderId(o.id)}</td>
                <td>
                  <strong>{o.customerName}</strong>
                </td>
                <td>{o.customerPhone}</td>
                <td>
                  {o.lines
                    .map((l) => `${l.qty} ${l.unitName} ${l.productName}`)
                    .join(' · ')}
                </td>
                <td>
                  {status === 'confirmed' ? (
                    <button
                      type="button"
                      className="v2-btn"
                      onClick={() =>
                        armOrRun(`ship:${o.id}`, () => void act(o, 'ship'))
                      }
                    >
                      {armedKey === `ship:${o.id}`
                        ? 'Bấm lần nữa để xuất'
                        : 'Xuất kho'}
                    </button>
                  ) : status === 'shipping' ? (
                    <div className="btn-group">
                      <button
                        type="button"
                        className="v2-btn ok"
                        onClick={() =>
                          armOrRun(
                            `deliver:${o.id}`,
                            () => void act(o, 'deliver'),
                          )
                        }
                      >
                        {armedKey === `deliver:${o.id}`
                          ? 'Xác nhận đã giao?'
                          : 'Đã giao'}
                      </button>
                      <button
                        type="button"
                        className="v2-btn d"
                        onClick={() => setReturnTarget(o)}
                      >
                        Trả về
                      </button>
                    </div>
                  ) : (
                    <span className="v2-mut">
                      {formatDateTime(o.updatedAt)}
                    </span>
                  )}
                </td>
              </tr>
            ))}
            {!loading && orders.length === 0 ? (
              <tr>
                <td colSpan={5} className="v2-mut">
                  Không có đơn trong mục này.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function WarehouseStockScreen({
  token,
  isMobile,
  onNotify,
  onChanged,
}: {
  token: string;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}) {
  const [products, setProducts] = useState<CatalogProductView[]>([]);
  const [movements, setMovements] = useState<StockMovementView[]>([]);
  const [stockQuery, setStockQuery] = useState('');
  const [productId, setProductId] = useState('');
  const [qty, setQty] = useState('10');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [prodRes, movRes] = await Promise.all([
        apiRequest<{ products: CatalogProductView[] }>('/products', { token }),
        apiRequest<{ movements: StockMovementView[] }>(
          '/stock/movements?limit=30',
          { token },
        ),
      ]);
      setProducts(prodRes.products);
      setMovements(movRes.movements);
      if (!productId && prodRes.products[0]) {
        setProductId(prodRes.products[0].id);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải tồn kho', true);
    }
  }, [token, productId, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitReceipt(e: React.FormEvent) {
    e.preventDefault();
    const parsedQty = Number(qty);
    if (!productId || !Number.isInteger(parsedQty) || parsedQty <= 0) return;
    setSaving(true);
    try {
      await idempotentRequest('/stock/receipts', {
        token,
        body: {
          productId,
          qty: parsedQty,
          reason: reason.trim() || undefined,
        },
      });
      onNotify('Đã ghi phiếu nhập kho');
      setReason('');
      await load();
      onChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Nhập kho thất bại', true);
    } finally {
      setSaving(false);
    }
  }

  const receiptForm = (
    <form className="v2-card" onSubmit={(e) => void submitReceipt(e)}>
      <h3 className="v2-h3">Nhập kho mới</h3>
      <div className="v2-mut">
        Để xử lý chênh lệch tồn kho, dùng mục Kiểm kê (cần admin duyệt).
      </div>
      <label className="v2-field">
        Sản phẩm
        <select
          className="v2-input"
          value={productId}
          onChange={(e) => setProductId(e.target.value)}
        >
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.sku})
            </option>
          ))}
        </select>
      </label>
      <label className="v2-field">
        Số lượng nhập (đơn vị gốc)
        <input
          type="number"
          min={1}
          className="v2-input"
          value={qty}
          onChange={(e) => setQty(e.target.value)}
          required
        />
      </label>
      <label className="v2-field">
        Ghi chú phiếu nhập
        <input
          className="v2-input"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Phiếu NCC"
        />
      </label>
      <button type="submit" className="v2-btn" disabled={saving}>
        {saving ? 'Đang ghi…' : 'Ghi nhập kho'}
      </button>
    </form>
  );

  const qNorm = normalizeVi(stockQuery.trim());
  const filteredProducts = qNorm
    ? products.filter(
        (p) =>
          normalizeVi(p.name).includes(qNorm) ||
          normalizeVi(p.sku).includes(qNorm),
      )
    : products;
  const visibleProducts = filteredProducts.slice(0, 100);

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {receiptForm}
        <h3 className="v2-h3">Tồn kho ({filteredProducts.length})</h3>
        <input
          className="v2-input"
          placeholder="Tìm theo tên hoặc SKU…"
          value={stockQuery}
          onChange={(e) => setStockQuery(e.target.value)}
        />
        {visibleProducts.map((p) => {
          const st = p.stock?.[0];
          const onHand = st?.onHand ?? 0;
          const reserved = st?.reserved ?? 0;
          return (
            <button
              key={p.id}
              type="button"
              className={`v2-card v2-click ${productId === p.id ? 'sel' : ''}`}
              onClick={() => setProductId(p.id)}
            >
              <div className="v2-row">
                <strong>{p.name}</strong>
                <span className="v2-tag">Còn bán {onHand - reserved}</span>
              </div>
              <div className="v2-mut">
                {p.sku} · Tồn: {onHand} · Đang giữ: {reserved}
              </div>
            </button>
          );
        })}
        {filteredProducts.length > 100 ? (
          <div className="v2-mut">
            Đang hiện 100 / {filteredProducts.length} mã — gõ thêm từ khóa để
            lọc.
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      <div className="v2-split">
        <div className="v2-mobile-stack">
          <div className="v2-row">
            <h2 className="v2-h2">
              Tồn kho sản phẩm ({filteredProducts.length})
            </h2>
            <input
              className="v2-input"
              style={{ width: 240 }}
              placeholder="Tìm theo tên hoặc SKU…"
              value={stockQuery}
              onChange={(e) => setStockQuery(e.target.value)}
            />
          </div>
          <div className="v2-table-wrap">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Sản phẩm</th>
                  <th className="n">Tồn</th>
                  <th className="n">Đang giữ</th>
                  <th className="n">Còn bán</th>
                </tr>
              </thead>
              <tbody>
                {visibleProducts.map((p) => {
                  const st = p.stock?.[0];
                  const onHand = st?.onHand ?? 0;
                  const reserved = st?.reserved ?? 0;
                  return (
                    <tr
                      key={p.id}
                      style={{
                        cursor: 'pointer',
                        background:
                          productId === p.id
                            ? 'var(--primary-tint)'
                            : undefined,
                      }}
                      onClick={() => setProductId(p.id)}
                    >
                      <td className="mono">{p.sku}</td>
                      <td>
                        <strong>{p.name}</strong>
                      </td>
                      <td className="n">{onHand}</td>
                      <td className="n">{reserved}</td>
                      <td className="n">{onHand - reserved}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {filteredProducts.length > 100 ? (
            <div className="v2-mut">
              Đang hiện 100 / {filteredProducts.length} mã — nhập từ khóa để thu
              hẹp.
            </div>
          ) : null}
          <h3 className="v2-h3">Lịch sử nhập xuất gần đây</h3>
          <div className="v2-table-wrap">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Thời gian</th>
                  <th>Sản phẩm</th>
                  <th>Loại</th>
                  <th className="n">Biến động</th>
                  <th>Ghi chú</th>
                </tr>
              </thead>
              <tbody>
                {movements.map((m) => (
                  <tr key={m.id}>
                    <td className="v2-mut">{formatDateTime(m.createdAt)}</td>
                    <td>{m.productName}</td>
                    <td>{movementLabel(m.type)}</td>
                    <td className="n">{m.qty > 0 ? `+${m.qty}` : m.qty}</td>
                    <td className="v2-mut">{movementNote(m.reason)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        {receiptForm}
      </div>
    </div>
  );
}

export function StockCountsScreen({
  token,
  role,
  currentUserId,
  isMobile,
  onNotify,
  onChanged,
}: {
  token: string;
  role: StaffRole;
  currentUserId: string;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}) {
  const [data, setData] = useState<DailyStockCountsResponse | null>(null);
  const [countTab, setCountTab] = useState<'counts' | 'unchecked'>('counts');
  const [uncheckedQuery, setUncheckedQuery] = useState('');
  const [date, setDate] = useState('');
  const [productId, setProductId] = useState('');
  const [countedQty, setCountedQty] = useState('');
  const [voidTarget, setVoidTarget] = useState<StockCountItem | null>(null);
  const [voidCause, setVoidCause] = useState('');
  const [errorBox, setErrorBox] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { armedKey, armOrRun } = useArmedAction();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = date ? `?date=${encodeURIComponent(date)}` : '';
      const res = await apiRequest<DailyStockCountsResponse>(
        `/stock/counts${qs}`,
        { token },
      );
      setData(res);
      if (!date) setDate(res.date);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải kiểm kê', true);
    } finally {
      setLoading(false);
    }
  }, [token, date, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitCount(e: React.FormEvent) {
    e.preventDefault();
    setErrorBox(null);
    const qty = Number(countedQty);
    if (
      !productId ||
      countedQty.trim() === '' ||
      !Number.isInteger(qty) ||
      qty < 0
    ) {
      return;
    }
    try {
      const res = await idempotentRequest<{ status: string; delta: number }>(
        '/stock/counts',
        {
          token,
          body: { productId, countedQty: qty },
        },
      );
      onNotify(
        res.status === 'matched'
          ? 'Đã ghi nhận: Khớp sổ kho'
          : `Đã ghi nhận lệch (${res.delta > 0 ? `+${res.delta}` : res.delta}) — chờ admin duyệt`,
      );
      setCountedQty('');
      await load();
      onChanged();
    } catch (err) {
      setErrorBox(err instanceof Error ? err.message : 'Gửi kiểm kê thất bại');
    }
  }

  async function submitVoid(e: React.FormEvent) {
    e.preventDefault();
    if (!voidTarget || !voidCause.trim()) return;
    setErrorBox(null);
    try {
      await apiRequest(`/stock/counts/${voidTarget.id}/void`, {
        method: 'POST',
        token,
        body: { cause: voidCause.trim() },
      });
      onNotify('Đã hủy phiếu kiểm kê — có thể đếm lại');
      setVoidTarget(null);
      setVoidCause('');
      await load();
      onChanged();
    } catch (err) {
      setErrorBox(err instanceof Error ? err.message : 'Hủy phiếu thất bại');
    }
  }

  async function approveCount(item: StockCountItem) {
    setErrorBox(null);
    try {
      await idempotentRequest(`/stock/counts/${item.id}/approve`, {
        token,
        body: {},
      });
      onNotify(
        `Đã duyệt phiếu kiểm kê (${item.delta > 0 ? `+${item.delta}` : item.delta})`,
      );
      await load();
      onChanged();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.reservingOrders
      ) {
        const list = err.reservingOrders
          .map((o) => `#${shortOrderId(o.orderId)} (${o.reservedQty})`)
          .join(', ');
        setErrorBox(
          `Không thể duyệt vì tồn sau điều chỉnh thấp hơn số đang giữ. Các đơn đang giữ: ${list}`,
        );
        return;
      }
      setErrorBox(err instanceof Error ? err.message : 'Duyệt thất bại');
    }
  }

  // A product with an open discrepancy cannot be counted again
  const openIds = new Set(
    (data?.counts ?? [])
      .filter((c) => c.status === 'pending')
      .map((c) => c.productId),
  );
  const countable = (data?.unchecked ?? []).filter(
    (u) => !openIds.has(u.productId),
  );
  const nextProductId = countable.some((u) => u.productId === productId)
    ? productId
    : (countable[0]?.productId ?? '');

  // The select must never show another product than the one that is sent
  useEffect(() => {
    if (nextProductId === productId) return;
    setProductId(nextProductId);
    setCountedQty('');
  }, [nextProductId, productId]);

  const currentActor = `user:${currentUserId}`;
  const unchNorm = normalizeVi(uncheckedQuery.trim());
  const filteredUnchecked = countable.filter(
    (u) =>
      !unchNorm ||
      normalizeVi(u.name).includes(unchNorm) ||
      normalizeVi(u.sku).includes(unchNorm),
  );

  const subTabs = (
    <div className="v2-row">
      <div className="v2-seg">
        <button
          type="button"
          className={countTab === 'counts' ? 'on' : ''}
          onClick={() => setCountTab('counts')}
        >
          Phiếu đã đếm ({data?.counts.length ?? 0})
        </button>
        <button
          type="button"
          className={countTab === 'unchecked' ? 'on' : ''}
          onClick={() => setCountTab('unchecked')}
        >
          Chưa kiểm ({data?.summary.unchecked ?? 0})
        </button>
      </div>
      {countTab === 'unchecked' ? (
        <input
          className="v2-input"
          style={{ width: isMobile ? '100%' : 240 }}
          placeholder="Tìm mã chưa kiểm…"
          value={uncheckedQuery}
          onChange={(e) => setUncheckedQuery(e.target.value)}
        />
      ) : null}
    </div>
  );

  const headerBar = (
    <div className="v2-row">
      <div>
        <h2 className="v2-h2">Kiểm kê kho ({data?.date ?? '…'})</h2>
        {data ? (
          <div className="btn-group" style={{ marginTop: 4 }}>
            <span className="v2-tag ok">Khớp: {data.summary.matched}</span>
            <span className="v2-tag warn">Lệch: {data.summary.discrepant}</span>
            <span className="v2-tag">Chưa kiểm: {data.summary.unchecked}</span>
          </div>
        ) : null}
      </div>
      <div className="btn-group">
        <input
          type="date"
          className="v2-input"
          style={{ width: 150 }}
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <button
          type="button"
          className="v2-ibtn"
          aria-label="Làm mới kiểm kê"
          title="Làm mới"
          onClick={() => void load()}
          disabled={loading}
        >
          <RefreshIcon />
        </button>
      </div>
    </div>
  );

  const countForm = (
    <form className="v2-card" onSubmit={(e) => void submitCount(e)}>
      <h3 className="v2-h3">Ghi nhận số đếm thực tế</h3>
      <label className="v2-field">
        Sản phẩm chưa kiểm
        <select
          className="v2-input"
          value={productId}
          onChange={(e) => setProductId(e.target.value)}
        >
          {countable.map((u) => (
            <option key={u.productId} value={u.productId}>
              {u.name} ({u.sku}) — Sổ: {u.onHand}
            </option>
          ))}
        </select>
      </label>
      <label className="v2-field">
        Số đếm thực tế (gồm cả hàng đã giữ)
        <input
          type="number"
          min={0}
          className="v2-input"
          value={countedQty}
          onChange={(e) => setCountedQty(e.target.value)}
          required
        />
      </label>
      <button type="submit" className="v2-btn" disabled={!productId}>
        Gửi số đếm
      </button>
    </form>
  );

  const voidModal = voidTarget ? (
    <form className="v2-card" onSubmit={(e) => void submitVoid(e)}>
      <h3 className="v2-h3">Hủy phiếu kiểm kê · {voidTarget.productName}</h3>
      <label className="v2-field">
        Nguyên nhân hủy (bắt buộc)
        <input
          className="v2-input"
          value={voidCause}
          onChange={(e) => setVoidCause(e.target.value)}
          placeholder="Thiếu phiếu nhập sáng nay / đếm nhầm kệ"
          required
        />
      </label>
      <div className="v2-row">
        <button
          type="button"
          className="v2-btn q"
          onClick={() => setVoidTarget(null)}
        >
          Đóng
        </button>
        <button type="submit" className="v2-btn d">
          Xác nhận hủy phiếu
        </button>
      </div>
    </form>
  ) : null;

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {headerBar}
        {errorBox ? <div className="v2-err">{errorBox}</div> : null}
        {voidModal}
        {countForm}
        {subTabs}
        {countTab === 'unchecked'
          ? filteredUnchecked.slice(0, 60).map((u) => (
              <button
                key={u.productId}
                type="button"
                className={`v2-card v2-click ${productId === u.productId ? 'sel' : ''}`}
                onClick={() => {
                  setProductId(u.productId);
                  setCountedQty('');
                }}
              >
                <div className="v2-row">
                  <strong>{u.name}</strong>
                  <span className="v2-tag">Chưa kiểm</span>
                </div>
                <div className="v2-mut">
                  {u.sku} · Sổ: {u.onHand} · Đang giữ: {u.reserved}
                </div>
              </button>
            ))
          : (data?.counts ?? []).map((c) => {
              const isSelfCount = c.countedBy === currentActor;
              const canApprove =
                role === 'admin' && c.status === 'pending' && !isSelfCount;
              return (
                <div key={c.id} className="v2-card">
                  <div className="v2-row">
                    <strong>{c.productName}</strong>
                    <span
                      className={`v2-tag ${c.status === 'matched' || c.status === 'posted' ? 'ok' : c.status === 'pending' ? 'warn' : 'no'}`}
                    >
                      {countStatusLabel(c.status)}
                    </span>
                  </div>
                  <div className="v2-mut">
                    Đếm lúc {formatDateTime(c.countedAt)}
                  </div>
                  <div className="v2-mut">
                    Sổ: {c.bookQty} · Đếm: {c.countedQty} · Lệch:{' '}
                    <strong>{c.delta > 0 ? `+${c.delta}` : c.delta}</strong>
                  </div>
                  {c.question ? (
                    <div className="v2-warn">{c.question}</div>
                  ) : null}
                  {c.movementsSinceCount.length > 0 ? (
                    <div className="v2-mut">
                      Phát sinh sau lúc đếm:{' '}
                      {c.movementsSinceCount
                        .map(
                          (m) =>
                            `${movementLabel(m.type)} (${m.qty > 0 ? `+${m.qty}` : m.qty})`,
                        )
                        .join(', ')}
                    </div>
                  ) : null}
                  {role === 'admin' && c.status === 'pending' && isSelfCount ? (
                    <div className="v2-mut">
                      Bạn là người đếm phiếu này — cần admin khác duyệt.
                    </div>
                  ) : null}
                  {c.status === 'pending' ? (
                    <div className="v2-row">
                      <button
                        type="button"
                        className="v2-btn d"
                        onClick={() => setVoidTarget(c)}
                      >
                        Hủy để đếm lại
                      </button>
                      {canApprove ? (
                        <button
                          type="button"
                          className="v2-btn"
                          onClick={() =>
                            armOrRun(
                              `approve:${c.id}`,
                              () => void approveCount(c),
                            )
                          }
                        >
                          {armedKey === `approve:${c.id}`
                            ? 'Bấm lần nữa để duyệt'
                            : `Duyệt (${c.delta > 0 ? `+${c.delta}` : c.delta})`}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      {headerBar}
      {errorBox ? <div className="v2-err">{errorBox}</div> : null}
      {voidModal}
      {subTabs}
      <div className="v2-split">
        {countTab === 'unchecked' ? (
          <div className="v2-table-wrap">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Sản phẩm chưa kiểm</th>
                  <th className="n">Sổ kho</th>
                  <th className="n">Đang giữ</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {filteredUnchecked.slice(0, 100).map((u) => (
                  <tr
                    key={u.productId}
                    style={{
                      background:
                        productId === u.productId
                          ? 'var(--primary-tint)'
                          : undefined,
                    }}
                  >
                    <td className="mono">{u.sku}</td>
                    <td>
                      <strong>{u.name}</strong>
                    </td>
                    <td className="n">{u.onHand}</td>
                    <td className="n">{u.reserved}</td>
                    <td>
                      <button
                        type="button"
                        className="v2-btn q"
                        onClick={() => {
                          setProductId(u.productId);
                          setCountedQty('');
                        }}
                      >
                        Chọn đếm
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="v2-table-wrap">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Sản phẩm</th>
                  <th className="n">Sổ</th>
                  <th className="n">Đếm</th>
                  <th className="n">Lệch</th>
                  <th>Trạng thái & phát sinh</th>
                  <th>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {(data?.counts ?? []).map((c) => {
                  const isSelfCount = c.countedBy === currentActor;
                  const canApprove =
                    role === 'admin' && c.status === 'pending' && !isSelfCount;
                  return (
                    <tr key={c.id}>
                      <td>
                        <strong>{c.productName}</strong>
                        <div className="v2-mut">
                          {c.sku} · {formatDateTime(c.countedAt)}
                        </div>
                        {c.question ? (
                          <div className="v2-warn" style={{ marginTop: 6 }}>
                            {c.question}
                          </div>
                        ) : null}
                      </td>
                      <td className="n">{c.bookQty}</td>
                      <td className="n">{c.countedQty}</td>
                      <td className="n">
                        <strong>{c.delta > 0 ? `+${c.delta}` : c.delta}</strong>
                      </td>
                      <td>
                        <span
                          className={`v2-tag ${c.status === 'matched' || c.status === 'posted' ? 'ok' : c.status === 'pending' ? 'warn' : 'no'}`}
                        >
                          {countStatusLabel(c.status)}
                        </span>
                        {c.movementsSinceCount.length > 0 ? (
                          <div className="v2-mut" style={{ marginTop: 4 }}>
                            Phát sinh sau đếm:{' '}
                            {c.movementsSinceCount
                              .map(
                                (m) =>
                                  `${movementLabel(m.type)} (${m.qty > 0 ? `+${m.qty}` : m.qty})`,
                              )
                              .join(', ')}
                          </div>
                        ) : null}
                        {c.cause ? (
                          <div className="v2-mut">Lý do: {c.cause}</div>
                        ) : null}
                        {role === 'admin' &&
                        c.status === 'pending' &&
                        isSelfCount ? (
                          <div className="v2-mut">
                            Bạn là người đếm — cần admin khác duyệt.
                          </div>
                        ) : null}
                      </td>
                      <td>
                        {c.status === 'pending' ? (
                          <div className="btn-group">
                            {canApprove ? (
                              <button
                                type="button"
                                className={
                                  armedKey === `approve:${c.id}`
                                    ? 'v2-btn'
                                    : 'v2-ibtn ok'
                                }
                                aria-label="Duyệt lệch kiểm kê"
                                title="Duyệt lệch kiểm kê"
                                onClick={() =>
                                  armOrRun(
                                    `approve:${c.id}`,
                                    () => void approveCount(c),
                                  )
                                }
                              >
                                <CheckIcon />
                                {armedKey === `approve:${c.id}`
                                  ? 'Duyệt?'
                                  : null}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="v2-ibtn d"
                              aria-label="Hủy phiếu kiểm kê"
                              title="Hủy phiếu để đếm lại"
                              onClick={() => setVoidTarget(c)}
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
                {!loading && (data?.counts.length ?? 0) === 0 ? (
                  <tr>
                    <td colSpan={6} className="v2-mut">
                      Chưa có phiếu kiểm kê nào trong ngày này.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        )}
        {countForm}
      </div>
    </div>
  );
}
