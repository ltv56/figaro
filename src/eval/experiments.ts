import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createDeepSeekProviderFromEnv,
  type LlmProvider,
} from '../agent/llm-provider.js';
import { runPipelineEval } from './pipeline-eval.js';
import { runSearchEval } from './search-eval.js';
import type { EvalCase } from './generate-data.js';

// Fair baseline comparing full-catalog-in-prompt vs search-then-select (same model, same cases, same Zod)
async function measureFullCatalogPromptBaseline(options: {
  catalogCsvPath: string;
  cases: EvalCase[];
  catalogSize: number;
  provider: LlmProvider;
}): Promise<{
  catalogSize: number;
  measuredCases: number;
  inputTokens: number;
  cacheHitTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  avgLatencyMs: number;
}> {
  const csvText = await readFile(options.catalogCsvPath, 'utf8');
  const lines = csvText
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(1);
  const productsBySku = new Map<
    string,
    { sku: string; name: string; units: Set<string> }
  >();
  for (const l of lines) {
    const cells: string[] = [];
    let cur = '';
    let inQ = false;
    for (const ch of l) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    const sku = cells[0]?.trim() ?? '';
    const name = cells[1]?.trim() ?? '';
    const unit = cells[3]?.trim() ?? '';
    if (!sku) continue;
    let entry = productsBySku.get(sku);
    if (!entry) {
      entry = { sku, name, units: new Set() };
      productsBySku.set(sku, entry);
    }
    if (unit) entry.units.add(unit);
  }

  // Keep every ground-truth SKU of the evaluated cases in the subset (hard-parts Section 6)
  const requiredSkus = new Set<string>();
  for (const c of options.cases) {
    for (const ln of c.expected.lines) {
      if (ln.sku) requiredSkus.add(ln.sku);
    }
  }

  const subset: Array<{ sku: string; name: string; units: string[] }> = [];
  for (const sku of requiredSkus) {
    const p = productsBySku.get(sku);
    if (p) subset.push({ sku: p.sku, name: p.name, units: [...p.units] });
  }
  for (const p of productsBySku.values()) {
    if (subset.length >= options.catalogSize) break;
    if (!requiredSkus.has(p.sku)) {
      subset.push({ sku: p.sku, name: p.name, units: [...p.units] });
    }
  }

  const catalogPrompt = subset
    .map((p) => `${p.sku} | ${p.name} | units: ${p.units.join(',')}`)
    .join('\n');

  const systemPrompt = [
    'Match the Vietnamese wholesale chat order against this full catalog. Return JSON via tool call.',
    'CATALOG:',
    catalogPrompt,
  ].join('\n');

  let inputTokens = 0;
  let cacheHitTokens = 0;
  let outputTokens = 0;
  let costMicroUsd = 0;
  let totalLatency = 0;
  let measuredCases = 0;

  for (const c of options.cases) {
    const res = await options.provider.callStructured({
      purpose: 'extract',
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: JSON.stringify({ customer_messages: c.messages }),
        },
      ],
      tool: {
        name: 'match_full_catalog',
        description: 'Return matched SKUs and quantities',
        parameters: {
          type: 'object',
          properties: {
            intent: {
              type: 'string',
              enum: ['order', 'non_order', 'modify_or_cancel'],
            },
            lines: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  sku: { type: ['string', 'null'] },
                  qty: { type: ['integer', 'null'] },
                  unit: { type: ['string', 'null'] },
                },
                required: ['sku', 'qty', 'unit'],
              },
            },
          },
          required: ['intent', 'lines'],
        },
      },
    });
    measuredCases += 1;
    inputTokens += res.inputTokens;
    cacheHitTokens += res.cacheHitTokens;
    outputTokens += res.outputTokens;
    costMicroUsd += res.costMicroUsd;
    totalLatency += res.latencyMs;
  }

  return {
    catalogSize: subset.length,
    measuredCases,
    inputTokens,
    cacheHitTokens,
    outputTokens,
    costMicroUsd,
    avgLatencyMs:
      measuredCases > 0 ? Math.round(totalLatency / measuredCases) : 0,
  };
}

if (process.argv[1]?.endsWith('experiments.js')) {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const splitArg = process.argv.includes('--set')
    ? process.argv[process.argv.indexOf('--set') + 1]
    : 'dev';
  const limitArg = process.argv.includes('--limit')
    ? Number(process.argv[process.argv.indexOf('--limit') + 1])
    : 20;

  if (splitArg !== 'dev' && splitArg !== 'test') {
    throw new Error(`Invalid --set value: ${splitArg}`);
  }

  const rootDir = process.cwd();
  const provider = createDeepSeekProviderFromEnv();
  const commit = execSync('git rev-parse --short HEAD', {
    encoding: 'utf8',
  }).trim();
  const date = new Date().toISOString().slice(0, 10);

  const abbrevA = {
    tc: 'tran chau',
    bs: 'bot sua',
    sr: 'siro',
    td: 'tra den',
    tl: 'tra lai',
    md: 'mut dau',
  };
  const abbrevB = { oh: 'ong hut', tc: 'tran chau', kt: 'kraft' };

  // Experiment 2: With vs without abbreviations on Tenant A search recall@10
  const searchWithAbbrev = await runSearchEval({
    rootDir,
    tenantSlug: 'minh-an',
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'minh-an.jsonl'),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', 'minh-an.json'),
    split: splitArg,
    abbreviations: abbrevA,
  });
  const searchNoAbbrev = await runSearchEval({
    rootDir,
    tenantSlug: 'minh-an',
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'minh-an.jsonl'),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', 'minh-an.json'),
    split: splitArg,
    abbreviations: {},
  });
  const searchTenantB = await runSearchEval({
    rootDir,
    tenantSlug: 'phat-dat',
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-b-catalog.csv'),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'phat-dat.jsonl'),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', 'phat-dat.json'),
    split: splitArg,
    abbreviations: abbrevB,
  });

  // Experiment 4: Multi-tenant end-to-end (Tenant A vs Tenant B, same codebase)
  const evalA = await runPipelineEval({
    tenantSlug: 'minh-an',
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'minh-an.jsonl'),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', 'minh-an.json'),
    split: splitArg,
    settings: {
      autoAcceptThreshold: 0.9,
      askThreshold: 0.5,
      maxLineQty: 500,
      abbreviations: abbrevA,
    },
    provider,
    limit: limitArg,
  });

  const evalB = await runPipelineEval({
    tenantSlug: 'phat-dat',
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-b-catalog.csv'),
    casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'phat-dat.jsonl'),
    splitJsonPath: path.join(rootDir, 'eval', 'splits', 'phat-dat.json'),
    split: splitArg,
    settings: {
      autoAcceptThreshold: 0.9,
      askThreshold: 0.5,
      maxLineQty: 500,
      abbreviations: abbrevB,
    },
    provider,
    limit: limitArg,
  });

  // Experiment 1: Full-catalog prompt baseline at 50, 200, 500 SKUs (with prompt caching stats)
  const splitA = JSON.parse(
    await readFile(
      path.join(rootDir, 'eval', 'splits', 'minh-an.json'),
      'utf8',
    ),
  ) as { dev: string[]; test: string[] };
  const allowedA = new Set(splitA[splitArg]);
  const casesA = (
    await readFile(path.join(rootDir, 'eval', 'cases', 'minh-an.jsonl'), 'utf8')
  )
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvalCase)
    .filter((c) => allowedA.has(c.id))
    .slice(0, Math.min(10, limitArg));

  const fullCatalog50 = await measureFullCatalogPromptBaseline({
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    cases: casesA,
    catalogSize: 50,
    provider,
  });
  const fullCatalog200 = await measureFullCatalogPromptBaseline({
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    cases: casesA,
    catalogSize: 200,
    provider,
  });
  const fullCatalog500 = await measureFullCatalogPromptBaseline({
    catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
    cases: casesA,
    catalogSize: 500,
    provider,
  });

  const md = [
    `# Figaro Eval Report (${splitArg.toUpperCase()} SET)`,
    '',
    splitArg === 'dev'
      ? '> **DEV SET ONLY** — Do not cite these numbers in CV/README. Run `--set test` once after human review.'
      : '> **HELD-OUT TEST SET**',
    '',
    `- Date: ${date}`,
    `- Commit: \`${commit}\``,
    `- Model: \`${provider.model}\``,
    `- Data source: synthetic (generated catalogs + Vietnamese chat cases)`,
    '',
    '## 1. Search Recall@10 (Postgres pg_trgm + spec separation + abbreviations)',
    '',
    '| Tenant | Catalog | Mode | Evaluated Lines | Recall@1 | Recall@10 |',
    '| --- | ---: | --- | ---: | ---: | ---: |',
    `| minh-an (A) | ${searchWithAbbrev.catalogSize} | With abbreviations | ${searchWithAbbrev.evaluatedLines} | ${(searchWithAbbrev.recallAt1 * 100).toFixed(1)}% | ${(searchWithAbbrev.recallAt10 * 100).toFixed(1)}% |`,
    `| minh-an (A) | ${searchNoAbbrev.catalogSize} | Without abbreviations | ${searchNoAbbrev.evaluatedLines} | ${(searchNoAbbrev.recallAt1 * 100).toFixed(1)}% | ${(searchNoAbbrev.recallAt10 * 100).toFixed(1)}% |`,
    `| phat-dat (B) | ${searchTenantB.catalogSize} | With abbreviations | ${searchTenantB.evaluatedLines} | ${(searchTenantB.recallAt1 * 100).toFixed(1)}% | ${(searchTenantB.recallAt10 * 100).toFixed(1)}% |`,
    '',
    '## 2. Multi-Tenant End-to-End Pipeline (Same Codebase, Different Industry Data)',
    '',
    '| Tenant | Cases | Unmeasured | Intent Acc | Exact Order | Auto-Accept Rate | False Auto-Accept | p50 Latency | Cost / Order |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| minh-an (A, 500 SKUs) | ${evalA.measuredCases} | ${evalA.unmeasuredCases} | ${(evalA.intentAccuracy * 100).toFixed(1)}% | ${(evalA.clearExactOrderRate * 100).toFixed(1)}% | ${(evalA.autoAcceptRate * 100).toFixed(1)}% | ${(evalA.falseAutoAcceptRate * 100).toFixed(1)}% (95% upper: ${(evalA.falseAutoAcceptUpperBound95 * 100).toFixed(1)}%) | ${evalA.latencyP50Ms} ms | ${evalA.costPerOrderMicroUsd} µUSD |`,
    `| phat-dat (B, 200 SKUs) | ${evalB.measuredCases} | ${evalB.unmeasuredCases} | ${(evalB.intentAccuracy * 100).toFixed(1)}% | ${(evalB.clearExactOrderRate * 100).toFixed(1)}% | ${(evalB.autoAcceptRate * 100).toFixed(1)}% | ${(evalB.falseAutoAcceptRate * 100).toFixed(1)}% (95% upper: ${(evalB.falseAutoAcceptUpperBound95 * 100).toFixed(1)}%) | ${evalB.latencyP50Ms} ms | ${evalB.costPerOrderMicroUsd} µUSD |`,
    '',
    `## 3. Full-Catalog Prompt vs Search-Then-Select (${casesA.length} cases, ${provider.model})`,
    '',
    '| Strategy | Catalog Size | Input Tokens / Case | Cache Hit Tokens / Case | Output Tokens / Case | Avg Latency | Cost / Case |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| Full catalog in prompt | ${fullCatalog50.catalogSize} | ${Math.round(fullCatalog50.inputTokens / fullCatalog50.measuredCases)} | ${Math.round(fullCatalog50.cacheHitTokens / fullCatalog50.measuredCases)} | ${Math.round(fullCatalog50.outputTokens / fullCatalog50.measuredCases)} | ${fullCatalog50.avgLatencyMs} ms | ${Math.round(fullCatalog50.costMicroUsd / fullCatalog50.measuredCases)} µUSD |`,
    `| Full catalog in prompt | ${fullCatalog200.catalogSize} | ${Math.round(fullCatalog200.inputTokens / fullCatalog200.measuredCases)} | ${Math.round(fullCatalog200.cacheHitTokens / fullCatalog200.measuredCases)} | ${Math.round(fullCatalog200.outputTokens / fullCatalog200.measuredCases)} | ${fullCatalog200.avgLatencyMs} ms | ${Math.round(fullCatalog200.costMicroUsd / fullCatalog200.measuredCases)} µUSD |`,
    `| Full catalog in prompt | ${fullCatalog500.catalogSize} | ${Math.round(fullCatalog500.inputTokens / fullCatalog500.measuredCases)} | ${Math.round(fullCatalog500.cacheHitTokens / fullCatalog500.measuredCases)} | ${Math.round(fullCatalog500.outputTokens / fullCatalog500.measuredCases)} | ${fullCatalog500.avgLatencyMs} ms | ${Math.round(fullCatalog500.costMicroUsd / fullCatalog500.measuredCases)} µUSD |`,
    `| **Figaro Search-Then-Select (top-10)** | 500 | ${Math.round(evalA.totalInputTokens / Math.max(1, evalA.measuredCases))} | — | ${Math.round(evalA.totalOutputTokens / Math.max(1, evalA.measuredCases))} | ${evalA.latencyP50Ms} ms | ${evalA.costPerOrderMicroUsd} µUSD |`,
    '',
  ].join('\n');

  const reportsDir = path.join(rootDir, 'eval', 'reports');
  await mkdir(reportsDir, { recursive: true });
  const reportPath = path.join(reportsDir, `${splitArg}-experiments.md`);
  await writeFile(reportPath, md, 'utf8');
  console.log(`Wrote ${reportPath}`);
  console.log(md);

  if (evalA.unmeasuredCases > 0 || evalB.unmeasuredCases > 0) {
    process.exitCode = 1;
  }
}
