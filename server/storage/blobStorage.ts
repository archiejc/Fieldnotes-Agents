import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';

export interface BlobPutInput {
  projectId: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

export interface BlobStorageAdapter {
  readonly mode: 'local' | 's3';
  putBlob(input: BlobPutInput): Promise<{ blobKey: string; sizeBytes: number }>;
  getBlobStreamUrl(projectId: string, blobKey: string, method?: 'GET' | 'HEAD'): Promise<
    | { kind: 'local_path'; absolutePath: string; mimeType: string }
    | { kind: 'redirect_url'; presignedUrl: string }
  >;
  readBlobBuffer(projectId: string, blobKey: string): Promise<{ buffer: Buffer; mimeType: string }>;
  deleteBlob?(projectId: string, blobKey: string): Promise<void>;
  deleteProjectBlobs(projectId: string): Promise<void>;
}

export class BlobPathTraversalError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'BLOB_PATH_TRAVERSAL';

  constructor(message = 'Invalid or unsafe blob path segment.') {
    super(message);
    this.name = 'BlobPathTraversalError';
  }
}

export class BlobNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'BLOB_NOT_FOUND';

  constructor(projectId: string, blobKey: string) {
    super(`Blob "${blobKey}" not found in project "${projectId}".`);
    this.name = 'BlobNotFoundError';
  }
}

export class BlobDeletionError extends Error {
  public readonly statusCode = 502;
  public readonly code = 'BLOB_DELETE_FAILED';

  constructor(projectId: string, options?: ErrorOptions) {
    super(`Could not remove all blobs for project "${projectId}". Retry the project deletion.`, options);
    this.name = 'BlobDeletionError';
  }
}

interface BlobSidecarMeta {
  blobKey: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.posix.extname((filename || '').toLowerCase());
  return EXTENSION_MIME_MAP[ext] ?? 'application/octet-stream';
}

export function normalizeMimeType(mimeType: string | undefined | null, filename: string): string {
  const trimmed = (mimeType ?? '').trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return inferMimeTypeFromFilename(filename);
}

export function assertSafeProjectId(projectId: string): void {
  if (typeof projectId !== 'string') {
    throw new BlobPathTraversalError('Project ID must be a string.');
  }
  const trimmed = projectId.trim();
  if (
    !trimmed ||
    trimmed !== projectId ||
    trimmed.length > 200 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('\0')
  ) {
    throw new BlobPathTraversalError(`Unsafe projectId segment: "${projectId}"`);
  }
}

export function assertSafeBlobKey(blobKey: string): void {
  if (typeof blobKey !== 'string') {
    throw new BlobPathTraversalError('Blob key must be a string.');
  }
  const trimmed = blobKey.trim();
  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    trimmed !== blobKey ||
    trimmed.length > 200 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('\0') ||
    lower.endsWith('.meta.json') ||
    lower.endsWith('.tmp')
  ) {
    throw new BlobPathTraversalError(`Unsafe or reserved blobKey segment: "${blobKey}"`);
  }
}

function stabilizeBlobFilename(input: string): string {
  let s = input;
  for (let pass = 0; pass < 10; pass++) {
    const prev = s;
    s = s
      .replace(/\.{2,}/g, '.')
      .replace(/_{2,}/g, '_')
      .replace(/^[._-]+|[._-]+$/g, '');
    s = s.replace(/\.meta\.json$/i, '_meta_json').replace(/\.tmp$/i, '_tmp');
    if (s === prev) {
      break;
    }
  }
  return s || 'blob.bin';
}

export function generateBlobKey(filename: string): string {
  const rawInput = typeof filename === 'string' && filename.length > 0 ? filename : 'blob.bin';
  const rawBase = path.posix.basename(rawInput.replace(/\\/g, '/'));
  let safe = stabilizeBlobFilename(rawBase.replace(/[^A-Za-z0-9._-]/g, '_'));

  if (safe.length > 80) {
    const rawExt = path.posix.extname(safe).slice(0, 16);
    const ext = rawExt === '.' ? '' : rawExt;
    const rawStem = safe.slice(0, Math.max(1, 80 - ext.length));
    const cleanStem = rawStem.replace(/[._-]+$/, '') || 'blob';
    safe = `${cleanStem}${ext}`;
    if (safe.length > 80) {
      safe = safe.slice(0, 80);
    }
    safe = stabilizeBlobFilename(safe);
  }

  const rand = crypto.randomBytes(4).toString('hex');
  const candidate = `${Date.now()}-${rand}-${safe}`;
  assertSafeBlobKey(candidate);
  return candidate;
}

export class LocalFsBlobStorage implements BlobStorageAdapter {
  public readonly mode = 'local' as const;
  private readonly canonicalRoot: string;

  constructor(rootDir = './.fieldnotes-data/blobs') {
    this.canonicalRoot = path.resolve(rootDir);
  }

  private resolveProjectDir(projectId: string): string {
    assertSafeProjectId(projectId);
    const projectDir = path.resolve(this.canonicalRoot, projectId);
    if (!projectDir.startsWith(this.canonicalRoot + path.sep)) {
      throw new BlobPathTraversalError('Resolved project directory escapes blob root.');
    }
    return projectDir;
  }

  private resolveBlobPaths(projectId: string, blobKey: string): {
    projectDir: string;
    blobPath: string;
    metaPath: string;
  } {
    const projectDir = this.resolveProjectDir(projectId);
    assertSafeBlobKey(blobKey);
    const blobPath = path.resolve(projectDir, blobKey);
    if (!blobPath.startsWith(projectDir + path.sep)) {
      throw new BlobPathTraversalError('Resolved blob path escapes project directory.');
    }
    const metaPath = `${blobPath}.meta.json`;
    return { projectDir, blobPath, metaPath };
  }

  private async ensureSafeRootRealpath(createIfMissing: boolean): Promise<string | null> {
    let rootStat: fs.Stats | null = null;
    try {
      rootStat = await fsp.lstat(this.canonicalRoot);
    } catch (err: any) {
      if (err && err.code === 'ENOENT') {
        if (!createIfMissing) {
          return null;
        }
        await fsp.mkdir(this.canonicalRoot, { recursive: true });
        rootStat = await fsp.lstat(this.canonicalRoot);
      } else {
        throw err;
      }
    }

    if (rootStat.isSymbolicLink()) {
      throw new BlobPathTraversalError('Blob storage root directory must not be a symbolic link.');
    }
    if (!rootStat.isDirectory()) {
      throw new BlobPathTraversalError('Blob storage root path is not a directory.');
    }

    return fsp.realpath(this.canonicalRoot);
  }

  private async verifySafeProjectDirRealpath(
    projectDir: string,
    realRoot: string,
    createIfMissing: boolean,
  ): Promise<string | null> {
    let projStat: fs.Stats | null = null;
    try {
      projStat = await fsp.lstat(projectDir);
    } catch (err: any) {
      if (err && err.code === 'ENOENT') {
        if (!createIfMissing) {
          return null;
        }
        await fsp.mkdir(projectDir, { recursive: true });
        projStat = await fsp.lstat(projectDir);
      } else {
        throw err;
      }
    }

    if (projStat.isSymbolicLink()) {
      throw new BlobPathTraversalError('Symbolic links are forbidden for project blob directories.');
    }
    if (!projStat.isDirectory()) {
      throw new BlobPathTraversalError('Project blob path must be a regular directory.');
    }

    const realProjectDir = await fsp.realpath(projectDir);
    if (!realProjectDir.startsWith(realRoot + path.sep)) {
      throw new BlobPathTraversalError('Project directory realpath escapes canonical blob root.');
    }

    return realProjectDir;
  }

  private async verifyExistingRegularFile(
    projectId: string,
    blobKey: string,
    projectDir: string,
    blobPath: string,
  ): Promise<string> {
    const realRoot = await this.ensureSafeRootRealpath(false);
    if (!realRoot) {
      throw new BlobNotFoundError(projectId, blobKey);
    }

    const realProjectDir = await this.verifySafeProjectDirRealpath(projectDir, realRoot, false);
    if (!realProjectDir) {
      throw new BlobNotFoundError(projectId, blobKey);
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(blobPath);
    } catch (err: any) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        throw new BlobNotFoundError(projectId, blobKey);
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      throw new BlobPathTraversalError('Symbolic links are forbidden inside blob storage.');
    }
    if (!stat.isFile()) {
      throw new BlobNotFoundError(projectId, blobKey);
    }

    const realBlobPath = await fsp.realpath(blobPath);
    if (
      !realBlobPath.startsWith(realProjectDir + path.sep) ||
      !realBlobPath.startsWith(realRoot + path.sep)
    ) {
      throw new BlobPathTraversalError('Blob realpath escapes project blob directory.');
    }

    return realBlobPath;
  }

  private async readStoredMimeType(metaPath: string, blobKey: string): Promise<string> {
    try {
      const metaStat = await fsp.lstat(metaPath);
      if (metaStat.isSymbolicLink()) {
        throw new BlobPathTraversalError('Symbolic links are forbidden for blob metadata sidecars.');
      }
      if (metaStat.isFile()) {
        const raw = await fsp.readFile(metaPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<BlobSidecarMeta>;
        if (typeof parsed.mimeType === 'string' && parsed.mimeType.trim().length > 0) {
          return parsed.mimeType.trim();
        }
      }
    } catch (err) {
      if (err instanceof BlobPathTraversalError) {
        throw err;
      }
      // Fall back to deterministic extension inference if sidecar is absent or corrupt
    }
    return inferMimeTypeFromFilename(blobKey);
  }

  async putBlob(input: BlobPutInput): Promise<{ blobKey: string; sizeBytes: number }> {
    if (!Buffer.isBuffer(input.buffer)) {
      throw new TypeError('BlobPutInput.buffer must be a Node Buffer.');
    }
    const blobKey = generateBlobKey(input.filename);
    const { projectDir, blobPath, metaPath } = this.resolveBlobPaths(input.projectId, blobKey);
    const resolvedMime = normalizeMimeType(input.mimeType, input.filename || blobKey);

    const realRoot = (await this.ensureSafeRootRealpath(true))!;
    const realProjectDir = (await this.verifySafeProjectDirRealpath(projectDir, realRoot, true))!;

    for (const candidate of [blobPath, metaPath]) {
      try {
        const existingStat = await fsp.lstat(candidate);
        if (existingStat.isSymbolicLink() || existingStat.isDirectory()) {
          throw new BlobPathTraversalError('Target blob path collides with symlink or directory.');
        }
      } catch (err: any) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    const tmpSuffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
    const blobTmpPath = `${blobPath}.${tmpSuffix}`;
    const metaTmpPath = `${metaPath}.${tmpSuffix}`;

    const sidecar: BlobSidecarMeta = {
      blobKey,
      originalFilename: input.filename || blobKey,
      mimeType: resolvedMime,
      sizeBytes: input.buffer.byteLength,
      createdAt: new Date().toISOString(),
    };

    let installedBlob = false;
    try {
      await fsp.writeFile(blobTmpPath, input.buffer);
      await fsp.rename(blobTmpPath, blobPath);
      installedBlob = true;

      const realBlobPath = await fsp.realpath(blobPath);
      if (
        !realBlobPath.startsWith(realProjectDir + path.sep) ||
        !realBlobPath.startsWith(realRoot + path.sep)
      ) {
        throw new BlobPathTraversalError('Written blob escaped canonical blob root.');
      }

      await fsp.writeFile(metaTmpPath, JSON.stringify(sidecar), 'utf8');
      await fsp.rename(metaTmpPath, metaPath);
    } catch (err) {
      await fsp.rm(blobTmpPath, { force: true }).catch(() => undefined);
      await fsp.rm(metaTmpPath, { force: true }).catch(() => undefined);
      if (installedBlob) {
        await fsp.rm(blobPath, { force: true }).catch(() => undefined);
      }
      throw err;
    }

    return {
      blobKey,
      sizeBytes: input.buffer.byteLength,
    };
  }

  async getBlobStreamUrl(
    projectId: string,
    blobKey: string,
  ): Promise<{ kind: 'local_path'; absolutePath: string; mimeType: string }> {
    const { projectDir, blobPath, metaPath } = this.resolveBlobPaths(projectId, blobKey);
    const realBlobPath = await this.verifyExistingRegularFile(
      projectId,
      blobKey,
      projectDir,
      blobPath,
    );
    const mimeType = await this.readStoredMimeType(metaPath, blobKey);
    return {
      kind: 'local_path',
      absolutePath: realBlobPath,
      mimeType,
    };
  }

  async readBlobBuffer(
    projectId: string,
    blobKey: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const { projectDir, blobPath, metaPath } = this.resolveBlobPaths(projectId, blobKey);
    const realBlobPath = await this.verifyExistingRegularFile(
      projectId,
      blobKey,
      projectDir,
      blobPath,
    );
    const [buffer, mimeType] = await Promise.all([
      fsp.readFile(realBlobPath),
      this.readStoredMimeType(metaPath, blobKey),
    ]);
    return { buffer, mimeType };
  }

  async deleteProjectBlobs(projectId: string): Promise<void> {
    const projectDir = this.resolveProjectDir(projectId);
    const realRoot = await this.ensureSafeRootRealpath(false);
    if (!realRoot) {
      return;
    }
    const realProjectDir = await this.verifySafeProjectDirRealpath(projectDir, realRoot, false);
    if (!realProjectDir) {
      return;
    }
    await fsp.rm(realProjectDir, { recursive: true, force: true });
  }

  async deleteBlob(projectId: string, blobKey: string): Promise<void> {
    const { projectDir } = this.resolveBlobPaths(projectId, blobKey);
    const realRoot = await this.ensureSafeRootRealpath(false);
    if (!realRoot) return;
    const realProjectDir = await this.verifySafeProjectDirRealpath(projectDir, realRoot, false);
    if (!realProjectDir) return;

    const blobPath = path.join(realProjectDir, blobKey);
    await fsp.rm(blobPath, { force: true });
    await fsp.rm(`${blobPath}.meta.json`, { force: true });
  }
}

export type ByteRangeParseResult =
  | { kind: 'none' }
  | { kind: 'satisfiable'; start: number; end: number; chunkLength: number }
  | { kind: 'unsatisfiable' };

/**
 * Strict RFC 9110 §14.1.2 single-range parser (`Range: bytes=...`).
 * Uses `BigInt` before clamping against `totalSize` so 64-bit open-end ranges
 * (`bytes=90-9223372036854775807`, `INT64_MAX`/`UINT64_MAX`) clamp cleanly to `totalSize - 1`,
 * while rejecting multipart ranges, inverted ranges, non-byte units, and 0-byte file ranges.
 */
export function parseHttpByteRange(
  rangeHeader: string | undefined | null,
  totalSize: number,
): ByteRangeParseResult {
  if (!rangeHeader || rangeHeader.trim().length === 0) {
    return { kind: 'none' };
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith('bytes=')) {
    return { kind: 'unsatisfiable' };
  }
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { kind: 'unsatisfiable' };
  }

  const spec = trimmed.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) {
    return { kind: 'unsatisfiable' };
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) {
    return { kind: 'unsatisfiable' };
  }

  const [, startStr = '', endStr = ''] = match;
  if (startStr === '' && endStr === '') {
    return { kind: 'unsatisfiable' };
  }

  const totalBig = BigInt(Math.trunc(totalSize));

  if (startStr === '') {
    // Suffix byte-range-spec: "-<suffixLength>"
    if (!/^\d+$/.test(endStr)) {
      return { kind: 'unsatisfiable' };
    }
    const suffixBig = BigInt(endStr);
    if (suffixBig <= 0n) {
      return { kind: 'unsatisfiable' };
    }
    const clampedBig = suffixBig > totalBig ? totalBig : suffixBig;
    const start = Number(totalBig - clampedBig);
    const end = Number(totalBig - 1n);
    return {
      kind: 'satisfiable',
      start,
      end,
      chunkLength: end - start + 1,
    };
  }

  if (!/^\d+$/.test(startStr)) {
    return { kind: 'unsatisfiable' };
  }
  const startBig = BigInt(startStr);
  if (startBig < 0n || startBig >= totalBig) {
    return { kind: 'unsatisfiable' };
  }
  const start = Number(startBig);

  if (endStr === '') {
    const end = Number(totalBig - 1n);
    return {
      kind: 'satisfiable',
      start,
      end,
      chunkLength: end - start + 1,
    };
  }

  if (!/^\d+$/.test(endStr)) {
    return { kind: 'unsatisfiable' };
  }
  const rawEndBig = BigInt(endStr);
  if (rawEndBig < startBig) {
    return { kind: 'unsatisfiable' };
  }

  const clampedEndBig = rawEndBig >= totalBig ? totalBig - 1n : rawEndBig;
  const end = Number(clampedEndBig);
  return {
    kind: 'satisfiable',
    start,
    end,
    chunkLength: end - start + 1,
  };
}

export const parseByteRange = parseHttpByteRange;

export interface ServeLocalBlobOptions {
  req: Pick<IncomingMessage, 'method' | 'headers'>;
  res: ServerResponse;
  absolutePath: string;
  mimeType: string;
}

/**
 * Streams a local file supporting RFC 9110 `200 OK`, `206 Partial Content`, `416 Range Not Satisfiable`,
 * `404 Not Found` on missing/vanished files, `400` on symlinks, 0-byte files, `HEAD` requests,
 * and automatic file-descriptor cleanup on premature client disconnect.
 */
export async function serveLocalBlobWithRange(opts: ServeLocalBlobOptions): Promise<void> {
  const { req, res, absolutePath, mimeType } = opts;
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(absolutePath);
  } catch (err: any) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      if (!res.headersSent) {
        res.statusCode = 404;
        res.setHeader('Content-Length', '0');
        res.end();
      }
      return;
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    if (!res.headersSent) {
      res.statusCode = 400;
      res.setHeader('Content-Length', '0');
      res.end();
    }
    return;
  }

  if (!stat.isFile()) {
    if (!res.headersSent) {
      res.statusCode = 404;
      res.setHeader('Content-Length', '0');
      res.end();
    }
    return;
  }

  const totalSize = stat.size;
  const isHead = (req.method ?? 'GET').toUpperCase() === 'HEAD';

  const rawRangeHeader = Array.isArray(req.headers.range)
    ? req.headers.range[0]
    : req.headers.range;
  const parsedRange = parseHttpByteRange(rawRangeHeader, totalSize);

  if (parsedRange.kind === 'unsatisfiable') {
    res.statusCode = 416;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Range', `bytes */${totalSize}`);
    res.setHeader('Content-Length', '0');
    res.end();
    return;
  }

  if (parsedRange.kind === 'none') {
    res.statusCode = 200;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', String(totalSize));
    if (isHead || totalSize === 0) {
      res.end();
      return;
    }
    await pipeFileStreamSafely(absolutePath, undefined, res);
    return;
  }

  const { start, end, chunkLength } = parsedRange;
  res.statusCode = 206;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
  res.setHeader('Content-Length', String(chunkLength));
  if (isHead) {
    res.end();
    return;
  }
  await pipeFileStreamSafely(absolutePath, { start, end }, res);
}

export const streamLocalBlobRange = serveLocalBlobWithRange;

function pipeFileStreamSafely(
  filePath: string,
  range: { start: number; end: number } | undefined,
  res: ServerResponse,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath, range);
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    res.once('close', () => {
      stream.destroy();
      finish();
    });

    stream.once('error', (err: NodeJS.ErrnoException) => {
      stream.destroy();
      if (!res.headersSent) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
          res.removeHeader('Content-Range');
          res.removeHeader('Content-Type');
          res.statusCode = 404;
          res.setHeader('Content-Length', '0');
          res.end();
          finish();
          return;
        }
        res.statusCode = 500;
        res.end();
      } else {
        res.destroy();
      }
      finish(err);
    });

    stream.once('end', () => {
      finish();
    });

    stream.pipe(res);
  });
}

export interface S3BlobStorageOptions {
  s3Bucket?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3ForcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  keyPrefix?: string;
  presignExpiresInSec?: number;
  s3Client?: S3Client;
  presignFn?: (
    client: S3Client,
    command: GetObjectCommand | HeadObjectCommand,
    options?: { expiresIn?: number },
  ) => Promise<string>;
}

export class S3PresignedBlobStorage implements BlobStorageAdapter {
  public readonly mode = 's3' as const;
  private readonly bucket: string;
  private readonly keyPrefix: string;
  private readonly presignExpiresInSec: number;
  private readonly client: S3Client;
  private readonly presignFn: (
    client: S3Client,
    command: GetObjectCommand | HeadObjectCommand,
    options?: { expiresIn?: number },
  ) => Promise<string>;

  constructor(opts: S3BlobStorageOptions = {}) {
    const bucket = (opts.s3Bucket ?? process.env.S3_BUCKET ?? '').trim();
    if (!bucket) {
      throw new Error('S3PresignedBlobStorage requires S3_BUCKET / opts.s3Bucket.');
    }
    this.bucket = bucket;

    const rawPrefix = (opts.keyPrefix ?? process.env.S3_KEY_PREFIX ?? 'blobs/').replace(/^\/+/, '');
    this.keyPrefix = rawPrefix === '' || rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
    this.presignExpiresInSec = opts.presignExpiresInSec ?? 3600;
    this.presignFn = opts.presignFn ?? getSignedUrl;

    if (opts.s3Client) {
      this.client = opts.s3Client;
    } else {
      const endpoint = (opts.s3Endpoint ?? process.env.S3_ENDPOINT ?? '').trim() || undefined;
      const region =
        (opts.s3Region ?? process.env.S3_REGION ?? '').trim() ||
        (endpoint ? 'auto' : 'us-east-1');
      const forcePathStyle =
        opts.s3ForcePathStyle ??
        (process.env.S3_FORCE_PATH_STYLE !== undefined
          ? process.env.S3_FORCE_PATH_STYLE === 'true'
          : Boolean(endpoint));

      const accessKeyId = (opts.accessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? '').trim();
      const secretAccessKey = (opts.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? '').trim();
      const sessionToken = (opts.sessionToken ?? process.env.S3_SESSION_TOKEN ?? '').trim() || undefined;

      const config: S3ClientConfig = {
        region,
        forcePathStyle,
        ...(endpoint ? { endpoint } : {}),
        ...(accessKeyId && secretAccessKey
          ? {
              credentials: {
                accessKeyId,
                secretAccessKey,
                ...(sessionToken ? { sessionToken } : {}),
              },
            }
          : {}),
      };
      this.client = new S3Client(config);
    }
  }

  public getS3Client(): S3Client {
    return this.client;
  }

  private buildObjectKey(projectId: string, blobKey: string): string {
    assertSafeProjectId(projectId);
    assertSafeBlobKey(blobKey);
    return `${this.keyPrefix}${projectId}/${blobKey}`;
  }

  async putBlob(input: BlobPutInput): Promise<{ blobKey: string; sizeBytes: number }> {
    if (!Buffer.isBuffer(input.buffer)) {
      throw new TypeError('BlobPutInput.buffer must be a Node Buffer.');
    }
    assertSafeProjectId(input.projectId);
    const blobKey = generateBlobKey(input.filename);
    const Key = this.buildObjectKey(input.projectId, blobKey);
    const resolvedMime = normalizeMimeType(input.mimeType, input.filename || blobKey);

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key,
        Body: input.buffer,
        ContentType: resolvedMime,
        ContentLength: input.buffer.byteLength,
        Metadata: {
          mimetype: resolvedMime,
          originalfilename: encodeURIComponent(input.filename || blobKey),
        },
      }),
    );

    return {
      blobKey,
      sizeBytes: input.buffer.byteLength,
    };
  }

  async getBlobStreamUrl(
    projectId: string,
    blobKey: string,
    method: 'GET' | 'HEAD' = 'GET',
  ): Promise<{ kind: 'redirect_url'; presignedUrl: string }> {
    const Key = this.buildObjectKey(projectId, blobKey);
    const input = { Bucket: this.bucket, Key };
    const command = method === 'HEAD' ? new HeadObjectCommand(input) : new GetObjectCommand(input);
    const presignedUrl = await this.presignFn(this.client, command, {
      expiresIn: this.presignExpiresInSec,
    });
    return {
      kind: 'redirect_url',
      presignedUrl,
    };
  }

  async readBlobBuffer(
    projectId: string,
    blobKey: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const Key = this.buildObjectKey(projectId, blobKey);
    let out;
    try {
      out = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key,
        }),
      );
    } catch (err: any) {
      if (
        err?.name === 'NoSuchKey' ||
        err?.name === 'NotFound' ||
        err?.Code === 'NoSuchKey' ||
        err?.$metadata?.httpStatusCode === 404
      ) {
        throw new BlobNotFoundError(projectId, blobKey);
      }
      throw err;
    }

    if (!out?.Body) {
      throw new BlobNotFoundError(projectId, blobKey);
    }

    let buffer: Buffer;
    const bodyAny = out.Body as any;
    if (Buffer.isBuffer(bodyAny)) {
      buffer = bodyAny;
    } else if (bodyAny instanceof Uint8Array) {
      buffer = Buffer.from(bodyAny);
    } else if (typeof bodyAny.transformToByteArray === 'function') {
      const bytes = await bodyAny.transformToByteArray();
      buffer = Buffer.from(bytes);
    } else if (Symbol.asyncIterator in Object(bodyAny)) {
      const chunks: Buffer[] = [];
      for await (const chunk of bodyAny as AsyncIterable<Uint8Array | Buffer | string>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      buffer = Buffer.concat(chunks);
    } else {
      throw new Error('Unsupported S3 GetObject Body stream type.');
    }

    const mimeType =
      (out.ContentType ?? '').trim() ||
      (out.Metadata?.mimetype ?? '').trim() ||
      inferMimeTypeFromFilename(blobKey);

    return { buffer, mimeType };
  }

  async deleteProjectBlobs(projectId: string): Promise<void> {
    assertSafeProjectId(projectId);
    // CRITICAL: Trailing slash guarantees deleting 'proj-1' never matches 'proj-10'!
    const prefix = `${this.keyPrefix}${projectId}/`;
    const keys = new Set<string>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    do {
      const listed = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const { Key } of listed.Contents ?? []) {
        if (Key?.startsWith(prefix)) keys.add(Key);
      }

      continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
      if (listed.IsTruncated && (!continuationToken || seenTokens.has(continuationToken))) {
        throw new BlobDeletionError(projectId);
      }
      if (continuationToken) seenTokens.add(continuationToken);
    } while (continuationToken);

    // Snapshot the key list before mutating it and honor S3's 1,000-object batch limit.
    const listedKeys = [...keys];
    const batchSize = 1000;
    for (let start = 0; start < listedKeys.length; start += batchSize) {
      const deleted = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: listedKeys.slice(start, start + batchSize).map((Key) => ({ Key })),
            Quiet: true,
          },
        }),
      );
      if (deleted.Errors?.length) throw new BlobDeletionError(projectId);
    }
  }

  async deleteBlob(projectId: string, blobKey: string): Promise<void> {
    const Key = this.buildObjectKey(projectId, blobKey);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key }));
  }
}

export interface CreateBlobStorageOptions extends S3BlobStorageOptions {
  dataDir?: string;
  blobsDir?: string;
}

export function createBlobStorage(opts: CreateBlobStorageOptions = {}): BlobStorageAdapter {
  const s3Bucket = (opts.s3Bucket ?? process.env.S3_BUCKET ?? '').trim();
  if (s3Bucket) {
    return new S3PresignedBlobStorage({ ...opts, s3Bucket });
  }
  const baseDataDir =
    opts.dataDir ??
    process.env.FIELDNOTES_DATA_DIR?.trim() ??
    process.env.DATA_DIR?.trim() ??
    resolveDefaultRuntimeDataDir(undefined, process.env);
  const blobsDir = opts.blobsDir ?? path.join(baseDataDir, 'blobs');
  return new LocalFsBlobStorage(blobsDir);
}
