import { Router } from 'express';
import type { ParserServiceStatus } from '../../src/domain/apiTypes';
import {
  getUnifiedParserServiceStatus,
  type UnifiedParserStatusOptions,
} from '../parsers/ppStructureV3Parser';
import { scrubSecretFromMessage } from '../providers/localDeployConfig';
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
      try {
        const status = deps.getStatus
          ? await deps.getStatus()
          : await getUnifiedParserServiceStatus(
              deps.env ?? process.env,
              deps.statusOptions,
            );
        res.status(200).json(status);
      } catch (err) {
        const errMsg = scrubSecretFromMessage(
          err instanceof Error ? err.message : String(err),
        );
        const fallback: ParserServiceStatus = {
          mode: 'builtin_local',
          endpoint: null,
          healthy: true,
          reachable: false,
          capabilities: {
            layout: true,
            tableMarkdown: true,
            formulaLatex: true,
            figureCrop: false,
            page1CoverFilter: true,
          },
          statusText: `Parser probe error (${errMsg}); built-in local parser ready.`,
          requestedAccelerator: 'auto',
          activeAccelerator: 'builtin',
          device: 'builtin',
          gpuAvailable: false,
          gpuName: null,
          recommendedBatchSize: 1,
          maxConcurrency: 1,
          authRequired: false,
          availableAccelerators: ['builtin'],
          plannedRoute: {
            mode: 'builtin_local',
            isGuaranteedOffline: true,
            label: 'Built-in Local Parser (Offline)',
            mayUseRemoteModel: false,
            reason: errMsg,
          },
          probeError: errMsg,
        };
        res.status(200).json(fallback);
      }
    }),
  );

  return router;
}
