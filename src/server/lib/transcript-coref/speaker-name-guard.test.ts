import { describe, expect, it } from "vitest";
import { overlayPlainTextGraph } from "./overlay-plaintext";
import { nameEntityId, resolveMentions, speakerEntityId } from "./resolve-mentions";
import { runResolveTranscriptMentions } from "./resolve-transcript-mentions";
import { runExtractKGFromTranscript } from "./run-transcript-kg";
import { evaluateSpeakerNameConflictsSync } from "./speaker-name-guard";
import type { SpeakerNameGuardCaller } from "./speaker-name-guard-llm";
import {
  ExtractKGFromTranscriptInputSchema,
  type Mention,
  type PlainTextGraph,
  type TranscriptSegment,
  type TranscriptSpeaker,
} from "./schema";
import type { TranscriptWindowModelCaller } from "./llm-window-schema";

function segment(
  segmentId: string,
  speakerId: string,
  text: string,
  startMs: number,
  endMs: number,
): TranscriptSegment {
  return { segmentId, speakerId, startMs, endMs, text, isContext: false };
}

function mention(
  partial: Pick<Mention, "mentionId" | "surface" | "kind" | "segmentId" | "speakerId"> & Partial<Mention>,
): Mention {
  return {
    startOffset: 0,
    endOffset: partial.surface.length,
    ...partial,
  };
}

const collisionSpeakers: TranscriptSpeaker[] = [
  { speakerId: "P3", displayName: "PersonA", aliases: ["PersonB"] },
  { speakerId: "P1", displayName: "HostA" },
];

const collisionSegments: TranscriptSegment[] = [
  segment("s1", "P1", "PersonA and PersonB both spoke.", 0, 1000),
  segment("s2", "P3", "I will continue.", 1000, 2000),
];

const collisionMentions: Mention[] = [
  mention({
    mentionId: "m-a",
    segmentId: "s1",
    speakerId: "P1",
    surface: "PersonA",
    kind: "name",
    label: "Person",
  }),
  mention({
    mentionId: "m-b",
    segmentId: "s1",
    speakerId: "P1",
    surface: "PersonB",
    kind: "name",
    label: "Person",
    startOffset: 12,
    endOffset: 19,
  }),
  mention({
    mentionId: "m-i",
    segmentId: "s2",
    speakerId: "P3",
    surface: "I",
    kind: "pronoun_1st",
  }),
];

const collisionGraph: PlainTextGraph = {
  nodes: [
    { id: "n-a", name: "PersonA", label: "Person" },
    { id: "n-b", name: "PersonB", label: "Person" },
  ],
  relationships: [{ id: "r-ab", type: "TALKS_WITH", sourceId: "n-a", targetId: "n-b" }],
};

function resolveCollision(overrides?: Parameters<typeof resolveMentions>[0]["overrides"]) {
  return resolveMentions({
    extraction: { rawMentions: collisionMentions, rawRelations: [], evidences: [] },
    speakers: collisionSpeakers,
    segments: collisionSegments,
    overrides,
  });
}

describe("speaker name collision guard", () => {
  it("holds two distinct people on one speaker id in resolution and overlay", () => {
    const resolved = resolveCollision();
    expect(resolved.speakerNameConflicts).toEqual([
      expect.objectContaining({
        speakerId: "P3",
        entityId: speakerEntityId("P3"),
        status: "held",
        guarded: true,
      }),
    ]);
    expect(resolved.mentionResolutions["m-a"]?.entityId).toBe(nameEntityId("Person", "persona"));
    expect(resolved.mentionResolutions["m-b"]?.entityId).toBe(nameEntityId("Person", "personb"));
    expect(resolved.mentionResolutions["m-i"]?.entityId).toBe(speakerEntityId("P3"));
    expect(resolved.entities.find((entity) => entity.entityId === speakerEntityId("P3"))?.name).toBe("P3");

    const overlay = overlayPlainTextGraph({
      plainTextGraph: collisionGraph,
      entities: resolved.entities,
      mentions: collisionMentions,
      mentionResolutions: resolved.mentionResolutions,
      segments: collisionSegments,
      speakers: collisionSpeakers,
      speakerNameConflicts: resolved.speakerNameConflicts,
    });
    expect(overlay.mappings.filter((mapping) => mapping.entityId === speakerEntityId("P3"))).toEqual([]);
    expect(overlay.graph.nodes.map((node) => node.name).sort()).toEqual(["PersonA", "PersonB"]);
    expect(overlay.graph.relationships).toEqual([
      expect.objectContaining({ id: "r-ab", type: "TALKS_WITH" }),
    ]);
    expect(overlay.warnings.filter((warning) => warning.code === "same_entity_relation")).toEqual([]);
  });

  it("keeps ordinary surface variants in one cluster and omits speakerNameConflicts", () => {
    const speakers: TranscriptSpeaker[] = [
      { speakerId: "P3", displayName: "山田太郎", aliases: ["山田"], reading: "やまだたろう" },
    ];
    const segments = [segment("s1", "P3", "山田です", 0, 1000)];
    const mentions = [
      mention({
        mentionId: "m1",
        segmentId: "s1",
        speakerId: "P3",
        surface: "山田",
        kind: "name",
        label: "Person",
        reading: "やまだ",
      }),
    ];
    const resolved = resolveMentions({
      extraction: { rawMentions: mentions, rawRelations: [], evidences: [] },
      speakers,
      segments,
    });
    expect(resolved.speakerNameConflicts).toBeUndefined();
    expect(resolved.mentionResolutions.m1?.entityId).toBe(speakerEntityId("P3"));
    expect(resolved.entities[0]?.name).toBe("山田太郎");
  });

  it("does not cluster two people who only share a surname reading affix", () => {
    const conflicts = evaluateSpeakerNameConflictsSync({
      speakers: [
        {
          speakerId: "P3",
          displayName: "PersonA",
          aliases: ["PersonB"],
          reading: "やまだたろう",
        },
      ],
      segments: [segment("s1", "P3", "hello", 0, 1000)],
      mentions: [
        mention({
          mentionId: "m-a",
          segmentId: "s1",
          speakerId: "P3",
          surface: "PersonA",
          kind: "name",
          reading: "やまだたろう",
        }),
        mention({
          mentionId: "m-b",
          segmentId: "s1",
          speakerId: "P3",
          surface: "PersonB",
          kind: "name",
          reading: "やまだはなこ",
        }),
      ],
    });
    expect(conflicts[0]?.clusters).toHaveLength(2);
    expect(conflicts[0]?.guarded).toBe(true);
  });

  it("merges an unrelated nickname when the speaker uses alias phrasing", () => {
    const speakers: TranscriptSpeaker[] = [
      { speakerId: "P3", displayName: "PersonA", aliases: ["NickA"] },
    ];
    const segments = [segment("s1", "P3", "PersonAことNickAです", 0, 1000)];
    const mentions = [
      mention({
        mentionId: "m-a",
        segmentId: "s1",
        speakerId: "P3",
        surface: "PersonA",
        kind: "name",
        label: "Person",
      }),
      mention({
        mentionId: "m-n",
        segmentId: "s1",
        speakerId: "P3",
        surface: "NickA",
        kind: "name",
        label: "Person",
        startOffset: 8,
        endOffset: 13,
      }),
    ];
    const resolved = resolveMentions({
      extraction: { rawMentions: mentions, rawRelations: [], evidences: [] },
      speakers,
      segments,
    });
    expect(resolved.speakerNameConflicts).toEqual([
      expect.objectContaining({
        speakerId: "P3",
        status: "merged_by_context",
        guarded: false,
        basis: expect.objectContaining({ stage: "context", verdict: "same_person" }),
      }),
    ]);
    expect(resolved.mentionResolutions["m-a"]?.entityId).toBe(speakerEntityId("P3"));
    expect(resolved.mentionResolutions["m-n"]?.entityId).toBe(speakerEntityId("P3"));
  });

  it("merges an unrelated nickname when PlainText has an identity relation", () => {
    const speakers: TranscriptSpeaker[] = [
      { speakerId: "P3", displayName: "PersonA", aliases: ["PenA"] },
    ];
    const segments = [segment("s1", "P3", "I wrote this.", 0, 1000)];
    const mentions = [
      mention({
        mentionId: "m-i",
        segmentId: "s1",
        speakerId: "P3",
        surface: "I",
        kind: "pronoun_1st",
      }),
    ];
    const graph: PlainTextGraph = {
      nodes: [
        { id: "n-a", name: "PersonA", label: "Person" },
        { id: "n-p", name: "PenA", label: "Person" },
      ],
      relationships: [{ id: "r-alias", type: "ALIAS_OF", sourceId: "n-p", targetId: "n-a" }],
    };
    const resolved = resolveMentions({
      extraction: { rawMentions: mentions, rawRelations: [], evidences: [] },
      speakers,
      segments,
      plainTextGraph: graph,
    });
    expect(resolved.speakerNameConflicts?.[0]).toMatchObject({
      status: "merged_by_context",
      guarded: false,
    });
    const overlay = overlayPlainTextGraph({
      plainTextGraph: graph,
      entities: resolved.entities,
      mentions,
      mentionResolutions: resolved.mentionResolutions,
      segments,
      speakers,
      speakerNameConflicts: resolved.speakerNameConflicts,
    });
    expect(overlay.graph.nodes).toHaveLength(1);
    expect(overlay.graph.nodes[0]?.id).toBe(speakerEntityId("P3"));
  });

  it("merges a nickname when the lightweight model returns same_person", async () => {
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [
        {
          segmentId: "s1",
          surface: "NickA",
          kind: "name",
          normalizedForm: "NickA",
          label: "Person",
          extractorConfidence: 0.9,
          reflexiveSuspected: false,
          plural: false,
          reading: null,
        },
      ],
      rawRelations: [],
      evidences: [
        {
          segmentId: "s1",
          quote: "NickA",
          mentionIndexes: [0],
        },
      ],
    });
    const guardCalls: string[] = [];
    const callSpeakerNameGuard: SpeakerNameGuardCaller = async (request) => {
      guardCalls.push(request.speakerId);
      expect(request.segments.length).toBeGreaterThan(0);
      expect(request.segments.length).toBeLessThan(4);
      return {
        pairs: [{ leftCluster: 0, rightCluster: 1, verdict: "same_person", segmentIds: ["s1"] }],
      };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "P3", displayName: "PersonA", aliases: ["NickA"] }],
      segments: [{ segmentId: "s1", speakerId: "P3", startMs: 0, endMs: 10, text: "NickA here" }],
    });
    const extracted = await runExtractKGFromTranscript(input, { callModel, callSpeakerNameGuard });
    expect(guardCalls).toEqual(["P3"]);
    expect(extracted.speakerNameConflicts?.[0]).toMatchObject({
      status: "merged_by_context",
      guarded: false,
      basis: { stage: "llm", verdict: "same_person" },
    });
    const nick = extracted.extraction.rawMentions.find((item) => item.surface === "NickA");
    expect(nick && extracted.mentionResolutions[nick.mentionId]?.entityId).toBe(speakerEntityId("P3"));
  });

  it("holds when the lightweight model returns different_person, unknown, or throws", async () => {
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [],
      rawRelations: [],
      evidences: [],
    });
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "P3", displayName: "PersonA", aliases: ["PersonB"] }],
      segments: [
        { segmentId: "s0", speakerId: "P3", startMs: 0, endMs: 5, text: "hello" },
        { segmentId: "s1", speakerId: "P3", startMs: 5, endMs: 10, text: "PersonA and PersonB" },
      ],
    });

    const different = await runExtractKGFromTranscript(input, {
      callModel,
      callSpeakerNameGuard: async () => ({
        pairs: [{ leftCluster: 0, rightCluster: 1, verdict: "different_person", segmentIds: ["s1"] }],
      }),
    });
    expect(different.speakerNameConflicts?.[0]).toMatchObject({ status: "held", guarded: true });

    const unknown = await runExtractKGFromTranscript(input, {
      callModel,
      callSpeakerNameGuard: async () => ({
        pairs: [{ leftCluster: 0, rightCluster: 1, verdict: "unknown", segmentIds: [] }],
      }),
    });
    expect(unknown.speakerNameConflicts?.[0]).toMatchObject({ status: "held", guarded: true });

    const failed = await runExtractKGFromTranscript(input, {
      callModel,
      callSpeakerNameGuard: async () => {
        throw new Error("model unavailable");
      },
    });
    expect(failed.speakerNameConflicts?.[0]).toMatchObject({
      status: "held",
      guarded: true,
      basis: expect.objectContaining({ signals: ["llm_error"] }),
    });

    const aborted = new Error("Transcript extraction was cancelled");
    aborted.name = "AbortError";
    await expect(
      runExtractKGFromTranscript(input, {
        callModel,
        callSpeakerNameGuard: async () => {
          throw aborted;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("bypasses the guard when the speaker name is confirmed or overrides apply", () => {
    const confirmed = resolveCollision();
    expect(confirmed.speakerNameConflicts?.[0]?.guarded).toBe(true);

    const named = resolveMentions({
      extraction: { rawMentions: collisionMentions, rawRelations: [], evidences: [] },
      speakers: [{ speakerId: "P3", displayName: "PersonA", aliases: ["PersonB"], nameConfirmed: true }],
      segments: collisionSegments,
    });
    expect(named.speakerNameConflicts?.[0]).toMatchObject({ status: "confirmed", guarded: false });
    expect(named.mentionResolutions["m-a"]?.entityId).toBe(speakerEntityId("P3"));
    expect(named.mentionResolutions["m-b"]?.entityId).toBe(speakerEntityId("P3"));

    const renamed = resolveCollision({ speakerRenames: { P3: { displayName: "PersonA", aliases: ["PersonB"] } } });
    expect(renamed.speakerNameConflicts?.[0]).toMatchObject({ status: "confirmed", guarded: false });

    const mentionOnly = resolveCollision({ mentionToEntity: { "m-a": speakerEntityId("P3") } });
    expect(mentionOnly.speakerNameConflicts?.[0]).toMatchObject({ status: "held", guarded: true });

    const merged = resolveMentions({
      extraction: { rawMentions: collisionMentions, rawRelations: [], evidences: [] },
      speakers: [
        { speakerId: "P3", displayName: "PersonA", aliases: ["PersonB"] },
        { speakerId: "P4", displayName: "PersonC" },
      ],
      segments: [...collisionSegments, segment("s3", "P4", "ok", 2000, 3000)],
      overrides: { speakerMerges: [{ intoSpeakerId: "P3", fromSpeakerIds: ["P4"] }] },
    });
    expect(merged.speakerNameConflicts?.[0]).toMatchObject({ status: "confirmed", guarded: false });

    const split = resolveMentions({
      extraction: { rawMentions: collisionMentions, rawRelations: [], evidences: [] },
      speakers: collisionSpeakers,
      segments: collisionSegments,
      overrides: {
        speakerSplits: [
          {
            speakerId: "P3",
            parts: [{ speakerId: "P3", displayName: "PersonA", aliases: ["PersonB"], segmentIds: ["s2"] }],
          },
        ],
      },
    });
    expect(split.speakerNameConflicts?.[0]).toMatchObject({ status: "confirmed", guarded: false });
  });

  it("does not revive raw aliases in overlay after speakerRenames clears them", () => {
    const result = runResolveTranscriptMentions({
      extraction: { rawMentions: collisionMentions, rawRelations: [], evidences: [] },
      speakers: collisionSpeakers,
      segments: collisionSegments,
      overrides: { speakerRenames: { P3: { displayName: "PersonA", aliases: [] } } },
      plainTextGraph: collisionGraph,
    });
    expect(result.speakerNameConflicts).toBeUndefined();
    expect(result.mentionResolutions["m-a"]?.entityId).toBe(speakerEntityId("P3"));
    expect(result.mentionResolutions["m-b"]?.entityId).toBe(nameEntityId("Person", "personb"));
    expect(result.plainTextOverlay?.mappings.find((mapping) => mapping.plainNodeId === "n-a")?.entityId).toBe(
      speakerEntityId("P3"),
    );
    expect(result.plainTextOverlay?.graph.nodes.some((node) => node.name === "PersonB")).toBe(true);
    expect(
      result.plainTextOverlay?.mappings.find((mapping) => mapping.plainNodeId === "n-b")?.entityId,
    ).not.toBe(speakerEntityId("P3"));
  });

  it("reuses prior merged_by_context decisions on synchronous recompute and holds when omitted", () => {
    const speakers: TranscriptSpeaker[] = [
      { speakerId: "P3", displayName: "PersonA", aliases: ["NickA"] },
    ];
    const segments = [segment("s1", "P3", "NickA here", 0, 1000)];
    const mentions = [
      mention({
        mentionId: "m-n",
        segmentId: "s1",
        speakerId: "P3",
        surface: "NickA",
        kind: "name",
        label: "Person",
      }),
    ];
    const held = runResolveTranscriptMentions({
      extraction: { rawMentions: mentions, rawRelations: [], evidences: [] },
      speakers,
      segments,
    });
    expect(held.speakerNameConflicts?.[0]).toMatchObject({ status: "held", guarded: true });
    expect(held.mentionResolutions["m-n"]?.entityId).toBe(nameEntityId("Person", "nicka"));

    const reused = runResolveTranscriptMentions({
      extraction: { rawMentions: mentions, rawRelations: [], evidences: [] },
      speakers,
      segments,
      speakerNameConflicts: [
        {
          speakerId: "P3",
          entityId: speakerEntityId("P3"),
          candidateNames: ["PersonA", "NickA"],
          clusters: [["NickA"], ["PersonA"]],
          status: "merged_by_context",
          guarded: false,
          basis: {
            stage: "llm",
            verdict: "same_person",
            signals: ["llm_same_person"],
            segmentIds: ["s1"],
          },
        },
      ],
    });
    expect(reused.speakerNameConflicts?.[0]).toMatchObject({
      status: "merged_by_context",
      guarded: false,
    });
    expect(reused.mentionResolutions["m-n"]?.entityId).toBe(speakerEntityId("P3"));
  });
});
