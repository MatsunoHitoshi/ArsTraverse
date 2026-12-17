import { z } from "zod";
import {
  type LanguageAffixConfig,
  type CompiledAffixConfig,
  DEFAULT_AFFIX_CONFIG,
  DEFAULT_COREF_RELATION_TYPES,
  compileAffixConfig,
} from "./affix-config";
import {
  LlmWindowExtractionSchema,
  type LlmEvidenceDraft,
  type LlmMentionDraft,
  type LlmRelationDraft,
  type LlmWindowExtraction,
  TRANSCRIPT_MENTION_LABELS,
  type TranscriptWindowModelCaller,
} from "./llm-window-schema";

export type { TranscriptWindowModelCaller };
import { classifyPronoun, normalizeName, toNameKey } from "./normalize-name";
import { findQuoteOffset, type QuoteOffset } from "./quote-offset";
import { sanitizeNormalizedForm, sanitizeReading, sanitizeTypeLabel } from "./sanitize-mention";
import type {
  Evidence,
  ExtractKGFromTranscriptInput,
  HonorificStripMode,
  Mention,
  RawRelation,
  TranscriptExtraction,
  TranscriptSpeaker,
} from "./schema";
import { DEFAULT_TRANSCRIPT_COREF_MODEL } from "./transcript-model";
import {
  splitTranscriptIntoWindows,
  type TranscriptWindow,
  type TranscriptWindowSegment,
} from "./windows";

/** 同期のまま処理する窓数の上限。超えた入力はエラーにし、Job 方式は後続に残す。 */
export const MAX_TRANSCRIPT_WINDOWS = 32;
/** 同時にモデルへ投げる窓数の上限。 */
export const MAX_WINDOW_CONCURRENCY = 4;
/** 壊れたメンションの割合がこれ以上、かつ件数が下限以上のときだけ、その窓を 1 回やり直す。 */
export const DEFAULT_MENTION_VIOLATION_RETRY_THRESHOLD = 0.5;
/** 1 件だけの壊れでは窓をやり直さない。 */
export const DEFAULT_MENTION_VIOLATION_RETRY_MIN_COUNT = 3;
/** 既定の並列数。上限 MAX_WINDOW_CONCURRENCY 以内。実体表はバッチの直前までを共有する。 */
export const DEFAULT_WINDOW_CONCURRENCY = 4;

export class TranscriptWindowLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptWindowLimitError";
  }
}

export class TranscriptConcurrencyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptConcurrencyLimitError";
  }
}

export const TranscriptExtractionWarningSchema = z.object({
  code: z.enum([
    "quote_not_found",
    "context_excluded",
    "segment_not_in_window",
    "relation_dropped",
    "same_entity_relation",
    "invalid_label",
    "invalid_normalized_form",
    "unknown_segment_id",
    "high_violation_rate",
  ]),
  windowId: z.string(),
  segmentId: z.string().optional(),
  detail: z.string(),
  count: z.number().int().nonnegative().optional(),
  relationIds: z.array(z.string()).optional(),
});

export type TranscriptExtractionWarning = z.infer<typeof TranscriptExtractionWarningSchema>;

export type ExtractTranscriptMentionsOptions = {
  model?: string;
  maxWindows?: number;
  windowConcurrency?: number;
  maxWindowConcurrency?: number;
  windowMaxTokens?: number;
  windowContextTokens?: number;
  affixConfig?: readonly LanguageAffixConfig[];
  mentionViolationRetryThreshold?: number;
  mentionViolationRetryMinCount?: number;
  signal?: AbortSignal;
};

export type TranscriptWindowPrompt = {
  windowId: string;
  honorificStrip: HonorificStripMode;
  requestNormalizedForm: boolean;
  knownEntities: { name: string; label: string }[];
  entityTable: { name: string; label: string }[];
  affixes: {
    prefixes: string[];
    suffixes: string[];
    firstPerson: string[];
    secondPerson: string[];
    pluralSuffixes: string[];
    pluralFirstPerson: string[];
    pluralSecondPerson: string[];
    thirdPerson: string[];
    deixis: string[];
  };
  corefRelationTypes: string[];
  allowedLabels: readonly string[];
  segments: {
    segmentId: string;
    role: "primary" | "context";
    speakerId: string;
    speakerName: string | null;
    startMs: number;
    endMs: number;
    text: string;
  }[];
};

export type TranscriptMentionExtraction = {
  extraction: TranscriptExtraction;
  warnings: TranscriptExtractionWarning[];
  windowCount: number;
  model: string;
};

type EntityTableEntry = { name: string; label: string };

const TRANSCRIPT_WINDOW_SYSTEM_PROMPT = `You extract mentions and relations from one window of a speaker-attributed transcript.
The user message is one JSON object. Return only the structured object described by the schema.

Rules:
- Do not rewrite the transcript. Do not replace pronouns or other referring expressions with names.
- Do not output character offsets. Locate every mention by segmentId plus surface, and every evidence by segmentId plus quote. surface and quote must be copied exactly from that segment's text.
- Emit mentions, relations, and evidences only for segments whose role is "primary".
- Segments whose role is "context" are background. Do not emit a mention, relation, or evidence whose quote comes from them.
- Mention kinds are name, pronoun_1st, pronoun_2nd, pronoun_3rd, deixis, and description.
- Emit referring expressions as mentions with a kind. First-person and second-person forms are listed in affixes. Do not drop them and do not turn them into person-name mentions.
- A first-person form usually refers to the speaker of that segment. If you suspect it refers to someone other than that speaker, set reflexiveSuspected to true and set extractorConfidence strictly below 0.8. Otherwise set reflexiveSuspected to false.
- Set plural to true when the mention refers to more than one person. That includes affixes.pluralFirstPerson, affixes.pluralSecondPerson, and a listed first-person or second-person stem plus one of affixes.pluralSuffixes. Otherwise set plural to false. Do not turn a plural form into one person's name.
- For pronoun_3rd and deixis, set normalizedForm only when it is the real name of someone already mentioned or listed. Never copy the surface into normalizedForm, and never put a pronoun or deictic word from affixes.thirdPerson or affixes.deixis there.
- Do not emit coreference or identity relations. Relation types listed in corefRelationTypes are not rawRelations. A pronoun and a name that refer to the same person are two mentions, not an edge.
- For kind "name", when requestNormalizedForm is true, set normalizedForm to the name with affixes.prefixes and affixes.suffixes removed. When requestNormalizedForm is false, set normalizedForm to null.
- Set label to one of allowedLabels, or null. Never use punctuation, and never the words null or speaker.
- Set normalizedForm to a real name, or null. Never punctuation, and never the words null or speaker.
- For kind "name", set reading to hiragana. Convert katakana to hiragana and drop the long-vowel mark. Use null when the reading is unknown. Do not put kanji in reading.
- If the user message has corrections, fix every listed mention. Do not repeat a rejected label, normalizedForm, or segmentId. Relation type is English UPPER_SNAKE_CASE.
- sourceMentionIndex and targetMentionIndex are indexes into this window's rawMentions. evidenceIndexes and mentionIndexes are indexes into this window's evidences and rawMentions.
- Use knownEntities and entityTable so the same entity keeps the same normalizedForm and label across windows. Do not copy those lists into mentions unless a primary segment actually refers to them.
- speakerName may be null. Use speakerId and speakerName only to see who is speaking.
- If a span is not in the segment text, omit that mention or evidence. Never invent a quote.`;

export function transcriptWindowSystemPrompt(): string {
  return TRANSCRIPT_WINDOW_SYSTEM_PROMPT;
}

/**
 * 発話境界の窓ごとにモデルを呼び、引用からオフセットを確定する。
 * 見つからない引用と、primary でない発話からの出力は捨てて warnings に残す。
 * callModel はテストが差し替える。この関数はモデルを構築しない。
 */
export async function extractTranscriptMentions(
  input: ExtractKGFromTranscriptInput,
  callModel: TranscriptWindowModelCaller,
  options?: ExtractTranscriptMentionsOptions,
): Promise<TranscriptMentionExtraction> {
  const maxConcurrency = options?.maxWindowConcurrency ?? MAX_WINDOW_CONCURRENCY;
  const concurrency = options?.windowConcurrency ?? DEFAULT_WINDOW_CONCURRENCY;
  assertConcurrency(concurrency, maxConcurrency);
  const maxWindows = options?.maxWindows ?? MAX_TRANSCRIPT_WINDOWS;
  assertMaxWindows(maxWindows);

  const honorificStrip = input.options?.honorificStrip ?? "both";
  const affixConfig = options?.affixConfig ?? DEFAULT_AFFIX_CONFIG;
  const compiled = compileAffixConfig(affixConfig);
  const windows = splitTranscriptIntoWindows(input.segments, {
    maxTokens: options?.windowMaxTokens,
    contextTokens: options?.windowContextTokens,
  });
  if (windows.length > maxWindows) {
    throw new TranscriptWindowLimitError(
      `文字起こしは ${windows.length} 窓に分かれます。同期抽出の上限は ${maxWindows} 窓です。入力を短くするか、後続の Job 方式を待ってください。`,
    );
  }

  const speakersById = new Map<string, TranscriptSpeaker>();
  for (const speaker of input.speakers) {
    if (!speakersById.has(speaker.speakerId)) speakersById.set(speaker.speakerId, speaker);
  }
  const knownEntities = (input.knownEntities ?? []).map((entity) => ({
    name: entity.name,
    label: entity.label,
  }));
  const affixes = promptAffixes(affixConfig);
  const system = transcriptWindowSystemPrompt();
  const inputSegmentIds = new Set(input.segments.map((segment) => segment.segmentId));
  const violationRetryThreshold = retryThreshold(options?.mentionViolationRetryThreshold);
  const violationRetryMinCount = retryMinCount(options?.mentionViolationRetryMinCount);

  const mentions: Mention[] = [];
  const relations: RawRelation[] = [];
  const evidences: Evidence[] = [];
  const warnings: TranscriptExtractionWarning[] = [];
  const entityTable: EntityTableEntry[] = [];
  const seenTable = new Set<string>();

  for (let start = 0; start < windows.length; start += concurrency) {
    throwIfAborted(options?.signal);
    const batch = windows.slice(start, start + concurrency);
    const snapshot = entityTable.map((entry) => ({ ...entry }));
    const batchResults = await Promise.all(
      batch.map((window, offset) =>
        extractWindow({
          window,
          windowIndex: start + offset,
          callModel,
          system,
          honorificStrip,
          compiled,
          inputSegmentIds,
          violationRetryThreshold,
          violationRetryMinCount,
          signal: options?.signal,
          prompt: buildPrompt({
            window,
            honorificStrip,
            knownEntities,
            entityTable: snapshot,
            affixes,
            speakersById,
          }),
        }),
      ),
    );
    for (const result of batchResults) {
      mentions.push(...result.mentions);
      relations.push(...result.relations);
      evidences.push(...result.evidences);
      warnings.push(...result.warnings);
      for (const entry of result.tableEntries) addTableEntry(entityTable, seenTable, entry);
    }
  }

  return {
    extraction: { rawMentions: mentions, rawRelations: relations, evidences },
    warnings,
    windowCount: windows.length,
    model: options?.model ?? DEFAULT_TRANSCRIPT_COREF_MODEL,
  };
}

function assertMaxWindows(maxWindows: number): void {
  if (!Number.isInteger(maxWindows) || maxWindows < 1 || maxWindows > MAX_TRANSCRIPT_WINDOWS) {
    throw new TranscriptWindowLimitError(
      `同期抽出の窓数上限は 1 から ${MAX_TRANSCRIPT_WINDOWS} です。`,
    );
  }
}

function assertConcurrency(concurrency: number, maxConcurrency: number): void {
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > MAX_WINDOW_CONCURRENCY
  ) {
    throw new TranscriptConcurrencyLimitError(
      `窓の並列数の上限 ${maxConcurrency} は 1 から ${MAX_WINDOW_CONCURRENCY} の範囲で指定してください。`,
    );
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > maxConcurrency) {
    throw new TranscriptConcurrencyLimitError(
      `窓の並列数 ${concurrency} は上限 ${maxConcurrency} を超えています。`,
    );
  }
}

function buildPrompt(args: {
  window: TranscriptWindow;
  honorificStrip: HonorificStripMode;
  knownEntities: EntityTableEntry[];
  entityTable: EntityTableEntry[];
  affixes: TranscriptWindowPrompt["affixes"];
  speakersById: ReadonlyMap<string, TranscriptSpeaker>;
}): TranscriptWindowPrompt {
  return {
    windowId: args.window.windowId,
    honorificStrip: args.honorificStrip,
    requestNormalizedForm: args.honorificStrip === "llm" || args.honorificStrip === "both",
    knownEntities: args.knownEntities,
    entityTable: args.entityTable,
    affixes: args.affixes,
    corefRelationTypes: [...DEFAULT_COREF_RELATION_TYPES],
    allowedLabels: TRANSCRIPT_MENTION_LABELS,
    segments: args.window.segments.map((segment) => {
      const displayName = args.speakersById.get(segment.speakerId)?.displayName?.trim();
      return {
        segmentId: segment.segmentId,
        role: segment.windowRole,
        speakerId: segment.speakerId,
        speakerName: displayName ? displayName : null,
        startMs: segment.startMs,
        endMs: segment.endMs,
        text: segment.text,
      };
    }),
  };
}

function promptAffixes(configs: readonly LanguageAffixConfig[]): TranscriptWindowPrompt["affixes"] {
  return {
    prefixes: uniqueStrings(configs.flatMap((config) => config.prefixes)),
    suffixes: uniqueStrings(configs.flatMap((config) => config.suffixes)),
    firstPerson: uniqueStrings(configs.flatMap((config) => config.firstPerson)),
    secondPerson: uniqueStrings(configs.flatMap((config) => config.secondPerson)),
    pluralSuffixes: uniqueStrings(configs.flatMap((config) => config.pluralSuffixes ?? [])),
    pluralFirstPerson: uniqueStrings(configs.flatMap((config) => config.pluralFirstPerson ?? [])),
    pluralSecondPerson: uniqueStrings(configs.flatMap((config) => config.pluralSecondPerson ?? [])),
    thirdPerson: uniqueStrings(configs.flatMap((config) => config.thirdPerson ?? [])),
    deixis: uniqueStrings(configs.flatMap((config) => config.deixis ?? [])),
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

type WindowExtraction = {
  mentions: Mention[];
  relations: RawRelation[];
  evidences: Evidence[];
  warnings: TranscriptExtractionWarning[];
  tableEntries: EntityTableEntry[];
};

type MentionTally = {
  seen: number;
  violating: number;
  retryWorthy: number;
  invalidLabel: number;
  invalidNormalizedForm: number;
  unknownSegmentId: number;
};

type MentionCorrection = {
  surface: string;
  segmentId: string;
  problems: string[];
};

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Transcript extraction was cancelled");
  error.name = "AbortError";
  throw error;
}

async function extractWindow(args: {
  window: TranscriptWindow;
  windowIndex: number;
  callModel: TranscriptWindowModelCaller;
  system: string;
  prompt: TranscriptWindowPrompt;
  honorificStrip: HonorificStripMode;
  compiled: CompiledAffixConfig;
  inputSegmentIds: ReadonlySet<string>;
  violationRetryThreshold: number;
  violationRetryMinCount: number;
  signal?: AbortSignal;
}): Promise<WindowExtraction> {
  throwIfAborted(args.signal);
  const first = await groundCalledWindow(args);
  if (!shouldRetry(first.tally, args.violationRetryThreshold, args.violationRetryMinCount)) {
    return first.extraction;
  }
  throwIfAborted(args.signal);
  const second = await groundCalledWindow(args, first.corrections);
  if (shouldRetry(second.tally, args.violationRetryThreshold, args.violationRetryMinCount)) {
    second.extraction.warnings.push({
      code: "high_violation_rate",
      windowId: args.window.windowId,
      detail: "window stayed above the mention violation threshold after one corrective retry",
      count: second.tally.retryWorthy,
    });
  }
  return second.extraction;
}

async function groundCalledWindow(
  args: {
    window: TranscriptWindow;
    windowIndex: number;
    callModel: TranscriptWindowModelCaller;
    system: string;
    prompt: TranscriptWindowPrompt;
    honorificStrip: HonorificStripMode;
    compiled: CompiledAffixConfig;
    inputSegmentIds: ReadonlySet<string>;
    signal?: AbortSignal;
  },
  corrections?: readonly MentionCorrection[],
): Promise<{ extraction: WindowExtraction; tally: MentionTally; corrections: MentionCorrection[] }> {
  const user =
    corrections === undefined
      ? args.prompt
      : {
          ...args.prompt,
          corrections: {
            allowedLabels: TRANSCRIPT_MENTION_LABELS,
            primarySegmentIds: [...args.inputSegmentIds],
            mentions: corrections,
          },
        };
  const drafted = LlmWindowExtractionSchema.parse(
    await args.callModel({
      system: args.system,
      user: JSON.stringify(user),
      signal: args.signal,
    }),
  );
  return groundWindow(args, drafted);
}

function retryRate(tally: MentionTally): number {
  if (tally.seen === 0) return 0;
  return tally.retryWorthy / tally.seen;
}

function shouldRetry(tally: MentionTally, threshold: number, minCount: number): boolean {
  return tally.retryWorthy >= minCount && retryRate(tally) >= threshold;
}

function retryThreshold(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MENTION_VIOLATION_RETRY_THRESHOLD;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function retryMinCount(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value) || value < 1) {
    return DEFAULT_MENTION_VIOLATION_RETRY_MIN_COUNT;
  }
  return value;
}

function groundWindow(
  args: {
    window: TranscriptWindow;
    windowIndex: number;
    honorificStrip: HonorificStripMode;
    compiled: CompiledAffixConfig;
    inputSegmentIds: ReadonlySet<string>;
  },
  drafted: LlmWindowExtraction,
): { extraction: WindowExtraction; tally: MentionTally; corrections: MentionCorrection[] } {
  const warnings: TranscriptExtractionWarning[] = [];
  const corrections: MentionCorrection[] = [];
  const tally: MentionTally = {
    seen: 0,
    violating: 0,
    retryWorthy: 0,
    invalidLabel: 0,
    invalidNormalizedForm: 0,
    unknownSegmentId: 0,
  };
  const primary = new Map<string, TranscriptWindowSegment>();
  for (const segment of args.window.segments) {
    if (segment.windowRole === "primary" && !segment.isContext) {
      primary.set(segment.segmentId, segment);
    }
  }
  const cursors = new Map<string, number>();
  const mentionIdByIndex = new Map<number, string>();
  const mentions: Mention[] = [];

  drafted.rawMentions.forEach((draft, index) => {
    const grounded = groundMention(
      args,
      draft,
      primary,
      cursors,
      warnings,
      mentions.length,
      tally,
      corrections,
    );
    if (!grounded) return;
    mentionIdByIndex.set(index, grounded.mentionId);
    mentions.push(grounded);
  });

  const evidenceIdByIndex = new Map<number, string>();
  const evidences: Evidence[] = [];
  drafted.evidences.forEach((draft, index) => {
    const grounded = groundEvidence(
      args,
      draft,
      primary,
      cursors,
      warnings,
      evidences.length,
      mentionIdByIndex,
    );
    if (!grounded) return;
    evidenceIdByIndex.set(index, grounded.evidenceId);
    evidences.push(grounded);
  });

  const relations: RawRelation[] = [];
  drafted.rawRelations.forEach((draft, index) => {
    const grounded = groundRelation(
      args,
      draft,
      drafted.rawMentions,
      index,
      mentionIdByIndex,
      evidenceIdByIndex,
      warnings,
    );
    if (grounded) relations.push(grounded);
  });

  const tableEntries: EntityTableEntry[] = [];
  for (const mention of mentions) {
    const entry = tableEntry(mention, args.honorificStrip, args.compiled);
    if (entry) tableEntries.push(entry);
  }
  pushCountWarning(warnings, args.window.windowId, "invalid_label", tally.invalidLabel);
  pushCountWarning(warnings, args.window.windowId, "invalid_normalized_form", tally.invalidNormalizedForm);
  pushCountWarning(warnings, args.window.windowId, "unknown_segment_id", tally.unknownSegmentId);

  return {
    extraction: { mentions, relations, evidences, warnings, tableEntries },
    tally,
    corrections,
  };
}

function pushCountWarning(
  warnings: TranscriptExtractionWarning[],
  windowId: string,
  code: "invalid_label" | "invalid_normalized_form" | "unknown_segment_id",
  count: number,
): void {
  if (count <= 0) return;
  warnings.push({
    code,
    windowId,
    detail: `${count} ${code} violations`,
    count,
  });
}

function groundMention(
  args: { window: TranscriptWindow; windowIndex: number; inputSegmentIds: ReadonlySet<string> },
  draft: LlmMentionDraft,
  primary: ReadonlyMap<string, TranscriptWindowSegment>,
  cursors: Map<string, number>,
  warnings: TranscriptExtractionWarning[],
  sequence: number,
  tally: MentionTally,
  corrections: MentionCorrection[],
): Mention | null {
  tally.seen += 1;
  const problems: string[] = [];
  let retryWorthy = false;
  if (!args.inputSegmentIds.has(draft.segmentId)) {
    tally.unknownSegmentId += 1;
    tally.violating += 1;
    tally.retryWorthy += 1;
    corrections.push({
      surface: draft.surface,
      segmentId: draft.segmentId,
      problems: ["segmentId is not in the input"],
    });
    return null;
  }
  const segment = takePrimarySegment(args.window, draft.segmentId, "mention", primary, warnings);
  if (!segment) return null;
  const span = takeSpan(segment, draft.surface, cursors);
  if (!span) {
    warnings.push({
      code: "quote_not_found",
      windowId: args.window.windowId,
      segmentId: segment.segmentId,
      detail: "mention surface was not found in the segment",
    });
    return null;
  }
  const mention: Mention = {
    mentionId: `m:w${args.windowIndex}:${sequence}`,
    segmentId: segment.segmentId,
    speakerId: segment.speakerId,
    surface: draft.surface,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
    kind: draft.kind,
  };
  const normalizedForm = sanitizeNormalizedForm(draft.normalizedForm);
  if (draft.normalizedForm !== null && normalizedForm === null) {
    tally.invalidNormalizedForm += 1;
    retryWorthy = true;
    problems.push("normalizedForm must be a real name or null");
  }
  if (normalizedForm !== null) mention.normalizedForm = normalizedForm;
  const label = sanitizeTypeLabel(draft.label);
  if (draft.label !== null && label === null) {
    tally.invalidLabel += 1;
    problems.push("label must be one of allowedLabels or null");
  }
  if (label !== null) mention.label = label;
  const reading = sanitizeReading(draft.reading);
  if (reading !== null) mention.reading = reading;
  if (problems.length > 0) {
    tally.violating += 1;
    if (retryWorthy) tally.retryWorthy += 1;
    corrections.push({ surface: draft.surface, segmentId: draft.segmentId, problems });
  }
  if (draft.extractorConfidence !== null) mention.extractorConfidence = draft.extractorConfidence;
  if (draft.reflexiveSuspected === true) mention.reflexiveSuspected = true;
  if (draft.plural === true) mention.plural = true;
  return mention;
}

function groundEvidence(
  args: { window: TranscriptWindow; windowIndex: number },
  draft: LlmEvidenceDraft,
  primary: ReadonlyMap<string, TranscriptWindowSegment>,
  cursors: Map<string, number>,
  warnings: TranscriptExtractionWarning[],
  sequence: number,
  mentionIdByIndex: ReadonlyMap<number, string>,
): Evidence | null {
  const segment = takePrimarySegment(args.window, draft.segmentId, "evidence", primary, warnings);
  if (!segment) return null;
  const span = takeSpan(segment, draft.quote, cursors);
  if (!span) {
    warnings.push({
      code: "quote_not_found",
      windowId: args.window.windowId,
      segmentId: segment.segmentId,
      detail: "evidence quote was not found in the segment",
    });
    return null;
  }
  const mentionIds: string[] = [];
  for (const index of draft.mentionIndexes) {
    const mentionId = mentionIdByIndex.get(index);
    if (mentionId !== undefined) mentionIds.push(mentionId);
  }
  return {
    evidenceId: `e:w${args.windowIndex}:${sequence}`,
    segmentId: segment.segmentId,
    speakerId: segment.speakerId,
    startMs: segment.startMs,
    endMs: segment.endMs,
    quote: draft.quote,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
    mentionIds,
  };
}

function groundRelation(
  args: { window: TranscriptWindow; windowIndex: number },
  draft: LlmRelationDraft,
  mentionDrafts: readonly LlmMentionDraft[],
  index: number,
  mentionIdByIndex: ReadonlyMap<number, string>,
  evidenceIdByIndex: ReadonlyMap<number, string>,
  warnings: TranscriptExtractionWarning[],
): RawRelation | null {
  const type = draft.type.trim();
  const sourceMentionId = mentionIdByIndex.get(draft.sourceMentionIndex);
  const targetMentionId = mentionIdByIndex.get(draft.targetMentionIndex);
  if (type.length === 0 || sourceMentionId === undefined || targetMentionId === undefined) {
    const sourceDraft = mentionDrafts[draft.sourceMentionIndex];
    warnings.push({
      code: "relation_dropped",
      windowId: args.window.windowId,
      ...(sourceDraft ? { segmentId: sourceDraft.segmentId } : {}),
      detail: "relation endpoint was not kept",
    });
    return null;
  }
  const evidenceIds: string[] = [];
  for (const evidenceIndex of draft.evidenceIndexes) {
    const evidenceId = evidenceIdByIndex.get(evidenceIndex);
    if (evidenceId !== undefined) evidenceIds.push(evidenceId);
  }
  return {
    relationId: `r:w${args.windowIndex}:${index}`,
    type,
    sourceMentionId,
    targetMentionId,
    evidenceIds,
  };
}

function takePrimarySegment(
  window: TranscriptWindow,
  segmentId: string,
  kind: "mention" | "evidence",
  primary: ReadonlyMap<string, TranscriptWindowSegment>,
  warnings: TranscriptExtractionWarning[],
): TranscriptWindowSegment | null {
  const segment = primary.get(segmentId);
  if (segment) return segment;
  const inWindow = window.segments.some((item) => item.segmentId === segmentId);
  warnings.push({
    code: inWindow ? "context_excluded" : "segment_not_in_window",
    windowId: window.windowId,
    segmentId,
    detail: inWindow
      ? `${kind} segment is context and is not extracted`
      : `${kind} segment is not in this window`,
  });
  return null;
}

function takeSpan(
  segment: TranscriptWindowSegment,
  quote: string,
  cursors: Map<string, number>,
): QuoteOffset | null {
  if (quote.length === 0) return null;
  const key = `${segment.segmentId}\0${quote}`;
  const from = cursors.get(key) ?? 0;
  const span = locateQuote(segment.text, quote, from);
  if (!span || span.endOffset < span.startOffset) return null;
  cursors.set(key, Math.max(span.endOffset, from + 1));
  return span;
}

function locateQuote(text: string, quote: string, searchFrom: number): QuoteOffset | null {
  if (quote.length === 0) return null;
  if (searchFrom > 0) {
    const exactAt = text.indexOf(quote, searchFrom);
    if (exactAt >= 0) {
      return { startOffset: exactAt, endOffset: exactAt + quote.length };
    }
    const tail = findQuoteOffset(text.slice(searchFrom), quote);
    if (tail) {
      return {
        startOffset: tail.startOffset + searchFrom,
        endOffset: tail.endOffset + searchFrom,
      };
    }
  }
  return findQuoteOffset(text, quote, searchFrom > 0 ? searchFrom : undefined);
}

function tableEntry(
  mention: Mention,
  honorificStrip: HonorificStripMode,
  compiled: CompiledAffixConfig,
): EntityTableEntry | null {
  if (mention.kind !== "name") return null;
  if (classifyPronoun(mention, compiled)) return null;
  const normalizedForm = mention.normalizedForm?.trim();
  const source =
    honorificStrip === "config" || normalizedForm === undefined || normalizedForm.length === 0
      ? mention.surface
      : normalizedForm;
  const normalized = normalizeName(source, compiled, { stripAffixes: honorificStrip !== "llm" });
  if (normalized.display.length === 0) return null;
  const label = mention.label?.trim();
  return { name: normalized.display, label: label && label.length > 0 ? label : "Entity" };
}

function addTableEntry(
  table: EntityTableEntry[],
  seen: Set<string>,
  entry: EntityTableEntry,
): void {
  const key = `${entry.label}\n${toNameKey(entry.name)}`;
  if (seen.has(key)) return;
  seen.add(key);
  table.push(entry);
}
