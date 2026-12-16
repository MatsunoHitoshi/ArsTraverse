import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "./schema";
import { estimateTokens, splitTranscriptIntoWindows } from "./windows";

function segment(
  segmentId: string,
  text: string,
  isContext = false,
): TranscriptSegment {
  return {
    segmentId,
    speakerId: "s1",
    startMs: 0,
    endMs: 1000,
    text,
    isContext,
  };
}

describe("estimateTokens", () => {
  it("counts CJK as one token and other characters more cheaply", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("あいう")).toBe(3);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

describe("splitTranscriptIntoWindows", () => {
  it("splits only on utterance boundaries and keeps context with the following primary", () => {
    const primaryA = "あいうえおかきくけこ";
    const primaryB = "さしすせそたちつてと";
    const windows = splitTranscriptIntoWindows(
      [
        segment("c0", "前文", true),
        segment("p1", primaryA),
        segment("mid", "注", true),
        segment("p2", primaryB),
      ],
      { maxTokens: 15, contextTokens: 10 },
    );

    expect(windows.map((window) => window.windowId)).toEqual(["window:0", "window:1"]);
    expect(windows[0]?.segments.map((item) => [item.segmentId, item.windowRole])).toEqual([
      ["c0", "context"],
      ["p1", "primary"],
    ]);
    expect(windows[1]?.segments.map((item) => [item.segmentId, item.windowRole])).toEqual([
      ["p1", "context"],
      ["mid", "context"],
      ["p2", "primary"],
    ]);
    expect(windows[1]?.segments[0]?.isContext).toBe(false);
    expect(windows[0]?.estimatedTokens).toBe(
      estimateTokens("前文") + estimateTokens(primaryA),
    );
  });

  it("keeps an oversized utterance in one window and can disable overlap", () => {
    const longText = "あ".repeat(30);
    const windows = splitTranscriptIntoWindows(
      [segment("p1", longText), segment("p2", "い")],
      { maxTokens: 10, contextTokens: 0 },
    );
    expect(windows).toHaveLength(2);
    expect(windows[0]?.segments.map((item) => item.segmentId)).toEqual(["p1"]);
    expect(windows[1]?.segments.map((item) => item.segmentId)).toEqual(["p2"]);
  });

  it("keeps a context-only transcript in one window", () => {
    const windows = splitTranscriptIntoWindows([segment("c0", "前置きだけ", true)]);
    expect(windows).toHaveLength(1);
    expect(windows[0]?.segments[0]?.windowRole).toBe("context");
  });
});
