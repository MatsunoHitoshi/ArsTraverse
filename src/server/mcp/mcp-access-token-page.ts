import type { Prisma } from "@prisma/client";

export const MCP_TOKEN_PAGE_SIZE = 20;

export const recordedTokenListSelect = {
  id: true,
  clientName: true,
  scope: true,
  topicSpaceIds: true,
  issuedAt: true,
  expiresAt: true,
  revokedAt: true,
  lastUsedAt: true,
} as const;

const listOrderBy: Prisma.McpAccessTokenOrderByWithRelationInput[] = [
  { issuedAt: "desc" },
  { id: "desc" },
];

export type RecordedTokenCursor = {
  phase: "active" | "other";
  issuedAt: string;
  id: string;
};

type PageRow = {
  id: string;
  issuedAt: Date;
};

type TokenFindMany<T> = (args: {
  where: Prisma.McpAccessTokenWhereInput;
  orderBy: Prisma.McpAccessTokenOrderByWithRelationInput[];
  take: number;
  select: typeof recordedTokenListSelect;
}) => Promise<T[]>;

export function isRecordedTokenActive(
  token: { revokedAt: Date | null; expiresAt: Date | null },
  now: Date,
): boolean {
  if (token.revokedAt) {
    return false;
  }
  if (token.expiresAt && token.expiresAt.getTime() <= now.getTime()) {
    return false;
  }
  return true;
}

export function activeMcpAccessTokenWhere(
  userId: string,
  now: Date,
): Prisma.McpAccessTokenWhereInput {
  return {
    userId,
    revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}

export function topicSpaceNamesForAdminWhere(
  ids: string[],
  userId: string,
): Prisma.TopicSpaceWhereInput {
  return {
    id: { in: ids },
    admins: { some: { id: userId } },
  };
}

export function encodeRecordedTokenCursor(cursor: RecordedTokenCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeRecordedTokenCursor(
  value: string | null | undefined,
): RecordedTokenCursor | null {
  if (!value) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (record.phase !== "active" && record.phase !== "other") {
      return null;
    }
    if (typeof record.issuedAt !== "string" || typeof record.id !== "string") {
      return null;
    }
    if (!Number.isFinite(Date.parse(record.issuedAt))) {
      return null;
    }
    if (record.id.length === 0 || record.id.length > 128) {
      return null;
    }
    return {
      phase: record.phase,
      issuedAt: record.issuedAt,
      id: record.id,
    };
  } catch {
    return null;
  }
}

function cursorWhere(
  cursor: RecordedTokenCursor,
): Prisma.McpAccessTokenWhereInput {
  const issuedAt = new Date(cursor.issuedAt);
  return {
    OR: [
      { issuedAt: { lt: issuedAt } },
      { AND: [{ issuedAt }, { id: { lt: cursor.id } }] },
    ],
  };
}

function activeWindowWhere(
  userId: string,
  now: Date,
  cursor: RecordedTokenCursor | null,
): Prisma.McpAccessTokenWhereInput {
  return {
    userId,
    revokedAt: null,
    AND: [
      { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ...(cursor ? [cursorWhere(cursor)] : []),
    ],
  };
}

function otherWindowWhere(
  userId: string,
  now: Date,
  cursor: RecordedTokenCursor | null,
): Prisma.McpAccessTokenWhereInput {
  return {
    userId,
    AND: [
      {
        OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }],
      },
      ...(cursor ? [cursorWhere(cursor)] : []),
    ],
  };
}

function cursorFrom(phase: "active" | "other", row: PageRow): string {
  return encodeRecordedTokenCursor({
    phase,
    issuedAt: row.issuedAt.toISOString(),
    id: row.id,
  });
}

/**
 * 有効なトークンを先に、その中では新しい順。ページを埋められないときだけ失効・期限切れを続ける。
 */
export async function queryRecordedTokenPage<T extends PageRow>(
  findMany: TokenFindMany<T>,
  userId: string,
  cursorValue: string | null | undefined,
  now: Date,
  pageSize = MCP_TOKEN_PAGE_SIZE,
): Promise<{ rows: T[]; nextCursor: string | null }> {
  const cursor = decodeRecordedTokenCursor(cursorValue);

  if (!cursor || cursor.phase === "active") {
    const active = await findMany({
      where: activeWindowWhere(
        userId,
        now,
        cursor?.phase === "active" ? cursor : null,
      ),
      orderBy: listOrderBy,
      take: pageSize + 1,
      select: recordedTokenListSelect,
    });
    if (active.length > pageSize) {
      const rows = active.slice(0, pageSize);
      const last = rows[rows.length - 1];
      return {
        rows,
        nextCursor: last ? cursorFrom("active", last) : null,
      };
    }
    if (active.length === pageSize) {
      const last = active[active.length - 1];
      const otherProbe = await findMany({
        where: otherWindowWhere(userId, now, null),
        orderBy: listOrderBy,
        take: 1,
        select: recordedTokenListSelect,
      });
      return {
        rows: active,
        nextCursor:
          last && otherProbe.length > 0 ? cursorFrom("active", last) : null,
      };
    }

    const remaining = pageSize - active.length;
    const other = await findMany({
      where: otherWindowWhere(userId, now, null),
      orderBy: listOrderBy,
      take: remaining + 1,
      select: recordedTokenListSelect,
    });
    const otherRows = other.slice(0, remaining);
    const rows = [...active, ...otherRows];
    const lastOther = otherRows[otherRows.length - 1];
    return {
      rows,
      nextCursor:
        other.length > remaining && lastOther
          ? cursorFrom("other", lastOther)
          : null,
    };
  }

  const other = await findMany({
    where: otherWindowWhere(userId, now, cursor),
    orderBy: listOrderBy,
    take: pageSize + 1,
    select: recordedTokenListSelect,
  });
  const rows = other.slice(0, pageSize);
  const last = rows[rows.length - 1];
  return {
    rows,
    nextCursor: other.length > pageSize && last ? cursorFrom("other", last) : null,
  };
}
