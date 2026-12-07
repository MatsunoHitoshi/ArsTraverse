"use server";

import { getTranslations } from "next-intl/server";
import { getServerAuthSession } from "@/server/auth";
import { db } from "@/server/db";
import { createMcpAccessToken } from "@/server/mcp/mcp-access-token";
import { buildMcpClientConfigJson } from "@/server/mcp/mcp-client-config";
import {
  buildExternalOAuthRedirectUrl,
  validateExternalOAuthRedirectUri,
} from "@/server/mcp/external-oauth-redirect";
import { env } from "@/env";
import {
  DEFAULT_MCP_TOKEN_TTL,
  PLATFORM_MCP_SCOPE,
  isMcpTokenTtlOption,
  type IssueMcpTokenResult,
} from "./types";

export type { IssueMcpTokenResult } from "./types";

export async function issueMcpAccessToken(input: {
  clientName: string;
  topicSpaceId?: string;
  redirectUri?: string;
  state?: string;
  responseMode?: string;
  ttl?: string;
}): Promise<IssueMcpTokenResult> {
  const t = await getTranslations("mcpAuthorize");
  const session = await getServerAuthSession();
  if (!session?.user?.id) {
    return { ok: false, error: t("loginRequired") };
  }

  const clientName = input.clientName.trim();
  const topicSpaceId = input.topicSpaceId?.trim() ?? "";
  const redirectUri = input.redirectUri?.trim() ?? "";
  const state = input.state?.trim() ?? "";
  const responseMode = input.responseMode?.trim()
    ? input.responseMode.trim()
    : "query";
  const isPlatformOnly =
    !topicSpaceId || topicSpaceId === PLATFORM_MCP_SCOPE;

  if (!clientName) {
    return { ok: false, error: t("clientNameRequired") };
  }

  const trimmedTtl = input.ttl?.trim();
  const ttl = trimmedTtl ? trimmedTtl : DEFAULT_MCP_TOKEN_TTL;
  if (!isMcpTokenTtlOption(ttl)) {
    return { ok: false, error: t("invalidTtl") };
  }

  if (redirectUri) {
    if (responseMode !== "query") {
      return { ok: false, error: t("unsupportedResponseMode") };
    }
    if (!validateExternalOAuthRedirectUri(redirectUri)) {
      return { ok: false, error: t("redirectUriNotAllowed") };
    }
  }

  let topicSpace: { id: string; name: string } | null = null;
  if (!isPlatformOnly) {
    topicSpace = await db.topicSpace.findFirst({
      where: {
        id: topicSpaceId,
        isDeleted: false,
        admins: { some: { id: session.user.id } },
      },
      select: { id: true, name: true },
    });

    if (!topicSpace) {
      return {
        ok: false,
        error: t("repositoryNotFound"),
      };
    }
  }

  let issued: ReturnType<typeof createMcpAccessToken>;
  try {
    issued = createMcpAccessToken({
      userId: session.user.id,
      clientName,
      topicSpaceIds: topicSpace ? [topicSpace.id] : [],
      ...(ttl === "never" ? { neverExpires: true } : { ttlDays: Number(ttl) }),
    });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : t("issueFailed"),
    };
  }

  if (!issued.tokenId) {
    return { ok: false, error: t("issueFailed") };
  }

  try {
    await db.mcpAccessToken.create({
      data: {
        id: issued.tokenId,
        userId: session.user.id,
        clientName,
        scope: isPlatformOnly ? "platform" : "topic_space",
        topicSpaceIds: topicSpace ? [topicSpace.id] : [],
        expiresAt: issued.expiresAt,
      },
    });
  } catch {
    return { ok: false, error: t("issueFailed") };
  }

  const { token, expiresAt } = issued;
  const expiresAtIso = expiresAt ? expiresAt.toISOString() : null;
  const baseUrl = env.NEXT_PUBLIC_BASE_URL.replace(/\/$/, "");
  const platformMcpUrl = `${baseUrl}/api/mcp`;
  const topicSpaceMcpUrl = topicSpace
    ? `${baseUrl}/api/topic-spaces/${topicSpace.id}/mcp`
    : null;

  const mcpServers: Record<
    string,
    { url: string; headers: { Authorization: string } }
  > = {
    "arstraverse-platform": {
      url: platformMcpUrl,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  };

  if (topicSpace && topicSpaceMcpUrl) {
    mcpServers[`arstraverse-${topicSpace.id.slice(0, 8)}`] = {
      url: topicSpaceMcpUrl,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    };
  }

  const cursorConfigJson = buildMcpClientConfigJson({
    expiresAt,
    mcpServers,
  });
  const redirectUrl = redirectUri
    ? buildExternalOAuthRedirectUrl({
        redirectUri,
        token,
        expiresAt: expiresAtIso,
        state: state || undefined,
      })
    : undefined;

  return {
    ok: true,
    token,
    expiresAt: expiresAtIso,
    clientName,
    scope: isPlatformOnly ? "platform" : "topic_space",
    topicSpaceId: topicSpace?.id ?? null,
    platformMcpUrl,
    mcpUrl: topicSpaceMcpUrl,
    cursorConfigJson,
    redirectUrl,
  };
}
