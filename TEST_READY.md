# E2E Test Suite Readiness Manifest (`TEST_READY.md`)

- **Status**: **READY (`Round 3 Gate: 5/5 PASS + Forensic Auditor CLEAN`)**
- **Track**: E2E Testing Track (`[Owned: E2E]`: `TEST_INFRA.md`, `playwright.config.ts`, `tests/e2e/**`, `TEST_READY.md`)
- **Design & Traceability Specification**: [`TEST_INFRA.md`](file:///home/antigravity/archiejc/Fieldnotes-Agents/TEST_INFRA.md)
- **Playwright Configuration**: [`playwright.config.ts`](file:///home/antigravity/archiejc/Fieldnotes-Agents/playwright.config.ts) (`@playwright/test@1.65.1`, `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`)
- **Opaque-Box & Zero-`/tmp` Guarantees**:
  - **`0` repo code/type imports** from `src/**` or `server/**` across all `24` TypeScript files (`playwright.config.ts` + `10` helpers + `13` spec files).
  - **`0` `/tmp` or `/var/tmp` writes**: every artifact, transform cache, PGlite database, blob directory, and `codex` CLI shim is confined to `$FIELDNOTES_E2E_SCRATCH_DIR` / `$TMPDIR` under `/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id>` (`chmod 0700`).
  - **`320 / 320` Playwright E2E specs** have `>= 2` direct `expect(...)` assertions (`2,419` direct spec `expect` calls, `0` `.skip`/`.only`/`.todo`).
  - **`8 / 8` standalone harness self-tests** passing in `tests/e2e/helpers/__self_test__.ts` (excluded from Playwright `testMatch`).

---

## 1. Runner Commands (Zero-`/tmp` Scratch Isolation)

Always allocate an isolated `0700` scratch directory under `/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id>` and export both `TMPDIR` and `FIELDNOTES_E2E_SCRATCH_DIR` before invoking Playwright or `tsx`:

```bash
export SCRATCH="/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<run-id>"
mkdir -p -m 700 "$SCRATCH"
```

### 1.1 Pre-Flight Typecheck, Harness Self-Test & Discovery
```bash
# TypeScript 7 check across repo + E2E suite (0 errors)
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npm run lint

# Standalone E2E Harness & Chromium HTTP 206 Range Self-Test (8/8 tests)
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx tsx --test tests/e2e/helpers/__self_test__.ts

# Playwright Suite Discovery (320 tests in 13 files)
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx playwright test --list
```

### 1.2 Sequential Tier-by-Tier Execution (Recommended for Wave 4 `M6` Phase 1)
```bash
# Tier 1: Happy-Path Feature Coverage (138 tests = 6 × 23 features F01–F23)
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx playwright test --project=tier1

# Tier 2: Boundary, Negative & Security Coverage (138 tests = 6 × 23 features F01–F23)
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx playwright test --project=tier2

# Tier 3: Cross-Feature Pairwise/Triplet Combinations (30 tests [T3-01..T3-30])
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx playwright test --project=tier3

# Tier 4: Real-World Researcher Browser + SSE + Range Journeys (14 tests [T4-01..T4-14])
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx playwright test --project=tier4
```

### 1.3 Full Suite Execution (`320` Tests Across All 4 Projects) & Scratch Cleanup
```bash
TMPDIR="$SCRATCH" FIELDNOTES_E2E_SCRATCH_DIR="$SCRATCH" npx playwright test

# Mandatory scratch teardown after verification completes
rm -rf "$SCRATCH" && test ! -e "$SCRATCH"
```

### 1.4 Expected Server Entrypoint & Environment Contract (`serverHarness.ts`)
`tests/e2e/helpers/serverHarness.ts` spawns `npx tsx server/index.ts` per isolated server instance with:
- `HOST=127.0.0.1` and an OS-allocated ephemeral `PORT` (polls `GET /api/health` until HTTP `200` `{ ok: true }`)
- `DATA_DIR`, `FIELDNOTES_DATA_DIR`, `FIELDNOTES_PGDATA_DIR`, `FIELDNOTES_BLOBS_DIR`, `FIELDNOTES_MASTER_KEY` (`64` hex chars), `DISABLE_HMR=true`, and `TMPDIR` isolated under `$SCRATCH`
- Scrubbed ambient cloud/API env vars (`DATABASE_URL=""`, `S3_BUCKET=""`, `GEMINI_API_KEY=""`, `GOOGLE_API_KEY=""`, `OPENAI_API_KEY=""`, `GOOGLE_APPLICATION_CREDENTIALS=""`, `GOOGLE_CLOUD_PROJECT=""`) unless overridden via `spawnIsolatedServer({ envOverrides })`.

---

## 2. Coverage Summary

| Tier / Suite | Project Flag | Spec Files | Test Count | Required Threshold | Status |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Tier 1 — Happy-Path Feature Coverage (`F01`–`F23`)** | `--project=tier1` | `4` (`tests/e2e/tier1/*.spec.ts`) | **`138`** (`6` / feature) | `>= 115` (`>= 5` / feature) | **READY** |
| **Tier 2 — Boundary, Negative & Security (`F01`–`F23`)** | `--project=tier2` | `4` (`tests/e2e/tier2/*.spec.ts`) | **`138`** (`6` / feature) | `>= 115` (`>= 5` / feature) | **READY** |
| **Tier 3 — Cross-Feature Pairwise/Triplet Workflows** | `--project=tier3` | `3` (`tests/e2e/tier3/*.spec.ts`) | **`30`** (`[T3-01]`..`[T3-30]`) | `>= 25` | **READY** |
| **Tier 4 — Full Browser + SSE + Range Researcher Journeys** | `--project=tier4` | `2` (`tests/e2e/tier4/*.spec.ts`) | **`14`** (`[T4-01]`..`[T4-14]`) | `>= 12` | **READY** |
| **Total Opaque-Box Playwright E2E Suite** | *(all projects)* | **`13` spec files** | **`320`** | **`>= 267`** | **READY** |
| **Standalone E2E Infrastructure Self-Test** | `npx tsx --test` | `tests/e2e/helpers/__self_test__.ts` | **`8 / 8`** | `100%` passing | **PASS** |

---

## 3. Feature Checklist (`F01`–`F23`)

- [x] **`F01` — Workspace, NPM & TS7 Build Hygiene** (`Tier 1`: `6` in `tier1/f01_f06_foundation_workspace.spec.ts`; `Tier 2`: `6` in `tier2/f01_f06_foundation_bounds.spec.ts`; static asset serving, `DISABLE_HMR=true`, `NODE_ENV=production`, `DATA_DIR` isolation, `404` & URL-encoding bounds)
- [x] **`F02` — Isomorphic PGlite+pgvector / Postgres Engine** (`Tier 1`: `6` in `tier1/f01_f06_foundation_workspace.spec.ts`; `Tier 2`: `6` in `tier2/f01_f06_foundation_bounds.spec.ts`; disk persistence across `server.restart()`, `memory://` & `MEMORY://` virtual URIs, invalid `DATABASE_URL` fail-fast, restart seed idempotency, concurrent vector queries)
- [x] **`F03` — 19-Table Relational, Vector & Graph Schema** (`Tier 1`: `6` in `tier1/f01_f06_foundation_workspace.spec.ts`; `Tier 2`: `6` in `tier2/f01_f06_foundation_bounds.spec.ts`; full 19-table export verification, 10 `PP-Structure` anchor kinds + `bbox` + `structuredPayload`, cascade delete cleanup, `mergedIntoId` & `edgeNature` integrity)
- [x] **`F04` — Isomorphic `BlobStorageAdapter`** (`Tier 1`: `6` in `tier1/f01_f06_foundation_workspace.spec.ts`; `Tier 2`: `6` in `tier2/f01_f06_foundation_bounds.spec.ts`; `200` & `206 Partial Content` byte/suffix/open Range streaming, `HEAD` headers, project blob purge, `../` & `%2e%2e%2f` traversal `400` block, `.meta.json`/`.tmp` sidecar guard, RFC 9110 `416` bounds)
- [x] **`F05` — Multi-Project Lifecycle & Case #04 Auto-Seeder** (`Tier 1`: `6` in `tier1/f01_f06_foundation_workspace.spec.ts`; `Tier 2`: `6` in `tier2/f01_f06_foundation_bounds.spec.ts`; exact Case #04 seed parity, create/activate/switch/delete project, `<10ms` zero-LLM lens projection, portable JSON export, last-project delete fallback)
- [x] **`F06` — Domain & Shared API Contract Extensions** (`Tier 1`: `6` in `tier1/f01_f06_foundation_workspace.spec.ts`; `Tier 2`: `6` in `tier2/f01_f06_foundation_bounds.spec.ts`; `/api/bootstrap` `StudioState` parity, 5 deliverable kinds, `includeSuggestedInGraph`, idempotent double `POST .../sources/preset`, unknown `lensId`/`projectId`/`presetId` `400`/`404` bounds)
- [x] **`F07` — Encrypted 4-Slot `ModelRouter` & Provider Adapters** (`Tier 1`: `6` in `tier1/f07_f11_models_stage01.spec.ts`; `Tier 2`: `6` in `tier2/f07_f11_models_stage01_neg.spec.ts`; `aes-256-gcm` key encryption & `••••` masking, `openai_compatible` Tier 1/2/3 JSON schema fallbacks, `codex_cli` execution, `384`/`768`/`1536` MRL embedding normalization, `rejectDimensionsParam` retry)
- [x] **`F08` — Skill 0: `model-onboarding`** (`Tier 1`: `6` in `tier1/f07_f11_models_stage01.spec.ts`; `Tier 2`: `6` in `tier2/f07_f11_models_stage01_neg.spec.ts`; zero-model boot check, Google Clause 6 `agy` OAuth compliance notice, `codex-status` logged-in/logged-out/missing-binary probes, `/api/models/test`, `codex_cli` text-only slot `400` guardrails)
- [x] **`F09` — Pluggable `ModalityParserAdapter`** (`Tier 1`: `6` in `tier1/f07_f11_models_stage01.spec.ts`; `Tier 2`: `6` in `tier2/f07_f11_models_stage01_neg.spec.ts`; PDF tables/formulas/pages, WAV ASR + acoustic events + ranges, PNG `0..100` BBoxes, MP4 keyframes + ranges, zero-LLM deterministic text note parser, `0`-byte & `.exe` rejection)
- [x] **`F10` — Skill 1: `multimodal-slicer` (Curate-First)** (`Tier 1`: `6` in `tier1/f07_f11_models_stage01.spec.ts`; `Tier 2`: `6` in `tier2/f07_f11_models_stage01_neg.spec.ts`; slice provenance, dynamic `projectThemes` & `epistemic_boundary`, strict Curate-First `0` KG nodes on upload, HTTP `428 MODEL_NOT_CONFIGURED` on unbound `multimodal_ingest`)
- [x] **`F11` — Skill 2: `curation-scoper`** (`Tier 1`: `6` in `tier1/f07_f11_models_stage01.spec.ts`; `Tier 2`: `6` in `tier2/f07_f11_models_stage01_neg.spec.ts`; hybrid metadata + `pgvector` semantic scoping, `slices[].focused` & `sources[].included` sync, `__E2E_ZERO_MATCH__` safeguard, `focusOnlySliceIds: []`, `resetFilters: true`)
- [x] **`F12` — Skill 3: `ontology-architect`** (`Tier 1`: `6` in `tier1/f12_f16_ontology_kg_synth.spec.ts`; `Tier 2`: `6` in `tier2/f12_f16_ontology_kg_neg.spec.ts`; cold-start 3 comparative lenses over shared pool, custom entity/relation evolution incrementing `schemaVersion`, `0`-focused-slice Curate-First block, duplicate type dedup)
- [x] **`F13` — Skill 4: `kg-extractor-resolver`** (`Tier 1`: `6` in `tier1/f12_f16_ontology_kg_synth.spec.ts`; `Tier 2`: `6` in `tier2/f12_f16_ontology_kg_neg.spec.ts`; union extraction on focused slices, cross-modal `Wall Relay Cabinet R-04` entity co-reference resolution, collision-free `940×500` `(layoutX, layoutY)`, `user_graph_overrides` enforcement)
- [x] **`F14` — Skill 5: `epistemic-auditor`** (`Tier 1`: `6` in `tier1/f12_f16_ontology_kg_synth.spec.ts`; `Tier 2`: `6` in `tier2/f12_f16_ontology_kg_neg.spec.ts`; cross-source `tension` & `hypothesis` inference, `EvidenceGapAction[]` diagnostics, non-resurrection of dismissed/promoted edges on re-audit)
- [x] **`F15` — Skill 6: `graph-curator`** (`Tier 1`: `6` in `tier1/f12_f16_ontology_kg_synth.spec.ts`; `Tier 2`: `6` in `tier2/f12_f16_ontology_kg_neg.spec.ts`; pure natural-language `merge_node`, `rename_node`, `retype_node`, `delete_edge`, `set_edge_nature` persisted to `user_graph_overrides`, self-merge/cycle/missing-target guards, lens-switch persistence)
- [x] **`F16` — Skill 7: `grounded-synthesizer`** (`Tier 1`: `6` in `tier1/f12_f16_ontology_kg_synth.spec.ts`; `Tier 2`: `6` in `tier2/f12_f16_ontology_kg_neg.spec.ts`; all 5 deliverable kinds, `v1 -> v2` section-level inline rewrite with `parentArtifactId`, deterministic stripping of hallucinated `citedNodeIds`/`citedEdgeIds`, traced Markdown download)
- [x] **`F17` — `TopNav.tsx` Project Switcher Capsule** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; Liquid Glass capsule switch/create/export JSON in Chromium, **zero settings gear icons**, `Escape`/outside-click close, keyboard stage tab navigation, reload persistence)
- [x] **`F18` — Multimodal Upload & HTTP `Range` Playback** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; browser `AddSourceModal` PDF/WAV/PNG/MP4 upload, dynamic `projectThemes` chart, real `206 Partial Content` WAV/MP4 segment playback + seed fallback, `428` onboarding surface, blank-note `[role="alert"]`)
- [x] **`F19` — `OntologyStage.tsx` Cold-Start Card & Dynamic Lenses** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; cold-start `focusedSliceCount` & 1-click lens induction streaming `SK3->SK4->SK5`, dynamic lens pills `<10ms` switch, `0`-focused-slice disable guard, provenance accordion)
- [x] **`F20` — `GraphStudioStage.tsx` Server Layout & Epistemic Edges** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; `<svg viewBox="0 0 940 500">` server `(layoutX, layoutY)`, solid `observed` vs amber dashed `tension`/`hypothesis` (`stroke-dasharray="5 4"`), **zero approval/reject buttons**, `Graph Evidence Dossier` & legend filtering)
- [x] **`F21` — `AgentRail.tsx` `SidekickModelSetupCard` & `App.tsx` SSE** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; inline 4-slot `SidekickModelSetupCard`, Google Clause 6 `agy` warning, OpenAI `baseURL` test/save, live SSE `workingState` + `PageUpdateNotice`, `SidekickDeliverableCard` citation chip jump, outside-click non-collapse guard)
- [x] **`F22` — `sidekick-orchestrator` SSE Streaming Router** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; `text/event-stream` ordered `step_plan` -> `step_progress` -> `state_patch`/`page_update` -> `message_final`, `SK3->SK4->SK5` chaining, Skill 0 fallback on unconfigured slot, client mid-stream `AbortController.abort()`)
- [x] **`F23` — Unified Express+Vite Server & REST/SSE/Range API** (`Tier 1`: `6` in `tier1/f17_f23_ui_sse_server.spec.ts`; `Tier 2`: `6` in `tier2/f17_f23_ui_sse_server_neg.spec.ts`; single-port SPA + `/api/*` REST/SSE/`206` Range in dev & `NODE_ENV=production`, `>500 KB` multipart uploads, graceful `SIGTERM`, JSON `404` on unknown `/api/*`, malformed JSON `400`, concurrent API+SSE+Range stability)
- [x] **Cross-Feature & End-to-End Researcher Journeys (`Tier 3` & `Tier 4`)** (`30` pairwise/triplet workflows in `tier3/{multimodal_to_lenses,governance_evolution_locks,synthesis_export_isolation}.spec.ts` + `14` full Chromium + Range + SSE research studies in `tier4/{clinical_and_urban_journeys,infra_archive_grid_journeys}.spec.ts`)
