import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.SKIP_ENV_VALIDATION = "1";
vi.stubEnv("SKIP_ENV_VALIDATION", "1");

const { translateMock, extractMock } = vi.hoisted(() => ({
  translateMock: vi.fn(),
  extractMock: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {},
}));

vi.mock("@/server/auth", () => ({
  getServerAuthSession: vi.fn(async () => null),
}));

vi.mock("@/app/_utils/kg/node-name-translation", () => ({
  completeTranslateProperties: (...args: unknown[]) => translateMock(...args),
}));

vi.mock("@/server/lib/extractors/iterative", () => ({
  IterativeGraphExtractor: class {
    extract = extractMock;
  },
}));

import { runExtractKGFromPlainText } from "./kg-extraction";

const extractedGraph = {
  nodes: [
    {
      id: "n1",
      name: "青木",
      label: "Person",
      properties: { name_ja: "", name_en: "" },
    },
  ],
  relationships: [],
};

describe("runExtractKGFromPlainText skipTranslation", () => {
  beforeEach(() => {
    translateMock.mockReset();
    extractMock.mockReset();
    extractMock.mockResolvedValue(extractedGraph);
    translateMock.mockImplementation(async (graph: { nodes: Array<{ name: string; properties: Record<string, string> }> }) => ({
      ...graph,
      nodes: graph.nodes.map((node) => ({
        ...node,
        properties: { ...node.properties, name_ja: node.name, name_en: "Aoki" },
      })),
    }));
  });

  it("translates when skipTranslation is omitted or false", async () => {
    const omitted = await runExtractKGFromPlainText("青木が来た。");
    const explicit = await runExtractKGFromPlainText("青木が来た。", undefined, {
      utteranceEvidence: true,
      skipTranslation: false,
    });
    expect(translateMock).toHaveBeenCalledTimes(2);
    expect(omitted?.nodes[0]?.properties.name_en).toBe("Aoki");
    expect(explicit?.nodes[0]?.properties.name_en).toBe("Aoki");
  });

  it("does not translate when skipTranslation is true and leaves name_en empty", async () => {
    const graph = await runExtractKGFromPlainText("青木が来た。", undefined, {
      skipTranslation: true,
    });
    expect(translateMock).not.toHaveBeenCalled();
    expect(graph?.nodes[0]?.name).toBe("青木");
    expect(graph?.nodes[0]?.properties.name_ja).toBe("");
    expect(graph?.nodes[0]?.properties.name_en).toBe("");
  });
});
