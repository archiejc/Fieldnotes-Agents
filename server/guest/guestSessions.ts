import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { schema, type AppDatabase } from '../db/client';
import {
  GUEST_TOKEN_PREFIX,
  GUEST_UID_RE,
  GuestError,
  readGuestLimitsConfig,
  type GuestIdentity,
  type GuestLimitsConfig,
  type GuestSessionStore,
} from './contract';
import { computeGuestIpHourBucket } from './guestPolicy';

const TOUCH_THROTTLE_MS = 60_000;
const TOUCH_MAP_PRUNE_THRESHOLD = 2_000;

export const hashGuestToken = (rawToken: string): string =>
  crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');

export async function recordGuestDeletedProject(
  db: AppDatabase,
  uid: string,
  projectId: string,
): Promise<void> {
  if (!GUEST_UID_RE.test(uid)) {
    throw new Error(`Refusing to record deleted project for invalid guest uid: ${uid}`);
  }
  const cleanProjectId = projectId.trim();
  if (!cleanProjectId) return;
  await db.execute(sql`
    UPDATE guest_sessions
    SET deleted_project_ids = CASE
      WHEN ${cleanProjectId} = ANY(deleted_project_ids) THEN deleted_project_ids
      ELSE array_append(deleted_project_ids, ${cleanProjectId})
    END
    WHERE id = ${uid}
  `);
}

export async function countActiveProjectsForGuest(db: AppDatabase, uid: string): Promise<number> {
  if (!GUEST_UID_RE.test(uid)) {
    return 0;
  }
  const res = await db.execute(sql`
    SELECT COUNT(*)::int AS cnt
    FROM projects
    WHERE owner_uid = ${uid}
  `);
  const row = res.rows[0] as { cnt?: number | string } | undefined;
  return Number(row?.cnt ?? 0);
}

export interface ExtendedGuestSessionStore extends GuestSessionStore {
  resolveHash(tokenHash: string): Promise<GuestIdentity | null>;
  recordDeletedProject(uid: string, projectId: string): Promise<void>;
  countActiveProjectsForGuest(uid: string): Promise<number>;
  getConfig(): GuestLimitsConfig;
}

export interface CreateGuestSessionStoreDeps {
  db: AppDatabase;
  env?: Record<string, string | undefined>;
}

export function createGuestSessionStore(deps: CreateGuestSessionStoreDeps): ExtendedGuestSessionStore {
  const { db } = deps;
  const env = deps.env ?? process.env;
  const lastTouchByUid = new Map<string, number>();

  const getConfig = (): GuestLimitsConfig => readGuestLimitsConfig(env);

  async function resolveHash(tokenHash: string): Promise<GuestIdentity | null> {
    if (!tokenHash) return null;
    const config = getConfig();
    const res = await db.execute(sql`
      SELECT id, expires_at
      FROM guest_sessions
      WHERE token_hash = ${tokenHash}
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND last_seen_at > NOW() - (${config.idleMinutes}::int * interval '1 minute')
      LIMIT 1
    `);
    const row = res.rows[0] as { id?: string; expires_at?: string | Date } | undefined;
    if (!row?.id || !row.expires_at) return null;
    return {
      uid: row.id,
      expiresAt: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
    };
  }

  return {
    getConfig,
    resolveHash,

    async create(clientIp: string | null): Promise<{ token: string; identity: GuestIdentity }> {
      const config = getConfig();
      if (!config.enabled) {
        throw new GuestError(404, 'GUEST_DISABLED', 'Guest access is currently disabled.');
      }

      const now = new Date();
      const trimmedIp = clientIp?.trim() || '';
      const uid = `guest_${crypto.randomUUID()}`;
      const token = `${GUEST_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
      const tokenHash = hashGuestToken(token);
      let expiresAt = new Date(now.getTime() + config.maxHours * 60 * 60 * 1000);

      // Serialize cross-instance admission inside a single transaction so active count,
      // shared hourly IP accounting, and session insert are strictly atomic (P1-5 & P1-7).
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:guest-session-admit'))`);

        const activeRes = await tx.execute(sql`
          SELECT COUNT(*)::int AS cnt
          FROM guest_sessions
          WHERE revoked_at IS NULL
            AND expires_at > NOW()
            AND last_seen_at > NOW() - (${config.idleMinutes}::int * interval '1 minute')
        `);
        const activeCount = Number((activeRes.rows[0] as { cnt?: number | string } | undefined)?.cnt ?? 0);
        if (activeCount >= config.maxActiveSessions) {
          throw new GuestError(
            503,
            'GUEST_AT_CAPACITY',
            'Too many active guest visits right now. Please try again shortly, or sign in with Google.',
          );
        }

        if (trimmedIp) {
          const bucket = await computeGuestIpHourBucket(tx as unknown as AppDatabase, trimmedIp, now);
          const counterRes = await tx.execute(sql`
            INSERT INTO guest_usage_counters (bucket, count, expires_at)
            VALUES (${bucket}, 1, NOW() + interval '2 hours')
            ON CONFLICT (bucket) DO UPDATE
            SET count = guest_usage_counters.count + 1,
                expires_at = GREATEST(guest_usage_counters.expires_at, EXCLUDED.expires_at)
            RETURNING count
          `);
          const count = Number((counterRes.rows[0] as { count?: number | string } | undefined)?.count ?? 0);
          if (count > config.perIpPerHour) {
            throw new GuestError(
              429,
              'GUEST_RATE_LIMITED',
              '当前网络的游客体验次数较多，请稍后再试，或使用 Google 账号登录。',
            );
          }
        }

        const insertedRows = await tx
          .insert(schema.guestSessions)
          .values({
            id: uid,
            tokenHash,
            createdAt: sql`NOW()`,
            lastSeenAt: sql`NOW()`,
            expiresAt: sql`NOW() + (${config.maxHours}::int * interval '1 hour')`,
            revokedAt: null,
            modelCalls: 0,
            uploadBytes: 0,
            deletedProjectIds: [],
          })
          .returning({ expiresAt: schema.guestSessions.expiresAt });
        if (insertedRows[0]?.expiresAt) {
          expiresAt = insertedRows[0].expiresAt instanceof Date
            ? insertedRows[0].expiresAt
            : new Date(insertedRows[0].expiresAt);
        }
      });

      lastTouchByUid.set(uid, now.getTime());
      return {
        token,
        identity: { uid, expiresAt },
      };
    },

    async resolve(token: string): Promise<GuestIdentity | null> {
      if (typeof token !== 'string') return null;
      const trimmed = token.trim();
      if (!trimmed.startsWith(GUEST_TOKEN_PREFIX) || trimmed.length <= GUEST_TOKEN_PREFIX.length) {
        return null;
      }
      return resolveHash(hashGuestToken(trimmed));
    },

    async touch(uid: string): Promise<void> {
      if (!GUEST_UID_RE.test(uid)) return;
      const now = Date.now();
      const prev = lastTouchByUid.get(uid);
      if (prev !== undefined && now - prev < TOUCH_THROTTLE_MS) {
        return;
      }
      if (lastTouchByUid.size > TOUCH_MAP_PRUNE_THRESHOLD) {
        const cutoff = now - TOUCH_THROTTLE_MS;
        for (const [k, ts] of lastTouchByUid.entries()) {
          if (ts < cutoff) lastTouchByUid.delete(k);
        }
      }
      lastTouchByUid.set(uid, now);
      try {
        await db.execute(sql`
          UPDATE guest_sessions
          SET last_seen_at = NOW()
          WHERE id = ${uid}
            AND revoked_at IS NULL
        `);
      } catch (err) {
        lastTouchByUid.delete(uid);
        throw err;
      }
    },

    recordDeletedProject: (uid: string, projectId: string) => recordGuestDeletedProject(db, uid, projectId),
    countActiveProjectsForGuest: (uid: string) => countActiveProjectsForGuest(db, uid),
  };
}

export async function findGuestSessionIdByTokenHash(
  db: AppDatabase,
  tokenHash: string,
): Promise<string | null> {
  if (!tokenHash) return null;
  const rows = await db
    .select({ id: schema.guestSessions.id })
    .from(schema.guestSessions)
    .where(eq(schema.guestSessions.tokenHash, tokenHash))
    .limit(1);
  return rows[0]?.id ?? null;
}
