import { and, asc, eq, isNull } from 'drizzle-orm';
import { Router } from 'express';
import type { BuildKnowledgeGraphResponse, GraphNodeLayoutEntry, PatchGraphLayoutResponse, SwitchLensResponse } from '../../src/domain/apiTypes';
import { canUserAccessProject, type CloudAuthRequest } from '../auth/cloudAuth';
import { schema, type AppDatabase } from '../db/client';
import { hydrateWorkspaceState, ProjectNotFoundError, switchProjectLens } from '../db/workspaceHydrator';
import { isPlainObject, runKgBuildChain, updateProjectStageAndUi } from '../orchestrator/orchShared';
import { createModelRouter, type ManageableModelRouter } from '../providers/modelRouter';
import { CurateFirstGateError, OntologyValidationError } from '../skills/ontology-architect/handler';
import { defaultSkillRegistry, type SkillRegistry } from '../skills/registry';
import { ModelNotConfiguredError, type ModelRouterInterface } from '../skills/types';
import type { BlobPutInput, BlobStorageAdapter } from '../storage/blobStorage';
import { asyncHandler, enrichWorkspaceNonSeedSlices, HttpRequestError } from './projects';

function createInMemoryFallbackBlobStorage(): BlobStorageAdapter {
  const store = new Map<string, { buffer: Buffer; mimeType: string }>();
  return {
    mode: 'local',
    async putBlob(input: BlobPutInput) {
      const blobKey = `${input.projectId}/${input.filename}`;
      const copy = Buffer.from(input.buffer);
      store.set(`${input.projectId}::${blobKey}`, { buffer: copy, mimeType: input.mimeType });
      return { blobKey, sizeBytes: copy.byteLength };
    },
    async getBlobStreamUrl(projectId: string, blobKey: string) {
      const entry = store.get(`${projectId}::${blobKey}`);
      return { kind: 'local_path', absolutePath: `memory://${projectId}/${blobKey}`, mimeType: entry?.mimeType ?? 'application/octet-stream' };
    },
    async readBlobBuffer(projectId: string, blobKey: string) {
      const entry = store.get(`${projectId}::${blobKey}`);
      if (!entry) throw new Error(`Blob not found: ${projectId}/${blobKey}`);
      return { buffer: Buffer.from(entry.buffer), mimeType: entry.mimeType };
    },
    async deleteProjectBlobs(projectId: string) {
      for (const key of Array.from(store.keys())) {
        if (key.startsWith(`${projectId}::`)) store.delete(key);
      }
    },
  };
}

export interface OntologyAndGraphRouterDeps {
  db: AppDatabase;
  blobStorage?: BlobStorageAdapter;
  modelRouter?: ManageableModelRouter | ModelRouterInterface;
  skillRegistry?: SkillRegistry;
}

export function createOntologyAndGraphRouter(deps: OntologyAndGraphRouterDeps): Router {
  const router = Router();
  const { db } = deps;
  const registry = deps.skillRegistry ?? defaultSkillRegistry;
  let fallbackRouter: ManageableModelRouter | null = null;
  let fallbackBlob: BlobStorageAdapter | null = null;
  // Bounded per-(projectId, clientSessionId) monotonic sequence guard + per-project write serialization
  const MAX_TRACKED_LAYOUT_SESSIONS = 2048;
  const lastLayoutSeqBySession = new Map<string, number>();
  const layoutProjectWriteTail = new Map<string, Promise<void>>();

  const recordAppliedLayoutSeq = (sessionKey: string, seq: number) => {
    if (lastLayoutSeqBySession.has(sessionKey)) lastLayoutSeqBySession.delete(sessionKey);
    lastLayoutSeqBySession.set(sessionKey, seq);
    if (lastLayoutSeqBySession.size > MAX_TRACKED_LAYOUT_SESSIONS) {
      const oldest = lastLayoutSeqBySession.keys().next().value;
      if (oldest !== undefined) lastLayoutSeqBySession.delete(oldest);
    }
  };

  const runSerializedProjectLayoutWrite = async <T>(projectId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = layoutProjectWriteTail.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    layoutProjectWriteTail.set(projectId, nextTail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (layoutProjectWriteTail.get(projectId) === nextTail) {
        layoutProjectWriteTail.delete(projectId);
      }
    }
  };

  router.patch('/projects/:projectId/graph/layout', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    if (!isPlainObject(req.body)) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Graph layout request body must be a JSON object.');
    }
    const body = req.body as Record<string, unknown>;
    const resetAll = body.resetAll === true;
    const onlyIfUnset = body.onlyIfUnset === true;
    if (body.resetAll !== undefined && typeof body.resetAll !== 'boolean') {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "resetAll" must be a boolean.');
    }
    if (body.onlyIfUnset !== undefined && typeof body.onlyIfUnset !== 'boolean') {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "onlyIfUnset" must be a boolean.');
    }

    let clientSessionId: string | null = null;
    let clientSeq: number | null = null;
    if (body.clientSessionId !== undefined && body.clientSessionId !== null) {
      if (typeof body.clientSessionId !== 'string' || !body.clientSessionId.trim() || body.clientSessionId.length > 128) {
        throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "clientSessionId" must be a non-empty string (<= 128 chars).');
      }
      clientSessionId = body.clientSessionId.trim();
    }
    if (body.clientSeq !== undefined && body.clientSeq !== null) {
      if (typeof body.clientSeq !== 'number' || !Number.isSafeInteger(body.clientSeq) || body.clientSeq < 1) {
        throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "clientSeq" must be a positive integer.');
      }
      clientSeq = body.clientSeq;
    }

    const cloudUser = (req as CloudAuthRequest).cloudUser;
    if (cloudUser) {
      const access = await canUserAccessProject(db, projectId, cloudUser, 'read_write');
      if (!access.found) throw new ProjectNotFoundError(projectId);
      if (!access.allowed) {
        throw new HttpRequestError(403, 'PROJECT_ACCESS_DENIED', 'You do not have permission to access this private project.');
      }
    } else {
      const existing = (await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1))[0];
      if (!existing) throw new ProjectNotFoundError(projectId);
    }

    const hasNodesField = body.nodes !== undefined;
    if (!resetAll && !Array.isArray(body.nodes)) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "nodes" must be an array unless "resetAll" is true.');
    }
    if (hasNodesField && !Array.isArray(body.nodes)) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "nodes" must be an array when provided.');
    }

    const rawNodes = Array.isArray(body.nodes) ? body.nodes : [];
    if (rawNodes.length > 2000) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "nodes" cannot exceed 2000 entries per request.');
    }

    const entries: GraphNodeLayoutEntry[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawNodes.length; i += 1) {
      const item = rawNodes[i];
      if (!isPlainObject(item)) {
        throw new HttpRequestError(400, 'BAD_REQUEST', `Field "nodes[${i}]" must be an object.`);
      }
      const nodeId = typeof item.nodeId === 'string' ? item.nodeId.trim() : '';
      if (!nodeId) {
        throw new HttpRequestError(400, 'BAD_REQUEST', `Field "nodes[${i}].nodeId" must be a non-empty string.`);
      }
      const rawX = item.userLayoutX;
      const rawY = item.userLayoutY;
      const bothNull = rawX === null && rawY === null;
      const bothFinite =
        typeof rawX === 'number' && Number.isFinite(rawX) && Math.abs(rawX) <= 1_000_000 &&
        typeof rawY === 'number' && Number.isFinite(rawY) && Math.abs(rawY) <= 1_000_000;
      if (!bothNull && !bothFinite) {
        throw new HttpRequestError(400, 'BAD_REQUEST', `Field "nodes[${i}]" must have finite numeric userLayoutX/userLayoutY or both null.`);
      }
      if (item.layoutPinned !== undefined && item.layoutPinned !== null && typeof item.layoutPinned !== 'boolean') {
        throw new HttpRequestError(400, 'BAD_REQUEST', `Field "nodes[${i}].layoutPinned" must be a boolean or null.`);
      }
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      entries.push({
        nodeId,
        userLayoutX: bothNull ? null : Math.round((rawX as number) * 10) / 10,
        userLayoutY: bothNull ? null : Math.round((rawY as number) * 10) / 10,
        ...(item.layoutPinned !== undefined ? { layoutPinned: item.layoutPinned as boolean | null } : {}),
      });
    }

    const result = await runSerializedProjectLayoutWrite(projectId, async (): Promise<PatchGraphLayoutResponse> => {
      const sessionKey = clientSessionId && clientSeq !== null ? `${projectId}:${clientSessionId}` : null;
      if (sessionKey && clientSeq !== null) {
        const lastApplied = lastLayoutSeqBySession.get(sessionKey) ?? 0;
        if (clientSeq <= lastApplied) {
          return { ok: true, updatedCount: 0, staleIgnored: true };
        }
      }

      if (!resetAll && entries.length === 0) {
        if (sessionKey && clientSeq !== null) recordAppliedLayoutSeq(sessionKey, clientSeq);
        return { ok: true, updatedCount: 0 };
      }

      const updatedCount = await db.transaction(async (tx) => {
        let count = 0;
        if (resetAll) {
          const cleared = await tx
            .update(schema.canonicalNodes)
            .set({ userLayoutX: null, userLayoutY: null, layoutPinned: null })
            .where(eq(schema.canonicalNodes.projectId, projectId))
            .returning({ id: schema.canonicalNodes.id });
          count = cleared.length;
        }
        if (entries.length > 0) {
          let nodeUpdated = 0;
          for (const entry of entries) {
            const setPayload: {
              userLayoutX: number | null;
              userLayoutY: number | null;
              layoutPinned?: boolean | null;
            } = {
              userLayoutX: entry.userLayoutX,
              userLayoutY: entry.userLayoutY,
              ...(entry.layoutPinned !== undefined ? { layoutPinned: entry.layoutPinned } : {}),
            };
            const whereClause = onlyIfUnset && !resetAll
              ? and(
                  eq(schema.canonicalNodes.projectId, projectId),
                  eq(schema.canonicalNodes.id, entry.nodeId),
                  isNull(schema.canonicalNodes.userLayoutX),
                  isNull(schema.canonicalNodes.userLayoutY),
                )
              : and(
                  eq(schema.canonicalNodes.projectId, projectId),
                  eq(schema.canonicalNodes.id, entry.nodeId),
                );
            const updated = await tx
              .update(schema.canonicalNodes)
              .set(setPayload)
              .where(whereClause)
              .returning({ id: schema.canonicalNodes.id });
            nodeUpdated += updated.length;
          }
          count = resetAll ? Math.max(count, nodeUpdated) : nodeUpdated;
        }
        return count;
      });

      if (sessionKey && clientSeq !== null) recordAppliedLayoutSeq(sessionKey, clientSeq);
      return { ok: true, updatedCount };
    });

    res.status(200).json(result);
  }));

  router.post('/projects/:projectId/ontology/lens', asyncHandler(async (req, res) => {
    if (!isPlainObject(req.body)) throw new HttpRequestError(400, 'BAD_REQUEST', 'Switch lens request body must be a JSON object.');
    const lensId = typeof req.body.lensId === 'string' ? req.body.lensId.trim() : '';
    if (!lensId) throw new HttpRequestError(400, 'INVALID_LENS_ID', 'Field "lensId" is required and must be a non-empty string.');
    const switched = await switchProjectLens(db, req.params.projectId, lensId, 'ontology');
    const payload: SwitchLensResponse = { workspace: await enrichWorkspaceNonSeedSlices(db, switched.workspace), elapsedMs: switched.elapsedMs };
    res.status(200).json(payload);
  }));

  router.post('/projects/:projectId/graph/build', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    if (req.body !== undefined && !isPlainObject(req.body)) {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Build knowledge graph request body must be a JSON object.');
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.mode !== undefined && body.mode !== 'full' && body.mode !== 'incremental') {
      throw new HttpRequestError(400, 'INVALID_BUILD_MODE', 'Field "mode" must be either "full" or "incremental".');
    }
    if (body.runEpistemicAudit !== undefined && typeof body.runEpistemicAudit !== 'boolean') {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "runEpistemicAudit" must be a boolean.');
    }
    if (body.resume !== undefined && typeof body.resume !== 'boolean') {
      throw new HttpRequestError(400, 'BAD_REQUEST', 'Field "resume" must be a boolean.');
    }
    const mode: 'full' | 'incremental' = body.mode ?? 'full';
    const runEpistemicAudit = body.runEpistemicAudit !== false;
    const resume = body.resume === true;

    const project = (await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1))[0];
    if (!project) throw new ProjectNotFoundError(projectId);

    const [projectSources, projectSlices, existingEntityTypes, existingRelationTypes] = await Promise.all([
      db.select({ id: schema.sources.id, included: schema.sources.included, isStagedPreset: schema.sources.isStagedPreset })
        .from(schema.sources)
        .where(and(eq(schema.sources.projectId, projectId), isNull(schema.sources.deletedAt))),
      db.select({ id: schema.dataSlices.id, sourceId: schema.dataSlices.sourceId, focused: schema.dataSlices.focused, isStagedPreset: schema.dataSlices.isStagedPreset })
        .from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(eq(schema.dataSlices.projectId, projectId), isNull(schema.sources.deletedAt))),
      db.select({ id: schema.ontologyEntityTypes.id }).from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, projectId)).orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      db.select({ id: schema.ontologyRelationTypes.id }).from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, projectId)).orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
    ]);

    const activeIds = new Set(projectSources.filter((s) => !s.isStagedPreset && s.included).map((s) => s.id));
    if (!projectSlices.some((sl) => !sl.isStagedPreset && sl.focused && activeIds.has(sl.sourceId))) {
      const gateErr = new CurateFirstGateError();
      throw new HttpRequestError(gateErr.statusCode, gateErr.code, gateErr.message);
    }

    const needsColdStart = project.ontologyColdStart || existingEntityTypes.length === 0 || existingRelationTypes.length === 0;
    const modelRouter = deps.modelRouter ?? (fallbackRouter ??= createModelRouter({ db }));
    const blobStorage = deps.blobStorage ?? (fallbackBlob ??= createInMemoryFallbackBlobStorage());

    if (needsColdStart && !(await modelRouter.isSlotConfigured('deep_reasoning'))) throw new ModelNotConfiguredError('deep_reasoning');
    if (!(await modelRouter.isSlotConfigured('fast_extract'))) throw new ModelNotConfiguredError('fast_extract');

    try {
      const chain = await runKgBuildChain({
        branch: needsColdStart ? 'cold_start_induce' : 'rebuild_existing',
        db,
        registry,
        makeCtx: () => ({ db, blobStorage, modelRouter, projectId }),
        prompt: 'Induce 3 complementary research lenses across all active sources for Stage 03 Knowledge Graph build.',
        existingEntityTypeIds: existingEntityTypes.map((e) => e.id),
        existingRelationTypeIds: existingRelationTypes.map((r) => r.id),
        runKgAndAudit: true,
        runEpistemicAudit,
        resume,
        auditPrompt: 'Audit cross-source epistemic tensions, causal hypotheses, and evidence gaps across the built knowledge graph.',
        checkAuditSlotConfigured: () => modelRouter.isSlotConfigured('deep_reasoning'),
        catchAuditErrors: true,
      });

      const kgOut = chain.sk4Out!;
      const tensionsInferred = chain.sk5Out?.tensionsInferred;
      const hypothesesInferred = chain.sk5Out?.hypothesesInferred;
      const notice = `Built Knowledge Graph (${kgOut.canonicalNodesCreated} new entities, ${kgOut.observedTriplesInserted} observed relations${tensionsInferred !== undefined ? `, ${tensionsInferred} tensions, ${hypothesesInferred ?? 0} hypotheses` : ''}).`;
      await updateProjectStageAndUi(db, projectId, 'studio', { notice, seq: (typeof project.uiStateJson?.seq === 'number' ? project.uiStateJson.seq : 1) + 1 });

      const rawWs = await hydrateWorkspaceState(db, projectId);
      const workspace = await enrichWorkspaceNonSeedSlices(db, rawWs.stage === 'studio' ? rawWs : { ...rawWs, stage: 'studio' });

      const payload: BuildKnowledgeGraphResponse = {
        mode,
        canonicalNodesCreated: kgOut.canonicalNodesCreated,
        canonicalNodesMerged: kgOut.canonicalNodesMerged ?? 0,
        mentionsInserted: kgOut.mentionsInserted,
        observedTriplesInserted: kgOut.observedTriplesInserted,
        ...(tensionsInferred !== undefined ? { tensionsInferred } : {}),
        ...(hypothesesInferred !== undefined ? { hypothesesInferred } : {}),
        ...(kgOut.batchesTotal !== undefined ? { batchesTotal: kgOut.batchesTotal } : {}),
        ...(kgOut.batchesSucceeded !== undefined ? { batchesSucceeded: kgOut.batchesSucceeded } : {}),
        ...(kgOut.batchesFailed !== undefined ? { batchesFailed: kgOut.batchesFailed } : {}),
        ...(kgOut.partialSuccess !== undefined ? { partialSuccess: kgOut.partialSuccess } : {}),
        ...(chain.warnings.length > 0 || kgOut.warnings !== undefined ? { warnings: chain.warnings } : {}),
        workspace,
      };
      res.status(200).json(payload);
    } catch (err) {
      if (err instanceof CurateFirstGateError || err instanceof OntologyValidationError) {
        throw new HttpRequestError(err.statusCode, err.code, err.message);
      }
      throw err;
    }
  }));

  return router;
}
