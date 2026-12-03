# Benzara AI Agent

Automated E-Commerce AI Agent pipeline built with **Node.js**, **TypeScript**, **LangGraph.js**, and **Google Gemini** to process a multi-sheet Excel workbook (`data/input/test data.xlsx`) and produce four automated deliverables:

1. **Product Content Generation** (titles, descriptions, 5 key features, normalized attributes)
2. **Lifestyle Image Generation** (automated scene generation preserving source SKU appearance)
3. **Competitor Research & Price Comparison** (comparable market listings and pricing insights)
4. **Sales Analysis & Business Insights** (revenue, units sold, top/low performers, filtered order audit)

## Track & Approach

- **Track A — Code-based Agent (TypeScript + LangGraph.js)**
- **Current Stage**: Prompt 01 — Project setup, TypeScript configuration, environment validation, structured logging, centralized error handling, and exponential-backoff retry utilities.

## Project Structure

- `src/agents/` — Domain agents (`content/`, `image/`, `competitor/`, `sales/`)
- `src/graph/` — LangGraph state (`state.ts`), node handlers (`nodes.ts`), and orchestration (`workflow.ts`)
- `src/services/` — External provider clients (`gemini.service.ts`, `image.service.ts`, `search.service.ts`)
- `src/data/` — Excel workbook ingestion, cleaning, and schema validation
- `src/models/` — Zod schemas and inferred TypeScript types
- `src/analytics/` — Deterministic sales calculations and aggregation
- `src/exporters/` — Excel, JSON, and summary report exporters
- `src/utils/` — Logger (`logger.ts`), error hierarchy (`errors.ts`), retry utility (`retry.ts`), file helpers (`file-utils.ts`)
- `src/config/` — Zod-validated environment configuration (`env.ts`)
- `data/input/` — Raw input workbooks (`test data.xlsx`)
- `output/`, `images/`, `logs/` — Generated reports, lifestyle imagery, and structured logs
- `tests/` — Vitest unit and integration test suites

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables by copying `.env.example` to `.env` and filling in your credentials:
   ```bash
   cp .env.example .env
   ```
   - `GEMINI_API_KEY`: Required for Gemini LLM operations
   - `GEMINI_MODEL`: Default `gemini-3.5-flash-lite`
   - `IMAGE_PROVIDER`: `gemini` | `openai` | `stability` (`IMAGE_API_KEY` required for non-Gemini providers)
   - `SEARCH_PROVIDER`: `serper` | `tavily` | `google_cse` | `none` (`SEARCH_API_KEY` required unless `none`; `GOOGLE_CSE_ID` also required for `google_cse`)
   - `NODE_ENV`: `development` | `production` | `test`

## Available Scripts

- `npm run build` — Compile TypeScript to `dist/`
- `npm run typecheck` — Run `tsc --noEmit`
- `npm test` — Execute Vitest test suite
- `npm run dev` — Run `src/index.ts` in watch mode via `tsx`
- `npm start` — Run compiled `dist/index.js`
- `npm run clean` — Remove `dist/`
