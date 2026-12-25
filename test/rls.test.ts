import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool, parseInt8 } from '../src/db/pool.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';
import type { Database } from '../src/db/types.js';

const ALL_TABLES = [
  'tenants',
  'warehouses',
  'customers',
  'products',
  'product_aliases',
  'product_units',
  'price_list',
  'inventory',
  'conversations',
  'messages',
  'orders',
  'order_lines',
  'stock_reservations',
  'audit_events',
  'llm_calls',
  'idempotency_keys',
  'tenant_webhook_secrets',
  'users',
  'stock_movements',
  'stock_counts',
  'customer_ledger',
] as const;

interface SeededIds {
  tenantId: string;
  slug: string;
  warehouseId: string;
  customerId: string;
  productId: string;
  unitId: string;
  conversationId: string;
  orderId: string;
  auditId: string;
}

async function seedTenantFixture(
  ownerDb: Kysely<Database>,
  label: string,
  phone: string,
  sharedChannelMsgId: string,
): Promise<SeededIds> {
  const tenantId = randomUUID();
  const slug = `tenant-${label}`;
  const warehouseId = randomUUID();
  const customerId = randomUUID();
  const productId = randomUUID();
  const unitId = randomUUID();
  const conversationId = randomUUID();
  const orderId = randomUUID();
  const auditId = randomUUID();

  await ownerDb
    .insertInto('tenants')
    .values({
      id: tenantId,
      slug,
      name: `Distributor ${label}`,
      settings: { debounce_seconds: 8 },
    })
    .execute();

  await ownerDb
    .insertInto('warehouses')
    .values({
      id: warehouseId,
      tenant_id: tenantId,
      name: `Main WH ${label}`,
      is_default: true,
    })
    .execute();

  await ownerDb
    .insertInto('customers')
    .values({
      id: customerId,
      tenant_id: tenantId,
      name: `Shop ${label}`,
      phone,
      tier: 'wholesale',
      channel_user_id: `u-${label}`,
    })
    .execute();

  await ownerDb
    .insertInto('products')
    .values({
      id: productId,
      tenant_id: tenantId,
      sku: `SKU-${label}`,
      name: `Tran chau den 1kg (${label})`,
      name_norm: `tran chau den 1kg ${label}`,
      category: 'topping',
      active: true,
    })
    .execute();

  await ownerDb
    .insertInto('product_aliases')
    .values({
      id: randomUUID(),
      tenant_id: tenantId,
      product_id: productId,
      customer_id: null,
      alias_norm: `tc den ${label}`,
    })
    .execute();

  await ownerDb
    .insertInto('product_units')
    .values({
      id: unitId,
      tenant_id: tenantId,
      product_id: productId,
      unit_name: 'bich',
      base_qty: 1,
      is_default: true,
    })
    .execute();

  await ownerDb
    .insertInto('price_list')
    .values({
      tenant_id: tenantId,
      product_unit_id: unitId,
      tier: 'wholesale',
      price_vnd: 45_000,
      valid_from: new Date('2026-01-01T00:00:00Z'),
    })
    .execute();

  await ownerDb
    .insertInto('inventory')
    .values({
      tenant_id: tenantId,
      product_id: productId,
      warehouse_id: warehouseId,
      on_hand: 100,
      reserved: 5,
    })
    .execute();

  await ownerDb
    .insertInto('conversations')
    .values({
      id: conversationId,
      tenant_id: tenantId,
      customer_id: customerId,
      state: 'receiving',
      bot_paused: false,
      last_processed_seq: 0,
    })
    .execute();

  await ownerDb
    .insertInto('messages')
    .values({
      id: randomUUID(),
      tenant_id: tenantId,
      conversation_id: conversationId,
      channel: 'web',
      channel_message_id: sharedChannelMsgId,
      direction: 'inbound',
      text: `Hello from ${label}`,
    })
    .execute();

  await ownerDb
    .insertInto('orders')
    .values({
      id: orderId,
      tenant_id: tenantId,
      conversation_id: conversationId,
      customer_id: customerId,
      status: 'confirmed',
      total_vnd: 225_000,
      idempotency_key: `${conversationId}:1`,
      version: 1,
    })
    .execute();

  await ownerDb
    .insertInto('order_lines')
    .values({
      tenant_id: tenantId,
      order_id: orderId,
      line_no: 1,
      raw_text: '5 bich tc den',
      product_unit_id: unitId,
      qty: 5,
      unit_price_vnd: 45_000,
      match_status: 'matched',
      match_score: 1.0,
      candidates: null,
    })
    .execute();

  await ownerDb
    .insertInto('stock_reservations')
    .values({
      tenant_id: tenantId,
      order_id: orderId,
      product_id: productId,
      warehouse_id: warehouseId,
      qty: 5,
      released_at: null,
    })
    .execute();

  await ownerDb
    .insertInto('audit_events')
    .values({
      id: auditId,
      tenant_id: tenantId,
      order_id: orderId,
      actor: 'system',
      type: 'order.created',
      payload: { source: label },
    })
    .execute();

  await ownerDb
    .insertInto('llm_calls')
    .values({
      tenant_id: tenantId,
      conversation_id: conversationId,
      order_id: orderId,
      purpose: 'extract',
      model: 'deepseek-flash',
      input_tokens: 100,
      output_tokens: 50,
      latency_ms: 200,
      cost_micro_usd: 45,
      status: 'ok',
      error_code: null,
    })
    .execute();

  await ownerDb
    .insertInto('idempotency_keys')
    .values({
      tenant_id: tenantId,
      scope: `approve:sales:${label}`,
      key: `seed-key-${label}`,
      request_hash: 'seed-hash',
      status_code: 200,
      response_body: { ok: true },
    })
    .execute();

  await ownerDb
    .insertInto('users')
    .values({
      tenant_id: tenantId,
      email: `sales-${label}@example.local`,
      password_hash: 'scrypt$00$00',
      role: 'sales',
      active: true,
    })
    .execute();

  await ownerDb
    .insertInto('stock_movements')
    .values({
      tenant_id: tenantId,
      product_id: productId,
      warehouse_id: warehouseId,
      qty: 100,
      type: 'opening',
      order_id: null,
      reason: 'seed',
      actor: 'system',
    })
    .execute();

  await ownerDb
    .insertInto('stock_counts')
    .values({
      tenant_id: tenantId,
      product_id: productId,
      warehouse_id: warehouseId,
      book_qty: 100,
      counted_qty: 100,
      delta: 0,
      status: 'matched',
      cause: null,
      counted_by: 'warehouse:seed',
      resolved_by: null,
      resolved_at: null,
      movement_id: null,
    })
    .execute();

  await ownerDb
    .insertInto('customer_ledger')
    .values({
      tenant_id: tenantId,
      customer_id: customerId,
      amount_vnd: 225_000,
      type: 'opening',
      order_id: orderId,
      idempotency_key: `seed-ledger-${label}`,
      note: 'seed',
      actor: 'system',
    })
    .execute();

  await ownerDb
    .insertInto('tenant_webhook_secrets')
    .values({
      tenant_id: tenantId,
      secret: `whsec_test_${label}`,
    })
    .execute();

  return {
    tenantId,
    slug,
    warehouseId,
    customerId,
    productId,
    unitId,
    conversationId,
    orderId,
    auditId,
  };
}

describe('Schema & RLS isolation', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let ownerDb: Kysely<Database>;
  let appPool: pg.Pool;
  let tenantDb: TenantDb;
  let appConnectionString: string;
  let tenantA: SeededIds;
  let tenantB: SeededIds;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri());
    await runMigrations(ownerPool, { appPassword });

    ownerDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: ownerPool }),
    });

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    appConnectionString = url.toString();

    appPool = createAppPool(appConnectionString, { max: 5 });
    tenantDb = createTenantDb(appPool);

    tenantA = await seedTenantFixture(
      ownerDb,
      'a',
      '0900000001',
      'shared-msg-1',
    );
    tenantB = await seedTenantFixture(
      ownerDb,
      'b',
      '0900000002',
      'shared-msg-1',
    );
  });

  afterAll(async () => {
    await tenantDb?.close();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('1. app role SELECT without WHERE under tenant A sees zero rows of tenant B across all 14 tables', async () => {
    await tenantDb.withTenant(tenantA.tenantId, async (trx) => {
      for (const table of ALL_TABLES) {
        const res = await sql<
          Record<string, unknown>
        >`SELECT * FROM ${sql.table(table)}`.execute(trx);
        expect(
          res.rows.length,
          `table ${table} should have tenant A rows`,
        ).toBeGreaterThan(0);

        for (const row of res.rows) {
          const ownerId = table === 'tenants' ? row['id'] : row['tenant_id'];
          expect(ownerId, `table ${table} leaked another tenant`).toBe(
            tenantA.tenantId,
          );
        }
      }
    });
  });

  test('2. unset tenant sees 0 rows across all tables; cross-tenant insert under A is rejected', async () => {
    for (const table of ALL_TABLES) {
      const res = await appPool.query(`SELECT * FROM ${table}`);
      expect(res.rows.length, `table ${table} visible without tenant`).toBe(0);
    }

    await expect(
      tenantDb.withTenant(tenantA.tenantId, async (trx) => {
        await trx
          .insertInto('warehouses')
          .values({
            tenant_id: tenantB.tenantId,
            name: 'Cross-tenant WH',
          })
          .execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });

  test('3. pool size 1: tenant A -> unset tenant -> tenant B without errors or leaks', async () => {
    const singlePool = createAppPool(appConnectionString, { max: 1 });
    const singleDb = createTenantDb(singlePool);

    try {
      const aRows = await singleDb.withTenant(tenantA.tenantId, async (trx) =>
        trx.selectFrom('products').select(['tenant_id', 'sku']).execute(),
      );
      expect(aRows).toEqual([{ tenant_id: tenantA.tenantId, sku: 'SKU-a' }]);

      // Same single connection after SET LOCAL ends: GUC resets to '' (must not throw ''::uuid)
      const unsetRes = await singlePool.query('SELECT * FROM products');
      expect(unsetRes.rows).toHaveLength(0);

      const bRows = await singleDb.withTenant(tenantB.tenantId, async (trx) =>
        trx.selectFrom('products').select(['tenant_id', 'sku']).execute(),
      );
      expect(bRows).toEqual([{ tenant_id: tenantB.tenantId, sku: 'SKU-b' }]);
    } finally {
      await singleDb.close();
    }
  });

  test('4. composite FK blocks tenant A from referencing tenant B records even when bypassing RLS', async () => {
    // Order line in A pointing to product unit of B
    await expect(
      ownerDb
        .insertInto('order_lines')
        .values({
          tenant_id: tenantA.tenantId,
          order_id: tenantA.orderId,
          line_no: 99,
          raw_text: 'cross tenant line',
          product_unit_id: tenantB.unitId,
          qty: 1,
          unit_price_vnd: 10_000,
          match_status: 'matched',
          match_score: 1,
          candidates: null,
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });

    // Product alias in A pointing to product of B
    await expect(
      ownerDb
        .insertInto('product_aliases')
        .values({
          tenant_id: tenantA.tenantId,
          product_id: tenantB.productId,
          customer_id: null,
          alias_norm: 'cross-tenant-alias',
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });

    // Inventory in A pointing to warehouse of B
    await expect(
      ownerDb
        .insertInto('inventory')
        .values({
          tenant_id: tenantA.tenantId,
          product_id: tenantA.productId,
          warehouse_id: tenantB.warehouseId,
          on_hand: 10,
          reserved: 0,
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
  });

  test('5. catalog scan: every table in public (except schema_migrations) has RLS enabled and >= 1 policy', async () => {
    const tablesRes = await ownerPool.query<{
      relname: string;
      relrowsecurity: boolean;
      policy_count: string;
    }>(`
      SELECT
        c.relname,
        c.relrowsecurity,
        COUNT(p.policyname)::text AS policy_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname <> 'schema_migrations'
      GROUP BY c.relname, c.relrowsecurity
      ORDER BY c.relname
    `);

    const names = tablesRes.rows.map((r) => r.relname).sort();
    expect(names).toEqual([...ALL_TABLES].sort());

    for (const row of tablesRes.rows) {
      expect(
        row.relrowsecurity,
        `${row.relname} missing ENABLE ROW LEVEL SECURITY`,
      ).toBe(true);
      expect(
        Number(row.policy_count),
        `${row.relname} has no RLS policy`,
      ).toBeGreaterThanOrEqual(1);
    }
  });

  test('6. figaro_app is not superuser, cannot bypass RLS, and owns no tables', async () => {
    const roleRes = await ownerPool.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }>(`
      SELECT rolsuper, rolbypassrls, rolcanlogin
      FROM pg_roles
      WHERE rolname = 'figaro_app'
    `);
    expect(roleRes.rows).toEqual([
      { rolsuper: false, rolbypassrls: false, rolcanlogin: true },
    ]);

    const ownedRes = await ownerPool.query<{ tablename: string }>(`
      SELECT tablename
      FROM pg_tables
      WHERE tableowner = 'figaro_app'
    `);
    expect(ownedRes.rows).toHaveLength(0);
  });

  test('7. least-privilege grants: audit_events is append-only and tenants only allows UPDATE(settings)', async () => {
    // audit_events UPDATE rejected
    await expect(
      tenantDb.withTenant(tenantA.tenantId, async (trx) => {
        await trx
          .updateTable('audit_events')
          .set({ type: 'tampered' })
          .where('id', '=', tenantA.auditId)
          .execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // audit_events DELETE rejected
    await expect(
      tenantDb.withTenant(tenantA.tenantId, async (trx) => {
        await trx
          .deleteFrom('audit_events')
          .where('id', '=', tenantA.auditId)
          .execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // tenants INSERT rejected
    await expect(
      tenantDb.withTenant(tenantA.tenantId, async (trx) => {
        await trx
          .insertInto('tenants')
          .values({ slug: 'rogue', name: 'Rogue' })
          .execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // tenants UPDATE slug rejected
    await expect(
      tenantDb.withTenant(tenantA.tenantId, async (trx) => {
        await trx
          .updateTable('tenants')
          .set({ slug: 'hijacked' })
          .where('id', '=', tenantA.tenantId)
          .execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // tenants UPDATE settings allowed
    await tenantDb.withTenant(tenantA.tenantId, async (trx) => {
      await trx
        .updateTable('tenants')
        .set({ settings: { debounce_seconds: 10 } })
        .where('id', '=', tenantA.tenantId)
        .execute();
    });
  });

  test('8. tenant_id_by_slug works without tenant context while tenants table remains hidden', async () => {
    expect(await tenantDb.lookupTenantIdBySlug(tenantA.slug)).toBe(
      tenantA.tenantId,
    );
    expect(await tenantDb.lookupTenantIdBySlug(tenantB.slug)).toBe(
      tenantB.tenantId,
    );
    expect(await tenantDb.lookupTenantIdBySlug('does-not-exist')).toBeNull();

    const directSelect = await appPool.query('SELECT * FROM tenants');
    expect(directSelect.rows).toHaveLength(0);
  });

  test('9. two tenants can store the same (channel, channel_message_id)', async () => {
    const aMsgs = await tenantDb.withTenant(tenantA.tenantId, (trx) =>
      trx.selectFrom('messages').select(['channel_message_id']).execute(),
    );
    const bMsgs = await tenantDb.withTenant(tenantB.tenantId, (trx) =>
      trx.selectFrom('messages').select(['channel_message_id']).execute(),
    );
    expect(aMsgs).toEqual([{ channel_message_id: 'shared-msg-1' }]);
    expect(bMsgs).toEqual([{ channel_message_id: 'shared-msg-1' }]);
  });

  test('10. app pool parses int8 as JS number with safe-integer guard without mutating global pg.types', async () => {
    const order = await tenantDb.withTenant(tenantA.tenantId, (trx) =>
      trx.selectFrom('orders').select(['total_vnd']).executeTakeFirstOrThrow(),
    );
    expect(typeof order.total_vnd).toBe('number');
    expect(order.total_vnd).toBe(225_000);

    expect(parseInt8('45000')).toBe(45_000);
    expect(() => parseInt8('9007199254740992')).toThrow(RangeError);
    expect(() => parseInt8('-9007199254740992')).toThrow(RangeError);

    // Owner pool still uses default pg parser (string) so global pg.types was not mutated
    const raw = await ownerPool.query<{ total_vnd: unknown }>(
      'SELECT total_vnd FROM orders WHERE id = $1',
      [tenantA.orderId],
    );
    expect(typeof raw.rows[0]?.total_vnd).toBe('string');
  });

  test('11. schema enforces single default warehouse per tenant and valid orders.status CHECK', async () => {
    await expect(
      ownerPool.query(
        `INSERT INTO warehouses (tenant_id, name, is_default) VALUES ($1, 'Second Default', true)`,
        [tenantA.tenantId],
      ),
    ).rejects.toThrow(/warehouses_one_default_per_tenant_idx|unique/i);

    await expect(
      ownerPool.query(
        `UPDATE orders SET status = 'bogus_status' WHERE id = $1`,
        [tenantA.orderId],
      ),
    ).rejects.toThrow(/orders_status_valid_chk|check/i);
  });
});
