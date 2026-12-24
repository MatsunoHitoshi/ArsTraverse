#!/usr/bin/env tsx
/**
 * 発話根拠の照合を、拡張前と拡張後で比べる。モデルは呼ばない。
 *
 * Usage:
 *   npx tsx scripts/eval-utterance-evidence.ts <input.json>
 *
 * 入力 JSON:
 *   {
 *     "segments": [{ "segmentId": "s1", "text": "...", "startMs": 0 }],
 *     "relations": [{ "id": "r1", "segmentId": "s1", "quote": "..." }]
 *   }
 *
 * `relations` が無いときは `relationships`、それも無いときは `graph.relationships` を使う。
 * segmentId と quote は関係の直下か properties にあればよい。properties を優先する。
 * startMs を省いた segment は 0 として扱う。
 *
 * strict は指定 segment だけを照合する（拡張前）。
 * expanded は quote から [seg:...] を外してから、指定 segment、
 * 前後の窓（近い順に -1, +1, -2, +2）、その窓の連続 segment を連結したテキスト、の順に照合する。
 * 連結で見つかった segmentId は、重なりの開始 segment になる。
 * 指定 segment 自身に一致するときは、ほかに候補があっても有効のままにする。
 * 窓内の候補が複数で、印を外して trim した quote が 4 文字以下のときは付け替えず ambiguous_short_quote にする。
 * 5 文字以上で複数候補のときは最も近い候補を使い、理由に ambiguous を足す。
 *
 * 出力の validated / invalid は関係件数。
 * reasons は失敗コードと、expanded では一致の理由コード。
 * 失敗コードの合計は invalid と一致する。一致した 1 件は複数の理由コードに数えられる。
 */
import { readFileSync } from "node:fs";

import {
  UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS,
  compareUtteranceEvidence,
  parseUtteranceEvidenceJson,
} from "../src/server/lib/transcript-coref/utterance-evidence";

const NEIGHBOR_ORDER = Array.from({ length: UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS }, (_, index) => {
  const distance = index + 1;
  return `-${distance}, +${distance}`;
}).join(", ");

const USAGE = `Usage: npx tsx scripts/eval-utterance-evidence.ts <input.json>

strict: the named segment only.
expanded: remove [seg:...] markers, then search that segment, neighbors within ±${UTTERANCE_EVIDENCE_NEIGHBOR_RADIUS} (${NEIGHBOR_ORDER}), then consecutive segments joined inside that window.`;

function main(): void {
  const file = process.argv[2];
  if (!file || file === "--help" || file === "-h") {
    console.error(USAGE);
    process.exit(file ? 0 : 1);
  }
  const report = compareUtteranceEvidence(parseUtteranceEvidenceJson(readFileSync(file, "utf8")));
  console.log(JSON.stringify(report, null, 2));
}

try {
  main();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : "evaluation failed";
  console.error(message);
  process.exit(1);
}
