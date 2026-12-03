import { Router } from 'express';
import type {
  SidekickSseEventMap,
  SidekickSseEventName,
} from '../../src/domain/apiTypes';
import {
  scrubSafeErrorMessage,
  SidekickValidationError,
  type SidekickOrchestrator,
} from '../orchestrator/sidekickOrchestrator';
import { asyncHandler, HttpRequestError } from './projects';

export interface SidekickRouterDeps {
  orchestrator: SidekickOrchestrator;
}

export function createSidekickRouter(deps: SidekickRouterDeps): Router {
  const router = Router();
  const { orchestrator } = deps;

  router.post(
    '/projects/:projectId/sidekick/stream',
    asyncHandler(async (req, res) => {
      const { projectId } = req.params;

      let validatedRequest;
      try {
        validatedRequest = await orchestrator.validateRequest(projectId, req.body);
      } catch (err: unknown) {
        if (err instanceof SidekickValidationError) {
          throw new HttpRequestError(err.statusCode, err.code, err.message);
        }
        throw err;
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const abortController = new AbortController();
      let streamFinished = false;

      const onClientClose = (): void => {
        if (!streamFinished && !res.writableEnded) {
          abortController.abort();
        }
      };

      res.on('close', onClientClose);
      req.on('aborted', onClientClose);

      const writeSseEvent = <K extends SidekickSseEventName>(
        event: K,
        data: SidekickSseEventMap[K],
      ): void => {
        if (
          abortController.signal.aborted ||
          res.writableEnded ||
          res.destroyed
        ) {
          return;
        }
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          abortController.abort();
        }
      };

      try {
        await orchestrator.runStream({
          projectId,
          request: validatedRequest,
          emit: writeSseEvent,
          signal: abortController.signal,
        });
      } catch (err: unknown) {
        if (!abortController.signal.aborted && !res.writableEnded && !res.destroyed) {
          writeSseEvent('error', {
            code: 'SIDEKICK_STREAM_ERROR',
            message: scrubSafeErrorMessage(
              err instanceof Error ? err.message : undefined,
              'Unexpected SSE stream failure.',
            ),
          });
        }
      } finally {
        streamFinished = true;
        res.off('close', onClientClose);
        req.off('aborted', onClientClose);
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
    }),
  );

  return router;
}
