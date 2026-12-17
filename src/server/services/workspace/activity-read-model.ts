import { expandUsageLogEntries } from "./usage-log-entries";
import { countGraphAdditions, hasActivity, textAddedLength } from "./usage-activity";
import type { WritingActivityPoint } from "./usage-activity";
import { tiptapPlainText } from "./writing-history";
import {
  classifyGraphEvents,
  isSketchGraphEntity,
  type WorkspaceGraphEvent,
} from "./workspace-graph-history";

export type ActivityCounts = {
  manual: number;
  sketch: number;
  image: number;
  promoted: number;
  llm: number;
  unknown: number;
  textAdded: number;
};

export const EMPTY_ACTIVITY_COUNTS: ActivityCounts = {
  manual: 0,
  sketch: 0,
  image: 0,
  promoted: 0,
  llm: 0,
  unknown: 0,
  textAdded: 0,
};

export type ActivityBaseline = {
  textLength: number;
  nodes: Array<{ id: string; sketch: boolean }>;
  relationships: Array<{ id: string; sketch: boolean }>;
};

export type UsageSnapshot = {
  previousText: string;
  currentText: string;
  graphEvents: WorkspaceGraphEvent[];
};

const EMPTY_BASELINE: ActivityBaseline = {
  textLength: 0,
  nodes: [],
  relationships: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function entityList(
  graph: unknown,
  key: "nodes" | "relationships",
): Array<Record<string, unknown> & { id: string }> {
  if (!isRecord(graph) || !Array.isArray(graph[key])) return [];
  return graph[key].filter(
    (item): item is Record<string, unknown> & { id: string } =>
      isRecord(item) && typeof item.id === "string",
  );
}

export function emptyActivityBaseline(): ActivityBaseline {
  return {
    textLength: 0,
    nodes: [],
    relationships: [],
  };
}

export function captureActivityBaseline(
  content: unknown,
  graph: unknown,
): ActivityBaseline {
  return {
    textLength: tiptapPlainText(content).length,
    nodes: entityList(graph, "nodes").map((node) => ({
      id: node.id,
      sketch: isSketchGraphEntity(node, graph, "node"),
    })),
    relationships: entityList(graph, "relationships").map((rel) => ({
      id: rel.id,
      sketch: isSketchGraphEntity(rel, graph, "relationship"),
    })),
  };
}

export function parseActivityBaseline(value: unknown): ActivityBaseline | null {
  if (!isRecord(value) || !Array.isArray(value.nodes) || !Array.isArray(value.relationships)) {
    return null;
  }
  if (typeof value.textLength !== "number" || !Number.isFinite(value.textLength)) {
    return null;
  }
  const nodes = value.nodes.flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.sketch !== "boolean") {
      return [];
    }
    return [{ id: item.id, sketch: item.sketch }];
  });
  const relationships = value.relationships.flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.sketch !== "boolean") {
      return [];
    }
    return [{ id: item.id, sketch: item.sketch }];
  });
  if (nodes.length !== value.nodes.length || relationships.length !== value.relationships.length) {
    return null;
  }
  return { textLength: value.textLength, nodes, relationships };
}

export function parseActivityCounts(value: unknown): ActivityCounts | null {
  if (!isRecord(value)) return null;
  const keys = ["manual", "sketch", "image", "promoted", "llm", "unknown", "textAdded"] as const;
  const counts = { ...EMPTY_ACTIVITY_COUNTS };
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    counts[key] = raw;
  }
  return counts;
}

function graphFromBaseline(baseline: ActivityBaseline): unknown {
  return {
    nodes: baseline.nodes.map((node) => ({
      id: node.id,
      name: node.id,
      label: "",
      properties: node.sketch ? { graphEdit: "sketch" } : {},
    })),
    relationships: baseline.relationships.map((rel) => ({
      id: rel.id,
      type: "",
      sourceId: "",
      targetId: "",
      properties: rel.sketch ? { graphEdit: "sketch" } : {},
    })),
  };
}

function toActivityCounts(
  events: WorkspaceGraphEvent[],
  previousText: string,
  currentText: string,
): ActivityCounts {
  return {
    ...countGraphAdditions(events),
    textAdded: textAddedLength(previousText, currentText),
  };
}

/** 二つのスナップショットの差分。履歴行の activityCounts と同じ計算。 */
export function activityCountsBetween(input: {
  previousContent: unknown;
  previousGraph: unknown;
  currentContent: unknown;
  currentGraph: unknown;
}): ActivityCounts {
  return toActivityCounts(
    classifyGraphEvents(input.previousGraph, input.currentGraph),
    tiptapPlainText(input.previousContent),
    tiptapPlainText(input.currentContent),
  );
}

/**
 * 基準索引から現在までの追加分。
 * 追加と昇格だけを数えるので、索引（id と下書きフラグ）で足りる。
 */
export function activityCountsAgainstBaseline(
  baseline: ActivityBaseline,
  content: unknown,
  graph: unknown,
): ActivityCounts {
  const additions = countGraphAdditions(
    classifyGraphEvents(graphFromBaseline(baseline), graph),
  );
  return {
    ...additions,
    textAdded: Math.max(0, tiptapPlainText(content).length - baseline.textLength),
  };
}

export function buildUsageSnapshot(input: {
  previousContent: unknown;
  previousGraph: unknown;
  currentContent: unknown;
  currentGraph: unknown;
}): UsageSnapshot {
  return {
    previousText: tiptapPlainText(input.previousContent),
    currentText: tiptapPlainText(input.currentContent),
    graphEvents: classifyGraphEvents(input.previousGraph, input.currentGraph),
  };
}

export function parseUsageSnapshot(value: unknown): UsageSnapshot | null {
  if (!isRecord(value)) return null;
  if (typeof value.previousText !== "string" || typeof value.currentText !== "string") {
    return null;
  }
  if (!Array.isArray(value.graphEvents)) return null;
  return {
    previousText: value.previousText,
    currentText: value.currentText,
    graphEvents: value.graphEvents as WorkspaceGraphEvent[],
  };
}

export function buildHistoryStoredFields(input: {
  baseline: ActivityBaseline | null;
  hadPriorHistory: boolean;
  previousContent: unknown;
  previousGraph: unknown;
  currentContent: unknown;
  currentGraph: unknown;
}): {
  activityCounts: ActivityCounts | null;
  gapActivityCounts: ActivityCounts | null;
  usageSnapshot: UsageSnapshot;
  nextBaseline: ActivityBaseline;
} {
  const usageSnapshot = buildUsageSnapshot(input);
  const nextBaseline = captureActivityBaseline(
    input.currentContent,
    input.currentGraph,
  );
  if (!input.baseline && input.hadPriorHistory) {
    return {
      activityCounts: null,
      gapActivityCounts: null,
      usageSnapshot,
      nextBaseline,
    };
  }
  const baseline = input.baseline ?? EMPTY_BASELINE;
  return {
    activityCounts: activityCountsBetween(input),
    gapActivityCounts: activityCountsAgainstBaseline(
      baseline,
      input.previousContent,
      input.previousGraph,
    ),
    usageSnapshot,
    nextBaseline,
  };
}

export type ActivityHistoryInput = {
  id: string;
  createdAt: Date;
  previousContent: unknown;
  currentContent: unknown;
  previousGraph: unknown;
  currentGraph: unknown;
};

export function backfillWorkspaceActivity(input: {
  content: unknown;
  graph: unknown;
  histories: ActivityHistoryInput[];
}): {
  baseline: ActivityBaseline;
  pending: ActivityCounts;
  histories: Array<{
    id: string;
    activityCounts: ActivityCounts;
    gapActivityCounts: ActivityCounts;
    usageSnapshot: UsageSnapshot;
  }>;
} {
  const ordered = [...input.histories].sort((left, right) => {
    const delta = left.createdAt.getTime() - right.createdAt.getTime();
    if (delta !== 0) return delta;
    return left.id.localeCompare(right.id);
  });
  let baseline = emptyActivityBaseline();
  const histories = ordered.map((history) => {
    const stored = buildHistoryStoredFields({
      baseline,
      hadPriorHistory: false,
      previousContent: history.previousContent,
      previousGraph: history.previousGraph,
      currentContent: history.currentContent,
      currentGraph: history.currentGraph,
    });
    baseline = stored.nextBaseline;
    return {
      id: history.id,
      activityCounts: stored.activityCounts ?? EMPTY_ACTIVITY_COUNTS,
      gapActivityCounts: stored.gapActivityCounts ?? EMPTY_ACTIVITY_COUNTS,
      usageSnapshot: stored.usageSnapshot,
    };
  });
  return {
    baseline,
    pending: activityCountsAgainstBaseline(baseline, input.content, input.graph),
    histories,
  };
}

export type StoredActivityHistory = {
  id: string;
  workspaceId: string;
  createdAt: Date;
  activityCounts: ActivityCounts;
  gapActivityCounts: ActivityCounts;
};

export type StoredActivityWorkspace = {
  id: string;
  slug: string;
  title: string;
  updatedAt: Date;
  pending: ActivityCounts;
};

function pushActivityPoint(
  points: WritingActivityPoint[],
  at: Date,
  workspace: StoredActivityWorkspace,
  counts: ActivityCounts,
) {
  if (!hasActivity(counts, counts.textAdded)) return;
  points.push({
    at: at.toISOString(),
    slug: workspace.slug,
    title: workspace.title,
    manual: counts.manual,
    sketch: counts.sketch,
    image: counts.image,
    promoted: counts.promoted,
    llm: counts.llm,
    unknown: counts.unknown,
    textAdded: counts.textAdded,
  });
}

/**
 * 保存済み件数から活動点を作る。
 * 取得窓の一番古い行の隙間は出さない（その前の履歴が窓に入っていないため）。
 */
export function activityPointsFromStored(input: {
  workspaces: StoredActivityWorkspace[];
  histories: StoredActivityHistory[];
  take: number;
}): { points: WritingActivityPoint[]; truncated: boolean } {
  const byWorkspace = new Map<string, StoredActivityHistory[]>();
  for (const history of input.histories) {
    const list = byWorkspace.get(history.workspaceId) ?? [];
    list.push(history);
    byWorkspace.set(history.workspaceId, list);
  }
  const points: WritingActivityPoint[] = [];
  let truncated = false;
  for (const workspace of input.workspaces) {
    const rows = (byWorkspace.get(workspace.id) ?? []).sort((left, right) => {
      const delta = right.createdAt.getTime() - left.createdAt.getTime();
      if (delta !== 0) return delta;
      return right.id.localeCompare(left.id);
    });
    if (rows.length > input.take) truncated = true;
    const window = rows.slice(0, input.take);
    const oldest = window[window.length - 1];
    for (const row of window) {
      if (row !== oldest) {
        pushActivityPoint(
          points,
          new Date(row.createdAt.getTime() - 1),
          workspace,
          row.gapActivityCounts,
        );
      }
      pushActivityPoint(points, row.createdAt, workspace, row.activityCounts);
    }
    const newest = window[0];
    const pendingAt =
      newest && workspace.updatedAt.getTime() <= newest.createdAt.getTime()
        ? new Date(newest.createdAt.getTime() + 1)
        : workspace.updatedAt;
    pushActivityPoint(points, pendingAt, workspace, workspace.pending);
  }
  points.sort((left, right) => right.at.localeCompare(left.at));
  return { points, truncated };
}

export function liveActivityPoints(input: {
  slug: string;
  title: string;
  histories: ActivityHistoryInput[];
  workspace: { content: unknown; graph: unknown; updatedAt: Date };
  take?: number;
}): { points: WritingActivityPoint[]; truncated: boolean } {
  const take = input.take ?? input.histories.length;
  const newestFirst = [...input.histories].sort((left, right) => {
    const delta = right.createdAt.getTime() - left.createdAt.getTime();
    if (delta !== 0) return delta;
    return right.id.localeCompare(left.id);
  });
  const truncated = newestFirst.length > take;
  const page = newestFirst.slice(0, take);
  const expanded = expandUsageLogEntries({
    histories: page.map((history) => ({
      ...history,
      workspaceId: "ws",
      changeDescription: null,
      changedBy: { id: "activity", name: null, image: null },
    })),
    workspace: {
      workspaceId: "ws",
      content: input.workspace.content,
      graph: input.workspace.graph,
      updatedAt: input.workspace.updatedAt,
    },
  });
  const points: WritingActivityPoint[] = [];
  for (const entry of expanded) {
    const counts = countGraphAdditions(entry.graphEvents);
    const textAdded = textAddedLength(entry.previousText, entry.currentText);
    if (!hasActivity(counts, textAdded)) continue;
    points.push({
      at: entry.createdAt.toISOString(),
      slug: input.slug,
      title: input.title,
      ...counts,
      textAdded,
    });
  }
  points.sort((left, right) => right.at.localeCompare(left.at));
  return { points, truncated };
}
