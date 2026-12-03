# kgRouter API 索引

`src/server/api/routers/kg.ts` は 3 モジュールを合成した tRPC ルーター `kg` である。`src/server/api/root.ts` で `kg: kgRouter` として登録される。

```typescript
export const kgRouter = createTRPCRouter({
  ...extractionProcedures,
  ...integrationProcedures,
  ...copilotProcedures,
});
```

| モジュール | ファイル | 役割 |
|------------|----------|------|
| 抽出 | `kg-extraction.ts` | LLM によるグラフ抽出、Phase1/2、プレーンテキスト抽出 |
| 統合 | `kg-integration.ts` | TopicSpace への永続化マージ、近傍、ID 取得 |
| コパイロット | `kg-copilot.ts` | 執筆 Workspace のメタグラフ、ストーリー、コミュニティ、レイアウト支援 |

本ページは手続きの一覧だけを載せる。フローは各専用ドキュメントへ委譲する。

## 抽出手続き（`kg-extraction.ts`）

いずれも `publicProcedure`（セッション不要）。

| tRPC | 説明 |
|------|------|
| `kg.extractPhase1` | イテレーティブ抽出の Phase1 |
| `kg.extractPhase2` | Phase1 結果を入力にした Phase2 |
| `kg.finalizeGraph` | 抽出結果の整形 |
| `kg.extractKG` | `fileUrl` からの抽出（`extractMode` / プレーンテキストモードあり） |
| `kg.extractKGFromPlainText` | プレーンテキスト抽出。空文字は空グラフを返す。実装関数 `runExtractKGFromPlainText` を `extract-kg-for-document.service.ts` も使う |
| `kg.analyzeTextStructure` | テキスト構造の解析 |
| `kg.convertToEdgeType` | 自然言語の関係ラベルをスキーマの edge type に変換 |
| `kg.textInspect` | `fileUrl`（PDF またはテキスト）の検査 |

関連:

- [KG バッチ抽出パイプライン](./kg-batched-extraction-pipeline.md) — Phase1/2 のジョブキュー
- [TopicSpace グラフ拡張](./topic-space-graph-extension.md) — UI からの抽出と統合
- [フィールドリサーチ](./field-research-scan-flow.md) — プレーンテキスト抽出の利用側

## 統合・参照手続き（`kg-integration.ts`）

| tRPC | 認証 | 説明 |
|------|------|------|
| `kg.integrateGraph` | 要 | TopicSpace 統合グラフへ fuse して永続化 |
| `kg.getNodesByIds` | 要 | ノード ID 指定のフロント形式取得（`deletedAt: null`） |
| `kg.getRelatedNodes` | 不要 | 指定ノードの 1-hop 近傍と、そのソースリンク・近傍間リンク |

詳細は [KG 統合・近傍取得 API](./kg-integration-api.md)。

## コパイロット手続き（`kg-copilot.ts`）

いずれも `protectedProcedure`。

| tRPC | 説明 |
|------|------|
| `kg.askCopilot` | 執筆中グラフへの自然言語クエリ。mutation で `reply` / `layoutInstruction` / `filteredGraphData` を返す（ストリームではない） |
| `kg.analyzeGraphInsights` | グラフ構造のインサイト要約 |
| `kg.summarizeCommunities` | 呼び出し側が渡したコミュニティ配列の要約。この手続き自体は Louvain を走らせない |
| `kg.generateMetaGraph` | 参照グラフからメタグラフを生成（内部で Louvain） |
| `kg.generateMetaGraphFromText` | Workspace 本文セクションからメタグラフ。内部で `integrateWorkspaceTextGraph` |
| `kg.generateCommunityStory` | コミュニティ単位のナラティブ生成 |
| `kg.annotateStorySegments` | ストーリーセグメントへのノード・エッジ注釈 |
| `kg.regenerateNarrativeFlow` | ナラティブ順の再生成 |
| `kg.classifyEdgeMotion` | エッジのモーション分類 |

関連:

- [テキストからストーリー生成](./story-generation-text-mode-flow.md) — `generateMetaGraphFromText` / `annotateStorySegments`
- [執筆ワークスペース API](./workspace-router-api.md) — Workspace 本文と `curatorialContext`

## REST・ジョブとの関係

| 経路 | kgRouter との対応 |
|------|-------------------|
| `GET /api/cron/kg-extraction` | `processNextKgExtractionJob` がキューの Phase1/Phase2 を処理する。tRPC 手続きは呼ばない。本番は `Authorization: Bearer ${CRON_SECRET}` |
| `extract-kg-for-document.service.ts` | `runExtractKGFromPlainText`（`kg.extractKGFromPlainText` と同じ関数） |
| TopicSpace MCP | 別ルーター（[MCP 認証](./mcp-authentication.md)） |
| `workspace.textCompletionWithGraph` | 執筆補完。deep モードは TopicSpace MCP を使うが、kgRouter ではない |

## 関連ファイル

- `src/server/api/routers/kg.ts` — ルーター合成
- `src/server/api/routers/kg-extraction.ts`
- `src/server/api/routers/kg-integration.ts`
- `src/server/api/routers/kg-copilot.ts`
- `src/server/api/schemas/knowledge-graph.ts` — Zod 入力スキーマ
- `src/app/api/cron/kg-extraction/route.ts` — 抽出 Cron（GET）
- `src/server/services/kg-extraction/process-kg-extraction-job.service.ts`
- `src/server/services/kg-extraction/extract-kg-for-document.service.ts`
