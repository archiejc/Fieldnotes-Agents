---
trigger: always_on
description: Frontend layout, colour, font, card hierarchy, copy, and Stitch workflow rules for FieldNotes.
---

# FieldNotes Frontend Layout & UX Rules

Apply to all frontend views, modals, card grids, and navigation surfaces.

## 1. Grid Alignment & Chrome
- Single unified 12-column container (`max-width: 1280px`, equal gutters, `24px` gap) per view; main-stage header must align flush with card edges below.
- Keep `52px` top bar, brand anchor, and `1px solid #E8EAEE` border identical across adjacent views (`0px` shift).
- Never follow a Landing Cover with a second half-screen hero banner; hub headers stay `<= 140px` tall.

## 2. Affordance & Single Primary Action
- No fake pill buttons for plain copy; use typographic contrast (`#111318` lead + `#5A606D` muted tail).
- One filled primary CTA per screen (never duplicate "New Project" in top bar + hero + grid tile).
- Sidebar filters must map to real data milestones (or style static steps as non-clickable text).
- Zero-state CTA belongs in the dominant focal column (`>= 50%` stage width).

## 3. Card Hierarchy (`<= 2` Levels)
- Never nest bordered stat/stage sub-boxes inside project cards; place metrics in one `1px` hairline footer with `tabular-nums`.
- Entire card is the single open target (`-2px` lift, `↗`); footer holds only quiet icon utilities (`Export`, `Delete` via `stopPropagation`).
- Cards use `#FFFFFF` (primary action tile `#1A4BE0`), `8px` radius, `1px solid #E8EAEE`, shadow `0 10px 28px rgba(17, 19, 24, 0.08)`, zero `backdrop-filter`, and `prefers-reduced-motion: reduce`.

## 4. Colour, Fonts & Human Copy
- 90–95% neutral surfaces (`#FFFFFF`/`#FAFAFB`, `#111318`/`#5A606D` ink) with pure cobalt (`#1A4BE0`/`#153DB8`); **strict zero violet/purple** outside OKLCH hue `270°–330°` (`C >= 0.015`).
- 100% self-hosted `@fontsource/*` fonts (`externalFontRequestCount === 0`); zero `JetBrains Mono` in UI prose or dates (use UI sans + `tabular-nums`).
- Never wrap UI labels in `[brackets]` or expose dev jargon (`JSON`, `PGlite`, `Local Blobs`, `Case #04`, `节点/切片/实体`) on overview surfaces; use human terms (`资料/sources`, `摘录/excerpts`, `Updated Dec 11`, `暂无资料`).

## 5. Spec-First Stitch Gate
- `DESIGN.md` and `frontend-layout.md` override generic defaults (`taste-design` is intentionally excluded so `Inter 800` cover typography and `8px` radius stay intact).
- Flow: (1) Prototype via `enhance-prompt` + `design-md` + `stitch-mcp`; (2) Dispatch approved Spec + `DESIGN.md` using `$STITCH_API_KEY`; (3) Verify edges, zero OKLCH `270°–330°`, `@fontsource/*`, and copy in real Chrome.
