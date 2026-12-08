import { createHmac, timingSafeEqual } from "crypto";
import { createId } from "@/app/_utils/cuid/cuid";
import { env } from "@/env";

const TOKEN_PREFIX = "mcp1";
const DEFAULT_TTL_DAYS = 90;
const MAX_TOKEN_ID_LENGTH = 128;

export type McpAccessTokenPayload = {
  sub: string;
  client: string;
  topicSpaceIds: string[];
  /** 無いときは無期限。失効できるよう jti が必須。 */
  exp?: number;
  typ: "mcp_access";
  /** 台帳に記録したトークンの ID。古いトークンには無い。 */
  jti?: string;
};

export type IssuedMcpAccessToken = {
  token: string;
  expiresAt: Date | null;
  tokenId: string | null;
  payload: McpAccessTokenPayload;
};

export type McpAccessTokenRecordStatus = "active" | "revoked";

export const MCP_BEARER_UNAUTHORIZED = {
  ok: false as const,
  status: 401 as const,
  message: "Invalid MCP bearer token",
};

function getSigningSecret(): string | null {
  return env.NEXTAUTH_SECRET?.trim() ?? null;
}

function signBody(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

function safeEqualStrings(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function readStringArray(value: unknown): string[] | null {
  if (!isUnknownArray(value)) {
    return null;
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return null;
    }
    items.push(item);
  }
  return items;
}

export function createMcpAccessToken(input: {
  userId: string;
  clientName: string;
  topicSpaceIds: string[];
  ttlDays?: number;
  neverExpires?: boolean;
  /**
   * legacy は DB に無い古い形（jti なし）。本番の発行では使わない。
   * 期限内なら照合は台帳を見ない。
   */
  format?: "recorded" | "legacy";
  tokenId?: string;
}): IssuedMcpAccessToken {
  const secret = getSigningSecret();
  if (!secret) {
    throw new Error("NEXTAUTH_SECRET is required to issue MCP access tokens");
  }

  const format = input.format ?? "recorded";
  if (format === "legacy" && input.neverExpires) {
    throw new Error("Legacy MCP access tokens must include an expiry");
  }

  let expiresAt: Date | null;
  if (input.neverExpires) {
    expiresAt = null;
  } else {
    const ttlDays = input.ttlDays ?? DEFAULT_TTL_DAYS;
    if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
      throw new Error("MCP access token ttl must be a positive number of days");
    }
    expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  }

  const tokenId = format === "recorded" ? (input.tokenId ?? createId()) : null;
  const payload: McpAccessTokenPayload = {
    sub: input.userId,
    client: input.clientName,
    topicSpaceIds: input.topicSpaceIds,
    typ: "mcp_access",
  };
  if (expiresAt) {
    payload.exp = Math.floor(expiresAt.getTime() / 1000);
  }
  if (tokenId) {
    payload.jti = tokenId;
  }

  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = signBody(body, secret);
  const token = `${TOKEN_PREFIX}.${body}.${signature}`;

  return { token, expiresAt, tokenId, payload };
}

export function verifyMcpAccessToken(
  token: string,
): McpAccessTokenPayload | null {
  const secret = getSigningSecret();
  if (!secret) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    return null;
  }

  const body = parts[1];
  const signature = parts[2];
  if (!body || !signature) {
    return null;
  }

  const expectedSignature = signBody(body, secret);
  if (!safeEqualStrings(signature, expectedSignature)) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    );
    if (!isRecord(parsed)) {
      return null;
    }

    if (parsed.typ !== "mcp_access" || typeof parsed.sub !== "string") {
      return null;
    }
    const topicSpaceIds = readStringArray(parsed.topicSpaceIds);
    if (typeof parsed.client !== "string" || !topicSpaceIds) {
      return null;
    }

    const payload: McpAccessTokenPayload = {
      sub: parsed.sub,
      client: parsed.client,
      topicSpaceIds,
      typ: "mcp_access",
    };

    if ("jti" in parsed && parsed.jti !== undefined) {
      if (
        typeof parsed.jti !== "string" ||
        parsed.jti.length === 0 ||
        parsed.jti.length > MAX_TOKEN_ID_LENGTH
      ) {
        return null;
      }
      payload.jti = parsed.jti;
    }

    if ("exp" in parsed && parsed.exp !== undefined) {
      if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp)) {
        return null;
      }
      if (parsed.exp < Date.now() / 1000) {
        return null;
      }
      payload.exp = parsed.exp;
    } else if (!payload.jti) {
      // 無期限は台帳 ID が無いと失効できない。
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

/**
 * 署名と期限を確認し、台帳に載っているトークンは失効状態も見る。
 * jti の無い古いトークンは期限内なら台帳を読まない。
 */
export async function resolveMcpAccessTokenAuthorization(
  token: string,
  lookupRecordedToken: (
    tokenId: string,
    expectedUserId: string,
  ) => Promise<McpAccessTokenRecordStatus>,
): Promise<
  | { ok: true; payload: McpAccessTokenPayload }
  | typeof MCP_BEARER_UNAUTHORIZED
> {
  const payload = verifyMcpAccessToken(token);
  if (!payload) {
    return MCP_BEARER_UNAUTHORIZED;
  }

  if (payload.jti) {
    const status = await lookupRecordedToken(payload.jti, payload.sub);
    if (status !== "active") {
      return MCP_BEARER_UNAUTHORIZED;
    }
  }

  return { ok: true, payload };
}

export function isTopicSpaceAllowedByAccessToken(
  payload: McpAccessTokenPayload,
  topicSpaceId: string,
): boolean {
  if (payload.topicSpaceIds.length === 0) {
    // プラットフォーム専用トークン（/api/mcp のみ。TopicSpace MCP は不可）
    return false;
  }
  return payload.topicSpaceIds.includes(topicSpaceId);
}
