import type {
  GraphDocumentForFrontend,
  NodeTypeForFrontend,
  RelationshipTypeForFrontend,
} from "@/app/const/types";
import { compileCorefRelationTypes, isCorefRelationType } from "./affix-config";
import type {
  MentionResolution,
  RawRelation,
  ResolvedEntity,
  UnresolvedRelation,
} from "./schema";

export function buildTranscriptGraph(args: {
  entities: readonly ResolvedEntity[];
  mentionResolutions: Readonly<Record<string, MentionResolution>>;
  rawRelations: readonly RawRelation[];
  emitUnresolved?: boolean;
  corefRelationTypes?: ReadonlySet<string>;
}): {
  graph: GraphDocumentForFrontend;
  unresolvedRelations: UnresolvedRelation[];
  sameEntityRelationIds: string[];
} {
  const emitUnresolved = args.emitUnresolved ?? true;
  const nodes: NodeTypeForFrontend[] = args.entities.map((entity) => ({
    id: entity.entityId,
    name: entity.name,
    label: entity.label,
    properties: entityProperties(entity),
  }));

  const ordered = args.rawRelations.map((relation, index) => ({ relation, index }));
  ordered.sort(
    (a, b) => compareText(a.relation.relationId, b.relation.relationId) || a.index - b.index,
  );

  const relationships: RelationshipTypeForFrontend[] = [];
  const unresolvedRelations: UnresolvedRelation[] = [];
  const sameEntityRelationIds: string[] = [];
  const seenIds = new Map<string, number>();
  const corefTypes = args.corefRelationTypes ?? compileCorefRelationTypes();

  for (const entry of ordered) {
    const relation = entry.relation;
    const sourceId = resolvedEndpoint(args.mentionResolutions, relation.sourceMentionId);
    const targetId = resolvedEndpoint(args.mentionResolutions, relation.targetMentionId);
    if (sourceId !== null && targetId !== null && sourceId === targetId) {
      if (!isCorefRelationType(relation.type, corefTypes)) {
        sameEntityRelationIds.push(relation.relationId);
      }
      continue;
    }
    if (sourceId !== null && targetId !== null) {
      relationships.push({
        id: relationshipId(relation.relationId, seenIds),
        type: relation.type,
        sourceId,
        targetId,
        properties: {
          evidence_ids: JSON.stringify(relation.evidenceIds),
        },
      });
      continue;
    }
    if (!emitUnresolved) continue;
    unresolvedRelations.push({
      relationId: relation.relationId,
      type: relation.type,
      evidenceIds: [...relation.evidenceIds],
      endpoints: [sourceId, targetId],
    });
  }

  return {
    graph: { nodes, relationships },
    unresolvedRelations,
    sameEntityRelationIds,
  };
}

function entityProperties(entity: ResolvedEntity): Record<string, string> {
  const properties: Record<string, string> = {};
  const speakerId = entity.speakerIds[0];
  if (speakerId !== undefined) properties.speaker_id = speakerId;
  if (entity.speakerIds.length > 1) {
    properties.speaker_ids = JSON.stringify(entity.speakerIds);
  }
  if (entity.aliases.length > 0) {
    properties.aliases = JSON.stringify(entity.aliases);
  }
  if (entity.reading) properties.reading = entity.reading;
  return properties;
}

function resolvedEndpoint(
  resolutions: Readonly<Record<string, MentionResolution>>,
  mentionId: string,
): string | null {
  const resolution = resolutions[mentionId];
  if (!resolution || resolution.status !== "resolved") return null;
  return resolution.entityId;
}

function relationshipId(relationId: string, seenIds: Map<string, number>): string {
  const count = seenIds.get(relationId) ?? 0;
  seenIds.set(relationId, count + 1);
  return count === 0 ? `rel:${relationId}` : `rel:${relationId}:${count}`;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
