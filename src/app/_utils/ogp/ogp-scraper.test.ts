import { createRequire } from "node:module";
import * as cheerio from "cheerio";
import { parse } from "css-what";
import ogs from "open-graph-scraper";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

function readPackageVersion(name: string): string {
  const pkg = require(`${name}/package.json`) as { version: string };
  return pkg.version;
}

function versionAtLeast(version: string, minimum: string): boolean {
  const left = version.split(".").map((part) => Number(part));
  const right = minimum.split(".").map((part) => Number(part));
  for (let index = 0; index < 3; index += 1) {
    const current = left[index] ?? 0;
    const required = right[index] ?? 0;
    if (current !== required) return current > required;
  }
  return true;
}

const ogHtml = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <title>ページタイトル</title>
    <meta property="og:title" content="OG タイトル" />
    <meta property="og:description" content="OG 説明" />
    <meta property="og:image" content="https://example.com/og.png" />
    <meta property="og:image:alt" content="表紙" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
  </head>
  <body></body>
</html>`;

const fallbackHtml = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <title>フォールバック題名</title>
    <meta name="description" content="フォールバック説明" />
    <link rel="alternate" hreflang="x-default" href="https://example.com/default" />
    <link rel="icon" href="/favicon.ico" />
    <meta itemprop="datePublished" content="2026-01-02" />
  </head>
  <body>
    <h1 class="Post-Title"><a href="/post">本文見出し</a></h1>
  </body>
</html>`;

describe("open-graph-scraper の HTML パース", () => {
  it("css-what は修正版に解決されている", () => {
    expect(versionAtLeast(readPackageVersion("css-what"), "8.1.0")).toBe(true);
  });

  it("OG メタタグからタイトル、説明、画像を取る", async () => {
    const { error, result } = await ogs({ html: ogHtml });

    expect(error).toBe(false);
    expect(result.ogTitle).toBe("OG タイトル");
    expect(result.ogDescription).toBe("OG 説明");
    expect(result.ogImage?.[0]).toMatchObject({
      url: "https://example.com/og.png",
      alt: "表紙",
      width: "1200",
      height: "630",
    });
  });

  it("OG タグが無い HTML では cheerio のセレクタでフォールバックする", async () => {
    const { error, result } = await ogs({ html: fallbackHtml });

    expect(error).toBe(false);
    expect(result.ogTitle).toBe("フォールバック題名");
    expect(result.ogDescription).toBe("フォールバック説明");
    expect(result.ogUrl).toBe("https://example.com/default");
    expect(result.favicon).toBe("/favicon.ico");
    expect(result.ogDate).toBe("2026-01-02");
  });

  it("属性・子・否定セレクタを css-what 経由で評価する", () => {
    const $ = cheerio.load(
      `<div class="scope"><span class="keep">残す</span><span class="skip">捨てる</span></div>`,
    );

    expect($("div.scope > span.keep:not(.skip)").text()).toBe("残す");
    expect(
      cheerio.load(fallbackHtml)('h1[class*="title" i] a').text(),
    ).toBe("本文見出し");
  });

  it("深くネストしたセレクタでも css-what の parse は例外を出さない", () => {
    const depth = 4000;
    const selector = `${":is(".repeat(depth)}a${")".repeat(depth)}`;

    expect(parse(selector)).toHaveLength(1);
  });
});
