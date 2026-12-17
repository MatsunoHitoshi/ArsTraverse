import { after } from "next/server";
import { db } from "@/server/db";
import type { McpAccessTokenRecordStatus } from "@/server/mcp/mcp-access-token";

/** 失効が各インスタンスに反映されるまでの上限。照合のたびに行を読まない。 */
export const MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS = 60_000;
/** DB 障害時は拒否しつつ、短い間だけ再試行を抑える。 */
export const MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS = 5_000;
/** 最終使用日は、この間隔より頻繁には書き込まない。 */
export const MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS = 15 * 60 * 1000;

const MAX_CACHE_ENTRIES = 2_000;

type LedgerRow = {
  userId: string;
  expiresAt: Date | null;
  revokedAt: Date | null;
};

type CacheEntry = {
  row: LedgerRow | null;
  failed: boolean;
  freshUntil: number;
};

const revocationCache = new Map<string, CacheEntry>();
const lastUsedWrittenAt = new Map<string, number>();

export function resetMcpAccessTokenRevocationStateForTests(): void {
  revocationCache.clear();
  lastUsedWrittenAt.clear();
}

export function forgetMcpAccessTokenRevocationCache(tokenId: string): void {
  revocationCache.delete(tokenId);
  lastUsedWrittenAt.delete(tokenId);
}

function remember(tokenId: string, entry: CacheEntry): void {
  if (!revocationCache.has(tokenId) && revocationCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = revocationCache.keys().next().value;
    if (oldest) {
      revocationCache.delete(oldest);
    }
  }
  revocationCache.set(tokenId, entry);
}

function evaluateCachedRow(
  entry: CacheEntry,
  expectedUserId: string,
  now: number,
): McpAccessTokenRecordStatus {
  if (entry.failed || !entry.row) {
    return "revoked";
  }
  if (entry.row.revokedAt !== null) {
    return "revoked";
  }
  if (entry.row.userId !== expectedUserId) {
    return "revoked";
  }
  if (entry.row.expiresAt && entry.row.expiresAt.getTime() <= now) {
    return "revoked";
  }
  return "active";
}

/**
 * 失効・持ち主・台帳上の期限だけを読む。行が無い、署名の sub と違う、
 * 期限が過去、または DB を読めないときは拒否する。
 * jti の無い古いトークンからは呼ばない。
 */
export async function lookupRecordedMcpAccessToken(
  tokenId: string,
  expectedUserId: string,
  now = Date.now(),
): Promise<McpAccessTokenRecordStatus> {
  const cached = revocationCache.get(tokenId);
  if (cached && cached.freshUntil > now) {
    return evaluateCachedRow(cached, expectedUserId, now);
  }

  try {
    const row = await db.mcpAccessToken.findUnique({
      where: { id: tokenId },
      select: { userId: true, expiresAt: true, revokedAt: true },
    });
    remember(tokenId, {
      row,
      failed: false,
      freshUntil: now + MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS,
    });
    return evaluateCachedRow(
      { row, failed: false, freshUntil: now + MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS },
      expectedUserId,
      now,
    );
  } catch {
    remember(tokenId, {
      row: null,
      failed: true,
      freshUntil: now + MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS,
    });
    return "revoked";
  }
}

function scheduleAfterResponse(task: () => void): void {
  try {
    after(task);
  } catch {
    task();
  }
}

/** 成功した照合の最終使用日。認証の成否はこの書き込みを待たない。 */
export function noteMcpAccessTokenUsed(tokenId: string, now = Date.now()): void {
  const previous = lastUsedWrittenAt.get(tokenId);
  if (
    previous !== undefined &&
    now - previous < MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS
  ) {
    return;
  }

  lastUsedWrittenAt.set(tokenId, now);
  if (lastUsedWrittenAt.size > MAX_CACHE_ENTRIES) {
    const oldest = lastUsedWrittenAt.keys().next().value;
    if (oldest && oldest !== tokenId) {
      lastUsedWrittenAt.delete(oldest);
    }
  }

  const cutoff = new Date(now - MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS);
  scheduleAfterResponse(() => {
    void db.mcpAccessToken
      .updateMany({
        where: {
          id: tokenId,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: cutoff } }],
        },
        data: { lastUsedAt: new Date(now) },
      })
      .catch(() => {
        if (lastUsedWrittenAt.get(tokenId) === now) {
          lastUsedWrittenAt.delete(tokenId);
        }
      });
  });
}
