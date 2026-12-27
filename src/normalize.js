/**
 * Normalizes a string for track/artist/album comparison:
 * strips diacritics, featured artist suffixes, bracketed noise (remaster/explicit/etc.),
 * punctuation, and collapses whitespace.
 */
export function normalizeText(value) {
  if (!value) return '';
  return String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(feat\.?|ft\.?|featuring|with)\b.*$/gi, ' ')
    .replace(/[\(\[\{][^)\]\}]*(remaster(ed)?|deluxe|explicit|clean|single|version|edition|bonus|mono|stereo|dolby\s*atmos|atmos|hi-?res|lossless|spatial)[^)\]\}]*[\)\]\}]/gi, ' ')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Normalizes an ISRC code (12 alphanumeric characters, uppercase).
 */
export function normalizeIsrc(value) {
  if (!value) return '';
  const cleaned = String(value).replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(cleaned) ? cleaned : '';
}

/**
 * Extracts first valid ISRC from music-metadata's common.isrc array or string.
 */
export function extractIsrc(common = {}) {
  const candidates = [];
  if (Array.isArray(common.isrc)) candidates.push(...common.isrc);
  else if (common.isrc) candidates.push(common.isrc);
  for (const item of candidates) {
    const valid = normalizeIsrc(item);
    if (valid) return valid;
  }
  return '';
}

export function tokenize(value) {
  const norm = normalizeText(value);
  if (!norm) return [];
  return norm.split(/\s+/).filter(Boolean);
}

/**
 * Dice coefficient over word tokens (0..1), forgiving ordering and minor differences.
 */
export function tokenSimilarity(a, b) {
  const tokensA = tokenize(a);
  const tokensB = tokenize(b);
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let overlap = 0;
  for (const t of setA) {
    if (setB.has(t)) overlap++;
  }
  return (2 * overlap) / (setA.size + setB.size);
}

/**
 * Also checks normalized exact or substring inclusion for short titles / non-Latin scripts.
 */
export function titleSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const dice = tokenSimilarity(na, nb);
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return Math.max(dice, 0.72 + 0.25 * ratio);
  }
  return dice;
}

export function artistSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const dice = tokenSimilarity(na, nb);
  if (na.includes(nb) || nb.includes(na)) {
    return Math.max(dice, 0.85);
  }
  return dice;
}
