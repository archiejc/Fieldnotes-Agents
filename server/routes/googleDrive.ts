import { Router } from 'express';
import {
  GoogleDriveOAuthError,
  type GoogleDriveClientConfigInput,
  type GoogleDriveDesktopOAuthService,
} from '../googleDrive/desktopOAuth';
import { asyncHandler, HttpRequestError } from './projects';

export interface GoogleDriveRouterDeps {
  oauthService: GoogleDriveDesktopOAuthService;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rethrowMappedError(err: unknown): never {
  if (err instanceof GoogleDriveOAuthError) {
    throw new HttpRequestError(err.statusCode, err.code, err.message);
  }
  throw err;
}

export function createGoogleDriveRouter(deps: GoogleDriveRouterDeps): Router {
  const router = Router();
  const { oauthService } = deps;

  router.get(
    '/google-drive/auth/status',
    asyncHandler(async (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const status = oauthService.getStatus();
      res.status(200).json(status);
    }),
  );

  router.post(
    '/google-drive/auth/start',
    asyncHandler(async (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const started = await oauthService.startAuth();
        res.status(200).json(started);
      } catch (err) {
        rethrowMappedError(err);
      }
    }),
  );

  router.get(
    '/google-drive/auth/token',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const rawForce = Array.isArray(req.query.forceRefresh)
        ? req.query.forceRefresh[0]
        : req.query.forceRefresh;
      const forceRefresh =
        typeof rawForce === 'string' &&
        (rawForce === '1' || rawForce.toLowerCase() === 'true');

      try {
        const token = await oauthService.getAccessToken({ forceRefresh });
        res.status(200).json(token);
      } catch (err) {
        rethrowMappedError(err);
      }
    }),
  );

  router.post(
    '/google-drive/auth/logout',
    asyncHandler(async (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const status = await oauthService.logout();
        res.status(200).json({ ok: true, status });
      } catch (err) {
        rethrowMappedError(err);
      }
    }),
  );

  router.post(
    '/google-drive/auth/client-config',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!isPlainObject(req.body)) {
        throw new HttpRequestError(
          400,
          'INVALID_CLIENT_CONFIG',
          'Client configuration request body must be a JSON object.',
        );
      }
      try {
        const status = await oauthService.setClientConfig(
          req.body as GoogleDriveClientConfigInput,
        );
        res.status(200).json({ ok: true, status });
      } catch (err) {
        rethrowMappedError(err);
      }
    }),
  );

  return router;
}
