import type {
  AuditEventView,
  CatalogUnitView,
  ChatMessage,
  OrderLineView,
} from './api';

export function formatVnd(n: number): string {
  return `${n.toLocaleString('vi-VN')} đ`;
}

export function formatTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function normalizeVi(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

export function tierLabel(tier: string | undefined): string {
  if (!tier) return 'Chuẩn';
  const k = tier.toLowerCase();
  if (k === 'vip') return 'VIP';
  if (k === 'wholesale') return 'Đại lý';
  if (k === 'retail') return 'Bán lẻ';
  if (k === 'standard') return 'Chuẩn';
  return tier;
}

const COUNT_STATUS: Record<string, string> = {
  matched: 'Khớp',
  pending: 'Chờ duyệt',
  posted: 'Đã duyệt',
  voided: 'Đã hủy',
};

const MOVEMENT_TYPE: Record<string, string> = {
  opening: 'Tồn đầu kỳ',
  receipt: 'Nhập kho',
  ship: 'Xuất kho',
  return: 'Hàng trả về',
  adjust: 'Điều chỉnh',
};

const LEDGER_TYPE: Record<string, string> = {
  opening: 'Dư đầu kỳ',
  delivery: 'Giao hàng',
  payment: 'Thu tiền',
  return: 'Hàng trả về',
  adjust: 'Điều chỉnh',
};

const ROLE: Record<string, string> = {
  sales: 'Sale',
  warehouse: 'Kho',
  accountant: 'Kế toán',
  admin: 'Admin',
};

export const countStatusLabel = (s: string) => COUNT_STATUS[s] ?? s;
export const movementLabel = (t: string) => MOVEMENT_TYPE[t] ?? t;
export const ledgerTypeLabel = (t: string) => LEDGER_TYPE[t] ?? t;
export function movementNote(reason: string | null | undefined): string {
  if (reason?.startsWith('stock_count:')) return 'Phiếu kiểm kê';
  return reason ?? '—';
}

export const roleLabel = (r: string) => ROLE[r] ?? r;

export function customerInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'KH';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  const lastTwo = words.slice(-2);
  return `${lastTwo[0]![0] ?? ''}${lastTwo[1]![0] ?? ''}`.toUpperCase();
}

export function statusInfo(status: string): { label: string; dot: string } {
  switch (status) {
    case 'draft':
      return { label: 'Đơn nháp', dot: 'blue' };
    case 'asking':
      return { label: 'Đang làm rõ', dot: 'amber' };
    case 'awaiting_customer':
      return { label: 'Chờ khách xác nhận', dot: 'blue' };
    case 'awaiting_review':
      return { label: 'Chờ duyệt', dot: 'amber' };
    case 'confirmed':
      return { label: 'Đã giữ hàng', dot: 'green' };
    case 'rejected':
      return { label: 'Đã trả lại', dot: 'red' };
    case 'cancelled':
      return { label: 'Đã hủy', dot: 'red' };
    case 'shipping':
      return { label: 'Đang giao', dot: 'blue' };
    case 'delivered':
      return { label: 'Đã giao', dot: 'green' };
    case 'returned':
      return { label: 'Đã trả về', dot: 'red' };
    default:
      return { label: status, dot: 'blue' };
  }
}

export function unitPriceForTier(
  unit: CatalogUnitView,
  tier: string | undefined,
): number | null {
  const map = unit.pricesByTier ?? {};
  if (tier && map[tier] !== undefined) {
    return map[tier]!;
  }
  if (map['standard'] !== undefined) {
    return map['standard']!;
  }
  const first = Object.values(map)[0];
  return first ?? null;
}

export function shortOrderId(id: string): string {
  return id.slice(0, 8);
}

export function findSourceMessageId(
  messages: ChatMessage[],
  line: OrderLineView,
  maxSeq?: number,
): string | null {
  const inbound = messages.filter(
    (m) =>
      m.direction === 'inbound' &&
      (maxSeq === undefined || maxSeq === 0 || m.seq <= maxSeq),
  );
  if (inbound.length === 0) return null;

  const rawNorm = normalizeVi(line.raw_text.trim());
  if (rawNorm) {
    // Search newest-first so multi-turn updates point to the matching turn
    for (let i = inbound.length - 1; i >= 0; i--) {
      const m = inbound[i]!;
      if (normalizeVi(m.text).includes(rawNorm)) return m.id;
    }
    const tokens = rawNorm.split(/\s+/).filter((t) => t.length > 1);
    let bestId: string | null = null;
    let bestHits = 0;
    for (let i = inbound.length - 1; i >= 0; i--) {
      const m = inbound[i]!;
      const txt = normalizeVi(m.text);
      const hits = tokens.filter((t) => txt.includes(t)).length;
      if (hits > bestHits) {
        bestHits = hits;
        bestId = m.id;
      }
    }
    if (bestId && bestHits > 0) return bestId;
  }
  return inbound[inbound.length - 1]?.id ?? null;
}

export function auditEventLabel(ev: AuditEventView): string {
  const p = ev.payload;
  const ver = typeof p['version'] === 'number' ? ` (bản ${p['version']})` : '';
  const newVer =
    typeof p['newVersion'] === 'number' ? ` (bản ${p['newVersion']})` : '';
  switch (ev.type) {
    case 'order.draft_proposed':
      return `Đề xuất đơn nháp${ver}`;
    case 'order.customer_confirmed':
      return `Khách đã xác nhận đơn${ver}`;
    case 'order.line_edited':
      return `Nhân viên cập nhật dòng hàng${newVer}`;
    case 'order.approved':
      return `Duyệt và giữ hàng thành công${ver}`;
    case 'order.rejected':
      return `Trả lại đơn hàng${ver}`;
    case 'order.cancelled':
      return `Hủy đơn hàng${ver}`;
    case 'conversation.sales_replied':
      return 'Nhân viên trả lời khách và tạm dừng bot';
    case 'conversation.bot_paused':
      return 'Nhân viên tiếp quản hội thoại';
    case 'conversation.bot_resumed':
      return 'Bật lại bot tự động';
    case 'conversation.handoff_sales':
      return 'Bot chuyển hội thoại cho nhân viên';
    default:
      return ev.type;
  }
}

export function actorLabel(actor: string): string {
  if (actor === 'agent') return 'Figaro';
  if (actor === 'customer') return 'Khách hàng';
  if (actor.startsWith('sales:')) return `Nhân viên ${actor.slice(6)}`;
  if (actor.startsWith('admin:')) return `Quản trị ${actor.slice(6)}`;
  return actor;
}
