/** Phase 1 と同じ既定。`KG_PHASE1_MODEL` で上書きする。 */
export const DEFAULT_TRANSCRIPT_COREF_MODEL = "gpt-5.4-mini";

export function defaultTranscriptCorefModel(): string {
  const configured = process.env.KG_PHASE1_MODEL?.trim();
  if (configured) return configured;
  return DEFAULT_TRANSCRIPT_COREF_MODEL;
}

/** Phase 1 と同じ。未設定は "low"。空文字はモデル既定に委ねる印としてそのまま返す。 */
export function defaultTranscriptCorefReasoningEffort(): string {
  return process.env.KG_PHASE1_REASONING_EFFORT ?? "low";
}
