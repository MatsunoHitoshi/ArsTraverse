import type { NextRequest } from "next/server";
import { getServerAuthSession } from "@/server/auth";
import { db } from "@/server/db";
import type { McpDraftHandlerCtx } from "@/server/mcp/graph-edit-draft-handlers";
import {
  isTopicSpaceAllowedByAccessToken,
  resolveMcpAccessTokenAuthorization,
} from "@/server/mcp/mcp-access-token";
import {
  lookupRecordedMcpAccessToken,
  noteMcpAccessTokenUsed,
} from "@/server/mcp/mcp-access-token-revocation";

export type McpAuthMethod = "access_token" | "session" | "none";

export type McpAuthContext = {
  userId: string | null;
  userAuthToken: string | null;
  authMethod: McpAuthMethod;
};

function parseBearerToken(authorizationHeader: string | null): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match?.[1]?.trim() ?? null;
}

async function resolveUserAuthTokenFromUserId(
  userId: string,
  request: NextRequest,
): Promise<string | null> {
  const fromHeader = request.headers.get("User-Authorization");
  if (fromHeader) {
    return fromHeader;
  }

  const account = await db.account.findFirst({
    where: { userId },
    select: { id_token: true },
    orderBy: { updatedAt: "desc" },
  });

  return account?.id_token ?? null;
}

async function resolveBearerAccessToken(
  bearerToken: string,
  request: NextRequest,
  topicSpaceId: string | null,
): Promise<
  | { ok: true; auth: McpAuthContext; draftCtx: McpDraftHandlerCtx }
  | { ok: false; status: number; message: string }
> {
  const authorized = await resolveMcpAccessTokenAuthorization(
    bearerToken,
    lookupRecordedMcpAccessToken,
  );
  if (!authorized.ok) {
    return authorized;
  }

  const payload = authorized.payload;
  if (
    topicSpaceId &&
    !isTopicSpaceAllowedByAccessToken(payload, topicSpaceId)
  ) {
    return {
      ok: false,
      status: 403,
      message: "This access token is not authorized for this TopicSpace",
    };
  }

  if (payload.jti) {
    noteMcpAccessTokenUsed(payload.jti);
  }

  const userAuthToken = await resolveUserAuthTokenFromUserId(
    payload.sub,
    request,
  );

  return {
    ok: true,
    auth: {
      userId: payload.sub,
      userAuthToken,
      authMethod: "access_token",
    },
    draftCtx: { db, userId: payload.sub },
  };
}

export async function resolvePlatformMcpAuth(
  request: NextRequest,
): Promise<
  | { ok: true; auth: McpAuthContext; draftCtx: McpDraftHandlerCtx | null }
  | { ok: false; status: number; message: string }
> {
  return resolveMcpAuth(request, null);
}

export async function resolveMcpAuth(
  request: NextRequest,
  topicSpaceId: string | null,
): Promise<
  | { ok: true; auth: McpAuthContext; draftCtx: McpDraftHandlerCtx | null }
  | { ok: false; status: number; message: string }
> {
  const bearerToken = parseBearerToken(request.headers.get("Authorization"));

  if (bearerToken) {
    return resolveBearerAccessToken(bearerToken, request, topicSpaceId);
  }

  const session = await getServerAuthSession();
  const userId = session?.user?.id ?? null;
  const userAuthToken = userId
    ? await resolveUserAuthTokenFromUserId(userId, request)
    : null;

  return {
    ok: true,
    auth: {
      userId,
      userAuthToken,
      authMethod: userId ? "session" : "none",
    },
    draftCtx: userId ? { db, userId } : null,
  };
}
