import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const req = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();
const securityPolicy = req(path.join(REPO_ROOT, 'electron', 'securityPolicy.cjs'));

const {
  buildSecureWebPreferences,
  isTrustedDesktopIpcSender,
  validateOpenDirectoryPath,
} = securityPolicy;

const createdTempDirs: string[] = [];

function makeTempDir(prefix = '/tmp/fn-hq23-agy-') {
  const dir = fs.mkdtempSync(prefix);
  createdTempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of createdTempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('hq#23 — Electron Project Folder Bridge (securityPolicy / main / preload)', () => {
  it('1. validateOpenDirectoryPath rejects invalid, non-existent, file, and broken symlink paths and resolves valid dirs/symlinks', () => {
    const tmpDir = makeTempDir();
    const realSubDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(realSubDir);
    const expectedRealSubDir = fs.realpathSync(realSubDir);

    const regularFile = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(regularFile, 'hello', 'utf8');

    const validSymlink = path.join(tmpDir, 'workspace-link');
    fs.symlinkSync(realSubDir, validSymlink);

    const brokenSymlink = path.join(tmpDir, 'broken-link');
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist'), brokenSymlink);

    const invalidInputs: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      123,
      {},
      'relative/path',
      './workspace',
      `${realSubDir}\0`,
      `${realSubDir}\n`,
      `${realSubDir}\r`,
      `${realSubDir}\t`,
      `${realSubDir}\x1f`,
      `${realSubDir}\x7f`,
      path.join(tmpDir, 'missing-dir'),
      regularFile,
      brokenSymlink,
    ];

    for (const candidate of invalidInputs) {
      const res = validateOpenDirectoryPath(candidate);
      assert.equal(res.ok, false, `Expected rejection for ${JSON.stringify(candidate)}`);
      assert.equal(res.normalizedPath, null);
      assert.equal(typeof res.reason, 'string');
      assert.ok(res.reason.length > 0);
    }

    const realRes = validateOpenDirectoryPath(`  ${realSubDir}  `);
    assert.deepEqual(realRes, {
      ok: true,
      normalizedPath: expectedRealSubDir,
      reason: null,
    });

    const symlinkRes = validateOpenDirectoryPath(validSymlink);
    assert.deepEqual(symlinkRes, {
      ok: true,
      normalizedPath: expectedRealSubDir,
      reason: null,
    });
  });

  it('2. isTrustedDesktopIpcSender allows only same-origin loopback URLs', () => {
    const allowedOrigin = 'http://127.0.0.1:43123';

    assert.equal(
      isTrustedDesktopIpcSender({ senderFrame: { url: 'http://127.0.0.1:43123/projects/p1' } }, allowedOrigin),
      true,
    );
    assert.equal(
      isTrustedDesktopIpcSender({ sender: { getURL: () => 'http://127.0.0.1:43123/' } }, allowedOrigin),
      true,
    );

    const untrustedEvents = [
      null,
      {},
      { senderFrame: { url: '' } },
      { senderFrame: { url: 'https://evil.com' } },
      { senderFrame: { url: 'https://evil.com/projects/p1' } },
      { senderFrame: { url: 'file:///etc/passwd' } },
      { senderFrame: { url: 'blob:http://127.0.0.1:43123/x' } },
      { senderFrame: { url: 'http://127.0.0.1:3000/' } },
      { senderFrame: { url: 'http://localhost:43123/' } },
      { sender: { getURL: () => 'javascript:alert(1)' } },
    ];

    for (const ev of untrustedEvents) {
      assert.equal(
        isTrustedDesktopIpcSender(ev, allowedOrigin),
        false,
        `Expected untrusted sender for ${JSON.stringify(ev)}`,
      );
    }
  });

  it('3. createProjectFolderIpcHandlers enforces origin checks, dialog options, canceled/selected results, and shell.openPath validation', async () => {
    const tmpDir = makeTempDir();
    const realSubDir = path.join(tmpDir, 'mirror');
    fs.mkdirSync(realSubDir);
    const expectedRealSubDir = fs.realpathSync(realSubDir);
    const validSymlink = path.join(tmpDir, 'mirror-link');
    fs.symlinkSync(realSubDir, validSymlink);

    const script = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const Module = require('node:module');

      const mainPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'main.cjs');
      const registeredHandles = new Map();

      const mockElectron = {
        app: {
          getPath: () => ${JSON.stringify(tmpDir)},
          getAppPath: () => ${JSON.stringify(REPO_ROOT)},
          isPackaged: false,
          requestSingleInstanceLock: () => true,
          on() {},
          whenReady: () => new Promise(() => {}),
          quit() {},
        },
        BrowserWindow: class { static getAllWindows() { return []; } },
        dialog: { showErrorBox() {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: {
          handle(channel, fn) { registeredHandles.set(channel, fn); },
          on() {},
        },
        nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on() {} },
        safeStorage: { isEncryptionAvailable: () => false },
        shell: { openExternal: async () => {}, openPath: async () => '' },
      };

      const origLoad = Module._load;
      Module._load = function(request) {
        if (request === 'electron') return mockElectron;
        return origLoad.apply(this, arguments);
      };

      const mainMod = require(mainPath);
      const {
        PROJECT_FOLDER_SELECT_CHANNEL,
        PROJECT_FOLDER_OPEN_CHANNEL,
        createProjectFolderIpcHandlers,
      } = mainMod;

      assert.equal(PROJECT_FOLDER_SELECT_CHANNEL, 'fieldnotes:project-folder:select-directory');
      assert.equal(PROJECT_FOLDER_OPEN_CHANNEL, 'fieldnotes:project-folder:open-directory');
      assert.equal(registeredHandles.has(PROJECT_FOLDER_SELECT_CHANNEL), true);
      assert.equal(registeredHandles.has(PROJECT_FOLDER_OPEN_CHANNEL), true);

      (async () => {
        const dialogCalls = [];
        const openPathCalls = [];
        let dialogResponse = { canceled: true, filePaths: [] };
        let openPathResponse = '';
        const fakeWin = { id: 1, isDestroyed: () => false };

        const handlers = createProjectFolderIpcHandlers({
          dialog: {
            showOpenDialog: async (...args) => {
              dialogCalls.push(args);
              return dialogResponse;
            },
          },
          shell: {
            openPath: async (p) => {
              openPathCalls.push(p);
              return openPathResponse;
            },
          },
          fs,
          getMainWindow: () => fakeWin,
          getAllowedOrigin: () => 'http://127.0.0.1:43123',
        });

        const trustedEvent = { senderFrame: { url: 'http://127.0.0.1:43123/' } };
        const untrustedUrls = [
          'https://evil.com',
          'file:///etc/passwd',
          'blob:http://127.0.0.1:43123/x',
          'http://127.0.0.1:3000/',
        ];

        for (const badUrl of untrustedUrls) {
          await assert.rejects(
            () => handlers.selectDirectory({ senderFrame: { url: badUrl } }, {}),
            /Untrusted IPC sender origin/,
          );
          await assert.rejects(
            () => handlers.openDirectory({ senderFrame: { url: badUrl } }, ${JSON.stringify(realSubDir)}),
            /Untrusted IPC sender origin/,
          );
        }
        assert.equal(dialogCalls.length, 0);
        assert.equal(openPathCalls.length, 0);

        // Invalid selectDirectory options
        await assert.rejects(() => handlers.selectDirectory(trustedEvent, 'bad'));
        await assert.rejects(() => handlers.selectDirectory(trustedEvent, []));
        await assert.rejects(() => handlers.selectDirectory(trustedEvent, { defaultPath: 'a\\0b' }));
        await assert.rejects(() => handlers.selectDirectory(trustedEvent, { defaultPath: 'a\\nb' }));
        await assert.rejects(() => handlers.selectDirectory(trustedEvent, { title: 't\\0x' }));
        await assert.rejects(() => handlers.selectDirectory(trustedEvent, { title: 't\\rx' }));

        // Canceled dialog with parent window
        const canceled = await handlers.selectDirectory(trustedEvent, {
          defaultPath: '  ${realSubDir}  ',
          title: '  Select Folder  ',
        });
        assert.deepEqual(canceled, { canceled: true, path: null });
        assert.equal(dialogCalls.length, 1);
        assert.equal(dialogCalls[0][0], fakeWin);
        assert.deepEqual(dialogCalls[0][1], {
          properties: ['openDirectory', 'createDirectory'],
          defaultPath: ${JSON.stringify(realSubDir)},
          title: 'Select Folder',
        });

        // Selected dialog
        dialogResponse = { canceled: false, filePaths: [${JSON.stringify(realSubDir)}] };
        const selected = await handlers.selectDirectory(trustedEvent, {});
        assert.deepEqual(selected, { canceled: false, path: ${JSON.stringify(realSubDir)} });

        // Destroyed window falls back to single-arg showOpenDialog(dialogOpts)
        const noWinHandlers = createProjectFolderIpcHandlers({
          dialog: {
            showOpenDialog: async (...args) => {
              dialogCalls.push(args);
              return { canceled: false, filePaths: [${JSON.stringify(realSubDir)}] };
            },
          },
          shell: { openPath: async () => '' },
          fs,
          getMainWindow: () => ({ isDestroyed: () => true }),
          getAllowedOrigin: () => 'http://127.0.0.1:43123',
        });
        await noWinHandlers.selectDirectory(trustedEvent);
        assert.equal(dialogCalls.at(-1).length, 1);
        assert.deepEqual(dialogCalls.at(-1)[0], {
          properties: ['openDirectory', 'createDirectory'],
        });

        // openDirectory rejects invalid path without calling shell.openPath
        const badOpen = await handlers.openDirectory(trustedEvent, 'relative/dir');
        assert.equal(badOpen.ok, false);
        assert.equal(typeof badOpen.error, 'string');
        assert.equal(openPathCalls.length, 0);

        // openDirectory resolves valid symlink to realpath and returns ok: true
        const goodOpen = await handlers.openDirectory(trustedEvent, ${JSON.stringify(validSymlink)});
        assert.deepEqual(goodOpen, { ok: true });
        assert.deepEqual(openPathCalls, [${JSON.stringify(expectedRealSubDir)}]);

        // openDirectory propagates shell.openPath error string
        openPathResponse = '  No application available  ';
        const failedOpen = await handlers.openDirectory(trustedEvent, ${JSON.stringify(realSubDir)});
        assert.deepEqual(failedOpen, { ok: false, error: 'No application available' });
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

  it('4. exposes frozen preload projectFolder bridge with validation, exact IPC channels, zero Node APIs, and intact webPreferences', () => {
    const prefs = buildSecureWebPreferences('/tmp/preload.cjs');
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.nodeIntegrationInWorker, false);
    assert.equal(prefs.nodeIntegrationInSubFrames, false);
    assert.equal(prefs.webviewTag, false);

    const script = `
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const Module = require('node:module');
      const preloadPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'preload.cjs');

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
          on() {},
          removeListener() {},
        },
      };

      const origLoad = Module._load;
      Module._load = function(request) {
        if (request === 'electron') return mockElectron;
        return origLoad.apply(this, arguments);
      };

      require(preloadPath);

      assert.equal(Object.isFrozen(exposed), true);
      assert.equal(Object.isFrozen(exposed.projectFolder), true);
      assert.deepEqual(Object.keys(exposed.projectFolder).sort(), [
        'openDirectory',
        'selectDirectory',
      ]);

      for (const forbidden of ['require', 'process', 'fs', 'path', 'shell', 'Buffer', 'ipcRenderer', 'send', 'sendSync', 'on']) {
        assert.equal(forbidden in exposed, false, 'Forbidden key leaked on bridge: ' + forbidden);
        assert.equal(forbidden in exposed.projectFolder, false, 'Forbidden key leaked on projectFolder: ' + forbidden);
      }

      (async () => {
        await assert.rejects(() => exposed.projectFolder.selectDirectory('bad'));
        await assert.rejects(() => exposed.projectFolder.selectDirectory([]));
        await assert.rejects(() => exposed.projectFolder.selectDirectory({ defaultPath: 123 }));
        await assert.rejects(() => exposed.projectFolder.selectDirectory({ defaultPath: '/tmp\\0x' }));
        await assert.rejects(() => exposed.projectFolder.selectDirectory({ title: 456 }));
        await assert.rejects(() => exposed.projectFolder.selectDirectory({ title: 'hi\\0there' }));

        await assert.rejects(() => exposed.projectFolder.openDirectory(''));
        await assert.rejects(() => exposed.projectFolder.openDirectory('   '));
        await assert.rejects(() => exposed.projectFolder.openDirectory(null));
        await assert.rejects(() => exposed.projectFolder.openDirectory(123));
        await assert.rejects(() => exposed.projectFolder.openDirectory('/tmp\\0x'));

        assert.equal(invoked.length, 0);

        await exposed.projectFolder.selectDirectory();
        await exposed.projectFolder.selectDirectory({ defaultPath: '/tmp/a', title: 'Pick' });
        await exposed.projectFolder.openDirectory('/tmp/a');

        assert.deepEqual(invoked, [
          ['fieldnotes:project-folder:select-directory', {}],
          ['fieldnotes:project-folder:select-directory', { defaultPath: '/tmp/a', title: 'Pick' }],
          ['fieldnotes:project-folder:open-directory', '/tmp/a'],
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

  it('5. attachDesktopApiHeaderInjector injects desktop headers strictly for same-origin loopback /api/* requests only', () => {
    const tmpDir = makeTempDir();
    const script = `
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const Module = require('node:module');

      const mainPath = path.join(${JSON.stringify(REPO_ROOT)}, 'electron', 'main.cjs');
      const mockElectron = {
        app: {
          getPath: () => ${JSON.stringify(tmpDir)},
          getAppPath: () => ${JSON.stringify(REPO_ROOT)},
          isPackaged: false,
          requestSingleInstanceLock: () => true,
          on() {},
          whenReady: () => new Promise(() => {}),
          quit() {},
        },
        BrowserWindow: class { static getAllWindows() { return []; } },
        dialog: { showErrorBox() {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: { handle() {}, on() {} },
        nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on() {} },
        safeStorage: { isEncryptionAvailable: () => false },
        shell: { openExternal: async () => {}, openPath: async () => '' },
      };

      const origLoad = Module._load;
      Module._load = function(request) {
        if (request === 'electron') return mockElectron;
        return origLoad.apply(this, arguments);
      };

      const {
        DESKTOP_CLIENT_HEADER,
        DESKTOP_TOKEN_HEADER,
        attachDesktopApiHeaderInjector,
      } = require(mainPath);

      let registeredListener = null;
      const fakeSession = {
        webRequest: {
          onBeforeSendHeaders(fn) {
            registeredListener = fn;
          },
        },
      };

      assert.equal(
        attachDesktopApiHeaderInjector(
          { session: fakeSession },
          () => 'http://127.0.0.1:43123',
          () => 'secret-desktop-token-abc',
        ),
        true,
      );
      // Idempotent per session
      assert.equal(
        attachDesktopApiHeaderInjector(
          { session: fakeSession },
          () => 'http://127.0.0.1:43123',
          () => 'secret-desktop-token-abc',
        ),
        false,
      );

      const evalHeaders = (url) => {
        let out = null;
        registeredListener({ url, requestHeaders: { Accept: 'application/json' } }, (res) => {
          out = res.requestHeaders;
        });
        return out;
      };

      const apiHeaders = evalHeaders('http://127.0.0.1:43123/api/projects');
      assert.equal(apiHeaders[DESKTOP_CLIENT_HEADER], '1');
      assert.equal(apiHeaders[DESKTOP_TOKEN_HEADER], 'secret-desktop-token-abc');

      const nonApiHeaders = evalHeaders('http://127.0.0.1:43123/assets/index.js');
      assert.equal(DESKTOP_CLIENT_HEADER in nonApiHeaders, false);
      assert.equal(DESKTOP_TOKEN_HEADER in nonApiHeaders, false);

      const extHeaders = evalHeaders('https://evil.example/api/projects');
      assert.equal(DESKTOP_CLIENT_HEADER in extHeaders, false);
      assert.equal(DESKTOP_TOKEN_HEADER in extHeaders, false);

      const wrongPortHeaders = evalHeaders('http://127.0.0.1:3000/api/projects');
      assert.equal(DESKTOP_CLIENT_HEADER in wrongPortHeaders, false);
      assert.equal(DESKTOP_TOKEN_HEADER in wrongPortHeaders, false);
    `;

    execFileSync(process.execPath, ['-e', script], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  });
});
