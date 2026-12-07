import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "@/server/api/trpc";
import { getTrpcMessage } from "@/server/lib/i18n/messages";
import { forgetMcpAccessTokenRevocationCache } from "@/server/mcp/mcp-access-token-revocation";

const listSelect = {
  id: true,
  clientName: true,
  scope: true,
  topicSpaceIds: true,
  issuedAt: true,
  expiresAt: true,
  revokedAt: true,
  lastUsedAt: true,
} as const;

export const mcpAccessTokenRouter = createTRPCRouter({
  list: protectedProcedure.query(async ({ ctx }) => {
    const tokens = await ctx.db.mcpAccessToken.findMany({
      where: { userId: ctx.session.user.id },
      select: listSelect,
      orderBy: { issuedAt: "desc" },
      take: 100,
    });

    const topicSpaceIds = [
      ...new Set(tokens.flatMap((token) => token.topicSpaceIds)),
    ];
    const topicSpaces =
      topicSpaceIds.length === 0
        ? []
        : await ctx.db.topicSpace.findMany({
            where: { id: { in: topicSpaceIds } },
            select: { id: true, name: true },
          });
    const names = new Map(topicSpaces.map((space) => [space.id, space.name]));

    return tokens.map((token) => ({
      id: token.id,
      clientName: token.clientName,
      scope: token.scope,
      issuedAt: token.issuedAt,
      expiresAt: token.expiresAt,
      revokedAt: token.revokedAt,
      lastUsedAt: token.lastUsedAt,
      topicSpaces: token.topicSpaceIds.map((id) => ({
        id,
        name: names.get(id) ?? null,
      })),
    }));
  }),

  revoke: protectedProcedure
    .input(z.object({ id: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const updated = await ctx.db.mcpAccessToken.updateMany({
        where: {
          id: input.id,
          userId: ctx.session.user.id,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
      forgetMcpAccessTokenRevocationCache(input.id);

      if (updated.count > 0) {
        return { ok: true as const };
      }

      const existing = await ctx.db.mcpAccessToken.findFirst({
        where: { id: input.id, userId: ctx.session.user.id },
        select: { id: true },
      });
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: getTrpcMessage(ctx.locale, "notFound"),
        });
      }

      return { ok: true as const };
    }),
});
