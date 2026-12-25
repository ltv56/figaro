import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Ip,
  HttpCode,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  assertActiveStaffUser,
  authenticateUser,
  createUser,
  listStaffUsers,
  updateStaffUser,
} from '../auth/users.js';
import { ingestInboundMessage } from '../conversation/ingest.js';
import {
  customerConfirmOrder,
  processConversationTurn,
  setConversationBotPaused,
  skipMessagesFromAiOffPeriod,
  ConversationNotFoundError,
} from '../conversation/worker.js';
import {
  approveStockCount,
  listDailyStockCounts,
  recordStockCount,
  voidStockCount,
} from '../inventory/stock-counts.js';
import {
  listStockMovements,
  recordStockAdjustment,
  recordStockReceipt,
} from '../inventory/stock-ledger.js';
import {
  getCustomerLedger,
  recordCustomerPayment,
} from '../ledger/customer-ledger.js';
import { searchProducts } from '../matching/search.js';
import { approveOrder } from '../orders/approve.js';
import { cancelOrder } from '../orders/cancel.js';
import {
  deliverOrder,
  listFulfillmentOrders,
  returnOrder,
  shipOrder,
} from '../orders/fulfillment.js';
import { createManualOrder } from '../orders/manual-order.js';
import {
  salesEditOrderLine,
  salesRejectOrder,
} from '../orders/sales-actions.js';
import { listCustomers, setCreditLimit } from '../tenants/customers.js';
import {
  getRoleHomeSummary,
  listConversations,
  type StaffRole,
} from '../tenants/home-summary.js';
import { importCatalogCsv } from '../tenants/catalog-import.js';
import {
  AuthError,
  extractAuthClaims,
  getJwtSecret,
  signToken,
  type AuthClaims,
  type AuthRole,
} from './auth.js';
import { SlidingWindowRateLimiter } from './rate-limit.js';
import { verifyWebhookSignature } from './webhook-signature.js';
import {
  FIGARO_RUNTIME,
  ManagedFigaroRuntime,
  type FigaroRuntime,
} from './runtime.service.js';

const LoginSchema = z.object({
  tenantSlug: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(256),
});

const StaffRoleSchema = z.enum(['sales', 'warehouse', 'accountant', 'admin']);

const CreateStaffSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(256),
  role: StaffRoleSchema,
});

const UpdateStaffSchema = z
  .object({
    role: StaffRoleSchema.optional(),
    active: z.boolean().optional(),
  })
  .refine(
    (v) => v.role !== undefined || v.active !== undefined,
    'role or active is required',
  );

const PageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

const FulfillmentQuerySchema = PageSchema.extend({
  status: z
    .enum(['confirmed', 'shipping', 'delivered', 'returned'])
    .default('confirmed'),
});

const StockMovementsQuerySchema = PageSchema.extend({
  productId: z.string().uuid().optional(),
  warehouseId: z.string().uuid().optional(),
});

const WebhookChatSchema = z.object({
  customerId: z.string().uuid().optional(),
  customerPhone: z.string().trim().min(6).optional(),
  channel: z.string().trim().min(1).default('web'),
  channelMessageId: z.string().trim().min(1),
  text: z.string().trim().min(1).max(2000),
  debounceSeconds: z.number().int().min(0).max(60).optional(),
});

const PostMessageSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  channelMessageId: z.string().trim().min(1).optional(),
  debounceSeconds: z.number().int().min(0).max(60).optional(),
  processImmediately: z.boolean().optional(),
});

const CustomerConfirmSchema = z.object({
  version: z.number().int().positive(),
});

const CreateManualOrderSchema = z.object({
  customerId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        productId: z.string().uuid(),
        productUnitId: z.string().uuid(),
        qty: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(200),
});

const EditLineSchema = z.object({
  productId: z.string().uuid(),
  productUnitId: z.string().uuid(),
  qty: z.number().int().positive(),
});

const ApproveSchema = z.object({
  overrideCreditLimit: z.boolean().optional(),
  overrideReason: z.string().trim().max(500).optional(),
});

const RejectSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

const CancelSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

const StockReceiptSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid().optional(),
  qty: z.number().int().positive(),
  reason: z.string().trim().max(500).optional(),
});

const StockAdjustmentSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid().optional(),
  qtyDelta: z
    .number()
    .int()
    .refine((v) => v !== 0, 'qtyDelta must be non-zero'),
  reason: z.string().trim().min(1).max(500),
});

const StockCountCreateSchema = z.object({
  productId: z.string().uuid(),
  warehouseId: z.string().uuid().optional(),
  countedQty: z.number().int().min(0).max(2_147_483_647),
});

const StockCountQuerySchema = z.object({
  date: z.string().trim().min(1).optional(),
  warehouseId: z.string().uuid().optional(),
});

const StockCountVoidSchema = z.object({
  cause: z.string().trim().min(1).max(500),
});

const StockCountApproveSchema = z.object({
  cause: z.string().trim().max(500).optional(),
});

// Ledger rows cannot be removed, so one absurd amount would break the balance for good
const MAX_PAYMENT_VND = 1_000_000_000_000;

const CustomerPaymentSchema = z.object({
  amountVnd: z.number().int().positive().max(MAX_PAYMENT_VND),
  note: z.string().trim().max(500).optional(),
});

const CreditLimitSchema = z.object({
  creditLimitVnd: z.number().int().min(0).max(MAX_PAYMENT_VND).nullable(),
});

// Route ids go straight into uuid columns
const UuidParam = {
  transform: (value: unknown) => z.guid().parse(value),
};

const CsvImportSchema = z.object({
  csvText: z.string().min(1),
  warehouseId: z.string().uuid().optional(),
});

const SettingsSchema = z.object({
  ai_enabled: z.boolean().optional(),
  debounce_seconds: z.number().int().min(0).max(60).optional(),
  auto_accept_threshold: z.number().min(0.5).max(1).optional(),
  ask_threshold: z.number().min(0.1).max(0.95).optional(),
  max_line_qty: z.number().int().min(1).max(100_000).optional(),
  abbreviations: z.record(z.string(), z.string()).optional(),
});

function parseIfMatch(header: string | undefined): number {
  if (!header) {
    throw new BadRequestException('Missing If-Match header');
  }
  const cleaned = header.replace(/^W\//, '').replaceAll('"', '').trim();
  const version = Number(cleaned);
  if (!Number.isInteger(version) || version < 1) {
    throw new BadRequestException(`Invalid If-Match version: ${header}`);
  }
  return version;
}

@Controller()
export class FigaroController {
  private readonly rateLimiter = new SlidingWindowRateLimiter();

  constructor(
    private readonly managed: ManagedFigaroRuntime,
    @Optional()
    @Inject(FIGARO_RUNTIME)
    private readonly injected?: FigaroRuntime,
  ) {}

  private rt(): FigaroRuntime {
    return this.injected ?? this.managed.getRuntime();
  }

  private secret(): string {
    return this.rt().jwtSecret ?? getJwtSecret();
  }

  private isDemoMode(): boolean {
    return process.env['DEMO_MODE'] === 'true';
  }

  private async authenticate(
    authHeader: string | undefined,
    allowedRoles: readonly AuthRole[],
  ): Promise<AuthClaims> {
    const claims = extractAuthClaims(authHeader, allowedRoles, this.secret());
    if (claims.userId) {
      // The role may have changed since login, so the one in the token is not trusted
      const role = await assertActiveStaffUser(this.rt().tenantDb, {
        tenantId: claims.tenantId,
        userId: claims.userId,
        allowedRoles,
      });
      return { ...claims, role };
    }
    return claims;
  }

  @Post('auth/login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Ip() ip: string) {
    const parsed = LoginSchema.parse(body);
    // Keyed by address too, so bad guesses elsewhere cannot lock a user out
    this.rateLimit(
      'LOGIN_RATE_LIMIT_PER_MIN',
      `login:${ip}:${parsed.tenantSlug}:${parsed.email.toLowerCase()}`,
      30,
    );
    // A higher cap per account, so changing address does not give unlimited guesses
    this.rateLimit(
      'LOGIN_RATE_LIMIT_PER_MIN',
      `login-account:${parsed.tenantSlug}:${parsed.email.toLowerCase()}`,
      30,
      5,
    );
    return authenticateUser(this.rt().tenantDb, {
      tenantSlug: parsed.tenantSlug,
      email: parsed.email,
      password: parsed.password,
      jwtSecret: this.secret(),
    });
  }

  private rateLimit(
    envVar: string,
    key: string,
    defaultLimit: number,
    factor = 1,
  ): void {
    const raw = process.env[envVar];
    const limit = (raw ? Number(raw) : defaultLimit) * factor;
    if (Number.isFinite(limit) && limit > 0) {
      this.rateLimiter.check(key, limit);
    }
  }

  // Dev demo helper: only enabled when DEMO_MODE=true
  @Get('demo/bootstrap')
  async demoBootstrap(@Query('slug') slug = 'minh-an') {
    if (process.env['DEMO_MODE'] !== 'true') {
      throw new NotFoundException('Demo mode is disabled');
    }
    const rt = this.rt();
    const tenantId = await rt.tenantDb.lookupTenantIdBySlug(slug);
    if (!tenantId) {
      throw new NotFoundException(`Tenant ${slug} not found`);
    }

    const data = await rt.tenantDb.withTenant(tenantId, async (trx) => {
      const tenant = await trx
        .selectFrom('tenants')
        .select(['id', 'slug', 'name', 'settings'])
        .where('id', '=', tenantId)
        .executeTakeFirstOrThrow();
      const customers = await trx
        .selectFrom('customers')
        .select(['id', 'name', 'tier', 'channel_user_id'])
        .orderBy('created_at', 'asc')
        .execute();
      const conversations = await trx
        .selectFrom('conversations')
        .select([
          'id',
          'customer_id',
          'state',
          'bot_paused',
          'last_processed_seq',
        ])
        .orderBy('updated_at', 'desc')
        .execute();
      const convIds = conversations.map((c) => c.id);
      const lastMsgRows =
        convIds.length > 0
          ? await sql<{
              conversation_id: string;
              text: string;
              direction: string;
              channel: string;
              created_at: Date;
            }>`
              SELECT DISTINCT ON (conversation_id)
                conversation_id, text, direction, channel, created_at
              FROM messages
              WHERE conversation_id = ANY(${convIds}::uuid[])
              ORDER BY conversation_id, seq DESC
            `.execute(trx)
          : { rows: [] };
      const lastMsgByConv = new Map(
        lastMsgRows.rows.map((r) => [
          r.conversation_id,
          {
            text: r.text,
            direction: r.direction,
            channel: r.channel,
            created_at: r.created_at,
          },
        ]),
      );
      return {
        tenant,
        customers,
        conversations: conversations.map((c) => ({
          ...c,
          lastMessage: lastMsgByConv.get(c.id) ?? null,
        })),
      };
    });

    const firstCust = data.customers[0];
    const customerByCustomerId: Record<string, string> = {};
    for (const c of data.customers) {
      customerByCustomerId[c.id] = signToken(
        {
          sub: `customer:${c.id}`,
          tenantId,
          role: 'customer',
          customerId: c.id,
        },
        { secret: this.secret() },
      );
    }
    return {
      tenant: data.tenant,
      customers: data.customers,
      conversations: data.conversations,
      tokens: {
        sales: signToken(
          { sub: 'sales:linh', tenantId, role: 'sales' },
          { secret: this.secret() },
        ),
        admin: signToken(
          { sub: 'admin:minh', tenantId, role: 'admin' },
          { secret: this.secret() },
        ),
        customer: firstCust
          ? (customerByCustomerId[firstCust.id] ?? null)
          : null,
        customerByCustomerId,
      },
    };
  }

  @Post('webhooks/:tenantSlug/chat')
  @HttpCode(200)
  async webhookChat(
    @Param('tenantSlug') tenantSlug: string,
    @Headers('x-figaro-timestamp') timestampHeader: string | undefined,
    @Headers('x-figaro-signature') signatureHeader: string | undefined,
    @Req() req: { rawBody?: Buffer },
    @Body() body: unknown,
    @Ip() ip: string,
  ) {
    const rt = this.rt();
    // Guards the lookup and the signature check themselves
    this.rateLimit(
      'WEBHOOK_RATE_LIMIT_PER_MIN',
      `webhook-ip:${ip}:${tenantSlug}`,
      120,
    );
    const tenantId = await rt.tenantDb.lookupTenantIdBySlug(tenantSlug);
    if (!tenantId) {
      throw new NotFoundException(`Tenant ${tenantSlug} not found`);
    }

    const secretRow = await rt.tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('tenant_webhook_secrets')
        .select(['secret'])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
    );
    if (!secretRow) {
      throw new AuthError(401, 'Webhook secret not configured for tenant');
    }

    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(body ?? {}));
    verifyWebhookSignature({
      secret: secretRow.secret,
      timestampHeader,
      signatureHeader,
      rawBody,
    });
    // Counted after the signature, so strangers cannot use up the quota
    this.rateLimit('WEBHOOK_RATE_LIMIT_PER_MIN', `webhook:${tenantSlug}`, 120);

    const parsed = WebhookChatSchema.parse(body);

    let customerId = parsed.customerId;
    if (!customerId && parsed.customerPhone) {
      const phone = parsed.customerPhone;
      const found = await rt.tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('customers')
          .select(['id'])
          .where('phone', '=', phone)
          .executeTakeFirst(),
      );
      customerId = found?.id;
    }
    if (!customerId) {
      throw new BadRequestException(
        'customerId or existing customerPhone is required',
      );
    }

    return ingestInboundMessage(rt.tenantDb, rt.boss, {
      tenantId,
      customerId,
      channel: parsed.channel,
      channelMessageId: parsed.channelMessageId,
      text: parsed.text,
      debounceSeconds: this.isDemoMode() ? parsed.debounceSeconds : undefined,
    });
  }

  @Get('home/summary')
  async homeSummary(@Headers('authorization') authHeader: string | undefined) {
    const claims = await this.authenticate(authHeader, [
      'sales',
      'warehouse',
      'accountant',
      'admin',
    ]);
    return getRoleHomeSummary(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      role: claims.role as StaffRole,
      demoMode: this.isDemoMode(),
    });
  }

  @Get('conversations')
  async conversations(
    @Headers('authorization') authHeader: string | undefined,
    @Query() query: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    const page = PageSchema.parse(query);
    return {
      conversations: await listConversations(this.rt().tenantDb, {
        tenantId: claims.tenantId,
        ...page,
      }),
    };
  }

  @Post('conversations/:id/messages')
  async postConversationMessage(
    @Param('id') conversationId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, [
      'customer',
      'sales',
      'admin',
    ]);
    const parsed = PostMessageSchema.parse(body);
    const rt = this.rt();

    if (claims.role === 'customer') {
      if (!claims.customerId) {
        throw new BadRequestException('Customer token missing customerId');
      }
      const allowDemoOverrides = this.isDemoMode();
      const processImmediately =
        allowDemoOverrides && Boolean(parsed.processImmediately);
      const debounceSeconds = processImmediately
        ? 60
        : allowDemoOverrides
          ? parsed.debounceSeconds
          : undefined;

      const ing = await ingestInboundMessage(rt.tenantDb, rt.boss, {
        tenantId: claims.tenantId,
        customerId: claims.customerId,
        channel: 'web',
        channelMessageId: parsed.channelMessageId ?? `web-${randomUUID()}`,
        text: parsed.text,
        debounceSeconds,
      });

      if (processImmediately && !ing.duplicate) {
        const turn = await processConversationTurn(rt.tenantDb, rt.provider, {
          tenantId: claims.tenantId,
          conversationId: ing.conversationId,
          boss: rt.boss,
        });
        return { ...ing, turn };
      }
      return ing;
    }

    const id = UuidParam.transform(conversationId);

    // Sales / Admin reply automatically pauses bot for this conversation (spec fixed rule)
    return rt.tenantDb.withTenant(claims.tenantId, async (trx) => {
      const conversation = await trx
        .updateTable('conversations')
        .set({ bot_paused: true, updated_at: new Date() })
        .where('id', '=', id)
        .returning(['id'])
        .executeTakeFirst();
      if (!conversation) {
        throw new ConversationNotFoundError(`Conversation ${id} not found`);
      }

      const msg = await trx
        .insertInto('messages')
        .values({
          tenant_id: claims.tenantId,
          conversation_id: id,
          channel: 'sales',
          channel_message_id:
            parsed.channelMessageId ?? `sales-${randomUUID()}`,
          direction: 'outbound',
          text: parsed.text,
        })
        .returning(['id', 'seq', 'text', 'direction', 'channel', 'created_at'])
        .executeTakeFirstOrThrow();

      await trx
        .insertInto('audit_events')
        .values({
          tenant_id: claims.tenantId,
          order_id: null,
          actor: claims.sub,
          type: 'conversation.sales_replied',
          payload: { conversationId: id, messageId: msg.id },
        })
        .execute();

      return { message: msg, botPaused: true };
    });
  }

  @Get('conversations/:id/messages')
  async getConversationMessages(
    @Param('id', UuidParam) conversationId: string,
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, [
      'customer',
      'sales',
      'admin',
    ]);
    const rt = this.rt();

    return rt.tenantDb.withTenant(claims.tenantId, async (trx) => {
      const conv = await trx
        .selectFrom('conversations')
        .select([
          'id',
          'customer_id',
          'state',
          'bot_paused',
          'last_processed_seq',
        ])
        .where('id', '=', conversationId)
        .executeTakeFirst();

      if (!conv) {
        throw new NotFoundException(`Conversation ${conversationId} not found`);
      }
      if (
        claims.role === 'customer' &&
        conv.customer_id !== claims.customerId
      ) {
        throw new NotFoundException(`Conversation ${conversationId} not found`);
      }

      const messages = await trx
        .selectFrom('messages')
        .select(['id', 'seq', 'channel', 'direction', 'text', 'created_at'])
        .where('conversation_id', '=', conv.id)
        .orderBy('seq', 'asc')
        .execute();

      const latestOrder = await trx
        .selectFrom('orders')
        .select(['id', 'status', 'total_vnd', 'version', 'updated_at'])
        .where('conversation_id', '=', conv.id)
        .orderBy('updated_at', 'desc')
        .limit(1)
        .executeTakeFirst();

      const orderLines = latestOrder
        ? await trx
            .selectFrom('order_lines')
            .leftJoin(
              'product_units',
              'product_units.id',
              'order_lines.product_unit_id',
            )
            .leftJoin('products', 'products.id', 'product_units.product_id')
            .select([
              'order_lines.line_no',
              'order_lines.raw_text',
              'order_lines.qty',
              'order_lines.unit_price_vnd',
              'order_lines.match_status',
              'order_lines.match_score',
              'product_units.id as product_unit_id',
              'product_units.unit_name',
              'products.id as product_id',
              'products.sku',
              'products.name as product_name',
            ])
            .where('order_lines.order_id', '=', latestOrder.id)
            .orderBy('order_lines.line_no', 'asc')
            .execute()
        : [];

      return {
        conversation: conv,
        messages,
        latestOrder: latestOrder ? { ...latestOrder, lines: orderLines } : null,
      };
    });
  }

  @Post('conversations/:id/takeover')
  @HttpCode(200)
  async takeover(
    @Param('id', UuidParam) conversationId: string,
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    await setConversationBotPaused(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      conversationId,
      paused: true,
      actor: claims.sub,
    });
    return { conversationId, botPaused: true };
  }

  @Post('conversations/:id/release')
  @HttpCode(200)
  async release(
    @Param('id', UuidParam) conversationId: string,
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    await setConversationBotPaused(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      conversationId,
      paused: false,
      actor: claims.sub,
    });
    return { conversationId, botPaused: false };
  }

  @Post('orders/:id/customer-confirm')
  @HttpCode(200)
  async confirmByCustomer(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['customer']);
    if (!claims.customerId) {
      throw new BadRequestException('Customer token missing customerId');
    }
    const parsed = CustomerConfirmSchema.parse(body);
    return customerConfirmOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      expectedVersion: parsed.version,
      customerId: claims.customerId,
      idempotencyKey: idempotencyKey?.trim() || undefined,
    });
  }

  @Post('orders')
  @HttpCode(201)
  async createOrder(
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const parsed = CreateManualOrderSchema.parse(body);
    return createManualOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      customerId: parsed.customerId,
      lines: parsed.lines,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
      createdByUserId: claims.userId,
    });
  }

  @Get('review-queue')
  async reviewQueue(
    @Headers('authorization') authHeader: string | undefined,
    @Query('status') statusFilter?: string,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    return this.rt().tenantDb.withTenant(claims.tenantId, async (trx) => {
      let query = trx
        .selectFrom('orders')
        .innerJoin('customers', 'customers.id', 'orders.customer_id')
        .select([
          'orders.id',
          'orders.conversation_id',
          'orders.source',
          'orders.status',
          'orders.total_vnd',
          'orders.version',
          'orders.created_at',
          'orders.updated_at',
          'customers.name as customer_name',
          'customers.tier as customer_tier',
        ])
        .orderBy('orders.updated_at', 'desc');

      if (!statusFilter || statusFilter === 'awaiting_review') {
        query = query.where('orders.status', '=', 'awaiting_review');
      } else if (statusFilter !== 'all') {
        query = query.where('orders.status', '=', statusFilter);
      }

      const orders = await query.limit(50).execute();
      if (orders.length === 0) return { orders: [] };

      const convIds = [
        ...new Set(
          orders
            .map((o) => o.conversation_id)
            .filter((id): id is string => id !== null),
        ),
      ];
      const unseenRows =
        convIds.length > 0
          ? await sql<{
              conversation_id: string;
              unseen_count: number;
            }>`
              SELECT m.conversation_id, COUNT(*)::bigint AS unseen_count
              FROM messages m
              JOIN conversations c ON c.id = m.conversation_id
              WHERE m.conversation_id = ANY(${convIds}::uuid[])
                AND m.direction = 'inbound'
                AND m.seq > c.last_processed_seq
              GROUP BY m.conversation_id
            `.execute(trx)
          : { rows: [] };
      const unseenByConv = new Map(
        unseenRows.rows.map((r) => [r.conversation_id, r.unseen_count]),
      );

      const lines = await trx
        .selectFrom('order_lines')
        .leftJoin(
          'product_units',
          'product_units.id',
          'order_lines.product_unit_id',
        )
        .leftJoin('products', 'products.id', 'product_units.product_id')
        .select([
          'order_lines.order_id',
          'order_lines.line_no',
          'order_lines.raw_text',
          'order_lines.qty',
          'order_lines.unit_price_vnd',
          'order_lines.match_status',
          'order_lines.match_score',
          'product_units.id as product_unit_id',
          'product_units.unit_name',
          'products.id as product_id',
          'products.name as product_name',
          'products.sku',
        ])
        .where(
          'order_lines.order_id',
          'in',
          orders.map((o) => o.id),
        )
        .orderBy('order_lines.line_no', 'asc')
        .execute();

      const linesByOrder = new Map<string, typeof lines>();
      for (const l of lines) {
        const list = linesByOrder.get(l.order_id) ?? [];
        list.push(l);
        linesByOrder.set(l.order_id, list);
      }

      return {
        orders: orders.map((o) => ({
          ...o,
          unseen_customer_messages_count: o.conversation_id
            ? (unseenByConv.get(o.conversation_id) ?? 0)
            : 0,
          lines: linesByOrder.get(o.id) ?? [],
        })),
      };
    });
  }

  @Patch('orders/:id/lines/:lineNo')
  async editLine(
    @Param('id', UuidParam) orderId: string,
    @Param('lineNo') lineNoRaw: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    const expectedVersion = parseIfMatch(ifMatch);
    const lineNo = Number(lineNoRaw);
    if (!Number.isInteger(lineNo) || lineNo < 1) {
      throw new BadRequestException('Invalid lineNo');
    }
    const parsed = EditLineSchema.parse(body);

    return salesEditOrderLine(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      lineNo,
      expectedVersion,
      productId: parsed.productId,
      productUnitId: parsed.productUnitId,
      qty: parsed.qty,
      actor: claims.sub,
    });
  }

  @Post('orders/:id/approve')
  @HttpCode(200)
  async approve(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body?: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    this.rateLimit(
      'APPROVE_RATE_LIMIT_PER_MIN',
      `approve:${claims.tenantId}`,
      120,
    );
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const expectedVersion = parseIfMatch(ifMatch);
    const parsed = ApproveSchema.parse(body ?? {});
    const rt = this.rt();

    return approveOrder(rt.tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      expectedVersion,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
      actorRole: claims.role as 'sales' | 'admin',
      overrideCreditLimit: parsed.overrideCreditLimit,
      overrideReason: parsed.overrideReason,
      boss: rt.boss,
    });
  }

  @Get('fulfillment/orders')
  async fulfillmentOrders(
    @Headers('authorization') authHeader: string | undefined,
    @Query() query: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    const parsed = FulfillmentQuerySchema.parse(query);
    return {
      orders: await listFulfillmentOrders(this.rt().tenantDb, {
        tenantId: claims.tenantId,
        ...parsed,
      }),
    };
  }

  @Post('orders/:id/ship')
  @HttpCode(200)
  async ship(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const expectedVersion = parseIfMatch(ifMatch);
    return shipOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      expectedVersion,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
    });
  }

  @Post('orders/:id/deliver')
  @HttpCode(200)
  async deliver(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const expectedVersion = parseIfMatch(ifMatch);
    return deliverOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      expectedVersion,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
    });
  }

  @Post('orders/:id/return')
  @HttpCode(200)
  async returnShippedOrder(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const expectedVersion = parseIfMatch(ifMatch);
    const parsed = CancelSchema.parse(body ?? {});
    return returnOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      expectedVersion,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
      reason: parsed.reason,
    });
  }

  @Post('orders/:id/reject')
  @HttpCode(200)
  async reject(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    const expectedVersion = parseIfMatch(ifMatch);
    const parsed = RejectSchema.parse(body);

    return salesRejectOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      expectedVersion,
      actor: claims.sub,
      reason: parsed.reason,
      boss: this.rt().boss,
    });
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  async cancel(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, [
      'customer',
      'sales',
      'admin',
    ]);
    const parsed = CancelSchema.parse(body ?? {});
    if (claims.role === 'customer') {
      if (!claims.customerId) {
        throw new BadRequestException('Customer token missing customerId');
      }
      return cancelOrder(this.rt().tenantDb, {
        tenantId: claims.tenantId,
        orderId,
        actor: claims.sub,
        actorRole: 'customer',
        customerId: claims.customerId,
        reason: parsed.reason,
        boss: this.rt().boss,
      });
    }
    return cancelOrder(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      orderId,
      actor: claims.sub,
      actorRole: 'sales',
      reason: parsed.reason,
      boss: this.rt().boss,
    });
  }

  @Get('orders/:id/audit')
  async orderAudit(
    @Param('id', UuidParam) orderId: string,
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    const events = await this.rt().tenantDb.withTenant(claims.tenantId, (trx) =>
      trx
        .selectFrom('audit_events')
        .select(['id', 'order_id', 'actor', 'type', 'payload', 'created_at'])
        .where('order_id', '=', orderId)
        .orderBy('created_at', 'asc')
        .execute(),
    );
    return { events };
  }

  @Get('audit')
  async tenantAudit(@Headers('authorization') authHeader: string | undefined) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    const events = await this.rt().tenantDb.withTenant(claims.tenantId, (trx) =>
      trx
        .selectFrom('audit_events')
        .leftJoin('orders', 'orders.id', 'audit_events.order_id')
        .leftJoin('customers', 'customers.id', 'orders.customer_id')
        .select([
          'audit_events.id',
          'audit_events.order_id',
          'audit_events.actor',
          'audit_events.type',
          'audit_events.payload',
          'audit_events.created_at',
          'customers.name as customer_name',
        ])
        .orderBy('audit_events.created_at', 'desc')
        .limit(100)
        .execute(),
    );
    return { events };
  }

  @Get('customers')
  async customers(
    @Headers('authorization') authHeader: string | undefined,
    @Query() query: unknown,
  ) {
    const claims = await this.authenticate(authHeader, [
      'sales',
      'accountant',
      'admin',
    ]);
    const page = PageSchema.parse(query);
    return {
      customers: await listCustomers(this.rt().tenantDb, {
        tenantId: claims.tenantId,
        ...page,
      }),
    };
  }

  @Get('customers/:id/ledger')
  async customerLedger(
    @Param('id', UuidParam) customerId: string,
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, [
      'accountant',
      'sales',
      'admin',
    ]);
    return getCustomerLedger(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      customerId,
    });
  }

  @Post('customers/:id/payments')
  @HttpCode(201)
  async customerPayment(
    @Param('id', UuidParam) customerId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['accountant', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const parsed = CustomerPaymentSchema.parse(body);
    return recordCustomerPayment(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      customerId,
      amountVnd: parsed.amountVnd,
      idempotencyKey: idempotencyKey.trim(),
      note: parsed.note,
      actor: claims.sub,
    });
  }

  @Get('stock/movements')
  async getStockMovements(
    @Headers('authorization') authHeader: string | undefined,
    @Query() query: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    const parsed = StockMovementsQuerySchema.parse(query);
    return {
      movements: await listStockMovements(this.rt().tenantDb, {
        tenantId: claims.tenantId,
        ...parsed,
      }),
    };
  }

  @Post('stock/receipts')
  @HttpCode(201)
  async stockReceipt(
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const parsed = StockReceiptSchema.parse(body);
    return recordStockReceipt(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      productId: parsed.productId,
      warehouseId: parsed.warehouseId,
      qty: parsed.qty,
      reason: parsed.reason,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
    });
  }

  @Post('stock/adjustments')
  @HttpCode(201)
  async stockAdjustment(
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const parsed = StockAdjustmentSchema.parse(body);
    return recordStockAdjustment(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      productId: parsed.productId,
      warehouseId: parsed.warehouseId,
      qtyDelta: parsed.qtyDelta,
      reason: parsed.reason,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
    });
  }

  @Post('stock/counts')
  @HttpCode(201)
  async createStockCount(
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const parsed = StockCountCreateSchema.parse(body);
    return recordStockCount(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      productId: parsed.productId,
      warehouseId: parsed.warehouseId,
      countedQty: parsed.countedQty,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
    });
  }

  @Get('stock/counts')
  async getDailyStockCounts(
    @Headers('authorization') authHeader: string | undefined,
    @Query() query: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    const parsed = StockCountQuerySchema.parse(query);
    return listDailyStockCounts(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      date: parsed.date,
      warehouseId: parsed.warehouseId,
    });
  }

  @Post('stock/counts/:id/void')
  @HttpCode(200)
  async voidCount(
    @Param('id', UuidParam) countId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['warehouse', 'admin']);
    const parsed = StockCountVoidSchema.parse(body);
    return voidStockCount(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      countId: z.string().uuid().parse(countId),
      cause: parsed.cause,
      actor: claims.sub,
    });
  }

  @Post('stock/counts/:id/approve')
  @HttpCode(200)
  async approveCount(
    @Param('id', UuidParam) countId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body?: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException('Missing Idempotency-Key header');
    }
    const parsed = StockCountApproveSchema.parse(body ?? {});
    return approveStockCount(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      countId: z.string().uuid().parse(countId),
      cause: parsed.cause,
      idempotencyKey: idempotencyKey.trim(),
      actor: claims.sub,
    });
  }

  @Post('admin/catalog/import')
  @HttpCode(200)
  async adminCatalogImport(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    const parsed = CsvImportSchema.parse(body);

    return this.rt().tenantDb.withTenant(claims.tenantId, async (trx) => {
      let warehouseId = parsed.warehouseId;
      if (!warehouseId) {
        const wh = await trx
          .selectFrom('warehouses')
          .select(['id'])
          .where('is_default', '=', true)
          .limit(1)
          .executeTakeFirst();
        warehouseId = wh?.id;
      }
      if (!warehouseId) {
        throw new BadRequestException('No default warehouse found');
      }
      const res = await importCatalogCsv(trx, {
        tenantId: claims.tenantId,
        warehouseId,
        csvText: parsed.csvText,
      });
      if (!res.ok) {
        throw new BadRequestException({
          message: 'CSV validation failed',
          errors: res.errors,
        });
      }
      return res;
    });
  }

  @Post('admin/users')
  @HttpCode(201)
  async adminCreateUser(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    const parsed = CreateStaffSchema.parse(body);
    const user = await createUser(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      email: parsed.email,
      password: parsed.password,
      role: parsed.role,
      actor: claims.sub,
    });
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      active: user.active,
    };
  }

  @Get('admin/users')
  async adminListUsers(
    @Headers('authorization') authHeader: string | undefined,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    return {
      users: await listStaffUsers(this.rt().tenantDb, claims.tenantId),
    };
  }

  @Patch('admin/users/:id')
  async adminUpdateUser(
    @Param('id', UuidParam) userId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    const parsed = UpdateStaffSchema.parse(body);
    return updateStaffUser(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      userId: z.string().uuid().parse(userId),
      role: parsed.role,
      active: parsed.active,
      actor: claims.sub,
    });
  }

  @Put('admin/customers/:id/credit-limit')
  async adminSetCreditLimit(
    @Param('id', UuidParam) customerId: string,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    const parsed = CreditLimitSchema.parse(body);
    return setCreditLimit(this.rt().tenantDb, {
      tenantId: claims.tenantId,
      customerId: z.string().uuid().parse(customerId),
      creditLimitVnd: parsed.creditLimitVnd,
      actor: claims.sub,
    });
  }

  @Put('admin/settings')
  async adminUpdateSettings(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const claims = await this.authenticate(authHeader, ['admin']);
    const parsed = SettingsSchema.parse(body);

    return this.rt().tenantDb.withTenant(claims.tenantId, async (trx) => {
      const current = await trx
        .selectFrom('tenants')
        .select(['settings'])
        .where('id', '=', claims.tenantId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();

      const merged = { ...current.settings, ...parsed };
      const askThreshold =
        typeof merged['ask_threshold'] === 'number'
          ? merged['ask_threshold']
          : 0.5;
      const autoAcceptThreshold =
        typeof merged['auto_accept_threshold'] === 'number'
          ? merged['auto_accept_threshold']
          : 0.9;
      if (askThreshold >= autoAcceptThreshold) {
        throw new BadRequestException(
          `ask_threshold (${askThreshold}) must be strictly less than auto_accept_threshold (${autoAcceptThreshold})`,
        );
      }

      await trx
        .updateTable('tenants')
        .set({ settings: merged })
        .where('id', '=', claims.tenantId)
        .execute();

      if (
        current.settings['ai_enabled'] === false &&
        merged['ai_enabled'] !== false
      ) {
        await skipMessagesFromAiOffPeriod(trx);
      }

      return { settings: merged };
    });
  }

  @Get('products')
  async listProducts(@Headers('authorization') authHeader: string | undefined) {
    const claims = await this.authenticate(authHeader, [
      'sales',
      'warehouse',
      'admin',
    ]);
    const showPrices = claims.role !== 'warehouse';
    const products = await this.rt().tenantDb.withTenant(
      claims.tenantId,
      async (trx) => {
        const rows = await trx
          .selectFrom('products')
          .select(['id', 'sku', 'name', 'category'])
          .where('active', '=', true)
          .orderBy('name', 'asc')
          .execute();
        if (rows.length === 0) return [];

        const productIds = rows.map((r) => r.id);
        const units = await trx
          .selectFrom('product_units')
          .select(['id', 'product_id', 'unit_name', 'base_qty', 'is_default'])
          .where('product_id', 'in', productIds)
          .orderBy('is_default', 'desc')
          .orderBy('base_qty', 'asc')
          .execute();

        const unitIds = units.map((u) => u.id);
        const priceRows =
          unitIds.length > 0
            ? await sql<{
                product_unit_id: string;
                tier: string;
                price_vnd: number;
              }>`
                SELECT DISTINCT ON (product_unit_id, tier)
                  product_unit_id, tier, price_vnd
                FROM price_list
                WHERE product_unit_id = ANY(${unitIds}::uuid[])
                  AND valid_from <= now()
                ORDER BY product_unit_id, tier, valid_from DESC
              `.execute(trx)
            : { rows: [] };

        const pricesByUnit = new Map<string, Record<string, number>>();
        for (const pr of priceRows.rows) {
          const map = pricesByUnit.get(pr.product_unit_id) ?? {};
          map[pr.tier] = pr.price_vnd;
          pricesByUnit.set(pr.product_unit_id, map);
        }

        const unitsByProduct = new Map<
          string,
          Array<{
            id: string;
            unitName: string;
            baseQty: number;
            isDefault: boolean;
            pricesByTier?: Record<string, number>;
          }>
        >();
        for (const u of units) {
          const list = unitsByProduct.get(u.product_id) ?? [];
          list.push({
            id: u.id,
            unitName: u.unit_name,
            baseQty: u.base_qty,
            isDefault: u.is_default,
            ...(showPrices && {
              pricesByTier: pricesByUnit.get(u.id) ?? {},
            }),
          });
          unitsByProduct.set(u.product_id, list);
        }

        const stockRows = await trx
          .selectFrom('inventory')
          .innerJoin('warehouses', 'warehouses.id', 'inventory.warehouse_id')
          .select([
            'inventory.product_id',
            'inventory.warehouse_id as warehouseId',
            'warehouses.name as warehouseName',
            'inventory.on_hand as onHand',
            'inventory.reserved',
          ])
          .where('inventory.product_id', 'in', productIds)
          .orderBy('warehouses.name')
          .orderBy('warehouses.id')
          .execute();
        const stockByProduct = new Map<
          string,
          Omit<(typeof stockRows)[number], 'product_id'>[]
        >();
        for (const { product_id, ...stock } of stockRows) {
          const list = stockByProduct.get(product_id) ?? [];
          list.push(stock);
          stockByProduct.set(product_id, list);
        }

        return rows.map((p) => ({
          id: p.id,
          sku: p.sku,
          name: p.name,
          category: p.category,
          units: unitsByProduct.get(p.id) ?? [],
          stock: stockByProduct.get(p.id) ?? [],
        }));
      },
    );
    return { products };
  }

  @Get('products/search')
  async debugProductSearch(
    @Headers('authorization') authHeader: string | undefined,
    @Query('q') q = '',
  ) {
    const claims = await this.authenticate(authHeader, ['sales', 'admin']);
    const results = await this.rt().tenantDb.withTenant(
      claims.tenantId,
      async (trx) => {
        const tenant = await trx
          .selectFrom('tenants')
          .select(['settings'])
          .where('id', '=', claims.tenantId)
          .executeTakeFirst();
        const rawAbbrev = tenant?.settings?.['abbreviations'];
        const abbreviations: Record<string, string> = {};
        if (
          rawAbbrev &&
          typeof rawAbbrev === 'object' &&
          !Array.isArray(rawAbbrev)
        ) {
          for (const [k, v] of Object.entries(rawAbbrev)) {
            if (typeof v === 'string') abbreviations[k] = v;
          }
        }
        return searchProducts(trx, {
          tenantId: claims.tenantId,
          query: q,
          abbreviations,
          limit: 10,
        });
      },
    );
    return { query: q, results };
  }
}
