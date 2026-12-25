import crypto from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { schema, type AppDatabase } from '../db/client';
import { lockProjectLifecycle } from '../db/workspaceHydrator';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import {
  GUEST_UID_RE,
  isGuestUid,
  readGuestLimitsConfig,
  type GuestEndReason,
  type GuestEndStatus,
  type GuestRuntime,
} from './contract';
import { abortAllGuestWork, extractPgRows, runInGuestContext } from './guestWork';

const DEFAULT_SECOND_PASS_DELAY_MS = 5 * 60_000;
const DEFAULT_PURGE_TIMEOUT_MS = 8_000;
const DEFAULT_INLINE_LEASE_BUFFER_MS = 5_000;
const DEFAULT_SWEEP_LEASE_MS = 30_000;
const DEFAULT_RETRY_BACKOFF_SCHEDULE_MS: ReadonlyArray<number> = [
  60_000,
  300_000,
  1_800_000,
  3_600_000,
];
const DEFAULT_TOUCH_THROTTLE_MS = 60_000;
const MAX_DEADLOCK_RETRIES = 3;

export interface CreateGuestRuntimeOptions {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  env?: Record<string, string | undefined>;
  onEvictProjectCaches?: (projectIds: string[]) => void;
  secondPassDelayMs?: number;
  purgeTimeoutMs?: number;
  inlineLeaseMs?: number;
  retryBackoffScheduleMs?: ReadonlyArray<number>;
  touchThrottleMs?: number;
}

export interface GuestRuntimeInstance extends GuestRuntime {
  processPendingPurgeJobs(opts?: { maxJobs?: number; budgetMs?: number }): Promise<number>;
  isSessionActive(uid: string): Promise<boolean>;
  touchSession(uid: string): Promise<void>;
  close(): void;
}

function isPgDeadlockError(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '40P01' || e?.cause?.code === '40P01';
}

function isPgLockOrStatementTimeoutError(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = typeof e?.code === 'string' ? e.code : typeof e?.cause?.code === 'string' ? e.cause.code : '';
  return code === '55P03' || code === '57014';
}

async function applyRemainingPgTimeouts(
  tx: Pick<AppDatabase, 'execute'>,
  deadlineMs: number,
): Promise<number> {
  const remMs = Math.floor(deadlineMs - Date.now());
  if (remMs <= 0) throw new PurgeTimeoutError();
  const clamped = Math.max(10, remMs);
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${clamped}ms'`));
  await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${clamped}ms'`));
  return clamped;
}

const pgNowPlusMs = (ms: number) =>
  ms <= 0
    ? sql`NOW()`
    : sql`NOW() + (${Math.floor(ms)}::double precision * interval '1 millisecond')`;
function makeLeaseMarker(): string {
  return `LEASE:${crypto.randomBytes(6).toString('hex')}`;
}

function errorCodeOf(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; name?: unknown };
    if (typeof e.code === 'string' && e.code.trim()) return e.code.trim();
    if (typeof e.name === 'string' && e.name.trim()) return e.name.trim();
  }
  return 'PURGE_FAILED';
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

class PurgeTimeoutError extends Error {
  readonly code = 'PURGE_TIMEOUT';
  constructor(message = 'Guest blob purge timed out.') {
    super(message);
    this.name = 'PurgeTimeoutError';
  }
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) throw new PurgeTimeoutError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new PurgeTimeoutError()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function parsePositiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export function createGuestRuntime(options: CreateGuestRuntimeOptions): GuestRuntimeInstance {
  const { db, blobStorage, onEvictProjectCaches } = options;
  const env = options.env ?? process.env;
  const secondPassDelayMs = options.secondPassDelayMs
    ?? parsePositiveMs(env.FIELDNOTES_GUEST_SECOND_PASS_DELAY_MS, DEFAULT_SECOND_PASS_DELAY_MS);
  const purgeTimeoutMs = options.purgeTimeoutMs ?? DEFAULT_PURGE_TIMEOUT_MS;
  const inlineLeaseMs = options.inlineLeaseMs
    ?? Math.max(purgeTimeoutMs + DEFAULT_INLINE_LEASE_BUFFER_MS, 15_000);
  const retryBackoffScheduleMs = options.retryBackoffScheduleMs?.length
    ? options.retryBackoffScheduleMs
    : DEFAULT_RETRY_BACKOFF_SCHEDULE_MS;
  const touchThrottleMs = options.touchThrottleMs ?? DEFAULT_TOUCH_THROTTLE_MS;

  const lastTouchMs = new Map<string, number>();
  let closed = false;

  const getLimits = () => readGuestLimitsConfig(env);

  const purgeJobBlobs = async (
    jobId: string,
    leaseMarker: string,
    projectIds: string[],
    pass: number,
    attempts: number,
    deadlineMs: number,
  ): Promise<GuestEndStatus> => {
    const uniqueProjectIds = Array.from(new Set(projectIds.filter((id) => typeof id === 'string' && id.trim().length > 0)));
    if (uniqueProjectIds.length === 0) {
      try {
        await db
          .delete(schema.guestPurgeJobs)
          .where(and(eq(schema.guestPurgeJobs.id, jobId), eq(schema.guestPurgeJobs.lastErrorCode, leaseMarker)));
        return 'cleared';
      } catch {
        return 'finishing';
      }
    }

    let existingSet = new Set<string>();
    try {
      const remainingBeforeSelect = deadlineMs - Date.now();
      if (remainingBeforeSelect <= 0) throw new PurgeTimeoutError();
      const existingRows = await runWithTimeout(
        db
          .select({ id: schema.projects.id })
          .from(schema.projects)
          .where(inArray(schema.projects.id, uniqueProjectIds)),
        remainingBeforeSelect,
      );
      existingSet = new Set(existingRows.map((r) => r.id));
    } catch (err) {
      const delayMs = retryBackoffScheduleMs[Math.min(attempts, retryBackoffScheduleMs.length - 1)]!;
      await db
        .update(schema.guestPurgeJobs)
        .set({
          attempts: attempts + 1,
          nextAttemptAt: pgNowPlusMs(delayMs),
          lastErrorCode: errorCodeOf(err),
        })
        .where(and(eq(schema.guestPurgeJobs.id, jobId), eq(schema.guestPurgeJobs.lastErrorCode, leaseMarker)))
        .catch(() => {});
      return 'finishing';
    }

    let lastErrorCode: string | null = null;
    let allSucceeded = true;

    for (const pid of uniqueProjectIds) {
      if (existingSet.has(pid)) {
        // Safety redline: never delete blobs for a project row that still exists in DB.
        allSucceeded = false;
        lastErrorCode = 'PROJECT_STILL_EXISTS';
        continue;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        allSucceeded = false;
        lastErrorCode = 'PURGE_TIMEOUT';
        break;
      }
      try {
        await runWithTimeout(blobStorage.deleteProjectBlobs(pid), remainingMs);
      } catch (err) {
        allSucceeded = false;
        lastErrorCode = errorCodeOf(err);
      }
    }

    if (allSucceeded) {
      try {
        if (pass === 1) {
          // Ownership-checked transition: only advance Pass 1 -> Pass 2 if we still hold our lease.
          await db
            .update(schema.guestPurgeJobs)
            .set({
              pass: 2,
              attempts: 0,
              nextAttemptAt: pgNowPlusMs(secondPassDelayMs),
              lastErrorCode: null,
            })
            .where(
              and(
                eq(schema.guestPurgeJobs.id, jobId),
                eq(schema.guestPurgeJobs.pass, 1),
                eq(schema.guestPurgeJobs.lastErrorCode, leaseMarker),
              ),
            );
        } else {
          await db
            .delete(schema.guestPurgeJobs)
            .where(
              and(
                eq(schema.guestPurgeJobs.id, jobId),
                eq(schema.guestPurgeJobs.lastErrorCode, leaseMarker),
              ),
            );
        }
        return 'cleared';
      } catch {
        // Post-commit bookkeeping error MUST NOT throw 503 after Tx 2 already deleted the session.
        // The durable purge job remains queued and will be recovered once the lease expires (P2-3).
        return 'finishing';
      }
    }

    const delayMs = retryBackoffScheduleMs[Math.min(attempts, retryBackoffScheduleMs.length - 1)]!;
    await db
      .update(schema.guestPurgeJobs)
      .set({
        attempts: attempts + 1,
        nextAttemptAt: pgNowPlusMs(delayMs),
        lastErrorCode: lastErrorCode ?? 'PURGE_FAILED',
      })
      .where(and(eq(schema.guestPurgeJobs.id, jobId), eq(schema.guestPurgeJobs.lastErrorCode, leaseMarker)))
      .catch(() => {});
    return 'finishing';
  };

  const endWithDeadline = async (
    uid: string,
    _reason: GuestEndReason,
    deadlineMs: number,
    enforceLockDeadline: boolean,
  ): Promise<GuestEndStatus> => {
    // Safety redline (§C7 / T21): reject any invalid session id before touching DB or storage.
    if (typeof uid !== 'string' || !GUEST_UID_RE.test(uid)) {
      throw new Error(`Refusing to purge invalid guest uid: "${String(uid)}"`);
    }

    lastTouchMs.delete(uid);

    // Phase 1 (Tx 1): immediately revoke session so all future/concurrent checks fail.
    let revokedRows: Array<{ id: string }>;
    try {
      if (enforceLockDeadline) {
        if (Date.now() >= deadlineMs) return 'finishing';
        revokedRows = await db.transaction(async (tx) => {
          await applyRemainingPgTimeouts(tx, deadlineMs);
          return extractPgRows<{ id: string }>(
            await tx.execute(sql`
              UPDATE guest_sessions
              SET revoked_at = COALESCE(revoked_at, NOW())
              WHERE id = ${uid}
              RETURNING id
            `),
          );
        });
      } else {
        revokedRows = extractPgRows<{ id: string }>(
          await db.execute(sql`
            UPDATE guest_sessions
            SET revoked_at = COALESCE(revoked_at, NOW())
            WHERE id = ${uid}
            RETURNING id
          `),
        );
      }
    } catch (err) {
      if (enforceLockDeadline && (err instanceof PurgeTimeoutError || isPgLockOrStatementTimeoutError(err))) {
        return 'finishing';
      }
      throw err;
    }

    // Phase 2: immediately cancel in-flight requests and SSE streams on this instance.
    abortAllGuestWork(uid);

    if (revokedRows.length === 0) {
      return 'cleared';
    }

    // Phase 3 (Tx 2): lock lifecycle + content tables (incl. agent_messages) in canonical order,
    // recomputing remaining lock_timeout + statement_timeout before EACH blocking step (P2-1),
    // collect project IDs, queue durable blob purge job WITH an inline lease (P1-10),
    // and delete the guest_sessions row (cascading).
    let txResult: {
      projectIds: string[];
      jobId: string | null;
      leaseMarker: string | null;
      alreadyPurged: boolean;
    } | null = null;
    for (let attempt = 0; attempt <= MAX_DEADLOCK_RETRIES; attempt++) {
      if (enforceLockDeadline && Date.now() >= deadlineMs) {
        return 'finishing';
      }
      try {
        txResult = await db.transaction(async (tx) => {
          if (enforceLockDeadline) {
            await applyRemainingPgTimeouts(tx, deadlineMs);
          }
          await lockProjectLifecycle(tx as unknown as AppDatabase);

          if (enforceLockDeadline) {
            await applyRemainingPgTimeouts(tx, deadlineMs);
          }
          await tx.execute(
            sql`LOCK TABLE sources, source_anchors, data_slices, project_themes, agent_messages IN ROW EXCLUSIVE MODE`,
          );

          if (enforceLockDeadline) {
            await applyRemainingPgTimeouts(tx, deadlineMs);
          }
          const sessRows = extractPgRows<{ id: string; deleted_project_ids: string[] | null }>(
            await tx.execute(sql`
              SELECT id, deleted_project_ids
              FROM guest_sessions
              WHERE id = ${uid} AND revoked_at IS NOT NULL
              FOR UPDATE
            `),
          );
          if (sessRows.length === 0) {
            return {
              projectIds: [] as string[],
              jobId: null as string | null,
              leaseMarker: null as string | null,
              alreadyPurged: true,
            };
          }
          const existingRows = await tx
            .select({ id: schema.projects.id })
            .from(schema.projects)
            .where(eq(schema.projects.ownerUid, uid));
          const deletedIds = Array.isArray(sessRows[0]!.deleted_project_ids)
            ? sessRows[0]!.deleted_project_ids
            : [];
          const projectIds = Array.from(
            new Set([
              ...existingRows.map((r) => r.id),
              ...deletedIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
            ]),
          );
          let jobId: string | null = null;
          let leaseMarker: string | null = null;
          if (projectIds.length > 0) {
            jobId = `gpj_${crypto.randomUUID()}`;
            leaseMarker = makeLeaseMarker();
            await tx.insert(schema.guestPurgeJobs).values({
              id: jobId,
              projectIds,
              pass: 1,
              attempts: 0,
              nextAttemptAt: pgNowPlusMs(inlineLeaseMs),
              lastErrorCode: leaseMarker,
            });
          }
          // Cascading FK deletes projects and all 15 child tables; never DELETE FROM projects by owner_uid.
          await tx.execute(sql`DELETE FROM guest_sessions WHERE id = ${uid}`);
          return { projectIds, jobId, leaseMarker, alreadyPurged: false };
        });
        break;
      } catch (err) {
        if (enforceLockDeadline && (err instanceof PurgeTimeoutError || isPgLockOrStatementTimeoutError(err))) {
          return 'finishing';
        }
        if (isPgDeadlockError(err) && attempt < MAX_DEADLOCK_RETRIES) {
          const jitterMs = 20 + Math.floor(Math.random() * 60) * (attempt + 1);
          if (enforceLockDeadline && Date.now() + jitterMs >= deadlineMs) {
            return 'finishing';
          }
          await sleepMs(jitterMs);
          continue;
        }
        throw err;
      }
    }

    if (!txResult || txResult.alreadyPurged || txResult.projectIds.length === 0 || !txResult.jobId || !txResult.leaseMarker) {
      return 'cleared';
    }

    // Phase 4: evict in-memory caches and delete blobs within the single shared deadline.
    // Tx 2 already committed deletion + durable purge job, so any post-commit failure
    // safely degrades to `'finishing'` rather than throwing 503 (P2-3).
    try {
      onEvictProjectCaches?.(txResult.projectIds);
    } catch {
      // Best-effort cache eviction must never abort blob cleanup.
    }

    try {
      return await purgeJobBlobs(
        txResult.jobId,
        txResult.leaseMarker,
        txResult.projectIds,
        1,
        0,
        deadlineMs,
      );
    } catch {
      return 'finishing';
    }
  };

  const end = async (uid: string, reason: GuestEndReason): Promise<GuestEndStatus> =>
    endWithDeadline(uid, reason, Date.now() + purgeTimeoutMs, false);

  const processPendingPurgeJobsWithDeadline = async (
    maxJobs: number,
    deadlineMs: number,
  ): Promise<number> => {
    if (closed || Date.now() >= deadlineMs) return 0;
    const safeMaxJobs = Math.max(1, Math.floor(maxJobs));
    const leaseMarker = makeLeaseMarker();
    const claimLeaseMs = Math.max(DEFAULT_SWEEP_LEASE_MS, Math.max(100, deadlineMs - Date.now()) + 5_000);

    let claimed: Array<{
      id: string;
      project_ids: string[] | null;
      pass: number;
      attempts: number;
    }>;
    try {
      claimed = await db.transaction(async (tx) => {
        await applyRemainingPgTimeouts(tx, deadlineMs);
        return extractPgRows<{
          id: string;
          project_ids: string[] | null;
          pass: number;
          attempts: number;
        }>(
          await tx.execute(sql`
            WITH due AS (
              SELECT id
              FROM guest_purge_jobs
              WHERE next_attempt_at <= NOW()
              ORDER BY next_attempt_at ASC
              LIMIT ${safeMaxJobs}::integer
              FOR UPDATE SKIP LOCKED
            )
            UPDATE guest_purge_jobs gpj
            SET next_attempt_at = NOW() + (${Math.floor(claimLeaseMs)}::double precision * interval '1 millisecond'),
                last_error_code = ${leaseMarker}
            FROM due
            WHERE gpj.id = due.id
            RETURNING gpj.id, gpj.project_ids, gpj.pass, gpj.attempts
          `),
        );
      });
    } catch (err) {
      if (err instanceof PurgeTimeoutError || isPgLockOrStatementTimeoutError(err)) {
        return 0;
      }
      throw err;
    }

    let processed = 0;
    for (const job of claimed) {
      if (closed || Date.now() >= deadlineMs) {
        // Return unclaimed lease back to NOW() if we ran out of budget before touching this job.
        await db
          .update(schema.guestPurgeJobs)
          .set({ nextAttemptAt: sql`NOW()`, lastErrorCode: null })
          .where(and(eq(schema.guestPurgeJobs.id, job.id), eq(schema.guestPurgeJobs.lastErrorCode, leaseMarker)))
          .catch(() => {});
        continue;
      }
      const pids = Array.isArray(job.project_ids) ? job.project_ids : [];
      try {
        onEvictProjectCaches?.(pids);
      } catch {
        // Ignore cache eviction errors during sweep.
      }
      await purgeJobBlobs(
        job.id,
        leaseMarker,
        pids,
        Number(job.pass ?? 1),
        Number(job.attempts ?? 0),
        deadlineMs,
      );
      processed += 1;
    }
    return processed;
  };

  const processPendingPurgeJobs = async (opts?: { maxJobs?: number; budgetMs?: number }): Promise<number> => {
    const maxJobs = Math.max(1, Math.floor(opts?.maxJobs ?? 4));
    const budgetMs = Math.max(100, Math.floor(opts?.budgetMs ?? purgeTimeoutMs));
    return processPendingPurgeJobsWithDeadline(maxJobs, Date.now() + budgetMs);
  };

  const sweep = async (opts: { maxSessions: number; budgetMs: number }): Promise<void> => {
    if (closed) return;
    const maxSessions = Math.max(1, Math.floor(opts.maxSessions || 2));
    const budgetMs = Math.max(100, Math.floor(opts.budgetMs || 1500));
    const deadlineMs = Date.now() + budgetMs;
    const { idleMinutes } = getLimits();

    let claimedSessions: Array<{ id: string }> = [];
    try {
      claimedSessions = await db.transaction(async (tx) => {
        await applyRemainingPgTimeouts(tx, deadlineMs);
        return extractPgRows<{ id: string }>(
          await tx.execute(sql`
            WITH due AS (
              SELECT id
              FROM guest_sessions
              WHERE revoked_at IS NOT NULL
                 OR expires_at <= NOW()
                 OR last_seen_at <= NOW() - (${idleMinutes}::integer * interval '1 minute')
              ORDER BY COALESCE(revoked_at, expires_at, last_seen_at) ASC
              LIMIT ${maxSessions}::integer
              FOR UPDATE SKIP LOCKED
            )
            UPDATE guest_sessions gs
            SET revoked_at = COALESCE(gs.revoked_at, NOW())
            FROM due
            WHERE gs.id = due.id
            RETURNING gs.id
          `),
        );
      });
    } catch (err) {
      if (err instanceof PurgeTimeoutError || isPgLockOrStatementTimeoutError(err)) {
        return;
      }
      throw err;
    }

    for (const row of claimedSessions) {
      if (closed || Date.now() >= deadlineMs) break;
      await endWithDeadline(row.id, 'expired', deadlineMs, true).catch(() => {});
    }

    if (!closed && Date.now() < deadlineMs) {
      await processPendingPurgeJobsWithDeadline(maxSessions, deadlineMs).catch(() => {});
    }

    if (!closed && Date.now() < deadlineMs) {
      await db
        .transaction(async (tx) => {
          await applyRemainingPgTimeouts(tx, deadlineMs);
          await tx.execute(sql`DELETE FROM guest_usage_counters WHERE expires_at < NOW()`);
        })
        .catch(() => {});
    }
  };

  const isSessionActive = async (uid: string): Promise<boolean> => {
    if (closed || !isGuestUid(uid)) return false;
    const { idleMinutes } = getLimits();
    const rows = extractPgRows<{ active: boolean }>(
      await db.execute(sql`
        SELECT (
          revoked_at IS NULL
          AND expires_at > NOW()
          AND last_seen_at > NOW() - (${idleMinutes}::integer * interval '1 minute')
        ) AS active
        FROM guest_sessions
        WHERE id = ${uid}
        LIMIT 1
      `),
    );
    return rows.length > 0 && rows[0]!.active === true;
  };

  const touchSession = async (uid: string): Promise<void> => {
    if (closed || !isGuestUid(uid)) return;
    const nowMs = Date.now();
    const prevMs = lastTouchMs.get(uid) ?? 0;
    if (nowMs - prevMs < touchThrottleMs) return;
    if (lastTouchMs.size > 1000) lastTouchMs.clear();
    lastTouchMs.set(uid, nowMs);
    const { idleMinutes } = getLimits();
    await db.execute(sql`
      UPDATE guest_sessions
      SET last_seen_at = NOW()
      WHERE id = ${uid}
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND last_seen_at > NOW() - (${idleMinutes}::integer * interval '1 minute')
    `);
  };

  const close = (): void => {
    closed = true;
    lastTouchMs.clear();
  };

  return {
    runInContext: runInGuestContext,
    end,
    sweep,
    processPendingPurgeJobs,
    isSessionActive,
    touchSession,
    close,
  };
}
