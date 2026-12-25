import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ApiHttpError,
  createApiClient,
  fetchWithApiAuth,
  setApiAuthTokenProvider,
  setApiBaseUrl,
  subscribeGuestSessionEnded,
} from '../../api/client';
import {
  classifyGuestRestoreConfigResponse,
  isDefinitiveGuestTerminationError,
} from '../CloudAuthContext';
import { LOCALE_STORAGE_KEY } from '../../domain/i18n';
import { THEME_STORAGE_KEY } from '../../domain/theme';
import { GuestExitConfirmModal, GuestSessionControl } from '../../components/GuestSessionControl';
import { TopBarControls } from '../../components/TopBarControls';
import {
  GUEST_COVER_SESSION_KEY,
  GUEST_NOTICE_STORAGE_KEY,
  GUEST_TOKEN_STORAGE_KEY,
  GUEST_VIEW_SESSION_KEY,
  clearGuestBrowserState,
  consumeGuestNotice,
  createGuestBroadcastBridge,
  readGuestToken,
  setGuestDocumentAttribute,
  writeGuestToken,
  type BroadcastChannelCtorLike,
  type BroadcastChannelLike,
  type GuestNoticeKind,
} from '../guestSession';
import { AuthRetryGateScreen, GuestClearingScreen, WelcomeGate } from '../WelcomeGate';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

function createFakeBroadcastChannelHub(): BroadcastChannelCtorLike {
  const channels = new Map<string, Set<FakeChannel>>();
  class FakeChannel implements BroadcastChannelLike {
    readonly name: string;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    private listeners = new Set<(event: { data: unknown }) => void>();
    private closed = false;

    constructor(name: string) {
      this.name = name;
      let group = channels.get(name);
      if (!group) {
        group = new Set();
        channels.set(name, group);
      }
      group.add(this);
    }

    addEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
      this.listeners.add(listener);
    }

    removeEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
      this.listeners.delete(listener);
    }

    postMessage(data: unknown): void {
      if (this.closed) return;
      const group = channels.get(this.name);
      if (!group) return;
      for (const peer of Array.from(group)) {
        if (peer === this || peer.closed) continue;
        const event = { data };
        if (peer.onmessage) peer.onmessage(event);
        for (const listener of Array.from(peer.listeners)) {
          listener(event);
        }
      }
    }

    close(): void {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }
  return FakeChannel;
}

const noop = () => {};

describe('Cloud Guest Entry frontend (WelcomeGate, guestSession, client, controls, CSS)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    setApiAuthTokenProvider(null);
    setApiBaseUrl('');
    globalThis.fetch = originalFetch;
  });

  it('renders WelcomeGate in zh and en with single primary filled CTA, bold permanent-delete copy, and zero dev jargon', () => {
    const zhHtml = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'zh',
        guestEntryEnabled: true,
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(zhHtml, /FieldNotes/);
    assert.match(zhHtml, /中 \/ EN/);
    assert.match(zhHtml, /开始你的研究/);
    assert.match(zhHtml, /把文献、访谈和田野记录整理成可溯源的研究档案。/);
    assert.match(zhHtml, /使用 Google 账号登录/);
    assert.match(zhHtml, /成果长期保存，下次登录可以接着做。/);
    assert.match(zhHtml, /以游客身份体验/);
    assert.match(zhHtml, /<strong>永久删除，无法恢复<\/strong>/);
    // Single filled primary CTA only
    assert.equal((zhHtml.match(/fn-welcome-btn-primary/g) ?? []).length, 1);
    assert.equal((zhHtml.match(/fn-welcome-btn-secondary/g) ?? []).length, 1);
    // Zero dev jargon
    for (const jargon of ['Agent MCP Key', 'PGlite', 'Local Blobs', 'Case #04', 'JSON']) {
      assert.equal(zhHtml.includes(jargon), false, `WelcomeGate zh must not contain ${jargon}`);
    }

    const enHtml = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'en',
        guestEntryEnabled: true,
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(enHtml, /Start your research/);
    assert.match(enHtml, /Organize papers, interviews, and field notes into a traceable research archive\./);
    assert.match(enHtml, /Sign in with Google/);
    assert.match(enHtml, /Your work is saved, so you can pick up where you left off\./);
    assert.match(enHtml, /Try as a guest/);
    assert.match(enHtml, /<strong>permanently deleted and cannot be recovered<\/strong>/);
    assert.equal((enHtml.match(/fn-welcome-btn-primary/g) ?? []).length, 1);
  });

  it('hides guest entry completely when guestEntryEnabled is false', () => {
    const html = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'zh',
        guestEntryEnabled: false,
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.equal(html.includes('welcome-guest-section'), false);
    assert.equal(html.includes('welcome-guest-signin-btn'), false);
    assert.match(html, /welcome-google-signin-btn/);
  });

  it('renders cleared, ended, and GUEST_RATE_LIMITED notices accurately in both languages', () => {
    const clearedZh = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'zh',
        guestNotice: 'cleared',
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(clearedZh, /本次游客成果已清空。/);

    const clearedEn = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'en',
        guestNotice: 'cleared',
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(clearedEn, /Your guest work has been cleared\./);

    const endedZh = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'zh',
        guestNotice: 'ended',
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(endedZh, /这次游客体验已结束，内容已清除。/);

    const endedEn = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'en',
        guestNotice: 'ended',
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(endedEn, /This guest visit has ended and its content was cleared\./);

    const rateZh = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'zh',
        guestErrorCode: 'GUEST_RATE_LIMITED',
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(rateZh, /当前网络的游客体验次数较多，请稍后再试，或使用 Google 账号登录。/);

    const rateEn = renderToStaticMarkup(
      React.createElement(WelcomeGate, {
        locale: 'en',
        guestErrorCode: 'GUEST_RATE_LIMITED',
        onSignInWithGoogle: noop,
        onStartGuest: noop,
      }),
    );
    assert.match(rateEn, /Too many guest visits from this network\. Try again later, or sign in with Google\./);
  });

  it('clearGuestBrowserState removes token, cover/view keys, and ALL fieldnotes.work.* drafts from both storages while preserving preferences', () => {
    const lStore = new MemoryStorage();
    const sStore = new MemoryStorage();

    // Device preferences to preserve
    lStore.setItem(LOCALE_STORAGE_KEY, 'en');
    lStore.setItem(THEME_STORAGE_KEY, 'dark');
    lStore.setItem('unrelated.local.pref', 'keep');

    // Guest token + cover/view flags
    writeGuestToken('fng_secret_token_123', sStore);
    sStore.setItem(GUEST_COVER_SESSION_KEY, '1');
    sStore.setItem(GUEST_VIEW_SESSION_KEY, 'hub');
    sStore.setItem('unrelated.session.key', 'keep-s');

    // Unsent draft keys in BOTH storages (Item 21 Addendum #2)
    lStore.setItem('fieldnotes.work.draft.p1', 'unsent local draft 1');
    lStore.setItem('fieldnotes.work.sidekick.composer', 'unsent local draft 2');
    lStore.setItem('fieldnotes.work.note', 'unsent local draft 3');
    sStore.setItem('fieldnotes.work.draft.p2', 'unsent session draft 1');
    sStore.setItem('fieldnotes.work.search', 'unsent session draft 2');

    clearGuestBrowserState({
      keepNotice: 'cleared',
      localStorageRef: lStore,
      sessionStorageRef: sStore,
    });

    assert.equal(readGuestToken(sStore), null);
    assert.equal(sStore.getItem(GUEST_TOKEN_STORAGE_KEY), null);
    assert.equal(sStore.getItem(GUEST_COVER_SESSION_KEY), null);
    assert.equal(sStore.getItem(GUEST_VIEW_SESSION_KEY), null);
    assert.equal(sStore.getItem(GUEST_NOTICE_STORAGE_KEY), 'cleared');

    // All fieldnotes.work.* keys removed from both storages
    for (let i = 0; i < lStore.length; i += 1) {
      assert.equal(lStore.key(i)?.startsWith('fieldnotes.work.'), false);
    }
    for (let i = 0; i < sStore.length; i += 1) {
      assert.equal(sStore.key(i)?.startsWith('fieldnotes.work.'), false);
    }

    // Device preferences preserved
    assert.equal(lStore.getItem(LOCALE_STORAGE_KEY), 'en');
    assert.equal(lStore.getItem(THEME_STORAGE_KEY), 'dark');
    assert.equal(lStore.getItem('unrelated.local.pref'), 'keep');
    assert.equal(sStore.getItem('unrelated.session.key'), 'keep-s');

    // Notice is read-and-deleted once
    assert.equal(consumeGuestNotice(sStore), 'cleared');
    assert.equal(consumeGuestNotice(sStore), null);
  });

  it('syncs active guest token and session_ended cleanup across sibling tabs via BroadcastChannel', async () => {
    const FakeBC = createFakeBroadcastChannelHub();
    const tabALocal = new MemoryStorage();
    const tabASession = new MemoryStorage();
    const tabBLocal = new MemoryStorage();
    const tabBSession = new MemoryStorage();

    writeGuestToken('fng_live_tab_a_token', tabASession);
    tabALocal.setItem('fieldnotes.work.draft', 'tab A draft');
    tabALocal.setItem(LOCALE_STORAGE_KEY, 'zh');
    tabBLocal.setItem('fieldnotes.work.draft', 'tab B draft');
    tabBLocal.setItem(THEME_STORAGE_KEY, 'light');

    const endedEventsA: GuestNoticeKind[] = [];
    const endedEventsB: GuestNoticeKind[] = [];

    const bridgeA = createGuestBroadcastBridge({
      BroadcastChannelImpl: FakeBC,
      getToken: () => readGuestToken(tabASession),
      onSessionEnded: (reason) => {
        endedEventsA.push(reason);
        clearGuestBrowserState({ keepNotice: reason, localStorageRef: tabALocal, sessionStorageRef: tabASession });
      },
    });

    const bridgeB = createGuestBroadcastBridge({
      BroadcastChannelImpl: FakeBC,
      getToken: () => readGuestToken(tabBSession),
      onSessionEnded: (reason) => {
        endedEventsB.push(reason);
        clearGuestBrowserState({ keepNotice: reason, localStorageRef: tabBLocal, sessionStorageRef: tabBSession });
      },
    });

    try {
      // New tab B joins tab A's live guest session
      const joinedToken = await bridgeB.requestTokenFromSiblings(120);
      assert.equal(joinedToken, 'fng_live_tab_a_token');
      writeGuestToken(joinedToken!, tabBSession);

      // Tab A exits -> broadcasts session_ended to tab B
      bridgeA.broadcastSessionEnded('cleared');
      clearGuestBrowserState({ keepNotice: 'cleared', localStorageRef: tabALocal, sessionStorageRef: tabASession });

      assert.deepEqual(endedEventsB, ['cleared']);
      assert.equal(readGuestToken(tabBSession), null);
      assert.equal(tabBLocal.getItem('fieldnotes.work.draft'), null);
      assert.equal(tabBSession.getItem(GUEST_NOTICE_STORAGE_KEY), 'cleared');
      assert.equal(tabBLocal.getItem(THEME_STORAGE_KEY), 'light');
      assert.equal(tabALocal.getItem(LOCALE_STORAGE_KEY), 'zh');
      assert.deepEqual(endedEventsA, []);
    } finally {
      bridgeA.close();
      bridgeB.close();
    }

    // Graceful no-op when BroadcastChannel is unavailable
    const noBc = createGuestBroadcastBridge({
      BroadcastChannelImpl: null,
      getToken: () => 'fng_x',
      onSessionEnded: noop,
    });
    assert.equal(noBc.available, false);
    assert.equal(await noBc.requestTokenFromSiblings(10), null);
    noBc.broadcastSessionEnded('ended');
    noBc.close();
  });

  it('toggles data-fn-guest attribute cleanly on documentElement', () => {
    const attrs = new Map<string, string>();
    const fakeDoc = {
      documentElement: {
        setAttribute: (k: string, v: string) => { attrs.set(k, v); },
        removeAttribute: (k: string) => { attrs.delete(k); },
      },
    } as unknown as Document;

    setGuestDocumentAttribute(true, fakeDoc);
    assert.equal(attrs.get('data-fn-guest'), 'true');
    setGuestDocumentAttribute(false, fakeDoc);
    assert.equal(attrs.has('data-fn-guest'), false);
  });

  it('renders GuestSessionControl, GuestExitConfirmModal, and GuestClearingScreen copy and failure retention UI', () => {
    const ctrlZh = renderToStaticMarkup(React.createElement(GuestSessionControl, { locale: 'zh' }));
    assert.match(ctrlZh, /guest-session-control-btn/);
    assert.match(ctrlZh, /游客体验 · 退出并清空/);
    assert.match(ctrlZh, /退出/);

    const ctrlEn = renderToStaticMarkup(React.createElement(GuestSessionControl, { locale: 'en' }));
    assert.match(ctrlEn, /Guest · Exit &amp; clear/);
    assert.match(ctrlEn, /Exit/);

    const modalZh = renderToStaticMarkup(
      React.createElement(GuestExitConfirmModal, {
        open: true,
        locale: 'zh',
        onKeepWorking: noop,
        onConfirmExit: noop,
        onSwitchToGoogle: noop,
      }),
    );
    assert.match(modalZh, /退出并清空本次成果？/);
    assert.match(modalZh, /你添加的资料、摘录、图谱和报告会立即永久删除，无法恢复。需要留存的内容，请先导出备份。/);
    assert.match(modalZh, /继续使用/);
    assert.match(modalZh, /退出并清空/);
    assert.match(modalZh, /改用 Google 账号登录（本次游客成果同样会删除，不会转入账号）/);

    const clearingZh = renderToStaticMarkup(
      React.createElement(GuestClearingScreen, {
        locale: 'zh',
        onRetry: noop,
        onReturnToWorkspace: noop,
      }),
    );
    assert.match(clearingZh, /正在清空…/);

    const clearErrZh = renderToStaticMarkup(
      React.createElement(GuestClearingScreen, {
        locale: 'zh',
        error: 'GUEST_END_FAILED',
        onRetry: noop,
        onReturnToWorkspace: noop,
      }),
    );
    assert.match(clearErrZh, /还没有清空成功，内容仍然保留。请重试。/);
    assert.match(clearErrZh, /重试/);
    assert.match(clearErrZh, /回到工作区/);

    const clearErrEn = renderToStaticMarkup(
      React.createElement(GuestClearingScreen, {
        locale: 'en',
        error: 'GUEST_END_FAILED',
        onRetry: noop,
        onReturnToWorkspace: noop,
      }),
    );
    assert.match(clearErrEn, /Not cleared yet\. Your work is still here\. Please try again\./);
    assert.match(clearErrEn, /Retry/);
    assert.match(clearErrEn, /Return to workspace/);

    // Verify TopBarControls renders cleanly in default local mode
    const topBarHtml = renderToStaticMarkup(
      React.createElement(TopBarControls, {
        locale: 'zh',
        onToggleLocale: noop,
        modelConfigured: false,
        onOpenModelSetup: noop,
        langTestId: 'hub-language-toggle-btn',
        settingsTestId: 'hub-settings-btn',
        settingsDotTestId: 'hub-settings-status-dot',
      }),
    );
    assert.match(topBarHtml, /hub-settings-btn/);
    assert.equal(topBarHtml.includes('guest-session-control-btn'), false);
  });

  it('client wrappers send correct auth headers, credentials, and endGuestToken payloads', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      if (url.endsWith('/api/auth/guest')) {
        return new Response(
          JSON.stringify({
            token: 'fng_new_token',
            user: { uid: 'guest_00000000-0000-4000-8000-000000000001', email: null, displayName: null, photoURL: null, isGuest: true },
            guest: { expiresAt: '2026-12-26T00:00:00.000Z', idleTimeoutSec: 7200 },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/auth/guest/end')) {
        return new Response(JSON.stringify({ ok: true, status: 'cleared' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const api = createApiClient({ fetchImpl: mockFetch });
    setApiAuthTokenProvider(async () => 'should_not_be_sent_on_start');

    const started = await api.startGuestSession();
    assert.equal(started.token, 'fng_new_token');
    assert.equal(calls[0]!.url, '/api/auth/guest');
    assert.equal(calls[0]!.init?.credentials, 'same-origin');
    assert.equal(new Headers(calls[0]!.init?.headers).get('Authorization'), null);

    const ended = await api.endGuestSession('fng_active_token');
    assert.equal(ended.ok, true);
    assert.equal(calls[1]!.url, '/api/auth/guest/end');
    assert.equal(calls[1]!.init?.credentials, 'same-origin');
    assert.equal(new Headers(calls[1]!.init?.headers).get('Authorization'), 'Bearer fng_active_token');

    await api.createCloudSession('firebase_id_token_abc', 'fng_old_guest_token');
    assert.equal(calls[2]!.url, '/api/auth/session');
    assert.equal(calls[2]!.init?.credentials, 'same-origin');
    assert.equal(new Headers(calls[2]!.init?.headers).get('Authorization'), 'Bearer firebase_id_token_abc');
    assert.deepEqual(JSON.parse(String(calls[2]!.init?.body)), { endGuestToken: 'fng_old_guest_token' });

    // Without endGuestToken, no body is sent
    await api.createCloudSession('firebase_id_token_xyz', null);
    assert.equal(calls[3]!.init?.body, undefined);
  });

  it('failed endGuestSession leaves caller guest token untouched (retention safety)', async () => {
    const sStore = new MemoryStorage();
    writeGuestToken('fng_keep_on_failure', sStore);

    const failingFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ errorCode: 'GUEST_END_FAILED', message: 'Temporary error' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    const api = createApiClient({ fetchImpl: failingFetch });

    await assert.rejects(() => api.endGuestSession(readGuestToken(sStore)!));
    assert.equal(readGuestToken(sStore), 'fng_keep_on_failure');
  });

  it('fetchWithApiAuth notifies guest session ended subscribers on 401 GUEST_SESSION_ENDED while preserving body', async () => {
    let endedCount = 0;
    const unsub = subscribeGuestSessionEnded(() => {
      endedCount += 1;
    });

    try {
      setApiAuthTokenProvider(async () => 'fng_expired');
      const res1 = await fetchWithApiAuth(
        '/api/projects',
        undefined,
        async () =>
          new Response(JSON.stringify({ errorCode: 'GUEST_SESSION_ENDED', message: 'Ended' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
      );
      assert.equal(res1.status, 401);
      assert.equal(endedCount, 1);
      // Caller can still read JSON body intact because response was cloned
      const body1 = (await res1.json()) as { errorCode: string };
      assert.equal(body1.errorCode, 'GUEST_SESSION_ENDED');

      // Also detects `code: 'GUEST_SESSION_ENDED'`
      await fetchWithApiAuth(
        '/api/projects',
        undefined,
        async () =>
          new Response(JSON.stringify({ code: 'GUEST_SESSION_ENDED', message: 'Ended' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
      );
      assert.equal(endedCount, 2);

      // Does NOT fire on unrelated 401 errors
      await fetchWithApiAuth(
        '/api/projects',
        undefined,
        async () =>
          new Response(JSON.stringify({ errorCode: 'UNAUTHORIZED', message: 'Nope' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
      );
      assert.equal(endedCount, 2);
    } finally {
      unsub();
    }
  });

  it('guestMode.css hides all Spec §E5, Drive, and Sidekick setup selectors and adheres to visual rules', () => {
    const cssPath = path.resolve(process.cwd(), 'src/auth/guestMode.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const requiredSelectors = [
      'html[data-fn-guest="true"] [data-testid^="hub-visibility-project-"]',
      'html[data-fn-guest="true"] [data-testid="project-drive-btn"]',
      'html[data-fn-guest="true"] [data-testid="studio-save-drive-btn"]',
      'html[data-fn-guest="true"] [data-testid="synthesis-save-drive-btn"]',
      'html[data-fn-guest="true"] [data-testid="topnav-settings-btn"]',
      'html[data-fn-guest="true"] [data-testid="hub-settings-btn"]',
      'html[data-fn-guest="true"] [data-testid="add-source-tab-drive"]',
      'html[data-fn-guest="true"] [data-testid="sidekick-model-setup-card"]',
    ];
    for (const sel of requiredSelectors) {
      assert.equal(css.includes(sel), true, `Missing required guest hiding selector: ${sel}`);
    }
    assert.equal(/backdrop-filter\s*:/i.test(css), false, 'guestMode.css must not use backdrop-filter');
    assert.equal(/fonts\.googleapis\.com/i.test(css), false, 'guestMode.css must not load external fonts');
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
  });

  it('no guest auth file registers beforeunload or pagehide cleanup handlers', () => {
    for (const rel of [
      'src/auth/guestSession.ts',
      'src/auth/WelcomeGate.tsx',
      'src/auth/CloudAuthContext.tsx',
      'src/components/GuestSessionControl.tsx',
    ]) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(/\b(beforeunload|pagehide)\b/.test(src), false, `${rel} must not register beforeunload/pagehide handlers`);
    }
  });

  it('P1-1, P1-2, P2-3: renders fail-closed retry gates and distinguishes confirmed_retained vs unknown_status exit failure', () => {
    const cfgZh = renderToStaticMarkup(
      React.createElement(AuthRetryGateScreen, { mode: 'config_unavailable', onRetry: () => {}, locale: 'zh' }),
    );
    assert.match(cfgZh, /auth-config-retry-gate/);
    assert.match(cfgZh, /auth-config-retry-btn/);
    assert.match(cfgZh, /暂时无法连接 FieldNotes 服务/);

    const restoreEn = renderToStaticMarkup(
      React.createElement(AuthRetryGateScreen, { mode: 'guest_restore_unavailable', onRetry: () => {}, locale: 'en' }),
    );
    assert.match(restoreEn, /guest-restore-retry-gate/);
    assert.match(restoreEn, /guest-restore-retry-btn/);
    assert.match(restoreEn, /unsent drafts have been kept/);
    assert.equal(restoreEn.includes('has ended and its content was cleared'), false);

    // P2-3: confirmed_retained shows retention text AND Return to workspace button
    const retainedHtml = renderToStaticMarkup(
      React.createElement(GuestClearingScreen, {
        error: 'GUEST_END_FAILED',
        errorKind: 'confirmed_retained',
        onRetry: () => {},
        onReturnToWorkspace: () => {},
        locale: 'zh',
      }),
    );
    assert.match(retainedHtml, /还没有清空成功，内容仍然保留。请重试。/);
    assert.match(retainedHtml, /guest-clear-return-btn/);
    assert.match(retainedHtml, /guest-clear-retry-btn/);

    // P2-3: unknown_status (dropped response / network loss) uses honest copy and omits Return button
    const unknownZh = renderToStaticMarkup(
      React.createElement(GuestClearingScreen, {
        error: 'Failed to fetch',
        errorKind: 'unknown_status',
        onRetry: () => {},
        onReturnToWorkspace: () => {},
        locale: 'zh',
      }),
    );
    assert.match(unknownZh, /暂时无法确认是否已清空，请重试。/);
    assert.equal(unknownZh.includes('内容仍然保留'), false);
    assert.equal(unknownZh.includes('guest-clear-return-btn'), false);
    assert.match(unknownZh, /guest-clear-retry-btn/);

    const unknownEn = renderToStaticMarkup(
      React.createElement(GuestClearingScreen, {
        error: 'Failed to fetch',
        errorKind: 'unknown_status',
        onRetry: () => {},
        onReturnToWorkspace: () => {},
        locale: 'en',
      }),
    );
    assert.match(unknownEn, /Could not confirm whether your work was cleared\. Please try again\./);
    assert.equal(unknownEn.includes('guest-clear-return-btn'), false);
  });

  it('P1-3: BroadcastChannel session_ended carries token so sibling tabs sync matching sessions and ignore unrelated sessions', () => {
    const channelBus = new Map<string, Set<BroadcastChannelLike>>();
    class FakeChannel implements BroadcastChannelLike {
      name: string;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      private listeners = new Set<(event: { data: unknown }) => void>();
      constructor(name: string) {
        this.name = name;
        let peers = channelBus.get(name);
        if (!peers) {
          peers = new Set();
          channelBus.set(name, peers);
        }
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: { data: unknown }) => void) {
        this.listeners.add(listener);
      }
      removeEventListener(_type: 'message', listener: (event: { data: unknown }) => void) {
        this.listeners.delete(listener);
      }
      postMessage(message: unknown) {
        for (const peer of channelBus.get(this.name) ?? []) {
          if (peer === this) continue;
          peer.onmessage?.({ data: message });
          for (const l of (peer as FakeChannel).listeners) l({ data: message });
        }
      }
      close() {
        channelBus.get(this.name)?.delete(this);
      }
    }

    const receivedB: Array<{ reason: GuestNoticeKind; token?: string }> = [];
    const receivedC: Array<{ reason: GuestNoticeKind; token?: string }> = [];
    const bridgeA = createGuestBroadcastBridge({
      getToken: () => 'fng_session_alpha',
      onSessionEnded: () => {},
      BroadcastChannelImpl: FakeChannel,
    });
    const bridgeB = createGuestBroadcastBridge({
      getToken: () => 'fng_session_alpha',
      onSessionEnded: (reason, endedToken) => {
        if (endedToken && endedToken !== 'fng_session_alpha') return;
        receivedB.push({ reason, token: endedToken });
      },
      BroadcastChannelImpl: FakeChannel,
    });
    const bridgeC = createGuestBroadcastBridge({
      getToken: () => 'fng_session_beta',
      onSessionEnded: (reason, endedToken) => {
        if (endedToken && endedToken !== 'fng_session_beta') return;
        receivedC.push({ reason, token: endedToken });
      },
      BroadcastChannelImpl: FakeChannel,
    });

    try {
      bridgeA.broadcastSessionEnded('ended', 'fng_session_alpha');
      assert.deepEqual(receivedB, [{ reason: 'ended', token: 'fng_session_alpha' }]);
      assert.deepEqual(receivedC, [], 'Unrelated guest session tab must ignore ended broadcast for alpha');
    } finally {
      bridgeA.close();
      bridgeB.close();
      bridgeC.close();
    }
  });

  it('P1-2: treats incomplete 200 config (missing user) and generic 401 AUTH_REQUIRED as ambiguous, never confirmed termination', () => {
    // Incomplete or malformed 200 payloads -> ambiguous (must preserve drafts & stay on retry gate)
    assert.equal(classifyGuestRestoreConfigResponse({ mode: 'firebase' }), 'ambiguous');
    assert.equal(classifyGuestRestoreConfigResponse({ mode: 'firebase', user: undefined }), 'ambiguous');
    assert.equal(classifyGuestRestoreConfigResponse({ mode: 'firebase', user: {} }), 'ambiguous');
    assert.equal(
      classifyGuestRestoreConfigResponse({ mode: 'firebase', user: { uid: 'u-1', email: 'a@b.com', isGuest: false } }),
      'ambiguous',
    );
    assert.equal(classifyGuestRestoreConfigResponse({ mode: 'local', user: null }), 'ambiguous');
    assert.equal(classifyGuestRestoreConfigResponse(null), 'ambiguous');

    // Only explicit `{ mode: 'firebase', user: null }` is definitive ended
    assert.equal(classifyGuestRestoreConfigResponse({ mode: 'firebase', user: null }), 'ended');
    // Valid guest user object is active
    assert.equal(
      classifyGuestRestoreConfigResponse({
        mode: 'firebase',
        user: { uid: 'guest_00000000-0000-4000-8000-000000000001', email: null, displayName: null, photoURL: null, isGuest: true },
      }),
      'active',
    );

    // Only explicit 401 GUEST_SESSION_ENDED confirms termination; generic 401 AUTH_REQUIRED is NOT definitive
    assert.equal(
      isDefinitiveGuestTerminationError(new ApiHttpError(401, 'Ended', { errorCode: 'GUEST_SESSION_ENDED' })),
      true,
    );
    assert.equal(
      isDefinitiveGuestTerminationError(new ApiHttpError(401, 'Auth required', { errorCode: 'AUTH_REQUIRED' })),
      false,
    );
    assert.equal(
      isDefinitiveGuestTerminationError(new ApiHttpError(401, 'Unauthorized', { errorCode: 'UNAUTHORIZED' })),
      false,
    );
    assert.equal(
      isDefinitiveGuestTerminationError(new ApiHttpError(503, 'Service unavailable', { errorCode: 'GUEST_SESSION_ENDED' })),
      false,
    );
  });
});
