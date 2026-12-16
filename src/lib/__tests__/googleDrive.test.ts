import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GOOGLE_DRIVE_SCOPES,
  getDriveAuthSnapshot,
  getGoogleDriveAccessToken,
  resetDriveAuthStateForTest,
} from '../googleDriveAuth';
import {
  buildDriveListQuery,
  buildMultipartDrivePayload,
  escapeDriveQueryLiteral,
  requiresDriveMutationConfirmation,
  resolveDriveImportPlan,
} from '../googleDriveClient';
import { AddSourceModal } from '../../components/AddSourceModal';
import { GoogleDriveModal } from '../../components/GoogleDriveModal';
import {
  DriveAuthWaitingNotice,
  GoogleDriveClientSetupCard,
} from '../../components/GoogleSignInButton';
import { LocaleProvider } from '../../domain/i18n';

test('GOOGLE_DRIVE_SCOPES matches Desktop OAuth scopes and defaults to unauthenticated SSR snapshot', async () => {
  resetDriveAuthStateForTest();
  assert.deepEqual(GOOGLE_DRIVE_SCOPES, [
    'openid',
    'email',
    'profile',
    'https://www.googleapis.com/auth/drive',
  ]);

  const snap = getDriveAuthSnapshot();
  assert.equal(snap.configured, true);
  assert.equal(snap.statusLoaded, false);
  assert.equal(snap.connected, false);
  assert.equal(snap.needsAuth, true);
  assert.equal(snap.hasAccessToken, false);
  assert.equal(await getGoogleDriveAccessToken(), null);
});

test('resolveDriveImportPlan maps Google Workspace native types (Sheets -> .csv) and multimodal binaries accurately', () => {
  const docPlan = resolveDriveImportPlan({
    name: 'East Alley Field Notes',
    mimeType: 'application/vnd.google-apps.document',
  });
  assert.equal(docPlan.supported, true);
  assert.equal(docPlan.mode, 'export');
  assert.equal(docPlan.targetMimeType, 'text/plain');
  assert.equal(docPlan.targetFilename, 'East Alley Field Notes.txt');
  assert.equal(docPlan.modality, 'document');

  const sheetPlan = resolveDriveImportPlan({
    name: 'Lighting Telemetry',
    mimeType: 'application/vnd.google-apps.spreadsheet',
  });
  assert.equal(sheetPlan.supported, true);
  assert.equal(sheetPlan.mode, 'export');
  assert.equal(sheetPlan.targetMimeType, 'text/csv');
  assert.equal(sheetPlan.targetFilename, 'Lighting Telemetry.csv');
  assert.equal(sheetPlan.modality, 'document');

  const csvPlan = resolveDriveImportPlan({
    name: 'field_measurements.csv',
    mimeType: 'text/csv',
  });
  assert.equal(csvPlan.supported, true);
  assert.equal(csvPlan.mode, 'download');
  assert.equal(csvPlan.targetMimeType, 'text/csv');
  assert.equal(csvPlan.targetFilename, 'field_measurements.csv');

  const slidePlan = resolveDriveImportPlan({
    name: 'Audit Presentation',
    mimeType: 'application/vnd.google-apps.presentation',
  });
  assert.equal(slidePlan.supported, true);
  assert.equal(slidePlan.mode, 'export');
  assert.equal(slidePlan.targetMimeType, 'application/pdf');
  assert.equal(slidePlan.targetFilename, 'Audit Presentation.pdf');

  const pdfPlan = resolveDriveImportPlan({
    name: 'WO-612-Inspection.pdf',
    mimeType: 'application/pdf',
  });
  assert.equal(pdfPlan.supported, true);
  assert.equal(pdfPlan.mode, 'download');
  assert.equal(pdfPlan.targetFilename, 'WO-612-Inspection.pdf');
  assert.equal(pdfPlan.modality, 'document');

  const audioPlan = resolveDriveImportPlan({
    name: 'resident_interview.m4a',
    mimeType: 'audio/mp4',
  });
  assert.equal(audioPlan.supported, true);
  assert.equal(audioPlan.modality, 'audio');
  assert.equal(audioPlan.targetFilename, 'resident_interview.m4a');

  const imagePlan = resolveDriveImportPlan({
    name: 'relay-cabinet-r04.png',
    mimeType: 'image/png',
  });
  assert.equal(imagePlan.supported, true);
  assert.equal(imagePlan.modality, 'image');

  const zipPlan = resolveDriveImportPlan({
    name: 'raw-archive.zip',
    mimeType: 'application/zip',
  });
  assert.equal(zipPlan.supported, false);
});

test('buildDriveListQuery safely escapes single quotes and backslashes for search and exactName', () => {
  assert.equal(
    escapeDriveQueryLiteral("Lin's \\ Night 'Report'"),
    "Lin\\'s \\\\ Night \\'Report\\'",
  );
  const q = buildDriveListQuery({ search: "Lin's Note" });
  assert.equal(
    q,
    "trashed = false and mimeType != 'application/vnd.google-apps.folder' and name contains 'Lin\\'s Note'",
  );
  const exactQ = buildDriveListQuery({ exactName: "Lin's-backup.json" });
  assert.equal(
    exactQ,
    "trashed = false and mimeType != 'application/vnd.google-apps.folder' and name = 'Lin\\'s-backup.json'",
  );
});

test('buildMultipartDrivePayload and requiresDriveMutationConfirmation enforce Drive upload & destructive confirmation rules', () => {
  const payload = buildMultipartDrivePayload({
    metadata: { name: 'brief.md', mimeType: 'text/markdown' },
    content: '# Grounded Brief\n\nEvidence slice S1.',
    mimeType: 'text/markdown; charset=UTF-8',
    boundary: 'test_boundary_42',
  });
  assert.equal(payload.contentType, 'multipart/related; boundary=test_boundary_42');
  assert.ok(payload.body.includes('"name":"brief.md"'));
  assert.ok(payload.body.includes('# Grounded Brief'));
  assert.ok(payload.body.endsWith('--test_boundary_42--'));

  assert.equal(
    requiresDriveMutationConfirmation({ kind: 'create', fileName: 'brief.md' }),
    false,
  );
  assert.equal(
    requiresDriveMutationConfirmation({
      kind: 'overwrite',
      fileId: 'drv-1',
      fileName: 'brief.md',
    }),
    true,
  );
  assert.equal(
    requiresDriveMutationConfirmation({
      kind: 'delete',
      fileId: 'drv-1',
      fileName: 'brief.md',
    }),
    true,
  );
});

test('AddSourceModal Drive tab, GoogleDriveModal, 1-step setup card, and waiting notice render cleanly in zh and en', () => {
  resetDriveAuthStateForTest();

  const zhAddSourceHtml = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'zh', setLocale: () => {} },
      React.createElement(AddSourceModal, {
        open: true,
        initialTab: 'drive',
        existingSources: [],
        onClose: () => {},
        onAddPreset: () => {},
        onAddCustom: () => null,
      }),
    ),
  );
  assert.ok(zhAddSourceHtml.includes('data-testid="add-source-tab-drive"'));
  assert.ok(zhAddSourceHtml.includes('gsi-material-button'));
  assert.ok(zhAddSourceHtml.includes('使用 Google 账号登录'));

  const enDriveModalHtml = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'en', setLocale: () => {} },
      React.createElement(GoogleDriveModal, {
        open: true,
        projectId: 'case-04',
        projectTitle: 'East Alley Lighting Audit',
        exportTitle: 'East Alley Brief',
        exportMarkdown: '# Brief',
        onClose: () => {},
        onUploadFile: async () => {},
        onBuildProjectBackupJson: async () => '{}',
      }),
    ),
  );
  assert.ok(enDriveModalHtml.includes('data-testid="google-drive-modal"'));
  assert.ok(enDriveModalHtml.includes('gsi-material-button'));
  assert.ok(enDriveModalHtml.includes('Sign in with Google'));

  const zhSetupHtml = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'zh', setLocale: () => {} },
      React.createElement(GoogleDriveClientSetupCard, {
        onConfiguredAndSignIn: async () => {},
      }),
    ),
  );
  assert.ok(zhSetupHtml.includes('data-testid="google-drive-client-setup-card"'));
  assert.ok(
    zhSetupHtml.includes(
      '填入 Google Desktop OAuth Client ID 或导入 client_secret_*.json 即可一键网页登录',
    ),
  );
  assert.ok(zhSetupHtml.includes('data-testid="drive-client-id-input"'));
  assert.ok(zhSetupHtml.includes('data-testid="drive-import-client-json-btn"'));

  const enWaitingHtml = renderToStaticMarkup(
    React.createElement(DriveAuthWaitingNotice, {
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
      isEn: true,
    }),
  );
  assert.ok(enWaitingHtml.includes('data-testid="drive-auth-waiting-notice"'));
  assert.ok(enWaitingHtml.includes('data-testid="drive-auth-fallback-link"'));
  assert.ok(
    enWaitingHtml.includes(
      'href="https://accounts.google.com/o/oauth2/v2/auth?client_id=test"',
    ),
  );
  assert.ok(enWaitingHtml.includes('target="_blank"'));
  assert.ok(enWaitingHtml.includes('rel="noopener noreferrer"'));
});

test('Drive components enforce theme CSS variables, zero 403 auth reset, no duplicate fetch on sign-in, AbortController, Load more, and cross-page lookup', () => {
  const driveFiles = [
    'src/components/GoogleDriveModal.tsx',
    'src/components/GoogleDriveSourceTab.tsx',
    'src/components/GoogleSignInButton.tsx',
  ];
  for (const rel of driveFiles) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.equal(
      /(?:bg|text|border)-\[#(?:FFFFFF|FAFAFB|F4F5F7|E8EAEE|F0F2F5|111318|5A606D|1A4BE0)\]/i.test(
        src,
      ),
      false,
      `${rel} must use semantic var(--*) theme CSS tokens instead of hardcoded hex surfaces/inks`,
    );
    assert.equal(/\bfont-mono\b/.test(src), false, `${rel} must have zero font-mono`);
    assert.equal(
      /<(?:button|input)\b[^>]{0,400}\brounded-full\b/.test(src),
      false,
      `${rel} must have zero rounded-full buttons/inputs`,
    );
    assert.equal(
      /err\.status\s*===\s*403[\s\S]{0,120}clearExpiredDriveAccessToken/.test(src),
      false,
      `${rel} must NEVER reset auth state on HTTP 403`,
    );
  }

  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/GoogleDriveModal.tsx'),
    'utf8',
  );
  assert.match(modalSrc, /AbortController/);
  assert.match(modalSrc, /nextPageToken/);
  assert.match(modalSrc, /Load more/);
  assert.match(modalSrc, /加载更多/);
  assert.match(modalSrc, /findGoogleDriveFileByName/);
  assert.match(modalSrc, /formatDriveApiError/);
  assert.equal(
    /const handleSignIn = async \(\) => \{[\s\S]{0,300}refreshFiles/.test(modalSrc),
    false,
    'GoogleDriveModal handleSignIn must not call refreshFiles directly (avoid duplicate fetch)',
  );

  const tabSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/GoogleDriveSourceTab.tsx'),
    'utf8',
  );
  assert.match(tabSrc, /AbortController/);
  assert.match(tabSrc, /nextPageToken/);
  assert.match(tabSrc, /Load more/);
  assert.match(tabSrc, /加载更多/);
  assert.match(tabSrc, /formatDriveApiError/);
  assert.equal(
    /const handleSignIn = async \(\) => \{[\s\S]{0,300}refreshFiles/.test(tabSrc),
    false,
    'GoogleDriveSourceTab handleSignIn must not call refreshFiles directly (avoid duplicate fetch)',
  );
});
