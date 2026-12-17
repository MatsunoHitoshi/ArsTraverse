import { describe, expect, it } from "vitest";
import { ExtractKGFromTranscriptInputSchema, MentionSchema } from "./schema";

describe("ExtractKGFromTranscriptInputSchema", () => {
  const speaker = { speakerId: "s1", displayName: "山田" };

  it("fills option defaults and isContext", () => {
    const parsed = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [speaker],
      segments: [
        {
          segmentId: "seg1",
          speakerId: "s1",
          startMs: 0,
          endMs: 1000,
          text: "こんにちは",
        },
      ],
    });
    expect(parsed.options).toEqual({
      resolveSpeakerSelfReference: true,
      emitUnresolved: true,
      honorificStrip: "both",
      overlayPlainText: false,
      skipTranslation: false,
    });
    expect(parsed.segments[0]?.isContext).toBe(false);
  });

  it("rejects an unknown speaker and a reversed time span", () => {
    expect(
      ExtractKGFromTranscriptInputSchema.safeParse({
        speakers: [speaker],
        segments: [
          {
            segmentId: "seg1",
            speakerId: "missing",
            startMs: 0,
            endMs: 1,
            text: "x",
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      ExtractKGFromTranscriptInputSchema.safeParse({
        speakers: [speaker],
        segments: [
          {
            segmentId: "seg1",
            speakerId: "s1",
            startMs: 10,
            endMs: 1,
            text: "x",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects a mention whose offsets run backwards", () => {
    expect(
      MentionSchema.safeParse({
        mentionId: "m1",
        segmentId: "seg1",
        speakerId: "s1",
        surface: "山田",
        startOffset: 4,
        endOffset: 1,
        kind: "name",
      }).success,
    ).toBe(false);
  });
});
