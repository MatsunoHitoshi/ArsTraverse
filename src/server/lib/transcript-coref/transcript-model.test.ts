import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TRANSCRIPT_COREF_MODEL,
  defaultTranscriptCorefModel,
  defaultTranscriptCorefReasoningEffort,
} from "./transcript-model";

const PREVIOUS_MODEL = process.env.KG_PHASE1_MODEL;
const PREVIOUS_EFFORT = process.env.KG_PHASE1_REASONING_EFFORT;

afterEach(() => {
  restore("KG_PHASE1_MODEL", PREVIOUS_MODEL);
  restore("KG_PHASE1_REASONING_EFFORT", PREVIOUS_EFFORT);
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

function restore(name: "KG_PHASE1_MODEL" | "KG_PHASE1_REASONING_EFFORT", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
