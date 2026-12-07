import { readLiveGraphFromCuratorialContext } from "./workspace-graph-history";

/**
 * sos-research の執筆一覧が数えている公開件数。
 * 保存済みグラフに対して、次をこの順でかける。
 * 1. 住所行だけに出る断片ノードを外す（normalizeStudioAddressGraph）
 * 2. 本文から消えた出典以外のブロックに紐づく抽出を外す（pruneDeletedBlocks）
 * 3. properties.graphEdit === "sketch" の下書きを外す（omitSketchGraph）
 * 保存時に編集同期済みのグラフでは、syncLiveGraphEdits は件数を変えない。
 */

type LooseNode = {
  id: string;
  name?: string;
  label?: string;
  properties?: Record<string, unknown>;
};

type LooseRel = {
  id: string;
  type?: string;
  sourceId?: string;
  targetId?: string;
  properties?: Record<string, unknown>;
};

type ProvenanceRow = { nodeId?: string; relationshipId?: string; blockIds?: string[] };

type LooseGraph = {
  nodes: LooseNode[];
  relationships: LooseRel[];
  provenance?: { nodes?: ProvenanceRow[]; relationships?: ProvenanceRow[] };
  blockExtractions?: Record<
    string,
    { nodeIds?: string[]; relationshipIds?: string[]; text?: string }
  >;
  edits?: {
    sketches?: {
      nodes?: Array<{ nodeId?: string }>;
      relationships?: Array<{ relationshipId?: string }>;
    };
  };
};

export type WorkspaceListMeta = {
  sectionId?: string;
  theme?: string;
  outlineOrder?: number;
  writingStatus?: string;
  title?: string;
  redirectTo?: string | null;
  conceptNodeKey?: string;
  hasCommentary?: boolean;
};

export type PublishedGraphCounts = {
  nodeCount: number;
  relationshipCount: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asGraph(value: unknown): LooseGraph | null {
  if (!isRecord(value) || !Array.isArray(value.nodes)) return null;
  return value as unknown as LooseGraph;
}

function textFromNode(node: unknown): string {
  if (!isRecord(node)) return "";
  if (node.type === "text" && typeof node.text === "string") return node.text;
  if (!Array.isArray(node.content)) return "";
  return node.content.map(textFromNode).join("");
}

function stableBlockId(type: string, ordinal: number, text: string): string {
  let hash = 2166136261;
  const key = `${type}\0${ordinal}\0${text}`;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `blk${(hash >>> 0).toString(36)}`;
}

function readBlockId(
  node: Record<string, unknown>,
  ordinal: number,
  text: string,
): string {
  const attrs = isRecord(node.attrs) ? node.attrs : null;
  const current = attrs?.blockId;
  if (typeof current === "string" && current) return current;
  const type = typeof node.type === "string" ? node.type : "paragraph";
  return stableBlockId(type, ordinal, text);
}

type WritingBlock = { blockId: string; text: string; citation: boolean };

function extractWritingBlocks(content: unknown): WritingBlock[] {
  if (!isRecord(content) || !Array.isArray(content.content)) return [];
  const blocks: WritingBlock[] = [];
  const visit = (nodes: unknown[], citation: boolean) => {
    for (const node of nodes) {
      if (!isRecord(node)) continue;
      if (node.type === "blockquote") {
        if (Array.isArray(node.content)) visit(node.content, true);
        continue;
      }
      if (node.type === "paragraph" || node.type === "heading") {
        const text = textFromNode(node).trim();
        blocks.push({
          blockId: readBlockId(node, blocks.length, text),
          text,
          citation,
        });
      } else if (Array.isArray(node.content)) {
        visit(node.content, citation);
      }
    }
  };
  visit(content.content, false);
  return blocks;
}

function documentPlainTextFingerprint(content: unknown): string {
  const walk = (node: unknown): string => {
    if (!isRecord(node)) return "";
    if (typeof node.text === "string") return node.text;
    if (!Array.isArray(node.content)) return "";
    const type = typeof node.type === "string" ? node.type : "";
    const joiner =
      type === "doc" ||
      type === "bulletList" ||
      type === "orderedList" ||
      type === "paragraph" ||
      type === "heading"
        ? "\n"
        : "";
    return node.content.map(walk).filter(Boolean).join(joiner);
  };
  return walk(content).replace(/\s+/g, " ").trim();
}

function normalizeNameKey(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

/** 見出しだけの概念記事は解説なし。sos-research の conceptDocumentHasCommentary と同じ。 */
export function conceptDocumentHasCommentary(
  content: unknown,
  titles: string[],
): boolean {
  const text = documentPlainTextFingerprint(content);
  if (!text) return false;
  const textKey = normalizeNameKey(text);
  return !titles.some((title) => {
    const key = normalizeNameKey(title);
    return key !== "" && key === textKey;
  });
}

function graphEdit(entity: { properties?: Record<string, unknown> }): string | null {
  const value = entity.properties?.graphEdit;
  return typeof value === "string" ? value : null;
}

function cloneGraph(graph: LooseGraph): LooseGraph {
  return structuredClone(graph);
}

function removeBlockContribution(graph: LooseGraph, blockId: string): LooseGraph {
  const next = cloneGraph(graph);
  if (next.blockExtractions) delete next.blockExtractions[blockId];
  const provenance = next.provenance ?? { nodes: [], relationships: [] };
  provenance.nodes = (provenance.nodes ?? [])
    .map((row) => ({
      ...row,
      blockIds: (row.blockIds ?? []).filter((id) => id !== blockId),
    }))
    .filter((row) => (row.blockIds ?? []).length > 0);
  provenance.relationships = (provenance.relationships ?? [])
    .map((row) => ({
      ...row,
      blockIds: (row.blockIds ?? []).filter((id) => id !== blockId),
    }))
    .filter((row) => (row.blockIds ?? []).length > 0);
  next.provenance = provenance;
  const keptNodeIds = new Set(
    (provenance.nodes ?? [])
      .map((row) => row.nodeId)
      .filter((id): id is string => Boolean(id)),
  );
  const keptRelIds = new Set(
    (provenance.relationships ?? [])
      .map((row) => row.relationshipId)
      .filter((id): id is string => Boolean(id)),
  );
  const sketchNodeIds = new Set(
    (next.edits?.sketches?.nodes ?? [])
      .map((item) => item.nodeId)
      .filter((id): id is string => Boolean(id)),
  );
  const sketchRelIds = new Set(
    (next.edits?.sketches?.relationships ?? [])
      .map((item) => item.relationshipId)
      .filter((id): id is string => Boolean(id)),
  );
  next.nodes = next.nodes.filter(
    (node) =>
      keptNodeIds.has(node.id) ||
      sketchNodeIds.has(node.id) ||
      graphEdit(node) === "sketch",
  );
  next.relationships = next.relationships.filter(
    (rel) =>
      keptRelIds.has(rel.id) ||
      sketchRelIds.has(rel.id) ||
      graphEdit(rel) === "sketch",
  );
  return next;
}

function pruneDeletedBlocks(graph: LooseGraph, blockIds: Set<string>): LooseGraph {
  let next = graph;
  for (const blockId of Object.keys(graph.blockExtractions ?? {})) {
    if (!blockIds.has(blockId)) next = removeBlockContribution(next, blockId);
  }
  return next;
}

function compactText(value: string): string {
  return value.replace(/\s+/g, "");
}

function parseStudioAddress(text: string): string | null {
  const match = text.match(/住所[：:]\s*([^\n]+)/);
  const address = match?.[1]?.replace(/\s+/g, " ").trim();
  return address ? address : null;
}

function isAddressFragment(
  name: string,
  address: string,
  outside: string,
): boolean {
  const compactName = compactText(name.trim());
  if (compactName.length < 2) return false;
  if (!compactText(address).includes(compactName)) return false;
  return !compactText(outside).includes(compactName);
}

function dropAddressFragments(
  graph: LooseGraph,
  text: string,
  studioName?: string,
): LooseGraph {
  const address = parseStudioAddress(text);
  if (!address) return graph;
  const outside = text.replace(/住所[：:][^\n]*/g, "");
  const expected = studioName?.trim();
  const studio =
    (expected
      ? graph.nodes.find((node) => (node.name ?? "").trim() === expected)
      : undefined) ?? graph.nodes.find((node) => node.label === "Studio");
  const dropIds = new Set(
    graph.nodes
      .filter(
        (node) =>
          node.id !== studio?.id &&
          isAddressFragment(node.name ?? "", address, outside),
      )
      .map((node) => node.id),
  );
  if (dropIds.size === 0 && studio?.properties?.address === address) return graph;
  if (dropIds.size === 0 && studio?.properties?.address !== address && studio) {
    return {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === studio.id
          ? {
              ...node,
              properties: { ...(node.properties ?? {}), address },
            }
          : node,
      ),
    };
  }
  const relationships = graph.relationships.filter(
    (rel) =>
      !dropIds.has(rel.sourceId ?? "") && !dropIds.has(rel.targetId ?? ""),
  );
  return {
    ...graph,
    nodes: graph.nodes
      .filter((node) => !dropIds.has(node.id))
      .map((node) =>
        studio && node.id === studio.id && node.properties?.address !== address
          ? { ...node, properties: { ...(node.properties ?? {}), address } }
          : node,
      ),
    relationships,
  };
}

function omitSketch(graph: LooseGraph): LooseGraph {
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => graphEdit(node) !== "sketch"),
    relationships: graph.relationships.filter((rel) => graphEdit(rel) !== "sketch"),
  };
}

export function countPublishedGraph(input: {
  content: unknown;
  curatorialContext: unknown;
  name?: string;
}): PublishedGraphCounts {
  const raw = asGraph(readLiveGraphFromCuratorialContext(input.curatorialContext));
  if (!raw) return { nodeCount: 0, relationshipCount: 0 };
  const blocks = extractWritingBlocks(input.content);
  const text = blocks.map((block) => block.text).join("\n");
  let graph = dropAddressFragments(raw, text, input.name);
  if (isRecord(input.content)) {
    const liveIds = new Set(
      blocks.filter((block) => !block.citation).map((block) => block.blockId),
    );
    graph = pruneDeletedBlocks(graph, liveIds);
  }
  const published = omitSketch(graph);
  return {
    nodeCount: published.nodes.length,
    relationshipCount: published.relationships.length,
  };
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function buildWorkspaceListMeta(input: {
  content: unknown;
  curatorialContext: unknown;
  name: string;
  sourceKey?: string | null;
}): WorkspaceListMeta {
  const meta: WorkspaceListMeta = {};
  const context = isRecord(input.curatorialContext) ? input.curatorialContext : null;
  const writing = context && isRecord(context.sosWriting) ? context.sosWriting : null;
  const concept = context && isRecord(context.sosConcept) ? context.sosConcept : null;
  if (writing) {
    const sectionId = readString(writing, "sectionId");
    const theme = readString(writing, "theme");
    const status = readString(writing, "status");
    const title = readString(writing, "title");
    if (sectionId) meta.sectionId = sectionId;
    if (theme) meta.theme = theme;
    if (status) meta.writingStatus = status;
    if (title) meta.title = title;
    if (typeof writing.outlineOrder === "number" && Number.isFinite(writing.outlineOrder)) {
      meta.outlineOrder = writing.outlineOrder;
    }
  }
  if (concept) {
    const nodeKey =
      [readString(concept, "nodeKey"), input.sourceKey].find((value) =>
        Boolean(value),
      ) ?? undefined;
    const title =
      [input.name.trim(), readString(concept, "title"), nodeKey].find((value) =>
        Boolean(value),
      ) ?? "";
    if (nodeKey) meta.conceptNodeKey = nodeKey;
    if ("redirectTo" in concept) {
      meta.redirectTo =
        typeof concept.redirectTo === "string" && concept.redirectTo
          ? concept.redirectTo
          : null;
    }
    meta.hasCommentary = conceptDocumentHasCommentary(input.content, [
      title,
      nodeKey ?? "",
      input.sourceKey ?? "",
    ]);
  }
  return meta;
}
