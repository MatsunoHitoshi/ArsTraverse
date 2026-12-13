import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { backfillWorkspaceActivity } from "./activity-read-model";
import {
  backfillWorkspaceReadModels,
  workspaceBackfillSelect,
  workspaceReadModelUpdateSql,
  writingHistoryBackfillSelect,
  writingHistoryReadModelUpdateSql,
  type BackfillReadModelDb,
  type WorkspaceBackfillSource,
  type WritingHistoryBackfillSource,
} from "../../../../scripts/backfill-workspace-read-models";
import {
  buildWorkspaceListMeta,
  countPublishedGraph,
} from "./workspace-summary";
import { readLiveGraphFromCuratorialContext } from "./workspace-graph-history";

const WORKSPACE_UPDATED_AT = "2019-04-05T06:07:08.009Z";
const HISTORY_CREATED_AT = "2018-01-02T03:04:05.006Z";
const LATER_HISTORY_CREATED_AT = "2018-02-03T04:05:06.007Z";

const WORKSPACE_SQL =
  'UPDATE "Workspace" SET "publishedNodeCount" = ?, "publishedRelationshipCount" = ?, "listMeta" = CAST(? AS JSONB), "activityBaseline" = CAST(? AS JSONB), "pendingActivityCounts" = CAST(? AS JSONB) WHERE "id" = ?';

const HISTORY_SQL =
  'UPDATE "WritingHistory" SET "activityCounts" = CAST(? AS JSONB), "gapActivityCounts" = CAST(? AS JSONB), "usageSnapshot" = CAST(? AS JSONB) WHERE "id" = ?';

function compactSql(query: Prisma.Sql): string {
  return query.strings.join("?").replace(/\s+/g, " ").trim();
}

function containsMarker(value: unknown, marker: string): boolean {
  if (value instanceof Date) return value.toISOString().includes(marker);
  if (typeof value === "string") return value.includes(marker);
  if (Array.isArray(value)) return value.some((item) => containsMarker(item, marker));
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((item) => containsMarker(item, marker));
  }
  return false;
}

function assertTimestampsUntouched(query: Prisma.Sql) {
  const text = compactSql(query);
  expect(text).not.toMatch(/updatedAt|createdAt/);
  expect(containsMarker(query.strings, WORKSPACE_UPDATED_AT)).toBe(false);
  expect(containsMarker(query.strings, HISTORY_CREATED_AT)).toBe(false);
  expect(containsMarker(query.values, WORKSPACE_UPDATED_AT)).toBe(false);
  expect(containsMarker(query.values, HISTORY_CREATED_AT)).toBe(false);
  expect(containsMarker(query.values, LATER_HISTORY_CREATED_AT)).toBe(false);
}

const liveGraph = {
  nodes: [{ id: "n1", name: "Alpha", label: "Concept", properties: {} }],
  relationships: [],
};

function workspaceRow(
  id: string,
): WorkspaceBackfillSource & { updatedAt: Date } {
  return {
    id,
    name: "Alpha",
    sourceKey: "alpha",
    content: null,
    curatorialContext: {
      sosWriting: {
        sectionId: "section-1",
        theme: "theme-1",
        title: "Alpha",
        status: "draft",
        outlineOrder: 2,
        liveGraph,
      },
    },
    updatedAt: new Date(WORKSPACE_UPDATED_AT),
  };
}

function historyRow(
  id: string,
  workspaceId: string,
  createdAt: string,
): WritingHistoryBackfillSource {
  return {
    id,
    workspaceId,
    createdAt: new Date(createdAt),
    previousContent: null,
    currentContent: { type: "doc", content: [] },
    previousGraph: null,
    currentGraph: liveGraph,
  };
}

function harness(input: {
  workspaces: Array<WorkspaceBackfillSource & { updatedAt: Date }>;
  histories: WritingHistoryBackfillSource[];
}) {
  const workspaceArgs: unknown[] = [];
  const historyArgs: unknown[] = [];
  const queries: Prisma.Sql[] = [];
  const db: BackfillReadModelDb = {
    workspace: {
      findMany: (args) => {
        workspaceArgs.push(args);
        return Promise.resolve(input.workspaces);
      },
    },
    writingHistory: {
      findMany: (args) => {
        historyArgs.push(args);
        return Promise.resolve(input.histories);
      },
    },
    $executeRaw: (query) => {
      queries.push(query);
      return Promise.resolve(1);
    },
  };
  return { db, workspaceArgs, historyArgs, queries };
}

describe("workspace read-model backfill SQL", () => {
  it("updates Workspace read-model columns without setting updatedAt", () => {
    const query = workspaceReadModelUpdateSql({
      id: "ws-1",
      publishedNodeCount: 3,
      publishedRelationshipCount: 4,
      listMeta: { sectionId: "section-1" },
      activityBaseline: { textLength: 1, nodes: [], relationships: [] },
      pendingActivityCounts: {
        manual: 0,
        sketch: 0,
        image: 0,
        promoted: 0,
        llm: 0,
        unknown: 0,
        textAdded: 2,
      },
    });

    expect(compactSql(query)).toBe(WORKSPACE_SQL);
    assertTimestampsUntouched(query);
    expect(query.values).toEqual([
      3,
      4,
      JSON.stringify({ sectionId: "section-1" }),
      JSON.stringify({ textLength: 1, nodes: [], relationships: [] }),
      JSON.stringify({
        manual: 0,
        sketch: 0,
        image: 0,
        promoted: 0,
        llm: 0,
        unknown: 0,
        textAdded: 2,
      }),
      "ws-1",
    ]);
  });

  it("updates WritingHistory read-model columns without setting createdAt", () => {
    const query = writingHistoryReadModelUpdateSql({
      id: "h1",
      activityCounts: {
        manual: 1,
        sketch: 0,
        image: 0,
        promoted: 0,
        llm: 0,
        unknown: 0,
        textAdded: 0,
      },
      gapActivityCounts: {
        manual: 0,
        sketch: 0,
        image: 0,
        promoted: 0,
        llm: 0,
        unknown: 0,
        textAdded: 0,
      },
      usageSnapshot: {
        previousText: "",
        currentText: "a",
        graphEvents: [],
      },
    });

    expect(compactSql(query)).toBe(HISTORY_SQL);
    assertTimestampsUntouched(query);
    expect(query.values.some((value) => value instanceof Date)).toBe(false);
    expect(query.values[3]).toBe("h1");
  });
});

describe("backfillWorkspaceReadModels", () => {
  it("keeps Workspace.updatedAt and WritingHistory.createdAt when applying", async () => {
    const workspaces = [workspaceRow("ws-old"), workspaceRow("ws-new")];
    const histories = [
      historyRow("h-later", "ws-old", LATER_HISTORY_CREATED_AT),
      historyRow("h-earlier", "ws-old", HISTORY_CREATED_AT),
      historyRow("h-orphan", "ws-missing", HISTORY_CREATED_AT),
    ];
    const { db, workspaceArgs, historyArgs, queries } = harness({
      workspaces,
      histories,
    });

    const result = await backfillWorkspaceReadModels(db, { apply: true });

    expect(result).toEqual({ workspaceWrites: 2, historyWrites: 2 });
    expect(workspaceArgs).toEqual([
      { where: { isDeleted: false }, select: workspaceBackfillSelect },
    ]);
    expect(historyArgs).toEqual([{ select: writingHistoryBackfillSelect }]);
    expect(workspaceBackfillSelect).not.toHaveProperty("updatedAt");
    expect(writingHistoryBackfillSelect).not.toHaveProperty("updatedAt");
    expect(queries).toHaveLength(4);

    for (const workspace of workspaces) {
      const graph = readLiveGraphFromCuratorialContext(workspace.curatorialContext);
      const counts = countPublishedGraph({
        name: workspace.name,
        content: workspace.content,
        curatorialContext: workspace.curatorialContext,
      });
      const listMeta = buildWorkspaceListMeta({
        name: workspace.name,
        content: workspace.content,
        curatorialContext: workspace.curatorialContext,
        sourceKey: workspace.sourceKey,
      });
      const filled = backfillWorkspaceActivity({
        content: workspace.content,
        graph,
        histories: histories.filter((history) => history.workspaceId === workspace.id),
      });
      const ownHistories = filled.histories;
      const workspaceQuery = queries.find(
        (query) => compactSql(query) === WORKSPACE_SQL && query.values[5] === workspace.id,
      );
      expect(workspaceQuery).toBeDefined();
      expect(workspaceQuery?.values[0]).toBe(counts.nodeCount);
      expect(workspaceQuery?.values[1]).toBe(counts.relationshipCount);
      expect(JSON.parse(String(workspaceQuery?.values[2]))).toEqual(listMeta);
      expect(JSON.parse(String(workspaceQuery?.values[3]))).toEqual(filled.baseline);
      expect(JSON.parse(String(workspaceQuery?.values[4]))).toEqual(filled.pending);
      expect(counts.nodeCount).toBeGreaterThan(0);

      for (const history of ownHistories) {
        const historyQuery = queries.find(
          (query) => compactSql(query) === HISTORY_SQL && query.values[3] === history.id,
        );
        expect(historyQuery).toBeDefined();
        expect(JSON.parse(String(historyQuery?.values[0]))).toEqual(history.activityCounts);
        expect(JSON.parse(String(historyQuery?.values[1]))).toEqual(history.gapActivityCounts);
        expect(JSON.parse(String(historyQuery?.values[2]))).toEqual(history.usageSnapshot);
      }
    }

    expect(queries.map((query) => query.values.at(-1))).toEqual([
      "ws-old",
      "h-earlier",
      "h-later",
      "ws-new",
    ]);
    for (const query of queries) assertTimestampsUntouched(query);
    expect(queries.some((query) => query.values.includes("h-orphan"))).toBe(false);
  });

  it("does not write in a dry run", async () => {
    const { db, queries } = harness({
      workspaces: [workspaceRow("ws-old")],
      histories: [historyRow("h-earlier", "ws-old", HISTORY_CREATED_AT)],
    });

    const result = await backfillWorkspaceReadModels(db, { apply: false });

    expect(result).toEqual({ workspaceWrites: 1, historyWrites: 1 });
    expect(queries).toEqual([]);
  });
});
