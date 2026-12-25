import path from 'node:path';
import { crc32 } from 'node:zlib';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type {
  CheckDuplicateSourceResponse,
  CurationPatchRequest,
  DeleteSourceResponse,
  DuplicateSourceHttpError,
  DuplicateSourceInfo,
  DuplicateUploadPolicy,
  EmptyTrashResponse,
  ListTrashedSourcesResponse,
  MissingBlobSourceInfo,
  ModelNotConfiguredHttpError,
  RebindSourceBlobResponse,
  RestoreSourceResponse,
  SliceContentCategory,
  SourceModality,
  SourcesSubPageId,
  StudioState,
  UploadSourceResponse,
  WorkspaceResponse,
} from '../../src/domain/apiTypes';
import {
  applyCurateFilters,
  applySliceIdsFocus,
  focusAllSources,
  includeSlicesInFocus,
  resetCurateFilters,
  toggleSliceFocus,
  toggleSourceInclusion,
} from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import type { ProjectUiStateJson } from '../db/schema';
import {
  DuplicateSourceError,
  SourceNotTrashedError,
  SourceRestoreAmbiguousError,
  SourceRestoreBatchMismatchError,
  SourceTargetConflictError,
  computeBufferSha256,
  emptyTrashInDb,
  findActiveDuplicateBySha256,
  isBlobReferencedAnywhere,
  listTrashedSourcesInDb,
  permanentlyDeleteSourceInDb,
  restoreSourceInDb,
  softDeleteSourceInDb,
} from '../db/sourceLifecycle';
import {
  classifySourceMediaFamily,
  classifyUploadedMediaFamily,
  IncompatibleMediaTypeError,
  ingestCase04Preset,
  ProjectNotFoundError,
  rebindSourceBlobInDb,
  SourceNotFoundError,
  type SourceMediaFamily,
} from '../db/workspaceHydrator';
import {
  detectRebindMediaMagicMime,
  validateRebindMediaIntegrity,
} from '../parsers/mediaIntegrityValidator';
import { isBinaryMediaInput } from '../parsers/modalityParser';
import { renderSinglePdfPagePng as renderPdfPagePngViaRenderer } from '../parsers/pdfPageRenderer';
import {
  containsNullByte,
  formatSafePrimitive,
  sanitizeWellFormedUtf16,
} from '../orchestrator/sidekickOrchestrator';
import type { ManageableModelRouter } from '../providers/modelRouter';
import { defaultSkillRegistry, type SkillRegistry } from '../skills/registry';
import { ModelNotConfiguredError, type SkillExecutionContext } from '../skills/types';
import {
  assertSafeBlobKey,
  assertSafeProjectId,
  BlobPathTraversalError,
  normalizeMimeType,
  serveLocalBlobWithRange,
  type BlobStorageAdapter,
} from '../storage/blobStorage';
import type { ProjectMirrorService } from '../storage/projectMirror';
import type { CloudAuthRequest } from '../auth/cloudAuth';
import { GuestError, readGuestLimitsConfig } from '../guest/contract';
import {
  GUEST_LIMIT_UPLOAD_FILE_MESSAGE,
  consumeGuestUploadBytes,
  getActiveGuestUid,
  registerGuestAbortController,
  runWithPrechargedGuestUpload,
} from '../guest/guestWork';
import {
  asyncHandler,
  enrichWorkspaceNonSeedSlices,
  HttpRequestError,
  hydrateEnrichedWorkspace,
} from './projects';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const PDF_PAGE_PNG_CACHE_MAX = 48;
const activePdfPagePngCaches = new Set<Map<string, Buffer>>();

export function evictPdfPageCacheForProjects(projectIds: Iterable<string>): void {
  const prefixes: string[] = [];
  for (const pid of projectIds) {
    const clean = typeof pid === 'string' ? pid.trim() : '';
    if (clean) prefixes.push(`${clean}::`);
  }
  if (prefixes.length === 0) return;
  for (const cache of activePdfPagePngCaches) {
    for (const cacheKey of Array.from(cache.keys())) {
      if (prefixes.some((p) => cacheKey.startsWith(p))) {
        cache.delete(cacheKey);
      }
    }
  }
}

// hq#19: /pdf-page/:pageNo must never fall back to the pure-JS placeholder raster; return 501 instead.
async function renderSinglePdfPagePng(
  pdfBuffer: Buffer,
  pageNo: number,
  env?: Record<string, string | undefined>,
): Promise<Buffer | null> {
  try {
    const rendered = await renderPdfPagePngViaRenderer(pdfBuffer, pageNo, {
      dpi: 160,
      env,
      allowPureJsFallback: false,
      timeoutMs: 15_000,
    });
    return rendered && rendered.buffer.byteLength > 0 ? rendered.buffer : null;
  } catch {
    return null;
  }
}

const ALLOWED_UPLOAD_EXTENSIONS = new Set('.pdf,.txt,.md,.markdown,.csv,.tsv,.mp3,.wav,.m4a,.ogg,.flac,.aac,.jpg,.jpeg,.png,.webp,.gif,.bmp,.mp4,.mov,.webm'.split(','));
const EXPLICITLY_BLOCKED_EXTENSIONS = new Set('.exe,.dll,.bat,.cmd,.com,.msi,.sh,.bash,.zsh,.ps1,.zip,.tar,.gz,.7z,.rar,.js,.mjs,.cjs,.ts,.tsx,.html,.htm,.wasm,.apk,.dmg,.iso,.jar,.py'.split(','));
const EXPLICITLY_BLOCKED_MIMES = new Set([
  'application/x-msdownload', 'application/x-executable', 'application/x-dosexec', 'application/x-msdos-program',
  'application/x-sh', 'application/x-shellscript', 'application/zip', 'application/x-rar-compressed',
  'application/x-7z-compressed', 'application/javascript', 'text/javascript', 'text/html', 'application/xhtml+xml',
  'image/svg+xml', 'application/xml', 'text/xml', 'application/ecmascript', 'text/ecmascript', 'application/wasm',
]);
const SUPPORTED_UPLOAD_MIMES = new Set([
  'application/pdf', 'application/markdown', 'text/plain', 'text/markdown', 'text/x-markdown', 'text/csv', 'text/tab-separated-values',
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mp4', 'audio/x-m4a', 'audio/ogg',
  'audio/flac', 'audio/x-flac', 'audio/aac', 'audio/x-aac', 'audio/webm', 'image/jpeg', 'image/png', 'image/webp',
  'image/gif', 'image/bmp', 'image/x-ms-bmp', 'video/mp4', 'video/quicktime', 'video/webm',
]);
const VALID_MODALITIES = new Set<SourceModality>(['document', 'audio', 'image', 'video']);
const VALID_CONTENT_CATEGORIES = new Set<SliceContentCategory>(['text', 'image', 'table', 'formula', 'audio', 'video']);
const VALID_SUBPAGES = new Set<SourcesSubPageId>(['curation', 'document', 'audio', 'image', 'video']);
const DEFAULT_EXT_BY_MIME: Record<string, string> = {
  'application/pdf': '.pdf', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg',
  'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/webm': '.webm', 'audio/flac': '.flac', 'image/png': '.png',
  'image/jpeg': '.jpg', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm',
  'text/markdown': '.md', 'application/markdown': '.md', 'text/csv': '.csv', 'text/plain': '.txt',
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const cleanMimeType = (mime: string | undefined | null): string =>
  (mime ?? '').split(';')[0]!.trim().toLowerCase();
const isSupportedDeclaredMime = (mime: string): boolean => SUPPORTED_UPLOAD_MIMES.has(cleanMimeType(mime));

function validateCurationPatchBody(body: Record<string, unknown>): CurationPatchRequest {
  const bad = (msg: string): never => { throw new HttpRequestError(400, 'BAD_REQUEST', msg); };
  for (const key of ['sourceFilterId', 'signalFilterId', 'themeFilter', 'highlightedSliceId'] as const) {
    const val = body[key];
    if (val !== undefined && val !== null && typeof val !== 'string') bad(`Field "${key}" must be a string or null.`);
  }
  const enumChecks: Array<[string, ReadonlySet<string>, boolean, string]> = [
    ['modalityFilter', VALID_MODALITIES, true, ' Expected "document", "audio", "image", "video", or null.'],
    ['contentCategoryFilter', VALID_CONTENT_CATEGORIES, true, ' Expected "text", "image", "table", "formula", "audio", "video", or null.'],
    ['sourcesSubPage', VALID_SUBPAGES, false, ''],
  ];
  for (const [key, allowed, nullable, hint] of enumChecks) {
    const val = body[key];
    if (val !== undefined && !(nullable && val === null) && (typeof val !== 'string' || !allowed.has(val))) {
      bad(`Invalid ${key} "${formatSafePrimitive(val)}".${hint}`);
    }
  }
  for (const key of ['resetFilters', 'focusAll'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') bad(`Field "${key}" must be a boolean.`);
  }
  for (const key of ['toggleSourceId', 'toggleSliceId'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'string') bad(`Field "${key}" must be a string.`);
  }
  for (const key of ['focusOnlySliceIds', 'includeSliceIds'] as const) {
    const val = body[key];
    if (val !== undefined && (!Array.isArray(val) || !val.every((item) => typeof item === 'string'))) {
      bad(`Field "${key}" must be an array of strings.`);
    }
  }
  if (
    body.setSourceIncluded !== undefined &&
    (!isPlainObject(body.setSourceIncluded) ||
      typeof body.setSourceIncluded.sourceId !== 'string' ||
      typeof body.setSourceIncluded.included !== 'boolean')
  ) {
    bad('Field "setSourceIncluded" must be an object with string "sourceId" and boolean "included".');
  }
  return body as CurationPatchRequest;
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

function detectKnownMediaMagicMime(buf: Buffer): string | null {
  const ascii = (start: number, end: number) => buf.subarray(start, end).toString('ascii');
  if (buf.byteLength >= 5 && ascii(0, 5) === '%PDF-') return 'application/pdf';
  if (buf.byteLength >= 12 && ascii(0, 4) === 'RIFF') {
    if (ascii(8, 12) === 'WAVE') return 'audio/wav';
    if (ascii(8, 12) === 'WEBP') return 'image/webp';
  }
  if (buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'image/png';
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.byteLength >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if ((buf.byteLength >= 3 && ascii(0, 3) === 'ID3') || (buf.byteLength >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return 'audio/mpeg';
  }
  if (buf.byteLength >= 4 && ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (buf.byteLength >= 4 && ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (buf.byteLength >= 8 && ascii(4, 8) === 'ftyp') {
    return buf.byteLength >= 12 && ascii(8, 12).startsWith('M4A') ? 'audio/mp4' : 'video/mp4';
  }
  if (buf.byteLength >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf.byteLength >= 14 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return null;
}

function validateAndNormalizeUploadedFile(
  file: Express.Multer.File,
  options?: { skipPngCompletenessCheck?: boolean },
): { filename: string; mimeType: string } {
  if (hasExecutableMagicBytes(file.buffer)) {
    throw new HttpRequestError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Executable binary files are not allowed.');
  }
  const rawName = sanitizeWellFormedUtf16((file.originalname || 'upload').trim()) || 'upload';
  const ext = path.posix.extname(rawName.replace(/\\/g, '/')).toLowerCase();
  const rawMime = cleanMimeType(file.mimetype);

  if (EXPLICITLY_BLOCKED_EXTENSIONS.has(ext) || EXPLICITLY_BLOCKED_MIMES.has(rawMime)) {
    throw new HttpRequestError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      `Unsupported file format "${ext || rawMime || rawName}". Upload PDF, audio, image, video, or plain text/Markdown.`,
    );
  }
  const magicMime = detectKnownMediaMagicMime(file.buffer);
  if (
    !options?.skipPngCompletenessCheck &&
    (ext === '.png' || rawMime === 'image/png' || magicMime === 'image/png') &&
    !isCompletePng(file.buffer)
  ) {
    throw new HttpRequestError(422, 'INVALID_MEDIA', 'The PNG file is incomplete or corrupted.');
  }
  if (ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    return {
      filename: rawName,
      mimeType: isSupportedDeclaredMime(rawMime) ? rawMime : magicMime ?? normalizeMimeType(undefined, rawName),
    };
  }
  if ((ext === '' || ext === '.bin') && (magicMime || isSupportedDeclaredMime(rawMime))) {
    const resolvedMime = magicMime ?? rawMime;
    const inferredExt = DEFAULT_EXT_BY_MIME[cleanMimeType(resolvedMime)] ?? '';
    const stem = ext === '.bin' ? rawName.slice(0, -4) || 'upload' : rawName;
    return { filename: inferredExt ? `${stem}${inferredExt}` : rawName, mimeType: resolvedMime };
  }
  throw new HttpRequestError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    `Unsupported file format "${ext || rawMime || rawName}". Upload PDF, MP3/WAV, JPG/PNG, MP4, or TXT/MD.`,
  );
}

function assertUploadedFilePresentAndClean(req: Request): Express.Multer.File {
  if (!req.file) throw new HttpRequestError(400, 'MISSING_FILE', 'Multipart field "file" is required.');
  if (req.file.size === 0 || req.file.buffer.byteLength === 0) {
    throw new HttpRequestError(400, 'EMPTY_FILE', 'Uploaded file must not be empty (0 bytes).');
  }
  if (
    (typeof req.file.originalname === 'string' && req.file.originalname.includes('\0')) ||
    (typeof req.file.fieldname === 'string' && req.file.fieldname.includes('\0')) ||
    (typeof req.file.mimetype === 'string' && req.file.mimetype.includes('\0')) ||
    containsNullByte(req.body)
  ) {
    throw new HttpRequestError(400, 'BAD_REQUEST', 'Null bytes (\\u0000) are not allowed in upload metadata.');
  }
  return req.file;
}

function sendIncompatibleMedia(res: Response, err: IncompatibleMediaTypeError): void {
  res.status(422).json({
    errorCode: err.code,
    code: err.code,
    expectedModality: err.expectedModality,
    expectedMediaFamily: err.expectedMediaFamily,
    actualMediaFamily: err.actualMediaFamily,
    actualMimeType: err.actualMimeType,
    error: err.message,
    message: err.message,
  });
}

function prepareLocalMediaResponse(res: Response, mimeType: string): string {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isSupportedDeclaredMime(mimeType)) return mimeType;
  res.setHeader('Content-Disposition', 'attachment');
  return 'application/octet-stream';
}

async function assertProjectExists(db: AppDatabase, projectId: string) {
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  if (!project) throw new ProjectNotFoundError(projectId);
  return project;
}

function assertSafeSourceId(sourceId: string): void {
  if (
    !sourceId || sourceId.trim() !== sourceId ||
    sourceId.includes('..') || sourceId.includes('/') || sourceId.includes('\\') || sourceId.includes('\0')
  ) {
    throw new BlobPathTraversalError(`Unsafe sourceId segment: "${sourceId}"`);
  }
}

function sendDuplicateSource(
  res: Response,
  contentSha256: string,
  existingSource: DuplicateSourceInfo,
  message?: string,
): void {
  const finalMsg =
    message ??
    `Source "${existingSource.title}" (${existingSource.id}, ${existingSource.sliceCount} slice(s)) already contains the same file content.`;
  res.status(409).json({
    errorCode: 'DUPLICATE_SOURCE',
    code: 'DUPLICATE_SOURCE',
    message: finalMsg,
    error: finalMsg,
    contentSha256,
    existingSource,
    existingSourceId: existingSource.id,
    existingTitle: existingSource.title,
    existingSliceCount: existingSource.sliceCount,
  } satisfies DuplicateSourceHttpError);
}

function parseDuplicatePolicy(req: Request): DuplicateUploadPolicy {
  const rawBody = isPlainObject(req.body) ? req.body.duplicatePolicy : undefined;
  const rawQuery = req.query?.duplicatePolicy;
  const raw = rawBody !== undefined ? rawBody : rawQuery;
  if (raw === undefined || raw === null || raw === '') return 'reject';
  if (typeof raw === 'string' && (raw === 'reject' || raw === 'replace' || raw === 'keep_both')) {
    return raw;
  }
  throw new HttpRequestError(
    400,
    'BAD_REQUEST',
    `Invalid duplicatePolicy "${formatSafePrimitive(raw)}". Expected "reject", "replace", or "keep_both".`,
  );
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
}

function sendUploadCancelledIfOpen(res: Response): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  res.status(499).json({
    errorCode: 'UPLOAD_CANCELLED',
    code: 'UPLOAD_CANCELLED',
    error: 'Upload was cancelled before completion.',
    message: 'Upload was cancelled before completion.',
  });
}

async function runSlicerAndRespond(
  req: Request,
  res: Response,
  registry: SkillRegistry,
  modelRouter: ManageableModelRouter,
  ctx: SkillExecutionContext,
  input: Record<string, unknown>,
  onCommitted?: () => void,
): Promise<void> {
  try {
    const out = await registry.getSkill('multimodal-slicer').run(input as any, ctx);
    onCommitted?.();
    await ctx.projectMirror?.syncSourceBestEffort(ctx.projectId, out.source.id);
    if (isAbortLikeError(undefined, ctx.signal) || res.writableEnded || res.destroyed) {
      sendUploadCancelledIfOpen(res);
      return;
    }
    const rawWorkspace = await enrichWorkspaceNonSeedSlices(ctx.db, out.workspace);
    const enrichedWorkspace = ctx.projectMirror?.isRequestAuthorized(req) ? await ctx.projectMirror.attachToWorkspace(rawWorkspace) : rawWorkspace;
    if (res.writableEnded || res.destroyed) return;
    res.status(200).json({
      source: enrichedWorkspace.sources.find((s) => s.id === out.source.id) ?? out.source,
      slices: enrichedWorkspace.slices.filter((sl) => sl.sourceId === out.source.id),
      workspace: enrichedWorkspace,
    } satisfies UploadSourceResponse);
  } catch (err: unknown) {
    if (err instanceof GuestError) {
      if (!res.writableEnded && !res.destroyed && !res.headersSent) {
        res.status(err.statusCode).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
      }
      return;
    }
    if (err instanceof DuplicateSourceError) {
      if (!res.writableEnded && !res.destroyed && !res.headersSent) {
        sendDuplicateSource(res, err.contentSha256, err.existingSource, err.message);
      }
      return;
    }
    if (err instanceof SourceTargetConflictError) {
      if (!res.writableEnded && !res.destroyed && !res.headersSent) {
        res.status(409).json({
          errorCode: err.code,
          code: err.code,
          sourceId: err.sourceId,
          error: err.message,
          message: err.message,
        });
      }
      return;
    }
    if (isAbortLikeError(err, ctx.signal)) {
      if (ctx.signal?.reason instanceof GuestError) {
        const ge = ctx.signal.reason;
        if (!res.writableEnded && !res.destroyed && !res.headersSent) {
          res.status(ge.statusCode).json({
            errorCode: ge.code,
            code: ge.code,
            error: ge.message,
            message: ge.message,
          });
        }
        return;
      }
      sendUploadCancelledIfOpen(res);
      return;
    }
    if (err instanceof ModelNotConfiguredError) {
      if (!res.writableEnded && !res.destroyed && !res.headersSent) {
        res.status(428).json({
          errorCode: 'MODEL_NOT_CONFIGURED',
          requiredSlot: err.slot,
          message: err.message,
          modelStatus: await modelRouter.getOnboardingStatus(),
        } satisfies ModelNotConfiguredHttpError);
      }
      return;
    }
    throw err;
  }
}

export interface SourcesRouterDeps {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ManageableModelRouter;
  projectMirror?: ProjectMirrorService;
  skillRegistry?: SkillRegistry;
  env?: Record<string, string | undefined>;
}

export function createSourcesRouter(deps: SourcesRouterDeps): Router {
  const router = Router();
  const { db, blobStorage, modelRouter, projectMirror } = deps;
  const registry = deps.skillRegistry ?? defaultSkillRegistry;
  const pdfPagePngCache = new Map<string, Buffer>();
  activePdfPagePngCaches.add(pdfPagePngCache);
  const attachWorkspace = async (req: Request, ws: StudioState): Promise<StudioState> =>
    projectMirror?.isRequestAuthorized(req) ? projectMirror.attachToWorkspace(ws) : ws;

  const guestMaxFileBytes = readGuestLimitsConfig(deps.env).maxFileBytes;
  const uploadMiddleware = multer({
    storage: multer.memoryStorage(),
    defParamCharset: 'utf8',
    limits: { fileSize: MAX_UPLOAD_BYTES, fieldSize: 16 * 1024, fields: 8, parts: 10 },
  });
  const guestUploadMiddleware = multer({
    storage: multer.memoryStorage(),
    defParamCharset: 'utf8',
    limits: { fileSize: guestMaxFileBytes, fieldSize: 16 * 1024, fields: 8, parts: 10 },
  });

  const handleMultipartFile = (req: Request, res: Response, next: NextFunction): void => {
    const isGuest = Boolean((req as CloudAuthRequest).cloudUser?.isGuest || getActiveGuestUid());
    const middleware = isGuest ? guestUploadMiddleware : uploadMiddleware;
    middleware.single('file')(req, res, (err: unknown) => {
      if (!err) {
        if (isGuest && req.file && req.file.buffer.byteLength > guestMaxFileBytes) {
          return next(new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_UPLOAD_FILE_MESSAGE));
        }
        return next();
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        if (isGuest) {
          return next(new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_UPLOAD_FILE_MESSAGE));
        }
        return next(new HttpRequestError(413, 'PAYLOAD_TOO_LARGE', 'Uploaded file exceeds the 50 MB size limit.'));
      }
      next(new HttpRequestError(400, 'INVALID_MULTIPART_UPLOAD', err instanceof Error && err.message ? err.message : 'Invalid multipart upload.'));
    });
  };

  const evictPdfPageCache = (projectId: string, sourceId?: string | null, blobKey?: string | null): void => {
    const cachePrefixes: string[] = [];
    if (sourceId) cachePrefixes.push(`${projectId}::${sourceId}::`);
    if (blobKey) cachePrefixes.push(`${projectId}::${blobKey}::`);
    if (!cachePrefixes.length) return;
    for (const cacheKey of Array.from(pdfPagePngCache.keys())) {
      if (cachePrefixes.some((p) => cacheKey.startsWith(p))) pdfPagePngCache.delete(cacheKey);
    }
  };

  const makeSkillCtx = (projectId: string, signal?: AbortSignal): SkillExecutionContext => ({
    db, blobStorage, modelRouter, ...(projectMirror ? { projectMirror } : {}), projectId, ...(signal ? { signal } : {}),
  });

  const loadSourceBlobOrThrow = async (projectId: string, sourceId: string, missingCode: 'MEDIA_NOT_FOUND' | 'SOURCE_NOT_FOUND') => {
    const [row] = await db.select().from(schema.sources)
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, sourceId), isNull(schema.sources.deletedAt))).limit(1);
    if (!row) {
      throw missingCode === 'MEDIA_NOT_FOUND'
        ? new HttpRequestError(404, 'MEDIA_NOT_FOUND', `No backing media blob exists for source "${sourceId}".`)
        : new HttpRequestError(404, 'SOURCE_NOT_FOUND', `Source "${sourceId}" does not exist in project "${projectId}".`);
    }
    return row;
  };

  const streamTargetOrRedirect = async (req: Request, res: Response, projectId: string, blobKey: string, mimeTypeOverride?: string | null) => {
    const streamTarget = await blobStorage.getBlobStreamUrl(projectId, blobKey, req.method === 'HEAD' ? 'HEAD' : 'GET');
    if (streamTarget.kind === 'redirect_url') {
      res.redirect(302, streamTarget.presignedUrl);
      return;
    }
    await serveLocalBlobWithRange({
      req,
      res,
      absolutePath: streamTarget.absolutePath,
      mimeType: prepareLocalMediaResponse(res, mimeTypeOverride || streamTarget.mimeType),
    });
  };

  // Trash routes MUST be registered BEFORE `/projects/:projectId/sources/:sourceId` so Express never treats "trash" as `:sourceId`.
  // GET /api/projects/:projectId/sources/trash
  router.get('/projects/:projectId/sources/trash', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    assertSafeProjectId(projectId);
    await assertProjectExists(db, projectId);
    const sources = await listTrashedSourcesInDb(db, projectId);
    res.status(200).json({ sources } satisfies ListTrashedSourcesResponse);
  }));

  // DELETE /api/projects/:projectId/sources/trash
  router.delete('/projects/:projectId/sources/trash', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    assertSafeProjectId(projectId);
    await assertProjectExists(db, projectId);
    const result = await emptyTrashInDb(db, blobStorage, projectId, {
      onBlobEvict: (pid, sid, blobKey) => evictPdfPageCache(pid, sid, blobKey),
    });
    for (const evicted of result.evictedBlobKeys) {
      evictPdfPageCache(projectId, evicted.sourceId, evicted.blobKey);
    }
    await projectMirror?.syncProjectBestEffort(projectId);
    const workspace = await attachWorkspace(req, await enrichWorkspaceNonSeedSlices(db, result.workspace));
    res.status(200).json({
      ok: true,
      deletedCount: result.deletedCount,
      deletedSourceIds: result.deletedSourceIds,
      blobsReclaimed: result.blobsReclaimed,
      workspace,
    } satisfies EmptyTrashResponse);
  }));

  // POST /api/projects/:projectId/sources/check-duplicate
  // Lightweight pre-upload duplicate check (MUST be registered before /:sourceId routes).
  router.post('/projects/:projectId/sources/check-duplicate', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    const abortController = new AbortController();
    const onAbort = () => {
      if (!abortController.signal.aborted) {
        const err = new Error('Duplicate check cancelled by client disconnect.');
        err.name = 'AbortError';
        abortController.abort(err);
      }
    };
    const onResClose = () => {
      if (!res.writableEnded) onAbort();
    };
    req.on('aborted', onAbort);
    res.on('close', onResClose);
    if (req.aborted || res.destroyed) onAbort();

    try {
      assertSafeProjectId(projectId);
      await assertProjectExists(db, projectId);
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;

      const rawSha = isPlainObject(req.body) ? req.body.contentSha256 : undefined;
      if (typeof rawSha !== 'string' || !/^[0-9a-f]{64}$/i.test(rawSha.trim())) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Field "contentSha256" must be a 64-character hex SHA-256 string.',
        );
      }
      const contentSha256 = rawSha.trim().toLowerCase();

      const dup = await findActiveDuplicateBySha256(db, blobStorage, projectId, contentSha256, {
        backfillLegacyBlobs: true,
      });
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;

      if (dup) {
        res.status(200).json({
          duplicate: true,
          contentSha256,
          existingSource: {
            id: dup.id,
            title: dup.title,
            filename: dup.filename,
            modality: dup.modality,
            sliceCount: dup.sliceCount,
          },
        } satisfies CheckDuplicateSourceResponse);
        return;
      }

      res.status(200).json({
        duplicate: false,
        contentSha256,
        existingSource: null,
      } satisfies CheckDuplicateSourceResponse);
    } catch (err: unknown) {
      if (isAbortLikeError(err, abortController.signal) || res.writableEnded || res.destroyed) {
        return;
      }
      throw err;
    } finally {
      req.off('aborted', onAbort);
      res.off('close', onResClose);
    }
  }));

  // DELETE /api/projects/:projectId/sources/:sourceId (?permanent=true|1)
  router.delete('/projects/:projectId/sources/:sourceId', asyncHandler(async (req, res) => {
    const { projectId, sourceId } = req.params;
    assertSafeProjectId(projectId);
    assertSafeSourceId(sourceId);
    await assertProjectExists(db, projectId);
    const permanent = req.query.permanent === 'true' || req.query.permanent === '1';
    if (permanent) {
      const result = await permanentlyDeleteSourceInDb(db, blobStorage, projectId, sourceId, {
        onBlobEvict: (pid, sid, blobKey) => evictPdfPageCache(pid, sid, blobKey),
      });
      evictPdfPageCache(projectId, result.sourceId, result.evictedBlobKey);
      await projectMirror?.removeSourceBestEffort(projectId, result.sourceId);
      const workspace = await attachWorkspace(req, await enrichWorkspaceNonSeedSlices(db, result.workspace));
      res.status(200).json({
        ok: true,
        mode: 'permanent',
        sourceId: result.sourceId,
        title: result.title,
        sliceCount: result.sliceCount,
        orphanNodeCount: result.orphanNodeCount,
        orphanEdgeCount: result.orphanEdgeCount,
        blobReclaimed: result.blobReclaimed,
        workspace,
      } satisfies DeleteSourceResponse);
      return;
    }
    // Soft delete: never delete backing blob or evict PDF page cache.
    const result = await softDeleteSourceInDb(db, projectId, sourceId);
    await projectMirror?.removeSourceBestEffort(projectId, result.sourceId);
    const workspace = await attachWorkspace(req, await enrichWorkspaceNonSeedSlices(db, result.workspace));
    res.status(200).json({
      ok: true,
      mode: 'soft',
      sourceId: result.sourceId,
      title: result.title,
      sliceCount: result.sliceCount,
      orphanNodeCount: result.orphanNodeCount,
      orphanEdgeCount: result.orphanEdgeCount,
      deletedAt: result.deletedAt,
      workspace,
    } satisfies DeleteSourceResponse);
  }));

  // POST /api/projects/:projectId/sources/:sourceId/restore
  router.post('/projects/:projectId/sources/:sourceId/restore', asyncHandler(async (req, res) => {
    const { projectId, sourceId } = req.params;
    assertSafeProjectId(projectId);
    assertSafeSourceId(sourceId);
    await assertProjectExists(db, projectId);
    const expectedDeletedAt =
      isPlainObject(req.body) && typeof req.body.expectedDeletedAt === 'string' && req.body.expectedDeletedAt.trim()
        ? req.body.expectedDeletedAt.trim()
        : null;
    try {
      const result = await restoreSourceInDb(
        db,
        projectId,
        sourceId,
        expectedDeletedAt ? { expectedDeletedAt } : undefined,
      );
      await projectMirror?.syncSourceBestEffort(projectId, result.sourceId);
      const workspace = await attachWorkspace(req, await enrichWorkspaceNonSeedSlices(db, result.workspace));
      res.status(200).json({
        ok: true,
        sourceId: result.sourceId,
        title: result.title,
        sliceCount: result.sliceCount,
        restoredNodeCount: result.restoredNodeCount,
        restoredEdgeCount: result.restoredEdgeCount,
        workspace,
      } satisfies RestoreSourceResponse);
    } catch (err: unknown) {
      if (err instanceof SourceNotTrashedError) {
        throw new HttpRequestError(409, 'SOURCE_NOT_TRASHED', err.message);
      }
      if (err instanceof SourceRestoreBatchMismatchError) {
        throw new HttpRequestError(409, 'RESTORE_BATCH_MISMATCH', err.message);
      }
      if (err instanceof SourceRestoreAmbiguousError) {
        res.status(409).json({
          errorCode: 'SOURCE_RESTORE_AMBIGUOUS',
          code: 'SOURCE_RESTORE_AMBIGUOUS',
          error: err.message,
          message: err.message,
          query: err.query,
          candidates: err.candidates,
        });
        return;
      }
      if (err instanceof SourceTargetConflictError) {
        throw new HttpRequestError(409, err.code, err.message);
      }
      if (err instanceof SourceNotFoundError) {
        throw new HttpRequestError(404, 'SOURCE_NOT_FOUND', err.message);
      }
      throw err;
    }
  }));

  // POST /api/projects/:projectId/sources/upload
  router.post(
    '/projects/:projectId/sources/upload',
    asyncHandler(async (req, _res, next) => {
      await assertProjectExists(db, req.params.projectId);
      next();
    }),
    handleMultipartFile,
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const uploadAbort = new AbortController();
      const guestUid = getActiveGuestUid() ?? ((req as CloudAuthRequest).cloudUser?.isGuest ? (req as CloudAuthRequest).cloudUser!.uid : null);
      const guestAbortReg = guestUid ? registerGuestAbortController(guestUid) : null;
      const onGuestAbort = () => {
        if (!uploadAbort.signal.aborted) {
          uploadAbort.abort(guestAbortReg?.signal.reason);
        }
      };
      guestAbortReg?.signal.addEventListener('abort', onGuestAbort, { once: true });
      const onAbort = () => {
        if (!uploadAbort.signal.aborted) {
          const err = new Error('Upload cancelled by client disconnect.');
          err.name = 'AbortError';
          uploadAbort.abort(err);
        }
      };
      const onResClose = () => {
        if (!res.writableEnded) onAbort();
      };
      // Attach to req 'aborted' + res 'close' (NEVER req 'close' or req.destroyed which fire when body finishes).
      req.on('aborted', onAbort);
      res.on('close', onResClose);
      if (req.aborted || res.destroyed) onAbort();
      if (guestAbortReg?.signal.aborted) onGuestAbort();

      try {
        if (uploadAbort.signal.aborted) {
          sendUploadCancelledIfOpen(res);
          return;
        }
        const file = assertUploadedFilePresentAndClean(req);
        const validated = validateAndNormalizeUploadedFile(file);
        const filename = sanitizeWellFormedUtf16(validated.filename);
        const mimeType = validated.mimeType;
        if (!isBinaryMediaInput({ mimeType, filename, buffer: file.buffer }) && file.buffer.includes(0x00)) {
          throw new HttpRequestError(400, 'INVALID_TEXT_ENCODING', 'Text upload contains invalid NUL (0x00) bytes.');
        }
        const rawTitle = isPlainObject(req.body) && typeof req.body.title === 'string'
          ? sanitizeWellFormedUtf16(req.body.title.trim())
          : undefined;
        const duplicatePolicy = parseDuplicatePolicy(req);
        const contentSha256 = computeBufferSha256(file.buffer);
        const dup = await findActiveDuplicateBySha256(db, blobStorage, projectId, contentSha256, {
          backfillLegacyBlobs: true,
        });
        if (uploadAbort.signal.aborted) {
          sendUploadCancelledIfOpen(res);
          return;
        }
        if (dup && duplicatePolicy === 'reject') {
          sendDuplicateSource(res, contentSha256, {
            id: dup.id,
            title: dup.title,
            filename: dup.filename,
            modality: dup.modality,
            sliceCount: dup.sliceCount,
          });
          return;
        }

        const slicerInput: Record<string, unknown> = {
          title: rawTitle || undefined,
          filename,
          mimeType,
          fileBase64: file.buffer.toString('base64'),
          persistMessage: false,
          contentSha256,
          duplicatePolicy,
          ...(dup && duplicatePolicy === 'replace' ? { sourceId: dup.id } : {}),
        };
        const invokeSlicer = () =>
          runSlicerAndRespond(
            req,
            res,
            registry,
            modelRouter,
            makeSkillCtx(projectId, uploadAbort.signal),
            slicerInput,
            dup && duplicatePolicy === 'replace'
              ? () => evictPdfPageCache(projectId, dup.id, dup.blobKey)
              : undefined,
          );
        if (guestUid) {
          // Atomically reserve upload bytes once for every accepted multipart upload
          // (both plain-text and binary) and mark ALS so putBlob does not double-charge (P1-8).
          await consumeGuestUploadBytes(db, guestUid, file.buffer.byteLength, readGuestLimitsConfig(deps.env ?? process.env));
          await runWithPrechargedGuestUpload(guestUid, file.buffer.byteLength, invokeSlicer);
        } else {
          await invokeSlicer();
        }
      } catch (err: unknown) {
        if (isAbortLikeError(err, uploadAbort.signal)) {
          sendUploadCancelledIfOpen(res);
          return;
        }
        throw err;
      } finally {
        req.off('aborted', onAbort);
        res.off('close', onResClose);
        guestAbortReg?.signal.removeEventListener('abort', onGuestAbort);
        guestAbortReg?.dispose();
      }
    }),
  );

  // POST /api/projects/:projectId/sources/:sourceId/rebind-blob
  router.post(
    '/projects/:projectId/sources/:sourceId/rebind-blob',
    asyncHandler(async (req, res, next) => {
      const { projectId, sourceId } = req.params;
      assertSafeProjectId(projectId);
      assertSafeSourceId(sourceId);
      await assertProjectExists(db, projectId);
      res.locals.rebindExistingSource = await loadSourceBlobOrThrow(projectId, sourceId, 'SOURCE_NOT_FOUND');
      next();
    }),
    handleMultipartFile,
    asyncHandler(async (req, res) => {
      const { projectId, sourceId } = req.params;
      const file = assertUploadedFilePresentAndClean(req);
      const validated = validateAndNormalizeUploadedFile(file, { skipPngCompletenessCheck: true });
      const rawClientMime = cleanMimeType(file.mimetype);
      const rawClientName = sanitizeWellFormedUtf16((file.originalname || 'upload').trim()) || 'upload';
      const rawClientExt = path.posix.extname(rawClientName.replace(/\\/g, '/')).toLowerCase();
      const magicMime = detectRebindMediaMagicMime(file.buffer);

      let filename = sanitizeWellFormedUtf16(validated.filename);
      let mimeType = validated.mimeType;
      if (
        !isSupportedDeclaredMime(rawClientMime) &&
        magicMime &&
        ['', '.bin', '.aac', '.m4a', '.mp4', '.webm'].includes(rawClientExt)
      ) {
        mimeType = magicMime;
        if (rawClientExt === '' || rawClientExt === '.bin') {
          const extFromMime = DEFAULT_EXT_BY_MIME[magicMime] ?? '';
          if (extFromMime) {
            const stem = rawClientExt === '.bin' ? rawClientName.slice(0, -4) || 'upload' : rawClientName;
            filename = `${stem}${extFromMime}`;
          }
        }
      }

      const existingSource = res.locals.rebindExistingSource as
        | { id: string; modality: SourceModality; filename: string; mimeType: string | null }
        | undefined;
      if (!existingSource) {
        throw new HttpRequestError(404, 'SOURCE_NOT_FOUND', `Source "${sourceId}" does not exist in project "${projectId}".`);
      }

      const cleanMime = cleanMimeType(mimeType);
      const expectedMediaFamily: SourceMediaFamily = classifySourceMediaFamily(existingSource);
      const declaredFamily = classifyUploadedMediaFamily({ mimeType, filename });
      const magicFamily = magicMime ? classifyUploadedMediaFamily({ mimeType: magicMime }) : null;

      if ((magicFamily && magicFamily !== expectedMediaFamily) || declaredFamily !== expectedMediaFamily) {
        sendIncompatibleMedia(
          res,
          new IncompatibleMediaTypeError({
            expectedModality: existingSource.modality,
            expectedMediaFamily,
            actualMediaFamily: magicFamily ?? declaredFamily ?? 'unknown',
            actualMimeType: magicMime ?? (cleanMime || 'application/octet-stream'),
          }),
        );
        return;
      }

      const mimeMatchesFamily =
        SUPPORTED_UPLOAD_MIMES.has(cleanMime) &&
        (expectedMediaFamily !== 'image' || cleanMime.startsWith('image/')) &&
        (expectedMediaFamily !== 'pdf' || cleanMime === 'application/pdf') &&
        (expectedMediaFamily !== 'audio' || cleanMime.startsWith('audio/')) &&
        (expectedMediaFamily !== 'video' || cleanMime.startsWith('video/'));
      if (!mimeMatchesFamily) {
        throw new HttpRequestError(422, 'INVALID_MEDIA', `The uploaded ${expectedMediaFamily} file has an unsupported format.`);
      }

      const integrity = validateRebindMediaIntegrity({ expectedMediaFamily, mimeType: cleanMime, buffer: file.buffer });
      if (!integrity.ok) throw new HttpRequestError(422, 'INVALID_MEDIA', integrity.reason);

      if (expectedMediaFamily === 'text' && !isBinaryMediaInput({ mimeType, filename, buffer: file.buffer }) && file.buffer.includes(0x00)) {
        throw new HttpRequestError(400, 'INVALID_TEXT_ENCODING', 'Text upload contains invalid NUL (0x00) bytes.');
      }

      const contentSha256 = computeBufferSha256(file.buffer);
      const stored = await blobStorage.putBlob({ projectId, filename, mimeType, buffer: file.buffer });
      let previousBlobKey: string | null = null;
      try {
        previousBlobKey = (await rebindSourceBlobInDb(db, {
          projectId, sourceId, filename, mimeType, blobKey: stored.blobKey, sizeBytes: stored.sizeBytes, contentSha256,
        })).previousBlobKey;
      } catch (err: unknown) {
        await blobStorage.deleteBlob?.(projectId, stored.blobKey).catch(() => undefined);
        if (err instanceof SourceNotFoundError) throw new HttpRequestError(404, 'SOURCE_NOT_FOUND', err.message);
        if (err instanceof SourceTargetConflictError) throw new HttpRequestError(409, err.code, err.message);
        if (err instanceof IncompatibleMediaTypeError) {
          sendIncompatibleMedia(res, err);
          return;
        }
        throw err;
      }

      if (previousBlobKey && previousBlobKey !== stored.blobKey) {
        const stillReferenced = await isBlobReferencedAnywhere(db, previousBlobKey);
        if (!stillReferenced) {
          await blobStorage.deleteBlob?.(projectId, previousBlobKey).catch(() => undefined);
        }
      }

      evictPdfPageCache(projectId, sourceId, previousBlobKey);
      await projectMirror?.syncSourceBestEffort(projectId, sourceId);

      const workspace = await attachWorkspace(req, await hydrateEnrichedWorkspace(db, projectId));
      const updatedSource = workspace.sources.find((s) => s.id === sourceId);
      if (!updatedSource) {
        throw new HttpRequestError(404, 'SOURCE_NOT_FOUND', `Source "${sourceId}" does not exist in project "${projectId}".`);
      }
      const missingBlobSources: MissingBlobSourceInfo[] = workspace.sources
        .filter((s) => s.missingOriginalBlob && !s.hasBlob)
        .map((s) => ({
          sourceId: s.id, title: s.title, modality: s.modality,
          ...(s.filename ? { fileName: s.filename } : {}),
          ...(s.mimeType ? { mimeType: s.mimeType } : {}),
        }));
      res.status(200).json({
        ok: true, projectId, sourceId, source: updatedSource, workspace,
        missingBlobSources, missingBlobSourceCount: missingBlobSources.length,
      } satisfies RebindSourceBlobResponse);
    }),
  );

  // POST /api/projects/:projectId/sources/note
  router.post('/projects/:projectId/sources/note', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    await assertProjectExists(db, projectId);
    if (!isPlainObject(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Request body must be a JSON object.');
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    if (!title) throw new HttpRequestError(400, 'INVALID_NOTE_TITLE', 'Note "title" is required and must not be empty.');
    if (!content) throw new HttpRequestError(400, 'INVALID_NOTE_CONTENT', 'Note "content" is required and must not be empty.');

    let modality: SourceModality = 'document';
    if (req.body.modality !== undefined && req.body.modality !== null) {
      if (typeof req.body.modality !== 'string' || !VALID_MODALITIES.has(req.body.modality as SourceModality)) {
        throw new HttpRequestError(400, 'INVALID_MODALITY', `Invalid modality "${formatSafePrimitive(req.body.modality)}".`);
      }
      modality = req.body.modality as SourceModality;
    }
    await runSlicerAndRespond(req, res, registry, modelRouter, makeSkillCtx(projectId), {
      title, modality, content, persistMessage: false,
    });
  }));

  // POST /api/projects/:projectId/sources/preset
  router.post('/projects/:projectId/sources/preset', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    await assertProjectExists(db, projectId);
    if (!isPlainObject(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Request body must be a JSON object.');
    const presetId = typeof req.body.presetId === 'string' ? req.body.presetId.trim() : '';
    if (!presetId) throw new HttpRequestError(400, 'INVALID_PRESET_ID', 'Field "presetId" is required and must not be empty.');
    try {
      const result = await ingestCase04Preset(db, projectId, presetId);
      await projectMirror?.syncProjectBestEffort(projectId);
      res.status(200).json({ workspace: await attachWorkspace(req, await enrichWorkspaceNonSeedSlices(db, result.workspace)) } satisfies WorkspaceResponse);
    } catch (err: unknown) {
      if (err instanceof ProjectNotFoundError) throw err;
      if (err instanceof Error) {
        if (/Unknown Case #04 preset ID/i.test(err.message)) throw new HttpRequestError(400, 'UNKNOWN_PRESET_ID', err.message);
        if (/is not staged in project/i.test(err.message)) throw new HttpRequestError(404, 'PRESET_NOT_STAGED', err.message);
      }
      throw err;
    }
  }));

  // POST /api/projects/:projectId/sources/:sourceId/reslice
  router.post('/projects/:projectId/sources/:sourceId/reslice', asyncHandler(async (req, res) => {
    const { projectId, sourceId } = req.params;
    assertSafeProjectId(projectId);
    assertSafeSourceId(sourceId);
    await assertProjectExists(db, projectId);
    const src = await loadSourceBlobOrThrow(projectId, sourceId, 'SOURCE_NOT_FOUND');
    if (!src.blobKey) {
      throw new HttpRequestError(400, 'RESLICE_REQUIRES_BLOB', `Source "${sourceId}" has no stored binary media blob to re-slice.`);
    }
    await runSlicerAndRespond(req, res, registry, modelRouter, makeSkillCtx(projectId), {
      sourceId: src.id, title: src.title, filename: src.filename, mimeType: src.mimeType,
      modality: src.modality, blobKey: src.blobKey, persistMessage: false,
    });
  }));

  // PATCH /api/projects/:projectId/curation
  router.patch('/projects/:projectId/curation', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    if (!isPlainObject(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Curation patch body must be a JSON object.');
    const patch = validateCurationPatchBody(req.body);

    const workspace = await db.transaction(async (tx) => {
      // Serialize curation patches without locking project rows ahead of source/slice writers.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:curation'), hashtext(${projectId}))`);
      const [project] = await tx.select({ uiStateJson: schema.projects.uiStateJson }).from(schema.projects).where(eq(schema.projects.id, projectId));
      if (!project) throw new ProjectNotFoundError(projectId);

      const previousState = await hydrateEnrichedWorkspace(tx, projectId);
      let nextState: StudioState = previousState;
      const sourceIds = new Set(nextState.sources.map((s) => s.id));
      const sliceIds = new Set(nextState.slices.map((s) => s.id));

      if (patch.resetFilters === true) nextState = resetCurateFilters(nextState);
      if (typeof patch.focusAll === 'boolean') nextState = focusAllSources(nextState, patch.focusAll);
      if (typeof patch.toggleSourceId === 'string' && sourceIds.has(patch.toggleSourceId)) {
        nextState = toggleSourceInclusion(nextState, patch.toggleSourceId);
      }
      if (patch.setSourceIncluded) {
        const target = nextState.sources.find((s) => s.id === patch.setSourceIncluded!.sourceId);
        if (target && target.included !== patch.setSourceIncluded.included) {
          nextState = toggleSourceInclusion(nextState, target.id);
        }
      }
      if (typeof patch.toggleSliceId === 'string' && sliceIds.has(patch.toggleSliceId)) {
        nextState = toggleSliceFocus(nextState, patch.toggleSliceId);
      }

      const hasFilterPatch =
        !patch.resetFilters &&
        (patch.sourceFilterId !== undefined ||
          patch.modalityFilter !== undefined ||
          patch.contentCategoryFilter !== undefined ||
          patch.signalFilterId !== undefined ||
          patch.themeFilter !== undefined);
      if (hasFilterPatch) {
        const safeSourceFilterId =
          patch.sourceFilterId === undefined ? undefined
            : patch.sourceFilterId === null ? null
              : sourceIds.has(patch.sourceFilterId) ? patch.sourceFilterId : undefined;
        if (
          safeSourceFilterId !== undefined ||
          patch.modalityFilter !== undefined ||
          patch.contentCategoryFilter !== undefined ||
          patch.signalFilterId !== undefined ||
          patch.themeFilter !== undefined
        ) {
          nextState = applyCurateFilters(nextState, {
            ...(safeSourceFilterId !== undefined ? { sourceFilterId: safeSourceFilterId } : {}),
            ...(patch.modalityFilter !== undefined ? { modalityFilter: patch.modalityFilter } : {}),
            ...(patch.contentCategoryFilter !== undefined ? { contentCategoryFilter: patch.contentCategoryFilter } : {}),
            ...(patch.signalFilterId !== undefined ? { signalFilterId: patch.signalFilterId } : {}),
            ...(patch.themeFilter !== undefined ? { themeFilter: patch.themeFilter ?? 'all' } : {}),
          });
        }
      }

      if (Array.isArray(patch.focusOnlySliceIds)) {
        const focusedState = applySliceIdsFocus(nextState, patch.focusOnlySliceIds, 'custom selection');
        nextState = hasFilterPatch
          ? {
              ...focusedState,
              activeSliceTheme: nextState.activeSliceTheme,
              activeThemeSlug: nextState.activeThemeSlug,
              curateModalityFilter: nextState.curateModalityFilter,
              curateContentCategoryFilter: nextState.curateContentCategoryFilter ?? null,
              curateSignalFilterId: nextState.curateSignalFilterId,
            }
          : focusedState;
      }
      if (Array.isArray(patch.includeSliceIds)) {
        const cleanIds = patch.includeSliceIds.filter((id) => sliceIds.has(id));
        if (cleanIds.length > 0) nextState = includeSlicesInFocus(nextState, cleanIds);
      }
      if (patch.sourcesSubPage !== undefined) nextState = { ...nextState, sourcesSubPage: patch.sourcesSubPage };
      if (patch.highlightedSliceId !== undefined) {
        nextState = {
          ...nextState,
          highlightedSliceId: patch.highlightedSliceId && sliceIds.has(patch.highlightedSliceId) ? patch.highlightedSliceId : null,
        };
      }

      const now = new Date();
      const prevUi: ProjectUiStateJson = isPlainObject(project.uiStateJson) ? { ...project.uiStateJson } : {};
      const prevSeq = typeof prevUi.seq === 'number' && Number.isFinite(prevUi.seq) ? prevUi.seq : 1;

      const prevSliceFocus = new Map(previousState.slices.map((s) => [s.id, s.focused]));
      for (const sl of nextState.slices) {
        if (prevSliceFocus.get(sl.id) === sl.focused) continue;
        await tx.update(schema.dataSlices).set({ focused: sl.focused, updatedAt: now })
          .where(and(eq(schema.dataSlices.projectId, projectId), eq(schema.dataSlices.id, sl.id)));
      }
      const prevSrcInc = new Map(previousState.sources.map((s) => [s.id, s.included]));
      for (const src of nextState.sources) {
        if (prevSrcInc.get(src.id) === src.included) continue;
        await tx.update(schema.sources).set({ included: src.included, updatedAt: now })
          .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, src.id)));
      }

      const nextUi: ProjectUiStateJson = {
        ...prevUi,
        sourcesSubPage: nextState.sourcesSubPage,
        highlightedSliceId: nextState.highlightedSliceId,
        sourceFilterId: nextState.sourceFilterId,
        curateModalityFilter: nextState.curateModalityFilter,
        curateContentCategoryFilter: nextState.curateContentCategoryFilter ?? null,
        curateSignalFilterId: nextState.curateSignalFilterId,
        activeSliceTheme: nextState.activeSliceTheme,
        activeThemeSlug: nextState.activeThemeSlug ?? nextState.activeSliceTheme,
        notice: nextState.notice,
        seq: prevSeq + 1,
      };
      await tx.update(schema.projects).set({ activeStage: 'sources', uiStateJson: nextUi, updatedAt: now })
        .where(eq(schema.projects.id, projectId));
      return hydrateEnrichedWorkspace(tx, projectId);
    });
    res.status(200).json({ workspace: await attachWorkspace(req, workspace) } satisfies WorkspaceResponse);
  }));

  // GET & HEAD /api/projects/:projectId/sources/:sourceId/media
  const handleSourceMedia = asyncHandler(async (req, res) => {
    const { projectId, sourceId } = req.params;
    assertSafeProjectId(projectId);
    assertSafeSourceId(sourceId);
    await assertProjectExists(db, projectId);
    const sourceRow = await loadSourceBlobOrThrow(projectId, sourceId, 'MEDIA_NOT_FOUND');
    if ((!sourceRow.hasBlob && !sourceRow.blobKey) || !sourceRow.blobKey) {
      throw new HttpRequestError(404, 'MEDIA_NOT_FOUND', `No backing media blob exists for source "${sourceId}".`);
    }
    await streamTargetOrRedirect(req, res, projectId, sourceRow.blobKey, sourceRow.mimeType);
  });
  router.route('/projects/:projectId/sources/:sourceId/media').get(handleSourceMedia).head(handleSourceMedia);

  // GET /api/projects/:projectId/sources/:sourceId/pdf-page/:pageNo
  router.get('/projects/:projectId/sources/:sourceId/pdf-page/:pageNo', asyncHandler(async (req, res) => {
    const { projectId, sourceId, pageNo: rawPage } = req.params;
    assertSafeProjectId(projectId);
    assertSafeSourceId(sourceId);
    const pageNo = Number.parseInt(String(rawPage ?? ''), 10);
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > 500) {
      throw new HttpRequestError(400, 'INVALID_PDF_PAGE', 'PDF page number must be an integer between 1 and 500.');
    }
    await assertProjectExists(db, projectId);
    const sourceRow = await loadSourceBlobOrThrow(projectId, sourceId, 'MEDIA_NOT_FOUND');
    if ((!sourceRow.hasBlob && !sourceRow.blobKey) || !sourceRow.blobKey) {
      throw new HttpRequestError(404, 'MEDIA_NOT_FOUND', `No backing PDF blob exists for source "${sourceId}".`);
    }

    const isGuestReq = Boolean((req as CloudAuthRequest).cloudUser?.isGuest || getActiveGuestUid());
    const sendPng = (buf: Buffer) => {
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', isGuestReq ? 'no-store' : 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(buf);
    };
    const cacheKey = `${projectId}::${sourceRow.blobKey}::p${pageNo}`;
    const cached = pdfPagePngCache.get(cacheKey);
    if (cached) return sendPng(cached);

    const { buffer: pdfBuffer } = await blobStorage.readBlobBuffer(projectId, sourceRow.blobKey);
    if (pdfBuffer.byteLength < 8 || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new HttpRequestError(415, 'NOT_A_PDF', `Source "${sourceId}" is not a binary PDF document.`);
    }
    const pngBuf = await renderSinglePdfPagePng(pdfBuffer, pageNo, deps.env);
    if (!pngBuf) {
      throw new HttpRequestError(501, 'PDF_RENDER_UNAVAILABLE', 'Server-side PDF page rasterizer is unavailable for this page.');
    }
    if (pdfPagePngCache.size >= PDF_PAGE_PNG_CACHE_MAX) {
      const oldestKey = pdfPagePngCache.keys().next().value;
      if (oldestKey) pdfPagePngCache.delete(oldestKey);
    }
    pdfPagePngCache.set(cacheKey, pngBuf);
    sendPng(pngBuf);
  }));

  const handleMissingBlobKey = asyncHandler(async () => {
    throw new BlobPathTraversalError('Blob key must not be empty.');
  });
  router.route('/projects/:projectId/blobs').get(handleMissingBlobKey).head(handleMissingBlobKey);

  const handleProjectBlob = asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    const rawWildcard = (req.params as Record<string, string | undefined>)['0'] ?? '';
    assertSafeProjectId(projectId);
    assertSafeBlobKey(rawWildcard);
    await assertProjectExists(db, projectId);
    await streamTargetOrRedirect(req, res, projectId, rawWildcard);
  });
  router.route('/projects/:projectId/blobs/*').get(handleProjectBlob).head(handleProjectBlob);

  return router;
}
