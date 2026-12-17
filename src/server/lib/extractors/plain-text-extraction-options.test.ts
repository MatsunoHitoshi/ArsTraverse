import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Document } from "@langchain/core/documents";
import { buildSystemPrompt } from "./base";

const transformerCalls: Array<{ relationshipProperties?: string[] }> = [];
let convertCalls = 0;

vi.mock("@langchain/community/experimental/graph_transformers/llm", () => ({
  LLMGraphTransformer: class {
    constructor(args: { relationshipProperties?: string[] }) {
      transformerCalls.push({ relationshipProperties: args.relationshipProperties });
    }
    async convertToGraphDocuments() {
      convertCalls += 1;
      return [{ nodes: [], relationships: [] }];
    }
  },
}));

const PREVIOUS_PLAIN_TEXT_SYSTEM_PROMPT = `# Knowledge Graph Extraction Instructions
## 1. Overview
You are a top-tier algorithm for extracting a knowledge graph from text.
Capture as much information as possible WITHOUT sacrificing accuracy. Do not add information that is not explicitly stated or clearly implied by the text.
- **Nodes** represent entities and concepts. Aim for a coherent and densely connected graph.

## 2. Labeling Nodes
- Use basic, general labels (e.g., Person, Organization, Place, Event, Concept, Publication). Avoid overly specific labels such as 'Mathematician' or 'Scientist'.
- **Node IDs**: Node IDs must be the human-readable name found in the text. For Japanese source text, use the original Japanese surface form as the node ID. Never use integers as node IDs.

## 3. Relationships (IMPORTANT)
- Be EXHAUSTIVE: extract ALL meaningful relationships that are stated or clearly implied between entities. Do NOT leave entities isolated when the text connects them.
- If two entities appear together in an interaction, affiliation, location, participation, founding, influence, authorship, or similar, create a relationship between them.
- Use general and timeless relationship types in UPPER_SNAKE_CASE English (e.g., LOCATED_IN, FOUNDED, PARTICIPATED_IN, COLLABORATES_WITH). Avoid specific and momentary types such as 'BECAME_PROFESSOR'.

## 4. Coreference Resolution
- **Maintain Entity Consistency**: If an entity is mentioned multiple times but referred to by different names or pronouns (e.g., "Joe", "he"), always use its most complete identifier as the node ID throughout the graph (e.g., "John Doe").`;

describe("plain text extraction without utterance evidence", () => {
  beforeEach(() => {
    transformerCalls.length = 0;
    convertCalls = 0;
  });

  it("keeps the pre-change prompt and omits relationship properties", async () => {
    const { resolveExtractorPrompt, resolveTransformerFields } = await import("./iterative-core");
    expect(resolveExtractorPrompt({})).toBe(PREVIOUS_PLAIN_TEXT_SYSTEM_PROMPT);
    expect(resolveExtractorPrompt({})).toBe(buildSystemPrompt({}));
    expect(resolveTransformerFields(undefined)).toEqual({});
    expect(resolveTransformerFields(false)).toEqual({});
    expect(resolveExtractorPrompt({ utteranceEvidence: true })).not.toBe(PREVIOUS_PLAIN_TEXT_SYSTEM_PROMPT);
    expect(resolveExtractorPrompt({ utteranceEvidence: true }).startsWith(PREVIOUS_PLAIN_TEXT_SYSTEM_PROMPT)).toBe(
      true,
    );
    const withEvidence = resolveExtractorPrompt({ utteranceEvidence: true });
    expect(withEvidence).toContain("segmentId and quote must both come from the same segment");
    expect(withEvidence).toContain("Never include a [seg:<id>] marker in quote");
    expect(resolveTransformerFields(true)).toEqual({
      relationshipProperties: ["segmentId", "quote"],
    });
  });

  it("uses the same number of model calls with or without the option", async () => {
    const { IterativeGraphExtractorCore } = await import("./iterative-core");
    const documents = [
      { pageContent: "山田は研究室にいます", metadata: {} },
      { pageContent: "田中は外にいます", metadata: {} },
    ] as Document[];
    const extractor = new IterativeGraphExtractorCore();
    const base = {
      localFilePath: "",
      isPlaneTextMode: true,
      schema: { allowedNodes: [], allowedRelationships: [] },
    };
    await extractor.extractPhase1(documents, base);
    await extractor.extractPhase2(documents, [], base);
    const without = convertCalls;
    const withoutSchema = transformerCalls.map((call) => call.relationshipProperties);
    convertCalls = 0;
    transformerCalls.length = 0;
    await extractor.extractPhase1(documents, { ...base, utteranceEvidence: true });
    await extractor.extractPhase2(documents, [], { ...base, utteranceEvidence: true });
    expect(convertCalls).toBe(without);
    expect(without).toBe(4);
    expect(withoutSchema.every((properties) => properties === undefined)).toBe(true);
    expect(transformerCalls.every((call) => call.relationshipProperties?.join() === "segmentId,quote")).toBe(
      true,
    );
  });
});
