import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import {
  conflictFrom,
  evaluateSpeakerNameConflictsSync,
  speakersNeedingLlm,
  type SpeakerNameGuardInput,
} from "./speaker-name-guard";
import type { SpeakerNameConflict, SpeakerNameConflictVerdict, TranscriptSegment } from "./schema";
import { defaultReadingModel, defaultReadingReasoningEffort } from "./transcript-model";

const CONTEXT_RADIUS = 1;
const DISAMBIGUATION_MAX_COMPLETION_TOKENS = 2000;

export const SpeakerNamePairVerdictSchema = z.object({
  leftCluster: z.number().int().nonnegative(),
  rightCluster: z.number().int().nonnegative(),
  verdict: z.enum(["same_person", "different_person", "unknown"]),
  segmentIds: z.array(z.string()),
});

export const SpeakerNameDisambiguationSchema = z.object({
  pairs: z.array(SpeakerNamePairVerdictSchema),
});

export type SpeakerNameDisambiguation = z.infer<typeof SpeakerNameDisambiguationSchema>;

export type SpeakerNameGuardLlmRequest = {
  speakerId: string;
  clusters: string[][];
  segments: readonly {
    segmentId: string;
    speakerId: string;
    text: string;
  }[];
};

export type SpeakerNameGuardCaller = (
  request: SpeakerNameGuardLlmRequest,
) => Promise<SpeakerNameDisambiguation>;

const SYSTEM = `You decide whether name clusters for one transcript speaker belong to the same person.
Return one pair for every unordered cluster pair, using the given cluster indexes.
verdict is same_person, different_person, or unknown.
segmentIds are supporting excerpt ids. Use an empty list when none apply.
Do not add explanations.`;

function isReasoningModel(model: string): boolean {
  return /^(gpt-5|o\d)/i.test(model);
}

function abortError(): Error {
  const error = new Error("Transcript extraction was cancelled");
  error.name = "AbortError";
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 抽出時だけ呼ぶ。3a で決まらない話者について、候補名を含む発話と前後だけをモデルへ渡す。
 * すべての組が same_person のときだけ統合する。失敗と unknown は保留する。
 */
export async function evaluateSpeakerNameConflictsAsync(
  input: SpeakerNameGuardInput,
  options?: {
    callModel?: SpeakerNameGuardCaller;
    signal?: AbortSignal;
    model?: string;
  },
): Promise<SpeakerNameConflict[]> {
  if (options?.signal?.aborted) throw abortError();
  const pending = speakersNeedingLlm(input);
  if (pending.length === 0) return evaluateSpeakerNameConflictsSync(input);

  const decided = new Map<string, SpeakerNameConflict>();
  const callModel = options?.callModel ?? defaultCaller(options?.model ?? defaultReadingModel(), options?.signal);

  for (const state of pending) {
    if (options?.signal?.aborted) throw abortError();
    const excerpt = excerptForSpeaker(state.speaker.speakerId, state.clusters, input.segments);
    if (excerpt.segments.length === 0) {
      decided.set(
        state.speaker.speakerId,
        conflictFrom(state, {
          status: "held",
          guarded: true,
          stage: "hold",
          verdict: "unknown",
          signals: ["insufficient_context"],
          segmentIds: [],
        }),
      );
      continue;
    }
    try {
      const parsed = SpeakerNameDisambiguationSchema.parse(
        await callModel({
          speakerId: state.speaker.speakerId,
          clusters: state.clusters,
          segments: excerpt.segments,
        }),
      );
      decided.set(state.speaker.speakerId, decideFromLlm(state, parsed));
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (options?.signal?.aborted) throw abortError();
      decided.set(
        state.speaker.speakerId,
        conflictFrom(state, {
          status: "held",
          guarded: true,
          stage: "hold",
          verdict: "unknown",
          signals: ["llm_error"],
          segmentIds: excerpt.segmentIds,
        }),
      );
    }
  }

  const baseline = evaluateSpeakerNameConflictsSync(input);
  const merged = baseline.map((conflict) => decided.get(conflict.speakerId) ?? conflict);
  for (const [speakerId, conflict] of decided) {
    if (!merged.some((item) => item.speakerId === speakerId)) merged.push(conflict);
  }
  return merged.sort((a, b) => (a.speakerId < b.speakerId ? -1 : a.speakerId > b.speakerId ? 1 : 0));
}

function decideFromLlm(
  state: {
    speaker: { speakerId: string };
    candidateNames: string[];
    clusters: string[][];
  },
  parsed: SpeakerNameDisambiguation,
): SpeakerNameConflict {
  const expected = pairIndexes(state.clusters.length);
  const byPair = new Map<string, { verdict: SpeakerNameConflictVerdict; segmentIds: string[] }>();
  for (const pair of parsed.pairs) {
    const left = Math.min(pair.leftCluster, pair.rightCluster);
    const right = Math.max(pair.leftCluster, pair.rightCluster);
    byPair.set(`${left}:${right}`, { verdict: pair.verdict, segmentIds: pair.segmentIds });
  }
  const verdicts: SpeakerNameConflictVerdict[] = [];
  const segmentIds: string[] = [];
  for (const [left, right] of expected) {
    const found = byPair.get(`${left}:${right}`);
    verdicts.push(found?.verdict ?? "unknown");
    for (const segmentId of found?.segmentIds ?? []) {
      if (!segmentIds.includes(segmentId)) segmentIds.push(segmentId);
    }
  }
  if (verdicts.length > 0 && verdicts.every((verdict) => verdict === "same_person")) {
    return conflictFrom(state, {
      status: "merged_by_context",
      guarded: false,
      stage: "llm",
      verdict: "same_person",
      signals: ["llm_same_person"],
      segmentIds,
    });
  }
  const verdict: SpeakerNameConflictVerdict = verdicts.includes("different_person")
    ? "different_person"
    : "unknown";
  return conflictFrom(state, {
    status: "held",
    guarded: true,
    stage: "hold",
    verdict,
    signals: [verdict === "different_person" ? "llm_different_person" : "llm_unknown"],
    segmentIds,
  });
}

function pairIndexes(count: number): [number, number][] {
  const pairs: [number, number][] = [];
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) pairs.push([left, right]);
  }
  return pairs;
}

export function excerptForSpeaker(
  speakerId: string,
  clusters: readonly (readonly string[])[],
  segments: readonly TranscriptSegment[],
): {
  segments: { segmentId: string; speakerId: string; text: string }[];
  segmentIds: string[];
} {
  const names = clusters.flat();
  const hit = new Set<number>();
  segments.forEach((segment, index) => {
    if (names.some((name) => segment.text.normalize("NFKC").includes(name.normalize("NFKC")))) {
      hit.add(index);
    }
  });
  const selected = new Set<number>();
  for (const index of hit) {
    for (let cursor = index - CONTEXT_RADIUS; cursor <= index + CONTEXT_RADIUS; cursor += 1) {
      if (cursor >= 0 && cursor < segments.length) selected.add(cursor);
    }
  }
  const excerpt = [...selected]
    .sort((a, b) => a - b)
    .map((index) => segments[index])
    .filter((segment): segment is TranscriptSegment => segment !== undefined)
    .map((segment) => ({
      segmentId: segment.segmentId,
      speakerId: segment.speakerId,
      text: segment.text,
    }));
  return {
    segments: excerpt,
    segmentIds: excerpt.filter((segment) => segment.speakerId === speakerId).map((segment) => segment.segmentId),
  };
}

function defaultCaller(model: string, signal: AbortSignal | undefined): SpeakerNameGuardCaller {
  const effort = defaultReadingReasoningEffort().trim();
  const chat = isReasoningModel(model)
    ? new ChatOpenAI({
        model,
        temperature: 1,
        maxCompletionTokens: DISAMBIGUATION_MAX_COMPLETION_TOKENS,
        modelKwargs: effort ? { reasoning_effort: effort } : undefined,
      })
    : new ChatOpenAI({ model, temperature: 0, maxTokens: DISAMBIGUATION_MAX_COMPLETION_TOKENS });
  const structured = chat.withStructuredOutput(SpeakerNameDisambiguationSchema, {
    name: "speaker_name_disambiguation",
    strict: true,
  });
  return async (request) => {
    const result: unknown = await structured.invoke(
      [new SystemMessage(SYSTEM), new HumanMessage(JSON.stringify(request))],
      { signal },
    );
    if (isRecord(result) && "pairs" in result) return SpeakerNameDisambiguationSchema.parse(result);
    if (isRecord(result) && "parsed" in result) return SpeakerNameDisambiguationSchema.parse(result.parsed);
    throw new Error("Speaker name model returned an unexpected payload");
  };
}
