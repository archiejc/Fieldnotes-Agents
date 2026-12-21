import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelOnboardingStatus } from '../../domain/apiTypes';
import {
  DesktopUpdaterProvider,
  clampPercent,
  formatByteSize,
  formatVersionTag,
  getDesktopUpdaterBridge,
  resolveMenuRequestTransition,
  resolveUpdateErrorRecoveryMode,
  sanitizePlainReleaseNotes,
  shouldShowTopBarUpdateButton,
  useDesktopUpdater,
  type DesktopQuitAndInstallResult,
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

  it('7. resolveUpdateErrorRecoveryMode classifies relaunch, retry_install, retry_check, and none accurately', () => {
    assert.equal(resolveUpdateErrorRecoveryMode(null), 'none');
    assert.equal(resolveUpdateErrorRecoveryMode(undefined), 'none');
    assert.equal(resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'idle' })), 'none');
    assert.equal(resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'downloaded', errorPhase: 'install', canRelaunchApp: true })), 'none');
    assert.equal(resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'available' })), 'none');

    // Async/sync native install error after backend stopped -> relaunch
    assert.equal(
      resolveUpdateErrorRecoveryMode(
        makeUpdateState({ status: 'error', errorPhase: 'install', canRelaunchApp: true }),
      ),
      'relaunch',
    );
    // Install error when backend was NOT stopped -> cannot claim relaunch, falls back to retry_check
    assert.equal(
      resolveUpdateErrorRecoveryMode(
        makeUpdateState({ status: 'error', errorPhase: 'install', canRelaunchApp: false }),
      ),
      'retry_check',
    );
    // Shutdown error before native install -> retry_install
    assert.equal(
      resolveUpdateErrorRecoveryMode(
        makeUpdateState({ status: 'error', errorPhase: 'shutdown', canRelaunchApp: false }),
      ),
      'retry_install',
    );
    assert.equal(
      resolveUpdateErrorRecoveryMode(
        makeUpdateState({ status: 'error', errorPhase: 'shutdown' }),
      ),
      'retry_install',
    );
    // Check / download / null errorPhase -> retry_check
    assert.equal(
      resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'error', errorPhase: 'check' })),
      'retry_check',
    );
    assert.equal(
      resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'error', errorPhase: 'download' })),
      'retry_check',
    );
    assert.equal(
      resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'error', errorPhase: null })),
      'retry_check',
    );
    assert.equal(
      resolveUpdateErrorRecoveryMode(makeUpdateState({ status: 'error' })),
      'retry_check',
    );
  });

  it('8. DesktopUpdateModal renders bilingual recovery UI for async install failure & shutdown failure with single primary CTA', () => {
    // Async install failure (relaunch)
    for (const locale of ['zh', 'en'] as const) {
      const html = renderWithProviders(React.createElement(DesktopUpdateModal, { locale }), {
        locale,
        initialModalOpen: true,
        initialState: makeUpdateState({
          status: 'error',
          errorSource: 'manual',
          errorPhase: 'install',
          canRelaunchApp: true,
          errorMessage: 'Cannot update while running on a read-only volume',
        }),
      });
      assert.match(html, /data-testid="desktop-update-error"/);
      assert.ok(html.includes('Cannot update while running on a read-only volume'));
      assert.ok(html.includes(locale === 'en' ? 'Update install failed' : '安装未能完成'));
      assert.ok(
        html.includes(
          locale === 'en'
            ? 'The local service has already stopped.'
            : '本地服务已停止',
        ),
      );
      assert.match(html, /data-testid="desktop-update-relaunch-btn"/);
      assert.ok(html.includes(locale === 'en' ? 'Relaunch FieldNotes' : '重启原应用'));
      assert.match(html, /data-testid="desktop-update-release-page-btn"/);
      assert.ok(html.includes(locale === 'en' ? 'View release page' : '查看发布页'));
      assert.match(html, /data-testid="desktop-update-close-btn"/);
      assert.match(html, /data-testid="desktop-update-footer-close-btn"/);
      assert.equal(html.includes('disabled=""'), false, 'close & relaunch buttons must be enabled');
      assert.equal((html.match(/bg-\[var\(--accent\)\]/g) ?? []).length, 1);
      assert.equal(html.includes('font-mono'), false);
    }

    // Shutdown failure (retry_install)
    for (const locale of ['zh', 'en'] as const) {
      const html = renderWithProviders(React.createElement(DesktopUpdateModal, { locale }), {
        locale,
        initialModalOpen: true,
        initialState: makeUpdateState({
          status: 'error',
          errorSource: 'manual',
          errorPhase: 'shutdown',
          canRelaunchApp: false,
          errorMessage: 'Database close timed out',
        }),
      });
      assert.match(html, /data-testid="desktop-update-error"/);
      assert.ok(html.includes('Database close timed out'));
      assert.ok(html.includes(locale === 'en' ? 'Could not stop local service' : '未能安全关闭本地服务'));
      assert.match(html, /data-testid="desktop-update-retry-install-btn"/);
      assert.ok(html.includes(locale === 'en' ? 'Retry install' : '重试安装'));
      assert.match(html, /data-testid="desktop-update-release-page-btn"/);
      assert.ok(html.includes(locale === 'en' ? 'View release page' : '查看发布页'));
      assert.equal(html.includes('disabled=""'), false, 'close & retry install buttons must be enabled');
      assert.equal((html.match(/bg-\[var\(--accent\)\]/g) ?? []).length, 1);
    }
  });

  it('9. SidekickModelSetupCard footer surfaces install/shutdown error recovery copy cleanly in ZH & EN', () => {
    const cases: Array<{
      state: DesktopUpdateState;
      zhStatus: string;
      enStatus: string;
      zhBtn: string;
      enBtn: string;
    }> = [
      {
        state: makeUpdateState({
          status: 'error',
          errorSource: 'manual',
          errorPhase: 'install',
          canRelaunchApp: true,
          errorMessage: 'read-only volume',
        }),
        zhStatus: '安装失败，需重启原应用',
        enStatus: 'Install failed — relaunch required',
        zhBtn: '查看恢复选项',
        enBtn: 'Recovery options',
      },
      {
        state: makeUpdateState({
          status: 'error',
          errorSource: 'manual',
          errorPhase: 'shutdown',
          canRelaunchApp: false,
          errorMessage: 'db locked',
        }),
        zhStatus: '关闭本地服务失败，未安装',
        enStatus: 'Service stop failed — not installed',
        zhBtn: '查看详情',
        enBtn: 'View details',
      },
    ];

    for (const c of cases) {
      for (const locale of ['zh', 'en'] as const) {
        const html = renderWithProviders(
          React.createElement(SidekickModelSetupCard, { modelStatus: makeModelStatus() }),
          { locale, initialState: c.state },
        );
        assert.match(html, /data-testid="desktop-updater-settings-footer"/);
        assert.match(html, /text-\[var\(--danger-text\)\]/);
        assert.ok(html.includes(locale === 'en' ? c.enStatus : c.zhStatus));
        assert.ok(html.includes(locale === 'en' ? c.enBtn : c.zhBtn));
        const visible = html.replace(/<[^>]+>/g, ' ');
        assert.equal(/\bslots?\b/i.test(visible), false);
        assert.equal(/槽位/.test(visible), false);
        assert.equal(html.includes('font-mono'), false);
      }
    }
  });

  it('10. Live async recovery: error push after quitAndInstall({ ok: true }) clears installing, enables controls, avoids checkForUpdates, and Relaunch calls quitAndInstall()', async () => {
    await withMiniDomEnvironment(async (container) => {
      let currentState = makeUpdateState({
        status: 'downloaded',
        availableVersion: '0.2.0',
      });
      const listeners = new Set<(state: DesktopUpdateState) => void>();
      const pushState = (next: DesktopUpdateState) => {
        currentState = next;
        for (const fn of listeners) fn(next);
      };

      let checkCalls = 0;
      let quitAndInstallCalls = 0;
      let nextQuitResult: DesktopQuitAndInstallResult = { ok: true };

      const bridge: DesktopUpdaterBridge = {
        getState: async () => currentState,
        checkForUpdates: async () => {
          checkCalls += 1;
          return currentState;
        },
        downloadUpdate: async () => currentState,
        quitAndInstall: async () => {
          quitAndInstallCalls += 1;
          return nextQuitResult;
        },
        dismissVersion: async () => currentState,
        openReleasePage: async () => ({ ok: true }),
        onStateChange: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          root.render(
            React.createElement(ThemeProvider, {
              initialMode: 'light',
              initialSystemDark: false,
              children: React.createElement(LocaleProvider, {
                locale: 'en',
                setLocale: noop,
                children: React.createElement(DesktopUpdaterProvider, {
                  bridge,
                  initialState: currentState,
                  initialModalOpen: true,
                  children: React.createElement(
                    React.Fragment,
                    null,
                    React.createElement(SidekickModelSetupCard, { modelStatus: makeModelStatus() }),
                    React.createElement(DesktopUpdateModal, { locale: 'en' }),
                  ),
                }),
              }),
            }),
          );
        });

        // 1. User clicks Restart & install -> bridge.quitAndInstall resolves { ok: true } -> installing=true
        const installBtn = mountDiv.querySelector('[data-testid="desktop-update-install-btn"]');
        assert.ok(installBtn);
        await act(async () => {
          installBtn.click();
        });
        assert.equal(quitAndInstallCalls, 1);

        const closeBtnInstalling = mountDiv.querySelector('[data-testid="desktop-update-close-btn"]');
        const installBtnInstalling = mountDiv.querySelector('[data-testid="desktop-update-install-btn"]');
        assert.equal(closeBtnInstalling?.disabled, true);
        assert.equal(installBtnInstalling?.disabled, true);
        assert.ok(installBtnInstalling?.textContent.includes('Restarting…'));

        // 2. Async native install error pushed via onStateChange -> installing MUST reset to false
        await act(async () => {
          pushState(
            makeUpdateState({
              status: 'error',
              errorSource: 'manual',
              errorPhase: 'install',
              canRelaunchApp: true,
              errorMessage: 'Cannot update while running on a read-only volume',
            }),
          );
        });

        assert.ok(mountDiv.querySelector('[data-testid="desktop-update-modal"]'), 'modal stays open');
        assert.ok(
          mountDiv.querySelector('[data-testid="desktop-update-error"]')?.textContent.includes('read-only volume'),
        );
        const closeTop = mountDiv.querySelector('[data-testid="desktop-update-close-btn"]');
        const closeFooter = mountDiv.querySelector('[data-testid="desktop-update-footer-close-btn"]');
        const relaunchBtn = mountDiv.querySelector('[data-testid="desktop-update-relaunch-btn"]');
        assert.equal(closeTop?.disabled, false, 'top-right close button must be enabled');
        assert.equal(closeFooter?.disabled, false, 'footer close button must be enabled');
        assert.ok(relaunchBtn, 'relaunch button must be rendered');
        assert.equal(relaunchBtn.disabled, false, 'relaunch button must be enabled');
        assert.ok(relaunchBtn.textContent.includes('Relaunch FieldNotes'));

        // 3. Settings footer button opens modal ONLY — MUST NOT call checkForUpdates()
        const settingsBtn = mountDiv.querySelector('[data-testid="desktop-updater-settings-check-btn"]');
        assert.ok(settingsBtn);
        assert.ok(settingsBtn.textContent.includes('Recovery options'));
        await act(async () => {
          closeFooter!.click();
        });
        assert.equal(mountDiv.querySelector('[data-testid="desktop-update-modal"]'), null, 'modal closed');
        await act(async () => {
          settingsBtn.click();
        });
        assert.ok(mountDiv.querySelector('[data-testid="desktop-update-modal"]'), 'modal reopened');
        assert.equal(checkCalls, 0, 'must NOT trigger checkForUpdates when backend stopped');

        // 4. Clicking Relaunch FieldNotes invokes bridge.quitAndInstall() a 2nd time
        nextQuitResult = { ok: true, action: 'relaunch' };
        const relaunchBtnAgain = mountDiv.querySelector('[data-testid="desktop-update-relaunch-btn"]');
        assert.ok(relaunchBtnAgain);
        await act(async () => {
          relaunchBtnAgain.click();
        });
        assert.equal(quitAndInstallCalls, 2);

        // 5. Shutdown failure push clears installing, and rejected quitAndInstall({ ok: false }) resets installing immediately
        await act(async () => {
          pushState(
            makeUpdateState({
              status: 'error',
              errorSource: 'manual',
              errorPhase: 'shutdown',
              canRelaunchApp: false,
              errorMessage: 'Database close failed',
            }),
          );
        });
        const retryInstallBtn = mountDiv.querySelector('[data-testid="desktop-update-retry-install-btn"]');
        assert.ok(retryInstallBtn);
        assert.equal(retryInstallBtn.disabled, false);
        assert.ok(retryInstallBtn.textContent.includes('Retry install'));

        nextQuitResult = { ok: false, reason: 'shutdown_failed' };
        await act(async () => {
          retryInstallBtn.click();
        });
        assert.equal(quitAndInstallCalls, 3);
        const retryInstallBtnAfterFail = mountDiv.querySelector('[data-testid="desktop-update-retry-install-btn"]');
        assert.equal(retryInstallBtnAfterFail?.disabled, false, 'installing must reset when quitAndInstall returns ok: false');
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// Minimal DOM shim for live React 19 provider + modal recovery tests (zero external deps).
function matchesMiniSelector(el: MiniElement, sel: string): boolean {
  const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
  if (attrMatch) return el.getAttribute(attrMatch[1]!) === attrMatch[2];
  if (sel.startsWith('.')) return el.classes.has(sel.slice(1));
  if (sel.startsWith('#')) return el.getAttribute('id') === sel.slice(1);
  return el.tagName === sel.toUpperCase();
}

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: unknown = null;
  currentTarget: unknown = null;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {}
}

class MiniNode {
  nodeType: number;
  ownerDocument: MiniDocument;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  private listeners = new Map<string, Set<(ev: MiniEvent) => void>>();

  constructor(nodeType: number, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }
  get nodeName(): string {
    return '#node';
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    if (child.nodeType === 11) {
      for (const n of [...child.childNodes]) this.appendChild(n);
      return child;
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    if (child.nodeType === 11) {
      for (const n of [...child.childNodes]) this.insertBefore(n, ref);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(type: string, fn: (ev: MiniEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: MiniEvent): boolean {
    ev.target = this;
    let cur: MiniNode | null = this;
    while (cur) {
      ev.currentTarget = cur;
      const set = cur.listeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(data: string, doc: MiniDocument) {
    super(3, doc);
    this.data = data;
  }
  override get nodeName(): string {
    return '#text';
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v ?? '');
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v ?? '');
  }
}

class MiniComment extends MiniNode {
  data: string;
  constructor(data: string, doc: MiniDocument) {
    super(8, doc);
    this.data = data;
  }
  override get nodeName(): string {
    return '#comment';
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  attrs = new Map<string, string>();
  classes = new Set<string>();
  style: Record<string, string> = {};
  disabled = false;
  selected = false;
  type = '';
  name = '';
  _value = '';
  _checked = false;

  classList = {
    add: (...tokens: string[]) => tokens.forEach((t) => this.classes.add(t)),
    remove: (...tokens: string[]) => tokens.forEach((t) => this.classes.delete(t)),
    toggle: (token: string, force?: boolean) => {
      const next = force !== undefined ? Boolean(force) : !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
    contains: (token: string) => this.classes.has(token),
  };

  constructor(tag: string, doc: MiniDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
  }
  override get nodeName(): string {
    return this.tagName;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'disabled') this.disabled = true;
    if (k === 'type') this.type = String(v);
    if (k === 'name') this.name = String(v);
    if (k === 'value') this._value = String(v);
    if (k === 'class') this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'class') this.classes.clear();
  }
  getAttribute(k: string): string | null {
    if (k === 'disabled') return this.disabled ? '' : null;
    if (k === 'type' && this.type) return this.type;
    if (k === 'name' && this.name) return this.name;
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.getAttribute(k) !== null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c as { textContent?: string }).textContent ?? '').join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '' && v != null) this.appendChild(new MiniText(String(v), this.ownerDocument));
  }
  querySelectorAll(sel: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (n: MiniNode) => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (matchesMiniSelector(c, sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): MiniElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  scrollIntoView() {}
}

class MiniInputElement extends MiniElement {
  get value(): string {
    if (this.tagName === 'SELECT') {
      const selectedOpt = this.querySelectorAll('option').find((o) => o.selected);
      if (selectedOpt) {
        return selectedOpt.getAttribute('value') ?? selectedOpt._value ?? selectedOpt.textContent;
      }
    }
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
    if (this.tagName === 'SELECT') {
      for (const opt of this.querySelectorAll('option')) {
        opt.selected = (opt.getAttribute('value') ?? opt._value) === this._value;
      }
    }
  }
  get options(): MiniElement[] {
    return this.querySelectorAll('option');
  }
  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  body: MiniElement;
  head: MiniElement;
  activeElement: unknown = null;
  defaultView: unknown = null;
  HTMLIFrameElement = MiniIFrameElement;

  constructor() {
    super(9, null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.childNodes.push(this.documentElement);
  }
  override get nodeName(): string {
    return '#document';
  }
  createElement(tag: string): MiniElement {
    const lower = tag.toLowerCase();
    return lower === 'input' || lower === 'textarea' || lower === 'select' || lower === 'option'
      ? new MiniInputElement(tag, this)
      : new MiniElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(t: string): MiniText {
    return new MiniText(t, this);
  }
  createComment(t: string): MiniComment {
    return new MiniComment(t, this);
  }
  createDocumentFragment(): MiniNode {
    return new MiniNode(11, this);
  }
  querySelector(sel: string): MiniElement | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): MiniElement[] {
    return this.documentElement.querySelectorAll(sel);
  }
}

async function withMiniDomEnvironment(fn: (container: MiniElement) => Promise<void>): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLIFrameElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'Node',
    'Element',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const prev = new Map<string, { existed: boolean; value: unknown }>();
  for (const k of keys) {
    prev.set(k, { existed: Object.prototype.hasOwnProperty.call(g, k), value: g[k] });
  }

  const doc = new MiniDocument();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: (ts: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    HTMLElement: MiniElement,
    HTMLInputElement: MiniInputElement,
    HTMLIFrameElement: MiniIFrameElement,
    HTMLSelectElement: MiniInputElement,
    HTMLTextAreaElement: MiniInputElement,
    Node: MiniNode,
    Element: MiniElement,
    Event: MiniEvent,
  };
  doc.defaultView = win;
  Object.assign(g, {
    window: win,
    document: doc,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniInputElement,
    HTMLIFrameElement: MiniIFrameElement,
    HTMLSelectElement: MiniInputElement,
    HTMLTextAreaElement: MiniInputElement,
    Node: MiniNode,
    Element: MiniElement,
    Event: MiniEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  try {
    await fn(container);
  } finally {
    for (const [k, entry] of prev.entries()) {
      if (entry.existed) g[k] = entry.value;
      else delete g[k];
    }
  }
}
