import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createApiClient,
  fetchWithApiAuth,
  resolveApiUrl,
  setApiAuthTokenProvider,
  setApiBaseUrl,
} from '../../api/client';
import {
  CASE_04_PROJECT_ID,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  type DataSlice,
  type ProjectSource,
} from '../../domain/data';
import { LocaleProvider } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import {
  acquirePdfDocument,
  clearPdfPreviewCaches,
  getPdfPreviewCacheEpoch,
  loadServerRenderedPagePng,
  openAuthenticatedPdf,
  PdfAnchorPreview,
  setPdfPreviewAuthTransitioning,
  subscribePdfPreviewCacheInvalidation,
} from '../PdfAnchorPreview';
import { SourcesStage } from '../SourcesStage';

const noop = () => {};

function renderWithProviders(
  el: React.ReactElement,
  locale: 'zh' | 'en' = 'zh',
): string {
  return renderToStaticMarkup(
    React.createElement(ThemeProvider, {
      initialMode: 'light',
      initialSystemDark: false,
      children: React.createElement(LocaleProvider, {
        locale,
        setLocale: noop,
        children: el,
      }),
    }),
  );
}

describe('hq#19 offline PDF auth fallback, worker lifecycle & ultra-narrow marquee', () => {
  const originalFetch = globalThis.fetch;
  const originalImage = globalThis.Image;
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    clearPdfPreviewCaches();
    setApiBaseUrl('');
    setApiAuthTokenProvider(null);
    globalThis.fetch = originalFetch;
    globalThis.Image = originalImage;
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('1. URL-normalized trusted origin scoping works for both /edge global base and createApiClient({ baseUrl })', async () => {
    setApiBaseUrl('/edge');
    setApiAuthTokenProvider(async () => 'scoped-bearer-token');

    assert.equal(resolveApiUrl('/api/projects/p1/sources/s1/media'), '/edge/api/projects/p1/sources/s1/media');
    assert.equal(resolveApiUrl('/edge/api/projects/p1/sources/s1/media'), '/edge/api/projects/p1/sources/s1/media');

    const captured: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, init });
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    await fetchWithApiAuth('/edge/api/projects/p1/sources/s1/media');
    assert.equal(captured[0]!.url, '/edge/api/projects/p1/sources/s1/media');
    assert.equal(new Headers(captured[0]!.init?.headers).get('Authorization'), 'Bearer scoped-bearer-token');

    // External & protocol-relative & non-http URLs MUST NEVER receive Bearer
    await fetchWithApiAuth('https://evil.example/track.png');
    assert.equal(new Headers(captured[1]!.init?.headers).get('Authorization'), null);
    await fetchWithApiAuth('//evil.example/track.png');
    assert.equal(new Headers(captured[2]!.init?.headers).get('Authorization'), null);
    await fetchWithApiAuth('ftp://example.com/file.pdf');
    assert.equal(new Headers(captured[3]!.init?.headers).get('Authorization'), null);

    // Request object headers merged cleanly
    const reqObj = new Request('http://localhost/edge/api/projects/p1/sources/s1/pdf-page/1', {
      headers: { 'X-Custom': 'yes', Authorization: 'Bearer req-token' },
    });
    await fetchWithApiAuth(reqObj);
    const merged = new Headers(captured[4]!.init?.headers);
    assert.equal(merged.get('X-Custom'), 'yes');
    assert.equal(merged.get('Authorization'), 'Bearer req-token');

    // Instance-level createApiClient({ baseUrl }) trusts ONLY its own normalized origin
    setApiBaseUrl('');
    const instClient = createApiClient({ baseUrl: 'https://trusted-api.example' });
    await instClient.listProjects();
    assert.equal(captured[5]!.url, 'https://trusted-api.example/api/projects');
    assert.equal(new Headers(captured[5]!.init?.headers).get('Authorization'), 'Bearer scoped-bearer-token');

    // Explicit trustedBaseUrl never leaks token to an unrelated third-party URL
    await fetchWithApiAuth('https://untrusted.example/leak', undefined, undefined, 'https://trusted-api.example');
    assert.equal(new Headers(captured[6]!.init?.headers).get('Authorization'), null);

    // Fail-closed cloud auth: when tokenProvider throws or returns null, MUST reject and NEVER send cookie-only request!
    const callsBeforeFail = captured.length;
    setApiAuthTokenProvider(async () => {
      throw new Error('token refresh failed');
    });
    await assert.rejects(
      () => fetchWithApiAuth('/api/projects/p1/sources/s1/media'),
      (err: unknown) => err instanceof Error && err.name === 'AuthTokenUnavailableError',
    );
    setApiAuthTokenProvider(async () => null);
    await assert.rejects(
      () => fetchWithApiAuth('/api/projects/p1/sources/s1/media'),
      (err: unknown) => err instanceof Error && err.name === 'AuthTokenUnavailableError',
    );
    assert.equal(captured.length, callsBeforeFail, 'fail-closed must NOT emit any cookie-only fetch');
  });

  it('2. openAuthenticatedPdf calls window.open BEFORE fetch starts, nulls opener, sends Authorization, and closes on failure', async () => {
    setApiBaseUrl('/edge');
    setApiAuthTokenProvider(async () => 'open-token');

    const eventOrder: string[] = [];
    let replacedUrl: string | null = null;
    let closedCount = 0;
    const mockWin = {
      opener: { sentinel: true } as unknown,
      closed: false,
      location: {
        replace(url: string) {
          replacedUrl = url;
        },
        href: '',
      },
      close() {
        this.closed = true;
        closedCount += 1;
      },
    };
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:3000' },
      open: (url: string, target: string, features?: string) => {
        eventOrder.push('window.open');
        assert.equal(url, '');
        assert.equal(target, '_blank');
        assert.equal(features, undefined);
        return mockWin;
      },
    };

    const revoked: string[] = [];
    let counter = 0;
    URL.createObjectURL = () => `blob:single-${++counter}`;
    URL.revokeObjectURL = (u: string) => revoked.push(u);

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      eventOrder.push(`fetch:${new Headers(init?.headers).get('Authorization')}`);
      return new Response('%PDF-1.4\n', { status: 200, headers: { 'content-type': 'application/pdf' } });
    }) as typeof fetch;

    const target = await openAuthenticatedPdf('/api/projects/p1/sources/s1/media', 2, { revokeDelayMs: 10 });
    assert.deepEqual(eventOrder, ['window.open', 'fetch:Bearer open-token']);
    assert.equal(mockWin.opener, null);
    assert.equal(replacedUrl, 'blob:single-1#page=2');
    assert.equal(target, 'blob:single-1#page=2');
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(revoked, ['blob:single-1']);

    mockWin.closed = false;
    globalThis.fetch = (async () => new Response('denied', { status: 403 })) as typeof fetch;
    await assert.rejects(() => openAuthenticatedPdf('/api/projects/p1/sources/s1/media', 1), /HTTP 403/);
    assert.equal(closedCount, 1);

    // Cross-identity late response guard: auth switch while fetch is delayed MUST close popup
    // and NEVER navigate the reserved tab to the previous user's blob PDF!
    mockWin.closed = false;
    replacedUrl = null;
    closedCount = 0;
    let resolveDelayedFetch: ((r: Response) => void) | null = null;
    let abortedSignal = false;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        abortedSignal = true;
      });
      return await new Promise<Response>((resolve) => {
        resolveDelayedFetch = resolve;
      });
    }) as typeof fetch;
    const delayedOpenPromise = openAuthenticatedPdf('/api/projects/p1/sources/s1/media', 1);
    await new Promise((r) => setTimeout(r, 15));
    // Simulate logout / A->B switch before delayed fetch completes
    clearPdfPreviewCaches();
    resolveDelayedFetch!(new Response('%PDF-1.4\n', { status: 200, headers: { 'content-type': 'application/pdf' } }));
    await assert.rejects(() => delayedOpenPromise, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(abortedSignal, true, 'in-flight openAuthenticatedPdf fetch must abort on identity switch');
    assert.equal(replacedUrl, null, 'reserved tab must NEVER navigate to previous user blob PDF');
    assert.equal(closedCount, 1, 'reserved tab must close immediately on identity switch');
  });

  it('3. acquirePdfDocument pins 8 concurrent leases (all getPage(1) succeed), destroys exact evicted taskIds after release, rebinds cacheKeySuffix, and bumps cacheEpoch', async () => {
    const destroyedTaskIds: number[] = [];
    const fetchedUrls: string[] = [];
    const resolvers: Array<() => void> = [];
    let nextTaskId = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return new Response(new Uint8Array([37, 80, 68, 70, 45]), { status: 200 });
    }) as typeof fetch;

    const getDocumentImpl = () => {
      const taskId = ++nextTaskId;
      let taskDestroyed = false;
      const promise = new Promise<{ numPages: number; getPage: () => Promise<unknown>; id: number }>((resolve) => {
        resolvers.push(() =>
          resolve({
            numPages: 1,
            getPage: async () => {
              if (taskDestroyed) {
                throw new Error(`Cannot read properties of null (reading 'sendWithPromise') on task ${taskId}`);
              }
              return { taskId };
            },
            id: taskId,
          }),
        );
      });
      return {
        promise: promise as never,
        destroy: async () => {
          if (!taskDestroyed) {
            taskDestroyed = true;
            destroyedTaskIds.push(taskId);
          }
        },
      };
    };

    try {
      // A) 8 concurrent leases (> max cache 6): ALL 8 docs must resolve AND all 8 getPage(1)
      // must succeed while held, with ZERO premature destructions!
      const leasePromises = Array.from({ length: 8 }, (_, i) =>
        acquirePdfDocument(`/api/projects/p1/sources/conc-${i + 1}/media`, { getDocumentImpl }),
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(destroyedTaskIds.length, 0, 'in-flight concurrent tasks must NEVER be evicted');
      for (const resolve of resolvers) resolve();
      const leases = await Promise.all(leasePromises);
      assert.equal(leases.length, 8);
      const pages = await Promise.all(leases.map((l) => l.doc.getPage(1)));
      assert.equal(pages.length, 8, 'all 8 concurrent leased docs must serve getPage(1)');
      assert.equal(destroyedTaskIds.length, 0, 'held leases must remain alive until release()');

      // Once all 8 consumers release in order, LRU=6 must destroy the exact 2 oldest tasks!
      for (const l of leases) l.release();
      assert.equal(destroyedTaskIds.length, 2, 'exact 2 excess idle tasks must be destroyed after release');
      assert.deepEqual([...destroyedTaskIds].sort((a, b) => a - b), [1, 2]);

      // B) Rebinding same mediaUrl with new cacheKeySuffix MUST refetch and destroy exact blackTaskId (NOT blueTaskId)!
      clearPdfPreviewCaches();
      const rebindDestroyed: number[] = [];
      const rebindFetchedBefore = fetchedUrls.length;
      const fastGetDoc = () => {
        const taskId = ++nextTaskId;
        return {
          promise: Promise.resolve({ numPages: 1, getPage: async () => ({ taskId }) }) as never,
          destroy: async () => { rebindDestroyed.push(taskId); },
        };
      };
      const blackLease = await acquirePdfDocument('/api/projects/p1/sources/rebind/media', { cacheKeySuffix: 'black', getDocumentImpl: fastGetDoc });
      const blackTaskId = ((await blackLease.doc.getPage(1)) as unknown as { taskId: number }).taskId;
      blackLease.release();
      const blueLease = await acquirePdfDocument('/api/projects/p1/sources/rebind/media', { cacheKeySuffix: 'blue', getDocumentImpl: fastGetDoc });
      const blueTaskId = ((await blueLease.doc.getPage(1)) as unknown as { taskId: number }).taskId;
      blueLease.release();
      assert.equal(fetchedUrls.length - rebindFetchedBefore, 2, 'rebound cacheKeySuffix must trigger a fresh fetch');
      assert.deepEqual(rebindDestroyed, [blackTaskId], 'only blackTaskId must be destroyed on rebind');
      assert.equal(rebindDestroyed.includes(blueTaskId), false, 'blueTaskId must remain alive after rebind');

      // Final clear must destroy blueTaskId exactly once (each task destroyed exactly once)
      clearPdfPreviewCaches();
      assert.equal(rebindDestroyed.filter((id) => id === blackTaskId).length, 1);
      assert.equal(rebindDestroyed.filter((id) => id === blueTaskId).length, 1);

      // C) Auth transition gate pauses acquirePdfDocument and bumps cacheEpoch on release
      const epochs: number[] = [];
      const unsub = subscribePdfPreviewCacheInvalidation((e) => epochs.push(e));
      const beforeEpoch = getPdfPreviewCacheEpoch();
      setPdfPreviewAuthTransitioning(true);
      await assert.rejects(
        () => acquirePdfDocument('/api/projects/p1/sources/paused/media', { getDocumentImpl: fastGetDoc }),
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      );
      setPdfPreviewAuthTransitioning(false);
      unsub();
      assert.ok(getPdfPreviewCacheEpoch() >= beforeEpoch + 2);
      assert.ok(epochs.length >= 2);
    } finally {
      clearPdfPreviewCaches();
    }
  });

  it('4. PdfAnchorPreview resolves API-base once and SourcesStage uses border-0 inset shadow for ultra-narrow 160x3200 marquees', () => {
    setApiBaseUrl('/edge');
    const html = renderWithProviders(
      React.createElement(PdfAnchorPreview, {
        projectId: 'proj-1',
        sourceId: 'src-pdf',
        sliceId: 'SLC-PDF-1',
        sourceTitle: 'Report.pdf',
        pageNo: 3,
        locator: 'Page 3 · Figure 1',
        anchorKind: 'figure',
        bbox: { x: 10, y: 20, w: 60, h: 30 },
        figureCaption: 'Figure 1: Spatial illuminance.',
        isEn: true,
      }),
      'en',
    );
    assert.match(html, /href="\/edge\/api\/projects\/proj-1\/sources\/src-pdf\/media#page=3"/);
    assert.doesNotMatch(html, /\/edge\/edge\//);

    const imgSource: ProjectSource = {
      ...INITIAL_SOURCES[0]!,
      id: 'SRC-IMG-ULTRA',
      modality: 'image',
      title: 'Ultra Narrow 160x3200',
      imageUrl: '/api/projects/p1/sources/SRC-IMG-ULTRA/media',
      regions: [{ id: 'reg-edge', x: 95, y: 60, w: 5, h: 12, label: 'Edge', caption: 'Edge' }],
    };
    const imgSlice: DataSlice = {
      ...INITIAL_SLICES[0]!,
      id: 'SLC-IMG-ULTRA',
      sourceId: imgSource.id,
      regionId: 'reg-edge',
    };
    const stageHtml = renderWithProviders(
      React.createElement(SourcesStage, {
        projectId: CASE_04_PROJECT_ID,
        sources: [imgSource],
        slices: [imgSlice],
        highlightedSliceId: imgSlice.id,
        sourceFilterId: imgSource.id,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
      'en',
    );
    assert.match(stageHtml, /data-testid="image-preview-stage"[^>]*overflow-hidden/);
    assert.match(stageHtml, /border-0 bg-transparent border-\[#1072C3\] shadow-\[inset_0_0_0_1px_#1072C3\]/);
    assert.doesNotMatch(stageHtml, /data-testid="image-region-marquee-active"[\s\S]*?border-2/);

    // Verify loadServerRenderedPagePng rejects placeholder PNG & revokes object URL
    const revoked: string[] = [];
    URL.createObjectURL = () => 'blob:png-check';
    URL.revokeObjectURL = (u: string) => revoked.push(u);
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch;
    class MockTiny {
      onload: (() => void) | null = null;
      naturalWidth = 48;
      naturalHeight = 48;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    }
    globalThis.Image = MockTiny as unknown as typeof Image;
    return assert.rejects(() => loadServerRenderedPagePng('/api/projects/p1/sources/s1/pdf-page/1'), /placeholder PNG/).then(() => {
      assert.deepEqual(revoked, ['blob:png-check']);
    });
  });
});
