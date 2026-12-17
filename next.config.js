/**
 * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially useful
 * for Docker builds.
 */
await import("./src/env.js");

import path from "node:path";
import { fileURLToPath } from "node:url";

import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import("next").NextConfig} */
const config = {
  eslint: {
    // `next build` runs type-aware ESLint and `tsc` at the same time, after
    // webpack. ESLint here uses `parserOptions.project`, so that is a second
    // full TypeScript program. On the 8 GB Vercel builder that pair is what
    // gets SIGKILL during "Linting and checking validity of types".
    // `npm run lint` still runs the same checks outside the production build.
    // The build script also caps each Node process at 4096 MB so the
    // remaining `tsc` worker cannot grow until the 8 GB builder is killed.
    ignoreDuringBuilds: true,
  },
  experimental: {
    // A custom `webpack` function disables the build worker unless this is
    // set. Without the worker, the compile heap is still in the parent
    // process when typecheck starts. The worker exits before typecheck.
    webpackBuildWorker: true,
    webpackMemoryOptimizations: true,
  },
  serverExternalPackages: [
    "onnxruntime-node",
    "@napi-rs/canvas",
    "pdfjs-dist",
    "tesseract.js",
    "mupdf",
    // kuromojin loads dict/kuromojin.dict with path.join(__dirname, ..).
    // Leaving the package unbundled keeps that file on disk for the server runtime.
    "kuromojin",
  ],
  outputFileTracingIncludes: {
    "/api/trpc/[trpc]": ["./node_modules/kuromojin/dict/**"],
    "/api/mcp": ["./node_modules/kuromojin/dict/**"],
    "/api/cron/kg-extraction": ["./node_modules/kuromojin/dict/**"],
  },
  outputFileTracingRoot: path.join(__dirname),
  outputFileTracingExcludes: {
    "/api/cron/kg-extraction": [
      "./node_modules/onnxruntime-node/**",
      "./node_modules/onnxruntime-common/**",
      "./node_modules/@napi-rs/**",
      "./node_modules/mupdf/**",
      "./node_modules/tesseract.js/**",
      "./node_modules/tesseract.js-core/**",
      "./.cache/**",
    ],
  },
  turbopack: {
    root: path.join(__dirname),
  },
  images: {
    domains: ["matsuno.caric.jp"],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "lh3.googleusercontent.com",
      },
      {
        protocol: "http",
        hostname: "127.0.0.1",
      },
      {
        protocol: "https",
        hostname: "eenyhestucyildmglqhq.supabase.co",
      },
      {
        protocol: "https",
        hostname: "avatars.githubusercontent.com",
      },
    ],
  },
  async headers() {
    return [
      {
        source: "/api/auth/:slug",
        headers: [
          {
            key: "Cache-Control",
            value: "no-store, max-age=0",
          },
        ],
      },
      {
        source: "/ocr/:path*",
        headers: [
          {
            key: "Cross-Origin-Resource-Policy",
            value: "cross-origin",
          },
        ],
      },
      {
        source: "/api/ndlocr-models/:path*",
        headers: [
          {
            key: "Cross-Origin-Resource-Policy",
            value: "cross-origin",
          },
        ],
      },
      {
        source: "/_next/static/:path*",
        headers: [
          {
            key: "Cross-Origin-Resource-Policy",
            value: "cross-origin",
          },
        ],
      },
    ];
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.output.workerPublicPath = "/_next/";
    }
    return config;
  },
};

export default withNextIntl(config);
