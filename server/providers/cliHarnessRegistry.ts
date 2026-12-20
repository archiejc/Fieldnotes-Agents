import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AntigravityAcpStatus, CliHarnessId, CliHarnessProviderKind, CliHarnessStatus,
  CodexCliStatus, TaskModelSlot, TestProviderResponse,
} from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { resolveCliBinaryPath } from './cliExecutableResolver';
import { AcpStdioSession, CLI_KILL_GRACE_MS, DEFAULT_CLI_EXEC_TIMEOUT_MS, DEFAULT_CLI_PROBE_TIMEOUT_MS, MAX_CLI_STDERR_BYTES, MAX_CLI_STDOUT_BYTES, buildIsolatedChildEnv, createAcpTextAccumulator, extractAcpTextBlock, isCliArgError, isCliUsageOrHelpOutput, parseAuthProbeInput, parseJsonAuthObject, runManagedCliExec, type ManagedCliExecResult } from './cliProcessUtils';
import { AntigravityAcpProviderAdapter, getAntigravityAcpStatus } from './antigravityAcpProvider';
import { CodexCliProviderAdapter, getCodexCliStatus } from './codexCliProvider';
import { extractJsonPayload } from './crypto';
import { DEFAULT_LOCAL_DEPLOY_BASE_URL, DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC, normalizeLocalBaseUrl, normalizeLocalTimeoutSec, normalizeOrigin, probeLocalDeployEndpoint, readLocalDeployAutoConfig, resolveAndProbeLocalDeploy, resolvePiAgentDir, scrubSecretFromMessage, type ResolvedLocalDeployProbe } from './localDeployConfig';
import { OpenAICompatibleProviderAdapter } from './openaiCompatibleProvider';
import { assertTextOnlyStructuredInput, buildTestResponse, classifyProviderErrorKind, initTestProbe, makeAbortError } from './providerShared';

export { DEFAULT_CLI_PROBE_TIMEOUT_MS, DEFAULT_CLI_EXEC_TIMEOUT_MS, CLI_KILL_GRACE_MS, MAX_CLI_STDOUT_BYTES, MAX_CLI_STDERR_BYTES, buildIsolatedChildEnv };

export const ALL_CLI_HARNESS_IDS: ReadonlyArray<CliHarnessId> = ['codex', 'agy', 'pi', 'claude', 'dsh'];
export const CLI_PROVIDER_KINDS: ReadonlyArray<CliHarnessProviderKind> = ['codex_cli', 'antigravity_acp', 'pi_cli', 'claude_cli', 'dsh_cli'];
export const CLI_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = ['fast_extract', 'deep_reasoning'];

export type VisionCliProtocol = 'acp_image' | 'codex_exec_image' | 'pi_at_file' | 'claude_cli' | 'dsh_headless';
export const VISION_CLI_HARNESS_PRIORITY: ReadonlyArray<CliHarnessId> = ['agy', 'codex', 'pi', 'claude', 'dsh'];

interface HarnessDescriptor {
  providerKind: CliHarnessProviderKind;
  displayName: string;
  binaryName: string;
  envVar: string;
  pathKey: keyof Pick<CliHarnessOptions, 'codexPath' | 'agyPath' | 'piPath' | 'claudePath' | 'dshPath'>;
  loginHint: string;
  defaultModels: string[];
  visionProtocol: VisionCliProtocol;
  missingLabel: string;
}

const HARNESS_ENV_AND_NAMES = {
  codex: ['codex_cli', 'Codex', 'codex', 'FIELDNOTES_CODEX_PATH', 'codexPath', 'codex_exec_image', 'Codex CLI', ['default', 'gpt-5-codex', 'o4-mini']],
  agy: ['antigravity_acp', 'Antigravity', 'agy', 'FIELDNOTES_AGY_PATH', 'agyPath', 'acp_image', 'Antigravity CLI', ['default', 'gemini-3.5-pro', 'gemini-3.5-flash']],
  pi: ['pi_cli', 'Local Deploy', 'local', 'FIELDNOTES_PI_PATH', 'piPath', 'pi_at_file', 'Pi Coding Agent CLI', ['default']],
  claude: ['claude_cli', 'Claude Code', 'claude', 'FIELDNOTES_CLAUDE_PATH', 'claudePath', 'claude_cli', 'Claude CLI', ['default', 'sonnet', 'opus']],
  dsh: ['dsh_cli', 'DeepSeek Harness', 'dsh', 'FIELDNOTES_DSH_PATH', 'dshPath', 'dsh_headless', 'DeepSeek Harness', ['default', 'deepseek-chat', 'deepseek-reasoner']],
} as const;
const HARNESS_LOGIN_HINTS: Record<CliHarnessId, string> = {
  codex: 'Run `codex login` in your local terminal to reuse your ChatGPT Plus/Pro subscription for text reasoning slots.',
  agy: 'Install the official Google Antigravity CLI (`agy`) and run `agy acp --login` locally to connect via Agent Client Protocol without extracting OAuth tokens.',
  pi: 'Configure a local OpenAI-compatible inference Base URL (Kapitsa :18012 / vLLM-MLX :8000 / Ollama :11434 / LM Studio :1234). API Key is optional.',
  claude: 'Install Claude Code (`claude`) and run `claude auth login` in your local terminal.',
  dsh: 'Install DeepSeek Harness (`dsh`) and sign in locally (~/.dsh) to reuse your host session with zero extra paid API keys.',
};
const HARNESS_TABLE: Record<CliHarnessId, HarnessDescriptor> = Object.fromEntries(
  (Object.entries(HARNESS_ENV_AND_NAMES) as Array<[CliHarnessId, (typeof HARNESS_ENV_AND_NAMES)[CliHarnessId]]>).map(([id, v]) => [
    id,
    { providerKind: v[0], displayName: v[1], binaryName: v[2], envVar: v[3], pathKey: v[4], visionProtocol: v[5], missingLabel: v[6], defaultModels: [...v[7]], loginHint: HARNESS_LOGIN_HINTS[id] },
  ]),
) as Record<CliHarnessId, HarnessDescriptor>;

const PROVIDER_KIND_TO_HARNESS: Record<CliHarnessProviderKind, CliHarnessId> = {
  codex_cli: 'codex',
  antigravity_acp: 'agy',
  pi_cli: 'pi',
  claude_cli: 'claude',
  dsh_cli: 'dsh',
};

export function isCliProviderKind(kind: unknown): kind is CliHarnessProviderKind {
  return typeof kind === 'string' && (CLI_PROVIDER_KINDS as ReadonlyArray<string>).includes(kind);
}

export function providerKindForHarnessId(id: CliHarnessId): CliHarnessProviderKind {
  return HARNESS_TABLE[id].providerKind;
}

export function harnessIdForProviderKind(kind: CliHarnessProviderKind): CliHarnessId {
  return PROVIDER_KIND_TO_HARNESS[kind];
}

export function normalizeHarnessId(raw: string | null | undefined): CliHarnessId | null {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (!cleaned) return null;
  if ((ALL_CLI_HARNESS_IDS as ReadonlyArray<string>).includes(cleaned)) return cleaned as CliHarnessId;
  if (isCliProviderKind(cleaned)) return PROVIDER_KIND_TO_HARNESS[cleaned];
  if (cleaned === 'local' || cleaned === 'local_deploy') return 'pi';
  if (cleaned === 'deepseek_harness' || cleaned === 'deepseek-harness') return 'dsh';
  return null;
}

export interface CliHarnessOptions {
  codexPath?: string;
  agyPath?: string;
  piPath?: string;
  claudePath?: string;
  dshPath?: string;
  localBaseUrl?: string | null;
  localApiKey?: string | null;
  localFetchFn?: typeof fetch;
  precomputedLocalDeploy?: ResolvedLocalDeployProbe;
  scratchDir?: string;
  probeTimeoutMs?: number;
  execTimeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export function resolveExecutableInPath(
  binarySpec: string,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | null {
  return resolveCliBinaryPath(binarySpec, { env });
}

export interface SafeCliExecInput {
  executablePath: string;
  args: string[];
  stdinText?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}

export interface SafeCliExecResult {
  ok: boolean;
  code: number | null;
  signalCode: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  errnoCode?: string;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/** Spawns a CLI binary via `shell: false` in an isolated temp dir with `NODE_OPTIONS` stripped and SIGTERM->SIGKILL timeout. */
export async function runSafeCliCommand(input: SafeCliExecInput): Promise<SafeCliExecResult> {
  const res: ManagedCliExecResult = await runManagedCliExec(input);
  const { stdinError: _ignored, ...publicRes } = res;
  return publicRes;
}

const EXPLICIT_UNAUTH_RE =
  /\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|not\s+authenticated|authentication\s+required|please\s+log\s*in|login\s+required|session\s+expired|no\s+active|missing\s+api\s+key|api\s+key\s+required)\b/i;
const JSON_FALSE_AUTH_TEXT_RE = /"(?:loggedIn|logged_in|authenticated|signedIn|signed_in)"\s*:\s*false\b/i;
const POSITIVE_AUTH_ALLOWLIST: ReadonlyArray<RegExp> = [
  /\blogged\s+in\b/i, /\bauthenticated\s+(?:as|via|with|using)\b/i, /^authenticated\b/im, /\bsigned\s+in\b/i,
  /\bactive\s+(?:session|account|login)\b/i, /\bauth(?:entication)?\s*:\s*(?:ok|active|valid|authenticated|logged[_ ]?in)\b/i,
  /\baccount\s*:\s*\S+/i, /\bemail\s*:\s*\S+@\S+/i,
];

export interface CliAuthProbeClassification {
  loggedIn: boolean;
  authModeHint?: string;
  isUsageOrHelp: boolean;
  explicitlyLoggedOut: boolean;
}

function inferAuthModeHint(text: string): string | undefined {
  if (/\bagent[ _-]?identity\b|\bworkload\b/i.test(text)) return 'agent_identity';
  if (/\bapi[ _-]?key\b|\bsk-[a-z0-9_-]*/i.test(text)) return 'api_key';
  if (/\bchatgpt\b|\bplus\b|\bpro\b/i.test(text)) return 'chatgpt';
  if (/\boauth\b|\bclaude\.ai\b|\bsubscription\b|\bmax\b/i.test(text)) return 'oauth';
  return undefined;
}

/** Pure strict positive-signal classifier for CLI auth probes. */
export function classifyCliAuthProbeOutput(stdout: string, stderr: string, exitOk: boolean): CliAuthProbeClassification {
  const { cleanStderr, combined, jsonSignal: j } = parseAuthProbeInput(stdout, stderr);
  if (j?.parsed) {
    const hintProp = j.authModeHint ? { authModeHint: j.authModeHint } : {};
    const stderrUsage = isCliUsageOrHelpOutput(cleanStderr);
    const explicitlyLoggedOut = j.hasExplicitFalse || EXPLICIT_UNAUTH_RE.test(combined);
    if (!exitOk || stderrUsage || explicitlyLoggedOut || !j.hasExplicitTrue) {
      return { loggedIn: false, ...hintProp, isUsageOrHelp: stderrUsage, explicitlyLoggedOut };
    }
    return { loggedIn: true, ...hintProp, isUsageOrHelp: false, explicitlyLoggedOut: false };
  }

  const isUsageOrHelp = isCliUsageOrHelpOutput(combined);
  const explicitlyLoggedOut = JSON_FALSE_AUTH_TEXT_RE.test(combined) || EXPLICIT_UNAUTH_RE.test(combined);
  if (!exitOk || !combined || isUsageOrHelp || explicitlyLoggedOut || !POSITIVE_AUTH_ALLOWLIST.some((re) => re.test(combined))) {
    return { loggedIn: false, isUsageOrHelp, explicitlyLoggedOut };
  }
  const authModeHint = inferAuthModeHint(combined);
  return { loggedIn: true, ...(authModeHint ? { authModeHint } : {}), isUsageOrHelp: false, explicitlyLoggedOut: false };
}

export function classifyClaudeAuthStatus(text: string): { parsedJson: boolean; loggedIn?: boolean; authMode?: string } {
  const j = parseJsonAuthObject(text.trim());
  if (!j.parsed) return { parsedJson: false };
  const loggedIn = j.hasExplicitFalse ? false : j.hasExplicitTrue;
  return { parsedJson: true, loggedIn, authMode: loggedIn ? j.authModeHint || 'claude_oauth' : 'none' };
}

function resolveBinarySpec(id: CliHarnessId, options?: CliHarnessOptions): string {
  const desc = HARNESS_TABLE[id];
  return options?.[desc.pathKey]?.trim() || (options?.env ?? process.env)[desc.envVar]?.trim() || (id === 'pi' ? 'pi' : desc.binaryName);
}

function buildHarnessStatus(
  id: CliHarnessId,
  overrides: Partial<CliHarnessStatus> & Pick<CliHarnessStatus, 'installed' | 'loggedIn' | 'ready' | 'statusText'>,
): CliHarnessStatus {
  const meta = HARNESS_TABLE[id];
  return {
    id, providerKind: meta.providerKind, displayName: meta.displayName, binaryName: meta.binaryName,
    binaryPath: null, authMode: 'none', loginHint: meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS], checkedAt: new Date().toISOString(), probeError: null,
    ...overrides,
  };
}

function hasNonEmptyCredentialPayload(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return typeof obj === 'string' && obj.trim().length > 0;
  if (Array.isArray(obj)) return obj.some(hasNonEmptyCredentialPayload);
  return Object.values(obj as Record<string, unknown>).some(
    (v) => (typeof v === 'string' && v.trim().length > 0) || (v && typeof v === 'object' && hasNonEmptyCredentialPayload(v)),
  );
}

function inspectAuthFileNonEmpty(filePath: string): boolean {
  try {
    const st = fsSync.statSync(filePath);
    if (!st.isFile() || st.size === 0) return false;
  } catch {
    return false;
  }
  try {
    const raw = fsSync.readFileSync(filePath, 'utf8').trim();
    if (!raw) return false;
    return filePath.endsWith('.json') ? hasNonEmptyCredentialPayload(JSON.parse(raw)) : true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EACCES' || code === 'EPERM';
  }
}

function detectCredentialFilesPresence(candidates: ReadonlyArray<string>, authMode: string): { hasAuth: boolean; authMode: string } {
  return candidates.some(inspectAuthFileNonEmpty) ? { hasAuth: true, authMode } : { hasAuth: false, authMode: 'none' };
}

function detectClaudeConfigPresence(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): { hasAuth: boolean; authMode: string } {
  const source = env ?? process.env;
  if (source.ANTHROPIC_API_KEY?.trim()) return { hasAuth: true, authMode: 'api_key' };
  const home = source.HOME?.trim() || os.homedir();
  return detectCredentialFilesPresence([path.join(home, '.claude.json'), path.join(home, '.claude', '.credentials.json'), path.join(home, '.claude', 'credentials.json')], 'claude_oauth');
}

function detectPiAuthPresence(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): { hasAuth: boolean; authMode: string } {
  const source = env ?? process.env;
  if (source.PI_API_KEY?.trim() || source.OPENAI_API_KEY?.trim() || source.ANTHROPIC_API_KEY?.trim()) return { hasAuth: true, authMode: 'api_key' };
  const piDir = resolvePiAgentDir(source);
  const home = source.HOME?.trim() || os.homedir();
  const fileRes = detectCredentialFilesPresence([path.join(piDir, 'auth.json'), path.join(piDir, 'oauth.json'), path.join(piDir, 'credentials.json'), path.join(home, '.pi', 'auth.json')], 'pi_cli');
  if (fileRes.hasAuth) return fileRes;
  const modelsPath = path.join(piDir, 'models.json');
  try {
    if (fsSync.statSync(modelsPath).isFile() && fsSync.statSync(modelsPath).size > 2) {
      const providers = (JSON.parse(fsSync.readFileSync(modelsPath, 'utf8')) as { providers?: Record<string, { apiKey?: unknown }> })?.providers;
      if (providers && Object.values(providers).some((p) => typeof p?.apiKey === 'string' && p.apiKey.trim().length > 0)) return { hasAuth: true, authMode: 'pi_cli' };
    }
  } catch { /* ignore */ }
  return { hasAuth: false, authMode: 'none' };
}

/** SECURITY: checks `~/.dsh` via `statSync` + non-empty check; never reads/logs unreadable `0o000` secret files. */
export function detectDshConfigPresence(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { dshDirExists: boolean; hasLoginState: boolean; dshDir: string } {
  const source = env ?? process.env;
  const dshDir = source.DSH_HOME?.trim() ? path.resolve(source.DSH_HOME.trim()) : path.join(source.HOME?.trim() || os.homedir(), '.dsh');
  if (source.DEEPSEEK_API_KEY?.trim()) return { dshDirExists: true, hasLoginState: true, dshDir };
  try { if (!fsSync.statSync(dshDir).isDirectory()) return { dshDirExists: false, hasLoginState: false, dshDir }; }
  catch { return { dshDirExists: false, hasLoginState: false, dshDir }; }
  const files = ['.credentials.yaml', '.credentials.yml', 'credentials.yaml', 'credentials.json', 'config.yaml', 'config.yml', 'config.json'];
  if (files.some((name) => inspectAuthFileNonEmpty(path.join(dshDir, name)))) return { dshDirExists: true, hasLoginState: true, dshDir };
  for (const dirName of ['profiles', 'llm-deepseek']) {
    try {
      const subDir = path.join(dshDir, dirName);
      if (fsSync.statSync(subDir).isDirectory() && fsSync.readdirSync(subDir).some((e) => !e.startsWith('.DS_Store') && inspectAuthFileNonEmpty(path.join(subDir, e)))) return { dshDirExists: true, hasLoginState: true, dshDir };
    } catch { /* ignore */ }
  }
  return { dshDirExists: true, hasLoginState: false, dshDir };
}

const firstLine = (res: SafeCliExecResult): string | undefined =>
  `${res.stdout}\n${res.stderr}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean);

async function probeBinaryAndVersion(
  id: 'claude' | 'dsh',
  options?: CliHarnessOptions,
): Promise<
  | { ok: false; status: CliHarnessStatus }
  | { ok: true; binaryPath: string; versionProbe: SafeCliExecResult; versionText?: string; timeoutMs: number }
> {
  const meta = HARNESS_TABLE[id];
  const binSpec = resolveBinarySpec(id, options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) {
    return { ok: false, status: buildHarnessStatus(id, { installed: false, loggedIn: false, ready: false, statusText: `${meta.missingLabel} binary not found (${binSpec}).` }) };
  }
  const timeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;
  const versionProbe = await runSafeCliCommand({ executablePath: binaryPath, args: ['--version'], timeoutMs, killGraceMs: options?.killGraceMs, env: options?.env });
  if (versionProbe.errnoCode === 'ENOENT' || versionProbe.errnoCode === 'EACCES') {
    const msg = `${meta.missingLabel} binary not executable (${binSpec}).`;
    return { ok: false, status: buildHarnessStatus(id, { installed: false, loggedIn: false, ready: false, statusText: msg, probeError: msg }) };
  }
  return { ok: true, binaryPath, versionProbe, versionText: firstLine(versionProbe), timeoutMs };
}

async function probeClaudeCli(options?: CliHarnessOptions): Promise<CliHarnessStatus> {
  const probed = await probeBinaryAndVersion('claude', options);
  if (!probed.ok) return probed.status;
  const { binaryPath, versionText, timeoutMs } = probed;
  const verProp = versionText ? { versionText } : {};
  const auth = await runSafeCliCommand({ executablePath: binaryPath, args: ['auth', 'status'], timeoutMs, killGraceMs: options?.killGraceMs, env: options?.env });
  const authCombined = `${auth.stdout}\n${auth.stderr}`.trim();
  const jsonAuth = classifyClaudeAuthStatus(auth.stdout.trim() || authCombined);
  const probeClass = classifyCliAuthProbeOutput(auth.stdout, auth.stderr, auth.ok);

  const clearFail = (m: string) =>
    buildHarnessStatus('claude', { installed: true, loggedIn: false, ready: false, binaryPath, ...verProp, statusText: m, probeError: m });
  if (jsonAuth.parsedJson && jsonAuth.loggedIn === false) return clearFail('Claude Code CLI installed, but no active login session was detected.');
  if (probeClass.explicitlyLoggedOut) return clearFail(authCombined || 'Claude Code CLI installed, but not logged in.');
  if (auth.ok && probeClass.isUsageOrHelp) return clearFail('Claude Code CLI installed, but auth status returned help output instead of an active session.');

  if (!auth.ok && isCliArgError(authCombined)) {
    const cfg = detectClaudeConfigPresence(options?.env);
    const statusText = cfg.hasAuth
      ? versionText ? `Claude Code CLI ready (${versionText}).` : 'Claude Code CLI ready.'
      : 'Claude Code CLI installed, but no active login session or credentials were detected.';
    return buildHarnessStatus('claude', { installed: true, loggedIn: cfg.hasAuth, ready: cfg.hasAuth, binaryPath, authMode: cfg.authMode, ...verProp, statusText, probeError: cfg.hasAuth ? null : statusText });
  }

  if (probeClass.loggedIn) {
    const authMode = jsonAuth.parsedJson && jsonAuth.authMode && jsonAuth.authMode !== 'none'
      ? jsonAuth.authMode
      : probeClass.authModeHint === 'api_key' || /api[ _-]?key/i.test(authCombined) ? 'api_key'
      : /oauth|claude\.ai|subscription|max|pro/i.test(authCombined) ? 'claude_oauth'
      : probeClass.authModeHint ?? 'claude_cli';
    return buildHarnessStatus('claude', {
      installed: true, loggedIn: true, ready: true, binaryPath, authMode, ...verProp,
      statusText: versionText ? `Claude Code CLI ready (${versionText}).` : authCombined || 'Claude Code CLI ready.',
    });
  }
  return clearFail(authCombined || 'Claude Code CLI installed, but no active login session found.');
}

// Internal per-status record of the same-round real `pi` CLI login probe verdict (hq#18 R5 P1).
const piHttpModeVisionVerdict = new WeakMap<CliHarnessStatus, boolean>();

async function probePiCliLoginEvidence(binaryPath: string, options?: CliHarnessOptions) {
  const ver = await runSafeCliCommand({
    executablePath: binaryPath, args: ['--version'],
    timeoutMs: options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS,
    killGraceMs: options?.killGraceMs, env: options?.env,
  });
  const combined = `${ver.stdout}\n${ver.stderr}`.trim();
  const piAuth = detectPiAuthPresence(options?.env);
  return {
    executableOk: ver.errnoCode !== 'ENOENT' && ver.errnoCode !== 'EACCES',
    errnoCode: ver.errnoCode,
    explicitlyUnauthenticated: !ver.ok || EXPLICIT_UNAUTH_RE.test(combined),
    combined, hasAuth: piAuth.hasAuth, authMode: piAuth.authMode,
  };
}

async function probeLocalDeployCli(options?: CliHarnessOptions): Promise<CliHarnessStatus> {
  const binSpec = resolveBinarySpec('pi', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  const autoConfig = readLocalDeployAutoConfig(options?.env);
  const explicitBaseUrl = normalizeLocalBaseUrl(options?.localBaseUrl);
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;

  let httpProbe = options?.precomputedLocalDeploy ?? null;
  if (!httpProbe && (explicitBaseUrl || autoConfig.baseUrl || options?.localFetchFn)) {
    httpProbe = await resolveAndProbeLocalDeploy({
      env: options?.env, overrideBaseUrl: explicitBaseUrl, apiKey: options?.localApiKey,
      timeoutMs: Math.min(probeTimeoutMs, 1_500), fetchFn: options?.localFetchFn,
    });
  }

  if (httpProbe?.healthy) {
    const status = buildHarnessStatus('pi', {
      installed: true, loggedIn: true, ready: true, binaryPath,
      authMode: httpProbe.probeKind === 'health_endpoint' ? 'local_health' : 'local_openai',
      statusText: `${httpProbe.serviceName || 'Local Service'} ready (${httpProbe.baseUrl}).`,
      baseUrl: httpProbe.baseUrl, availableModels: httpProbe.availableModels,
      hasApiKey: Boolean(options?.localApiKey?.trim()),
    });
    if (binaryPath) {
      const ev = await probePiCliLoginEvidence(binaryPath, options);
      piHttpModeVisionVerdict.set(status, ev.executableOk && !ev.explicitlyUnauthenticated && ev.hasAuth);
    }
    return status;
  }

  const baseUrl = httpProbe?.baseUrl ?? autoConfig.baseUrl;
  const availableModels = httpProbe?.availableModels ?? autoConfig.configuredModels;
  if (!binaryPath) {
    const effectiveBase = baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL;
    return buildHarnessStatus('pi', {
      installed: Boolean(explicitBaseUrl || autoConfig.found), loggedIn: false, ready: false,
      statusText: httpProbe?.statusText || `Local deployment service not reachable (${effectiveBase}).`,
      baseUrl: effectiveBase, availableModels, hasApiKey: Boolean(options?.localApiKey?.trim()), probeError: httpProbe?.error ?? null,
    });
  }

  const ev = await probePiCliLoginEvidence(binaryPath, options);
  if (ev.errnoCode === 'ENOENT' || ev.errnoCode === 'EACCES') {
    const msg = 'Local deployment CLI binary not executable.';
    return buildHarnessStatus('pi', { installed: false, loggedIn: false, ready: false, statusText: msg, baseUrl, availableModels, probeError: msg });
  }
  const versionText = ev.combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  const verProp = versionText ? { versionText } : {};
  if (ev.explicitlyUnauthenticated || !ev.hasAuth) {
    const statusText =
      httpProbe?.error ||
      (ev.explicitlyUnauthenticated && ev.combined ? ev.combined : null) ||
      'Local deployment runtime installed, but neither a live HTTP endpoint nor ~/.pi/agent auth credentials were detected.';
    return buildHarnessStatus('pi', { installed: true, loggedIn: false, ready: false, binaryPath, ...verProp, statusText, baseUrl, availableModels, probeError: httpProbe?.error ?? statusText });
  }
  return buildHarnessStatus('pi', {
    installed: true, loggedIn: true, ready: true, binaryPath, authMode: ev.authMode, ...verProp,
    statusText: autoConfig.serviceName ? `${autoConfig.serviceName} local runtime ready.` : 'Local deployment runtime ready.',
    baseUrl, availableModels,
  });
}

async function probeDshCli(options?: CliHarnessOptions): Promise<CliHarnessStatus> {
  const probed = await probeBinaryAndVersion('dsh', options);
  if (!probed.ok) return probed.status;
  const { binaryPath, versionProbe: ver, versionText, timeoutMs } = probed;
  const dshConfig = detectDshConfigPresence(options?.env);
  const verProp = versionText ? { versionText } : {};
  const help = await runSafeCliCommand({ executablePath: binaryPath, args: ['--help'], timeoutMs, killGraceMs: options?.killGraceMs, env: options?.env });
  const combined = `${ver.stdout}\n${ver.stderr}\n${help.stdout}\n${help.stderr}`.trim();
  if ((!ver.ok && !help.ok) || (!help.ok && combined.length > 0) || EXPLICIT_UNAUTH_RE.test(combined)) {
    const statusText = `${help.stdout}\n${help.stderr}`.trim() || 'DeepSeek Harness installed, but no active login session detected.';
    return buildHarnessStatus('dsh', { installed: true, loggedIn: false, ready: false, binaryPath, ...verProp, statusText, probeError: statusText });
  }
  // Never classify `--help` exit 0 alone as ready; require ~/.dsh state or DEEPSEEK_API_KEY.
  const loggedIn = dshConfig.hasLoginState;
  const statusText = loggedIn
    ? versionText ? `DeepSeek Harness ready (${versionText} · ~/.dsh session detected).` : 'DeepSeek Harness ready (~/.dsh session detected).'
    : 'DeepSeek Harness installed, but no ~/.dsh login session or API key was detected.';
  return buildHarnessStatus('dsh', { installed: true, loggedIn, ready: loggedIn, binaryPath, authMode: loggedIn ? 'dsh_session' : 'none', ...verProp, statusText, probeError: loggedIn ? null : statusText });
}

export async function detectCliHarness(
  id: CliHarnessId,
  options?: CliHarnessOptions & { precomputedAgyStatus?: AntigravityAcpStatus; precomputedCodexStatus?: CodexCliStatus },
): Promise<CliHarnessStatus> {
  if (id === 'codex') {
    const s = options?.precomputedCodexStatus ?? (await getCodexCliStatus({ codexPath: options?.codexPath, scratchDir: options?.scratchDir, statusTimeoutMs: options?.probeTimeoutMs, env: options?.env as NodeJS.ProcessEnv | undefined }));
    const ready = Boolean(s.installed && s.loggedIn);
    return buildHarnessStatus('codex', {
      installed: s.installed, loggedIn: s.loggedIn, ready, authMode: s.authMode,
      binaryPath: s.binaryPath !== undefined ? s.binaryPath : s.installed ? resolveExecutableInPath(resolveBinarySpec('codex', options), options?.env) : null,
      ...(s.versionText ? { versionText: s.versionText } : {}),
      statusText: s.statusText, loginHint: s.loginHint || HARNESS_TABLE.codex.loginHint, probeError: s.installed && !ready ? s.statusText : null,
    });
  }
  if (id === 'agy') {
    const s = options?.precomputedAgyStatus ?? (await getAntigravityAcpStatus({ agyPath: options?.agyPath, scratchDir: options?.scratchDir, statusTimeoutMs: options?.probeTimeoutMs, env: options?.env as NodeJS.ProcessEnv | undefined }));
    const loggedIn = Boolean(s.installed && s.acpSupported && s.loggedIn && (s.authMode ?? 'none') !== 'none');
    return buildHarnessStatus('agy', {
      installed: s.installed, loggedIn, ready: loggedIn, authMode: loggedIn ? (s.authMode ?? 'none') : 'none',
      binaryPath: s.binaryPath !== undefined ? s.binaryPath : s.installed ? resolveExecutableInPath(resolveBinarySpec('agy', options), options?.env) : null,
      ...(s.versionText ? { versionText: s.versionText } : {}),
      statusText: s.statusText, loginHint: s.loginHint || HARNESS_TABLE.agy.loginHint, probeError: s.installed && !loggedIn ? s.statusText : null,
    });
  }
  if (id === 'pi') return probeLocalDeployCli(options);
  if (id === 'claude') return probeClaudeCli(options);
  return probeDshCli(options);
}

export async function detectAllCliHarnesses(
  options?: CliHarnessOptions & { precomputedAgyStatus?: AntigravityAcpStatus; precomputedCodexStatus?: CodexCliStatus },
): Promise<CliHarnessStatus[]> {
  return Promise.all(ALL_CLI_HARNESS_IDS.map((id) => detectCliHarness(id, options)));
}

export function selectPreferredReadyHarness(harnesses: ReadonlyArray<CliHarnessStatus>, preferred?: string | null): CliHarnessStatus | null {
  const readyList = harnesses.filter((h) => h.installed && h.loggedIn && h.ready);
  if (!readyList.length) return null;
  const pref = normalizeHarnessId(preferred);
  if (pref) {
    const exact = readyList.find((h) => h.id === pref);
    if (exact) return exact;
  }
  for (const id of ALL_CLI_HARNESS_IDS) {
    const hit = readyList.find((h) => h.id === id);
    if (hit) return hit;
  }
  return readyList[0] ?? null;
}

export interface GenericCliAgentTurnInput {
  systemInstruction: string;
  userPrompt: string;
  modelId?: string;
  cwd?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface GenericCliAgentTurnResult {
  replyText: string;
}

function normalizeCliRequestedModel(modelId?: string | null): string {
  const clean = (modelId ?? '').trim();
  return !clean || /^(?:default|auto|(?:agy|codex|pi|claude|dsh|local)-default)$/i.test(clean) ? '' : clean;
}

function isUnsupportedModelFailure(detail: string): boolean {
  return /model|unknown option|unrecognized|not supported|not found|invalid|unavailable/i.test(detail);
}

function buildCliTextArgs(id: CliHarnessId, cleanModel: string, opts?: { omitOutputFormat?: boolean; imagePaths?: string[]; promptArg?: string }): string[] {
  const m = cleanModel ? ['--model', cleanModel] : [];
  if (id === 'claude') return ['-p', ...(opts?.omitOutputFormat ? [] : ['--output-format', 'text']), ...m];
  if (id === 'pi') return opts?.imagePaths ? ['-p', '--no-session', '--no-tools', ...m, ...opts.imagePaths.map((p) => `@${p}`), opts.promptArg ?? ''] : ['-p', ...m];
  if (id === 'dsh') return ['--profile', 'headless', ...m, '-'];
  return [];
}

/** Extracts final assistant text from `dsh --profile headless` stdout (plain text or NDJSON event streams). */
export function parseDshHeadlessOutput(rawStdout: string): string {
  const trimmed = (rawStdout ?? '').trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const events: Array<Record<string, unknown>> = [];
  let isStream = false;
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) return trimmed;
    try {
      const obj = JSON.parse(line) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return trimmed;
      const rec = obj as Record<string, unknown>;
      if (typeof rec.type === 'string' || typeof rec.event === 'string' || typeof rec.role === 'string') isStream = true;
      events.push(rec);
    } catch {
      return trimmed;
    }
  }
  if (!isStream || !events.length) return trimmed;
  let finalText = '';
  const deltas: string[] = [];
  for (const ev of events) {
    const kind = String(ev.type ?? ev.event ?? '').toLowerCase();
    const txt =
      typeof ev.text === 'string' ? ev.text
      : typeof ev.delta === 'string' ? ev.delta
      : typeof ev.content === 'string' ? ev.content
      : typeof ev.output === 'string' ? ev.output
      : typeof ev.result === 'string' ? ev.result
      : ev.message && typeof ev.message === 'object' && typeof (ev.message as Record<string, unknown>).content === 'string'
        ? ((ev.message as Record<string, unknown>).content as string) : '';
    if (!txt) continue;
    if (/final|result|done|complete/.test(kind) || kind === 'assistant_message' || ev.role === 'assistant') finalText = txt;
    else if (/delta|chunk|text/.test(kind)) deltas.push(txt);
  }
  return (finalText || deltas.join('') || trimmed).trim();
}

async function executeCliPromptWithRetry(params: {
  id: CliHarnessId;
  label: string;
  options: CliHarnessOptions;
  modelId: string | undefined;
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  exactModelRequired?: boolean;
  imagePaths?: string[];
  passPromptAsArg?: boolean;
}): Promise<{ text: string; requestedModel: string | null; effectiveModel: string; downgraded: boolean; downgradeReason: string | null }> {
  const { id, label, options, signal, timeoutMs } = params;
  const meta = HARNESS_TABLE[id];
  if (signal?.aborted) throw makeAbortError(`${label} aborted.`);
  const binSpec = resolveBinarySpec(id, options);
  const binaryPath = resolveExecutableInPath(binSpec, options.env);
  if (!binaryPath) throw new Error(`${meta.missingLabel} binary not found (${binSpec}).`);

  const requestedModel = params.modelId?.trim() || null;
  const cleanModel = normalizeCliRequestedModel(params.modelId);
  const invokeOnce = async (modelArg: string, omitOutputFormat = false) => {
    const res = await runSafeCliCommand({
      executablePath: binaryPath,
      args: buildCliTextArgs(id, modelArg, { omitOutputFormat, imagePaths: params.imagePaths, promptArg: params.passPromptAsArg ? params.prompt : undefined }),
      ...(params.passPromptAsArg ? {} : { stdinText: params.prompt }),
      timeoutMs,
      killGraceMs: options.killGraceMs,
      signal,
      env: options.env,
    });
    if (res.aborted || signal?.aborted) throw makeAbortError(`${label} aborted.`);
    if (res.timedOut) throw new Error(`${label} timed out after ${timeoutMs}ms.`);
    if (!res.ok) throw new Error(`${label.replace(' execution', '').replace(' turn', '')} exited with code ${String(res.code)}: ${`${res.stderr}\n${res.stdout}`.trim().slice(-600)}`);
    return id === 'dsh' ? parseDshHeadlessOutput(res.stdout) : res.stdout.trim();
  };

  try {
    return { text: await invokeOnce(cleanModel), requestedModel, effectiveModel: cleanModel || 'default', downgraded: false, downgradeReason: null };
  } catch (err) {
    if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (cleanModel && isUnsupportedModelFailure(msg)) {
      if (params.exactModelRequired) {
        throw Object.assign(new Error(`Requested model "${cleanModel}" is unsupported by ${meta.displayName}: ${msg}`), { code: 'MODEL_NOT_FOUND' });
      }
      return {
        text: await invokeOnce(''),
        requestedModel,
        effectiveModel: 'default',
        downgraded: true,
        downgradeReason: `Requested model "${cleanModel}" is unsupported; fell back to ${meta.displayName} default.`,
      };
    }
    if (id === 'claude' && /output-format|unknown option/i.test(msg)) {
      return { text: await invokeOnce(cleanModel, true), requestedModel, effectiveModel: cleanModel || 'default', downgraded: false, downgradeReason: null };
    }
    throw err;
  }
}

export class GenericCliHarnessAdapter {
  public readonly harnessId: CliHarnessId;
  public readonly providerKind: CliHarnessProviderKind;
  private readonly options: CliHarnessOptions;

  constructor(
    harnessOrOptions: CliHarnessId | CliHarnessProviderKind | (CliHarnessOptions & { harness: CliHarnessId | CliHarnessProviderKind }),
    maybeOptions?: CliHarnessOptions,
  ) {
    const raw = typeof harnessOrOptions === 'object' && harnessOrOptions !== null ? harnessOrOptions.harness : harnessOrOptions;
    const resolved = normalizeHarnessId(raw);
    if (!resolved) throw new Error(`Unsupported CLI harness identifier "${String(raw)}".`);
    this.harnessId = resolved;
    this.providerKind = HARNESS_TABLE[resolved].providerKind;
    if (typeof harnessOrOptions === 'object' && harnessOrOptions !== null) {
      const { harness: _h, ...rest } = harnessOrOptions;
      this.options = rest;
    } else {
      this.options = maybeOptions ?? {};
    }
  }

  async getStatus(): Promise<CliHarnessStatus> {
    return detectCliHarness(this.harnessId, this.options);
  }

  private delegateOpts() {
    return { scratchDir: this.options.scratchDir, execTimeoutMs: this.options.execTimeoutMs, statusTimeoutMs: this.options.probeTimeoutMs, env: this.options.env as NodeJS.ProcessEnv | undefined };
  }

  private delegateAgy() {
    return new AntigravityAcpProviderAdapter({ agyPath: this.options.agyPath, ...this.delegateOpts() });
  }

  private delegateCodex() {
    return new CodexCliProviderAdapter({ codexPath: this.options.codexPath, ...this.delegateOpts() });
  }

  private executePromptSubprocessDetailed(modelId: string | undefined, fullPrompt: string, signal?: AbortSignal, exactModelRequired = false) {
    return executeCliPromptWithRetry({
      id: this.harnessId,
      label: `${HARNESS_TABLE[this.harnessId].displayName} execution`,
      options: this.options,
      modelId,
      prompt: fullPrompt,
      timeoutMs: this.options.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS,
      signal,
      exactModelRequired,
    });
  }

  async runAgentTurn(input: GenericCliAgentTurnInput): Promise<GenericCliAgentTurnResult> {
    if (this.harnessId === 'agy') return { replyText: (await this.delegateAgy().runAgentTurn(input)).replyText };
    if (this.harnessId === 'codex') return { replyText: (await this.delegateCodex().runAgentTurn(input)).replyText };
    const fullPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()].filter(Boolean).join('\n\n---\n\n');
    const replyText = (await this.executePromptSubprocessDetailed(input.modelId, fullPrompt, input.signal)).text;
    if (replyText) input.onTextDelta?.(replyText);
    return { replyText };
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T> & { signal?: AbortSignal },
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const meta = HARNESS_TABLE[this.harnessId];
    assertTextOnlyStructuredInput(meta.displayName, CLI_ELIGIBLE_SLOTS, input);
    const signal = opts?.signal ?? input.signal;
    if (this.harnessId === 'agy') return this.delegateAgy().generateStructured(modelId, input, { signal });
    if (this.harnessId === 'codex') return this.delegateCodex().generateStructured(modelId, input, { signal });
    const fullPrompt = [
      input.systemInstruction.trim(),
      input.userPrompt.trim(),
      `Return ONLY a single valid JSON object matching schema "${input.schemaName}" (do not include commentary outside the JSON):`,
      JSON.stringify(zodToStrictJsonSchema(input.outputSchema)),
    ].filter(Boolean).join('\n\n');
    const rawOutput = (await this.executePromptSubprocessDetailed(modelId, fullPrompt, signal)).text;
    return input.outputSchema.parse(extractJsonPayload(rawOutput));
  }

  async testConnection(opts?: {
    modelId?: string | null;
    slot?: TaskModelSlot;
    baseUrl?: string | null;
    apiKey?: string | null;
    timeoutSec?: number | null;
    timeoutMs?: number | null;
    exactModelRequired?: boolean;
  }): Promise<TestProviderResponse> {
    const meta = HARNESS_TABLE[this.harnessId];
    const base = initTestProbe(opts?.modelId, 'cli_text', [...meta.defaultModels]);
    const { requestedModel } = base;

    if (opts?.slot && !CLI_ELIGIBLE_SLOTS.includes(opts.slot)) {
      return buildTestResponse({
        ...base, ok: false, errorKind: 'unknown', serviceReachable: false, effectiveModel: null,
        message: `${meta.displayName} only supports text slots (${CLI_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini, an OpenAI-compatible endpoint, or local deterministic embedding.`,
      });
    }
    if (this.harnessId === 'agy') return this.delegateAgy().testConnection(opts);
    if (this.harnessId === 'codex') return this.delegateCodex().testConnection(opts);

    if (this.harnessId === 'pi') {
      const rawBase = typeof opts?.baseUrl === 'string' ? opts.baseUrl.trim() : typeof this.options.localBaseUrl === 'string' ? this.options.localBaseUrl.trim() : '';
      const piCap: TestProviderResponse['capability'] = opts?.slot === 'embedding' ? 'embedding' : 'chat';
      if (rawBase && !normalizeOrigin(rawBase)) {
        return buildTestResponse({ ...base, ok: false, capability: piCap, errorKind: 'invalid_url', serviceReachable: false, effectiveModel: null, catalogModels: [], detectedModels: [], message: 'Invalid Base URL (expected http:// or https://, e.g. http://127.0.0.1:8000/v1).' });
      }
      const explicitBase = normalizeLocalBaseUrl(rawBase || null);
      const autoConfig = readLocalDeployAutoConfig(this.options.env);
      const timeoutSec = normalizeLocalTimeoutSec(opts?.timeoutSec, DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC);
      const timeoutMs = typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : opts?.timeoutSec != null ? timeoutSec * 1000 : (this.options.probeTimeoutMs ?? timeoutSec * 1000);
      const apiKey = opts?.apiKey !== undefined ? opts.apiKey : this.options.localApiKey;
      const runOpenAiCheck = async (url: string, detected: string[], fallbackModel: string | null) => {
        const openai = new OpenAICompatibleProviderAdapter({ baseUrl: url, apiKey, timeoutMs, fetchFn: this.options.localFetchFn });
        const target = (requestedModel && requestedModel !== 'default' ? requestedModel : null) || detected[0] || fallbackModel || meta.defaultModels[0] || 'default';
        const res = await openai.testConnection({ modelId: target, slot: opts?.slot, exactModelRequired: opts?.exactModelRequired });
        const merged = [...new Set([...(res.catalogModels ?? []), ...detected])].slice(0, 20);
        return { ...res, requestedModel, timeoutSec, catalogModels: merged, ...(merged.length > 0 ? { detectedModels: merged } : {}) };
      };

      const targetUrl = explicitBase ?? autoConfig.baseUrl ?? (this.options.piPath ? null : DEFAULT_LOCAL_DEPLOY_BASE_URL);
      if (targetUrl) {
        const probe = await probeLocalDeployEndpoint({ baseUrl: targetUrl, apiKey, configuredModels: targetUrl === autoConfig.baseUrl ? autoConfig.configuredModels : [], timeoutMs, fetchFn: this.options.localFetchFn });
        if (probe.ok) return runOpenAiCheck(targetUrl, probe.detectedModels, autoConfig.defaultModel);
        if (explicitBase || !this.options.piPath) {
          return buildTestResponse({
            ...base, ok: false, latencyMs: probe.latencyMs, capability: piCap, message: probe.statusText,
            errorKind: probe.errorKind ?? 'network_unreachable', serviceReachable: probe.reachable,
            effectiveModel: null, catalogModels: probe.detectedModels, httpStatus: probe.httpStatus, timeoutSec: probe.timeoutSec ?? timeoutSec,
          });
        }
      } else if (this.options.localFetchFn) {
        const resolved = await resolveAndProbeLocalDeploy({ env: this.options.env, apiKey, timeoutMs, fetchFn: this.options.localFetchFn });
        if (resolved.healthy && resolved.baseUrl) return runOpenAiCheck(resolved.baseUrl, resolved.availableModels, resolved.defaultModel);
      }
    }

    const status = await this.getStatus();
    const knownModels = status.availableModels?.length ? [...status.availableModels] : [...meta.defaultModels];
    if (!status.installed) {
      return buildTestResponse({ ...base, ok: false, message: status.statusText, errorKind: 'network_unreachable', serviceReachable: false, effectiveModel: null, catalogModels: [], detectedModels: [] });
    }
    if (!status.ready) {
      return buildTestResponse({ ...base, ok: false, message: `${status.statusText} (${status.loginHint})`, error: status.statusText, errorKind: 'cli_not_logged_in', serviceReachable: true, effectiveModel: null, catalogModels: knownModels });
    }
    try {
      const out = await this.executePromptSubprocessDetailed(requestedModel ?? undefined, 'Connectivity probe. Reply with OK.', undefined, Boolean(opts?.exactModelRequired));
      return buildTestResponse({
        ...base, ok: true, serviceReachable: true, inferenceVerified: true, effectiveModel: out.effectiveModel, downgradeReason: out.downgradeReason, catalogModels: knownModels,
        message: `${meta.displayName} ready (${status.authMode}, ${out.effectiveModel}): ${status.statusText}`,
      });
    } catch (err) {
      const rawMessage = scrubSecretFromMessage(err instanceof Error ? err.message : String(err), opts?.apiKey);
      const errorKind = classifyProviderErrorKind(rawMessage, {
        code: (err as { code?: string } | null)?.code,
        isUnsupportedModel: isUnsupportedModelFailure(rawMessage),
        authPattern: EXPLICIT_UNAUTH_RE,
      });
      return buildTestResponse({
        ...base, ok: false, message: `${meta.displayName} verification failed: ${rawMessage}`, error: rawMessage, errorKind,
        serviceReachable: true, modelInCatalog: errorKind === 'model_not_found' ? false : null, effectiveModel: null, downgradeReason: null, catalogModels: knownModels,
      });
    }
  }
}

export interface VisionCliHarnessInfo {
  id: CliHarnessId;
  providerKind: CliHarnessProviderKind;
  displayName: string;
  binaryPath: string | null;
  installed: boolean;
  loggedIn: boolean;
  ready: boolean;
  protocol: VisionCliProtocol;
  statusText: string;
}

export async function detectVisionCliHarnesses(
  options?: CliHarnessOptions & { precomputedAgyStatus?: AntigravityAcpStatus; precomputedCodexStatus?: CodexCliStatus },
): Promise<VisionCliHarnessInfo[]> {
  return visionHarnessesFromStatuses(await detectAllCliHarnesses(options), options?.env);
}

function piHasCliImageCapability(status: CliHarnessStatus, env?: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  if (!status.binaryPath) return false;
  const authMode = (status.authMode ?? '').trim().toLowerCase();
  if (authMode !== 'local_openai' && authMode !== 'local_health') return true;
  const recorded = piHttpModeVisionVerdict.get(status);
  return recorded !== undefined ? recorded : detectPiAuthPresence(env).hasAuth;
}

/** Projects already-probed CLI statuses onto the vision harness list without re-probing. */
export function visionHarnessesFromStatuses(
  all: ReadonlyArray<CliHarnessStatus>,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): VisionCliHarnessInfo[] {
  const byId = new Map<CliHarnessId, CliHarnessStatus>(all.map((h) => [h.id, h]));
  return VISION_CLI_HARNESS_PRIORITY.flatMap((id) => {
    const status = byId.get(id);
    if (!status) return [];
    const visionCapable = status.id !== 'pi' || piHasCliImageCapability(status, env);
    return [{
      id: status.id,
      providerKind: status.providerKind,
      displayName: status.displayName,
      binaryPath: status.binaryPath,
      installed: status.installed && visionCapable,
      loggedIn: status.loggedIn,
      ready: status.ready && visionCapable,
      protocol: HARNESS_TABLE[status.id].visionProtocol,
      statusText: visionCapable
        ? status.statusText
        : status.binaryPath
          ? 'Pi CLI executable failed the real CLI login probe (process failure, expired session, or no verified `pi` CLI login): it cannot receive images (vision needs a logged-in `pi` executable).'
          : 'Pi CLI binary not found: the configured local model is HTTP-only and cannot receive images (vision needs the `pi` executable).',
    }];
  });
}

export interface DshAcpTurnInput {
  systemInstruction: string;
  userPrompt: string;
  modelId?: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface DshAcpTurnResult {
  replyText: string;
  stopReason: string;
  sessionId: string;
}

/** Runs a single turn over `dsh --profile acp` JSON-RPC stdio reusing `~/.dsh` login state. */
export async function runDshAcpTurn(input: DshAcpTurnInput, options?: CliHarnessOptions): Promise<DshAcpTurnResult> {
  if (input.signal?.aborted) throw makeAbortError('DeepSeek Harness ACP turn aborted.');
  const binSpec = resolveBinarySpec('dsh', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) throw new Error(`DeepSeek Harness binary not found (${binSpec}).`);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-dsh-acp-'));
  const timeoutMs = input.timeoutMs ?? options?.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const acc = createAcpTextAccumulator(input.onTextDelta);
  const session = new AcpStdioSession(
    binaryPath, ['--profile', 'acp'], tempDir, buildIsolatedChildEnv(tempDir, options?.env),
    (method, params) => acc.handleUpdate(method, params),
    { label: 'DeepSeek Harness ACP', killGraceMs: options?.killGraceMs ?? CLI_KILL_GRACE_MS },
  );

  try {
    await session.request('initialize', { protocolVersion: 1, clientInfo: { name: 'fieldnotes-studio', version: '1.0.0' }, clientCapabilities: {} }, Math.min(15_000, timeoutMs), input.signal);
    const cleanModel = normalizeCliRequestedModel(input.modelId);
    const newSessionRes = (await session.request('session/new', { cwd: input.cwd || tempDir, mcpServers: [], ...(cleanModel ? { model: cleanModel } : {}) }, Math.min(20_000, timeoutMs), input.signal)) as Record<string, unknown> | undefined;
    const sessionId = typeof newSessionRes?.sessionId === 'string' ? newSessionRes.sessionId : 'dsh-acp-session-1';
    const prompt = [input.systemInstruction.trim(), input.userPrompt.trim()].filter(Boolean).join('\n\n---\n\n');
    const promptRes = (await session.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, timeoutMs, input.signal)) as Record<string, unknown> | undefined;
    const resultText = typeof promptRes?.text === 'string' && promptRes.text.trim() ? promptRes.text : extractAcpTextBlock(promptRes?.message) || acc.getText();
    return {
      replyText: resultText.trim() || acc.getText().trim(),
      stopReason: typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : 'end_turn',
      sessionId,
    };
  } finally {
    await session.closeAndWait();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface DshVisionTurnInput {
  systemInstruction: string;
  userPrompt: string;
  imagePaths: string[];
  modelId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}
export interface PiVisionTurnInput extends DshVisionTurnInput {}
export interface ClaudeVisionTurnInput extends DshVisionTurnInput {}

async function runCliVisionTurn(id: 'dsh' | 'pi' | 'claude', input: DshVisionTurnInput, options?: CliHarnessOptions): Promise<{ replyText: string }> {
  const meta = HARNESS_TABLE[id];
  if (!input.imagePaths?.length) throw new Error(`${meta.displayName} vision turn requires at least one image path.`);
  const imageRefLines = input.imagePaths.map((p, idx) => `${idx + 1}. ${p}`).join('\n');
  const prompt = (
    id === 'pi'
      ? [input.systemInstruction.trim(), input.userPrompt.trim()]
      : [input.systemInstruction.trim(), `Inspect the following attached local page PNG image file(s):\n${imageRefLines}`, input.userPrompt.trim()]
  ).filter(Boolean).join('\n\n---\n\n');
  const out = await executeCliPromptWithRetry({
    id, label: `${meta.displayName} vision turn`, options: options ?? {}, modelId: input.modelId, prompt,
    timeoutMs: input.timeoutMs ?? options?.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS, signal: input.signal,
    imagePaths: id === 'pi' ? input.imagePaths : undefined, passPromptAsArg: id === 'pi',
  });
  return { replyText: out.text };
}

export const runDshVisionTurn = (input: DshVisionTurnInput, options?: CliHarnessOptions) => runCliVisionTurn('dsh', input, options);
export const runPiVisionTurn = (input: PiVisionTurnInput, options?: CliHarnessOptions) => runCliVisionTurn('pi', input, options);
export const runClaudeVisionTurn = (input: ClaudeVisionTurnInput, options?: CliHarnessOptions) => runCliVisionTurn('claude', input, options);
