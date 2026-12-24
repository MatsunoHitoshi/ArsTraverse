import { describe, expect, it } from "vitest";
import { findAllQuoteOffsetsLoose, findQuoteOffset, findQuoteOffsetLoose } from "./quote-offset";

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

  it("leaves exact matching unchanged and strips spaces and punctuation only in the loose finder", () => {
    const text = "僕は、山田です。";
    expect(findQuoteOffset(text, "僕は山田です")).toBeNull();
    const loose = findQuoteOffsetLoose(text, "僕は山田です");
    expect(loose).not.toBeNull();
    expect(text.slice(loose?.startOffset, loose?.endOffset)).toBe("僕は、山田です");
    expect(findQuoteOffsetLoose(text, "存在しない")).toBeNull();
  });

  it("returns every loose occurrence in order", () => {
    const text = "alpha\nxx\nalpha";
    expect(findAllQuoteOffsetsLoose(text, "alpha")).toEqual([
      { startOffset: 0, endOffset: 5 },
      { startOffset: 9, endOffset: 14 },
    ]);
    expect(findAllQuoteOffsetsLoose("僕は、山田です。また僕は、山田です。", "僕は山田です").map((span) => span.startOffset)).toEqual([
      0, 10,
    ]);
  });
});
