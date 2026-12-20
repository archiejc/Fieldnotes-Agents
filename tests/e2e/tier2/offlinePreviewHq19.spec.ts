import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser } from '@playwright/test';
import { createApp } from '../../../server/app';

function makePdf(objects: string[], catalogId: number): Buffer {
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function buildSolidPdf(r: number | string, g: number | string, b: number | string): Buffer {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const rgb = `${r} ${g} ${b} rg 0 0 600 800 re f`;
  const cId = addObj(`<< /Length ${rgb.length} >>\nstream\n${rgb}\nendstream`);
  const pagesId = addObj('PAGES');
  const pId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Contents ${cId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdf(objects, catalogId);
}

function buildTwoPagePdf(): Buffer {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const s1 = '0 0 0 rg 0 0 600 800 re f';
  const s2 = `${(24 / 255).toFixed(4)} ${(89 / 255).toFixed(4)} ${(230 / 255).toFixed(4)} rg 0 0 600 800 re f`;
  const c1 = addObj(`<< /Length ${s1.length} >>\nstream\n${s1}\nendstream`);
  const c2 = addObj(`<< /Length ${s2.length} >>\nstream\n${s2}\nendstream`);
  const pagesId = addObj('PAGES');
  const p1 = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Contents ${c1} 0 R >>`,
  );
  const p2 = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Contents ${c2} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${p1} 0 R ${p2} 0 R] /Count 2 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdf(objects, catalogId);
}

function buildCcittG4BlackPdf(): Buffer {
  const ccittBytes = Buffer.from('26a2fffe002002', 'hex');
  const objects: string[] = [];
  const addObj = (b: string) => {
    objects.push(b);
    return objects.length;
  };
  const imgObj = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 8 /Rows 8 >> /Length ${ccittBytes.length} >>\nstream\n`,
      'latin1',
    ),
    ccittBytes,
    Buffer.from('\nendstream', 'latin1'),
  ]).toString('latin1');
  const imgId = addObj(imgObj);
  const contentStream = 'q 600 0 0 800 0 0 cm /ImCcitt Do Q';
  const cId = addObj(`<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`);
  const pagesId = addObj('PAGES');
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /ImCcitt ${imgId} 0 R >> >> /Contents ${cId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdf(objects, catalogId);
}

function resolveChromeExecutable(): string | undefined {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return fs.existsSync(macChrome) ? macChrome : undefined;
}

test('hq#19 real Chromium preview: mid-load page switch, StrictMode, cross-identity open guard, 8 concurrent leases, rebind, A->B switch, CCITT G4, single-tab open, PNG/401/501 fallback, and 160x3200 marquee', async () => {
  test.setTimeout(90_000);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-hq19-e2e-'));
  let appInstance: Awaited<ReturnType<typeof createApp>> | null = null;
  let httpServer: http.Server | null = null;
  let browser: Browser | null = null;

  try {
    appInstance = await createApp({
      inMemory: true,
      dataDir,
      mode: 'development',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        DISABLE_HMR: 'true',
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
    });
    httpServer = http.createServer(appInstance.app);
    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    const blackPdf = buildSolidPdf(0, 0, 0);
    const bluePdf = buildSolidPdf(
      (24 / 255).toFixed(4),
      (89 / 255).toFixed(4),
      (230 / 255).toFixed(4),
    );
    const twoPagePdf = buildTwoPagePdf();
    const ccittPdf = buildCcittG4BlackPdf();

    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    await page.addInitScript(() => {
      (window as unknown as { __hq19Workers: { created: number; terminated: number } }).__hq19Workers = {
        created: 0,
        terminated: 0,
      };
      const Orig = window.Worker;
      const Wrapped = function (this: Worker, ...args: ConstructorParameters<typeof Worker>) {
        (window as unknown as { __hq19Workers: { created: number } }).__hq19Workers.created += 1;
        const w = new Orig(...args);
        const origT = w.terminate.bind(w);
        w.terminate = () => {
          (window as unknown as { __hq19Workers: { terminated: number } }).__hq19Workers.terminated += 1;
          return origT();
        };
        return w;
      } as unknown as typeof Worker;
      Wrapped.prototype = Orig.prototype;
      window.Worker = Wrapped;
    });

    let rebindColor: 'black' | 'blue' = 'black';
    const rebindRequests: string[] = [];
    const authSwitchRequests: string[] = [];
    let pdfPageFallbacks = 0;

    await page.route('**/api/projects/p-switch/sources/s-switch/media', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'cache-control': 'no-store' }, body: twoPagePdf });
    });
    await page.route('**/api/projects/p-strict/sources/s-strict/media', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'cache-control': 'no-store' }, body: twoPagePdf });
    });
    await page.route('**/api/projects/p-rebind/sources/s-rebind/media', async (route) => {
      rebindRequests.push(rebindColor);
      await route.fulfill({
        status: 200,
        contentType: 'application/pdf',
        headers: { 'cache-control': 'no-store' },
        body: rebindColor === 'black' ? blackPdf : bluePdf,
      });
    });
    await page.route('**/api/projects/p-auth/sources/s-auth/media', async (route) => {
      const auth = route.request().headers()['authorization'] ?? '';
      authSwitchRequests.push(auth);
      if (auth === 'Bearer token-A') {
        await route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'cache-control': 'no-store' }, body: blackPdf });
      } else if (auth === 'Bearer token-B') {
        await route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'cache-control': 'no-store' }, body: bluePdf });
      } else {
        await route.fulfill({ status: 401, contentType: 'application/json', body: '{"errorCode":"AUTH_REQUIRED"}' });
      }
    });
    await page.route('**/api/projects/p-delayopen/sources/s-delayopen/media', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'cache-control': 'no-store' }, body: blackPdf });
    });
    await page.route('**/api/projects/p-conc/sources/s-conc-*/media', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/pdf', body: ccittPdf });
    });
    await page.route('**/api/projects/*/sources/*/pdf-page/*', async (route) => {
      pdfPageFallbacks += 1;
      console.log('Unexpected /pdf-page fallback:', route.request().url());
      await route.fulfill({ status: 501, contentType: 'application/json', body: '{"errorCode":"PDF_RENDER_UNAVAILABLE"}' });
    });

    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.evaluate(async () => {
      const loadMod = (spec: string) => import(/* @vite-ignore */ spec);
      const React = await loadMod('/node_modules/.vite/deps/react.js');
      const ReactDOMClient = await loadMod('/node_modules/.vite/deps/react-dom_client.js');
      const clientMod = await loadMod('/src/api/client.ts');
      const previewMod = await loadMod('/src/components/PdfAnchorPreview.tsx');
      const rootEl = document.createElement('div');
      rootEl.id = 'hq19-mount';
      rootEl.style.cssText = 'position:relative;z-index:9999;background:#fff;padding:16px;';
      const appRoot = document.getElementById('root');
      if (appRoot) appRoot.style.display = 'none';
      document.body.appendChild(rootEl);
      (window as unknown as Record<string, unknown>).__hq19 = {
        React: (React as { default?: unknown }).default ?? React,
        root: ((ReactDOMClient as { default?: { createRoot: (el: Element) => unknown } }).default ?? ReactDOMClient).createRoot(rootEl),
        clientMod,
        previewMod,
      };
    });

    const isBlueRgba = (d: number[]) =>
      d[0]! < 60 && d[1]! > 50 && d[1]! < 130 && d[2]! > 180 && d[3] === 255;
    const isBlackRgba = (d: number[]) =>
      d[0]! < 20 && d[1]! < 20 && d[2]! < 20 && d[3] === 255;
    const isGreenRgba = (d: number[]) =>
      d[0]! < 40 && d[1]! > 140 && d[2]! < 65 && d[3] === 255;

    // 1a. Mid-load page switch (500ms delayed /media, switch page 1 -> page 2 after 4 frames)
    await page.evaluate(async () => {
      const { React, root, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-switch', sourceId: 's-switch', sliceId: 'switch-1',
        sourceTitle: 'TwoPage.pdf', pageNo: 1, locator: 'Page 1', isEn: true,
      }));
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-switch', sourceId: 's-switch', sliceId: 'switch-1',
        sourceTitle: 'TwoPage.pdf', pageNo: 2, locator: 'Page 2', isEn: true,
      }));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-switch-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const switchPx = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-switch-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(isBlueRgba(switchPx), `Expected blue RGBA, got ${JSON.stringify(switchPx)}`).toBe(true);

    // 1b. React StrictMode double-mount with 500ms delayed /media
    await page.evaluate(() => {
      const { React, root, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      root.render(React.createElement(React.StrictMode, null,
        React.createElement(previewMod.PdfAnchorPreview, {
          projectId: 'p-strict', sourceId: 's-strict', sliceId: 'strict-1',
          sourceTitle: 'Strict.pdf', pageNo: 1, locator: 'Page 1', isEn: true,
        }),
      ));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-strict-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const strictPx = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-strict-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(isBlackRgba(strictPx), `Expected black RGBA, got ${JSON.stringify(strictPx)}`).toBe(true);

    // 2. openAuthenticatedPdf cross-identity late response closes reserved tab & NEVER navigates to old user blob
    const popupWait = context.waitForEvent('page', { timeout: 10_000 });
    await page.evaluate(async () => {
      const { clientMod, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      clientMod.setApiAuthTokenProvider(async () => 'old-user-token');
      (window as unknown as Record<string, unknown>).__lateOpenErr = null;
      previewMod.openAuthenticatedPdf('/api/projects/p-delayopen/sources/s-delayopen/media', 1)
        .catch((err: Error) => {
          (window as unknown as Record<string, unknown>).__lateOpenErr = err?.name ?? String(err);
        });
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
      clientMod.setApiAuthTokenProvider(null);
      previewMod.clearPdfPreviewCaches();
    });
    const delayedPopup = await popupWait;
    await page.waitForTimeout(700);
    expect(delayedPopup.isClosed()).toBe(true);
    const lateOpenErr = await page.evaluate(() => (window as unknown as { __lateOpenErr: string | null }).__lateOpenErr);
    expect(lateOpenErr).toBe('AbortError');

    // 3. Same-source rebind black -> blue
    await page.evaluate(() => {
      const { React, root, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-rebind', sourceId: 's-rebind', sliceId: 'rebind-1',
        sourceTitle: 'Rebind.pdf', pageNo: 1, locator: 'Page 1', cacheKeySuffix: 'black', isEn: true,
      }));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-rebind-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const pxBlack = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-rebind-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    rebindColor = 'blue';
    await page.evaluate(() => {
      const { React, root, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-rebind', sourceId: 's-rebind', sliceId: 'rebind-1',
        sourceTitle: 'Rebind.pdf', pageNo: 1, locator: 'Page 1', cacheKeySuffix: 'blue', isEn: true,
      }));
    });
    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-rebind-1"] canvas') as HTMLCanvasElement | null;
      if (!c || c.classList.contains('hidden') || c.width === 0) return false;
      const d = c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data;
      return d[2] > 180;
    }, { timeout: 15_000 });
    const pxBlue = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-rebind-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(isBlackRgba(pxBlack), `Expected black RGBA, got ${JSON.stringify(pxBlack)}`).toBe(true);
    expect(isBlueRgba(pxBlue), `Expected blue RGBA, got ${JSON.stringify(pxBlue)}`).toBe(true);
    expect(rebindRequests).toEqual(['black', 'blue']);

    // 4. Direct live mounted A -> B identity switch (check A RGBA -> wiped canvas -> B RGBA)
    await page.evaluate(() => {
      const { React, root, clientMod, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      clientMod.setApiAuthTokenProvider(async () => 'token-A');
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-auth', sourceId: 's-auth', sliceId: 'auth-1',
        sourceTitle: 'Auth.pdf', pageNo: 1, locator: 'Page 1', isEn: true,
      }));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-auth-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const authPxA = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-auth-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(isBlackRgba(authPxA), `Expected A black RGBA, got ${JSON.stringify(authPxA)}`).toBe(true);

    const wipedDuringSwitch = await page.evaluate(() => {
      const { clientMod, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      previewMod.setPdfPreviewAuthTransitioning(true);
      const c = document.querySelector('[data-testid="slice-pdf-preview-auth-1"] canvas') as HTMLCanvasElement | null;
      const wiped = !c || c.width === 0 || c.height === 0 || c.classList.contains('hidden');
      clientMod.setApiAuthTokenProvider(async () => 'token-B');
      previewMod.setPdfPreviewAuthTransitioning(false);
      return wiped;
    });
    expect(wipedDuringSwitch).toBe(true);
    await page.waitForFunction(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-auth-1"] canvas') as HTMLCanvasElement | null;
      if (!c || c.classList.contains('hidden') || c.width === 0) return false;
      const d = c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data;
      return d[0]! < 60 && d[1]! > 50 && d[1]! < 130 && d[2]! > 180 && d[3] === 255;
    }, { timeout: 15_000 });
    const authPxB = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-auth-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(isBlueRgba(authPxB), `Expected B blue RGBA, got ${JSON.stringify(authPxB)}`).toBe(true);
    expect(authSwitchRequests).toEqual(['Bearer token-A', 'Bearer token-B']);

    // 5. 8 concurrent acquirePdfDocument leases -> ALL 8 getPage(1) succeed with 0 premature kills!
    const leaseResult = await page.evaluate(async () => {
      const { root, clientMod, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      // Unmount auth-1 before clearing auth token so it does not re-fetch with no token (401 -> /pdf-page)
      root.render(null);
      await new Promise((r) => setTimeout(r, 50));
      clientMod.setApiAuthTokenProvider(null);
      previewMod.clearPdfPreviewCaches();
      await new Promise((r) => setTimeout(r, 100));
      const start = { ...(window as unknown as { __hq19Workers: { created: number; terminated: number } }).__hq19Workers };
      const urls = Array.from({ length: 8 }, (_, i) => `/api/projects/p-conc/sources/s-conc-lease-${i + 1}/media`);
      const leases = await Promise.all(urls.map((u) => previewMod.acquirePdfDocument(u)));
      const pages = await Promise.all(leases.map((l: { doc: { getPage: (n: number) => Promise<unknown> } }) => l.doc.getPage(1)));
      const duringHold = { ...(window as unknown as { __hq19Workers: { created: number; terminated: number } }).__hq19Workers };
      for (const l of leases) l.release();
      await new Promise((r) => setTimeout(r, 200));
      const afterRelease = { ...(window as unknown as { __hq19Workers: { created: number; terminated: number } }).__hq19Workers };
      return {
        pageCount: pages.length,
        createdDelta: afterRelease.created - start.created,
        killedDuringHold: duringHold.terminated - start.terminated,
        killedAfterRelease: afterRelease.terminated - start.terminated,
      };
    });
    expect(leaseResult).toEqual({
      pageCount: 8,
      createdDelta: 8,
      killedDuringHold: 0,
      killedAfterRelease: 2,
    });
    expect(pdfPageFallbacks).toBe(0);

    // 6. CCITT G4 8x8 black PDF + wasm whitelist
    const wasm = await page.evaluate(async () => {
      const ok = await fetch('/pdfjs/wasm/jbig2.wasm');
      const blocked = await fetch('/pdfjs/wasm/quickjs-eval.wasm');
      return { jbig2: ok.status, ct: ok.headers.get('content-type'), quickjs: blocked.status };
    });
    expect(wasm).toEqual({ jbig2: 200, ct: 'application/wasm', quickjs: 404 });
    await page.evaluate(() => {
      const { React, root, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-conc', sourceId: 's-conc-ccitt', sliceId: 'ccitt-1',
        sourceTitle: 'Ccitt.pdf', pageNo: 1, locator: 'Page 1', isEn: true,
      }));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-ccitt-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const ccitt = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-ccitt-1"] canvas') as HTMLCanvasElement;
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i]! < 16 && d[i + 1]! < 16 && d[i + 2]! < 16) dark += 1;
      return { w: c.width, h: c.height, darkRatio: dark / (c.width * c.height) };
    });
    expect(ccitt).toEqual({ w: 1200, h: 1600, darkRatio: 1 });

    // 7. Single-click Open PDF (Bearer-only) opens strictly 1 tab
    let openAuth = '';
    await page.route('**/api/projects/p-open/sources/s-open/media', async (route) => {
      openAuth = route.request().headers()['authorization'] ?? '';
      await route.fulfill({ status: 200, contentType: 'application/pdf', headers: { 'cache-control': 'no-store' }, body: bluePdf });
    });
    await page.evaluate(() => {
      const { React, root, clientMod, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      clientMod.setApiAuthTokenProvider(async () => 'open-token');
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-open', sourceId: 's-open', sliceId: 'open-1',
        sourceTitle: 'Open.pdf', pageNo: 1, locator: 'Page 1', isEn: true,
      }));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-open-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const pagesBefore = context.pages().length;
    const openPopupP = context.waitForEvent('page', { timeout: 10_000 });
    await page.locator('[data-testid="slice-pdf-open-open-1"]').click();
    const openPopup = await openPopupP;
    await openPopup.waitForURL((u) => u.protocol === 'blob:', { timeout: 10_000 });
    expect(context.pages().length - pagesBefore).toBe(1);
    expect(openAuth).toBe('Bearer open-token');
    await openPopup.close().catch(() => {});

    // 8. Real PdfAnchorPreview forced /media 500 -> /pdf-page/1 fallback matrix (200 green PNG / 401 / 501)
    const fbAuthSeen: string[] = [];
    await page.route('**/api/projects/p-fb/sources/s-fb-*/media', async (route) => {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"errorCode":"MEDIA_FAIL"}' });
    });
    await page.route('**/api/projects/p-fb/sources/s-fb-ok/pdf-page/1', async (route) => {
      fbAuthSeen.push(route.request().headers()['authorization'] ?? '');
      const pngDataUrl = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 200;
        c.height = 200;
        const ctx = c.getContext('2d')!;
        ctx.fillStyle = '#18A030';
        ctx.fillRect(0, 0, 200, 200);
        return c.toDataURL('image/png').split(',')[1]!;
      });
      await route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(pngDataUrl, 'base64') });
    });
    await page.route('**/api/projects/p-fb/sources/s-fb-401/pdf-page/1', async (route) => {
      fbAuthSeen.push(route.request().headers()['authorization'] ?? '');
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"errorCode":"AUTH_REQUIRED"}' });
    });
    await page.route('**/api/projects/p-fb/sources/s-fb-501/pdf-page/1', async (route) => {
      fbAuthSeen.push(route.request().headers()['authorization'] ?? '');
      await route.fulfill({ status: 501, contentType: 'application/json', body: '{"errorCode":"PDF_RENDER_UNAVAILABLE"}' });
    });

    // 8a. 200 green PNG through real PdfAnchorPreview
    await page.evaluate(() => {
      const { React, root, clientMod, previewMod } = (window as unknown as { __hq19: any }).__hq19;
      clientMod.setApiAuthTokenProvider(async () => 'png-ok');
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: 'p-fb', sourceId: 's-fb-ok', sliceId: 'fb-ok',
        sourceTitle: 'FallbackOk.pdf', pageNo: 1, locator: 'Page 1', isEn: true,
      }));
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-fb-ok"] canvas:not(.hidden)', { timeout: 15_000 });
    const fbGreenPx = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-fb-ok"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(isGreenRgba(fbGreenPx), `Expected green fallback RGBA, got ${JSON.stringify(fbGreenPx)}`).toBe(true);

    // 8b. 401 and 501 exit loading cleanly and display error fallback UI
    for (const sid of ['s-fb-401', 's-fb-501']) {
      await page.evaluate((sourceId) => {
        const { React, root, previewMod } = (window as unknown as { __hq19: any }).__hq19;
        root.render(React.createElement(previewMod.PdfAnchorPreview, {
          key: sourceId,
          projectId: 'p-fb', sourceId, sliceId: sourceId,
          sourceTitle: `${sourceId}.pdf`, pageNo: 1, locator: 'Page 1 · Fallback', isEn: true,
        }));
      }, sid);
      await page.waitForFunction((sourceId) => {
        const el = document.querySelector(`[data-testid="slice-pdf-preview-${sourceId}"]`);
        return Boolean(el && !el.textContent?.includes('Rendering PDF page') && el.textContent?.includes('Fallback'));
      }, sid, { timeout: 15_000 });
    }
    expect(fbAuthSeen).toEqual(['Bearer png-ok', 'Bearer png-ok', 'Bearer png-ok']);

    // 9. Mount REAL production SourcesStage for BOTH 160x3200 tall AND 1200x240 wide PNGs!
    const stageChecks = await page.evaluate(async () => {
      const loadMod = (spec: string) => import(/* @vite-ignore */ spec);
      const { React, root, clientMod } = (window as unknown as { __hq19: any }).__hq19;
      clientMod.setApiAuthTokenProvider(null);
      const { SourcesStage } = await loadMod('/src/components/SourcesStage.tsx');
      const { ThemeProvider } = await loadMod('/src/domain/theme.tsx');
      const { LocaleProvider } = await loadMod('/src/domain/i18n.tsx');
      const { CASE_04_PROJECT_ID, INITIAL_SLICES, INITIAL_SOURCES } = await loadMod('/src/domain/data.ts');

      const makePng = (w: number, h: number, color: string) => {
        const cvs = document.createElement('canvas');
        cvs.width = w;
        cvs.height = h;
        const ctx = cvs.getContext('2d')!;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, w, h);
        return cvs.toDataURL('image/png');
      };

      const runCase = async (w: number, h: number, reg: { x: number; y: number; w: number; h: number }) => {
        const srcUrl = makePng(w, h, '#334155');
        const src = {
          ...INITIAL_SOURCES[0],
          id: `SRC-IMG-${w}x${h}`,
          title: `Img ${w}x${h}`,
          modality: 'image',
          imageUrl: srcUrl,
          regions: [{ id: 'reg-1', ...reg, label: 'Target', caption: 'Target region' }],
        };
        const sl = {
          ...INITIAL_SLICES[0],
          id: `SLC-${w}x${h}`,
          sourceId: src.id,
          regionId: 'reg-1',
        };
        root.render(React.createElement(
          ThemeProvider,
          { initialMode: 'light', initialSystemDark: false },
          React.createElement(
            LocaleProvider,
            { locale: 'en', setLocale: () => {} },
            React.createElement(SourcesStage, {
              key: src.id,
              projectId: CASE_04_PROJECT_ID,
              sources: [src],
              slices: [sl],
              highlightedSliceId: sl.id,
              sourceFilterId: src.id,
              modalityFilter: null,
              signalFilterId: null,
              activeSliceTheme: 'all',
              onUpdateFilters: () => {},
              onResetFilters: () => {},
            }),
          ),
        ));
        for (let i = 0; i < 8; i++) await new Promise((r) => requestAnimationFrame(r));
        const imgEl = document.querySelector('[data-testid="image-preview-stage"] img') as HTMLImageElement | null;
        if (!imgEl) {
          throw new Error(`image-preview-stage img missing for ${w}x${h}; dom=${document.getElementById('hq19-mount')?.textContent?.slice(0, 200)}`);
        }
        if (!imgEl.complete) await new Promise((r) => { imgEl.onload = r; });
        for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
        const stageRect = document.querySelector('[data-testid="image-preview-stage"]')!.getBoundingClientRect();
        const imgRect = imgEl.getBoundingClientRect();
        const mEl = document.querySelector('[data-testid="image-region-marquee-active"]')!;
        const rEl = mEl.querySelector('span[aria-hidden="true"]')!;
        const mRect = mEl.getBoundingClientRect();
        const rRect = rEl.getBoundingClientRect();
      return {
        nat: { w: imgEl.naturalWidth, h: imgEl.naturalHeight },
        stage: { left: stageRect.left, top: stageRect.top, right: stageRect.right, bottom: stageRect.bottom, w: stageRect.width, h: stageRect.height },
        img: { left: imgRect.left, top: imgRect.top, right: imgRect.right, bottom: imgRect.bottom, w: imgRect.width, h: imgRect.height },
        marquee: { left: mRect.left, top: mRect.top, right: mRect.right, bottom: mRect.bottom, w: mRect.width, h: mRect.height },
        ring: { left: rRect.left, top: rRect.top, right: rRect.right, bottom: rRect.bottom, w: rRect.width, h: rRect.height, borderLeftWidth: getComputedStyle(rEl).borderLeftWidth },
      };
    };

      const tall = await runCase(160, 3200, { x: 95, y: 10, w: 5, h: 10 });
      const wide = await runCase(1200, 240, { x: 92, y: 80, w: 8, h: 20 });
      return { tall, wide };
    });

    const assertMarqueeGeometry = (
      label: string,
      sample: {
        stage: { left: number; top: number; right: number; bottom: number; w: number; h: number };
        img: { left: number; top: number; right: number; bottom: number; w: number; h: number };
        marquee: { left: number; top: number; right: number; bottom: number; w: number; h: number };
        ring: { left: number; top: number; right: number; bottom: number; w: number; h: number; borderLeftWidth: string };
      },
      reg: { x: number; y: number; w: number; h: number },
    ) => {
      // stage edges match img edges <= 1.0px
      expect(Math.abs(sample.stage.left - sample.img.left), `${label} stage.left`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.stage.top - sample.img.top), `${label} stage.top`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.stage.right - sample.img.right), `${label} stage.right`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.stage.bottom - sample.img.bottom), `${label} stage.bottom`).toBeLessThanOrEqual(1.0);

      // exact expected marquee edges derived from imgRect + reg percentages
      const expLeft = sample.img.left + (reg.x / 100) * sample.img.w;
      const expTop = sample.img.top + (reg.y / 100) * sample.img.h;
      const expW = (reg.w / 100) * sample.img.w;
      const expH = (reg.h / 100) * sample.img.h;
      const expRight = expLeft + expW;
      const expBottom = expTop + expH;

      expect(sample.marquee.w, `${label} marquee.w > 0`).toBeGreaterThan(0);
      expect(sample.marquee.h, `${label} marquee.h > 0`).toBeGreaterThan(0);
      expect(Math.abs(sample.marquee.left - expLeft), `${label} marquee.left`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.marquee.top - expTop), `${label} marquee.top`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.marquee.right - expRight), `${label} marquee.right`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.marquee.bottom - expBottom), `${label} marquee.bottom`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.marquee.w - expW), `${label} marquee.w`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.marquee.h - expH), `${label} marquee.h`).toBeLessThanOrEqual(1.0);

      // inner ring matches marquee edges <= 1.0px, zero layout border, never escapes img bounds
      expect(sample.ring.borderLeftWidth, `${label} ring borderLeftWidth`).toBe('0px');
      expect(Math.abs(sample.ring.left - sample.marquee.left), `${label} ring.left`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.ring.top - sample.marquee.top), `${label} ring.top`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.ring.right - sample.marquee.right), `${label} ring.right`).toBeLessThanOrEqual(1.0);
      expect(Math.abs(sample.ring.bottom - sample.marquee.bottom), `${label} ring.bottom`).toBeLessThanOrEqual(1.0);
      expect(sample.ring.right, `${label} ring.right <= img.right`).toBeLessThanOrEqual(sample.img.right + 0.1);
      expect(sample.ring.bottom, `${label} ring.bottom <= img.bottom`).toBeLessThanOrEqual(sample.img.bottom + 0.1);
    };

    expect(stageChecks.tall.nat).toEqual({ w: 160, h: 3200 });
    expect(stageChecks.tall.img.w).toBeCloseTo(21, 0);
    expect(stageChecks.tall.img.h).toBeCloseTo(420, 0);
    expect(stageChecks.tall.marquee.w).toBeGreaterThan(0.5);
    expect(stageChecks.tall.marquee.w).toBeLessThanOrEqual(1.1);
    assertMarqueeGeometry('tall-160x3200', stageChecks.tall, { x: 95, y: 10, w: 5, h: 10 });

    expect(stageChecks.wide.nat).toEqual({ w: 1200, h: 240 });
    expect(stageChecks.wide.img.w / stageChecks.wide.img.h).toBeCloseTo(5, 1);
    assertMarqueeGeometry('wide-1200x240', stageChecks.wide, { x: 92, y: 80, w: 8, h: 20 });
  } finally {
    await browser?.close().catch(() => {});
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
        httpServer!.closeAllConnections?.();
      });
    }
    await appInstance?.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hq#19 cross-tenant security: stale fn_session Cookie + failing new token MUST fail closed and never show User A PDF to User B', async () => {
  test.setTimeout(90_000);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-hq19-xtenant-'));
  let appInstance: Awaited<ReturnType<typeof createApp>> | null = null;
  let httpServer: http.Server | null = null;
  let browser: Browser | null = null;

  try {
    const userA = { uid: 'uid-tenant-A', email: 'a@example.com', displayName: 'Tenant A', photoURL: null, emailVerified: true };
    const userB = { uid: 'uid-tenant-B', email: 'b@example.com', displayName: 'Tenant B', photoURL: null, emailVerified: true };
    appInstance = await createApp({
      inMemory: true,
      dataDir,
      mode: 'development',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        DISABLE_HMR: 'true',
        FIELDNOTES_AUTH_MODE: 'firebase',
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
      cloudAuthVerifyTokenOverride: async (token) => {
        if (token === 'token-A') return userA;
        if (token === 'token-B') return userB;
        return null;
      },
    });
    httpServer = http.createServer(appInstance.app);
    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    // Create private project & upload blue PDF owned strictly by User A
    const authA = { Authorization: 'Bearer token-A' };
    const projRes = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: { ...authA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Tenant A Private' }),
    });
    expect(projRes.status).toBe(201);
    const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const bluePdf = buildSolidPdf(
      (24 / 255).toFixed(4),
      (89 / 255).toFixed(4),
      (230 / 255).toFixed(4),
    );
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bluePdf)], { type: 'application/pdf' }), 'private_a.pdf');
    const upRes = await fetch(`${origin}/api/projects/${encodeURIComponent(projectId)}/sources/upload`, {
      method: 'POST',
      headers: authA,
      body: form,
    });
    expect(upRes.status).toBe(200);
    const sourceId = ((await upRes.json()) as { source: { id: string } }).source.id;

    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    const mediaStatuses: Array<{ auth: string; status: number }> = [];
    page.on('response', (res) => {
      if (res.url().includes(`/sources/${sourceId}/media`)) {
        mediaStatuses.push({
          auth: res.request().headers()['authorization'] ?? 'NO_AUTH',
          status: res.status(),
        });
      }
    });

    await page.goto(origin, { waitUntil: 'networkidle' });

    // 1. User A logs in via /api/auth/session (sets real fn_session HttpOnly cookie) and views blue PDF
    await page.evaluate(async ({ projectId: pid, sourceId: sid }) => {
      const loadMod = (spec: string) => import(/* @vite-ignore */ spec);
      const ReactMod = await loadMod('/node_modules/.vite/deps/react.js');
      const ReactDOMClientMod = await loadMod('/node_modules/.vite/deps/react-dom_client.js');
      const clientMod = await loadMod('/src/api/client.ts');
      const previewMod = await loadMod('/src/components/PdfAnchorPreview.tsx');
      const rootEl = document.createElement('div');
      rootEl.id = 'hq19-xtenant';
      rootEl.style.cssText = 'position:relative;z-index:9999;background:#fff;padding:16px;';
      const appRoot = document.getElementById('root');
      if (appRoot) appRoot.style.display = 'none';
      document.body.appendChild(rootEl);

      await clientMod.syncCloudAuthSession('token-A');
      clientMod.setApiAuthTokenProvider(async () => 'token-A');

      const React = ReactMod.default ?? ReactMod;
      const root = (ReactDOMClientMod.default ?? ReactDOMClientMod).createRoot(rootEl);
      (window as unknown as Record<string, unknown>).__xt = { React, root, clientMod, previewMod };
      root.render(React.createElement(previewMod.PdfAnchorPreview, {
        projectId: pid, sourceId: sid, sliceId: 'xt-1',
        sourceTitle: 'PrivateA.pdf', pageNo: 1, locator: 'Page 1 · Private', isEn: true,
      }));
    }, { projectId, sourceId });

    await page.waitForSelector('[data-testid="slice-pdf-preview-xt-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const pxA = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-xt-1"] canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    expect(pxA[0]! < 60 && pxA[1]! > 50 && pxA[1]! < 130 && pxA[2]! > 180 && pxA[3] === 255).toBe(true);

    // 2. Switch to User B whose FIRST getIdToken() call throws, while A's stale fn_session Cookie IS STILL PRESENT!
    const afterSwitchToFailingB = await page.evaluate(async () => {
      const { clientMod, previewMod } = (window as unknown as { __xt: any }).__xt;
      previewMod.setPdfPreviewAuthTransitioning(true);
      const c = document.querySelector('[data-testid="slice-pdf-preview-xt-1"] canvas') as HTMLCanvasElement | null;
      const clearedImmediately = !c || c.width === 0 || c.height === 0 || c.classList.contains('hidden');
      let threwOnce = false;
      clientMod.setApiAuthTokenProvider(async () => {
        if (!threwOnce) {
          threwOnce = true;
          throw new Error('simulated transient token failure for B');
        }
        return 'token-B';
      });
      previewMod.setPdfPreviewAuthTransitioning(false);
      await new Promise((r) => setTimeout(r, 350));
      const cAfter = document.querySelector('[data-testid="slice-pdf-preview-xt-1"] canvas') as HTMLCanvasElement | null;
      const stillHidden = !cAfter || cAfter.width === 0 || cAfter.classList.contains('hidden');
      return { clearedImmediately, stillHidden };
    });
    expect(afterSwitchToFailingB.clearedImmediately).toBe(true);
    expect(afterSwitchToFailingB.stillHidden).toBe(true);
    // CRITICAL: NO unauthenticated cookie-only 200 request may have fired!
    expect(mediaStatuses.filter((m) => m.auth === 'NO_AUTH')).toEqual([]);

    // 3. Complete User B's /api/auth/session sync and reload -> B gets 403 error state & ZERO User A pixels!
    await page.evaluate(async () => {
      const { clientMod, previewMod } = (window as unknown as { __xt: any }).__xt;
      previewMod.setPdfPreviewAuthTransitioning(true);
      await clientMod.syncCloudAuthSession('token-B');
      clientMod.setApiAuthTokenProvider(async () => 'token-B');
      previewMod.setPdfPreviewAuthTransitioning(false);
    });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="slice-pdf-preview-xt-1"]');
      return Boolean(el && !el.textContent?.includes('Rendering PDF page') && el.textContent?.includes('Private'));
    }, { timeout: 15_000 });
    const finalCanvasState = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-xt-1"] canvas') as HTMLCanvasElement | null;
      return { hidden: !c || c.classList.contains('hidden'), width: c?.width ?? 0 };
    });
    expect(finalCanvasState.hidden || finalCanvasState.width === 0).toBe(true);
    expect(mediaStatuses.some((m) => m.auth === 'Bearer token-B' && m.status === 403)).toBe(true);
  } finally {
    await browser?.close().catch(() => {});
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
        httpServer!.closeAllConnections?.();
      });
    }
    await appInstance?.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hq#19 CloudAuthProvider interleaved logout race + delayed logout Open PDF guard', async () => {
  test.setTimeout(25_000);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-hq19-race-'));
  let appInstance: Awaited<ReturnType<typeof createApp>> | null = null;
  let httpServer: http.Server | null = null;
  let browser: Browser | null = null;

  try {
    const userA = { uid: 'uid-race-A', email: 'ra@example.com', displayName: 'Race A', photoURL: null, emailVerified: true };
    const userB = { uid: 'uid-race-B', email: 'rb@example.com', displayName: 'Race B', photoURL: null, emailVerified: true };
    appInstance = await createApp({
      inMemory: true,
      dataDir,
      mode: 'development',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        DISABLE_HMR: 'true',
        FIELDNOTES_AUTH_MODE: 'firebase',
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
      cloudAuthVerifyTokenOverride: async (token) => {
        if (token === 'race-token-A') return userA;
        if (token === 'race-token-B') return userB;
        return null;
      },
    });
    httpServer = http.createServer(appInstance.app);
    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    // Create User B's private blue PDF
    const authB = { Authorization: 'Bearer race-token-B' };
    const projRes = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: { ...authB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'User B Private' }),
    });
    expect(projRes.status).toBe(201);
    const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const bluePdf = buildSolidPdf(
      (24 / 255).toFixed(4),
      (89 / 255).toFixed(4),
      (230 / 255).toFixed(4),
    );
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bluePdf)], { type: 'application/pdf' }), 'private_b.pdf');
    const upRes = await fetch(`${origin}/api/projects/${encodeURIComponent(projectId)}/sources/upload`, {
      method: 'POST',
      headers: authB,
      body: form,
    });
    expect(upRes.status).toBe(200);
    const sourceId = ((await upRes.json()) as { source: { id: string } }).source.id;

    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    // Stub Firebase SDK modules served by Vite so we mount the 100% REAL CloudAuthProvider + CloudAuthGate + PdfAnchorPreview
    await page.route('**/api/auth/config', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'firebase',
          firebaseConfig: { apiKey: 'test', authDomain: 'test.local', projectId: 'test-proj' },
        }),
      });
    });
    await page.route((u) => u.pathname.includes('/firebase_app') || u.pathname.endsWith('/firebase/app'), async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: 'export const getApps = () => [{}]; export const initializeApp = () => ({});',
      });
    });
    await page.route((u) => u.pathname.includes('/firebase_auth') || u.pathname.endsWith('/firebase/auth'), async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: `
          window.__fbAuthCbs = window.__fbAuthCbs || [];
          export const getAuth = () => ({ __stubAuth: true });
          export const onAuthStateChanged = (_auth, cb) => {
            window.__fbAuthCbs.push(cb);
            return () => {
              const idx = window.__fbAuthCbs.indexOf(cb);
              if (idx >= 0) window.__fbAuthCbs.splice(idx, 1);
            };
          };
          export const GoogleAuthProvider = class { setCustomParameters() {} };
          export const signInWithPopup = async () => {};
          export const signOut = async () => { window.__fbSignOutCalls = (window.__fbSignOutCalls || 0) + 1; };
        `,
      });
    });

    let authSessionCalls = 0;
    let mediaCallsAfterSignOut = 0;
    let inLogoutWindow = false;
    let releaseLogout: (() => void) | null = null;

    page.on('request', (req) => {
      if (req.url().includes('/api/auth/session')) authSessionCalls += 1;
      if (inLogoutWindow && req.url().includes(`/sources/${sourceId}/media`)) {
        mediaCallsAfterSignOut += 1;
      }
    });
    await page.route('**/api/auth/logout', async (route) => {
      await new Promise<void>((resolve) => {
        releaseLogout = resolve;
      });
      await route.continue();
    });

    await page.goto(origin, { waitUntil: 'networkidle' });

    // Mount real CloudAuthProvider + CloudAuthGate + PdfAnchorPreview
    await page.evaluate(async ({ projectId: pid, sourceId: sid }) => {
      const loadMod = (spec: string) => import(/* @vite-ignore */ spec);
      const ReactMod = await loadMod('/node_modules/.vite/deps/react.js');
      const ReactDOMClientMod = await loadMod('/node_modules/.vite/deps/react-dom_client.js');
      const authCtxMod = await loadMod('/src/auth/CloudAuthContext.tsx');
      const previewMod = await loadMod('/src/components/PdfAnchorPreview.tsx');

      const React = ReactMod.default ?? ReactMod;
      const rootEl = document.createElement('div');
      rootEl.id = 'hq19-race-root';
      rootEl.style.cssText = 'position:relative;z-index:9999;background:#fff;padding:16px;';
      const appRoot = document.getElementById('root');
      if (appRoot) appRoot.style.display = 'none';
      document.body.appendChild(rootEl);

      function Probe() {
        const ctx = authCtxMod.useCloudAuth();
        (window as any).__raceAuth = ctx;
        return null;
      }

      function Harness() {
        const ctx = authCtxMod.useCloudAuth();
        return React.createElement(
          'div',
          { 'data-testid': 'race-harness', 'data-uid': ctx.user?.uid ?? '' },
          React.createElement(previewMod.PdfAnchorPreview, {
            projectId: pid, sourceId: sid, sliceId: 'race-1',
            sourceTitle: 'PrivateB.pdf', pageNo: 1, locator: 'Page 1 · PrivateB', isEn: true,
          }),
        );
      }

      const root = (ReactDOMClientMod.default ?? ReactDOMClientMod).createRoot(rootEl);
      root.render(
        React.createElement(
          authCtxMod.CloudAuthProvider,
          null,
          React.createElement(Probe),
          React.createElement(authCtxMod.CloudAuthGate, null, React.createElement(Harness)),
        ),
      );
      (window as any).__racePreviewMod = previewMod;
    }, { projectId, sourceId });

    // Wait for the Harness CloudAuthProvider (second subscriber, after hidden #root) to register
    await page.waitForFunction(() => Array.isArray((window as any).__fbAuthCbs) && (window as any).__fbAuthCbs.length >= 2, { timeout: 10_000 });
    await page.evaluate(() => {
      (window as any).__fbAuthCb = (window as any).__fbAuthCbs[(window as any).__fbAuthCbs.length - 1];
    });

    // Step 1: User A logs in -> hits 403 on User B's file
    await page.evaluate(async () => {
      await (window as any).__fbAuthCb({
        uid: 'uid-race-A',
        email: 'ra@example.com',
        displayName: 'Race A',
        photoURL: null,
        getIdToken: async () => 'race-token-A',
      });
    });
    await page.waitForSelector('[data-testid="race-harness"][data-uid="uid-race-A"]', { timeout: 10_000 });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="slice-pdf-preview-race-1"]');
      return Boolean(el && !el.textContent?.includes('Rendering PDF page'));
    }, { timeout: 10_000 });

    // Step 2: Switch to User B with DELAYED getIdToken()
    await page.evaluate(() => {
      (window as any).__delayedBTokenResolve = null;
      (window as any).__fbAuthCb({
        uid: 'uid-race-B',
        email: 'rb@example.com',
        displayName: 'Race B',
        photoURL: null,
        getIdToken: () =>
          new Promise<string>((resolve) => {
            (window as any).__delayedBTokenResolve = resolve;
          }),
      });
    });
    await page.waitForTimeout(80);
    const sessionCallsBeforeSignOut = authSessionCalls;

    // Step 3: Trigger real signOut() while /api/auth/logout is delayed!
    // During logout transition (#8), clicking Open PDF MUST be disabled (0 /media, 0 popups)!
    inLogoutWindow = true;
    await page.evaluate(() => {
      (window as any).__signOutPromise = (window as any).__raceAuth.signOut();
    });
    await page.waitForTimeout(100);
    const pagesBeforeOpenClick = context.pages().length;
    const openCtrlState = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="slice-pdf-open-race-1"]') as HTMLElement | null;
      return {
        tag: el?.tagName ?? null,
        hasHref: el?.hasAttribute('href') ?? false,
        disabled: (el as HTMLButtonElement | null)?.disabled ?? false,
      };
    });
    expect(openCtrlState.tag).toBe('BUTTON');
    expect(openCtrlState.hasHref).toBe(false);
    expect(openCtrlState.disabled).toBe(true);
    await page.locator('[data-testid="slice-pdf-open-race-1"]').click({ force: true });
    await page.waitForTimeout(120);
    expect(context.pages().length).toBe(pagesBeforeOpenClick);
    expect(mediaCallsAfterSignOut).toBe(0);

    // Step 4: Release /api/auth/logout 200 and fire empty-user callback
    releaseLogout!();
    await page.evaluate(async () => {
      await (window as any).__signOutPromise;
      await (window as any).__fbAuthCb(null);
    });
    await page.waitForFunction(
      () =>
        (window as any).__raceAuth?.user === null &&
        document.querySelector('[data-testid="race-harness"]') === null,
      { timeout: 10_000 },
    );

    // Step 5: NOW resolve User B's delayed getIdToken() -> stale callback MUST be completely ignored!
    await page.evaluate(async () => {
      if (typeof (window as any).__delayedBTokenResolve === 'function') {
        (window as any).__delayedBTokenResolve('race-token-B');
      }
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(authSessionCalls).toBe(sessionCallsBeforeSignOut);
    expect(mediaCallsAfterSignOut).toBe(0);
    const finalState = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="slice-pdf-preview-race-1"] canvas') as HTMLCanvasElement | null;
      return {
        uid: (window as any).__raceAuth?.user?.uid ?? null,
        canvasVisible: Boolean(canvas && !canvas.classList.contains('hidden') && canvas.width > 0),
        gateShown: document.querySelector('[data-testid="race-harness"]') === null,
      };
    });
    expect(finalState).toEqual({ uid: null, canvasVisible: false, gateShown: true });
  } finally {
    await browser?.close().catch(() => {});
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
        httpServer!.closeAllConnections?.();
      });
    }
    await appInstance?.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hq#19 CloudAuthProvider logout-in-flight superseded by new login B releases gate and renders B blue PDF', async () => {
  test.setTimeout(60_000);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-hq19-relogin-'));
  let appInstance: Awaited<ReturnType<typeof createApp>> | null = null;
  let httpServer: http.Server | null = null;
  let browser: Browser | null = null;

  try {
    const userA = { uid: 'uid-relog-A', email: 'ra2@example.com', displayName: 'Relog A', photoURL: null, emailVerified: true };
    const userB = { uid: 'uid-relog-B', email: 'rb2@example.com', displayName: 'Relog B', photoURL: null, emailVerified: true };
    appInstance = await createApp({
      inMemory: true,
      dataDir,
      mode: 'development',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        DISABLE_HMR: 'true',
        FIELDNOTES_AUTH_MODE: 'firebase',
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
      cloudAuthVerifyTokenOverride: async (token) => {
        if (token === 'relog-token-A') return userA;
        if (token === 'relog-token-B') return userB;
        return null;
      },
    });
    httpServer = http.createServer(appInstance.app);
    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    // Create User B's private blue PDF
    const authB = { Authorization: 'Bearer relog-token-B' };
    const projRes = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: { ...authB, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'User B Relogin Private' }),
    });
    expect(projRes.status).toBe(201);
    const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const bluePdf = buildSolidPdf(
      (24 / 255).toFixed(4),
      (89 / 255).toFixed(4),
      (230 / 255).toFixed(4),
    );
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bluePdf)], { type: 'application/pdf' }), 'relog_b.pdf');
    const upRes = await fetch(`${origin}/api/projects/${encodeURIComponent(projectId)}/sources/upload`, {
      method: 'POST',
      headers: authB,
      body: form,
    });
    expect(upRes.status).toBe(200);
    const sourceId = ((await upRes.json()) as { source: { id: string } }).source.id;

    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    await page.route('**/api/auth/config', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'firebase',
          firebaseConfig: { apiKey: 'test', authDomain: 'test.local', projectId: 'test-proj' },
        }),
      });
    });
    await page.route((u) => u.pathname.includes('/firebase_app') || u.pathname.endsWith('/firebase/app'), async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: 'export const getApps = () => [{}]; export const initializeApp = () => ({});',
      });
    });
    await page.route((u) => u.pathname.includes('/firebase_auth') || u.pathname.endsWith('/firebase/auth'), async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: `
          window.__fbAuthCbs = window.__fbAuthCbs || [];
          export const getAuth = () => ({ __stubAuth: true });
          export const onAuthStateChanged = (_auth, cb) => {
            window.__fbAuthCbs.push(cb);
            return () => {
              const idx = window.__fbAuthCbs.indexOf(cb);
              if (idx >= 0) window.__fbAuthCbs.splice(idx, 1);
            };
          };
          export const GoogleAuthProvider = class { setCustomParameters() {} };
          export const signInWithPopup = async () => {};
          export const signOut = async () => {};
        `,
      });
    });

    await page.addInitScript(() => {
      const state = { started: false, aborted: false, completed: false };
      (window as any).__logoutFetchState = state;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.includes('/api/auth/logout')) {
          state.started = true;
          const sig = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          if (sig) {
            if (sig.aborted) {
              state.aborted = true;
            } else {
              sig.addEventListener('abort', () => {
                state.aborted = true;
              }, { once: true });
            }
          }
          return origFetch(input, init).finally(() => {
            state.completed = true;
          });
        }
        return origFetch(input, init);
      };
    });

    const logoutGate: { release: (() => void) | null } = { release: null };
    await page.route('**/api/auth/logout', async (route) => {
      await new Promise<void>((resolve) => {
        logoutGate.release = resolve;
      });
      await route.continue().catch(() => {});
    });

    const bMediaRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes(`/sources/${sourceId}/media`)) {
        bMediaRequests.push(req.headers()['authorization'] ?? 'NO_AUTH');
      }
    });

    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.evaluate(async ({ projectId: pid, sourceId: sid }) => {
      const loadMod = (spec: string) => import(/* @vite-ignore */ spec);
      const ReactMod = await loadMod('/node_modules/.vite/deps/react.js');
      const ReactDOMClientMod = await loadMod('/node_modules/.vite/deps/react-dom_client.js');
      const authCtxMod = await loadMod('/src/auth/CloudAuthContext.tsx');
      const previewMod = await loadMod('/src/components/PdfAnchorPreview.tsx');

      const React = ReactMod.default ?? ReactMod;
      const rootEl = document.createElement('div');
      rootEl.id = 'hq19-relog-root';
      rootEl.style.cssText = 'position:relative;z-index:9999;background:#fff;padding:16px;';
      const appRoot = document.getElementById('root');
      if (appRoot) appRoot.style.display = 'none';
      document.body.appendChild(rootEl);

      function Probe() {
        (window as any).__relogAuth = authCtxMod.useCloudAuth();
        return null;
      }
      function Harness() {
        const ctx = authCtxMod.useCloudAuth();
        return React.createElement(
          'div',
          { 'data-testid': 'relog-harness', 'data-uid': ctx.user?.uid ?? '' },
          React.createElement(previewMod.PdfAnchorPreview, {
            projectId: pid, sourceId: sid, sliceId: 'relog-1',
            sourceTitle: 'RelogB.pdf', pageNo: 1, locator: 'Page 1 · RelogB', isEn: true,
          }),
        );
      }

      const root = (ReactDOMClientMod.default ?? ReactDOMClientMod).createRoot(rootEl);
      root.render(
        React.createElement(
          authCtxMod.CloudAuthProvider,
          null,
          React.createElement(Probe),
          React.createElement(authCtxMod.CloudAuthGate, null, React.createElement(Harness)),
        ),
      );
      (window as any).__relogPreviewMod = previewMod;
    }, { projectId, sourceId });

    await page.waitForFunction(() => Array.isArray((window as any).__fbAuthCbs) && (window as any).__fbAuthCbs.length >= 2, { timeout: 10_000 });
    await page.evaluate(() => {
      (window as any).__relogCb = (window as any).__fbAuthCbs[(window as any).__fbAuthCbs.length - 1];
    });

    // 1. User A logs in
    await page.evaluate(async () => {
      await (window as any).__relogCb({
        uid: 'uid-relog-A', email: 'ra2@example.com', displayName: 'Relog A', photoURL: null,
        getIdToken: async () => 'relog-token-A',
      });
    });
    await page.waitForSelector('[data-testid="relog-harness"][data-uid="uid-relog-A"]', { timeout: 10_000 });

    // 2. Call signOut() (delayed /api/auth/logout holds gate paused=true)
    await page.evaluate(() => {
      (window as any).__relogSignOutP = (window as any).__relogAuth.signOut();
    });
    await page.waitForFunction(() => (window as any).__logoutFetchState?.started === true, { timeout: 5_000 });
    expect(await page.evaluate(() => (window as any).__relogPreviewMod.isPdfPreviewAuthTransitioning())).toBe(true);

    // 3. Before logout finishes, dispatch valid User B login -> MUST abort old logout, release gate, and render B blue PDF!
    await page.evaluate(async () => {
      await (window as any).__relogCb({
        uid: 'uid-relog-B', email: 'rb2@example.com', displayName: 'Relog B', photoURL: null,
        getIdToken: async () => 'relog-token-B',
      });
    });
    await page.waitForSelector('[data-testid="relog-harness"][data-uid="uid-relog-B"]', { timeout: 10_000 });
    await page.waitForFunction(() => (window as any).__logoutFetchState?.aborted === true, { timeout: 5_000 });

    // 4. Release old logout route if still pending, await __relogSignOutP completion; gate MUST stay false and B's blue PDF MUST render!
    logoutGate.release?.();
    await page.evaluate(async () => {
      await (window as any).__relogSignOutP;
    });
    await page.waitForSelector('[data-testid="slice-pdf-preview-relog-1"] canvas:not(.hidden)', { timeout: 15_000 });
    const result = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="slice-pdf-preview-relog-1"] canvas') as HTMLCanvasElement;
      return {
        logoutFetchState: (window as any).__logoutFetchState,
        paused: (window as any).__relogPreviewMod.isPdfPreviewAuthTransitioning(),
        uid: (window as any).__relogAuth?.user?.uid ?? null,
        rgba: Array.from(c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data),
      };
    });
    expect(result.logoutFetchState.started).toBe(true);
    expect(result.logoutFetchState.aborted).toBe(true);
    expect(result.paused).toBe(false);
    expect(result.uid).toBe('uid-relog-B');
    expect(result.rgba[0]! < 60 && result.rgba[1]! > 50 && result.rgba[1]! < 130 && result.rgba[2]! > 180 && result.rgba[3] === 255).toBe(true);
    expect(bMediaRequests.some((a) => a === 'Bearer relog-token-B')).toBe(true);
  } finally {
    await browser?.close().catch(() => {});
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
        httpServer!.closeAllConnections?.();
      });
    }
    await appInstance?.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
