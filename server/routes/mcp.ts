import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { AppDatabase } from '../db/client';
import type { WorkspaceEventBus } from '../events/workspaceBus';
import { buildPluginInstallGuide, type HostLoginRequest } from '../mcp/hostConfigs';
import { createHostPluginMcpDispatcher } from '../mcp/hostPluginTools';
import {
  createHostSetupService,
  type HostSetupService,
} from '../mcp/hostSetupService';
import type { ManageableModelRouter } from '../providers/modelRouter';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import {
  resolvePackageAssetPathFrom,
  resolvePackageRoot,
} from '../runtimePaths';
import {
  isCloudAuthEnabled,
  resolveAdminUidByEmail,
  resolvePersonalMcpToken,
} from '../auth/cloudAuth';

function resolveSkillMarkdownFile(
  envSource: Record<string, string | undefined>,
): string {
  const root = resolvePackageRoot(import.meta.url, envSource);
  const canonical = resolvePackageAssetPathFrom(
    { root },
    'skills',
    'fieldnotes',
    'SKILL.md',
  );
  if (fsSync.existsSync(canonical)) {
    return canonical;
  }
  return resolvePackageAssetPathFrom(
    { root },
    'plugins',
    'fieldnotes-skill',
    'SKILL.md',
  );
}

export interface CreateMcpRouterDeps {
  db: AppDatabase;
  eventBus: WorkspaceEventBus;
  modelRouter?: ManageableModelRouter;
  baseDataDir?: string;
  scratchDir?: string;
  homeDir?: string;
  hostSetupService?: HostSetupService;
  env?: Record<string, string | undefined>;
}

function constantTimeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackAddress(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = rawIp.trim().toLowerCase();
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1' ||
    ip === 'localhost'
  );
}

function isTrustedUiOrLoopback(req: Request): boolean {
  if (req.get('x-requested-with') === 'FieldNotes-UI') return true;
  if (req.get('sec-fetch-site') === 'same-origin') return true;
  return isLoopbackAddress(req.socket.remoteAddress);
}

function resolveRequestOrigin(req: Request): string {
  const host = req.get('host')?.trim() || '127.0.0.1:3000';
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http';
  return `${proto}://${host}`;
}

export function createMcpRouter(deps: CreateMcpRouterDeps): Router {
  const router = Router();
  const envSource = deps.env ?? process.env;
  const packageRoot = resolvePackageRoot(import.meta.url, envSource);
  const resolvedHomeDir =
    deps.homeDir?.trim() || envSource.HOME?.trim() || undefined;
  const fallbackDataDir =
    deps.baseDataDir ?? resolveDefaultRuntimeDataDir(packageRoot, envSource);
  const fallbackScratchDir =
    deps.scratchDir ?? path.join(fallbackDataDir, 'tmp', 'mcp_hosts');

  const hostSetup =
    deps.hostSetupService ??
    createHostSetupService({
      repoRoot: packageRoot,
      baseDataDir: fallbackDataDir,
      scratchDir: fallbackScratchDir,
      homeDir: resolvedHomeDir,
      env: envSource,
      modelRouter: deps.modelRouter,
    });

  /**
   * GET /api/mcp/hosts/status
   * Returns live one-click setup & login status for Codex CLI, Antigravity, Claude Code, and DeepSeek.
   */
  router.get('/mcp/hosts/status', async (req: Request, res: Response, next) => {
    try {
      const serverOrigin =
        envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);
      const status = await hostSetup.getHostsStatus(serverOrigin);
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/mcp/hosts/:hostId/status
   * Lightweight single-host status poll used during interactive in-page account login.
   */
  router.get(
    '/mcp/hosts/:hostId/status',
    async (req: Request, res: Response, next) => {
      try {
        const rawHost = req.params.hostId;
        if (!hostSetup.isValidHostId(rawHost)) {
          res.status(400).json({
            errorCode: 'INVALID_HOST_ID',
            message: `Unsupported agent host "${String(rawHost)}".`,
          });
          return;
        }
        const serverOrigin =
          envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);
        const host = await hostSetup.getSingleHostState(rawHost, serverOrigin);
        res.json({ host });
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /api/mcp/hosts/:hostId/setup
   * One-click automatic deployment of MCP server config + SKILL.md (and optional CLI auto-install).
   */
  router.post(
    '/mcp/hosts/:hostId/setup',
    async (req: Request, res: Response, next) => {
      try {
        if (!isTrustedUiOrLoopback(req)) {
          res.status(403).json({
            errorCode: 'FORBIDDEN',
            message: 'Host plugin deployment requires a same-origin UI or local request.',
          });
          return;
        }
        const rawHost = req.params.hostId;
        if (!hostSetup.isValidHostId(rawHost)) {
          res.status(400).json({
            errorCode: 'INVALID_HOST_ID',
            message: `Unsupported agent host "${String(rawHost)}".`,
          });
          return;
        }
        const body =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
        const autoInstallCli = body.autoInstallCli === true;
        const activateInRouter =
          typeof body.activateInRouter === 'boolean'
            ? body.activateInRouter
            : undefined;
        const serverOrigin =
          envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);
        const result = await hostSetup.setupHost(rawHost, serverOrigin, {
          autoInstallCli,
          activateInRouter,
        });
        const setupStatus =
          result.handshakeVerified === false
            ? 502
            : result.ok === false && activateInRouter === true
              ? 422
              : 200;
        res.status(setupStatus).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /api/mcp/hosts/:hostId/login
   * In-page account authentication for Codex, Antigravity, Claude Code, and DeepSeek.
   */
  router.post(
    '/mcp/hosts/:hostId/login',
    async (req: Request, res: Response, next) => {
      try {
        if (!isTrustedUiOrLoopback(req)) {
          res.status(403).json({
            errorCode: 'FORBIDDEN',
            message: 'Host account login requires a same-origin UI or local request.',
          });
          return;
        }
        const rawHost = req.params.hostId;
        if (!hostSetup.isValidHostId(rawHost)) {
          res.status(400).json({
            errorCode: 'INVALID_HOST_ID',
            message: `Unsupported agent host "${String(rawHost)}".`,
          });
          return;
        }
        const body =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
        const loginReq: HostLoginRequest = {
          mode:
            body.mode === 'browser' ||
            body.mode === 'device' ||
            body.mode === 'api_key' ||
            body.mode === 'code'
              ? body.mode
              : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
          authCode:
            typeof body.authCode === 'string' ? body.authCode : undefined,
        };
        const serverOrigin =
          envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);
        const result = await hostSetup.loginHost(
          rawHost,
          serverOrigin,
          loginReq,
        );
        let loginStatus = 200;
        if (result.handshakeVerified === false) {
          loginStatus = 502;
        } else if (!result.ok) {
          if (loginReq.mode === 'code') {
            loginStatus = /请输入/.test(result.message) ? 400 : 200;
          } else if (
            loginReq.mode === 'api_key' ||
            rawHost === 'deepseek_harness'
          ) {
            if (/请输入|格式无效/.test(result.message)) {
              loginStatus = 400;
            } else if (
              /\b401\b|unauthorized|invalid.*key|authentication/i.test(
                result.message,
              )
            ) {
              loginStatus = 401;
            } else {
              loginStatus = 422;
            }
          }
        }
        res.status(loginStatus).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * GET /api/mcp/install-guide
   * Returns ready-to-copy MCP & SKILL.md configs for Codex CLI, Antigravity (agy),
   * Claude Code, and DeepSeek Harness, plus local PP-Structure service guidance.
   */
  router.get('/mcp/install-guide', (req: Request, res: Response) => {
    const serverOrigin =
      envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);
    const guide = buildPluginInstallGuide({
      serverOrigin,
      repoRoot: packageRoot,
      baseDataDir: fallbackDataDir,
      homeDir: resolvedHomeDir,
      nodeExecPath:
        envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() || process.execPath,
      electronExecPath: envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim(),
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      includeTokenPlaceholder: Boolean(envSource.FIELDNOTES_MCP_TOKEN?.trim()),
      env: envSource,
      ensureLaunchers: false,
    });
    res.json(guide);
  });

  /**
   * GET /api/mcp/skill
   * Returns the portable universal SKILL.md markdown bundle.
   */
  router.get('/mcp/skill', async (_req: Request, res: Response) => {
    try {
      const content = await fs.readFile(resolveSkillMarkdownFile(envSource), 'utf8');
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.send(content);
    } catch {
      res.status(404).json({
        errorCode: 'SKILL_NOT_FOUND',
        message: 'Portable SKILL.md bundle not found.',
      });
    }
  });

  /**
   * POST /api/mcp
   * Persistent Streamable HTTP JSON-RPC 2.0 MCP endpoint for external host agents
   * (Codex CLI, Antigravity, Claude Code, DeepSeek Harness) and `server/mcp/fieldnotesMcpCli.ts`.
   *
   * Security:
   * - If `FIELDNOTES_MCP_TOKEN` is configured, requires `Authorization: Bearer <token>` (timingSafeEqual).
   * - Otherwise restricts access strictly to loopback (`127.0.0.1` / `::1`).
   */
  router.post('/mcp', async (req: Request, res: Response) => {
    const cloudAuthActive = isCloudAuthEnabled(envSource);
    const configuredToken = envSource.FIELDNOTES_MCP_TOKEN?.trim() || '';
    const authHeader = String(req.headers.authorization ?? '');
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const providedToken = bearerMatch?.[1]?.trim() || '';

    let mcpAuthUser: { uid: string; email?: string | null } | null = null;
    if (providedToken) {
      const personalUser = await resolvePersonalMcpToken(deps.db, providedToken);
      if (personalUser) {
        mcpAuthUser = personalUser;
      } else if (configuredToken && constantTimeMatch(configuredToken, providedToken)) {
        if (cloudAuthActive) {
          const adminUid = await resolveAdminUidByEmail(
            deps.db,
            envSource.FIELDNOTES_ADMIN_EMAIL,
          );
          mcpAuthUser = {
            uid: adminUid || '__legacy_team_only__',
            email: envSource.FIELDNOTES_ADMIN_EMAIL?.trim() || null,
          };
        }
      } else {
        res.status(401).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized MCP access.' },
        });
        return;
      }
    } else if (cloudAuthActive || configuredToken) {
      res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized MCP access.' },
      });
      return;
    } else if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message:
            'MCP endpoint accepts loopback requests only unless FIELDNOTES_MCP_TOKEN is configured.',
        },
      });
      return;
    }

    const rpc = req.body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    } | null;

    if (!rpc || typeof rpc !== 'object' || typeof rpc.method !== 'string') {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      });
      return;
    }

    const id = rpc.id ?? null;
    const method = rpc.method;
    const viewerOrigin =
      envSource.FIELDNOTES_PUBLIC_URL?.trim() || resolveRequestOrigin(req);

    const dispatcher = createHostPluginMcpDispatcher({
      db: deps.db,
      eventBus: deps.eventBus,
      viewerOrigin,
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      authUser: mcpAuthUser,
    });

    if (method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: 'fieldnotes-mcp',
            version: '1.0.0',
          },
        },
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'ping') {
      res.json({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: dispatcher.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      });
      return;
    }

    if (method === 'resources/list') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: 'fieldnotes://skill/SKILL.md',
              name: 'FieldNotes Universal Research Workflow Skill',
              description:
                'Complete 3-stage Curate -> Ontology -> Graph protocol for Codex, Antigravity, Claude Code, and DeepSeek Harness.',
              mimeType: 'text/markdown',
            },
          ],
        },
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = typeof rpc.params?.uri === 'string' ? rpc.params.uri : '';
      if (uri === 'fieldnotes://skill/SKILL.md') {
        const text = await fs.readFile(resolveSkillMarkdownFile(envSource), 'utf8').catch(() => '# FieldNotes Skill');
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: 'text/markdown',
                text,
              },
            ],
          },
        });
        return;
      }
      res.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const rawArgs =
        rpc.params?.arguments &&
        typeof rpc.params.arguments === 'object' &&
        !Array.isArray(rpc.params.arguments)
          ? (rpc.params.arguments as Record<string, unknown>)
          : {};
      const outcome = await dispatcher.executeTool(toolName, rawArgs);
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          isError: !outcome.ok,
          content: [
            {
              type: 'text',
              text: JSON.stringify(outcome.result),
            },
          ],
        },
      });
      return;
    }

    res.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method "${method}" not found.` },
    });
  });

  /**
   * GET /api/projects/:projectId/events
   * Live SSE stream so browser viewers (IDE built-in browser / Chrome) update immediately
   * whenever Codex, Antigravity, Claude Code, or DeepSeek Harness writes via MCP.
   */
  router.get('/projects/:projectId/events', (req: Request, res: Response) => {
    const projectId = String(req.params.projectId ?? '').trim();
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (eventName: string, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    writeEvent('connected', {
      projectId,
      timestamp: new Date().toISOString(),
    });

    const unsubscribe = deps.eventBus.subscribe(projectId, (evt) => {
      writeEvent(evt.type, evt);
    });

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(': keepalive\n\n');
    }, 25_000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return router;
}
