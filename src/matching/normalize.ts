export const COMMON_ABBREVIATIONS: Record<string, string> = {
  vs: 'voi',
  ko: 'khong',
  k: 'khong',
  dc: 'duoc',
  dk: 'duoc',
  trc: 'truoc',
  sz: 'size',
  sl: 'so luong',
};

const PACKAGING_UNIT_WORDS = new Set([
  'bich',
  'goi',
  'thung',
  'hu',
  'chai',
  'lon',
  'can',
  'bao',
  'hop',
  'cay',
  'loc',
  'tui',
  'cuon',
  'cai',
  'chiec',
  'kg',
  'g',
  'gr',
  'ml',
  'l',
  'lit',
  'oz',
  'cc',
]);

const PACK_SPEC_RE =
  /(?:^|(?<=\s))(\d+(?:[.,]\d+)?)\s*(kg|gr|g|ml|lit|l|oz|cc)(?=$|\s|[,;.)])/gi;

export function normalizeVietnamese(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeAccented(input: string): string {
  return input.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function hasVietnameseDiacritics(input: string): boolean {
  return normalizeAccented(input) !== normalizeVietnamese(input);
}

export function expandAbbreviations(
  normText: string,
  dict: Record<string, string>,
): string {
  const merged: Record<string, string> = { ...COMMON_ABBREVIATIONS };
  for (const [k, v] of Object.entries(dict)) {
    const key = normalizeVietnamese(k);
    const val = normalizeVietnamese(v);
    if (key.length > 0 && val.length > 0) {
      merged[key] = val;
    }
  }

  const tokens = normText.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';

  // Longest multi-word abbreviation match first, strictly on whole-token boundaries
  const entries = Object.entries(merged)
    .map(([k, v]) => ({ keyTokens: k.split(' '), valTokens: v.split(' ') }))
    .sort((a, b) => b.keyTokens.length - a.keyTokens.length);

  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    let matched = false;
    for (const entry of entries) {
      const len = entry.keyTokens.length;
      if (i + len > tokens.length) continue;
      let ok = true;
      for (let j = 0; j < len; j++) {
        if (tokens[i + j] !== entry.keyTokens[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        out.push(...entry.valTokens);
        i += len;
        matched = true;
        break;
      }
    }
    if (!matched) {
      const tok = tokens[i];
      if (tok !== undefined) out.push(tok);
      i += 1;
    }
  }

  return out.join(' ');
}

function canonicalizeSpec(numRaw: string, unitRaw: string): string {
  const num = Number(numRaw.replace(',', '.'));
  const unit = unitRaw.toLowerCase();

  if ((unit === 'g' || unit === 'gr') && num >= 1000 && num % 100 === 0) {
    return `${num / 1000}kg`;
  }
  if (unit === 'gr') return `${num}g`;
  if (unit === 'lit') return `${num}l`;
  if (unit === 'ml' && num >= 1000 && num % 100 === 0) {
    return `${num / 1000}l`;
  }
  return `${num}${unit}`;
}

export function extractPackSpec(text: string): {
  stripped: string;
  specs: string[];
} {
  const specs: string[] = [];
  const stripped = text
    .replace(PACK_SPEC_RE, (_match, num: string, unit: string) => {
      specs.push(canonicalizeSpec(num, unit));
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();

  return { stripped, specs: [...new Set(specs)] };
}

export function isValidAlias(aliasNorm: string): boolean {
  const cleaned = normalizeVietnamese(aliasNorm);
  if (cleaned.length < 3) return false;

  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length === 0) return false;

  // Reject if every token is only a number, pack spec, or container unit word
  const hasProductWord = tokens.some((tok) => {
    if (/^\d+(?:[.,]\d+)?$/.test(tok)) return false;
    if (/^\d+(?:[.,]\d+)?(?:kg|gr|g|ml|lit|l|oz|cc)$/.test(tok)) return false;
    if (PACKAGING_UNIT_WORDS.has(tok)) return false;
    return true;
  });

  return hasProductWord;
}
