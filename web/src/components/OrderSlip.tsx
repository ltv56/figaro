import { useEffect, useRef, useState } from 'react';
import type {
  CatalogProductView,
  ChatMessage,
  OrderLineView,
  OrderView,
} from '../api';
import {
  findSourceMessageId,
  formatVnd,
  shortOrderId,
  statusInfo,
  tierLabel,
  unitPriceForTier,
} from '../format';
import { ArrowUpRightIcon, BackIcon } from './Icons';

export interface SlipErrorState {
  title: string;
  detail: string;
  items?: string[];
}

interface OrderSlipProps {
  order: OrderView | null;
  customerName: string;
  customerTier: string;
  messages: ChatMessage[];
  lastProcessedSeq: number;
  unseenCount: number;
  hasReadNew: boolean;
  products: CatalogProductView[];
  checkedLines: Record<string, boolean>;
  armedAction: string;
  busyAction: boolean;
  slipError: SlipErrorState | null;
  flashedLineNos: number[];
  editingLineNo: number | null;
  onBackToChat: () => void;
  onJumpToMessage: (msgId: string) => void;
  onViewUnseen: () => void;
  onAckUnseen: () => void;
  onCheckLine: (key: string) => void;
  onStartEdit: (lineNo: number | null) => void;
  onSaveEdit: (
    lineNo: number,
    payload: { productId: string; productUnitId: string; qty: number },
  ) => Promise<void>;
  onApprove: () => void;
  onReject: () => void;
  onCancel: () => void;
  onOpenAudit: (orderId: string) => void;
}

export function lineCheckKey(order: OrderView, lineNo: number): string {
  return `${order.id}:v${order.version}:L${lineNo}`;
}

export function lineNeedsReviewCheck(
  order: OrderView,
  line: OrderLineView,
  checkedLines: Record<string, boolean>,
): boolean {
  if (line.match_status === 'sales_edited') return false;
  if (line.match_score === null) return false;
  if (line.match_score >= 0.95) return false;
  return !checkedLines[lineCheckKey(order, line.line_no)];
}

export function OrderSlip(props: OrderSlipProps) {
  const {
    order,
    customerName,
    customerTier,
    messages,
    lastProcessedSeq,
    unseenCount,
    hasReadNew,
    products,
    checkedLines,
    armedAction,
    busyAction,
    slipError,
    flashedLineNos,
    editingLineNo,
    onBackToChat,
    onJumpToMessage,
    onViewUnseen,
    onAckUnseen,
    onCheckLine,
    onStartEdit,
    onSaveEdit,
    onApprove,
    onReject,
    onCancel,
    onOpenAudit,
  } = props;

  const [editProductId, setEditProductId] = useState('');
  const [editUnitId, setEditUnitId] = useState('');
  const [editQty, setEditQty] = useState('1');
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const initEditKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (editingLineNo === null || !order) {
      initEditKeyRef.current = null;
      setEditError('');
      return;
    }
    // Only seed inputs once per (order, version, line) so background polling never wipes user edits
    const key = `${order.id}:v${order.version}:L${editingLineNo}`;
    if (initEditKeyRef.current === key) return;
    const line = order.lines.find((l) => l.line_no === editingLineNo);
    if (!line) return;
    const matchedProd =
      products.find((p) => p.id === line.product_id) ?? products[0];
    if (matchedProd) {
      setEditProductId(matchedProd.id);
      const matchedUnit =
        matchedProd.units.find((u) => u.id === line.product_unit_id) ??
        matchedProd.units[0];
      setEditUnitId(matchedUnit?.id ?? '');
    }
    setEditQty(String(line.qty ?? 1));
    setEditError('');
    initEditKeyRef.current = key;
  }, [editingLineNo, order, products]);

  if (!order) {
    return (
      <article className="order-sheet">
        <div className="os-head">
          <button
            type="button"
            className="btn btn-sm btn-outline back"
            onClick={onBackToChat}
          >
            <BackIcon /> Chat
          </button>
          <strong>Đơn hàng</strong>
        </div>
        <div className="empty">
          <strong>Chưa có đơn hàng</strong>
          <span className="muted">
            Đơn nháp sẽ xuất hiện khi nhận được yêu cầu đặt hàng.
          </span>
        </div>
      </article>
    );
  }

  const st = statusInfo(order.status);
  const isReview = order.status === 'awaiting_review';
  const canEdit =
    order.status === 'awaiting_review' || order.status === 'awaiting_customer';
  const pendingCheckCount = isReview
    ? order.lines.filter((l) => lineNeedsReviewCheck(order, l, checkedLines))
        .length
    : 0;
  const approveBlocked =
    busyAction ||
    editingLineNo !== null ||
    pendingCheckCount > 0 ||
    unseenCount > 0;

  const selectedProduct = products.find((p) => p.id === editProductId);

  const handleProductChange = (nextProductId: string) => {
    setEditProductId(nextProductId);
    const prod = products.find((p) => p.id === nextProductId);
    const defaultUnit =
      prod?.units.find((u) => u.isDefault) ?? prod?.units[0] ?? null;
    setEditUnitId(defaultUnit?.id ?? '');
    setEditError('');
  };

  const handleSave = async (line: OrderLineView) => {
    const qtyNum = Number(editQty);
    if (!Number.isInteger(qtyNum) || qtyNum < 1 || qtyNum > 100_000) {
      setEditError('Nhập số lượng nguyên dương hợp lệ.');
      return;
    }
    if (!editProductId || !editUnitId) {
      setEditError('Chọn sản phẩm và đơn vị hợp lệ.');
      return;
    }
    if (
      editProductId === line.product_id &&
      editUnitId === line.product_unit_id &&
      qtyNum === line.qty
    ) {
      setEditError('Chưa có thay đổi. Chọn Hủy để quay lại.');
      return;
    }
    setSavingEdit(true);
    setEditError('');
    try {
      await onSaveEdit(line.line_no, {
        productId: editProductId,
        productUnitId: editUnitId,
        qty: qtyNum,
      });
    } catch (err) {
      setEditError(
        err instanceof Error ? err.message : 'Không cập nhật được dòng hàng.',
      );
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <article className="order-sheet" data-order={order.id}>
      <div className="os-head">
        <button
          type="button"
          className="btn btn-sm btn-outline back"
          onClick={onBackToChat}
        >
          <BackIcon /> Chat
        </button>
        <div>
          <div className="os-title">Đơn #{shortOrderId(order.id)}</div>
          <div className="os-sub num">
            Bản {order.version} · Bảng giá {tierLabel(customerTier)}
          </div>
        </div>
        <span className="status-text">
          <span className={`dot dot-${st.dot}`} />
          {st.label}
        </span>
        <span className="order-customer">{customerName}</span>
      </div>

      <div className="line-list">
        {order.lines.map((line) => {
          const sourceMsgId = findSourceMessageId(
            messages,
            line,
            lastProcessedSeq,
          );
          const lineTotal =
            line.qty !== null && line.unit_price_vnd !== null
              ? line.qty * line.unit_price_vnd
              : null;
          const scorePct =
            line.match_score !== null
              ? `${Math.round(line.match_score * 100)}%`
              : null;
          const checkKey = lineCheckKey(order, line.line_no);
          const isChecked = Boolean(checkedLines[checkKey]);
          const isEdited = line.match_status === 'sales_edited';
          const needsCheck =
            isReview && lineNeedsReviewCheck(order, line, checkedLines);
          const isFlashed = flashedLineNos.includes(line.line_no);
          const isEditing = editingLineNo === line.line_no;

          return (
            <div
              key={line.line_no}
              id={`line-${line.line_no}`}
              className={`line-row ${isFlashed ? 'flash' : ''}`}
            >
              <div className="line-main">
                <span>{line.product_name ?? 'Chưa khớp sản phẩm'}</span>
                <span className="l-total num">
                  {lineTotal !== null ? formatVnd(lineTotal) : '—'}
                </span>
              </div>

              <div className="line-meta">
                <span className="mono">{line.sku ?? '—'}</span>
                <span className="l-unit num">
                  {line.qty ?? '?'} {line.unit_name ?? ''}
                  {line.unit_price_vnd !== null
                    ? ` × ${formatVnd(line.unit_price_vnd)}`
                    : ''}
                </span>
              </div>

              <div className="line-source">
                {sourceMsgId ? (
                  <button
                    type="button"
                    className="src"
                    title="Xem tin gốc"
                    onClick={() => onJumpToMessage(sourceMsgId)}
                  >
                    “{line.raw_text}” <ArrowUpRightIcon />
                  </button>
                ) : (
                  <span>“{line.raw_text}”</span>
                )}
                {canEdit && editingLineNo === null && products.length > 0 && (
                  <button
                    type="button"
                    className="text-link"
                    aria-label={`Sửa ${line.product_name ?? line.raw_text}`}
                    onClick={() => onStartEdit(line.line_no)}
                  >
                    Sửa
                  </button>
                )}
              </div>

              {isEditing ? (
                <div className="edit-box">
                  <div
                    className={`edit-row ${
                      (selectedProduct?.units.length ?? 0) > 1
                        ? 'with-unit'
                        : ''
                    }`}
                  >
                    <label>
                      Sản phẩm
                      <select
                        value={editProductId}
                        onChange={(e) => handleProductChange(e.target.value)}
                      >
                        {products.map((p) => {
                          const defUnit =
                            p.units.find((u) => u.isDefault) ?? p.units[0];
                          const pPrice = defUnit
                            ? unitPriceForTier(defUnit, customerTier)
                            : null;
                          return (
                            <option key={p.id} value={p.id}>
                              {p.name}
                              {pPrice !== null && defUnit
                                ? ` · ${formatVnd(pPrice)}/${defUnit.unitName}`
                                : ''}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                    {(selectedProduct?.units.length ?? 0) > 1 && (
                      <label>
                        Đơn vị
                        <select
                          value={editUnitId}
                          onChange={(e) => {
                            setEditUnitId(e.target.value);
                            setEditError('');
                          }}
                        >
                          {selectedProduct?.units.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.unitName}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label>
                      Số lượng
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={editQty}
                        onChange={(e) => {
                          setEditQty(e.target.value);
                          setEditError('');
                        }}
                      />
                    </label>
                  </div>
                  {editError && (
                    <div className="error" role="alert">
                      {editError}
                    </div>
                  )}
                  <div className="btn-group">
                    <button
                      type="button"
                      className="btn btn-text btn-sm"
                      disabled={savingEdit}
                      onClick={() => onStartEdit(null)}
                    >
                      Hủy
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={savingEdit}
                      onClick={() => void handleSave(line)}
                    >
                      {savingEdit
                        ? 'Đang cập nhật…'
                        : 'Cập nhật và gửi khách xác nhận'}
                    </button>
                  </div>
                </div>
              ) : needsCheck ? (
                <div className="check-bar">
                  <span>Khớp {scorePct} · Cần kiểm tra</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => onCheckLine(checkKey)}
                  >
                    Đúng sản phẩm
                  </button>
                </div>
              ) : (
                <div className="cust-meta" style={{ marginTop: 4 }}>
                  {isEdited
                    ? scorePct
                      ? `Đã sửa · Khớp ban đầu ${scorePct}`
                      : 'Nhân viên đã cập nhật'
                    : isChecked && scorePct
                      ? `Đã kiểm tra · Khớp ${scorePct}`
                      : scorePct
                        ? `Khớp ${scorePct}`
                        : 'Đang chờ xác định'}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <footer className="os-foot">
        {isReview && unseenCount > 0 && (
          <div className="unseen-note">
            <strong>{unseenCount} tin mới sau khi xác nhận</strong>
            <button type="button" className="text-link" onClick={onViewUnseen}>
              Xem tin
            </button>
            {hasReadNew && (
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={onAckUnseen}
              >
                Đã xem, giữ nguyên đơn
              </button>
            )}
          </div>
        )}

        {slipError && (
          <div className="slip-error" role="alert">
            <strong>{slipError.title}</strong>
            <span>{slipError.detail}</span>
            {slipError.items && slipError.items.length > 0 && (
              <ul>
                {slipError.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="sum-row">
          <span>Tổng tiền</span>
          <span className="tot-val num">{formatVnd(order.total_vnd)}</span>
        </div>
        <div className="foot-info">
          <span>
            {isReview && pendingCheckCount > 0
              ? `Cần kiểm tra ${pendingCheckCount} dòng trước khi duyệt`
              : `${order.lines.length} dòng hàng`}
          </span>
          <button
            type="button"
            className="text-link"
            onClick={() => onOpenAudit(order.id)}
          >
            Lịch sử đơn
          </button>
        </div>

        <div className="action-row">
          {isReview && (
            <>
              {editingLineNo === null && (
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={busyAction}
                  onClick={onReject}
                >
                  {armedAction === 'reject' ? 'Xác nhận trả lại' : 'Trả lại'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={approveBlocked}
                onClick={onApprove}
              >
                {busyAction ? 'Đang duyệt…' : 'Duyệt & giữ hàng'}
              </button>
            </>
          )}
          {order.status === 'confirmed' && (
            <button
              type="button"
              className="btn btn-danger-text"
              disabled={busyAction}
              onClick={onCancel}
            >
              {armedAction === 'cancel'
                ? 'Xác nhận hủy và nhả hàng'
                : 'Hủy và nhả hàng'}
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}
