import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import { sanitizeReading } from "./sanitize-mention";
import {
  defaultTranscriptCorefModel,
  defaultTranscriptCorefReasoningEffort,
} from "./transcript-model";

const ReadingBatchSchema = z.object({
  readings: z.array(
    z.object({
      name: z.string(),
      reading: z.string().nullable(),
    }),
  ),
});

const SYSTEM = `You give hiragana readings for personal names.
Return one item for every input name, copying the name exactly.
reading is hiragana, or null when you cannot read the name.
Do not guess a reading you are not sure of. Do not add explanations.`;

function isReasoningModel(model: string): boolean {
  return /^(gpt-5|o\d)/i.test(model);
}

/**
 * 人物名の読みを 1 回の構造化出力でまとめて推定する。
 * 再計算では呼ばない。結果は sourceGraph の properties.reading に残す。
 */
export async function estimatePersonNameReadings(
  names: readonly string[],
  options?: { model?: string; signal?: AbortSignal },
): Promise<Record<string, string | null>> {
  const unique = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))];
  if (unique.length === 0) return {};
  if (options?.signal?.aborted) {
    const error = new Error("Transcript extraction was cancelled");
    error.name = "AbortError";
    throw error;
  }
  const model = options?.model ?? defaultTranscriptCorefModel();
  const effort = defaultTranscriptCorefReasoningEffort().trim();
  const chat = isReasoningModel(model)
    ? new ChatOpenAI({
        model,
        temperature: 1,
        maxCompletionTokens: 4000,
        modelKwargs: effort ? { reasoning_effort: effort } : undefined,
      })
    : new ChatOpenAI({ model, temperature: 0, maxTokens: 4000 });
  const structured = chat.withStructuredOutput(ReadingBatchSchema, {
    name: "person_name_readings",
    strict: true,
  });
  const raw: unknown = await structured.invoke(
    [new SystemMessage(SYSTEM), new HumanMessage(JSON.stringify({ names: unique }))],
    { signal: options?.signal },
  );
  const parsed = ReadingBatchSchema.parse(raw);
  const result: Record<string, string | null> = {};
  for (const name of unique) result[name] = null;
  for (const item of parsed.readings) {
    if (!Object.prototype.hasOwnProperty.call(result, item.name)) continue;
    result[item.name] = sanitizeReading(item.reading);
  }
  return result;
}
