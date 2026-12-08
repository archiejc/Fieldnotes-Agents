# FieldNotes — Local-First Multimodal Qualitative Research & Knowledge Graph Studio

FieldNotes turns messy multimodal field research (**PDFs, photos, audio interviews, field videos, and notes**) into an evidence-traced **Knowledge Graph** and verifiable deliverables across a calm, 3-stage workflow — **with zero paid API keys required**.

---

## Architecture: Zero-API-Key Local-First Stack

FieldNotes runs completely out of the box by pairing your already-authenticated **Host CLI Harness** with a local **Docker `PP-StructureV3`** document layout parser and deterministic local vector embeddings:

| Layer | Zero-API-Key Default | Optional Cloud Upgrade |
| :--- | :--- | :--- |
| **Reasoning & Synthesis** (`fast_extract`, `deep_reasoning`) | Auto-detected Host CLI Harness: `agy` (Antigravity ACP), `codex`, `pi`, `gemini`, or `claude` | `GEMINI_API_KEY` (Google AI Studio / Vertex AI ADC) or `OPENAI_API_KEY` (any OpenAI-compatible endpoint) |
| **Stage 01 Multimodal Document Parser** | Local Docker **PP-StructureV3** (`http://127.0.0.1:8080`) with automatic **Built-in Local** (`pdfjs-dist`) fallback | Hybrid VLM enrichment when `multimodal_ingest` is bound |
| **768-d Vector Embeddings** (`embedding`) | **Local Deterministic 768-d Embeddings** (`deterministic-hash-768`) | Cloud embedding model (`gemini-embedding-2`, `text-embedding-3-small`, etc.) |
| **Database & Media Blobs** | Embedded **PGlite + pgvector** + local disk blob store (`.fieldnotes-data/`) | External PostgreSQL + S3-compatible object storage |

---

## Turnkey Quickstart (Zero API Keys)

### 1. Install Dependencies

```bash
npm install
cp .env.example .env
```

> You do **not** need to set `GEMINI_API_KEY` or `OPENAI_API_KEY`. If any supported host CLI (`agy`, `codex`, `pi`, `gemini`, `claude`) is installed and signed in on your machine, FieldNotes detects and binds it automatically.

### 2. Start the Local `PP-StructureV3` Docker Parser (Recommended for PDFs & Figures)

```bash
docker compose up -d pp-structure
# or using npm scripts:
npm run parser:up
npm run parser:health
```

- Runs on CPU (`linux/arm64` Apple Silicon & `linux/amd64`) bound strictly to loopback `127.0.0.1:8080`.
- Models are cached in the named Docker volume `pp_structure_models`.
- Extracts true **GFM Markdown tables**, **LaTeX display formulas**, **cropped figure regions**, multi-column reading order, and filters out Page-1 journal covers/publisher logos.
- If Docker is not running, FieldNotes falls back seamlessly to its **Built-in Local** layout parser (`builtin_local`) with zero errors.

### 3. Launch FieldNotes

```bash
npm run dev
```

Open the local URL printed by the server (default `http://127.0.0.1:3000`). You land directly inside the workspace with **no API-key onboarding wall**.

---

## The 3-Stage Research Pipeline

### Stage 01 · Data Curation (`线索整理`)
- **Upload & Slice Locally**: Drop PDFs, images, audio (`mp3`/`wav`/`m4a`), video (`mp4`/`mov`), or paste field notes. Stage 01 parses and extracts granular anchors immediately without requiring a paid cloud VLM key.
- **Parser Provenance Badges**: Each slice displays whether it was parsed by `PP-StructureV3 Docker` or the `Local Parser`, alongside rendered Markdown tables, LaTeX formulas, figure crops, audio waveform clips, and video keyframes.
- **Curate First, Structure Second**: Filter slices by extracted content type (Text, Image, Table, Formula, Audio, Video), theme, or high-frequency cue. Uploading a new source cleanly resets active Stage 01 filters so newly extracted slices appear immediately.

### Stage 02 · Ontology (`本体框架`)
- **Cross-Source Balanced Sampling**: `ontology-architect` uses deterministic round-robin stratified sampling across **all active sources** and modalities (plus a full source coverage manifest) so no single early document dominates lens induction.
- **3-Lens Induction & Instant Switching**: Induce 3 domain-specific analytical lenses from your curated slices and switch perspectives in milliseconds without re-extracting the underlying evidence.

### Stage 03 · Knowledge Graph (`知识图谱`)
- **Deterministic One-Click KG Build**: Click **Build Knowledge Graph** (`一键构建知识图谱`) in the empty canvas or **Build Graph / Rebuild Graph** in the top toolbar to invoke `POST /api/projects/:projectId/graph/build` directly. If Stage 02 is still in cold start, the backend automatically induces lenses first before running extraction and epistemic auditing.
- **Adaptive Cross-Source Batching & Partial Persistence**: Large multi-paper corpora are partitioned into source-interleaved batches with configurable timeouts (`FIELDNOTES_KG_BATCH_TIMEOUT_MS`), bounded retries, and atomic per-batch persistence — preserving already-extracted batches even if a later batch times out.
- **Epistemic Clarity (Zero Approval Clutter)**: Solid edges represent directly **Observed** relations; amber dashed edges highlight **Tension** and **Hypothesis** links. Click any node or edge to inspect its inline multimodal evidence dossier and export traceable Markdown briefs.

---

## Built-in Walkthrough: `Case #04`

FieldNotes ships pre-seeded with **Case #04 · East Alley Nighttime Mobility & Lighting Audit** (`案例 #04 · 东巷夜间出行与照明审计`):
- **5 multimodal sources** across all 4 media types (municipal work order PDF `#WO-612`, resident audio interview, site photos, nighttime walk-through video, and field notes) and **11 curated slices**.
- Demonstrates how a daytime work order claiming "repaired & closed" contradicts nighttime audio/video evidence of the intermittent **R-04 photocell relay** and resident detours onto **South Street**.
- Immediately playable and inspectable on first launch with zero configuration.

---

## CLI / ACP Compliance & Security Guarantees

1. **Strict Subprocess Hygiene**:
   - Host CLI binaries (`agy`, `codex`, `pi`, `gemini`, `claude`) are resolved by scanning `PATH` with `X_OK` checks and executed exclusively via `execFile`/`spawn` with `shell: false` and explicit `string[]` arguments.
   - `NODE_OPTIONS` is stripped from child environments; each execution runs in an isolated temporary directory cleaned up in `finally`; timeouts and aborts enforce `SIGTERM` → grace period → `SIGKILL` with capped stdout/stderr buffers.
2. **Zero Credential Scraping (Google Clause 6 & OAuth Compliant)**:
   - FieldNotes **never** reads, parses, copies, or wraps raw OAuth credential files (`~/.codex/auth.json`, `~/.gemini/oauth_creds.json`, `~/.claude*`, or consumer Google One `agy` OAuth tokens).
   - Host CLIs are invoked only through their official CLI / ACP interfaces (`agy acp`, `codex`, `claude -p`, `gemini`, `pi`).
3. **Loopback MCP & Origin Protections**:
   - The local MCP bridge (`/api/mcp`) is designed for `127.0.0.1` loopback connections and supports optional bearer authentication via `FIELDNOTES_MCP_TOKEN`.
   - Frontend `requestJson` inspects HTTP `Content-Type` and response bodies before `JSON.parse` so transient proxy HTML pages (502/503/504 or SPA fallbacks) never crash the UI with raw `Unexpected token '<'` errors, and retries transient gateway errors with bounded exponential backoff.

---

## Key Environment Variables

See [`.env.example`](.env.example) for the complete annotated template:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `FIELDNOTES_CLI_HARNESS` | *(auto-detect)* | Pin preferred host CLI (`agy`, `codex`, `pi`, `gemini`, `claude`) |
| `FIELDNOTES_PP_STRUCTURE_URL` | `http://127.0.0.1:8080` | Local Docker `PP-StructureV3` service URL (`disabled` to force built-in local parser) |
| `FIELDNOTES_PP_STRUCTURE_BATCH_SIZE` | `2` | Pages per batch sent to Docker `PP-StructureV3` (keeps CPU hosts fast on dense PDFs) |
| `FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS` | `600000` | Per-batch socket & headers timeout (>= 600s) for Docker `PP-StructureV3` PDF parsing |
| `FIELDNOTES_GEMINI_TIMEOUT_MS` | `180000` | Timeout for optional Gemini API calls |
| `FIELDNOTES_KG_BATCH_TIMEOUT_MS` | `240000` | Per-batch timeout for Stage 03 KG extraction |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | *(optional)* | Optional paid cloud API keys (not needed for zero-key workflow) |
| `FIELDNOTES_MCP_TOKEN` | *(optional)* | Optional bearer token for `/api/mcp` outside loopback |

---

## Verification & Development Commands

```bash
# Type-check
npm run lint

# Run unit & integration test suites
npm test

# Production build
npm run build
```
