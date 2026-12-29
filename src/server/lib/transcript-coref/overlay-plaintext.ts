import { z } from "zod";
import {
  type CompiledAffixConfig,
  type LanguageAffixConfig,
  compileAffixConfig,
  compilePersonLabels,
  isPersonLabel,
} from "./affix-config";
import {
  collapseLongVowels,
  isListedReferringExpression,
  isPartialNameMatch,
  isPluralPronoun,
  normalizeName,
  normalizePronounToken,
  readingEditDistance,
  toNameTokens,
  toReadingKey,
  isHiraganaKey,
} from "./normalize-name";
import { sanitizeReading } from "./sanitize-mention";
import {
  UTTERANCE_EVIDENCE_MATCH_REASONS,
  applyUtteranceEvidence,
  storedUtteranceEvidenceHolds,
} from "./utterance-evidence";
import { knownEntityId, speakerEntityId } from "./resolve-mentions";
import {
  applySpeakerNameGuard,
  evaluateSpeakerNameConflictsSync,
  guardedSpeakerIds,
} from "./speaker-name-guard";
import type {
  KnownEntity,
  Mention,
  MentionResolution,
  PlainTextGraph,
  ResolvedEntity,
  SpeakerNameConflict,
  TranscriptSegment,
  TranscriptSpeaker,
} from "./schema";
import { CorefGraphNodeSchema, CorefGraphRelationshipSchema, PlainTextGraphSchema } from "./schema";

/**
 * 話者 ID から推定した関係だけに付く印。
 * `properties.unconfirmed`（`SPEAKER_UNCONFIRMED_PROPERTY`）の値が `speaker_unconfirmed`。
 * 言及で付けた関係には、このプロパティを付けない。
 * グラフの properties は文字列マップ（`CorefGraphRelationship` と `RelationshipTypeForFrontend`）なので、値も文字列。
 */
export const SPEAKER_UNCONFIRMED_PROPERTY = "unconfirmed";
export const SPEAKER_UNCONFIRMED_ASSIGNMENT = "speaker_unconfirmed";

export const PLAIN_TEXT_OVERLAY_REASONS = [
  "name_match",
  "reading_match",
  "pronoun_resolved",
  "speaker",
  "listener",
  "known_entity",
  SPEAKER_UNCONFIRMED_ASSIGNMENT,
] as const;

export const PlainTextOverlayMappingSchema = z.object({
  plainNodeId: z.string(),
  entityId: z.string(),
  reason: z.enum(PLAIN_TEXT_OVERLAY_REASONS),
  mentionIds: z.array(z.string()),
  segmentIds: z.array(z.string()),
  matchedKey: z.string(),
  reading: z.string().optional(),
  relationIds: z.array(z.string()).optional(),
});

export const PlainTextOverlayCandidateSchema = z.object({
  entityId: z.string(),
  name: z.string(),
  label: z.string(),
  mentionIds: z.array(z.string()),
  segmentIds: z.array(z.string()),
});

export const PlainTextOverlayPendingSchema = z.object({
  plainNodeId: z.string(),
  name: z.string(),
  label: z.string(),
  reason: z.enum([
    "ambiguous_name",
    "ambiguous_reading",
    "ambiguous_pronoun",
    "unresolved_pronoun",
    "reading_near",
  ]),
  candidates: z.array(PlainTextOverlayCandidateSchema),
});

export const PlainTextOverlayUnmatchedSchema = z.object({
  plainNodeId: z.string(),
  name: z.string(),
  label: z.string(),
});

export const PlainTextOverlayWarningSchema = z.object({
  code: z.enum([
    "same_entity_relation",
    "invalid_relation_evidence",
    "reading_estimation_failed",
  ]),
  windowId: z.string(),
  detail: z.string(),
  count: z.number().int().nonnegative(),
  relationIds: z.array(z.string()),
  /** `invalid_relation_evidence` のときだけ付く。件数の合計は count と一致する。 */
  reasons: z
    .array(
      z.object({
        reason: z.enum([
          "missing_segment_id",
          "unknown_segment_id",
          "missing_quote",
          "quote_not_found",
          "ambiguous_short_quote",
        ]),
        count: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

export const PlainTextOverlaySchema = z.object({
  status: z.enum(["ready", "unavailable"]),
  detail: z.string().optional(),
  graph: z.object({
    nodes: z.array(CorefGraphNodeSchema),
    relationships: z.array(CorefGraphRelationshipSchema),
  }),
  mappings: z.array(PlainTextOverlayMappingSchema),
  pending: z.array(PlainTextOverlayPendingSchema),
  unmatched: z.array(PlainTextOverlayUnmatchedSchema),
  warnings: z.array(PlainTextOverlayWarningSchema),
  dedupedRelationIds: z.array(z.string()),
  /** 付け替え前のプレーンテキストグラフ。`plainTextGraph` として再計算に渡せる。 */
  sourceGraph: PlainTextGraphSchema,
});

export type PlainTextOverlayReason = (typeof PLAIN_TEXT_OVERLAY_REASONS)[number];
export type PlainTextOverlay = z.infer<typeof PlainTextOverlaySchema>;

type PlainNode = PlainTextGraph["nodes"][number];
type PlainRelationship = PlainTextGraph["relationships"][number];

type Mapping = z.infer<typeof PlainTextOverlayMappingSchema>;
type Pending = z.infer<typeof PlainTextOverlayPendingSchema>;
type Candidate = z.infer<typeof PlainTextOverlayCandidateSchema>;

type MapDecision = {
  kind: "map";
  entity: ResolvedEntity;
  reason: PlainTextOverlayReason;
  mentionIds: string[];
  segmentIds: string[];
  matchedKey: string;
  reading?: string;
  relationIds?: string[];
  /** 話者 ID から推定した関係。言及で付けた関係は含めない。 */
  unconfirmedRelationIds?: string[];
};

type SplitDecision = {
  kind: "split";
  parts: MapDecision[];
  /** 発話が決まらない関係。空でなければ元のノードを pending のまま残す。 */
  unassignedRelationIds: string[];
};

type Decision = MapDecision | SplitDecision | { kind: "pending"; pending: Pending } | { kind: "unmatched" };

const KNOWN_ENTITY_PREFIX = "entity:known:";

/**
 * プレーンテキスト抽出のノードと関係の端を、文字起こしの解決結果へ重ねる。
 * 一意なときだけ結び、それ以外のノードは残して pending に候補を載せる。
 */
export function overlayPlainTextGraph(args: {
  plainTextGraph: PlainTextGraph;
  entities: readonly ResolvedEntity[];
  mentions: readonly Mention[];
  mentionResolutions: Readonly<Record<string, MentionResolution>>;
  segments: readonly TranscriptSegment[];
  speakers?: readonly TranscriptSpeaker[];
  knownEntities?: readonly KnownEntity[];
  /** 名前から推定した読み。キーはノードの name。再計算では sourceGraph の properties.reading を使う。 */
  estimatedReadings?: Readonly<Record<string, string | null>>;
  /** 抽出へ渡した行頭の印を、ノード名から外す。再計算では sourceGraph が既に外れている。 */
  stripSegmentMarkers?: boolean;
  affixConfig?: readonly LanguageAffixConfig[];
  /** 抽出または再計算で決めた話者名衝突。省略時はこの関数が同期で判定する。 */
  speakerNameConflicts?: readonly SpeakerNameConflict[];
}): PlainTextOverlay {
  const compiled = compileAffixConfig(args.affixConfig);
  const speakerNameConflicts =
    args.speakerNameConflicts ??
    evaluateSpeakerNameConflictsSync({
      speakers: (args.speakers ?? []).map((speaker) => ({
        speakerId: speaker.speakerId,
        displayName: speaker.displayName,
        aliases: speaker.aliases ?? [],
        reading: speaker.reading,
        nameConfirmed: speaker.nameConfirmed,
      })),
      segments: args.segments,
      mentions: args.mentions,
      plainTextGraph: args.plainTextGraph,
      estimatedReadings: args.estimatedReadings,
      affixConfig: args.affixConfig,
    });
  const guarded = guardedSpeakerIds(speakerNameConflicts);
  const speakers = applySpeakerNameGuard(
    (args.speakers ?? []).map((speaker) => ({
      ...speaker,
      aliases: speaker.aliases ?? [],
    })),
    speakerNameConflicts,
  );
  const entities = matchTargets(args.entities, speakers, args.knownEntities ?? [], compiled, guarded);
  const evidence = applyUtteranceEvidence(args.plainTextGraph, args.segments, {
    stripSegmentMarkers: args.stripSegmentMarkers,
  });
  const evidencedGraph = preserveValidatedUtteranceEvidence(
    args.plainTextGraph,
    evidence.graph,
    args.segments,
  );
  const evidenceWarning = remainingEvidenceWarning(evidence.warning, evidencedGraph);
  const plainTextGraph = withNodeReadings(
    evidencedGraph,
    args.mentions,
    args.estimatedReadings ?? {},
    compiled,
  );
  const decisions = new Map<string, Decision>();
  const mappings: Mapping[] = [];
  const pending: Pending[] = [];
  const unmatched: z.infer<typeof PlainTextOverlayUnmatchedSchema>[] = [];

  for (const node of plainTextGraph.nodes) {
    const decision = decideNode(node, {
      entities,
      mentions: args.mentions,
      resolutions: args.mentionResolutions,
      segments: args.segments,
      compiled,
    });
    decisions.set(node.id, decision);
    if (decision.kind === "map") {
      mappings.push(mappingFrom(node.id, decision));
    } else if (decision.kind === "pending") {
      pending.push(decision.pending);
    } else {
      unmatched.push({ plainNodeId: node.id, name: node.name, label: nodeLabel(node) });
    }
  }

  applyPronounSplits(plainTextGraph, decisions, mappings, pending, {
    entities,
    mentions: args.mentions,
    resolutions: args.mentionResolutions,
    segments: args.segments,
    compiled,
  });

  const graphNodes = buildNodes(plainTextGraph.nodes, decisions, mappings);
  const linked = linkRelations(plainTextGraph.relationships, decisions);
  return {
    status: "ready",
    graph: { nodes: graphNodes, relationships: linked.relationships },
    mappings,
    pending,
    unmatched,
    warnings: [...linked.warnings, ...(evidenceWarning ? [evidenceWarning] : [])],
    dedupedRelationIds: linked.dedupedRelationIds,
    sourceGraph: copyPlainTextGraph(plainTextGraph),
  };
}

export function unavailablePlainTextOverlay(detail: string): PlainTextOverlay {
  return {
    status: "unavailable",
    detail,
    graph: { nodes: [], relationships: [] },
    mappings: [],
    pending: [],
    unmatched: [],
    warnings: [],
    dedupedRelationIds: [],
    sourceGraph: { nodes: [], relationships: [] },
  };
}

function copyPlainTextGraph(graph: PlainTextGraph): PlainTextGraph {
  return {
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      ...(node.label !== undefined ? { label: node.label } : {}),
      ...(node.type !== undefined ? { type: node.type } : {}),
      ...(node.properties !== undefined ? { properties: { ...node.properties } } : {}),
    })),
    relationships: graph.relationships.map((relation) => ({
      id: relation.id,
      type: relation.type,
      sourceId: relation.sourceId,
      targetId: relation.targetId,
      ...(relation.properties !== undefined ? { properties: { ...relation.properties } } : {}),
    })),
  };
}

function mappingFrom(plainNodeId: string, decision: MapDecision): Mapping {
  return {
    plainNodeId,
    entityId: decision.entity.entityId,
    reason: decision.reason,
    mentionIds: decision.mentionIds,
    segmentIds: decision.segmentIds,
    matchedKey: decision.matchedKey,
    ...(decision.reading ? { reading: decision.reading } : {}),
    ...(decision.relationIds && decision.relationIds.length > 0
      ? { relationIds: decision.relationIds }
      : {}),
  };
}

function withNodeReadings(
  graph: PlainTextGraph,
  mentions: readonly Mention[],
  estimated: Readonly<Record<string, string | null>>,
  compiled: CompiledAffixConfig,
): PlainTextGraph {
  const personLabels = compilePersonLabels();
  return {
    nodes: graph.nodes.map((node) => {
      const reading =
        propertyReading(node) ??
        mentionReading(node, mentions, compiled) ??
        (isPersonLike(node, personLabels) ? sanitizeReading(estimated[node.name]) : null);
      if (!reading) return node;
      return { ...node, properties: { ...(node.properties ?? {}), reading } };
    }),
    relationships: graph.relationships.map((relation) => ({
      ...relation,
      ...(relation.properties ? { properties: { ...relation.properties } } : {}),
    })),
  };
}

function propertyReading(node: PlainNode): string | null {
  const raw = node.properties?.reading;
  return typeof raw === "string" ? sanitizeReading(raw) : null;
}

function mentionReading(
  node: PlainNode,
  mentions: readonly Mention[],
  compiled: CompiledAffixConfig,
): string | null {
  const nameKey = normalizeName(node.name, compiled).key;
  if (nameKey.length < 2) return null;
  const folded = new Map<string, string>();
  for (const mention of mentions) {
    const surfaceKey = normalizeName(mention.surface, compiled).key;
    const formKey = mention.normalizedForm ? normalizeName(mention.normalizedForm, compiled).key : "";
    if (surfaceKey !== nameKey && formKey !== nameKey) continue;
    const reading = sanitizeReading(mention.reading);
    const key = reading ? readingKeyOf(reading, compiled) : null;
    if (reading && key) folded.set(key, reading);
  }
  if (folded.size !== 1) return null;
  return [...folded.values()][0] ?? null;
}

function isPersonLike(node: PlainNode, personLabels: ReadonlySet<string>): boolean {
  const label = node.label ?? node.type;
  if (!label) return true;
  return isPersonLabel(label, personLabels);
}

function resolveReading(
  node: PlainNode,
  entities: readonly ResolvedEntity[],
  compiled: CompiledAffixConfig,
):
  | { kind: "map"; entity: ResolvedEntity; matchedKey: string; reading: string }
  | { kind: "pending"; reason: "ambiguous_reading" | "reading_near"; entities: ResolvedEntity[] }
  | { kind: "none" } {
  const raw = propertyReading(node) ?? (readingKeyOf(node.name, compiled) ? node.name : null);
  if (!raw) return { kind: "none" };
  const full = readingKeyOf(raw, compiled);
  if (!full) return { kind: "none" };
  const exact: ResolvedEntity[] = [];
  const parts: ResolvedEntity[] = [];
  const near: ResolvedEntity[] = [];
  for (const entity of entities) {
    const keys = entityReadingProfiles(entity, compiled);
    if (keys.fulls.includes(full)) {
      exact.push(entity);
      continue;
    }
    if (!readingLabelsCompatible(node, entity)) continue;
    if (keys.parts.includes(full) || keys.fulls.some((key) => isReadingAffix(full, key))) {
      parts.push(entity);
      continue;
    }
    if (full.length >= 3 && keys.fulls.some((key) => key.length >= 3 && readingEditDistance(full, key) === 1)) {
      near.push(entity);
    }
  }
  const reading = propertyReading(node) ?? raw;
  if (exact.length === 1 && exact[0]) {
    return { kind: "map", entity: exact[0], matchedKey: full, reading };
  }
  if (exact.length > 1) return { kind: "pending", reason: "ambiguous_reading", entities: exact };
  if (parts.length === 1 && parts[0]) {
    return { kind: "map", entity: parts[0], matchedKey: full, reading };
  }
  if (parts.length > 1) return { kind: "pending", reason: "ambiguous_reading", entities: parts };
  if (near.length > 0) return { kind: "pending", reason: "reading_near", entities: near };
  return { kind: "none" };
}

function entityReadingProfiles(
  entity: ResolvedEntity,
  compiled: CompiledAffixConfig,
): { fulls: string[]; parts: string[] } {
  const fulls: string[] = [];
  const parts: string[] = [];
  for (const raw of [entity.reading ?? "", entity.name, ...entity.aliases]) {
    const full = readingKeyOf(raw, compiled);
    if (full) fulls.push(full);
    const named = normalizeName(raw, compiled);
    for (const token of toNameTokens(named.display)) {
      const part = collapseLongVowels(token);
      if (part.length >= 2 && isHiraganaKey(part) && part !== full) parts.push(part);
    }
  }
  return { fulls: unique(fulls), parts: unique(parts) };
}

function isReadingAffix(part: string, full: string): boolean {
  if (part.length < 2 || full.length < part.length + 2) return false;
  return full.startsWith(part) || full.endsWith(part);
}

/** 読みの前方一致は同じ型のノード同士に限る。Person と Place / Organization は結ばない。 */
function readingLabelsCompatible(node: PlainNode, entity: ResolvedEntity): boolean {
  const nodeType = (node.label ?? node.type)?.normalize("NFKC").trim().toLowerCase() ?? "";
  const entityType = entity.label.normalize("NFKC").trim().toLowerCase();
  if (nodeType.length === 0 || entityType.length === 0) return true;
  return nodeType === entityType;
}

/**
 * 再計算で、すでに照合済みの発話根拠と evidenceReasons を落とさない。
 * 照合済み quote は指定 segment へそのまま当たるため、付け替え理由が消える。
 * 印を外した記録は、再照合で quote から印が消えていても残す。
 * 複数発話の連結引用は、再照合が外れても保存済み位置がまだ有効なら残す。
 */
function preserveValidatedUtteranceEvidence(
  input: PlainTextGraph,
  evidenced: PlainTextGraph,
  segments: readonly TranscriptSegment[],
): PlainTextGraph {
  const previous = new Map(input.relationships.map((relation) => [relation.id, relation.properties ?? {}]));
  return {
    nodes: evidenced.nodes,
    relationships: evidenced.relationships.map((relation) => {
      const before = previous.get(relation.id);
      if (!before) return relation;
      const current = relation.properties ?? {};
      const kept = restoredEvidenceProperties(before, current, segments);
      if (!kept) return relation;
      return { ...relation, properties: kept };
    }),
  };
}

function restoredEvidenceProperties(
  before: Record<string, unknown>,
  current: Record<string, unknown>,
  segments: readonly TranscriptSegment[],
): Record<string, unknown> | null {
  const previousSegmentId = stringEvidenceProperty(before.segmentId) ?? stringEvidenceProperty(before.segment_id);
  const previousQuote = typeof before.quote === "string" ? before.quote.trim() : "";
  const previousStartMs = finiteEvidenceMs(before.startMs ?? before.start_ms);
  const previousReasons = stringEvidenceProperty(before.evidenceReasons);
  const currentSegmentId = stringEvidenceProperty(current.segmentId);
  const currentQuote = typeof current.quote === "string" ? current.quote.trim() : "";

  if (currentSegmentId && currentQuote.length > 0) {
    if (!previousReasons) return null;
    const currentReasons = stringEvidenceProperty(current.evidenceReasons);
    if (!currentReasons) return { ...current, evidenceReasons: previousReasons };
    const merged = mergeEvidenceReasons(previousReasons, currentReasons);
    if (merged === currentReasons) return null;
    return { ...current, evidenceReasons: merged };
  }

  if (!previousSegmentId || previousQuote.length === 0 || previousStartMs === null) return null;
  if (!storedUtteranceEvidenceHolds(segments, previousSegmentId, previousQuote, previousStartMs)) return null;
  return {
    ...current,
    segmentId: previousSegmentId,
    quote: previousQuote,
    startMs: previousStartMs,
    ...(previousReasons ? { evidenceReasons: previousReasons } : {}),
  };
}

function mergeEvidenceReasons(previous: string, current: string): string {
  const present = new Set(
    [...previous.split(","), ...current.split(",")]
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
  const ordered: string[] = UTTERANCE_EVIDENCE_MATCH_REASONS.filter((reason) => present.has(reason));
  for (const reason of present) {
    if (!ordered.includes(reason)) ordered.push(reason);
  }
  return ordered.join(",");
}

function stringEvidenceProperty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteEvidenceMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function remainingEvidenceWarning(
  warning: PlainTextOverlay["warnings"][number] | undefined,
  graph: PlainTextGraph,
): PlainTextOverlay["warnings"][number] | undefined {
  if (!warning) return undefined;
  const kept = new Set(
    graph.relationships
      .filter((relation) => {
        const properties = relation.properties ?? {};
        return typeof properties.segmentId === "string" && typeof properties.quote === "string";
      })
      .map((relation) => relation.id),
  );
  const relationIds = warning.relationIds.filter((id) => !kept.has(id));
  if (relationIds.length === 0) return undefined;
  if (relationIds.length === warning.relationIds.length) return warning;
  return {
    ...warning,
    count: relationIds.length,
    relationIds,
    detail: `${relationIds.length} relations have no validated utterance position`,
  };
}

function applyPronounSplits(
  graph: PlainTextGraph,
  decisions: Map<string, Decision>,
  mappings: Mapping[],
  pending: Pending[],
  ctx: {
    entities: readonly ResolvedEntity[];
    mentions: readonly Mention[];
    resolutions: Readonly<Record<string, MentionResolution>>;
    segments: readonly TranscriptSegment[];
    compiled: CompiledAffixConfig;
  },
): void {
  for (const node of graph.nodes) {
    const decision = decisions.get(node.id);
    if (decision?.kind !== "pending") continue;
    if (
      decision.pending.reason !== "ambiguous_pronoun" &&
      decision.pending.reason !== "unresolved_pronoun"
    ) {
      continue;
    }
    if (!isListedReferringExpression(node.name, ctx.compiled)) continue;
    const split = splitPronounNode(node, graph.relationships, ctx);
    if (!split || split.parts.length === 0) continue;
    if (split.unassignedRelationIds.length === 0) {
      const index = pending.findIndex((item) => item.plainNodeId === node.id);
      if (index >= 0) pending.splice(index, 1);
      if (split.parts.length === 1) {
        const only = split.parts[0];
        if (!only) continue;
        decisions.set(node.id, only);
        mappings.push(mappingFrom(node.id, only));
        continue;
      }
    }
    decisions.set(node.id, {
      kind: "split",
      parts: split.parts,
      unassignedRelationIds: split.unassignedRelationIds,
    });
    for (const part of split.parts) mappings.push(mappingFrom(node.id, part));
  }
}

type PronounSplitContext = {
  entities: readonly ResolvedEntity[];
  mentions: readonly Mention[];
  resolutions: Readonly<Record<string, MentionResolution>>;
  segments: readonly TranscriptSegment[];
  compiled: CompiledAffixConfig;
};

type PronounRelationGroup = {
  entityId: string;
  relationIds: string[];
  mentions: Mention[];
  segmentIds: string[];
  unconfirmed: boolean;
};

function splitPronounNode(
  node: PlainNode,
  relationships: readonly PlainRelationship[],
  ctx: PronounSplitContext,
): { parts: MapDecision[]; unassignedRelationIds: string[] } | null {
  const touching = relationships.filter(
    (relation) => relation.sourceId === node.id || relation.targetId === node.id,
  );
  if (touching.length === 0) return null;
  const token = normalizePronounToken(node.name);
  const grouped = new Map<string, PronounRelationGroup>();
  const unassignedRelationIds: string[] = [];
  for (const relation of touching) {
    const assigned = assignPronounRelation(relation, token, ctx);
    if (!assigned) {
      unassignedRelationIds.push(relation.id);
      continue;
    }
    const key = `${assigned.unconfirmed ? "1" : "0"}\u0000${assigned.entityId}`;
    const group = grouped.get(key) ?? {
      entityId: assigned.entityId,
      relationIds: [],
      mentions: [],
      segmentIds: [],
      unconfirmed: assigned.unconfirmed,
    };
    group.relationIds.push(relation.id);
    if (assigned.segmentId) group.segmentIds.push(assigned.segmentId);
    for (const mention of assigned.mentions) {
      if (!group.mentions.some((item) => item.mentionId === mention.mentionId)) group.mentions.push(mention);
    }
    grouped.set(key, group);
  }
  const parts: MapDecision[] = [];
  for (const group of grouped.values()) {
    const entity = ctx.entities.find((item) => item.entityId === group.entityId);
    const sample = group.mentions[0];
    if (!entity || (!group.unconfirmed && !sample)) {
      unassignedRelationIds.push(...group.relationIds);
      continue;
    }
    const mentionIds = group.mentions.map((mention) => mention.mentionId);
    const segmentIds = unique(
      group.unconfirmed ? group.segmentIds : group.mentions.map((mention) => mention.segmentId),
    );
    if (group.unconfirmed) {
      parts.push({
        kind: "map",
        entity,
        reason: SPEAKER_UNCONFIRMED_ASSIGNMENT,
        mentionIds,
        segmentIds,
        matchedKey: token,
        relationIds: group.relationIds,
        unconfirmedRelationIds: group.relationIds,
      });
      continue;
    }
    if (!sample) {
      unassignedRelationIds.push(...group.relationIds);
      continue;
    }
    parts.push({
      kind: "map",
      entity,
      reason: pronounReason(sample, group.entityId, ctx.compiled),
      mentionIds,
      segmentIds,
      matchedKey: token,
      relationIds: group.relationIds,
    });
  }
  return parts.length > 0 ? { parts, unassignedRelationIds } : null;
}

/**
 * 同じ表記の言及が一つに解決するときは、その実体を優先する。
 * 言及が無く、ノードがはっきりした単数の一人称で、発話の話者実体が一つに決まるときだけ話者 ID へ推定する。
 */
function assignPronounRelation(
  relation: PlainRelationship,
  token: string,
  ctx: PronounSplitContext,
): { entityId: string; mentions: Mention[]; segmentId?: string; unconfirmed: boolean } | null {
  const segmentId = segmentIdForRelation(relation, ctx.segments);
  const mentions = segmentId
    ? ctx.mentions.filter(
        (mention) => mention.segmentId === segmentId && normalizePronounToken(mention.surface) === token,
      )
    : [];
  if (mentions.length > 0) {
    const entityIds = unique(
      mentions
        .map((mention) => resolvedEntityId(ctx.resolutions[mention.mentionId]))
        .filter((entityId): entityId is string => entityId !== null),
    );
    const entityId = entityIds.length === 1 ? entityIds[0] : undefined;
    if (!segmentId || !entityId || !ctx.entities.some((item) => item.entityId === entityId)) return null;
    return { entityId, mentions, segmentId, unconfirmed: false };
  }
  if (!segmentId || !isClearSingularFirstPerson(token, ctx.compiled)) return null;
  const segment = ctx.segments.find((item) => item.segmentId === segmentId);
  const speakerId = segment?.speakerId.trim() ?? "";
  if (speakerId.length === 0) return null;
  const entity = speakerEntityFor(speakerId, ctx.entities);
  if (!entity) return null;
  return { entityId: entity.entityId, mentions: [], segmentId, unconfirmed: true };
}

function isClearSingularFirstPerson(token: string, compiled: CompiledAffixConfig): boolean {
  if (!compiled.singularFirstPerson.has(token)) return false;
  if (isPluralPronoun({ surface: token }, "first", compiled)) return false;
  if (
    compiled.secondPerson.has(token) ||
    compiled.pluralSecondPerson.has(token) ||
    compiled.thirdPerson.has(token) ||
    compiled.deixis.has(token)
  ) {
    return false;
  }
  for (const suffix of compiled.pluralSuffixes) {
    if (suffix.length === 0 || token.length <= suffix.length || !token.endsWith(suffix)) continue;
    const stem = token.slice(0, token.length - suffix.length);
    if (compiled.firstPerson.has(stem) || compiled.singularFirstPerson.has(stem)) return false;
  }
  return true;
}

function speakerEntityFor(speakerId: string, entities: readonly ResolvedEntity[]): ResolvedEntity | null {
  const canonicalId = speakerEntityId(speakerId);
  const matched = entities.filter(
    (entity) => entity.speakerIds.includes(speakerId) || entity.entityId === canonicalId,
  );
  const entityIds = unique(matched.map((entity) => entity.entityId));
  if (entityIds.length !== 1) return null;
  return matched.find((entity) => entity.entityId === entityIds[0]) ?? null;
}

function segmentIdForRelation(
  relation: PlainRelationship,
  segments: readonly TranscriptSegment[],
): string | undefined {
  const properties = relation.properties ?? {};
  const rawId = properties.segmentId ?? properties.segment_id;
  if (typeof rawId === "string" && segments.some((segment) => segment.segmentId === rawId)) {
    return rawId;
  }
  const start = finiteNumber(properties.startMs ?? properties.start_ms);
  if (start !== undefined) {
    const hits = segments.filter((segment) => segment.startMs <= start && start <= segment.endMs);
    if (hits.length === 1) return hits[0]?.segmentId;
  }
  const quote = typeof properties.quote === "string" ? properties.quote.trim() : "";
  if (quote.length >= 2) {
    const hits = segments.filter((segment) => segment.text.includes(quote));
    if (hits.length === 1) return hits[0]?.segmentId;
  }
  return undefined;
}

function finiteNumber(value: unknown): number | undefined {
  const number =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : undefined;
}

function decideNode(
  node: PlainNode,
  ctx: {
    entities: readonly ResolvedEntity[];
    mentions: readonly Mention[];
    resolutions: Readonly<Record<string, MentionResolution>>;
    segments: readonly TranscriptSegment[];
    compiled: CompiledAffixConfig;
  },
): Decision {
  if (isListedReferringExpression(node.name, ctx.compiled)) {
    return decidePronoun(node, ctx);
  }
  return decideName(node, ctx);
}

function decideName(
  node: PlainNode,
  ctx: {
    entities: readonly ResolvedEntity[];
    mentions: readonly Mention[];
    resolutions: Readonly<Record<string, MentionResolution>>;
    compiled: CompiledAffixConfig;
  },
): Decision {
  const { entities, compiled } = ctx;
  const nameKey = normalizeName(node.name, compiled).key;
  const readingKey = readingKeyOf(node.name, compiled);
  const exactName = nameKey.length >= 2 ? entitiesMatchingName(entities, nameKey, compiled) : [];
  if (exactName.length === 1) {
    const entity = exactName[0];
    if (!entity) return { kind: "unmatched" };
    const support = supportingMentions(entity, nameKey, readingKey, ctx);
    return {
      kind: "map",
      entity,
      reason: "name_match",
      mentionIds: support.mentionIds,
      segmentIds: support.segmentIds,
      matchedKey: nameKey,
      reading: propertyReading(node) ?? undefined,
    };
  }
  if (exactName.length > 1) {
    return {
      kind: "pending",
      pending: pendingFromEntities(node, "ambiguous_name", exactName),
    };
  }
  const reading = resolveReading(node, entities, compiled);
  if (reading.kind === "map") {
    const support = supportingMentions(reading.entity, nameKey, reading.matchedKey, ctx);
    return {
      kind: "map",
      entity: reading.entity,
      reason: "reading_match",
      mentionIds: support.mentionIds,
      segmentIds: support.segmentIds,
      matchedKey: reading.matchedKey,
      reading: reading.reading,
    };
  }
  if (reading.kind === "pending") {
    return {
      kind: "pending",
      pending: pendingFromEntities(node, reading.reason, reading.entities),
    };
  }
  const partial = nameKey.length >= 2 ? entitiesPartialName(entities, nameKey, compiled) : [];
  if (partial.length === 1) {
    const entity = partial[0];
    if (!entity) return { kind: "unmatched" };
    const support = supportingMentions(entity, nameKey, readingKey, ctx);
    return {
      kind: "map",
      entity,
      reason: "name_match",
      mentionIds: support.mentionIds,
      segmentIds: support.segmentIds,
      matchedKey: nameKey,
      reading: propertyReading(node) ?? undefined,
    };
  }
  if (partial.length > 1) {
    return {
      kind: "pending",
      pending: pendingFromEntities(node, "ambiguous_name", partial),
    };
  }
  return { kind: "unmatched" };
}

function decidePronoun(
  node: PlainNode,
  ctx: {
    entities: readonly ResolvedEntity[];
    mentions: readonly Mention[];
    resolutions: Readonly<Record<string, MentionResolution>>;
    segments: readonly TranscriptSegment[];
    compiled: CompiledAffixConfig;
  },
): Decision {
  const token = normalizePronounToken(node.name);
  const pool = pronounMentions(node, token, ctx);
  const byEntity = new Map<string, Mention[]>();
  for (const mention of pool) {
    const entityId = resolvedEntityId(ctx.resolutions[mention.mentionId]);
    if (!entityId) continue;
    const list = byEntity.get(entityId) ?? [];
    list.push(mention);
    byEntity.set(entityId, list);
  }
  if (byEntity.size === 1) {
    const entityId = [...byEntity.keys()][0];
    const mentions = entityId ? byEntity.get(entityId) : undefined;
    const entity = entityId ? ctx.entities.find((item) => item.entityId === entityId) : undefined;
    const sample = mentions?.[0];
    if (entity && entityId && sample && mentions) {
      return {
        kind: "map",
        entity,
        reason: pronounReason(sample, entityId, ctx.compiled),
        mentionIds: mentions.map((mention) => mention.mentionId),
        segmentIds: unique(mentions.map((mention) => mention.segmentId)),
        matchedKey: token,
      };
    }
  }
  if (byEntity.size > 1) {
    return {
      kind: "pending",
      pending: {
        plainNodeId: node.id,
        name: node.name,
        label: nodeLabel(node),
        reason: "ambiguous_pronoun",
        candidates: [...byEntity.entries()]
          .sort((a, b) => compareText(a[0], b[0]))
          .map(([entityId, mentions]) => candidateFrom(entityId, mentions, ctx.entities)),
      },
    };
  }
  const hinted = unresolvedCandidates(pool, ctx);
  return {
    kind: "pending",
    pending: {
      plainNodeId: node.id,
      name: node.name,
      label: nodeLabel(node),
      reason: "unresolved_pronoun",
      candidates: hinted,
    },
  };
}

function pronounMentions(
  node: PlainNode,
  token: string,
  ctx: {
    mentions: readonly Mention[];
    segments: readonly TranscriptSegment[];
  },
): Mention[] {
  const matches = ctx.mentions.filter(
    (mention) => normalizePronounToken(mention.surface) === token,
  );
  const hinted = hintedSegmentId(node, ctx.segments);
  if (hinted) {
    const narrowed = matches.filter((mention) => mention.segmentId === hinted);
    if (narrowed.length > 0) return narrowed;
  }
  const segmentIds = unique(matches.map((mention) => mention.segmentId));
  if (segmentIds.length === 1) return matches;
  return matches;
}

function hintedSegmentId(node: PlainNode, segments: readonly TranscriptSegment[]): string | undefined {
  const properties = node.properties ?? {};
  const rawId = properties.segmentId ?? properties.segment_id;
  if (typeof rawId === "string" && segments.some((segment) => segment.segmentId === rawId)) {
    return rawId;
  }
  const rawStart = properties.startMs ?? properties.start_ms;
  const start =
    typeof rawStart === "number"
      ? rawStart
      : typeof rawStart === "string" && rawStart.trim() !== ""
        ? Number(rawStart)
        : Number.NaN;
  if (!Number.isFinite(start)) return undefined;
  return segments.find((segment) => segment.startMs <= start && start <= segment.endMs)?.segmentId;
}

function resolvedEntityId(resolution: MentionResolution | undefined): string | null {
  if (!resolution || resolution.status !== "resolved" || !resolution.entityId) return null;
  return resolution.entityId;
}

function unresolvedCandidates(
  mentions: readonly Mention[],
  ctx: {
    entities: readonly ResolvedEntity[];
    resolutions: Readonly<Record<string, MentionResolution>>;
  },
): Candidate[] {
  const byEntity = new Map<string, Mention[]>();
  for (const mention of mentions) {
    const resolution = ctx.resolutions[mention.mentionId];
    for (const candidate of resolution?.candidates ?? []) {
      const list = byEntity.get(candidate.entityId) ?? [];
      list.push(mention);
      byEntity.set(candidate.entityId, list);
    }
  }
  return [...byEntity.entries()]
    .sort((a, b) => compareText(a[0], b[0]))
    .map(([entityId, group]) => candidateFrom(entityId, group, ctx.entities));
}

function pronounReason(
  mention: Mention,
  entityId: string,
  compiled: CompiledAffixConfig,
): PlainTextOverlayReason {
  const token = normalizePronounToken(mention.surface);
  if (mention.kind === "pronoun_1st" || compiled.firstPerson.has(token)) return "speaker";
  if (mention.kind === "pronoun_2nd" || compiled.secondPerson.has(token)) return "listener";
  if (entityId.startsWith(KNOWN_ENTITY_PREFIX)) return "known_entity";
  return "pronoun_resolved";
}

function supportingMentions(
  entity: ResolvedEntity,
  nameKey: string,
  readingKey: string | null,
  ctx: {
    mentions: readonly Mention[];
    resolutions: Readonly<Record<string, MentionResolution>>;
    compiled: CompiledAffixConfig;
  },
): { mentionIds: string[]; segmentIds: string[] } {
  const mentions = ctx.mentions.filter((mention) => {
    const resolution = ctx.resolutions[mention.mentionId];
    if (!resolution || resolution.status !== "resolved" || resolution.entityId !== entity.entityId) {
      return false;
    }
    const forms = [mention.surface, mention.normalizedForm ?? "", mention.reading ?? ""];
    return forms.some((form) => {
      if (form.trim().length === 0) return false;
      if (nameKey.length >= 2 && normalizeName(form, ctx.compiled).key === nameKey) return true;
      return readingKey !== null && readingKeyOf(form, ctx.compiled) === readingKey;
    });
  });
  return {
    mentionIds: mentions.map((mention) => mention.mentionId),
    segmentIds: unique(mentions.map((mention) => mention.segmentId)),
  };
}

function entitiesMatchingName(
  entities: readonly ResolvedEntity[],
  key: string,
  compiled: CompiledAffixConfig,
): ResolvedEntity[] {
  return entities.filter((entity) => entityNameKeys(entity, compiled).includes(key));
}

function entitiesPartialName(
  entities: readonly ResolvedEntity[],
  key: string,
  compiled: CompiledAffixConfig,
): ResolvedEntity[] {
  return entities.filter((entity) => {
    const keys = entityNameKeys(entity, compiled);
    const tokens = entityNameTokens(entity, compiled);
    return keys.some((entityKey) => isPartialNameMatch(key, entityKey, tokens));
  });
}

function entityNameKeys(entity: ResolvedEntity, compiled: CompiledAffixConfig): string[] {
  return unique(
    [entity.name, ...entity.aliases]
      .map((name) => normalizeName(name, compiled).key)
      .filter((key) => key.length >= 2),
  );
}

function entityReadingKeys(entity: ResolvedEntity, compiled: CompiledAffixConfig): string[] {
  const raw = [entity.reading ?? "", entity.name, ...entity.aliases];
  return unique(
    raw
      .map((name) => readingKeyOf(name, compiled))
      .filter((key): key is string => key !== null),
  );
}

function entityNameTokens(entity: ResolvedEntity, compiled: CompiledAffixConfig): string[] {
  return unique(
    [entity.name, ...entity.aliases].flatMap((name) =>
      toNameTokens(normalizeName(name, compiled).display),
    ),
  );
}

function readingKeyOf(raw: string, compiled: CompiledAffixConfig): string | null {
  if (raw.trim().length === 0) return null;
  const key = toReadingKey(raw, compiled);
  if (key.length < 2 || !isHiraganaKey(key)) return null;
  return key;
}

function pendingFromEntities(
  node: PlainNode,
  reason: Pending["reason"],
  entities: readonly ResolvedEntity[],
): Pending {
  return {
    plainNodeId: node.id,
    name: node.name,
    label: nodeLabel(node),
    reason,
    candidates: [...entities]
      .sort((a, b) => compareText(a.entityId, b.entityId))
      .map((entity) => ({
        entityId: entity.entityId,
        name: entity.name,
        label: entity.label,
        mentionIds: [],
        segmentIds: [],
      })),
  };
}

function candidateFrom(
  entityId: string,
  mentions: readonly Mention[],
  entities: readonly ResolvedEntity[],
): Candidate {
  const entity = entities.find((item) => item.entityId === entityId);
  return {
    entityId,
    name: entity?.name ?? entityId,
    label: entity?.label ?? "",
    mentionIds: mentions.map((mention) => mention.mentionId),
    segmentIds: unique(mentions.map((mention) => mention.segmentId)),
  };
}

function buildNodes(
  nodes: readonly PlainNode[],
  decisions: ReadonlyMap<string, Decision>,
  mappings: readonly Mapping[],
): PlainTextOverlay["graph"]["nodes"] {
  const emitted = new Set<string>();
  const result: PlainTextOverlay["graph"]["nodes"] = [];
  for (const node of nodes) {
    const decision = decisions.get(node.id);
    if (decision?.kind === "split") {
      for (const part of decision.parts) {
        if (emitted.has(part.entity.entityId)) continue;
        emitted.add(part.entity.entityId);
        result.push(mappedNode(part.entity, mappings));
      }
      if (decision.unassignedRelationIds.length === 0) continue;
    }
    if (decision?.kind === "map") {
      if (emitted.has(decision.entity.entityId)) continue;
      emitted.add(decision.entity.entityId);
      result.push(mappedNode(decision.entity, mappings));
      continue;
    }
    const id = emitted.has(node.id) ? `plain:${node.id}` : node.id;
    emitted.add(id);
    result.push({
      id,
      name: node.name,
      label: nodeLabel(node),
      properties: stringProperties(node.properties),
    });
  }
  return result;
}

function mappedNode(
  entity: ResolvedEntity,
  mappings: readonly Mapping[],
): PlainTextOverlay["graph"]["nodes"][number] {
  const related = mappings.filter((mapping) => mapping.entityId === entity.entityId);
  const properties: Record<string, string> = {
    plain_node_ids: JSON.stringify(related.map((mapping) => mapping.plainNodeId)),
    mention_ids: JSON.stringify(unique(related.flatMap((mapping) => mapping.mentionIds))),
    segment_ids: JSON.stringify(unique(related.flatMap((mapping) => mapping.segmentIds))),
    reasons: JSON.stringify(unique(related.map((mapping) => mapping.reason))),
  };
  const reading = related.find((mapping) => mapping.reading)?.reading ?? entity.reading;
  if (reading) properties.reading = reading;
  return {
    id: entity.entityId,
    name: entity.name,
    label: entity.label,
    properties,
  };
}

function linkRelations(
  relationships: readonly PlainRelationship[],
  decisions: ReadonlyMap<string, Decision>,
): {
  relationships: PlainTextOverlay["graph"]["relationships"];
  warnings: PlainTextOverlay["warnings"];
  dedupedRelationIds: string[];
} {
  const kept: PlainTextOverlay["graph"]["relationships"] = [];
  const seen = new Set<string>();
  const selfIds: string[] = [];
  const dedupedRelationIds: string[] = [];
  const unconfirmed = unconfirmedRelationIds(decisions);
  const ordered = [...relationships].sort((a, b) => compareText(a.id, b.id));
  for (const relation of ordered) {
    const sourceId = endpointId(relation.sourceId, relation.id, decisions);
    const targetId = endpointId(relation.targetId, relation.id, decisions);
    if (sourceId === targetId) {
      selfIds.push(relation.id);
      continue;
    }
    const key = `${relation.type}\u0000${sourceId}\u0000${targetId}`;
    if (seen.has(key)) {
      dedupedRelationIds.push(relation.id);
      continue;
    }
    seen.add(key);
    const properties = stringProperties(relation.properties);
    if (unconfirmed.has(relation.id)) properties[SPEAKER_UNCONFIRMED_PROPERTY] = SPEAKER_UNCONFIRMED_ASSIGNMENT;
    kept.push({
      id: relation.id,
      type: relation.type,
      sourceId,
      targetId,
      properties,
    });
  }
  const warnings =
    selfIds.length === 0
      ? []
      : [
          {
            code: "same_entity_relation" as const,
            windowId: "",
            detail: `${selfIds.length} relations joined the same entity and were dropped`,
            count: selfIds.length,
            relationIds: selfIds,
          },
        ];
  return { relationships: kept, warnings, dedupedRelationIds };
}

function unconfirmedRelationIds(decisions: ReadonlyMap<string, Decision>): Set<string> {
  const ids = new Set<string>();
  for (const decision of decisions.values()) {
    if (decision.kind === "map") {
      for (const id of decision.unconfirmedRelationIds ?? []) ids.add(id);
    } else if (decision.kind === "split") {
      for (const part of decision.parts) {
        for (const id of part.unconfirmedRelationIds ?? []) ids.add(id);
      }
    }
  }
  return ids;
}

function endpointId(
  nodeId: string,
  relationId: string,
  decisions: ReadonlyMap<string, Decision>,
): string {
  const decision = decisions.get(nodeId);
  if (decision?.kind === "map") return decision.entity.entityId;
  if (decision?.kind === "split") {
    const part = decision.parts.find((item) => item.relationIds?.includes(relationId));
    if (part) return part.entity.entityId;
  }
  return nodeId;
}

function nodeLabel(node: PlainNode): string {
  return node.label ?? node.type ?? "Entity";
}

function stringProperties(
  properties: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  if (!properties) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === "string") result[key] = value;
    else if (value !== undefined) result[key] = JSON.stringify(value);
  }
  return result;
}

function matchTargets(
  resolved: readonly ResolvedEntity[],
  speakers: readonly TranscriptSpeaker[],
  knownEntities: readonly KnownEntity[],
  compiled: CompiledAffixConfig,
  guarded: ReadonlySet<string>,
): ResolvedEntity[] {
  const byId = new Map<string, ResolvedEntity>();
  const speakerKeys = new Map<string, Set<string>>();
  for (const speaker of speakers) {
    const entity = speakerEntity(speaker, compiled, guarded.has(speaker.speakerId));
    byId.set(entity.entityId, entity);
    speakerKeys.set(
      entity.entityId,
      guarded.has(speaker.speakerId)
        ? new Set()
        : new Set([...entityNameKeys(entity, compiled), ...entityReadingKeys(entity, compiled)]),
    );
  }
  const personLabels = compilePersonLabels();
  for (const known of knownEntities) {
    const form = normalizeName(known.name, compiled);
    if (form.key.length === 0) continue;
    const entity = knownEntity(known, form.key, compiled);
    const keys = new Set([...entityNameKeys(entity, compiled), ...entityReadingKeys(entity, compiled)]);
    if (isPersonLabel(known.label, personLabels)) {
      const hits = [...speakerKeys.entries()].filter(([, speakerKeySet]) => {
        for (const key of keys) {
          if (speakerKeySet.has(key)) return true;
        }
        return false;
      });
      if (hits.length === 1) continue;
    }
    byId.set(entity.entityId, entity);
  }
  for (const entity of resolved) {
    const previous = byId.get(entity.entityId);
    const speakerId = entity.speakerIds[0] ?? speakerIdFromEntity(entity.entityId);
    if (speakerId && guarded.has(speakerId)) {
      byId.set(entity.entityId, {
        ...entity,
        name: speakerId,
        aliases: [],
        reading: null,
        speakerIds: entity.speakerIds.length > 0 ? entity.speakerIds : (previous?.speakerIds ?? [speakerId]),
      });
      continue;
    }
    byId.set(entity.entityId, {
      ...entity,
      aliases: unique([...(previous?.aliases ?? []), ...entity.aliases]),
      reading: entity.reading ?? previous?.reading ?? null,
      speakerIds: entity.speakerIds.length > 0 ? entity.speakerIds : (previous?.speakerIds ?? []),
    });
  }
  return [...byId.values()];
}

function speakerIdFromEntity(entityId: string): string | undefined {
  return entityId.startsWith("entity:speaker:") ? entityId.slice("entity:speaker:".length) : undefined;
}

function speakerEntity(
  speaker: TranscriptSpeaker,
  compiled: CompiledAffixConfig,
  guarded: boolean,
): ResolvedEntity {
  if (guarded) {
    return {
      entityId: speakerEntityId(speaker.speakerId),
      name: speaker.speakerId,
      label: "Person",
      aliases: [],
      speakerIds: [speaker.speakerId],
      mentionIds: [],
      reading: null,
    };
  }
  const display = speaker.displayName?.trim();
  const alias = speaker.aliases?.find((item) => item.trim().length > 0);
  const name = display !== undefined && display.length > 0 ? display : (alias ?? speaker.speakerId);
  return {
    entityId: speakerEntityId(speaker.speakerId),
    name: normalizeName(name, compiled).display || name,
    label: "Person",
    aliases: speaker.aliases ?? [],
    speakerIds: [speaker.speakerId],
    mentionIds: [],
    reading: speaker.reading ?? null,
  };
}

function knownEntity(known: KnownEntity, nameKey: string, compiled: CompiledAffixConfig): ResolvedEntity {
  const named = normalizeName(known.name, compiled);
  return {
    entityId: knownEntityId(known.label, nameKey),
    name: named.display || known.name,
    label: known.label,
    aliases: [],
    speakerIds: [],
    mentionIds: [],
    reading: known.reading ?? null,
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
