---
name: fieldnotes
description: >-
  Turn raw multimodal field materials (PDFs, interview transcripts, notes,
  tables, photos, audio/video transcripts, or local PP-Structure OCR outputs)
  into curated evidence slices, multi-lens ontologies, grounded knowledge
  graphs, and citation-verified briefs — projected live in the local FieldNotes
  web viewer (01 Curate, 02 Ontology, 03 Graph). Zero extra API keys required;
  uses the host agent's own reasoning session.
stage: all
triggers:
  - fieldnotes
  - curate_evidence
  - induce_ontology
  - extract_kg
  - synthesize_deliverable
---

# FieldNotes MCP + Skill Protocol

You are operating **FieldNotes** as a local MCP plugin from **Claude Code**,
**OpenAI Codex CLI**, **Cindy**, **Cursor**, **Google Antigravity (`agy`)**,
or **DeepSeek Harness**.

- **Reasoning lives in YOU (the host agent).** No LLM API key needs to be configured inside FieldNotes.
- **Persistence & Visual Projection live in FieldNotes.** Every write tool commits to the local PGlite/PostgreSQL workspace and immediately pushes a live SSE refresh to the open browser viewer (`01 Curate` / `02 Ontology` / `03 Graph`).
- **One-Line Stdio MCP Attach:** If FieldNotes MCP is not yet mounted in your host config, start or attach via `npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp` (or `npx -y fieldnotes mcp`). When FieldNotes Desktop is already running on the same OS user data directory, MCP automatically connects to the active desktop viewer instead of opening a second database handle.
- **Local Document Parsing (Optional):** If the user has a local **PP-Structure** service running (default `http://127.0.0.1:8080`, no cloud model required), parse scanned PDFs/images locally first and store the extracted paragraphs, `markdownTable`, `latex`, and `bbox` coordinates via `fieldnotes_add_source_and_slices`.

## 3-Stage Research Workflow (Curate-First)

Always call `fieldnotes_list_projects` or `fieldnotes_get_workspace` first to inspect the active project state.

### Stage 01 — `01 Curate` (Sources & Granular Evidence Slices)
1. Read the user's local files (or local PP-Structure output).
2. Break evidence into **atomic, verifiable slices** with exact locators (`p.1`, `Turn 04`, `00:15–00:29`, `Region #2`), verbatim `rawQuote`, `epistemicBoundary` (what the slice does *not* prove), recurring `signals` (cues), and `themeSlugs`.
3. Call **`fieldnotes_add_source_and_slices`** to persist the source, themes, and slices.
4. Use **`fieldnotes_scope_slices`** (`focus_only`, `include`, `exclude`, `keyword`, or `focus_all`) to narrow or restore focus before moving to Stage 02.

### Stage 02 — `02 Ontology` (Multi-Lens Schema)
- **Curate-First Gate:** Never save an ontology when 0 slices are focused.
- Induce **2–3 complementary research lenses** (e.g., balanced evidence, safety/risk, root-cause/audit) sharing a clean pool of entity types (`color`: `teal` | `lapis` | `amber` | `crimson` | `plum` | `forest`) and typed relation types.
- Persist with **`fieldnotes_save_ontology_lenses`**. Switch lenses instantaneously via **`fieldnotes_switch_lens`**.

### Stage 03 — `03 Graph` (Knowledge Graph, Epistemic Audit & Deliverables)
1. Extract canonical entities (with `aliases`), grounded `mentions`, and typed `triples`:
   - `observed`: directly verified across one or more focused slices (solid line in viewer)
   - `tension`: cross-source contradiction (amber dashed line)
   - `hypothesis`: causal inference or plausible lead requiring verification (amber dashed line)
2. Persist with **`fieldnotes_upsert_knowledge_graph`**. Every triple **must** cite at least one valid `sliceId`.
3. When the researcher edits, merges, renames, retypes, deletes, or confirms a hypothesis, record an immutable lock with **`fieldnotes_apply_graph_override`** so future re-extractions never overwrite human judgments.
4. Draft grounded reports (`framework`, `design`, `contradictions`, `timeline`, `custom`) with **`fieldnotes_save_artifact`**, passing real `citedNodeIds` and `citedEdgeIds`.

## Live Browser Viewer Sync

- After completing a stage, call **`fieldnotes_navigate_viewer`** (`sources` | `ontology` | `studio`, optional `selectedGraphItemId`, `highlightedSliceId`, `graphFilter`: `all` | `observed` | `hypothesis`).
- Always include the returned `viewerUrl` (e.g., `http://127.0.0.1:3000/?project=...&stage=studio`) in your final reply so the researcher can open or view it directly in their IDE built-in browser, Chrome, or FieldNotes Desktop.
