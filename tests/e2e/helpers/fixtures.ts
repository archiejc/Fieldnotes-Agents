import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';
import { createApiClient, type OpaqueApiClient } from './apiClient';
import { createMockCodexCli, type MockCodexHandle } from './mockCodexCli';
import { startMockLlmServer, type MockLlmServerHandle } from './mockLlmServer';
import {
  createWorkerScratchDir,
  spawnFieldnotesServer,
  type RunningServerHandle,
  type SpawnServerOptions,
} from './serverHarness';

export interface FieldnotesFixtures {
  scratchDir: string;
  mockLlm: MockLlmServerHandle;
  mockCodex: MockCodexHandle;
  /** Live Fieldnotes server pre-configured with mockLlm across all 4 capability slots */
  appServer: RunningServerHandle;
  /** Typed opaque-box REST/Range/SSE client bound to appServer.origin */
  api: OpaqueApiClient;
  /** Factory to boot an isolated unconfigured or custom-env server (auto-cleaned after test) */
  spawnIsolatedServer: (opts?: SpawnServerOptions) => Promise<RunningServerHandle>;
}

export const test = base.extend<FieldnotesFixtures>({
  scratchDir: async ({}, use, testInfo) => {
    const dir = createWorkerScratchDir(`pw-w${testInfo.workerIndex}`);
    try {
      await use(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },

  mockLlm: async ({}, use) => {
    const server = await startMockLlmServer();
    try {
      await use(server);
    } finally {
      await server.close();
    }
  },

  mockCodex: async ({ scratchDir, mockLlm }, use) => {
    const codex = createMockCodexCli({
      scratchDir,
      mockLlmOrigin: mockLlm.origin,
    });
    await use(codex);
  },

  appServer: async ({ scratchDir, mockLlm, mockCodex }, use) => {
    const srv = await spawnFieldnotesServer({
      scratchParentDir: scratchDir,
      mockCodex,
      preconfigureMockLlm: mockLlm,
    });
    try {
      await use(srv);
    } finally {
      await srv.dispose();
    }
  },

  api: async ({ appServer }, use) => {
    await use(createApiClient(appServer.origin));
  },

  spawnIsolatedServer: async ({ scratchDir, mockCodex }, use) => {
    const spawned: RunningServerHandle[] = [];
    const factory = async (
      opts: SpawnServerOptions = {},
    ): Promise<RunningServerHandle> => {
      const srv = await spawnFieldnotesServer({
        scratchParentDir: scratchDir,
        mockCodex: opts.mockCodex !== undefined ? opts.mockCodex : mockCodex,
        ...opts,
      });
      spawned.push(srv);
      return srv;
    };

    try {
      await use(factory);
    } finally {
      for (const srv of spawned.reverse()) {
        await srv.dispose().catch(() => undefined);
      }
    }
  },
});

export { expect };

export type {
  FailedStartupResult,
  RunningServerHandle,
  SpawnServerOptions,
} from './serverHarness';
export {
  ServerStartupError,
  allocateFreePort,
  assertNonSystemScratchPath,
  configureServerWithMockLlm,
  createWorkerScratchDir,
  resolveScratchRoot,
  spawnFieldnotesServer,
  spawnServerExpectingFailure,
} from './serverHarness';
export type {
  MockLlmMode,
  MockLlmRecordedRequest,
  MockLlmServerHandle,
} from './mockLlmServer';
export {
  computeTopicSensitiveEmbedding,
  cosineSimilarity,
  normalizeVectorTo768,
  startMockLlmServer,
} from './mockLlmServer';
export type {
  MockCodexHandle,
  MockCodexInvocation,
  MockCodexState,
} from './mockCodexCli';
export { createMockCodexCli } from './mockCodexCli';
export type {
  MediaFixturePayload,
  Mp4FixtureOptions,
  PdfFixtureOptions,
  PlaywrightFilePayload,
  PngFixtureOptions,
  PngHighlightBox,
  WavFixtureOptions,
} from './mediaFixtures';
export {
  computePngCrc32,
  createCorruptedFixture,
  createMp4Buffer,
  createMp4Fixture,
  createPdfBuffer,
  createPdfFixture,
  createPngBuffer,
  createPngFixture,
  createWavBuffer,
  createWavFixture,
  createZeroByteFixture,
} from './mediaFixtures';
export type {
  OpaqueApiClient,
  RawApiResult,
  UploadSourceInput,
} from './apiClient';
export { ApiHttpError, createApiClient } from './apiClient';
export type {
  RecordedSseEvent,
  SidekickSseRunResult,
  StreamSidekickOptions,
} from './sseClient';
export { parseSingleSseBlock, streamSidekickSse } from './sseClient';
export * from './uiSelectors';
export * from './wireTypes';
