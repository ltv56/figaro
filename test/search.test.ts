import { randomUUID } from 'node:crypto';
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
import {
  expandAbbreviations,
  extractPackSpec,
  isValidAlias,
  normalizeVietnamese,
} from '../src/matching/normalize.js';
import { recordCustomerAlias, searchProducts } from '../src/matching/search.js';

describe('Vietnamese product search & aliases', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let ownerDb: Kysely<Database>;
  let tenantDb: TenantDb;
  let tenantId: string;
  let cust1Id: string;
  let cust2Id: string;
  let siroDaoId: string;
  let mutDauId: string;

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
    tenantDb = createTenantDb(createAppPool(url.toString(), { max: 4 }));

    tenantId = randomUUID();
    cust1Id = randomUUID();
    cust2Id = randomUUID();

    await ownerDb
      .insertInto('tenants')
      .values({ id: tenantId, slug: 'search-test', name: 'Search Test' })
      .execute();

    await ownerDb
      .insertInto('customers')
      .values([
        {
          id: cust1Id,
          tenant_id: tenantId,
          name: 'Quan 1',
          phone: '0901000001',
          tier: 'vip',
        },
        {
          id: cust2Id,
          tenant_id: tenantId,
          name: 'Quan 2',
          phone: '0901000002',
          tier: 'vip',
        },
      ])
      .execute();

    const products = [
      { sku: 'P1', name: 'Trân châu đen 1kg', nameNorm: 'tran chau den 1kg' },
      {
        sku: 'P2',
        name: 'Bột sữa béo pha trà sữa 1kg',
        nameNorm: 'bot sua beo pha tra sua 1kg',
      },
      { sku: 'P3', name: 'Mứt dâu 1,2kg', nameNorm: 'mut dau 1,2kg' },
      { sku: 'P4', name: 'Siro dâu 2,5kg', nameNorm: 'siro dau 2,5kg' },
      { sku: 'P5', name: 'Siro đậu 2,5kg', nameNorm: 'siro dau 2,5kg' },
      { sku: 'P6', name: 'Siro đào 2,5kg', nameNorm: 'siro dao 2,5kg' },
    ];

    for (const p of products) {
      const inserted = await ownerDb
        .insertInto('products')
        .values({
          tenant_id: tenantId,
          sku: p.sku,
          name: p.name,
          name_norm: p.nameNorm,
          category: 'test',
          active: true,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      if (p.sku === 'P6') siroDaoId = inserted.id;
      if (p.sku === 'P3') mutDauId = inserted.id;

      await ownerDb
        .insertInto('product_units')
        .values({
          tenant_id: tenantId,
          product_id: inserted.id,
          unit_name: 'chai',
          base_qty: 1,
          is_default: true,
        })
        .execute();
    }

    // Shared ambiguous alias "siro ngot" pointing to both P4 and P6
    const p4 = await ownerDb
      .selectFrom('products')
      .select(['id'])
      .where('sku', '=', 'P4')
      .executeTakeFirstOrThrow();

    await ownerDb
      .insertInto('product_aliases')
      .values([
        {
          tenant_id: tenantId,
          product_id: p4.id,
          customer_id: null,
          alias_norm: 'siro ngot',
        },
        {
          tenant_id: tenantId,
          product_id: siroDaoId,
          customer_id: null,
          alias_norm: 'siro ngot',
        },
      ])
      .execute();
  });

  afterAll(async () => {
    await tenantDb?.close();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('normalizeVietnamese strips diacritics & đ/Đ; expandAbbreviations expands whole words only', () => {
    expect(normalizeVietnamese('  Đường   Nước Bắp 5kg ')).toBe(
      'duong nuoc bap 5kg',
    );
    expect(
      expandAbbreviations('5 bich tc den matcha', { tc: 'tran chau' }),
    ).toBe('5 bich tran chau den matcha');
    expect(expandAbbreviations('matcha bot', { tc: 'tran chau' })).toBe(
      'matcha bot',
    );
  });

  test('extractPackSpec normalizes comma decimals and separates spec from product name', () => {
    const res = extractPackSpec('mut dau 2,5kg');
    expect(res.stripped).toBe('mut dau');
    expect(res.specs).toEqual(['2.5kg']);
  });

  test('isValidAlias rejects too-short aliases and quantity+unit only phrases', () => {
    expect(isValidAlias('tc')).toBe(false);
    expect(isValidAlias('5 bich')).toBe(false);
    expect(isValidAlias('2 thung')).toBe(false);
    expect(isValidAlias('10')).toBe(false);
    expect(isValidAlias('tc den')).toBe(true);
    expect(isValidAlias('siro')).toBe(true);
  });

  test('word_similarity ranks short query accurately and spec separation beats wrong-product same-spec trap', async () => {
    const botSua = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, query: 'bot sua' }),
    );
    expect(botSua[0]?.sku).toBe('P2');
    expect(botSua[0]?.wordSimilarity).toBeGreaterThanOrEqual(0.95);

    const mutDau = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, query: 'mut dau 2,5kg' }),
    );
    expect(mutDau[0]?.productId).toBe(mutDauId);
    expect(mutDau[0]?.specMatch).toBe('mismatch');
  });

  test('diacritics tie-breaking: accented query separates dâu vs đậu; unaccented flags diacriticsAmbiguous', async () => {
    const accented = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, query: 'siro dâu' }),
    );
    expect(accented[0]?.sku).toBe('P4');
    expect(accented[0]?.diacriticsAmbiguous).toBe(false);

    const unaccented = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, query: 'siro dau' }),
    );
    const top2Skus = unaccented
      .slice(0, 2)
      .map((c) => c.sku)
      .sort();
    expect(top2Skus).toEqual(['P4', 'P5']);
    expect(unaccented[0]?.diacriticsAmbiguous).toBe(true);
  });

  test('per-customer alias: fixing "siro" -> Siro đào for customer 1 auto-matches customer 1 only, NOT customer 2', async () => {
    const saved = await tenantDb.withTenant(tenantId, (trx) =>
      recordCustomerAlias(trx, {
        tenantId,
        customerId: cust1Id,
        productId: siroDaoId,
        rawPhrase: 'siro',
      }),
    );
    expect(saved).toBe(true);

    const c1 = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, customerId: cust1Id, query: 'siro' }),
    );
    expect(c1[0]?.productId).toBe(siroDaoId);
    expect(c1[0]?.aliasMatchType).toBe('customer_exact');

    const c2 = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, customerId: cust2Id, query: 'siro' }),
    );
    expect(c2.some((c) => c.productId === siroDaoId)).toBe(true);
    expect(c2[0]?.aliasMatchType).not.toBe('customer_exact');
    expect(c2[0]?.aliasMatchType).not.toBe('shared_unique');
  });

  test('shared alias pointing to multiple products is marked shared_ambiguous', async () => {
    const res = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, query: 'siro ngot' }),
    );
    expect(res[0]?.aliasMatchType).toBe('shared_ambiguous');
  });
});
