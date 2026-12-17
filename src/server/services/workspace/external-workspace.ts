import {
  Prisma,
  type PrismaClient,
  type WorkspaceStatus,
} from "@prisma/client";
import {
  recordWritingHistoryIfNeeded,
  resolveWritingHistorySnapshot,
  tiptapPlainText,
  tiptapPlainTextPreview,
} from "./writing-history";
import { PUBLIC_USER_SELECT } from "@/server/lib/user-select";
import {
  classifyGraphEvents,
  diffLiveGraphs,
  graphDiffHasChanges,
  readConceptRedirect,
  readLiveGraphFromCuratorialContext,
  snapshotGraphForHistory,
  splitConceptRedirectSnapshot,
  summarizeWorkspaceGraphDiff,
  withConceptRedirect,
  withLiveGraphInCuratorialContext,
  type WorkspaceGraphDiff,
  type WorkspaceGraphEvent,
} from "./workspace-graph-history";
import {
  expandUsageLogEntries,
  parseUnrecordedHistoryId,
} from "./usage-log-entries";
import {
  countGraphAdditions,
  hasActivity,
  textAddedLength,
  type WritingActivityPoint,
} from "./usage-activity";
import {
  activityCountsAgainstBaseline,
  activityPointsFromStored,
  EMPTY_ACTIVITY_COUNTS,
  parseActivityBaseline,
  parseActivityCounts,
  parseUsageSnapshot,
  type ActivityBaseline,
  type ActivityCounts,
} from "./activity-read-model";
import {
  buildWorkspaceListMeta,
  countPublishedGraph,
  type WorkspaceListMeta,
} from "./workspace-summary";

/**
 * この API を通る Workspace は、認証済みユーザーなら読んで書き換えられる。
 * 未認証は各ルートが 401 を返す。所有者や共同編集者かどうかでは拒まない。
 */

export type ExternalWorkspaceDto = {
  id: string;
  source: string | null;
  sourceKey: string | null;
  name: string;
  description: string | null;
  status: WorkspaceStatus;
  content: unknown;
  curatorialContext: unknown;
  createdAt: string;
  updatedAt: string;
};

/** 一覧・目次用。本文とキュレトリアルコンテキストは含まない。 */
export type ExternalWorkspaceSummaryDto = {
  id: string;
  source: string | null;
  sourceKey: string | null;
  name: string;
  description: string | null;
  status: WorkspaceStatus;
  createdAt: string;
  updatedAt: string;
  publishedNodeCount: number | null;
  publishedRelationshipCount: number | null;
  listMeta: WorkspaceListMeta | null;
};

/** 統合グラフ用。ライブグラフと、揃えに使う本文だけ。 */
export type ExternalWorkspaceGraphDto = {
  id: string;
  source: string | null;
  sourceKey: string | null;
  name: string;
  updatedAt: string;
  content: unknown;
  liveGraph: unknown;
};

export type WorkspaceWriteAck = {
  id: string;
  source: string | null;
  sourceKey: string | null;
  updatedAt: string;
};

export class WorkspaceWriteConflictError extends Error {
  readonly statusCode = 409;
  constructor(readonly workspace: WorkspaceWriteAck) {
    super("workspace was updated");
    this.name = "WorkspaceWriteConflictError";
  }
}

export const WRITING_USAGE_LOG_MAX = 500;
export const WRITING_USAGE_LOG_ALL_DEFAULT = 2000;
export const WRITING_USAGE_LOG_ALL_MAX = 5000;

export type ExternalWritingUsageLogDto = {
  id: string;
  workspaceId: string;
  changeDescription: string | null;
  previousText: string;
  currentText: string;
  graphEvents: WorkspaceGraphEvent[];
  createdAt: string;
  changedBy: { id: string; name: string | null; image: string | null };
};

export type ExternalWritingUsageLogAllDto = ExternalWritingUsageLogDto & {
  source: string;
  sourceKey: string;
  title: string;
};

/** Cursor for pages older than the previous page (exclusive). */
export type UsageLogAllCursor = {
  createdAt: string;
  id: string;
};

export function parseUsageLogAllCursor(input: {
  createdAt: string | null | undefined;
  id: string | null | undefined;
}): UsageLogAllCursor | null {
  const createdAt = input.createdAt?.trim() ?? "";
  const id = input.id?.trim() ?? "";
  if (!createdAt && !id) return null;
  if (!createdAt || !id) {
    throw new Error("beforeCreatedAt and beforeId are both required");
  }
  const at = Date.parse(createdAt);
  if (!Number.isFinite(at)) {
    throw new Error("beforeCreatedAt is invalid");
  }
  return { createdAt: new Date(at).toISOString(), id };
}

export type ExternalWritingHistoryDto = {
  id: string;
  workspaceId: string;
  changeDescription: string | null;
  preview: string;
  previousPreview: string;
  previousText: string;
  currentText: string;
  hasGraph: boolean;
  graphSummary: string;
  graphDiff: WorkspaceGraphDiff | null;
  createdAt: string;
  changedBy: { id: string; name: string | null; image: string | null };
};

function toIso(value: Date): string {
  return value.toISOString();
}

function toDto(workspace: {
  id: string;
  source: string | null;
  sourceKey: string | null;
  name: string;
  description: string | null;
  status: WorkspaceStatus;
  content: Prisma.JsonValue;
  curatorialContext: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}): ExternalWorkspaceDto {
  return {
    id: workspace.id,
    source: workspace.source,
    sourceKey: workspace.sourceKey,
    name: workspace.name,
    description: workspace.description,
    status: workspace.status,
    content: workspace.content,
    curatorialContext: workspace.curatorialContext,
    createdAt: toIso(workspace.createdAt),
    updatedAt: toIso(workspace.updatedAt),
  };
}

const workspaceSelect = {
  id: true,
  source: true,
  sourceKey: true,
  name: true,
  description: true,
  status: true,
  content: true,
  curatorialContext: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.WorkspaceSelect;

export async function listWorkspacesBySource(input: {
  db: PrismaClient;
  source: string;
  userId: string;
}): Promise<ExternalWorkspaceDto[]> {
  const workspaces = await input.db.workspace.findMany({
    where: {
      source: input.source,
      isDeleted: false,
    },
    select: workspaceSelect,
    orderBy: { updatedAt: "desc" },
  });
  return workspaces.map(toDto);
}

const summarySelect = {
  id: true,
  source: true,
  sourceKey: true,
  name: true,
  description: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  publishedNodeCount: true,
  publishedRelationshipCount: true,
  listMeta: true,
} satisfies Prisma.WorkspaceSelect;

function toSummary(workspace: {
  id: string;
  source: string | null;
  sourceKey: string | null;
  name: string;
  description: string | null;
  status: WorkspaceStatus;
  createdAt: Date;
  updatedAt: Date;
  publishedNodeCount: number | null;
  publishedRelationshipCount: number | null;
  listMeta: Prisma.JsonValue;
}): ExternalWorkspaceSummaryDto {
  return {
    id: workspace.id,
    source: workspace.source,
    sourceKey: workspace.sourceKey,
    name: workspace.name,
    description: workspace.description,
    status: workspace.status,
    createdAt: toIso(workspace.createdAt),
    updatedAt: toIso(workspace.updatedAt),
    publishedNodeCount: workspace.publishedNodeCount,
    publishedRelationshipCount: workspace.publishedRelationshipCount,
    listMeta: isListMeta(workspace.listMeta) ? workspace.listMeta : null,
  };
}

function isListMeta(value: unknown): value is WorkspaceListMeta {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function summarizeWorkspace(workspace: {
  id: string;
  source: string | null;
  sourceKey: string | null;
  name: string;
  description: string | null;
  status: WorkspaceStatus;
  content: unknown;
  curatorialContext: unknown;
  createdAt: string;
  updatedAt: string;
}): ExternalWorkspaceSummaryDto {
  const counts = countPublishedGraph({
    content: workspace.content,
    curatorialContext: workspace.curatorialContext,
    name: workspace.name,
  });
  return {
    id: workspace.id,
    source: workspace.source,
    sourceKey: workspace.sourceKey,
    name: workspace.name,
    description: workspace.description,
    status: workspace.status,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    publishedNodeCount: counts.nodeCount,
    publishedRelationshipCount: counts.relationshipCount,
    listMeta: buildWorkspaceListMeta({
      content: workspace.content,
      curatorialContext: workspace.curatorialContext,
      name: workspace.name,
      sourceKey: workspace.sourceKey,
    }),
  };
}

export function toWorkspaceGraphs(
  workspaces: ExternalWorkspaceDto[],
): ExternalWorkspaceGraphDto[] {
  return workspaces.map((workspace) => ({
    id: workspace.id,
    source: workspace.source,
    sourceKey: workspace.sourceKey,
    name: workspace.name,
    updatedAt: workspace.updatedAt,
    content: workspace.content,
    liveGraph: readLiveGraphFromCuratorialContext(workspace.curatorialContext),
  }));
}

export async function listWorkspaceSummaries(input: {
  db: PrismaClient;
  source: string;
  userId: string;
}): Promise<{ workspaces: ExternalWorkspaceSummaryDto[]; ready: boolean }> {
  const rows = await input.db.workspace.findMany({
    where: { source: input.source, isDeleted: false },
    select: summarySelect,
    orderBy: { updatedAt: "desc" },
  });
  const ready = rows.every(
    (row) =>
      row.publishedNodeCount != null &&
      row.publishedRelationshipCount != null &&
      row.listMeta != null,
  );
  return { ready, workspaces: rows.map(toSummary) };
}

const workspaceIdentitySelect = {
  id: true,
  source: true,
  sourceKey: true,
  name: true,
  description: true,
  status: true,
  isDeleted: true,
  createdAt: true,
  updatedAt: true,
  activityBaseline: true,
  pendingActivityCounts: true,
} satisfies Prisma.WorkspaceSelect;

function sameUpdatedAt(expected: string, actual: Date): boolean {
  const parsed = Date.parse(expected);
  return Number.isFinite(parsed) && parsed === actual.getTime();
}

function summaryData(input: {
  name: string;
  content: unknown;
  curatorialContext: unknown;
  sourceKey: string | null;
}) {
  const counts = countPublishedGraph({
    content: input.content,
    curatorialContext: input.curatorialContext,
    name: input.name,
  });
  return {
    publishedNodeCount: counts.nodeCount,
    publishedRelationshipCount: counts.relationshipCount,
    listMeta: buildWorkspaceListMeta({
      content: input.content,
      curatorialContext: input.curatorialContext,
      name: input.name,
      sourceKey: input.sourceKey,
    }) as Prisma.InputJsonValue,
  };
}

function activityData(input: {
  baseline: ActivityBaseline | null;
  pending: ActivityCounts | null;
}): {
  activityBaseline?: Prisma.InputJsonValue;
  pendingActivityCounts?: Prisma.InputJsonValue;
} {
  return {
    ...(input.baseline
      ? { activityBaseline: input.baseline as unknown as Prisma.InputJsonValue }
      : {}),
    ...(input.pending
      ? {
          pendingActivityCounts:
            input.pending as unknown as Prisma.InputJsonValue,
        }
      : {}),
  };
}

export function workspaceReadModelData(input: {
  name: string;
  content: unknown;
  curatorialContext: unknown;
  sourceKey: string | null;
  baseline?: ActivityBaseline | null;
  pending?: ActivityCounts | null;
}) {
  return {
    ...summaryData({
      name: input.name,
      content: input.content,
      curatorialContext: input.curatorialContext,
      sourceKey: input.sourceKey,
    }),
    ...activityData({
      baseline: input.baseline ?? null,
      pending: input.pending ?? null,
    }),
  };
}

export async function getWorkspaceBySourceKey(input: {
  db: PrismaClient;
  source: string;
  sourceKey: string;
  userId: string;
}): Promise<ExternalWorkspaceDto | null> {
  const workspace = await input.db.workspace.findFirst({
    where: {
      source: input.source,
      sourceKey: input.sourceKey,
      isDeleted: false,
    },
    select: workspaceSelect,
  });
  return workspace ? toDto(workspace) : null;
}

export async function deleteWorkspaceBySource(input: {
  db: PrismaClient;
  source: string;
  sourceKey: string;
  userId: string;
}): Promise<{ deleted: boolean }> {
  const existing = await input.db.workspace.findUnique({
    where: {
      source_sourceKey: {
        source: input.source,
        sourceKey: input.sourceKey,
      },
    },
    select: { id: true, isDeleted: true },
  });
  if (!existing) return { deleted: false };

  if (!existing.isDeleted) {
    await input.db.workspace.update({
      where: { id: existing.id },
      data: { isDeleted: true },
    });
  }
  return { deleted: true };
}

function dtoFromIdentity(
  row: {
    id: string;
    source: string | null;
    sourceKey: string | null;
    name: string;
    description: string | null;
    status: WorkspaceStatus;
    createdAt: Date;
    updatedAt: Date;
  },
  content: unknown,
  curatorialContext: unknown,
): ExternalWorkspaceDto {
  return {
    id: row.id,
    source: row.source,
    sourceKey: row.sourceKey,
    name: row.name,
    description: row.description,
    status: row.status,
    content: content ?? null,
    curatorialContext: curatorialContext ?? null,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export async function upsertWorkspaceBySource(input: {
  db: PrismaClient;
  userId: string;
  source: string;
  sourceKey: string;
  name?: string;
  description?: string | null;
  content?: unknown;
  curatorialContext?: unknown;
  status?: WorkspaceStatus;
  recordHistory?: boolean;
  forceHistory?: boolean;
  changeDescription?: string;
  /** 前回見た updatedAt。違えば書き込まず 409。 */
  expectedUpdatedAt?: string;
  /** ack のときは、返却のために本文を読み直さない。 */
  responseMode?: "full" | "ack";
}): Promise<ExternalWorkspaceDto> {
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== "") {
    if (!Number.isFinite(Date.parse(input.expectedUpdatedAt))) {
      throw new Error("expectedUpdatedAt is invalid");
    }
  }

  const existing = await input.db.workspace.findUnique({
    where: {
      source_sourceKey: {
        source: input.source,
        sourceKey: input.sourceKey,
      },
    },
    select: workspaceIdentitySelect,
  });

  if (
    existing &&
    input.expectedUpdatedAt &&
    !sameUpdatedAt(input.expectedUpdatedAt, existing.updatedAt)
  ) {
    throw new WorkspaceWriteConflictError({
      id: existing.id,
      source: existing.source,
      sourceKey: existing.sourceKey,
      updatedAt: toIso(existing.updatedAt),
    });
  }

  const ack = input.responseMode === "ack";
  const recording =
    input.recordHistory !== false && Boolean(existing) && !existing?.isDeleted;
  const needJson =
    recording ||
    (!ack &&
      Boolean(existing) &&
      (input.content === undefined || input.curatorialContext === undefined));
  const snapshots =
    existing && needJson
      ? await input.db.workspace.findUnique({
          where: { id: existing.id },
          select: { content: true, curatorialContext: true },
        })
      : null;

  if (existing) {
    const previousContent = snapshots?.content ?? null;
    const previousContext = snapshots?.curatorialContext ?? null;
    const nextContent =
      input.content !== undefined ? input.content : previousContent;
    const nextContext =
      input.curatorialContext !== undefined
        ? input.curatorialContext
        : previousContext;
    const nextName = existing.isDeleted
      ? input.name?.trim()
        ? input.name.trim()
        : (existing.name ?? input.sourceKey)
      : (input.name ?? existing.name);
    let historyRecorded = false;
    let nextBaseline = parseActivityBaseline(existing.activityBaseline);
    if (recording) {
      const recorded = await recordWritingHistoryIfNeeded({
        db: input.db,
        workspaceId: existing.id,
        previousContent,
        currentContent: nextContent,
        previousGraph: snapshotGraphForHistory(previousContext),
        currentGraph: snapshotGraphForHistory(nextContext),
        contextChanged:
          readConceptRedirect(previousContext) !==
          readConceptRedirect(nextContext),
        changedById: input.userId,
        changeDescription: input.changeDescription,
        force: input.forceHistory,
        baseline: nextBaseline,
      });
      historyRecorded = recorded.recorded;
      if (recorded.recorded && recorded.nextBaseline) {
        nextBaseline = recorded.nextBaseline;
      }
    }

    const baseline = parseActivityBaseline(existing.activityBaseline);
    const contentTouched =
      input.content !== undefined || input.curatorialContext !== undefined;
    const pending = historyRecorded
      ? EMPTY_ACTIVITY_COUNTS
      : contentTouched && baseline
        ? activityCountsAgainstBaseline(
            baseline,
            nextContent,
            snapshotGraphForHistory(nextContext),
          )
        : null;
    const writeBaseline = historyRecorded
      ? nextBaseline
      : contentTouched && baseline
        ? baseline
        : null;

    const updated = await input.db.workspace.update({
      where: { id: existing.id },
      data: {
        ...(existing.isDeleted ? { isDeleted: false } : {}),
        name: nextName,
        description:
          input.description === undefined
            ? existing.description
            : input.description,
        content:
          input.content === undefined
            ? undefined
            : (input.content as Prisma.InputJsonValue),
        curatorialContext:
          input.curatorialContext === undefined
            ? undefined
            : (input.curatorialContext as Prisma.InputJsonValue),
        status: existing.isDeleted
          ? (input.status ?? "DRAFT")
          : (input.status ?? existing.status),
        ...summaryData({
          name: nextName,
          content: nextContent,
          curatorialContext: nextContext,
          sourceKey: existing.sourceKey,
        }),
        ...activityData({ baseline: writeBaseline, pending }),
      },
      select: workspaceIdentitySelect,
    });
    return dtoFromIdentity(updated, nextContent, nextContext);
  }

  const createdName = input.name?.trim() ? input.name.trim() : input.sourceKey;
  const created = await input.db.workspace.create({
    data: {
      name: createdName,
      description: input.description ?? undefined,
      status: input.status ?? "DRAFT",
      source: input.source,
      sourceKey: input.sourceKey,
      content: (input.content as Prisma.InputJsonValue) ?? undefined,
      curatorialContext:
        (input.curatorialContext as Prisma.InputJsonValue) ?? undefined,
      user: { connect: { id: input.userId } },
      ...summaryData({
        name: createdName,
        content: input.content ?? null,
        curatorialContext: input.curatorialContext ?? null,
        sourceKey: input.sourceKey,
      }),
    },
    select: workspaceIdentitySelect,
  });

  const content = input.content ?? null;
  const context = input.curatorialContext ?? null;
  if (input.recordHistory !== false) {
    const recorded = await recordWritingHistoryIfNeeded({
      db: input.db,
      workspaceId: created.id,
      previousContent: null,
      currentContent: input.content ?? null,
      previousGraph: null,
      currentGraph: snapshotGraphForHistory(input.curatorialContext),
      changedById: input.userId,
      changeDescription: input.changeDescription ?? "執筆を作成しました",
      force: true,
      baseline: null,
    });
    if (recorded.recorded && recorded.nextBaseline) {
      const stamped = await input.db.workspace.update({
        where: { id: created.id },
        data: activityData({
          baseline: recorded.nextBaseline,
          pending: EMPTY_ACTIVITY_COUNTS,
        }),
        select: workspaceIdentitySelect,
      });
      return dtoFromIdentity(stamped, content, context);
    }
  }

  return dtoFromIdentity(created, content, context);
}

export async function listWritingHistory(input: {
  db: PrismaClient;
  workspaceId: string;
  userId: string;
  take?: number;
}): Promise<ExternalWritingHistoryDto[]> {
  const workspace = await input.db.workspace.findFirst({
    where: {
      id: input.workspaceId,
      isDeleted: false,
    },
    select: { id: true },
  });
  if (!workspace) {
    throw new Error("Workspace not found or access denied");
  }

  const histories = await input.db.writingHistory.findMany({
    where: { workspaceId: input.workspaceId },
    orderBy: { createdAt: "desc" },
    take: input.take ?? 50,
    include: {
      changedBy: { select: PUBLIC_USER_SELECT },
    },
  });

  return histories.map((history) => {
    const snapshot = resolveWritingHistorySnapshot({
      history,
      timeline: histories,
    });
    const graphDiff = diffLiveGraphs(
      history.previousGraph,
      history.currentGraph,
    );
    const hasGraph = snapshot.graph != null;
    return {
      id: history.id,
      workspaceId: history.workspaceId,
      changeDescription: history.changeDescription,
      preview: tiptapPlainTextPreview(history.currentContent),
      previousPreview: tiptapPlainTextPreview(history.previousContent),
      previousText: tiptapPlainText(history.previousContent),
      currentText: tiptapPlainText(history.currentContent),
      hasGraph,
      graphSummary: hasGraph ? summarizeWorkspaceGraphDiff(graphDiff) : "",
      graphDiff: hasGraph && graphDiffHasChanges(graphDiff) ? graphDiff : null,
      createdAt: toIso(history.createdAt),
      changedBy: {
        id: history.changedBy.id,
        name: history.changedBy.name,
        image: history.changedBy.image,
      },
    };
  });
}

function clampUsageLogTake(take: number | undefined): number {
  if (!Number.isFinite(take)) return WRITING_USAGE_LOG_MAX;
  return Math.min(WRITING_USAGE_LOG_MAX, Math.max(1, Math.floor(take ?? WRITING_USAGE_LOG_MAX)));
}

export function clampUsageLogAllTake(take: number | undefined): number {
  if (!Number.isFinite(take)) return WRITING_USAGE_LOG_ALL_DEFAULT;
  return Math.min(
    WRITING_USAGE_LOG_ALL_MAX,
    Math.max(1, Math.floor(take ?? WRITING_USAGE_LOG_ALL_DEFAULT)),
  );
}

/** Comma-separated sources → unique trimmed list (empty parts dropped). */
export function parseUsageLogAllSources(raw: string | null | undefined): string[] {
  const parts = (raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set(parts)];
}

async function assertWritingHistoryAccess(input: {
  db: PrismaClient;
  workspaceId: string;
  userId: string;
}): Promise<void> {
  const workspace = await input.db.workspace.findFirst({
    where: {
      id: input.workspaceId,
      isDeleted: false,
    },
    select: { id: true },
  });
  if (!workspace) {
    throw new Error("Workspace not found or access denied");
  }
}

export async function listWritingUsageLog(input: {
  db: PrismaClient;
  workspaceId: string;
  userId: string;
  take?: number;
}): Promise<{ histories: ExternalWritingUsageLogDto[]; truncated: boolean }> {
  await assertWritingHistoryAccess(input);
  const take = clampUsageLogTake(input.take);
  const histories = await input.db.writingHistory.findMany({
    where: { workspaceId: input.workspaceId },
    orderBy: { createdAt: "desc" },
    take: take + 1,
    include: {
      changedBy: { select: PUBLIC_USER_SELECT },
    },
  });
  const truncated = histories.length > take;
  const page = histories.slice(0, take);
  const workspace = await input.db.workspace.findFirst({
    where: {
      id: input.workspaceId,
      isDeleted: false,
    },
    select: {
      content: true,
      curatorialContext: true,
      updatedAt: true,
    },
  });
  const expanded = expandUsageLogEntries({
    histories: page.map((history) => ({
      id: history.id,
      workspaceId: history.workspaceId,
      changeDescription: history.changeDescription,
      previousContent: history.previousContent,
      currentContent: history.currentContent,
      previousGraph: history.previousGraph,
      currentGraph: history.currentGraph,
      createdAt: history.createdAt,
      changedBy: {
        id: history.changedBy.id,
        name: history.changedBy.name,
        image: history.changedBy.image,
      },
    })),
    workspace: workspace
      ? {
          workspaceId: input.workspaceId,
          content: workspace.content,
          graph: readLiveGraphFromCuratorialContext(workspace.curatorialContext),
          updatedAt: workspace.updatedAt,
        }
      : null,
  });
  return {
    truncated,
    histories: expanded.map((entry) => ({
      ...entry,
      createdAt: toIso(entry.createdAt),
    })),
  };
}

export async function listWritingUsageLogBySources(input: {
  db: PrismaClient;
  userId: string;
  sources: string[];
  take?: number;
  before?: UsageLogAllCursor | null;
  since?: Date | null;
}): Promise<{
  histories: ExternalWritingUsageLogAllDto[];
  truncated: boolean;
  nextBefore: UsageLogAllCursor | null;
}> {
  if (input.sources.length === 0) {
    throw new Error("sources query is required");
  }
  const take = clampUsageLogAllTake(input.take);
  const beforeAt = input.before
    ? new Date(input.before.createdAt)
    : null;
  const beforeId = input.before?.id?.trim() ?? null;
  if (input.before && (!beforeAt || !Number.isFinite(beforeAt.getTime()) || !beforeId)) {
    throw new Error("before cursor is invalid");
  }
  const since =
    input.since && Number.isFinite(input.since.getTime()) ? input.since : null;
  if (await usageSnapshotsReady(input.db, input.sources)) {
    return listUsageLogFromSnapshots({
      db: input.db,
      sources: input.sources,
      take,
      beforeAt,
      beforeId,
      since,
    });
  }

  const histories = await input.db.writingHistory.findMany({
    where: usageLogWhere({
      sources: input.sources,
      beforeAt,
      beforeId,
      since,
    }),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    include: {
      changedBy: { select: PUBLIC_USER_SELECT },
      workspace: {
        select: {
          id: true,
          source: true,
          sourceKey: true,
          name: true,
        },
      },
    },
  });
  const truncated = histories.length > take;
  const page = histories.slice(0, take);
  const oldest = page[page.length - 1];
  const nextBefore =
    truncated && oldest
      ? { createdAt: toIso(oldest.createdAt), id: oldest.id }
      : null;

  // Recorded WritingHistory rows only. Interval / current-save synthesis is
  // skipped so cursor paging stays complete across pages (no boundary gaps).
  const combined: ExternalWritingUsageLogAllDto[] = [];
  for (const history of page) {
    const source = history.workspace.source;
    const sourceKey = history.workspace.sourceKey?.trim();
    if (!source || !sourceKey) continue;
    combined.push({
      id: history.id,
      workspaceId: history.workspaceId,
      changeDescription: history.changeDescription,
      previousText: tiptapPlainText(history.previousContent),
      currentText: tiptapPlainText(history.currentContent),
      graphEvents: classifyGraphEvents(
        history.previousGraph,
        history.currentGraph,
      ),
      createdAt: toIso(history.createdAt),
      changedBy: {
        id: history.changedBy.id,
        name: history.changedBy.name,
        image: history.changedBy.image,
      },
      source,
      sourceKey,
      title: history.workspace.name,
    });
  }

  return { histories: combined, truncated, nextBefore };
}

const ACTIVITY_ACTOR = { id: "activity", name: null, image: null };

function delegateHasFindFirst(
  db: PrismaClient,
  model: "writingHistory" | "workspace",
): boolean {
  const delegate = db[model] as { findFirst?: unknown } | undefined;
  return typeof delegate?.findFirst === "function";
}

function usageLogWhere(input: {
  sources: string[];
  beforeAt: Date | null;
  beforeId: string | null;
  since: Date | null;
}): Prisma.WritingHistoryWhereInput {
  return {
    workspace: {
      isDeleted: false,
      source: { in: input.sources },
    },
    ...(input.since ? { createdAt: { gte: input.since } } : {}),
    ...(input.beforeAt && input.beforeId
      ? {
          OR: [
            { createdAt: { lt: input.beforeAt } },
            {
              AND: [
                { createdAt: input.beforeAt },
                { id: { lt: input.beforeId } },
              ],
            },
          ],
        }
      : {}),
  };
}

async function usageSnapshotsReady(
  db: PrismaClient,
  sources: string[],
): Promise<boolean> {
  if (!delegateHasFindFirst(db, "writingHistory")) return false;
  const missing = await db.writingHistory.findFirst({
    where: {
      workspace: { isDeleted: false, source: { in: sources } },
      usageSnapshot: { equals: Prisma.DbNull },
    },
    select: { id: true },
  });
  return !missing;
}

async function listUsageLogFromSnapshots(input: {
  db: PrismaClient;
  sources: string[];
  take: number;
  beforeAt: Date | null;
  beforeId: string | null;
  since: Date | null;
}): Promise<{
  histories: ExternalWritingUsageLogAllDto[];
  truncated: boolean;
  nextBefore: UsageLogAllCursor | null;
}> {
  const histories = await input.db.writingHistory.findMany({
    where: usageLogWhere(input),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: input.take + 1,
    select: {
      id: true,
      workspaceId: true,
      changeDescription: true,
      createdAt: true,
      usageSnapshot: true,
      changedBy: { select: PUBLIC_USER_SELECT },
      workspace: {
        select: { source: true, sourceKey: true, name: true },
      },
    },
  });
  const truncated = histories.length > input.take;
  const page = histories.slice(0, input.take);
  const oldest = page[page.length - 1];
  const nextBefore =
    truncated && oldest
      ? { createdAt: toIso(oldest.createdAt), id: oldest.id }
      : null;
  const combined: ExternalWritingUsageLogAllDto[] = [];
  for (const history of page) {
    const source = history.workspace.source;
    const sourceKey = history.workspace.sourceKey?.trim();
    const snapshot = parseUsageSnapshot(history.usageSnapshot);
    if (!source || !sourceKey || !snapshot) continue;
    combined.push({
      id: history.id,
      workspaceId: history.workspaceId,
      changeDescription: history.changeDescription,
      previousText: snapshot.previousText,
      currentText: snapshot.currentText,
      graphEvents: snapshot.graphEvents,
      createdAt: toIso(history.createdAt),
      changedBy: {
        id: history.changedBy.id,
        name: history.changedBy.name,
        image: history.changedBy.image,
      },
      source,
      sourceKey,
      title: history.workspace.name,
    });
  }
  return { histories: combined, truncated, nextBefore };
}

async function activityReadModelReady(
  db: PrismaClient,
  source: string,
): Promise<boolean> {
  if (
    !delegateHasFindFirst(db, "writingHistory") ||
    !delegateHasFindFirst(db, "workspace")
  ) {
    return false;
  }
  const [historyMissing, pendingMissing] = await Promise.all([
    db.writingHistory.findFirst({
      where: {
        workspace: { source, isDeleted: false },
        OR: [
          { activityCounts: { equals: Prisma.DbNull } },
          { gapActivityCounts: { equals: Prisma.DbNull } },
        ],
      },
      select: { id: true },
    }),
    db.workspace.findFirst({
      where: {
        source,
        isDeleted: false,
        pendingActivityCounts: { equals: Prisma.DbNull },
      },
      select: { id: true },
    }),
  ]);
  return !historyMissing && !pendingMissing;
}

async function listActivityFromReadModel(input: {
  db: PrismaClient;
  source: string;
}): Promise<{ points: WritingActivityPoint[]; truncated: boolean }> {
  const workspaces = await input.db.workspace.findMany({
    where: { source: input.source, isDeleted: false },
    select: {
      id: true,
      name: true,
      sourceKey: true,
      updatedAt: true,
      pendingActivityCounts: true,
    },
  });
  const usable = workspaces.flatMap((workspace) => {
    const slug = workspace.sourceKey?.trim();
    const pending = parseActivityCounts(workspace.pendingActivityCounts);
    if (!slug || !pending) return [];
    return [
      {
        id: workspace.id,
        slug,
        title: workspace.name,
        updatedAt: workspace.updatedAt,
        pending,
      },
    ];
  });
  const histories =
    usable.length === 0
      ? []
      : await input.db.writingHistory.findMany({
          where: { workspaceId: { in: usable.map((workspace) => workspace.id) } },
          select: {
            id: true,
            workspaceId: true,
            createdAt: true,
            activityCounts: true,
            gapActivityCounts: true,
          },
        });
  const stored = histories.flatMap((history) => {
    const activityCounts = parseActivityCounts(history.activityCounts);
    const gapActivityCounts = parseActivityCounts(history.gapActivityCounts);
    if (!activityCounts || !gapActivityCounts) return [];
    return [
      {
        id: history.id,
        workspaceId: history.workspaceId,
        createdAt: history.createdAt,
        activityCounts,
        gapActivityCounts,
      },
    ];
  });
  return activityPointsFromStored({
    workspaces: usable,
    histories: stored,
    take: WRITING_USAGE_LOG_MAX,
  });
}

export async function listWritingUsageActivity(input: {
  db: PrismaClient;
  userId: string;
  source: string;
  /** この時刻以降の点だけ。未指定なら従来どおり。 */
  since?: Date | null;
}): Promise<{ points: WritingActivityPoint[]; truncated: boolean }> {
  const loaded = (await activityReadModelReady(input.db, input.source))
    ? await listActivityFromReadModel(input)
    : await listActivityFromGraphs(input);
  if (!input.since || !Number.isFinite(input.since.getTime())) return loaded;
  const iso = input.since.toISOString();
  return {
    truncated: loaded.truncated,
    points: loaded.points.filter((point) => point.at >= iso),
  };
}

async function listActivityFromGraphs(input: {
  db: PrismaClient;
  userId: string;
  source: string;
}): Promise<{ points: WritingActivityPoint[]; truncated: boolean }> {
  const workspaces = await input.db.workspace.findMany({
    where: {
      source: input.source,
      isDeleted: false,
    },
    select: {
      id: true,
      name: true,
      sourceKey: true,
      content: true,
      curatorialContext: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });
  const take = WRITING_USAGE_LOG_MAX;
  const points: WritingActivityPoint[] = [];
  let truncated = false;
  for (const workspace of workspaces) {
    const slug = workspace.sourceKey?.trim();
    if (!slug) continue;
    const histories = await input.db.writingHistory.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { createdAt: "desc" },
      take: take + 1,
      select: {
        id: true,
        workspaceId: true,
        changeDescription: true,
        previousContent: true,
        currentContent: true,
        previousGraph: true,
        currentGraph: true,
        createdAt: true,
      },
    });
    if (histories.length > take) truncated = true;
    const expanded = expandUsageLogEntries({
      histories: histories.slice(0, take).map((history) => ({
        ...history,
        changedBy: ACTIVITY_ACTOR,
      })),
      workspace: {
        workspaceId: workspace.id,
        content: workspace.content,
        graph: readLiveGraphFromCuratorialContext(workspace.curatorialContext),
        updatedAt: workspace.updatedAt,
      },
    });
    for (const entry of expanded) {
      const counts = countGraphAdditions(entry.graphEvents);
      const textAdded = textAddedLength(entry.previousText, entry.currentText);
      if (!hasActivity(counts, textAdded)) continue;
      points.push({
        at: toIso(entry.createdAt),
        slug,
        title: workspace.name,
        ...counts,
        textAdded,
      });
    }
  }
  points.sort((left, right) => right.at.localeCompare(left.at));
  return { points, truncated };
}

export async function getWritingUsageLogGraph(input: {
  db: PrismaClient;
  workspaceId: string;
  historyId: string;
  userId: string;
}): Promise<unknown> {
  await assertWritingHistoryAccess(input);
  const unrecorded = parseUnrecordedHistoryId(input.historyId);
  if (unrecorded?.kind === "workspace") {
    const workspace = await input.db.workspace.findFirst({
      where: {
        id: input.workspaceId,
        isDeleted: false,
      },
      select: { curatorialContext: true },
    });
    if (!workspace) {
      throw new Error("Workspace not found or access denied");
    }
    return readLiveGraphFromCuratorialContext(workspace.curatorialContext);
  }
  if (unrecorded?.kind === "interval") {
    const newer = await input.db.writingHistory.findFirst({
      where: {
        id: unrecorded.newerId,
        workspaceId: input.workspaceId,
      },
      select: { previousGraph: true },
    });
    if (!newer) {
      throw new Error("Writing history not found");
    }
    return newer.previousGraph;
  }
  const history = await input.db.writingHistory.findFirst({
    where: {
      id: input.historyId,
      workspaceId: input.workspaceId,
    },
    select: { currentGraph: true },
  });
  if (!history) {
    throw new Error("Writing history not found");
  }
  return history.currentGraph;
}

export async function restoreWritingHistory(input: {
  db: PrismaClient;
  workspaceId: string;
  historyId: string;
  userId: string;
}): Promise<ExternalWorkspaceDto> {
  const workspace = await input.db.workspace.findFirst({
    where: {
      id: input.workspaceId,
      isDeleted: false,
    },
  });
  if (!workspace) {
    throw new Error("Workspace not found or access denied");
  }

  const history = await input.db.writingHistory.findFirst({
    where: {
      id: input.historyId,
      workspaceId: input.workspaceId,
    },
  });
  if (!history) {
    throw new Error("Writing history not found");
  }

  const timeline = await input.db.writingHistory.findMany({
    where: { workspaceId: input.workspaceId },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      createdAt: true,
      previousGraph: true,
      currentGraph: true,
    },
  });
  const snapshot = resolveWritingHistorySnapshot({
    history,
    timeline,
  });
  const restoredContent = snapshot.content;
  const split = splitConceptRedirectSnapshot(snapshot.graph);
  const restoredGraph = split.redirect === undefined ? snapshot.graph : split.graph;
  const baseline = parseActivityBaseline(workspace.activityBaseline);
  const recorded = await recordWritingHistoryIfNeeded({
    db: input.db,
    workspaceId: workspace.id,
    previousContent: workspace.content,
    currentContent: restoredContent,
    previousGraph: snapshotGraphForHistory(workspace.curatorialContext),
    currentGraph:
      restoredGraph ??
      readLiveGraphFromCuratorialContext(workspace.curatorialContext),
    changedById: input.userId,
    changeDescription: "履歴から復元しました",
    force: true,
    baseline,
  });

  let nextContext =
    restoredGraph == null
      ? undefined
      : withLiveGraphInCuratorialContext(
          workspace.curatorialContext,
          restoredGraph,
        );
  if (split.redirect !== undefined) {
    const redirected = withConceptRedirect(
      nextContext ?? workspace.curatorialContext,
      split.redirect,
    );
    if (redirected && typeof redirected === "object") {
      nextContext = redirected as typeof nextContext;
    }
  }

  const finalContext = nextContext ?? workspace.curatorialContext;
  const updated = await input.db.workspace.update({
    where: { id: workspace.id },
    data: {
      content: (restoredContent as Prisma.InputJsonValue) ?? undefined,
      curatorialContext:
        nextContext === undefined
          ? undefined
          : (nextContext as Prisma.InputJsonValue),
      ...workspaceReadModelData({
        name: workspace.name,
        content: restoredContent,
        curatorialContext: finalContext,
        sourceKey: workspace.sourceKey,
        baseline: recorded.recorded ? recorded.nextBaseline : null,
        pending: recorded.recorded ? EMPTY_ACTIVITY_COUNTS : null,
      }),
    },
    select: workspaceIdentitySelect,
  });
  return dtoFromIdentity(updated, restoredContent, finalContext);
}

const CURATION_HISTORY_PREFIX = "グラフ整備";

export type CurationHistoryItem = {
  id: string;
  workspaceId: string;
  source: string;
  sourceKey: string;
  title: string;
  changeDescription: string;
  graphSummary: string;
  createdAt: string;
  changedByName: string | null;
  latestHistoryId: string;
  latestChangeDescription: string | null;
};

export async function listCurationHistories(input: {
  db: PrismaClient;
  userId: string;
  sources: string[];
  take?: number;
}): Promise<CurationHistoryItem[]> {
  const take = Math.min(200, Math.max(1, input.take ?? 80));
  const histories = await input.db.writingHistory.findMany({
    where: {
      changeDescription: { startsWith: CURATION_HISTORY_PREFIX },
      workspace: {
        isDeleted: false,
        source: { in: input.sources },
      },
    },
    orderBy: { createdAt: "desc" },
    take,
    include: {
      changedBy: { select: PUBLIC_USER_SELECT },
      workspace: {
        select: { id: true, source: true, sourceKey: true, name: true },
      },
    },
  });
  const workspaceIds = [...new Set(histories.map((item) => item.workspaceId))];
  const latestRows =
    workspaceIds.length === 0
      ? []
      : await input.db.writingHistory.findMany({
          where: { workspaceId: { in: workspaceIds } },
          orderBy: [{ workspaceId: "asc" }, { createdAt: "desc" }, { id: "desc" }],
          distinct: ["workspaceId"],
          select: { id: true, workspaceId: true, changeDescription: true },
        });
  const latestByWorkspace = new Map(
    latestRows.map((item) => [item.workspaceId, item]),
  );
  return histories.flatMap((history) => {
    const source = history.workspace.source;
    const sourceKey = history.workspace.sourceKey?.trim();
    if (!source || !sourceKey) return [];
    const graphDiff = diffLiveGraphs(history.previousGraph, history.currentGraph);
    return [
      {
        id: history.id,
        workspaceId: history.workspaceId,
        source,
        sourceKey,
        title: history.workspace.name,
        changeDescription: history.changeDescription ?? CURATION_HISTORY_PREFIX,
        graphSummary: graphDiffHasChanges(graphDiff)
          ? summarizeWorkspaceGraphDiff(graphDiff)
          : "",
        createdAt: toIso(history.createdAt),
        changedByName: history.changedBy.name,
        latestHistoryId:
          latestByWorkspace.get(history.workspaceId)?.id ?? history.id,
        latestChangeDescription:
          latestByWorkspace.get(history.workspaceId)?.changeDescription ?? null,
      },
    ];
  });
}

export async function undoCurationHistories(input: {
  db: PrismaClient;
  userId: string;
  historyIds: string[];
  sources: string[];
}): Promise<{ undone: number }> {
  const ids = [...new Set(input.historyIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) {
    throw new Error("取り消す履歴がありません");
  }
  const histories = await input.db.writingHistory.findMany({
    where: { id: { in: ids } },
    include: { workspace: true },
  });
  if (histories.length !== ids.length) {
    throw new Error("履歴が見つかりません");
  }
  for (const history of histories) {
    const workspace = history.workspace;
    if (workspace.isDeleted) throw new Error("Workspace not found or access denied");
    if (!workspace.source || !input.sources.includes(workspace.source)) {
      throw new Error("Workspace not found or access denied");
    }
    if (!history.changeDescription?.startsWith(CURATION_HISTORY_PREFIX)) {
      throw new Error("整備以外の履歴は取り消せません");
    }
  }

  const byWorkspace = new Map<string, typeof histories>();
  for (const history of histories) {
    const list = byWorkspace.get(history.workspaceId) ?? [];
    list.push(history);
    byWorkspace.set(history.workspaceId, list);
  }

  await input.db.$transaction(async (tx) => {
    for (const [workspaceId, rows] of byWorkspace) {
      const latest = await tx.writingHistory.findFirst({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });
      if (!latest || !rows.some((row) => row.id === latest.id)) {
        throw new Error("このあとに別の保存があるため、まとめては戻せません");
      }
      const earliest = [...rows].sort((left, right) => {
        const delta = left.createdAt.getTime() - right.createdAt.getTime();
        if (delta !== 0) return delta;
        return left.id.localeCompare(right.id);
      })[0];
      if (!earliest) continue;
      const workspace = earliest.workspace;
      const split = splitConceptRedirectSnapshot(earliest.previousGraph);
      const restoredGraph =
        split.graph ??
        readLiveGraphFromCuratorialContext(workspace.curatorialContext);
      let nextContext = withLiveGraphInCuratorialContext(
        workspace.curatorialContext,
        restoredGraph,
      );
      if (split.redirect !== undefined) {
        const redirected = withConceptRedirect(nextContext, split.redirect);
        if (redirected && typeof redirected === "object") {
          nextContext = redirected as typeof nextContext;
        }
      }
      const baseline = parseActivityBaseline(workspace.activityBaseline);
      const recorded = await recordWritingHistoryIfNeeded({
        db: tx as unknown as PrismaClient,
        workspaceId,
        previousContent: workspace.content,
        currentContent: earliest.previousContent,
        previousGraph: snapshotGraphForHistory(workspace.curatorialContext),
        currentGraph: snapshotGraphForHistory(nextContext),
        contextChanged:
          readConceptRedirect(workspace.curatorialContext) !==
          readConceptRedirect(nextContext),
        changedById: input.userId,
        changeDescription: "整備の変更を取り消しました",
        force: true,
        baseline,
      });
      await tx.workspace.update({
        where: { id: workspaceId },
        data: {
          content:
            earliest.previousContent === null
              ? Prisma.DbNull
              : (earliest.previousContent as Prisma.InputJsonValue),
          curatorialContext: nextContext as Prisma.InputJsonValue,
          ...workspaceReadModelData({
            name: workspace.name,
            content: earliest.previousContent,
            curatorialContext: nextContext,
            sourceKey: workspace.sourceKey,
            baseline: recorded.recorded ? recorded.nextBaseline : null,
            pending: recorded.recorded ? EMPTY_ACTIVITY_COUNTS : null,
          }),
        },
      });
    }
  });

  return { undone: byWorkspace.size };
}

export async function resolveCollaboratorUserId(input: {
  db: PrismaClient;
  userId?: string;
  userEmail?: string;
}): Promise<string> {
  const userId = input.userId?.trim();
  if (userId) return userId;

  const userEmail = input.userEmail?.trim();
  if (!userEmail) {
    throw new Error("userId or userEmail is required");
  }

  const user = await input.db.user.findFirst({
    where: { email: userEmail },
    select: { id: true },
  });
  if (!user) {
    throw new Error("User not found");
  }
  return user.id;
}

export async function addCollaboratorToWorkspace(input: {
  db: PrismaClient;
  workspaceId: string;
  ownerUserId: string;
  collaboratorUserId: string;
}): Promise<{
  workspaceId: string;
  collaborator: {
    id: string;
    name: string | null;
    image: string | null;
  };
}> {
  const workspace = await input.db.workspace.findFirst({
    where: {
      id: input.workspaceId,
      userId: input.ownerUserId,
      isDeleted: false,
    },
  });

  if (!workspace) {
    throw new Error("Workspace not found or access denied");
  }

  if (input.collaboratorUserId === input.ownerUserId) {
    throw new Error("Owner cannot be added as collaborator");
  }

  const collaborator = await input.db.user.findUnique({
    where: { id: input.collaboratorUserId },
    select: PUBLIC_USER_SELECT,
  });
  if (!collaborator) {
    throw new Error("User not found");
  }

  await input.db.workspace.update({
    where: { id: input.workspaceId },
    data: {
      collaborators: {
        connect: { id: input.collaboratorUserId },
      },
    },
  });

  return {
    workspaceId: input.workspaceId,
    collaborator,
  };
}

export type ExternalUserDto = {
  id: string;
  name: string | null;
  image: string | null;
  email: string | null;
};

export async function getExternalAuthenticatedUser(input: {
  db: PrismaClient;
  userId: string;
}): Promise<ExternalUserDto> {
  const user = await input.db.user.findUnique({
    where: { id: input.userId },
    select: {
      id: true,
      name: true,
      image: true,
      email: true,
    },
  });
  if (!user) {
    throw new Error("User not found");
  }
  return user;
}
