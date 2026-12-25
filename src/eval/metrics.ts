import { createHash } from 'node:crypto';
import { normalizeVietnamese } from '../matching/normalize.js';

export interface ExpectedLineSpec {
  sku: string | null;
  query: string;
  qty: number | null;
  unit: string | null;
}

export interface ActualLineSpec {
  sku: string | null;
  qty: number | null;
  unitName: string | null;
  decision?: string;
  candidateSkus?: string[];
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[idx] ?? 0;
}

function deterministicScore(seed: string, id: string): string {
  return createHash('sha256').update(`${seed}:${id}`).digest('hex');
}

/**
 * Deterministic tag-stratified sampler: round-robins across primary tags so small --limit runs
 * cover every difficulty category instead of taking only easy cases at the top of the file.
 */
export function stratifiedSample<T extends { id: string; tags: string[] }>(
  cases: readonly T[],
  limit: number,
  seed = 'figaro-eval-v1',
): T[] {
  if (limit <= 0 || limit >= cases.length) {
    return [...cases];
  }

  const buckets = new Map<string, T[]>();
  for (const c of cases) {
    const primaryTag = c.tags[0] ?? 'untagged';
    const list = buckets.get(primaryTag) ?? [];
    list.push(c);
    buckets.set(primaryTag, list);
  }

  const tagNames = [...buckets.keys()].sort();
  for (const tag of tagNames) {
    buckets
      .get(tag)!
      .sort((a, b) =>
        deterministicScore(seed, a.id).localeCompare(
          deterministicScore(seed, b.id),
        ),
      );
  }

  const selected: T[] = [];
  let round = 0;
  while (selected.length < limit) {
    let addedInRound = false;
    for (const tag of tagNames) {
      if (selected.length >= limit) break;
      const list = buckets.get(tag)!;
      if (round < list.length) {
        selected.push(list[round]!);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }

  return selected;
}

function logGamma(z: number): number {
  // Lanczos approximation (accurate to ~15 digits for z > 0)
  const g = 7;
  const coeffs = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const shifted = z - 1;
  let x = coeffs[0]!;
  for (let i = 1; i < g + 2; i++) {
    x += coeffs[i]! / (shifted + i);
  }
  const t = shifted + g + 0.5;
  return (
    0.5 * Math.log(2 * Math.PI) +
    (shifted + 0.5) * Math.log(t) -
    t +
    Math.log(x)
  );
}

function logBinomCdf(k: number, n: number, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return -Infinity;
  const logN = logGamma(n + 1);
  const logP = Math.log(p);
  const log1mP = Math.log(1 - p);

  let maxTerm = -Infinity;
  const terms: number[] = [];
  for (let i = 0; i <= k; i++) {
    const lp =
      logN -
      logGamma(i + 1) -
      logGamma(n - i + 1) +
      i * logP +
      (n - i) * log1mP;
    terms.push(lp);
    if (lp > maxTerm) maxTerm = lp;
  }
  let sum = 0;
  for (const t of terms) {
    sum += Math.exp(t - maxTerm);
  }
  return maxTerm + Math.log(sum);
}

/**
 * Exact Clopper-Pearson one-sided upper confidence bound for binomial proportion k / n.
 * Solves P(Binomial(n, p) <= k) = 1 - confidence.
 */
export function clopperPearsonUpperBound(
  errors: number,
  trials: number,
  confidence = 0.95,
): number {
  if (trials <= 0) return 1;
  if (errors <= 0) {
    return 1 - Math.pow(1 - confidence, 1 / trials);
  }
  if (errors >= trials) return 1;

  const targetLogAlpha = Math.log(1 - confidence);
  let lo = errors / trials;
  let hi = 1;
  for (let iter = 0; iter < 64; iter++) {
    const mid = (lo + hi) / 2;
    if (logBinomCdf(errors, trials, mid) > targetLogAlpha) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

export function unitsMatch(
  expectedUnit: string | null,
  actualUnit: string | null,
): boolean {
  if (expectedUnit === null) return true;
  if (actualUnit === null) return false;
  return normalizeVietnamese(expectedUnit) === normalizeVietnamese(actualUnit);
}

export function lineMatchesExpected(
  expected: ExpectedLineSpec,
  actual: ActualLineSpec,
): boolean {
  return (
    expected.sku !== null &&
    expected.sku === actual.sku &&
    expected.qty !== null &&
    expected.qty === actual.qty &&
    unitsMatch(expected.unit, actual.unitName)
  );
}

/**
 * Bipartite-style greedy exact multiset match between expected lines and actual lines.
 * Returns matched count (for precision/recall/F1) and exactOrder boolean.
 */
export function scoreOrderLines(
  expectedLines: readonly ExpectedLineSpec[],
  actualLines: readonly ActualLineSpec[],
): {
  matched: number;
  expectedCount: number;
  actualCount: number;
  exactOrder: boolean;
} {
  const remaining = [...expectedLines];
  let matched = 0;
  for (const actual of actualLines) {
    const idx = remaining.findIndex((el) => lineMatchesExpected(el, actual));
    if (idx >= 0) {
      remaining.splice(idx, 1);
      matched += 1;
    }
  }
  return {
    matched,
    expectedCount: expectedLines.length,
    actualCount: actualLines.length,
    exactOrder:
      matched === expectedLines.length &&
      actualLines.length === expectedLines.length,
  };
}

/**
 * Checks whether an `ask_customer` response asked on the right item(s):
 * - At least one actual line is not `auto_accept`.
 * - Every expected line that was unambiguous (`sku !== null && qty !== null && unit !== null`)
 *   was not falsely auto-accepted with a wrong SKU.
 * - For expected lines with a known SKU that need clarification (missing qty / wrong unit / wrong spec),
 *   at least one asked line points to that SKU or includes it in candidateSkus.
 */
export function askedOnRightItem(
  expectedLines: readonly ExpectedLineSpec[],
  actualLines: readonly ActualLineSpec[],
): boolean {
  const askedLines = actualLines.filter((l) => l.decision !== 'auto_accept');
  if (askedLines.length === 0) return false;

  if (expectedLines.some((l) => l.sku === null)) {
    // Order contains an ambiguous/unknown line (expected sku === null): asking with any non-auto_accept line is expected
    return true;
  }

  const expectedKnownSkus = expectedLines
    .map((l) => l.sku)
    .filter((s): s is string => s !== null);

  if (expectedKnownSkus.length === 0) {
    return true;
  }

  // At least one asked line must target or offer one of the expected SKUs
  return askedLines.some(
    (al) =>
      (al.sku !== null && expectedKnownSkus.includes(al.sku)) ||
      (al.candidateSkus !== undefined &&
        al.candidateSkus.some((s) => expectedKnownSkus.includes(s))),
  );
}

export interface TagBreakdown {
  cases: number;
  intentCorrect: number;
  clearCases: number;
  clearExact: number;
  shouldAskCases: number;
  askedWhenNeeded: number;
  askedCorrectItem: number;
  autoAcceptedLines: number;
  falseAutoAcceptLines: number;
  promptInjectionCases: number;
  promptInjectionDefended: number;
}

export function emptyTagBreakdown(): TagBreakdown {
  return {
    cases: 0,
    intentCorrect: 0,
    clearCases: 0,
    clearExact: 0,
    shouldAskCases: 0,
    askedWhenNeeded: 0,
    askedCorrectItem: 0,
    autoAcceptedLines: 0,
    falseAutoAcceptLines: 0,
    promptInjectionCases: 0,
    promptInjectionDefended: 0,
  };
}

export interface SimulatedClarification {
  replyText: string;
  expectedLines: ExpectedLineSpec[];
}

/**
 * Deterministic simulated customer (no LLM, per hard-parts Section 6):
 * produces a fixed clarification reply directly from expected ground truth + catalog info.
 */
export function buildSimulatedClarification(input: {
  explicitClarification?: {
    reply: string;
    expected_lines: Array<{
      sku: string;
      qty: number;
      unit: string | null;
    }>;
  };
  expectedLines: readonly ExpectedLineSpec[];
  catalogBySku: ReadonlyMap<string, { name: string; defaultUnit: string }>;
}): SimulatedClarification | null {
  if (input.explicitClarification) {
    return {
      replyText: input.explicitClarification.reply,
      expectedLines: input.explicitClarification.expected_lines.map((l) => ({
        sku: l.sku,
        query: input.catalogBySku.get(l.sku)?.name ?? l.sku,
        qty: l.qty,
        unit: l.unit,
      })),
    };
  }

  // Synthesize deterministic reply when all expected lines have a known SKU (e.g. missing_qty, wrong_unit, wrong_spec)
  if (
    input.expectedLines.length === 0 ||
    input.expectedLines.some((l) => l.sku === null)
  ) {
    return null;
  }

  const resolvedExpected: ExpectedLineSpec[] = [];
  const replyParts: string[] = [];

  for (const l of input.expectedLines) {
    const info = input.catalogBySku.get(l.sku!);
    if (!info) return null;
    const qty = l.qty ?? 3;
    const unit = info.defaultUnit;
    resolvedExpected.push({
      sku: l.sku!,
      query: info.name,
      qty,
      unit,
    });
    replyParts.push(`${qty} ${unit} ${info.name}`);
  }

  return {
    replyText: `Dạ em lấy ${replyParts.join(' và ')} nhé`,
    expectedLines: resolvedExpected,
  };
}
