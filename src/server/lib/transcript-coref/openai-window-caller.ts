import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import {
  LlmWindowExtractionSchema,
  LlmWindowExtractionStrictSchema,
  type TranscriptWindowModelCaller,
} from "./llm-window-schema";
import { defaultTranscriptCorefReasoningEffort } from "./transcript-model";

/** reasoning 系（GPT-5 / o シリーズ）は temperature が 1 固定で、reasoning_effort を受ける。 */
function isReasoningModel(model: string): boolean {
  return /^(gpt-5|o\d)/i.test(model);
}

/**
 * Phase 1（`iterative-core.ts` の createChatModel）と同じ作り方。
 * 文字起こし経路でモデルを構築するのはこの関数だけ。解決の再計算はここを呼ばない。
 */
function createChatModel(model: string, reasoningEffort: string): ChatOpenAI {
  if (isReasoningModel(model)) {
    const effort = reasoningEffort.trim();
    return new ChatOpenAI({
      model,
      temperature: 1,
      maxCompletionTokens: 16000,
      modelKwargs: effort ? { reasoning_effort: effort } : undefined,
    });
  }
  return new ChatOpenAI({
    model,
    temperature: 0.1,
    maxTokens: 16000,
  });
}

export function createOpenAIWindowCaller(model: string): TranscriptWindowModelCaller {
  const chat = createChatModel(model, defaultTranscriptCorefReasoningEffort());
  const structured = chat.withStructuredOutput(LlmWindowExtractionStrictSchema, {
    name: "transcript_window_extraction",
    strict: true,
  });
  return async ({ system, user, signal }) => {
    const raw: unknown = await structured.invoke(
      [new SystemMessage(system), new HumanMessage(user)],
      { signal },
    );
    return LlmWindowExtractionSchema.parse(raw);
  };
}
