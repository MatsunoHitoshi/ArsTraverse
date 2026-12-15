import { describe, expect, it } from "vitest";
import { estimatePersonNameReadings } from "./estimate-readings";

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
  });
});
