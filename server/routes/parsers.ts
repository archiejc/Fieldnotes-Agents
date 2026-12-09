import { Router } from 'express';
import type { ParserServiceStatus } from '../../src/domain/apiTypes';
import {
  getUnifiedParserServiceStatus,
  type UnifiedParserStatusOptions,
} from '../parsers/ppStructureV3Parser';
import { asyncHandler } from './projects';

export interface ParsersRouterDeps {
  env?: Record<string, string | undefined>;
  statusOptions?: UnifiedParserStatusOptions;
  getStatus?: () => Promise<ParserServiceStatus>;
}

/**
 * Exposes unified PDF & multimodal parser acceleration status (`GET /parsers/status`).
 */
export function createParsersRouter(deps: ParsersRouterDeps = {}): Router {
  const router = Router();

  router.get(
    '/parsers/status',
    asyncHandler(async (_req, res) => {
      const status = deps.getStatus
        ? await deps.getStatus()
        : await getUnifiedParserServiceStatus(
            deps.env ?? process.env,
            deps.statusOptions,
          );
      res.status(200).json(status);
    }),
  );

  return router;
}
