import { describe, expect, it } from "vitest";
import {
  MCP_ACTIVE_TOKEN_LIMIT,
  MCP_CLIENT_NAME_MAX_LENGTH,
  MCP_OAUTH_STATE_MAX_LENGTH,
  mcpTokenIssueRejection,
  ttlOptionsForAuthorize,
} from "./types";

describe("MCP token issue policy", () => {
  const base = {
    clientName: "sos-research",
    state: "state-1",
    ttl: "90",
    redirectUri: "",
    activeCount: 0,
  };

  it("rejects an unlimited token when the issue returns to an external app", () => {
    expect(ttlOptionsForAuthorize(true)).not.toContain("never");
    expect(ttlOptionsForAuthorize(false)).toContain("never");
    expect(
      mcpTokenIssueRejection({
        ...base,
        ttl: "never",
        redirectUri: "https://example.test/callback",
      }),
    ).toBe("unlimitedWithRedirect");
    expect(
      mcpTokenIssueRejection({ ...base, ttl: "never", redirectUri: "" }),
    ).toBeNull();
  });

  it("rejects issue once the active token limit is reached", () => {
    expect(
      mcpTokenIssueRejection({
        ...base,
        activeCount: MCP_ACTIVE_TOKEN_LIMIT - 1,
      }),
    ).toBeNull();
    expect(
      mcpTokenIssueRejection({
        ...base,
        activeCount: MCP_ACTIVE_TOKEN_LIMIT,
      }),
    ).toBe("tooManyActive");
  });

  it("rejects an oversized client name or oauth state", () => {
    expect(
      mcpTokenIssueRejection({
        ...base,
        clientName: "a".repeat(MCP_CLIENT_NAME_MAX_LENGTH + 1),
      }),
    ).toBe("clientNameTooLong");
    expect(
      mcpTokenIssueRejection({
        ...base,
        clientName: "a".repeat(MCP_CLIENT_NAME_MAX_LENGTH),
      }),
    ).toBeNull();
    expect(
      mcpTokenIssueRejection({
        ...base,
        state: "s".repeat(MCP_OAUTH_STATE_MAX_LENGTH + 1),
      }),
    ).toBe("stateTooLong");
  });
});
