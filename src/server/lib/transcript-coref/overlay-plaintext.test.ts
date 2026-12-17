import { describe, expect, it } from "vitest";
import { overlayPlainTextGraph } from "./overlay-plaintext";
import { runResolveTranscriptMentions } from "./resolve-transcript-mentions";
import { runExtractKGFromTranscript } from "./run-transcript-kg";
import {
  ExtractKGFromTranscriptInputSchema,
  type Mention,
  type MentionResolution,
  type PlainTextGraph,
  type ResolvedEntity,
  type TranscriptSegment,
} from "./schema";
import type { TranscriptWindowModelCaller } from "./llm-window-schema";

function entity(partial: Pick<ResolvedEntity, "entityId" | "name"> & Partial<ResolvedEntity>): ResolvedEntity {
  return {
    label: "Person",
    aliases: [],
    speakerIds: [],
    mentionIds: [],
    reading: null,
    ...partial,
  };
}

function mention(partial: Pick<Mention, "mentionId" | "surface" | "kind" | "segmentId"> & Partial<Mention>): Mention {
  return {
    speakerId: "s1",
    startOffset: 0,
    endOffset: partial.surface.length,
    ...partial,
  };
}

function resolved(entityId: string): MentionResolution {
  return { entityId, status: "resolved", confidence: 0.9, reason: "test" };
}

function segment(segmentId: string, speakerId: string, text: string, startMs: number, endMs: number): TranscriptSegment {
  return { segmentId, speakerId, startMs, endMs, text, isContext: false };
}

function run(args: {
  graph: PlainTextGraph;
  entities?: ResolvedEntity[];
  mentions?: Mention[];
  resolutions?: Record<string, MentionResolution>;
  segments?: TranscriptSegment[];
}) {
  return overlayPlainTextGraph({
    plainTextGraph: args.graph,
    entities: args.entities ?? [],
    mentions: args.mentions ?? [],
    mentionResolutions: args.resolutions ?? {},
    segments: args.segments ?? [],
  });
}

describe("overlayPlainTextGraph", () => {
  const yamada = entity({
    entityId: "entity:speaker:s-yamada",
    name: "山田",
    speakerIds: ["s-yamada"],
    mentionIds: ["m-name"],
  });
  const host = entity({
    entityId: "entity:speaker:s-host",
    name: "田中",
    speakerIds: ["s-host"],
  });

  it("remaps a unique name, keeps a place, and records the mention", () => {
    const result = run({
      entities: [yamada],
      mentions: [mention({ mentionId: "m-name", segmentId: "seg", surface: "山田さん", kind: "name", normalizedForm: "山田" })],
      resolutions: { "m-name": resolved(yamada.entityId) },
      segments: [segment("seg", "s-yamada", "山田さんは研究室にいます", 0, 1000)],
      graph: {
        nodes: [
          { id: "n-person", name: "山田さん", label: "Person" },
          { id: "n-place", name: "研究室", label: "Place" },
        ],
        relationships: [
          { id: "r1", type: "WORKS_AT", sourceId: "n-person", targetId: "n-place" },
        ],
      },
    });
    expect(result.mappings).toEqual([
      expect.objectContaining({
        plainNodeId: "n-person",
        entityId: yamada.entityId,
        reason: "name_match",
        mentionIds: ["m-name"],
        segmentIds: ["seg"],
      }),
    ]);
    expect(result.unmatched.map((item) => item.plainNodeId)).toEqual(["n-place"]);
    expect(result.graph.relationships).toEqual([
      expect.objectContaining({ sourceId: yamada.entityId, targetId: "n-place", type: "WORKS_AT" }),
    ]);
    expect(result.graph.nodes.map((node) => node.id)).toEqual([yamada.entityId, "n-place"]);
  });

  it("matches a folded reading and does not guess a different kanji", () => {
    const person = entity({
      entityId: "entity:speaker:s1",
      name: "青木",
      reading: "おおつき",
    });
    const folded = run({
      entities: [person],
      graph: { nodes: [{ id: "n1", name: "おつきさん", label: "Person" }], relationships: [] },
    });
    expect(folded.mappings[0]).toMatchObject({
      entityId: person.entityId,
      reason: "reading_match",
    });
    const kanji = run({
      entities: [person],
      graph: { nodes: [{ id: "n1", name: "大月", label: "Person" }], relationships: [] },
    });
    expect(kanji.mappings).toEqual([]);
    expect(kanji.unmatched.map((item) => item.name)).toEqual(["大月"]);
  });

  it("keeps an ambiguous name as pending with both candidates", () => {
    const taro = entity({ entityId: "entity:speaker:taro", name: "山田太郎" });
    const hanako = entity({ entityId: "entity:speaker:hanako", name: "山田花子" });
    const result = run({
      entities: [hanako, taro],
      graph: {
        nodes: [{ id: "n1", name: "山田", label: "Person" }],
        relationships: [{ id: "r1", type: "AT", sourceId: "n1", targetId: "missing" }],
      },
    });
    expect(result.mappings).toEqual([]);
    expect(result.pending[0]).toMatchObject({
      plainNodeId: "n1",
      reason: "ambiguous_name",
    });
    expect(result.pending[0]?.candidates.map((candidate) => candidate.entityId)).toEqual([
      "entity:speaker:hanako",
      "entity:speaker:taro",
    ]);
    expect(result.graph.nodes.map((node) => node.id)).toEqual(["n1"]);
    expect(result.graph.relationships[0]).toMatchObject({ sourceId: "n1", targetId: "missing" });
  });

  it("maps one speaker's pronoun by time and keeps two speakers pending", () => {
    const segments = [
      segment("seg1", "s-host", "私は田中です", 0, 1000),
      segment("seg2", "s-yamada", "私は山田です", 1000, 2000),
    ];
    const mentions = [
      mention({ mentionId: "m1", segmentId: "seg1", surface: "私", kind: "pronoun_1st", speakerId: "s-host" }),
      mention({ mentionId: "m2", segmentId: "seg2", surface: "私", kind: "pronoun_1st", speakerId: "s-yamada" }),
    ];
    const resolutions = {
      m1: resolved(host.entityId),
      m2: resolved(yamada.entityId),
    };
    const graph: PlainTextGraph = {
      nodes: [{ id: "n-watashi", name: "私", label: "Person" }],
      relationships: [],
    };
    const pending = run({ entities: [host, yamada], mentions, resolutions, segments, graph });
    expect(pending.mappings).toEqual([]);
    expect(pending.pending[0]?.reason).toBe("ambiguous_pronoun");
    expect(pending.pending[0]?.candidates.map((candidate) => candidate.segmentIds)).toEqual([
      ["seg1"],
      ["seg2"],
    ]);
    expect(pending.graph.nodes.map((node) => node.id)).toEqual(["n-watashi"]);

    const hinted = run({
      entities: [host, yamada],
      mentions,
      resolutions,
      segments,
      graph: {
        nodes: [{ id: "n-watashi", name: "私", label: "Person", properties: { startMs: 1500 } }],
        relationships: [],
      },
    });
    expect(hinted.mappings[0]).toMatchObject({
      entityId: yamada.entityId,
      reason: "speaker",
      mentionIds: ["m2"],
      segmentIds: ["seg2"],
    });
  });

  it("maps a listener and a known entity from resolved mentions", () => {
    const known = entity({ entityId: "entity:known:Person:かれ", name: "佐藤", label: "Person" });
    const result = run({
      entities: [host, known],
      mentions: [
        mention({ mentionId: "m-you", segmentId: "seg", surface: "あなた", kind: "pronoun_2nd" }),
        mention({ mentionId: "m-he", segmentId: "seg", surface: "彼", kind: "pronoun_3rd" }),
      ],
      resolutions: {
        "m-you": resolved(host.entityId),
        "m-he": resolved(known.entityId),
      },
      segments: [segment("seg", "s-yamada", "あなたと彼", 0, 1000)],
      graph: {
        nodes: [
          { id: "n-you", name: "あなた", label: "Person" },
          { id: "n-he", name: "彼", label: "Person" },
        ],
        relationships: [{ id: "r1", type: "KNOWS", sourceId: "n-you", targetId: "n-he" }],
      },
    });
    expect(result.mappings).toEqual([
      expect.objectContaining({ plainNodeId: "n-you", entityId: host.entityId, reason: "listener", mentionIds: ["m-you"] }),
      expect.objectContaining({ plainNodeId: "n-he", entityId: known.entityId, reason: "known_entity", mentionIds: ["m-he"] }),
    ]);
    expect(result.graph.relationships[0]).toMatchObject({
      sourceId: host.entityId,
      targetId: known.entityId,
    });
  });

  it("does not promote an unresolved plural pronoun", () => {
    const result = run({
      entities: [yamada],
      mentions: [mention({ mentionId: "m1", segmentId: "seg", surface: "私たち", kind: "pronoun_1st", plural: true })],
      resolutions: {
        m1: {
          entityId: null,
          status: "unresolved",
          confidence: 0,
          reason: "plural_first_person",
          candidates: [{ entityId: yamada.entityId, name: "山田", label: "Person" }],
        },
      },
      segments: [segment("seg", "s-yamada", "私たちは", 0, 1000)],
      graph: { nodes: [{ id: "n1", name: "私たち", label: "Person" }], relationships: [] },
    });
    expect(result.mappings).toEqual([]);
    expect(result.pending[0]).toMatchObject({
      reason: "unresolved_pronoun",
      candidates: [expect.objectContaining({ entityId: yamada.entityId, mentionIds: ["m1"] })],
    });
    expect(result.graph.nodes.map((node) => node.id)).toEqual(["n1"]);
  });

  it("merges duplicate nodes, dedupes relations, and drops a self relation", () => {
    const result = run({
      entities: [yamada],
      graph: {
        nodes: [
          { id: "n1", name: "山田", label: "Person" },
          { id: "n2", name: "山田さん", label: "Person" },
          { id: "n-place", name: "研究室", label: "Place" },
        ],
        relationships: [
          { id: "r-self", type: "SAME_AS", sourceId: "n1", targetId: "n2" },
          { id: "r-a", type: "AT", sourceId: "n1", targetId: "n-place" },
          { id: "r-b", type: "AT", sourceId: "n2", targetId: "n-place" },
        ],
      },
    });
    expect(result.graph.nodes.map((node) => node.id)).toEqual([yamada.entityId, "n-place"]);
    expect(result.graph.relationships.map((relation) => relation.id)).toEqual(["r-a"]);
    expect(result.warnings[0]).toMatchObject({
      code: "same_entity_relation",
      count: 1,
      relationIds: ["r-self"],
    });
    expect(result.dedupedRelationIds).toEqual(["r-b"]);
    expect(result.mappings.map((mapping) => mapping.plainNodeId)).toEqual(["n1", "n2"]);
  });

  it("matches a kanji node by a stored or mentioned reading, including a name part", () => {
    const known = entity({
      entityId: "entity:known:Person:あおき",
      name: "青木",
      reading: "おおつきひでお",
    });
    const fromProperty = run({
      entities: [known],
      graph: {
        nodes: [{ id: "n1", name: "大月さん", label: "Person", properties: { reading: "おおつき" } }],
        relationships: [],
      },
    });
    expect(fromProperty.mappings[0]).toMatchObject({
      entityId: known.entityId,
      reason: "reading_match",
      reading: "おおつき",
    });
    expect(fromProperty.sourceGraph.nodes[0]?.properties?.reading).toBe("おおつき");

    const fromMention = run({
      entities: [known],
      mentions: [
        mention({
          mentionId: "m1",
          segmentId: "seg",
          surface: "大月さん",
          kind: "name",
          reading: "おおつき",
        }),
      ],
      resolutions: { m1: resolved(known.entityId) },
      segments: [segment("seg", "s1", "大月さん", 0, 1000)],
      graph: { nodes: [{ id: "n1", name: "大月さん", label: "Person" }], relationships: [] },
    });
    expect(fromMention.mappings[0]).toMatchObject({ reason: "reading_match", reading: "おおつき" });
    expect(fromMention.sourceGraph.nodes[0]?.properties?.reading).toBe("おおつき");
  });

  it("keeps an edit-distance reading as a pending candidate", () => {
    const known = entity({
      entityId: "entity:known:Person:あおき",
      name: "青木",
      reading: "おおつきひでお",
    });
    const result = run({
      entities: [known],
      graph: {
        nodes: [{ id: "n1", name: "大月さん", label: "Person", properties: { reading: "おおつきひでよ" } }],
        relationships: [],
      },
    });
    expect(result.mappings).toEqual([]);
    expect(result.pending[0]).toMatchObject({
      reason: "reading_near",
      candidates: [expect.objectContaining({ entityId: known.entityId })],
    });
    expect(result.graph.nodes.map((node) => node.id)).toEqual(["n1"]);
  });

  it("maps kanji variants by an exact or partial reading and keeps a one-edit reading pending", () => {
    const known = entity({
      entityId: "entity:known:Person:おおつき",
      name: "大槻秀夫",
      reading: "おおつきひでお",
    });
    const exact = run({
      entities: [known],
      graph: {
        nodes: [
          { id: "n-otsuki", name: "大月", label: "Person", properties: { reading: "おつき" } },
          { id: "n-tsuchi", name: "土月", label: "Person", properties: { reading: "おつき" } },
        ],
        relationships: [],
      },
    });
    expect(exact.mappings.map((mapping) => mapping.plainNodeId).sort()).toEqual(["n-otsuki", "n-tsuchi"]);
    expect(exact.mappings.every((mapping) => mapping.reason === "reading_match")).toBe(true);
    expect(exact.pending).toEqual([]);

    const near = run({
      entities: [known],
      graph: {
        nodes: [{ id: "n-near", name: "大月", label: "Person", properties: { reading: "おつきひでよ" } }],
        relationships: [],
      },
    });
    expect(near.mappings).toEqual([]);
    expect(near.pending[0]).toMatchObject({ reason: "reading_near" });
  });

  it("records why utterance evidence was rejected and accepts a quote that differs by punctuation", () => {
    const segments = [segment("seg", "s1", "僕は、大槻です。", 1200, 2000)];
    const person = { id: "n1", name: "大槻", label: "Person" };
    const place = { id: "n2", name: "研究室", label: "Place" };
    const result = run({
      segments,
      graph: {
        nodes: [person, place],
        relationships: [
          { id: "r-missing", type: "AT", sourceId: "n1", targetId: "n2" },
          {
            id: "r-unknown",
            type: "AT",
            sourceId: "n1",
            targetId: "n2",
            properties: { segmentId: "missing", quote: "大槻" },
          },
          { id: "r-no-quote", type: "AT", sourceId: "n1", targetId: "n2", properties: { segmentId: "seg" } },
          {
            id: "r-mismatch",
            type: "AT",
            sourceId: "n1",
            targetId: "n2",
            properties: { segmentId: "seg", quote: "存在しない文" },
          },
          {
            id: "r-loose",
            type: "AT",
            sourceId: "n1",
            targetId: "n2",
            properties: { segmentId: "seg", quote: "僕は大槻です" },
          },
        ],
      },
    });
    const warning = result.warnings.find((item) => item.code === "invalid_relation_evidence");
    expect(warning).toMatchObject({
      count: 4,
      reasons: [
        { reason: "missing_quote", count: 1 },
        { reason: "missing_segment_id", count: 1 },
        { reason: "quote_not_found", count: 1 },
        { reason: "unknown_segment_id", count: 1 },
      ].sort((a, b) => a.reason.localeCompare(b.reason)),
    });
    expect(warning?.reasons?.reduce((sum, item) => sum + item.count, 0)).toBe(warning?.count);
    expect(result.sourceGraph.relationships.find((relation) => relation.id === "r-loose")?.properties).toMatchObject({
      segmentId: "seg",
      quote: "僕は、大槻です",
      startMs: 1200,
    });
  });

  it("splits a pronoun node only when every relation names one segment", () => {
    const first = entity({ entityId: "entity:speaker:p1", name: "山田", speakerIds: ["p1"] });
    const second = entity({ entityId: "entity:speaker:p2", name: "田中", speakerIds: ["p2"] });
    const segments = [
      segment("seg1", "p1", "自分は研究室にいます", 0, 1000),
      segment("seg2", "p2", "自分は外にいます", 1000, 2000),
    ];
    const mentions = [
      mention({ mentionId: "m1", segmentId: "seg1", surface: "自分", kind: "pronoun_1st", speakerId: "p1" }),
      mention({ mentionId: "m2", segmentId: "seg2", surface: "自分", kind: "pronoun_1st", speakerId: "p2" }),
    ];
    const resolutions = { m1: resolved(first.entityId), m2: resolved(second.entityId) };
    const place = { id: "n-place", name: "研究室", label: "Place" };
    const split = run({
      entities: [first, second],
      mentions,
      resolutions,
      segments,
      graph: {
        nodes: [{ id: "n-self", name: "自分", label: "Person" }, place],
        relationships: [
          {
            id: "r1",
            type: "AT",
            sourceId: "n-self",
            targetId: "n-place",
            properties: { segmentId: "seg1", quote: "自分は研究室にいます" },
          },
          {
            id: "r2",
            type: "AT",
            sourceId: "n-self",
            targetId: "n-place",
            properties: { segmentId: "seg2", quote: "自分は外にいます" },
          },
        ],
      },
    });
    expect(split.pending).toEqual([]);
    expect(split.mappings).toEqual([
      expect.objectContaining({ plainNodeId: "n-self", entityId: first.entityId, relationIds: ["r1"], segmentIds: ["seg1"] }),
      expect.objectContaining({ plainNodeId: "n-self", entityId: second.entityId, relationIds: ["r2"], segmentIds: ["seg2"] }),
    ]);
    expect(split.graph.relationships).toEqual([
      expect.objectContaining({ id: "r1", sourceId: first.entityId }),
      expect.objectContaining({ id: "r2", sourceId: second.entityId }),
    ]);
    expect(split.sourceGraph.nodes.map((node) => node.id)).toEqual(["n-self", "n-place"]);
    expect(split.sourceGraph.relationships[0]?.properties).toMatchObject({
      segmentId: "seg1",
      quote: "自分は研究室にいます",
      startMs: 0,
    });
    expect(split.sourceGraph.relationships[1]?.properties).toMatchObject({
      segmentId: "seg2",
      startMs: 1000,
    });

    const blocked = run({
      entities: [first, second],
      mentions,
      resolutions,
      segments,
      graph: {
        nodes: [{ id: "n-self", name: "自分", label: "Person" }, place],
        relationships: [
          {
            id: "r1",
            type: "AT",
            sourceId: "n-self",
            targetId: "n-place",
            properties: { segmentId: "seg1", quote: "自分は研究室にいます" },
          },
          { id: "r2", type: "NEAR", sourceId: "n-self", targetId: "n-place" },
        ],
      },
    });
    expect(blocked.pending[0]?.reason).toBe("ambiguous_pronoun");
    expect(blocked.mappings).toEqual([
      expect.objectContaining({ plainNodeId: "n-self", entityId: first.entityId, relationIds: ["r1"] }),
    ]);
    expect(blocked.graph.nodes.map((node) => node.id)).toContain("n-self");
    expect(blocked.graph.relationships.map((relation) => relation.sourceId)).toEqual([
      first.entityId,
      "n-self",
    ]);
    expect(blocked.warnings.some((warning) => warning.code === "invalid_relation_evidence")).toBe(true);
  });
});

describe("overlay reapplication", () => {
  it("reapplies a stored plain text graph without calling a model", () => {
    const result = runResolveTranscriptMentions({
      extraction: {
        rawMentions: [
          {
            mentionId: "m1",
            segmentId: "seg",
            speakerId: "s-yamada",
            surface: "私",
            startOffset: 0,
            endOffset: 1,
            kind: "pronoun_1st",
          },
        ],
        rawRelations: [],
        evidences: [],
      },
      speakers: [{ speakerId: "s-yamada", displayName: "山田" }],
      segments: [segment("seg", "s-yamada", "私は研究室にいます", 0, 1000)],
      plainTextGraph: {
        nodes: [
          { id: "n-pronoun", name: "私", label: "Person" },
          { id: "n-place", name: "研究室", type: "Place" },
        ],
        relationships: [{ id: "r1", type: "AT", sourceId: "n-pronoun", targetId: "n-place" }],
      },
    });
    expect(result.plainTextOverlay?.mappings[0]).toMatchObject({
      plainNodeId: "n-pronoun",
      entityId: "entity:speaker:s-yamada",
      reason: "speaker",
      mentionIds: ["m1"],
      segmentIds: ["seg"],
    });
    expect(result.plainTextOverlay?.graph.relationships[0]).toMatchObject({
      sourceId: "entity:speaker:s-yamada",
      targetId: "n-place",
    });
    expect(result.graph.nodes.length).toBeGreaterThan(0);
  });

  it("leaves the default extract response unchanged unless overlay is requested", async () => {
    let plainCalls = 0;
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [],
      rawRelations: [],
      evidences: [],
    });
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "山田" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田" }],
    });
    const plain = async (): Promise<PlainTextGraph | null> => {
      plainCalls += 1;
      return { nodes: [], relationships: [] };
    };
    const off = await runExtractKGFromTranscript(input, { callModel, extractPlainText: plain });
    expect(plainCalls).toBe(0);
    expect(off.plainTextOverlay).toBeUndefined();

    const onInput = ExtractKGFromTranscriptInputSchema.parse({
      ...input,
      options: { overlayPlainText: true },
    });
    const on = await runExtractKGFromTranscript(onInput, {
      callModel,
      extractPlainText: async () => ({
        nodes: [{ id: "n1", name: "山田", label: "Person" }],
        relationships: [],
      }),
    });
    expect(on.plainTextOverlay?.mappings[0]).toMatchObject({
      plainNodeId: "n1",
      entityId: "entity:speaker:s",
      reason: "name_match",
    });
    expect(on.graph).toEqual(off.graph);
  });

  it("round-trips sourceGraph, including relations the overlay dropped", async () => {
    const source: PlainTextGraph = {
      nodes: [
        { id: "n1", name: "山田", label: "Person", properties: { note: "keep" } },
        { id: "n2", name: "山田さん", label: "Person" },
        { id: "n-place", name: "研究室", label: "Place" },
      ],
      relationships: [
        { id: "r-self", type: "SAME_AS", sourceId: "n1", targetId: "n2", properties: { evidence: "e1" } },
        { id: "r-a", type: "AT", sourceId: "n1", targetId: "n-place" },
        { id: "r-b", type: "AT", sourceId: "n2", targetId: "n-place" },
      ],
    };
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [],
      rawRelations: [],
      evidences: [],
    });
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "山田" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田は研究室にいます" }],
      options: { overlayPlainText: true },
    });
    const extracted = await runExtractKGFromTranscript(input, {
      callModel,
      extractPlainText: async () => source,
    });
    expect(extracted.plainTextOverlay?.graph.relationships.map((relation) => relation.id)).toEqual(["r-a"]);
    expect(extracted.plainTextOverlay?.sourceGraph).toEqual(source);
    expect(extracted.plainTextOverlay?.sourceGraph.relationships.find((relation) => relation.id === "r-self")).toEqual({
      id: "r-self",
      type: "SAME_AS",
      sourceId: "n1",
      targetId: "n2",
      properties: { evidence: "e1" },
    });

    const again = runResolveTranscriptMentions({
      extraction: extracted.extraction,
      speakers: input.speakers,
      segments: input.segments,
      plainTextGraph: extracted.plainTextOverlay?.sourceGraph,
    });
    expect(again.plainTextOverlay).toEqual(extracted.plainTextOverlay);
  });

  it("persists an estimated reading and reuses it without calling the estimator again", async () => {
    let estimates = 0;
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [],
      rawRelations: [],
      evidences: [],
    });
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "大月さん" }],
      knownEntities: [{ name: "青木", label: "Person", reading: "おおつきひでお" }],
      options: { overlayPlainText: true },
    });
    const extracted = await runExtractKGFromTranscript(input, {
      callModel,
      extractPlainText: async () => ({
        nodes: [{ id: "n1", name: "大月さん", label: "Person" }],
        relationships: [],
      }),
      estimateReadings: async () => {
        estimates += 1;
        return { readings: { "大月さん": "おおつき" }, failedNames: [] };
      },
    });
    expect(estimates).toBe(1);
    expect(extracted.plainTextOverlay?.mappings[0]).toMatchObject({
      reason: "reading_match",
      reading: "おおつき",
    });
    expect(extracted.plainTextOverlay?.sourceGraph.nodes[0]?.properties?.reading).toBe("おおつき");

    const again = runResolveTranscriptMentions({
      extraction: extracted.extraction,
      speakers: input.speakers,
      segments: input.segments,
      knownEntities: input.knownEntities,
      plainTextGraph: extracted.plainTextOverlay?.sourceGraph,
    });
    expect(again.plainTextOverlay?.mappings).toEqual(extracted.plainTextOverlay?.mappings);
    expect(extracted.meta.timings?.corefMs).toBeGreaterThanOrEqual(0);
    expect(extracted.meta.timings?.plainTextMs).toBeGreaterThanOrEqual(0);
  });

  it("estimates only person-like names and keeps a warning when a batch fails", async () => {
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [],
      rawRelations: [],
      evidences: [],
    });
    let requested: string[] = [];
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "青木" }],
      knownEntities: [{ name: "青木", label: "Person", reading: "あおき" }],
      options: { overlayPlainText: true },
    });
    const extracted = await runExtractKGFromTranscript(input, {
      callModel,
      extractPlainText: async () => ({
        nodes: [
          { id: "person", name: "青木", label: "Person" },
          { id: "failed", name: "山田", label: "Person" },
          { id: "org", name: "研究室", label: "Organization" },
          { id: "pronoun", name: "僕" },
        ],
        relationships: [],
      }),
      estimateReadings: async (names) => {
        requested = [...names];
        return {
          readings: { 青木: "あおき" },
          failedNames: names.filter((name) => name === "山田"),
        };
      },
    });
    expect(requested.sort()).toEqual(["山田", "青木"]);
    expect(extracted.plainTextOverlay?.sourceGraph.nodes.find((node) => node.name === "青木")?.properties?.reading).toBe("あおき");
    expect(extracted.plainTextOverlay?.mappings.find((mapping) => mapping.plainNodeId === "person")).toMatchObject({
      reading: "あおき",
    });
    expect(extracted.plainTextOverlay?.warnings).toEqual([
      expect.objectContaining({ code: "reading_estimation_failed", count: 1 }),
    ]);
  });
});

describe("skipTranslation", () => {
  const callModel: TranscriptWindowModelCaller = async () => ({
    rawMentions: [],
    rawRelations: [],
    evidences: [],
  });

  function input(options: { overlayPlainText?: boolean; skipTranslation?: boolean }) {
    return ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "青木" }],
      options,
    });
  }

  it("asks for translation when overlay is on and skipTranslation is omitted or false", async () => {
    const seen: Array<{ utteranceEvidence?: boolean; skipTranslation?: boolean } | undefined> = [];
    const extractPlainText = async (
      _text: string,
      options?: { utteranceEvidence?: boolean; skipTranslation?: boolean },
    ) => {
      seen.push(options);
      return {
        nodes: [{ id: "n1", name: "青木", label: "Person", properties: { name_ja: "青木", name_en: "Aoki" } }],
        relationships: [],
      };
    };
    await runExtractKGFromTranscript(input({ overlayPlainText: true }), {
      callModel,
      extractPlainText,
      estimateReadings: async () => ({ readings: {}, failedNames: [] }),
    });
    await runExtractKGFromTranscript(input({ overlayPlainText: true, skipTranslation: false }), {
      callModel,
      extractPlainText,
      estimateReadings: async () => ({ readings: {}, failedNames: [] }),
    });
    expect(seen).toEqual([
      { utteranceEvidence: true, skipTranslation: false },
      { utteranceEvidence: true, skipTranslation: false },
    ]);
  });

  it("skips translation only when asked, and keeps the extractor name_en on the source graph", async () => {
    let plainCalls = 0;
    const extracted = await runExtractKGFromTranscript(
      input({ overlayPlainText: true, skipTranslation: true }),
      {
        callModel,
        extractPlainText: async (_text, options) => {
          plainCalls += 1;
          expect(options).toEqual({ utteranceEvidence: true, skipTranslation: true });
          return {
            nodes: [
              {
                id: "n1",
                name: "青木",
                label: "Person",
                properties: { name_ja: "", name_en: "" },
              },
            ],
            relationships: [],
          };
        },
        estimateReadings: async () => ({ readings: {}, failedNames: [] }),
      },
    );
    expect(plainCalls).toBe(1);
    expect(extracted.plainTextOverlay?.sourceGraph.nodes[0]?.properties).toMatchObject({
      name_ja: "",
      name_en: "",
    });
  });

  it("does not extract plain text when overlay is off, even if translation is skipped", async () => {
    let plainCalls = 0;
    const extracted = await runExtractKGFromTranscript(
      input({ overlayPlainText: false, skipTranslation: true }),
      {
        callModel,
        extractPlainText: async () => {
          plainCalls += 1;
          return { nodes: [], relationships: [] };
        },
      },
    );
    expect(plainCalls).toBe(0);
    expect(extracted.plainTextOverlay).toBeUndefined();
  });
});
