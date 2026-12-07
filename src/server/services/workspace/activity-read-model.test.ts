import { describe, expect, it } from "vitest";
import {
  activityCountsBetween,
  activityPointsFromStored,
  backfillWorkspaceActivity,
  captureActivityBaseline,
  liveActivityPoints,
} from "./activity-read-model";

function doc(text: string) {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: text ? [{ type: "text", text }] : [],
      },
    ],
  };
}

function node(
  id: string,
  name: string,
  properties: Record<string, unknown> = {},
) {
  return { id, name, label: "Concept", properties };
}

function graph(nodes: ReturnType<typeof node>[], extra: Record<string, unknown> = {}) {
  return {
    nodes,
    relationships: [],
    provenance: { nodes: [], relationships: [] },
    blockExtractions: {},
    ...extra,
  };
}

describe("backfillWorkspaceActivity", () => {
  it("matches the live activity points, including gaps and the unsaved tail", () => {
    const firstGraph = graph([
      node("n1", "桶屋", { graphEdit: "added" }),
    ]);
    const secondPrevious = firstGraph;
    const secondCurrent = graph([
      node("n1", "桶屋", { graphEdit: "added" }),
      node("n2", "下書き", { graphEdit: "sketch" }),
      node("n3", "写真", { graphEdit: "sketch", graphSource: "image" }),
    ]);
    const workspaceGraph = graph(
      [
        node("n1", "桶屋", { graphEdit: "added" }),
        node("n2", "下書き", {}),
        node("n4", "抽出", {}),
      ],
      {
        provenance: {
          nodes: [{ nodeId: "n2", blockIds: ["b1"] }, { nodeId: "n4", blockIds: ["b1"] }],
          relationships: [],
        },
      },
    );
    const histories = [
      {
        id: "h1",
        createdAt: new Date("2026-10-01T00:00:00.000Z"),
        previousContent: null,
        currentContent: doc("あ"),
        previousGraph: null,
        currentGraph: firstGraph,
      },
      {
        id: "h2",
        createdAt: new Date("2026-10-02T00:00:00.000Z"),
        previousContent: doc("あいう"),
        currentContent: doc("あいうえお"),
        previousGraph: secondPrevious,
        currentGraph: secondCurrent,
      },
    ];
    const workspace = {
      content: doc("あいうえおかきくけこ"),
      graph: workspaceGraph,
      updatedAt: new Date("2026-10-03T00:00:00.000Z"),
    };

    const live = liveActivityPoints({
      slug: "oke",
      title: "桶屋",
      histories,
      workspace,
    });
    const filled = backfillWorkspaceActivity({
      content: workspace.content,
      graph: workspace.graph,
      histories,
    });
    const stored = activityPointsFromStored({
      workspaces: [
        {
          id: "ws",
          slug: "oke",
          title: "桶屋",
          updatedAt: workspace.updatedAt,
          pending: filled.pending,
        },
      ],
      histories: filled.histories.map((history) => ({
        ...history,
        workspaceId: "ws",
        createdAt:
          histories.find((item) => item.id === history.id)?.createdAt ??
          new Date(0),
      })),
      take: 500,
    });

    expect(stored.points).toEqual(live.points);
    expect(stored.truncated).toBe(false);
    expect(filled.baseline).toEqual(
      captureActivityBaseline(histories[1]!.currentContent, histories[1]!.currentGraph),
    );
    const added = activityCountsBetween({
      previousContent: histories[1]!.previousContent,
      previousGraph: histories[1]!.previousGraph,
      currentContent: histories[1]!.currentContent,
      currentGraph: histories[1]!.currentGraph,
    });
    expect(filled.histories[1]?.activityCounts).toEqual(added);
    expect(added.sketch).toBeGreaterThan(0);
    expect(added.image).toBeGreaterThan(0);
    expect(added.manual).toBe(0);
  });

  it("does not emit the gap before the oldest row inside a truncated window", () => {
    const histories = [1, 2, 3].map((index) => ({
      id: `h${index}`,
      createdAt: new Date(`2026-10-0${index}T00:00:00.000Z`),
      previousContent: doc("a".repeat(index)),
      currentContent: doc("a".repeat(index + 3)),
      previousGraph: graph([node("n1", "語", { graphEdit: "added" })]),
      currentGraph: graph([
        node("n1", "語", { graphEdit: "added" }),
        node(`n${index}`, `追加${index}`, { graphEdit: "added" }),
      ]),
    }));
    const workspace = {
      content: doc("aaaaaaaaaa"),
      graph: histories[2]!.currentGraph,
      updatedAt: new Date("2026-10-04T00:00:00.000Z"),
    };
    const live = liveActivityPoints({
      slug: "oke",
      title: "桶屋",
      histories,
      workspace,
      take: 2,
    });
    const filled = backfillWorkspaceActivity({
      content: workspace.content,
      graph: workspace.graph,
      histories,
    });
    const stored = activityPointsFromStored({
      workspaces: [
        {
          id: "ws",
          slug: "oke",
          title: "桶屋",
          updatedAt: workspace.updatedAt,
          pending: filled.pending,
        },
      ],
      histories: filled.histories.map((history) => ({
        ...history,
        workspaceId: "ws",
        createdAt:
          histories.find((item) => item.id === history.id)?.createdAt ??
          new Date(0),
      })),
      take: 2,
    });
    expect(stored.truncated).toBe(true);
    expect(stored.points).toEqual(live.points);
  });
});
