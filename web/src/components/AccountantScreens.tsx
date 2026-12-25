import { useCallback, useEffect, useState } from 'react';
import {
  apiRequest,
  type CustomerLedgerResponse,
  type CustomerListItem,
  type StaffRole,
} from '../api';
import { formatDateTime, formatVnd, tierLabel } from '../format';
import { BackIcon, EditIcon, RefreshIcon } from './Icons';

export function AccountantLedgerScreen({
  token,
  role,
  isMobile,
  onNotify,
  onChanged,
}: {
  token: string;
  role: StaffRole;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}) {
  const [customers, setCustomers] = useState<CustomerListItem[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<CustomerListItem | null>(null);
  const [ledger, setLedger] = useState<CustomerLedgerResponse | null>(null);
  const [amountVnd, setAmountVnd] = useState('');
  const [note, setNote] = useState('');
  const [savingPay, setSavingPay] = useState(false);

  const [editingLimit, setEditingLimit] = useState(false);
  const [limitInput, setLimitInput] = useState('');
  const [savingLimit, setSavingLimit] = useState(false);

  const loadCustomers = useCallback(async () => {
    try {
      const res = await apiRequest<{ customers: CustomerListItem[] }>(
        '/customers?limit=200',
        { token },
      );
      setCustomers(res.customers);
      if (selected) {
        const refreshed = res.customers.find((c) => c.id === selected.id);
        if (refreshed) setSelected(refreshed);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải công nợ', true);
    }
  }, [token, selected, onNotify]);

  const loadLedger = useCallback(
    async (customerId: string) => {
      try {
        const res = await apiRequest<CustomerLedgerResponse>(
          `/customers/${customerId}/ledger`,
          { token },
        );
        setLedger(res);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Lỗi tải sổ nợ', true);
      }
    },
    [token, onNotify],
  );

  useEffect(() => {
    void loadCustomers();
  }, [loadCustomers]);

  useEffect(() => {
    if (selected) {
      void loadLedger(selected.id);
    } else {
      setLedger(null);
    }
  }, [selected, loadLedger]);

  async function submitPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    const amt = Number(amountVnd);
    if (!Number.isInteger(amt) || amt <= 0) return;
    setSavingPay(true);
    try {
      await apiRequest(`/customers/${selected.id}/payments`, {
        method: 'POST',
        token,
        headers: {
          'idempotency-key': `web-pay-${selected.id}-${crypto.randomUUID()}`,
        },
        body: { amountVnd: amt, note: note.trim() || undefined },
      });
      onNotify(`Đã ghi thu ${formatVnd(amt)} cho ${selected.name}`);
      setAmountVnd('');
      setNote('');
      await Promise.all([loadCustomers(), loadLedger(selected.id)]);
      onChanged();
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : 'Ghi thu tiền thất bại',
        true,
      );
    } finally {
      setSavingPay(false);
    }
  }

  async function saveCreditLimit(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    const trimmed = limitInput.trim();
    const val = trimmed === '' ? null : Number(trimmed);
    if (val !== null && (!Number.isInteger(val) || val < 0)) return;
    setSavingLimit(true);
    try {
      await apiRequest(`/admin/customers/${selected.id}/credit-limit`, {
        method: 'PUT',
        token,
        body: { creditLimitVnd: val },
      });
      onNotify('Đã cập nhật hạn mức công nợ');
      setEditingLimit(false);
      await Promise.all([loadCustomers(), loadLedger(selected.id)]);
      onChanged();
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : 'Cập nhật hạn mức lỗi',
        true,
      );
    } finally {
      setSavingLimit(false);
    }
  }

  const filtered = customers.filter((c) => {
    const q = query.trim().toLowerCase();
    return (
      !q ||
      c.name.toLowerCase().includes(q) ||
      c.phone.toLowerCase().includes(q)
    );
  });

  const ledgerDetail = selected ? (
    <div className="v2-mobile-stack">
      <div className="v2-card">
        <div className="v2-row">
          <div>
            <strong>{selected.name}</strong>
            <div className="v2-mut">
              {selected.phone} · {tierLabel(selected.tier)}
            </div>
          </div>
          {role === 'admin' ? (
            <button
              type="button"
              className="v2-ibtn p"
              aria-label="Sửa hạn mức công nợ"
              title="Sửa hạn mức công nợ"
              onClick={() => {
                setLimitInput(
                  selected.creditLimitVnd === null
                    ? ''
                    : String(selected.creditLimitVnd),
                );
                setEditingLimit((v) => !v);
              }}
            >
              <EditIcon />
            </button>
          ) : null}
        </div>
        <div className="v2-row">
          <span className="v2-mut">Đang nợ</span>
          <span className="v2-big num">
            {formatVnd(ledger?.balanceVnd ?? selected.balanceVnd)}
          </span>
        </div>
        <div className="v2-row">
          <span className="v2-mut">Hạn mức</span>
          <span className="num">
            {selected.creditLimitVnd === null
              ? 'Không giới hạn'
              : formatVnd(selected.creditLimitVnd)}
          </span>
        </div>
        {editingLimit && role === 'admin' ? (
          <form
            className="v2-mobile-stack"
            onSubmit={(e) => void saveCreditLimit(e)}
          >
            <label className="v2-field">
              Hạn mức mới (VND, để trống = không giới hạn)
              <input
                type="number"
                min={0}
                className="v2-input"
                value={limitInput}
                onChange={(e) => setLimitInput(e.target.value)}
                placeholder="50000000"
              />
            </label>
            <div className="v2-row">
              <button
                type="button"
                className="v2-btn q"
                onClick={() => setEditingLimit(false)}
              >
                Hủy
              </button>
              <button type="submit" className="v2-btn" disabled={savingLimit}>
                Lưu hạn mức
              </button>
            </div>
          </form>
        ) : null}
      </div>

      <form className="v2-card" onSubmit={(e) => void submitPayment(e)}>
        <h3 className="v2-h3">Ghi thu tiền (idempotent)</h3>
        <label className="v2-field">
          Số tiền thu (VND)
          <input
            type="number"
            min={1}
            className="v2-input"
            value={amountVnd}
            onChange={(e) => setAmountVnd(e.target.value)}
            placeholder="1000000"
            required
          />
        </label>
        {(() => {
          const parsedAmt = Number(amountVnd);
          const curBal = ledger?.balanceVnd ?? selected.balanceVnd;
          if (!Number.isInteger(parsedAmt) || parsedAmt <= 0) return null;
          const afterBal = curBal - parsedAmt;
          return (
            <div className={afterBal < 0 ? 'v2-warn' : 'v2-mut'}>
              Nợ sau khi ghi:{' '}
              <strong className="num">{formatVnd(afterBal)}</strong>
              {afterBal < 0 ? ' (thu nhiều hơn số nợ hiện tại)' : ''}
            </div>
          );
        })()}
        <label className="v2-field">
          Ghi chú
          <input
            className="v2-input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Chuyển khoản ngân hàng"
          />
        </label>
        <button type="submit" className="v2-btn" disabled={savingPay}>
          {savingPay
            ? 'Đang ghi…'
            : Number(amountVnd) > 0
              ? `Ghi thu ${formatVnd(Number(amountVnd))}`
              : 'Ghi thu tiền'}
        </button>
      </form>

      <div className="v2-card">
        <h3 className="v2-h3">Lịch sử sổ công nợ (chỉ thêm)</h3>
        {(ledger?.entries ?? []).length === 0 ? (
          <span className="v2-mut">Chưa có phát sinh công nợ.</span>
        ) : (
          (ledger?.entries ?? []).map((en) => (
            <div key={en.id} className="v2-row">
              <div>
                <strong>{en.type}</strong>
                <div className="v2-mut">
                  {formatDateTime(en.createdAt)} · {en.note ?? '—'}
                </div>
              </div>
              <strong className="num">
                {en.amountVnd > 0
                  ? `+${formatVnd(en.amountVnd)}`
                  : formatVnd(en.amountVnd)}
              </strong>
            </div>
          ))
        )}
      </div>
    </div>
  ) : (
    <div className="v2-card">
      <span className="v2-mut">
        Chọn một khách hàng để xem sổ công nợ và ghi thu tiền.
      </span>
    </div>
  );

  if (isMobile) {
    if (selected) {
      return (
        <div className="v2-mobile-stack">
          <button
            type="button"
            className="v2-btn q"
            onClick={() => setSelected(null)}
          >
            <BackIcon /> Danh sách khách hàng
          </button>
          {ledgerDetail}
        </div>
      );
    }
    return (
      <div className="v2-mobile-stack">
        <input
          className="v2-input"
          placeholder="Tìm khách hàng…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {filtered.map((c) => {
          const near =
            c.creditLimitVnd !== null &&
            c.balanceVnd > 0 &&
            c.balanceVnd * 10 >= c.creditLimitVnd * 8;
          return (
            <button
              key={c.id}
              type="button"
              className="v2-card v2-click"
              onClick={() => setSelected(c)}
            >
              <div className="v2-row">
                <strong>{c.name}</strong>
                {near ? <span className="v2-tag no">Gần hạn mức</span> : null}
              </div>
              <div className="v2-big num">{formatVnd(c.balanceVnd)}</div>
              <div className="v2-mut">
                Hạn mức:{' '}
                {c.creditLimitVnd === null
                  ? 'Không giới hạn'
                  : formatVnd(c.creditLimitVnd)}
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      <div className="v2-row">
        <h2 className="v2-h2">Công nợ khách hàng ({filtered.length})</h2>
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
            aria-label="Làm mới công nợ"
            title="Làm mới"
            onClick={() => void loadCustomers()}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>
      <div className="v2-split">
        <div className="v2-table-wrap">
          <table className="v2-table">
            <thead>
              <tr>
                <th>Khách hàng</th>
                <th>SĐT</th>
                <th className="n">Đang nợ</th>
                <th className="n">Hạn mức</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((c) => {
                const near =
                  c.creditLimitVnd !== null &&
                  c.balanceVnd > 0 &&
                  c.balanceVnd * 10 >= c.creditLimitVnd * 8;
                return (
                  <tr
                    key={c.id}
                    style={{
                      background:
                        selected?.id === c.id
                          ? 'var(--primary-tint)'
                          : undefined,
                    }}
                  >
                    <td>
                      <strong>{c.name}</strong>
                      {near ? (
                        <span className="v2-tag no" style={{ marginLeft: 8 }}>
                          ≥ 80%
                        </span>
                      ) : null}
                    </td>
                    <td>{c.phone}</td>
                    <td className="n">{formatVnd(c.balanceVnd)}</td>
                    <td className="n">
                      {c.creditLimitVnd === null
                        ? 'Không giới hạn'
                        : formatVnd(c.creditLimitVnd)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="v2-btn q"
                        onClick={() => setSelected(c)}
                      >
                        Sổ nợ
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {ledgerDetail}
      </div>
    </div>
  );
}
