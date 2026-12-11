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
| `GET`    | `/api/external/workspaces/history`       | 執筆履歴一覧                              |
| `POST`   | `/api/external/workspaces/history`       | 履歴から本文を復元                        |
| `DELETE` | `/api/external/workspaces`               | `source` + `sourceKey` で論理削除           |
| `POST`   | `/api/external/workspaces/collaborators` | **所有者のみ** collaborator 追加            |
| `GET`    | `/api/external/workspaces/usage-log`     | 執筆利用ログ（1 Workspace、合成行含む）     |
| `GET`    | `/api/external/workspaces/usage-log-all` | 複数 `source` 横断ログ（カーソルページング） |
| `GET`    | `/api/external/workspaces/usage-activity` | アクティビティ集計（SOS ダッシュボード向け） |
| `GET`    | `/api/external/workspaces/curation-history` | グラフ整備履歴一覧（SOS ソース限定）      |
| `POST`   | `/api/external/workspaces/curation-history` | 整備履歴の一括取り消し                    |
| `GET`    | `/api/external/drive/browse`             | Drive フォルダの 1 階層一覧・パス検証       |
| `GET`    | `/api/external/drive/files`              | フォルダ内画像一覧（1 階層＋直下サブフォルダ） |
| `GET`    | `/api/external/drive/files/{fileId}/content` | 画像バイナリ（`image/*` のみ）          |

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

`source` と `sourceKey` で Workspace を **論理削除**（`isDeleted: true`）。既に削除済みでも `200 { "ok": true }`。

### クエリパラメータ

| パラメータ  | 必須 | 説明           |
| ----------- | ---- | -------------- |
| `source`    | はい | 外部アプリ識別子 |
| `sourceKey` | はい | アプリ内一意キー |

該当 Workspace が無いときは `404`。同一キーで `PUT` すると復活する（上記「識別子」参照）。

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

## GET `/api/external/workspaces/usage-log`

外部ダッシュボード（SOS 等）向けに、執筆履歴を **テキスト差分 + グラフイベント** の形で返す。`GET .../history` より分析向け（プレビュー・`graphDiff` は無い）。

### クエリパラメータ

| パラメータ    | 必須 | 説明 |
| ------------- | ---- | ---- |
| `workspaceId` | はい | Workspace ID |
| `take`        | 任意 | 取得件数（既定 **500**、最大 **500**） |
| `historyId`   | 任意 | 指定時は `{ currentGraph }` のみ返す（下記） |

### 合成行（単一 Workspace のみ）

DB の `WritingHistory` 行に加え、次の **合成 ID** を挿入する（新しい順）:

| `id` | 意味 |
| ---- | ---- |
| `unrecorded:workspace` | 最後の履歴から現在の Workspace 保存までの差分（`changeDescription`: 「いまの保存にあって、直前の履歴に無い変更です」） |
| `unrecorded:{olderId}:{newerId}` | 隣接する 2 履歴の間に残っていた差分（「履歴の間隔に残っていた変更です」） |

`historyId` に上記 ID を渡すと、その時点のライブグラフ JSON を返す。通常の履歴 ID では `currentGraph` を返す。

### レスポンス（一覧）

```json
{
  "truncated": false,
  "histories": [
    {
      "id": "clhist...",
      "workspaceId": "clxxx...",
      "changeDescription": "内容を更新しました",
      "previousText": "…",
      "currentText": "…",
      "graphEvents": [
        {
          "kind": "node",
          "change": "added",
          "origin": "image",
          "id": "n1",
          "name": "作品写真",
          "label": "Work"
        }
      ],
      "createdAt": "2026-08-31T12:30:00.000Z",
      "changedBy": { "id": "...", "name": "...", "image": "..." }
    }
  ]
}
```

`graphEvents` の `origin` は `sketch` | `manual` | `llm` | `image` | `unknown`。`change` は `added` | `removed` | `updated` | `promoted` | `property`。

## GET `/api/external/workspaces/usage-log-all`

複数 `source` にまたがる **記録済み `WritingHistory` 行だけ** を時系列で返す（合成行は含めない。ページ境界の欠落を防ぐため）。

### クエリパラメータ

| パラメータ         | 必須 | 説明 |
| ------------------ | ---- | ---- |
| `sources`          | はい | カンマ区切り（例: `sos-research,sos-research-concept`） |
| `take`             | 任意 | 既定 **2000**、最大 **5000** |
| `beforeCreatedAt`  | 任意 | 次ページ用カーソル（`beforeId` とセット） |
| `beforeId`         | 任意 | 直前ページ最後の行の `id` |

`truncated: true` のとき `nextBefore` に `{ createdAt, id }` が入る。次ページは `beforeCreatedAt` / `beforeId` にその値を渡す。

各行は `usage-log` と同形に加え `source` / `sourceKey` / `title`（Workspace 名）を含む。

## GET `/api/external/workspaces/usage-activity`

指定 `source` の全 Workspace について、`usage-log` と同じ合成ロジックでイベントを集計し、**追加系の活動だけ** を時系列ポイントにする。

### クエリパラメータ

| パラメータ | 必須 | 説明 |
| ---------- | ---- | ---- |
| `source`   | 任意 | 未指定時は **`sos-research`** |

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
      "image": 2,
      "promoted": 0,
      "llm": 0,
      "unknown": 0,
      "textAdded": 120
    }
  ]
}
```

ノード・エッジの **追加** と、下書きの **promoted**（本文根拠付き化）だけをカウント。削除・更新は含めない。テキストは `currentText.length - previousText.length` の正の差分。

## GET / POST `/api/external/workspaces/curation-history`

`changeDescription` が **`グラフ整備` で始まる** 履歴だけを対象とする。対象 Workspace の `source` は API 内で **`sos-research`** と **`sos-research-concept`** に固定。

### GET

クエリ無し。既定 **80** 件（サービス層で最大 200）。

```json
{
  "histories": [
    {
      "id": "clhist...",
      "workspaceId": "clxxx...",
      "source": "sos-research",
      "sourceKey": "article-42",
      "title": "記事タイトル",
      "changeDescription": "グラフ整備: 重複ノードを統合",
      "graphSummary": "+0ノード · −2ノード",
      "createdAt": "2026-08-31T12:30:00.000Z",
      "changedByName": "Curator",
      "latestHistoryId": "clhist-newest...",
      "latestChangeDescription": "内容を更新しました"
    }
  ]
}
```

### POST（取り消し）

```json
{ "historyIds": ["clhist...", "clhist2..."] }
```

- 指定 ID はすべて整備履歴であること
- 各 Workspace で、取り消す行が **最新履歴** でないと `409`（「このあとに別の保存があるため、まとめては戻せません」）
- 成功: `{ "undone": 2 }`。グラフは当該履歴の `previousGraph` へ戻し、`conceptRedirect` があれば空グラフにしないよう復元

## 外部 Google Drive API

認証ユーザーの **Google Drive OAuth 連携**（TopicSpace リポジトリ画面と同じトークン）が前提。未連携は `409` と `connected: false`。

### GET `/api/external/drive/browse`

ルート `within` の **直下 1 階層**だけ列挙（再帰しない）。

| パラメータ | 必須 | 説明 |
| ---------- | ---- | ---- |
| `within`   | はい | 許可ルートフォルダ ID |
| `folderId` | 任意 | 列挙対象（未指定なら `within`） |
| `fileId`   | 任意 | 指定時は `{ connected, inside }` のみ（パス検証） |

`folderId` が `within` の外なら `404`。成功時: `{ connected: true, folderId, files[], folders[] }`。画像は `mimeType` が `image/*` のファイル。

### GET `/api/external/drive/files`

| パラメータ | 必須 | 説明 |
| ---------- | ---- | ---- |
| `folderId` | はい | フォルダ ID |

**直下の画像**と、**直下サブフォルダ内の画像**（各サブフォルダ 1 階層）を返す。`browse` より広く、ツリー全体は走査しない。

### GET `/api/external/drive/files/{fileId}/content`

画像バイナリを `Content-Type: image/...` で返す。非画像は `400`。`Cache-Control: private, max-age=3600`。

## 執筆履歴の記録ルール

`content` または `curatorialContext`（ライブグラフ）の更新時、`recordWritingHistoryIfNeeded` が呼ばれる（`recordHistory: false` で無効化可能）。`forceHistory: true` のときは 30 秒スロットルを無視する。

```mermaid
flowchart TD
    A[content またはグラフ更新] --> B{本文とグラフが<br/>前回と同一?}
    B -->|はい| Z[記録しない]
    B -->|いいえ| C{force または<br/>前回から 30 秒以上?}
    C -->|はい| D[WritingHistory 作成<br/>本文とライブグラフのスナップショット]
    C -->|いいえ| Z
```

- **スロットル**: 直近 `WritingHistory.createdAt` から **30 秒未満**の変更は行を追加しない（`DEFAULT_WRITING_HISTORY_INTERVAL_MS`）。差分を既存行へマージはしない。`force` のときは間隔を見ない
- **同一判定（本文）**: JSON 文字列一致、または TipTap プレーンテキスト一致（`blockId` 等の属性差は無視）
- **同一判定（グラフ）**: `updatedAt` と `sosRedirectTo` を除いたライブグラフ JSON 一致（`liveGraphsEqual`）
- **保存内容**: `previousContent` / `currentContent` に加え `previousGraph` / `currentGraph`
- **強制記録**: upsert の新規作成と履歴復元は `force: true`。更新時は呼び出し側が `forceHistory: true` を渡したときだけスロットルを無視する。抽出完了専用の force 経路は無い
- GUI の執筆履歴モーダル（`WritingHistoryModal`）も同じ `writingHistory` テーブルを参照
- tRPC のフィールド定義と GUI 制約は [執筆ワークスペース API — 執筆履歴](./workspace-router-api.md#執筆履歴)

## tRPC 相当

ブラウザ内の ArsTraverse UI は tRPC `workspace` ルーターを使う。履歴・利用ログ・整備・Drive と tRPC の対応（tRPC が無いエンドポイントを含む）は [執筆ワークスペース API — 執筆履歴と外部 REST](./workspace-router-api.md#執筆履歴と外部-rest)。実装は `external-workspace.ts` を共有する。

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

# 論理削除
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/workspaces?source=sos&sourceKey=article-42"

# 利用ログ（1 Workspace）
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/workspaces/usage-log?workspaceId=WORKSPACE_ID&take=100"

# 横断ログ（2 ページ目）
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/workspaces/usage-log-all?sources=sos-research,sos-research-concept&take=2000&beforeCreatedAt=2026-08-30T00:00:00.000Z&beforeId=HISTORY_ID"

# Drive フォルダ 1 階層
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/external/drive/browse?within=ROOT_FOLDER_ID&folderId=SUB_FOLDER_ID"
```

### Web アプリ OAuth 連携（概要）

1. ArsTraverse `.env` に `EXTERNAL_OAUTH_REDIRECT_URIS` を設定
2. ユーザーを `/mcp/authorize?client=...&redirect_uri=...&state=...` にリダイレクト
3. Google ログイン → 「アクセスを許可」
4. `redirect_uri?token=...&expires_at=...&state=...` でトークンを受け取る。この経路では無期限トークンは発行しない
5. 以降、上記 REST を `Authorization: Bearer` で呼び出す

## 関連ファイル

- `src/app/api/external/me/route.ts`
- `src/app/api/external/workspaces/route.ts`
- `src/app/api/external/workspaces/history/route.ts`
- `src/app/api/external/workspaces/collaborators/route.ts`
- `src/app/api/external/workspaces/usage-log/route.ts`
- `src/app/api/external/workspaces/usage-log-all/route.ts`
- `src/app/api/external/workspaces/usage-activity/route.ts`
- `src/app/api/external/workspaces/curation-history/route.ts`
- `src/app/api/external/drive/browse/route.ts`
- `src/app/api/external/drive/files/route.ts`
- `src/app/api/external/drive/files/[fileId]/content/route.ts`
- `src/server/services/workspace/external-workspace.ts` — upsert・履歴・collaborator・利用ログ・整備取り消し
- `src/server/services/workspace/usage-log-entries.ts` — 合成履歴 ID
- `src/server/services/workspace/usage-activity.ts` — アクティビティ集計
- `src/server/lib/google-drive/list-images.ts` — Drive 一覧
- `src/server/services/workspace/writing-history.ts` — 履歴スロットル・プレビュー
- `src/server/services/workspace/workspace-graph-history.ts` — liveGraph の読み書き、`updatedAt` / `sosRedirectTo` を除く同一判定、`graphDiff` / `graphEvents`
- `src/server/services/workspace/resolve-external-auth.ts` — 認証解決
- `src/server/api/routers/workspace.ts` — tRPC `upsertBySource` 等
- `src/app/_components/curators-writing-workspace/writing-history-modal.tsx` — GUI 履歴 UI
- `prisma/schema.prisma` — `Workspace`, `WritingHistory` モデル

## 関連ドキュメント

- [MCP 認証](./mcp-authentication.md) — トークン発行・OAuth リダイレクト
- [執筆体験とデータの関係](./concept-writing-experience.md) — Workspace 本文とグラフ・ストーリーの概念
- [データ連携の概念](./concept-writing-data-linkage.md) — TipTap `content` と知識グラフの連携
- [TopicSpace 公開 REST API](./topic-space-public-rest-api.md) — グラフ JSON 取得（認証不要・別統合面）
