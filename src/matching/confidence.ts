import { extractPackSpec, normalizeVietnamese } from './normalize.js';
import type { CandidateUnit, SearchCandidate } from './search.js';

export type MatchDecision = 'auto_accept' | 'ask_choices' | 'ask_open';

export type ConfidenceReason =
  | 'ai_uncertain'
  | 'spec_mismatch'
  | 'unit_mismatch'
  | 'close_second_candidate'
  | 'ai_not_top1'
  | 'diacritics_ambiguous'
  | 'missing_qty'
  | 'qty_over_limit';

export interface ScoreLineInput {
  query: string;
  candidates: SearchCandidate[];
  selectedProductId: string | null;
  requestedUnit: string | null;
  qty: number | null;
  sameAsLastOrder: boolean;
  lastOrderProductIds?: ReadonlySet<string>;
  autoAcceptThreshold?: number;
  askThreshold?: number;
  maxLineQty?: number;
}

export interface ScoreLineResult {
  score: number;
  decision: MatchDecision;
  resolvedUnit: CandidateUnit | null;
  reasons: ConfidenceReason[];
  topChoices: SearchCandidate[];
}

function resolveUnit(
  units: CandidateUnit[],
  requestedUnit: string | null,
): { unit: CandidateUnit | null; matched: boolean } {
  if (units.length === 0) {
    return { unit: null, matched: false };
  }
  if (!requestedUnit || requestedUnit.trim().length === 0) {
    const def = units.find((u) => u.isDefault) ?? units[0] ?? null;
    return { unit: def, matched: def !== null };
  }

  const reqNorm = normalizeVietnamese(requestedUnit);
  const found = units.find((u) => normalizeVietnamese(u.unitName) === reqNorm);
  if (found) {
    return { unit: found, matched: true };
  }
  return { unit: null, matched: false };
}

export function scoreLineConfidence(input: ScoreLineInput): ScoreLineResult {
  const autoAcceptThreshold = input.autoAcceptThreshold ?? 0.9;
  const askThreshold = input.askThreshold ?? 0.5;
  const maxLineQty = input.maxLineQty ?? 500;
  const topChoices = input.candidates.slice(0, 3);
  const reasons: ConfidenceReason[] = [];

  if (!input.selectedProductId) {
    reasons.push('ai_uncertain');
    const topScore = input.candidates[0]?.wordSimilarity ?? 0;
    return {
      score: 0,
      decision:
        topScore >= askThreshold && topChoices.length > 0
          ? 'ask_choices'
          : 'ask_open',
      resolvedUnit: null,
      reasons,
      topChoices,
    };
  }

  const selectedIndex = input.candidates.findIndex(
    (c) => c.productId === input.selectedProductId,
  );
  const selected =
    selectedIndex >= 0 ? input.candidates[selectedIndex] : undefined;
  if (!selected) {
    reasons.push('ai_uncertain');
    return {
      score: 0,
      decision: 'ask_open',
      resolvedUnit: null,
      reasons,
      topChoices,
    };
  }

  const isExactAlias =
    selected.aliasMatchType === 'customer_exact' ||
    selected.aliasMatchType === 'shared_unique';
  const queryCore = extractPackSpec(normalizeVietnamese(input.query)).stripped;
  const selectedCore = extractPackSpec(selected.nameNorm).stripped;
  const isExactName = queryCore.length > 0 && queryCore === selectedCore;

  let score = isExactAlias || isExactName ? 1.0 : selected.wordSimilarity;
  const capBelowAuto = Math.max(
    askThreshold,
    Number((autoAcceptThreshold - 0.15).toFixed(2)),
  );

  // Unit check applies to ALL lines, including exact alias and exact name matches
  const unitRes = resolveUnit(selected.units, input.requestedUnit);
  if (!unitRes.matched) {
    reasons.push('unit_mismatch');
    score = Math.min(score, capBelowAuto);
  }

  // Pack-spec mismatch check applies to ALL lines, including exact alias and exact name matches
  if (selected.specMatch === 'mismatch') {
    reasons.push('spec_mismatch');
    score = Math.min(score, capBelowAuto);
  }

  // Tie-breaking helper for "như lần trước": only breaks a tie between strong candidates
  const inLastOrder =
    input.sameAsLastOrder &&
    Boolean(input.lastOrderProductIds?.has(selected.productId));

  // Ambiguity caps for non-exact-alias matches
  if (!isExactAlias) {
    if (selected.diacriticsAmbiguous && !inLastOrder) {
      reasons.push('diacritics_ambiguous');
      score = Math.min(score, capBelowAuto);
    }

    const top1 = input.candidates[0];
    const top2 = input.candidates[1];
    const isCloseTie =
      top1 !== undefined &&
      top2 !== undefined &&
      Math.abs(top1.wordSimilarity - top2.wordSimilarity) < 0.08 &&
      top1.specMatch === top2.specMatch;

    if (selectedIndex > 0) {
      // AI picked non-top-1 candidate: only allow auto-accept if "như lần trước" broke a close tie
      const tieBrokenByHistory =
        inLastOrder &&
        selected.wordSimilarity >= autoAcceptThreshold &&
        top1 !== undefined &&
        Math.abs(top1.wordSimilarity - selected.wordSimilarity) < 0.08;
      if (!tieBrokenByHistory) {
        reasons.push('ai_not_top1');
        score = Math.min(score, capBelowAuto);
      }
    } else if (isCloseTie && !inLastOrder) {
      reasons.push('close_second_candidate');
      score = Math.min(score, capBelowAuto);
    }
  }

  // Quantity checks always block auto_accept
  if (input.qty === null || !Number.isInteger(input.qty) || input.qty <= 0) {
    reasons.push('missing_qty');
  } else if (input.qty > maxLineQty) {
    reasons.push('qty_over_limit');
  }

  const hasBlockingReason = reasons.length > 0;
  let decision: MatchDecision;
  if (!hasBlockingReason && score >= autoAcceptThreshold) {
    decision = 'auto_accept';
  } else if (score >= askThreshold && topChoices.length > 0) {
    decision = 'ask_choices';
  } else {
    decision = 'ask_open';
  }

  return {
    score: Number(score.toFixed(4)),
    decision,
    resolvedUnit: unitRes.unit,
    reasons,
    topChoices,
  };
}
