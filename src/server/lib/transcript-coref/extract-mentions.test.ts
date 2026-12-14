import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TranscriptConcurrencyLimitError,
  TranscriptWindowLimitError,
  transcriptWindowSystemPrompt,
} from "./extract-mentions";
import { sanitizeNormalizedForm, sanitizeTypeLabel } from "./sanitize-mention";
import type { TranscriptWindowModelCaller, TranscriptWindowPrompt } from "./extract-mentions";
import type { LlmWindowExtraction } from "./llm-window-schema";
import { createOpenAIWindowCaller } from "./openai-window-caller";
import { runResolveTranscriptMentions } from "./resolve-transcript-mentions";
import {
  ExtractKGFromTranscriptResultSchema,
  runExtractKGFromTranscript,
} from "./run-transcript-kg";
import { nameEntityId, speakerEntityId } from "./resolve-mentions";
import { toNameKey } from "./normalize-name";
import {
  ExtractKGFromTranscriptInputSchema,
  type ExtractKGFromTranscriptInput,
  type TranscriptSegment,
} from "./schema";

vi.mock("./openai-window-caller", () => ({
  createOpenAIWindowCaller: vi.fn(() => async () => {
    throw new Error("LLM should not be called");
  }),
}));

const nullable = {
  normalizedForm: null,
  label: null,
  extractorConfidence: null,
  reflexiveSuspected: null,
  plural: null,
};

function readPrompt(user: string): TranscriptWindowPrompt {
  const parsed: unknown = JSON.parse(user);
  if (typeof parsed !== "object" || parsed === null || !("segments" in parsed)) {
    throw new Error("window prompt was not JSON");
  }
  return parsed as TranscriptWindowPrompt;
}

function interviewInput(): ExtractKGFromTranscriptInput {
  return ExtractKGFromTranscriptInputSchema.parse({
    speakers: [
      { speakerId: "s-yamada", displayName: "山田", role: "interviewee" },
      { speakerId: "s-tanaka", displayName: "田中", role: "interviewer" },
    ],
    knownEntities: [{ name: "研究所", label: "Organization" }],
    segments: [
      {
        segmentId: "c0",
        speakerId: "s-tanaka",
        startMs: 0,
        endMs: 500,
        text: "前日に佐藤が来た。",
        isContext: true,
      },
      {
        segmentId: "a0",
        speakerId: "s-tanaka",
        startMs: 1000,
        endMs: 2000,
        text: "山田さんはどこにいますか。",
      },
      {
        segmentId: "a1",
        speakerId: "s-yamada",
        startMs: 2000,
        endMs: 4000,
        text: "自分は研究室にいます。あなたは外ですか。",
      },
      {
        segmentId: "a2",
        speakerId: "s-tanaka",
        startMs: 4000,
        endMs: 5500,
        text: "山田が残したメモは未整理です。",
      },
    ],
  });
}

function scripted(request: { user: string }): LlmWindowExtraction {
  const prompt = readPrompt(request.user);
  const primary = prompt.segments.filter((segment) => segment.role === "primary");
  const primaryId = primary[0]?.segmentId;
  if (primary.length !== 1 || primaryId === undefined) {
    throw new Error("expected one primary segment");
  }
  if (primaryId === "a0") {
    return {
      rawMentions: [
        {
          ...nullable,
          segmentId: "c0",
          surface: "佐藤",
          kind: "name",
          normalizedForm: "佐藤",
          label: "Person",
          extractorConfidence: 0.9,
        },
        {
          ...nullable,
          segmentId: "a0",
          surface: "山田さん",
          kind: "name",
          normalizedForm: "山田",
          label: "Person",
          extractorConfidence: 0.95,
        },
        {
          ...nullable,
          segmentId: "a0",
          surface: "存在しない人",
          kind: "name",
          normalizedForm: "存在しない人",
          label: "Person",
          extractorConfidence: 0.4,
        },
      ],
      rawRelations: [
        { type: "KNOWS", sourceMentionIndex: 0, targetMentionIndex: 1, evidenceIndexes: [0] },
      ],
      evidences: [
        { segmentId: "c0", quote: "佐藤", mentionIndexes: [0] },
        { segmentId: "a0", quote: "山田さん", mentionIndexes: [1] },
      ],
    };
  }
  if (primaryId === "a1") {
    return {
      rawMentions: [
        {
          ...nullable,
          segmentId: "a1",
          surface: "自分",
          kind: "pronoun_1st",
          extractorConfidence: 0.93,
          reflexiveSuspected: false,
        },
        {
          ...nullable,
          segmentId: "a1",
          surface: "あなた",
          kind: "pronoun_2nd",
          extractorConfidence: 0.9,
        },
        {
          ...nullable,
          segmentId: "a1",
          surface: "研究室",
          kind: "name",
          normalizedForm: "研究室",
          label: "Organization",
          extractorConfidence: 0.91,
          plural: true,
        },
      ],
      rawRelations: [
        { type: "WORKS_AT", sourceMentionIndex: 0, targetMentionIndex: 2, evidenceIndexes: [0] },
      ],
      evidences: [
        { segmentId: "a1", quote: "自分は研究室にいます", mentionIndexes: [0, 2] },
      ],
    };
  }
  if (primaryId === "a2") {
    return {
      rawMentions: [
        {
          ...nullable,
          segmentId: "a2",
          surface: "山田",
          kind: "name",
          normalizedForm: "山田",
          label: "Person",
          extractorConfidence: 0.96,
        },
        {
          ...nullable,
          segmentId: "a2",
          surface: "メモ",
          kind: "description",
          extractorConfidence: 0.7,
        },
      ],
      rawRelations: [
        { type: "ABOUT", sourceMentionIndex: 1, targetMentionIndex: 0, evidenceIndexes: [0] },
      ],
      evidences: [{ segmentId: "a2", quote: "山田が残したメモ", mentionIndexes: [0, 1] }],
    };
  }
  throw new Error(`unexpected segment ${primaryId}`);
}

function limits() {
  return {
    model: "gpt-5.4-mini",
    windowMaxTokens: 1,
    windowContextTokens: 0,
    windowConcurrency: 1,
  };
}

describe("mention field sanitation", () => {
  it("rejects junk labels and punctuation-only forms", () => {
    expect(sanitizeTypeLabel(":null,")).toBeNull();
    expect(sanitizeTypeLabel(".")).toBeNull();
    expect(sanitizeTypeLabel(":speaker")).toBeNull();
    expect(sanitizeTypeLabel("null")).toBeNull();
    expect(sanitizeTypeLabel("speaker")).toBeNull();
    expect(sanitizeTypeLabel("Person")).toBe("Person");
    expect(sanitizeNormalizedForm(":null,")).toBeNull();
    expect(sanitizeNormalizedForm(".")).toBeNull();
    expect(sanitizeNormalizedForm("")).toBeNull();
    expect(sanitizeNormalizedForm("山田")).toBe("山田");
    expect(sanitizeNormalizedForm("林")).toBe("林");
    expect(sanitizeNormalizedForm("第3")).toBe("第3");
    expect(sanitizeNormalizedForm("山田（太郎）")).toBe("山田 太郎");
  });

  it("does not retry a single salvaged or isolated form", async () => {
    let calls = 0;
    const callModel: TranscriptWindowModelCaller = async () => {
      calls += 1;
      return {
        rawMentions: [
          {
            ...nullable,
            segmentId: "seg",
            surface: "山田",
            kind: "name",
            label: "Person",
            normalizedForm: "山田（太郎）",
          },
        ],
        rawRelations: [],
        evidences: [],
      };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田" }],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 50,
      windowContextTokens: 0,
    });
    expect(calls).toBe(1);
    expect(result.extraction.rawMentions[0]?.normalizedForm).toBe("山田 太郎");
    expect(result.meta.warnings.some((warning) => warning.code === "invalid_normalized_form")).toBe(false);
    expect(result.meta.warnings.some((warning) => warning.code === "high_violation_rate")).toBe(false);
  });

  it("drops a segment id that is not in the input", async () => {
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [
        { ...nullable, segmentId: "seg-missing-999", surface: "山田", kind: "name", label: "Person", normalizedForm: "山田" },
        { ...nullable, segmentId: "seg", surface: "田中", kind: "name", label: "Person", normalizedForm: "田中" },
      ],
      rawRelations: [],
      evidences: [],
    });
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "田中" }],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 50,
      windowContextTokens: 0,
      mentionViolationRetryThreshold: 0.9,
    });
    expect(result.extraction.rawMentions.map((mention) => mention.surface)).toEqual(["田中"]);
    expect(result.meta.warnings.filter((warning) => warning.code === "unknown_segment_id")).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
  });

  it("retries a window once when most mentions are invalid", async () => {
    let calls = 0;
    const users: string[] = [];
    const callModel: TranscriptWindowModelCaller = async (request) => {
      calls += 1;
      users.push(request.user);
      const broken = calls === 1;
      return {
        rawMentions: [
          {
            ...nullable,
            segmentId: broken ? "missing-segment" : "seg",
            surface: "山田",
            kind: "name",
            label: broken ? ":null," : "Person",
            normalizedForm: broken ? ":null" : "山田",
          },
          {
            ...nullable,
            segmentId: "seg",
            surface: "田中",
            kind: "name",
            label: broken ? "." : "Person",
            normalizedForm: broken ? "." : "田中",
          },
        ],
        rawRelations: [],
        evidences: [],
      };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田と田中" }],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 50,
      windowContextTokens: 0,
      mentionViolationRetryThreshold: 0.5,
      mentionViolationRetryMinCount: 1,
    });
    expect(calls).toBe(2);
    expect(users[1]).toContain("corrections");
    expect(result.extraction.rawMentions.map((mention) => mention.label)).toEqual(["Person", "Person"]);
    expect(result.meta.warnings.some((warning) => warning.code === "high_violation_rate")).toBe(false);
    expect(result.graph.nodes.some((node) => node.id.includes("null"))).toBe(false);
  });

  it("does not retry when only labels are invalid", async () => {
    let calls = 0;
    const callModel: TranscriptWindowModelCaller = async () => {
      calls += 1;
      return {
        rawMentions: [
          { ...nullable, segmentId: "seg", surface: "山田", kind: "name", label: ":null,", normalizedForm: "山田" },
        ],
        rawRelations: [],
        evidences: [],
      };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田" }],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 50,
      windowContextTokens: 0,
      mentionViolationRetryThreshold: 0.25,
    });
    expect(calls).toBe(1);
    expect(result.extraction.rawMentions[0]?.label).toBeUndefined();
    expect(result.meta.warnings.some((warning) => warning.code === "invalid_label")).toBe(true);
    expect(result.meta.warnings.some((warning) => warning.code === "high_violation_rate")).toBe(false);
  });

  it("stops when the request is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const callModel: TranscriptWindowModelCaller = async () => {
      calls += 1;
      return { rawMentions: [], rawRelations: [], evidences: [] };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田" }],
    });
    await expect(
      runExtractKGFromTranscript(input, {
        callModel,
        model: "gpt-5.4-mini",
        windowMaxTokens: 50,
        windowContextTokens: 0,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(0);
  });

  it("keeps the sanitized window when the retry is still invalid", async () => {
    let calls = 0;
    const callModel: TranscriptWindowModelCaller = async () => {
      calls += 1;
      return {
        rawMentions: [
          {
            ...nullable,
            segmentId: "seg",
            surface: "山田",
            kind: "name",
            label: ":null,",
            normalizedForm: ":null,",
          },
        ],
        rawRelations: [],
        evidences: [],
      };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text: "山田" }],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 50,
      windowContextTokens: 0,
      mentionViolationRetryThreshold: 0.5,
      mentionViolationRetryMinCount: 1,
    });
    expect(calls).toBe(2);
    expect(result.extraction.rawMentions).toHaveLength(1);
    expect(result.extraction.rawMentions[0]?.label).toBeUndefined();
    expect(result.extraction.rawMentions[0]?.normalizedForm).toBeUndefined();
    expect(result.meta.warnings.filter((warning) => warning.code === "invalid_label")).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
    expect(result.meta.warnings.filter((warning) => warning.code === "invalid_normalized_form")).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
    expect(result.meta.warnings.some((warning) => warning.code === "high_violation_rate")).toBe(true);
    expect(result.graph.nodes.some((node) => node.id.includes("null") || node.name.includes("null"))).toBe(false);
  });
});

describe("extractKGFromTranscript", () => {
  beforeEach(() => {
    vi.mocked(createOpenAIWindowCaller).mockReset();
    vi.mocked(createOpenAIWindowCaller).mockImplementation(() => async () => {
      throw new Error("LLM should not be called");
    });
  });

  it("grounds quotes, drops context and missing quotes, and resolves the interview", async () => {
    const calls: { system: string; user: string }[] = [];
    const callModel: TranscriptWindowModelCaller = async (request) => {
      calls.push(request);
      return scripted(request);
    };
    const input = interviewInput();
    const result = await runExtractKGFromTranscript(input, { callModel, ...limits() });

    expect(createOpenAIWindowCaller).not.toHaveBeenCalled();
    expect(ExtractKGFromTranscriptResultSchema.safeParse(result).success).toBe(true);
    expect(result.meta).toMatchObject({
      schemaVersion: 2,
      model: "gpt-5.4-mini",
      windowCount: 3,
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.system).toBe(transcriptWindowSystemPrompt());
    expect(calls[0]?.system).toContain("reflexiveSuspected");
    expect(calls[0]?.system).toContain("requestNormalizedForm");
    expect(calls[0]?.system).not.toContain("山田");
    expect(calls.every((call) => call.system === calls[0]?.system)).toBe(true);

    const prompts = calls.map((call) => readPrompt(call.user));
    const first = prompts[0];
    const second = prompts[1];
    const third = prompts[2];
    if (!first || !second || !third) throw new Error("missing window prompt");
    expect(first.requestNormalizedForm).toBe(true);
    expect(first.knownEntities).toEqual([{ name: "研究所", label: "Organization" }]);
    expect(first.entityTable).toEqual([]);
    expect(first.segments.map((segment) => ({
      segmentId: segment.segmentId,
      role: segment.role,
      speakerId: segment.speakerId,
      speakerName: segment.speakerName,
    }))).toEqual([
      { segmentId: "c0", role: "context", speakerId: "s-tanaka", speakerName: "田中" },
      { segmentId: "a0", role: "primary", speakerId: "s-tanaka", speakerName: "田中" },
    ]);
    expect(second.entityTable).toEqual([{ name: "山田", label: "Person" }]);
    expect(second.segments[0]).toMatchObject({
      segmentId: "a1",
      role: "primary",
      speakerId: "s-yamada",
      speakerName: "山田",
    });
    expect(third.entityTable).toEqual([
      { name: "山田", label: "Person" },
      { name: "研究室", label: "Organization" },
    ]);
    expect(third.knownEntities).toEqual(first.knownEntities);

    const surfaces = result.extraction.rawMentions.map((mention) => mention.surface);
    expect(surfaces).toEqual(["山田さん", "自分", "あなた", "研究室", "山田", "メモ"]);
    assertQuotes(result.extraction, input.segments);

    const bySurface = new Map(result.extraction.rawMentions.map((mention) => [mention.surface, mention]));
    expect(bySurface.get("研究室")?.plural).toBe(true);
    expect(bySurface.get("自分")?.plural).toBeUndefined();
    const honorific = bySurface.get("山田さん");
    const plain = bySurface.get("山田");
    const self = bySurface.get("自分");
    const you = bySurface.get("あなた");
    expect(honorific?.mentionId).toBe("m:w0:0");
    expect(honorific && plain && self && you).toBeTruthy();
    if (!honorific || !plain || !self || !you) return;

    expect(result.mentionResolutions[honorific.mentionId]?.entityId).toBe(speakerEntityId("s-yamada"));
    expect(result.mentionResolutions[plain.mentionId]?.entityId).toBe(speakerEntityId("s-yamada"));
    expect(result.mentionResolutions[self.mentionId]).toMatchObject({
      entityId: speakerEntityId("s-yamada"),
      status: "resolved",
      method: "speaker_link",
    });
    expect(result.mentionResolutions[you.mentionId]).toMatchObject({
      entityId: speakerEntityId("s-tanaka"),
      status: "resolved",
    });

    const names = result.graph.nodes.map((node) => node.name);
    expect(names).toHaveLength(3);
    expect(names).toEqual(expect.arrayContaining(["山田", "田中", "研究室"]));
    expect(names).not.toContain("自分");
    expect(names).not.toContain("あなた");
    expect(names).not.toContain("佐藤");
    expect(names).not.toContain("山田さん");
    expect(result.graph.relationships).toEqual([
      expect.objectContaining({
        type: "WORKS_AT",
        sourceId: speakerEntityId("s-yamada"),
        targetId: nameEntityId("Organization", toNameKey("研究室")),
      }),
    ]);
    expect(result.unresolvedRelations).toEqual([
      expect.objectContaining({
        type: "ABOUT",
        endpoints: [null, speakerEntityId("s-yamada")],
      }),
    ]);
    expect(result.meta.warnings.filter((warning) => warning.code === "quote_not_found")).toEqual([
      expect.objectContaining({ segmentId: "a0" }),
    ]);
    expect(
      result.meta.warnings.filter((warning) => warning.code === "context_excluded").map((warning) => warning.segmentId),
    ).toEqual(["c0", "c0"]);
    expect(result.meta.warnings.some((warning) => warning.code === "relation_dropped")).toBe(true);
  });

  it("recomputes overrides without calling the model", async () => {
    const calls: string[] = [];
    const callModel: TranscriptWindowModelCaller = async (request) => {
      calls.push(request.user);
      return scripted(request);
    };
    const input = interviewInput();
    const extracted = await runExtractKGFromTranscript(input, { callModel, ...limits() });
    const before = JSON.stringify(extracted.extraction);
    const memo = extracted.extraction.rawMentions.find((mention) => mention.surface === "メモ");
    const lab = extracted.extraction.rawMentions.find((mention) => mention.surface === "研究室");
    expect(memo && lab).toBeTruthy();
    if (!memo || !lab) return;
    const callsAfterExtract = calls.length;

    const resolved = runResolveTranscriptMentions({
      extraction: extracted.extraction,
      speakers: input.speakers,
      segments: input.segments,
      knownEntities: input.knownEntities,
      options: input.options,
      overrides: {
        speakerRenames: { "s-yamada": { displayName: "山田太郎" } },
        mentionToEntity: {
          [memo.mentionId]: nameEntityId("Organization", toNameKey("研究室")),
          [lab.mentionId]: null,
        },
      },
    });

    expect(calls).toHaveLength(callsAfterExtract);
    expect(createOpenAIWindowCaller).not.toHaveBeenCalled();
    expect(JSON.stringify(extracted.extraction)).toBe(before);
    expect(resolved.graph.nodes.map((node) => node.name)).toContain("山田太郎");
    expect(resolved.graph.nodes.map((node) => node.name)).not.toContain("自分");
    expect(resolved.graph.nodes.map((node) => node.name)).not.toContain("あなた");
    expect(resolved.graph.relationships).toEqual([
      expect.objectContaining({
        type: "ABOUT",
        sourceId: nameEntityId("Organization", toNameKey("研究室")),
        targetId: speakerEntityId("s-yamada"),
      }),
    ]);
    expect(resolved.unresolvedRelations).toEqual([
      expect.objectContaining({
        type: "WORKS_AT",
        endpoints: [speakerEntityId("s-yamada"), null],
      }),
    ]);
    expect(resolved.meta).toEqual({ schemaVersion: 2 });
  });

  it("does not keep a mention from an overlapped context segment", async () => {
    const callModel: TranscriptWindowModelCaller = async (request) => {
      const prompt = readPrompt(request.user);
      const rawMentions = prompt.segments.flatMap((segment) => {
        if (segment.text.includes("山田")) {
          return [{
            ...nullable,
            segmentId: segment.segmentId,
            surface: "山田",
            kind: "name" as const,
            normalizedForm: "山田",
            label: "Person",
            extractorConfidence: 0.9,
          }];
        }
        if (segment.text.includes("佐藤")) {
          return [{
            ...nullable,
            segmentId: segment.segmentId,
            surface: "佐藤",
            kind: "name" as const,
            normalizedForm: "佐藤",
            label: "Person",
            extractorConfidence: 0.9,
          }];
        }
        return [];
      });
      return { rawMentions, rawRelations: [], evidences: [] };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [
        { segmentId: "p0", speakerId: "s", startMs: 0, endMs: 10, text: "山田です" },
        { segmentId: "p1", speakerId: "s", startMs: 10, endMs: 20, text: "佐藤です" },
      ],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 1,
      windowContextTokens: 20,
      windowConcurrency: 1,
    });
    expect(result.extraction.rawMentions.map((mention) => mention.surface)).toEqual(["山田", "佐藤"]);
    expect(result.extraction.rawMentions.map((mention) => mention.segmentId)).toEqual(["p0", "p1"]);
  });

  it("places a repeated surface on the later occurrence", async () => {
    const text = "山田は山田です";
    const callModel: TranscriptWindowModelCaller = async () => ({
      rawMentions: [
        { ...nullable, segmentId: "seg", surface: "山田", kind: "name", label: "Person" },
        { ...nullable, segmentId: "seg", surface: "山田", kind: "name", label: "Person" },
      ],
      rawRelations: [],
      evidences: [],
    });
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 10, text }],
    });
    const result = await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 50,
      windowContextTokens: 0,
    });
    expect(result.extraction.rawMentions.map((mention) => [mention.startOffset, mention.endOffset])).toEqual([
      [0, 2],
      [3, 5],
    ]);
  });

  it("passes only the supplied affix list into the prompt", async () => {
    const calls: TranscriptWindowPrompt[] = [];
    const callModel: TranscriptWindowModelCaller = async (request) => {
      calls.push(readPrompt(request.user));
      return { rawMentions: [], rawRelations: [], evidences: [] };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s1" }],
      segments: [{ segmentId: "seg", speakerId: "s1", startMs: 0, endMs: 1, text: "hello" }],
      options: { honorificStrip: "config", resolveSpeakerSelfReference: true, emitUnresolved: true },
    });
    await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      affixConfig: [{ language: "xx", prefixes: ["前"], suffixes: ["殿"], firstPerson: ["余"], secondPerson: ["汝"] }],
    });
    expect(calls[0]?.requestNormalizedForm).toBe(false);
    expect(calls[0]?.affixes).toEqual({
      prefixes: ["前"],
      suffixes: ["殿"],
      firstPerson: ["余"],
      secondPerson: ["汝"],
      pluralSuffixes: [],
      pluralFirstPerson: [],
      pluralSecondPerson: [],
      thirdPerson: [],
      deixis: [],
    });
    expect(calls[0]?.segments[0]?.speakerName).toBeNull();
  });

  it("gives the next batch the names from the previous batch only", async () => {
    const tables: string[][] = [];
    const callModel: TranscriptWindowModelCaller = async (request) => {
      const prompt = readPrompt(request.user);
      tables.push(prompt.entityTable.map((entry) => entry.name));
      const primary = prompt.segments.find((segment) => segment.role === "primary");
      if (!primary) return { rawMentions: [], rawRelations: [], evidences: [] };
      const surface = primary.text.slice(0, 2);
      return {
        rawMentions: [{
          ...nullable,
          segmentId: primary.segmentId,
          surface,
          kind: "name",
          normalizedForm: surface,
          label: "Person",
        }],
        rawRelations: [],
        evidences: [],
      };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [
        { segmentId: "n0", speakerId: "s", startMs: 0, endMs: 1, text: "山田です" },
        { segmentId: "n1", speakerId: "s", startMs: 1, endMs: 2, text: "佐藤です" },
        { segmentId: "n2", speakerId: "s", startMs: 2, endMs: 3, text: "田中です" },
      ],
    });
    await runExtractKGFromTranscript(input, {
      callModel,
      model: "gpt-5.4-mini",
      windowMaxTokens: 1,
      windowContextTokens: 0,
      windowConcurrency: 2,
    });
    expect(tables).toEqual([[], [], ["山田", "佐藤"]]);
  });

  it("rejects too many windows and too much parallelism before calling the model", async () => {
    let calls = 0;
    const callModel: TranscriptWindowModelCaller = async () => {
      calls += 1;
      return { rawMentions: [], rawRelations: [], evidences: [] };
    };
    const input = ExtractKGFromTranscriptInputSchema.parse({
      speakers: [{ speakerId: "s", displayName: "司会" }],
      segments: [
        { segmentId: "e0", speakerId: "s", startMs: 0, endMs: 1, text: "あ" },
        { segmentId: "e1", speakerId: "s", startMs: 1, endMs: 2, text: "い" },
      ],
    });
    await expect(
      runExtractKGFromTranscript(input, {
        callModel,
        model: "gpt-5.4-mini",
        windowMaxTokens: 1,
        windowContextTokens: 0,
        maxWindows: 1,
      }),
    ).rejects.toThrow(TranscriptWindowLimitError);
    await expect(
      runExtractKGFromTranscript(input, {
        callModel,
        model: "gpt-5.4-mini",
        windowConcurrency: 5,
      }),
    ).rejects.toThrow(TranscriptConcurrencyLimitError);
    await expect(
      runExtractKGFromTranscript(input, {
        callModel,
        model: "gpt-5.4-mini",
        maxWindows: 100,
      }),
    ).rejects.toThrow(/1 から 32/);
    expect(calls).toBe(0);
  });

  it("constructs the phase1 mini caller only when no caller is injected", async () => {
    const previous = process.env.KG_PHASE1_MODEL;
    delete process.env.KG_PHASE1_MODEL;
    vi.mocked(createOpenAIWindowCaller).mockImplementation(() => async () => ({
      rawMentions: [],
      rawRelations: [],
      evidences: [],
    }));
    try {
      const input = ExtractKGFromTranscriptInputSchema.parse({
        speakers: [{ speakerId: "s", displayName: "司会" }],
        segments: [{ segmentId: "seg", speakerId: "s", startMs: 0, endMs: 1, text: "hello" }],
      });
      const result = await runExtractKGFromTranscript(input);
      expect(createOpenAIWindowCaller).toHaveBeenCalledTimes(1);
      expect(createOpenAIWindowCaller).toHaveBeenCalledWith("gpt-5.4-mini");
      expect(result.meta.model).toBe("gpt-5.4-mini");
      expect(result.extraction.rawMentions).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.KG_PHASE1_MODEL;
      else process.env.KG_PHASE1_MODEL = previous;
    }
  });
});

function assertQuotes(
  extraction: { rawMentions: { segmentId: string; surface: string; startOffset: number; endOffset: number; speakerId: string }[]; evidences: { segmentId: string; quote: string; startOffset: number; endOffset: number; startMs: number; endMs: number; speakerId: string }[] },
  segments: readonly TranscriptSegment[],
): void {
  const byId = new Map(segments.map((segment) => [segment.segmentId, segment]));
  for (const mention of extraction.rawMentions) {
    const segment = byId.get(mention.segmentId);
    expect(segment?.isContext).toBe(false);
    expect(segment?.text.slice(mention.startOffset, mention.endOffset)).toBe(mention.surface);
    expect(mention.speakerId).toBe(segment?.speakerId);
  }
  for (const evidence of extraction.evidences) {
    const segment = byId.get(evidence.segmentId);
    expect(segment?.text.slice(evidence.startOffset, evidence.endOffset)).toBe(evidence.quote);
    expect(evidence.startMs).toBe(segment?.startMs);
    expect(evidence.endMs).toBe(segment?.endMs);
    expect(evidence.speakerId).toBe(segment?.speakerId);
  }
}
