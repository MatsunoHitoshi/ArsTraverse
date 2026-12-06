# Cursor エージェントコマンド（GitHub Issues）

リポジトリ直下の `.cursor/commands/` に、Cursor チャットから呼べる **カスタムコマンド**（スラッシュ形式）が定義されている。対象 GitHub リポジトリは **`MatsunoHitoshi/graph-vis-with-llm`**（ローカル表示名: ArsTraverse / `graph-vis-with-llm`）。`gh` は **このリポジトリのルート**で実行し、`-R` は付けない。

## コマンド一覧

| コマンド | 用途 |
| -------- | ---- |
| `/issues` | オープンな Issue 一覧（最大 30 件） |
| `/add-issue <タイトル>` | 新規 Issue 作成 |
| `/implement-issue <番号>` | Issue 内容を読み、実装（計画承認後） |
| `/close-issue <番号>` | Issue をクローズ |

各コマンドの詳細手順は同名の Markdown（`.cursor/commands/*.md`）がソース・オブ・トゥルース。

## `/issues`

```bash
gh issue list --limit 30
# closed / all は --state closed | all
```

番号・タイトル・ラベル・URL を表示し、`/implement-issue` で続けられることを示す。

## `/add-issue`

ユーザー入力からタイトル（と任意の本文・ラベル）で作成:

```bash
gh issue create --title "..." --body "..."
```

頼まれていないローカルメモを勝手に Issue 化しない。

## `/implement-issue`

1. `gh issue view N --comments` で要件を読む（`#N` や Issue URL から番号を解釈）。
2. `README.md` と `docs/` で文脈を把握し、コードを調査。
3. **プランモードで計画を提示し、ユーザー承認後に実装**（コマンド定義上の必須ステップ）。
4. 検証: `npm run lint`、ロジック変更時は `npm run test:unit`、UI 変更時はブラウザ確認。
5. Issue は **自動クローズしない**。コミットはユーザーが明示したときのみ。

対象がクローズ済みの場合は再実装するか確認してから進める。

## `/close-issue`

```bash
gh issue view N --json number,title,state,url
gh issue close N
```

## 前提

- [GitHub CLI (`gh`)](https://cli.github.com/) がインストールされ、対象リポジトリへ認証済みであること。
- Cursor で当該ワークスペースを開き、コマンドが `.cursor/commands/` から読み込まれていること。

## 関連ファイル

- `.cursor/commands/issues.md`
- `.cursor/commands/add-issue.md`
- `.cursor/commands/implement-issue.md`
- `.cursor/commands/close-issue.md`