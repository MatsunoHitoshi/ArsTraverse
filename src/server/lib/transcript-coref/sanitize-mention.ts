const JUNK_TOKENS = new Set(["null", "undefined", "speaker", "none", "nil", "nan", "na"]);

const TYPE_LABEL = /^[\p{L}][\p{L}\p{N}_]*$/u;
const NAME_FORM = /^[\p{L}\p{N}\s\u30fb\u00b7\u30fc\-‐–—]+$/u;

/** 型名として使えるラベルだけを残す。先頭の記号や null / speaker は捨てる。 */
export function sanitizeTypeLabel(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (!TYPE_LABEL.test(trimmed)) return null;
  if (JUNK_TOKENS.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

/** 空、記号だけ、null / speaker だけの normalizedForm は捨てる。 */
export function sanitizeNormalizedForm(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (trimmed.length === 0 || !NAME_FORM.test(trimmed)) return null;
  const letters = trimmed.replace(/[\s\u30fb\u00b7\u30fc\-‐–—]+/gu, "");
  if (letters.length === 0 || JUNK_TOKENS.has(letters.toLowerCase())) return null;
  return trimmed;
}
