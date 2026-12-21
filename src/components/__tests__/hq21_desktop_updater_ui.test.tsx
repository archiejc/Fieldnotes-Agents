import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelOnboardingStatus } from '../../domain/apiTypes';
import {
  DesktopUpdaterProvider,
  clampPercent,
  formatByteSize,
  formatVersionTag,
  getDesktopUpdaterBridge,
  resolveMenuRequestTransition,
  sanitizePlainReleaseNotes,
  shouldShowTopBarUpdateButton,
  useDesktopUpdater,
  type DesktopUpdateState,
  type DesktopUpdaterBridge,
} from '../../domain/desktopUpdater';
import { LocaleProvider, type AppLocale } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import { DesktopUpdateModal } from '../DesktopUpdateModal';
import { SidekickModelSetupCard } from '../SidekickModelSetupCard';
import { TopBarControls } from '../TopBarControls';

const noop = () => {};

function makeUpdateState(overrides?: Partial<DesktopUpdateState>): DesktopUpdateState {
  return {
    status: 'idle',
    currentVersion: '0.1.5',
    availableVersion: null,
    releaseDate: '2026-12-20T00:00:00.000Z',
    releaseNotes: null,
    releaseUrl: 'https://github.com/archiejc/Fieldnotes-Agents/releases',
    dismissedVersion: null,
    progress: null,
    lastCheckedAt: null,
    errorMessage: null,
    errorSource: null,
    isPackaged: true,
    menuRequestId: 0,
    ...overrides,
  };
}

function makeModelStatus(): ModelOnboardingStatus {
  return {
    configured: false,
    allSlotsConfigured: false,
    activeCliHarnessId: null,
    slots: {
      multimodal_ingest: { slot: 'multimodal_ingest', providerId: null, providerKind: null, providerLabel: null, modelId: null, configured: false, bindingMode: 'auto' },
      fast_extract: { slot: 'fast_extract', providerId: null, providerKind: null, providerLabel: null, modelId: null, configured: false, bindingMode: 'auto' },
      deep_reasoning: { slot: 'deep_reasoning', providerId: null, providerKind: null, providerLabel: null, modelId: null, configured: false, bindingMode: 'auto' },
      embedding: { slot: 'embedding', providerId: 'local:deterministic', providerKind: 'local_deterministic', providerLabel: 'Local Semantic Search', modelId: 'deterministic-hash-768', configured: true, bindingMode: 'auto', isVirtualFallback: true },
    },
    providers: [],
    codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: 'Not checked', eligibleSlots: ['fast_extract', 'deep_reasoning'], loginHint: 'codex login' },
    envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
    complianceNotice: { headline: 'Google Official Endpoint Notes', summary: 'Use official endpoints', prohibitedChannelWarning: 'Warning', recommendedChannels: ['Google AI Studio API Key'] },
  };
}

function renderWithProviders(
  el: React.ReactElement,
  opts?: {
    locale?: AppLocale;
    bridge?: DesktopUpdaterBridge | null;
    initialState?: DesktopUpdateState | null;
    initialModalOpen?: boolean;
    withUpdaterProvider?: boolean;
  },
): string {
  const locale = opts?.locale ?? 'zh';
  const inner = opts?.withUpdaterProvider === false
    ? el
    : React.createElement(DesktopUpdaterProvider, {
        bridge: opts?.bridge ?? null,
        initialState: opts?.initialState ?? null,
        initialModalOpen: opts?.initialModalOpen ?? false,
        children: el,
      });

  return renderToStaticMarkup(
    React.createElement(ThemeProvider, {
      initialMode: 'light',
      initialSystemDark: false,
      children: React.createElement(LocaleProvider, {
        locale,
        setLocale: noop,
        children: inner,
      }),
    }),
  );
}

function makeTopBarElement(locale: AppLocale) {
  return React.createElement(TopBarControls, {
    locale,
    onToggleLocale: noop,
    modelConfigured: false,
    modelStatus: makeModelStatus(),
    onOpenModelSetup: noop,
    langTestId: 'lang-btn',
    settingsTestId: 'settings-btn',
    settingsDotTestId: 'settings-dot',
  });
}

describe('FieldNotes #21 — Desktop Auto-Updater Domain & UI', () => {
  it('1. pure helpers enforce bridge contract, top-bar visibility rules, note sanitization, formatting, and menuRequestId transitions', () => {
    // getDesktopUpdaterBridge
    assert.equal(getDesktopUpdaterBridge(null), null);
    assert.equal(getDesktopUpdaterBridge({}), null);
    assert.equal(getDesktopUpdaterBridge({ fieldnotesDesktop: {} }), null);
    assert.equal(getDesktopUpdaterBridge({ fieldnotesDesktop: { updater: { getState: async () => makeUpdateState() } } }), null);
    const validBridge: DesktopUpdaterBridge = {
      getState: async () => makeUpdateState(),
      checkForUpdates: async () => makeUpdateState(),
      downloadUpdate: async () => makeUpdateState(),
      quitAndInstall: async () => ({ ok: true }),
      dismissVersion: async () => makeUpdateState(),
      openReleasePage: async () => ({ ok: true }),
      onStateChange: () => noop,
    };
    assert.equal(getDesktopUpdaterBridge({ fieldnotesDesktop: { updater: validBridge } }), validBridge);

    // shouldShowTopBarUpdateButton
    assert.equal(shouldShowTopBarUpdateButton(null), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'idle' })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'unsupported' })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'checking' })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'not-available' })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'error', availableVersion: '0.2.0' })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'available', availableVersion: null })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'available', availableVersion: '0.2.0', dismissedVersion: '0.2.0' })), false);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'available', availableVersion: '0.2.0', dismissedVersion: '0.1.9' })), true);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'available', availableVersion: '0.2.0' })), true);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'downloading', availableVersion: '0.2.0' })), true);
    assert.equal(shouldShowTopBarUpdateButton(makeUpdateState({ status: 'downloaded', availableVersion: '0.2.0' })), true);

    // sanitizePlainReleaseNotes
    const dirtyNotes = `
      <style>body{color:purple}</style>
      <script>alert("xss")</script>
      <!-- hidden comment -->
      <h3>What's New</h3>
      <ul>
        <li>Faster &amp; safer sync</li>
        <li>Fixed &lt;angle&gt; brackets &quot;bug&quot; &#39;ok&#39;</li>
      </ul>
      <p>Enjoy FieldNotes&nbsp;0.2.0!</p>
    `;
    const cleanNotes = sanitizePlainReleaseNotes(dirtyNotes);
    assert.equal(cleanNotes.includes('<script'), false);
    assert.equal(cleanNotes.includes('<style'), false);
    assert.equal(cleanNotes.includes('alert('), false);
    assert.equal(cleanNotes.includes('color:purple'), false);
    assert.equal(cleanNotes.includes('hidden comment'), false);
    assert.match(cleanNotes, /What's New/);
    assert.match(cleanNotes, /• Faster & safer sync/);
    assert.match(cleanNotes, /• Fixed <angle> brackets "bug" 'ok'/);
    assert.match(cleanNotes, /Enjoy FieldNotes 0\.2\.0!/);
    assert.equal(sanitizePlainReleaseNotes(null), '');

    // clampPercent, formatByteSize, formatVersionTag
    assert.equal(clampPercent(-5), 0);
    assert.equal(clampPercent(42.6), 43);
    assert.equal(clampPercent(150), 100);
    assert.equal(clampPercent(Number.NaN), 0);
    assert.equal(formatByteSize(0), '0 B');
    assert.equal(formatByteSize(512), '512 B');
    assert.equal(formatByteSize(512 * 1024), '512 KB');
    assert.equal(formatByteSize(Math.round(38.4 * 1024 * 1024)), '38.4 MB');
    assert.equal(formatVersionTag('0.1.5'), 'v0.1.5');
    assert.equal(formatVersionTag('v0.2.0'), 'v0.2.0');
    assert.equal(formatVersionTag(null), '');

    // menuRequestId transition logic
    assert.deepEqual(resolveMenuRequestTransition(0, 0), { nextLastId: 0, shouldOpenModal: false });
    assert.deepEqual(resolveMenuRequestTransition(0, 1), { nextLastId: 1, shouldOpenModal: true });
    assert.deepEqual(resolveMenuRequestTransition(1, 1), { nextLastId: 1, shouldOpenModal: false });
    assert.deepEqual(resolveMenuRequestTransition(1, 0), { nextLastId: 1, shouldOpenModal: false });
    assert.deepEqual(resolveMenuRequestTransition(1, 2), { nextLastId: 2, shouldOpenModal: true });
    assert.deepEqual(resolveMenuRequestTransition(2, undefined), { nextLastId: 2, shouldOpenModal: false });
  });

  it('2. Web mode renders ZERO updater DOM and useDesktopUpdater falls back safely outside provider', () => {
    let outsideAvailable = true;
    function Probe() {
      const u = useDesktopUpdater();
      outsideAvailable = u.isAvailable;
      return React.createElement('span', null, u.isAvailable ? 'yes' : 'no');
    }
    const probeHtml = renderToStaticMarkup(React.createElement(Probe));
    assert.equal(outsideAvailable, false);
    assert.equal(probeHtml, '<span>no</span>');

    for (const withUpdaterProvider of [false, true]) {
      const topBarHtml = renderWithProviders(makeTopBarElement('zh'), { withUpdaterProvider });
      assert.equal(topBarHtml.includes('data-testid="topbar-update-btn"'), false);

      const settingsHtml = renderWithProviders(
        React.createElement(SidekickModelSetupCard, { modelStatus: makeModelStatus() }),
        { withUpdaterProvider },
      );
      assert.equal(settingsHtml.includes('data-testid="desktop-updater-settings-footer"'), false);

      const modalHtml = renderWithProviders(
        React.createElement(DesktopUpdateModal, { locale: 'zh' }),
        { withUpdaterProvider, initialModalOpen: true },
      );
      assert.equal(modalHtml, '');
    }
  });

  it('3. TopBarControls shows compact cobalt button strictly for actionable non-dismissed states in ZH & EN', () => {
    const hiddenStates: DesktopUpdateState[] = [
      makeUpdateState({ status: 'idle' }),
      makeUpdateState({ status: 'unsupported' }),
      makeUpdateState({ status: 'checking' }),
      makeUpdateState({ status: 'not-available' }),
      makeUpdateState({ status: 'error', errorMessage: 'offline' }),
      makeUpdateState({ status: 'available', availableVersion: '0.2.0', dismissedVersion: '0.2.0' }),
    ];

    for (const st of hiddenStates) {
      const html = renderWithProviders(makeTopBarElement('en'), { initialState: st });
      assert.equal(html.includes('data-testid="topbar-update-btn"'), false, `expected hidden for status=${st.status}`);
    }

    const cases: Array<{ st: DesktopUpdateState; locale: AppLocale; expected: string }> = [
      { st: makeUpdateState({ status: 'available', availableVersion: '0.2.0' }), locale: 'zh', expected: '更新 v0.2.0' },
      { st: makeUpdateState({ status: 'available', availableVersion: '0.2.0' }), locale: 'en', expected: 'Update v0.2.0' },
      { st: makeUpdateState({ status: 'downloading', availableVersion: '0.2.0', progress: { percent: 42.3, transferred: 1024, total: 2400, bytesPerSecond: 100 } }), locale: 'zh', expected: '下载中 42%' },
      { st: makeUpdateState({ status: 'downloading', availableVersion: '0.2.0', progress: { percent: 42.3, transferred: 1024, total: 2400, bytesPerSecond: 100 } }), locale: 'en', expected: 'Downloading 42%' },
      { st: makeUpdateState({ status: 'downloaded', availableVersion: '0.2.0' }), locale: 'zh', expected: '重启更新' },
      { st: makeUpdateState({ status: 'downloaded', availableVersion: '0.2.0' }), locale: 'en', expected: 'Restart to update' },
    ];

    for (const c of cases) {
      const html = renderWithProviders(makeTopBarElement(c.locale), { initialState: c.st });
      assert.match(html, /data-testid="topbar-update-btn"/);
      assert.ok(html.includes(`data-update-status="${c.st.status}"`));
      assert.ok(html.includes(c.expected), `expected "${c.expected}" in ${html}`);
      assert.match(html, /bg-\[var\(--accent-tint\)\]/);
      assert.match(html, /tabular-nums/);
      assert.equal(html.includes('font-mono'), false);
    }
  });

  it('4. SidekickModelSetupCard renders quiet desktop version footer in ZH & EN without jargon', () => {
    const statuses: Array<{ st: DesktopUpdateState; zhBtn: string; enBtn: string }> = [
      { st: makeUpdateState({ status: 'idle' }), zhBtn: '检查更新', enBtn: 'Check for updates' },
      { st: makeUpdateState({ status: 'unsupported' }), zhBtn: '检查更新', enBtn: 'Check for updates' },
      { st: makeUpdateState({ status: 'checking' }), zhBtn: '检查更新', enBtn: 'Check for updates' },
      { st: makeUpdateState({ status: 'not-available' }), zhBtn: '检查更新', enBtn: 'Check for updates' },
      { st: makeUpdateState({ status: 'error', errorMessage: 'timeout' }), zhBtn: '检查更新', enBtn: 'Check for updates' },
      { st: makeUpdateState({ status: 'available', availableVersion: '0.2.0' }), zhBtn: '查看更新', enBtn: 'View update' },
      { st: makeUpdateState({ status: 'downloading', availableVersion: '0.2.0', progress: { percent: 55, transferred: 100, total: 200, bytesPerSecond: 10 } }), zhBtn: '查看更新', enBtn: 'View update' },
      { st: makeUpdateState({ status: 'downloaded', availableVersion: '0.2.0' }), zhBtn: '查看更新', enBtn: 'View update' },
    ];

    for (const row of statuses) {
      for (const locale of ['zh', 'en'] as const) {
        const html = renderWithProviders(
          React.createElement(SidekickModelSetupCard, { modelStatus: makeModelStatus() }),
          { locale, initialState: row.st },
        );
        assert.match(html, /data-testid="desktop-updater-settings-footer"/);
        assert.match(html, /data-testid="desktop-updater-settings-status"/);
        assert.match(html, /data-testid="desktop-updater-settings-check-btn"/);
        assert.ok(html.includes('FieldNotes v0.1.5'));
        assert.ok(html.includes(locale === 'en' ? row.enBtn : row.zhBtn));

        const visible = html.replace(/<[^>]+>/g, ' ');
        assert.equal(/\bslots?\b/i.test(visible), false);
        assert.equal(/槽位/.test(visible), false);
        assert.equal(html.includes('font-mono'), false);
      }
    }
  });

  it('5. DesktopUpdateModal covers all states in ZH & EN with plain-text notes, progress, error, and single primary CTA', () => {
    const closedHtml = renderWithProviders(
      React.createElement(DesktopUpdateModal, { locale: 'en' }),
      { initialState: makeUpdateState({ status: 'available', availableVersion: '0.2.0' }), initialModalOpen: false },
    );
    assert.equal(closedHtml, '');

    // available
    for (const locale of ['zh', 'en'] as const) {
      const html = renderWithProviders(React.createElement(DesktopUpdateModal, { locale }), {
        locale,
        initialModalOpen: true,
        initialState: makeUpdateState({
          status: 'available',
          availableVersion: '0.2.0',
          releaseNotes: '<script>alert(1)</script><p>Improved sync reliability</p>',
        }),
      });
      assert.match(html, /data-testid="desktop-update-modal"/);
      assert.match(html, /role="dialog"/);
      assert.match(html, /aria-modal="true"/);
      assert.match(html, /data-testid="desktop-update-version-compare"/);
      assert.ok(html.includes('v0.1.5'));
      assert.ok(html.includes('v0.2.0'));
      assert.match(html, /data-testid="desktop-update-release-notes"/);
      assert.ok(html.includes('Improved sync reliability'));
      assert.equal(html.includes('alert(1)'), false);
      assert.ok(html.includes(locale === 'en' ? 'Download update' : '下载更新'));
      assert.ok(html.includes(locale === 'en' ? 'Skip this version' : '跳过此版本'));
      assert.ok(html.includes(locale === 'en' ? 'Remind me later' : '稍后提醒'));
      assert.ok(html.includes(locale === 'en' ? 'View release page' : '查看发布页'));
      assert.equal((html.match(/bg-\[var\(--accent\)\]/g) ?? []).length, 1);
    }

    // downloading
    const dlHtml = renderWithProviders(React.createElement(DesktopUpdateModal, { locale: 'en' }), {
      locale: 'en',
      initialModalOpen: true,
      initialState: makeUpdateState({
        status: 'downloading',
        availableVersion: '0.2.0',
        progress: {
          percent: 42.7,
          transferred: Math.round(38.4 * 1024 * 1024),
          total: Math.round(90 * 1024 * 1024),
          bytesPerSecond: Math.round(2.5 * 1024 * 1024),
        },
      }),
    });
    assert.match(dlHtml, /data-testid="desktop-update-progress"/);
    assert.ok(dlHtml.includes('43% downloaded'));
    assert.ok(dlHtml.includes('38.4 MB / 90.0 MB'));
    assert.ok(dlHtml.includes('2.5 MB/s'));
    assert.ok(dlHtml.includes('Continue in background'));
    assert.match(dlHtml, /disabled=""/);
    assert.match(dlHtml, /disabled:bg-\[var\(--disabled-bg\)\]/);

    // downloaded
    const readyHtml = renderWithProviders(React.createElement(DesktopUpdateModal, { locale: 'zh' }), {
      locale: 'zh',
      initialModalOpen: true,
      initialState: makeUpdateState({ status: 'downloaded', availableVersion: '0.2.0' }),
    });
    assert.ok(readyHtml.includes('重启并安装'));
    assert.ok(readyHtml.includes('稍后提醒'));

    // checking
    const checkingHtml = renderWithProviders(React.createElement(DesktopUpdateModal, { locale: 'en' }), {
      locale: 'en',
      initialModalOpen: true,
      initialState: makeUpdateState({ status: 'checking' }),
    });
    assert.ok(checkingHtml.includes('Checking…'));

    // not-available & idle
    for (const status of ['not-available', 'idle'] as const) {
      const html = renderWithProviders(React.createElement(DesktopUpdateModal, { locale: 'en' }), {
        locale: 'en',
        initialModalOpen: true,
        initialState: makeUpdateState({ status }),
      });
      assert.ok(html.includes('Check again'));
      assert.ok(html.includes('View release page'));
    }

    // error
    const errHtml = renderWithProviders(React.createElement(DesktopUpdateModal, { locale: 'zh' }), {
      locale: 'zh',
      initialModalOpen: true,
      initialState: makeUpdateState({ status: 'error', errorMessage: 'Network unreachable' }),
    });
    assert.match(errHtml, /data-testid="desktop-update-error"/);
    assert.ok(errHtml.includes('Network unreachable'));
    assert.ok(errHtml.includes('重试'));
    assert.ok(errHtml.includes('查看发布页'));

    // unsupported
    const unsupHtml = renderWithProviders(React.createElement(DesktopUpdateModal, { locale: 'en' }), {
      locale: 'en',
      initialModalOpen: true,
      initialState: makeUpdateState({ status: 'unsupported', isPackaged: false }),
    });
    assert.match(unsupHtml, /data-testid="desktop-update-unsupported"/);
    assert.ok(unsupHtml.includes('View release page'));
  });

  it('6. source-level DESIGN.md guardrails: zero purple, zero font-mono, zero backdrop-filter, zero rounded-full, zero external fonts', () => {
    const files = [
      'src/domain/desktopUpdater.ts',
      'src/components/DesktopUpdateModal.tsx',
      'src/components/TopBarControls.tsx',
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.doesNotMatch(src, /\b(?:indigo|violet|purple)-\d{2,3}\b/, `${rel}: purple tailwind class`);
      assert.doesNotMatch(src, /\bfont-mono\b/, `${rel}: font-mono`);
      assert.doesNotMatch(src, /backdrop-(?:filter|blur)/i, `${rel}: backdrop-filter`);
      assert.doesNotMatch(src, /\brounded-full\b/, `${rel}: rounded-full`);
      assert.doesNotMatch(src, /dangerouslySetInnerHTML/, `${rel}: dangerouslySetInnerHTML`);
      assert.doesNotMatch(src, /fonts\.googleapis\.com|fonts\.gstatic\.com/i, `${rel}: external font url`);
      assert.doesNotMatch(src, /disabled:opacity-(?!100\b)\d+/, `${rel}: low disabled opacity`);
      assert.doesNotMatch(src, /text-\[var\(--(?:success|danger|tension)\)\]/, `${rel}: non-text semantic token`);
    }
  });
});
