import { z } from "zod";
import type { LanguageAffixConfig } from "./affix-config";

/**
 * PR2 の `kg.extractKGFromTranscript` が使う入力。
 * この PR では procedure を追加しない。schema を parse すると default が入る。
 *
 * `options` を省略したときは内側の default が効くよう、空オブジェクトではなく
 * フィールドを埋めた値を default にする（zod 3 は default 値を再 parse しない）。
 */
export const SpeakerRoleSchema = z.enum(["interviewer", "interviewee", "other"]);

export const TranscriptSpeakerSchema = z.object({
  speakerId: z.string().min(1),
  displayName: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  /** 表示名とは別の読み。かなで渡す。漢字の異体は、この読みが一致するときだけ結び付く。 */
  reading: z.string().optional(),
  role: SpeakerRoleSchema.optional(),
  nameConfirmed: z.boolean().optional(),
});

export const TranscriptSegmentSchema = z.object({
  segmentId: z.string().min(1),
  speakerId: z.string().min(1),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  text: z.string(),
  isContext: z.boolean().default(false),
});

export const KnownEntitySchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  /** 表示名とは別の読み。かなで渡す。 */
  reading: z.string().optional(),
});

export const HonorificStripModeSchema = z.enum(["llm", "config", "both"]);

export const ExtractKGFromTranscriptOptionsSchema = z.object({
  resolveSpeakerSelfReference: z.boolean().default(true),
  emitUnresolved: z.boolean().default(true),
  honorificStrip: HonorificStripModeSchema.default("both"),
  /** true のとき、既存のプレーンテキスト抽出の上に解決結果を重ねる。既定は false。 */
  overlayPlainText: z.boolean().default(false),
  /**
   * true のときだけ、重ね合わせ用プレーンテキスト抽出のノード名翻訳をしない。
   * gpt-6-luna も、翻訳キャッシュの参照と書き込みも呼ばない。
   * 未指定と false は翻訳する。`overlayPlainText` とは独立で、重ね合わせだけでは翻訳は止まらない。
   * 翻訳を飛ばしたノードの `properties.name_ja` と `properties.name_en` は抽出器の値のまま。
   * モデルが返さなかったときは空文字 `""` で、null にはせず、日本語名のコピーもしない。
   */
  skipTranslation: z.boolean().default(false),
});

const FILLED_OPTIONS = {
  resolveSpeakerSelfReference: true,
  emitUnresolved: true,
  honorificStrip: "both" as const,
  overlayPlainText: false,
  skipTranslation: false,
};

export const PlainTextGraphSchema = z.object({
  nodes: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      label: z.string().optional(),
      type: z.string().optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  relationships: z.array(
    z.object({
      id: z.string().min(1),
      type: z.string(),
      sourceId: z.string(),
      targetId: z.string(),
      properties: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});

export const ExtractKGFromTranscriptInputSchema = z
  .object({
    speakers: z.array(TranscriptSpeakerSchema).min(1),
    segments: z.array(TranscriptSegmentSchema).min(1),
    knownEntities: z.array(KnownEntitySchema).optional(),
    options: ExtractKGFromTranscriptOptionsSchema.default(FILLED_OPTIONS),
  })
  .superRefine((value, ctx) => {
    const speakerIds = new Set(value.speakers.map((speaker) => speaker.speakerId));
    value.segments.forEach((segment, index) => {
      if (!speakerIds.has(segment.speakerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["segments", index, "speakerId"],
          message: "segment speakerId must be listed in speakers",
        });
      }
      if (segment.endMs < segment.startMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["segments", index, "endMs"],
          message: "endMs must be greater than or equal to startMs",
        });
      }
    });
  });

export const MentionKindSchema = z.enum([
  "name",
  "pronoun_1st",
  "pronoun_2nd",
  "pronoun_3rd",
  "deixis",
  "description",
]);

export const MentionSchema = z
  .object({
    mentionId: z.string().min(1),
    segmentId: z.string().min(1),
    speakerId: z.string().min(1),
    surface: z.string(),
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().nonnegative(),
    kind: MentionKindSchema,
    normalizedForm: z.string().optional(),
    label: z.string().optional(),
    extractorConfidence: z.number().min(0).max(1).optional(),
    reflexiveSuspected: z.boolean().optional(),
    /** 抽出器が複数形だと判断したとき true。未指定は設定リストで判定する。 */
    plural: z.boolean().optional(),
    /** 名前メンションのひらがなの読み。漢字の異体は、この読みが一致するときだけ結び付く。 */
    reading: z.string().optional(),
  })
  .superRefine((mention, ctx) => {
    if (mention.endOffset < mention.startOffset) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endOffset"],
        message: "endOffset must be greater than or equal to startOffset",
      });
    }
  });

export const EvidenceSchema = z.object({
  evidenceId: z.string().min(1),
  segmentId: z.string().min(1),
  speakerId: z.string().min(1),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  quote: z.string(),
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  mentionIds: z.array(z.string()),
});

export const RawRelationSchema = z.object({
  relationId: z.string().min(1),
  type: z.string().min(1),
  sourceMentionId: z.string().min(1),
  targetMentionId: z.string().min(1),
  evidenceIds: z.array(z.string()),
});

export const TranscriptExtractionSchema = z.object({
  rawMentions: z.array(MentionSchema),
  rawRelations: z.array(RawRelationSchema),
  evidences: z.array(EvidenceSchema),
});

export const SpeakerRenameSchema = z.object({
  displayName: z.string().optional(),
  aliases: z.array(z.string()).optional(),
});

export const SpeakerMergeSchema = z.object({
  intoSpeakerId: z.string().min(1),
  fromSpeakerIds: z.array(z.string().min(1)),
});

export const SpeakerSplitPartSchema = z.object({
  speakerId: z.string().min(1),
  displayName: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  segmentIds: z.array(z.string()),
});

export const SpeakerSplitSchema = z.object({
  speakerId: z.string().min(1),
  parts: z.array(SpeakerSplitPartSchema),
});

export const ResolveMentionsOverridesSchema = z.object({
  mentionToEntity: z.record(z.string(), z.string().nullable()).optional(),
  speakerRenames: z.record(z.string(), SpeakerRenameSchema).optional(),
  speakerMerges: z.array(SpeakerMergeSchema).optional(),
  speakerSplits: z.array(SpeakerSplitSchema).optional(),
});

export const SpeakerNameConflictStatusSchema = z.enum(["held", "merged_by_context", "confirmed"]);

export const SpeakerNameConflictVerdictSchema = z.enum(["same_person", "different_person", "unknown"]);

export const SpeakerNameConflictStageSchema = z.enum(["confirmed", "context", "llm", "hold"]);

export const SpeakerNameConflictBasisSchema = z.object({
  stage: SpeakerNameConflictStageSchema,
  verdict: SpeakerNameConflictVerdictSchema,
  signals: z.array(z.string()),
  segmentIds: z.array(z.string()),
});

export const SpeakerNameConflictSchema = z.object({
  speakerId: z.string().min(1),
  entityId: z.string().min(1),
  candidateNames: z.array(z.string()),
  clusters: z.array(z.array(z.string())),
  status: SpeakerNameConflictStatusSchema,
  guarded: z.boolean(),
  basis: SpeakerNameConflictBasisSchema,
});

export const ResolveMentionsInputSchema = z.object({
  extraction: TranscriptExtractionSchema,
  speakers: z.array(TranscriptSpeakerSchema).min(1),
  segments: z.array(TranscriptSegmentSchema),
  knownEntities: z.array(KnownEntitySchema).optional(),
  overrides: ResolveMentionsOverridesSchema.optional(),
  options: ExtractKGFromTranscriptOptionsSchema.optional(),
  /** 保存済みのプレーンテキスト抽出。あるときだけ、LLM を呼ばずに重ね合わせをやり直す。 */
  plainTextGraph: PlainTextGraphSchema.optional(),
  /**
   * 抽出時の話者名衝突判定。再計算で `merged_by_context` を保つときに渡す。
   * 省略したとき、未確認でクラスタが 2 つ以上なら安全側で保留する。
   */
  speakerNameConflicts: z.array(SpeakerNameConflictSchema).optional(),
});

export const MentionResolutionMethodSchema = z.enum([
  "speaker_link",
  "exact",
  "affix_stripped",
  "addressee_inferred",
  "manual",
  "llm_adjudicated",
]);

export const MentionResolutionStatusSchema = z.enum(["resolved", "ambiguous", "unresolved"]);

export const EntityCandidateSchema = z.object({
  entityId: z.string(),
  name: z.string(),
  label: z.string(),
});

export const MentionResolutionSchema = z.object({
  entityId: z.string().nullable(),
  status: MentionResolutionStatusSchema,
  method: MentionResolutionMethodSchema.optional(),
  confidence: z.number(),
  reason: z.string(),
  candidates: z.array(EntityCandidateSchema).optional(),
});

export const ResolvedEntitySchema = z.object({
  entityId: z.string(),
  name: z.string(),
  label: z.string(),
  aliases: z.array(z.string()),
  speakerIds: z.array(z.string()),
  mentionIds: z.array(z.string()),
  /** 照合に使った読み。無いときは null。 */
  reading: z.string().nullable(),
});

export const CorefGraphNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string(),
  properties: z.record(z.string(), z.string()),
});

export const CorefGraphRelationshipSchema = z.object({
  id: z.string(),
  type: z.string(),
  sourceId: z.string(),
  targetId: z.string(),
  properties: z.record(z.string(), z.string()),
});

export const UnresolvedRelationSchema = z.object({
  relationId: z.string(),
  type: z.string(),
  evidenceIds: z.array(z.string()),
  endpoints: z.tuple([z.string().nullable(), z.string().nullable()]),
});

export const TRANSCRIPT_COREF_SCHEMA_VERSION = 2;

export const MentionResolutionResultSchema = z.object({
  entities: z.array(ResolvedEntitySchema),
  mentionResolutions: z.record(z.string(), MentionResolutionSchema),
  graph: z.object({
    nodes: z.array(CorefGraphNodeSchema),
    relationships: z.array(CorefGraphRelationshipSchema),
  }),
  unresolvedRelations: z.array(UnresolvedRelationSchema),
  /** クラスタが 2 つ以上あった話者だけ。空のときは付けない。 */
  speakerNameConflicts: z.array(SpeakerNameConflictSchema).optional(),
  meta: z.object({
    schemaVersion: z.literal(TRANSCRIPT_COREF_SCHEMA_VERSION),
    warnings: z
      .array(
        z.object({
          code: z.literal("same_entity_relation"),
          windowId: z.string(),
          detail: z.string(),
          count: z.number().int().nonnegative(),
          relationIds: z.array(z.string()),
        }),
      )
      .optional(),
  }),
});

export type SpeakerRole = z.infer<typeof SpeakerRoleSchema>;
export type TranscriptSpeaker = z.infer<typeof TranscriptSpeakerSchema>;
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;
export type KnownEntity = z.infer<typeof KnownEntitySchema>;
export type HonorificStripMode = z.infer<typeof HonorificStripModeSchema>;
export type ExtractKGFromTranscriptOptions = z.infer<typeof ExtractKGFromTranscriptOptionsSchema>;
export type ExtractKGFromTranscriptInput = z.infer<typeof ExtractKGFromTranscriptInputSchema>;
export type MentionKind = z.infer<typeof MentionKindSchema>;
export type Mention = z.infer<typeof MentionSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type RawRelation = z.infer<typeof RawRelationSchema>;
export type TranscriptExtraction = z.infer<typeof TranscriptExtractionSchema>;
export type SpeakerRename = z.infer<typeof SpeakerRenameSchema>;
export type SpeakerMerge = z.infer<typeof SpeakerMergeSchema>;
export type SpeakerSplitPart = z.infer<typeof SpeakerSplitPartSchema>;
export type SpeakerSplit = z.infer<typeof SpeakerSplitSchema>;
export type ResolveMentionsOverrides = z.infer<typeof ResolveMentionsOverridesSchema>;
export type SpeakerNameConflictStatus = z.infer<typeof SpeakerNameConflictStatusSchema>;
export type SpeakerNameConflictVerdict = z.infer<typeof SpeakerNameConflictVerdictSchema>;
export type SpeakerNameConflictStage = z.infer<typeof SpeakerNameConflictStageSchema>;
export type SpeakerNameConflictBasis = z.infer<typeof SpeakerNameConflictBasisSchema>;
export type SpeakerNameConflict = z.infer<typeof SpeakerNameConflictSchema>;
export type MentionResolutionMethod = z.infer<typeof MentionResolutionMethodSchema>;
export type MentionResolutionStatus = z.infer<typeof MentionResolutionStatusSchema>;
export type EntityCandidate = z.infer<typeof EntityCandidateSchema>;
export type MentionResolution = z.infer<typeof MentionResolutionSchema>;
export type ResolvedEntity = z.infer<typeof ResolvedEntitySchema>;
export type UnresolvedRelation = z.infer<typeof UnresolvedRelationSchema>;
export type MentionResolutionResult = z.infer<typeof MentionResolutionResultSchema>;

/**
 * 純関数の options。procedure 用 schema に無い `affixConfig` はここだけで受け取る。
 * リスト全体の差し替えであり、語の追加ハードコードではない。
 */
export type ResolveMentionsOptions = {
  resolveSpeakerSelfReference?: boolean;
  emitUnresolved?: boolean;
  honorificStrip?: HonorificStripMode;
  affixConfig?: readonly LanguageAffixConfig[];
  /** 話者へ統合してよい knownEntity のラベル。未指定は `DEFAULT_PERSON_LABELS`。 */
  personLabels?: readonly string[];
  /** 共参照・同一性の関係型。未指定は `DEFAULT_COREF_RELATION_TYPES`。 */
  corefRelationTypes?: readonly string[];
};

export type PlainTextGraph = z.infer<typeof PlainTextGraphSchema>;

export type ResolveMentionsInput = {
  extraction: TranscriptExtraction;
  speakers: readonly TranscriptSpeaker[];
  segments: readonly TranscriptSegment[];
  knownEntities?: readonly KnownEntity[];
  overrides?: ResolveMentionsOverrides;
  options?: ResolveMentionsOptions;
  plainTextGraph?: PlainTextGraph;
  speakerNameConflicts?: readonly SpeakerNameConflict[];
};
