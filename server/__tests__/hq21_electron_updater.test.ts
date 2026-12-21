import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDesktopBackendController } from '../desktop/desktopLifecycle';

const req = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();
const securityPolicy = req(path.join(REPO_ROOT, 'electron', 'securityPolicy.cjs'));
const updaterMod = req(path.join(REPO_ROOT, 'electron', 'updater.cjs'));

const {
  RELEASE_PAGE_BASE_URL,
  validateReleasePageUrl,
} = securityPolicy;

const {
  createDesktopUpdater,
  sanitizeReleaseNotes,
  buildReleaseUrlForVersion,
  INITIAL_CHECK_DELAY_MS,
  PERIODIC_CHECK_INTERVAL_MS,
} = updaterMod;

class MockAutoUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  checkCalls = 0;
  downloadCalls = 0;
  quitAndInstallCalls: Array<[boolean, boolean]> = [];
  onCheckImpl: (() => Promise<unknown>) | null = null;
  onDownloadImpl: (() => Promise<unknown>) | null = null;
  onQuitAndInstallImpl: ((isSilent: boolean, isForceRunAfter: boolean) => void) | null = null;

  checkForUpdates() {
    this.checkCalls += 1;
    return this.onCheckImpl ? this.onCheckImpl() : Promise.resolve(null);
  }

  downloadUpdate() {
    this.downloadCalls += 1;
    return this.onDownloadImpl ? this.onDownloadImpl() : Promise.resolve(null);
  }

  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean) {
    this.quitAndInstallCalls.push([isSilent, isForceRunAfter]);
    if (this.onQuitAndInstallImpl) {
      this.onQuitAndInstallImpl(isSilent, isForceRunAfter);
    }
  }
}

interface FakeTimer {
  id: number;
  kind: 'timeout' | 'interval';
  delay: number;
  fn: () => void;
  unrefCount: number;
  cleared: boolean;
}

function createFakeTimers() {
  let nextId = 1;
  const timers: FakeTimer[] = [];
  const makeHandle = (record: FakeTimer) => ({
    __id: record.id,
    unref() {
      record.unrefCount += 1;
      return this;
    },
  });
  return {
    timers,
    setTimeoutFn(fn: () => void, delay: number) {
      const record: FakeTimer = {
        id: nextId++,
        kind: 'timeout',
        delay,
        fn,
        unrefCount: 0,
        cleared: false,
      };
      timers.push(record);
      return makeHandle(record);
    },
    clearTimeoutFn(handle: { __id?: number } | null) {
      const rec = timers.find((t) => t.id === handle?.__id);
      if (rec) rec.cleared = true;
    },
    setIntervalFn(fn: () => void, delay: number) {
      const record: FakeTimer = {
        id: nextId++,
        kind: 'interval',
        delay,
        fn,
        unrefCount: 0,
        cleared: false,
      };
      timers.push(record);
      return makeHandle(record);
    },
    clearIntervalFn(handle: { __id?: number } | null) {
      const rec = timers.find((t) => t.id === handle?.__id);
      if (rec) rec.cleared = true;
    },
  };
}

function makeTempDir(prefix = 'fn-hq21-agy-electron-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('hq#21 — FieldNotes Desktop Auto-Updater (Electron Main / Preload / SecurityPolicy)', () => {
  it('1. drives full packaged state machine transitions, timers (5s + 4h with unref), coalescing, and dev-mode unsupported behavior', async () => {
    assert.equal(INITIAL_CHECK_DELAY_MS, 5000);
    assert.equal(PERIODIC_CHECK_INTERVAL_MS, 4 * 60 * 60 * 1000);

    // Dev mode: no timers scheduled, manual check -> unsupported without invoking autoUpdater
    const devTimers = createFakeTimers();
    let devLoaderCalls = 0;
    const devUpdater = createDesktopUpdater({
      currentVersion: '0.1.5',
      isPackaged: false,
      loadAutoUpdater: () => {
        devLoaderCalls += 1;
        return new MockAutoUpdater();
      },
      ...devTimers,
    });
    devUpdater.start();
    assert.equal(devTimers.timers.length, 0, 'Dev mode must schedule zero timers');
    const silentDev = await devUpdater.checkForUpdates({ manual: false });
    assert.equal(silentDev.status, 'idle');
    assert.equal(devLoaderCalls, 0);

    const manualDev = await devUpdater.checkForUpdates({ manual: true });
    assert.equal(manualDev.status, 'unsupported');
    assert.equal(manualDev.errorMessage, null);
    assert.equal(manualDev.errorSource, null);
    assert.equal(manualDev.isPackaged, false);
    assert.equal(devLoaderCalls, 0);
    devUpdater.dispose();

    // Packaged mode: timers scheduled with .unref(), cleared on dispose(), full state machine
    const timers = createFakeTimers();
    const mock = new MockAutoUpdater();
    const states: string[] = [];
    const fixedNow = () => new Date('2026-12-21T09:00:00.000Z');

    const updater = createDesktopUpdater({
      currentVersion: '0.1.5',
      isPackaged: true,
      loadAutoUpdater: () => mock,
      onStateChange: (s: { status: string }) => states.push(s.status),
      now: fixedNow,
      ...timers,
    });

    updater.start();
    assert.equal(timers.timers.length, 2);
    assert.equal(timers.timers[0]?.kind, 'timeout');
    assert.equal(timers.timers[0]?.delay, 5000);
    assert.equal(timers.timers[0]?.unrefCount, 1);
    assert.equal(timers.timers[1]?.kind, 'interval');
    assert.equal(timers.timers[1]?.delay, 4 * 60 * 60 * 1000);
    assert.equal(timers.timers[1]?.unrefCount, 1);

    // Concurrent check coalescing + not-available
    let resolveCheck!: () => void;
    mock.onCheckImpl = () =>
      new Promise<void>((resolve) => {
        resolveCheck = () => {
          mock.emit('update-not-available', { version: '0.1.5' });
          resolve();
        };
      });
    const p1 = updater.checkForUpdates({ manual: true });
    const p2 = updater.checkForUpdates({ manual: true });
    assert.equal(updater.getState().status, 'checking');
    assert.equal(mock.checkCalls, 1);
    resolveCheck();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 'not-available');
    assert.equal(r2.status, 'not-available');
    assert.equal(r1.lastCheckedAt, '2026-12-21T09:00:00.000Z');

    // Available -> downloading (progress clamped) -> downloaded
    mock.onCheckImpl = async () => {
      mock.emit('update-available', {
        version: '0.2.0',
        releaseDate: '2026-12-20T12:00:00Z',
        releaseNotes: '<p>Bug fixes &amp; speedups</p>',
      });
    };
    const avail = await updater.checkForUpdates({ manual: true });
    assert.equal(avail.status, 'available');
    assert.equal(avail.availableVersion, '0.2.0');
    assert.equal(avail.releaseDate, '2026-12-20T12:00:00.000Z');
    assert.equal(avail.releaseNotes, 'Bug fixes & speedups');
    assert.equal(avail.releaseUrl, `${RELEASE_PAGE_BASE_URL}/tag/v0.2.0`);

    let resolveDownload!: () => void;
    mock.onDownloadImpl = () =>
      new Promise<void>((resolve) => {
        resolveDownload = resolve;
      });
    const d1 = updater.downloadUpdate();
    const d2 = updater.downloadUpdate();
    assert.equal(mock.downloadCalls, 1, 'Concurrent download calls must coalesce');
    assert.equal(updater.getState().status, 'downloading');

    // Background check while downloading must NOT clobber downloading state
    await updater.checkForUpdates({ manual: false });
    assert.equal(updater.getState().status, 'downloading');
    assert.equal(mock.checkCalls, 2);

    mock.emit('download-progress', {
      percent: 142.5,
      transferred: -5,
      total: 1000,
      bytesPerSecond: -10,
    });
    assert.deepEqual(updater.getState().progress, {
      percent: 100,
      transferred: 0,
      total: 1000,
      bytesPerSecond: 0,
    });

    mock.emit('download-progress', {
      percent: 50,
      transferred: 500,
      total: 1000,
      bytesPerSecond: 250,
    });
    assert.deepEqual(updater.getState().progress, {
      percent: 50,
      transferred: 500,
      total: 1000,
      bytesPerSecond: 250,
    });

    mock.emit('update-downloaded', { version: '0.2.0' });
    resolveDownload();
    await Promise.all([d1, d2]);
    assert.equal(updater.getState().status, 'downloaded');
    assert.deepEqual(updater.getState().progress, {
      percent: 100,
      transferred: 1000,
      total: 1000,
      bytesPerSecond: 0,
    });

    // Background check while downloaded must NOT clobber downloaded state
    mock.emit('update-not-available', { version: '0.1.5' });
    assert.equal(updater.getState().status, 'downloaded');

    assert.ok(states.includes('checking'));
    assert.ok(states.includes('not-available'));
    assert.ok(states.includes('available'));
    assert.ok(states.includes('downloading'));
    assert.ok(states.includes('downloaded'));

    updater.dispose();
    assert.equal(timers.timers[0]?.cleared, true);
    assert.equal(timers.timers[1]?.cleared, true);
    assert.equal(mock.listenerCount('update-available'), 0);
    assert.equal(mock.listenerCount('download-progress'), 0);
    assert.equal(mock.listenerCount('update-downloaded'), 0);
  });

  it('2. strictly forces autoDownload=false, autoInstallOnAppQuit=false, and allowPrerelease=false', async () => {
    const mock = new MockAutoUpdater();
    assert.equal(mock.autoDownload, true);
    assert.equal(mock.autoInstallOnAppQuit, true);
    assert.equal(mock.allowPrerelease, true);

    const updater = createDesktopUpdater({
      currentVersion: '0.1.5',
      isPackaged: true,
      loadAutoUpdater: () => mock,
    });
    await updater.checkForUpdates({ manual: true });
    assert.equal(mock.autoDownload, false);
    assert.equal(mock.autoInstallOnAppQuit, false);
    assert.equal(mock.allowPrerelease, false);
    updater.dispose();
  });

  it('3. keeps status non-error on silent auto check failure and surfaces bounded error on manual check failure', async () => {
    const mock = new MockAutoUpdater();
    const updater = createDesktopUpdater({
      currentVersion: '0.1.5',
      isPackaged: true,
      loadAutoUpdater: () => mock,
    });

    const longErr = new Error(
      `Network timeout Bearer secret_token_12345 ${'x'.repeat(300)}\n    at fakeStack (/app/foo.js:1:1)`,
    );
    mock.onCheckImpl = async () => {
      mock.emit('error', longErr);
      throw longErr;
    };

    // Auto failure MUST keep idle status and store bounded sanitized diagnostic
    const autoState = await updater.checkForUpdates({ manual: false });
    assert.equal(autoState.status, 'idle');
    assert.equal(autoState.errorSource, 'auto');
    assert.ok(autoState.errorMessage && autoState.errorMessage.length <= 240);
    assert.equal(autoState.errorMessage.includes('secret_token_12345'), false);
    assert.equal(autoState.errorMessage.includes('at fakeStack'), false);
    assert.equal(autoState.releaseUrl, RELEASE_PAGE_BASE_URL);

    // Manual failure MUST set status='error' with errorSource='manual'
    const manualState = await updater.checkForUpdates({ manual: true });
    assert.equal(manualState.status, 'error');
    assert.equal(manualState.errorSource, 'manual');
    assert.ok(manualState.errorMessage && manualState.errorMessage.length <= 240);
    assert.equal(manualState.errorMessage.includes('secret_token_12345'), false);
    assert.equal(manualState.releaseUrl, RELEASE_PAGE_BASE_URL);

    updater.dispose();
  });

  it('4. sanitizes HTML/script release notes to bounded plain text and builds safe release tag URLs', () => {
    const dirty = `
      <style>body{display:none}</style>
      <script>alert("xss")</script>
      <scr<script>ipt>evil()</script>
      <h2>What&#39;s New</h2>
      <ul>
        <li>Added <b>auto-updater</b> &amp; safe restart</li>
        <li>Fixed &lt;webview&gt; &quot;escape&quot; handling</li>
      </ul>
      <iframe src="https://evil.example"></iframe>
    `;
    const clean = sanitizeReleaseNotes(dirty);
    assert.ok(clean);
    assert.equal(/<script|<style|<iframe|alert\("xss"\)|evil\(\)/i.test(clean), false);
    assert.match(clean, /What's New/);
    assert.match(clean, /- Added auto-updater & safe restart/);
    assert.match(clean, /- Fixed <webview> "escape" handling/);

    const arrayNotes = sanitizeReleaseNotes([
      { version: '0.2.0', note: '<p>Line 1</p>' },
      { version: '0.2.1', note: '<p>Line 2</p>' },
    ]);
    assert.equal(arrayNotes, 'Line 1\n\nLine 2');

    const huge = sanitizeReleaseNotes(`<p>${'A'.repeat(5000)}</p>`);
    assert.ok(huge && huge.length <= 2000);

    assert.equal(sanitizeReleaseNotes('<script>only()</script>'), null);
    assert.equal(sanitizeReleaseNotes(null), null);

    assert.equal(buildReleaseUrlForVersion('0.2.0'), `${RELEASE_PAGE_BASE_URL}/tag/v0.2.0`);
    assert.equal(buildReleaseUrlForVersion('v0.2.0-rc.1'), `${RELEASE_PAGE_BASE_URL}/tag/v0.2.0-rc.1`);
    assert.equal(buildReleaseUrlForVersion('../evil'), RELEASE_PAGE_BASE_URL);
    assert.equal(buildReleaseUrlForVersion('0.2.0/evil'), RELEASE_PAGE_BASE_URL);
  });

  it('5. gates quitAndInstall on downloaded, is idempotent, and stops backend + sets isShuttingDown BEFORE calling autoUpdater.quitAndInstall(false, true)', async () => {
    const tmpDir = makeTempDir();
    try {
      const mock = new MockAutoUpdater();
      const events: string[] = [];
      let stopBackendCount = 0;

      const updater = createDesktopUpdater({
        currentVersion: '0.1.5',
        isPackaged: true,
        loadAutoUpdater: () => mock,
        stopBackendBeforeQuit: async () => {
          stopBackendCount += 1;
          events.push('stop:start');
          await new Promise((r) => setTimeout(r, 15));
          events.push('stop:end');
        },
      });

      // Rejected before downloaded
      const early = await updater.quitAndInstall();
      assert.deepEqual(early, { ok: false, reason: 'not_downloaded' });
      assert.equal(stopBackendCount, 0);
      assert.equal(mock.quitAndInstallCalls.length, 0);

      // Drive to downloaded
      mock.onCheckImpl = async () => {
        mock.emit('update-available', { version: '0.2.0' });
      };
      await updater.checkForUpdates({ manual: true });
      mock.onDownloadImpl = async () => {
        mock.emit('update-downloaded', { version: '0.2.0' });
      };
      await updater.downloadUpdate();

      mock.onQuitAndInstallImpl = (isSilent, isForceRunAfter) => {
        events.push(`install:${isSilent}:${isForceRunAfter}`);
      };

      const [res1, res2] = await Promise.all([
        updater.quitAndInstall(),
        updater.quitAndInstall(),
      ]);
      assert.deepEqual(res1, { ok: true });
      assert.deepEqual(res2, { ok: true, reason: 'already_installing' });
      assert.equal(stopBackendCount, 1);
      assert.deepEqual(mock.quitAndInstallCalls, [[false, true]]);
      assert.deepEqual(events, ['stop:start', 'stop:end', 'install:false:true']);

      // Integration test against real electron/main.cjs verifying before-quit does NOT preventDefault after stopBackendBeforeQuit()
      const fakeAppRoot = path.join(tmpDir, 'app');
      fs.mkdirSync(path.join(fakeAppRoot, 'dist-cli'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeAppRoot, 'dist-cli', 'desktop-runtime.mjs'),
        `
        export async function createDesktopBackendController() {
          return {
            getOrigin: () => 'http://127.0.0.1:43123',
            async stop() {
              if (globalThis.__HQ21_FAIL_STOP__) throw new Error('flush failed');
              globalThis.__HQ21_EVENTS__.push('backend:stop:start');
              await new Promise((r) => setTimeout(r, 15));
              globalThis.__HQ21_EVENTS__.push('backend:stop:end');
            },
          };
        }
        `,
        'utf8',
      );

      const script = `
        const assert = require('node:assert/strict');
        const { EventEmitter } = require('node:events');
        const path = require('node:path');
        const Module = require('node:module');
        const mainPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'main.cjs');
        const appRoot = ${JSON.stringify(fakeAppRoot)};
        const userDataDir = ${JSON.stringify(tmpDir)};

        globalThis.__HQ21_EVENTS__ = [];
        const appEmitter = new EventEmitter();
        let readyResolve;
        const whenReadyPromise = new Promise((r) => { readyResolve = r; });
        let quitCount = 0;

        class MockBrowserWindow {
          constructor() {
            this.webContents = {
              on() {},
              setWindowOpenHandler() {},
              send() {},
              isDestroyed: () => false,
            };
          }
          once() {}
          on() {}
          show() {}
          focus() {}
          isMinimized() { return false; }
          isDestroyed() { return false; }
          setBackgroundColor() {}
          loadURL() { return Promise.resolve(); }
          static getAllWindows() { return []; }
        }

        const mockAutoUpdater = new EventEmitter();
        mockAutoUpdater.checkForUpdates = async () => {
          mockAutoUpdater.emit('update-available', { version: '0.2.0' });
        };
        mockAutoUpdater.downloadUpdate = async () => {
          mockAutoUpdater.emit('update-downloaded', { version: '0.2.0' });
        };
        mockAutoUpdater.quitAndInstall = (isSilent, isForceRunAfter) => {
          globalThis.__HQ21_EVENTS__.push('autoUpdater:quitAndInstall:' + isSilent + ':' + isForceRunAfter);
          const ev = { prevented: false, preventDefault() { this.prevented = true; } };
          appEmitter.emit('before-quit', ev);
          assert.equal(ev.prevented, false, 'before-quit MUST NOT call preventDefault during quitAndInstall');
          globalThis.__HQ21_EVENTS__.push('before-quit:allowed');
        };

        const mockElectron = {
          app: {
            name: 'FieldNotes',
            isPackaged: true,
            getVersion: () => '0.1.5',
            getLocale: () => 'en-US',
            getPath: () => userDataDir,
            getAppPath: () => appRoot,
            requestSingleInstanceLock: () => true,
            on: (ev, fn) => appEmitter.on(ev, fn),
            once: (ev, fn) => appEmitter.once(ev, fn),
            whenReady: () => whenReadyPromise,
            quit: () => { quitCount += 1; },
          },
          BrowserWindow: MockBrowserWindow,
          dialog: { showErrorBox(title, msg) { throw new Error(title + ': ' + msg); } },
          ipcMain: { handle() {}, on() {} },
          Menu: {
            buildFromTemplate: (tpl) => tpl,
            setApplicationMenu() {},
          },
          nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on() {} },
          safeStorage: { isEncryptionAvailable: () => false },
          shell: { openExternal: async () => {} },
        };

        const origLoad = Module._load;
        Module._load = function(request) {
          if (request === 'electron') return mockElectron;
          if (request === 'electron-updater') return { autoUpdater: mockAutoUpdater };
          return origLoad.apply(this, arguments);
        };

        (async () => {
          const mainMod = require(mainPath);
          readyResolve();
          // Let bootDesktopApp finish
          await new Promise((r) => setTimeout(r, 40));

          const updater = mainMod.getOrCreateUpdaterController();
          await updater.checkForUpdates({ manual: true });
          await updater.downloadUpdate();
          globalThis.__HQ21_FAIL_STOP__ = true;
          assert.equal((await updater.quitAndInstall()).ok, false);
          assert.deepEqual(globalThis.__HQ21_EVENTS__, []);
          globalThis.__HQ21_FAIL_STOP__ = false;
          await updater.checkForUpdates({ manual: true });
          await updater.downloadUpdate();
          const installing = updater.quitAndInstall();
          const secondQuit = { prevented: false, preventDefault() { this.prevented = true; } };
          appEmitter.emit('before-quit', secondQuit);
          assert.equal(secondQuit.prevented, true);
          const res = await installing;
          assert.deepEqual(res, { ok: true });
          assert.deepEqual(globalThis.__HQ21_EVENTS__, [
            'backend:stop:start',
            'backend:stop:end',
            'autoUpdater:quitAndInstall:false:true',
            'before-quit:allowed',
          ]);
          assert.equal(quitCount, 0);
          updater.dispose();
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;
      execFileSync(process.execPath, ['-e', script], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. merges userData/ui-preferences.json atomically so themeMode and dismissedVersion coexist with 0o600 permissions', () => {
    const tmpDir = makeTempDir();
    try {
      const script = `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const Module = require('node:module');
        const mainPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'main.cjs');
        const userDataDir = ${JSON.stringify(tmpDir)};

        const mockElectron = {
          app: {
            getPath: () => userDataDir,
            getAppPath: () => ${JSON.stringify(REPO_ROOT)},
            isPackaged: false,
            requestSingleInstanceLock: () => true,
            on() {},
            whenReady: () => new Promise(() => {}),
            quit() {},
          },
          BrowserWindow: class { static getAllWindows() { return []; } },
          dialog: { showErrorBox() {} },
          ipcMain: { handle() {}, on() {} },
          nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on() {} },
          safeStorage: { isEncryptionAvailable: () => false },
          shell: { openExternal: async () => {} },
        };

        const origLoad = Module._load;
        Module._load = function(request) {
          if (request === 'electron') return mockElectron;
          return origLoad.apply(this, arguments);
        };

        const mainMod = require(mainPath);
        const prefsPath = mainMod.getUiPreferencesPath();

        // Write themeMode then dismissedVersion
        mainMod.writePersistedThemeModeSync('dark');
        mainMod.writePersistedDismissedVersionSync('0.2.0');
        assert.equal(mainMod.readPersistedThemeModeSync(), 'dark');
        assert.equal(mainMod.readPersistedDismissedVersionSync(), '0.2.0');
        assert.equal(fs.statSync(prefsPath).mode & 0o777, 0o600);

        // Update themeMode -> dismissedVersion MUST survive
        mainMod.writePersistedThemeModeSync('light');
        assert.equal(mainMod.readPersistedThemeModeSync(), 'light');
        assert.equal(mainMod.readPersistedDismissedVersionSync(), '0.2.0');
        assert.equal(fs.statSync(prefsPath).mode & 0o777, 0o600);

        // Clear dismissedVersion -> themeMode MUST survive
        mainMod.writePersistedDismissedVersionSync(null);
        assert.equal(mainMod.readPersistedThemeModeSync(), 'light');
        assert.equal(mainMod.readPersistedDismissedVersionSync(), null);
        assert.equal(fs.statSync(prefsPath).mode & 0o777, 0o600);

        // Unknown extra keys are preserved across patches
        mainMod.writeUiPreferencesPatchSync({ extraKey: 'keep-me' });
        mainMod.writePersistedDismissedVersionSync('0.3.0');
        const rawJson = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
        assert.equal(rawJson.themeMode, 'light');
        assert.equal(rawJson.dismissedVersion, '0.3.0');
        assert.equal(rawJson.extraKey, 'keep-me');
      `;
      execFileSync(process.execPath, ['-e', script], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('7. enforces strict validateReleasePageUrl allowlist and rejects invalid URLs in openReleasePage without calling shell.openExternal', async () => {
    const allowed = [
      'https://github.com/archiejc/Fieldnotes-Agents/releases',
      'https://github.com/archiejc/Fieldnotes-Agents/releases/',
      'https://github.com/archiejc/Fieldnotes-Agents/releases/tag/v0.2.0',
      'https://GITHUB.COM/archiejc/Fieldnotes-Agents/releases/tag/v0.2.0',
      'https://github.com/archiejc/Fieldnotes-Agents/releases/download/v0.2.0/FieldNotes.dmg',
    ];
    for (const url of allowed) {
      const res = validateReleasePageUrl(url);
      assert.equal(res.ok, true, `Expected allowed URL: ${url}`);
      assert.ok(res.normalizedUrl?.startsWith('https://github.com/archiejc/Fieldnotes-Agents/releases'));
    }

    const rejected = [
      'http://github.com/archiejc/Fieldnotes-Agents/releases',
      'https://github.com/archiejc/Fieldnotes-Agents/releases-evil',
      'https://github.com/archiejc/Fieldnotes-Agents',
      'https://evil.com/archiejc/Fieldnotes-Agents/releases',
      'https://user:pass@github.com/archiejc/Fieldnotes-Agents/releases',
      'https://github.com:443/archiejc/Fieldnotes-Agents/releases',
      'https://github.com:8443/archiejc/Fieldnotes-Agents/releases',
      'https://github.com/archiejc/Fieldnotes-Agents/releases/../../other',
      'https://github.com/archiejc/Fieldnotes-Agents/releases/%2e%2e/other',
      'https://github.com/archiejc/Fieldnotes-Agents/releases\\..\\other',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'https://github.com/archiejc/Fieldnotes-Agents/releases\n',
      '',
    ];
    for (const url of rejected) {
      const res = validateReleasePageUrl(url);
      assert.equal(res.ok, false, `Expected rejected URL: ${JSON.stringify(url)}`);
      assert.equal(res.normalizedUrl, null);
    }

    const opened: string[] = [];
    const updater = createDesktopUpdater({
      currentVersion: '0.1.5',
      isPackaged: true,
      shell: {
        openExternal: async (u: string) => {
          opened.push(u);
        },
      },
    });

    const bad = await updater.openReleasePage('https://evil.com/archiejc/Fieldnotes-Agents/releases');
    assert.equal(bad.ok, false);
    assert.equal(opened.length, 0);

    const badTraversal = await updater.openReleasePage(
      'https://github.com/archiejc/Fieldnotes-Agents/releases/../../other',
    );
    assert.equal(badTraversal.ok, false);
    assert.equal(opened.length, 0);

    const fallback = await updater.openReleasePage();
    assert.deepEqual(fallback, { ok: true, url: RELEASE_PAGE_BASE_URL });
    assert.deepEqual(opened, [RELEASE_PAGE_BASE_URL]);

    const specific = await updater.openReleasePage(
      'https://github.com/archiejc/Fieldnotes-Agents/releases/tag/v0.2.0',
    );
    assert.deepEqual(specific, {
      ok: true,
      url: 'https://github.com/archiejc/Fieldnotes-Agents/releases/tag/v0.2.0',
    });
    assert.equal(opened.length, 2);
  });

  it('8. exposes frozen preload updater bridge with strictly 7 methods, zero Node APIs, and idempotent onStateChange unsubscribe', () => {
    const script = `
      const assert = require('node:assert/strict');
      const { EventEmitter } = require('node:events');
      const path = require('node:path');
      const Module = require('node:module');
      const preloadPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'preload.cjs');

      const ipcEmitter = new EventEmitter();
      const invoked = [];
      let exposed;

      const mockElectron = {
        contextBridge: { exposeInMainWorld: (_k, v) => { exposed = v; } },
        ipcRenderer: {
          sendSync: () => 'light',
          invoke: (ch, ...args) => {
            invoked.push([ch, ...args]);
            return Promise.resolve({ ok: true });
          },
          on: (ch, fn) => ipcEmitter.on(ch, fn),
          removeListener: (ch, fn) => ipcEmitter.removeListener(ch, fn),
        },
      };

      const origLoad = Module._load;
      Module._load = function(request) {
        if (request === 'electron') return mockElectron;
        return origLoad.apply(this, arguments);
      };

      require(preloadPath);

      assert.equal(Object.isFrozen(exposed), true);
      assert.equal(Object.isFrozen(exposed.updater), true);
      const keys = Object.keys(exposed.updater).sort();
      assert.deepEqual(keys, [
        'checkForUpdates',
        'dismissVersion',
        'downloadUpdate',
        'getState',
        'onStateChange',
        'openReleasePage',
        'quitAndInstall',
      ]);

      for (const forbidden of ['require', 'process', 'fs', 'Buffer', 'ipcRenderer', 'send', 'sendSync', 'on']) {
        assert.equal(forbidden in exposed, false, 'Forbidden key leaked on bridge: ' + forbidden);
        assert.equal(forbidden in exposed.updater, false, 'Forbidden key leaked on updater: ' + forbidden);
      }

      // No listener registered at module load
      assert.equal(ipcEmitter.listenerCount('fieldnotes:updater:state-changed'), 0);

      // Argument validation
      (async () => {
        await assert.rejects(() => exposed.updater.dismissVersion(123));
        await assert.rejects(() => exposed.updater.openReleasePage(456));
        assert.throws(() => exposed.updater.onStateChange('not-a-fn'));

        // onStateChange receives updates and unsubscribe is idempotent
        const received = [];
        const unsub = exposed.updater.onStateChange((s) => received.push(s));
        assert.equal(ipcEmitter.listenerCount('fieldnotes:updater:state-changed'), 1);
        ipcEmitter.emit('fieldnotes:updater:state-changed', {}, { status: 'available' });
        assert.deepEqual(received, [{ status: 'available' }]);
        unsub();
        unsub();
        assert.equal(ipcEmitter.listenerCount('fieldnotes:updater:state-changed'), 0);
        ipcEmitter.emit('fieldnotes:updater:state-changed', {}, { status: 'downloaded' });
        assert.equal(received.length, 1);

        // Verify IPC channel wiring
        await exposed.updater.getState();
        await exposed.updater.checkForUpdates();
        await exposed.updater.downloadUpdate();
        await exposed.updater.quitAndInstall();
        await exposed.updater.dismissVersion('0.2.0');
        await exposed.updater.dismissVersion(null);
        await exposed.updater.openReleasePage('https://github.com/archiejc/Fieldnotes-Agents/releases');
        assert.deepEqual(invoked.map((x) => x[0]), [
          'fieldnotes:updater:get-state',
          'fieldnotes:updater:check',
          'fieldnotes:updater:download',
          'fieldnotes:updater:quit-and-install',
          'fieldnotes:updater:dismiss-version',
          'fieldnotes:updater:dismiss-version',
          'fieldnotes:updater:open-release-page',
        ]);
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;
    execFileSync(process.execPath, ['-e', script], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  });

  it('9. builds darwin & win32/linux application menus with Check for Updates…, preserves standard roles, and menu click focuses window + increments menuRequestId', () => {
    const tmpDir = makeTempDir();
    try {
      const script = `
        const assert = require('node:assert/strict');
        const path = require('node:path');
        const Module = require('node:module');
        const mainPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'main.cjs');
        const userDataDir = ${JSON.stringify(tmpDir)};

        let focusCount = 0;
        let showCount = 0;
        const sentMessages = [];
        class MockBrowserWindow {
          constructor() {
            this.webContents = {
              on() {},
              setWindowOpenHandler() {},
              send: (ch, payload) => sentMessages.push([ch, payload]),
              isDestroyed: () => false,
            };
          }
          once() {}
          on() {}
          show() { showCount += 1; }
          focus() { focusCount += 1; }
          isMinimized() { return false; }
          isDestroyed() { return false; }
          setBackgroundColor() {}
          loadURL() { return Promise.resolve(); }
          static getAllWindows() { return windows; }
        }
        const windows = [];

        const mockElectron = {
          app: {
            name: 'FieldNotes',
            isPackaged: false,
            getVersion: () => '0.1.5',
            getLocale: () => 'zh-CN',
            getPath: () => userDataDir,
            getAppPath: () => ${JSON.stringify(REPO_ROOT)},
            requestSingleInstanceLock: () => true,
            on() {},
            whenReady: () => new Promise(() => {}),
            quit() {},
          },
          BrowserWindow: MockBrowserWindow,
          dialog: { showErrorBox() {} },
          ipcMain: { handle() {}, on() {} },
          Menu: {
            builtTemplate: null,
            buildFromTemplate(tpl) { this.builtTemplate = tpl; return tpl; },
            setApplicationMenu() {},
          },
          nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on() {} },
          safeStorage: { isEncryptionAvailable: () => false },
          shell: { openExternal: async () => {} },
        };

        const origLoad = Module._load;
        Module._load = function(request) {
          if (request === 'electron') return mockElectron;
          return origLoad.apply(this, arguments);
        };

        const mainMod = require(mainPath);

        // macOS template
        let macClicked = 0;
        const macTpl = mainMod.buildApplicationMenuTemplate({
          appName: 'FieldNotes',
          platform: 'darwin',
          locale: 'en-US',
          onCheckForUpdates: () => { macClicked += 1; },
        });
        assert.deepEqual(macTpl.map((m) => m.label), ['FieldNotes', 'File', 'Edit', 'View', 'Window']);
        const macCheckItem = macTpl[0].submenu.find((item) => item.label === 'Check for Updates…');
        assert.ok(macCheckItem, 'darwin app menu must contain Check for Updates…');
        macCheckItem.click();
        assert.equal(macClicked, 1);

        const macEditRoles = macTpl[2].submenu.map((i) => i.role).filter(Boolean);
        assert.ok(macEditRoles.includes('copy') && macEditRoles.includes('paste') && macEditRoles.includes('selectAll'));
        const macViewRoles = macTpl[3].submenu.map((i) => i.role).filter(Boolean);
        assert.ok(macViewRoles.includes('reload') && macViewRoles.includes('forceReload') && macViewRoles.includes('toggleDevTools'));
        const macWindowRoles = macTpl[4].submenu.map((i) => i.role).filter(Boolean);
        assert.ok(macWindowRoles.includes('minimize') && macWindowRoles.includes('close'));

        // Windows / Linux template (zh-CN locale)
        for (const platform of ['win32', 'linux']) {
          const tpl = mainMod.buildApplicationMenuTemplate({
            appName: 'FieldNotes',
            platform,
            locale: 'zh-CN',
            onCheckForUpdates: () => {},
          });
          assert.deepEqual(tpl.map((m) => m.label), ['File', 'Edit', 'View', 'Window', 'Help']);
          const helpCheck = tpl[4].submenu.find((item) => item.label === '检查更新…');
          assert.ok(helpCheck, platform + ' Help menu must contain 检查更新…');
          const viewRoles = tpl[2].submenu.map((i) => i.role).filter(Boolean);
          assert.ok(viewRoles.includes('reload') && viewRoles.includes('forceReload'));
        }

        // Real menu click focuses window + increments menuRequestId + broadcasts state
        (async () => {
          const win = mainMod.createMainWindow('http://127.0.0.1:41001');
          windows.push(win);
          const menu = mainMod.installApplicationMenu();
          assert.ok(Array.isArray(menu));
          const updater = mainMod.getOrCreateUpdaterController();
          assert.equal(updater.getState().menuRequestId, 0);

          await mainMod.handleMenuCheckForUpdates();
          assert.equal(showCount, 1);
          assert.equal(focusCount, 1);
          assert.equal(updater.getState().menuRequestId, 1);
          assert.equal(updater.getState().status, 'unsupported');
          assert.ok(sentMessages.some(([ch, s]) => ch === 'fieldnotes:updater:state-changed' && s.menuRequestId === 1));
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;
      execFileSync(process.execPath, ['-e', script], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('10. captures async Squirrel.Mac error from real electron-updater MacUpdater through real electron/main.cjs and recovers via controlled relaunch', () => {
    const tmpDir = fs.mkdtempSync('/tmp/fn-hq21-agy-fix-elec-');
    try {
      const fakeAppRoot = path.join(tmpDir, 'app');
      fs.mkdirSync(path.join(fakeAppRoot, 'dist-cli'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeAppRoot, 'dist-cli', 'desktop-runtime.mjs'),
        `
        export async function createDesktopBackendController() {
          return {
            getOrigin: () => 'http://127.0.0.1:43124',
            async stop(opts) {
              globalThis.__HQ21_EVENTS__.push('backend:stop:' + Boolean(opts && opts.propagateErrors));
              await new Promise((r) => setTimeout(r, 10));
              globalThis.__HQ21_EVENTS__.push('backend:stopped');
            },
          };
        }
        `,
        'utf8',
      );

      const script = `
        const assert = require('node:assert/strict');
        const { EventEmitter } = require('node:events');
        const path = require('node:path');
        const Module = require('node:module');
        const mainPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'main.cjs');
        const appRoot = ${JSON.stringify(fakeAppRoot)};
        const userDataDir = ${JSON.stringify(tmpDir)};

        globalThis.__HQ21_EVENTS__ = [];
        const appEmitter = new EventEmitter();
        let readyResolve;
        const whenReadyPromise = new Promise((r) => { readyResolve = r; });
        let relaunchCount = 0;
        let quitCount = 0;
        const broadcastStates = [];

        const nativeUpdater = new EventEmitter();
        nativeUpdater.setFeedURL = () => {};
        nativeUpdater.checkForUpdates = () => {
          globalThis.__HQ21_EVENTS__.push('nativeUpdater:checkForUpdates');
          setTimeout(() => {
            nativeUpdater.emit('error', new Error('Cannot update while running on a read-only volume'));
          }, 15);
        };
        nativeUpdater.quitAndInstall = () => {
          globalThis.__HQ21_EVENTS__.push('nativeUpdater:quitAndInstall');
        };

        class MockBrowserWindow {
          constructor() {
            this.webContents = {
              on() {},
              setWindowOpenHandler() {},
              send(ch, payload) {
                if (ch === 'fieldnotes:updater:state-changed') {
                  broadcastStates.push(payload);
                }
              },
              isDestroyed: () => false,
            };
          }
          once() {}
          on() {}
          show() {}
          focus() {}
          isMinimized() { return false; }
          isDestroyed() { return false; }
          setBackgroundColor() {}
          loadURL() { return Promise.resolve(); }
          static getAllWindows() { return windows; }
        }
        const windows = [];

        const mockElectron = {
          autoUpdater: nativeUpdater,
          app: {
            name: 'FieldNotes',
            isPackaged: true,
            getVersion: () => '0.1.5',
            getLocale: () => 'en-US',
            getPath: () => userDataDir,
            getAppPath: () => appRoot,
            requestSingleInstanceLock: () => true,
            on: (ev, fn) => appEmitter.on(ev, fn),
            once: (ev, fn) => appEmitter.once(ev, fn),
            whenReady: () => whenReadyPromise,
            relaunch: () => {
              relaunchCount += 1;
              globalThis.__HQ21_EVENTS__.push('app:relaunch');
            },
            quit: () => {
              quitCount += 1;
              globalThis.__HQ21_EVENTS__.push('app:quit');
              const ev = { prevented: false, preventDefault() { this.prevented = true; } };
              appEmitter.emit('before-quit', ev);
              assert.equal(ev.prevented, false, 'before-quit MUST allow exit during relaunch after backend stop');
              appEmitter.emit('will-quit');
            },
          },
          BrowserWindow: MockBrowserWindow,
          dialog: { showErrorBox(title, msg) { throw new Error(title + ': ' + msg); } },
          ipcMain: { handle() {}, on() {} },
          Menu: { buildFromTemplate: (tpl) => tpl, setApplicationMenu() {} },
          nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on() {} },
          safeStorage: { isEncryptionAvailable: () => false },
          shell: { openExternal: async () => {} },
        };

        let realMacUpdater = null;
        const origLoad = Module._load;
        Module._load = function(request) {
          if (request === 'electron') return mockElectron;
          if (request === 'electron-updater') {
            const actual = origLoad.apply(this, arguments);
            if (!realMacUpdater) {
              realMacUpdater = new actual.MacUpdater(
                { provider: 'github', owner: 'archiejc', repo: 'Fieldnotes-Agents' },
              );
              realMacUpdater.logger = { info() {}, warn() {}, error() {}, debug() {} };
              // Keep real MacUpdater.quitAndInstall() & nativeUpdater wiring intact; stub only network fetch/download
              realMacUpdater.checkForUpdates = async () => {
                realMacUpdater.emit('update-available', { version: '0.2.0' });
              };
              realMacUpdater.downloadUpdate = async () => {
                realMacUpdater.emit('update-downloaded', { version: '0.2.0' });
              };
            }
            return { ...actual, autoUpdater: realMacUpdater };
          }
          return origLoad.apply(this, arguments);
        };

        (async () => {
          const mainMod = require(mainPath);
          windows.push(mainMod.createMainWindow('http://127.0.0.1:43124'));
          readyResolve();
          await new Promise((r) => setTimeout(r, 40));

          const updater = mainMod.getOrCreateUpdaterController();
          await updater.checkForUpdates({ manual: true });
          const attachedErrorListeners = realMacUpdater.listenerCount('error');
          await updater.downloadUpdate();
          assert.equal(updater.getState().status, 'downloaded');
          assert.equal(updater.getState().errorPhase, null);
          assert.equal(updater.getState().canRelaunchApp, false);

          const installRes = await updater.quitAndInstall();
          assert.deepEqual(installRes, { ok: true });
          assert.deepEqual(globalThis.__HQ21_EVENTS__, [
            'backend:stop:true',
            'backend:stopped',
            'nativeUpdater:checkForUpdates',
          ]);
          // Listeners MUST still be attached after stopTimers() during install
          assert.equal(realMacUpdater.listenerCount('error'), attachedErrorListeners, 'error listener MUST remain attached during Squirrel.Mac install');

          // Wait for async Squirrel.Mac error emitted by nativeUpdater
          await new Promise((r) => setTimeout(r, 40));
          const errState = updater.getState();
          assert.equal(errState.status, 'error');
          assert.equal(errState.errorSource, 'manual');
          assert.equal(errState.errorPhase, 'install');
          assert.equal(errState.canRelaunchApp, true);
          assert.match(errState.errorMessage || '', /read-only volume/i);
          assert.ok(
            broadcastStates.some((s) => s.status === 'error' && s.errorPhase === 'install' && s.canRelaunchApp === true),
            'error state MUST be broadcast to renderer windows',
          );

          // Calling quitAndInstall() again triggers controlled relaunch, NOT MacUpdater.quitAndInstall()
          const relaunchRes = await updater.quitAndInstall();
          assert.deepEqual(relaunchRes, { ok: true, action: 'relaunch' });
          assert.equal(relaunchCount, 1);
          assert.equal(quitCount, 1);
          assert.equal(
            globalThis.__HQ21_EVENTS__.filter((e) => e === 'nativeUpdater:checkForUpdates').length,
            1,
            'MacUpdater.quitAndInstall() MUST NOT be called again during relaunch recovery',
          );
          assert.equal(realMacUpdater.listenerCount('error'), attachedErrorListeners - 1, 'will-quit MUST dispose updater error listener');
          assert.equal(realMacUpdater.listenerCount('update-available'), 0, 'will-quit MUST dispose updater listeners');
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;
      execFileSync(process.execPath, ['-e', script], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('11. propagates PGlite close() rejections in desktopLifecycle.stop({ propagateErrors: true }), never bypasses failed close on retry, and gates autoUpdater.quitAndInstall', async () => {
    const tmpDir = fs.mkdtempSync('/tmp/fn-hq21-agy-fix-elec-');
    try {
      let closeCalls = 0;
      let closeFrontendCalls = 0;
      const controller = await createDesktopBackendController({
        baseDataDir: path.join(tmpDir, 'data-retry'),
        preferredPort: 0,
        pollIntervalMs: 0,
        env: { ...process.env, NODE_ENV: 'production' },
        discoverFn: async () => null,
        inspectPgdataLockFn: () => ({ locked: false, holderPid: null, lockId: null }),
        createAppFn: async () => ({
          app: (_req: unknown, res: { statusCode: number; end: (s: string) => void }) => {
            res.statusCode = 200;
            res.end('ok');
          },
          closeFrontend: async () => {
            closeFrontendCalls += 1;
          },
          close: async () => {
            closeCalls += 1;
            if (closeCalls <= 2) {
              throw new Error(`PGlite flush failed #${closeCalls}`);
            }
          },
        }) as unknown as Awaited<ReturnType<typeof import('../app').createApp>>,
      });

      const mock = new MockAutoUpdater();
      const updater = createDesktopUpdater({
        currentVersion: '0.1.5',
        isPackaged: true,
        loadAutoUpdater: () => mock,
        stopBackendBeforeQuit: (opts: { forInstall?: boolean } = {}) =>
          controller.stop(opts.forInstall ? { propagateErrors: true } : undefined),
      });

      mock.onCheckImpl = async () => {
        mock.emit('update-available', { version: '0.2.0' });
      };
      mock.onDownloadImpl = async () => {
        mock.emit('update-downloaded', { version: '0.2.0' });
      };
      await updater.checkForUpdates({ manual: true });
      await updater.downloadUpdate();

      // Attempt 1: close() rejects #1
      const attempt1 = await updater.quitAndInstall();
      assert.deepEqual(attempt1, {
        ok: false,
        reason: 'shutdown_failed',
        errorMessage: 'PGlite flush failed #1',
      });
      assert.equal(closeCalls, 1);
      assert.equal(closeFrontendCalls, 1);
      assert.equal(mock.quitAndInstallCalls.length, 0);
      assert.equal(updater.getState().status, 'error');
      assert.equal(updater.getState().errorPhase, 'shutdown');
      assert.equal(updater.getState().canRelaunchApp, false);

      // Attempt 2: retry MUST call close() a 2nd time (NOT bypassed by stopped=true) and NOT double-close frontend
      const attempt2 = await updater.quitAndInstall();
      assert.deepEqual(attempt2, {
        ok: false,
        reason: 'shutdown_failed',
        errorMessage: 'PGlite flush failed #2',
      });
      assert.equal(closeCalls, 2);
      assert.equal(closeFrontendCalls, 1);
      assert.equal(mock.quitAndInstallCalls.length, 0);
      assert.equal(updater.getState().status, 'error');
      assert.equal(updater.getState().errorPhase, 'shutdown');
      assert.equal(updater.getState().canRelaunchApp, false);

      // Attempt 3: close() resolves on #3 -> ONLY THEN autoUpdater.quitAndInstall(false, true) is invoked once
      const attempt3 = await updater.quitAndInstall();
      assert.deepEqual(attempt3, { ok: true });
      assert.equal(closeCalls, 3);
      assert.equal(closeFrontendCalls, 1);
      assert.deepEqual(mock.quitAndInstallCalls, [[false, true]]);

      // Subsequent stop() after successful close is a clean no-op
      await controller.stop({ propagateErrors: true });
      assert.equal(closeCalls, 3);
      updater.dispose();

      // Default stop() without propagateErrors preserves non-throwing graceful behavior
      let normalCloseCalls = 0;
      const normalController = await createDesktopBackendController({
        baseDataDir: path.join(tmpDir, 'data-normal'),
        preferredPort: 0,
        pollIntervalMs: 0,
        env: { ...process.env, NODE_ENV: 'production' },
        discoverFn: async () => null,
        inspectPgdataLockFn: () => ({ locked: false, holderPid: null, lockId: null }),
        createAppFn: async () => ({
          app: (_req: unknown, res: { statusCode: number; end: (s: string) => void }) => {
            res.statusCode = 200;
            res.end('ok');
          },
          closeFrontend: async () => {},
          close: async () => {
            normalCloseCalls += 1;
            throw new Error('non-fatal close error');
          },
        }) as unknown as Awaited<ReturnType<typeof import('../app').createApp>>,
      });
      await assert.doesNotReject(() => normalController.stop());
      assert.equal(normalCloseCalls, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
