# Fieldnotes-Agents — Opaque-Box E2E Test Infrastructure & Coverage Design Index (`TEST_INFRA.md`)

## 1. Architectural Principles & Non-Negotiable Guardrails

1. **100% Opaque-Box Isolation (`ZERO` Repo Code Imports)**:
   - No file under `playwright.config.ts` or `tests/e2e/**` may import (neither value import nor `import type`) any module from `src/**` or `server/**`.
   - Every E2E test interacts with `Fieldnotes-Agents` strictly as an external researcher / HTTP client via:
     - Public REST & HTTP `206` Range endpoints (`PROJECT.md § Interface Contracts § 3`)
     - Public Sidekick SSE stream (`POST /api/projects/:projectId/sidekick/stream`, `text/event-stream`)
     - Server process environment variables & CLI startup (`npx tsx server/index.ts`)
     - Real Chromium browser UI (`@playwright/test@1.65.1`, `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`)
2. **Zero-`/tmp` Scratch Discipline**:
   - **NEVER** use `/tmp` or `/var/tmp` (`TMPDIR`, Playwright transform cache, Playwright `outputDir`/reports, server `DATA_DIR`, PGlite WAL, or `codex` temp files).
   - All scratch directories, Playwright artifacts, per-worker PGlite databases, blob directories, and mock CLI shims MUST reside under `/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<run-or-worker-id>` (`chmod 0700`) with `TMPDIR`, `PLAYWRIGHT_TRANSFORM_CACHE_DIR`, and `PWTEST_CACHE_DIR` explicitly set, and be cleaned up on teardown.
3. **Per-Server Ephemeral Port & Storage Isolation**:
   - Never collide on port `3000` or repo `./.fieldnotes-data/`.
   - Every spawned server instance binds `HOST=127.0.0.1` on an OS-allocated free TCP `PORT` and sets **all** storage/encryption isolation env vars:
     - `DATA_DIR=<serverScratch>/fieldnotes-data`
     - `FIELDNOTES_DATA_DIR=<serverScratch>/fieldnotes-data`
     - `FIELDNOTES_PGDATA_DIR=<serverScratch>/fieldnotes-data/pgdata`
     - `FIELDNOTES_BLOBS_DIR=<serverScratch>/fieldnotes-data/blobs`
     - `FIELDNOTES_MASTER_KEY=<64-hex-char 32-byte key>`
     - `DISABLE_HMR=true`
     - `TMPDIR=<serverScratch>/tmp`
     - Scrubbed ambient cloud/API credentials (`DATABASE_URL=""`, `S3_BUCKET=""`, `GEMINI_API_KEY=""`, `GOOGLE_API_KEY=""`, `OPENAI_API_KEY=""`, `GOOGLE_APPLICATION_CREDENTIALS=""`, `GOOGLE_CLOUD_PROJECT=""`) unless a test explicitly injects an override via `spawnIsolatedServer({ envOverrides })`.
4. **Deterministic Offline LLM, Embedding & Codex CLI Fixtures**:
   - `tests/e2e/helpers/mockLlmServer.ts`: Local HTTP server implementing OpenAI-compatible `GET /v1/models`, `POST /v1/chat/completions` (Two-Layer Prompt Context Extractor + Recursive Strict JSON Schema Projector supporting all 8 skill/parser modules, 3-tier structured output fallbacks, error simulation, and toggleable hallucinated citation injection), `POST /v1/embeddings` (MRL-safe 16-topic orthogonal subspace + lexical residual embeddings preserving `>0.85` related EN/EN & EN/ZH cosine similarity and `~0.0` unrelated similarity across `384`, `768`, and `1536` dims), optional Gemini `/v1beta/models/*`, and `POST /__mock/synthesize`.
   - `tests/e2e/helpers/mockCodexCli.ts`: Executable `codex` shim script placed on child `PATH` (`<serverScratch>/bin/codex`) handling `codex login status` (`chatgpt`, `api_key`, logged-out exit `1`, or uninstalled `ENOENT`) and `codex exec --output-schema <schemaPath> -o <outputPath> -` bridged to `mockLlmServer`.
   - `tests/e2e/helpers/mediaFixtures.ts`: Deterministic pure-TypeScript byte-buffer generators for valid multi-page `%PDF-1.4`, `12s @ 24kHz` 16-bit PCM `WAV` (`~576 KB`), `320×200` CRC32-valid `PNG` with highlight BBoxes, and ISO BMFF H.264 Baseline `I_PCM` (`mb_type = 25`) `12s` `.mp4` (`~557 KB`) natively decoded and `Range`-seeked by `HeadlessChrome/159.0.8154.6`.

---

## 2. Directory & File Layout (`[Owned: E2E]`)

```text
/home/antigravity/archiejc/Fieldnotes-Agents/
├── TEST_INFRA.md                                    # This design index & traceability specification
├── TEST_READY.md                                    # Published ONLY after 5/5 Verifier Gate + Auditor CLEAN
├── playwright.config.ts                             # 4 projects (tier1..tier4), zero-/tmp scratch config
└── tests/
    └── e2e/
        ├── helpers/                                 # Shared opaque-box E2E infrastructure (0 src/server imports)
        │   ├── wireTypes.ts                         # Standalone REST/SSE/DTO interfaces & Case #04 expected constants
        │   ├── mediaFixtures.ts                     # Pure-TS PDF, WAV, PNG, MP4 & boundary/corrupt binary generators
        │   ├── mockLlmServer.ts                     # Schema-introspecting OpenAI/Gemini/Embedding mock HTTP server
        │   ├── mockCodexCli.ts                      # Executable mock `codex` CLI (`login status` & `exec`)
        │   ├── sseClient.ts                         # Typed HTTP POST `text/event-stream` SSE frame parser & timer
        │   ├── apiClient.ts                         # Typed opaque-box REST/Range/Multipart client wrapper
        │   ├── uiSelectors.ts                       # Resilient ARIA / Liquid Glass / SVG / Dock Playwright helpers
        │   ├── serverHarness.ts                     # Dynamic-port isolated `tsx server/index.ts` lifecycle manager
        │   ├── fixtures.ts                          # Playwright `test` & `expect` with `appServer`, `unconfiguredServer`, etc.
        │   └── __self_test__.ts                     # Standalone `npx tsx --test` harness & Chromium Range self-test
        ├── tier1/                                   # Tier 1: Happy-Path Feature Coverage (>=5/feature F01–F23, >=115 total)
        │   ├── f01_f06_foundation_workspace.spec.ts # F01–F06 happy-path specs (>=30 tests)
        │   ├── f07_f11_models_stage01.spec.ts       # F07–F11 happy-path specs (>=25 tests)
        │   ├── f12_f16_ontology_kg_synth.spec.ts    # F12–F16 happy-path specs (>=25 tests)
        │   └── f17_f23_ui_sse_server.spec.ts        # F17–F23 happy-path specs (>=35 tests)
        ├── tier2/                                   # Tier 2: Boundary, Negative & Security (>=5/feature F01–F23, >=115 total)
        │   ├── f01_f06_foundation_bounds.spec.ts    # F01–F06 boundary/negative specs (>=30 tests)
        │   ├── f07_f11_models_stage01_neg.spec.ts   # F07–F11 boundary/negative specs (>=25 tests)
        │   ├── f12_f16_ontology_kg_neg.spec.ts      # F12–F16 boundary/negative specs (>=25 tests)
        │   └── f17_f23_ui_sse_server_neg.spec.ts    # F17–F23 boundary/negative specs (>=35 tests)
        ├── tier3/                                   # Tier 3: Cross-Feature Pairwise Combinations (>=25 tests)
        │   ├── multimodal_to_lenses.spec.ts         # Upload/Note/Preset × Curation × Lenses × <10ms Switch
        │   ├── governance_evolution_locks.spec.ts   # Graph Curator Overrides × Incremental Evolution × Audit
        │   └── synthesis_export_isolation.spec.ts   # Synthesizer v1->v2 × Export × Multi-Project × 428->Setup->Retry
        └── tier4/                                   # Tier 4: Real-World Researcher Workflows (>=12 full browser+SSE journeys)
            ├── clinical_and_urban_journeys.spec.ts  # 6 end-to-end Chromium UI + Range + SSE research studies
            └── infra_archive_grid_journeys.spec.ts  # 6+ end-to-end Chromium UI + Range + SSE research studies
```

---

## 3. Shared Helper & Fixture Contracts (`tests/e2e/helpers/`)

All Tier 1–4 `*.spec.ts` files MUST import `{ test, expect }` and helper utilities exclusively from `../helpers/fixtures` (and sibling `../helpers/*` modules):

### 3.1 `fixtures.ts` (`test` & `expect`)
```ts
export interface FieldnotesFixtures {
  scratchDir: string;
  mockLlm: MockLlmServerHandle;
  mockCodex: MockCodexHandle;
  /** Live Fieldnotes server pre-configured with mockLlm across all 4 capability slots */
  appServer: RunningServerHandle;
  /** Typed opaque-box REST/Range/SSE client bound to appServer.origin */
  api: OpaqueApiClient;
  /** Factory to boot an isolated unconfigured or custom-env server (auto-cleaned after test) */
  spawnIsolatedServer: (opts?: SpawnServerOptions) => Promise<RunningServerHandle>;
}
```
- **Important**: Fixtures are lazy per Playwright's fixture graph — tests that only call `spawnIsolatedServer(...)` (such as zero-model `428` boot tests) do not pay to boot `appServer`, and `npx playwright test --list` evaluates zero fixtures!

### 3.2 Title Tagging Convention (Machine-Auditable Per-Feature Traceability)
- **Tier 1 (`tests/e2e/tier1/*.spec.ts`)**: Every `test(...)` title MUST include `[F01]` .. `[F23]` matching the primary feature under test (e.g., `test('[F05] Case #04 auto-seeds all 5 initial sources, 11 slices, 7 nodes, and 6 edges on fresh boot', ...)`). Each feature `F01`–`F23` MUST have **at least 5 (`>= 5`, target `5–6`)** distinct, self-contained tests in Tier 1.
- **Tier 2 (`tests/e2e/tier2/*.spec.ts`)**: Every `test(...)` title MUST include `[F01]` .. `[F23]` matching the primary feature boundary/negative contract under test (e.g., `test('[F10] binary PDF upload returns HTTP 428 MODEL_NOT_CONFIGURED when multimodal_ingest is unbound', ...)`). Each feature `F01`–`F23` MUST have **at least 5 (`>= 5`, target `5–6`)** distinct boundary/negative/corner tests in Tier 2.
- **Tier 3 (`tests/e2e/tier3/*.spec.ts`)**: Every `test(...)` title MUST include `[T3-XX]` and reference the interacting feature pair/triplet (e.g., `test('[T3-01] [F10×F11×F12] Upload PDF + WAV -> hybrid pgvector scope -> cold-start 3 lenses -> <10ms switch', ...)`), total **`>= 25`** tests.
- **Tier 4 (`tests/e2e/tier4/*.spec.ts`)**: Every `test(...)` title MUST include `[T4-XX]` and the domain scenario name (e.g., `test('[T4-01] Hospital Night-Shift Handoff Audit: multimodal upload, Range audio review, lens induction, graph curation, and v2 brief export', ...)`), total **`>= 12`** full browser + SSE researcher journeys.

---

## 4. Feature-by-Feature Coverage Matrix (`F01`–`F23`)

| Feature | Summary (`PROJECT.md`) | Tier 1 Happy-Path Focus (`>= 5` tests) | Tier 2 Boundary / Negative Focus (`>= 5` tests) |
| :--- | :--- | :--- | :--- |
| **`F01`** | Workspace, NPM & TS7 Build Hygiene | Prod static `/src/assets/images/*.jpg` serving (`east_alley_night_lamp`, `junction_box_inspection`), `index.html` Liquid Glass CSS bundle, `DISABLE_HMR=true` stability, clean workspace isolation (`.fieldnotes-data` stays in `DATA_DIR`), `NODE_ENV=production` serving | Missing static asset `404` (not SPA HTML masking broken images where applicable / clean status), malformed URL encoding on static paths, query-string cache-busting on Case #04 assets, rapid concurrent static asset fetches, zero repo root `.fieldnotes-data` leakage |
| **`F02`** | Isomorphic PGlite+pgvector / Postgres Engine | `GET /api/health` `storageMode: 'pglite'`, persistence across full `server.restart()` on disk `FIELDNOTES_PGDATA_DIR`, `memory://` virtual URI boot (`storageMode: 'pglite'`, zero disk dir), `MEMORY://<id>` case-insensitive virtual URI bypassing `DATABASE_URL`, concurrent read queries under load | Invalid `DATABASE_URL` fail-fast startup diagnostic (non-zero exit, no silent data loss), `memory:/single-slash` non-virtual handling, restart idempotency (no duplicate seed rows on 2nd/3rd boot), parallel slice vector queries without PGlite transaction deadlock, empty `DATABASE_URL="   "` whitespace fallback to PGlite |
| **`F03`** | 19-Table Relational, Vector & Graph Schema | Export bundle verification of all schema groups (`projects`, `sources`, `sourceAnchors` with 10 `PP-Structure` kinds + `bbox` + `structuredPayload`, `themes`, `slices`, `ontologyPool` + `memberships`, `knowledgeGraph` `canonicalNodes`/`mentions`/`relations`/`tripleSlices`/`overrides`, `artifacts`, `agentMessages`) | Cascade delete cleanup on `DELETE /api/projects/:id` (zero orphaned sources/slices/nodes/artifacts), normalized `0..100` `bbox` bounds, nullable anchor fields (`pageNo`, `startSec`, `endSec`, `speaker`), `mergedIntoId` schema integrity, `edgeNature` enum persistence (`observed \| tension \| hypothesis`) |
| **`F04`** | Isomorphic `BlobStorageAdapter` | Local `blobMode: 'local'` upload & `readBlob` round-trip, `200 OK` full media stream (`Accept-Ranges: bytes`), `206 Partial Content` (`bytes=0-1023`, `bytes=4096-8191`, suffix `bytes=-512`, open-ended `bytes=2048-`), `HEAD` media headers, project deletion purging project blobs on disk | Path traversal (`../`, `%2e%2e%2f`, backslash `..\\`) → `400`, sidecar `.meta.json` / `.tmp` filename stabilization & direct sidecar access rejection → `400`/`404`, Unicode & `>120`-char filename truncation safety, RFC 9110 `416 Range Not Satisfiable` (`bytes=99999999-`, inverted `bytes=500-100`, multipart `bytes=0-1,2-3`), missing/blobless source `/media` → `404` |
| **`F05`** | Multi-Project Lifecycle & Case #04 Auto-Seeder | Exact Case #04 seed parity (`case-04-east-alley`, 5 sources, 11 slices, `contradiction:7`/`hardware:6`/`mobility:4`, 3 lenses, 7 nodes + `FIXED_COORDS`, 14 mentions, 6 edges, `ART-CASE04-V1`, `MSG-01`), create blank project (`ontologyColdStart: true`, `schemaVersion: 0`), activate/switch project, `<10ms` `switchProjectLens` (`elapsedMs < 50` over HTTP, server `elapsedMs < 10`), `GET /api/projects/:id/export` portable JSON | Blank/whitespace project title defaults to `'Untitled Research Project'`, `POST /api/projects/nonexistent/activate` → `404`, `DELETE /api/projects/nonexistent` → `404`, deleting active project switches cleanly to remaining project, deleting the LAST project auto-creates fallback blank project so active workspace never crashes |
| **`F06`** | Domain & Shared API Contract Extensions | `GET /api/bootstrap` full `StudioState` contract parity, 5-kind `DeliverableKind` (`timeline` mapped cleanly to `activeArtifactKind: 'custom'`), `artifactHistory` descending vs export `artifacts` ascending order, dual `workspace` + `workspaceSnapshot` in export bundle, `includeSuggestedInGraph` 7-node vs 6-node projection | Unknown `lensId` on `POST .../ontology/lens` → `404`, unknown `projectId` on `/workspace` & `/export` → `404`, idempotent double `POST .../sources/preset` (`PRESET-IMG-RELAY` called twice never duplicates `SRC-06` or `SLC-12..13`), unknown `presetId` → `400`/`404`, `CurationPatchRequest` reconciling `sourceFilterId` vs incompatible `modalityFilter` |
| **`F07`** | Encrypted 4-Slot `ModelRouter` & Provider Adapters | `POST /api/models/providers` + `POST /api/models/bindings` across all 4 slots, API key masking (`maskedApiKey: '••••...'`, plaintext key NEVER returned in `GET /api/models/status` or DB plaintext check), `openai_compatible` Tier 1 `json_schema` execution, `codex_cli` execution on `fast_extract` & `deep_reasoning`, encrypted provider persistence across server restart (`FIELDNOTES_MASTER_KEY`) | `openai_compatible` Tier 2 (`force_tier2` `json_object`) fallback success, Tier 3 (`force_tier3` markdown-fenced JSON) fallback success, embedding `384`-dim zero-pad & `1536`-dim prefix truncation (`fixedEmbeddingDims`), `rejectDimensionsParam` retry without `dimensions`, upstream LLM `401`/`500` surfaced cleanly without crashing server |
| **`F08`** | Skill 0: `model-onboarding` | Clean zero-env boot reports `configured: false` & `allSlotsConfigured: false`, `GoogleComplianceNotice` contains Clause 6 `agy` OAuth ban warning + AI Studio / Vertex ADC / Cloud Credits guidance, `GET /api/models/codex-status` probes logged-in `codex_cli`, `POST /api/models/test` returns `{ ok: true, latencyMs, detectedModels }`, chat prompt `"配置模型"` / `"model setup"` emits `modelSetupCard: true` | Reject binding `codex_cli` to `multimodal_ingest` (`400`), reject binding `codex_cli` to `embedding` (`400`), `GET /api/models/codex-status` when `codex` binary is absent (`installed: false`, no 500), `GET /api/models/codex-status` when logged out (`loggedIn: false`, exit `1` handled cleanly), `POST /api/models/test` against unreachable/unauthorized URL returns `{ ok: false }` cleanly |
| **`F09`** | Pluggable `ModalityParserAdapter` | Upload PDF → extracts `paragraph`, `table` (`markdownTable`), `formula` (`latex`) + `pageNo`; upload WAV → extracts `speaker_turn` + `audio_event` + `[startSec, endSec]`; upload PNG → extracts `image_region` with `0..100` `bbox`; upload MP4 → extracts `video_keyframe` + `[startSec, endSec]` + `scene`; paste text note → deterministic `paragraph`/`speaker_turn` anchors | Zero-byte file upload rejected (`400`/`422`), unsupported MIME/extension (e.g. `.exe` / `application/x-msdownload`) rejected (`400`/`415`), missing `file` field in multipart upload (`400`), empty/whitespace note `content` or `title` rejected (`400`), note ingestion succeeds even when all 4 LLM slots are unconfigured! |
| **`F10`** | Skill 1: `multimodal-slicer` (Curate-First) | Upload creates `DataSlice[]` with `headline`, `summary`, `signals`, `themes`, non-empty `boundary` (`epistemic_boundary`), real anchor provenance (`pageNo`/`audioRangeSec`/`videoRangeSec`/`regionId`), dynamically creates/extends `projectThemes` (`label` + `takeaway`), sets `hasBlob: true` & `mediaUrl`, and **strictly preserves Curate-First** (`0` ontology/KG nodes/edges created on blank project!) | HTTP `428 MODEL_NOT_CONFIGURED` (`requiredSlot: 'multimodal_ingest'`, `modelStatus`) when uploading PDF/WAV/PNG/MP4 on unconfigured server, sequential uploads in blank project still keep `ontologyColdStart: true` & `nodeCount: 0` (strict Curate-First), Unicode/CJK titles & content preserved intact, concurrent/back-to-back uploads assign collision-free slice/anchor IDs, failed upstream LLM upload leaves DB consistent without partial zombie slices |
| **`F11`** | Skill 2: `curation-scoper` | Sidekick natural-language scoping in Stage 01 updates `slices[].focused`, syncs `sources[].included`, combines modality/theme/signal filters with `pgvector` semantic similarity (related hardware slices focused, unrelated slices unfocused), emits `PageUpdateNotice` (`stage: 'sources'`), and supports restoring full slice pool | Zero-match scoping query (`__E2E_ZERO_MATCH__` or impossible filter) does NOT crash and offers recovery/warning, scoping on blank project with `0` slices returns graceful guidance, `PATCH /api/projects/:id/curation` with unknown `sliceId`/`sourceId` handled safely, `focusOnlySliceIds: []` unfocuses all slices cleanly (`focusedSliceCount === 0`), rapid filter toggle + `resetFilters: true` restores all slices |
| **`F12`** | Skill 3: `ontology-architect` | Stage 02 cold-start induction (`explicitAction: { kind: 'induce_lenses' }`) generates **3 distinct candidate lenses** with `tagline` & valid `Domain -> Range` `relationTypes` in shared pool, sets `ontologyColdStart: false`, increments `schemaVersion`, and conversational custom dimension prompt adds new `OntologyEntityType` / `OntologyRelationType` (`schemaVersion++`) | Inducing lenses when `focusedSlices.length === 0` (blank project or all slices unfocused) is blocked with Curate-First guidance (`0` lenses created, no 500 crash), duplicate custom entity type name prevented/deduplicated cleanly, custom relation referencing invalid endpoint types handled safely, switching to newly induced lens #2 and #3 updates projected types in `<10ms`, unconfigured `deep_reasoning` slot triggers Skill 0 onboarding instead of 500 |
| **`F13`** | Skill 4: `kg-extractor-resolver` | Union extraction populates `canonicalNodes`, `mentions`, and `observed` `relations` grounded in `focused` slices, resolves cross-modal aliases (`"Relay Cabinet R-04"` / `"Wall Relay Cabinet R-04"`) into a single `CanonicalNode`, computes non-overlapping `(layoutX, layoutY)` inside `940×500`, incremental evolution extracts instances for new custom type (`verifiedCount/mentions > 0`), and respects existing `user_graph_overrides` | Coordinates strictly stay within `0 < layoutX < 940` and `0 < layoutY < 500` even with 12+ nodes, unfocused slices (`focused: false`) are excluded from extraction/projection, user-merged node is NEVER split on subsequent incremental extraction, user-deleted edge is NEVER resurrected on re-extraction, user-locked `retype_node`/`rename_node` persists across re-extraction |
| **`F14`** | Skill 5: `epistemic-auditor` | Infers cross-source `'tension'` (`RT-CONTRADICTS` / conflict) and `'hypothesis'` (`RT-CAUSES` / mechanism) triples with `judgmentReason` & backing `sliceIds`, distinguishes them from `'observed'` triples, populates actionable `EvidenceGapAction[]`, and runs both in cold-start chain (`SK3->SK4->SK5`) and explicit `run_epistemic_audit` | Dismissed/deleted `'hypothesis'` or `'tension'` edge in `user_graph_overrides` NEVER resurrects when `run_epistemic_audit` is re-run, edge promoted to `'observed'` by researcher stays `'observed'` after re-audit, every inferred tension/hypothesis triple cites `>= 1` valid project `sliceId`, audit on empty/0-node graph returns graceful message without 500, single-source graph surfaces evidence gap diagnostics |
| **`F15`** | Skill 6: `graph-curator` | Natural-language Stage 03 governance via Sidekick: (1) merge two nodes (`merge_node`), (2) rename node (`rename_node`), (3) retype node (`retype_node`), (4) delete/dismiss weak hypothesis edge (`delete_edge`), (5) promote hypothesis/tension edge to confirmed `observed` (`set_edge_nature`), all persisted in `export.knowledgeGraph.overrides` | Self-merge (`merge node A into node A`) rejected/no-op without corrupting node, cyclic merge chain (`A->B` then `B->A`) rejected safely, merging two connected nodes drops self-loop edges (`fromNodeId !== toNodeId`) and deduplicates parallel edges, ambiguous/non-existent node or edge name returns helpful clarification without mutating graph, overrides survive lens switch (`balanced` ↔ `audit` ↔ `balanced`) |
| **`F16`** | Skill 7: `grounded-synthesizer` | Generates all 5 deliverable kinds (`framework`, `design`, `contradictions`, `timeline`, `custom`) with `versionNo: 1`, section-level inline rewrite creates `versionNo: 2` with `parentArtifactId === v1.id` preserving sibling sections, `GET /api/projects/:id/artifacts` lists version history, `GET .../artifacts/:id/markdown` downloads traced Markdown (`**Verified KG Trace:**`) | **Deterministic citation validator**: with `mockLlm.setMode({ injectHallucinatedCitations: true })`, `'node-hallucinated-999'` & `'REL-HALLUCINATED-999'` are **100% stripped** from persisted & returned `citedNodeIds`/`citedEdgeIds` while valid IDs remain intact! Plus: synthesizing on empty graph (`0` nodes) succeeds gracefully (`groundedNodeCount: 0`, no 500), out-of-range `targetSectionIndex` handled safely, invalid `artifactId` on `/markdown` returns `404`, invalid `parentArtifactId` handled cleanly |
| **`F17`** | `TopNav.tsx` Project Switcher Capsule | Renders `FieldNotes` + Project Switcher capsule + 3 stage tabs (`01 Curate`, `02 Ontology`, `03 Graph`) + `+ Source` button, **0 settings gear icons**, switches between Case #04 and second project in browser, creates new blank project from UI, downloads portable `.json` export bundle from UI | Escape / outside click closes project dropdown cleanly, keyboard `ArrowRight`/`ArrowLeft` navigates stage tabs (`aria-selected`), creating project with whitespace/empty input falls back cleanly or validates without UI crash, switching projects updates URL/state and survives full `page.reload()`, **0** `lucide-settings`/`cog` SVGs or 4th tab in `header.lg-header` across all 3 stages |
| **`F18`** | Multimodal Upload & HTTP `Range` Playback | `AddSourceModal` uploads PDF, WAV, PNG, and MP4 via browser UI (`setInputFiles`), displays slicing result in Stage 01, renders dynamic `projectThemes` (`label` + `takeaway`) in `SliceDistributionChart`, plays uploaded WAV/MP4 clip triggering real `206 Partial Content` (`Range: bytes=...`), and plays seeded `SRC-03`/`SRC-05` via fallback timer | Uploading binary file on unconfigured server surfaces `428` onboarding / `SidekickModelSetupCard` instead of unhandled rejection, submitting empty Paste Note form shows `[role="alert"]` validation error, blobless seeded `SRC-03` (`SLC-06` `[15,29]s`) playback emits `0` `pageerror`s, switching slice or pausing stops active playback cleanly, Case #04 preset buttons are absent/disabled on blank custom projects |
| **`F19`** | `OntologyStage.tsx` Cold-Start Card & Dynamic Lenses | Blank project with focused slices displays ready `focusedSliceCount` on `OntologyStage` cold-start card, clicking 1-click `"Induce ... Lenses"` button streams `SK3->SK4->SK5` and transitions out of `coldStart`, renders 3 dynamic lens pills in `lensGroup`, clicking lens pills switches active types instantly (`<10ms` backend), Case #04 switches `Socio-Technical` / `Safety & Perception` / `Maintenance Chain` | Blank project with **`0` focused slices** disables induction button or shows Curate-First Stage 01 guidance (`0` LLM requests fired), unfocusing all slices in Stage 01 reflects `0` focused slices on Stage 02 cold-start card, rapid back-and-forth lens pill clicks produce zero race glitches, reload on Stage 02 preserves selected dynamic lens, `Escape` / accordion toggles on entity/relation cards work cleanly |
| **`F20`** | `GraphStudioStage.tsx` Server Layout & Epistemic Edges | Renders `<svg viewBox="0 0 940 500">`, positions Case #04's 7 nodes at exact server `(layoutX, layoutY)` (`FIXED_COORDS`), renders `observed` edges (`REL-01..04`) as solid lines (`stroke-dasharray === null`) and `tension`/`hypothesis` edges (`REL-05`, `REL-06`) as amber dashed lines (`stroke-dasharray="5 4"`), preserves **0 approval/reject buttons**, opens `Graph Evidence Dossier` & downloads Markdown | Selecting `tension` edge `REL-05` and `hypothesis` edge `REL-06` still renders **0** `Approve`/`Reject`/`Dismiss` buttons anywhere in `#main-stage`, extracted custom project nodes render strictly inside `940×500` with zero `(0,0)` overlap collapse, clicking legend `"Tension"` dims `observed` edges (`opacity: 0.14`), empty graph (`0` nodes on blank project) renders calm empty state without SVG NaN errors, dossier compact slice player handles both Range media & seed fallback |
| **`F21`** | `AgentRail.tsx` `SidekickModelSetupCard` & `App.tsx` SSE | Zero-model boot auto-opens `SidekickModelSetupCard` inside `.lg-dock`, displays all 4 capability slots + Google Clause 6 `agy` compliance warning + Codex CLI status, tests & saves `mockLlm.baseUrl` OpenAI-compatible provider from UI, streams live SSE `workingState` steps + `Updated ·` `PageUpdateNotice`, renders `SidekickDeliverableCard` (`v1`→`v2` badge + citation chip click jumps to Stage 03 node/edge) | **Outside-click non-collapse guard**: clicking `#main-stage h1` while `SidekickModelSetupCard` is open/dirty does NOT collapse `AgentRail` or lose typed input! Plus: `SidekickModelSetupCard` prevents binding `codex_cli` to `multimodal_ingest`/`embedding`, reload never exposes plaintext API key in DOM/network (`••••`), SSE error event clears `workingState` spinner cleanly without hanging UI, empty/whitespace prompt cannot be submitted |
| **`F22`** | `sidekick-orchestrator` SSE Streaming Router | Streams `Content-Type: text/event-stream` (`Cache-Control: no-cache`), emits valid ordered `step_plan` → `step_progress` → (`state_patch` / `page_update`) → `message_final`, chains `SK3 -> SK4 -> SK5` in a single stream on cold-start induction, routes stage-aware natural language prompts across Skills `0, 2, 3, 5, 6, 7`, persists `AgentMessage` & `agent_skill_runs` telemetry | Enforces Curate-First gate (upload never chains `SK3`/`SK4`), automatically falls back to `Skill 0` (`modelSetupCard: true` / `onboardingRequired: true`) when target slot is unconfigured instead of HTTP `500`, client `AbortController.abort()` mid-stream terminates cleanly without crashing server, empty/whitespace prompt returns `400` or SSE `error` cleanly, oversized `50 KB` prompt handled without crashing server |
| **`F23`** | Unified Express+Vite Server & REST/SSE/Range API | Single-port `http://127.0.0.1:<port>` serves both React SPA HTML/assets AND `/api/*` REST + SSE + `206` Range media, `GET /api/health` & `GET /api/bootstrap` succeed immediately on fresh PGlite dir, multipart upload (`multer`) handles `>500 KB` WAV/MP4 binaries cleanly, `NODE_ENV=production` serves built static assets + `/api/*` on same port, graceful `SIGTERM` closes PGlite cleanly | Unknown `/api/does-not-exist` route returns JSON `404` (**NOT** Vite `200` `index.html` SPA fallback!), malformed JSON body (`{ broken`) on `POST /api/*` returns `400` without crashing process, oversized/unsupported upload returns `400`/`413`/`415`, concurrent API + SSE + Range requests on same server complete with `0` socket hangs, `CORS`/headers & `X-Accel-Buffering: no` present on SSE stream |

---

## 5. Verification Commands (Wave 2 Pre-`M5` & Wave 4 Post-`M5`)

### Wave 2 Validation (Before `server/index.ts` Exists)
```bash
# 1. Zero-error TypeScript 7 check across src/, server/, playwright.config.ts, and tests/e2e/**/*.ts
TMPDIR=/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id> npm run lint

# 2. Standalone E2E Harness Self-Test (boots mockLlmServer, mockCodexCli, PDF/WAV/PNG/MP4 fixtures, sseClient, and Headless Chromium Range media!)
TMPDIR=/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id> npx tsx --test tests/e2e/helpers/__self_test__.ts

# 3. Playwright Discovery & Threshold Verification across all 4 projects (zero /tmp writes)
FIELDNOTES_E2E_SCRATCH_DIR=/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id> \
TMPDIR=/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id> \
npx playwright test --list
```

### Wave 4 (`M6`) Live Full-Stack Execution
```bash
FIELDNOTES_E2E_SCRATCH_DIR=/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id> \
TMPDIR=/home/antigravity/.gemini/jetski/scratch/teamwork_tmp/<id> \
npx playwright test --project=tier1
# Followed sequentially by --project=tier2, --project=tier3, --project=tier4 (or npm run test:e2e)
```
