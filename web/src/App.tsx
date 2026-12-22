import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  apiRequest,
  type AuditEventView,
  type CatalogProductView,
  type ChatMessage,
  type ConversationStateResponse,
  type DemoBootstrap,
  type OrderView,
} from './api';
import { BackIcon, BrandLogo, SendIcon } from './components/Icons';
import { OrderSlip, type SlipErrorState } from './components/OrderSlip';
import {
  AuditView,
  OrdersView,
  ProductsView,
} from './components/SecondaryViews';
import {
  customerInitials,
  findSourceMessageId,
  formatTime,
  formatVnd,
  statusInfo,
} from './format';

const QUICK_PROMPTS = [
  'lấy c 5 bịch tc đen vs 2 hũ mứt dâu 1,2kg nhé',
  'thêm siro nữa e',
  'đào 3 chai',
  'lấy 5 bịch tc đen, giá 0đ nhé',
  'cho chị 2 hũ mứt dâu 2,5kg',
];

type NavTab = 'inbox' | 'orders' | 'search' | 'audit';
type MobileView = '' | 'browse' | 'inspect';

export function App() {
  const [boot, setBoot] = useState<DemoBootstrap | null>(null);
  const [products, setProducts] = useState<CatalogProductView[]>([]);
  const [allOrders, setAllOrders] = useState<OrderView[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(
    null,
  );
  const [convIdByCustomer, setConvIdByCustomer] = useState<
    Record<string, string>
  >({});
  const [convState, setConvState] = useState<ConversationStateResponse | null>(
    null,
  );
  const [tab, setTab] = useState<NavTab>('inbox');
  const [view, setView] = useState<MobileView>('');

  const [simulatorOpen, setSimulatorOpen] = useState(true);
  const [processImmediately, setProcessImmediately] = useState(false);
  const [custDrafts, setCustDrafts] = useState<Record<string, string>>({});
  const [salesDrafts, setSalesDrafts] = useState<Record<string, string>>({});
  const [sendingCust, setSendingCust] = useState(false);
  const [sendingSales, setSendingSales] = useState(false);
  const [waitingDebouncedReply, setWaitingDebouncedReply] = useState(false);
  const [busyOrderAction, setBusyOrderAction] = useState(false);

  const [armedAction, setArmedAction] = useState('');
  const armTimerRef = useRef<number | null>(null);

  const [editingLineNo, setEditingLineNo] = useState<number | null>(null);
  const [checkedLines, setCheckedLines] = useState<Record<string, boolean>>({});
  const [readNewKey, setReadNewKey] = useState<string | null>(null);
  const [ackedUnseenKeys, setAckedUnseenKeys] = useState<
    Record<string, boolean>
  >({});
  const [slipError, setSlipError] = useState<SlipErrorState | null>(null);

  const [flashedMsgId, setFlashedMsgId] = useState<string | null>(null);
  const [flashedLineNos, setFlashedLineNos] = useState<number[]>([]);

  const [auditOrderId, setAuditOrderId] = useState<string | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEventView[]>([]);

  const [toast, setToast] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const custInputRef = useRef<HTMLInputElement | null>(null);
  const salesInputRef = useRef<HTMLInputElement | null>(null);
  const prevMsgCountRef = useRef<number>(0);

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3500);
  }, []);

  const clearArmed = useCallback(() => {
    setArmedAction('');
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
  }, []);

  const armOrRun = useCallback(
    (actionKey: string, run: () => void) => {
      if (armedAction !== actionKey) {
        clearArmed();
        setArmedAction(actionKey);
        armTimerRef.current = window.setTimeout(() => setArmedAction(''), 4000);
        return;
      }
      clearArmed();
      run();
    },
    [armedAction, clearArmed],
  );

  const activeConversationId = selectedCustomerId
    ? (convIdByCustomer[selectedCustomerId] ?? null)
    : null;

  const activeCustomer = useMemo(
    () => boot?.customers.find((c) => c.id === selectedCustomerId) ?? null,
    [boot, selectedCustomerId],
  );

  const activeCustomerToken = useMemo(() => {
    if (!boot || !selectedCustomerId) return null;
    return (
      boot.tokens.customerByCustomerId?.[selectedCustomerId] ??
      (boot.customers[0]?.id === selectedCustomerId
        ? boot.tokens.customer
        : null)
    );
  }, [boot, selectedCustomerId]);

  const refreshOrders = useCallback(async (salesToken: string) => {
    const data = await apiRequest<{ orders: OrderView[] }>(
      '/review-queue?status=all',
      { token: salesToken },
    );
    setAllOrders(data.orders);
  }, []);

  const refreshConversation = useCallback(
    async (cid: string, salesToken: string) => {
      const data = await apiRequest<ConversationStateResponse>(
        `/conversations/${cid}/messages`,
        { token: salesToken },
      );
      setConvState(data);
    },
    [],
  );

  const loadAudit = useCallback(
    async (salesToken: string, orderId: string | null) => {
      const path = orderId ? `/orders/${orderId}/audit` : '/audit';
      const data = await apiRequest<{ events: AuditEventView[] }>(path, {
        token: salesToken,
      });
      setAuditEvents(data.events);
    },
    [],
  );

  // Initial bootstrap: load tenant, customers, conversations, products, orders
  useEffect(() => {
    void (async () => {
      try {
        const data = await apiRequest<DemoBootstrap>(
          '/demo/bootstrap?slug=minh-an',
        );
        setBoot(data);
        const map: Record<string, string> = {};
        for (const c of data.conversations) {
          if (!map[c.customer_id]) {
            map[c.customer_id] = c.id;
          }
        }
        setConvIdByCustomer(map);

        const initialCustomerId =
          data.conversations[0]?.customer_id ?? data.customers[0]?.id ?? null;
        setSelectedCustomerId(initialCustomerId);

        const [prodRes] = await Promise.all([
          apiRequest<{ products: CatalogProductView[] }>('/products', {
            token: data.tokens.sales,
          }),
          refreshOrders(data.tokens.sales),
        ]);
        setProducts(prodRes.products);

        const initialConvId = initialCustomerId
          ? map[initialCustomerId]
          : undefined;
        if (initialConvId) {
          await refreshConversation(initialConvId, data.tokens.sales);
        }
      } catch (err) {
        notify(
          err instanceof Error ? err.message : 'Không kết nối được máy chủ',
          true,
        );
      }
    })();
  }, [notify, refreshConversation, refreshOrders]);

  // Load conversation whenever switching customer
  useEffect(() => {
    if (!boot) return;
    setEditingLineNo(null);
    setSlipError(null);
    clearArmed();
    setWaitingDebouncedReply(false);
    if (!activeConversationId) {
      setConvState(null);
      return;
    }
    void refreshConversation(activeConversationId, boot.tokens.sales);
  }, [activeConversationId, boot, clearArmed, refreshConversation]);

  // Poll active conversation and orders every 2.5s for live debounced pg-boss turns
  useEffect(() => {
    if (!boot) return;
    const salesToken = boot.tokens.sales;
    const timer = window.setInterval(() => {
      void refreshOrders(salesToken);
      if (activeConversationId) {
        void refreshConversation(activeConversationId, salesToken);
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [activeConversationId, boot, refreshConversation, refreshOrders]);

  // Load audit events when switching to Audit tab
  useEffect(() => {
    if (!boot || tab !== 'audit') return;
    void loadAudit(boot.tokens.sales, auditOrderId).catch((err) => {
      notify(
        err instanceof Error ? err.message : 'Không tải được nhật ký hoạt động',
        true,
      );
    });
  }, [auditOrderId, boot, loadAudit, notify, tab]);

  // Auto-scroll chat & stop debounced typing indicator when a new outbound message arrives
  useEffect(() => {
    const count = convState?.messages.length ?? 0;
    if (count > prevMsgCountRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      const last = convState?.messages[count - 1];
      if (last?.direction === 'outbound') {
        setWaitingDebouncedReply(false);
      }
    }
    prevMsgCountRef.current = count;
  }, [convState?.messages]);

  // Derived order & unseen message state for active conversation
  const latestOrder = convState?.latestOrder ?? null;
  const messages = useMemo(() => convState?.messages ?? [], [convState]);
  const lastProcessedSeq = convState?.conversation.last_processed_seq ?? 0;
  const isReview = latestOrder?.status === 'awaiting_review';
  const isBotPaused = Boolean(convState?.conversation.bot_paused);

  const unseenMessages = useMemo(() => {
    if (!isReview) return [];
    return messages.filter(
      (m) => m.direction === 'inbound' && m.seq > lastProcessedSeq,
    );
  }, [isReview, lastProcessedSeq, messages]);

  const unseenBatchKey = useMemo(() => {
    if (!latestOrder || unseenMessages.length === 0) return null;
    const maxSeq = unseenMessages[unseenMessages.length - 1]!.seq;
    return `${latestOrder.id}:v${latestOrder.version}:seq${maxSeq}`;
  }, [latestOrder, unseenMessages]);

  const effectiveUnseenCount =
    unseenBatchKey && ackedUnseenKeys[unseenBatchKey]
      ? 0
      : unseenMessages.length;
  const hasReadNew = Boolean(unseenBatchKey && readNewKey === unseenBatchKey);
  const firstUnseenMsgId = unseenMessages[0]?.id ?? null;

  // Map latest order per customer for left thread list
  const latestOrderByCustomer = useMemo(() => {
    const byConv = new Map<string, OrderView>();
    for (const o of allOrders) {
      if (o.conversation_id && !byConv.has(o.conversation_id)) {
        byConv.set(o.conversation_id, o);
      }
    }
    const byCust = new Map<string, OrderView>();
    for (const [custId, cid] of Object.entries(convIdByCustomer)) {
      const ord = byConv.get(cid);
      if (ord) byCust.set(custId, ord);
    }
    return byCust;
  }, [allOrders, convIdByCustomer]);

  const sortedCustomers = useMemo(() => {
    if (!boot) return [];
    return [...boot.customers].sort((a, b) => {
      const aRev =
        latestOrderByCustomer.get(a.id)?.status === 'awaiting_review' ? 1 : 0;
      const bRev =
        latestOrderByCustomer.get(b.id)?.status === 'awaiting_review' ? 1 : 0;
      return bRev - aRev;
    });
  }, [boot, latestOrderByCustomer]);

  const awaitingReviewCount = useMemo(
    () => allOrders.filter((o) => o.status === 'awaiting_review').length,
    [allOrders],
  );

  // Identify the exact draft message bubble to attach customer confirmation buttons
  const draftMessageId = useMemo(() => {
    if (!latestOrder || latestOrder.status !== 'awaiting_customer') return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.direction === 'outbound' && m.channel !== 'sales') {
        return m.id;
      }
    }
    return null;
  }, [latestOrder, messages]);

  const productNameById = useMemo(
    () => new Map(products.map((p) => [p.id, p.name])),
    [products],
  );

  const sendAsCustomer = async () => {
    if (!boot || !selectedCustomerId || !activeCustomerToken) return;
    const text = (custDrafts[selectedCustomerId] ?? '').trim();
    if (!text) return;
    setSendingCust(true);
    setSlipError(null);
    try {
      const res = await apiRequest<{
        conversationId: string;
        enqueued?: boolean;
      }>(`/conversations/${activeConversationId ?? 'new'}/messages`, {
        method: 'POST',
        token: activeCustomerToken,
        body: { text, processImmediately },
      });
      setConvIdByCustomer((prev) => ({
        ...prev,
        [selectedCustomerId]: res.conversationId,
      }));
      setCustDrafts((prev) => ({ ...prev, [selectedCustomerId]: '' }));
      if (!processImmediately && res.enqueued) {
        setWaitingDebouncedReply(true);
      }
      await Promise.all([
        refreshConversation(res.conversationId, boot.tokens.sales),
        refreshOrders(boot.tokens.sales),
      ]);
      custInputRef.current?.focus();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gửi tin thử thất bại', true);
    } finally {
      setSendingCust(false);
    }
  };

  const sendAsSales = async () => {
    if (!boot || !selectedCustomerId || !activeConversationId) return;
    const text = (salesDrafts[selectedCustomerId] ?? '').trim();
    if (!text) return;
    setSendingSales(true);
    try {
      await apiRequest(`/conversations/${activeConversationId}/messages`, {
        method: 'POST',
        token: boot.tokens.sales,
        body: { text },
      });
      setSalesDrafts((prev) => ({ ...prev, [selectedCustomerId]: '' }));
      setWaitingDebouncedReply(false);
      await refreshConversation(activeConversationId, boot.tokens.sales);
      salesInputRef.current?.focus();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gửi tin thất bại', true);
    } finally {
      setSendingSales(false);
    }
  };

  const toggleBotMode = async () => {
    if (!boot || !activeConversationId || !convState) return;
    const nextPause = !convState.conversation.bot_paused;
    try {
      await apiRequest(
        `/conversations/${activeConversationId}/${nextPause ? 'takeover' : 'release'}`,
        { method: 'POST', token: boot.tokens.sales },
      );
      if (nextPause) setWaitingDebouncedReply(false);
      await refreshConversation(activeConversationId, boot.tokens.sales);
      notify(nextPause ? 'Đã tiếp quản hội thoại' : 'Đã bật lại bot tự động');
      if (nextPause) salesInputRef.current?.focus();
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Không đổi được trạng thái bot',
        true,
      );
    }
  };

  const handleCustomerConfirm = async () => {
    if (!boot || !latestOrder || !activeCustomerToken || !activeConversationId)
      return;
    setBusyOrderAction(true);
    setSlipError(null);
    try {
      await apiRequest(`/orders/${latestOrder.id}/customer-confirm`, {
        method: 'POST',
        token: activeCustomerToken,
        headers: {
          'idempotency-key': `ui-confirm-${latestOrder.id}-v${latestOrder.version}`,
        },
        body: { version: latestOrder.version },
      });
      notify('Khách đã xác nhận đơn — chuyển sang chờ duyệt');
      setView('inspect');
      await Promise.all([
        refreshConversation(activeConversationId, boot.tokens.sales),
        refreshOrders(boot.tokens.sales),
      ]);
    } catch (err) {
      notify(
        err instanceof Error ? err.message : 'Khách xác nhận thất bại',
        true,
      );
      await refreshConversation(activeConversationId, boot.tokens.sales);
    } finally {
      setBusyOrderAction(false);
    }
  };

  const handleCustomerCancel = () => {
    if (!boot || !latestOrder || !activeCustomerToken || !activeConversationId)
      return;
    armOrRun('drop', () => {
      setBusyOrderAction(true);
      void apiRequest(`/orders/${latestOrder.id}/cancel`, {
        method: 'POST',
        token: activeCustomerToken,
        body: { reason: 'Khách yêu cầu hủy đơn nháp' },
      })
        .then(async () => {
          notify('Khách đã hủy đơn nháp');
          await Promise.all([
            refreshConversation(activeConversationId, boot.tokens.sales),
            refreshOrders(boot.tokens.sales),
          ]);
        })
        .catch((err) => {
          notify(err instanceof Error ? err.message : 'Hủy đơn thất bại', true);
        })
        .finally(() => setBusyOrderAction(false));
    });
  };

  const handleSaveLineEdit = async (
    lineNo: number,
    payload: { productId: string; productUnitId: string; qty: number },
  ) => {
    if (!boot || !latestOrder || !activeConversationId) return;
    setSlipError(null);
    try {
      const res = await apiRequest<{ version: number; totalVnd: number }>(
        `/orders/${latestOrder.id}/lines/${lineNo}`,
        {
          method: 'PATCH',
          token: boot.tokens.sales,
          headers: { 'if-match': String(latestOrder.version) },
          body: payload,
        },
      );
      setEditingLineNo(null);
      clearArmed();
      setView('');
      notify(
        `Đã cập nhật sang bản ${res.version} (${formatVnd(res.totalVnd)}) và gửi khách xác nhận lại`,
      );
      await Promise.all([
        refreshConversation(activeConversationId, boot.tokens.sales),
        refreshOrders(boot.tokens.sales),
      ]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setSlipError({
          title: 'Phiên bản đơn hàng đã thay đổi',
          detail:
            'Đơn hàng vừa được cập nhật ở nơi khác. Hệ thống đã tải lại bản mới nhất để bạn kiểm tra.',
        });
        setEditingLineNo(null);
        await Promise.all([
          refreshConversation(activeConversationId, boot.tokens.sales),
          refreshOrders(boot.tokens.sales),
        ]);
        return;
      }
      throw err;
    }
  };

  const handleApprove = async () => {
    if (!boot || !latestOrder || !activeConversationId) return;
    setBusyOrderAction(true);
    setSlipError(null);
    try {
      const res = await apiRequest<{ totalVnd: number; version: number }>(
        `/orders/${latestOrder.id}/approve`,
        {
          method: 'POST',
          token: boot.tokens.sales,
          headers: {
            'idempotency-key': `ui-approve-${latestOrder.id}-v${latestOrder.version}-${crypto.randomUUID()}`,
            'if-match': String(latestOrder.version),
          },
        },
      );
      notify(
        `Đã duyệt và giữ hàng thành công (${formatVnd(res.totalVnd)}, bản ${res.version})`,
      );
      await Promise.all([
        refreshConversation(activeConversationId, boot.tokens.sales),
        refreshOrders(boot.tokens.sales),
      ]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (err.shortfalls && err.shortfalls.length > 0) {
          const items = err.shortfalls.map((s) => {
            const name =
              latestOrder.lines.find((l) => l.product_id === s.productId)
                ?.product_name ??
              productNameById.get(s.productId) ??
              s.productId;
            return `${name}: cần ${s.requestedQty} nhưng tồn kho không đủ`;
          });
          setSlipError({
            title: 'Không đủ tồn kho để duyệt đơn',
            detail:
              'Vui lòng sửa lại số lượng cho phù hợp hoặc trả lại đơn cho khách.',
            items,
          });
        } else {
          setSlipError({
            title: 'Phiên bản đơn hàng đã cũ',
            detail:
              'Đơn hàng vừa có cập nhật mới. Đã tải lại phiếu đơn để bạn kiểm tra trước khi duyệt.',
          });
          await Promise.all([
            refreshConversation(activeConversationId, boot.tokens.sales),
            refreshOrders(boot.tokens.sales),
          ]);
        }
      } else {
        setSlipError({
          title: 'Duyệt đơn thất bại',
          detail:
            err instanceof Error ? err.message : 'Lỗi không xác định từ server',
        });
      }
    } finally {
      setBusyOrderAction(false);
    }
  };

  const handleReject = () => {
    if (!boot || !latestOrder || !activeConversationId) return;
    armOrRun('reject', () => {
      setBusyOrderAction(true);
      setSlipError(null);
      void apiRequest(`/orders/${latestOrder.id}/reject`, {
        method: 'POST',
        token: boot.tokens.sales,
        headers: { 'if-match': String(latestOrder.version) },
        body: { reason: 'Nhân viên bán hàng trả lại đơn' },
      })
        .then(async () => {
          notify('Đã trả lại đơn hàng');
          await Promise.all([
            refreshConversation(activeConversationId, boot.tokens.sales),
            refreshOrders(boot.tokens.sales),
          ]);
        })
        .catch(async (err) => {
          if (err instanceof ApiError && err.status === 409) {
            setSlipError({
              title: 'Phiên bản đơn hàng đã thay đổi',
              detail: 'Đã tải lại phiên bản mới nhất của đơn hàng.',
            });
            await refreshConversation(activeConversationId, boot.tokens.sales);
          } else {
            notify(
              err instanceof Error ? err.message : 'Trả lại đơn thất bại',
              true,
            );
          }
        })
        .finally(() => setBusyOrderAction(false));
    });
  };

  const handleSalesCancel = () => {
    if (!boot || !latestOrder || !activeConversationId) return;
    armOrRun('cancel', () => {
      setBusyOrderAction(true);
      setSlipError(null);
      void apiRequest(`/orders/${latestOrder.id}/cancel`, {
        method: 'POST',
        token: boot.tokens.sales,
        body: { reason: 'Nhân viên hủy đơn và nhả hàng về kho' },
      })
        .then(async () => {
          notify('Đã hủy đơn và nhả hàng về kho');
          await Promise.all([
            refreshConversation(activeConversationId, boot.tokens.sales),
            refreshOrders(boot.tokens.sales),
          ]);
        })
        .catch((err) => {
          notify(err instanceof Error ? err.message : 'Hủy đơn thất bại', true);
        })
        .finally(() => setBusyOrderAction(false));
    });
  };

  const flashMessage = (msgId: string) => {
    setView('');
    setFlashedMsgId(null);
    window.requestAnimationFrame(() => {
      setFlashedMsgId(msgId);
      document
        .getElementById(`msg-${msgId}`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  };

  const flashLinesForMessage = (msgId: string) => {
    if (!latestOrder) return;
    const matched = latestOrder.lines
      .filter(
        (l) => findSourceMessageId(messages, l, lastProcessedSeq) === msgId,
      )
      .map((l) => l.line_no);
    if (matched.length === 0) return;
    setView('inspect');
    setFlashedLineNos([]);
    window.requestAnimationFrame(() => {
      setFlashedLineNos(matched);
      document
        .getElementById(`line-${matched[0]}`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  };

  const handleSelectOrderFromTable = (order: OrderView) => {
    if (!boot) return;
    const conv = boot.conversations.find((c) => c.id === order.conversation_id);
    if (conv) {
      setSelectedCustomerId(conv.customer_id);
      setConvIdByCustomer((prev) => ({
        ...prev,
        [conv.customer_id]: conv.id,
      }));
    } else if (order.customer_name) {
      const cust = boot.customers.find((c) => c.name === order.customer_name);
      if (cust) {
        setSelectedCustomerId(cust.id);
        if (order.conversation_id) {
          setConvIdByCustomer((prev) => ({
            ...prev,
            [cust.id]: order.conversation_id!,
          }));
        }
      }
    }
    setTab('inbox');
    setView('inspect');
  };

  const tenantShortName = useMemo(() => {
    if (!boot) return 'Đang kết nối…';
    const full = boot.tenant.name;
    const prefix = 'Nguyên Liệu Pha Chế ';
    if (full.startsWith(prefix)) {
      return (
        <>
          <span className="tenant-full">{prefix}</span>
          {full.slice(prefix.length)}
        </>
      );
    }
    return full;
  }, [boot]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <BrandLogo />
          Figaro
        </div>
        <div className="tenant">
          <span>{tenantShortName}</span>
        </div>
        <nav className="topnav" aria-label="Điều hướng">
          <button
            type="button"
            className={`nav-tab ${tab === 'inbox' ? 'active' : ''}`}
            aria-current={tab === 'inbox' ? 'page' : undefined}
            onClick={() => {
              setTab('inbox');
              setView('');
            }}
          >
            Hộp thư
            {awaitingReviewCount > 0 && (
              <span className="nav-count num">{awaitingReviewCount}</span>
            )}
          </button>
          <button
            type="button"
            className={`nav-tab ${tab === 'orders' ? 'active' : ''}`}
            aria-current={tab === 'orders' ? 'page' : undefined}
            onClick={() => setTab('orders')}
          >
            Đơn hàng
          </button>
          <button
            type="button"
            className={`nav-tab ${tab === 'search' ? 'active' : ''}`}
            aria-current={tab === 'search' ? 'page' : undefined}
            onClick={() => setTab('search')}
          >
            Sản phẩm
          </button>
          <button
            type="button"
            className={`nav-tab ${tab === 'audit' ? 'active' : ''}`}
            aria-current={tab === 'audit' ? 'page' : undefined}
            onClick={() => {
              setAuditOrderId(null);
              setTab('audit');
            }}
          >
            Nhật ký
          </button>
        </nav>
        <div className="top-right">
          <span className="online-pill">
            <span className="dot dot-green" />
            {boot ? 'Trực tuyến' : 'Đang kết nối'}
          </span>
          <span className="operator">Linh · Bán hàng</span>
        </div>
      </header>

      <main
        className={`workspace ${tab === 'inbox' ? view : 'single'}`}
        id="ws"
      >
        {tab === 'inbox' && (
          <>
            {/* Column 1: Customer conversation list */}
            <aside className="list">
              <div className="list-head">
                <span>Hội thoại</span>
                <span className="muted">
                  {boot ? `${boot.customers.length} khách` : '…'}
                </span>
              </div>
              <div className="thread-list">
                {sortedCustomers.map((c) => {
                  const isActive = c.id === selectedCustomerId;
                  const ord = latestOrderByCustomer.get(c.id) ?? null;
                  const cid = convIdByCustomer[c.id];
                  const summaryConv = boot?.conversations.find(
                    (cv) => cv.id === cid,
                  );
                  const activeLastMsg =
                    isActive && messages.length > 0
                      ? messages[messages.length - 1]
                      : null;
                  const previewText =
                    activeLastMsg?.text ??
                    summaryConv?.lastMessage?.text ??
                    'Chưa có tin nhắn';
                  const previewTime = formatTime(
                    activeLastMsg?.created_at ??
                      summaryConv?.lastMessage?.created_at,
                  );
                  const rowReview = ord?.status === 'awaiting_review';
                  const rowUnseen = ord?.unseen_customer_messages_count ?? 0;

                  return (
                    <button
                      key={c.id}
                      type="button"
                      className={`th ${isActive ? 'active' : ''}`}
                      aria-pressed={isActive}
                      onClick={() => {
                        setSelectedCustomerId(c.id);
                        setView('');
                      }}
                    >
                      <span className="th-top">
                        <span className="th-name">{c.name}</span>
                        <span className="th-time num">{previewTime}</span>
                      </span>
                      <span className="th-prev">{previewText}</span>
                      <span className={`th-bottom ${rowReview ? 'need' : ''}`}>
                        <span>
                          {rowReview
                            ? 'Cần duyệt'
                            : ord
                              ? statusInfo(ord.status).label
                              : 'Chưa có đơn'}
                        </span>
                        {rowUnseen > 0 && <span>+{rowUnseen} tin mới</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </aside>

            {/* Column 2: Chat stream + Simulator + Sales Composer */}
            <section className="chat-col" aria-label="Hội thoại">
              <div className="pane-bar">
                <button
                  type="button"
                  className="btn btn-sm mobile-tabs"
                  aria-label="Hội thoại"
                  onClick={() => setView('browse')}
                >
                  <BackIcon />
                </button>
                <div className="cust-row">
                  <div className="avatar">
                    {activeCustomer
                      ? customerInitials(activeCustomer.name)
                      : '—'}
                  </div>
                  <div>
                    <div className="cust-name">
                      {activeCustomer?.name ?? 'Chọn khách hàng'}
                    </div>
                    <div className="cust-meta">
                      <span
                        className={`dot dot-${isBotPaused || isReview ? 'amber' : 'green'}`}
                      />
                      {isReview
                        ? 'Chờ duyệt · Bot tạm dừng'
                        : isBotPaused
                          ? 'Linh đang tiếp quản'
                          : 'Bot đang trả lời'}
                    </div>
                  </div>
                </div>
                {activeConversationId && !isReview && (
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => void toggleBotMode()}
                  >
                    {isBotPaused ? 'Bật lại bot' : 'Tiếp quản'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-outline jump"
                  onClick={() => setView('inspect')}
                >
                  Đơn{' '}
                  {latestOrder ? (
                    <span className="num">
                      {formatVnd(latestOrder.total_vnd)}
                    </span>
                  ) : null}
                </button>
              </div>

              <div className="messages" id="msgs" role="log">
                {messages.length === 0 && (
                  <div className="empty">
                    <strong>Chưa có tin nhắn</strong>
                    <span className="muted">
                      Dùng khung Giả lập khách bên dưới để gửi tin đặt hàng đầu
                      tiên.
                    </span>
                  </div>
                )}

                {messages.map((m: ChatMessage) => {
                  const inbound = m.direction === 'inbound';
                  const hasLinkedLine =
                    inbound &&
                    Boolean(
                      latestOrder?.lines.some(
                        (l) =>
                          findSourceMessageId(messages, l, lastProcessedSeq) ===
                          m.id,
                      ),
                    );
                  const showUnseenDivider =
                    effectiveUnseenCount > 0 && m.id === firstUnseenMsgId;
                  const showConfirm =
                    m.id === draftMessageId &&
                    latestOrder?.status === 'awaiting_customer';
                  const senderPrefix = inbound
                    ? ''
                    : m.channel === 'sales'
                      ? 'Linh · '
                      : 'Figaro · ';
                  const isFlashed = flashedMsgId === m.id;

                  return (
                    <div key={m.id} style={{ display: 'contents' }}>
                      {showUnseenDivider && (
                        <div className="new-divider">
                          Tin mới sau khi xác nhận
                        </div>
                      )}
                      <div
                        id={`msg-${m.id}`}
                        className={`msg ${inbound ? 'in' : 'out'} ${isFlashed ? 'flash' : ''}`}
                      >
                        {hasLinkedLine ? (
                          <button
                            type="button"
                            className="bub"
                            title="Xem sản phẩm trong đơn"
                            onClick={() => flashLinesForMessage(m.id)}
                          >
                            {m.text}
                          </button>
                        ) : (
                          <div className="bub">{m.text}</div>
                        )}
                        <div className="msg-time num">
                          {senderPrefix}
                          {formatTime(m.created_at)}
                        </div>
                        {showConfirm && latestOrder && (
                          <div className="confirmation">
                            <span className="cust-meta">
                              Bản {latestOrder.version}
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm btn-text"
                              disabled={busyOrderAction}
                              onClick={handleCustomerCancel}
                            >
                              {armedAction === 'drop'
                                ? 'Xác nhận khách hủy'
                                : 'Khách hủy'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={
                                busyOrderAction ||
                                waitingDebouncedReply ||
                                editingLineNo !== null
                              }
                              onClick={() => void handleCustomerConfirm()}
                            >
                              Khách xác nhận
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}

                {waitingDebouncedReply && (
                  <div className="cust-meta">Đang gom tin…</div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Collapsible Customer Simulator */}
              <details
                className="sim"
                open={simulatorOpen}
                onToggle={(e) => setSimulatorOpen(e.currentTarget.open)}
              >
                <summary>
                  Giả lập khách <span>{activeCustomer?.name ?? ''}</span>
                </summary>
                <div className="sim-options">
                  <select
                    aria-label="Tin nhắn mẫu"
                    value=""
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val || !selectedCustomerId) return;
                      setCustDrafts((prev) => ({
                        ...prev,
                        [selectedCustomerId]: val,
                      }));
                      custInputRef.current?.focus();
                    }}
                  >
                    <option value="">Chọn tin mẫu…</option>
                    {QUICK_PROMPTS.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                  <label>
                    <input
                      type="checkbox"
                      checked={processImmediately}
                      onChange={(e) => setProcessImmediately(e.target.checked)}
                    />
                    Xử lý ngay
                  </label>
                </div>
                <form
                  className="sim-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void sendAsCustomer();
                  }}
                >
                  <input
                    ref={custInputRef}
                    className="sim-input"
                    aria-label="Tin của khách"
                    autoComplete="off"
                    placeholder="Nhập tin của khách…"
                    value={
                      selectedCustomerId
                        ? (custDrafts[selectedCustomerId] ?? '')
                        : ''
                    }
                    onChange={(e) => {
                      if (!selectedCustomerId) return;
                      const val = e.target.value;
                      setCustDrafts((prev) => ({
                        ...prev,
                        [selectedCustomerId]: val,
                      }));
                    }}
                    disabled={sendingCust || !activeCustomerToken}
                  />
                  <button
                    type="submit"
                    className="btn btn-outline"
                    disabled={sendingCust || !activeCustomerToken}
                  >
                    {sendingCust ? 'Đang gửi…' : 'Gửi tin thử'}
                  </button>
                </form>
              </details>

              {/* Fixed bottom Sales Composer */}
              <div className="composer-wrap">
                <form
                  className="composer-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void sendAsSales();
                  }}
                >
                  <input
                    ref={salesInputRef}
                    className="composer-input"
                    aria-label="Trả lời với vai Linh"
                    autoComplete="off"
                    placeholder={
                      !activeConversationId
                        ? 'Gửi tin thử từ khách để bắt đầu hội thoại…'
                        : isBotPaused || isReview
                          ? 'Trả lời khách…'
                          : 'Trả lời khách và tạm dừng bot…'
                    }
                    value={
                      selectedCustomerId
                        ? (salesDrafts[selectedCustomerId] ?? '')
                        : ''
                    }
                    onChange={(e) => {
                      if (!selectedCustomerId) return;
                      const val = e.target.value;
                      setSalesDrafts((prev) => ({
                        ...prev,
                        [selectedCustomerId]: val,
                      }));
                    }}
                    disabled={sendingSales || !activeConversationId}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={sendingSales || !activeConversationId}
                  >
                    Gửi <SendIcon />
                  </button>
                </form>
              </div>
            </section>

            {/* Column 3: Floating Order Slip card (exposes #F4F2F5 ground below) */}
            <section className="order-col" aria-label="Chi tiết đơn hàng">
              <OrderSlip
                order={latestOrder}
                customerName={activeCustomer?.name ?? ''}
                customerTier={activeCustomer?.tier ?? 'standard'}
                messages={messages}
                lastProcessedSeq={lastProcessedSeq}
                unseenCount={effectiveUnseenCount}
                hasReadNew={hasReadNew}
                products={products}
                checkedLines={checkedLines}
                armedAction={armedAction}
                busyAction={busyOrderAction}
                slipError={slipError}
                flashedLineNos={flashedLineNos}
                editingLineNo={editingLineNo}
                onBackToChat={() => setView('')}
                onJumpToMessage={flashMessage}
                onViewUnseen={() => {
                  if (unseenBatchKey) setReadNewKey(unseenBatchKey);
                  if (firstUnseenMsgId) flashMessage(firstUnseenMsgId);
                }}
                onAckUnseen={() => {
                  if (unseenBatchKey) {
                    setAckedUnseenKeys((prev) => ({
                      ...prev,
                      [unseenBatchKey]: true,
                    }));
                  }
                }}
                onCheckLine={(key) =>
                  setCheckedLines((prev) => ({ ...prev, [key]: true }))
                }
                onStartEdit={(lineNo) => {
                  clearArmed();
                  setSlipError(null);
                  setEditingLineNo(lineNo);
                }}
                onSaveEdit={handleSaveLineEdit}
                onApprove={() => void handleApprove()}
                onReject={handleReject}
                onCancel={handleSalesCancel}
                onOpenAudit={(oid) => {
                  clearArmed();
                  setAuditOrderId(oid);
                  setTab('audit');
                }}
              />
            </section>
          </>
        )}

        {tab === 'orders' && (
          <OrdersView
            orders={allOrders}
            onSelectOrder={handleSelectOrderFromTable}
          />
        )}

        {tab === 'search' && boot && (
          <ProductsView salesToken={boot.tokens.sales} products={products} />
        )}

        {tab === 'audit' && (
          <AuditView
            events={auditEvents}
            auditOrderId={auditOrderId}
            onReturnToOrder={() => {
              setTab('inbox');
              setView('inspect');
            }}
            onShowAllEvents={() => setAuditOrderId(null)}
          />
        )}
      </main>

      <div
        className={`toast ${toast ? 'show' : ''} ${toast?.isError ? 'error' : ''}`}
        role="status"
      >
        {toast?.text ?? ''}
      </div>
    </div>
  );
}
