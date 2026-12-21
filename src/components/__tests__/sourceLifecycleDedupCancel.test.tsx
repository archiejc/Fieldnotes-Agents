import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DuplicateSourceApiError,
  checkDuplicateSource,
  computeFileSha256Hex,
  createApiClient,
  extractDuplicateSourceInfo,
  isDuplicateSourceError,
} from '../../api/client';
import type { CheckDuplicateSourceResponse, DuplicateSourceHttpError, DuplicateSourceInfo, TrashedSourceItem } from '../../domain/apiTypes';
import { INITIAL_SLICES, INITIAL_SOURCES } from '../../domain/data';
import { LocaleProvider } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import { deriveKnowledgeGraph, createInitialStudioState } from '../../domain/workspace';
import {
  createEmptyBatchQueueState,
  enqueueFiles,
  removeQueueItem,
  runBatchUploadQueue,
  summarizeBatchQueue,
  updateQueueItem,
} from '../../lib/batchUploadQueue';
import { AddSourceModal, type AddSourceModalProps } from '../AddSourceModal';
import { AgentRail } from '../AgentRail';
import { EvidenceLocker } from '../EvidenceLocker';
import { SourcesStage } from '../SourcesStage';

const noop = () => {};

function makeFile(name: string, size: number, type = 'application/pdf', lastModified = 1700000000000, tag?: string): File {
  const f = { name, size, type, lastModified, __tag: tag } as unknown as File;
  return f;
}

function makeDupError(info: DuplicateSourceInfo, sha = 'abc123def456'): DuplicateSourceApiError {
  const payload: DuplicateSourceHttpError = {
    errorCode: 'DUPLICATE_SOURCE',
    code: 'DUPLICATE_SOURCE',
    message: `Duplicate source "${info.title}" already exists.`,
    error: `Duplicate source "${info.title}" already exists.`,
    contentSha256: sha,
    existingSource: info,
    existingSourceId: info.id,
    existingTitle: info.title,
    existingSliceCount: info.sliceCount,
  };
  return new DuplicateSourceApiError(payload, 409);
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
  const pillMatches = html.match(/<(?:button|input|select|textarea|div|section|article|aside)[^>]*rounded-full[^>]*>/g) ?? [];
  assert.equal(pillMatches.length, 0, `${label}: unexpected rounded-full container/control: ${pillMatches.join(', ')}`);
  // Check for banned violet/purple hex colors
  const violetHexRe = /#(?:7c3aed|8b5cf6|6d28d9|a855f7|9333ea|6366f1|4f46e5|c084fc|d8b4fe|a78bfa|5b21b6|7e22ce|581c87|3b0764|ec4899)/i;
  assert.doesNotMatch(html, violetHexRe, `${label}: must not contain violet/purple hex colors`);
}

// --- Minimal DOM Harness for React 19 createRoot + act ---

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
  get nodeName(): string { return '#node'; }
  get firstChild(): TestDomNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): TestDomNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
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
  appendChild(child: TestDomNode): TestDomNode { return this.insertBefore(child, null); }
  insertBefore(child: TestDomNode, ref: TestDomNode | null): TestDomNode {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.insertBefore(c, ref);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) this.childNodes.push(child);
    else {
      const idx = this.parentNode ? this.childNodes.indexOf(ref) : this.childNodes.indexOf(ref);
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
    this.listeners.set(type, list.filter((l) => l.fn !== fn || l.capture !== capture));
  }
  dispatchEvent(ev: TestDomEvent): boolean {
    ev.target = this;
    const chain: TestDomNode[] = [];
    let cur: TestDomNode | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    if (this.ownerDocument && chain[chain.length - 1] !== this.ownerDocument) chain.push(this.ownerDocument);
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
  constructor(data: string, doc: TestDomDocument) { super(3, doc); this.data = String(data); }
  override get nodeName(): string { return '#text'; }
  get nodeValue(): string { return this.data; }
  set nodeValue(v: string) { this.data = String(v); }
  get textContent(): string { return this.data; }
  set textContent(v: string) { this.data = String(v); }
}

class TestDomComment extends TestDomNode {
  data: string;
  constructor(data: string, doc: TestDomDocument) { super(8, doc); this.data = String(data); }
  override get nodeName(): string { return '#comment'; }
}

function matchesSimpleSelector(el: TestDomElement, sel: string): boolean {
  let rem = sel.trim();
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rem);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }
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
    add: (...t: string[]) => t.forEach((x) => this.classes.add(x)),
    remove: (...t: string[]) => t.forEach((x) => this.classes.delete(x)),
    toggle: (t: string, f?: boolean) => {
      const next = f !== undefined ? Boolean(f) : !this.classes.has(t);
      if (next) this.classes.add(t); else this.classes.delete(t);
      return next;
    },
    contains: (t: string) => this.classes.has(t),
  };
  constructor(tag: string, doc: TestDomDocument) { super(1, doc); this.tagName = tag.toUpperCase(); }
  override get nodeName(): string { return this.tagName; }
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
  hasAttribute(k: string): boolean { return this.getAttribute(k) !== null; }
  get textContent(): string { return this.childNodes.map((c) => (c as { textContent?: string }).textContent ?? '').join(''); }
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
  querySelector(sel: string): TestDomElement | null { return this.querySelectorAll(sel)[0] ?? null; }
  focus() { this.ownerDocument.activeElement = this; }
  click() { this.dispatchEvent(new TestDomEvent('click', { bubbles: true, cancelable: true })); }
  scrollIntoView() {}
  getContext() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 }; }
}

class TestDomInputElement extends TestDomElement {
  files: ReadonlyArray<File> | null = null;
  get value(): string { return this._value; }
  set value(v: string) { this._value = String(v ?? ''); }
  get checked(): boolean { return this._checked; }
  set checked(v: boolean) { this._checked = Boolean(v); }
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
  override get nodeName(): string { return '#document'; }
  createElement(tag: string): TestDomElement {
    const lower = tag.toLowerCase();
    return lower === 'input' || lower === 'textarea' || lower === 'select'
      ? new TestDomInputElement(tag, this)
      : new TestDomElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): TestDomElement { return new TestDomElement(tag, this); }
  createTextNode(t: string): TestDomText { return new TestDomText(t, this); }
  createComment(t: string): TestDomComment { return new TestDomComment(t, this); }
  createDocumentFragment(): TestDomNode { return new TestDomNode(11, this); }
  querySelector(sel: string): TestDomElement | null { return this.documentElement.querySelector(sel); }
  querySelectorAll(sel: string): TestDomElement[] { return this.documentElement.querySelectorAll(sel); }
}

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => { store.delete(k); },
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
  };
}

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function withDom(
  fn: (ctx: {
    container: TestDomElement;
    render: (el: React.ReactElement, locale?: 'zh' | 'en') => Promise<void>;
    selectFiles: (files: ReadonlyArray<File>) => Promise<void>;
    clickEl: (el: TestDomElement) => Promise<void>;
    getQueueRows: () => Array<{ fileName: string | null; status: string | null; el: TestDomElement }>;
  }) => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const keys = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement', 'Node', 'Element', 'Event', 'IS_REACT_ACT_ENVIRONMENT'];
  const prev = new Map(keys.map((k) => [k, Object.prototype.hasOwnProperty.call(g, k) ? g[k] : undefined]));

  const doc = new TestDomDocument();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    location: { search: '', href: 'http://127.0.0.1/', pathname: '/', origin: 'http://127.0.0.1', hash: '' },
    history: { state: null, replaceState: () => {} },
    localStorage: makeMemoryStorage(),
    sessionStorage: makeMemoryStorage(),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(cb);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => { winListeners.get(type)?.delete(cb); },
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
    window: win, document: doc, HTMLElement: TestDomElement, HTMLInputElement: TestDomInputElement,
    HTMLIFrameElement: TestDomIFrameElement, Node: TestDomNode, Element: TestDomElement,
    Event: TestDomEvent, IS_REACT_ACT_ENVIRONMENT: true,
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

  const render = async (el: React.ReactElement, locale: 'zh' | 'en' = 'zh') => {
    await act(async () => {
      root.render(
        React.createElement(ThemeProvider, {
          initialMode: 'light',
          initialSystemDark: false,
          children: React.createElement(LocaleProvider, { locale, setLocale: noop, children: el }),
        }),
      );
    });
  };

  const selectFiles = async (files: ReadonlyArray<File>) => {
    const fileInput = container.querySelector('[data-testid="upload-source-file-input"]');
    assert.ok(fileInput instanceof TestDomInputElement, 'Expected file input');
    await act(async () => {
      fileInput.files = files;
      fileInput.dispatchEvent(new TestDomEvent('change', { bubbles: true }));
    });
  };

  const clickEl = async (el: TestDomElement) => {
    assert.equal(el.disabled, false, 'Clicked button must not be disabled');
    await act(async () => {
      const ev = new TestDomEvent('click', { bubbles: true, cancelable: true });
      const ok = el.dispatchEvent(ev);
      if (ok && el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit') {
        findForm(el)?.dispatchEvent(new TestDomEvent('submit', { bubbles: true, cancelable: true }));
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
    await fn({ container, render, selectFiles, clickEl, getQueueRows });
  } finally {
    await act(async () => { root.unmount(); });
    for (const k of keys) {
      const orig = prev.get(k);
      if (orig === undefined) delete g[k];
      else g[k] = orig;
    }
  }
}

// =========================================================================
// 1. API Client: 409 DUPLICATE_SOURCE + Trash/Delete/Restore endpoints
// =========================================================================
describe('API Client — DuplicateSourceApiError & Source Lifecycle endpoints', () => {
  it('parses 409 DUPLICATE_SOURCE without retrying and exposes helpers', async () => {
    let calls = 0;
    const dupBody: DuplicateSourceHttpError = {
      errorCode: 'DUPLICATE_SOURCE',
      code: 'DUPLICATE_SOURCE',
      message: 'Already exists',
      error: 'Already exists',
      contentSha256: 'sha256-deadbeef',
      existingSource: { id: 'SRC-01', title: 'Audit Log', filename: 'audit.pdf', modality: 'document', sliceCount: 5 },
      existingSourceId: 'SRC-01',
      existingTitle: 'Audit Log',
      existingSliceCount: 5,
    };
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4321',
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify(dupBody), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    let caught: unknown;
    try {
      await client.uploadSourceFile('proj-1', new Blob(['hello'], { type: 'text/plain' }), 'Audit Log');
    } catch (e) {
      caught = e;
    }
    assert.equal(calls, 1, '409 DUPLICATE_SOURCE must never be retried');
    assert.ok(caught instanceof DuplicateSourceApiError);
    assert.equal(isDuplicateSourceError(caught), true);
    assert.equal(caught.contentSha256, 'sha256-deadbeef');
    assert.deepEqual(extractDuplicateSourceInfo(caught), dupBody.existingSource);
  });

  it('appends duplicatePolicy and forwards AbortSignal on uploadSourceFile', async () => {
    let capturedForm: FormData | null = null as FormData | null;
    let capturedSignal: AbortSignal | undefined;
    const ac = new AbortController();
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4321',
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedForm = init?.body instanceof FormData ? init.body : null;
        capturedSignal = init?.signal ?? undefined;
        return new Response(JSON.stringify({ source: INITIAL_SOURCES[0], slices: [], workspace: createInitialStudioState() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    await client.uploadSourceFile(
      'proj-1',
      new Blob(['hello'], { type: 'text/plain' }),
      'New Note',
      { signal: ac.signal, duplicatePolicy: 'replace' },
    );
    assert.ok(capturedForm, 'Expected FormData body');
    assert.equal(capturedForm.get('duplicatePolicy'), 'replace');
    assert.equal(capturedForm.get('title'), 'New Note');
    assert.equal(capturedSignal, ac.signal);
  });

  it('calls exact REST URLs and methods for deleteSource, restoreSource, listTrashedSources, emptySourceTrash', async () => {
    const hits: Array<{ method: string; url: string }> = [];
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4321',
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        hits.push({ method: init?.method ?? 'GET', url: String(url) });
        return new Response(JSON.stringify({ ok: true, sources: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    await client.deleteSource('p/1', 'SRC-01');
    await client.deleteSource('p/1', 'SRC-01', { permanent: true });
    await client.restoreSource('p/1', 'SRC-01');
    await client.listTrashedSources('p/1');
    await client.emptySourceTrash('p/1');

    assert.deepEqual(hits, [
      { method: 'DELETE', url: 'http://127.0.0.1:4321/api/projects/p%2F1/sources/SRC-01' },
      { method: 'DELETE', url: 'http://127.0.0.1:4321/api/projects/p%2F1/sources/SRC-01?permanent=true' },
      { method: 'POST', url: 'http://127.0.0.1:4321/api/projects/p%2F1/sources/SRC-01/restore' },
      { method: 'GET', url: 'http://127.0.0.1:4321/api/projects/p%2F1/sources/trash' },
      { method: 'DELETE', url: 'http://127.0.0.1:4321/api/projects/p%2F1/sources/trash' },
    ]);
  });

  it('checkDuplicateSource sends POST JSON and forwards AbortSignal; default export exists', async () => {
    assert.equal(typeof checkDuplicateSource, 'function');
    let captured: { method?: string; url: string; body?: string; signal?: AbortSignal | null } | null = null;
    const ac = new AbortController();
    const resBody: CheckDuplicateSourceResponse = {
      duplicate: true,
      contentSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      existingSource: { id: 'SRC-7', title: 'Field Note', filename: 'note.md', modality: 'document', sliceCount: 3 },
    };
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:4321',
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        captured = { method: init?.method, url: String(url), body: typeof init?.body === 'string' ? init.body : undefined, signal: init?.signal };
        return new Response(JSON.stringify(resBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const out = await client.checkDuplicateSource('p/1', resBody.contentSha256, { signal: ac.signal });
    assert.deepEqual(out, resBody);
    assert.deepEqual(captured, {
      method: 'POST',
      url: 'http://127.0.0.1:4321/api/projects/p%2F1/sources/check-duplicate',
      body: JSON.stringify({ contentSha256: resBody.contentSha256 }),
      signal: ac.signal,
    });
  });

  it('computeFileSha256Hex computes lowercase SHA-256 hex, propagates aborts before/after arrayBuffer/digest, and returns null without subtle', async () => {
    const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const digest = await computeFileSha256Hex(new Blob([]));
    assert.equal(digest, emptySha);

    const helloHex = await computeFileSha256Hex(new Blob(['hello']));
    assert.equal(helloHex, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');

    // Abort BEFORE arrayBuffer()
    let readCalled = false;
    const preAborted = new AbortController();
    preAborted.abort();
    const fakeBlobPre = {
      arrayBuffer: async () => { readCalled = true; return new ArrayBuffer(0); },
    } as unknown as Blob;
    await assert.rejects(() => computeFileSha256Hex(fakeBlobPre, preAborted.signal), { name: 'AbortError' });
    assert.equal(readCalled, false, 'Must not read file.arrayBuffer() when already aborted');

    // Abort AFTER arrayBuffer()
    const midAc = new AbortController();
    const fakeBlobMid = {
      arrayBuffer: async () => { midAc.abort(); return new ArrayBuffer(4); },
    } as unknown as Blob;
    await assert.rejects(() => computeFileSha256Hex(fakeBlobMid, midAc.signal), { name: 'AbortError' });

    // Abort AFTER crypto.subtle.digest()
    const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const postAc = new AbortController();
    try {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: {
          subtle: {
            digest: async () => {
              postAc.abort();
              return new ArrayBuffer(32);
            },
          },
        },
      });
      await assert.rejects(() => computeFileSha256Hex(new Blob(['abc']), postAc.signal), { name: 'AbortError' });

      // Missing subtle fallback -> null
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
      assert.equal(await computeFileSha256Hex(new Blob(['abc'])), null);
    } finally {
      if (origCryptoDesc) Object.defineProperty(globalThis, 'crypto', origCryptoDesc);
    }
  });
});

// =========================================================================
// 2. enqueueFiles: distinct File refs with identical name/size/lastModified
// =========================================================================
describe('batchUploadQueue — enqueueFiles ref-based dedup & summary', () => {
  it('queues two DISTINCT File objects with identical name, size, and lastModified while deduping same ref', () => {
    let seq = 0;
    const makeId = () => `u-${++seq}`;
    const f1 = makeFile('report.pdf', 2048, 'application/pdf', 1700000000000, 'content-A');
    const f2 = makeFile('report.pdf', 2048, 'application/pdf', 1700000000000, 'content-B');

    let q = createEmptyBatchQueueState();
    q = enqueueFiles(q, [f1, f2], false, makeId);
    assert.equal(q.items.length, 2, 'Two distinct File objects sharing name/size/lastModified MUST both be queued');
    assert.equal(q.items[0]!.file, f1);
    assert.equal(q.items[1]!.file, f2);

    // Re-appending exact same reference f1 is still skipped
    q = enqueueFiles(q, [f1], false, makeId);
    assert.equal(q.items.length, 2, 'Exact same File reference must be deduplicated');
  });

  it('allows removing duplicate, cancelled, skipped, and failed items (only blocks uploading)', () => {
    const f1 = makeFile('a.pdf', 1000);
    const f2 = makeFile('b.pdf', 1000);
    const f3 = makeFile('c.pdf', 1000);
    const f4 = makeFile('d.pdf', 1000);
    const f5 = makeFile('e.pdf', 1000);
    let q = enqueueFiles(createEmptyBatchQueueState(), [f1, f2, f3, f4, f5], true);
    q = updateQueueItem(q, q.items[0]!.id, { status: 'uploading' });
    q = updateQueueItem(q, q.items[1]!.id, { status: 'duplicate' });
    q = updateQueueItem(q, q.items[2]!.id, { status: 'cancelled' });
    q = updateQueueItem(q, q.items[3]!.id, { status: 'skipped' });
    q = updateQueueItem(q, q.items[4]!.id, { status: 'failed' });

    const sum = summarizeBatchQueue(q);
    assert.equal(sum.uploadingCount, 1);
    assert.equal(sum.duplicateCount, 1);
    assert.equal(sum.cancelledCount, 1);
    assert.equal(sum.skippedCount, 1);
    assert.equal(sum.failedCount, 1);
    assert.equal(sum.allSucceeded, false);

    const [idUp, idDup, idCancel, idSkip, idFail] = q.items.map((it) => it.id) as [string, string, string, string, string];
    // uploading cannot be removed
    assert.equal(removeQueueItem(q, idUp).items.length, 5);
    // all non-uploading can be removed
    q = removeQueueItem(q, idDup);
    q = removeQueueItem(q, idCancel);
    q = removeQueueItem(q, idSkip);
    q = removeQueueItem(q, idFail);
    assert.equal(q.items.length, 1);
    assert.equal(q.items[0]!.status, 'uploading');
  });
});

// =========================================================================
// 3. Stop Import (AbortController) & 409 DUPLICATE_SOURCE in Queue + Modal DOM
// =========================================================================
describe('AddSourceModal — Stop Import, live removal & 409 DUPLICATE_SOURCE resolution', () => {
  it('Stop Import mid-upload aborts AbortSignal, stops remaining files, and reports accurate prior/remaining counts', async () => {
    await withDom(async ({ container, render, selectFiles, clickEl, getQueueRows }) => {
      const deferredB = createDeferred<void>();
      let bSignal: AbortSignal | undefined;
      const uploaded: string[] = [];

      await render(
        React.createElement(AddSourceModal, {
          open: true,
          projectId: 'proj-stop',
          existingSources: [],
          initialTab: 'upload',
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
          onUploadFile: async (file, _title, opts) => {
            uploaded.push(file.name);
            if (file.name === 'B.pdf') {
              bSignal = opts?.signal;
              await new Promise<void>((resolve, reject) => {
                opts?.signal?.addEventListener('abort', () => {
                  const err = new Error('Aborted');
                  err.name = 'AbortError';
                  reject(err);
                }, { once: true });
                deferredB.promise.then(resolve, reject);
              });
            }
          },
        }),
        'zh',
      );

      await selectFiles([
        makeFile('A.pdf', 1000, 'application/pdf', 1),
        makeFile('B.pdf', 1000, 'application/pdf', 2),
        makeFile('C.pdf', 1000, 'application/pdf', 3),
        makeFile('D.pdf', 1000, 'application/pdf', 4),
      ]);

      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf']);
      // Remove pending D.pdf mid-run before clicking Stop Import -> remaining must be 2 (B cancelled + C pending), NOT 3!
      const removeD = getQueueRows().find((r) => r.fileName === 'D.pdf')?.el.querySelector('[data-testid="batch-queue-remove-item"]');
      assert.ok(removeD);
      await clickEl(removeD);

      const stopBtn = container.querySelector('[data-testid="batch-stop-import-btn"]');
      assert.ok(stopBtn, 'Expected Stop Import button while uploading');
      assert.equal(stopBtn.parentElement, submitBtn.parentElement, 'Stop replaces Cancel in the upload footer');
      assert.equal(stopBtn.hasAttribute('disabled'), false);
      await clickEl(stopBtn);

      assert.equal(bSignal?.aborted, true, 'AbortSignal must be aborted on Stop Import');
      assert.deepEqual(uploaded, ['A.pdf', 'B.pdf'], 'Remaining C.pdf must never start');

      const banner = container.querySelector('[data-testid="batch-cancelled-summary"]');
      assert.ok(banner, 'Expected cancelled summary banner');
      assert.match(banner.textContent, /已取消导入，剩余 2 份未导入，前 1 份已导入/);

      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['A.pdf', 'succeeded'],
        ['B.pdf', 'cancelled'],
        ['C.pdf', 'pending'],
      ]);
    });
  });

  it('409 DUPLICATE_SOURCE handles Skip, Replace & re-extract, Keep both, and Stop Import while paused', async () => {
    await withDom(async ({ container, render, selectFiles, clickEl, getQueueRows }) => {
      const calls: Array<{ name: string; policy?: string }> = [];

      await render(
        React.createElement(AddSourceModal, {
          open: true,
          projectId: 'proj-dup',
          existingSources: [],
          initialTab: 'upload',
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
          onUploadFile: async (file, _title, opts) => {
            calls.push({ name: file.name, policy: opts?.duplicatePolicy });
            if (!opts?.duplicatePolicy) {
              throw makeDupError({
                id: 'SRC-OLD',
                title: `Existing ${file.name}`,
                filename: file.name,
                modality: 'document',
                sliceCount: 7,
              });
            }
          },
        }),
        'en',
      );

      await selectFiles([
        makeFile('skip_me.pdf', 1000, 'application/pdf', 1),
        makeFile('replace_me.pdf', 1000, 'application/pdf', 2),
        makeFile('keep_both.pdf', 1000, 'application/pdf', 3),
        makeFile('cancel_here.pdf', 1000, 'application/pdf', 4),
      ]);

      const submitBtn = container.querySelector('[data-testid="upload-source-submit"]');
      assert.ok(submitBtn);
      await clickEl(submitBtn);

      // 1) Skip first duplicate
      const card1 = container.querySelector('[data-testid="duplicate-source-conflict"]');
      assert.ok(card1, 'Expected duplicate conflict card for skip_me.pdf');
      assert.equal(container.querySelector('[data-testid="stage01-slicing-progress"]'), null);
      assert.equal(container.querySelector('[data-testid="upload-source-submit"]'), null);
      assert.ok(card1.querySelector('[data-testid="batch-stop-import-btn"]'));
      assert.match(card1.textContent, /Duplicate of "Existing skip_me\.pdf" \(7 excerpts\)/);
      await clickEl(container.querySelector('[data-testid="duplicate-action-skip"]')!);

      // 2) Replace second duplicate
      const card2 = container.querySelector('[data-testid="duplicate-source-conflict"]');
      assert.ok(card2 && card2.textContent.includes('replace_me.pdf'));
      await clickEl(container.querySelector('[data-testid="duplicate-action-replace"]')!);

      // 3) Keep both third duplicate
      const card3 = container.querySelector('[data-testid="duplicate-source-conflict"]');
      assert.ok(card3 && card3.textContent.includes('keep_both.pdf'));
      await clickEl(container.querySelector('[data-testid="duplicate-action-keep-both"]')!);

      // 4) Stop import while paused on fourth duplicate
      const card4 = container.querySelector('[data-testid="duplicate-source-conflict"]');
      assert.ok(card4 && card4.textContent.includes('cancel_here.pdf'));
      await clickEl(container.querySelector('[data-testid="batch-stop-import-btn"]')!);

      assert.deepEqual(calls, [
        { name: 'skip_me.pdf', policy: undefined },
        { name: 'replace_me.pdf', policy: undefined },
        { name: 'replace_me.pdf', policy: 'replace' },
        { name: 'keep_both.pdf', policy: undefined },
        { name: 'keep_both.pdf', policy: 'keep_both' },
        { name: 'cancel_here.pdf', policy: undefined },
      ]);

      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['skip_me.pdf', 'skipped'],
        ['replace_me.pdf', 'succeeded'],
        ['keep_both.pdf', 'succeeded'],
        ['cancel_here.pdf', 'cancelled'],
      ]);
      const banner = container.querySelector('[data-testid="batch-cancelled-summary"]');
      assert.ok(banner);
      assert.match(banner.textContent, /Import cancelled — 1 remaining, 2 already imported/);
    });
  });

  it('ZH cancelled summary explicitly shows 前 0 份已导入 when cancelled on the first file during pre-check', async () => {
    await withDom(async ({ container, render, selectFiles, clickEl, getQueueRows }) => {
      const deferredCheck = createDeferred<DuplicateSourceInfo | null>();
      let checkSignal: AbortSignal | undefined;
      const uploaded: string[] = [];

      await render(
        React.createElement(AddSourceModal, {
          open: true,
          projectId: 'proj-pre-abort',
          existingSources: [],
          initialTab: 'upload',
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
          onCheckDuplicate: async (_file, opts) => {
            checkSignal = opts?.signal;
            return new Promise<DuplicateSourceInfo | null>((resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
              deferredCheck.promise.then(resolve, reject);
            });
          },
          onUploadFile: async (file) => {
            uploaded.push(file.name);
          },
        }),
        'zh',
      );

      await selectFiles([
        makeFile('first.pdf', 1000, 'application/pdf', 1),
        makeFile('second.pdf', 1000, 'application/pdf', 2),
      ]);

      await clickEl(container.querySelector('[data-testid="upload-source-submit"]')!);
      const stopBtn = container.querySelector('[data-testid="batch-stop-import-btn"]');
      assert.ok(stopBtn, 'Stop Import button must appear during pre-upload duplicate check');
      await clickEl(stopBtn);

      assert.equal(checkSignal?.aborted, true, 'AbortSignal must be forwarded to onCheckDuplicate');
      assert.deepEqual(uploaded, [], 'uploadFile must never run after abort during pre-check');

      const banner = container.querySelector('[data-testid="batch-cancelled-summary"]');
      assert.ok(banner, 'Expected cancelled summary banner');
      assert.match(banner.textContent, /已取消导入，剩余 2 份未导入，前 0 份已导入/);

      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['first.pdf', 'cancelled'],
        ['second.pdf', 'pending'],
      ]);
    });
  });

  it('pre-upload onCheckDuplicate resolves Skip / Replace / Keep both in batch with zero 409 upload calls', async () => {
    await withDom(async ({ container, render, selectFiles, clickEl, getQueueRows }) => {
      const uploaded: Array<{ name: string; policy?: string }> = [];
      const checked: string[] = [];

      await render(
        React.createElement(AddSourceModal, {
          open: true,
          projectId: 'proj-precheck',
          existingSources: [],
          initialTab: 'upload',
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
          onCheckDuplicate: async (file) => {
            checked.push(file.name);
            return {
              id: `SRC-${file.name}`,
              title: `Existing ${file.name}`,
              filename: file.name,
              modality: 'document',
              sliceCount: 5,
            };
          },
          onUploadFile: async (file, _title, opts) => {
            uploaded.push({ name: file.name, policy: opts?.duplicatePolicy });
          },
        }),
        'zh',
      );

      await selectFiles([
        makeFile('skip.pdf', 1000, 'application/pdf', 1),
        makeFile('replace.pdf', 1000, 'application/pdf', 2),
        makeFile('keep.pdf', 1000, 'application/pdf', 3),
      ]);

      await clickEl(container.querySelector('[data-testid="upload-source-submit"]')!);

      // 1) Skip -> zero upload calls for skip.pdf
      assert.ok(container.querySelector('[data-testid="duplicate-source-conflict"]')?.textContent.includes('Existing skip.pdf'));
      await clickEl(container.querySelector('[data-testid="duplicate-action-skip"]')!);

      // 2) Replace -> uploadFile called once with duplicatePolicy: 'replace'
      assert.ok(container.querySelector('[data-testid="duplicate-source-conflict"]')?.textContent.includes('Existing replace.pdf'));
      await clickEl(container.querySelector('[data-testid="duplicate-action-replace"]')!);

      // 3) Keep both -> uploadFile called once with duplicatePolicy: 'keep_both'
      assert.ok(container.querySelector('[data-testid="duplicate-source-conflict"]')?.textContent.includes('Existing keep.pdf'));
      await clickEl(container.querySelector('[data-testid="duplicate-action-keep-both"]')!);

      assert.deepEqual(checked, ['skip.pdf', 'replace.pdf', 'keep.pdf']);
      assert.deepEqual(uploaded, [
        { name: 'replace.pdf', policy: 'replace' },
        { name: 'keep.pdf', policy: 'keep_both' },
      ]);
      assert.deepEqual(getQueueRows().map((r) => [r.fileName, r.status]), [
        ['skip.pdf', 'skipped'],
        ['replace.pdf', 'succeeded'],
        ['keep.pdf', 'succeeded'],
      ]);
    });
  });

  it('runBatchUploadQueue unit: single-file pre-check duplicate skips with 0 upload calls and falls back on non-abort error', async () => {
    const f1 = makeFile('single.pdf', 512);
    let q = enqueueFiles(createEmptyBatchQueueState(), [f1], false);
    let uploadCalls = 0;
    const res = await runBatchUploadQueue({
      items: q.items,
      isEn: false,
      checkDuplicate: async () => ({ id: 'SRC-S', title: 'Old Single', filename: 'single.pdf', modality: 'document', sliceCount: 2 }),
      uploadFile: async () => { uploadCalls += 1; },
      onDuplicateConflict: async () => 'skip',
      onItemStatusChange: (id, patch) => { q = updateQueueItem(q, id, patch); },
    });
    assert.equal(uploadCalls, 0);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.duplicateCount, 1);
    assert.equal(q.items[0]!.status, 'skipped');

    // Non-abort error during checkDuplicate falls back to uploadFile seamlessly
    let q2 = enqueueFiles(createEmptyBatchQueueState(), [makeFile('fallback.pdf', 512)], false);
    let uploadCalls2 = 0;
    const res2 = await runBatchUploadQueue({
      items: q2.items,
      isEn: false,
      checkDuplicate: async () => { throw new Error('network hiccup'); },
      uploadFile: async () => { uploadCalls2 += 1; },
      onDuplicateConflict: async () => 'skip',
      onItemStatusChange: (id, patch) => { q2 = updateQueueItem(q2, id, patch); },
    });
    assert.equal(uploadCalls2, 1);
    assert.equal(res2.succeededCount, 1);
    assert.equal(q2.items[0]!.status, 'succeeded');
  });

  it('runBatchUploadQueue unit: handles single-file duplicate conflict with replace policy', async () => {
    const f = makeFile('dup.pdf', 512);
    let q = enqueueFiles(createEmptyBatchQueueState(), [f], true);
    const seenPolicies: Array<string | undefined> = [];
    const res = await runBatchUploadQueue({
      items: q.items,
      isEn: true,
      uploadFile: async (_file, _title, opts) => {
        seenPolicies.push(opts?.duplicatePolicy);
        if (!opts?.duplicatePolicy) {
          throw makeDupError({ id: 'SRC-X', title: 'Old Dup', filename: 'dup.pdf', modality: 'document', sliceCount: 3 });
        }
      },
      onDuplicateConflict: async () => 'replace',
      onItemStatusChange: (id, patch) => { q = updateQueueItem(q, id, patch); },
    });
    assert.deepEqual(seenPolicies, [undefined, 'replace']);
    assert.equal(res.succeededCount, 1);
    assert.equal(res.cancelled, false);
    assert.equal(q.items[0]!.status, 'succeeded');
  });
});

// =========================================================================
// 4. EvidenceLocker, SourcesStage & AgentRail — Delete, Undo & Trash UI
// =========================================================================
describe('Stage 01 Delete, Undo Toast, Trash Panel & AgentRail restore_source', () => {
  const sampleTrash: TrashedSourceItem[] = [
    {
      id: 'SRC-TRASH-1',
      title: 'Deleted Field Log',
      filename: 'deleted_log.pdf',
      modality: 'document',
      deletedAt: '2026-12-21T10:00:00.000Z',
      sliceCount: 4,
      sizeBytes: 12000,
      meta: 'PDF · 2 pages',
      summary: 'Removed earlier',
    },
  ];

  it('EvidenceLocker: inline delete confirm shows exact slice count + undoability, and Trash panel supports restore/perm-delete/empty', async () => {
    const deleted: string[] = [];
    const restored: string[] = [];
    const permDeleted: string[] = [];
    let emptied = 0;

    await withDom(async ({ container, render, clickEl }) => {
      await render(
        React.createElement(EvidenceLocker, {
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          sourceFilterId: 'SRC-01',
          collapsed: false,
          trashedSources: sampleTrash,
          onSelectSourceFilter: noop,
          onToggleCollapsed: noop,
          onDeleteSource: (id) => { deleted.push(id); },
          onRestoreSource: (id) => { restored.push(id); },
          onPermanentDeleteSource: (id) => { permDeleted.push(id); },
          onEmptyTrash: () => { emptied += 1; },
        }),
        'zh',
      );

      // Click delete icon on SRC-01 (has 2 slices in INITIAL_SLICES)
      const delBtn = container.querySelector('[data-testid="delete-source-btn-SRC-01"]');
      assert.ok(delBtn);
      await clickEl(delBtn);

      const confirmBox = container.querySelector('[data-testid="delete-source-confirm-SRC-01"]');
      assert.ok(confirmBox, 'Expected inline delete confirmation');
      assert.match(confirmBox.textContent, /将移除此资料及 2 条摘录，可在回收站随时恢复/);
      assertCleanEditorialMarkup(confirmBox.textContent, 'deleteConfirm');

      await clickEl(container.querySelector('[data-testid="delete-source-confirm-btn-SRC-01"]')!);
      assert.deepEqual(deleted, ['SRC-01']);

      // Open Trash panel
      const trashToggle = container.querySelector('[data-testid="source-trash-toggle"]');
      assert.ok(trashToggle);
      assert.match(trashToggle.textContent, /回收站/);
      assert.match(trashToggle.textContent, /1/);
      await clickEl(trashToggle);

      const trashPanel = container.querySelector('[data-testid="source-trash-panel"]');
      assert.ok(trashPanel);
      assert.match(trashPanel.textContent, /Deleted Field Log/);
      assert.match(trashPanel.textContent, /4 条/);

      // Restore
      await clickEl(container.querySelector('[data-testid="trash-restore-SRC-TRASH-1"]')!);
      assert.deepEqual(restored, ['SRC-TRASH-1']);

      // Permanent delete with confirm
      await clickEl(container.querySelector('[data-testid="trash-permanent-delete-SRC-TRASH-1"]')!);
      assert.ok(container.querySelector('[data-testid="trash-permanent-confirm-SRC-TRASH-1"]'));
      await clickEl(container.querySelector('[data-testid="trash-permanent-confirm-btn-SRC-TRASH-1"]')!);
      assert.deepEqual(permDeleted, ['SRC-TRASH-1']);

      // Empty trash with confirm
      await clickEl(container.querySelector('[data-testid="trash-empty-btn"]')!);
      assert.ok(container.querySelector('[data-testid="trash-empty-confirm"]'));
      await clickEl(container.querySelector('[data-testid="trash-empty-confirm-btn"]')!);
      assert.equal(emptied, 1);
    });
  });

  it('SourcesStage: toolbar delete confirm, Undo banner restore/dismiss, and clean editorial tokens', async () => {
    const deleted: string[] = [];
    const undone: string[] = [];
    let dismissed = 0;

    await withDom(async ({ container, render, clickEl }) => {
      await render(
        React.createElement(SourcesStage, {
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          highlightedSliceId: null,
          sourceFilterId: 'SRC-01',
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
          onDeleteSource: (id) => { deleted.push(id); },
          undoDeleteBanner: {
            sourceId: 'SRC-02',
            title: 'Resident Lin Interview',
            sliceCount: 2,
            orphanNodeCount: 1,
            orphanEdgeCount: 1,
          },
          onUndoDelete: (id) => { undone.push(id); },
          onDismissUndoDelete: () => { dismissed += 1; },
        }),
        'en',
      );

      // Undo banner
      const undoBanner = container.querySelector('[data-testid="source-undo-delete-banner"]');
      assert.ok(undoBanner);
      assert.match(undoBanner.textContent, /Resident Lin Interview/);
      assert.match(undoBanner.textContent, /2 excerpts/);
      await clickEl(container.querySelector('[data-testid="source-undo-delete-btn"]')!);
      assert.deepEqual(undone, ['SRC-02']);
      await clickEl(container.querySelector('[data-testid="source-undo-delete-dismiss"]')!);
      assert.equal(dismissed, 1);

      // Toolbar delete button on selectedSource
      await clickEl(container.querySelector('[data-testid="delete-selected-source-btn"]')!);
      const confirm = container.querySelector('[data-testid="stage-delete-source-confirm"]');
      assert.ok(confirm);
      assert.match(confirm.textContent, /Removes "Municipal_Lighting_Audit_Jun\.pdf"|Removes "市政照明维修日志 PDF"/);
      assert.match(confirm.textContent, /2 excerpts/);
      assert.match(confirm.textContent, /Trash/);
      await clickEl(container.querySelector('[data-testid="stage-delete-source-confirm-btn"]')!);
      assert.deepEqual(deleted, ['SRC-01']);
    });
  });

  it('AgentRail: restore_source action chip is NOT suppressed and triggers exact payload', () => {
    const base = createInitialStudioState();
    const graph = deriveKnowledgeGraph(base, true);
    const html = renderWithProviders(
      React.createElement(AgentRail, {
        projectId: 'proj-1',
        stage: 'sources',
        contextLabel: '01 Sources',
        open: true,
        workingState: null,
        recentPageUpdate: null,
        graph,
        messages: [
          {
            id: 'MSG-99',
            role: 'agent',
            timestamp: '12:00',
            text: 'Removed duplicate source.',
            actions: [
              { id: 'act-restore-1', label: '撤销删除《重复报告》', actionType: 'restore_source', payload: 'SRC-DUP-9' },
            ],
          },
        ],
        onToggleOpen: noop,
        onSendMessage: noop,
        onTriggerAction: noop,
        onTraceGraphItem: noop,
        onTriggerGapAction: noop,
      }),
      'zh',
    );
    assert.match(html, /data-testid="agent-action-restore-source"/);
    assert.match(html, /撤销删除《重复报告》/);
    assertCleanEditorialMarkup(html, 'AgentRail(restore_source)');
  });

  it('AgentRail: parses paired **...** into <strong> and strips stray ** in assistant bubbles, streamingText, and UpdatedBadge while preserving user text', () => {
    const base = createInitialStudioState();
    const graph = deriveKnowledgeGraph(base, true);
    const html = renderWithProviders(
      React.createElement(AgentRail, {
        projectId: 'proj-1',
        stage: 'sources',
        contextLabel: '01 Sources',
        open: true,
        workingState: {
          prompt: 'Follow-up **user** prompt',
          promptPersisted: true,
          steps: ['Analyzing'],
          activeStepIdx: 0,
          streamingText: '正在**流式**输出 **未闭合',
        },
        recentPageUpdate: null,
        graph,
        messages: [
          {
            id: 'MSG-USER',
            role: 'user',
            timestamp: '12:00',
            text: '用户原文保留 **原样**',
          },
          {
            id: 'MSG-AGENT',
            role: 'agent',
            timestamp: '12:01',
            pageUpdate: { stage: 'sources', summary: '已更新 **3** 条摘录' },
            text: '关键结论：**存在冲突**，请重点核查 **未闭合标记',
          },
        ],
        onToggleOpen: noop,
        onSendMessage: noop,
        onTriggerAction: noop,
        onTraceGraphItem: noop,
        onTriggerGapAction: noop,
      }),
      'zh',
    );
    assert.match(html, /<strong[^>]*>存在冲突<\/strong>/);
    assert.match(html, /<strong[^>]*>流式<\/strong>/);
    assert.match(html, /用户原文保留 \*\*原样\*\*/);
    const withoutUserBubble = html.replace(/用户原文保留 \*\*原样\*\*/g, '');
    assert.doesNotMatch(withoutUserBubble, /\*\*/, 'Assistant bubbles, streamingText, and UpdatedBadge must never render literal **');
    assertCleanEditorialMarkup(html, 'AgentRail(boldParsing)');
  });

  it('renders clean editorial markup (zero rounded-full controls, zero backdrop-filter, zero font-mono, zero violet)', () => {
    const modalHtml = renderWithProviders(
      React.createElement(AddSourceModal, {
        open: true,
        existingSources: INITIAL_SOURCES,
        initialTab: 'upload',
        onClose: noop,
        onAddPreset: noop,
        onAddCustom: () => null,
      }),
      'en',
    );
    assertCleanEditorialMarkup(modalHtml, 'AddSourceModal');

    const lockerHtml = renderWithProviders(
      React.createElement(EvidenceLocker, {
        sources: INITIAL_SOURCES,
        slices: INITIAL_SLICES,
        sourceFilterId: 'SRC-01',
        collapsed: false,
        trashedSources: sampleTrash,
        onDeleteSource: noop,
        onRestoreSource: noop,
        onPermanentDeleteSource: noop,
        onEmptyTrash: noop,
        onSelectSourceFilter: noop,
        onToggleCollapsed: noop,
      }),
      'en',
    );
    assertCleanEditorialMarkup(lockerHtml, 'EvidenceLocker');

    const stageHtml = renderWithProviders(
      React.createElement(SourcesStage, {
        sources: INITIAL_SOURCES,
        slices: INITIAL_SLICES,
        highlightedSliceId: null,
        sourceFilterId: 'SRC-01',
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
        onDeleteSource: noop,
        undoDeleteBanner: {
          sourceId: 'SRC-02',
          title: 'Test Source',
          sliceCount: 2,
          orphanNodeCount: 0,
          orphanEdgeCount: 0,
        },
        onUndoDelete: noop,
        onDismissUndoDelete: noop,
      }),
      'en',
    );
    assertCleanEditorialMarkup(stageHtml, 'SourcesStage');

    for (const file of [
      'src/components/AddSourceModal.tsx',
      'src/components/EvidenceLocker.tsx',
      'src/components/SourcesStage.tsx',
    ]) {
      const src = fs.readFileSync(path.resolve(file), 'utf8');
      assert.doesNotMatch(src, /backdrop-blur|backdrop-filter|\bfont-mono\b/, `${file}: banned utility class`);
    }
  });
});
