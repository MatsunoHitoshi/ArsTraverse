# MCP 認証（外部クライアント向け）

ArsTraverse の TopicSpace MCP エンドポイント（`/api/topic-spaces/{id}/mcp`）は、読み取り系ツールは認証なしでも利用できます。ドラフト編集・変更提案の作成など書き込み系ツールには **ユーザー認証** が必要です。

## プラットフォーム MCP（ドキュメント作成・リポジトリ作成）

TopicSpace 単位ではなく、**グローバル**な操作向けエンドポイント:

```
http://localhost:3000/api/mcp
```

| ツール名                                   | 説明                                                                                            | 認証 |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- | ---- |
| `create_source_document_from_plain_text`   | プレーンテキスト → LLM 抽出 → SourceDocument 作成（本文は Supabase Storage `input-txt` に保存） | 必須 |
| `get_source_document_graph`                | 既存 SourceDocument のグラフをエクスポート                                                      | 必須 |
| `create_topic_space_from_source_documents` | 複数 SourceDocument ID → TopicSpace 作成・グラフ統合                                            | 必須 |
| `attach_documents_to_topic_space`          | 既存 TopicSpace に SourceDocument を追加・グラフ統合（provenance 記録）                         | 必須 |
| `detach_document_from_topic_space`         | TopicSpace から SourceDocument を 1 件切り離し（provenance 削除・共有ノードは保持）             | 必須 |
| `get_topic_space_graph`                    | TopicSpace 統合グラフをエクスポート（`provenance` / `sourceDocumentIds` 付き）                  | 必須 |
| `get_topic_space_change_history`           | TopicSpace のグラフ変更履歴一覧（`mergeOnly` で手動統合のみ）                                   | 必須 |
| `get_topic_space_change_history_detail`    | 変更履歴 1 件の詳細（`parsedMerge` 付き）                                                       | 必須 |
| `replay_node_merges_from_history`          | 手動統合履歴を解析して現在のグラフへ再適用（`dryRun` 可）                                       | 必須 |
| `get_topic_space_drive_sync_status`        | TopicSpace の Drive 同期設定・最終同期状態を取得                                                | 必須 |
| `sync_topic_space_drive_folder`            | Drive フォルダを同期し、ファイルを SourceDocument として取り込み・統合（provenance 記録）       | 必須 |

### Storage（`create_source_document_from_plain_text`）

GUI のプレーンテキスト取り込みと同様、本文は **`input-txt` バケット** にアップロードし、その公開 URL を `SourceDocument.url` に保存します。サーバー側アップロードには ArsTraverse `.env` の **`SUPABASE_SERVICE_ROLE_KEY`** が必要です（ローカル Supabase のみ CLI `supabase status` からの自動取得も可）。

`NEXT_PUBLIC_SUPABASE_URL` と `NEXT_PUBLIC_SUPABASE_ANON_KEY` のプロジェクトが一致していないと、anon キーでのアップロードは失敗します。MCP は service role を使用するため、anon キーの不整合の影響を受けません。

### 取り込みフロー

1. `create_source_document_from_plain_text` を議事録ごとに実行 → `sourceDocumentId` を取得
2. `create_topic_space_from_source_documents` に ID 配列を渡して TopicSpace を作成
3. 返却された `mcpUrl`（`/api/topic-spaces/{id}/mcp`）で TopicSpace 固有の MCP ツールを利用

Drive 連携済みリポジトリでは、4. `sync_topic_space_drive_folder` でフォルダ同期（詳細は [Google Drive 同期](./topic-space-drive-sync.md)）。

統合グラフのドキュメント対応（provenance）は [TopicSpace ノード・エッジ provenance](./topic-space-node-provenance.md) を参照。

## ブラウザ認証

外部クライアント向けの標準方式です。ArsTraverse 側で追加の環境変数を設定する必要はありません。

1. ブラウザで `/mcp/authorize` を開く（クエリでクライアント名・TopicSpace を指定可能）
2. Google でログイン（既存 NextAuth）
3. **アクセス範囲**を選ぶ:
   - **プラットフォーム** — 議事録取り込み・TopicSpace 新規作成（TopicSpace が未作成でも可）
   - **TopicSpace** — グラフ検索・ドラフト編集（管理者権限が必要）
4. **有効期限**を選ぶ。既定は 90 日。`redirect_uri` が無い画面発行では無期限も選べる。無期限は漏れると失効するまで有効なので、サーバに置くトークンに限る。外部アプリへ戻る発行では無期限は選べない。有効なトークンはユーザあたり 50 件まで
5. 「アクセスを許可」→ 表示された Bearer トークンをクライアント側に保存

発行したトークンは台帳に残る。トークン文字列そのものは保存しない。アカウント設定（`/account`）の「MCP アクセストークン」から一覧を見て、一本ずつ、または有効なものだけまとめて失効できる。一覧は有効なものを先に、新しい順でページに分かれる。台帳に無い古いトークンは一覧にも一括失効にも入らない。失効は各サーバプロセスのキャッシュが切れるまで最大 60 秒かかることがある。照合では失効に加え、台帳の持ち主と期限も見る。

この台帳より前に発行したトークン（`jti` を持たない `mcp1`）は一覧に出ない。署名と期限が有効なあいだは、今までどおり使える。

```
# 初回取り込み（TopicSpace 未作成でも可）
http://localhost:3000/mcp/authorize?client=client-name

# TopicSpace 作成後（検索・編集も使う場合）
http://localhost:3000/mcp/authorize?client=client-name&topic_space_id=YOUR_TOPIC_SPACE_ID

# 外部 Web アプリから OAuth 風コールバック（redirect_uri は許可リスト必須）
http://localhost:3000/mcp/authorize?client=client-name&redirect_uri=http%3A%2F%2Flocalhost%3A3001%2Fapi%2Fauth%2Fars-traverse%2Fcallback&state=RANDOM_STATE
```

成功時、`redirect_uri` が指定されていればリダイレクトします（`response_mode=query`、既定）。この経路では期限のあるトークンだけを発行し、`redirect_uri?token=...&expires_at=...&state=...` になります。無期限は `redirect_uri` なしの画面発行だけです。その設定 JSON の `expiresAt` は `null` です。コピー UI は `redirect_uri` 未指定時のみ表示されます。

### 外部 OAuth リダイレクト（Web アプリ連携）

ArsTraverse の `.env` に **カンマ区切り**で許可 URI を設定します。

```env
EXTERNAL_OAUTH_REDIRECT_URIS=http://localhost:3001/api/auth/ars-traverse/callback,https://your-app.example/api/auth/ars-traverse/callback
```

| クエリ          | 説明                                           |
| --------------- | ---------------------------------------------- |
| `redirect_uri`  | トークン発行後の戻り先（許可リストと完全一致） |
| `state`         | CSRF 用。発行元が生成し、コールバックで検証    |
| `response_mode` | `query` のみ（既定）。トークンをクエリで返す   |

トークンは `NEXTAUTH_SECRET` で署名された MCP アクセストークンです。既定の有効期限は 90 日です。無期限は、画面でコピーして環境変数に入れる発行だけが選べます。発行ユーザー本人として操作できます。台帳に記録したトークンはアカウント設定から失効できます。

クライアント側には、発行したトークンを **各自の `.env.local`** に保存します。

## 認証方式

| 順位 | 方式             | ヘッダー                                  | 用途                     |
| ---- | ---------------- | ----------------------------------------- | ------------------------ |
| 1    | アクセストークン | `Authorization: Bearer <mcp1....>`        | 外部クライアント（推奨） |
| 2    | セッション       | ブラウザ Cookie `next-auth.session-token` | ブラウザログイン済み接続 |
| 3    | なし             | —                                         | 読み取り専用ツールのみ   |

外部 HTTP API（`/api/external/*`）も同じトークンで認証します。プロジェクトごとの環境変数は不要です。トークンに紐づくユーザーが Workspace の所有者になります。エンドポイント詳細・執筆履歴スロットル・`source`/`sourceKey` 識別子は [外部 Workspace REST API](./external-workspace-api.md) を参照。

### embedding 検索（任意）

fuzzy 重複候補検索など embedding を使うツールでは、トークン／セッションに紐づくユーザーの Google `id_token` を DB から自動取得します（`User-Authorization` ヘッダーでも上書き可能）。

## Cursor / MCP クライアント設定例

`/mcp/authorize` 完了画面に表示される JSON をそのまま `mcp.json` に貼り付けてください。

```json
{
  "mcpServers": {
    "arstraverse-platform": {
      "url": "http://localhost:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer mcp1...."
      }
    },
    "arstraverse-xxxxxxxx": {
      "url": "http://localhost:3000/api/topic-spaces/YOUR_TOPIC_SPACE_ID/mcp",
      "headers": {
        "Authorization": "Bearer mcp1...."
      }
    }
  }
}
```

- **platform** (`/api/mcp`) — 議事録取り込み、TopicSpace 作成・attach/detach、Drive 同期、変更履歴 replay
- **topic-space** (`/api/topic-spaces/{id}/mcp`) — グラフ検索・編集・変更提案

## kg-alignment-agent（CLI）

```bash
export ALIGNMENT_AGENT_MCP_ACCESS_TOKEN='mcp1....'
npm run kg:align -- --topic-space-id=YOUR_TOPIC_SPACE_ID --dry-run
```

## エラーレスポンス

| HTTP | 意味                                                          |
| ---- | ------------------------------------------------------------- |
| 401  | Bearer トークンが無効、期限切れ、または失効済み               |
| 403  | トークンが当該 TopicSpace を許可していない                    |
| 500  | サーバー側 `NEXTAUTH_SECRET` 未設定（トークン発行・検証不可） |

## 関連ファイル

- `src/app/api/mcp/route.ts` — プラットフォーム MCP（ドキュメント・TopicSpace 作成）
- `src/app/mcp/authorize/page.tsx` — ブラウザ認証 UI（外部 OAuth `redirect_uri` 対応）
- `src/app/_components/account/mcp-access-tokens.tsx` — 発行済みトークンの一覧と失効
- `src/server/mcp/external-oauth-redirect.ts` — リダイレクト URI 許可リスト検証
- `src/server/mcp/mcp-access-token.ts` — トークン発行・検証
- `src/server/mcp/mcp-access-token-revocation.ts` — 失効照合の短いキャッシュ
- `src/server/mcp/resolve-mcp-auth.ts` — 認証解決
- `src/app/api/topic-spaces/[id]/mcp/route.ts` — MCP エンドポイント
