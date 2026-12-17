import { getTokenizer, type Tokenizer } from "kuromojin";
import { stripReadingHonorific } from "./reading-honorifics";
import { sanitizeReading } from "./sanitize-mention";

const KANA_ONLY =
  /^[\p{Script=Hiragana}\p{Script=Katakana}\p{White_Space}\u30fb\u00b7\u30fc]+$/u;
const HAN_CHAR = /\p{Script=Han}/u;
/** 連濁しうる清音の行。カ行・サ行・タ行・ハ行。 */
const RENDAKU_ONSET = new Set([
  "カ", "キ", "ク", "ケ", "コ",
  "サ", "シ", "ス", "セ", "ソ",
  "タ", "チ", "ツ", "テ", "ト",
  "ハ", "ヒ", "フ", "ヘ", "ホ",
]);
/** ラベルが固有名詞系のときだけ、連濁しうる漢字複合を LLM に回す。 */
const PROPER_NOUN_LABELS = new Set([
  "person",
  "per",
  "place",
  "location",
  "loc",
  "gpe",
  "facility",
  "organization",
  "organisation",
  "org",
  "company",
]);

/**
 * 形態素の読み。空と "*" は辞書が読みを持たない印として扱う。
 * 人名トークンは既定では確定しない。漢字の人名は辞書が一つの読みしか返さない。
 */
export type DictionarySurfaceToken = {
  word_type: string;
  surface_form: string;
  pos_detail_1: string;
  pos_detail_2: string;
  pos_detail_3: string;
  reading?: string;
};

export type DictionaryReadingOptions = {
  /**
   * 既定 false。true のとき姓（pos_detail_3 が "姓"）だけ辞書確定に含める。
   * 名やそれ以外の人名は確定しない。
   */
  acceptPersonSurname?: boolean;
  /** 既定 false。true のとき人名トークンも辞書の読みで確定する。検証用。 */
  acceptPersonName?: boolean;
  /** テスト用。渡したときは kuromojin をロードしない。 */
  tokenize?: (text: string) => readonly DictionarySurfaceToken[];
  /**
   * 名前ごとのラベル。Person / Place / Organization 等は固有名詞系。
   * 未指定の名前は、形態素に固有名詞が含まれるかで判断する。
   */
  labels?: Readonly<Record<string, string | null | undefined>>;
};

export type DictionaryReadingReason =
  | "kana_only"
  | "dictionary"
  | "empty"
  | "kana_invalid"
  | "surface_mismatch"
  | "unknown"
  | "reading_missing"
  | "person_name"
  | "kanji_compound";

export type DictionaryReadingDecision = {
  name: string;
  status: "resolved" | "unresolved";
  reading: string | null;
  reason: DictionaryReadingReason;
};

let tokenizerPromise: Promise<Tokenizer> | null = null;

function loadReadingTokenizer(): Promise<Tokenizer> {
  if (!tokenizerPromise) {
    tokenizerPromise = getTokenizer().catch((error: unknown) => {
      tokenizerPromise = null;
      throw error;
    });
  }
  return tokenizerPromise;
}

function unresolved(name: string, reason: DictionaryReadingReason): DictionaryReadingDecision {
  return { name, status: "unresolved", reading: null, reason };
}

function isKanaOnly(normalized: string): boolean {
  return normalized.length > 0 && KANA_ONLY.test(normalized);
}

function analysisStem(key: string): string {
  if (key.length === 0) return "";
  const stem = stripReadingHonorific(key);
  return stem.length > 0 ? stem : key;
}

/** かなだけの名前は形態素解析に回さない。それ以外は null。 */
function classifyWithoutDictionary(key: string, stem: string): DictionaryReadingDecision | null {
  if (key.length === 0) return unresolved(key, "empty");
  const normalized = stem.normalize("NFKC").trim();
  if (normalized.length === 0) return unresolved(key, "empty");
  if (!isKanaOnly(normalized)) return null;
  const reading = sanitizeReading(normalized);
  if (!reading) return unresolved(key, "kana_invalid");
  return { name: key, status: "resolved", reading, reason: "kana_only" };
}

function isKanjiSurface(surface: string): boolean {
  let seen = false;
  for (const char of surface) {
    if (!HAN_CHAR.test(char)) return false;
    seen = true;
  }
  return seen;
}

function readingOnset(reading: string): string {
  const first = [...reading.normalize("NFKC").trim()][0] ?? "";
  const code = first.codePointAt(0) ?? 0;
  if (code >= 0x3041 && code <= 0x3096) return String.fromCodePoint(code + 0x60);
  return first;
}

function canRendaku(reading: string | undefined): boolean {
  if (!reading) return false;
  return RENDAKU_ONSET.has(readingOnset(reading));
}

/** 連続する漢字形態素の境界で、後続の読みが連濁しうる。 */
function rendakuAtKanjiBoundary(tokens: readonly DictionarySurfaceToken[]): boolean {
  let previousKanji = false;
  for (const token of tokens) {
    const kanji = isKanjiSurface(token.surface_form);
    if (kanji && previousKanji && canRendaku(token.reading)) return true;
    previousKanji = kanji;
  }
  return false;
}

function hasProperNounToken(tokens: readonly DictionarySurfaceToken[]): boolean {
  return tokens.some((token) => token.pos_detail_1 === "固有名詞");
}

/** true は固有名詞系、false はそれ以外、null はラベルなし。 */
function properNounLabel(label: string | null | undefined): boolean | null {
  if (label == null) return null;
  const normalized = label.normalize("NFKC").trim().toLowerCase();
  if (normalized.length === 0) return null;
  return PROPER_NOUN_LABELS.has(normalized);
}

function isProperNounCompound(
  tokens: readonly DictionarySurfaceToken[],
  label: string | null | undefined,
): boolean {
  const labeled = properNounLabel(label);
  if (labeled === true) return true;
  if (labeled === false) return false;
  return hasProperNounToken(tokens);
}

function hasReading(token: DictionarySurfaceToken): boolean {
  const reading = token.reading?.trim();
  return reading !== undefined && reading.length > 0 && reading !== "*";
}

function isPersonNameToken(token: DictionarySurfaceToken): boolean {
  return token.pos_detail_1 === "固有名詞" && token.pos_detail_2 === "人名";
}

function personTokenBlocks(
  token: DictionarySurfaceToken,
  options: DictionaryReadingOptions | undefined,
): boolean {
  if (!isPersonNameToken(token)) return false;
  if (options?.acceptPersonName) return false;
  if (options?.acceptPersonSurname === true && token.pos_detail_3 === "姓") return false;
  return true;
}

function classifyWithTokenizer(
  key: string,
  stem: string,
  tokenize: (text: string) => readonly DictionarySurfaceToken[],
  options: DictionaryReadingOptions | undefined,
): DictionaryReadingDecision {
  const normalized = stem.normalize("NFKC").trim();
  const tokens = tokenize(normalized);
  if (tokens.length === 0) return unresolved(key, "unknown");
  const surface = tokens.map((token) => token.surface_form).join("");
  if (surface !== normalized) return unresolved(key, "surface_mismatch");
  if (tokens.some((token) => token.word_type !== "KNOWN")) return unresolved(key, "unknown");
  if (tokens.some((token) => !hasReading(token))) return unresolved(key, "reading_missing");
  if (tokens.some((token) => personTokenBlocks(token, options))) {
    return unresolved(key, "person_name");
  }
  const reading = sanitizeReading(tokens.map((token) => token.reading ?? "").join(""));
  if (!reading) return unresolved(key, "reading_missing");
  const label = options?.labels?.[key];
  if (
    rendakuAtKanjiBoundary(tokens) &&
    isProperNounCompound(tokens, label)
  ) {
    return { name: key, status: "unresolved", reading, reason: "kanji_compound" };
  }
  return { name: key, status: "resolved", reading, reason: "dictionary" };
}

async function dictionaryTokenizer(
  options: DictionaryReadingOptions | undefined,
): Promise<(text: string) => readonly DictionarySurfaceToken[]> {
  if (options?.tokenize) return options.tokenize;
  const tokenizer = await loadReadingTokenizer();
  return (text) => tokenizer.tokenizeForSentence(text);
}

/**
 * 名前ごとに辞書段の判定を返す。入力の順を保つ。判定名は渡された名前のまま。
 * 敬称を外した本体がかなだけなら形態素解析に掛けない。
 * 辞書が 1 トークンで持つ複合語の読みはそのトークンを使う。
 * 固有名詞系で、連続する漢字形態素の境界が連濁しうるときだけ LLM に回す。
 * そのときも連結した辞書読みを候補として残す。
 */
export async function resolveDictionaryReadings(
  names: readonly string[],
  options?: DictionaryReadingOptions,
): Promise<DictionaryReadingDecision[]> {
  const prepared = names.map((name) => {
    const key = name.trim();
    const stem = analysisStem(key);
    return { key, stem, kana: classifyWithoutDictionary(key, stem) };
  });
  const needsDictionary = prepared.some((item) => item.kana === null);
  const tokenize = needsDictionary ? await dictionaryTokenizer(options) : null;
  return prepared.map((item) => {
    if (item.kana) return item.kana;
    if (!tokenize) return unresolved(item.key, "unknown");
    return classifyWithTokenizer(item.key, item.stem, tokenize, options);
  });
}
