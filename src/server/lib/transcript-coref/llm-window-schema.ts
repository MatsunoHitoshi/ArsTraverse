import { z } from "zod";
import { MentionKindSchema } from "./schema";

/** 構造化出力でラベルをこの列挙に限る。BASE_SYSTEM_PROMPT の基本ラベルに Work を足した。 */
export const TRANSCRIPT_MENTION_LABELS = [
  "Person",
  "Organization",
  "Place",
  "Event",
  "Concept",
  "Publication",
  "Work",
] as const;

export const LlmMentionLabelSchema = z.enum(TRANSCRIPT_MENTION_LABELS);

/**
 * モデルに渡す厳密なスキーマ。label は列挙か null だけ。
 * optional ではなく nullable なのは、OpenAI の strict structured output が全フィールドを required にするため。
 */
export const LlmMentionDraftStrictSchema = z.object({
  segmentId: z.string(),
  surface: z.string(),
  kind: MentionKindSchema,
  normalizedForm: z
    .string()
    .nullable()
    .describe("A real name, or null. Never punctuation and never the words null or speaker."),
  label: LlmMentionLabelSchema.nullable(),
  reading: z
    .string()
    .nullable()
    .describe("Hiragana reading of a name mention, or null. No kanji."),
  extractorConfidence: z.number().min(0).max(1).nullable(),
  reflexiveSuspected: z.boolean().nullable(),
  plural: z.boolean().nullable(),
});

/**
 * 呼び出し結果を受け取る緩いスキーマ。列挙に無いラベルはここで落とさず、検査側が捨てる。
 */
export const LlmMentionDraftSchema = z.object({
  segmentId: z.string(),
  surface: z.string(),
  kind: MentionKindSchema,
  normalizedForm: z.string().nullable(),
  label: z.string().nullable(),
  reading: z.string().nullable().optional(),
  extractorConfidence: z.number().min(0).max(1).nullable(),
  reflexiveSuspected: z.boolean().nullable(),
  plural: z.boolean().nullable(),
});

export const LlmEvidenceDraftSchema = z.object({
  segmentId: z.string(),
  quote: z.string(),
  mentionIndexes: z.array(z.number().int().nonnegative()),
});

export const LlmRelationDraftSchema = z.object({
  type: z.string(),
  sourceMentionIndex: z.number().int().nonnegative(),
  targetMentionIndex: z.number().int().nonnegative(),
  evidenceIndexes: z.array(z.number().int().nonnegative()),
});

export const LlmWindowExtractionSchema = z.object({
  rawMentions: z.array(LlmMentionDraftSchema),
  rawRelations: z.array(LlmRelationDraftSchema),
  evidences: z.array(LlmEvidenceDraftSchema),
});

export const LlmWindowExtractionStrictSchema = z.object({
  rawMentions: z.array(LlmMentionDraftStrictSchema),
  rawRelations: z.array(LlmRelationDraftSchema),
  evidences: z.array(LlmEvidenceDraftSchema),
});

export type LlmMentionDraft = z.infer<typeof LlmMentionDraftSchema>;
export type LlmEvidenceDraft = z.infer<typeof LlmEvidenceDraftSchema>;
export type LlmRelationDraft = z.infer<typeof LlmRelationDraftSchema>;
export type LlmWindowExtraction = z.infer<typeof LlmWindowExtractionSchema>;

export type TranscriptWindowModelCaller = (request: {
  system: string;
  user: string;
  signal?: AbortSignal;
}) => Promise<LlmWindowExtraction>;
