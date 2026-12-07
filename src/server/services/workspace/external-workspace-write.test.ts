import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  WorkspaceWriteConflictError,
  upsertWorkspaceBySource,
} from "./external-workspace";

function identity(updatedAt = "2026-10-01T00:00:00.000Z") {
  return {
    id: "ws1",
    source: "sos-research",
    sourceKey: "oke",
    name: "桶屋",
    description: null,
    status: "DRAFT" as const,
    isDeleted: false,
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
    updatedAt: new Date(updatedAt),
    activityBaseline: null,
    pendingActivityCounts: null,
    publishedNodeCount: null,
    publishedRelationshipCount: null,
    listMeta: null,
  };
}

describe("upsertWorkspaceBySource", () => {
  it("rejects a stale expectedUpdatedAt before reading the document", async () => {
    const selects: unknown[] = [];
    const db = {
      workspace: {
        findUnique: async (args: { select?: unknown }) => {
          selects.push(args.select);
          return identity();
        },
        update: async () => {
          throw new Error("should not write");
        },
      },
    } as unknown as PrismaClient;

    await expect(
      upsertWorkspaceBySource({
        db,
        userId: "u1",
        source: "sos-research",
        sourceKey: "oke",
        content: { type: "doc" },
        expectedUpdatedAt: "2026-10-02T00:00:00.000Z",
        responseMode: "ack",
      }),
    ).rejects.toBeInstanceOf(WorkspaceWriteConflictError);
    expect(selects).toHaveLength(1);
    expect(selects[0]).not.toHaveProperty("content");
    expect(selects[0]).not.toHaveProperty("curatorialContext");
  });

  it("does not read the document when history is off and the body is complete", async () => {
    const selects: unknown[] = [];
    const db = {
      workspace: {
        findUnique: async (args: { select?: unknown }) => {
          selects.push(args.select);
          return identity();
        },
        update: async (args: { select?: unknown; data?: { content?: unknown } }) => {
          selects.push(args.select);
          return {
            ...identity("2026-10-01T00:00:01.000Z"),
            name: "桶屋",
          };
        },
      },
    } as unknown as PrismaClient;

    const saved = await upsertWorkspaceBySource({
      db,
      userId: "u1",
      source: "sos-research",
      sourceKey: "oke",
      name: "桶屋",
      content: { type: "doc", content: [] },
      curatorialContext: { sosWriting: { liveGraph: null } },
      recordHistory: false,
      responseMode: "ack",
    });
    expect(saved.updatedAt).toBe("2026-10-01T00:00:01.000Z");
    expect(saved.id).toBe("ws1");
    expect(selects).toHaveLength(2);
    for (const select of selects) {
      expect(select).not.toHaveProperty("content");
      expect(select).not.toHaveProperty("curatorialContext");
    }
  });
});
