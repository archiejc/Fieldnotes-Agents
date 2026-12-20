import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelNotConfiguredApiError } from '../../api/client';
import { INITIAL_SLICES, INITIAL_SOURCES } from '../../domain/data';
import { LocaleProvider } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import {
  MAX_BATCH_UPLOAD_BYTES,
  SUPPORTED_UPLOAD_ACCEPT,
  clearRejectedItems,
  createEmptyBatchQueueState,
  dismissRejectedItem,
  enqueueFiles,
  formatUploadFileSize,
  inferModalityFromFile,
  removeQueueItem,
  resetFailedItemsToPending,
  runBatchUploadQueue,
  suggestSourceTitleFromFilename,
  summarizeBatchQueue,
  updateQueueItem,
  validateUploadFile,
} from '../../lib/batchUploadQueue';
import { AddSourceModal } from '../AddSourceModal';
import { SourcesStage, SourcesStageDropOverlay, hasDraggedFiles } from '../SourcesStage';

const noop = () => {};

function makeFile(name: string, size: number, type = '', lastModified = 1700000000000): File {
  return { name, size, type, lastModified } as unknown as File;
}

function renderWithProviders(el: React.ReactElement, locale: 'zh' | 'en' = 'zh'): string {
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

function assertCleanEditorialMarkup(html: string, label: string): void {
  assert.doesNotMatch(html, /backdrop-blur|backdrop-filter/i, `${label}: must not use backdrop-filter`);
  assert.doesNotMatch(html, /\bfont-mono\b/, `${label}: must not use font-mono in UI chrome`);
  assert.doesNotMatch(html, /\b(PGlite|Local Blobs)\b/i, `${label}: must not leak dev jargon`);
  // Only tiny status dots (<= w-2 h-2) may use rounded-full
  const pillMatches = html.match(/<(?:button|input|select|textarea|div|section)[^>]*rounded-full[^>]*>/g) ?? [];
  assert.equal(pillMatches.length, 0, `${label}: unexpected rounded-full container/control: ${pillMatches.join(', ')}`);
}

describe('Batch Drag-and-Drop Import — batchUploadQueue pure helpers', () => {
  it('supports all 14 required extensions including .ogg and .webm', () => {
    const cases: Array<[string, string, string]> = [
      ['paper.pdf', 'application/pdf', 'document'],
      ['notes.txt', 'text/plain', 'document'],
      ['field.md', 'text/markdown', 'document'],
      ['interview.mp3', 'audio/mpeg', 'audio'],
      ['clip.wav', 'audio/wav', 'audio'],
      ['memo.m4a', 'audio/mp4', 'audio'],
      ['patrol.ogg', 'audio/ogg', 'audio'],
      ['patrol_no_mime.ogg', '', 'audio'],
      ['photo.jpg', 'image/jpeg', 'image'],
      ['photo.jpeg', 'image/jpeg', 'image'],
      ['diagram.png', 'image/png', 'image'],
      ['site.webp', 'image/webp', 'image'],
      ['walk.mp4', 'video/mp4', 'video'],
      ['street.mov', 'video/quicktime', 'video'],
      ['night.webm', 'video/webm', 'video'],
      ['night_no_mime.webm', '', 'video'],
    ];
    for (const [name, type, expected] of cases) {
      assert.equal(inferModalityFromFile({ name, type }), expected, `Failed modality for ${name}`);
      const res = validateUploadFile({ name, type, size: 1024 }, false);
      assert.equal(res.ok, true, `Expected valid file: ${name}`);
    }
    assert.match(SUPPORTED_UPLOAD_ACCEPT, /\.ogg\b/);
    assert.match(SUPPORTED_UPLOAD_ACCEPT, /\.webm\b/);
  });

  it('rejects unsupported, empty (0 B), and oversized (> 50 MB) files with bilingual messages while allowing exact 50 MB', () => {
    // Exact 50 MB is valid
    assert.equal(validateUploadFile({ name: 'exact.pdf', type: 'application/pdf', size: MAX_BATCH_UPLOAD_BYTES }, true).ok, true);

    // Unsupported format
    const badZh = validateUploadFile({ name: 'malware.exe', type: 'application/octet-stream', size: 2048 }, false);
    const badEn = validateUploadFile({ name: 'malware.exe', type: 'application/octet-stream', size: 2048 }, true);
    assert.equal(badZh.ok, false);
    assert.equal(badEn.ok, false);
    if (!badZh.ok && !badEn.ok) {
      assert.equal(badZh.code, 'unsupported_format');
      assert.match(badZh.message, /不支持的文件格式/);
      assert.match(badEn.message, /Unsupported file format/);
    }

    // Empty file
    const emptyZh = validateUploadFile({ name: 'blank.txt', type: 'text/plain', size: 0 }, false);
    const emptyEn = validateUploadFile({ name: 'blank.txt', type: 'text/plain', size: 0 }, true);
    assert.equal(emptyZh.ok, false);
    assert.equal(emptyEn.ok, false);
    if (!emptyZh.ok && !emptyEn.ok) {
      assert.equal(emptyZh.code, 'empty_file');
      assert.match(emptyZh.message, /0 B/);
      assert.match(emptyEn.message, /empty \(0 B\)/i);
    }

    // Oversized file
    const bigZh = validateUploadFile({ name: 'huge.mp4', type: 'video/mp4', size: MAX_BATCH_UPLOAD_BYTES + 1 }, false);
    const bigEn = validateUploadFile({ name: 'huge.mp4', type: 'video/mp4', size: MAX_BATCH_UPLOAD_BYTES + 1 }, true);
    assert.equal(bigZh.ok, false);
    assert.equal(bigEn.ok, false);
    if (!bigZh.ok && !bigEn.ok) {
      assert.equal(bigZh.code, 'file_too_large');
      assert.match(bigZh.message, /50 MB/);
      assert.match(bigEn.message, /50 MB/);
    }
  });

  it('enqueues valid files alongside rejected errors without blocking, supports append, dedupe, remove, and dismiss', () => {
    let seq = 0;
    const makeId = () => `id-${++seq}`;
    let q = createEmptyBatchQueueState();

    const pdf = makeFile('study_report.pdf', 12000, 'application/pdf');
    const ogg = makeFile('voice.ogg', 4096, 'audio/ogg');
    const bad = makeFile('run.exe', 100, 'application/octet-stream');
    const zero = makeFile('empty.md', 0, 'text/markdown');
    const huge = makeFile('raw_footage.webm', MAX_BATCH_UPLOAD_BYTES + 100, 'video/webm');

    q = enqueueFiles(q, [pdf, bad, zero, huge, ogg], false, makeId);
    assert.equal(q.items.length, 2);
    assert.deepEqual(q.items.map((i) => i.name), ['study_report.pdf', 'voice.ogg']);
    assert.equal(q.rejected.length, 3);
    assert.deepEqual(q.rejected.map((r) => r.code), ['unsupported_format', 'empty_file', 'file_too_large']);

    // Appending duplicate active file is skipped; new valid file appends cleanly
    const img = makeFile('lamp_07.webp', 8000, 'image/webp');
    q = enqueueFiles(q, [pdf, img], false, makeId);
    assert.equal(q.items.length, 3);
    assert.equal(q.items[2]!.name, 'lamp_07.webp');

    // Cannot remove an actively uploading item
    const uploadingId = q.items[0]!.id;
    q = updateQueueItem(q, uploadingId, { status: 'uploading' });
    assert.equal(removeQueueItem(q, uploadingId).items.length, 3);

    // Can remove a pending item
    const pendingId = q.items[1]!.id;
    q = removeQueueItem(q, pendingId);
    assert.equal(q.items.length, 2);

    // Dismiss one rejected item & clear remaining
    q = dismissRejectedItem(q, q.rejected[0]!.id);
    assert.equal(q.rejected.length, 2);
    q = clearRejectedItems(q);
    assert.equal(q.rejected.length, 0);

    assert.equal(formatUploadFileSize(0), '0 B');
    assert.equal(formatUploadFileSize(2048), '2.0 KB');
    assert.equal(formatUploadFileSize(2 * 1024 * 1024), '2.00 MB');
    assert.equal(suggestSourceTitleFromFilename('east_alley-audit.pdf'), 'east alley audit');
  });

  it('executes sequentially (concurrency=1), respects singleCustomTitle only for single-file batches, and reports 1..N progress', async () => {
    const f1 = makeFile('a_one.pdf', 1000, 'application/pdf');
    const f2 = makeFile('b_two.ogg', 2000, 'audio/ogg');
    const f3 = makeFile('c_three.webm', 3000, 'video/webm');

    const singleQ = enqueueFiles(createEmptyBatchQueueState(), [f1], true);
    const singleCalls: Array<[string, string | undefined]> = [];
    const singleRes = await runBatchUploadQueue({
      items: singleQ.items,
      isEn: true,
      singleCustomTitle: 'Custom Audit Title',
      uploadFile: async (file, title) => {
        singleCalls.push([file.name, title]);
      },
    });
    assert.equal(singleRes.succeededCount, 1);
    assert.deepEqual(singleCalls, [['a_one.pdf', 'Custom Audit Title']]);

    const multiQ = enqueueFiles(createEmptyBatchQueueState(), [f1, f2, f3], true);
    let inFlight = 0;
    let maxInFlight = 0;
    const progressLog: Array<[number, number, string]> = [];
    const multiCalls: Array<[string, string | undefined]> = [];

    const multiRes = await runBatchUploadQueue({
      items: multiQ.items,
      isEn: true,
      singleCustomTitle: 'Should Not Leak',
      onProgress: (p) => {
        if (p) progressLog.push([p.currentIndex, p.totalInRun, p.currentFileName]);
      },
      uploadFile: async (file, title) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        multiCalls.push([file.name, title]);
        inFlight -= 1;
      },
    });

    assert.equal(maxInFlight, 1, 'Uploads must run sequentially (concurrency = 1)');
    assert.equal(multiRes.succeededCount, 3);
    assert.equal(multiRes.failedCount, 0);
    assert.deepEqual(progressLog, [
      [1, 3, 'a_one.pdf'],
      [2, 3, 'b_two.ogg'],
      [3, 3, 'c_three.webm'],
    ]);
    assert.deepEqual(multiCalls, [
      ['a_one.pdf', 'a one'],
      ['b_two.ogg', 'b two'],
      ['c_three.webm', 'c three'],
    ]);
  });

  it('recovers from partial failure without blocking subsequent files, then retries ONLY failed items', async () => {
    const f1 = makeFile('first.pdf', 1000, 'application/pdf');
    const f2 = makeFile('second.png', 2000, 'image/png');
    const f3 = makeFile('third.md', 3000, 'text/markdown');
    let state = enqueueFiles(createEmptyBatchQueueState(), [f1, f2, f3], false);

    const firstPassCalls: string[] = [];
    const firstResult = await runBatchUploadQueue({
      items: state.items,
      isEn: false,
      onItemStatusChange: (id, patch) => {
        state = updateQueueItem(state, id, patch);
      },
      uploadFile: async (file) => {
        firstPassCalls.push(file.name);
        if (file.name === 'second.png') throw new Error('网络超时，请重试');
      },
    });

    assert.deepEqual(firstPassCalls, ['first.pdf', 'second.png', 'third.md']);
    assert.equal(firstResult.succeededCount, 2);
    assert.equal(firstResult.failedCount, 1);
    assert.equal(state.items[0]!.status, 'succeeded');
    assert.equal(state.items[1]!.status, 'failed');
    assert.equal(state.items[1]!.error, '网络超时，请重试');
    assert.equal(state.items[2]!.status, 'succeeded');
    assert.equal(summarizeBatchQueue(state).allSucceeded, false);

    // Retry failed only
    state = resetFailedItemsToPending(state);
    const retryCalls: string[] = [];
    const retryResult = await runBatchUploadQueue({
      items: state.items,
      isEn: false,
      onItemStatusChange: (id, patch) => {
        state = updateQueueItem(state, id, patch);
      },
      uploadFile: async (file) => {
        retryCalls.push(file.name);
      },
    });

    assert.deepEqual(retryCalls, ['second.png']);
    assert.equal(retryResult.succeededCount, 1);
    assert.equal(retryResult.failedCount, 0);
    assert.equal(summarizeBatchQueue(state).allSucceeded, true);
  });

  it('halts cleanly on 428 MODEL_NOT_CONFIGURED and preserves interrupted + remaining pending items', async () => {
    const f1 = makeFile('one.pdf', 1000, 'application/pdf');
    const f2 = makeFile('two.pdf', 1000, 'application/pdf');
    const f3 = makeFile('three.pdf', 1000, 'application/pdf');
    let state = enqueueFiles(createEmptyBatchQueueState(), [f1, f2, f3], true);

    const called: string[] = [];
    const result = await runBatchUploadQueue({
      items: state.items,
      isEn: true,
      onItemStatusChange: (id, patch) => {
        state = updateQueueItem(state, id, patch);
      },
      uploadFile: async (file) => {
        called.push(file.name);
        if (file.name === 'two.pdf') {
          throw new ModelNotConfiguredApiError({
            errorCode: 'MODEL_NOT_CONFIGURED',
            message: 'Model slot not bound',
            requiredSlot: 'multimodal_ingest',
          });
        }
      },
    });

    assert.deepEqual(called, ['one.pdf', 'two.pdf']);
    assert.equal(result.stoppedByModelNotConfigured, true);
    assert.equal(result.modelNotConfiguredInfo?.requiredSlot, 'multimodal_ingest');
    assert.equal(result.succeededCount, 1);
    assert.equal(result.failedCount, 0);
    assert.equal(result.skippedCount, 2);
    assert.equal(state.items[0]!.status, 'succeeded');
    assert.equal(state.items[1]!.status, 'pending');
    assert.equal(state.items[2]!.status, 'pending');
  });
});

describe('Batch Drag-and-Drop Import — UI markup, overlay & App wiring', () => {
  it('renders AddSourceModal multi-file upload controls, single primary CTA, and clean editorial tokens in ZH and EN', () => {
    for (const locale of ['zh', 'en'] as const) {
      const html = renderWithProviders(
        React.createElement(AddSourceModal, {
          open: true,
          existingSources: INITIAL_SOURCES,
          isCase04Seed: true,
          initialTab: 'upload',
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
        }),
        locale,
      );

      assert.match(html, /data-testid="upload-source-file-input"[^>]*multiple=""/);
      assert.match(html, /accept="\.pdf,\.mp3,\.wav,\.m4a,\.ogg,\.jpg,\.jpeg,\.png,\.webp,\.mp4,\.mov,\.webm,\.txt,\.md"/);
      assert.match(html, /data-testid="upload-dropzone"/);
      assert.match(html, /data-testid="upload-source-submit"/);
      assert.match(html, /data-testid="local-parser-zero-key-badge"/);
      assert.match(html, /50 MB/);
      // Exactly 1 solid bg-[var(--accent)] primary CTA button inside the upload tab
      const solidAccentButtons = html.match(/<button[^>]*bg-\[var\(--accent\)\][^>]*>/g) ?? [];
      assert.equal(solidAccentButtons.length, 1, `Expected 1 solid cobalt CTA in ${locale}, got ${solidAccentButtons.length}`);
      assertCleanEditorialMarkup(html, `AddSourceModal(${locale})`);
    }
  });

  it('renders SourcesStage drop overlay with cobalt editorial styling and detects file drags accurately', () => {
    assert.equal(hasDraggedFiles({ types: ['Files'] }), true);
    assert.equal(hasDraggedFiles({ types: ['text/plain', 'Files'] }), true);
    assert.equal(hasDraggedFiles({ types: ['text/plain'] }), false);
    assert.equal(hasDraggedFiles(null), false);

    for (const isEn of [false, true]) {
      const overlayHtml = renderWithProviders(React.createElement(SourcesStageDropOverlay, { isEn }), isEn ? 'en' : 'zh');
      assert.match(overlayHtml, /data-testid="sources-stage-drop-overlay"/);
      assert.match(overlayHtml, /border-\[var\(--accent\)\]/);
      assert.match(overlayHtml, /bg-\[var\(--accent-tint\)\]/);
      assert.match(overlayHtml, /rounded-\[8px\]/);
      assert.match(overlayHtml, isEn ? /Stage 01 excerpts only/ : /仅提取阶段 01 摘录/);
      assert.match(overlayHtml, /OGG/);
      assert.match(overlayHtml, /WEBM/);
      assertCleanEditorialMarkup(overlayHtml, `SourcesStageDropOverlay(${isEn ? 'en' : 'zh'})`);
    }

    const stageHtml = renderWithProviders(
      React.createElement(SourcesStage, {
        sources: INITIAL_SOURCES,
        slices: INITIAL_SLICES,
        highlightedSliceId: null,
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
        onDropFiles: noop,
      }),
      'zh',
    );
    assert.match(stageHtml, /data-testid="data-curation-tab"/);
  });

  it('wires SourcesStage drag-drop into AddSourceModal with keepModalOpen and Stage 01 isolation in App.tsx', () => {
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    assert.match(appSrc, /handleDropFilesOnSourcesStage/);
    assert.match(appSrc, /onDropFiles=\{handleDropFilesOnSourcesStage\}/);
    assert.match(appSrc, /initialFiles=\{pendingDroppedFiles\}/);
    assert.match(appSrc, /autoStartUpload=\{Boolean\(pendingDroppedFiles\?\.length\)\}/);
    assert.match(appSrc, /keepModalOpen/);

    const stageSrc = fs.readFileSync(path.resolve('src/components/SourcesStage.tsx'), 'utf8');
    assert.match(stageSrc, /dragDepthRef/);
    assert.match(stageSrc, /hasDraggedFiles/);

    const modalSrc = fs.readFileSync(path.resolve('src/components/AddSourceModal.tsx'), 'utf8');
    assert.ok(
      (modalSrc.match(/placeholder:text-\[var\(--ink-placeholder\)\] placeholder:opacity-100/g) ?? []).length >= 3,
      'Must preserve placeholder opacity/color tokens on all 3 text inputs',
    );
    assert.doesNotMatch(modalSrc, /backdrop-blur|backdrop-filter|\bfont-mono\b/);
  });
});
