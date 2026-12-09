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

### 2. Start or Connect a PDF Layout & Vision Accelerator (Optional — Automatic Fallback Included)

FieldNotes features a **Unified Parser Accelerator Scheduler** (`FIELDNOTES_PARSER_ACCELERATOR=auto`) supporting **3 high-throughput acceleration channels** plus a zero-dependency **Built-in Local** (`pdfjs-dist` XY-cut) fallback:

#### Baseline — Local CPU Docker (`PP-StructureV3`)
```bash
npm run parser:up
npm run parser:health
```
- Runs on CPU (`linux/arm64` Apple Silicon & `linux/amd64`) bound strictly to loopback `127.0.0.1:8080`, caching weights in `pp_structure_models`.

#### Channel A — Local NVIDIA GPU Docker (`PP-StructureV3` CUDA)
```bash
npm run parser:up:gpu
npm run parser:health
# Stop GPU container when finished:
npm run parser:down:gpu
```
- Uses [`docker-compose.gpu.yml`](docker-compose.gpu.yml) (`services/pp-structure/Dockerfile.gpu`) with NVIDIA Container Toolkit (`PP_STRUCTURE_DEVICE=gpu`).
- `/health` advertises live GPU telemetry (`device: "gpu"`, `gpuAvailable: true`, `gpuName`, `recommendedBatchSize: 6`, `maxConcurrency: 2`), and the TypeScript client automatically upgrades from 2 pages/batch sequential to **6+ pages/batch with parallel batch workers** while preserving exact ascending page order.

#### Channel B — Remote / Google Colab GPU (`PP-StructureV3` + Bearer Token)
1. Open [`docs/colab/pp_structure_v3_gpu_server.ipynb`](docs/colab/pp_structure_v3_gpu_server.ipynb) in Google Colab (T4 / L4 / A100 runtime) or run `services/pp-structure/app.py` on any remote CUDA server with `PP_STRUCTURE_V3_TOKEN` set.
2. Point FieldNotes at your tunnel URL in `.env`:
   ```bash
   FIELDNOTES_PP_STRUCTURE_URL=https://<your-colab-tunnel-url>
   PP_STRUCTURE_V3_TOKEN=<your-generated-bearer-token>
   ```
- Constant-time `Authorization: Bearer <token>` authentication protects both `/health` and `/layout-parsing`; tokens are strictly redacted from all logs, status payloads, and fallback diagnostics.

#### Channel C — Mac Studio / Apple Silicon Local VLM & Host CLI Vision (No Docker Needed)
- **Channel C1 · Local OpenAI-Compatible VLM (`mlx_vlm`, Ollama, LM Studio)**:
  ```bash
  # Example: Apple Silicon MLX-VLM server, Ollama (/v1), or LM Studio (/v1)
  FIELDNOTES_LOCAL_VLM_URL=http://127.0.0.1:8000/v1
  FIELDNOTES_LOCAL_VLM_MODEL=mlx-community/Qwen2.5-VL-7B-Instruct-4bit
  ```
- **Channel C2 · Zero-API-Key Host CLI Vision (`agy`, `codex`, `gemini`, `pi`, `claude`)**:
  - When a native PDF rasterizer (`pdftoppm` via `brew install poppler`, `pymupdf`, or `gs`) and a signed-in vision-capable Host CLI (`agy` ACP, `codex`, `gemini` ACP, `pi`, or `claude`) are present on your host, FieldNotes rasterizes pages in isolated temp directories (always cleaned up in `finally`) and extracts GFM Markdown tables, validated LaTeX equations, and high-fidelity chart/figure captions with zero cloud API keys.
- **Seamless Automatic Fallback**: In `auto` (and explicit) modes, if any accelerator times out or is offline, FieldNotes automatically falls back through `Selected Accelerator → PP-StructureV3 (if healthy) → Built-in Local` without dropping uploads, recording exact `parserMode`, `accelerator`, `elapsedMs`, `fallbackUsed`, `fallbackReason`, and `attemptedChain` provenance on every anchor.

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
| `FIELDNOTES_PARSER_ACCELERATOR` | `auto` | Unified PDF accelerator mode (`auto`, `pp_structure_gpu`, `pp_structure_remote`, `local_vlm`, `host_cli_vision`, `pp_structure_cpu`, `builtin`) |
| `FIELDNOTES_PP_STRUCTURE_URL` | `http://127.0.0.1:8080` | Local CPU/GPU Docker or Remote/Colab `PP-StructureV3` service URL (`disabled` to turn off) |
| `PP_STRUCTURE_V3_TOKEN` | *(optional)* | Bearer token sent on `/health` and `/layout-parsing` for remote/Colab GPU servers (strictly redacted) |
| `FIELDNOTES_PP_STRUCTURE_BATCH_SIZE` | *(adaptive: `2` CPU / `6`+ GPU)* | Pages per batch sent to `PP-StructureV3` |
| `FIELDNOTES_PP_STRUCTURE_CONCURRENCY` | *(adaptive: `1` CPU / `2`+ GPU)* | Parallel worker concurrency (`1..6`) for remaining `PP-StructureV3` page batches |
| `FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS` | `600000` | Per-batch socket & headers timeout (>= 600s) for `PP-StructureV3` PDF parsing |
| `FIELDNOTES_LOCAL_VLM_URL` | *(optional)* | Local OpenAI-compatible VLM URL (`mlx_vlm.server`, Ollama `/v1`, LM Studio `/v1`) |
| `FIELDNOTES_LOCAL_VLM_MODEL` | *(auto-first)* | Model ID for local OpenAI-compatible VLM extraction |
| `FIELDNOTES_VISION_CLI_HARNESS` | *(auto-detect)* | Pin or `disabled` zero-key Host CLI Vision harness (`agy`, `codex`, `gemini`, `pi`, `claude`) |
| `FIELDNOTES_VISION_RENDER_DPI` | `150` | Host PDF-to-PNG rasterization DPI (`96..300`) for Local VLM & Host CLI Vision |
| `FIELDNOTES_VISION_BATCH_PAGES` | *(adaptive: `1` for `agy`/others, `2` for `gemini`)* | Pages per vision turn (`1..4`); `agy` defaults to `p1/c3` (`batchPages=1, concurrency=3`) |
| `FIELDNOTES_VISION_CONCURRENCY` | *(adaptive: `3` for `agy`, `2` for others)* | Bounded parallel worker concurrency (`1..6`) for Local VLM & Host CLI Vision |
| `FIELDNOTES_VISION_TIMEOUT_MS` | `90000` | Per-batch timeout (ms) for Local VLM & Host CLI Vision |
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
