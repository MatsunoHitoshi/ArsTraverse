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
  /**
   * 話者 ID へ推定してよい、はっきりした単数の一人称。
   * 再帰（自分・自身・myself）と複数（私たち・we）は入れない。
   * 未指定のときは、その推定をしない。
   */
  singularFirstPerson?: readonly string[];
  /** 語幹の後ろに付くと複数になる接尾辞。一人称・二人称の語幹に付いたときだけ複数とみなす。 */
  pluralSuffixes?: readonly string[];
  /** 語幹と接尾辞では表せない複数の一人称。 */
  pluralFirstPerson?: readonly string[];
  /** 語幹と接尾辞では表せない複数の二人称。 */
  pluralSecondPerson?: readonly string[];
  /** 三人称。normalizedForm がこの語なら新しい実体にも既存実体にも結ばない。 */
  thirdPerson?: readonly string[];
  /** 直示。三人称と同じ扱い。 */
  deixis?: readonly string[];
};

export type CompiledAffixConfig = {
  prefixes: readonly string[];
  suffixes: readonly string[];
  firstPerson: ReadonlySet<string>;
  secondPerson: ReadonlySet<string>;
  singularFirstPerson: ReadonlySet<string>;
  pluralSuffixes: readonly string[];
  pluralFirstPerson: ReadonlySet<string>;
  pluralSecondPerson: ReadonlySet<string>;
  thirdPerson: ReadonlySet<string>;
  deixis: ReadonlySet<string>;
};

/** 共参照・同一性を表す関係型。両端が同じ実体なら graph にも未解決にも残さない。 */
export const DEFAULT_COREF_RELATION_TYPES = [
  "COREFERS_TO",
  "SAME_AS",
  "IDENTICAL_TO",
  "ALIAS_OF",
] as const;

/**
 * 人物を表すラベル。比較は NFKC・trim・小文字化のあとなので、Person と person は同じ。
 * 呼び出し側は `options.personLabels` でリスト全体を差し替えられる。
 */
export const DEFAULT_PERSON_LABELS = ["Person"] as const;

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
      "うち",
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
    singularFirstPerson: ["私", "僕", "俺", "わたし", "わたくし", "あたし", "ぼく", "おれ"],
    secondPerson: ["あなた", "君", "きみ", "お前", "おまえ", "あんた", "貴方", "そちら"],
    pluralSuffixes: ["たち", "達", "ら", "ども"],
    pluralFirstPerson: ["我々"],
    pluralSecondPerson: [],
    thirdPerson: ["彼", "彼女", "あいつ", "そいつ", "こいつ"],
    deixis: ["これ", "それ", "あれ", "この", "その", "あの", "ここ", "そこ", "あそこ"],
  },
  {
    language: "en",
    prefixes: ["Mr.", "Mrs.", "Ms.", "Mx.", "Dr.", "Prof.", "Mr", "Mrs", "Ms", "Dr"],
    suffixes: ["Jr.", "Sr.", "Jr", "Sr"],
    firstPerson: ["I", "me", "my", "mine", "myself", "we", "us", "our", "ours", "ourselves"],
    singularFirstPerson: ["I", "me"],
    secondPerson: ["you", "your", "yours", "yourself", "yourselves"],
    pluralSuffixes: [],
    pluralFirstPerson: ["we", "us", "our", "ours", "ourselves"],
    pluralSecondPerson: ["you all", "you guys", "yourselves", "y'all"],
    thirdPerson: ["he", "she", "they", "him", "her", "them", "his", "hers", "their", "theirs", "himself", "herself", "themselves"],
    deixis: ["this", "that", "these", "those", "here", "there"],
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
    singularFirstPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.singularFirstPerson ?? []),
        normalizePronounEntry,
      ),
    ),
    secondPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.secondPerson),
        normalizePronounEntry,
      ),
    ),
    pluralSuffixes: uniqueNonEmpty(
      configs.flatMap((config) => config.pluralSuffixes ?? []),
      normalizePronounEntry,
    ).sort(byLengthThenText),
    pluralFirstPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.pluralFirstPerson ?? []),
        normalizePronounEntry,
      ),
    ),
    pluralSecondPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.pluralSecondPerson ?? []),
        normalizePronounEntry,
      ),
    ),
    thirdPerson: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.thirdPerson ?? []),
        normalizePronounEntry,
      ),
    ),
    deixis: new Set(
      uniqueNonEmpty(
        configs.flatMap((config) => config.deixis ?? []),
        normalizePronounEntry,
      ),
    ),
  };
}

export function compileCorefRelationTypes(types: readonly string[] = DEFAULT_COREF_RELATION_TYPES): ReadonlySet<string> {
  const compiled = new Set<string>();
  for (const type of types) {
    const normalized = type.normalize("NFKC").trim().toUpperCase();
    if (normalized.length === 0) continue;
    compiled.add(normalized);
  }
  return compiled;
}

export function isCorefRelationType(type: string, types: ReadonlySet<string>): boolean {
  const normalized = type.normalize("NFKC").trim().toUpperCase();
  return normalized.length > 0 && types.has(normalized);
}

export function compilePersonLabels(labels: readonly string[] = DEFAULT_PERSON_LABELS): ReadonlySet<string> {
  const compiled = new Set<string>();
  for (const label of labels) {
    const normalized = label.normalize("NFKC").trim().toLowerCase();
    if (normalized.length === 0) continue;
    compiled.add(normalized);
  }
  return compiled;
}

export function isPersonLabel(label: string, labels: ReadonlySet<string>): boolean {
  const normalized = label.normalize("NFKC").trim().toLowerCase();
  return normalized.length > 0 && labels.has(normalized);
}
