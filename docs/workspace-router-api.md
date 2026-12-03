# 執筆ワークスペース API（workspaceRouter）

キュレーター執筆ワークスペースの CRUD、共同編集、LLM テキスト補完、公開ビュー、公開ノード検索を提供する tRPC ルーター。

執筆体験とデータの概念関係は [執筆体験とデータの関係（概念図）](./concept-writing-experience.md) / [データ連携の概念](./concept-writing-data-linkage.md) を参照。注釈 CRUD は [注釈コラボレーション API](./annotation-collaboration-api.md) が対象（エッジ注釈の取得のみ本ルーター）。

外部アプリ（SOS 等）向け HTTP は [外部 Workspace REST API](./external-workspace-api.md)。tRPC との対応は [執筆履歴と外部 REST](#執筆履歴と外部-rest)。

## データモデル

`prisma/schema.prisma` の `Workspace`:

| フィールド | 説明 |
|------------|------|
| `content` | Tiptap JSON（執筆本文） |
| `status` | `WorkspaceStatus`: `DRAFT` / `PUBLISHED` |
| `curatorialContext` | キュレトリアル文脈（`stance`, `extractionRules`, `negativeArchive` 等） |
| `referencedTopicSpaces` | 参照 TopicSpace（グラフソース） |
| `collaborators` | 共同編集者 |
| `story` | 1 対 1 の `Story`（メタグラフ） |
| `isDeleted` | 論理削除 |
| `source` / `sourceKey` | 外部アプリ連携の一意キー（`@@unique([source, sourceKey])`）。`upsertBySource` と外部 REST が使う |
| `writingHistory` | 本文とライブグラフのスナップショット列（`WritingHistory`） |

### WritingHistory（執筆履歴）

`workspace.update` / `upsertBySource` / 外部 REST の PUT で本文またはライブグラフが変わったときに積む。記録条件は [執筆履歴](#執筆履歴)、REST 側のスロットルは [外部 Workspace REST API](./external-workspace-api.md#執筆履歴の記録ルール)。

| フィールド | 説明 |
|------------|------|
| `previousContent` / `currentContent` | 変更前後の Tiptap JSON |
| `previousGraph` / `currentGraph` | 変更前後のライブグラフ（`curatorialContext` から取り出した JSON） |
| `changeDescription` | 人間可読な変更理由。省略時は `defaultWritingHistoryDescription`（「内容を更新しました」／「グラフを更新しました」／「本文とグラフを更新しました」） |
| `changedBy` | 変更ユーザー |

### curatorialContext 内の liveGraph

参照 TopicSpace の `graphDocument` とは別の、執筆中の部分グラフ。`readLiveGraphFromCuratorialContext` の解決順:

| 配置 | 優先 |
|------|------|
| `curatorialContext.sosWriting.liveGraph` | キーが存在するとき最優先（値が `null` でもここで確定） |
| `curatorialContext.sosConcept.liveGraph` | 上記が無いとき |
| `curatorialContext.liveGraph` | どちらも無いとき |

同一判定（`liveGraphsEqual`）は `updatedAt` と `sosRedirectTo` を除いた JSON 比較。復元時は `withLiveGraphInCuratorialContext` が同じネストに書き戻す。

## アクセス制御

| 操作 | 所有者 | 共同編集者 | 未認証 |
|------|--------|------------|--------|
| CRUD（`create` 除く共同編集者追加/削除） | ○ | ○（更新・閲覧） | × |
| `addCollaborator` / `removeCollaborator` / `delete` | ○ のみ | × | × |
| `getPublishedById` / `getPublishedWithStory` | — | — | ○ |
| `searchPublishedNodes` | ○（要ログイン） | ○ | × |

## 処理フロー（ライフサイクル）

```mermaid
flowchart LR
    A[create / createEmpty] --> B[DRAFT]
    B --> C[update: content / referencedTopicSpaces]
    C --> D[publish]
    D --> E[PUBLISHED]
    E --> F[getPublishedById / getPublishedWithStory]
    B --> G[delete: isDeleted=true]
```

## 手続き一覧

### CRUD・一覧

| 手続き | 認証 | 入力 | 説明 |
|--------|------|------|------|
| `create` | 要 | `name`, `description?`, `referencedTopicSpaceIds?`, `tags?` | 新規ワークスペース（`DRAFT`）。参照 TopicSpace のグラフを include |
| `createEmpty` | 要 | `{}` | ロケール別デフォルト名・空 Tiptap テンプレートで即作成 |
| `getById` | 要 | `{ id }` | 所有者または共同編集者のみ。`graphDocument` をフラット結合して返す |
| `getListBySession` | 要 | — | セッションユーザーがアクセス可能な一覧（最小 include） |
| `getMyWorkspaces` | 要 | — | タグ・共同編集者・履歴件数付き、`updatedAt` 降順 |
| `update` | 要 | `id` + 部分更新 | `content`, `status`, `referencedTopicSpaceIds`, `curatorialContext` 等。`content` または `curatorialContext` を渡すと [執筆履歴](#執筆履歴) の記録を試みる |
| `upsertBySource` | 要 | `source`, `sourceKey`, 部分更新 | `(source, sourceKey)` で作成・更新・論理削除の復活。REST `PUT /api/external/workspaces` と同じ `upsertWorkspaceBySource` |
| `delete` | 要 | `{ id }` | **所有者のみ**。論理削除 |

`getById` の `graphDocument` は参照 TopicSpace 全ノード・エッジを `sourceId`/`targetId` 形式で結合する（`formGraphDataForFrontend` 未使用）。

### upsertBySource（外部同期）

| 入力 | 説明 |
|------|------|
| `source` / `sourceKey` | 必須。DB の `@@unique([source, sourceKey])` |
| `name?` / `description?` / `content?` / `curatorialContext?` / `status?` | 部分更新。新規時の `name` 省略は `sourceKey`、`status` 省略は `DRAFT` |
| `recordHistory?` | `false` で履歴を書かない。省略時は記録する |
| `forceHistory?` | `true` で 30 秒スロットルを無視（更新時のみ。新規作成は常に `force: true`） |
| `changeDescription?` | 履歴の説明。新規で省略すると「執筆を作成しました」 |

論理削除済みの同一キーは `isDeleted: false` に戻して返す。この復活パスは執筆履歴を書かない。新規作成だけ、`recordHistory !== false` のとき初回履歴を必ず 1 件残す。

### 共同編集

| 手続き | 制約 |
|--------|------|
| `addCollaborator` | 所有者のみ。`userId` を connect |
| `removeCollaborator` | 所有者のみ。`userId` を disconnect |

### LLM テキスト補完

| 手続き | モデル | 説明 |
|--------|--------|------|
| `textCompletion` | `gpt-4.1-nano`（OpenAI Responses API） | 執筆中テキストの続き生成 |
| `textCompletionWithGraph` | 同上 | クライアント送信の部分グラフをコンテキストに使用 |

#### textCompletion のモード

| `isDeepMode` | 動作 |
|--------------|------|
| `false` | 参照 TopicSpace[0] の `searchEntities` 近傍ノードをプロンプトに埋め込み |
| `true` | 各参照 TopicSpace 向け MCP ツール（`/api/topic-spaces/{id}/mcp`）を Responses API に付与 |

MCP 失敗時は `getTextCompletionFallbackPrompt` で基本補完にフォールバック。戻り値は `baseText` プレフィックスを除去した **追記部分のみ**。

#### textCompletionWithGraph

入力 `subgraph` のリレーションを `(label:name)-[type]->` 行に変換。リレーションが空ならノード名のみ列挙。

### 注釈（エッジ）

| 手続き | 説明 |
|--------|------|
| `getWorkspaceEdgeAnnotations` | ワークスペース参照 TopicSpace 内のエッジに紐づく注釈一覧（子注釈・履歴含む） |

ノード注釈は `annotationRouter` を使用。

### 公開

| 手続き | 認証 | 説明 |
|--------|------|------|
| `publish` | 要 | `status` → `PUBLISHED`（所有者または共同編集者） |
| `getPublishedById` | 不要 | 公開済みのみ。`graphDocument` は `formGraphDataForFrontend` 適用 |
| `getPublishedWithStory` | 不要 | 上記 + 未削除 `story` があれば `metaGraphData`（`convertFromDatabase`） |
| `searchPublishedNodes` | 要 | 公開ワークスペースが参照する TopicSpace 内ノードを名前部分一致検索 |

#### searchPublishedNodes

| 入力 | 説明 |
|------|------|
| `query` | 必須。`name` の case-insensitive `contains` |
| `workspaceId?` | 指定時はその公開 WS のみ |
| `limit` | 1–100、デフォルト 20 |

戻り値 `PublishedNodeMatch[]`: `nodeId`, `name`, `label`, `workspaceId`, `workspaceName`, `topicSpaceId`, `topicSpaceName`, `sourceType: "workspace"`。

フィールドリサーチの OCR マッチングは `scanRouter` 側（[フィールドリサーチ](./field-research-scan-flow.md)）が別経路。

## 執筆履歴

GUI（`WritingHistoryModal`）と外部 REST / `upsertBySource` は同じ `WritingHistory` テーブルと `listWritingHistory` / `restoreWritingHistory` を共有する。

### 記録タイミング

行が追加されるのは、本文またはライブグラフが前回と異なり、かつ（`force` でない限り）直近履歴から 30 秒以上経っているとき。`curatorialContext` を渡しただけでは記録されない。スタンスなどグラフ以外のフィールドだけの変更は履歴に残らない。

| 経路 | トリガ |
|------|--------|
| `workspace.update` | `content` または `curatorialContext` が入力に含まれるとき `recordWritingHistoryIfNeeded` を呼ぶ。`force` は付けない。説明文は自動 |
| `upsertBySource` / 外部 REST PUT | 更新時。`recordHistory: false` でスキップ、`forceHistory: true` でスロットル無視。概念リダイレクト（`sosRedirectTo`）だけが変わった場合も `contextChanged` で記録する |
| `restoreWritingHistory` | 適用前に、現在の状態を `force: true`・説明「履歴から復元しました」で残す |

スロットル・本文の同一判定は [外部 Workspace REST API — 執筆履歴の記録ルール](./external-workspace-api.md#執筆履歴の記録ルール)。グラフの同一判定は `updatedAt` と `sosRedirectTo` を除く。

### 手続き

どちらも `protectedProcedure`。サービス層は未削除の Workspace が存在することだけを確認し、所有者・共同編集者の照合はしない。

| 手続き | 種別 | 入力 | 戻り値 |
|--------|------|------|--------|
| `getWritingHistory` | query | `workspaceId`, `take?`（整数 1–100、省略時 50） | `ExternalWritingHistoryDto[]`（`createdAt` 降順） |
| `restoreWritingHistory` | mutation | `workspaceId`, `historyId` | 復元後の `ExternalWorkspaceDto`（`content` と `curatorialContext`） |

`getWritingHistory` の各要素:

| フィールド | 説明 |
|------------|------|
| `preview` / `previousPreview` | 変更後 / 前の本文プレビュー（最大 160 文字、`tiptapPlainTextPreview`） |
| `previousText` / `currentText` | 段落改行を残した全文 |
| `hasGraph` | その版の解決済みライブグラフがあるか。`currentGraph` が空の古い行は前後の履歴から補うことがある |
| `graphSummary` | 差分の一行要約（区切りは ` · `。例: `+2ノード · −1関係`）。グラフが無い、または差分が無いときは空文字 |
| `graphDiff` | `previousGraph` と `currentGraph` の構造化差分。変化が無いとき `null` |
| `changedBy` | `{ id, name, image }` |

### UI の制約

| 項目 | 状態 |
|------|------|
| `WritingHistoryModal` | 日時・変更者名・`changeDescription`・`preview` と復元ボタン。`take` は省略（既定 50） |
| 本文差分・グラフ差分 | `previousText` / `currentText` / `graphSummary` / `graphDiff` は API が返すが、モーダルは表示しない |
| 復元後のエディタ | `onRestored` に渡るのは `content` のみ。執筆画面はそれを即時反映し、同時に `refetch()` する。ライブグラフは refetch 後の `curatorialContext` から読まれる |

### 執筆履歴と外部 REST

| 用途 | tRPC（本ルーター） | 外部 REST |
|------|-------------------|-----------|
| `(source, sourceKey)` で作成・更新 | `upsertBySource` | `PUT /api/external/workspaces` |
| 論理削除 | —（`delete` は id 指定・所有者のみ） | `DELETE /api/external/workspaces` |
| 履歴一覧（プレビュー・`graphDiff`） | `getWritingHistory` | `GET /api/external/workspaces/history` |
| 履歴から復元 | `restoreWritingHistory` | `POST /api/external/workspaces/history` |
| 利用ログ・イベント列 | — | `GET /api/external/workspaces/usage-log` |
| 複数ソース横断エクスポート | — | `GET /api/external/workspaces/usage-log-all` |
| 活動ダッシュボード | — | `GET /api/external/workspaces/usage-activity` |
| グラフ整備の一覧・巻き戻し | — | `GET` / `POST /api/external/workspaces/curation-history` |
| 共同編集者追加 | `addCollaborator`（`userId`） | `POST .../collaborators`（`userEmail` を解決） |
| Drive 画像ブラウズ | — | `GET /api/external/drive/*` |

利用ログ・整備・Drive のクエリと既定値は [外部 Workspace REST API](./external-workspace-api.md)。

## UI エントリポイント

| 画面 | パス | 主な手続き |
|------|------|------------|
| ワークスペース一覧 | `/[locale]/workspaces` | `getMyWorkspaces` |
| 新規作成 | `/[locale]/workspaces/new` | `create` |
| 執筆エディタ | `/[locale]/workspaces/[id]` | `getById`, `update` |
| 執筆履歴モーダル | 執筆 UI | `getWritingHistory`, `restoreWritingHistory` |
| レイアウト編集 | `/[locale]/workspaces/[id]/layout-edit` | `getById` |
| 印刷プレビュー | `/[locale]/workspaces/[id]/print-preview` | `getById` + ブラウザ `window.print()` |
| 公開モーダル | 執筆 UI | `publish` |
| テキスト補完 | Tiptap `use-text-completion` | `textCompletion`, `textCompletionWithGraph` |
| オンボーディング | 初回フロー | `createEmpty` |

### 印刷・PDF

- UI: `PrintPreviewContent` + `PdfExportButton`（`publish-workspace-modal` から `/print-preview` へリンク）
- ブラウザ印刷: `@page` CSS を動的注入して `window.print()`
- サーバー PDF: [印刷 PDF API](./print-router-api.md)（`print.generatePdf`）。`PdfExportButton` のダウンロード処理とボタンはコメントアウトされ、表示中のボタンは `window.print()` のみ

## エラーケース

| 状況 | 挙動 |
|------|------|
| 未存在 / アクセス拒否 | `workspace.notFoundOrDenied`（i18n）または `"Workspace not found or access denied"` |
| 公開 WS 未存在 | `workspace.publishedNotFound` |
| エッジが参照 TS に属さない | `workspace.edgeNotReferenced` |

## 関連ファイル

- `src/server/api/routers/workspace.ts` — tRPC ルーター（19 手続き。コメントアウトされた `extractGraphFromWorkspace` は含まない）
- `src/server/services/workspace/writing-history.ts` — 履歴記録・30 秒スロットル・TipTap プレーンテキスト
- `src/server/services/workspace/workspace-graph-history.ts` — liveGraph の読み書き・同一判定・`graphDiff`
- `src/server/services/workspace/external-workspace.ts` — `listWritingHistory` / `restoreWritingHistory` / `upsertWorkspaceBySource`
- `src/server/services/workspace/search-published-nodes.service.ts` — 公開ノード検索
- `src/server/lib/i18n/prompts/workspace.ts` — テキスト補完プロンプト
- `src/app/_constants/workspace-default-content.ts` — 空ワークスペース Tiptap テンプレート
- `src/app/_components/curators-writing-workspace/` — 執筆 UI
- `src/app/_components/curators-writing-workspace/writing-history-modal.tsx` — 執筆履歴 UI

## 関連ドキュメント

- [執筆体験とデータの関係](./concept-writing-experience.md)
- [テキストからストーリー生成](./story-generation-text-mode-flow.md)
- [TopicSpace グラフ拡張](./topic-space-graph-extension.md) — 執筆中の追加 KG 抽出
- [公開記事のストーリーテリングと URL クエリ](./storytelling-public-viewer-and-urls.md)
- [注釈コラボレーション API](./annotation-collaboration-api.md)
- [外部 Workspace REST API](./external-workspace-api.md) — MCP トークンと履歴 REST
- [印刷 PDF API](./print-router-api.md)
