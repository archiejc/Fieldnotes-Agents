import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  GOOGLE_DRIVE_SCOPES,
  clearExpiredDriveAccessToken,
  clearGoogleDriveClientConfig,
  getDriveAuthSnapshot,
  getGoogleDriveAccessToken,
  googleDriveLogout,
  googleDriveSignIn,
  initDriveAuth,
  refreshDriveAuthStatus,
  resetDriveAuthStateForTest,
  saveGoogleDriveClientConfig,
  setDriveAuthFetchForTest,
  setDriveAuthPollIntervalForTest,
  subscribeDriveAuth,
  type DriveAuthSnapshot,
} from './googleDriveAuth';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('googleDriveAuth — Desktop Loopback PKCE OAuth Client', () => {
  afterEach(() => {
    resetDriveAuthStateForTest();
  });

  it('exposes clean SSR default snapshot and removes all Firebase imports and applet session errors', async () => {
    const snap = getDriveAuthSnapshot();
    assert.equal(snap.configured, true);
    assert.equal(snap.statusLoaded, false);
    assert.equal(snap.connected, false);
    assert.equal(snap.authInProgress, false);
    assert.equal(snap.needsAuth, true);
    assert.equal(snap.hasAccessToken, false);
    assert.equal(snap.user, null);
    assert.equal(snap.authUrl, null);
    assert.deepEqual(GOOGLE_DRIVE_SCOPES, [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/drive',
    ]);
    assert.equal(await getGoogleDriveAccessToken(), null);

    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/lib/googleDriveAuth.ts'),
      'utf8',
    );
    assert.equal(src.includes('firebase/app'), false);
    assert.equal(src.includes('firebase/auth'), false);
    assert.equal(
      src.includes('Google Sign-In is only available in an interactive browser session.'),
      false,
    );
  });

  it('hydrates auth status via /api/google-drive/auth/status and notifies initDriveAuth subscribers', async () => {
    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      assert.equal(url, '/api/google-drive/auth/status');
      return jsonResponse({
        configured: true,
        connected: true,
        authInProgress: false,
        user: {
          email: 'researcher@example.org',
          displayName: 'Field Researcher',
          photoUrl: 'https://example.org/avatar.png',
        },
        scopes: ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive'],
        configSource: 'bundled',
        clientIdHint: '1234...apps.googleusercontent.com',
      });
    });

    let successUserEmail: string | null = null;
    let failureCount = 0;
    const unsub = initDriveAuth(
      (user) => {
        successUserEmail = user.email;
      },
      () => {
        failureCount += 1;
      },
    );

    await new Promise((r) => setTimeout(r, 15));
    unsub();

    const snap = getDriveAuthSnapshot();
    assert.equal(snap.statusLoaded, true);
    assert.equal(snap.configured, true);
    assert.equal(snap.connected, true);
    assert.equal(snap.needsAuth, false);
    assert.equal(snap.configSource, 'bundled');
    assert.equal(snap.user?.email, 'researcher@example.org');
    assert.equal(snap.user?.displayName, 'Field Researcher');
    assert.equal(snap.user?.photoURL, 'https://example.org/avatar.png');
    assert.equal(successUserEmail, 'researcher@example.org');
    assert.ok(failureCount >= 1);
  });

  it('googleDriveSignIn calls /start, opens authUrl in browser, polls /status, and caches /token', async () => {
    setDriveAuthPollIntervalForTest(2);
    const openedWindows: Array<{ url: string; target?: string; features?: string }> = [];
    const origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      open: (url: string, target?: string, features?: string) => {
        openedWindows.push({ url, target, features });
        return null;
      },
    };

    const snapshotsSeen: DriveAuthSnapshot[] = [];
    const unsub = subscribeDriveAuth((s) => snapshotsSeen.push(s));

    let statusPollCount = 0;
    const calls: string[] = [];

    try {
      setDriveAuthFetchForTest(async (input, init) => {
        const url = String(input);
        calls.push(`${init?.method ?? 'GET'} ${url}`);

        if (url === '/api/google-drive/auth/start') {
          return jsonResponse({
            authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
            attemptId: 'att-1',
            redirectUri: 'http://127.0.0.1:43210/oauth2callback',
            expiresAt: Date.now() + 180_000,
          });
        }
        if (url === '/api/google-drive/auth/status') {
          statusPollCount += 1;
          if (statusPollCount === 1) {
            return jsonResponse({
              configured: true,
              connected: false,
              authInProgress: true,
              user: null,
              scopes: [],
              configSource: 'user_file',
            });
          }
          return jsonResponse({
            configured: true,
            connected: true,
            authInProgress: false,
            user: {
              email: 'lin@fieldnotes.dev',
              displayName: 'Lin',
              photoUrl: null,
            },
            scopes: ['https://www.googleapis.com/auth/drive'],
            configSource: 'user_file',
          });
        }
        if (url === '/api/google-drive/auth/token') {
          return jsonResponse({
            accessToken: 'ya29.fresh-loopback-token',
            expiresAt: Date.now() + 3600_000,
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const result = await googleDriveSignIn();
      assert.equal(result.accessToken, 'ya29.fresh-loopback-token');
      assert.equal(result.user.email, 'lin@fieldnotes.dev');
      assert.equal(openedWindows.length, 1);
      assert.deepEqual(openedWindows[0], {
        url: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
        target: '_blank',
        features: 'noopener,noreferrer',
      });

      assert.ok(
        snapshotsSeen.some(
          (s) =>
            s.authInProgress === true &&
            s.authUrl === 'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
        ),
      );

      const finalSnap = getDriveAuthSnapshot();
      assert.equal(finalSnap.connected, true);
      assert.equal(finalSnap.needsAuth, false);
      assert.equal(finalSnap.hasAccessToken, true);
      assert.equal(finalSnap.authInProgress, false);
      assert.equal(finalSnap.authUrl, null);
    } finally {
      unsub();
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWindow;
      }
    }
  });

  it('handles unconfigured /start error and denied callback errors cleanly', async () => {
    setDriveAuthPollIntervalForTest(2);

    setDriveAuthFetchForTest(async () =>
      jsonResponse(
        {
          error: 'GOOGLE_DRIVE_NOT_CONFIGURED',
          message: 'OAuth client ID is not configured.',
        },
        400,
      ),
    );

    await assert.rejects(() => googleDriveSignIn(), /OAuth client ID is not configured/);
    assert.equal(getDriveAuthSnapshot().configured, false);
    assert.equal(getDriveAuthSnapshot().statusLoaded, true);

    resetDriveAuthStateForTest();
    setDriveAuthPollIntervalForTest(2);
    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      if (url === '/api/google-drive/auth/start') {
        return jsonResponse({
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=xyz',
          attemptId: 'att-2',
          redirectUri: 'http://127.0.0.1:43211/oauth2callback',
          expiresAt: Date.now() + 180_000,
        });
      }
      return jsonResponse({
        configured: true,
        connected: false,
        authInProgress: false,
        user: null,
        scopes: [],
        configSource: 'env',
        error: 'access_denied',
      });
    });

    await assert.rejects(() => googleDriveSignIn(), /access_denied/);
    const snap = getDriveAuthSnapshot();
    assert.equal(snap.connected, false);
    assert.equal(snap.authInProgress, false);
    assert.equal(snap.authUrl, null);
    assert.equal(snap.error, 'access_denied');
  });

  it('caches token until 30s before expiresAt, supports forceRefresh=1, marks connected=false on 401, and preserves connected on 503', async () => {
    let tokenCalls = 0;
    let mode: 'valid' | 'expiring' | '503' | '401' = 'valid';

    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      tokenCalls += 1;
      if (mode === 'valid') {
        assert.equal(url, '/api/google-drive/auth/token');
        return jsonResponse({
          accessToken: 'tok-cached',
          expiresAt: Date.now() + 120_000,
        });
      }
      if (mode === 'expiring') {
        return jsonResponse({
          accessToken: `tok-${tokenCalls}`,
          expiresAt: Date.now() + 10_000, // inside 30s buffer!
        });
      }
      if (mode === '503') {
        return jsonResponse({ error: 'Upstream unavailable' }, 503);
      }
      return jsonResponse({ error: 'GOOGLE_DRIVE_TOKEN_REVOKED', message: 'Revoked' }, 401);
    });

    // First fetch caches tok-cached; second call hits memory cache
    assert.equal(await getGoogleDriveAccessToken(), 'tok-cached');
    assert.equal(await getGoogleDriveAccessToken(), 'tok-cached');
    assert.equal(tokenCalls, 1);

    // forceRefresh=1 bypasses cache
    mode = 'expiring';
    assert.equal(
      await getGoogleDriveAccessToken({ forceRefresh: true }),
      'tok-2',
    );
    assert.equal(tokenCalls, 2);

    // Since expiresAt was within 30s buffer, next normal call refreshes automatically
    assert.equal(await getGoogleDriveAccessToken(), 'tok-3');
    assert.equal(tokenCalls, 3);

    // Transient 503 error throws but preserves connected=true!
    mode = '503';
    await assert.rejects(
      () => getGoogleDriveAccessToken({ forceRefresh: true }),
      /Upstream unavailable/,
    );
    assert.equal(getDriveAuthSnapshot().connected, true);

    // 401 resets connected=false and returns null
    mode = '401';
    assert.equal(await getGoogleDriveAccessToken({ forceRefresh: true }), null);
    assert.equal(getDriveAuthSnapshot().connected, false);
    assert.equal(getDriveAuthSnapshot().needsAuth, true);
    assert.equal(getDriveAuthSnapshot().hasAccessToken, false);
  });

  it('supports saveGoogleDriveClientConfig, clearGoogleDriveClientConfig, clearExpiredDriveAccessToken, and googleDriveLogout', async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    setDriveAuthFetchForTest(async (input, init) => {
      const url = String(input);
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, body: parsedBody });

      if (url === '/api/google-drive/auth/client-config') {
        if (parsedBody?.clear) {
          return jsonResponse({
            ok: true,
            status: {
              configured: false,
              connected: false,
              authInProgress: false,
              user: null,
              scopes: [],
              configSource: 'none',
            },
          });
        }
        return jsonResponse({
          ok: true,
          status: {
            configured: true,
            connected: false,
            authInProgress: false,
            user: null,
            scopes: [],
            configSource: 'user_file',
            clientIdHint: 'custom...apps.googleusercontent.com',
          },
        });
      }
      if (url.startsWith('/api/google-drive/auth/token')) {
        return jsonResponse({
          accessToken: 'tok-live',
          expiresAt: Date.now() + 120_000,
        });
      }
      if (url === '/api/google-drive/auth/logout') {
        return jsonResponse({
          ok: true,
          status: {
            configured: true,
            connected: false,
            authInProgress: false,
            user: null,
            scopes: [],
            configSource: 'user_file',
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const saved = await saveGoogleDriveClientConfig({
      clientId: 'custom-client.apps.googleusercontent.com',
      clientSecret: 'secret-123',
    });
    assert.equal(saved.configured, true);
    assert.equal(saved.configSource, 'user_file');
    assert.equal(saved.clientIdHint, 'custom...apps.googleusercontent.com');

    // When statusLoaded && !connected, normal getGoogleDriveAccessToken() short-circuits to null
    assert.equal(await getGoogleDriveAccessToken(), null);

    // Explicit forceRefresh fetches /token and establishes connected session
    assert.equal(
      await getGoogleDriveAccessToken({ forceRefresh: true }),
      'tok-live',
    );
    assert.equal(getDriveAuthSnapshot().connected, true);

    clearExpiredDriveAccessToken();
    assert.equal(getDriveAuthSnapshot().connected, false);
    assert.equal(getDriveAuthSnapshot().needsAuth, true);
    assert.equal(getDriveAuthSnapshot().hasAccessToken, false);

    assert.equal(
      await getGoogleDriveAccessToken({ forceRefresh: true }),
      'tok-live',
    );
    await googleDriveLogout();
    assert.equal(getDriveAuthSnapshot().connected, false);
    assert.equal(getDriveAuthSnapshot().configured, true);

    const cleared = await clearGoogleDriveClientConfig();
    assert.equal(cleared.configured, false);
    assert.equal(cleared.configSource, 'none');
    assert.ok(
      requests.some(
        (r) =>
          r.url === '/api/google-drive/auth/client-config' &&
          (r.body as { clear?: boolean })?.clear === true,
      ),
    );
  });

  it('B01 regression: keeps connecting across delayed exchanging_token poll ticks when window.open returns null and transitions once to connected', async () => {
    setDriveAuthPollIntervalForTest(15);
    const origWindow = (globalThis as Record<string, unknown>).window;
    let windowOpenCount = 0;
    (globalThis as Record<string, unknown>).window = {
      open: () => {
        windowOpenCount += 1;
        return null;
      },
    };

    const snapshotsSeen: DriveAuthSnapshot[] = [];
    const unsub = subscribeDriveAuth((snap) => snapshotsSeen.push(snap));

    const attemptId = 'att-b01-1850ms';
    let pollCount = 0;

    try {
      setDriveAuthFetchForTest(async (input) => {
        const url = String(input);
        if (url === '/api/google-drive/auth/start') {
          return jsonResponse({
            authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=b01',
            attemptId,
            redirectUri: 'http://127.0.0.1:44123/oauth2callback',
            expiresAt: Date.now() + 180_000,
          });
        }
        if (url === '/api/google-drive/auth/status') {
          pollCount += 1;
          // Tick 1 (~800ms): waiting_callback
          if (pollCount === 1) {
            return jsonResponse({
              configured: true,
              connected: false,
              authInProgress: true,
              attemptId,
              authStage: 'waiting_callback',
              errorCode: null,
              user: null,
              scopes: [],
              configSource: 'bundled',
            });
          }
          // Ticks 2-3 (~800ms + ~1600ms inside 1,850ms token exchange + userinfo delay): exchanging_token
          if (pollCount <= 3) {
            return jsonResponse({
              configured: true,
              connected: false,
              authInProgress: true,
              attemptId,
              authStage: 'exchanging_token',
              errorCode: null,
              user: null,
              scopes: [],
              configSource: 'bundled',
            });
          }
          // Tick 4 (~2400ms after 1,850ms delay completes): succeeded
          return jsonResponse({
            configured: true,
            connected: true,
            authInProgress: false,
            attemptId,
            authStage: 'succeeded',
            errorCode: null,
            user: {
              email: 'researcher@fieldnotes.dev',
              displayName: 'Field Researcher',
              photoUrl: null,
            },
            scopes: ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive'],
            configSource: 'bundled',
          });
        }
        if (url === '/api/google-drive/auth/token') {
          return jsonResponse({
            accessToken: 'ya29.b01-verified-token',
            expiresAt: Date.now() + 3600_000,
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const result = await googleDriveSignIn();
      assert.equal(windowOpenCount, 1);
      assert.equal(pollCount, 4);
      assert.equal(result.accessToken, 'ya29.b01-verified-token');
      assert.equal(result.user.email, 'researcher@fieldnotes.dev');

      // Must stay in connecting state with fallback authUrl preserved during exchanging_token ticks
      const exchangingSnapshots = snapshotsSeen.filter(
        (s) =>
          s.connected === false &&
          s.authInProgress === true &&
          s.authStage === 'exchanging_token' &&
          s.attemptId === attemptId &&
          s.authUrl === 'https://accounts.google.com/o/oauth2/v2/auth?state=b01',
      );
      assert.equal(exchangingSnapshots.length, 2);

      // Must transition from connected=false to connected=true exactly once
      let transitionsToConnected = 0;
      for (let i = 1; i < snapshotsSeen.length; i += 1) {
        if (!snapshotsSeen[i - 1]!.connected && snapshotsSeen[i]!.connected) {
          transitionsToConnected += 1;
        }
      }
      assert.equal(transitionsToConnected, 1);

      const finalSnap = getDriveAuthSnapshot();
      assert.equal(finalSnap.connected, true);
      assert.equal(finalSnap.authInProgress, false);
      assert.equal(finalSnap.authStage, 'succeeded');
      assert.equal(finalSnap.attemptId, attemptId);
      assert.equal(finalSnap.errorCode, null);
      assert.equal(finalSnap.authUrl, null);
      assert.equal(finalSnap.hasAccessToken, true);
    } finally {
      unsub();
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWindow;
      }
    }
  });

  it('keeps polling when attemptId matches waiting_callback/exchanging_token even if authInProgress is false, ignores unrelated active attempt connected flag, and throws on terminal failed stage', async () => {
    setDriveAuthPollIntervalForTest(5);
    const attemptId = 'att-target-1';
    let poll = 0;

    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      if (url === '/api/google-drive/auth/start') {
        return jsonResponse({
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=target1',
          attemptId,
          redirectUri: 'http://127.0.0.1:44124/oauth2callback',
          expiresAt: Date.now() + 180_000,
        });
      }
      if (url === '/api/google-drive/auth/status') {
        poll += 1;
        if (poll === 1) {
          // Unrelated active attempt must NOT resolve target attempt prematurely
          return jsonResponse({
            configured: true,
            connected: true,
            authInProgress: true,
            attemptId: 'att-unrelated-999',
            authStage: 'waiting_callback',
            user: { email: 'other@example.org', displayName: 'Other', photoUrl: null },
            scopes: [],
            configSource: 'env',
          });
        }
        if (poll === 2) {
          // Target attempt in exchanging_token must keep polling even if authInProgress=false
          return jsonResponse({
            configured: true,
            connected: false,
            authInProgress: false,
            attemptId,
            authStage: 'exchanging_token',
            user: null,
            scopes: [],
            configSource: 'env',
          });
        }
        return jsonResponse({
          configured: true,
          connected: false,
          authInProgress: false,
          attemptId,
          authStage: 'failed',
          errorCode: 'token_exchange_failed',
          error: 'Google OAuth token exchange failed.',
          user: null,
          scopes: [],
          configSource: 'env',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await assert.rejects(
      () => googleDriveSignIn(),
      /Google OAuth token exchange failed/,
    );
    assert.equal(poll, 3);
    const snap = getDriveAuthSnapshot();
    assert.equal(snap.connected, false);
    assert.equal(snap.authInProgress, false);
    assert.equal(snap.authStage, 'failed');
    assert.equal(snap.errorCode, 'token_exchange_failed');
  });
});
