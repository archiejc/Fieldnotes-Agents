/**
 * Zero-side-effect core runtime for the FieldNotes Stdio MCP Server.
 * Imported by both `server/mcp/fieldnotesMcpCli.ts` and `server/cli/fieldnotesCliRuntime.ts`
 * so bundling `fieldnotes.mjs` never pulls in a second top-level entrypoint.
 *
 * IMPORTANT: Never write logs to stdout — stdout is reserved exclusively for MCP JSON-RPC.
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { AppInstance } from '../app';
import { inspectPgdataLock, isPgliteVirtualUri, PgdataLockError } from '../db/client';
import {
  computeDataDirHash,
  discoverActiveInstance,
  isStrictLoopbackHost,
  probeFieldnotesInstance,
  removeInstanceRecordIfOwned,
  withStartupLock,
  writeInstanceRecord,
} from '../instanceRegistry';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { resolvePackageAssetPath, resolvePackageRoot } from '../runtimePaths';
import {
  createMcpFrameParser,
  encodeMcpFrame,
  installStdoutLogGuard,
  type McpFrameStyle,
} from './mcpStdioFraming';

export interface StartFieldnotesMcpStdioOptions {
  autoStart?: boolean;
  env?: Record<string, string | undefined>;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  exitOnEnd?: boolean;
}

export class FatalMcpStartupError extends Error {
  readonly code: string;

  constructor(message: string, code = 'EFATALMCP') {
    super(message);
    this.name = 'FatalMcpStartupError';
    this.code = code;
  }
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

let activeStdioRunner: Promise<void> | null = null;

function resolveEffectivePgDataDir(
  baseDataDir: string,
  envSource: Record<string, string | undefined>,
): string {
  const rawPgDataDir = envSource.FIELDNOTES_PGDATA_DIR?.trim() || '';
  if (!rawPgDataDir) {
    return path.join(baseDataDir, 'pgdata');
  }
  if (isPgliteVirtualUri(rawPgDataDir)) {
    return rawPgDataDir;
  }
  if (path.isAbsolute(rawPgDataDir)) {
    return rawPgDataDir;
  }
  const hasExplicitDataDir = Boolean(
    envSource.FIELDNOTES_DATA_DIR?.trim() || envSource.DATA_DIR?.trim(),
  );
  return hasExplicitDataDir
    ? path.resolve(baseDataDir, rawPgDataDir)
    : path.resolve(rawPgDataDir);
}

export async function probeExplicitFieldnotesUrl(
  rawUrl: string,
  opts?: { timeoutMs?: number; fetchFn?: typeof fetch },
): Promise<{
  ok: boolean;
  isLoopback: boolean;
  origin: string;
  mcpUrl: string;
  reason?: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FatalMcpStartupError(
      `Malformed FIELDNOTES_URL "${rawUrl}".`,
      'EINVALIDURL',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FatalMcpStartupError(
      `Unsupported FIELDNOTES_URL protocol "${parsed.protocol}".`,
      'EINVALIDURL',
    );
  }

  const timeoutMs = opts?.timeoutMs ?? 1_000;
  const isLoopback = isStrictLoopbackHost(parsed.hostname);
  let altLoopback: string | null = null;
  if (isLoopback) {
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 3000;
    const candidate = `http://127.0.0.1:${port}`;
    if (candidate !== parsed.origin) {
      altLoopback = candidate;
    }
  }

  const [directProbe, altProbe] = await Promise.all([
    probeFieldnotesInstance(parsed.origin, {
      timeoutMs,
      fetchFn: opts?.fetchFn,
    }),
    altLoopback
      ? probeFieldnotesInstance(altLoopback, {
          timeoutMs,
          fetchFn: opts?.fetchFn,
        })
      : Promise.resolve(null),
  ]);

  if (directProbe.ok) {
    return {
      ok: true,
      isLoopback,
      origin: directProbe.origin,
      mcpUrl: `${directProbe.origin}/api/mcp`,
    };
  }

  if (altProbe?.ok) {
    return {
      ok: true,
      isLoopback: true,
      origin: altProbe.origin,
      mcpUrl: `${altProbe.origin}/api/mcp`,
    };
  }

  return {
    ok: false,
    isLoopback,
    origin: parsed.origin,
    mcpUrl: '',
    reason: directProbe.reason,
  };
}

export async function startFieldnotesMcpStdio(
  options: StartFieldnotesMcpStdioOptions = {},
): Promise<void> {
  const stderr = options.stderr ?? process.stderr;
  installStdoutLogGuard(stderr);

  const isDefaultProcessStdio =
    !options.stdin && !options.stdout && options.exitOnEnd !== false;
  if (isDefaultProcessStdio && activeStdioRunner) {
    return activeStdioRunner;
  }

  const runPromise = (async () => {
    const envSource = options.env ?? process.env;
    const stdin = options.stdin ?? process.stdin;
    const stdout = options.stdout ?? process.stdout;
    const exitOnEnd = options.exitOnEnd ?? true;

    const explicitBaseUrl = (envSource.FIELDNOTES_URL ?? '')
      .trim()
      .replace(/\/+$/, '');
    const fallbackBaseUrl = explicitBaseUrl || 'http://127.0.0.1:3000';
    const mcpToken = envSource.FIELDNOTES_MCP_TOKEN?.trim() || '';
    const autoStart =
      options.autoStart ?? envSource.FIELDNOTES_AUTO_START !== 'false';

    const packageRoot = resolvePackageRoot(import.meta.url, envSource);
    const baseDataDir = path.resolve(
      resolveDefaultRuntimeDataDir(packageRoot, envSource),
    );
    const expectedDataDirHash = computeDataDirHash(baseDataDir);
    const pgDataDir = resolveEffectivePgDataDir(baseDataDir, envSource);
    const usesLocalDiskPglite =
      !isPgliteVirtualUri(pgDataDir) && !(envSource.DATABASE_URL ?? '').trim();

    let activeMcpUrl = `${fallbackBaseUrl}/api/mcp`;
    let verifiedExternalMcpUrl: string | null = null;
    let embeddedClose: (() => Promise<void>) | null = null;
    let cleaningUp = false;
    let fatalStartupError: FatalMcpStartupError | null = null;

    const cleanupEmbedded = async () => {
      if (cleaningUp || !embeddedClose) return;
      cleaningUp = true;
      const closeFn = embeddedClose;
      embeddedClose = null;
      await closeFn().catch(() => undefined);
    };

    const ensureBackendReady = async (): Promise<string> => {
      // 1. If explicit FIELDNOTES_URL was provided, probe and verify FieldNotes identity.
      if (explicitBaseUrl) {
        const explicitProbe = await probeExplicitFieldnotesUrl(explicitBaseUrl, {
          timeoutMs: 1_000,
        });
        if (explicitProbe.ok) {
          activeMcpUrl = explicitProbe.mcpUrl;
          return activeMcpUrl;
        }
        // Non-loopback remote URL unreachable or invalid -> fail closed, NEVER start local DB.
        if (!explicitProbe.isLoopback) {
          throw new FatalMcpStartupError(
            `Remote FIELDNOTES_URL (${explicitBaseUrl}) is unreachable or failed FieldNotes identity verification${
              explicitProbe.reason ? `: ${explicitProbe.reason}` : '.'
            }`,
            'EREMOTEUNREACHABLE',
          );
        }
        // Loopback FIELDNOTES_URL unreachable (e.g. Desktop moved to dynamic port):
        // ALWAYS re-discover same-baseDataDir instance BEFORE attempting to start a second DB!
        const discovered = await discoverActiveInstance(baseDataDir, {
          timeoutMs: 1_000,
        });
        if (discovered) {
          activeMcpUrl = discovered.mcpUrl;
          return activeMcpUrl;
        }
      } else {
        // 2. Discover running FieldNotes desktop/CLI instance sharing the same data dir.
        const discovered = await discoverActiveInstance(baseDataDir, {
          timeoutMs: 1_000,
        });
        if (discovered) {
          activeMcpUrl = discovered.mcpUrl;
          return activeMcpUrl;
        }
        const defaultProbe = await probeFieldnotesInstance(fallbackBaseUrl, {
          expectedDataDirHash,
          timeoutMs: 1_000,
        });
        if (defaultProbe.ok) {
          activeMcpUrl = `${defaultProbe.origin}/api/mcp`;
          return activeMcpUrl;
        }
      }

      if (usesLocalDiskPglite) {
        const preLock = inspectPgdataLock(pgDataDir);
        if (preLock.locked) {
          // Give a concurrent peer that holds pgdata lock a brief chance if instance.json just appeared
          const retryDiscovered = await discoverActiveInstance(baseDataDir, {
            timeoutMs: 1_000,
          });
          if (retryDiscovered) {
            activeMcpUrl = retryDiscovered.mcpUrl;
            return activeMcpUrl;
          }
          throw new FatalMcpStartupError(
            `FieldNotes database at "${pgDataDir}" is already locked by process PID ${preLock.holderPid ?? 'unknown'} without a matching reachable HTTP instance. Refusing to double-open PGlite.`,
            'EPGDATALOCKED',
          );
        }
      }

      if (!autoStart) {
        throw new FatalMcpStartupError(
          `FieldNotes viewer is not reachable at ${fallbackBaseUrl} (data=${baseDataDir}). Start FieldNotes Desktop or unset FIELDNOTES_AUTO_START=false.`,
          'ENOAUTOSTART',
        );
      }

      return await withStartupLock(baseDataDir, async () => {
        if (explicitBaseUrl) {
          const explicitRaceProbe =
            await probeExplicitFieldnotesUrl(explicitBaseUrl);
          if (explicitRaceProbe.ok) {
            activeMcpUrl = explicitRaceProbe.mcpUrl;
            return activeMcpUrl;
          }
        }

        // Always re-check same-dataDir active instance inside startup.lock before creating PGlite.
        const raceWinner = await discoverActiveInstance(baseDataDir);
        if (raceWinner) {
          activeMcpUrl = raceWinner.mcpUrl;
          return activeMcpUrl;
        }

        if (!explicitBaseUrl) {
          const defaultRaceProbe = await probeFieldnotesInstance(
            fallbackBaseUrl,
            {
              expectedDataDirHash,
              timeoutMs: 1_200,
            },
          );
          if (defaultRaceProbe.ok) {
            activeMcpUrl = `${defaultRaceProbe.origin}/api/mcp`;
            return activeMcpUrl;
          }
        }

        if (usesLocalDiskPglite) {
          const pgLock = inspectPgdataLock(pgDataDir);
          if (pgLock.locked) {
            throw new FatalMcpStartupError(
              `FieldNotes database at "${pgDataDir}" is locked by active process PID ${pgLock.holderPid ?? 'unknown'}. Refusing to double-open PGlite.`,
              'EPGDATALOCKED',
            );
          }
        }

        let desiredPort = explicitBaseUrl ? 0 : 3000;
        const explicitBindPort = envSource.FIELDNOTES_MCP_BIND_PORT?.trim();
        if (explicitBindPort !== undefined && explicitBindPort !== '') {
          const parsedPort = Number(explicitBindPort);
          if (Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535) {
            desiredPort = parsedPort;
          }
        } else if (!explicitBaseUrl) {
          try {
            const parsed = new URL(fallbackBaseUrl);
            if (parsed.port) {
              desiredPort = Number(parsed.port);
            }
          } catch {
            // keep 3000
          }
        }

        const distIndexPath = resolvePackageAssetPath('dist', 'index.html');
        const resolvedMode =
          envSource.NODE_ENV?.trim() === 'development'
            ? 'development'
            : fsSync.existsSync(distIndexPath)
              ? 'production'
              : 'development';

        const instanceId = crypto.randomUUID();
        const httpServer = http.createServer();
        let appInstance: AppInstance;
        try {
          const { createApp } = await import('../app');
          appInstance = await createApp({
            httpServer,
            env: envSource,
            dataDir: baseDataDir,
            enableFrontend: true,
            mode: resolvedMode,
            seedOnBoot: true,
            instanceId,
          });
        } catch (err) {
          if (
            err instanceof PgdataLockError ||
            (err as { code?: unknown } | null)?.code === 'EPGDATALOCKED'
          ) {
            throw new FatalMcpStartupError(
              err instanceof Error ? err.message : String(err),
              'EPGDATALOCKED',
            );
          }
          throw err;
        }
        httpServer.on('request', appInstance.app);

        await new Promise<void>((resolve, reject) => {
          const onInitialError = () => {
            httpServer.once('error', reject);
            httpServer.listen(0, '127.0.0.1', () => {
              httpServer.off('error', reject);
              resolve();
            });
          };
          httpServer.once('error', onInitialError);
          httpServer.listen(desiredPort, '127.0.0.1', () => {
            httpServer.off('error', reject);
            resolve();
          });
        }).catch(async (err) => {
          await appInstance.close().catch(() => undefined);
          throw err;
        });

        const addr = httpServer.address() as AddressInfo | null;
        const boundPort = addr?.port ?? desiredPort;
        const origin = `http://127.0.0.1:${boundPort}`;
        activeMcpUrl = `${origin}/api/mcp`;

        writeInstanceRecord(baseDataDir, {
          app: 'fieldnotes',
          instanceId: appInstance.instanceId,
          pid: process.pid,
          host: '127.0.0.1',
          port: boundPort,
          origin,
          dataDirHash: appInstance.dataDirHash,
          role: 'mcp',
          frontendEnabled: true,
          startedAt: new Date().toISOString(),
        });

        stderr.write(
          `[fieldnotes-mcp] Embedded local viewer started at ${origin} (mode=${resolvedMode})\n`,
        );

        embeddedClose = async () => {
          removeInstanceRecordIfOwned(
            appInstance.paths.baseDataDir,
            appInstance.instanceId,
          );
          await new Promise<void>((resolve) => {
            httpServer.close(() => resolve());
            httpServer.closeIdleConnections?.();
            httpServer.closeAllConnections?.();
          });
          await appInstance.closeFrontend().catch(() => undefined);
          await appInstance.close().catch(() => undefined);
        };

        return activeMcpUrl;
      });
    };

    const writeResponse = (payload: unknown, framing: McpFrameStyle) => {
      stdout.write(encodeMcpFrame(payload, framing), 'utf8');
    };

    const forwardRpc = async (
      req: JsonRpcRequest,
      framing: McpFrameStyle,
    ): Promise<void> => {
      const isNotification = req.id === undefined || req.id === null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(mcpToken ? { Authorization: `Bearer ${mcpToken}` } : {}),
      };

      try {
        let endpoint = embeddedClose
          ? activeMcpUrl
          : (verifiedExternalMcpUrl ?? (await ensureBackendReady()));
        if (!embeddedClose) {
          verifiedExternalMcpUrl = endpoint;
        }
        let res: Response;
        try {
          res = await fetch(endpoint, {
            method: 'POST',
            redirect: 'error',
            headers,
            body: JSON.stringify(req),
          });
        } catch (fetchErr) {
          if (!embeddedClose && verifiedExternalMcpUrl) {
            verifiedExternalMcpUrl = null;
            endpoint = await ensureBackendReady();
            if (!embeddedClose) {
              verifiedExternalMcpUrl = endpoint;
            }
            res = await fetch(endpoint, {
              method: 'POST',
              redirect: 'error',
              headers,
              body: JSON.stringify(req),
            });
          } else {
            throw fetchErr;
          }
        }

        if (isNotification) return;

        const text = await res.text();
        if (!text.trim()) {
          writeResponse(
            {
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32603,
                message: `Empty response from FieldNotes MCP endpoint (HTTP ${res.status}).`,
              },
            },
            framing,
          );
          return;
        }

        const parsed = JSON.parse(text) as Record<string, unknown>;
        writeResponse(
          {
            ...parsed,
            jsonrpc: '2.0',
            id: req.id,
          },
          framing,
        );
      } catch (err) {
        if (err instanceof FatalMcpStartupError) {
          fatalStartupError = err;
          stderr.write(`[fieldnotes-mcp] ${err.message}\n`);
        }
        if (isNotification) return;
        writeResponse(
          {
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          },
          framing,
        );
      }
    };

    let queue = Promise.resolve();
    let defaultFraming: McpFrameStyle = 'ndjson';

    const parser = createMcpFrameParser(
      (frame) => {
        defaultFraming = frame.framing;
        if (
          frame.payload &&
          typeof frame.payload === 'object' &&
          !Array.isArray(frame.payload)
        ) {
          queue = queue.then(() =>
            forwardRpc(frame.payload as JsonRpcRequest, frame.framing),
          );
        }
      },
      (err) => {
        stderr.write(
          `[fieldnotes-mcp] Ignored malformed JSON-RPC frame: ${err.message}\n`,
        );
      },
    );

    const onSignal = () => {
      void cleanupEmbedded().finally(() => {
        if (exitOnEnd) {
          process.exit(0);
        }
      });
    };

    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);

    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer | string) => {
        parser.push(chunk);
      };

      const onEnd = () => {
        parser.flush();
        void queue.finally(async () => {
          process.off('SIGTERM', onSignal);
          process.off('SIGINT', onSignal);
          await cleanupEmbedded();
          if (exitOnEnd) {
            // Ensure stdout buffer flushes before exiting
            await new Promise<void>((resFlush) => {
              if (
                defaultFraming === 'content-length' ||
                defaultFraming === 'ndjson'
              ) {
                stdout.write('', () => resFlush());
              } else {
                resFlush();
              }
            }).catch(() => undefined);
            process.exit(fatalStartupError ? 1 : 0);
          }
          if (fatalStartupError) {
            reject(fatalStartupError);
            return;
          }
          resolve();
        });
      };

      stdin.on('data', onData);
      stdin.once('end', onEnd);
    });
  })();

  if (isDefaultProcessStdio) {
    activeStdioRunner = runPromise.finally(() => {
      activeStdioRunner = null;
    });
  }

  return runPromise;
}
