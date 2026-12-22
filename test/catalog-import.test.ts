import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Kysely, PostgresDialect } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';
import type { Database } from '../src/db/types.js';
import { searchProducts } from '../src/matching/search.js';
import { importCatalogCsv } from '../src/tenants/catalog-import.js';

describe('Transactional CSV catalog import', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let ownerDb: Kysely<Database>;
  let tenantDb: TenantDb;
  let tenantId: string;
  let warehouseId: string;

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
    tenantDb = createTenantDb(createAppPool(url.toString(), { max: 2 }));

    tenantId = randomUUID();
    warehouseId = randomUUID();
    await ownerDb
      .insertInto('tenants')
      .values({ id: tenantId, slug: 'phat-dat', name: 'Bao Bì Phát Đạt' })
      .execute();
    await ownerDb
      .insertInto('warehouses')
      .values({
        id: warehouseId,
        tenant_id: tenantId,
        name: 'Kho Chính',
        is_default: true,
      })
      .execute();
  });

  afterAll(async () => {
    await tenantDb?.close();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('bad row rolls back entire import and returns structured row errors', async () => {
    const badCsv = [
      'sku,name,category,unit_name,base_qty,is_default,tier,price_vnd,on_hand,aliases',
      'LY-PP-500,Ly nhựa PP 500ml,ly-nhua,cây,1,true,wholesale,28000,500,ly 500|ly pp 500',
      'LY-PP-700,Ly nhựa PP 700ml,ly-nhua,cây,-5,true,wholesale,-100,200,',
    ].join('\n');

    const res = await tenantDb.withTenant(tenantId, (trx) =>
      importCatalogCsv(trx, { tenantId, warehouseId, csvText: badCsv }),
    );

    expect(res.ok).toBe(false);
    const errors = res.ok ? [] : res.errors;
    expect(errors.some((e) => e.row === 3)).toBe(true);

    const products = await tenantDb.withTenant(tenantId, (trx) =>
      trx.selectFrom('products').selectAll().execute(),
    );
    expect(products).toHaveLength(0);
  });

  test('valid CSV imports products, units, prices, aliases, and inventory atomically and idempotently', async () => {
    const csv = [
      'sku,name,category,unit_name,base_qty,is_default,tier,price_vnd,on_hand,aliases',
      'LY-PP-500,Ly nhựa PP 500ml,ly-nhua,cây,1,true,wholesale,28000,500,ly 500|ly pp 500|ly',
      'LY-PP-500,Ly nhựa PP 500ml,ly-nhua,cây,1,true,vip,25000,500,',
      'LY-PP-500,Ly nhựa PP 500ml,ly-nhua,thùng,20,false,wholesale,520000,500,',
      'ONG-HUT-12,Ống hút trân châu phi 12,ong-hut,bịch,1,true,wholesale,18000,300,ong hut tc|ong hut phi 12',
    ].join('\n');

    const first = await tenantDb.withTenant(tenantId, (trx) =>
      importCatalogCsv(trx, { tenantId, warehouseId, csvText: csv }),
    );
    expect(first).toEqual({
      ok: true,
      productsUpserted: 2,
      unitsUpserted: 3,
      pricesUpserted: 4,
      aliasesUpserted: 4,
    });

    // Re-run is idempotent
    const second = await tenantDb.withTenant(tenantId, (trx) =>
      importCatalogCsv(trx, { tenantId, warehouseId, csvText: csv }),
    );
    expect(second.ok).toBe(true);

    const check = await tenantDb.withTenant(tenantId, async (trx) => {
      const products = await trx.selectFrom('products').selectAll().execute();
      const units = await trx.selectFrom('product_units').selectAll().execute();
      const prices = await trx.selectFrom('price_list').selectAll().execute();
      const aliases = await trx
        .selectFrom('product_aliases')
        .selectAll()
        .execute();
      const inv = await trx.selectFrom('inventory').selectAll().execute();
      return { products, units, prices, aliases, inv };
    });

    expect(check.products).toHaveLength(2);
    expect(check.units).toHaveLength(3);
    expect(check.prices).toHaveLength(4);
    // Short alias "ly" (< 3 chars) must be filtered out
    expect(check.aliases).toHaveLength(4);
    expect(check.aliases.some((a) => a.alias_norm === 'ly')).toBe(false);
    expect(check.inv).toHaveLength(2);
  });

  test('Tenant B full 200-product packaging catalog imports cleanly from CSV and is searchable', async () => {
    const tenantBId = randomUUID();
    const warehouseBId = randomUUID();
    await ownerDb
      .insertInto('tenants')
      .values({
        id: tenantBId,
        slug: 'phat-dat-csv',
        name: 'Bao Bì Phát Đạt CSV',
      })
      .execute();
    await ownerDb
      .insertInto('warehouses')
      .values({
        id: warehouseBId,
        tenant_id: tenantBId,
        name: 'Kho B',
        is_default: true,
      })
      .execute();

    const csvText = await readFile(
      path.join(process.cwd(), 'data', 'tenant-b-catalog.csv'),
      'utf8',
    );
    const res = await tenantDb.withTenant(tenantBId, (trx) =>
      importCatalogCsv(trx, {
        tenantId: tenantBId,
        warehouseId: warehouseBId,
        csvText,
      }),
    );
    expect(res).toMatchObject({ ok: true, productsUpserted: 200 });

    const found = await tenantDb.withTenant(tenantBId, (trx) =>
      searchProducts(trx, {
        tenantId: tenantBId,
        query: 'ong hut tc',
        limit: 5,
      }),
    );
    expect(found[0]?.sku).toBe('OH-ONG-HUT-NHUA-DEN-PHI12');
    expect(found[0]?.aliasMatchType).toBe('shared_unique');
  });

  test('re-import preserves price history on price change and rejects on_hand below reserved as structured row error', async () => {
    const csvV1 = [
      'sku,name,category,unit_name,base_qty,is_default,tier,price_vnd,on_hand,aliases',
      'HIST-SKU-1,Ly giấy 360ml,ly,cây,1,true,wholesale,30000,100,',
    ].join('\n');
    const first = await tenantDb.withTenant(tenantId, (trx) =>
      importCatalogCsv(trx, { tenantId, warehouseId, csvText: csvV1 }),
    );
    expect(first.ok).toBe(true);

    // Price change appends new price_list history row instead of overwriting
    const csvV2 = [
      'sku,name,category,unit_name,base_qty,is_default,tier,price_vnd,on_hand,aliases',
      'HIST-SKU-1,Ly giấy 360ml,ly,cây,1,true,wholesale,35000,100,',
    ].join('\n');
    const second = await tenantDb.withTenant(tenantId, (trx) =>
      importCatalogCsv(trx, { tenantId, warehouseId, csvText: csvV2 }),
    );
    expect(second.ok).toBe(true);

    const priceHistory = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('price_list')
        .innerJoin(
          'product_units',
          'product_units.id',
          'price_list.product_unit_id',
        )
        .innerJoin('products', 'products.id', 'product_units.product_id')
        .select(['price_list.price_vnd', 'price_list.valid_from'])
        .where('products.sku', '=', 'HIST-SKU-1')
        .orderBy('price_list.valid_from', 'asc')
        .execute(),
    );
    expect(priceHistory.map((p) => p.price_vnd)).toEqual([30_000, 35_000]);

    // Reserve 25 units -> attempting to import on_hand = 10 returns structured row error instead of DB CHECK 500
    await tenantDb.withTenant(tenantId, async (trx) => {
      const prod = await trx
        .selectFrom('products')
        .select(['id'])
        .where('sku', '=', 'HIST-SKU-1')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('inventory')
        .set({ reserved: 25 })
        .where('product_id', '=', prod.id)
        .where('warehouse_id', '=', warehouseId)
        .execute();
    });

    const csvTooLow = [
      'sku,name,category,unit_name,base_qty,is_default,tier,price_vnd,on_hand,aliases',
      'HIST-SKU-1,Ly giấy 360ml,ly,cây,1,true,wholesale,35000,10,',
    ].join('\n');
    const rejected = await tenantDb.withTenant(tenantId, (trx) =>
      importCatalogCsv(trx, { tenantId, warehouseId, csvText: csvTooLow }),
    );
    expect(rejected.ok).toBe(false);
    const errs = rejected.ok ? [] : rejected.errors;
    expect(errs[0]).toMatchObject({ row: 2, field: 'on_hand' });
  });
});
