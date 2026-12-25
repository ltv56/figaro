import type { HomeSummaryResponse } from '../api';
import { formatVnd } from '../format';
import { PlusIcon, RefreshIcon } from './Icons';

export interface RoleHomeProps {
  summary: HomeSummaryResponse | null;
  loading: boolean;
  isMobile: boolean;
  onNavigate: (tab: string) => void;
  onRefresh: () => void;
  onOpenDemoChat?: () => void;
}

export function RoleHome({
  summary,
  loading,
  isMobile,
  onNavigate,
  onRefresh,
  onOpenDemoChat,
}: RoleHomeProps) {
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
        onClick={onRefresh}
        disabled={loading}
      >
        <RefreshIcon />
      </button>
    </div>
  );

  if (summary.role === 'sales') {
    const m = summary.metrics;
    if (isMobile) {
      return (
        <div className="v2-mobile-stack">
          {header('Trang chủ Sale', 'Việc cần xử lý hôm nay')}
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Đơn chờ duyệt</span>
            <span className="v2-big num">{m.awaitingReviewOrders}</span>
            <button
              type="button"
              className="v2-btn"
              onClick={() => onNavigate('orders')}
            >
              Mở đơn hàng
            </button>
          </div>
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Hội thoại đang mở</span>
            <span className="v2-big num">{m.openConversations}</span>
            <div className="v2-row">
              <button
                type="button"
                className="v2-btn q"
                onClick={() => onNavigate('inbox')}
              >
                Mở hộp thư
              </button>
              {summary.demoMode && onOpenDemoChat ? (
                <button
                  type="button"
                  className="v2-btn q"
                  onClick={onOpenDemoChat}
                >
                  Chat demo
                </button>
              ) : null}
            </div>
          </div>
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Đơn đã duyệt (chờ kho)</span>
            <span className="v2-big num">{m.confirmedOrders}</span>
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('orders')}
            >
              <PlusIcon /> Tạo đơn tay
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="v2-pad">
        {header('Trang chủ Sale', 'Tổng quan đơn hàng và khách hàng')}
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
      </div>
    );
  }

  if (summary.role === 'warehouse') {
    const m = summary.metrics;
    if (isMobile) {
      return (
        <div className="v2-mobile-stack">
          {header('Trang chủ Kho', 'Xuất giao và kiểm kê hôm nay')}
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Đơn cần xuất</span>
            <span className="v2-big num">{m.confirmedOrders}</span>
            <button
              type="button"
              className="v2-btn"
              onClick={() => onNavigate('fulfillment')}
            >
              Soạn & xuất kho
            </button>
          </div>
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Đơn đang giao</span>
            <span className="v2-big num">{m.shippingOrders}</span>
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('fulfillment')}
            >
              Cập nhật giao hàng
            </button>
          </div>
          <div className="v2-card v2-kpi">
            <span className="v2-mut">
              Chưa kiểm kê hôm nay ({m.pendingStockCounts} phiếu chờ duyệt)
            </span>
            <span className="v2-big num">{m.uncheckedToday}</span>
            <button
              type="button"
              className="v2-btn q"
              onClick={() => onNavigate('counts')}
            >
              Bắt đầu kiểm kê
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="v2-pad">
        {header(
          'Trang chủ Kho',
          'Không hiển thị tiền — chỉ số lượng và trạng thái',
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
      </div>
    );
  }

  if (summary.role === 'accountant') {
    const m = summary.metrics;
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
          <div className="v2-card v2-kpi">
            <span className="v2-mut">Khách gần / vượt hạn mức</span>
            <span className="v2-big num">{m.customersNearLimit}</span>
            <span className="v2-mut">
              Trên tổng {m.customersWithDebt} khách đang nợ
            </span>
          </div>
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
      </div>
    );
  }

  // admin
  const m = summary.metrics;
  if (isMobile) {
    return (
      <div className="v2-mobile-stack">
        {header('Trang chủ Admin', 'Tổng quan vận hành')}
        <div className="v2-card v2-kpi">
          <span className="v2-mut">Phiếu kiểm kê chờ duyệt</span>
          <span className="v2-big num">{m.pendingStockCounts}</span>
          <button
            type="button"
            className="v2-btn"
            onClick={() => onNavigate('counts')}
          >
            Duyệt kiểm kê
          </button>
        </div>
        <div className="v2-card v2-kpi">
          <span className="v2-mut">Đơn chờ duyệt</span>
          <span className="v2-big num">{m.awaitingReviewOrders}</span>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => onNavigate('orders')}
          >
            Mở đơn hàng
          </button>
        </div>
        <div className="v2-card v2-kpi">
          <span className="v2-mut">
            Nhân viên hoạt động: {m.activeStaff} · AI:{' '}
            {m.aiEnabled ? 'Đang bật' : 'Đã tắt'}
          </span>
          <span className="v2-big num">{formatVnd(m.totalDebtVnd)}</span>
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
      </div>
    );
  }

  return (
    <div className="v2-pad">
      {header(
        'Trang chủ Admin',
        'Duyệt kiểm kê, đơn vượt hạn mức, nhân sự và cấu hình',
      )}
      <div className="v2-grid3">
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
          <span className="v2-tag">Có thể duyệt vượt hạn mức</span>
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
    </div>
  );
}
