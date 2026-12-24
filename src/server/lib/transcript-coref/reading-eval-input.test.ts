import { describe, expect, it } from "vitest";
import { parseReadingEvalInput } from "./reading-eval-input";

describe("parseReadingEvalInput", () => {
  it("reads a top-level array and prefers miniReading over reading", () => {
    expect(
      parseReadingEvalInput([
        { name: "  大学  ", label: "Place", reading: "だいがく" },
        { name: "山田", label: null, miniReading: "やまだ", reading: "やま" },
        { name: "山田", reading: "重複" },
        { name: "   " },
      ]),
    ).toEqual([
      { name: "大学", label: "Place", baselineReading: "だいがく" },
      { name: "山田", label: null, baselineReading: "やまだ" },
    ]);
  });

  it("reads a names object", () => {
    expect(parseReadingEvalInput({ names: [{ name: "寿司", type: "Food", reading: "すし" }] })).toEqual([
      { name: "寿司", label: "Food", baselineReading: "すし" },
    ]);
  });

  it("keeps person-like nodes from a saved source graph, including ones that already have a reading", () => {
    expect(
      parseReadingEvalInput({
        plainTextOverlay: {
          sourceGraph: {
            nodes: [
              { id: "1", name: "青木", label: "Person", properties: { reading: "あおき" } },
              { id: "2", name: "東京", label: "Place", properties: { reading: "とうきょう" } },
              { id: "3", name: "自分" },
              { id: "4", name: "図書館" },
              { id: "5", name: "佐藤", type: "Person" },
            ],
            relationships: [],
          },
        },
      }),
    ).toEqual([
      { name: "青木", label: "Person", baselineReading: "あおき" },
      { name: "図書館", label: null, baselineReading: null },
      { name: "佐藤", label: "Person", baselineReading: null },
    ]);
  });
});
