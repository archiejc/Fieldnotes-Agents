import { and, eq, inArray } from 'drizzle-orm';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import {
  MAX_PROJECT_BACKUP_BYTES, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
  type ActivateProjectResponse, type BootstrapResponse, type CreateProjectResponse, type DataSlice, type DeleteProjectResponse,
  type HealthResponse, type ImportProjectMode, type ImportProjectResponse, type ListProjectsResponse, type ProjectExportBundle,
  type SeedCase04Response, type StudioState, type UpdateProjectVisibilityResponse, type WorkspaceResponse,
} from '../../src/domain/apiTypes';
import { case04TemplateId } from '../../src/domain/case04Ids';
import type { CloudAuthRequest } from '../auth/cloudAuth';
import { schema, type AppDatabase, type DatabaseContext } from '../db/client';
import { seedCase04 } from '../db/seedCase04';
import {
  activateProject, createBlankProject, deleteProject, exportProjectBundle, getActiveProjectId, hydrateWorkspaceState,
  importProjectBundle, invalidateActiveProjectIdCache, listProjects, ProjectBundleValidationError, ProjectNotFoundError, updateProjectVisibility,
} from '../db/workspaceHydrator';
import type { ImportPayloadByteRanges } from '../parsers/jsonRawRangeScanner';
import { getParserAcceleratorHealthSummary } from '../parsers/ppStructureV3Parser';
import type { ManageableModelRouter } from '../providers/modelRouter';
import type { BlobStorageAdapter } from '../storage/blobStorage';

export class HttpRequestError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly fieldPath?: string;
  constructor(statusCode: number, code: string, message: string, fieldPath?: string) {
    super(message);
    this.name = 'HttpRequestError';
    this.statusCode = statusCode;
    this.code = code;
    if (fieldPath !== undefined) this.fieldPath = fieldPath;
  }
}

export const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void Promise.resolve(fn(req, res, next)).catch(next); };

export function sanitizeDownloadFilename(raw: string, fallback: string): string {
  const collapsed = raw.slice(0, 240).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').slice(0, 80);
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed.charCodeAt(start) === 45) start += 1;
  while (end > start && collapsed.charCodeAt(end - 1) === 45) end -= 1;
  return collapsed.slice(start, end) || fallback;
}

const CASE04_SEED_SLICE_ID_RE = /^SLC-(?:0[1-9]|1[0-4])$/;
const CASE04_SEED_SOURCE_ID_RE = /^SRC-0[1-7]$/;
const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const isCase04SeedSlice = (ws: Pick<StudioState, 'isCase04Seed'>, slice: DataSlice): boolean =>
  Boolean(ws.isCase04Seed) && CASE04_SEED_SLICE_ID_RE.test(case04TemplateId(slice.id)) && CASE04_SEED_SOURCE_ID_RE.test(case04TemplateId(slice.sourceId));

interface AnchorEnrichFields {
  anchorKind: DataSlice['anchorKind'];
  pageNo: number | null;
  bbox: DataSlice['bbox'] | null;
  structuredPayload: DataSlice['structuredPayload'] | null;
}

const applyAnchorEnrichment = (sl: DataSlice, anchor: AnchorEnrichFields | undefined): DataSlice => {
  if (!anchor) return sl;
  const hasStructured = anchor.structuredPayload !== null && anchor.structuredPayload !== undefined && Object.keys(anchor.structuredPayload).length > 0;
  return {
    ...sl, anchorKind: anchor.anchorKind,
    ...(anchor.pageNo !== null && anchor.pageNo !== undefined ? { pageNo: anchor.pageNo } : {}),
    ...(anchor.bbox ? { bbox: anchor.bbox } : {}),
    ...(hasStructured ? { structuredPayload: anchor.structuredPayload } : {}),
  };
};

export async function enrichWorkspaceNonSeedSlices(db: AppDatabase, workspace: StudioState): Promise<StudioState> {
  if (!workspace.projectId || workspace.slices.length === 0) return workspace;
  const nonSeed = workspace.slices.filter((sl) => !isCase04SeedSlice(workspace, sl));
  const anchorIds = Array.from(new Set(nonSeed.map((sl) => sl.anchorId).filter(Boolean)));
  if (anchorIds.length === 0) return workspace;
  const rows = await db
    .select({ id: schema.sourceAnchors.id, anchorKind: schema.sourceAnchors.anchorKind, pageNo: schema.sourceAnchors.pageNo, bboxJson: schema.sourceAnchors.bboxJson, structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson })
    .from(schema.sourceAnchors)
    .where(and(eq(schema.sourceAnchors.projectId, workspace.projectId), inArray(schema.sourceAnchors.id, anchorIds)));
  if (rows.length === 0) return workspace;
  const map = new Map<string, AnchorEnrichFields>(rows.map((r) => [r.id, { anchorKind: r.anchorKind, pageNo: r.pageNo, bbox: r.bboxJson, structuredPayload: r.structuredPayloadJson }]));
  return { ...workspace, slices: workspace.slices.map((sl) => (isCase04SeedSlice(workspace, sl) ? sl : applyAnchorEnrichment(sl, map.get(sl.anchorId)))) };
}

export async function hydrateEnrichedWorkspace(db: AppDatabase, projectId: string): Promise<StudioState> {
  return enrichWorkspaceNonSeedSlices(db, await hydrateWorkspaceState(db, projectId));
}

export function enrichExportBundleNonSeedSlices(bundle: ProjectExportBundle): ProjectExportBundle {
  const seedFlag = { isCase04Seed: Boolean(bundle.project?.isCase04Seed ?? bundle.workspace?.isCase04Seed) };
  if (!bundle.slices.some((sl) => !isCase04SeedSlice(seedFlag, sl))) return bundle;
  const map = new Map(bundle.sourceAnchors.map((a) => [a.id, a]));
  const fn = (sl: DataSlice) => (isCase04SeedSlice(seedFlag, sl) ? sl : applyAnchorEnrichment(sl, map.get(sl.anchorId)));
  return {
    ...bundle, slices: bundle.slices.map(fn),
    ...(bundle.workspace ? { workspace: { ...bundle.workspace, slices: bundle.workspace.slices.map(fn) } } : {}),
    ...(bundle.workspaceSnapshot ? { workspaceSnapshot: { ...bundle.workspaceSnapshot, slices: bundle.workspaceSnapshot.slices.map(fn) } } : {}),
  };
}

async function resolveOrActivateExistingProjectId(db: AppDatabase): Promise<string | null> {
  for (let i = 0; i < 3; i++) {
    const active = await getActiveProjectId(db);
    if (active) return active;
    const existing = await listProjects(db);
    if (existing.length === 0) return null;
    try { return (await activateProject(db, existing[0]!.id)).activeProjectId; }
    catch (err) {
      if (err instanceof ProjectNotFoundError) {
        invalidateActiveProjectIdCache(db);
        continue;
      }
      throw err;
    }
  }
  return getActiveProjectId(db);
}

const send413 = (res: Response, limitBytes: number, actualBytes: number, message: string, extra: Record<string, unknown>) =>
  res.status(413).json({ errorCode: 'PAYLOAD_TOO_LARGE', code: 'PAYLOAD_TOO_LARGE', maxBytes: limitBytes, limitBytes, actualBytes, excessBytes: actualBytes - limitBytes, error: message, message, ...extra });

function checkImportByteLimits(req: Request, res: Response, bodyObj: Record<string, unknown>, wrapped: boolean, rawBundle: unknown): boolean {
  const { rawBodyByteLength, importPayloadRanges: ranges = null } = req as Request & { rawBodyByteLength?: number; importPayloadRanges?: ImportPayloadByteRanges | null };
  const requireValid = () => {
    if (typeof rawBodyByteLength === 'number') throw new HttpRequestError(400, 'BAD_REQUEST', 'Import request body must be a valid UTF-8 JSON object.');
  };
  if (wrapped) {
    let bundleBytes: number, envelopeBytes: number, totalBytes: number;
    if (ranges?.hasBundleWrapper) {
      ({ rawBundleBytes: bundleBytes, rawEnvelopeBytes: envelopeBytes, rawTotalBytes: totalBytes } = ranges);
    } else {
      requireValid();
      const s = rawBundle === null ? 'null' : rawBundle !== undefined ? JSON.stringify(rawBundle) : '';
      bundleBytes = typeof s === 'string' ? Buffer.byteLength(s, 'utf8') : 0;
      envelopeBytes = Math.max(0, Buffer.byteLength(JSON.stringify({ ...bodyObj, bundle: null }), 'utf8') - 4);
      totalBytes = bundleBytes + envelopeBytes;
    }
    if (bundleBytes > MAX_PROJECT_BACKUP_BYTES) {
      send413(res, MAX_PROJECT_BACKUP_BYTES, bundleBytes, `Backup bundle (${bundleBytes} bytes) exceeds the 50 MiB (${MAX_PROJECT_BACKUP_BYTES} bytes) limit by +${bundleBytes - MAX_PROJECT_BACKUP_BYTES} B.`, { limitMiB: 50 });
      return false;
    }
    if (envelopeBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
      send413(res, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES, envelopeBytes, `Import request outer envelope (${envelopeBytes} bytes) exceeds the 64 KiB (${PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES} bytes) outer envelope limit by +${envelopeBytes - PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES} B.`, { limitKiB: 64, actualEnvelopeBytes: envelopeBytes });
      return false;
    }
    if (totalBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
      send413(res, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES, totalBytes, `Request payload (${totalBytes} bytes) exceeds the 50 MiB + 64 KiB (${MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES} bytes) import envelope limit by +${totalBytes - MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES} B.`, { limitMiB: 50 });
      return false;
    }
    return true;
  }
  const bareBytes = ranges && !ranges.hasBundleWrapper
    ? ranges.rawBundleBytes
    : (() => {
      requireValid();
      const s = JSON.stringify(bodyObj);
      return typeof s === 'string' ? Buffer.byteLength(s, 'utf8') : 0;
    })();
  if (bareBytes > MAX_PROJECT_BACKUP_BYTES) {
    send413(res, MAX_PROJECT_BACKUP_BYTES, bareBytes, `Backup bundle (${bareBytes} bytes) exceeds the 50 MiB (${MAX_PROJECT_BACKUP_BYTES} bytes) limit by +${bareBytes - MAX_PROJECT_BACKUP_BYTES} B.`, { limitMiB: 50 });
    return false;
  }
  return true;
}

function parseImportEnvelopeOptions(bodyObj: Record<string, unknown>) {
  let mode: ImportProjectMode | undefined, targetProjectId: string | undefined, title: string | undefined, activate: boolean | undefined;
  if (bodyObj.mode !== undefined) {
    if (bodyObj.mode !== 'create_new' && bodyObj.mode !== 'overwrite_existing') throw new HttpRequestError(400, 'BAD_REQUEST', 'Import "mode" must be "create_new" or "overwrite_existing".');
    mode = bodyObj.mode;
  }
  for (const key of ['targetProjectId', 'title'] as const) {
    const val = bodyObj[key];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'string') throw new HttpRequestError(400, 'BAD_REQUEST', `Import "${key}" must be a string.`);
      if (key === 'targetProjectId') targetProjectId = val;
      else title = val;
    }
  }
  if (bodyObj.activate !== undefined) {
    if (typeof bodyObj.activate !== 'boolean') throw new HttpRequestError(400, 'BAD_REQUEST', 'Import "activate" must be a boolean.');
    activate = bodyObj.activate;
  }
  return { mode, targetProjectId, title, activate };
}

export interface ProjectsRouterDeps {
  dbCtx: DatabaseContext;
  blobStorage: BlobStorageAdapter;
  modelRouter: ManageableModelRouter;
  env?: Record<string, string | undefined>;
  instanceIdentity?: { instanceId: string; dataDirHash: string; frontendEnabled: boolean };
}

export function createProjectsRouter(deps: ProjectsRouterDeps): Router {
  const router = Router();
  const { dbCtx, blobStorage, modelRouter } = deps;
  const db = dbCtx.db;
  const getCloudUser = (req: Request) => (req as CloudAuthRequest).cloudUser ?? null;

  router.get('/health', asyncHandler(async (_req, res) => {
    const [activeProjectId, fastHealth] = await Promise.all([
      resolveOrActivateExistingProjectId(db),
      typeof modelRouter.getFastHealthConfiguredSummary === 'function'
        ? modelRouter.getFastHealthConfiguredSummary()
        : Promise.all([modelRouter.isSlotConfigured('fast_extract'), modelRouter.isSlotConfigured('deep_reasoning')])
            .then(([f, d]) => ({ fastConfigured: f, deepConfigured: d, modelConfigured: f && d })),
    ]);
    res.status(200).json({
      ok: true, app: 'fieldnotes', ...(deps.instanceIdentity ?? {}), pid: process.pid,
      storageMode: dbCtx.storageMode, blobMode: blobStorage.mode, activeProjectId,
      modelConfigured: fastHealth.modelConfigured, parserAccelerator: getParserAcceleratorHealthSummary(deps.env ?? process.env),
    } satisfies HealthResponse);
  }));

  router.get('/bootstrap', asyncHandler(async (req, res) => {
    const cloudUser = getCloudUser(req);
    if (cloudUser) {
      const [projects, modelStatus] = await Promise.all([listProjects(db, cloudUser), modelRouter.getOnboardingStatus()]);
      const active = projects.find((p) => p.isActive) ?? projects[0] ?? null;
      res.status(200).json({ projects, activeProjectId: active?.id ?? null, workspace: active ? await hydrateEnrichedWorkspace(db, active.id) : null, modelStatus } satisfies BootstrapResponse);
      return;
    }
    const activeProjectId = await resolveOrActivateExistingProjectId(db);
    if (!activeProjectId) {
      res.status(200).json({ projects: [], activeProjectId: null, workspace: null, modelStatus: await modelRouter.getOnboardingStatus() } satisfies BootstrapResponse);
      return;
    }
    const [projects, workspace, modelStatus] = await Promise.all([listProjects(db), hydrateEnrichedWorkspace(db, activeProjectId), modelRouter.getOnboardingStatus()]);
    res.status(200).json({ projects, activeProjectId, workspace, modelStatus } satisfies BootstrapResponse);
  }));

  router.get('/projects', asyncHandler(async (req, res) => {
    const cloudUser = getCloudUser(req);
    if (cloudUser) {
      const projects = await listProjects(db, cloudUser);
      res.status(200).json({ projects, activeProjectId: projects.find((p) => p.isActive)?.id ?? projects[0]?.id ?? null } satisfies ListProjectsResponse);
      return;
    }
    const activeProjectId = await resolveOrActivateExistingProjectId(db);
    res.status(200).json({ projects: activeProjectId ? await listProjects(db) : [], activeProjectId } satisfies ListProjectsResponse);
  }));

  router.post('/projects/seed-case04', asyncHandler(async (req, res) => {
    const cloudUser = getCloudUser(req);
    const seededRes = await seedCase04(db, {
      makeActive: true,
      ...(cloudUser ? { ownerUid: cloudUser.uid, ownerEmail: cloudUser.email, visibility: 'private' as const } : {}),
    });
    if (!seededRes.seeded) {
      await activateProject(db, seededRes.projectId, cloudUser?.uid ?? null);
    }
    const [projects, workspace] = await Promise.all([
      listProjects(db, cloudUser),
      hydrateEnrichedWorkspace(db, seededRes.projectId),
    ]);
    const project = projects.find((p) => p.id === seededRes.projectId);
    if (!project) throw new Error('Failed to load Case #04 summary after seeding.');
    res.status(200).json({
      seeded: seededRes.seeded,
      project,
      activeProjectId: seededRes.projectId,
      workspace,
    } satisfies SeedCase04Response);
  }));

  router.post('/projects', asyncHandler(async (req, res) => {
    const cloudUser = getCloudUser(req);
    if (req.body !== undefined && req.body !== null && !isPlainObj(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Request body must be a JSON object.');
    const bodyObj = (req.body ?? {}) as Record<string, unknown>;
    if (bodyObj.title !== undefined && typeof bodyObj.title !== 'string') throw new HttpRequestError(400, 'BAD_REQUEST', 'Project "title" must be a string.');
    if (bodyObj.description !== undefined && bodyObj.description !== null && typeof bodyObj.description !== 'string') throw new HttpRequestError(400, 'BAD_REQUEST', 'Project "description" must be a string.');
    const created = await createBlankProject(db, {
      title: typeof bodyObj.title === 'string' ? bodyObj.title : '',
      description: typeof bodyObj.description === 'string' ? bodyObj.description : undefined,
      ownerUid: cloudUser?.uid ?? null, ownerEmail: cloudUser?.email ?? null, visibility: bodyObj.visibility === 'team' ? 'team' : 'private',
    });
    res.status(201).json({ project: created.project, workspace: await enrichWorkspaceNonSeedSlices(db, created.workspace) } satisfies CreateProjectResponse);
  }));

  router.post('/projects/import', asyncHandler(async (req, res) => {
    const { rawBodyByteLength, importPayloadRanges = null } = req as Request & { rawBodyByteLength?: number; importPayloadRanges?: ImportPayloadByteRanges | null };
    if (typeof rawBodyByteLength === 'number' && importPayloadRanges === null) throw new HttpRequestError(400, 'BAD_REQUEST', 'Import request body must be a valid UTF-8 JSON object.');
    if (importPayloadRanges?.duplicateBundleKey === true) throw new HttpRequestError(400, 'BAD_REQUEST', 'Duplicate top-level "bundle" property is not allowed.');
    if (!isPlainObj(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Request body must be a JSON object.');
    const hasBundleWrapper = 'bundle' in req.body;
    const rawBundle = hasBundleWrapper ? req.body.bundle : req.body;
    if (!checkImportByteLimits(req, res, req.body, hasBundleWrapper, rawBundle)) return;

    let imported: ImportProjectResponse;
    try {
      const cloudUser = getCloudUser(req);
      imported = await importProjectBundle(db, rawBundle, { ...(hasBundleWrapper ? parseImportEnvelopeOptions(req.body) : {}), ownerUid: cloudUser?.uid ?? null, ownerEmail: cloudUser?.email ?? null, visibility: 'private' });
    } catch (err) {
      if (err instanceof ProjectBundleValidationError) throw new HttpRequestError(400, err.code, err.message, err.fieldPath);
      throw err;
    }
    const workspace = await enrichWorkspaceNonSeedSlices(db, imported.workspace);
    const missingBlobSources = imported.missingBlobSources ?? imported.summary.missingBlobSources ?? [];
    res.status(imported.summary.mode === 'overwrite_existing' ? 200 : 201).json({
      project: imported.project, workspace, summary: { ...imported.summary, missingBlobSources }, missingBlobSources,
    } satisfies ImportProjectResponse);
  }));

  router.patch('/projects/:projectId/visibility', asyncHandler(async (req, res) => {
    const nextVis = isPlainObj(req.body) ? req.body.visibility : undefined;
    if (nextVis !== 'private' && nextVis !== 'team') throw new HttpRequestError(400, 'BAD_REQUEST', 'visibility must be "private" or "team".');
    res.status(200).json({ project: await updateProjectVisibility(db, req.params.projectId, nextVis) } satisfies UpdateProjectVisibilityResponse);
  }));

  router.post('/projects/:projectId/activate', asyncHandler(async (req, res) => {
    const activated = await activateProject(db, req.params.projectId, getCloudUser(req)?.uid ?? null);
    res.status(200).json({ activeProjectId: activated.activeProjectId, workspace: await enrichWorkspaceNonSeedSlices(db, activated.workspace) } satisfies ActivateProjectResponse);
  }));

  router.delete('/projects/:projectId', asyncHandler(async (req, res) => {
    const cloudUser = getCloudUser(req);
    const deleted = await deleteProject(db, blobStorage, req.params.projectId);
    if (cloudUser) {
      const remaining = await listProjects(db, cloudUser);
      const next = remaining.find((p) => p.isActive) ?? remaining[0] ?? null;
      res.status(200).json({ ok: true, activeProjectId: next?.id ?? null, workspace: next ? await hydrateEnrichedWorkspace(db, next.id) : null } satisfies DeleteProjectResponse);
      return;
    }
    res.status(200).json({ ok: true, activeProjectId: deleted.activeProjectId, workspace: deleted.workspace ? await enrichWorkspaceNonSeedSlices(db, deleted.workspace) : null } satisfies DeleteProjectResponse);
  }));

  router.get('/projects/:projectId/workspace', asyncHandler(async (req, res) => {
    res.status(200).json({ workspace: await hydrateEnrichedWorkspace(db, req.params.projectId) } satisfies WorkspaceResponse);
  }));

  router.get('/projects/:projectId/export', asyncHandler(async (req, res) => {
    const bundle = enrichExportBundleNonSeedSlices(await exportProjectBundle(db, req.params.projectId));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeDownloadFilename(bundle.project.title || req.params.projectId, 'fieldnotes-project')}-backup.json"`);
    res.status(200).send(JSON.stringify(bundle));
  }));

  return router;
}
