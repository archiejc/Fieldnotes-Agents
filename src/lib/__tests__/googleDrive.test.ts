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
import App, {
  MissingBlobRestoreBanner,
  deriveActiveMissingBlobSources,
} from '../../App';
import { ApiHttpError, createApiClient } from '../../api/client';
import { LocaleProvider } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import { createInitialStudioState, deriveKnowledgeGraph } from '../../domain/workspace';
import {
  MAX_PROJECT_BACKUP_BYTES,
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
  scrollIntoView() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 };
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
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    location: {
      search,
      href: `http://127.0.0.1/${search}`,
      pathname: '/',
      origin: 'http://127.0.0.1',
    },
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

  try {
    await fn({
      doc,
      win,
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

test('R2-03 client.ts: importProjectBackup enforces 50 MB UTF-8 byte budget before fetch, maps HTTP 413 to bilingual 50 MB error, and fetchProjectExport accepts omitted workspace', async () => {
  let fetchCalls = 0;
  const client = createApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('request entity too large', {
        status: 413,
        headers: { 'Content-Type': 'text/plain' },
      });
    },
  });

  // 18M CJK chars = 18M UTF-16 length (< 50M chars) but 54M UTF-8 bytes (> 50 MiB)
  const oversizedCjk = '中'.repeat(18 * 1024 * 1024);
  await assert.rejects(
    () =>
      client.importProjectBackup({
        bundle: {
          formatVersion: 'fieldnotes-project-export-v1',
          version: '1.0',
          exportedAt: '2026-12-16T00:00:00.000Z',
          project: {
            id: 'p-big',
            title: 'Oversized UTF-8 Project',
            description: oversizedCjk,
            caseDossierTitle: 'Oversized UTF-8 Project',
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
        },
        mode: 'create_new',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.match(err.message, /50 MB/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
  assert.equal(fetchCalls, 0, 'Pre-flight byte check must block BEFORE fetch');

  // HTTP 413 raw Express "request entity too large" mapped to actionable bilingual 50 MB message
  const smallBundle = {
    formatVersion: 'fieldnotes-project-export-v1',
    version: '1.0',
    exportedAt: '2026-12-16T00:00:00.000Z',
    project: {
      id: 'p-small',
      title: 'Small Project',
      description: '',
      caseDossierTitle: 'Small Project',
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

  await assert.rejects(
    () => client.importProjectBackup({ bundle: smallBundle, mode: 'create_new' }),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 413);
      assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(/request entity too large/i.test(err.message), false);
      assert.match(err.message, /50 MB/);
      assert.match(err.message, /[\u4e00-\u9fff]/);
      return true;
    },
  );
  assert.equal(fetchCalls, 1);

  // fetchProjectExport accepts omitted workspace/workspaceSnapshot (R2-03 slimmed export)
  const slimClient = createApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    fetchImpl: async () => makeDriveJsonRes(smallBundle),
  });
  const exported = await slimClient.fetchProjectExport('p-small');
  assert.equal(exported.project.id, 'p-small');
  assert.equal(exported.workspace, undefined);
});

test('R2-03 GoogleDriveModal: compacts backup JSON and blocks >50 MB backups on save, overwrite, prepare-restore, and confirm-restore', async () => {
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
          accessToken: 'tok-r203-modal',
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
          id: 'proj-r203',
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

    const oversizedPayload = JSON.stringify(makeBaseBundle('x'.repeat(MAX_PROJECT_BACKUP_BYTES + 1024)));
    // Build a bundle whose create_new request is just under MAX_PROJECT_BACKUP_BYTES,
    // while overwrite_existing with a long targetProjectId pushes it over MAX_PROJECT_BACKUP_BYTES.
    const nearLimitProbe = makeBaseBundle('');
    const probeReqLen = Buffer.byteLength(
      JSON.stringify({ bundle: nearLimitProbe, mode: 'create_new', activate: true }),
      'utf8',
    );
    const fillLen = MAX_PROJECT_BACKUP_BYTES - probeReqLen - 20;
    const edgeBundleJson = JSON.stringify(makeBaseBundle('y'.repeat(fillLen)));
    assert.ok(
      Buffer.byteLength(
        JSON.stringify({ bundle: JSON.parse(edgeBundleJson), mode: 'create_new', activate: true }),
        'utf8',
      ) <= MAX_PROJECT_BACKUP_BYTES,
    );

    let uploadAttemptCount = 0;
    setDriveClientFetchForTest(async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST' || init?.method === 'PATCH') {
        uploadAttemptCount += 1;
        return makeDriveJsonRes({ id: 'uploaded-1', name: 'Budget-Guard-Audit-backup.json' });
      }
      if (url.includes('/files/huge-1?alt=media')) {
        return new Response(oversizedPayload, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/edge-1?alt=media')) {
        return new Response(edgeBundleJson, {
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
          { id: 'edge-1', name: 'edge-backup.json', mimeType: 'application/json' },
        ],
      });
    });

    let buildBackupJsonImpl = async () => oversizedPayload;
    let restoreCalls = 0;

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
              projectId: 'proj-target-very-long-identifier-to-exceed-50mb-budget-boundary-check',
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

      // 1. Save new backup > 50 MB -> blocked with alert showing MB vs 50 MB limit
      await clickEl(mountDiv.querySelector('[data-testid="drive-save-backup-btn"]')!);
      assert.equal(uploadAttemptCount, 0);
      let alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MB/);
      assert.match(alertEl.textContent, /\d+\.\d+\s*MB/);

      // 2. Overwrite backup > 50 MB -> blocked before confirmation dialog
      await clickEl(mountDiv.querySelector('[data-testid="drive-overwrite-backup-btn"]')!);
      assert.equal(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'), null);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MB/);

      // 3. Pretty-printed backup that compacts below 50 MB -> compacted and uploaded cleanly
      buildBackupJsonImpl = async () => JSON.stringify(makeBaseBundle('compactable'), null, 2);
      await clickEl(mountDiv.querySelector('[data-testid="drive-save-backup-btn"]')!);
      assert.equal(uploadAttemptCount, 1);

      // 4. Prepare restore > 50 MB -> blocked before confirmation dialog
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-huge-1"]')!);
      assert.equal(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'), null);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MB/);

      // 5. Edge bundle passes prepare-restore in create_new, but switching to overwrite_existing
      // pushes serialized request over MAX_PROJECT_BACKUP_BYTES and handleConfirmRestoreBackup blocks
      await clickEl(mountDiv.querySelector('[data-testid="drive-restore-backup-edge-1"]')!);
      assert.ok(mountDiv.querySelector('[data-testid="drive-confirm-dialog"]'));
      await clickRadio(
        mountDiv.querySelector('[data-testid="drive-restore-mode-overwrite"]') as TestDomInputElement,
      );
      await clickEl(mountDiv.querySelector('[data-testid="drive-confirm-restore-btn"]')!);
      assert.equal(restoreCalls, 0);
      alertEl = mountDiv.querySelector('[role="alert"]');
      assert.ok(alertEl);
      assert.match(alertEl.textContent, /50 MB/);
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

test('R2-04 App & AgentRail: missing-blob-restore-banner renders outside collapsed AgentRail across stages, navigates to upload on re-upload click, dismisses cleanly, and AgentRail wraps recentPageUpdate without truncate', async () => {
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
        const bannerClass = banner.getAttribute('class') ?? '';
        assert.ok(bannerClass.includes('bg-[var(--tension-tint)]'));
        assert.ok(bannerClass.includes('border-[var(--tension)]'));

        // Re-upload Attachment navigates to Stage 01 sources and opens AddSourceModal
        const reuploadBtn = mountDiv.querySelector('[data-testid="missing-blob-reupload-btn"]');
        assert.ok(reuploadBtn);
        await clickEl(reuploadBtn);
        assert.ok(
          mountDiv.querySelector('[data-testid="upload-dropzone"]'),
          'Clicking Re-upload Attachment should open AddSourceModal on Stage 01',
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
      onReupload: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(bannerHtml, /重新上传附件/);
  assert.match(bannerHtml, /test\.png/);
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

