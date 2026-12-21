import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { validateEvalDataset } from '../src/eval/validate-labels.js';

describe('Eval dataset label & split integrity (300 cases across 2 tenants)', () => {
  const rootDir = process.cwd();

  test('Tenant A (minh-an): 200 cases, zero split leakage, every expected sku & unit valid in catalog', async () => {
    const res = await validateEvalDataset({
      catalogCsvPath: path.join(rootDir, 'data', 'tenant-a-catalog.csv'),
      casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'minh-an.jsonl'),
      splitJsonPath: path.join(rootDir, 'eval', 'splits', 'minh-an.json'),
    });
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.totalCases).toBe(200);
    expect(res.devCount + res.testCount).toBe(200);
  });

  test('Tenant B (phat-dat): 100 cases, zero split leakage, every expected sku & unit valid in catalog', async () => {
    const res = await validateEvalDataset({
      catalogCsvPath: path.join(rootDir, 'data', 'tenant-b-catalog.csv'),
      casesJsonlPath: path.join(rootDir, 'eval', 'cases', 'phat-dat.jsonl'),
      splitJsonPath: path.join(rootDir, 'eval', 'splits', 'phat-dat.json'),
    });
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.totalCases).toBe(100);
    expect(res.devCount + res.testCount).toBe(100);
  });
});
