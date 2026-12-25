import { useCallback, useEffect, useState } from 'react';
import {
  apiRequest,
  idempotentRequest,
  type CatalogProductView,
  type StaffRole,
  type StaffUserView,
} from '../api';
import { roleLabel } from '../format';
import { useArmedAction } from '../hooks/useArmedAction';
import { LockIcon, RefreshIcon, UnlockIcon } from './Icons';

const ALL_ROLES: StaffRole[] = ['sales', 'warehouse', 'accountant', 'admin'];

export function AdminStaffScreen({
  token,
  currentUserId,
  isMobile,
  onNotify,
  onChanged,
}: {
  token: string;
  currentUserId: string;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}) {
  const [users, setUsers] = useState<StaffUserView[]>([]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<StaffRole>('sales');
  const [saving, setSaving] = useState(false);
  const { armedKey, armOrRun } = useArmedAction();

  const load = useCallback(async () => {
    try {
      const res = await apiRequest<{ users: StaffUserView[] }>('/admin/users', {
        token,
      });
      setUsers(res.users);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lỗi tải tài khoản', true);
    }
  }, [token, onNotify]);

  useEffect(() => {
    void load();
  }, [load]);

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await apiRequest('/admin/users', {
        method: 'POST',
        token,
        body: { email: email.trim(), password, role },
      });
      onNotify(`Đã tạo tài khoản ${email.trim()}`);
      setEmail('');
      setPassword('');
      await load();
      onChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Tạo tài khoản lỗi', true);
    } finally {
      setSaving(false);
    }
  }

  async function updateUser(
    u: StaffUserView,
    patch: { role?: StaffRole; active?: boolean },
  ) {
    try {
      await apiRequest(`/admin/users/${u.id}`, {
        method: 'PATCH',
        token,
        body: patch,
      });
      onNotify(`Đã cập nhật ${u.email}`);
      await load();
      onChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Cập nhật thất bại', true);
    }
  }

  const createForm = (
    <form className="v2-card" onSubmit={(e) => void createAccount(e)}>
      <h3 className="v2-h3">Tạo tài khoản nhân viên</h3>
      <label className="v2-field">
        Email
        <input
          type="email"
          className="v2-input"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="nhanvien@minhan.local"
          required
        />
      </label>
      <label className="v2-field">
        Mật khẩu (tối thiểu 8 ký tự)
        <input
          type="password"
          minLength={8}
          className="v2-input"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </label>
      <label className="v2-field">
        Vai trò
        <select
          className="v2-input"
          value={role}
          onChange={(e) => setRole(e.target.value as StaffRole)}
        >
          {ALL_ROLES.map((r) => (
            <option key={r} value={r}>
              {roleLabel(r)}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="v2-btn" disabled={saving}>
        {saving ? 'Đang tạo…' : 'Tạo tài khoản'}
      </button>
    </form>
  );

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {createForm}
        {users.map((u) => (
          <div key={u.id} className="v2-card">
            <div className="v2-row">
              <strong>{u.email}</strong>
              {u.id !== currentUserId ? (
                u.active ? (
                  <button
                    type="button"
                    className={
                      armedKey === `lock:${u.id}` ? 'v2-btn d' : 'v2-ibtn d'
                    }
                    aria-label={
                      armedKey === `lock:${u.id}`
                        ? 'Bấm lần nữa để xác nhận khóa tài khoản'
                        : 'Khóa tài khoản'
                    }
                    title={
                      armedKey === `lock:${u.id}`
                        ? 'Bấm lần nữa để khóa'
                        : 'Khóa tài khoản'
                    }
                    onClick={() =>
                      armOrRun(
                        `lock:${u.id}`,
                        () => void updateUser(u, { active: false }),
                      )
                    }
                  >
                    <LockIcon />
                    {armedKey === `lock:${u.id}` ? 'Xác nhận khóa?' : null}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="v2-ibtn ok"
                    aria-label="Mở khóa tài khoản"
                    title="Mở khóa tài khoản"
                    onClick={() => void updateUser(u, { active: true })}
                  >
                    <UnlockIcon />
                  </button>
                )
              ) : (
                <span className="v2-tag">Bạn</span>
              )}
            </div>
            <div className="v2-row">
              <span className={`v2-tag ${u.active ? 'ok' : 'no'}`}>
                {u.active ? 'Hoạt động' : 'Đã khóa'}
              </span>
              <select
                className="v2-input"
                style={{ width: 140 }}
                value={u.role}
                disabled={u.id === currentUserId}
                onChange={(e) =>
                  void updateUser(u, { role: e.target.value as StaffRole })
                }
              >
                {ALL_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roleLabel(r)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      <div className="v2-row">
        <h2 className="v2-h2">Tài khoản nhân viên ({users.length})</h2>
        <button
          type="button"
          className="v2-ibtn"
          aria-label="Làm mới danh sách tài khoản"
          title="Làm mới"
          onClick={() => void load()}
        >
          <RefreshIcon />
        </button>
      </div>
      <div className="v2-split">
        <div className="v2-table-wrap">
          <table className="v2-table">
            <thead>
              <tr>
                <th>Email</th>
                <th>Vai trò</th>
                <th>Trạng thái</th>
                <th>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <strong>{u.email}</strong>
                  </td>
                  <td>
                    <select
                      className="v2-input"
                      style={{ width: 140 }}
                      value={u.role}
                      disabled={u.id === currentUserId}
                      onChange={(e) =>
                        void updateUser(u, {
                          role: e.target.value as StaffRole,
                        })
                      }
                    >
                      {ALL_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {roleLabel(r)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <span className={`v2-tag ${u.active ? 'ok' : 'no'}`}>
                      {u.active ? 'Hoạt động' : 'Đã khóa'}
                    </span>
                  </td>
                  <td>
                    {u.id !== currentUserId ? (
                      u.active ? (
                        <button
                          type="button"
                          className={
                            armedKey === `lock:${u.id}`
                              ? 'v2-btn d'
                              : 'v2-ibtn d'
                          }
                          aria-label={
                            armedKey === `lock:${u.id}`
                              ? 'Bấm lần nữa để xác nhận khóa tài khoản'
                              : 'Khóa tài khoản'
                          }
                          title={
                            armedKey === `lock:${u.id}`
                              ? 'Bấm lần nữa để khóa'
                              : 'Khóa tài khoản'
                          }
                          onClick={() =>
                            armOrRun(
                              `lock:${u.id}`,
                              () => void updateUser(u, { active: false }),
                            )
                          }
                        >
                          <LockIcon />
                          {armedKey === `lock:${u.id}`
                            ? 'Xác nhận khóa?'
                            : null}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="v2-ibtn ok"
                          aria-label="Mở khóa tài khoản"
                          title="Mở khóa tài khoản"
                          onClick={() => void updateUser(u, { active: true })}
                        >
                          <UnlockIcon />
                        </button>
                      )
                    ) : (
                      <span className="v2-mut">Tài khoản hiện tại</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {createForm}
      </div>
    </div>
  );
}

export function AdminSettingsScreen({
  token,
  aiEnabled,
  isMobile,
  onNotify,
  onChanged,
}: {
  token: string;
  aiEnabled: boolean;
  isMobile: boolean;
  onNotify: (msg: string, isError?: boolean) => void;
  onChanged: () => void;
}) {
  const [products, setProducts] = useState<CatalogProductView[]>([]);
  const [productId, setProductId] = useState('');
  const [qtyDelta, setQtyDelta] = useState('-1');
  const [reason, setReason] = useState('');
  const [savingAi, setSavingAi] = useState(false);
  const [savingAdj, setSavingAdj] = useState(false);

  useEffect(() => {
    void apiRequest<{ products: CatalogProductView[] }>('/products', { token })
      .then((res) => {
        setProducts(res.products);
        if (res.products[0]) setProductId(res.products[0].id);
      })
      .catch(() => {});
  }, [token]);

  async function toggleAi() {
    setSavingAi(true);
    try {
      await apiRequest('/admin/settings', {
        method: 'PUT',
        token,
        body: { ai_enabled: !aiEnabled },
      });
      onNotify(
        !aiEnabled ? 'Đã bật AI đọc tin nhắn' : 'Đã tắt AI đọc tin nhắn',
      );
      onChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lưu cài đặt lỗi', true);
    } finally {
      setSavingAi(false);
    }
  }

  async function submitAdjustment(e: React.FormEvent) {
    e.preventDefault();
    const delta = Number(qtyDelta);
    if (!productId || !Number.isInteger(delta) || delta === 0 || !reason.trim())
      return;
    setSavingAdj(true);
    try {
      await idempotentRequest('/stock/adjustments', {
        token,
        body: { productId, qtyDelta: delta, reason: reason.trim() },
      });
      onNotify('Đã ghi điều chỉnh tồn kho');
      setReason('');
      onChanged();
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : 'Điều chỉnh thất bại',
        true,
      );
    } finally {
      setSavingAdj(false);
    }
  }

  const aiCard = (
    <div className="v2-card">
      <h3 className="v2-h3">Công tắc AI theo nhà phân phối</h3>
      <div className="v2-mut">
        Khi tắt AI, đơn nhập tay, xuất kho, công nợ và kiểm kê vẫn hoạt động đầy
        đủ.
      </div>
      <div className="v2-row">
        <span className={`v2-tag ${aiEnabled ? 'ok' : 'no'}`}>
          {aiEnabled ? 'AI đang bật' : 'AI đang tắt'}
        </span>
        <button
          type="button"
          className="v2-btn q"
          disabled={savingAi}
          onClick={() => void toggleAi()}
        >
          {aiEnabled ? 'Tắt AI' : 'Bật AI'}
        </button>
      </div>
    </div>
  );

  const adjCard = (
    <form className="v2-card" onSubmit={(e) => void submitAdjustment(e)}>
      <h3 className="v2-h3">Điều chỉnh tồn kho thủ công (chỉ Admin)</h3>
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
        Chênh lệch (số nguyên khác 0, ví dụ -5 hoặc 10)
        <input
          type="number"
          className="v2-input"
          value={qtyDelta}
          onChange={(e) => setQtyDelta(e.target.value)}
          required
        />
      </label>
      <label className="v2-field">
        Lý do (bắt buộc)
        <input
          className="v2-input"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Hàng rách bao khi bốc xếp"
          required
        />
      </label>
      <button type="submit" className="v2-btn" disabled={savingAdj}>
        {savingAdj ? 'Đang ghi…' : 'Ghi điều chỉnh'}
      </button>
    </form>
  );

  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {aiCard}
        {adjCard}
      </div>
    );
  }

  return (
    <div className="v2-pad">
      <h2 className="v2-h2">Cài đặt & điều chỉnh quản trị</h2>
      <div className="v2-grid2">
        {aiCard}
        {adjCard}
      </div>
    </div>
  );
}
