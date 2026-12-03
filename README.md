# ArsTraverse

## Visualizing Conceptual Relationships from Documents

ArsTraverse is a knowledge graph visualization tool designed for art and cultural researchers, curators, and scholars. It automatically extracts conceptual relationships from PDF documents and other text sources using Large Language Models (LLMs), then visualizes these connections as interactive knowledge graphs.

The platform enables users to discover hidden connections between artists, artworks, movements, concepts, and cultural phenomena, making complex contextual information accessible and editable for collaborative research and exhibition planning.

|                                                                                      |                                                                                            |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| ![Upload Demo](https://arstraverse.caric.jp/images/about/arstraverse-upload-dnd.gif) | ![Filter Demo](https://arstraverse.caric.jp/images/about/arstraverse-filter-and-guide.gif) |

## Vision and Purpose

### The Problem

Art and cultural research involves navigating complex webs of relationships between artists, artworks, movements, and concepts. Traditional research methods require extensive manual effort to:

- Extract and organize relationships from vast literature
- Visualize complex contextual information effectively
- Collaborate on knowledge construction and archival work
- Structure and preserve cultural knowledge for future generations

### Our Vision

ArsTraverse aims to create a **"GitHub-like bidirectional archive"** for art and culture. We envision a platform where:

- Cultural context is actively edited, shared, and preserved
- Researchers can collaboratively build and refine knowledge graphs
- Complex relationships are made accessible through intuitive visualization
- Knowledge construction becomes a community-driven process

The ultimate goal is to democratize cultural knowledge creation and make the rich contextual information that surrounds art and culture more accessible to researchers, curators, and the broader public.

## Tech Stack

### Core Framework

- **Next.js 15** (`^15.5.x` in `package.json`) - React framework with App Router
- **TypeScript** - Type-safe development
- **Tailwind CSS** - Utility-first styling

### Backend & Database

- **PostgreSQL** - Primary database
- **Prisma** - Type-safe ORM and database toolkit
- **Supabase** - Vector storage and embeddings (pgvector extension)

### Authentication & API

- **NextAuth.js** - Authentication with Google OAuth provider
- **tRPC** - End-to-end type-safe APIs

### AI & Knowledge Graph

- **OpenAI GPT-4 / GPT-5** - Large Language Models for text processing and KG extraction (Phase1/Phase2 configurable via env)
- **LangChain** - LLM application framework
- **D3.js** - Interactive graph visualization

### Additional Tools

- **Tiptap** - Rich text editor for annotations
- **React Hook Form** - Form handling
- **TanStack Query** - Data fetching and caching
- **Zod** - Schema validation

## Architecture Overview

ArsTraverse follows a monolithic Next.js architecture with clear separation of concerns:

### Frontend (React/Next.js)

- **Pages & Components** (`/src/app`) - User interface and routing
- **Visualization Engine** - D3.js-based graph rendering and interaction
- **Rich Text Editor** - Tiptap-powered annotation system

### Backend (tRPC API)

- **API Routers** (`/src/server/api`) - Business logic and data processing
- **LLM Integration** - Document processing and knowledge graph extraction
- **Authentication** - NextAuth.js session management

### Database Layer

- **Prisma Schema** - Type-safe database models
- **Vector Storage** - Supabase pgvector for embeddings
- **Migration System** - Version-controlled schema changes

### Knowledge Graph Processing Flow

1. **Document Upload** - PDF/text processing and storage
2. **LLM Extraction** - Automated relationship extraction (GPT-5.4 mini/nano by default; see `docs/kg-batched-extraction-pipeline.md`)
3. **Graph Construction** - Node and edge creation with embeddings
4. **Visualization** - Interactive D3.js graph rendering
5. **Collaboration** - Annotation and editing capabilities

## Setup Instructions

### Prerequisites

- Node.js 24.x（`.nvmrc` 参照）
- Docker (for local database)
- PostgreSQL 15+ (if not using Docker)

### Installation

1. **Clone the repository**

   ```bash
   git clone <repository-url>
   cd ArsTraverse
   ```

2. **Install dependencies**

   ```bash
   npm install
   ```

3. **Environment Variables**
   Create a `.env` file with the following variables:

   ```env
   # Database
   DATABASE_URL="postgresql://postgres:password@localhost:5432/arstraverse"
   DIRECT_URL="postgresql://postgres:password@localhost:5432/arstraverse"

   # OpenAI
   OPENAI_API_KEY="your-openai-api-key"
   # 任意: KG 抽出モデル（未設定時は gpt-5.4-mini / gpt-5.4-nano）
   # KG_PHASE1_MODEL="gpt-5.4-mini"
   # KG_PHASE2_MODEL="gpt-5.4-nano"
   # KG_PHASE1_REASONING_EFFORT="low"
   # KG_PHASE2_REASONING_EFFORT="low"

   # NextAuth
   NEXTAUTH_SECRET="your-nextauth-secret"
   NEXTAUTH_URL="http://localhost:3000"
   GOOGLE_CLIENT_ID="your-google-client-id"
   GOOGLE_CLIENT_SECRET="your-google-client-secret"

   # Supabase
   NEXT_PUBLIC_SUPABASE_URL="your-supabase-url"
   NEXT_PUBLIC_SUPABASE_ANON_KEY="your-supabase-anon-key"
   NEXT_PUBLIC_BASE_URL="http://localhost:3000"

   # File Storage
   TMP_DIRECTORY="./public/tmp"
   DELETE_KEY="your-delete-key"
   ```

4. **Database Setup**

   **Using Supabase (Recommended)**

   - Install Supabase CLI: `npm install -g supabase`
   - Start local Supabase: `supabase start`
   - Update environment variables with your local Supabase credentials:
     ```env
     DATABASE_URL="postgresql://postgres:postgres@localhost:54322/postgres"
     DIRECT_URL="postgresql://postgres:postgres@localhost:54322/postgres"
     NEXT_PUBLIC_SUPABASE_URL="http://localhost:54321"
     NEXT_PUBLIC_SUPABASE_ANON_KEY="your-local-anon-key"
     ```

5. **Run database migrations (development)**

   `npm run db:generate` runs `prisma migrate dev` (create/apply migrations from schema changes). The Prisma client is generated on `npm install` via the `postinstall` script (`prisma generate`).

   ```bash
   npm run db:generate
   ```

6. **Start Development Server**

   ```bash
   npm run dev
   ```

7. **Access the Application**
   Open [http://localhost:3000](http://localhost:3000) in your browser.

## Documentation (Japanese)

Concept and flow diagrams for the writing workspace, story generation, auto-highlighting, field research, graph statistics, and the public scroll-linked storytelling viewer live under `docs/`. Notable entries:

- `docs/concept-writing-experience.md` / `docs/concept-writing-data-linkage.md` — writing UX vs data
- `docs/story-generation-text-mode-flow.md` — text-to-meta-graph pipeline
- `docs/auto-annotation-information-reference-flow.md` — entity highlight ↔ graph focus
- `docs/field-research-scan-flow.md` — mobile field scan (OCR → graph → node matching)
- `docs/ndlocr-license.md` — NDLOCR-Lite / ndlocrlite-web license and attribution
- `docs/graph-statistics-panel.md` — D3 graph info panel metrics and degree distribution
- `docs/d3-force-graph-performance.md` — D3 force layout modes, LOD, live simulation defaults, related-node navigation (PR #77, #80)
- `docs/kg-batched-extraction-pipeline.md` — async Phase1/Phase2 KG extraction, GPT-5.4 models, env tuning (PR #80)
- `docs/cross-language-node-identity.md` — name / name_ja / name_en matching, graph fusion, highlight (PR #82)
- `docs/node-description-generation.md` — locale-aware node description streaming from documents (PR #83)
- `docs/topic-space-graph-extension.md` — description/text KG extraction, preview, integrateGraph (PR #82)
- `docs/node-reference-citations.md` — SourceDocument citation panel, provenance scope, admin API (PR #82)
- `docs/storytelling-scroll-viewer.md` — published article `ScrollStorytellingViewerUnified`, URL params, scroll guards
- `docs/topic-space-repository-ui.md` — TopicSpace routes, admin tabs (documents, Drive, proposals, history), public graph view
- `docs/topic-space-drive-sync.md` — Google Drive folder sync into TopicSpace (user OAuth, Cron)
- `docs/topic-space-node-provenance.md` — SourceDocument ↔ unified graph node/edge tracking
- `docs/graph-edit-proposal-flow.md` — collaborative graph change proposals (review, merge, rollback)
- `docs/topic-space-public-rest-api.md` — public REST endpoints for graph JSON, path, history, embeddings
- `docs/annotation-collaboration-api.md` — annotation CRUD, threading, clustering, KG preview (annotationRouter)
- `docs/graph-embedding-pipeline.md` — node-name + TransE embedding queue, Crons, Supabase Edge Functions
- `docs/workspace-router-api.md` — workspace CRUD, writing history, liveGraph, upsertBySource, text completion, publish
- `docs/print-router-api.md` — server-side PDF via Puppeteer (`print.generatePdf`)
- `docs/assistant-router-api.md` — graph summary/outline streaming, TTS (assistantRouter)
- `docs/kg-router-api.md` — kgRouter index (extraction, integration, copilot procedures)
- `docs/kg-integration-api.md` — kg.integrateGraph, getRelatedNodes, getNodesByIds
- `docs/external-workspace-api.md` — authenticated REST API for external apps (SOS): workspace upsert/delete, writing history, usage logs, curation undo, Drive images
- `docs/vercel-production-build.md` — Vercel 8 GB builder: ESLint skip during build, webpack worker, heap cap
- `docs/cursor-agent-commands.md` — `.cursor/commands/` Issue workflows for agents

## Project Structure

```
src/
├── app/                    # Next.js App Router
│   ├── _components/        # Reusable UI components
│   ├── _hooks/            # Custom React hooks
│   ├── _utils/            # Utility functions
│   ├── api/               # API routes
│   └── [pages]/           # Application pages
├── server/                # Backend logic
│   ├── api/               # tRPC routers
│   ├── lib/               # Server utilities
│   └── auth.ts            # Authentication configuration
├── trpc/                  # tRPC client setup
└── styles/                # Global styles

prisma/
├── schema.prisma          # Database schema
└── migrations/           # Database migrations

supabase/
├── functions/            # Edge functions for embeddings
└── config.toml          # Supabase configuration
```

## Key Features

### Document Processing

- **PDF Upload** - Automatic text extraction and processing
- **Manual Input** - Direct text input for knowledge graph creation
- **Batch Processing** - Multiple document handling

### Knowledge Graph Generation

- **LLM-Powered Extraction** - Automated relationship detection (GPT-5.4 mini/nano; configurable)
- **Schema-Based Processing** - Configurable node and relationship types
- **Vector Embeddings** - Semantic search and similarity matching

### Interactive Visualization

- **D3.js Graphs** - Dynamic, interactive knowledge graph visualization
- **Filtering & Search** - Advanced filtering and semantic search
- **Zoom & Pan** - Intuitive navigation of large graphs

### Collaboration Features

- **Annotation System** - Rich text annotations with history tracking
- **Workspace Management** - Collaborative writing and research spaces
- **Edit Proposals** - GitHub-like pull request system for graph changes
- **Discussion Threads** - Commenting and discussion on graph elements

### Data Management

- **Version Control** - Complete history tracking for all changes
- **Export/Import** - Graph data export and sharing capabilities
- **User Management** - Role-based access control

## ドキュメント（`/docs`）

概念図・処理フロー・公開ビューの URL 挙動など、開発向けの補足は `docs/` を参照する。

- [執筆体験とデータの関係（概念図）](./docs/concept-writing-experience.md)
- [データ連携の概念](./docs/concept-writing-data-linkage.md)
- [テキストからストーリー生成（処理フロー）](./docs/story-generation-text-mode-flow.md)
- [自動アノテーションと情報参照](./docs/auto-annotation-information-reference-flow.md)
- [フィールドリサーチ：現地スキャンから知識グラフ作成](./docs/field-research-scan-flow.md)
- [NDLOCR ライセンスと帰属表示](./docs/ndlocr-license.md)
- [グラフ統計パネル（D3 可視化）](./docs/graph-statistics-panel.md)
- [D3 フォースグラフの描画パフォーマンス](./docs/d3-force-graph-performance.md)
- [KG バッチ抽出パイプライン（Phase1 / Phase2）](./docs/kg-batched-extraction-pipeline.md)
- [クロス言語ノード同一性（name_ja / name_en）](./docs/cross-language-node-identity.md)
- [ノード解説文の自動生成（UI ロケール対応）](./docs/node-description-generation.md)
- [TopicSpace グラフ拡張（抽出・プレビュー・統合）](./docs/topic-space-graph-extension.md)
- [ノード引用パネル（SourceDocument 参照）](./docs/node-reference-citations.md)
- [公開記事のストーリーテリングと URL クエリ](./docs/storytelling-public-viewer-and-urls.md)
- [公開 Unified ビューのスクロール・ガード・レイアウト詳細](./docs/storytelling-scroll-viewer.md)
- [MCP 認証（外部クライアント向け API キー）](./docs/mcp-authentication.md)
- [TopicSpace（リポジトリ）画面ナビゲーション](./docs/topic-space-repository-ui.md)
- [Google Drive 同期（リポジトリ）](./docs/topic-space-drive-sync.md)
- [TopicSpace ノード・エッジ provenance](./docs/topic-space-node-provenance.md)
- [グラフ変更提案（レビュー・マージ・ロールバック）](./docs/graph-edit-proposal-flow.md)
- [TopicSpace 公開 REST API](./docs/topic-space-public-rest-api.md)
- [注釈コラボレーション API](./docs/annotation-collaboration-api.md)
- [グラフ埋め込みパイプライン](./docs/graph-embedding-pipeline.md)
- [執筆ワークスペース API](./docs/workspace-router-api.md)
- [印刷 PDF API](./docs/print-router-api.md)
- [グラフ執筆アシスタント API](./docs/assistant-router-api.md)
- [kgRouter API 索引](./docs/kg-router-api.md)
- [KG 統合・近傍取得 API](./docs/kg-integration-api.md)
- [外部 Workspace REST API](./docs/external-workspace-api.md)
- [Vercel 本番ビルドとメモリ](./docs/vercel-production-build.md)
- [Cursor エージェント用スラッシュコマンド](./docs/cursor-agent-commands.md)

## Available Scripts

```bash
# Development
npm run dev              # Start development server
npm run build            # Build for production (skips ESLint; see docs/vercel-production-build.md)
npm run start            # Start production server
npm run lint             # Run ESLint

# Database
npm run db:generate      # prisma migrate dev (dev migrations; client via postinstall)
npm run db:migrate       # Deploy migrations to production (prisma migrate deploy)
npm run db:push          # Push schema changes without migration files
npm run db:studio        # Open Prisma Studio

# Utilities
npm run mcp:i           # Model Context Protocol inspector
npm run kg:align        # KG alignment CLI agent (see docs/kg-alignment-agent/)
npm run export:topic-space  # Export TopicSpace graph JSON (provenance included)
npm run supabase:ensure-buckets  # Create input-scan storage bucket (field research)
```

## Contributing

We welcome contributions to ArsTraverse! Please feel free to:

- Report bugs and suggest features
- Submit pull requests for improvements
- Contribute to documentation
- Share use cases and feedback

## License

This project is licensed under the MIT License - see the LICENSE file for details.

---

**ArsTraverse** - Navigating the universe of relationships through visualization and collaborative knowledge construction.
