import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  apiRequest,
  type HomeSummaryResponse,
  type LoginResponse,
  type StaffRole,
  type StaffSession,
} from './api';
import { AccountantLedgerScreen } from './components/AccountantScreens';
import {
  AdminSettingsScreen,
  AdminStaffScreen,
} from './components/AdminScreens';
import { DemoConsole } from './components/DemoConsole';
import {
  BackIcon,
  BrandLogo,
  DesktopIcon,
  HomeIcon,
  LogoutIcon,
  PhoneIcon,
} from './components/Icons';
import { RoleHome } from './components/RoleHome';
import { SalesInboxScreen } from './components/SalesInboxScreen';
import {
  SalesCustomersScreen,
  SalesOrdersScreen,
} from './components/SalesScreens';
import {
  StockCountsScreen,
  WarehouseFulfillmentScreen,
  WarehouseStockScreen,
} from './components/WarehouseScreens';
import { roleLabel } from './format';

const SESSION_KEY = 'figaro.staff.session';

interface NavItem {
  id: string;
  label: string;
}

const ROLE_TABS: Record<StaffRole, NavItem[]> = {
  sales: [
    { id: 'home', label: 'Trang chủ' },
    { id: 'inbox', label: 'Hộp thư' },
    { id: 'orders', label: 'Đơn hàng' },
    { id: 'customers', label: 'Khách hàng' },
  ],
  warehouse: [
    { id: 'home', label: 'Trang chủ' },
    { id: 'fulfillment', label: 'Xuất giao' },
    { id: 'stock', label: 'Tồn kho' },
    { id: 'counts', label: 'Kiểm kê' },
  ],
  accountant: [
    { id: 'home', label: 'Trang chủ' },
    { id: 'ledger', label: 'Công nợ' },
  ],
  admin: [
    { id: 'home', label: 'Trang chủ' },
    { id: 'orders', label: 'Đơn hàng' },
    { id: 'counts', label: 'Kiểm kê' },
    { id: 'ledger', label: 'Công nợ' },
    { id: 'staff', label: 'Tài khoản' },
    { id: 'settings', label: 'Cài đặt' },
  ],
};

function loadSavedSession(): StaffSession | null {
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StaffSession;
    if (parsed && typeof parsed.token === 'string' && parsed.user?.role) {
      return parsed;
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

function useAutoMobile(): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(max-width: 767px)').matches
      : false,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return mobile;
}

export function App() {
  const [session, setSession] = useState<StaffSession | null>(loadSavedSession);
  const [tenantSlug, setTenantSlug] = useState('minh-an');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  const [tab, setTab] = useState('home');
  const [summary, setSummary] = useState<HomeSummaryResponse | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [demoChatOpen, setDemoChatOpen] = useState(false);
  const [toast, setToast] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const autoMobile = useAutoMobile();
  const [layoutOverride, setLayoutOverride] = useState<
    'auto' | 'desktop' | 'mobile'
  >('auto');
  const isMobile =
    layoutOverride === 'auto' ? autoMobile : layoutOverride === 'mobile';

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3500);
  }, []);

  const logout = useCallback(() => {
    window.sessionStorage.removeItem(SESSION_KEY);
    setSession(null);
    setSummary(null);
    setTab('home');
    setDemoChatOpen(false);
  }, []);

  const fetchSummary = useCallback(async () => {
    if (!session) return;
    setLoadingSummary(true);
    try {
      const data = await apiRequest<HomeSummaryResponse>('/home/summary', {
        token: session.token,
      });
      setSummary(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        logout();
        setLoginErr('Phiên đăng nhập đã hết hạn hoặc tài khoản đã bị khóa.');
      } else {
        notify(err instanceof Error ? err.message : 'Lỗi tải dữ liệu', true);
      }
    } finally {
      setLoadingSummary(false);
    }
  }, [session, logout, notify]);

  useEffect(() => {
    if (session) {
      void fetchSummary();
    }
  }, [session, fetchSummary]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginErr(null);
    setLoggingIn(true);
    try {
      const res = await apiRequest<LoginResponse>('/auth/login', {
        method: 'POST',
        body: {
          tenantSlug: tenantSlug.trim(),
          email: email.trim(),
          password,
        },
      });
      const next: StaffSession = {
        token: res.token,
        user: res.user,
        tenantSlug: tenantSlug.trim(),
      };
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
      setSession(next);
      setPassword('');
      setTab('home');
    } catch (err) {
      setLoginErr(
        err instanceof Error ? err.message : 'Đăng nhập không thành công',
      );
    } finally {
      setLoggingIn(false);
    }
  }

  if (demoChatOpen) {
    return (
      <div className="app">
        <div className="v2-demo-banner">
          <span>Chế độ chat demo (DEMO_MODE)</span>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => setDemoChatOpen(false)}
          >
            Quay lại giao diện nhân viên
          </button>
        </div>
        <div style={{ flex: 1, minHeight: 0 }}>
          <DemoConsole />
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="v2-login-wrap">
        <form className="v2-login-card" onSubmit={(e) => void handleLogin(e)}>
          <div className="brand">
            <BrandLogo />
            <span>Figaro</span>
          </div>
          <div className="v2-mut">
            Đăng nhập tài khoản nhân viên (Sale, Kho, Kế toán, Admin)
          </div>
          <label className="v2-field">
            Mã công ty (tenant slug)
            <input
              className="v2-input"
              value={tenantSlug}
              onChange={(e) => setTenantSlug(e.target.value)}
              required
            />
          </label>
          <label className="v2-field">
            Email
            <input
              className="v2-input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="sales@minhan.local"
              required
            />
          </label>
          <label className="v2-field">
            Mật khẩu
            <input
              className="v2-input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {loginErr ? <div className="v2-err">{loginErr}</div> : null}
          <button type="submit" className="v2-btn" disabled={loggingIn}>
            {loggingIn ? 'Đang đăng nhập…' : 'Đăng nhập'}
          </button>
          <button
            type="button"
            className="v2-btn q"
            onClick={() => setDemoChatOpen(true)}
          >
            Mở hộp thư demo v1 (khi bật DEMO_MODE)
          </button>
        </form>
      </div>
    );
  }

  const tabs = ROLE_TABS[session.user.role];
  const renderContent = () => {
    if (tab === 'inbox') {
      return (
        <SalesInboxScreen
          token={session.token}
          isMobile={isMobile}
          onNotify={notify}
          onOpenOrderTab={() => setTab('orders')}
        />
      );
    }
    if (tab === 'orders') {
      return (
        <SalesOrdersScreen
          token={session.token}
          role={session.user.role}
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    if (tab === 'customers') {
      return (
        <SalesCustomersScreen
          token={session.token}
          isMobile={isMobile}
          onNotify={notify}
        />
      );
    }
    if (tab === 'fulfillment') {
      return (
        <WarehouseFulfillmentScreen
          token={session.token}
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    if (tab === 'stock') {
      return (
        <WarehouseStockScreen
          token={session.token}
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    if (tab === 'counts') {
      return (
        <StockCountsScreen
          token={session.token}
          role={session.user.role}
          currentUserId={session.user.id}
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    if (tab === 'ledger') {
      return (
        <AccountantLedgerScreen
          token={session.token}
          role={session.user.role}
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    if (tab === 'staff') {
      return (
        <AdminStaffScreen
          token={session.token}
          currentUserId={session.user.id}
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    if (tab === 'settings') {
      return (
        <AdminSettingsScreen
          token={session.token}
          aiEnabled={
            summary?.role === 'admin' ? summary.metrics.aiEnabled : true
          }
          isMobile={isMobile}
          onNotify={notify}
          onChanged={() => void fetchSummary()}
        />
      );
    }
    return (
      <RoleHome
        token={session.token}
        summary={summary}
        loading={loadingSummary}
        isMobile={isMobile}
        onNavigate={setTab}
        onRefresh={() => void fetchSummary()}
        onOpenDemoChat={
          summary?.demoMode ? () => setDemoChatOpen(true) : undefined
        }
      />
    );
  };
  const content = renderContent();

  const layoutToggle = (
    <button
      type="button"
      className="v2-ibtn"
      aria-label={
        isMobile ? 'Chuyển giao diện máy tính' : 'Chuyển giao diện điện thoại'
      }
      title={
        isMobile ? 'Chuyển giao diện máy tính' : 'Chuyển giao diện điện thoại'
      }
      onClick={() => setLayoutOverride(isMobile ? 'desktop' : 'mobile')}
    >
      {isMobile ? <DesktopIcon /> : <PhoneIcon />}
    </button>
  );

  if (isMobile) {
    return (
      <div className="v2-mobile-shell">
        <header className="v2-mobile-top">
          <div className="brand">
            {tab !== 'home' ? (
              <button
                type="button"
                className="v2-ibtn"
                aria-label="Quay về trang chủ"
                title="Quay về trang chủ"
                onClick={() => setTab('home')}
              >
                <BackIcon />
              </button>
            ) : (
              <BrandLogo />
            )}
            <span>Figaro</span>
          </div>
          <div className="btn-group">
            {layoutToggle}
            <button
              type="button"
              className="v2-ibtn"
              aria-label="Đăng xuất"
              title="Đăng xuất"
              onClick={logout}
            >
              <LogoutIcon />
            </button>
          </div>
        </header>
        <main className="v2-mobile-main">{content}</main>
        <nav className="v2-mobile-nav" aria-label="Điều hướng điện thoại">
          {tabs.slice(0, 4).map((item) => (
            <button
              key={item.id}
              type="button"
              className={tab === item.id ? 'on' : ''}
              onClick={() => setTab(item.id)}
            >
              {item.id === 'home' ? <HomeIcon /> : null}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        {toast ? (
          <div
            className={`toast show v2-mobile-toast ${toast.isError ? 'error' : ''}`}
          >
            {toast.text}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <BrandLogo />
          <span>Figaro</span>
        </div>
        <nav className="topnav" aria-label="Điều hướng máy tính">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-tab ${tab === item.id ? 'active' : ''}`}
              onClick={() => setTab(item.id)}
            >
              {item.id === 'home' ? <HomeIcon /> : null}
              <span>{item.label}</span>
            </button>
          ))}
          {summary?.demoMode &&
          (session.user.role === 'sales' || session.user.role === 'admin') ? (
            <button
              type="button"
              className="nav-tab"
              onClick={() => setDemoChatOpen(true)}
            >
              Chat demo
            </button>
          ) : null}
        </nav>
        <div className="top-right" style={{ marginLeft: 'auto' }}>
          <span className="v2-mut">
            {session.user.email} ({roleLabel(session.user.role)})
          </span>
          {layoutToggle}
          <button
            type="button"
            className="v2-ibtn"
            aria-label="Đăng xuất"
            title="Đăng xuất"
            onClick={logout}
          >
            <LogoutIcon />
          </button>
        </div>
      </header>
      <main className="v2-shell-main">{content}</main>
      {toast ? (
        <div className={`toast show ${toast.isError ? 'error' : ''}`}>
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
