import { describe, expect, test } from 'vitest';
import { scoreLineConfidence } from '../src/matching/confidence.js';
import type { SearchCandidate } from '../src/matching/search.js';

describe('Confidence scorer (pure unit tests)', () => {
  const tcDenCandidate: SearchCandidate = {
    productId: 'prod-tc-den',
    sku: 'TC-DEN-1KG',
    name: 'Trân châu đen 1kg',
    nameNorm: 'tran chau den 1kg',
    category: 'topping',
    wordSimilarity: 1.0,
    similarity: 0.85,
    accentedScore: 1.0,
    aliasMatchType: 'shared_unique',
    specMatch: 'none',
    productSpecs: ['1kg'],
    diacriticsAmbiguous: false,
    units: [{ id: 'u-bich', unitName: 'bịch', baseQty: 1, isDefault: true }],
  };

  test('exact alias match still caps below auto_accept when unit does not belong to product ("2 thùng tc đen")', () => {
    const res = scoreLineConfidence({
      query: 'tc den',
      candidates: [tcDenCandidate],
      selectedProductId: 'prod-tc-den',
      requestedUnit: 'thùng',
      qty: 2,
      sameAsLastOrder: false,
    });
    expect(res.decision).not.toBe('auto_accept');
    expect(res.reasons).toContain('unit_mismatch');
    expect(res.score).toBeLessThan(0.9);
  });

  test('exact alias match still caps below auto_accept when pack spec mismatches ("2 hũ mứt dâu 2,5kg")', () => {
    const mutDauCandidate: SearchCandidate = {
      ...tcDenCandidate,
      productId: 'prod-mut-dau',
      sku: 'MUT-DAU-1.2KG',
      name: 'Mứt dâu 1,2kg',
      nameNorm: 'mut dau 1,2kg',
      specMatch: 'mismatch',
      productSpecs: ['1.2kg'],
      units: [{ id: 'u-hu', unitName: 'hũ', baseQty: 1, isDefault: true }],
    };

    const res = scoreLineConfidence({
      query: 'mut dau 2,5kg',
      candidates: [mutDauCandidate],
      selectedProductId: 'prod-mut-dau',
      requestedUnit: 'hũ',
      qty: 2,
      sameAsLastOrder: false,
    });
    expect(res.decision).not.toBe('auto_accept');
    expect(res.reasons).toContain('spec_mismatch');
    expect(res.score).toBeLessThan(0.9);
  });

  test('missing qty always asks back even on 1.0 alias match', () => {
    const res = scoreLineConfidence({
      query: 'tc den',
      candidates: [tcDenCandidate],
      selectedProductId: 'prod-tc-den',
      requestedUnit: 'bịch',
      qty: null,
      sameAsLastOrder: false,
    });
    expect(res.decision).not.toBe('auto_accept');
    expect(res.reasons).toContain('missing_qty');
  });

  test('sameAsLastOrder only breaks ties and never boosts weak candidate to auto_accept', () => {
    const weakCandidate: SearchCandidate = {
      ...tcDenCandidate,
      aliasMatchType: 'none',
      wordSimilarity: 0.45,
      similarity: 0.3,
    };
    const res = scoreLineConfidence({
      query: 'thu gi do',
      candidates: [weakCandidate],
      selectedProductId: weakCandidate.productId,
      requestedUnit: 'bịch',
      qty: 2,
      sameAsLastOrder: true,
      lastOrderProductIds: new Set([weakCandidate.productId]),
    });
    expect(res.decision).not.toBe('auto_accept');
  });
});
