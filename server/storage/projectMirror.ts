import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import type {
  ProjectSummary,
  ProjectWorkspaceDirStatus,
  SourceModality,
  WorkspaceDirScanCandidate,
  WorkspaceDirScanImportCounts,
  WorkspaceDirSyncSummary,
} from '../../src/domain/apiTypes';
import type { StudioState } from '../../src/domain/workspace';
import { isCloudAuthEnabled } from '../auth/cloudAuth';
import { isPgliteVirtualUri, type AppDatabase } from '../db/client';
import * as schema from '../db/schema';
import {
  DuplicateSourceError,
  computeBufferSha256,
  findActiveDuplicateBySha256,
} from '../db/sourceLifecycle';
import { ProjectNotFoundError } from '../db/workspaceHydrator';
import { isCloudManagedContainer } from '../listenOptions';
import type { SkillRegistry } from '../skills/registry';
import type { ModelRouterInterface, SkillExecutionContext } from '../skills/types';
import { inferMimeTypeFromFilename, normalizeMimeType, type BlobStorageAdapter } from './blobStorage';

const MIRROR_FORMAT_VERSION = 'fieldnotes-project-mirror-v1';
const MIRROR_MANIFEST_VERSION = 1;
const MIRROR_METADATA_FILENAME = 'fieldnotes-project.json';
const MIRROR_MANIFEST_FILENAME = '.fieldnotes-mirror.json';
const MIRROR_KEY_FILENAME = '.mirror.key';
const SOURCES_SUBDIR = 'sources';
const ARTIFACTS_SUBDIR = 'artifacts';
const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_ENTRIES = 500;
const MAX_SCAN_FILE_BYTES = 50 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const VALID_MANIFEST_RELPATH_RE = /^(?:sources|artifacts)\/[^/\\]+$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ALLOWED_SCAN_EXTENSIONS = new Set(
  '.pdf,.txt,.md,.markdown,.csv,.tsv,.mp3,.wav,.m4a,.ogg,.flac,.aac,.jpg,.jpeg,.png,.webp,.gif,.bmp,.mp4,.mov,.webm'.split(','),
);
const BLOCKED_SCAN_EXTENSIONS = new Set(
  '.exe,.dll,.bat,.cmd,.com,.msi,.sh,.bash,.zsh,.ps1,.zip,.tar,.gz,.7z,.rar,.js,.mjs,.cjs,.ts,.tsx,.html,.htm,.wasm,.apk,.dmg,.iso,.jar,.py'.split(','),
);
const SUPPORTED_SCAN_MIMES = new Set([
  'application/pdf', 'application/markdown', 'text/plain', 'text/markdown', 'text/x-markdown', 'text/csv', 'text/tab-separated-values',
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mp4', 'audio/x-m4a', 'audio/ogg',
  'audio/flac', 'audio/x-flac', 'audio/aac', 'audio/x-aac', 'audio/webm', 'image/jpeg', 'image/png', 'image/webp',
  'image/gif', 'image/bmp', 'image/x-ms-bmp', 'video/mp4', 'video/quicktime', 'video/webm',
]);
const SCAN_EXTENSION_MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};
const SYSTEM_REJECT_ROOTS = ['/System', '/Library', '/usr', '/bin', '/sbin', '/etc', '/private/etc'];
const VAR_ROOTS = ['/var', '/private/var'];
const VAR_ALLOWED_CHILDREN = ['/var/folders', '/private/var/folders', '/var/tmp', '/private/var/tmp'];
const USER_COLLECTION_ROOTS = ['/Users', '/home', '/private/Users'];

export class WorkspaceDirError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceDirError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const DESKTOP_CLIENT_HEADER = 'x-fieldnotes-desktop';
export const DESKTOP_TOKEN_HEADER = 'x-fieldnotes-desktop-token';

export interface ProjectWorkspaceDirSupportInput {
  storageMode: 'pglite' | 'postgres';
  blobMode: 'local' | 's3';
  env?: Record<string, string | undefined>;
  desktopRuntime?: boolean;
  explicitDisable?: boolean;
}

export function isProjectWorkspaceDirSupported(input: ProjectWorkspaceDirSupportInput): boolean {
  const env = input.env ?? process.env;
  if (input.explicitDisable === true) return false;
  if (input.storageMode !== 'pglite') return false;
  if (input.blobMode !== 'local') return false;
  if (isCloudAuthEnabled(env)) return false;
  if (isCloudManagedContainer(env)) return false;
  if (env.FIELDNOTES_WORKSPACE_DIR_DISABLED === '1') return false;
  const isDesktop =
    input.desktopRuntime === true ||
    env.FIELDNOTES_DESKTOP_RUNTIME?.trim() === '1' ||
    env.FIELDNOTES_DESKTOP_PACKAGED?.trim() === '1';
  if (!isDesktop) return false;
  return true;
}

interface MirrorManifestEntry {
  kind: 'source' | 'artifact';
  entityId: string;
  relPath: string;
  sha256: string;
  sizeBytes: number;
  writtenAt: string;
}

interface MirrorManifestFile {
  formatVersion: 1;
  projectId: string;
  lastSyncedAt: string;
  metadataSha256: string;
  entries: MirrorManifestEntry[];
  signature: string;
}

export interface MirrorScanImportParams {
  projectId: string;
  mode: 'preview' | 'import';
  relativePaths?: string[];
  modelRouter: ModelRouterInterface;
  skillRegistry: SkillRegistry;
}

export interface MirrorScanImportResult {
  mode: 'preview' | 'import';
  projectId: string;
  workspaceDir: string;
  workspaceDirStatus: ProjectWorkspaceDirStatus;
  candidates: WorkspaceDirScanCandidate[];
  counts: WorkspaceDirScanImportCounts;
  imported?: Array<{ relativePath: string; sourceId: string; title: string; sliceCount: number }>;
  skippedDuplicates?: Array<{ relativePath: string; existingSourceId: string; existingTitle: string }>;
  failed?: Array<{ relativePath: string; error: string }>;
}

export interface CreateProjectMirrorServiceOptions {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  baseDataDir: string;
  pgDataDir: string;
  blobsDir: string;
  secretKeyPath?: string;
  masterKey?: string | Buffer;
  homeDir?: string;
  enabled: boolean;
  desktopToken?: string | null;
}

export interface DesktopRequestLike {
  get?(name: string): string | undefined;
  headers?: Record<string, string | string[] | undefined>;
}

export interface ProjectMirrorService {
  readonly enabled: boolean;
  isRequestAuthorized(req?: DesktopRequestLike | null): boolean;
  assertEnabled(): void;
  validateWorkspaceDirPath(rawPath: string, projectId?: string): string;
  inspectWorkspaceDirStatus(
    workspaceDir: string | null | undefined,
    fallbackLastSyncedAt?: string | null,
    expectedProjectId?: string,
  ): ProjectWorkspaceDirStatus;
  attachToProjectSummary(summary: ProjectSummary, workspaceDir: string | null | undefined, lastSyncedAt?: string | null): ProjectSummary;
  attachToProjectSummaries(summaries: ProjectSummary[]): Promise<ProjectSummary[]>;
  attachToWorkspace(workspace: StudioState): Promise<StudioState>;
  syncProject(projectId: string): Promise<WorkspaceDirSyncSummary & { projectId: string; workspaceDir: string; workspaceDirStatus: ProjectWorkspaceDirStatus }>;
  syncProjectBestEffort(projectId: string): Promise<WorkspaceDirSyncSummary | null>;
  syncSourceBestEffort(projectId: string, sourceId: string): Promise<void>;
  removeSourceBestEffort(projectId: string, sourceId: string): Promise<void>;
  syncArtifactBestEffort(projectId: string, artifactId: string): Promise<void>;
  scanAndImport(params: MirrorScanImportParams): Promise<MirrorScanImportResult>;
}

const projectMirrorLocks = new Map<string, Promise<unknown>>();

async function withProjectMirrorLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectMirrorLocks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const current = prev.catch(() => undefined).then(() => new Promise<void>((resolve) => { release = resolve; }));
  projectMirrorLocks.set(projectId, current);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (projectMirrorLocks.get(projectId) === current) projectMirrorLocks.delete(projectId);
  }
}

function normalizeForComparison(p: string): string {
  const resolved = path.resolve(p);
  if (process.platform === 'darwin') return resolved.normalize('NFC').toLowerCase();
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDescendantPath(child: string, parent: string): boolean {
  const normChild = normalizeForComparison(child);
  const normParent = normalizeForComparison(parent);
  if (normChild === normParent) return false;
  const prefix = normParent.endsWith(path.sep) ? normParent : normParent + path.sep;
  return normChild.startsWith(prefix);
}

function isSameOrDescendant(target: string, root: string): boolean {
  return normalizeForComparison(target) === normalizeForComparison(root) || isDescendantPath(target, root);
}

function resolveNearestRealpath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return abs;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function getProtectedInternalDirs(opts: { baseDataDir: string; pgDataDir: string; blobsDir: string }): string[] {
  const dirs = [opts.baseDataDir, opts.blobsDir];
  if (opts.pgDataDir && !isPgliteVirtualUri(opts.pgDataDir)) {
    dirs.push(opts.pgDataDir);
  }
  return Array.from(new Set(dirs.map((d) => resolveNearestRealpath(d))));
}

function isForbiddenSystemOrHomePath(realTarget: string, homeDir?: string): string | null {
  const root = path.parse(realTarget).root;
  if (normalizeForComparison(realTarget) === normalizeForComparison(root)) {
    return 'The filesystem root cannot be used as a project folder. Choose a dedicated folder.';
  }
  const canonicalHome = resolveNearestRealpath(homeDir?.trim() || os.homedir());
  if (normalizeForComparison(realTarget) === normalizeForComparison(canonicalHome)) {
    return 'Your home folder root cannot be used directly. Choose a subfolder inside it.';
  }
  for (const col of USER_COLLECTION_ROOTS) {
    const canon = resolveNearestRealpath(col);
    if (normalizeForComparison(realTarget) === normalizeForComparison(canon)) {
      return 'That top-level user directory cannot be used directly. Choose a dedicated project folder.';
    }
  }
  for (const sysRoot of SYSTEM_REJECT_ROOTS) {
    const canon = resolveNearestRealpath(sysRoot);
    if (isSameOrDescendant(realTarget, canon)) {
      return 'System folders cannot be used as a project folder. Choose a user folder.';
    }
  }
  for (const varRoot of VAR_ROOTS) {
    const canonVar = resolveNearestRealpath(varRoot);
    if (normalizeForComparison(realTarget) === normalizeForComparison(canonVar)) {
      return 'System folders cannot be used as a project folder. Choose a user folder.';
    }
    if (isDescendantPath(realTarget, canonVar)) {
      const isAllowedTemp = VAR_ALLOWED_CHILDREN.some((allowed) => isSameOrDescendant(realTarget, resolveNearestRealpath(allowed)));
      if (!isAllowedTemp) {
        return 'System folders cannot be used as a project folder. Choose a user folder.';
      }
    }
  }
  return null;
}

function checkDirectoryWritability(realTarget: string, probeWrite: boolean): void {
  fs.accessSync(realTarget, fs.constants.R_OK | fs.constants.W_OK);
  if (!probeWrite) {
    if (process.platform !== 'win32') {
      const stat = fs.statSync(realTarget);
      if ((stat.mode & 0o222) === 0 && typeof process.getuid === 'function' && stat.uid === process.getuid()) {
        const err = new Error('Directory is read-only.') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
    }
    return;
  }
  const probePath = path.join(realTarget, `.fieldnotes-write-probe-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(probePath, 'wx', 0o600);
    fs.closeSync(fd);
    fd = null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(probePath, { force: true }); } catch { /* ignore */ }
  }
}

function isValidManifestRelPath(relPath: string): boolean {
  if (!relPath || CONTROL_CHAR_RE.test(relPath) || relPath.split('/').some(part => part === '.' || part === '..')) return false;
  return VALID_MANIFEST_RELPATH_RE.test(relPath);
}

function sanitizeMirrorStem(raw: string, fallback: string, maxLen = 120): string {
  const cleaned = raw
    .replace(/[\x00-\x1F\x7F\/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, maxLen)
    .replace(/[.\s]+$/, '');
  return cleaned || fallback;
}

function splitNameAndExt(rawFilename: string, forceExt?: string): { stem: string; ext: string } {
  const base = path.posix.basename((rawFilename || '').replace(/\\/g, '/'));
  const sanitizedFull = base.replace(/[\x00-\x1F\x7F\/\\:*?"<>|]/g, ' ').replace(/^[.\s]+/, '').trim();
  const rawExt = path.posix.extname(sanitizedFull);
  const safeExt = rawExt && rawExt.length <= 20 && /^\.[A-Za-z0-9]+$/.test(rawExt) ? rawExt : '';
  const rawStem = safeExt ? sanitizedFull.slice(0, -safeExt.length) : sanitizedFull;
  const stem = sanitizeMirrorStem(rawStem, 'source', 120);
  const ext = forceExt !== undefined ? forceExt : safeExt;
  return { stem, ext };
}

function formatCandidateFilename(stem: string, ext: string, attempt: number): string {
  if (attempt === 0) return `${stem}${ext}`;
  return `${stem} (${attempt + 1})${ext}`;
}

function writeFileAtomicNoSymlink(
  targetPath: string,
  expectedParentReal: string,
  content: Buffer,
  mode?: number,
): void {
  const parentDir = path.dirname(targetPath);
  const parentStat = fs.lstatSync(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new WorkspaceDirError(409, 'WORKSPACE_DIR_UNSAFE', 'Mirror destination directory is not a regular folder.');
  }
  const realParent = fs.realpathSync(parentDir);
  if (normalizeForComparison(realParent) !== normalizeForComparison(expectedParentReal)) {
    throw new WorkspaceDirError(409, 'WORKSPACE_DIR_UNSAFE', 'Mirror destination directory escapes the project folder.');
  }
  try {
    const existingStat = fs.lstatSync(targetPath);
    if (existingStat.isSymbolicLink() || existingStat.isDirectory()) {
      throw new WorkspaceDirError(409, 'WORKSPACE_DIR_UNSAFE', 'Mirror target collides with a symbolic link or folder.');
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const tmpName = `.fn-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(realParent, tmpName);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', mode ?? 0o644);
    let offset = 0;
    while (offset < content.byteLength) {
      offset += fs.writeSync(fd, content, offset, content.byteLength - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (mode !== undefined && process.platform !== 'win32') {
      try { fs.chmodSync(tmpPath, mode); } catch { /* ignore */ }
    }
    fs.renameSync(tmpPath, path.join(realParent, path.basename(targetPath)));
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function ensureSafeSubdir(realWorkspaceDir: string, subdirName: string): string {
  const subdirPath = path.join(realWorkspaceDir, subdirName);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(subdirPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      fs.mkdirSync(subdirPath, { recursive: false });
      stat = fs.lstatSync(subdirPath);
    } else {
      throw err;
    }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorkspaceDirError(409, 'WORKSPACE_DIR_UNSAFE', `The "${subdirName}" entry inside the project folder must be a regular folder.`);
  }
  const realSubdir = fs.realpathSync(subdirPath);
  if (normalizeForComparison(realSubdir) !== normalizeForComparison(path.join(realWorkspaceDir, subdirName))) {
    throw new WorkspaceDirError(409, 'WORKSPACE_DIR_UNSAFE', `The "${subdirName}" folder escapes the project folder.`);
  }
  return realSubdir;
}

function inferModalityFromFilenameAndMime(filename: string, mimeType: string): SourceModality | null {
  const ext = path.posix.extname(filename.toLowerCase());
  const mime = mimeType.toLowerCase();
  if (ext === '.pdf' || ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '.csv' || ext === '.tsv') return 'document';
  if (ext === '.mp3' || ext === '.wav' || ext === '.m4a' || ext === '.ogg' || ext === '.flac' || ext === '.aac') return 'audio';
  if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp' || ext === '.gif' || ext === '.bmp') return 'image';
  if (ext === '.mp4' || ext === '.mov' || ext === '.webm') return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf' || mime.startsWith('text/')) return 'document';
  return null;
}

function hasExecutableMagicBytes(buf: Buffer): boolean {
  if (buf.byteLength >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true;
  if (buf.byteLength >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
  if (
    buf.byteLength >= 4 &&
    ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xce) ||
      (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe))
  ) return true;
  return false;
}

function isCompletePng(buffer: Buffer): boolean {
  if (
    buffer.length < 33 ||
    !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    buffer.readUInt32BE(8) !== 13 ||
    buffer.readUInt32BE(12) !== 0x49484452 ||
    buffer.readUInt32BE(16) === 0 ||
    buffer.readUInt32BE(20) === 0
  ) return false;
  let offset = PNG_SIGNATURE.length;
  let hasImageData = false;
  while (offset + 12 <= buffer.length) {
    const chunkLength = buffer.readUInt32BE(offset);
    const chunkType = buffer.readUInt32BE(offset + 4);
    const checksumOffset = offset + 8 + chunkLength;
    if (checksumOffset + 4 > buffer.length) return false;
    if (crc32(buffer.subarray(offset + 4, checksumOffset)) !== buffer.readUInt32BE(checksumOffset)) return false;
    if (chunkType === 0x49444154 && chunkLength > 0) hasImageData = true;
    if (chunkType === 0x49454e44) return hasImageData && chunkLength === 0;
    offset = checksumOffset + 4;
  }
  return false;
}

function normalizeScanRelativePath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new WorkspaceDirError(400, 'BAD_REQUEST', 'Each relativePaths entry must be a string.');
  }
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    throw new WorkspaceDirError(400, 'BAD_REQUEST', 'Invalid path in relativePaths.');
  }
  if (raw.includes('\\') || raw.startsWith('/')) {
    throw new WorkspaceDirError(400, 'BAD_REQUEST', 'relativePaths entries must be relative POSIX paths.');
  }
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new WorkspaceDirError(400, 'BAD_REQUEST', 'Path traversal is not allowed in relativePaths.');
  }
  return normalized;
}

function renderTextSourceMarkdown(
  src: typeof schema.sources.$inferSelect,
  anchors: Array<typeof schema.sourceAnchors.$inferSelect>,
): Buffer {
  const lines: string[] = [`# ${src.title}`, ''];
  lines.push(`- Source ID: ${src.id}`);
  lines.push(`- Modality: ${src.modality}`);
  if (src.dateRecorded?.trim()) lines.push(`- Recorded: ${src.dateRecorded.trim()}`);
  if (src.summary?.trim()) lines.push(`- Summary: ${src.summary.trim()}`);
  lines.push('', '---', '');
  if (anchors.length === 0) {
    lines.push(src.summary?.trim() || '');
  } else {
    for (const anc of anchors) {
      if (anc.locator?.trim()) lines.push(`### ${anc.locator.trim()}`, '');
      if (anc.speaker?.trim()) lines.push(`**${anc.speaker.trim()}:** ${anc.rawText}`, '');
      else lines.push(anc.rawText, '');
    }
  }
  return Buffer.from(lines.join('\n').trimEnd() + '\n', 'utf8');
}

function readSafeRegularFileIfInside(fullPath: string, realWorkspaceDir: string, maxBytes = Infinity): { buffer: Buffer; realPath: string; sizeBytes: number } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
  let realPath: string;
  try {
    realPath = fs.realpathSync(fullPath);
  } catch {
    return null;
  }
  if (!isDescendantPath(realPath, realWorkspaceDir)) return null;
  try {
    const buffer = fs.readFileSync(realPath);
    return { buffer, realPath, sizeBytes: buffer.byteLength };
  } catch {
    return null;
  }
}

export function createProjectMirrorService(options: CreateProjectMirrorServiceOptions): ProjectMirrorService {
  const { db, blobStorage, baseDataDir, pgDataDir, blobsDir, masterKey, homeDir, enabled } = options;
  const expectedDesktopToken = typeof options.desktopToken === 'string' && options.desktopToken.trim().length > 0
    ? options.desktopToken.trim()
    : null;
  const protectedDirs = getProtectedInternalDirs({ baseDataDir, pgDataDir, blobsDir });
  let cachedHmacKey: Buffer | null = null;

  function readHeaderValue(req: DesktopRequestLike | null | undefined, headerName: string): string {
    if (!req) return '';
    if (typeof req.get === 'function') {
      const val = req.get(headerName);
      if (typeof val === 'string') return val.trim();
    }
    const raw = req.headers?.[headerName] ?? req.headers?.[headerName.toLowerCase()];
    if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0].trim() : '';
    return typeof raw === 'string' ? raw.trim() : '';
  }

  function isRequestAuthorized(req?: DesktopRequestLike | null): boolean {
    if (!enabled) return false;
    const desktopFlag = readHeaderValue(req, DESKTOP_CLIENT_HEADER);
    if (desktopFlag !== '1') return false;
    if (expectedDesktopToken) {
      const provided = readHeaderValue(req, DESKTOP_TOKEN_HEADER);
      const a = Buffer.from(expectedDesktopToken, 'utf8');
      const b = Buffer.from(provided, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return false;
      }
    }
    return true;
  }

  function getHmacKey(): Buffer {
    if (cachedHmacKey) return cachedHmacKey;
    if (masterKey && ((typeof masterKey === 'string' && masterKey.trim().length > 0) || Buffer.isBuffer(masterKey))) {
      const keyBuf = Buffer.isBuffer(masterKey) ? masterKey : Buffer.from(masterKey.trim(), 'utf8');
      cachedHmacKey = crypto.createHmac('sha256', keyBuf).update('fieldnotes:project-mirror:v1').digest();
      return cachedHmacKey;
    }
    fs.mkdirSync(baseDataDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(baseDataDir, MIRROR_KEY_FILENAME);
    try {
      const stat = fs.lstatSync(keyPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('Mirror key path must be a regular file.');
      }
      const existing = fs.readFileSync(keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(existing)) {
        cachedHmacKey = Buffer.from(existing, 'hex');
        return cachedHmacKey;
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const generated = crypto.randomBytes(32);
    const tmpPath = `${keyPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, generated.toString('hex'), { mode: 0o600 });
    try {
      fs.renameSync(tmpPath, keyPath);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      throw err;
    }
    cachedHmacKey = generated;
    return cachedHmacKey;
  }

  function computeManifestSignature(payload: Omit<MirrorManifestFile, 'signature'>): string {
    return crypto.createHmac('sha256', getHmacKey()).update(JSON.stringify(payload)).digest('hex');
  }

  function readVerifiedManifest(realWorkspaceDir: string, expectedProjectId: string): MirrorManifestFile | null {
    const manifestPath = path.join(realWorkspaceDir, MIRROR_MANIFEST_FILENAME);
    const file = readSafeRegularFileIfInside(manifestPath, realWorkspaceDir);
    if (!file) return null;
    try {
      const parsed = JSON.parse(file.buffer.toString('utf8')) as Partial<MirrorManifestFile>;
      if (
        !parsed ||
        parsed.formatVersion !== MIRROR_MANIFEST_VERSION ||
        typeof parsed.projectId !== 'string' ||
        parsed.projectId !== expectedProjectId ||
        typeof parsed.lastSyncedAt !== 'string' ||
        !Array.isArray(parsed.entries) ||
        typeof parsed.signature !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(parsed.signature)
      ) {
        return null;
      }
      const cleanEntries: MirrorManifestEntry[] = [];
      for (const entry of parsed.entries) {
        if (
          !entry ||
          (entry.kind !== 'source' && entry.kind !== 'artifact') ||
          typeof entry.entityId !== 'string' ||
          typeof entry.relPath !== 'string' ||
          typeof entry.sha256 !== 'string' ||
          typeof entry.sizeBytes !== 'number' ||
          typeof entry.writtenAt !== 'string'
        ) {
          return null;
        }
        cleanEntries.push({
          kind: entry.kind,
          entityId: entry.entityId,
          relPath: entry.relPath,
          sha256: entry.sha256,
          sizeBytes: entry.sizeBytes,
          writtenAt: entry.writtenAt,
        });
      }
      const payload: Omit<MirrorManifestFile, 'signature'> = {
        formatVersion: MIRROR_MANIFEST_VERSION,
        projectId: parsed.projectId,
        lastSyncedAt: parsed.lastSyncedAt,
        metadataSha256: parsed.metadataSha256 ?? "",
        entries: cleanEntries,
      };
      const expectedSig = Buffer.from(computeManifestSignature(payload), 'hex');
      const actualSig = Buffer.from(parsed.signature, 'hex');
      if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
        return null;
      }
      return { ...payload, signature: parsed.signature.toLowerCase() };
    } catch {
      return null;
    }
  }

  function readMetadataLastSyncedAt(realWorkspaceDir: string, expectedProjectId?: string): string | null {
    const metaPath = path.join(realWorkspaceDir, MIRROR_METADATA_FILENAME);
    const file = readSafeRegularFileIfInside(metaPath, realWorkspaceDir);
    if (!file) return null;
    try {
      const parsed = JSON.parse(file.buffer.toString('utf8')) as Record<string, unknown>;
      if (expectedProjectId && typeof parsed.projectId === 'string' && parsed.projectId !== expectedProjectId) {
        return null;
      }
      return typeof parsed.lastSyncedAt === 'string' && parsed.lastSyncedAt.trim() ? parsed.lastSyncedAt.trim() : null;
    } catch {
      return null;
    }
  }

  function assertEnabled(): void {
    if (!enabled) {
      throw new WorkspaceDirError(
        403,
        'WORKSPACE_DIR_UNAVAILABLE',
        'Local project folder mirroring is only available in desktop local storage mode.',
      );
    }
  }

  function validateWorkspaceDirPath(rawPath: string, projectId?: string): string {
    if (typeof rawPath !== 'string') {
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'Project folder path must be a string.');
    }
    const trimmed = rawPath.trim();
    if (!trimmed) {
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'Project folder path cannot be empty.');
    }
    if (CONTROL_CHAR_RE.test(trimmed)) {
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'Project folder path contains invalid control characters.');
    }
    if (!path.isAbsolute(trimmed)) {
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'Project folder path must be an absolute path.');
    }
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(trimmed);
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'The selected folder does not exist.');
      }
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'The selected folder could not be accessed.');
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realTarget);
    } catch {
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'The selected folder could not be inspected.');
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'The selected path is a file, not a folder.');
    }
    const sysError = isForbiddenSystemOrHomePath(realTarget, homeDir);
    if (sysError) {
      throw new WorkspaceDirError(400, 'FORBIDDEN_WORKSPACE_DIR', sysError);
    }
    for (const protectedDir of protectedDirs) {
      if (
        normalizeForComparison(realTarget) === normalizeForComparison(protectedDir) ||
        isDescendantPath(realTarget, protectedDir) ||
        isDescendantPath(protectedDir, realTarget)
      ) {
        throw new WorkspaceDirError(
          400,
          'FORBIDDEN_WORKSPACE_DIR',
          'This folder overlaps FieldNotes internal data storage. Choose a separate folder outside app data.',
        );
      }
    }
    try {
      checkDirectoryWritability(realTarget, true);
    } catch (err: any) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
        throw new WorkspaceDirError(
          400,
          'INVALID_WORKSPACE_DIR',
          'The selected folder is not writable. Check folder permissions and try again.',
        );
      }
      throw new WorkspaceDirError(400, 'INVALID_WORKSPACE_DIR', 'The selected folder is not writable.');
    }
    ensureMirrorOwnership(realTarget, projectId);
    return realTarget;
  }

  function ensureMirrorOwnership(dir: string, projectId?: string) {
    for (const name of [SOURCES_SUBDIR, ARTIFACTS_SUBDIR]) {
      const stat = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) {
        throw new WorkspaceDirError(409, 'WORKSPACE_DIR_CONFLICT', 'A file or link occupies "' + name + '". Choose another folder.');
      }
    }
    const manifest = projectId ? readVerifiedManifest(dir, projectId) : null;
    const metadata = path.join(dir, MIRROR_METADATA_FILENAME);
    const exists = (file: string) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
    if ((!manifest && exists(path.join(dir, MIRROR_MANIFEST_FILENAME))) ||
        (exists(metadata) && (!manifest || computeBufferSha256(
          readSafeRegularFileIfInside(metadata, dir)?.buffer ?? Buffer.alloc(0)
        ) !== manifest.metadataSha256))) {
      throw new WorkspaceDirError(409, 'WORKSPACE_DIR_CONFLICT',
        'This folder contains an existing or modified FieldNotes snapshot. Choose another folder to keep those files safe.');
    }
    return manifest;
  }

  function inspectWorkspaceDirStatus(
    workspaceDir: string | null | undefined,
    fallbackLastSyncedAt?: string | null,
    expectedProjectId?: string,
  ): ProjectWorkspaceDirStatus {
    const clean = typeof workspaceDir === 'string' ? workspaceDir.trim() : '';
    const lastSyncFallback = typeof fallbackLastSyncedAt === 'string' && fallbackLastSyncedAt.trim()
      ? fallbackLastSyncedAt.trim()
      : null;
    if (!clean) {
      return { state: 'unbound', path: null, accessible: false, writable: false, lastSyncedAt: null, error: null };
    }
    if (CONTROL_CHAR_RE.test(clean) || !path.isAbsolute(clean)) {
      return {
        state: 'unwritable',
        path: clean,
        accessible: false,
        writable: false,
        lastSyncedAt: lastSyncFallback,
        error: 'The linked folder path is invalid.',
      };
    }
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(clean);
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return {
          state: 'missing',
          path: clean,
          accessible: false,
          writable: false,
          lastSyncedAt: lastSyncFallback,
          error: 'The linked folder could not be found. It may have been moved or removed.',
        };
      }
      return {
        state: 'unwritable',
        path: clean,
        accessible: false,
        writable: false,
        lastSyncedAt: lastSyncFallback,
        error: 'The linked folder cannot be accessed.',
      };
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realTarget);
    } catch {
      return {
        state: 'missing',
        path: clean,
        accessible: false,
        writable: false,
        lastSyncedAt: lastSyncFallback,
        error: 'The linked folder could not be found.',
      };
    }
    if (!stat.isDirectory()) {
      return {
        state: 'unwritable',
        path: clean,
        accessible: false,
        writable: false,
        lastSyncedAt: lastSyncFallback,
        error: 'The linked path is no longer a folder.',
      };
    }
    const sysError = isForbiddenSystemOrHomePath(realTarget, homeDir);
    if (sysError) {
      return {
        state: 'unwritable',
        path: clean,
        accessible: false,
        writable: false,
        lastSyncedAt: lastSyncFallback,
        error: sysError,
      };
    }
    for (const protectedDir of protectedDirs) {
      if (
        normalizeForComparison(realTarget) === normalizeForComparison(protectedDir) ||
        isDescendantPath(realTarget, protectedDir) ||
        isDescendantPath(protectedDir, realTarget)
      ) {
        return {
          state: 'unwritable',
          path: clean,
          accessible: false,
          writable: false,
          lastSyncedAt: lastSyncFallback,
          error: 'The linked folder now overlaps FieldNotes internal data storage.',
        };
      }
    }
    const verifiedLastSync = expectedProjectId
      ? (readVerifiedManifest(realTarget, expectedProjectId)?.lastSyncedAt ?? readMetadataLastSyncedAt(realTarget, expectedProjectId) ?? lastSyncFallback)
      : (readMetadataLastSyncedAt(realTarget) ?? lastSyncFallback);
    try {
      if (expectedProjectId) ensureMirrorOwnership(realTarget, expectedProjectId);
      checkDirectoryWritability(realTarget, false);
    } catch {
      return {
        state: 'unwritable',
        path: clean,
        accessible: true,
        writable: false,
        lastSyncedAt: verifiedLastSync,
        error: 'The linked folder is read-only or lacks write permission.',
      };
    }
    return {
      state: 'connected',
      path: clean,
      accessible: true,
      writable: true,
      lastSyncedAt: verifiedLastSync,
      error: null,
    };
  }

  function attachToProjectSummary(
    summary: ProjectSummary,
    workspaceDir: string | null | undefined,
    lastSyncedAt?: string | null,
  ): ProjectSummary {
    if (!enabled) return summary;
    const clean = typeof workspaceDir === 'string' && workspaceDir.trim() ? workspaceDir.trim() : null;
    return {
      ...summary,
      workspaceDir: clean,
      workspaceDirStatus: inspectWorkspaceDirStatus(clean, lastSyncedAt, summary.id),
    };
  }

  async function attachToProjectSummaries(summaries: ProjectSummary[]): Promise<ProjectSummary[]> {
    if (!enabled || summaries.length === 0) return summaries;
    const rows = await db
      .select({
        id: schema.projects.id,
        workspaceDir: schema.projects.workspaceDir,
        uiStateJson: schema.projects.uiStateJson,
      })
      .from(schema.projects);
    const metaById = new Map(rows.map((r) => [r.id, r]));
    return summaries.map((s) => {
      const meta = metaById.get(s.id);
      const lastSyncedAt = meta?.uiStateJson?.workspaceDirLastSyncedAt ?? null;
      return attachToProjectSummary(s, meta?.workspaceDir ?? null, lastSyncedAt);
    });
  }

  async function attachToWorkspace(workspace: StudioState): Promise<StudioState> {
    if (!enabled || !workspace.projectId) return workspace;
    const [row] = await db
      .select({
        workspaceDir: schema.projects.workspaceDir,
        uiStateJson: schema.projects.uiStateJson,
      })
      .from(schema.projects)
      .where(eq(schema.projects.id, workspace.projectId))
      .limit(1);
    const clean = row?.workspaceDir?.trim() || null;
    const lastSyncedAt = row?.uiStateJson?.workspaceDirLastSyncedAt ?? null;
    return {
      ...workspace,
      workspaceDir: clean,
      workspaceDirStatus: inspectWorkspaceDirStatus(clean, lastSyncedAt, workspace.projectId),
    };
  }

  async function syncProjectLocked(projectId: string): Promise<WorkspaceDirSyncSummary & { projectId: string; workspaceDir: string; workspaceDirStatus: ProjectWorkspaceDirStatus }> {
    assertEnabled();
    const [project] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);
    if (!project) throw new ProjectNotFoundError(projectId);
    const rawWorkspaceDir = project.workspaceDir?.trim() || '';
    if (!rawWorkspaceDir) {
      throw new WorkspaceDirError(400, 'WORKSPACE_DIR_NOT_BOUND', 'No local project folder is linked to this project.');
    }
    let realWorkspaceDir: string;
    try {
      realWorkspaceDir = validateWorkspaceDirPath(rawWorkspaceDir, projectId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'The linked project folder is unavailable.';
      throw new WorkspaceDirError(409, 'WORKSPACE_DIR_DISCONNECTED', msg);
    }

    const sourcesRealDir = ensureSafeSubdir(realWorkspaceDir, SOURCES_SUBDIR);
    const artifactsRealDir = ensureSafeSubdir(realWorkspaceDir, ARTIFACTS_SUBDIR);

    const [sourceRows, anchorRows, artifactRows] = await Promise.all([
      db
        .select()
        .from(schema.sources)
        .where(and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.isStagedPreset, false),
          isNull(schema.sources.deletedAt),
        ))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.createdAt), asc(schema.sources.id)),
      db
        .select()
        .from(schema.sourceAnchors)
        .where(eq(schema.sourceAnchors.projectId, projectId))
        .orderBy(asc(schema.sourceAnchors.sortOrder), asc(schema.sourceAnchors.id)),
      db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, projectId))
        .orderBy(asc(schema.artifacts.createdAt), asc(schema.artifacts.versionNo), asc(schema.artifacts.id)),
    ]);

    const anchorsBySource = new Map<string, Array<typeof schema.sourceAnchors.$inferSelect>>();
    for (const anc of anchorRows) {
      const arr = anchorsBySource.get(anc.sourceId);
      if (arr) arr.push(anc);
      else anchorsBySource.set(anc.sourceId, [anc]);
    }

    const verifiedManifest = ensureMirrorOwnership(realWorkspaceDir, projectId);
    const existingEntryByEntity = new Map<string, MirrorManifestEntry>();
    const existingEntryByRelPath = new Map<string, MirrorManifestEntry>();
    if (verifiedManifest) {
      for (const entry of verifiedManifest.entries) {
        if (!isValidManifestRelPath(entry.relPath)) continue;
        existingEntryByEntity.set(`${entry.kind}:${entry.entityId}`, entry);
        existingEntryByRelPath.set(entry.relPath, entry);
      }
    }

    const nowIso = new Date().toISOString();
    const nextManifestEntries: MirrorManifestEntry[] = [];
    const claimedRelPaths = new Set<string>();
    const protectedRelPaths = new Set<string>();
    let syncedSourcesCount = 0;
    let syncedArtifactsCount = 0;
    let removedStaleCount = 0;
    let skippedProtectedCount = 0;

    const placeMirrorFile = (params: {
      kind: 'source' | 'artifact';
      entityId: string;
      subdir: string;
      realSubdir: string;
      stem: string;
      ext: string;
      bytes: Buffer;
    }): { mirrorPath: string; sha256: string } => {
      const { kind, entityId, subdir, realSubdir, stem, ext, bytes } = params;
      const newSha = computeBufferSha256(bytes);
      const prevEntry = existingEntryByEntity.get(`${kind}:${entityId}`);

      // If previously tracked file is still unedited at the same sha256, keep it in place cleanly.
      if (prevEntry && isValidManifestRelPath(prevEntry.relPath) && prevEntry.relPath.startsWith(`${subdir}/`) && !claimedRelPaths.has(prevEntry.relPath)) {
        const prevFull = path.join(realWorkspaceDir, ...prevEntry.relPath.split('/'));
        const prevFile = readSafeRegularFileIfInside(prevFull, realWorkspaceDir);
        if (prevFile) {
          const currentSha = computeBufferSha256(prevFile.buffer);
          if (currentSha === prevEntry.sha256) {
            const desiredRel = `${subdir}/${formatCandidateFilename(stem, ext, 0)}`;
            const prevBase = path.posix.basename(prevEntry.relPath);
            const matchesDesiredBase =
              prevBase === `${stem}${ext}` ||
              (ext
                ? prevBase.startsWith(`${stem} (`) && prevBase.endsWith(`)${ext}`)
                : prevBase.startsWith(`${stem} (`) && prevBase.endsWith(')'));
            if (currentSha === newSha && matchesDesiredBase) {
              claimedRelPaths.add(prevEntry.relPath);
              nextManifestEntries.push({ ...prevEntry });
              return { mirrorPath: prevEntry.relPath, sha256: newSha };
            }
            if (prevEntry.relPath === desiredRel) {
              writeFileAtomicNoSymlink(prevFull, realSubdir, bytes);
              claimedRelPaths.add(prevEntry.relPath);
              nextManifestEntries.push({
                kind,
                entityId,
                relPath: prevEntry.relPath,
                sha256: newSha,
                sizeBytes: bytes.byteLength,
                writtenAt: nowIso,
              });
              return { mirrorPath: prevEntry.relPath, sha256: newSha };
            }
          } else {
            // User edited the previously mirrored file -> protect it forever!
            protectedRelPaths.add(prevEntry.relPath);
            skippedProtectedCount += 1;
          }
        }
      }

      for (let attempt = 0; attempt < 500; attempt += 1) {
        const filename = formatCandidateFilename(stem, ext, attempt);
        const relPath = `${subdir}/${filename}`;
        if (claimedRelPaths.has(relPath) || protectedRelPaths.has(relPath)) continue;
        const fullPath = path.join(realSubdir, filename);

        let stat: fs.Stats | null = null;
        try {
          stat = fs.lstatSync(fullPath);
        } catch (err: any) {
          if (err?.code !== 'ENOENT') throw err;
        }

        if (!stat) {
          writeFileAtomicNoSymlink(fullPath, realSubdir, bytes);
          claimedRelPaths.add(relPath);
          nextManifestEntries.push({
            kind,
            entityId,
            relPath,
            sha256: newSha,
            sizeBytes: bytes.byteLength,
            writtenAt: nowIso,
          });
          return { mirrorPath: relPath, sha256: newSha };
        }

        if (stat.isSymbolicLink() || !stat.isFile()) {
          continue;
        }

        const existingFile = readSafeRegularFileIfInside(fullPath, realWorkspaceDir);
        if (!existingFile) continue;
        const existingSha = computeBufferSha256(existingFile.buffer);
        const ownerEntry = existingEntryByRelPath.get(relPath);

        if (ownerEntry && ownerEntry.kind === kind && ownerEntry.entityId === entityId) {
          if (existingSha === ownerEntry.sha256) {
            if (existingSha !== newSha) {
              writeFileAtomicNoSymlink(fullPath, realSubdir, bytes);
            }
            claimedRelPaths.add(relPath);
            nextManifestEntries.push({
              kind,
              entityId,
              relPath,
              sha256: newSha,
              sizeBytes: bytes.byteLength,
              writtenAt: existingSha === newSha ? ownerEntry.writtenAt : nowIso,
            });
            return { mirrorPath: relPath, sha256: newSha };
          }
          // User edited this tracked file — never overwrite or delete!
          protectedRelPaths.add(relPath);
          skippedProtectedCount += 1;
          continue;
        }

        if (!ownerEntry && existingSha === newSha) {
          // Unmanaged user file with identical bytes: leave untouched, do NOT add to deletable manifest.
          claimedRelPaths.add(relPath);
          return { mirrorPath: relPath, sha256: newSha };
        }
      }

      throw new WorkspaceDirError(409, 'WORKSPACE_DIR_CONFLICT', `Could not allocate a non-conflicting filename for "${stem}${ext}".`);
    };

    const metadataSources: Array<{
      id: string;
      title: string;
      filename: string;
      modality: SourceModality;
      mirrorPath: string | null;
      contentSha256: string | null;
      updatedAt: string;
    }> = [];

    for (const src of sourceRows) {
      let bytes: Buffer | null = null;
      let stem: string;
      let ext: string;

      if (src.blobKey) {
        try {
          const blob = await blobStorage.readBlobBuffer(projectId, src.blobKey);
          bytes = blob.buffer;
        } catch {
          bytes = null;
        }
        const split = splitNameAndExt(src.filename || src.title);
        stem = split.stem;
        ext = split.ext;
      } else {
        bytes = renderTextSourceMarkdown(src, anchorsBySource.get(src.id) ?? []);
        const rawExt = path.posix.extname((src.filename || '').replace(/\\/g, '/')).toLowerCase();
        const isTextExt = rawExt === '.md' || rawExt === '.markdown' || rawExt === '.txt';
        const split = splitNameAndExt(src.filename || src.title, isTextExt ? rawExt : '.md');
        stem = split.stem;
        ext = split.ext;
      }

      if (!bytes) {
        // Blob availability is independent of the active source lifecycle.
        const retained = existingEntryByEntity.get(`source:${src.id}`);
        if (retained) {
          claimedRelPaths.add(retained.relPath);
          nextManifestEntries.push(retained);
        }
        metadataSources.push({
          id: src.id,
          title: src.title,
          filename: src.filename,
          modality: src.modality,
          mirrorPath: retained?.relPath ?? null,
          contentSha256: src.contentSha256 ?? null,
          updatedAt: src.updatedAt.toISOString(),
        });
        continue;
      }

      const placed = placeMirrorFile({
        kind: 'source',
        entityId: src.id,
        subdir: SOURCES_SUBDIR,
        realSubdir: sourcesRealDir,
        stem,
        ext,
        bytes,
      });
      syncedSourcesCount += 1;
      metadataSources.push({
        id: src.id,
        title: src.title,
        filename: src.filename,
        modality: src.modality,
        mirrorPath: placed.mirrorPath,
        contentSha256: placed.sha256,
        updatedAt: src.updatedAt.toISOString(),
      });
    }

    const metadataArtifacts: Array<{
      id: string;
      kind: string;
      versionNo: number;
      title: string;
      mirrorPath: string | null;
      createdAt: string;
    }> = [];

    for (const art of artifactRows) {
      const stem = `${sanitizeMirrorStem(art.title, 'deliverable', 110)}-v${art.versionNo}`;
      const bytes = Buffer.from(art.markdownContent ?? '', 'utf8');
      const placed = placeMirrorFile({
        kind: 'artifact',
        entityId: art.id,
        subdir: ARTIFACTS_SUBDIR,
        realSubdir: artifactsRealDir,
        stem,
        ext: '.md',
        bytes,
      });
      syncedArtifactsCount += 1;
      metadataArtifacts.push({
        id: art.id,
        kind: art.kind,
        versionNo: art.versionNo,
        title: art.title,
        mirrorPath: placed.mirrorPath,
        createdAt: art.createdAt.toISOString(),
      });
    }

    // Remove ONLY stale entries from a verified matching manifest whose on-disk SHA-256 still matches.
    if (verifiedManifest) {
      for (const prev of verifiedManifest.entries) {
        if (!isValidManifestRelPath(prev.relPath)) continue;
        if (claimedRelPaths.has(prev.relPath) || protectedRelPaths.has(prev.relPath)) continue;
        const fullPath = path.join(realWorkspaceDir, ...prev.relPath.split('/'));
        const existingFile = readSafeRegularFileIfInside(fullPath, realWorkspaceDir);
        if (!existingFile) continue;
        const currentSha = computeBufferSha256(existingFile.buffer);
        if (currentSha !== prev.sha256) {
          skippedProtectedCount += 1;
          continue;
        }
        try {
          fs.unlinkSync(existingFile.realPath);
          removedStaleCount += 1;
        } catch {
          skippedProtectedCount += 1;
        }
      }
    }

    const metadataPayload = {
      formatVersion: MIRROR_FORMAT_VERSION,
      projectId: project.id,
      title: project.title,
      description: project.description,
      activeStage: project.activeStage,
      schemaVersion: project.schemaVersion,
      counts: {
        sources: sourceRows.length,
        artifacts: artifactRows.length,
      },
      sources: metadataSources,
      artifacts: metadataArtifacts,
      lastSyncedAt: nowIso,
    };
    ensureMirrorOwnership(realWorkspaceDir, projectId);
    const metadataBytes = Buffer.from(JSON.stringify(metadataPayload, null, 2) + '\n', 'utf8');
    writeFileAtomicNoSymlink(
      path.join(realWorkspaceDir, MIRROR_METADATA_FILENAME),
      realWorkspaceDir,
      metadataBytes,
    );

    const manifestPayload: Omit<MirrorManifestFile, 'signature'> = {
      formatVersion: MIRROR_MANIFEST_VERSION,
      projectId: project.id,
      lastSyncedAt: nowIso,
      metadataSha256: computeBufferSha256(metadataBytes),
      entries: nextManifestEntries,
    };
    const signedManifest: MirrorManifestFile = {
      ...manifestPayload,
      signature: computeManifestSignature(manifestPayload),
    };
    writeFileAtomicNoSymlink(
      path.join(realWorkspaceDir, MIRROR_MANIFEST_FILENAME),
      realWorkspaceDir,
      Buffer.from(JSON.stringify(signedManifest, null, 2) + '\n', 'utf8'),
      0o600,
    );

    await db.execute(sql`
      UPDATE projects
      SET ui_state_json = jsonb_set(
        CASE WHEN ui_state_json IS NOT NULL AND jsonb_typeof(ui_state_json) = 'object' THEN ui_state_json ELSE '{}'::jsonb END,
        '{workspaceDirLastSyncedAt}',
        to_jsonb(${nowIso}::text),
        true
      )
      WHERE id = ${projectId}
    `);

    const workspaceDirStatus: ProjectWorkspaceDirStatus = {
      state: 'connected',
      path: rawWorkspaceDir,
      accessible: true,
      writable: true,
      lastSyncedAt: nowIso,
      error: null,
    };

    return {
      projectId,
      workspaceDir: rawWorkspaceDir,
      workspaceDirStatus,
      syncedSourcesCount,
      syncedArtifactsCount,
      removedStaleCount,
      skippedProtectedCount,
      lastSyncedAt: nowIso,
    };
  }

  async function syncProject(projectId: string) {
    return withProjectMirrorLock(projectId, () => syncProjectLocked(projectId));
  }

  async function syncProjectBestEffort(projectId: string): Promise<WorkspaceDirSyncSummary | null> {
    if (!enabled) return null;
    try {
      const [row] = await db
        .select({ workspaceDir: schema.projects.workspaceDir })
        .from(schema.projects)
        .where(eq(schema.projects.id, projectId))
        .limit(1);
      if (!row?.workspaceDir?.trim()) return null;
      const out = await syncProject(projectId);
      return {
        syncedSourcesCount: out.syncedSourcesCount,
        syncedArtifactsCount: out.syncedArtifactsCount,
        removedStaleCount: out.removedStaleCount,
        skippedProtectedCount: out.skippedProtectedCount,
        lastSyncedAt: out.lastSyncedAt,
      };
    } catch {
      return null;
    }
  }

  async function syncSourceBestEffort(projectId: string, _sourceId: string): Promise<void> {
    await syncProjectBestEffort(projectId);
  }

  async function removeSourceBestEffort(projectId: string, _sourceId: string): Promise<void> {
    await syncProjectBestEffort(projectId);
  }

  async function syncArtifactBestEffort(projectId: string, _artifactId: string): Promise<void> {
    await syncProjectBestEffort(projectId);
  }

  async function scanAndImport(params: MirrorScanImportParams): Promise<MirrorScanImportResult> {
    assertEnabled();
    const { projectId, mode, modelRouter, skillRegistry } = params;
    if (mode !== 'preview' && mode !== 'import') {
      throw new WorkspaceDirError(400, 'BAD_REQUEST', 'Field "mode" must be "preview" or "import".');
    }
    let selectedSet: Set<string> | null = null;
    if (params.relativePaths !== undefined) {
      if (!Array.isArray(params.relativePaths)) {
        throw new WorkspaceDirError(400, 'BAD_REQUEST', 'Field "relativePaths" must be an array of strings.');
      }
      selectedSet = new Set(params.relativePaths.map(normalizeScanRelativePath));
    }

    const [project] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);
    if (!project) throw new ProjectNotFoundError(projectId);
    const rawWorkspaceDir = project.workspaceDir?.trim() || '';
    if (!rawWorkspaceDir) {
      throw new WorkspaceDirError(400, 'WORKSPACE_DIR_NOT_BOUND', 'No local project folder is linked to this project.');
    }

    let realWorkspaceDir: string;
    try {
      realWorkspaceDir = validateWorkspaceDirPath(rawWorkspaceDir, projectId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'The linked project folder is unavailable.';
      throw new WorkspaceDirError(409, 'WORKSPACE_DIR_DISCONNECTED', msg);
    }

    const verifiedManifest = readVerifiedManifest(realWorkspaceDir, projectId);
    const manifestByRelPath = new Map<string, MirrorManifestEntry>();
    if (verifiedManifest) {
      for (const entry of verifiedManifest.entries) {
        if (isValidManifestRelPath(entry.relPath)) {
          manifestByRelPath.set(entry.relPath, entry);
        }
      }
    }

    const discoveredFiles: Array<{ relPath: string; fullPath: string; filename: string; sizeBytes: number }> = [];
    const walk = (dir: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_SCAN_DEPTH || discoveredFiles.length >= MAX_SCAN_ENTRIES) return;
      let entries: string[];
      try {
        entries = fs.readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const name of entries) {
        if (discoveredFiles.length >= MAX_SCAN_ENTRIES) break;
        if (name.startsWith('.')) continue;
        if (depth === 0 && name === MIRROR_METADATA_FILENAME) continue;
        const fullPath = path.join(dir, name);
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (lstat.isSymbolicLink()) continue;
        let realEntry: string;
        try {
          realEntry = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isDescendantPath(realEntry, realWorkspaceDir)) continue;
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (lstat.isDirectory()) {
          walk(realEntry, relPath, depth + 1);
        } else if (lstat.isFile()) {
          discoveredFiles.push({ relPath, fullPath: realEntry, filename: name, sizeBytes: lstat.size });
        }
      }
    };
    walk(realWorkspaceDir, '', 0);

    const candidates: WorkspaceDirScanCandidate[] = [];
    const fileByRelPath = new Map<string, { fullPath: string; mimeType: string; sha256: string }>();
    const mirrorHashes = new Set(Array.from(manifestByRelPath.values(), entry => entry.sha256));
    const seenBatchShas = new Set<string>();
    const counts: WorkspaceDirScanImportCounts = {
      newCount: 0,
      duplicateCount: 0,
      skippedCount: 0,
      excludedSelfMirrorCount: 0,
    };

    for (const item of discoveredFiles) {
      const manifestEntry = manifestByRelPath.get(item.relPath);
      if (manifestEntry) {
        if (manifestEntry.kind === 'artifact') {
          counts.excludedSelfMirrorCount += 1;
          continue;
        }
        const existingBytes = readSafeRegularFileIfInside(item.fullPath, realWorkspaceDir, MAX_SCAN_FILE_BYTES);
        if (existingBytes && computeBufferSha256(existingBytes.buffer) === manifestEntry.sha256) {
          counts.excludedSelfMirrorCount += 1;
          continue;
        }
      }

      const ext = path.posix.extname(item.filename.toLowerCase());
      const mimeType = SCAN_EXTENSION_MIME_MAP[ext] ?? normalizeMimeType(inferMimeTypeFromFilename(item.filename), item.filename);
      const modality = inferModalityFromFilenameAndMime(item.filename, mimeType);

      if (item.sizeBytes === 0) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: 0,
          modality,
          status: 'empty',
          reason: 'File is empty (0 bytes).',
        });
        counts.skippedCount += 1;
        continue;
      }

      if (item.sizeBytes > MAX_SCAN_FILE_BYTES) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: item.sizeBytes,
          modality,
          status: 'too_large',
          reason: 'File exceeds the 50 MB limit.',
        });
        counts.skippedCount += 1;
        continue;
      }

      if (BLOCKED_SCAN_EXTENSIONS.has(ext) || !ALLOWED_SCAN_EXTENSIONS.has(ext) || !SUPPORTED_SCAN_MIMES.has(mimeType.split(';')[0]!.trim().toLowerCase())) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: item.sizeBytes,
          modality: null,
          status: 'unsupported',
          reason: `Unsupported file format "${ext || item.filename}".`,
        });
        counts.skippedCount += 1;
        continue;
      }

      const fileObj = readSafeRegularFileIfInside(item.fullPath, realWorkspaceDir, MAX_SCAN_FILE_BYTES);
      if (!fileObj) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: item.sizeBytes,
          modality,
          status: 'unsupported',
          reason: 'File could not be read safely.',
        });
        counts.skippedCount += 1;
        continue;
      }

      if (hasExecutableMagicBytes(fileObj.buffer)) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: fileObj.sizeBytes,
          modality: null,
          status: 'unsupported',
          reason: 'Executable binary files are not allowed.',
        });
        counts.skippedCount += 1;
        continue;
      }

      if ((ext === '.png' || mimeType.startsWith('image/png')) && !isCompletePng(fileObj.buffer)) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: fileObj.sizeBytes,
          modality,
          status: 'unsupported',
          reason: 'The PNG file is incomplete or corrupted.',
        });
        counts.skippedCount += 1;
        continue;
      }

      const isTextExt = ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '.csv' || ext === '.tsv';
      if (isTextExt && fileObj.buffer.includes(0x00)) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: fileObj.sizeBytes,
          modality,
          status: 'unsupported',
          reason: 'Text file contains invalid NUL bytes.',
        });
        counts.skippedCount += 1;
        continue;
      }

      const sha256 = computeBufferSha256(fileObj.buffer);
      const dbDup = await findActiveDuplicateBySha256(db, blobStorage, projectId, sha256, {
        backfillLegacyBlobs: true,
      });
      if (dbDup) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: fileObj.sizeBytes,
          modality,
          status: 'duplicate',
          sha256,
          existingSource: {
            id: dbDup.id,
            title: dbDup.title,
            filename: dbDup.filename,
            modality: dbDup.modality,
            sliceCount: dbDup.sliceCount,
          },
          reason: `Matches existing source "${dbDup.title}".`,
        });
        counts.duplicateCount += 1;
        continue;
      }

      if (mirrorHashes.has(sha256)) {
        counts.excludedSelfMirrorCount += 1;
        continue;
      }
      if (seenBatchShas.has(sha256)) {
        candidates.push({
          relativePath: item.relPath,
          filename: item.filename,
          sizeBytes: fileObj.sizeBytes,
          modality,
          status: 'duplicate',
          sha256,
          reason: 'Duplicate of another file in this folder scan.',
        });
        counts.duplicateCount += 1;
        continue;
      }

      seenBatchShas.add(sha256);
      candidates.push({
        relativePath: item.relPath,
        filename: item.filename,
        sizeBytes: fileObj.sizeBytes,
        modality,
        status: 'new',
        sha256,
      });
      fileByRelPath.set(item.relPath, {
        fullPath: item.fullPath,
        mimeType: mimeType.split(';')[0]!.trim().toLowerCase(),
        sha256,
      });
      counts.newCount += 1;
    }

    if (mode === 'preview') {
      return {
        mode: 'preview',
        projectId,
        workspaceDir: rawWorkspaceDir,
        workspaceDirStatus: inspectWorkspaceDirStatus(rawWorkspaceDir, project.uiStateJson?.workspaceDirLastSyncedAt ?? null, projectId),
        candidates,
        counts,
      };
    }

    const imported: Array<{ relativePath: string; sourceId: string; title: string; sliceCount: number }> = [];
    const skippedDuplicates: Array<{ relativePath: string; existingSourceId: string; existingTitle: string }> = [];
    const failed: Array<{ relativePath: string; error: string }> = [];

    const toImport = candidates.filter((c) => c.status === 'new' && (!selectedSet || selectedSet.has(c.relativePath)));
    const skillCtx: SkillExecutionContext = { db, blobStorage, modelRouter, projectId };

    for (const cand of toImport) {
      const payload = fileByRelPath.get(cand.relativePath);
      if (!payload) continue;
      const title = path.posix.basename(cand.filename, path.posix.extname(cand.filename)) || cand.filename;
      try {
        const current = readSafeRegularFileIfInside(payload.fullPath, realWorkspaceDir, MAX_SCAN_FILE_BYTES);
        if (!current || computeBufferSha256(current.buffer) !== payload.sha256) {
          throw new Error('The file changed during import. Scan the folder again.');
        }
        const out = await skillRegistry.getSkill('multimodal-slicer').run(
          {
            filename: cand.filename,
            title,
            mimeType: payload.mimeType,
            fileBase64: current.buffer.toString('base64'),
            contentSha256: payload.sha256,
            duplicatePolicy: 'reject',
            persistMessage: false,
          } as any,
          skillCtx,
        );
        imported.push({
          relativePath: cand.relativePath,
          sourceId: out.source.id,
          title: out.source.title,
          sliceCount: out.slices.length,
        });
      } catch (err) {
        if (err instanceof DuplicateSourceError) {
          skippedDuplicates.push({
            relativePath: cand.relativePath,
            existingSourceId: err.existingSource.id,
            existingTitle: err.existingSource.title,
          });
        } else {
          failed.push({
            relativePath: cand.relativePath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (imported.length > 0) {
      await syncProjectBestEffort(projectId);
    }

    const [updatedProjRow] = await db
      .select({ workspaceDir: schema.projects.workspaceDir, uiStateJson: schema.projects.uiStateJson })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);

    return {
      mode: 'import',
      projectId,
      workspaceDir: updatedProjRow?.workspaceDir ?? rawWorkspaceDir,
      workspaceDirStatus: inspectWorkspaceDirStatus(
        updatedProjRow?.workspaceDir ?? rawWorkspaceDir,
        updatedProjRow?.uiStateJson?.workspaceDirLastSyncedAt ?? null,
        projectId,
      ),
      candidates,
      counts,
      imported,
      skippedDuplicates,
      failed,
    };
  }

  return {
    enabled,
    isRequestAuthorized,
    assertEnabled,
    validateWorkspaceDirPath,
    inspectWorkspaceDirStatus,
    attachToProjectSummary,
    attachToProjectSummaries,
    attachToWorkspace,
    syncProject,
    syncProjectBestEffort,
    syncSourceBestEffort,
    removeSourceBestEffort,
    syncArtifactBestEffort,
    scanAndImport,
  };
}
