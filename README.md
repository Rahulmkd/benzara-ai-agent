# Benzara AI Agent

Automated E-Commerce Multi-Agent System built with **TypeScript**, **Node.js**, **LangGraph.js**, **Google Gemini**, **ExcelJS**, **Sharp**, and **Zod** for the Benzara AI Engineer Technical Assignment (**Track A — Code-Based Agent**).

---

## 1. Project Overview

Benzara AI Agent ingests a multi-worksheet e-commerce Excel workbook (`data/input/test data.xlsx`) containing catalog vendor data (`vendor data`, 25 SKUs across 96 columns) and historical order ledger data (`sales data`, 10,692 order lines across 14 columns), validates and cleans both datasets independently, orchestrates four specialized AI/analytics agents through a typed **LangGraph.js `StateGraph`**, validates all outputs on disk, and exports audit-ready Excel workbooks, JSON reports, lifestyle PNG imagery, and Markdown execution summaries.

---

## 2. Assignment Objectives

The system automates four core e-commerce workflows from a single CLI command:

1. **AI Product Content Generation**: Generate marketplace-ready SEO titles, multi-paragraph descriptions, up to 5 source-grounded key features, and normalized specification tables for all 25 vendor SKUs without fabricating unavailable attributes.
2. **Lifestyle Image Generation**: Download and inspect original SKU photography (`Image URL 1`), validate format/dimensions via `Sharp`, and generate category-appropriate interior lifestyle scenes (`images/<SKU>.png`) while preserving product design, finish, and materials in prompts.
3. **Competitor Research & Price Benchmarking**: Query live web/shopping search APIs to identify comparable furniture products, extract verified prices and source URLs, investigate whether a defensible internal reference price exists across worksheets, and compute price comparisons only when mathematically supported.
4. **Deterministic Sales Analysis & Business Insights**: Compute audited revenue, units sold, order counts, AOV, SKU rankings, monthly trends, order status distributions, carrier splits, and vendor performance deterministically in TypeScript/integer cents, then synthesize 3–5 evidence-backed insights with Gemini.

---

## 3. Technology Stack

| Technology | Role | Why Selected |
| :--- | :--- | :--- |
| **TypeScript (`7.0.2`, ESM + `strict`)** | Core language & static type safety | Enforces strict compile-time contracts (`strict`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`) across multi-agent state and schemas. |
| **Node.js (`>=20.0.0`)** | Runtime & CLI execution | Native `node:util` `parseArgs`, `node:fs/promises`, `node:crypto`, high-throughput async I/O, and clean script orchestration. |
| **LangGraph.js (`@langchain/langgraph ^1.7.7`)** | Stateful multi-agent DAG orchestration | Provides `StateGraph` + `Annotation.Root` reducers for clean parallel fan-out, conditional error routing, and isolated branch recovery. |
| **Google Gemini (`@google/genai ^3.7.0`)** | Structured LLM generation & synthesis | Native `responseSchema` JSON enforcement for source-grounded product copy, competitor comparison notes, and executive sales insights. |
| **ExcelJS (`^4.4.0`)** | Workbook ingestion & formatted export | Reliable streaming/row reading of `.xlsx` worksheets and styled multi-tab Excel deliverables (`product_content.xlsx`, `sales_analysis.xlsx`, `competitor_analysis.xlsx`). |
| **Zod (`^4.6.7`)** | Runtime schema validation | Validates `.env` config, cleaned vendor/sales records, LLM JSON payloads, analytics outputs, and batch reports at runtime. |
| **Sharp (`^0.35.6`) & Axios (`^1.22.0`)** | Image validation, resizing & HTTP clients | Inspects image dimensions/formats, converts/saves `1024x1024` PNGs, and handles API calls with timeouts. |
| **Pino (`^10.4.0`)** | Structured logging & redaction | Writes redacted JSON logs to `logs/agent.log` with `apiKey` / `authorization` header scrubbing. |
| **Vitest (`^5.1.2`)** | Unit & integration test framework | Fast native ESM/TypeScript test runner covering ingestion, cleaning, analytics math, agent grounding, and graph orchestration. |

---

## 4. Architecture

```mermaid
flowchart TD
    START(["START"]) --> Load["loadWorkbook (ExcelJS)"]
    Load -->|"workbook loaded"| Inspect["inspectData (Schema & Quality Audit)"]
    Load -->|"fatal load failure"| Export["exportReports (JSON + Markdown)"]
    Inspect --> Clean["cleanAndValidate (Vendor & Sales Rules)"]
    Clean -->|"fatal / empty dataset"| Export
    Clean -->|"parallel fan-out"| Content["productContent Agent (Gemini)"]
    Clean -->|"parallel fan-out"| Sales["salesAnalysis Agent (Deterministic + Gemini Insights)"]
    Content -->|"skipImages = false"| Image["lifestyleImage Agent (Sharp + Image API)"]
    Content -->|"skipImages = true"| Competitor["competitorResearch Agent (Search API + Gemini)"]
    Image --> Competitor
    Competitor --> Validate["validateOutputs (Integrity & Disk Checks)"]
    Sales --> Validate
    Validate --> Export
    Export --> END(["END"])
```

---

## 5. Folder Structure

```text
benzara-ai-agent/
├── src/
│   ├── index.ts                      # Unified CLI entrypoint (parseArgs, logger setup, workflow invocation)
│   ├── config/env.ts                 # Zod-validated environment configuration loader
│   ├── data/                         # ExcelJS reader, structural inspector, data cleaner, Zod validator
│   ├── models/                       # Canonical Zod schemas (vendor, sales, product, competitor, sales-report)
│   ├── agents/
│   │   ├── content/                  # Product Content Agent + standalone runner
│   │   ├── image/                    # Lifestyle Image Agent + standalone runner
│   │   ├── competitor/               # Competitor Research Agent + standalone runner
│   │   └── sales/                    # Sales Analysis Agent + standalone runner
│   ├── analytics/                    # Pure deterministic sales calculation engine (integer cents math)
│   ├── services/                     # Gemini, Image Generation (4 providers), and Web Search clients
│   ├── graph/                        # LangGraph Annotation state, node handlers, edges, workflow compiler
│   └── utils/                        # Pino logger with redaction, error hierarchy, exponential backoff retry, image/file helpers
├── tests/                            # 12 Vitest unit & integration test suites (53 assertions)
├── scripts/lint.mjs                  # Static TypeScript check + source hygiene / credential scan
├── data/input/                       # Input workbook directory (test data.xlsx)
├── output/                           # Exported Excel workbooks, JSON artifacts, Markdown & test reports
├── images/                           # Generated 1024x1024 lifestyle PNG assets (<SKU>.png)
├── logs/                             # Structured runtime logs (agent.log)
├── .env.example                      # Environment template containing only placeholders
├── .gitignore                        # Excludes .env, node_modules, dist, runtime logs/outputs
├── package.json                      # Dependencies and npm scripts
├── tsconfig.json                     # Strict TypeScript compiler configuration
└── vitest.config.ts                  # Vitest runner configuration
```

---

## 6. Agent Responsibilities

### Product Content Agent (`src/agents/content/content-agent.ts`)
- Processes all 25 vendor SKUs concurrently (default `--concurrency 2`).
- Feeds normalized vendor attributes (`SKU`, `Vendor1 Name`, `Brand`, `Category`, `Color`, `Material Used`, `Assembly Required`, dimensions, weights, and deduplicated `Bullet 1`–`Bullet 20`) into Gemini structured output (`GEMINI_CONTENT_RESPONSE_SCHEMA`).
- Produces an SEO title, multi-paragraph description, up to 5 source-cited features (`sourceBulletIndices`), and a normalized specifications table (`null` where absent).
- Runs a deterministic **source-grounding verifier** confirming every cited number/measurement and bullet reference traces back to source vendor data; flags insufficient data instead of inventing specs.

### Lifestyle Image Agent (`src/agents/image/image-agent.ts`)
- Reads `Image URL 1` for each selected vendor SKU (all 25 SKUs or `--image-limit <n>`).
- Downloads the source product image via Axios, validates content-type and dimensions with `Sharp`, and infers the interior setting from product category and bullets (e.g., Modern Living Room, Bedroom, Dining Room, Home Office).
- Supports configurable providers (`cloudflare`, `gemini`, `stability`, `openai`) and caches existing valid PNGs via `skipExisting: true`.

### Competitor Research Agent (`src/agents/competitor/competitor-agent.ts`)
- Builds multi-attribute search queries from product category, type, color, materials, and primary dimensions (default `--competitor-limit 5`, configurable up to `all`).
- Queries live search providers (`serper`, `tavily`, `google_cse`, `gemini_search`), extracts candidate listings with marketplace name, displayed USD price, source URL, and ISO research date (`YYYY-MM-DD`).
- Enforces strict cross-sheet honesty: sets `ourReferencePrice = null` (`UNAVAILABLE`) whenever vendor and sales SKUs do not intersect, omitting fabricated price differences.

### Sales Analysis Agent (`src/agents/sales/sales-agent.ts`)
- Executes deterministic integer-cents aggregation (`src/analytics/sales-analytics.ts`) across all 10,692 sales rows independently from vendor SKUs.
- Generates exact totals, SKU rankings, monthly trends, order status dispositions, carrier breakdowns, vendor/vendorType revenue shares, discrepancy samples, and non-moving SKU lists.
- Passes only pre-computed verified numbers to Gemini to draft 3–5 actionable executive business insights (with automatic deterministic analytics fallback if LLM synthesis is unavailable).

---

## 7. LangGraph Workflow

- **State (`src/graph/state.ts`)**: `PipelineStateAnnotation = Annotation.Root({...})` tracks `runId`, `startedAt`, CLI `options`, `workbook`, `dataQualityReport`, `cleaningReport`, `vendorRecords`, `salesRecords`, agent results, `outputValidation`, `executionSummary`, and `processingStatus`. Reducers on `executionErrors`, `nodeStatuses`, and `outputPaths` merge updates cleanly across concurrent branches without overwriting state.
- **Nodes (`src/graph/nodes.ts`)**: 9 independent typed nodes — `loadWorkbook`, `inspectData`, `cleanAndValidate`, `productContent`, `lifestyleImage`, `competitorResearch`, `salesAnalysis`, `validateOutputs`, and `exportReports`.
- **Edges & Parallel Execution (`src/graph/workflow.ts`)**:
  - Sequential ingestion/audit: `START -> loadWorkbook -> inspectData -> cleanAndValidate` (conditional fast-fail to `exportReports` on fatal workbook/empty-data errors).
  - **Parallel fan-out after `cleanAndValidate`**: routes simultaneously to `["productContent", "salesAnalysis"]`.
  - Vendor enrichment branch chains `productContent -> lifestyleImage (unless --skip-images) -> competitorResearch`.
  - **Fan-in synchronization**: `["competitorResearch", "salesAnalysis"] -> validateOutputs -> exportReports -> END`.
- **Error Handling & Retry Strategy**:
  - `src/utils/retry.ts` (`withRetry`) applies exponential backoff with equal jitter, honors `Retry-After` headers on HTTP `429`, retries transient network/server failures (`429`, `5xx`, timeouts), and short-circuits non-retryable auth/quota/validation errors (`AppError`).
  - Downstream agent nodes isolate external API failures so a provider outage records a structured `executionErrors` entry (`PARTIAL` / `FAILED`) while allowing sibling branches and report exporters to complete cleanly.

---

## 8. Data Processing

- **Workbook Ingestion (`src/data/excel-reader.ts`)**: Streams both worksheets (`vendor data`, `sales data`) using ExcelJS, preserves header maps, ignores fully empty rows without crashing, and verifies clear errors on missing paths/sheets.
- **Column Mapping (`src/data/data-cleaner.ts`)**: Alias-resilient case-insensitive mapping for vendor fields (`SKU`, `Masked SKU`, `Vendor1 Name`, `Material Used`, `Bullet 1`–`20`, `Weight1`–`8`, `Dim1`–`8`, `Ship Weight/Length/Width/Height1`–`8`) and sales fields (`orderDate`, `orderId`, `Masked SKU`, `quantity`, `price`, `amount`, `orderStatus`, `shippingCarrier`, `Vendor`, `vendorType`).
- **Validation (`src/data/data-validator.ts`)**: Zod-validates cleaned records into `VendorCleanedSchema` and `SalesCleanedSchema`, collecting non-fatal field warnings alongside row counts.
- **Missing Values & Bullet Processing**: Unavailable vendor attributes are stored cleanly as `null`; `Bullet 1`–`Bullet 20` are trimmed, empty entries skipped, and case-insensitive duplicates removed (341 bullets extracted on `test data.xlsx`).
- **Duplicate Records & Invalid Values**: Exact composite sales keys (`orderDate|orderId|invoiceNumber|maskedSku|quantity|amount|orderStatus`) detect duplicate sales lines; zero/negative quantities (`94` lines) and zero/negative amounts (`134` lines) are preserved for audit transparency with explicit `UNMAPPED_CARRIER` (`1,593` lines), `ZERO_OR_NEGATIVE_QUANTITY`, and `ZERO_OR_NEGATIVE_AMOUNT` flags and excluded from recognized revenue sums.
- **Order Status Classification**:
  - `Processed` (`9,771` lines) → `RECOGNIZED` (counted in recognized sales)
  - `OJ Shipping` (`447` lines) → `SEPARATE_REPORT` (tracked separately; excluded from recognized revenue)
  - `Cancelled` (`452` lines) & `Pending` (`22` lines) → `EXCLUDED`
  - Unrecognized/missing statuses → `INVESTIGATE`

---

## 9. Business Methodology

- **Revenue Calculation**: Sum of `amount` (computed in integer cents to prevent floating-point drift) strictly for rows where `orderStatus === "Processed"`, `isDuplicateLine === false`, `quantity >= 0`, and `amount >= 0` (`$2,486,417.02` across `9,771` recognized lines / `9,503` distinct orders; AOV `$261.65`).
- **Units Sold**: Sum of positive `quantity` on recognized order lines (`11,790` units across `3,181` recognized SKUs out of `3,343` distinct catalog SKUs observed in sales).
- **Top & Low Performing SKUs**: Ranked deterministically by recognized revenue and recognized units sold (`topSkusByRevenue`, `topSkusByUnits`), alongside active positive-revenue `lowestPerformingSkus` sorted ascending.
- **Non-Moving SKU Definition**: Distinct SKUs present in the sales dataset (`3,343` total) that generated `$0.00` recognized revenue and `0` recognized units across the covered period (`162` non-moving sales SKUs driven by cancelled, pending, OJ shipping, or zero-amount lines). Because vendor and sales SKUs share **0** overlapping codes, vendor catalog SKUs cannot be verified as non-moving against sales.
- **Competitor Price Methodology**: `Price Difference = Competitor Price - Our Reference Price`. Because `vendor data` lacks selling prices and shares `0` SKUs with `sales data`, `ourReferencePrice` is explicitly marked `UNAVAILABLE` (`null`), and proxy matching by fuzzy name/category is rejected.

---

## 10. Image Generation

- **Download & Inspection (`src/utils/image-utils.ts`)**: Fetches `Image URL 1` over HTTPS, verifies image MIME headers and magic bytes, inspects dimensions via `Sharp` (rejecting corrupt or undersized payloads), and normalizes source images before API dispatch.
- **Image-to-Image & Prompt Construction**: Builds structured prompts encoding product title, category, color, materials, dimensions, functional features, and target room environment (`Modern Living Room`, etc.) with strict preservation directives.
- **Storage & Caching**: Writes normalized `1024x1024` PNG assets to `images/<SKU>.png` and logs metadata/provider status per SKU to `output/image_generation_report.json`. Reuses valid existing PNG files when `skipExisting: true`.
- **API Limitations**:
  - **Google Gemini (`gemini-3.1-flash-lite-image`)**: Free-tier text API keys have quota `0` for image output (Paid Tier required).
  - **Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`)**: Selected free-tier provider (`10,000` Neurons/day). It executes prompt-conditioned generation using verified source metadata rather than pixel-locking mask inpainting, so generated scenes approximate catalog styling rather than pixel-identical geometry.

---

## 11. Setup

### Prerequisites
- **Node.js `>= 20.0.0`** (LTS 20 or 22+ recommended)
- **npm** (bundled with Node.js)

### Installation & Credentials
1. Navigate to the project folder and install dependencies:
   ```bash
   npm install
   ```
2. Copy the environment template and configure credentials in `.env`:
   ```bash
   cp .env.example .env
   ```
3. Populate `.env` with your keys (never commit `.env`):
   - `GEMINI_API_KEY`: Required — Google AI Studio API key (`gemini-3.5-flash-lite` default).
   - `IMAGE_PROVIDER`: `cloudflare` | `gemini` | `stability` | `openai`.
   - `IMAGE_API_KEY`: API token for the chosen image provider (required when `IMAGE_PROVIDER !== "gemini"`).
   - `CLOUDFLARE_ACCOUNT_ID`: Required when `IMAGE_PROVIDER=cloudflare`.
   - `SEARCH_PROVIDER`: `serper` | `tavily` | `google_cse` | `gemini_search` | `none`.
   - `SEARCH_API_KEY`: API key for competitor web search (required unless `none`).
   - `GOOGLE_CSE_ID`: Required only when `SEARCH_PROVIDER=google_cse`.

---

## 12. Execution

### Standard Full End-to-End Commands
```bash
npm install
npm run build
npm run dev -- --input "data/input/test data.xlsx"
```

### Useful CLI Flags & Individual Scripts
- Run compiled bundle instead of `tsx`:
  ```bash
  npm start -- --input "data/input/test data.xlsx"
  ```
- Limit lifestyle image or competitor scope:
  ```bash
  npm run dev -- --input "data/input/test data.xlsx" --image-limit 3 --competitor-limit 5
  ```
- Skip specific stages:
  ```bash
  npm run dev -- --input "data/input/test data.xlsx" --skip-images
  ```
- Standalone stage commands:
  - `npm run inspect` — Data quality inspection only
  - `npm run clean:data` — Data cleaning & Zod validation only
  - `npm run sales:analyze` — Deterministic sales analytics & insights only
  - `npm run content:generate` — Product content generation only
  - `npm run images:generate` — Lifestyle image generation only
  - `npm run competitor:research` — Competitor search & comparison only

---

## 13. Output Documentation

All pipeline deliverables are written to `output/` and `images/`:

| File | Description |
| :--- | :--- |
| `output/data_quality_report.json` | Worksheet schemas, row/empty counts, null statistics, format observations, and cross-sheet SKU overlap check (`0` shared SKUs). |
| `output/cleaning_report.json` | Vendor/sales valid & invalid row counts, deduplicated bullet summary, order status policy counts, carrier mapping counts, and anomaly flags. |
| `output/vendor_cleaned.json` & `output/sales_cleaned.json` | Canonical Zod-validated records consumed by downstream agents. |
| `output/product_content.xlsx` & `output/product_content.json` | Marketplace listings for all 25 vendor SKUs (Title, Description, 5 Key Features, Attributes, Grounding Status). |
| `output/competitor_analysis.xlsx` & `output/competitor_analysis.json` | Comparable furniture products, marketplace names, prices, source URLs, research dates, and explicit `UNAVAILABLE` reference price notes. |
| `output/sales_analysis.xlsx`, `output/sales_summary.json`, `output/business_insights.json` | Multi-tab financial workbook + JSON summary (`$2,486,417.02` recognized sales, `11,790` units, `9,503` orders, `5` Gemini insights). |
| `output/image_generation_report.json` | Per-SKU image generation metadata, prompts, interior settings, provider capability audit, and file paths (`images/<SKU>.png`). |
| `output/final_report.json` & `output/pipeline_execution_summary.json` | Machine-readable LangGraph execution summary, per-node statuses, deliverable metrics, validation checks, and errors. |
| `output/execution_report.md` | Human-readable Markdown summary of the latest pipeline run. |
| `output/test_report.json` | QA verification report capturing unit, integration, E2E test outcomes, typecheck/lint results, and limitations. |
| `images/*.png` | Generated `1024x1024` lifestyle PNG imagery (`BM349936.png`–`BM349960.png`). |

---

## 14. Testing

- **Run all unit & integration tests (Vitest):**
  ```bash
  npm test
  ```
- **Run static typecheck, code/security lint, and production build:**
  ```bash
  npm run typecheck
  npm run lint
  npm run build
  ```
- **Run end-to-end integration test against the real workbook:**
  ```bash
  npm run dev -- --input "data/input/test data.xlsx" --image-limit 3
  ```

Latest verified QA totals (recorded in `output/test_report.json`): **53/53 tests passed across 12/12 test files** (including 14/14 integration assertions across workbook ingestion, sales analytics, and LangGraph execution), `0` typecheck/lint issues across `34` TypeScript files, and `6/6` E2E output validation checks passed.

---

## 15. Assumptions and Limitations

- **Disjoint Vendor & Sales SKUs**: The 25 vendor SKUs (`BM349936`–`BM349960`) and the 3,343 sales SKUs share **zero** overlapping SKUs or vendor entities. By strict data-integrity policy, `ourReferencePrice` is reported as `UNAVAILABLE` (`null`) rather than guessed, and non-moving vendor SKUs cannot be inferred from sales rows.
- **Image-to-Image Fidelity Tradeoff**: Under the free Cloudflare Workers AI tier (`@cf/black-forest-labs/flux-1-schnell`), scenes are synthesized from structured prompts conditioned on verified source image metadata rather than pixel-exact masking; paid-tier providers (`gemini-3.1-flash-lite-image`, `stability`, `openai`) remain configurable via `.env`.
- **Competitor Search Scope**: Default CLI runs benchmark `--competitor-limit 5` vendor SKUs (expandable to `--competitor-limit all`) to respect search API rate/quota limits. Some shopping results link to Google Shopping product pages returned by Serper when direct merchant URLs are not exposed.
- **Partial Final Month in Sales Data**: Historical sales cover `2025-07-02` through `2025-09-01` (62 calendar days), making September a partial 1-day snapshot (`$47,734.44`).
- **Compiler & Lint Tooling**: The project uses TypeScript `7.0.2` (native preview compiler) paired with `scripts/lint.mjs` because `typescript-eslint@8.x` peer dependencies do not yet declare support for TypeScript 7.x.
