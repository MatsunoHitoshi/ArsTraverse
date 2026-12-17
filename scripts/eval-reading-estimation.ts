/**
 * 読み推定の辞書段と LLM 段を、既存の読みと比べる。
 *
 *   npx tsx scripts/eval-reading-estimation.ts <input.json> [--dict-only]
 *     [--accept-person-surname] [--accept-person-name] [--usd-jpy 150]
 *
 * 入力は次のいずれか。
 * - [{ name, label?, reading? }]
 *   reading は比較元の読み。miniReading があるときはそちらを優先する。
 * - { names: [{ name, label?, reading?, miniReading? }] }
 * - plainTextOverlay.sourceGraph、sourceGraph、plainTextGraph を持つオブジェクト。
 *   こちらは本番と同じ人物相当のノードだけを取る。
 *
 * 敬称は推定の前に外す。辞書が 1 トークンで持つ複合語の読みはそのトークンを使う。
 * LLM に回す複合語は、固有名詞系で、連続する漢字形態素の境界が連濁しうるものだけ。
 * 一般名詞句は辞書の読みを使う。LLM が空や不正な読みを返したときは辞書候補に戻す。
 * --dict-only は LLM を呼ばない。それ以外は辞書で決まらなかった名前だけを
 * KG_READING_MODEL（既定 gpt-5.4-nano）へ送る。敬称を外した本体を送る。
 * 費用は gpt-5.4-nano の公開標準料金（入力 0.20 USD、出力 1.25 USD / 100万トークン）で見積もる。
 * 円は --usd-jpy（既定 150）の仮定レートで、為替の取得はしない。
 */
import { readFileSync } from "node:fs";
import {
  resolveDictionaryReadings,
  type DictionaryReadingDecision,
} from "../src/server/lib/transcript-coref/dictionary-reading";
import {
  estimatePersonNameReadings,
  type ReadingTokenUsage,
} from "../src/server/lib/transcript-coref/estimate-readings";
import { parseReadingEvalInput, type ReadingEvalItem } from "../src/server/lib/transcript-coref/reading-eval-input";
import { stripReadingHonorific } from "../src/server/lib/transcript-coref/reading-honorifics";
import { toReadingKey } from "../src/server/lib/transcript-coref/normalize-name";
import { sanitizeReading } from "../src/server/lib/transcript-coref/sanitize-mention";
import {
  defaultReadingModel,
  defaultReadingReasoningEffort,
} from "../src/server/lib/transcript-coref/transcript-model";

const NANO_INPUT_USD_PER_MILLION = 0.2;
const NANO_OUTPUT_USD_PER_MILLION = 1.25;
const DEFAULT_USD_JPY = 150;
const DIFF_LIMIT = 30;

const REASONS = [
  "kana_only",
  "dictionary",
  "empty",
  "kana_invalid",
  "surface_mismatch",
  "unknown",
  "reading_missing",
  "person_name",
  "kanji_compound",
] as const;

type Cli = {
  inputPath: string;
  dictOnly: boolean;
  acceptPersonSurname: boolean;
  acceptPersonName: boolean;
  usdJpy: number;
};

function usage(): string {
  return [
    "usage: npx tsx scripts/eval-reading-estimation.ts <input.json> [options]",
    "  --dict-only                 do not call the LLM",
    "  --accept-person-surname     accept surname tokens in the dictionary stage",
    "  --accept-person-name        accept all person-name tokens in the dictionary stage",
    "  --usd-jpy <rate>            assumed yen per dollar (default 150)",
  ].join("\n");
}

function parseArgs(argv: readonly string[]): Cli {
  let dictOnly = false;
  let acceptPersonSurname = false;
  let acceptPersonName = false;
  let usdJpy = DEFAULT_USD_JPY;
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    } else if (arg === "--dict-only") {
      dictOnly = true;
    } else if (arg === "--accept-person-surname") {
      acceptPersonSurname = true;
    } else if (arg === "--accept-person-name") {
      acceptPersonName = true;
    } else if (arg === "--usd-jpy" || arg.startsWith("--usd-jpy=")) {
      const raw = arg === "--usd-jpy" ? argv[index + 1] : arg.slice("--usd-jpy=".length);
      if (arg === "--usd-jpy") index += 1;
      const rate = Number(raw);
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new Error("--usd-jpy には正の数を指定してください");
      }
      usdJpy = rate;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知のオプションです: ${arg}\n${usage()}`);
    } else {
      positional.push(arg);
    }
  }
  const inputPath = positional[0];
  if (!inputPath || positional.length !== 1) {
    throw new Error(usage());
  }
  return { inputPath, dictOnly, acceptPersonSurname, acceptPersonName, usdJpy };
}

function percent(part: number, total: number): string {
  if (total === 0) return "n/a";
  return `${((part / total) * 100).toFixed(1)}%`;
}

function countByReason(decisions: readonly DictionaryReadingDecision[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const reason of REASONS) counts[reason] = 0;
  for (const decision of decisions) {
    counts[decision.reason] = (counts[decision.reason] ?? 0) + 1;
  }
  return counts;
}

function isPersonLabel(label: string | null): boolean {
  return label?.normalize("NFKC").trim().toLowerCase() === "person";
}

function foldReading(value: string | null): string | null {
  if (!value) return null;
  const key = toReadingKey(value);
  return key.length > 0 ? key : null;
}

function printStage1(decisions: readonly DictionaryReadingDecision[]): void {
  const counts = countByReason(decisions);
  const resolved = decisions.filter((decision) => decision.status === "resolved").length;
  console.log("stage1:");
  console.log(`  resolved: ${resolved}/${decisions.length} (${percent(resolved, decisions.length)})`);
  console.log(`  kana_only: ${counts.kana_only ?? 0}`);
  console.log(`  dictionary: ${counts.dictionary ?? 0}`);
  console.log(`  unresolved: ${decisions.length - resolved}`);
  console.log(`    empty: ${counts.empty ?? 0}`);
  console.log(`    kana_invalid: ${counts.kana_invalid ?? 0}`);
  console.log(`    surface_mismatch: ${counts.surface_mismatch ?? 0}`);
  console.log(`    unknown: ${counts.unknown ?? 0}`);
  console.log(`    reading_missing: ${counts.reading_missing ?? 0}`);
  console.log(`    person_name: ${counts.person_name ?? 0}`);
  console.log(`    kanji_compound: ${counts.kanji_compound ?? 0}`);
}

function printAgreement(
  items: readonly ReadingEvalItem[],
  readings: Readonly<Record<string, string | null>>,
): void {
  const comparable = items.filter((item) => item.baselineReading !== null);
  let exact = 0;
  let folded = 0;
  const person = comparable.filter((item) => isPersonLabel(item.label));
  let personExact = 0;
  let personFold = 0;
  const diffs: { person: boolean; line: string }[] = [];
  for (const item of comparable) {
    const estimated = readings[item.name] ?? null;
    const baseline = item.baselineReading;
    const exactHit = sanitizeReading(estimated) !== null && sanitizeReading(estimated) === sanitizeReading(baseline);
    const foldHit = foldReading(estimated) !== null && foldReading(estimated) === foldReading(baseline);
    if (exactHit) exact += 1;
    if (foldHit) folded += 1;
    if (isPersonLabel(item.label)) {
      if (exactHit) personExact += 1;
      if (foldHit) personFold += 1;
    }
    if (!exactHit) {
      diffs.push({
        person: isPersonLabel(item.label),
        line: `- label=${item.label ?? ""} name=${item.name} baseline=${baseline ?? ""} estimated=${estimated ?? ""} foldBaseline=${foldReading(baseline) ?? ""} foldEstimated=${foldReading(estimated) ?? ""}`,
      });
    }
  }
  diffs.sort((left, right) => Number(right.person) - Number(left.person));
  console.log("agreement:");
  console.log(`  baseline: ${comparable.length}`);
  console.log(`  exact: ${exact}/${comparable.length} (${percent(exact, comparable.length)})`);
  console.log(
    `  foldReading: ${folded}/${comparable.length} (${percent(folded, comparable.length)})`,
  );
  console.log(`  personBaseline: ${person.length}`);
  console.log(`  personExact: ${personExact}/${person.length} (${percent(personExact, person.length)})`);
  console.log(`  personFold: ${personFold}/${person.length} (${percent(personFold, person.length)})`);
  const shown = diffs.slice(0, DIFF_LIMIT);
  console.log(`diffs: ${diffs.length}`);
  for (const diff of shown) console.log(diff.line);
  if (diffs.length > shown.length) console.log(`... ${diffs.length - shown.length} more`);
}

function readingsFromDecisions(
  decisions: readonly DictionaryReadingDecision[],
): Record<string, string | null> {
  const readings: Record<string, string | null> = {};
  for (const decision of decisions) {
    readings[decision.name] = decision.status === "resolved" ? decision.reading : null;
  }
  return readings;
}

function costUsd(usage: ReadingTokenUsage): number {
  return (
    (usage.promptTokens / 1_000_000) * NANO_INPUT_USD_PER_MILLION +
    (usage.completionTokens / 1_000_000) * NANO_OUTPUT_USD_PER_MILLION
  );
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  const raw = readFileSync(cli.inputPath, "utf8").replace(/^\uFEFF/u, "");
  const parsed: unknown = JSON.parse(raw);
  const items = parseReadingEvalInput(parsed);
  const names = items.map((item) => item.name);
  const labels: Record<string, string | null> = {};
  for (const item of items) labels[item.name] = item.label;
  const dictionaryOptions = {
    acceptPersonSurname: cli.acceptPersonSurname,
    acceptPersonName: cli.acceptPersonName,
    labels,
  };
  console.log(`input: ${cli.inputPath}`);
  console.log(`names: ${names.length}`);
  console.log(`mode: ${cli.dictOnly ? "dict-only" : "dictionary+llm"}`);
  console.log(`acceptPersonSurname: ${cli.acceptPersonSurname}`);
  console.log(`acceptPersonName: ${cli.acceptPersonName}`);

  if (cli.dictOnly) {
    const started = Date.now();
    const decisions = await resolveDictionaryReadings(names, dictionaryOptions);
    const stage1Ms = Date.now() - started;
    printStage1(decisions);
    console.log(`stage1Ms: ${stage1Ms}`);
    printAgreement(items, readingsFromDecisions(decisions));
    return;
  }

  if (!process.env.OPENAI_API_KEY?.trim()) {
    throw new Error("LLM を呼ぶには OPENAI_API_KEY が必要です。辞書だけなら --dict-only を付けてください");
  }
  const model = defaultReadingModel();
  const effort = defaultReadingReasoningEffort();
  console.log(`model: ${model}`);
  console.log(`reasoningEffort: ${effort.length > 0 ? effort : "(model default)"}`);
  let decisions: readonly DictionaryReadingDecision[] = [];
  const usage: ReadingTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let usageBatches = 0;
  const started = Date.now();
  const result = await estimatePersonNameReadings(names, {
    ...dictionaryOptions,
    onDictionary: (found) => {
      decisions = found;
    },
    onUsage: (batch) => {
      usage.promptTokens += batch.promptTokens;
      usage.completionTokens += batch.completionTokens;
      usage.totalTokens += batch.totalTokens;
      usageBatches += 1;
    },
  });
  const elapsedMs = Date.now() - started;
  const llmStems = new Set(
    decisions
      .filter((decision) => decision.status !== "resolved")
      .map((decision) => {
        const stem = stripReadingHonorific(decision.name);
        return stem.length > 0 ? stem : decision.name;
      }),
  );
  const llmNames = llmStems.size;
  const batches = llmNames === 0 ? 0 : Math.ceil(llmNames / 40);
  const usd = costUsd(usage);
  printStage1(decisions);
  console.log("stage2:");
  console.log(`  llmNames: ${llmNames}`);
  console.log(`  batches: ${batches}`);
  console.log(`  failedNames: ${result.failedNames.length}`);
  if (result.failedNames.length > 0) console.log(`  failed: ${result.failedNames.join(", ")}`);
  console.log(`  usageBatches: ${usageBatches}`);
  console.log(`  promptTokens: ${usage.promptTokens}`);
  console.log(`  completionTokens: ${usage.completionTokens}`);
  console.log(`  totalTokens: ${usage.totalTokens}`);
  console.log(`  costUsd: ${usd.toFixed(6)}`);
  console.log(`  costJpy: ${(usd * cli.usdJpy).toFixed(4)}`);
  console.log(`  assumedUsdJpy: ${cli.usdJpy}`);
  console.log(
    "  priceNote: gpt-5.4-nano standard, input 0.20 USD and output 1.25 USD per 1M tokens",
  );
  console.log(`elapsedMs: ${elapsedMs}`);
  printAgreement(items, result.readings);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
