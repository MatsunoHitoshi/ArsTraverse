import { describe, expect, it } from "vitest";
import { buildTranscriptGraph } from "./build-graph";
import { toNameKey } from "./normalize-name";
import {
  RESOLUTION_CONFIDENCE,
  knownEntityId,
  nameEntityId,
  resolveMentions,
  speakerEntityId,
} from "./resolve-mentions";
import {
  MentionResolutionResultSchema,
  type Mention,
  type RawRelation,
  type ResolveMentionsInput,
  type TranscriptSegment,
  type TranscriptSpeaker,
} from "./schema";

function speaker(
  speakerId: string,
  displayName?: string,
  aliases?: string[],
): TranscriptSpeaker {
  return { speakerId, displayName, aliases };
}

function segment(
  segmentId: string,
  speakerId: string,
  text: string,
  isContext = false,
): TranscriptSegment {
  return {
    segmentId,
    speakerId,
    startMs: 0,
    endMs: 1000,
    text,
    isContext,
  };
}

function mention(partial: Pick<Mention, "mentionId" | "surface" | "kind"> & Partial<Mention>): Mention {
  return {
    segmentId: "seg1",
    speakerId: "s1",
    startOffset: 0,
    endOffset: partial.surface.length,
    ...partial,
  };
}

function relation(
  relationId: string,
  sourceMentionId: string,
  targetMentionId: string,
  evidenceIds: string[] = ["e1"],
): RawRelation {
  return {
    relationId,
    type: "WORKS_WITH",
    sourceMentionId,
    targetMentionId,
    evidenceIds,
  };
}

function run(input: Omit<ResolveMentionsInput, "extraction"> & { mentions: Mention[]; relations?: RawRelation[] }) {
  return resolveMentions({
    extraction: {
      rawMentions: input.mentions,
      rawRelations: input.relations ?? [],
      evidences: [],
    },
    speakers: input.speakers,
    segments: input.segments,
    knownEntities: input.knownEntities,
    overrides: input.overrides,
    options: input.options,
  });
}

function freezeDeep(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const nested of Object.values(value)) freezeDeep(nested);
}

describe("resolveMentions names", () => {
  const host = speaker("host", "司会");

  it("merges honorific variants into one entity", () => {
    const result = run({
      speakers: [host],
      segments: [segment("seg1", "host", "山田と山田さんと山田先生")],
      mentions: [
        mention({ mentionId: "m1", surface: "山田", kind: "name", label: "Person", startOffset: 0, endOffset: 2 }),
        mention({ mentionId: "m2", surface: "山田さん", kind: "name", label: "Person", startOffset: 3, endOffset: 7 }),
        mention({ mentionId: "m3", surface: "山田先生", kind: "name", label: "Person", startOffset: 8, endOffset: 12 }),
      ],
    });
    const entityId = nameEntityId("Person", "山田");
    expect(result.entities).toHaveLength(1);
    expect(result.entities[0]).toMatchObject({ entityId, name: "山田", label: "Person" });
    expect(result.mentionResolutions.m1).toMatchObject({
      entityId,
      status: "resolved",
      method: "exact",
      confidence: RESOLUTION_CONFIDENCE.exact,
      reason: "exact_name",
    });
    expect(result.mentionResolutions.m2).toMatchObject({
      entityId,
      status: "resolved",
      method: "affix_stripped",
      confidence: RESOLUTION_CONFIDENCE.affixStripped,
    });
    expect(result.mentionResolutions.m3?.entityId).toBe(entityId);
    expect(MentionResolutionResultSchema.safeParse(result).success).toBe(true);
  });

  it("leaves a shared surname ambiguous when two longer names exist", () => {
    const result = run({
      speakers: [speaker("taro", "山田太郎"), speaker("hanako", "山田花子"), host],
      segments: [segment("seg1", "host", "山田さんはどちらですか")],
      mentions: [
        mention({
          mentionId: "m1",
          surface: "山田さん",
          kind: "name",
          label: "Person",
          speakerId: "host",
        }),
      ],
    });
    expect(result.entities).toEqual([]);
    expect(result.graph.nodes).toEqual([]);
    expect(result.mentionResolutions.m1).toMatchObject({
      entityId: null,
      status: "ambiguous",
      reason: "ambiguous_name",
    });
    expect(result.mentionResolutions.m1?.candidates?.map((candidate) => candidate.entityId)).toEqual([
      speakerEntityId("hanako"),
      speakerEntityId("taro"),
    ]);
  });

  it("links a short name to the only longer speaker name", () => {
    const result = run({
      speakers: [speaker("taro", "山田太郎"), host],
      segments: [segment("seg1", "host", "山田先生が話した")],
      mentions: [
        mention({ mentionId: "m1", surface: "山田先生", kind: "name", label: "Person", speakerId: "host" }),
      ],
    });
    expect(result.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("taro"),
      status: "resolved",
      method: "affix_stripped",
      reason: "unique_partial_name",
      confidence: RESOLUTION_CONFIDENCE.partialName,
    });
    expect(result.entities[0]).toMatchObject({
      name: "山田太郎",
      aliases: ["山田"],
      speakerIds: ["taro"],
    });
  });

  it("prefers an exact speaker name over a partial longer name", () => {
    const result = run({
      speakers: [speaker("short", "山田"), speaker("taro", "山田太郎")],
      segments: [segment("seg1", "short", "山田さん")],
      mentions: [mention({ mentionId: "m1", surface: "山田さん", kind: "name", label: "Person", speakerId: "short" })],
    });
    expect(result.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("short"),
      status: "resolved",
      reason: "affix_stripped_name",
    });
  });

  it("uses a known entity when the stripped name matches only that entity", () => {
    const result = run({
      speakers: [host],
      segments: [segment("seg1", "host", "山田さん")],
      knownEntities: [{ name: "山田", label: "Person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田さん", kind: "name", label: "Person", speakerId: "host" })],
    });
    expect(result.mentionResolutions.m1?.entityId).toBe(knownEntityId("Person", "山田"));
  });

  it("merges a person known entity into the only speaker with the same name", () => {
    const result = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "山田さん")],
      knownEntities: [{ name: "山田", label: "Person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田さん", kind: "name" })],
    });
    expect(result.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
    });
    expect(result.entities.map((entity) => entity.entityId)).toEqual([speakerEntityId("s1")]);
  });

  it("follows honorificStrip for mentions and speaker names", () => {
    const speakers = [speaker("s1", "山田")];
    const segments = [segment("seg1", "s1", "山田さん")];
    const bare = mention({ mentionId: "bare", surface: "山田さん", kind: "name", label: "Person" });
    const normalized = mention({
      mentionId: "norm",
      surface: "山田さん",
      kind: "name",
      label: "Person",
      normalizedForm: "山田",
    });
    const stillSuffixed = mention({
      mentionId: "suffixed",
      surface: "山田さん",
      kind: "name",
      label: "Person",
      normalizedForm: "山田さん",
    });

    expect(
      run({ speakers, segments, mentions: [bare], options: { honorificStrip: "llm" } }).mentionResolutions.bare
        ?.entityId,
    ).toBe(nameEntityId("Person", "山田さん"));
    expect(
      run({ speakers, segments, mentions: [normalized], options: { honorificStrip: "llm" } })
        .mentionResolutions.norm?.entityId,
    ).toBe(speakerEntityId("s1"));
    expect(
      run({ speakers, segments, mentions: [stillSuffixed], options: { honorificStrip: "both" } })
        .mentionResolutions.suffixed?.entityId,
    ).toBe(speakerEntityId("s1"));
    expect(
      run({ speakers, segments, mentions: [bare], options: { honorificStrip: "config" } }).mentionResolutions
        .bare?.entityId,
    ).toBe(speakerEntityId("s1"));
  });
});

describe("resolveMentions speaker readings", () => {
  it("keeps a name reading and ignores a pronoun reading on the same speaker", () => {
    const result = run({
      speakers: [speaker("s1", "青木", ["青木さん"])],
      segments: [segment("seg1", "s1", "僕は青木さんです")],
      mentions: [
        mention({
          mentionId: "m-pro",
          surface: "僕",
          kind: "pronoun_1st",
          speakerId: "s1",
          reading: "やまだたろう",
        }),
        mention({
          mentionId: "m-name",
          surface: "青木さん",
          kind: "name",
          speakerId: "s1",
          reading: "あおき",
          startOffset: 2,
        }),
      ],
    });
    const speakerEntity = result.entities.find((item) => item.speakerIds.includes("s1"));
    expect(speakerEntity?.reading).toBe("あおき");
  });

  it("does not copy another person's reading onto the speaker through a pronoun or a mismatched name", () => {
    const result = run({
      speakers: [speaker("s1", "サトウ・ケン", ["サトウ"])],
      segments: [segment("seg1", "s1", "僕は山田です")],
      mentions: [
        mention({
          mentionId: "m-pro",
          surface: "僕",
          kind: "pronoun_1st",
          speakerId: "s1",
          reading: "やまだたろう",
        }),
        mention({
          mentionId: "m-other",
          surface: "山田",
          kind: "name",
          speakerId: "s1",
          reading: "やまだたろう",
          startOffset: 2,
        }),
        mention({
          mentionId: "m-self",
          surface: "サトウ",
          kind: "name",
          speakerId: "s1",
          reading: "さとう",
          startOffset: 0,
        }),
      ],
    });
    const speakerEntity = result.entities.find((item) => item.speakerIds.includes("s1"));
    expect(speakerEntity?.reading).toBe("さとう");
    const other = result.entities.find((item) => item.name.includes("山田"));
    expect(other?.reading).toBe("やまだたろう");
    expect(other?.entityId).not.toBe(speakerEntity?.entityId);
  });
});

describe("resolveMentions pronouns", () => {
  it("links a first-person mention to the utterance speaker", () => {
    const result = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "田中")],
      segments: [segment("seg1", "s1", "私はそう思います")],
      mentions: [
        mention({
          mentionId: "m1",
          surface: "私",
          kind: "pronoun_1st",
          extractorConfidence: 0.91,
        }),
      ],
    });
    expect(result.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "speaker_link",
      confidence: 0.91,
      reason: "speaker_first_person",
    });
    expect(result.graph.nodes[0]).toMatchObject({
      id: speakerEntityId("s1"),
      name: "山田",
      label: "Person",
      properties: { speaker_id: "s1" },
    });
  });

  it("does not link a reflexive first person, and keeps that edge out of the graph", () => {
    const result = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "田中")],
      segments: [segment("seg1", "s1", "自分を責める人がいる。田中さんだ。")],
      mentions: [
        mention({
          mentionId: "self",
          surface: "自分",
          kind: "pronoun_1st",
          reflexiveSuspected: true,
          extractorConfidence: 0.99,
          endOffset: 2,
        }),
        mention({
          mentionId: "other",
          surface: "田中さん",
          kind: "name",
          label: "Person",
          startOffset: 12,
          endOffset: 16,
        }),
      ],
      relations: [relation("r1", "self", "other")],
    });
    expect(result.mentionResolutions.self).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "reflexive_suspected",
      confidence: RESOLUTION_CONFIDENCE.unresolved,
    });
    expect(result.mentionResolutions.self?.candidates?.[0]?.entityId).toBe(speakerEntityId("s1"));
    expect(result.mentionResolutions.other?.entityId).toBe(speakerEntityId("s2"));
    expect(result.graph.relationships).toEqual([]);
    expect(result.unresolvedRelations).toEqual([
      {
        relationId: "r1",
        type: "WORKS_WITH",
        evidenceIds: ["e1"],
        endpoints: [null, speakerEntityId("s2")],
      },
    ]);
  });

  it("does not link a low-confidence first person and can be turned off", () => {
    const speakers = [speaker("s1", "山田")];
    const segments = [segment("seg1", "s1", "私")];
    const low = run({
      speakers,
      segments,
      mentions: [mention({ mentionId: "m1", surface: "私", kind: "pronoun_1st", extractorConfidence: 0.79 })],
    });
    const high = run({
      speakers,
      segments,
      mentions: [mention({ mentionId: "m1", surface: "私", kind: "pronoun_1st", extractorConfidence: 0.8 })],
    });
    const disabled = run({
      speakers,
      segments,
      mentions: [mention({ mentionId: "m1", surface: "私", kind: "pronoun_1st" })],
      options: { resolveSpeakerSelfReference: false },
    });
    expect(low.mentionResolutions.m1?.status).toBe("unresolved");
    expect(low.mentionResolutions.m1?.reason).toBe("low_extractor_confidence");
    expect(high.mentionResolutions.m1?.status).toBe("resolved");
    expect(disabled.mentionResolutions.m1).toMatchObject({
      status: "unresolved",
      reason: "self_reference_disabled",
    });
  });

  it("judges bare first-person tokens from the config list, not from hardcoded words", () => {
    const speakers = [speaker("s1", "山田")];
    const segments = [segment("seg1", "s1", "僕と彼")];
    const listed = run({
      speakers,
      segments,
      mentions: [mention({ mentionId: "m1", surface: "僕", kind: "name" })],
    });
    const third = run({
      speakers,
      segments,
      mentions: [mention({ mentionId: "m1", surface: "彼", kind: "pronoun_3rd" })],
    });
    const custom = run({
      speakers,
      segments,
      mentions: [
        mention({ mentionId: "dialect", surface: "ワイ", kind: "name" }),
        mention({ mentionId: "plain", surface: "私", kind: "name", startOffset: 2, endOffset: 3 }),
      ],
      options: {
        affixConfig: [
          {
            language: "ja",
            prefixes: [],
            suffixes: [],
            firstPerson: ["ワイ"],
            secondPerson: [],
          },
        ],
      },
    });
    expect(listed.mentionResolutions.m1?.entityId).toBe(speakerEntityId("s1"));
    expect(third.mentionResolutions.m1).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "referring_unresolved",
    });
    expect(custom.mentionResolutions.dialect?.entityId).toBe(speakerEntityId("s1"));
    expect(custom.mentionResolutions.plain?.entityId).toBe(nameEntityId("Entity", "私"));
  });

  it("links a second person to the other participant when there are two speakers", () => {
    const result = run({
      speakers: [speaker("s1", "山田", undefined), speaker("s2", "田中")],
      segments: [
        segment("seg1", "s2", "あなたはどうですか"),
        segment("seg2", "s1", "あなたに聞きます"),
      ],
      mentions: [
        mention({ mentionId: "to-host", segmentId: "seg1", speakerId: "s2", surface: "あなた", kind: "pronoun_2nd" }),
        mention({ mentionId: "to-guest", segmentId: "seg2", speakerId: "s1", surface: "あなた", kind: "pronoun_2nd" }),
      ],
    });
    expect(result.mentionResolutions["to-host"]).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "addressee_inferred",
      reason: "addressee_two_party",
    });
    expect(result.mentionResolutions["to-guest"]?.entityId).toBe(speakerEntityId("s2"));
  });

  it("uses an adjacent name, then the previous speaker, and otherwise stays unresolved", () => {
    const speakers = [speaker("tanaka", "田中"), speaker("sato", "佐藤"), speaker("suzuki", "鈴木")];
    const vocativeText = "田中さん、あなたはどう思いますか";
    const vocative = run({
      speakers,
      segments: [segment("seg1", "suzuki", vocativeText)],
      mentions: [
        mention({
          mentionId: "name",
          segmentId: "seg1",
          speakerId: "suzuki",
          surface: "田中さん",
          kind: "name",
          label: "Person",
          startOffset: 0,
          endOffset: 4,
        }),
        mention({
          mentionId: "you",
          segmentId: "seg1",
          speakerId: "suzuki",
          surface: "あなた",
          kind: "pronoun_2nd",
          startOffset: vocativeText.indexOf("あなた"),
          endOffset: vocativeText.indexOf("あなた") + 3,
        }),
      ],
    });
    expect(vocative.mentionResolutions.you).toMatchObject({
      entityId: speakerEntityId("tanaka"),
      status: "resolved",
      method: "addressee_inferred",
      reason: "addressee_vocative",
    });

    const previous = run({
      speakers,
      segments: [
        segment("seg1", "tanaka", "おはようございます"),
        segment("seg2", "sato", "あなたはどうですか"),
      ],
      mentions: [
        mention({
          mentionId: "you",
          segmentId: "seg2",
          speakerId: "sato",
          surface: "あなた",
          kind: "pronoun_2nd",
        }),
      ],
    });
    expect(previous.mentionResolutions.you).toMatchObject({
      entityId: speakerEntityId("tanaka"),
      reason: "addressee_previous_speaker",
      confidence: RESOLUTION_CONFIDENCE.addresseePrevious,
    });

    const unresolved = run({
      speakers,
      segments: [segment("seg1", "sato", "あなたは誰ですか")],
      mentions: [
        mention({ mentionId: "you", speakerId: "sato", surface: "あなた", kind: "pronoun_2nd" }),
      ],
    });
    expect(unresolved.mentionResolutions.you).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "addressee_unresolved",
    });
    expect(unresolved.graph.nodes).toEqual([]);
  });

  it("reads an adjacent address from the utterance text when it was not extracted as a mention", () => {
    const text = "田中さん、あなたはどう思いますか";
    const start = text.indexOf("あなた");
    const result = run({
      speakers: [speaker("tanaka", "田中"), speaker("sato", "佐藤"), speaker("suzuki", "鈴木")],
      segments: [segment("seg1", "suzuki", text)],
      mentions: [
        mention({
          mentionId: "you",
          speakerId: "suzuki",
          surface: "あなた",
          kind: "pronoun_2nd",
          startOffset: start,
          endOffset: start + 3,
        }),
      ],
    });
    expect(result.mentionResolutions.you).toMatchObject({
      entityId: speakerEntityId("tanaka"),
      status: "resolved",
      reason: "addressee_vocative",
    });
  });

  it("matches spaced names by token and does not prefix-match Latin lookalikes", () => {
    const speakers = [speaker("alex", "Alex Quinn"), speaker("other", "Alex Brooks"), speaker("host", "Casey")];
    const segments = [segment("seg1", "host", "Alex")];
    const ambiguous = run({
      speakers,
      segments,
      mentions: [mention({ mentionId: "m1", surface: "Alex", kind: "name", label: "Person", speakerId: "host" })],
    });
    expect(ambiguous.mentionResolutions.m1?.status).toBe("ambiguous");
    expect(ambiguous.mentionResolutions.m1?.candidates?.map((candidate) => candidate.entityId)).toEqual([
      speakerEntityId("alex"),
      speakerEntityId("other"),
    ]);

    const unique = run({
      speakers: [speaker("alex", "Alex Quinn"), speaker("host", "Casey")],
      segments,
      mentions: [mention({ mentionId: "m1", surface: "Alex", kind: "name", label: "Person", speakerId: "host" })],
    });
    expect(unique.mentionResolutions.m1?.entityId).toBe(speakerEntityId("alex"));

    const lookalike = run({
      speakers: [speaker("a", "Johnson"), speaker("host", "Casey")],
      segments,
      mentions: [mention({ mentionId: "m1", surface: "John", kind: "name", label: "Person", speakerId: "host" })],
    });
    expect(lookalike.mentionResolutions.m1?.entityId).toBe(nameEntityId("Person", "john"));
  });
});

describe("resolveMentions overrides", () => {
  it("applies a manual link without changing the extraction", () => {
    const extraction = {
      rawMentions: [
        mention({ mentionId: "m1", surface: "山田さん", kind: "name", label: "Person" }),
        mention({ mentionId: "m2", surface: "田中さん", kind: "name", label: "Person", startOffset: 5, endOffset: 9 }),
      ],
      rawRelations: [relation("r1", "m1", "m2", ["e1", "e2"])],
      evidences: [
        {
          evidenceId: "e1",
          segmentId: "seg1",
          speakerId: "host",
          startMs: 0,
          endMs: 10,
          quote: "山田さん",
          startOffset: 0,
          endOffset: 4,
          mentionIds: ["m1"],
        },
      ],
    };
    const speakers = [speaker("host", "司会")];
    const segments = [segment("seg1", "host", "山田さんと田中さん")];
    const snapshot = structuredClone(extraction);
    freezeDeep(extraction);
    freezeDeep(speakers);
    freezeDeep(segments);

    const automatic = resolveMentions({ extraction, speakers, segments });
    const cleared = resolveMentions({
      extraction,
      speakers,
      segments,
      overrides: { mentionToEntity: { m1: null } },
    });
    const forced = resolveMentions({
      extraction,
      speakers,
      segments,
      overrides: { mentionToEntity: { m1: "entity:custom:alpha" } },
    });

    expect(extraction).toEqual(snapshot);
    expect(automatic.mentionResolutions.m1?.status).toBe("resolved");
    expect(automatic.graph.relationships[0]).toMatchObject({
      id: "rel:r1",
      sourceId: automatic.mentionResolutions.m1?.entityId,
      targetId: automatic.mentionResolutions.m2?.entityId,
      properties: { evidence_ids: JSON.stringify(["e1", "e2"]) },
    });
    expect(cleared.mentionResolutions.m1?.status).toBe("unresolved");
    expect(cleared.mentionResolutions.m1?.method).toBe("manual");
    expect(cleared.graph.relationships).toEqual([]);
    expect(cleared.unresolvedRelations[0]?.endpoints[0]).toBeNull();
    expect(forced.mentionResolutions.m1).toMatchObject({
      entityId: "entity:custom:alpha",
      status: "resolved",
      method: "manual",
      confidence: RESOLUTION_CONFIDENCE.manual,
    });
    expect(forced.entities.some((entity) => entity.entityId === "entity:custom:alpha")).toBe(true);
    expect(forced.mentionResolutions.m2?.entityId).toBe(automatic.mentionResolutions.m2?.entityId);
  });

  it("can hide unresolved relations without putting them in the graph", () => {
    const result = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "田中"), speaker("s3", "佐藤")],
      segments: [segment("seg1", "s1", "あなた")],
      mentions: [mention({ mentionId: "you", surface: "あなた", kind: "pronoun_2nd" })],
      relations: [relation("r1", "you", "you")],
      options: { emitUnresolved: false },
    });
    expect(result.mentionResolutions.you?.status).toBe("unresolved");
    expect(result.unresolvedRelations).toEqual([]);
    expect(result.graph.relationships).toEqual([]);
  });

  it("renames a speaker for matching and for the entity name", () => {
    const speakers = [speaker("s1", "山田")];
    const segments = [segment("seg1", "s1", "私は佐藤さんです")];
    const mentions = [
      mention({ mentionId: "self", surface: "私", kind: "pronoun_1st", endOffset: 1 }),
      mention({
        mentionId: "old",
        surface: "山田さん",
        kind: "name",
        label: "Person",
        startOffset: 2,
        endOffset: 6,
      }),
      mention({
        mentionId: "next",
        surface: "佐藤さん",
        kind: "name",
        label: "Person",
        startOffset: 7,
        endOffset: 11,
      }),
    ];
    const renamed = run({
      speakers,
      segments,
      mentions,
      overrides: { speakerRenames: { s1: { displayName: "佐藤" } } },
    });
    expect(renamed.mentionResolutions.self?.entityId).toBe(speakerEntityId("s1"));
    expect(renamed.mentionResolutions.next?.entityId).toBe(speakerEntityId("s1"));
    expect(renamed.mentionResolutions.old?.entityId).toBe(nameEntityId("Person", "山田"));
    expect(renamed.entities.find((entity) => entity.entityId === speakerEntityId("s1"))?.name).toBe("佐藤");
  });

  it("merges speakers into one entity and keeps both ids", () => {
    const result = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "佐藤")],
      segments: [segment("seg1", "s1", "私"), segment("seg2", "s2", "私も佐藤さんです")],
      mentions: [
        mention({ mentionId: "a", segmentId: "seg1", speakerId: "s1", surface: "私", kind: "pronoun_1st" }),
        mention({ mentionId: "b", segmentId: "seg2", speakerId: "s2", surface: "私", kind: "pronoun_1st" }),
        mention({
          mentionId: "name",
          segmentId: "seg2",
          speakerId: "s2",
          surface: "佐藤さん",
          kind: "name",
          label: "Person",
          startOffset: 2,
          endOffset: 6,
        }),
      ],
      overrides: { speakerMerges: [{ intoSpeakerId: "s1", fromSpeakerIds: ["s2"] }] },
    });
    const entity = result.entities.find((item) => item.entityId === speakerEntityId("s1"));
    expect(result.mentionResolutions.a?.entityId).toBe(speakerEntityId("s1"));
    expect(result.mentionResolutions.b?.entityId).toBe(speakerEntityId("s1"));
    expect(result.mentionResolutions.name?.entityId).toBe(speakerEntityId("s1"));
    expect(entity).toMatchObject({
      name: "山田",
      speakerIds: ["s1", "s2"],
    });
    expect(entity?.aliases).toContain("佐藤");
    expect(result.graph.nodes[0]?.properties.speaker_ids).toBe(JSON.stringify(["s1", "s2"]));
  });

  it("splits a speaker across segments", () => {
    const result = run({
      speakers: [speaker("s1", "話者")],
      segments: [segment("seg1", "s1", "私は山田です"), segment("seg2", "s1", "私は佐藤です。あなたは？")],
      mentions: [
        mention({ mentionId: "a", segmentId: "seg1", surface: "私", kind: "pronoun_1st" }),
        mention({ mentionId: "b", segmentId: "seg2", surface: "私", kind: "pronoun_1st" }),
        mention({
          mentionId: "sato",
          segmentId: "seg2",
          surface: "佐藤",
          kind: "name",
          label: "Person",
          startOffset: 2,
          endOffset: 4,
        }),
        mention({
          mentionId: "you",
          segmentId: "seg2",
          surface: "あなた",
          kind: "pronoun_2nd",
          startOffset: 7,
          endOffset: 10,
        }),
      ],
      overrides: {
        speakerSplits: [
          {
            speakerId: "s1",
            parts: [
              { speakerId: "s1", displayName: "山田", segmentIds: ["seg1"] },
              { speakerId: "s2", displayName: "佐藤", segmentIds: ["seg2"] },
            ],
          },
        ],
      },
    });
    expect(result.mentionResolutions.a?.entityId).toBe(speakerEntityId("s1"));
    expect(result.mentionResolutions.b?.entityId).toBe(speakerEntityId("s2"));
    expect(result.mentionResolutions.sato?.entityId).toBe(speakerEntityId("s2"));
    expect(result.mentionResolutions.you).toMatchObject({
      entityId: speakerEntityId("s1"),
      reason: "addressee_two_party",
    });
    expect(result.entities.find((entity) => entity.entityId === speakerEntityId("s1"))?.name).toBe("山田");
    expect(result.entities.find((entity) => entity.entityId === speakerEntityId("s2"))?.name).toBe("佐藤");
  });
});

describe("resolveMentions determinism", () => {
  it("returns the same ids and order for the same input, including reversed mention lists", () => {
    const speakers = [speaker("s1", "山田"), speaker("s2", "田中")];
    const segments = [segment("seg1", "s1", "私と田中さん"), segment("seg2", "s2", "山田さん")];
    const mentions = [
      mention({ mentionId: "self", segmentId: "seg1", speakerId: "s1", surface: "私", kind: "pronoun_1st" }),
      mention({
        mentionId: "tanaka",
        segmentId: "seg1",
        speakerId: "s1",
        surface: "田中さん",
        kind: "name",
        label: "Person",
        startOffset: 2,
        endOffset: 6,
      }),
      mention({
        mentionId: "yamada",
        segmentId: "seg2",
        speakerId: "s2",
        surface: "山田さん",
        kind: "name",
        label: "Person",
      }),
    ];
    const relations = [relation("r2", "tanaka", "yamada"), relation("r1", "self", "tanaka")];
    const first = run({ speakers, segments, mentions, relations });
    const second = run({ speakers, segments, mentions, relations });
    const reversed = run({
      speakers,
      segments,
      mentions: [...mentions].reverse(),
      relations: [...relations].reverse(),
    });
    expect(second).toEqual(first);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(first));
    expect(first.graph.relationships.map((item) => item.id)).toEqual(["rel:r1", "rel:r2"]);
    expect(first.graph.nodes.map((node) => node.id)).toEqual([
      speakerEntityId("s1"),
      speakerEntityId("s2"),
    ]);
  });
});

describe("resolveMentions plural pronouns and speaker known entities", () => {
  const speakers = [speaker("s1", "山田"), speaker("s2", "田中")];
  const segments = [segment("seg1", "s1", "自分たちはあなたたちを待っている")];

  it("keeps plural first and second person unresolved and does not link singular 自分", () => {
    const plural = run({
      speakers,
      segments,
      mentions: [
        mention({ mentionId: "we", surface: "自分たち", kind: "pronoun_1st", extractorConfidence: 0.95 }),
        mention({
          mentionId: "you",
          surface: "あなたたち",
          kind: "pronoun_2nd",
          speakerId: "s1",
          startOffset: 4,
          endOffset: 9,
        }),
        mention({ mentionId: "en", surface: "we", kind: "pronoun_1st", startOffset: 9, endOffset: 11 }),
        mention({
          mentionId: "youall",
          surface: "you all",
          kind: "pronoun_2nd",
          startOffset: 12,
          endOffset: 19,
        }),
      ],
    });
    expect(plural.mentionResolutions.we).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "plural_first_person",
    });
    expect(plural.mentionResolutions.we?.candidates?.[0]?.entityId).toBe(speakerEntityId("s1"));
    expect(plural.mentionResolutions.en?.reason).toBe("plural_first_person");
    expect(plural.mentionResolutions.you).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "plural_second_person",
    });
    expect(plural.mentionResolutions.you?.candidates?.map((candidate) => candidate.entityId)).toEqual([
      speakerEntityId("s2"),
    ]);
    expect(plural.mentionResolutions.youall?.reason).toBe("plural_second_person");
    expect(plural.graph.nodes.map((node) => node.name)).not.toContain("自分たち");
    expect(plural.graph.nodes.map((node) => node.name)).not.toContain("あなたたち");

    const singular = run({
      speakers,
      segments: [segment("seg1", "s1", "自分はあなたを待つ")],
      mentions: [
        mention({ mentionId: "self", surface: "自分", kind: "pronoun_1st", extractorConfidence: 0.95 }),
        mention({ mentionId: "you", surface: "あなた", kind: "pronoun_2nd", startOffset: 3, endOffset: 6 }),
      ],
    });
    expect(singular.mentionResolutions.self).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "reflexive_pronoun",
    });
    expect(singular.mentionResolutions.self?.candidates?.[0]?.entityId).toBe(speakerEntityId("s1"));
    expect(singular.mentionResolutions.you).toMatchObject({
      entityId: speakerEntityId("s2"),
      status: "resolved",
    });
  });

  it("holds particle-attached 自分 and does not treat compound nouns as 自分", () => {
    const speakers = [speaker("s1", "佐藤")];
    const heldSurfaces = ["自分が", "自分の", "自分で", "自分でも", "自分の中で", "自分自身"];
    const held = run({
      speakers,
      segments: [segment("seg1", "s1", "自分が自分の考えを自分で自分でも自分の中で自分自身が扱う")],
      mentions: heldSurfaces.map((surface, index) =>
        mention({
          mentionId: `h${index}`,
          surface,
          kind: "pronoun_1st",
          extractorConfidence: 0.95,
        }),
      ),
    });
    for (const [index, surface] of heldSurfaces.entries()) {
      expect(held.mentionResolutions[`h${index}`], surface).toMatchObject({
        entityId: null,
        status: "unresolved",
        reason: "reflexive_pronoun",
      });
    }

    const compounds = ["自分勝手", "自分史", "自分磨き", "自分流"];
    const linkedCompounds = run({
      speakers,
      segments: [segment("seg1", "s1", "自分勝手と自分史と自分磨きと自分流")],
      mentions: compounds.map((surface, index) =>
        mention({
          mentionId: `c${index}`,
          surface,
          kind: "pronoun_1st",
          extractorConfidence: 0.95,
        }),
      ),
    });
    for (const [index] of compounds.entries()) {
      expect(linkedCompounds.mentionResolutions[`c${index}`]).toMatchObject({
        entityId: speakerEntityId("s1"),
        status: "resolved",
        method: "speaker_link",
      });
    }

    const others = run({
      speakers,
      segments: [segment("seg1", "s1", "私が僕の俺で")],
      mentions: [
        mention({ mentionId: "watashi", surface: "私が", kind: "pronoun_1st", extractorConfidence: 0.95 }),
        mention({ mentionId: "boku", surface: "僕の", kind: "pronoun_1st", extractorConfidence: 0.95 }),
        mention({ mentionId: "ore", surface: "俺で", kind: "pronoun_1st", extractorConfidence: 0.95 }),
      ],
    });
    expect(others.mentionResolutions.watashi).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "speaker_link",
    });
    expect(others.mentionResolutions.boku?.status).toBe("resolved");
    expect(others.mentionResolutions.ore?.status).toBe("resolved");

    const manual = run({
      speakers,
      segments: [segment("seg1", "s1", "自分が決める")],
      mentions: [mention({ mentionId: "m1", surface: "自分が", kind: "pronoun_1st" })],
      overrides: { mentionToEntity: { m1: speakerEntityId("s1") } },
    });
    expect(manual.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "manual",
    });
  });

  it("leaves 自分 unresolved even without reflexiveSuspected, and still links 私", () => {
    const speakers = [speaker("s1", "佐藤")];
    const held = run({
      speakers,
      segments: [segment("seg1", "s1", "自分は佐藤ハウスにいる")],
      mentions: [
        mention({
          mentionId: "self",
          surface: "自分",
          kind: "pronoun_1st",
          reflexiveSuspected: false,
          extractorConfidence: 0.95,
        }),
      ],
    });
    expect(held.mentionResolutions.self).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "reflexive_pronoun",
    });
    expect(held.mentionResolutions.self?.candidates?.[0]?.entityId).toBe(speakerEntityId("s1"));
    expect(held.graph.nodes.map((node) => node.name)).not.toContain("自分");

    const linked = run({
      speakers,
      segments: [segment("seg1", "s1", "私はそう思います")],
      mentions: [mention({ mentionId: "m1", surface: "私", kind: "pronoun_1st", extractorConfidence: 0.95 })],
    });
    expect(linked.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "speaker_link",
      reason: "speaker_first_person",
    });
  });

  it("holds a mention when the extractor sets plural, and lets a manual link win", () => {
    const flagged = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "自分")],
      mentions: [mention({ mentionId: "m1", surface: "自分", kind: "pronoun_1st", plural: true })],
    });
    expect(flagged.mentionResolutions.m1).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "plural_first_person",
    });

    const manual = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "自分たち")],
      mentions: [mention({ mentionId: "m1", surface: "自分たち", kind: "pronoun_1st" })],
      overrides: { mentionToEntity: { m1: speakerEntityId("s1") } },
    });
    expect(manual.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "manual",
    });
  });

  it("uses the plural suffix list instead of a hardcoded ending", () => {
    const bare = {
      language: "ja",
      prefixes: [],
      suffixes: [],
      firstPerson: ["自分"],
      secondPerson: ["あなた"],
    };
    const without = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "田中")],
      segments: [segment("seg1", "s1", "自分たち")],
      mentions: [mention({ mentionId: "m1", surface: "自分たち", kind: "pronoun_1st" })],
      options: { affixConfig: [bare] },
    });
    const withSuffix = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "田中")],
      segments: [segment("seg1", "s1", "自分たち")],
      mentions: [mention({ mentionId: "m1", surface: "自分たち", kind: "pronoun_1st" })],
      options: { affixConfig: [{ ...bare, pluralSuffixes: ["たち"] }] },
    });
    expect(without.mentionResolutions.m1?.status).toBe("resolved");
    expect(withSuffix.mentionResolutions.m1).toMatchObject({
      status: "unresolved",
      reason: "plural_first_person",
    });
  });

  it("folds one same-named person known entity into the speaker after renames and aliases", () => {
    const renamed = run({
      speakers: [speaker("s1", "佐藤")],
      segments: [segment("seg1", "s1", "山田さん")],
      knownEntities: [{ name: "山田", label: "person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田さん", kind: "name", label: "Person" })],
      overrides: { speakerRenames: { s1: { displayName: "山田" } } },
    });
    expect(renamed.mentionResolutions.m1?.entityId).toBe(speakerEntityId("s1"));
    expect(renamed.entities).toHaveLength(1);

    const alias = run({
      speakers: [speaker("s1", "田中", ["山田"])],
      segments: [segment("seg1", "s1", "山田")],
      knownEntities: [{ name: "山田", label: "Person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田", kind: "name" })],
    });
    expect(alias.mentionResolutions.m1?.entityId).toBe(knownEntityId("Person", "山田"));
    expect(alias.speakerNameConflicts?.[0]).toMatchObject({ speakerId: "s1", status: "held", guarded: true });

    const confirmedAlias = run({
      speakers: [{ speakerId: "s1", displayName: "田中", aliases: ["山田"], nameConfirmed: true }],
      segments: [segment("seg1", "s1", "山田")],
      knownEntities: [{ name: "山田", label: "Person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田", kind: "name" })],
    });
    expect(confirmedAlias.mentionResolutions.m1?.entityId).toBe(speakerEntityId("s1"));
    expect(confirmedAlias.entities.map((entity) => entity.entityId)).toEqual([speakerEntityId("s1")]);
  });

  it("stays ambiguous when two speakers share the name, and does not fold a non-person label", () => {
    const two = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "山田")],
      segments: [segment("seg1", "s1", "山田さん")],
      knownEntities: [{ name: "山田", label: "Person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田さん", kind: "name" })],
    });
    expect(two.mentionResolutions.m1?.status).toBe("ambiguous");
    expect(two.mentionResolutions.m1?.candidates?.map((candidate) => candidate.entityId).sort()).toEqual(
      [knownEntityId("Person", "山田"), speakerEntityId("s1"), speakerEntityId("s2")].sort(),
    );

    const work = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "山田")],
      knownEntities: [{ name: "山田", label: "Work" }],
      mentions: [mention({ mentionId: "m1", surface: "山田", kind: "name" })],
    });
    expect(work.mentionResolutions.m1?.status).toBe("ambiguous");
    expect(work.mentionResolutions.m1?.candidates?.map((candidate) => candidate.entityId).sort()).toEqual(
      [knownEntityId("Work", "山田"), speakerEntityId("s1")].sort(),
    );

    const replaced = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "山田")],
      knownEntities: [{ name: "山田", label: "Person" }],
      mentions: [mention({ mentionId: "m1", surface: "山田", kind: "name" })],
      options: { personLabels: ["Human"] },
    });
    expect(replaced.mentionResolutions.m1?.status).toBe("ambiguous");
    expect(replaced.mentionResolutions.m1?.candidates?.map((candidate) => candidate.entityId).sort()).toEqual(
      [knownEntityId("Person", "山田"), speakerEntityId("s1")].sort(),
    );
  });
});

describe("resolveMentions third person, deixis, and same-entity relations", () => {
  it("does not create an entity from a third-person or deictic normalizedForm", () => {
    const third = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "彼は来た")],
      mentions: [
        mention({
          mentionId: "he",
          surface: "彼",
          kind: "pronoun_3rd",
          normalizedForm: "彼",
          label: "Person",
        }),
      ],
    });
    expect(third.mentionResolutions.he).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "referring_unresolved",
    });
    expect(third.entities).toEqual([]);
    expect(third.graph.nodes).toEqual([]);

    const deixis = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "これは大きい")],
      mentions: [
        mention({ mentionId: "this", surface: "これ", kind: "deixis", normalizedForm: "これ" }),
      ],
    });
    expect(deixis.mentionResolutions.this).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "referring_unresolved",
    });
    expect(deixis.entities).toEqual([]);
  });

  it("links a third person only when normalizedForm uniquely names an existing entity", () => {
    const linked = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "彼は来た")],
      mentions: [
        mention({
          mentionId: "he",
          surface: "彼",
          kind: "pronoun_3rd",
          normalizedForm: "山田",
          label: "Person",
        }),
      ],
    });
    expect(linked.mentionResolutions.he).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      reason: "existing_entity",
    });
    expect(linked.entities.map((entity) => entity.entityId)).toEqual([speakerEntityId("s1")]);

    const ambiguous = run({
      speakers: [speaker("s1", "山田"), speaker("s2", "山田")],
      segments: [segment("seg1", "s1", "彼")],
      mentions: [
        mention({ mentionId: "he", surface: "彼", kind: "pronoun_3rd", normalizedForm: "山田" }),
      ],
    });
    expect(ambiguous.mentionResolutions.he?.status).toBe("unresolved");
    expect(ambiguous.mentionResolutions.he?.entityId).toBeNull();
    expect(ambiguous.entities).toEqual([]);
    expect(ambiguous.mentionResolutions.he?.candidates?.map((candidate) => candidate.entityId).sort()).toEqual(
      [speakerEntityId("s1"), speakerEntityId("s2")].sort(),
    );

    const manual = run({
      speakers: [speaker("s1", "山田")],
      segments: [segment("seg1", "s1", "彼")],
      mentions: [mention({ mentionId: "he", surface: "彼", kind: "pronoun_3rd", normalizedForm: "彼" })],
      overrides: { mentionToEntity: { he: speakerEntityId("s1") } },
    });
    expect(manual.mentionResolutions.he).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      method: "manual",
    });
  });

  it("drops coreference self-loops and warns on other same-entity relations", () => {
    const speakers = [speaker("s1", "山田"), speaker("s2", "田中")];
    const segments = [segment("seg1", "s1", "私は山田です")];
    const mentions = [
      mention({ mentionId: "self", surface: "私", kind: "pronoun_1st", extractorConfidence: 0.95 }),
      mention({
        mentionId: "name",
        surface: "山田",
        kind: "name",
        label: "Person",
        startOffset: 3,
        endOffset: 5,
      }),
    ];
    const coref = run({
      speakers,
      segments,
      mentions,
      relations: [
        {
          relationId: "coref",
          type: "COREFERS_TO",
          sourceMentionId: "self",
          targetMentionId: "name",
          evidenceIds: ["e1"],
        },
      ],
    });
    expect(coref.mentionResolutions.self?.entityId).toBe(speakerEntityId("s1"));
    expect(coref.mentionResolutions.name?.entityId).toBe(speakerEntityId("s1"));
    expect(coref.graph.relationships).toEqual([]);
    expect(coref.unresolvedRelations).toEqual([]);
    expect(coref.meta.warnings).toBeUndefined();

    const loop = run({
      speakers,
      segments,
      mentions,
      relations: [
        {
          relationId: "work",
          type: "WORKS_AT",
          sourceMentionId: "self",
          targetMentionId: "name",
          evidenceIds: ["e1"],
        },
        {
          relationId: "knows",
          type: "KNOWS",
          sourceMentionId: "name",
          targetMentionId: "self",
          evidenceIds: ["e1"],
        },
      ],
    });
    expect(loop.graph.relationships).toEqual([]);
    expect(loop.unresolvedRelations).toEqual([]);
    expect(loop.meta.warnings).toEqual([
      expect.objectContaining({
        code: "same_entity_relation",
        count: 2,
        relationIds: ["knows", "work"],
      }),
    ]);

    const distinct = run({
      speakers,
      segments,
      mentions: [
        mention({ mentionId: "a", surface: "山田", kind: "name", label: "Person" }),
        mention({
          mentionId: "b",
          surface: "田中",
          kind: "name",
          label: "Person",
          speakerId: "s2",
          startOffset: 2,
          endOffset: 4,
        }),
      ],
      relations: [
        {
          relationId: "knows",
          type: "KNOWS",
          sourceMentionId: "a",
          targetMentionId: "b",
          evidenceIds: ["e1"],
        },
      ],
    });
    expect(distinct.graph.relationships.map((relation) => relation.type)).toEqual(["KNOWS"]);
    expect(distinct.meta.warnings).toBeUndefined();
  });

  it("offers every other effective speaker as a plural second-person candidate", () => {
    const result = run({
      speakers: [speaker("a", "山田"), speaker("b", "田中"), speaker("c", "佐藤")],
      segments: [segment("seg1", "b", "あなたたち")],
      mentions: [mention({ mentionId: "you", surface: "あなたたち", kind: "pronoun_2nd", speakerId: "b" })],
    });
    expect(result.mentionResolutions.you).toMatchObject({
      entityId: null,
      status: "unresolved",
      reason: "plural_second_person",
    });
    expect(result.mentionResolutions.you?.candidates?.map((candidate) => candidate.entityId)).toEqual([
      speakerEntityId("a"),
      speakerEntityId("c"),
    ]);
  });
});

describe("resolveMentions name variants", () => {
  it("folds kana and matches a name part without guessing different kanji", () => {
    const kana = run({
      speakers: [speaker("s1", "司会")],
      segments: [segment("seg1", "s1", "さとうくんが来た")],
      knownEntities: [{ name: "サトウ・ケン", label: "Person" }],
      mentions: [
        mention({ mentionId: "m1", surface: "さとうくん", kind: "name", label: "Person", endOffset: 5 }),
      ],
    });
    expect(kana.mentionResolutions.m1).toMatchObject({
      entityId: knownEntityId("Person", toNameKey("サトウ・ケン")),
      status: "resolved",
    });
    expect(kana.entities).toHaveLength(1);

    const differentKanji = run({
      speakers: [speaker("s1", "青木")],
      segments: [segment("seg1", "s1", "青樹が来た")],
      mentions: [mention({ mentionId: "m1", surface: "青樹", kind: "name", label: "Person" })],
    });
    expect(differentKanji.mentionResolutions.m1?.entityId).not.toBe(speakerEntityId("s1"));

    const byReading = run({
      speakers: [speaker("s1", "青木", undefined)],
      segments: [segment("seg1", "s1", "あおきさん")],
      mentions: [mention({ mentionId: "m1", surface: "あおきさん", kind: "name", label: "Person" })],
    });
    expect(byReading.mentionResolutions.m1?.entityId).not.toBe(speakerEntityId("s1"));

    const withReading = run({
      speakers: [{ speakerId: "s1", displayName: "青木", reading: "あおき" }],
      segments: [segment("seg1", "s1", "あおきさん")],
      mentions: [mention({ mentionId: "m1", surface: "あおきさん", kind: "name", label: "Person" })],
    });
    expect(withReading.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
    });

    const sharedReading = run({
      speakers: [
        { speakerId: "s1", displayName: "青木", reading: "あおき" },
        { speakerId: "s2", displayName: "青樹", reading: "あおき" },
      ],
      segments: [segment("seg1", "s1", "あおき")],
      mentions: [mention({ mentionId: "m1", surface: "あおき", kind: "name", label: "Person" })],
    });
    expect(sharedReading.mentionResolutions.m1?.status).toBe("ambiguous");

    const kanji = run({
      speakers: [{ speakerId: "s1", displayName: "青木", reading: "やまだ" }],
      segments: [segment("seg1", "s1", "山田さんが来た")],
      mentions: [
        mention({
          mentionId: "m1",
          surface: "山田さん",
          kind: "name",
          label: "Person",
          reading: "やまだ",
        }),
      ],
    });
    expect(kanji.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
      reason: "reading_match",
    });
    expect(kanji.entities[0]?.reading).toBe("やまだ");
    expect(kanji.graph.nodes[0]?.properties.reading).toBe("やまだ");

    const droppedVowel = run({
      speakers: [{ speakerId: "s1", displayName: "青木", reading: "おおさか" }],
      segments: [segment("seg1", "s1", "おさかさん")],
      mentions: [mention({ mentionId: "m1", surface: "おさかさん", kind: "name", label: "Person" })],
    });
    expect(droppedVowel.mentionResolutions.m1).toMatchObject({
      entityId: speakerEntityId("s1"),
      status: "resolved",
    });

    const noReading = run({
      speakers: [{ speakerId: "s1", displayName: "青木", reading: "やまだ" }],
      segments: [segment("seg1", "s1", "山田さん")],
      mentions: [mention({ mentionId: "m1", surface: "山田さん", kind: "name", label: "Person" })],
    });
    expect(noReading.mentionResolutions.m1?.entityId).not.toBe(speakerEntityId("s1"));

    const near = run({
      speakers: [{ speakerId: "s1", displayName: "青木", reading: "やまだ" }],
      segments: [segment("seg1", "s1", "山田さん")],
      mentions: [
        mention({
          mentionId: "m1",
          surface: "山田さん",
          kind: "name",
          label: "Person",
          reading: "やまや",
        }),
      ],
    });
    expect(near.mentionResolutions.m1).toMatchObject({
      status: "ambiguous",
      reason: "reading_near",
      entityId: null,
    });
    expect(near.mentionResolutions.m1?.candidates?.map((candidate) => candidate.entityId)).toEqual([
      speakerEntityId("s1"),
    ]);
    expect(near.entities).toHaveLength(0);
  });
});

describe("buildTranscriptGraph", () => {
  it("drops a relation when either endpoint is unresolved", () => {
    const graph = buildTranscriptGraph({
      entities: [
        {
          entityId: "entity:speaker:s1",
          name: "山田",
          label: "Person",
          aliases: [],
          speakerIds: ["s1"],
          mentionIds: ["m1"],
          reading: null,
        },
      ],
      mentionResolutions: {
        m1: {
          entityId: "entity:speaker:s1",
          status: "resolved",
          method: "exact",
          confidence: 0.95,
          reason: "exact_name",
        },
        m2: { entityId: null, status: "ambiguous", confidence: 0.4, reason: "ambiguous_name" },
      },
      rawRelations: [relation("r1", "m1", "m2")],
    });
    expect(graph.graph.relationships).toEqual([]);
    expect(graph.unresolvedRelations[0]?.endpoints).toEqual(["entity:speaker:s1", null]);
  });
});
