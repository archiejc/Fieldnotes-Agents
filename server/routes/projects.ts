import { and, eq, inArray } from 'drizzle-orm';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
  type ActivateProjectResponse,
  type BootstrapResponse,
  type CreateProjectResponse,
  type DataSlice,
  type DeleteProjectResponse,
  type HealthResponse,
  type ImportProjectMode,
  type ImportProjectResponse,
  type ListProjectsResponse,
  type ProjectExportBundle,
  type SeedCase04Response,
  type StudioState,
  type UpdateProjectVisibilityResponse,
  type WorkspaceResponse,
} from '../../src/domain/apiTypes';
import { case04TemplateId } from '../../src/domain/case04Ids';
import type { CloudAuthRequest } from '../auth/cloudAuth';
import { schema, type AppDatabase, type DatabaseContext } from '../db/client';
import { CASE_04_PROJECT_ID, seedCase04 } from '../db/seedCase04';
import {
  activateProject,
  createBlankProject,
  deleteProject,
  exportProjectBundle,
  getActiveProjectId,
  hydrateWorkspaceState,
  importProjectBundle,
  invalidateActiveProjectIdCache,
  listProjects,
  ProjectBundleValidationError,
  ProjectNotFoundError,
  updateProjectVisibility,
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
    if (fieldPath !== undefined) {
      this.fieldPath = fieldPath;
    }
  }
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function sanitizeDownloadFilename(raw: string, fallback: string): string {
  const collapsed = raw
    .slice(0, 240)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80);
  let start = 0;
  while (start < collapsed.length && collapsed.charCodeAt(start) === 45) {
    start += 1;
  }
  let end = collapsed.length;
  while (end > start && collapsed.charCodeAt(end - 1) === 45) {
    end -= 1;
  }
  return collapsed.slice(start, end) || fallback;
}

const CASE04_SEED_SLICE_ID_RE = /^SLC-(?:0[1-9]|1[0-4])$/;
const CASE04_SEED_SOURCE_ID_RE = /^SRC-0[1-7]$/;

export function isCase04SeedSlice(
  workspaceOrProject: Pick<StudioState, 'isCase04Seed'>,
  slice: DataSlice,
): boolean {
  return (
    Boolean(workspaceOrProject.isCase04Seed) &&
    CASE04_SEED_SLICE_ID_RE.test(case04TemplateId(slice.id)) &&
    CASE04_SEED_SOURCE_ID_RE.test(case04TemplateId(slice.sourceId))
  );
}

/**
 * Enriches non-Case-04 uploaded/note slices with granular `anchorKind`, `pageNo`,
 * and `structuredPayload` from `source_anchors` while leaving Case #04 seed slices
 * (`SLC-01..14`) 100% untouched for exact baseline parity and `<10ms` lens switches.
 */
export async function enrichWorkspaceNonSeedSlices(
  db: AppDatabase,
  workspace: StudioState,
): Promise<StudioState> {
  if (workspace.slices.length === 0) {
    return workspace;
  }

  const nonSeedSlices = workspace.slices.filter(
    (sl) => !isCase04SeedSlice(workspace, sl),
  );
  if (nonSeedSlices.length === 0) {
    return workspace;
  }

  const projectId = workspace.projectId;
  if (!projectId) {
    return workspace;
  }

  const anchorIds = Array.from(
    new Set(nonSeedSlices.map((sl) => sl.anchorId).filter(Boolean)),
  );
  if (anchorIds.length === 0) {
    return workspace;
  }

  const anchorRows = await db
    .select({
      id: schema.sourceAnchors.id,
      anchorKind: schema.sourceAnchors.anchorKind,
      pageNo: schema.sourceAnchors.pageNo,
      bboxJson: schema.sourceAnchors.bboxJson,
      structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson,
    })
    .from(schema.sourceAnchors)
    .where(
      and(
        eq(schema.sourceAnchors.projectId, projectId),
        inArray(schema.sourceAnchors.id, anchorIds),
      ),
    );

  if (anchorRows.length === 0) {
    return workspace;
  }

  const anchorMap = new Map(anchorRows.map((row) => [row.id, row]));

  const enrichedSlices: DataSlice[] = workspace.slices.map((sl) => {
    if (isCase04SeedSlice(workspace, sl)) {
      return sl;
    }
    const anchor = anchorMap.get(sl.anchorId);
    if (!anchor) {
      return sl;
    }
    const hasStructured =
      anchor.structuredPayloadJson !== null &&
      anchor.structuredPayloadJson !== undefined &&
      Object.keys(anchor.structuredPayloadJson).length > 0;

    return {
      ...sl,
      anchorKind: anchor.anchorKind,
      ...(anchor.pageNo !== null && anchor.pageNo !== undefined
        ? { pageNo: anchor.pageNo }
        : {}),
      ...(anchor.bboxJson ? { bbox: anchor.bboxJson } : {}),
      ...(hasStructured ? { structuredPayload: anchor.structuredPayloadJson } : {}),
    };
  });

  return {
    ...workspace,
    slices: enrichedSlices,
  };
}

export async function hydrateEnrichedWorkspace(
  db: AppDatabase,
  projectId: string,
): Promise<StudioState> {
  const raw = await hydrateWorkspaceState(db, projectId);
  return enrichWorkspaceNonSeedSlices(db, raw);
}

export function enrichExportBundleNonSeedSlices(
  bundle: ProjectExportBundle,
): ProjectExportBundle {
  if (bundle.slices.length === 0) {
    return bundle;
  }

  const seedFlag = {
    isCase04Seed: Boolean(bundle.project?.isCase04Seed ?? bundle.workspace?.isCase04Seed),
  };

  const nonSeedExist = bundle.slices.some(
    (sl) => !isCase04SeedSlice(seedFlag, sl),
  );
  if (!nonSeedExist) {
    return bundle;
  }

  const anchorMap = new Map(bundle.sourceAnchors.map((a) => [a.id, a]));
  const mapSlice = (sl: DataSlice): DataSlice => {
    if (isCase04SeedSlice(seedFlag, sl)) {
      return sl;
    }
    const anchor = anchorMap.get(sl.anchorId);
    if (!anchor) {
      return sl;
    }
    const hasStructured =
      anchor.structuredPayload !== null &&
      anchor.structuredPayload !== undefined &&
      Object.keys(anchor.structuredPayload).length > 0;
    return {
      ...sl,
      anchorKind: anchor.anchorKind,
      ...(anchor.pageNo !== null && anchor.pageNo !== undefined
        ? { pageNo: anchor.pageNo }
        : {}),
      ...(anchor.bbox ? { bbox: anchor.bbox } : {}),
      ...(hasStructured ? { structuredPayload: anchor.structuredPayload } : {}),
    };
  };

  const enrichedSlices = bundle.slices.map(mapSlice);

  return {
    ...bundle,
    slices: enrichedSlices,
    ...(bundle.workspace
      ? {
          workspace: {
            ...bundle.workspace,
            slices: bundle.workspace.slices.map(mapSlice),
          },
        }
      : {}),
    ...(bundle.workspaceSnapshot
      ? {
          workspaceSnapshot: {
            ...bundle.workspaceSnapshot,
            slices: bundle.workspaceSnapshot.slices.map(mapSlice),
          },
        }
      : {}),
  };
}

async function resolveOrActivateExistingProjectId(
  db: AppDatabase,
): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const currentActive = await getActiveProjectId(db);
    if (currentActive) {
      return currentActive;
    }
    const existing = await listProjects(db);
    if (existing.length === 0) {
      return null;
    }
    try {
      const activated = await activateProject(db, existing[0]!.id);
      return activated.activeProjectId;
    } catch (err) {
      if (err instanceof ProjectNotFoundError) {
        invalidateActiveProjectIdCache(db);
        continue;
      }
      throw err;
    }
  }
  return getActiveProjectId(db);
}

export interface ProjectsRouterDeps {
  dbCtx: DatabaseContext;
  blobStorage: BlobStorageAdapter;
  modelRouter: ManageableModelRouter;
  env?: Record<string, string | undefined>;
  instanceIdentity?: {
    instanceId: string;
    dataDirHash: string;
    frontendEnabled: boolean;
  };
}

export function createProjectsRouter(deps: ProjectsRouterDeps): Router {
  const router = Router();
  const { dbCtx, blobStorage, modelRouter } = deps;
  const db = dbCtx.db;

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const [activeProjectId, fastHealth] = await Promise.all([
        resolveOrActivateExistingProjectId(db),
        typeof modelRouter.getFastHealthConfiguredSummary === 'function'
          ? modelRouter.getFastHealthConfiguredSummary()
          : Promise.all([
              modelRouter.isSlotConfigured('fast_extract'),
              modelRouter.isSlotConfigured('deep_reasoning'),
            ]).then(([fastConfigured, deepConfigured]) => ({
              fastConfigured,
              deepConfigured,
              modelConfigured: fastConfigured && deepConfigured,
            })),
      ]);
      const payload: HealthResponse = {
        ok: true,
        app: 'fieldnotes',
        ...(deps.instanceIdentity
          ? {
              instanceId: deps.instanceIdentity.instanceId,
              dataDirHash: deps.instanceIdentity.dataDirHash,
              frontendEnabled: deps.instanceIdentity.frontendEnabled,
            }
          : {}),
        pid: process.pid,
        storageMode: dbCtx.storageMode,
        blobMode: blobStorage.mode,
        activeProjectId,
        modelConfigured: fastHealth.modelConfigured,
        parserAccelerator: getParserAcceleratorHealthSummary(
          deps.env ?? process.env,
        ),
      };
      res.status(200).json(payload);
    }),
  );

  router.get(
    '/bootstrap',
    asyncHandler(async (req, res) => {
      const cloudUser = (req as CloudAuthRequest).cloudUser ?? null;
      if (cloudUser) {
        const [projects, modelStatus] = await Promise.all([
          listProjects(db, cloudUser),
          modelRouter.getOnboardingStatus(),
        ]);
        const activeProject = projects.find((p) => p.isActive) ?? projects[0] ?? null;
        const workspace = activeProject
          ? await hydrateEnrichedWorkspace(db, activeProject.id)
          : null;
        const payload: BootstrapResponse = {
          projects,
          activeProjectId: activeProject?.id ?? null,
          workspace,
          modelStatus,
        };
        res.status(200).json(payload);
        return;
      }

      const activeProjectId = await resolveOrActivateExistingProjectId(db);
      if (!activeProjectId) {
        const modelStatus = await modelRouter.getOnboardingStatus();
        const payload: BootstrapResponse = {
          projects: [],
          activeProjectId: null,
          workspace: null,
          modelStatus,
        };
        res.status(200).json(payload);
        return;
      }

      const [projects, workspace, modelStatus] = await Promise.all([
        listProjects(db),
        hydrateEnrichedWorkspace(db, activeProjectId),
        modelRouter.getOnboardingStatus(),
      ]);
      const payload: BootstrapResponse = {
        projects,
        activeProjectId,
        workspace,
        modelStatus,
      };
      res.status(200).json(payload);
    }),
  );

  router.get(
    '/projects',
    asyncHandler(async (req, res) => {
      const cloudUser = (req as CloudAuthRequest).cloudUser ?? null;
      if (cloudUser) {
        const projects = await listProjects(db, cloudUser);
        const activeProjectId =
          projects.find((p) => p.isActive)?.id ?? projects[0]?.id ?? null;
        const payload: ListProjectsResponse = {
          projects,
          activeProjectId,
        };
        res.status(200).json(payload);
        return;
      }

      const activeProjectId = await resolveOrActivateExistingProjectId(db);
      const projects = activeProjectId ? await listProjects(db) : [];
      const payload: ListProjectsResponse = {
        projects,
        activeProjectId,
      };
      res.status(200).json(payload);
    }),
  );

  router.post(
    '/projects/seed-case04',
    asyncHandler(async (req, res) => {
      const cloudUser = (req as CloudAuthRequest).cloudUser ?? null;
      const seededRes = await seedCase04(db, { makeActive: true });
      if (cloudUser && seededRes.seeded) {
        await db
          .update(schema.projects)
          .set({
            ownerUid: cloudUser.uid,
            ownerEmail: cloudUser.email,
            visibility: 'private',
          })
          .where(eq(schema.projects.id, CASE_04_PROJECT_ID));
      }
      await activateProject(db, CASE_04_PROJECT_ID);
      const [projects, workspace] = await Promise.all([
        listProjects(db, cloudUser),
        hydrateEnrichedWorkspace(db, CASE_04_PROJECT_ID),
      ]);
      const project = projects.find((p) => p.id === CASE_04_PROJECT_ID);
      if (!project) {
        throw new Error('Failed to load Case #04 summary after seeding.');
      }
      const payload: SeedCase04Response = {
        seeded: seededRes.seeded,
        project,
        activeProjectId: CASE_04_PROJECT_ID,
        workspace,
      };
      res.status(200).json(payload);
    }),
  );

  router.post(
    '/projects',
    asyncHandler(async (req, res) => {
      const cloudUser = (req as CloudAuthRequest).cloudUser ?? null;
      const rawBody: unknown = req.body;
      if (
        rawBody !== undefined &&
        rawBody !== null &&
        (typeof rawBody !== 'object' || Array.isArray(rawBody))
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Request body must be a JSON object.',
        );
      }
      const bodyObj = (rawBody ?? {}) as Record<string, unknown>;
      if (bodyObj.title !== undefined && typeof bodyObj.title !== 'string') {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Project "title" must be a string.',
        );
      }
      if (
        bodyObj.description !== undefined &&
        bodyObj.description !== null &&
        typeof bodyObj.description !== 'string'
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Project "description" must be a string.',
        );
      }
      const requestedVisibility =
        bodyObj.visibility === 'team' ? 'team' : 'private';

      const created = await createBlankProject(db, {
        title: typeof bodyObj.title === 'string' ? bodyObj.title : '',
        description:
          typeof bodyObj.description === 'string' ? bodyObj.description : undefined,
        ownerUid: cloudUser?.uid ?? null,
        ownerEmail: cloudUser?.email ?? null,
        visibility: requestedVisibility,
      });
      const workspace = await enrichWorkspaceNonSeedSlices(db, created.workspace);
      const payload: CreateProjectResponse = {
        project: created.project,
        workspace,
      };
      res.status(201).json(payload);
    }),
  );

  router.post(
    '/projects/import',
    asyncHandler(async (req, res) => {
      const importReq = req as Request & {
        rawBodyByteLength?: number;
        importPayloadRanges?: ImportPayloadByteRanges | null;
      };
      const importPayloadRanges = importReq.importPayloadRanges ?? null;
      const rawBodyByteLength = importReq.rawBodyByteLength;

      if (typeof rawBodyByteLength === 'number' && importPayloadRanges === null) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Import request body must be a valid UTF-8 JSON object.',
        );
      }

      if (importPayloadRanges?.duplicateBundleKey === true) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Duplicate top-level "bundle" property is not allowed.',
        );
      }

      const rawBody: unknown = req.body;
      if (
        rawBody === undefined ||
        rawBody === null ||
        typeof rawBody !== 'object' ||
        Array.isArray(rawBody)
      ) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Request body must be a JSON object.',
        );
      }
      const bodyObj = rawBody as Record<string, unknown>;
      const hasBundleWrapper = 'bundle' in bodyObj;
      const rawBundle = hasBundleWrapper ? bodyObj.bundle : bodyObj;

      if (hasBundleWrapper) {
        let bundleBytes: number;
        let envelopeBytes: number;
        let totalBytes: number;

        if (importPayloadRanges?.hasBundleWrapper) {
          bundleBytes = importPayloadRanges.rawBundleBytes;
          envelopeBytes = importPayloadRanges.rawEnvelopeBytes;
          totalBytes = importPayloadRanges.rawTotalBytes;
        } else {
          if (typeof rawBodyByteLength === 'number') {
            throw new HttpRequestError(
              400,
              'BAD_REQUEST',
              'Import request body must be a valid UTF-8 JSON object.',
            );
          }
          let fallbackBundleBytes = 0;
          if (rawBundle === null) {
            fallbackBundleBytes = 4;
          } else if (rawBundle !== undefined) {
            const serializedBundle = JSON.stringify(rawBundle);
            fallbackBundleBytes =
              typeof serializedBundle === 'string'
                ? Buffer.byteLength(serializedBundle, 'utf8')
                : 0;
          }
          const rawDiffEnvelopeBytes = 0;
          const serializedEnvelopeBytes = Math.max(
            0,
            Buffer.byteLength(JSON.stringify({ ...bodyObj, bundle: null }), 'utf8') - 4,
          );
          const fallbackEnvelopeBytes = Math.max(
            rawDiffEnvelopeBytes,
            serializedEnvelopeBytes,
          );

          bundleBytes = fallbackBundleBytes;
          envelopeBytes = fallbackEnvelopeBytes;
          totalBytes = bundleBytes + envelopeBytes;
        }

        if (bundleBytes > MAX_PROJECT_BACKUP_BYTES) {
          const excessBytes = bundleBytes - MAX_PROJECT_BACKUP_BYTES;
          const message = `Backup bundle (${bundleBytes} bytes) exceeds the 50 MiB (${MAX_PROJECT_BACKUP_BYTES} bytes) limit by +${excessBytes} B.`;
          res.status(413).json({
            errorCode: 'PAYLOAD_TOO_LARGE',
            code: 'PAYLOAD_TOO_LARGE',
            maxBytes: MAX_PROJECT_BACKUP_BYTES,
            limitBytes: MAX_PROJECT_BACKUP_BYTES,
            limitMiB: 50,
            actualBytes: bundleBytes,
            excessBytes,
            error: message,
            message,
          });
          return;
        }

        if (envelopeBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES) {
          const excessBytes =
            envelopeBytes - PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES;
          const message = `Import request outer envelope (${envelopeBytes} bytes) exceeds the 64 KiB (${PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES} bytes) outer envelope limit by +${excessBytes} B.`;
          res.status(413).json({
            errorCode: 'PAYLOAD_TOO_LARGE',
            code: 'PAYLOAD_TOO_LARGE',
            maxBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
            limitBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
            limitKiB: 64,
            actualBytes: envelopeBytes,
            actualEnvelopeBytes: envelopeBytes,
            excessBytes,
            error: message,
            message,
          });
          return;
        }

        if (totalBytes > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES) {
          const excessBytes = totalBytes - MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES;
          const message = `Request payload (${totalBytes} bytes) exceeds the 50 MiB + 64 KiB (${MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES} bytes) import envelope limit by +${excessBytes} B.`;
          res.status(413).json({
            errorCode: 'PAYLOAD_TOO_LARGE',
            code: 'PAYLOAD_TOO_LARGE',
            maxBytes: MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
            limitBytes: MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
            limitMiB: 50,
            actualBytes: totalBytes,
            excessBytes,
            error: message,
            message,
          });
          return;
        }
      } else {
        let bareBytes: number;
        if (importPayloadRanges && !importPayloadRanges.hasBundleWrapper) {
          bareBytes = importPayloadRanges.rawBundleBytes;
        } else {
          if (typeof rawBodyByteLength === 'number') {
            throw new HttpRequestError(
              400,
              'BAD_REQUEST',
              'Import request body must be a valid UTF-8 JSON object.',
            );
          }
          const serializedBody = JSON.stringify(bodyObj);
          const serializedBytes =
            typeof serializedBody === 'string'
              ? Buffer.byteLength(serializedBody, 'utf8')
              : 0;
          bareBytes = serializedBytes;
        }

        if (bareBytes > MAX_PROJECT_BACKUP_BYTES) {
          const excessBytes = bareBytes - MAX_PROJECT_BACKUP_BYTES;
          const message = `Backup bundle (${bareBytes} bytes) exceeds the 50 MiB (${MAX_PROJECT_BACKUP_BYTES} bytes) limit by +${excessBytes} B.`;
          res.status(413).json({
            errorCode: 'PAYLOAD_TOO_LARGE',
            code: 'PAYLOAD_TOO_LARGE',
            maxBytes: MAX_PROJECT_BACKUP_BYTES,
            limitBytes: MAX_PROJECT_BACKUP_BYTES,
            limitMiB: 50,
            actualBytes: bareBytes,
            excessBytes,
            error: message,
            message,
          });
          return;
        }
      }

      let mode: ImportProjectMode | undefined;
      let targetProjectId: string | undefined;
      let title: string | undefined;
      let activate: boolean | undefined;

      if (hasBundleWrapper) {
        if (bodyObj.mode !== undefined) {
          if (bodyObj.mode !== 'create_new' && bodyObj.mode !== 'overwrite_existing') {
            throw new HttpRequestError(
              400,
              'BAD_REQUEST',
              'Import "mode" must be "create_new" or "overwrite_existing".',
            );
          }
          mode = bodyObj.mode;
        }
        if (bodyObj.targetProjectId !== undefined && bodyObj.targetProjectId !== null) {
          if (typeof bodyObj.targetProjectId !== 'string') {
            throw new HttpRequestError(
              400,
              'BAD_REQUEST',
              'Import "targetProjectId" must be a string.',
            );
          }
          targetProjectId = bodyObj.targetProjectId;
        }
        if (bodyObj.title !== undefined && bodyObj.title !== null) {
          if (typeof bodyObj.title !== 'string') {
            throw new HttpRequestError(
              400,
              'BAD_REQUEST',
              'Import "title" must be a string.',
            );
          }
          title = bodyObj.title;
        }
        if (bodyObj.activate !== undefined) {
          if (typeof bodyObj.activate !== 'boolean') {
            throw new HttpRequestError(
              400,
              'BAD_REQUEST',
              'Import "activate" must be a boolean.',
            );
          }
          activate = bodyObj.activate;
        }
      }

      let imported: ImportProjectResponse;
      try {
        const cloudUser = (req as CloudAuthRequest).cloudUser ?? null;
        imported = await importProjectBundle(db, rawBundle, {
          mode,
          targetProjectId,
          title,
          activate,
          ownerUid: cloudUser?.uid ?? null,
          ownerEmail: cloudUser?.email ?? null,
          visibility: 'private',
        });
      } catch (err) {
        if (err instanceof ProjectBundleValidationError) {
          throw new HttpRequestError(400, err.code, err.message, err.fieldPath);
        }
        throw err;
      }

      const workspace = await enrichWorkspaceNonSeedSlices(db, imported.workspace);
      const missingBlobSources =
        imported.missingBlobSources ?? imported.summary.missingBlobSources ?? [];
      const payload: ImportProjectResponse = {
        project: imported.project,
        workspace,
        summary: {
          ...imported.summary,
          missingBlobSources,
        },
        missingBlobSources,
      };
      res.status(imported.summary.mode === 'overwrite_existing' ? 200 : 201).json(payload);
    }),
  );

  router.patch(
    '/projects/:projectId/visibility',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const bodyObj =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const nextVis = bodyObj.visibility;
      if (nextVis !== 'private' && nextVis !== 'team') {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'visibility must be "private" or "team".',
        );
      }
      const project = await updateProjectVisibility(db, projectId, nextVis);
      const payload: UpdateProjectVisibilityResponse = { project };
      res.status(200).json(payload);
    }),
  );

  router.post(
    '/projects/:projectId/activate',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const activated = await activateProject(db, projectId);
      const workspace = await enrichWorkspaceNonSeedSlices(db, activated.workspace);
      const payload: ActivateProjectResponse = {
        activeProjectId: activated.activeProjectId,
        workspace,
      };
      res.status(200).json(payload);
    }),
  );

  router.delete(
    '/projects/:projectId',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const cloudUser = (req as CloudAuthRequest).cloudUser ?? null;
      const deleted = await deleteProject(db, blobStorage, projectId);
      if (cloudUser) {
        const remaining = await listProjects(db, cloudUser);
        const nextProject = remaining.find((p) => p.isActive) ?? remaining[0] ?? null;
        const workspace = nextProject
          ? await hydrateEnrichedWorkspace(db, nextProject.id)
          : null;
        const payload: DeleteProjectResponse = {
          ok: true,
          activeProjectId: nextProject?.id ?? null,
          workspace,
        };
        res.status(200).json(payload);
        return;
      }
      const workspace = deleted.workspace
        ? await enrichWorkspaceNonSeedSlices(db, deleted.workspace)
        : null;
      const payload: DeleteProjectResponse = {
        ok: true,
        activeProjectId: deleted.activeProjectId,
        workspace,
      };
      res.status(200).json(payload);
    }),
  );

  router.get(
    '/projects/:projectId/workspace',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const workspace = await hydrateEnrichedWorkspace(db, projectId);
      const payload: WorkspaceResponse = { workspace };
      res.status(200).json(payload);
    }),
  );

  router.get(
    '/projects/:projectId/export',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const rawBundle = await exportProjectBundle(db, projectId);
      const bundle = enrichExportBundleNonSeedSlices(rawBundle);
      const filename = `${sanitizeDownloadFilename(
        bundle.project.title || projectId,
        'fieldnotes-project',
      )}-backup.json`;

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).send(JSON.stringify(bundle));
    }),
  );

  return router;
}
