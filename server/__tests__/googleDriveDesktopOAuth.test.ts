import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isForbiddenPurpleOklch } from '../../src/lib/designTokens';
import { createApp, type AppInstance } from '../app';
import { createDesktopBackendController } from '../desktop/desktopLifecycle';
import {
  createGoogleDriveDesktopOAuthService,
  GOOGLE_DRIVE_OAUTH_SCOPES,
  renderGoogleDriveOAuthCallbackHtml,
  type GoogleDriveSecretProtector,
} from '../googleDrive/desktopOAuth';
import { computeDataDirHash } from '../instanceRegistry';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const CLEAN_ENV_BASE: Record<string, string | undefined> = {
  NODE_ENV: 'test',
  DISABLE_HMR: 'true',
  FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: '',
  FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET: '',
  GOOGLE_OAUTH_CLIENT_ID: '',
  GOOGLE_OAUTH_CLIENT_SECRET: '',
  FIELDNOTES_MASTER_KEY: '',
};

async function startAppHttpServer(appInstance: AppInstance): Promise<{
  origin: string;
  closeServer: () => Promise<void>;
}> {
  const server = http.createServer(appInstance.app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    closeServer: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

async function isLoopbackPortOpen(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(300);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function createFetchResponse(status: number, body: unknown): globalThis.Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Google Drive Desktop Loopback PKCE OAuth 2.0 Backend', () => {
  it('completes live PKCE S256 loopback flow via /api/google-drive/auth/*, verifies constant-time state, focuses window, persists 0600 encrypted creds, and closes loopback server', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-e2e-'));
    const dataDir = path.join(tmpDir, 'data');
    let focusCalls = 0;
    const tokenRequests: Array<{ url: string; params: URLSearchParams }> = [];
    const userinfoAuthHeaders: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const params = new URLSearchParams(rawBody);
        tokenRequests.push({ url, params });
        return createFetchResponse(200, {
          access_token: 'ya29.mock-initial-access-token',
          refresh_token: '1//mock-initial-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: GOOGLE_DRIVE_OAUTH_SCOPES.join(' '),
        });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        const headers = new Headers(init?.headers);
        userinfoAuthHeaders.push(headers.get('authorization') ?? '');
        return createFetchResponse(200, {
          email: 'researcher@example.edu',
          name: 'Field Researcher',
          picture: 'https://lh3.googleusercontent.com/a/mock-avatar',
        });
      }
      throw new Error(`Unexpected external fetch URL: ${url}`);
    };

    const appInstance = await createApp({
      dataDir,
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
      masterKey: 'test-master-key-for-gdrive-e2e',
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: '123456789012-desktopclient.apps.googleusercontent.com',
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET: 'mock-desktop-client-secret',
      },
      onOAuthFocusMainWindow: () => {
        focusCalls += 1;
      },
      googleDriveFetchFn: mockFetch,
    });
    const { origin, closeServer } = await startAppHttpServer(appInstance);

    try {
      // 1. Initial status
      const statusRes0 = await fetch(`${origin}/api/google-drive/auth/status`);
      assert.equal(statusRes0.status, 200);
      const status0 = (await statusRes0.json()) as Record<string, unknown>;
      assert.equal(status0.configured, true);
      assert.equal(status0.connected, false);
      assert.equal(status0.authInProgress, false);
      assert.equal(status0.configSource, 'env');
      assert.equal(status0.user, null);
      assert.ok(typeof status0.clientIdHint === 'string' && status0.clientIdHint.length > 0);
      assert.equal('clientSecret' in status0, false);

      // 2. Start OAuth flow
      const startRes = await fetch(`${origin}/api/google-drive/auth/start`, {
        method: 'POST',
      });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as {
        authUrl: string;
        attemptId: string;
        redirectUri: string;
        expiresAt: number;
      };
      assert.ok(started.attemptId.length > 0);
      assert.ok(started.expiresAt > Date.now());

      const parsedAuthUrl = new URL(started.authUrl);
      assert.equal(parsedAuthUrl.origin, 'https://accounts.google.com');
      assert.equal(parsedAuthUrl.pathname, '/o/oauth2/v2/auth');
      assert.equal(
        parsedAuthUrl.searchParams.get('client_id'),
        '123456789012-desktopclient.apps.googleusercontent.com',
      );
      assert.equal(parsedAuthUrl.searchParams.get('response_type'), 'code');
      assert.equal(parsedAuthUrl.searchParams.get('access_type'), 'offline');
      assert.equal(parsedAuthUrl.searchParams.get('prompt'), 'consent');
      assert.equal(parsedAuthUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(
        parsedAuthUrl.searchParams.get('scope'),
        'openid email profile https://www.googleapis.com/auth/drive',
      );
      assert.equal(parsedAuthUrl.searchParams.get('redirect_uri'), started.redirectUri);

      const redirectUrl = new URL(started.redirectUri);
      assert.equal(redirectUrl.hostname, '127.0.0.1');
      assert.equal(redirectUrl.pathname, '/oauth2callback');
      const loopbackPort = Number(redirectUrl.port);
      assert.ok(loopbackPort > 0);
      assert.equal(await isLoopbackPortOpen(loopbackPort), true);

      const state = parsedAuthUrl.searchParams.get('state')!;
      const codeChallenge = parsedAuthUrl.searchParams.get('code_challenge')!;
      assert.ok(state.length >= 40);
      assert.ok(codeChallenge.length >= 40);

      // Status now shows authInProgress === true
      const inProgressStatus = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as { authInProgress: boolean };
      assert.equal(inProgressStatus.authInProgress, true);

      // Browser /favicon.ico probe must NOT cancel or fail the active attempt
      const faviconUrl = new URL('/favicon.ico', started.redirectUri).toString();
      const faviconRes = await fetch(faviconUrl);
      assert.equal(faviconRes.status, 204);

      // 3. State mismatch rejection (different length and same length)
      const badStateRes1 = await fetch(
        `${started.redirectUri}?code=auth-code-1&state=wrong-short`,
      );
      assert.equal(badStateRes1.status, 400);
      assert.equal(tokenRequests.length, 0);

      const tamperedSameLen =
        (state[0] === 'A' ? 'B' : 'A') + state.slice(1);
      const badStateRes2 = await fetch(
        `${started.redirectUri}?code=auth-code-1&state=${encodeURIComponent(tamperedSameLen)}`,
      );
      assert.equal(badStateRes2.status, 400);
      assert.equal(tokenRequests.length, 0);

      // Missing state rejection
      const missingStateRes = await fetch(`${started.redirectUri}?code=auth-code-1`);
      assert.equal(missingStateRes.status, 400);
      assert.equal(tokenRequests.length, 0);

      // 4. Legitimate loopback callback completes exchange
      const callbackRes = await fetch(
        `${started.redirectUri}?code=valid-auth-code-42&state=${encodeURIComponent(state)}`,
      );
      assert.equal(callbackRes.status, 200);
      const callbackHtml = await callbackRes.text();
      assert.ok(callbackHtml.includes('已连接 Google 云端硬盘，请返回 FieldNotes 继续使用'));
      assert.ok(callbackHtml.includes('Google Drive connected — return to FieldNotes to continue'));
      assert.ok(callbackHtml.includes('prefers-color-scheme: dark'));
      assert.equal(focusCalls, 1);

      // Verify PKCE S256 verifier matches challenge sent to Google
      assert.equal(tokenRequests.length, 1);
      const tokenParams = tokenRequests[0]!.params;
      assert.equal(tokenParams.get('grant_type'), 'authorization_code');
      assert.equal(tokenParams.get('code'), 'valid-auth-code-42');
      assert.equal(tokenParams.get('redirect_uri'), started.redirectUri);
      assert.equal(tokenParams.get('client_secret'), 'mock-desktop-client-secret');
      const codeVerifier = tokenParams.get('code_verifier')!;
      const expectedChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier, 'ascii')
        .digest('base64url');
      assert.equal(expectedChallenge, codeChallenge);
      assert.deepEqual(userinfoAuthHeaders, ['Bearer ya29.mock-initial-access-token']);

      // Loopback server closed cleanly after response
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(await isLoopbackPortOpen(loopbackPort), false);

      // 5. Status & token endpoints reflect connected user
      const statusRes1 = await fetch(`${origin}/api/google-drive/auth/status`);
      assert.equal(statusRes1.status, 200);
      const status1 = (await statusRes1.json()) as {
        connected: boolean;
        authInProgress: boolean;
        user: { email: string | null; displayName: string | null; photoUrl: string | null } | null;
        scopes: string[];
      };
      assert.equal(status1.connected, true);
      assert.equal(status1.authInProgress, false);
      assert.deepEqual(status1.user, {
        email: 'researcher@example.edu',
        displayName: 'Field Researcher',
        photoUrl: 'https://lh3.googleusercontent.com/a/mock-avatar',
      });
      assert.deepEqual(status1.scopes, [...GOOGLE_DRIVE_OAUTH_SCOPES]);

      const tokenEndpointRes = await fetch(`${origin}/api/google-drive/auth/token`);
      assert.equal(tokenEndpointRes.status, 200);
      const tokenPayload = (await tokenEndpointRes.json()) as {
        accessToken: string;
        expiresAt: number;
      };
      assert.equal(tokenPayload.accessToken, 'ya29.mock-initial-access-token');
      assert.ok(tokenPayload.expiresAt > Date.now());

      // 6. Encrypted credentials file exists in dataDir with 0o600 and zero plaintext secrets
      const credFilePath = path.join(dataDir, 'google-drive-credentials.enc.json');
      const credStat = await fs.stat(credFilePath);
      assert.equal(credStat.mode & 0o777, 0o600);
      const credRaw = await fs.readFile(credFilePath, 'utf8');
      const credJson = JSON.parse(credRaw) as { scheme: string; payload: string };
      assert.equal(credJson.scheme, 'aes-256-gcm');
      assert.equal(credRaw.includes('ya29.mock-initial-access-token'), false);
      assert.equal(credRaw.includes('1//mock-initial-refresh-token'), false);
      assert.equal(credRaw.includes('researcher@example.edu'), false);

      // Verify constant-time comparison is used in source
      const src = await fs.readFile(
        path.join(REPO_ROOT, 'server', 'googleDrive', 'desktopOAuth.ts'),
        'utf8',
      );
      assert.ok(src.includes('crypto.timingSafeEqual'));
    } finally {
      await closeServer();
      await appInstance.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles ?error=access_denied cleanly and closes previous unfinished loopback server when startAuth() restarts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-err-'));
    const svc = createGoogleDriveDesktopOAuthService({
      baseDataDir: tmpDir,
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-err-test.apps.googleusercontent.com',
      },
      fetchFn: async () => {
        throw new Error('Token endpoint should not be called on error=access_denied');
      },
    });

    try {
      const first = await svc.startAuth();
      const firstPort = Number(new URL(first.redirectUri).port);
      assert.equal(await isLoopbackPortOpen(firstPort), true);

      // Starting a second auth cleanly closes the first loopback server
      const second = await svc.startAuth();
      const secondPort = Number(new URL(second.redirectUri).port);
      assert.notEqual(secondPort, firstPort);
      assert.equal(await isLoopbackPortOpen(firstPort), false);
      assert.equal(await isLoopbackPortOpen(secondPort), true);

      const secondState = new URL(second.authUrl).searchParams.get('state')!;
      const deniedRes = await fetch(
        `${second.redirectUri}?error=access_denied&state=${encodeURIComponent(secondState)}`,
      );
      assert.equal(deniedRes.status, 400);
      const deniedHtml = await deniedRes.text();
      assert.ok(deniedHtml.includes('access_denied'));
      assert.ok(deniedHtml.includes('Google 云端硬盘授权未完成'));

      const status = svc.getStatus();
      assert.equal(status.connected, false);
      assert.equal(status.authInProgress, false);
      assert.match(status.error ?? '', /access_denied/);

      await new Promise((r) => setTimeout(r, 40));
      assert.equal(await isLoopbackPortOpen(secondPort), false);
    } finally {
      await svc.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists credentials across restart using AES-256-GCM fallback AND prefers secretProtector (Buffer & string) when available', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-persist-'));
    const dataDirAes = path.join(tmpDir, 'aes');
    const dataDirProtector = path.join(tmpDir, 'protector');

    const mockAuthFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createFetchResponse(200, {
          access_token: 'ya29.mock-persisted-access',
          refresh_token: '1//mock-persisted-refresh',
          expires_in: 3600,
          scope: GOOGLE_DRIVE_OAUTH_SCOPES.join(' '),
        });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return createFetchResponse(200, {
          email: 'persist@example.com',
          name: 'Persist User',
          picture: null,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    try {
      // Case A: AES-256-GCM when protector is unavailable
      const svcAes1 = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDirAes,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-aes.apps.googleusercontent.com',
        },
        secretProtector: {
          isAvailable: () => false,
          encryptString: () => {
            throw new Error('Should not be called when unavailable');
          },
          decryptString: () => {
            throw new Error('Should not be called when unavailable');
          },
        },
        fetchFn: mockAuthFetch,
      });

      const startedAes = await svcAes1.startAuth();
      const stateAes = new URL(startedAes.authUrl).searchParams.get('state')!;
      const cbAes = await fetch(
        `${startedAes.redirectUri}?code=code-aes&state=${encodeURIComponent(stateAes)}`,
      );
      assert.equal(cbAes.status, 200);
      await svcAes1.close();

      // Re-instantiate new service pointing at same dataDir (simulating app restart)
      const svcAes2 = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDirAes,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-aes.apps.googleusercontent.com',
        },
        fetchFn: mockAuthFetch,
      });
      const restoredStatus = svcAes2.getStatus();
      assert.equal(restoredStatus.connected, true);
      assert.equal(restoredStatus.user?.email, 'persist@example.com');
      const restoredToken = await svcAes2.getAccessToken();
      assert.equal(restoredToken.accessToken, 'ya29.mock-persisted-access');
      await svcAes2.close();

      // Case B: secretProtector returning Buffer (like Electron safeStorage)
      let encryptCalls = 0;
      let decryptCalls = 0;
      const xorKey = 0x5a;
      const bufferProtector: GoogleDriveSecretProtector = {
        isAvailable: () => true,
        encryptString: (plaintext) => {
          encryptCalls += 1;
          const raw = Buffer.from(plaintext, 'utf8');
          return Buffer.from(raw.map((b) => b ^ xorKey));
        },
        decryptString: (payload) => {
          decryptCalls += 1;
          const buf = Buffer.isBuffer(payload)
            ? payload
            : Buffer.from(payload, 'base64');
          return Buffer.from(buf.map((b) => b ^ xorKey)).toString('utf8');
        },
      };

      const svcProt1 = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDirProtector,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-prot.apps.googleusercontent.com',
        },
        secretProtector: bufferProtector,
        fetchFn: mockAuthFetch,
      });

      const startedProt = await svcProt1.startAuth();
      const stateProt = new URL(startedProt.authUrl).searchParams.get('state')!;
      const cbProt = await fetch(
        `${startedProt.redirectUri}?code=code-prot&state=${encodeURIComponent(stateProt)}`,
      );
      assert.equal(cbProt.status, 200);
      assert.equal(encryptCalls, 1);
      await svcProt1.close();

      const protFile = path.join(dataDirProtector, 'google-drive-credentials.enc.json');
      const protStat = await fs.stat(protFile);
      assert.equal(protStat.mode & 0o777, 0o600);
      const protParsed = JSON.parse(await fs.readFile(protFile, 'utf8')) as {
        scheme: string;
        payloadEncoding: string;
      };
      assert.equal(protParsed.scheme, 'protector');
      assert.equal(protParsed.payloadEncoding, 'base64');

      // Re-open with same bufferProtector -> decrypts cleanly
      const svcProt2 = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDirProtector,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-prot.apps.googleusercontent.com',
        },
        secretProtector: bufferProtector,
        fetchFn: mockAuthFetch,
      });
      assert.equal(svcProt2.getStatus().connected, true);
      assert.equal(decryptCalls, 1);
      assert.equal((await svcProt2.getAccessToken()).accessToken, 'ya29.mock-persisted-access');
      await svcProt2.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('performs singleflight concurrent refresh, respects ?forceRefresh=1, preserves credentials on 503, and wipes on invalid_grant', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-refresh-'));
    const dataDir = path.join(tmpDir, 'data');

    let refreshMode: 'ok' | '503' | 'network_err' | 'invalid_grant' = 'ok';
    let refreshCallCount = 0;
    let initialLoginDone = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code') {
          initialLoginDone = true;
          return createFetchResponse(200, {
            access_token: 'ya29.mock-cached-token',
            refresh_token: '1//mock-stable-refresh-token',
            expires_in: 3600,
            scope: GOOGLE_DRIVE_OAUTH_SCOPES.join(' '),
          });
        }
        if (grantType === 'refresh_token') {
          refreshCallCount += 1;
          await new Promise((r) => setTimeout(r, 35));
          if (refreshMode === '503') {
            return createFetchResponse(503, { error: 'temporarily_unavailable' });
          }
          if (refreshMode === 'network_err') {
            throw new TypeError('network down');
          }
          if (refreshMode === 'invalid_grant') {
            return createFetchResponse(400, {
              error: 'invalid_grant',
              error_description: 'Token has been expired or revoked.',
            });
          }
          return createFetchResponse(200, {
            access_token: `ya29.mock-refreshed-token-${refreshCallCount}`,
            expires_in: 3600,
            // Intentionally omit refresh_token to verify existing refreshToken preservation
          });
        }
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return createFetchResponse(200, {
          email: 'refresh@example.com',
          name: 'Refresh Tester',
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const appInstance = await createApp({
      dataDir,
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
      masterKey: 'test-refresh-master-key',
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-refresh.apps.googleusercontent.com',
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET: 'mock-refresh-secret',
      },
      googleDriveFetchFn: mockFetch,
    });
    const { origin, closeServer } = await startAppHttpServer(appInstance);

    try {
      // 0. Before connecting -> 401 GOOGLE_DRIVE_NOT_CONNECTED
      const unauthRes = await fetch(`${origin}/api/google-drive/auth/token`);
      assert.equal(unauthRes.status, 401);
      const unauthJson = (await unauthRes.json()) as { errorCode: string };
      assert.equal(unauthJson.errorCode, 'GOOGLE_DRIVE_NOT_CONNECTED');

      // Complete sign-in
      const started = (await (
        await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' })
      ).json()) as { authUrl: string; redirectUri: string };
      const state = new URL(started.authUrl).searchParams.get('state')!;
      const cb = await fetch(
        `${started.redirectUri}?code=code-1&state=${encodeURIComponent(state)}`,
      );
      assert.equal(cb.status, 200);
      assert.equal(initialLoginDone, true);

      // 1. Cached token hit without calling Google token endpoint
      const cachedRes = await fetch(`${origin}/api/google-drive/auth/token`);
      assert.equal(cachedRes.status, 200);
      const cachedBody = (await cachedRes.json()) as { accessToken: string };
      assert.equal(cachedBody.accessToken, 'ya29.mock-cached-token');
      assert.equal(refreshCallCount, 0);

      // 2. 5 concurrent ?forceRefresh=1 calls trigger only ONE upstream refresh (singleflight)
      const concurrent = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          fetch(`${origin}/api/google-drive/auth/token?forceRefresh=${idx % 2 === 0 ? '1' : 'true'}`),
        ),
      );
      assert.equal(refreshCallCount, 1);
      for (const r of concurrent) {
        assert.equal(r.status, 200);
        const body = (await r.json()) as { accessToken: string };
        assert.equal(body.accessToken, 'ya29.mock-refreshed-token-1');
      }

      // 3. Transient 503 error returns 503 WITHOUT deleting saved credentials
      refreshMode = '503';
      const err503Res = await fetch(`${origin}/api/google-drive/auth/token?forceRefresh=1`);
      assert.equal(err503Res.status, 503);
      const credFilePath = path.join(dataDir, 'google-drive-credentials.enc.json');
      await fs.access(credFilePath); // still present!
      const statusAfter503 = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as { connected: boolean };
      assert.equal(statusAfter503.connected, true);

      // Transient network error also returns 503 without deleting credentials
      refreshMode = 'network_err';
      const netErrRes = await fetch(`${origin}/api/google-drive/auth/token?forceRefresh=1`);
      assert.equal(netErrRes.status, 503);
      await fs.access(credFilePath);

      // 4. invalid_grant returns 401 GOOGLE_DRIVE_TOKEN_REVOKED and deletes persisted credentials
      refreshMode = 'invalid_grant';
      const revokedRes = await fetch(`${origin}/api/google-drive/auth/token?forceRefresh=1`);
      assert.equal(revokedRes.status, 401);
      const revokedBody = (await revokedRes.json()) as { errorCode: string };
      assert.equal(revokedBody.errorCode, 'GOOGLE_DRIVE_TOKEN_REVOKED');
      await assert.rejects(() => fs.access(credFilePath));
      const statusAfterRevoke = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as { connected: boolean; user: unknown };
      assert.equal(statusAfterRevoke.connected, false);
      assert.equal(statusAfterRevoke.user, null);
    } finally {
      await closeServer();
      await appInstance.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('revokes token on logout, deletes credentials, closes active loopback server, and survives revoke network failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-logout-'));
    const dataDir = path.join(tmpDir, 'data');
    const revokedTokens: string[] = [];
    let failRevoke = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createFetchResponse(200, {
          access_token: 'ya29.mock-logout-access',
          refresh_token: '1//mock-logout-refresh',
          expires_in: 3600,
        });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return createFetchResponse(200, {
          email: 'logout@example.com',
          name: 'Logout User',
        });
      }
      if (url === 'https://oauth2.googleapis.com/revoke') {
        const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
        revokedTokens.push(params.get('token') ?? '');
        if (failRevoke) {
          throw new Error('Offline during revoke');
        }
        return createFetchResponse(200, {});
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const appInstance = await createApp({
      dataDir,
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
      masterKey: 'test-logout-master-key',
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'client-logout.apps.googleusercontent.com',
      },
      googleDriveFetchFn: mockFetch,
    });
    const { origin, closeServer } = await startAppHttpServer(appInstance);

    try {
      // Login
      const start1 = (await (
        await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' })
      ).json()) as { authUrl: string; redirectUri: string };
      const state1 = new URL(start1.authUrl).searchParams.get('state')!;
      assert.equal(
        (await fetch(`${start1.redirectUri}?code=c1&state=${encodeURIComponent(state1)}`)).status,
        200,
      );

      // Start another re-auth attempt (leaving a loopback server open), then call logout
      const start2 = (await (
        await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' })
      ).json()) as { redirectUri: string };
      const activePort = Number(new URL(start2.redirectUri).port);
      assert.equal(await isLoopbackPortOpen(activePort), true);

      const logoutRes = await fetch(`${origin}/api/google-drive/auth/logout`, {
        method: 'POST',
      });
      assert.equal(logoutRes.status, 200);
      const logoutJson = (await logoutRes.json()) as {
        ok: boolean;
        status: { connected: boolean; authInProgress: boolean; user: unknown };
      };
      assert.equal(logoutJson.ok, true);
      assert.equal(logoutJson.status.connected, false);
      assert.equal(logoutJson.status.authInProgress, false);
      assert.equal(logoutJson.status.user, null);
      assert.deepEqual(revokedTokens, ['1//mock-logout-refresh']);
      await assert.rejects(() =>
        fs.access(path.join(dataDir, 'google-drive-credentials.enc.json')),
      );
      assert.equal(await isLoopbackPortOpen(activePort), false);

      // Sign in again and verify logout still succeeds if revoke endpoint throws
      const start3 = (await (
        await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' })
      ).json()) as { authUrl: string; redirectUri: string };
      const state3 = new URL(start3.authUrl).searchParams.get('state')!;
      assert.equal(
        (await fetch(`${start3.redirectUri}?code=c3&state=${encodeURIComponent(state3)}`)).status,
        200,
      );
      failRevoke = true;
      const logoutOfflineRes = await fetch(`${origin}/api/google-drive/auth/logout`, {
        method: 'POST',
      });
      assert.equal(logoutOfflineRes.status, 200);
      const offlineJson = (await logoutOfflineRes.json()) as {
        ok: boolean;
        status: { connected: boolean };
      };
      assert.equal(offlineJson.ok, true);
      assert.equal(offlineJson.status.connected, false);
    } finally {
      await closeServer();
      await appInstance.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports client_secret_*.json (installed & web), manual clientId, clear, and enforces env > bundled > user_file precedence', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-cfg-'));
    const dataDir = path.join(tmpDir, 'data');

    try {
      // 1. Unconfigured HTTP routes return configured: false & 400 GOOGLE_DRIVE_NOT_CONFIGURED on /start
      const appInstance = await createApp({
        dataDir,
        inMemory: true,
        enableFrontend: false,
        seedOnBoot: false,
        mode: 'api_only',
        env: { ...CLEAN_ENV_BASE },
      });
      const { origin, closeServer } = await startAppHttpServer(appInstance);
      try {
        const s0 = (await (await fetch(`${origin}/api/google-drive/auth/status`)).json()) as {
          configured: boolean;
          configSource: string;
        };
        assert.equal(s0.configured, false);
        assert.equal(s0.configSource, 'none');

        const startFail = await fetch(`${origin}/api/google-drive/auth/start`, {
          method: 'POST',
        });
        assert.equal(startFail.status, 400);
        const startFailJson = (await startFail.json()) as { errorCode: string };
        assert.equal(startFailJson.errorCode, 'GOOGLE_DRIVE_NOT_CONFIGURED');

        // Invalid client-config -> 400
        const badCfg = await fetch(`${origin}/api/google-drive/auth/client-config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credentialsJson: '{not-json' }),
        });
        assert.equal(badCfg.status, 400);

        // Import `installed` client_secret JSON string
        const installedRes = await fetch(`${origin}/api/google-drive/auth/client-config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            credentialsJson: JSON.stringify({
              installed: {
                client_id: 'installed-id.apps.googleusercontent.com',
                client_secret: 'installed-secret-value',
                redirect_uris: ['http://localhost'],
              },
            }),
          }),
        });
        assert.equal(installedRes.status, 200);
        const installedBody = (await installedRes.json()) as {
          ok: boolean;
          status: { configured: boolean; configSource: string };
        };
        assert.equal(installedBody.ok, true);
        assert.equal(installedBody.status.configured, true);
        assert.equal(installedBody.status.configSource, 'user_file');

        const clientFilePath = path.join(dataDir, 'google-drive-oauth-client.json');
        const clientStat = await fs.stat(clientFilePath);
        assert.equal(clientStat.mode & 0o777, 0o600);

        // Import `web` client_secret object
        const webRes = await fetch(`${origin}/api/google-drive/auth/client-config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            credentialsJson: {
              web: {
                client_id: 'web-id.apps.googleusercontent.com',
                client_secret: 'web-secret-value',
              },
            },
          }),
        });
        assert.equal(webRes.status, 200);
        const startWeb = (await (
          await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' })
        ).json()) as { authUrl: string };
        assert.equal(
          new URL(startWeb.authUrl).searchParams.get('client_id'),
          'web-id.apps.googleusercontent.com',
        );

        // Direct clientId + optional clientSecret
        const directRes = await fetch(`${origin}/api/google-drive/auth/client-config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: 'manual-id.apps.googleusercontent.com',
          }),
        });
        assert.equal(directRes.status, 200);
        const startManual = (await (
          await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' })
        ).json()) as { authUrl: string };
        assert.equal(
          new URL(startManual.authUrl).searchParams.get('client_id'),
          'manual-id.apps.googleusercontent.com',
        );

        // Clear user_file config
        const clearRes = await fetch(`${origin}/api/google-drive/auth/client-config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clear: true }),
        });
        assert.equal(clearRes.status, 200);
        const clearBody = (await clearRes.json()) as {
          ok: boolean;
          status: { configured: boolean; configSource: string };
        };
        assert.equal(clearBody.status.configured, false);
        assert.equal(clearBody.status.configSource, 'none');
      } finally {
        await closeServer();
        await appInstance.close();
      }

      // 2. Precedence check: env > bundled > user_file
      const svcUserOnly = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDir,
        env: { ...CLEAN_ENV_BASE },
      });
      await svcUserOnly.setClientConfig({ clientId: 'user-file-id.apps.googleusercontent.com' });
      assert.equal(svcUserOnly.getStatus().configSource, 'user_file');
      assert.equal(
        new URL((await svcUserOnly.startAuth()).authUrl).searchParams.get('client_id'),
        'user-file-id.apps.googleusercontent.com',
      );
      await svcUserOnly.close();

      // bundled overrides user_file
      const svcBundled = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDir,
        env: { ...CLEAN_ENV_BASE },
        bundledClientId: 'bundled-id.apps.googleusercontent.com',
        bundledClientSecret: 'bundled-secret',
      });
      assert.equal(svcBundled.getStatus().configSource, 'bundled');
      assert.equal(
        new URL((await svcBundled.startAuth()).authUrl).searchParams.get('client_id'),
        'bundled-id.apps.googleusercontent.com',
      );
      await svcBundled.close();

      // env overrides bundled AND user_file
      const svcEnv = createGoogleDriveDesktopOAuthService({
        baseDataDir: dataDir,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'env-fn-id.apps.googleusercontent.com',
          GOOGLE_OAUTH_CLIENT_ID: 'env-generic-id.apps.googleusercontent.com',
        },
        bundledClientId: 'bundled-id.apps.googleusercontent.com',
      });
      assert.equal(svcEnv.getStatus().configSource, 'env');
      assert.equal(
        new URL((await svcEnv.startAuth()).authUrl).searchParams.get('client_id'),
        'env-fn-id.apps.googleusercontent.com',
      );
      await svcEnv.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('closes active OAuth loopback server during app.close() and forwards options in createDesktopBackendController', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-close-'));
    const dataDir = path.join(tmpDir, 'data');

    const appInstance = await createApp({
      dataDir,
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'close-test.apps.googleusercontent.com',
      },
    });
    const { origin, closeServer } = await startAppHttpServer(appInstance);

    let loopbackPort = 0;
    try {
      const startRes = await fetch(`${origin}/api/google-drive/auth/start`, {
        method: 'POST',
      });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as { redirectUri: string };
      loopbackPort = Number(new URL(started.redirectUri).port);
      assert.equal(await isLoopbackPortOpen(loopbackPort), true);
    } finally {
      await closeServer();
      await appInstance.close();
    }
    assert.equal(await isLoopbackPortOpen(loopbackPort), false);

    // Verify desktopLifecycle forwards onOAuthFocusMainWindow & googleDriveSecretProtector to createAppFn
    const lifecycleDataDir = path.join(tmpDir, 'lifecycle');
    await fs.mkdir(lifecycleDataDir, { recursive: true });
    let capturedFocusHook: (() => void) | undefined;
    let capturedProtector: GoogleDriveSecretProtector | undefined;
    const dummyProtector: GoogleDriveSecretProtector = {
      isAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (p) => Buffer.isBuffer(p) ? p.toString('utf8') : String(p),
    };
    let focusTriggered = 0;

    const ctrl = await createDesktopBackendController({
      baseDataDir: lifecycleDataDir,
      preferredPort: 0,
      pollIntervalMs: 0,
      onOAuthFocusMainWindow: () => {
        focusTriggered += 1;
      },
      googleDriveSecretProtector: dummyProtector,
      inspectPgdataLockFn: () => ({ locked: false, holderPid: null, lockId: null }),
      discoverFn: async () => null,
      createAppFn: async (opts) => {
        capturedFocusHook = opts?.onOAuthFocusMainWindow;
        capturedProtector = opts?.googleDriveSecretProtector;
        return await createApp({
          ...(opts ?? {}),
          inMemory: true,
          enableFrontend: false,
          seedOnBoot: false,
          mode: 'api_only',
          env: CLEAN_ENV_BASE,
        });
      },
    });
    try {
      assert.equal(ctrl.getMode(), 'embedded');
      assert.equal(capturedProtector, dummyProtector);
      assert.ok(typeof capturedFocusHook === 'function');
      capturedFocusHook!();
      assert.equal(focusTriggered, 1);
      assert.ok(computeDataDirHash(lifecycleDataDir).length === 16);
    } finally {
      await ctrl.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('expires unfinished loopback attempts on timeout, supports string-returning secretProtector, and falls back to GOOGLE_OAUTH_CLIENT_ID', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-edge-'));
    try {
      const stringProtector: GoogleDriveSecretProtector = {
        isAvailable: () => true,
        encryptString: (plaintext) => `wrapped:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
        decryptString: (payload) => {
          const text = typeof payload === 'string' ? payload : payload.toString('utf8');
          return Buffer.from(text.replace(/^wrapped:/, ''), 'base64').toString('utf8');
        },
      };

      const svc = createGoogleDriveDesktopOAuthService({
        baseDataDir: tmpDir,
        attemptTimeoutMs: 120,
        secretProtector: stringProtector,
        env: {
          ...CLEAN_ENV_BASE,
          GOOGLE_OAUTH_CLIENT_ID: 'generic-env-id.apps.googleusercontent.com',
          GOOGLE_OAUTH_CLIENT_SECRET: 'generic-env-secret',
        },
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === 'https://oauth2.googleapis.com/token') {
            return createFetchResponse(200, {
              access_token: 'ya29.mock-string-prot-token',
              refresh_token: '1//mock-string-prot-refresh',
              expires_in: 3600,
            });
          }
          if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
            return createFetchResponse(200, {
              email: 'string-prot@example.com',
              name: 'String Protector',
            });
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      });

      try {
        assert.equal(svc.getStatus().configSource, 'env');
        const timedOutAttempt = await svc.startAuth();
        const timedOutPort = Number(new URL(timedOutAttempt.redirectUri).port);
        assert.equal(svc.getStatus().authInProgress, true);
        assert.equal(await isLoopbackPortOpen(timedOutPort), true);

        await new Promise((r) => setTimeout(r, 220));
        assert.equal(svc.getStatus().authInProgress, false);
        assert.equal(await isLoopbackPortOpen(timedOutPort), false);

        // Now complete sign-in with string-returning protector and verify persistence across restart
        const validAttempt = await svc.startAuth();
        const state = new URL(validAttempt.authUrl).searchParams.get('state')!;
        const cbRes = await fetch(
          `${validAttempt.redirectUri}?code=str-prot-code&state=${encodeURIComponent(state)}`,
        );
        assert.equal(cbRes.status, 200);
      } finally {
        await svc.close();
      }

      const credEnvelope = JSON.parse(
        await fs.readFile(path.join(tmpDir, 'google-drive-credentials.enc.json'), 'utf8'),
      ) as { scheme: string; payloadEncoding: string; payload: string };
      assert.equal(credEnvelope.scheme, 'protector');
      assert.equal(credEnvelope.payloadEncoding, 'utf8');
      assert.ok(credEnvelope.payload.startsWith('wrapped:'));

      const svcReloaded = createGoogleDriveDesktopOAuthService({
        baseDataDir: tmpDir,
        secretProtector: stringProtector,
        env: {
          ...CLEAN_ENV_BASE,
          GOOGLE_OAUTH_CLIENT_ID: 'generic-env-id.apps.googleusercontent.com',
        },
      });
      assert.equal(svcReloaded.getStatus().connected, true);
      assert.equal((await svcReloaded.getAccessToken()).accessToken, 'ya29.mock-string-prot-token');
      await svcReloaded.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders callback HTML with zero OKLCH purple (270°-330° C>=0.015), zero backdrop-filter/gradients, and injects esbuild client defines without Vite leakage', async () => {
    const pages = [
      renderGoogleDriveOAuthCallbackHtml({ ok: true, userEmail: 'user@example.com' }),
      renderGoogleDriveOAuthCallbackHtml({ ok: false, errorMessage: 'access_denied' }),
    ];

    for (const html of pages) {
      assert.equal(/backdrop-filter/i.test(html), false);
      assert.equal(/linear-gradient\s*\(/i.test(html), false);
      assert.equal(/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(html), false);
      assert.ok(html.includes('prefers-color-scheme: dark'));
      assert.ok(html.includes('--accent: #1258DC'));
      assert.ok(html.includes('--ink-muted: #59606E'));
      assert.ok(html.includes('--accent: #60A5FA'));
      assert.ok(html.includes('--ink-muted: #9AA2B1'));
      assert.ok(html.includes('--danger: #F87171'));
      assert.ok(html.includes('--danger-tint: #2B1717'));
      assert.ok(html.includes('--danger-border: #5C2828'));

      const hexMatches = html.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
      assert.ok(hexMatches.length >= 10);
      for (const hex of hexMatches) {
        assert.equal(
          isForbiddenPurpleOklch(hex),
          false,
          `Forbidden OKLCH purple hex ${hex} found in callback HTML`,
        );
      }
    }

    // Verify scripts/build-cli.mjs injects compile-time defines into desktop-runtime.mjs cleanly
    const buildRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-cli-define-'));
    try {
      const buildCliMod = (await import(
        pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-cli.mjs')).href
      )) as {
        buildCliArtifacts(opts?: {
          outDir?: string;
          env?: Record<string, string | undefined>;
        }): Promise<string[]>;
      };

      await buildCliMod.buildCliArtifacts({
        outDir: buildRoot,
        env: {
          ...process.env,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'compiled-client-id-123.apps.googleusercontent.com',
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET: 'compiled-client-secret-xyz',
        },
      });

      const runtimeBundle = await fs.readFile(
        path.join(buildRoot, 'desktop-runtime.mjs'),
        'utf8',
      );
      assert.ok(runtimeBundle.includes('compiled-client-id-123.apps.googleusercontent.com'));
      assert.ok(runtimeBundle.includes('compiled-client-secret-xyz'));

      // Ensure vite.config.ts never injects client_secret into frontend dist
      const viteCfg = await fs.readFile(path.join(REPO_ROOT, 'vite.config.ts'), 'utf8');
      assert.equal(viteCfg.includes('GOOGLE_OAUTH_CLIENT_SECRET'), false);
    } finally {
      await fs.rm(buildRoot, { recursive: true, force: true });
    }
  });

  it('S2: degrades gracefully when OpenID Connect userinfo fails or omits fields by falling back to id_token claims or null profile fields', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-s2-'));
    const dataDirA = path.join(tmpDir, 'a');
    const dataDirB = path.join(tmpDir, 'b');

    const fakeIdToken = [
      Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url'),
      Buffer.from(
        JSON.stringify({
          email: 'claims-fallback@example.edu',
          name: 'Claims Fallback User',
          picture: 'https://example.edu/avatar.png',
        }),
      ).toString('base64url'),
      'sig',
    ].join('.');

    // Case A: userinfo returns 500, id_token carries claims
    const svcA = createGoogleDriveDesktopOAuthService({
      baseDataDir: dataDirA,
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 's2-a.apps.googleusercontent.com',
      },
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://oauth2.googleapis.com/token') {
          return createFetchResponse(200, {
            access_token: 'ya29.s2-a',
            refresh_token: '1//s2-a',
            expires_in: 3600,
            id_token: fakeIdToken,
          });
        }
        if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
          return createFetchResponse(500, { error: 'upstream_down' });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    // Case B: userinfo throws network error AND id_token is absent -> still connects with null user fields
    const svcB = createGoogleDriveDesktopOAuthService({
      baseDataDir: dataDirB,
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 's2-b.apps.googleusercontent.com',
      },
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://oauth2.googleapis.com/token') {
          return createFetchResponse(200, {
            access_token: 'ya29.s2-b',
            refresh_token: '1//s2-b',
            expires_in: 3600,
          });
        }
        if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
          throw new TypeError('network error during userinfo');
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    try {
      const startA = await svcA.startAuth();
      const stateA = new URL(startA.authUrl).searchParams.get('state')!;
      const cbA = await fetch(`${startA.redirectUri}?code=cA&state=${encodeURIComponent(stateA)}`);
      assert.equal(cbA.status, 200);
      const statusA = svcA.getStatus();
      assert.equal(statusA.connected, true);
      assert.equal(statusA.authStage, 'succeeded');
      assert.deepEqual(statusA.user, {
        email: 'claims-fallback@example.edu',
        displayName: 'Claims Fallback User',
        photoUrl: 'https://example.edu/avatar.png',
      });

      const startB = await svcB.startAuth();
      const stateB = new URL(startB.authUrl).searchParams.get('state')!;
      const cbB = await fetch(`${startB.redirectUri}?code=cB&state=${encodeURIComponent(stateB)}`);
      assert.equal(cbB.status, 200);
      const statusB = svcB.getStatus();
      assert.equal(statusB.connected, true);
      assert.equal(statusB.authStage, 'succeeded');
      assert.deepEqual(statusB.user, {
        email: null,
        displayName: null,
        photoUrl: null,
      });
      assert.equal((await svcB.getAccessToken()).accessToken, 'ya29.s2-b');
    } finally {
      await svcA.close();
      await svcB.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('B01: keeps authInProgress=true & authStage=exchanging_token across 1850ms token exchange + delayed userinfo, rejects duplicate callback with 409, and enforces timeout during exchange', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-b01-'));
    const dataDir = path.join(tmpDir, 'data');
    let focusCalls = 0;

    const delayedFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        await new Promise((r) => setTimeout(r, 1850));
        return createFetchResponse(200, {
          access_token: 'ya29.b01-slow-access',
          refresh_token: '1//b01-slow-refresh',
          expires_in: 3600,
        });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        await new Promise((r) => setTimeout(r, 180));
        return createFetchResponse(200, {
          email: 'slow-exchange@example.edu',
          name: 'Slow Exchange User',
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const appInstance = await createApp({
      dataDir,
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
      masterKey: 'b01-test-key',
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'b01-client.apps.googleusercontent.com',
      },
      onOAuthFocusMainWindow: () => {
        focusCalls += 1;
      },
      googleDriveFetchFn: delayedFetch,
    });
    const { origin, closeServer } = await startAppHttpServer(appInstance);

    try {
      const startRes = await fetch(`${origin}/api/google-drive/auth/start`, { method: 'POST' });
      const started = (await startRes.json()) as {
        authUrl: string;
        attemptId: string;
        redirectUri: string;
      };
      const state = new URL(started.authUrl).searchParams.get('state')!;

      const initialStatus = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as { authInProgress: boolean; authStage: string; attemptId: string | null };
      assert.equal(initialStatus.authInProgress, true);
      assert.equal(initialStatus.authStage, 'waiting_callback');
      assert.equal(initialStatus.attemptId, started.attemptId);

      // Trigger callback without awaiting yet
      const cbPromise = fetch(
        `${started.redirectUri}?code=slow-code&state=${encodeURIComponent(state)}`,
      );

      // Poll during token exchange (~300ms) and during userinfo (~1900ms)
      await new Promise((r) => setTimeout(r, 250));
      const midTokenStatus = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as {
        connected: boolean;
        authInProgress: boolean;
        authStage: string;
        attemptId: string | null;
      };
      assert.equal(midTokenStatus.connected, false);
      assert.equal(midTokenStatus.authInProgress, true);
      assert.equal(midTokenStatus.authStage, 'exchanging_token');
      assert.equal(midTokenStatus.attemptId, started.attemptId);
      assert.equal(focusCalls, 0);

      // Duplicate callback hit during exchanging_token must return 409 without cancelling in-flight exchange
      const dupRes = await fetch(
        `${started.redirectUri}?code=slow-code&state=${encodeURIComponent(state)}`,
      );
      assert.equal(dupRes.status, 409);

      // Poll again near 1920ms (while userinfo is in flight)
      await new Promise((r) => setTimeout(r, 1660));
      const midUserinfoStatus = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as {
        connected: boolean;
        authInProgress: boolean;
        authStage: string;
        attemptId: string | null;
      };
      assert.equal(midUserinfoStatus.connected, false);
      assert.equal(midUserinfoStatus.authInProgress, true);
      assert.equal(midUserinfoStatus.authStage, 'exchanging_token');
      assert.equal(midUserinfoStatus.attemptId, started.attemptId);

      const cbRes = await cbPromise;
      assert.equal(cbRes.status, 200);
      assert.equal(focusCalls, 1);

      const doneStatus = (await (
        await fetch(`${origin}/api/google-drive/auth/status`)
      ).json()) as {
        connected: boolean;
        authInProgress: boolean;
        authStage: string;
        attemptId: string | null;
      };
      assert.equal(doneStatus.connected, true);
      assert.equal(doneStatus.authInProgress, false);
      assert.equal(doneStatus.authStage, 'succeeded');
      assert.equal(doneStatus.attemptId, started.attemptId);

      // Also verify 180s timer still governs exchanging_token when timeout expires mid-exchange
      const timeoutDir = path.join(tmpDir, 'timeout');
      let abortedOnTimeout = false;
      const svcTimeout = createGoogleDriveDesktopOAuthService({
        baseDataDir: timeoutDir,
        attemptTimeoutMs: 120,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'b01-timeout.apps.googleusercontent.com',
        },
        fetchFn: (_input, init) =>
          new Promise((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              abortedOnTimeout = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
            setTimeout(
              () =>
                resolve(
                  createFetchResponse(200, {
                    access_token: 'late-token',
                    refresh_token: 'late-refresh',
                  }),
                ),
              400,
            );
          }),
      });
      try {
        const tStart = await svcTimeout.startAuth();
        const tState = new URL(tStart.authUrl).searchParams.get('state')!;
        const tCb = await fetch(
          `${tStart.redirectUri}?code=t-code&state=${encodeURIComponent(tState)}`,
        );
        assert.equal(tCb.status, 409);
        assert.equal(abortedOnTimeout, true);
        const tStatus = svcTimeout.getStatus();
        assert.equal(tStatus.connected, false);
        assert.equal(tStatus.authInProgress, false);
        assert.equal(tStatus.authStage, 'timed_out');
        assert.equal(tStatus.errorCode, 'timeout');
        await assert.rejects(
          () => fs.access(path.join(timeoutDir, 'google-drive-credentials.enc.json')),
          (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
        );
      } finally {
        await svcTimeout.close();
      }
    } finally {
      await closeServer();
      await appInstance.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('B02: aborts mid-exchange token fetch on logout(), leaves ENOENT credentials file, and resolves Login A vs Login B race cleanly', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-b02-'));
    const logoutDir = path.join(tmpDir, 'logout-mid');
    const raceDir = path.join(tmpDir, 'race');

    // Part 1: mid-exchange logout() aborts AbortSignal & leaves ENOENT credentials file
    let logoutSignalAborted = false;
    let logoutFocusCalls = 0;
    const svcLogout = createGoogleDriveDesktopOAuthService({
      baseDataDir: logoutDir,
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'b02-logout.apps.googleusercontent.com',
      },
      onOAuthFocusMainWindow: () => {
        logoutFocusCalls += 1;
      },
      fetchFn: (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://oauth2.googleapis.com/token') {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              logoutSignalAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    try {
      const started = await svcLogout.startAuth();
      const state = new URL(started.authUrl).searchParams.get('state')!;
      const cbPromise = fetch(
        `${started.redirectUri}?code=mid-logout&state=${encodeURIComponent(state)}`,
      );
      while (svcLogout.getStatus().authStage !== 'exchanging_token') {
        await new Promise((r) => setTimeout(r, 10));
      }

      const postLogoutStatus = await svcLogout.logout();
      assert.equal(logoutSignalAborted, true);
      assert.equal(postLogoutStatus.connected, false);
      assert.equal(postLogoutStatus.authInProgress, false);
      assert.equal(postLogoutStatus.authStage, 'cancelled');
      assert.equal(logoutFocusCalls, 0);

      const cbRes = await cbPromise;
      assert.equal(cbRes.status, 409);
      await assert.rejects(
        () => fs.access(path.join(logoutDir, 'google-drive-credentials.enc.json')),
        (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
      );
    } finally {
      await svcLogout.close();
    }

    // Part 2: Delayed Login A vs Login B race (Login A finishes slow exchange after Login B starts & succeeds)
    let raceFocusCalls = 0;
    let releaseLoginA!: () => void;
    const loginAGate = new Promise<void>((r) => {
      releaseLoginA = r;
    });
    const svcRace = createGoogleDriveDesktopOAuthService({
      baseDataDir: raceDir,
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'b02-race.apps.googleusercontent.com',
      },
      onOAuthFocusMainWindow: () => {
        raceFocusCalls += 1;
      },
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://oauth2.googleapis.com/token') {
          const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
          const code = params.get('code');
          if (code === 'code-A') {
            // Intentionally wait for manual gate without failing immediately so checkpoint (a) runs!
            await loginAGate;
            return createFetchResponse(200, {
              access_token: 'ya29.stale-A',
              refresh_token: '1//stale-A',
              expires_in: 3600,
            });
          }
          return createFetchResponse(200, {
            access_token: 'ya29.winner-B',
            refresh_token: '1//winner-B',
            expires_in: 3600,
          });
        }
        if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
          const auth = new Headers(init?.headers).get('authorization');
          return createFetchResponse(200, {
            email: auth === 'Bearer ya29.winner-B' ? 'winner-b@example.edu' : 'stale-a@example.edu',
            name: auth === 'Bearer ya29.winner-B' ? 'Winner B' : 'Stale A',
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    try {
      const loginA = await svcRace.startAuth();
      const stateA = new URL(loginA.authUrl).searchParams.get('state')!;
      const cbAPromise = fetch(
        `${loginA.redirectUri}?code=code-A&state=${encodeURIComponent(stateA)}`,
      );
      while (svcRace.getStatus().authStage !== 'exchanging_token') {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Supersede Login A with Login B and complete Login B immediately
      const loginB = await svcRace.startAuth();
      assert.notEqual(loginB.attemptId, loginA.attemptId);
      const stateB = new URL(loginB.authUrl).searchParams.get('state')!;
      const cbBRes = await fetch(
        `${loginB.redirectUri}?code=code-B&state=${encodeURIComponent(stateB)}`,
      );
      assert.equal(cbBRes.status, 200);
      assert.equal(raceFocusCalls, 1);

      // Now let Login A's delayed token response resolve -> must hit checkpoint (a), return 409, and NEVER overwrite Login B!
      releaseLoginA();
      const cbARes = await cbAPromise;
      assert.equal(cbARes.status, 409);

      const finalStatus = svcRace.getStatus();
      assert.equal(finalStatus.connected, true);
      assert.equal(finalStatus.attemptId, loginB.attemptId);
      assert.equal(finalStatus.authStage, 'succeeded');
      assert.equal(finalStatus.user?.email, 'winner-b@example.edu');
      assert.equal((await svcRace.getAccessToken()).accessToken, 'ya29.winner-B');
      assert.equal(raceFocusCalls, 1);
    } finally {
      await svcRace.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('B03: sets exact CSP & security headers on all callback HTML responses (200/400/409/502) and never leaks raw error_description', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-b03-'));
    const assertSecurityHeaders = (res: Response) => {
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(
        res.headers.get('content-security-policy'),
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('connection'), 'close');
    };

    let tokenMode: 'ok' | 'fail' = 'fail';
    const svc = createGoogleDriveDesktopOAuthService({
      baseDataDir: tmpDir,
      env: {
        ...CLEAN_ENV_BASE,
        FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'b03-client.apps.googleusercontent.com',
      },
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://oauth2.googleapis.com/token') {
          if (tokenMode === 'fail') {
            return createFetchResponse(400, {
              error: 'invalid_grant',
              error_description: 'RAW_TOKEN_DESC_LEAK_<script>alert(1)</script>',
            });
          }
          return createFetchResponse(200, {
            access_token: 'ya29.b03-ok',
            refresh_token: '1//b03-ok',
            expires_in: 3600,
          });
        }
        if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
          return createFetchResponse(200, { email: 'b03@example.edu' });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    try {
      // 1. 400 state_mismatch
      const s1 = await svc.startAuth();
      const state1 = new URL(s1.authUrl).searchParams.get('state')!;
      const badStateRes = await fetch(`${s1.redirectUri}?code=x&state=wrong-state`);
      assert.equal(badStateRes.status, 400);
      assertSecurityHeaders(badStateRes);

      // 2. 400 raw query ?error & ?error_description must NOT leak raw description or injected script
      const evilErrorRes = await fetch(
        `${s1.redirectUri}?error=${encodeURIComponent('<script>alert(1)</script>')}&error_description=${encodeURIComponent('RAW_QUERY_DESC_LEAK_<img src=x>')}&state=${encodeURIComponent(state1)}`,
      );
      assert.equal(evilErrorRes.status, 400);
      assertSecurityHeaders(evilErrorRes);
      const evilHtml = await evilErrorRes.text();
      assert.equal(evilHtml.includes('RAW_QUERY_DESC_LEAK'), false);
      assert.equal(evilHtml.includes('<script>alert(1)'), false);
      const statusAfterQueryErr = svc.getStatus();
      assert.equal((statusAfterQueryErr.error ?? '').includes('RAW_QUERY_DESC_LEAK'), false);
      assert.equal(statusAfterQueryErr.errorCode, 'oauth_error');

      // 3. 502 token_exchange_failed must NOT leak raw token error_description
      const s2 = await svc.startAuth();
      const state2 = new URL(s2.authUrl).searchParams.get('state')!;
      const fail502Res = await fetch(
        `${s2.redirectUri}?code=bad-code&state=${encodeURIComponent(state2)}`,
      );
      assert.equal(fail502Res.status, 502);
      assertSecurityHeaders(fail502Res);
      const fail502Html = await fail502Res.text();
      assert.equal(fail502Html.includes('RAW_TOKEN_DESC_LEAK'), false);
      const statusAfter502 = svc.getStatus();
      assert.equal((statusAfter502.error ?? '').includes('RAW_TOKEN_DESC_LEAK'), false);
      assert.equal(statusAfter502.errorCode, 'token_exchange_failed');

      // 4. 400 missing_code
      const s3 = await svc.startAuth();
      const state3 = new URL(s3.authUrl).searchParams.get('state')!;
      const missingCodeRes = await fetch(
        `${s3.redirectUri}?state=${encodeURIComponent(state3)}`,
      );
      assert.equal(missingCodeRes.status, 400);
      assertSecurityHeaders(missingCodeRes);
      assert.equal(svc.getStatus().errorCode, 'missing_code');

      // 5. 200 success & 409 on setClientConfig cancel
      tokenMode = 'ok';
      const s4 = await svc.startAuth();
      const state4 = new URL(s4.authUrl).searchParams.get('state')!;
      const okRes = await fetch(
        `${s4.redirectUri}?code=good-code&state=${encodeURIComponent(state4)}`,
      );
      assert.equal(okRes.status, 200);
      assertSecurityHeaders(okRes);

      const s5 = await svc.startAuth();
      await svc.logout();
      assert.equal(svc.getStatus().authStage, 'cancelled');
      assert.equal(s5.attemptId.length > 0, true);

      // Verify setClientConfig (save AND clear) mid-userinfo aborts via Checkpoint (b) with 409 & zero credentials written
      let releaseUserinfo!: () => void;
      const userinfoGate = new Promise<void>((r) => {
        releaseUserinfo = r;
      });
      const tmpCheckpointDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gdrive-ckpt-b-'));
      const svcCkptB = createGoogleDriveDesktopOAuthService({
        baseDataDir: tmpCheckpointDir,
        env: {
          ...CLEAN_ENV_BASE,
          FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID: 'ckpt-b.apps.googleusercontent.com',
        },
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === 'https://oauth2.googleapis.com/token') {
            return createFetchResponse(200, {
              access_token: 'ya29.ckpt-b',
              refresh_token: '1//ckpt-b',
              expires_in: 3600,
            });
          }
          if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
            await userinfoGate;
            return createFetchResponse(200, { email: 'ckpt-b@example.edu' });
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      });
      try {
        const sCkpt = await svcCkptB.startAuth();
        const stCkpt = new URL(sCkpt.authUrl).searchParams.get('state')!;
        const cbCkptP = fetch(
          `${sCkpt.redirectUri}?code=code-ckpt&state=${encodeURIComponent(stCkpt)}`,
        );
        // Wait until token exchange finished and userinfo is gated
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(svcCkptB.getStatus().authStage, 'exchanging_token');

        // Save new client config mid-userinfo -> aborts active attempt
        const cfgRes = await svcCkptB.setClientConfig({
          clientId: 'new-client-after-cancel.apps.googleusercontent.com',
        });
        assert.equal(cfgRes.authStage, 'cancelled');
        assert.equal(cfgRes.connected, false);

        releaseUserinfo();
        const cbCkptRes = await cbCkptP;
        assert.equal(cbCkptRes.status, 409);
        assertSecurityHeaders(cbCkptRes);
        assert.equal(svcCkptB.getStatus().connected, false);
        await assert.rejects(
          () => fs.access(path.join(tmpCheckpointDir, 'google-drive-credentials.enc.json')),
          (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
        );
      } finally {
        await svcCkptB.close();
        await fs.rm(tmpCheckpointDir, { recursive: true, force: true });
      }
    } finally {
      await svc.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

