import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types.js';
import { isValidAlias, normalizeVietnamese } from '../matching/normalize.js';

export interface CsvImportError {
  row: number;
  field: string;
  message: string;
}

export type CsvImportResult =
  | {
      ok: true;
      productsUpserted: number;
      unitsUpserted: number;
      pricesUpserted: number;
      aliasesUpserted: number;
    }
  | {
      ok: false;
      errors: CsvImportError[];
    };

const REQUIRED_HEADERS = [
  'sku',
  'name',
  'category',
  'unit_name',
  'base_qty',
  'is_default',
  'tier',
  'price_vnd',
  'on_hand',
  'aliases',
] as const;

const CsvRowSchema = z.object({
  sku: z.string().trim().min(1, 'sku is required'),
  name: z.string().trim().min(1, 'name is required'),
  category: z.string().trim().default(''),
  unit_name: z.string().trim().min(1, 'unit_name is required'),
  base_qty: z
    .string()
    .trim()
    .regex(/^\d+$/, 'base_qty must be a positive integer')
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n > 0, 'base_qty must be > 0'),
  is_default: z
    .string()
    .trim()
    .toLowerCase()
    .refine(
      (v) => v === 'true' || v === 'false' || v === '1' || v === '0',
      'must be boolean',
    )
    .transform((v) => v === 'true' || v === '1'),
  tier: z.string().trim().min(1, 'tier is required'),
  price_vnd: z
    .string()
    .trim()
    .regex(/^\d+$/, 'price_vnd must be a non-negative integer')
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n >= 0, 'price_vnd must be >= 0'),
  on_hand: z
    .string()
    .trim()
    .regex(/^\d+$/, 'on_hand must be a non-negative integer')
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n >= 0, 'on_hand must be >= 0'),
  aliases: z.string().default(''),
});

type ParsedRow = z.infer<typeof CsvRowSchema>;

function parseCsvLines(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim().length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

export async function importCatalogCsv(
  trx: Transaction<Database>,
  input: {
    tenantId: string;
    warehouseId: string;
    csvText: string;
    validFrom?: Date;
  },
): Promise<CsvImportResult> {
  const rawRows = parseCsvLines(input.csvText);
  if (rawRows.length < 2) {
    return {
      ok: false,
      errors: [
        {
          row: 1,
          field: 'csv',
          message: 'CSV must have a header and at least one row',
        },
      ],
    };
  }

  const headers = rawRows[0]!.map((h) => h.trim().toLowerCase());
  const headerIndex = new Map(headers.map((h, idx) => [h, idx]));
  const missingHeaders = REQUIRED_HEADERS.filter((h) => !headerIndex.has(h));
  if (missingHeaders.length > 0) {
    return {
      ok: false,
      errors: missingHeaders.map((h) => ({
        row: 1,
        field: h,
        message: `Missing required column: ${h}`,
      })),
    };
  }

  const errors: CsvImportError[] = [];
  const parsed: Array<{ rowNum: number; data: ParsedRow }> = [];
  const unitBaseQtySeen = new Map<string, number>();

  for (let i = 1; i < rawRows.length; i++) {
    const raw = rawRows[i]!;
    const rowNum = i + 1;
    const obj: Record<string, string> = {};
    for (const h of REQUIRED_HEADERS) {
      const idx = headerIndex.get(h)!;
      obj[h] = raw[idx] ?? '';
    }

    const res = CsvRowSchema.safeParse(obj);
    if (!res.success) {
      for (const issue of res.error.issues) {
        errors.push({
          row: rowNum,
          field: issue.path.join('.') || 'row',
          message: issue.message,
        });
      }
      continue;
    }

    const unitKey = `${res.data.sku}::${res.data.unit_name}`;
    const prevBase = unitBaseQtySeen.get(unitKey);
    if (prevBase !== undefined && prevBase !== res.data.base_qty) {
      errors.push({
        row: rowNum,
        field: 'base_qty',
        message: `Conflicting base_qty for ${res.data.sku} (${res.data.unit_name})`,
      });
      continue;
    }
    unitBaseQtySeen.set(unitKey, res.data.base_qty);
    parsed.push({ rowNum, data: res.data });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const skusInCsv = [...new Set(parsed.map((p) => p.data.sku))];

  // A missing row cannot be locked, so create it empty for products that already exist
  const missingInv =
    skusInCsv.length > 0
      ? await trx
          .selectFrom('products')
          .leftJoin('inventory', (join) =>
            join
              .onRef('inventory.product_id', '=', 'products.id')
              .on('inventory.warehouse_id', '=', input.warehouseId),
          )
          .select(['products.id'])
          .where('products.sku', 'in', skusInCsv)
          .where('inventory.product_id', 'is', null)
          .orderBy('products.id', 'asc')
          .execute()
      : [];
  if (missingInv.length > 0) {
    await trx
      .insertInto('inventory')
      .values(
        missingInv.map((p) => ({
          tenant_id: input.tenantId,
          product_id: p.id,
          warehouse_id: input.warehouseId,
          on_hand: 0,
          reserved: 0,
        })),
      )
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'product_id', 'warehouse_id']).doNothing(),
      )
      .execute();
  }

  // Lock stock until commit: the ledger delta below is only right if on_hand cannot move.
  // Same lock order as approvals (product_id ASC).
  const existingInvRows =
    skusInCsv.length > 0
      ? await trx
          .selectFrom('products')
          .innerJoin('inventory', 'inventory.product_id', 'products.id')
          .select(['products.sku', 'inventory.on_hand', 'inventory.reserved'])
          .where('products.sku', 'in', skusInCsv)
          .where('inventory.warehouse_id', '=', input.warehouseId)
          .orderBy('inventory.product_id', 'asc')
          .forUpdate('inventory')
          .execute()
      : [];
  // Check on_hand >= reserved here to return row errors (400) instead of a CHECK failure (500)
  const reservedBySku = new Map(
    existingInvRows.map((r) => [r.sku, r.reserved]),
  );
  const onHandBySku = new Map(existingInvRows.map((r) => [r.sku, r.on_hand]));
  for (const { rowNum, data } of parsed) {
    const reserved = reservedBySku.get(data.sku) ?? 0;
    if (data.on_hand < reserved) {
      errors.push({
        row: rowNum,
        field: 'on_hand',
        message: `on_hand (${data.on_hand}) cannot be lower than currently reserved stock (${reserved}) for ${data.sku}`,
      });
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const baseValidFrom = input.validFrom ?? new Date();
  const productIdBySku = new Map<string, string>();
  const unitIdByKey = new Map<string, string>();
  const aliasSeen = new Set<string>();
  const inventorySeen = new Set<string>();
  let pricesUpserted = 0;

  for (const { data } of parsed) {
    let productId = productIdBySku.get(data.sku);
    if (!productId) {
      const product = await trx
        .insertInto('products')
        .values({
          tenant_id: input.tenantId,
          sku: data.sku,
          name: data.name,
          name_norm: normalizeVietnamese(data.name),
          category: data.category || null,
          active: true,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'sku']).doUpdateSet({
            name: data.name,
            name_norm: normalizeVietnamese(data.name),
            category: data.category || null,
            active: true,
          }),
        )
        .returning(['id'])
        .executeTakeFirstOrThrow();
      productId = product.id;
      productIdBySku.set(data.sku, productId);
    }

    if (!inventorySeen.has(productId)) {
      const prevOnHand = onHandBySku.get(data.sku);
      const delta = data.on_hand - (prevOnHand ?? 0);
      await trx
        .insertInto('inventory')
        .values({
          tenant_id: input.tenantId,
          product_id: productId,
          warehouse_id: input.warehouseId,
          on_hand: data.on_hand,
          reserved: 0,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'product_id', 'warehouse_id']).doUpdateSet({
            on_hand: data.on_hand,
          }),
        )
        .execute();
      if (delta !== 0) {
        await trx
          .insertInto('stock_movements')
          .values({
            tenant_id: input.tenantId,
            product_id: productId,
            warehouse_id: input.warehouseId,
            qty: delta,
            type: prevOnHand === undefined ? 'opening' : 'adjust',
            order_id: null,
            reason: 'catalog_import',
            actor: 'system:catalog_import',
          })
          .execute();
      }
      inventorySeen.add(productId);
    }

    if (data.aliases.trim().length > 0) {
      for (const rawAlias of data.aliases.split('|')) {
        const aliasNorm = normalizeVietnamese(rawAlias);
        if (!isValidAlias(aliasNorm)) continue;
        const aliasKey = `${productId}::${aliasNorm}`;
        if (aliasSeen.has(aliasKey)) continue;

        await trx
          .insertInto('product_aliases')
          .values({
            tenant_id: input.tenantId,
            product_id: productId,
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
        aliasSeen.add(aliasKey);
      }
    }

    const unitKey = `${productId}::${data.unit_name}`;
    let unitId = unitIdByKey.get(unitKey);
    if (!unitId) {
      const unit = await trx
        .insertInto('product_units')
        .values({
          tenant_id: input.tenantId,
          product_id: productId,
          unit_name: data.unit_name,
          base_qty: data.base_qty,
          is_default: data.is_default,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'product_id', 'unit_name']).doUpdateSet({
            base_qty: data.base_qty,
            is_default: data.is_default,
          }),
        )
        .returning(['id'])
        .executeTakeFirstOrThrow();
      unitId = unit.id;
      unitIdByKey.set(unitKey, unitId);
    }

    // Append new price_list entry only when price actually changes, preserving history and ensuring latest effective date wins
    const latestPrice = await trx
      .selectFrom('price_list')
      .select(['price_vnd', 'valid_from'])
      .where('product_unit_id', '=', unitId)
      .where('tier', '=', data.tier)
      .orderBy('valid_from', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (latestPrice && latestPrice.price_vnd === data.price_vnd) {
      pricesUpserted += 1;
      continue;
    }

    const effectiveValidFrom =
      !input.validFrom &&
      latestPrice &&
      latestPrice.valid_from.getTime() >= baseValidFrom.getTime()
        ? new Date(latestPrice.valid_from.getTime() + 1)
        : baseValidFrom;

    await trx
      .insertInto('price_list')
      .values({
        tenant_id: input.tenantId,
        product_unit_id: unitId,
        tier: data.tier,
        price_vnd: data.price_vnd,
        valid_from: effectiveValidFrom,
      })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'product_unit_id', 'tier', 'valid_from'])
          .doUpdateSet({
            price_vnd: data.price_vnd,
          }),
      )
      .execute();
    pricesUpserted += 1;
  }

  return {
    ok: true,
    productsUpserted: productIdBySku.size,
    unitsUpserted: unitIdByKey.size,
    pricesUpserted,
    aliasesUpserted: aliasSeen.size,
  };
}
