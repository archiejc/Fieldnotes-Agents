import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelOnboardingStatus, ProjectSummary } from './apiTypes';
import { resolveAiEngineReadiness } from './aiReadiness';
import { CASE_04_PROJECT_ID } from './data';
import { LocaleProvider } from './i18n';
import {
  DEFAULT_THEME_MODE,
  THEME_STORAGE_KEY,
  ThemeProvider,
  applyThemeToDocument,
  getSystemPrefersDark,
  normalizeThemeMode,
  readDesktopInitialThemeMode,
  readStoredThemeMode,
  resolveTheme,
  syncDesktopThemeSource,
  useTheme,
  writeStoredThemeMode,
  type DesktopThemeBridge,
  type ThemeMode,
} from './theme';
import { createInitialStudioState, deriveKnowledgeGraph } from './workspace';
import {
  ENTITY_SEMANTIC_COLORS_DARK,
  KINETIC_RELIEF_TOKENS_DARK,
  PROJECT_HUB_TOKENS_DARK,
  SIX_INK_CONTOUR_LAYERS_DARK,
  WORKBENCH_TOKENS_DARK,
  getAllDesignSystemHexTokens,
  isForbiddenPurpleOklch,
} from '../lib/designTokens';
import {
  buildReliefWordGrid,
  createReliefCamera,
} from './kineticReliefState';
import {
  createTokenWidthMeasurer,
  renderKineticReliefFrame,
  type ReliefCanvas2DLike,
} from '../components/kineticReliefRenderer';
import { KineticReliefCover } from '../components/KineticReliefCover';
import { ProjectHub } from '../components/ProjectHub';
import { TopNav } from '../components/TopNav';
import { TopBarControls } from '../components/TopBarControls';
import { GraphStudioStage } from '../components/GraphStudioStage';

const noop = () => {};

function renderWithProviders(
  el: React.ReactElement,
  locale: 'zh' | 'en' = 'zh',
  initialMode: ThemeMode = 'light',
  initialSystemDark = false,
): string {
  const localized = React.createElement(LocaleProvider, {
    locale,
    setLocale: noop,
    children: el,
  });
  return renderToStaticMarkup(
    React.createElement(ThemeProvider, {
      initialMode,
      initialSystemDark,
      children: localized,
    }),
  );
}

describe('hq#15 — 3-State Light/Dark/System Theme Engine, Unified TopBarControls & Obsidian Cover', () => {
  it('normalizes, persists, and resolves Light/Dark/System theme modes accurately', () => {
    assert.equal(THEME_STORAGE_KEY, 'fieldnotes.themeMode');
    assert.equal(DEFAULT_THEME_MODE, 'system');

    assert.equal(normalizeThemeMode('light'), 'light');
    assert.equal(normalizeThemeMode('dark'), 'dark');
    assert.equal(normalizeThemeMode('system'), 'system');
    assert.equal(normalizeThemeMode('invalid'), 'system');
    assert.equal(normalizeThemeMode(null), 'system');

    assert.equal(resolveTheme('light', true), 'light');
    assert.equal(resolveTheme('dark', false), 'dark');
    assert.equal(resolveTheme('system', true), 'dark');
    assert.equal(resolveTheme('system', false), 'light');

    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    assert.equal(readStoredThemeMode(memoryStorage), 'system');
    writeStoredThemeMode('dark', memoryStorage);
    assert.equal(readStoredThemeMode(memoryStorage), 'dark');
    writeStoredThemeMode('light', memoryStorage);
    assert.equal(readStoredThemeMode(memoryStorage), 'light');

    const throwingStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    assert.equal(readStoredThemeMode(throwingStorage), 'system');
    assert.doesNotThrow(() => writeStoredThemeMode('dark', throwingStorage));

    assert.equal(getSystemPrefersDark({ matchMedia: () => ({ matches: true }) }), true);
    assert.equal(getSystemPrefersDark({ matchMedia: () => ({ matches: false }) }), false);
    assert.equal(getSystemPrefersDark(null), false);

    // applyThemeToDocument updates data-theme, data-theme-mode, .dark class, colorScheme, and theme-color meta
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    let themeColorMeta = '#ffffff';
    const fakeDoc = {
      querySelector: (selector: string) =>
        selector === 'meta[name="theme-color"]'
          ? {
              setAttribute: (_k: string, v: string) => {
                themeColorMeta = v;
              },
            }
          : null,
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        classList: {
          toggle: (cls: string, force?: boolean) => {
            if (force) classes.add(cls);
            else classes.delete(cls);
            return Boolean(force);
          },
        },
        style: { colorScheme: '' },
      },
    } as unknown as Document;

    applyThemeToDocument('system', 'dark', fakeDoc);
    assert.equal(attrs.get('data-theme'), 'dark');
    assert.equal(attrs.get('data-theme-mode'), 'system');
    assert.equal(classes.has('dark'), true);
    assert.equal(fakeDoc.documentElement.style.colorScheme, 'dark');
    assert.equal(themeColorMeta, '#0f1115');

    applyThemeToDocument('light', 'light', fakeDoc);
    assert.equal(attrs.get('data-theme'), 'light');
    assert.equal(attrs.get('data-theme-mode'), 'light');
    assert.equal(classes.has('dark'), false);
    assert.equal(fakeDoc.documentElement.style.colorScheme, 'light');
    assert.equal(themeColorMeta, '#ffffff');

    // syncDesktopThemeSource safely bridges and absorbs rejections
    const calls: ThemeMode[] = [];
    syncDesktopThemeSource('dark', {
      setThemeSource: async (m) => {
        calls.push(m);
      },
    });
    assert.deepEqual(calls, ['dark']);
    assert.doesNotThrow(() =>
      syncDesktopThemeSource('system', {
        setThemeSource: () => Promise.reject(new Error('ipc error')),
      }),
    );
  });

  it('provides synchronous zero-FOUC bootstrap script and clean color-scheme metadata in index.html', () => {
    const repoRoot = process.cwd();
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    assert.equal(indexHtml.includes('\r'), false, 'index.html must keep LF endings');
    assert.match(indexHtml, /<meta name="color-scheme" content="light dark"\s*\/>/);
    assert.match(indexHtml, /fieldnotes\.themeMode/);
    assert.match(indexHtml, /prefers-color-scheme:\s*dark/);
    assert.match(indexHtml, /bg-\[var\(--bg\)\] text-\[var\(--ink\)\]/);
    const microLinks = indexHtml.match(/href="\/icon-micro\.svg"/g) ?? [];
    assert.equal(microLinks.length, 3);
  });

  it('defines matching :root and [data-theme="dark"] CSS variables with zero OKLCH purple and zero backdrop-filter', () => {
    const repoRoot = process.cwd();
    const css = fs.readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8');
    assert.match(css, /:root\s*\{[\s\S]*--bg:\s*#ffffff;/i);
    assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--bg:\s*#0f1115;/i);
    assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--rail-bg:\s*#15171b;/i);
    assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--surface:\s*#1a1d22;/i);
    assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--accent:\s*#1072c3;/i);
    assert.match(css, /\[data-theme="dark"\]\s*\{[\s\S]*--accent-text:\s*#60a5fa;/i);
    assert.equal(/backdrop-filter|backdrop-blur/i.test(css), false);
    assert.equal(/linear-gradient\(/i.test(css), false);

    assert.equal(WORKBENCH_TOKENS_DARK.bg, '#0F1115');
    assert.equal(PROJECT_HUB_TOKENS_DARK.canvasBg, '#0F1115');
    assert.equal(KINETIC_RELIEF_TOKENS_DARK.paperBg, '#0F1115');
    assert.equal(SIX_INK_CONTOUR_LAYERS_DARK.length, 6);
    assert.equal(ENTITY_SEMANTIC_COLORS_DARK.lapis.strokeHex, '#60A5FA');

    for (const token of getAllDesignSystemHexTokens()) {
      assert.equal(
        isForbiddenPurpleOklch(token.hex),
        false,
        `Forbidden OKLCH purple on ${token.name}: ${token.hex}`,
      );
    }

    const cssHexes = css.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
    for (const hex of cssHexes) {
      assert.equal(
        isForbiddenPurpleOklch(hex),
        false,
        `Forbidden OKLCH purple hex ${hex} in src/index.css`,
      );
    }
  });

  it('renders identical TopBarControls (radiogroup theme switcher + real AI readiness) across ProjectHub and TopNav', () => {
    const mockStatus: ModelOnboardingStatus = {
      configured: true,
      allSlotsConfigured: false,
      activeCliHarnessId: 'codex',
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
          statusText: '已就绪',
          loginHint: '',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
      ],
      slots: {} as never,
      providers: [],
      codexCli: {
        installed: true,
        loggedIn: true,
        authMode: 'chatgpt',
        statusText: '已就绪',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: '',
      },
      envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
      complianceNotice: {
        headline: '',
        summary: '',
        prohibitedChannelWarning: '',
        recommendedChannels: [],
      },
    };

    const zhReady = resolveAiEngineReadiness(mockStatus, true, 'zh');
    assert.equal(zhReady.isReady, true);
    assert.equal(zhReady.title, 'AI 设置 · Codex · 已就绪');

    const enDisconnected = resolveAiEngineReadiness(
      { ...mockStatus, configured: false, cliHarnesses: [{ ...mockStatus.cliHarnesses![0]!, ready: false }] },
      false,
      'en',
    );
    assert.equal(enDisconnected.isReady, false);
    assert.equal(enDisconnected.title, 'AI Settings · Codex · Not Connected');

    const sampleSummary: ProjectSummary = {
      id: CASE_04_PROJECT_ID,
      title: '东巷夜间出行与照明审计',
      caseDossierTitle: '东巷夜间出行与照明审计',
      description: '示例项目',
      activeStage: 'sources',
      sourceCount: 4,
      sliceCount: 7,
      nodeCount: 7,
      edgeCount: 6,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
      isActive: true,
      isCase04Seed: true,
    };

    const hubHtml = renderWithProviders(
      React.createElement(ProjectHub, {
        projects: [sampleSummary],
        activeProjectId: CASE_04_PROJECT_ID,
        modelConfigured: true,
        modelStatus: mockStatus,
        onOpenProject: noop,
        onCreateProject: async () => true,
        onRequestDeleteProject: noop,
        onExportProject: noop,
        onLoadSampleCase04: noop,
        onOpenModelSetup: noop,
        onReturnToCover: noop,
      }),
      'en',
      'dark',
    );

    const navHtml = renderWithProviders(
      React.createElement(TopNav, {
        stage: 'sources',
        projects: [sampleSummary],
        activeProjectId: CASE_04_PROJECT_ID,
        modelConfigured: true,
        modelStatus: mockStatus,
        onSelectStage: noop,
        onOpenAddSource: noop,
        onReturnToHub: noop,
      }),
      'en',
      'dark',
    );

    for (const html of [hubHtml, navHtml]) {
      assert.match(html, /role="radiogroup"[^>]*data-testid="theme-switcher"/);
      assert.match(html, /aria-checked="false"[^>]*data-testid="theme-option-light"/);
      assert.match(html, /aria-checked="true"[^>]*data-testid="theme-option-dark"/);
      assert.match(html, /aria-checked="false"[^>]*data-testid="theme-option-system"/);
      assert.match(html, />AI Settings</);
      assert.match(html, /title="AI Settings · Codex · Ready"/);
      assert.doesNotMatch(html, /M8 1\.8v1\.5/, 'Must not render legacy fake sun SVG');
    }

    const controlsHtml = renderWithProviders(
      React.createElement(TopBarControls, {
        locale: 'zh',
        onToggleLocale: noop,
        modelConfigured: false,
        modelStatus: null,
        onOpenModelSetup: noop,
        langTestId: 'hub-language-toggle-btn',
        settingsTestId: 'hub-settings-btn',
        settingsDotTestId: 'hub-settings-status-dot',
      }),
      'zh',
      'system',
      true,
    );
    assert.match(controlsHtml, /aria-checked="true"[^>]*data-testid="theme-option-system"/);
    assert.match(controlsHtml, />AI 设置</);
    assert.match(controlsHtml, /style="background-color:#9AA1AE"/);
  });

  it('renders dark obsidian KineticReliefCover & dark GraphStudioStage SVG without OKLCH purple', () => {
    const cam = createReliefCamera(1440, 900);
    const grid = buildReliefWordGrid(cam, createTokenWidthMeasurer(null));
    const fillColors: string[] = [];
    const strokeColors: string[] = [];
    const ctx: ReliefCanvas2DLike = {
      fillStyle: '#000000',
      strokeStyle: '#000000',
      lineWidth: 1,
      lineJoin: 'miter',
      lineCap: 'butt',
      font: '10px sans-serif',
      letterSpacing: '0px',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      globalAlpha: 1,
      setTransform() {},
      fillRect() {
        fillColors.push(String(this.fillStyle));
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      closePath() {},
      fill() {
        fillColors.push(String(this.fillStyle));
      },
      stroke() {
        strokeColors.push(String(this.strokeStyle));
      },
      fillText() {
        fillColors.push(String(this.fillStyle));
      },
      strokeText() {
        strokeColors.push(String(this.strokeStyle));
      },
      measureText: (t) => ({ width: t.length * 10 }) as TextMetrics,
      createLinearGradient() {
        return {
          addColorStop(_o: number, color: string) {
            fillColors.push(color);
          },
        } as unknown as CanvasGradient;
      },
    };

    const stats = renderKineticReliefFrame(ctx, {
      camera: cam,
      dpr: 2,
      grid,
      timeSec: 0,
      probe: null,
      theme: 'dark',
    });
    assert.ok(stats.elevatedCount > 0);
    assert.equal(fillColors[0], '#0F1115', 'Dark cover ground must clear to obsidian #0F1115');
    assert.ok(fillColors.includes('#F3F5F8'), 'Dark cover wordmark & legend must use #F3F5F8');

    for (const color of [...fillColors, ...strokeColors]) {
      if (/^#[0-9a-fA-F]{6}$/.test(color)) {
        assert.equal(
          isForbiddenPurpleOklch(color),
          false,
          `Dark cover draw color ${color} must not be OKLCH purple`,
        );
      }
    }

    const coverHtml = renderWithProviders(
      React.createElement(KineticReliefCover, { onEnterWorkbench: noop }),
      'en',
      'dark',
    );
    assert.match(coverHtml, /data-testid="kinetic-cover-root"[^>]*data-theme="dark"/);
    assert.match(coverHtml, /bg-\[var\(--cover-bg\)\]/);

    const state = createInitialStudioState();
    const graph = deriveKnowledgeGraph(state, true);
    const graphHtml = renderWithProviders(
      React.createElement(GraphStudioStage, {
        graph,
        sources: state.sources,
        slices: state.slices,
        selectedItemId: graph.nodes[0]?.id ?? null,
        canvasFilter: null,
        exportTitle: 'Audit',
        exportMarkdown: '# Audit',
        onSelectGraphItem: noop,
        onChangeCanvasFilter: noop,
      }),
      'zh',
      'dark',
    );
    assert.match(graphHtml, /stroke="#0F1115"/);
    assert.match(graphHtml, /fill="#F3F5F8"/);
    assert.match(graphHtml, /bg-\[var\(--bg\)\]/);
  });

  it('wires nativeTheme IPC, live sendSync theme preference, dynamic window background, safeStorage protector, and OAuth focus hook in Electron', () => {
    const repoRoot = process.cwd();
    const preloadSrc = fs.readFileSync(path.join(repoRoot, 'electron/preload.cjs'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(repoRoot, 'electron/main.cjs'), 'utf8');

    assert.match(preloadSrc, /setThemeSource/);
    assert.match(preloadSrc, /initialThemeMode/);
    assert.match(preloadSrc, /getThemeModeSync/);
    assert.match(preloadSrc, /ipcRenderer\.sendSync/);
    assert.match(preloadSrc, /fieldnotes:get-theme-mode-sync/);
    assert.match(preloadSrc, /fieldnotes:set-theme-source/);
    assert.match(preloadSrc, /VALID_THEME_MODES/);
    assert.doesNotMatch(preloadSrc, /--fieldnotes-theme-mode=/);

    assert.match(mainSrc, /nativeTheme/);
    assert.match(mainSrc, /safeStorage/);
    assert.match(mainSrc, /ui-preferences\.json/);
    assert.match(mainSrc, /writePersistedThemeModeSync/);
    assert.match(mainSrc, /readPersistedThemeModeSync/);
    assert.match(mainSrc, /ipcMain\.on\('fieldnotes:get-theme-mode-sync'/);
    assert.doesNotMatch(mainSrc, /--fieldnotes-theme-mode=/);
    assert.doesNotMatch(mainSrc, /additionalArguments/);
    assert.match(mainSrc, /show:\s*false/);
    assert.match(mainSrc, /ready-to-show/);
    assert.match(mainSrc, /SHOW_FALLBACK_TIMEOUT_MS\s*=\s*1500/);
    assert.match(mainSrc, /ipcMain\.handle\('fieldnotes:set-theme-source'/);
    assert.match(mainSrc, /nativeTheme\.on\('updated'/);
    assert.match(mainSrc, /DARK_WINDOW_BG\s*=\s*'#0F1115'/);
    assert.match(mainSrc, /setBackgroundColor\(resolveWindowBackgroundColor\(\)\)/);
    assert.match(mainSrc, /onOAuthFocusMainWindow:\s*focusMainWindow/);
    assert.match(mainSrc, /googleDriveSecretProtector:\s*createGoogleDriveSecretProtector\(\)/);
  });

  it('B06/R2-05: prefers live getThemeModeSync() with fallback to initialThemeMode across ephemeral origins and backfills localStorage', () => {
    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    // Live getThemeModeSync() overrides stale initialThemeMode and stale localStorage
    store.set(THEME_STORAGE_KEY, 'light');
    const liveResolved = readStoredThemeMode(memoryStorage, {
      initialThemeMode: 'light',
      getThemeModeSync: () => 'dark',
    });
    assert.equal(liveResolved, 'dark');
    assert.equal(store.get(THEME_STORAGE_KEY), 'dark');

    // Throwing or invalid getThemeModeSync() falls back safely to initialThemeMode
    assert.equal(
      readDesktopInitialThemeMode({
        initialThemeMode: 'light',
        getThemeModeSync: () => {
          throw new Error('ipc failure');
        },
      }),
      'light',
    );
    assert.equal(
      readDesktopInitialThemeMode({
        initialThemeMode: 'dark',
        getThemeModeSync: () => 'invalid' as unknown as ThemeMode,
      }),
      'dark',
    );

    // Fallback when getThemeModeSync is absent
    const fallbackResolved = readStoredThemeMode(memoryStorage, { initialThemeMode: 'dark' });
    assert.equal(fallbackResolved, 'dark');
    assert.equal(store.get(THEME_STORAGE_KEY), 'dark');

    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    assert.match(indexHtml, /window\.fieldnotesDesktop/);
    assert.match(indexHtml, /getThemeModeSync/);
    assert.match(indexHtml, /initialThemeMode/);
  });

  it('B08: verifies zero OKLCH purple across 0..255 alpha anti-alias blends on light and dark theme surfaces', () => {
    const hexToRgb = (hex: string): [number, number, number] => {
      const n = parseInt(hex.replace('#', ''), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const toHex = (r: number, g: number, b: number) =>
      `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    const assertZeroBlendPurple = (fgHex: string, bgHex: string, label: string) => {
      const fg = hexToRgb(fgHex);
      const bg = hexToRgb(bgHex);
      for (let a = 0; a <= 255; a++) {
        const t = a / 255;
        const r = Math.round(fg[0] * t + bg[0] * (1 - t));
        const g = Math.round(fg[1] * t + bg[1] * (1 - t));
        const b = Math.round(fg[2] * t + bg[2] * (1 - t));
        const blended = toHex(r, g, b);
        assert.equal(
          isForbiddenPurpleOklch(blended),
          false,
          `${label}: alpha=${a}/255 blend (${fgHex} over ${bgHex} => ${blended}) entered OKLCH purple`,
        );
      }
    };

    const lightBgs = ['#FFFFFF', '#FAFAFB', '#F4F5F7', '#EEF0F3', '#EAF2FE'];
    const lightFgs = [
      '#1258DC',
      '#0F53C6',
      '#EAF2FE',
      '#BFDBFE',
      '#93C5FD',
      '#1F232A',
      '#585C64',
      '#575B63',
      '#15803D',
      '#9A5B02',
      '#B45309',
      '#737982',
    ];
    for (const bg of lightBgs) {
      for (const fg of lightFgs) {
        assertZeroBlendPurple(fg, bg, 'Light');
      }
    }
    assert.equal(isForbiddenPurpleOklch('#B45309'), false);
    assertZeroBlendPurple('#B45309', '#FFFFFF', 'LightTensionStroke');

    const darkNeutralBgs = ['#0F1115', '#15171B', '#1A1D22', '#22252A', '#26292E'];
    const darkFgs = [
      '#1072C3',
      '#0C6CB4',
      '#60A5FA',
      '#93C5FD',
      '#14233C',
      '#1C3E73',
      '#1C2025',
      '#9CA0A6',
      '#CBD5E1',
      '#4ADE80',
      '#FBBF24',
      '#F59E0B',
      '#F08F42',
      '#FDE68A',
      '#7D8188',
      '#26292E',
      '#33373D',
    ];
    for (const bg of darkNeutralBgs) {
      for (const fg of darkFgs) {
        assertZeroBlendPurple(fg, bg, 'Dark');
      }
    }
    for (const bg of ['#0F1115', '#15171B', '#1A1D22']) {
      for (const fg of ['#C44C28', '#BA4A26']) {
        assertZeroBlendPurple(fg, bg, 'DarkDanger');
      }
    }
  });

  it('B09: enforces >= 4.5:1 WCAG AA contrast on muted ink, placeholders, disabled buttons, semantic text, and >= 3.0:1 stroke contrast on #B45309', () => {
    const srgbToLin = (c255: number) => {
      const c = c255 / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const relLum = (hex: string) => {
      const n = parseInt(hex.replace('#', ''), 16);
      const r = srgbToLin((n >> 16) & 255);
      const g = srgbToLin((n >> 8) & 255);
      const b = srgbToLin(n & 255);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (h1: string, h2: string) => {
      const l1 = relLum(h1);
      const l2 = relLum(h2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    // Light muted ink & placeholder token (#575B63) >= 4.5:1 across all light surfaces
    assert.ok(contrast('#575B63', '#FFFFFF') >= 4.5);
    assert.ok(contrast('#575B63', '#FAFAFB') >= 4.5);
    assert.ok(contrast('#575B63', '#F4F5F7') >= 4.5);
    assert.ok(contrast('#575B63', '#EEF0F3') >= 4.5);
    assert.ok(contrast('#B45309', '#FFFFFF') >= 3.0);
    assert.ok(contrast('#15803D', '#ECFDF3') >= 4.5);
    assert.ok(contrast('#9A5B02', '#F4F5F7') >= 4.5);
    assert.ok(contrast('#1258DC', '#EAF2FE') >= 4.5);
    assert.ok(contrast('#FFFFFF', '#1258DC') >= 4.5);
    assert.ok(contrast('#FFFFFF', '#A63446') >= 4.5);

    // Dark muted ink & placeholder token (#9CA0A6) >= 4.5:1 across all dark surfaces
    assert.ok(contrast('#9CA0A6', '#0F1115') >= 4.5);
    assert.ok(contrast('#9CA0A6', '#15171B') >= 4.5);
    assert.ok(contrast('#9CA0A6', '#1A1D22') >= 4.5);
    assert.ok(contrast('#9CA0A6', '#1C2025') >= 4.5);
    assert.ok(contrast('#9CA0A6', '#22252A') >= 4.5);
    assert.ok(contrast('#4ADE80', '#11281B') >= 4.5);
    assert.ok(contrast('#FBBF24', '#1A1D22') >= 4.5);
    assert.ok(contrast('#60A5FA', '#14233C') >= 4.5);
    assert.ok(contrast('#F08F42', '#26292E') >= 4.5);
    assert.ok(contrast('#FFFFFF', '#1072C3') >= 4.5);
    assert.ok(contrast('#FFFFFF', '#C44C28') >= 4.5);
    assert.ok(contrast('#F1F5FD', '#1072C3') >= 4.5);
  });

  it('B06/R2-05: executes electron/main.cjs and electron/preload.cjs to verify 0o600 ui-preferences.json, live sendSync across reload(), reloadIgnoringCache(), 3-state cycling, and same/cross-port restarts', () => {
    const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-electron-theme-'));
    try {
      const repoRoot = process.cwd();
      const script = `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const Module = require('node:module');
        const userDataDir = process.env.TEST_USER_DATA_DIR;
        const mainPath = path.join(${JSON.stringify(repoRoot)}, 'electron', 'main.cjs');
        const preloadPath = path.join(${JSON.stringify(repoRoot)}, 'electron', 'preload.cjs');

        let exposed = {};
        let ipcInvokeHandlers = {};
        let ipcOnListeners = {};
        let nativeThemeListeners = {};
        let createdWindows = [];
        const nativeTheme = {
          themeSource: 'system',
          shouldUseDarkColors: false,
          on(ev, fn) {
            nativeThemeListeners[ev] = nativeThemeListeners[ev] || [];
            nativeThemeListeners[ev].push(fn);
          },
          emit(ev) {
            for (const fn of nativeThemeListeners[ev] || []) fn();
          },
        };

        class MockBrowserWindow {
          constructor(opts) {
            this.opts = opts;
            this.shown = false;
            this.bgHistory = [opts.backgroundColor];
            this.handlers = {};
            this.onceHandlers = {};
            this.reloadCount = 0;
            this.reloadIgnoringCacheCount = 0;
            this.webContents = {
              on() {},
              setWindowOpenHandler(fn) {
                this.windowOpenHandler = fn;
              },
              reload: () => {
                this.reloadCount += 1;
                loadFreshPreload();
              },
              reloadIgnoringCache: () => {
                this.reloadIgnoringCacheCount += 1;
                loadFreshPreload();
              },
            };
            createdWindows.push(this);
          }
          once(ev, cb) { this.onceHandlers[ev] = cb; }
          on(ev, cb) { this.handlers[ev] = cb; }
          show() { this.shown = true; }
          isDestroyed() { return false; }
          setBackgroundColor(c) { this.bgHistory.push(c); }
          loadURL() { return Promise.resolve(); }
          static getAllWindows() { return createdWindows; }
        }

        const mockElectron = {
          app: {
            getPath: (k) => (k === 'userData' ? userDataDir : userDataDir),
            getAppPath: () => ${JSON.stringify(repoRoot)},
            isPackaged: false,
            requestSingleInstanceLock: () => true,
            on() {},
            whenReady: () => new Promise(() => {}),
            quit() {},
          },
          BrowserWindow: MockBrowserWindow,
          dialog: { showErrorBox() {} },
          ipcMain: {
            handle: (ch, fn) => { ipcInvokeHandlers[ch] = fn; },
            on: (ch, fn) => { ipcOnListeners[ch] = fn; },
          },
          ipcRenderer: {
            invoke: (ch, ...args) => {
              assert.ok(ipcInvokeHandlers[ch], 'missing ipcMain.handle for ' + ch);
              return Promise.resolve(ipcInvokeHandlers[ch]({}, ...args));
            },
            sendSync: (ch, ...args) => {
              assert.ok(ipcOnListeners[ch], 'missing ipcMain.on for ' + ch);
              const event = { returnValue: undefined };
              ipcOnListeners[ch](event, ...args);
              return event.returnValue;
            },
          },
          contextBridge: { exposeInMainWorld: (k, v) => { exposed[k] = v; } },
          nativeTheme,
          safeStorage: { isEncryptionAvailable: () => false },
          shell: { openExternal: () => Promise.resolve() },
        };

        function loadFreshPreload() {
          exposed = {};
          delete require.cache[require.resolve(preloadPath)];
          require(preloadPath);
          return exposed.fieldnotesDesktop;
        }

        function bootFreshMain() {
          ipcInvokeHandlers = {};
          ipcOnListeners = {};
          nativeThemeListeners = {};
          createdWindows = [];
          nativeTheme.themeSource = 'system';
          delete require.cache[require.resolve(mainPath)];
          return require(mainPath);
        }

        const origLoad = Module._load;
        Module._load = function(request) {
          if (request === 'electron') return mockElectron;
          return origLoad.apply(this, arguments);
        };

        (async () => {
          let mainMod = bootFreshMain();
          mainMod.writePersistedThemeModeSync('light');
          const prefsPath = mainMod.getUiPreferencesPath();
          const st = fs.statSync(prefsPath);
          assert.equal(st.mode & 0o777, 0o600);
          assert.equal(mainMod.readPersistedThemeModeSync(), 'light');

          const win1 = mainMod.createMainWindow('http://127.0.0.1:41001');
          assert.equal(nativeTheme.themeSource, 'light');
          assert.equal(win1.opts.backgroundColor, '#FFFFFF');
          assert.equal(win1.opts.show, false);
          assert.equal(win1.shown, false);
          assert.equal('additionalArguments' in win1.opts.webPreferences, false);

          win1.onceHandlers['ready-to-show']();
          assert.equal(win1.shown, true);

          // Initial load gets live 'light' via sendSync
          let bridge = loadFreshPreload();
          assert.equal(bridge.isDesktop, true);
          assert.equal(bridge.initialThemeMode, 'light');
          assert.equal(bridge.getThemeModeSync(), 'light');

          // User toggles Light -> Dark via preload IPC
          await bridge.setThemeSource('dark');
          assert.equal(mainMod.readPersistedThemeModeSync(), 'dark');
          assert.equal(nativeTheme.themeSource, 'dark');
          assert.equal(win1.bgHistory[win1.bgHistory.length - 1], '#0F1115');
          assert.equal(bridge.getThemeModeSync(), 'dark');

          // reload() must observe 'dark' (never stale launch-time 'light')
          win1.webContents.reload();
          assert.equal(win1.reloadCount, 1);
          assert.equal(exposed.fieldnotesDesktop.initialThemeMode, 'dark');
          assert.equal(exposed.fieldnotesDesktop.getThemeModeSync(), 'dark');

          // reloadIgnoringCache() must also observe 'dark'
          win1.webContents.reloadIgnoringCache();
          assert.equal(win1.reloadIgnoringCacheCount, 1);
          assert.equal(exposed.fieldnotesDesktop.initialThemeMode, 'dark');
          assert.equal(exposed.fieldnotesDesktop.getThemeModeSync(), 'dark');

          // 3-state cycling: dark -> system -> light -> dark across reloads & OS theme update
          await exposed.fieldnotesDesktop.setThemeSource('system');
          nativeTheme.shouldUseDarkColors = true;
          nativeTheme.emit('updated');
          assert.equal(win1.bgHistory[win1.bgHistory.length - 1], '#0F1115');
          win1.webContents.reload();
          assert.equal(exposed.fieldnotesDesktop.initialThemeMode, 'system');
          assert.equal(exposed.fieldnotesDesktop.getThemeModeSync(), 'system');

          nativeTheme.shouldUseDarkColors = false;
          nativeTheme.emit('updated');
          assert.equal(win1.bgHistory[win1.bgHistory.length - 1], '#FFFFFF');

          await exposed.fieldnotesDesktop.setThemeSource('light');
          win1.webContents.reloadIgnoringCache();
          assert.equal(exposed.fieldnotesDesktop.initialThemeMode, 'light');
          assert.equal(exposed.fieldnotesDesktop.getThemeModeSync(), 'light');
          assert.equal(win1.bgHistory[win1.bgHistory.length - 1], '#FFFFFF');

          await exposed.fieldnotesDesktop.setThemeSource('dark');
          win1.webContents.reload();
          assert.equal(exposed.fieldnotesDesktop.initialThemeMode, 'dark');
          assert.equal(exposed.fieldnotesDesktop.getThemeModeSync(), 'dark');
          assert.equal(win1.bgHistory[win1.bgHistory.length - 1], '#0F1115');

          // Same-port restart (41001) preserves dark
          mainMod = bootFreshMain();
          const winSamePort = mainMod.createMainWindow('http://127.0.0.1:41001');
          assert.equal(winSamePort.opts.backgroundColor, '#0F1115');
          assert.equal(nativeTheme.themeSource, 'dark');
          bridge = loadFreshPreload();
          assert.equal(bridge.initialThemeMode, 'dark');
          assert.equal(bridge.getThemeModeSync(), 'dark');

          // Cross-port restart (42002) preserves dark
          mainMod = bootFreshMain();
          const winCrossPort = mainMod.createMainWindow('http://127.0.0.1:42002');
          assert.equal(winCrossPort.opts.backgroundColor, '#0F1115');
          assert.equal(nativeTheme.themeSource, 'dark');
          bridge = loadFreshPreload();
          assert.equal(bridge.initialThemeMode, 'dark');
          assert.equal(bridge.getThemeModeSync(), 'dark');

          // Invalid or throwing sendSync returns undefined cleanly
          const origSendSync = mockElectron.ipcRenderer.sendSync;
          mockElectron.ipcRenderer.sendSync = () => 'unexpected';
          assert.equal(bridge.getThemeModeSync(), undefined);
          mockElectron.ipcRenderer.sendSync = () => { throw new Error('ipc closed'); };
          assert.equal(bridge.getThemeModeSync(), undefined);
          mockElectron.ipcRenderer.sendSync = origSendSync;
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;
      execFileSync(process.execPath, ['-e', script], {
        cwd: repoRoot,
        env: { ...process.env, TEST_USER_DATA_DIR: tmpUserData },
        stdio: 'pipe',
      });
    } finally {
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  it('R2-05: re-evaluates index.html script, readStoredThemeMode, and ThemeProvider on Light -> Dark -> reload() / reloadIgnoringCache(), same-port & cross-port restart, and 3-state cycling', () => {
    const repoRoot = process.cwd();
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    const headScriptMatch = indexHtml.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/i);
    assert.ok(headScriptMatch?.[1], 'index.html must contain inline <head> theme bootstrap script');
    const headScript = headScriptMatch[1]!;

    const originStorageMap = new Map<string, Map<string, string>>();
    const getOriginStore = (origin: string) => {
      let store = originStorageMap.get(origin);
      if (!store) {
        store = new Map<string, string>();
        originStorageMap.set(origin, store);
      }
      return store;
    };

    function ThemeProbe() {
      const { mode, resolvedTheme } = useTheme();
      return React.createElement('span', {
        'data-probe': `${mode}:${resolvedTheme}`,
      });
    }

    const runBootstrapAndMount = ({
      origin,
      bridge,
      prefersDark = false,
      scriptSource = headScript,
    }: {
      origin: string;
      bridge?: DesktopThemeBridge;
      prefersDark?: boolean;
      scriptSource?: string;
    }) => {
      const store = getOriginStore(origin);
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      let themeColor = '#ffffff';
      const fakeStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      };
      const fakeDoc = {
        querySelector: (selector: string) =>
          selector === 'meta[name="theme-color"]'
            ? {
                setAttribute: (_k: string, v: string) => {
                  themeColor = v;
                },
              }
            : null,
        documentElement: {
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          classList: {
            toggle: (cls: string, force?: boolean) => {
              if (force) classes.add(cls);
              else classes.delete(cls);
              return Boolean(force);
            },
          },
          style: { colorScheme: '' },
        },
      };
      const fakeWindow = {
        fieldnotesDesktop: bridge,
        localStorage: fakeStorage,
        matchMedia: () => ({ matches: prefersDark }),
      };

      vm.runInNewContext(scriptSource, {
        window: fakeWindow,
        document: fakeDoc,
      });

      const prevWindow = (globalThis as { window?: unknown }).window;
      const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
      let storedMode: ThemeMode;
      let providerHtml: string;
      try {
        (globalThis as { window?: unknown }).window = fakeWindow;
        storedMode = readStoredThemeMode();
        providerHtml = renderToStaticMarkup(
          React.createElement(ThemeProvider, {
            children: React.createElement(ThemeProbe),
          }),
        );
      } finally {
        if (hadWindow) {
          (globalThis as { window?: unknown }).window = prevWindow;
        } else {
          delete (globalThis as { window?: unknown }).window;
        }
      }

      return {
        dataTheme: attrs.get('data-theme'),
        dataThemeMode: attrs.get('data-theme-mode'),
        hasDarkClass: classes.has('dark'),
        colorScheme: fakeDoc.documentElement.style.colorScheme,
        themeColor,
        storedInLocalStorage: store.get(THEME_STORAGE_KEY),
        storedMode,
        providerHtml,
      };
    };

    let mainPersistedMode: ThemeMode = 'light';
    const port1 = 'http://127.0.0.1:41001';
    const port2 = 'http://127.0.0.1:42002';

    // 1. Initial load in Light
    const initialLoad = runBootstrapAndMount({
      origin: port1,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(initialLoad.dataTheme, 'light');
    assert.equal(initialLoad.dataThemeMode, 'light');
    assert.equal(initialLoad.hasDarkClass, false);
    assert.equal(initialLoad.colorScheme, 'light');
    assert.equal(initialLoad.themeColor, '#ffffff');
    assert.equal(initialLoad.storedMode, 'light');
    assert.match(initialLoad.providerHtml, /data-probe="light:light"/);

    // 2. Toggle Light -> Dark and simulate reload() (even if a stale initialThemeMode='light' were lingering)
    mainPersistedMode = 'dark';
    const afterReload = runBootstrapAndMount({
      origin: port1,
      bridge: {
        isDesktop: true,
        initialThemeMode: 'light',
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(afterReload.dataTheme, 'dark');
    assert.equal(afterReload.dataThemeMode, 'dark');
    assert.equal(afterReload.hasDarkClass, true);
    assert.equal(afterReload.colorScheme, 'dark');
    assert.equal(afterReload.themeColor, '#0f1115');
    assert.equal(afterReload.storedInLocalStorage, 'dark');
    assert.equal(afterReload.storedMode, 'dark');
    assert.match(afterReload.providerHtml, /data-probe="dark:dark"/);

    // 3. Simulate reloadIgnoringCache() by re-reading index.html fresh and re-executing
    const freshIndexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    const freshScript = freshIndexHtml.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/i)?.[1];
    assert.ok(freshScript);
    const afterReloadNoCache = runBootstrapAndMount({
      origin: port1,
      scriptSource: freshScript,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(afterReloadNoCache.dataTheme, 'dark');
    assert.equal(afterReloadNoCache.dataThemeMode, 'dark');
    assert.equal(afterReloadNoCache.hasDarkClass, true);
    assert.equal(afterReloadNoCache.themeColor, '#0f1115');
    assert.equal(afterReloadNoCache.storedMode, 'dark');
    assert.match(afterReloadNoCache.providerHtml, /data-probe="dark:dark"/);

    // 4. Same-port restart (port1) & cross-port restart (port2 with empty localStorage)
    const samePortRestart = runBootstrapAndMount({
      origin: port1,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(samePortRestart.dataTheme, 'dark');
    assert.equal(samePortRestart.storedMode, 'dark');
    assert.match(samePortRestart.providerHtml, /data-probe="dark:dark"/);

    assert.equal(getOriginStore(port2).size, 0);
    const crossPortRestart = runBootstrapAndMount({
      origin: port2,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(crossPortRestart.dataTheme, 'dark');
    assert.equal(crossPortRestart.dataThemeMode, 'dark');
    assert.equal(crossPortRestart.storedInLocalStorage, 'dark');
    assert.equal(crossPortRestart.storedMode, 'dark');
    assert.match(crossPortRestart.providerHtml, /data-probe="dark:dark"/);

    // 5. 3-state cycling across reloads: dark -> system (OS dark & OS light) -> light -> dark
    mainPersistedMode = 'system';
    const systemOsDark = runBootstrapAndMount({
      origin: port1,
      prefersDark: true,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(systemOsDark.dataTheme, 'dark');
    assert.equal(systemOsDark.dataThemeMode, 'system');
    assert.equal(systemOsDark.storedMode, 'system');
    assert.match(systemOsDark.providerHtml, /data-probe="system:dark"/);

    const systemOsLight = runBootstrapAndMount({
      origin: port1,
      prefersDark: false,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(systemOsLight.dataTheme, 'light');
    assert.equal(systemOsLight.dataThemeMode, 'system');
    assert.match(systemOsLight.providerHtml, /data-probe="system:light"/);

    mainPersistedMode = 'light';
    const cycleLight = runBootstrapAndMount({
      origin: port1,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(cycleLight.dataTheme, 'light');
    assert.equal(cycleLight.dataThemeMode, 'light');
    assert.match(cycleLight.providerHtml, /data-probe="light:light"/);

    mainPersistedMode = 'dark';
    const cycleDark = runBootstrapAndMount({
      origin: port1,
      bridge: {
        isDesktop: true,
        initialThemeMode: mainPersistedMode,
        getThemeModeSync: () => mainPersistedMode,
      },
    });
    assert.equal(cycleDark.dataTheme, 'dark');
    assert.equal(cycleDark.dataThemeMode, 'dark');
    assert.match(cycleDark.providerHtml, /data-probe="dark:dark"/);

    // 6. Non-Electron browser fallback continues reading localStorage + prefers-color-scheme
    const browserOrigin = 'http://localhost:5173';
    getOriginStore(browserOrigin).set(THEME_STORAGE_KEY, 'dark');
    const webDark = runBootstrapAndMount({ origin: browserOrigin, bridge: undefined });
    assert.equal(webDark.dataTheme, 'dark');
    assert.equal(webDark.dataThemeMode, 'dark');
    assert.match(webDark.providerHtml, /data-probe="dark:dark"/);

    const freshBrowserOrigin = 'http://localhost:5174';
    const webSystemDefault = runBootstrapAndMount({
      origin: freshBrowserOrigin,
      bridge: undefined,
      prefersDark: true,
    });
    assert.equal(webSystemDefault.dataTheme, 'dark');
    assert.equal(webSystemDefault.dataThemeMode, 'system');
    assert.match(webSystemDefault.providerHtml, /data-probe="system:dark"/);
  });
});
