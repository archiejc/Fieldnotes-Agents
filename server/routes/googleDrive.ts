import { Router, type Request, type Response } from 'express';
import {
  GoogleDriveOAuthError,
  type GoogleDriveClientConfigInput,
  type GoogleDriveDesktopOAuthService,
} from '../googleDrive/desktopOAuth';
import { asyncHandler, HttpRequestError } from './projects';

export interface GoogleDriveRouterDeps {
  oauthService: GoogleDriveDesktopOAuthService;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const noStoreJson = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = await fn(req, res);
      if (!res.headersSent) res.status(200).json(body);
    } catch (err) {
      if (err instanceof GoogleDriveOAuthError) {
        throw new HttpRequestError(err.statusCode, err.code, err.message);
      }
      throw err;
    }
  });

export function createGoogleDriveRouter({ oauthService }: GoogleDriveRouterDeps): Router {
  const router = Router();
  router.get('/google-drive/auth/status', noStoreJson(async () => oauthService.getStatus()));
  router.post('/google-drive/auth/start', noStoreJson(() => oauthService.startAuth()));
  router.get(
    '/google-drive/auth/token',
    noStoreJson(async (req) => {
      const rawForce = Array.isArray(req.query.forceRefresh)
        ? req.query.forceRefresh[0]
        : req.query.forceRefresh;
      const forceRefresh =
        typeof rawForce === 'string' && (rawForce === '1' || rawForce.toLowerCase() === 'true');
      return oauthService.getAccessToken({ forceRefresh });
    }),
  );
  router.post('/google-drive/auth/logout', noStoreJson(async () => ({
    ok: true,
    status: await oauthService.logout(),
  })));
  router.post('/google-drive/auth/client-config', noStoreJson(async (req) => {
    if (!isPlainObject(req.body)) {
      throw new HttpRequestError(
        400,
        'INVALID_CLIENT_CONFIG',
        'Client configuration request body must be a JSON object.',
      );
    }
    return {
      ok: true,
      status: await oauthService.setClientConfig(req.body as GoogleDriveClientConfigInput),
    };
  }));
  return router;
}
