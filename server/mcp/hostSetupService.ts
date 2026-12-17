import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  applyEnrichedPathToEnv,
  resolveCliBinaryPath,
  resolveCliSpawnTarget,
  UnsafeWindowsBatchArgumentError,
} from '../providers/cliExecutableResolver';
import { classifyCliAuthProbeOutput } from '../providers/cliHarnessRegistry';
import type {
  ModelOnboardingStatus,
  ProviderProfileDTO,
} from '../../src/domain/apiTypes';
import type { ManageableModelRouter } from '../providers/modelRouter';
import { resolvePackageAssetPathFrom } from '../runtimePaths';
import {
  mergeMcpJsonConfigFile,
  parseJsoncObjectOrThrow,
  upsertValidatedCodexTomlFile,
  writeFileAtomic,
} from './configFileParser';
import {
  buildPluginInstallGuide,
  type HostAgentLiveState,
  type HostLoginRequest,
  type HostLoginResponse,
  type HostLoginSessionSnapshot,
  type HostMatchedProfileSummary,
  type HostPluginConfigSpec,
  type HostSetupResponse,
  type HostsStatusResponse,
  type SupportedPluginHostId,
} from './hostConfigs';
import { createMcpFrameParser, encodeMcpFrame } from './mcpStdioFraming';

export const SUPPORTED_PLUGIN_HOSTS: ReadonlyArray<SupportedPluginHostId> = [
  'codex',
  'antigravity',
  'claude_code',
  'cindy',
  'cursor',
  'deepseek_harness',
];

const NPM_INSTALLABLE_PACKAGES: Partial<Record<SupportedPluginHostId, string>> = {
  codex: '@openai/codex',
  claude_code: '@anthropic-ai/claude-code',
};

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>)\]]+/gi;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

export interface ParsedCliAuthOutput {
  cleanText: string;
  authUrl: string | null;
  userCode: string | null;
  acceptsCodeInput: boolean;
}

/**
 * Pure parser that strips terminal ANSI sequences and extracts official HTTPS
 * login URLs and device verification codes printed by `codex login`, `agy`, or `claude`.
 */
export function parseCliAuthOutput(rawOutput: string): ParsedCliAuthOutput {
  const cleanText = rawOutput.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '').trim();
  const urls = Array.from(cleanText.matchAll(HTTPS_URL_RE), (m) =>
    m[0].replace(/[.,;]+$/, ''),
  );

  // Prefer auth/login URLs over generic docs links if multiple URLs appear
  const preferredUrl =
    urls.find((u) =>
      /auth|login|oauth|authorize|device|console\.anthropic|claude\.ai|openai\.com|google\.com/i.test(
        u,
      ),
    ) ??
    urls[0] ??
    null;

  const codeMatch = DEVICE_CODE_RE.exec(cleanText);
  const userCode = codeMatch ? codeMatch[1]! : null;
  const acceptsCodeInput =
    /paste.*code|enter.*code|authorization code|输入.*授权码|粘贴.*code/i.test(
      cleanText,
    );

  return {
    cleanText,
    authUrl: preferredUrl,
    userCode,
    acceptsCodeInput,
  };
}

export interface ExecResult {
  ok: boolean;
  code: number | null;
  errnoCode?: string;
  stdout: string;
  stderr: string;
}

export type ExecFileRunner = (
  bin: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv; stdinText?: string },
) => Promise<ExecResult>;

function defaultExecFileRunner(
  bin: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv; stdinText?: string },
): Promise<ExecResult> {
  let command = bin;
  let finalArgs = args;
  let mergedEnv = options.env;

  try {
    const spawnTarget = resolveCliSpawnTarget(bin, args, { env: options.env });
    if (spawnTarget) {
      command = spawnTarget.command;
      finalArgs = spawnTarget.args;
      if (spawnTarget.extraEnv) {
        mergedEnv = { ...options.env, ...spawnTarget.extraEnv };
      }
    }
  } catch (err) {
    if (err instanceof UnsafeWindowsBatchArgumentError) {
      return Promise.resolve({
        ok: false,
        code: 1,
        errnoCode: 'EUNSAFEBATCHARG',
        stdout: '',
        stderr: err.message,
      });
    }
    throw err;
  }

  return new Promise((resolve) => {
    const child = execFile(
      command,
      finalArgs,
      {
        timeout: options.timeoutMs,
        env: mergedEnv,
        shell: false,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const errObj = err as (NodeJS.ErrnoException & { code?: string | number }) | null;
        resolve({
          ok: !err,
          code: err ? (typeof errObj?.code === 'number' ? errObj.code : 1) : 0,
          errnoCode: typeof errObj?.code === 'string' ? errObj.code : undefined,
          stdout: (stdout ?? '').trim(),
          stderr: (stderr ?? '').trim(),
        });
      },
    );

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdinText);
    }
  });
}

interface ActiveLoginProcess {
  hostId: SupportedPluginHostId;
  child: ChildProcess | null;
  buffer: string;
  authUrl: string | null;
  userCode: string | null;
  acceptsCodeInput: boolean;
  error: string | null;
  startedAt: string;
  exited: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface HostSetupServiceOptions {
  repoRoot: string;
  baseDataDir: string;
  scratchDir: string;
  homeDir?: string;
  workspaceDir?: string | null;
  env?: Record<string, string | undefined>;
  modelRouter?: ManageableModelRouter;
  execRunner?: ExecFileRunner;
  spawnImpl?: typeof spawn;
  nodeExecPath?: string;
  electronExecPath?: string;
  handshakeTimeoutMs?: number;
  verifyMcpHandshake?: boolean;
  onHandshakeChildSpawned?: (ctx: {
    hostId: SupportedPluginHostId;
    configDest: string;
    pid: number | undefined;
  }) => Promise<void> | void;
}

export interface HostSetupService {
  isValidHostId(raw: unknown): raw is SupportedPluginHostId;
  getHostsStatus(serverOrigin: string): Promise<HostsStatusResponse>;
  getSingleHostState(
    hostId: SupportedPluginHostId,
    serverOrigin: string,
  ): Promise<HostAgentLiveState>;
  setupHost(
    hostId: SupportedPluginHostId,
    serverOrigin: string,
    opts?: { autoInstallCli?: boolean; activateInRouter?: boolean },
  ): Promise<HostSetupResponse>;
  loginHost(
    hostId: SupportedPluginHostId,
    serverOrigin: string,
    req: HostLoginRequest,
  ): Promise<HostLoginResponse>;
  closeAllSessions(): void;
}

function isContainedWithin(targetPath: string, rootDir: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normTarget = path.resolve(targetPath);
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

function resolveConfinedPath(
  targetSpecPath: string,
  homeDir: string,
  repoRoot: string,
  workspaceDir?: string | null,
): string {
  const normalizedHome = path.resolve(homeDir);
  const normalizedRepo = path.resolve(repoRoot);
  const normalizedWorkspace = workspaceDir?.trim()
    ? path.resolve(workspaceDir.trim())
    : null;

  if (targetSpecPath.startsWith('~/') || /^%USERPROFILE%[\\/]/i.test(targetSpecPath)) {
    const rel = targetSpecPath.startsWith('~/')
      ? targetSpecPath.slice(2)
      : targetSpecPath.slice('%USERPROFILE%/'.length).replace(/\\/g, path.sep);
    const resolved = path.resolve(normalizedHome, rel);
    if (!isContainedWithin(resolved, normalizedHome)) {
      throw new Error('Target home config path escapes home directory boundary.');
    }
    return resolved;
  }

  if (path.isAbsolute(targetSpecPath)) {
    const resolvedAbs = path.resolve(targetSpecPath);
    if (
      isContainedWithin(resolvedAbs, normalizedHome) ||
      (normalizedWorkspace && isContainedWithin(resolvedAbs, normalizedWorkspace)) ||
      isContainedWithin(resolvedAbs, normalizedRepo)
    ) {
      return resolvedAbs;
    }
    throw new Error('Target absolute config path escapes permitted directory boundaries.');
  }

  const normalizedRel = targetSpecPath.replace(/\\/g, path.sep);
  const anchorDir = normalizedWorkspace ?? normalizedRepo;
  const resolved = path.resolve(anchorDir, normalizedRel);
  if (!isContainedWithin(resolved, anchorDir)) {
    throw new Error('Target project config path escapes workspace boundary.');
  }
  return resolved;
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export interface DeployedLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface HostHandshakeLedgerEntry {
  verified: boolean;
  fingerprint: string;
  verifiedAt: string;
  error: string | null;
}

interface HostApiAuthLedgerEntry {
  verified: boolean;
  providerId: string;
  maskedApiKey: string | null;
  normalizedOrigin: string | null;
  modelId: string | null;
  verifiedAt: string;
}

function normalizeOrigin(rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return null;
  }
}

function buildRestartHint(
  displayName: string,
  mcpOnly: boolean,
  pluginConfigured: boolean,
  handshakeVerified: boolean,
): string | null {
  if (!pluginConfigured || !handshakeVerified) {
    return null;
  }
  if (mcpOnly) {
    return `重启或重新加载 ${displayName} 后即可在 Agent 中调用 FieldNotes MCP 工具（仅 MCP 接入）。 / Restart or reload ${displayName} to load FieldNotes MCP tools.`;
  }
  return `如已打开 ${displayName} 客户端，请重启或重新加载以读取最新 MCP 配置。 / Restart or reload ${displayName} if running to pick up the updated MCP config.`;
}

function isHostApiProfileVerified(
  hostId: SupportedPluginHostId,
  profile: ProviderProfileDTO | undefined,
  apiAuthLedger: Partial<Record<SupportedPluginHostId, HostApiAuthLedgerEntry>>,
  opts?: { allowKeylessBuiltIn?: boolean },
): boolean {
  if (!profile || !profile.enabled) return false;
  const isKeylessBuiltIn = Boolean(
    opts?.allowKeylessBuiltIn &&
      !profile.hasApiKey &&
      (profile.kind === 'gemini_api' || profile.kind === 'vertex_adc'),
  );
  if (!profile.hasApiKey && !isKeylessBuiltIn) return false;
  const profileOrigin = normalizeOrigin(profile.baseUrl);
  if (
    profile.verifiedOrigin &&
    profileOrigin &&
    profile.verifiedOrigin !== profileOrigin
  ) {
    return false;
  }
  if (
    typeof profile.credentialVersion === 'number' &&
    typeof profile.verifiedCredentialVersion === 'number' &&
    profile.verifiedCredentialVersion !== profile.credentialVersion
  ) {
    return false;
  }
  if (profile.lastTestOk === false) return false;
  if (profile.lastTestOk === true) return true;
  const entry = apiAuthLedger[hostId];
  if (!entry || !entry.verified || entry.providerId !== profile.id) {
    return false;
  }
  if (
    entry.maskedApiKey &&
    profile.maskedApiKey !== entry.maskedApiKey
  ) {
    return false;
  }
  if (entry.normalizedOrigin && profileOrigin && entry.normalizedOrigin !== profileOrigin) {
    return false;
  }
  return true;
}

function orderProfilesCanonicalFirst(
  profiles: ReadonlyArray<ProviderProfileDTO>,
  canonicalId: string,
): ProviderProfileDTO[] {
  const canonical: ProviderProfileDTO[] = [];
  const rest: ProviderProfileDTO[] = [];
  for (const p of profiles) {
    if (p.id === canonicalId) {
      canonical.push(p);
    } else {
      rest.push(p);
    }
  }
  return [...canonical, ...rest];
}

function pickPrimaryKeyProfile(
  keyProfiles: ReadonlyArray<ProviderProfileDTO>,
  activeProviderId: string | null,
  canonicalId: string,
  isVerified: (p: ProviderProfileDTO) => boolean,
): ProviderProfileDTO | undefined {
  if (keyProfiles.length === 0) return undefined;
  return (
    (activeProviderId
      ? keyProfiles.find((p) => p.id === activeProviderId)
      : undefined) ??
    keyProfiles.find((p) => isVerified(p)) ??
    keyProfiles.find((p) => p.id === canonicalId) ??
    keyProfiles[0]
  );
}

function toHostMatchedProfileSummary(
  profile: ProviderProfileDTO,
  apiVerified: boolean,
  activeProviderId: string | null,
): HostMatchedProfileSummary {
  return {
    id: profile.id,
    kind: profile.kind,
    label: profile.label,
    baseUrl: profile.baseUrl ?? null,
    defaultModel: profile.defaultModel ?? null,
    hasApiKey: Boolean(profile.hasApiKey),
    maskedApiKey: profile.maskedApiKey ?? null,
    apiVerified,
    active: Boolean(activeProviderId && profile.id === activeProviderId),
  };
}

function findCodexProfiles(providers: ReadonlyArray<ProviderProfileDTO>): {
  cliProfiles: ProviderProfileDTO[];
  keyProfiles: ProviderProfileDTO[];
  cliProfile: ProviderProfileDTO | undefined;
  keyProfile: ProviderProfileDTO | undefined;
} {
  const enabled = providers.filter((p) => p.enabled);
  const cliProfiles = orderProfilesCanonicalFirst(
    enabled.filter((p) => p.kind === 'codex_cli'),
    'prov-host-codex',
  );
  const keyProfiles = enabled.filter(
    (p) =>
      p.id === 'prov-host-codex-key' ||
      (p.kind === 'openai_compatible' &&
        normalizeOrigin(p.baseUrl) === 'https://api.openai.com'),
  );
  return {
    cliProfiles,
    keyProfiles,
    cliProfile: cliProfiles[0],
    keyProfile:
      keyProfiles.find((p) => p.id === 'prov-host-codex-key' && Boolean(p.hasApiKey)) ??
      keyProfiles.find((p) => Boolean(p.hasApiKey)) ??
      keyProfiles[0],
  };
}

function findAntigravityProfiles(
  providers: ReadonlyArray<ProviderProfileDTO>,
  _builtInGeminiAvailable: boolean,
): {
  cliProfiles: ProviderProfileDTO[];
  geminiProfiles: ProviderProfileDTO[];
  cliProfile: ProviderProfileDTO | undefined;
  geminiProfile: ProviderProfileDTO | undefined;
} {
  const enabled = providers.filter((p) => p.enabled);
  const cliProfiles = orderProfilesCanonicalFirst(
    enabled.filter((p) => p.kind === 'antigravity_acp'),
    'prov-host-agy',
  );
  const geminiProfiles = enabled.filter(
    (p) =>
      p.id === 'prov-host-agy-gemini' ||
      (p.id !== 'prov-aistudio-builtin-gemini' &&
        ((p.kind === 'gemini_api' &&
          (!p.baseUrl?.trim() ||
            normalizeOrigin(p.baseUrl) === 'https://generativelanguage.googleapis.com')) ||
          p.kind === 'vertex_adc')),
  );
  return {
    cliProfiles,
    geminiProfiles,
    cliProfile: cliProfiles[0],
    geminiProfile:
      geminiProfiles.find((p) => p.id === 'prov-host-agy-gemini') ??
      geminiProfiles[0],
  };
}

function findClaudeProfiles(providers: ReadonlyArray<ProviderProfileDTO>): {
  cliProfiles: ProviderProfileDTO[];
  keyProfiles: ProviderProfileDTO[];
  cliProfile: ProviderProfileDTO | undefined;
  keyProfile: ProviderProfileDTO | undefined;
} {
  const enabled = providers.filter((p) => p.enabled);
  const cliProfiles = orderProfilesCanonicalFirst(
    enabled.filter((p) => p.kind === 'claude_cli'),
    'prov-host-claude-cli',
  );
  const keyProfiles = enabled.filter(
    (p) =>
      p.id === 'prov-host-claude' ||
      (p.kind === 'openai_compatible' &&
        normalizeOrigin(p.baseUrl) === 'https://api.anthropic.com'),
  );
  return {
    cliProfiles,
    keyProfiles,
    cliProfile: cliProfiles[0],
    keyProfile:
      keyProfiles.find((p) => p.id === 'prov-host-claude' && Boolean(p.hasApiKey)) ??
      keyProfiles.find((p) => Boolean(p.hasApiKey)) ??
      keyProfiles[0],
  };
}

function findDeepSeekProfiles(providers: ReadonlyArray<ProviderProfileDTO>): {
  cliProfiles: ProviderProfileDTO[];
  keyProfiles: ProviderProfileDTO[];
  cliProfile: ProviderProfileDTO | undefined;
  keyProfile: ProviderProfileDTO | undefined;
} {
  const enabled = providers.filter((p) => p.enabled);
  const cliProfiles = orderProfilesCanonicalFirst(
    enabled.filter((p) => p.kind === 'dsh_cli'),
    'prov-host-dsh-cli',
  );
  const keyProfiles = enabled.filter(
    (p) =>
      p.id === 'prov-host-deepseek' ||
      (p.kind === 'openai_compatible' &&
        normalizeOrigin(p.baseUrl) === 'https://api.deepseek.com'),
  );
  return {
    cliProfiles,
    keyProfiles,
    cliProfile: cliProfiles[0],
    keyProfile:
      keyProfiles.find((p) => p.id === 'prov-host-deepseek' && Boolean(p.hasApiKey)) ??
      keyProfiles.find((p) => Boolean(p.hasApiKey)) ??
      keyProfiles[0],
  };
}

const SCRIPT_ARG_RE = /\.(?:mjs|cjs|js|ts)$/i;

export function parseCodexTomlLaunchSpec(
  rawToml: string,
): DeployedLaunchSpec | null {
  if (!rawToml.trim() || rawToml.includes('\0')) return null;
  const cleanBom =
    rawToml.charCodeAt(0) === 0xfeff ? rawToml.slice(1) : rawToml;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(cleanBom) as Record<string, unknown>;
  } catch {
    return null;
  }

  const mcpServers = parsed.mcp_servers;
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    return null;
  }
  const entry = (mcpServers as Record<string, unknown>).fieldnotes;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  const rec = entry as Record<string, unknown>;
  if (typeof rec.command !== 'string' || !rec.command.trim()) {
    return null;
  }
  const args = Array.isArray(rec.args)
    ? rec.args.filter((v): v is string => typeof v === 'string')
    : [];
  const env: Record<string, string> = {};
  if (rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)) {
    for (const [k, v] of Object.entries(rec.env)) {
      if (typeof v === 'string') {
        env[k] = v;
      }
    }
  }
  return { command: rec.command, args, env };
}

async function readDeployedLaunchSpec(
  configDest: string,
  spec: HostPluginConfigSpec,
): Promise<DeployedLaunchSpec | null> {
  const raw = await fs.readFile(configDest, 'utf8');
  if (spec.configFormat === 'toml') {
    return parseCodexTomlLaunchSpec(raw);
  }
  const parsed = parseJsoncObjectOrThrow(raw, configDest);
  const serverContainer = (
    spec.id === 'deepseek_harness' ? parsed.mcp_servers : parsed.mcpServers
  ) as Record<string, unknown> | undefined;
  const entry = serverContainer?.fieldnotes as Record<string, unknown> | undefined;
  if (!entry || typeof entry.command !== 'string' || !entry.command.trim()) {
    return null;
  }
  const args = Array.isArray(entry.args)
    ? entry.args.filter((v): v is string => typeof v === 'string')
    : [];
  const env: Record<string, string> = {};
  if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
    for (const [k, v] of Object.entries(entry.env)) {
      if (typeof v === 'string') {
        env[k] = v;
      }
    }
  }
  return { command: entry.command, args, env };
}

function readRegularFileDigest(filePath: string): {
  status: 'OK' | 'MISSING' | 'SYMLINK' | 'INVALID';
  sha256: string | null;
  size: number | null;
} {
  try {
    const lst = fsSync.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      return { status: 'SYMLINK', sha256: null, size: null };
    }
    if (!lst.isFile()) {
      return { status: 'INVALID', sha256: null, size: null };
    }
    const noFollow =
      typeof fsSync.constants.O_NOFOLLOW === 'number'
        ? fsSync.constants.O_NOFOLLOW
        : 0;
    const fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | noFollow);
    try {
      const fst = fsSync.fstatSync(fd);
      if (!fst.isFile()) {
        return { status: 'INVALID', sha256: null, size: null };
      }
      const bytes = fsSync.readFileSync(fd);
      return {
        status: 'OK',
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
      };
    } finally {
      fsSync.closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return { status: 'MISSING', sha256: null, size: null };
    }
    if (code === 'ELOOP') {
      return { status: 'SYMLINK', sha256: null, size: null };
    }
    return { status: 'INVALID', sha256: null, size: null };
  }
}

function computeHostLaunchFingerprint(params: {
  spec: HostPluginConfigSpec;
  configDest: string;
  skillDest: string;
  launchSpec: DeployedLaunchSpec;
  childEnv: NodeJS.ProcessEnv;
  repoRoot: string;
}): { fingerprint: string; executableAndScriptExist: boolean } {
  const { spec, configDest, skillDest, launchSpec, childEnv, repoRoot } = params;
  const normalizedLaunchEnv: Record<string, string> = {};
  for (const key of Object.keys(launchSpec.env).sort()) {
    normalizedLaunchEnv[key] = launchSpec.env[key]!;
  }

  let commandExists = false;
  let commandStat: Record<string, unknown>;
  const rawCmd = launchSpec.command.trim();
  const hasPathSep = rawCmd.includes('/') || rawCmd.includes('\\');

  if (!rawCmd) {
    commandStat = { status: 'MISSING', target: '' };
  } else {
    const resolvedCmd = hasPathSep
      ? path.isAbsolute(rawCmd)
        ? rawCmd
        : path.resolve(repoRoot, rawCmd)
      : resolveCliBinaryPath(rawCmd, { env: childEnv });

    if (!resolvedCmd) {
      commandStat = { status: 'MISSING', target: rawCmd };
    } else {
      try {
        const st = fsSync.statSync(resolvedCmd);
        if (!st.isFile()) {
          commandStat = { status: 'MISSING', target: resolvedCmd };
        } else {
          if (process.platform !== 'win32') {
            fsSync.accessSync(resolvedCmd, fsSync.constants.X_OK);
          }
          commandExists = true;
          commandStat = {
            status: 'OK',
            realpath: fsSync.realpathSync(resolvedCmd),
            size: st.size,
            ino: st.ino,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
          };
        }
      } catch {
        commandStat = { status: 'MISSING', target: resolvedCmd };
      }
    }
  }

  let scriptsExist = true;
  const scriptStat: Array<Record<string, unknown>> = [];
  for (const arg of launchSpec.args) {
    const trimmedArg = arg.trim();
    if (
      !trimmedArg ||
      trimmedArg.startsWith('-') ||
      !SCRIPT_ARG_RE.test(trimmedArg)
    ) {
      continue;
    }
    const candidatePath = path.isAbsolute(trimmedArg)
      ? trimmedArg
      : path.resolve(repoRoot, trimmedArg);
    try {
      const st = fsSync.statSync(candidatePath);
      if (st.isFile() && st.size > 0) {
        scriptStat.push({
          arg: trimmedArg,
          status: 'OK',
          realpath: fsSync.realpathSync(candidatePath),
          size: st.size,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
        });
      } else {
        scriptsExist = false;
        scriptStat.push({ arg: trimmedArg, status: 'MISSING' });
      }
    } catch {
      scriptsExist = false;
      scriptStat.push({ arg: trimmedArg, status: 'MISSING' });
    }
  }

  const configFileDigest = readRegularFileDigest(configDest);
  const skillFileDigest = readRegularFileDigest(skillDest);

  const fingerprint = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        hostId: spec.id,
        configFormat: spec.configFormat,
        configDest,
        skillDest,
        configFileDigest,
        skillFileDigest,
        command: launchSpec.command,
        args: launchSpec.args,
        env: normalizedLaunchEnv,
        commandStat,
        scriptStat,
      }),
      'utf8',
    )
    .digest('hex');

  return {
    fingerprint,
    executableAndScriptExist: commandExists && scriptsExist,
  };
}

export function createHostSetupService(
  options: HostSetupServiceOptions,
): HostSetupService {
  const repoRoot = path.resolve(options.repoRoot);
  const baseDataDir = path.resolve(options.baseDataDir);
  const scratchDir = path.resolve(options.scratchDir);
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const envSource = options.env ?? process.env;
  const execRunner = options.execRunner ?? defaultExecFileRunner;
  const spawnFn = options.spawnImpl ?? spawn;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 25_000;
  const verifyMcpHandshakeEnabled = options.verifyMcpHandshake !== false;
  const localCliPrefix = path.join(baseDataDir, 'cli-bin');
  const localCliBinDir = path.join(localCliPrefix, 'node_modules', '.bin');

  const activeSessions = new Map<SupportedPluginHostId, ActiveLoginProcess>();

  const isCloudAiStudio = Boolean(
    envSource.K_SERVICE?.trim() ||
      envSource.CLOUD_RUN_TIMEOUT_SECONDS?.trim() ||
      envSource.NGINX_PORT?.trim(),
  );

  function buildGuide(serverOrigin: string, opts?: { ensureLaunchers?: boolean }) {
    return buildPluginInstallGuide({
      serverOrigin,
      repoRoot,
      baseDataDir,
      workspaceDir: options.workspaceDir,
      nodeExecPath:
        options.nodeExecPath ??
        envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() ??
        process.execPath,
      electronExecPath:
        options.electronExecPath ??
        envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim(),
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      includeTokenPlaceholder: Boolean(envSource.FIELDNOTES_MCP_TOKEN?.trim()),
      env: envSource,
      homeDir,
      ensureLaunchers: opts?.ensureLaunchers,
    });
  }

  function buildChildEnv(): NodeJS.ProcessEnv {
    const rawBasePath =
      envSource.PATH !== undefined ? envSource.PATH : process.env.PATH;
    const baseMerged: Record<string, string | undefined> = {
      ...(process.env as Record<string, string | undefined>),
      ...(envSource as Record<string, string | undefined>),
      HOME: homeDir,
      TMPDIR: scratchDir,
      NO_COLOR: '1',
      PATH:
        rawBasePath === ''
          ? localCliBinDir
          : rawBasePath
            ? `${localCliBinDir}${path.delimiter}${rawBasePath}`
            : localCliBinDir,
    };
    const childEnv =
      rawBasePath === ''
        ? (baseMerged as NodeJS.ProcessEnv)
        : applyEnrichedPathToEnv(baseMerged);
    delete childEnv.NODE_OPTIONS;
    return childEnv;
  }

  async function resolveBinaryPath(
    hostId: SupportedPluginHostId,
  ): Promise<string> {
    const childEnv = buildChildEnv();
    const resolveWithFallback = (spec: string): string =>
      resolveCliBinaryPath(spec, { env: childEnv }) ?? spec;

    if (hostId === 'codex') {
      const custom = envSource.FIELDNOTES_CODEX_PATH?.trim();
      if (custom) return resolveWithFallback(custom);
      const localBin = resolveCliBinaryPath(
        path.join(localCliBinDir, 'codex'),
        { env: childEnv },
      );
      if (localBin) return localBin;
      return resolveWithFallback('codex');
    }
    if (hostId === 'antigravity') {
      const custom = envSource.FIELDNOTES_AGY_PATH?.trim();
      if (custom) return resolveWithFallback(custom);
      const localBin = resolveCliBinaryPath(
        path.join(localCliBinDir, 'agy'),
        { env: childEnv },
      );
      if (localBin) return localBin;
      return resolveWithFallback('agy');
    }
    if (hostId === 'claude_code') {
      const custom = envSource.FIELDNOTES_CLAUDE_PATH?.trim();
      if (custom) return resolveWithFallback(custom);
      const localBin = resolveCliBinaryPath(
        path.join(localCliBinDir, 'claude'),
        { env: childEnv },
      );
      if (localBin) return localBin;
      return resolveWithFallback('claude');
    }
    return '';
  }

  function getSessionSnapshot(
    hostId: SupportedPluginHostId,
  ): HostLoginSessionSnapshot | null {
    const proc = activeSessions.get(hostId);
    if (!proc) return null;
    if (proc.exited && !proc.authUrl && !proc.error) {
      return null;
    }
    const parsed = parseCliAuthOutput(proc.buffer);
    return {
      active: !proc.exited,
      authUrl: proc.authUrl ?? parsed.authUrl,
      userCode: proc.userCode ?? parsed.userCode,
      promptMessage: parsed.cleanText
        ? parsed.cleanText.split('\n').slice(0, 4).join(' · ').slice(0, 260)
        : null,
      acceptsCodeInput: proc.acceptsCodeInput || parsed.acceptsCodeInput,
      error: proc.error,
      startedAt: proc.startedAt,
    };
  }

  function clearSession(hostId: SupportedPluginHostId): void {
    const existing = activeSessions.get(hostId);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.child && !existing.exited) {
      try {
        existing.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
    activeSessions.delete(hostId);
  }

  const handshakeLedgerPath = path.join(
    baseDataDir,
    'mcp-host-handshakes.json',
  );
  const apiAuthLedgerPath = path.join(
    baseDataDir,
    'mcp-host-api-auth.json',
  );
  let ledgerWriteChain: Promise<void> = Promise.resolve();
  let apiAuthWriteChain: Promise<void> = Promise.resolve();

  async function readHandshakeLedger(): Promise<
    Partial<Record<SupportedPluginHostId, HostHandshakeLedgerEntry>>
  > {
    try {
      const raw = await fs.readFile(handshakeLedgerPath, 'utf8');
      if (!raw.trim()) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }
      return parsed as Partial<
        Record<SupportedPluginHostId, HostHandshakeLedgerEntry>
      >;
    } catch {
      return {};
    }
  }

  async function readApiAuthLedger(): Promise<
    Partial<Record<SupportedPluginHostId, HostApiAuthLedgerEntry>>
  > {
    try {
      const raw = await fs.readFile(apiAuthLedgerPath, 'utf8');
      if (!raw.trim()) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }
      return parsed as Partial<
        Record<SupportedPluginHostId, HostApiAuthLedgerEntry>
      >;
    } catch {
      return {};
    }
  }

  async function recordApiAuthOutcome(
    hostId: SupportedPluginHostId,
    entry: HostApiAuthLedgerEntry | null,
  ): Promise<void> {
    const op = apiAuthWriteChain.then(async () => {
      const current = await readApiAuthLedger();
      const next = { ...current };
      if (entry) {
        next[hostId] = entry;
      } else {
        delete next[hostId];
      }
      await writeFileAtomic(
        apiAuthLedgerPath,
        `${JSON.stringify(next, null, 2)}\n`,
        0o600,
      );
    });
    apiAuthWriteChain = op.catch(() => undefined);
    await op;
  }

  async function readHandshakeLedgerEntry(
    hostId: SupportedPluginHostId,
  ): Promise<HostHandshakeLedgerEntry | null> {
    const ledger = await readHandshakeLedger();
    const entry = ledger[hostId];
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.verified !== 'boolean' ||
      typeof entry.fingerprint !== 'string'
    ) {
      return null;
    }
    return {
      verified: entry.verified,
      fingerprint: entry.fingerprint,
      verifiedAt:
        typeof entry.verifiedAt === 'string'
          ? entry.verifiedAt
          : new Date(0).toISOString(),
      error: typeof entry.error === 'string' ? entry.error : null,
    };
  }

  async function recordHandshakeOutcome(
    hostId: SupportedPluginHostId,
    entry: HostHandshakeLedgerEntry,
  ): Promise<void> {
    const op = ledgerWriteChain.then(async () => {
      const current = await readHandshakeLedger();
      const next = {
        ...current,
        [hostId]: entry,
      };
      await writeFileAtomic(
        handshakeLedgerPath,
        `${JSON.stringify(next, null, 2)}\n`,
        0o600,
      );
    });
    ledgerWriteChain = op.catch(() => undefined);
    await op;
  }

  async function inspectDeploymentAndHandshake(
    spec: HostPluginConfigSpec,
    childEnv: NodeJS.ProcessEnv,
    anchorRepoRoot = buildGuide('http://127.0.0.1:8787', { ensureLaunchers: false }).repoRoot,
  ): Promise<{
    pluginConfigured: boolean;
    handshakeVerified: boolean;
    verifiedAt: string | null;
    handshakeError: string | null;
  }> {
    const skillDest = resolveConfinedPath(
      spec.skillInstallPath,
      homeDir,
      anchorRepoRoot,
      options.workspaceDir,
    );
    const configDest = resolveConfinedPath(
      spec.configPath,
      homeDir,
      anchorRepoRoot,
      options.workspaceDir,
    );
    const hasSkill = await fileExistsNonEmpty(skillDest);
    let launchSpec: DeployedLaunchSpec | null = null;
    try {
      launchSpec = await readDeployedLaunchSpec(configDest, spec);
    } catch {
      launchSpec = null;
    }

    const pluginConfigured = Boolean(
      hasSkill && launchSpec && launchSpec.command,
    );
    if (!pluginConfigured || !launchSpec) {
      return {
        pluginConfigured: false,
        handshakeVerified: false,
        verifiedAt: null,
        handshakeError: null,
      };
    }

    if (!verifyMcpHandshakeEnabled) {
      const record = await readHandshakeLedgerEntry(spec.id);
      return {
        pluginConfigured: true,
        handshakeVerified: true,
        verifiedAt: record?.verified ? record.verifiedAt : null,
        handshakeError: null,
      };
    }

    const { fingerprint, executableAndScriptExist } = computeHostLaunchFingerprint({
      spec,
      configDest,
      skillDest,
      launchSpec,
      childEnv,
      repoRoot: anchorRepoRoot,
    });
    const record = await readHandshakeLedgerEntry(spec.id);
    const handshakeVerified = Boolean(
      executableAndScriptExist &&
        record?.verified === true &&
        record.fingerprint === fingerprint,
    );

    if (handshakeVerified) {
      return {
        pluginConfigured: true,
        handshakeVerified: true,
        verifiedAt: record?.verifiedAt ?? null,
        handshakeError: null,
      };
    }

    let handshakeError: string | null = null;
    if (record && record.verified === false && record.fingerprint === fingerprint) {
      handshakeError = record.error ?? 'MCP stdio initialize handshake failed';
    } else if (!executableAndScriptExist) {
      handshakeError =
        record?.error ??
        `Deployed MCP executable or entrypoint script is missing for ${spec.id}.`;
    } else if (record && record.fingerprint !== fingerprint) {
      handshakeError =
        'MCP launch configuration changed since last handshake verification.';
    }

    return {
      pluginConfigured: true,
      handshakeVerified: false,
      verifiedAt: null,
      handshakeError,
    };
  }

  async function runAndPersistHandshake(params: {
    hostId: SupportedPluginHostId;
    spec: HostPluginConfigSpec;
    configDest: string;
    skillDest: string;
    anchorRepoRoot: string;
    serverOrigin: string;
    childEnv: NodeJS.ProcessEnv;
  }): Promise<{ ok: boolean; error: string | null }> {
    const {
      hostId,
      spec,
      configDest,
      skillDest,
      anchorRepoRoot,
      serverOrigin,
      childEnv,
    } = params;

    // Step A: Pre-Handshake Immutable Snapshot & Fingerprint
    let preLaunchRaw: DeployedLaunchSpec | null = null;
    let preReadError: string | null = null;
    try {
      preLaunchRaw = await readDeployedLaunchSpec(configDest, spec);
    } catch (err) {
      preReadError = err instanceof Error ? err.message : String(err);
      preLaunchRaw = null;
    }
    if (!preLaunchRaw || !preLaunchRaw.command) {
      const errMsg =
        preReadError ??
        `Deployed MCP config (${configDest}) is missing command.`;
      await recordHandshakeOutcome(hostId, {
        verified: false,
        fingerprint: 'unreadable-launch-spec',
        verifiedAt: new Date().toISOString(),
        error: errMsg,
      });
      return { ok: false, error: errMsg };
    }

    const preLaunch: DeployedLaunchSpec = {
      command: preLaunchRaw.command,
      args: [...preLaunchRaw.args],
      env: { ...preLaunchRaw.env },
    };

    const preFp = computeHostLaunchFingerprint({
      spec,
      configDest,
      skillDest,
      launchSpec: preLaunch,
      childEnv,
      repoRoot: anchorRepoRoot,
    });
    if (!preFp.executableAndScriptExist) {
      const errMsg = `Deployed MCP executable or entrypoint script is missing for ${spec.id}.`;
      await recordHandshakeOutcome(hostId, {
        verified: false,
        fingerprint: preFp.fingerprint,
        verifiedAt: new Date().toISOString(),
        error: errMsg,
      });
      return { ok: false, error: errMsg };
    }

    // Step B: Execute Handshake Against Frozen preLaunch
    const result = await verifyHostMcpHandshake({
      hostId,
      configDest,
      preLaunch,
      serverOrigin,
      childEnv,
    });

    // Step C: Post-Handshake Tamper Gate BEFORE Persisting Ledger
    let postLaunch: DeployedLaunchSpec | null = null;
    try {
      postLaunch = await readDeployedLaunchSpec(configDest, spec);
    } catch {
      postLaunch = null;
    }

    const postFp = computeHostLaunchFingerprint({
      spec,
      configDest,
      skillDest,
      launchSpec: postLaunch ?? { command: '', args: [], env: {} },
      childEnv,
      repoRoot: anchorRepoRoot,
    });

    if (
      !postLaunch ||
      !postFp.executableAndScriptExist ||
      postFp.fingerprint !== preFp.fingerprint
    ) {
      const tamperErr =
        'MCP configuration or executable changed during handshake verification.';
      await recordHandshakeOutcome(hostId, {
        verified: false,
        fingerprint: postFp.fingerprint,
        verifiedAt: new Date().toISOString(),
        error: tamperErr,
      });
      return { ok: false, error: tamperErr };
    }

    const errMsg = result.ok
      ? null
      : result.error ?? 'MCP stdio initialize handshake failed';
    await recordHandshakeOutcome(hostId, {
      verified:
        result.ok &&
        postFp.executableAndScriptExist &&
        postFp.fingerprint === preFp.fingerprint,
      fingerprint: postFp.fingerprint,
      verifiedAt: new Date().toISOString(),
      error: errMsg,
    });
    return { ok: result.ok, error: errMsg };
  }

  function probeExternalEditorHostInstalled(
    hostId: 'cindy' | 'cursor',
    childEnv: NodeJS.ProcessEnv,
  ): boolean {
    const customEnv =
      hostId === 'cursor'
        ? envSource.FIELDNOTES_CURSOR_PATH?.trim()
        : envSource.FIELDNOTES_CINDY_PATH?.trim();
    if (customEnv) {
      return Boolean(resolveCliBinaryPath(customEnv, { env: childEnv }));
    }
    const binaryName = hostId === 'cursor' ? 'cursor' : 'cindy';
    if (resolveCliBinaryPath(binaryName, { env: childEnv })) {
      return true;
    }
    const candidates =
      hostId === 'cursor'
        ? process.platform === 'darwin'
          ? [
              '/Applications/Cursor.app',
              path.join(homeDir, 'Applications', 'Cursor.app'),
            ]
          : process.platform === 'win32'
            ? [
                ...(envSource.LOCALAPPDATA
                  ? [
                      path.win32.join(
                        envSource.LOCALAPPDATA,
                        'Programs',
                        'cursor',
                        'Cursor.exe',
                      ),
                    ]
                  : []),
              ]
            : ['/usr/share/cursor', '/opt/Cursor']
        : process.platform === 'darwin'
          ? [
              '/Applications/Cindy.app',
              path.join(homeDir, 'Applications', 'Cindy.app'),
            ]
          : [];
    return candidates.some((candidate) => {
      try {
        return fsSync.existsSync(candidate);
      } catch {
        return false;
      }
    });
  }

  async function deployPluginFiles(
    hostId: SupportedPluginHostId,
    serverOrigin: string,
  ): Promise<{
    spec: HostPluginConfigSpec;
    configDest: string;
    skillDest: string;
    anchorRepoRoot: string;
  }> {
    const guide = buildGuide(serverOrigin);

    const spec = guide.hosts.find((h) => h.id === hostId);
    if (!spec) {
      throw new Error(`Unsupported host "${hostId}".`);
    }

    let skillContent: string;
    try {
      skillContent = await fs.readFile(guide.skillSourcePath, 'utf8');
    } catch {
      skillContent = await fs.readFile(
        resolvePackageAssetPathFrom(
          { root: guide.repoRoot },
          'plugins',
          'fieldnotes-skill',
          'SKILL.md',
        ),
        'utf8',
      );
    }
    const skillDest = resolveConfinedPath(
      spec.skillInstallPath,
      homeDir,
      guide.repoRoot,
      options.workspaceDir,
    );
    await writeFileAtomic(skillDest, skillContent, 0o644);

    const configDest = resolveConfinedPath(
      spec.configPath,
      homeDir,
      guide.repoRoot,
      options.workspaceDir,
    );
    if (spec.configFormat === 'toml') {
      await upsertValidatedCodexTomlFile(configDest, spec.configSnippet);
    } else {
      const parsed = parseJsoncObjectOrThrow(spec.configSnippet, configDest);
      await mergeMcpJsonConfigFile(configDest, parsed);
    }

    return { spec, configDest, skillDest, anchorRepoRoot: guide.repoRoot };
  }

  async function verifyHostMcpHandshake(params: {
    hostId: SupportedPluginHostId;
    configDest: string;
    preLaunch: DeployedLaunchSpec;
    serverOrigin: string;
    childEnv: NodeJS.ProcessEnv;
  }): Promise<{ ok: boolean; error: string | null }> {
    const { hostId, configDest, preLaunch, serverOrigin, childEnv } = params;
    if (!preLaunch.command) {
      return {
        ok: false,
        error: `Deployed MCP config (${configDest}) is missing command.`,
      };
    }

    const probeEnv: NodeJS.ProcessEnv = {
      ...childEnv,
      ...preLaunch.env,
      DISABLE_HMR: 'true',
      FIELDNOTES_MCP_BIND_PORT: '0',
      FIELDNOTES_DATA_DIR: preLaunch.env.FIELDNOTES_DATA_DIR || baseDataDir,
      ...(preLaunch.env.FIELDNOTES_URL ? {} : { FIELDNOTES_URL: serverOrigin }),
    };

    let child: ChildProcess;
    try {
      child = spawnFn(preLaunch.command, preLaunch.args, {
        cwd: os.tmpdir(),
        env: probeEnv,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrBuf = `${stderrBuf}${chunk.toString()}`.slice(-2_048);
    });

    let settled = false;
    let earlyOutcome: { ok: boolean; error: string | null } | null = null;
    let resolveOutcome:
      | ((res: { ok: boolean; error: string | null }) => void)
      | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: { ok: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (resolveOutcome) {
        resolveOutcome(res);
      } else {
        earlyOutcome = res;
      }
    };

    const parser = createMcpFrameParser(
      (frame) => {
        const payload = frame.payload as {
          id?: unknown;
          result?: { protocolVersion?: unknown; serverInfo?: unknown };
          error?: { message?: unknown };
        } | null;
        if (!payload || typeof payload !== 'object') return;
        if (payload.id !== 1) return;
        if (payload.error) {
          finish({
            ok: false,
            error:
              typeof payload.error.message === 'string'
                ? payload.error.message
                : 'MCP initialize returned JSON-RPC error.',
          });
          return;
        }
        if (
          payload.result &&
          typeof payload.result === 'object' &&
          (typeof payload.result.protocolVersion === 'string' ||
            typeof payload.result.serverInfo === 'object')
        ) {
          finish({ ok: true, error: null });
        } else {
          finish({
            ok: false,
            error: 'Invalid MCP initialize response payload.',
          });
        }
      },
      () => {
        // ignore partial/non-JSON frame errors; exit/timeout handles failure
      },
    );

    child.stdout?.on('data', (chunk: Buffer | string) => {
      parser.push(chunk);
    });

    child.once('error', (err) => {
      finish({
        ok: false,
        error: err.message,
      });
    });

    child.once('exit', (code, signal) => {
      parser.flush();
      if (!settled) {
        finish({
          ok: false,
          error: `MCP server exited (code=${String(code)}, signal=${String(signal)}) before completing initialize handshake${
            stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''
          }`,
        });
      }
    });

    try {
      await options.onHandshakeChildSpawned?.({
        hostId,
        configDest,
        pid: child.pid,
      });
    } catch (err) {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const outcome = await new Promise<{ ok: boolean; error: string | null }>(
      (resolve) => {
        if (earlyOutcome) {
          resolve(earlyOutcome);
          return;
        }
        resolveOutcome = resolve;

        timeoutTimer = setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          finish({
            ok: false,
            error: `Timed out waiting for MCP initialize handshake after ${handshakeTimeoutMs}ms${
              stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''
            }`,
          });
        }, handshakeTimeoutMs);
        timeoutTimer.unref?.();

        const initReq = encodeMcpFrame(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: {
                name: 'fieldnotes-host-setup',
                version: '1.0.0',
              },
            },
          },
          'content-length',
        );

        try {
          child.stdin?.on('error', () => undefined);
          child.stdin?.write(initReq, 'utf8');
        } catch (err) {
          finish({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
    );

    // Gracefully close stdin and wait briefly for child exit so embedded locks release cleanly
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        const killFallback = setTimeout(
          () => {
            try {
              child.kill(outcome.ok ? 'SIGTERM' : 'SIGKILL');
            } catch {
              // ignore
            }
            resolveExit();
          },
          outcome.ok ? 3_500 : 250,
        );
        killFallback.unref?.();

        child.once('exit', () => {
          clearTimeout(killFallback);
          resolveExit();
        });
        try {
          if (!outcome.ok) {
            child.kill('SIGTERM');
          }
          child.stdin?.end();
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          clearTimeout(killFallback);
          resolveExit();
        }
      });
    }

    return outcome;
  }

  async function probeClaudeCodeStatus(
    childEnv: NodeJS.ProcessEnv,
  ): Promise<{ installed: boolean; loggedIn: boolean; detail: string }> {
    const bin = await resolveBinaryPath('claude_code');
    const ver = await execRunner(bin, ['--version'], {
      timeoutMs: 4_000,
      env: childEnv,
    });
    if (!ver.ok && (ver.errnoCode === 'ENOENT' || ver.errnoCode === 'EACCES')) {
      return {
        installed: false,
        loggedIn: false,
        detail: isCloudAiStudio
          ? '云端 AI Studio 容器未预装本机 Claude Code CLI；你可以直接使用内置 Gemini 引擎，或输入 Anthropic 密钥直连。'
          : '尚未检测到本机 Claude Code CLI，可一键自动安装或使用 Anthropic 密钥直接连接。',
      };
    }

    const auth = await execRunner(bin, ['auth', 'status'], {
      timeoutMs: 4_000,
      env: childEnv,
    });
    const probeClass = classifyCliAuthProbeOutput(
      auth.stdout,
      auth.stderr,
      auth.ok,
    );
    const loggedIn = probeClass.loggedIn;

    return {
      installed: true,
      loggedIn,
      detail: loggedIn
        ? 'Claude Code 账号已登录，可直接协同调用工作区。'
        : 'Claude Code 已安装，点击下方按钮即可在页面内登录账号或使用密钥直连。',
    };
  }

  async function probeCodexCli(
    childEnv: NodeJS.ProcessEnv,
  ): Promise<{ installed: boolean; loggedIn: boolean; detail: string }> {
    const bin = await resolveBinaryPath('codex');
    const res = await execRunner(bin, ['login', 'status'], {
      timeoutMs: 4_500,
      env: childEnv,
    });
    if (!res.ok && (res.errnoCode === 'ENOENT' || res.errnoCode === 'EACCES')) {
      return {
        installed: false,
        loggedIn: false,
        detail: isCloudAiStudio
          ? '云端 AI Studio 容器未预装本机 Codex CLI；你可以直接使用内置 Gemini 引擎，或粘贴 OpenAI 密钥直连。'
          : '尚未检测到本机 Codex CLI，可点击一键安装或直接粘贴 OpenAI 密钥登录。',
      };
    }
    const probeClass = classifyCliAuthProbeOutput(
      res.stdout,
      res.stderr,
      res.ok,
    );
    const loggedIn = probeClass.loggedIn;
    return {
      installed: true,
      loggedIn,
      detail: loggedIn
        ? 'OpenAI Codex 账号已登录并就绪。'
        : 'Codex CLI 已就绪，请在当前页面完成账号登录。',
    };
  }

  async function probeAntigravityCli(
    childEnv: NodeJS.ProcessEnv,
    preloadedAgy?: ModelOnboardingStatus['antigravityAcp'],
  ): Promise<{ installed: boolean; loggedIn: boolean; detail: string }> {
    if (options.modelRouter && envSource.FIELDNOTES_AGY_PATH === undefined) {
      const localBin = path.join(localCliBinDir, 'agy');
      if (!(await fileExistsNonEmpty(localBin))) {
        const agyStatus =
          preloadedAgy ?? (await options.modelRouter.getAntigravityAcpStatus());
        return {
          installed: agyStatus.installed,
          loggedIn: Boolean(agyStatus.loggedIn && agyStatus.acpSupported),
          detail: agyStatus.loggedIn
            ? 'Google Antigravity 账号已通过官方 ACP 连接就绪。'
            : agyStatus.installed
              ? '已检测到 Antigravity CLI，点击下方按钮登录账号。'
              : isCloudAiStudio
                ? '云端 AI Studio 容器未预装本机 Antigravity 客户端；当前已自动启用内置 Gemini 引擎。'
                : '尚未检测到本机 Antigravity (`agy`) 客户端。',
        };
      }
    }

    const bin = await resolveBinaryPath('antigravity');
    const ver = await execRunner(bin, ['--version'], {
      timeoutMs: 4_000,
      env: childEnv,
    });
    if (!ver.ok && (ver.errnoCode === 'ENOENT' || ver.errnoCode === 'EACCES')) {
      return {
        installed: false,
        loggedIn: false,
        detail: isCloudAiStudio
          ? '云端 AI Studio 容器未预装本机 Antigravity 客户端；当前已自动启用内置 Gemini 引擎。'
          : '尚未检测到本机 Antigravity (`agy`) 客户端。',
      };
    }
    const help = await execRunner(bin, ['acp', '--help'], {
      timeoutMs: 4_000,
      env: childEnv,
    });
    const helpClass = classifyCliAuthProbeOutput(
      help.stdout,
      help.stderr,
      help.ok,
    );
    const loggedIn = helpClass.loggedIn;
    return {
      installed: true,
      loggedIn,
      detail: loggedIn
        ? 'Google Antigravity ACP 已就绪。'
        : '已安装 Antigravity CLI，请完成账号授权登录。',
    };
  }

  async function autoBindInRouterIfEligible(
    hostId: SupportedPluginHostId,
    opts?: { prefer?: 'cli' | 'api' },
  ): Promise<{ ok: boolean; providerId: string | null; error?: string }> {
    if (hostId === 'cindy' || hostId === 'cursor') {
      return { ok: false, providerId: null };
    }
    if (!options.modelRouter) {
      return { ok: false, providerId: null, error: '模型路由服务未初始化。' };
    }
    try {
      const childEnv = buildChildEnv();
      const [onboarding, apiAuthLedger] = await Promise.all([
        options.modelRouter.getOnboardingStatus().catch(() => null),
        readApiAuthLedger(),
      ]);
      const providers = onboarding?.providers ?? [];
      const activeSlotOrder: string[] = [];
      if (
        onboarding?.slots?.deep_reasoning?.configured &&
        onboarding.slots.deep_reasoning.providerId
      ) {
        activeSlotOrder.push(onboarding.slots.deep_reasoning.providerId);
      }
      if (
        onboarding?.slots?.fast_extract?.configured &&
        onboarding.slots.fast_extract.providerId
      ) {
        activeSlotOrder.push(onboarding.slots.fast_extract.providerId);
      }
      const activeSlotIds = new Set(activeSlotOrder);
      const pickActiveFrom = (
        profiles: ReadonlyArray<ProviderProfileDTO>,
      ): string | null => {
        const ids = profiles.map((p) => p.id);
        for (const slotProvId of activeSlotOrder) {
          if (ids.includes(slotProvId)) {
            return slotProvId;
          }
        }
        return null;
      };

      const ensureCompanionGeminiSlots = async () => {
        if (!options.modelRouter) return;
        const latest = await options.modelRouter
          .getOnboardingStatus()
          .catch(() => null);
        const hasServerGemini = Boolean(
          latest?.envDetected?.geminiApiKey || envSource.GEMINI_API_KEY?.trim(),
        );
        if (!hasServerGemini) return;
        const bindSlots: Partial<
          Record<'multimodal_ingest' | 'embedding', string>
        > = {};
        if (!latest?.slots?.multimodal_ingest?.configured) {
          bindSlots.multimodal_ingest = 'gemini-4-hydrogen';
        }
        if (!latest?.slots?.embedding?.configured) {
          bindSlots.embedding = 'gemini-embedding-2';
        }
        if (Object.keys(bindSlots).length > 0) {
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-aistudio-builtin-gemini',
            kind: 'gemini_api',
            label: 'AI Studio Built-in Gemini',
            defaultModel: 'gemini-4-hydrogen',
            enabled: true,
            bindSlots,
          });
        }
      };

      let targetProviderId: string | null = null;

      if (hostId === 'codex') {
        const { keyProfiles } = findCodexProfiles(providers);
        const verifiedKeys = keyProfiles.filter((p) =>
          isHostApiProfileVerified('codex', p, apiAuthLedger),
        );
        const keyProfile = pickPrimaryKeyProfile(
          verifiedKeys,
          pickActiveFrom(verifiedKeys),
          'prov-host-codex-key',
          () => true,
        );
        const cli = await probeCodexCli(childEnv);
        const preferKey =
          Boolean(keyProfile) &&
          (opts?.prefer === 'api' ||
            (opts?.prefer !== 'cli' &&
              (activeSlotIds.has(keyProfile!.id) || !cli.loggedIn)));

        if (preferKey && keyProfile) {
          const modelId = keyProfile.defaultModel || 'gpt-4o';
          await options.modelRouter.updateSlotBindings({
            bindings: [
              { slot: 'fast_extract', providerId: keyProfile.id, modelId },
              { slot: 'deep_reasoning', providerId: keyProfile.id, modelId },
            ],
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = keyProfile.id;
        } else if (cli.loggedIn) {
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-codex',
            kind: 'codex_cli',
            label: 'OpenAI Codex CLI',
            defaultModel: 'default',
            enabled: true,
            bindSlots: {
              fast_extract: 'default',
              deep_reasoning: 'default',
            },
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = 'prov-host-codex';
        } else if (keyProfile) {
          const modelId = keyProfile.defaultModel || 'gpt-4o';
          await options.modelRouter.updateSlotBindings({
            bindings: [
              { slot: 'fast_extract', providerId: keyProfile.id, modelId },
              { slot: 'deep_reasoning', providerId: keyProfile.id, modelId },
            ],
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = keyProfile.id;
        } else {
          return {
            ok: false,
            providerId: null,
            error: 'Codex 尚未登录账号或绑定有效 OpenAI 密钥。',
          };
        }
      } else if (hostId === 'antigravity') {
        const cli = await probeAntigravityCli(
          childEnv,
          onboarding?.antigravityAcp,
        );
        const builtInGeminiAvailable = Boolean(
          onboarding?.envDetected?.geminiApiKey ||
            envSource.GEMINI_API_KEY?.trim() ||
            onboarding?.envDetected?.vertexAdc,
        );
        const { geminiProfiles } = findAntigravityProfiles(
          providers,
          builtInGeminiAvailable,
        );
        const isAgyProfileVerified = (p: ProviderProfileDTO): boolean => {
          const allowKeylessBuiltIn =
            p.kind === 'vertex_adc'
              ? Boolean(
                  p.extraConfig?.hasCredentialsJson ||
                    onboarding?.envDetected?.vertexAdc,
                )
              : p.kind === 'gemini_api' && !normalizeOrigin(p.baseUrl)
                ? Boolean(
                    onboarding?.envDetected?.geminiApiKey ||
                      envSource.GEMINI_API_KEY?.trim(),
                  )
                : false;
          return isHostApiProfileVerified('antigravity', p, apiAuthLedger, {
            allowKeylessBuiltIn,
          });
        };
        const verifiedGeminiProfiles = geminiProfiles.filter(isAgyProfileVerified);
        const verifiedGeminiProfile = pickPrimaryKeyProfile(
          verifiedGeminiProfiles,
          pickActiveFrom(verifiedGeminiProfiles),
          'prov-host-agy-gemini',
          () => true,
        );
        if (opts?.prefer !== 'api' && cli.installed && cli.loggedIn) {
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-agy',
            kind: 'antigravity_acp',
            label: 'Google Antigravity (ACP)',
            defaultModel: 'gemini-4-hydrogen',
            enabled: true,
            bindSlots: {
              fast_extract: 'gemini-4-hydrogen',
              deep_reasoning: 'gemini-4-hydrogen',
            },
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = 'prov-host-agy';
        } else if (verifiedGeminiProfile && verifiedGeminiProfile.hasApiKey) {
          const deepModel = verifiedGeminiProfile.defaultModel || 'gemini-4-hydrogen';
          await options.modelRouter.updateSlotBindings({
            bindings: [
              {
                slot: 'multimodal_ingest',
                providerId: verifiedGeminiProfile.id,
                modelId: deepModel,
              },
              {
                slot: 'fast_extract',
                providerId: verifiedGeminiProfile.id,
                modelId: 'gemini-3.1-flash-lite',
              },
              {
                slot: 'deep_reasoning',
                providerId: verifiedGeminiProfile.id,
                modelId: deepModel,
              },
              {
                slot: 'embedding',
                providerId: verifiedGeminiProfile.id,
                modelId: 'gemini-embedding-2',
              },
            ],
          });
          targetProviderId = verifiedGeminiProfile.id;
        } else {
          const hasBuiltInGeminiKey = Boolean(
            onboarding?.envDetected?.geminiApiKey ||
              envSource.GEMINI_API_KEY?.trim(),
          );
          if (hasBuiltInGeminiKey) {
            const deepModel =
              verifiedGeminiProfile?.defaultModel || 'gemini-4-hydrogen';
            await options.modelRouter.upsertProviderProfile({
              id: 'prov-host-agy-gemini',
              kind: 'gemini_api',
              label: 'Google Antigravity (Gemini)',
              defaultModel: deepModel,
              enabled: true,
              bindSlots: {
                multimodal_ingest: deepModel,
                fast_extract: 'gemini-3.1-flash-lite',
                deep_reasoning: deepModel,
                embedding: 'gemini-embedding-2',
              },
            });
            await recordApiAuthOutcome('antigravity', {
              verified: true,
              providerId: 'prov-host-agy-gemini',
              maskedApiKey: null,
              normalizedOrigin: null,
              modelId: deepModel,
              verifiedAt: new Date().toISOString(),
            });
            targetProviderId = 'prov-host-agy-gemini';
          } else if (onboarding?.envDetected?.vertexAdc) {
            await options.modelRouter.upsertProviderProfile({
              id: 'prov-host-agy-gemini',
              kind: 'vertex_adc',
              label: 'Google Antigravity (Vertex AI)',
              defaultModel: 'gemini-4-hydrogen',
              enabled: true,
              bindSlots: {
                multimodal_ingest: 'gemini-4-hydrogen',
                fast_extract: 'gemini-3.1-flash-lite',
                deep_reasoning: 'gemini-4-hydrogen',
                embedding: 'gemini-embedding-2',
              },
            });
            await recordApiAuthOutcome('antigravity', {
              verified: true,
              providerId: 'prov-host-agy-gemini',
              maskedApiKey: null,
              normalizedOrigin: null,
              modelId: 'gemini-4-hydrogen',
              verifiedAt: new Date().toISOString(),
            });
            targetProviderId = 'prov-host-agy-gemini';
          } else {
            return {
              ok: false,
              providerId: null,
              error: 'Google Antigravity 尚未连接 ACP 或 Gemini 密钥。',
            };
          }
        }
      } else if (hostId === 'claude_code') {
        const { keyProfiles } = findClaudeProfiles(providers);
        const verifiedKeys = keyProfiles.filter((p) =>
          isHostApiProfileVerified('claude_code', p, apiAuthLedger),
        );
        const keyProfile = pickPrimaryKeyProfile(
          verifiedKeys,
          pickActiveFrom(verifiedKeys),
          'prov-host-claude',
          () => true,
        );
        const cli = await probeClaudeCodeStatus(childEnv);
        const preferKey =
          Boolean(keyProfile) &&
          (opts?.prefer === 'api' ||
            (opts?.prefer !== 'cli' &&
              (activeSlotIds.has(keyProfile!.id) || !cli.loggedIn)));

        if (preferKey && keyProfile) {
          const modelId = keyProfile.defaultModel || 'claude-sonnet-4-20250514';
          await options.modelRouter.updateSlotBindings({
            bindings: [
              { slot: 'fast_extract', providerId: keyProfile.id, modelId },
              { slot: 'deep_reasoning', providerId: keyProfile.id, modelId },
            ],
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = keyProfile.id;
        } else if (cli.loggedIn) {
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-claude-cli',
            kind: 'claude_cli',
            label: 'Claude Code CLI',
            defaultModel: 'default',
            enabled: true,
            bindSlots: {
              fast_extract: 'default',
              deep_reasoning: 'default',
            },
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = 'prov-host-claude-cli';
        } else if (keyProfile) {
          const modelId = keyProfile.defaultModel || 'claude-sonnet-4-20250514';
          await options.modelRouter.updateSlotBindings({
            bindings: [
              { slot: 'fast_extract', providerId: keyProfile.id, modelId },
              { slot: 'deep_reasoning', providerId: keyProfile.id, modelId },
            ],
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = keyProfile.id;
        } else {
          return {
            ok: false,
            providerId: null,
            error: 'Claude Code 尚未登录账号或绑定 Anthropic 密钥。',
          };
        }
      } else if (hostId === 'deepseek_harness') {
        const { keyProfiles } = findDeepSeekProfiles(providers);
        const verifiedKeys = keyProfiles.filter((p) =>
          isHostApiProfileVerified('deepseek_harness', p, apiAuthLedger),
        );
        const keyProfile = pickPrimaryKeyProfile(
          verifiedKeys,
          pickActiveFrom(verifiedKeys),
          'prov-host-deepseek',
          () => true,
        );
        const dshHarness = onboarding?.cliHarnesses?.find((h) => h.id === 'dsh');
        if (keyProfile && keyProfile.hasApiKey) {
          const modelId = keyProfile.defaultModel || 'deepseek-chat';
          await options.modelRouter.updateSlotBindings({
            bindings: [
              { slot: 'fast_extract', providerId: keyProfile.id, modelId },
              { slot: 'deep_reasoning', providerId: keyProfile.id, modelId },
            ],
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = keyProfile.id;
        } else if (dshHarness?.loggedIn && dshHarness?.ready) {
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-dsh-cli',
            kind: 'dsh_cli',
            label: 'DeepSeek Harness CLI',
            defaultModel: 'default',
            enabled: true,
            bindSlots: {
              fast_extract: 'default',
              deep_reasoning: 'default',
            },
          });
          await ensureCompanionGeminiSlots();
          targetProviderId = 'prov-host-dsh-cli';
        } else {
          return {
            ok: false,
            providerId: null,
            error: 'DeepSeek 尚未配置有效 API 密钥。',
          };
        }
      }

      const readBack = await options.modelRouter
        .getOnboardingStatus()
        .catch(() => null);
      const fastSlot = readBack?.slots?.fast_extract;
      const deepSlot = readBack?.slots?.deep_reasoning;
      const boundMatches = Boolean(
        targetProviderId &&
          deepSlot?.configured &&
          deepSlot.providerId === targetProviderId &&
          fastSlot?.configured &&
          fastSlot.providerId === targetProviderId,
      );
      if (!boundMatches) {
        return {
          ok: false,
          providerId: null,
          error: `模型路由未确认绑定 ${targetProviderId ?? hostId}，请检查对应凭据或 CLI 就绪状态。`,
        };
      }
      return { ok: true, providerId: targetProviderId };
    } catch (err) {
      return {
        ok: false,
        providerId: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function buildHostState(
    spec: HostPluginConfigSpec,
    anchorRepoRoot?: string,
    opts?: { preloadedOnboarding?: ModelOnboardingStatus | null },
  ): Promise<HostAgentLiveState> {
    const childEnv = buildChildEnv();
    const [deployment, apiAuthLedger, onboarding] = await Promise.all([
      inspectDeploymentAndHandshake(spec, childEnv, anchorRepoRoot),
      readApiAuthLedger(),
      opts?.preloadedOnboarding !== undefined
        ? Promise.resolve(opts.preloadedOnboarding)
        : options.modelRouter
          ? options.modelRouter.getOnboardingStatus().catch(() => null)
          : Promise.resolve(null),
    ]);
    const {
      pluginConfigured,
      handshakeVerified,
      verifiedAt,
      handshakeError,
    } = deployment;
    const unverifiedStatusLabel = handshakeError
      ? 'MCP 自检未通过'
      : 'MCP 待自检验证';
    const unverifiedDetail = handshakeError
      ? `配置已写入 ${spec.configPath}，但本地 MCP stdio initialize 握手自检未通过：${handshakeError}`
      : `配置文件 ${spec.configPath} 已存在，请重新执行一键部署完成 MCP stdio 握手验证。`;
    const providers = onboarding?.providers ?? [];
    const orderedConfiguredSlotProviders: string[] = [];
    if (
      onboarding?.slots?.deep_reasoning?.configured &&
      onboarding.slots.deep_reasoning.providerId
    ) {
      orderedConfiguredSlotProviders.push(onboarding.slots.deep_reasoning.providerId);
    }
    if (
      onboarding?.slots?.fast_extract?.configured &&
      onboarding.slots.fast_extract.providerId
    ) {
      orderedConfiguredSlotProviders.push(onboarding.slots.fast_extract.providerId);
    }
    const configuredSlotProviderIds = new Set(
      orderedConfiguredSlotProviders.length > 0
        ? orderedConfiguredSlotProviders
        : Object.values(onboarding?.slots ?? {})
            .filter((s) => Boolean(s?.configured && s?.providerId))
            .map((s) => s!.providerId!),
    );
    const pickActiveProviderId = (
      candidates: ReadonlyArray<string | null | undefined>,
    ): string | null => {
      for (const slotProvId of orderedConfiguredSlotProviders) {
        if (candidates.includes(slotProvId)) {
          return slotProvId;
        }
      }
      for (const candidate of candidates) {
        if (candidate && configuredSlotProviderIds.has(candidate)) {
          return candidate;
        }
      }
      return null;
    };

    const buildMatchedSummaries = (
      keyProfiles: ReadonlyArray<ProviderProfileDTO>,
      cliProfiles: ReadonlyArray<ProviderProfileDTO>,
      isVerified: (p: ProviderProfileDTO) => boolean,
      activeProviderId: string | null,
    ): HostMatchedProfileSummary[] => {
      const seen = new Set<string>();
      const out: HostMatchedProfileSummary[] = [];
      for (const p of keyProfiles) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(
          toHostMatchedProfileSummary(p, isVerified(p), activeProviderId),
        );
      }
      for (const p of cliProfiles) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(toHostMatchedProfileSummary(p, false, activeProviderId));
      }
      return out;
    };

    const sessionSnap = getSessionSnapshot(spec.id);

    if (spec.id === 'codex') {
      const cli = await probeCodexCli(childEnv);
      const { cliProfiles, keyProfiles } = findCodexProfiles(providers);
      const activeProviderId = pickActiveProviderId([
        ...keyProfiles.map((p) => p.id),
        ...cliProfiles.map((p) => p.id),
        'cli:codex',
      ]);
      const boundInRouter = Boolean(activeProviderId);
      const isKeyVerified = (p: ProviderProfileDTO) =>
        isHostApiProfileVerified('codex', p, apiAuthLedger);
      const keyProfile = pickPrimaryKeyProfile(
        keyProfiles,
        activeProviderId,
        'prov-host-codex-key',
        isKeyVerified,
      );
      const activeMatchedKey = activeProviderId
        ? keyProfiles.find((p) => p.id === activeProviderId)
        : undefined;
      const hasStoredKey = keyProfiles.some((p) => Boolean(p.hasApiKey));
      const apiVerified = activeMatchedKey
        ? isKeyVerified(activeMatchedKey)
        : keyProfiles.some(isKeyVerified);
      const cliLoggedIn = Boolean(cli.loggedIn);
      const loggedIn = cliLoggedIn || apiVerified;
      const ready = pluginConfigured && handshakeVerified && loggedIn;
      const matchedProfiles = buildMatchedSummaries(
        keyProfiles,
        cliProfiles,
        isKeyVerified,
        activeProviderId,
      );

      if (cliLoggedIn && sessionSnap?.active) {
        clearSession('codex');
      }

      const statusLabel = ready
        ? boundInRouter
          ? '已就绪 · 当前引擎'
          : '已就绪 · 账号已连接'
        : pluginConfigured
          ? !handshakeVerified
            ? unverifiedStatusLabel
            : '已部署 · 待登录账号'
          : '点击一键部署';

      const usingKeyDetails =
        Boolean(keyProfile) &&
        apiVerified &&
        (activeProviderId === keyProfile!.id || !cliLoggedIn);

      return {
        id: 'codex',
        name: 'OpenAI Codex CLI',
        shortName: 'Codex CLI',
        accountProviderName: 'OpenAI / ChatGPT',
        tagline: '自动配置 Codex 工作区插件，并在当前页面登录你的 ChatGPT / OpenAI 账号',
        pluginConfigured,
        cliInstalled: cli.installed,
        loggedIn,
        boundInRouter,
        ready,
        handshakeVerified,
        mcpHandshakeVerified: handshakeVerified,
        verifiedAt,
        cliLoggedIn,
        apiVerified,
        hasStoredKey,
        activeProviderId,
        accounts: matchedProfiles,
        matchedProfiles,
        restartHint: buildRestartHint(
          'Codex CLI',
          false,
          pluginConfigured,
          handshakeVerified,
        ),
        handshakeError,
        statusLabel,
        detailMessage:
          pluginConfigured && !handshakeVerified
            ? unverifiedDetail
            : usingKeyDetails
              ? '已通过 OpenAI 密钥连接并写入 Codex 插件配置。'
              : cli.detail,
        supportsAutoCliInstall: true,
        supportsBrowserLogin: true,
        supportsApiKeyLogin: true,
        supportsRouterBinding: true,
        supportsAccountLogin: true,
        apiKeyLabel: 'OpenAI API Key（可选免终端直连）',
        apiKeyPlaceholder: 'sk-proj-...',
        apiKeyPortalUrl: 'https://platform.openai.com/api-keys',
        defaultModel:
          usingKeyDetails && keyProfile?.defaultModel
            ? keyProfile.defaultModel
            : 'default',
        fallbackInstallCommand: 'npm install -g @openai/codex && codex login',
        fallbackLoginCommand: 'codex login',
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: cliLoggedIn ? null : getSessionSnapshot('codex'),
      };
    }

    if (spec.id === 'antigravity') {
      const cli = await probeAntigravityCli(
        childEnv,
        onboarding?.antigravityAcp,
      );
      const builtInGeminiAvailable = Boolean(
        onboarding?.envDetected?.geminiApiKey ||
          envSource.GEMINI_API_KEY?.trim() ||
          onboarding?.envDetected?.vertexAdc,
      );
      const { cliProfiles, geminiProfiles } = findAntigravityProfiles(
        providers,
        builtInGeminiAvailable,
      );
      const activeProviderId = pickActiveProviderId([
        ...geminiProfiles.map((p) => p.id),
        ...cliProfiles.map((p) => p.id),
        'cli:agy',
      ]);
      const boundInRouter = Boolean(activeProviderId);
      const isAgyKeyVerified = (p: ProviderProfileDTO): boolean => {
        const allowKeylessBuiltIn =
          p.kind === 'vertex_adc'
            ? Boolean(
                p.extraConfig?.hasCredentialsJson ||
                  onboarding?.envDetected?.vertexAdc,
              )
            : p.kind === 'gemini_api' && !normalizeOrigin(p.baseUrl)
              ? Boolean(
                  onboarding?.envDetected?.geminiApiKey ||
                    envSource.GEMINI_API_KEY?.trim(),
                )
              : false;
        return isHostApiProfileVerified('antigravity', p, apiAuthLedger, {
          allowKeylessBuiltIn,
        });
      };
      const geminiProfile = pickPrimaryKeyProfile(
        geminiProfiles,
        activeProviderId,
        'prov-host-agy-gemini',
        isAgyKeyVerified,
      );
      const activeMatchedKey = activeProviderId
        ? geminiProfiles.find((p) => p.id === activeProviderId)
        : undefined;
      const hasStoredKey = geminiProfiles.some((p) => Boolean(p.hasApiKey));
      const apiVerified = activeMatchedKey
        ? isAgyKeyVerified(activeMatchedKey)
        : geminiProfiles.some(isAgyKeyVerified);
      const cliLoggedIn = Boolean(cli.loggedIn);
      const loggedIn = cliLoggedIn || apiVerified;
      const ready = pluginConfigured && handshakeVerified && loggedIn;
      const matchedProfiles = buildMatchedSummaries(
        geminiProfiles,
        cliProfiles,
        isAgyKeyVerified,
        activeProviderId,
      );

      if (loggedIn && sessionSnap?.active) {
        clearSession('antigravity');
      }

      const statusLabel = ready
        ? boundInRouter
          ? '已就绪 · 当前引擎'
          : '已就绪 · Antigravity 已连接'
        : pluginConfigured
          ? !handshakeVerified
            ? unverifiedStatusLabel
            : builtInGeminiAvailable
              ? '插件已就绪 · 可一键启用'
              : cli.installed
                ? '已部署 · 待登录账号'
                : '插件已就绪 · 待连接密钥或客户端'
          : '点击一键部署';

      const detailMessage =
        pluginConfigured && !handshakeVerified
          ? unverifiedDetail
          : apiVerified && !cliLoggedIn
            ? geminiProfile?.hasApiKey
              ? '已通过 Google Gemini 密钥直连，并自动部署好 Antigravity MCP 与研究技能。'
              : '已自动部署 Antigravity MCP 与研究技能，并启用内置 Gemini 深度推理引擎。'
            : !cli.installed && builtInGeminiAvailable
              ? '点击下方一键按钮即可自动部署 Antigravity 配置并启用 Google Gemini 引擎（无需安装本机客户端）。'
              : cli.detail;

      return {
        id: 'antigravity',
        name: 'Google Antigravity',
        shortName: 'Antigravity',
        accountProviderName: 'Google Antigravity',
        tagline: '一键写入 Antigravity MCP 与研究技能，支持内置 Gemini、API Key 或官方 ACP 直连',
        pluginConfigured,
        cliInstalled: cli.installed,
        loggedIn,
        boundInRouter,
        ready,
        handshakeVerified,
        mcpHandshakeVerified: handshakeVerified,
        verifiedAt,
        cliLoggedIn,
        apiVerified,
        hasStoredKey,
        activeProviderId,
        accounts: matchedProfiles,
        matchedProfiles,
        restartHint: buildRestartHint(
          'Antigravity',
          false,
          pluginConfigured,
          handshakeVerified,
        ),
        handshakeError,
        statusLabel,
        detailMessage,
        supportsAutoCliInstall: false,
        supportsBrowserLogin: true,
        supportsApiKeyLogin: true,
        supportsRouterBinding: true,
        supportsAccountLogin: true,
        apiKeyLabel: 'Google Gemini API Key（可选免客户端直连）',
        apiKeyPlaceholder: 'AIzaSy...',
        apiKeyPortalUrl: 'https://aistudio.google.com/apikey',
        defaultModel: geminiProfile?.defaultModel || 'gemini-4-hydrogen',
        fallbackInstallCommand: 'agy acp --login',
        fallbackLoginCommand: 'agy acp --login',
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: loggedIn ? null : getSessionSnapshot('antigravity'),
      };
    }

    if (spec.id === 'claude_code') {
      const cli = await probeClaudeCodeStatus(childEnv);
      const { cliProfiles, keyProfiles } = findClaudeProfiles(providers);
      const activeProviderId = pickActiveProviderId([
        ...keyProfiles.map((p) => p.id),
        ...cliProfiles.map((p) => p.id),
        'cli:claude',
      ]);
      const boundInRouter = Boolean(activeProviderId);
      const isKeyVerified = (p: ProviderProfileDTO) =>
        isHostApiProfileVerified('claude_code', p, apiAuthLedger);
      const keyProfile = pickPrimaryKeyProfile(
        keyProfiles,
        activeProviderId,
        'prov-host-claude',
        isKeyVerified,
      );
      const activeMatchedKey = activeProviderId
        ? keyProfiles.find((p) => p.id === activeProviderId)
        : undefined;
      const hasStoredKey = keyProfiles.some((p) => Boolean(p.hasApiKey));
      const apiVerified = activeMatchedKey
        ? isKeyVerified(activeMatchedKey)
        : keyProfiles.some(isKeyVerified);
      const cliLoggedIn = Boolean(cli.loggedIn);
      const loggedIn = cliLoggedIn || apiVerified;
      const ready = pluginConfigured && handshakeVerified && loggedIn;
      const matchedProfiles = buildMatchedSummaries(
        keyProfiles,
        cliProfiles,
        isKeyVerified,
        activeProviderId,
      );

      if (cliLoggedIn && sessionSnap?.active) {
        clearSession('claude_code');
      }

      const statusLabel = ready
        ? boundInRouter
          ? '已就绪 · 当前引擎'
          : '已就绪 · Claude 已连接'
        : pluginConfigured
          ? !handshakeVerified
            ? unverifiedStatusLabel
            : '已部署 · 待登录账号'
          : '点击一键部署';

      const usingKeyDetails =
        Boolean(keyProfile) &&
        apiVerified &&
        (activeProviderId === keyProfile!.id || !cliLoggedIn);

      return {
        id: 'claude_code',
        name: 'Claude Code',
        shortName: 'Claude Code',
        accountProviderName: 'Anthropic Claude',
        tagline: '一键生成项目级 MCP 与 `/fieldnotes` 技能，并在页面内登录 Claude 账号',
        pluginConfigured,
        cliInstalled: cli.installed,
        loggedIn,
        boundInRouter,
        ready,
        handshakeVerified,
        mcpHandshakeVerified: handshakeVerified,
        verifiedAt,
        cliLoggedIn,
        apiVerified,
        hasStoredKey,
        activeProviderId,
        accounts: matchedProfiles,
        matchedProfiles,
        restartHint: buildRestartHint(
          'Claude Code',
          false,
          pluginConfigured,
          handshakeVerified,
        ),
        handshakeError,
        statusLabel,
        detailMessage:
          pluginConfigured && !handshakeVerified
            ? unverifiedDetail
            : usingKeyDetails
              ? '已通过 Anthropic 账号密钥完成连接，并部署好 Claude Code 插件。'
              : cli.detail,
        supportsAutoCliInstall: true,
        supportsBrowserLogin: true,
        supportsApiKeyLogin: true,
        supportsRouterBinding: true,
        supportsAccountLogin: true,
        apiKeyLabel: 'Anthropic API Key（可选直接登录）',
        apiKeyPlaceholder: 'sk-ant-...',
        apiKeyPortalUrl: 'https://console.anthropic.com/settings/keys',
        defaultModel:
          usingKeyDetails && keyProfile?.defaultModel
            ? keyProfile.defaultModel
            : cliLoggedIn
              ? 'default'
              : keyProfile?.defaultModel || 'claude-sonnet-4-20250514',
        fallbackInstallCommand:
          'npm install -g @anthropic-ai/claude-code && claude auth login',
        fallbackLoginCommand: 'claude auth login',
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: cliLoggedIn ? null : getSessionSnapshot('claude_code'),
      };
    }

    if (spec.id === 'cindy' || spec.id === 'cursor') {
      const isCindy = spec.id === 'cindy';
      const displayName = isCindy ? 'Cindy' : 'Cursor';
      const cliInstalled = probeExternalEditorHostInstalled(spec.id, childEnv);
      const ready = pluginConfigured && handshakeVerified;
      return {
        id: spec.id,
        name: displayName,
        shortName: displayName,
        accountProviderName: isCindy ? 'Cindy Agent' : 'Cursor Agent',
        tagline: isCindy
          ? '一键配置 Cindy MCP 与研究技能包，共享本地数据目录，仅 MCP 接入。'
          : '一键配置 Cursor 工作区 MCP 与研究技能包，即刻在 Agent 面板联动研究。',
        pluginConfigured,
        cliInstalled,
        loggedIn: false,
        boundInRouter: false,
        ready,
        handshakeVerified,
        mcpHandshakeVerified: handshakeVerified,
        verifiedAt,
        cliLoggedIn: false,
        apiVerified: false,
        hasStoredKey: false,
        activeProviderId: null,
        accounts: [],
        matchedProfiles: [],
        restartHint: buildRestartHint(
          displayName,
          true,
          pluginConfigured,
          handshakeVerified,
        ),
        handshakeError,
        statusLabel: ready
          ? '已部署 · MCP + Skill（仅 MCP 接入）'
          : pluginConfigured
            ? unverifiedStatusLabel
            : '点击一键部署',
        detailMessage: ready
          ? `${displayName} 配置文件与 SKILL.md 已写入且 MCP 握手自检通过（仅 MCP 接入，重启/刷新 ${displayName} 后即可调用全部 FieldNotes 研究工具）。`
          : pluginConfigured
            ? unverifiedDetail
            : `支持一键写入 ${spec.configPath} 与研究 SKILL.md（仅 MCP 接入），无需账号登录。`,
        supportsAutoCliInstall: false,
        supportsBrowserLogin: false,
        supportsApiKeyLogin: false,
        supportsRouterBinding: false,
        supportsAccountLogin: false,
        apiKeyLabel: `${displayName} API Key`,
        apiKeyPlaceholder: 'sk-...',
        apiKeyPortalUrl: null,
        defaultModel: 'host-agent-session',
        fallbackInstallCommand: `npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp`,
        fallbackLoginCommand: `npm run plugin:install -- --host=${spec.id}`,
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: null,
      };
    }

    // deepseek_harness
    const { cliProfiles: dshCliProfiles, keyProfiles: dsKeyProfiles } =
      findDeepSeekProfiles(providers);
    const dshHarness = onboarding?.cliHarnesses?.find((h) => h.id === 'dsh');
    const cliLoggedIn = Boolean(dshHarness?.loggedIn && dshHarness?.ready);
    const activeProviderId = pickActiveProviderId([
      ...dsKeyProfiles.map((p) => p.id),
      ...dshCliProfiles.map((p) => p.id),
      'cli:dsh',
    ]);
    const boundInRouter = Boolean(activeProviderId);
    const isDsKeyVerified = (p: ProviderProfileDTO) =>
      isHostApiProfileVerified('deepseek_harness', p, apiAuthLedger);
    const dsKeyProfile = pickPrimaryKeyProfile(
      dsKeyProfiles,
      activeProviderId,
      'prov-host-deepseek',
      isDsKeyVerified,
    );
    const activeMatchedKey = activeProviderId
      ? dsKeyProfiles.find((p) => p.id === activeProviderId)
      : undefined;
    const hasStoredKey = dsKeyProfiles.some((p) => Boolean(p.hasApiKey));
    const apiVerified = activeMatchedKey
      ? isDsKeyVerified(activeMatchedKey)
      : dsKeyProfiles.some(isDsKeyVerified);
    const loggedIn = cliLoggedIn || apiVerified;
    const ready = pluginConfigured && handshakeVerified && loggedIn;
    const matchedProfiles = buildMatchedSummaries(
      dsKeyProfiles,
      dshCliProfiles,
      isDsKeyVerified,
      activeProviderId,
    );

    return {
      id: 'deepseek_harness',
      name: 'DeepSeek',
      shortName: 'DeepSeek',
      accountProviderName: 'DeepSeek 开放平台',
      tagline: '一键部署 DeepSeek Harness 插件并连接你的 DeepSeek 账号，无需命令行配置',
      pluginConfigured,
      cliInstalled: Boolean(dshHarness?.installed ?? true),
      loggedIn,
      boundInRouter,
      ready,
      handshakeVerified,
      mcpHandshakeVerified: handshakeVerified,
      verifiedAt,
      cliLoggedIn,
      apiVerified,
      hasStoredKey,
      activeProviderId,
      accounts: matchedProfiles,
      matchedProfiles,
      restartHint: buildRestartHint(
        'DeepSeek',
        false,
        pluginConfigured,
        handshakeVerified,
      ),
      handshakeError,
      statusLabel: ready
        ? boundInRouter
          ? '已就绪 · 当前引擎'
          : '已就绪 · DeepSeek 已连接'
        : pluginConfigured
          ? !handshakeVerified
            ? unverifiedStatusLabel
            : '已部署 · 待绑定账号'
          : '点击一键部署',
      detailMessage:
        pluginConfigured && !handshakeVerified
          ? unverifiedDetail
          : ready
            ? apiVerified
              ? `DeepSeek 账号已连接（${dsKeyProfile?.defaultModel ?? 'deepseek-chat'}），插件与内置引擎均已生效。`
              : 'DeepSeek Harness CLI 已登录并就绪，插件与内置引擎均已生效。'
            : '插件支持零命令行一键部署，输入你的 DeepSeek 账号密钥即可完成登录。',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: true,
      supportsRouterBinding: true,
      supportsAccountLogin: true,
      apiKeyLabel: 'DeepSeek 账号密钥 (API Key)',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: 'https://platform.deepseek.com/api_keys',
      defaultModel: dsKeyProfile?.defaultModel || 'deepseek-chat',
      fallbackInstallCommand: 'npm run plugin:install -- --host=deepseek_harness',
      fallbackLoginCommand: 'npm run plugin:install -- --host=deepseek_harness',
      configPath: spec.configPath,
      skillInstallPath: spec.skillInstallPath,
      loginSession: null,
    };
  }

  async function spawnInteractiveCliLogin(
    hostId: 'codex' | 'antigravity' | 'claude_code',
    bin: string,
    argsList: string[][],
    childEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    clearSession(hostId);

    const chosenArgs = argsList[0]!;
    const state: ActiveLoginProcess = {
      hostId,
      child: null,
      buffer: '',
      authUrl: null,
      userCode: null,
      acceptsCodeInput: false,
      error: null,
      startedAt: new Date().toISOString(),
      exited: false,
      timer: null,
    };
    activeSessions.set(hostId, state);

    await new Promise<void>((resolveInitial) => {
      let settled = false;
      const finishWait = () => {
        if (!settled) {
          settled = true;
          resolveInitial();
        }
      };

      let child: ChildProcess;
      try {
        const spawnTarget =
          spawnFn === spawn
            ? resolveCliSpawnTarget(bin, chosenArgs, { env: childEnv })
            : null;
        const command = spawnTarget ? spawnTarget.command : bin;
        const finalArgs = spawnTarget ? spawnTarget.args : chosenArgs;
        const mergedEnv = {
          ...childEnv,
          ...(spawnTarget?.extraEnv ?? {}),
          BROWSER: 'true',
        };
        child = spawnFn(command, finalArgs, {
          env: mergedEnv,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        state.exited = true;
        state.error = err instanceof Error ? err.message : String(err);
        finishWait();
        return;
      }

      state.child = child;

      const onChunk = (chunk: Buffer | string) => {
        state.buffer = `${state.buffer}${chunk.toString()}`.slice(-16_384);
        const parsed = parseCliAuthOutput(state.buffer);
        if (parsed.authUrl) state.authUrl = parsed.authUrl;
        if (parsed.userCode) state.userCode = parsed.userCode;
        if (parsed.acceptsCodeInput) state.acceptsCodeInput = true;
        if (state.authUrl || state.userCode) {
          finishWait();
        }
      };

      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);

      child.on('error', (err) => {
        state.exited = true;
        state.error = err.message;
        finishWait();
      });

      child.on('exit', (code) => {
        state.exited = true;
        if (code === 0) {
          void autoBindInRouterIfEligible(hostId, { prefer: 'cli' });
        } else if (
          code !== 0 &&
          argsList.length > 1 &&
          /unknown option|unrecognized|invalid argument|unknown command/i.test(
            state.buffer,
          )
        ) {
          // Fallback to secondary CLI login args (e.g. `codex login` when `--device-auth` unsupported)
          void spawnInteractiveCliLogin(
            hostId,
            bin,
            argsList.slice(1),
            childEnv,
          ).then(finishWait);
          return;
        }
        finishWait();
      });

      // Resolve initial HTTP request once URL prints or after 1.8s max so UI stays snappy
      const initialWait = setTimeout(finishWait, 1_800);
      initialWait.unref?.();

      state.timer = setTimeout(() => {
        clearSession(hostId);
      }, 5 * 60 * 1000);
      state.timer.unref?.();
    });
  }

  return {
    isValidHostId(raw: unknown): raw is SupportedPluginHostId {
      return (
        typeof raw === 'string' &&
        (SUPPORTED_PLUGIN_HOSTS as ReadonlyArray<string>).includes(raw)
      );
    },

    async getHostsStatus(serverOrigin: string): Promise<HostsStatusResponse> {
      const ppConfigured = envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null;
      const guide = buildGuide(serverOrigin, { ensureLaunchers: false });

      const onboarding = options.modelRouter
        ? await options.modelRouter.getOnboardingStatus().catch(() => null)
        : null;
      const hosts = await Promise.all(
        guide.hosts.map((spec) =>
          buildHostState(spec, guide.repoRoot, {
            preloadedOnboarding: onboarding,
          }),
        ),
      );

      return {
        serverOrigin: guide.serverOrigin,
        mcpEndpointUrl: guide.mcpEndpointUrl,
        ppStructureUrl:
          guide.ppStructureConfiguredUrl ?? guide.ppStructureDefaultUrl,
        ppStructureConfigured: Boolean(ppConfigured),
        runtimeEnvironment: isCloudAiStudio ? 'cloud_aistudio' : 'local',
        builtInGeminiReady: Boolean(onboarding?.envDetected?.geminiApiKey),
        hosts,
      };
    },

    async getSingleHostState(
      hostId: SupportedPluginHostId,
      serverOrigin: string,
    ): Promise<HostAgentLiveState> {
      const guide = buildGuide(serverOrigin, { ensureLaunchers: false });
      const spec = guide.hosts.find((h) => h.id === hostId);
      if (!spec) {
        throw new Error(`Unsupported host "${hostId}".`);
      }
      return buildHostState(spec, guide.repoRoot);
    },

    async setupHost(
      hostId: SupportedPluginHostId,
      serverOrigin: string,
      opts?: { autoInstallCli?: boolean; activateInRouter?: boolean },
    ): Promise<HostSetupResponse> {
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const { spec, configDest, skillDest, anchorRepoRoot } =
        await deployPluginFiles(hostId, serverOrigin);
      const childEnv = buildChildEnv();

      let handshakeResult: { ok: boolean; error: string | null } | null = null;
      if (verifyMcpHandshakeEnabled) {
        handshakeResult = await runAndPersistHandshake({
          hostId,
          spec,
          configDest,
          skillDest,
          anchorRepoRoot,
          serverOrigin,
          childEnv,
        });
      }

      let installFailedMessage: string | null = null;
      const npmPkg = NPM_INSTALLABLE_PACKAGES[hostId];

      if (
        (!handshakeResult || handshakeResult.ok) &&
        opts?.autoInstallCli &&
        npmPkg
      ) {
        await fs
          .mkdir(localCliPrefix, { recursive: true, mode: 0o700 })
          .catch(() => undefined);
        const installRes = await execRunner(
          'npm',
          [
            'install',
            '--prefix',
            localCliPrefix,
            '--no-audit',
            '--no-fund',
            '--loglevel=error',
            npmPkg,
          ],
          { timeoutMs: 45_000, env: childEnv },
        );
        if (!installRes.ok) {
          installFailedMessage =
            '插件配置已就绪，但当前环境自动安装 CLI 受限；你可以直接在页面内用密钥连接，或在终端运行下方备用安装命令。';
        }
      }

      const isMcpOnlyHost = hostId === 'cindy' || hostId === 'cursor';
      const stateAfter = await buildHostState(spec, anchorRepoRoot);
      let explicitBindResult: {
        ok: boolean;
        providerId: string | null;
        error?: string;
      } | null = null;

      if ((!handshakeResult || handshakeResult.ok) && !isMcpOnlyHost) {
        if (opts?.activateInRouter === true) {
          explicitBindResult = await autoBindInRouterIfEligible(hostId);
        } else if (opts?.activateInRouter === false) {
          // Strict B11: never perform silent fallback router binding when activateInRouter === false.
        } else if (stateAfter.loggedIn) {
          await autoBindInRouterIfEligible(hostId);
        }
      }
      const finalState = await buildHostState(spec, anchorRepoRoot);

      if (handshakeResult && !handshakeResult.ok) {
        const errMsg =
          handshakeResult.error ?? 'MCP stdio initialize handshake failed';
        const failedHost: HostAgentLiveState = {
          ...finalState,
          ready: false,
          statusLabel: 'MCP 自检未通过',
          detailMessage: `配置已写入 ${spec.configPath}，但本地 MCP stdio initialize 握手自检未通过：${errMsg}`,
          handshakeVerified: false,
          mcpHandshakeVerified: false,
          verifiedAt: null,
          restartRequired: true,
          handshakeError: errMsg,
        };
        return {
          ok: false,
          fallbackRequired: true,
          handshakeVerified: false,
          restartRequired: true,
          handshakeError: errMsg,
          boundInRouter: isMcpOnlyHost ? false : failedHost.boundInRouter,
          providerId: isMcpOnlyHost ? null : (failedHost.activeProviderId ?? null),
          verifiedAt: null,
          message: `${finalState.shortName} 配置已写入，但本地 MCP stdio initialize 握手自检未通过（${errMsg}）。`,
          host: failedHost,
        };
      }

      const verifiedHost: HostAgentLiveState = {
        ...finalState,
        boundInRouter: isMcpOnlyHost ? false : finalState.boundInRouter,
        activeProviderId: isMcpOnlyHost ? null : (finalState.activeProviderId ?? null),
        handshakeVerified: finalState.handshakeVerified,
        mcpHandshakeVerified: finalState.handshakeVerified,
        restartRequired: true,
        handshakeError: finalState.handshakeError,
      };

      if (
        !isMcpOnlyHost &&
        opts?.activateInRouter === true &&
        explicitBindResult &&
        (!explicitBindResult.ok || !verifiedHost.boundInRouter)
      ) {
        return {
          ok: false,
          fallbackRequired: false,
          handshakeVerified: verifiedHost.handshakeVerified,
          restartRequired: true,
          handshakeError: null,
          boundInRouter: false,
          providerId: null,
          verifiedAt: verifiedHost.verifiedAt ?? null,
          message:
            explicitBindResult.error ||
            `无法将 ${verifiedHost.shortName} 设为当前引擎，请先完成账号登录或密钥验证。`,
          host: verifiedHost,
        };
      }

      if (installFailedMessage) {
        return {
          ok: false,
          fallbackRequired: true,
          handshakeVerified: verifiedHost.handshakeVerified,
          restartRequired: true,
          handshakeError: null,
          boundInRouter: verifiedHost.boundInRouter,
          providerId: isMcpOnlyHost ? null : (verifiedHost.activeProviderId ?? null),
          verifiedAt: verifiedHost.verifiedAt ?? null,
          message: installFailedMessage,
          host: verifiedHost,
        };
      }

      if (opts?.autoInstallCli && !verifiedHost.cliInstalled) {
        return {
          ok: false,
          fallbackRequired: true,
          handshakeVerified: verifiedHost.handshakeVerified,
          restartRequired: true,
          handshakeError: null,
          boundInRouter: verifiedHost.boundInRouter,
          providerId: isMcpOnlyHost ? null : (verifiedHost.activeProviderId ?? null),
          verifiedAt: verifiedHost.verifiedAt ?? null,
          message:
            '插件与技能已自动配置好，但未检测到本机客户端；请在终端执行下方命令完成安装。',
          host: verifiedHost,
        };
      }

      return {
        ok: true,
        fallbackRequired: false,
        handshakeVerified: verifiedHost.handshakeVerified,
        restartRequired: true,
        handshakeError: null,
        boundInRouter: isMcpOnlyHost ? false : verifiedHost.boundInRouter,
        providerId: isMcpOnlyHost ? null : (verifiedHost.activeProviderId ?? null),
        verifiedAt: verifiedHost.verifiedAt ?? null,
        message: isMcpOnlyHost
          ? `${verifiedHost.shortName} MCP 与研究技能已写入且本地 MCP 握手自检通过（仅 MCP 接入，重启/刷新宿主客户端后生效 · Configured & MCP handshake verified, restart host to load）。`
          : verifiedHost.ready
            ? verifiedHost.boundInRouter
              ? `${verifiedHost.shortName} 配置已写入且本地 MCP 握手自检通过，已设为当前引擎（重启/刷新宿主客户端后生效 · Configured & MCP handshake verified, restart host to load）。`
              : `${verifiedHost.shortName} 配置已写入且本地 MCP 握手自检通过（重启/刷新宿主客户端后生效 · Configured & MCP handshake verified, restart host to load）。`
            : `${verifiedHost.shortName} 插件已写入且本地 MCP 握手自检通过（重启/刷新宿主客户端并在页面登录账号后生效 · Configured & MCP handshake verified, restart host to load）。`,
        host: verifiedHost,
      };
    },

    async loginHost(
      hostId: SupportedPluginHostId,
      serverOrigin: string,
      req: HostLoginRequest,
    ): Promise<HostLoginResponse> {
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const { spec, configDest, skillDest, anchorRepoRoot } =
        await deployPluginFiles(hostId, serverOrigin);
      const childEnv = buildChildEnv();

      if (verifyMcpHandshakeEnabled) {
        const inspect = await inspectDeploymentAndHandshake(
          spec,
          childEnv,
          anchorRepoRoot,
        );
        if (!inspect.handshakeVerified) {
          const hs = await runAndPersistHandshake({
            hostId,
            spec,
            configDest,
            skillDest,
            anchorRepoRoot,
            serverOrigin,
            childEnv,
          });
          if (!hs.ok) {
            const failedState = await buildHostState(spec, anchorRepoRoot);
            const errMsg =
              hs.error ?? 'MCP stdio initialize handshake failed';
            return {
              ok: false,
              verified: false,
              boundInRouter: false,
              providerId: null,
              cliLoggedIn: Boolean(failedState.cliLoggedIn),
              apiVerified: false,
              mcpHandshakeVerified: false,
              fallbackRequired: true,
              handshakeVerified: false,
              restartRequired: true,
              handshakeError: errMsg,
              message: `${failedState.shortName} 配置已写入，但本地 MCP stdio initialize 握手自检未通过（${errMsg}）。`,
              host: {
                ...failedState,
                ready: false,
                statusLabel: 'MCP 自检未通过',
                detailMessage: `配置已写入 ${spec.configPath}，但本地 MCP stdio initialize 握手自检未通过：${errMsg}`,
                handshakeVerified: false,
                mcpHandshakeVerified: false,
                verifiedAt: null,
                restartRequired: true,
                handshakeError: errMsg,
              },
            };
          }
        }
      }

      if (hostId === 'cindy' || hostId === 'cursor') {
        const state = await buildHostState(spec, anchorRepoRoot);
        return {
          ok: state.ready,
          verified: state.ready,
          boundInRouter: false,
          providerId: null,
          cliLoggedIn: false,
          apiVerified: false,
          mcpHandshakeVerified: state.handshakeVerified,
          fallbackRequired: !state.ready,
          handshakeVerified: state.handshakeVerified,
          restartRequired: true,
          handshakeError: state.handshakeError,
          message: state.ready
            ? `${state.shortName} MCP 与研究技能包已自动配置完成（仅 MCP 接入，重启/刷新宿主客户端后生效）。`
            : `${state.shortName} MCP 配置已写入，但尚未完成握手自检验证。`,
          host: state,
        };
      }

      const buildFailedLoginResponse = async (params: {
        message: string;
        cliLoggedIn: boolean;
        fallbackRequired?: boolean;
      }): Promise<HostLoginResponse> => {
        const preservedState = await buildHostState(spec, anchorRepoRoot);
        return {
          ok: false,
          verified: false,
          boundInRouter: false,
          providerId: null,
          cliLoggedIn: params.cliLoggedIn,
          apiVerified: false,
          mcpHandshakeVerified: preservedState.handshakeVerified,
          fallbackRequired: params.fallbackRequired ?? false,
          handshakeVerified: preservedState.handshakeVerified,
          restartRequired: preservedState.pluginConfigured,
          handshakeError: preservedState.handshakeError,
          message: params.message,
          host: preservedState,
        };
      };

      const runSafeTestConnection = async (
        input: Parameters<NonNullable<typeof options.modelRouter>['testProviderConnection']>[0],
      ): Promise<{ ok: boolean; latencyMs: number; message: string }> => {
        if (!options.modelRouter) {
          return { ok: false, latencyMs: 0, message: '模型路由服务未初始化。' };
        }
        try {
          const res = await options.modelRouter.testProviderConnection(input);
          return {
            ok: Boolean(res.ok),
            latencyMs: res.latencyMs ?? 0,
            message: res.message || (res.ok ? 'OK' : '连通性或凭据验证失败。'),
          };
        } catch (err) {
          return {
            ok: false,
            latencyMs: 0,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      };

      // 1. Submit verification/authorization code to an active waiting CLI process
      if (req.mode === 'code') {
        const cleanCode = (req.authCode ?? '').trim();
        if (!cleanCode || CONTROL_CHAR_RE.test(cleanCode)) {
          const st = await buildHostState(spec, anchorRepoRoot);
          return buildFailedLoginResponse({
            message: '请输入有效的授权验证码。',
            cliLoggedIn: Boolean(st.cliLoggedIn),
          });
        }
        const session = activeSessions.get(hostId);
        if (session?.child?.stdin && !session.exited) {
          session.child.stdin.write(`${cleanCode}\n`);
          await new Promise((r) => setTimeout(r, 1_200));
        }
        const nextState = await buildHostState(spec, anchorRepoRoot);
        if (nextState.cliLoggedIn) {
          await autoBindInRouterIfEligible(hostId, { prefer: 'cli' });
        }
        const refreshed = await buildHostState(spec, anchorRepoRoot);
        const verified = Boolean(refreshed.cliLoggedIn);
        return {
          ok: verified,
          verified,
          boundInRouter: verified ? refreshed.boundInRouter : false,
          providerId: verified ? (refreshed.activeProviderId ?? null) : null,
          cliLoggedIn: Boolean(refreshed.cliLoggedIn),
          apiVerified: Boolean(refreshed.apiVerified),
          mcpHandshakeVerified: refreshed.handshakeVerified,
          fallbackRequired: false,
          handshakeVerified: refreshed.handshakeVerified,
          restartRequired: true,
          handshakeError: refreshed.handshakeError,
          message: verified
            ? `${refreshed.shortName} 账号授权成功！`
            : '已提交授权码，正在等待客户端确认登录状态…',
          host: refreshed,
        };
      }

      // 2. Direct in-page API Key / Account Token login (DeepSeek, Antigravity, Claude Code, Codex)
      if (req.mode === 'api_key' || hostId === 'deepseek_harness') {
        const trimmedKey = (req.apiKey ?? '').trim();
        if (trimmedKey && CONTROL_CHAR_RE.test(trimmedKey)) {
          const st = await buildHostState(spec, anchorRepoRoot);
          return buildFailedLoginResponse({
            message: '密钥格式无效（仅支持可打印 ASCII 字符）。',
            cliLoggedIn: Boolean(st.cliLoggedIn),
          });
        }

        if (!options.modelRouter) {
          const st = await buildHostState(spec, anchorRepoRoot);
          return buildFailedLoginResponse({
            message: '模型路由服务未初始化。',
            cliLoggedIn: Boolean(st.cliLoggedIn),
          });
        }

        if (hostId === 'deepseek_harness') {
          const onboarding = await options.modelRouter
            .getOnboardingStatus()
            .catch(() => null);
          const dshCliLoggedIn = Boolean(
            onboarding?.cliHarnesses?.find((h) => h.id === 'dsh')?.loggedIn,
          );
          const { keyProfiles: dsProfiles } = findDeepSeekProfiles(
            onboarding?.providers ?? [],
          );
          const existingDs =
            dsProfiles.find(
              (p) => p.id === 'prov-host-deepseek' && Boolean(p.hasApiKey),
            ) ?? dsProfiles.find((p) => Boolean(p.hasApiKey));
          const chosenModel = (req.modelId ?? '').trim() || 'deepseek-chat';
          if (!trimmedKey && !existingDs?.hasApiKey) {
            return buildFailedLoginResponse({
              message: '请输入你的 DeepSeek 账号密钥 (sk-...)。',
              cliLoggedIn: dshCliLoggedIn,
            });
          }

          const targetDsId = trimmedKey
            ? 'prov-host-deepseek'
            : existingDs?.id ?? 'prov-host-deepseek';
          const targetDsBaseUrl = existingDs?.baseUrl ?? 'https://api.deepseek.com';

          const testRes = await runSafeTestConnection({
            ...(trimmedKey ? {} : { providerId: targetDsId }),
            kind: 'openai_compatible',
            baseUrl: targetDsBaseUrl,
            apiKey: trimmedKey || undefined,
            authMode: trimmedKey ? 'replace' : 'saved',
            exactModelRequired: true,
            modelId: chosenModel,
          });
          if (!testRes.ok) {
            return buildFailedLoginResponse({
              message: `DeepSeek 账号密钥验证失败：${testRes.message}`,
              cliLoggedIn: dshCliLoggedIn,
            });
          }

          const savedStatus = await options.modelRouter.upsertProviderProfile({
            id: targetDsId,
            kind: 'openai_compatible',
            label: existingDs?.id === targetDsId ? existingDs.label : 'DeepSeek',
            baseUrl: targetDsBaseUrl,
            apiKey: trimmedKey || undefined,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              fast_extract: chosenModel,
              deep_reasoning: chosenModel,
            },
          });
          const savedProfile = savedStatus.providers.find(
            (p) => p.id === targetDsId,
          );
          await recordApiAuthOutcome('deepseek_harness', {
            verified: true,
            providerId: targetDsId,
            maskedApiKey: savedProfile?.maskedApiKey ?? null,
            normalizedOrigin: normalizeOrigin(targetDsBaseUrl),
            modelId: chosenModel,
            verifiedAt: new Date().toISOString(),
          });
          await autoBindInRouterIfEligible('deepseek_harness', { prefer: 'api' });

          const hostState = await buildHostState(spec, anchorRepoRoot);
          return {
            ok: true,
            verified: true,
            boundInRouter: hostState.boundInRouter,
            providerId: hostState.activeProviderId ?? targetDsId,
            cliLoggedIn: Boolean(hostState.cliLoggedIn),
            apiVerified: true,
            mcpHandshakeVerified: hostState.handshakeVerified,
            fallbackRequired: false,
            handshakeVerified: hostState.handshakeVerified,
            restartRequired: true,
            handshakeError: hostState.handshakeError,
            message: `DeepSeek 账号已连接并验证通过（${testRes.latencyMs}ms）。`,
            host: hostState,
          };
        }

        if (hostId === 'antigravity') {
          const [onboarding, cli] = await Promise.all([
            options.modelRouter.getOnboardingStatus().catch(() => null),
            probeAntigravityCli(childEnv),
          ]);
          const hasBuiltInGemini = Boolean(
            onboarding?.envDetected?.geminiApiKey ||
              envSource.GEMINI_API_KEY?.trim(),
          );
          if (!trimmedKey && !hasBuiltInGemini) {
            return buildFailedLoginResponse({
              message: '请输入 Google Gemini API Key (AIzaSy...)。',
              cliLoggedIn: cli.loggedIn,
            });
          }
          const chosenModel =
            (req.modelId ?? '').trim() || 'gemini-4-hydrogen';
          const testRes = await runSafeTestConnection({
            kind: 'gemini_api',
            apiKey: trimmedKey || undefined,
            authMode: trimmedKey ? 'replace' : 'saved',
            exactModelRequired: true,
            modelId: chosenModel,
          });
          if (!testRes.ok) {
            return buildFailedLoginResponse({
              message: `Google Gemini 密钥验证失败：${testRes.message}`,
              cliLoggedIn: cli.loggedIn,
            });
          }

          const savedStatus = await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-agy-gemini',
            kind: 'gemini_api',
            label: 'Google Antigravity (Gemini)',
            apiKey: trimmedKey || undefined,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              multimodal_ingest: chosenModel,
              fast_extract: 'gemini-3.1-flash-lite',
              deep_reasoning: chosenModel,
              embedding: 'gemini-embedding-2',
            },
          });
          const savedProfile = savedStatus.providers.find(
            (p) => p.id === 'prov-host-agy-gemini',
          );
          await recordApiAuthOutcome('antigravity', {
            verified: true,
            providerId: 'prov-host-agy-gemini',
            maskedApiKey: savedProfile?.maskedApiKey ?? null,
            normalizedOrigin: null,
            modelId: chosenModel,
            verifiedAt: new Date().toISOString(),
          });

          const hostState = await buildHostState(spec, anchorRepoRoot);
          return {
            ok: true,
            verified: true,
            boundInRouter: hostState.boundInRouter,
            providerId: hostState.activeProviderId ?? 'prov-host-agy-gemini',
            cliLoggedIn: Boolean(hostState.cliLoggedIn),
            apiVerified: true,
            mcpHandshakeVerified: hostState.handshakeVerified,
            fallbackRequired: false,
            handshakeVerified: hostState.handshakeVerified,
            restartRequired: true,
            handshakeError: hostState.handshakeError,
            message: `Google Antigravity 已连接并设为当前引擎（${testRes.latencyMs}ms）。`,
            host: hostState,
          };
        }

        if (hostId === 'claude_code') {
          const cli = await probeClaudeCodeStatus(childEnv);
          if (!trimmedKey) {
            return buildFailedLoginResponse({
              message: '请输入 Anthropic API Key (sk-ant-...)，或使用浏览器授权登录。',
              cliLoggedIn: cli.loggedIn,
            });
          }
          const chosenModel =
            (req.modelId ?? '').trim() || 'claude-sonnet-4-20250514';
          const testRes = await runSafeTestConnection({
            kind: 'openai_compatible',
            baseUrl: 'https://api.anthropic.com/v1',
            apiKey: trimmedKey,
            authMode: 'replace',
            exactModelRequired: true,
            modelId: chosenModel,
          });
          if (!testRes.ok) {
            return buildFailedLoginResponse({
              message: `Anthropic Claude 密钥验证失败：${testRes.message}`,
              cliLoggedIn: cli.loggedIn,
            });
          }

          const savedStatus = await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-claude',
            kind: 'openai_compatible',
            label: 'Anthropic Claude',
            baseUrl: 'https://api.anthropic.com/v1',
            apiKey: trimmedKey,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              fast_extract: chosenModel,
              deep_reasoning: chosenModel,
            },
          });
          const savedProfile = savedStatus.providers.find(
            (p) => p.id === 'prov-host-claude',
          );
          await recordApiAuthOutcome('claude_code', {
            verified: true,
            providerId: 'prov-host-claude',
            maskedApiKey: savedProfile?.maskedApiKey ?? null,
            normalizedOrigin: normalizeOrigin('https://api.anthropic.com/v1'),
            modelId: chosenModel,
            verifiedAt: new Date().toISOString(),
          });
          await autoBindInRouterIfEligible('claude_code', { prefer: 'api' });

          const hostState = await buildHostState(spec, anchorRepoRoot);
          return {
            ok: true,
            verified: true,
            boundInRouter: hostState.boundInRouter,
            providerId: hostState.activeProviderId ?? 'prov-host-claude',
            cliLoggedIn: Boolean(hostState.cliLoggedIn),
            apiVerified: true,
            mcpHandshakeVerified: hostState.handshakeVerified,
            fallbackRequired: false,
            handshakeVerified: hostState.handshakeVerified,
            restartRequired: true,
            handshakeError: hostState.handshakeError,
            message: `Claude 账号密钥已验证并连接（${testRes.latencyMs}ms），Claude Code 插件已自动部署就绪。`,
            host: hostState,
          };
        }

        if (hostId === 'codex') {
          const cliProbe = await probeCodexCli(childEnv);
          if (!trimmedKey) {
            return buildFailedLoginResponse({
              message: '请输入 OpenAI API Key (sk-...)，或使用上方浏览器登录按钮。',
              cliLoggedIn: cliProbe.loggedIn,
            });
          }

          const chosenModel = (req.modelId ?? '').trim() || 'gpt-4o';
          const testRes = await runSafeTestConnection({
            kind: 'openai_compatible',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: trimmedKey,
            authMode: 'replace',
            exactModelRequired: true,
            modelId: chosenModel,
          });
          if (!testRes.ok) {
            return buildFailedLoginResponse({
              message: `OpenAI 账号密钥验证失败：${testRes.message}`,
              cliLoggedIn: cliProbe.loggedIn,
            });
          }

          const codexBin = await resolveBinaryPath('codex');
          if (cliProbe.installed) {
            await execRunner(codexBin, ['login', '--with-api-key'], {
              timeoutMs: 8_000,
              env: childEnv,
              stdinText: `${trimmedKey}\n`,
            });
          }

          const savedStatus = await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-codex-key',
            kind: 'openai_compatible',
            label: 'OpenAI (Codex Direct)',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: trimmedKey,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              multimodal_ingest: chosenModel,
              fast_extract: chosenModel,
              deep_reasoning: chosenModel,
            },
          });
          const savedProfile = savedStatus.providers.find(
            (p) => p.id === 'prov-host-codex-key',
          );
          await recordApiAuthOutcome('codex', {
            verified: true,
            providerId: 'prov-host-codex-key',
            maskedApiKey: savedProfile?.maskedApiKey ?? null,
            normalizedOrigin: normalizeOrigin('https://api.openai.com/v1'),
            modelId: chosenModel,
            verifiedAt: new Date().toISOString(),
          });
          await autoBindInRouterIfEligible('codex', { prefer: 'api' });

          const hostState = await buildHostState(spec, anchorRepoRoot);
          return {
            ok: true,
            verified: true,
            boundInRouter: hostState.boundInRouter,
            providerId: hostState.activeProviderId ?? 'prov-host-codex-key',
            cliLoggedIn: Boolean(hostState.cliLoggedIn),
            apiVerified: true,
            mcpHandshakeVerified: hostState.handshakeVerified,
            fallbackRequired: false,
            handshakeVerified: hostState.handshakeVerified,
            restartRequired: true,
            handshakeError: hostState.handshakeError,
            message: `OpenAI 账号密钥已验证并完成绑定（${testRes.latencyMs}ms），Codex 插件与引擎均已就绪。`,
            host: hostState,
          };
        }
      }

      // 3. Interactive Browser / OAuth / Device-Auth CLI Login
      const preState = await buildHostState(spec, anchorRepoRoot);
      if (preState.cliLoggedIn) {
        const bindRes = await autoBindInRouterIfEligible(hostId, {
          prefer: 'cli',
        });
        const refreshed = await buildHostState(spec, anchorRepoRoot);
        if (options.modelRouter && (!bindRes.ok || !refreshed.boundInRouter)) {
          return {
            ok: false,
            verified: false,
            boundInRouter: false,
            providerId: null,
            cliLoggedIn: Boolean(refreshed.cliLoggedIn),
            apiVerified: Boolean(refreshed.apiVerified),
            mcpHandshakeVerified: refreshed.handshakeVerified,
            fallbackRequired: false,
            handshakeVerified: refreshed.handshakeVerified,
            restartRequired: true,
            handshakeError: refreshed.handshakeError,
            message:
              bindRes.error ||
              `${refreshed.shortName} CLI 已登录，但未能确认绑定到模型路由。`,
            host: refreshed,
          };
        }
        return {
          ok: true,
          verified: true,
          boundInRouter: refreshed.boundInRouter,
          providerId: refreshed.activeProviderId ?? bindRes.providerId,
          cliLoggedIn: Boolean(refreshed.cliLoggedIn),
          apiVerified: Boolean(refreshed.apiVerified),
          mcpHandshakeVerified: refreshed.handshakeVerified,
          fallbackRequired: false,
          handshakeVerified: refreshed.handshakeVerified,
          restartRequired: true,
          handshakeError: refreshed.handshakeError,
          message: `${refreshed.shortName} 已就绪并设为当前引擎。`,
          host: refreshed,
        };
      }

      if (!preState.cliInstalled) {
        if (hostId === 'antigravity' && options.modelRouter) {
          const onboarding = await options.modelRouter
            .getOnboardingStatus()
            .catch(() => null);
          const canUseBuiltInGemini = Boolean(
            onboarding?.envDetected?.geminiApiKey ||
              envSource.GEMINI_API_KEY?.trim() ||
              onboarding?.envDetected?.vertexAdc,
          );
          if (canUseBuiltInGemini) {
            const bindRes = await autoBindInRouterIfEligible('antigravity');
            const boundState = await buildHostState(spec, anchorRepoRoot);
            if (bindRes.ok && boundState.ready) {
              return {
                ok: true,
                verified: true,
                boundInRouter: boundState.boundInRouter,
                providerId:
                  boundState.activeProviderId ?? bindRes.providerId,
                cliLoggedIn: Boolean(boundState.cliLoggedIn),
                apiVerified: Boolean(boundState.apiVerified),
                mcpHandshakeVerified: boundState.handshakeVerified,
                fallbackRequired: false,
                handshakeVerified: boundState.handshakeVerified,
                restartRequired: true,
                handshakeError: boundState.handshakeError,
                message:
                  'Google Antigravity 插件已一键部署，并已自动连接内置 Gemini 深度推理引擎！',
                host: boundState,
              };
            }
          }
          return {
            ok: false,
            verified: false,
            boundInRouter: false,
            providerId: null,
            cliLoggedIn: false,
            apiVerified: Boolean(preState.apiVerified),
            mcpHandshakeVerified: preState.handshakeVerified,
            fallbackRequired: true,
            handshakeVerified: preState.handshakeVerified,
            restartRequired: true,
            handshakeError: preState.handshakeError,
            message:
              '尚未检测到本机 Antigravity 客户端；你可以直接在下方输入 Google Gemini API Key 一键直连，或在终端运行安装命令。',
            host: preState,
          };
        }

        return {
          ok: false,
          verified: false,
          boundInRouter: false,
          providerId: null,
          cliLoggedIn: false,
          apiVerified: Boolean(preState.apiVerified),
          mcpHandshakeVerified: preState.handshakeVerified,
          fallbackRequired: true,
          handshakeVerified: preState.handshakeVerified,
          restartRequired: true,
          handshakeError: preState.handshakeError,
          message: preState.supportsAutoCliInstall
            ? `尚未检测到本机 ${preState.shortName}，可点击“自动安装 CLI”或使用密钥直接连接；若安装受限可在终端运行下方命令。`
            : `尚未检测到本机 ${preState.shortName} 客户端，请在终端运行下方命令完成安装与登录。`,
          host: preState,
        };
      }

      const bin = await resolveBinaryPath(hostId);
      if (hostId === 'codex') {
        const argsQueue =
          req.mode === 'browser'
            ? [['login'], ['login', '--device-auth']]
            : [['login', '--device-auth'], ['login']];
        await spawnInteractiveCliLogin('codex', bin, argsQueue, childEnv);
      } else if (hostId === 'antigravity') {
        await spawnInteractiveCliLogin(
          'antigravity',
          bin,
          [['acp', '--login'], ['login'], ['auth', 'login']],
          childEnv,
        );
      } else if (hostId === 'claude_code') {
        await spawnInteractiveCliLogin(
          'claude_code',
          bin,
          [['auth', 'login'], ['login']],
          childEnv,
        );
      }

      const postState = await buildHostState(spec, anchorRepoRoot);
      if (postState.cliLoggedIn) {
        const bindRes = await autoBindInRouterIfEligible(hostId, {
          prefer: 'cli',
        });
        const refreshed = await buildHostState(spec, anchorRepoRoot);
        return {
          ok: true,
          verified: true,
          boundInRouter: refreshed.boundInRouter,
          providerId: refreshed.activeProviderId ?? bindRes.providerId,
          cliLoggedIn: Boolean(refreshed.cliLoggedIn),
          apiVerified: Boolean(refreshed.apiVerified),
          mcpHandshakeVerified: refreshed.handshakeVerified,
          fallbackRequired: false,
          handshakeVerified: refreshed.handshakeVerified,
          restartRequired: true,
          handshakeError: refreshed.handshakeError,
          message: `${refreshed.shortName} 账号登录成功！`,
          host: refreshed,
        };
      }

      if (postState.loginSession?.authUrl) {
        return {
          ok: true,
          verified: false,
          boundInRouter: false,
          providerId: null,
          cliLoggedIn: false,
          apiVerified: Boolean(postState.apiVerified),
          mcpHandshakeVerified: postState.handshakeVerified,
          fallbackRequired: false,
          handshakeVerified: postState.handshakeVerified,
          restartRequired: true,
          handshakeError: postState.handshakeError,
          message: '已生成官方登录链接，请点击下方按钮在浏览器完成账号授权。',
          host: postState,
        };
      }

      return {
        ok: false,
        verified: false,
        boundInRouter: false,
        providerId: null,
        cliLoggedIn: false,
        apiVerified: Boolean(postState.apiVerified),
        mcpHandshakeVerified: postState.handshakeVerified,
        fallbackRequired: true,
        handshakeVerified: postState.handshakeVerified,
        restartRequired: true,
        handshakeError: postState.handshakeError,
        message:
          '当前环境无法直接拉起交互式登录窗口，可使用密钥直接连接或在终端执行下方登录命令。',
        host: postState,
      };
    },

    closeAllSessions(): void {
      for (const id of Array.from(activeSessions.keys())) {
        clearSession(id);
      }
    },
  };
}
