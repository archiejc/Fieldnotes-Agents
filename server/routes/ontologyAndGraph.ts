import { eq } from 'drizzle-orm';
import { Router } from 'express';
import type { SwitchLensResponse } from '../../src/domain/apiTypes';
import { schema, type AppDatabase } from '../db/client';
import { switchProjectLens } from '../db/workspaceHydrator';
import {
  asyncHandler,
  enrichWorkspaceNonSeedSlices,
  HttpRequestError,
} from './projects';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface OntologyAndGraphRouterDeps {
  db: AppDatabase;
}

export function createOntologyAndGraphRouter(
  deps: OntologyAndGraphRouterDeps,
): Router {
  const router = Router();
  const { db } = deps;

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

  return router;
}
