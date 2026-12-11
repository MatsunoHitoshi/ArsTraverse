# Vercel 本番ビルド（メモリ制限）

Vercel の標準ビルダーは **約 8 GB** のメモリ上限がある。本番デプロイで `next build` が **Linting and checking validity of types** の段階で `SIGKILL` される場合、主因は同一プロセス内での **webpack コンパイル + type-aware ESLint + `tsc`** の同時実行である。

## 症状

- ビルドログが型チェック／ESLint 付近で突然終了する
- ローカル（16 GB 以上）では成功するが Vercel だけ失敗する
- `npm run build` をそのまま CI に載せると再現しやすい

## 対策（リポジトリ既定）

| 対策 | 設定場所 | 内容 |
| ---- | -------- | ---- |
| ビルド中の ESLint をスキップ | `next.config.js` → `eslint.ignoreDuringBuilds: true` | `next build` 内の type-aware ESLint を走らせない。品質チェックは **`npm run lint`** で別実行 |
| webpack をワーカーに分離 | `experimental.webpackBuildWorker: true` | カスタム `webpack` があるとワーカーが無効になるため明示有効化。コンパイルヒープが親プロセスに残らない |
| メモリ最適化 | `experimental.webpackMemoryOptimizations: true` | Next 付属の webpack メモリ削減 |
| プロセスあたりヒープ上限 | `package.json` → `build` スクリプト | `NODE_OPTIONS=--max-old-space-size=4096` で 1 プロセスが 8 GB ビルダー全体を食い潰さないようにする |

```mermaid
flowchart LR
  A[next build] --> B[webpack worker<br/>コンパイル]
  B --> C[worker 終了]
  C --> D[tsc 型チェック]
  E[npm run lint] -.->|デプロイ外・CI推奨| F[ESLint + TS project]
```

## 開発者向けワークフロー

1. **本番相当のビルド確認**: `npm run build`（Vercel と同じ ESLint スキップ）
2. **リント**: `npm run lint`（PR・ローカルで必須にする）
3. **単体テスト**: `npm run test:unit`

CI で lint と build を **別ジョブ**に分けると、失敗原因の切り分けが容易になる。

## 重いサーバーパッケージ

`next.config.js` の `serverExternalPackages` および `outputFileTracingExcludes` で、Cron ルート（例: `/api/cron/kg-extraction`）のトレースから OCR・ONNX 系を除外している。これはビルド時メモリとは別軸だが、デプロイサイズとサーバーバンドル解析の負荷を下げる。

## 関連ファイル

- `next.config.js` — `eslint` / `experimental` / tracing 除外
- `package.json` — `build` スクリプトの `NODE_OPTIONS`
- [README — Available Scripts](../README.md#available-scripts)