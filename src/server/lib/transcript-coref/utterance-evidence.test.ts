import { describe, expect, it } from "vitest";
import type { PlainTextGraph } from "./schema";
import {
  applyUtteranceEvidence,
  compareUtteranceEvidence,
  parseUtteranceEvidenceInput,
  parseUtteranceEvidenceJson,
  stripQuoteSegmentMarkers,
  type UtteranceEvidenceSegment,
} from "./utterance-evidence";

const segments: UtteranceEvidenceSegment[] = [
  { segmentId: "s0", text: "one two", startMs: 0 },
  { segmentId: "s1", text: "three four", startMs: 1000 },
  { segmentId: "s2", text: "five six", startMs: 2000 },
  { segmentId: "s3", text: "seven eight", startMs: 3000 },
  { segmentId: "s4", text: "nine ten", startMs: 4000 },
];

function relation(
  id: string,
  properties: Record<string, unknown>,
): PlainTextGraph["relationships"][number] {
  return { id, type: "RELATED_TO", sourceId: "a", targetId: "b", properties };
}

function run(
  relationships: PlainTextGraph["relationships"],
  input: readonly UtteranceEvidenceSegment[] = segments,
  mode?: "strict" | "expanded",
) {
  return applyUtteranceEvidence({ nodes: [], relationships }, input, mode ? { mode } : undefined);
}

function propertiesOf(result: ReturnType<typeof run>, id: string): Record<string, unknown> | undefined {
  return result.graph.relationships.find((relation) => relation.id === id)?.properties;
}

describe("stripQuoteSegmentMarkers", () => {
  it("removes every segment marker and trims the quote", () => {
    expect(stripQuoteSegmentMarkers("  [seg:s1][seg:s2] three four  ")).toBe("three four");
    expect(stripQuoteSegmentMarkers("three [seg:s9] four")).toBe("three  four");
    expect(stripQuoteSegmentMarkers("three four")).toBe("three four");
  });
});

describe("applyUtteranceEvidence", () => {
  it("matches the named segment after removing markers and keeps that segment id", () => {
    const result = run([
      relation("r-marker", { segmentId: "s1", quote: "[seg:s2]\nthree four" }),
      relation("r-middle", { segmentId: "s1", quote: "three [seg:s9] four" }),
      relation("r-only-marker", { segmentId: "s1", quote: "[seg:s1]" }),
    ]);
    expect(propertiesOf(result, "r-marker")).toEqual({
      segmentId: "s1",
      quote: "three four",
      startMs: 1000,
      evidenceReasons: "segment_marker_stripped",
    });
    expect(propertiesOf(result, "r-middle")).toMatchObject({
      segmentId: "s1",
      quote: "three four",
      evidenceReasons: "segment_marker_stripped",
    });
    expect(String(propertiesOf(result, "r-marker")?.quote)).not.toContain("[seg:");
    expect(propertiesOf(result, "r-only-marker")).toBeUndefined();
    expect(result.warning?.reasons).toEqual([{ reason: "missing_quote", count: 1 }]);
    expect(result.adjustments.map((item) => item.relationId)).toEqual(["r-marker", "r-middle"]);
  });

  it("keeps an exact quote on the named segment and drops a stale reason", () => {
    const result = run([
      relation("r-exact", {
        segmentId: "s1",
        quote: "three four",
        evidenceReasons: "neighbor_segment",
      }),
    ]);
    expect(propertiesOf(result, "r-exact")).toEqual({
      segmentId: "s1",
      quote: "three four",
      startMs: 1000,
    });
    expect(result.adjustments).toEqual([]);
    expect(result.matchReasons).toEqual([]);
    expect(result.warning).toBeUndefined();
  });

  it("accepts a quote that differs by punctuation without recording a reassignment", () => {
    const result = run(
      [relation("r-loose", { segmentId: "s1", quote: "僕は山田です" })],
      [{ segmentId: "s1", text: "僕は、山田です。", startMs: 1200 }],
    );
    expect(propertiesOf(result, "r-loose")).toEqual({
      segmentId: "s1",
      quote: "僕は、山田です",
      startMs: 1200,
    });
  });

  it("reassigns segmentId to the nearest segment in order -1, +1, -2, +2", () => {
    const nearer = run([relation("r", { segmentId: "s2", quote: "hit" })], [
      { segmentId: "s0", text: "hit", startMs: 10 },
      { segmentId: "s1", text: "hit", startMs: 20 },
      { segmentId: "s2", text: "anchor", startMs: 30 },
      { segmentId: "s3", text: "hit", startMs: 40 },
    ]);
    expect(propertiesOf(nearer, "r")).toMatchObject({
      segmentId: "s1",
      startMs: 20,
      evidenceReasons: "neighbor_segment",
    });

    const negativeBeforePositive = run([relation("r", { segmentId: "s1", quote: "hit" })], [
      { segmentId: "s0", text: "hit", startMs: 10 },
      { segmentId: "s1", text: "anchor", startMs: 20 },
      { segmentId: "s2", text: "hit", startMs: 30 },
    ]);
    expect(propertiesOf(negativeBeforePositive, "r")).toMatchObject({ segmentId: "s0", startMs: 10 });

    const secondDistance = run([relation("r", { segmentId: "s2", quote: "hit" })], [
      { segmentId: "s0", text: "hit", startMs: 10 },
      { segmentId: "s1", text: "no", startMs: 20 },
      { segmentId: "s2", text: "anchor", startMs: 30 },
      { segmentId: "s3", text: "no", startMs: 40 },
      { segmentId: "s4", text: "hit", startMs: 50 },
    ]);
    expect(propertiesOf(secondDistance, "r")).toMatchObject({ segmentId: "s0", startMs: 10 });

    const positive = run([relation("r", { segmentId: "s1", quote: "five six" })]);
    expect(propertiesOf(positive, "r")).toEqual({
      segmentId: "s2",
      quote: "five six",
      startMs: 2000,
      evidenceReasons: "neighbor_segment",
    });
    expect(positive.adjustments).toEqual([
      {
        relationId: "r",
        fromSegmentId: "s1",
        toSegmentId: "s2",
        reasons: ["neighbor_segment"],
      },
    ]);
  });

  it("prefers the named segment over a neighbor that contains the same quote", () => {
    const result = run([relation("r", { segmentId: "s1", quote: "same" })], [
      { segmentId: "s0", text: "same", startMs: 1 },
      { segmentId: "s1", text: "same", startMs: 2 },
    ]);
    expect(propertiesOf(result, "r")).toEqual({ segmentId: "s1", quote: "same", startMs: 2 });
    expect(result.warning).toBeUndefined();
  });

  it("does not search farther than two segments", () => {
    const result = run([relation("r", { segmentId: "s1", quote: "nine ten" })]);
    expect(propertiesOf(result, "r")).toBeUndefined();
    expect(result.warning).toMatchObject({
      count: 1,
      relationIds: ["r"],
      reasons: [{ reason: "quote_not_found", count: 1 }],
    });
    expect(result.warning?.reasons.reduce((sum, item) => sum + item.count, 0)).toBe(result.warning?.count);
  });

  it("reassigns a concatenated match to the segment where the overlap starts", () => {
    const forward = run([relation("r", { segmentId: "s1", quote: "four five" })]);
    expect(propertiesOf(forward, "r")).toEqual({
      segmentId: "s1",
      quote: "four\nfive",
      startMs: 1000,
      evidenceReasons: "concatenated_segments",
    });

    const backward = run([relation("r", { segmentId: "s1", quote: "two three" })]);
    expect(propertiesOf(backward, "r")).toEqual({
      segmentId: "s0",
      quote: "two\nthree",
      startMs: 0,
      evidenceReasons: "concatenated_segments",
    });
    expect(backward.adjustments[0]).toEqual({
      relationId: "r",
      fromSegmentId: "s1",
      toSegmentId: "s0",
      reasons: ["concatenated_segments"],
    });
  });

  it("prefers a shorter concatenation nearer the named segment", () => {
    const result = run([relation("r", { segmentId: "s1", quote: "abcd" })], [
      { segmentId: "s0", text: "xx", startMs: 0 },
      { segmentId: "s1", text: "ab", startMs: 1000 },
      { segmentId: "s2", text: "cd", startMs: 2000 },
      { segmentId: "s3", text: "ef", startMs: 3000 },
    ]);
    expect(propertiesOf(result, "r")).toEqual({
      segmentId: "s1",
      quote: "ab\ncd",
      startMs: 1000,
      evidenceReasons: "concatenated_segments",
    });
  });

  it("does not join segments that are not consecutive", () => {
    const result = run([relation("r", { segmentId: "s1", quote: "leftright" })], [
      { segmentId: "s0", text: "left", startMs: 0 },
      { segmentId: "s1", text: "middle", startMs: 1 },
      { segmentId: "s2", text: "right", startMs: 2 },
    ]);
    expect(propertiesOf(result, "r")).toBeUndefined();
    expect(result.warning?.reasons).toEqual([{ reason: "quote_not_found", count: 1 }]);
  });

  it("records marker removal together with a neighbor reassignment", () => {
    const result = run([relation("r", { segment_id: "s1", quote: "[seg:somewhere] five six" })]);
    expect(propertiesOf(result, "r")).toEqual({
      segmentId: "s2",
      quote: "five six",
      startMs: 2000,
      evidenceReasons: "segment_marker_stripped,neighbor_segment",
    });
    expect(result.matchReasons).toEqual([
      { reason: "neighbor_segment", count: 1 },
      { reason: "segment_marker_stripped", count: 1 },
    ]);
    expect(result.warning).toBeUndefined();
  });

  it("uses normalized matching on a neighboring segment", () => {
    const result = run([relation("r", { segmentId: "s0", quote: "ABC" })], [
      { segmentId: "s0", text: "anchor", startMs: 0 },
      { segmentId: "s1", text: "ＡＢＣ", startMs: 8 },
    ]);
    expect(propertiesOf(result, "r")).toMatchObject({ segmentId: "s1", startMs: 8, quote: "ＡＢＣ" });
  });

  it("uses the last segment when ids are duplicated", () => {
    const result = run([relation("r", { segmentId: "s", quote: "new quote" })], [
      { segmentId: "s", text: "old", startMs: 1 },
      { segmentId: "s", text: "new quote", startMs: 2 },
    ]);
    expect(propertiesOf(result, "r")).toEqual({ segmentId: "s", quote: "new quote", startMs: 2 });
  });

  it("keeps unknown and missing ids rejected without searching other segments", () => {
    const result = run([
      relation("r-missing", {}),
      relation("r-unknown", { segmentId: "missing", quote: "three four", note: "keep" }),
      relation("r-no-quote", { segmentId: "s1" }),
    ]);
    expect(result.graph.relationships.map((item) => item.properties?.segmentId)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(propertiesOf(result, "r-unknown")).toEqual({ note: "keep" });
    expect(result.warning).toMatchObject({
      count: 3,
      reasons: [
        { reason: "missing_quote", count: 1 },
        { reason: "missing_segment_id", count: 1 },
        { reason: "unknown_segment_id", count: 1 },
      ],
    });
    expect(result.adjustments).toEqual([]);
  });

  it("does not widen the search when mode is strict", () => {
    const result = run(
      [
        relation("r-neighbor", { segmentId: "s1", quote: "five six" }),
        relation("r-marker", { segmentId: "s1", quote: "[seg:s1] three four" }),
        relation("r-join", { segmentId: "s1", quote: "four five" }),
      ],
      segments,
      "strict",
    );
    expect(result.graph.relationships.every((item) => item.properties?.segmentId === undefined)).toBe(true);
    expect(result.adjustments).toEqual([]);
    expect(result.warning?.reasons).toEqual([{ reason: "quote_not_found", count: 3 }]);
  });
});

describe("compareUtteranceEvidence", () => {
  it("counts strict misses that expanded checks recover, by reason", () => {
    const report = compareUtteranceEvidence({
      segments,
      relations: [
        { id: "exact", properties: { segmentId: "s1", quote: "three" } },
        { id: "marker", properties: { segmentId: "s1", quote: "[seg:s1] three four" } },
        { id: "neighbor", properties: { segmentId: "s1", quote: "five six" } },
        { id: "joined", properties: { segmentId: "s1", quote: "four five" } },
        { id: "far", properties: { segmentId: "s1", quote: "nine ten" } },
        { id: "blank", properties: { segmentId: "s1", quote: "   " } },
        { id: "unknown", properties: { segmentId: "missing", quote: "three four" } },
      ],
    });
    expect(report.strict).toEqual({
      relations: 7,
      validated: 1,
      invalid: 6,
      reasons: [
        { reason: "missing_quote", count: 1 },
        { reason: "quote_not_found", count: 4 },
        { reason: "unknown_segment_id", count: 1 },
      ],
    });
    expect(report.expanded).toEqual({
      relations: 7,
      validated: 4,
      invalid: 3,
      reasons: [
        { reason: "concatenated_segments", count: 1 },
        { reason: "missing_quote", count: 1 },
        { reason: "neighbor_segment", count: 1 },
        { reason: "quote_not_found", count: 1 },
        { reason: "segment_marker_stripped", count: 1 },
        { reason: "unknown_segment_id", count: 1 },
      ],
    });
    const failureTotal = report.expanded.reasons
      .filter((item) =>
        ["missing_segment_id", "unknown_segment_id", "missing_quote", "quote_not_found"].includes(item.reason),
      )
      .reduce((sum, item) => sum + item.count, 0);
    expect(failureTotal).toBe(report.expanded.invalid);
  });
});

describe("parseUtteranceEvidenceInput", () => {
  it("reads segments and relations from the supported shapes", () => {
    expect(
      parseUtteranceEvidenceInput({
        segments: [{ segmentId: "s", text: "alpha" }],
        relations: [{ segmentId: "s", quote: "alpha" }],
      }),
    ).toEqual({
      segments: [{ segmentId: "s", text: "alpha", startMs: 0 }],
      relations: [{ id: "relation:0", properties: { segmentId: "s", quote: "alpha" } }],
    });

    expect(
      parseUtteranceEvidenceInput({
        segments: [{ segmentId: "s", text: "alpha", startMs: 4 }],
        relationships: [{ id: "r", properties: { segment_id: "s", quote: "alpha" } }],
      }).relations,
    ).toEqual([{ id: "r", properties: { segment_id: "s", quote: "alpha" } }]);

    const fromGraph = parseUtteranceEvidenceInput({
      segments: [{ segmentId: "s", text: "alpha", startMs: 4 }],
      relations: [{ id: "kept", segmentId: "other", quote: "other", properties: { segmentId: "s", quote: "alpha" } }],
      relationships: [{ id: "ignored", segmentId: "s", quote: "alpha" }],
      graph: { relationships: [{ id: "also-ignored", properties: { segmentId: "s", quote: "alpha" } }] },
    });
    expect(fromGraph.relations).toEqual([{ id: "kept", properties: { segmentId: "s", quote: "alpha" } }]);
  });

  it("rejects input that has no segment list or relation list", () => {
    expect(() => parseUtteranceEvidenceInput([])).toThrow(/JSON object/);
    expect(() => parseUtteranceEvidenceInput({ relations: [] })).toThrow(/segments/);
    expect(() => parseUtteranceEvidenceInput({ segments: [] })).toThrow(/relations/);
    expect(() => parseUtteranceEvidenceInput({ segments: [{ segmentId: "", text: "a" }], relations: [] })).toThrow(
      /segmentId/,
    );
    expect(() =>
      parseUtteranceEvidenceInput({ segments: [{ segmentId: "s", text: "a" }], relations: [{ segmentId: 1 }] }),
    ).toThrow(/segmentId/);
    expect(() => parseUtteranceEvidenceJson("{")).toThrow(/valid JSON/);
  });
});
