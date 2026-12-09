import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CASE_04_PROJECT_ID,
  ENTITY_COLOR_STYLES,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  STAGES,
  normalizeWorkspaceStage,
  resolveLegacySynthesisViewState,
  type DataSlice,
  type GeneratedArtifact,
  type ProjectSource,
} from '../../domain/data';
import {
  classifySliceForStage01,
  computeStage01CategoryCounts,
  filterStage01Slices,
  reconcileSlicesAfterLiveUpdate,
} from '../../domain/curationHelpers';
import {
  computeAntiOverlapLayout,
  getDefaultGraphScopeMode,
  selectGraphSubgraph,
} from '../../domain/graphLayout';
import {
  computeCrossSourceRankedEntities,
  filterGovernanceEntities,
  getTriplesForRelationType,
} from '../../domain/ontologyHelpers';
import {
  buildSectionRefinementPrompt,
  extractSliceCitationIds,
  getAvailableArtifactVersions,
  parseReportOutline,
} from '../../domain/reportHelpers';
import {
  createInitialStudioState,
  deriveKnowledgeGraph,
  type CanonicalGraphNode,
  type DerivedGraphEdge,
  type DerivedKnowledgeGraph,
} from '../../domain/workspace';
import { LocaleProvider } from '../../domain/i18n';
import {
  WORKBENCH_TOKENS,
  getAllDesignSystemHexTokens,
  hexToOklch,
  isForbiddenPurpleOklch,
  TASTE_SKILL_DEAL,
} from '../../lib/designTokens';
import {
  AcademicMarkdownTable,
  AcademicProse,
  FormulaBlock,
  parseMarkdownTable,
  renderLatexToHtml,
  splitMathSegments,
  type GraphRefLookupItem,
} from '../AcademicContent';
import {
  DEFAULT_LOCAL_DEPLOY_BASE_URL,
  DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
  SidekickModelSetupCard,
  formatLocalDeployTestDiagnostic,
} from '../SidekickModelSetupCard';
import {
  AgentRail,
  MATRIX_CALM_HEX,
  MATRIX_CREST_HEX,
  MATRIX_CUTOUT_HEX,
  computeMatrixWaveCell,
  lerpMatrixWaveHex,
} from '../AgentRail';
import { BreadcrumbDrillBar } from '../BreadcrumbDrillBar';
import { EvidenceLocker } from '../EvidenceLocker';
import { GraphStudioStage } from '../GraphStudioStage';
import { OntologyStage } from '../OntologyStage';
import { SourcesStage, shouldHideRedundantDetailRawQuote } from '../SourcesStage';
import { SynthesisReportWorkbench } from '../SynthesisReportWorkbench';
import { TopNav } from '../TopNav';

const noop = () => {};

function renderZh(el: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(LocaleProvider, { locale: 'zh', setLocale: noop }, el),
  );
}

function renderEn(el: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(LocaleProvider, { locale: 'en', setLocale: noop }, el),
  );
}

describe('Workbench Redesign — Zero-Purple Design System, Dock, Stage 01/02/03 & Report', () => {
  describe('Suite A — Zero-Purple OKLCH Redline & Anti-Slop CSS Tokens', () => {
    it('enforces zero OKLCH hue in [270°, 330°] across all UI & semantic tokens (including plum remap)', () => {
      assert.equal(TASTE_SKILL_DEAL.paletteId, 'linen-harbour');
      assert.equal(TASTE_SKILL_DEAL.typePairingId, 'host');

      const allTokens = getAllDesignSystemHexTokens();
      assert.ok(allTokens.length >= 30);

      const violations: string[] = [];
      for (const token of allTokens) {
        const oklch = hexToOklch(token.hex);
        if (isForbiddenPurpleOklch(token.hex)) {
          violations.push(`${token.name}=${token.hex} (H=${oklch.H}°, C=${oklch.C})`);
        }
      }
      assert.deepEqual(
        violations,
        [],
        `Forbidden purple/violet/lavender tokens detected: ${violations.join(', ')}`,
      );

      // Verify schema key 'plum' is preserved in ENTITY_COLOR_STYLES yet remapped outside 270..330°
      assert.ok(ENTITY_COLOR_STYLES.plum);
      assert.equal(isForbiddenPurpleOklch(ENTITY_COLOR_STYLES.plum.strokeHex), false);
      assert.equal(isForbiddenPurpleOklch(ENTITY_COLOR_STYLES.plum.fill), false);
      assert.equal(isForbiddenPurpleOklch(ENTITY_COLOR_STYLES.plum.text), false);

      // Sanity check that our detector catches actual violet/purple colors
      assert.equal(isForbiddenPurpleOklch('#7c3aed'), true);
      assert.equal(isForbiddenPurpleOklch('#af52de'), true);
      assert.equal(isForbiddenPurpleOklch('#5e5ce6'), true);
    });

    it('enforces zero backdrop-filter blur, zero colored gradients, zero purple hexes in src/index.css, and inline SVG favicon in index.html', () => {
      const cssPath = path.resolve(process.cwd(), 'src/index.css');
      const css = fs.readFileSync(cssPath, 'utf8');

      assert.equal(WORKBENCH_TOKENS.bg, '#F2F0EB');
      assert.equal(WORKBENCH_TOKENS.paper, '#FFFFFF');
      assert.equal(WORKBENCH_TOKENS.topNavBg, '#F8F7F4');
      assert.equal(WORKBENCH_TOKENS.matrixCalm, '#5282D1');
      assert.equal(WORKBENCH_TOKENS.matrixCrest, '#1871FF');
      assert.equal(WORKBENCH_TOKENS.matrixCutout, '#EEF7FF');
      assert.match(
        css,
        /\.fn-paper-card\s*\{[^}]*background-color:\s*#ffffff;[^}]*border-radius:\s*20px;[^}]*box-shadow:\s*none;/s,
      );

      assert.equal(/backdrop-filter\s*:/i.test(css), false, 'src/index.css must not use backdrop-filter');
      assert.equal(/linear-gradient\(/i.test(css), false, 'src/index.css must not use linear-gradient');

      const hexMatches = css.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
      assert.ok(hexMatches.length > 10);
      for (const hex of hexMatches) {
        assert.equal(
          isForbiddenPurpleOklch(hex),
          false,
          `Purple hex ${hex} found in src/index.css`,
        );
      }

      const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
      assert.match(indexHtml, /rel="icon"[\s\S]*data:image\/svg\+xml/);
      assert.match(indexHtml, /rel="shortcut icon"[\s\S]*data:image\/svg\+xml/);
      assert.match(indexHtml, /bg-\[#F2F0EB\]/);
    });
  });

  describe('Suite B — Solid TopNav & Collapsible Fixed Right Sidekick Dock', () => {
    it('renders solid TopNav with non-overlapping 1024px/1440px responsive constraints, exact 4 peer stage tabs, charcoal CTA & underline, Dock toggle, and zero settings gear clutter', () => {
      for (const render of [renderZh, renderEn]) {
        const html = render(
          React.createElement(TopNav, {
            stage: 'sources',
            onSelectStage: noop,
            onOpenAddSource: noop,
            onOpenPluginConnect: noop,
            onToggleSidekickDock: noop,
            sidekickDockOpen: true,
          }),
        );
        assert.match(html, /class="[^"]*lg-header bg-\[#F8F7F4\][^"]*"/);
        assert.match(html, /flex-nowrap items-center justify-between/);
        assert.match(html, /data-testid="project-switcher-trigger"/);
        assert.match(html, /flex-1 min-w-0 overflow-hidden/);
        assert.match(html, /max-w-\[116px\] lg:max-w-\[132px\] xl:max-w-\[220px\] min-w-0/);
        assert.match(html, /role="tablist"[^>]*class="[^"]*shrink-0[^"]*"/);
        assert.match(html, /px-2 lg:px-2\.5 xl:px-3\.5/);
        assert.match(html, /id="desktop-stage-sources"[^>]*border-\[#1D2530\] text-\[#1D2530\] font-semibold/);
        assert.match(html, /data-testid="topnav-add-source-btn"[^>]*bg-\[#1D2530\][^>]*text-\[#FFFFFF\]/);
        assert.equal(
          /data-testid="topnav-add-source-btn"[^>]*lg-btn-primary/.test(html),
          false,
          'Primary + Add Source CTA must use #1D2530 charcoal, never #2C5877',
        );
        assert.match(html, /max-w-\[96px\] xl:max-w-\[164px\]/);
        assert.match(html, /data-testid="sidekick-dock-toggle"/);
        assert.equal((html.match(/id="desktop-stage-/g) ?? []).length, 4);
        assert.match(html, /id="desktop-stage-sources"/);
        assert.match(html, /id="desktop-stage-ontology"/);
        assert.match(html, /id="desktop-stage-studio"/);
        assert.match(html, /id="desktop-stage-synthesis"/);
        assert.match(html, /grid-cols-4/);
        assert.equal(
          /settings|gear|lucide-settings|lucide-cog|lucide-sliders|设置齿轮|全局设置/i.test(
            html,
          ),
          false,
        );
      }
    });

    it('renders AgentRail as collapsible right Dock with wrapped quick actions & CLI hot-switcher (no overflow-x-auto clipping)', () => {
      const baseState = createInitialStudioState();
      const graph = deriveKnowledgeGraph(baseState, true);

      const expandedHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'studio',
          contextLabel: '知识图谱',
          messages: [
            ...baseState.agentMessages,
            {
              ...(baseState.agentMessages[0] ?? { timestamp: '09:00' }),
              id: 'usr-test-bubble',
              role: 'user' as const,
              text: '梳理核心证据关系',
              actions: undefined,
            },
          ],
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          modelStatus: {
            configured: true,
            allSlotsConfigured: true,
            activeCliHarnessId: 'codex',
            slots: {} as never,
            providers: [],
            codexCli: { installed: true, loggedIn: true, authMode: 'chatgpt', statusText: 'ok', eligibleSlots: ['fast_extract', 'deep_reasoning'], loginHint: '' },
            envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
            complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
          },
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
      );
      assert.match(expandedHtml, /data-testid="sidekick-right-dock"/);
      assert.match(expandedHtml, /data-testid="sidekick-quick-actions"[^>]*class="[^"]*flex-wrap[^"]*"/);
      assert.match(expandedHtml, /data-testid="sidekick-cli-harness-switcher"[^>]*class="[^"]*flex-wrap[^"]*"/);
      assert.equal(
        expandedHtml.includes('data-testid="sidekick-quick-actions" class="flex items-center gap-1.5 overflow-x-auto'),
        false,
      );
      assert.equal(/no-scrollbar">.*dock-cli-switch-/s.test(expandedHtml), false);
      // Strictly 5 CLI switcher items in exact order: Codex, Antigravity, 本地部署, Claude Code, DeepSeek Harness (ZERO gemini, ZERO bare `pi`)
      const switchIds = [...expandedHtml.matchAll(/data-testid="dock-cli-switch-([a-z]+)"/g)].map(
        (m) => m[1],
      );
      assert.deepEqual(switchIds, ['codex', 'agy', 'pi', 'claude', 'dsh']);
      assert.equal(expandedHtml.includes('dock-cli-switch-gemini'), false);
      assert.match(expandedHtml, /data-testid="dock-cli-switch-codex"[^>]*bg-\[#1D2530\]/);
      assert.match(expandedHtml, /rounded-\[13px_13px_4px_13px\][^"]*bg-\[#EFECE5\]/);
      assert.match(expandedHtml, />Codex<\/span>/);
      assert.match(expandedHtml, />Antigravity<\/span>/);
      assert.match(expandedHtml, />本地部署<\/span>/);
      assert.match(expandedHtml, />Claude Code<\/span>/);
      assert.match(expandedHtml, />DeepSeek Harness<\/span>/);
      assert.equal(/>pi<\/span>/i.test(expandedHtml), false, 'Must NEVER expose `pi` tech name in Sidekick UI');
      assert.match(expandedHtml, /id="sidekick-floating-input"/);
      assert.equal(/bottom-\[64px\]/.test(expandedHtml), false);

      // Local Deploy setup panel defaults: http://127.0.0.1:8000/v1, empty API Key, 60s timeout, Test Connection button
      const setupHtml = renderZh(
        React.createElement(SidekickModelSetupCard, {
          modelStatus: null,
        }),
      );
      assert.equal(DEFAULT_LOCAL_DEPLOY_BASE_URL, 'http://127.0.0.1:8000/v1');
      assert.equal(DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC, 60);
      assert.match(setupHtml, /data-testid="local-deploy-config-panel"/);
      assert.match(setupHtml, /data-testid="local-deploy-base-url-input"[^>]*value="http:\/\/127\.0\.0\.1:8000\/v1"/);
      assert.match(setupHtml, /data-testid="local-deploy-api-key-input"[^>]*value=""/);
      assert.match(setupHtml, /data-testid="local-deploy-timeout-input"[^>]*value="60"/);
      assert.match(setupHtml, /data-testid="local-deploy-test-btn"/);
      assert.match(setupHtml, /测试连接/);
      assert.doesNotMatch(setupHtml, /data-testid="cli-harness-row-gemini"/);
      assert.doesNotMatch(setupHtml, /Pi Coding CLI/);

      // Structured Test Connection diagnostic formatter distinguishes timeout vs network_unreachable vs auth_failed
      const timeoutDiag = formatLocalDeployTestDiagnostic(
        { ok: false, latencyMs: 60001, errorKind: 'timeout', timeoutSec: 60, message: 'Network timeout' },
        false,
        'Kapitsa',
      );
      assert.equal(timeoutDiag.errorKind, 'timeout');
      assert.match(timeoutDiag.title, /网络超时/);
      assert.equal(/鉴权失败/.test(timeoutDiag.title), false);

      const unreachableDiag = formatLocalDeployTestDiagnostic(
        { ok: false, latencyMs: 12, errorKind: 'network_unreachable', message: 'ECONNREFUSED' },
        false,
        'Kapitsa',
      );
      assert.equal(unreachableDiag.errorKind, 'network_unreachable');
      assert.match(unreachableDiag.title, /网络不通/);

      const authDiag = formatLocalDeployTestDiagnostic(
        { ok: false, latencyMs: 20, errorKind: 'auth_failed', httpStatus: 401, message: 'HTTP 401' },
        false,
        'Kapitsa',
      );
      assert.equal(authDiag.errorKind, 'auth_failed');
      assert.match(authDiag.title, /鉴权失败/);
      assert.match(authDiag.title, /401/);

      const okDiag = formatLocalDeployTestDiagnostic(
        { ok: true, latencyMs: 18, detectedModels: ['m1', 'm2'], message: 'Connected' },
        false,
        'Kapitsa',
      );
      assert.equal(okDiag.errorKind, 'ok');
      assert.match(okDiag.title, /Kapitsa · 已连通/);
      assert.match(okDiag.title, /2 个模型/);

      // App.tsx entry points (handleOpenModelSetup, wantsModelSetup, TopNav onOpenPluginConnect) MUST open SidekickModelSetupCard
      const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
      assert.match(
        appSource,
        /if\s*\(wantsModelSetup\)\s*\{[\s\S]*?setModelSetupOpen\(true\);[\s\S]*?agentDrawerOpen:\s*true/,
        'wantsModelSetup must open SidekickModelSetupCard and expand Sidekick Dock',
      );
      assert.match(
        appSource,
        /const\s+handleOpenModelSetup\s*=\s*\(\)\s*=>\s*\{[\s\S]*?setModelSetupOpen\(true\);[\s\S]*?agentDrawerOpen:\s*true/,
        'handleOpenModelSetup must open SidekickModelSetupCard and expand Sidekick Dock',
      );
      assert.match(
        appSource,
        /onOpenPluginConnect=\{handleOpenModelSetup\}/,
        'TopNav engine badge must open SidekickModelSetupCard via handleOpenModelSetup',
      );
      // Saving inside SidekickModelSetupCard must NOT auto-close the card so user can immediately click Test Connection
      const agentRailOnUpdateMatch = appSource.match(
        /<AgentRail[\s\S]*?onModelStatusUpdated=\{\(next\)\s*=>\s*\{([\s\S]*?)\}\}/,
      );
      assert.ok(agentRailOnUpdateMatch, 'AgentRail onModelStatusUpdated handler must exist');
      assert.equal(
        /setModelSetupOpen\(false\)/.test(agentRailOnUpdateMatch[1] ?? ''),
        false,
        'AgentRail onModelStatusUpdated must NOT auto-close SidekickModelSetupCard after save',
      );
      // Narrow Sidekick Dock layout (1024px) must not crush API Key + Timeout into sm:grid-cols-3
      assert.equal(
        setupHtml.includes('grid-cols-1 sm:grid-cols-3 gap-2'),
        false,
        'Local Deploy API Key + Timeout must use non-cramped stack/row layout for 1024px narrow dock',
      );
      const setupWithPluginLinkHtml = renderZh(
        React.createElement(SidekickModelSetupCard, {
          modelStatus: null,
          onOpenPluginConnect: noop,
        }),
      );
      assert.match(setupWithPluginLinkHtml, /data-testid="open-plugin-connect-link"/);

      const collapsedHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'sources',
          contextLabel: '线索整理',
          messages: baseState.agentMessages,
          graph,
          open: false,
          workingState: null,
          recentPageUpdate: null,
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
      );
      assert.match(collapsedHtml, /data-testid="sidekick-right-dock"/);
      assert.match(collapsedHtml, /展开 Sidekick 输入栏/);
    });
  });

  describe('Suite C — Stage 01 Five-Category Counts, P2-3 Filter Sync & KaTeX Rendering', () => {
    const sampleSources: ProjectSource[] = [
      {
        ...INITIAL_SOURCES[0]!,
        id: 'PAPER-1',
        title: 'Urban Morphology Paper A',
        modality: 'document',
      },
      {
        ...INITIAL_SOURCES[0]!,
        id: 'PAPER-2',
        title: 'Spatial Graph Paper B',
        modality: 'document',
      },
    ];

    const sampleSlices: DataSlice[] = [
      { ...INITIAL_SLICES[0]!, id: 'S-TXT', sourceId: 'PAPER-1', anchorKind: 'paragraph', focused: true },
      { ...INITIAL_SLICES[0]!, id: 'S-FN', sourceId: 'PAPER-1', anchorKind: 'footnote', focused: true },
      {
        ...INITIAL_SLICES[0]!,
        id: 'S-TAB',
        sourceId: 'PAPER-1',
        anchorKind: 'table',
        focused: true,
        structuredPayload: { markdownTable: '| Metric | Score |\n|---|---|\n| F1 | 0.91 |' },
      },
      {
        ...INITIAL_SLICES[0]!,
        id: 'S-EQ',
        sourceId: 'PAPER-1',
        anchorKind: 'formula',
        focused: true,
        structuredPayload: { latex: 'L = \\sum_{i=1}^n (y_i - \\hat{y}_i)^2' },
      },
      { ...INITIAL_SLICES[0]!, id: 'S-FIG', sourceId: 'PAPER-1', anchorKind: 'figure', focused: true },
    ];

    it('accurately maps anchorKind & structuredPayload into 5 explicit categories', () => {
      assert.equal(classifySliceForStage01(sampleSlices[0]!, sampleSources[0]), 'text');
      assert.equal(classifySliceForStage01(sampleSlices[1]!, sampleSources[0]), 'text');
      assert.equal(classifySliceForStage01(sampleSlices[2]!, sampleSources[0]), 'table');
      assert.equal(classifySliceForStage01(sampleSlices[3]!, sampleSources[0]), 'formula');
      assert.equal(classifySliceForStage01(sampleSlices[4]!, sampleSources[0]), 'image');

      // Fallback via structuredPayload when anchorKind is absent
      const fallbackFormula: DataSlice = {
        ...INITIAL_SLICES[0]!,
        id: 'S-FALLBACK-EQ',
        sourceId: 'PAPER-1',
        anchorKind: undefined,
        structuredPayload: { latex: 'E = mc^2' },
      };
      assert.equal(classifySliceForStage01(fallbackFormula, sampleSources[0]), 'formula');

      const counts = computeStage01CategoryCounts(sampleSlices, sampleSources);
      assert.deepEqual(
        {
          all: counts.all,
          text: counts.text,
          table: counts.table,
          formula: counts.formula,
          image: counts.image,
        },
        { all: 5, text: 2, table: 1, formula: 1, image: 1 },
      );
    });

    it('fixes P2-3: reconciles counts & filtered list immediately when new slices arrive under active filters', () => {
      const newlyUploadedSlice: DataSlice = {
        ...INITIAL_SLICES[0]!,
        id: 'S-NEW-EQ',
        sourceId: 'PAPER-2',
        anchorKind: 'formula',
        headline: 'New uploaded attention equation',
        focused: false, // simulate stale focused flag from backend hydration
        structuredPayload: { latex: '\\alpha_{ij} = \\text{softmax}(e_{ij})' },
      };
      const mergedSlices = [...sampleSlices, newlyUploadedSlice];

      // Active filter = formula -> newly added formula slice must appear immediately
      const resFormula = reconcileSlicesAfterLiveUpdate(mergedSlices, sampleSources, {
        sourceFilterId: null,
        modalityFilter: null,
        contentCategoryFilter: 'formula',
        signalFilterId: null,
        activeThemeSlug: 'all',
      });
      assert.equal(resFormula.counts.all, 6);
      assert.equal(resFormula.counts.formula, 2);
      assert.deepEqual(
        resFormula.visibleSlices.map((s) => s.id),
        ['S-EQ', 'S-NEW-EQ'],
      );
      assert.equal(resFormula.filteredEmptyWithData, false);

      // Active filter = PAPER-2 + table -> 0 matches while data exists -> signals filteredEmptyWithData
      const resEmpty = reconcileSlicesAfterLiveUpdate(mergedSlices, sampleSources, {
        sourceFilterId: 'PAPER-2',
        modalityFilter: null,
        contentCategoryFilter: 'table',
        signalFilterId: null,
        activeThemeSlug: 'all',
      });
      assert.equal(resEmpty.visibleSlices.length, 0);
      assert.equal(resEmpty.filteredEmptyWithData, true);

      // Keyword search matches LaTeX payload
      const searchRes = filterStage01Slices(mergedSlices, sampleSources, {
        sourceFilterId: null,
        modalityFilter: null,
        contentCategoryFilter: null,
        signalFilterId: null,
        activeThemeSlug: 'all',
        searchQuery: 'softmax',
      });
      assert.deepEqual(searchRes.map((s) => s.id), ['S-NEW-EQ']);
    });

    it('renders KaTeX formulas with LaTeX toggle and academic three-line Markdown tables', () => {
      const htmlMath = renderLatexToHtml('\\frac{a}{b} + \\sqrt{x}', true);
      assert.match(htmlMath, /class="katex/);

      const segments = splitMathSegments('Cost is \\$50 and energy is $E=mc^2$ plus $$\\sum_{i} x_i$$.');
      assert.equal(segments.some((s) => s.type === 'inline_math' && s.value === 'E=mc^2'), true);
      assert.equal(segments.some((s) => s.type === 'display_math' && s.value === '\\sum_{i} x_i'), true);

      const parsedTable = parseMarkdownTable('| Model | AUC |\n| --- | --- |\n| GNN | 0.94 |');
      assert.deepEqual(parsedTable, { headers: ['Model', 'AUC'], rows: [['GNN', '0.94']] });

      const formulaHtml = renderZh(
        React.createElement(FormulaBlock, { id: 'eq1', latex: 'x^2 + y^2 = r^2' }),
      );
      assert.match(formulaHtml, /katex/);
      assert.match(formulaHtml, /data-testid="toggle-latex-source-eq1"/);

      const tableHtml = renderZh(
        React.createElement(AcademicMarkdownTable, {
          markdown: '| Model | AUC |\n| --- | --- |\n| GNN | 0.94 |',
          testId: 'tbl-1',
        }),
      );
      assert.match(tableHtml, /fn-academic-table/);
      assert.match(tableHtml, /0\.94/);

      // SourcesStage renders explicit 5-category count tabs & search box
      const stageHtml = renderZh(
        React.createElement(SourcesStage, {
          projectId: 'p1',
          sources: sampleSources,
          slices: sampleSlices,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          contentCategoryFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      assert.match(stageHtml, /data-testid="slice-category-tab-all"/);
      assert.match(stageHtml, /data-testid="slice-category-tab-text"/);
      assert.match(stageHtml, /data-testid="slice-category-tab-table"/);
      assert.match(stageHtml, /data-testid="slice-category-tab-formula"/);
      assert.match(stageHtml, /data-testid="slice-category-tab-image"/);
      assert.match(stageHtml, /data-testid="slice-keyword-search"/);
    });
  });

  describe('Suite D — Stage 02 Cross-Literature Coverage Ranking & Relation-Type Linkage', () => {
    const mkNode = (id: string, name: string, typeId: string, sourceIds: string[]): CanonicalGraphNode => ({
      id,
      name,
      entityTypeId: typeId,
      entityTypeName: typeId,
      color: 'teal',
      modalities: ['document'],
      sourceIds,
      sliceIds: ['SLC-01'],
      verifiedCount: 1,
      suggestedCount: 0,
      mentions: [],
    });

    it('ranks entities descending by cross-literature coverage across mentions and relations, supports peripheral hide & relation triple linkage', () => {
      const nodes: CanonicalGraphNode[] = [
        mkNode('N1', 'SinglePaperMeta', 'ET-1', ['P1']),
        mkNode('N2', 'TwoPaperConcept', 'ET-1', ['P1', 'P2']),
        mkNode('N3', 'FourPaperHub', 'ET-2', ['P1', 'P2']),
      ];
      const relations: DerivedGraphEdge[] = [
        {
          id: 'E1',
          relationTypeId: 'RT-CAUSES',
          relationName: 'CAUSES',
          relationLabel: '导致',
          fromNodeId: 'N3',
          toNodeId: 'N2',
          fromName: 'FourPaperHub',
          toName: 'TwoPaperConcept',
          sourceIds: ['P3', 'P4'], // expands N3 to 4 unique papers (P1,P2,P3,P4) & N2 to 4? Let's keep N2 only P1,P2!
          sliceIds: [INITIAL_SLICES[0]!.id],
          evidenceNote: 'Cross-paper causal link',
          confidence: 0.92,
          status: 'verified',
          trustTier: 'routine',
        },
      ];
      // Make E1 link N3 -> N1 only on P1, and add N3 mention in P3 & P4 so N3=4 papers, N2=2 papers, N1=1 paper
      relations[0]!.toNodeId = 'N1';
      relations[0]!.toName = 'SinglePaperMeta';
      relations[0]!.sourceIds = ['P1'];

      const mentions = [
        {
          id: 'M1',
          canonicalNodeId: 'N3',
          canonicalName: 'FourPaperHub',
          entityTypeId: 'ET-2',
          sourceId: 'P3',
          locator: 'p.3',
          excerpt: 'hub in P3',
          confidence: 0.9,
          rationale: '',
          status: 'verified' as const,
        },
        {
          id: 'M2',
          canonicalNodeId: 'N3',
          canonicalName: 'FourPaperHub',
          entityTypeId: 'ET-2',
          sourceId: 'P4',
          locator: 'p.4',
          excerpt: 'hub in P4',
          confidence: 0.9,
          rationale: '',
          status: 'verified' as const,
        },
      ];

      const ranked = computeCrossSourceRankedEntities(nodes, mentions, relations);
      assert.deepEqual(
        ranked.map((r) => [r.node.id, r.crossSourceCount]),
        [
          ['N3', 4],
          ['N2', 2],
          ['N1', 1],
        ],
      );

      // Hide single-paper peripheral entities
      const hubsOnly = filterGovernanceEntities(ranked, {
        hideSingleSourceEdge: true,
      });
      assert.deepEqual(
        hubsOnly.visible.map((r) => r.node.id),
        ['N3', 'N2'],
      );
      assert.equal(hubsOnly.hiddenSingleSourceCount, 1);

      // Relation-type click linkage returns matching triples + supporting slices
      const triples = getTriplesForRelationType(
        'RT-CAUSES',
        relations,
        INITIAL_SLICES,
        INITIAL_SOURCES,
      );
      assert.equal(triples.length, 1);
      assert.equal(triples[0]!.edge.id, 'E1');
      assert.equal(triples[0]!.supportingSlices.length, 1);

      // Verify OntologyStage SSR shows hub coverage badge and search/toggle controls
      const baseState = createInitialStudioState();
      const stageHtml = renderZh(
        React.createElement(OntologyStage, {
          coldStart: false,
          activeLens: 'balanced',
          activeSliceTheme: 'all',
          focusedSliceCount: 11,
          totalSliceCount: 11,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          entityTypes: baseState.entityTypes,
          relationTypes: baseState.relationTypes,
          previewGraph: deriveKnowledgeGraph(baseState, true),
          mentions: baseState.mentions,
          relations: baseState.relations,
          onApplyLens: noop,
        }),
      );
      assert.match(stageHtml, /data-testid="ontology-entity-search"/);
      assert.match(stageHtml, /data-testid="ontology-hide-single-source-toggle"/);
    });
  });

  describe('Suite E — Stage 03 Large-Scale Graph (276 Nodes), Subgraphs, 1–2 Hop Focus & Report Workbench', () => {
    function buildLargeSyntheticGraph(nodeCount: number): DerivedKnowledgeGraph {
      const nodes: CanonicalGraphNode[] = [];
      const edges: DerivedGraphEdge[] = [];
      for (let i = 0; i < nodeCount; i += 1) {
        const isHub = i < 18;
        nodes.push({
          id: `NODE-${i}`,
          name: isHub ? `HubConcept-${i}` : `LeafConcept-${i}`,
          entityTypeId: i % 2 === 0 ? 'ET-A' : 'ET-B',
          entityTypeName: i % 2 === 0 ? 'Concept' : 'Method',
          color: i % 3 === 0 ? 'plum' : i % 3 === 1 ? 'teal' : 'lapis',
          modalities: ['document'],
          sourceIds: isHub ? ['P1', 'P2', 'P3'] : [`P${(i % 4) + 1}`],
          sliceIds: ['SLC-01'],
          verifiedCount: 1,
          suggestedCount: 0,
          mentions: [],
        });
      }
      for (let i = 0; i < 312; i += 1) {
        const fromIdx = i % nodeCount;
        const toIdx = i < 6 ? (i + 1) % 18 : Math.min(nodeCount - 1, fromIdx + 4);
        if (fromIdx === toIdx) continue;
        const isTension = i < 6;
        const sharedPaper = nodes[fromIdx]!.sourceIds[0]!;
        edges.push({
          id: `EDGE-${i}`,
          relationTypeId: isTension ? 'RT-CONFLICT' : 'RT-LINKS',
          relationName: isTension ? 'CONTRADICTS' : 'LINKS_TO',
          relationLabel: isTension ? '存在张力' : '关联',
          fromNodeId: `NODE-${fromIdx}`,
          toNodeId: `NODE-${toIdx}`,
          fromName: nodes[fromIdx]!.name,
          toName: nodes[toIdx]!.name,
          sourceIds: [sharedPaper],
          sliceIds: ['SLC-01'],
          evidenceNote: 'Evidence note',
          confidence: 0.85,
          status: isTension ? 'suggested' : 'verified',
          trustTier: isTension ? 'high_stakes' : 'routine',
          edgeNature: isTension ? 'tension' : 'observed',
        });
      }
      return { nodes, edges };
    }

    it('defaults large 276-node graphs to core skeleton + tensions, supports 1-2 hop focus, and computes collision-free coordinates', () => {
      assert.equal(getDefaultGraphScopeMode(276), 'core');
      assert.equal(getDefaultGraphScopeMode(7), 'full');

      const largeGraph = buildLargeSyntheticGraph(276);
      const coreSub = selectGraphSubgraph(largeGraph, { scopeMode: 'core' });
      // Must include all 18 multi-paper hubs + all tension edge endpoints, far smaller than 276
      assert.ok(coreSub.nodes.length >= 18 && coreSub.nodes.length < 60);
      assert.equal(coreSub.tensionEdgeCount, 6);
      assert.equal(
        coreSub.edges.filter((e) => e.edgeNature === 'tension').length,
        6,
      );

      const fullSub = selectGraphSubgraph(largeGraph, { scopeMode: 'full' });
      assert.equal(fullSub.nodes.length, 276);

      // 1-hop vs 2-hop focus around NODE-0
      const hop1 = selectGraphSubgraph(largeGraph, {
        scopeMode: 'full',
        focusNodeId: 'NODE-0',
        focusHops: 1,
      });
      const hop2 = selectGraphSubgraph(largeGraph, {
        scopeMode: 'full',
        focusNodeId: 'NODE-0',
        focusHops: 2,
      });
      assert.ok(hop1.nodes.some((n) => n.id === 'NODE-0'));
      assert.ok(hop2.nodes.length >= hop1.nodes.length);

      // Anti-overlap layout across all 276 nodes produces finite, well-separated coordinates
      const coords = computeAntiOverlapLayout(largeGraph.nodes, largeGraph.edges);
      assert.equal(coords.size, 276);
      const pts = Array.from(coords.values());
      for (const pt of pts) {
        assert.equal(Number.isFinite(pt.x), true);
        assert.equal(Number.isFinite(pt.y), true);
      }
      let overlappingPairs = 0;
      for (let i = 0; i < pts.length; i += 1) {
        for (let j = i + 1; j < pts.length; j += 1) {
          if (Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.y - pts[j]!.y) < 36) {
            overlappingPairs += 1;
          }
        }
      }
      assert.equal(
        overlappingPairs,
        0,
        `Expected 0 tightly stacked node pairs across 276 nodes, found ${overlappingPairs}`,
      );
    });

    it('parses report outline, deduplicates [v1][v2] versions, renders inline node/rel chips + LaTeX, collapses >5 aliases, and shows full non-preset paper titles', () => {
      const baseState = createInitialStudioState();
      const graph = deriveKnowledgeGraph(baseState, true);
      const uuidNodeId = 'node-faeeb9-01a2-4b3c-8d9e-001122334455';
      const uuidEdgeId = 'rel-faeeb9-9988-4777-a666-554433221100';
      const richGraph: DerivedKnowledgeGraph = {
        nodes: [
          ...graph.nodes.map((n) =>
            n.id === 'node-lamp-07'
              ? {
                  ...n,
                  aliases: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'],
                }
              : n,
          ),
          {
            ...graph.nodes[0]!,
            id: uuidNodeId,
            name: 'Attention Bottleneck',
            entityTypeName: 'Mechanism',
          },
        ],
        edges: [
          ...graph.edges,
          {
            ...graph.edges[0]!,
            id: uuidEdgeId,
            fromNodeId: uuidNodeId,
            toNodeId: 'node-lamp-07',
            fromName: 'Attention Bottleneck',
            toName: '7号路灯',
            relationLabel: 'constrains',
            edgeNature: 'tension',
            trustTier: 'high_stakes',
            status: 'suggested',
          },
        ],
      };

      const v1: GeneratedArtifact = {
        id: 'art-1',
        versionNo: 1,
        kind: 'framework',
        title: 'Cross-Paper Urban Synthesis',
        subtitle: 'Grounded synthesis',
        generatedAtVersion: 1,
        groundedNodeCount: 7,
        groundedEdgeCount: 6,
        sections: [
          {
            heading: `Core Mechanism (${uuidNodeId})`,
            takeaway: 'Key finding with \\(E=mc^2\\), [SLC-01], and **node-faeeb9-01a2-4b3c-8d9e-001122334455**.',
            body:
              `Detailed evidence linking ${uuidNodeId} and \`${uuidEdgeId}\` plus unresolved node-unknown-999 and [SLC-02].\n` +
              `\\[\nL = \\sum_{i=1}^n x_i\n\\]\n\n| Metric | Value |\n| --- | --- |\n| Precision | 0.92 |`,
            citedNodeIds: ['node-lamp-07'],
            citedEdgeIds: ['REL-05'],
          },
        ],
        evidenceGaps: [],
      };
      const v2: GeneratedArtifact = {
        ...v1,
        id: 'art-2',
        versionNo: 2,
        title: 'Cross-Paper Urban Synthesis (v2)',
      };
      // Simulate synthetic fallback stub lacking id alongside real persisted v1 & v2
      const syntheticV1Stub: GeneratedArtifact = {
        ...v1,
        id: undefined,
        versionNo: 1,
        title: 'Synthetic Local Framework (should be deduplicated)',
      };

      const outline = parseReportOutline(v2);
      assert.equal(outline.length, 1);

      const versions = getAvailableArtifactVersions(syntheticV1Stub, [v1, v2]);
      assert.deepEqual(
        versions.map((v) => ({ id: v.id, versionNo: v.versionNo })),
        [
          { id: 'art-1', versionNo: 1 },
          { id: 'art-2', versionNo: 2 },
        ],
      );

      assert.deepEqual(extractSliceCitationIds(v1.sections[0]!.body), ['SLC-02']);
      assert.match(buildSectionRefinementPrompt(v2.title, 0, 'Core Mechanism', 'zh'), /定向精修/);

      // Direct AcademicProse verification: node-*/rel-* chips display human names & hide raw UUIDs while leaving unrecognized tokens untouched
      const refsMap = new Map<string, GraphRefLookupItem>([
        [
          uuidNodeId,
          {
            id: uuidNodeId,
            kind: 'node',
            label: 'Attention Bottleneck',
            tooltip: `Attention Bottleneck (Mechanism · ${uuidNodeId})`,
          },
        ],
        [
          uuidEdgeId,
          {
            id: uuidEdgeId,
            kind: 'edge',
            label: 'Attention Bottleneck → constrains → 7号路灯',
            isTension: true,
            tooltip: `Attention Bottleneck → constrains → 7号路灯 (${uuidEdgeId})`,
          },
        ],
      ]);
      const proseHtml = renderZh(
        React.createElement(AcademicProse, {
          content: v1.sections[0]!.body,
          graphRefs: refsMap,
          onClickGraphRef: noop,
          onClickSliceCitation: noop,
        }),
      );
      assert.match(proseHtml, new RegExp(`data-testid="report-node-citation-${uuidNodeId}"`));
      assert.match(proseHtml, new RegExp(`data-testid="report-edge-citation-${uuidEdgeId}"`));
      assert.match(proseHtml, />Attention Bottleneck</);
      assert.match(proseHtml, />Attention Bottleneck → constrains → 7号路灯</);
      assert.match(proseHtml, /node-unknown-999/);
      assert.equal(proseHtml.includes('data-testid="report-node-citation-node-unknown-999"'), false);

      // EvidenceLocker renders full multi-line wrapping paper title without line-clamp or repeated parser badges
      const longTitle =
        'Scaling Laws for Autoregressive Long-Context Multimodal Reasoning Across Heterogeneous Scientific Corpora';
      const lockerHtml = renderZh(
        React.createElement(EvidenceLocker, {
          sources: [
            {
              ...INITIAL_SOURCES[0]!,
              id: 'SRC-LONG-ARXIV-01',
              title: longTitle,
            },
          ],
          slices: [
            {
              ...INITIAL_SLICES[0]!,
              sourceId: 'SRC-LONG-ARXIV-01',
              structuredPayload: { parserMode: 'pp_structure_v3_docker' },
            },
          ],
          sourceFilterId: null,
          collapsed: false,
          onSelectSourceFilter: noop,
          onToggleCollapsed: noop,
        }),
      );
      assert.match(lockerHtml, /whitespace-normal/);
      assert.equal(/line-clamp/.test(lockerHtml), false, 'EvidenceLocker must NEVER line-clamp source titles');
      assert.equal(/source-parser-status-/.test(lockerHtml), false, 'EvidenceLocker must NOT show repeated parser badges');
      assert.equal(/PP-Structure/.test(lockerHtml), false);
      assert.match(lockerHtml, />1 篇</);
      assert.ok(lockerHtml.includes(longTitle), 'Non-preset long title must render in full');

      // Stage 03 Knowledge Graph: pure graph exploration (NO stage03-mode-{graph,report,split} switcher),
      // Frameless Floating Rolodex Stack in exact order ['aliases', 'overview', 'relations', 'evidence'],
      // 2x2 metrics grid + #F6F5F1 neighborhood focus controls, and >5 aliases collapse.
      const stage03Html = renderZh(
        React.createElement(GraphStudioStage, {
          projectId: CASE_04_PROJECT_ID,
          artifact: syntheticV1Stub,
          artifactHistory: [v1, v2],
          graph: richGraph,
          sources: baseState.sources,
          slices: baseState.slices,
          selectedItemId: 'node-lamp-07',
          canvasFilter: null,
          exportTitle: v2.title,
          exportMarkdown: '# Report',
          focusRequest: { seq: 1, nodeId: 'node-lamp-07', hops: 1 },
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
          onInspectSlice: noop,
        }),
      );
      assert.equal(stage03Html.includes('stage03-mode-graph'), false);
      assert.equal(stage03Html.includes('stage03-mode-report'), false);
      assert.equal(stage03Html.includes('stage03-mode-split'), false);
      assert.match(stage03Html, /data-testid="graph-hop-focus-banner"/);
      assert.match(
        stage03Html,
        /data-testid="graph-right-inspector"[^>]*bg-transparent border-0 shadow-none[^"]*overflow-y-auto fn-scroll/,
      );
      assert.equal(
        /data-testid="graph-right-inspector"[^>]*justify-center/.test(stage03Html),
        false,
        'graph-right-inspector must use overflow-y-auto + my-auto instead of justify-center so tall stacks cannot clip offscreen',
      );
      assert.match(
        stage03Html,
        /data-testid="focused-facet-stack"[^>]*class="my-auto flex flex-col gap-2\.5 xl:gap-3 w-full py-0\.5"/,
      );
      assert.equal((stage03Html.match(/data-focused="true"/g) ?? []).length, 1);
      assert.equal((stage03Html.match(/data-focused="false"/g) ?? []).length, 3);
      const facetOrder = [...stage03Html.matchAll(/data-testid="facet-card-([a-z]+)"/g)].map(
        (m) => m[1],
      );
      assert.deepEqual(facetOrder, ['aliases', 'overview', 'relations', 'evidence']);
      assert.match(
        stage03Html,
        /data-testid="facet-card-overview"[^>]*data-focused="true"[^>]*class="[^"]*px-\[18px\] py-\[16px\] xl:px-\[24px\] xl:py-\[22px\]/,
      );
      assert.match(
        stage03Html,
        /max-h-\[290px\] xl:max-h-\[460px\] overflow-y-auto fn-scroll pr-0\.5/,
      );
      assert.match(stage03Html, /data-testid="facet-card-aliases"[^>]*data-focused="false"/);
      assert.match(stage03Html, /data-testid="facet-card-relations"[^>]*data-focused="false"/);
      assert.match(stage03Html, /data-testid="facet-card-evidence"[^>]*data-focused="false"/);
      // Distance >= 2 (evidence when overview is focused) receives Rolodex recession (50px / 0.84 / scale(0.965))
      assert.match(
        stage03Html,
        /data-testid="facet-card-evidence"[^>]*style="height:50px;opacity:0\.84;transform:scale\(0\.965\)"/,
      );
      assert.match(stage03Html, /跨篇提及/);
      assert.match(stage03Html, /图谱关系/);
      assert.match(stage03Html, /主导透镜/);
      assert.match(stage03Html, /证据模态/);
      assert.match(stage03Html, /data-testid="inspector-focus-1hop"/);
      assert.match(stage03Html, /data-testid="inspector-focus-2hop"/);
      // Alias facet shows first 5 aliases + "+2 更多别名" toggle
      assert.match(stage03Html, /A1、A2、A3、A4、A5/);
      assert.equal(stage03Html.includes('A5、A6'), false);
      assert.match(stage03Html, /data-testid="inspector-aliases-toggle"[^>]*>\+2 更多别名</);

      const graphBtnTexts = Array.from(stage03Html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)).map(
        (m) => m[1]!.replace(/<[^>]+>/g, ' ').trim(),
      );
      for (const text of graphBtnTexts) {
        assert.equal(
          /\b(approve|accept|reject|verify|dismiss|promote)\b|审批|批准|驳回|拒绝|采信/i.test(text),
          false,
          `Forbidden approval button label "${text}" found in Stage 03`,
        );
      }

      // Stage 04 SynthesisReportWorkbench: deduplicated [v1][v2], fixed header left outline, 16px AcademicProse,
      // inline node-*/rel-*/[SLC-*] provenance chips, optional sidebar graph preview, and Export Report CTA.
      for (const graphPreviewOpen of [false, true]) {
        const html = renderZh(
          React.createElement(SynthesisReportWorkbench, {
            projectId: CASE_04_PROJECT_ID,
            artifact: syntheticV1Stub,
            artifactHistory: [v1, v2],
            graph: richGraph,
            sources: baseState.sources,
            slices: baseState.slices,
            exportTitle: v2.title,
            exportMarkdown: '# Report',
            defaultGraphPreviewOpen: graphPreviewOpen,
            onTraceGraphItem: noop,
            onInspectSlice: noop,
            onRequestSectionRefinement: noop,
          }),
        );
        assert.match(html, /data-testid="synthesis-report-workbench"/);
        assert.match(html, /data-testid="synthesis-left-rail"/);
        assert.match(html, /data-testid="synthesis-left-rail-header"/);
        assert.match(html, /data-testid="synthesis-breadcrumb-bar"/);
        assert.match(html, /data-testid="synthesis-graph-preview-toggle"/);
        assert.match(html, /data-testid="synthesis-export-report-btn"/);
        assert.equal((html.match(/data-testid="report-version-v1"/g) ?? []).length, 1);
        assert.equal((html.match(/data-testid="report-version-v2"/g) ?? []).length, 1);
        assert.match(html, /data-testid="report-refine-section-0"/);
        assert.match(html, /data-testid="report-slice-citation-SLC-01"/);
        assert.match(html, new RegExp(`data-testid="report-node-citation-${uuidNodeId}"`));
        assert.match(html, new RegExp(`data-testid="report-edge-citation-${uuidEdgeId}"`));
        assert.match(html, /text-\[16px\]/);
        assert.match(html, /fn-academic-table/);
        assert.match(html, /katex/);
        assert.equal(
          html.includes('data-testid="synthesis-graph-preview-panel"'),
          graphPreviewOpen,
        );
      }
    });
  });

  describe('Suite F — R2 v7 2-Layer Cards, Rolodex, Slender 242x46 Wave Bar & Full-Height Rails', () => {
    it('supports 4 primary stages in STAGES and 100% backward-compatible legacy activeStage normalization + Case #04 counts', () => {
      assert.deepEqual(
        STAGES.map((s) => s.id),
        ['sources', 'ontology', 'studio', 'synthesis'],
      );
      assert.deepEqual(resolveLegacySynthesisViewState('sources'), {
        stage: 'sources',
        graphPreviewOpen: false,
      });
      assert.deepEqual(resolveLegacySynthesisViewState('ontology'), {
        stage: 'ontology',
        graphPreviewOpen: false,
      });
      assert.deepEqual(resolveLegacySynthesisViewState('studio'), {
        stage: 'studio',
        graphPreviewOpen: false,
      });
      assert.deepEqual(resolveLegacySynthesisViewState('synthesis'), {
        stage: 'synthesis',
        graphPreviewOpen: false,
      });
      assert.deepEqual(resolveLegacySynthesisViewState('report'), {
        stage: 'synthesis',
        graphPreviewOpen: false,
      });
      assert.deepEqual(resolveLegacySynthesisViewState('studio:split'), {
        stage: 'synthesis',
        graphPreviewOpen: true,
      });
      assert.deepEqual(
        resolveLegacySynthesisViewState('studio', { stage03ViewMode: 'report' }),
        { stage: 'synthesis', graphPreviewOpen: false },
      );
      assert.deepEqual(
        resolveLegacySynthesisViewState('studio', { stage03ViewMode: 'split' }),
        { stage: 'synthesis', graphPreviewOpen: true },
      );
      assert.equal(normalizeWorkspaceStage('unknown_legacy_stage'), 'sources');

      // Case #04 Baseline Integrity: 5 sources / 11 slices / 7 nodes / 6 edges
      const base = createInitialStudioState();
      const graph = deriveKnowledgeGraph(base, true);
      assert.equal(base.sources.length, 5);
      assert.equal(base.slices.length, 11);
      assert.equal(graph.nodes.length, 7);
      assert.equal(graph.edges.length, 6);
    });

    it('renders BreadcrumbDrillBar strictly 2 levels with #1D2530 stage badge and ZERO ··· ellipsis popover', () => {
      const shallowHtml = renderZh(
        React.createElement(BreadcrumbDrillBar, {
          stageStep: '01',
          items: [
            { id: 'root', label: '线索整理', onSelect: noop },
            { id: 'src-01', label: '市政报修台账' },
          ],
        }),
      );
      assert.match(shallowHtml, /w-\[28px\] h-\[28px\] rounded-\[8px\] bg-\[#1D2530\] text-\[#FFFFFF\][^>]*>01</);
      assert.equal(shallowHtml.includes('data-testid="breadcrumb-ellipsis-trigger"'), false);
      assert.equal(shallowHtml.includes('data-testid="breadcrumb-tree-popover"'), false);
      assert.match(shallowHtml, /fn-breadcrumb-leaf/);
      assert.match(shallowHtml, /市政报修台账/);

      // Even if a caller passes >=4 items, BreadcrumbDrillBar caps strictly to 2 levels with ZERO ··· trigger
      const cappedHtml = renderZh(
        React.createElement(BreadcrumbDrillBar, {
          stageStep: '01',
          items: [
            { id: 'root', label: '线索整理', onSelect: noop },
            { id: 'src-01', label: '市政报修台账', onSelect: noop },
            { id: 'cat-table', label: '表格', onSelect: noop },
            { id: 'slc-01', label: '#WO-612 结单记录' },
          ],
        }),
      );
      assert.equal(cappedHtml.includes('data-testid="breadcrumb-ellipsis-trigger"'), false);
      assert.equal(cappedHtml.includes('data-testid="breadcrumb-tree-popover"'), false);
      assert.equal(cappedHtml.includes('···'), false);
      assert.match(cappedHtml, /线索整理/);
      assert.match(cappedHtml, /#WO-612 结单记录/);
    });

    it('renders v7 pure-white 20px shadow-none 2-layer direct cards in Stage 01 & Stage 02 with full-height rails and blob-only PDF preview', () => {
      const base = createInitialStudioState();
      const graph = deriveKnowledgeGraph(base, true);

      // Stage 01 Left Rail (lg:h-full, fixed shrink-0 header, scrollable flex-1 list)
      const lockerHtml = renderZh(
        React.createElement(EvidenceLocker, {
          sources: base.sources,
          slices: base.slices,
          sourceFilterId: null,
          collapsed: false,
          onSelectSourceFilter: noop,
          onToggleCollapsed: noop,
        }),
      );
      assert.match(lockerHtml, /data-testid="sources-left-rail"[^>]*lg:h-full/);
      assert.match(lockerHtml, /rounded-\[20px\][^"]*bg-\[#FFFFFF\][^"]*shadow-none/);
      assert.match(lockerHtml, /data-testid="sources-left-rail-header"[^>]*shrink-0/);
      assert.match(lockerHtml, /data-testid="sources-left-rail-list"[^>]*flex-1 min-h-0 overflow-y-auto fn-scroll/);
      assert.equal(lockerHtml.includes('self-start'), false);

      // Stage 01 Right 2-Layer Card (Layer 1 list mode & Layer 2 slice detail mode)
      const listHtml = renderZh(
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: base.sources,
          slices: base.slices,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          contentCategoryFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      assert.match(listHtml, /fn-paper-card rounded-\[20px\][^"]*bg-\[#FFFFFF\][^"]*shadow-none/);
      assert.match(listHtml, /data-testid="sources-breadcrumb-bar"/);
      assert.match(listHtml, /data-testid="slice-category-tab-all"[^>]*bg-\[#1D2530\]/);
      assert.match(listHtml, /data-testid="slice-drill-row-SLC-01"[^>]*fn-drill-row/);
      assert.match(listHtml, /data-testid="sources-card-footer"/);
      assert.equal(listHtml.includes('data-testid="slice-distribution-chart"'), false);

      const detailHtml = renderZh(
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: base.sources,
          slices: base.slices,
          highlightedSliceId: 'SLC-01',
          sourceFilterId: 'SRC-01',
          modalityFilter: null,
          contentCategoryFilter: 'table',
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      assert.match(detailHtml, /data-testid="slice-detail-back-btn"/);
      assert.equal(detailHtml.includes('data-testid="breadcrumb-ellipsis-trigger"'), false);
      assert.equal(detailHtml.includes('data-testid="breadcrumb-tree-popover"'), false);

      // Guardrail: PDF preview must NEVER fire /pdf-page/ when hasBlob === false and no blobKey
      const bloblessPdfSource: ProjectSource = {
        ...INITIAL_SOURCES[0]!,
        id: 'SRC-NO-BLOB-PDF',
        title: 'Blobless ArXiv PDF',
        filename: 'paper.pdf',
        modality: 'document',
        mimeType: 'application/pdf',
        hasBlob: false,
        blobKey: null,
      };
      const bloblessPdfSlice: DataSlice = {
        ...INITIAL_SLICES[0]!,
        id: 'SLC-BLOBLESS-FIG',
        sourceId: 'SRC-NO-BLOB-PDF',
        anchorKind: 'figure',
        pageNo: 2,
        structuredPayload: { figureCaption: 'Figure 2: Attention profile' },
      };
      const bloblessHtml = renderZh(
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: [bloblessPdfSource],
          slices: [bloblessPdfSlice],
          highlightedSliceId: 'SLC-BLOBLESS-FIG',
          sourceFilterId: null,
          modalityFilter: null,
          contentCategoryFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      assert.equal(bloblessHtml.includes('slice-pdf-preview-'), false);
      assert.match(bloblessHtml, /data-testid="slice-figure-caption-SLC-BLOBLESS-FIG"/);

      // Stage 02 Left Rail + Right 2-Layer Direct Card
      const ontoHtml = renderZh(
        React.createElement(OntologyStage, {
          coldStart: false,
          activeLens: 'balanced',
          activeSliceTheme: 'all',
          focusedSliceCount: 11,
          totalSliceCount: 11,
          sources: base.sources,
          slices: base.slices,
          entityTypes: base.entityTypes,
          relationTypes: base.relationTypes,
          previewGraph: graph,
          mentions: base.mentions,
          relations: base.relations,
          onApplyLens: noop,
        }),
      );
      assert.match(ontoHtml, /data-testid="ontology-left-rail"[^>]*lg:h-full/);
      assert.match(ontoHtml, /data-testid="ontology-left-rail-header"[^>]*shrink-0/);
      assert.match(ontoHtml, /data-testid="ontology-drill-card"[^>]*fn-paper-card rounded-\[20px\][^"]*bg-\[#FFFFFF\][^"]*shadow-none/);
      assert.match(ontoHtml, /data-testid="ontology-breadcrumb-bar"/);
      assert.equal(ontoHtml.includes('data-testid="breadcrumb-ellipsis-trigger"'), false);
      assert.match(ontoHtml, /data-testid="ontology-card-footer"/);
    });

    it('hides standalone Layer 2 rawQuote paragraph only for redundant raw pipe tables or duplicate LaTeX formulas', () => {
      const mdTable = '| Metric | Score |\n| --- | --- |\n| F1 | 0.91 |';
      const eqLatex = 'L = \\sum_{i=1}^n (y_i - \\hat{y}_i)^2';

      // Unit helper checks
      assert.equal(shouldHideRedundantDetailRawQuote(mdTable, mdTable, null), true);
      assert.equal(
        shouldHideRedundantDetailRawQuote('Table 1 | Metric | Score | | --- | --- |', mdTable, null),
        true,
      );
      assert.equal(
        shouldHideRedundantDetailRawQuote(
          'Table 1 compares F1 across urban lighting benchmarks.',
          mdTable,
          null,
        ),
        false,
      );
      assert.equal(
        shouldHideRedundantDetailRawQuote(` “ $$ ${eqLatex} $$ ” `, null, eqLatex),
        true,
      );
      assert.equal(
        shouldHideRedundantDetailRawQuote(
          'Equation (1) defines minimum horizontal illuminance.',
          null,
          eqLatex,
        ),
        false,
      );
      assert.equal(
        shouldHideRedundantDetailRawQuote('| A | B |\n| --- | --- |', null, null),
        false,
      );

      const docSrc: ProjectSource = {
        ...INITIAL_SOURCES[0]!,
        id: 'SRC-DEDUP',
        title: 'Dedup Paper PDF',
        hasBlob: false,
        blobKey: null,
      };
      const baseSlice = INITIAL_SLICES[0]!;

      const cases: Array<{ slice: DataSlice; expectQuote: boolean; expectTestId?: string }> = [
        {
          slice: {
            ...baseSlice,
            id: 'SLC-TBL-DUP',
            sourceId: docSrc.id,
            anchorKind: 'table',
            rawQuote: mdTable,
            structuredPayload: { markdownTable: mdTable },
          },
          expectQuote: false,
          expectTestId: 'slice-table-SLC-TBL-DUP',
        },
        {
          slice: {
            ...baseSlice,
            id: 'SLC-TBL-PROSE',
            sourceId: docSrc.id,
            anchorKind: 'table',
            rawQuote: 'Table 1 summarizes nighttime lux readings for East Alley.',
            structuredPayload: { markdownTable: mdTable },
          },
          expectQuote: true,
          expectTestId: 'slice-table-SLC-TBL-PROSE',
        },
        {
          slice: {
            ...baseSlice,
            id: 'SLC-EQ-DUP',
            sourceId: docSrc.id,
            anchorKind: 'formula',
            rawQuote: `$$ ${eqLatex} $$`,
            structuredPayload: { latex: eqLatex },
          },
          expectQuote: false,
          expectTestId: 'slice-formula-SLC-EQ-DUP',
        },
        {
          slice: {
            ...baseSlice,
            id: 'SLC-EQ-PROSE',
            sourceId: docSrc.id,
            anchorKind: 'formula',
            rawQuote: 'Equation (2) relates luminaire distance d to surface illuminance.',
            structuredPayload: { latex: eqLatex },
          },
          expectQuote: true,
          expectTestId: 'slice-formula-SLC-EQ-PROSE',
        },
        {
          slice: {
            ...baseSlice,
            id: 'SLC-TXT-PLAIN',
            sourceId: docSrc.id,
            anchorKind: 'paragraph',
            rawQuote: 'Direct prose observation recorded during field walk.',
            structuredPayload: undefined,
          },
          expectQuote: true,
        },
      ];

      for (const item of cases) {
        const html = renderZh(
          React.createElement(SourcesStage, {
            projectId: CASE_04_PROJECT_ID,
            sources: [docSrc],
            slices: [item.slice],
            highlightedSliceId: item.slice.id,
            sourceFilterId: null,
            modalityFilter: null,
            contentCategoryFilter: null,
            signalFilterId: null,
            activeSliceTheme: 'all',
            onUpdateFilters: noop,
            onResetFilters: noop,
          }),
        );
        if (item.expectTestId) {
          assert.equal(html.includes(`data-testid="${item.expectTestId}"`), true);
        }
        assert.equal(
          html.includes(`data-testid="slice-raw-quote-${item.slice.id}"`),
          item.expectQuote,
          `Unexpected slice-raw-quote presence for ${item.slice.id}`,
        );
      }
    });

    it('renders slender 242x46px Sidekick micro-grid wave bar ONLY during workingState with exact Video 3 lattice math', () => {
      const base = createInitialStudioState();
      const graph = deriveKnowledgeGraph(base, true);

      // Verify exact Video 3 lattice color & geometry helper math
      assert.equal(MATRIX_CALM_HEX, '#5282D1');
      assert.equal(MATRIX_CREST_HEX, '#1871FF');
      assert.equal(MATRIX_CUTOUT_HEX, '#EEF7FF');
      assert.equal(lerpMatrixWaveHex(0), '#5282d1');
      assert.equal(lerpMatrixWaveHex(1), '#1871ff');
      const calmCell = computeMatrixWaveCell(0);
      assert.equal(calmCell.side, 8.5);
      assert.equal(calmCell.offset, 0.75);
      assert.equal(calmCell.rx, 1.05);
      assert.equal(calmCell.color, '#5282d1');
      const crestCell = computeMatrixWaveCell(1);
      assert.equal(crestCell.side, 4.4);
      assert.equal(crestCell.offset, 2.8);
      assert.equal(crestCell.rx, 1.05);
      assert.equal(crestCell.color, '#1871ff');

      // Idle / reading state -> strictly ZERO matrix ripple DOM nodes
      const idleHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis',
          contextLabel: '04 综合成果 · v1',
          messages: base.agentMessages,
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
      );
      assert.equal(idleHtml.includes('data-testid="sidekick-working-card"'), false);
      assert.equal(idleHtml.includes('data-testid="sidekick-matrix-ripple"'), false);
      assert.equal(idleHtml.includes('data-testid="sidekick-matrix-pause-btn"'), false);
      assert.equal(idleHtml.includes('viewBox="6 6 960 72"'), false);
      assert.match(idleHtml, /精修核心结论/);
      assert.match(idleHtml, /审计引用溯源/);

      // Thinking / streaming state -> renders 242x46px SVG lattice wave bar + 16x16px pause toggle
      const thinkingHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis',
          contextLabel: '04 综合成果 · v1',
          messages: base.agentMessages,
          graph,
          open: true,
          workingState: {
            prompt: '请精修核心结论',
            steps: ['读取图谱张力边', '对齐 [SLC-*] 原始切片'],
            activeStepIdx: 1,
            activeSkill: 'grounded-synthesizer',
          },
          recentPageUpdate: null,
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
      );
      assert.match(thinkingHtml, /data-testid="sidekick-working-card"/);
      assert.match(thinkingHtml, /width:242px;max-width:78%;height:46px/);
      assert.match(thinkingHtml, /bg-\[#FDFDFD\]/);
      assert.match(thinkingHtml, /data-testid="sidekick-matrix-ripple"[^>]*style="height:18px;background:#EEF7FF/);
      assert.match(thinkingHtml, /viewBox="6 6 960 72"/);
      assert.match(thinkingHtml, /preserveAspectRatio="xMidYMid slice"/);
      assert.match(thinkingHtml, /shape-rendering="geometricPrecision"/);
      const waveSvgMatch = thinkingHtml.match(/data-testid="sidekick-matrix-ripple"[\s\S]*?(<svg[\s\S]*?<\/svg>)/);
      assert.ok(waveSvgMatch, 'Expected sidekick-matrix-ripple SVG markup');
      assert.equal((waveSvgMatch[1].match(/<rect\b/g) ?? []).length, 1 + 98 + 98 * 9);
      assert.match(thinkingHtml, /height:26px;padding:0 7px 0 9px;background:#FDFDFD/);
      assert.match(thinkingHtml, /data-testid="sidekick-matrix-pause-btn"[^>]*aria-pressed="false"[^>]*style="width:16px;height:16px"/);
    });

    it('defines unified warm-paper scrollbar CSS tokens and reduced-motion rules across all new motion classes', () => {
      const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
      assert.match(css, /--sb-size:\s*6px;/);
      assert.match(css, /--sb-thumb:\s*#cfc8ba;/);
      assert.match(css, /scrollbar-width:\s*thin;/);
      assert.match(css, /\.fn-drill-stage/);
      assert.match(css, /\.fn-drill-row/);
      assert.match(css, /\.fn-rolodex-card/);
      assert.match(css, /\.fn-facet-body\[data-open="true"\]/);
      assert.match(css, /\.fn-matrix-grid/);
      assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.fn-drill-stage[\s\S]*?\.fn-facet-body[\s\S]*?\.fn-drill-row[\s\S]*?\.fn-rolodex-card/);
    });
  });
});

