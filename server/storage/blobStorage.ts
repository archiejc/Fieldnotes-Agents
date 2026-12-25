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
  '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.json': 'application/json', '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

export function inferMimeTypeFromFilename(filename: string): string {
  return EXTENSION_MIME_MAP[path.posix.extname((filename || '').toLowerCase())] ?? 'application/octet-stream';
}

export function normalizeMimeType(mimeType: string | undefined | null, filename: string): string {
  const trimmed = (mimeType ?? '').trim();
  return trimmed.length > 0 ? trimmed : inferMimeTypeFromFilename(filename);
}

const isUnsafeSegment = (v: string): boolean => {
  const t = v.trim();
  return !t || t !== v || t.length > 200 || t === '.' || t === '..' || /[\/\\:\0]/.test(t) || t.includes('..');
};

export function assertSafeProjectId(projectId: string): void {
  if (typeof projectId !== 'string') throw new BlobPathTraversalError('Project ID must be a string.');
  if (isUnsafeSegment(projectId)) throw new BlobPathTraversalError(`Unsafe projectId segment: "${projectId}"`);
}

export function assertSafeBlobKey(blobKey: string): void {
  if (typeof blobKey !== 'string') throw new BlobPathTraversalError('Blob key must be a string.');
  const lower = blobKey.trim().toLowerCase();
  if (isUnsafeSegment(blobKey) || lower.endsWith('.meta.json') || lower.endsWith('.tmp')) {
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
      .replace(/^[._-]+|[._-]+$/g, '')
      .replace(/\.meta\.json$/i, '_meta_json')
      .replace(/\.tmp$/i, '_tmp');
    if (s === prev) break;
  }
  return s || 'blob.bin';
}

export function generateBlobKey(filename: string): string {
  const rawInput = typeof filename === 'string' && filename.length > 0 ? filename : 'blob.bin';
  let safe = stabilizeBlobFilename(path.posix.basename(rawInput.replace(/\\/g, '/')).replace(/[^A-Za-z0-9._-]/g, '_'));
  if (safe.length > 80) {
    const rawExt = path.posix.extname(safe).slice(0, 16);
    const ext = rawExt === '.' ? '' : rawExt;
    const cleanStem = safe.slice(0, Math.max(1, 80 - ext.length)).replace(/[._-]+$/, '') || 'blob';
    safe = stabilizeBlobFilename(`${cleanStem}${ext}`.slice(0, 80));
  }
  const candidate = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safe}`;
  assertSafeBlobKey(candidate);
  return candidate;
}

const ensureInside = (realPath: string, realParent: string, message: string): void => {
  if (!realPath.startsWith(realParent + path.sep)) throw new BlobPathTraversalError(message);
};

async function ensureSafeDirRealpath(
  dirPath: string,
  createIfMissing: boolean,
  label: string,
  parentReal?: string,
): Promise<string | null> {
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(dirPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      if (!createIfMissing) return null;
      await fsp.mkdir(dirPath, { recursive: true });
      stat = await fsp.lstat(dirPath);
    } else {
      throw err;
    }
  }
  if (stat.isSymbolicLink()) throw new BlobPathTraversalError(`Symbolic links are forbidden for ${label}.`);
  if (!stat.isDirectory()) throw new BlobPathTraversalError(`${label} must be a regular directory.`);
  const realDir = await fsp.realpath(dirPath);
  if (parentReal) ensureInside(realDir, parentReal, `${label} realpath escapes canonical blob root.`);
  return realDir;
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
    ensureInside(projectDir, this.canonicalRoot, 'Resolved project directory escapes blob root.');
    return projectDir;
  }

  private resolveBlobPaths(projectId: string, blobKey: string) {
    const projectDir = this.resolveProjectDir(projectId);
    assertSafeBlobKey(blobKey);
    const blobPath = path.resolve(projectDir, blobKey);
    ensureInside(blobPath, projectDir, 'Resolved blob path escapes project directory.');
    return { projectDir, blobPath, metaPath: `${blobPath}.meta.json` };
  }

  private async resolveSafeProjectDir(projectId: string, create: boolean) {
    const projectDir = this.resolveProjectDir(projectId);
    const realRoot = await ensureSafeDirRealpath(this.canonicalRoot, create, 'blob storage root directory');
    if (!realRoot) return null;
    const realProjectDir = await ensureSafeDirRealpath(projectDir, create, 'project blob directories', realRoot);
    return realProjectDir ? { realRoot, realProjectDir } : null;
  }

  private async verifyExistingRegularFile(projectId: string, blobKey: string, blobPath: string): Promise<string> {
    const dirs = await this.resolveSafeProjectDir(projectId, false);
    if (!dirs) throw new BlobNotFoundError(projectId, blobKey);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(blobPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') throw new BlobNotFoundError(projectId, blobKey);
      throw err;
    }
    if (stat.isSymbolicLink()) throw new BlobPathTraversalError('Symbolic links are forbidden inside blob storage.');
    if (!stat.isFile()) throw new BlobNotFoundError(projectId, blobKey);
    const realBlobPath = await fsp.realpath(blobPath);
    ensureInside(realBlobPath, dirs.realProjectDir, 'Blob realpath escapes project blob directory.');
    ensureInside(realBlobPath, dirs.realRoot, 'Blob realpath escapes project blob directory.');
    return realBlobPath;
  }

  private async readStoredMimeType(metaPath: string, blobKey: string): Promise<string> {
    try {
      const metaStat = await fsp.lstat(metaPath);
      if (metaStat.isSymbolicLink()) throw new BlobPathTraversalError('Symbolic links are forbidden for blob metadata sidecars.');
      if (metaStat.isFile()) {
        const parsed = JSON.parse(await fsp.readFile(metaPath, 'utf8')) as Partial<BlobSidecarMeta>;
        if (typeof parsed.mimeType === 'string' && parsed.mimeType.trim()) return parsed.mimeType.trim();
      }
    } catch (err) {
      if (err instanceof BlobPathTraversalError) throw err;
    }
    return inferMimeTypeFromFilename(blobKey);
  }

  async putBlob(input: BlobPutInput): Promise<{ blobKey: string; sizeBytes: number }> {
    if (!Buffer.isBuffer(input.buffer)) throw new TypeError('BlobPutInput.buffer must be a Node Buffer.');
    const blobKey = generateBlobKey(input.filename);
    const { blobPath, metaPath } = this.resolveBlobPaths(input.projectId, blobKey);
    const resolvedMime = normalizeMimeType(input.mimeType, input.filename || blobKey);
    const { realRoot, realProjectDir } = (await this.resolveSafeProjectDir(input.projectId, true))!;

    for (const candidate of [blobPath, metaPath]) {
      try {
        const st = await fsp.lstat(candidate);
        if (st.isSymbolicLink() || st.isDirectory()) {
          throw new BlobPathTraversalError('Target blob path collides with symlink or directory.');
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }

    const tmpSuffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
    const blobTmpPath = `${blobPath}.${tmpSuffix}`;
    const metaTmpPath = `${metaPath}.${tmpSuffix}`;
    const sidecar: BlobSidecarMeta = { blobKey, originalFilename: input.filename || blobKey, mimeType: resolvedMime, sizeBytes: input.buffer.byteLength, createdAt: new Date().toISOString() };
    let installedBlob = false;
    try {
      await fsp.writeFile(blobTmpPath, input.buffer);
      await fsp.rename(blobTmpPath, blobPath);
      installedBlob = true;
      const realBlobPath = await fsp.realpath(blobPath);
      ensureInside(realBlobPath, realProjectDir, 'Written blob escaped canonical blob root.');
      ensureInside(realBlobPath, realRoot, 'Written blob escaped canonical blob root.');
      await fsp.writeFile(metaTmpPath, JSON.stringify(sidecar), 'utf8');
      await fsp.rename(metaTmpPath, metaPath);
    } catch (err) {
      await Promise.all([fsp.rm(blobTmpPath, { force: true }).catch(() => undefined), fsp.rm(metaTmpPath, { force: true }).catch(() => undefined)]);
      if (installedBlob) await fsp.rm(blobPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return { blobKey, sizeBytes: input.buffer.byteLength };
  }

  async getBlobStreamUrl(projectId: string, blobKey: string) {
    const { blobPath, metaPath } = this.resolveBlobPaths(projectId, blobKey);
    const [absolutePath, mimeType] = [
      await this.verifyExistingRegularFile(projectId, blobKey, blobPath),
      await this.readStoredMimeType(metaPath, blobKey),
    ];
    return { kind: 'local_path' as const, absolutePath, mimeType };
  }

  async readBlobBuffer(projectId: string, blobKey: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const { blobPath, metaPath } = this.resolveBlobPaths(projectId, blobKey);
    const realBlobPath = await this.verifyExistingRegularFile(projectId, blobKey, blobPath);
    const [buffer, mimeType] = await Promise.all([
      fsp.readFile(realBlobPath),
      this.readStoredMimeType(metaPath, blobKey),
    ]);
    return { buffer, mimeType };
  }

  async deleteProjectBlobs(projectId: string): Promise<void> {
    const dirs = await this.resolveSafeProjectDir(projectId, false);
    if (dirs) await fsp.rm(dirs.realProjectDir, { recursive: true, force: true });
  }

  async deleteBlob(projectId: string, blobKey: string): Promise<void> {
    assertSafeBlobKey(blobKey);
    const dirs = await this.resolveSafeProjectDir(projectId, false);
    if (!dirs) return;
    const blobPath = path.join(dirs.realProjectDir, blobKey);
    await fsp.rm(blobPath, { force: true });
    await fsp.rm(`${blobPath}.meta.json`, { force: true });
  }
}

export type ByteRangeParseResult = { kind: 'none' } | { kind: 'satisfiable'; start: number; end: number; chunkLength: number } | { kind: 'unsatisfiable' };
export function parseHttpByteRange(rangeHeader: string | undefined | null, totalSize: number): ByteRangeParseResult {
  if (!rangeHeader || !rangeHeader.trim()) return { kind: 'none' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith('bytes=') || !Number.isFinite(totalSize) || totalSize <= 0) return { kind: 'unsatisfiable' };
  const spec = trimmed.slice(6).trim();
  const match = spec && !spec.includes(',') ? /^(\d*)-(\d*)$/.exec(spec) : null;
  if (!match || (!match[1] && !match[2])) return { kind: 'unsatisfiable' };
  const totalBig = BigInt(Math.trunc(totalSize));
  if (!match[1]) {
    const suffixBig = BigInt(match[2]!);
    if (suffixBig <= 0n) return { kind: 'unsatisfiable' };
    const start = Number(totalBig - (suffixBig > totalBig ? totalBig : suffixBig));
    const end = Number(totalBig - 1n);
    return { kind: 'satisfiable', start, end, chunkLength: end - start + 1 };
  }
  const startBig = BigInt(match[1]);
  const rawEndBig = match[2] ? BigInt(match[2]) : totalBig - 1n;
  if (startBig < 0n || startBig >= totalBig || rawEndBig < startBig) return { kind: 'unsatisfiable' };
  const start = Number(startBig);
  const end = Number(rawEndBig >= totalBig ? totalBig - 1n : rawEndBig);
  return { kind: 'satisfiable', start, end, chunkLength: end - start + 1 };
}

export const parseByteRange = parseHttpByteRange;

export interface ServeLocalBlobOptions {
  req: Pick<IncomingMessage, 'method' | 'headers'>;
  res: ServerResponse;
  absolutePath: string;
  mimeType: string;
}

const endWithStatus = (res: ServerResponse, statusCode: number): void => {
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader('Content-Length', '0');
    res.end();
  }
};

export async function serveLocalBlobWithRange({ req, res, absolutePath, mimeType }: ServeLocalBlobOptions): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(absolutePath);
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return endWithStatus(res, 404);
    throw err;
  }
  if (stat.isSymbolicLink()) return endWithStatus(res, 400);
  if (!stat.isFile()) return endWithStatus(res, 404);

  const totalSize = stat.size;
  const isHead = (req.method ?? 'GET').toUpperCase() === 'HEAD';
  const parsedRange = parseHttpByteRange(Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range, totalSize);
  res.setHeader('Accept-Ranges', 'bytes');
  if (parsedRange.kind === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${totalSize}`);
    return endWithStatus(res, 416);
  }
  res.setHeader('Content-Type', mimeType);
  if (parsedRange.kind === 'none') {
    res.statusCode = 200;
    res.setHeader('Content-Length', String(totalSize));
    return isHead || totalSize === 0 ? void res.end() : pipeFileStreamSafely(absolutePath, undefined, res);
  }
  res.statusCode = 206;
  res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
  res.setHeader('Content-Length', String(parsedRange.chunkLength));
  return isHead ? void res.end() : pipeFileStreamSafely(absolutePath, { start: parsedRange.start, end: parsedRange.end }, res);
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
      if (err) reject(err);
      else resolve();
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
          endWithStatus(res, 404);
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
    stream.once('end', () => finish());
    stream.pipe(res);
  });
}

type S3PresignFn = (
  client: S3Client,
  command: GetObjectCommand | HeadObjectCommand,
  options?: { expiresIn?: number },
) => Promise<string>;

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
  presignFn?: S3PresignFn;
}

export class S3PresignedBlobStorage implements BlobStorageAdapter {
  public readonly mode = 's3' as const;
  private readonly bucket: string;
  private readonly keyPrefix: string;
  private readonly presignExpiresInSec: number;
  private readonly client: S3Client;
  private readonly presignFn: S3PresignFn;

  constructor(opts: S3BlobStorageOptions = {}) {
    const bucket = (opts.s3Bucket ?? process.env.S3_BUCKET ?? '').trim();
    if (!bucket) throw new Error('S3PresignedBlobStorage requires S3_BUCKET / opts.s3Bucket.');
    this.bucket = bucket;
    const rawPrefix = (opts.keyPrefix ?? process.env.S3_KEY_PREFIX ?? 'blobs/').replace(/^\/+/, '');
    this.keyPrefix = rawPrefix === '' || rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
    this.presignExpiresInSec = opts.presignExpiresInSec ?? 3600;
    this.presignFn = opts.presignFn ?? getSignedUrl;

    if (opts.s3Client) {
      this.client = opts.s3Client;
    } else {
      const endpoint = (opts.s3Endpoint ?? process.env.S3_ENDPOINT ?? '').trim() || undefined;
      const accessKeyId = (opts.accessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? '').trim();
      const secretAccessKey = (opts.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? '').trim();
      const sessionToken = (opts.sessionToken ?? process.env.S3_SESSION_TOKEN ?? '').trim() || undefined;
      const config: S3ClientConfig = {
        region: (opts.s3Region ?? process.env.S3_REGION ?? '').trim() || (endpoint ? 'auto' : 'us-east-1'),
        forcePathStyle:
          opts.s3ForcePathStyle ??
          (process.env.S3_FORCE_PATH_STYLE !== undefined
            ? process.env.S3_FORCE_PATH_STYLE === 'true'
            : Boolean(endpoint)),
        ...(endpoint ? { endpoint } : {}),
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } }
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
    if (!Buffer.isBuffer(input.buffer)) throw new TypeError('BlobPutInput.buffer must be a Node Buffer.');
    assertSafeProjectId(input.projectId);
    const blobKey = generateBlobKey(input.filename);
    const resolvedMime = normalizeMimeType(input.mimeType, input.filename || blobKey);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.buildObjectKey(input.projectId, blobKey),
        Body: input.buffer,
        ContentType: resolvedMime,
        ContentLength: input.buffer.byteLength,
        Metadata: {
          mimetype: resolvedMime,
          originalfilename: encodeURIComponent(input.filename || blobKey),
        },
      }),
    );
    return { blobKey, sizeBytes: input.buffer.byteLength };
  }

  async getBlobStreamUrl(projectId: string, blobKey: string, method: 'GET' | 'HEAD' = 'GET') {
    const input = { Bucket: this.bucket, Key: this.buildObjectKey(projectId, blobKey) };
    const command = method === 'HEAD' ? new HeadObjectCommand(input) : new GetObjectCommand(input);
    const presignedUrl = await this.presignFn(this.client, command, { expiresIn: this.presignExpiresInSec });
    return { kind: 'redirect_url' as const, presignedUrl };
  }

  async readBlobBuffer(projectId: string, blobKey: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const Key = this.buildObjectKey(projectId, blobKey);
    let out;
    try {
      out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key }));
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
    if (!out?.Body) throw new BlobNotFoundError(projectId, blobKey);

    const bodyAny = out.Body as any;
    let buffer: Buffer;
    if (Buffer.isBuffer(bodyAny)) buffer = bodyAny;
    else if (bodyAny instanceof Uint8Array) buffer = Buffer.from(bodyAny);
    else if (typeof bodyAny.transformToByteArray === 'function') {
      buffer = Buffer.from(await bodyAny.transformToByteArray());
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
    // Trailing slash guarantees deleting 'proj-1' never matches 'proj-10'.
    const prefix = `${this.keyPrefix}${projectId}/`;
    const keys = new Set<string>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    do {
      const listed = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: continuationToken }),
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

    const listedKeys = [...keys];
    const failedKeys = new Set<string>();
    for (let start = 0; start < listedKeys.length; start += 1000) {
      const batch = listedKeys.slice(start, start + 1000);
      try {
        const deleted = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        for (const errEntry of deleted.Errors ?? []) {
          if (errEntry?.Key) failedKeys.add(errEntry.Key);
          else {
            for (const key of batch) failedKeys.add(key);
          }
        }
      } catch {
        for (const key of batch) failedKeys.add(key);
      }
    }

    if (failedKeys.size > 0) {
      let lastErr: unknown = null;
      let anyStillFailed = false;
      for (const Key of failedKeys) {
        try {
          await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key }));
        } catch (err) {
          anyStillFailed = true;
          lastErr = err;
        }
      }
      if (anyStillFailed) {
        throw new BlobDeletionError(projectId, lastErr !== null ? { cause: lastErr } : undefined);
      }
    }
  }

  async deleteBlob(projectId: string, blobKey: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.buildObjectKey(projectId, blobKey) }));
  }
}

export interface CreateBlobStorageOptions extends S3BlobStorageOptions {
  dataDir?: string;
  blobsDir?: string;
}

export function createBlobStorage(opts: CreateBlobStorageOptions = {}): BlobStorageAdapter {
  const s3Bucket = (opts.s3Bucket ?? process.env.S3_BUCKET ?? '').trim();
  if (s3Bucket) return new S3PresignedBlobStorage({ ...opts, s3Bucket });
  const baseDataDir =
    opts.dataDir ??
    process.env.FIELDNOTES_DATA_DIR?.trim() ??
    process.env.DATA_DIR?.trim() ??
    resolveDefaultRuntimeDataDir(undefined, process.env);
  return new LocalFsBlobStorage(opts.blobsDir ?? path.join(baseDataDir, 'blobs'));
}
