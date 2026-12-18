import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AntigravityAcpStatus,
  TaskModelSlot,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import {
  applyEnrichedPathToEnv,
  resolveCliBinaryPath,
  resolveCliSpawnTarget,
} from './cliExecutableResolver';
import { extractJsonPayload } from './crypto';

export const ANTIGRAVITY_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = [
  'fast_extract',
  'deep_reasoning',
];

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
// Real `agy acp` handshakes (initialize + session/new) take ~2.5-4.5s, so the ACP
// session probe gets its own, larger budget than the light `--version`/`--help` probes.
const DEFAULT_ACP_SESSION_PROBE_TIMEOUT_MS = 12_000;
const DEFAULT_EXEC_TIMEOUT_MS = 180_000;
const KILL_GRACE_MS = 1_500;
// Probe sessions reap their process group quickly and only wait briefly for buffered
// stdout after the direct child exits (descendants may keep stdio pipes open).
const PROBE_KILL_GRACE_MS = 150;
const PROBE_EXIT_DRAIN_MS = 40;
// After an RPC error from a live child, give trailing stderr (auth denials) a bounded chance to land.
const PROBE_STDERR_DRAIN_MS = 50;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_STDERR_BYTES = 1 * 1024 * 1024; // 1 MB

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
  onToolUpdate?: (info: {
    toolName: string;
    status: string;
    title?: string;
  }) => void;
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

const DEFAULT_AGY_LOGIN_HINT =
  'Install the official Google Antigravity CLI (`agy`) and run `agy acp --login` locally to connect via Agent Client Protocol without extracting OAuth tokens.';

function resolveAgyBinarySpec(options?: AntigravityAcpProviderOptions): string {
  const envSource = options?.env ?? process.env;
  return (
    options?.agyPath?.trim() ||
    envSource.FIELDNOTES_AGY_PATH?.trim() ||
    'agy'
  );
}

function resolveExecutablePath(
  binarySpec: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  return resolveCliBinaryPath(binarySpec, { env });
}

async function createIsolatedTurnDir(
  options?: AntigravityAcpProviderOptions,
): Promise<string> {
  const explicitScratch = options?.scratchDir?.trim();
  if (explicitScratch) {
    const baseDir = path.resolve(explicitScratch);
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    return fs.mkdtemp(path.join(baseDir, 'fieldnotes-agy-'));
  }
  return fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-agy-'));
}

function buildSafeChildEnv(
  tempDir: string,
  baseEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const rawBasePath = source.PATH !== undefined ? source.PATH : process.env.PATH;
  const envWithPath =
    rawBasePath !== undefined ? { ...source, PATH: rawBasePath } : source;
  const enriched = applyEnrichedPathToEnv(envWithPath);
  const childEnv: NodeJS.ProcessEnv = {
    ...enriched,
    TMPDIR: tempDir,
  };
  delete childEnv.NODE_OPTIONS;
  return childEnv;
}

function signalChild(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
  killGroup: boolean,
): void {
  if (killGroup && process.platform !== 'win32' && typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // ESRCH (group already gone) or EPERM: fall back to the direct child below.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

function processGroupAlive(child: ReturnType<typeof spawn>): boolean {
  if (typeof child.pid !== 'number') return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * SIGTERM, then SIGKILL after `graceMs`. With `killGroup` the signals target the
 * whole process group (the child must have been spawned `detached`), so descendants
 * holding stdio pipes are reaped too.
 */
function terminateChildWithGrace(
  child: ReturnType<typeof spawn>,
  graceMs = KILL_GRACE_MS,
  killGroup = false,
): void {
  const directAlive = child.exitCode === null && child.signalCode === null;
  if (!directAlive && !(killGroup && processGroupAlive(child))) {
    return;
  }
  signalChild(child, 'SIGTERM', killGroup);
  const forceTimer = setTimeout(() => {
    const stillAlive = killGroup
      ? processGroupAlive(child)
      : child.exitCode === null && child.signalCode === null;
    if (stillAlive) {
      signalChild(child, 'SIGKILL', killGroup);
    }
  }, graceMs);
  forceTimer.unref?.();
}

function appendCappedStderr(current: string, chunk: string): string {
  const next = current + chunk;
  if (Buffer.byteLength(next, 'utf8') <= MAX_STDERR_BYTES) {
    return next;
  }
  const halfChars = Math.floor(MAX_STDERR_BYTES / 4);
  return `${next.slice(0, halfChars)}\n...[truncated]...\n${next.slice(-halfChars)}`;
}

async function runProbeSubprocess(
  resolvedBin: string,
  args: string[],
  timeoutMs: number,
  options?: AntigravityAcpProviderOptions,
): Promise<{
  ok: boolean;
  code: number | null;
  errnoCode?: string;
  stdout: string;
  stderr: string;
}> {
  const tempDir = await createIsolatedTurnDir(options);
  const env = buildSafeChildEnv(tempDir, options?.env);
  const spawnTarget = resolveCliSpawnTarget(resolvedBin, args, { env });
  const command = spawnTarget ? spawnTarget.command : resolvedBin;
  const finalArgs = spawnTarget ? spawnTarget.args : args;
  const mergedEnv = spawnTarget?.extraEnv
    ? { ...env, ...spawnTarget.extraEnv }
    : env;

  try {
    return await new Promise((resolve) => {
      const child = spawn(command, finalArgs, {
        cwd: tempDir,
        env: mergedEnv,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrText = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildWithGrace(child, KILL_GRACE_MS);
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes < MAX_STDOUT_BYTES) {
          const remaining = MAX_STDOUT_BYTES - stdoutBytes;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          stdoutChunks.push(slice);
          stdoutBytes += slice.byteLength;
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrText = appendCappedStderr(stderrText, chunk);
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          code: 1,
          errnoCode: typeof err.code === 'string' ? err.code : undefined,
          stdout: Buffer.concat(stdoutChunks).toString('utf8').trim(),
          stderr: (stderrText || err.message).trim(),
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({
          ok: !timedOut && code === 0,
          code: code ?? (timedOut ? 1 : 0),
          stdout: Buffer.concat(stdoutChunks).toString('utf8').trim(),
          stderr: stderrText.trim(),
        });
      });
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function extractTextContentBlock(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'text' && typeof obj.text === 'string') {
    return obj.text;
  }
  if (typeof obj.text === 'string') {
    return obj.text;
  }
  if (obj.content && typeof obj.content === 'object') {
    return extractTextContentBlock(obj.content);
  }
  return '';
}

export interface AgyAuthProbeClassification {
  loggedIn: boolean;
  authModeHint?: string;
  isUsageOrHelp: boolean;
  explicitlyLoggedOut: boolean;
}

// eslint-disable-next-line no-control-regex
const AGY_PROBE_ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;

const AGY_EXPLICIT_UNAUTHENTICATED_RE =
  /\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|not\s+authenticated|authentication\s+required|please\s+log\s*in|login\s+required|session\s+expired|no\s+active|missing\s+api\s+key|api\s+key\s+required)\b|oauth.*missing/i;

const AGY_JSON_FALSE_AUTH_TEXT_RE =
  /["']?(?:loggedIn|logged_in|authenticated|signedIn|signed_in|activeSession|active_session)["']?\s*[:=]\s*(?:false|0|null)\b/i;

// R3-07 (R1 hardening): negation is evaluated first and strictly. Phrase-level
// negations ("not signed in", "no longer logged in", "not currently
// authenticated as ...") and any auth-related `key: <negative-or-empty value>`
// line ("Logged in: 0", "Account: (none)", 'Account: ""', "Active session:
// false") mark the probe as logged out before any affirmative evidence is read.
const AGY_NEGATIVE_PHRASE_RE =
  /\b(?:not|no\s+longer|never)\s+(?:currently\s+|yet\s+|presently\s+)?(?:logged|signed)\s+in\b|\bnot\s+(?:currently\s+|yet\s+|presently\s+)?authenticated\b|\b(?:signed|logged)\s+out\b/i;

const AGY_AUTH_KEY_VALUE_LINE_RE =
  /^\s*[-*\u2022]?\s*["']?([A-Za-z][A-Za-z_ ]*?)["']?\s*[:=]\s*(.*?)\s*$/;

const AGY_AUTH_STATE_KEYS: ReadonlySet<string> = new Set([
  'loggedin',
  'isloggedin',
  'signedin',
  'issignedin',
  'authenticated',
  'isauthenticated',
  'activesession',
  'session',
  'auth',
  'authentication',
  'authstatus',
  'login',
  'loginstatus',
]);
const AGY_AUTH_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'account',
  'activeaccount',
  'user',
  'username',
  'email',
  'identity',
]);
const AGY_AUTH_NEGATIVE_ONLY_KEYS: ReadonlySet<string> = new Set(['status']);

const AGY_NEGATIVE_VALUE_TOKENS: ReadonlySet<string> = new Set([
  '',
  'no',
  'none',
  'null',
  'nil',
  'undefined',
  'false',
  '0',
  'n/a',
  'na',
  'unknown',
  'empty',
  'unauthenticated',
  'unauthorized',
  'inactive',
  'expired',
  'absent',
  'missing',
  'off',
  'anonymous',
]);
const AGY_POSITIVE_STATE_TOKENS: ReadonlySet<string> = new Set([
  'yes',
  'true',
  '1',
  'ok',
  'active',
  'valid',
  'authenticated',
  'logged in',
  'logged_in',
  'signed in',
]);

function normalizeAgyAuthValue(raw: string): string {
  let v = raw.trim();
  let prev = '';
  while (v !== prev) {
    prev = v;
    v = v
      .replace(/^(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)|\[([^\]]*)\]|<([^>]*)>)[,;.]?$/, (_m, ...g: string[]) => g.find((x) => x !== undefined) ?? '')
      .trim();
  }
  v = v.replace(/[,;.]+$/, '').trim().toLowerCase();
  return v;
}

function isAgyNegativeAuthValue(raw: string): boolean {
  const v = normalizeAgyAuthValue(raw);
  return AGY_NEGATIVE_VALUE_TOKENS.has(v) || /^[-\u2013\u2014_.*?]+$/.test(v);
}

function parseAgyAuthKeyValue(
  line: string,
): { key: string; value: string } | undefined {
  const m = AGY_AUTH_KEY_VALUE_LINE_RE.exec(line);
  if (!m) return undefined;
  const key = (m[1] ?? '').toLowerCase().replace(/[^a-z]/g, '');
  return { key, value: m[2] ?? '' };
}

function hasAgyNegativeAuthSemantics(text: string): boolean {
  if (AGY_NEGATIVE_PHRASE_RE.test(text)) return true;
  for (const line of text.split('\n')) {
    const kv = parseAgyAuthKeyValue(line);
    if (!kv) continue;
    const relevant =
      AGY_AUTH_STATE_KEYS.has(kv.key) ||
      AGY_AUTH_IDENTITY_KEYS.has(kv.key) ||
      AGY_AUTH_NEGATIVE_ONLY_KEYS.has(kv.key);
    if (relevant && isAgyNegativeAuthValue(kv.value)) return true;
  }
  return false;
}

// Strict affirmative evidence only: a recognised positive phrase or an
// auth-related key whose value is an explicit truthy token / real identity.
// Anything else (unknown banners, version strings, empty shells) is NOT logged in.
function hasAgyAffirmativeAuthEvidence(text: string): boolean {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:you\s+are\s+|currently\s+)?(?:logged|signed)\s+in\s+(?:as|via|with|using|to)\s+\S+/i.test(line)) return true;
    if (/^authenticated\s+(?:as|via|with|using)\s+\S+/i.test(line)) return true;
    if (/^authenticated\s*[.!]?$/i.test(line)) return true;
    if (/^(?:you\s+are\s+)?(?:logged|signed)\s+in\s*[.!]?$/i.test(line)) return true;
    if (/^active\s+(?:session|account|login)\s*[.!]?$/i.test(line)) return true;
    const kv = parseAgyAuthKeyValue(line);
    if (!kv || isAgyNegativeAuthValue(kv.value)) continue;
    const v = normalizeAgyAuthValue(kv.value);
    if (AGY_AUTH_STATE_KEYS.has(kv.key)) {
      if (AGY_POSITIVE_STATE_TOKENS.has(v)) return true;
      if (kv.key === 'activesession' && v) return true;
    }
    if (kv.key === 'email' && /\S+@\S+/.test(v)) return true;
    if (
      AGY_AUTH_IDENTITY_KEYS.has(kv.key) &&
      kv.key !== 'email' &&
      v &&
      !AGY_POSITIVE_STATE_TOKENS.has(v)
    ) {
      return true;
    }
  }
  return false;
}

const AGY_USAGE_LINE_RE = /(?:^|\n)\s*usage\s*:/i;
const AGY_CLI_ARG_ERROR_RE =
  /\b(?:unknown\s+command|unrecognized|invalid\s+option|unknown\s+option)\b/i;
const AGY_HELP_SECTION_RE = /(?:^|\n)\s*(?:options|commands)\s*:/i;

function stripAgyProbeAnsi(raw: string): string {
  return raw.replace(AGY_PROBE_ANSI_RE, '').replace(/\r\n?/g, '\n');
}

function isAgyUsageOrHelpOutput(text: string): boolean {
  if (!text) return false;
  return (
    AGY_USAGE_LINE_RE.test(text) ||
    AGY_CLI_ARG_ERROR_RE.test(text) ||
    AGY_HELP_SECTION_RE.test(text)
  );
}

function isAuthErrorText(text: string): boolean {
  return (
    AGY_EXPLICIT_UNAUTHENTICATED_RE.test(text) ||
    hasAgyNegativeAuthSemantics(text) ||
    AGY_JSON_FALSE_AUTH_TEXT_RE.test(text) ||
    (!isAgyUsageOrHelpOutput(text) && /\bagy acp --login\b/i.test(text))
  );
}

function inferAgyAuthModeHintFromText(text: string): string | undefined {
  if (/\boauth\b|--login/i.test(text)) {
    return 'acp_oauth';
  }
  return undefined;
}

function resolveAgyAuthMode(
  authModeHint: string | undefined,
  combinedHelp: string,
  combinedAuth = '',
): AntigravityAcpStatus['authMode'] {
  if (
    authModeHint === 'acp_oauth' ||
    /oauth|--login/i.test(authModeHint ?? '') ||
    /oauth|--login/i.test(combinedAuth) ||
    /oauth|--login/i.test(combinedHelp)
  ) {
    return 'acp_oauth';
  }
  return 'antigravity_cli';
}

export function classifyAgyAuthProbeOutput(
  stdout: string,
  stderr: string,
  exitOk: boolean,
): AgyAuthProbeClassification {
  const cleanStdout = stripAgyProbeAnsi(stdout ?? '').trim();
  const cleanStderr = stripAgyProbeAnsi(stderr ?? '').trim();
  const combined = [cleanStdout, cleanStderr].filter(Boolean).join('\n').trim();

  const jsonCandidate = cleanStdout.startsWith('{')
    ? cleanStdout
    : !cleanStdout && cleanStderr.startsWith('{')
      ? cleanStderr
      : '';

  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const hasExplicitFalse =
          rec.loggedIn === false ||
          rec.logged_in === false ||
          rec.authenticated === false ||
          rec.signedIn === false ||
          rec.signed_in === false;
        const hasExplicitTrue =
          rec.loggedIn === true ||
          rec.logged_in === true ||
          rec.authenticated === true ||
          rec.signedIn === true ||
          rec.signed_in === true;
        const methodRaw =
          typeof rec.authMethod === 'string' && rec.authMethod.trim()
            ? rec.authMethod.trim()
            : typeof rec.auth_method === 'string' && rec.auth_method.trim()
              ? rec.auth_method.trim()
              : typeof rec.authMode === 'string' && rec.authMode.trim()
                ? rec.authMode.trim()
                : typeof rec.auth_mode === 'string' && rec.auth_mode.trim()
                  ? rec.auth_mode.trim()
                  : undefined;

        if (hasExplicitFalse) {
          return {
            loggedIn: false,
            ...(methodRaw ? { authModeHint: methodRaw } : {}),
            isUsageOrHelp: false,
            explicitlyLoggedOut: true,
          };
        }

        const stderrUsageOrHelp = isAgyUsageOrHelpOutput(cleanStderr);
        const explicitlyLoggedOut = isAuthErrorText(combined);

        if (
          !exitOk ||
          stderrUsageOrHelp ||
          explicitlyLoggedOut ||
          !hasExplicitTrue
        ) {
          return {
            loggedIn: false,
            ...(methodRaw ? { authModeHint: methodRaw } : {}),
            isUsageOrHelp: stderrUsageOrHelp,
            explicitlyLoggedOut,
          };
        }

        return {
          loggedIn: true,
          ...(methodRaw ? { authModeHint: methodRaw } : {}),
          isUsageOrHelp: false,
          explicitlyLoggedOut: false,
        };
      }
    } catch {
      // Malformed JSON: fall through to text rules.
    }
  }

  const isUsageOrHelp = isAgyUsageOrHelpOutput(combined);
  const explicitlyLoggedOut = isAuthErrorText(combined);

  if (!exitOk || !combined) {
    return {
      loggedIn: false,
      isUsageOrHelp,
      explicitlyLoggedOut,
    };
  }

  if (isUsageOrHelp) {
    return {
      loggedIn: false,
      isUsageOrHelp: true,
      explicitlyLoggedOut,
    };
  }

  if (explicitlyLoggedOut) {
    return {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: true,
    };
  }

  const hasPositiveSignal = hasAgyAffirmativeAuthEvidence(combined);
  if (!hasPositiveSignal) {
    return {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: false,
    };
  }

  const authModeHint = inferAgyAuthModeHintFromText(combined);
  return {
    loggedIn: true,
    ...(authModeHint ? { authModeHint } : {}),
    isUsageOrHelp: false,
    explicitlyLoggedOut: false,
  };
}

/**
 * Probes official local Google Antigravity CLI (`agy --version`, `agy acp --help`,
 * `agy auth status`, and verified ACP session handshake) without EVER reading
 * or touching raw consumer Antigravity OAuth token files.
 */
export async function getAntigravityAcpStatus(
  options?: AntigravityAcpProviderOptions,
): Promise<AntigravityAcpStatus> {
  const agySpec = resolveAgyBinarySpec(options);
  const resolvedBin = resolveExecutablePath(agySpec, options?.env);
  if (!resolvedBin) {
    return {
      installed: false,
      loggedIn: false,
      authMode: 'none',
      acpSupported: false,
      binaryPath: null,
      statusText: `Antigravity CLI binary not found (${agySpec}).`,
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
    };
  }

  const timeout = normalizeProbeTimeoutMs(options?.statusTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  if (timeout === null) {
    // Explicit non-finite / non-positive budgets fail closed deterministically:
    // no subprocess, no handshake, no timer.
    return {
      installed: true,
      loggedIn: false,
      authMode: 'none',
      acpSupported: false,
      binaryPath: resolvedBin,
      statusText: INVALID_PROBE_TIMEOUT_TEXT,
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
    };
  }
  const versionProbe = await runProbeSubprocess(resolvedBin, ['--version'], timeout, options);
  if (versionProbe.errnoCode === 'ENOENT' || versionProbe.errnoCode === 'EACCES') {
    return {
      installed: false,
      loggedIn: false,
      authMode: 'none',
      acpSupported: false,
      binaryPath: null,
      statusText: `Antigravity CLI binary not found (${agySpec}).`,
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
    };
  }

  const versionText = (versionProbe.stdout || versionProbe.stderr).split('\n')[0]?.trim();
  const acpProbe = await runProbeSubprocess(resolvedBin, ['acp', '--help'], timeout, options);
  const combinedHelp = `${acpProbe.stdout}\n${acpProbe.stderr}`.trim();

  if (!acpProbe.ok && /unknown command|unrecognized|not found|invalid/i.test(combinedHelp)) {
    return {
      installed: true,
      loggedIn: false,
      authMode: 'none',
      acpSupported: false,
      binaryPath: resolvedBin,
      statusText:
        combinedHelp ||
        'Antigravity CLI is installed, but `agy acp` is unavailable in this version.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  const acpHelpClass = classifyAgyAuthProbeOutput(
    acpProbe.stdout,
    acpProbe.stderr,
    acpProbe.ok,
  );

  if (acpHelpClass.explicitlyLoggedOut || (!acpProbe.ok && combinedHelp.length > 0)) {
    return {
      installed: true,
      loggedIn: false,
      authMode: 'none',
      acpSupported: true,
      binaryPath: resolvedBin,
      statusText:
        combinedHelp ||
        'Antigravity CLI (`agy acp`) is installed, but no active ACP session login was detected.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  if (acpHelpClass.loggedIn === true) {
    return {
      installed: true,
      loggedIn: true,
      authMode: resolveAgyAuthMode(acpHelpClass.authModeHint, combinedHelp),
      acpSupported: true,
      binaryPath: resolvedBin,
      statusText: versionText
        ? `Antigravity ACP ready (${versionText}).`
        : 'Antigravity CLI (`agy acp`) ready.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  const authProbe = await runProbeSubprocess(
    resolvedBin,
    ['auth', 'status'],
    Math.min(timeout, 2_500),
    options,
  );
  const combinedAuth = `${authProbe.stdout}\n${authProbe.stderr}`.trim();
  const authClass = classifyAgyAuthProbeOutput(
    authProbe.stdout,
    authProbe.stderr,
    authProbe.ok,
  );

  if (authClass.explicitlyLoggedOut) {
    return {
      installed: true,
      loggedIn: false,
      authMode: 'none',
      acpSupported: true,
      binaryPath: resolvedBin,
      statusText:
        combinedAuth ||
        'Antigravity CLI (`agy acp`) is installed, but no active authenticated session was detected.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  if (authClass.loggedIn === true) {
    return {
      installed: true,
      loggedIn: true,
      authMode: resolveAgyAuthMode(authClass.authModeHint, combinedHelp, combinedAuth),
      acpSupported: true,
      binaryPath: resolvedBin,
      statusText: versionText
        ? `Antigravity ACP ready (${versionText}).`
        : 'Antigravity CLI (`agy acp`) ready.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  const acpSessionTimeoutMs =
    options?.statusTimeoutMs === undefined || options.statusTimeoutMs === null
      ? DEFAULT_ACP_SESSION_PROBE_TIMEOUT_MS
      : timeout;
  const acpSessionProbe = await probeAcpSessionLogin(
    resolvedBin,
    acpSessionTimeoutMs,
    options,
    combinedHelp,
  );
  if (acpSessionProbe.verified) {
    return {
      installed: true,
      loggedIn: true,
      authMode: /oauth|--login/i.test(combinedHelp) ? 'acp_oauth' : 'antigravity_cli',
      acpSupported: true,
      binaryPath: resolvedBin,
      statusText: versionText
        ? `Antigravity ACP ready (${versionText}).`
        : 'Antigravity CLI (`agy acp`) ready.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  return {
    installed: true,
    loggedIn: false,
    authMode: 'none',
    acpSupported: true,
    binaryPath: resolvedBin,
    statusText: acpSessionProbe.timedOut
      ? `Antigravity CLI (\`agy acp\`) session probe timed out after ${acpSessionTimeoutMs}ms.`
      : 'Antigravity CLI (`agy acp`) is installed, but no active authenticated session was detected.',
    eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
    loginHint: DEFAULT_AGY_LOGIN_HINT,
    ...(versionText ? { versionText } : {}),
  };
}

type AcpSessionErrorKind =
  | 'timeout'
  | 'process_exit'
  | 'spawn_error'
  | 'rpc_error'
  | 'aborted';

/** Structured ACP session failure; callers classify on `kind`, never on message text. */
class AcpSessionError extends Error {
  readonly kind: AcpSessionErrorKind;
  readonly rpcCode?: number;
  readonly exitCode?: number | null;
  /** Full child stderr, no prefix and no truncation (for auth-rejection checks). */
  readonly rawStderr?: string;
  /** Remote JSON-RPC error message exactly as received (no prefix). */
  readonly rawRpcMessage?: string;

  constructor(
    kind: AcpSessionErrorKind,
    message: string,
    extra?: {
      rpcCode?: number;
      exitCode?: number | null;
      rawStderr?: string;
      rawRpcMessage?: string;
    },
  ) {
    super(message);
    this.name = 'AcpSessionError';
    this.kind = kind;
    if (extra?.rpcCode !== undefined) this.rpcCode = extra.rpcCode;
    if (extra?.exitCode !== undefined) this.exitCode = extra.exitCode;
    if (extra?.rawStderr !== undefined) this.rawStderr = extra.rawStderr;
    if (extra?.rawRpcMessage !== undefined) this.rawRpcMessage = extra.rawRpcMessage;
  }
}

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface AcpStdioSessionOptions {
  /** Probe mode: own process group, early exit detection, compact kill grace. */
  probe?: boolean;
  /** Absolute deadline used to bound the post-exit stdout drain window. */
  deadlineMs?: number;
  killGraceMs?: number;
}

/**
 * Stdio JSON-RPC 2.0 client speaking Agent Client Protocol (`agy acp`).
 */
class AcpStdioSession {
  private readonly child: ReturnType<typeof spawn>;
  private readonly pending = new Map<number, PendingRpcRequest>();
  private readonly exitPromise: Promise<void>;
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrText = '';
  private closed = false;
  private readonly onNotification?: (method: string, params: Record<string, unknown>) => void;
  private readonly probeMode: boolean;
  private readonly detachedGroup: boolean;
  private readonly killGraceMs: number;
  private readonly deadlineMs?: number;

  constructor(
    agyBin: string,
    extraArgs: string[],
    sessionTempDir: string,
    env: NodeJS.ProcessEnv,
    onNotification?: (method: string, params: Record<string, unknown>) => void,
    sessionOptions?: AcpStdioSessionOptions,
  ) {
    this.onNotification = onNotification;
    this.probeMode = sessionOptions?.probe === true;
    this.detachedGroup = this.probeMode && process.platform !== 'win32';
    this.killGraceMs = sessionOptions?.killGraceMs ?? KILL_GRACE_MS;
    if (sessionOptions?.deadlineMs !== undefined) {
      this.deadlineMs = sessionOptions.deadlineMs;
    }
    const rawArgs = ['acp', ...extraArgs];
    const spawnTarget = resolveCliSpawnTarget(agyBin, rawArgs, { env });
    const command = spawnTarget ? spawnTarget.command : agyBin;
    const finalArgs = spawnTarget ? spawnTarget.args : rawArgs;
    const mergedEnv = spawnTarget?.extraEnv
      ? { ...env, ...spawnTarget.extraEnv }
      : env;
    // Target resolution can block (sync fs): never launch once the budget is gone.
    if (this.deadlineMs !== undefined && Date.now() >= this.deadlineMs) {
      throw new AcpSessionError(
        'timeout',
        'Antigravity ACP session probe deadline elapsed before spawn.',
      );
    }
    this.child = spawn(command, finalArgs, {
      cwd: sessionTempDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: mergedEnv,
      ...(this.detachedGroup ? { detached: true } : {}),
    });
    if (this.detachedGroup) {
      this.child.unref();
    }

    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');
    this.child.stdin?.on('error', () => undefined);

    this.child.stdout?.on('data', (chunk: string) => {
      if (Buffer.byteLength(this.stdoutBuffer, 'utf8') + Buffer.byteLength(chunk, 'utf8') <= MAX_STDOUT_BYTES) {
        this.stdoutBuffer += chunk;
      } else {
        const allowed = Math.max(0, MAX_STDOUT_BYTES - Buffer.byteLength(this.stdoutBuffer, 'utf8'));
        if (allowed > 0) {
          this.stdoutBuffer += chunk.slice(0, allowed);
        }
      }

      let newlineIdx = this.stdoutBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const rawLine = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (rawLine) {
          this.handleLine(rawLine);
        }
        newlineIdx = this.stdoutBuffer.indexOf('\n');
      }
    });

    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrText = appendCappedStderr(this.stderrText, chunk);
    });

    this.exitPromise = new Promise<void>((resolveExit) => {
      this.child.on('error', (err) => {
        this.closed = true;
        this.rejectAll(
          new AcpSessionError(
            'spawn_error',
            `Failed to launch Antigravity ACP (${agyBin} acp): ${err.message}`,
            { rawStderr: this.stderrText },
          ),
        );
        resolveExit();
      });

      // `exit` fires when the direct process dies; `close` additionally waits for
      // every stdio pipe, which a lingering descendant can hold open. In probe mode
      // give buffered stdout a short drain window, then fail pending RPCs and reap
      // the whole process group instead of waiting for descendants.
      this.child.on('exit', (code) => {
        if (!this.probeMode) return;
        const remaining =
          this.deadlineMs !== undefined ? this.deadlineMs - Date.now() : PROBE_EXIT_DRAIN_MS;
        const drainMs = Math.max(0, Math.min(PROBE_EXIT_DRAIN_MS, remaining));
        const drainTimer = setTimeout(() => {
          if (this.closed) return;
          this.closed = true;
          this.rejectAll(this.buildProcessExitError(code));
          this.destroyStdio();
          this.reapProcessTree();
        }, drainMs);
        drainTimer.unref?.();
      });

      this.child.on('close', (code) => {
        this.closed = true;
        if (this.pending.size > 0) {
          this.rejectAll(this.buildProcessExitError(code));
        }
        if (this.detachedGroup) {
          this.reapProcessTree();
        }
        resolveExit();
      });
    });
  }

  /**
   * Signals EOF on stdin and waits (bounded by `maxMs`) for stderr to end or the
   * process to close, so stderr written right after an RPC reply is not lost.
   */
  async drainStderr(maxMs: number): Promise<void> {
    if (maxMs <= 0 || this.closed) return;
    const stderr = this.child.stderr;
    if (!stderr || stderr.readableEnded || stderr.destroyed) return;
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        stderr.off('end', finish);
        stderr.off('close', finish);
        this.child.off('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, maxMs);
      stderr.once('end', finish);
      stderr.once('close', finish);
      this.child.once('close', finish);
    });
  }

  /** Everything the child has written to stderr so far (unprefixed, capped at the global limit). */
  getStderrText(): string {
    return this.stderrText;
  }

  private buildProcessExitError(code: number | null): AcpSessionError {
    return new AcpSessionError(
      'process_exit',
      `Antigravity ACP process exited unexpectedly (code ${String(code)}): ${this.stderrText
        .trim()
        .slice(0, 400)}`,
      { exitCode: code, rawStderr: this.stderrText },
    );
  }

  private destroyStdio(): void {
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      try {
        stream?.destroy();
      } catch {
        // ignore
      }
    }
  }

  private reapProcessTree(): void {
    terminateChildWithGrace(this.child, this.killGraceMs, this.detachedGroup);
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private handleLine(rawLine: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }

    // Server -> Client JSON-RPC notification (e.g. session/update)
    if (typeof parsed.method === 'string' && parsed.id === undefined) {
      const params =
        parsed.params && typeof parsed.params === 'object'
          ? (parsed.params as Record<string, unknown>)
          : {};
      this.onNotification?.(parsed.method, params);
      return;
    }

    // Server -> Client JSON-RPC request (acknowledge capability requests cleanly if any)
    if (typeof parsed.method === 'string' && parsed.id !== undefined) {
      this.respondToServerRequest(parsed.id, parsed.method);
      return;
    }

    // Response to our request
    if (typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(parsed.id);

      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as { message?: string; code?: number };
        entry.reject(
          new AcpSessionError(
            'rpc_error',
            `ACP RPC error${errObj.code !== undefined ? ` (${errObj.code})` : ''}: ${
              errObj.message || 'Unknown error'
            }`,
            {
              ...(typeof errObj.code === 'number' ? { rpcCode: errObj.code } : {}),
              rawRpcMessage: typeof errObj.message === 'string' ? errObj.message : '',
              // stderr collected so far: auth denials may arrive on either stream.
              rawStderr: this.stderrText,
            },
          ),
        );
        return;
      }
      entry.resolve(parsed.result);
    }
  }

  private respondToServerRequest(id: unknown, method: string): void {
    const msg =
      method === 'session/request_permission'
        ? {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          }
        : {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `ACP client capability "${method}" is not enabled; use attached MCP tools.`,
            },
          };
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`, 'utf8');
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    closeOnTimeout = true,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new AcpSessionError(
          'process_exit',
          'Antigravity ACP stdio session is already closed.',
          { rawStderr: this.stderrText },
        ),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const makeAbortErr = () => {
        const err = new AcpSessionError('aborted', 'Antigravity ACP turn aborted.', {
          rawStderr: this.stderrText,
        });
        err.name = 'AbortError';
        return err;
      };

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(makeAbortErr());
        }
        this.close(true);
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.reject(
            new AcpSessionError(
              'timeout',
              `Antigravity ACP "${method}" timed out after ${timeoutMs}ms.`,
              { rawStderr: this.stderrText },
            ),
          );
        }
        if (closeOnTimeout) {
          this.close(true);
        }
      }, timeoutMs);

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          this.close(true);
          reject(makeAbortErr());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      this.child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
        'utf8',
      );
    });
  }

  close(immediateSignal = false): void {
    if (this.closed && !immediateSignal && !this.detachedGroup) return;
    this.closed = true;
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    if (immediateSignal || this.probeMode) {
      this.reapProcessTree();
      if (this.probeMode) this.destroyStdio();
      return;
    }
    const termTimer = setTimeout(() => {
      terminateChildWithGrace(this.child, this.killGraceMs);
    }, 150);
    termTimer.unref?.();
  }

  async closeAndWait(): Promise<void> {
    this.close(false);
    const boundMs = this.probeMode ? this.killGraceMs + 100 : this.killGraceMs + 350;
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, boundMs);
        // Probe sessions unref the child; this bound timer must stay ref'd so a
        // sole in-flight probe can never let the event loop drain mid-await.
        if (!this.probeMode) t.unref?.();
      }),
    ]);
    if (this.probeMode) this.destroyStdio();
  }
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasDisallowedAcpAuthFlag(rec: Record<string, unknown>): boolean {
  return (
    rec.authenticated === false ||
    rec.loggedIn === false ||
    rec.logged_in === false ||
    rec.requiresAuth === true ||
    rec.authRequired === true
  );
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
  /** Set only when the `initialize` request itself failed. */
  initializeFailure?: AcpInitializeFailure;
}

const MAX_TIMER_MS = 2_147_483_647;
const INVALID_PROBE_TIMEOUT_TEXT = 'Invalid Antigravity CLI probe timeout.';

/**
 * undefined/null => default; finite positive => used as-is (clamped to the Node
 * timer ceiling); anything else (NaN, +/-Infinity, <= 0, non-number) => null.
 */
function normalizeProbeTimeoutMs(
  raw: number | undefined | null,
  defaultMs: number,
): number | null {
  if (raw === undefined || raw === null) return defaultMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(raw, MAX_TIMER_MS);
}

async function probeAcpSessionLoginOnce(
  resolvedBin: string,
  extraArgs: string[],
  deadlineMs: number,
  options?: AntigravityAcpProviderOptions,
  autoFlagAttached = false,
): Promise<AcpSessionProbeAttempt> {
  const tempDir = await createIsolatedTurnDir(options);
  let session: AcpStdioSession | null = null;
  const fail = (extra?: Partial<AcpSessionProbeAttempt>): AcpSessionProbeAttempt => ({
    verified: false,
    timedOut: false,
    ...extra,
  });

  try {
    // The directory creation above may have consumed the whole budget: never spawn then.
    if (Date.now() >= deadlineMs) {
      return fail({ timedOut: true });
    }
    const childEnv = buildSafeChildEnv(tempDir, options?.env);
    session = new AcpStdioSession(resolvedBin, extraArgs, tempDir, childEnv, undefined, {
      probe: true,
      deadlineMs,
      killGraceMs: PROBE_KILL_GRACE_MS,
    });

    const initRemainingMs = deadlineMs - Date.now();
    if (initRemainingMs <= 0) {
      return fail({ timedOut: true });
    }
    let initRes: unknown;
    try {
      initRes = await session.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: {
            name: 'fieldnotes-studio',
            version: '1.0.0',
          },
          clientCapabilities: {},
        },
        initRemainingMs,
      );
    } catch (initErr) {
      const structured = initErr instanceof AcpSessionError ? initErr : undefined;
      const message = initErr instanceof Error ? initErr.message : String(initErr);
      const activeSession = session;
      const buildFailure = (): AcpInitializeFailure => ({
        ...(structured ? { kind: structured.kind } : {}),
        ...(structured?.rpcCode !== undefined ? { rpcCode: structured.rpcCode } : {}),
        rawStderr: [structured?.rawStderr, activeSession.getStderrText()]
          .filter((t): t is string => typeof t === 'string' && t.length > 0)
          .join('\n'),
        ...(structured?.rawRpcMessage !== undefined
          ? { rawRpcMessage: structured.rawRpcMessage }
          : {}),
        message,
      });
      let failure = buildFailure();
      if (shouldDrainStderrAfterRpcError(failure, autoFlagAttached)) {
        // Fallback candidate only: the RPC reply can beat the child's stderr (e.g.
        // "Account: none"), so wait a short, deadline-bounded moment before deciding.
        await session.drainStderr(
          Math.min(PROBE_STDERR_DRAIN_MS, Math.max(0, deadlineMs - Date.now())),
        );
        failure = buildFailure();
      }
      // An explicit auth rejection is final and is never reported as a local timeout.
      const authRejected = isAuthRejectionFailure(failure);
      return fail({
        timedOut: !authRejected && (structured?.kind === 'timeout' || Date.now() >= deadlineMs),
        errorMessage: message,
        initializeFailure: failure,
      });
    }
    if (!isPlainObjectRecord(initRes) || hasDisallowedAcpAuthFlag(initRes)) {
      return fail();
    }

    const sessionRemainingMs = deadlineMs - Date.now();
    if (sessionRemainingMs <= 0) {
      return fail({ timedOut: true });
    }

    const sessionRes = await session.request(
      'session/new',
      {
        cwd: tempDir,
        mcpServers: [],
      },
      sessionRemainingMs,
    );
    // A response that lands after the deadline is not a verification.
    if (Date.now() >= deadlineMs) {
      return fail({ timedOut: true });
    }
    if (!isPlainObjectRecord(sessionRes) || hasDisallowedAcpAuthFlag(sessionRes)) {
      return fail();
    }

    const sessionId =
      typeof sessionRes.sessionId === 'string' ? sessionRes.sessionId.trim() : '';
    return sessionId.length > 0 ? { verified: true, timedOut: false } : fail();
  } catch (err) {
    const structured = err instanceof AcpSessionError ? err : undefined;
    const message = err instanceof Error ? err.message : String(err);
    return fail({
      timedOut: structured?.kind === 'timeout' || Date.now() >= deadlineMs,
      errorMessage: message,
    });
  } finally {
    if (session) {
      await session.closeAndWait();
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const AGY_CUSTOMIZATIONS_FLAG_HELP_RE =
  /(?:^|[\s,[(|])--include-default-customizations(?=$|[\s=,\])|])/;

const AGY_CUSTOMIZATIONS_OPTION_SRC = '(?<![\\w-])--include-default-customizations(?![\\w-])';
const AGY_CUSTOMIZATIONS_OPTION_RE = new RegExp(AGY_CUSTOMIZATIONS_OPTION_SRC);
// Target option as the object/subject of a rejection: optional quotes/backticks and
// an optional `=true|false`; the trailing guard keeps `-file` style names out.
const AGY_TARGET_OPT_SRC =
  '[\'"`]?--include-default-customizations(?:=(?:true|false))?[\'"`]?(?![\\w-])';
const AGY_CLAUSE_BOUNDARY_SRC = '(?:^|[\\s:;,.(])';
const AGY_OPTION_NOUN_SRC = '(?:cli|acp|command[- ]?line)\\s+';
const AGY_OPTION_KIND_SRC = '(?:flags?|options?|arguments?|param(?:eter)?s?)';
// Prefix form: the rejection word directly modifies the option that follows
// (nothing may sit in between, so `invalid protocolVersion, try --x` never matches).
const AGY_OPTION_REJECT_PREFIX_RE = new RegExp(
  AGY_CLAUSE_BOUNDARY_SRC +
    '(?:(?:unknown|unrecognized|unrecognised|unsupported|unexpected|invalid|disallowed|no\\s+such|not\\s+(?:supported|accepted|defined|allowed))\\s+(?:' +
    AGY_OPTION_NOUN_SRC +
    ')?(?:' +
    AGY_OPTION_KIND_SRC +
    '\\s*)?|(?:flag|option)\\s+provided\\s+but\\s+not\\s+defined\\s*)[:=]?\\s*' +
    AGY_TARGET_OPT_SRC,
  'gi',
);
// Suffix form: the option is the subject followed by a negative predicate.
const AGY_OPTION_REJECT_SUFFIX_RE = new RegExp(
  AGY_CLAUSE_BOUNDARY_SRC +
    '(?:(?:' +
    AGY_OPTION_NOUN_SRC +
    ')?' +
    AGY_OPTION_KIND_SRC +
    '\\s+)?' +
    AGY_TARGET_OPT_SRC +
    '\\s+(?:is\\s+|was\\s+|are\\s+)?(?:not\\s+(?:accepted|supported|defined|allowed|recognized|recognised)|unsupported|unknown|unrecognized|unrecognised|invalid|rejected|disallowed)\\b',
  'gi',
);
// A match preceded by a suggestion/command-echo word is advice, not a rejection.
const AGY_SUGGESTION_BEFORE_RE =
  /(?:\b(?:try|see|use|run|running|hint|maybe)|did\s+you\s+mean)\s*$/i;
// Help / option-list headings are only recognised at the start of a line or clause.
const AGY_HELP_HEADING_RE =
  /^\s*(?:(?:supported|available|valid|allowed)\s+)?(?:usage|flags?|options?|commands?|arguments?)\s*:/i;
// ...or as a trailing help list after a finished sentence (`. Supported options: ...`).
const AGY_INLINE_HELP_TAIL_RE =
  /[.;]\s+(?:(?:supported|available|valid|allowed)\s+)?(?:usage|flags?|options?|commands?|arguments?)\s*:/i;
const AGY_SUGGESTION_RE =
  /^\s*(?:try|see|use|hint|help|did\s+you\s+mean|maybe|run|available)\b/i;

function clauseRejectsCustomizationsOption(clause: string): boolean {
  for (const re of [AGY_OPTION_REJECT_PREFIX_RE, AGY_OPTION_REJECT_SUFFIX_RE]) {
    for (const m of clause.matchAll(re)) {
      if (!AGY_SUGGESTION_BEFORE_RE.test(clause.slice(0, m.index ?? 0))) return true;
    }
  }
  return false;
}

/**
 * True only when one error clause itself rejects the full target option. Heading
 * lines (and their indented continuations) and suggestion clauses are skipped, a
 * trailing inline help list is cut off while the error sentence before it is kept,
 * bracketed help syntax is ignored, and a clause rejecting another option
 * (`--dry-run`, `protocolVersion`) never qualifies. Clauses split on `;` and
 * sentence periods only, so option enumerations keep their heading context.
 */
function rpcMessageRejectsCustomizationsOption(rawRpcMessage: string): boolean {
  const text = stripAgyProbeAnsi(rawRpcMessage);
  let inHelpBlock = false;
  for (const rawLine of text.split('\n')) {
    if (!rawLine.trim()) {
      inHelpBlock = false;
      continue;
    }
    const indented = /^\s+/.test(rawLine);
    // Only list headings drop a whole line; suggestion sentences are filtered per clause
    // below so a real rejection sharing the line (`Hint: ...; unsupported option ...`) survives.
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
      if (!clause || AGY_HELP_HEADING_RE.test(clause) || AGY_SUGGESTION_RE.test(clause)) continue;
      if (!AGY_CUSTOMIZATIONS_OPTION_RE.test(clause)) continue;
      if (clauseRejectsCustomizationsOption(clause)) return true;
    }
  }
  return false;
}

/** Raw (unprefixed, untruncated) texts checked for an explicit authentication rejection. */
function isAuthRejectionFailure(failure: AcpInitializeFailure): boolean {
  if (failure.rpcCode === -32001) return true;
  return [failure.rawStderr, failure.rawRpcMessage, failure.message].some(
    (text) =>
      typeof text === 'string' && text.length > 0 && isAuthErrorText(stripAgyProbeAnsi(text)),
  );
}

/**
 * Whether a failed `initialize` is worth a short stderr drain: only an RPC error from
 * a probe that auto-attached `--include-default-customizations=false`, that is not
 * already an explicit auth rejection, and that is a fallback candidate (it explicitly
 * rejects that option). Everything else is final immediately.
 */
export function shouldDrainStderrAfterRpcError(
  failure: AcpInitializeFailure,
  autoFlagAttached: boolean,
): boolean {
  return (
    autoFlagAttached &&
    failure.kind === 'rpc_error' &&
    !isAuthRejectionFailure(failure) &&
    rpcMessageRejectsCustomizationsOption(failure.rawRpcMessage ?? '')
  );
}

function isOptionRejectionFailure(failure: AcpInitializeFailure): boolean {
  if (failure.kind === 'process_exit') return true;
  if (failure.kind !== 'rpc_error') return false;
  // Only a clause that itself rejects the full target option qualifies; unrelated
  // -32602/-32000 errors (protocolVersion, --dry-run, ...-file, usage hints) never do.
  return rpcMessageRejectsCustomizationsOption(failure.rawRpcMessage ?? '');
}

/**
 * Verifies a login by completing `initialize` + `session/new` against `agy acp`.
 * Fail-closed: only a valid non-empty `sessionId` received before the deadline
 * yields `verified: true`. When `agy acp --help` advertises the exact option
 * `--include-default-customizations`, the probe passes `=false` for a faster
 * handshake and retries once without it only if that attempt failed before
 * `initialize` completed because of an early process exit or an explicit option
 * rejection (never for authentication rejections), within the remaining budget.
 */
async function probeAcpSessionLogin(
  resolvedBin: string,
  timeoutMs: number,
  options?: AntigravityAcpProviderOptions,
  combinedHelp = '',
): Promise<AcpSessionProbeResult> {
  const effectiveTimeoutMs = normalizeProbeTimeoutMs(
    timeoutMs,
    DEFAULT_ACP_SESSION_PROBE_TIMEOUT_MS,
  );
  if (effectiveTimeoutMs === null) {
    return { verified: false, timedOut: false, errorMessage: INVALID_PROBE_TIMEOUT_TEXT };
  }
  const deadlineMs = Date.now() + effectiveTimeoutMs;
  const baseExtraArgs = options?.extraAcpArgs ?? [];
  const hasCustomizationFlag = baseExtraArgs.some(
    (arg) =>
      arg === '--include-default-customizations' ||
      arg.startsWith('--include-default-customizations='),
  );
  const useDisableFlag =
    AGY_CUSTOMIZATIONS_FLAG_HELP_RE.test(combinedHelp) && !hasCustomizationFlag;

  const toResult = (a: AcpSessionProbeAttempt): AcpSessionProbeResult => ({
    verified: a.verified,
    timedOut: a.timedOut,
    ...(a.errorMessage ? { errorMessage: a.errorMessage } : {}),
  });

  if (!useDisableFlag) {
    return toResult(
      await probeAcpSessionLoginOnce(resolvedBin, baseExtraArgs, deadlineMs, options, false),
    );
  }

  const first = await probeAcpSessionLoginOnce(
    resolvedBin,
    [...baseExtraArgs, '--include-default-customizations=false'],
    deadlineMs,
    options,
    true,
  );
  const failure = first.initializeFailure;
  const authRejected = failure !== undefined && isAuthRejectionFailure(failure);
  const shouldRetry =
    !first.verified &&
    !first.timedOut &&
    failure !== undefined &&
    !authRejected &&
    isOptionRejectionFailure(failure) &&
    Date.now() < deadlineMs;
  if (!shouldRetry) {
    return toResult(first);
  }
  return toResult(
    await probeAcpSessionLoginOnce(resolvedBin, baseExtraArgs, deadlineMs, options),
  );
}

interface AcpAvailableModelInfo {
  modelId: string;
  name?: string;
}

interface AcpConfigOptionInfo {
  id: string;
  currentValue?: string;
  options: Array<{ value: string }>;
}

function parseAcpAvailableModels(newSessionRes: Record<string, unknown> | undefined): {
  availableModels: AcpAvailableModelInfo[];
  currentModelId: string | null;
} {
  const modelsObj =
    newSessionRes?.models && typeof newSessionRes.models === 'object'
      ? (newSessionRes.models as Record<string, unknown>)
      : null;
  const rawList = Array.isArray(modelsObj?.availableModels)
    ? modelsObj.availableModels
    : [];
  const availableModels: AcpAvailableModelInfo[] = [];
  for (const entry of rawList) {
    if (entry && typeof entry === 'object') {
      const modelId =
        typeof (entry as { modelId?: unknown }).modelId === 'string'
          ? (entry as { modelId: string }).modelId.trim()
          : '';
      if (modelId) {
        availableModels.push({
          modelId,
          ...(typeof (entry as { name?: unknown }).name === 'string'
            ? { name: (entry as { name: string }).name.trim() }
            : {}),
        });
      }
    }
  }
  const currentModelId =
    typeof modelsObj?.currentModelId === 'string' && modelsObj.currentModelId.trim()
      ? modelsObj.currentModelId.trim()
      : null;
  return { availableModels, currentModelId };
}

function parseAcpConfigOptions(
  newSessionRes: Record<string, unknown> | undefined,
): AcpConfigOptionInfo[] {
  const rawOpts = Array.isArray(newSessionRes?.configOptions)
    ? newSessionRes.configOptions
    : [];
  const parsed: AcpConfigOptionInfo[] = [];
  for (const item of rawOpts) {
    if (!item || typeof item !== 'object') continue;
    const id =
      typeof (item as { id?: unknown }).id === 'string'
        ? (item as { id: string }).id.trim()
        : '';
    if (!id) continue;
    const currentValue =
      typeof (item as { currentValue?: unknown }).currentValue === 'string'
        ? (item as { currentValue: string }).currentValue.trim()
        : typeof (item as { value?: unknown }).value === 'string'
          ? (item as { value: string }).value.trim()
          : undefined;
    const options: Array<{ value: string }> = [];
    if (Array.isArray((item as { options?: unknown }).options)) {
      for (const opt of (item as { options: unknown[] }).options) {
        if (
          opt &&
          typeof opt === 'object' &&
          typeof (opt as { value?: unknown }).value === 'string'
        ) {
          options.push({ value: (opt as { value: string }).value });
        }
      }
    }
    parsed.push({ id, currentValue, options });
  }
  return parsed;
}

function normalizeExplicitAcpModelRequest(raw: string | undefined): string | undefined {
  const clean = (raw ?? '').trim();
  if (!clean || /^(?:default|auto|agy-default)$/i.test(clean)) {
    return undefined;
  }
  return clean;
}

function resolveAcpModelSelection(params: {
  availableModels: ReadonlyArray<AcpAvailableModelInfo>;
  currentModelId: string | null;
  explicitRequested?: string;
  slot?: TaskModelSlot;
}): string | undefined {
  const { availableModels, currentModelId, explicitRequested, slot } = params;
  if (availableModels.length === 0) {
    return undefined;
  }

  if (explicitRequested) {
    const exact = availableModels.find((m) => m.modelId === explicitRequested);
    if (exact) return exact.modelId;

    const reqLower = explicitRequested.toLowerCase();
    const caseInsensitive = availableModels.find(
      (m) => m.modelId.toLowerCase() === reqLower,
    );
    if (caseInsensitive) return caseInsensitive.modelId;

    const suffixOrder =
      slot === 'deep_reasoning' ? [`${reqLower}-medium`, `${reqLower}-low`] : [`${reqLower}-low`, `${reqLower}-medium`];
    for (const candidateLower of suffixOrder) {
      const hit = availableModels.find((m) => m.modelId.toLowerCase() === candidateLower);
      if (hit) return hit.modelId;
    }

    const prefixHit = availableModels.find((m) =>
      m.modelId.toLowerCase().startsWith(`${reqLower}-`),
    );
    if (prefixHit) return prefixHit.modelId;
    return undefined;
  }

  if (slot === 'fast_extract') {
    const currentBase = (currentModelId ?? '').replace(
      /-(?:low|medium|high|xhigh|max)$/i,
      '',
    );
    const currentBaseLow = currentBase ? `${currentBase.toLowerCase()}-low` : '';
    const matchers: Array<(m: AcpAvailableModelInfo) => boolean> = [
      (m) => /(?:flash|lite)/i.test(m.modelId) && /-low$/i.test(m.modelId),
      (m) => /(?:flash|lite)/i.test(m.modelId),
      (m) => /carbon-low$/i.test(m.modelId),
      (m) => Boolean(currentBaseLow) && m.modelId.toLowerCase() === currentBaseLow,
      (m) => /^gemini-.*-low$/i.test(m.modelId),
      (m) => /-low$/i.test(m.modelId),
    ];
    for (const matcher of matchers) {
      const hit = availableModels.find(matcher);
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
    const hasCustomizationFlag = baseExtraArgs.some(
      (arg) =>
        arg === '--include-default-customizations' ||
        arg.startsWith('--include-default-customizations='),
    );
    const useDisableFlag =
      input.disableDefaultCustomizations === true && !hasCustomizationFlag;

    if (!useDisableFlag) {
      return this.runAgentTurnOnce(input, baseExtraArgs);
    }

    try {
      return await this.runAgentTurnOnce(input, [
        ...baseExtraArgs,
        '--include-default-customizations=false',
      ]);
    } catch (err) {
      if (
        input.signal?.aborted ||
        (err as { name?: string } | null)?.name === 'AbortError'
      ) {
        throw err;
      }
      if ((err as { preInitializeExit?: boolean } | null)?.preInitializeExit === true) {
        return this.runAgentTurnOnce(input, baseExtraArgs);
      }
      throw err;
    }
  }

  async runVisionPrompt(input: AcpVisionPromptInput): Promise<AcpAgentTurnResult> {
    if (!input.images || input.images.length === 0) {
      throw new Error('Antigravity ACP runVisionPrompt requires at least one image.');
    }
    return this.runAgentTurn({
      systemInstruction: input.systemInstruction,
      userPrompt: input.userPrompt,
      images: input.images,
      preferFastVision: input.preferFastVision ?? true,
      modelId: input.modelId,
      cwd: input.cwd,
      disableDefaultCustomizations: input.disableDefaultCustomizations ?? true,
      mcpServers: [],
      signal: input.signal,
      onTextDelta: input.onTextDelta,
    });
  }

  private async runAgentTurnOnce(
    input: AcpAgentTurnInput,
    extraAcpArgs: string[],
  ): Promise<AcpAgentTurnResult> {
    if (input.signal?.aborted) {
      const abortErr = new Error('Antigravity ACP turn aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const envSource = this.options.env ?? process.env;
    const agySpec = resolveAgyBinarySpec(this.options);
    const agyBin = resolveExecutablePath(agySpec, this.options.env) ?? agySpec;
    const turnTempDir = await createIsolatedTurnDir(this.options);
    const childEnv = buildSafeChildEnv(turnTempDir, this.options.env);
    const timeoutMs = this.options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

    let accumulatedText = '';
    let accumulatedBytes = 0;

    const session = new AcpStdioSession(
      agyBin,
      extraAcpArgs,
      turnTempDir,
      childEnv,
      (method, params) => {
        if (method !== 'session/update') return;
        const update =
          params.update && typeof params.update === 'object'
            ? (params.update as Record<string, unknown>)
            : params;
        const kind =
          typeof update.sessionUpdate === 'string'
            ? update.sessionUpdate
            : typeof update.type === 'string'
              ? update.type
              : '';

        if (kind === 'agent_message_chunk' || kind === 'message_chunk' || kind === 'text_delta') {
          const text = extractTextContentBlock(update.content ?? update);
          if (text) {
            const chunkBytes = Buffer.byteLength(text, 'utf8');
            if (accumulatedBytes < MAX_STDOUT_BYTES) {
              const remaining = MAX_STDOUT_BYTES - accumulatedBytes;
              const slice = chunkBytes > remaining ? text.slice(0, remaining) : text;
              accumulatedText += slice;
              accumulatedBytes += Buffer.byteLength(slice, 'utf8');
            }
            input.onTextDelta?.(text);
          }
          return;
        }

        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolName =
            typeof update.toolName === 'string' && update.toolName
              ? update.toolName
              : typeof update.title === 'string' && update.title
                ? update.title
                : typeof update.toolCallId === 'string'
                  ? update.toolCallId
                  : 'fieldnotes_tool';
          const status =
            typeof update.status === 'string' ? update.status : 'running';
          input.onToolUpdate?.({
            toolName,
            status,
            title: typeof update.title === 'string' ? update.title : undefined,
          });
          return;
        }

        if (kind === 'plan' && Array.isArray(update.entries)) {
          const steps = update.entries
            .map((e) =>
              e && typeof e === 'object' && typeof (e as { content?: unknown }).content === 'string'
                ? ((e as { content: string }).content)
                : '',
            )
            .filter(Boolean);
          if (steps.length > 0) {
            input.onPlanUpdate?.(steps);
          }
        }
      },
    );

    try {
      let initRes: Record<string, unknown> | undefined;
      try {
        initRes = (await session.request(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: {
              name: 'fieldnotes-studio',
              version: '1.0.0',
            },
            clientCapabilities: {},
          },
          15_000,
          input.signal,
        )) as Record<string, unknown> | undefined;
      } catch (initErr) {
        if (
          initErr instanceof Error &&
          initErr.name !== 'AbortError' &&
          /exited unexpectedly/i.test(initErr.message)
        ) {
          (initErr as { preInitializeExit?: boolean }).preInitializeExit = true;
        }
        throw initErr;
      }

      const agentCapabilities =
        initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
          ? (initRes.agentCapabilities as Record<string, unknown>)
          : undefined;
      const promptCapabilities =
        agentCapabilities?.promptCapabilities &&
        typeof agentCapabilities.promptCapabilities === 'object'
          ? (agentCapabilities.promptCapabilities as Record<string, unknown>)
          : initRes?.promptCapabilities && typeof initRes.promptCapabilities === 'object'
            ? (initRes.promptCapabilities as Record<string, unknown>)
            : undefined;

      if (
        input.images &&
        input.images.length > 0 &&
        promptCapabilities?.image === false
      ) {
        throw new Error(
          'Antigravity ACP server reported promptCapabilities.image = false; image vision prompts are unsupported.',
        );
      }

      const effectiveSlot: TaskModelSlot | undefined =
        input.preferFastVision === true ? 'fast_extract' : input.slot;

      const explicitInputModel = normalizeExplicitAcpModelRequest(input.modelId);
      const envSlotModel =
        effectiveSlot === 'fast_extract'
          ? normalizeExplicitAcpModelRequest(envSource.FIELDNOTES_AGY_FAST_MODEL)
          : effectiveSlot === 'deep_reasoning'
            ? normalizeExplicitAcpModelRequest(envSource.FIELDNOTES_AGY_DEEP_MODEL)
            : undefined;
      const explicitRequested = explicitInputModel ?? envSlotModel;

      const newSessionRes = (await session.request(
        'session/new',
        {
          cwd: input.cwd || turnTempDir,
          mcpServers: input.mcpServers ?? [],
          ...(explicitRequested ? { model: explicitRequested } : {}),
        },
        20_000,
        input.signal,
      )) as Record<string, unknown> | undefined;

      const sessionId =
        typeof newSessionRes?.sessionId === 'string'
          ? newSessionRes.sessionId
          : 'acp-session-1';

      // Backward-compatible dynamic model & thinking negotiation:
      // ONLY invoke session/set_model if session/new explicitly advertised availableModels,
      // and ONLY invoke session/set_config_option if configOptions explicitly advertised thought_level.
      const { availableModels, currentModelId } = parseAcpAvailableModels(newSessionRes);
      const availableModelIds = availableModels.map((m) => m.modelId);
      let selectedModelId: string | undefined;
      if (availableModels.length > 0) {
        const targetModelId = resolveAcpModelSelection({
          availableModels,
          currentModelId,
          explicitRequested,
          slot: effectiveSlot,
        });
        if (input.exactModelRequired && explicitRequested && !targetModelId) {
          throw Object.assign(
            new Error(
              `Requested model "${explicitRequested}" is not available in Antigravity ACP (${availableModelIds.join(', ')}).`,
            ),
            { code: 'MODEL_NOT_FOUND' },
          );
        }
        selectedModelId = targetModelId;
        if (targetModelId && targetModelId !== currentModelId) {
          try {
            await session.request(
              'session/set_model',
              { sessionId, modelId: targetModelId },
              8_000,
              input.signal,
              false,
            );
          } catch (setModelErr) {
            if (
              input.signal?.aborted ||
              (setModelErr as { name?: string } | null)?.name === 'AbortError'
            ) {
              throw setModelErr;
            }
          }
        }
      }

      const configOptions = parseAcpConfigOptions(newSessionRes);
      const thoughtOpt = configOptions.find((opt) => opt.id === 'thought_level');
      if (thoughtOpt) {
        const supportsValue = (val: string): boolean =>
          thoughtOpt.options.length === 0 ||
          thoughtOpt.options.some((opt) => opt.value === val);

        let desiredThought: string | undefined;
        if (input.preferFastVision === true || effectiveSlot === 'fast_extract') {
          desiredThought = envSource.FIELDNOTES_AGY_FAST_THOUGHT_LEVEL?.trim() || 'low';
        } else if (effectiveSlot === 'deep_reasoning') {
          const envDeepThought = envSource.FIELDNOTES_AGY_DEEP_THOUGHT_LEVEL?.trim();
          if (envDeepThought) {
            desiredThought = envDeepThought;
          } else if (
            !explicitRequested &&
            thoughtOpt.currentValue &&
            /^(?:xhigh|max)$/i.test(thoughtOpt.currentValue)
          ) {
            desiredThought = 'medium';
          }
        }

        if (
          desiredThought &&
          supportsValue(desiredThought) &&
          thoughtOpt.currentValue !== desiredThought
        ) {
          try {
            await session.request(
              'session/set_config_option',
              { sessionId, configId: 'thought_level', value: desiredThought },
              8_000,
              input.signal,
              false,
            );
          } catch (setConfigErr) {
            if (
              input.signal?.aborted ||
              (setConfigErr as { name?: string } | null)?.name === 'AbortError'
            ) {
              throw setConfigErr;
            }
          }
        }
      }

      const composedPrompt = [
        input.systemInstruction.trim(),
        input.userPrompt.trim(),
      ]
        .filter(Boolean)
        .join('\n\n---\n\n');

      const promptContent: Array<Record<string, unknown>> = [
        { type: 'text', text: composedPrompt },
        ...(input.images ?? []).map((img) => ({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType,
        })),
      ];

      const promptRes = (await session.request(
        'session/prompt',
        {
          sessionId,
          prompt: promptContent,
        },
        timeoutMs,
        input.signal,
      )) as Record<string, unknown> | undefined;

      const resultText =
        typeof promptRes?.text === 'string' && promptRes.text.trim()
          ? promptRes.text
          : extractTextContentBlock(promptRes?.message) || accumulatedText;

      const effectiveModel =
        selectedModelId || currentModelId || explicitRequested || 'default';
      const modelInCatalog =
        availableModelIds.length > 0 && explicitRequested
          ? Boolean(selectedModelId)
          : null;
      const downgradeReason =
        explicitRequested &&
        selectedModelId &&
        selectedModelId.toLowerCase() !== explicitRequested.toLowerCase() &&
        !selectedModelId.toLowerCase().startsWith(`${explicitRequested.toLowerCase()}-`)
          ? `Requested model "${explicitRequested}" resolved to "${selectedModelId}".`
          : explicitRequested && !selectedModelId && currentModelId
            ? `Requested model "${explicitRequested}" was not matched; used "${currentModelId}".`
            : null;

      return {
        replyText: resultText.trim() || accumulatedText.trim(),
        stopReason:
          typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : 'end_turn',
        sessionId,
        effectiveModel,
        availableModels: availableModelIds,
        modelInCatalog,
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
    const runtimeSlot = input.slot as TaskModelSlot;
    if (!ANTIGRAVITY_ELIGIBLE_SLOTS.includes(runtimeSlot)) {
      throw new Error(
        `Antigravity ACP provider only supports text reasoning slots (${ANTIGRAVITY_ELIGIBLE_SLOTS.join(', ')}); cannot execute slot "${runtimeSlot}".`,
      );
    }

    if (input.attachments && input.attachments.length > 0) {
      throw new Error(
        'Antigravity ACP provider only supports text prompts and cannot ingest binary multimodal attachments.',
      );
    }

    const signal = opts?.signal ?? input.signal;
    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const turnRes = await this.runAgentTurn({
      modelId: modelId.trim() || undefined,
      slot: runtimeSlot,
      disableDefaultCustomizations: true,
      signal,
      systemInstruction: input.systemInstruction.trim(),
      userPrompt: [
        input.userPrompt.trim(),
        `Return ONLY a single valid JSON object matching schema "${input.schemaName}":`,
        JSON.stringify(jsonSchema),
      ]
        .filter(Boolean)
        .join('\n\n'),
      mcpServers: [],
    });

    const parsedJson = extractJsonPayload(turnRes.replyText);
    return input.outputSchema.parse(parsedJson);
  }

  async testConnection(opts?: {
    slot?: TaskModelSlot;
    verifyHandshake?: boolean;
    modelId?: string | null;
    exactModelRequired?: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const requestedModel = opts?.modelId?.trim() || null;
    const capability: TestProviderResponse['capability'] = 'cli_text';
    const defaultKnownModels = ['gemini-3.5-pro', 'gemini-3.5-flash', 'claude-sonnet-4'];

    if (opts?.slot && !ANTIGRAVITY_ELIGIBLE_SLOTS.includes(opts.slot)) {
      const msg = `Antigravity ACP only supports text slots (${ANTIGRAVITY_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini or an OpenAI-compatible multimodal/embedding endpoint.`;
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: msg,
        error: msg,
        errorKind: 'unknown',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: defaultKnownModels,
        detectedModels: defaultKnownModels,
      };
    }

    const status = await this.getStatus();
    if (!status.installed || !status.acpSupported) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: status.statusText,
        error: status.statusText,
        errorKind: 'network_unreachable',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      };
    }
    if (!status.loggedIn) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: `${status.statusText} (${status.loginHint})`,
        error: status.statusText,
        errorKind: 'cli_not_logged_in',
        serviceReachable: true,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: defaultKnownModels,
        detectedModels: defaultKnownModels,
      };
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
      const catalogModels =
        turnRes.availableModels && turnRes.availableModels.length > 0
          ? turnRes.availableModels
          : defaultKnownModels;
      const effectiveModel = turnRes.effectiveModel || 'default';
      const latencyMs = Math.max(1, Date.now() - started);
      return {
        ok: true,
        latencyMs,
        message: `Antigravity ACP ready (${status.authMode}, ${effectiveModel}): ${status.statusText}`,
        serviceReachable: true,
        modelInCatalog: turnRes.modelInCatalog ?? null,
        inferenceVerified: true,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel,
        downgradeReason: turnRes.downgradeReason ?? null,
        error: null,
        catalogModels,
        detectedModels: catalogModels,
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string } | null)?.code;
      const errorKind =
        code === 'MODEL_NOT_FOUND' || /not in Antigravity ACP|model.*not found/i.test(rawMessage)
          ? 'model_not_found'
          : /timed?\s*out/i.test(rawMessage)
            ? 'timeout'
            : /not logged in|unauthenticated|login/i.test(rawMessage)
              ? 'cli_not_logged_in'
              : 'inference_failed';
      return {
        ok: false,
        latencyMs,
        message: `Antigravity ACP verification failed: ${rawMessage}`,
        error: rawMessage,
        errorKind,
        serviceReachable: true,
        modelInCatalog: errorKind === 'model_not_found' ? false : null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        downgradeReason: null,
        catalogModels: defaultKnownModels,
        detectedModels: defaultKnownModels,
      };
    }
  }
}
