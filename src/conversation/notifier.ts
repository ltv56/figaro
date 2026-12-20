import type { TenantDb } from '../db/tenant-db.js';

export type CustomerNotificationEvent =
  'order.approved' | 'order.rejected' | 'order.cancelled';

export interface NotifyCustomerPayload {
  tenantId: string;
  orderId: string;
  conversationId: string;
  event: CustomerNotificationEvent;
  totalVnd?: number;
  reason?: string;
}

function formatNotificationText(payload: NotifyCustomerPayload): string {
  switch (payload.event) {
    case 'order.approved': {
      const total =
        payload.totalVnd !== undefined
          ? ` (${payload.totalVnd.toLocaleString('vi-VN')} đ)`
          : '';
      return `Đơn hàng của anh/chị${total} đã được sale duyệt và giữ hàng thành công ạ.`;
    }
    case 'order.rejected': {
      const suffix = payload.reason ? ` Lý do: ${payload.reason}.` : '';
      return `Đơn hàng của anh/chị chưa thể duyệt được.${suffix} Nhân viên sale sẽ hỗ trợ thêm ạ.`;
    }
    case 'order.cancelled': {
      const suffix = payload.reason ? ` (${payload.reason})` : '';
      return `Đơn hàng của anh/chị đã được hủy${suffix}.`;
    }
  }
}

export async function processNotifyCustomerJob(
  tenantDb: TenantDb,
  payload: NotifyCustomerPayload,
): Promise<{ delivered: boolean; messageId: string | null }> {
  return tenantDb.withTenant(payload.tenantId, async (trx) => {
    // Idempotent per (orderId, event) via unique (tenant_id, channel, channel_message_id)
    const inserted = await trx
      .insertInto('messages')
      .values({
        tenant_id: payload.tenantId,
        conversation_id: payload.conversationId,
        channel: 'system',
        channel_message_id: `notify:${payload.orderId}:${payload.event}`,
        direction: 'outbound',
        text: formatNotificationText(payload),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'channel', 'channel_message_id']).doNothing(),
      )
      .returning(['id'])
      .executeTakeFirst();

    return {
      delivered: Boolean(inserted),
      messageId: inserted?.id ?? null,
    };
  });
}
