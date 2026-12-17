import { getTokenizer, type Tokenizer } from "kuromojin";
import { stripReadingHonorific } from "./reading-honorifics";
import { sanitizeReading } from "./sanitize-mention";

const KANA_ONLY =
  /^[\p{Script=Hiragana}\p{Script=Katakana}\p{White_Space}\u30fb\u00b7\u30fc]+$/u;
const HAN_CHAR = /\p{Script=Han}/u;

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

/** 漢字形態素が 2 つ以上続くと、連結した読みは連濁や熟字訓で揺れうる。 */
function hasConsecutiveKanjiTokens(tokens: readonly DictionarySurfaceToken[]): boolean {
  let run = 0;
  for (const token of tokens) {
    if (!isKanjiSurface(token.surface_form)) {
      run = 0;
      continue;
    }
    run += 1;
    if (run >= 2) return true;
  }
  return false;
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
  if (hasConsecutiveKanjiTokens(tokens)) return unresolved(key, "kanji_compound");
  const reading = sanitizeReading(tokens.map((token) => token.reading ?? "").join(""));
  if (!reading) return unresolved(key, "reading_missing");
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
 * 漢字形態素が連続して割れた複合語は連結せず、呼び出し側が LLM に回す。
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
