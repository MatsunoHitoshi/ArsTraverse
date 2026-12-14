import { z } from "zod";
import {
  extractTranscriptMentions,
  TranscriptExtractionWarningSchema,
  type ExtractTranscriptMentionsOptions,
} from "./extract-mentions";
import type { TranscriptWindowModelCaller } from "./llm-window-schema";
import { createOpenAIWindowCaller } from "./openai-window-caller";
import { overlayPlainTextGraph, PlainTextOverlaySchema, unavailablePlainTextOverlay } from "./overlay-plaintext";
import { transcriptWithSegmentMarkers } from "./utterance-evidence";
import { resolveMentions } from "./resolve-mentions";
import {
  CorefGraphNodeSchema,
  CorefGraphRelationshipSchema,
  MentionResolutionSchema,
  ResolvedEntitySchema,
  TRANSCRIPT_COREF_SCHEMA_VERSION,
  TranscriptExtractionSchema,
  UnresolvedRelationSchema,
  type ExtractKGFromTranscriptInput,
  type Mention,
  type MentionResolutionResult,
  type PlainTextGraph,
} from "./schema";
import { defaultTranscriptCorefModel } from "./transcript-model";

export type RunExtractKGFromTranscriptOptions = ExtractTranscriptMentionsOptions & {
  callModel?: TranscriptWindowModelCaller;
  /** `overlayPlainText` が true のときだけ呼ぶ。既存のプレーンテキスト抽出をそのまま渡す。 */
  extractPlainText?: (
    text: string,
    options?: { utteranceEvidence?: boolean },
  ) => Promise<PlainTextGraph | null>;
  /** 人物ノードの読みをまとめて推定する。再計算では呼ばない。 */
  estimateReadings?: (names: readonly string[]) => Promise<Readonly<Record<string, string | null>>>;
};

export const ExtractKGFromTranscriptResultSchema = z.object({
  extraction: TranscriptExtractionSchema,
  entities: z.array(ResolvedEntitySchema),
  mentionResolutions: z.record(z.string(), MentionResolutionSchema),
  graph: z.object({
    nodes: z.array(CorefGraphNodeSchema),
    relationships: z.array(CorefGraphRelationshipSchema),
  }),
  unresolvedRelations: z.array(UnresolvedRelationSchema),
  plainTextOverlay: PlainTextOverlaySchema.optional(),
  meta: z.object({
    schemaVersion: z.literal(TRANSCRIPT_COREF_SCHEMA_VERSION),
    model: z.string(),
    windowCount: z.number().int().nonnegative(),
    warnings: z.array(TranscriptExtractionWarningSchema),
  }),
});

export type ExtractKGFromTranscriptResult = z.infer<typeof ExtractKGFromTranscriptResultSchema>;

/**
 * 抽出してから resolveMentions する。ノード名の翻訳はしない。DB には書かない。
 * callModel が無いときだけ Phase 1 と同じ mini 級のモデルを構築する。
 */
export async function runExtractKGFromTranscript(
  input: ExtractKGFromTranscriptInput,
  options?: RunExtractKGFromTranscriptOptions,
): Promise<ExtractKGFromTranscriptResult> {
  const model = options?.model ?? defaultTranscriptCorefModel();
  const callModel = options?.callModel ?? createOpenAIWindowCaller(model);
  const extracted = await extractTranscriptMentions(input, callModel, {
    model,
    maxWindows: options?.maxWindows,
    windowConcurrency: options?.windowConcurrency,
    maxWindowConcurrency: options?.maxWindowConcurrency,
    windowMaxTokens: options?.windowMaxTokens,
    windowContextTokens: options?.windowContextTokens,
    affixConfig: options?.affixConfig,
    mentionViolationRetryThreshold: options?.mentionViolationRetryThreshold,
    mentionViolationRetryMinCount: options?.mentionViolationRetryMinCount,
    signal: options?.signal,
  });
  const resolved: MentionResolutionResult = resolveMentions({
    extraction: extracted.extraction,
    speakers: input.speakers,
    segments: input.segments,
    knownEntities: input.knownEntities,
    options: {
      resolveSpeakerSelfReference: input.options?.resolveSpeakerSelfReference,
      emitUnresolved: input.options?.emitUnresolved,
      honorificStrip: input.options?.honorificStrip,
      affixConfig: options?.affixConfig,
    },
  });
  const plainTextOverlay = input.options?.overlayPlainText
    ? await overlayFromPlainText(input, extracted.extraction.rawMentions, resolved, options)
    : undefined;
  return ExtractKGFromTranscriptResultSchema.parse({
    extraction: extracted.extraction,
    entities: resolved.entities,
    mentionResolutions: resolved.mentionResolutions,
    graph: resolved.graph,
    unresolvedRelations: resolved.unresolvedRelations,
    ...(plainTextOverlay ? { plainTextOverlay } : {}),
    meta: {
      schemaVersion: TRANSCRIPT_COREF_SCHEMA_VERSION,
      model: extracted.model,
      windowCount: extracted.windowCount,
      warnings: [...extracted.warnings, ...(resolved.meta.warnings ?? [])],
    },
  });
}

async function overlayFromPlainText(
  input: ExtractKGFromTranscriptInput,
  mentions: readonly Mention[],
  resolved: MentionResolutionResult,
  options: RunExtractKGFromTranscriptOptions | undefined,
): Promise<z.infer<typeof PlainTextOverlaySchema>> {
  if (options?.signal?.aborted) {
    const error = new Error("Transcript extraction was cancelled");
    error.name = "AbortError";
    throw error;
  }
  if (!options?.extractPlainText) {
    throw new Error("overlayPlainText requires extractPlainText");
  }
  const text = transcriptWithSegmentMarkers(input.segments);
  const plain = await options.extractPlainText(text, { utteranceEvidence: true });
  if (!plain) return unavailablePlainTextOverlay("Plain text extraction returned no graph");
  const estimatedReadings = await estimatedReadingMap(plain, options);
  return overlayPlainTextGraph({
    plainTextGraph: plain,
    entities: resolved.entities,
    mentions,
    mentionResolutions: resolved.mentionResolutions,
    segments: input.segments,
    speakers: input.speakers,
    knownEntities: input.knownEntities,
    estimatedReadings,
    stripSegmentMarkers: true,
    affixConfig: options.affixConfig,
  });
}

async function estimatedReadingMap(
  plain: PlainTextGraph,
  options: RunExtractKGFromTranscriptOptions,
): Promise<Record<string, string | null>> {
  if (!options.estimateReadings) return {};
  const names = [
    ...new Set(
      plain.nodes
        .filter((node) => typeof node.properties?.reading !== "string")
        .map((node) => node.name),
    ),
  ];
  if (names.length === 0) return {};
  try {
    return { ...(await options.estimateReadings(names)) };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (options.signal?.aborted) {
      const aborted = new Error("Transcript extraction was cancelled");
      aborted.name = "AbortError";
      throw aborted;
    }
    return {};
  }
}
