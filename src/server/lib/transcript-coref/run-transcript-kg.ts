import { z } from "zod";
import { compileAffixConfig, compilePersonLabels, isPersonLabel } from "./affix-config";
import {
  extractTranscriptMentions,
  TranscriptExtractionWarningSchema,
  type ExtractTranscriptMentionsOptions,
} from "./extract-mentions";
import type { ReadingEstimationResult } from "./estimate-readings";
import type { TranscriptWindowModelCaller } from "./llm-window-schema";
import { isListedReferringExpression, normalizeName } from "./normalize-name";
import { createOpenAIWindowCaller } from "./openai-window-caller";
import { overlayPlainTextGraph, PlainTextOverlaySchema, unavailablePlainTextOverlay } from "./overlay-plaintext";
import { transcriptWithSegmentMarkers } from "./utterance-evidence";
import { resolveMentions } from "./resolve-mentions";
import {
  evaluateSpeakerNameConflictsAsync,
  type SpeakerNameGuardCaller,
} from "./speaker-name-guard-llm";
import { previewSpeakerNameClusters } from "./speaker-name-guard";
import {
  CorefGraphNodeSchema,
  CorefGraphRelationshipSchema,
  MentionResolutionSchema,
  ResolvedEntitySchema,
  SpeakerNameConflictSchema,
  TRANSCRIPT_COREF_SCHEMA_VERSION,
  TranscriptExtractionSchema,
  UnresolvedRelationSchema,
  type ExtractKGFromTranscriptInput,
  type Mention,
  type MentionResolutionResult,
  type PlainTextGraph,
  type SpeakerNameConflict,
} from "./schema";
import { defaultTranscriptCorefModel } from "./transcript-model";

export type RunExtractKGFromTranscriptOptions = ExtractTranscriptMentionsOptions & {
  callModel?: TranscriptWindowModelCaller;
  /** `overlayPlainText` が true のときだけ呼ぶ。既存のプレーンテキスト抽出をそのまま渡す。 */
  extractPlainText?: (
    text: string,
    options?: { utteranceEvidence?: boolean; skipTranslation?: boolean },
  ) => Promise<PlainTextGraph | null>;
  /** 人物ノードの読みをまとめて推定する。再計算では呼ばない。 */
  estimateReadings?: (names: readonly string[]) => Promise<ReadingEstimationResult>;
  /** 話者名クラスタの同一人物判定。テストでは差し替える。 */
  callSpeakerNameGuard?: SpeakerNameGuardCaller;
};

const TranscriptTimingsSchema = z.object({
  corefMs: z.number().int().nonnegative(),
  plainTextMs: z.number().int().nonnegative(),
  readingEstimationMs: z.number().int().nonnegative(),
  overlayMs: z.number().int().nonnegative(),
  totalMs: z.number().int().nonnegative(),
});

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
  speakerNameConflicts: z.array(SpeakerNameConflictSchema).optional(),
  meta: z.object({
    schemaVersion: z.literal(TRANSCRIPT_COREF_SCHEMA_VERSION),
    model: z.string(),
    windowCount: z.number().int().nonnegative(),
    warnings: z.array(TranscriptExtractionWarningSchema),
    /** overlay のときだけ付く。各段の所要ミリ秒。plainTextMs は coref と重なる実時間。 */
    timings: TranscriptTimingsSchema.optional(),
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
  const started = Date.now();
  const model = options?.model ?? defaultTranscriptCorefModel();
  const callModel = options?.callModel ?? createOpenAIWindowCaller(model);
  const plainTextJob = input.options?.overlayPlainText ? startPlainText(input, options) : undefined;
  const corefStarted = Date.now();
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
  const corefMs = Date.now() - corefStarted;
  const preview = previewSpeakerNameClusters({
    speakers: input.speakers.map((speaker) => ({
      speakerId: speaker.speakerId,
      displayName: speaker.displayName,
      aliases: speaker.aliases ?? [],
      reading: speaker.reading,
      nameConfirmed: speaker.nameConfirmed,
    })),
    originalSpeakers: input.speakers,
    segments: input.segments,
    mentions: extracted.extraction.rawMentions,
    affixConfig: options?.affixConfig,
    honorificStrip: input.options?.honorificStrip,
  });
  const awaitPlainBeforeGuard =
    Boolean(plainTextJob) && preview.some((item) => item.clusters.length >= 2 && !item.confirmed);
  const loadedPlain = awaitPlainBeforeGuard && plainTextJob ? await plainTextJob : undefined;
  const speakerNameConflicts = await evaluateSpeakerNameConflictsAsync(
    {
      speakers: input.speakers.map((speaker) => ({
        speakerId: speaker.speakerId,
        displayName: speaker.displayName,
        aliases: speaker.aliases ?? [],
        reading: speaker.reading,
        nameConfirmed: speaker.nameConfirmed,
      })),
      originalSpeakers: input.speakers,
      segments: input.segments,
      mentions: extracted.extraction.rawMentions,
      plainTextGraph: loadedPlain?.graph ?? undefined,
      estimatedReadings: loadedPlain?.estimated.readings,
      affixConfig: options?.affixConfig,
      honorificStrip: input.options?.honorificStrip,
    },
    { callModel: options?.callSpeakerNameGuard, signal: options?.signal },
  );
  const resolved: MentionResolutionResult = resolveMentions({
    extraction: extracted.extraction,
    speakers: input.speakers,
    segments: input.segments,
    knownEntities: input.knownEntities,
    speakerNameConflicts,
    plainTextGraph: loadedPlain?.graph ?? undefined,
    options: {
      resolveSpeakerSelfReference: input.options?.resolveSpeakerSelfReference,
      emitUnresolved: input.options?.emitUnresolved,
      honorificStrip: input.options?.honorificStrip,
      affixConfig: options?.affixConfig,
    },
  });
  const overlayOutcome = plainTextJob
    ? await finishOverlay(
        input,
        extracted.extraction.rawMentions,
        resolved,
        options,
        loadedPlain ? Promise.resolve(loadedPlain) : plainTextJob,
        speakerNameConflicts,
      )
    : undefined;
  const totalMs = Date.now() - started;
  if (overlayOutcome) {
    console.log(
      `[transcript-coref] extractKGFromTranscript: corefMs=${corefMs} plainTextMs=${overlayOutcome.plainTextMs} readingEstimationMs=${overlayOutcome.readingEstimationMs} overlayMs=${overlayOutcome.overlayMs} totalMs=${totalMs}`,
    );
  }
  return ExtractKGFromTranscriptResultSchema.parse({
    extraction: extracted.extraction,
    entities: resolved.entities,
    mentionResolutions: resolved.mentionResolutions,
    graph: resolved.graph,
    unresolvedRelations: resolved.unresolvedRelations,
    ...(overlayOutcome ? { plainTextOverlay: overlayOutcome.overlay } : {}),
    ...(speakerNameConflicts.length > 0 ? { speakerNameConflicts } : {}),
    meta: {
      schemaVersion: TRANSCRIPT_COREF_SCHEMA_VERSION,
      model: extracted.model,
      windowCount: extracted.windowCount,
      warnings: [...extracted.warnings, ...(resolved.meta.warnings ?? [])],
      ...(overlayOutcome
        ? {
            timings: {
              corefMs,
              plainTextMs: overlayOutcome.plainTextMs,
              readingEstimationMs: overlayOutcome.readingEstimationMs,
              overlayMs: overlayOutcome.overlayMs,
              totalMs,
            },
          }
        : {}),
    },
  });
}

function startPlainText(
  input: ExtractKGFromTranscriptInput,
  options: RunExtractKGFromTranscriptOptions | undefined,
): Promise<{
  graph: PlainTextGraph | null;
  elapsedMs: number;
  estimated: ReadingEstimationResult;
  readingEstimationMs: number;
}> {
  const started = Date.now();
  return loadPlainText(input, options).then(async (graph) => {
    const elapsedMs = Date.now() - started;
    if (!graph) {
      return { graph, elapsedMs, estimated: { readings: {}, failedNames: [] }, readingEstimationMs: 0 };
    }
    const readingStarted = Date.now();
    const estimated = await estimatedReadingMap(graph, options);
    return { graph, elapsedMs, estimated, readingEstimationMs: Date.now() - readingStarted };
  });
}

async function loadPlainText(
  input: ExtractKGFromTranscriptInput,
  options: RunExtractKGFromTranscriptOptions | undefined,
): Promise<PlainTextGraph | null> {
  if (options?.signal?.aborted) {
    const error = new Error("Transcript extraction was cancelled");
    error.name = "AbortError";
    throw error;
  }
  if (!options?.extractPlainText) {
    throw new Error("overlayPlainText requires extractPlainText");
  }
  return options.extractPlainText(transcriptWithSegmentMarkers(input.segments), {
    utteranceEvidence: true,
    skipTranslation: input.options?.skipTranslation === true,
  });
}

async function finishOverlay(
  input: ExtractKGFromTranscriptInput,
  mentions: readonly Mention[],
  resolved: MentionResolutionResult,
  options: RunExtractKGFromTranscriptOptions | undefined,
  plainTextJob: Promise<{
    graph: PlainTextGraph | null;
    elapsedMs: number;
    estimated: ReadingEstimationResult;
    readingEstimationMs: number;
  }>,
  speakerNameConflicts: readonly SpeakerNameConflict[],
): Promise<{
  overlay: z.infer<typeof PlainTextOverlaySchema>;
  plainTextMs: number;
  readingEstimationMs: number;
  overlayMs: number;
}> {
  const loaded = await plainTextJob;
  if (!loaded.graph) {
    return {
      overlay: unavailablePlainTextOverlay("Plain text extraction returned no graph"),
      plainTextMs: loaded.elapsedMs,
      readingEstimationMs: loaded.readingEstimationMs,
      overlayMs: 0,
    };
  }
  const estimated = loaded.estimated;
  const readingEstimationMs = loaded.readingEstimationMs;
  const overlayStarted = Date.now();
  const overlay = overlayPlainTextGraph({
    plainTextGraph: loaded.graph,
    entities: resolved.entities,
    mentions,
    mentionResolutions: resolved.mentionResolutions,
    segments: input.segments,
    speakers: input.speakers,
    knownEntities: input.knownEntities,
    estimatedReadings: estimated.readings,
    stripSegmentMarkers: true,
    affixConfig: options?.affixConfig,
    speakerNameConflicts,
  });
  if (estimated.failedNames.length > 0) {
    overlay.warnings.push({
      code: "reading_estimation_failed",
      windowId: "",
      detail: `${estimated.failedNames.length} person names failed reading estimation`,
      count: estimated.failedNames.length,
      relationIds: [],
    });
  }
  return {
    overlay,
    plainTextMs: loaded.elapsedMs,
    readingEstimationMs,
    overlayMs: Date.now() - overlayStarted,
  };
}

async function estimatedReadingMap(
  plain: PlainTextGraph,
  options: RunExtractKGFromTranscriptOptions | undefined,
): Promise<ReadingEstimationResult> {
  const names = personNamesMissingReading(plain, options);
  if (!options?.estimateReadings || names.length === 0) return { readings: {}, failedNames: [] };
  try {
    return await options.estimateReadings(names);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (options.signal?.aborted) {
      const aborted = new Error("Transcript extraction was cancelled");
      aborted.name = "AbortError";
      throw aborted;
    }
    return { readings: {}, failedNames: names };
  }
}

function personNamesMissingReading(
  plain: PlainTextGraph,
  options: RunExtractKGFromTranscriptOptions | undefined,
): string[] {
  const compiled = compileAffixConfig(options?.affixConfig);
  const personLabels = compilePersonLabels();
  const names: string[] = [];
  for (const node of plain.nodes) {
    const stored = node.properties?.reading;
    if (typeof stored === "string" && stored.trim().length > 0) continue;
    const label = node.label ?? node.type;
    if (label) {
      if (!isPersonLabel(label, personLabels)) continue;
    } else if (
      isListedReferringExpression(node.name, compiled) ||
      normalizeName(node.name, compiled).key.length < 2
    ) {
      continue;
    }
    const name = node.name.trim();
    if (name.length > 0 && !names.includes(name)) names.push(name);
  }
  return names;
}
