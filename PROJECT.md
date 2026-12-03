# Project: Fieldnotes-Agents

## Architecture
Fieldnotes-Agents is a single-researcher, multi-project qualitative & multimodal epistemic workspace combining an Apple Liquid Glass React 19 + Tailwind v4 frontend (`src/`) with a local-first, cloud-isomorphic Node/Express + Drizzle ORM + PGlite (`pgvector`) backend (`server/`) and 8 modular Agent Skill packages (`server/skills/<skill-name>/`).

### Core Architectural Invariants
1. **Isomorphic Local-First Storage (`server/db/`, `server/storage/`)**:
   - **Database**: Defaults to embedded `@electric-sql/pglite@0.6.1` + `@electric-sql/pglite-pgvector@0.1.1` at `./.fieldnotes-data/pgdata/` (`CREATE EXTENSION IF NOT EXISTS vector;`) for zero-config `npm run dev`. When `DATABASE_URL` is set, seamlessly switches to `node-postgres` (`pg.Pool`) behind a unified `AppDatabase = PgDatabase<any, typeof schema>` handle. Schema DDL initializes idempotently at boot (`server/db/bootstrapSql.ts`) with zero runtime CLI dependency.
   - **Blob Storage (`BlobStorageAdapter`)**: Defaults to `./.fieldnotes-data/blobs/<projectId>/` with path-traversal protection and HTTP `206 Partial Content` (`Range: bytes=...`) streaming; switches seamlessly to S3/R2 presigned URLs when `S3_BUCKET` is configured.
2. **Single-User Multi-Project Isolation & Case #04 Auto-Seeding**:
   - First boot on an empty DB automatically seeds `"Case #04 · East Alley Nighttime Mobility and Grid Audit"` (`东巷夜间照明`) with 100% fidelity to existing frontend demo state (5 initial sources `SRC-01..05`, 2 staged presets `SRC-06..07`, 11 slices `SLC-01..11`, 3 themes with takeaways, 5 shared entity types + 6 shared relation types + 3 lenses `balanced | safety | audit` with per-lens label overrides, 7 canonical nodes with exact `FIXED_COORDS`, 14 mentions, 6 edges `REL-01..06`, v1 `framework` artifact, and `MSG-01`).
   - `TopNav.tsx` adds a lightweight Liquid Glass project capsule (switch project / create blank project / export full project JSON backup) with **zero settings gear icon**.
3. **Conversational & Inline 4-Slot Model Onboarding (`Skill 0` + `SidekickModelSetupCard`)**:
   - 4 task capability slots (`multimodal_ingest`, `fast_extract`, `deep_reasoning`, `embedding`) bound to encrypted `provider_profiles` (`gemini_api`, `vertex_adc`, `codex_cli`, `openai_compatible`).
   - Explicit Google policy compliance callout warning against third-party wrapping of personal consumer Google One AI Pro/Ultra `agy` OAuth tokens (Clause 6 account suspension risk) and guiding users to Google AI Studio API Keys, Vertex AI ADC, or Google Cloud Credits; plus 1-click local official `codex login status` detection (`codex exec` for text slots) and custom OpenAI-compatible `baseURL` connectivity testing.
   - Cross-provider embeddings normalized to L2-unit `vector(768)` via `normalizeEmbeddingTo768`.
4. **Strict Curate-First Gate & Shared-Pool Multi-Lens KG**:
   - Uploading or pasting sources in Stage 01 runs **only** `ModalityParserAdapter` + `Skill 1 (multimodal-slicer)` (granular `PP-Structure`-ready `source_anchors`, slices, dynamic `project_themes`, `signals`, `epistemic_boundary`, 768-d embeddings) and **never** auto-triggers ontology or KG extraction.
   - Stage 02 `Skill 3 (ontology-architect)` induces 3 complementary candidate lenses over a project-shared entity/relation pool (`lens_type_memberships` with optional per-lens display overrides) and chains `Skill 4 (kg-extractor-resolver)` + `Skill 5 (epistemic-auditor)` once over the union so switching preset lenses takes `<10ms` with zero LLM calls; adding custom dimensions triggers incremental extraction only for new types.
5. **Pure Exploration Graph & Immutable Human Governance (`Stage 03`)**:
   - `GraphStudioStage.tsx` preserves **zero approval-button clutter**: solid lines (`observed`) vs amber dashed lines (`tension` / `hypothesis`) express epistemological evidence nature; all merges, renames, retyping, dismissals, and promotions happen via Sidekick natural language (`Skill 6: graph-curator`) and write immutable locks to `user_graph_overrides` respected by all subsequent extractions.
6. **Versioned Grounded Synthesis & Deterministic Citation Validation (`Skill 7`)**:
   - `grounded-synthesizer` writes versioned `artifacts` (`framework | design | contradictions | timeline | custom`, `version_no`, `parent_artifact_id`), supports section-level inline iteration in `AgentRail.tsx`, deterministically strips any hallucinated `citedNodeIds`/`citedEdgeIds` absent from the active subgraph, and exports traced Markdown & full project JSON backups.
7. **Unified Single-Port Dev/Prod Server (`server/index.ts`)**:
   - `npm run dev` runs `tsx server/index.ts` on `0.0.0.0:3000`, mounting `/api/*` directly on Express (ensuring zero-buffering `text/event-stream` SSE and native `206` Range streaming) ahead of Vite `middlewareMode: true` in dev and `express.static('dist')` in prod.

---

## Feature Inventory
Every Survey feature is assigned to an implementation milestone (none unassigned).

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| F01 | Workspace, NPM & TS7 Build Hygiene | `.npmrc` (`allow-remote=all`), `esbuild@^0.28.0`, `.gitignore` (`.agents/`, `.fieldnotes-data/`), `tsconfig.json` (`"types": ["vite/client", "node"]`), `vite.config.ts` watcher ignore + asset copy preservation | M1 | survey_2 |
| F02 | Isomorphic PGlite+pgvector / Postgres Engine | `@electric-sql/pglite@0.6.1` + `@electric-sql/pglite-pgvector@0.1.1` at `./.fieldnotes-data/pgdata/` by default; `DATABASE_URL` `pg.Pool` switch; idempotent boot DDL + `vector(768)` HNSW cosine indexes | M1 | survey_2, survey_3 |
| F03 | 19-Table Relational, Vector & Graph Schema | Drizzle `pg-core` schema covering `provider_profiles`, `task_model_bindings`, `projects`, `sources`, `source_anchors` (10 `PP-Structure`-ready kinds + `bbox_json` + `structured_payload_json`), `project_themes`, `data_slices`, ontology pool + `lens_type_memberships` overrides, `canonical_nodes` (`layout_x/y`, `merged_into_id`), `entity_mentions`, `relation_triples` (`edge_nature`), `triple_slices`, `user_graph_overrides`, `artifacts`, `agent_messages`, `agent_skill_runs` | M1 | blueprint, survey_1, survey_3 |
| F04 | Isomorphic `BlobStorageAdapter` | Local `./.fieldnotes-data/blobs/<projectId>/` with path-traversal guard & HTTP `206 Partial Content` `Range` helper + S3/R2 presigned URL adapter (`S3_BUCKET`) | M1 | ORIGINAL_REQUEST, survey_3 |
| F05 | Multi-Project Lifecycle & Case #04 Auto-Seeder | Idempotent first-boot seed of Case #04 (`SRC-01..05`, presets `SRC-06..07`, `SLC-01..11`, 3 themes, 3 lenses, 7 nodes with `FIXED_COORDS`, 14 mentions, 6 edges, v1 framework artifact, `MSG-01`); create/switch/delete project; `<10ms` lens projection; full project JSON backup export | M1 | ORIGINAL_REQUEST, survey_1 |
| F06 | Domain & Shared API Contract Extensions | Backward-compatible updates to `src/domain/data.ts`, `distribution.ts`, `agentService.ts`, `workspace.ts`, plus `src/domain/apiTypes.ts` and `server/skills/types.ts` (`zodToStrictJsonSchema`, `normalizeEmbeddingTo768`), keeping baseline `workspace.test.ts` green | M1 | survey_1, survey_3 |
| F07 | Encrypted 4-Slot `ModelRouter` & Provider Adapters | `aes-256-gcm` local key encryption; 4 capability slots (`multimodal_ingest`, `fast_extract`, `deep_reasoning`, `embedding`); `@google/genai` (`gemini_api` & `vertex_adc`), `openai` (`openai_compatible` with 3-tier JSON schema fallback), and `codex_cli` (`codex login status` + `codex exec --output-schema`) | M2 | ORIGINAL_REQUEST, survey_3 |
| F08 | Skill 0: `model-onboarding` | `server/skills/model-onboarding/{SKILL.md,schema.ts,handler.ts}`: zero-model boot check & chat trigger, Google Clause 6 `agy` OAuth ban compliance notice vs AI Studio / Vertex ADC / Cloud Credits, Codex CLI status probe, custom OpenAI `baseURL` connectivity test, slot guardrail validation | M2 | ORIGINAL_REQUEST, blueprint, survey_3 |
| F09 | Pluggable `ModalityParserAdapter` | `server/parsers/modalityParser.ts`: V1 Gemini native multimodal parser (`@google/genai`) producing `PP-Structure`-compatible `source_anchors` for PDF (clauses/tables/formulas/figures/footnotes + pages), Audio (ASR + acoustic events + timestamps), Image (`0..100` BBoxes), Video (keyframes + motion ranges), plus deterministic text/note parser | M2 | ORIGINAL_REQUEST, blueprint, survey_3 |
| F10 | Skill 1: `multimodal-slicer` (Curate-First) | `server/skills/multimodal-slicer/{SKILL.md,schema.ts,handler.ts}`: Stage 01 anchor/slice persistence, dynamic `project_themes` & `signals` alignment, `epistemic_boundary` synthesis, 768-d embeddings; **strict Curate-First guardrail** (never invokes Stage 02/03 extraction) | M2 | ORIGINAL_REQUEST, blueprint |
| F11 | Skill 2: `curation-scoper` | `server/skills/curation-scoper/{SKILL.md,schema.ts,handler.ts}`: Stage 01 hybrid multi-dimensional + `pgvector` cosine similarity scoping, updating `data_slices.focused` & `sources.included` + `PageUpdateNotice` | M2 | ORIGINAL_REQUEST, blueprint |
| F12 | Skill 3: `ontology-architect` | `server/skills/ontology-architect/{SKILL.md,schema.ts,handler.ts}`: Stage 02 cold-start 3 comparative candidate lenses (`tagline` + `Domain→Range` types in shared pool) + incremental custom type evolution incrementing `schema_version` | M3 | ORIGINAL_REQUEST, blueprint |
| F13 | Skill 4: `kg-extractor-resolver` | `server/skills/kg-extractor-resolver/{SKILL.md,schema.ts,handler.ts,layoutEngine.ts}`: shared base KG extraction (`EntityMention` + `observed` triples), cross-modal entity co-reference resolution via 768-d cosine + cues into `CanonicalNode`, collision-free `(layout_x, layout_y)` in `940×500`, strict `user_graph_overrides` enforcement | M3 | ORIGINAL_REQUEST, blueprint |
| F14 | Skill 5: `epistemic-auditor` | `server/skills/epistemic-auditor/{SKILL.md,schema.ts,handler.ts}`: cross-source `tension` & `hypothesis` triple inference + single-source/broken-chain `EvidenceGapAction[]` field gap diagnosis respecting `user_graph_overrides` | M3 | ORIGINAL_REQUEST, blueprint |
| F15 | Skill 6: `graph-curator` | `server/skills/graph-curator/{SKILL.md,schema.ts,handler.ts}`: Stage 03 pure natural-language graph governance (merge/rename/retype nodes, delete/promote/add edges) writing immutable `user_graph_overrides` | M3 | ORIGINAL_REQUEST, blueprint |
| F16 | Skill 7: `grounded-synthesizer` | `server/skills/grounded-synthesizer/{SKILL.md,schema.ts,handler.ts,citationValidator.ts}`: versioned deliverable synthesis & section-level inline rewrite (`framework \| design \| contradictions \| timeline \| custom`), deterministic citation validator stripping hallucinated IDs, traced Markdown & JSON export | M3 | ORIGINAL_REQUEST, blueprint |
| F17 | `TopNav.tsx` Project Switcher Capsule | Lightweight Liquid Glass project dropdown beside `FieldNotes` (switch project / create blank project / export full project JSON backup) with **zero settings icon** | M4 | ORIGINAL_REQUEST, survey_1 |
| F18 | Multimodal Upload & HTTP `Range` Playback | `AddSourceModal.tsx` drag-and-drop file upload (`PDF/MP3/WAV/JPG/PNG/MP4`) + slicing progress; `useMediaSegmentPlayer.ts` in `SourcesStage.tsx` & `GraphStudioStage.tsx` playing real `[startSec, endSec]` Range streams with WebAudio/poster fallback for blobless seed items; dynamic `projectThemes` in `SliceDistributionChart.tsx` | M4 | blueprint, survey_1 |
| F19 | `OntologyStage.tsx` Cold-Start Card & Dynamic Lenses | Enhanced `coldStart` card showing ready `focusedSliceCount` + 1-click `"Induce Research Lenses from Focused Slices"` (`从聚焦切片归纳研究透镜`) button + dynamic `lenses` switcher | M4 | blueprint, survey_1 |
| F20 | `GraphStudioStage.tsx` Server Layout & Epistemic Edges | Replace hardcoded `FIXED_COORDS` with server `node.layoutX`/`node.layoutY`, render solid `observed` vs amber dashed `tension`/`hypothesis` via `edge.edgeNature`, keep **zero approval-button clutter** | M4 | ORIGINAL_REQUEST, survey_1 |
| F21 | `AgentRail.tsx` `SidekickModelSetupCard` & `App.tsx` SSE | Inline 4-slot `SidekickModelSetupCard` (Google `agy` compliance callout, Codex CLI status, OpenAI `baseURL` tester, outside-click collapse guard), versioned deliverable iteration/export, and `App.tsx` SSE client replacing `setTimeout` | M4 | ORIGINAL_REQUEST, blueprint, survey_1 |
| F22 | `sidekick-orchestrator` SSE Streaming Router | `server/skills/registry.ts` + `server/orchestrator/sidekickOrchestrator.ts`: Skill 0–7 registry (`SKILL.md`+`schema.ts`+`handler.ts`), single & chained (`SK3→SK4→SK5`) execution, Curate-First gate, automatic Skill 0 fallback on unconfigured slot, SSE event stream | M5 | ORIGINAL_REQUEST, blueprint, survey_3 |
| F23 | Unified Express+Vite Server & REST/SSE/Range API | `server/app.ts`, `server/index.ts`, `server/routes/*`: zero-config single-port `0.0.0.0:3000` `npm run dev` & prod `npm start`, multipart upload, `206` Range media streaming, full frontend-backend integration | M5 | blueprint, survey_2 |
| F24 | Full E2E Verification & Adversarial Hardening | Pass 100% of opaque-box E2E tests (Tiers 1–4 in `TEST_READY.md`) + Tier 5 white-box adversarial Challenger → Worker → Reviewer + whole-project Forensic Auditor clean gate | M6 | Project Pattern |

---

## Milestones

| # | Name | Scope | Dependencies | Status |
|---|------|-------|--------------|--------|
| M1 | DB, Storage, Seeder & Shared Contracts Foundation | F01–F06: `.npmrc`/`package.json`/`tsconfig.json`/`.gitignore`/`vite.config.ts`, `npm install`, 19-table Drizzle/PGlite+pgvector & `pg` engine, `BlobStorageAdapter` (Local Range + S3), Case #04 seeder, multi-project workspace hydrator/exporter, shared domain & skill contracts | none | DONE (`f41e140b0557f455803fb8153591509e` — Round 3 `5/5 PASS + CLEAN`, `25/25` tests) |
| M2 | Model Providers, Onboarding, Modality Parser & Stage 01 Skills | F07–F11: Encrypted 4-slot `ModelRouter` (`gemini_api`, `vertex_adc`, `openai_compatible` 3-tier fallback, `codex_cli`), `ModalityParserAdapter`, Skill 0 (`model-onboarding`), Skill 1 (`multimodal-slicer` Curate-First), Skill 2 (`curation-scoper`) | M1 | DONE (`2a2f737df6adca285d0e0cbb78905ddd` — Round 3 `5/5 PASS + CLEAN`, `26/26` tests) |
| M3 | Stage 02–03 Ontology, Shared KG, Audit, Governance & Synthesis Skills | F12–F16: Skill 3 (`ontology-architect` 3 lenses + incremental evolution), Skill 4 (`kg-extractor-resolver` cross-modal entity resolution + layered `940×500` layout + `user_graph_overrides`), Skill 5 (`epistemic-auditor`), Skill 6 (`graph-curator`), Skill 7 (`grounded-synthesizer` + deterministic citation validator) | M1 | DONE (`169da8947bfebe0038f42b8cc64f0729` — Round 3 `5/5 PASS + CLEAN`, `28/28` tests) |
| M4 | Frontend Apple Liquid Glass Integration & SSE Client | F17–F21: `src/api/client.ts`, `useMediaSegmentPlayer.ts`, `SidekickModelSetupCard.tsx`, `TopNav.tsx` project capsule, `AddSourceModal.tsx` drag-drop upload, `SourcesStage.tsx`/`SliceDistributionChart.tsx`, `OntologyStage.tsx` cold-start induction, `GraphStudioStage.tsx` server coords & zero approval buttons, `AgentRail.tsx` & `App.tsx` SSE wiring | M1 | DONE (`f76bcff4651576710f0075ec1f81ed53` — Round 3 `5/5 PASS + CLEAN`, `42/42` tests) |
| M5 | `sidekick-orchestrator` SSE Router & Unified Express+Vite Server | F22–F23: `server/skills/registry.ts`, `server/orchestrator/sidekickOrchestrator.ts`, `server/routes/*`, `server/app.ts`, `server/index.ts`, end-to-end API/SSE/Range/UI integration | M2, M3, M4 | DONE (independent review clean, 23/23 M5 test groups verified on Node 22, including a separate production startup rerun) |
| M6 | Final Milestone: E2E Tiers 1–4 Pass & Tier 5 Adversarial Hardening | F24: Phase 1 (100% pass on `TEST_READY.md` Tiers 1–4) + Phase 2 (Tier 5 white-box Challenger → Worker → Reviewer + whole-project Forensic Auditor verification) | M5, TEST_READY.md | DONE (320/320 across the complete run and targeted reruns, Tier 5 fixes reviewed, independent F01–F24 acceptance complete) |
| E2E | E2E Testing Track (Parallel Opaque-Box Suite) | Requirement-driven Playwright + HTTP/SSE E2E test infrastructure (`TEST_INFRA.md`, `playwright.config.ts`, `tests/e2e/**` Tiers 1–4 covering F01–F23) → publishes `TEST_READY.md` | M1 | DONE (`812def4a091e48fe1c78a76c92222e07` — Round 3 `5/5 PASS + CLEAN`, `320` E2E specs + `8/8` self-test, `TEST_READY.md` published) |

The acceptance run used Node.js 22 and Chromium 156. The four Playwright tiers passed 138, 138, 30, and 14 cases respectively, including the targeted reruns after repairs. The harness passed all 8 self-tests. The repository suite passed 117/117, and both the TypeScript check and production build succeeded. The cloud database adapter was exercised against PostgreSQL 17 with pgvector. Model providers and S3 request handling were verified with local fixtures.

---

## Interface Contracts

### 1. Database & Storage Handle (`server/db/client.ts`, `server/storage/blobStorage.ts` — M1 ↔ M2/M3/M5)
```ts
export type AppDatabase = PgDatabase<any, typeof schema>;

export interface DatabaseContext {
  db: AppDatabase;
  storageMode: 'pglite' | 'postgres';
  execRaw(sqlText: string): Promise<void>;
  close(): Promise<void>;
}

export interface BlobPutInput {
  projectId: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

export interface BlobStorageAdapter {
  readonly mode: 'local' | 's3';
  putBlob(input: BlobPutInput): Promise<{ blobKey: string; sizeBytes: number }>;
  getBlobStreamUrl(projectId: string, blobKey: string): Promise<
    | { kind: 'local_path'; absolutePath: string; mimeType: string }
    | { kind: 'redirect_url'; presignedUrl: string }
  >;
  readBlobBuffer(projectId: string, blobKey: string): Promise<{ buffer: Buffer; mimeType: string }>;
  deleteProjectBlobs(projectId: string): Promise<void>;
}
```

### 2. Model Router & Skill Package Contract (`server/skills/types.ts` — M1 ↔ M2/M3/M5)
```ts
export type TaskModelSlot = 'multimodal_ingest' | 'fast_extract' | 'deep_reasoning' | 'embedding';
export type ProviderKind = 'gemini_api' | 'vertex_adc' | 'openai_compatible' | 'codex_cli';

export class ModelNotConfiguredError extends Error {
  constructor(public readonly slot: TaskModelSlot, message?: string) {
    super(message ?? `No active model provider bound to slot "${slot}".`);
    this.name = 'ModelNotConfiguredError';
  }
}

export interface StructuredGenerateInput<T> {
  slot: Exclude<TaskModelSlot, 'embedding'>;
  schemaName: string;
  outputSchema: z.ZodType<T>; // Must use .nullable() instead of .optional() for strict JSON Schema compatibility
  systemInstruction: string;
  userPrompt: string;
  attachments?: Array<{ buffer: Buffer; mimeType: string; filename?: string; localPath?: string }>;
}

export interface ModelRouterInterface {
  isSlotConfigured(slot: TaskModelSlot): Promise<boolean>;
  getOnboardingStatus(): Promise<ModelOnboardingStatus>;
  generateStructured<T>(input: StructuredGenerateInput<T>): Promise<{ data: T; providerId: string; modelId: string }>;
  embedTexts(texts: string[], opts?: { isQuery?: boolean }): Promise<{ vectors: number[][]; modelId: string }>;
}

export interface SkillExecutionContext {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ModelRouterInterface;
  projectId: string;
  emitStep?: (stepLabel: string) => void;
  emitTokenDelta?: (delta: string) => void;
}

export interface SkillModule<TInput = unknown, TOutput = unknown> {
  name: string;
  slot: TaskModelSlot | 'none';
  skillMdPath: string;
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  run(input: TInput, ctx: SkillExecutionContext): Promise<TOutput>;
}
```
- **Helper Utilities in `server/skills/types.ts` (owned by M1)**:
  - `zodToStrictJsonSchema(zodSchema)`: calls `z.toJSONSchema(zodSchema)` and strips top-level `$schema`.
  - `normalizeEmbeddingTo768(vec: number[]): number[]`: slices `>768` prefix or zero-pads `<768` to length `768`, then L2-normalizes (`v_i / norm` when `norm > 0`).
  - `loadSkillMarkdown(skillDir)`: parses YAML frontmatter + Markdown prompt body from `server/skills/<skill-name>/SKILL.md`.

### 3. Shared Frontend/Backend DTOs & REST + SSE Protocol (`src/domain/apiTypes.ts` — M1 ↔ M4/M5/E2E)
- **Extended `StudioState` fields** (all optional/defaulted so `createInitialStudioState()` and `src/domain/workspace.test.ts` remain 100% backward-compatible):
  - `projectId?: string`
  - `projectTitle?: string`
  - `isCase04Seed?: boolean`
  - `projectThemes?: ProjectThemeItem[]` (`{ id, slug, label, takeaway, description, origin }`)
  - `lenses?: OntologyLensConfig[]` (`{ id, name, shortLabel, tagline, description, entityTypes, relationTypes }`)
  - `artifactHistory?: GeneratedArtifact[]`
- **Extended Entity/Edge/Message fields**:
  - `ProjectSource`: `mediaUrl?: string | null; mimeType?: string | null; hasBlob?: boolean`
  - `CanonicalGraphNode`: `layoutX?: number; layoutY?: number; aliases?: string[]`
  - `RelationTriple` & `DerivedGraphEdge`: `edgeNature?: 'observed' | 'tension' | 'hypothesis'`
  - `ArtifactKind`: `'framework' | 'design' | 'contradictions' | 'timeline' | 'custom'`
  - `GeneratedArtifact`: `id?: string; versionNo?: number; parentArtifactId?: string | null`
  - `AgentMessage`: `modelSetupCard?: boolean`
- **REST Endpoints**:
  - `GET /api/health` → `{ ok: true, storageMode: 'pglite' | 'postgres', blobMode: 'local' | 's3', activeProjectId: string, modelConfigured: boolean }`
  - `GET /api/bootstrap` → `{ projects: ProjectSummary[], activeProjectId: string, workspace: StudioState, modelStatus: ModelOnboardingStatus }`
  - `GET /api/projects` → `{ projects: ProjectSummary[], activeProjectId: string }`
  - `POST /api/projects` (`{ title: string, description?: string }`) → `{ project: ProjectSummary, workspace: StudioState }`
  - `POST /api/projects/:projectId/activate` → `{ activeProjectId: string, workspace: StudioState }`
  - `DELETE /api/projects/:projectId` → `{ ok: true, activeProjectId: string, workspace: StudioState }`
  - `GET /api/projects/:projectId/workspace` → `{ workspace: StudioState }`
  - `GET /api/projects/:projectId/export` → Full portable project JSON backup download (`application/json`)
  - `POST /api/projects/:projectId/sources/upload` (`multipart/form-data`: `file`, `title?`) → runs Stage 01 `multimodal-slicer` ONLY (Curate-First) → `{ source: ProjectSource, slices: DataSlice[], workspace: StudioState }` (returns HTTP `428` `{ errorCode: 'MODEL_NOT_CONFIGURED', requiredSlot: 'multimodal_ingest', modelStatus }` if `multimodal_ingest` is unconfigured for binary media)
  - `POST /api/projects/:projectId/sources/note` (`{ title: string, modality?: SourceModality, content: string }`) → `{ source: ProjectSource, slices: DataSlice[], workspace: StudioState }`
  - `POST /api/projects/:projectId/sources/preset` (`{ presetId: string }`) → `{ workspace: StudioState }`
  - `PATCH /api/projects/:projectId/curation` (`CurationPatchRequest`) → `{ workspace: StudioState }`
  - `GET /api/projects/:projectId/sources/:sourceId/media` (and `/api/projects/:projectId/blobs/:blobKey`) → HTTP `206 Partial Content` `Range` media stream
  - `POST /api/projects/:projectId/ontology/lens` (`{ lensId: string }`) → `<10ms` zero-LLM lens switch → `{ workspace: StudioState, elapsedMs: number }`
  - `GET /api/models/status` → `ModelOnboardingStatus`
  - `GET /api/models/codex-status` → `CodexCliStatus`
  - `POST /api/models/providers` (`UpsertProviderRequest`) → `ModelOnboardingStatus`
  - `POST /api/models/bindings` (`UpdateBindingsRequest`) → `ModelOnboardingStatus`
  - `POST /api/models/test` (`TestProviderRequest`) → `{ ok: boolean, latencyMs: number, message: string, detectedModels?: string[] }`
  - `GET /api/projects/:projectId/artifacts` → `{ artifacts: GeneratedArtifact[] }`
  - `GET /api/projects/:projectId/artifacts/:artifactId/markdown` → `text/markdown` attachment
  - `POST /api/projects/:projectId/sidekick/stream` (`SidekickStreamRequest`: `{ prompt: string, stage: StageId, selectedGraphItemId?: string | null, explicitAction?: SidekickExplicitAction }`) → `text/event-stream`:
    - `event: step_plan` → `{ steps: string[], skillChain: string[] }`
    - `event: step_progress` → `{ activeStepIdx: number, stepLabel: string, skill: string }`
    - `event: token_delta` → `{ delta: string }`
    - `event: state_patch` → `{ workspace: StudioState }`
    - `event: page_update` → `{ stage: StageId, summary: string }`
    - `event: message_final` → `{ message: AgentMessage, workspace: StudioState, modelStatus?: ModelOnboardingStatus }`
    - `event: error` → `{ code: string, message: string, onboardingRequired?: boolean, modelStatus?: ModelOnboardingStatus }`

---

## Code Layout
Strict exclusive write ownership per milestone to guarantee zero merge/edit races across concurrent workers:

```text
/home/antigravity/archiejc/Fieldnotes-Agents/
├── .npmrc                                     [Owned: M1]
├── .gitignore                                 [Owned: M1]
├── package.json / package-lock.json           [Owned: M1]
├── tsconfig.json                              [Owned: M1]
├── vite.config.ts                             [Owned: M1]
├── playwright.config.ts                       [Owned: E2E]
├── PROJECT.md                                 [Owned: Project Orchestrator]
├── TEST_INFRA.md / TEST_READY.md              [Owned: E2E Testing Orchestrator]
├── src/
│   ├── domain/
│   │   ├── data.ts                            [Owned: M1]
│   │   ├── distribution.ts                    [Owned: M1]
│   │   ├── agentService.ts                    [Owned: M1]
│   │   ├── workspace.ts                       [Owned: M1]
│   │   ├── apiTypes.ts                        [Owned: M1]
│   │   └── workspace.test.ts                  [Read-only baseline; must stay 100% passing]
│   ├── api/
│   │   └── client.ts                          [Owned: M4]
│   ├── hooks/
│   │   └── useMediaSegmentPlayer.ts           [Owned: M4]
│   ├── components/
│   │   ├── SidekickModelSetupCard.tsx         [Owned: M4]
│   │   ├── TopNav.tsx                         [Owned: M4]
│   │   ├── AddSourceModal.tsx                 [Owned: M4]
│   │   ├── SourcesStage.tsx                   [Owned: M4]
│   │   ├── SliceDistributionChart.tsx         [Owned: M4]
│   │   ├── OntologyStage.tsx                  [Owned: M4]
│   │   ├── GraphStudioStage.tsx               [Owned: M4]
│   │   ├── AgentRail.tsx                      [Owned: M4]
│   │   └── __tests__/                         [Owned: M4]
│   └── App.tsx                                [Owned: M4]
├── server/
│   ├── db/
│   │   ├── schema.ts                          [Owned: M1]
│   │   ├── bootstrapSql.ts                    [Owned: M1]
│   │   ├── client.ts                          [Owned: M1]
│   │   ├── seedCase04.ts                      [Owned: M1]
│   │   ├── workspaceHydrator.ts               [Owned: M1]
│   │   └── __tests__/                         [Owned: M1]
│   ├── storage/
│   │   └── blobStorage.ts                     [Owned: M1]
│   ├── providers/
│   │   ├── crypto.ts                          [Owned: M2]
│   │   ├── geminiProvider.ts                  [Owned: M2]
│   │   ├── openaiCompatibleProvider.ts        [Owned: M2]
│   │   ├── codexCliProvider.ts                [Owned: M2]
│   │   └── modelRouter.ts                     [Owned: M2]
│   ├── parsers/
│   │   └── modalityParser.ts                  [Owned: M2]
│   ├── skills/
│   │   ├── types.ts                           [Owned: M1]
│   │   ├── model-onboarding/                  [Owned: M2] (SKILL.md, schema.ts, handler.ts)
│   │   ├── multimodal-slicer/                 [Owned: M2] (SKILL.md, schema.ts, handler.ts)
│   │   ├── curation-scoper/                   [Owned: M2] (SKILL.md, schema.ts, handler.ts)
│   │   ├── ontology-architect/                [Owned: M3] (SKILL.md, schema.ts, handler.ts)
│   │   ├── kg-extractor-resolver/             [Owned: M3] (SKILL.md, schema.ts, handler.ts, layoutEngine.ts)
│   │   ├── epistemic-auditor/                 [Owned: M3] (SKILL.md, schema.ts, handler.ts)
│   │   ├── graph-curator/                     [Owned: M3] (SKILL.md, schema.ts, handler.ts)
│   │   ├── grounded-synthesizer/              [Owned: M3] (SKILL.md, schema.ts, handler.ts, citationValidator.ts)
│   │   ├── registry.ts                        [Owned: M5]
│   │   └── __tests__/
│   │       ├── m2_providers_stage01.test.ts   [Owned: M2]
│   │       └── m3_ontology_kg_synthesis.test.ts [Owned: M3]
│   ├── orchestrator/
│   │   └── sidekickOrchestrator.ts            [Owned: M5]
│   ├── routes/
│   │   ├── projects.ts                        [Owned: M5]
│   │   ├── sources.ts                         [Owned: M5]
│   │   ├── models.ts                          [Owned: M5]
│   │   ├── ontologyAndGraph.ts                [Owned: M5]
│   │   ├── artifacts.ts                       [Owned: M5]
│   │   └── sidekick.ts                        [Owned: M5]
│   ├── app.ts                                 [Owned: M5]
│   ├── index.ts                               [Owned: M5]
│   └── __tests__/                             [Owned: M5]
└── tests/
    └── e2e/                                   [Owned: E2E Testing Orchestrator]
```
