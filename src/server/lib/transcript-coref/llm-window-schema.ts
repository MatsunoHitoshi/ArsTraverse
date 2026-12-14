import { z } from "zod";
import { MentionKindSchema } from "./schema";

/**
 * 窓 1 回のモデル出力。オフセットと ID は含めない。
 * 位置は segmentId と引用（surface / quote）だけで表し、呼び出し側が決定的に埋める。
 * optional ではなく nullable なのは、OpenAI の strict structured output が全フィールドを required にするため。
 */
export const LlmMentionDraftSchema = z.object({
  segmentId: z.string(),
  surface: z.string(),
  kind: MentionKindSchema,
  normalizedForm: z.string().nullable(),
  label: z.string().nullable(),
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

export type LlmMentionDraft = z.infer<typeof LlmMentionDraftSchema>;
export type LlmEvidenceDraft = z.infer<typeof LlmEvidenceDraftSchema>;
export type LlmRelationDraft = z.infer<typeof LlmRelationDraftSchema>;
export type LlmWindowExtraction = z.infer<typeof LlmWindowExtractionSchema>;

export type TranscriptWindowModelCaller = (request: {
  system: string;
  user: string;
}) => Promise<LlmWindowExtraction>;
