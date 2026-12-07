import { describe, expect, it } from "vitest";
import { summarizeWorkspace } from "./external-workspace";
import {
  buildWorkspaceListMeta,
  conceptDocumentHasCommentary,
  countPublishedGraph,
} from "./workspace-summary";

function doc(text: string, blockId = "b1") {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId },
        content: text ? [{ type: "text", text }] : [],
      },
    ],
  };
}

function graph(input: {
  nodes: Array<Record<string, unknown>>;
  relationships?: Array<Record<string, unknown>>;
  blockExtractions?: Record<string, { nodeIds: string[]; relationshipIds: string[] }>;
  provenance?: {
    nodes: Array<{ nodeId: string; blockIds: string[] }>;
    relationships: Array<{ relationshipId: string; blockIds: string[] }>;
  };
}) {
  return {
    nodes: input.nodes,
    relationships: input.relationships ?? [],
    provenance: input.provenance ?? { nodes: [], relationships: [] },
    blockExtractions: input.blockExtractions ?? {},
  };
}

describe("countPublishedGraph", () => {
  it("drops sketch nodes and relationships, and keeps the public ones", () => {
    const counts = countPublishedGraph({
      name: "桶屋",
      content: doc("相模原市は美大生のまちです。"),
      curatorialContext: {
        sosWriting: {
          liveGraph: graph({
            nodes: [
              { id: "n1", name: "桶屋", label: "Studio", properties: {} },
              {
                id: "n2",
                name: "下書き",
                label: "Person",
                properties: { graphEdit: "sketch" },
              },
            ],
            relationships: [
              {
                id: "r1",
                type: "IN",
                sourceId: "n2",
                targetId: "n1",
                properties: { graphEdit: "sketch" },
              },
              {
                id: "r2",
                type: "ABOUT",
                sourceId: "n1",
                targetId: "n1",
                properties: {},
              },
            ],
          }),
        },
      },
    });
    expect(counts).toEqual({ nodeCount: 1, relationshipCount: 1 });
  });

  it("drops address fragments that appear only on the address line", () => {
    const counts = countPublishedGraph({
      name: "桶屋スタジオ",
      content: doc("住所：相模原市中央区 2-3\n紹介文：桶屋スタジオ"),
      curatorialContext: {
        liveGraph: graph({
          nodes: [
            { id: "studio", name: "桶屋スタジオ", label: "Studio", properties: {} },
            { id: "frag", name: "中央区", label: "Place", properties: {} },
            { id: "kept", name: "美大生", label: "Person", properties: {} },
          ],
        }),
      },
    });
    expect(counts.nodeCount).toBe(2);
  });

  it("drops nodes that belonged only to a deleted block", () => {
    const counts = countPublishedGraph({
      name: "記事",
      content: doc("残った本文。", "live"),
      curatorialContext: {
        sosWriting: {
          liveGraph: graph({
            nodes: [
              { id: "keep", name: "残る", label: "Concept", properties: {} },
              { id: "gone", name: "消える", label: "Concept", properties: {} },
            ],
            provenance: {
              nodes: [
                { nodeId: "keep", blockIds: ["live"] },
                { nodeId: "gone", blockIds: ["old"] },
              ],
              relationships: [],
            },
            blockExtractions: {
              live: { nodeIds: ["keep"], relationshipIds: [] },
              old: { nodeIds: ["gone"], relationshipIds: [] },
            },
          }),
        },
      },
    });
    expect(counts).toEqual({ nodeCount: 1, relationshipCount: 0 });
  });
});

describe("conceptDocumentHasCommentary", () => {
  it("treats a title-only document as empty", () => {
    expect(
      conceptDocumentHasCommentary(doc("桶屋"), ["桶屋", "oke"]),
    ).toBe(false);
    expect(
      conceptDocumentHasCommentary(doc("桶屋は工房です。"), ["桶屋"]),
    ).toBe(true);
  });
});

describe("buildWorkspaceListMeta", () => {
  it("keeps the small writing fields and omits the live graph", () => {
    const meta = buildWorkspaceListMeta({
      name: "美大生",
      sourceKey: "art-universities",
      content: doc("本文"),
      curatorialContext: {
        sosWriting: {
          sectionId: "origin",
          theme: "はじまり",
          outlineOrder: 2,
          status: "draft",
          title: "美大生",
          liveGraph: graph({
            nodes: [{ id: "n1", name: "美大", label: "Concept", properties: {} }],
          }),
        },
      },
    });
    expect(meta).toEqual({
      sectionId: "origin",
      theme: "はじまり",
      outlineOrder: 2,
      writingStatus: "draft",
      title: "美大生",
    });
    expect(JSON.stringify(meta)).not.toContain("liveGraph");
  });
});

describe("summary payload", () => {
  it("is much smaller than the workspace row the list used to return", () => {
    const nodes = Array.from({ length: 30 }, (_, index) => ({
      id: `n${index}`,
      name: `概念${index}`,
      label: "Concept",
      properties: { note: "x".repeat(400) },
    }));
    const content = doc("相模原の美大生。".repeat(80));
    const curatorialContext = {
      sosWriting: {
        sectionId: "origin",
        liveGraph: graph({ nodes }),
      },
    };
    const full = JSON.stringify({
      id: "ws",
      source: "sos-research",
      sourceKey: "art",
      name: "美大生",
      description: null,
      status: "DRAFT",
      content,
      curatorialContext,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
    });
    const summary = JSON.stringify(
      summarizeWorkspace({
        id: "ws",
        source: "sos-research",
        sourceKey: "art",
        name: "美大生",
        description: null,
        status: "DRAFT",
        content,
        curatorialContext,
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-02T00:00:00.000Z",
      }),
    );
    expect(Buffer.byteLength(summary)).toBeLessThan(Buffer.byteLength(full) / 20);
  });
});
