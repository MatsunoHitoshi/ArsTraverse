export const PLATFORM_MCP_SCOPE = "__platform__";

export const MCP_TOKEN_TTL_OPTIONS = ["30", "90", "365", "never"] as const;

export type McpTokenTtlOption = (typeof MCP_TOKEN_TTL_OPTIONS)[number];

export const DEFAULT_MCP_TOKEN_TTL: McpTokenTtlOption = "90";

export const MCP_CLIENT_NAME_MAX_LENGTH = 100;

export const MCP_OAUTH_STATE_MAX_LENGTH = 512;

/** 失効前・期限前のトークンを、ユーザごとにこの件数まで発行できる。 */
export const MCP_ACTIVE_TOKEN_LIMIT = 50;

export function isMcpTokenTtlOption(value: string): value is McpTokenTtlOption {
  return (MCP_TOKEN_TTL_OPTIONS as readonly string[]).includes(value);
}

/** 外部リダイレクトでは無期限を出さない。コピーして環境変数に入れる発行だけが無期限。 */
export function ttlOptionsForAuthorize(
  hasRedirect: boolean,
): McpTokenTtlOption[] {
  if (!hasRedirect) {
    return [...MCP_TOKEN_TTL_OPTIONS];
  }
  return MCP_TOKEN_TTL_OPTIONS.filter((option) => option !== "never");
}

export type McpTokenIssueRejection =
  | "clientNameTooLong"
  | "stateTooLong"
  | "unlimitedWithRedirect"
  | "tooManyActive";

export function mcpTokenIssueRejection(input: {
  clientName: string;
  state: string;
  ttl: string;
  redirectUri: string;
  activeCount: number;
}): McpTokenIssueRejection | null {
  if (input.clientName.length > MCP_CLIENT_NAME_MAX_LENGTH) {
    return "clientNameTooLong";
  }
  if (input.state.length > MCP_OAUTH_STATE_MAX_LENGTH) {
    return "stateTooLong";
  }
  if (input.ttl === "never" && input.redirectUri.length > 0) {
    return "unlimitedWithRedirect";
  }
  if (input.activeCount >= MCP_ACTIVE_TOKEN_LIMIT) {
    return "tooManyActive";
  }
  return null;
}

export type IssueMcpTokenResult =
  | {
      ok: true;
      token: string;
      /** null は無期限 */
      expiresAt: string | null;
      clientName: string;
      scope: "platform" | "topic_space";
      topicSpaceId: string | null;
      platformMcpUrl: string;
      mcpUrl: string | null;
      cursorConfigJson: string;
      redirectUrl?: string;
    }
  | { ok: false; error: string };

export type ExternalOAuthParams = {
  redirectUri: string;
  state: string;
  responseMode: "query";
};

export function resolveInitialScopeSelection(
  initialTopicSpaceId: string,
  topicSpaceIds: readonly string[],
): string {
  if (
    initialTopicSpaceId &&
    initialTopicSpaceId !== PLATFORM_MCP_SCOPE
  ) {
    return initialTopicSpaceId;
  }

  return topicSpaceIds[0] ?? PLATFORM_MCP_SCOPE;
}
