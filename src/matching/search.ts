import { sql, type Transaction } from 'kysely';
import type { Database } from '../db/types.js';
import {
  expandAbbreviations,
  extractPackSpec,
  hasVietnameseDiacritics,
  isValidAlias,
  normalizeAccented,
  normalizeVietnamese,
} from './normalize.js';

export type AliasMatchType =
  | 'customer_exact'
  | 'shared_unique'
  | 'shared_ambiguous'
  | 'other_customer'
  | 'none';

export type SpecMatch = 'exact' | 'mismatch' | 'none';

export interface CandidateUnit {
  id: string;
  unitName: string;
  baseQty: number;
  isDefault: boolean;
}

export interface SearchCandidate {
  productId: string;
  sku: string;
  name: string;
  nameNorm: string;
  category: string | null;
  wordSimilarity: number;
  similarity: number;
  accentedScore: number;
  aliasMatchType: AliasMatchType;
  specMatch: SpecMatch;
  productSpecs: string[];
  diacriticsAmbiguous: boolean;
  units: CandidateUnit[];
}

export interface SearchProductsInput {
  tenantId: string;
  query: string;
  customerId?: string;
  abbreviations?: Record<string, string>;
  limit?: number;
}

const SPEC_SQL_PATTERN =
  '\\m\\d+(?:[.,]\\d+)?\\s*(?:kg|gr|g|ml|lit|l|oz|cc)\\M';

function computeSpecMatch(
  querySpecs: string[],
  productSpecs: string[],
): SpecMatch {
  if (querySpecs.length === 0) return 'none';
  if (productSpecs.length === 0) return 'mismatch';
  const productSet = new Set(productSpecs);
  const allMatch = querySpecs.every((s) => productSet.has(s));
  return allMatch ? 'exact' : 'mismatch';
}

function aliasPriority(type: AliasMatchType): number {
  switch (type) {
    case 'customer_exact':
      return 4;
    case 'shared_unique':
      return 3;
    case 'shared_ambiguous':
      return 2;
    case 'other_customer':
      return 1;
    case 'none':
      return 0;
  }
}

export async function searchProducts(
  trx: Transaction<Database>,
  input: SearchProductsInput,
): Promise<SearchCandidate[]> {
  const limit = input.limit ?? 10;
  const rawNorm = normalizeVietnamese(input.query);
  if (!rawNorm) return [];

  const queryExpanded = expandAbbreviations(rawNorm, input.abbreviations ?? {});
  const { stripped: queryCoreRaw, specs: querySpecs } =
    extractPackSpec(queryExpanded);
  const queryCore = queryCoreRaw.length > 0 ? queryCoreRaw : queryExpanded;

  const withDiacritics = hasVietnameseDiacritics(input.query);
  const accentedFull = normalizeAccented(input.query);
  const { stripped: accentedCoreRaw } = extractPackSpec(accentedFull);
  const queryAccentedCore =
    accentedCoreRaw.length > 0 ? accentedCoreRaw : accentedFull;

  // 1. Exact alias lookup on raw norm, expanded norm, and spec-stripped core
  const aliasKeys = [
    ...new Set([rawNorm, queryExpanded, queryCore].filter((k) => k.length > 0)),
  ];
  const aliasRows = await trx
    .selectFrom('product_aliases')
    .select(['product_id', 'customer_id', 'alias_norm'])
    .where('alias_norm', 'in', aliasKeys)
    .execute();

  const customerExactSet = new Set<string>();
  const sharedByKey = new Map<string, Set<string>>();
  const otherCustomerSet = new Set<string>();

  for (const row of aliasRows) {
    if (row.customer_id === null) {
      let bucket = sharedByKey.get(row.alias_norm);
      if (!bucket) {
        bucket = new Set<string>();
        sharedByKey.set(row.alias_norm, bucket);
      }
      bucket.add(row.product_id);
    } else if (input.customerId && row.customer_id === input.customerId) {
      customerExactSet.add(row.product_id);
    } else {
      otherCustomerSet.add(row.product_id);
    }
  }

  const sharedUniqueSet = new Set<string>();
  const sharedAmbiguousSet = new Set<string>();
  for (const bucket of sharedByKey.values()) {
    if (bucket.size === 1) {
      for (const pid of bucket) sharedUniqueSet.add(pid);
    } else if (bucket.size > 1) {
      for (const pid of bucket) sharedAmbiguousSet.add(pid);
    }
  }

  // 2. Trigram ranking in Postgres across active products of this tenant (RLS-filtered)
  const scoredRows = await sql<{
    id: string;
    sku: string;
    name: string;
    name_norm: string;
    category: string | null;
    stripped_norm: string;
    word_sim: number;
    sim: number;
    accented_sim: number;
  }>`
    WITH base AS (
      SELECT
        p.id,
        p.sku,
        p.name,
        p.name_norm,
        p.category,
        trim(regexp_replace(regexp_replace(p.name_norm, ${SPEC_SQL_PATTERN}, ' ', 'gi'), '\\s+', ' ', 'g')) AS stripped_norm,
        trim(regexp_replace(regexp_replace(lower(p.name), ${SPEC_SQL_PATTERN}, ' ', 'gi'), '\\s+', ' ', 'g')) AS stripped_accented
      FROM products p
      WHERE p.active = true
    )
    SELECT
      id,
      sku,
      name,
      name_norm,
      category,
      stripped_norm,
      word_similarity(${queryCore}, CASE WHEN stripped_norm <> '' THEN stripped_norm ELSE name_norm END)::double precision AS word_sim,
      similarity(${queryCore}, CASE WHEN stripped_norm <> '' THEN stripped_norm ELSE name_norm END)::double precision AS sim,
      word_similarity(${queryAccentedCore}, CASE WHEN stripped_accented <> '' THEN stripped_accented ELSE lower(name) END)::double precision AS accented_sim
    FROM base
  `.execute(trx);

  // Also check fuzzy alias similarity so partial alias typos still enter candidates
  const fuzzyAliasRows = await sql<{ product_id: string; alias_sim: number }>`
    SELECT
      pa.product_id,
      MAX(word_similarity(${queryCore}, pa.alias_norm))::double precision AS alias_sim
    FROM product_aliases pa
    WHERE pa.customer_id IS NULL OR pa.customer_id = ${input.customerId ?? null}::uuid
    GROUP BY pa.product_id
  `.execute(trx);
  const fuzzyAliasMap = new Map(
    fuzzyAliasRows.rows.map((r) => [r.product_id, r.alias_sim]),
  );

  const enriched = scoredRows.rows.map((row) => {
    let aliasMatchType: AliasMatchType = 'none';
    if (customerExactSet.has(row.id)) {
      aliasMatchType = 'customer_exact';
    } else if (sharedUniqueSet.has(row.id) && !sharedAmbiguousSet.has(row.id)) {
      aliasMatchType = 'shared_unique';
    } else if (sharedAmbiguousSet.has(row.id)) {
      aliasMatchType = 'shared_ambiguous';
    } else if (otherCustomerSet.has(row.id)) {
      aliasMatchType = 'other_customer';
    }

    const { specs: productSpecs } = extractPackSpec(row.name_norm);
    const specMatch = computeSpecMatch(querySpecs, productSpecs);
    const aliasSim = fuzzyAliasMap.get(row.id) ?? 0;
    const effectiveWordSim = Math.max(row.word_sim, aliasSim);

    return {
      productId: row.id,
      sku: row.sku,
      name: row.name,
      nameNorm: row.name_norm,
      strippedNorm: row.stripped_norm,
      category: row.category,
      wordSimilarity: effectiveWordSim,
      similarity: row.sim,
      accentedScore: withDiacritics ? row.accented_sim : 0,
      aliasMatchType,
      specMatch,
      productSpecs,
    };
  });

  // Sort deterministically:
  // 1) exact alias priority (customer_exact > shared_unique > shared_ambiguous > other_customer > none)
  // 2) word_similarity DESC
  // 3) accentedScore DESC (only when customer typed diacritics)
  // 4) exact spec match tie-break when word_similarity is tied
  // 5) similarity DESC
  // 6) productId ASC for complete determinism
  enriched.sort((a, b) => {
    const ap =
      aliasPriority(b.aliasMatchType) - aliasPriority(a.aliasMatchType);
    if (ap !== 0) return ap;

    if (Math.abs(b.wordSimilarity - a.wordSimilarity) > 1e-6) {
      return b.wordSimilarity - a.wordSimilarity;
    }
    if (withDiacritics && Math.abs(b.accentedScore - a.accentedScore) > 1e-6) {
      return b.accentedScore - a.accentedScore;
    }
    const specRank = (s: SpecMatch) =>
      s === 'exact' ? 2 : s === 'none' ? 1 : 0;
    const sr = specRank(b.specMatch) - specRank(a.specMatch);
    if (sr !== 0) return sr;

    if (Math.abs(b.similarity - a.similarity) > 1e-6) {
      return b.similarity - a.similarity;
    }
    return a.productId.localeCompare(b.productId);
  });

  const top = enriched.slice(0, limit);
  if (top.length === 0) return [];

  // Detect diacritics ambiguity when customer omitted diacritics:
  // two or more top candidates share identical strippedNorm but differ in accented name.
  const normCounts = new Map<string, Set<string>>();
  for (const item of top) {
    let set = normCounts.get(item.strippedNorm);
    if (!set) {
      set = new Set<string>();
      normCounts.set(item.strippedNorm, set);
    }
    set.add(extractPackSpec(normalizeAccented(item.name)).stripped);
  }

  const productIds = top.map((c) => c.productId);
  const unitRows = await trx
    .selectFrom('product_units')
    .select(['id', 'product_id', 'unit_name', 'base_qty', 'is_default'])
    .where('product_id', 'in', productIds)
    .orderBy('is_default', 'desc')
    .orderBy('base_qty', 'asc')
    .execute();

  const unitsByProduct = new Map<string, CandidateUnit[]>();
  for (const u of unitRows) {
    let list = unitsByProduct.get(u.product_id);
    if (!list) {
      list = [];
      unitsByProduct.set(u.product_id, list);
    }
    list.push({
      id: u.id,
      unitName: u.unit_name,
      baseQty: u.base_qty,
      isDefault: u.is_default,
    });
  }

  return top.map((item) => {
    const distinctAccented = normCounts.get(item.strippedNorm)?.size ?? 0;
    const diacriticsAmbiguous = !withDiacritics && distinctAccented > 1;
    return {
      productId: item.productId,
      sku: item.sku,
      name: item.name,
      nameNorm: item.nameNorm,
      category: item.category,
      wordSimilarity: item.wordSimilarity,
      similarity: item.similarity,
      accentedScore: item.accentedScore,
      aliasMatchType: item.aliasMatchType,
      specMatch: item.specMatch,
      productSpecs: item.productSpecs,
      diacriticsAmbiguous,
      units: unitsByProduct.get(item.productId) ?? [],
    };
  });
}

export async function recordCustomerAlias(
  trx: Transaction<Database>,
  input: {
    tenantId: string;
    customerId: string;
    productId: string;
    rawPhrase: string;
  },
): Promise<boolean> {
  const aliasNorm = normalizeVietnamese(input.rawPhrase);
  if (!isValidAlias(aliasNorm)) return false;

  await trx
    .insertInto('product_aliases')
    .values({
      tenant_id: input.tenantId,
      customer_id: input.customerId,
      product_id: input.productId,
      alias_norm: aliasNorm,
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'customer_id', 'alias_norm'])
        .where('customer_id', 'is not', null)
        .doUpdateSet({ product_id: input.productId }),
    )
    .execute();

  return true;
}
