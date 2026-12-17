/**
 * 公開件数・一覧メタ・活動量・利用ログのスナップショットを既存行へ埋める。
 *
 * Workspace.updatedAt は Prisma の @updatedAt。workspace.update() は data に
 * updatedAt が無いと実行時刻で上書きする。明示した値は Prisma 5.22 のクエリ
 * エンジンでは残るが、これはクライアントの実装であり、バージョンが変わると
 * 明示値を無視し得る。マイグレーションに updatedAt のトリガーは無いので、
 * SET へ updatedAt を書かない UPDATE だけがこの列を変えない。$executeRaw は
 * @updatedAt を注入しない。
 *
 * WritingHistory に @updatedAt は無い。createdAt は @default(now()) で、update
 * では変わらない。同じ不変条件にするため、createdAt を SET しない UPDATE にする。
 *
 * 本番データベースには、このスクリプトをこちらから実行しない。
 * 対象の DATABASE_URL を自分で向けてから、まず乾式で件数だけ確認する。
 *
 *   npx tsx scripts/backfill-workspace-read-models.ts
 *   npx tsx scripts/backfill-workspace-read-models.ts --apply
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  backfillWorkspaceActivity,
  type ActivityBaseline,
  type ActivityCounts,
  type UsageSnapshot,
} from "../src/server/services/workspace/activity-read-model";
import {
  buildWorkspaceListMeta,
  countPublishedGraph,
  type WorkspaceListMeta,
} from "../src/server/services/workspace/workspace-summary";
import { readLiveGraphFromCuratorialContext } from "../src/server/services/workspace/workspace-graph-history";

export const workspaceBackfillSelect = {
  id: true,
  name: true,
  sourceKey: true,
  content: true,
  curatorialContext: true,
} as const;

export const writingHistoryBackfillSelect = {
  id: true,
  workspaceId: true,
  createdAt: true,
  previousContent: true,
  currentContent: true,
  previousGraph: true,
  currentGraph: true,
} as const;

export type WorkspaceBackfillSource = {
  id: string;
  name: string;
  sourceKey: string | null;
  content: unknown;
  curatorialContext: unknown;
};

export type WritingHistoryBackfillSource = {
  id: string;
  workspaceId: string;
  createdAt: Date;
  previousContent: unknown;
  currentContent: unknown;
  previousGraph: unknown;
  currentGraph: unknown;
};

export type BackfillReadModelDb = {
  workspace: {
    findMany(args: {
      where: { isDeleted: false };
      select: typeof workspaceBackfillSelect;
    }): Promise<WorkspaceBackfillSource[]>;
  };
  writingHistory: {
    findMany(args: {
      select: typeof writingHistoryBackfillSelect;
    }): Promise<WritingHistoryBackfillSource[]>;
  };
  $executeRaw(query: Prisma.Sql): Promise<number>;
};

export function workspaceReadModelUpdateSql(input: {
  id: string;
  publishedNodeCount: number;
  publishedRelationshipCount: number;
  listMeta: WorkspaceListMeta;
  activityBaseline: ActivityBaseline;
  pendingActivityCounts: ActivityCounts;
}): Prisma.Sql {
  return Prisma.sql`
    UPDATE "Workspace"
    SET
      "publishedNodeCount" = ${input.publishedNodeCount},
      "publishedRelationshipCount" = ${input.publishedRelationshipCount},
      "listMeta" = CAST(${JSON.stringify(input.listMeta)} AS JSONB),
      "activityBaseline" = CAST(${JSON.stringify(input.activityBaseline)} AS JSONB),
      "pendingActivityCounts" = CAST(${JSON.stringify(input.pendingActivityCounts)} AS JSONB)
    WHERE "id" = ${input.id}
  `;
}

export function writingHistoryReadModelUpdateSql(input: {
  id: string;
  activityCounts: ActivityCounts;
  gapActivityCounts: ActivityCounts;
  usageSnapshot: UsageSnapshot;
}): Prisma.Sql {
  return Prisma.sql`
    UPDATE "WritingHistory"
    SET
      "activityCounts" = CAST(${JSON.stringify(input.activityCounts)} AS JSONB),
      "gapActivityCounts" = CAST(${JSON.stringify(input.gapActivityCounts)} AS JSONB),
      "usageSnapshot" = CAST(${JSON.stringify(input.usageSnapshot)} AS JSONB)
    WHERE "id" = ${input.id}
  `;
}

export async function backfillWorkspaceReadModels(
  db: BackfillReadModelDb,
  options: { apply: boolean },
): Promise<{ workspaceWrites: number; historyWrites: number }> {
  const workspaces = await db.workspace.findMany({
    where: { isDeleted: false },
    select: workspaceBackfillSelect,
  });
  const histories = await db.writingHistory.findMany({
    select: writingHistoryBackfillSelect,
  });
  const byWorkspace = new Map<string, WritingHistoryBackfillSource[]>();
  for (const history of histories) {
    const list = byWorkspace.get(history.workspaceId) ?? [];
    list.push(history);
    byWorkspace.set(history.workspaceId, list);
  }

  let workspaceWrites = 0;
  let historyWrites = 0;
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
      histories: byWorkspace.get(workspace.id) ?? [],
    });
    workspaceWrites += 1;
    historyWrites += filled.histories.length;
    if (!options.apply) continue;
    await db.$executeRaw(
      workspaceReadModelUpdateSql({
        id: workspace.id,
        publishedNodeCount: counts.nodeCount,
        publishedRelationshipCount: counts.relationshipCount,
        listMeta,
        activityBaseline: filled.baseline,
        pendingActivityCounts: filled.pending,
      }),
    );
    for (const history of filled.histories) {
      await db.$executeRaw(
        writingHistoryReadModelUpdateSql({
          id: history.id,
          activityCounts: history.activityCounts,
          gapActivityCounts: history.gapActivityCounts,
          usageSnapshot: history.usageSnapshot,
        }),
      );
    }
  }

  return { workspaceWrites, historyWrites };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry == null || entry.length === 0) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const db = new PrismaClient();
  try {
    const result = await backfillWorkspaceReadModels(
      {
        workspace: {
          findMany: async (args) => {
            const rows = await db.workspace.findMany(args);
            // 埋め込みに使う列だけを渡す。updatedAt はここに含めない。
            return rows.map((row) => ({
              id: row.id,
              name: row.name,
              sourceKey: row.sourceKey,
              content: row.content,
              curatorialContext: row.curatorialContext,
            }));
          },
        },
        writingHistory: {
          findMany: async (args) => {
            const rows = await db.writingHistory.findMany(args);
            return rows.map((row) => ({
              id: row.id,
              workspaceId: row.workspaceId,
              createdAt: row.createdAt,
              previousContent: row.previousContent,
              currentContent: row.currentContent,
              previousGraph: row.previousGraph,
              currentGraph: row.currentGraph,
            }));
          },
        },
        $executeRaw: (query) => db.$executeRaw(query),
      },
      { apply },
    );
    const mode = apply ? "apply" : "dry-run";
    console.log(
      `${mode}: workspaces ${result.workspaceWrites}, histories ${result.historyWrites}`,
    );
    if (!apply) {
      console.log("何も書いていません。書き込むときは --apply を付けてください。");
    }
  } finally {
    await db.$disconnect();
  }
}

if (isDirectExecution()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "backfill failed";
    console.error(message);
    process.exitCode = 1;
  });
}
