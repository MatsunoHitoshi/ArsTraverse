import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "@/server/api/trpc";
import { getTrpcMessage } from "@/server/lib/i18n/messages";
import {
  activeMcpAccessTokenWhere,
  queryRecordedTokenPage,
  topicSpaceNamesForAdminWhere,
} from "@/server/mcp/mcp-access-token-page";
import { revokeOwnedMcpAccessToken } from "@/server/mcp/mcp-access-token-revoke";
import { forgetMcpAccessTokenRevocationCache } from "@/server/mcp/mcp-access-token-revocation";

export const mcpAccessTokenRouter = createTRPCRouter({
  list: protectedProcedure
    .input(
      z.object({
        cursor: z.string().max(512).nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const now = new Date();
      const page = await queryRecordedTokenPage(
        (args) => ctx.db.mcpAccessToken.findMany(args),
        ctx.session.user.id,
        input.cursor,
        now,
      );

      const topicSpaceIds = [
        ...new Set(page.rows.flatMap((token) => token.topicSpaceIds)),
      ];
      const topicSpaces =
        topicSpaceIds.length === 0
          ? []
          : await ctx.db.topicSpace.findMany({
              where: topicSpaceNamesForAdminWhere(
                topicSpaceIds,
                ctx.session.user.id,
              ),
              select: { id: true, name: true },
            });
      const names = new Map(topicSpaces.map((space) => [space.id, space.name]));

      return {
        items: page.rows.map((token) => ({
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
        })),
        nextCursor: page.nextCursor,
      };
    }),

  revoke: protectedProcedure
    .input(z.object({ id: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const result = await revokeOwnedMcpAccessToken(
        (args) => ctx.db.mcpAccessToken.updateMany(args),
        (args) => ctx.db.mcpAccessToken.findFirst(args),
        ctx.session.user.id,
        input.id,
      );
      if (!result.ok) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: getTrpcMessage(ctx.locale, "notFound"),
        });
      }
      return { ok: true as const };
    }),

  revokeAllActive: protectedProcedure.mutation(async ({ ctx }) => {
    const now = new Date();
    const where = activeMcpAccessTokenWhere(ctx.session.user.id, now);
    const rows = await ctx.db.mcpAccessToken.findMany({
      where,
      select: { id: true },
    });
    if (rows.length === 0) {
      return { revokedCount: 0 };
    }

    const updated = await ctx.db.mcpAccessToken.updateMany({
      where,
      data: { revokedAt: new Date() },
    });
    if (updated.count > 0) {
      for (const row of rows) {
        forgetMcpAccessTokenRevocationCache(row.id);
      }
    }
    return { revokedCount: updated.count };
  }),
});
