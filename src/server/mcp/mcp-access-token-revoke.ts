import type { Prisma } from "@prisma/client";
import { forgetMcpAccessTokenRevocationCache } from "@/server/mcp/mcp-access-token-revocation";

type UpdateMany = (args: {
  where: Prisma.McpAccessTokenWhereInput;
  data: { revokedAt: Date };
}) => Promise<{ count: number }>;

type FindOwned = (args: {
  where: { id: string; userId: string };
  select: { id: true };
}) => Promise<{ id: string } | null>;

/**
 * 自分の未失効トークンだけを失効する。更新できたときだけ照合キャッシュを捨てる。
 */
export async function revokeOwnedMcpAccessToken(
  updateMany: UpdateMany,
  findOwned: FindOwned,
  userId: string,
  tokenId: string,
): Promise<{ ok: true; revoked: boolean } | { ok: false; code: "NOT_FOUND" }> {
  const updated = await updateMany({
    where: {
      id: tokenId,
      userId,
      revokedAt: null,
    },
    data: { revokedAt: new Date() },
  });
  if (updated.count > 0) {
    forgetMcpAccessTokenRevocationCache(tokenId);
    return { ok: true, revoked: true };
  }

  const existing = await findOwned({
    where: { id: tokenId, userId },
    select: { id: true },
  });
  if (!existing) {
    return { ok: false, code: "NOT_FOUND" };
  }
  return { ok: true, revoked: false };
}
