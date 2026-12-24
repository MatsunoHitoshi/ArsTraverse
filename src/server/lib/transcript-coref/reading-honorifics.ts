/**
 * 読み推定の前に外す敬称。言語ごとの表だけを持ち、個々の名前は持たない。
 * 会社名の前置きや代名詞はここには入れない。
 */
export const READING_HONORIFICS: readonly {
  language: string;
  prefixes: readonly string[];
  suffixes: readonly string[];
}[] = [
  {
    language: "ja",
    prefixes: [],
    suffixes: ["さん", "さま", "様", "先生", "氏", "くん", "ちゃん", "殿", "君"],
  },
  {
    language: "en",
    prefixes: ["Mr.", "Mrs.", "Ms.", "Mx.", "Dr.", "Prof.", "Mr", "Mrs", "Ms", "Mx", "Dr", "Prof"],
    suffixes: [],
  },
];

const ASCII_AFFIX = /^[\u0000-\u007F]+$/u;
const ASCII_BOUNDARY = /[\s.．]/u;

function byLengthDesc(a: string, b: string): number {
  if (a.length !== b.length) return b.length - a.length;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function uniqueAffixes(groups: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const group of groups) {
    for (const value of group) {
      const normalized = value.normalize("NFKC").trim();
      if (normalized.length === 0 || seen.has(normalized)) continue;
      seen.add(normalized);
      result.push(normalized);
    }
  }
  result.sort(byLengthDesc);
  return result;
}

const PREFIXES = uniqueAffixes(READING_HONORIFICS.map((row) => row.prefixes));
const SUFFIXES = uniqueAffixes(READING_HONORIFICS.map((row) => row.suffixes));

function boundaryAllows(value: string, affix: string, side: "prefix" | "suffix"): boolean {
  if (!ASCII_AFFIX.test(affix)) return true;
  if (value.length <= affix.length) return false;
  if (side === "prefix") {
    if (affix.endsWith(".")) return true;
    const next = value.charAt(affix.length);
    return ASCII_BOUNDARY.test(next) || !/[A-Za-z]/.test(next);
  }
  if (affix.startsWith(".")) return true;
  const previous = value.charAt(value.length - affix.length - 1);
  return ASCII_BOUNDARY.test(previous) || !/[A-Za-z]/.test(previous);
}

function hasStemContent(stem: string): boolean {
  return /[\p{L}\p{N}]/u.test(stem);
}

function stripOne(value: string): string | null {
  for (const prefix of PREFIXES) {
    if (!value.startsWith(prefix)) continue;
    if (!boundaryAllows(value, prefix, "prefix")) continue;
    const stem = value.slice(prefix.length).trim();
    if (!hasStemContent(stem)) continue;
    return stem;
  }
  for (const suffix of SUFFIXES) {
    if (!value.endsWith(suffix)) continue;
    if (!boundaryAllows(value, suffix, "suffix")) continue;
    const stem = value.slice(0, value.length - suffix.length).trim();
    if (!hasStemContent(stem)) continue;
    return stem;
  }
  return null;
}

/**
 * 先頭か末尾の敬称を、本体が残るあいだ外す。
 * 外すと空になる語、敬称そのもの、境界のない英字の続きは元のまま返す。
 */
export function stripReadingHonorific(name: string): string {
  let current = name.normalize("NFKC").trim();
  if (current.length === 0) return current;
  const limit = current.length + 1;
  for (let index = 0; index < limit; index += 1) {
    const next = stripOne(current);
    if (next === null) return current;
    current = next;
  }
  return current;
}
