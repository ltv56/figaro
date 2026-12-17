import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely, PostgresDialect } from 'kysely';
import { runMigrations } from '../db/migrate.js';
import { createAppPool, createOwnerPool } from '../db/pool.js';
import { createTenantDb } from '../db/tenant-db.js';
import type { Database } from '../db/types.js';
import { searchProducts } from '../matching/search.js';
import { importCatalogCsv } from '../tenants/catalog-import.js';
import type { EvalCase } from './generate-data.js';

const TENANT_A_ABBREV: Record<string, string> = {
  tc: 'tran chau',
  bs: 'bot sua',
  sr: 'siro',
  td: 'tra den',
  tl: 'tra lai',
  md: 'mut dau',
  vs: 'voi',
  ko: 'khong',
};

export interface SearchEvalSummary {
  split: 'dev' | 'test';
  catalogSize: number;
  evaluatedLines: number;
  hitsAt10: number;
  hitsAt1: number;
  recallAt10: number;
  recallAt1: number;
  misses: Array<{
    caseId: string;
    query: string;
    expectedSku: string;
    top3Skus: string[];
  }>;
}

export async function runSearchEval(options: {
  rootDir: string;
  tenantSlug: string;
  catalogCsvPath: string;
  casesJsonlPath: string;
  splitJsonPath: string;
  split: 'dev' | 'test';
  abbreviations?: Record<string, string>;
}): Promise<SearchEvalSummary> {
  const csvText = await readFile(options.catalogCsvPath, 'utf8');
  const rawJsonl = await readFile(options.casesJsonlPath, 'utf8');
  const splitData = JSON.parse(
    await readFile(options.splitJsonPath, 'utf8'),
  ) as {
    dev: string[];
    test: string[];
  };

  const allowedIds = new Set(splitData[options.split]);
  const cases = rawJsonl
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvalCase)
    .filter((c) => allowedIds.has(c.id));

  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
  const ownerPool = createOwnerPool(container.getConnectionUri());

  try {
    await runMigrations(ownerPool, { appPassword });
    const ownerDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: ownerPool }),
    });

    const tenantId = randomUUID();
    const warehouseId = randomUUID();
    await ownerDb
      .insertInto('tenants')
      .values({
        id: tenantId,
        slug: options.tenantSlug,
        name: options.tenantSlug,
      })
      .execute();
    await ownerDb
      .insertInto('warehouses')
      .values({
        id: warehouseId,
        tenant_id: tenantId,
        name: 'Main WH',
        is_default: true,
      })
      .execute();

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const tenantDb = createTenantDb(createAppPool(url.toString(), { max: 4 }));

    try {
      const imported = await tenantDb.withTenant(tenantId, (trx) =>
        importCatalogCsv(trx, { tenantId, warehouseId, csvText }),
      );
      if (!imported.ok) {
        throw new Error(
          `CSV import failed: ${JSON.stringify(imported.errors.slice(0, 5))}`,
        );
      }

      const validSkus = new Set(
        (
          await tenantDb.withTenant(tenantId, (trx) =>
            trx.selectFrom('products').select(['sku']).execute(),
          )
        ).map((r) => r.sku),
      );

      let evaluatedLines = 0;
      let hitsAt10 = 0;
      let hitsAt1 = 0;
      const misses: SearchEvalSummary['misses'] = [];

      await tenantDb.withTenant(tenantId, async (trx) => {
        for (const c of cases) {
          for (const line of c.expected.lines) {
            if (!line.sku || !validSkus.has(line.sku)) continue;
            evaluatedLines += 1;

            const candidates = await searchProducts(trx, {
              tenantId,
              query: line.query,
              abbreviations: options.abbreviations ?? TENANT_A_ABBREV,
              limit: 10,
            });
            const skus = candidates.map((cand) => cand.sku);
            if (skus.includes(line.sku)) {
              hitsAt10 += 1;
              if (skus[0] === line.sku) hitsAt1 += 1;
            } else if (options.split === 'dev') {
              // Never print individual test cases (hard-parts.md Section 6)
              misses.push({
                caseId: c.id,
                query: line.query,
                expectedSku: line.sku,
                top3Skus: skus.slice(0, 3),
              });
            }
          }
        }
      });

      return {
        split: options.split,
        catalogSize: imported.productsUpserted,
        evaluatedLines,
        hitsAt10,
        hitsAt1,
        recallAt10: evaluatedLines > 0 ? hitsAt10 / evaluatedLines : 0,
        recallAt1: evaluatedLines > 0 ? hitsAt1 / evaluatedLines : 0,
        misses,
      };
    } finally {
      await tenantDb.close();
      await ownerDb.destroy();
    }
  } finally {
    await container.stop();
  }
}

if (process.argv[1]?.endsWith('search-eval.js')) {
  const splitArg = process.argv.includes('--set')
    ? process.argv[process.argv.indexOf('--set') + 1]
    : 'dev';
  if (splitArg !== 'dev' && splitArg !== 'test') {
    throw new Error(`Invalid --set value: ${splitArg}`);
  }
  const rootDir = process.cwd();
  const summary = await runSearchEval({
    rootDir,
    tenantSlug: 'minh-an',
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'minh-an.jsonl'),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', 'minh-an.json'),
    split: splitArg,
  });
  console.log(
    `[search-eval:${summary.split}] catalog=${summary.catalogSize} lines=${summary.evaluatedLines} recall@1=${(summary.recallAt1 * 100).toFixed(1)}% (${summary.hitsAt1}/${summary.evaluatedLines}) recall@10=${(summary.recallAt10 * 100).toFixed(1)}% (${summary.hitsAt10}/${summary.evaluatedLines})`,
  );
  if (summary.split === 'dev' && summary.misses.length > 0) {
    console.log('Dev misses:', JSON.stringify(summary.misses, null, 2));
  }
}
