import { TRANSCRIPT_MENTION_LABELS } from "./llm-window-schema";
import { foldKana } from "./normalize-name";

const JUNK_TOKENS = new Set(["null", "undefined", "speaker", "none", "nil", "nan", "na"]);
const ALLOWED_LABELS = new Set<string>(TRANSCRIPT_MENTION_LABELS);

const TYPE_LABEL = /^[\p{L}][\p{L}\p{N}_]*$/u;
const NAME_CORE = /[\p{L}\p{N}]/u;
const NAME_NOISE = /[^\p{L}\p{N}\s\u30fb\u00b7\u30fc\-‐–—]+/gu;

/** 型名として使えるラベルだけを残す。先頭の記号や null / speaker は捨てる。 */
export function sanitizeTypeLabel(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (!TYPE_LABEL.test(trimmed)) return null;
  if (JUNK_TOKENS.has(trimmed.toLowerCase())) return null;
  if (!ALLOWED_LABELS.has(trimmed)) return null;
  return trimmed;
}

const KANA_READING = /^[\p{Script=Hiragana}\p{Script=Katakana}\s\u30fb\u30fc]+$/u;
const READING_GAP = /[\s\u30fb]+/u;

/** 名前の読み。かな以外は捨て、カタカナはひらがなにする。 */
export function sanitizeReading(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0 || !KANA_READING.test(trimmed)) return null;
  const folded = foldKana(trimmed).split(READING_GAP).join("");
  if (folded.length === 0 || JUNK_TOKENS.has(folded)) return null;
  return folded;
}

/**
 * 空、記号だけ、null / speaker だけの normalizedForm は捨てる。
 * 括弧などの混入は、文字が残るなら削って残す。一文字の名前や数字も残す。
 */
export function sanitizeNormalizedForm(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0 || !NAME_CORE.test(trimmed)) return null;
  const cleaned = trimmed.replace(NAME_NOISE, " ").replace(/\s+/gu, " ").trim();
  const letters = cleaned.replace(/[\s\u30fb\u00b7\u30fc\-‐–—]+/gu, "");
  if (letters.length === 0 || JUNK_TOKENS.has(letters.toLowerCase())) return null;
  return cleaned;
}
