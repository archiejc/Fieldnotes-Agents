/**
 * Standalone Stdio MCP Server CLI for FieldNotes Plugin Mode.
 * Compatible with Claude Code, OpenAI Codex CLI, Cindy, Cursor,
 * Google Antigravity (`agy`), and DeepSeek Harness.
 *
 * Connects over loopback HTTP to a running FieldNotes instance (`FIELDNOTES_URL`
 * or automatic同源 `baseDataDir/instance.json` discovery). If no live instance
 * owns `baseDataDir` and `FIELDNOTES_AUTO_START` is not `false`, boots an embedded
 * local production/dev server on `127.0.0.1` while coordinating via `startup.lock`
 * so PGlite is never double-opened by two processes.
 *
 * IMPORTANT: Never write logs to stdout — stdout is reserved exclusively for MCP JSON-RPC.
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../app';
import {
  discoverActiveInstance,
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

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

let activeStdioRunner: Promise<void> | null = null;

async function isServerHealthy(baseUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_200);
    timer.unref?.();
    const res = await fetch(`${baseUrl}/api/health`, {
      redirect: 'error',
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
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

    let activeMcpUrl = `${fallbackBaseUrl}/api/mcp`;
    let embeddedClose: (() => Promise<void>) | null = null;
    let cleaningUp = false;

    const cleanupEmbedded = async () => {
      if (cleaningUp || !embeddedClose) return;
      cleaningUp = true;
      const closeFn = embeddedClose;
      embeddedClose = null;
      await closeFn().catch(() => undefined);
    };

    const ensureBackendReady = async (): Promise<string> => {
      // 1. If explicit FIELDNOTES_URL was provided, try it first (+ loopback port fallback).
      if (explicitBaseUrl) {
        if (await isServerHealthy(explicitBaseUrl)) {
          activeMcpUrl = `${explicitBaseUrl}/api/mcp`;
          return activeMcpUrl;
        }
        let loopbackPort = 3000;
        try {
          const parsedUrl = new URL(explicitBaseUrl);
          if (parsedUrl.port) {
            loopbackPort = Number(parsedUrl.port);
          }
        } catch {
          // keep 3000
        }
        const loopbackUrl = `http://127.0.0.1:${loopbackPort}`;
        if (
          loopbackUrl !== explicitBaseUrl &&
          (await isServerHealthy(loopbackUrl))
        ) {
          activeMcpUrl = `${loopbackUrl}/api/mcp`;
          return activeMcpUrl;
        }
      } else {
        // 2. Discover running FieldNotes desktop/CLI instance sharing the same data dir (Scene 1).
        const discovered = await discoverActiveInstance(baseDataDir);
        if (discovered) {
          activeMcpUrl = discovered.mcpUrl;
          return activeMcpUrl;
        }
        if (await isServerHealthy(fallbackBaseUrl)) {
          activeMcpUrl = `${fallbackBaseUrl}/api/mcp`;
          return activeMcpUrl;
        }
      }

      if (!autoStart) {
        throw new Error(
          `FieldNotes viewer is not reachable at ${fallbackBaseUrl}. Start FieldNotes Desktop or unset FIELDNOTES_AUTO_START=false.`,
        );
      }

      return await withStartupLock(baseDataDir, async () => {
        if (!explicitBaseUrl) {
          const raceWinner = await discoverActiveInstance(baseDataDir);
          if (raceWinner) {
            activeMcpUrl = raceWinner.mcpUrl;
            return activeMcpUrl;
          }
        } else if (await isServerHealthy(explicitBaseUrl)) {
          activeMcpUrl = `${explicitBaseUrl}/api/mcp`;
          return activeMcpUrl;
        }

        let desiredPort = 3000;
        try {
          const parsed = new URL(fallbackBaseUrl);
          if (parsed.port) {
            desiredPort = Number(parsed.port);
          }
        } catch {
          // keep 3000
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
        const appInstance = await createApp({
          httpServer,
          env: envSource,
          dataDir: baseDataDir,
          enableFrontend: true,
          mode: resolvedMode,
          seedOnBoot: true,
          instanceId,
        });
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
            httpServer.off('error', onInitialError);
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
        const endpoint = embeddedClose
          ? activeMcpUrl
          : await ensureBackendReady();
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(req),
        });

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

    await new Promise<void>((resolve) => {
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
              if (defaultFraming === 'content-length' || defaultFraming === 'ndjson') {
                stdout.write('', () => resFlush());
              } else {
                resFlush();
              }
            }).catch(() => undefined);
            process.exit(0);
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

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    const realSelf = fsSync.realpathSync(fileURLToPath(import.meta.url));
    if (realEntry === realSelf) {
      return true;
    }
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes-mcp.mjs' || base === 'fieldnotesmcpcli.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  installStdoutLogGuard(process.stderr);
  startFieldnotesMcpStdio().catch((err) => {
    process.stderr.write(
      `[fieldnotes-mcp] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
