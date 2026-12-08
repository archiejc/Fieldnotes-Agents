import { asc, eq } from 'drizzle-orm';
import { Router } from 'express';
import type {
  BuildKnowledgeGraphResponse,
  SwitchLensResponse,
} from '../../src/domain/apiTypes';
import { schema, type AppDatabase } from '../db/client';
import type { ProjectUiStateJson } from '../db/schema';
import {
  hydrateWorkspaceState,
  ProjectNotFoundError,
  switchProjectLens,
} from '../db/workspaceHydrator';
import {
  createModelRouter,
  type ManageableModelRouter,
} from '../providers/modelRouter';
import {
  CurateFirstGateError,
  OntologyValidationError,
} from '../skills/ontology-architect/handler';
import {
  defaultSkillRegistry,
  type SkillRegistry,
} from '../skills/registry';
import {
  ModelNotConfiguredError,
  type ModelRouterInterface,
  type SkillExecutionContext,
} from '../skills/types';
import type { BlobPutInput, BlobStorageAdapter } from '../storage/blobStorage';
import {
  asyncHandler,
  enrichWorkspaceNonSeedSlices,
  HttpRequestError,
} from './projects';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createInMemoryFallbackBlobStorage(): BlobStorageAdapter {
  const store = new Map<string, { buffer: Buffer; mimeType: string }>();
  return {
    mode: 'local',
    async putBlob(input: BlobPutInput) {
      const blobKey = `${input.projectId}/${input.filename}`;
      const copy = Buffer.from(input.buffer);
      store.set(`${input.projectId}::${blobKey}`, {
        buffer: copy,
        mimeType: input.mimeType,
      });
      return { blobKey, sizeBytes: copy.byteLength };
    },
    async getBlobStreamUrl(projectId: string, blobKey: string) {
      const entry = store.get(`${projectId}::${blobKey}`);
      return {
        kind: 'local_path',
        absolutePath: `memory://${projectId}/${blobKey}`,
        mimeType: entry?.mimeType ?? 'application/octet-stream',
      };
    },
    async readBlobBuffer(projectId: string, blobKey: string) {
      const entry = store.get(`${projectId}::${blobKey}`);
      if (!entry) {
        throw new Error(`Blob not found: ${projectId}/${blobKey}`);
      }
      return { buffer: Buffer.from(entry.buffer), mimeType: entry.mimeType };
    },
    async deleteProjectBlobs(projectId: string) {
      for (const key of Array.from(store.keys())) {
        if (key.startsWith(`${projectId}::`)) {
          store.delete(key);
        }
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

export function createOntologyAndGraphRouter(
  deps: OntologyAndGraphRouterDeps,
): Router {
  const router = Router();
  const { db } = deps;
  const registry = deps.skillRegistry ?? defaultSkillRegistry;
  let lazyFallbackModelRouter: ManageableModelRouter | null = null;
  let lazyFallbackBlobStorage: BlobStorageAdapter | null = null;

  const resolveModelRouter = (): ManageableModelRouter | ModelRouterInterface => {
    if (deps.modelRouter) {
      return deps.modelRouter;
    }
    if (!lazyFallbackModelRouter) {
      lazyFallbackModelRouter = createModelRouter({ db });
    }
    return lazyFallbackModelRouter;
  };

  const resolveBlobStorage = (): BlobStorageAdapter => {
    if (deps.blobStorage) {
      return deps.blobStorage;
    }
    if (!lazyFallbackBlobStorage) {
      lazyFallbackBlobStorage = createInMemoryFallbackBlobStorage();
    }
    return lazyFallbackBlobStorage;
  };

  router.post(
    '/projects/:projectId/ontology/lens',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'BAD_REQUEST',
          'Switch lens request body must be a JSON object.',
        );
      }

      const lensId =
        typeof req.body.lensId === 'string' ? req.body.lensId.trim() : '';
      if (!lensId) {
        throw new HttpRequestError(
          400,
          'INVALID_LENS_ID',
          'Field "lensId" is required and must be a non-empty string.',
        );
      }

      const switched = await switchProjectLens(db, projectId, lensId);
      let rawWorkspace = switched.workspace;
      if (rawWorkspace.stage !== 'ontology') {
        await db
          .update(schema.projects)
          .set({ activeStage: 'ontology' })
          .where(eq(schema.projects.id, projectId));
        rawWorkspace = {
          ...rawWorkspace,
          stage: 'ontology',
        };
      }

      const workspace = await enrichWorkspaceNonSeedSlices(db, rawWorkspace);
      const payload: SwitchLensResponse = {
        workspace,
        elapsedMs: switched.elapsedMs,
      };
      res.status(200).json(payload);
    }),
  );

  router.post(
    '/projects/:projectId/graph/build',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;
      const bodyObj: Record<string, unknown> =
        req.body === undefined
          ? {}
          : isPlainObject(req.body)
            ? req.body
            : (() => {
                throw new HttpRequestError(
                  400,
                  'BAD_REQUEST',
                  'Build knowledge graph request body must be a JSON object.',
                );
              })();

      let mode: 'full' | 'incremental' = 'full';
      if (bodyObj.mode !== undefined) {
        if (bodyObj.mode !== 'full' && bodyObj.mode !== 'incremental') {
          throw new HttpRequestError(
            400,
            'INVALID_BUILD_MODE',
            'Field "mode" must be either "full" or "incremental".',
          );
        }
        mode = bodyObj.mode;
      }

      let runEpistemicAudit = true;
      if (bodyObj.runEpistemicAudit !== undefined) {
        if (typeof bodyObj.runEpistemicAudit !== 'boolean') {
          throw new HttpRequestError(
            400,
            'BAD_REQUEST',
            'Field "runEpistemicAudit" must be a boolean.',
          );
        }
        runEpistemicAudit = bodyObj.runEpistemicAudit;
      }

      let resume = false;
      if (bodyObj.resume !== undefined) {
        if (typeof bodyObj.resume !== 'boolean') {
          throw new HttpRequestError(
            400,
            'BAD_REQUEST',
            'Field "resume" must be a boolean.',
          );
        }
        resume = bodyObj.resume;
      }

      const projectRows = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, projectId))
        .limit(1);
      const project = projectRows[0];
      if (!project) {
        throw new ProjectNotFoundError(projectId);
      }

      const [
        projectSources,
        projectSlices,
        existingEntityTypes,
        existingRelationTypes,
      ] = await Promise.all([
        db
          .select({
            id: schema.sources.id,
            included: schema.sources.included,
            isStagedPreset: schema.sources.isStagedPreset,
          })
          .from(schema.sources)
          .where(eq(schema.sources.projectId, projectId)),
        db
          .select({
            id: schema.dataSlices.id,
            sourceId: schema.dataSlices.sourceId,
            focused: schema.dataSlices.focused,
            isStagedPreset: schema.dataSlices.isStagedPreset,
          })
          .from(schema.dataSlices)
          .where(eq(schema.dataSlices.projectId, projectId)),
        db
          .select({ id: schema.ontologyEntityTypes.id })
          .from(schema.ontologyEntityTypes)
          .where(eq(schema.ontologyEntityTypes.projectId, projectId))
          .orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
        db
          .select({ id: schema.ontologyRelationTypes.id })
          .from(schema.ontologyRelationTypes)
          .where(eq(schema.ontologyRelationTypes.projectId, projectId))
          .orderBy(
            asc(schema.ontologyRelationTypes.sortOrder),
            asc(schema.ontologyRelationTypes.id),
          ),
      ]);

      const activeSourceIds = new Set(
        projectSources
          .filter((s) => !s.isStagedPreset && s.included)
          .map((s) => s.id),
      );
      const focusedSliceCount = projectSlices.filter(
        (sl) => !sl.isStagedPreset && sl.focused && activeSourceIds.has(sl.sourceId),
      ).length;

      if (focusedSliceCount === 0) {
        const gateErr = new CurateFirstGateError();
        throw new HttpRequestError(gateErr.statusCode, gateErr.code, gateErr.message);
      }

      const needsColdStartInduction =
        project.ontologyColdStart ||
        existingEntityTypes.length === 0 ||
        existingRelationTypes.length === 0;

      const modelRouter = resolveModelRouter();
      const blobStorage = resolveBlobStorage();

      // Pre-flight check required model slots BEFORE mutating DB (ModelNotConfiguredError -> HTTP 428 in app.ts)
      if (needsColdStartInduction) {
        if (!(await modelRouter.isSlotConfigured('deep_reasoning'))) {
          throw new ModelNotConfiguredError('deep_reasoning');
        }
      }
      if (!(await modelRouter.isSlotConfigured('fast_extract'))) {
        throw new ModelNotConfiguredError('fast_extract');
      }

      const skillCtx: SkillExecutionContext = {
        db,
        blobStorage,
        modelRouter,
        projectId,
      };

      try {
        let targetEntityTypeIds: string[] = existingEntityTypes.map((e) => e.id);
        let targetRelationTypeIds: string[] = existingRelationTypes.map((r) => r.id);

        if (needsColdStartInduction) {
          const ontologySkill = registry.getSkill('ontology-architect');
          const ontOut = await ontologySkill.run(
            {
              mode: 'induce_lenses',
              prompt:
                'Induce 3 complementary research lenses across all active sources for Stage 03 Knowledge Graph build.',
            },
            skillCtx,
          );
          targetEntityTypeIds = ontOut.unionEntityTypeIds;
          targetRelationTypeIds = ontOut.unionRelationTypeIds;
        }

        const kgSkill = registry.getSkill('kg-extractor-resolver');
        const kgOut = await kgSkill.run(
          {
            mode,
            resume,
            entityTypeIds: targetEntityTypeIds,
            relationTypeIds: targetRelationTypeIds,
          },
          skillCtx,
        );

        const warnings: string[] = [...(kgOut.warnings ?? [])];
        let tensionsInferred: number | undefined;
        let hypothesesInferred: number | undefined;

        if (runEpistemicAudit) {
          try {
            if (await modelRouter.isSlotConfigured('deep_reasoning')) {
              const auditorSkill = registry.getSkill('epistemic-auditor');
              const auditOut = await auditorSkill.run(
                {
                  prompt:
                    'Audit cross-source epistemic tensions, causal hypotheses, and evidence gaps across the built knowledge graph.',
                  readOnly: false,
                },
                skillCtx,
              );
              tensionsInferred = auditOut.tensionsInferred;
              hypothesesInferred = auditOut.hypothesesInferred;
            } else {
              warnings.push(
                'Skipped epistemic audit: deep_reasoning model slot is not configured.',
              );
            }
          } catch (auditErr) {
            const msg = auditErr instanceof Error ? auditErr.message : String(auditErr);
            warnings.push(`Epistemic audit warning (non-fatal): ${msg}`);
          }
        }

        const freshProjRows = await db
          .select({ uiStateJson: schema.projects.uiStateJson })
          .from(schema.projects)
          .where(eq(schema.projects.id, projectId))
          .limit(1);
        const prevUi: ProjectUiStateJson = isPlainObject(
          freshProjRows[0]?.uiStateJson,
        )
          ? { ...freshProjRows[0].uiStateJson }
          : {};
        const noticeText = `Built Knowledge Graph (${kgOut.canonicalNodesCreated} new entities, ${kgOut.observedTriplesInserted} observed relations${
          tensionsInferred !== undefined
            ? `, ${tensionsInferred} tensions, ${hypothesesInferred ?? 0} hypotheses`
            : ''
        }).`;

        await db
          .update(schema.projects)
          .set({
            activeStage: 'studio',
            uiStateJson: {
              ...prevUi,
              notice: noticeText,
              seq: (typeof prevUi.seq === 'number' ? prevUi.seq : 1) + 1,
            },
            updatedAt: new Date(),
          })
          .where(eq(schema.projects.id, projectId));

        const rawWorkspace = await hydrateWorkspaceState(db, projectId);
        const stageAdjustedWorkspace =
          rawWorkspace.stage === 'studio'
            ? rawWorkspace
            : { ...rawWorkspace, stage: 'studio' as const };
        const workspace = await enrichWorkspaceNonSeedSlices(
          db,
          stageAdjustedWorkspace,
        );

        const payload: BuildKnowledgeGraphResponse = {
          mode,
          canonicalNodesCreated: kgOut.canonicalNodesCreated,
          canonicalNodesMerged: kgOut.canonicalNodesMerged,
          mentionsInserted: kgOut.mentionsInserted,
          observedTriplesInserted: kgOut.observedTriplesInserted,
          ...(tensionsInferred !== undefined ? { tensionsInferred } : {}),
          ...(hypothesesInferred !== undefined ? { hypothesesInferred } : {}),
          ...(kgOut.batchesTotal !== undefined ? { batchesTotal: kgOut.batchesTotal } : {}),
          ...(kgOut.batchesSucceeded !== undefined
            ? { batchesSucceeded: kgOut.batchesSucceeded }
            : {}),
          ...(kgOut.batchesFailed !== undefined
            ? { batchesFailed: kgOut.batchesFailed }
            : {}),
          ...(kgOut.partialSuccess !== undefined
            ? { partialSuccess: kgOut.partialSuccess }
            : {}),
          ...(warnings.length > 0 || kgOut.warnings !== undefined
            ? { warnings }
            : {}),
          workspace,
        };
        res.status(200).json(payload);
      } catch (err) {
        if (err instanceof CurateFirstGateError || err instanceof OntologyValidationError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }),
  );

  return router;
}
