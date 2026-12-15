import { findQuoteOffsetLoose } from "./quote-offset";
import type { PlainTextGraph, TranscriptSegment } from "./schema";

const SEGMENT_MARKER = /\[seg:([^\]]+)\]/g;

export type UtteranceEvidenceReason =
  | "missing_segment_id"
  | "unknown_segment_id"
  | "missing_quote"
  | "quote_not_found";

export type UtteranceEvidenceWarning = {
  code: "invalid_relation_evidence";
  windowId: "";
  detail: string;
  count: number;
  relationIds: string[];
  reasons: { reason: UtteranceEvidenceReason; count: number }[];
};

/** 重ね合わせがプレーンテキスト抽出へ渡す本文。各行の先頭が発話の印。 */
export function transcriptWithSegmentMarkers(segments: readonly TranscriptSegment[]): string {
  return segments.map((segment) => `[seg:${segment.segmentId}]\n${segment.text}`).join("\n");
}

/**
 * モデルが返した segmentId と quote を検査する。
 * 発話が特定できない関係は残し、位置フィールドだけ外す。
 * 印はノード名に残さない。
 */
export function applyUtteranceEvidence(
  graph: PlainTextGraph,
  segments: readonly TranscriptSegment[],
  options?: { stripSegmentMarkers?: boolean },
): { graph: PlainTextGraph; warning?: UtteranceEvidenceWarning } {
  const stripped = options?.stripSegmentMarkers ? stripMarkers(graph) : graph;
  const byId = new Map(segments.map((segment) => [segment.segmentId, segment]));
  const invalidIds: string[] = [];
  const reasonCounts = new Map<UtteranceEvidenceReason, number>();
  const relationships = stripped.relationships.map((relation) => {
    const properties = { ...(relation.properties ?? {}) };
    const checked = validatedEvidence(properties, byId);
    delete properties.segmentId;
    delete properties.segment_id;
    delete properties.quote;
    delete properties.startMs;
    delete properties.start_ms;
    if (!checked.evidence) {
      invalidIds.push(relation.id);
      reasonCounts.set(checked.reason, (reasonCounts.get(checked.reason) ?? 0) + 1);
      return { ...relation, ...(Object.keys(properties).length > 0 ? { properties } : {}) };
    }
    return {
      ...relation,
      properties: {
        ...properties,
        segmentId: checked.evidence.segmentId,
        quote: checked.evidence.quote,
        startMs: checked.evidence.startMs,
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
  return { graph: { nodes: stripped.nodes, relationships }, warning };
}

function validatedEvidence(
  properties: Record<string, unknown>,
  segments: ReadonlyMap<string, TranscriptSegment>,
): {
  evidence: { segmentId: string; quote: string; startMs: number } | null;
  reason: UtteranceEvidenceReason;
} {
  const rawId = properties.segmentId ?? properties.segment_id;
  const segmentId = typeof rawId === "string" && rawId.length > 0 ? rawId : undefined;
  const rawQuote = typeof properties.quote === "string" ? properties.quote.trim() : "";
  if (!segmentId) return { evidence: null, reason: "missing_segment_id" };
  const segment = segments.get(segmentId);
  if (!segment) return { evidence: null, reason: "unknown_segment_id" };
  if (rawQuote.length === 0) return { evidence: null, reason: "missing_quote" };
  const span = findQuoteOffsetLoose(segment.text, rawQuote);
  if (!span) return { evidence: null, reason: "quote_not_found" };
  return {
    evidence: {
      segmentId,
      quote: segment.text.slice(span.startOffset, span.endOffset),
      startMs: segment.startMs,
    },
    reason: "quote_not_found",
  };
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
  return value.replace(SEGMENT_MARKER, "").replace(/\s+/g, " ").trim();
}
