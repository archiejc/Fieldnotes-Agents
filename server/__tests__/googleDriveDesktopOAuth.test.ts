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
      if (url === 'https://oauth2.googleapis.com/oauth2/v3/userinfo') {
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
      if (url === 'https://oauth2.googleapis.com/oauth2/v3/userinfo') {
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
      if (url === 'https://oauth2.googleapis.com/oauth2/v3/userinfo') {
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
      if (url === 'https://oauth2.googleapis.com/oauth2/v3/userinfo') {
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
          if (url === 'https://oauth2.googleapis.com/oauth2/v3/userinfo') {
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
});
