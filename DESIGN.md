# Design System: FieldNotes
**Project ID:** 7375648118877068122
**Scope:** Full-Site System — `ProjectHub` (`/welcome` & `/projects`, `hq#9`), Workbench `01–04`, Sidekick Dock & Global Modals (`hq#10` Post-Stitch Final)

## 1. Visual Theme & Atmosphere
FieldNotes embodies a calm, high-clarity **editorial research studio** aesthetic. Rather than cluttered SaaS dashboards, dark pill buttons, or heavy wireframe chrome, every view (`/welcome`, `/projects`, `01–04` workbenches, and modals) sits on crisp pure paper (`#FFFFFF`) with cool secondary rails (`#FAFAFB`), tactile floating index cards on the Hub, and quiet Royal Cobalt (`#1258DC`) focus anchors.

- **Paper-First Neutrality (90–95% Neutral Surface):** Pure white (`#FFFFFF`) canvas, reading sheets, and modals paired with deep charcoal ink (`#111318`) and muted slate secondary text (`#5A606D`), reserving solid Royal Cobalt (`#1258DC`) strictly for a single primary CTA per screen (plus active modal submission buttons).
- **Open Editorial Header (`ProjectHub`, Zero Dashed Dropzone Chrome):** Both `/welcome` and `/projects` set their heading (`研究工作区` / `研究项目`) and one-line subtitle directly on the white paper ground beneath a quiet status row (`◆ 暂无项目` / `◆ 共 N 个项目`), avoiding dashed borders or decorative corner stars.
- **Tactile Paper Elevation:** Floating project cards and elevated dialogs sit cleanly above the canvas with soft ambient shadows (`0 10px 28px rgba(17, 19, 24, 0.08)` / `0 14px 38px rgba(17, 19, 24, 0.12)`), zero glassmorphism (`backdrop-filter: none`), and silent `prefers-reduced-motion: reduce` fallback.

## 2. Color Palette & Roles

> **Hard Chromatic Invariant — Strict Zero Violet/Purple:** Every design token, surface, border, and rendered pixel MUST stay outside OKLCH hue `270°–330°` (`C >= 0.015`). Use pure Royal Cobalt (`#1258DC` / `#0F53C6` light; `#1072C3` / `#0C6CB4` dark) only—never indigo, violet, or lavender.

### Neutral Surfaces & Structural Hairlines
- **Pure Paper White (`#FFFFFF`):** Primary page canvas, full-width `52px` top navigation bar, reading surfaces, modals, and floating project cards.
- **Subtle Studio Ground (`#FAFAFB`):** Workbench left/right rails (`EvidenceLocker`, `OntologyStage`, `SynthesisReportWorkbench` rails, Sidekick dock), search input fill, and quiet secondary cards.
- **Segmented Track Gray (`#F4F5F7`):** Sort toggles, filter tracks, and neutral disabled button backgrounds.
- **Soft Divider Hairline (`#F0F2F5`):** Internal card footer dividers and row hairlines.
- **Crisp Structural Hairline (`#E8EAEE`):** Top bar bottom border, rails, card outer strokes, outlined secondary buttons (`导出报告` on `01–03` / `+ 添加资料` on `04`), inputs, and disabled button borders.
- **Hover Border Slate (`#CFD6E2`):** Subtle elevated border tint on hover.
- **Subtle Inline Separator (`#D5DAE3`):** Inline middle dot (`·`) separating tabular metric items.

### Typography & Ink Hierarchy
- **Primary Drafting Ink (`#111318`):** Brand wordmark (`FieldNotes`), page headings, card/report headings, and primary numerals (strictly NOT used as solid accent fills for CTAs or active filter pills outside media overlays).
- **Control Ink (`#1F232A`):** Top-bar secondary controls and body copy.
- **Editorial Secondary Ink (`#585C64`):** Subtitles, inactive tabs/filters, metadata labels, and card summaries.
- **Muted Caption & Disabled Ink (`#575B63` light / `#9CA0A6` dark):** Natural update dates, muted directional arrows (`↗`), empty metrics (`暂无资料`), and disabled button ink (`>= 4.5:1` WCAG AA contrast).
- **Neutral Cool-Gray Disabled State (Zero Lavender Dilution):** Primary `#1258DC` buttons MUST NEVER use low opacity (`disabled:opacity-40`) over white—which washes into light blue-violet and drops contrast. Disabled buttons use explicit neutral tokens: `background: var(--disabled-bg)`, `border: 1px solid var(--disabled-border)`, `color: var(--disabled-ink)`, `opacity: 1`, `cursor: not-allowed`.
- **Primary Card Helper Ink (`rgba(255, 255, 255, 0.94)`):** Concise one-line helper text inside the Hub Royal Cobalt creation card (`>= 4.5:1` over both `#1258DC` and `#1072C3`).

### Accent & Functional Semantics
- **Royal Cobalt Primary (`#1258DC`):** Single solid primary CTA per screen and modal primary submit buttons.
- **Deep Royal Cobalt (`#0F53C6`):** Hover fill and border for solid Royal Cobalt CTAs.
- **Soft Cobalt Wash (`#EAF2FE` / `#BFDBFE`):** Workbench `01–04` & Sidekick active tabs, segmented toggles, filter chips, step number badges (`01–04`), excerpt provenance chips (`摘录 01` / `Excerpt 01`), internal workbench actions (including Stage `04` empty-state generate CTA and Sidekick send/apply buttons), and hover washes. Strictly pure blue-axis (`hue ~254°–262°`), zero purple shift across all `0..255` alpha blends.
- **Ready Indicator Green (`#16A34A` dot / `#15803D` text light, `#22C55E` dot / `#4ADE80` text dark):** Top-bar engine readiness dot (`7px` circle) and verified/grounded status pills (`#ECFDF3` / `#BBF7D0`).
- **Tension Amber (`#C27803` border / `#9A5B02` text light, `#F59E0B` / `#FBBF24` text dark):** Attention nudges and epistemic tension dashed links (`#F59E0B` on graph canvas).
- **Destructive Crimson/Terracotta (`#A63446` / hover `#8E2A3A` / tint `#FDF2F4` light; `#C44C28` / hover `#BA4A26` / text `#F08F42` / tint `#26292E` dark):** Delete icons and confirmation CTAs (`DeleteProjectConfirmModal`, `GoogleDriveModal` delete confirm).

## 3. Typography Rules
- **100% Self-Hosted Production Fonts:** Bundle all fonts locally via `@fontsource/*` (`externalFontRequestCount === 0`; zero external Google Fonts or CDN requests).
- **Primary UI Sans-Serif:** `"Geist"`, `"Inter"`, `"PingFang SC"`, `"Hiragino Sans GB"`, `-apple-system`, sans-serif. Enforce `font-variant-numeric: tabular-nums` globally across numbers, counts, dates, version tags, and zoom levels.
- **Longform Synthesis Serif:** `"Newsreader"` (`font-serif`) for Stage `04` synthesis prose headings, blockquotes, and stage empty-state titles.
- **Cover Monument Display (`hq#8` 3D Landing Cover Only):** `"Inter"` ExtraBold (`800`, `@fontsource/inter/800.css`) reserved for the sculpted `FieldNotes` cover wordmark; never overridden by generic display themes.
- **Strict Zero Monospace UI Rule:** Never render UI badges, counts, modality tags, page numbers, inputs, dates, or buttons in monospace (`font-mono`, `JetBrains Mono`, `SF Mono`). Monospace is strictly restricted to literal Markdown `<pre>` / inline `<code>` code snippets inside report prose (`AcademicContent`) and terminal fallback snippets.

### Type Scale
| Role | Size | Weight | Line Height | Tracking | Color |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Top Bar Brand (`FieldNotes`) | `16.5px` | `650` | `1.2` | `-0.03em` | `#111318` |
| Editorial Hero Heading (`h1`) | `30px` | `700` | `1.28` | `-0.025em` | `#111318` |
| Editorial Hero Subtitle (`p`) | `15px` | `400` | `1.55` | `0` | `#585C64` |
| Cobalt Action Title (`h2`) | `24px` | `650` | `1.25` | `-0.02em` | `#FFFFFF` |
| Cobalt Action Subtitle (`p`) | `13.5px` | `400` | `1.5` | `0` | `rgba(255,255,255,0.94)` |
| Project Card Title (`h2`) | `18px` | `650` | `1.35` | `-0.015em` | `#111318` |
| Card / Rail / Modal Prose | `12px–14px` | `400–650` | `1.4–1.6` | `0` | `#111318` / `#585C64` |
| Top Bar Tabs & Controls | `11.5px–13px` | `500` / `600` | `1.2` | `0` | `#1258DC` / `#1F232A` |

## 4. Component Stylings & Sitewide Consistency (`hq#10`)

### Corner Radius Scale (`8px` Containers + `6px` Controls, Zero Pill Buttons)
- **`8px` Containers:** Modals, floating ProjectHub cards, Cobalt action cards, dropzones, preset cards, Rolodex facet cards, charts, and composer wrappers.
- **`6px` Controls:** Buttons, inputs, selects, textareas, segmented filter tracks, breadcrumb step badges, filter tags, and excerpt provenance chips (`4px` inside tight segmented switchers and inline text citation spans).
- **Zero Pill Buttons:** Never apply `rounded-full`, `rounded-2xl`, `rounded-3xl`, `rounded-[16px]`, or `rounded-[28px]` to buttons, inputs, tabs, or dialogs. Circular (`rounded-full`) geometry is strictly reserved for `6px–8px` status indicator dots and SVG graph entity nodes.

### Adaptive 3-State Theme System (`Light / Dark / System`)
- **Theme Persistence & Zero-FOUC:** `fieldnotes.themeMode` (`'light' | 'dark' | 'system'`, default `'system'`) persists across port changes via Electron `userData/ui-preferences.json` (`--fieldnotes-theme-mode=` -> `window.fieldnotesDesktop.initialThemeMode`), resolves synchronously in `index.html` `<head>` (`data-theme` + `color-scheme`) before paint, waits for `ready-to-show` (`show: false` -> `win.show()`), subscribes to `prefers-color-scheme`, and syncs Electron `nativeTheme.themeSource` + `BrowserWindow.setBackgroundColor(...)`.
- **Light (`:root`) → Dark (`[data-theme="dark"]`) Semantic Tokens:** `--bg` (`#FFFFFF` / `#0F1115`), `--rail-bg` (`#FAFAFB` / `#15171B`), `--surface` (`#FFFFFF` / `#1A1D22`), `--surface-elevated` (`#FFFFFF` / `#1E2126`), `--subtle` (`#F4F5F7` / `#22252A`), `--border` (`#E8EAEE` / `#26292E`), `--ink` (`#111318` / `#F3F5F8`), `--ink-body` (`#1F232A` / `#D8DCE3`), `--ink-secondary` (`#585C64` / `#9CA0A6`), `--ink-faint` (`#575B63` / `#9CA0A6`), `--accent` (`#1258DC` / `#1072C3`), `--accent-hover` (`#0F53C6` / `#0C6CB4`), `--accent-text` (`#1258DC` / `#60A5FA`), `--accent-tint` (`#EAF2FE` / `#14233C`), `--accent-border` (`#BFDBFE` / `#1C3E73`), `--cover-bg` (`#F8F9FB` / `#0F1115`). All dark tokens and obsidian cover relief inks pass OKLCH zero-purple (`H ∉ [270°, 330°]`) across all `0..255` alpha blends.

### Cross-View Top Bar Zero-Shift Rail (`52px`, `Δ = 0px`)
- Full-width bar (`height: 52px`, `border-bottom: 1px solid var(--border)`) spanning `100%` viewport width across `ProjectHub` (`/welcome` & `/projects`) and Workbench `TopNav` (`01–04`) with identical `padding: 0 24px` (`lg:px-6`), `0 16px` (`sm:px-4`), and `0 8px` (`px-2`, `< 640px`) horizontal gutters.
- **Left Anchor parity:** Identical `.fn-hub-brand` typography (`FieldNotes`) pinned at identical `x/y` coordinates across all transitions (`/welcome` ↔ `/projects` ↔ `01–04`). At `390×844` and `768×844`, `project-switcher-trigger` stays shrinkable (`min-w-0 flex-1 shrink max-w-[96px] sm:max-w-[156px]`) so `AI 设置` / `AI Settings` stays unclipped on one row with zero horizontal overflow.
- **Right Anchor parity (`TopBarControls`):** Identical trailing cluster across `ProjectHub` and `TopNav`: `中 / EN` language switch + 3-state `Light / Dark / System` (`theme-cycle-mobile-btn` at `<640px`, segmented `radiogroup` at `>=640px`) + `AI 设置` / `AI Settings` button (Lucide `Settings` icon, **always-visible label** across `390px`–`1440px`, `7px` `#16A34A` / `#9AA1AE` readiness dot backed by shared `resolveAiEngineReadiness`) pinned cleanly at the far right edge (`Δx = 0px`).
- **Cloud Guest Mode Exception (`html[data-fn-guest="true"]`):** In cloud guest sessions, the trailing Google account control is replaced in-place by `GuestSessionControl` (`游客体验 · 退出并清空` / `Guest · Exit & clear` at `>=1024px`, icon + `退出` / `Exit` below `1024px`) at the same `52px` bar height (`Δ = 0px`). Because guests cannot modify shared server model configuration, Google Drive integrations, or team project visibility, `src/auth/guestMode.css` hides `AI 设置` / `AI Settings`, Drive controls, and team-sharing switches while active.
- **Cloud Welcome Gate (`WelcomeGate`):** Single left-aligned `420px` card (`var(--surface)`, `1px solid var(--border)`, `8px` radius, `var(--shadow-card)`, zero `backdrop-filter`) hosting the `FieldNotes` wordmark + `中 / EN` toggle, a single filled `var(--accent)` primary CTA (`使用 Google 账号登录` / `Sign in with Google`), and (when enabled) a secondary outline CTA (`以游客身份体验` / `Try as a guest`) paired immediately with bold ink-colored permanent-deletion copy (`永久删除，无法恢复` / `permanently deleted and cannot be recovered`).
- Meanwhile, `ProjectHub` main stage keeps its balanced content width (`max-width: 1120px`, `padding: 0 48px`) unchanged.

### Single Primary Filled Action Rule (1 Solid `#1258DC` Button Per Screen)
- **`/welcome` & `/projects`:** Single `#1258DC` creation card (`创建第一个项目` / `新建项目`); top bar contains zero creation pill.
- **Workbench `01` (`线索整理`), `02` (`本体框架`), `03` (`知识图谱`):** ONLY top-bar `+ 添加资料` (`+ Add source`) uses solid `#1258DC` fill (`hover: #0F53C6`). Top-bar `导出报告` (`Export report`) renders as a `#FFFFFF` outlined secondary control (`border: #E8EAEE`), and all internal workbench tabs, toggles, induction buttons, and Sidekick controls use `#EAF2FE` / `#BFDBFE` / `#1258DC` tint or neutral outline.
- **Workbench `04 综合成果` (`04 Synthesis`):** ONLY top-bar `导出报告` (`Export report`) promotes to solid `#1258DC` fill; top-bar `+ 添加资料` (`+ Add source`) demotes to `#FFFFFF` outlined secondary, and Stage `04` internal toolbar contains ZERO duplicate `导出报告` button.
- **Active Dialogs (`AddSourceModal`, `PluginConnectModal`, `GoogleDriveModal`, `SidekickModelSetupCard`):** Primary submission/activation actions inside modals (`上传并提取`, `设为当前引擎` / `Set as active engine`, `保存并启用`, `保存到 Drive`) use solid `#1258DC` (`hover: #0F53C6`) paired with neutral cool-gray disabled states.

### Workbench Stage Specifics & Stage `02` Guardrails
- **Stage `01` (`SourcesStage` & `EvidenceLocker`):** Royal Cobalt tinted active tabs/filters (`#EAF2FE` / `#BFDBFE` / `#1258DC`); modality badges use human words (`文本` / `录音` / `图片` / `视频`, EN: `Text` / `Audio` / `Image` / `Video`) instead of `TEXT / AUDI / FIGR / VIDE`; PDF pages format cleanly (`第 2 页` / `p. 2`) instead of `P.02`.
- **Stage `02` (`OntologyStage`):**
  1. Relations with `0` extracted instances render muted with `disabled` / non-drillable state (`bg-[var(--disabled-bg)] text-[var(--disabled-ink)]`, `cursor-not-allowed`, `data-empty-relation="true"`).
  2. When all entities span `>= 2` sources, `仅跨篇` (`Cross-source only`) toggle disables cleanly with an inline clarifying hint (`所有实体均已跨篇` / `All entities span multiple sources`). In EN mode, `ontology-entity-search` stacks cleanly above `Cross-source only` so `"Filter entities…"` remains 100% legible at `1024px`.
  3. Breadcrumb right slot renders a direct `在知识图谱中查看 →` (`View in knowledge graph →`) exit button transitioning to Stage `03`.
- **Stage `03` (`GraphStudioStage`):** Toolbar metric uses natural language (`7 个实体 · 6 条关系` / `7 entities · 6 relations` instead of `7N · 6E`); scope switcher & `1-Hop` / `2-Hop` toggles use Royal Cobalt tint; SVG node badges use sans typography (`var(--font-sans, sans-serif)`). Keep zero graph approval/reject controls.
- **Stage `04` (`SynthesisReportWorkbench` & `AcademicContent`):** Version buttons, active outline item, blockquote left border (`#1258DC`), graph preview drawer chips, and empty-state generate button use Royal Cobalt tint; inline & footer excerpt chips display human labels (`摘录 01` / `Excerpt 01` with click-to-inspect source anchor preserved) and source counts display natural span (`3 篇` / `3 sources`, never `3p`). Sample `Case #04` `v1` synthesis title, subtitle, outline, and body prose localize cleanly into fluent English when switched to `EN`.

### Global Modals Hygiene (`PluginConnectModal`, `SidekickModelSetupCard`, `AddSourceModal`, `GoogleDriveModal`)
- `PluginConnectModal`: Overview and stage cards hide internal skill identifiers (`multimodal-slicer`, `ontology-architect`, `kg-extractor`, `epistemic-auditor`, `grounded-synthesizer`), `[SLC-*]`, and `127.0.0.1:8080`, replacing them with clear researcher stage capabilities. Active engine primary action uses `#1258DC` (`设为当前引擎` / `Set as active engine`).
- `SidekickModelSetupCard` (`#5` Zero-Regression): Retains 5 CLIs (`codex`, `agy`, `pi` → `本地部署` / `Local Deploy`, `claude`, `dsh`; strictly no `gemini`), `Local Deploy` Base URL input defaulting to `http://127.0.0.1:8000/v1`, optional empty API key probe, and `60s` timeout persistence while aligning radius (`8px`/`6px`), `#1258DC` save CTAs, zero `font-mono` chrome, and human-readable CLI/embedding/slot subtitles (hiding raw CLI binary paths, `deterministic-hash-768`, and snake_case slot IDs on overview badges/rows).

## 5. Layout Principles & Screen Specifications
- **ProjectHub Container:** `max-width: 1120px`, `margin: 0 auto`, `padding: 0 48px`, main stage vertical padding `72px` top / `64px` bottom, stack gap `32px`, card grid gap `24px`.
- **Screen 1 — `/welcome` (0-Project Welcome State):** Top bar omits search box; editorial header (`研究工作区` + 1 plain sentence); asymmetric 2-card split (`1.35fr 1fr`, `gap: 24px`, `height: 236px`) pairing Royal Cobalt creation card with floating white sample card (`示例项目` / `东巷夜间出行与照明审计` / `浏览示例 →`).
- **Screen 2 — `/projects` (Has-Projects Quick Navigation):** Top bar reveals `搜索项目...`; meta row includes segmented sort toggle (`最近更新` / `按名称`); clean 2-column grid (`height: 204px` cards) ending with single `#1258DC` `新建项目` card.
- **Viewport Integrity:** Zero horizontal overflow (`horizontalOverflowPx === 0`) across `390×844`, `768×844`, `1024×768`, `1360×848`, and `1440×900`; ProjectHub stacks below `820px`.

## 6. Human Editorial Copy & Verification Guardrails
- **Zero Code-Style UI Expressions:** Never display square brackets (`[FieldNotes]`, `[0 Projects]`, `(ALL)`), `[SLC-*]` raw tags, developer jargon (`JSON`, `PGlite`, `Local Blobs`, `Case #04` / `案例 #04`, `TEXT`/`AUDI`/`FIGR`/`VIDE`, `7N · 6E`, `P.02`, `3p`, `multimodal-slicer`), or `0 · 0 · 0` dumps on visible research surfaces (while keeping internal IDs, `CASE_04_PROJECT_ID`, and API persistence contracts 100% intact).
- **Unified Bilingual Copy Matrix (ZH / EN):**
  - **Sources & Excerpts:** `研究资料 / 资料 / 添加资料` (`Sources / source / Add source`), `研究摘录 / 条摘录 / 上传并提取` (`Excerpts / excerpts / Upload & extract`).
  - **Sample Project & Presets:** `东巷夜间出行与照明审计` + `示例项目` (`East Alley Nighttime Mobility & Lighting Audit` + `Sample project`), `示例资料` (`Sample sources`).
  - **Hub Headers & Counts:** `研究工作区` / `研究项目` (`Research Workspace` / `Projects`), `暂无项目` (`No projects yet`), `共 N 个项目` (`N Projects`), `N 份资料 · M 条摘录` (`N sources · M excerpts`), `暂无资料` (`No sources yet`), `12月11日更新` (`Updated Dec 11`).
  - **Stage Actions:** Stage `01–03` Primary `+ 添加资料` (`+ Add source`), Stage `04` Primary `导出报告` (`Export report`), Stage `02` Exit `在知识图谱中查看 →` (`View in knowledge graph →`).
- **Mandatory Delivery Gates:**
  1. `externalFontRequestCount === 0` (`dist/` contains zero `fonts.googleapis.com` / `fonts.gstatic.com` links).
  2. `purpleCount === 0` (OKLCH `270°–330°`, `C >= 0.015`).
  3. `backdropFilterCount === 0`, `horizontalOverflowPx === 0`, zero pill buttons (`rounded-full` excluded from controls/cards), zero `font-mono` UI chrome.
  4. Top-bar anchors align across `/welcome` ↔ `/projects` ↔ `01–04` (`Δ = 0px`) with always-visible `AI 设置` / `AI Settings`.
  5. Single solid `#1258DC` CTA invariant holds on every view.
