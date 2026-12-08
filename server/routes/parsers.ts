import { Router } from 'express';
import type { ParserServiceStatus } from '../../src/domain/apiTypes';
import { getPPStructureServiceStatus } from '../parsers/ppStructureV3Parser';
import { asyncHandler } from './projects';

export interface ParsersRouterDeps {
  env?: Record<string, string | undefined>;
  getStatus?: () => Promise<ParserServiceStatus>;
}

/**
 * Exposes turnkey local Docker PP-StructureV3 parser status (`GET /parsers/status`).
 */
export function createParsersRouter(deps: ParsersRouterDeps = {}): Router {
  const router = Router();

  router.get(
    '/parsers/status',
    asyncHandler(async (_req, res) => {
      const status = deps.getStatus
        ? await deps.getStatus()
        : await getPPStructureServiceStatus(deps.env ?? process.env);
      res.status(200).json(status);
    }),
  );

  return router;
}
