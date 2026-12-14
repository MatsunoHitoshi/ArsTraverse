import { z } from "zod";
import {
  extractTranscriptMentions,
  TranscriptExtractionWarningSchema,
  type ExtractTranscriptMentionsOptions,
} from "./extract-mentions";
import type { TranscriptWindowModelCaller } from "./llm-window-schema";
import { createOpenAIWindowCaller } from "./openai-window-caller";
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
  type MentionResolutionResult,
} from "./schema";
import { defaultTranscriptCorefModel } from "./transcript-model";

export type RunExtractKGFromTranscriptOptions = ExtractTranscriptMentionsOptions & {
  callModel?: TranscriptWindowModelCaller;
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
  return ExtractKGFromTranscriptResultSchema.parse({
    extraction: extracted.extraction,
    entities: resolved.entities,
    mentionResolutions: resolved.mentionResolutions,
    graph: resolved.graph,
    unresolvedRelations: resolved.unresolvedRelations,
    meta: {
      schemaVersion: TRANSCRIPT_COREF_SCHEMA_VERSION,
      model: extracted.model,
      windowCount: extracted.windowCount,
      warnings: [...extracted.warnings, ...(resolved.meta.warnings ?? [])],
    },
  });
}
