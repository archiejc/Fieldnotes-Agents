import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import path from 'node:path';
import express, { Router, type Express, type NextFunction, type Request, type Response } from 'express';
import type { ViteDevServer } from 'vite';
import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  type CliHarnessId,
  type ModelNotConfiguredHttpError,
  type ParserServiceStatus,
} from '../src/domain/apiTypes';
import { createDatabase, isPgliteVirtualUri, type DatabaseContext } from './db/client';
import { seedCase04IfEmpty } from './db/seedCase04';
import {
  hydrateWorkspaceState,
  IncompatibleMediaTypeError,
  LensNotFoundError,
  ProjectNotFoundError,
  SourceNotFoundError,
} from './db/workspaceHydrator';
import {
  containsNullByte,
  createSidekickOrchestrator,
  formatSafePrimitive,
  sanitizeWellFormedUtf16,
  scrubSafeErrorMessage,
  SidekickValidationError,
  sliceWellFormedUtf16,
  type SidekickOrchestrator,
} from './orchestrator/sidekickOrchestrator';
import { httpErrorDto, resolveEffectivePgDataDir } from './orchestrator/orchShared';
import { applyEnrichedPathToEnv } from './providers/cliExecutableResolver';
import { createModelRouter, InvalidSlotBindingError, type ManageableModelRouter } from './providers/modelRouter';
import { inspectImportPayloadRawRanges, type ImportPayloadByteRanges } from './parsers/jsonRawRangeScanner';
import { createDefaultModalityParser, type ModalityParserAdapter } from './parsers/modalityParser';
import type { CliHarnessOptions } from './providers/cliHarnessRegistry';
import { getHostCliVisionCacheGeneration, getUnifiedParserServiceStatus } from './parsers/ppStructureV3Parser';
import { createArtifactsRouter } from './routes/artifacts';
import { createModelsRouter } from './routes/models';
import { createOntologyAndGraphRouter } from './routes/ontologyAndGraph';
import { createParsersRouter } from './routes/parsers';
import { createProjectsRouter, HttpRequestError } from './routes/projects';
import { createSidekickRouter } from './routes/sidekick';
import { createSourcesRouter, evictPdfPageCacheForProjects } from './routes/sources';
import { GuestError, type GuestRuntime } from './guest/contract';
import { createGuestRuntime, type GuestRuntimeInstance } from './guest/guestPurge';
import { getActiveGuestUid, wrapBlobStorageForGuests, wrapModelRouterForGuests } from './guest/guestWork';
import { createMultimodalSlicerSkill } from './skills/multimodal-slicer/handler';
import { createSkillRegistry, withAppModalityParser, type SkillRegistry } from './skills/registry';
import { createWorkspaceEventBus, type WorkspaceEventBus } from './events/workspaceBus';
import { createMcpRouter } from './routes/mcp';
import { createCloudAuthRouterAndMiddleware, type AuthenticatedCloudUser } from './auth/cloudAuth';
import { contentTypeForPdfjsAsset, resolvePdfjsDevAssetPath } from './pdfjsAssets';
export { resolvePdfjsDevAssetPath, containsNullByte, formatSafePrimitive };
import { createHostSetupService } from './mcp/hostSetupService';
import { createGoogleDriveDesktopOAuthService, type GoogleDriveSecretProtector } from './googleDrive/desktopOAuth';
import { createGoogleDriveRouter } from './routes/googleDrive';
import { ModelNotConfiguredError, type ParserStatusProbeOptions } from './skills/types';
import {
  BlobDeletionError,
  BlobNotFoundError,
  BlobPathTraversalError,
  createBlobStorage,
  type BlobStorageAdapter,
} from './storage/blobStorage';
import {
  createProjectMirrorService,
  isProjectWorkspaceDirSupported,
  WorkspaceDirError,
  type ProjectMirrorService,
} from './storage/projectMirror';
import { computeDataDirHash } from './instanceRegistry';
import { resolveDefaultRuntimeDataDir, validateEarlyDatabaseUrl } from './listenOptions';
import { resolvePackageAssetPath, resolvePackageRoot } from './runtimePaths';

const REPO_ROOT = resolvePackageRoot(import.meta.url);
const prodBuildCache = new Map<string, Promise<string>>();
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|wasm|mp3|wav|ogg|m4a|mp4|webm|pdf)$/i;
const VITE_FS_DENY = ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**'];
const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_JSON_NESTING = 64;
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="8" fill="#2c5877"/><path d="M12 16L24 10L36 16L24 22Z" fill="#fbfaf7"/><path d="M12 24L24 30L36 24" fill="none" stroke="#e6e2d9" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 31L24 37L36 31" fill="none" stroke="#c5d5e0" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export type AppServeMode = 'development' | 'production' | 'api_only';

export interface CreateAppOptions {
  env?: Record<string, string | undefined>;
  dataDir?: string;
  pgDataDir?: string;
  inMemory?: boolean;
  databaseUrl?: string;
  blobsDir?: string;
  blobStorage?: BlobStorageAdapter;
  secretKeyPath?: string;
  masterKey?: string | Buffer;
  codexPath?: string;
  agyPath?: string;
  piPath?: string;
  claudePath?: string;
  dshPath?: string;
  localFetchFn?: typeof fetch;
  scratchDir?: string;
  enableEnvFallback?: boolean;
  enableCliAutoDetect?: boolean;
  enableLocalEmbeddingFallback?: boolean;
  seedOnBoot?: boolean;
  enableFrontend?: boolean;
  desktopRuntime?: boolean;
  desktopToken?: string;
  enableWorkspaceDirMirror?: boolean;
  httpServer?: HttpServer;
  mode?: AppServeMode;
  distDir?: string;
  skillRegistry?: SkillRegistry;
  instanceId?: string;
  homeDir?: string;
  onOAuthFocusMainWindow?: () => void;
  googleDriveSecretProtector?: GoogleDriveSecretProtector;
  googleDriveFetchFn?: typeof fetch;
  cloudAuthVerifyTokenOverride?: (token: string) => Promise<AuthenticatedCloudUser | null>;
}

export interface AppInstance {
  app: Express;
  modalityParser: ModalityParserAdapter;
  dbCtx: DatabaseContext;
  blobStorage: BlobStorageAdapter;
  modelRouter: ManageableModelRouter;
  skillRegistry: SkillRegistry;
  sidekickOrchestrator: SidekickOrchestrator;
  eventBus: WorkspaceEventBus;
  mode: AppServeMode;
  instanceId: string;
  dataDirHash: string;
  frontendEnabled: boolean;
  paths: { baseDataDir: string; pgDataDir: string; blobsDir: string; secretKeyPath: string; scratchDir: string };
  closeFrontend(): Promise<void>;
  close(): Promise<void>;
}

function isNonTmpPath(dir: string | undefined): dir is string {
  const t = dir?.trim() ?? '';
  return Boolean(t) && t !== '/tmp' && !t.startsWith('/tmp/') && t !== '/var/tmp' && !t.startsWith('/var/tmp/');
}

function hasRawPathTraversal(rawPathname: string, decodedPathname: string): boolean {
  let decodedTwice = decodedPathname;
  try { decodedTwice = decodeURIComponent(decodedPathname); } catch { /* literal % */ }
  return [rawPathname, decodedPathname, decodedTwice].some(
    (c) => c.includes('\0') || /%00/i.test(c) || c.includes('\\') || /%5c/i.test(c) || /%2e%2e/i.test(c) || /(?:^|\/)\.\.(?:\/|$)/.test(c),
  );
}

function validateJsonString(value: string): string {
  if (value.includes('\0')) {
    throw new HttpRequestError(400, 'BAD_REQUEST', 'Null bytes (\\u0000) are not allowed in JSON payloads.');
  }
  const u = value as string & { isWellFormed?: () => boolean; toWellFormed?: () => string };
  if (typeof u.isWellFormed === 'function') return u.isWellFormed() ? value : (u.toWellFormed?.() ?? sanitizeWellFormedUtf16(value));
  return sanitizeWellFormedUtf16(value);
}

export function sanitizeJsonWellFormedUtf16(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_NESTING) throw new HttpRequestError(400, 'BAD_REQUEST', 'JSON payload is nested too deeply.');
  if (typeof value === 'string') return validateJsonString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonWellFormedUtf16(item, depth + 1));
  if (typeof value === 'object' && value !== null && !Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanKey = validateJsonString(k);
      if (FORBIDDEN_PROTO_KEYS.has(cleanKey)) continue;
      Object.defineProperty(out, cleanKey, { value: sanitizeJsonWellFormedUtf16(v, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

function allowsBrowserOrigin(req: Request): boolean {
  const fetchSite = req.get('sec-fetch-site');
  if (fetchSite === 'same-origin') return true;
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return false;
  const origin = req.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(`${req.protocol}://${req.get('host')}`).origin;
  } catch {
    return false;
  }
}

async function ensureProductionDistBuilt(outDir: string): Promise<string> {
  if (fs.existsSync(path.join(outDir, 'index.html'))) return outDir;
  const existing = prodBuildCache.get(outDir);
  if (existing) return existing;
  const promise = (async () => {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const { build: viteBuild } = await import('vite');
    await viteBuild({ root: REPO_ROOT, logLevel: 'silent', build: { outDir, emptyOutDir: true } });
    return outDir;
  })();
  prodBuildCache.set(outDir, promise);
  try {
    return await promise;
  } catch (err) {
    prodBuildCache.delete(outDir);
    throw err;
  }
}

export async function createApp(options: CreateAppOptions = {}): Promise<AppInstance> {
  const env = options.env ?? process.env;
  const explicitDataDirRaw = options.dataDir?.trim() || env.FIELDNOTES_DATA_DIR?.trim() || env.DATA_DIR?.trim() || '';
  const hasExplicitDataDir = explicitDataDirRaw.length > 0;
  const baseDataDir = path.resolve(hasExplicitDataDir ? explicitDataDirRaw : resolveDefaultRuntimeDataDir(REPO_ROOT, env));
  const pgDataDir = options.inMemory
    ? 'memory://'
    : resolveEffectivePgDataDir(baseDataDir, { ...env, ...(options.pgDataDir ? { FIELDNOTES_PGDATA_DIR: options.pgDataDir } : {}) }, isPgliteVirtualUri, hasExplicitDataDir, path);

  const trimmedDbUrl = (options.databaseUrl ?? env.DATABASE_URL ?? '').trim();
  const useVirtualPg = Boolean(options.inMemory) || isPgliteVirtualUri(pgDataDir);
  if (!useVirtualPg && trimmedDbUrl.length > 0) {
    try {
      validateEarlyDatabaseUrl(trimmedDbUrl);
    } catch (e) {
      throw new Error((e instanceof Error ? e.message : String(e)).replace(trimmedDbUrl.slice(0, 48), sliceWellFormedUtf16(trimmedDbUrl, 48)));
    }
  }

  const blobsDir = path.resolve(options.blobsDir?.trim() || env.FIELDNOTES_BLOBS_DIR?.trim() || path.join(baseDataDir, 'blobs'));
  const secretKeyPath = path.resolve(options.secretKeyPath?.trim() || env.FIELDNOTES_SECRET_KEY_PATH?.trim() || path.join(baseDataDir, '.secret.key'));
  const safeEnvTmp = isNonTmpPath(env.TMPDIR) ? env.TMPDIR.trim() : undefined;
  const scratchDir = path.resolve(options.scratchDir?.trim() || env.FIELDNOTES_SCRATCH_DIR?.trim() || (safeEnvTmp ? path.join(safeEnvTmp, 'codex_cli') : path.join(baseDataDir, 'tmp', 'codex')));

  const dbCtx = await createDatabase({ dataDir: pgDataDir, inMemory: options.inMemory, databaseUrl: useVirtualPg ? '' : trimmedDbUrl });
  let rawBlobStorage: BlobStorageAdapter;
  let rawModelRouter: ManageableModelRouter;
  let blobStorage: BlobStorageAdapter;
  let modelRouter: ManageableModelRouter;
  let guestRuntime: GuestRuntimeInstance;
  let viteServer: ViteDevServer | null = null;

  const managedCliBinDir = path.join(baseDataDir, 'cli-bin', 'node_modules', '.bin');
  const rawEnvPath = env.PATH !== undefined ? env.PATH : process.env.PATH;
  const cliAutoDetectEnabled = options.enableCliAutoDetect ?? options.enableEnvFallback ?? true;
  const enrichedRouterEnv =
    rawEnvPath === ''
      ? { ...env, PATH: managedCliBinDir }
      : applyEnrichedPathToEnv({ ...env, PATH: rawEnvPath ? `${managedCliBinDir}${path.delimiter}${rawEnvPath}` : managedCliBinDir });
  const routerEnv: Record<string, string | undefined> = {
    ...enrichedRouterEnv,
    ...(!cliAutoDetectEnabled && !env.FIELDNOTES_HOST_CLI_VISION ? { FIELDNOTES_HOST_CLI_VISION: 'disabled' } : {}),
  };
  const parserCliHarnessOptions: CliHarnessOptions = {
    codexPath: options.codexPath ?? env.FIELDNOTES_CODEX_PATH?.trim(),
    agyPath: options.agyPath ?? env.FIELDNOTES_AGY_PATH?.trim(),
    piPath: options.piPath ?? env.FIELDNOTES_PI_PATH?.trim(),
    claudePath: options.claudePath ?? env.FIELDNOTES_CLAUDE_PATH?.trim(),
    dshPath: options.dshPath ?? env.FIELDNOTES_DSH_PATH?.trim(),
    localFetchFn: options.localFetchFn,
    scratchDir,
    env: routerEnv,
  };

  const getParserStatus = async (opts?: ParserStatusProbeOptions): Promise<ParserServiceStatus> => {
    const generation = opts?.precomputedGeneration ?? getHostCliVisionCacheGeneration();
    let preferredCliHarnessId: CliHarnessId | null | undefined;
    let precomputedCliHarnesses = opts?.precomputedCliHarnesses;
    let precomputedCliHarnessesCheckedAtMs = opts?.precomputedCliHarnessesCheckedAtMs;
    let multimodal = opts?.multimodalConfigured !== undefined
      ? { configured: opts.multimodalConfigured, providerLabel: opts.multimodalProviderLabel ?? null, isRemote: opts.multimodalIsRemote ?? false }
      : undefined;

    const pending: Array<Promise<void>> = [];
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'preferredCliHarnessId')) {
      preferredCliHarnessId = opts.preferredCliHarnessId;
    } else if (typeof modelRouter?.resolveActiveCliHarnessId === 'function') {
      pending.push(modelRouter.resolveActiveCliHarnessId().then((v) => { preferredCliHarnessId = v; }).catch(() => { preferredCliHarnessId = null; }));
    }
    if (!precomputedCliHarnesses && cliAutoDetectEnabled && typeof modelRouter?.getCliHarnessesStatus === 'function') {
      const snapPromise = typeof modelRouter.getCliHarnessesStatusSnapshot === 'function'
        ? modelRouter.getCliHarnessesStatusSnapshot()
        : modelRouter.getCliHarnessesStatus().then((harnesses) => ({ harnesses, checkedAtMs: Date.now() }));
      pending.push(snapPromise.then((s) => {
        precomputedCliHarnesses = s.harnesses;
        precomputedCliHarnessesCheckedAtMs = s.checkedAtMs;
      }).catch(() => undefined));
    }
    if (!multimodal && modelRouter) {
      const mmPromise = typeof modelRouter.getMultimodalPlanContext === 'function'
        ? modelRouter.getMultimodalPlanContext()
        : modelRouter.isSlotConfigured('multimodal_ingest').then((configured) => ({ configured, providerLabel: null, isRemote: false }));
      pending.push(mmPromise.then((m) => { multimodal = m; }).catch(() => undefined));
    }
    await Promise.all(pending);

    return getUnifiedParserServiceStatus(routerEnv, {
      cliHarnessOptions: parserCliHarnessOptions,
      preferredCliHarnessId,
      ...(multimodal ? { multimodalConfigured: multimodal.configured, multimodalProviderLabel: multimodal.providerLabel, multimodalIsRemote: multimodal.isRemote } : {}),
      ...(precomputedCliHarnesses
        ? { precomputedCliHarnesses, precomputedGeneration: generation, ...(precomputedCliHarnessesCheckedAtMs !== undefined ? { precomputedCliHarnessesCheckedAtMs } : {}) }
        : {}),
    });
  };

  try {
    const seed = options.seedOnBoot === true ? await seedCase04IfEmpty(dbCtx.db) : null;
    if (dbCtx.storageMode === 'pglite') {
      await dbCtx.execRaw('SELECT fn_switch_project_lens(NULL::text, NULL::text)');
      if (seed?.seeded) await hydrateWorkspaceState(dbCtx.db, seed.projectId);
      else await dbCtx.execRaw('SELECT fn_hydrate_project_snapshot(NULL::text)');
    }
    const rawS3Endpoint = env.S3_ENDPOINT?.trim() ?? '';
    const rawS3ForcePathStyle = env.S3_FORCE_PATH_STYLE?.trim();
    rawBlobStorage = options.blobStorage ?? createBlobStorage({
      dataDir: baseDataDir,
      blobsDir,
      s3Bucket: env.S3_BUCKET?.trim() ?? '',
      s3Endpoint: rawS3Endpoint,
      s3Region: env.S3_REGION?.trim() ?? '',
      s3ForcePathStyle: rawS3ForcePathStyle !== undefined && rawS3ForcePathStyle !== '' ? rawS3ForcePathStyle === 'true' : Boolean(rawS3Endpoint),
      accessKeyId: env.S3_ACCESS_KEY_ID?.trim() ?? '',
      secretAccessKey: env.S3_SECRET_ACCESS_KEY?.trim() ?? '',
      sessionToken: env.S3_SESSION_TOKEN?.trim() ?? '',
      keyPrefix: env.S3_KEY_PREFIX?.trim() || 'blobs/',
    });
    rawModelRouter = createModelRouter({
      db: dbCtx.db,
      secretKeyPath,
      masterKey: options.masterKey,
      codexPath: parserCliHarnessOptions.codexPath,
      agyPath: parserCliHarnessOptions.agyPath,
      piPath: parserCliHarnessOptions.piPath,
      claudePath: parserCliHarnessOptions.claudePath,
      dshPath: parserCliHarnessOptions.dshPath,
      localFetchFn: options.localFetchFn,
      scratchDir,
      env: routerEnv,
      enableEnvFallback: options.enableEnvFallback,
      enableCliAutoDetect: options.enableCliAutoDetect,
      enableLocalEmbeddingFallback: options.enableLocalEmbeddingFallback,
      getParserStatus,
    });
    guestRuntime = createGuestRuntime({
      db: dbCtx.db,
      blobStorage: rawBlobStorage,
      env: routerEnv,
      onEvictProjectCaches: evictPdfPageCacheForProjects,
    });
    blobStorage = wrapBlobStorageForGuests(rawBlobStorage, dbCtx.db, routerEnv);
    modelRouter = wrapModelRouterForGuests(rawModelRouter, dbCtx.db, routerEnv);
  } catch (err) {
    await dbCtx.close().catch(() => {});
    throw err;
  }

  const resolvedHomeDir = options.homeDir?.trim() || env.HOME?.trim() || undefined;
  const mirrorEnabled =
    options.enableWorkspaceDirMirror === false
      ? false
      : isProjectWorkspaceDirSupported({
          storageMode: dbCtx.storageMode,
          blobMode: blobStorage.mode,
          env: routerEnv,
          desktopRuntime: Boolean(options.desktopRuntime || options.enableWorkspaceDirMirror === true),
        });
  const desktopToken = (options.desktopToken ?? routerEnv.FIELDNOTES_DESKTOP_TOKEN ?? '').trim() || null;
  const projectMirror: ProjectMirrorService = createProjectMirrorService({
    db: dbCtx.db,
    blobStorage,
    baseDataDir,
    pgDataDir,
    blobsDir,
    secretKeyPath,
    masterKey: options.masterKey,
    homeDir: resolvedHomeDir,
    enabled: mirrorEnabled,
    desktopToken,
  });

  const defaultModalityParser = createDefaultModalityParser({
    ppStructure: { env: routerEnv, hostCliVisionOptions: { env: routerEnv, harnessOptions: parserCliHarnessOptions } },
  });
  const skillRegistry = options.skillRegistry
    ? withAppModalityParser(options.skillRegistry, defaultModalityParser)
    : createSkillRegistry({ 'multimodal-slicer': createMultimodalSlicerSkill({ parser: defaultModalityParser }) });
  const sidekickOrchestrator = createSidekickOrchestrator({ db: dbCtx.db, blobStorage, modelRouter, projectMirror, skillRegistry });

  const resolvedMode: AppServeMode = options.enableFrontend === false
    ? 'api_only'
    : options.mode ?? ((env.NODE_ENV ?? '').trim() === 'production' ? 'production' : 'development');
  const instanceId = options.instanceId?.trim() || crypto.randomUUID();
  const dataDirHash = computeDataDirHash(baseDataDir);
  const frontendEnabled = resolvedMode !== 'api_only';

  const app = express();
  app.disable('x-powered-by');

  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    res.vary('Origin');
    res.vary('Sec-Fetch-Site');
    res.vary('X-FieldNotes-Desktop');
    res.vary('X-FieldNotes-Desktop-Token');
    if (!allowsBrowserOrigin(req)) {
      next(new HttpRequestError(403, 'ORIGIN_NOT_ALLOWED', 'Cross-origin API requests are not allowed.'));
      return;
    }
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range, Accept, X-Requested-With, X-FieldNotes-Desktop, X-FieldNotes-Desktop-Token');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, Content-Disposition');
    if (req.method === 'OPTIONS') return void res.status(204).end();
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const qIdx = req.originalUrl.indexOf('?');
    const rawPathname = qIdx >= 0 ? req.originalUrl.slice(0, qIdx) : req.originalUrl;
    let decodedPathname: string;
    try { decodedPathname = decodeURIComponent(rawPathname); } catch {
      res.status(400).json(httpErrorDto('BAD_REQUEST', 'Malformed URL encoding.'));
      return;
    }
    if (hasRawPathTraversal(rawPathname, decodedPathname)) {
      res.status(400).json(httpErrorDto('BLOB_PATH_TRAVERSAL', 'Path traversal is not allowed.'));
      return;
    }
    next();
  });

  // Independent 50 MiB + 64 KiB envelope limit with raw UTF-8/BOM range verification before default 10 MiB JSON parser
  app.post(
    '/api/projects/import',
    express.json({
      limit: MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
      verify: (req, _res, buf, encoding) => {
        const importReq = req as Request & { rawBodyByteLength?: number; importPayloadRanges?: ImportPayloadByteRanges | null };
        importReq.rawBodyByteLength = buf.byteLength;
        const enc = (encoding || 'utf-8').toLowerCase();
        importReq.importPayloadRanges = enc === 'utf-8' || enc === 'utf8' ? inspectImportPayloadRawRanges(buf) : null;
      },
    }),
  );
  app.use('/api', express.json({ limit: '10mb' }));
  app.use('/api', (err: unknown, req: Request, res: Response, next: NextFunction) => {
    const e = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : null;
    if (e && (e.type === 'entity.too.large' || e.status === 413 || e.statusCode === 413)) {
      const limitBytes = typeof e.limit === 'number' && Number.isFinite(e.limit)
        ? e.limit
        : req.path === '/projects/import' || req.originalUrl.startsWith('/api/projects/import')
          ? MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES
          : 10 * 1024 * 1024;
      const cl = Number(req.headers['content-length']);
      const actualBytes = [e.length, e.expected, Number.isFinite(cl) && cl >= 0 ? cl : undefined, e.received].find(
        (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0,
      );
      const excessBytes = actualBytes !== undefined && actualBytes > limitBytes ? actualBytes - limitBytes : undefined;
      const isEnv = limitBytes === MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES;
      const limitMiB = isEnv || limitBytes === MAX_PROJECT_BACKUP_BYTES ? 50 : Math.round(limitBytes / (1024 * 1024));
      const limitLabel = isEnv ? '50 MiB + 64 KiB' : `${limitMiB} MiB`;
      const suffix = isEnv ? ' import envelope limit' : ' limit';
      const message = actualBytes !== undefined && excessBytes !== undefined
        ? `Request payload (${actualBytes} bytes) exceeds the ${limitLabel} (${limitBytes} bytes)${suffix} by +${excessBytes} B.`
        : `Request payload exceeds the ${limitLabel} (${limitBytes} bytes)${suffix}.`;
      res.status(413).json(httpErrorDto('PAYLOAD_TOO_LARGE', message, { maxBytes: limitBytes, limitBytes, limitMiB, ...(actualBytes !== undefined ? { actualBytes, excessBytes } : {}) }));
      return;
    }
    if (err instanceof SyntaxError && e && 'body' in e) {
      res.status(400).json(httpErrorDto('INVALID_JSON', 'Malformed JSON request body.'));
      return;
    }
    next(err);
  });
  app.use('/api', (req: Request, _res: Response, next: NextFunction) => {
    if (req.body !== undefined) req.body = sanitizeJsonWellFormedUtf16(req.body);
    next();
  });

  const appPackageRoot = resolvePackageRoot(import.meta.url, routerEnv);
  const eventBus = createWorkspaceEventBus();
  const hostSetupService = createHostSetupService({ repoRoot: appPackageRoot, baseDataDir, scratchDir, homeDir: resolvedHomeDir, env: routerEnv, modelRouter });
  const googleDriveOAuth = createGoogleDriveDesktopOAuthService({
    baseDataDir,
    env: routerEnv,
    masterKey: options.masterKey,
    secretKeyPath,
    secretProtector: options.googleDriveSecretProtector,
    onOAuthFocusMainWindow: options.onOAuthFocusMainWindow,
    fetchFn: options.googleDriveFetchFn,
  });

  const apiRouter = Router();
  apiRouter.use(createCloudAuthRouterAndMiddleware({
    db: dbCtx.db,
    env: routerEnv,
    packageRoot: appPackageRoot,
    guestRuntime,
    ...(options.cloudAuthVerifyTokenOverride ? { verifyTokenOverride: options.cloudAuthVerifyTokenOverride } : {}),
  }));
  apiRouter.use((req: Request, res: Response, next: NextFunction) => {
    if (getActiveGuestUid() || (req as { cloudUser?: { isGuest?: boolean } }).cloudUser?.isGuest) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
    }
    next();
  });
  apiRouter.use(createProjectsRouter({ dbCtx, blobStorage, modelRouter, projectMirror, skillRegistry, env: routerEnv, instanceIdentity: { instanceId, dataDirHash, frontendEnabled } }));
  apiRouter.use(createSourcesRouter({ db: dbCtx.db, blobStorage, modelRouter, projectMirror, skillRegistry, env: routerEnv }));
  apiRouter.use(createModelsRouter({ modelRouter, getParserStatus }));
  apiRouter.use(createParsersRouter({ env: routerEnv, getStatus: getParserStatus }));
  apiRouter.use(createOntologyAndGraphRouter({ db: dbCtx.db, blobStorage, modelRouter, skillRegistry }));
  apiRouter.use(createArtifactsRouter({ db: dbCtx.db }));
  apiRouter.use(createSidekickRouter({ orchestrator: sidekickOrchestrator }));
  apiRouter.use(createGoogleDriveRouter({ oauthService: googleDriveOAuth }));
  apiRouter.use(createMcpRouter({ db: dbCtx.db, eventBus, modelRouter, projectMirror, baseDataDir, scratchDir, homeDir: resolvedHomeDir, hostSetupService, env: routerEnv, guestRuntime }));
  app.use('/api', apiRouter);

  app.use('/api', (req: Request, res: Response) => {
    res.status(404).json(httpErrorDto('NOT_FOUND', `API route not found: ${req.method} ${req.originalUrl}`));
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof ModelNotConfiguredError) {
      void modelRouter.getOnboardingStatus().then((modelStatus) => {
        const payload: ModelNotConfiguredHttpError = { errorCode: 'MODEL_NOT_CONFIGURED', requiredSlot: err.slot, message: err.message, modelStatus };
        res.status(428).json(payload);
      }).catch(next);
      return;
    }
    if (err instanceof GuestError) {
      res.status(err.statusCode).json(httpErrorDto(err.code, err.message));
      return;
    }
    if (err instanceof HttpRequestError) {
      res.status(err.statusCode).json(httpErrorDto(err.code, err.message, err.fieldPath ? { fieldPath: err.fieldPath } : undefined));
      return;
    }
    if (err instanceof IncompatibleMediaTypeError) {
      res.status(err.statusCode).json(httpErrorDto(err.code, err.message, {
        expectedModality: err.expectedModality,
        expectedMediaFamily: err.expectedMediaFamily,
        actualMediaFamily: err.actualMediaFamily,
        actualMimeType: err.actualMimeType,
      }));
      return;
    }
    if (err instanceof ProjectNotFoundError || err instanceof LensNotFoundError || err instanceof SourceNotFoundError || err instanceof BlobNotFoundError || err instanceof BlobDeletionError || err instanceof SidekickValidationError || err instanceof WorkspaceDirError) {
      res.status(err.statusCode).json(httpErrorDto(err.code, err.message));
      return;
    }
    if (err instanceof BlobPathTraversalError || err instanceof InvalidSlotBindingError) {
      res.status(400).json(httpErrorDto(err.code, err.message));
      return;
    }
    const e = typeof err === 'object' && err !== null ? (err as { statusCode?: unknown; status?: unknown }) : null;
    const rawStatus = typeof e?.statusCode === 'number' ? e.statusCode : typeof e?.status === 'number' ? e.status : 500;
    const statusCode = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    res.status(statusCode).json(httpErrorDto(statusCode === 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR', scrubSafeErrorMessage(err instanceof Error ? err.message : undefined, 'Internal server error.')));
  });

  const repoSrcAssetsDir = resolvePackageAssetPath('src', 'assets');
  const srcAssetsDir = fs.existsSync(repoSrcAssetsDir) ? repoSrcAssetsDir : path.join(resolvePackageAssetPath('dist'), 'src', 'assets');
  app.use('/src/assets', express.static(srcAssetsDir, { fallthrough: false }));
  app.use('/src/assets', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const is400 = typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 400;
    res.status(is400 ? 400 : 404).json(httpErrorDto(is400 ? 'BAD_REQUEST' : 'ASSET_NOT_FOUND', is400 ? 'Invalid asset path.' : 'Static asset not found.'));
  });

  app.get('/favicon.ico', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(FAVICON_SVG);
  });

  try {
    if (resolvedMode === 'production') {
      const configuredDist = options.distDir ? path.resolve(options.distDir) : resolvePackageAssetPath('dist');
      const activeDistDir = fs.existsSync(path.join(configuredDist, 'index.html'))
        ? configuredDist
        : await ensureProductionDistBuilt(safeEnvTmp ? path.join(safeEnvTmp, 'fieldnotes_prod_dist') : path.join(baseDataDir, '.prod-dist'));
      app.use(express.static(activeDistDir, { index: false }));
      app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        if (req.path.startsWith('/assets/') || STATIC_ASSET_EXT_RE.test(req.path)) {
          res.status(404).json(httpErrorDto('ASSET_NOT_FOUND', `Asset not found: ${req.path}`));
          return;
        }
        res.sendFile(path.join(activeDistDir, 'index.html'));
      });
    } else if (resolvedMode === 'development') {
      const pdfjsDevRoot = resolvePackageAssetPath('node_modules', 'pdfjs-dist');
      app.use('/pdfjs', (req: Request, res: Response) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.status(405).json(httpErrorDto('METHOD_NOT_ALLOWED', 'Only GET and HEAD are allowed for /pdfjs assets.'));
          return;
        }
        const assetPath = resolvePdfjsDevAssetPath(pdfjsDevRoot, (req.url ?? '/').split('?')[0] ?? '/');
        if (!assetPath) {
          res.status(404).json(httpErrorDto('PDFJS_ASSET_NOT_FOUND', 'pdf.js runtime asset not found.'));
          return;
        }
        res.setHeader('Content-Type', contentTypeForPdfjsAsset(path.basename(assetPath)));
        res.setHeader('Cache-Control', 'public, max-age=86400');
        if (req.method === 'HEAD') return void res.status(200).end();
        res.sendFile(assetPath);
      });
      const { createServer: createViteServer, normalizePath } = await import('vite');
      const disableHmr = env.DISABLE_HMR === 'true' || !options.httpServer;
      const privateDirs = [baseDataDir, blobsDir, scratchDir, ...(!isPgliteVirtualUri(pgDataDir) ? [pgDataDir] : [])];
      const privatePatterns = privateDirs.map((d) => `${normalizePath(d)}/**`);
      viteServer = await createViteServer({
        root: REPO_ROOT,
        appType: 'spa',
        ...(env.VITE_DISABLE_DEPS_OPTIMIZER === 'true' ? { optimizeDeps: { noDiscovery: true, include: [] } } : {}),
        server: {
          middlewareMode: true,
          fs: { deny: [...VITE_FS_DENY, ...privatePatterns, normalizePath(secretKeyPath)] },
          hmr: disableHmr ? false : undefined,
          ws: options.httpServer ? { server: options.httpServer } : false,
          watch: disableHmr ? null : { ignored: ['**/.fieldnotes-data/**', '**/.agents/**', ...privatePatterns] },
        },
      });
      app.use(viteServer.middlewares);
    }
  } catch (err) {
    await viteServer?.close().catch(() => {});
    await googleDriveOAuth.close().catch(() => {});
    await dbCtx.close().catch(() => {});
    throw err;
  }

  const closeFrontend = async (): Promise<void> => {
    const server = viteServer;
    viteServer = null;
    await server?.close();
  };
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    guestRuntime.close();
    hostSetupService.closeAllSessions();
    await googleDriveOAuth.close().catch(() => {});
    await closeFrontend().catch(() => {});
    await dbCtx.close();
  };

  return {
    app,
    modalityParser: defaultModalityParser,
    dbCtx,
    blobStorage,
    modelRouter,
    skillRegistry,
    sidekickOrchestrator,
    eventBus,
    mode: resolvedMode,
    instanceId,
    dataDirHash,
    frontendEnabled,
    paths: { baseDataDir, pgDataDir, blobsDir, secretKeyPath, scratchDir },
    closeFrontend,
    close,
  };
}
