// setTimeout の第 2 引数が 0、または省略されている呼び出し。
// その場しのぎの遅延ではなく、状態の流れ・イベント順・適切な API を直させる。
const ZERO_DELAY_SET_TIMEOUT_MESSAGE =
  "setTimeout の第2引数を 0 にする、または省略して実行順をずらすその場しのぎの遅延は禁止です。状態の流れ、イベントの順序、適切なフックや API を見直し、遅延ではなく根本原因を直してください。";

/** @type {import("eslint").Linter.Config} */
const config = {
  parser: "@typescript-eslint/parser",
  parserOptions: {
    project: true,
  },
  ignorePatterns: ["supabase/functions/**/*", "**/*.test.ts"],
  plugins: ["@typescript-eslint", "@eslint-community/eslint-comments"],
  extends: [
    "next/core-web-vitals",
    "plugin:@typescript-eslint/recommended-type-checked",
    "plugin:@typescript-eslint/stylistic-type-checked",
  ],
  rules: {
    "@typescript-eslint/array-type": "off",
    "@typescript-eslint/consistent-type-definitions": "off",
    "@typescript-eslint/consistent-type-imports": [
      "warn",
      {
        prefer: "type-imports",
        fixStyle: "inline-type-imports",
      },
    ],
    "@typescript-eslint/no-unused-vars": [
      "warn",
      {
        argsIgnorePattern: "^_",
      },
    ],
    "@typescript-eslint/require-await": "off",
    "@typescript-eslint/no-misused-promises": [
      "error",
      {
        checksVoidReturn: {
          attributes: false,
        },
      },
    ],
    // プラグイン名は @eslint-community/eslint-comments（旧 eslint-comments/*）。
    "@eslint-community/eslint-comments/require-description": "error",
    "@eslint-community/eslint-comments/no-unlimited-disable": "error",
    "@typescript-eslint/ban-ts-comment": [
      "error",
      {
        "ts-expect-error": "allow-with-description",
        "ts-ignore": true,
        "ts-nocheck": true,
        "ts-check": false,
        minimumDescriptionLength: 10,
      },
    ],
    "no-restricted-syntax": [
      "error",
      {
        selector:
          "CallExpression[callee.name='setTimeout'][arguments.length=1]",
        message: ZERO_DELAY_SET_TIMEOUT_MESSAGE,
      },
      {
        selector:
          "CallExpression[callee.name='setTimeout'][arguments.1.type='Literal'][arguments.1.value=0]",
        message: ZERO_DELAY_SET_TIMEOUT_MESSAGE,
      },
    ],
  },
  overrides: [
    {
      // ndlocr 移植コード。@ts-nocheck は次の 4 ファイル（各 1 件）:
      // layout-detector.ts, ocr.worker.ts, reading-order.ts, text-recognizer.ts
      files: ["src/features/field/ocr/ndlocr/worker/**/*.{ts,tsx}"],
      rules: {
        "@typescript-eslint/ban-ts-comment": "off",
        "@typescript-eslint/no-unsafe-assignment": "off",
        "@typescript-eslint/no-unsafe-member-access": "off",
        "@typescript-eslint/no-unsafe-argument": "off",
        "@typescript-eslint/no-unsafe-return": "off",
        "@typescript-eslint/no-floating-promises": "off",
        "prefer-const": "off",
      },
    },
    {
      // 説明なしの eslint-disable がある既存ファイル（#136）。
      // 説明コメントを足すだけで直るものも、この変更ではコードを触らず許可する。
      files: [
        "src/app/_components/article/scroll-storytelling-viewer-unified.tsx",
        "src/app/_components/curators-writing-workspace/artifact/snapshot-storyboard.tsx",
        "src/app/_components/curators-writing-workspace/copilot/copilot-chat.tsx",
        "src/app/_components/curators-writing-workspace/tiptap/hooks/use-mention-config.ts",
        "src/app/_components/d3/force/graph.tsx",
        "src/app/_components/d3/force/storytelling-graph.tsx",
        "src/app/_components/d3/force/storytelling-graph/hooks/use-edge-semantic-animation.ts",
        "src/app/_components/d3/layer/multi-layer-graph.tsx",
        "src/app/_components/d3/magnifier/magnifier-lens.tsx",
        "src/app/_components/d3/spherical/spherical-graph.tsx",
        "src/app/_components/print-preview/print-generative-layout-graph.tsx",
        "src/app/_components/print-preview/print-preview-content.tsx",
        // src/app/api/auth/[...nextauth]/route.ts
        // override の pattern は ".." を含められないため、この1ファイルだけの glob にする。
        "src/app/api/auth/*/route.ts",
        "src/features/field/components/field-session-list.tsx",
        "src/features/field/components/scan-image-with-regions.tsx",
        "src/features/field/components/scan-region-selector.tsx",
        "src/server/api/routers/print.ts",
        "src/server/lib/translation/huggingface-translator.ts",
      ],
      rules: {
        "@eslint-community/eslint-comments/require-description": "off",
      },
    },
    {
      // setTimeout(…, 0) が 2 件。録画のフレーム順に効くため、この変更では置換しない。
      files: ["src/app/_utils/video/recording-sequencer.ts"],
      rules: {
        "no-restricted-syntax": "off",
      },
    },
  ],
};
module.exports = config;
