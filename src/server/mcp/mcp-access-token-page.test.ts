import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  queryRecordedTokenPage,
  topicSpaceNamesForAdminWhere,
} from "./mcp-access-token-page";

type Row = {
  id: string;
  userId: string;
  clientName: string;
  scope: string;
  topicSpaceIds: string[];
  issuedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
};

function row(partial: Pick<Row, "id" | "userId" | "issuedAt"> & Partial<Row>): Row {
  return {
    clientName: "client",
    scope: "platform",
    topicSpaceIds: [],
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    ...partial,
  };
}

function matches(token: Row, where: Prisma.McpAccessTokenWhereInput): boolean {
  if (typeof where.userId === "string" && token.userId !== where.userId) {
    return false;
  }
  if ("revokedAt" in where) {
    if (where.revokedAt === null && token.revokedAt !== null) {
      return false;
    }
    if (
      where.revokedAt &&
      typeof where.revokedAt === "object" &&
      "not" in where.revokedAt &&
      where.revokedAt.not === null &&
      token.revokedAt === null
    ) {
      return false;
    }
  }
  if ("expiresAt" in where) {
    if (where.expiresAt === null && token.expiresAt !== null) {
      return false;
    } else if (where.expiresAt instanceof Date) {
      if (token.expiresAt?.getTime() !== where.expiresAt.getTime()) {
        return false;
      }
    } else if (where.expiresAt && typeof where.expiresAt === "object") {
      if (
        "gt" in where.expiresAt &&
        where.expiresAt.gt instanceof Date &&
        (!token.expiresAt ||
          token.expiresAt.getTime() <= where.expiresAt.gt.getTime())
      ) {
        return false;
      }
      if (
        "lte" in where.expiresAt &&
        where.expiresAt.lte instanceof Date &&
        (!token.expiresAt ||
          token.expiresAt.getTime() > where.expiresAt.lte.getTime())
      ) {
        return false;
      }
    }
  }
  if ("issuedAt" in where) {
    if (where.issuedAt instanceof Date) {
      if (token.issuedAt.getTime() !== where.issuedAt.getTime()) {
        return false;
      }
    } else if (
      where.issuedAt &&
      typeof where.issuedAt === "object" &&
      "lt" in where.issuedAt &&
      where.issuedAt.lt instanceof Date &&
      token.issuedAt.getTime() >= where.issuedAt.lt.getTime()
    ) {
      return false;
    }
  }
  if ("id" in where) {
    if (typeof where.id === "string" && token.id !== where.id) {
      return false;
    }
    if (
      where.id &&
      typeof where.id === "object" &&
      "lt" in where.id &&
      typeof where.id.lt === "string" &&
      token.id >= where.id.lt
    ) {
      return false;
    }
  }
  if (where.AND) {
    const clauses = Array.isArray(where.AND) ? where.AND : [where.AND];
    if (!clauses.every((clause) => matches(token, clause))) {
      return false;
    }
  }
  if (where.OR) {
    const clauses = Array.isArray(where.OR) ? where.OR : [where.OR];
    if (!clauses.some((clause) => matches(token, clause))) {
      return false;
    }
  }
  return true;
}

describe("recorded MCP token pages", () => {
  const now = new Date("2026-07-01T00:00:00.000Z");
  const tokens = [
    row({
      id: "active-new",
      userId: "user_1",
      issuedAt: new Date("2026-03-01T00:00:00.000Z"),
    }),
    row({
      id: "active-old",
      userId: "user_1",
      issuedAt: new Date("2026-01-01T00:00:00.000Z"),
    }),
    row({
      id: "expired-new",
      userId: "user_1",
      issuedAt: new Date("2026-06-01T00:00:00.000Z"),
      expiresAt: new Date("2026-02-01T00:00:00.000Z"),
    }),
    row({
      id: "revoked",
      userId: "user_1",
      issuedAt: new Date("2026-05-01T00:00:00.000Z"),
      revokedAt: new Date("2026-05-02T00:00:00.000Z"),
    }),
    row({
      id: "foreign",
      userId: "user_2",
      issuedAt: new Date("2026-06-15T00:00:00.000Z"),
    }),
    row({
      id: "tie-m",
      userId: "user_1",
      issuedAt: new Date("2026-04-01T00:00:00.000Z"),
    }),
    row({
      id: "tie-a",
      userId: "user_1",
      issuedAt: new Date("2026-04-01T00:00:00.000Z"),
    }),
  ];

  function findMany(args: {
    where: Prisma.McpAccessTokenWhereInput;
    orderBy: Prisma.McpAccessTokenOrderByWithRelationInput[];
    take: number;
  }) {
    expect(args.orderBy).toEqual([{ issuedAt: "desc" }, { id: "desc" }]);
    const filtered = tokens
      .filter((token) => matches(token, args.where))
      .sort((left, right) => {
        const time = right.issuedAt.getTime() - left.issuedAt.getTime();
        if (time !== 0) {
          return time;
        }
        if (left.id === right.id) {
          return 0;
        }
        return left.id < right.id ? 1 : -1;
      });
    return Promise.resolve(filtered.slice(0, args.take));
  }

  it("lists active tokens first, then continues with a cursor", async () => {
    const first = await queryRecordedTokenPage(
      findMany,
      "user_1",
      null,
      now,
      2,
    );
    expect(first.rows.map((token) => token.id)).toEqual(["tie-m", "tie-a"]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await queryRecordedTokenPage(
      findMany,
      "user_1",
      first.nextCursor,
      now,
      2,
    );
    expect(second.rows.map((token) => token.id)).toEqual([
      "active-new",
      "active-old",
    ]);

    const third = await queryRecordedTokenPage(
      findMany,
      "user_1",
      second.nextCursor,
      now,
      2,
    );
    expect(third.rows.map((token) => token.id)).toEqual([
      "expired-new",
      "revoked",
    ]);
    expect(third.nextCursor).toBeNull();
    expect(third.rows.map((token) => token.id)).not.toContain("foreign");
  });

  it("shows a repository name only to a current admin", () => {
    expect(topicSpaceNamesForAdminWhere(["space_1"], "user_1")).toEqual({
      id: { in: ["space_1"] },
      admins: { some: { id: "user_1" } },
    });
  });
});
