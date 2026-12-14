/**
 * 言語別の敬称・前置き・人称代名詞。
 * 解決器はここをデータとして読むだけで、特定の語をコードに埋め込まない。
 * 呼び出し側は `affixConfig` でリスト全体を差し替えられる。
 */
export type LanguageAffixConfig = {
  language: string;
  prefixes: readonly string[];
  suffixes: readonly string[];
  firstPerson: readonly string[];
  secondPerson: readonly string[];
};

export type CompiledAffixConfig = {
  prefixes: readonly string[];
  suffixes: readonly string[];
  firstPerson: ReadonlySet<string>;
  secondPerson: ReadonlySet<string>;
};

export const DEFAULT_AFFIX_CONFIG: readonly LanguageAffixConfig[] = [
  {
    language: "ja",
    prefixes: ["株式会社", "有限会社", "合同会社"],
    suffixes: ["さん", "さま", "様", "先生", "氏", "くん", "ちゃん", "殿", "君"],
    firstPerson: [
      "自分",
      "私",
      "僕",
      "俺",
      "わたし",
      "わたくし",
      "あたし",
      "我",
      "我々",
      "私たち",
      "僕たち",
      "俺たち",
      "僕ら",
      "俺ら",
    ],
    secondPerson: ["あなた", "君", "きみ", "お前", "おまえ", "あんた", "貴方", "そちら"],
  },
  {
    language: "en",
    prefixes: ["Mr.", "Mrs.", "Ms.", "Mx.", "Dr.", "Prof.", "Mr", "Mrs", "Ms", "Dr"],
    suffixes: ["Jr.", "Sr.", "Jr", "Sr"],
    firstPerson: ["I", "me", "my", "mine", "myself", "we", "us", "our", "ours", "ourselves"],
    secondPerson: ["you", "your", "yours", "yourself", "yourselves"],
  },
];

function normalizeAffix(value: string): string {
  return value.normalize("NFKC").trim();
}

function normalizePronounEntry(value: string): string {
  return normalizeAffix(value).toLowerCase();
}

function uniqueNonEmpty(values: readonly string[], normalize: (value: string) => string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = normalize(value);
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function byLengthThenText(a: string, b: string): number {
  if (a.length !== b.length) return b.length - a.length;
  return compareText(a, b);
}

export function compileAffixConfig(
  configs: readonly LanguageAffixConfig[] = DEFAULT_AFFIX_CONFIG,
): CompiledAffixConfig {
  const prefixes = uniqueNonEmpty(
    configs.flatMap((config) => config.prefixes),
    normalizeAffix,
  ).sort(byLengthThenText);
  const suffixes = uniqueNonEmpty(
    configs.flatMap((config) => config.suffixes),
    normalizeAffix,
  ).sort(byLengthThenText);
  return {
    prefixes,
    suffixes,
    firstPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.firstPerson),
        normalizePronounEntry,
      ),
    ),
    secondPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.secondPerson),
        normalizePronounEntry,
      ),
    ),
  };
}
