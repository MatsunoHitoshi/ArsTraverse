"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "i18n/navigation";
import { api, type RouterOutputs } from "@/trpc/react";

type TokenRow = RouterOutputs["mcpAccessToken"]["list"]["items"][number];

function asDate(value: Date | string | null): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDate(value: Date | null, locale: string): string | null {
  if (!value) return null;
  return value.toLocaleString(locale === "ja" ? "ja-JP" : "en-US");
}

function tokenStatus(token: TokenRow): "active" | "revoked" | "expired" {
  if (token.revokedAt) return "revoked";
  const expiresAt = asDate(token.expiresAt);
  if (expiresAt && expiresAt.getTime() <= Date.now()) return "expired";
  return "active";
}

export function McpAccessTokens() {
  const t = useTranslations("mcpTokens");
  const locale = useLocale();
  const utils = api.useUtils();
  const tokens = api.mcpAccessToken.list.useInfiniteQuery(
    {},
    {
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    },
  );
  const invalidate = async () => {
    await utils.mcpAccessToken.list.invalidate();
  };
  const revoke = api.mcpAccessToken.revoke.useMutation({
    onSuccess: invalidate,
  });
  const revokeAll = api.mcpAccessToken.revokeAllActive.useMutation({
    onSuccess: invalidate,
  });
  const [pendingId, setPendingId] = useState<string | null>(null);
  const items = tokens.data?.pages.flatMap((page) => page.items) ?? [];
  const hasActive = items.some((token) => tokenStatus(token) === "active");

  const statusLabel = {
    active: t("statusActive"),
    revoked: t("statusRevoked"),
    expired: t("statusExpired"),
  } as const;

  return (
    <section id="mcp-tokens" className="mb-6 border-t border-slate-600 pt-6">
      <div className="mb-2 text-lg font-semibold text-slate-50">{t("title")}</div>
      <p className="mb-4 text-sm leading-relaxed text-slate-300">
        {t("description")}
      </p>

      {tokens.isLoading ? (
        <p className="text-sm text-slate-400">{t("loading")}</p>
      ) : null}

      {tokens.isError ? (
        <p className="text-sm text-red-400">{t("loadError")}</p>
      ) : null}

      {tokens.data && items.length === 0 ? (
        <p className="text-sm text-slate-400">
          {t("empty")}{" "}
          <Link href="/mcp/authorize" className="underline hover:text-slate-200">
            {t("issueLink")}
          </Link>
        </p>
      ) : null}

      {hasActive ? (
        <div className="mb-4">
          <p className="mb-2 text-xs leading-relaxed text-slate-400">
            {t("revokeAllNote")}
          </p>
          <button
            type="button"
            disabled={revokeAll.isPending}
            onClick={() => {
              if (!window.confirm(t("revokeAllConfirm"))) {
                return;
              }
              revokeAll.mutate();
            }}
            className="rounded-md border border-red-800/80 px-3 py-1.5 text-xs text-red-300 hover:bg-red-950/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {revokeAll.isPending ? t("revokingAll") : t("revokeAll")}
          </button>
        </div>
      ) : null}

      {items.length > 0 ? (
        <ul className="space-y-3">
          {items.map((token) => {
            const status = tokenStatus(token);
            const issuedAt = formatDate(asDate(token.issuedAt), locale);
            const expiresAt = formatDate(asDate(token.expiresAt), locale);
            const lastUsedAt = formatDate(asDate(token.lastUsedAt), locale);
            const scope =
              token.scope === "platform" || token.topicSpaces.length === 0
                ? t("scopePlatform")
                : token.topicSpaces
                    .map((space) =>
                      space.name
                        ? t("scopeRepository", { name: space.name })
                        : t("scopeRepositoryUnknown", { id: space.id }),
                    )
                    .join(", ");

            return (
              <li
                key={token.id}
                className="rounded-lg border border-slate-600 bg-slate-900/40 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1 text-sm text-slate-300">
                    <div className="font-medium text-slate-100">
                      {token.clientName}
                    </div>
                    <div>
                      {t("scope")}: {scope}
                    </div>
                    <div>
                      {t("issuedAt")}: {issuedAt}
                    </div>
                    <div>
                      {t("expiresAt")}: {expiresAt ?? t("expiresNever")}
                    </div>
                    <div>
                      {t("lastUsed")}: {lastUsedAt ?? t("lastUsedNever")}
                    </div>
                    <div>
                      {t("status")}: {statusLabel[status]}
                    </div>
                    <div className="break-all font-mono text-xs text-slate-500">
                      {t("tokenId")}: {token.id}
                    </div>
                  </div>
                  {status === "active" ? (
                    <button
                      type="button"
                      disabled={revoke.isPending && pendingId === token.id}
                      onClick={() => {
                        if (
                          !window.confirm(
                            t("revokeConfirm", { client: token.clientName }),
                          )
                        ) {
                          return;
                        }
                        setPendingId(token.id);
                        revoke.mutate(
                          { id: token.id },
                          {
                            onSettled: () => setPendingId(null),
                          },
                        );
                      }}
                      className="shrink-0 rounded-md border border-red-800/80 px-3 py-1.5 text-xs text-red-300 hover:bg-red-950/40 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {revoke.isPending && pendingId === token.id
                        ? t("revoking")
                        : t("revoke")}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {tokens.hasNextPage ? (
        <button
          type="button"
          disabled={tokens.isFetchingNextPage}
          onClick={() => {
            void tokens.fetchNextPage();
          }}
          className="mt-4 rounded-md border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {tokens.isFetchingNextPage ? t("loadingMore") : t("loadMore")}
        </button>
      ) : null}

      {revoke.isError ? (
        <p className="mt-3 text-sm text-red-400">{t("revokeError")}</p>
      ) : null}

      {revokeAll.isError ? (
        <p className="mt-3 text-sm text-red-400">{t("revokeAllError")}</p>
      ) : null}

      {items.length > 0 ? (
        <p className="mt-4 text-sm">
          <Link href="/mcp/authorize" className="underline hover:text-slate-200">
            {t("issueLink")}
          </Link>
        </p>
      ) : null}
    </section>
  );
}
