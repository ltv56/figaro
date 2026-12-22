import { readFile } from 'node:fs/promises';
import { normalizeVietnamese } from '../matching/normalize.js';
import type { EvalCase } from './generate-data.js';

export interface LabelValidationResult {
  ok: boolean;
  totalCases: number;
  devCount: number;
  testCount: number;
  errors: string[];
}

function parseCatalogUnitsBySku(csvText: string): Map<string, Set<string>> {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const map = new Map<string, Set<string>>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    // Handle quoted product name containing commas
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);

    const sku = cells[0]?.trim() ?? '';
    const unit = normalizeVietnamese(cells[3]?.trim() ?? '');
    if (!sku) continue;
    let set = map.get(sku);
    if (!set) {
      set = new Set();
      map.set(sku, set);
    }
    if (unit) set.add(unit);
  }
  return map;
}

export async function validateEvalDataset(options: {
  catalogCsvPath: string;
  casesJsonlPath: string;
  splitJsonPath: string;
}): Promise<LabelValidationResult> {
  const [csvText, jsonlText, splitText] = await Promise.all([
    readFile(options.catalogCsvPath, 'utf8'),
    readFile(options.casesJsonlPath, 'utf8'),
    readFile(options.splitJsonPath, 'utf8'),
  ]);

  const unitsBySku = parseCatalogUnitsBySku(csvText);
  const cases = jsonlText
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as EvalCase);
  const split = JSON.parse(splitText) as { dev: string[]; test: string[] };

  const errors: string[] = [];
  const devSet = new Set(split.dev);
  const testSet = new Set(split.test);

  for (const id of devSet) {
    if (testSet.has(id)) {
      errors.push(`Split leakage: ${id} is in both dev and test`);
    }
  }

  const seenIds = new Set<string>();
  for (const c of cases) {
    if (seenIds.has(c.id)) {
      errors.push(`Duplicate case id: ${c.id}`);
    }
    seenIds.add(c.id);

    if (!devSet.has(c.id) && !testSet.has(c.id)) {
      errors.push(`Case ${c.id} is missing from split file`);
    }

    for (const line of c.expected.lines) {
      if (line.sku === null) continue;
      const validUnits = unitsBySku.get(line.sku);
      if (!validUnits) {
        errors.push(
          `Case ${c.id}: expected sku "${line.sku}" not found in catalog`,
        );
        continue;
      }
      if (line.unit !== null && !c.tags.includes('wrong_unit')) {
        const normUnit = normalizeVietnamese(line.unit);
        if (!validUnits.has(normUnit)) {
          errors.push(
            `Case ${c.id}: expected unit "${line.unit}" not valid for sku "${line.sku}" (valid: ${[...validUnits].join(', ')})`,
          );
        }
      }
    }

    for (const cl of c.clarification?.expected_lines ?? []) {
      const validUnits = unitsBySku.get(cl.sku);
      if (!validUnits) {
        errors.push(
          `Case ${c.id}: clarification sku "${cl.sku}" not found in catalog`,
        );
        continue;
      }
      if (cl.unit !== null && !validUnits.has(normalizeVietnamese(cl.unit))) {
        errors.push(
          `Case ${c.id}: clarification unit "${cl.unit}" not valid for sku "${cl.sku}"`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    totalCases: cases.length,
    devCount: split.dev.length,
    testCount: split.test.length,
    errors,
  };
}
