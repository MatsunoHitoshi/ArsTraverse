export type McpClientServerConfig = {
  url: string;
  headers: { Authorization: string };
};

/**
 * Cursor に貼る設定。expiresAt が null のときは無期限。
 * "never" のような文字列は入れない。
 */
export function buildMcpClientConfigJson(input: {
  expiresAt: Date | null;
  mcpServers: Record<string, McpClientServerConfig>;
}): string {
  return JSON.stringify(
    {
      expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
      mcpServers: input.mcpServers,
    },
    null,
    2,
  );
}
