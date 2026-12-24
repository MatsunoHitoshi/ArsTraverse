import { overlayPlainTextGraph, type PlainTextOverlay } from "./overlay-plaintext";
import { resolveMentions } from "./resolve-mentions";
import {
  MentionResolutionResultSchema,
  type MentionResolutionResult,
  type ResolveMentionsInput,
} from "./schema";

export type ResolveTranscriptMentionsResult = MentionResolutionResult & {
  plainTextOverlay?: PlainTextOverlay;
};

/**
 * 保存済みの抽出結果だけを純関数に通す。モデルは構築しない。
 * `plainTextGraph` があるときは、そのグラフへ解決結果を重ね直す。
 */
export function runResolveTranscriptMentions(
  input: ResolveMentionsInput,
): ResolveTranscriptMentionsResult {
  const resolved = MentionResolutionResultSchema.parse(resolveMentions(input));
  if (!input.plainTextGraph) return resolved;
  return {
    ...resolved,
    plainTextOverlay: overlayPlainTextGraph({
      plainTextGraph: input.plainTextGraph,
      entities: resolved.entities,
      mentions: input.extraction.rawMentions,
      mentionResolutions: resolved.mentionResolutions,
      segments: input.segments,
      speakers: input.speakers,
      knownEntities: input.knownEntities,
      affixConfig: input.options?.affixConfig,
    }),
  };
}
