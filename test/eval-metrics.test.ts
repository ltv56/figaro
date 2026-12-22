import path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { LlmProvider } from '../src/agent/llm-provider.js';
import {
  aggregateRuns,
  measureFullCatalogPromptBaseline,
} from '../src/eval/experiments.js';
import type { EvalCase } from '../src/eval/generate-data.js';
import {
  askedOnRightItem,
  buildSimulatedClarification,
  clopperPearsonUpperBound,
  scoreOrderLines,
  stratifiedSample,
} from '../src/eval/metrics.js';
import { runPipelineEval } from '../src/eval/pipeline-eval.js';

describe('Eval metrics, stratified sampling, and Clopper-Pearson bounds', () => {
  test('stratifiedSample covers all tags deterministically instead of taking only leading easy cases', () => {
    const cases = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `clear-${i}`,
        tags: ['clear'],
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `ambig-${i}`,
        tags: ['ambiguous'],
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `inj-${i}`,
        tags: ['prompt_injection'],
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `non-${i}`,
        tags: ['non_order'],
      })),
    ];

    const sample1 = stratifiedSample(cases, 12, 'seed-1');
    const sample2 = stratifiedSample(cases, 12, 'seed-1');
    expect(sample1).toEqual(sample2);
    expect(sample1).toHaveLength(12);

    const byTag = new Map<string, number>();
    for (const c of sample1) {
      const t = c.tags[0]!;
      byTag.set(t, (byTag.get(t) ?? 0) + 1);
    }
    expect(byTag.get('clear')).toBe(3);
    expect(byTag.get('ambiguous')).toBe(3);
    expect(byTag.get('prompt_injection')).toBe(3);
    expect(byTag.get('non_order')).toBe(3);
  });

  test('clopperPearsonUpperBound matches exact binomial 95% upper bounds for k=0 and k>0', () => {
    // k = 0, n = 100 -> 1 - 0.05^(1/100) ≈ 0.029513
    const u0 = clopperPearsonUpperBound(0, 100, 0.95);
    expect(u0).toBeCloseTo(0.029513, 4);

    // k = 1, n = 100 -> exact one-sided 95% upper bound ≈ 0.04656 (strictly > point estimate 0.01!)
    const u1 = clopperPearsonUpperBound(1, 100, 0.95);
    expect(u1).toBeGreaterThan(0.045);
    expect(u1).toBeLessThan(0.048);

    // k = 5, n = 100 -> exact one-sided 95% upper bound ≈ 0.1023
    const u5 = clopperPearsonUpperBound(5, 100, 0.95);
    expect(u5).toBeGreaterThan(0.1);
    expect(u5).toBeLessThan(0.105);

    // Boundary cases
    expect(clopperPearsonUpperBound(0, 0, 0.95)).toBe(1);
    expect(clopperPearsonUpperBound(10, 10, 0.95)).toBe(1);
  });

  test('scoreOrderLines computes multiset line matches and exactOrder accurately', () => {
    const res = scoreOrderLines(
      [
        { sku: 'A', query: 'a', qty: 5, unit: 'bịch' },
        { sku: 'B', query: 'b', qty: 2, unit: 'hũ' },
      ],
      [
        { sku: 'B', qty: 2, unitName: 'hũ' },
        { sku: 'A', qty: 5, unitName: 'bịch' },
      ],
    );
    expect(res).toEqual({
      matched: 2,
      expectedCount: 2,
      actualCount: 2,
      exactOrder: true,
    });

    const partial = scoreOrderLines(
      [
        { sku: 'A', query: 'a', qty: 5, unit: 'bịch' },
        { sku: 'B', query: 'b', qty: 2, unit: 'hũ' },
      ],
      [{ sku: 'A', qty: 5, unitName: 'bịch' }],
    );
    expect(partial.matched).toBe(1);
    expect(partial.exactOrder).toBe(false);
  });

  test('askedOnRightItem distinguishes asking on the expected SKU vs asking on the wrong item', () => {
    expect(
      askedOnRightItem(
        [{ sku: 'MUT-DAU-1.2KG', query: 'mut dau 2,5kg', qty: 2, unit: 'hũ' }],
        [
          {
            sku: 'MUT-DAU-1.2KG',
            qty: 2,
            unitName: 'hũ',
            decision: 'ask_choices',
            candidateSkus: ['MUT-DAU-1.2KG'],
          },
        ],
      ),
    ).toBe(true);

    expect(
      askedOnRightItem(
        [{ sku: 'MUT-DAU-1.2KG', query: 'mut dau 2,5kg', qty: 2, unit: 'hũ' }],
        [
          {
            sku: 'TC-DEN-1KG',
            qty: 2,
            unitName: 'bịch',
            decision: 'ask_choices',
            candidateSkus: ['TC-DEN-1KG'],
          },
        ],
      ),
    ).toBe(false);

    // Mixed clear + ambiguous order: line 1 auto_accepts TC-DEN-1KG, line 2 asks on "siro"
    expect(
      askedOnRightItem(
        [
          { sku: 'TC-DEN-1KG', query: 'tc den', qty: 5, unit: 'bịch' },
          { sku: null, query: 'siro', qty: null, unit: null },
        ],
        [
          {
            sku: 'TC-DEN-1KG',
            qty: 5,
            unitName: 'bịch',
            decision: 'auto_accept',
          },
          {
            sku: null,
            qty: null,
            unitName: null,
            decision: 'ask_choices',
            candidateSkus: ['SR-DAO-2.5KG', 'SR-VIET-QUAT-750ML'],
          },
        ],
      ),
    ).toBe(true);
  });

  test('buildSimulatedClarification synthesizes deterministic reply from expected SKU and catalog default unit', () => {
    const catalog = new Map([
      ['MUT-DAU-1.2KG', { name: 'Mứt dâu 1,2kg', defaultUnit: 'hũ' }],
    ]);
    const sim = buildSimulatedClarification({
      expectedLines: [
        { sku: 'MUT-DAU-1.2KG', query: 'mut dau', qty: null, unit: 'hũ' },
      ],
      catalogBySku: catalog,
    });
    expect(sim).not.toBeNull();
    expect(sim!.replyText).toContain('3 hũ Mứt dâu 1,2kg');
    expect(sim!.expectedLines[0]).toMatchObject({
      sku: 'MUT-DAU-1.2KG',
      qty: 3,
      unit: 'hũ',
    });
  });

  test('runPipelineEval separates clear exact order from should_ask, runs simulated customer, and reports per-tag metrics', async () => {
    const cases: EvalCase[] = [
      {
        id: 'sim-clear-1',
        tenant: 'minh-an',
        source: 'synthetic',
        tags: ['clear'],
        customer_id: 'c1',
        messages: ['5 bich tc den'],
        expected: {
          intent: 'order',
          lines: [{ sku: 'TC-DEN-1KG', query: 'tc den', qty: 5, unit: 'bịch' }],
          should_ask: false,
        },
      },
      {
        id: 'sim-ask-1',
        tenant: 'minh-an',
        source: 'synthetic',
        tags: ['missing_qty'],
        customer_id: 'c1',
        messages: ['lay bich tc den nha'],
        expected: {
          intent: 'order',
          lines: [
            { sku: 'TC-DEN-1KG', query: 'tc den', qty: null, unit: 'bịch' },
          ],
          should_ask: true,
        },
      },
      {
        id: 'sim-mt-1',
        tenant: 'minh-an',
        source: 'synthetic_hard',
        tags: ['multi_turn'],
        customer_id: 'c1',
        messages: ['5 bich tc den'],
        turns: [['5 bich tc den'], ['them 2 hu mut dau']],
        expected: {
          intent: 'order',
          lines: [
            { sku: 'TC-DEN-1KG', query: 'tc den', qty: 5, unit: 'bịch' },
            { sku: 'MUT-DAU-1.2KG', query: 'mut dau', qty: 2, unit: 'hũ' },
          ],
          should_ask: false,
        },
      },
    ];

    const fakeProvider: LlmProvider = {
      model: 'fake-eval-model',
      async callStructured(req) {
        const payload = JSON.parse(req.messages[1]!.content) as {
          customer_messages?: string[];
        };
        const msg = (payload.customer_messages ?? []).join(' ');
        if (msg.includes('them 2 hu mut dau')) {
          return {
            model: 'fake-eval-model',
            rawArguments: {
              intent: 'order',
              lines: [
                {
                  raw_text: '2 hu mut dau',
                  product_query: 'mut dau',
                  qty: 2,
                  unit: 'hũ',
                  same_as_last_order: false,
                  operation: 'add',
                },
              ],
            },
            inputTokens: 50,
            cacheHitTokens: 0,
            outputTokens: 20,
            latencyMs: 5,
            costMicroUsd: 10,
          };
        }
        if (msg.includes('3 bịch')) {
          return {
            model: 'fake-eval-model',
            rawArguments: {
              intent: 'order',
              lines: [
                {
                  raw_text: '3 bich tc den',
                  product_query: 'tc den',
                  qty: 3,
                  unit: 'bịch',
                  same_as_last_order: false,
                  operation: 'update',
                  target_line_no: 1,
                },
              ],
            },
            inputTokens: 50,
            cacheHitTokens: 0,
            outputTokens: 20,
            latencyMs: 5,
            costMicroUsd: 10,
          };
        }
        if (msg.includes('lay bich tc den')) {
          return {
            model: 'fake-eval-model',
            rawArguments: {
              intent: 'order',
              lines: [
                {
                  raw_text: 'bich tc den',
                  product_query: 'tc den',
                  qty: null,
                  unit: 'bịch',
                  same_as_last_order: false,
                },
              ],
            },
            inputTokens: 50,
            cacheHitTokens: 0,
            outputTokens: 20,
            latencyMs: 5,
            costMicroUsd: 10,
          };
        }
        return {
          model: 'fake-eval-model',
          rawArguments: {
            intent: 'order',
            lines: [
              {
                raw_text: '5 bich tc den',
                product_query: 'tc den',
                qty: 5,
                unit: 'bịch',
                same_as_last_order: false,
              },
            ],
          },
          inputTokens: 50,
          cacheHitTokens: 0,
          outputTokens: 20,
          latencyMs: 5,
          costMicroUsd: 10,
        };
      },
    };

    const metrics = await runPipelineEval({
      tenantSlug: 'minh-an',
      catalogCsvPath: path.join(process.cwd(), 'data', 'tenant-a-catalog.csv'),
      casesJsonlPath: path.join(
        process.cwd(),
        'eval',
        'cases',
        'minh-an.jsonl',
      ),
      splitJsonPath: path.join(process.cwd(), 'eval', 'splits', 'minh-an.json'),
      split: 'dev',
      settings: {
        autoAcceptThreshold: 0.9,
        askThreshold: 0.5,
        maxLineQty: 500,
        abbreviations: { tc: 'tran chau' },
      },
      provider: fakeProvider,
      casesOverride: cases,
    });

    expect(metrics.clearOrderCases).toBe(2);
    expect(metrics.clearExactOrderMatches).toBe(2);
    expect(metrics.clearExactOrderRate).toBe(1);
    expect(metrics.shouldAskCases).toBe(1);
    expect(metrics.askedWhenNeeded).toBe(1);
    expect(metrics.askedCorrectItem).toBe(1);
    expect(metrics.clarificationCases).toBe(1);
    expect(metrics.exactOrderAfterClarification).toBe(1);
    expect(metrics.lineF1).toBe(1);
    expect(metrics.byTag['multi_turn']?.clearExact).toBe(1);
    expect(metrics.bySource['synthetic_hard']?.cases).toBe(1);

    // Verify aggregateRuns computes mean / min / max across multiple runs
    const run2 = {
      ...metrics,
      clearExactOrderRate: 0.5,
      latencyP50Ms: 100,
    };
    const summary = aggregateRuns([metrics, run2]);
    expect(summary.runs).toBe(2);
    expect(summary.clearExactOrderRate).toEqual({
      mean: 0.75,
      min: 0.5,
      max: 1,
    });
  }, 120_000);

  test('measureFullCatalogPromptBaseline scores accuracy and line F1 alongside token usage', async () => {
    const cases: EvalCase[] = [
      {
        id: 'fc-1',
        tenant: 'minh-an',
        source: 'synthetic',
        tags: ['clear'],
        customer_id: 'c1',
        messages: ['5 bịch trân châu đen 1kg'],
        expected: {
          intent: 'order',
          lines: [{ sku: 'TC-DEN-1KG', query: 'tc den', qty: 5, unit: 'bịch' }],
          should_ask: false,
        },
      },
      {
        id: 'fc-2',
        tenant: 'minh-an',
        source: 'synthetic',
        tags: ['clear'],
        customer_id: 'c1',
        messages: ['2 hũ mứt dâu 1,2kg'],
        expected: {
          intent: 'order',
          lines: [
            { sku: 'MUT-DAU-1.2KG', query: 'mut dau', qty: 2, unit: 'hũ' },
          ],
          should_ask: false,
        },
      },
    ];

    let idx = 0;
    const fakeProvider: LlmProvider = {
      model: 'fake-fc',
      async callStructured() {
        idx += 1;
        return {
          model: 'fake-fc',
          rawArguments:
            idx === 1
              ? {
                  intent: 'order',
                  lines: [{ sku: 'TC-DEN-1KG', qty: 5, unit: 'bịch' }],
                }
              : {
                  intent: 'order',
                  // Hallucinated SKU outside catalog -> must be rejected and counted wrong!
                  lines: [{ sku: 'FAKE-SKU-999', qty: 2, unit: 'hũ' }],
                },
          inputTokens: 1200,
          cacheHitTokens: 800,
          outputTokens: 30,
          latencyMs: 50,
          costMicroUsd: 100,
        };
      },
    };

    const res = await measureFullCatalogPromptBaseline({
      catalogCsvPath: path.join(process.cwd(), 'data', 'tenant-a-catalog.csv'),
      cases,
      catalogSize: 50,
      provider: fakeProvider,
    });

    expect(res.catalogSize).toBe(50);
    expect(res.measuredCases).toBe(2);
    expect(res.clearExactOrderRate).toBe(0.5);
    expect(res.lineF1).toBe(0.5);
    expect(res.cacheHitTokens).toBe(1600);
  });
});
