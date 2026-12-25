import { Kysely, PostgresDialect } from 'kysely';
import type { Pool } from 'pg';
import { normalizeVietnamese } from '../matching/normalize.js';
import type { Database } from './types.js';

export interface SeedResult {
  tenantId: string;
  slug: string;
  warehouseId: string;
  productCount: number;
  customerCount: number;
}

const TENANT_A_SETTINGS = {
  debounce_seconds: 8,
  auto_accept_threshold: 0.9,
  ask_threshold: 0.5,
  max_line_qty: 500,
  abbreviations: {
    tc: 'tran chau',
    bs: 'bot sua',
    sr: 'siro',
    td: 'tra den',
    tl: 'tra lai',
    md: 'mut dau',
    vs: 'voi',
    ko: 'khong',
    dc: 'duoc',
    trc: 'truoc',
    sz: 'size',
  },
};

interface SeedProduct {
  sku: string;
  name: string;
  category: string;
  aliases: string[];
  units: Array<{
    unitName: string;
    baseQty: number;
    isDefault: boolean;
    prices: Record<string, number>;
  }>;
  onHand: number;
}

const TENANT_A_PRODUCTS: SeedProduct[] = [
  {
    sku: 'TC-DEN-1KG',
    name: 'Trân châu đen 1kg',
    category: 'topping',
    aliases: ['tc den', 'tran chau den'],
    units: [
      {
        unitName: 'bịch',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 38_000, wholesale: 42_000, retail: 48_000 },
      },
      {
        unitName: 'thùng',
        baseQty: 18,
        isDefault: false,
        prices: { vip: 648_000, wholesale: 720_000, retail: 820_000 },
      },
    ],
    onHand: 360,
  },
  {
    sku: 'TC-TRANG-2KG',
    name: 'Trân châu trắng 3Q 2kg',
    category: 'topping',
    aliases: ['tc trang', '3q trang'],
    units: [
      {
        unitName: 'bịch',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 68_000, wholesale: 75_000, retail: 85_000 },
      },
      {
        unitName: 'thùng',
        baseQty: 6,
        isDefault: false,
        prices: { vip: 390_000, wholesale: 432_000, retail: 492_000 },
      },
    ],
    onHand: 180,
  },
  {
    sku: 'TC-HOANGKIM-1KG',
    name: 'Trân châu hoàng kim 1kg',
    category: 'topping',
    aliases: ['tc hoang kim', 'hoang kim'],
    units: [
      {
        unitName: 'bịch',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 42_000, wholesale: 46_000, retail: 52_000 },
      },
    ],
    onHand: 200,
  },
  {
    sku: 'BS-BEO-1KG',
    name: 'Bột sữa béo pha trà sữa 1kg',
    category: 'bot-sua',
    aliases: ['bot sua beo', 'bs beo'],
    units: [
      {
        unitName: 'gói',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 55_000, wholesale: 62_000, retail: 70_000 },
      },
      {
        unitName: 'bao',
        baseQty: 25,
        isDefault: false,
        prices: { vip: 1_300_000, wholesale: 1_450_000, retail: 1_650_000 },
      },
    ],
    onHand: 250,
  },
  {
    sku: 'BS-KEM-1KG',
    name: 'Bột kem béo thực vật 1kg',
    category: 'bot-sua',
    aliases: ['bot kem beo'],
    units: [
      {
        unitName: 'gói',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 52_000, wholesale: 58_000, retail: 65_000 },
      },
    ],
    onHand: 150,
  },
  {
    sku: 'MUT-DAU-1.2KG',
    name: 'Mứt dâu 1,2kg',
    category: 'mut',
    aliases: ['mut dau'],
    units: [
      {
        unitName: 'hũ',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 82_000, wholesale: 90_000, retail: 102_000 },
      },
      {
        unitName: 'thùng',
        baseQty: 12,
        isDefault: false,
        prices: { vip: 950_000, wholesale: 1_044_000, retail: 1_180_000 },
      },
    ],
    onHand: 120,
  },
  {
    sku: 'MUT-DAO-1.2KG',
    name: 'Mứt đào 1,2kg',
    category: 'mut',
    aliases: ['mut dao'],
    units: [
      {
        unitName: 'hũ',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 85_000, wholesale: 93_000, retail: 105_000 },
      },
    ],
    onHand: 90,
  },
  {
    sku: 'MUT-VIETQUAT-1.2KG',
    name: 'Mứt việt quất 1,2kg',
    category: 'mut',
    aliases: ['mut viet quat'],
    units: [
      {
        unitName: 'hũ',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 92_000, wholesale: 100_000, retail: 112_000 },
      },
    ],
    onHand: 80,
  },
  {
    sku: 'SR-DAO-2.5KG',
    name: 'Siro đào 2,5kg',
    category: 'siro',
    aliases: ['siro dao', 'sr dao'],
    units: [
      {
        unitName: 'chai',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 110_000, wholesale: 120_000, retail: 135_000 },
      },
      {
        unitName: 'thùng',
        baseQty: 6,
        isDefault: false,
        prices: { vip: 630_000, wholesale: 690_000, retail: 780_000 },
      },
    ],
    onHand: 100,
  },
  {
    sku: 'SR-VAI-2.5KG',
    name: 'Siro vải 2,5kg',
    category: 'siro',
    aliases: ['siro vai', 'sr vai'],
    units: [
      {
        unitName: 'chai',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 110_000, wholesale: 120_000, retail: 135_000 },
      },
    ],
    onHand: 100,
  },
  {
    sku: 'SR-DAU-2.5KG',
    name: 'Siro dâu 2,5kg',
    category: 'siro',
    aliases: ['siro dau', 'sr dau'],
    units: [
      {
        unitName: 'chai',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 108_000, wholesale: 118_000, retail: 132_000 },
      },
    ],
    onHand: 100,
  },
  {
    sku: 'TRA-DEN-500G',
    name: 'Trà đen đặc biệt 500g',
    category: 'tra',
    aliases: ['tra den', 'hong tra'],
    units: [
      {
        unitName: 'gói',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 62_000, wholesale: 68_000, retail: 78_000 },
      },
    ],
    onHand: 200,
  },
  {
    sku: 'TRA-LAI-500G',
    name: 'Trà lài lục trà 500g',
    category: 'tra',
    aliases: ['tra lai', 'luc tra'],
    units: [
      {
        unitName: 'gói',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 65_000, wholesale: 72_000, retail: 82_000 },
      },
    ],
    onHand: 200,
  },
  {
    sku: 'TRA-OLONG-500G',
    name: 'Trà ô long rang 500g',
    category: 'tra',
    aliases: ['tra o long', 'olong'],
    units: [
      {
        unitName: 'gói',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 88_000, wholesale: 96_000, retail: 110_000 },
      },
    ],
    onHand: 150,
  },
  {
    sku: 'DUONG-NUOC-5KG',
    name: 'Đường nước bắp 5kg',
    category: 'duong',
    aliases: ['duong nuoc', 'duong bap'],
    units: [
      {
        unitName: 'can',
        baseQty: 1,
        isDefault: true,
        prices: { vip: 95_000, wholesale: 105_000, retail: 118_000 },
      },
    ],
    onHand: 120,
  },
];

const TENANT_A_CUSTOMERS = [
  {
    name: 'Quán Trà Sữa Hoa Mai',
    phone: '0900000001',
    tier: 'vip',
    channelUserId: 'demo-cust-1',
  },
  {
    name: 'Tiệm Nước Góc Phố',
    phone: '0900000002',
    tier: 'wholesale',
    channelUserId: 'demo-cust-2',
  },
  {
    name: 'Quán Cà Phê Mây Chiều',
    phone: '0900000003',
    tier: 'retail',
    channelUserId: 'demo-cust-3',
  },
];

export async function seedTenantA(ownerPool: Pool): Promise<SeedResult> {
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: ownerPool }),
  });

  return db.transaction().execute(async (trx) => {
    const slug = 'minh-an';

    const tenant = await trx
      .insertInto('tenants')
      .values({
        slug,
        name: 'Nguyên Liệu Pha Chế Minh An',
        settings: TENANT_A_SETTINGS,
      })
      .onConflict((oc) =>
        oc.column('slug').doUpdateSet({
          name: 'Nguyên Liệu Pha Chế Minh An',
          settings: TENANT_A_SETTINGS,
        }),
      )
      .returning(['id', 'slug'])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('tenant_webhook_secrets')
      .values({
        tenant_id: tenant.id,
        secret: 'whsec_minh_an_dev_fake_secret',
      })
      .onConflict((oc) => oc.column('tenant_id').doNothing())
      .execute();

    const warehouse = await trx
      .insertInto('warehouses')
      .values({
        tenant_id: tenant.id,
        name: 'Kho Tổng Quận 7',
        is_default: true,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'name']).doUpdateSet({ is_default: true }),
      )
      .returning(['id'])
      .executeTakeFirstOrThrow();

    for (const c of TENANT_A_CUSTOMERS) {
      await trx
        .insertInto('customers')
        .values({
          tenant_id: tenant.id,
          name: c.name,
          phone: c.phone,
          tier: c.tier,
          channel_user_id: c.channelUserId,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'phone']).doUpdateSet({
            name: c.name,
            tier: c.tier,
            channel_user_id: c.channelUserId,
          }),
        )
        .execute();
    }

    const validFrom = new Date('2026-01-01T00:00:00Z');

    for (const item of TENANT_A_PRODUCTS) {
      const product = await trx
        .insertInto('products')
        .values({
          tenant_id: tenant.id,
          sku: item.sku,
          name: item.name,
          name_norm: normalizeVietnamese(item.name),
          category: item.category,
          active: true,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'sku']).doUpdateSet({
            name: item.name,
            name_norm: normalizeVietnamese(item.name),
            category: item.category,
            active: true,
          }),
        )
        .returning(['id'])
        .executeTakeFirstOrThrow();

      for (const alias of item.aliases) {
        const aliasNorm = normalizeVietnamese(alias);
        await trx
          .insertInto('product_aliases')
          .values({
            tenant_id: tenant.id,
            product_id: product.id,
            customer_id: null,
            alias_norm: aliasNorm,
          })
          .onConflict((oc) =>
            oc
              .columns(['tenant_id', 'alias_norm', 'product_id'])
              .where('customer_id', 'is', null)
              .doNothing(),
          )
          .execute();
      }

      for (const u of item.units) {
        const unit = await trx
          .insertInto('product_units')
          .values({
            tenant_id: tenant.id,
            product_id: product.id,
            unit_name: u.unitName,
            base_qty: u.baseQty,
            is_default: u.isDefault,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'product_id', 'unit_name']).doUpdateSet({
              base_qty: u.baseQty,
              is_default: u.isDefault,
            }),
          )
          .returning(['id'])
          .executeTakeFirstOrThrow();

        for (const [tier, priceVnd] of Object.entries(u.prices)) {
          await trx
            .insertInto('price_list')
            .values({
              tenant_id: tenant.id,
              product_unit_id: unit.id,
              tier,
              price_vnd: priceVnd,
              valid_from: validFrom,
            })
            .onConflict((oc) =>
              oc
                .columns(['tenant_id', 'product_unit_id', 'tier', 'valid_from'])
                .doUpdateSet({
                  price_vnd: priceVnd,
                }),
            )
            .execute();
        }
      }

      const insertedInv = await trx
        .insertInto('inventory')
        .values({
          tenant_id: tenant.id,
          product_id: product.id,
          warehouse_id: warehouse.id,
          on_hand: item.onHand,
          reserved: 0,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'product_id', 'warehouse_id']).doNothing(),
        )
        .returning(['product_id'])
        .executeTakeFirst();

      if (insertedInv && item.onHand > 0) {
        await trx
          .insertInto('stock_movements')
          .values({
            tenant_id: tenant.id,
            product_id: product.id,
            warehouse_id: warehouse.id,
            qty: item.onHand,
            type: 'opening',
            order_id: null,
            reason: 'seed',
            actor: 'system:seed',
          })
          .execute();
      }
    }

    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      warehouseId: warehouse.id,
      productCount: TENANT_A_PRODUCTS.length,
      customerCount: TENANT_A_CUSTOMERS.length,
    };
  });
}
