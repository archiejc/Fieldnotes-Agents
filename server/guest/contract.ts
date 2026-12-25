export const GUEST_UID_RE = /^guest_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const GUEST_TOKEN_PREFIX = 'fng_';

export function isGuestUid(uid: string | null | undefined): uid is string {
  return typeof uid === 'string' && GUEST_UID_RE.test(uid);
}

export function hasGuestUidPrefix(uid: string | null | undefined): boolean {
  return typeof uid === 'string' && uid.startsWith('guest_');
}

export interface GuestIdentity {
  uid: string;
  expiresAt: Date;
}

export type GuestEndReason = 'exit' | 'switched_to_google' | 'expired';
export type GuestEndStatus = 'cleared' | 'finishing';

export interface GuestSessionStore {
  create(clientIp: string | null): Promise<{ token: string; identity: GuestIdentity }>;
  resolve(token: string): Promise<GuestIdentity | null>;
  touch(uid: string): Promise<void>;
}

export interface GuestRuntime {
  runInContext<T>(uid: string, fn: () => T): T;
  end(uid: string, reason: GuestEndReason): Promise<GuestEndStatus>;
  sweep(opts: { maxSessions: number; budgetMs: number }): Promise<void>;
}

export type GuestErrorCode =
  | 'GUEST_DISABLED'
  | 'GUEST_RATE_LIMITED'
  | 'GUEST_AT_CAPACITY'
  | 'GUEST_SESSION_ENDED'
  | 'GUEST_NOT_ALLOWED'
  | 'GUEST_LIMIT_REACHED'
  | 'GUEST_END_FAILED';

export class GuestError extends Error {
  readonly statusCode: number;
  readonly code: GuestErrorCode;

  constructor(statusCode: number, code: GuestErrorCode, message: string) {
    super(message);
    this.name = 'GuestError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface GuestLimitsConfig {
  enabled: boolean;
  idleMinutes: number;
  maxHours: number;
  modelCallsPerSession: number;
  maxFileBytes: number;
  maxTotalUploadBytes: number;
  maxProjectsPerSession: number;
  perIpPerHour: number;
  maxActiveSessions: number;
  dailyModelCallsCap: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export function readGuestLimitsConfig(
  env: Record<string, string | undefined> = process.env,
): GuestLimitsConfig {
  const accessFlag = (env.FIELDNOTES_GUEST_ACCESS ?? '').trim().toLowerCase();
  const enabled = accessFlag !== 'disabled' && accessFlag !== 'false' && accessFlag !== '0' && accessFlag !== 'off';
  const maxFileMb = parsePositiveInt(env.FIELDNOTES_GUEST_FILE_MB, 20);
  const maxTotalMb = parsePositiveInt(env.FIELDNOTES_GUEST_TOTAL_MB, 100);
  return {
    enabled,
    idleMinutes: parsePositiveInt(env.FIELDNOTES_GUEST_IDLE_MINUTES, 120),
    maxHours: parsePositiveInt(env.FIELDNOTES_GUEST_MAX_HOURS, 24),
    modelCallsPerSession: parsePositiveInt(env.FIELDNOTES_GUEST_MODEL_CALLS, 400),
    maxFileBytes: maxFileMb * 1024 * 1024,
    maxTotalUploadBytes: maxTotalMb * 1024 * 1024,
    maxProjectsPerSession: parsePositiveInt(env.FIELDNOTES_GUEST_PROJECTS, 5),
    perIpPerHour: parsePositiveInt(env.FIELDNOTES_GUEST_PER_IP_HOUR, 10),
    maxActiveSessions: parsePositiveInt(env.FIELDNOTES_GUEST_MAX_ACTIVE, 200),
    dailyModelCallsCap: parsePositiveInt(env.FIELDNOTES_GUEST_DAILY_MODEL_CALLS, 4000),
  };
}
