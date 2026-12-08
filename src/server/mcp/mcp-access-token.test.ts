import { createHmac, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const testSecret = randomBytes(24).toString("hex");
process.env.SKIP_ENV_VALIDATION = "1";
process.env.NEXTAUTH_SECRET = testSecret;
vi.stubEnv("SKIP_ENV_VALIDATION", "1");
vi.stubEnv("NEXTAUTH_SECRET", testSecret);

const { findUnique, updateMany, findFirst } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  findFirst: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {
    mcpAccessToken: {
      findUnique,
      updateMany,
    },
    account: {
      findFirst,
    },
  },
}));

vi.mock("@/server/auth", () => ({
  getServerAuthSession: vi.fn(async () => null),
}));

function issueLegacyToken(input: {
  sub: string;
  client: string;
  topicSpaceIds: string[];
  exp: number;
}): string {
  const payload = {
    sub: input.sub,
    client: input.client,
    topicSpaceIds: input.topicSpaceIds,
    exp: input.exp,
    typ: "mcp_access" as const,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", testSecret)
    .update(body)
    .digest("base64url");
  return `mcp1.${body}.${signature}`;
}

const { createMcpAccessToken, verifyMcpAccessToken } = await import(
  "./mcp-access-token"
);
const {
  MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS,
  MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS,
  MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS,
  lookupRecordedMcpAccessToken,
  noteMcpAccessTokenUsed,
  resetMcpAccessTokenRevocationStateForTests,
} = await import("./mcp-access-token-revocation");
const { buildExternalOAuthRedirectUrl } = await import(
  "./external-oauth-redirect"
);
const { buildMcpClientConfigJson } = await import("./mcp-client-config");
const { resolveMcpAuth } = await import("./resolve-mcp-auth");
const { revokeOwnedMcpAccessToken } = await import("./mcp-access-token-revoke");
const { NextRequest } = await import("next/server");

function activeLedgerRow(userId = "user_1") {
  return { revokedAt: null, userId, expiresAt: null };
}

function requestWithBearer(token: string): InstanceType<typeof NextRequest> {
  return new NextRequest("https://example.test/api/mcp", {
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset();
  updateMany.mockResolvedValue({ count: 1 });
  findFirst.mockReset();
  findFirst.mockResolvedValue(null);
  resetMcpAccessTokenRevocationStateForTests();
});

describe("MCP access tokens", () => {
  it("accepts a token with no expiry when the ledger row is active", async () => {
    findUnique.mockResolvedValue(activeLedgerRow());
    const issued = createMcpAccessToken({
      userId: "user_1",
      clientName: "sos-research",
      topicSpaceIds: [],
      neverExpires: true,
    });

    expect(issued.expiresAt).toBeNull();
    expect(issued.payload.exp).toBeUndefined();
    expect(issued.payload.jti).toEqual(expect.any(String));

    const verified = verifyMcpAccessToken(issued.token);
    expect(verified).toMatchObject({
      sub: "user_1",
      client: "sos-research",
      topicSpaceIds: [],
      typ: "mcp_access",
      jti: issued.payload.jti,
    });
    expect(verified?.exp).toBeUndefined();

    const result = await resolveMcpAuth(requestWithBearer(issued.token), null);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.auth.userId).toBe("user_1");
      expect(result.auth.authMethod).toBe("access_token");
    }
  });

  it("returns 401 for a revoked token", async () => {
    const issued = createMcpAccessToken({
      userId: "user_1",
      clientName: "sos-research",
      topicSpaceIds: [],
      neverExpires: true,
    });
    findUnique.mockResolvedValue({
      revokedAt: new Date("2026-12-01T00:00:00.000Z"),
    });

    const result = await resolveMcpAuth(requestWithBearer(issued.token), null);
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: "Invalid MCP bearer token",
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: issued.payload.jti },
      select: { userId: true, expiresAt: true, revokedAt: true },
    });
  });

  it("rejects a tampered signature", () => {
    const issued = createMcpAccessToken({
      userId: "user_1",
      clientName: "sos-research",
      topicSpaceIds: [],
      ttlDays: 90,
    });
    const parts = issued.token.split(".");
    const signature = parts[2] ?? "";
    const flipped =
      signature.slice(0, -1) + (signature.endsWith("a") ? "b" : "a");
    expect(verifyMcpAccessToken(`${parts[0]}.${parts[1]}.${flipped}`)).toBeNull();
  });

  it("rejects a recorded token after its jti is removed", () => {
    const issued = createMcpAccessToken({
      userId: "user_1",
      clientName: "sos-research",
      topicSpaceIds: [],
      neverExpires: true,
    });
    const parts = issued.token.split(".");
    const payload = JSON.parse(
      Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
    ) as { jti?: string };
    delete payload.jti;
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const resigned = createHmac("sha256", testSecret)
      .update(body)
      .digest("base64url");

    expect(verifyMcpAccessToken(`${parts[0]}.${body}.${parts[2]}`)).toBeNull();
    expect(verifyMcpAccessToken(`${parts[0]}.${body}.${resigned}`)).toBeNull();
  });

  it("returns 401 when the ledger user does not match the signed subject", async () => {
    const issued = createMcpAccessToken({
      userId: "user_1",
      clientName: "sos-research",
      topicSpaceIds: [],
      ttlDays: 90,
    });
    findUnique.mockResolvedValue({
      revokedAt: null,
      userId: "someone_else",
      expiresAt: null,
    });

    const result = await resolveMcpAuth(requestWithBearer(issued.token), null);
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: "Invalid MCP bearer token",
    });
  });

  it("returns 401 when the ledger expiry is already past", async () => {
    const issued = createMcpAccessToken({
      userId: "user_1",
      clientName: "sos-research",
      topicSpaceIds: [],
      ttlDays: 90,
    });
    findUnique.mockResolvedValue({
      revokedAt: null,
      userId: "user_1",
      expiresAt: new Date(Date.now() - 60_000),
    });

    const result = await resolveMcpAuth(requestWithBearer(issued.token), null);
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: "Invalid MCP bearer token",
    });
  });

  it("does not drop the revocation cache when another user tries to revoke", async () => {
    findUnique.mockResolvedValue(activeLedgerRow("owner"));
    await lookupRecordedMcpAccessToken("token_owned", "owner", 1_000);
    findUnique.mockClear();

    const missed = await revokeOwnedMcpAccessToken(
      async (args) => {
        expect(args.where.userId).toBe("intruder");
        return { count: 0 };
      },
      async () => null,
      "intruder",
      "token_owned",
    );
    expect(missed).toEqual({ ok: false, code: "NOT_FOUND" });

    await expect(
      lookupRecordedMcpAccessToken("token_owned", "owner", 2_000),
    ).resolves.toBe("active");
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("accepts a legacy token until it expires without reading the ledger", async () => {
    const token = issueLegacyToken({
      sub: "user_1",
      client: "sos-research",
      topicSpaceIds: [],
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
    });

    const verified = verifyMcpAccessToken(token);
    expect(verified).toMatchObject({
      sub: "user_1",
      client: "sos-research",
      typ: "mcp_access",
    });
    expect(verified?.jti).toBeUndefined();

    const result = await resolveMcpAuth(requestWithBearer(token), null);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.auth.userId).toBe("user_1");
      expect(result.auth.authMethod).toBe("access_token");
    }
    expect(findUnique).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("rejects an expired legacy token", async () => {
    const token = issueLegacyToken({
      sub: "user_1",
      client: "sos-research",
      topicSpaceIds: [],
      exp: Math.floor(Date.now() / 1000) - 60,
    });

    const result = await resolveMcpAuth(requestWithBearer(token), null);
    expect(result).toEqual({
      ok: false,
      status: 401,
      message: "Invalid MCP bearer token",
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("omits expires_at on an unlimited external redirect", () => {
    const unlimited = new URL(
      buildExternalOAuthRedirectUrl({
        redirectUri: "https://example.test/callback",
        token: "placeholder",
        expiresAt: null,
        state: "state-1",
      }),
    );
    expect(unlimited.searchParams.has("expires_at")).toBe(false);
    expect(unlimited.searchParams.get("token")).toBe("placeholder");
    expect(unlimited.searchParams.get("state")).toBe("state-1");
    expect(unlimited.toString().includes("never")).toBe(false);

    const unreadable = new URL(
      buildExternalOAuthRedirectUrl({
        redirectUri: "https://example.test/callback",
        token: "placeholder",
        expiresAt: "never",
      }),
    );
    expect(unreadable.searchParams.has("expires_at")).toBe(false);

    const finite = new URL(
      buildExternalOAuthRedirectUrl({
        redirectUri: "https://example.test/callback",
        token: "placeholder",
        expiresAt: "2026-03-07T00:00:00.000Z",
      }),
    );
    expect(finite.searchParams.get("expires_at")).toBe(
      "2026-03-07T00:00:00.000Z",
    );
  });

  it("uses null for unlimited expiry in the client config json", () => {
    const parsed = JSON.parse(
      buildMcpClientConfigJson({
        expiresAt: null,
        mcpServers: {
          "arstraverse-platform": {
            url: "https://example.test/api/mcp",
            headers: { Authorization: "Bearer placeholder" },
          },
        },
      }),
    ) as {
      expiresAt: unknown;
    };

    expect(parsed.expiresAt).toBeNull();
    expect(JSON.stringify(parsed).includes("never")).toBe(false);

    const finite = JSON.parse(
      buildMcpClientConfigJson({
        expiresAt: new Date("2026-03-07T00:00:00.000Z"),
        mcpServers: {},
      }),
    ) as { expiresAt: unknown };
    expect(finite.expiresAt).toBe("2026-03-07T00:00:00.000Z");
  });
});

describe("MCP access token ledger reads", () => {
  it("reads the ledger identity columns and reuses them within the cache window", async () => {
    findUnique.mockResolvedValue(activeLedgerRow());

    await expect(
      lookupRecordedMcpAccessToken("token_1", "user_1", 1_000),
    ).resolves.toBe("active");
    await expect(
      lookupRecordedMcpAccessToken(
        "token_1",
        "user_1",
        1_000 + MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS - 1,
      ),
    ).resolves.toBe("active");
    await expect(
      lookupRecordedMcpAccessToken(
        "token_1",
        "someone_else",
        1_000 + MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS - 1,
      ),
    ).resolves.toBe("revoked");

    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: "token_1" },
      select: { userId: true, expiresAt: true, revokedAt: true },
    });

    await lookupRecordedMcpAccessToken(
      "token_1",
      "user_1",
      1_000 + MCP_ACCESS_TOKEN_REVOCATION_CACHE_TTL_MS,
    );
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it("treats a missing row as revoked", async () => {
    findUnique.mockResolvedValue(null);
    await expect(
      lookupRecordedMcpAccessToken("missing", "user_1"),
    ).resolves.toBe("revoked");
  });

  it("fails closed when the ledger cannot be read, then retries after the short cache", async () => {
    findUnique.mockRejectedValue(new Error("database unavailable"));

    await expect(
      lookupRecordedMcpAccessToken("token_2", "user_1", 0),
    ).resolves.toBe("revoked");
    findUnique.mockClear();
    await lookupRecordedMcpAccessToken(
      "token_2",
      "user_1",
      MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS - 1,
    );
    expect(findUnique).not.toHaveBeenCalled();

    findUnique.mockResolvedValue(activeLedgerRow());
    await expect(
      lookupRecordedMcpAccessToken(
        "token_2",
        "user_1",
        MCP_ACCESS_TOKEN_REVOCATION_ERROR_CACHE_TTL_MS,
      ),
    ).resolves.toBe("active");
  });

  it("writes lastUsedAt after the response, and only when the row is stale", () => {
    noteMcpAccessTokenUsed("token_3", 0);
    noteMcpAccessTokenUsed("token_3", 1_000);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "token_3",
        OR: [
          { lastUsedAt: null },
          {
            lastUsedAt: {
              lt: new Date(0 - MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS),
            },
          },
        ],
      },
      data: { lastUsedAt: new Date(0) },
    });

    noteMcpAccessTokenUsed(
      "token_3",
      MCP_ACCESS_TOKEN_LAST_USED_WRITE_INTERVAL_MS,
    );
    expect(updateMany).toHaveBeenCalledTimes(2);
  });
});
