-- 一覧・活動量の読み取りを、本文とグラフ JSON を毎回返さずに済ませるための列。
-- 既存行は null のまま。件数の埋め込みは scripts/backfill-workspace-read-models.ts で行う。

ALTER TABLE "Workspace"
ADD COLUMN "publishedNodeCount" INTEGER,
ADD COLUMN "publishedRelationshipCount" INTEGER,
ADD COLUMN "listMeta" JSONB,
ADD COLUMN "activityBaseline" JSONB,
ADD COLUMN "pendingActivityCounts" JSONB;

ALTER TABLE "WritingHistory"
ADD COLUMN "activityCounts" JSONB,
ADD COLUMN "gapActivityCounts" JSONB,
ADD COLUMN "usageSnapshot" JSONB;
