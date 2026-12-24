import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import { MAX_WINDOW_CONCURRENCY } from "./extract-mentions";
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

/** 1 回の構造化出力に載せる名前数。推論トークン込みでも収まる大きさ。 */
const READING_BATCH_SIZE = 40;
/** 推論トークンも maxCompletionTokens に含まれる。バッチ 40 件向け。 */
const READING_MAX_COMPLETION_TOKENS = 8000;

export type ReadingEstimationResult = {
  readings: Record<string, string | null>;
  failedNames: string[];
};

export type ReadingBatchCaller = (
  names: readonly string[],
) => Promise<readonly { name: string; reading: string | null }[]>;

function isReasoningModel(model: string): boolean {
  return /^(gpt-5|o\d)/i.test(model);
}

function batchesOf(names: readonly string[], size: number): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < names.length; index += size) {
    batches.push(names.slice(index, index + size));
  }
  return batches;
}

async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await fn(item);
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function abortError(): Error {
  const error = new Error("Transcript extraction was cancelled");
  error.name = "AbortError";
  return error;
}

/**
 * 人物名の読みを、名前 40 件ずつの構造化出力で推定する。
 * 並列数は窓抽出と同じ 4。成功したバッチは失敗があっても残す。
 * 再計算では呼ばない。結果は sourceGraph の properties.reading に残す。
 */
export async function estimatePersonNameReadings(
  names: readonly string[],
  options?: {
    model?: string;
    signal?: AbortSignal;
    callModel?: ReadingBatchCaller;
    batchSize?: number;
    concurrency?: number;
  },
): Promise<ReadingEstimationResult> {
  const unique = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))];
  if (unique.length === 0) return { readings: {}, failedNames: [] };
  if (options?.signal?.aborted) throw abortError();
  const started = Date.now();
  const batchSize = options?.batchSize ?? READING_BATCH_SIZE;
  const concurrency = Math.min(options?.concurrency ?? MAX_WINDOW_CONCURRENCY, MAX_WINDOW_CONCURRENCY);
  const callModel =
    options?.callModel ??
    defaultCaller(options?.model ?? defaultTranscriptCorefModel(), options?.signal);
  const groups = batchesOf(unique, Math.max(1, batchSize));
  const readings: Record<string, string | null> = {};
  const failedNames: string[] = [];
  const settled = await mapPool(groups, concurrency, async (group) => {
    if (options?.signal?.aborted) throw abortError();
    try {
      const parsed = await callModel(group);
      return { group, parsed, failed: false as const };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (options?.signal?.aborted) throw abortError();
      return { group, parsed: [], failed: true as const };
    }
  });
  for (const batch of settled) {
    if (batch.failed) {
      failedNames.push(...batch.group);
      continue;
    }
    const accepted = new Set(batch.group);
    for (const name of batch.group) readings[name] = null;
    for (const item of batch.parsed) {
      if (!accepted.has(item.name)) continue;
      readings[item.name] = sanitizeReading(item.reading);
    }
  }
  console.log(
    `[transcript-coref] reading estimation: names=${unique.length} batches=${groups.length} elapsedMs=${Date.now() - started} failed=${failedNames.length}`,
  );
  return { readings, failedNames };
}

function defaultCaller(model: string, signal?: AbortSignal): ReadingBatchCaller {
  const effort = defaultTranscriptCorefReasoningEffort().trim();
  const chat = isReasoningModel(model)
    ? new ChatOpenAI({
        model,
        temperature: 1,
        maxCompletionTokens: READING_MAX_COMPLETION_TOKENS,
        modelKwargs: effort ? { reasoning_effort: effort } : undefined,
      })
    : new ChatOpenAI({ model, temperature: 0, maxTokens: READING_MAX_COMPLETION_TOKENS });
  const structured = chat.withStructuredOutput(ReadingBatchSchema, {
    name: "person_name_readings",
    strict: true,
  });
  return async (names) => {
    const raw: unknown = await structured.invoke(
      [new SystemMessage(SYSTEM), new HumanMessage(JSON.stringify({ names }))],
      { signal },
    );
    return ReadingBatchSchema.parse(raw).readings;
  };
}
