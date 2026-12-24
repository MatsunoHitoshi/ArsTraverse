import { findAllQuoteOffsetsLoose, findQuoteOffsetLoose } from "./quote-offset";
import type { PlainTextGraph } from "./schema";

const SEGMENT_MARKER = /\[seg:([^\]]+)\]/g;
const SEGMENT_JOIN = "\n";
const EVIDENCE_REASONS_PROPERTY = "evidenceReasons";
/** 印を外して trim した quote がこの文字数以下で、窓内の候補が複数なら付け替えない。 */
const AMBIGUOUS_SHORT_QUOTE_CHARS = 4;

/** 指定 segment の前後を見る距離。近い順に -1, +1, -2, +2。 */
export const UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS = 2;

export const UTTERANCE_EVIDENCE_MATCH_REASONS = [
  "segment_marker_stripped",
  "neighbor_segment",
  "concatenated_segments",
  "ambiguous",
] as const;

export type UtteranceEvidenceMatchReason = (typeof UTTERANCE_EVIDENCE_MATCH_REASONS)[number];

export type UtteranceEvidenceReason =
  | "missing_segment_id"
  | "unknown_segment_id"
  | "missing_quote"
  | "quote_not_found"
  | "ambiguous_short_quote";

export type UtteranceEvidenceMode = "strict" | "expanded";

/** 照合に使う発話。文字起こし segment はこの形に割り当てられる。 */
export type UtteranceEvidenceSegment = {
  segmentId: string;
  text: string;
  startMs: number;
};

export type UtteranceEvidenceWarning = {
  code: "invalid_relation_evidence";
  windowId: "";
  detail: string;
  count: number;
  relationIds: string[];
  reasons: { reason: UtteranceEvidenceReason; count: number }[];
};

export type UtteranceEvidenceAdjustment = {
  relationId: string;
  fromSegmentId: string;
  toSegmentId: string;
  reasons: UtteranceEvidenceMatchReason[];
};

export type UtteranceEvidenceRelationInput = {
  id: string;
  properties: Record<string, unknown>;
};

export type ParsedUtteranceEvidenceInput = {
  segments: UtteranceEvidenceSegment[];
  relations: UtteranceEvidenceRelationInput[];
};

export type UtteranceEvidenceSummary = {
  relations: number;
  validated: number;
  invalid: number;
  reasons: { reason: UtteranceEvidenceReason | UtteranceEvidenceMatchReason; count: number }[];
};

type EvidenceHit = {
  segmentId: string;
  quote: string;
  startMs: number;
};

type EvidenceDecision =
  | { evidence: EvidenceHit; matchReasons: UtteranceEvidenceMatchReason[] }
  | { evidence: null; failureReason: UtteranceEvidenceReason };

type SegmentPiece = {
  segment: UtteranceEvidenceSegment;
  textStart: number;
  textEnd: number;
};

type JoinedTranscript = {
  text: string;
  pieces: SegmentPiece[];
};

type ConcatenatedHit = {
  evidence: EvidenceHit;
  key: string;
  first: number;
  last: number;
  startOffset: number;
  endOffset: number;
};

/** 重ね合わせがプレーンテキスト抽出へ渡す本文。各行の先頭が発話の印。 */
export function transcriptWithSegmentMarkers(segments: readonly { segmentId: string; text: string }[]): string {
  return segments.map((segment) => `[seg:${segment.segmentId}]\n${segment.text}`).join("\n");
}

/**
 * モデルが返した segmentId と quote を検査する。
 * 拡張照合では、照合の前に quote から `[seg:...]` を外す。
 * 指定 segment に無いときは、距離 1 から半径まで負側、正側の順で前後を見る。
 * それでも無いときは、その窓の中の連続 segment と、アンカーを含むより長い連続範囲を連結して見る。
 * 連結で見つかったときは、重なりの開始 segment に segmentId を付け替える。
 * 指定 segment 自身に一致するときは、窓内のほかの候補があってもそのまま有効にする。
 * 付け替え先が複数あり、印を外して trim した quote が 4 文字以下のときは付け替えない。
 * 5 文字以上で複数候補のときは最も近い候補を使い、`ambiguous` を理由に残す。
 * 付け替えや印の除去をした関係は `evidenceReasons` に理由コードを残す。
 * 発話が特定できない関係は残し、位置フィールドだけ外す。
 * 印はノード名に残さない。
 */
export function applyUtteranceEvidence(
  graph: PlainTextGraph,
  segments: readonly UtteranceEvidenceSegment[],
  options?: { stripSegmentMarkers?: boolean; mode?: UtteranceEvidenceMode },
): {
  graph: PlainTextGraph;
  warning?: UtteranceEvidenceWarning;
  adjustments: UtteranceEvidenceAdjustment[];
  matchReasons: { reason: UtteranceEvidenceMatchReason; count: number }[];
} {
  const mode = options?.mode ?? "expanded";
  const stripped = options?.stripSegmentMarkers ? stripMarkers(graph) : graph;
  const invalidIds: string[] = [];
  const reasonCounts = new Map<UtteranceEvidenceReason, number>();
  const adjustments: UtteranceEvidenceAdjustment[] = [];
  const joined = joinSegments(segments);
  const relationships = stripped.relationships.map((relation) => {
    const properties = { ...(relation.properties ?? {}) };
    const requestedSegmentId = stringProperty(properties.segmentId) ?? stringProperty(properties.segment_id);
    const checked = resolveEvidence(properties, segments, mode, joined);
    delete properties.segmentId;
    delete properties.segment_id;
    delete properties.quote;
    delete properties.startMs;
    delete properties.start_ms;
    delete properties[EVIDENCE_REASONS_PROPERTY];
    const withoutPosition = { ...relation };
    delete withoutPosition.properties;
    if (!checked.evidence) {
      invalidIds.push(relation.id);
      reasonCounts.set(checked.failureReason, (reasonCounts.get(checked.failureReason) ?? 0) + 1);
      return Object.keys(properties).length > 0 ? { ...withoutPosition, properties } : withoutPosition;
    }
    if (checked.matchReasons.length > 0 && requestedSegmentId) {
      adjustments.push({
        relationId: relation.id,
        fromSegmentId: requestedSegmentId,
        toSegmentId: checked.evidence.segmentId,
        reasons: checked.matchReasons,
      });
    }
    return {
      ...withoutPosition,
      properties: {
        ...properties,
        segmentId: checked.evidence.segmentId,
        quote: checked.evidence.quote,
        startMs: checked.evidence.startMs,
        ...(checked.matchReasons.length > 0
          ? { [EVIDENCE_REASONS_PROPERTY]: checked.matchReasons.join(",") }
          : {}),
      },
    };
  });
  const warning =
    invalidIds.length === 0
      ? undefined
      : {
          code: "invalid_relation_evidence" as const,
          windowId: "" as const,
          detail: `${invalidIds.length} relations have no validated utterance position`,
          count: invalidIds.length,
          relationIds: invalidIds,
          reasons: [...reasonCounts.entries()]
            .map(([reason, count]) => ({ reason, count }))
            .sort((a, b) => a.reason.localeCompare(b.reason)),
        };
  return {
    graph: { nodes: stripped.nodes, relationships },
    warning,
    adjustments,
    matchReasons: countMatchReasons(adjustments),
  };
}

/**
 * 厳密照合と拡張照合の検証件数と理由内訳を返す。モデルは呼ばない。
 * `reasons` の失敗コードの合計は `invalid` と一致する。
 * 拡張照合の一致コードは、1 件の関係が複数に数えてよい。
 */
export function compareUtteranceEvidence(input: ParsedUtteranceEvidenceInput): {
  strict: UtteranceEvidenceSummary;
  expanded: UtteranceEvidenceSummary;
} {
  return {
    strict: evaluateUtteranceEvidence(input.relations, input.segments, "strict"),
    expanded: evaluateUtteranceEvidence(input.relations, input.segments, "expanded"),
  };
}

export function evaluateUtteranceEvidence(
  relations: readonly UtteranceEvidenceRelationInput[],
  segments: readonly UtteranceEvidenceSegment[],
  mode: UtteranceEvidenceMode,
): UtteranceEvidenceSummary {
  const counts = new Map<UtteranceEvidenceReason | UtteranceEvidenceMatchReason, number>();
  let validated = 0;
  let invalid = 0;
  const joined = joinSegments(segments);
  for (const relation of relations) {
    const decision = resolveEvidence(relation.properties, segments, mode, joined);
    if (decision.evidence) {
      validated += 1;
      for (const reason of decision.matchReasons) increment(counts, reason);
      continue;
    }
    invalid += 1;
    increment(counts, decision.failureReason);
  }
  return {
    relations: relations.length,
    validated,
    invalid,
    reasons: [...counts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => a.reason.localeCompare(b.reason)),
  };
}

/** quote に混入した `[seg:...]` を外す。照合はこの文字列に対して行う。 */
export function stripQuoteSegmentMarkers(quote: string): string {
  return removeSegmentMarkers(quote).trim();
}

export function parseUtteranceEvidenceJson(text: string): ParsedUtteranceEvidenceInput {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("input is not valid JSON");
    throw error;
  }
  return parseUtteranceEvidenceInput(value);
}

/**
 * 評価入力を読む。
 * `relations`、`relationships`、`graph.relationships` の先にある配列を、この順で使う。
 * segmentId と quote は関係直下か properties のどちらかにあればよい。properties を優先する。
 * startMs が無い segment は 0 にする。
 */
export function parseUtteranceEvidenceInput(value: unknown): ParsedUtteranceEvidenceInput {
  if (!isRecord(value)) throw new Error("input must be a JSON object");
  return {
    segments: parseSegments(value.segments),
    relations: parseRelations(pickRelations(value)),
  };
}

function resolveEvidence(
  properties: Record<string, unknown>,
  segments: readonly UtteranceEvidenceSegment[],
  mode: UtteranceEvidenceMode,
  joined: JoinedTranscript,
): EvidenceDecision {
  const segmentId = stringProperty(properties.segmentId) ?? stringProperty(properties.segment_id);
  const rawQuote = typeof properties.quote === "string" ? properties.quote.trim() : "";
  if (!segmentId) return rejected("missing_segment_id");
  const anchorIndex = lastSegmentIndex(segments, segmentId);
  const anchor = anchorIndex >= 0 ? segments[anchorIndex] : undefined;
  if (!anchor) return rejected("unknown_segment_id");
  if (rawQuote.length === 0) return rejected("missing_quote");

  const quote = mode === "expanded" ? stripQuoteSegmentMarkers(rawQuote) : rawQuote;
  if (quote.length === 0) return rejected("missing_quote");
  const markerStripped = mode === "expanded" && quote !== rawQuote;

  const direct = matchInSegment(anchor, quote);
  if (direct) return accepted(direct, matchReasons(markerStripped));
  if (mode === "strict") return rejected("quote_not_found");

  const candidates = windowCandidates(segments, anchorIndex, quote, joined);
  const winner = candidates[0];
  if (!winner) return rejected("quote_not_found");
  if (candidates.length > 1 && quoteCharCount(quote) <= AMBIGUOUS_SHORT_QUOTE_CHARS) {
    return rejected("ambiguous_short_quote");
  }
  return accepted(winner.evidence, matchReasons(markerStripped, winner.kind, candidates.length > 1));
}

type WindowCandidate = {
  evidence: EvidenceHit;
  kind: "neighbor_segment" | "concatenated_segments";
  key: string;
};

/** 近い単一 segment を先に入れ、同じ重なり範囲は先に入れた候補だけ残す。 */
function windowCandidates(
  segments: readonly UtteranceEvidenceSegment[],
  anchorIndex: number,
  quote: string,
  joined: JoinedTranscript,
): WindowCandidate[] {
  const byKey = new Map<string, WindowCandidate>();
  const add = (candidate: WindowCandidate) => {
    if (!byKey.has(candidate.key)) byKey.set(candidate.key, candidate);
  };
  for (const index of neighborIndexes(anchorIndex, segments.length)) {
    const segment = segments[index];
    if (!segment) continue;
    const matched = matchInSegment(segment, quote);
    if (!matched) continue;
    add({ evidence: matched, kind: "neighbor_segment", key: `${index}:${index}` });
  }
  for (const hit of concatenatedHits(joined, anchorIndex, quote)) {
    add({ evidence: hit.evidence, kind: "concatenated_segments", key: hit.key });
  }
  return [...byKey.values()];
}

function matchReasons(
  markerStripped: boolean,
  kind?: "neighbor_segment" | "concatenated_segments",
  ambiguous = false,
): UtteranceEvidenceMatchReason[] {
  const reasons: UtteranceEvidenceMatchReason[] = [];
  if (markerStripped) reasons.push("segment_marker_stripped");
  if (kind) reasons.push(kind);
  if (ambiguous) reasons.push("ambiguous");
  return reasons;
}

function quoteCharCount(quote: string): number {
  return Array.from(quote).length;
}

function matchInSegment(segment: UtteranceEvidenceSegment, quote: string): EvidenceHit | null {
  const span = findQuoteOffsetLoose(segment.text, quote);
  if (!span) return null;
  return {
    segmentId: segment.segmentId,
    quote: segment.text.slice(span.startOffset, span.endOffset),
    startMs: segment.startMs,
  };
}

function joinSegments(segments: readonly UtteranceEvidenceSegment[]): JoinedTranscript {
  let text = "";
  const pieces: SegmentPiece[] = [];
  for (const segment of segments) {
    if (pieces.length > 0) text += SEGMENT_JOIN;
    const textStart = text.length;
    text += segment.text;
    pieces.push({ segment, textStart, textEnd: text.length });
  }
  return { text, pieces };
}

/**
 * 連結本文を一度だけ組み立て、quote の出現位置から複数発話の候補を作る。
 * 前後窓に収まる範囲と、アンカーを含む範囲だけを残す。
 * 各連続範囲では、その範囲で最初に現れる一致だけを候補にする。
 */
function concatenatedHits(joined: JoinedTranscript, anchorIndex: number, quote: string): ConcatenatedHit[] {
  const occurrences = collectConcatenatedOccurrences(joined, quote);
  const hits: ConcatenatedHit[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < occurrences.length; index++) {
    const occurrence = occurrences[index];
    if (!occurrence) continue;
    if (!concatenatedOccurrenceReachable(occurrences, index, anchorIndex, joined.pieces.length)) continue;
    if (seen.has(occurrence.key)) continue;
    seen.add(occurrence.key);
    hits.push(occurrence);
  }
  hits.sort((a, b) => compareConcatenatedHits(a, b, anchorIndex, joined.pieces.length));
  return hits;
}

function collectConcatenatedOccurrences(joined: JoinedTranscript, quote: string): ConcatenatedHit[] {
  const hits: ConcatenatedHit[] = [];
  for (const span of findAllQuoteOffsetsLoose(joined.text, quote)) {
    const overlap = overlappingPieces(joined.pieces, span.startOffset, span.endOffset);
    if (!overlap || overlap.last - overlap.first + 1 < 2) continue;
    const start = joined.pieces[overlap.first]?.segment;
    if (!start) continue;
    hits.push({
      evidence: {
        segmentId: start.segmentId,
        quote: joined.text.slice(span.startOffset, span.endOffset),
        startMs: start.startMs,
      },
      key: `${overlap.first}:${overlap.last}`,
      first: overlap.first,
      last: overlap.last,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }
  return hits;
}

function concatenatedOccurrenceReachable(
  occurrences: readonly ConcatenatedHit[],
  index: number,
  anchorIndex: number,
  segmentCount: number,
): boolean {
  const occurrence = occurrences[index];
  if (!occurrence) return false;
  if (!isFirstOccurrenceInRange(occurrences, index, occurrence.first, occurrence.last)) return false;
  const windowFrom = Math.max(0, anchorIndex - UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS);
  const windowTo = Math.min(segmentCount - 1, anchorIndex + UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS);
  if (occurrence.first >= windowFrom && occurrence.last <= windowTo) return true;
  const spanStart = Math.min(anchorIndex, occurrence.first);
  const spanEnd = Math.max(anchorIndex, occurrence.last);
  return isFirstOccurrenceInRange(occurrences, index, spanStart, spanEnd);
}

function isFirstOccurrenceInRange(
  occurrences: readonly ConcatenatedHit[],
  index: number,
  start: number,
  end: number,
): boolean {
  const occurrence = occurrences[index];
  if (!occurrence) return false;
  for (let previous = 0; previous < index; previous++) {
    const earlier = occurrences[previous];
    if (!earlier) continue;
    if (earlier.first >= start && earlier.last <= end && earlier.startOffset < occurrence.startOffset) return false;
  }
  return true;
}

function compareConcatenatedHits(
  a: ConcatenatedHit,
  b: ConcatenatedHit,
  anchorIndex: number,
  segmentCount: number,
): number {
  const aSpan = discoveringSpan(a, anchorIndex, segmentCount);
  const bSpan = discoveringSpan(b, anchorIndex, segmentCount);
  return (
    aSpan.length - bSpan.length ||
    aSpan.maxDistance - bSpan.maxDistance ||
    aSpan.startIndex - bSpan.startIndex ||
    a.first - b.first
  );
}

function discoveringSpan(
  hit: ConcatenatedHit,
  anchorIndex: number,
  segmentCount: number,
): { length: number; maxDistance: number; startIndex: number } {
  const windowFrom = Math.max(0, anchorIndex - UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS);
  const windowTo = Math.min(segmentCount - 1, anchorIndex + UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS);
  const inWindow = hit.first >= windowFrom && hit.last <= windowTo;
  const startIndex = inWindow ? hit.first : Math.min(anchorIndex, hit.first);
  const endIndex = inWindow ? hit.last : Math.max(anchorIndex, hit.last);
  return {
    length: endIndex - startIndex + 1,
    maxDistance: Math.max(Math.abs(startIndex - anchorIndex), Math.abs(endIndex - anchorIndex)),
    startIndex,
  };
}

function overlappingPieces(
  pieces: readonly SegmentPiece[],
  startOffset: number,
  endOffset: number,
): { first: number; last: number } | null {
  let first = -1;
  let last = -1;
  for (let index = 0; index < pieces.length; index++) {
    const piece = pieces[index];
    if (!piece) continue;
    if (startOffset < piece.textEnd && endOffset > piece.textStart) {
      if (first < 0) first = index;
      last = index;
    }
  }
  if (first < 0 || last < 0) return null;
  return { first, last };
}

/**
 * 保存済みの発話根拠が、いまの transcript でもまだ成り立つか。
 * 指定 segment に当たるか、その segment を含む連結本文に quote があればよい。
 */
export function storedUtteranceEvidenceHolds(
  segments: readonly UtteranceEvidenceSegment[],
  segmentId: string,
  quote: string,
  startMs: number,
): boolean {
  const index = segments.findIndex((segment) => segment.segmentId === segmentId);
  const anchor = index >= 0 ? segments[index] : undefined;
  if (!anchor || anchor.startMs !== startMs) return false;
  if (findQuoteOffsetLoose(anchor.text, quote)) return true;
  const joined = joinSegments(segments);
  return findQuoteOffsetLoose(joined.text, quote) !== null;
}

/** 距離 d = 1..radius について -d, +d の順。窓の外は飛ばす。 */
function neighborIndexes(anchorIndex: number, count: number): number[] {
  const indexes: number[] = [];
  for (let distance = 1; distance <= UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS; distance++) {
    const before = anchorIndex - distance;
    const after = anchorIndex + distance;
    if (before >= 0) indexes.push(before);
    if (after < count) indexes.push(after);
  }
  return indexes;
}

function lastSegmentIndex(segments: readonly UtteranceEvidenceSegment[], segmentId: string): number {
  let found = -1;
  for (let index = 0; index < segments.length; index++) {
    if (segments[index]?.segmentId === segmentId) found = index;
  }
  return found;
}

function rejected(failureReason: UtteranceEvidenceReason): EvidenceDecision {
  return { evidence: null, failureReason };
}

function accepted(evidence: EvidenceHit, matchReasonsForHit: UtteranceEvidenceMatchReason[]): EvidenceDecision {
  return { evidence, matchReasons: matchReasonsForHit };
}

function countMatchReasons(
  adjustments: readonly UtteranceEvidenceAdjustment[],
): { reason: UtteranceEvidenceMatchReason; count: number }[] {
  const counts = new Map<UtteranceEvidenceMatchReason, number>();
  for (const adjustment of adjustments) {
    for (const reason of adjustment.reasons) increment(counts, reason);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => a.reason.localeCompare(b.reason));
}

function increment<Reason extends string>(counts: Map<Reason, number>, reason: Reason): void {
  counts.set(reason, (counts.get(reason) ?? 0) + 1);
}

function stringProperty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stripMarkers(graph: PlainTextGraph): PlainTextGraph {
  const rename = new Map<string, string>();
  const nodes = graph.nodes.map((node) => {
    const name = removeMarker(node.name);
    const id = removeMarker(node.id);
    if (id.length > 0 && id !== node.id) rename.set(node.id, id);
    return {
      ...node,
      id: id.length > 0 ? id : node.id,
      name: name.length > 0 ? name : node.name,
    };
  });
  const relationships = graph.relationships.map((relation) => ({
    ...relation,
    sourceId: rename.get(relation.sourceId) ?? relation.sourceId,
    targetId: rename.get(relation.targetId) ?? relation.targetId,
  }));
  return { nodes, relationships };
}

function removeMarker(value: string): string {
  return removeSegmentMarkers(value).replace(/\s+/g, " ").trim();
}

function removeSegmentMarkers(value: string): string {
  SEGMENT_MARKER.lastIndex = 0;
  return value.replace(SEGMENT_MARKER, "");
}

function pickRelations(value: Record<string, unknown>): unknown[] {
  if (Array.isArray(value.relations)) return value.relations;
  if (Array.isArray(value.relationships)) return value.relationships;
  if (isRecord(value.graph) && Array.isArray(value.graph.relationships)) return value.graph.relationships;
  throw new Error("input needs relations, relationships, or graph.relationships");
}

function parseSegments(value: unknown): UtteranceEvidenceSegment[] {
  if (!Array.isArray(value)) throw new Error("segments must be an array");
  return value.map((item, index) => {
    if (!isRecord(item)) throw new Error(`segments[${index}] must be an object`);
    const segmentId = item.segmentId;
    const text = item.text;
    if (typeof segmentId !== "string" || segmentId.length === 0) {
      throw new Error(`segments[${index}].segmentId must be a non-empty string`);
    }
    if (typeof text !== "string") throw new Error(`segments[${index}].text must be a string`);
    const startMs = item.startMs === undefined ? 0 : item.startMs;
    if (typeof startMs !== "number" || !Number.isFinite(startMs)) {
      throw new Error(`segments[${index}].startMs must be a finite number`);
    }
    return { segmentId, text, startMs };
  });
}

function parseRelations(value: unknown[]): UtteranceEvidenceRelationInput[] {
  return value.map((item, index) => {
    if (!isRecord(item)) throw new Error(`relations[${index}] must be an object`);
    const id = typeof item.id === "string" && item.id.length > 0 ? item.id : `relation:${index}`;
    return { id, properties: propertiesFromRelation(item, index) };
  });
}

function propertiesFromRelation(item: Record<string, unknown>, index: number): Record<string, unknown> {
  const properties: Record<string, unknown> = isRecord(item.properties) ? { ...item.properties } : {};
  const hasSegment = properties.segmentId !== undefined || properties.segment_id !== undefined;
  if (!hasSegment) {
    copyStringField(properties, "segmentId", item.segmentId, `relations[${index}].segmentId`);
    copyStringField(properties, "segment_id", item.segment_id, `relations[${index}].segment_id`);
  }
  copyStringField(properties, "quote", item.quote, `relations[${index}].quote`);
  return properties;
}

function copyStringField(
  properties: Record<string, unknown>,
  key: string,
  value: unknown,
  label: string,
): void {
  if (value === undefined || properties[key] !== undefined) return;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  properties[key] = value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}
