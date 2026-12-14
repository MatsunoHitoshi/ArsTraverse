import { findQuoteOffset } from "./quote-offset";
import type { PlainTextGraph, TranscriptSegment } from "./schema";

const SEGMENT_MARKER = /\[seg:([^\]]+)\]/g;

export type UtteranceEvidenceWarning = {
  code: "invalid_relation_evidence";
  windowId: "";
  detail: string;
  count: number;
  relationIds: string[];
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
  const relationships = stripped.relationships.map((relation) => {
    const properties = { ...(relation.properties ?? {}) };
    const evidence = validatedEvidence(properties, byId);
    delete properties.segmentId;
    delete properties.segment_id;
    delete properties.quote;
    delete properties.startMs;
    delete properties.start_ms;
    if (!evidence) {
      invalidIds.push(relation.id);
      return { ...relation, ...(Object.keys(properties).length > 0 ? { properties } : {}) };
    }
    return {
      ...relation,
      properties: {
        ...properties,
        segmentId: evidence.segmentId,
        quote: evidence.quote,
        startMs: evidence.startMs,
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
        };
  return { graph: { nodes: stripped.nodes, relationships }, warning };
}

function validatedEvidence(
  properties: Record<string, unknown>,
  segments: ReadonlyMap<string, TranscriptSegment>,
): { segmentId: string; quote: string; startMs: number } | null {
  const segmentId = typeof properties.segmentId === "string" ? properties.segmentId : undefined;
  const quote = typeof properties.quote === "string" ? properties.quote : undefined;
  if (!segmentId || !quote) return null;
  const segment = segments.get(segmentId);
  if (!segment) return null;
  const span = findQuoteOffset(segment.text, quote);
  if (!span) return null;
  return {
    segmentId,
    quote: segment.text.slice(span.startOffset, span.endOffset),
    startMs: segment.startMs,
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
