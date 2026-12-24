import { describe, expect, it } from "vitest";
import { resolveDictionaryReadings, type DictionarySurfaceToken } from "./dictionary-reading";

function token(overrides: Partial<DictionarySurfaceToken> & Pick<DictionarySurfaceToken, "surface_form">): DictionarySurfaceToken {
  return {
    word_type: "KNOWN",
    pos_detail_1: "一般",
    pos_detail_2: "*",
    pos_detail_3: "*",
    reading: "テスト",
    ...overrides,
  };
}

describe("resolveDictionaryReadings", () => {
  it("resolves kana-only names without the dictionary", async () => {
    const decisions = await resolveDictionaryReadings(["やまだ", "ヤマダ", "タロー", "ア・イ", "ﾔﾏﾀﾞ", "・", "  "], {
      tokenize: () => {
        throw new Error("tokenizer should not run");
      },
    });
    expect(decisions).toEqual([
      { name: "やまだ", status: "resolved", reading: "やまだ", reason: "kana_only" },
      { name: "ヤマダ", status: "resolved", reading: "やまだ", reason: "kana_only" },
      { name: "タロー", status: "resolved", reading: "たろ", reason: "kana_only" },
      { name: "ア・イ", status: "resolved", reading: "あい", reason: "kana_only" },
      { name: "ﾔﾏﾀﾞ", status: "resolved", reading: "やまだ", reason: "kana_only" },
      { name: "・", status: "unresolved", reading: null, reason: "kana_invalid" },
      { name: "", status: "unresolved", reading: null, reason: "empty" },
    ]);
  });

  it("accepts a general kanji word and rejects person names, unknown words, and mixed latin", async () => {
    const decisions = await resolveDictionaryReadings(["大学", "東京", "寿司", "山田", "太郎", "山田太郎", "山A", "𩸽"]);
    expect(decisions).toEqual([
      { name: "大学", status: "resolved", reading: "だいがく", reason: "dictionary" },
      { name: "東京", status: "resolved", reading: "とうきょう", reason: "dictionary" },
      { name: "寿司", status: "resolved", reading: "すし", reason: "dictionary" },
      { name: "山田", status: "unresolved", reading: null, reason: "person_name" },
      { name: "太郎", status: "unresolved", reading: null, reason: "person_name" },
      { name: "山田太郎", status: "unresolved", reading: null, reason: "person_name" },
      { name: "山A", status: "unresolved", reading: null, reason: "unknown" },
      { name: "𩸽", status: "unresolved", reading: null, reason: "unknown" },
    ]);
  });

  it("can accept surname tokens without accepting given names", async () => {
    const surnameOnly = await resolveDictionaryReadings(["山田", "太郎", "山田太郎"], {
      acceptPersonSurname: true,
    });
    expect(surnameOnly.map((decision) => [decision.name, decision.status, decision.reading, decision.reason])).toEqual([
      ["山田", "resolved", "やまだ", "dictionary"],
      ["太郎", "unresolved", null, "person_name"],
      ["山田太郎", "unresolved", null, "person_name"],
    ]);

    const allNames = await resolveDictionaryReadings(["山田太郎"], { acceptPersonName: true });
    expect(allNames).toEqual([
      { name: "山田太郎", status: "unresolved", reading: "やまだたろう", reason: "kanji_compound" },
    ]);
  });

  it("keeps a one-token compound reading and defers a split kanji compound", async () => {
    const decisions = await resolveDictionaryReadings(["大人", "手紙", "一人", "大学さん"]);
    expect(decisions).toEqual([
      { name: "大人", status: "resolved", reading: "おとな", reason: "dictionary" },
      { name: "手紙", status: "resolved", reading: "てがみ", reason: "dictionary" },
      { name: "一人", status: "resolved", reading: "いちにん", reason: "dictionary" },
      { name: "大学さん", status: "resolved", reading: "だいがく", reason: "dictionary" },
    ]);
  });

  it("sends only proper-noun compounds with a rendaku boundary to the model", async () => {
    const parts = () => [
      token({ surface_form: "花", reading: "ハナ" }),
      token({ surface_form: "火", reading: "ヒ" }),
    ];
    const common = await resolveDictionaryReadings(["花火"], {
      labels: { 花火: "Concept" },
      tokenize: parts,
    });
    expect(common).toEqual([
      { name: "花火", status: "resolved", reading: "はなひ", reason: "dictionary" },
    ]);

    const unlabeledCommon = await resolveDictionaryReadings(["花火"], { tokenize: parts });
    expect(unlabeledCommon[0]).toMatchObject({ status: "resolved", reason: "dictionary", reading: "はなひ" });

    const proper = await resolveDictionaryReadings(["花火"], {
      labels: { 花火: "Organization" },
      tokenize: parts,
    });
    expect(proper).toEqual([
      { name: "花火", status: "unresolved", reading: "はなひ", reason: "kanji_compound" },
    ]);

    const noRendaku = await resolveDictionaryReadings(["花見"], {
      labels: { 花見: "Place" },
      tokenize: () => [
        token({ surface_form: "花", reading: "ハナ" }),
        token({ surface_form: "見", reading: "ミ" }),
      ],
    });
    expect(noRendaku).toEqual([
      { name: "花見", status: "resolved", reading: "はなみ", reason: "dictionary" },
    ]);

    const unlabeledProper = await resolveDictionaryReadings(["花火"], {
      tokenize: () => [
        token({ surface_form: "花", pos_detail_1: "固有名詞", pos_detail_2: "地域", reading: "ハナ" }),
        token({ surface_form: "火", reading: "カ" }),
      ],
    });
    expect(unlabeledProper[0]).toMatchObject({ status: "unresolved", reason: "kanji_compound", reading: "はなか" });

    const whole = await resolveDictionaryReadings(["花火"], {
      labels: { 花火: "Person" },
      tokenize: () => [token({ surface_form: "花火", reading: "ハナビ" })],
    });
    expect(whole).toEqual([
      { name: "花火", status: "resolved", reading: "はなび", reason: "dictionary" },
    ]);
  });

  it("rejects a surface that does not cover the name, a missing reading, and an unknown token", async () => {
    const surface = await resolveDictionaryReadings(["大学"], {
      tokenize: () => [token({ surface_form: "学", reading: "ガク" })],
    });
    expect(surface[0]?.reason).toBe("surface_mismatch");

    const missing = await resolveDictionaryReadings(["大学"], {
      tokenize: () => [token({ surface_form: "大学", reading: "*" })],
    });
    expect(missing[0]?.reason).toBe("reading_missing");

    const unknown = await resolveDictionaryReadings(["大学"], {
      tokenize: () => [token({ surface_form: "大学", word_type: "UNKNOWN", reading: "" })],
    });
    expect(unknown[0]?.reason).toBe("unknown");
  });
});
