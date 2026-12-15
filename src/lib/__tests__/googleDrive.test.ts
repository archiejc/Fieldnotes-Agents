import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GOOGLE_DRIVE_SCOPES,
  getDriveAuthSnapshot,
  getGoogleDriveAccessToken,
  resolveOptionalFirebaseConfig,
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
import { LocaleProvider } from '../../domain/i18n';

test('GOOGLE_DRIVE_SCOPES matches all 13 provisioned Google Drive OAuth scopes and defaults to in-memory unauthenticated state', async () => {
  assert.equal(GOOGLE_DRIVE_SCOPES.length, 13);
  assert.ok(GOOGLE_DRIVE_SCOPES.includes('https://www.googleapis.com/auth/drive'));
  assert.ok(GOOGLE_DRIVE_SCOPES.includes('https://www.googleapis.com/auth/drive.file'));
  assert.ok(GOOGLE_DRIVE_SCOPES.includes('https://www.googleapis.com/auth/drive.readonly'));
  assert.ok(GOOGLE_DRIVE_SCOPES.includes('https://www.googleapis.com/auth/drive.metadata'));
  assert.ok(GOOGLE_DRIVE_SCOPES.includes('https://www.googleapis.com/auth/drive.scripts'));

  const snap = getDriveAuthSnapshot();
  assert.equal(snap.needsAuth, true);
  assert.equal(snap.hasAccessToken, false);
  assert.equal(await getGoogleDriveAccessToken(), null);
});

test('resolveDriveImportPlan maps Google Workspace native types and multimodal binaries accurately', () => {
  const docPlan = resolveDriveImportPlan({
    name: 'East Alley Field Notes',
    mimeType: 'application/vnd.google-apps.document',
  });
  assert.equal(docPlan.supported, true);
  assert.equal(docPlan.mode, 'export');
  assert.equal(docPlan.targetMimeType, 'text/plain');
  assert.equal(docPlan.targetFilename, 'East Alley Field Notes.txt');
  assert.equal(docPlan.modality, 'document');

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

test('buildDriveListQuery safely escapes single quotes and backslashes', () => {
  assert.equal(
    escapeDriveQueryLiteral("Lin's \\ Night 'Report'"),
    "Lin\\'s \\\\ Night \\'Report\\'",
  );
  const q = buildDriveListQuery({ search: "Lin's Note" });
  assert.equal(
    q,
    "trashed = false and mimeType != 'application/vnd.google-apps.folder' and name contains 'Lin\\'s Note'",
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

test('AddSourceModal Drive tab and GoogleDriveModal render official Google Sign-In button cleanly in zh and en', () => {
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
});

test('resolveOptionalFirebaseConfig returns null when unconfigured and parses VITE_FIREBASE_* safely', () => {
  assert.equal(resolveOptionalFirebaseConfig({}), null);
  assert.equal(
    resolveOptionalFirebaseConfig({
      VITE_FIREBASE_API_KEY: 'AIzaSy-test-drive-placeholder-key',
    }),
    null,
  );
  assert.deepEqual(
    resolveOptionalFirebaseConfig({
      VITE_FIREBASE_API_KEY: '  AIzaSy-test-drive-placeholder-key  ',
      VITE_FIREBASE_AUTH_DOMAIN: 'fieldnotes-demo.firebaseapp.com',
      VITE_FIREBASE_PROJECT_ID: 'fieldnotes-demo',
      VITE_FIREBASE_STORAGE_BUCKET: 'fieldnotes-demo.appspot.com',
      VITE_FIREBASE_MESSAGING_SENDER_ID: '1234567890',
      VITE_FIREBASE_APP_ID: '1:1234567890:web:abcdef',
    }),
    {
      apiKey: 'AIzaSy-test-drive-placeholder-key',
      authDomain: 'fieldnotes-demo.firebaseapp.com',
      projectId: 'fieldnotes-demo',
      storageBucket: 'fieldnotes-demo.appspot.com',
      messagingSenderId: '1234567890',
      appId: '1:1234567890:web:abcdef',
    },
  );
});

