import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React, { act } from 'react';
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
import { AddSourceModal, type AddSourceModalProps } from '../AddSourceModal';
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

// --- Lightweight Standards-Compliant DOM Harness for React 19 createRoot + act ---

class TestDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: unknown = null;
  currentTarget: unknown = null;
  key?: string;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; key?: string }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
    this.key = init?.key;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {}
  stopImmediatePropagation() {}
}

class TestDomNode {
  nodeType: number;
  childNodes: TestDomNode[] = [];
  parentNode: TestDomNode | null = null;
  ownerDocument: TestDomDocument;
  private listeners = new Map<string, Array<{ fn: (e: TestDomEvent) => void; capture: boolean }>>();

  constructor(nodeType: number, doc: TestDomDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get nodeName(): string {
    return '#node';
  }
  get firstChild(): TestDomNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TestDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): TestDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): TestDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: TestDomNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(other: TestDomNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child: TestDomNode): TestDomNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: TestDomNode, ref: TestDomNode | null): TestDomNode {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.insertBefore(c, ref);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) this.childNodes.push(child);
    else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
    }
    return child;
  }
  removeChild(child: TestDomNode): TestDomNode {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(type: string, fn: (e: TestDomEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: TestDomEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((l) => l.fn !== fn || l.capture !== capture),
    );
  }
  dispatchEvent(ev: TestDomEvent): boolean {
    ev.target = this;
    const chain: TestDomNode[] = [];
    let cur: TestDomNode | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    if (this.ownerDocument && chain[chain.length - 1] !== this.ownerDocument) {
      chain.push(this.ownerDocument);
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      ev.currentTarget = chain[i];
      for (const l of [...(chain[i]!.listeners.get(ev.type) ?? [])]) {
        if (l.capture) l.fn.call(chain[i], ev);
      }
    }
    if (ev.bubbles) {
      for (let i = 0; i < chain.length; i += 1) {
        ev.currentTarget = chain[i];
        for (const l of [...(chain[i]!.listeners.get(ev.type) ?? [])]) {
          if (!l.capture) l.fn.call(chain[i], ev);
        }
      }
    } else {
      ev.currentTarget = this;
      for (const l of [...(this.listeners.get(ev.type) ?? [])]) {
        if (!l.capture) l.fn.call(this, ev);
      }
    }
    return !ev.defaultPrevented;
  }
}

class TestDomText extends TestDomNode {
  data: string;
  constructor(data: string, doc: TestDomDocument) {
    super(3, doc);
    this.data = String(data);
  }
  override get nodeName(): string {
    return '#text';
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

class TestDomComment extends TestDomNode {
  data: string;
  constructor(data: string, doc: TestDomDocument) {
    super(8, doc);
    this.data = String(data);
  }
  override get nodeName(): string {
    return '#comment';
  }
}

function matchesSimpleSelector(el: TestDomElement, sel: string): boolean {
  let rem = sel.trim();
  let tagReq: string | null = null;
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rem);
  if (tagMatch) {
    tagReq = tagMatch[0].toLowerCase();
    rem = rem.slice(tagMatch[0].length);
  }
  if (tagReq && el.tagName.toLowerCase() !== tagReq) return false;
  while (rem.length > 0) {
    if (rem.startsWith('#')) {
      const m = /^#([^\s\[#.]+)/.exec(rem);
      if (!m || el.getAttribute('id') !== m[1]) return false;
      rem = rem.slice(m[0].length);
    } else if (rem.startsWith('[')) {
      const m = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]/.exec(rem);
      if (!m || el.getAttribute(m[1]!) !== m[2]) return false;
      rem = rem.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

class TestDomElement extends TestDomNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  disabled = false;
  inert = false;
  type = '';
  name = '';
  _value = '';
  _checked = false;
  private classes = new Set<string>();
  classList = {
    add: (...tokens: string[]) => {
      for (const t of tokens) this.classes.add(t);
    },
    remove: (...tokens: string[]) => {
      for (const t of tokens) this.classes.delete(t);
    },
    toggle: (token: string, force?: boolean) => {
      const next = force !== undefined ? Boolean(force) : !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
    contains: (token: string) => this.classes.has(token),
  };

  constructor(tag: string, doc: TestDomDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
  }
  override get nodeName(): string {
    return this.tagName;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'disabled') this.disabled = true;
    if (k === 'inert') this.inert = true;
    if (k === 'type') this.type = String(v);
    if (k === 'name') this.name = String(v);
    if (k === 'value') this._value = String(v);
    if (k === 'class') this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'inert') this.inert = false;
    if (k === 'class') this.classes.clear();
  }
  getAttribute(k: string): string | null {
    if (k === 'disabled') return this.disabled ? '' : null;
    if (k === 'inert') return this.inert ? '' : null;
    if (k === 'type' && this.type) return this.type;
    if (k === 'name' && this.name) return this.name;
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.getAttribute(k) !== null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c as { textContent?: string }).textContent ?? '').join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '' && v != null) this.appendChild(new TestDomText(String(v), this.ownerDocument));
  }
  querySelectorAll(sel: string): TestDomElement[] {
    const out: TestDomElement[] = [];
    const walk = (n: TestDomNode) => {
      for (const c of n.childNodes) {
        if (c instanceof TestDomElement) {
          if (matchesSimpleSelector(c, sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): TestDomElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  click() {
    this.dispatchEvent(new TestDomEvent('click', { bubbles: true, cancelable: true }));
  }
  scrollIntoView() {}
  getContext() {
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 };
  }
}

class TestDomInputElement extends TestDomElement {
  files: ReadonlyArray<File> | null = null;
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
  }
  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }
}

class TestDomIFrameElement extends TestDomElement {}

class TestDomDocument extends TestDomNode {
  documentElement: TestDomElement;
  body: TestDomElement;
  head: TestDomElement;
  title = '';
  activeElement: unknown = null;
  defaultView: unknown = null;
  HTMLIFrameElement = TestDomIFrameElement;
  oninput = null;

  constructor() {
    super(9, null as unknown as TestDomDocument);
    this.ownerDocument = this;
    this.documentElement = new TestDomElement('html', this);
    this.head = new TestDomElement('head', this);
    this.body = new TestDomElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.childNodes.push(this.documentElement);
  }
  override get nodeName(): string {
    return '#document';
  }
  createElement(tag: string): TestDomElement {
    const lower = tag.toLowerCase();
    return lower === 'input' || lower === 'textarea' || lower === 'select'
      ? new TestDomInputElement(tag, this)
      : new TestDomElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): TestDomElement {
    return new TestDomElement(tag, this);
  }
  createTextNode(t: string): TestDomText {
    return new TestDomText(t, this);
  }
  createComment(t: string): TestDomComment {
    return new TestDomComment(t, this);
  }
  createDocumentFragment(): TestDomNode {
    return new TestDomNode(11, this);
  }
  querySelector(sel: string): TestDomElement | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): TestDomElement[] {
    return this.documentElement.querySelectorAll(sel);
  }
}

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => {
      store.delete(k);
    },
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withAddSourceModalDom(
  fn: (ctx: {
    container: TestDomElement;
    renderModal: (props: AddSourceModalProps, locale?: 'zh' | 'en') => Promise<void>;
    selectFiles: (files: ReadonlyArray<File>) => Promise<void>;
    typeInput: (input: TestDomInputElement, val: string) => Promise<void>;
    clickEl: (el: TestDomElement) => Promise<void>;
    getQueueRows: () => Array<{ fileName: string | null; status: string | null; el: TestDomElement }>;
  }) => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prev = new Map<string, unknown>();
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLIFrameElement',
    'Node',
    'Element',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const k of keys) {
    prev.set(k, Object.prototype.hasOwnProperty.call(g, k) ? g[k] : undefined);
  }

  const doc = new TestDomDocument();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const localStorage = makeMemoryStorage();
  const sessionStorage = makeMemoryStorage();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    location: { search: '', href: 'http://127.0.0.1/', pathname: '/', origin: 'http://127.0.0.1', hash: '' },
    history: { state: null, replaceState: () => {} },
    localStorage,
    sessionStorage,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(cb);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => {
      winListeners.get(type)?.delete(cb);
    },
    dispatchEvent: (ev: TestDomEvent) => {
      for (const cb of [...(winListeners.get(ev.type) ?? [])]) cb(ev);
      return !ev.defaultPrevented;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: (ts: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    HTMLElement: TestDomElement,
    HTMLInputElement: TestDomInputElement,
    HTMLIFrameElement: TestDomIFrameElement,
    Node: TestDomNode,
    Element: TestDomElement,
    Event: TestDomEvent,
    open: () => null,
  };
  doc.defaultView = win;

  Object.assign(g, {
    window: win,
    document: doc,
    HTMLElement: TestDomElement,
    HTMLInputElement: TestDomInputElement,
    HTMLIFrameElement: TestDomIFrameElement,
    Node: TestDomNode,
    Element: TestDomElement,
    Event: TestDomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const { createRoot } = await import('react-dom/client');
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  const findForm = (el: TestDomNode | null): TestDomElement | null => {
    let cur = el?.parentNode ?? null;
    while (cur) {
      if (cur instanceof TestDomElement && cur.tagName === 'FORM') return cur;
      cur = cur.parentNode;
    }
    return null;
  };

  const renderModal = async (props: AddSourceModalProps, locale: 'zh' | 'en' = 'zh') => {
    await act(async () => {
      root.render(
        React.createElement(ThemeProvider, {
          initialMode: 'light',
          initialSystemDark: false,
          children: React.createElement(LocaleProvider, {
            locale,
            setLocale: noop,
            children: React.createElement(AddSourceModal, props),
          }),
        }),
      );
    });
  };

  const selectFiles = async (files: ReadonlyArray<File>) => {
    const fileInput = container.querySelector('[data-testid="upload-source-file-input"]');
    assert.ok(fileInput instanceof TestDomInputElement, 'Expected file input in DOM');
    await act(async () => {
      fileInput.files = files;
      fileInput.dispatchEvent(new TestDomEvent('change', { bubbles: true }));
    });
  };

  const typeInput = async (input: TestDomInputElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(TestDomInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, val);
      input.dispatchEvent(new TestDomEvent('input', { bubbles: true }));
    });
  };

  const clickEl = async (el: TestDomElement) => {
    assert.equal(el.disabled, false, 'Clicked control must not be disabled');
    await act(async () => {
      const ev = new TestDomEvent('click', { bubbles: true, cancelable: true });
      const notPrevented = el.dispatchEvent(ev);
      if (notPrevented && el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit') {
        const form = findForm(el);
        form?.dispatchEvent(new TestDomEvent('submit', { bubbles: true, cancelable: true }));
      }
    });
  };

  const getQueueRows = () =>
    container.querySelectorAll('[data-testid="batch-queue-item"]').map((el) => ({
      fileName: el.getAttribute('data-file-name'),
      status: el.getAttribute('data-status'),
      el,
    }));

  try {
    await fn({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows });
  } finally {
    await act(async () => {
      root.unmount();
    });
    for (const k of keys) {
      const orig = prev.get(k);
      if (orig === undefined) delete g[k];
      else g[k] = orig;
    }
  }
}

describe('Batch Drag-and-Drop Import — R2 P1 fixes (real React 19 act + DOM)', () => {
  it('P1 #1 (unit): runBatchUploadQueue skips removed/non-pending live items and respects targetItemIds', async () => {
    const a = makeFile('A.pdf', 1000, 'application/pdf');
    const b = makeFile('B.pdf', 1000, 'application/pdf');
    const c = makeFile('C.pdf', 1000, 'application/pdf');
    let state = enqueueFiles(createEmptyBatchQueueState(), [a, b, c], true);
    const idB = state.items[1]!.id;
    const idC = state.items[2]!.id;

    const uploaded: string[] = [];
    const res = await runBatchUploadQueue({
      items: state.items,
      isEn: true,
      targetItemIds: new Set([state.items[0]!.id, idB]),
      getCurrentItems: () => state.items,
      onItemStatusChange: (id, patch) => {
        state = updateQueueItem(state, id, patch);
      },
      uploadFile: async (file) => {
        uploaded.push(file.name);
        if (file.name === 'A.pdf') {
          state = removeQueueItem(state, idB);
        }
      },
    });

    assert.deepEqual(uploaded, ['A.pdf']);
    assert.equal(res.succeededCount, 1);
    assert.equal(res.skippedCount, 1);
    assert.equal(state.items.find((it) => it.id === idC)?.status, 'pending');
  });

  it('P1 #1 (DOM): removing pending B.pdf while A.pdf is uploading never sends B.pdf and closes cleanly', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, clickEl, getQueueRows }) => {
      const deferredA = createDeferred<void>();
      const uploaded: string[] = [];
      let closeCount = 0;

      await renderModal({
        open: true,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { closeCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file) => {
          uploaded.push(file.name);
          if (file.name === 'A.pdf') await deferredA.promise;
        },
      });

      await selectFiles([
        makeFile('A.pdf', 1200, 'application/pdf', 1),
        makeFile('B.pdf', 1200, 'application/pdf', 2),
      ]);
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'pending'],
        ['B.pdf', 'pending'],
      ]);

      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      assert.deepEqual(uploaded, ['A.pdf']);
      const rowB = getQueueRows().find((r) => r.fileName === 'B.pdf');
      assert.ok(rowB, 'B.pdf should still be queued while A.pdf uploads');
      const removeB = rowB.el.querySelector('[data-testid="batch-queue-remove-item"]');
      assert.ok(removeB);
      await clickEl(removeB);

      assert.deepEqual(getQueueRows().map((r) => r.fileName), ['A.pdf']);

      await act(async () => {
        deferredA.resolve();
      });

      assert.deepEqual(uploaded, ['A.pdf'], 'Removed B.pdf must NEVER be uploaded');
      assert.equal(closeCount, 1, 'Modal should close cleanly once remaining A.pdf succeeds');
    });
  });

  it('P1 #1 (DOM): removing B.pdf and appending C.pdf during A.pdf upload leaves C.pdf pending and modal open', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, clickEl, getQueueRows }) => {
      const deferredA = createDeferred<void>();
      const uploaded: string[] = [];
      let closeCount = 0;

      await renderModal({
        open: true,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { closeCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file) => {
          uploaded.push(file.name);
          if (file.name === 'A.pdf') await deferredA.promise;
        },
      });

      await selectFiles([
        makeFile('A.pdf', 1200, 'application/pdf', 1),
        makeFile('B.pdf', 1200, 'application/pdf', 2),
      ]);
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      const removeB = getQueueRows().find((r) => r.fileName === 'B.pdf')?.el.querySelector('[data-testid="batch-queue-remove-item"]');
      assert.ok(removeB);
      await clickEl(removeB);

      // Append C.pdf while A.pdf is still uploading
      await selectFiles([makeFile('C.pdf', 1200, 'application/pdf', 3)]);
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'uploading'],
        ['C.pdf', 'pending'],
      ]);

      await act(async () => {
        deferredA.resolve();
      });

      assert.deepEqual(uploaded, ['A.pdf']);
      assert.equal(closeCount, 0, 'Modal must stay open while unconfirmed C.pdf remains pending');
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'succeeded'],
        ['C.pdf', 'pending'],
      ]);
    });
  });

  it('P1 #2 (DOM): single-item retry on B.pdf does NOT submit newly appended unconfirmed C.pdf', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, clickEl, getQueueRows }) => {
      const uploaded: string[] = [];
      let failB = true;
      let closeCount = 0;

      await renderModal({
        open: true,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { closeCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file) => {
          uploaded.push(file.name);
          if (file.name === 'B.pdf' && failB) throw new Error('Transient B failure');
        },
      });

      await selectFiles([
        makeFile('A.pdf', 1000, 'application/pdf', 1),
        makeFile('B.pdf', 1000, 'application/pdf', 2),
      ]);
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf']);
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'succeeded'],
        ['B.pdf', 'failed'],
      ]);

      // Append unconfirmed C.pdf before clicking retry on B.pdf
      await selectFiles([makeFile('C.pdf', 1000, 'application/pdf', 3)]);
      failB = false;

      const retryB = getQueueRows().find((r) => r.fileName === 'B.pdf')?.el.querySelector('[data-testid="batch-queue-retry-item"]');
      assert.ok(retryB);
      await clickEl(retryB);

      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf', 'B.pdf'], 'Retry must ONLY upload B.pdf');
      assert.equal(closeCount, 0, 'Modal must stay open with C.pdf still pending');
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'succeeded'],
        ['B.pdf', 'succeeded'],
        ['C.pdf', 'pending'],
      ]);
    });
  });

  it('P1 #2 (DOM): Retry-failed button retries ONLY failed B.pdf & D.pdf, never pending C.pdf', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, clickEl, getQueueRows }) => {
      const uploaded: string[] = [];
      let failOnce = true;
      let closeCount = 0;

      await renderModal({
        open: true,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { closeCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file) => {
          uploaded.push(file.name);
          if ((file.name === 'B.pdf' || file.name === 'D.pdf') && failOnce) {
            throw new Error(`Failed ${file.name}`);
          }
        },
      });

      await selectFiles([
        makeFile('A.pdf', 1000, 'application/pdf', 1),
        makeFile('B.pdf', 1000, 'application/pdf', 2),
        makeFile('D.pdf', 1000, 'application/pdf', 4),
      ]);
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      // Append unconfirmed C.pdf
      await selectFiles([makeFile('C.pdf', 1000, 'application/pdf', 3)]);
      failOnce = false;

      const retryAllBtn = container.querySelector('[data-testid="batch-retry-failed-btn"]');
      assert.ok(retryAllBtn);
      await clickEl(retryAllBtn);

      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf', 'D.pdf', 'B.pdf', 'D.pdf']);
      assert.equal(closeCount, 0, 'Modal must stay open with C.pdf still pending');
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'succeeded'],
        ['B.pdf', 'succeeded'],
        ['D.pdf', 'succeeded'],
        ['C.pdf', 'pending'],
      ]);
    });
  });

  it('P1 #3 (DOM): single-file HTTP 428 preserves A.pdf and Custom title on same project reopen and submits with title', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows }) => {
      const uploadedCalls: Array<[string, string | undefined]> = [];
      let hit428 = true;
      let setupRedirectCount = 0;
      let isOpen = true;

      const makeProps = (open: boolean, projectId = 'proj-1'): AddSourceModalProps => ({
        open,
        projectId,
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { isOpen = false; },
        onRequireModelSetup: () => { setupRedirectCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file, customTitle) => {
          uploadedCalls.push([file.name, customTitle]);
          if (hit428) {
            throw new ModelNotConfiguredApiError({
              errorCode: 'MODEL_NOT_CONFIGURED',
              message: 'Configure model first',
              requiredSlot: 'multimodal_ingest',
            });
          }
        },
      });

      await renderModal(makeProps(isOpen, 'proj-1'));
      await selectFiles([makeFile('A.pdf', 1000, 'application/pdf', 1)]);
      const titleInput = container.querySelector('#upload-src-title');
      assert.ok(titleInput instanceof TestDomInputElement);
      await typeInput(titleInput, 'Custom title');

      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      assert.equal(setupRedirectCount, 1);
      assert.equal(isOpen, false);

      // Simulate App closing modal for setup detour
      await renderModal(makeProps(false, 'proj-1'));
      // Reopen on same project
      isOpen = true;
      hit428 = false;
      await renderModal(makeProps(true, 'proj-1'));

      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [['A.pdf', 'pending']]);
      const reopenedTitle = container.querySelector('#upload-src-title');
      assert.ok(reopenedTitle instanceof TestDomInputElement);
      assert.equal(reopenedTitle.value, 'Custom title', 'Custom title must survive 428 setup redirect');

      const submitAgain = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitAgain);
      await clickEl(submitAgain);

      assert.deepEqual(uploadedCalls, [
        ['A.pdf', 'Custom title'],
        ['A.pdf', 'Custom title'],
      ]);
      assert.equal(isOpen, false);
    });
  });

  it('P1 #3 (DOM): multi-file HTTP 428 preserves [A succeeded, B pending, C pending] and resumes ONLY B & C', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, clickEl, getQueueRows }) => {
      const uploaded: string[] = [];
      let hit428OnB = true;
      let isOpen = true;
      let setupRedirectCount = 0;

      const makeProps = (open: boolean, projectId = 'proj-1'): AddSourceModalProps => ({
        open,
        projectId,
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { isOpen = false; },
        onRequireModelSetup: () => { setupRedirectCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file) => {
          uploaded.push(file.name);
          if (file.name === 'B.pdf' && hit428OnB) {
            throw new ModelNotConfiguredApiError({
              errorCode: 'MODEL_NOT_CONFIGURED',
              message: 'Configure model first',
              requiredSlot: 'multimodal_ingest',
            });
          }
        },
      });

      await renderModal(makeProps(true, 'proj-1'));
      await selectFiles([
        makeFile('A.pdf', 1000, 'application/pdf', 1),
        makeFile('B.pdf', 1000, 'application/pdf', 2),
        makeFile('C.pdf', 1000, 'application/pdf', 3),
      ]);
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      assert.equal(setupRedirectCount, 1);
      assert.equal(isOpen, false);
      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf']);

      // Simulate detour close and reopen on same project
      await renderModal(makeProps(false, 'proj-1'));
      isOpen = true;
      hit428OnB = false;
      await renderModal(makeProps(true, 'proj-1'));

      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'succeeded'],
        ['B.pdf', 'pending'],
        ['C.pdf', 'pending'],
      ]);

      const resumeBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(resumeBtn);
      await clickEl(resumeBtn);

      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf', 'B.pdf', 'C.pdf']);
      assert.equal(isOpen, false);
    });
  });

  it('P1 #3 (DOM): switching projectId isolates draft after 428, and explicit Cancel clears draft on same project', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows }) => {
      let isOpen = true;

      const makeProps = (open: boolean, projectId: string): AddSourceModalProps => ({
        open,
        projectId,
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { isOpen = false; },
        onRequireModelSetup: () => {},
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async () => {
          throw new ModelNotConfiguredApiError({
            errorCode: 'MODEL_NOT_CONFIGURED',
            message: 'Configure model first',
            requiredSlot: 'multimodal_ingest',
          });
        },
      });

      // Trigger 428 on proj-1 with A.pdf + Custom title
      await renderModal(makeProps(true, 'proj-1'));
      await selectFiles([makeFile('A.pdf', 1000, 'application/pdf', 1)]);
      const titleInput = container.querySelector('#upload-src-title');
      assert.ok(titleInput instanceof TestDomInputElement);
      await typeInput(titleInput, 'Proj 1 Title');
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);
      assert.equal(isOpen, false);
      await renderModal(makeProps(false, 'proj-1'));

      // Switching to proj-2 must wipe queue & title cleanly
      isOpen = true;
      await renderModal(makeProps(true, 'proj-2'));
      assert.equal(getQueueRows().length, 0, 'Switching project must clear preserved queue');
      const proj2Title = container.querySelector('#upload-src-title');
      assert.ok(proj2Title instanceof TestDomInputElement);
      assert.equal(proj2Title.value, '', 'Switching project must clear preserved title');

      // Now stage a draft on proj-2, explicitly click Cancel, and reopen proj-2
      await selectFiles([makeFile('X.pdf', 1000, 'application/pdf', 9)]);
      await typeInput(proj2Title, 'Temp Cancel Title');
      assert.equal(getQueueRows().length, 1);

      const cancelBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === '取消' || b.textContent.trim() === 'Cancel');
      assert.ok(cancelBtn, 'Expected Cancel button in footer');
      await clickEl(cancelBtn);
      assert.equal(isOpen, false);
      await renderModal(makeProps(false, 'proj-2'));

      isOpen = true;
      await renderModal(makeProps(true, 'proj-2'));
      assert.equal(getQueueRows().length, 0, 'Explicit Cancel must clear queue');
      const afterCancelTitle = container.querySelector('#upload-src-title');
      assert.ok(afterCancelTitle instanceof TestDomInputElement);
      assert.equal(afterCancelTitle.value, '', 'Explicit Cancel must clear custom title');
    });
  });
});

describe('Batch Drag-and-Drop Import — R3 P1 fixes (428 draft + SourcesStage drop)', () => {
  it('R3 P1 (unit): runBatchUploadQueue prefers per-item customTitle even in multi-file queues', async () => {
    const a = makeFile('A.pdf', 1000, 'application/pdf', 1);
    const b = makeFile('B.pdf', 1000, 'application/pdf', 2);
    let state = enqueueFiles(createEmptyBatchQueueState(), [a, b], true);
    state = updateQueueItem(state, state.items[0]!.id, { customTitle: 'Preserved Custom A' });
    state = updateQueueItem(state, state.items[1]!.id, { customTitle: '   ' });

    const calls: Array<[string, string | undefined]> = [];
    const res = await runBatchUploadQueue({
      items: state.items,
      isEn: true,
      singleCustomTitle: 'Should Not Apply To Multi',
      uploadFile: async (file, title) => {
        calls.push([file.name, title]);
      },
    });

    assert.equal(res.succeededCount, 2);
    assert.deepEqual(calls, [
      ['A.pdf', 'Preserved Custom A'],
      ['B.pdf', 'B'],
    ]);
  });

  it('R3 P1 #1 (DOM): 428 on A.pdf ("Custom title") + SourcesStage drop B.pdf does NOT auto-resend and preserves customTitle on explicit submit', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows }) => {
      const uploadedCalls: Array<[string, string | undefined]> = [];
      let hit428 = true;
      let isOpen = true;
      let consumedCount = 0;

      const makeProps = (
        open: boolean,
        extra?: Partial<AddSourceModalProps>,
      ): AddSourceModalProps => ({
        open,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { isOpen = false; },
        onRequireModelSetup: noop,
        onInitialFilesConsumed: () => { consumedCount += 1; },
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file, customTitle) => {
          uploadedCalls.push([file.name, customTitle]);
          if (hit428) {
            throw new ModelNotConfiguredApiError({
              errorCode: 'MODEL_NOT_CONFIGURED',
              message: 'Configure model first',
              requiredSlot: 'multimodal_ingest',
            });
          }
        },
        ...extra,
      });

      // Step 1: A.pdf + Custom title hits 428 -> detour closes modal preserving draft
      await renderModal(makeProps(true));
      await selectFiles([makeFile('A.pdf', 1000, 'application/pdf', 1)]);
      const titleInput = container.querySelector('#upload-src-title');
      assert.ok(titleInput instanceof TestDomInputElement);
      await typeInput(titleInput, 'Custom title');
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      assert.equal(isOpen, false);
      assert.deepEqual(uploadedCalls, [['A.pdf', 'Custom title']]);
      await renderModal(makeProps(false));

      // Step 2: Simulate SourcesStage drop of B.pdf WITHOUT manual reopen
      isOpen = true;
      hit428 = false;
      await renderModal(
        makeProps(true, {
          initialFiles: [makeFile('B.pdf', 1200, 'application/pdf', 2)],
          autoStartUpload: true,
        }),
      );

      assert.equal(consumedCount, 1);
      assert.deepEqual(
        uploadedCalls,
        [['A.pdf', 'Custom title']],
        'Dropping B.pdf onto an unfinished 428 draft must NOT auto-upload A.pdf or B.pdf',
      );
      const notice = container.querySelector('[data-testid="batch-preserved-draft-notice"]');
      assert.ok(notice, 'Expected preserved draft notice banner');
      assert.match(notice.textContent, /已保留此前未完成的待提取队列/);
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'pending'],
        ['B.pdf', 'pending'],
      ]);
      const rowA = getQueueRows().find((r) => r.fileName === 'A.pdf');
      const hintA = rowA?.el.querySelector('[data-testid="batch-queue-item-custom-title"]');
      assert.ok(hintA, 'Expected preserved custom title hint on A.pdf row');
      assert.match(hintA.textContent, /Custom title/);

      // Step 3: Explicit user submit uploads A.pdf WITH "Custom title" and B.pdf with "B"
      const confirmBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(confirmBtn);
      await clickEl(confirmBtn);

      assert.deepEqual(uploadedCalls, [
        ['A.pdf', 'Custom title'],
        ['A.pdf', 'Custom title'],
        ['B.pdf', 'B'],
      ]);
      assert.equal(isOpen, false);
    });
  });

  it('R3 P1 #2 (DOM): 428 + unconfirmed C.pdf + drop B.pdf keeps [A, C, B] pending with zero auto-uploads and lets user remove C.pdf first', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows }) => {
      const uploadedCalls: Array<[string, string | undefined]> = [];
      let hit428 = true;
      let isOpen = true;

      const makeProps = (
        open: boolean,
        extra?: Partial<AddSourceModalProps>,
      ): AddSourceModalProps => ({
        open,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { isOpen = false; },
        onRequireModelSetup: noop,
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file, customTitle) => {
          uploadedCalls.push([file.name, customTitle]);
          if (hit428) {
            throw new ModelNotConfiguredApiError({
              errorCode: 'MODEL_NOT_CONFIGURED',
              message: 'Configure model first',
              requiredSlot: 'multimodal_ingest',
            });
          }
        },
        ...extra,
      });

      // Hit 428 on A.pdf with Custom title
      await renderModal(makeProps(true));
      await selectFiles([makeFile('A.pdf', 1000, 'application/pdf', 1)]);
      const titleInput = container.querySelector('#upload-src-title');
      assert.ok(titleInput instanceof TestDomInputElement);
      await typeInput(titleInput, 'Custom title');
      const submit1 = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submit1);
      await clickEl(submit1);
      assert.equal(isOpen, false);
      await renderModal(makeProps(false));

      // Reopen, append unconfirmed C.pdf, hit 428 again (both A and C stay pending in draft)
      isOpen = true;
      await renderModal(makeProps(true));
      await selectFiles([makeFile('C.pdf', 1100, 'application/pdf', 3)]);
      const submit2 = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submit2);
      await clickEl(submit2);
      assert.equal(isOpen, false);
      await renderModal(makeProps(false));

      const callsBeforeDrop = uploadedCalls.length;
      assert.equal(callsBeforeDrop, 2);

      // Now drop B.pdf directly onto SourcesStage
      isOpen = true;
      hit428 = false;
      await renderModal(
        makeProps(true, {
          initialFiles: [makeFile('B.pdf', 1200, 'application/pdf', 2)],
          autoStartUpload: true,
        }),
      );

      assert.equal(uploadedCalls.length, callsBeforeDrop, 'Must trigger ZERO auto-uploads when old draft exists');
      assert.ok(container.querySelector('[data-testid="batch-preserved-draft-notice"]'));
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'pending'],
        ['C.pdf', 'pending'],
        ['B.pdf', 'pending'],
      ]);

      // User removes unconfirmed C.pdf before explicitly confirming [A.pdf, B.pdf]
      const removeC = getQueueRows().find((r) => r.fileName === 'C.pdf')?.el.querySelector('[data-testid="batch-queue-remove-item"]');
      assert.ok(removeC);
      await clickEl(removeC);
      assert.deepEqual(getQueueRows().map((r) => r.fileName), ['A.pdf', 'B.pdf']);

      const confirmBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(confirmBtn);
      await clickEl(confirmBtn);

      assert.deepEqual(uploadedCalls.slice(callsBeforeDrop), [
        ['A.pdf', 'Custom title'],
        ['B.pdf', 'B'],
      ]);
      assert.equal(isOpen, false);
    });
  });

  it('R3 P1 #3 (DOM): 428 on A.pdf ("Custom title") + drop ONLY bad.exe shows rejection with zero auto-resend and preserves title', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows }) => {
      const uploadedCalls: Array<[string, string | undefined]> = [];
      let hit428 = true;
      let isOpen = true;

      const makeProps = (
        open: boolean,
        extra?: Partial<AddSourceModalProps>,
      ): AddSourceModalProps => ({
        open,
        projectId: 'proj-1',
        existingSources: [],
        initialTab: 'upload',
        onClose: () => { isOpen = false; },
        onRequireModelSetup: noop,
        onAddPreset: noop,
        onAddCustom: () => null,
        onUploadFile: async (file, customTitle) => {
          uploadedCalls.push([file.name, customTitle]);
          if (hit428) {
            throw new ModelNotConfiguredApiError({
              errorCode: 'MODEL_NOT_CONFIGURED',
              message: 'Configure model first',
              requiredSlot: 'multimodal_ingest',
            });
          }
        },
        ...extra,
      });

      await renderModal(makeProps(true));
      await selectFiles([makeFile('A.pdf', 1000, 'application/pdf', 1)]);
      const titleInput = container.querySelector('#upload-src-title');
      assert.ok(titleInput instanceof TestDomInputElement);
      await typeInput(titleInput, 'Custom title');
      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);
      assert.equal(isOpen, false);
      await renderModal(makeProps(false));

      // Drop only bad.exe onto SourcesStage
      isOpen = true;
      hit428 = false;
      await renderModal(
        makeProps(true, {
          initialFiles: [makeFile('bad.exe', 512, 'application/octet-stream', 9)],
          autoStartUpload: true,
        }),
      );

      assert.deepEqual(uploadedCalls, [['A.pdf', 'Custom title']], 'Dropping only bad.exe must NOT auto-resend A.pdf');
      assert.ok(container.querySelector('[data-testid="batch-preserved-draft-notice"]'));
      const rejected = container.querySelector('[data-testid="batch-rejected-list"]');
      assert.ok(rejected, 'Expected batch-rejected-list showing bad.exe');
      assert.match(rejected.textContent, /bad\.exe/);
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [['A.pdf', 'pending']]);
      const preservedInput = container.querySelector('#upload-src-title');
      assert.ok(preservedInput instanceof TestDomInputElement);
      assert.equal(preservedInput.value, 'Custom title');

      // Explicit submit uploads A.pdf with its Custom title
      const confirmBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(confirmBtn);
      await clickEl(confirmBtn);

      assert.deepEqual(uploadedCalls, [
        ['A.pdf', 'Custom title'],
        ['A.pdf', 'Custom title'],
      ]);
      assert.equal(container.querySelector('[data-testid="batch-preserved-draft-notice"]'), null);
    });
  });

  it('R3 P1 #4 (DOM): clean empty queue still auto-uploads valid drops and shows rejection only for invalid drops', async () => {
    await withAddSourceModalDom(async ({ container, renderModal }) => {
      const uploadedCalls: Array<[string, string | undefined]> = [];
      let closeCount = 0;

      await renderModal(
        {
          open: true,
          projectId: 'proj-clean',
          existingSources: [],
          initialTab: 'upload',
          initialFiles: [
            makeFile('B1.txt', 200, 'text/plain', 1),
            makeFile('B2.txt', 300, 'text/plain', 2),
          ],
          autoStartUpload: true,
          onClose: () => { closeCount += 1; },
          onAddPreset: noop,
          onAddCustom: () => null,
          onUploadFile: async (file, title) => {
            uploadedCalls.push([file.name, title]);
          },
        },
        'en',
      );

      assert.deepEqual(uploadedCalls, [
        ['B1.txt', 'B1'],
        ['B2.txt', 'B2'],
      ]);
      assert.equal(container.querySelector('[data-testid="batch-preserved-draft-notice"]'), null);
      assert.equal(closeCount, 1, 'Clean direct drop should auto-close after all files succeed');
    });

    await withAddSourceModalDom(async ({ container, renderModal }) => {
      const uploadedCalls: Array<[string, string | undefined]> = [];
      let closeCount = 0;

      await renderModal(
        {
          open: true,
          projectId: 'proj-clean-bad',
          existingSources: [],
          initialTab: 'upload',
          initialFiles: [makeFile('bad.exe', 512, 'application/octet-stream', 5)],
          autoStartUpload: true,
          onClose: () => { closeCount += 1; },
          onAddPreset: noop,
          onAddCustom: () => null,
          onUploadFile: async (file, title) => {
            uploadedCalls.push([file.name, title]);
          },
        },
        'en',
      );

      assert.equal(uploadedCalls.length, 0);
      assert.equal(closeCount, 0);
      assert.equal(container.querySelector('[data-testid="batch-preserved-draft-notice"]'), null);
      const rejected = container.querySelector('[data-testid="batch-rejected-list"]');
      assert.ok(rejected, 'Expected batch-rejected-list for invalid-only drop');
      assert.match(rejected.textContent, /bad\.exe/);
    });
  });

  it('R3 P1 #5 (DOM): trimming a multi-file queue back to 1 item restores its customTitle and clears when untitled', async () => {
    await withAddSourceModalDom(async ({ container, renderModal, selectFiles, typeInput, clickEl, getQueueRows }) => {
      await renderModal(
        {
          open: true,
          projectId: 'proj-trim',
          existingSources: [],
          initialTab: 'upload',
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
        },
        'en',
      );

      await selectFiles([makeFile('A.pdf', 1000, 'application/pdf', 1)]);
      const inputA = container.querySelector('#upload-src-title');
      assert.ok(inputA instanceof TestDomInputElement);
      await typeInput(inputA, 'Field Survey A');

      // Append B.pdf -> switches to multi-file view with quiet Title hint on A.pdf
      await selectFiles([makeFile('B.pdf', 1000, 'application/pdf', 2)]);
      assert.equal(container.querySelector('#upload-src-title'), null);
      const hintA = getQueueRows().find((r) => r.fileName === 'A.pdf')?.el.querySelector('[data-testid="batch-queue-item-custom-title"]');
      assert.ok(hintA);
      assert.match(hintA.textContent, /Title: Field Survey A/);

      // Remove B.pdf -> restores "Field Survey A" into #upload-src-title
      const removeB = getQueueRows().find((r) => r.fileName === 'B.pdf')?.el.querySelector('[data-testid="batch-queue-remove-item"]');
      assert.ok(removeB);
      await clickEl(removeB);
      const restored = container.querySelector('#upload-src-title');
      assert.ok(restored instanceof TestDomInputElement);
      assert.equal(restored.value, 'Field Survey A');

      // Append C.pdf, then remove A.pdf -> remaining C.pdf must NOT inherit A's title
      await selectFiles([makeFile('C.pdf', 1000, 'application/pdf', 3)]);
      const removeA = getQueueRows().find((r) => r.fileName === 'A.pdf')?.el.querySelector('[data-testid="batch-queue-remove-item"]');
      assert.ok(removeA);
      await clickEl(removeA);
      const inputC = container.querySelector('#upload-src-title');
      assert.ok(inputC instanceof TestDomInputElement);
      assert.equal(inputC.value, '');
    });
  });
});
