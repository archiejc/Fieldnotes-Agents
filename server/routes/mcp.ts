import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { AppDatabase } from '../db/client';
import type { WorkspaceEventBus } from '../events/workspaceBus';
import { buildPluginInstallGuide, type HostLoginRequest, type SupportedPluginHostId } from '../mcp/hostConfigs';
import { createHostPluginMcpDispatcher } from '../mcp/hostPluginTools';
import { createHostSetupService, type HostSetupService } from '../mcp/hostSetupService';
import type { ManageableModelRouter } from '../providers/modelRouter';
import type { ProjectMirrorService } from '../storage/projectMirror';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { resolvePackageAssetPathFrom, resolvePackageRoot } from '../runtimePaths';
import {
  isCloudAuthEnabled,
  resolveAdminUidByEmail,
  resolvePersonalMcpToken,
  type CloudAuthRequest,
} from '../auth/cloudAuth';
import { GUEST_TOKEN_PREFIX, type GuestRuntime } from '../guest/contract';
import { getActiveGuestUid, registerGuestSseDisconnect } from '../guest/guestWork';

function resolveSkillMarkdownFile(envSource: Record<string, string | undefined>): string {
  const root = resolvePackageRoot(import.meta.url, envSource);
  const canonical = resolvePackageAssetPathFrom({ root }, 'skills', 'fieldnotes', 'SKILL.md');
  return fsSync.existsSync(canonical) ? canonical : resolvePackageAssetPathFrom({ root }, 'plugins', 'fieldnotes-skill', 'SKILL.md');
}

export interface CreateMcpRouterDeps {
  db: AppDatabase;
  eventBus: WorkspaceEventBus;
  modelRouter?: ManageableModelRouter;
  projectMirror?: ProjectMirrorService;
  baseDataDir?: string;
  scratchDir?: string;
  homeDir?: string;
  hostSetupService?: HostSetupService;
  env?: Record<string, string | undefined>;
  guestRuntime?: Pick<GuestRuntime, 'sweep'> & {
    isSessionActive?: (uid: string) => Promise<boolean>;
    touchSession?: (uid: string) => Promise<void>;
  };
}

function constantTimeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const isLoopbackAddress = (rawIp: string | undefined): boolean => {
  const ip = (rawIp ?? '').trim().toLowerCase();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
};

const isTrustedUiOrLoopback = (req: Request): boolean =>
  req.get('x-requested-with') === 'FieldNotes-UI' || req.get('sec-fetch-site') === 'same-origin' || isLoopbackAddress(req.socket.remoteAddress);

const resolveRequestOrigin = (req: Request): string =>
  `${req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http'}://${req.get('host')?.trim() || '127.0.0.1:3000'}`;

const bodyObj = (req: Request): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

export function createMcpRouter(deps: CreateMcpRouterDeps): Router {
  const router = Router();
  const envSource = deps.env ?? process.env;
  const packageRoot = resolvePackageRoot(import.meta.url, envSource);
  const resolvedHomeDir = deps.homeDir?.trim() || envSource.HOME?.trim() || undefined;
  const fallbackDataDir = deps.baseDataDir ?? resolveDefaultRuntimeDataDir(packageRoot, envSource);
  const hostSetup = deps.hostSetupService ?? createHostSetupService({
    repoRoot: packageRoot,
    baseDataDir: fallbackDataDir,
    scratchDir: deps.scratchDir ?? path.join(fallbackDataDir, 'tmp', 'mcp_hosts'),
    homeDir: resolvedHomeDir,
    env: envSource,
    modelRouter: deps.modelRouter,
  });

  const serverOriginOf = (req: Request): string => envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);
  const checkHost = (req: Request, res: Response, requireTrusted: boolean): SupportedPluginHostId | null => {
    if (requireTrusted && !isTrustedUiOrLoopback(req)) {
      res.status(403).json({ errorCode: 'FORBIDDEN', message: 'Host action requires a same-origin UI or local request.' });
      return null;
    }
    const rawHost = req.params.hostId;
    if (!hostSetup.isValidHostId(rawHost)) {
      res.status(400).json({ errorCode: 'INVALID_HOST_ID', message: `Unsupported agent host "${String(rawHost)}".` });
      return null;
    }
    return rawHost;
  };

  router.get('/mcp/hosts/status', async (req: Request, res: Response, next) => {
    try { res.json(await hostSetup.getHostsStatus(serverOriginOf(req))); } catch (err) { next(err); }
  });

  router.get('/mcp/hosts/:hostId/status', async (req: Request, res: Response, next) => {
    try {
      const hostId = checkHost(req, res, false);
      if (!hostId) return;
      res.json({ host: await hostSetup.getSingleHostState(hostId, serverOriginOf(req)) });
    } catch (err) { next(err); }
  });

  router.post('/mcp/hosts/:hostId/setup', async (req: Request, res: Response, next) => {
    try {
      const hostId = checkHost(req, res, true);
      if (!hostId) return;
      const b = bodyObj(req);
      const activateInRouter = typeof b.activateInRouter === 'boolean' ? b.activateInRouter : undefined;
      const result = await hostSetup.setupHost(hostId, serverOriginOf(req), { autoInstallCli: b.autoInstallCli === true, activateInRouter });
      res.status(result.handshakeVerified === false ? 502 : result.ok === false && activateInRouter === true ? 422 : 200).json(result);
    } catch (err) { next(err); }
  });

  router.post('/mcp/hosts/:hostId/login', async (req: Request, res: Response, next) => {
    try {
      const hostId = checkHost(req, res, true);
      if (!hostId) return;
      const b = bodyObj(req);
      const loginReq: HostLoginRequest = {
        mode: b.mode === 'browser' || b.mode === 'device' || b.mode === 'api_key' || b.mode === 'code' ? b.mode : undefined,
        apiKey: typeof b.apiKey === 'string' ? b.apiKey : undefined,
        modelId: typeof b.modelId === 'string' ? b.modelId : undefined,
        authCode: typeof b.authCode === 'string' ? b.authCode : undefined,
      };
      const result = await hostSetup.loginHost(hostId, serverOriginOf(req), loginReq);
      let status = 200;
      if (result.handshakeVerified === false) status = 502;
      else if (!result.ok) {
        if (loginReq.mode === 'code') status = /请输入/.test(result.message) ? 400 : 200;
        else if (loginReq.mode === 'api_key' || hostId === 'deepseek_harness') {
          status = /请输入|格式无效/.test(result.message) ? 400 : /\b401\b|unauthorized|invalid.*key|authentication/i.test(result.message) ? 401 : 422;
        }
      }
      res.status(status).json(result);
    } catch (err) { next(err); }
  });

  router.get('/mcp/install-guide', (req: Request, res: Response) => {
    res.json(buildPluginInstallGuide({
      serverOrigin: serverOriginOf(req),
      repoRoot: packageRoot,
      baseDataDir: fallbackDataDir,
      homeDir: resolvedHomeDir,
      nodeExecPath: envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() || process.execPath,
      electronExecPath: envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim(),
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      includeTokenPlaceholder: Boolean(envSource.FIELDNOTES_MCP_TOKEN?.trim()),
      env: envSource,
      ensureLaunchers: false,
    }));
  });

  router.get('/mcp/skill', async (_req: Request, res: Response) => {
    try {
      const content = await fs.readFile(resolveSkillMarkdownFile(envSource), 'utf8');
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.send(content);
    } catch {
      res.status(404).json({ errorCode: 'SKILL_NOT_FOUND', message: 'Portable SKILL.md bundle not found.' });
    }
  });

  router.post('/mcp', async (req: Request, res: Response) => {
    const cloudAuthActive = isCloudAuthEnabled(envSource);
    const configuredToken = envSource.FIELDNOTES_MCP_TOKEN?.trim() || '';
    const providedToken = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? '').trim())?.[1]?.trim() || '';
    const sendRpcErr = (httpStatus: number, id: string | number | null, code: number, message: string) =>
      res.status(httpStatus).json({ jsonrpc: '2.0', id, error: { code, message } });

    let mcpAuthUser: { uid: string; email?: string | null } | null = null;
    if (
      providedToken.startsWith(GUEST_TOKEN_PREFIX) ||
      getActiveGuestUid() ||
      (req as CloudAuthRequest).cloudUser?.isGuest
    ) {
      return sendRpcErr(401, null, -32001, 'Unauthorized MCP access: guest tokens are not allowed.');
    }
    if (providedToken) {
      const personal = await resolvePersonalMcpToken(deps.db, providedToken);
      if (personal) mcpAuthUser = personal;
      else if (configuredToken && constantTimeMatch(configuredToken, providedToken)) {
        if (cloudAuthActive) {
          mcpAuthUser = { uid: (await resolveAdminUidByEmail(deps.db, envSource.FIELDNOTES_ADMIN_EMAIL)) || '__legacy_team_only__', email: envSource.FIELDNOTES_ADMIN_EMAIL?.trim() || null };
        }
      } else return sendRpcErr(401, null, -32001, 'Unauthorized MCP access.');
    } else if (cloudAuthActive || configuredToken) {
      sendRpcErr(401, null, -32001, 'Unauthorized MCP access.');
      return;
    } else if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendRpcErr(403, null, -32001, 'MCP endpoint accepts loopback requests only unless FIELDNOTES_MCP_TOKEN is configured.');
      return;
    }

    const rpc = req.body as { id?: string | number | null; method?: string; params?: Record<string, unknown> } | null;
    if (!rpc || typeof rpc !== 'object' || typeof rpc.method !== 'string') {
      sendRpcErr(400, null, -32600, 'Invalid JSON-RPC 2.0 request.');
      return;
    }
    const id = rpc.id ?? null;
    const dispatcher = createHostPluginMcpDispatcher({
      db: deps.db,
      eventBus: deps.eventBus,
      projectMirror: deps.projectMirror,
      viewerOrigin: serverOriginOf(req),
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      authUser: mcpAuthUser,
    });

    if (rpc.method === 'initialize') {
      res.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }, serverInfo: { name: 'fieldnotes-mcp', version: '1.0.0' } } });
    } else if (rpc.method === 'notifications/initialized' || rpc.method === 'ping') {
      res.json({ jsonrpc: '2.0', id, result: {} });
    } else if (rpc.method === 'tools/list') {
      res.json({ jsonrpc: '2.0', id, result: { tools: dispatcher.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } });
    } else if (rpc.method === 'resources/list') {
      res.json({ jsonrpc: '2.0', id, result: { resources: [{ uri: 'fieldnotes://skill/SKILL.md', name: 'FieldNotes Universal Research Workflow Skill', description: 'Complete 3-stage Curate -> Ontology -> Graph protocol for Codex, Antigravity, Claude Code, and DeepSeek Harness.', mimeType: 'text/markdown' }] } });
    } else if (rpc.method === 'resources/read') {
      const uri = typeof rpc.params?.uri === 'string' ? rpc.params.uri : '';
      if (uri !== 'fieldnotes://skill/SKILL.md') return sendRpcErr(200, id, -32002, `Resource not found: ${uri}`);
      const text = await fs.readFile(resolveSkillMarkdownFile(envSource), 'utf8').catch(() => '# FieldNotes Skill');
      res.json({ jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'text/markdown', text }] } });
    } else if (rpc.method === 'tools/call') {
      const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const rawArgs = rpc.params?.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments) ? (rpc.params.arguments as Record<string, unknown>) : {};
      const outcome = await dispatcher.executeTool(toolName, rawArgs);
      res.json({ jsonrpc: '2.0', id, result: { isError: !outcome.ok, content: [{ type: 'text', text: JSON.stringify(outcome.result) }] } });
    } else {
      sendRpcErr(200, id, -32601, `Method "${rpc.method}" not found.`);
    }
  });

  router.get('/projects/:projectId/events', (req: Request, res: Response) => {
    const projectId = String(req.params.projectId ?? '').trim();
    const guestUid = getActiveGuestUid() ?? ((req as CloudAuthRequest).cloudUser?.isGuest ? (req as CloudAuthRequest).cloudUser!.uid : null);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', guestUid ? 'no-store, no-cache, no-transform' : 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const writeEvent = (name: string, payload: unknown) => {
      if (!res.writableEnded && !res.destroyed) res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    writeEvent('connected', { projectId, timestamp: new Date().toISOString() });
    const unsubscribe = deps.eventBus.subscribe(projectId, (evt) => writeEvent(evt.type, evt));
    let streamClosed = false;
    let unregisterGuestSse: (() => void) | null = null;
    const closeStream = () => {
      if (streamClosed) return;
      streamClosed = true;
      clearInterval(heartbeat);
      unsubscribe();
      unregisterGuestSse?.();
      unregisterGuestSse = null;
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };
    if (guestUid) {
      unregisterGuestSse = registerGuestSseDisconnect(guestUid, closeStream);
    }
    const heartbeat = setInterval(() => {
      if (streamClosed || res.writableEnded || res.destroyed) {
        closeStream();
        return;
      }
      const runKeepalive = async () => {
        if (guestUid && deps.guestRuntime?.isSessionActive) {
          const active = await deps.guestRuntime.isSessionActive(guestUid).catch(() => false);
          if (!active) {
            closeStream();
            return;
          }
          void deps.guestRuntime.touchSession?.(guestUid).catch(() => {});
        }
        void deps.guestRuntime?.sweep({ maxSessions: 2, budgetMs: 1500 }).catch(() => {});
        if (!streamClosed && !res.writableEnded && !res.destroyed) {
          res.write(': keepalive\n\n');
        }
      };
      void runKeepalive();
    }, 25_000);
    heartbeat.unref?.();
    req.on('close', closeStream);
  });

  return router;
}
