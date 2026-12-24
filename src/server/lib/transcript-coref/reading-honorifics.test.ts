import { describe, expect, it } from "vitest";
import { stripReadingHonorific } from "./reading-honorifics";

describe("stripReadingHonorific", () => {
  it("drops a trailing Japanese honorific and keeps the stem", () => {
    for (const suffix of ["さん", "さま", "様", "先生", "氏", "くん", "ちゃん", "殿", "君"]) {
      expect(stripReadingHonorific(`山田${suffix}`)).toBe("山田");
    }
    expect(stripReadingHonorific("山田さん様")).toBe("山田");
    expect(stripReadingHonorific("山田 さん")).toBe("山田");
  });

  it("keeps the original when stripping would leave nothing", () => {
    for (const token of ["さん", "さま", "様", "先生", "氏", "くん", "ちゃん", "殿", "君"]) {
      expect(stripReadingHonorific(token)).toBe(token);
    }
    expect(stripReadingHonorific("さんさん")).toBe("さん");
  });

  it("does not cut a word that merely contains those characters", () => {
    expect(stripReadingHonorific("計算")).toBe("計算");
    expect(stripReadingHonorific("遺産")).toBe("遺産");
    expect(stripReadingHonorific("学生")).toBe("学生");
    expect(stripReadingHonorific("株式会社山田")).toBe("株式会社山田");
    expect(stripReadingHonorific("山さん田")).toBe("山さん田");
  });

  it("drops an English title on a boundary and keeps lookalikes", () => {
    expect(stripReadingHonorific("Dr. Smith")).toBe("Smith");
    expect(stripReadingHonorific("Dr.Smith")).toBe("Smith");
    expect(stripReadingHonorific("Mr Smith")).toBe("Smith");
    expect(stripReadingHonorific("Ms. Yamada")).toBe("Yamada");
    expect(stripReadingHonorific("Mrs. Yamada")).toBe("Yamada");
    expect(stripReadingHonorific("Prof. Yamada")).toBe("Yamada");
    expect(stripReadingHonorific("Drake")).toBe("Drake");
    expect(stripReadingHonorific("Professor")).toBe("Professor");
    expect(stripReadingHonorific("Dr.")).toBe("Dr.");
    expect(stripReadingHonorific("Mr")).toBe("Mr");
  });
});
