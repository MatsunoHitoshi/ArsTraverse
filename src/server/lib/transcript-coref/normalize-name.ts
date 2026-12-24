import {
  type CompiledAffixConfig,
  compileAffixConfig,
} from "./affix-config";
import type { MentionKind } from "./schema";

const LEADING_EDGE = /^[\s"'「」『』“”‘’（）()[\]【】<>＜＞〈〉《》]+/u;
const TRAILING_EDGE = /[\s"'「」『』“”‘’（）()[\]【】<>＜＞〈〉《》]+$/u;
const KEY_SEPARATOR = /[\s\u3000\u30fb\u00b7\u2027\u2022\u2219\-‐–—―_./／]+/u;
const LONG_VOWEL = /\u30fc/g;
const ASCII_AFFIX = /^[\u0000-\u007F]+$/u;
const ASCII_BOUNDARY = /[\s.．]/;

export type NormalizedName = {
  display: string;
  key: string;
  tokens: string[];
  affixStripped: boolean;
};

export type PronounClass = "first" | "second";

export function stripEdges(value: string): string {
  let current = value.normalize("NFKC").trim();
  let previous = "";
  while (current !== previous) {
    previous = current;
    current = current.replace(LEADING_EDGE, "").replace(TRAILING_EDGE, "").trim();
  }
  return current;
}

function hasAsciiBoundary(value: string, affix: string, side: "prefix" | "suffix"): boolean {
  if (!ASCII_AFFIX.test(affix)) return true;
  if (side === "prefix") {
    const next = value.charAt(affix.length);
    if (next.length === 0) return false;
    return ASCII_BOUNDARY.test(next) || !/[A-Za-z]/.test(next);
  }
  const index = value.length - affix.length - 1;
  if (index < 0) return false;
  const prev = value.charAt(index);
  return ASCII_BOUNDARY.test(prev) || !/[A-Za-z]/.test(prev);
}

function stripOneAffix(value: string, compiled: CompiledAffixConfig): string | null {
  for (const prefix of compiled.prefixes) {
    if (!value.startsWith(prefix)) continue;
    if (!hasAsciiBoundary(value, prefix, "prefix")) continue;
    const stem = value.slice(prefix.length).trimStart();
    if (stem.length === 0) continue;
    return stem;
  }
  for (const suffix of compiled.suffixes) {
    if (!value.endsWith(suffix)) continue;
    if (!hasAsciiBoundary(value, suffix, "suffix")) continue;
    const stem = value.slice(0, value.length - suffix.length).trimEnd();
    if (stem.length === 0) continue;
    return stem;
  }
  return null;
}

export function stripHonorifics(value: string, compiled: CompiledAffixConfig): string {
  let current = value;
  const limit = value.length + 1;
  for (let i = 0; i < limit; i += 1) {
    const next = stripOneAffix(current, compiled);
    if (next === null) return current;
    current = next;
  }
  return current;
}

/** カタカナをひらがなにし、長音記号を除く。漢字はそのまま。 */
export function foldKana(value: string): string {
  const nfkc = value.normalize("NFKC").toLowerCase();
  let folded = "";
  for (const char of nfkc) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x30a1 && code <= 0x30f6) {
      folded += String.fromCodePoint(code - 0x60);
      continue;
    }
    folded += char;
  }
  return folded.replace(LONG_VOWEL, "");
}

const LONG_VOWEL_PAIRS: readonly (readonly [string, string])[] = [
  ["おお", "お"],
  ["おう", "お"],
  ["ええ", "え"],
  ["えい", "え"],
  ["いい", "い"],
  ["うう", "う"],
];

/** ひらがなの長音を一音に畳む。漢字はそのまま。比較専用で、表示名は変えない。 */
export function collapseLongVowels(value: string): string {
  let current = value;
  let previous = "";
  while (current !== previous) {
    previous = current;
    for (const [from, to] of LONG_VOWEL_PAIRS) {
      current = current.split(from).join(to);
    }
  }
  return current;
}

export function toNameKey(display: string): string {
  return foldKana(display).trim().split(KEY_SEPARATOR).join("");
}

/** 読みの比較キー。かなを畳み、長音を落とす。 */
export function toReadingKey(
  raw: string,
  compiled: CompiledAffixConfig = compileAffixConfig(),
  options?: { stripAffixes?: boolean },
): string {
  const named = normalizeName(raw, compiled, options);
  return collapseLongVowels(named.key);
}

export function isHiraganaKey(value: string): boolean {
  return /^[\u3041-\u3096]+$/u.test(value);
}

export function readingEditDistance(left: string, right: string): number {
  if (left === right) return 0;
  const a = [...left];
  const b = [...right];
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  const next = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    next[0] = i;
    const leftChar = a[i - 1];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = leftChar === b[j - 1] ? 0 : 1;
      const insert = (next[j - 1] ?? 0) + 1;
      const remove = (prev[j] ?? 0) + 1;
      const replace = (prev[j - 1] ?? 0) + cost;
      next[j] = Math.min(insert, remove, replace);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = next[j] ?? 0;
  }
  return prev[b.length] ?? 0;
}

export function toNameTokens(display: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of foldKana(display).trim().split(KEY_SEPARATOR)) {
    const token = part.trim();
    if (token.length < 2 || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

export function normalizeName(
  raw: string,
  compiled: CompiledAffixConfig = compileAffixConfig(),
  options?: { stripAffixes?: boolean },
): NormalizedName {
  const edged = stripEdges(raw);
  const stripAffixes = options?.stripAffixes !== false;
  const stripped = stripAffixes ? stripHonorifics(edged, compiled) : edged;
  const display = stripped.trim();
  return {
    display,
    key: toNameKey(display),
    tokens: toNameTokens(display),
    affixStripped: toNameKey(edged) !== toNameKey(display),
  };
}

export function normalizePronounToken(raw: string): string {
  return stripEdges(raw).toLowerCase();
}

export function classifyPronoun(
  mention: { kind: MentionKind; surface: string },
  compiled: CompiledAffixConfig,
): PronounClass | null {
  if (mention.kind === "pronoun_1st") return "first";
  if (mention.kind === "pronoun_2nd") return "second";
  if (mention.kind !== "name") return null;
  const token = normalizePronounToken(mention.surface);
  if (compiled.firstPerson.has(token)) return "first";
  if (compiled.secondPerson.has(token)) return "second";
  return null;
}

/**
 * 複数形の一人称・二人称。`plural` が true、または設定リストの複数形なら true。
 * 接尾辞は、その人称の語幹に付いているときだけ見る。
 */
export function isPluralPronoun(
  mention: { surface: string; normalizedForm?: string; plural?: boolean },
  person: PronounClass,
  compiled: CompiledAffixConfig,
): boolean {
  if (mention.plural === true) return true;
  if (matchesPluralForm(mention.surface, person, compiled)) return true;
  const normalized = mention.normalizedForm?.trim();
  return normalized !== undefined && normalized.length > 0 && matchesPluralForm(normalized, person, compiled);
}

/** 設定リスト上の代名詞・直示。語幹に複数接尾辞が付いた形も含む。 */
export function isListedReferringExpression(value: string, compiled: CompiledAffixConfig): boolean {
  const token = normalizePronounToken(value);
  if (token.length === 0) return false;
  if (
    compiled.thirdPerson.has(token) ||
    compiled.deixis.has(token) ||
    compiled.firstPerson.has(token) ||
    compiled.singularFirstPerson.has(token) ||
    compiled.secondPerson.has(token) ||
    compiled.pluralFirstPerson.has(token) ||
    compiled.pluralSecondPerson.has(token)
  ) {
    return true;
  }
  for (const suffix of compiled.pluralSuffixes) {
    if (!token.endsWith(suffix)) continue;
    const stem = token.slice(0, token.length - suffix.length);
    if (stem.length === 0) continue;
    if (
      compiled.thirdPerson.has(stem) ||
      compiled.firstPerson.has(stem) ||
      compiled.secondPerson.has(stem)
    ) {
      return true;
    }
  }
  return false;
}

function matchesPluralForm(raw: string, person: PronounClass, compiled: CompiledAffixConfig): boolean {
  const token = normalizePronounToken(raw);
  if (token.length === 0) return false;
  const listed = person === "first" ? compiled.pluralFirstPerson : compiled.pluralSecondPerson;
  if (listed.has(token)) return true;
  const stems = person === "first" ? compiled.firstPerson : compiled.secondPerson;
  for (const suffix of compiled.pluralSuffixes) {
    if (!token.endsWith(suffix)) continue;
    const stem = token.slice(0, token.length - suffix.length);
    if (stem.length > 0 && stems.has(stem)) return true;
  }
  return false;
}

function isIdeographKey(value: string): boolean {
  if (value.length === 0) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x3400 || code > 0x9fff) return false;
  }
  return true;
}

/**
 * 完全一致以外の候補。
 * 空白を持たない表記（CJK など）は、短い方が長い方の接頭辞であるときだけ。
 * 空白や中黒で分かれる表記は、言及キーが相手のトークンそのものであるときだけ。
 * 「john」が「johnson」に吸われる接頭辞一致はしない。
 */
export function isPartialNameMatch(
  mentionKey: string,
  anchorKey: string,
  anchorTokens: readonly string[],
): boolean {
  if (mentionKey.length < 2 || mentionKey === anchorKey) return false;
  const cjkPrefix =
    isIdeographKey(mentionKey) &&
    isIdeographKey(anchorKey) &&
    anchorKey.length > mentionKey.length &&
    anchorKey.startsWith(mentionKey);
  if (cjkPrefix) return true;
  return anchorTokens.includes(mentionKey);
}
