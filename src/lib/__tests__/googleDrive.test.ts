import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GOOGLE_DRIVE_SCOPES,
  getDriveAuthSnapshot,
  getGoogleDriveAccessToken,
  refreshDriveAuthStatus,
  resetDriveAuthStateForTest,
  setDriveAuthFetchForTest,
} from '../googleDriveAuth';
import {
  buildDriveListQuery,
  buildMultipartDrivePayload,
  escapeDriveQueryLiteral,
  requiresDriveMutationConfirmation,
  resolveDriveImportPlan,
  resetDriveClientForTest,
  setDriveClientFetchForTest,
} from '../googleDriveClient';
import { AddSourceModal } from '../../components/AddSourceModal';
import { GoogleDriveModal } from '../../components/GoogleDriveModal';
import { GoogleDriveSourceTab } from '../../components/GoogleDriveSourceTab';
import {
  DriveAuthWaitingNotice,
  GoogleDriveClientSetupCard,
} from '../../components/GoogleSignInButton';
import { LocaleProvider } from '../../domain/i18n';
import type { ImportProjectRequest, ProjectExportBundle } from '../../domain/apiTypes';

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
      /(?:bg|text|border)-\[#(?:FFFFFF|FAFAFB|F4F5F7|E8EAEE|F0F2F5|111318|5A606D|1A4BE0|2E62E8)\]/i.test(
        src,
      ),
      false,
      `${rel} must use semantic var(--*) theme CSS tokens instead of hardcoded hex surfaces/inks`,
    );
    assert.equal(
      /#(?:1A4BE0|153DB8|2E62E8|4075FF|E3E9FB|ECF0FC|1D4ED8|A6C5FB|F4F7FE|1B3F9E|EEF3FE|D8E5FD|162542|233B6E)\b/i.test(
        src,
      ),
      false,
      `${rel} must have zero legacy cobalt or purple-drifting hexes`,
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
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument) {
        return true;
      }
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
      for (const c of [...child.childNodes]) {
        this.insertBefore(c, ref);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
    } else {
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
  type = '';
  name = '';
  _value = '';
  _checked = false;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;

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
    if (k === 'type') this.type = String(v);
    if (k === 'name') this.name = String(v);
    if (k === 'value') this._value = String(v);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  getAttribute(k: string): string | null {
    if (k === 'disabled') return this.disabled ? '' : null;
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
    if (v !== '' && v != null) {
      this.appendChild(new TestDomText(String(v), this.ownerDocument));
    }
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
}

class TestDomInputElement extends TestDomElement {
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
    return tag.toLowerCase() === 'input'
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

async function withDomEnvironment(
  fn: (ctx: {
    doc: TestDomDocument;
    container: TestDomElement;
    typeInput: (input: TestDomInputElement, val: string) => Promise<void>;
    pressEnterSubmit: (input: TestDomInputElement) => Promise<void>;
    clickEl: (el: TestDomElement) => Promise<void>;
    clickRadio: (radio: TestDomInputElement) => Promise<void>;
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
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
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

  const typeInput = async (input: TestDomInputElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(TestDomInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, val);
      input.dispatchEvent(new TestDomEvent('input', { bubbles: true }));
    });
  };

  const pressEnterSubmit = async (input: TestDomInputElement) => {
    assert.equal(input.disabled, false, 'Search input must not be disabled');
    const form = findForm(input);
    assert.ok(form, 'Input must reside inside a <form>');
    const submitBtn = form.querySelector('button[type="submit"]');
    assert.equal(
      submitBtn?.disabled ?? false,
      false,
      'Submit button must remain enabled so Enter submits immediately',
    );
    await act(async () => {
      const kd = new TestDomEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Enter',
      });
      const notPrevented = input.dispatchEvent(kd);
      if (notPrevented) {
        form.dispatchEvent(
          new TestDomEvent('submit', { bubbles: true, cancelable: true }),
        );
      }
    });
  };

  const clickEl = async (el: TestDomElement) => {
    assert.equal(el.disabled, false, 'Clicked control must not be disabled');
    await act(async () => {
      const ev = new TestDomEvent('click', { bubbles: true, cancelable: true });
      const notPrevented = el.dispatchEvent(ev);
      if (notPrevented && el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit') {
        const form = findForm(el);
        form?.dispatchEvent(
          new TestDomEvent('submit', { bubbles: true, cancelable: true }),
        );
      }
    });
  };

  const clickRadio = async (radio: TestDomInputElement) => {
    assert.equal(radio.disabled, false, 'Radio input must not be disabled');
    const checkedSetter = Object.getOwnPropertyDescriptor(
      TestDomInputElement.prototype,
      'checked',
    )!.set!;
    await act(async () => {
      const name = radio.getAttribute('name');
      if (name) {
        for (const el of container.querySelectorAll('input[type="radio"]')) {
          if (
            el instanceof TestDomInputElement &&
            el !== radio &&
            el.getAttribute('name') === name
          ) {
            checkedSetter.call(el, false);
          }
        }
      }
      checkedSetter.call(radio, true);
      radio.dispatchEvent(new TestDomEvent('click', { bubbles: true, cancelable: true }));
    });
  };

  try {
    await fn({
      doc,
      container,
      typeInput,
      pressEnterSubmit,
      clickEl,
      clickRadio,
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    resetDriveClientForTest();
    resetDriveAuthStateForTest();
    for (const k of keys) {
      const orig = prev.get(k);
      if (orig === undefined) {
        delete g[k];
      } else {
        g[k] = orig;
      }
    }
  }
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDriveJsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('B04 DOM interaction (GoogleDriveModal): slow search stays submittable, Enter with fresh aborts slow, resets pagination cursor, deduplicates identical in-flight query, and discards stale slow result', async () => {
  await withDomEnvironment(async ({ container, typeInput, pressEnterSubmit }) => {
    resetDriveAuthStateForTest();
    resetDriveClientForTest();

    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      if (url === '/api/google-drive/auth/status') {
        return makeDriveJsonRes({
          configured: true,
          connected: true,
          authInProgress: false,
          user: { email: 'lin@fieldnotes.dev', displayName: 'Lin', photoUrl: null },
          scopes: ['https://www.googleapis.com/auth/drive'],
          configSource: 'bundled',
        });
      }
      if (url.startsWith('/api/google-drive/auth/token')) {
        return makeDriveJsonRes({
          accessToken: 'tok-dom-b04-modal',
          expiresAt: Date.now() + 3600_000,
        });
      }
      throw new Error(`Unexpected auth URL: ${url}`);
    });

    await refreshDriveAuthStatus();
    await getGoogleDriveAccessToken();

    const searchCalls: Array<{
      q: string;
      pageToken: string | null;
      signal: AbortSignal | null | undefined;
    }> = [];
    const slowDeferred = makeDeferred<Response>();

    setDriveClientFetchForTest(async (input, init) => {
      const parsed = new URL(String(input));
      const q = parsed.searchParams.get('q') ?? '';
      const pageToken = parsed.searchParams.get('pageToken');
      if (q.includes('name = ')) {
        return makeDriveJsonRes({ files: [] });
      }
      searchCalls.push({ q, pageToken, signal: init?.signal });
      if (q.includes("name contains 'slow'")) {
        return slowDeferred.promise;
      }
      if (q.includes("name contains 'fresh'")) {
        return makeDriveJsonRes({
          files: [
            {
              id: 'fresh-1',
              name: 'Fresh-Notes.md',
              mimeType: 'text/markdown',
            },
          ],
          nextPageToken: null,
        });
      }
      return makeDriveJsonRes({
        nextPageToken: 'page-cursor-2',
        files: [
          {
            id: 'init-1',
            name: 'Initial-Field-Log.pdf',
            mimeType: 'application/pdf',
          },
        ],
      });
    });

    const { createRoot } = await import('react-dom/client');
    const mountDiv = container.ownerDocument.createElement('div');
    container.appendChild(mountDiv);
    const modalRoot = createRoot(mountDiv as unknown as Element);

    try {
      await act(async () => {
        modalRoot.render(
          React.createElement(
            LocaleProvider,
            { locale: 'en', setLocale: () => {} },
            React.createElement(GoogleDriveModal, {
              open: true,
              projectId: 'case-04',
              projectTitle: 'East Alley Audit',
              exportTitle: '',
              exportMarkdown: '',
              onClose: () => {},
              onUploadFile: async () => {},
              onBuildProjectBackupJson: async () => '{}',
            }),
          ),
        );
      });

      assert.ok(mountDiv.textContent.includes('Initial-Field-Log.pdf'));
      assert.ok(
        mountDiv.querySelector('[data-testid="drive-load-more-btn"]'),
        'Expected pagination Load more button from initial page',
      );

      const searchInput = mountDiv.querySelector('#drive-modal-search') as TestDomInputElement;
      const submitBtn = mountDiv.querySelector('button[type="submit"]')!;
      assert.ok(searchInput);
      assert.ok(submitBtn);

      // Submit 'slow' -> stays pending
      await typeInput(searchInput, 'slow');
      await pressEnterSubmit(searchInput);

      const slowCall = searchCalls.find((c) => c.q.includes("name contains 'slow'"));
      assert.ok(slowCall, 'Expected slow search request to be dispatched');
      assert.equal(slowCall.signal?.aborted, false);
      assert.equal(searchInput.disabled, false);
      assert.equal(submitBtn.disabled, false);
      assert.equal(
        mountDiv.querySelector('[data-testid="drive-load-more-btn"]'),
        null,
        'Pagination cursor must reset on new search submit',
      );

      // Submitting identical in-flight query 'slow' must deduplicate without aborting
      const slowCountBeforeDup = searchCalls.filter((c) =>
        c.q.includes("name contains 'slow'"),
      ).length;
      await pressEnterSubmit(searchInput);
      const slowCountAfterDup = searchCalls.filter((c) =>
        c.q.includes("name contains 'slow'"),
      ).length;
      assert.equal(slowCountAfterDup, slowCountBeforeDup);
      assert.equal(slowCall.signal?.aborted, false);

      // While 'slow' is still pending, type 'fresh' and press Enter
      await typeInput(searchInput, 'fresh');
      await pressEnterSubmit(searchInput);

      assert.equal(
        slowCall.signal?.aborted,
        true,
        'Old slow AbortSignal must be aborted when fresh is submitted',
      );
      const freshCall = searchCalls.find((c) => c.q.includes("name contains 'fresh'"));
      assert.ok(freshCall, 'New search request with fresh must be sent immediately');
      assert.equal(freshCall.pageToken, null, 'Pagination cursor must be reset to null');
      assert.ok(mountDiv.textContent.includes('Fresh-Notes.md'));

      // Late resolution of stale 'slow' response must be discarded
      await act(async () => {
        slowDeferred.resolve(
          makeDriveJsonRes({
            files: [
              {
                id: 'stale-slow-1',
                name: 'Stale-Slow-File.pdf',
                mimeType: 'application/pdf',
              },
            ],
            nextPageToken: 'stale-cursor',
          }),
        );
      });

      assert.ok(mountDiv.textContent.includes('Fresh-Notes.md'));
      assert.equal(mountDiv.textContent.includes('Stale-Slow-File.pdf'), false);
      assert.equal(mountDiv.querySelector('[data-testid="drive-load-more-btn"]'), null);
    } finally {
      await act(async () => {
        modalRoot.unmount();
      });
    }
  });
});

test('B04 DOM interaction (GoogleDriveSourceTab): slow search stays submittable, Enter with fresh aborts slow, resets pagination cursor, and discards stale slow result', async () => {
  await withDomEnvironment(async ({ container, typeInput, pressEnterSubmit }) => {
    resetDriveAuthStateForTest();
    resetDriveClientForTest();

    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      if (url === '/api/google-drive/auth/status') {
        return makeDriveJsonRes({
          configured: true,
          connected: true,
          authInProgress: false,
          user: { email: 'lin@fieldnotes.dev', displayName: 'Lin', photoUrl: null },
          scopes: ['https://www.googleapis.com/auth/drive'],
          configSource: 'bundled',
        });
      }
      if (url.startsWith('/api/google-drive/auth/token')) {
        return makeDriveJsonRes({
          accessToken: 'tok-dom-b04-tab',
          expiresAt: Date.now() + 3600_000,
        });
      }
      throw new Error(`Unexpected auth URL: ${url}`);
    });

    await refreshDriveAuthStatus();
    await getGoogleDriveAccessToken();

    const searchCalls: Array<{
      q: string;
      pageToken: string | null;
      signal: AbortSignal | null | undefined;
    }> = [];
    const slowDeferred = makeDeferred<Response>();

    setDriveClientFetchForTest(async (input, init) => {
      const parsed = new URL(String(input));
      const q = parsed.searchParams.get('q') ?? '';
      const pageToken = parsed.searchParams.get('pageToken');
      searchCalls.push({ q, pageToken, signal: init?.signal });

      if (q.includes("name contains 'slow'")) {
        return slowDeferred.promise;
      }
      if (q.includes("name contains 'fresh'")) {
        return makeDriveJsonRes({
          files: [
            {
              id: 'tab-fresh-1',
              name: 'Fresh-Tab-Doc.pdf',
              mimeType: 'application/pdf',
            },
          ],
          nextPageToken: null,
        });
      }
      return makeDriveJsonRes({
        nextPageToken: 'tab-page-2',
        files: [
          {
            id: 'tab-init-1',
            name: 'Tab-Initial.txt',
            mimeType: 'text/plain',
          },
        ],
      });
    });

    const { createRoot } = await import('react-dom/client');
    const mountDiv = container.ownerDocument.createElement('div');
    container.appendChild(mountDiv);
    const tabRoot = createRoot(mountDiv as unknown as Element);

    try {
      await act(async () => {
        tabRoot.render(
          React.createElement(
            LocaleProvider,
            { locale: 'en', setLocale: () => {} },
            React.createElement(GoogleDriveSourceTab, {
              onClose: () => {},
              onUploadFile: async () => {},
            }),
          ),
        );
      });

      assert.ok(mountDiv.textContent.includes('Tab-Initial.txt'));
      assert.ok(
        mountDiv.querySelector('[data-testid="add-source-drive-load-more-btn"]'),
        'Expected pagination Load more button from initial tab page',
      );

      const searchInput = mountDiv.querySelector(
        '#add-source-drive-search',
      ) as TestDomInputElement;
      const submitBtn = mountDiv.querySelector('button[type="submit"]')!;
      assert.ok(searchInput);
      assert.ok(submitBtn);

      await typeInput(searchInput, 'slow');
      await pressEnterSubmit(searchInput);

      const slowCall = searchCalls.find((c) => c.q.includes("name contains 'slow'"));
      assert.ok(slowCall);
      assert.equal(slowCall.signal?.aborted, false);
      assert.equal(searchInput.disabled, false);
      assert.equal(submitBtn.disabled, false);

      await typeInput(searchInput, 'fresh');
      await pressEnterSubmit(searchInput);

      assert.equal(slowCall.signal?.aborted, true);
      const freshCall = searchCalls.find((c) => c.q.includes("name contains 'fresh'"));
      assert.ok(freshCall);
      assert.equal(freshCall.pageToken, null);
      assert.ok(mountDiv.textContent.includes('Fresh-Tab-Doc.pdf'));

      await act(async () => {
        slowDeferred.resolve(
          makeDriveJsonRes({
            files: [
              {
                id: 'tab-stale-1',
                name: 'Stale-Tab-Doc.pdf',
                mimeType: 'application/pdf',
              },
            ],
            nextPageToken: 'stale-tab-cursor',
          }),
        );
      });

      assert.ok(mountDiv.textContent.includes('Fresh-Tab-Doc.pdf'));
      assert.equal(mountDiv.textContent.includes('Stale-Tab-Doc.pdf'), false);
      assert.equal(
        mountDiv.querySelector('[data-testid="add-source-drive-load-more-btn"]'),
        null,
      );
    } finally {
      await act(async () => {
        tabRoot.unmount();
      });
    }
  });
});

test('B05 DOM integration (GoogleDriveModal): distinguishes ordinary JSON vs *-backup.json, warns on invalid backup, previews counts, and restores create_new & overwrite_existing', async () => {
  await withDomEnvironment(async ({ container, clickEl, clickRadio }) => {
    resetDriveAuthStateForTest();
    resetDriveClientForTest();

    setDriveAuthFetchForTest(async (input) => {
      const url = String(input);
      if (url === '/api/google-drive/auth/status') {
        return makeDriveJsonRes({
          configured: true,
          connected: true,
          authInProgress: false,
          user: { email: 'lin@fieldnotes.dev', displayName: 'Lin', photoUrl: null },
          scopes: ['https://www.googleapis.com/auth/drive'],
          configSource: 'bundled',
        });
      }
      if (url.startsWith('/api/google-drive/auth/token')) {
        return makeDriveJsonRes({
          accessToken: 'tok-dom-b05',
          expiresAt: Date.now() + 3600_000,
        });
      }
      throw new Error(`Unexpected auth URL: ${url}`);
    });

    await refreshDriveAuthStatus();
    await getGoogleDriveAccessToken();

    const validBundle = {
      formatVersion: 'fieldnotes-project-export-v1',
      version: '1.0',
      exportedAt: '2026-12-16T00:00:00.000Z',
      project: {
        id: 'proj-harbor',
        title: 'Restored Harbor Audit',
        description: 'Harbor study',
        caseDossierTitle: 'Restored Harbor Audit',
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
      sources: [{ id: 's1' }, { id: 's2' }],
      sourceAnchors: [],
      slices: [{ id: 'sl1' }, { id: 'sl2' }, { id: 'sl3' }],
      ontologyPool: {
        entityTypes: [{ id: 'e1' }],
        relationTypes: [{ id: 'r1' }],
        lenses: [{ id: 'l1' }],
        memberships: [],
      },
      knowledgeGraph: {
        canonicalNodes: [
          { id: 'n1', mergedIntoId: null },
          { id: 'n2', mergedIntoId: null },
        ],
        mentions: [],
        relations: [{ id: 'rel1' }],
        tripleSlices: [],
        overrides: [],
      },
      artifacts: [{ id: 'art1' }],
      agentMessages: [],
    } as unknown as ProjectExportBundle;

    setDriveClientFetchForTest(async (input) => {
      const url = String(input);
      if (url.includes('/files/ord-1?alt=media')) {
        return new Response(JSON.stringify({ fieldNotes: 'plain source json' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/bad-1?alt=media')) {
        return new Response(JSON.stringify({ plain: 'json-data' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/good-1?alt=media')) {
        return new Response(JSON.stringify(validBundle), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') ?? '';
      if (q.includes('name = ')) {
        return makeDriveJsonRes({ files: [] });
      }
      return makeDriveJsonRes({
        files: [
          {
            id: 'ord-1',
            name: 'ordinary.json',
            mimeType: 'application/json',
          },
          {
            id: 'bad-1',
            name: 'broken-backup.json',
            mimeType: 'application/json',
          },
          {
            id: 'good-1',
            name: 'harbor-backup.json',
            mimeType: 'application/json',
          },
        ],
      });
    });

    const uploadCalls: Array<{ name: string; type: string; customTitle?: string }> = [];
    const restoreCalls: ImportProjectRequest[] = [];
    let closeCalls = 0;

    const { createRoot } = await import('react-dom/client');
    const mountDiv = container.ownerDocument.createElement('div');
    container.appendChild(mountDiv);
    const modalRoot = createRoot(mountDiv as unknown as Element);

    try {
      await act(async () => {
        modalRoot.render(
          React.createElement(
            LocaleProvider,
            { locale: 'en', setLocale: () => {} },
            React.createElement(GoogleDriveModal, {
              open: true,
              projectId: 'case-04',
              projectTitle: 'East Alley Lighting Audit',
              exportTitle: '',
              exportMarkdown: '',
              onClose: () => {
                closeCalls += 1;
              },
              onUploadFile: async (file, customTitle) => {
                uploadCalls.push({ name: file.name, type: file.type, customTitle });
              },
              onBuildProjectBackupJson: async () => '{}',
              onRestoreProjectBackup: async (req) => {
                restoreCalls.push(req);
              },
            }),
          ),
        );
      });

      assert.equal(
        mountDiv.querySelector('[data-testid="drive-restore-backup-ord-1"]'),
        null,
        'Ordinary .json must NOT show Restore Backup button',
      );
      const importOrdinaryBtn = mountDiv
        .querySelectorAll('button')
        .find((b) => b.getAttribute('aria-label') === "Import 'ordinary.json' into FieldNotes")!;
      assert.ok(importOrdinaryBtn);
      await clickEl(importOrdinaryBtn);
      assert.equal(uploadCalls.length, 1);
      assert.equal(uploadCalls[0]!.name, 'ordinary.json.txt');
      assert.equal(uploadCalls[0]!.type, 'text/plain');
      assert.equal(uploadCalls[0]!.customTitle, 'ordinary');

      const badRestoreBtn = mountDiv.querySelector(
        '[data-testid="drive-restore-backup-bad-1"]',
      )!;
      const goodRestoreBtn = mountDiv.querySelector(
        '[data-testid="drive-restore-backup-good-1"]',
      )!;
      assert.ok(badRestoreBtn);
      assert.ok(goodRestoreBtn);

      // Invalid backup shows actionable error advising Import without opening restore confirm
      await clickEl(badRestoreBtn);
      const alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /not a FieldNotes project backup/i);
      assert.match(alertEl.textContent, /Import/);
      assert.equal(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'), null);

      // Valid backup opens confirmation dialog with title, counts, and create_new default
      await clickEl(goodRestoreBtn);
      const confirmDialog = mountDiv.querySelector('[data-testid="drive-confirm-dialog"]');
      assert.ok(confirmDialog);
      assert.ok(confirmDialog.textContent.includes('Restored Harbor Audit'));
      assert.ok(
        confirmDialog.textContent.includes(
          '2 sources · 3 excerpts · 2 nodes · 1 edges · 1 deliverables',
        ),
      );

      const createRadio = mountDiv.querySelector(
        '[data-testid="drive-restore-mode-create-new"]',
      ) as TestDomInputElement;
      const overwriteRadio = mountDiv.querySelector(
        '[data-testid="drive-restore-mode-overwrite"]',
      ) as TestDomInputElement;
      assert.equal(createRadio.checked, true);
      assert.equal(overwriteRadio.checked, false);

      // Confirm default create_new mode
      const confirmRestoreBtn = mountDiv.querySelector(
        '[data-testid="drive-confirm-restore-btn"]',
      )!;
      await clickEl(confirmRestoreBtn);
      assert.equal(restoreCalls.length, 1);
      assert.equal(restoreCalls[0]!.mode, 'create_new');
      assert.equal(restoreCalls[0]!.targetProjectId, undefined);
      assert.equal(restoreCalls[0]!.activate, true);
      assert.equal(restoreCalls[0]!.bundle.project.title, 'Restored Harbor Audit');
      assert.equal(closeCalls, 1);

      // Re-prepare valid backup and confirm overwrite_existing mode
      await clickEl(
        mountDiv.querySelector('[data-testid="drive-restore-backup-good-1"]')!,
      );
      await clickRadio(
        mountDiv.querySelector(
          '[data-testid="drive-restore-mode-overwrite"]',
        ) as TestDomInputElement,
      );
      assert.ok(
        mountDiv
          .querySelector('[data-testid="drive-confirm-dialog"]')!
          .textContent.includes('will be replaced'),
      );
      await clickEl(
        mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!,
      );
      assert.equal(restoreCalls.length, 2);
      assert.equal(restoreCalls[1]!.mode, 'overwrite_existing');
      assert.equal(restoreCalls[1]!.targetProjectId, 'case-04');
      assert.equal(restoreCalls[1]!.activate, true);
      assert.equal(closeCalls, 2);
    } finally {
      await act(async () => {
        modalRoot.unmount();
      });
    }
  });
});
