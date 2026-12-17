import { revalidateTag, unstable_cache } from "next/cache";

/** 外部 Workspace の一覧と統合グラフ。source ごとに一つ。権限では分けない。 */
export function externalWorkspaceCacheTag(source: string): string {
  return `external-workspace:${source.trim()}`;
}

export function revalidateExternalWorkspace(
  source: string | null | undefined,
): void {
  const value = source?.trim();
  if (!value) return;
  revalidateTag(externalWorkspaceCacheTag(value));
}

/**
 * source の Workspace 全列。保存でタグを無効化するまで使い回す。
 * 統合グラフはこの結果からライブグラフだけを切り出す。
 */
export function readCachedWorkspacesBySource(source: string) {
  const cached = unstable_cache(
    async () => {
      const { db } = await import("@/server/db");
      const { listWorkspacesBySource } = await import("./external-workspace");
      return listWorkspacesBySource({
        db,
        source,
        userId: "cache",
      });
    },
    ["external-workspaces", source],
    {
      tags: [externalWorkspaceCacheTag(source)],
      revalidate: false,
    },
  );
  return cached().catch((error: unknown) => {
    console.warn(
      "[external-workspace] cache read failed:",
      error instanceof Error ? error.message : "unknown",
    );
    return import("./external-workspace").then(({ listWorkspacesBySource }) =>
      import("@/server/db").then(({ db }) =>
        listWorkspacesBySource({ db, source, userId: "cache" }),
      ),
    );
  });
}
