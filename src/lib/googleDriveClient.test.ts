import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createApiClient } from '../api/client';
import {
  getDriveAuthSnapshot,
  getGoogleDriveAccessToken,
  resetDriveAuthStateForTest,
  setDriveAuthFetchForTest,
} from './googleDriveAuth';
import {
  GoogleDriveApiError,
  createGoogleDriveTextFile,
  deleteGoogleDriveFile,
  downloadDriveFileAsBrowserFile,
  downloadDriveFileAsText,
  findGoogleDriveFileByName,
  formatDriveApiError,
  isFieldNotesProjectBackupBundle,
  isLikelyFieldNotesBackupFile,
  listGoogleDriveFiles,
  overwriteGoogleDriveTextFile,
  parseFieldNotesProjectBackup,
  resetDriveClientForTest,
  resolveDriveImportPlan,
  setDriveClientFetchForTest,
} from './googleDriveClient';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('googleDriveClient — Drive v3 Pagination, Resource Keys, Silent 401 Retry & 403 Diagnostics', () => {
  afterEach(() => {
    resetDriveClientForTest();
    resetDriveAuthStateForTest();
  });

  it('exports Google Sheets as .csv and preserves .csv extension on direct CSV downloads', () => {
    const sheetPlan = resolveDriveImportPlan({
      name: 'Night Patrol Metrics',
      mimeType: 'application/vnd.google-apps.spreadsheet',
    });
    assert.equal(sheetPlan.supported, true);
    assert.equal(sheetPlan.mode, 'export');
    assert.equal(sheetPlan.targetMimeType, 'text/csv');
    assert.equal(sheetPlan.targetFilename, 'Night Patrol Metrics.csv');
    assert.equal(sheetPlan.modality, 'document');

    const directCsvPlan = resolveDriveImportPlan({
      name: 'survey_responses.csv',
      mimeType: 'text/csv',
    });
    assert.equal(directCsvPlan.supported, true);
    assert.equal(directCsvPlan.mode, 'download');
    assert.equal(directCsvPlan.targetMimeType, 'text/csv');
    assert.equal(directCsvPlan.targetFilename, 'survey_responses.csv');
    assert.equal(directCsvPlan.badgeLabelEn, 'CSV');

    const untitledCsvPlan = resolveDriveImportPlan({
      name: 'survey_responses',
      mimeType: 'text/csv',
    });
    assert.equal(untitledCsvPlan.targetFilename, 'survey_responses.csv');
  });

  it('listGoogleDriveFiles requests resourceKey/capabilities/nextPageToken with AllDrives and returns paginated result', async () => {
    const requestedUrls: string[] = [];

    setDriveClientFetchForTest(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      const parsed = new URL(url);
      if (parsed.searchParams.get('pageToken') === 'page-2-tok') {
        return jsonResponse({
          files: [
            {
              id: 'file-2',
              name: 'Page Two Notes.md',
              mimeType: 'text/markdown',
            },
          ],
        });
      }
      return jsonResponse({
        nextPageToken: 'page-2-tok',
        files: [
          {
            id: 'file-1',
            name: 'Shared Sheet',
            mimeType: 'application/vnd.google-apps.spreadsheet',
            resourceKey: 'rk-secret-123',
            capabilities: { canDownload: false },
          },
        ],
      });
    });

    const page1 = await listGoogleDriveFiles('tok-1', {
      search: 'Shared',
      pageSize: 25,
    });
    assert.equal(page1.nextPageToken, 'page-2-tok');
    assert.equal(page1.files.length, 1);
    assert.equal(page1.files[0]?.resourceKey, 'rk-secret-123');
    assert.equal(page1.files[0]?.capabilities?.canDownload, false);

    const url1 = new URL(requestedUrls[0]!);
    assert.equal(url1.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(url1.searchParams.get('includeItemsFromAllDrives'), 'true');
    assert.equal(
      url1.searchParams.get('fields'),
      'nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,iconLink,resourceKey,capabilities(canDownload))',
    );
    assert.equal(url1.searchParams.get('pageToken'), null);

    const page2 = await listGoogleDriveFiles('tok-1', {
      search: 'Shared',
      pageSize: 25,
      pageToken: 'page-2-tok',
    });
    assert.equal(page2.nextPageToken, null);
    assert.equal(page2.files[0]?.id, 'file-2');
    const url2 = new URL(requestedUrls[1]!);
    assert.equal(url2.searchParams.get('pageToken'), 'page-2-tok');
  });

  it('findGoogleDriveFileByName performs cross-page exact lookup with AllDrives flags', async () => {
    let seenQuery = '';
    let seenSupportsAllDrives = '';
    let seenIncludeItems = '';

    setDriveClientFetchForTest(async (input) => {
      const parsed = new URL(String(input));
      seenQuery = parsed.searchParams.get('q') ?? '';
      seenSupportsAllDrives = parsed.searchParams.get('supportsAllDrives') ?? '';
      seenIncludeItems = parsed.searchParams.get('includeItemsFromAllDrives') ?? '';
      return jsonResponse({
        files: [
          {
            id: 'backup-99',
            name: "Lin's Project-backup.json",
            mimeType: 'application/json',
            resourceKey: 'rk-b99',
          },
        ],
      });
    });

    const match = await findGoogleDriveFileByName(
      'tok-1',
      "Lin's Project-backup.json",
    );
    assert.equal(match?.id, 'backup-99');
    assert.equal(match?.resourceKey, 'rk-b99');
    assert.equal(seenSupportsAllDrives, 'true');
    assert.equal(seenIncludeItems, 'true');
    assert.ok(seenQuery.includes("name = 'Lin\\'s Project-backup.json'"));
  });

  it('attaches X-Goog-Drive-Resource-Keys and supportsAllDrives on export, download, create, overwrite, and delete', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];

    setDriveClientFetchForTest(async (input, init) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k] = String(v);
        }
      }
      calls.push({ url, method: init?.method ?? 'GET', headers });

      if (url.includes('/export') || url.includes('alt=media')) {
        return new Response('col1,col2\n1,2\n', {
          status: 200,
          headers: { 'Content-Type': 'text/csv' },
        });
      }
      return jsonResponse({ id: 'drv-1', name: 'brief.md', mimeType: 'text/markdown' });
    });

    const downloadedSheet = await downloadDriveFileAsBrowserFile('tok-1', {
      id: 'sheet-7',
      name: 'Sensors',
      mimeType: 'application/vnd.google-apps.spreadsheet',
      resourceKey: 'rk-sheet',
    });
    assert.equal(downloadedSheet.file.name, 'Sensors.csv');
    assert.equal(downloadedSheet.file.type, 'text/csv');
    assert.ok(calls[0]!.url.includes('supportsAllDrives=true'));
    assert.equal(calls[0]!.headers['X-Goog-Drive-Resource-Keys'], 'sheet-7/rk-sheet');

    const downloadedPdf = await downloadDriveFileAsBrowserFile('tok-1', {
      id: 'pdf-8',
      name: 'Report.pdf',
      mimeType: 'application/pdf',
    });
    assert.equal(downloadedPdf.file.name, 'Report.pdf');
    assert.ok(calls[1]!.url.includes('supportsAllDrives=true'));
    assert.equal(calls[1]!.headers['X-Goog-Drive-Resource-Keys'], undefined);

    await createGoogleDriveTextFile('tok-1', {
      name: 'brief.md',
      content: '# Hello',
      mimeType: 'text/markdown',
    });
    assert.ok(calls[2]!.url.includes('supportsAllDrives=true'));

    await overwriteGoogleDriveTextFile('tok-1', 'drv-1', {
      name: 'brief.md',
      content: '# Updated',
      mimeType: 'text/markdown',
      resourceKey: 'rk-drv1',
    });
    assert.ok(calls[3]!.url.includes('supportsAllDrives=true'));
    assert.equal(calls[3]!.headers['X-Goog-Drive-Resource-Keys'], 'drv-1/rk-drv1');

    await deleteGoogleDriveFile('tok-1', 'drv-1', { resourceKey: 'rk-drv1' });
    assert.ok(calls[4]!.url.includes('supportsAllDrives=true'));
    assert.equal(calls[4]!.headers['X-Goog-Drive-Resource-Keys'], 'drv-1/rk-drv1');
  });

  it('performs a single silent 401 retry via forceRefresh=1 and stops after one retry', async () => {
    const authTokenRequests: string[] = [];
    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      authTokenRequests.push(url);
      return jsonResponse({
        accessToken: 'tok-refreshed',
        expiresAt: Date.now() + 3600_000,
      });
    });

    const driveAuthHeaders: string[] = [];
    let attempt = 0;
    setDriveClientFetchForTest(async (_input, init) => {
      attempt += 1;
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      driveAuthHeaders.push(auth);
      if (attempt === 1) {
        return jsonResponse(
          { error: { code: 401, message: 'Invalid Credentials' } },
          401,
        );
      }
      return jsonResponse({ files: [{ id: 'f-ok', name: 'Ok.pdf', mimeType: 'application/pdf' }] });
    });

    const res = await listGoogleDriveFiles('tok-stale');
    assert.equal(res.files.length, 1);
    assert.equal(res.files[0]?.id, 'f-ok');
    assert.deepEqual(authTokenRequests, ['/api/google-drive/auth/token?forceRefresh=1']);
    assert.deepEqual(driveAuthHeaders, ['Bearer tok-stale', 'Bearer tok-refreshed']);

    // If the single retry also gets 401, do NOT loop
    let failCount = 0;
    setDriveClientFetchForTest(async () => {
      failCount += 1;
      return jsonResponse({ error: { code: 401, message: 'Still 401' } }, 401);
    });
    await assert.rejects(
      () => listGoogleDriveFiles('tok-refreshed'),
      (err: unknown) => err instanceof GoogleDriveApiError && err.status === 401,
    );
    assert.equal(failCount, 2);
  });

  it('parses Google Drive error reason on 403, NEVER resets auth state, and formats diagnostic messages', async () => {
    setDriveAuthFetchForTest(async () =>
      jsonResponse({
        accessToken: 'tok-active',
        expiresAt: Date.now() + 3600_000,
      }),
    );
    assert.equal(await getGoogleDriveAccessToken(), 'tok-active');
    assert.equal(getDriveAuthSnapshot().connected, true);
    assert.equal(getDriveAuthSnapshot().hasAccessToken, true);

    setDriveClientFetchForTest(async () =>
      jsonResponse(
        {
          error: {
            code: 403,
            message: 'The user does not have sufficient permissions for this file.',
            errors: [
              {
                domain: 'global',
                reason: 'insufficientPermissions',
                message: 'The user does not have sufficient permissions for this file.',
              },
            ],
          },
        },
        403,
      ),
    );

    await assert.rejects(
      () =>
        downloadDriveFileAsBrowserFile('tok-active', {
          id: 'locked-1',
          name: 'Restricted.pdf',
          mimeType: 'application/pdf',
        }),
      (err: unknown) =>
        err instanceof GoogleDriveApiError &&
        err.status === 403 &&
        err.reason === 'insufficientPermissions',
    );

    // Auth state MUST remain connected on 403!
    assert.equal(getDriveAuthSnapshot().connected, true);
    assert.equal(getDriveAuthSnapshot().needsAuth, false);
    assert.equal(getDriveAuthSnapshot().hasAccessToken, true);

    const reasons = [
      'insufficientPermissions',
      'domainPolicy',
      'rateLimitExceeded',
      'userRateLimitExceeded',
      'cannotDownloadFile',
    ] as const;

    for (const reason of reasons) {
      const apiErr = new GoogleDriveApiError(403, `Raw ${reason}`, reason);
      const enMsg = formatDriveApiError(apiErr, true);
      const zhMsg = formatDriveApiError(apiErr, false);
      assert.ok(enMsg.length > 10);
      assert.ok(zhMsg.length > 5);
      assert.notEqual(enMsg, zhMsg);
    }

    assert.match(
      formatDriveApiError(new GoogleDriveApiError(403, 'd', 'domainPolicy'), true),
      /domainPolicy|organization policy/i,
    );
    assert.match(
      formatDriveApiError(new GoogleDriveApiError(403, 'r', 'userRateLimitExceeded'), true),
      /rate limit/i,
    );
    assert.match(
      formatDriveApiError(new GoogleDriveApiError(403, 'c', 'cannotDownloadFile'), false),
      /禁止下载|cannotDownloadFile/,
    );
  });

  it('B05: detects *-backup.json files, validates/parses ProjectExportBundle, and leaves ordinary JSON as .json.txt source', () => {
    assert.equal(
      isLikelyFieldNotesBackupFile({
        name: 'east-alley-backup.json',
        mimeType: 'application/json',
      }),
      true,
    );
    assert.equal(
      isLikelyFieldNotesBackupFile({
        name: 'East-Alley-BACKUP.JSON',
        mimeType: '',
      }),
      true,
    );
    assert.equal(
      isLikelyFieldNotesBackupFile({
        name: 'interview-notes.json',
        mimeType: 'application/json',
      }),
      false,
    );
    assert.equal(
      isLikelyFieldNotesBackupFile({
        name: 'doc-backup.json',
        mimeType: 'application/vnd.google-apps.document',
      }),
      false,
    );

    const ordinaryPlan = resolveDriveImportPlan({
      name: 'interview-notes.json',
      mimeType: 'application/json',
    });
    assert.equal(ordinaryPlan.supported, true);
    assert.equal(ordinaryPlan.targetFilename, 'interview-notes.json.txt');
    assert.equal(ordinaryPlan.targetMimeType, 'text/plain');

    const sampleBundle = {
      formatVersion: 'fieldnotes-project-export-v1',
      version: '1.0',
      exportedAt: '2026-12-16T00:00:00.000Z',
      project: {
        id: 'proj-1',
        title: 'Harbor Night Audit',
        description: 'Field study',
        caseDossierTitle: 'Harbor Night Audit',
        isCase04Seed: false,
        activeStage: 'studio',
        activeLensId: 'lens-1',
        ontologyColdStart: false,
        schemaVersion: 2,
        embeddingModelId: null,
        uiState: {},
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
      themes: [],
      sources: [{ id: 'src-1' }, { id: 'src-2' }],
      sourceAnchors: [],
      slices: [{ id: 'slc-1' }, { id: 'slc-2' }, { id: 'slc-3' }],
      ontologyPool: {
        entityTypes: [{ id: 'ent-1' }],
        relationTypes: [{ id: 'rel-1' }],
        lenses: [{ id: 'lens-1' }],
        memberships: [],
      },
      knowledgeGraph: {
        canonicalNodes: [
          { id: 'n-1', mergedIntoId: null },
          { id: 'n-2', mergedIntoId: null },
          { id: 'n-merged', mergedIntoId: 'n-1' },
        ],
        mentions: [],
        relations: [{ id: 'edge-1' }],
        tripleSlices: [],
        overrides: [],
      },
      artifacts: [{ id: 'art-1' }],
      agentMessages: [],
    };

    assert.equal(isFieldNotesProjectBackupBundle(sampleBundle), true);
    const parsedFromString = parseFieldNotesProjectBackup(
      `\uFEFF${JSON.stringify(sampleBundle)}`,
    );
    assert.equal(parsedFromString.valid, true);
    if (parsedFromString.valid) {
      assert.deepEqual(parsedFromString.preview, {
        title: 'Harbor Night Audit',
        sourceCount: 2,
        sliceCount: 3,
        nodeCount: 2,
        edgeCount: 1,
        artifactCount: 1,
      });
    }

    assert.equal(isFieldNotesProjectBackupBundle({ hello: 'world' }), false);
    assert.equal(parseFieldNotesProjectBackup('{bad-json').valid, false);
    assert.equal(parseFieldNotesProjectBackup('[]').valid, false);
    assert.equal(
      parseFieldNotesProjectBackup(JSON.stringify({ name: 'plain json' })).valid,
      false,
    );
    assert.equal(
      parseFieldNotesProjectBackup(
        JSON.stringify({ ...sampleBundle, formatVersion: 'unknown-v0' }),
      ).valid,
      false,
    );
    assert.equal(
      parseFieldNotesProjectBackup(
        JSON.stringify({ ...sampleBundle, project: { id: 'p', title: '   ' } }),
      ).valid,
      false,
    );
  });

  it('B05: downloadDriveFileAsText fetches raw JSON text without .json.txt conversion and importProjectBackup posts to /api/projects/import', async () => {
    const driveRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const jsonPayload = JSON.stringify({ formatVersion: 'fieldnotes-project-export-v1', ok: true });

    setDriveAuthFetchForTest(async () =>
      jsonResponse({
        accessToken: 'tok-refreshed-b05',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    let callNum = 0;
    setDriveClientFetchForTest(async (input, init) => {
      callNum += 1;
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k] = String(v);
        }
      }
      driveRequests.push({ url: String(input), headers });
      if (callNum === 1) {
        return jsonResponse({ error: { code: 401, message: 'Expired' } }, 401);
      }
      return new Response(jsonPayload, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const controller = new AbortController();
    const downloadedText = await downloadDriveFileAsText(
      'tok-stale-b05',
      {
        id: 'backup-42',
        name: 'harbor-backup.json',
        mimeType: 'application/json',
        resourceKey: 'rk-42',
      },
      controller.signal,
    );
    assert.equal(downloadedText, jsonPayload);
    assert.equal(driveRequests.length, 2);
    assert.ok(driveRequests[0]!.url.includes('/files/backup-42?alt=media&supportsAllDrives=true'));
    assert.equal(driveRequests[0]!.headers['X-Goog-Drive-Resource-Keys'], 'backup-42/rk-42');
    assert.equal(driveRequests[1]!.headers.Authorization, 'Bearer tok-refreshed-b05');

    const apiCalls: Array<{ url: string; method: string; body: unknown }> = [];
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      fetchImpl: async (input, init) => {
        apiCalls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return jsonResponse(
          {
            project: { id: 'restored-1', title: 'Harbor Night Audit' },
            workspace: { projectId: 'restored-1', stage: 'studio' },
            summary: {
              mode: 'create_new',
              projectId: 'restored-1',
              sourceCount: 2,
              sliceCount: 3,
              nodeCount: 2,
              edgeCount: 1,
              artifactCount: 1,
              messageCount: 0,
              missingBlobSourceCount: 1,
            },
          },
          201,
        );
      },
    });

    const fakeBundle = JSON.parse(jsonPayload);
    const res = await client.importProjectBackup({
      bundle: fakeBundle,
      mode: 'create_new',
      activate: true,
    });
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0]!.url, 'http://127.0.0.1:4123/api/projects/import');
    assert.equal(apiCalls[0]!.method, 'POST');
    assert.equal((apiCalls[0]!.body as { mode: string }).mode, 'create_new');
    assert.equal(res.project.id, 'restored-1');
    assert.equal(res.summary.missingBlobSourceCount, 1);
  });
});
