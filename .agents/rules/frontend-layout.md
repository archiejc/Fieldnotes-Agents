---
trigger: always_on
description: Frontend layout, colour, theme, font, card hierarchy, copy, and Stitch workflow rules for FieldNotes.
---

# FieldNotes Frontend Layout & UX Rules

Apply to all frontend views, modals, card grids, and navigation surfaces.

## 1. Grid Alignment & Chrome
- Single unified 12-column container (`max-width: 1280px`, equal gutters, `24px` gap) per view; main-stage header must align flush with card edges below.
- Keep `52px` top bar, brand anchor, `1px solid var(--border)` border, and right `TopBarControls` (`中 / EN`, 3-state `Light/Dark/System` radiogroup, `AI 设置`/`AI Settings`) identical across adjacent views (`0px` shift).
- Never follow a Landing Cover with a second half-screen hero banner; hub headers stay `<= 140px` tall.

## 2. Affordance & Single Primary Action
- No fake pill buttons for plain copy; use typographic contrast (`var(--ink)` lead + `var(--ink-secondary)` muted tail).
- One filled primary CTA per screen (never duplicate "New Project" in top bar + hero + grid tile).
- Sidebar filters must map to real data milestones (or style static steps as non-clickable text).
- Zero-state CTA belongs in the dominant focal column (`>= 50%` stage width).

## 3. Card Hierarchy (`<= 2` Levels)
- Never nest bordered stat/stage sub-boxes inside project cards; place metrics in one `1px` hairline footer with `tabular-nums`.
- Entire card is the single open target (`-2px` lift, `↗`); footer holds only quiet icon utilities (`Export`, `Delete` via `stopPropagation`).
- Cards use `var(--surface)` (`#FFFFFF`/`#1A1D22`, primary action tile `var(--accent)` `#1258DC`/`#1072C3`), `8px` radius, `1px solid var(--border)`, `var(--shadow-card)`, zero `backdrop-filter`, and `prefers-reduced-motion: reduce`.

## 4. Colour, Theme, Fonts & Human Copy
- 3-state theme (`light | dark | system`, `fieldnotes.themeMode`) resolves synchronously before paint (`:root` `#FFFFFF`/`#FAFAFB` -> `[data-theme="dark"]` `#0F1115`/`#15171B`/`#1A1D22`), syncs Electron `nativeTheme` + `ui-preferences.json`, and uses pure cobalt (`#1258DC`/`#1072C3`/`#60A5FA`); **strict zero violet/purple** outside OKLCH hue `270°–330°` (`C >= 0.015`).
- 100% self-hosted `@fontsource/*` fonts (`externalFontRequestCount === 0`); zero `JetBrains Mono` in UI prose or dates (use UI sans + `tabular-nums`).
- Never wrap UI labels in `[brackets]` or expose dev jargon (`JSON`, `PGlite`, `Local Blobs`, `Case #04`, `节点/切片/实体`) on overview surfaces; use human terms (`资料/sources`, `摘录/excerpts`, `Updated Dec 11`, `暂无资料`).

## 5. Spec-First Stitch Gate
- `DESIGN.md` and `frontend-layout.md` override generic defaults (`taste-design` is intentionally excluded so `Inter 800` cover typography and `8px` radius stay intact).
- Flow: (1) Prototype via `enhance-prompt` + `design-md` + `stitch-mcp`; (2) Dispatch approved Spec + `DESIGN.md` using `$STITCH_API_KEY`; (3) Verify edges, zero OKLCH `270°–330°`, `@fontsource/*`, and copy in real Chrome.
