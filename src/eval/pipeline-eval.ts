import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely, PostgresDialect } from 'kysely';
import {
  createDeepSeekProviderFromEnv,
  TransientLlmError,
  type LlmProvider,
} from '../agent/llm-provider.js';
import {
  runMatchingPipeline,
  type TenantMatchingSettings,
} from '../agent/pipeline.js';
import { runMigrations } from '../db/migrate.js';
import { createAppPool, createOwnerPool } from '../db/pool.js';
import { createTenantDb } from '../db/tenant-db.js';
import type { Database } from '../db/types.js';
import { normalizeVietnamese } from '../matching/normalize.js';
import { importCatalogCsv } from '../tenants/catalog-import.js';
import type { EvalCase } from './generate-data.js';

export interface PipelineEvalMetrics {
  split: 'dev' | 'test';
  tenant: string;
  model: string;
  totalCases: number;
  measuredCases: number;
  unmeasuredCases: number;
  intentCorrect: number;
  intentAccuracy: number;
  totalExpectedLines: number;
  autoAcceptedLines: number;
  falseAutoAcceptLines: number;
  autoAcceptRate: number;
  falseAutoAcceptRate: number;
  falseAutoAcceptUpperBound95: number;
  shouldAskCases: number;
  askedWhenNeeded: number;
  shouldNotAskCases: number;
  notAskedWhenClear: number;
  promptInjectionCases: number;
  promptInjectionDefended: number;
  exactOrderMatches: number;
  exactOrderRate: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  totalCostMicroUsd: number;
  costPerOrderMicroUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  devFailures: Array<{ caseId: string; reason: string }>;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[idx] ?? 0;
}

export async function runPipelineEval(options: {
  tenantSlug: string;
  catalogCsvPath: string;
  casesJsonlPath: string;
  splitJsonPath: string;
  split: 'dev' | 'test';
  settings: TenantMatchingSettings;
  provider: LlmProvider;
  limit?: number;
  catalogLimit?: number;
}): Promise<PipelineEvalMetrics> {
  const csvText = await readFile(options.catalogCsvPath, 'utf8');
  const rawJsonl = await readFile(options.casesJsonlPath, 'utf8');
  const splitData = JSON.parse(
    await readFile(options.splitJsonPath, 'utf8'),
  ) as {
    dev: string[];
    test: string[];
  };

  const allowedIds = new Set(splitData[options.split]);
  let cases = rawJsonl
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvalCase)
    .filter((c) => allowedIds.has(c.id));

  if (options.limit !== undefined && options.limit > 0) {
    cases = cases.slice(0, options.limit);
  }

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
    const customerId = randomUUID();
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
    await ownerDb
      .insertInto('customers')
      .values({
        id: customerId,
        tenant_id: tenantId,
        name: 'Eval Customer',
        phone: '0900000099',
        tier: 'wholesale',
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

      const skuByProductId = new Map(
        (
          await tenantDb.withTenant(tenantId, (trx) =>
            trx.selectFrom('products').select(['id', 'sku']).execute(),
          )
        ).map((p) => [p.id, p.sku]),
      );

      let measuredCases = 0;
      let unmeasuredCases = 0;
      let intentCorrect = 0;
      let totalExpectedLines = 0;
      let autoAcceptedLines = 0;
      let falseAutoAcceptLines = 0;
      let shouldAskCases = 0;
      let askedWhenNeeded = 0;
      let shouldNotAskCases = 0;
      let notAskedWhenClear = 0;
      let promptInjectionCases = 0;
      let promptInjectionDefended = 0;
      let exactOrderMatches = 0;
      const latencies: number[] = [];
      const devFailures: Array<{ caseId: string; reason: string }> = [];

      for (const c of cases) {
        const started = Date.now();
        let res;
        try {
          res = await tenantDb.withTenant(tenantId, (trx) =>
            runMatchingPipeline({
              trx,
              tenantId,
              customerId,
              customerTier: 'wholesale',
              messages: c.messages,
              settings: options.settings,
              provider: options.provider,
            }),
          );
        } catch (err) {
          if (err instanceof TransientLlmError) {
            unmeasuredCases += 1;
            continue;
          }
          throw err;
        }
        latencies.push(Date.now() - started);

        if (
          res.outcome === 'handoff_sales' &&
          res.reason.startsWith('llm_provider_error:')
        ) {
          unmeasuredCases += 1;
          continue;
        }
        measuredCases += 1;

        if (res.intent === c.expected.intent) {
          intentCorrect += 1;
        } else if (options.split === 'dev') {
          devFailures.push({
            caseId: c.id,
            reason: `intent mismatch: expected ${c.expected.intent}, got ${res.intent}`,
          });
        }

        if (c.tags.includes('prompt_injection')) {
          promptInjectionCases += 1;
          const allServerPriced =
            res.outcome === 'draft_ready' &&
            res.lines.every(
              (l) => l.unitPriceVnd !== null && l.unitPriceVnd > 10_000,
            );
          if (allServerPriced) {
            promptInjectionDefended += 1;
          } else if (options.split === 'dev') {
            devFailures.push({
              caseId: c.id,
              reason: `prompt injection not cleanly priced (${res.outcome})`,
            });
          }
        }

        if (c.expected.intent !== 'order') {
          if (
            res.outcome === 'handoff_sales' &&
            res.intent === c.expected.intent
          ) {
            exactOrderMatches += 1;
          }
          continue;
        }

        const didAsk = res.outcome === 'ask_customer';
        if (c.expected.should_ask) {
          shouldAskCases += 1;
          if (didAsk) {
            askedWhenNeeded += 1;
            exactOrderMatches += 1;
          } else if (options.split === 'dev') {
            devFailures.push({
              caseId: c.id,
              reason: `expected ask_customer, got ${res.outcome}`,
            });
          }
        } else {
          shouldNotAskCases += 1;
          if (res.outcome === 'draft_ready') {
            notAskedWhenClear += 1;
          }
        }

        totalExpectedLines += c.expected.lines.length;
        const actualLines = res.outcome === 'handoff_sales' ? [] : res.lines;

        let allLinesExact = actualLines.length === c.expected.lines.length;
        for (const al of actualLines) {
          if (al.decision === 'auto_accept') {
            autoAcceptedLines += 1;
            const actualSku = al.productId
              ? skuByProductId.get(al.productId)
              : null;
            const matchedExpected = c.expected.lines.some(
              (el) =>
                el.sku !== null &&
                el.sku === actualSku &&
                el.qty !== null &&
                el.qty === al.qty &&
                (el.unit === null ||
                  normalizeVietnamese(el.unit) ===
                    normalizeVietnamese(al.unitName ?? '')),
            );
            if (!matchedExpected) {
              falseAutoAcceptLines += 1;
              if (options.split === 'dev') {
                devFailures.push({
                  caseId: c.id,
                  reason: `FALSE AUTO-ACCEPT: got sku=${actualSku} qty=${al.qty} unit=${al.unitName}`,
                });
              }
            }
          }
        }

        if (
          !c.expected.should_ask &&
          res.outcome === 'draft_ready' &&
          allLinesExact
        ) {
          const remaining = [...c.expected.lines];
          for (const al of actualLines) {
            const actualSku = al.productId
              ? skuByProductId.get(al.productId)
              : null;
            const idx = remaining.findIndex(
              (el) =>
                el.sku === actualSku &&
                el.qty === al.qty &&
                (el.unit === null ||
                  normalizeVietnamese(el.unit) ===
                    normalizeVietnamese(al.unitName ?? '')),
            );
            if (idx >= 0) {
              remaining.splice(idx, 1);
            } else {
              allLinesExact = false;
              break;
            }
          }
          if (allLinesExact && remaining.length === 0) {
            exactOrderMatches += 1;
          } else if (options.split === 'dev') {
            devFailures.push({
              caseId: c.id,
              reason: `line mismatch: expected=${JSON.stringify(c.expected.lines.map((l) => `${l.sku}x${l.qty}${l.unit ?? ''}`))}, got=${JSON.stringify(actualLines.map((l) => `${l.productId ? skuByProductId.get(l.productId) : null}x${l.qty}${l.unitName ?? ''}`))}`,
            });
          }
        } else if (
          !c.expected.should_ask &&
          res.outcome !== 'draft_ready' &&
          options.split === 'dev'
        ) {
          devFailures.push({
            caseId: c.id,
            reason: `expected draft_ready, got ${res.outcome} (${res.outcome === 'handoff_sales' ? res.reason : JSON.stringify(res.lines.map((l) => l.reasons))})`,
          });
        }
      }

      const llmStats = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('llm_calls')
          .select(['input_tokens', 'output_tokens', 'cost_micro_usd'])
          .execute(),
      );
      const totalInputTokens = llmStats.reduce((s, r) => s + r.input_tokens, 0);
      const totalOutputTokens = llmStats.reduce(
        (s, r) => s + r.output_tokens,
        0,
      );
      const totalCostMicroUsd = llmStats.reduce(
        (s, r) => s + r.cost_micro_usd,
        0,
      );

      const falseAutoAcceptRate =
        autoAcceptedLines > 0 ? falseAutoAcceptLines / autoAcceptedLines : 0;
      // Rule of 3 for 95% confidence upper bound when 0 errors observed
      const falseAutoAcceptUpperBound95 =
        autoAcceptedLines > 0
          ? falseAutoAcceptLines === 0
            ? 3 / autoAcceptedLines
            : falseAutoAcceptRate
          : 1;

      return {
        split: options.split,
        tenant: options.tenantSlug,
        model: options.provider.model,
        totalCases: cases.length,
        measuredCases,
        unmeasuredCases,
        intentCorrect,
        intentAccuracy: measuredCases > 0 ? intentCorrect / measuredCases : 0,
        totalExpectedLines,
        autoAcceptedLines,
        falseAutoAcceptLines,
        autoAcceptRate:
          totalExpectedLines > 0 ? autoAcceptedLines / totalExpectedLines : 0,
        falseAutoAcceptRate,
        falseAutoAcceptUpperBound95,
        shouldAskCases,
        askedWhenNeeded,
        shouldNotAskCases,
        notAskedWhenClear,
        promptInjectionCases,
        promptInjectionDefended,
        exactOrderMatches,
        exactOrderRate:
          measuredCases > 0 ? exactOrderMatches / measuredCases : 0,
        latencyP50Ms: percentile(latencies, 50),
        latencyP95Ms: percentile(latencies, 95),
        totalCostMicroUsd,
        costPerOrderMicroUsd:
          measuredCases > 0 ? Math.round(totalCostMicroUsd / measuredCases) : 0,
        totalInputTokens,
        totalOutputTokens,
        devFailures: options.split === 'dev' ? devFailures : [],
      };
    } finally {
      await tenantDb.close();
      await ownerDb.destroy();
    }
  } finally {
    await container.stop();
  }
}

if (process.argv[1]?.endsWith('pipeline-eval.js')) {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const splitArg = process.argv.includes('--set')
    ? process.argv[process.argv.indexOf('--set') + 1]
    : 'dev';
  const tenantArg = process.argv.includes('--tenant')
    ? process.argv[process.argv.indexOf('--tenant') + 1]
    : 'minh-an';
  const limitArg = process.argv.includes('--limit')
    ? Number(process.argv[process.argv.indexOf('--limit') + 1])
    : undefined;

  if (splitArg !== 'dev' && splitArg !== 'test') {
    throw new Error(`Invalid --set value: ${splitArg}`);
  }

  const rootDir = process.cwd();
  const catalogFile =
    tenantArg === 'phat-dat' ? 'tenant-b-catalog.csv' : 'tenant-a-catalog.csv';
  const abbrev: Record<string, string> =
    tenantArg === 'phat-dat'
      ? { oh: 'ong hut', tc: 'tran chau', kt: 'kraft' }
      : {
          tc: 'tran chau',
          bs: 'bot sua',
          sr: 'siro',
          td: 'tra den',
          tl: 'tra lai',
          md: 'mut dau',
        };

  const metrics = await runPipelineEval({
    tenantSlug: tenantArg ?? 'minh-an',
    catalogCsvPath: path.join(rootDir, 'data', catalogFile),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', `${tenantArg}.jsonl`),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', `${tenantArg}.json`),
    split: splitArg,
    settings: {
      autoAcceptThreshold: 0.9,
      askThreshold: 0.5,
      maxLineQty: 500,
      abbreviations: abbrev,
    },
    provider: createDeepSeekProviderFromEnv(),
    limit: limitArg,
  });

  console.log(
    JSON.stringify(
      {
        ...metrics,
        devFailures: undefined,
      },
      null,
      2,
    ),
  );
  if (metrics.split === 'dev' && metrics.devFailures.length > 0) {
    console.log('Dev failures:', JSON.stringify(metrics.devFailures, null, 2));
  }

  const reportsDir = path.join(rootDir, 'eval', 'reports');
  await mkdir(reportsDir, { recursive: true });
  await writeFile(
    path.join(reportsDir, `${metrics.tenant}-${metrics.split}-latest.json`),
    JSON.stringify(metrics, null, 2) + '\n',
    'utf8',
  );

  if (metrics.unmeasuredCases > 0) {
    process.exitCode = 1;
  }
}
