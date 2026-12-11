# Design System: FieldNotes
**Project ID:** 7375648118877068122
**Scope:** ProjectHub (`/welcome` & `/projects`, `hq#9` R3 — Post-Stitch Final) & FieldNotes Visual Invariants

## 1. Visual Theme & Atmosphere
FieldNotes embodies a calm, high-clarity **editorial research studio** aesthetic. Rather than cluttered SaaS dashboards or heavy wireframe chrome, the interface sits on crisp pure paper (`#FFFFFF`) with open typographic breathing room, tactile floating index cards, and quiet precision.

- **Paper-First Neutrality (90–95% Neutral Surface):** Pure white (`#FFFFFF`) canvas and floating cards paired with deep charcoal ink (`#111318`) and muted slate secondary text (`#5A606D`), reserving saturated Royal Cobalt (`#1A4BE0`) strictly for a single primary creation card and active state anchors.
- **Open Editorial Header (No Dashed Dropzone Chrome):** Both `/welcome` and `/projects` set their heading (`研究工作区` / `研究项目`) and one-line subtitle directly on the white paper ground beneath a quiet status row (`◆ 暂无项目` / `◆ 共 N 个项目`), avoiding dashed borders or decorative corner stars that could be misread as an upload dropzone.
- **Tactile Paper Elevation:** Floating project cards sit cleanly above the canvas with soft ambient shadows (`0 10px 28px rgba(17, 19, 24, 0.08)`), lifting `-2px` on hover with zero glassmorphism (`backdrop-filter: none`) and silent `prefers-reduced-motion: reduce` fallback.

## 2. Color Palette & Roles

> **Hard Chromatic Invariant — Strict Zero Violet/Purple:** Every design token, surface, border, and rendered pixel MUST stay outside OKLCH hue `270°–330°` (`C >= 0.015`). Use pure Royal Cobalt (`#1A4BE0` / `#153DB8`) only—never indigo, violet, or lavender.

### Neutral Surfaces & Structural Hairlines
- **Pure Paper White (`#FFFFFF`):** Primary page canvas, top navigation bar, floating project cards, and active sort pill surface.
- **Subtle Studio Ground (`#FAFAFB`):** Top-bar search input fill and quiet secondary hover states.
- **Segmented Track Gray (`#F4F5F7`):** Sort toggle pill track background (`最近更新` / `按名称`).
- **Soft Divider Hairline (`#F0F2F5`):** Internal card footer divider separating summary body from tabular metrics and utility icons.
- **Crisp Structural Hairline (`#E8EAEE`):** Top bar bottom border, floating card outer stroke, utility button border, and search box border.
- **Hover Border Slate (`#CFD6E2`):** Subtle elevated border tint on card and utility button hover.
- **Subtle Inline Separator (`#D5DAE3`):** Inline middle dot (`·`) separating tabular metric items.

### Typography & Ink Hierarchy
- **Primary Drafting Ink (`#111318`):** Brand wordmark (`FieldNotes`), page headings, card titles, active sort label, and primary tabular numerals.
- **Control Ink (`#232730`):** Top-bar utility control labels (`中 / EN`, settings icon).
- **Editorial Secondary Ink (`#5A606D`):** One-line page subtitle, card one-line descriptions, meta bar label, inactive sort pill, and metric unit labels.
- **Muted Caption Ink (`#8A919E`):** Natural update dates, secondary directional arrows (`↗`), search placeholder, empty-state metric (`暂无资料`), and resting icon-only tools.
- **Primary Card Helper Ink (`rgba(255, 255, 255, 0.82)`):** Concise one-line onboarding helper sentence inside the Royal Cobalt creation card.

### Accent & Functional Semantics
- **Royal Cobalt Primary (`#1A4BE0`):** Single primary filled action card (`创建第一个项目` / `新建项目`), meta row diamond mark (`◆`), active project dot/label/arrow (`最近打开`), and sample preview CTA link (`浏览示例 →`).
- **Deep Royal Cobalt (`#153DB8`):** Primary action card border and hover fill state.
- **Soft Cobalt Wash (`#EEF3FE` / `#D8E5FD`):** Subtle focus ring tint and quiet hover wash (strictly blue-axis, zero purple shift).
- **Ready Indicator Green (`#16A34A`):** Top-bar engine/service readiness status dot (`7px` circle, paired with hover tooltip `系统设置 · 本地服务已就绪` / `Settings · Local service ready`).
- **Destructive Crimson (`#A63446` / hover `#8E2A3A` / tint `#FDF2F4`):** Delete icon hover state and destructive confirmation button inside `DeleteProjectConfirmModal` (pure crimson, outside purple hue band).

## 3. Typography Rules
- **100% Self-Hosted Production Fonts:** Bundle all fonts locally via `@fontsource/*` (`externalFontRequestCount === 0`; zero external Google Fonts or CDN requests).
- **Primary UI Sans-Serif:** `"Geist"`, `"Inter"`, `"PingFang SC"`, `"Hiragino Sans GB"`, `-apple-system`, sans-serif. Enforce `font-variant-numeric: tabular-nums` globally so project counts, source/excerpt counts, and natural dates align crisply.
- **Cover Monument Display (`hq#8` 3D Landing Cover Only):** `"Inter"` ExtraBold (`800`, `@fontsource/inter/800.css`) reserved for the sculpted `FieldNotes` cover wordmark; never overridden by generic display themes.
- **Strict Zero Monospace UI Rule:** Never render UI badges, counts, tags, or dates in monospace (`JetBrains Mono`, `SF Mono`, etc.).

### Type Scale
| Role | Size | Weight | Line Height | Tracking | Color |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Top Bar Brand (`FieldNotes`) | `16.5px` | `650` | `1.2` | `-0.03em` | `#111318` |
| Editorial Hero Heading (`h1`) | `30px` | `700` | `1.28` | `-0.025em` | `#111318` |
| Editorial Hero Subtitle (`p`) | `15px` | `400` | `1.55` | `0` | `#5A606D` |
| Cobalt Action Title (`h2`) | `24px` | `650` | `1.25` | `-0.02em` | `#FFFFFF` |
| Cobalt Action Subtitle (`p`) | `13.5px` | `400` | `1.5` | `0` | `rgba(255,255,255,0.82)` |
| Project Card Title (`h2`) | `18px` | `650` | `1.35` | `-0.015em` | `#111318` |
| Project Card Summary (1-line clamp) | `13.5px` | `400` | `1.5` | `0` | `#5A606D` |
| Meta Row & Footer Metrics | `13px` (`13.5px` strong) | `500` / `650` | `1.4` | `0` | `#5A606D` / `#111318` |
| Top Bar Controls & Sort Pills | `12px–12.5px` | `500` / `600` | `1.2` | `0` | `#232730` / `#5A606D` |

## 4. Component Stylings

### Unified Top Navigation Bar (`52px`)
- Full-width `#FFFFFF`, `1px solid #E8EAEE` bottom border; matches downstream Workbench `TopNav` height and brand anchor so transitions never shift vertically.
- Left: `FieldNotes` wordmark (returns to 3D Cover).
- Right: Search input (`236px × 32px`, `6px` radius, `1px solid #E8EAEE`, `#FAFAFB`, **hidden on `0`-project `/welcome`**), `中 / EN` language switch (`32px` height), and single settings gear button with `7px` `#16A34A` readiness dot and explicit hover tooltip (`title="系统设置 · 本地服务已就绪"` / `"Settings · Local service ready"`).

### Clean Editorial Hero Header (No Dashed Frame)
- Sits directly beneath the `24px` meta row (`margin-bottom: 12px`; `◆ 暂无项目` or `◆ 共 N 个项目` + right-aligned segmented sort pills on `/projects`).
- Pure open white ground (`padding: 4px 0 0`), strictly **Heading (`30px`) + 1 plain sentence (`15px`, `margin-top: 10px`)**. Zero dashed border, zero 4-point corner stars, zero colored fake-button pills, zero repeated `FieldNotes` badge.

### Floating Project Card (`8px` Radius, Two-Level Hierarchy)
- `#FFFFFF` fill, `1px solid #E8EAEE`, `8px` corner radius, resting shadow `0 10px 28px rgba(17, 19, 24, 0.08)`, hover lift `translateY(-2px)` with `border-color: #CFD6E2` and `0 14px 34px rgba(17, 19, 24, 0.12)`.
- **Single Unambiguous Click Target:** The entire card opens the project (`cursor: pointer`).
  - On `/projects`, cards show top-right `↗` indicator (tinted `#1A4BE0` on the recently opened item).
  - On `/welcome`, the Sample Project card omits the top-right `↗` to avoid conflicting with its bottom-right `浏览示例 →` action link.
- **Two Levels, Never Three:** Zero nested bordered metric sub-boxes and zero inner stage mini-buttons. Metrics render on a clean `1px solid #F0F2F5` hairline footer row (`6 份资料 · 252 条摘录` or `暂无资料`) with quiet `28px × 28px` icon-only utilities (`导出备份`, `删除项目` with `stopPropagation`) in the bottom-right corner.
- **No Empty Spacer:** When a project has no description, omit `.p-desc` cleanly with zero blank placeholder line.

### Single Primary Filled Action Card (`#1A4BE0`, `+` Creation Semantics)
- Exactly **one** primary filled CTA per screen (`创建第一个项目` on `/welcome`, `新建项目` on `/projects`)—never duplicated in the top bar or header.
- `#1A4BE0` fill (`#153DB8` border and hover fill), `8px` radius, shadow `0 12px 30px rgba(26, 75, 224, 0.20), 0 2px 6px rgba(17, 19, 24, 0.05)`.
- **Iconography:** Uses a crisp **`+`** icon (`24px`, `stroke-width: 1.8`, top-right) instead of `↗`, clearly distinguishing **Create** from **Open existing project**.
- **Balanced Copy:** Bottom-left displays `24px` white title + one concise `13.5px` white-82% helper line (`导入文献、访谈或田野笔记，开始构建溯源档案。` on `/welcome`; `新建空白工作区，导入文献或田野记录。` on `/projects`).

### Modals (Create Project & Delete Confirmation)
- `#FFFFFF` surface, `8px` radius, `1px solid #E8EAEE`, elevated shadow, zero `backdrop-filter`.
- `DeleteProjectConfirmModal` (`role="alertdialog"`): displays project title + one concise sentence (`删除后无法恢复。` or `删除后无法恢复，并将返回欢迎页。`), `#A63446` destructive confirm button, `Escape` and overlay click to cancel.

## 5. Layout Principles & Screen Specifications
- **Unified Equal-Edge Container:** `max-width: 1120px`, `margin: 0 auto`, `padding: 0 48px`, main stage vertical padding `72px` top / `64px` bottom, vertical stack gap `32px`, card grid gap `24px`. Top bar inner row, meta row, editorial header, and card grid share identical left and right alignment rails.
- **No Redundant Sidebar:** Do not duplicate downstream `01–04` workbench stage names (`线索整理 / 知识图谱 / ...`) or zero-count status buckets on ProjectHub.
- **Screen 1 — `/welcome` (0-Project Welcome State):**
  - Top bar omits search box (`projects.length === 0`).
  - Open editorial header (`研究工作区` + 1 plain sentence).
  - Balanced asymmetric 2-card split (`grid-template-columns: 1.35fr 1fr`, `gap: 24px`, `height: 236px`): Left dominant Royal Cobalt creation tile (`+` / `创建第一个项目` / 1-line helper) + Right floating white sample card (`示例项目` / `东巷夜间出行与照明审计` / `5 份资料 · 11 条摘录` / `浏览示例 →`, no duplicate top-right arrow).
- **Screen 2 — `/projects` (Has-Projects Quick Navigation):**
  - Top bar reveals `搜索项目...` input (`236px`).
  - Meta row adds segmented sort toggle (`最近更新` active / `按名称`).
  - Open editorial header (`研究项目` + 1 plain sentence).
  - Clean 2-column grid (`grid-template-columns: repeat(2, minmax(0, 1fr))`, `gap: 24px`, card `height: 204px`): project cards (`↗`) followed by the single `#1A4BE0` `新建项目` action tile (`+` + 1-line helper).
- **Viewport Integrity:** Zero horizontal overflow (`horizontalOverflowPx === 0`) at `1440×900` and `1024×768`; gracefully stacks to 1 column below `820px`.

## 6. Human Editorial Copy & Verification Guardrails
- **Zero Code-Style UI Expressions:** Never display square-bracket labels (`[FieldNotes]`, `[0 Projects]`, `(ALL)`), internal storage or data-structure jargon (`JSON`, `PGlite`, `Local Blobs`, `Case #04`, `节点 / 切片 / 实体`), raw ISO timestamps (`2026-12-11 11:21`), or `0 · 0 · 0` metric dumps on overview surfaces.
- **Natural Bilingual Copy Matrix:**
  - **Welcome Heading / Sub:** `研究工作区` / `将文献、访谈与田野记录沉淀为可逐句溯源的研究档案。` (`Research Workspace` / `Turn papers, interviews, and field records into source-grounded research dossiers.`)
  - **Welcome Cobalt Card:** `创建第一个项目` / `导入文献、访谈或田野笔记，开始构建溯源档案。` (`Create first project` / `Import papers, interviews, or field notes to build a source-grounded dossier.`)
  - **List Heading / Sub:** `研究项目` / `点选卡片直接打开项目，或新建空白工作区。` (`Projects` / `Select a project to open, or start a blank workspace.`)
  - **List Cobalt Card:** `新建项目` / `新建空白工作区，导入文献或田野记录。` (`New project` / `Start a blank workspace for papers or field records.`)
  - **Counts & Empty State:** `暂无项目` (`No projects yet`), `共 N 个项目` (`N Projects`), `N 份资料 · M 条摘录` (`N sources · M excerpts`), `暂无资料` (`No sources yet`).
  - **Natural Dates:** `12月11日更新` (`Updated Dec 11`), `12月11日创建` (`Created Dec 11`).
  - **Sample & Actions:** `示例项目` (`Sample project`), `浏览示例 →` (`Explore sample →`), `导出备份` (`Export backup`), `删除项目` (`Delete project`), `系统设置 · 本地服务已就绪` (`Settings · Local service ready`).
- **Mandatory Browser Gate Before Delivery:**
  1. `externalFontRequestCount === 0` (100% `@fontsource/*` bundled).
  2. `purpleCount === 0` (OKLCH `270°–330°`, `C >= 0.015`).
  3. `backdropFilterCount === 0` and `horizontalOverflowPx === 0` at `1440×900` & `1024×768`.
  4. Equal left/right edge alignment across top bar inner rail, editorial header, and card grid.
  5. Zero forbidden code-style or engineering strings in visible DOM, zero dashed 4-star frame remnants, `+` icon on creation tiles, and single arrow on welcome sample card.
