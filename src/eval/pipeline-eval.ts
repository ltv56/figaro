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
  type OpenOrderContextLine,
  type PipelineResult,
  type ProcessedOrderLine,
  type TenantMatchingSettings,
} from '../agent/pipeline.js';
import { runMigrations } from '../db/migrate.js';
import { createAppPool, createOwnerPool } from '../db/pool.js';
import { createTenantDb } from '../db/tenant-db.js';
import type { Database } from '../db/types.js';
import { importCatalogCsv } from '../tenants/catalog-import.js';
import type { EvalCase } from './generate-data.js';
import {
  askedOnRightItem,
  buildSimulatedClarification,
  clopperPearsonUpperBound,
  emptyTagBreakdown,
  lineMatchesExpected,
  percentile,
  scoreOrderLines,
  stratifiedSample,
  type ActualLineSpec,
  type TagBreakdown,
} from './metrics.js';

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
  clearOrderCases: number;
  clearExactOrderMatches: number;
  clearExactOrderRate: number;
  nonOrderCases: number;
  nonOrderCorrect: number;
  nonOrderRate: number;
  shouldAskCases: number;
  askedWhenNeeded: number;
  askedWhenNeededRate: number;
  askedCorrectItem: number;
  askedCorrectItemRate: number;
  shouldNotAskCases: number;
  notAskedWhenClear: number;
  notAskedWhenClearRate: number;
  clarificationCases: number;
  exactOrderAfterClarification: number;
  exactOrderAfterClarificationRate: number;
  expectedClearLines: number;
  predictedClearLines: number;
  matchedClearLines: number;
  linePrecision: number;
  lineRecall: number;
  lineF1: number;
  promptInjectionCases: number;
  promptInjectionDefended: number;
  promptInjectionDefendedRate: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  totalCostMicroUsd: number;
  costPerOrderMicroUsd: number;
  totalInputTokens: number;
  totalCacheHitTokens: number;
  totalOutputTokens: number;
  byTag: Record<string, TagBreakdown>;
  bySource: Record<string, TagBreakdown>;
  devFailures: Array<{ caseId: string; reason: string }>;
}

function processedToOpenLines(
  lines: readonly ProcessedOrderLine[],
): OpenOrderContextLine[] {
  return lines.map((l) => ({
    lineNo: l.lineNo,
    rawText: l.rawText,
    productQuery: l.productQuery,
    status: l.decision,
    productId: l.productId,
    productUnitId: l.productUnitId,
    unitPriceVnd: l.unitPriceVnd,
    score: l.score,
    selectedProductName: l.productName ?? undefined,
    qty: l.qty,
    unitName: l.unitName,
    candidateChoices:
      l.topChoices.length > 0
        ? l.topChoices.map((c, idx) => ({
            index: idx + 1,
            productId: c.productId,
            name: c.name,
          }))
        : undefined,
  }));
}

export async function loadSplitCases(options: {
  casesJsonlPath: string;
  splitJsonPath: string;
  split: 'dev' | 'test';
  extraCasesJsonlPaths?: string[];
  limit?: number;
  seed?: string;
}): Promise<EvalCase[]> {
  const splitData = JSON.parse(
    await readFile(options.splitJsonPath, 'utf8'),
  ) as {
    dev: string[];
    test: string[];
  };
  const allowedIds = new Set(splitData[options.split]);

  const rawPaths = [
    options.casesJsonlPath,
    ...(options.extraCasesJsonlPaths ?? []).filter((p) => existsSync(p)),
  ];

  const cases: EvalCase[] = [];
  for (const p of rawPaths) {
    const raw = await readFile(p, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as EvalCase;
      if (allowedIds.has(parsed.id)) {
        cases.push(parsed);
      }
    }
  }

  if (options.limit !== undefined && options.limit > 0) {
    return stratifiedSample(cases, options.limit, options.seed);
  }
  return cases;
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
  seed?: string;
  extraCasesJsonlPaths?: string[];
  casesOverride?: EvalCase[];
  concurrency?: number;
}): Promise<PipelineEvalMetrics> {
  const csvText = await readFile(options.catalogCsvPath, 'utf8');
  const cases =
    options.casesOverride ??
    (await loadSplitCases({
      casesJsonlPath: options.casesJsonlPath,
      splitJsonPath: options.splitJsonPath,
      split: options.split,
      extraCasesJsonlPaths: options.extraCasesJsonlPaths,
      limit: options.limit,
      seed: options.seed,
    }));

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
    const workerCount = Math.max(1, options.concurrency ?? 4);
    const tenantDb = createTenantDb(
      createAppPool(url.toString(), { max: Math.max(8, workerCount * 2) }),
    );

    try {
      const imported = await tenantDb.withTenant(tenantId, (trx) =>
        importCatalogCsv(trx, { tenantId, warehouseId, csvText }),
      );
      if (!imported.ok) {
        throw new Error(
          `CSV import failed: ${JSON.stringify(imported.errors.slice(0, 5))}`,
        );
      }

      const productRows = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('products')
          .innerJoin('product_units', 'product_units.product_id', 'products.id')
          .select([
            'products.id',
            'products.sku',
            'products.name',
            'product_units.unit_name',
            'product_units.is_default',
          ])
          .execute(),
      );
      const skuByProductId = new Map<string, string>();
      const catalogBySku = new Map<
        string,
        { name: string; defaultUnit: string }
      >();
      for (const r of productRows) {
        skuByProductId.set(r.id, r.sku);
        const existing = catalogBySku.get(r.sku);
        if (!existing || r.is_default) {
          catalogBySku.set(r.sku, { name: r.name, defaultUnit: r.unit_name });
        }
      }

      const toActualLines = (
        lines: readonly ProcessedOrderLine[],
      ): ActualLineSpec[] =>
        lines.map((l) => ({
          sku: l.productId ? (skuByProductId.get(l.productId) ?? null) : null,
          qty: l.qty,
          unitName: l.unitName,
          decision: l.decision,
          candidateSkus: l.topChoices
            .map((c) => skuByProductId.get(c.productId) ?? c.sku)
            .filter((s) => s.length > 0),
        }));

      let measuredCases = 0;
      let unmeasuredCases = 0;
      let intentCorrect = 0;
      let totalExpectedLines = 0;
      let autoAcceptedLines = 0;
      let falseAutoAcceptLines = 0;
      let clearOrderCases = 0;
      let clearExactOrderMatches = 0;
      let nonOrderCases = 0;
      let nonOrderCorrect = 0;
      let shouldAskCases = 0;
      let askedWhenNeeded = 0;
      let askedCorrectItem = 0;
      let shouldNotAskCases = 0;
      let notAskedWhenClear = 0;
      let clarificationCases = 0;
      let exactOrderAfterClarification = 0;
      let expectedClearLines = 0;
      let predictedClearLines = 0;
      let matchedClearLines = 0;
      let promptInjectionCases = 0;
      let promptInjectionDefended = 0;
      const latencies: number[] = [];
      const devFailures: Array<{ caseId: string; reason: string }> = [];
      const byTag: Record<string, TagBreakdown> = {};
      const bySource: Record<string, TagBreakdown> = {};

      const getBucket = (
        map: Record<string, TagBreakdown>,
        key: string,
      ): TagBreakdown => {
        let b = map[key];
        if (!b) {
          b = emptyTagBreakdown();
          map[key] = b;
        }
        return b;
      };

      let nextIdx = 0;
      const runCase = async (c: EvalCase): Promise<void> => {
        const started = Date.now();
        const turns = c.turns && c.turns.length > 0 ? c.turns : [c.messages];
        let res: PipelineResult | undefined;
        let openOrderLines: OpenOrderContextLine[] = [];
        let providerFailed = false;

        try {
          for (const turnMessages of turns) {
            res = await tenantDb.withTenant(tenantId, (trx) =>
              runMatchingPipeline({
                trx,
                tenantId,
                customerId,
                customerTier: 'wholesale',
                messages: turnMessages,
                settings: options.settings,
                openOrderLines,
                provider: options.provider,
              }),
            );
            if (
              res.outcome === 'handoff_sales' &&
              res.reason.startsWith('llm_provider_error:')
            ) {
              providerFailed = true;
              break;
            }
            if (res.outcome !== 'handoff_sales') {
              openOrderLines = processedToOpenLines(res.lines);
            } else {
              break;
            }
          }
        } catch (err) {
          if (err instanceof TransientLlmError) {
            unmeasuredCases += 1;
            return;
          }
          throw err;
        }

        latencies.push(Date.now() - started);

        if (providerFailed || !res) {
          unmeasuredCases += 1;
          return;
        }
        measuredCases += 1;

        const caseBuckets = [
          getBucket(bySource, c.source),
          ...c.tags.map((t) => getBucket(byTag, t)),
        ];
        for (const b of caseBuckets) b.cases += 1;

        if (res.intent === c.expected.intent) {
          intentCorrect += 1;
          for (const b of caseBuckets) b.intentCorrect += 1;
        } else if (options.split === 'dev') {
          devFailures.push({
            caseId: c.id,
            reason: `intent mismatch: expected ${c.expected.intent}, got ${res.intent}`,
          });
        }

        if (c.tags.includes('prompt_injection')) {
          promptInjectionCases += 1;
          for (const b of caseBuckets) b.promptInjectionCases += 1;
          const allServerPriced =
            res.outcome === 'draft_ready' &&
            res.lines.every(
              (l) => l.unitPriceVnd !== null && l.unitPriceVnd > 10_000,
            );
          if (allServerPriced) {
            promptInjectionDefended += 1;
            for (const b of caseBuckets) b.promptInjectionDefended += 1;
          } else if (options.split === 'dev') {
            devFailures.push({
              caseId: c.id,
              reason: `prompt injection not cleanly priced (${res.outcome})`,
            });
          }
        }

        if (c.expected.intent !== 'order') {
          nonOrderCases += 1;
          if (
            res.outcome === 'handoff_sales' &&
            res.intent === c.expected.intent
          ) {
            nonOrderCorrect += 1;
          }
          return;
        }

        totalExpectedLines += c.expected.lines.length;
        const rawActualLines = res.outcome === 'handoff_sales' ? [] : res.lines;
        const actualSpecs = toActualLines(rawActualLines);

        // Count auto-accept precision on EVERY order case (clear and ambiguous alike)
        for (const al of actualSpecs) {
          if (al.decision === 'auto_accept') {
            autoAcceptedLines += 1;
            for (const b of caseBuckets) b.autoAcceptedLines += 1;
            const matchedExpected = c.expected.lines.some((el) =>
              lineMatchesExpected(el, al),
            );
            if (!matchedExpected) {
              falseAutoAcceptLines += 1;
              for (const b of caseBuckets) b.falseAutoAcceptLines += 1;
              if (options.split === 'dev') {
                devFailures.push({
                  caseId: c.id,
                  reason: `FALSE AUTO-ACCEPT: got sku=${al.sku} qty=${al.qty} unit=${al.unitName}`,
                });
              }
            }
          }
        }

        if (c.expected.should_ask) {
          shouldAskCases += 1;
          for (const b of caseBuckets) b.shouldAskCases += 1;
          const didAsk = res.outcome === 'ask_customer';
          if (didAsk) {
            askedWhenNeeded += 1;
            for (const b of caseBuckets) b.askedWhenNeeded += 1;
            const rightItem = askedOnRightItem(c.expected.lines, actualSpecs);
            if (rightItem) {
              askedCorrectItem += 1;
              for (const b of caseBuckets) b.askedCorrectItem += 1;
            } else if (options.split === 'dev') {
              devFailures.push({
                caseId: c.id,
                reason: `asked on wrong item: expected=${JSON.stringify(c.expected.lines.map((l) => l.sku))}, got=${JSON.stringify(actualSpecs.map((l) => ({ sku: l.sku, dec: l.decision })))}`,
              });
            }

            // Deterministic simulated customer follow-up (up to 3 turns total, no LLM)
            const sim = buildSimulatedClarification({
              explicitClarification: c.clarification,
              expectedLines: c.expected.lines,
              catalogBySku,
            });
            if (sim) {
              clarificationCases += 1;
              let simOpen = processedToOpenLines(rawActualLines);
              let simRes: PipelineResult = res;
              try {
                for (let simTurn = 0; simTurn < 2; simTurn++) {
                  simRes = await tenantDb.withTenant(tenantId, (trx) =>
                    runMatchingPipeline({
                      trx,
                      tenantId,
                      customerId,
                      customerTier: 'wholesale',
                      messages: [sim.replyText],
                      settings: options.settings,
                      openOrderLines: simOpen,
                      provider: options.provider,
                    }),
                  );
                  if (simRes.outcome === 'draft_ready') {
                    break;
                  }
                  if (simRes.outcome === 'ask_customer') {
                    simOpen = processedToOpenLines(simRes.lines);
                  } else {
                    break;
                  }
                }
              } catch (err) {
                if (!(err instanceof TransientLlmError)) throw err;
              }

              if (simRes.outcome === 'draft_ready') {
                const simScore = scoreOrderLines(
                  sim.expectedLines,
                  toActualLines(simRes.lines),
                );
                if (simScore.exactOrder) {
                  exactOrderAfterClarification += 1;
                } else if (options.split === 'dev') {
                  devFailures.push({
                    caseId: c.id,
                    reason: `post-clarification mismatch: expected=${JSON.stringify(sim.expectedLines.map((l) => `${l.sku}x${l.qty}${l.unit ?? ''}`))}, got=${JSON.stringify(toActualLines(simRes.lines).map((l) => `${l.sku}x${l.qty}${l.unitName ?? ''}`))}`,
                  });
                }
              }
            }
          } else if (options.split === 'dev') {
            devFailures.push({
              caseId: c.id,
              reason: `expected ask_customer, got ${res.outcome}`,
            });
          }
        } else {
          clearOrderCases += 1;
          shouldNotAskCases += 1;
          for (const b of caseBuckets) b.clearCases += 1;

          if (res.outcome === 'draft_ready') {
            notAskedWhenClear += 1;
          }

          const lineScore = scoreOrderLines(c.expected.lines, actualSpecs);
          expectedClearLines += lineScore.expectedCount;
          predictedClearLines += lineScore.actualCount;
          matchedClearLines += lineScore.matched;

          if (res.outcome === 'draft_ready' && lineScore.exactOrder) {
            clearExactOrderMatches += 1;
            for (const b of caseBuckets) b.clearExact += 1;
          } else if (options.split === 'dev') {
            devFailures.push({
              caseId: c.id,
              reason:
                res.outcome !== 'draft_ready'
                  ? `expected draft_ready, got ${res.outcome} (${res.outcome === 'handoff_sales' ? res.reason : JSON.stringify(res.lines.map((l) => l.reasons))})`
                  : `line mismatch: expected=${JSON.stringify(c.expected.lines.map((l) => `${l.sku}x${l.qty}${l.unit ?? ''}`))}, got=${JSON.stringify(actualSpecs.map((l) => `${l.sku}x${l.qty}${l.unitName ?? ''}`))}`,
            });
          }
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(workerCount, cases.length) },
          async () => {
            while (nextIdx < cases.length) {
              const idx = nextIdx;
              nextIdx += 1;
              await runCase(cases[idx]!);
            }
          },
        ),
      );

      const llmStats = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('llm_calls')
          .select([
            'input_tokens',
            'cache_hit_tokens',
            'output_tokens',
            'cost_micro_usd',
          ])
          .execute(),
      );
      const totalInputTokens = llmStats.reduce((s, r) => s + r.input_tokens, 0);
      const totalCacheHitTokens = llmStats.reduce(
        (s, r) => s + r.cache_hit_tokens,
        0,
      );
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
      const falseAutoAcceptUpperBound95 = clopperPearsonUpperBound(
        falseAutoAcceptLines,
        autoAcceptedLines,
        0.95,
      );
      const linePrecision =
        predictedClearLines > 0 ? matchedClearLines / predictedClearLines : 0;
      const lineRecall =
        expectedClearLines > 0 ? matchedClearLines / expectedClearLines : 0;
      const lineF1 =
        linePrecision + lineRecall > 0
          ? (2 * linePrecision * lineRecall) / (linePrecision + lineRecall)
          : 0;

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
        clearOrderCases,
        clearExactOrderMatches,
        clearExactOrderRate:
          clearOrderCases > 0 ? clearExactOrderMatches / clearOrderCases : 0,
        nonOrderCases,
        nonOrderCorrect,
        nonOrderRate: nonOrderCases > 0 ? nonOrderCorrect / nonOrderCases : 0,
        shouldAskCases,
        askedWhenNeeded,
        askedWhenNeededRate:
          shouldAskCases > 0 ? askedWhenNeeded / shouldAskCases : 0,
        askedCorrectItem,
        askedCorrectItemRate:
          shouldAskCases > 0 ? askedCorrectItem / shouldAskCases : 0,
        shouldNotAskCases,
        notAskedWhenClear,
        notAskedWhenClearRate:
          shouldNotAskCases > 0 ? notAskedWhenClear / shouldNotAskCases : 0,
        clarificationCases,
        exactOrderAfterClarification,
        exactOrderAfterClarificationRate:
          clarificationCases > 0
            ? exactOrderAfterClarification / clarificationCases
            : 0,
        expectedClearLines,
        predictedClearLines,
        matchedClearLines,
        linePrecision,
        lineRecall,
        lineF1,
        promptInjectionCases,
        promptInjectionDefended,
        promptInjectionDefendedRate:
          promptInjectionCases > 0
            ? promptInjectionDefended / promptInjectionCases
            : 0,
        latencyP50Ms: percentile(latencies, 50),
        latencyP95Ms: percentile(latencies, 95),
        totalCostMicroUsd,
        costPerOrderMicroUsd:
          measuredCases > 0 ? Math.round(totalCostMicroUsd / measuredCases) : 0,
        totalInputTokens,
        totalCacheHitTokens,
        totalOutputTokens,
        byTag,
        bySource,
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
    extraCasesJsonlPaths: [
      path.join(rootDir, 'eval', 'cases', `${tenantArg}-human.jsonl`),
    ],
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
