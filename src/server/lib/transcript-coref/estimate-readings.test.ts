import { afterEach, describe, expect, it, vi } from "vitest";
import { estimatePersonNameReadings } from "./estimate-readings";

const { constructed, namesFromMessages } = vi.hoisted(() => {
  function namesFromMessages(messages: unknown): string[] {
    if (!Array.isArray(messages)) return [];
    const human = messages[1];
    if (typeof human !== "object" || human === null || !("content" in human)) return [];
    const content = human.content;
    if (typeof content !== "string") return [];
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null || !("names" in parsed)) return [];
    const names = parsed.names;
    if (!Array.isArray(names)) return [];
    return names.filter((name): name is string => typeof name === "string");
  }
  return {
    constructed: [] as Array<Record<string, unknown>>,
    namesFromMessages,
  };
});

vi.mock("@langchain/openai", () => ({
  ChatOpenAI: class {
    constructor(config: Record<string, unknown>) {
      constructed.push(config);
    }

    withStructuredOutput() {
      return {
        invoke: async (messages: unknown) => ({
          parsed: {
            readings: namesFromMessages(messages).map((name) => ({ name, reading: "てすと" })),
          },
          raw: { usage_metadata: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } },
        }),
      };
    }
  },
}));

const PREVIOUS_PHASE1_MODEL = process.env.KG_PHASE1_MODEL;
const PREVIOUS_PHASE1_EFFORT = process.env.KG_PHASE1_REASONING_EFFORT;
const PREVIOUS_READING_MODEL = process.env.KG_READING_MODEL;
const PREVIOUS_READING_EFFORT = process.env.KG_READING_REASONING_EFFORT;

afterEach(() => {
  constructed.length = 0;
  restore("KG_PHASE1_MODEL", PREVIOUS_PHASE1_MODEL);
  restore("KG_PHASE1_REASONING_EFFORT", PREVIOUS_PHASE1_EFFORT);
  restore("KG_READING_MODEL", PREVIOUS_READING_MODEL);
  restore("KG_READING_REASONING_EFFORT", PREVIOUS_READING_EFFORT);
});

describe("estimatePersonNameReadings", () => {
  it("keeps readings from successful batches when another batch fails", async () => {
    const calls: string[][] = [];
    const result = await estimatePersonNameReadings(["青木", "山田", "佐藤"], {
      batchSize: 1,
      concurrency: 4,
      callModel: async (names) => {
        calls.push([...names]);
        const name = names[0] ?? "";
        if (name === "山田") throw new Error("length limit was reached");
        return [{ name, reading: name === "青木" ? "あおき" : "さとう" }];
      },
    });
    expect(calls.map((batch) => batch.length)).toEqual([1, 1, 1]);
    expect(result.readings).toEqual({ 青木: "あおき", 佐藤: "さとう" });
    expect(result.failedNames).toEqual(["山田"]);
  });

  it("returns nothing for an empty list and does not call the model", async () => {
    let calls = 0;
    const result = await estimatePersonNameReadings(["  ", ""], {
      callModel: async () => {
        calls += 1;
        return [];
      },
    });
    expect(calls).toBe(0);
    expect(result).toEqual({ readings: {}, failedNames: [] });
    expect(constructed).toEqual([]);
  });

  it("does not call the model when stage 1 resolves every name", async () => {
    let calls = 0;
    const result = await estimatePersonNameReadings(["やまだ", "大学", "東京"], {
      callModel: async () => {
        calls += 1;
        return [];
      },
    });
    expect(calls).toBe(0);
    expect(constructed).toEqual([]);
    expect(result).toEqual({
      readings: { やまだ: "やまだ", 大学: "だいがく", 東京: "とうきょう" },
      failedNames: [],
    });
  });

  it("sends only unresolved names to the model", async () => {
    const seen: string[][] = [];
    const result = await estimatePersonNameReadings(["やまだ", "大学", "山田", "山A"], {
      callModel: async (names) => {
        seen.push([...names]);
        return names.map((name) => ({ name, reading: name === "山田" ? "やまだ" : null }));
      },
    });
    expect(seen).toEqual([["山田", "山A"]]);
    expect(constructed).toEqual([]);
    expect(result).toEqual({
      readings: { やまだ: "やまだ", 大学: "だいがく", 山田: "やまだ", 山A: null },
      failedNames: [],
    });
  });

  it("strips honorifics before estimation and sends the stem once", async () => {
    const seen: string[][] = [];
    const result = await estimatePersonNameReadings(["大学さん", "やまだくん", "山田さん", "山田", "さん"], {
      callModel: async (names) => {
        seen.push([...names]);
        return names.map((name) => ({ name, reading: "やまだ" }));
      },
    });
    expect(seen).toEqual([["山田"]]);
    expect(result.failedNames).toEqual([]);
    expect(result.readings).toEqual({
      大学さん: "だいがく",
      やまだくん: "やまだ",
      山田さん: "やまだ",
      山田: "やまだ",
      さん: "さん",
    });
  });

  it("keeps a dictionary candidate when the model returns an empty reading", async () => {
    const tokenize = () => [
      {
        word_type: "KNOWN",
        surface_form: "花",
        pos_detail_1: "一般",
        pos_detail_2: "*",
        pos_detail_3: "*",
        reading: "ハナ",
      },
      {
        word_type: "KNOWN",
        surface_form: "火",
        pos_detail_1: "一般",
        pos_detail_2: "*",
        pos_detail_3: "*",
        reading: "ヒ",
      },
    ];
    const empty = await estimatePersonNameReadings(["花火"], {
      labels: { 花火: "Place" },
      tokenize,
      callModel: async (names) => names.map((name) => ({ name, reading: "" })),
    });
    expect(empty.readings).toEqual({ 花火: "はなひ" });
    expect(empty.failedNames).toEqual([]);

    const invalid = await estimatePersonNameReadings(["花火"], {
      labels: { 花火: "Person" },
      tokenize,
      callModel: async (names) => names.map((name) => ({ name, reading: "???" })),
    });
    expect(invalid.readings).toEqual({ 花火: "はなひ" });

    const chosen = await estimatePersonNameReadings(["花火"], {
      labels: { 花火: "Organization" },
      tokenize,
      callModel: async (names) => names.map((name) => ({ name, reading: "はなび" })),
    });
    expect(chosen.readings).toEqual({ 花火: "はなび" });

    let calls = 0;
    const concept = await estimatePersonNameReadings(["花火"], {
      labels: { 花火: "Concept" },
      tokenize,
      callModel: async () => {
        calls += 1;
        return [];
      },
    });
    expect(calls).toBe(0);
    expect(concept.readings).toEqual({ 花火: "はなひ" });
  });

  it("keeps stage 1 readings when the model batch fails", async () => {
    const result = await estimatePersonNameReadings(["大学", "山田"], {
      batchSize: 1,
      callModel: async () => {
        throw new Error("length limit was reached");
      },
    });
    expect(result.readings).toEqual({ 大学: "だいがく" });
    expect(result.failedNames).toEqual(["山田"]);
  });

  it("uses gpt-5.4-nano and reasoning none unless the reading env vars are set", async () => {
    process.env.KG_PHASE1_MODEL = "gpt-5.4-mini";
    process.env.KG_PHASE1_REASONING_EFFORT = "high";
    delete process.env.KG_READING_MODEL;
    delete process.env.KG_READING_REASONING_EFFORT;
    const usages: Array<{ promptTokens: number; completionTokens: number; totalTokens: number }> = [];
    const result = await estimatePersonNameReadings(["NotAWordXYZ"], {
      onUsage: (usage) => usages.push(usage),
    });
    expect(constructed).toEqual([
      {
        model: "gpt-5.4-nano",
        temperature: 1,
        maxCompletionTokens: 8000,
        modelKwargs: { reasoning_effort: "none" },
      },
    ]);
    expect(usages).toEqual([{ promptTokens: 11, completionTokens: 7, totalTokens: 18 }]);
    expect(result.readings).toEqual({ NotAWordXYZ: "てすと" });
    expect(result.failedNames).toEqual([]);

    constructed.length = 0;
    process.env.KG_READING_MODEL = "gpt-5-reading";
    process.env.KG_READING_REASONING_EFFORT = "low";
    await estimatePersonNameReadings(["NotAWordXYZ"]);
    expect(constructed[0]).toMatchObject({
      model: "gpt-5-reading",
      modelKwargs: { reasoning_effort: "low" },
    });

    constructed.length = 0;
    process.env.KG_READING_REASONING_EFFORT = "";
    await estimatePersonNameReadings(["NotAWordXYZ"]);
    expect(constructed[0]).toMatchObject({ model: "gpt-5-reading" });
    expect(constructed[0]?.modelKwargs).toBeUndefined();
  });
});

function restore(name: "KG_PHASE1_MODEL" | "KG_PHASE1_REASONING_EFFORT" | "KG_READING_MODEL" | "KG_READING_REASONING_EFFORT", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
