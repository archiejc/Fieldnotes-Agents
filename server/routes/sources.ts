import path from 'node:path';
import { crc32 } from 'node:zlib';
import { and, eq, sql } from 'drizzle-orm';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import multer from 'multer';
import type {
  CurationPatchRequest,
  MissingBlobSourceInfo,
  ModelNotConfiguredHttpError,
  RebindSourceBlobResponse,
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
import {
  defaultSkillRegistry,
  type SkillRegistry,
} from '../skills/registry';
import {
  ModelNotConfiguredError,
  type SkillExecutionContext,
} from '../skills/types';
import {
  assertSafeBlobKey,
  assertSafeProjectId,
  BlobPathTraversalError,
  normalizeMimeType,
  serveLocalBlobWithRange,
  type BlobStorageAdapter,
} from '../storage/blobStorage';
import {
  asyncHandler,
  enrichWorkspaceNonSeedSlices,
  HttpRequestError,
  hydrateEnrichedWorkspace,
} from './projects';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const PDF_PAGE_PNG_CACHE_MAX = 48;

// hq#19: /pdf-page/:pageNo must NEVER fall back to the pure-JS 48px placeholder
// raster; when no real host rasterizer exists the route returns 501 instead.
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

const ALLOWED_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.mp4',
  '.mov',
  '.webm',
]);

const EXPLICITLY_BLOCKED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.html',
  '.htm',
  '.wasm',
  '.apk',
  '.dmg',
  '.iso',
  '.jar',
  '.py',
]);

const EXPLICITLY_BLOCKED_MIMES: ReadonlySet<string> = new Set([
  'application/x-msdownload',
  'application/x-executable',
  'application/x-dosexec',
  'application/x-msdos-program',
  'application/x-sh',
  'application/x-shellscript',
  'application/zip',
  'application/x-rar-compressed',
  'application/x-7z-compressed',
  'application/javascript',
  'text/javascript',
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
  'application/ecmascript',
  'text/ecmascript',
  'application/wasm',
]);

const SUPPORTED_UPLOAD_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/markdown',
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'text/csv',
  'text/tab-separated-values',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp4',
  'audio/x-m4a',
  'audio/ogg',
  'audio/flac',
  'audio/x-flac',
  'audio/aac',
  'audio/x-aac',
  'audio/webm',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/x-ms-bmp',
  'video/mp4',
  'video/quicktime',
  'video/webm',
]);

const VALID_MODALITIES: ReadonlySet<SourceModality> = new Set([
  'document',
  'audio',
  'image',
  'video',
]);

const VALID_CONTENT_CATEGORIES: ReadonlySet<SliceContentCategory> = new Set([
  'text',
  'image',
  'table',
  'formula',
  'audio',
  'video',
]);

const VALID_SUBPAGES: ReadonlySet<SourcesSubPageId> = new Set([
  'curation',
  'document',
  'audio',
  'image',
  'video',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCurationPatchBody(body: Record<string, unknown>): CurationPatchRequest {
  for (const nullableStrKey of [
    'sourceFilterId',
    'signalFilterId',
    'themeFilter',
    'highlightedSliceId',
  ] as const) {
    const val = body[nullableStrKey];
    if (val !== undefined && val !== null && typeof val !== 'string') {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        `Field "${nullableStrKey}" must be a string or null.`,
      );
    }
  }

  if (body.modalityFilter !== undefined && body.modalityFilter !== null) {
    if (
      typeof body.modalityFilter !== 'string' ||
      !VALID_MODALITIES.has(body.modalityFilter as SourceModality)
    ) {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        `Invalid modalityFilter "${formatSafePrimitive(body.modalityFilter)}". Expected "document", "audio", "image", "video", or null.`,
      );
    }
  }

  if (
    body.contentCategoryFilter !== undefined &&
    body.contentCategoryFilter !== null
  ) {
    if (
      typeof body.contentCategoryFilter !== 'string' ||
      !VALID_CONTENT_CATEGORIES.has(
        body.contentCategoryFilter as SliceContentCategory,
      )
    ) {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        `Invalid contentCategoryFilter "${formatSafePrimitive(body.contentCategoryFilter)}". Expected "text", "image", "table", "formula", "audio", "video", or null.`,
      );
    }
  }

  if (body.sourcesSubPage !== undefined) {
    if (
      typeof body.sourcesSubPage !== 'string' ||
      !VALID_SUBPAGES.has(body.sourcesSubPage as SourcesSubPageId)
    ) {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        `Invalid sourcesSubPage "${formatSafePrimitive(body.sourcesSubPage)}".`,
      );
    }
  }

  for (const boolKey of ['resetFilters', 'focusAll'] as const) {
    const val = body[boolKey];
    if (val !== undefined && typeof val !== 'boolean') {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        `Field "${boolKey}" must be a boolean.`,
      );
    }
  }

  for (const strKey of ['toggleSourceId', 'toggleSliceId'] as const) {
    const val = body[strKey];
    if (val !== undefined && typeof val !== 'string') {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        `Field "${strKey}" must be a string.`,
      );
    }
  }

  for (const arrKey of ['focusOnlySliceIds', 'includeSliceIds'] as const) {
    const val = body[arrKey];
    if (val !== undefined) {
      if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          `Field "${arrKey}" must be an array of strings.`,
        );
      }
    }
  }

  if (body.setSourceIncluded !== undefined) {
    if (
      !isPlainObject(body.setSourceIncluded) ||
      typeof body.setSourceIncluded.sourceId !== 'string' ||
      typeof body.setSourceIncluded.included !== 'boolean'
    ) {
      throw new HttpRequestError(
        400,
        'BAD_REQUEST',
        'Field "setSourceIncluded" must be an object with string "sourceId" and boolean "included".',
      );
    }
  }

  return body as CurationPatchRequest;
}

function hasExecutableMagicBytes(buf: Buffer): boolean {
  if (buf.byteLength >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    // Windows PE / DOS MZ header
    return true;
  }
  if (
    buf.byteLength >= 4 &&
    buf[0] === 0x7f &&
    buf[1] === 0x45 &&
    buf[2] === 0x4c &&
    buf[3] === 0x46
  ) {
    // Linux ELF executable
    return true;
  }
  if (
    buf.byteLength >= 4 &&
    ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xce) ||
      (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe))
  ) {
    // Mach-O binary
    return true;
  }
  return false;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR = 0x49484452;
const PNG_IDAT = 0x49444154;
const PNG_IEND = 0x49454e44;

function isCompletePng(buffer: Buffer): boolean {
  if (
    buffer.length < 33 ||
    !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    buffer.readUInt32BE(8) !== 13 ||
    buffer.readUInt32BE(12) !== PNG_IHDR ||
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
    if (crc32(buffer.subarray(offset + 4, checksumOffset)) !== buffer.readUInt32BE(checksumOffset)) {
      return false;
    }
    if (chunkType === PNG_IDAT && chunkLength > 0) hasImageData = true;
    if (chunkType === PNG_IEND) return hasImageData && chunkLength === 0;
    offset = checksumOffset + 4;
  }
  return false;
}

function detectKnownMediaMagicMime(buf: Buffer): string | null {
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return 'image/png';
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.byteLength >= 4 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.byteLength >= 12 &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.byteLength >= 6) {
    const gifHdr = buf.subarray(0, 6).toString('ascii');
    if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    (buf.byteLength >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') ||
    (buf.byteLength >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg';
  }
  if (buf.byteLength >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.byteLength >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac';
  }
  if (buf.byteLength >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.byteLength >= 12 ? buf.subarray(8, 12).toString('ascii') : '';
    if (brand.startsWith('M4A')) {
      return 'audio/mp4';
    }
    return 'video/mp4';
  }
  if (
    buf.byteLength >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return 'video/webm';
  }
  if (buf.byteLength >= 14 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

function isSupportedDeclaredMime(mime: string): boolean {
  return SUPPORTED_UPLOAD_MIMES.has(mime.split(';')[0].trim().toLowerCase());
}

function defaultExtensionForMime(mime: string): string {
  const clean = mime.split(';')[0].trim().toLowerCase();
  switch (clean) {
    case 'application/pdf':
      return '.pdf';
    case 'audio/wav':
    case 'audio/x-wav':
      return '.wav';
    case 'audio/mpeg':
      return '.mp3';
    case 'audio/ogg':
      return '.ogg';
    case 'audio/mp4':
      return '.m4a';
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'video/mp4':
      return '.mp4';
    case 'video/webm':
      return '.webm';
    case 'text/markdown':
    case 'application/markdown':
      return '.md';
    case 'text/csv':
      return '.csv';
    case 'text/plain':
      return '.txt';
    default:
      return '';
  }
}

function validateAndNormalizeUploadedFile(
  file: Express.Multer.File,
  options?: { skipPngCompletenessCheck?: boolean },
): {
  filename: string;
  mimeType: string;
} {
  if (hasExecutableMagicBytes(file.buffer)) {
    throw new HttpRequestError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Executable binary files are not allowed.',
    );
  }

  const rawName =
    sanitizeWellFormedUtf16((file.originalname || 'upload').trim()) || 'upload';
  const ext = path.posix.extname(rawName.replace(/\\/g, '/')).toLowerCase();
  const rawMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();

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
    const resolvedMime =
      isSupportedDeclaredMime(rawMime)
        ? rawMime
        : magicMime ?? normalizeMimeType(undefined, rawName);
    return {
      filename: rawName,
      mimeType: resolvedMime,
    };
  }

  // Fallback for Blob uploads where browser/client used 'upload.bin' or no extension
  if ((ext === '' || ext === '.bin') && (magicMime || isSupportedDeclaredMime(rawMime))) {
    const resolvedMime = magicMime ?? rawMime;
    const inferredExt = defaultExtensionForMime(resolvedMime);
    const stem = ext === '.bin' ? rawName.slice(0, -4) || 'upload' : rawName;
    const normalizedName = inferredExt ? `${stem}${inferredExt}` : rawName;
    return {
      filename: normalizedName,
      mimeType: resolvedMime,
    };
  }

  throw new HttpRequestError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    `Unsupported file format "${ext || rawMime || rawName}". Upload PDF, MP3/WAV, JPG/PNG, MP4, or TXT/MD.`,
  );
}

function prepareLocalMediaResponse(res: Response, mimeType: string): string {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isSupportedDeclaredMime(mimeType)) return mimeType;
  res.setHeader('Content-Disposition', 'attachment');
  return 'application/octet-stream';
}

async function assertProjectExists(
  db: AppDatabase,
  projectId: string,
): Promise<typeof schema.projects.$inferSelect> {
  const rows = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .limit(1);
  const project = rows[0];
  if (!project) {
    throw new ProjectNotFoundError(projectId);
  }
  return project;
}

function assertSafeSourceId(sourceId: string): void {
  if (
    !sourceId ||
    sourceId.trim() !== sourceId ||
    sourceId.includes('..') ||
    sourceId.includes('/') ||
    sourceId.includes('\\') ||
    sourceId.includes('\0')
  ) {
    throw new BlobPathTraversalError(`Unsafe sourceId segment: "${sourceId}"`);
  }
}

export interface SourcesRouterDeps {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ManageableModelRouter;
  skillRegistry?: SkillRegistry;
  env?: Record<string, string | undefined>;
}

export function createSourcesRouter(deps: SourcesRouterDeps): Router {
  const router = Router();
  const { db, blobStorage, modelRouter } = deps;
  const registry = deps.skillRegistry ?? defaultSkillRegistry;
  // hq#19: per-router-instance PNG cache (no module-global state leaking across
  // app instances or tests).
  const pdfPagePngCache = new Map<string, Buffer>();

  const uploadMiddleware = multer({
    storage: multer.memoryStorage(),
    defParamCharset: 'utf8',
    limits: {
      fileSize: MAX_UPLOAD_BYTES,
      fieldSize: 16 * 1024,
      fields: 8,
      parts: 10,
    },
  });

  const handleMultipartFile = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    uploadMiddleware.single('file')(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        next(
          new HttpRequestError(
            413,
            'PAYLOAD_TOO_LARGE',
            'Uploaded file exceeds the 50 MB size limit.',
          ),
        );
        return;
      }
      next(
        new HttpRequestError(
          400,
          'INVALID_MULTIPART_UPLOAD',
          err instanceof Error && err.message
            ? err.message
            : 'Invalid multipart upload.',
        ),
      );
    });
  };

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
      if (!req.file) {
        throw new HttpRequestError(
          400,
          'MISSING_FILE',
          'Multipart field "file" is required.',
        );
      }
      if (req.file.size === 0 || req.file.buffer.byteLength === 0) {
        throw new HttpRequestError(
          400,
          'EMPTY_FILE',
          'Uploaded file must not be empty (0 bytes).',
        );
      }

      if (
        (typeof req.file.originalname === 'string' &&
          req.file.originalname.includes('\0')) ||
        (typeof req.file.fieldname === 'string' &&
          req.file.fieldname.includes('\0')) ||
        (typeof req.file.mimetype === 'string' &&
          req.file.mimetype.includes('\0')) ||
        containsNullByte(req.body)
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Null bytes (\\u0000) are not allowed in upload metadata.',
        );
      }

      const validatedFile = validateAndNormalizeUploadedFile(req.file);
      const filename = sanitizeWellFormedUtf16(validatedFile.filename);
      const mimeType = validatedFile.mimeType;

      const isBinaryUpload = isBinaryMediaInput({
        mimeType,
        filename,
        buffer: req.file.buffer,
      });
      if (!isBinaryUpload && req.file.buffer.includes(0x00)) {
        throw new HttpRequestError(
          400,
          'INVALID_TEXT_ENCODING',
          'Text upload contains invalid NUL (0x00) bytes.',
        );
      }

      const rawTitle = isPlainObject(req.body)
        ? typeof req.body.title === 'string'
          ? sanitizeWellFormedUtf16(req.body.title.trim())
          : undefined
        : undefined;

      const slicerSkill = registry.getSkill('multimodal-slicer');
      const ctx: SkillExecutionContext = {
        db,
        blobStorage,
        modelRouter,
        projectId,
      };

      try {
        const out = await slicerSkill.run(
          {
            title: rawTitle || undefined,
            filename,
            mimeType,
            fileBase64: req.file.buffer.toString('base64'),
            persistMessage: false,
          },
          ctx,
        );

        const enrichedWorkspace = await enrichWorkspaceNonSeedSlices(
          db,
          out.workspace,
        );
        const enrichedSource =
          enrichedWorkspace.sources.find((s) => s.id === out.source.id) ??
          out.source;
        const enrichedSlices = enrichedWorkspace.slices.filter(
          (sl) => sl.sourceId === out.source.id,
        );

        const payload: UploadSourceResponse = {
          source: enrichedSource,
          slices: enrichedSlices,
          workspace: enrichedWorkspace,
        };
        res.status(200).json(payload);
      } catch (err: unknown) {
        if (err instanceof ModelNotConfiguredError) {
          const modelStatus = await modelRouter.getOnboardingStatus();
          const errPayload: ModelNotConfiguredHttpError = {
            errorCode: 'MODEL_NOT_CONFIGURED',
            requiredSlot: err.slot,
            message: err.message,
            modelStatus,
          };
          res.status(428).json(errPayload);
          return;
        }
        throw err;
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
      const existingRows = await db
        .select({
          id: schema.sources.id,
          modality: schema.sources.modality,
          filename: schema.sources.filename,
          mimeType: schema.sources.mimeType,
        })
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.projectId, projectId),
            eq(schema.sources.id, sourceId),
          ),
        )
        .limit(1);
      const existingSource = existingRows[0];
      if (!existingSource) {
        throw new HttpRequestError(
          404,
          'SOURCE_NOT_FOUND',
          `Source "${sourceId}" does not exist in project "${projectId}".`,
        );
      }
      res.locals.rebindExistingSource = existingSource;
      next();
    }),
    handleMultipartFile,
    asyncHandler(async (req, res) => {
      const { projectId, sourceId } = req.params;
      if (!req.file) {
        throw new HttpRequestError(
          400,
          'MISSING_FILE',
          'Multipart field "file" is required.',
        );
      }
      if (req.file.size === 0 || req.file.buffer.byteLength === 0) {
        throw new HttpRequestError(
          400,
          'EMPTY_FILE',
          'Uploaded file must not be empty (0 bytes).',
        );
      }

      if (
        (typeof req.file.originalname === 'string' &&
          req.file.originalname.includes('\0')) ||
        (typeof req.file.fieldname === 'string' &&
          req.file.fieldname.includes('\0')) ||
        (typeof req.file.mimetype === 'string' &&
          req.file.mimetype.includes('\0')) ||
        containsNullByte(req.body)
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Null bytes (\\u0000) are not allowed in upload metadata.',
        );
      }

      const validatedFile = validateAndNormalizeUploadedFile(req.file, {
        skipPngCompletenessCheck: true,
      });
      const rawClientMime = (req.file.mimetype || '').split(';')[0]!.trim().toLowerCase();
      const rawClientName =
        sanitizeWellFormedUtf16((req.file.originalname || 'upload').trim()) || 'upload';
      const rawClientExt = path.posix.extname(rawClientName.replace(/\\/g, '/')).toLowerCase();
      const magicMime = detectRebindMediaMagicMime(req.file.buffer);

      let filename = sanitizeWellFormedUtf16(validatedFile.filename);
      let mimeType = validatedFile.mimeType;
      if (
        !isSupportedDeclaredMime(rawClientMime) &&
        magicMime &&
        (rawClientExt === '' ||
          rawClientExt === '.bin' ||
          rawClientExt === '.aac' ||
          rawClientExt === '.m4a' ||
          rawClientExt === '.mp4' ||
          rawClientExt === '.webm')
      ) {
        mimeType = magicMime;
        if (rawClientExt === '' || rawClientExt === '.bin') {
          const extFromMime =
            defaultExtensionForMime(magicMime) ||
            (magicMime === 'audio/aac'
              ? '.aac'
              : magicMime === 'audio/webm'
                ? '.webm'
                : magicMime === 'audio/flac'
                  ? '.flac'
                  : '');
          if (extFromMime) {
            const stem =
              rawClientExt === '.bin' ? rawClientName.slice(0, -4) || 'upload' : rawClientName;
            filename = `${stem}${extFromMime}`;
          }
        }
      }

      const existingSource = (
        res.locals as {
          rebindExistingSource?: {
            id: string;
            modality: SourceModality;
            filename: string;
            mimeType: string | null;
          };
        }
      ).rebindExistingSource;
      if (!existingSource) {
        throw new HttpRequestError(
          404,
          'SOURCE_NOT_FOUND',
          `Source "${sourceId}" does not exist in project "${projectId}".`,
        );
      }

      const cleanMime = mimeType.split(';')[0]!.trim().toLowerCase();
      const expectedMediaFamily: SourceMediaFamily = classifySourceMediaFamily({
        modality: existingSource.modality,
        mimeType: existingSource.mimeType,
        filename: existingSource.filename,
      });
      const declaredFamily = classifyUploadedMediaFamily({ mimeType, filename });
      const magicFamily = magicMime ? classifyUploadedMediaFamily({ mimeType: magicMime }) : null;

      if (
        (magicFamily && magicFamily !== expectedMediaFamily) ||
        declaredFamily !== expectedMediaFamily
      ) {
        const actualMediaFamily = magicFamily ?? declaredFamily ?? 'unknown';
        const actualMimeType = magicMime ?? (cleanMime || 'application/octet-stream');
        const incompatibleErr = new IncompatibleMediaTypeError({
          expectedModality: existingSource.modality,
          expectedMediaFamily,
          actualMediaFamily,
          actualMimeType,
        });
        res.status(422).json({
          errorCode: incompatibleErr.code,
          code: incompatibleErr.code,
          expectedModality: incompatibleErr.expectedModality,
          expectedMediaFamily: incompatibleErr.expectedMediaFamily,
          actualMediaFamily: incompatibleErr.actualMediaFamily,
          actualMimeType: incompatibleErr.actualMimeType,
          error: incompatibleErr.message,
          message: incompatibleErr.message,
        });
        return;
      }

      if (
        !SUPPORTED_UPLOAD_MIMES.has(cleanMime) ||
        (expectedMediaFamily === 'image' && !cleanMime.startsWith('image/')) ||
        (expectedMediaFamily === 'pdf' && cleanMime !== 'application/pdf') ||
        (expectedMediaFamily === 'audio' && !cleanMime.startsWith('audio/')) ||
        (expectedMediaFamily === 'video' && !cleanMime.startsWith('video/'))
      ) {
        throw new HttpRequestError(
          422,
          'INVALID_MEDIA',
          `The uploaded ${expectedMediaFamily} file has an unsupported format.`,
        );
      }

      const integrity = validateRebindMediaIntegrity({
        expectedMediaFamily,
        mimeType: cleanMime,
        buffer: req.file.buffer,
      });
      if (!integrity.ok) {
        throw new HttpRequestError(422, 'INVALID_MEDIA', integrity.reason);
      }

      const isBinaryUpload = isBinaryMediaInput({
        mimeType,
        filename,
        buffer: req.file.buffer,
      });
      if (expectedMediaFamily === 'text' && !isBinaryUpload && req.file.buffer.includes(0x00)) {
        throw new HttpRequestError(
          400,
          'INVALID_TEXT_ENCODING',
          'Text upload contains invalid NUL (0x00) bytes.',
        );
      }

      const stored = await blobStorage.putBlob({
        projectId,
        filename,
        mimeType,
        buffer: req.file.buffer,
      });

      let previousBlobKey: string | null = null;
      try {
        const rebound = await rebindSourceBlobInDb(db, {
          projectId,
          sourceId,
          filename,
          mimeType,
          blobKey: stored.blobKey,
          sizeBytes: stored.sizeBytes,
        });
        previousBlobKey = rebound.previousBlobKey;
      } catch (err: unknown) {
        await blobStorage.deleteBlob?.(projectId, stored.blobKey).catch(() => undefined);
        if (err instanceof SourceNotFoundError) {
          throw new HttpRequestError(404, 'SOURCE_NOT_FOUND', err.message);
        }
        if (err instanceof IncompatibleMediaTypeError) {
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
          return;
        }
        throw err;
      }

      if (previousBlobKey && previousBlobKey !== stored.blobKey) {
        const remainingRefs = await db
          .select({ id: schema.sources.id })
          .from(schema.sources)
          .where(
            and(
              eq(schema.sources.projectId, projectId),
              eq(schema.sources.blobKey, previousBlobKey),
            ),
          )
          .limit(1);
        if (remainingRefs.length === 0) {
          await blobStorage.deleteBlob?.(projectId, previousBlobKey).catch(() => undefined);
        }
      }

      const cachePrefixes = [`${projectId}::${sourceId}::`];
      if (previousBlobKey) {
        cachePrefixes.push(`${projectId}::${previousBlobKey}::`);
      }
      for (const cacheKey of Array.from(pdfPagePngCache.keys())) {
        if (cachePrefixes.some((prefix) => cacheKey.startsWith(prefix))) {
          pdfPagePngCache.delete(cacheKey);
        }
      }

      const workspace = await hydrateEnrichedWorkspace(db, projectId);
      const updatedSource = workspace.sources.find((s) => s.id === sourceId);
      if (!updatedSource) {
        throw new HttpRequestError(
          404,
          'SOURCE_NOT_FOUND',
          `Source "${sourceId}" does not exist in project "${projectId}".`,
        );
      }

      const missingBlobSources: MissingBlobSourceInfo[] = workspace.sources
        .filter((s) => s.missingOriginalBlob && !s.hasBlob)
        .map((s) => ({
          sourceId: s.id,
          title: s.title,
          modality: s.modality,
          ...(s.filename ? { fileName: s.filename } : {}),
          ...(s.mimeType ? { mimeType: s.mimeType } : {}),
        }));

      const payload: RebindSourceBlobResponse = {
        ok: true,
        projectId,
        sourceId,
        source: updatedSource,
        workspace,
        missingBlobSources,
        missingBlobSourceCount: missingBlobSources.length,
      };
      res.status(200).json(payload);
    }),
  );

  // POST /api/projects/:projectId/sources/note
  router.post(
    '/projects/:projectId/sources/note',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      await assertProjectExists(db, projectId);

      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Request body must be a JSON object.',
        );
      }

      const title =
        typeof req.body.title === 'string' ? req.body.title.trim() : '';
      const content =
        typeof req.body.content === 'string' ? req.body.content.trim() : '';

      if (!title) {
        throw new HttpRequestError(
          400,
          'INVALID_NOTE_TITLE',
          'Note "title" is required and must not be empty.',
        );
      }
      if (!content) {
        throw new HttpRequestError(
          400,
          'INVALID_NOTE_CONTENT',
          'Note "content" is required and must not be empty.',
        );
      }

      let modality: SourceModality = 'document';
      if (req.body.modality !== undefined && req.body.modality !== null) {
        if (
          typeof req.body.modality !== 'string' ||
          !VALID_MODALITIES.has(req.body.modality as SourceModality)
        ) {
          throw new HttpRequestError(
            400,
            'INVALID_MODALITY',
            `Invalid modality "${formatSafePrimitive(req.body.modality)}".`,
          );
        }
        modality = req.body.modality as SourceModality;
      }

      const slicerSkill = registry.getSkill('multimodal-slicer');
      const ctx: SkillExecutionContext = {
        db,
        blobStorage,
        modelRouter,
        projectId,
      };

      const out = await slicerSkill.run(
        {
          title,
          modality,
          content,
          persistMessage: false,
        },
        ctx,
      );

      const enrichedWorkspace = await enrichWorkspaceNonSeedSlices(
        db,
        out.workspace,
      );
      const enrichedSource =
        enrichedWorkspace.sources.find((s) => s.id === out.source.id) ??
        out.source;
      const enrichedSlices = enrichedWorkspace.slices.filter(
        (sl) => sl.sourceId === out.source.id,
      );

      const payload: UploadSourceResponse = {
        source: enrichedSource,
        slices: enrichedSlices,
        workspace: enrichedWorkspace,
      };
      res.status(200).json(payload);
    }),
  );

  // POST /api/projects/:projectId/sources/preset
  router.post(
    '/projects/:projectId/sources/preset',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      await assertProjectExists(db, projectId);

      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Request body must be a JSON object.',
        );
      }

      const presetId =
        typeof req.body.presetId === 'string' ? req.body.presetId.trim() : '';
      if (!presetId) {
        throw new HttpRequestError(
          400,
          'INVALID_PRESET_ID',
          'Field "presetId" is required and must not be empty.',
        );
      }

      try {
        const result = await ingestCase04Preset(db, projectId, presetId);
        const workspace = await enrichWorkspaceNonSeedSlices(
          db,
          result.workspace,
        );
        const payload: WorkspaceResponse = { workspace };
        res.status(200).json(payload);
      } catch (err: unknown) {
        if (err instanceof ProjectNotFoundError) {
          throw err;
        }
        if (err instanceof Error) {
          if (/Unknown Case #04 preset ID/i.test(err.message)) {
            throw new HttpRequestError(400, 'UNKNOWN_PRESET_ID', err.message);
          }
          if (/is not staged in project/i.test(err.message)) {
            throw new HttpRequestError(404, 'PRESET_NOT_STAGED', err.message);
          }
        }
        throw err;
      }
    }),
  );

  // POST /api/projects/:projectId/sources/:sourceId/reslice
  router.post(
    '/projects/:projectId/sources/:sourceId/reslice',
    asyncHandler(async (req, res) => {
      const { projectId, sourceId } = req.params;
      assertSafeProjectId(projectId);
      assertSafeSourceId(sourceId);
      await assertProjectExists(db, projectId);

      const sourceRows = await db
        .select()
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.projectId, projectId),
            eq(schema.sources.id, sourceId),
          ),
        )
        .limit(1);
      const existingSource = sourceRows[0];
      if (!existingSource) {
        throw new HttpRequestError(
          404,
          'SOURCE_NOT_FOUND',
          `Source "${sourceId}" does not exist in project "${projectId}".`,
        );
      }
      if (!existingSource.blobKey) {
        throw new HttpRequestError(
          400,
          'RESLICE_REQUIRES_BLOB',
          `Source "${sourceId}" has no stored binary media blob to re-slice.`,
        );
      }

      const slicerSkill = registry.getSkill('multimodal-slicer');
      const ctx: SkillExecutionContext = {
        db,
        blobStorage,
        modelRouter,
        projectId,
      };

      try {
        const out = await slicerSkill.run(
          {
            sourceId: existingSource.id,
            title: existingSource.title,
            filename: existingSource.filename,
            mimeType: existingSource.mimeType,
            modality: existingSource.modality,
            blobKey: existingSource.blobKey,
            persistMessage: false,
          },
          ctx,
        );

        const enrichedWorkspace = await enrichWorkspaceNonSeedSlices(
          db,
          out.workspace,
        );
        const enrichedSource =
          enrichedWorkspace.sources.find((s) => s.id === out.source.id) ??
          out.source;
        const enrichedSlices = enrichedWorkspace.slices.filter(
          (sl) => sl.sourceId === out.source.id,
        );

        const payload: UploadSourceResponse = {
          source: enrichedSource,
          slices: enrichedSlices,
          workspace: enrichedWorkspace,
        };
        res.status(200).json(payload);
      } catch (err: unknown) {
        if (err instanceof ModelNotConfiguredError) {
          const modelStatus = await modelRouter.getOnboardingStatus();
          const errPayload: ModelNotConfiguredHttpError = {
            errorCode: 'MODEL_NOT_CONFIGURED',
            requiredSlot: err.slot,
            message: err.message,
            modelStatus,
          };
          res.status(428).json(errPayload);
          return;
        }
        throw err;
      }
    }),
  );

  // PATCH /api/projects/:projectId/curation
  router.patch(
    '/projects/:projectId/curation',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;

      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Curation patch body must be a JSON object.',
        );
      }

      const patch = validateCurationPatchBody(req.body);
      const workspace = await db.transaction(async (tx) => {
        // Serialize curation patches for this project without locking a project
        // row ahead of source/slice writers that update their project last.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:curation'), hashtext(${projectId}))`,
        );
        const [project] = await tx
          .select({ uiStateJson: schema.projects.uiStateJson })
          .from(schema.projects)
          .where(eq(schema.projects.id, projectId));
        if (!project) throw new ProjectNotFoundError(projectId);
        const previousState = await hydrateEnrichedWorkspace(tx, projectId);
        let nextState: StudioState = previousState;
        const sourceIdsInProject = new Set(nextState.sources.map((s) => s.id));
        const sliceIdsInProject = new Set(nextState.slices.map((s) => s.id));

        if (patch.resetFilters === true) {
          nextState = resetCurateFilters(nextState);
        }

        if (typeof patch.focusAll === 'boolean') {
          nextState = focusAllSources(nextState, patch.focusAll);
        }

        if (typeof patch.toggleSourceId === 'string') {
          if (sourceIdsInProject.has(patch.toggleSourceId)) {
            nextState = toggleSourceInclusion(nextState, patch.toggleSourceId);
          }
        }

        if (
          patch.setSourceIncluded &&
          isPlainObject(patch.setSourceIncluded) &&
          typeof patch.setSourceIncluded.sourceId === 'string' &&
          typeof patch.setSourceIncluded.included === 'boolean'
        ) {
          const targetSrc = nextState.sources.find(
            (s) => s.id === patch.setSourceIncluded!.sourceId,
          );
          if (targetSrc && targetSrc.included !== patch.setSourceIncluded.included) {
            nextState = toggleSourceInclusion(nextState, targetSrc.id);
          }
        }

        if (typeof patch.toggleSliceId === 'string') {
          if (sliceIdsInProject.has(patch.toggleSliceId)) {
            nextState = toggleSliceFocus(nextState, patch.toggleSliceId);
          }
        }

        const hasFilterPatch =
          !patch.resetFilters &&
          (patch.sourceFilterId !== undefined ||
            patch.modalityFilter !== undefined ||
            patch.contentCategoryFilter !== undefined ||
            patch.signalFilterId !== undefined ||
            patch.themeFilter !== undefined);

        if (hasFilterPatch) {
          if (
            patch.modalityFilter !== undefined &&
            patch.modalityFilter !== null &&
            !VALID_MODALITIES.has(patch.modalityFilter)
          ) {
            throw new HttpRequestError(
              400,
              'INVALID_MODALITY_FILTER',
              `Invalid modalityFilter "${formatSafePrimitive(patch.modalityFilter)}".`,
            );
          }

          if (
            patch.contentCategoryFilter !== undefined &&
            patch.contentCategoryFilter !== null &&
            !VALID_CONTENT_CATEGORIES.has(patch.contentCategoryFilter)
          ) {
            throw new HttpRequestError(
              400,
              'INVALID_CONTENT_CATEGORY_FILTER',
              `Invalid contentCategoryFilter "${formatSafePrimitive(patch.contentCategoryFilter)}".`,
            );
          }

          const safeSourceFilterId =
            patch.sourceFilterId === undefined
              ? undefined
              : patch.sourceFilterId === null
                ? null
                : sourceIdsInProject.has(patch.sourceFilterId)
                  ? patch.sourceFilterId
                  : undefined;

          if (
            safeSourceFilterId !== undefined ||
            patch.modalityFilter !== undefined ||
            patch.contentCategoryFilter !== undefined ||
            patch.signalFilterId !== undefined ||
            patch.themeFilter !== undefined
          ) {
            nextState = applyCurateFilters(nextState, {
              ...(safeSourceFilterId !== undefined
                ? { sourceFilterId: safeSourceFilterId }
                : {}),
              ...(patch.modalityFilter !== undefined
                ? { modalityFilter: patch.modalityFilter }
                : {}),
              ...(patch.contentCategoryFilter !== undefined
                ? { contentCategoryFilter: patch.contentCategoryFilter }
                : {}),
              ...(patch.signalFilterId !== undefined
                ? { signalFilterId: patch.signalFilterId }
                : {}),
              ...(patch.themeFilter !== undefined
                ? { themeFilter: patch.themeFilter ?? 'all' }
                : {}),
            });
          }
        }

        // Explicit slice selections take precedence over filter-derived focus.
        if (Array.isArray(patch.focusOnlySliceIds)) {
          const focusedState = applySliceIdsFocus(
            nextState,
            patch.focusOnlySliceIds,
            'custom selection',
          );
          nextState = hasFilterPatch
            ? {
                ...focusedState,
                activeSliceTheme: nextState.activeSliceTheme,
                activeThemeSlug: nextState.activeThemeSlug,
                curateModalityFilter: nextState.curateModalityFilter,
                curateContentCategoryFilter:
                  nextState.curateContentCategoryFilter ?? null,
                curateSignalFilterId: nextState.curateSignalFilterId,
              }
            : focusedState;
        }

        if (Array.isArray(patch.includeSliceIds)) {
          const cleanIds = patch.includeSliceIds.filter((id) => sliceIdsInProject.has(id));
          if (cleanIds.length > 0) nextState = includeSlicesInFocus(nextState, cleanIds);
        }

        if (patch.sourcesSubPage !== undefined) {
          if (!VALID_SUBPAGES.has(patch.sourcesSubPage)) {
            throw new HttpRequestError(
              400,
              'INVALID_SOURCES_SUBPAGE',
              `Invalid sourcesSubPage "${formatSafePrimitive(patch.sourcesSubPage)}".`,
            );
          }
          nextState = {
            ...nextState,
            sourcesSubPage: patch.sourcesSubPage,
          };
        }

        if (patch.highlightedSliceId !== undefined) {
          nextState = {
            ...nextState,
            highlightedSliceId:
              patch.highlightedSliceId &&
              sliceIdsInProject.has(patch.highlightedSliceId)
                ? patch.highlightedSliceId
                : null,
          };
        }

        const now = new Date();
        const prevUi: ProjectUiStateJson = isPlainObject(project.uiStateJson)
          ? { ...project.uiStateJson }
          : {};
        const prevSeq =
          typeof prevUi.seq === 'number' && Number.isFinite(prevUi.seq)
            ? prevUi.seq
            : 1;

        const previousSliceFocus = new Map(
          previousState.slices.map((slice) => [slice.id, slice.focused]),
        );
        for (const sl of nextState.slices) {
          if (previousSliceFocus.get(sl.id) === sl.focused) continue;
          await tx
            .update(schema.dataSlices)
            .set({ focused: sl.focused, updatedAt: now })
            .where(
              and(
                eq(schema.dataSlices.projectId, projectId),
                eq(schema.dataSlices.id, sl.id),
              ),
            );
        }

        const previousSourceInclusion = new Map(
          previousState.sources.map((source) => [source.id, source.included]),
        );
        for (const src of nextState.sources) {
          if (previousSourceInclusion.get(src.id) === src.included) continue;
          await tx
            .update(schema.sources)
            .set({ included: src.included, updatedAt: now })
            .where(
              and(
                eq(schema.sources.projectId, projectId),
                eq(schema.sources.id, src.id),
              ),
            );
        }

        const nextUi: ProjectUiStateJson = {
          ...prevUi,
          sourcesSubPage: nextState.sourcesSubPage,
          highlightedSliceId: nextState.highlightedSliceId,
          sourceFilterId: nextState.sourceFilterId,
          curateModalityFilter: nextState.curateModalityFilter,
          curateContentCategoryFilter:
            nextState.curateContentCategoryFilter ?? null,
          curateSignalFilterId: nextState.curateSignalFilterId,
          activeSliceTheme: nextState.activeSliceTheme,
          activeThemeSlug: nextState.activeThemeSlug ?? nextState.activeSliceTheme,
          notice: nextState.notice,
          seq: prevSeq + 1,
        };

        await tx
          .update(schema.projects)
          .set({
            activeStage: 'sources',
            uiStateJson: nextUi,
            updatedAt: now,
          })
          .where(eq(schema.projects.id, projectId));
        return hydrateEnrichedWorkspace(tx, projectId);
      });
      const payload: WorkspaceResponse = { workspace };
      res.status(200).json(payload);
    }),
  );

  // GET & HEAD /api/projects/:projectId/sources/:sourceId/media
  const handleSourceMedia = asyncHandler(async (req, res) => {
    const { projectId, sourceId } = req.params;
    assertSafeProjectId(projectId);
    assertSafeSourceId(sourceId);
    await assertProjectExists(db, projectId);

    const sourceRows = await db
      .select()
      .from(schema.sources)
      .where(
        and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.id, sourceId),
        ),
      )
      .limit(1);

    const sourceRow = sourceRows[0];
    if (!sourceRow || (!sourceRow.hasBlob && !sourceRow.blobKey) || !sourceRow.blobKey) {
      throw new HttpRequestError(
        404,
        'MEDIA_NOT_FOUND',
        `No backing media blob exists for source "${sourceId}".`,
      );
    }

    const streamTarget = await blobStorage.getBlobStreamUrl(
      projectId,
      sourceRow.blobKey,
      req.method === 'HEAD' ? 'HEAD' : 'GET',
    );
    if (streamTarget.kind === 'redirect_url') {
      res.redirect(302, streamTarget.presignedUrl);
      return;
    }

    await serveLocalBlobWithRange({
      req,
      res,
      absolutePath: streamTarget.absolutePath,
      mimeType: prepareLocalMediaResponse(res, sourceRow.mimeType || streamTarget.mimeType),
    });
  });

  router
    .route('/projects/:projectId/sources/:sourceId/media')
    .get(handleSourceMedia)
    .head(handleSourceMedia);

  // GET /api/projects/:projectId/sources/:sourceId/pdf-page/:pageNo
  router.get(
    '/projects/:projectId/sources/:sourceId/pdf-page/:pageNo',
    asyncHandler(async (req, res) => {
      const { projectId, sourceId, pageNo: rawPage } = req.params;
      assertSafeProjectId(projectId);
      assertSafeSourceId(sourceId);
      const pageNo = Number.parseInt(String(rawPage ?? ''), 10);
      if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > 500) {
        throw new HttpRequestError(
          400,
          'INVALID_PDF_PAGE',
          'PDF page number must be an integer between 1 and 500.',
        );
      }
      await assertProjectExists(db, projectId);

      const sourceRows = await db
        .select()
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.projectId, projectId),
            eq(schema.sources.id, sourceId),
          ),
        )
        .limit(1);

      const sourceRow = sourceRows[0];
      if (!sourceRow || (!sourceRow.hasBlob && !sourceRow.blobKey) || !sourceRow.blobKey) {
        throw new HttpRequestError(
          404,
          'MEDIA_NOT_FOUND',
          `No backing PDF blob exists for source "${sourceId}".`,
        );
      }

      const cacheKey = `${projectId}::${sourceRow.blobKey}::p${pageNo}`;
      const cached = pdfPagePngCache.get(cacheKey);
      if (cached) {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.status(200).send(cached);
        return;
      }

      const { buffer: pdfBuffer } = await blobStorage.readBlobBuffer(
        projectId,
        sourceRow.blobKey,
      );
      if (pdfBuffer.byteLength < 8 || pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw new HttpRequestError(
          415,
          'NOT_A_PDF',
          `Source "${sourceId}" is not a binary PDF document.`,
        );
      }

      // hq#19: no real rasterizer -> null -> HTTP 501 PDF_RENDER_UNAVAILABLE
      // (never cached, never a fake white PNG). The frontend pdfjs-dist renderer
      // takes over client-side.
      const pngBuf = await renderSinglePdfPagePng(pdfBuffer, pageNo, deps.env);
      if (!pngBuf) {
        throw new HttpRequestError(
          501,
          'PDF_RENDER_UNAVAILABLE',
          'Server-side PDF page rasterizer is unavailable for this page.',
        );
      }

      if (pdfPagePngCache.size >= PDF_PAGE_PNG_CACHE_MAX) {
        const oldestKey = pdfPagePngCache.keys().next().value;
        if (oldestKey) pdfPagePngCache.delete(oldestKey);
      }
      pdfPagePngCache.set(cacheKey, pngBuf);

      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(pngBuf);
    }),
  );

  // Empty blobKey guard (/api/projects/:projectId/blobs or /blobs/)
  const handleMissingBlobKey = asyncHandler(async () => {
    throw new BlobPathTraversalError('Blob key must not be empty.');
  });

  router
    .route('/projects/:projectId/blobs')
    .get(handleMissingBlobKey)
    .head(handleMissingBlobKey);

  // GET & HEAD /api/projects/:projectId/blobs/* (:blobKey)
  const handleProjectBlob = asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    const rawWildcard = (req.params as Record<string, string | undefined>)['0'] ?? '';
    assertSafeProjectId(projectId);
    assertSafeBlobKey(rawWildcard);
    await assertProjectExists(db, projectId);

    const streamTarget = await blobStorage.getBlobStreamUrl(
      projectId,
      rawWildcard,
      req.method === 'HEAD' ? 'HEAD' : 'GET',
    );
    if (streamTarget.kind === 'redirect_url') {
      res.redirect(302, streamTarget.presignedUrl);
      return;
    }

    await serveLocalBlobWithRange({
      req,
      res,
      absolutePath: streamTarget.absolutePath,
      mimeType: prepareLocalMediaResponse(res, streamTarget.mimeType),
    });
  });

  router
    .route('/projects/:projectId/blobs/*')
    .get(handleProjectBlob)
    .head(handleProjectBlob);

  return router;
}
