# 印刷 PDF API（printRouter）

ワークスペースの印刷専用ページをヘッドレス Chromium（Puppeteer）で開き、サーバー側で PDF を返す tRPC ルーター。`src/server/api/root.ts` の `print` に登録される。

ブラウザの `window.print()` とは別経路。画面側の説明は [執筆ワークスペース API — 印刷・PDF](./workspace-router-api.md#印刷pdf)。

## 手続き一覧

| 手続き | 種別 | 認証 | 説明 |
|--------|------|------|------|
| `print.generatePdf` | mutation | 要（`protectedProcedure`） | レイアウト設定付きで PDF の `Buffer` を返す |

## print.generatePdf

### 入力

```typescript
{
  workspaceId: string,
  layoutSettings: PrintLayoutSettings,
}
```

`PrintLayoutSettingsSchema` は `src/server/api/routers/print.ts` 内（export されていない）。オブジェクトは `.passthrough()` で、スキーマ外のキーも落とさない。

| フィールド | 説明 |
|------------|------|
| `pageSize` | `mode`: `template` または `custom`。テンプレートは `A4` `A3` `A2` `A1` `A0` `B4` `B3` `B2` `B1`。`orientation` は `portrait` / `landscape` |
| `pageSize`（custom） | `customWidth` / `customHeight` / `unit`（`mm` / `cm` / `inch`）。省略時は幅 `1116`、高さ `800`、単位 `mm` |
| `margins` | `top` / `right` / `bottom` / `left`。`page.pdf` では単位を付けず mm として渡す |
| `fontSize` | 任意の数値。キーは `workspaceTitle` / `sectionTitle` / `title` / `body` / `graph` など（このオブジェクトも passthrough） |
| `graphSize` | `width` / `height` / `autoFit` |
| `colorMode` | `color` / `grayscale` |
| `metaGraphDisplay` | `none` / `story` / `all` |
| `detailedGraphDisplay?` | `all` / `story` |
| `textOverlayDisplay?` | `none` / `show` |
| `layoutOrientation?` | `vertical` / `horizontal` |
| `showEdgeLabels?` / `edgeColor?` | 詳細グラフの線 |
| `workspaceTitleDisplay?` / `workspaceTitlePosition?` / `workspaceTitleSize?` / `sectionSizes?` | タイトルとセクションの配置 |
| `pdfFilename?` | クライアントが保存名に使う想定。サーバーの PDF 生成では未使用 |

### 処理フロー

```mermaid
sequenceDiagram
    participant Client as クライアント
    participant TRPC as print.generatePdf
    participant PP as Puppeteer
    participant Page as /print-preview/print

    Client->>TRPC: workspaceId, layoutSettings
    TRPC->>TRPC: 所有者または共同編集者か確認
    TRPC->>PP: launch（headless, --no-sandbox 等）
    PP->>PP: リクエストの Cookie をセット
    PP->>Page: GET ?settings=JSON
    Page-->>PP: networkidle0 のあと 2 秒
    PP->>PP: page.pdf（余白 mm, printBackground）
    PP-->>TRPC: Buffer
    TRPC-->>Client: PDF
```

| 項目 | 値 |
|------|-----|
| レンダリング URL | `{NEXT_PUBLIC_BASE_URL \|\| NEXTAUTH_URL \|\| "http://localhost:3000"}/workspaces/{id}/print-preview/print?settings={encodeURIComponent(JSON)}` |
| ロケール | URL にロケール接頭辞は付けない。`localePrefix: "as-needed"` かつ既定 `ja` なので、既定ロケールのパスと一致する |
| 認証 | tRPC リクエストの `Cookie` を Puppeteer の `page.setCookie` に転送。失敗したクッキーは警告して続行 |
| タイムアウト | `page.goto` は `waitUntil: "networkidle0"`、`timeout: 30000`。その後 2000 ms 待つ |
| 起動引数 | `--no-sandbox`, `--disable-setuid-sandbox`, `--disable-dev-shm-usage`, `--disable-accelerated-2d-canvas`, `--no-first-run`, `--no-zygote`, `--disable-gpu` |
| 権限 | セッションユーザーが所有者または `collaborators` に含まれること。行が無い、または権限が無いときは `NOT_FOUND`（`"Workspace not found or access denied"`）。`isDeleted` は見ない |
| 失敗 | `INTERNAL_SERVER_ERROR`。メッセージは i18n ではなく固定の日本語（タイムアウト、ナビゲーション失敗）か、それ以外は `Error.message` |
| 戻り値 | Puppeteer の PDF `Buffer` |

### 運用上の注意

| トピック | 内容 |
|----------|------|
| UI | `pdf-export-button.tsx` の `handleDownload` とダウンロードボタンはコメントアウト。表示されるボタンは `window.print()`。`generatePdf` の mutation フックは残っているが呼ばれない |
| 到達性 | `NEXT_PUBLIC_BASE_URL`（無ければ `NEXTAUTH_URL`）が Puppeteer から開けないと、タイムアウトかナビゲーション失敗になる |
| Chromium | デプロイ環境で Puppeteer が Chromium を起動できる必要がある |

## 関連ファイル

- `src/server/api/routers/print.ts` — ルーター本体
- `src/app/[locale]/workspaces/[id]/print-preview/print/page.tsx` — Puppeteer が開く印刷専用ページ
- `src/app/[locale]/workspaces/[id]/print-preview/page.tsx` — プレビュー画面
- `src/app/_components/print-preview/pdf-export-button.tsx` — 印刷ボタン（サーバー PDF のダウンロードは無効）
- `src/app/_components/print-preview/types.ts` — `PAGE_SIZE_TEMPLATES` と `convertUnit`

## 関連ドキュメント

- [執筆ワークスペース API](./workspace-router-api.md)
