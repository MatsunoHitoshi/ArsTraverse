# AGENTS.md

エージェントが繰り返し間違えることは、文章で頼む前に型・lint・テスト・import 境界で止める。このファイルに書くのは、機械的に検査できないことだけ。方針の親は #132。

## 完了条件

終える前に、リポジトリのルートで次を実行し、出力を PR 本文へ貼る。コマンドは `.github/workflows/ci.yml`（#141）と同じである。Node は `.nvmrc` の 24。環境変数は `SKIP_ENV_VALIDATION=1` だけを使い、本番の secrets と本番 DB は使わない。

```bash
export SKIP_ENV_VALIDATION=1
npm ci --include=optional
npx prisma generate
npx tsc --noEmit
NODE_OPTIONS=--max-old-space-size=4096 npx next lint --max-warnings 116
npm run test:unit
npm run i18n:check
```

- `npm ci --include=optional` の `postinstall` が `prisma generate` を実行する。生成し忘れを分けるため、`npx prisma generate` も実行する。
- `npm run lint` は `next lint` で、警告上限が付かない。上限 116 は CI の lint ジョブにある。警告を増やしたら失敗する。減らしたら、同じ PR で上限も下げる。
- test ジョブは `npx vitest run && npm run i18n:check` である。`npm run test:unit` が前者に当たる。
- 型情報付き ESLint は Node のデフォルトヒープでは落ちる。lint だけ `NODE_OPTIONS=--max-old-space-size=4096` を付ける。
- このファイルを書いた時点の main では、`npm run i18n:check` が失敗する。#140 が `src/app` へ移したテスト名（日本語 21 件。`graph-utils.test.ts`、`edge-cdt-animation.test.ts`、`edge-cdt-node-pair-animation.test.ts`）を、UI の直書きとして数える。失敗の出力も本文に貼る。テスト名を対象外にする修正は、この文書ではしない。

## PR のルール

- 本文に、完了条件のコマンド出力を貼る。
- UI を変えたときは、変更前と変更後のスクリーンショットを付ける。
- PR は一つの目的に限り、差分を小さく保つ。
- エージェントはマージしない。
- 本番データベースと Vercel の設定を変えない。`.env` と secrets を触らない。
- `main` への push で `prisma/schema.prisma` または `prisma/migrations/**` が変わると、`.github/workflows/prisma-migrate-deploy.yml` が本番へ `prisma migrate deploy` を実行する。スキーマを変える PR では、そのことを本文に書く。

## 指摘と決定論的チェック

2026-12-09 に、マージ済み PR 100 件のレビュー本文と差分コメント、レビュー後の修正 PR、#132 の子イシューを見た。レビュー例が無い行は、根拠をイシューと書いてある。

| レビューで直していたこと | 根拠 | 決定論的チェック | 状態 |
| --- | --- | --- | --- |
| 型エラーが PR を抜け、本番ビルドで初めて落ちる。`Prisma` を型だけ import して `Prisma.DbNull` を値として使った。未 import の型名も同種 | #109。型名の import 漏れは #71 | `npx tsc --noEmit` | 導入済み（#141 で PR ごとに実行） |
| `prefer-nullish-coalescing` と不要な型アサーションで本番ビルドの ESLint が落ちる。#117 以降、Vercel のビルドは lint を走らせない | #94、#102、#114 | `NODE_OPTIONS=--max-old-space-size=4096 npx next lint --max-warnings 116` | 導入済み（ルールは以前から。PR ゲートは #141） |
| `useEffect` の依存配列漏れ、stale closure、アンマウント時の後始末漏れ | #82（指摘のあと getter に変更）、#77、#74、#36、#24 | `react-hooks/exhaustive-deps`（warn）。警告が 116 を超えると CI が失敗する。製品コードでの `useEffect` / `useLayoutEffect` の直書き禁止 | exhaustive-deps は導入済み。直書き禁止はイシュー #134 |
| 説明のない `eslint-disable`、`@ts-ignore` / `@ts-nocheck`、`setTimeout(…, 0)` | マージ済み PR のレビューに、この型の修正依頼は無かった。根拠はイシュー #136 | `eslint-comments` の `require-description` と `no-unlimited-disable`、`ban-ts-comment`、`no-restricted-syntax` | PR #145 で導入予定 |
| 空の `properties: {}` で既存プロパティが消える。`currentGraph == null` の履歴行が `previousGraph` をその版のグラフとして返す | #47 のレビューを #48 が回帰テスト付きで修正。#104 は指摘を取り込み `writing-history.test.ts` を追加 | その振る舞いの vitest（`npm run test:unit`） | 導入済み（#141 で実行。#48 のテストは #140 で `resolve-draft-entity-properties.test.ts` へ移した） |
| Prisma の `in` と `mode: "insensitive"` は型を通り、実行時に失敗する | #59 のレビュー。修正は #60。再発を止めるテストは無い | そのクエリを実行する統合テスト。CI の使い捨ての Postgres はイシュー #138 の残り | イシュー #138 で予定 |
| ブラウザ不要の unit が Playwright の `e2e/kg/*.unit.spec.ts` にあり、遅いランナーでしか走らない | イシュー #138。レビューが置き場所を指摘した例は無い。#48 の回帰テストも元はこの配下 | `src/**/*.test.ts` を `npm run test:unit` で実行 | 導入済み（#140 で移動、#141 で実行）。fast-check はイシュー #138 の残り |
| クライアントから `@/server` の値 import、サーバーから UI の import、クライアントから puppeteer 等への到達 | イシュー #135 の計測。レビューでこの import を指摘した例は無かった | ESLint `no-restricted-imports`（type-only は許可）と dependency-cruiser | イシュー #135 で予定 |
| 未使用ファイル、未使用依存、未使用 export | イシュー #137。`no-unused-vars` は warn で、計測時の警告 116 件のうち 93 件 | warn を error にし、knip で未使用の増加を止める | `no-unused-vars` は warn で導入済み。knip はイシュー #137 |
| モジュール循環 4 件と、共有コードが `app` と `server` に分かれていること | イシュー #139。#70 は Drive フォルダの循環で、モジュール循環ではない | dependency-cruiser の `no-circular` と `src/shared`。shared から app / server / features への import を禁止 | イシュー #139 で予定 |
| UI ソースへの日本語の直書き | イシュー #133。直書きをレビューで指摘した行は、今回の走査では見つからなかった | `npm run i18n:check` | 導入済み（#141）。#140 のあと、`src/app` のテスト名 21 件で失敗する |

### 上のチェックでは止まらない指摘

証拠はある。止めるなら文章ではなく検査を足す。

- ja/en の翻訳キー欠落（#71 の `common`、#73 の `graph.treeView` と `graph.properties`）。`i18n:check` は `src/app` と `src/features` の文字列リテラルにある日本語だけを見る。#73 の言語切替 UI の欠落は `e2e/i18n/locale-switch.spec.ts` が見る。この Playwright は #141 の CI に無い。
- コンパイルに必要な `as unknown as`（#22）と、欠落した出力への非 null アサーション `!`（#74）。不要な型アサーションは #94 のとおり lint が落とす。#136 と PR #145 は、これらのキャストを禁止しない。
- `??` を `false` の代わりに使う誤り（#16）。`prefer-nullish-coalescing` は `||` を `??` へ寄せるので、この逆は止まらない。

## 新しい種類の誤りが見つかったら

まず型、lint、テスト、import 境界のどれかに検査を足す。機械的に検査できないときだけ、このファイルへ短い文章を足す。
