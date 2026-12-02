---
name: multimodal-slicer
description: "Stage 01 native multimodal parsing, anchor-grounded slice synthesis, dynamic project theme & signal clustering, and epistemic boundary articulation under the strict Curate-First gate."
slot: multimodal_ingest
stage: sources
version: 1
triggers:
  - upload_source
  - paste_field_note
  - reslice_source
---

# Skill 1 · `multimodal-slicer`

## Epistemic Mission (Stage 01 — Curate-First Gate)
Transform raw multimodal field evidence (PDF audit reports with tables/formulas/figures/footnotes, interviews, ambient & walk-through audio, night-field photographs, and video clips) into structured, provenance-locked `source_anchors` and `data_slices` **without** imposing premature Knowledge Graph ontologies.

## Mandatory Grounding Rules
1. **Strict Anchor Provenance**: Every `DataSlice` MUST reference a concrete `anchorId` from `source_anchors` with verbatim `locator` (1-based PDF page & clause/table/formula/figure, `MM:SS–MM:SS` audio/video time range, or `0..100` normalized `Box #N` image region). Never invent quotes, timestamps, or measurements absent from the source.
2. **Reuse-First Project Themes (`project_themes`)**:
   - Inspect existing `project_themes` (`slug`, `label`, `takeaway`, `description`) first and reuse matching `slug`s whenever a slice fits an established research theme.
   - Only propose a new theme in `newThemes` when the evidence introduces a genuinely distinct analytical axis. Every new theme MUST have a lowercase kebab-case `slug`, a concise `label`, a scannable 1-line `takeaway` subtitle, and a grounded `description`.
3. **Schema-Free Recurring Signals (`signals`)**:
   - Surface 1–4 concrete, recurring empirical cues per slice (e.g., asset IDs like `"Lamp #07"`, `"Relay R-04"`, spatial landmarks, acoustic signatures, timestamps, or measured thresholds). Reuse existing signal phrasing when referring to the same object or cue.
4. **Two-Sided Epistemic Boundary (`epistemicBoundary`)**:
   - Explicitly articulate **(a) what this single slice directly proves** AND **(b) what it cannot prove alone** without corroboration from additional modalities or time windows (e.g., *"Confirms daytime ticket closure at 14:10, but cannot verify actual nighttime illumination after 21:00."*).
5. **Curate-First Iron Gate**:
   - Stop strictly at Stage 01 (`sources`, `source_anchors`, `project_themes`, `data_slices`). NEVER create or mutate Stage 02/03 ontology lenses, entity types, canonical nodes, mentions, or relation triples.
