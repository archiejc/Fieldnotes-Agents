---
trigger: always_on
description: Frontend layout, typography, card hierarchy, and UX interaction rules distilled from design-taste-frontend (tasteskill 2.5.1) for FieldNotes.
---

# FieldNotes Frontend Layout & UX Rules (Taste-Skill Distilled)

Apply these rules whenever creating or modifying any frontend view, modal, card grid, or navigation surface.

## 1. Grid Alignment & Equal Content Edges
- Use one unified 12-column container (`max-width: 1280px`, equal left and right gutters, `24px` grid gap) per view; never mix full-bleed boxes above narrower multi-column content unless intentionally full-viewport canvas.
- In asymmetric layouts (e.g., `3 cols` left rail + `9 cols` main stage), the upper header/frame in the main stage MUST align flush to the exact left and right column edges of the cards below it.
- Keep top bar height (`52px`), brand position, and hairline border (`1px solid #E8EAEE`) consistent across adjacent views so view transitions never shift the header.
- Never follow a dedicated Landing Cover with a second half-screen marketing hero banner ("double landing page"). Workspace hubs keep header frames compact (`<= 140px` tall).

## 2. Affordance Integrity & Single Primary Action (`[action-repeat]`)
- **No fake buttons**: Never put non-interactive text inside a filled accent pill or button-shaped coloured box. Use typographic contrast instead (`#111318` lead sentence + `#5A606D` muted run-on sentence).
- **One primary filled action per screen**: Do not repeat the same primary CTA ("New Project") simultaneously as a filled top-bar button, a hero pill, and a giant action card on one screen.
- **No dead or broken filters**: Every sidebar row that looks interactive must perform a meaningful action. Never ship filter buckets derived from transient UI tab state where most buckets stay at `0`; filter by real data milestones (e.g., all, has sources, has graph, blank draft) or clearly style static process steps as non-clickable typographic lists.
- On zero-state / onboarding screens, place the primary creation CTA in the dominant focal column (`>= 50%` of main stage width), never squeezed into the far bottom-right corner.

## 3. Card Hierarchy (`Two levels, never three`) & Click Model
- **Never nest boxes inside cards for text or stats**: Do not put 4 bordered grey metric sub-boxes and 4 bordered stage mini-buttons inside a project card. Render card metrics on a clean `1px` hairline footer row using tabular numerals (`font-variant-numeric: tabular-nums`).
- **One unambiguous click target per card**: Make the entire project card the primary open target (`cursor: pointer`, `-2px` hover lift, top-right `↗` indicator), with at most quiet icon-only secondary utilities (`Export`, `Delete` with `stopPropagation`) in the footer corner.
- **Floating elevation consistency**: Elevated workspace/hub cards use `#FFFFFF` (or `#1A4BE0` for the single primary action tile), `8px` radius, `1px solid #E8EAEE` border, resting shadow `0 10px 28px rgba(17, 19, 24, 0.08)` lifting smoothly on hover, zero `backdrop-filter` glassmorphism, and silent `prefers-reduced-motion: reduce` fallback.

## 4. Colour, Fonts & Copy Restraint
- **90–95% neutral surface**: `#FFFFFF` / `#FAFAFB` grounds, `#111318` primary ink, `#5A606D` muted ink, `#1A4BE0` / `#153DB8` pure royal cobalt accent.
- **Strict zero violet/lavender**: Every token and pixel must stay outside OKLCH hue `270°–330°` (`C >= 0.015`).
- **100% self-hosted fonts**: Bundle via `@fontsource/*` only (`externalFontRequestCount === 0`).
- **Lean, human copy (`Title + 1 plain sentence`, zero code-style expressions)**:
  - Never wrap UI labels in code brackets (`[FieldNotes]`, `[0 Projects]`, `(ALL)`), and never render UI text or dates in a monospace code font (`JetBrains Mono`); use the primary UI sans-serif with `font-variant-numeric: tabular-nums` for numbers.
  - Never expose developer/data-structure terms (`JSON`, `PGlite`, `Local Blobs`, `Case #04`, `节点 / nodes`, `切片 / slices`, `实体 / entities`) on overview surfaces: use natural researcher language (`资料 / sources`, `摘录 / excerpts`, `导出备份 / Export backup`, `示例项目 / Sample project`).
  - Format dates naturally (`12月11日更新` / `Updated Dec 11`) instead of raw ISO timestamps (`2026-12-11 11:21`), and show `暂无资料` (`No sources yet`) on empty projects instead of `0 · 0 · 0` struct dumps.

## 5. Spec-First Stitch & Taste Workflow
- **Precedence**: Project `DESIGN.md` and `frontend-layout.md` always override generic skill defaults (`taste-design` is intentionally excluded so project-approved `Inter 800` cover typography and `8px` card radius are never overridden).
- **Step 1 — Translate & Prototype (Local `googboob`)**: Translate plain-language requests + reference screenshots/videos into precise UI/UX terminology and `DESIGN.md` tokens using `enhance-prompt` and `design-md`, then generate or sync visual screens on Stitch Canvas via `/Users/jiachenboo/.local/bin/stitch-mcp` (`/mcp/v2`) for visual sign-off before coding.
- **Step 2 — Execute (Cloud AGY Executor)**: Dispatch only the approved Spec + `DESIGN.md` (+ Stitch screen reference) to Cloud AGY (`archiejc/Fieldnotes-Agents` etc., keeping `.agents/rules/frontend-layout.md` and execution-side Stitch skills synced and using Cloud Network Secret placeholder `$STITCH_API_KEY` for `X-Goog-Api-Key` proxy injection).
- **Step 3 — Verify (Browser Gate)**: Audit equal content edges, zero purple (`OKLCH 270°–330°`), `100%` self-hosted `@fontsource/*` fonts, and zero code-style UI strings in real Chrome before delivery.
