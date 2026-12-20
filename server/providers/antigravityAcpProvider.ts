import fs from 'node:fs/promises';
import type { AntigravityAcpStatus, TaskModelSlot, TestProviderResponse } from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { resolveCliBinaryPath } from './cliExecutableResolver';
import {
  AcpSessionError, AcpStdioSession, DEFAULT_CLI_EXEC_TIMEOUT_MS, DEFAULT_CLI_PROBE_TIMEOUT_MS,
  buildIsolatedChildEnv, createAcpTextAccumulator, createIsolatedCliDir, extractAcpTextBlock,
  isCliUsageOrHelpOutput, parseAuthProbeInput, runManagedCliExec, stripProbeAnsi, type AcpSessionErrorKind,
} from './cliProcessUtils';
import { extractJsonPayload } from './crypto';
import { assertTextOnlyStructuredInput, buildTestResponse, classifyProviderErrorKind, initTestProbe, makeAbortError } from './providerShared';

export const ANTIGRAVITY_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = ['fast_extract', 'deep_reasoning'];
const DEFAULT_ACP_SESSION_PROBE_TIMEOUT_MS = 12_000;
const PROBE_KILL_GRACE_MS = 150;
const PROBE_STDERR_DRAIN_MS = 50;
const MAX_TIMER_MS = 2_147_483_647;
const INVALID_PROBE_TIMEOUT_TEXT = 'Invalid Antigravity CLI probe timeout.';
const DEFAULT_AGY_LOGIN_HINT =
  'Install the official Google Antigravity CLI (`agy`) and run `agy acp --login` locally to connect via Agent Client Protocol without extracting OAuth tokens.';

export interface AntigravityAcpProviderOptions {
  agyPath?: string;
  scratchDir?: string;
  statusTimeoutMs?: number;
  execTimeoutMs?: number;
  extraAcpArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface AcpMcpServerLaunchSpec {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpVisionImageInput {
  data: string;
  mimeType: string;
}

export interface AcpAgentTurnInput {
  systemInstruction: string;
  userPrompt: string;
  images?: ReadonlyArray<AcpVisionImageInput>;
  preferFastVision?: boolean;
  cwd?: string;
  modelId?: string;
  exactModelRequired?: boolean;
  slot?: TaskModelSlot;
  disableDefaultCustomizations?: boolean;
  mcpServers?: AcpMcpServerLaunchSpec[];
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolUpdate?: (info: { toolName: string; status: string; title?: string }) => void;
  onPlanUpdate?: (steps: string[]) => void;
}

export interface AcpVisionPromptInput {
  systemInstruction: string;
  userPrompt: string;
  images: ReadonlyArray<AcpVisionImageInput>;
  modelId?: string;
  preferFastVision?: boolean;
  cwd?: string;
  disableDefaultCustomizations?: boolean;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface AcpAgentTurnResult {
  replyText: string;
  stopReason: string;
  sessionId: string;
  effectiveModel?: string;
  availableModels?: string[];
  modelInCatalog?: boolean | null;
  downgradeReason?: string | null;
}

export interface AgyAuthProbeClassification {
  loggedIn: boolean;
  authModeHint?: string;
  isUsageOrHelp: boolean;
  explicitlyLoggedOut: boolean;
}

function resolveAgyBinarySpec(options?: AntigravityAcpProviderOptions): string {
  return options?.agyPath?.trim() || (options?.env ?? process.env).FIELDNOTES_AGY_PATH?.trim() || 'agy';
}

const AGY_EXPLICIT_UNAUTH_RE =
  /\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|not\s+authenticated|authentication\s+required|please\s+log\s*in|login\s+required|session\s+expired|no\s+active|missing\s+api\s+key|api\s+key\s+required)\b|oauth.*missing/i;
const AGY_JSON_FALSE_AUTH_RE =
  /["']?(?:loggedIn|logged_in|authenticated|signedIn|signed_in|activeSession|active_session)["']?\s*[:=]\s*(?:false|0|null)\b/i;
const AGY_NEGATIVE_PHRASE_RE =
  /\b(?:not|no\s+longer|never)\s+(?:currently\s+|yet\s+|presently\s+)?(?:logged|signed)\s+in\b|\bnot\s+(?:currently\s+|yet\s+|presently\s+)?authenticated\b|\b(?:signed|logged)\s+out\b/i;
const AGY_AUTH_KV_LINE_RE = /^\s*[-*\u2022]?\s*["']?([A-Za-z][A-Za-z_ ]*?)["']?\s*[:=]\s*(.*?)\s*$/;

const AGY_AUTH_STATE_KEYS = new Set([
  'loggedin', 'isloggedin', 'signedin', 'issignedin', 'authenticated',
  'isauthenticated', 'activesession', 'session', 'auth', 'authentication',
  'authstatus', 'login', 'loginstatus',
]);
const AGY_AUTH_IDENTITY_KEYS = new Set(['account', 'activeaccount', 'user', 'username', 'email', 'identity']);
const AGY_NEGATIVE_VALUES = new Set([
  '', 'no', 'none', 'null', 'nil', 'undefined', 'false', '0', 'n/a', 'na',
  'unknown', 'empty', 'unauthenticated', 'unauthorized', 'inactive',
  'expired', 'absent', 'missing', 'off', 'anonymous',
]);
const AGY_POSITIVE_VALUES = new Set([
  'yes', 'true', '1', 'ok', 'active', 'valid', 'authenticated',
  'logged in', 'logged_in', 'signed in',
]);

function normalizeAgyAuthValue(raw: string): string {
  let v = raw.trim();
  let prev = '';
  while (v !== prev) {
    prev = v;
    v = v.replace(/^(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)|\[([^\]]*)\]|<([^>]*)>)[,;.]?$/, (_m, ...g: string[]) => g.find((x) => x !== undefined) ?? '').trim();
  }
  return v.replace(/[,;.]+$/, '').trim().toLowerCase();
}

function isAgyNegativeAuthValue(raw: string): boolean {
  const v = normalizeAgyAuthValue(raw);
  return AGY_NEGATIVE_VALUES.has(v) || /^[-\u2013\u2014_.*?]+$/.test(v);
}

function parseAgyKv(line: string): { key: string; value: string } | undefined {
  const m = AGY_AUTH_KV_LINE_RE.exec(line);
  return m ? { key: (m[1] ?? '').toLowerCase().replace(/[^a-z]/g, ''), value: m[2] ?? '' } : undefined;
}

function hasAgyNegativeAuthSemantics(text: string): boolean {
  if (AGY_NEGATIVE_PHRASE_RE.test(text)) return true;
  for (const line of text.split('\n')) {
    const kv = parseAgyKv(line);
    if (!kv) continue;
    if ((AGY_AUTH_STATE_KEYS.has(kv.key) || AGY_AUTH_IDENTITY_KEYS.has(kv.key) || kv.key === 'status') && isAgyNegativeAuthValue(kv.value)) {
      return true;
    }
  }
  return false;
}

function hasAgyAffirmativeAuthEvidence(text: string): boolean {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      /^(?:you\s+are\s+|currently\s+)?(?:logged|signed)\s+in\s+(?:as|via|with|using|to)\s+\S+/i.test(line) ||
      /^authenticated\s+(?:as|via|with|using)\s+\S+/i.test(line) ||
      /^(?:authenticated|(?:you\s+are\s+)?(?:logged|signed)\s+in|active\s+(?:session|account|login))\s*[.!]?$/i.test(line)
    ) {
      return true;
    }
    const kv = parseAgyKv(line);
    if (!kv || isAgyNegativeAuthValue(kv.value)) continue;
    const v = normalizeAgyAuthValue(kv.value);
    if (AGY_AUTH_STATE_KEYS.has(kv.key) && (AGY_POSITIVE_VALUES.has(v) || (kv.key === 'activesession' && v))) return true;
    if (kv.key === 'email' && /\S+@\S+/.test(v)) return true;
    if (AGY_AUTH_IDENTITY_KEYS.has(kv.key) && kv.key !== 'email' && v && !AGY_POSITIVE_VALUES.has(v)) return true;
  }
  return false;
}

function isAuthErrorText(text: string): boolean {
  return (
    AGY_EXPLICIT_UNAUTH_RE.test(text) ||
    hasAgyNegativeAuthSemantics(text) ||
    AGY_JSON_FALSE_AUTH_RE.test(text) ||
    (!isCliUsageOrHelpOutput(text) && /\bagy acp --login\b/i.test(text))
  );
}

function resolveAgyAuthMode(hint: string | undefined, combinedHelp: string, combinedAuth = ''): AntigravityAcpStatus['authMode'] {
  return /oauth|--login/i.test(`${hint ?? ''}\n${combinedAuth}\n${combinedHelp}`) ? 'acp_oauth' : 'antigravity_cli';
}

export function classifyAgyAuthProbeOutput(stdout: string, stderr: string, exitOk: boolean): AgyAuthProbeClassification {
  const { cleanStderr, combined, jsonSignal: j } = parseAuthProbeInput(stdout, stderr);
  if (j?.parsed) {
    const hintProp = j.authModeHint ? { authModeHint: j.authModeHint } : {};
    if (j.hasExplicitFalse) return { loggedIn: false, ...hintProp, isUsageOrHelp: false, explicitlyLoggedOut: true };
    const stderrUsage = isCliUsageOrHelpOutput(cleanStderr);
    const explicitlyLoggedOut = isAuthErrorText(combined);
    if (!exitOk || stderrUsage || explicitlyLoggedOut || !j.hasExplicitTrue) {
      return { loggedIn: false, ...hintProp, isUsageOrHelp: stderrUsage, explicitlyLoggedOut };
    }
    return { loggedIn: true, ...hintProp, isUsageOrHelp: false, explicitlyLoggedOut: false };
  }

  const isUsageOrHelp = isCliUsageOrHelpOutput(combined);
  const explicitlyLoggedOut = isAuthErrorText(combined);
  if (!exitOk || !combined || isUsageOrHelp || explicitlyLoggedOut || !hasAgyAffirmativeAuthEvidence(combined)) {
    return { loggedIn: false, isUsageOrHelp, explicitlyLoggedOut };
  }
  const authModeHint = /\boauth\b|--login/i.test(combined) ? 'acp_oauth' : undefined;
  return { loggedIn: true, ...(authModeHint ? { authModeHint } : {}), isUsageOrHelp: false, explicitlyLoggedOut: false };
}

function buildAgyStatus(
  overrides: Partial<AntigravityAcpStatus> & Pick<AntigravityAcpStatus, 'installed' | 'loggedIn' | 'acpSupported' | 'statusText'>,
): AntigravityAcpStatus {
  return {
    authMode: 'none',
    binaryPath: null,
    eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
    loginHint: DEFAULT_AGY_LOGIN_HINT,
    ...overrides,
  };
}

function normalizeProbeTimeoutMs(raw: number | undefined | null, defaultMs: number): number | null {
  if (raw === undefined || raw === null) return defaultMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(raw, MAX_TIMER_MS);
}

/** Probes local `agy` CLI + ACP handshake without touching consumer OAuth token files. */
export async function getAntigravityAcpStatus(options?: AntigravityAcpProviderOptions): Promise<AntigravityAcpStatus> {
  const agySpec = resolveAgyBinarySpec(options);
  const resolvedBin = resolveCliBinaryPath(agySpec, { env: options?.env });
  if (!resolvedBin) {
    return buildAgyStatus({ installed: false, loggedIn: false, acpSupported: false, statusText: `Antigravity CLI binary not found (${agySpec}).` });
  }
  const timeout = normalizeProbeTimeoutMs(options?.statusTimeoutMs, DEFAULT_CLI_PROBE_TIMEOUT_MS);
  if (timeout === null) {
    return buildAgyStatus({ installed: true, loggedIn: false, acpSupported: false, binaryPath: resolvedBin, statusText: INVALID_PROBE_TIMEOUT_TEXT });
  }

  const runProbe = async (args: string[], t: number) => {
    const tempDir = await createIsolatedCliDir('fieldnotes-agy-', options?.scratchDir);
    try {
      return await runManagedCliExec({ executablePath: resolvedBin, args, cwd: tempDir, timeoutMs: t, env: options?.env });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const versionProbe = await runProbe(['--version'], timeout);
  if (versionProbe.errnoCode === 'ENOENT' || versionProbe.errnoCode === 'EACCES') {
    return buildAgyStatus({ installed: false, loggedIn: false, acpSupported: false, statusText: `Antigravity CLI binary not found (${agySpec}).` });
  }
  const versionText = (versionProbe.stdout.trim() || versionProbe.stderr.trim()).split('\n')[0]?.trim();
  const verProp = versionText ? { versionText } : {};
  const readyText = versionText ? `Antigravity ACP ready (${versionText}).` : 'Antigravity CLI (`agy acp`) ready.';
  const installedStatus = (overrides: Partial<AntigravityAcpStatus> & Pick<AntigravityAcpStatus, 'loggedIn' | 'acpSupported' | 'statusText'>) =>
    buildAgyStatus({ installed: true, binaryPath: resolvedBin, ...verProp, ...overrides });

  const acpProbe = await runProbe(['acp', '--help'], timeout);
  const combinedHelp = `${acpProbe.stdout.trim()}\n${acpProbe.stderr.trim()}`.trim();
  if (!acpProbe.ok && /unknown command|unrecognized|not found|invalid/i.test(combinedHelp)) {
    return installedStatus({ loggedIn: false, acpSupported: false, statusText: combinedHelp || 'Antigravity CLI is installed, but `agy acp` is unavailable in this version.' });
  }

  const acpHelpClass = classifyAgyAuthProbeOutput(acpProbe.stdout, acpProbe.stderr, acpProbe.ok);
  if (acpHelpClass.explicitlyLoggedOut || (!acpProbe.ok && combinedHelp.length > 0)) {
    return installedStatus({ loggedIn: false, acpSupported: true, statusText: combinedHelp || 'Antigravity CLI (`agy acp`) is installed, but no active ACP session login was detected.' });
  }
  if (acpHelpClass.loggedIn) {
    return installedStatus({ loggedIn: true, acpSupported: true, authMode: resolveAgyAuthMode(acpHelpClass.authModeHint, combinedHelp), statusText: readyText });
  }

  const authProbe = await runProbe(['auth', 'status'], Math.min(timeout, 2_500));
  const combinedAuth = `${authProbe.stdout.trim()}\n${authProbe.stderr.trim()}`.trim();
  const authClass = classifyAgyAuthProbeOutput(authProbe.stdout, authProbe.stderr, authProbe.ok);
  if (authClass.explicitlyLoggedOut) {
    return installedStatus({ loggedIn: false, acpSupported: true, statusText: combinedAuth || 'Antigravity CLI (`agy acp`) is installed, but no active authenticated session was detected.' });
  }
  if (authClass.loggedIn) {
    return installedStatus({ loggedIn: true, acpSupported: true, authMode: resolveAgyAuthMode(authClass.authModeHint, combinedHelp, combinedAuth), statusText: readyText });
  }

  const acpSessionTimeoutMs = options?.statusTimeoutMs == null ? DEFAULT_ACP_SESSION_PROBE_TIMEOUT_MS : timeout;
  const sessionProbe = await probeAcpSessionLogin(resolvedBin, acpSessionTimeoutMs, options, combinedHelp);
  if (sessionProbe.verified) {
    return installedStatus({ loggedIn: true, acpSupported: true, authMode: /oauth|--login/i.test(combinedHelp) ? 'acp_oauth' : 'antigravity_cli', statusText: readyText });
  }
  return installedStatus({
    loggedIn: false,
    acpSupported: true,
    statusText: sessionProbe.timedOut
      ? `Antigravity CLI (\`agy acp\`) session probe timed out after ${acpSessionTimeoutMs}ms.`
      : 'Antigravity CLI (`agy acp`) is installed, but no active authenticated session was detected.',
  });
}

function isPlainObjectRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function hasDisallowedAcpAuthFlag(rec: Record<string, unknown>): boolean {
  return rec.authenticated === false || rec.loggedIn === false || rec.logged_in === false || rec.requiresAuth === true || rec.authRequired === true;
}

export interface AcpSessionProbeResult {
  verified: boolean;
  timedOut: boolean;
  errorMessage?: string;
}

export interface AcpInitializeFailure {
  kind?: AcpSessionErrorKind;
  rpcCode?: number;
  message: string;
  rawStderr?: string;
  rawRpcMessage?: string;
}

interface AcpSessionProbeAttempt extends AcpSessionProbeResult {
  initializeFailure?: AcpInitializeFailure;
}

async function probeAcpSessionLoginOnce(
  resolvedBin: string,
  extraArgs: string[],
  deadlineMs: number,
  options?: AntigravityAcpProviderOptions,
  autoFlagAttached = false,
): Promise<AcpSessionProbeAttempt> {
  const tempDir = await createIsolatedCliDir('fieldnotes-agy-', options?.scratchDir);
  let session: AcpStdioSession | null = null;
  const fail = (extra?: Partial<AcpSessionProbeAttempt>): AcpSessionProbeAttempt => ({ verified: false, timedOut: false, ...extra });

  try {
    if (Date.now() >= deadlineMs) return fail({ timedOut: true });
    const childEnv = buildIsolatedChildEnv(tempDir, options?.env);
    session = new AcpStdioSession(resolvedBin, ['acp', ...extraArgs], tempDir, childEnv, undefined, {
      probe: true,
      deadlineMs,
      killGraceMs: PROBE_KILL_GRACE_MS,
    });
    const initRem = deadlineMs - Date.now();
    if (initRem <= 0) return fail({ timedOut: true });

    let initRes: unknown;
    try {
      initRes = await session.request('initialize', { protocolVersion: 1, clientInfo: { name: 'fieldnotes-studio', version: '1.0.0' }, clientCapabilities: {} }, initRem);
    } catch (initErr) {
      const s = initErr instanceof AcpSessionError ? initErr : undefined;
      const message = initErr instanceof Error ? initErr.message : String(initErr);
      const active = session;
      const buildFail = (): AcpInitializeFailure => ({
        ...(s ? { kind: s.kind } : {}),
        ...(s?.rpcCode !== undefined ? { rpcCode: s.rpcCode } : {}),
        rawStderr: [s?.rawStderr, active.getStderrText()].filter((t): t is string => Boolean(t)).join('\n'),
        ...(s?.rawRpcMessage !== undefined ? { rawRpcMessage: s.rawRpcMessage } : {}),
        message,
      });
      let failure = buildFail();
      if (shouldDrainStderrAfterRpcError(failure, autoFlagAttached)) {
        await session.drainStderr(Math.min(PROBE_STDERR_DRAIN_MS, Math.max(0, deadlineMs - Date.now())));
        failure = buildFail();
      }
      const authRejected = isAuthRejectionFailure(failure);
      return fail({
        timedOut: !authRejected && (s?.kind === 'timeout' || Date.now() >= deadlineMs),
        errorMessage: message,
        initializeFailure: failure,
      });
    }
    if (!isPlainObjectRecord(initRes) || hasDisallowedAcpAuthFlag(initRes)) return fail();
    const sessRem = deadlineMs - Date.now();
    if (sessRem <= 0) return fail({ timedOut: true });

    const sessionRes = await session.request('session/new', { cwd: tempDir, mcpServers: [] }, sessRem);
    if (Date.now() >= deadlineMs) return fail({ timedOut: true });
    if (!isPlainObjectRecord(sessionRes) || hasDisallowedAcpAuthFlag(sessionRes)) return fail();
    return typeof sessionRes.sessionId === 'string' && sessionRes.sessionId.trim().length > 0 ? { verified: true, timedOut: false } : fail();
  } catch (err) {
    const s = err instanceof AcpSessionError ? err : undefined;
    return fail({ timedOut: s?.kind === 'timeout' || Date.now() >= deadlineMs, errorMessage: err instanceof Error ? err.message : String(err) });
  } finally {
    if (session) await session.closeAndWait();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const AGY_CUSTOMIZATIONS_FLAG_HELP_RE = /(?:^|[\s,[(|])--include-default-customizations(?=$|[\s=,\])|])/;
const AGY_CUSTOMIZATIONS_OPTION_RE = /(?<![\w-])--include-default-customizations(?![\w-])/;
const AGY_TARGET_OPT_SRC = '[\'"`]?--include-default-customizations(?:=(?:true|false))?[\'"`]?(?![\\w-])';
const AGY_CLAUSE_BOUNDARY_SRC = '(?:^|[\\s:;,.(])';
const AGY_OPTION_NOUN_SRC = '(?:cli|acp|command[- ]?line)\\s+';
const AGY_OPTION_KIND_SRC = '(?:flags?|options?|arguments?|param(?:eter)?s?)';
const AGY_OPTION_REJECT_PREFIX_RE = new RegExp(
  `${AGY_CLAUSE_BOUNDARY_SRC}(?:(?:unknown|unrecognized|unrecognised|unsupported|unexpected|invalid|disallowed|no\\s+such|not\\s+(?:supported|accepted|defined|allowed))\\s+(?:${AGY_OPTION_NOUN_SRC})?(?:${AGY_OPTION_KIND_SRC}\\s*)?|(?:flag|option)\\s+provided\\s+but\\s+not\\s+defined\\s*)[:=]?\\s*${AGY_TARGET_OPT_SRC}`,
  'gi',
);
const AGY_OPTION_REJECT_SUFFIX_RE = new RegExp(
  `${AGY_CLAUSE_BOUNDARY_SRC}(?:(?:${AGY_OPTION_NOUN_SRC})?${AGY_OPTION_KIND_SRC}\\s+)?${AGY_TARGET_OPT_SRC}\\s+(?:is\\s+|was\\s+|are\\s+)?(?:not\\s+(?:accepted|supported|defined|allowed|recognized|recognised)|unsupported|unknown|unrecognized|unrecognised|invalid|rejected|disallowed)\\b`,
  'gi',
);
const AGY_SUGGESTION_BEFORE_RE = /(?:\b(?:try|see|use|run|running|hint|maybe)|did\s+you\s+mean)\s*$/i;
const AGY_HELP_HEADING_RE = /^\s*(?:(?:supported|available|valid|allowed)\s+)?(?:usage|flags?|options?|commands?|arguments?)\s*:/i;
const AGY_INLINE_HELP_TAIL_RE = /[.;]\s+(?:(?:supported|available|valid|allowed)\s+)?(?:usage|flags?|options?|commands?|arguments?)\s*:/i;
const AGY_SUGGESTION_RE = /^\s*(?:try|see|use|hint|help|did\s+you\s+mean|maybe|run|available)\b/i;

function rpcMessageRejectsCustomizationsOption(rawRpcMessage: string): boolean {
  let inHelpBlock = false;
  for (const rawLine of stripProbeAnsi(rawRpcMessage).split('\n')) {
    if (!rawLine.trim()) {
      inHelpBlock = false;
      continue;
    }
    const indented = /^\s+/.test(rawLine);
    if (AGY_HELP_HEADING_RE.test(rawLine)) {
      inHelpBlock = true;
      continue;
    }
    if (indented && inHelpBlock) continue;
    if (!indented) inHelpBlock = false;
    if (AGY_SUGGESTION_RE.test(rawLine)) inHelpBlock = true;
    let line = rawLine;
    const tail = AGY_INLINE_HELP_TAIL_RE.exec(line);
    if (tail) {
      line = line.slice(0, tail.index);
      inHelpBlock = true;
    }
    for (const rawClause of line.split(/;|\.(?=\s|$)/)) {
      const clause = rawClause.replace(/\[[^\]]*\]/g, ' ').trim();
      if (!clause || AGY_HELP_HEADING_RE.test(clause) || AGY_SUGGESTION_RE.test(clause) || !AGY_CUSTOMIZATIONS_OPTION_RE.test(clause)) continue;
      for (const re of [AGY_OPTION_REJECT_PREFIX_RE, AGY_OPTION_REJECT_SUFFIX_RE]) {
        for (const m of clause.matchAll(re)) {
          if (!AGY_SUGGESTION_BEFORE_RE.test(clause.slice(0, m.index ?? 0))) return true;
        }
      }
    }
  }
  return false;
}

function isAuthRejectionFailure(failure: AcpInitializeFailure): boolean {
  if (failure.rpcCode === -32001) return true;
  return [failure.rawStderr, failure.rawRpcMessage, failure.message].some(
    (t) => typeof t === 'string' && t.length > 0 && isAuthErrorText(stripProbeAnsi(t)),
  );
}

/** True only for an RPC error on an auto-attached `--include-default-customizations=false` that explicitly rejects it (never auth denials). */
export function shouldDrainStderrAfterRpcError(failure: AcpInitializeFailure, autoFlagAttached: boolean): boolean {
  return autoFlagAttached && failure.kind === 'rpc_error' && !isAuthRejectionFailure(failure) && rpcMessageRejectsCustomizationsOption(failure.rawRpcMessage ?? '');
}

function isOptionRejectionFailure(failure: AcpInitializeFailure): boolean {
  return failure.kind === 'process_exit' || (failure.kind === 'rpc_error' && rpcMessageRejectsCustomizationsOption(failure.rawRpcMessage ?? ''));
}

function hasCustomizationsFlag(args: ReadonlyArray<string>): boolean {
  return args.some((a) => a === '--include-default-customizations' || a.startsWith('--include-default-customizations='));
}

async function probeAcpSessionLogin(
  resolvedBin: string,
  timeoutMs: number,
  options?: AntigravityAcpProviderOptions,
  combinedHelp = '',
): Promise<AcpSessionProbeResult> {
  const effectiveTimeoutMs = normalizeProbeTimeoutMs(timeoutMs, DEFAULT_ACP_SESSION_PROBE_TIMEOUT_MS);
  if (effectiveTimeoutMs === null) return { verified: false, timedOut: false, errorMessage: INVALID_PROBE_TIMEOUT_TEXT };
  const deadlineMs = Date.now() + effectiveTimeoutMs;
  const baseExtraArgs = options?.extraAcpArgs ?? [];
  const toResult = (a: AcpSessionProbeAttempt): AcpSessionProbeResult => ({
    verified: a.verified,
    timedOut: a.timedOut,
    ...(a.errorMessage ? { errorMessage: a.errorMessage } : {}),
  });

  if (!AGY_CUSTOMIZATIONS_FLAG_HELP_RE.test(combinedHelp) || hasCustomizationsFlag(baseExtraArgs)) {
    return toResult(await probeAcpSessionLoginOnce(resolvedBin, baseExtraArgs, deadlineMs, options, false));
  }
  const first = await probeAcpSessionLoginOnce(resolvedBin, [...baseExtraArgs, '--include-default-customizations=false'], deadlineMs, options, true);
  const f = first.initializeFailure;
  if (!first.verified && !first.timedOut && f && !isAuthRejectionFailure(f) && isOptionRejectionFailure(f) && Date.now() < deadlineMs) {
    return toResult(await probeAcpSessionLoginOnce(resolvedBin, baseExtraArgs, deadlineMs, options));
  }
  return toResult(first);
}

interface AcpAvailableModelInfo { modelId: string; name?: string }
interface AcpConfigOptionInfo { id: string; currentValue?: string; options: Array<{ value: string }> }

function parseAcpAvailableModels(res: Record<string, unknown> | undefined): { availableModels: AcpAvailableModelInfo[]; currentModelId: string | null } {
  const modelsObj = res?.models && typeof res.models === 'object' ? (res.models as Record<string, unknown>) : null;
  const availableModels: AcpAvailableModelInfo[] = [];
  for (const entry of Array.isArray(modelsObj?.availableModels) ? modelsObj.availableModels : []) {
    const modelId = entry && typeof entry === 'object' && typeof (entry as { modelId?: unknown }).modelId === 'string'
      ? (entry as { modelId: string }).modelId.trim() : '';
    if (modelId) {
      availableModels.push({ modelId, ...(typeof (entry as { name?: unknown }).name === 'string' ? { name: (entry as { name: string }).name.trim() } : {}) });
    }
  }
  const currentModelId = typeof modelsObj?.currentModelId === 'string' && modelsObj.currentModelId.trim() ? modelsObj.currentModelId.trim() : null;
  return { availableModels, currentModelId };
}

function parseAcpConfigOptions(res: Record<string, unknown> | undefined): AcpConfigOptionInfo[] {
  const parsed: AcpConfigOptionInfo[] = [];
  for (const item of Array.isArray(res?.configOptions) ? res.configOptions : []) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    const currentValue = typeof rec.currentValue === 'string' ? rec.currentValue.trim() : typeof rec.value === 'string' ? rec.value.trim() : undefined;
    const options = Array.isArray(rec.options)
      ? rec.options.filter((o): o is { value: string } => Boolean(o && typeof o === 'object' && typeof (o as { value?: unknown }).value === 'string')).map((o) => ({ value: o.value }))
      : [];
    parsed.push({ id, currentValue, options });
  }
  return parsed;
}

function normalizeExplicitAcpModelRequest(raw: string | undefined): string | undefined {
  const clean = (raw ?? '').trim();
  return !clean || /^(?:default|auto|agy-default)$/i.test(clean) ? undefined : clean;
}

function resolveAcpModelSelection(params: { availableModels: ReadonlyArray<AcpAvailableModelInfo>; currentModelId: string | null; explicitRequested?: string; slot?: TaskModelSlot }): string | undefined {
  const { availableModels, currentModelId, explicitRequested, slot } = params;
  if (!availableModels.length) return undefined;
  if (explicitRequested) {
    const reqLower = explicitRequested.toLowerCase();
    const suffixes = slot === 'deep_reasoning' ? [`${reqLower}-medium`, `${reqLower}-low`] : [`${reqLower}-low`, `${reqLower}-medium`];
    return (
      availableModels.find((m) => m.modelId === explicitRequested)?.modelId ??
      availableModels.find((m) => m.modelId.toLowerCase() === reqLower)?.modelId ??
      suffixes.map((s) => availableModels.find((m) => m.modelId.toLowerCase() === s)?.modelId).find(Boolean) ??
      availableModels.find((m) => m.modelId.toLowerCase().startsWith(`${reqLower}-`))?.modelId
    );
  }
  if (slot === 'fast_extract') {
    const baseLow = currentModelId ? `${currentModelId.replace(/-(?:low|medium|high|xhigh|max)$/i, '').toLowerCase()}-low` : '';
    const checks: Array<(m: string) => boolean> = [
      (m) => /(?:flash|lite)/i.test(m) && /-low$/i.test(m),
      (m) => /(?:flash|lite)/i.test(m),
      (m) => /carbon-low$/i.test(m),
      (m) => Boolean(baseLow) && m.toLowerCase() === baseLow,
      (m) => /^gemini-.*-low$/i.test(m),
      (m) => /-low$/i.test(m),
    ];
    for (const fn of checks) {
      const hit = availableModels.find((x) => fn(x.modelId));
      if (hit) return hit.modelId;
    }
  }
  return undefined;
}

export class AntigravityAcpProviderAdapter {
  private readonly options: AntigravityAcpProviderOptions;

  constructor(options: AntigravityAcpProviderOptions = {}) {
    this.options = options;
  }

  async getStatus(): Promise<AntigravityAcpStatus> {
    return getAntigravityAcpStatus(this.options);
  }

  async runAgentTurn(input: AcpAgentTurnInput): Promise<AcpAgentTurnResult> {
    const baseExtraArgs = this.options.extraAcpArgs ?? [];
    if (input.disableDefaultCustomizations !== true || hasCustomizationsFlag(baseExtraArgs)) {
      return this.runAgentTurnOnce(input, baseExtraArgs);
    }
    try {
      return await this.runAgentTurnOnce(input, [...baseExtraArgs, '--include-default-customizations=false']);
    } catch (err) {
      if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw err;
      if ((err as { preInitializeExit?: boolean } | null)?.preInitializeExit === true) {
        return this.runAgentTurnOnce(input, baseExtraArgs);
      }
      throw err;
    }
  }

  async runVisionPrompt(input: AcpVisionPromptInput): Promise<AcpAgentTurnResult> {
    if (!input.images?.length) throw new Error('Antigravity ACP runVisionPrompt requires at least one image.');
    return this.runAgentTurn({
      ...input,
      preferFastVision: input.preferFastVision ?? true,
      disableDefaultCustomizations: input.disableDefaultCustomizations ?? true,
      mcpServers: [],
    });
  }

  private async runAgentTurnOnce(input: AcpAgentTurnInput, extraAcpArgs: string[]): Promise<AcpAgentTurnResult> {
    if (input.signal?.aborted) throw makeAbortError('Antigravity ACP turn aborted.');
    const envSource = this.options.env ?? process.env;
    const agySpec = resolveAgyBinarySpec(this.options);
    const agyBin = resolveCliBinaryPath(agySpec, { env: this.options.env }) ?? agySpec;
    const turnTempDir = await createIsolatedCliDir('fieldnotes-agy-', this.options.scratchDir);
    const childEnv = buildIsolatedChildEnv(turnTempDir, this.options.env);
    const timeoutMs = this.options.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
    const acc = createAcpTextAccumulator(input.onTextDelta);
    const session = new AcpStdioSession(agyBin, ['acp', ...extraAcpArgs], turnTempDir, childEnv, (method, params) => {
      acc.handleUpdate(method, params, (kind, update) => {
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolName =
            (typeof update.toolName === 'string' && update.toolName)
            || (typeof update.title === 'string' && update.title)
            || (typeof update.toolCallId === 'string' && update.toolCallId)
            || 'fieldnotes_tool';
          input.onToolUpdate?.({
            toolName,
            status: typeof update.status === 'string' ? update.status : 'running',
            title: typeof update.title === 'string' ? update.title : undefined,
          });
        } else if (kind === 'plan' && Array.isArray(update.entries)) {
          const steps = update.entries
            .map((e) =>
              e && typeof e === 'object' && typeof (e as { content?: unknown }).content === 'string'
                ? (e as { content: string }).content
                : '',
            )
            .filter(Boolean);
          if (steps.length) input.onPlanUpdate?.(steps);
        }
      });
    });

    try {
      let initRes: Record<string, unknown> | undefined;
      try {
        initRes = (await session.request(
          'initialize',
          { protocolVersion: 1, clientInfo: { name: 'fieldnotes-studio', version: '1.0.0' }, clientCapabilities: {} },
          15_000,
          input.signal,
        )) as Record<string, unknown> | undefined;
      } catch (initErr) {
        if (initErr instanceof Error && initErr.name !== 'AbortError' && /exited unexpectedly/i.test(initErr.message)) {
          (initErr as { preInitializeExit?: boolean }).preInitializeExit = true;
        }
        throw initErr;
      }

      const agentCaps = initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object' ? (initRes.agentCapabilities as Record<string, unknown>) : undefined;
      const promptCaps = agentCaps?.promptCapabilities && typeof agentCaps.promptCapabilities === 'object'
        ? (agentCaps.promptCapabilities as Record<string, unknown>)
        : initRes?.promptCapabilities && typeof initRes.promptCapabilities === 'object' ? (initRes.promptCapabilities as Record<string, unknown>) : undefined;
      if (input.images?.length && promptCaps?.image === false) {
        throw new Error('Antigravity ACP server reported promptCapabilities.image = false; image vision prompts are unsupported.');
      }

      const effectiveSlot: TaskModelSlot | undefined = input.preferFastVision === true ? 'fast_extract' : input.slot;
      const explicitRequested =
        normalizeExplicitAcpModelRequest(input.modelId) ??
        normalizeExplicitAcpModelRequest(effectiveSlot === 'fast_extract' ? envSource.FIELDNOTES_AGY_FAST_MODEL : effectiveSlot === 'deep_reasoning' ? envSource.FIELDNOTES_AGY_DEEP_MODEL : undefined);

      const newSessionRes = (await session.request(
        'session/new',
        { cwd: input.cwd || turnTempDir, mcpServers: input.mcpServers ?? [], ...(explicitRequested ? { model: explicitRequested } : {}) },
        20_000,
        input.signal,
      )) as Record<string, unknown> | undefined;
      const sessionId = typeof newSessionRes?.sessionId === 'string' ? newSessionRes.sessionId : 'acp-session-1';

      const requestOptional = (method: string, params: Record<string, unknown>) =>
        session.request(method, params, 8_000, input.signal, false).catch((err) => {
          if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw err;
        });
      const { availableModels, currentModelId } = parseAcpAvailableModels(newSessionRes);
      const availableModelIds = availableModels.map((m) => m.modelId);
      let selectedModelId: string | undefined;
      if (availableModels.length > 0) {
        const targetModelId = resolveAcpModelSelection({ availableModels, currentModelId, explicitRequested, slot: effectiveSlot });
        if (input.exactModelRequired && explicitRequested && !targetModelId) {
          throw Object.assign(new Error(`Requested model "${explicitRequested}" is not available in Antigravity ACP (${availableModelIds.join(', ')}).`), { code: 'MODEL_NOT_FOUND' });
        }
        selectedModelId = targetModelId;
        if (targetModelId && targetModelId !== currentModelId) {
          await requestOptional('session/set_model', { sessionId, modelId: targetModelId });
        }
      }

      const thoughtOpt = parseAcpConfigOptions(newSessionRes).find((opt) => opt.id === 'thought_level');
      if (thoughtOpt) {
        let desired: string | undefined;
        if (input.preferFastVision === true || effectiveSlot === 'fast_extract') {
          desired = envSource.FIELDNOTES_AGY_FAST_THOUGHT_LEVEL?.trim() || 'low';
        } else if (effectiveSlot === 'deep_reasoning') {
          desired = envSource.FIELDNOTES_AGY_DEEP_THOUGHT_LEVEL?.trim() || (!explicitRequested && thoughtOpt.currentValue && /^(?:xhigh|max)$/i.test(thoughtOpt.currentValue) ? 'medium' : undefined);
        }
        if (desired && (!thoughtOpt.options.length || thoughtOpt.options.some((o) => o.value === desired)) && thoughtOpt.currentValue !== desired) {
          await requestOptional('session/set_config_option', { sessionId, configId: 'thought_level', value: desired });
        }
      }

      const composedPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()].filter(Boolean).join('\n\n---\n\n');
      const promptRes = (await session.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: composedPrompt }, ...(input.images ?? []).map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType }))] },
        timeoutMs,
        input.signal,
      )) as Record<string, unknown> | undefined;

      const resultText = typeof promptRes?.text === 'string' && promptRes.text.trim() ? promptRes.text : extractAcpTextBlock(promptRes?.message) || acc.getText();
      const effectiveModel = selectedModelId || currentModelId || explicitRequested || 'default';
      const downgradeReason =
        explicitRequested && selectedModelId && selectedModelId.toLowerCase() !== explicitRequested.toLowerCase() && !selectedModelId.toLowerCase().startsWith(`${explicitRequested.toLowerCase()}-`)
          ? `Requested model "${explicitRequested}" resolved to "${selectedModelId}".`
          : explicitRequested && !selectedModelId && currentModelId
            ? `Requested model "${explicitRequested}" was not matched; used "${currentModelId}".`
            : null;
      return {
        replyText: resultText.trim() || acc.getText().trim(),
        stopReason: typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : 'end_turn',
        sessionId,
        effectiveModel,
        availableModels: availableModelIds,
        modelInCatalog: availableModelIds.length > 0 && explicitRequested ? Boolean(selectedModelId) : null,
        downgradeReason,
      };
    } finally {
      await session.closeAndWait();
      await fs.rm(turnTempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T> & { signal?: AbortSignal },
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const runtimeSlot = assertTextOnlyStructuredInput('Antigravity ACP', ANTIGRAVITY_ELIGIBLE_SLOTS, input);
    const prompt = [
      input.userPrompt.trim(),
      `Return ONLY a single valid JSON object matching schema "${input.schemaName}":`,
      JSON.stringify(zodToStrictJsonSchema(input.outputSchema)),
    ].filter(Boolean).join('\n\n');
    const turnRes = await this.runAgentTurn({
      modelId: modelId.trim() || undefined,
      slot: runtimeSlot,
      disableDefaultCustomizations: true,
      signal: opts?.signal ?? input.signal,
      systemInstruction: input.systemInstruction.trim(),
      userPrompt: prompt,
      mcpServers: [],
    });
    return input.outputSchema.parse(extractJsonPayload(turnRes.replyText));
  }

  async testConnection(opts?: { slot?: TaskModelSlot; verifyHandshake?: boolean; modelId?: string | null; exactModelRequired?: boolean }): Promise<TestProviderResponse> {
    const defaultKnownModels = ['gemini-3.5-pro', 'gemini-3.5-flash', 'claude-sonnet-4'];
    const base = initTestProbe(opts?.modelId, 'cli_text', defaultKnownModels);
    const { requestedModel } = base;

    if (opts?.slot && !ANTIGRAVITY_ELIGIBLE_SLOTS.includes(opts.slot)) {
      return buildTestResponse({
        ...base, ok: false, errorKind: 'unknown', serviceReachable: false, effectiveModel: null,
        message: `Antigravity ACP only supports text slots (${ANTIGRAVITY_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini or an OpenAI-compatible multimodal/embedding endpoint.`,
      });
    }
    const status = await this.getStatus();
    if (!status.installed || !status.acpSupported) {
      return buildTestResponse({
        ...base,
        ok: false,
        message: status.statusText,
        errorKind: 'network_unreachable',
        serviceReachable: false,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      });
    }
    if (!status.loggedIn) {
      return buildTestResponse({
        ...base,
        ok: false,
        message: `${status.statusText} (${status.loginHint})`,
        error: status.statusText,
        errorKind: 'cli_not_logged_in',
        serviceReachable: true,
        effectiveModel: null,
      });
    }

    try {
      const turnRes = await this.runAgentTurn({
        modelId: requestedModel ?? undefined,
        exactModelRequired: opts?.exactModelRequired,
        slot: opts?.slot ?? 'fast_extract',
        disableDefaultCustomizations: true,
        systemInstruction: 'Connectivity probe.',
        userPrompt: 'ACP connectivity probe. Reply with {"ok":true}.',
        mcpServers: [],
      });
      const catalogModels = turnRes.availableModels?.length ? turnRes.availableModels : defaultKnownModels;
      const effectiveModel = turnRes.effectiveModel || 'default';
      return buildTestResponse({
        ...base, ok: true, serviceReachable: true, inferenceVerified: true, modelInCatalog: turnRes.modelInCatalog ?? null,
        effectiveModel, downgradeReason: turnRes.downgradeReason ?? null, catalogModels,
        message: `Antigravity ACP ready (${status.authMode}, ${effectiveModel}): ${status.statusText}`,
      });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const errorKind = classifyProviderErrorKind(rawMessage, {
        code: (err as { code?: string } | null)?.code,
        isUnsupportedModel: /not in Antigravity ACP|model.*not found/i.test(rawMessage),
        authPattern: /not logged in|unauthenticated|login/i,
      });
      return buildTestResponse({
        ...base, ok: false, message: `Antigravity ACP verification failed: ${rawMessage}`, error: rawMessage, errorKind,
        serviceReachable: true, modelInCatalog: errorKind === 'model_not_found' ? false : null, effectiveModel: null, downgradeReason: null,
      });
    }
  }
}
