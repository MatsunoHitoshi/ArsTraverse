import { db } from "@/server/db";
import type { McpAccessTokenRecordStatus } from "@/server/mcp/mcp-access-token";

/** 失効が各インスタンスに反映されるまでの上限。照合のたびに行を読まない。 */
export const MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS = 60_000;
/** DB 障害時は拒否しつつ、短い間だけ再試行を抑える。 */
export const MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS = 5_000;
/** 最終使用日は、この間隔より頻繁には書き込まない。 */
export const MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS = 15 * 60 * 1000;

const MAX_CACHE_ENTRIES = 2_000;

type CacheEntry = {
  status: McpAccessTokenRecordStatus;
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

function remember(
  tokenId: string,
  status: McpAccessTokenRecordStatus,
  ttlMs: number,
  now: number,
): void {
  if (!revocationCache.has(tokenId) && revocationCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = revocationCache.keys().next().value;
    if (oldest) {
      revocationCache.delete(oldest);
    }
  }
  revocationCache.set(tokenId, { status, freshUntil: now + ttlMs });
}

/**
 * 失効列だけを読む。行が無い、または DB を読めないときは拒否する。
 * jti の無い古いトークンからは呼ばない。
 */
export async function lookupRecordedMcpAccessToken(
  tokenId: string,
  now = Date.now(),
): Promise<McpAccessTokenRecordStatus> {
  const cached = revocationCache.get(tokenId);
  if (cached && cached.freshUntil > now) {
    return cached.status;
  }

  try {
    const row = await db.mcpAccessToken.findUnique({
      where: { id: tokenId },
      select: { revokedAt: true },
    });
    const status: McpAccessTokenRecordStatus =
      row && row.revokedAt === null ? "active" : "revoked";
    remember(tokenId, status, MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS, now);
    return status;
  } catch {
    remember(
      tokenId,
      "revoked",
      MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS,
      now,
    );
    return "revoked";
  }
}

/** 成功した照合の最終使用日。失敗しても認証結果は変えない。 */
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

  void db.mcpAccessToken
    .update({
      where: { id: tokenId },
      data: { lastUsedAt: new Date(now) },
      select: { id: true },
    })
    .catch(() => {
      if (lastUsedWrittenAt.get(tokenId) === now) {
        lastUsedWrittenAt.delete(tokenId);
      }
    });
}
