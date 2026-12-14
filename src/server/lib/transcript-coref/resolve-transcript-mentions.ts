import { resolveMentions } from "./resolve-mentions";
import {
  MentionResolutionResultSchema,
  type MentionResolutionResult,
  type ResolveMentionsInput,
} from "./schema";

/**
 * 保存済みの抽出結果だけを PR1 の純関数に通す。モデルは構築しない。
 */
export function runResolveTranscriptMentions(
  input: ResolveMentionsInput,
): MentionResolutionResult {
  return MentionResolutionResultSchema.parse(resolveMentions(input));
}
