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
import { AgentRail } from '../../components/AgentRail';
import { GoogleDriveModal } from '../../components/GoogleDriveModal';
import { GoogleDriveSourceTab } from '../../components/GoogleDriveSourceTab';
import {
  DriveAuthWaitingNotice,
  GoogleDriveClientSetupCard,
} from '../../components/GoogleSignInButton';
import { SourcesStage } from '../../components/SourcesStage';
import App, {
  MissingBlobRestoreBanner,
  deriveActiveMissingBlobSources,
  resolveRebindFileAccept,
  syncProjectUrlParam,
} from '../../App';
import { ApiHttpError, createApiClient } from '../../api/client';
import { LocaleProvider } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import { createInitialStudioState, deriveKnowledgeGraph } from '../../domain/workspace';
import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
  type ImportProjectRequest,
  type ProjectExportBundle,
} from '../../domain/apiTypes';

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
  inert = false;
  type = '';
  name = '';
  _value = '';
  _checked = false;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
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
    if (k === 'class') {
      this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
    }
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

async function withDomEnvironment(
  fn: (ctx: {
    doc: TestDomDocument;
    win: Record<string, unknown>;
    container: TestDomElement;
    typeInput: (input: TestDomInputElement, val: string) => Promise<void>;
    pressEnterSubmit: (input: TestDomInputElement) => Promise<void>;
    clickEl: (el: TestDomElement) => Promise<void>;
    clickRadio: (radio: TestDomInputElement) => Promise<void>;
    selectFile: (input: TestDomInputElement, file: File) => Promise<void>;
  }) => Promise<void>,
  opts?: { search?: string },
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
  const search = opts?.search ?? '';
  const loc = {
    search,
    href: `http://127.0.0.1/${search}`,
    pathname: '/',
    origin: 'http://127.0.0.1',
    hash: '',
  };
  const hist = {
    state: null as unknown,
    replaceState: (
      stateVal: unknown,
      _title: string,
      nextUrl?: string | URL | null,
    ) => {
      hist.state = stateVal;
      if (nextUrl !== undefined && nextUrl !== null) {
        const parsed = new URL(String(nextUrl), loc.origin);
        loc.href = parsed.toString();
        loc.search = parsed.search;
        loc.pathname = parsed.pathname;
        loc.hash = parsed.hash;
      }
    },
  };
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    location: loc,
    history: hist,
    localStorage,
    sessionStorage,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(cb);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => {
      winListeners.get(type)?.delete(cb);
    },
    dispatchEvent: (ev: TestDomEvent) => {
      for (const cb of [...(winListeners.get(ev.type) ?? [])]) {
        cb(ev);
      }
      return !ev.defaultPrevented;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: (ts: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      globalThis.clearTimeout(id),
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

  const selectFile = async (input: TestDomInputElement, file: File) => {
    await act(async () => {
      input.files = [file];
      input.dispatchEvent(new TestDomEvent('change', { bubbles: true }));
    });
  };

  try {
    await fn({
      doc,
      win,
      container,
      typeInput,
      pressEnterSubmit,
      clickEl,
      clickRadio,
      selectFile,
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

test('R3-01 / R2-03 client.ts: importProjectBackup enforces 50 MiB bundle and 50 MiB + 64 KiB request envelope before fetch, maps HTTP 413 cleanly, and rebindSourceBlob posts FormData', async () => {
  let fetchCalls = 0;
  let lastMethod = '';
  let lastUrl = '';
  let lastBody: unknown = null;
  let return413Mode: 'raw' | 'json' | 'json64k' | 'ok' = 'raw';

  const makeBundle = (desc: string): ProjectExportBundle =>
    ({
      formatVersion: 'fieldnotes-project-export-v1',
      version: '1.0',
      exportedAt: '2026-12-16T00:00:00.000Z',
      project: {
        id: 'p-budget',
        title: 'Budget Project',
        description: desc,
        caseDossierTitle: 'Budget Project',
        isCase04Seed: false,
        activeStage: 'sources',
        activeLensId: null,
        ontologyColdStart: true,
        schemaVersion: 2,
        embeddingModelId: null,
        uiState: {},
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
      themes: [],
      sources: [],
      sourceAnchors: [],
      slices: [],
      ontologyPool: { entityTypes: [], relationTypes: [], lenses: [], memberships: [] },
      knowledgeGraph: { canonicalNodes: [], mentions: [], relations: [], tripleSlices: [], overrides: [] },
      artifacts: [],
      agentMessages: [],
    }) as unknown as ProjectExportBundle;

  const client = createApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    fetchImpl: async (input, init) => {
      fetchCalls += 1;
      lastUrl = String(input);
      lastMethod = init?.method ?? 'GET';
      lastBody = init?.body;
      if (lastUrl.endsWith('/rebind-blob')) {
        return makeDriveJsonRes({
          ok: true,
          projectId: 'p-budget',
          sourceId: 'src-1',
          source: { id: 'src-1', title: 'Photo', filename: 'test.png', modality: 'image', included: true, meta: 'PNG', summary: '', dateRecorded: '2026-12-16', hasBlob: true, missingOriginalBlob: false },
          workspace: createInitialStudioState(),
          missingBlobSources: [],
          missingBlobSourceCount: 0,
        });
      }
      if (return413Mode === 'raw') {
        return new Response('request entity too large', {
          status: 413,
          headers: { 'Content-Type': 'text/plain' },
        });
      }
      if (return413Mode === 'json') {
        return makeDriveJsonRes(
          {
            errorCode: 'PAYLOAD_TOO_LARGE',
            message: 'Backup payload is 52428801 B, exceeding the 50 MiB (52428800 B) backup limit by +1 B.',
            actualBytes: 52428801,
            limitBytes: MAX_PROJECT_BACKUP_BYTES,
            excessBytes: 1,
          },
          413,
        );
      }
      if (return413Mode === 'json64k') {
        return makeDriveJsonRes(
          {
            errorCode: 'PAYLOAD_TOO_LARGE',
            code: 'PAYLOAD_TOO_LARGE',
            limitBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
            limitKiB: 64,
            actualBytes: 65537,
            actualEnvelopeBytes: 65537,
            excessBytes: 1,
            message: 'Import request outer envelope (65537 B) exceeds the 64 KiB (65536 B) limit by +1 B.',
          },
          413,
        );
      }
      return makeDriveJsonRes({
        project: { id: 'p-restored' },
        workspace: createInitialStudioState(),
        summary: {
          mode: 'create_new',
          projectId: 'p-restored',
          sourceCount: 0,
          sliceCount: 0,
          nodeCount: 0,
          edgeCount: 0,
          artifactCount: 0,
          messageCount: 0,
          missingBlobSourceCount: 0,
        },
      });
    },
  });

  // 18M CJK chars = 54M UTF-8 bytes (> 50 MiB)
  const oversizedCjk = '中'.repeat(18 * 1024 * 1024);
  await assert.rejects(
    () =>
      client.importProjectBackup({
        bundle: makeBundle(oversizedCjk),
        mode: 'create_new',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.match(err.message, /50 MiB/);
      assert.match(err.message, /52428800 B/);
      assert.match(err.message, /\+\d+ B/);
      assert.equal(/50\.00\s*MB/i.test(err.message), false);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
  assert.equal(fetchCalls, 0, 'Pre-flight CJK byte check must block BEFORE fetch');

  // Exact boundary: 52,428,801 B inner bundle blocked (+1 B), 52,428,800 B passes inner & envelope check
  const emptyBundleLen = Buffer.byteLength(JSON.stringify(makeBundle('')), 'utf8');
  const overByOneBundle = makeBundle('x'.repeat(MAX_PROJECT_BACKUP_BYTES + 1 - emptyBundleLen));
  assert.equal(Buffer.byteLength(JSON.stringify(overByOneBundle), 'utf8'), MAX_PROJECT_BACKUP_BYTES + 1);
  await assert.rejects(
    () => client.importProjectBackup({ bundle: overByOneBundle, mode: 'create_new', activate: true }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.match(err.message, /52428801 B/);
      assert.match(err.message, /50 MiB \(52428800 B\)/);
      assert.match(err.message, /\+1 B/);
      return true;
    },
  );
  assert.equal(fetchCalls, 0);

  return413Mode = 'ok';
  const exactLimitBundle = makeBundle('x'.repeat(MAX_PROJECT_BACKUP_BYTES - emptyBundleLen));
  assert.equal(Buffer.byteLength(JSON.stringify(exactLimitBundle), 'utf8'), MAX_PROJECT_BACKUP_BYTES);
  const okRes = await client.importProjectBackup({
    bundle: exactLimitBundle,
    mode: 'create_new',
    activate: true,
  });
  assert.equal(okRes.project.id, 'p-restored');
  assert.equal(fetchCalls, 1);

  // Inner bundle <= 50 MiB, but oversized title (70 KiB) triggers independent 64 KiB (65536 B) outer envelope check first
  await assert.rejects(
    () =>
      client.importProjectBackup({
        bundle: exactLimitBundle,
        mode: 'create_new',
        title: 't'.repeat(70 * 1024),
        activate: true,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.match(err.message, /64 KiB/);
      assert.match(err.message, new RegExp(`${PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES} B`));
      assert.match(err.message, /\+\d+ B/);
      assert.equal((err.body as Record<string, unknown>)?.limitBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
      assert.equal((err.body as Record<string, unknown>)?.limitKiB, 64);
      return true;
    },
  );
  assert.equal(fetchCalls, 1, 'Envelope pre-flight check must block BEFORE fetch');

  // Compact 57,419 B bundle + exact 65,536 B outer envelope passes; 65,537 B (+1 B) rejects BEFORE fetch
  const compactBundle = makeBundle('c'.repeat(57419 - emptyBundleLen));
  assert.equal(Buffer.byteLength(JSON.stringify(compactBundle), 'utf8'), 57419);
  const baseEnvelopeBytes =
    Buffer.byteLength(
      JSON.stringify({ bundle: null, mode: 'create_new', title: '', activate: true }),
      'utf8',
    ) - 4;
  const exactEnvelopeTitle = 'e'.repeat(
    PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES - baseEnvelopeBytes,
  );
  const compactPassRes = await client.importProjectBackup({
    bundle: compactBundle,
    mode: 'create_new',
    title: exactEnvelopeTitle,
    activate: true,
  });
  assert.equal(compactPassRes.project.id, 'p-restored');
  assert.equal(fetchCalls, 2);

  await assert.rejects(
    () =>
      client.importProjectBackup({
        bundle: compactBundle,
        mode: 'create_new',
        title: `${exactEnvelopeTitle}z`,
        activate: true,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.match(err.message, /64 KiB/);
      assert.match(err.message, /65536 B/);
      assert.match(err.message, /65537 B/);
      assert.match(err.message, /\+1 B/);
      assert.equal(/0 MiB/i.test(err.message), false);
      const body = err.body as Record<string, unknown>;
      assert.equal(body?.limitBytes, 65536);
      assert.equal(body?.limitKiB, 64);
      assert.equal(body?.actualEnvelopeBytes, 65537);
      assert.equal(body?.excessBytes, 1);
      return true;
    },
  );
  assert.equal(fetchCalls, 2, 'Compact + 65,537 B outer envelope must block BEFORE fetch');

  // HTTP 413 raw Express "request entity too large" mapped to actionable bilingual 50 MiB message
  const smallBundle = makeBundle('');
  return413Mode = 'raw';
  await assert.rejects(
    () => client.importProjectBackup({ bundle: smallBundle, mode: 'create_new' }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(/request entity too large/i.test(err.message), false);
      assert.match(err.message, /50 MiB/);
      assert.match(err.message, /52428800 B/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
  assert.equal(fetchCalls, 3);

  // Structured HTTP 413 JSON preserves MiB + exact excess details
  return413Mode = 'json';
  await assert.rejects(
    () => client.importProjectBackup({ bundle: smallBundle, mode: 'create_new' }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.match(err.message, /52428801 B/);
      assert.match(err.message, /50 MiB/);
      assert.match(err.message, /\+1 B/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
  assert.equal(fetchCalls, 4);

  // Structured HTTP 413 JSON for 64 KiB outer envelope preserves 64 KiB + actualEnvelopeBytes without falling back to 50 MiB
  return413Mode = 'json64k';
  await assert.rejects(
    () => client.importProjectBackup({ bundle: smallBundle, mode: 'create_new' }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.match(err.message, /65537 B/);
      assert.match(err.message, /64 KiB/);
      assert.match(err.message, /65536 B/);
      assert.match(err.message, /\+1 B/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      assert.equal(/50\s*Mi?B/i.test(err.message), false);
      return true;
    },
  );
  assert.equal(fetchCalls, 5);

  // rebindSourceBlob sends multipart FormData to /api/projects/:id/sources/:sourceId/rebind-blob
  const replacementFile = new File(['png-bytes'], 'test.png', { type: 'image/png' });
  const rebound = await client.rebindSourceBlob('p-budget', 'src-1', replacementFile);
  assert.equal(rebound.ok, true);
  assert.equal(lastMethod, 'POST');
  assert.equal(lastUrl, 'http://127.0.0.1:4123/api/projects/p-budget/sources/src-1/rebind-blob');
  assert.ok(lastBody instanceof FormData);
  assert.ok(lastBody.get('file'));

  // fetchProjectExport accepts omitted workspace/workspaceSnapshot (R2-03 slimmed export)
  const slimClient = createApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    fetchImpl: async () => makeDriveJsonRes(smallBundle),
  });
  const exported = await slimClient.fetchProjectExport('p-budget');
  assert.equal(exported.project.id, 'p-budget');
  assert.equal(exported.workspace, undefined);
});

test('R3-01 / R2-03 GoogleDriveModal: enforces 50 MiB + 64 KiB budget, lets 52,428,799 B pass save/overwrite/restore, and blocks 52,428,801 B before POST/PATCH with +1 B', async () => {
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
          accessToken: 'tok-r301-modal',
          expiresAt: Date.now() + 3600_000,
        });
      }
      throw new Error(`Unexpected auth URL: ${url}`);
    });

    await refreshDriveAuthStatus();
    await getGoogleDriveAccessToken();

    const makeBaseBundle = (desc: string): ProjectExportBundle =>
      ({
        formatVersion: 'fieldnotes-project-export-v1',
        version: '1.0',
        exportedAt: '2026-12-16T00:00:00.000Z',
        project: {
          id: 'proj-r301',
          title: 'Budget Guard Audit',
          description: desc,
          caseDossierTitle: 'Budget Guard Audit',
          isCase04Seed: false,
          activeStage: 'sources',
          activeLensId: null,
          ontologyColdStart: true,
          schemaVersion: 2,
          embeddingModelId: null,
          uiState: {},
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        themes: [],
        sources: [],
        sourceAnchors: [],
        slices: [],
        ontologyPool: { entityTypes: [], relationTypes: [], lenses: [], memberships: [] },
        knowledgeGraph: { canonicalNodes: [], mentions: [], relations: [], tripleSlices: [], overrides: [] },
        artifacts: [],
        agentMessages: [],
      }) as unknown as ProjectExportBundle;

    const emptyBundleLen = Buffer.byteLength(JSON.stringify(makeBaseBundle('')), 'utf8');
    const boundaryPassJson = JSON.stringify(
      makeBaseBundle('a'.repeat(MAX_PROJECT_BACKUP_BYTES - 1 - emptyBundleLen)),
    );
    assert.equal(Buffer.byteLength(boundaryPassJson, 'utf8'), MAX_PROJECT_BACKUP_BYTES - 1);

    const boundaryFailJson = JSON.stringify(
      makeBaseBundle('b'.repeat(MAX_PROJECT_BACKUP_BYTES + 1 - emptyBundleLen)),
    );
    assert.equal(Buffer.byteLength(boundaryFailJson, 'utf8'), MAX_PROJECT_BACKUP_BYTES + 1);

    let postAttemptCount = 0;
    let patchAttemptCount = 0;
    setDriveClientFetchForTest(async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        postAttemptCount += 1;
        return makeDriveJsonRes({ id: 'uploaded-1', name: 'Budget-Guard-Audit-backup.json' });
      }
      if (init?.method === 'PATCH') {
        patchAttemptCount += 1;
        return makeDriveJsonRes({ id: 'existing-bak-1', name: 'Budget-Guard-Audit-backup.json' });
      }
      if (url.includes('/files/huge-1?alt=media')) {
        return new Response(boundaryFailJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/edge-pass-1?alt=media')) {
        return new Response(boundaryPassJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/compact-1?alt=media')) {
        return new Response(JSON.stringify(makeBaseBundle('compact')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') ?? '';
      if (q.includes('name = ')) {
        return makeDriveJsonRes({
          files: [{ id: 'existing-bak-1', name: 'Budget-Guard-Audit-backup.json', mimeType: 'application/json' }],
        });
      }
      return makeDriveJsonRes({
        files: [
          { id: 'huge-1', name: 'huge-backup.json', mimeType: 'application/json' },
          { id: 'edge-pass-1', name: 'edge-pass-backup.json', mimeType: 'application/json' },
          { id: 'compact-1', name: 'compact-backup.json', mimeType: 'application/json' },
        ],
      });
    });

    let buildBackupJsonImpl = async () => boundaryFailJson;
    let restoreCalls = 0;

    const { createRoot } = await import('react-dom/client');
    const mountDiv = container.ownerDocument.createElement('div');
    container.appendChild(mountDiv);
    const modalRoot = createRoot(mountDiv as unknown as Element);

    const renderModal = async (targetProjectId: string) => {
      await act(async () => {
        modalRoot.render(
          React.createElement(
            LocaleProvider,
            { locale: 'en', setLocale: () => {} },
            React.createElement(GoogleDriveModal, {
              open: true,
              projectId: targetProjectId,
              projectTitle: 'Budget Guard Audit',
              exportTitle: '',
              exportMarkdown: '',
              onClose: () => {},
              onUploadFile: async () => {},
              onBuildProjectBackupJson: () => buildBackupJsonImpl(),
              onRestoreProjectBackup: async () => {
                restoreCalls += 1;
              },
            }),
          ),
        );
      });
    };

    try {
      await renderModal('proj-r301');

      // 1. 52,428,801 B backup on save -> blocked BEFORE POST with 50 MiB and +1 B
      await clickEl(mountDiv.querySelector('[data-testid="drive-save-backup-btn"]')!);
      assert.equal(postAttemptCount, 0);
      let alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MiB/);
      assert.match(alertEl.textContent, /52428800 B/);
      assert.match(alertEl.textContent, /52428801 B/);
      assert.match(alertEl.textContent, /\+1 B/);
      assert.equal(/50\.00\s*MB/i.test(alertEl.textContent), false);

      // 2. 52,428,801 B backup on overwrite -> blocked pre-flight BEFORE confirm dialog & PATCH
      await clickEl(mountDiv.querySelector('[data-testid="drive-overwrite-backup-btn"]')!);
      assert.equal(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'), null);
      assert.equal(patchAttemptCount, 0);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MiB/);
      assert.match(alertEl.textContent, /\+1 B/);

      // 3. 52,428,799 B backup PASSES save (POST) and overwrite (PATCH)
      buildBackupJsonImpl = async () => boundaryPassJson;
      await clickEl(mountDiv.querySelector('[data-testid="drive-save-backup-btn"]')!);
      assert.equal(postAttemptCount, 1);

      await clickEl(mountDiv.querySelector('[data-testid="drive-overwrite-backup-btn"]')!);
      assert.ok(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'));
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-proceed-btn"]')!);
      assert.equal(patchAttemptCount, 1);

      // 4. Pretty-printed backup compacting below 50 MiB -> compacted and uploaded cleanly
      buildBackupJsonImpl = async () => JSON.stringify(makeBaseBundle('compactable'), null, 2);
      await clickEl(mountDiv.querySelector('[data-testid="drive-save-backup-btn"]')!);
      assert.equal(postAttemptCount, 2);

      // 5. Prepare restore 52,428,801 B -> blocked before confirmation dialog with 50 MiB and +1 B
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-huge-1"]')!);
      assert.equal(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'), null);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MiB/);
      assert.match(alertEl.textContent, /\+1 B/);

      // 6. 52,428,799 B backup PASSES prepare-restore and confirm-restore in create_new AND overwrite_existing
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-edge-pass-1"]')!);
      assert.ok(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'));
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
      assert.equal(restoreCalls, 1);

      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-edge-pass-1"]')!);
      await clickRadio(
        mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement,
      );
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
      assert.equal(restoreCalls, 2);

      // 7. 52,428,799 B passes create_new prepare-restore, but >64 KiB targetProjectId triggers
      //    independent 64 KiB (65536 B) outer envelope check in handleConfirmRestoreBackup
      await renderModal(`proj-${'z'.repeat(66 * 1024)}`);
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-edge-pass-1"]')!);
      assert.ok(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'));
      await clickRadio(
        mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement,
      );
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
      assert.equal(restoreCalls, 2);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /64 KiB/);
      assert.match(alertEl.textContent, new RegExp(`${PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES} B`));
      assert.match(alertEl.textContent, /\+\d+ B/);

      // 8. Compact backup + exact 65,536 B overwrite_existing envelope passes; 65,537 B (+1 B) blocks with 64 KiB (65536 B)
      const baseOverwriteEnvBytes =
        Buffer.byteLength(
          JSON.stringify({
            bundle: null,
            mode: 'overwrite_existing',
            targetProjectId: '',
            activate: true,
          }),
          'utf8',
        ) - 4;
      const exactPassTargetId = 'p'.repeat(
        PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES - baseOverwriteEnvBytes,
      );
      await renderModal(exactPassTargetId);
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-compact-1"]')!);
      await clickRadio(
        mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement,
      );
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
      assert.equal(restoreCalls, 3);

      await renderModal(`${exactPassTargetId}x`);
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-compact-1"]')!);
      await clickRadio(
        mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement,
      );
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
      assert.equal(restoreCalls, 3);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /64 KiB/);
      assert.match(alertEl.textContent, /65536 B/);
      assert.match(alertEl.textContent, /65537 B/);
      assert.match(alertEl.textContent, /\+1 B/);
      assert.equal(/0 MiB/i.test(alertEl.textContent), false);
    } finally {
      await act(async () => {
        modalRoot.unmount();
      });
    }
  });
});

test('R2-04 GoogleDriveModal: restore confirmation displays missing attachment notice with count and test.png in both create_new and overwrite_existing modes', async () => {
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
          accessToken: 'tok-r204-modal',
          expiresAt: Date.now() + 3600_000,
        });
      }
      throw new Error(`Unexpected auth URL: ${url}`);
    });

    await refreshDriveAuthStatus();
    await getGoogleDriveAccessToken();

    const bundleWithBlobs = {
      formatVersion: 'fieldnotes-project-export-v1',
      version: '1.0',
      exportedAt: '2026-12-16T00:00:00.000Z',
      project: {
        id: 'proj-blobs',
        title: 'Photo & PDF Audit',
        description: '',
        caseDossierTitle: 'Photo & PDF Audit',
        isCase04Seed: false,
        activeStage: 'sources',
        activeLensId: null,
        ontologyColdStart: true,
        schemaVersion: 2,
        embeddingModelId: null,
        uiState: {},
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
      themes: [],
      sources: [
        {
          id: 'src-img',
          title: 'Alley Photo',
          filename: 'test.png',
          modality: 'image',
          included: true,
          meta: 'PNG',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: true,
          blobKey: 'blobs/test.png',
        },
        {
          id: 'src-pdf',
          title: 'Field Audit PDF',
          filename: 'field-audit.pdf',
          modality: 'document',
          included: true,
          meta: 'PDF',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-txt',
          title: 'Plain Note',
          filename: 'notes.txt',
          modality: 'document',
          included: true,
          meta: 'TXT',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: false,
        },
      ],
      sourceAnchors: [],
      slices: [],
      ontologyPool: { entityTypes: [], relationTypes: [], lenses: [], memberships: [] },
      knowledgeGraph: { canonicalNodes: [], mentions: [], relations: [], tripleSlices: [], overrides: [] },
      artifacts: [],
      agentMessages: [],
    } as unknown as ProjectExportBundle;

    setDriveClientFetchForTest(async (input) => {
      const url = String(input);
      if (url.includes('/files/bak-blobs?alt=media')) {
        return new Response(JSON.stringify(bundleWithBlobs), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const q = new URL(url).searchParams.get('q') ?? '';
      if (q.includes('name = ')) return makeDriveJsonRes({ files: [] });
      return makeDriveJsonRes({
        files: [{ id: 'bak-blobs', name: 'blobs-backup.json', mimeType: 'application/json' }],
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
              onRestoreProjectBackup: async () => {},
            }),
          ),
        );
      });

      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-bak-blobs"]')!);

      // create_new mode
      const noticeCreate = mountDiv.querySelector('[data-testid="drive-restore-missing-blobs-notice"]');
      assert.ok(noticeCreate, 'Expected drive-restore-missing-blobs-notice in create_new mode');
      const noticeClass = noticeCreate.getAttribute('class') ?? '';
      assert.ok(noticeClass.includes('border-[var(--tension)]'));
      assert.ok(noticeClass.includes('bg-[var(--tension-tint)]'));
      assert.ok(noticeCreate.textContent.includes('2'));
      assert.ok(noticeCreate.textContent.includes('test.png'));
      assert.ok(noticeCreate.textContent.includes('field-audit.pdf'));
      assert.equal(noticeCreate.textContent.includes('notes.txt'), false);

      // overwrite_existing mode
      await clickRadio(
        mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement,
      );
      const noticeOverwrite = mountDiv.querySelector('[data-testid="drive-restore-missing-blobs-notice"]');
      assert.ok(noticeOverwrite, 'Expected drive-restore-missing-blobs-notice in overwrite_existing mode');
      assert.ok(noticeOverwrite.textContent.includes('2'));
      assert.ok(noticeOverwrite.textContent.includes('test.png'));
      assert.ok(noticeOverwrite.textContent.includes('field-audit.pdf'));
    } finally {
      await act(async () => {
        modalRoot.unmount();
      });
    }
  });
});

test('R2-04 App & AgentRail: missing-blob-restore-banner renders outside collapsed AgentRail across stages, stays decoupled from AddSourceModal, dismisses cleanly, and AgentRail wraps recentPageUpdate without truncate', async () => {
  const prevFetch = globalThis.fetch;
  await withDomEnvironment(
    async ({ container, clickEl }) => {
      const seed = createInitialStudioState();
      const restoredWorkspace = {
        ...seed,
        projectId: 'proj-restored-r204',
        projectTitle: 'Restored Photo Study',
        caseDossierTitle: 'Restored Photo Study',
        isCase04Seed: false,
        stage: 'studio' as const,
        agentDrawerOpen: false,
        sources: [
          {
            id: 'src-missing-1',
            title: 'Night Patrol Photo',
            filename: 'test.png',
            modality: 'image' as const,
            included: true,
            meta: 'PNG',
            summary: 'Photo summary',
            dateRecorded: '2026-12-16',
            hasBlob: false,
            missingOriginalBlob: true,
          },
        ],
        slices: [],
        canonicalNodes: [],
        mentions: [],
        relations: [],
        agentMessages: [],
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: [
              {
                id: 'proj-restored-r204',
                title: 'Restored Photo Study',
                description: '',
                caseDossierTitle: 'Restored Photo Study',
                isCase04Seed: false,
                isActive: true,
                activeStage: 'studio',
                sourceCount: 1,
                sliceCount: 0,
                nodeCount: 0,
                edgeCount: 0,
                createdAt: '2026-12-16T00:00:00.000Z',
                updatedAt: '2026-12-16T00:00:00.000Z',
              },
            ],
            activeProjectId: 'proj-restored-r204',
            workspace: restoredWorkspace,
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: {
                installed: false,
                loggedIn: false,
                authMode: 'none',
                statusText: '',
                eligibleSlots: [],
                loginHint: '',
              },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: {
                headline: '',
                summary: '',
                prohibitedChannelWarning: '',
                recommendedChannels: [],
              },
            },
          });
        }
        if (url === '/api/google-drive/auth/status') {
          return makeDriveJsonRes({
            configured: true,
            connected: false,
            authInProgress: false,
            user: null,
            scopes: [],
            configSource: 'bundled',
          });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        const dock = mountDiv.querySelector('[data-testid="sidekick-right-dock"]');
        assert.ok(dock, 'Expected sidekick-right-dock');
        assert.equal(
          mountDiv.querySelector('[data-testid="sidekick-collapse-btn"]'),
          null,
          'AgentRail must be collapsed when agentDrawerOpen is false',
        );

        const banner = mountDiv.querySelector('[data-testid="missing-blob-restore-banner"]');
        assert.ok(banner, 'Expected missing-blob-restore-banner visible when AgentRail is collapsed');
        assert.equal(
          dock.contains(banner),
          false,
          'missing-blob-restore-banner must render outside AgentRail',
        );
        assert.ok(banner.textContent.includes('1'));
        assert.ok(banner.textContent.includes('test.png'));
        assert.ok(banner.textContent.includes('src-missing-1'));
        const bannerClass = banner.getAttribute('class') ?? '';
        assert.ok(bannerClass.includes('bg-[var(--tension-tint)]'));
        assert.ok(bannerClass.includes('border-[var(--tension)]'));

        // Clicking per-sourceId button opens hidden file picker and NEVER opens AddSourceModal
        const reuploadBtn = mountDiv.querySelector('[data-testid="missing-blob-reupload-btn-src-missing-1"]');
        assert.ok(reuploadBtn);
        await clickEl(reuploadBtn);
        assert.equal(
          mountDiv.querySelector('[data-testid="upload-dropzone"]'),
          null,
          'MissingBlobRestoreBanner must NEVER open AddSourceModal',
        );

        // Dismiss hides the banner
        const dismissBtn = mountDiv.querySelector('[data-testid="missing-blob-dismiss-btn"]');
        assert.ok(dismissBtn);
        await clickEl(dismissBtn);
        assert.equal(mountDiv.querySelector('[data-testid="missing-blob-restore-banner"]'), null);
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?cover=0&view=workbench' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });

  // Deduplication and clearing when re-uploaded or removed
  const derivedBefore = deriveActiveMissingBlobSources({
    activeProjectId: 'p1',
    sources: [
      { id: 's1', title: 'Photo', filename: 'test.png', hasBlob: false, missingOriginalBlob: true },
    ],
    restoredMissingBlobInfo: {
      projectId: 'p1',
      sources: [
        { sourceId: 's1', title: 'Photo', fileName: 'test.png' },
        { sourceId: 's2', title: 'Doc', fileName: 'doc.pdf' },
      ],
    },
  });
  assert.deepEqual(
    derivedBefore.map((s) => s.sourceId),
    ['s1', 's2'],
  );

  const derivedAfterReuploadAndRemoval = deriveActiveMissingBlobSources({
    activeProjectId: 'p1',
    sources: [
      { id: 's1', title: 'Photo', filename: 'test.png', hasBlob: true, missingOriginalBlob: false },
    ],
    restoredMissingBlobInfo: {
      projectId: 'p1',
      sources: [
        { sourceId: 's1', title: 'Photo', fileName: 'test.png' },
        { sourceId: 's2', title: 'Doc', fileName: 'doc.pdf' },
      ],
    },
    knownRestoredSourceIds: new Set(['s1', 's2']),
  });
  assert.deepEqual(derivedAfterReuploadAndRemoval, []);

  // AgentRail recentPageUpdate banner wraps cleanly without truncate
  const seed = createInitialStudioState();
  const railHtml = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'en', setLocale: () => {} },
      React.createElement(AgentRail, {
        projectId: 'p1',
        stage: 'sources',
        contextLabel: '01 Data Curation',
        messages: [],
        graph: deriveKnowledgeGraph(seed, true),
        open: true,
        workingState: null,
        recentPageUpdate: {
          stage: 'sources',
          summary: 'Restored "Photo Audit" (1 sources, 0 excerpts; 1 media file(s) need re-upload)',
        },
        onToggleOpen: () => {},
        onSendMessage: () => {},
        onTriggerAction: () => {},
        onTraceGraphItem: () => {},
        onTriggerGapAction: () => {},
      }),
    ),
  );
  assert.match(railHtml, /whitespace-normal break-words leading-snug/);
  assert.equal(/<span[^>]*truncate[^>]*>Restored "Photo Audit"/.test(railHtml), false);

  const bannerHtml = renderToStaticMarkup(
    React.createElement(MissingBlobRestoreBanner, {
      missingSources: [{ sourceId: 's1', title: 'Photo', fileName: 'test.png' }],
      locale: 'zh',
      onRebindSource: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(bannerHtml, /重新上传附件/);
  assert.match(bannerHtml, /test\.png/);
  assert.match(bannerHtml, /s1/);
  assert.equal(/\bfont-mono\b/.test(bannerHtml), false);
  assert.equal(/\[s1\]/.test(bannerHtml), false);
});

test('R3-02 App & syncProjectUrlParam: updates ?project= on create_new restore, project switch, and Hub return while preserving valid stage', async () => {
  const prevFetch = globalThis.fetch;
  await withDomEnvironment(
    async ({ win, container, clickEl }) => {
      // 1. Unit assertions on syncProjectUrlParam
      syncProjectUrlParam('proj-unit-1');
      let sp = new URLSearchParams((win.location as { search: string }).search);
      assert.equal(sp.get('project'), 'proj-unit-1');
      assert.equal(sp.get('stage'), 'sources');

      syncProjectUrlParam('proj-unit-2', 'studio');
      sp = new URLSearchParams((win.location as { search: string }).search);
      assert.equal(sp.get('project'), 'proj-unit-2');
      assert.equal(sp.get('stage'), 'studio');

      syncProjectUrlParam(null);
      sp = new URLSearchParams((win.location as { search: string }).search);
      assert.equal(sp.get('project'), null);
      assert.equal(sp.get('stage'), null);

      // Reset URL back to ?cover=0&view=workbench&project=case-04-east-alley&stage=sources
      syncProjectUrlParam('case-04-east-alley', 'sources');

      resetDriveAuthStateForTest();
      resetDriveClientForTest();

      const seed = createInitialStudioState();
      const restoredId = 'proj-restored-r302';
      const secondId = 'proj-second-r302';
      const restoredWs = {
        ...seed,
        projectId: restoredId,
        projectTitle: 'Restored R3-02 Study',
        caseDossierTitle: 'Restored R3-02 Study',
        isCase04Seed: false,
        stage: 'sources' as const,
        sources: [],
        slices: [],
      };
      const secondWs = {
        ...seed,
        projectId: secondId,
        projectTitle: 'Second Study',
        caseDossierTitle: 'Second Study',
        isCase04Seed: false,
        stage: 'ontology' as const,
        sources: [],
        slices: [],
      };

      const projectList = [
        {
          id: 'case-04-east-alley',
          title: 'East Alley',
          description: '',
          caseDossierTitle: 'East Alley',
          isCase04Seed: true,
          isActive: true,
          activeStage: 'sources',
          sourceCount: 5,
          sliceCount: 11,
          nodeCount: 7,
          edgeCount: 6,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        {
          id: secondId,
          title: 'Second Study',
          description: '',
          caseDossierTitle: 'Second Study',
          isCase04Seed: false,
          isActive: false,
          activeStage: 'ontology',
          sourceCount: 0,
          sliceCount: 0,
          nodeCount: 0,
          edgeCount: 0,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
      ];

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
            accessToken: 'tok-r302',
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
          id: 'bak-src-id',
          title: 'Restored R3-02 Study',
          description: '',
          caseDossierTitle: 'Restored R3-02 Study',
          isCase04Seed: false,
          activeStage: 'sources',
          activeLensId: null,
          ontologyColdStart: true,
          schemaVersion: 2,
          embeddingModelId: null,
          uiState: {},
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        themes: [],
        sources: [],
        sourceAnchors: [],
        slices: [],
        ontologyPool: { entityTypes: [], relationTypes: [], lenses: [], memberships: [] },
        knowledgeGraph: { canonicalNodes: [], mentions: [], relations: [], tripleSlices: [], overrides: [] },
        artifacts: [],
        agentMessages: [],
      } as unknown as ProjectExportBundle;

      setDriveClientFetchForTest(async (input) => {
        const url = String(input);
        if (url.includes('/files/bak-r302?alt=media')) {
          return new Response(JSON.stringify(validBundle), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const q = new URL(url).searchParams.get('q') ?? '';
        if (q.includes('name = ')) return makeDriveJsonRes({ files: [] });
        return makeDriveJsonRes({
          files: [{ id: 'bak-r302', name: 'r302-backup.json', mimeType: 'application/json' }],
        });
      });

      let restoredDone = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: projectList,
            activeProjectId: 'case-04-east-alley',
            workspace: { ...seed, projectId: 'case-04-east-alley', stage: 'sources' },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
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
        if (url === '/api/projects/import' && init?.method === 'POST') {
          restoredDone = true;
          return makeDriveJsonRes({
            project: {
              id: restoredId,
              title: 'Restored R3-02 Study',
              description: '',
              caseDossierTitle: 'Restored R3-02 Study',
              isCase04Seed: false,
              isActive: true,
              activeStage: 'sources',
              sourceCount: 0,
              sliceCount: 0,
              nodeCount: 0,
              edgeCount: 0,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
            workspace: restoredWs,
            summary: {
              mode: 'create_new',
              projectId: restoredId,
              sourceCount: 0,
              sliceCount: 0,
              nodeCount: 0,
              edgeCount: 0,
              artifactCount: 0,
              messageCount: 0,
              missingBlobSourceCount: 0,
              missingBlobSources: [],
            },
            missingBlobSources: [],
          });
        }
        if (url === '/api/projects') {
          return makeDriveJsonRes({
            projects: restoredDone
              ? [
                  ...projectList.map((p) => ({ ...p, isActive: false })),
                  {
                    id: restoredId,
                    title: 'Restored R3-02 Study',
                    description: '',
                    caseDossierTitle: 'Restored R3-02 Study',
                    isCase04Seed: false,
                    isActive: true,
                    activeStage: 'sources',
                    sourceCount: 0,
                    sliceCount: 0,
                    nodeCount: 0,
                    edgeCount: 0,
                    createdAt: '2026-12-16T00:00:00.000Z',
                    updatedAt: '2026-12-16T00:00:00.000Z',
                  },
                ]
              : projectList,
            activeProjectId: restoredDone ? restoredId : 'case-04-east-alley',
          });
        }
        if (url === `/api/projects/${secondId}/activate` && init?.method === 'POST') {
          return makeDriveJsonRes({
            activeProjectId: secondId,
            workspace: secondWs,
          });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        // Open Drive modal via project switcher menu
        await clickEl(mountDiv.querySelector('[data-testid="project-switcher-trigger"]')!);
        await clickEl(mountDiv.querySelector('[data-testid="project-drive-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        // Restore create_new backup -> URL ?project= updates to restoredId while keeping ?stage=sources
        await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-bak-r302"]')!);
        await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), restoredId);
        assert.equal(sp.get('stage'), 'sources');

        // Switch active project via TopNav switcher -> URL ?project= & ?stage= update to secondId / ontology
        await clickEl(mountDiv.querySelector('[data-testid="project-switcher-trigger"]')!);
        await clickEl(mountDiv.querySelector(`[data-testid="project-item-${secondId}"]`)!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), secondId);
        assert.equal(sp.get('stage'), 'ontology');

        // Return to Hub -> both ?project= and ?stage= are removed from URL
        await clickEl(mountDiv.querySelector('[data-testid="topnav-return-hub-btn"]')!);
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), null);
        assert.equal(sp.get('stage'), null);
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?cover=0&view=workbench&project=case-04-east-alley&stage=sources' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });
});

test('R3-03 App & MissingBlobRestoreBanner: distinguishes duplicate filenames by sourceId, rebinds in place via POST rebind-blob without AddSourceModal, preserves source count, and auto-dismisses when complete', async () => {
  const prevFetch = globalThis.fetch;
  await withDomEnvironment(
    async ({ container, selectFile }) => {
      const seed = createInitialStudioState();
      const projectId = 'proj-r303';
      const initialSources = [
        {
          id: 'src-dup-1',
          title: 'Alley Photo North',
          filename: 'test.png',
          modality: 'image' as const,
          included: true,
          meta: 'PNG',
          summary: 'North corner',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-dup-2',
          title: 'Alley Photo South',
          filename: 'test.png',
          modality: 'image' as const,
          included: true,
          meta: 'PNG',
          summary: 'South corner',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-txt-3',
          title: 'Field Note',
          filename: 'note.txt',
          modality: 'document' as const,
          included: true,
          meta: 'TXT',
          summary: 'Text note',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: false,
        },
      ];

      let liveSources = initialSources.map((s) => ({ ...s }));
      const rebindCalls: Array<{ url: string; fileName: string }> = [];

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: [
              {
                id: projectId,
                title: 'Duplicate Filenames Study',
                description: '',
                caseDossierTitle: 'Duplicate Filenames Study',
                isCase04Seed: false,
                isActive: true,
                activeStage: 'studio',
                sourceCount: 3,
                sliceCount: 0,
                nodeCount: 0,
                edgeCount: 0,
                createdAt: '2026-12-16T00:00:00.000Z',
                updatedAt: '2026-12-16T00:00:00.000Z',
              },
            ],
            activeProjectId: projectId,
            workspace: {
              ...seed,
              projectId,
              projectTitle: 'Duplicate Filenames Study',
              caseDossierTitle: 'Duplicate Filenames Study',
              isCase04Seed: false,
              stage: 'studio',
              agentDrawerOpen: false,
              sources: liveSources,
              slices: [],
              canonicalNodes: [],
              mentions: [],
              relations: [],
              agentMessages: [],
            },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
        if (url === '/api/google-drive/auth/status') {
          return makeDriveJsonRes({
            configured: true,
            connected: false,
            authInProgress: false,
            user: null,
            scopes: [],
            configSource: 'bundled',
          });
        }
        const rebindMatch = /^\/api\/projects\/([^/]+)\/sources\/([^/]+)\/rebind-blob$/.exec(url);
        if (rebindMatch && init?.method === 'POST') {
          const sourceId = decodeURIComponent(rebindMatch[2]!);
          const fd = init.body as FormData;
          const uploadedFile = fd.get('file') as File;
          rebindCalls.push({ url, fileName: uploadedFile.name });
          liveSources = liveSources.map((s) =>
            s.id === sourceId
              ? {
                  ...s,
                  hasBlob: true,
                  missingOriginalBlob: false,
                  imageUrl: `/api/projects/${projectId}/sources/${sourceId}/media`,
                }
              : s,
          );
          const remaining = liveSources
            .filter((s) => s.missingOriginalBlob && !s.hasBlob)
            .map((s) => ({
              sourceId: s.id,
              title: s.title,
              fileName: s.filename,
            }));
          const updatedSource = liveSources.find((s) => s.id === sourceId)!;
          return makeDriveJsonRes({
            ok: true,
            projectId,
            sourceId,
            source: updatedSource,
            workspace: {
              ...seed,
              projectId,
              projectTitle: 'Duplicate Filenames Study',
              caseDossierTitle: 'Duplicate Filenames Study',
              isCase04Seed: false,
              stage: 'studio',
              agentDrawerOpen: false,
              sources: liveSources,
              slices: [],
              canonicalNodes: [],
              mentions: [],
              relations: [],
              agentMessages: [],
            },
            missingBlobSources: remaining,
            missingBlobSourceCount: remaining.length,
          });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        const banner = mountDiv.querySelector('[data-testid="missing-blob-restore-banner"]');
        assert.ok(banner);
        const items = banner.querySelectorAll('[data-testid="missing-blob-reupload-item"]');
        assert.equal(items.length, 2);
        assert.ok(items[0]!.textContent.includes('test.png'));
        assert.ok(items[0]!.textContent.includes('src-dup-1'));
        assert.ok(items[1]!.textContent.includes('test.png'));
        assert.ok(items[1]!.textContent.includes('src-dup-2'));

        // Rebind src-dup-1 only
        const input1 = mountDiv.querySelector(
          '[data-testid="missing-blob-file-input-src-dup-1"]',
        ) as TestDomInputElement;
        assert.ok(input1);
        await selectFile(
          input1,
          new File(['north-png'], 'north-replacement.png', { type: 'image/png' }),
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        assert.equal(rebindCalls.length, 1);
        assert.equal(rebindCalls[0]!.url, `/api/projects/${projectId}/sources/src-dup-1/rebind-blob`);
        assert.equal(
          mountDiv.querySelector('[data-testid="upload-dropzone"]'),
          null,
          'In-place rebind must NEVER open AddSourceModal',
        );
        assert.equal(liveSources.length, 3, 'Source count must stay N -> N');
        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-reupload-btn-src-dup-1"]'),
          null,
          'Rebound source src-dup-1 must be removed from banner',
        );
        assert.ok(
          mountDiv.querySelector('[data-testid="missing-blob-reupload-btn-src-dup-2"]'),
          'Remaining missing source src-dup-2 must stay visible in banner',
        );

        // Rebind src-dup-2 -> banner auto-dismisses cleanly
        const input2 = mountDiv.querySelector(
          '[data-testid="missing-blob-file-input-src-dup-2"]',
        ) as TestDomInputElement;
        assert.ok(input2);
        await selectFile(
          input2,
          new File(['south-png'], 'south-replacement.png', { type: 'image/png' }),
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        assert.equal(rebindCalls.length, 2);
        assert.equal(rebindCalls[1]!.url, `/api/projects/${projectId}/sources/src-dup-2/rebind-blob`);
        assert.equal(liveSources.length, 3);
        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-restore-banner"]'),
          null,
          'Banner must dismiss automatically after all missing blobs are rebound',
        );
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?cover=0&view=workbench' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });
});

test('R3-04 SourcesStage: image selection marquee is bg-transparent with opaque #1072C3/#FFFFFF borders and zero rgba blue fill, and failedImageIds resets on rebound URL', async () => {
  const imgSourceBase = {
    id: 'src-img-r304',
    title: 'Alley Relay Photo',
    filename: 'relay.png',
    modality: 'image' as const,
    included: true,
    meta: 'PNG',
    summary: 'Relay box photo',
    dateRecorded: '2026-12-16',
    imageUrl: '/api/projects/p-r304/sources/src-img-r304/media?v=broken',
    regions: [
      { id: 'reg-1', x: 10, y: 12, w: 30, h: 25, label: 'Relay Cabinet', caption: 'Dusk relay latch' },
      { id: 'reg-2', x: 55, y: 40, w: 20, h: 20, label: 'Lamp Bracket', caption: 'Unlit mast' },
    ],
  };
  const imgSlice = {
    id: 'SLC-IMG-R304',
    sourceId: 'src-img-r304',
    anchorId: 'ANC-IMG-R304',
    anchorKind: 'image_region' as const,
    method: 'image_region' as const,
    locator: 'Box #1',
    regionId: 'reg-1',
    headline: 'Relay Cabinet Region',
    summary: 'Relay inspection',
    fields: [],
    signals: [],
    themes: [],
    boundary: 'Visual boundary.',
    focused: true,
  };

  const html = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'en', setLocale: () => {} },
      React.createElement(SourcesStage, {
        projectId: 'p-r304',
        sources: [imgSourceBase],
        slices: [imgSlice],
        highlightedSliceId: 'SLC-IMG-R304',
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: () => {},
        onResetFilters: () => {},
      }),
    ),
  );

  assert.match(html, /data-testid="image-region-marquee-active"/);
  assert.match(html, /data-testid="image-region-marquee"/);
  assert.match(html, /border-\[#1072C3\]/);
  assert.match(html, /shadow-\[0_0_0_1px_#FFFFFF\]/);
  assert.match(html, /dark:shadow-\[0_0_0_1px_#0F1115\]/);
  assert.match(html, /bg-transparent/);
  assert.match(html, /background-color:transparent/);
  assert.match(html, /transform-gpu/);
  assert.equal(/rgba\(18,\s*88,\s*220/i.test(html), false);
  assert.equal(/rgba\(17,\s*19,\s*24,\s*0\.20\)/i.test(html), false);
  assert.equal(/backdrop-filter|backdrop-blur/i.test(html), false);

  // DOM check: after onError marks broken URL as failed, updating imageUrl (rebind) immediately renders <img>
  await withDomEnvironment(async ({ container }) => {
    const { createRoot } = await import('react-dom/client');
    const mountDiv = container.ownerDocument.createElement('div');
    container.appendChild(mountDiv);
    const stageRoot = createRoot(mountDiv as unknown as Element);

    const renderStage = async (imageUrl: string) => {
      await act(async () => {
        stageRoot.render(
          React.createElement(
            LocaleProvider,
            { locale: 'en', setLocale: () => {} },
            React.createElement(SourcesStage, {
              projectId: 'p-r304',
              sources: [{ ...imgSourceBase, imageUrl }],
              slices: [imgSlice],
              highlightedSliceId: 'SLC-IMG-R304',
              sourceFilterId: null,
              modalityFilter: null,
              signalFilterId: null,
              activeSliceTheme: 'all',
              onUpdateFilters: () => {},
              onResetFilters: () => {},
            }),
          ),
        );
      });
    };

    try {
      await renderStage('/api/projects/p-r304/sources/src-img-r304/media?v=broken');
      const brokenImg = mountDiv.querySelector('img');
      assert.ok(brokenImg);
      await act(async () => {
        brokenImg.dispatchEvent(new TestDomEvent('error', { bubbles: false }));
      });
      assert.equal(mountDiv.querySelector('img'), null, 'Broken image falls back to placeholder');

      await renderStage('/api/projects/p-r304/sources/src-img-r304/media?v=rebound');
      const reboundImg = mountDiv.querySelector('img');
      assert.ok(reboundImg, 'Rebound image URL must render <img> immediately without getting stuck on old error');
      assert.equal(
        reboundImg.getAttribute('src'),
        '/api/projects/p-r304/sources/src-img-r304/media?v=rebound',
      );
    } finally {
      await act(async () => {
        stageRoot.unmount();
      });
    }
  });
});

test('R2-06 contrast & zero-purple: placeholder tokens, tension stroke #B45309, and component classes comply', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
  assert.match(css, /--ink-placeholder:\s*#575b63;/i);
  assert.match(css, /--ink-placeholder:\s*#9ca0a6;/i);
  assert.match(css, /--tension-stroke:\s*#b45309;/i);
  assert.match(css, /input::placeholder,\s*textarea::placeholder\s*\{[\s\S]*color:\s*var\(--ink-placeholder\);\s*opacity:\s*1;/i);
  assert.match(css, /\.fn-hub-search input::placeholder\s*\{[\s\S]*color:\s*var\(--ink-placeholder\);\s*opacity:\s*1;/i);

  const addSourceSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AddSourceModal.tsx'), 'utf8');
  assert.equal((addSourceSrc.match(/placeholder:text-\[var\(--ink-placeholder\)\] placeholder:opacity-100/g) ?? []).length >= 3, true);

  const setupSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/SidekickModelSetupCard.tsx'), 'utf8');
  const apiKeyIdx = setupSrc.indexOf('id="fn-local-deploy-api-key"');
  assert.ok(apiKeyIdx >= 0);
  const apiKeyBlock = setupSrc.slice(apiKeyIdx, setupSrc.indexOf('fn-local-deploy-timeout', apiKeyIdx));
  assert.match(apiKeyBlock, /placeholder:text-\[var\(--ink-placeholder\)\] placeholder:opacity-100/);

  const graphSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/GraphStudioStage.tsx'), 'utf8');
  assert.match(graphSrc, /stroke-\[#B45309\] dark:stroke-\[#FBBF24\]/);
  assert.equal(/stroke-\[#F59E0B\]/.test(graphSrc), false);
});

test('R4-01 App & MissingBlobRestoreBanner: resolveRebindFileAccept covers all 5 families, populates modality, applies per-item accept, keeps banner intact on 422 INCOMPATIBLE_MEDIA_TYPE, and succeeds on subsequent valid upload', async () => {
  // 1. Unit assertions for resolveRebindFileAccept across all 5 families (explicit + omitted modality)
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-img', title: 'Photo', modality: 'image' }),
    'image/*,.png,.jpg,.jpeg,.webp',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-pdf-1', title: 'Report', modality: 'document', mimeType: 'application/pdf' }),
    '.pdf,application/pdf',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-pdf-2', title: 'Report', modality: 'document', fileName: 'audit.pdf' }),
    '.pdf,application/pdf',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-pdf-3', title: 'Audit.PDF', modality: 'document' }),
    '.pdf,application/pdf',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-aud', title: 'Interview', modality: 'audio' }),
    'audio/*,.mp3,.wav,.m4a,.ogg,.flac',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-vid', title: 'Walkthrough', modality: 'video' }),
    'video/*,.mp4,.webm,.mov',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 's-txt', title: 'Notes', modality: 'document', fileName: 'notes.txt', mimeType: 'text/plain' }),
    '.txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv',
  );
  // Omitted modality inference
  assert.equal(
    resolveRebindFileAccept({ sourceId: 'o-img', title: 'Snap', fileName: 'snap.webp' }),
    'image/*,.png,.jpg,.jpeg,.webp',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 'o-pdf', title: 'Doc', mimeType: 'application/pdf' }),
    '.pdf,application/pdf',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 'o-aud', title: 'Voice', mimeType: 'audio/mpeg' }),
    'audio/*,.mp3,.wav,.m4a,.ogg,.flac',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 'o-vid', title: 'Clip', fileName: 'clip.mov' }),
    'video/*,.mp4,.webm,.mov',
  );
  assert.equal(
    resolveRebindFileAccept({ sourceId: 'o-txt', title: 'Memo', fileName: 'memo.md', mimeType: 'text/markdown' }),
    '.txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv',
  );

  // 2. deriveActiveMissingBlobSources always populates modality (preferring hydrated s.modality or info.modality)
  const derivedWithModality = deriveActiveMissingBlobSources({
    activeProjectId: 'p-mod',
    sources: [
      { id: 'm1', title: 'Photo', filename: 'photo.png', modality: 'image', hasBlob: false, missingOriginalBlob: true },
      { id: 'm2', title: 'Clip', filename: 'clip.mp4', hasBlob: false, missingOriginalBlob: true },
    ],
    restoredMissingBlobInfo: {
      projectId: 'p-mod',
      sources: [
        { sourceId: 'm1', title: 'Photo', fileName: 'photo.png', modality: 'document' },
        { sourceId: 'm2', title: 'Clip', fileName: 'clip.mp4', modality: 'video' },
        { sourceId: 'm3', title: 'Audio', fileName: 'rec.m4a', modality: 'audio' },
        { sourceId: 'm4', title: 'PDF', fileName: 'doc.pdf' },
      ],
    },
  });
  assert.equal(derivedWithModality.find((x) => x.sourceId === 'm1')?.modality, 'image');
  assert.equal(derivedWithModality.find((x) => x.sourceId === 'm2')?.modality, 'video');
  assert.equal(derivedWithModality.find((x) => x.sourceId === 'm3')?.modality, 'audio');
  assert.equal(derivedWithModality.find((x) => x.sourceId === 'm4')?.modality, 'document');

  // 3. DOM test: per-item accept on all 5 families, non-destructive 422 error handling, and clean recovery
  const prevFetch = globalThis.fetch;
  await withDomEnvironment(
    async ({ container, selectFile }) => {
      const seed = createInitialStudioState();
      const projectId = 'proj-r401';
      let liveSources = [
        {
          id: 'src-img',
          title: 'Alley Photo',
          filename: 'photo.png',
          modality: 'image' as const,
          mimeType: 'image/png',
          included: true,
          meta: 'PNG',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-pdf',
          title: 'Audit Report',
          filename: 'report.pdf',
          modality: 'document' as const,
          mimeType: 'application/pdf',
          included: true,
          meta: 'PDF',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-aud',
          title: 'Resident Audio',
          filename: 'interview.m4a',
          modality: 'audio' as const,
          mimeType: 'audio/mp4',
          included: true,
          meta: 'M4A',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-vid',
          title: 'Walk Video',
          filename: 'walk.mp4',
          modality: 'video' as const,
          mimeType: 'video/mp4',
          included: true,
          meta: 'MP4',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
        {
          id: 'src-txt',
          title: 'Field Log',
          filename: 'field.md',
          modality: 'document' as const,
          mimeType: 'text/markdown',
          included: true,
          meta: 'MD',
          summary: '',
          dateRecorded: '2026-12-16',
          hasBlob: false,
          missingOriginalBlob: true,
        },
      ];

      let rebindAttempt = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: [
              {
                id: projectId,
                title: 'R4-01 Multi-Modality',
                description: '',
                caseDossierTitle: 'R4-01 Multi-Modality',
                isCase04Seed: false,
                isActive: true,
                activeStage: 'studio',
                sourceCount: 5,
                sliceCount: 0,
                nodeCount: 0,
                edgeCount: 0,
                createdAt: '2026-12-16T00:00:00.000Z',
                updatedAt: '2026-12-16T00:00:00.000Z',
              },
            ],
            activeProjectId: projectId,
            workspace: {
              ...seed,
              projectId,
              projectTitle: 'R4-01 Multi-Modality',
              caseDossierTitle: 'R4-01 Multi-Modality',
              isCase04Seed: false,
              stage: 'studio',
              agentDrawerOpen: false,
              sources: liveSources,
              slices: [],
              canonicalNodes: [],
              mentions: [],
              relations: [],
              agentMessages: [],
            },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
        if (url === '/api/google-drive/auth/status') {
          return makeDriveJsonRes({
            configured: true,
            connected: false,
            authInProgress: false,
            user: null,
            scopes: [],
            configSource: 'bundled',
          });
        }
        if (url === `/api/projects/${projectId}/sources/src-img/rebind-blob` && init?.method === 'POST') {
          rebindAttempt += 1;
          const fd = init.body as FormData;
          const uploaded = fd.get('file') as File;
          if (uploaded.type === 'text/plain' || uploaded.name.endsWith('.txt')) {
            return makeDriveJsonRes(
              {
                errorCode: 'INCOMPATIBLE_MEDIA_TYPE',
                code: 'INCOMPATIBLE_MEDIA_TYPE',
                expectedModality: 'image',
                expectedMediaFamily: 'image',
                actualMediaFamily: 'text',
                actualMimeType: 'text/plain',
                message: 'Incompatible attachment type for image source "Alley Photo": expected image, got text/plain.',
              },
              422,
            );
          }
          liveSources = liveSources.map((s) =>
            s.id === 'src-img'
              ? { ...s, hasBlob: true, missingOriginalBlob: false, imageUrl: `/api/projects/${projectId}/sources/src-img/media` }
              : s,
          );
          const remaining = liveSources
            .filter((s) => s.missingOriginalBlob && !s.hasBlob)
            .map((s) => ({
              sourceId: s.id,
              title: s.title,
              modality: s.modality,
              fileName: s.filename,
              mimeType: s.mimeType,
            }));
          return makeDriveJsonRes({
            ok: true,
            projectId,
            sourceId: 'src-img',
            source: liveSources.find((s) => s.id === 'src-img')!,
            workspace: {
              ...seed,
              projectId,
              projectTitle: 'R4-01 Multi-Modality',
              caseDossierTitle: 'R4-01 Multi-Modality',
              isCase04Seed: false,
              stage: 'studio',
              agentDrawerOpen: false,
              sources: liveSources,
              slices: [],
              canonicalNodes: [],
              mentions: [],
              relations: [],
              agentMessages: [],
            },
            missingBlobSources: remaining,
            missingBlobSourceCount: remaining.length,
          });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-file-input-src-img"]')?.getAttribute('accept'),
          'image/*,.png,.jpg,.jpeg,.webp',
        );
        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-file-input-src-pdf"]')?.getAttribute('accept'),
          '.pdf,application/pdf',
        );
        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-file-input-src-aud"]')?.getAttribute('accept'),
          'audio/*,.mp3,.wav,.m4a,.ogg,.flac',
        );
        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-file-input-src-vid"]')?.getAttribute('accept'),
          'video/*,.mp4,.webm,.mov',
        );
        assert.equal(
          mountDiv.querySelector('[data-testid="missing-blob-file-input-src-txt"]')?.getAttribute('accept'),
          '.txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv',
        );

        // Upload incompatible .txt file to image source -> 422 error shown, banner & button stay intact
        const imgInput = mountDiv.querySelector('[data-testid="missing-blob-file-input-src-img"]') as TestDomInputElement;
        await selectFile(imgInput, new File(['oops text'], 'wrong.txt', { type: 'text/plain' }));
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        assert.equal(rebindAttempt, 1);
        const errEl = mountDiv.querySelector('[data-testid="missing-blob-rebind-error"]');
        assert.ok(errEl, 'Expected missing-blob-rebind-error on HTTP 422');
        assert.match(errEl.textContent, /expected image, got text\/plain/i);
        assert.ok(mountDiv.querySelector('[data-testid="missing-blob-restore-banner"]'));
        const retryBtn = mountDiv.querySelector('[data-testid="missing-blob-reupload-btn-src-img"]') as TestDomElement;
        assert.ok(retryBtn, 'Target source reupload button must remain intact after 422');
        assert.equal(retryBtn.disabled, false);
        assert.equal(liveSources.find((s) => s.id === 'src-img')?.hasBlob, false);

        // Subsequent valid image upload clears error and removes src-img from missing list
        await selectFile(imgInput, new File(['png-bytes'], 'valid.png', { type: 'image/png' }));
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });

        assert.equal(rebindAttempt, 2);
        assert.equal(mountDiv.querySelector('[data-testid="missing-blob-rebind-error"]'), null);
        assert.equal(mountDiv.querySelector('[data-testid="missing-blob-reupload-btn-src-img"]'), null);
        assert.ok(mountDiv.querySelector('[data-testid="missing-blob-reupload-btn-src-pdf"]'));
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?cover=0&view=workbench' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });
});

test('R4-02 App & URL Sync: studio -> create_new/overwrite_existing restore of sources backup updates URL to stage=sources, create empty updates URL to stage=sources, onSelectStage updates unconditionally, Return to Hub clears both project and stage, and clean boot stays unpolluted', async () => {
  const prevFetch = globalThis.fetch;

  // Scenario A: studio -> create_new restore (sources), stage tab switch, overwrite_existing restore (sources), create blank project (sources), Return to Hub
  await withDomEnvironment(
    async ({ win, container, clickEl, clickRadio, typeInput }) => {
      resetDriveAuthStateForTest();
      resetDriveClientForTest();

      const seed = createInitialStudioState();
      const startId = 'proj-start-studio';
      const restoredNewId = 'proj-restored-sources-new';
      const createdEmptyId = 'proj-empty-r402';

      let currentProjects = [
        {
          id: startId,
          title: 'Studio Start Study',
          description: '',
          caseDossierTitle: 'Studio Start Study',
          isCase04Seed: false,
          isActive: true,
          activeStage: 'studio',
          sourceCount: 1,
          sliceCount: 2,
          nodeCount: 1,
          edgeCount: 0,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
      ];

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
            accessToken: 'tok-r402',
            expiresAt: Date.now() + 3600_000,
          });
        }
        throw new Error(`Unexpected auth URL: ${url}`);
      });
      await refreshDriveAuthStatus();
      await getGoogleDriveAccessToken();

      const sourcesBackupBundle = {
        formatVersion: 'fieldnotes-project-export-v1',
        version: '1.0',
        exportedAt: '2026-12-16T00:00:00.000Z',
        project: {
          id: 'bak-sources-origin',
          title: 'Restored Sources Backup',
          description: '',
          caseDossierTitle: 'Restored Sources Backup',
          isCase04Seed: false,
          activeStage: 'sources',
          activeLensId: null,
          ontologyColdStart: true,
          schemaVersion: 2,
          embeddingModelId: null,
          uiState: {},
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        themes: [],
        sources: [],
        sourceAnchors: [],
        slices: [],
        ontologyPool: { entityTypes: [], relationTypes: [], lenses: [], memberships: [] },
        knowledgeGraph: { canonicalNodes: [], mentions: [], relations: [], tripleSlices: [], overrides: [] },
        artifacts: [],
        agentMessages: [],
      } as unknown as ProjectExportBundle;

      setDriveClientFetchForTest(async (input) => {
        const url = String(input);
        if (url.includes('/files/bak-sources?alt=media')) {
          return new Response(JSON.stringify(sourcesBackupBundle), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const q = new URL(url).searchParams.get('q') ?? '';
        if (q.includes('name = ')) return makeDriveJsonRes({ files: [] });
        return makeDriveJsonRes({
          files: [{ id: 'bak-sources', name: 'sources-backup.json', mimeType: 'application/json' }],
        });
      });

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: currentProjects,
            activeProjectId: startId,
            workspace: {
              ...seed,
              projectId: startId,
              projectTitle: 'Studio Start Study',
              caseDossierTitle: 'Studio Start Study',
              isCase04Seed: false,
              stage: 'studio',
              sources: [],
              slices: [],
            },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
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
        if (url === '/api/projects/import' && init?.method === 'POST') {
          const parsedBody = JSON.parse(String(init.body ?? '{}')) as ImportProjectRequest;
          const isOverwrite = parsedBody.mode === 'overwrite_existing';
          const targetId = isOverwrite ? (parsedBody.targetProjectId ?? startId) : restoredNewId;
          const summaryProject = {
            id: targetId,
            title: isOverwrite ? 'Overwritten Sources Study' : 'Restored Sources Backup',
            description: '',
            caseDossierTitle: isOverwrite ? 'Overwritten Sources Study' : 'Restored Sources Backup',
            isCase04Seed: false,
            isActive: true,
            activeStage: 'sources',
            sourceCount: 0,
            sliceCount: 0,
            nodeCount: 0,
            edgeCount: 0,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          };
          if (!isOverwrite) {
            currentProjects = [
              ...currentProjects.map((p) => ({ ...p, isActive: false })),
              summaryProject,
            ];
          } else {
            currentProjects = currentProjects.map((p) =>
              p.id === targetId ? summaryProject : { ...p, isActive: false },
            );
          }
          return makeDriveJsonRes({
            project: summaryProject,
            workspace: {
              ...seed,
              projectId: targetId,
              projectTitle: summaryProject.title,
              caseDossierTitle: summaryProject.title,
              isCase04Seed: false,
              stage: 'sources',
              sources: [],
              slices: [],
            },
            summary: {
              mode: isOverwrite ? 'overwrite_existing' : 'create_new',
              projectId: targetId,
              sourceCount: 0,
              sliceCount: 0,
              nodeCount: 0,
              edgeCount: 0,
              artifactCount: 0,
              messageCount: 0,
              missingBlobSourceCount: 0,
              missingBlobSources: [],
            },
            missingBlobSources: [],
          });
        }
        if (url === '/api/projects' && init?.method === 'POST') {
          const emptyProj = {
            id: createdEmptyId,
            title: 'Fresh Blank Study',
            description: '',
            caseDossierTitle: 'Fresh Blank Study',
            isCase04Seed: false,
            isActive: true,
            activeStage: 'sources',
            sourceCount: 0,
            sliceCount: 0,
            nodeCount: 0,
            edgeCount: 0,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          };
          currentProjects = [
            emptyProj,
            ...currentProjects.map((p) => ({ ...p, isActive: false })),
          ];
          return makeDriveJsonRes({
            project: emptyProj,
            workspace: {
              ...seed,
              projectId: createdEmptyId,
              projectTitle: 'Fresh Blank Study',
              caseDossierTitle: 'Fresh Blank Study',
              isCase04Seed: false,
              stage: 'sources',
              sources: [],
              slices: [],
            },
          });
        }
        if (url === '/api/projects') {
          return makeDriveJsonRes({
            projects: currentProjects,
            activeProjectId: currentProjects.find((p) => p.isActive)?.id ?? startId,
          });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        let sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), startId);
        assert.equal(sp.get('stage'), 'studio');

        // 1. studio -> create_new restore of sources backup -> ?project=<newId>&stage=sources
        await clickEl(mountDiv.querySelector('[data-testid="project-switcher-trigger"]')!);
        await clickEl(mountDiv.querySelector('[data-testid="project-drive-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });
        await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-bak-sources"]')!);
        await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), restoredNewId);
        assert.equal(sp.get('stage'), 'sources');

        // 2. Switch to studio stage via stage tab, then overwrite_existing restore of sources backup -> ?project=<restoredNewId>&stage=sources
        await clickEl(mountDiv.querySelector('#desktop-stage-studio')!);
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), restoredNewId);
        assert.equal(sp.get('stage'), 'studio');

        await clickEl(mountDiv.querySelector('[data-testid="project-switcher-trigger"]')!);
        await clickEl(mountDiv.querySelector('[data-testid="project-drive-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });
        await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-bak-sources"]')!);
        await clickRadio(mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement);
        await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), restoredNewId);
        assert.equal(sp.get('stage'), 'sources');

        // 3. Switch to studio, then create empty project via TopNav switcher -> ?project=<emptyId>&stage=sources
        await clickEl(mountDiv.querySelector('#desktop-stage-studio')!);
        assert.equal(new URLSearchParams((win.location as { search: string }).search).get('stage'), 'studio');

        await clickEl(mountDiv.querySelector('[data-testid="project-switcher-trigger"]')!);
        const newProjInput = mountDiv.querySelector('[data-testid="new-project-input"]') as TestDomInputElement;
        await typeInput(newProjInput, 'Fresh Blank Study');
        await clickEl(mountDiv.querySelector('[data-testid="create-project-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), createdEmptyId);
        assert.equal(sp.get('stage'), 'sources');

        // 4. Return to Hub clears BOTH project and stage
        await clickEl(mountDiv.querySelector('[data-testid="topnav-return-hub-btn"]')!);
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), null);
        assert.equal(sp.get('stage'), null);
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?cover=0&view=workbench&project=proj-start-studio&stage=studio' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });

  // Scenario B: onSelectStage updates URL unconditionally even when started without ?project= or ?stage=
  await withDomEnvironment(
    async ({ win, container, clickEl }) => {
      const seed = createInitialStudioState();
      const projId = 'proj-unconditional-stage';
      const projSummary = {
        id: projId,
        title: 'Unconditional Stage Sync',
        description: '',
        caseDossierTitle: 'Unconditional Stage Sync',
        isCase04Seed: false,
        isActive: true,
        activeStage: 'sources',
        sourceCount: 0,
        sliceCount: 0,
        nodeCount: 0,
        edgeCount: 0,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: [projSummary],
            activeProjectId: projId,
            workspace: { ...seed, projectId: projId, stage: 'sources', sources: [], slices: [] },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
        if (url === '/api/projects') {
          return makeDriveJsonRes({
            projects: [projSummary],
            activeProjectId: projId,
          });
        }
        if (url === '/api/google-drive/auth/status') {
          return makeDriveJsonRes({ configured: true, connected: false, authInProgress: false, user: null, scopes: [], configSource: 'bundled' });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        await clickEl(mountDiv.querySelector('#desktop-stage-studio')!);
        let sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), projId);
        assert.equal(sp.get('stage'), 'studio');

        await clickEl(mountDiv.querySelector('#desktop-stage-synthesis')!);
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), projId);
        assert.equal(sp.get('stage'), 'synthesis');

        // Keyboard ArrowRight wraps synthesis -> sources and updates URL
        await act(async () => {
          const dispatch = win.dispatchEvent as ((ev: unknown) => void) | undefined;
          if (dispatch) {
            dispatch(new TestDomEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
          }
        });
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), projId);
        assert.equal(sp.get('stage'), 'sources');

        // Also verify Return to Hub clears both project and stage
        await clickEl(mountDiv.querySelector('[data-testid="topnav-return-hub-btn"]')!);
        sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), null);
        assert.equal(sp.get('stage'), null);
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?cover=0&view=workbench' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });

  // Scenario C: Clean / initial boot NEVER pollutes URL with ?project= on Cover or Hub
  await withDomEnvironment(
    async ({ win, container, clickEl }) => {
      const seed = createInitialStudioState();
      const cleanProj = {
        id: 'proj-clean-boot',
        title: 'Clean Boot Project',
        description: '',
        caseDossierTitle: 'Clean Boot Project',
        isCase04Seed: false,
        isActive: true,
        activeStage: 'studio',
        sourceCount: 0,
        sliceCount: 0,
        nodeCount: 0,
        edgeCount: 0,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: [cleanProj],
            activeProjectId: 'proj-clean-boot',
            workspace: { ...seed, projectId: 'proj-clean-boot', stage: 'studio', sources: [], slices: [] },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
        if (url === '/api/projects') {
          return makeDriveJsonRes({ projects: [cleanProj], activeProjectId: 'proj-clean-boot' });
        }
        if (url === '/api/google-drive/auth/status') {
          return makeDriveJsonRes({ configured: true, connected: false, authInProgress: false, user: null, scopes: [], configSource: 'bundled' });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        assert.equal((win.location as { search: string }).search, '', 'Cover must not pollute clean / with ?project=');
        await clickEl(mountDiv.querySelector('[data-testid="kinetic-cover-enter-btn"]')!);
        await act(async () => {
          await new Promise((r) => setTimeout(r, 200));
        });
        assert.ok(mountDiv.querySelector('[data-testid="project-hub-view"]'), 'Expected ProjectHub after exiting Cover');
        assert.equal((win.location as { search: string }).search, '', 'Hub must not pollute clean / with ?project=');
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });

  // Scenario D: Deep link ?project=proj-deep-r402&stage=studio activates requested project and respects stage=studio on reload
  await withDomEnvironment(
    async ({ win, container }) => {
      const seed = createInitialStudioState();
      const firstId = 'proj-first-r402';
      const deepId = 'proj-deep-r402';
      const deepProjects = [
        {
          id: firstId,
          title: 'First Study',
          description: '',
          caseDossierTitle: 'First Study',
          isCase04Seed: false,
          isActive: true,
          activeStage: 'sources',
          sourceCount: 0,
          sliceCount: 0,
          nodeCount: 0,
          edgeCount: 0,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        {
          id: deepId,
          title: 'Deep Link Study',
          description: '',
          caseDossierTitle: 'Deep Link Study',
          isCase04Seed: false,
          isActive: false,
          activeStage: 'sources',
          sourceCount: 0,
          sliceCount: 0,
          nodeCount: 0,
          edgeCount: 0,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
      ];
      let activatedDeep = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return makeDriveJsonRes({
            projects: deepProjects,
            activeProjectId: firstId,
            workspace: { ...seed, projectId: firstId, stage: 'sources', sources: [], slices: [] },
            modelStatus: {
              configured: true,
              allSlotsConfigured: true,
              slots: {},
              providers: [],
              codexCli: { installed: false, loggedIn: false, authMode: 'none', statusText: '', eligibleSlots: [], loginHint: '' },
              envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
              complianceNotice: { headline: '', summary: '', prohibitedChannelWarning: '', recommendedChannels: [] },
            },
          });
        }
        if (url === `/api/projects/${deepId}/activate` && init?.method === 'POST') {
          activatedDeep = true;
          return makeDriveJsonRes({
            activeProjectId: deepId,
            workspace: { ...seed, projectId: deepId, projectTitle: 'Deep Link Study', caseDossierTitle: 'Deep Link Study', stage: 'sources', sources: [], slices: [] },
          });
        }
        if (url === '/api/google-drive/auth/status') {
          return makeDriveJsonRes({ configured: true, connected: false, authInProgress: false, user: null, scopes: [], configSource: 'bundled' });
        }
        return makeDriveJsonRes({});
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const appRoot = createRoot(mountDiv as unknown as Element);

      try {
        await act(async () => {
          appRoot.render(React.createElement(ThemeProvider, null, React.createElement(App)));
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });

        assert.equal(activatedDeep, true);
        const sp = new URLSearchParams((win.location as { search: string }).search);
        assert.equal(sp.get('project'), deepId);
        assert.equal(sp.get('stage'), 'studio');
        assert.equal(mountDiv.querySelector('#desktop-stage-studio')?.getAttribute('aria-selected'), 'true');
      } finally {
        await act(async () => {
          appRoot.unmount();
        });
      }
    },
    { search: '?project=proj-deep-r402&stage=studio' },
  ).finally(() => {
    globalThis.fetch = prevFetch;
  });
});




