# コントリビューションと CI

PR を出す前にローカルで通すコマンド、GitHub Actions の内容、本番ビルド時の注意点をまとめる。エージェント向けの完了条件の正本はリポジトリ直下の [AGENTS.md](../AGENTS.md)。

## ローカルでの PR 前チェック

Node **24**（`.nvmrc`）。本番 DB と secrets は使わず、`SKIP_ENV_VALIDATION=1` のみ付ける。

```bash
export SKIP_ENV_VALIDATION=1
npm ci --include=optional
npx prisma generate
npx tsc --noEmit
NODE_OPTIONS=--max-old-space-size=4096 npx next lint --max-warnings 116
npm run test:unit
npm run i18n:check
```

| コマンド | 役割 |
| --- | --- |
| `npx tsc --noEmit` | 型エラー（Vercel ビルド前に検出） |
| `next lint --max-warnings 116` | ESLint。警告が 117 件以上で失敗（#141） |
| `npm run test:unit` | `vitest run`（`src/**/*.test.ts`） |
| `npm run i18n:check` | UI ソースの日本語直書き検出（テストファイルは除外 #147） |

`npm run lint` は警告上限なし。CI と揃えるときは上記の `next lint --max-warnings 116` を使う。

## GitHub Actions（`.github/workflows/ci.yml`）

`pull_request` と `main` への `push` で次の 3 ジョブが並列実行される。

| ジョブ | 内容 |
| --- | --- |
| `typecheck` | `npm ci --include=optional` → `npx tsc --noEmit` |
| `lint` | 同上 → `next lint --max-warnings 116`（`NODE_OPTIONS=--max-old-space-size=4096`） |
| `test` | 同上 → `npx vitest run` と `npm run i18n:check` |

**CI に無いもの**: Playwright の `e2e/**`（例: ロケール切替 `e2e/i18n`）。手動で `npm run test:e2e` 等を実行する。

`prisma/schema.prisma` または `prisma/migrations/**` を `main` に push すると、別ワークフローで本番へ `prisma migrate deploy` が走る（[AGENTS.md — PR のルール](../AGENTS.md)）。

## 本番ビルド（Vercel）

- `npm run build` は `NODE_OPTIONS` に `--max-old-space-size=4096` を付けて `next build` する（`package.json`）。メモリ不足で落ちる場合は同じヒープ設定を疑う。
- #117 以降、Vercel のビルドでは **lint を走らせない**。型と ESLint の回帰は PR の CI で止める（[AGENTS.md](../AGENTS.md) の対応表）。

## Cursor コマンド（Issue ワークフロー）

`.cursor/commands/` にスラッシュコマンド用の手順がある（`gh` はリポジトリルートで `-R` なし）。

| ファイル | 用途 |
| --- | --- |
| `issues.md` | オープン Issue 一覧 |
| `implement-issue.md` | 指定 Issue の実装 |
| `add-issue.md` / `close-issue.md` | Issue 作成・クローズ |

## 関連

- [AGENTS.md](../AGENTS.md) — エージェント完了条件とレビュー指摘→決定論的チェック対応表
- [README.md — Available Scripts](../README.md#available-scripts) — `dev` / `db:*` / `test:*` 一覧