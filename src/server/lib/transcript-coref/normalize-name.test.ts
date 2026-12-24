import { describe, expect, it } from "vitest";
import { compileAffixConfig, DEFAULT_AFFIX_CONFIG } from "./affix-config";
import { collapseLongVowels, normalizeName, toReadingKey } from "./normalize-name";

const compiled = compileAffixConfig(DEFAULT_AFFIX_CONFIG);

describe("normalizeName", () => {
  it("strips configured Japanese honorifics and prefixes", () => {
    for (const suffix of ["さん", "さま", "様", "先生", "氏", "くん", "ちゃん", "殿", "君"]) {
      expect(normalizeName(`山田${suffix}`, compiled).key).toBe("山田");
    }
    expect(normalizeName("株式会社山田", compiled).key).toBe("山田");
    expect(normalizeName("山田さん様", compiled).key).toBe("山田");
  });

  it("keeps a bare honorific token instead of deleting it", () => {
    expect(normalizeName("君", compiled).display).toBe("君");
    expect(normalizeName("さん", compiled).key).toBe("さん");
  });

  it("strips English titles on a boundary and keeps lookalikes", () => {
    expect(normalizeName("Dr. Smith", compiled)).toMatchObject({
      display: "Smith",
      key: "smith",
      affixStripped: true,
    });
    expect(normalizeName("Mr Smith", compiled).key).toBe("smith");
    expect(normalizeName("Drake", compiled).key).toBe("drake");
  });

  it("folds NFKC, case, spaces, and middle dots into one key", () => {
    expect(normalizeName("山田　太郎", compiled).key).toBe("山田太郎");
    expect(normalizeName("山田 太郎", compiled).key).toBe(
      normalizeName("山田太郎", compiled).key,
    );
    expect(normalizeName("ジャン・ポール", compiled).key).toBe("じゃんぽる");
    expect(normalizeName("サトウ", compiled).key).toBe(normalizeName("さとう", compiled).key);
    expect(toReadingKey("おおさか", compiled)).toBe(toReadingKey("おさか", compiled));
    expect(toReadingKey("オーサカ", compiled)).toBe(toReadingKey("おさか", compiled));
    expect(collapseLongVowels("えい")).toBe("え");
    expect(toReadingKey("山田", compiled)).toBe("山田");
    expect(normalizeName("「山田」", compiled).display).toBe("山田");
    expect(normalizeName("ＹＡＭＡＤＡ", compiled).key).toBe("yamada");
  });

  it("does not strip honorifics when the config list is empty", () => {
    const empty = compileAffixConfig([
      {
        language: "ja",
        prefixes: [],
        suffixes: [],
        firstPerson: [],
        secondPerson: [],
      },
    ]);
    expect(normalizeName("山田さん", empty).key).toBe("山田さん");
  });

  it("can skip affix stripping while still normalizing", () => {
    expect(normalizeName("山田さん", compiled, { stripAffixes: false }).key).toBe("山田さん");
  });
});
