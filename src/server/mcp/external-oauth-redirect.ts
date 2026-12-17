import { env } from "@/env";

export function getAllowedExternalOAuthRedirectUris(): string[] {
  const raw = env.EXTERNAL_OAUTH_REDIRECT_URIS;
  if (!raw) return [];
  return raw
    .split(",")
    .map((uri) => uri.trim())
    .filter(Boolean);
}

function normalizeRedirectUri(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validateExternalOAuthRedirectUri(redirectUri: string): boolean {
  const normalized = normalizeRedirectUri(redirectUri);
  if (!normalized) return false;

  const allowed = getAllowedExternalOAuthRedirectUris();
  if (allowed.length === 0) return false;

  return allowed.some((candidate) => {
    const normalizedCandidate = normalizeRedirectUri(candidate);
    return normalizedCandidate === normalized;
  });
}

function isFiniteTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

export function buildExternalOAuthRedirectUrl(input: {
  redirectUri: string;
  token: string;
  /** 無期限のときは null または省略。expires_at は付けない。 */
  expiresAt?: string | null;
  state?: string;
}): string {
  const url = new URL(input.redirectUri);
  url.searchParams.set("token", input.token);
  if (input.expiresAt && isFiniteTimestamp(input.expiresAt)) {
    url.searchParams.set("expires_at", input.expiresAt);
  }
  if (input.state) {
    url.searchParams.set("state", input.state);
  }
  return url.toString();
}
