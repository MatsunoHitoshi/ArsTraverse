export type QuoteOffset = {
  startOffset: number;
  endOffset: number;
};

/**
 * `quote` が `text` に現れる位置を、元の UTF-16 オフセットで返す。
 * 0 件は null。複数件は `hintOffset` に最も近い開始位置、同距離ならより前。
 * ヒントが無いときは最も前。完全一致が無ければ NFKC で揃えてから探す。
 */
export function findQuoteOffset(
  text: string,
  quote: string,
  hintOffset?: number | null,
): QuoteOffset | null {
  if (quote.length === 0) return null;
  const exact = collectExactSpans(text, quote);
  const spans = exact.length > 0 ? exact : collectNormalizedSpans(text, quote);
  return pickSpan(spans, hintOffset);
}

/** 完全一致、無ければ NFKC 一致の位置を、出現順ですべて返す。 */
export function findAllQuoteOffsets(text: string, quote: string): QuoteOffset[] {
  if (quote.length === 0) return [];
  const exact = collectExactSpans(text, quote);
  return exact.length > 0 ? exact : collectNormalizedSpans(text, quote);
}

function collectExactSpans(text: string, quote: string): QuoteOffset[] {
  const spans: QuoteOffset[] = [];
  let from = 0;
  while (from <= text.length) {
    const found = text.indexOf(quote, from);
    if (found < 0) break;
    spans.push({ startOffset: found, endOffset: found + quote.length });
    from = found + 1;
  }
  return spans;
}

function collectNormalizedSpans(text: string, quote: string): QuoteOffset[] {
  const textMap = mapNormalized(text);
  const quoteMap = mapNormalized(quote);
  if (quoteMap.normalized.length === 0) return [];
  const spans: QuoteOffset[] = [];
  const seen = new Set<string>();
  let from = 0;
  while (from <= textMap.normalized.length) {
    const found = textMap.normalized.indexOf(quoteMap.normalized, from);
    if (found < 0) break;
    const endIndex = found + quoteMap.normalized.length - 1;
    const startOffset = textMap.startMap[found];
    const endOffset = textMap.endMap[endIndex];
    if (startOffset !== undefined && endOffset !== undefined) {
      const key = `${startOffset}:${endOffset}`;
      if (!seen.has(key)) {
        seen.add(key);
        spans.push({ startOffset, endOffset });
      }
    }
    from = found + 1;
  }
  return spans;
}

function mapNormalized(text: string): {
  normalized: string;
  startMap: number[];
  endMap: number[];
} {
  let normalized = "";
  const startMap: number[] = [];
  const endMap: number[] = [];
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) break;
    const original = String.fromCodePoint(codePoint);
    const next = original.normalize("NFKC");
    const start = index;
    const end = index + original.length;
    if (next.length > 0) {
      startMap.push(...Array.from({ length: next.length }, () => start));
      endMap.push(...Array.from({ length: next.length }, () => end));
    }
    normalized += next;
    index = end;
  }
  return { normalized, startMap, endMap };
}

const LOOSE_SKIP = /[\s\p{P}]/u;

/**
 * 完全一致と NFKC のあと、空白と句読点を除いて探す。
 * コアの引用位置は変えない。発話位置の検査だけで使う。
 */
export function findQuoteOffsetLoose(text: string, quote: string): QuoteOffset | null {
  const direct = findQuoteOffset(text, quote);
  if (direct) return direct;
  return collectLooseSpans(text, quote)[0] ?? null;
}

/**
 * 厳密一致があればその全位置、無ければ空白と句読点を除いた一致の全位置。
 * 連結発話の照合で、transcript 全体を一度だけ走査するために使う。
 */
export function findAllQuoteOffsetsLoose(text: string, quote: string): QuoteOffset[] {
  const direct = findAllQuoteOffsets(text, quote);
  if (direct.length > 0) return direct;
  return collectLooseSpans(text, quote);
}

function collectLooseSpans(text: string, quote: string): QuoteOffset[] {
  const textMap = mapSkipped(text);
  const quoteMap = mapSkipped(quote);
  if (quoteMap.normalized.length < 2) return [];
  const spans: QuoteOffset[] = [];
  const seen = new Set<string>();
  let from = 0;
  while (from <= textMap.normalized.length) {
    const found = textMap.normalized.indexOf(quoteMap.normalized, from);
    if (found < 0) break;
    const endIndex = found + quoteMap.normalized.length - 1;
    const startOffset = textMap.startMap[found];
    const endOffset = textMap.endMap[endIndex];
    if (startOffset !== undefined && endOffset !== undefined) {
      const key = `${startOffset}:${endOffset}`;
      if (!seen.has(key)) {
        seen.add(key);
        spans.push({ startOffset, endOffset });
      }
    }
    from = found + 1;
  }
  return spans;
}

function mapSkipped(text: string): {
  normalized: string;
  startMap: number[];
  endMap: number[];
} {
  let normalized = "";
  const startMap: number[] = [];
  const endMap: number[] = [];
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) break;
    const original = String.fromCodePoint(codePoint);
    const end = index + original.length;
    const next = original.normalize("NFKC");
    if (next.length > 0 && ![...next].every((char) => LOOSE_SKIP.test(char))) {
      const kept = [...next].filter((char) => !LOOSE_SKIP.test(char)).join("");
      startMap.push(...Array.from({ length: kept.length }, () => index));
      endMap.push(...Array.from({ length: kept.length }, () => end));
      normalized += kept;
    }
    index = end;
  }
  return { normalized, startMap, endMap };
}

function pickSpan(spans: readonly QuoteOffset[], hintOffset?: number | null): QuoteOffset | null {
  const first = spans[0];
  if (!first) return null;
  const sorted = [...spans].sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  const earliest = sorted[0];
  if (!earliest) return null;
  if (hintOffset === undefined || hintOffset === null) return earliest;
  let best = earliest;
  let bestDistance = Math.abs(earliest.startOffset - hintOffset);
  for (const span of sorted) {
    const distance = Math.abs(span.startOffset - hintOffset);
    if (distance < bestDistance) {
      best = span;
      bestDistance = distance;
    }
  }
  return best;
}
