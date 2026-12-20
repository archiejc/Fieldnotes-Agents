import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import path from 'node:path';
import express, {
  Router,
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { ViteDevServer } from 'vite';
import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  type CliHarnessId,
  type ModelNotConfiguredHttpError,
  type ParserServiceStatus,
} from '../src/domain/apiTypes';
import {
  createDatabase,
  isPgliteVirtualUri,
  type DatabaseContext,
} from './db/client';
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
import { applyEnrichedPathToEnv } from './providers/cliExecutableResolver';
import {
  createModelRouter,
  InvalidSlotBindingError,
  type ManageableModelRouter,
} from './providers/modelRouter';
import {
  inspectImportPayloadRawRanges,
  type ImportPayloadByteRanges,
} from './parsers/jsonRawRangeScanner';
import { createDefaultModalityParser, type ModalityParserAdapter } from './parsers/modalityParser';
import type { CliHarnessOptions } from './providers/cliHarnessRegistry';
import {
  getHostCliVisionCacheGeneration,
  getUnifiedParserServiceStatus,
} from './parsers/ppStructureV3Parser';
import { createArtifactsRouter } from './routes/artifacts';
import { createModelsRouter } from './routes/models';
import { createOntologyAndGraphRouter } from './routes/ontologyAndGraph';
import { createParsersRouter } from './routes/parsers';
import { createProjectsRouter, HttpRequestError } from './routes/projects';
import { createSidekickRouter } from './routes/sidekick';
import { createSourcesRouter } from './routes/sources';
import { createMultimodalSlicerSkill } from './skills/multimodal-slicer/handler';
import {
  createSkillRegistry,
  withAppModalityParser,
  type SkillRegistry,
} from './skills/registry';
import {
  createWorkspaceEventBus,
  type WorkspaceEventBus,
} from './events/workspaceBus';
import { createMcpRouter } from './routes/mcp';
import {
  createCloudAuthRouterAndMiddleware,
  type AuthenticatedCloudUser,
} from './auth/cloudAuth';
import {
  contentTypeForPdfjsAsset,
  resolvePdfjsDevAssetPath,
} from './pdfjsAssets';
export { resolvePdfjsDevAssetPath };
import { createHostSetupService } from './mcp/hostSetupService';
import {
  createGoogleDriveDesktopOAuthService,
  type GoogleDriveSecretProtector,
} from './googleDrive/desktopOAuth';
import { createGoogleDriveRouter } from './routes/googleDrive';
import { ModelNotConfiguredError, type ParserStatusProbeOptions } from './skills/types';
import {
  BlobDeletionError,
  BlobNotFoundError,
  BlobPathTraversalError,
  createBlobStorage,
  type BlobStorageAdapter,
} from './storage/blobStorage';
import { computeDataDirHash } from './instanceRegistry';
import { resolveDefaultRuntimeDataDir } from './listenOptions';
import { resolvePackageAssetPath, resolvePackageRoot } from './runtimePaths';

const REPO_ROOT = resolvePackageRoot(import.meta.url);

const prodBuildCache = new Map<string, Promise<string>>();

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|wasm|mp3|wav|ogg|m4a|mp4|webm|pdf)$/i;

// Vite replaces its default deny list when server.fs.deny is configured.
const VITE_FS_DENY = [
  '.env',
  '.env.*',
  '*.{crt,pem,key,p12,pfx,cer,der}',
  '.npmrc',
  '.yarnrc.yml',
  '**/.git/**',
];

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
  httpServer?: HttpServer;
  mode?: AppServeMode;
  distDir?: string;
  skillRegistry?: SkillRegistry;
  instanceId?: string;
  homeDir?: string;
  onOAuthFocusMainWindow?: () => void;
  googleDriveSecretProtector?: GoogleDriveSecretProtector;
  googleDriveFetchFn?: typeof fetch;
  /** Optional cloud auth verifier override for deterministic unit tests. */
  cloudAuthVerifyTokenOverride?: (
    token: string,
  ) => Promise<AuthenticatedCloudUser | null>;
}

export interface AppInstance {
  app: Express;
  /** The application's default modality parser (what the stock slicer parses PDFs with). */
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
  paths: {
    baseDataDir: string;
    pgDataDir: string;
    blobsDir: string;
    secretKeyPath: string;
    scratchDir: string;
  };
  closeFrontend(): Promise<void>;
  close(): Promise<void>;
}

function isNonTmpPath(dir: string | undefined): dir is string {
  if (!dir) return false;
  const trimmed = dir.trim();
  if (!trimmed) return false;
  return (
    trimmed !== '/tmp' &&
    !trimmed.startsWith('/tmp/') &&
    trimmed !== '/var/tmp' &&
    !trimmed.startsWith('/var/tmp/')
  );
}

function validatePostgresUrlOrThrow(rawDbUrl: string): void {
  if (!/^postgres(?:ql)?:\/\//i.test(rawDbUrl)) {
    throw new Error(
      `Invalid DATABASE_URL scheme: expected "postgres://" or "postgresql://", received "${sliceWellFormedUtf16(
        rawDbUrl,
        48,
      )}".`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawDbUrl);
  } catch {
    throw new Error('Malformed DATABASE_URL connection string.');
  }
  if (!parsed.hostname) {
    throw new Error('Invalid DATABASE_URL: missing PostgreSQL hostname.');
  }
}

function hasRawPathTraversal(rawPathname: string, decodedPathname: string): boolean {
  let decodedTwice = decodedPathname;
  try {
    decodedTwice = decodeURIComponent(decodedPathname);
  } catch {
    // Ignore secondary URIError if literal % appears in valid filename
  }

  for (const candidate of [rawPathname, decodedPathname, decodedTwice]) {
    if (
      candidate.includes('\0') ||
      /%00/i.test(candidate) ||
      candidate.includes('\\') ||
      /%5c/i.test(candidate) ||
      /%2e%2e/i.test(candidate) ||
      /(?:^|\/)\.\.(?:\/|$)/.test(candidate)
    ) {
      return true;
    }
  }
  return false;
}

export { containsNullByte, formatSafePrimitive };

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_JSON_NESTING = 64;

function validateJsonString(value: string): string {
  if (value.includes('\0')) {
    throw new HttpRequestError(
      400,
      'BAD_REQUEST',
      'Null bytes (\\u0000) are not allowed in JSON payloads.',
    );
  }
  const maybeUtf16 = value as string & {
    isWellFormed?: () => boolean;
    toWellFormed?: () => string;
  };
  if (typeof maybeUtf16.isWellFormed === 'function') {
    if (maybeUtf16.isWellFormed()) {
      return value;
    }
    if (typeof maybeUtf16.toWellFormed === 'function') {
      return maybeUtf16.toWellFormed();
    }
  }
  return sanitizeWellFormedUtf16(value);
}

export function sanitizeJsonWellFormedUtf16(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_NESTING) {
    throw new HttpRequestError(400, 'BAD_REQUEST', 'JSON payload is nested too deeply.');
  }
  if (typeof value === 'string') {
    return validateJsonString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonWellFormedUtf16(item, depth + 1));
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Buffer.isBuffer(value) &&
    !(value instanceof Uint8Array)
  ) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanKey = validateJsonString(k);
      if (FORBIDDEN_PROTO_KEYS.has(cleanKey)) {
        continue;
      }
      Object.defineProperty(out, cleanKey, {
        value: sanitizeJsonWellFormedUtf16(v, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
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
    const requestOrigin = new URL(`${req.protocol}://${req.get('host')}`).origin;
    return new URL(origin).origin === requestOrigin;
  } catch {
    return false;
  }
}

async function ensureProductionDistBuilt(outDir: string): Promise<string> {
  const indexHtmlPath = path.join(outDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    return outDir;
  }

  const existingBuild = prodBuildCache.get(outDir);
  if (existingBuild) {
    return existingBuild;
  }

  const buildPromise = (async () => {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const { build: viteBuild } = await import('vite');
    await viteBuild({
      root: REPO_ROOT,
      logLevel: 'silent',
      build: {
        outDir,
        emptyOutDir: true,
      },
    });
    return outDir;
  })();

  prodBuildCache.set(outDir, buildPromise);
  try {
    return await buildPromise;
  } catch (err) {
    prodBuildCache.delete(outDir);
    throw err;
  }
}

export async function createApp(
  options: CreateAppOptions = {},
): Promise<AppInstance> {
  const env = options.env ?? process.env;

  const explicitDataDirRaw =
    options.dataDir?.trim() ||
    env.FIELDNOTES_DATA_DIR?.trim() ||
    env.DATA_DIR?.trim() ||
    '';
  const hasExplicitDataDir = explicitDataDirRaw.length > 0;

  const baseDataDir = path.resolve(
    hasExplicitDataDir
      ? explicitDataDirRaw
      : resolveDefaultRuntimeDataDir(REPO_ROOT, env),
  );

  const rawPgDataDir =
    options.pgDataDir?.trim() || env.FIELDNOTES_PGDATA_DIR?.trim() || '';

  let pgDataDir: string;
  if (options.inMemory) {
    pgDataDir = 'memory://';
  } else if (rawPgDataDir && isPgliteVirtualUri(rawPgDataDir)) {
    pgDataDir = rawPgDataDir;
  } else if (rawPgDataDir) {
    if (path.isAbsolute(rawPgDataDir)) {
      pgDataDir = rawPgDataDir;
    } else if (hasExplicitDataDir) {
      pgDataDir = path.resolve(baseDataDir, rawPgDataDir);
    } else {
      pgDataDir = path.resolve(rawPgDataDir);
    }
  } else {
    pgDataDir = path.join(baseDataDir, 'pgdata');
  }

  const trimmedDbUrl = (options.databaseUrl ?? env.DATABASE_URL ?? '').trim();
  const useVirtualPg = Boolean(options.inMemory) || isPgliteVirtualUri(pgDataDir);
  if (!useVirtualPg && trimmedDbUrl.length > 0) {
    validatePostgresUrlOrThrow(trimmedDbUrl);
  }

  const blobsDir = path.resolve(
    options.blobsDir?.trim() ||
      env.FIELDNOTES_BLOBS_DIR?.trim() ||
      path.join(baseDataDir, 'blobs'),
  );

  const secretKeyPath = path.resolve(
    options.secretKeyPath?.trim() ||
      env.FIELDNOTES_SECRET_KEY_PATH?.trim() ||
      path.join(baseDataDir, '.secret.key'),
  );

  const safeEnvTmp = isNonTmpPath(env.TMPDIR) ? env.TMPDIR.trim() : undefined;
  const scratchDir = path.resolve(
    options.scratchDir?.trim() ||
      env.FIELDNOTES_SCRATCH_DIR?.trim() ||
      (safeEnvTmp
        ? path.join(safeEnvTmp, 'codex_cli')
        : path.join(baseDataDir, 'tmp', 'codex')),
  );

  const dbCtx = await createDatabase({
    dataDir: pgDataDir,
    inMemory: options.inMemory,
    databaseUrl: useVirtualPg ? '' : trimmedDbUrl,
  });

  let blobStorage: BlobStorageAdapter;
  let modelRouter: ManageableModelRouter;
  let viteServer: ViteDevServer | null = null;

  const managedCliBinDir = path.join(baseDataDir, 'cli-bin', 'node_modules', '.bin');
  const rawEnvPath = env.PATH !== undefined ? env.PATH : process.env.PATH;
  const cliAutoDetectEnabled =
    options.enableCliAutoDetect ?? options.enableEnvFallback ?? true;
  const enrichedRouterEnv =
    rawEnvPath === ''
      ? { ...env, PATH: managedCliBinDir }
      : applyEnrichedPathToEnv({
          ...env,
          PATH: rawEnvPath
            ? `${managedCliBinDir}${path.delimiter}${rawEnvPath}`
            : managedCliBinDir,
        });
  const routerEnv: Record<string, string | undefined> = {
    ...enrichedRouterEnv,
    ...(!cliAutoDetectEnabled && !env.FIELDNOTES_HOST_CLI_VISION
      ? { FIELDNOTES_HOST_CLI_VISION: 'disabled' }
      : {}),
  };
  // One CLI harness option set shared by the model router, the parser status probe
  // and the REAL default PDF parser, so every consumer sees the same tool set (managed
  // `cli-bin` PATH, explicit binary paths, scratch dir). Without it the actual PDF
  // parser would probe from `process.env` alone and could hand pages to another CLI
  // than the one the status endpoints announce.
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
  // hq#18: unified parser status probe. Callers that already know the live Sidekick CLI
  // (the model router alignment, `GET /api/models/status`) pass `preferredCliHarnessId`
  // (including an explicit `null`), the multimodal slot state and the harness statuses
  // of the same probe round. Otherwise (`GET /api/parsers/status`) the live CLI /
  // multimodal slot are resolved from the router (zero recursion into parser probing).
  const getParserStatus = async (
    opts?: ParserStatusProbeOptions,
  ): Promise<ParserServiceStatus> => {
    // Cache generation observed BEFORE any CLI list is gathered: a list gathered here
    // is only published into the host-vision cache while that generation is current.
    const generation = opts?.precomputedGeneration ?? getHostCliVisionCacheGeneration();
    let preferredCliHarnessId: CliHarnessId | null | undefined;
    let precomputedCliHarnesses = opts?.precomputedCliHarnesses;
    // hq#18 R3 P1-2: the REAL sampling moment of the CLI list. A list served from the
    // 15s model probe cache must never re-validate as a fresh vision probe round nor
    // renew the 10s vision cache lifetime.
    let precomputedCliHarnessesCheckedAtMs = opts?.precomputedCliHarnessesCheckedAtMs;
    let multimodal:
      | { configured: boolean; providerLabel: string | null; isRemote: boolean }
      | undefined =
      opts?.multimodalConfigured !== undefined
        ? {
            configured: opts.multimodalConfigured,
            providerLabel: opts.multimodalProviderLabel ?? null,
            isRemote: opts.multimodalIsRemote ?? false,
          }
        : undefined;

    // Resolve whatever the caller did not provide - concurrently, so the router's
    // single-flighted CLI probes are shared instead of repeated one after another.
    const pending: Array<Promise<void>> = [];
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'preferredCliHarnessId')) {
      preferredCliHarnessId = opts.preferredCliHarnessId;
    } else if (typeof modelRouter?.resolveActiveCliHarnessId === 'function') {
      pending.push(
        modelRouter
          .resolveActiveCliHarnessId()
          .then((v) => {
            preferredCliHarnessId = v;
          })
          .catch(() => {
            preferredCliHarnessId = null;
          }),
      );
    }
    if (
      !precomputedCliHarnesses &&
      cliAutoDetectEnabled &&
      typeof modelRouter?.getCliHarnessesStatus === 'function'
    ) {
      pending.push(
        (typeof modelRouter.getCliHarnessesStatusSnapshot === 'function'
          ? modelRouter.getCliHarnessesStatusSnapshot()
          : modelRouter
              .getCliHarnessesStatus()
              .then((harnesses) => ({ harnesses, checkedAtMs: Date.now() })))
          .then((snapshot) => {
            precomputedCliHarnesses = snapshot.harnesses;
            precomputedCliHarnessesCheckedAtMs = snapshot.checkedAtMs;
          })
          .catch(() => undefined),
      );
    }
    if (!multimodal && modelRouter) {
      pending.push(
        (typeof modelRouter.getMultimodalPlanContext === 'function'
          ? modelRouter.getMultimodalPlanContext()
          : modelRouter
              .isSlotConfigured('multimodal_ingest')
              .then((configured) => ({ configured, providerLabel: null, isRemote: false }))
        )
          .then((m) => {
            multimodal = m;
          })
          .catch(() => undefined),
      );
    }
    await Promise.all(pending);

    return getUnifiedParserServiceStatus(routerEnv, {
      cliHarnessOptions: parserCliHarnessOptions,
      preferredCliHarnessId,
      ...(multimodal
        ? {
            multimodalConfigured: multimodal.configured,
            multimodalProviderLabel: multimodal.providerLabel,
            multimodalIsRemote: multimodal.isRemote,
          }
        : {}),
      ...(precomputedCliHarnesses
        ? {
            precomputedCliHarnesses,
            precomputedGeneration: generation,
            ...(precomputedCliHarnessesCheckedAtMs !== undefined
              ? { precomputedCliHarnessesCheckedAtMs }
              : {}),
          }
        : {}),
    });
  };

  try {
    const seed = options.seedOnBoot === true ? await seedCase04IfEmpty(dbCtx.db) : null;

    if (dbCtx.storageMode === 'pglite') {
      // Requests share the embedded session. Prepare the switch without
      // changing project state, and warm hydration for the bounded new example.
      await dbCtx.execRaw('SELECT fn_switch_project_lens(NULL::text, NULL::text)');
      if (seed?.seeded) {
        await hydrateWorkspaceState(dbCtx.db, seed.projectId);
      } else {
        await dbCtx.execRaw('SELECT fn_hydrate_project_snapshot(NULL::text)');
      }
    }

    const rawS3Endpoint = env.S3_ENDPOINT?.trim() ?? '';
    const rawS3ForcePathStyle = env.S3_FORCE_PATH_STYLE?.trim();

    blobStorage =
      options.blobStorage ??
      createBlobStorage({
        dataDir: baseDataDir,
        blobsDir,
        s3Bucket: env.S3_BUCKET?.trim() ?? '',
        s3Endpoint: rawS3Endpoint,
        s3Region: env.S3_REGION?.trim() ?? '',
        s3ForcePathStyle:
          rawS3ForcePathStyle !== undefined && rawS3ForcePathStyle !== ''
            ? rawS3ForcePathStyle === 'true'
            : Boolean(rawS3Endpoint),
        accessKeyId: env.S3_ACCESS_KEY_ID?.trim() ?? '',
        secretAccessKey: env.S3_SECRET_ACCESS_KEY?.trim() ?? '',
        sessionToken: env.S3_SESSION_TOKEN?.trim() ?? '',
        keyPrefix: env.S3_KEY_PREFIX?.trim() || 'blobs/',
      });

    modelRouter = createModelRouter({
      db: dbCtx.db,
      secretKeyPath,
      masterKey: options.masterKey,
      codexPath: options.codexPath ?? env.FIELDNOTES_CODEX_PATH?.trim(),
      agyPath: options.agyPath ?? env.FIELDNOTES_AGY_PATH?.trim(),
      piPath: options.piPath ?? env.FIELDNOTES_PI_PATH?.trim(),
      claudePath: options.claudePath ?? env.FIELDNOTES_CLAUDE_PATH?.trim(),
      dshPath: options.dshPath ?? env.FIELDNOTES_DSH_PATH?.trim(),
      localFetchFn: options.localFetchFn,
      scratchDir,
      env: routerEnv,
      enableEnvFallback: options.enableEnvFallback,
      enableCliAutoDetect: options.enableCliAutoDetect,
      enableLocalEmbeddingFallback: options.enableLocalEmbeddingFallback,
      getParserStatus,
    });
  } catch (err) {
    await dbCtx.close().catch(() => {});
    throw err;
  }

  // The default PDF pipeline gets the SAME env / CLI paths as the status probes.
  // The parser env is the SAME effective env the status probes use (not `process.env`), so
  // `FIELDNOTES_PARSER_ACCELERATOR`, the global host-vision switch and the CLI search path
  // can never disagree between what is announced and what is executed.
  const defaultModalityParser = createDefaultModalityParser({
    ppStructure: {
      env: routerEnv,
      hostCliVisionOptions: { env: routerEnv, harnessOptions: parserCliHarnessOptions },
    },
  });
  // An externally supplied registry that still uses the stock slicer parses with the app
  // parser too (via the execution context); a caller-provided parser/module is kept as is.
  const skillRegistry = options.skillRegistry
    ? withAppModalityParser(options.skillRegistry, defaultModalityParser)
    : createSkillRegistry({
        'multimodal-slicer': createMultimodalSlicerSkill({ parser: defaultModalityParser }),
      });
  const sidekickOrchestrator = createSidekickOrchestrator({
    db: dbCtx.db,
    blobStorage,
    modelRouter,
    skillRegistry,
  });

  const resolvedMode: AppServeMode =
    options.enableFrontend === false
      ? 'api_only'
      : options.mode ??
        ((env.NODE_ENV ?? '').trim() === 'production'
          ? 'production'
          : 'development');
  const instanceId = options.instanceId?.trim() || crypto.randomUUID();
  const dataDirHash = computeDataDirHash(baseDataDir);
  const frontendEnabled = resolvedMode !== 'api_only';

  const app = express();
  app.disable('x-powered-by');

  // 1. The frontend and API share an origin. Native HTTP clients need no Origin header.
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    res.vary('Origin');
    res.vary('Sec-Fetch-Site');
    if (!allowsBrowserOrigin(req)) {
      next(
        new HttpRequestError(403, 'ORIGIN_NOT_ALLOWED', 'Cross-origin API requests are not allowed.'),
      );
      return;
    }
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Range, Accept, X-Requested-With',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Range, Accept-Ranges, Content-Length, Content-Disposition',
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // 2. Early raw URL encoding & path traversal guard (runs BEFORE Express path normalization)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const qIdx = req.originalUrl.indexOf('?');
    const rawPathname = qIdx >= 0 ? req.originalUrl.slice(0, qIdx) : req.originalUrl;

    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      res.status(400).json({
        errorCode: 'BAD_REQUEST',
        code: 'BAD_REQUEST',
        error: 'Malformed URL encoding.',
        message: 'Malformed URL encoding.',
      });
      return;
    }

    if (hasRawPathTraversal(rawPathname, decodedPathname)) {
      res.status(400).json({
        errorCode: 'BLOB_PATH_TRAVERSAL',
        code: 'BLOB_PATH_TRAVERSAL',
        error: 'Path traversal is not allowed.',
        message: 'Path traversal is not allowed.',
      });
      return;
    }

    next();
  });

  // 3. JSON parser for /api (50 MiB + 64 KiB envelope headroom import route before 10 MiB default) + 413 / malformed JSON handlers
  app.post(
    '/api/projects/import',
    express.json({
      limit: MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
      verify: (req, _res, buf, encoding) => {
        const importReq = req as Request & {
          rawBodyByteLength?: number;
          importPayloadRanges?: ImportPayloadByteRanges | null;
        };
        importReq.rawBodyByteLength = buf.byteLength;
        const normalizedEncoding = (encoding || 'utf-8').toLowerCase();
        // UTF-8 (including a single leading UTF-8 BOM) is scanned and counted in rawEnvelopeBytes / rawTotalBytes.
        importReq.importPayloadRanges =
          normalizedEncoding === 'utf-8' || normalizedEncoding === 'utf8'
            ? inspectImportPayloadRawRanges(buf)
            : null;
      },
    }),
  );
  app.use('/api', express.json({ limit: '10mb' }));
  app.use(
    '/api',
    (err: unknown, req: Request, res: Response, next: NextFunction) => {
      const errObj =
        typeof err === 'object' && err !== null
          ? (err as {
              type?: unknown;
              status?: unknown;
              statusCode?: unknown;
              limit?: unknown;
              length?: unknown;
              expected?: unknown;
              received?: unknown;
            })
          : null;
      if (
        errObj &&
        (errObj.type === 'entity.too.large' || errObj.status === 413 || errObj.statusCode === 413)
      ) {
        const limitBytes =
          typeof errObj.limit === 'number' && Number.isFinite(errObj.limit)
            ? errObj.limit
            : req.path === '/projects/import' || req.originalUrl.startsWith('/api/projects/import')
              ? MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES
              : 10 * 1024 * 1024;
        const rawContentLength = Number(req.headers['content-length']);
        const actualBytes = [
          errObj.length,
          errObj.expected,
          Number.isFinite(rawContentLength) && rawContentLength >= 0
            ? rawContentLength
            : undefined,
          errObj.received,
        ].find(
          (val): val is number =>
            typeof val === 'number' && Number.isFinite(val) && val >= 0,
        );
        const excessBytes =
          actualBytes !== undefined && Number.isFinite(actualBytes) && actualBytes > limitBytes
            ? actualBytes - limitBytes
            : undefined;
        const isEnvelopeLimit = limitBytes === MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES;
        const limitMiB =
          isEnvelopeLimit || limitBytes === MAX_PROJECT_BACKUP_BYTES
            ? 50
            : Math.round(limitBytes / (1024 * 1024));
        const limitLabel = isEnvelopeLimit ? '50 MiB + 64 KiB' : `${limitMiB} MiB`;
        const message =
          actualBytes !== undefined && excessBytes !== undefined
            ? isEnvelopeLimit
              ? `Request payload (${actualBytes} bytes) exceeds the ${limitLabel} (${limitBytes} bytes) import envelope limit by +${excessBytes} B.`
              : `Request payload (${actualBytes} bytes) exceeds the ${limitLabel} (${limitBytes} bytes) limit by +${excessBytes} B.`
            : isEnvelopeLimit
              ? `Request payload exceeds the ${limitLabel} (${limitBytes} bytes) import envelope limit.`
              : `Request payload exceeds the ${limitLabel} (${limitBytes} bytes) limit.`;
        res.status(413).json({
          errorCode: 'PAYLOAD_TOO_LARGE',
          code: 'PAYLOAD_TOO_LARGE',
          maxBytes: limitBytes,
          limitBytes,
          limitMiB,
          ...(actualBytes !== undefined ? { actualBytes, excessBytes } : {}),
          error: message,
          message,
        });
        return;
      }
      if (err instanceof SyntaxError && typeof err === 'object' && err !== null && 'body' in err) {
        res.status(400).json({
          errorCode: 'INVALID_JSON',
          code: 'INVALID_JSON',
          error: 'Malformed JSON request body.',
          message: 'Malformed JSON request body.',
        });
        return;
      }
      next(err);
    },
  );
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (req.body !== undefined) {
      req.body = sanitizeJsonWellFormedUtf16(req.body);
    }
    next();
  });

  // 4. Mount all /api routers + catch-all /api 404 JSON barrier + /api error handler
  const appPackageRoot = resolvePackageRoot(import.meta.url, routerEnv);
  const apiRouter = Router();
  apiRouter.use(
    createCloudAuthRouterAndMiddleware({
      db: dbCtx.db,
      env: routerEnv,
      packageRoot: appPackageRoot,
      ...(options.cloudAuthVerifyTokenOverride
        ? { verifyTokenOverride: options.cloudAuthVerifyTokenOverride }
        : {}),
    }),
  );
  apiRouter.use(
    createProjectsRouter({
      dbCtx,
      blobStorage,
      modelRouter,
      env: routerEnv,
      instanceIdentity: {
        instanceId,
        dataDirHash,
        frontendEnabled,
      },
    }),
  );
  apiRouter.use(
    createSourcesRouter({
      db: dbCtx.db,
      blobStorage,
      modelRouter,
      skillRegistry,
      env: routerEnv,
    }),
  );
  apiRouter.use(createModelsRouter({ modelRouter, getParserStatus }));
  apiRouter.use(createParsersRouter({ env: routerEnv, getStatus: getParserStatus }));
  apiRouter.use(
    createOntologyAndGraphRouter({
      db: dbCtx.db,
      blobStorage,
      modelRouter,
      skillRegistry,
    }),
  );
  apiRouter.use(createArtifactsRouter({ db: dbCtx.db }));
  const eventBus = createWorkspaceEventBus();
  const resolvedHomeDir =
    options.homeDir?.trim() || env.HOME?.trim() || undefined;
  const hostSetupService = createHostSetupService({
    repoRoot: appPackageRoot,
    baseDataDir,
    scratchDir,
    homeDir: resolvedHomeDir,
    env: routerEnv,
    modelRouter,
  });
  const googleDriveOAuth = createGoogleDriveDesktopOAuthService({
    baseDataDir,
    env: routerEnv,
    masterKey: options.masterKey,
    secretKeyPath,
    secretProtector: options.googleDriveSecretProtector,
    onOAuthFocusMainWindow: options.onOAuthFocusMainWindow,
    fetchFn: options.googleDriveFetchFn,
  });
  apiRouter.use(createSidekickRouter({ orchestrator: sidekickOrchestrator }));
  apiRouter.use(createGoogleDriveRouter({ oauthService: googleDriveOAuth }));
  apiRouter.use(
    createMcpRouter({
      db: dbCtx.db,
      eventBus,
      modelRouter,
      baseDataDir,
      scratchDir,
      homeDir: resolvedHomeDir,
      hostSetupService,
      env: routerEnv,
    }),
  );

  app.use('/api', apiRouter);

  app.use('/api', (req: Request, res: Response) => {
    const message = `API route not found: ${req.method} ${req.originalUrl}`;
    res.status(404).json({
      errorCode: 'NOT_FOUND',
      code: 'NOT_FOUND',
      error: message,
      message,
    });
  });

  app.use(
    '/api',
    (err: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) {
        next(err);
        return;
      }

      if (err instanceof ModelNotConfiguredError) {
        void modelRouter
          .getOnboardingStatus()
          .then((modelStatus) => {
            const payload: ModelNotConfiguredHttpError = {
              errorCode: 'MODEL_NOT_CONFIGURED',
              requiredSlot: err.slot,
              message: err.message,
              modelStatus,
            };
            res.status(428).json(payload);
          })
          .catch(next);
        return;
      }

      if (err instanceof HttpRequestError) {
        res.status(err.statusCode).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
          ...(err.fieldPath ? { fieldPath: err.fieldPath } : {}),
        });
        return;
      }

      if (err instanceof IncompatibleMediaTypeError) {
        res.status(err.statusCode).json({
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

      if (
        err instanceof ProjectNotFoundError ||
        err instanceof LensNotFoundError ||
        err instanceof SourceNotFoundError
      ) {
        res.status(err.statusCode).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
        return;
      }

      if (err instanceof BlobPathTraversalError) {
        res.status(400).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
        return;
      }

      if (err instanceof BlobNotFoundError || err instanceof BlobDeletionError) {
        res.status(err.statusCode).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
        return;
      }

      if (err instanceof InvalidSlotBindingError) {
        res.status(400).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
        return;
      }

      if (err instanceof SidekickValidationError) {
        res.status(err.statusCode).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
        return;
      }

      const rawStatus =
        typeof err === 'object' &&
        err !== null &&
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : typeof err === 'object' &&
              err !== null &&
              typeof (err as { status?: unknown }).status === 'number'
            ? (err as { status: number }).status
            : 500;
      const statusCode =
        rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
      const message = scrubSafeErrorMessage(
        err instanceof Error ? err.message : undefined,
        'Internal server error.',
      );

      res.status(statusCode).json({
        errorCode: statusCode === 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR',
        code: statusCode === 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR',
        error: message,
        message,
      });
    },
  );

  // 5. Unbundled Case #04 static assets (/src/assets/images/*) with strict 404 on missing files
  const repoSrcAssetsDir = resolvePackageAssetPath('src', 'assets');
  const distSrcAssetsDir = path.join(resolvePackageAssetPath('dist'), 'src', 'assets');
  const srcAssetsDir = fs.existsSync(repoSrcAssetsDir)
    ? repoSrcAssetsDir
    : distSrcAssetsDir;
  app.use(
    '/src/assets',
    express.static(srcAssetsDir, {
      fallthrough: false,
    }),
  );
  app.use(
    '/src/assets',
    (err: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const status =
        typeof err === 'object' &&
        err !== null &&
        (err as { status?: unknown }).status === 400
          ? 400
          : 404;
      res.status(status).json({
        errorCode: status === 400 ? 'BAD_REQUEST' : 'ASSET_NOT_FOUND',
        code: status === 400 ? 'BAD_REQUEST' : 'ASSET_NOT_FOUND',
        error: status === 400 ? 'Invalid asset path.' : 'Static asset not found.',
        message: status === 400 ? 'Invalid asset path.' : 'Static asset not found.',
      });
    },
  );

  // Lightweight favicon handler to prevent browser /favicon.ico 404 noise
  const FAVICON_SVG =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="8" fill="#2c5877"/><path d="M12 16L24 10L36 16L24 22Z" fill="#fbfaf7"/><path d="M12 24L24 30L36 24" fill="none" stroke="#e6e2d9" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 31L24 37L36 31" fill="none" stroke="#c5d5e0" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  app.get('/favicon.ico', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(FAVICON_SVG);
  });

  // 6. Frontend SPA serving (production static dist vs development Vite middlewareMode)
  try {
    if (resolvedMode === 'production') {
      const configuredDist = options.distDir
        ? path.resolve(options.distDir)
        : resolvePackageAssetPath('dist');

      let activeDistDir: string;
      if (fs.existsSync(path.join(configuredDist, 'index.html'))) {
        activeDistDir = configuredDist;
      } else {
        const fallbackProdDir = safeEnvTmp
          ? path.join(safeEnvTmp, 'fieldnotes_prod_dist')
          : path.join(baseDataDir, '.prod-dist');
        activeDistDir = await ensureProductionDistBuilt(fallbackProdDir);
      }

      app.use(
        express.static(activeDistDir, {
          index: false,
        }),
      );

      app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        if (
          req.path.startsWith('/assets/') ||
          STATIC_ASSET_EXT_RE.test(req.path)
        ) {
          res.status(404).json({
            errorCode: 'ASSET_NOT_FOUND',
            code: 'ASSET_NOT_FOUND',
            error: `Asset not found: ${req.path}`,
            message: `Asset not found: ${req.path}`,
          });
          return;
        }
        res.sendFile(path.join(activeDistDir, 'index.html'));
      });
    } else if (resolvedMode === 'development') {
      // hq#19: serve the same /pdfjs/* surface as production dist/pdfjs/
      // (worker + cmaps + standard_fonts) directly from node_modules/pdfjs-dist
      // BEFORE Vite middlewares take over. Strict whitelist, no traversal.
      const pdfjsDevRoot = resolvePackageAssetPath('node_modules', 'pdfjs-dist');
      app.use('/pdfjs', (req: Request, res: Response) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.status(405).json({
            errorCode: 'METHOD_NOT_ALLOWED',
            code: 'METHOD_NOT_ALLOWED',
            error: 'Only GET and HEAD are allowed for /pdfjs assets.',
            message: 'Only GET and HEAD are allowed for /pdfjs assets.',
          });
          return;
        }
        const rawUrlPath = (req.url ?? '/').split('?')[0] ?? '/';
        const assetPath = resolvePdfjsDevAssetPath(pdfjsDevRoot, rawUrlPath);
        if (!assetPath) {
          res.status(404).json({
            errorCode: 'PDFJS_ASSET_NOT_FOUND',
            code: 'PDFJS_ASSET_NOT_FOUND',
            error: 'pdf.js runtime asset not found.',
            message: 'pdf.js runtime asset not found.',
          });
          return;
        }
        res.setHeader('Content-Type', contentTypeForPdfjsAsset(path.basename(assetPath)));
        res.setHeader('Cache-Control', 'public, max-age=86400');
        if (req.method === 'HEAD') {
          res.status(200).end();
          return;
        }
        res.sendFile(assetPath);
      });
      const { createServer: createViteServer, normalizePath } = await import('vite');
      const disableHmr = env.DISABLE_HMR === 'true' || !options.httpServer;
      const privateDirectories = [baseDataDir, blobsDir, scratchDir];
      if (!isPgliteVirtualUri(pgDataDir)) privateDirectories.push(pgDataDir);
      const privatePatterns = privateDirectories.map((dir) => `${normalizePath(dir)}/**`);
      viteServer = await createViteServer({
        root: REPO_ROOT,
        appType: 'spa',
        ...(env.VITE_DISABLE_DEPS_OPTIMIZER === 'true'
          ? { optimizeDeps: { noDiscovery: true, include: [] } }
          : {}),
        server: {
          middlewareMode: true,
          fs: {
            deny: [
              ...VITE_FS_DENY,
              ...privatePatterns,
              normalizePath(secretKeyPath),
            ],
          },
          hmr: disableHmr ? false : undefined,
          // Vite's dev client opens a socket even when hot updates are disabled.
          ws: options.httpServer ? { server: options.httpServer } : false,
          watch: disableHmr
            ? null
            : { ignored: ['**/.fieldnotes-data/**', '**/.agents/**', ...privatePatterns] },
        },
      });
      app.use(viteServer.middlewares);
    }
  } catch (err) {
    if (viteServer) {
      await viteServer.close().catch(() => {});
    }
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
    paths: {
      baseDataDir,
      pgDataDir,
      blobsDir,
      secretKeyPath,
      scratchDir,
    },
    closeFrontend,
    close,
  };
}
