# Vercel 本番ビルド（メモリ制限）

ArsTraverse は Next.js 15 の大規模モノレポ相当の依存（OCR・PDF・ONNX 等）を含むため、Vercel の **8 GB ビルダー**上で `next build` が **SIGKILL** になることがある。PR #117 で、ビルド時のメモリピークを下げる設定を入れている。

## 症状

ビルドログで次の段階の直後にプロセスが落ちる:

- `Linting and checking validity of types ...`
- もしくは webpack コンパイル直後の型チェック

ローカル（メモリに余裕がある環境）では再現しないことが多い。

## 原因（要約）

1. **型チェックと ESLint の同時実行** — `next build` は webpack のあと `tsc` と、型情報付き ESLint を走らせる。ESLint の `parserOptions.project` は **TypeScript プログラムをもう 1 本**立てるため、ピークメモリがほぼ 2 倍に近づく。
2. **カスタム `webpack` とビルドワーカー** — `next.config.js` に `webpack` フックがあると、デフォルトでは compile ヒープが親プロセスに残ったまま型チェックが始まる。
3. **8 GB 上限** — 上記が重なると Vercel ビルダー全体が OOM で kill される。

## リポジトリ側の対策

| 対策 | 場所 | 効果 |
| ---- | ---- | ---- |
| ビルド中の ESLint をスキップ | `next.config.js` → `eslint.ignoreDuringBuilds: true` | `tsc` と重なる ESLint の TS プログラムを避ける |
| webpack ビルドワーカー | `experimental.webpackBuildWorker: true` | compile がワーカーで終わってから型チェックへ |
| メモリ最適化 | `experimental.webpackMemoryOptimizations: true` | Next 側の webpack メモリ削減 |
| Node ヒープ上限 | `package.json` → `build` スクリプトの `--max-old-space-size=4096` | 1 プロセスが 8 GB ビルダーを単独で食い潰すのを抑える |

```bash
# 本番相当ビルド（ESLint は別コマンド）
npm run build

# CI / ローカル品質ゲート（ビルドとは別）
npm run lint
```

**注意:** `ignoreDuringBuilds` は「本番ビルドに ESLint を含めない」だけ。リグレッション防止は PR の `npm run lint`（および必要なら `test:unit`）に任せる。

## 開発者向けチェックリスト

1. PR 前に `npm run lint` を実行する（ビルドでは走らない）。
2. 本番デプロイ前に `npm run build` が通ることを確認する（ローカルでもメモリ不足なら `--max-old-space-size` を揃える）。
3. `next.config.js` に `webpack` を足す・大きく変えるときは、ワーカー無効化に注意（コメント参照）。

## 関連ファイル

- `next.config.js` — ESLint スキップ・experimental フラグ・`serverExternalPackages`
- `package.json` — `build` スクリプトの `NODE_OPTIONS`
- `docs/graph-embedding-pipeline.md` / `docs/topic-space-drive-sync.md` — 本番 Cron 用 Function のメモリ推奨（別トピック: ランタイム 4 GB 等）