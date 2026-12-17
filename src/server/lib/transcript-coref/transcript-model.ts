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

/** 読み推定だけの既定。メンション抽出の `KG_PHASE1_MODEL` とは独立。 */
export const DEFAULT_READING_MODEL = "gpt-5.4-nano";

/** 読み推定だけの既定。未設定は "none"。`KG_PHASE1_REASONING_EFFORT` とは独立。 */
export const DEFAULT_READING_REASONING_EFFORT = "none";

export function defaultReadingModel(): string {
  const configured = process.env.KG_READING_MODEL?.trim();
  if (configured) return configured;
  return DEFAULT_READING_MODEL;
}

/** 未設定は "none"。空文字はモデル既定に委ねる印としてそのまま返す。 */
export function defaultReadingReasoningEffort(): string {
  return process.env.KG_READING_REASONING_EFFORT ?? DEFAULT_READING_REASONING_EFFORT;
}
