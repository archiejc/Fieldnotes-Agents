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
  formatArtifactAsMarkdown,
  jumpToCuratedSlice,
  type CanonicalGraphNode,
  type DerivedGraphEdge,
  type DerivedKnowledgeGraph,
} from '../../domain/workspace';
import {
  isUnmodifiedCase04SeedArtifact,
  localizeStudioStateForLocale,
} from '../../domain/case04En';
import type { ModelOnboardingStatus } from '../../domain/apiTypes';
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
  getCliHarnessHumanSubtitle,
} from '../SidekickModelSetupCard';
import {
  AgentRail,
  MATRIX_CALM_HEX,
  MATRIX_CREST_HEX,
  MATRIX_CUTOUT_HEX,
  computeMatrixWaveCell,
  lerpMatrixWaveHex,
} from '../AgentRail';
import { AddSourceModal } from '../AddSourceModal';
import { BreadcrumbDrillBar } from '../BreadcrumbDrillBar';
import { EvidenceLocker } from '../EvidenceLocker';
import { GoogleDriveModal } from '../GoogleDriveModal';
import { GraphStudioStage } from '../GraphStudioStage';
import { OntologyStage } from '../OntologyStage';
import { PluginConnectModal } from '../PluginConnectModal';
import { ProjectHub } from '../ProjectHub';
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
  describe('Suite A — Zero-Purple OKLCH Redline & Sheet & Biro Palette B Tokens', () => {
    it('enforces zero OKLCH hue in [270°, 330°] across all UI & semantic tokens (including plum remap)', () => {
      assert.equal(TASTE_SKILL_DEAL.paletteId, 'sheet-and-biro');
      assert.equal(TASTE_SKILL_DEAL.typePairingId, 'newsreader-geist');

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

    it('enforces Sheet & Biro tokens, zero backdrop-filter, bundled @fontsource fonts, and zero Google Fonts in index.html', () => {
      const cssPath = path.resolve(process.cwd(), 'src/index.css');
      const css = fs.readFileSync(cssPath, 'utf8');

      assert.equal(WORKBENCH_TOKENS.bg, '#FFFFFF');
      assert.equal(WORKBENCH_TOKENS.paper, '#FFFFFF');
      assert.equal(WORKBENCH_TOKENS.topNavBg, '#FFFFFF');
      assert.equal(WORKBENCH_TOKENS.railBg, '#FAFAFB');
      assert.equal(WORKBENCH_TOKENS.surfaceMuted, '#F4F5F7');
      assert.equal(WORKBENCH_TOKENS.ink, '#111318');
      assert.equal(WORKBENCH_TOKENS.accent, '#1258DC');
      assert.equal(WORKBENCH_TOKENS.matrixCalm, '#5282D1');
      assert.equal(WORKBENCH_TOKENS.matrixCrest, '#1871FF');
      assert.equal(WORKBENCH_TOKENS.matrixCutout, '#EEF7FF');
      assert.match(css, /:root\s*\{[\s\S]*--bg:\s*#ffffff;/i);
      assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--bg:\s*#0f1115;/i);
      assert.match(
        css,
        /\.fn-paper-card\s*\{[^}]*background-color:\s*var\(--bg\);[^}]*border:\s*0;[^}]*border-radius:\s*0;[^}]*box-shadow:\s*none;/s,
      );
      assert.match(css, /--font-sans:[^;]*"Geist"/);
      assert.match(css, /--font-serif:[^;]*"Newsreader"/);
      assert.match(css, /--font-mono:[^;]*"JetBrains Mono"/);

      assert.equal(/backdrop-filter\s*:/i.test(css), false, 'src/index.css must not use backdrop-filter');
      assert.equal(/linear-gradient\(/i.test(css), false, 'src/index.css must not use linear-gradient');
      for (const bannedHex of ['#f2f0eb', '#f8f7f4', '#efece5', '#f6f5f1', '#cfc8ba']) {
        assert.equal(css.toLowerCase().includes(bannedHex), false, `Warm linen hex ${bannedHex} must not exist in src/index.css`);
      }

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
      assert.match(indexHtml, /rel="icon"[^>]*type="image\/svg\+xml"[^>]*href="\/icon-micro\.svg"/);
      assert.match(indexHtml, /rel="shortcut icon"[^>]*type="image\/svg\+xml"[^>]*href="\/icon-micro\.svg"/);
      assert.match(indexHtml, /content="#ffffff"/i);
      assert.match(indexHtml, /bg-\[var\(--bg\)\] text-\[var\(--ink\)\]/);
      assert.equal(/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(indexHtml), false, 'Zero external Google Fonts links allowed');

      const mainTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf8');
      assert.match(mainTsx, /@fontsource\/geist\/400\.css/);
      assert.match(mainTsx, /@fontsource\/newsreader\/400\.css/);
      assert.match(mainTsx, /@fontsource\/jetbrains-mono\/400\.css/);
    });
  });

  describe('Suite B — Sheet & Biro TopNav Settings Entry, Purified Sidekick & Engine Defaults', () => {
    it('renders solid adaptive TopNav with 4 peer tabs, single primary CTA, standalone AI settings + readiness dot, theme switcher, and Dock toggle', () => {
      for (const render of [renderZh, renderEn]) {
        const html = render(
          React.createElement(TopNav, {
            stage: 'sources',
            onSelectStage: noop,
            onOpenAddSource: noop,
            onOpenModelSetup: noop,
            onToggleSidekickDock: noop,
            sidekickDockOpen: true,
          }),
        );
        assert.match(html, /class="[^"]*lg-header bg-\[var\(--bg\)\] border-b border-\[var\(--border\)\][^"]*"/);
        assert.match(html, /flex-nowrap items-center justify-between/);
        assert.match(html, /data-testid="project-switcher-trigger"/);
        assert.match(html, /flex-1 min-w-0 overflow-hidden/);
        assert.match(html, /role="tablist"[^>]*class="[^"]*shrink-0[^"]*"/);
        assert.match(html, /id="desktop-stage-sources"[^>]*border-\[var\(--accent\)\] text-\[var\(--accent-text\)\] font-semibold/);
        assert.match(html, /data-testid="topnav-add-source-btn"[^>]*bg-\[var\(--accent\)\][^>]*text-\[var\(--accent-ink\)\]/);
        assert.match(html, /data-testid="topnav-export-btn"[^>]*bg-\[var\(--surface\)\]/);
        assert.doesNotMatch(html, /data-testid="topnav-export-btn"[^>]*bg-\[var\(--accent\)\]/);
        assert.doesNotMatch(html, /bg-\[#111318\]/);
        assert.match(html, /data-testid="theme-switcher"/);
        assert.match(html, /data-testid="topnav-settings-btn"/);
        assert.match(html, /data-testid="topnav-settings-status-dot"[^>]*style="background-color:#16A34A"/);
        assert.equal(html.includes('topnav-plugin-connect-btn'), false);
        assert.match(html, /data-testid="sidekick-dock-toggle"/);
        assert.equal((html.match(/id="desktop-stage-/g) ?? []).length, 4);
        assert.match(html, /id="desktop-stage-sources"/);
        assert.match(html, /id="desktop-stage-ontology"/);
        assert.match(html, /id="desktop-stage-studio"/);
        assert.match(html, /id="desktop-stage-synthesis"/);
        assert.match(html, /grid-cols-4/);
      }
    });

    it('renders purified Sidekick (rail-bg dock, collapsible anchors, flat Next Steps, zero ✨/5-dot strip) and standalone R3 Engine Settings + Reset Defaults', () => {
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
              actions: [
                { id: 'act-draft-memo', actionType: 'generate_artifact', label: 'Draft Contradictions Memo', payload: 'contradictions' },
                { id: 'act-trace', actionType: 'goto_stage', label: '定位到 7 号灯杆', payload: 'studio' },
              ],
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
      assert.match(expandedHtml, /data-testid="sidekick-right-dock"[\s\S]*?class="fn-dock-shell[^"]*bg-\[var\(--rail-bg\)\] border-l border-\[var\(--border\)\]/);
      assert.match(expandedHtml, /data-testid="sidekick-context-anchors"/);
      assert.match(expandedHtml, /上下文锚点 · 7 个实体/);
      assert.match(expandedHtml, /data-testid="sidekick-context-toggle"[^>]*>展开全部 ▾</);
      assert.match(expandedHtml, /data-testid="sidekick-quick-actions"[^>]*class="[^"]*flex-wrap[^"]*"/);
      assert.equal(expandedHtml.includes('data-testid="sidekick-cli-harness-switcher"'), false);
      assert.equal(/dock-cli-switch-/.test(expandedHtml), false);
      assert.equal(expandedHtml.includes('Draft Contradictions Memo'), false);
      assert.equal(expandedHtml.includes('Draft Design Brief'), false);
      assert.equal(expandedHtml.includes('配置 AI 引擎'), false);
      assert.match(expandedHtml, /bg-\[var\(--subtle-hover\)\] text-\[var\(--ink\)\]/);
      assert.match(expandedHtml, /id="sidekick-floating-input"/);
      assert.equal(/bottom-\[64px\]/.test(expandedHtml), false);

      // Local Deploy setup panel defaults + 5-CLI switcher + R3 Test Connection + Reset Defaults button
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
      assert.match(setupHtml, /data-testid="engine-test-connection-btn"/);
      assert.match(setupHtml, /测试连接/);
      assert.match(setupHtml, /data-testid="engine-reset-defaults-btn"/);
      assert.match(setupHtml, /恢复默认/);
      assert.doesNotMatch(setupHtml, /data-testid="cli-harness-row-gemini"/);
      assert.doesNotMatch(setupHtml, /Pi Coding CLI/);

      const boundCodexHtml = renderZh(
        React.createElement(SidekickModelSetupCard, {
          modelStatus: {
            configured: false,
            allSlotsConfigured: false,
            activeCliHarnessId: null,
            slots: {
              deep_reasoning: {
                slot: 'deep_reasoning',
                providerId: 'cli-codex-default',
                providerKind: 'codex_cli',
                providerLabel: 'Codex',
                modelId: 'default',
                configured: false,
              },
              fast_extract: {
                slot: 'fast_extract',
                providerId: 'cli-codex-default',
                providerKind: 'codex_cli',
                providerLabel: 'Codex',
                modelId: 'default',
                configured: false,
              },
            } as never,
            providers: [],
            codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: 'missing', eligibleSlots: ['fast_extract', 'deep_reasoning'], loginHint: '' },
            envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
            complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
          },
        }),
      );
      assert.match(boundCodexHtml, /data-testid="cli-harness-row-codex"[^>]*bg-\[var\(--accent-tint\)\]/);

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

      // App.tsx entry points (handleOpenModelSetup, wantsModelSetup, TopNav onOpenModelSetup) open unified engine-settings-dialog without disturbing Sidekick
      const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
      assert.match(
        appSource,
        /if\s*\(wantsModelSetup\)\s*\{[^}]*setModelSetupOpen\(true\);[^}]*return;/,
        'wantsModelSetup must open engine-settings-dialog without forcing agentDrawerOpen',
      );
      assert.match(
        appSource,
        /const\s+handleOpenModelSetup\s*=\s*\(\)\s*=>\s*\{[^}]*setModelSetupOpen\(true\);[^}]*\};/,
        'handleOpenModelSetup must open engine-settings-dialog without forcing agentDrawerOpen',
      );
      assert.match(
        appSource,
        /onOpenModelSetup=\{handleOpenModelSetup\}/,
        'TopNav gear button must open engine-settings-dialog via handleOpenModelSetup',
      );
      assert.match(appSource, /data-testid="engine-settings-dialog"/);
      // Saving inside SidekickModelSetupCard must NOT auto-close the card so user can immediately click Test Connection
      const dialogOnUpdateMatch = appSource.match(
        /data-testid="engine-settings-dialog"[\s\S]*?onStatusUpdated=\{\(next\)\s*=>\s*\{([\s\S]*?)\}\}/,
      );
      assert.ok(dialogOnUpdateMatch, 'engine-settings-dialog onStatusUpdated handler must exist');
      assert.equal(
        /setModelSetupOpen\(false\)/.test(dialogOnUpdateMatch[1] ?? ''),
        false,
        'onStatusUpdated must NOT auto-close SidekickModelSetupCard after save',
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

      const brokenTexHtml = renderLatexToHtml('\\begin{array}{r} x_1 & x_2 \\\\ y_1', false);
      assert.equal(brokenTexHtml.includes('katex-error'), false, 'Broken/truncated TeX must never emit .katex-error');
      assert.equal(brokenTexHtml.includes('#cc0000'), false);
      assert.match(brokenTexHtml, /\\begin\{array\}\{r\} x_1 &amp; x_2/);

      const mathRowSource: ProjectSource = {
        ...INITIAL_SOURCES[0]!,
        id: 'SRC-MATH-ROW',
        title: 'ArXiv Paper',
        modality: 'document',
        hasBlob: false,
        blobKey: null,
      };
      const truncatedWithValidPayload: DataSlice = {
        ...INITIAL_SLICES[0]!,
        id: 'SLC-MATH-TRUNC-VALID',
        sourceId: mathRowSource.id,
        anchorKind: 'formula',
        headline: 'Page 6 Formula \\begin{array}{r} a_1 & b_1 \\\\ a_2...',
        structuredPayload: { latex: 'E = m c^2' },
      };
      const truncatedWithBrokenPayload: DataSlice = {
        ...INITIAL_SLICES[0]!,
        id: 'SLC-MATH-TRUNC-PLAIN',
        sourceId: mathRowSource.id,
        anchorKind: 'formula',
        headline: 'Page 6 Formula \\begin{array}{r} a_1 & b_1 \\\\ a_2',
        structuredPayload: { latex: '\\begin{array}{r} a_1 & b_1 \\\\ a_2' },
      };
      const mathRowsHtml = renderZh(
        React.createElement(SourcesStage, {
          projectId: 'p1',
          sources: [mathRowSource],
          slices: [truncatedWithValidPayload, truncatedWithBrokenPayload],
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
      assert.equal(mathRowsHtml.includes('katex-error'), false, 'Stage 01 MATH rows must render zero .katex-error spans');
      assert.match(mathRowsHtml, /data-testid="slice-drill-row-SLC-MATH-TRUNC-VALID"[\s\S]*katex/);
      assert.match(mathRowsHtml, /data-testid="slice-drill-row-SLC-MATH-TRUNC-PLAIN"[\s\S]*第 6 页公式 · a_1 b_1 ; a_2/);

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

      // EvidenceLocker displays full paper titles without line-clamp-2 and with zero repeated parser badges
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
      assert.equal(/line-clamp/.test(lockerHtml), false, 'EvidenceLocker must display full paper titles without line-clamp');
      assert.match(lockerHtml, /text-\[12\.5px\] leading-\[1\.4\] break-words/);
      assert.match(lockerHtml, new RegExp(`title="${longTitle}"`));
      assert.equal(/source-parser-status-/.test(lockerHtml), false, 'EvidenceLocker must NOT show repeated parser badges');
      assert.equal(/PP-Structure/.test(lockerHtml), false);
      assert.match(lockerHtml, />1 份</);
      assert.ok(lockerHtml.includes(longTitle), 'Paper full title must be preserved in DOM and tooltip');

      // Stage 03 Knowledge Graph: unified dot-grid canvas, collapsed default vs floating Rolodex,
      // top-right entity/alias search, de-nested focal card (Newsreader serif, transparent tension border-l-2 & open hairline grid)
      const stage03CollapsedHtml = renderZh(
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
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
          onInspectSlice: noop,
        }),
      );
      assert.equal(stage03CollapsedHtml.includes('graph-right-inspector'), false);
      assert.equal(stage03CollapsedHtml.includes('graph-floating-rolodex'), false);
      assert.match(stage03CollapsedHtml, /studio-dot-grid/);
      assert.match(stage03CollapsedHtml, /data-testid="graph-entity-search-input"/);
      assert.match(stage03CollapsedHtml, /data-testid="graph-zoom-controls"/);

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
      assert.equal(stage03Html.includes('graph-right-inspector'), false);
      assert.match(stage03Html, /data-testid="graph-hop-focus-banner"/);
      assert.match(stage03Html, /data-testid="graph-floating-rolodex"/);
      assert.match(stage03Html, /data-testid="rolodex-close-btn"[^>]*>收起 ✕</);
      assert.match(
        stage03Html,
        /data-testid="focused-facet-stack"[^>]*class="my-auto max-h-full min-h-0 flex flex-col gap-1\.5 w-full overflow-hidden"/,
      );
      assert.equal((stage03Html.match(/data-focused="true"/g) ?? []).length, 1);
      assert.equal((stage03Html.match(/data-focused="false"/g) ?? []).length, 3);
      const facetOrder = [...stage03Html.matchAll(/data-testid="facet-card-([a-z]+)"/g)].map(
        (m) => m[1],
      );
      assert.deepEqual(facetOrder, ['aliases', 'overview', 'relations', 'evidence']);
      assert.match(stage03Html, /data-testid="facet-card-overview"[^>]*data-focused="true"/);
      assert.match(stage03Html, /<h3[^>]*class="[^"]*font-serif[^"]*"/);
      assert.match(stage03Html, /data-testid="rolodex-tension-note"[^>]*style="background:transparent;border-left:2px solid #C27803"/);
      assert.match(stage03Html, /data-testid="rolodex-open-grid"[^>]*bg-transparent/);
      assert.match(stage03Html, /data-testid="facet-card-aliases"[^>]*data-focused="false"/);
      assert.match(stage03Html, /data-testid="facet-card-relations"[^>]*data-focused="false"/);
      assert.match(stage03Html, /data-testid="facet-card-evidence"[^>]*data-focused="false"/);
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

      // Stage 04 SynthesisReportWorkbench: max-w-[66ch], de-pill citations with ↗, stripped duplicate numbering, pure Chinese subtitles/footers
      const doubleNumArtifact: GeneratedArtifact = {
        ...v2,
        subtitle: '7 grounded entities · 6 grounded links · Schema v1',
        sections: [
          {
            ...v2.sections[0]!,
            heading: `一、核心机制 (${uuidNodeId})`,
          },
        ],
      };
      for (const graphPreviewOpen of [false, true]) {
        const html = renderZh(
          React.createElement(SynthesisReportWorkbench, {
            projectId: CASE_04_PROJECT_ID,
            artifact: syntheticV1Stub,
            artifactHistory: [v1, doubleNumArtifact],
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
        assert.match(html, /data-testid="synthesis-left-rail"[^>]*bg-\[var\(--rail-bg\)\]/);
        assert.match(html, /data-testid="synthesis-left-rail-header"/);
        assert.match(html, /data-testid="synthesis-reading-card"[^>]*bg-\[var\(--bg\)\]/);
        assert.match(html, /max-w-\[66ch\]/);
        assert.match(html, /data-testid="synthesis-breadcrumb-bar"/);
        assert.match(html, /data-testid="synthesis-breadcrumb-bar"[\s\S]*class="flex items-center gap-1\.5 flex-nowrap shrink-0"/);
        assert.match(html, /data-testid="synthesis-graph-preview-toggle"[\s\S]*class="hidden xl:inline"/);
        assert.match(html, /<span class="hidden xl:inline">复制 MD<\/span>/);
        assert.doesNotMatch(html, /data-testid="synthesis-export-report-btn"/);
        assert.equal((html.match(/data-testid="report-version-v1"/g) ?? []).length, 1);
        assert.equal((html.match(/data-testid="report-version-v2"/g) ?? []).length, 1);
        assert.match(html, /data-testid="report-refine-section-0"/);
        assert.match(html, /data-testid="report-slice-citation-SLC-01"/);
        assert.match(html, /摘录 01/);
        assert.doesNotMatch(html, />SLC-01</);
        assert.match(html, new RegExp(`data-testid="synthesis-inline-cite-${uuidNodeId}"`));
        assert.match(html, new RegExp(`data-testid="synthesis-inline-cite-${uuidEdgeId}"`));
        assert.match(html, new RegExp(`data-testid="report-node-citation-${uuidNodeId}"`));
        assert.match(html, new RegExp(`data-testid="report-edge-citation-${uuidEdgeId}"`));
        assert.match(html, /<sup[^>]*>↗<\/sup>/);
        assert.match(html, /溯源覆盖/);
        assert.equal(/grounded entities|grounded links|Schema v1/i.test(html), false, 'Stage 04 Chinese view must not leak English grounded subtitle');
        assert.equal(html.includes('一、核心机制'), false, 'Leading Chinese section number 一、 must be stripped');
        assert.match(html, /text-\[15\.5px\] md:text-\[16px\]/);
        assert.match(html, /fn-academic-table/);
        assert.match(html, /katex/);
        assert.equal(
          html.includes('data-testid="synthesis-graph-preview-panel"'),
          graphPreviewOpen,
        );
      }
    });
  });

  describe('Suite F — Sheet & Biro 2-Layer Cards, Rolodex, Slender 242x46 Wave Bar & Full-Height Rails', () => {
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

    it('renders BreadcrumbDrillBar strictly 2 levels with #111318 stage badge and ZERO ··· ellipsis popover', () => {
      const shallowHtml = renderZh(
        React.createElement(BreadcrumbDrillBar, {
          stageStep: '01',
          items: [
            { id: 'root', label: '线索整理', onSelect: noop },
            { id: 'src-01', label: '市政报修台账' },
          ],
          rightSlot: React.createElement('button', { type: 'button' }, 'Action'),
        }),
      );
      assert.match(shallowHtml, /w-\[26px\] h-\[26px\] rounded-\[6px\] bg-\[var\(--accent-tint\)\] border border-\[var\(--accent-border\)\] text-\[var\(--accent-text\)\][^>]*>01</);
      assert.match(shallowHtml, /data-testid="breadcrumb-drill-bar"[^>]*flex items-center justify-between gap-2\.5 flex-nowrap/);
      assert.match(shallowHtml, /<nav[^>]*class="[^"]*overflow-hidden whitespace-nowrap/);
      assert.match(shallowHtml, /data-testid="breadcrumb-active-leaf"[^>]*min-w-0 flex-1 truncate max-w-none/);
      assert.equal(shallowHtml.includes('flex-wrap'), false, 'BreadcrumbDrillBar must use zero flex-wrap to stay single-line');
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

    it('renders Sheet & Biro seamless #FAFAFB rails and #FFFFFF 2-layer cards in Stage 01 & Stage 02 with full-height alignment and blob-only PDF preview', () => {
      const base = createInitialStudioState();
      const graph = deriveKnowledgeGraph(base, true);

      // Stage 01 Left Rail (lg:h-full, fixed shrink-0 header, scrollable flex-1 list, #FAFAFB seamless bg)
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
      assert.match(lockerHtml, /rounded-none bg-\[var\(--rail-bg\)\][^"]*lg:border-r lg:border-\[var\(--border\)\] shadow-none/);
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
      assert.match(listHtml, /fn-paper-card rounded-none bg-\[var\(--bg\)\] border-0 shadow-none/);
      assert.match(listHtml, /data-testid="sources-breadcrumb-bar"/);
      assert.match(listHtml, /data-testid="slice-category-tab-all"[^>]*bg-\[var\(--accent-tint\)\]/);
      assert.match(listHtml, /data-testid="slice-drill-row-SLC-01"[^>]*fn-drill-row/);
      assert.match(listHtml, />(文本|公式|表格|图片|录音|视频)<\/span>/);
      assert.doesNotMatch(listHtml, />(TEXT|MATH|TABL|FIGR|AUDI|VIDE)<\/span>/);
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
      assert.match(ontoHtml, /data-testid="ontology-left-rail"[^>]*bg-\[var\(--rail-bg\)\]/);
      assert.match(ontoHtml, /data-testid="ontology-left-rail-header"[^>]*shrink-0/);
      assert.match(ontoHtml, /data-testid="ontology-drill-card"[^>]*fn-paper-card rounded-none bg-\[var\(--bg\)\] border-0 shadow-none/);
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
      assert.match(
        idleHtml,
        /fn-accordion-inner[\s\S]*data-testid="sidekick-context-anchors"[^>]*bg-\[var\(--rail-bg\)\][^>]*shrink-0[\s\S]*overflow-y-auto fn-scroll px-3 py-2\.5/,
      );

      // Collapsed 44px rail with >=10 messages keeps two-digit count badge on one horizontal line
      const tenMessages = Array.from({ length: 10 }, (_, idx) => ({
        ...(base.agentMessages[0] ?? { id: `M-${idx}`, timestamp: '09:00', text: 'msg' }),
        id: `M-${idx + 1}`,
        role: (idx === 0 ? 'user' : 'agent') as 'user' | 'agent',
        text: `Turn ${idx + 1}`,
      }));
      const collapsedTenHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis',
          contextLabel: '04 综合成果 · v1',
          messages: tenMessages,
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
      assert.match(
        collapsedTenHtml,
        /data-testid="sidekick-collapsed-count-badge"[^>]*px-1[^>]*leading-none whitespace-nowrap[^>]*>10</,
      );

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
      assert.match(thinkingHtml, /bg-\[var\(--surface\)\]/);
      assert.match(thinkingHtml, /data-testid="sidekick-matrix-ripple"[^>]*style="height:18px;background:#EEF7FF/);
      assert.match(thinkingHtml, /viewBox="6 6 960 72"/);
      assert.match(thinkingHtml, /preserveAspectRatio="xMidYMid slice"/);
      assert.match(thinkingHtml, /shape-rendering="geometricPrecision"/);
      const waveSvgMatch = thinkingHtml.match(/data-testid="sidekick-matrix-ripple"[\s\S]*?(<svg[\s\S]*?<\/svg>)/);
      assert.ok(waveSvgMatch, 'Expected sidekick-matrix-ripple SVG markup');
      assert.equal((waveSvgMatch[1].match(/<rect\b/g) ?? []).length, 1 + 98 + 98 * 9);
      assert.match(thinkingHtml, /height:26px;padding:0 7px 0 9px/);
      assert.match(thinkingHtml, /data-testid="sidekick-matrix-pause-btn"[^>]*aria-pressed="false"[^>]*style="width:16px;height:16px"/);
    });

    it('collapses SidekickDeliverableCard entity/relation wall into a single card-level provenance toggle and clamps collapsed takeaways', () => {
      const base = createInitialStudioState();
      const graph = deriveKnowledgeGraph(base, true);
      const node0 = graph.nodes[0]!;
      const node1 = graph.nodes[1]!;
      const edge0 = graph.edges[0]!;
      const edge1 = graph.edges[1]!;

      const v1: GeneratedArtifact = {
        id: 'ART-R32-V1',
        versionNo: 1,
        kind: 'framework',
        title: 'Fieldnotes R3.2 Deliverable',
        subtitle: 'v1 initial draft',
        generatedAtVersion: 1,
        groundedNodeCount: 2,
        groundedEdgeCount: 2,
        sections: [
          {
            heading: 'Section One Expanded',
            takeaway: 'Expanded section takeaway should display in full without clamp.',
            body: 'Body prose for section one.',
            citedNodeIds: [node0.id, node1.id],
            citedEdgeIds: [edge0.id],
          },
          {
            heading: 'Section Two Collapsed',
            takeaway: 'Collapsed section takeaway should clamp cleanly to two lines until expanded.',
            body: 'Body prose for section two.',
            citedNodeIds: [node1.id, 'node-unresolved-ghost'],
            citedEdgeIds: [edge0.id, edge1.id],
          },
        ],
        evidenceGaps: [],
      };
      const v2: GeneratedArtifact = {
        ...v1,
        id: 'ART-R32-V2',
        versionNo: 2,
        title: 'Fieldnotes R3.2 Deliverable v2',
      };

      const messagesWithArtifact = [
        {
          id: 'MSG-DELIV-1',
          role: 'agent' as const,
          timestamp: '21:00',
          text: 'Synthesized deliverable card.',
          artifact: v1,
        },
      ];

      const zhHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis',
          contextLabel: '04 综合成果 · v1',
          messages: messagesWithArtifact,
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          artifactHistory: [v1, v2],
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
          onRewriteArtifactSection: noop,
        }),
      );

      assert.match(zhHtml, /data-testid="sidekick-deliverable-card"/);
      assert.match(zhHtml, /data-testid="deliverable-version-v1"/);
      assert.match(zhHtml, /data-testid="deliverable-version-v2"/);
      assert.match(zhHtml, /data-testid="deliverable-download-md"/);
      assert.match(zhHtml, /data-testid="rewrite-section-btn-0"/);
      assert.match(zhHtml, /data-testid="deliverable-entities-summary"[\s\S]*关联实体 · 2 个/);
      assert.match(
        zhHtml,
        /data-testid="deliverable-entities-toggle"[^>]*aria-expanded="false"[^>]*>展开 ▾<\/button>/,
      );
      assert.equal(zhHtml.includes('data-testid="deliverable-entities-list"'), false);
      assert.equal(zhHtml.includes('data-testid="deliverable-entity-chip"'), false);
      assert.equal(zhHtml.includes('data-testid="deliverable-relation-chip"'), false);

      const cardIdx = zhHtml.indexOf('data-testid="sidekick-deliverable-card"');
      const cardSubtree = zhHtml.slice(cardIdx);
      assert.equal(cardSubtree.includes(edge0.relationLabel), false);
      assert.equal(cardSubtree.includes(edge1.relationLabel), false);

      // Expanded section 0 takeaway is unclamped; collapsed section 1 takeaway carries line-clamp-2
      assert.match(
        cardSubtree,
        /<p class="text-\[11\.5px\] text-\[var\(--ink-secondary\)\] leading-snug ">Expanded section takeaway should display in full without clamp\.<\/p>/,
      );
      assert.match(
        cardSubtree,
        /<p class="text-\[11\.5px\] text-\[var\(--ink-secondary\)\] leading-snug line-clamp-2">Collapsed section takeaway should clamp cleanly to two lines until expanded\.<\/p>/,
      );

      const enHtml = renderEn(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis',
          contextLabel: '04 Synthesis · v1',
          messages: messagesWithArtifact,
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          artifactHistory: [v1, v2],
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
          onRewriteArtifactSection: noop,
        }),
      );
      assert.match(enHtml, /data-testid="deliverable-entities-summary"[\s\S]*Grounded entities · 2/);
      assert.match(
        enHtml,
        /data-testid="deliverable-entities-toggle"[^>]*aria-expanded="false"[^>]*>Expand ▾<\/button>/,
      );

      // Relation-only fallback when zero nodes are cited
      const edgeOnlyArtifact: GeneratedArtifact = {
        ...v1,
        id: 'ART-R32-EDGE-ONLY',
        sections: [
          {
            heading: 'Relation Only Section',
            takeaway: 'Only relation provenance referenced.',
            body: 'Relation body.',
            citedNodeIds: [],
            citedEdgeIds: [edge0.id],
          },
        ],
      };
      const edgeOnlyHtml = renderZh(
        React.createElement(AgentRail, {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis',
          contextLabel: '04 综合成果 · v1',
          messages: [
            {
              id: 'MSG-DELIV-EDGE',
              role: 'agent' as const,
              timestamp: '21:05',
              text: 'Edge only.',
              artifact: edgeOnlyArtifact,
            },
          ],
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
      assert.match(edgeOnlyHtml, /data-testid="deliverable-entities-summary"[\s\S]*关联关系 · 1 条/);

      const agentRailSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/AgentRail.tsx'),
        'utf8',
      );
      assert.match(
        agentRailSource,
        /data-testid="deliverable-entities-list"\s+className="mt-1\.5 max-h-\[148px\] overflow-y-auto fn-scroll space-y-1 pr-0\.5"/,
      );
      assert.match(
        agentRailSource,
        /data-testid="deliverable-entity-chip"[\s\S]*?className="block shrink-0 min-h-\[26px\] leading-\[1\.35\] w-full text-left truncate/,
      );
      assert.match(
        agentRailSource,
        /data-testid="deliverable-relation-chip"[\s\S]*?className="block shrink-0 min-h-\[26px\] leading-\[1\.35\] w-full text-left truncate/,
      );
    });

    it('defines unified cool-neutral scrollbar CSS tokens and reduced-motion rules across all new motion classes', () => {
      const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
      assert.match(css, /--sb-size:\s*6px;/);
      assert.match(css, /--sb-thumb:\s*#cbd0da;/);
      assert.match(css, /--sb-thumb-hover:\s*#9aa1ae;/);
      assert.match(css, /scrollbar-width:\s*thin;/);
      assert.match(css, /\.fn-drill-stage/);
      assert.match(css, /\.fn-drill-row/);
      assert.match(css, /\.fn-rolodex-card/);
      assert.match(css, /\.fn-facet-body\[data-open="true"\]/);
      assert.match(css, /\.fn-matrix-grid/);
      assert.match(css, /\.fn-academic-table[\s\S]*?var\(--ink\)/);
      assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.fn-drill-stage[\s\S]*?\.fn-facet-body[\s\S]*?\.fn-drill-row[\s\S]*?\.fn-rolodex-card/);
    });
  });

  describe('Suite G — hq#10 Sitewide Cobalt, Radius, Zero-Mono, Stage 02 UX & Human Terminology Guardrails', () => {
    function buildSampleProjectSummary(
      overrides?: Partial<{
        id: string;
        title: string;
        description: string;
        sourceCount: number;
        sliceCount: number;
        isCase04Seed: boolean;
      }>,
    ) {
      return {
        id: overrides?.id ?? CASE_04_PROJECT_ID,
        title: overrides?.title ?? '东巷夜间出行与照明审计',
        caseDossierTitle: overrides?.title ?? '东巷夜间出行与照明审计',
        description:
          overrides?.description ?? '基于夜间巡检记录与访谈的多模态田野研究样本。',
        isActive: true,
        activeStage: 'sources' as const,
        activeLensId: 'balanced',
        isCase04Seed: overrides?.isCase04Seed ?? true,
        sourceCount: overrides?.sourceCount ?? INITIAL_SOURCES.length,
        sliceCount: overrides?.sliceCount ?? INITIAL_SLICES.length,
        nodeCount: 7,
        edgeCount: 6,
        createdAt: '2026-12-10T09:00:00.000Z',
        updatedAt: '2026-12-11T10:30:00.000Z',
      };
    }

    const countSolidCobaltButtons = (html: string): number =>
      (html.match(/<button\b[^>]*\bclass="[^"]*\bbg-\[var\(--accent\)\](?![/0-9])[^"]*"/g) ?? [])
        .length;

    const assertNoPillButtonsOrInputs = (html: string, label: string) => {
      assert.doesNotMatch(
        html,
        /<(?:button|input)\b[^>]*\bclass="[^"]*\brounded-full\b/,
        `${label} must not render rounded-full pill buttons or inputs`,
      );
    };

    const assertNoMonospaceChrome = (html: string, label: string) => {
      assert.doesNotMatch(
        html,
        /\bfont-mono\b/,
        `${label} must not emit font-mono UI chrome`,
      );
    };

    it('enforces exactly 1 solid Royal Cobalt CTA per workbench stage in both ZH and EN', () => {
      const baseState = createInitialStudioState();
      const graph = deriveKnowledgeGraph(baseState, true);
      const artifact = baseState.generatedArtifact!;

      const agentRailHtmlZh = renderZh(
        React.createElement(AgentRail, {
          stage: 'sources',
          contextLabel: '01 研究资料',
          messages: baseState.agentMessages,
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          artifactHistory: [artifact],
          modelStatus: null,
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
      );
      const agentRailHtmlEn = renderEn(
        React.createElement(AgentRail, {
          stage: 'synthesis',
          contextLabel: '04 Synthesis',
          messages: baseState.agentMessages,
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          artifactHistory: [artifact],
          modelStatus: null,
          onToggleOpen: noop,
          onSendMessage: noop,
          onTriggerAction: noop,
          onTraceGraphItem: noop,
          onTriggerGapAction: noop,
        }),
      );
      assert.equal(countSolidCobaltButtons(agentRailHtmlZh), 0);
      assert.equal(countSolidCobaltButtons(agentRailHtmlEn), 0);

      for (const stage of ['sources', 'ontology', 'studio'] as const) {
        for (const [lang, renderFn] of [
          ['zh', renderZh],
          ['en', renderEn],
        ] as const) {
          const navHtml = renderFn(
            React.createElement(TopNav, {
              stage,
              onSelectStage: noop,
              onOpenAddSource: noop,
              activeProjectId: CASE_04_PROJECT_ID,
              activeProjectTitle: baseState.projectTitle,
              modelConfigured: true,
            }),
          );
          assert.equal(
            countSolidCobaltButtons(navHtml),
            1,
            `TopNav stage=${stage} (${lang}) must have exactly 1 solid primary CTA`,
          );
          assert.match(
            navHtml,
            /data-testid="topnav-add-source-btn"[^>]*\bbg-\[var\(--accent\)\]/,
          );
          assert.match(
            navHtml,
            /data-testid="topnav-export-btn"[^>]*\bbg-\[var\(--surface\)\]/,
          );
          assert.doesNotMatch(
            navHtml,
            /data-testid="topnav-export-btn"[^>]*\bbg-\[var\(--accent\)\]/,
          );
          assertNoPillButtonsOrInputs(navHtml, `TopNav(${stage}/${lang})`);
          assertNoMonospaceChrome(navHtml, `TopNav(${stage}/${lang})`);
        }
      }

      // Stage 04 swaps primary solid CTA to Export Report and removes toolbar duplicate
      for (const [lang, renderFn] of [
        ['zh', renderZh],
        ['en', renderEn],
      ] as const) {
        const nav04 = renderFn(
          React.createElement(TopNav, {
            stage: 'synthesis',
            onSelectStage: noop,
            onOpenAddSource: noop,
            activeProjectId: CASE_04_PROJECT_ID,
            activeProjectTitle: baseState.projectTitle,
            modelConfigured: true,
          }),
        );
        assert.equal(countSolidCobaltButtons(nav04), 1);
        assert.match(
          nav04,
          /data-testid="topnav-export-btn"[^>]*\bbg-\[var\(--accent\)\]/,
        );
        assert.match(
          nav04,
          /data-testid="topnav-add-source-btn"[^>]*\bbg-\[var\(--surface\)\]/,
        );
        assert.doesNotMatch(
          nav04,
          /data-testid="topnav-add-source-btn"[^>]*\bbg-\[var\(--accent\)\]/,
        );

        const synthHtml = renderFn(
          React.createElement(SynthesisReportWorkbench, {
            artifact,
            artifactHistory: [artifact],
            graph,
            slices: INITIAL_SLICES,
            sources: INITIAL_SOURCES,
            onTraceGraphItem: noop,
          }),
        );
        assert.doesNotMatch(synthHtml, /data-testid="synthesis-export-report-btn"/);
        assert.equal(
          countSolidCobaltButtons(synthHtml),
          0,
          `Stage 04 SynthesisReportWorkbench (${lang}) must not repeat solid #1A4BE0 export button`,
        );
        assertNoPillButtonsOrInputs(synthHtml, `Synthesis(${lang})`);
      }

      // Stages 01–03 internal surfaces keep 0 solid #1A4BE0 CTA buttons
      const sourcesHtml = renderZh(
        React.createElement(SourcesStage, {
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      const ontologyHtml = renderZh(
        React.createElement(OntologyStage, {
          coldStart: false,
          activeLens: 'balanced',
          activeSliceTheme: 'all',
          focusedSliceCount: INITIAL_SLICES.length,
          totalSliceCount: INITIAL_SLICES.length,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          entityTypes: baseState.entityTypes,
          relationTypes: baseState.relationTypes,
          previewGraph: graph,
          mentions: baseState.mentions,
          relations: baseState.relations,
          onApplyLens: noop,
          onGotoGraph: noop,
        }),
      );
      const graphHtml = renderZh(
        React.createElement(GraphStudioStage, {
          graph,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          selectedItemId: null,
          canvasFilter: null,
          exportTitle: artifact.title,
          exportMarkdown: '# Export',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
        }),
      );
      assert.equal(countSolidCobaltButtons(sourcesHtml), 0);
      assert.equal(countSolidCobaltButtons(ontologyHtml), 0);
      assert.equal(countSolidCobaltButtons(graphHtml), 0);
    });

    it('implements Stage 02 3 non-destructive UX improvements in ZH and EN: empty relation disabled, cross-source-only disabled+hint when all cross-source, and goto-graph button', () => {
      const baseState = createInitialStudioState();
      const graph = deriveKnowledgeGraph(baseState, true);
      const emptyRel = baseState.relationTypes[0]!;
      const multiSourceIds = [
        INITIAL_SOURCES[0]!.id,
        INITIAL_SOURCES[1]!.id,
      ];
      // Force all nodes in graph to span >= 2 sources & omit edges for emptyRel
      const allCrossNodes = graph.nodes.map((node) => ({
        ...node,
        sourceIds: multiSourceIds,
      }));
      const filteredEdges = graph.edges.filter(
        (edge) => edge.relationTypeId !== emptyRel.id,
      );
      const modifiedGraph: DerivedKnowledgeGraph = {
        nodes: allCrossNodes,
        edges: filteredEdges,
      };
      const allCrossCanonical = (baseState.canonicalNodes ?? []).map((cn) => ({
        ...cn,
        sourceIds: multiSourceIds,
      }));
      const filteredRelations = (baseState.relations ?? []).filter(
        (rel) => rel.relationTypeId !== emptyRel.id,
      );

      for (const [lang, renderFn, gotoText, hintText] of [
        ['zh', renderZh, '在知识图谱中查看 →', '全部实体均已跨篇覆盖'],
        ['en', renderEn, 'View in knowledge graph →', 'All entities already span multiple sources'],
      ] as const) {
        const html = renderFn(
          React.createElement(OntologyStage, {
            coldStart: false,
            activeLens: 'balanced',
            activeSliceTheme: 'all',
            focusedSliceCount: INITIAL_SLICES.length,
            totalSliceCount: INITIAL_SLICES.length,
            sources: INITIAL_SOURCES,
            slices: INITIAL_SLICES,
            entityTypes: baseState.entityTypes,
            relationTypes: baseState.relationTypes,
            previewGraph: modifiedGraph,
            canonicalNodes: allCrossCanonical,
            mentions: baseState.mentions,
            relations: filteredRelations,
            onApplyLens: noop,
            onGotoGraph: noop,
          }),
        );

        assert.match(
          html,
          new RegExp(
            `<button\\b[^>]*disabled=""[^>]*aria-disabled="true"[^>]*data-empty-relation="true"[^>]*data-testid="ontology-relation-type-${emptyRel.id}"`,
          ),
          `Empty relation row (${lang}) must carry disabled attribute`,
        );
        assert.match(
          html,
          /<button\b[^>]*disabled=""[^>]*aria-disabled="true"[^>]*data-testid="ontology-hide-single-source-toggle"/,
          `Cross-source switch (${lang}) must disable when all entities are already cross-source`,
        );
        assert.match(
          html,
          /data-testid="ontology-all-cross-source-hint"/,
        );
        assert.ok(html.includes(hintText));
        assert.match(
          html,
          /data-testid="ontology-goto-graph-btn"/,
        );
        assert.ok(html.includes(gotoText));
        assertNoPillButtonsOrInputs(html, `OntologyStage(${lang})`);
        assertNoMonospaceChrome(html, `OntologyStage(${lang})`);
      }
    });

    it('enforces human research terminology and zero code-style UI tokens across Stages 01–04, TopNav, and ProjectHub (ZH & EN)', () => {
      const baseState = createInitialStudioState();
      const graph = deriveKnowledgeGraph(baseState, true);
      const artifact: GeneratedArtifact = {
        ...baseState.generatedArtifact!,
        sections: [
          {
            heading: 'Lighting Findings',
            takeaway: 'Key discrepancy',
            body: 'Evidence anchored to [SLC-01] across multi-source observations.',
            citedNodeIds: ['node-lamp-07'],
            citedEdgeIds: [],
          },
        ],
      };

      const checkNaturalSurface = (html: string, label: string) => {
        assertNoPillButtonsOrInputs(html, label);
        assertNoMonospaceChrome(html, label);
        assert.doesNotMatch(html, /(?:Case|案例)\s*#04/, `${label} must hide Case #04 prefix`);
        assert.doesNotMatch(html, /\b\d+N\s*·\s*\d+E\b/, `${label} must not show 7N · 6E shorthand`);
        assert.doesNotMatch(html, />P\.0\d</, `${label} must not show P.02 page shorthand`);
        assert.doesNotMatch(html, />(TEXT|AUDI|FIGR|VIDE|MATH|TABL)</, `${label} must not show ALL-CAPS type codes`);
        assert.doesNotMatch(html, />SLC-\d+</, `${label} must not show raw SLC-XX badge`);
        assert.doesNotMatch(html, />\d+p</, `${label} must not show 3p source shorthand`);
      };

      const hubZh = renderZh(
        React.createElement(ProjectHub, {
          projects: [buildSampleProjectSummary()],
          activeProjectId: CASE_04_PROJECT_ID,
          modelConfigured: true,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
      );
      const hubEn = renderEn(
        React.createElement(ProjectHub, {
          projects: [
            buildSampleProjectSummary({
              title: 'Case #04 · East Alley Nighttime Mobility & Lighting Audit',
            }),
          ],
          activeProjectId: CASE_04_PROJECT_ID,
          modelConfigured: true,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(hubZh, /东巷夜间出行与照明审计/);
      assert.match(hubEn, /East Alley Nighttime Mobility &amp; Lighting Audit/);
      checkNaturalSurface(hubZh, 'ProjectHub(zh)');
      checkNaturalSurface(hubEn, 'ProjectHub(en)');

      // Stage 01 natural page & modality copy
      const s1Zh = renderZh(
        React.createElement(SourcesStage, {
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      const s1En = renderEn(
        React.createElement(SourcesStage, {
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      );
      assert.match(s1Zh, /第 \d+ 页/);
      assert.match(s1En, />p\. \d+</);
      checkNaturalSurface(s1Zh, 'SourcesStage(zh)');
      checkNaturalSurface(s1En, 'SourcesStage(en)');

      // Stage 03 human graph counts
      const gZh = renderZh(
        React.createElement(GraphStudioStage, {
          graph,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          selectedItemId: null,
          canvasFilter: null,
          exportTitle: artifact.title,
          exportMarkdown: '# Export',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
        }),
      );
      const gEn = renderEn(
        React.createElement(GraphStudioStage, {
          graph,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          selectedItemId: null,
          canvasFilter: null,
          exportTitle: artifact.title,
          exportMarkdown: '# Export',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
        }),
      );
      assert.match(gZh, /\d+\s*个实体\s*·\s*\d+\s*条关系/);
      assert.match(gEn, /\d+\s*entities\s*·\s*\d+\s*relations/);
      checkNaturalSurface(gZh, 'GraphStudioStage(zh)');
      checkNaturalSurface(gEn, 'GraphStudioStage(en)');

      // Stage 04 human citation chips & source span pills
      const rZh = renderZh(
        React.createElement(SynthesisReportWorkbench, {
          artifact,
          artifactHistory: [artifact],
          graph,
          slices: INITIAL_SLICES,
          sources: INITIAL_SOURCES,
          onTraceGraphItem: noop,
          onInspectSlice: noop,
        }),
      );
      const rEn = renderEn(
        React.createElement(SynthesisReportWorkbench, {
          artifact,
          artifactHistory: [artifact],
          graph,
          slices: INITIAL_SLICES,
          sources: INITIAL_SOURCES,
          onTraceGraphItem: noop,
          onInspectSlice: noop,
        }),
      );
      assert.match(rZh, /data-testid="report-slice-citation-SLC-01"/);
      assert.match(rZh, /摘录 01/);
      assert.match(rZh, /\d+\s*篇/);
      assert.match(rEn, /data-testid="report-slice-citation-SLC-01"/);
      assert.match(rEn, /Excerpt 01/);
      assert.match(rEn, /\d+\s*sources?/);
      checkNaturalSurface(rZh, 'SynthesisReportWorkbench(zh)');
      checkNaturalSurface(rEn, 'SynthesisReportWorkbench(en)');
    });

    it('unifies AddSourceModal, PluginConnectModal, GoogleDriveModal & SidekickModelSetupCard on 8px/6px Cobalt + cool-gray disabled + preserves #5 baseline', () => {
      for (const [lang, renderFn] of [
        ['zh', renderZh],
        ['en', renderEn],
      ] as const) {
        const addUploadHtml = renderFn(
          React.createElement(AddSourceModal, {
            open: true,
            existingSources: INITIAL_SOURCES,
            projectId: CASE_04_PROJECT_ID,
            isCase04Seed: true,
            initialTab: 'upload',
            onClose: noop,
            onAddPreset: noop,
            onAddCustom: () => null,
          }),
        );
        assert.match(addUploadHtml, /rounded-\[8px\]/);
        assert.match(addUploadHtml, /disabled:bg-\[var\(--disabled-bg\)\]/);
        assert.match(addUploadHtml, /disabled:opacity-100/);
        assert.match(addUploadHtml, /bg-\[var\(--accent\)\]/);
        assert.match(
          addUploadHtml,
          lang === 'zh' ? /上传并提取/ : /Upload &amp; extract/,
        );
        assertNoPillButtonsOrInputs(addUploadHtml, `AddSourceModal(upload/${lang})`);
        assertNoMonospaceChrome(addUploadHtml, `AddSourceModal(upload/${lang})`);

        const addPresetsHtml = renderFn(
          React.createElement(AddSourceModal, {
            open: true,
            existingSources: [],
            projectId: CASE_04_PROJECT_ID,
            isCase04Seed: true,
            initialTab: 'presets',
            onClose: noop,
            onAddPreset: noop,
            onAddCustom: () => null,
          }),
        );
        assert.match(
          addPresetsHtml,
          lang === 'zh' ? /示例资料/ : /Sample sources/,
        );
        assert.doesNotMatch(addPresetsHtml, /(?:Case|案例)\s*#04/);

        const pluginHtml = renderFn(
          React.createElement(PluginConnectModal, {
            open: true,
            onClose: noop,
            initialMode: 'api',
          }),
        );
        assert.match(pluginHtml, /rounded-\[8px\]/);
        assert.match(pluginHtml, /bg-\[var\(--accent\)\]/);
        assert.doesNotMatch(
          pluginHtml,
          /multimodal-slicer|ontology-architect|127\.0\.0\.1:8080|\[SLC-/,
        );
        assertNoPillButtonsOrInputs(pluginHtml, `PluginConnectModal(${lang})`);

        const driveHtml = renderFn(
          React.createElement(GoogleDriveModal, {
            open: true,
            projectId: CASE_04_PROJECT_ID,
            projectTitle: '东巷夜间出行与照明审计',
            exportTitle: '研究报告',
            exportMarkdown: '# Report',
            onClose: noop,
            onUploadFile: async () => {},
            onBuildProjectBackupJson: async () => '{}',
          }),
        );
        assert.match(driveHtml, /rounded-\[8px\]/);
        assertNoPillButtonsOrInputs(driveHtml, `GoogleDriveModal(${lang})`);
        assertNoMonospaceChrome(driveHtml, `GoogleDriveModal(${lang})`);

        const setupHtml = renderFn(
          React.createElement(SidekickModelSetupCard, {
            modelStatus: null,
          }),
        );
        assert.match(setupHtml, /rounded-\[8px\]/);
        assert.match(setupHtml, /http:\/\/127\.0\.0\.1:8000\/v1/);
        assert.match(setupHtml, /value="60"/);
        assert.doesNotMatch(setupHtml, /cli-harness-row-gemini/);
        assertNoPillButtonsOrInputs(setupHtml, `SidekickModelSetupCard(${lang})`);
        assertNoMonospaceChrome(setupHtml, `SidekickModelSetupCard(${lang})`);
      }
    });

    it('verifies sitewide source guardrails (0 rounded-full buttons, 0 non-code font-mono, 0 OKLCH purple across src/, synced DESIGN.md)', () => {
      const repoRoot = process.cwd();
      const componentDir = path.join(repoRoot, 'src/components');
      const componentFiles = fs
        .readdirSync(componentDir)
        .filter((f) => f.endsWith('.tsx'))
        .map((f) => path.join(componentDir, f));
      componentFiles.push(path.join(repoRoot, 'src/App.tsx'));

      for (const filePath of componentFiles) {
        const rel = path.relative(repoRoot, filePath);
        const content = fs.readFileSync(filePath, 'utf8');

        // Zero rounded-full buttons or inputs across UI files (only indicator dots & graph circular nodes may be rounded-full)
        assert.doesNotMatch(
          content,
          /<(?:button|input)\b[^>]{0,400}\brounded-full\b/,
          `${rel} must not use rounded-full on button or input controls`,
        );

        // Zero font-mono UI badges outside explicit code/terminal viewers
        if (rel !== 'src/components/AcademicContent.tsx' && rel !== 'src/components/PluginConnectModal.tsx') {
          assert.doesNotMatch(
            content,
            /\bfont-mono\b/,
            `${rel} must not use font-mono on UI elements`,
          );
        }

        // Zero banned purple/violet Tailwind utilities or OKLCH 270..330 hex values
        assert.doesNotMatch(
          content,
          /\b(?:indigo|violet|purple)-\d{2,3}\b/,
          `${rel} must not use Tailwind purple/indigo/violet utility classes`,
        );
        const hexes = content.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
        for (const hex of hexes) {
          assert.equal(
            isForbiddenPurpleOklch(hex),
            false,
            `Forbidden OKLCH purple hex ${hex} found in ${rel}`,
          );
        }
      }

      const designMd = fs.readFileSync(path.join(repoRoot, 'DESIGN.md'), 'utf8');
      assert.match(designMd, /7375648118877068122/);
      assert.match(designMd, /#1258DC/);
      assert.match(designMd, /8px/);
      assert.match(designMd, /6px/);
      assert.match(designMd, /tabular-nums/);
    });
  });

  describe('Suite H — hq#11 EN 1024px Adaptation, Bilingual v1 Sample Synthesis Report & SidekickModelSetupCard Human Subtitles', () => {
    it('keeps EN project-switcher-trigger shrink-safe inside topnav-left-overflow-box, renders concise <xl EN stage labels, and prevents Stage 02 placeholder clipping in both EN and ZH', () => {
      const baseState = createInitialStudioState();
      const enState = localizeStudioStateForLocale(baseState, 'en');
      const enGraph = deriveKnowledgeGraph(enState, true);

      const enNavHtml = renderEn(
        React.createElement(TopNav, {
          stage: 'ontology',
          onSelectStage: noop,
          onOpenAddSource: noop,
          activeProjectId: CASE_04_PROJECT_ID,
          activeProjectTitle: enState.projectTitle,
          modelConfigured: true,
        }),
      );
      assert.match(
        enNavHtml,
        /data-testid="topnav-left-overflow-box"[^>]*\boverflow-hidden\b/,
      );
      const switcherMatch = enNavHtml.match(
        /<button[^>]*data-testid="project-switcher-trigger"[^>]*>/,
      );
      assert.ok(switcherMatch, 'Expected project-switcher-trigger in TopNav');
      assert.doesNotMatch(
        switcherMatch[0]!,
        /\b(?:sm:|md:|lg:|xl:)?min-w-\[|\bmax-w-\[92px\]|\blg:max-w-\[104px\]/,
      );
      assert.match(switcherMatch[0]!, /\bmin-w-0\b/);
      assert.match(switcherMatch[0]!, /\bflex-1\b/);
      assert.match(switcherMatch[0]!, /\bshrink\b/);
      assert.match(switcherMatch[0]!, /\bmax-w-\[96px\](?=\s|")/);
      assert.match(switcherMatch[0]!, /\bsm:max-w-\[156px\](?=\s|")/);
      assert.match(switcherMatch[0]!, /\bxl:max-w-\[228px\](?=\s|")/);
      assert.match(enNavHtml, />AI Settings</);
      assert.match(enNavHtml, /class="xl:hidden">Curation</);
      assert.match(enNavHtml, /class="hidden xl:inline">Data Curation</);
      assert.match(enNavHtml, /class="xl:hidden">Graph</);
      assert.match(enNavHtml, /class="hidden xl:inline">Knowledge Graph</);
      assert.match(enNavHtml, /class="fn-hub-brand"/);
      assert.match(enNavHtml, /class="fn-hub-ctrl-btn"/);

      const zhNavHtml = renderZh(
        React.createElement(TopNav, {
          stage: 'ontology',
          onSelectStage: noop,
          onOpenAddSource: noop,
          activeProjectId: CASE_04_PROJECT_ID,
          activeProjectTitle: baseState.projectTitle,
          modelConfigured: true,
        }),
      );
      const zhSwitcherMatch = zhNavHtml.match(
        /<button[^>]*data-testid="project-switcher-trigger"[^>]*>/,
      );
      assert.ok(zhSwitcherMatch, 'Expected project-switcher-trigger in ZH TopNav');
      assert.match(
        zhSwitcherMatch[0]!,
        /max-w-\[96px\] sm:max-w-\[164px\] lg:max-w-\[184px\] xl:max-w-\[200px\]/,
      );
      assert.match(zhNavHtml, />AI 设置</);

      const enOntoHtml = renderEn(
        React.createElement(OntologyStage, {
          coldStart: false,
          activeLens: 'balanced',
          isCase04Seed: true,
          activeSliceTheme: 'all',
          focusedSliceCount: enState.slices.length,
          totalSliceCount: enState.slices.length,
          sources: enState.sources,
          slices: enState.slices,
          entityTypes: enState.entityTypes,
          relationTypes: enState.relationTypes,
          previewGraph: enGraph,
          mentions: enState.mentions,
          relations: enState.relations,
          canonicalNodes: enState.canonicalNodes,
          onApplyLens: noop,
        }),
      );
      assert.match(
        enOntoHtml,
        /class="flex flex-col items-stretch gap-1\.5"[\s\S]*?data-testid="ontology-entity-search"[\s\S]*?placeholder="Filter entities…"/,
      );
      assert.match(
        enOntoHtml,
        /data-testid="ontology-hide-single-source-toggle"[\s\S]*?self-start[\s\S]*?>[\s\S]*?Cross-source only/,
      );

      const zhOntoHtml = renderZh(
        React.createElement(OntologyStage, {
          coldStart: false,
          activeLens: 'balanced',
          isCase04Seed: true,
          activeSliceTheme: 'all',
          focusedSliceCount: baseState.slices.length,
          totalSliceCount: baseState.slices.length,
          sources: baseState.sources,
          slices: baseState.slices,
          entityTypes: baseState.entityTypes,
          relationTypes: baseState.relationTypes,
          previewGraph: deriveKnowledgeGraph(baseState, true),
          mentions: baseState.mentions,
          relations: baseState.relations,
          canonicalNodes: baseState.canonicalNodes,
          onApplyLens: noop,
        }),
      );
      assert.doesNotMatch(zhOntoHtml, /flex-col items-stretch/);
      assert.match(
        zhOntoHtml,
        /class="flex items-center gap-1\.5"[\s\S]*?data-testid="ontology-entity-search"[\s\S]*?placeholder="检索实体或别名…"[\s\S]*?\bpl-7 xl:pl-8 pr-1\.5 xl:pr-2\.5\b[\s\S]*?::-webkit-search-cancel-button\]:hidden/,
      );
    });

    it('localizes both offline and DB-hydrated ART-CASE04-V1 synthesis prose into English with clickable Excerpt citations while preserving ZH and user v2+ reports', () => {
      const zhBase = createInitialStudioState();
      const seededV1WithChineseMd: GeneratedArtifact = {
        ...zhBase.generatedArtifact!,
        id: 'ART-CASE04-V1',
        versionNo: 1,
        parentArtifactId: null,
        createdAt: '2026-06-20T22:50:05.000Z',
        markdownContent: formatArtifactAsMarkdown(zhBase, zhBase.generatedArtifact!),
      };
      assert.equal(isUnmodifiedCase04SeedArtifact(seededV1WithChineseMd), true);

      const dbHydratedState = {
        ...zhBase,
        generatedArtifact: seededV1WithChineseMd,
        latestArtifact: seededV1WithChineseMd,
        artifactHistory: [seededV1WithChineseMd],
      };

      // ZH mode untouched
      const zhProjected = localizeStudioStateForLocale(dbHydratedState, 'zh');
      assert.equal(zhProjected.latestArtifact?.title, '夜间出行与照明治理研究框架');
      assert.equal(zhProjected.artifactHistory?.[0]?.title, '夜间出行与照明治理研究框架');

      // Both offline and DB-hydrated states localize cleanly to English
      for (const candidate of [zhBase, dbHydratedState]) {
        const enState = localizeStudioStateForLocale(candidate, 'en');
        const enGraph = deriveKnowledgeGraph(enState, true);
        const enLatest = enState.latestArtifact!;
        const enHistoryV1 = enState.artifactHistory?.[0]!;

        assert.equal(enLatest.title, 'Nighttime Mobility & Lighting Governance Framework');
        assert.equal(enHistoryV1.title, 'Nighttime Mobility & Lighting Governance Framework');
        if (candidate === dbHydratedState) {
          assert.equal(enLatest.id, 'ART-CASE04-V1');
          assert.equal(enLatest.versionNo, 1);
          assert.equal(enHistoryV1.id, 'ART-CASE04-V1');
        }
        assert.doesNotMatch(enLatest.title, /[\u4e00-\u9fff]/);
        assert.doesNotMatch(enLatest.subtitle, /[\u4e00-\u9fff]/);
        assert.doesNotMatch(enLatest.markdownContent ?? '', /[\u4e00-\u9fff]/);
        for (const sec of enLatest.sections) {
          assert.doesNotMatch(sec.heading, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(sec.takeaway, /[\u4e00-\u9fff]/);
          assert.doesNotMatch(sec.body, /[\u4e00-\u9fff]/);
        }

        const synthHtml = renderEn(
          React.createElement(SynthesisReportWorkbench, {
            projectId: CASE_04_PROJECT_ID,
            artifact: enLatest,
            artifactHistory: enState.artifactHistory,
            graph: enGraph,
            slices: enState.slices,
            sources: enState.sources,
            onTraceGraphItem: noop,
            onInspectSlice: noop,
          }),
        );
        assert.match(synthHtml, /Nighttime Mobility &amp; Lighting Governance Framework/);
        assert.match(synthHtml, /Analytical Dimensions/);
        assert.match(synthHtml, /Maintenance Sign-Off vs\. Nighttime Experience/);
        assert.match(synthHtml, /data-testid="report-slice-citation-SLC-01"[^>]*>Excerpt 01</);
        assert.doesNotMatch(synthHtml, /夜间出行与照明治理研究框架|核心分析维度|行为与运维脱节机制/);
      }

      // Clicking Excerpt 01 provenance jumps straight to Stage 01 detail target
      const enStateForJump = localizeStudioStateForLocale(dbHydratedState, 'en');
      const jumped = jumpToCuratedSlice(enStateForJump, 'SLC-01');
      assert.equal(jumped.stage, 'sources');
      assert.equal(jumped.highlightedSliceId, 'SLC-01');

      // User-authored v2 report is preserved verbatim in artifactHistory & latestArtifact
      const customV2: GeneratedArtifact = {
        id: 'ART-USER-V2',
        kind: 'custom',
        versionNo: 2,
        parentArtifactId: 'ART-CASE04-V1',
        title: '自定义居民访谈专题简报 v2',
        subtitle: '用户生成版本',
        generatedAtVersion: 2,
        groundedNodeCount: 4,
        groundedEdgeCount: 3,
        evidenceGaps: [],
        sections: [
          {
            heading: '1. 专题补充结论',
            takeaway: '保持原文不被英文覆盖。',
            body: '用户生成的 v2 报告应完整保留 [SLC-03]。',
            citedNodeIds: ['node-lin'],
            citedEdgeIds: ['REL-03'],
          },
        ],
        markdownContent: '# 自定义居民访谈专题简报 v2\n\n用户生成的 v2 报告应完整保留。\n',
      };
      const withUserV2 = localizeStudioStateForLocale(
        {
          ...dbHydratedState,
          generatedArtifact: customV2,
          latestArtifact: customV2,
          artifactHistory: [seededV1WithChineseMd, customV2],
        },
        'en',
      );
      assert.equal(
        withUserV2.artifactHistory?.[0]?.title,
        'Nighttime Mobility & Lighting Governance Framework',
      );
      assert.equal(withUserV2.artifactHistory?.[1]?.title, '自定义居民访谈专题简报 v2');
      assert.equal(withUserV2.latestArtifact?.id, 'ART-USER-V2');
      assert.equal(withUserV2.latestArtifact?.title, '自定义居民访谈专题简报 v2');
    });

    it('de-engineers SidekickModelSetupCard subtitles across ZH & EN while preserving all 5 CLI rows and Local Deploy empty-key 60s baseline', () => {
      const richStatus: ModelOnboardingStatus = {
        configured: true,
        allSlotsConfigured: true,
        activeCliHarnessId: 'codex',
        codexCli: {
          installed: true,
          loggedIn: true,
          authMode: 'chatgpt',
          statusText: 'Ready',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          loginHint: 'codex login',
        },
        slots: {
          multimodal_ingest: {
            slot: 'multimodal_ingest',
            providerId: 'prov-gemini',
            providerKind: 'gemini_api',
            providerLabel: 'Google AI Studio',
            modelId: 'gemini-3.1-flash-lite',
            configured: true,
          },
          fast_extract: {
            slot: 'fast_extract',
            providerId: 'cli:codex',
            providerKind: 'codex_cli',
            providerLabel: 'Codex',
            modelId: 'default',
            configured: true,
          },
          deep_reasoning: {
            slot: 'deep_reasoning',
            providerId: 'cli:codex',
            providerKind: 'codex_cli',
            providerLabel: 'Codex',
            modelId: 'default',
            configured: true,
          },
          embedding: {
            slot: 'embedding',
            providerId: 'local:deterministic',
            providerKind: 'local_deterministic',
            providerLabel: 'Local Semantic Search',
            modelId: 'deterministic-hash-768',
            configured: true,
          },
        },
        providers: [
          {
            id: 'prov-oai',
            kind: 'openai_compatible',
            label: 'OpenAI API',
            baseUrl: 'https://api.openai.com/v1',
            defaultModel: 'gpt-4o',
            hasApiKey: false,
            maskedApiKey: null,
            extraConfig: {},
            enabled: true,
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
            lastTestedAt: null,
            lastTestOk: null,
          },
        ],
        cliHarnesses: [
          {
            id: 'codex',
            providerKind: 'codex_cli',
            displayName: 'Codex',
            binaryName: 'codex',
            binaryPath: '/usr/local/bin/codex',
            installed: true,
            loggedIn: true,
            ready: true,
            authMode: 'chatgpt',
            versionText: '0.42.0',
            statusText: 'Ready',
            loginHint: 'codex login',
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
          },
          {
            id: 'agy',
            providerKind: 'antigravity_acp',
            displayName: 'Antigravity',
            binaryName: 'agy',
            binaryPath: '/usr/local/bin/agy',
            installed: true,
            loggedIn: true,
            ready: true,
            authMode: 'acp_oauth',
            versionText: '1.9.0',
            statusText: 'Ready',
            loginHint: 'agy acp --login',
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
          },
          {
            id: 'pi',
            providerKind: 'pi_cli',
            displayName: 'Local Deploy',
            binaryName: '',
            binaryPath: null,
            installed: true,
            loggedIn: true,
            ready: true,
            authMode: 'none',
            statusText: 'Ready',
            loginHint: 'http://127.0.0.1:8000/v1',
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
          },
          {
            id: 'claude',
            providerKind: 'claude_cli',
            displayName: 'Claude Code',
            binaryName: 'claude',
            binaryPath: '/usr/local/bin/claude',
            installed: true,
            loggedIn: true,
            ready: true,
            authMode: 'cli',
            versionText: '2.1.0',
            statusText: 'Ready',
            loginHint: 'claude auth login',
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
          },
          {
            id: 'dsh',
            providerKind: 'dsh_cli',
            displayName: 'DeepSeek Harness',
            binaryName: 'dsh',
            binaryPath: '/opt/homebrew/bin/dsh',
            installed: true,
            loggedIn: true,
            ready: true,
            authMode: 'cli_session',
            versionText: '0.2.1',
            statusText: 'Ready',
            loginHint: '~/.dsh',
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
          },
        ],
        localDeploy: {
          serviceName: 'Kapitsa',
          baseUrl: 'http://127.0.0.1:8000/v1',
          autoDetectedBaseUrl: null,
          isCustomBaseUrl: false,
          defaultModel: 'local-llm',
          autoDetectedModel: null,
          availableModels: ['local-llm'],
          timeoutSec: 60,
          hasApiKey: false,
          maskedApiKey: null,
          reachable: true,
          healthy: true,
          probeKind: 'openai_models',
          configSource: 'kapitsa_default',
          statusText: 'Online',
        },
        localEmbeddingFallback: {
          enabled: true,
          modelId: 'deterministic-hash-768',
          dimensions: 768,
          spaceId: 'deterministic-hash-768',
        },
        envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
        complianceNotice: {
          headline: 'Compliance',
          summary: 'Use official channels',
          prohibitedChannelWarning: 'Avoid raw agy OAuth wrapping under Clause 6.',
          recommendedChannels: ['Google AI Studio API Key'],
        },
      };

      for (const [isEn, renderFn] of [
        [false, renderZh],
        [true, renderEn],
      ] as const) {
        const html = renderFn(
          React.createElement(SidekickModelSetupCard, {
            modelStatus: richStatus,
          }),
        );
        for (const cliId of ['codex', 'agy', 'pi', 'claude', 'dsh'] as const) {
          assert.match(html, new RegExp(`data-testid="cli-harness-row-${cliId}"`));
          assert.ok(html.includes(getCliHarnessHumanSubtitle(cliId, isEn)));
        }
        assert.doesNotMatch(html, /data-testid="cli-harness-row-gemini"/);
        assert.doesNotMatch(html, /deterministic-hash-768/);
        assert.doesNotMatch(
          html,
          /\/usr\/local\/bin\/(?:codex|agy|claude)|\/opt\/homebrew\/bin\/dsh/,
        );
        assert.doesNotMatch(
          html,
          />(?:Codex|Antigravity|Claude Code|DeepSeek Harness)\s*<span[^>]*>(?:codex|agy|claude|dsh)<\/span>/,
        );
        assert.match(html, /data-testid="local-deploy-base-url-input"[^>]*value="http:\/\/127\.0\.0\.1:8000\/v1"/);
        assert.match(html, /data-testid="local-deploy-api-key-input"[^>]*value=""/);
        assert.match(html, /data-testid="local-deploy-timeout-input"[^>]*value="60"/);
        assert.match(html, /data-testid="engine-test-connection-btn"/);
        assert.ok(
          html.includes(
            isEn
              ? 'Built-in local semantic index · Works offline'
              : '内置本地语义检索 · 离线可用',
          ),
        );
      }
    });
  });
});


