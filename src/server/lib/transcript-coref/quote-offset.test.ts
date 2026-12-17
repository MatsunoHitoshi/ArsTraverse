import { describe, expect, it } from "vitest";
import { findQuoteOffset } from "./quote-offset";

describe("findQuoteOffset", () => {
  const text = "山田さんが来た。山田さんは帰った。";
  const quote = "山田さん";
  const first = text.indexOf(quote);
  const second = text.indexOf(quote, first + 1);

  it("returns null when the quote is missing or empty", () => {
    expect(findQuoteOffset(text, "存在しない引用", 0)).toBeNull();
    expect(findQuoteOffset(text, "", 0)).toBeNull();
    expect(findQuoteOffset("", quote, 0)).toBeNull();
  });

  it("returns the only match", () => {
    expect(findQuoteOffset("今日は晴れです。", "晴れ", null)).toEqual({
      startOffset: 3,
      endOffset: 5,
    });
  });

  it("picks the earliest span when there is no hint, and the closest span otherwise", () => {
    expect(findQuoteOffset(text, quote, null)).toEqual({
      startOffset: first,
      endOffset: first + quote.length,
    });
    expect(findQuoteOffset(text, quote, undefined)).toEqual({
      startOffset: first,
      endOffset: first + quote.length,
    });
    expect(findQuoteOffset(text, quote, second)).toEqual({
      startOffset: second,
      endOffset: second + quote.length,
    });
    const midpoint = (first + second) / 2;
    expect(findQuoteOffset(text, quote, midpoint)?.startOffset).toBe(first);
  });

  it("finds a quote that differs only by NFKC", () => {
    const fullwidth = "ＡＢＣですＡＢＣ";
    const hint = fullwidth.indexOf("Ａ", 1);
    expect(findQuoteOffset(fullwidth, "ABC", null)?.startOffset).toBe(0);
    expect(findQuoteOffset(fullwidth, "ABC", hint)?.startOffset).toBe(hint);
  });
});
