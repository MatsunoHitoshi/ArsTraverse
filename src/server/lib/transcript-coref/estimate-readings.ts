import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import {
  resolveDictionaryReadings,
  type DictionaryReadingDecision,
  type DictionaryReadingOptions,
} from "./dictionary-reading";
import { MAX_WINDOW_CONCURRENCY } from "./extract-mentions";
import { stripReadingHonorific } from "./reading-honorifics";
import { sanitizeReading } from "./sanitize-mention";
import { defaultReadingModel, defaultReadingReasoningEffort } from "./transcript-model";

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

export type ReadingTokenUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export type ReadingBatchCaller = (
  names: readonly string[],
) => Promise<readonly { name: string; reading: string | null }[]>;

export type EstimatePersonNameReadingsOptions = {
  model?: string;
  signal?: AbortSignal;
  callModel?: ReadingBatchCaller;
  batchSize?: number;
  concurrency?: number;
  /** 既定 false。姓トークンを辞書確定に含める。 */
  acceptPersonSurname?: boolean;
  /** 既定 false。人名トークンも辞書確定に含める。検証用。 */
  acceptPersonName?: boolean;
  /** 辞書段の判定。LLM に進む前に一度だけ呼ばれる。 */
  onDictionary?: (decisions: readonly DictionaryReadingDecision[]) => void;
  /** 既定の LLM 呼び出しが返したトークン数。注入した callModel では呼ばない。 */
  onUsage?: (usage: ReadingTokenUsage) => void;
  /** 名前ごとのラベル。固有名詞系の複合語だけを LLM に回す判定に使う。 */
  labels?: DictionaryReadingOptions["labels"];
  /** テスト用。渡したときは kuromojin をロードしない。 */
  tokenize?: DictionaryReadingOptions["tokenize"];
};

function isReasoningModel(model: string): boolean {
  return /^(gpt-5|o\d)/i.test(model);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function usageFromRaw(raw: unknown): ReadingTokenUsage | null {
  if (!isRecord(raw)) return null;
  if (isRecord(raw.usage_metadata)) {
    const promptTokens = finiteNumber(raw.usage_metadata.input_tokens);
    const completionTokens = finiteNumber(raw.usage_metadata.output_tokens);
    if (promptTokens !== null || completionTokens !== null) {
      const prompt = promptTokens ?? 0;
      const completion = completionTokens ?? 0;
      return {
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: finiteNumber(raw.usage_metadata.total_tokens) ?? prompt + completion,
      };
    }
  }
  if (!isRecord(raw.response_metadata) || !isRecord(raw.response_metadata.tokenUsage)) return null;
  const tokenUsage = raw.response_metadata.tokenUsage;
  const promptTokens = finiteNumber(tokenUsage.promptTokens);
  const completionTokens = finiteNumber(tokenUsage.completionTokens);
  if (promptTokens === null && completionTokens === null) return null;
  const prompt = promptTokens ?? 0;
  const completion = completionTokens ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: finiteNumber(tokenUsage.totalTokens) ?? prompt + completion,
  };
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

function unresolvedDecision(name: string): DictionaryReadingDecision {
  return { name, status: "unresolved", reading: null, reason: "unknown" };
}

function readingStem(name: string): string {
  const stem = stripReadingHonorific(name);
  return stem.length > 0 ? stem : name;
}

/**
 * 人物名の読みを、辞書段のあと名前 40 件ずつの構造化出力で推定する。
 * 辞書で全部決まったときは LLM を呼ばない。並列数は窓抽出と同じ 4。
 * 成功したバッチは失敗があっても残す。再計算では呼ばない。
 * 結果は sourceGraph の properties.reading に残す。
 */
export async function estimatePersonNameReadings(
  names: readonly string[],
  options?: EstimatePersonNameReadingsOptions,
): Promise<ReadingEstimationResult> {
  const unique = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))];
  if (unique.length === 0) return { readings: {}, failedNames: [] };
  if (options?.signal?.aborted) throw abortError();
  const started = Date.now();
  let decisions: DictionaryReadingDecision[];
  try {
    decisions = await resolveDictionaryReadings(unique, {
      acceptPersonSurname: options?.acceptPersonSurname,
      acceptPersonName: options?.acceptPersonName,
      labels: options?.labels,
      tokenize: options?.tokenize,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (options?.signal?.aborted) throw abortError();
    const message = error instanceof Error ? error.message : String(error);
    console.log(
      `[transcript-coref] dictionary reading failed; sending all names to the model: ${message}`,
    );
    decisions = unique.map((name) => unresolvedDecision(name));
  }
  options?.onDictionary?.(decisions);
  if (options?.signal?.aborted) throw abortError();

  const readings: Record<string, string | null> = {};
  const dictionaryCandidate = new Map<string, string>();
  const pending: string[] = [];
  for (const decision of decisions) {
    if (decision.status === "resolved" && decision.reading) {
      readings[decision.name] = decision.reading;
      continue;
    }
    if (decision.reading) dictionaryCandidate.set(decision.name, decision.reading);
    pending.push(decision.name);
  }
  const originalsByStem = new Map<string, string[]>();
  const stems: string[] = [];
  for (const name of pending) {
    const stem = readingStem(name);
    const originals = originalsByStem.get(stem);
    if (originals) {
      originals.push(name);
      continue;
    }
    originalsByStem.set(stem, [name]);
    stems.push(stem);
  }
  const failedNames: string[] = [];
  const batchSize = options?.batchSize ?? READING_BATCH_SIZE;
  const groups = stems.length > 0 ? batchesOf(stems, Math.max(1, batchSize)) : [];
  if (groups.length > 0) {
    const concurrency = Math.min(
      options?.concurrency ?? MAX_WINDOW_CONCURRENCY,
      MAX_WINDOW_CONCURRENCY,
    );
    const callModel =
      options?.callModel ??
      defaultCaller(options?.model ?? defaultReadingModel(), options?.signal, options?.onUsage);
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
        for (const stem of batch.group) {
          for (const name of originalsByStem.get(stem) ?? [stem]) {
            const candidate = dictionaryCandidate.get(name);
            if (candidate) {
              readings[name] = candidate;
              continue;
            }
            failedNames.push(name);
          }
        }
        continue;
      }
      const accepted = new Set(batch.group);
      for (const stem of batch.group) {
        for (const name of originalsByStem.get(stem) ?? [stem]) {
          readings[name] = dictionaryCandidate.get(name) ?? null;
        }
      }
      for (const item of batch.parsed) {
        if (!accepted.has(item.name)) continue;
        const reading = sanitizeReading(item.reading);
        if (!reading) continue;
        for (const name of originalsByStem.get(item.name) ?? []) readings[name] = reading;
      }
    }
  }
  console.log(
    `[transcript-coref] reading estimation: names=${unique.length} stage1=${unique.length - pending.length} llmNames=${stems.length} batches=${groups.length} elapsedMs=${Date.now() - started} failed=${failedNames.length}`,
  );
  return { readings, failedNames };
}

function defaultCaller(
  model: string,
  signal: AbortSignal | undefined,
  onUsage: ((usage: ReadingTokenUsage) => void) | undefined,
): ReadingBatchCaller {
  const effort = defaultReadingReasoningEffort().trim();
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
    includeRaw: true,
  });
  return async (names) => {
    const result: unknown = await structured.invoke(
      [new SystemMessage(SYSTEM), new HumanMessage(JSON.stringify({ names }))],
      { signal },
    );
    if (!isRecord(result) || !("parsed" in result)) {
      throw new Error("Reading model returned an unexpected payload");
    }
    const usage = usageFromRaw(result.raw);
    if (usage && onUsage) onUsage(usage);
    return ReadingBatchSchema.parse(result.parsed).readings;
  };
}
