import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3';
import { eq, sql } from 'drizzle-orm';
import express from 'express';
import { createCloudAuthRouterAndMiddleware } from '../../auth/cloudAuth';
import { createDatabase, schema, type AppDatabase } from '../../db/client';
import { seedCase04, seedCase04IfEmpty } from '../../db/seedCase04';
import { createBlankProject, deleteProject, exportProjectBundle, importProjectBundle } from '../../db/workspaceHydrator';
import { createWorkspaceEventBus } from '../../events/workspaceBus';
import { createGuestSessionStore } from '../guestSessions';
import { createMcpRouter } from '../../routes/mcp';
import { evictPdfPageCacheForProjects } from '../../routes/sources';
import { recordSkillRun } from '../../skills/shared';
import {
  BlobDeletionError,
  LocalFsBlobStorage,
  S3PresignedBlobStorage,
  type BlobStorageAdapter,
} from '../../storage/blobStorage';
import type { ManageableModelRouter } from '../../providers/modelRouter';
import { GuestError, readGuestLimitsConfig } from '../contract';
import { createGuestRuntime } from '../guestPurge';
import {
  abortAllGuestWork,
  consumeGuestModelCalls,
  consumeGuestUploadBytes,
  extractPgRows,
  getActiveGuestUid,
  registerGuestAbortController,
  registerGuestSseDisconnect,
  runInGuestContext,
  wrapBlobStorageForGuests,
  wrapModelRouterForGuests,
} from '../guestWork';

const BUSINESS_TABLES = [
  'projects',
  'sources',
  'source_anchors',
  'project_themes',
  'data_slices',
  'ontology_entity_types',
  'ontology_relation_types',
  'ontology_lenses',
  'lens_type_memberships',
  'canonical_nodes',
  'entity_mentions',
  'relation_triples',
  'triple_slices',
  'user_graph_overrides',
  'artifacts',
  'agent_messages',
  'agent_skill_runs',
  'provider_profiles',
  'task_model_bindings',
  'user_mcp_tokens',
] as const;

function makeGuestUid(): string {
  return `guest_${crypto.randomUUID()}`;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

async function insertGuestSession(
  db: AppDatabase,
  uid: string,
  opts?: {
    expiresAt?: Date;
    lastSeenAt?: Date;
    revokedAt?: Date | null;
    modelCalls?: number;
    uploadBytes?: number;
    deletedProjectIds?: string[];
  },
): Promise<void> {
  const token = `fng_${crypto.randomBytes(24).toString('hex')}`;
  await db.insert(schema.guestSessions).values({
    id: uid,
    tokenHash: hashToken(token),
    expiresAt: opts?.expiresAt ?? new Date(Date.now() + 24 * 3600_000),
    lastSeenAt: opts?.lastSeenAt ?? new Date(),
    revokedAt: opts?.revokedAt ?? null,
    modelCalls: opts?.modelCalls ?? 0,
    uploadBytes: opts?.uploadBytes ?? 0,
    deletedProjectIds: opts?.deletedProjectIds ?? [],
  });
}

async function countAllBusinessTables(db: AppDatabase): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of BUSINESS_TABLES) {
    const rows = extractPgRows<{ c: string | number }>(
      await db.execute(sql.raw(`SELECT COUNT(*)::int AS c FROM "${table}"`)),
    );
    counts[table] = Number(rows[0]?.c ?? 0);
  }
  return counts;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await listFilesRecursive(full)));
      else out.push(full);
    }
    return out.sort();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
}

async function seedFullProjectTree(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter,
  ownerUid: string,
  projectId: string,
  prefix: string,
): Promise<{ blobKey: string }> {
  const now = new Date();
  await db.insert(schema.projects).values({
    id: projectId,
    title: `${prefix} Project`,
    description: 'test',
    caseDossierTitle: `${prefix} Dossier`,
    ownerUid,
    ownerEmail: ownerUid.startsWith('guest_') ? null : 'user@example.com',
    visibility: 'private',
    createdAt: now,
    updatedAt: now,
  });

  const blob = await blobStorage.putBlob({
    projectId,
    filename: `${prefix}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from(`content for ${prefix}`, 'utf8'),
  });

  const sourceId = `${prefix}-src-1`;
  const anchorId = `${prefix}-anc-1`;
  const themeId = `${prefix}-thm-1`;
  const sliceId = `${prefix}-slc-1`;
  const entityTypeId = `${prefix}-et-1`;
  const relTypeId = `${prefix}-rt-1`;
  const lensId = `${prefix}-lens-1`;
  const nodeAId = `${prefix}-node-a`;
  const nodeBId = `${prefix}-node-b`;
  const mentionId = `${prefix}-men-1`;
  const tripleId = `${prefix}-trp-1`;
  const overrideId = `${prefix}-ov-1`;
  const artifactId = `${prefix}-art-1`;
  const messageId = `${prefix}-msg-1`;
  const skillRunId = `${prefix}-run-1`;

  await db.insert(schema.sources).values({
    id: sourceId,
    projectId,
    title: `${prefix} Source`,
    modality: 'document',
    filename: `${prefix}.txt`,
    mimeType: 'text/plain',
    blobKey: blob.blobKey,
    hasBlob: true,
    sizeBytes: blob.sizeBytes,
  });
  await db.insert(schema.sourceAnchors).values({
    id: anchorId,
    projectId,
    sourceId,
    anchorKind: 'paragraph',
    locator: 'p.1',
  });
  await db.insert(schema.projectThemes).values({
    id: themeId,
    projectId,
    slug: `${prefix}-theme`,
    label: `${prefix} Theme`,
  });
  await db.insert(schema.dataSlices).values({
    id: sliceId,
    projectId,
    sourceId,
    anchorId,
    method: 'document',
    locator: 'p.1',
    headline: `${prefix} Headline`,
    summary: `Summary from ${prefix}`,
    rawQuote: `Quote from ${prefix}`,
    themeIds: [`${prefix}-theme`],
  });
  await db.insert(schema.ontologyEntityTypes).values({
    id: entityTypeId,
    projectId,
    name: `${prefix} Entity`,
    color: 'teal',
  });
  await db.insert(schema.ontologyRelationTypes).values({
    id: relTypeId,
    projectId,
    name: `${prefix} Rel`,
    label: `${prefix} Rel`,
    fromTypeId: entityTypeId,
    toTypeId: entityTypeId,
  });
  await db.insert(schema.ontologyLenses).values({
    id: lensId,
    projectId,
    slug: `${prefix}-lens`,
    name: `${prefix} Lens`,
    shortLabel: `${prefix}`,
  });
  await db.insert(schema.lensTypeMemberships).values({
    id: `${prefix}-ltm-1`,
    projectId,
    lensId,
    memberKind: 'entity',
    entityTypeId,
  });
  await db.insert(schema.canonicalNodes).values([
    {
      id: nodeAId,
      projectId,
      canonicalName: `${prefix} Alpha`,
      primaryTypeId: entityTypeId,
      layoutX: 100,
      layoutY: 100,
    },
    {
      id: nodeBId,
      projectId,
      canonicalName: `${prefix} Beta`,
      primaryTypeId: entityTypeId,
      layoutX: 200,
      layoutY: 200,
    },
  ]);
  await db.insert(schema.entityMentions).values({
    id: mentionId,
    projectId,
    sliceId,
    sourceId,
    anchorId,
    canonicalNodeId: nodeAId,
    canonicalName: `${prefix} Alpha`,
    entityTypeId,
    locator: 'p.1',
    excerpt: `${prefix} Alpha`,
  });
  await db.insert(schema.relationTriples).values({
    id: tripleId,
    projectId,
    fromNodeId: nodeAId,
    relationTypeId: relTypeId,
    toNodeId: nodeBId,
    sourceIds: [sourceId],
    edgeNature: 'observed',
    status: 'verified',
  });
  await db.insert(schema.tripleSlices).values({
    id: `${prefix}-ts-1`,
    projectId,
    tripleId,
    sliceId,
    sourceId,
  });
  await db.insert(schema.userGraphOverrides).values({
    id: overrideId,
    projectId,
    overrideKind: 'rename_node',
    targetNodeId: nodeAId,
    payloadJson: { newName: `${prefix} Alpha Renamed` },
  });
  await db.insert(schema.artifacts).values({
    id: artifactId,
    projectId,
    kind: 'framework',
    title: `${prefix} Report`,
    markdownContent: `# ${prefix}`,
  });
  await db.insert(schema.agentMessages).values({
    id: messageId,
    projectId,
    role: 'agent',
    timestamp: '12:00',
    stage: 'sources',
    text: `Reply for ${prefix}`,
  });
  await db.insert(schema.agentSkillRuns).values({
    id: skillRunId,
    projectId,
    messageId,
    skillName: 'graph-curator',
    slot: 'fast_extract',
    stage: 'sources',
    status: 'succeeded',
    inputSummaryJson: { prompt: `secret prompt ${prefix}` },
    outputSummaryJson: {},
    startedAt: now,
    completedAt: now,
  });

  return { blobKey: blob.blobKey };
}

function createFakeModelRouter(overrides?: Partial<ManageableModelRouter>): ManageableModelRouter {
  const base: Partial<ManageableModelRouter> = {
    isSlotConfigured: async () => true,
    getSlotProviderKind: async () => 'gemini_api',
    getOnboardingStatus: async () => ({} as any),
    generateStructured: async (input: any) => ({
      data: { ok: true, aborted: Boolean(input.signal?.aborted) } as any,
      providerId: 'mock',
      modelId: 'mock-model',
    }),
    embedTexts: async (texts: string[]) => ({
      vectors: texts.map(() => [1, 0, 0]),
      modelId: 'mock-embed',
      embeddingSpaceId: 'mock-embed',
    }),
    runAgentTurn: async () => ({
      handled: true,
      providerKind: 'gemini_api',
      providerId: 'mock',
      modelId: 'mock-model',
      replyText: 'ok',
      toolCallCount: 0,
    }),
    upsertProviderProfile: async () => ({} as any),
    updateSlotBindings: async () => ({} as any),
    promoteUnverifiedDraft: async () => ({} as any),
    discardUnverifiedDraft: async () => ({} as any),
    deleteProviderProfile: async () => ({} as any),
    deleteProviderProfileWithImpact: async () => ({} as any),
    clearProviderCredential: async () => ({} as any),
    resetModels: async () => ({} as any),
    testProviderConnection: async () => ({} as any),
    getCodexCliStatus: async () => ({} as any),
    getAntigravityAcpStatus: async () => ({} as any),
    getCliHarnessesStatus: async () => [],
    getFastHealthConfiguredSummary: async () => ({
      fastConfigured: true,
      deepConfigured: true,
      modelConfigured: true,
    }),
    ...overrides,
  };
  return base as ManageableModelRouter;
}

describe('Slice B: Guest Purge, In-Flight Cancellation, Lock Ordering, Quotas & Sweeping', () => {
  it('T10: purges guest Case #04 + full project tree + blobs while leaving Google user 100% intact', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t10-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const evictedProjects: string[] = [];
      const runtime = createGuestRuntime({
        db: dbCtx.db,
        blobStorage,
        onEvictProjectCaches: (pids) => evictedProjects.push(...pids),
        secondPassDelayMs: 60_000,
      });

      const googleUid = 'google-user-123';
      const guestUid = makeGuestUid();
      const deletedPid = `proj-deleted-${crypto.randomUUID()}`;
      await insertGuestSession(dbCtx.db, guestUid, { deletedProjectIds: [deletedPid] });

      // Seed a Google user's full project tree + blobs (baseline to preserve).
      await seedFullProjectTree(dbCtx.db, blobStorage, googleUid, 'google-proj-1', 'g');
      await dbCtx.db.insert(schema.providerProfiles).values({
        id: 'prov-global-1',
        kind: 'gemini_api',
        label: 'Global Gemini',
      });
      await dbCtx.db.insert(schema.taskModelBindings).values({
        slot: 'fast_extract',
        providerId: 'prov-global-1',
        modelId: 'gemini-2.5-flash',
      });
      await dbCtx.db.insert(schema.userMcpTokens).values({
        id: 'mcp-tok-1',
        userUid: googleUid,
        tokenHash: hashToken('fnm_secret'),
        tokenPrefix: 'fnm_',
      });

      const baselineCounts = await countAllBusinessTables(dbCtx.db);
      const baselineFiles = await listFilesRecursive(tmpDir);

      // Seed guest data: Case #04 clone (via seedCase04IfEmpty? No, seed into a guest-owned project)
      // plus a full project tree across all child tables + a blob for the previously deleted project.
      await seedFullProjectTree(dbCtx.db, blobStorage, guestUid, 'guest-proj-1', 'guest1');
      await seedCase04IfEmpty(dbCtx.db);
      // Reassign the case04 seed row to guestUid to simulate guest browsing Case #04.
      await dbCtx.db
        .update(schema.projects)
        .set({ ownerUid: guestUid, visibility: 'private' })
        .where(eq(schema.projects.isCase04Seed, true));
      await blobStorage.putBlob({
        projectId: deletedPid,
        filename: 'stale.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('stale guest blob', 'utf8'),
      });

      const status = await runtime.end(guestUid, 'exit');
      assert.equal(status, 'cleared');

      // All 20 business tables must return exactly to baseline.
      const afterCounts = await countAllBusinessTables(dbCtx.db);
      assert.deepEqual(afterCounts, baselineCounts);

      // Only Google user's blobs remain.
      const afterFiles = await listFilesRecursive(tmpDir);
      assert.deepEqual(afterFiles, baselineFiles);

      // Cache eviction notified for guest projects + deletedProjectIds.
      assert.ok(evictedProjects.includes('guest-proj-1'));
      assert.ok(evictedProjects.includes(deletedPid));

      // Purge job transitioned to pass = 2.
      const jobs = await dbCtx.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]!.pass, 2);

      // Google user's project rows are untouched.
      const googleProjects = await dbCtx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.ownerUid, googleUid));
      assert.equal(googleProjects.length, 1);
      assert.equal(googleProjects[0]!.id, 'google-proj-1');
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T11: repeat end() returns cleared and ended sessions fail model/blob/check with 401 GUEST_SESSION_ENDED', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t11-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const runtime = createGuestRuntime({ db: dbCtx.db, blobStorage });
      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestUid);

      assert.equal(await runtime.isSessionActive(guestUid), true);
      assert.equal(await runtime.end(guestUid, 'exit'), 'cleared');
      assert.equal(await runtime.end(guestUid, 'exit'), 'cleared');
      assert.equal(await runtime.isSessionActive(guestUid), false);

      await assert.rejects(
        () => consumeGuestModelCalls(dbCtx.db, guestUid, 1),
        (err: unknown) => err instanceof GuestError && err.statusCode === 401 && err.code === 'GUEST_SESSION_ENDED',
      );
      await assert.rejects(
        () => consumeGuestUploadBytes(dbCtx.db, guestUid, 100),
        (err: unknown) => err instanceof GuestError && err.statusCode === 401 && err.code === 'GUEST_SESSION_ENDED',
      );
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T12: aborts in-flight model call, blob upload, SSE stream, and suppresses orphan agent_skill_runs', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t12-'));
    try {
      const rawBlobs = new LocalFsBlobStorage(tmpDir);
      const runtime = createGuestRuntime({ db: dbCtx.db, blobStorage: rawBlobs });
      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestUid);

      let underlyingCalls = 0;
      let capturedSignal: AbortSignal | undefined;
      const rawRouter = createFakeModelRouter({
        generateStructured: async (input) => {
          underlyingCalls += 1;
          capturedSignal = input.signal;
          await new Promise<void>((resolve, reject) => {
            if (input.signal?.aborted) return reject(input.signal.reason);
            input.signal?.addEventListener('abort', () => reject(input.signal?.reason), { once: true });
            setTimeout(resolve, 2_000);
          });
          return { data: { ok: true } as any, providerId: 'm', modelId: 'm' };
        },
      });
      const wrappedRouter = wrapModelRouterForGuests(rawRouter, dbCtx.db);
      const wrappedBlobs = wrapBlobStorageForGuests(rawBlobs, dbCtx.db);

      let sseClosed = false;
      const unregSse = registerGuestSseDisconnect(guestUid, () => {
        sseClosed = true;
      });
      const regCtrl = registerGuestAbortController(guestUid);

      const inFlightCall = runInGuestContext(guestUid, () =>
        wrappedRouter.generateStructured({
          slot: 'fast_extract',
          schemaName: 'test',
          outputSchema: { parse: (v: any) => v } as any,
          systemInstruction: 'sys',
          userPrompt: 'usr',
        }),
      );

      // Give the async quota update a moment to enter underlying generateStructured.
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(underlyingCalls, 1);

      await runtime.end(guestUid, 'exit');
      assert.equal(sseClosed, true);
      assert.equal(regCtrl.signal.aborted, true);
      assert.equal(capturedSignal?.aborted, true);
      await assert.rejects(() => inFlightCall, (err: unknown) => err instanceof GuestError && err.code === 'GUEST_SESSION_ENDED');
      unregSse();
      regCtrl.dispose();

      // Subsequent model call & blob put fail without calling underlying adapter or writing files.
      await assert.rejects(
        () =>
          runInGuestContext(guestUid, () =>
            wrappedRouter.generateStructured({
              slot: 'fast_extract',
              schemaName: 'test2',
              outputSchema: { parse: (v: any) => v } as any,
              systemInstruction: 'sys',
              userPrompt: 'usr',
            }),
          ),
        (err: unknown) => err instanceof GuestError && err.statusCode === 401 && err.code === 'GUEST_SESSION_ENDED',
      );
      assert.equal(underlyingCalls, 1);

      await assert.rejects(
        () =>
          runInGuestContext(guestUid, () =>
            wrappedBlobs.putBlob({
              projectId: 'p-after-end',
              filename: 'late.txt',
              mimeType: 'text/plain',
              buffer: Buffer.from('should not exist', 'utf8'),
            }),
          ),
        (err: unknown) => err instanceof GuestError && err.statusCode === 401 && err.code === 'GUEST_SESSION_ENDED',
      );
      assert.deepEqual(await listFilesRecursive(tmpDir), []);

      // Orphan agent_skill_runs check: guest context with missing project must NOT insert project_id = NULL.
      await runInGuestContext(guestUid, async () => {
        await recordSkillRun(dbCtx.db, {
          id: 'orphan-run-1',
          projectId: 'nonexistent-guest-proj',
          skillName: 'graph-curator',
          slot: 'fast_extract',
          stage: 'sources',
          status: 'succeeded',
          inputSummary: { prompt: 'do not store' },
          outputSummary: {},
          startedAt: new Date(),
        });
        await recordSkillRun(dbCtx.db, {
          id: 'orphan-run-2',
          projectId: null,
          skillName: 'graph-curator',
          slot: 'fast_extract',
          stage: 'sources',
          status: 'succeeded',
          inputSummary: { prompt: 'do not store' },
          outputSummary: {},
          startedAt: new Date(),
        });
      });
      const nullProjRuns = extractPgRows(
        await dbCtx.db.execute(sql`SELECT id FROM agent_skill_runs WHERE project_id IS NULL`),
      );
      assert.equal(nullProjRuns.length, 0);
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Item 21 #1: locks agent_messages in ROW EXCLUSIVE MODE, retries on 40P01 deadlock up to 3 times, and clears concurrent writes', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-item21-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestUid);
      await seedFullProjectTree(dbCtx.db, blobStorage, guestUid, 'guest-msg-proj', 'gm');

      // Record SQL statements inside tx and inject 3 deadlocks (40P01) before letting attempt 4 succeed.
      const capturedSql: string[] = [];
      let txAttempts = 0;
      const proxyDb = new Proxy(dbCtx.db, {
        get(target, prop, receiver) {
          if (prop === 'transaction') {
            return async (cb: (tx: any) => Promise<any>) => {
              txAttempts += 1;
              if (txAttempts <= 3) {
                const err = Object.assign(new Error('deadlock detected'), { code: '40P01' });
                throw err;
              }
              return target.transaction(async (realTx) => {
                const txProxy = new Proxy(realTx, {
                  get(txTarget, txProp, txRecv) {
                    if (txProp === 'execute') {
                      return (query: any) => {
                        const chunks = query?.queryChunks;
                        if (Array.isArray(chunks)) {
                          capturedSql.push(
                            chunks.map((c: any) => (Array.isArray(c?.value) ? c.value.join('') : String(c ?? ''))).join(''),
                          );
                        }
                        return txTarget.execute(query);
                      };
                    }
                    const v = Reflect.get(txTarget, txProp, txRecv);
                    return typeof v === 'function' ? v.bind(txTarget) : v;
                  },
                });
                return cb(txProxy);
              });
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });

      const runtime = createGuestRuntime({ db: proxyDb as AppDatabase, blobStorage });
      const status = await runtime.end(guestUid, 'exit');
      assert.equal(status, 'cleared');
      assert.equal(txAttempts, 4);

      const lockStmt = capturedSql.find((s) => s.includes('LOCK TABLE'));
      assert.ok(lockStmt, 'Expected LOCK TABLE statement inside Tx 2');
      assert.match(
        lockStmt!,
        /LOCK TABLE\s+sources,\s*source_anchors,\s*data_slices,\s*project_themes,\s*agent_messages\s+IN\s+ROW\s+EXCLUSIVE\s+MODE/i,
      );

      // Zero residual agent_messages or projects after concurrent write attempt.
      await assert.rejects(() =>
        dbCtx.db.insert(schema.agentMessages).values({
          id: 'late-msg-after-end',
          projectId: 'guest-msg-proj',
          role: 'agent',
          timestamp: '12:01',
          stage: 'sources',
          text: 'late write',
        }),
      );
      const msgs = await dbCtx.db.select().from(schema.agentMessages);
      assert.equal(msgs.length, 0);

      // Exhausting all 3 retries (4 attempts) should throw the 40P01 error.
      const guestUid2 = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestUid2);
      const alwaysDeadlockDb = new Proxy(dbCtx.db, {
        get(target, prop, receiver) {
          if (prop === 'transaction') {
            return async () => {
              throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const failingRuntime = createGuestRuntime({ db: alwaysDeadlockDb as AppDatabase, blobStorage });
      await assert.rejects(
        () => failingRuntime.end(guestUid2, 'exit'),
        (err: any) => err?.code === '40P01',
      );
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T14: S3 DeleteObjectsCommand error/partial fallback to DeleteObjectCommand, timeout -> finishing, retry -> cleared', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const store = new Set<string>(['blobs/p-s3/a.txt', 'blobs/p-s3/b.txt', 'blobs/p-s3/c.txt']);
      const deletedIndividually: string[] = [];
      let failBatchWithThrow = true;
      let failSingleKey: string | null = 'blobs/p-s3/b.txt';

      const fakeS3 = {
        send: async (cmd: unknown) => {
          if (cmd instanceof ListObjectsV2Command) {
            const prefix = cmd.input.Prefix ?? '';
            return {
              Contents: [...store].filter((k) => k.startsWith(prefix)).map((Key) => ({ Key })),
              IsTruncated: false,
            };
          }
          if (cmd instanceof DeleteObjectsCommand) {
            if (failBatchWithThrow) {
              throw new Error('Batch delete unsupported');
            }
            const objs = cmd.input.Delete?.Objects ?? [];
            const errors: Array<{ Key?: string; Code?: string }> = [];
            for (const o of objs) {
              if (o.Key === 'blobs/p-s3/c.txt') {
                errors.push({ Key: o.Key, Code: 'InternalError' });
              } else if (o.Key) {
                store.delete(o.Key);
              }
            }
            return { Errors: errors };
          }
          if (cmd instanceof DeleteObjectCommand) {
            const key = cmd.input.Key ?? '';
            deletedIndividually.push(key);
            if (key === failSingleKey) throw new Error('Transient single delete error');
            store.delete(key);
            return {};
          }
          throw new Error(`Unexpected command: ${String(cmd)}`);
        },
      } as unknown as S3Client;

      const s3Storage = new S3PresignedBlobStorage({ s3Bucket: 'test-bucket', s3Client: fakeS3, keyPrefix: 'blobs/' });

      // Direct unit check: batch throw falls back to DeleteObjectCommand; persistent single error throws BlobDeletionError.
      await assert.rejects(() => s3Storage.deleteProjectBlobs('p-s3'), BlobDeletionError);
      assert.ok(deletedIndividually.includes('blobs/p-s3/a.txt'));
      assert.ok(deletedIndividually.includes('blobs/p-s3/b.txt'));
      assert.ok(deletedIndividually.includes('blobs/p-s3/c.txt'));
      assert.equal(store.has('blobs/p-s3/a.txt'), false);
      assert.equal(store.has('blobs/p-s3/b.txt'), true);

      // Partial Errors mode without throwing.
      failBatchWithThrow = false;
      failSingleKey = null;
      store.add('blobs/p-s3/a.txt');
      store.add('blobs/p-s3/c.txt');
      deletedIndividually.length = 0;
      await s3Storage.deleteProjectBlobs('p-s3');
      assert.equal(store.size, 0);
      assert.deepEqual(deletedIndividually, ['blobs/p-s3/c.txt']);

      // Integration with guestRuntime: failure/timeout -> 'finishing', then retry sweep -> zero residue.
      store.add('blobs/p-timeout/slow.txt');
      let hangDelete = true;
      const slowS3 = {
        send: async (cmd: unknown) => {
          if (cmd instanceof ListObjectsV2Command) {
            const prefix = cmd.input.Prefix ?? '';
            return {
              Contents: [...store].filter((k) => k.startsWith(prefix)).map((Key) => ({ Key })),
              IsTruncated: false,
            };
          }
          if (cmd instanceof DeleteObjectsCommand) {
            if (hangDelete) await new Promise((r) => setTimeout(r, 500));
            for (const o of cmd.input.Delete?.Objects ?? []) {
              if (o.Key) store.delete(o.Key);
            }
            return { Errors: [] };
          }
          return {};
        },
      } as unknown as S3Client;

      const slowStorage = new S3PresignedBlobStorage({ s3Bucket: 'test-bucket', s3Client: slowS3, keyPrefix: 'blobs/' });
      const runtime = createGuestRuntime({
        db: dbCtx.db,
        blobStorage: slowStorage,
        purgeTimeoutMs: 60,
        retryBackoffScheduleMs: [10],
        secondPassDelayMs: 10,
      });

      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestUid);
      await dbCtx.db.insert(schema.projects).values({
        id: 'p-timeout',
        title: 'Slow',
        caseDossierTitle: 'Slow',
        ownerUid: guestUid,
        visibility: 'private',
      });

      const endStatus = await runtime.end(guestUid, 'exit');
      assert.equal(endStatus, 'finishing');
      assert.equal(store.has('blobs/p-timeout/slow.txt'), true);

      // Now let retry sweep succeed for pass 1 and pass 2.
      hangDelete = false;
      await new Promise((r) => setTimeout(r, 25));
      await runtime.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 1000 });
      assert.equal(store.size, 0);
      await new Promise((r) => setTimeout(r, 25));
      await runtime.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 1000 });
      const jobsLeft = await dbCtx.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobsLeft.length, 0);
    } finally {
      await dbCtx.close();
    }
  });

  it('T15: late blob written after Pass 1 listing is cleaned up by Pass 2 and purge job row is deleted', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t15-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const runtime = createGuestRuntime({
        db: dbCtx.db,
        blobStorage,
        secondPassDelayMs: 15,
      });

      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestUid);
      await seedFullProjectTree(dbCtx.db, blobStorage, guestUid, 'late-blob-proj', 'lb');

      assert.equal(await runtime.end(guestUid, 'exit'), 'cleared');
      assert.deepEqual(await listFilesRecursive(tmpDir), []);

      // Simulate a late blob arriving after Pass 1 completed.
      await blobStorage.putBlob({
        projectId: 'late-blob-proj',
        filename: 'late-arrival.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('arrived after pass 1', 'utf8'),
      });
      assert.equal((await listFilesRecursive(tmpDir)).length, 2); // blob + .meta.json sidecar

      await new Promise((r) => setTimeout(r, 30));
      const processed = await runtime.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 1000 });
      assert.equal(processed, 1);
      assert.deepEqual(await listFilesRecursive(tmpDir), []);

      // Pass 2 deletes the guest_purge_jobs row completely.
      const jobsAfter = await dbCtx.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobsAfter.length, 0);
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T16: sweeps idle and max-lifetime expired sessions without touching active sessions', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t16-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const env = { FIELDNOTES_GUEST_IDLE_MINUTES: '30' };
      const runtime = createGuestRuntime({ db: dbCtx.db, blobStorage, env, secondPassDelayMs: 60_000 });

      const activeUid = makeGuestUid();
      const idleUid = makeGuestUid();
      const expiredUid = makeGuestUid();

      await insertGuestSession(dbCtx.db, activeUid, {
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await insertGuestSession(dbCtx.db, idleUid, {
        lastSeenAt: new Date(Date.now() - 45 * 60_000),
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await insertGuestSession(dbCtx.db, expiredUid, {
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() - 10_000),
      });
      await dbCtx.db.insert(schema.guestUsageCounters).values({
        bucket: 'expired_bucket',
        count: 5,
        expiresAt: new Date(Date.now() - 1000),
      });

      await seedFullProjectTree(dbCtx.db, blobStorage, activeUid, 'active-proj', 'act');
      await seedFullProjectTree(dbCtx.db, blobStorage, idleUid, 'idle-proj', 'idl');
      await seedFullProjectTree(dbCtx.db, blobStorage, expiredUid, 'exp-proj', 'exp');

      await Promise.all([
        runtime.sweep({ maxSessions: 2, budgetMs: 1500 }),
        runtime.sweep({ maxSessions: 2, budgetMs: 1500 }),
      ]);

      const remainingSessions = await dbCtx.db.select().from(schema.guestSessions);
      assert.deepEqual(remainingSessions.map((s) => s.id), [activeUid]);

      const remainingProjects = await dbCtx.db.select().from(schema.projects);
      assert.deepEqual(remainingProjects.map((p) => p.id), ['active-proj']);

      const counters = await dbCtx.db.select().from(schema.guestUsageCounters);
      assert.equal(counters.length, 0);
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T17: enforces single-file, total upload, per-session model, daily model caps, rollback on failure, and blocks router mutations', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t17-'));
    try {
      const env = {
        FIELDNOTES_GUEST_FILE_MB: '1',
        FIELDNOTES_GUEST_TOTAL_MB: '2',
        FIELDNOTES_GUEST_MODEL_CALLS: '6',
        FIELDNOTES_GUEST_DAILY_MODEL_CALLS: '8',
      };
      const cfg = readGuestLimitsConfig(env);
      const guestA = makeGuestUid();
      const guestB = makeGuestUid();
      await insertGuestSession(dbCtx.db, guestA);
      await insertGuestSession(dbCtx.db, guestB);

      // Single-file limit.
      await assert.rejects(
        () => consumeGuestUploadBytes(dbCtx.db, guestA, cfg.maxFileBytes + 1, cfg),
        (err: unknown) => err instanceof GuestError && err.statusCode === 429 && err.code === 'GUEST_LIMIT_REACHED',
      );

      // Total upload limit.
      assert.equal(await consumeGuestUploadBytes(dbCtx.db, guestA, 1024 * 1024, cfg), 1024 * 1024);
      assert.equal(await consumeGuestUploadBytes(dbCtx.db, guestA, 1024 * 1024, cfg), 2 * 1024 * 1024);
      await assert.rejects(
        () => consumeGuestUploadBytes(dbCtx.db, guestA, 1, cfg),
        (err: unknown) => err instanceof GuestError && err.statusCode === 429 && err.code === 'GUEST_LIMIT_REACHED',
      );

      // Per-session model call limit with concurrent attempts (cap = 6).
      const results = await Promise.allSettled([
        consumeGuestModelCalls(dbCtx.db, guestA, 3, cfg),
        consumeGuestModelCalls(dbCtx.db, guestA, 3, cfg),
        consumeGuestModelCalls(dbCtx.db, guestA, 3, cfg),
      ]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
      assert.equal(results.filter((r) => r.status === 'rejected').length, 1);

      // Verify rejected session call rolled back the daily counter (should be 6, not 9!).
      const bucket = `guest_daily_models:${new Date().toISOString().slice(0, 10)}`;
      const [counterRow] = await dbCtx.db
        .select()
        .from(schema.guestUsageCounters)
        .where(eq(schema.guestUsageCounters.bucket, bucket));
      assert.equal(Number(counterRow?.count), 6);

      // Site-wide daily cap = 8: guestB can consume 2 more, then hits 429.
      assert.equal(await consumeGuestModelCalls(dbCtx.db, guestB, 2, cfg), 2);
      await assert.rejects(
        () => consumeGuestModelCalls(dbCtx.db, guestB, 1, cfg),
        (err: unknown) => err instanceof GuestError && err.statusCode === 429 && err.code === 'GUEST_LIMIT_REACHED',
      );

      // Wrapped modelRouter blocks all mutating/test methods in guest context.
      const wrappedRouter = wrapModelRouterForGuests(createFakeModelRouter(), dbCtx.db, env);
      const forbiddenMethods: Array<keyof ManageableModelRouter> = [
        'upsertProviderProfile',
        'updateSlotBindings',
        'promoteUnverifiedDraft',
        'discardUnverifiedDraft',
        'deleteProviderProfile',
        'deleteProviderProfileWithImpact',
        'clearProviderCredential',
        'resetModels',
        'testProviderConnection',
      ];
      for (const method of forbiddenMethods) {
        await assert.rejects(
          () => runInGuestContext(guestA, () => (wrappedRouter[method] as any)({})),
          (err: unknown) => err instanceof GuestError && err.statusCode === 403 && err.code === 'GUEST_NOT_ALLOWED',
        );
      }

      // Guest context is preserved and returns null outside.
      assert.equal(getActiveGuestUid(), null);

      // Evict cache export exists and handles empty/populated iterables safely.
      evictPdfPageCacheForProjects(['nonexistent-proj']);
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T21: rejects invalid session IDs with zero deletions and skips blob deletion when project row still exists', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t21-'));
    try {
      const deletedCalls: string[] = [];
      const baseBlobs = new LocalFsBlobStorage(tmpDir);
      const spyBlobs: BlobStorageAdapter = {
        mode: 'local',
        putBlob: (i) => baseBlobs.putBlob(i),
        getBlobStreamUrl: (p, k) => baseBlobs.getBlobStreamUrl(p, k),
        readBlobBuffer: (p, k) => baseBlobs.readBlobBuffer(p, k),
        deleteBlob: (p, k) => baseBlobs.deleteBlob(p, k),
        deleteProjectBlobs: async (pid) => {
          deletedCalls.push(pid);
          await baseBlobs.deleteProjectBlobs(pid);
        },
      };
      const runtime = createGuestRuntime({ db: dbCtx.db, blobStorage: spyBlobs });

      await assert.rejects(() => runtime.end('user-google-123', 'exit'));
      await assert.rejects(() => runtime.end('guest_not-a-uuid', 'exit'));
      await assert.rejects(() => runtime.end('', 'exit'));
      assert.equal(deletedCalls.length, 0);

      // Safety redline: if a purge job references a project that unexpectedly still exists in projects, skip blob deletion.
      await seedFullProjectTree(dbCtx.db, baseBlobs, 'google-safe-user', 'still-exists-proj', 'se');
      await dbCtx.db.insert(schema.guestPurgeJobs).values({
        id: 'gpj_safety_test',
        projectIds: ['still-exists-proj'],
        pass: 1,
        attempts: 0,
        nextAttemptAt: new Date(Date.now() - 1000),
      });

      await runtime.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 1000 });
      assert.equal(deletedCalls.length, 0);
      const [job] = await dbCtx.db
        .select()
        .from(schema.guestPurgeJobs)
        .where(eq(schema.guestPurgeJobs.id, 'gpj_safety_test'));
      assert.equal(job?.lastErrorCode, 'PROJECT_STILL_EXISTS');
      assert.equal((await listFilesRecursive(tmpDir)).length, 2); // blob + sidecar intact
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('MCP router rejects fng_ guest tokens with 401 and closes guest SSE streams on abortAllGuestWork', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-mcp-'));
    const guestUid = makeGuestUid();
    await insertGuestSession(dbCtx.db, guestUid);
    const runtime = createGuestRuntime({
      db: dbCtx.db,
      blobStorage: new LocalFsBlobStorage(tmpDir),
    });

    const app = express();
    app.use(express.json());
    app.use('/api', (req, _res, next) => {
      if (req.headers['x-test-guest'] === '1') {
        runtime.runInContext(guestUid, () => next());
        return;
      }
      next();
    });
    app.use(
      '/api',
      createMcpRouter({
        db: dbCtx.db,
        eventBus: createWorkspaceEventBus(),
        env: { FIELDNOTES_AUTH_MODE: 'firebase' },
        guestRuntime: runtime,
      }),
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const mcpRes = await fetch(`${baseUrl}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer fng_fake_guest_token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(mcpRes.status, 401);

      // Open SSE stream in guest context, verify Cache-Control includes no-store, and verify abort closes it.
      const sseEnded = new Promise<{ cacheControl: string | null }>((resolve, reject) => {
        const req = http.get(
          `${baseUrl}/api/projects/guest-p1/events`,
          { headers: { 'x-test-guest': '1' } },
          (res) => {
            const cacheControl = res.headers['cache-control'] ?? null;
            res.once('data', () => {
              abortAllGuestWork(guestUid);
            });
            res.once('end', () => resolve({ cacheControl: typeof cacheControl === 'string' ? cacheControl : null }));
            res.once('error', reject);
          },
        );
        req.on('error', reject);
      });

      const { cacheControl } = await sseEnded;
      assert.ok(cacheControl?.includes('no-store'), `Expected no-store in SSE Cache-Control, got: ${cacheControl}`);
    } finally {
      runtime.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P2-1: sweep() enforces a single shared deadline across end() blob deletion and defers unfinished work', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-p21-'));
    try {
      const innerBlobs = new LocalFsBlobStorage(tmpDir);
      let slowDelete = true;
      const slowBlobs = new Proxy(innerBlobs, {
        get(target, prop, receiver) {
          if (prop === 'deleteProjectBlobs') {
            return async (pid: string) => {
              if (slowDelete) {
                await new Promise((r) => setTimeout(r, 1_500));
              }
              await target.deleteProjectBlobs(pid);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BlobStorageAdapter;

      const uid = makeGuestUid();
      await insertGuestSession(dbCtx.db, uid, {
        expiresAt: new Date(Date.now() - 60_000),
      });
      await seedFullProjectTree(dbCtx.db, innerBlobs, uid, 'p21-proj', 'p21');

      const runtime = createGuestRuntime({
        db: dbCtx.db,
        blobStorage: slowBlobs,
        purgeTimeoutMs: 8_000,
        secondPassDelayMs: 0,
        retryBackoffScheduleMs: [0],
      });

      const started = Date.now();
      await runtime.sweep({ maxSessions: 2, budgetMs: 300 });
      const elapsedMs = Date.now() - started;
      assert.ok(elapsedMs < 1_000, `Expected sweep to respect 300ms budget, took ${elapsedMs}ms`);

      // Session deleted, purge job durably queued for retry on next sweep
      const remainingSessions = await dbCtx.db.select().from(schema.guestSessions);
      assert.equal(remainingSessions.length, 0);
      const jobsAfterTimeout = await dbCtx.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobsAfterTimeout.length, 1);

      // Next sweep (with fast storage) completes Pass 1 + Pass 2 and cleans files
      slowDelete = false;
      await runtime.sweep({ maxSessions: 2, budgetMs: 2_000 });
      await runtime.sweep({ maxSessions: 2, budgetMs: 2_000 });
      const jobsFinal = await dbCtx.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobsFinal.length, 0);
      assert.deepEqual(await listFilesRecursive(tmpDir), []);
      runtime.close();
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('T13 (real Postgres) + P2-4: 2 instances, 100 rounds of concurrent upload + agent_messages write + guest exit classify all outcomes and leave zero residue', async (t) => {
    const databaseUrl = process.env.FIELDNOTES_TEST_POSTGRES_URL?.trim();
    if (!databaseUrl) {
      t.skip('Set FIELDNOTES_TEST_POSTGRES_URL to run T13 real Postgres 2-instance concurrency stress test.');
      return;
    }

    const dbCtxA = await createDatabase({ databaseUrl });
    const dbCtxB = await createDatabase({ databaseUrl, runBootstrap: false });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-t13-pg-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const runtimeA = createGuestRuntime({ db: dbCtxA.db, blobStorage, secondPassDelayMs: 0 });
      const runtimeB = createGuestRuntime({ db: dbCtxB.db, blobStorage, secondPassDelayMs: 0 });

      // Seed a baseline Google user project that must remain 100% untouched across all 100 rounds.
      const googleProjectId = `t13-google-${crypto.randomBytes(4).toString('hex')}`;
      await dbCtxA.db.insert(schema.projects).values({
        id: googleProjectId,
        title: 'T13 Google Baseline',
        caseDossierTitle: 'T13 Google Baseline',
        ownerUid: 'google-t13-owner',
        ownerEmail: 't13@example.com',
        visibility: 'private',
      });

      const rounds = Number(process.env.FIELDNOTES_T13_ROUNDS ?? '100') || 100;
      const stats = {
        uploadsSucceeded: 0,
        messagesSucceeded: 0,
        expectedFkOrDeadlock: 0,
        expectedSessionEnded: 0,
      };

      const classifyExpectedRaceError = (err: unknown): void => {
        if (err instanceof GuestError && err.code === 'GUEST_SESSION_ENDED') {
          stats.expectedSessionEnded += 1;
          return;
        }
        const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
        const pgCode = typeof e?.code === 'string' ? e.code : typeof e?.cause?.code === 'string' ? e.cause.code : '';
        if (pgCode === '23503' || pgCode === '40P01' || pgCode === '55P03') {
          stats.expectedFkOrDeadlock += 1;
          return;
        }
        // Any unexpected error MUST fail the test (P2-4).
        throw err;
      };

      for (let round = 0; round < rounds; round++) {
        const guestUid = makeGuestUid();
        const projectId = `t13-g-${round}-${crypto.randomBytes(3).toString('hex')}`;
        await insertGuestSession(dbCtxA.db, guestUid);
        await dbCtxA.db.insert(schema.projects).values({
          id: projectId,
          title: `Round ${round}`,
          caseDossierTitle: `Round ${round}`,
          ownerUid: guestUid,
          visibility: 'private',
        });

        const wrappedBlobsA = wrapBlobStorageForGuests(blobStorage, dbCtxA.db);

        // Alternate timing slightly so we deterministically exercise BOTH completed writes
        // and race-cancelled / FK-rejected writes across the 100 rounds (P2-4).
        const letWriterLead = round % 5 === 0;
        const uploadTask = runtimeA.runInContext(guestUid, async () => {
          try {
            await wrappedBlobsA.putBlob({
              projectId,
              filename: `r${round}.txt`,
              mimeType: 'text/plain',
              buffer: Buffer.from(`payload-${round}`),
            });
            await dbCtxA.db.transaction(async (tx) => {
              await tx.execute(sql`LOCK TABLE sources, source_anchors, data_slices, project_themes IN SHARE ROW EXCLUSIVE MODE`);
              const srcId = `src-${projectId}`;
              const ancId = `anc-${projectId}`;
              await tx.insert(schema.sources).values({
                id: srcId,
                projectId,
                title: `Src ${round}`,
                filename: `r${round}.txt`,
                modality: 'document',
                hasBlob: true,
                blobKey: `${projectId}/r${round}.txt`,
              });
              await tx.insert(schema.sourceAnchors).values({
                id: ancId,
                projectId,
                sourceId: srcId,
                anchorKind: 'paragraph',
                locator: 'p.1',
                rawText: `raw-${round}`,
              });
              await tx.insert(schema.dataSlices).values({
                id: `slc-${projectId}`,
                projectId,
                sourceId: srcId,
                anchorId: ancId,
                method: 'test',
                locator: 'p.1',
                headline: `H ${round}`,
                summary: `S ${round}`,
              });
            });
            stats.uploadsSucceeded += 1;
          } catch (err) {
            classifyExpectedRaceError(err);
          }
        });

        const messageTask = runtimeA.runInContext(guestUid, async () => {
          try {
            await dbCtxA.db.insert(schema.agentMessages).values({
              id: `msg-${projectId}`,
              projectId,
              role: 'agent',
              timestamp: '12:00',
              stage: 'sources',
              text: `sidekick reply round ${round}`,
            });
            stats.messagesSucceeded += 1;
          } catch (err) {
            classifyExpectedRaceError(err);
          }
        });

        const exitTask = (async () => {
          if (letWriterLead) await new Promise((r) => setTimeout(r, 8));
          return runtimeB.end(guestUid, 'exit');
        })();
        const [, , status] = await Promise.all([uploadTask, messageTask, exitTask]);
        assert.ok(status === 'cleared' || status === 'finishing', `unexpected exit status ${status}`);
      }

      // Assert deterministic coverage of both succeeded writes and intercepted/rejected races (P2-4).
      assert.ok(stats.uploadsSucceeded > 0, `Expected >=1 completed upload, got ${JSON.stringify(stats)}`);
      assert.ok(stats.messagesSucceeded > 0, `Expected >=1 completed message, got ${JSON.stringify(stats)}`);
      assert.ok(
        stats.expectedFkOrDeadlock + stats.expectedSessionEnded > 0,
        `Expected >=1 race-intercepted writer error, got ${JSON.stringify(stats)}`,
      );

      // Run final pass-2 sweep to clear any late-written blobs from uploads that raced Pass 1
      await runtimeB.sweep({ maxSessions: 200, budgetMs: 15_000 });
      await runtimeB.processPendingPurgeJobs({ maxJobs: 200, budgetMs: 15_000 });

      const remainingGuestSessions = await dbCtxA.db.select().from(schema.guestSessions);
      const remainingProjects = await dbCtxA.db.select().from(schema.projects);
      const remainingSources = await dbCtxA.db.select().from(schema.sources);
      const remainingSlices = await dbCtxA.db.select().from(schema.dataSlices);
      const remainingMessages = await dbCtxA.db.select().from(schema.agentMessages);
      const remainingPurgeJobs = await dbCtxA.db.select().from(schema.guestPurgeJobs);

      assert.equal(remainingGuestSessions.length, 0);
      assert.deepEqual(remainingProjects.map((p) => p.id), [googleProjectId]);
      assert.equal(remainingSources.length, 0);
      assert.equal(remainingSlices.length, 0);
      assert.equal(remainingMessages.length, 0);
      assert.equal(remainingPurgeJobs.length, 0);

      const leftoverFiles = await listFilesRecursive(tmpDir);
      assert.deepEqual(leftoverFiles, []);

      // Cleanup Google baseline row
      await dbCtxA.db.delete(schema.projects).where(eq(schema.projects.id, googleProjectId));
      runtimeA.close();
      runtimeB.close();
    } finally {
      await dbCtxA.close();
      await dbCtxB.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-5 (real Postgres): 6 concurrent guest session creates at 199 active rows admit strictly 1 and cap at 200', async (t) => {
    const databaseUrl = process.env.FIELDNOTES_TEST_POSTGRES_URL?.trim();
    if (!databaseUrl) {
      t.skip('Set FIELDNOTES_TEST_POSTGRES_URL to run P1-5 real Postgres concurrent session ceiling test.');
      return;
    }

    const dbCtxA = await createDatabase({ databaseUrl });
    const dbCtxB = await createDatabase({ databaseUrl, runBootstrap: false });
    try {
      await dbCtxA.db.execute(sql`DELETE FROM guest_sessions`);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
      const seedRows = Array.from({ length: 199 }, (_, i) => ({
        id: makeGuestUid(),
        tokenHash: crypto.createHash('sha256').update(`seed-199-${i}-${crypto.randomUUID()}`).digest('hex'),
        createdAt: now,
        lastSeenAt: now,
        expiresAt,
        revokedAt: null,
        modelCalls: 0,
        uploadBytes: 0,
        deletedProjectIds: [] as string[],
      }));
      await dbCtxA.db.insert(schema.guestSessions).values(seedRows);

      const env = { FIELDNOTES_AUTH_MODE: 'firebase', FIELDNOTES_GUEST_MAX_ACTIVE: '200', FIELDNOTES_GUEST_PER_IP_HOUR: '50' };
      const storeA = createGuestSessionStore({ db: dbCtxA.db, env });
      const storeB = createGuestSessionStore({ db: dbCtxB.db, env });

      const outcomes = await Promise.allSettled([
        storeA.create('198.51.100.1'),
        storeB.create('198.51.100.2'),
        storeA.create('198.51.100.3'),
        storeB.create('198.51.100.4'),
        storeA.create('198.51.100.5'),
        storeB.create('198.51.100.6'),
      ]);

      const succeeded = outcomes.filter((o) => o.status === 'fulfilled');
      const atCapacity = outcomes.filter(
        (o) =>
          o.status === 'rejected' &&
          o.reason instanceof GuestError &&
          o.reason.statusCode === 503 &&
          o.reason.code === 'GUEST_AT_CAPACITY',
      );
      assert.equal(succeeded.length, 1);
      assert.equal(atCapacity.length, 5);

      const totalRows = await dbCtxA.db.select({ id: schema.guestSessions.id }).from(schema.guestSessions);
      assert.equal(totalRows.length, 200);
    } finally {
      await dbCtxA.db.execute(sql`DELETE FROM guest_sessions`).catch(() => {});
      await dbCtxA.close();
      await dbCtxB.close();
    }
  });

  it('P1-6 (real Postgres): 6 concurrent project creates at 4 projects admit strictly 1, cap at 5, while overwrite and sample reuse still succeed', async (t) => {
    const databaseUrl = process.env.FIELDNOTES_TEST_POSTGRES_URL?.trim();
    if (!databaseUrl) {
      t.skip('Set FIELDNOTES_TEST_POSTGRES_URL to run P1-6 real Postgres concurrent project ceiling test.');
      return;
    }

    const dbCtxA = await createDatabase({ databaseUrl });
    const dbCtxB = await createDatabase({ databaseUrl, runBootstrap: false });
    try {
      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtxA.db, guestUid);

      // Seed 1 sample + 3 blank projects = 4 projects total
      const seededSample = await seedCase04(dbCtxA.db, {
        ownerUid: guestUid,
        ownerEmail: null,
        visibility: 'private',
        maxProjectsForGuest: 5,
      });
      assert.equal(seededSample.seeded, true);
      for (let i = 0; i < 3; i++) {
        await createBlankProject(dbCtxA.db, {
          id: `p16-init-${i}-${crypto.randomBytes(3).toString('hex')}`,
          title: `Init ${i}`,
          ownerUid: guestUid,
          visibility: 'private',
          maxProjectsForGuest: 5,
        });
      }

      // Fire 6 concurrent creates across two pools -> strictly 1 succeeds, 5 fail with 429 GUEST_LIMIT_REACHED
      const creates = await Promise.allSettled([
        createBlankProject(dbCtxA.db, { id: `p16-race-1-${crypto.randomBytes(3).toString('hex')}`, title: 'Race 1', ownerUid: guestUid, maxProjectsForGuest: 5 }),
        createBlankProject(dbCtxB.db, { id: `p16-race-2-${crypto.randomBytes(3).toString('hex')}`, title: 'Race 2', ownerUid: guestUid, maxProjectsForGuest: 5 }),
        createBlankProject(dbCtxA.db, { id: `p16-race-3-${crypto.randomBytes(3).toString('hex')}`, title: 'Race 3', ownerUid: guestUid, maxProjectsForGuest: 5 }),
        createBlankProject(dbCtxB.db, { id: `p16-race-4-${crypto.randomBytes(3).toString('hex')}`, title: 'Race 4', ownerUid: guestUid, maxProjectsForGuest: 5 }),
        createBlankProject(dbCtxA.db, { id: `p16-race-5-${crypto.randomBytes(3).toString('hex')}`, title: 'Race 5', ownerUid: guestUid, maxProjectsForGuest: 5 }),
        createBlankProject(dbCtxB.db, { id: `p16-race-6-${crypto.randomBytes(3).toString('hex')}`, title: 'Race 6', ownerUid: guestUid, maxProjectsForGuest: 5 }),
      ]);
      const okCreates = creates.filter((r) => r.status === 'fulfilled');
      const blockedCreates = creates.filter(
        (r) => r.status === 'rejected' && r.reason instanceof GuestError && r.reason.statusCode === 429 && r.reason.code === 'GUEST_LIMIT_REACHED',
      );
      assert.equal(okCreates.length, 1);
      assert.equal(blockedCreates.length, 5);

      const ownedAfter = await dbCtxA.db.select().from(schema.projects).where(eq(schema.projects.ownerUid, guestUid));
      assert.equal(ownedAfter.length, 5);

      // Existing sample reuse at cap=5 consumes no new slot and succeeds
      const reuseSample = await seedCase04(dbCtxA.db, {
        ownerUid: guestUid,
        ownerEmail: null,
        visibility: 'private',
        maxProjectsForGuest: 5,
      });
      assert.equal(reuseSample.seeded, false);
      assert.equal(reuseSample.projectId, seededSample.projectId);

      // True overwrite_existing import at cap=5 consumes no new slot and succeeds
      const winnerId = (okCreates[0] as PromiseFulfilledResult<{ project: { id: string } }>).value.project.id;
      const exported = await exportProjectBundle(dbCtxA.db, winnerId);
      const overwritten = await importProjectBundle(dbCtxA.db, exported, {
        mode: 'overwrite_existing',
        targetProjectId: winnerId,
        ownerUid: guestUid,
        visibility: 'private',
        maxProjectsForGuest: 5,
      });
      assert.equal(overwritten.project.id, winnerId);

      // Net-new import at cap=5 MUST be rejected with 429 GUEST_LIMIT_REACHED
      await assert.rejects(
        () =>
          importProjectBundle(dbCtxA.db, exported, {
            mode: 'create_new',
            ownerUid: guestUid,
            visibility: 'private',
            maxProjectsForGuest: 5,
          }),
        (err: unknown) => err instanceof GuestError && err.statusCode === 429 && err.code === 'GUEST_LIMIT_REACHED',
      );

      await dbCtxA.db.delete(schema.guestSessions).where(eq(schema.guestSessions.id, guestUid));
    } finally {
      await dbCtxA.close();
      await dbCtxB.close();
    }
  });

  it('P1-9 (real Postgres): deleteProject atomically records deleted_project_ids so immediate exit + pass-2 sweep deletes late-written blobs', async (t) => {
    const databaseUrl = process.env.FIELDNOTES_TEST_POSTGRES_URL?.trim();
    if (!databaseUrl) {
      t.skip('Set FIELDNOTES_TEST_POSTGRES_URL to run P1-9 real Postgres atomic tombstone test.');
      return;
    }

    const dbCtxA = await createDatabase({ databaseUrl });
    const dbCtxB = await createDatabase({ databaseUrl, runBootstrap: false });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-p19-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const guestUid = makeGuestUid();
      await insertGuestSession(dbCtxA.db, guestUid);
      const created = await createBlankProject(dbCtxA.db, {
        id: `p19-proj-${crypto.randomBytes(4).toString('hex')}`,
        title: 'Delayed Write Race',
        ownerUid: guestUid,
        visibility: 'private',
      });
      const projectId = created.project.id;

      // Delete project (must atomically write deleted_project_ids inside lifecycle tx)
      await deleteProject(dbCtxA.db, blobStorage, projectId, guestUid);

      // Immediately exit from second pool
      const runtimeB = createGuestRuntime({ db: dbCtxB.db, blobStorage, secondPassDelayMs: 0 });
      const status = await runtimeB.end(guestUid, 'exit');
      assert.equal(status, 'cleared');

      // Purge job MUST exist in pass=2 covering deleted projectId
      const jobsAfterPass1 = await dbCtxB.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobsAfterPass1.length, 1);
      assert.ok(jobsAfterPass1[0]!.projectIds.includes(projectId));
      assert.equal(jobsAfterPass1[0]!.pass, 2);

      // Simulate late-arriving blob written after Pass 1 listing (e.g. stopped writer)
      await blobStorage.putBlob({
        projectId,
        filename: 'late-orphan.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('orphan payload'),
      });
      assert.ok((await listFilesRecursive(tmpDir)).length > 0);

      // Pass 2 sweep deletes the late blob and removes the completed job row
      const processed = await runtimeB.processPendingPurgeJobs({ maxJobs: 10, budgetMs: 5_000 });
      assert.equal(processed, 1);
      assert.deepEqual(await listFilesRecursive(tmpDir), []);
      assert.equal((await dbCtxB.db.select().from(schema.guestPurgeJobs)).length, 0);
      runtimeB.close();
    } finally {
      await dbCtxA.close();
      await dbCtxB.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1-10 (real Postgres): inline Pass 1 lease prevents concurrent sweeper from repeating Pass 1, while expired lease is recovered', async (t) => {
    const databaseUrl = process.env.FIELDNOTES_TEST_POSTGRES_URL?.trim();
    if (!databaseUrl) {
      t.skip('Set FIELDNOTES_TEST_POSTGRES_URL to run P1-10 real Postgres inline lease test.');
      return;
    }

    const dbCtxA = await createDatabase({ databaseUrl });
    const dbCtxB = await createDatabase({ databaseUrl, runBootstrap: false });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-p110-'));
    try {
      const innerBlobs = new LocalFsBlobStorage(tmpDir);
      let deleteCalls = 0;
      let releaseFirstDelete!: () => void;
      let firstDeleteEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => { firstDeleteEntered = resolve; });
      const gatePromise = new Promise<void>((resolve) => { releaseFirstDelete = resolve; });

      const gatedBlobs = new Proxy(innerBlobs, {
        get(target, prop, receiver) {
          if (prop === 'deleteProjectBlobs') {
            return async (pid: string) => {
              deleteCalls += 1;
              if (deleteCalls === 1) {
                firstDeleteEntered();
                await gatePromise;
              }
              await target.deleteProjectBlobs(pid);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BlobStorageAdapter;

      const guestUid = makeGuestUid();
      const projectId = `p110-proj-${crypto.randomBytes(4).toString('hex')}`;
      await insertGuestSession(dbCtxA.db, guestUid);
      await seedFullProjectTree(dbCtxA.db, innerBlobs, guestUid, projectId, 'p110');

      const runtimeA = createGuestRuntime({
        db: dbCtxA.db,
        blobStorage: gatedBlobs,
        inlineLeaseMs: 20_000,
        secondPassDelayMs: 60_000,
      });
      const runtimeB = createGuestRuntime({
        db: dbCtxB.db,
        blobStorage: gatedBlobs,
        secondPassDelayMs: 60_000,
      });

      // Start inline end() on pool A and pause right inside Pass 1 blob deletion
      const endPromise = runtimeA.end(guestUid, 'exit');
      await enteredPromise;

      // Pool B runs sweeper while pool A holds the inline lease -> MUST claim 0 jobs and NOT re-invoke deleteProjectBlobs
      const claimedWhileActive = await runtimeB.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 2_000 });
      assert.equal(claimedWhileActive, 0);
      assert.equal(deleteCalls, 1);

      // Release pool A Pass 1 -> transitions cleanly to Pass 2
      releaseFirstDelete();
      const status = await endPromise;
      assert.equal(status, 'cleared');
      assert.equal(deleteCalls, 1);

      const [jobPass2] = await dbCtxA.db.select().from(schema.guestPurgeJobs);
      assert.equal(jobPass2?.pass, 2);

      // Cleanup job and verify expired inline lease recovery:
      await dbCtxA.db.delete(schema.guestPurgeJobs);
      const guestUid2 = makeGuestUid();
      const projectId2 = `p110-exp-${crypto.randomBytes(4).toString('hex')}`;
      await insertGuestSession(dbCtxA.db, guestUid2);
      await seedFullProjectTree(dbCtxA.db, innerBlobs, guestUid2, projectId2, 'p110e');

      // Insert an abandoned Pass 1 job whose inline lease already expired -> sweeper takes over cleanly
      await dbCtxA.db.delete(schema.guestSessions).where(eq(schema.guestSessions.id, guestUid2));
      await dbCtxA.db.insert(schema.guestPurgeJobs).values({
        id: `gpj_expired_${crypto.randomBytes(4).toString('hex')}`,
        projectIds: [projectId2],
        pass: 1,
        attempts: 0,
        nextAttemptAt: sql`NOW() - interval '5 seconds'`,
        lastErrorCode: 'LEASE:stale001',
      });
      const recovered = await runtimeB.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 5_000 });
      assert.equal(recovered, 1);
      assert.deepEqual(await listFilesRecursive(tmpDir), []);

      await dbCtxA.db.delete(schema.guestPurgeJobs);
      runtimeA.close();
      runtimeB.close();
    } finally {
      await dbCtxA.close();
      await dbCtxB.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P2-3: post-commit bookkeeping error on guest_purge_jobs returns 200 finishing (never 503 promising retention) and leaves durable job recoverable', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-p23-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const guestStore = createGuestSessionStore({ db: dbCtx.db, env: { FIELDNOTES_AUTH_MODE: 'firebase' } });
      const { token, identity } = await guestStore.create(null);
      await seedFullProjectTree(dbCtx.db, blobStorage, identity.uid, 'p23-proj', 'p23');

      // Inject a failure ONLY on the post-commit db.update(schema.guestPurgeJobs) bookkeeping call
      let failBookkeepingUpdate = true;
      const faultyDb = new Proxy(dbCtx.db, {
        get(target, prop, receiver) {
          if (prop === 'update') {
            return (table: unknown) => {
              if (failBookkeepingUpdate && table === schema.guestPurgeJobs) {
                return {
                  set: () => ({
                    where: async () => {
                      throw new Error('simulated post-commit bookkeeping failure');
                    },
                  }),
                };
              }
              return target.update(table as typeof schema.guestPurgeJobs);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as AppDatabase;

      const runtime = createGuestRuntime({
        db: faultyDb,
        blobStorage,
        inlineLeaseMs: 10,
        secondPassDelayMs: 0,
      });

      const app = express();
      app.use(express.json());
      app.use(
        '/api',
        createCloudAuthRouterAndMiddleware({
          db: dbCtx.db,
          env: { FIELDNOTES_AUTH_MODE: 'firebase' },
          guestStore,
          guestRuntime: runtime,
        }),
      );

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/auth/guest/end`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(res.status, 200, 'Post-commit bookkeeping error must return 200 finishing, never 503');
        const body = (await res.json()) as { ok: boolean; status: string };
        assert.deepEqual(body, { ok: true, status: 'finishing' });

        // Session & project deleted; durable purge job still exists for background recovery
        assert.equal((await dbCtx.db.select().from(schema.guestSessions)).length, 0);
        assert.equal((await dbCtx.db.select().from(schema.projects)).length, 0);
        const jobs = await dbCtx.db.select().from(schema.guestPurgeJobs);
        assert.equal(jobs.length, 1);

        // Once the fault clears and inline lease expires, background sweep finishes and deletes the job
        failBookkeepingUpdate = false;
        await dbCtx.db.execute(sql`UPDATE guest_purge_jobs SET next_attempt_at = NOW() - interval '1 second'`);
        const cleanRuntime = createGuestRuntime({ db: dbCtx.db, blobStorage, secondPassDelayMs: 0 });
        await cleanRuntime.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 5_000 });
        await cleanRuntime.processPendingPurgeJobs({ maxJobs: 4, budgetMs: 5_000 });
        assert.equal((await dbCtx.db.select().from(schema.guestPurgeJobs)).length, 0);
        assert.deepEqual(await listFilesRecursive(tmpDir), []);
        cleanRuntime.close();
      } finally {
        runtime.close();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      }
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('New P2: wrapped putBlob translates interrupted local write to GUEST_SESSION_ENDED on concurrent exit while preserving unrelated FS errors', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-newp2-'));
    try {
      const innerBlobs = new LocalFsBlobStorage(tmpDir);
      const guestUid = makeGuestUid();
      const projectId = `newp2-proj-${crypto.randomBytes(4).toString('hex')}`;
      await insertGuestSession(dbCtx.db, guestUid);
      await seedFullProjectTree(dbCtx.db, innerBlobs, guestUid, projectId, 'np2');

      let pauseEntered!: () => void;
      let releaseWrite!: () => void;
      const enteredPromise = new Promise<void>((resolve) => { pauseEntered = resolve; });
      const gatePromise = new Promise<void>((resolve) => { releaseWrite = resolve; });

      // Simulate LocalFsBlobStorage encountering ENOENT on rename because concurrent exit removed the dir
      const racingBlobs = new Proxy(innerBlobs, {
        get(target, prop, receiver) {
          if (prop === 'putBlob') {
            return async (input: Parameters<BlobStorageAdapter['putBlob']>[0]) => {
              pauseEntered();
              await gatePromise;
              // Simulate rename ENOENT against now-deleted project directory
              const enoent = Object.assign(new Error(`ENOENT: no such file or directory, rename '${input.projectId}'`), {
                code: 'ENOENT',
              });
              throw enoent;
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BlobStorageAdapter;

      const wrappedBlobs = wrapBlobStorageForGuests(racingBlobs, dbCtx.db);
      const runtime = createGuestRuntime({ db: dbCtx.db, blobStorage: innerBlobs, secondPassDelayMs: 0 });

      const putPromise = runtime.runInContext(guestUid, () =>
        wrappedBlobs.putBlob({
          projectId,
          filename: 'race.bin',
          mimeType: 'application/octet-stream',
          buffer: Buffer.from('racing write'),
        }),
      );
      await enteredPromise;

      // Concurrent guest exit deletes session, project, and blobs directory
      const exitStatus = await runtime.end(guestUid, 'exit');
      assert.equal(exitStatus, 'cleared');

      // Release paused write -> must be translated to 401 GUEST_SESSION_ENDED (NOT raw ENOENT)
      releaseWrite();
      await assert.rejects(
        () => putPromise,
        (err: unknown) => err instanceof GuestError && err.statusCode === 401 && err.code === 'GUEST_SESSION_ENDED',
      );

      await runtime.processPendingPurgeJobs({ maxJobs: 10, budgetMs: 5_000 });
      assert.deepEqual(await listFilesRecursive(tmpDir), []);

      // Control check: an unrelated FS error while guest session is STILL ACTIVE must be preserved untouched
      const activeGuestUid = makeGuestUid();
      await insertGuestSession(dbCtx.db, activeGuestUid);
      const eaccesBlobs = new Proxy(innerBlobs, {
        get(target, prop, receiver) {
          if (prop === 'putBlob') {
            return async () => {
              throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BlobStorageAdapter;
      const wrappedActive = wrapBlobStorageForGuests(eaccesBlobs, dbCtx.db);
      await assert.rejects(
        () =>
          runtime.runInContext(activeGuestUid, () =>
            wrappedActive.putBlob({
              projectId: 'unrelated-proj',
              filename: 'x.bin',
              mimeType: 'application/octet-stream',
              buffer: Buffer.from('abc'),
            }),
          ),
        (err: unknown) => !(err instanceof GuestError) && (err as { code?: string })?.code === 'EACCES',
      );
      runtime.close();
    } finally {
      await dbCtx.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P2-1 (real Postgres): two sequential lock waits stay bounded within sweep budgetMs and defer work cleanly', async (t) => {
    const databaseUrl = process.env.FIELDNOTES_TEST_POSTGRES_URL?.trim();
    if (!databaseUrl) {
      t.skip('Set FIELDNOTES_TEST_POSTGRES_URL to run P2-1 real Postgres sequential lock deadline test.');
      return;
    }

    const dbCtx = await createDatabase({ databaseUrl });
    const dbLock1 = await createDatabase({ databaseUrl, runBootstrap: false });
    const dbLock2 = await createDatabase({ databaseUrl, runBootstrap: false });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-guest-p21-locks-'));
    try {
      const blobStorage = new LocalFsBlobStorage(tmpDir);
      const guestUid = makeGuestUid();
      const projectId = `p21-locks-${crypto.randomBytes(4).toString('hex')}`;
      await insertGuestSession(dbCtx.db, guestUid, { expiresAt: new Date(Date.now() - 60_000) });
      await dbCtx.db.execute(sql`UPDATE guest_sessions SET expires_at = NOW() - interval '1 minute' WHERE id = ${guestUid}`);
      await seedFullProjectTree(dbCtx.db, blobStorage, guestUid, projectId, 'p21l');

      let lock1Held!: () => void;
      let lock2Held!: () => void;
      let releaseLock1!: () => void;
      let releaseLock2!: () => void;
      const lock1Ready = new Promise<void>((r) => { lock1Held = r; });
      const lock2Ready = new Promise<void>((r) => { lock2Held = r; });
      const lock1Done = new Promise<void>((r) => { releaseLock1 = r; });
      const lock2Done = new Promise<void>((r) => { releaseLock2 = r; });

      // Connection 1 holds project lifecycle advisory lock (~600ms)
      const hold1 = dbLock1.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:project-lifecycle'))`);
        lock1Held();
        await lock1Done;
      });
      // Connection 2 holds conflicting SHARE ROW EXCLUSIVE lock on sources (~1600ms)
      const hold2 = dbLock2.db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE sources IN SHARE ROW EXCLUSIVE MODE`);
        lock2Held();
        await lock2Done;
      });
      await Promise.all([lock1Ready, lock2Ready]);

      const runtime = createGuestRuntime({ db: dbCtx.db, blobStorage, secondPassDelayMs: 0 });
      const timer1 = setTimeout(() => releaseLock1(), 600);
      const timer2 = setTimeout(() => releaseLock2(), 1_600);

      const started = Date.now();
      await runtime.sweep({ maxSessions: 2, budgetMs: 1_100 });
      const elapsedMs = Date.now() - started;

      clearTimeout(timer1);
      clearTimeout(timer2);
      releaseLock1();
      releaseLock2();
      await Promise.all([hold1, hold2]);

      // Sweep MUST abort lock #2 around the 1100ms total deadline (not wait 600 + 1100 = 1700ms!)
      assert.ok(elapsedMs < 1_450, `Expected sequential two-lock sweep to stay near 1100ms budget, took ${elapsedMs}ms`);

      // Session stays durably revoked so the next sweep cleans everything to 0 residue
      await runtime.sweep({ maxSessions: 2, budgetMs: 5_000 });
      await runtime.processPendingPurgeJobs({ maxJobs: 10, budgetMs: 5_000 });
      assert.equal((await dbCtx.db.select().from(schema.guestSessions).where(eq(schema.guestSessions.id, guestUid))).length, 0);
      assert.equal((await dbCtx.db.select().from(schema.projects).where(eq(schema.projects.id, projectId))).length, 0);
      assert.deepEqual(await listFilesRecursive(tmpDir), []);
      runtime.close();
    } finally {
      await dbCtx.close();
      await dbLock1.close();
      await dbLock2.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
