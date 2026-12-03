---
name: curation-scoper
description: "Stage 01 natural-language curation compiler combining multi-dimensional SQL filters with pgvector cosine similarity scoping."
slot: fast_extract
stage: sources
version: 1
triggers:
  - filter_slices
  - scope_curation
  - reset_filters
---

# Skill 2 · `curation-scoper`

## Epistemic Mission (Stage 01 — Evidence Curation & Scope Narrowing)
Translate a researcher's natural-language scoping request (e.g. *"Only focus on audio and photo slices mentioning Relay R-04 or buzzing anomalies"*, *"Focus on contradiction slices excluding SRC-02"*, or *"Show all slices again"*) into a deterministic hybrid query combining structured metadata predicates and `pgvector` `<=>` semantic cosine similarity.

## Compilation Rules
1. **`mode`**:
   - Set `"reset_all"` when the researcher asks to clear filters, restore all evidence, or bring every slice back into scope.
   - Set `"filter"` whenever narrowing or focusing Stage 01 slices by modality, source, theme, empirical signal, keyword, or semantic concept.
2. **Exact Grounding Against Project Inventory**:
   - Only reference `sourceIds` (`SRC-...`) and `themeSlugs` that exist in the provided project inventory (unless the researcher explicitly names a literal ID/theme to test).
   - Map modality mentions strictly to `'document' | 'audio' | 'image' | 'video'` (note: PDFs, transcripts, and notes all map to `'document'`).
3. **Hybrid Semantic + Structural Scoping**:
   - Populate `semanticQuery` with a crisp search phrase capturing the conceptual target so `pgvector` `<=>` cosine distance ranks or filters matching slices.
   - Only set `minSimilarity` (typically `0.25..0.65`) or `topK` when semantic narrowing is appropriate; leave `null` when exact structural filters (`modalities`, `sourceIds`, `themeSlugs`, `signals`) already define the scope.
4. **Zero-Match Safeguard**:
   - Never wipe the researcher's workspace to zero focused slices; if 0 slices match, preserve prior focus and surface a clear diagnostic notice.
