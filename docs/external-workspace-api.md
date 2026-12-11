# 外部 Workspace REST API

外部 Web アプリ（例: SOS）が ArsTraverse の **執筆 Workspace** を同期するための REST エンドポイント。Tiptap 本文（`content`）、キュレトリアルコンテキスト、執筆履歴の取得・復元、共同編集者の追加を HTTP で行える。

MCP（`/api/mcp`）や TopicSpace 公開 REST API（`/api/topic-spaces/{id}`）とは別の統合面 — **認証必須** の執筆データ向け。

## 認証

[MCP 認証](./mcp-authentication.md) と同じ方式:

| 順位 | 方式             | ヘッダー                                  |
| ---- | ---------------- | ----------------------------------------- |
| 1    | アクセストークン | `Authorization: Bearer <mcp1....>`        |
| 2    | セッション       | ブラウザ Cookie `next-auth.session-token` |

トークンは `/mcp/authorize` で発行（**プラットフォーム** スコープで十分。TopicSpace 未作成でも Workspace API は利用可能）。外部 Web アプリ連携では `redirect_uri` + `EXTERNAL_OAUTH_REDIRECT_URIS` による OAuth 風コールバックも利用できる（詳細は [MCP 認証 — 外部 OAuth リダイレクト](./mcp-authentication.md#外部-oauth-リダイレクトweb-アプリ連携)）。

新規作成時、トークンに紐づくユーザーが Workspace の **所有者** になる。読み書きは、ログイン済み（有効なトークンまたはセッション）であれば所有者や共同編集者でなくてもできる。未認証は `401`。

## 識別子: `source` + `sourceKey`

| フィールド   | 説明                                                         |
| ------------ | ------------------------------------------------------------ |
| `source`     | 外部アプリ識別子（例: `sos`）                                |
| `sourceKey`  | アプリ内の一意キー（例: 記事 slug、外部 ID）                 |

DB 上は `@@unique([source, sourceKey])`。同一ペアは 1 Workspace にマップされる。

- **作成**: `PUT` で存在しなければ新規作成（所有者 = 認証ユーザー）
- **更新**: 認証済みユーザーが `content` 等を更新できる
- **論理削除後の復活**: 削除済み（`isDeleted: true`）の同一 `source`/`sourceKey` を `PUT` すると、認証済みユーザーが復活できる

GUI から作成した Workspace は `source` / `sourceKey` が `null` のため、この API の upsert キーには使えない。

## エンドポイント一覧

| メソッド | パス                                     | 説明                                      |
| -------- | ---------------------------------------- | ----------------------------------------- |
| `GET`    | `/api/external/me`                       | 認証ユーザー情報                          |
| `GET`    | `/api/external/workspaces`               | `source` 単位の一覧、または 1 件取得      |
| `GET`    | `/api/external/workspaces/summary`       | 本文とグラフを含まない一覧                |
| `GET`    | `/api/external/workspaces/graphs`        | 統合グラフ用（キャッシュ）                |
| `PUT`    | `/api/external/workspaces`               | `source` + `sourceKey` による upsert      |
| `DELETE` | `/api/external/workspaces`               | 論理削除（`isDeleted: true`）              |
| `GET`    | `/api/external/workspaces/history`       | 執筆履歴一覧（差分プレビュー向け）          |
| `POST`   | `/api/external/workspaces/history`       | 履歴から本文・グラフを復元                |
| `POST`   | `/api/external/workspaces/collaborators` | **所有者のみ** collaborator 追加            |
| `GET`    | `/api/external/workspaces/usage-log`     | 利用ログ（テキスト差分 + グラフイベント） |
| `GET`    | `/api/external/workspaces/usage-log-all` | 複数 `source` 横断ログ（カーソルページング） |
| `GET`    | `/api/external/workspaces/usage-activity` | アクティビティ時系列（SOS ダッシュボード向け） |
| `GET`    | `/api/external/workspaces/curation-history` | グラフ整備履歴一覧（SOS source 固定）   |
| `POST`   | `/api/external/workspaces/curation-history` | 整備履歴の一括取り消し（最新保存のみ）   |
| `GET`    | `/api/external/drive/browse`             | Drive フォルダ 1 段の子要素一覧           |
| `GET`    | `/api/external/drive/files`              | フォルダ内の画像ファイル一覧（再帰）      |
| `GET`    | `/api/external/drive/files/{fileId}/content` | 画像バイナリ（`image/*` のみ）        |

## GET `/api/external/me`

認証済みユーザーの公開プロフィールを返す。

```json
{
  "user": {
    "id": "clxxx...",
    "name": "Curator Name",
    "email": "curator@example.com",
    "image": "https://..."
  }
}
```

`email` は認証した本人のアドレスだけ返す。履歴の `changedBy` など、他のユーザーを含む応答には含めない。

## GET `/api/external/workspaces/summary`

`source` 単位の軽い一覧。本文 (`content`) とキュレトリアルコンテキストは返さない。執筆一覧と manifest 向け。

| フィールド | 説明 |
| ---------- | ---- |
| `publishedNodeCount` / `publishedRelationshipCount` | 下書き除外、削除済みブロックの剪定、住所断片の除外のあとの件数。未計算の間は全列を読んで同じ関数で埋めた値を返す（`ready: false`） |
| `listMeta` | `sectionId`、`theme`、`outlineOrder`、`writingStatus`、`title`、概念記事の `redirectTo` / `hasCommentary`。ライブグラフは含まない |
| `ready` | 件数列が埋まっていて、この応答が大きな JSON 列を読んでいないとき `true` |

既存の `GET /api/external/workspaces` はそのまま全列を返す。

## GET `/api/external/workspaces/graphs`

統合グラフ用。`content` と `liveGraph` だけを、`source` 単位で返す。サーバー側で `unstable_cache` し、Workspace の保存・復元・削除・整備の取り消し、および ArsTraverse 画面からの更新で `revalidateTag` する。認証は毎回確認する。キャッシュは source ごとで、ユーザーでは分けない（この API は認証済みなら同じ一覧を返す）。

## PUT `/api/external/workspaces` の追加フィールド

| フィールド | 説明 |
| ---------- | ---- |
| `response` | `"ack"` のとき `{ id, source, sourceKey, updatedAt }` だけ返す。省略時は従来の Workspace 全体 |
| `expectedUpdatedAt` | 前回応答の `updatedAt`。サーバーの値と違えば **409** `{ error: "workspace was updated", workspace: { id, source, sourceKey, updatedAt } }`。本文は書き込まない |

履歴を残す保存は、差分のために保存前の本文とグラフをまだ読む。更新結果としての本文の読み直しはしない。履歴を残さず `response: "ack"` で本文とコンテキストを両方送る保存は、大きな JSON を事前に読まない。

## 活動量・利用ログ

`GET /api/external/workspaces/usage-activity` と `GET /api/external/workspaces/usage-log-all` は、件数列とスナップショットが埋まっていればグラフ JSON を読まない。埋まっていない間は従来の計算に戻るので、数字は変わらない。任意の `since`（ISO 8601）を付けると、その時刻以降だけに絞る。省略時は従来どおり。

埋め込みは `scripts/backfill-workspace-read-models.ts`。手順はプルリクエストの説明に書く。

## GET `/api/external/workspaces`

### クエリパラメータ

| パラメータ  | 必須 | 説明                                                         |
| ----------- | ---- | ------------------------------------------------------------ |
| `source`    | はい | 外部アプリ識別子                                             |
| `sourceKey` | 任意 | 指定時は 1 件取得。未指定時は `source` に属する一覧（`updatedAt` 降順） |

認証済みユーザーは、指定した `source` の Workspace を一覧・取得できる。該当なしは `404`（単件）または空配列（一覧）。

### レスポンス（単件）

```json
{
  "workspace": {
    "id": "clxxx...",
    "source": "sos",
    "sourceKey": "article-42",
    "name": "記事タイトル",
    "description": null,
    "status": "DRAFT",
    "content": { "type": "doc", "content": [ /* TipTap JSON */ ] },
    "curatorialContext": { "stance": "...", "extractionRules": {} },
    "createdAt": "2026-08-31T12:00:00.000Z",
    "updatedAt": "2026-08-31T12:30:00.000Z"
  }
}
```

### レスポンス（一覧）

```json
{
  "workspaces": [ /* ExternalWorkspaceDto[] */ ]
}
```

`status` は `DRAFT` | `IN_PROGRESS` | `REVIEW` | `PUBLISHED` | `ARCHIVED`。

## PUT `/api/external/workspaces`

`source` + `sourceKey` で upsert。本文更新時は執筆履歴を自動記録（下記「執筆履歴」）。

### リクエストボディ

| フィールド           | 必須 | 説明                                                         |
| -------------------- | ---- | ------------------------------------------------------------ |
| `source`             | はい | 外部アプリ識別子                                             |
| `sourceKey`          | はい | アプリ内一意キー                                             |
| `name`               | 任意 | 表示名。未指定時は既存値維持（新規は `sourceKey`）           |
| `description`        | 任意 | `null` でクリア可能                                          |
| `content`            | 任意 | TipTap doc JSON（`{ type: "doc", content?: [...] }`）        |
| `curatorialContext`  | 任意 | キュレトリアルコンテキスト（`stance`, `extractionRules`, `negativeArchive` 等） |
| `status`             | 任意 | `WorkspaceStatus` 列挙値                                     |
| `changeDescription`  | 任意 | 履歴に残す変更説明（既定: 「内容を更新しました」）           |
| `recordHistory`      | 任意 | `false` で履歴記録をスキップ（既定: `true`）               |
| `forceHistory`       | 任意 | `true` で 30 秒スロットルを無視して履歴を即時記録          |

### レスポンス

```json
{ "workspace": { /* ExternalWorkspaceDto */ } }
```

### エラー

| HTTP | 条件                                                         |
| ---- | ------------------------------------------------------------ |
| 400  | `source` / `sourceKey` 欠落                                  |
| 401  | トークン・セッション無効。認証済みなら所有者でなくても更新できる |

## DELETE `/api/external/workspaces`

### クエリパラメータ

| パラメータ  | 必須 | 説明             |
| ----------- | ---- | ---------------- |
| `source`    | はい | 外部アプリ識別子 |
| `sourceKey` | はい | アプリ内一意キー |

認証済みユーザーが論理削除する。該当なしは `404`。成功時は `{ "ok": true }`。同一キーで再度 `PUT` すれば復活できる。

## GET `/api/external/workspaces/history`

### クエリパラメータ

| パラメータ    | 必須 | 説明                    |
| ------------- | ---- | ----------------------- |
| `workspaceId` | はい | Workspace ID            |

最大 **50 件**（`createdAt` 降順）。

| フィールド | 説明 |
| ---------- | ---- |
| `preview` / `previousPreview` | TipTap 本文のプレーンテキスト要約（空白正規化、最大 160 文字） |
| `previousText` / `currentText` | 段落改行を残した全文。差分表示向け |
| `hasGraph` | この版にライブグラフのスナップショットがあるか |
| `graphSummary` | グラフ差分の短い要約（例: `+2ノード · −1関係`） |
| `graphDiff` | 追加・削除・更新されたノード／関係。変化がなければ `null` |

```json
{
  "histories": [
    {
      "id": "clhist...",
      "workspaceId": "clxxx...",
      "changeDescription": "内容を更新しました",
      "preview": "美術大学と美大生 相模原市は…",
      "previousPreview": "",
      "previousText": "",
      "currentText": "美術大学と美大生\n相模原市は美大生のまちです。",
      "hasGraph": true,
      "graphSummary": "+1ノード · +1関係",
      "graphDiff": {
        "nodes": [
          { "change": "added", "id": "n1", "name": "桶屋", "label": "Studio" }
        ],
        "relationships": [],
        "summary": {
          "addedNodeCount": 1,
          "removedNodeCount": 0,
          "updatedNodeCount": 0,
          "addedRelationshipCount": 0,
          "removedRelationshipCount": 0,
          "updatedRelationshipCount": 0,
          "metaChanged": false
        }
      },
      "createdAt": "2026-08-31T12:30:00.000Z",
      "changedBy": { "id": "...", "name": "...", "image": "..." }
    }
  ]
}
```

## POST `/api/external/workspaces/history`

履歴 1 件の保存時点の本文（`currentContent`）とグラフを Workspace に復元する。表示中の差分だけを打ち消すのではなく、その版のスナップショット全体へ巻き戻す。グラフは `currentGraph` を使う。`previousGraph` だけある行は、この版にグラフが残っていないものとして本文のみ戻す。両方無いレガシー行だけ、前後の履歴から当時のグラフを補う。それでもグラフが無い履歴は本文のみ戻す。復元操作自体も履歴に記録される（`changeDescription`: 「履歴から復元しました」）。

### リクエストボディ

```json
{
  "workspaceId": "clxxx...",
  "historyId": "clhist..."
}
```

### レスポンス

```json
{ "workspace": { /* 復元後の ExternalWorkspaceDto */ } }
```

## POST `/api/external/workspaces/collaborators`

共同編集者でなくても、認証済みユーザーは Workspace を読み書きできる。このエンドポイントで共同編集者を追加できるのは、これまでどおり **Workspace 所有者のみ**。

### リクエストボディ

| フィールド    | 必須 | 説明                                      |
| ------------- | ---- | ----------------------------------------- |
| `workspaceId` | はい | 対象 Workspace ID                         |
| `userId`      | 任意 | 追加するユーザーの ID（`userEmail` と排他） |
| `userEmail`   | 任意 | 追加するユーザーのメール（ArsTraverse 登録済み） |

所有者自身を collaborator に追加は `400`。対象ユーザー未登録は `404`。

```json
{
  "workspaceId": "clxxx...",
  "collaborator": { "id": "...", "name": "...", "image": "..." }
}
```

## 執筆履歴の記録ルール

`content` または `curatorialContext`（ライブグラフ）の更新時、`recordWritingHistoryIfNeeded` が呼ばれる（`recordHistory: false` で無効化可能）。`forceHistory: true` のときは 30 秒スロットルを無視する。

```mermaid
flowchart TD
    A[content またはグラフ更新] --> B{本文とグラフが<br/>前回と同一?}
    B -->|はい| Z[記録しない]
    B -->|いいえ| C{force または<br/>前回から 30 秒以上?}
    C -->|はい| D[WritingHistory 作成<br/>本文スナップショット + グラフ差分元]
    C -->|いいえ| Z
```

- **スロットル**: 直近の履歴から **30 秒** 以内の連続保存は 1 件にまとめる（`DEFAULT_WRITING_HISTORY_INTERVAL_MS`）
- **同一判定（本文）**: JSON 文字列一致、または TipTap プレーンテキスト一致（`blockId` 等の属性差は無視）
- **同一判定（グラフ）**: `updatedAt` を除いたライブグラフ JSON 一致
- **保存内容**: `previousContent` / `currentContent` に加え `previousGraph` / `currentGraph`
- **強制記録**: 新規作成・履歴復元・抽出完了（`forceHistory`）は即時記録
- GUI の執筆履歴モーダル（`WritingHistoryModal`）も同じ `writingHistory` テーブルを参照

## tRPC 相当

ブラウザ内の ArsTraverse UI は tRPC `workspace` ルーターを使用。外部 REST と共有するサービス層:

| REST | tRPC |
| ---- | ---- |
| `PUT /api/external/workspaces` | `workspace.upsertBySource` |
| `GET .../history` | `workspace.getWritingHistory` |
| `POST .../history` | `workspace.restoreWritingHistory` |
| `POST .../collaborators` | `workspace.addCollaborator`（REST は `userEmail` 解決を追加） |

## 使用例

```bash
export TOKEN="mcp1...."
export BASE="http://localhost:3000"

# 認証ユーザー確認
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/external/me"

# 外部キーで upsert（新規 or 更新）
curl -s -X PUT "$BASE/api/external/workspaces" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "source": "sos",
    "sourceKey": "article-42",
    "name": "美大生のまち",
    "content": {
      "type": "doc",
      "content": [{
        "type": "paragraph",
        "content": [{ "type": "text", "text": "相模原市は美大生のまちです。" }]
      }]
    },
    "changeDescription": "SOS から同期"
  }'

# 一覧取得
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/workspaces?source=sos"

# 単件取得
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/workspaces?source=sos&sourceKey=article-42"

# 執筆履歴
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/workspaces/history?workspaceId=WORKSPACE_ID"

# 履歴から復元
curl -s -X POST "$BASE/api/external/workspaces/history" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"workspaceId":"WORKSPACE_ID","historyId":"HISTORY_ID"}'

# 共同編集者追加（所有者のみ）
curl -s -X POST "$BASE/api/external/workspaces/collaborators" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"workspaceId":"WORKSPACE_ID","userEmail":"collaborator@example.com"}'
```

### Web アプリ OAuth 連携（概要）

1. ArsTraverse `.env` に `EXTERNAL_OAUTH_REDIRECT_URIS` を設定
2. ユーザーを `/mcp/authorize?client=...&redirect_uri=...&state=...` にリダイレクト
3. Google ログイン → 「アクセスを許可」
4. `redirect_uri?token=...&expires_at=...&state=...` でトークンを受け取る。この経路では無期限トークンは発行しない
5. 以降、上記 REST を `Authorization: Bearer` で呼び出す

## GET `/api/external/workspaces/usage-log`

SOS 等が「誰が・いつ・何を書き／グラフに足したか」をタイムライン表示するための API。`GET .../history` より **イベント列（`graphEvents`）** と **合成エントリ** を重視する。

### クエリパラメータ

| パラメータ    | 必須 | 説明 |
| ------------- | ---- | ---- |
| `workspaceId` | はい | 対象 Workspace |
| `take`        | 任意 | 最大件数（1〜500、既定 500） |
| `historyId`   | 任意 | 指定時は当該版のライブグラフ JSON のみ `{ "currentGraph": ... }` を返す |

`historyId` の特殊値:

| ID | 意味 |
| -- | ---- |
| `unrecorded:workspace` | 現在の Workspace 上のライブグラフ |
| `unrecorded:{olderId}:{newerId}` | 2 件の履歴の間にスロットルで吸収された変更区間のグラフ（`newer.previousGraph`） |

### レスポンス（一覧）

```json
{
  "truncated": false,
  "histories": [
    {
      "id": "clhist...",
      "workspaceId": "clxxx...",
      "changeDescription": "内容を更新しました",
      "previousText": "旧段落",
      "currentText": "新段落",
      "graphEvents": [
        {
          "kind": "node",
          "change": "added",
          "origin": "image",
          "id": "n1",
          "name": "参考画像からの下書き",
          "label": "Concept"
        }
      ],
      "createdAt": "2026-08-31T12:30:00.000Z",
      "changedBy": { "id": "...", "name": "...", "image": "..." }
    }
  ]
}
```

- **`graphEvents`** — 前後の `previousGraph` / `currentGraph` から分類。`origin` は `sketch` \| `manual` \| `llm` \| `image` \| `unknown`（画像ストック由来は `properties.graphSource === "image"`）。
- **合成エントリ** — 直近保存と現状の差分、履歴間の未記録ギャップを仮想 ID で挿入する（`changedBy.id === "unrecorded"` 等）。説明文は `いまの保存にあって、直前の履歴に無い変更です` / `履歴の間隔に残っていた変更です`。

## GET `/api/external/workspaces/usage-log-all`

複数 `source` にまたがる利用ログを **古い方向へカーソルページング** する。エクスポートやバッチ分析向け。

### クエリパラメータ

| パラメータ          | 必須 | 説明 |
| ------------------- | ---- | ---- |
| `sources`           | はい | カンマ区切り（例: `sos,sos-research`） |
| `take`              | 任意 | 1〜5000（既定 2000） |
| `beforeCreatedAt`   | 任意 | 前ページの `nextBefore.createdAt`（カーソル） |
| `beforeId`          | 任意 | 前ページの `nextBefore.id`（両方セットで指定） |

`beforeCreatedAt` と `beforeId` は片方だけでは `400`。

### レスポンス

```json
{
  "truncated": true,
  "nextBefore": { "createdAt": "2026-08-01T00:00:00.000Z", "id": "clhist..." },
  "histories": [
    {
      "id": "clhist...",
      "workspaceId": "clxxx...",
      "source": "sos-research",
      "sourceKey": "article-42",
      "title": "記事タイトル",
      "previousText": "...",
      "currentText": "...",
      "graphEvents": [],
      "createdAt": "...",
      "changedBy": { "id": "...", "name": "...", "image": "..." }
    }
  ]
}
```

**制約:** DB に保存された `WritingHistory` 行だけを返す。`usage-log` のような「現状との差分」「履歴ギャップ」の合成は行わない（ページ境界で欠けないようにするため）。

## GET `/api/external/workspaces/usage-activity`

`source` 配下の全 Workspace を走査し、テキスト追加量・グラフ追加イベントがあった保存を時系列の **ポイント** にまとめる。既定 `source` は `sos-research`。

### クエリパラメータ

| パラメータ | 必須 | 説明 |
| ---------- | ---- | ---- |
| `source`   | 任意 | 未指定時 `sos-research` |

### レスポンス

```json
{
  "truncated": false,
  "points": [
    {
      "at": "2026-08-31T12:30:00.000Z",
      "slug": "article-42",
      "title": "記事タイトル",
      "manual": 0,
      "sketch": 1,
      "image": 0,
      "promoted": 0,
      "llm": 0,
      "unknown": 0,
      "textAdded": 120
    }
  ]
}
```

各 `manual` / `sketch` / `image` / `promoted` / `llm` / `unknown` は、その保存で **追加された** グラフ要素の件数（`graphEvents` の `change === "added"` または `promoted`）。

`changedBy` はプライバシー上まとめて匿名（内部 ID `activity`）。

## GET / POST `/api/external/workspaces/curation-history`

変更説明が **`グラフ整備` で始まる** 履歴だけを、SOS 研究用 `source` に限定して列挙・取り消す。

| 固定 `sources` | 用途 |
| -------------- | ---- |
| `sos-research` | 研究記事 Workspace |
| `sos-research-concept` | 概念 Workspace |

### GET

`{ "histories": [ CurationHistoryItem, ... ] }`（最大 80 件、`take` はサービス層で 1〜200 にクランプ可能）。各項目に `graphSummary`・`latestHistoryId`（当 Workspace の最新保存）を含む。

### POST 取り消し

```json
{ "historyIds": ["clhist...", "clhist2..."] }
```

- 対象は整備履歴のみ。それ以外は `409`（`整備以外の履歴は取り消せません`）。
- 指定 ID は **いずれも各 Workspace の最新履歴であること**（その後に別保存があると `409`）。
- 複数 ID は Workspace ごとにまとめ、最も古い整備行の `previousGraph` へ巻き戻す（concept redirect は `splitConceptRedirectSnapshot` で復元）。

成功: `{ "undone": 2 }`

## 外部 Google Drive API

認証ユーザーの **個人 OAuth 連携**（TopicSpace リポジトリ UI と同じトークン）を使う。未連携は `409` と `connected: false`。

| パス | 説明 |
| ---- | ---- |
| `GET /api/external/drive/browse` | `within`（ルートフォルダ ID）必須。`folderId` 未指定時は `within` の直下を一覧。`fileId` 指定時はそのファイルが `within` 配下か `{ connected, inside }` のみ |
| `GET /api/external/drive/files?folderId=` | 画像 MIME のみ。サブフォルダ 1 段まで再帰（`listDriveImageFilesInFolder`） |
| `GET /api/external/drive/files/{fileId}/content` | 画像バイナリ（`Content-Type` は Drive の MIME、`Cache-Control: private, max-age=3600`） |

`browse` のフォルダ外指定は `404`。画像以外の content 取得は `400`。

Drive 連携手順の背景は [TopicSpace Google Drive 同期](./topic-space-drive-sync.md) を参照。

## 関連ファイル

- `src/app/api/external/me/route.ts`
- `src/app/api/external/workspaces/route.ts`
- `src/app/api/external/workspaces/history/route.ts`
- `src/app/api/external/workspaces/usage-log/route.ts`
- `src/app/api/external/workspaces/usage-log-all/route.ts`
- `src/app/api/external/workspaces/usage-activity/route.ts`
- `src/app/api/external/workspaces/curation-history/route.ts`
- `src/app/api/external/workspaces/collaborators/route.ts`
- `src/app/api/external/drive/browse/route.ts`
- `src/app/api/external/drive/files/route.ts`
- `src/app/api/external/drive/files/[fileId]/content/route.ts`
- `src/server/services/workspace/external-workspace.ts` — upsert・利用ログ・整備取り消し
- `src/server/services/workspace/usage-log-entries.ts` — 合成利用ログエントリ
- `src/server/services/workspace/workspace-graph-history.ts` — `graphEvents` / `origin`
- `src/server/services/workspace/writing-history.ts` — 履歴スロットル・プレビュー
- `src/server/services/workspace/resolve-external-auth.ts` — 認証解決
- `src/server/api/routers/workspace.ts` — tRPC `upsertBySource` 等
- `src/app/_components/curators-writing-workspace/writing-history-modal.tsx` — GUI 履歴 UI
- `prisma/schema.prisma` — `Workspace`, `WritingHistory` モデル

## 関連ドキュメント

- [MCP 認証](./mcp-authentication.md) — トークン発行・OAuth リダイレクト
- [執筆体験とデータの関係](./concept-writing-experience.md) — Workspace 本文とグラフ・ストーリーの概念
- [データ連携の概念](./concept-writing-data-linkage.md) — TipTap `content` と知識グラフの連携
- [TopicSpace 公開 REST API](./topic-space-public-rest-api.md) — グラフ JSON 取得（認証不要・別統合面）
