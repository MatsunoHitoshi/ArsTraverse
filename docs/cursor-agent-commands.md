# Cursor エージェント用スラッシュコマンド

`.cursor/commands/` に、Cursor チャットのスラッシュコマンド用プロンプトを置いている。主に **GitHub Issue の一覧・作成・実装・クローズ** を `gh` CLI で行うワークフロー向け。

対象 GitHub リポジトリ名は **`graph-viz-with-llm`**（表示名 ArsTraverse）。マルチルートワークスペースでも **`gh` は ArsTraverse ルートで実行**し、`-R` は付けない（カレントリポジトリを利用）。

## コマンド一覧

| スラッシュ | ファイル | 目的 |
| ---------- | -------- | ---- |
| `/issues` | `.cursor/commands/issues.md` | オープン Issue 一覧（`closed` / `all` 指定可） |
| `/add-issue` | `.cursor/commands/add-issue.md` | タイトル・本文から Issue 作成 |
| `/implement-issue` | `.cursor/commands/implement-issue.md` | 番号指定 Issue の内容を読み、実装計画→実装（承認後） |
| `/close-issue` | `.cursor/commands/close-issue.md` | 番号指定 Issue をクローズ |

## `/implement-issue` の要点

- `gh issue view N --comments` で仕様を取得
- `README.md` と `docs/` を先に読む
- **プランモードで計画を提示し、ユーザー承認後に実装**
- 検証: `npm run lint`、ロジック変更なら `npm run test:unit`、UI 変更ならブラウザ確認
- 完了しても **Issue は自動クローズしない**（ユーザー明示時のみ `/close-issue`）

## `/add-issue` の制約

- 依頼されていないメモや未着手タスクを勝手に Issue 化しない
- タイトルが曖昧なら作成前に確認

## 前提

- ローカルに [`gh`](https://cli.github.com/) がインストールされ、対象リポジトリへ認証済みであること
- 実装系コマンドは Cloud Agent / ローカルエージェント双方で同じファイルを参照する

## 関連

- [README — ドキュメント索引](../README.md#ドキュメントdocs)
- [Vercel 本番ビルド](./vercel-production-build.md) — エージェントが `npm run build` を回すときのメモリ注意