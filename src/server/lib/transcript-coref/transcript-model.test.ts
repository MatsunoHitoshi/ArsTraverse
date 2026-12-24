import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_READING_MODEL,
  DEFAULT_READING_REASONING_EFFORT,
  DEFAULT_TRANSCRIPT_COREF_MODEL,
  defaultReadingModel,
  defaultReadingReasoningEffort,
  defaultTranscriptCorefModel,
  defaultTranscriptCorefReasoningEffort,
} from "./transcript-model";

const PREVIOUS_MODEL = process.env.KG_PHASE1_MODEL;
const PREVIOUS_EFFORT = process.env.KG_PHASE1_REASONING_EFFORT;
const PREVIOUS_READING_MODEL = process.env.KG_READING_MODEL;
const PREVIOUS_READING_EFFORT = process.env.KG_READING_REASONING_EFFORT;

afterEach(() => {
  restore("KG_PHASE1_MODEL", PREVIOUS_MODEL);
  restore("KG_PHASE1_REASONING_EFFORT", PREVIOUS_EFFORT);
  restore("KG_READING_MODEL", PREVIOUS_READING_MODEL);
  restore("KG_READING_REASONING_EFFORT", PREVIOUS_READING_EFFORT);
});

describe("defaultTranscriptCorefModel", () => {
  it("uses the phase1 mini model unless KG_PHASE1_MODEL is set", () => {
    delete process.env.KG_PHASE1_MODEL;
    expect(defaultTranscriptCorefModel()).toBe(DEFAULT_TRANSCRIPT_COREF_MODEL);
    expect(DEFAULT_TRANSCRIPT_COREF_MODEL).toBe("gpt-5.4-mini");
    process.env.KG_PHASE1_MODEL = "  custom-model  ";
    expect(defaultTranscriptCorefModel()).toBe("custom-model");
  });

  it("uses the phase1 reasoning effort, including an empty override", () => {
    delete process.env.KG_PHASE1_REASONING_EFFORT;
    expect(defaultTranscriptCorefReasoningEffort()).toBe("low");
    process.env.KG_PHASE1_REASONING_EFFORT = "";
    expect(defaultTranscriptCorefReasoningEffort()).toBe("");
  });
});

describe("defaultReadingModel", () => {
  it("stays on gpt-5.4-nano when the phase1 model changes", () => {
    delete process.env.KG_READING_MODEL;
    delete process.env.KG_READING_REASONING_EFFORT;
    process.env.KG_PHASE1_MODEL = "phase1-custom";
    process.env.KG_PHASE1_REASONING_EFFORT = "high";
    expect(defaultReadingModel()).toBe(DEFAULT_READING_MODEL);
    expect(DEFAULT_READING_MODEL).toBe("gpt-5.4-nano");
    expect(defaultReadingReasoningEffort()).toBe(DEFAULT_READING_REASONING_EFFORT);
    expect(DEFAULT_READING_REASONING_EFFORT).toBe("none");
    expect(defaultTranscriptCorefModel()).toBe("phase1-custom");
    expect(defaultTranscriptCorefReasoningEffort()).toBe("high");
  });

  it("reads KG_READING_MODEL without changing the phase1 model", () => {
    process.env.KG_PHASE1_MODEL = "phase1-custom";
    process.env.KG_READING_MODEL = "  reading-custom  ";
    process.env.KG_READING_REASONING_EFFORT = "";
    expect(defaultReadingModel()).toBe("reading-custom");
    expect(defaultReadingReasoningEffort()).toBe("");
    expect(defaultTranscriptCorefModel()).toBe("phase1-custom");
  });
});

function restore(
  name: "KG_PHASE1_MODEL" | "KG_PHASE1_REASONING_EFFORT" | "KG_READING_MODEL" | "KG_READING_REASONING_EFFORT",
  value: string | undefined,
): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
