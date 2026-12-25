import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import type { AppDatabase } from '../db/client';
import type { ManageableModelRouter } from '../providers/modelRouter';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import {
  GUEST_UID_RE,
  GuestError,
  readGuestLimitsConfig,
  type GuestLimitsConfig,
} from './contract';

export const GUEST_SESSION_ENDED_MESSAGE = 'This guest visit has ended and its content was cleared.';
export const GUEST_LIMIT_MODEL_MESSAGE = '这次游客体验的 AI 用量已用完。已有内容仍可查看和导出；使用 Google 账号登录可继续。';
export const GUEST_LIMIT_UPLOAD_FILE_MESSAGE = '单个文件超过游客体验的大小上限。已有内容仍可查看和导出；使用 Google 账号登录可继续。';
export const GUEST_LIMIT_UPLOAD_TOTAL_MESSAGE = '这次游客体验的上传总量已用完。已有内容仍可查看和导出；使用 Google 账号登录可继续。';
export const GUEST_NOT_ALLOWED_MESSAGE = 'Guest visits cannot modify or test shared model configurations.';

interface PrechargedUploadMarker {
  chargedBytes: number;
  blobConsumed: boolean;
}

interface GuestContextStore {
  uid: string;
  prechargedUpload?: PrechargedUploadMarker;
}

const guestAls = new AsyncLocalStorage<GuestContextStore>();
const guestAbortControllers = new Map<string, Set<AbortController>>();
const guestSseDisconnects = new Map<string, Set<() => void>>();

function assertValidGuestUid(uid: string): void {
  if (typeof uid !== 'string' || !GUEST_UID_RE.test(uid)) {
    throw new Error(`Invalid guest session uid: "${String(uid)}"`);
  }
}

export function extractPgRows<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

export function runInGuestContext<T>(uid: string, fn: () => T): T {
  assertValidGuestUid(uid);
  return guestAls.run({ uid }, fn);
}

/**
 * Runs a multipart upload handler after upload bytes have already been atomically
 * reserved so subsequent binary `putBlob` does not double-charge while direct
 * `putBlob` calls remain independently guarded (P1-8).
 */
export function runWithPrechargedGuestUpload<T>(uid: string, chargedBytes: number, fn: () => T): T {
  assertValidGuestUid(uid);
  return guestAls.run(
    { uid, prechargedUpload: { chargedBytes: Math.max(0, Math.floor(chargedBytes)), blobConsumed: false } },
    fn,
  );
}

export function getActiveGuestUid(): string | null {
  return guestAls.getStore()?.uid ?? null;
}

export interface GuestAbortRegistration {
  controller: AbortController;
  signal: AbortSignal;
  dispose: () => void;
}

export function registerGuestAbortController(uid: string): GuestAbortRegistration {
  assertValidGuestUid(uid);
  const controller = new AbortController();
  let set = guestAbortControllers.get(uid);
  if (!set) {
    set = new Set();
    guestAbortControllers.set(uid, set);
  }
  set.add(controller);
  const dispose = () => {
    const activeSet = guestAbortControllers.get(uid);
    if (!activeSet) return;
    activeSet.delete(controller);
    if (activeSet.size === 0) guestAbortControllers.delete(uid);
  };
  return { controller, signal: controller.signal, dispose };
}

export function registerGuestSseDisconnect(uid: string, closeFn: () => void): () => void {
  assertValidGuestUid(uid);
  let set = guestSseDisconnects.get(uid);
  if (!set) {
    set = new Set();
    guestSseDisconnects.set(uid, set);
  }
  set.add(closeFn);
  return () => {
    const activeSet = guestSseDisconnects.get(uid);
    if (!activeSet) return;
    activeSet.delete(closeFn);
    if (activeSet.size === 0) guestSseDisconnects.delete(uid);
  };
}

export function abortAllGuestWork(uid: string): void {
  const controllers = guestAbortControllers.get(uid);
  if (controllers) {
    guestAbortControllers.delete(uid);
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE));
      }
    }
  }
  const disconnects = guestSseDisconnects.get(uid);
  if (disconnects) {
    guestSseDisconnects.delete(uid);
    for (const closeFn of disconnects) {
      try {
        closeFn();
      } catch {
        // Best-effort stream teardown during session abort.
      }
    }
  }
}

export function mergeAbortSignals(
  callerSignal: AbortSignal | undefined,
  guestSignal: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  if (!callerSignal) return { signal: guestSignal, dispose: () => {} };
  const merged = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!merged.signal.aborted) {
      merged.abort(src.reason);
    }
  };
  const onCallerAbort = () => forward(callerSignal);
  const onGuestAbort = () => forward(guestSignal);
  if (callerSignal.aborted) {
    forward(callerSignal);
    return { signal: merged.signal, dispose: () => {} };
  }
  if (guestSignal.aborted) {
    forward(guestSignal);
    return { signal: merged.signal, dispose: () => {} };
  }
  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  guestSignal.addEventListener('abort', onGuestAbort, { once: true });
  return {
    signal: merged.signal,
    dispose: () => {
      callerSignal.removeEventListener('abort', onCallerAbort);
      guestSignal.removeEventListener('abort', onGuestAbort);
    },
  };
}

function dailyModelsBucket(now = new Date()): string {
  return `guest_daily_models:${now.toISOString().slice(0, 10)}`;
}

async function isSessionStillActiveRow(
  db: AppDatabase,
  uid: string,
  idleMinutes: number,
): Promise<boolean> {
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
}

export async function consumeGuestModelCalls(
  db: AppDatabase,
  uid: string,
  units: number,
  config?: GuestLimitsConfig,
): Promise<number> {
  assertValidGuestUid(uid);
  const cfg = config ?? readGuestLimitsConfig();
  if (!Number.isFinite(units) || units < 0) {
    throw new Error(`Invalid guest model call units: ${String(units)}`);
  }
  const safeUnits = Math.floor(units);
  if (safeUnits === 0) {
    const active = await isSessionStillActiveRow(db, uid, cfg.idleMinutes);
    if (!active) throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
    return 0;
  }

  if (safeUnits > cfg.dailyModelCallsCap) {
    throw new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_MODEL_MESSAGE);
  }

  const bucket = dailyModelsBucket();
  const dailyRows = extractPgRows<{ count: string | number }>(
    await db.execute(sql`
      INSERT INTO guest_usage_counters (bucket, count, expires_at)
      VALUES (${bucket}, ${safeUnits}::bigint, NOW() + interval '2 days')
      ON CONFLICT (bucket) DO UPDATE
        SET count = guest_usage_counters.count + ${safeUnits}::bigint
        WHERE guest_usage_counters.count + ${safeUnits}::bigint <= ${cfg.dailyModelCallsCap}::bigint
      RETURNING count
    `),
  );
  if (dailyRows.length === 0) {
    throw new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_MODEL_MESSAGE);
  }

  const sessionRows = extractPgRows<{ model_calls: string | number }>(
    await db.execute(sql`
      UPDATE guest_sessions
      SET model_calls = model_calls + ${safeUnits}::integer
      WHERE id = ${uid}
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND last_seen_at > NOW() - (${cfg.idleMinutes}::integer * interval '1 minute')
        AND model_calls + ${safeUnits}::integer <= ${cfg.modelCallsPerSession}::integer
      RETURNING model_calls
    `),
  );
  if (sessionRows.length === 0) {
    await db.execute(sql`
      UPDATE guest_usage_counters
      SET count = GREATEST(0, count - ${safeUnits}::bigint)
      WHERE bucket = ${bucket}
    `).catch(() => {});
    const active = await isSessionStillActiveRow(db, uid, cfg.idleMinutes);
    if (!active) {
      throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
    }
    throw new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_MODEL_MESSAGE);
  }

  return Number(sessionRows[0]!.model_calls);
}

export async function consumeGuestUploadBytes(
  db: AppDatabase,
  uid: string,
  bytes: number,
  config?: GuestLimitsConfig,
): Promise<number> {
  assertValidGuestUid(uid);
  const cfg = config ?? readGuestLimitsConfig();
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new Error(`Invalid guest upload byte count: ${String(bytes)}`);
  }
  const safeBytes = Math.floor(bytes);
  if (safeBytes > cfg.maxFileBytes) {
    throw new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_UPLOAD_FILE_MESSAGE);
  }

  const rows = extractPgRows<{ upload_bytes: string | number }>(
    await db.execute(sql`
      UPDATE guest_sessions
      SET upload_bytes = upload_bytes + ${safeBytes}::bigint
      WHERE id = ${uid}
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND last_seen_at > NOW() - (${cfg.idleMinutes}::integer * interval '1 minute')
        AND upload_bytes + ${safeBytes}::bigint <= ${cfg.maxTotalUploadBytes}::bigint
      RETURNING upload_bytes
    `),
  );
  if (rows.length === 0) {
    const active = await isSessionStillActiveRow(db, uid, cfg.idleMinutes);
    if (!active) {
      throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
    }
    throw new GuestError(429, 'GUEST_LIMIT_REACHED', GUEST_LIMIT_UPLOAD_TOTAL_MESSAGE);
  }
  return Number(rows[0]!.upload_bytes);
}

const FORBIDDEN_GUEST_ROUTER_METHODS: ReadonlySet<PropertyKey> = new Set([
  'upsertProviderProfile',
  'updateSlotBindings',
  'promoteUnverifiedDraft',
  'discardUnverifiedDraft',
  'deleteProviderProfile',
  'deleteProviderProfileWithImpact',
  'clearProviderCredential',
  'resetModels',
  'testProviderConnection',
]);

export function wrapModelRouterForGuests(
  modelRouter: ManageableModelRouter,
  db: AppDatabase,
  env?: Record<string, string | undefined>,
): ManageableModelRouter {
  const resolveConfig = () => readGuestLimitsConfig(env ?? process.env);

  const runWithGuestModelGuard = async <T>(
    uid: string,
    units: number,
    callerSignal: AbortSignal | undefined,
    exec: (mergedSignal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const reg = registerGuestAbortController(uid);
    const merged = mergeAbortSignals(callerSignal, reg.signal);
    try {
      await consumeGuestModelCalls(db, uid, units, resolveConfig());
      if (reg.signal.aborted) {
        throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
      }
      return await exec(merged.signal);
    } finally {
      merged.dispose();
      reg.dispose();
    }
  };

  return new Proxy(modelRouter, {
    get(target, prop, receiver) {
      if (FORBIDDEN_GUEST_ROUTER_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          if (getActiveGuestUid()) {
            return Promise.reject(new GuestError(403, 'GUEST_NOT_ALLOWED', GUEST_NOT_ALLOWED_MESSAGE));
          }
          const orig = Reflect.get(target, prop, target);
          return typeof orig === 'function' ? orig.apply(target, args) : orig;
        };
      }

      if (prop === 'generateStructured') {
        return (input: Parameters<ManageableModelRouter['generateStructured']>[0]) => {
          const uid = getActiveGuestUid();
          if (!uid) return target.generateStructured(input);
          return runWithGuestModelGuard(uid, 1, input.signal, (signal) =>
            target.generateStructured({ ...input, signal }),
          );
        };
      }

      if (prop === 'embedTexts') {
        return (texts: string[], opts?: { isQuery?: boolean; signal?: AbortSignal }) => {
          const uid = getActiveGuestUid();
          if (!uid) return target.embedTexts(texts, opts);
          const units = texts.length === 0 ? 0 : 1;
          return runWithGuestModelGuard(uid, units, opts?.signal, (signal) =>
            target.embedTexts(texts, { ...opts, signal }),
          );
        };
      }

      if (prop === 'runAgentTurn') {
        return (input: Parameters<ManageableModelRouter['runAgentTurn']>[0]) => {
          const uid = getActiveGuestUid();
          if (!uid) return target.runAgentTurn(input);
          return runWithGuestModelGuard(uid, 5, input.signal, (signal) =>
            target.runAgentTurn({ ...input, signal }),
          );
        };
      }

      if (prop === 'getOnboardingStatus') {
        return (opts?: Parameters<ManageableModelRouter['getOnboardingStatus']>[0]) => {
          if (getActiveGuestUid() && opts?.refresh) {
            return target.getOnboardingStatus({ ...opts, refresh: false });
          }
          return target.getOnboardingStatus(opts);
        };
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function wrapBlobStorageForGuests(
  blobStorage: BlobStorageAdapter,
  db: AppDatabase,
  env?: Record<string, string | undefined>,
): BlobStorageAdapter {
  const resolveConfig = () => readGuestLimitsConfig(env ?? process.env);

  return new Proxy(blobStorage, {
    get(target, prop, receiver) {
      if (prop === 'putBlob') {
        return async (input: Parameters<BlobStorageAdapter['putBlob']>[0]) => {
          const store = guestAls.getStore();
          const uid = store?.uid ?? null;
          if (!uid) return target.putBlob(input);
          const reg = registerGuestAbortController(uid);
          try {
            const cfg = resolveConfig();
            const precharged = store?.prechargedUpload;
            if (precharged && !precharged.blobConsumed && input.buffer.byteLength <= precharged.chargedBytes) {
              // Multipart upload already charged these bytes once; still verify session active.
              precharged.blobConsumed = true;
              const active = await isSessionStillActiveRow(db, uid, cfg.idleMinutes);
              if (!active) {
                throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
              }
            } else {
              await consumeGuestUploadBytes(db, uid, input.buffer.byteLength, cfg);
            }
            if (reg.signal.aborted) {
              throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
            }
            try {
              return await target.putBlob(input);
            } catch (err) {
              if (err instanceof GuestError) throw err;
              // Translate local/storage write errors to GUEST_SESSION_ENDED ONLY when
              // guest abort is set or revocation/deletion is confirmed in DB; preserve
              // unrelated genuine filesystem errors untouched (New P2).
              const stillActive = reg.signal.aborted
                ? false
                : await isSessionStillActiveRow(db, uid, cfg.idleMinutes).catch(() => true);
              if (!stillActive) {
                throw new GuestError(401, 'GUEST_SESSION_ENDED', GUEST_SESSION_ENDED_MESSAGE);
              }
              throw err;
            }
          } finally {
            reg.dispose();
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
