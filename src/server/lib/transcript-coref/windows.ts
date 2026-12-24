import type { TranscriptSegment } from "./schema";

export const DEFAULT_WINDOW_MAX_TOKENS = 800;
export const DEFAULT_WINDOW_CONTEXT_TOKENS = 200;

export type TranscriptWindowSegment = {
  segmentId: string;
  speakerId: string;
  startMs: number;
  endMs: number;
  text: string;
  isContext: boolean;
  windowRole: "primary" | "context";
};

export type TranscriptWindow = {
  windowId: string;
  segments: TranscriptWindowSegment[];
  estimatedTokens: number;
};

type PackedSegment = {
  segment: TranscriptSegment;
  role: "primary" | "context";
  tokens: number;
};

/**
 * トークン概算。CJK は 1、それ以外は 4 文字で 1。空文字は 0。
 * モデルのトークナイザではなく、窓分割の予算用。
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let score = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    score += isCjk(code) ? 1 : 0.25;
  }
  return Math.max(1, Math.ceil(score));
}

function isCjk(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/**
 * 発話の途中では割らない。
 * `isContext` の発話は primary の予算に数えず、直後の primary と同じ窓に context として入る。
 * 直前の窓の primary は、次の窓の先頭に context として重ねる（`contextTokens` まで。0 のときは重ねない）。
 * 直前の 1 発話が予算を超えても、最低 1 発話は重ねる。
 */
export function splitTranscriptIntoWindows(
  segments: readonly TranscriptSegment[],
  options?: { maxTokens?: number; contextTokens?: number },
): TranscriptWindow[] {
  const maxTokens = options?.maxTokens ?? DEFAULT_WINDOW_MAX_TOKENS;
  const contextTokens = options?.contextTokens ?? DEFAULT_WINDOW_CONTEXT_TOKENS;
  const groups = packGroups(segments, maxTokens);
  return groups.map((group, index) => {
    const previous = index > 0 ? groups[index - 1] : undefined;
    const overlap = previous ? overlapFrom(previous, contextTokens) : [];
    const seen = new Set(group.map((entry) => entry.segment.segmentId));
    const leading = overlap.filter((entry) => !seen.has(entry.segment.segmentId));
    const combined = [...leading, ...group];
    return {
      windowId: `window:${index}`,
      segments: combined.map(toWindowSegment),
      estimatedTokens: combined.reduce((sum, entry) => sum + entry.tokens, 0),
    };
  });
}

function packGroups(segments: readonly TranscriptSegment[], maxTokens: number): PackedSegment[][] {
  const groups: PackedSegment[][] = [];
  let current: PackedSegment[] = [];
  let primaryTokens = 0;

  const pushGroup = (carry: PackedSegment[]) => {
    if (current.length > 0) groups.push(current);
    current = carry;
    primaryTokens = 0;
  };

  for (const segment of segments) {
    const item: PackedSegment = {
      segment,
      role: segment.isContext ? "context" : "primary",
      tokens: estimateTokens(segment.text),
    };
    const hasPrimary = current.some((entry) => entry.role === "primary");
    if (item.role === "primary" && hasPrimary && primaryTokens + item.tokens > maxTokens) {
      const splitAt = lastPrimaryIndex(current) + 1;
      const stay = current.slice(0, splitAt);
      const carry = current.slice(splitAt).map((entry) => ({ ...entry, role: "context" as const }));
      current = stay;
      pushGroup(carry);
    }
    current.push(item);
    if (item.role === "primary") primaryTokens += item.tokens;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function lastPrimaryIndex(items: readonly PackedSegment[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]?.role === "primary") return index;
  }
  return -1;
}

function overlapFrom(group: readonly PackedSegment[], contextTokens: number): PackedSegment[] {
  if (contextTokens <= 0) return [];
  const primaries = group.filter((entry) => entry.role === "primary");
  const chosen: PackedSegment[] = [];
  let used = 0;
  for (let index = primaries.length - 1; index >= 0; index -= 1) {
    const primary = primaries[index];
    if (!primary) continue;
    if (used > 0 && used + primary.tokens > contextTokens) break;
    chosen.push({ ...primary, role: "context" });
    used += primary.tokens;
  }
  chosen.reverse();
  return chosen;
}

function toWindowSegment(entry: PackedSegment): TranscriptWindowSegment {
  return {
    segmentId: entry.segment.segmentId,
    speakerId: entry.segment.speakerId,
    startMs: entry.segment.startMs,
    endMs: entry.segment.endMs,
    text: entry.segment.text,
    isContext: entry.segment.isContext ?? false,
    windowRole: entry.role,
  };
}
