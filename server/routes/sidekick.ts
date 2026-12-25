import { Router } from 'express';
import type { SidekickSseEventMap, SidekickSseEventName } from '../../src/domain/apiTypes';
import type { CloudAuthRequest } from '../auth/cloudAuth';
import { getActiveGuestUid } from '../guest/guestWork';
import { scrubSafeErrorMessage, SidekickValidationError, type SidekickOrchestrator } from '../orchestrator/sidekickOrchestrator';
import { asyncHandler, HttpRequestError } from './projects';

export interface SidekickRouterDeps {
  orchestrator: SidekickOrchestrator;
}

export function createSidekickRouter(deps: SidekickRouterDeps): Router {
  const router = Router();
  const { orchestrator } = deps;

  router.post('/projects/:projectId/sidekick/stream', asyncHandler(async (req, res) => {
    const { projectId } = req.params;
    let validatedRequest;
    try {
      validatedRequest = await orchestrator.validateRequest(projectId, req.body);
    } catch (err: unknown) {
      if (err instanceof SidekickValidationError) throw new HttpRequestError(err.statusCode, err.code, err.message);
      throw err;
    }

    const isGuest = Boolean(getActiveGuestUid() || (req as CloudAuthRequest).cloudUser?.isGuest);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', isGuest ? 'no-store, no-cache, no-transform' : 'no-cache, no-transform');
    if (isGuest) {
      res.setHeader('Pragma', 'no-cache');
    }
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const abortController = new AbortController();
    let finished = false;
    const onClose = (): void => { if (!finished && !res.writableEnded) abortController.abort(); };
    res.on('close', onClose);
    req.on('aborted', onClose);

    const writeSse = <K extends SidekickSseEventName>(event: K, data: SidekickSseEventMap[K]): void => {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { abortController.abort(); }
    };

    try {
      await orchestrator.runStream({ projectId, request: validatedRequest, emit: writeSse, signal: abortController.signal });
    } catch (err: unknown) {
      if (!abortController.signal.aborted && !res.writableEnded && !res.destroyed) {
        writeSse('error', { code: 'SIDEKICK_STREAM_ERROR', message: scrubSafeErrorMessage(err instanceof Error ? err.message : undefined, 'Unexpected SSE stream failure.') });
      }
    } finally {
      finished = true;
      res.off('close', onClose);
      req.off('aborted', onClose);
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }));

  return router;
}
