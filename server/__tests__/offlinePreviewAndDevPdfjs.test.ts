import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp, resolvePdfjsDevAssetPath, type AppInstance } from '../app';
import { PDFJS_WASM_ALLOWED_FILES } from '../pdfjsAssets';

/**
 * hq#19 regressions: offline PDF page preview semantics (no fake 48px PNG,
 * strict 501 when no rasterizer exists), dev-mode /pdfjs/* (including /wasm/)
 * static assets with strict per-subdir realpath whitelist, standalone Vite dev
 * server parity, and cloud-auth Bearer gating (401 without token vs 200 bytes
 * with valid Bearer token).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PDFJS_ROOT = path.join(REPO_ROOT, 'node_modules', 'pdfjs-dist');

function buildMinimalPdf(): Buffer {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj',
    '4 0 obj << /Length 44 >> stream',
    'BT /F1 12 Tf 72 720 Td (hq19 preview probe) Tj ET',
    'endstream endobj',
    'trailer << /Size 5 /Root 1 0 R >>',
    '%%EOF',
  ].join('\n');
  return Buffer.from(pdf, 'utf8');
}

interface RunningServer {
  origin: string;
  port: number;
  instance: AppInstance;
  close(): Promise<void>;
}

async function bootServer(
  options: Parameters<typeof createApp>[0],
): Promise<RunningServer> {
  const instance = await createApp(options);
  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const port = (httpServer.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    instance,
    async close() {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        const forceTimer = setTimeout(() => {
          httpServer.closeAllConnections?.();
        }, 250);
        forceTimer.unref?.();
      });
      await instance.close();
    },
  };
}

function sendRawHttpRequest(
  port: number,
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: rawPath, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('hq#19 offline preview & dev pdfjs static assets', () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('1. serves /pdfjs worker, cmaps, standard_fonts, and whitelisted /wasm/ decoders with strict per-subdir realpath checks', async () => {
    const dataDir = makeTempDir('fn-hq19-dev-');
    const srv = await bootServer({
      inMemory: true,
      dataDir,
      mode: 'development',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      env: {
        DISABLE_HMR: 'true',
        VITE_DISABLE_DEPS_OPTIMIZER: 'true',
        PATH: process.env.PATH ?? '',
      },
    });
    try {
      const workerRes = await fetch(`${srv.origin}/pdfjs/pdf.worker.min.mjs`);
      assert.equal(workerRes.status, 200);
      assert.match(workerRes.headers.get('content-type') ?? '', /text\/javascript; charset=utf-8/);
      assert.equal(workerRes.headers.get('x-content-type-options'), 'nosniff');
      const workerBytes = Buffer.from(await workerRes.arrayBuffer());
      assert.ok(workerBytes.equals(fs.readFileSync(path.join(PDFJS_ROOT, 'build', 'pdf.worker.min.mjs'))));

      const headRes = await fetch(`${srv.origin}/pdfjs/pdf.worker.min.mjs`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);

      const cmapRes = await fetch(`${srv.origin}/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`);
      assert.equal(cmapRes.status, 200);
      assert.ok(Buffer.from(await cmapRes.arrayBuffer()).equals(fs.readFileSync(path.join(PDFJS_ROOT, 'cmaps', 'Adobe-GB1-UCS2.bcmap'))));

      const fontRes = await fetch(`${srv.origin}/pdfjs/standard_fonts/LiberationSans-Regular.ttf`);
      assert.equal(fontRes.status, 200);
      assert.ok(Buffer.from(await fontRes.arrayBuffer()).equals(fs.readFileSync(path.join(PDFJS_ROOT, 'standard_fonts', 'LiberationSans-Regular.ttf'))));

      // All 5 whitelisted wasm decoders served with proper MIME + nosniff
      for (const fileName of PDFJS_WASM_ALLOWED_FILES) {
        const res = await fetch(`${srv.origin}/pdfjs/wasm/${fileName}`);
        assert.equal(res.status, 200, `missing whitelisted wasm asset ${fileName}`);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const expectedMime = fileName.endsWith('.wasm') ? /application\/wasm/ : /text\/javascript; charset=utf-8/;
        assert.match(res.headers.get('content-type') ?? '', expectedMime);
        const bytes = Buffer.from(await res.arrayBuffer());
        assert.ok(bytes.equals(fs.readFileSync(path.join(PDFJS_ROOT, 'wasm', fileName))));
      }

      // Non-whitelisted wasm files (quickjs-eval.*, LICENSE_*) MUST be blocked
      for (const blocked of [
        '/pdfjs/wasm/quickjs-eval.wasm',
        '/pdfjs/wasm/quickjs-eval.js',
        '/pdfjs/wasm/LICENSE_JBIG2',
        '/pdfjs/package.json',
        '/pdfjs/legacy/build/pdf.mjs',
      ]) {
        const res = await sendRawHttpRequest(srv.port, 'GET', blocked);
        assert.equal(res.statusCode, 404, `${blocked} must be blocked with 404`);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
      }

      // Traversal, double-encoding, dotfile, POST 405
      for (const probe of [
        '/pdfjs/cmaps/../../package.json',
        '/pdfjs/cmaps/..%2F..%2Fpackage.json',
        '/pdfjs/standard_fonts/..%2f..%2fbuild%2fpdf.mjs',
        '/pdfjs/wasm/%252e%252e/package.json',
        '/pdfjs/cmaps/.hidden.bcmap',
      ]) {
        const res = await sendRawHttpRequest(srv.port, 'GET', probe);
        assert.ok(res.statusCode === 400 || res.statusCode === 404, `${probe} got ${res.statusCode}`);
      }
      assert.equal(resolvePdfjsDevAssetPath(PDFJS_ROOT, '/cmaps\\..\\package.json'), null);
      assert.equal(resolvePdfjsDevAssetPath(PDFJS_ROOT, '/cmaps/Adobe-GB1-UCS2.bcmap\0.mjs'), null);
      assert.equal(resolvePdfjsDevAssetPath(PDFJS_ROOT, '/cmaps/%2e%2e/package.json'), null);
      assert.equal(resolvePdfjsDevAssetPath(PDFJS_ROOT, '/cmaps/%252e%252e/package.json'), null);

      // Intra-package symlink: cmaps symlinked to legacy/ inside pdfjsRoot MUST be rejected
      const fakePdfjsRoot = makeTempDir('fn-hq19-symroot-');
      fs.mkdirSync(path.join(fakePdfjsRoot, 'legacy'), { recursive: true });
      fs.writeFileSync(path.join(fakePdfjsRoot, 'legacy', 'secret.bcmap'), 'SECRET');
      fs.symlinkSync(path.join(fakePdfjsRoot, 'legacy'), path.join(fakePdfjsRoot, 'cmaps'));
      assert.equal(resolvePdfjsDevAssetPath(fakePdfjsRoot, '/cmaps/secret.bcmap'), null);

      // Leaf symlink inside real cmaps dir pointing to legacy/secret.bcmap MUST be rejected
      fs.mkdirSync(path.join(fakePdfjsRoot, 'standard_fonts'), { recursive: true });
      fs.symlinkSync(
        path.join(fakePdfjsRoot, 'legacy', 'secret.bcmap'),
        path.join(fakePdfjsRoot, 'standard_fonts', 'escape.ttf'),
      );
      assert.equal(resolvePdfjsDevAssetPath(fakePdfjsRoot, '/standard_fonts/escape.ttf'), null);

      const postRes = await sendRawHttpRequest(srv.port, 'POST', '/pdfjs/pdf.worker.min.mjs');
      assert.equal(postRes.statusCode, 405);
      assert.equal(postRes.headers['x-content-type-options'], 'nosniff');
    } finally {
      await srv.close();
    }
  });

  it('2. standalone Vite dev server mirrors the exact /pdfjs/* and /wasm/* whitelist', async () => {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: REPO_ROOT,
      configFile: path.join(REPO_ROOT, 'vite.config.ts'),
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { port: 0, host: '127.0.0.1', hmr: false, ws: false, watch: null },
      logLevel: 'silent',
    });
    try {
      await vite.listen();
      const addr = vite.httpServer?.address() as { port: number };
      const jbig2 = await fetch(`http://127.0.0.1:${addr.port}/pdfjs/wasm/jbig2.wasm`);
      assert.equal(jbig2.status, 200);
      assert.match(jbig2.headers.get('content-type') ?? '', /application\/wasm/);
      assert.equal(jbig2.headers.get('x-content-type-options'), 'nosniff');

      const blockedQuickjs = await sendRawHttpRequest(addr.port, 'GET', '/pdfjs/wasm/quickjs-eval.wasm');
      assert.equal(blockedQuickjs.statusCode, 404);

      const blockedDoubleEnc = await sendRawHttpRequest(addr.port, 'GET', '/pdfjs/cmaps/%252e%252e/package.json');
      assert.ok(blockedDoubleEnc.statusCode === 400 || blockedDoubleEnc.statusCode === 404);

      const postRes = await sendRawHttpRequest(addr.port, 'POST', '/pdfjs/pdf.worker.min.mjs');
      assert.equal(postRes.statusCode, 405);
    } finally {
      await vite.close();
    }
  });

  it('3. returns 501 PDF_RENDER_UNAVAILABLE twice (never caches a fake white PNG) when no rasterizer exists on PATH', async () => {
    const dataDir = makeTempDir('fn-hq19-501-');
    const srv = await bootServer({
      inMemory: true,
      dataDir,
      mode: 'api_only',
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: { PATH: '' },
    });
    try {
      const projRes = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'hq19 501 probe' }),
      });
      assert.equal(projRes.status, 201);
      const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

      const pdfBuf = buildMinimalPdf();
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), 'probe.pdf');
      const upRes = await fetch(`${srv.origin}/api/projects/${encodeURIComponent(projectId)}/sources/upload`, {
        method: 'POST',
        body: form,
      });
      assert.equal(upRes.status, 200);
      const sourceId = ((await upRes.json()) as { source: { id: string } }).source.id;

      const pageUrl = `${srv.origin}/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/pdf-page/1`;
      const first = await fetch(pageUrl);
      assert.equal(first.status, 501);
      assert.equal(((await first.json()) as { errorCode?: string }).errorCode, 'PDF_RENDER_UNAVAILABLE');
      const second = await fetch(pageUrl);
      assert.equal(second.status, 501);
      assert.equal(((await second.json()) as { errorCode?: string }).errorCode, 'PDF_RENDER_UNAVAILABLE');
    } finally {
      await srv.close();
    }
  });

  it('4. gates /media and /pdf-page/:pageNo behind Bearer auth in cloud mode: 401 without token, 200 exact PDF bytes (and 501 on empty PATH) with valid Bearer token', async () => {
    const dataDir = makeTempDir('fn-hq19-auth-');
    const authUser = {
      uid: 'uid-hq19-owner',
      email: 'hq19@example.com',
      displayName: 'HQ19 Owner',
      photoURL: null,
      emailVerified: true,
    };
    const authSrv = await bootServer({
      dataDir,
      mode: 'api_only',
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        FIELDNOTES_AUTH_MODE: 'firebase',
      },
      cloudAuthVerifyTokenOverride: async (token) =>
        token === 'valid-hq19-bearer-token' ? authUser : null,
    });
    try {
      const authHeaders = { Authorization: 'Bearer valid-hq19-bearer-token' };

      const projRes = await fetch(`${authSrv.origin}/api/projects`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'hq19 cloud auth probe' }),
      });
      assert.equal(projRes.status, 201);
      const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

      const pdfBytes = buildMinimalPdf();
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'auth_probe.pdf');
      const upRes = await fetch(`${authSrv.origin}/api/projects/${encodeURIComponent(projectId)}/sources/upload`, {
        method: 'POST',
        headers: authHeaders,
        body: form,
      });
      assert.equal(upRes.status, 200);
      const sourceId = ((await upRes.json()) as { source: { id: string } }).source.id;

      const mediaUrl = `${authSrv.origin}/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/media`;
      const pageUrl = `${authSrv.origin}/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/pdf-page/1`;

      // Unauthenticated -> 401 AUTH_REQUIRED
      assert.equal((await fetch(mediaUrl)).status, 401);
      assert.equal((await fetch(pageUrl)).status, 401);

      // Invalid Bearer -> 401 AUTH_REQUIRED
      assert.equal((await fetch(mediaUrl, { headers: { Authorization: 'Bearer wrong-token' } })).status, 401);

      // Valid Bearer -> 200 exact PDF bytes on /media
      const authedMedia = await fetch(mediaUrl, { headers: authHeaders });
      assert.equal(authedMedia.status, 200);
      const returnedBytes = Buffer.from(await authedMedia.arrayBuffer());
      assert.ok(returnedBytes.equals(pdfBytes), 'Authenticated /media must return exact PDF bytes');

      // Valid Bearer -> passes auth gate and returns 501 PDF_RENDER_UNAVAILABLE (empty PATH)
      const authedPage = await fetch(pageUrl, { headers: authHeaders });
      assert.equal(authedPage.status, 501);
      assert.equal(((await authedPage.json()) as { errorCode?: string }).errorCode, 'PDF_RENDER_UNAVAILABLE');
    } finally {
      await authSrv.close();
    }
  });
});
