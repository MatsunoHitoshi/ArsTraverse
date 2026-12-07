export const PLATFORM_MCP_SCOPE = "__platform__";

export const MCP_TOKEN_TTL_OPTIONS = ["30", "90", "365", "never"] as const;

export type McpTokenTtlOption = (typeof MCP_TOKEN_TTL_OPTIONS)[number];

export const DEFAULT_MCP_TOKEN_TTL: McpTokenTtlOption = "90";

export function isMcpTokenTtlOption(value: string): value is McpTokenTtlOption {
  return (MCP_TOKEN_TTL_OPTIONS as readonly string[]).includes(value);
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
