import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { createApp } from '../../../server/app';
import * as schema from '../../../server/db/schema';

const FAKE_FIREBASE_WEB_CONFIG = JSON.stringify({
  apiKey: 'fake-e2e-api-key',
  authDomain: 'fieldnotes-e2e.firebaseapp.com',
  projectId: 'fieldnotes-e2e',
  appId: '1:000000000000:web:e2e000000000',
});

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

function buildTestPdf(): Buffer {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const stream = 'BT /F1 18 Tf 72 720 Td (FieldNotes Guest Verification PDF) Tj ET';
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const contentId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  const pagesId = addObj('PAGES');
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdf(objects, catalogId);
}

function resolveChromeExecutable(): string | undefined {
  const envBin = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(macChrome)) return macChrome;
  return undefined;
}

function listAllFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

async function auditDomVisualInvariants(page: Page): Promise<{
  backdropFilterCount: number;
  purpleCount: number;
  horizontalOverflowPx: number;
}> {
  return page.evaluate(() => {
    function srgbToLinear(c: number): number {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }
    function isPurpleRgb(r: number, g: number, b: number): boolean {
      const rl = srgbToLinear(r);
      const gl = srgbToLinear(g);
      const bl = srgbToLinear(b);
      const l = Math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl);
      const m = Math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl);
      const s = Math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl);
      const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
      const bk = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
      const C = Math.hypot(a, bk);
      if (C < 0.015) return false;
      let H = (Math.atan2(bk, a) * 180) / Math.PI;
      if (H < 0) H += 360;
      return H >= 270 && H <= 330;
    }
    function parseRgb(val: string): [number, number, number, number] | null {
      const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(val);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    }

    let backdropFilterCount = 0;
    let purpleCount = 0;
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const bf = style.backdropFilter || (style as unknown as { webkitBackdropFilter?: string }).webkitBackdropFilter;
      if (bf && bf !== 'none') backdropFilterCount += 1;
      for (const prop of [style.color, style.backgroundColor, style.borderTopColor, style.borderBottomColor]) {
        const parsed = parseRgb(prop);
        if (parsed && parsed[3] > 0.05 && isPurpleRgb(parsed[0], parsed[1], parsed[2])) {
          purpleCount += 1;
        }
      }
    }
    const horizontalOverflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    return { backdropFilterCount, purpleCount, horizontalOverflowPx };
  });
}

test('cloud guest entry: welcome gate, PDF upload, reload retention, exit-and-clear, zero residue, and visual invariants', async () => {
  test.setTimeout(60_000);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-guest-e2e-'));
  const evidenceDir = process.env.FN_GUEST_EVIDENCE_DIR?.trim() || '';
  if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });

  let appInstance: Awaited<ReturnType<typeof createApp>> | null = null;
  let httpServer: http.Server | null = null;
  let browser: Browser | null = null;

  try {
    const googleUser = {
      uid: 'uid-google-baseline',
      email: 'researcher@example.com',
      displayName: 'Baseline Researcher',
      photoURL: null,
      emailVerified: true,
    };

    appInstance = await createApp({
      inMemory: true,
      dataDir,
      mode: 'production',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        FIELDNOTES_AUTH_MODE: 'firebase',
        FIELDNOTES_FIREBASE_WEB_CONFIG: FAKE_FIREBASE_WEB_CONFIG,
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
      cloudAuthVerifyTokenOverride: async (token) => (token === 'google-baseline-token' ? googleUser : null),
    });

    httpServer = http.createServer(appInstance.app);
    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = httpServer.address() as { port: number };
    const origin = `http://127.0.0.1:${port}`;

    // Create a baseline Google user project to verify guest purge never touches Google data
    const googleProjRes = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer google-baseline-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Google Baseline Study' }),
    });
    expect(googleProjRes.status).toBe(201);
    const googleProjectId = ((await googleProjRes.json()) as { project: { id: string } }).project.id;

    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-gpu', '--no-sandbox'],
      ...(executablePath ? { executablePath } : {}),
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const externalFontRequests: string[] = [];
    const guestApiCacheHeaders: Array<{ url: string; cacheControl: string | undefined }> = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      consoleErrors.push(err.message);
    });
    page.on('request', (req) => {
      const url = req.url();
      if (
        (req.resourceType() === 'font' || /fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(url)) &&
        !url.startsWith(origin)
      ) {
        externalFontRequests.push(url);
      }
    });
    page.on('response', (res) => {
      const url = res.url();
      if (res.status() >= 400) {
        consoleErrors.push(`HTTP ${res.status()} ${res.request().method()} ${url.slice(origin.length)}`);
      }
      if (url.startsWith(`${origin}/api/`)) {
        const reqHdrs = res.request().headers();
        const isGuestReq =
          (reqHdrs['authorization'] ?? '').startsWith('Bearer fng_') ||
          (reqHdrs['cookie'] ?? '').includes('fn_session=fng_') ||
          url.includes('/api/auth/guest');
        if (isGuestReq) {
          guestApiCacheHeaders.push({
            url: url.slice(origin.length),
            cacheControl: res.headers()['cache-control'],
          });
        }
      }
    });

    // 1. Welcome Gate — ZH Light
    await page.addInitScript(() => {
      try {
        if (!localStorage.getItem('fieldnotes.themeMode')) {
          localStorage.setItem('fieldnotes.themeMode', 'light');
        }
        if (!localStorage.getItem('fieldnotes-locale')) {
          localStorage.setItem('fieldnotes-locale', 'zh');
        }
      } catch { /* ignore */ }
    });

    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('welcome-gate')).toBeVisible();
    await expect(page.getByTestId('welcome-google-signin-btn')).toContainText('使用 Google 账号登录');
    await expect(page.getByTestId('welcome-guest-signin-btn')).toContainText('以游客身份体验');
    await expect(page.getByTestId('welcome-guest-caption')).toContainText('永久删除，无法恢复');
    const welcomeText = await page.getByTestId('welcome-gate').innerText();
    expect(welcomeText).not.toMatch(/MCP Key|PGlite|JSON/i);

    const zhAudit = await auditDomVisualInvariants(page);
    expect(zhAudit.backdropFilterCount).toBe(0);
    expect(zhAudit.purpleCount).toBe(0);
    expect(zhAudit.horizontalOverflowPx).toBe(0);

    if (evidenceDir) {
      await page.screenshot({ path: path.join(evidenceDir, '01-welcome-zh-light.png'), fullPage: true });
    }

    // 2. Welcome Gate — EN Dark
    await page.getByTestId('welcome-language-toggle-btn').click();
    await expect(page.getByTestId('welcome-google-signin-btn')).toContainText('Sign in with Google');
    await expect(page.getByTestId('welcome-guest-signin-btn')).toContainText('Try as a guest');
    await expect(page.getByTestId('welcome-guest-caption')).toContainText('permanently deleted and cannot be recovered');

    await page.evaluate(() => {
      localStorage.setItem('fieldnotes.themeMode', 'dark');
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.style.colorScheme = 'dark';
    });
    await page.waitForTimeout(200);
    const enDarkAudit = await auditDomVisualInvariants(page);
    expect(enDarkAudit.backdropFilterCount).toBe(0);
    expect(enDarkAudit.purpleCount).toBe(0);
    expect(enDarkAudit.horizontalOverflowPx).toBe(0);

    if (evidenceDir) {
      await page.screenshot({ path: path.join(evidenceDir, '02-welcome-en-dark.png'), fullPage: true });
    }

    // Switch back to ZH Light for workspace walkthrough
    await page.getByTestId('welcome-language-toggle-btn').click();
    await page.evaluate(() => {
      localStorage.setItem('fieldnotes.themeMode', 'light');
      document.documentElement.setAttribute('data-theme', 'light');
      document.documentElement.style.colorScheme = 'light';
    });

    // 3. Enter as Guest
    await page.getByTestId('welcome-guest-signin-btn').click();
    await expect(page.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('html')).toHaveAttribute('data-fn-guest', 'true');
    // Hidden controls in guest mode
    await expect(page.getByTestId('hub-settings-btn')).toBeHidden();

    // Verify guest cannot see Google baseline project
    const bodyTextInHub = await page.locator('body').innerText();
    expect(bodyTextInHub).not.toContain('Google Baseline Study');

    // Create a project and upload a real PDF using the guest's active session token
    const guestToken = await page.evaluate(() => sessionStorage.getItem('fieldnotes.guest.token.v1'));
    expect(guestToken).toBeTruthy();
    expect(guestToken!.startsWith('fng_')).toBe(true);

    const createProjRes = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${guestToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: '游客实地访谈档案' }),
    });
    expect(createProjRes.status).toBe(201);
    expect(createProjRes.headers.get('cache-control')).toContain('no-store');
    const guestProjectId = ((await createProjRes.json()) as { project: { id: string } }).project.id;

    const pdfBytes = buildTestPdf();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'field-memo.pdf');
    const uploadRes = await fetch(`${origin}/api/projects/${encodeURIComponent(guestProjectId)}/sources/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${guestToken}` },
      body: form,
    });
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.headers.get('cache-control')).toContain('no-store');

    // Seed unsent draft keys (Item 21 #2) and verify reload retains guest project without beforeunload dialog
    await page.evaluate(() => {
      localStorage.setItem('fieldnotes.work.unsentNote', 'sensitive draft local');
      sessionStorage.setItem('fieldnotes.work.composer', 'sensitive draft session');
    });

    await page.goto(`${origin}/?project=${encodeURIComponent(guestProjectId)}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('topnav-settings-btn')).toBeHidden();
    await expect(page.locator('body')).toContainText('游客实地访谈档案', { timeout: 15_000 });
    await expect(page.locator('body')).toContainText('field-memo', { timeout: 15_000 });

    // Verify strictly 1 <header> in DOM and exact 52px top bar height
    expect(await page.locator('header').count()).toBe(1);
    const topBarHeight = await page.evaluate(() => {
      const header = document.querySelector('header');
      return header ? Math.round(header.getBoundingClientRect().height) : 0;
    });
    expect(topBarHeight).toBe(52);

    // Capture crisp 1440x900 viewport screenshot BEFORE responsive resizing (prevents compositor ghosting)
    await page.evaluate(
      () => new Promise<void>((resolve) => {
        window.scrollTo(0, 0);
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
    );
    if (evidenceDir) {
      await page.screenshot({ path: path.join(evidenceDir, '03-workspace-guest-topbar.png'), fullPage: false });
    }

    // Verify zero horizontal overflow across 390 / 768 / 1024 / 1440 widths
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const audit = await auditDomVisualInvariants(page);
      expect(audit.horizontalOverflowPx, `overflow at width=${width}`).toBe(0);
      expect(audit.backdropFilterCount, `backdrop-filter at width=${width}`).toBe(0);
      expect(audit.purpleCount, `purple pixels at width=${width}`).toBe(0);
    }
    await page.evaluate(
      () => new Promise<void>((resolve) => {
        window.scrollTo(0, 0);
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
    );

    // Confirm guest blob exists on disk before exit
    const blobsRoot = path.join(dataDir, 'blobs');
    const blobsBeforeExit = listAllFilesRecursive(blobsRoot);
    expect(blobsBeforeExit.some((p) => p.includes(guestProjectId))).toBe(true);

    // 4. Click "退出并清空" -> Confirm modal opens with default focus on "继续使用"
    await page.getByTestId('guest-session-control-btn').click();
    await expect(page.getByTestId('guest-exit-confirm-modal')).toBeVisible();
    await expect(page.getByTestId('guest-exit-keep-btn')).toBeFocused();

    if (evidenceDir) {
      await page.screenshot({ path: path.join(evidenceDir, '04-exit-confirm-dialog.png'), fullPage: false });
    }

    // 5. Confirm exit -> clears and lands on WelcomeGate with cleared notice
    await page.getByTestId('guest-exit-confirm-btn').click();
    await expect(page.getByTestId('welcome-gate')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('welcome-notice')).toContainText('本次游客成果已清空。');

    if (evidenceDir) {
      await page.screenshot({ path: path.join(evidenceDir, '05-post-exit-cleared.png'), fullPage: true });
    }

    // 6. Verify browser storage clean: no guest token, no fieldnotes.work.* keys, preferences preserved
    const storageCheck = await page.evaluate(() => {
      const localKeys = Object.keys(localStorage);
      const sessionKeys = Object.keys(sessionStorage);
      return {
        guestToken: sessionStorage.getItem('fieldnotes.guest.token.v1'),
        localWorkKeys: localKeys.filter((k) => k.startsWith('fieldnotes.work.')),
        sessionWorkKeys: sessionKeys.filter((k) => k.startsWith('fieldnotes.work.')),
        locale: localStorage.getItem('fieldnotes-locale'),
        themeMode: localStorage.getItem('fieldnotes.themeMode'),
        guestAttr: document.documentElement.getAttribute('data-fn-guest'),
      };
    });
    expect(storageCheck.guestToken).toBeNull();
    expect(storageCheck.localWorkKeys).toEqual([]);
    expect(storageCheck.sessionWorkKeys).toEqual([]);
    expect(storageCheck.locale).toBe('zh');
    expect(storageCheck.themeMode).toBe('light');
    expect(storageCheck.guestAttr).toBeNull();

    // 7. Verify DB zero guest residue & Google baseline untouched
    const remainingProjects = await appInstance.dbCtx.db.select().from(schema.projects);
    expect(remainingProjects.map((p) => p.id)).toEqual([googleProjectId]);
    const remainingGuestSessions = await appInstance.dbCtx.db.select().from(schema.guestSessions);
    expect(remainingGuestSessions.length).toBe(0);
    const remainingSources = await appInstance.dbCtx.db.select().from(schema.sources);
    expect(remainingSources.length).toBe(0);

    // 8. Verify blob storage zero guest files
    const blobsAfterExit = listAllFilesRecursive(blobsRoot);
    expect(blobsAfterExit.some((p) => p.includes(guestProjectId))).toBe(false);

    // 9. Verify all guest /api responses included Cache-Control: no-store
    expect(guestApiCacheHeaders.length).toBeGreaterThan(0);
    for (const entry of guestApiCacheHeaders) {
      expect(entry.cacheControl ?? '', `missing no-store on ${entry.url}`).toContain('no-store');
    }

    // 10. Re-enter as guest -> project list is empty
    await page.getByTestId('welcome-guest-signin-btn').click();
    await expect(page.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });
    const reenteredText = await page.locator('body').innerText();
    expect(reenteredText).not.toContain('游客实地访谈档案');
    expect(reenteredText).not.toContain('Google Baseline Study');

    // Clean up second guest session too
    await page.getByTestId('guest-session-control-btn').click();
    await page.getByTestId('guest-exit-confirm-btn').click();
    await expect(page.getByTestId('welcome-gate')).toBeVisible({ timeout: 15_000 });

    // 11. Zero console errors & zero external font requests throughout entire flow
    expect(externalFontRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
        httpServer!.closeAllConnections?.();
      });
    }
    if (appInstance) await appInstance.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cloud guest resilience: P1-1 fail-closed config, P1-2 restore draft retention, P1-3 cross-tab expiry sync, P2-2 unmount before exit, P2-3 dropped exit response', async () => {
  test.setTimeout(90_000);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-guest-resilience-'));
  let appInstance: Awaited<ReturnType<typeof createApp>> | null = null;
  let httpServer: http.Server | null = null;
  let browser: Browser | null = null;

  try {
    appInstance = await createApp({
      inMemory: true,
      dataDir,
      mode: 'production',
      enableFrontend: true,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        FIELDNOTES_AUTH_MODE: 'firebase',
        FIELDNOTES_FIREBASE_WEB_CONFIG: FAKE_FIREBASE_WEB_CONFIG,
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
    const { port } = httpServer.address() as { port: number };
    const origin = `http://127.0.0.1:${port}`;

    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-gpu', '--no-sandbox'],
      ...(executablePath ? { executablePath } : {}),
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageA = await context.newPage();

    // --- P1-1: Initial /api/auth/config 503 stays fail-closed (no bootstrap/Drive/offline UI) ---
    let failInitialConfig = true;
    let unexpectedLocalCalls = 0;
    pageA.on('request', (req) => {
      if (failInitialConfig && (req.url().includes('/api/bootstrap') || req.url().includes('/api/google-drive/auth/status'))) {
        unexpectedLocalCalls += 1;
      }
    });
    await pageA.route('**/api/auth/config', async (route) => {
      if (failInitialConfig) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
        return;
      }
      await route.continue();
    });

    await pageA.addInitScript(() => {
      try {
        localStorage.setItem('fieldnotes-locale', 'zh');
        localStorage.setItem('fieldnotes.themeMode', 'light');
      } catch { /* ignore */ }
    });
    await pageA.goto(origin, { waitUntil: 'domcontentloaded' });
    await expect(pageA.getByTestId('auth-config-retry-gate')).toBeVisible({ timeout: 15_000 });
    expect(unexpectedLocalCalls).toBe(0);
    expect(await pageA.locator('body').innerText()).not.toContain('继续离线使用');

    // Recover config and click Retry -> WelcomeGate appears
    failInitialConfig = false;
    await pageA.unroute('**/api/auth/config');
    await pageA.getByTestId('auth-config-retry-btn').click();
    await expect(pageA.getByTestId('welcome-gate')).toBeVisible({ timeout: 15_000 });

    // --- P1-2: Guest restoration 503 preserves token + all fieldnotes.work.* drafts and offers retry ---
    await pageA.getByTestId('welcome-guest-signin-btn').click();
    await expect(pageA.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });

    await pageA.evaluate(() => {
      localStorage.setItem('fieldnotes.work.draftLocal1', 'keep-local-1');
      localStorage.setItem('fieldnotes.work.draftLocal2', 'keep-local-2');
      sessionStorage.setItem('fieldnotes.work.draftSess1', 'keep-sess-1');
      sessionStorage.setItem('fieldnotes.work.draftSess2', 'keep-sess-2');
    });

    let failGuestRestore = true;
    await pageA.route('**/api/auth/config', async (route) => {
      const authHdr = route.request().headers()['authorization'] ?? '';
      if (failGuestRestore && authHdr.startsWith('Bearer fng_')) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temp down' }) });
        return;
      }
      await route.continue();
    });

    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await expect(pageA.getByTestId('guest-restore-retry-gate')).toBeVisible({ timeout: 15_000 });
    const restoreBody = await pageA.locator('body').innerText();
    expect(restoreBody).not.toContain('内容已清除');
    expect(restoreBody).not.toContain('content was cleared');

    const preservedState = await pageA.evaluate(() => ({
      token: sessionStorage.getItem('fieldnotes.guest.token.v1'),
      l1: localStorage.getItem('fieldnotes.work.draftLocal1'),
      l2: localStorage.getItem('fieldnotes.work.draftLocal2'),
      s1: sessionStorage.getItem('fieldnotes.work.draftSess1'),
      s2: sessionStorage.getItem('fieldnotes.work.draftSess2'),
    }));
    expect(preservedState.token?.startsWith('fng_')).toBe(true);
    expect(preservedState.l1).toBe('keep-local-1');
    expect(preservedState.l2).toBe('keep-local-2');
    expect(preservedState.s1).toBe('keep-sess-1');
    expect(preservedState.s2).toBe('keep-sess-2');

    // Recover and click Retry -> workspace restores cleanly
    failGuestRestore = false;
    await pageA.unroute('**/api/auth/config');
    await pageA.getByTestId('guest-restore-retry-btn').click();
    await expect(pageA.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });

    // --- P1-2 (extended): incomplete 200 `{ mode: 'firebase' }` (missing `user`) AND generic 401 `AUTH_REQUIRED`
    // MUST preserve drafts + token AND MUST NOT broadcast session_ended to sibling Tab B ---
    const pageB = await context.newPage();
    await pageB.goto(origin, { waitUntil: 'domcontentloaded' });
    await expect(pageB.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });
    await pageB.evaluate(() => {
      sessionStorage.setItem('fieldnotes.work.tabBDraft1', 'tab-b-secret-1');
      sessionStorage.setItem('fieldnotes.work.tabBDraft2', 'tab-b-secret-2');
    });

    // (a) Incomplete 200 `{ mode: 'firebase' }` (no `user` key) on Tab A guest restoration
    let restoreFaultMode: 'incomplete_200' | 'generic_401' | 'none' = 'incomplete_200';
    await pageA.route('**/api/auth/config', async (route) => {
      const authHdr = route.request().headers()['authorization'] ?? '';
      if (authHdr.startsWith('Bearer fng_')) {
        if (restoreFaultMode === 'incomplete_200') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ mode: 'firebase' }),
          });
          return;
        }
        if (restoreFaultMode === 'generic_401') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ errorCode: 'AUTH_REQUIRED', message: 'Auth required' }),
          });
          return;
        }
      }
      await route.continue();
    });

    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await expect(pageA.getByTestId('guest-restore-retry-gate')).toBeVisible({ timeout: 15_000 });
    expect(await pageA.locator('body').innerText()).not.toContain('内容已清除');
    const afterIncomplete200 = await pageA.evaluate(() => ({
      token: sessionStorage.getItem('fieldnotes.guest.token.v1'),
      l1: localStorage.getItem('fieldnotes.work.draftLocal1'),
      l2: localStorage.getItem('fieldnotes.work.draftLocal2'),
      s1: sessionStorage.getItem('fieldnotes.work.draftSess1'),
      s2: sessionStorage.getItem('fieldnotes.work.draftSess2'),
    }));
    expect(afterIncomplete200.token?.startsWith('fng_')).toBe(true);
    expect(afterIncomplete200.l1).toBe('keep-local-1');
    expect(afterIncomplete200.l2).toBe('keep-local-2');
    expect(afterIncomplete200.s1).toBe('keep-sess-1');
    expect(afterIncomplete200.s2).toBe('keep-sess-2');
    // Sibling Tab B must NOT have received any end broadcast
    await expect(pageB.getByTestId('guest-session-control-btn')).toBeVisible();
    const tabBAfterIncomplete = await pageB.evaluate(() => ({
      token: sessionStorage.getItem('fieldnotes.guest.token.v1'),
      guestAttr: document.documentElement.getAttribute('data-fn-guest'),
      d1: sessionStorage.getItem('fieldnotes.work.tabBDraft1'),
      d2: sessionStorage.getItem('fieldnotes.work.tabBDraft2'),
    }));
    expect(tabBAfterIncomplete.token?.startsWith('fng_')).toBe(true);
    expect(tabBAfterIncomplete.guestAttr).toBe('true');
    expect(tabBAfterIncomplete.d1).toBe('tab-b-secret-1');
    expect(tabBAfterIncomplete.d2).toBe('tab-b-secret-2');

    // (b) Generic 401 `AUTH_REQUIRED` on Tab A Retry -> still preserves all drafts & no broadcast to Tab B
    restoreFaultMode = 'generic_401';
    await pageA.getByTestId('guest-restore-retry-btn').click();
    await expect(pageA.getByTestId('guest-restore-retry-gate')).toBeVisible({ timeout: 15_000 });
    expect(await pageA.locator('body').innerText()).not.toContain('内容已清除');
    const afterGeneric401 = await pageA.evaluate(() => ({
      token: sessionStorage.getItem('fieldnotes.guest.token.v1'),
      l1: localStorage.getItem('fieldnotes.work.draftLocal1'),
      l2: localStorage.getItem('fieldnotes.work.draftLocal2'),
      s1: sessionStorage.getItem('fieldnotes.work.draftSess1'),
      s2: sessionStorage.getItem('fieldnotes.work.draftSess2'),
    }));
    expect(afterGeneric401.token?.startsWith('fng_')).toBe(true);
    expect(afterGeneric401.l1).toBe('keep-local-1');
    expect(afterGeneric401.l2).toBe('keep-local-2');
    expect(afterGeneric401.s1).toBe('keep-sess-1');
    expect(afterGeneric401.s2).toBe('keep-sess-2');
    await expect(pageB.getByTestId('guest-session-control-btn')).toBeVisible();
    const tabBAfterGeneric401 = await pageB.evaluate(() => ({
      token: sessionStorage.getItem('fieldnotes.guest.token.v1'),
      d1: sessionStorage.getItem('fieldnotes.work.tabBDraft1'),
      d2: sessionStorage.getItem('fieldnotes.work.tabBDraft2'),
    }));
    expect(tabBAfterGeneric401.token?.startsWith('fng_')).toBe(true);
    expect(tabBAfterGeneric401.d1).toBe('tab-b-secret-1');
    expect(tabBAfterGeneric401.d2).toBe('tab-b-secret-2');

    // Clear route fault and click Retry -> Tab A recovers back into workspace
    restoreFaultMode = 'none';
    await pageA.unroute('**/api/auth/config');
    await pageA.getByTestId('guest-restore-retry-btn').click();
    await expect(pageA.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });

    // --- P1-3: Expiry detected on Tab A reload broadcasts to Tab B with ZERO extra API calls on Tab B ---

    // Expire the guest session in DB
    await appInstance.dbCtx.db.execute(sql`UPDATE guest_sessions SET expires_at = NOW() - interval '5 minutes'`);

    let tabBApiCallsAfterExpiry = 0;
    pageB.on('request', (req) => {
      if (req.url().startsWith(`${origin}/api/`)) tabBApiCallsAfterExpiry += 1;
    });

    // Reload ONLY Tab A -> both Tab A AND Tab B must clear token, flag, and drafts
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await expect(pageA.getByTestId('welcome-gate')).toBeVisible({ timeout: 15_000 });
    await expect(pageA.getByTestId('welcome-notice')).toContainText('这次游客体验已结束，内容已清除。');

    await expect(pageB.getByTestId('welcome-gate')).toBeVisible({ timeout: 10_000 });
    await expect(pageB.getByTestId('welcome-notice')).toContainText('这次游客体验已结束，内容已清除。');
    expect(tabBApiCallsAfterExpiry).toBe(0);

    const tabBState = await pageB.evaluate(() => ({
      token: sessionStorage.getItem('fieldnotes.guest.token.v1'),
      guestAttr: document.documentElement.getAttribute('data-fn-guest'),
      sessionWorkKeys: Object.keys(sessionStorage).filter((k) => k.startsWith('fieldnotes.work.')),
      localWorkKeys: Object.keys(localStorage).filter((k) => k.startsWith('fieldnotes.work.')),
    }));
    expect(tabBState.token).toBeNull();
    expect(tabBState.guestAttr).toBeNull();
    expect(tabBState.sessionWorkKeys).toEqual([]);
    expect(tabBState.localWorkKeys).toEqual([]);
    await pageB.close();

    // --- P2-2 & P2-3: Workspace unmounts BEFORE POST /api/auth/guest/end fires, AND dropped response shows honest unknown-status UI ---
    await pageA.getByTestId('welcome-guest-signin-btn').click();
    await expect(pageA.getByTestId('guest-session-control-btn')).toBeVisible({ timeout: 15_000 });

    // Hook window.fetch in-page to record DOM state at the EXACT moment /api/auth/guest/end is dispatched
    // AND drop the first response after the server completes 200.
    await pageA.evaluate(() => {
      const origFetch = window.fetch.bind(window);
      let dropOnce = true;
      (window as unknown as Record<string, unknown>).__exitAudit = {
        dispatches: [] as Array<{ hasGuestControl: boolean; hasHeader: boolean; hasClearingScreen: boolean }>,
      };
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/auth/guest/end')) {
          const audit = (window as unknown as { __exitAudit: { dispatches: Array<{ hasGuestControl: boolean; hasHeader: boolean; hasClearingScreen: boolean }> } }).__exitAudit;
          audit.dispatches.push({
            hasGuestControl: Boolean(document.querySelector('[data-testid="guest-session-control-btn"]')),
            hasHeader: Boolean(document.querySelector('header')),
            hasClearingScreen: Boolean(document.querySelector('[data-testid="guest-clearing-screen"]')),
          });
          const res = await origFetch(input, init);
          if (dropOnce) {
            dropOnce = false;
            throw new TypeError('Simulated dropped response after server 200');
          }
          return res;
        }
        return origFetch(input, init);
      };
    });

    await pageA.getByTestId('guest-session-control-btn').click();
    await expect(pageA.getByTestId('guest-exit-confirm-modal')).toBeVisible();
    await pageA.getByTestId('guest-exit-confirm-btn').click();

    // P2-3: Unknown status message (does NOT claim content is still retained), NO return button, token preserved
    await expect(pageA.getByTestId('guest-clear-error-message')).toBeVisible({ timeout: 15_000 });
    await expect(pageA.getByTestId('guest-clear-error-message')).toContainText('暂时无法确认是否已清空，请重试。');
    expect(await pageA.getByTestId('guest-clear-return-btn').count()).toBe(0);
    const tokenKeptForRetry = await pageA.evaluate(() => sessionStorage.getItem('fieldnotes.guest.token.v1'));
    expect(tokenKeptForRetry?.startsWith('fng_')).toBe(true);

    // P2-2: Verify workspace was ALREADY unmounted and clearing screen mounted when /api/auth/guest/end dispatched
    const exitAudit = await pageA.evaluate(
      () => (window as unknown as { __exitAudit: { dispatches: Array<{ hasGuestControl: boolean; hasHeader: boolean; hasClearingScreen: boolean }> } }).__exitAudit,
    );
    expect(exitAudit.dispatches.length).toBe(1);
    expect(exitAudit.dispatches[0]).toEqual({
      hasGuestControl: false,
      hasHeader: false,
      hasClearingScreen: true,
    });

    // Clicking Retry re-sends idempotent /api/auth/guest/end and lands cleanly on WelcomeGate
    await pageA.getByTestId('guest-clear-retry-btn').click();
    await expect(pageA.getByTestId('welcome-gate')).toBeVisible({ timeout: 15_000 });
    await expect(pageA.getByTestId('welcome-notice')).toContainText('本次游客成果已清空。');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
        httpServer!.closeAllConnections?.();
      });
    }
    if (appInstance) await appInstance.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
