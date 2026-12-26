import { overlayPlainTextGraph, type PlainTextOverlay } from "./overlay-plaintext";
import { resolveMentions, speakersAfterOverrides } from "./resolve-mentions";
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
 * 話者の手動修正を先に適用し、解決と重ね合わせで同じ話者表を使う。
 */
export function runResolveTranscriptMentions(
  input: ResolveMentionsInput,
): ResolveTranscriptMentionsResult {
  const resolved = MentionResolutionResultSchema.parse(resolveMentions(input));
  if (!input.plainTextGraph) return resolved;
  const speakers = speakersAfterOverrides(input.speakers, input.segments, input.overrides);
  return {
    ...resolved,
    plainTextOverlay: overlayPlainTextGraph({
      plainTextGraph: input.plainTextGraph,
      entities: resolved.entities,
      mentions: input.extraction.rawMentions,
      mentionResolutions: resolved.mentionResolutions,
      segments: input.segments,
      speakers,
      knownEntities: input.knownEntities,
      affixConfig: input.options?.affixConfig,
      speakerNameConflicts: resolved.speakerNameConflicts,
    }),
  };
}
