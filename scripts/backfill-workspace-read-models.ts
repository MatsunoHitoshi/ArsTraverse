/**
 * 公開件数・一覧メタ・活動量・利用ログのスナップショットを既存行へ埋める。
 *
 * 本番データベースには、このスクリプトをこちらから実行しない。
 * 対象の DATABASE_URL を自分で向けてから、まず乾式で件数だけ確認する。
 *
 *   npx tsx scripts/backfill-workspace-read-models.ts
 *   npx tsx scripts/backfill-workspace-read-models.ts --apply
 */
import { type Prisma, PrismaClient } from "@prisma/client";
import { backfillWorkspaceActivity } from "../src/server/services/workspace/activity-read-model";
import {
  buildWorkspaceListMeta,
  countPublishedGraph,
} from "../src/server/services/workspace/workspace-summary";
import { readLiveGraphFromCuratorialContext } from "../src/server/services/workspace/workspace-graph-history";

const apply = process.argv.includes("--apply");
const db = new PrismaClient();

async function main() {
  const workspaces = await db.workspace.findMany({
    where: { isDeleted: false },
    select: {
      id: true,
      name: true,
      sourceKey: true,
      content: true,
      curatorialContext: true,
    },
  });
  const histories = await db.writingHistory.findMany({
    select: {
      id: true,
      workspaceId: true,
      createdAt: true,
      previousContent: true,
      currentContent: true,
      previousGraph: true,
      currentGraph: true,
    },
  });
  const byWorkspace = new Map<string, typeof histories>();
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
    if (!apply) continue;
    await db.workspace.update({
      where: { id: workspace.id },
      data: {
        publishedNodeCount: counts.nodeCount,
        publishedRelationshipCount: counts.relationshipCount,
        listMeta: listMeta as Prisma.InputJsonValue,
        activityBaseline: filled.baseline as Prisma.InputJsonValue,
        pendingActivityCounts: filled.pending as Prisma.InputJsonValue,
      },
    });
    for (const history of filled.histories) {
      await db.writingHistory.update({
        where: { id: history.id },
        data: {
          activityCounts: history.activityCounts as Prisma.InputJsonValue,
          gapActivityCounts: history.gapActivityCounts as Prisma.InputJsonValue,
          usageSnapshot: history.usageSnapshot as Prisma.InputJsonValue,
        },
      });
    }
  }

  const mode = apply ? "apply" : "dry-run";
  console.log(
    `${mode}: workspaces ${workspaceWrites}, histories ${historyWrites}`,
  );
  if (!apply) {
    console.log("何も書いていません。書き込むときは --apply を付けてください。");
  }
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "backfill failed";
    console.error(message);
    process.exitCode = 1;
  })
  .finally(() => {
    void db.$disconnect();
  });
