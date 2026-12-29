export {
  DEFAULT_AFFIX_CONFIG,
  DEFAULT_COREF_RELATION_TYPES,
  DEFAULT_PERSON_LABELS,
  compileAffixConfig,
  compileCorefRelationTypes,
  compilePersonLabels,
  isCorefRelationType,
  isPersonLabel,
} from "./affix-config";
export type { CompiledAffixConfig, LanguageAffixConfig } from "./affix-config";

export { buildTranscriptGraph } from "./build-graph";

export {
  classifyPronoun,
  isListedReferringExpression,
  isPluralPronoun,
  isPartialNameMatch,
  normalizeName,
  normalizePronounToken,
  stripEdges,
  stripHonorifics,
  foldKana,
  toNameKey,
  toNameTokens,
} from "./normalize-name";
export type { NormalizedName, PronounClass } from "./normalize-name";

export { findQuoteOffset } from "./quote-offset";
export type { QuoteOffset } from "./quote-offset";

export {
  RESOLUTION_CONFIDENCE,
  SPEAKER_LINK_CONFIDENCE_THRESHOLD,
  knownEntityId,
  nameEntityId,
  resolveMentions,
  speakerEntityId,
} from "./resolve-mentions";

export {
  CorefGraphNodeSchema,
  CorefGraphRelationshipSchema,
  EntityCandidateSchema,
  EvidenceSchema,
  ExtractKGFromTranscriptInputSchema,
  ExtractKGFromTranscriptOptionsSchema,
  HonorificStripModeSchema,
  KnownEntitySchema,
  MentionKindSchema,
  MentionResolutionMethodSchema,
  MentionResolutionResultSchema,
  MentionResolutionSchema,
  MentionResolutionStatusSchema,
  MentionSchema,
  RawRelationSchema,
  ResolveMentionsInputSchema,
  ResolveMentionsOverridesSchema,
  ResolvedEntitySchema,
  SpeakerMergeSchema,
  SpeakerNameConflictBasisSchema,
  SpeakerNameConflictSchema,
  SpeakerNameConflictStageSchema,
  SpeakerNameConflictStatusSchema,
  SpeakerNameConflictVerdictSchema,
  SpeakerRenameSchema,
  SpeakerRoleSchema,
  SpeakerSplitPartSchema,
  SpeakerSplitSchema,
  TRANSCRIPT_COREF_SCHEMA_VERSION,
  TranscriptExtractionSchema,
  TranscriptSegmentSchema,
  TranscriptSpeakerSchema,
  UnresolvedRelationSchema,
} from "./schema";
export type {
  EntityCandidate,
  Evidence,
  ExtractKGFromTranscriptInput,
  ExtractKGFromTranscriptOptions,
  HonorificStripMode,
  KnownEntity,
  Mention,
  MentionKind,
  MentionResolution,
  MentionResolutionMethod,
  MentionResolutionResult,
  MentionResolutionStatus,
  RawRelation,
  ResolveMentionsInput,
  ResolveMentionsOptions,
  ResolveMentionsOverrides,
  ResolvedEntity,
  SpeakerMerge,
  SpeakerNameConflict,
  SpeakerNameConflictBasis,
  SpeakerNameConflictStage,
  SpeakerNameConflictStatus,
  SpeakerNameConflictVerdict,
  SpeakerRename,
  SpeakerRole,
  SpeakerSplit,
  SpeakerSplitPart,
  TranscriptExtraction,
  TranscriptSegment,
  TranscriptSpeaker,
  UnresolvedRelation,
} from "./schema";

export {
  DEFAULT_WINDOW_CONTEXT_TOKENS,
  DEFAULT_WINDOW_MAX_TOKENS,
  estimateTokens,
  splitTranscriptIntoWindows,
} from "./windows";
export type { TranscriptWindow, TranscriptWindowSegment } from "./windows";

export {
  DEFAULT_WINDOW_CONCURRENCY,
  MAX_TRANSCRIPT_WINDOWS,
  MAX_WINDOW_CONCURRENCY,
  TranscriptConcurrencyLimitError,
  TranscriptExtractionWarningSchema,
  TranscriptWindowLimitError,
  extractTranscriptMentions,
  transcriptWindowSystemPrompt,
} from "./extract-mentions";
export type {
  ExtractTranscriptMentionsOptions,
  TranscriptExtractionWarning,
  TranscriptMentionExtraction,
  TranscriptWindowPrompt,
} from "./extract-mentions";

export { LlmWindowExtractionSchema } from "./llm-window-schema";
export type {
  LlmWindowExtraction,
  TranscriptWindowModelCaller,
} from "./llm-window-schema";

export { estimatePersonNameReadings } from "./estimate-readings";
export { createOpenAIWindowCaller } from "./openai-window-caller";
export {
  SPEAKER_UNCONFIRMED_ASSIGNMENT,
  SPEAKER_UNCONFIRMED_PROPERTY,
  overlayPlainTextGraph,
  unavailablePlainTextOverlay,
} from "./overlay-plaintext";
export type { PlainTextOverlay, PlainTextOverlayReason } from "./overlay-plaintext";
export {
  applySpeakerNameGuard,
  evaluateSpeakerNameConflictsSync,
  guardedSpeakerIds,
  previewSpeakerNameClusters,
} from "./speaker-name-guard";
export {
  evaluateSpeakerNameConflictsAsync,
  excerptForSpeaker,
} from "./speaker-name-guard-llm";
export type { SpeakerNameGuardCaller, SpeakerNameGuardLlmRequest } from "./speaker-name-guard-llm";
export { runResolveTranscriptMentions } from "./resolve-transcript-mentions";
export type { ResolveTranscriptMentionsResult } from "./resolve-transcript-mentions";
export {
  ExtractKGFromTranscriptResultSchema,
  runExtractKGFromTranscript,
} from "./run-transcript-kg";
export type {
  ExtractKGFromTranscriptResult,
  RunExtractKGFromTranscriptOptions,
} from "./run-transcript-kg";
export {
  DEFAULT_READING_MODEL,
  DEFAULT_READING_REASONING_EFFORT,
  DEFAULT_TRANSCRIPT_COREF_MODEL,
  defaultReadingModel,
  defaultReadingReasoningEffort,
  defaultTranscriptCorefModel,
  defaultTranscriptCorefReasoningEffort,
} from "./transcript-model";
