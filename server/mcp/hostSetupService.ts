import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { ModelOnboardingStatus, ProviderProfileDTO } from '../../src/domain/apiTypes';
import {
  applyEnrichedPathToEnv,
  resolveCliBinaryPath,
  resolveCliSpawnTarget,
  UnsafeWindowsBatchArgumentError,
} from '../providers/cliExecutableResolver';
import { classifyCliAuthProbeOutput } from '../providers/cliHarnessRegistry';
import type { ManageableModelRouter } from '../providers/modelRouter';
import { resolvePackageAssetPathFrom } from '../runtimePaths';
import {
  mergeMcpJsonConfigFile,
  parseJsoncObjectOrThrow,
  upsertValidatedCodexTomlFile,
  writeFileAtomic,
} from './configFileParser';
import {
  ALL_SUPPORTED_PLUGIN_HOST_IDS,
  buildPluginInstallGuide,
  isValidPluginHostId,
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

export const SUPPORTED_PLUGIN_HOSTS: ReadonlyArray<SupportedPluginHostId> = ALL_SUPPORTED_PLUGIN_HOST_IDS;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>)\]]+/gi;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const SCRIPT_ARG_RE = /\.(?:mjs|cjs|js|ts)$/i;

interface HostDescriptor {
  id: SupportedPluginHostId; name: string; shortName: string; accountProviderName: string; tagline: string;
  mcpOnly?: boolean; npmPackage?: string; envPathVar?: string; binaryName?: string;
  cliKind?: ProviderProfileDTO['kind']; canonicalCliId?: string; cliSlotId?: string; cliLabel?: string; cliDefaultModel?: string;
  keyId?: string; keyKind?: ProviderProfileDTO['kind']; keyLabel?: string; keyOrigin?: string; keyBaseUrl?: string; defaultKeyModel?: string;
  supportsAutoCliInstall?: boolean; supportsBrowserLogin?: boolean; supportsApiKeyLogin?: boolean;
  apiKeyLabel: string; apiKeyPlaceholder: string; apiKeyPortalUrl: string | null;
  fallbackInstallCommand: string; fallbackLoginCommand: string;
  readyConnectedLabel: string; pendingLoginLabel?: string; keyConnectedDetail?: string; cliLoginArgs?: string[][];
}

const MCP_ONLY_FALLBACK = 'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp';
const HOST_DESCRIPTORS: Record<SupportedPluginHostId, HostDescriptor> = {
  codex: {
    id: 'codex', name: 'OpenAI Codex CLI', shortName: 'Codex CLI', accountProviderName: 'OpenAI / ChatGPT',
    tagline: '自动配置 Codex 工作区插件，并在当前页面登录你的 ChatGPT / OpenAI 账号',
    npmPackage: '@openai/codex', envPathVar: 'FIELDNOTES_CODEX_PATH', binaryName: 'codex',
    cliKind: 'codex_cli', canonicalCliId: 'prov-host-codex', cliSlotId: 'cli:codex', cliLabel: 'OpenAI Codex CLI', cliDefaultModel: 'default',
    keyId: 'prov-host-codex-key', keyKind: 'openai_compatible', keyLabel: 'OpenAI (Codex Direct)',
    keyOrigin: 'https://api.openai.com', keyBaseUrl: 'https://api.openai.com/v1', defaultKeyModel: 'gpt-4o',
    supportsAutoCliInstall: true, supportsBrowserLogin: true, supportsApiKeyLogin: true,
    apiKeyLabel: 'OpenAI API Key（可选免终端直连）', apiKeyPlaceholder: 'sk-proj-...', apiKeyPortalUrl: 'https://platform.openai.com/api-keys',
    fallbackInstallCommand: 'npm install -g @openai/codex && codex login', fallbackLoginCommand: 'codex login',
    readyConnectedLabel: '已就绪 · 账号已连接', pendingLoginLabel: '已部署 · 待登录账号',
    keyConnectedDetail: '已通过 OpenAI 密钥连接并写入 Codex 插件配置。',
  },
  antigravity: {
    id: 'antigravity', name: 'Google Antigravity', shortName: 'Antigravity', accountProviderName: 'Google Antigravity',
    tagline: '一键写入 Antigravity MCP 与研究技能，支持内置 Gemini、API Key 或官方 ACP 直连',
    envPathVar: 'FIELDNOTES_AGY_PATH', binaryName: 'agy',
    cliKind: 'antigravity_acp', canonicalCliId: 'prov-host-agy', cliSlotId: 'cli:agy', cliLabel: 'Google Antigravity (ACP)', cliDefaultModel: 'gemini-4-hydrogen',
    keyId: 'prov-host-agy-gemini', keyKind: 'gemini_api', keyLabel: 'Google Antigravity (Gemini)',
    keyOrigin: 'https://generativelanguage.googleapis.com', defaultKeyModel: 'gemini-4-hydrogen',
    supportsBrowserLogin: true, supportsApiKeyLogin: true,
    apiKeyLabel: 'Google Gemini API Key（可选免客户端直连）', apiKeyPlaceholder: 'AIzaSy...', apiKeyPortalUrl: 'https://aistudio.google.com/apikey',
    fallbackInstallCommand: 'agy acp --login', fallbackLoginCommand: 'agy acp --login',
    readyConnectedLabel: '已就绪 · Antigravity 已连接', pendingLoginLabel: '已部署 · 待登录账号',
    keyConnectedDetail: '已通过 Google Gemini 密钥直连，并自动部署好 Antigravity MCP 与研究技能。',
    cliLoginArgs: [['acp', '--login'], ['login'], ['auth', 'login']],
  },
  claude_code: {
    id: 'claude_code', name: 'Claude Code', shortName: 'Claude Code', accountProviderName: 'Anthropic Claude',
    tagline: '一键生成项目级 MCP 与 `/fieldnotes` 技能，并在页面内登录 Claude 账号',
    npmPackage: '@anthropic-ai/claude-code', envPathVar: 'FIELDNOTES_CLAUDE_PATH', binaryName: 'claude',
    cliKind: 'claude_cli', canonicalCliId: 'prov-host-claude-cli', cliSlotId: 'cli:claude', cliLabel: 'Claude Code CLI', cliDefaultModel: 'default',
    keyId: 'prov-host-claude', keyKind: 'openai_compatible', keyLabel: 'Anthropic Claude',
    keyOrigin: 'https://api.anthropic.com', keyBaseUrl: 'https://api.anthropic.com/v1', defaultKeyModel: 'claude-sonnet-4-20250514',
    supportsAutoCliInstall: true, supportsBrowserLogin: true, supportsApiKeyLogin: true,
    apiKeyLabel: 'Anthropic API Key（可选直接登录）', apiKeyPlaceholder: 'sk-ant-...', apiKeyPortalUrl: 'https://console.anthropic.com/settings/keys',
    fallbackInstallCommand: 'npm install -g @anthropic-ai/claude-code && claude auth login', fallbackLoginCommand: 'claude auth login',
    readyConnectedLabel: '已就绪 · Claude 已连接', pendingLoginLabel: '已部署 · 待登录账号',
    keyConnectedDetail: '已通过 Anthropic 账号密钥完成连接，并部署好 Claude Code 插件。',
    cliLoginArgs: [['auth', 'login'], ['login']],
  },
  cindy: {
    id: 'cindy', name: 'Cindy', shortName: 'Cindy', accountProviderName: 'Cindy Agent',
    tagline: '一键配置 Cindy MCP 与研究技能包，共享本地数据目录，仅 MCP 接入。',
    mcpOnly: true, envPathVar: 'FIELDNOTES_CINDY_PATH', binaryName: 'cindy',
    apiKeyLabel: 'Cindy API Key', apiKeyPlaceholder: 'sk-...', apiKeyPortalUrl: null,
    fallbackInstallCommand: MCP_ONLY_FALLBACK, fallbackLoginCommand: 'npm run plugin:install -- --host=cindy',
    readyConnectedLabel: '已部署 · MCP + Skill（仅 MCP 接入）',
  },
  cursor: {
    id: 'cursor', name: 'Cursor', shortName: 'Cursor', accountProviderName: 'Cursor Agent',
    tagline: '一键配置 Cursor 工作区 MCP 与研究技能包，即刻在 Agent 面板联动研究。',
    mcpOnly: true, envPathVar: 'FIELDNOTES_CURSOR_PATH', binaryName: 'cursor',
    apiKeyLabel: 'Cursor API Key', apiKeyPlaceholder: 'sk-...', apiKeyPortalUrl: null,
    fallbackInstallCommand: MCP_ONLY_FALLBACK, fallbackLoginCommand: 'npm run plugin:install -- --host=cursor',
    readyConnectedLabel: '已部署 · MCP + Skill（仅 MCP 接入）',
  },
  deepseek_harness: {
    id: 'deepseek_harness', name: 'DeepSeek', shortName: 'DeepSeek', accountProviderName: 'DeepSeek 开放平台',
    tagline: '一键部署 DeepSeek Harness 插件并连接你的 DeepSeek 账号，无需命令行配置',
    cliKind: 'dsh_cli', canonicalCliId: 'prov-host-dsh-cli', cliSlotId: 'cli:dsh', cliLabel: 'DeepSeek Harness CLI', cliDefaultModel: 'default',
    keyId: 'prov-host-deepseek', keyKind: 'openai_compatible', keyLabel: 'DeepSeek',
    keyOrigin: 'https://api.deepseek.com', keyBaseUrl: 'https://api.deepseek.com', defaultKeyModel: 'deepseek-chat',
    supportsApiKeyLogin: true,
    apiKeyLabel: 'DeepSeek 账号密钥 (API Key)', apiKeyPlaceholder: 'sk-...', apiKeyPortalUrl: 'https://platform.deepseek.com/api_keys',
    fallbackInstallCommand: 'npm run plugin:install -- --host=deepseek_harness', fallbackLoginCommand: 'npm run plugin:install -- --host=deepseek_harness',
    readyConnectedLabel: '已就绪 · DeepSeek 已连接', pendingLoginLabel: '已部署 · 待绑定账号',
  },
};

export interface ParsedCliAuthOutput {
  cleanText: string;
  authUrl: string | null;
  userCode: string | null;
  acceptsCodeInput: boolean;
}

/** Strips ANSI sequences and extracts HTTPS login URLs / device codes from CLI output. */
export function parseCliAuthOutput(rawOutput: string): ParsedCliAuthOutput {
  const cleanText = rawOutput.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '').trim();
  const urls = Array.from(cleanText.matchAll(HTTPS_URL_RE), (m) => m[0].replace(/[.,;]+$/, ''));
  const authUrl =
    urls.find((u) => /auth|login|oauth|authorize|device|console\.anthropic|claude\.ai|openai\.com|google\.com/i.test(u)) ??
    urls[0] ??
    null;
  const codeMatch = DEVICE_CODE_RE.exec(cleanText);
  return {
    cleanText,
    authUrl,
    userCode: codeMatch ? codeMatch[1]! : null,
    acceptsCodeInput: /paste.*code|enter.*code|authorization code|输入.*授权码|粘贴.*code/i.test(cleanText),
  };
}

export interface ExecResult { ok: boolean; code: number | null; errnoCode?: string; stdout: string; stderr: string; }
export type ExecFileRunner = (bin: string, args: string[], options: { timeoutMs: number; env: NodeJS.ProcessEnv; stdinText?: string }) => Promise<ExecResult>;

function defaultExecFileRunner(bin: string, args: string[], options: { timeoutMs: number; env: NodeJS.ProcessEnv; stdinText?: string }): Promise<ExecResult> {
  let command = bin;
  let finalArgs = args;
  let mergedEnv = options.env;
  try {
    const target = resolveCliSpawnTarget(bin, args, { env: options.env });
    if (target) {
      command = target.command;
      finalArgs = target.args;
      if (target.extraEnv) mergedEnv = { ...options.env, ...target.extraEnv };
    }
  } catch (err) {
    if (err instanceof UnsafeWindowsBatchArgumentError) return Promise.resolve({ ok: false, code: 1, errnoCode: 'EUNSAFEBATCHARG', stdout: '', stderr: err.message });
    throw err;
  }
  return new Promise((resolve) => {
    const child = execFile(command, finalArgs, { timeout: options.timeoutMs, env: mergedEnv, shell: false, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const errObj = err as (NodeJS.ErrnoException & { code?: string | number }) | null;
      resolve({
        ok: !err,
        code: err ? (typeof errObj?.code === 'number' ? errObj.code : 1) : 0,
        errnoCode: typeof errObj?.code === 'string' ? errObj.code : undefined,
        stdout: (stdout ?? '').trim(),
        stderr: (stderr ?? '').trim(),
      });
    });
    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdinText);
    }
  });
}

interface ActiveLoginProcess {
  hostId: SupportedPluginHostId; child: ChildProcess | null; buffer: string; authUrl: string | null;
  userCode: string | null; acceptsCodeInput: boolean; error: string | null; startedAt: string; exited: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface HostSetupServiceOptions {
  repoRoot: string; baseDataDir: string; scratchDir: string; homeDir?: string; workspaceDir?: string | null;
  env?: Record<string, string | undefined>; modelRouter?: ManageableModelRouter; execRunner?: ExecFileRunner;
  spawnImpl?: typeof spawn; nodeExecPath?: string; electronExecPath?: string; handshakeTimeoutMs?: number;
  verifyMcpHandshake?: boolean;
  onHandshakeChildSpawned?: (ctx: { hostId: SupportedPluginHostId; configDest: string; pid: number | undefined }) => Promise<void> | void;
}

export interface HostSetupService {
  isValidHostId(raw: unknown): raw is SupportedPluginHostId;
  getHostsStatus(serverOrigin: string): Promise<HostsStatusResponse>;
  getSingleHostState(hostId: SupportedPluginHostId, serverOrigin: string): Promise<HostAgentLiveState>;
  setupHost(hostId: SupportedPluginHostId, serverOrigin: string, opts?: { autoInstallCli?: boolean; activateInRouter?: boolean }): Promise<HostSetupResponse>;
  loginHost(hostId: SupportedPluginHostId, serverOrigin: string, req: HostLoginRequest): Promise<HostLoginResponse>;
  closeAllSessions(): void;
}

export interface DeployedLaunchSpec { command: string; args: string[]; env: Record<string, string>; }
interface HostHandshakeLedgerEntry { verified: boolean; fingerprint: string; verifiedAt: string; error: string | null; }
interface HostApiAuthLedgerEntry { verified: boolean; providerId: string; maskedApiKey: string | null; normalizedOrigin: string | null; modelId: string | null; verifiedAt: string; }

const isContainedWithin = (targetPath: string, rootDir: string) => {
  const normRoot = path.resolve(rootDir);
  const normTarget = path.resolve(targetPath);
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
};

function resolveConfinedPath(targetSpecPath: string, homeDir: string, repoRoot: string, workspaceDir?: string | null): string {
  const normHome = path.resolve(homeDir);
  const normRepo = path.resolve(repoRoot);
  const normWs = workspaceDir?.trim() ? path.resolve(workspaceDir.trim()) : null;
  if (targetSpecPath.startsWith('~/') || /^%USERPROFILE%[\\/]/i.test(targetSpecPath)) {
    const rel = targetSpecPath.startsWith('~/') ? targetSpecPath.slice(2) : targetSpecPath.slice('%USERPROFILE%/'.length).replace(/\\/g, path.sep);
    const resolved = path.resolve(normHome, rel);
    if (!isContainedWithin(resolved, normHome)) throw new Error('Target home config path escapes home directory boundary.');
    return resolved;
  }
  if (path.isAbsolute(targetSpecPath)) {
    const resolved = path.resolve(targetSpecPath);
    if (isContainedWithin(resolved, normHome) || (normWs && isContainedWithin(resolved, normWs)) || isContainedWithin(resolved, normRepo)) return resolved;
    throw new Error('Target absolute config path escapes permitted directory boundaries.');
  }
  const anchor = normWs ?? normRepo;
  const resolved = path.resolve(anchor, targetSpecPath.replace(/\\/g, path.sep));
  if (!isContainedWithin(resolved, anchor)) throw new Error('Target project config path escapes workspace boundary.');
  return resolved;
}

const fileExistsNonEmpty = (filePath: string) => fs.stat(filePath).then((st) => st.isFile() && st.size > 0, () => false);
const normalizeOrigin = (rawUrl: string | null | undefined): string | null => {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try { return new URL(trimmed).origin.toLowerCase(); } catch { return null; }
};

const buildRestartHint = (displayName: string, mcpOnly: boolean, pluginConfigured: boolean, handshakeVerified: boolean): string | null =>
  !pluginConfigured || !handshakeVerified ? null : mcpOnly
    ? `重启或重新加载 ${displayName} 后即可在 Agent 中调用 FieldNotes MCP 工具（仅 MCP 接入）。 / Restart or reload ${displayName} to load FieldNotes MCP tools.`
    : `如已打开 ${displayName} 客户端，请重启或重新加载以读取最新 MCP 配置。 / Restart or reload ${displayName} if running to pick up the updated MCP config.`;

function isHostApiProfileVerified(
  hostId: SupportedPluginHostId, profile: ProviderProfileDTO | undefined,
  apiAuthLedger: Partial<Record<SupportedPluginHostId, HostApiAuthLedgerEntry>>, allowKeylessBuiltIn = false,
): boolean {
  if (!profile?.enabled) return false;
  const keyless = allowKeylessBuiltIn && !profile.hasApiKey && (profile.kind === 'gemini_api' || profile.kind === 'vertex_adc');
  if (!profile.hasApiKey && !keyless) return false;
  const profileOrigin = normalizeOrigin(profile.baseUrl);
  if (profile.verifiedOrigin && profileOrigin && profile.verifiedOrigin !== profileOrigin) return false;
  if (typeof profile.credentialVersion === 'number' && typeof profile.verifiedCredentialVersion === 'number' && profile.verifiedCredentialVersion !== profile.credentialVersion) return false;
  if (profile.lastTestOk === false) return false;
  if (profile.lastTestOk === true) return true;
  const entry = apiAuthLedger[hostId];
  return Boolean(entry?.verified && entry.providerId === profile.id && (!entry.maskedApiKey || profile.maskedApiKey === entry.maskedApiKey) && (!entry.normalizedOrigin || !profileOrigin || entry.normalizedOrigin === profileOrigin));
}

function findHostProfiles(hostId: SupportedPluginHostId, providers: ReadonlyArray<ProviderProfileDTO>) {
  const desc = HOST_DESCRIPTORS[hostId];
  const enabled = providers.filter((p) => p.enabled);
  const rawCli = desc.cliKind ? enabled.filter((p) => p.kind === desc.cliKind) : [];
  const cliProfiles = [...rawCli.filter((p) => p.id === desc.canonicalCliId), ...rawCli.filter((p) => p.id !== desc.canonicalCliId)];
  const keyProfiles = enabled.filter((p) =>
    hostId === 'antigravity'
      ? p.id === desc.keyId || (p.id !== 'prov-aistudio-builtin-gemini' && ((p.kind === 'gemini_api' && (!p.baseUrl?.trim() || normalizeOrigin(p.baseUrl) === desc.keyOrigin)) || p.kind === 'vertex_adc'))
      : p.id === desc.keyId || (p.kind === 'openai_compatible' && normalizeOrigin(p.baseUrl) === desc.keyOrigin),
  );
  return { cliProfiles, keyProfiles };
}

const pickPrimaryKeyProfile = (keyProfiles: ReadonlyArray<ProviderProfileDTO>, activeProviderId: string | null, canonicalId: string | undefined, isVerified: (p: ProviderProfileDTO) => boolean) =>
  (activeProviderId ? keyProfiles.find((p) => p.id === activeProviderId) : undefined) ??
  keyProfiles.find(isVerified) ??
  (canonicalId ? keyProfiles.find((p) => p.id === canonicalId) : undefined) ??
  keyProfiles[0];

function extractLaunchSpec(entry: unknown): DeployedLaunchSpec | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.command !== 'string' || !rec.command.trim()) return null;
  const args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === 'string') : [];
  const env: Record<string, string> = {};
  if (rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)) {
    for (const [k, v] of Object.entries(rec.env)) if (typeof v === 'string') env[k] = v;
  }
  return { command: rec.command, args, env };
}

export function parseCodexTomlLaunchSpec(rawToml: string): DeployedLaunchSpec | null {
  if (!rawToml.trim() || rawToml.includes('\0')) return null;
  try {
    const parsed = parseToml(rawToml.charCodeAt(0) === 0xfeff ? rawToml.slice(1) : rawToml) as Record<string, unknown>;
    const servers = parsed.mcp_servers;
    return servers && typeof servers === 'object' && !Array.isArray(servers) ? extractLaunchSpec((servers as Record<string, unknown>).fieldnotes) : null;
  } catch { return null; }
}

async function readDeployedLaunchSpec(configDest: string, spec: HostPluginConfigSpec): Promise<DeployedLaunchSpec | null> {
  const raw = await fs.readFile(configDest, 'utf8');
  if (spec.configFormat === 'toml') return parseCodexTomlLaunchSpec(raw);
  const parsed = parseJsoncObjectOrThrow(raw, configDest);
  return extractLaunchSpec(((spec.id === 'deepseek_harness' ? parsed.mcp_servers : parsed.mcpServers) as Record<string, unknown> | undefined)?.fieldnotes);
}

function readRegularFileDigest(filePath: string): { status: 'OK' | 'MISSING' | 'SYMLINK' | 'INVALID'; sha256: string | null; size: number | null } {
  try {
    const lst = fsSync.lstatSync(filePath);
    if (lst.isSymbolicLink()) return { status: 'SYMLINK', sha256: null, size: null };
    if (!lst.isFile()) return { status: 'INVALID', sha256: null, size: null };
    const fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | (typeof fsSync.constants.O_NOFOLLOW === 'number' ? fsSync.constants.O_NOFOLLOW : 0));
    try {
      if (!fsSync.fstatSync(fd).isFile()) return { status: 'INVALID', sha256: null, size: null };
      const bytes = fsSync.readFileSync(fd);
      return { status: 'OK', sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    } finally { fsSync.closeSync(fd); }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { status: code === 'ENOENT' ? 'MISSING' : code === 'ELOOP' ? 'SYMLINK' : 'INVALID', sha256: null, size: null };
  }
}

function computeHostLaunchFingerprint(params: {
  spec: HostPluginConfigSpec; configDest: string; skillDest: string;
  launchSpec: DeployedLaunchSpec; childEnv: NodeJS.ProcessEnv; repoRoot: string;
}): { fingerprint: string; executableAndScriptExist: boolean } {
  const { spec, configDest, skillDest, launchSpec, childEnv, repoRoot } = params;
  const sortedEnv: Record<string, string> = {};
  for (const k of Object.keys(launchSpec.env).sort()) sortedEnv[k] = launchSpec.env[k]!;
  const statTarget = (target: string, checkExec = false): { ok: boolean; info: Record<string, unknown> } => {
    try {
      const st = fsSync.statSync(target);
      if (!st.isFile() || (!checkExec && st.size <= 0)) return { ok: false, info: { status: 'MISSING', target } };
      if (checkExec && process.platform !== 'win32') fsSync.accessSync(target, fsSync.constants.X_OK);
      return { ok: true, info: { status: 'OK', realpath: fsSync.realpathSync(target), size: st.size, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs } };
    } catch { return { ok: false, info: { status: 'MISSING', target } }; }
  };
  const rawCmd = launchSpec.command.trim();
  const resolvedCmd = !rawCmd ? null : (rawCmd.includes('/') || rawCmd.includes('\\') ? (path.isAbsolute(rawCmd) ? rawCmd : path.resolve(repoRoot, rawCmd)) : resolveCliBinaryPath(rawCmd, { env: childEnv }));
  const cmdCheck = resolvedCmd ? statTarget(resolvedCmd, true) : { ok: false, info: { status: 'MISSING', target: rawCmd } };
  let scriptsExist = true;
  const scriptStat: Array<Record<string, unknown>> = [];
  for (const arg of launchSpec.args) {
    const trimmed = arg.trim();
    if (!trimmed || trimmed.startsWith('-') || !SCRIPT_ARG_RE.test(trimmed)) continue;
    const check = statTarget(path.isAbsolute(trimmed) ? trimmed : path.resolve(repoRoot, trimmed));
    if (!check.ok) scriptsExist = false;
    scriptStat.push({ arg: trimmed, ...check.info });
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
    hostId: spec.id, configFormat: spec.configFormat, configDest, skillDest,
    configFileDigest: readRegularFileDigest(configDest), skillFileDigest: readRegularFileDigest(skillDest),
    command: launchSpec.command, args: launchSpec.args, env: sortedEnv, commandStat: cmdCheck.info, scriptStat,
  }), 'utf8').digest('hex');
  return { fingerprint, executableAndScriptExist: cmdCheck.ok && scriptsExist };
}

function createJsonLedger<T>(filePath: string) {
  let writeChain: Promise<void> = Promise.resolve();
  const read = async (): Promise<Partial<Record<SupportedPluginHostId, T>>> => {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = raw.trim() ? (JSON.parse(raw) as unknown) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Partial<Record<SupportedPluginHostId, T>>)
        : {};
    } catch {
      return {};
    }
  };
  const write = async (hostId: SupportedPluginHostId, entry: T | null): Promise<void> => {
    const op = writeChain.then(async () => {
      const next = { ...(await read()) };
      if (entry) next[hostId] = entry;
      else delete next[hostId];
      await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    });
    writeChain = op.catch(() => undefined);
    await op;
  };
  return { read, write };
}

function getActiveSlotOrder(onboarding: ModelOnboardingStatus | null): string[] {
  const out: string[] = [];
  if (onboarding?.slots?.deep_reasoning?.configured && onboarding.slots.deep_reasoning.providerId) {
    out.push(onboarding.slots.deep_reasoning.providerId);
  }
  if (onboarding?.slots?.fast_extract?.configured && onboarding.slots.fast_extract.providerId) {
    out.push(onboarding.slots.fast_extract.providerId);
  }
  return out;
}

export function createHostSetupService(options: HostSetupServiceOptions): HostSetupService {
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
  const handshakeLedger = createJsonLedger<HostHandshakeLedgerEntry>(path.join(baseDataDir, 'mcp-host-handshakes.json'));
  const apiAuthLedgerStore = createJsonLedger<HostApiAuthLedgerEntry>(path.join(baseDataDir, 'mcp-host-api-auth.json'));
  const isCloudAiStudio = Boolean(envSource.K_SERVICE?.trim() || envSource.CLOUD_RUN_TIMEOUT_SECONDS?.trim() || envSource.NGINX_PORT?.trim());

  const buildGuide = (serverOrigin: string, opts?: { ensureLaunchers?: boolean }) =>
    buildPluginInstallGuide({
      serverOrigin, repoRoot, baseDataDir, workspaceDir: options.workspaceDir,
      nodeExecPath: options.nodeExecPath ?? envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() ?? process.execPath,
      electronExecPath: options.electronExecPath ?? envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim(),
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      includeTokenPlaceholder: Boolean(envSource.FIELDNOTES_MCP_TOKEN?.trim()),
      env: envSource, homeDir, ensureLaunchers: opts?.ensureLaunchers,
    });

  function buildChildEnv(): NodeJS.ProcessEnv {
    const rawBasePath = envSource.PATH !== undefined ? envSource.PATH : process.env.PATH;
    const baseMerged: Record<string, string | undefined> = {
      ...(process.env as Record<string, string | undefined>), ...(envSource as Record<string, string | undefined>),
      HOME: homeDir, TMPDIR: scratchDir, NO_COLOR: '1',
      PATH: rawBasePath === '' ? localCliBinDir : rawBasePath ? `${localCliBinDir}${path.delimiter}${rawBasePath}` : localCliBinDir,
    };
    const childEnv = rawBasePath === '' ? (baseMerged as NodeJS.ProcessEnv) : applyEnrichedPathToEnv(baseMerged);
    delete childEnv.NODE_OPTIONS;
    return childEnv;
  }

  function resolveBinaryPath(hostId: SupportedPluginHostId): string {
    const desc = HOST_DESCRIPTORS[hostId];
    if (!desc.binaryName || desc.mcpOnly) return '';
    const childEnv = buildChildEnv();
    const resolveFallback = (s: string) => resolveCliBinaryPath(s, { env: childEnv }) ?? s;
    const custom = desc.envPathVar ? envSource[desc.envPathVar]?.trim() : '';
    if (custom) return resolveFallback(custom);
    return resolveCliBinaryPath(path.join(localCliBinDir, desc.binaryName), { env: childEnv }) ?? resolveFallback(desc.binaryName);
  }

  function getSessionSnapshot(hostId: SupportedPluginHostId): HostLoginSessionSnapshot | null {
    const proc = activeSessions.get(hostId);
    if (!proc || (proc.exited && !proc.authUrl && !proc.error)) return null;
    const parsed = parseCliAuthOutput(proc.buffer);
    return {
      active: !proc.exited, authUrl: proc.authUrl ?? parsed.authUrl, userCode: proc.userCode ?? parsed.userCode,
      promptMessage: parsed.cleanText ? parsed.cleanText.split('\n').slice(0, 4).join(' · ').slice(0, 260) : null,
      acceptsCodeInput: proc.acceptsCodeInput || parsed.acceptsCodeInput, error: proc.error, startedAt: proc.startedAt,
    };
  }

  function clearSession(hostId: SupportedPluginHostId): void {
    const existing = activeSessions.get(hostId);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.child && !existing.exited) { try { existing.child.kill('SIGTERM'); } catch { /* ignore */ } }
    activeSessions.delete(hostId);
  }

  async function readHandshakeEntry(hostId: SupportedPluginHostId): Promise<HostHandshakeLedgerEntry | null> {
    const entry = (await handshakeLedger.read())[hostId];
    if (!entry || typeof entry.verified !== 'boolean' || typeof entry.fingerprint !== 'string') return null;
    return { verified: entry.verified, fingerprint: entry.fingerprint, verifiedAt: typeof entry.verifiedAt === 'string' ? entry.verifiedAt : new Date(0).toISOString(), error: typeof entry.error === 'string' ? entry.error : null };
  }

  async function inspectDeploymentAndHandshake(spec: HostPluginConfigSpec, childEnv: NodeJS.ProcessEnv, anchorRepoRoot = buildGuide('http://127.0.0.1:8787', { ensureLaunchers: false }).repoRoot) {
    const skillDest = resolveConfinedPath(spec.skillInstallPath, homeDir, anchorRepoRoot, options.workspaceDir);
    const configDest = resolveConfinedPath(spec.configPath, homeDir, anchorRepoRoot, options.workspaceDir);
    const hasSkill = await fileExistsNonEmpty(skillDest);
    const launchSpec = await readDeployedLaunchSpec(configDest, spec).catch(() => null);
    if (!hasSkill || !launchSpec?.command) return { pluginConfigured: false, handshakeVerified: false, verifiedAt: null, handshakeError: null };
    const record = await readHandshakeEntry(spec.id);
    if (!verifyMcpHandshakeEnabled) return { pluginConfigured: true, handshakeVerified: true, verifiedAt: record?.verified ? record.verifiedAt : null, handshakeError: null };
    const { fingerprint, executableAndScriptExist } = computeHostLaunchFingerprint({ spec, configDest, skillDest, launchSpec, childEnv, repoRoot: anchorRepoRoot });
    if (executableAndScriptExist && record?.verified === true && record.fingerprint === fingerprint) return { pluginConfigured: true, handshakeVerified: true, verifiedAt: record.verifiedAt, handshakeError: null };
    const handshakeError =
      record && !record.verified && record.fingerprint === fingerprint ? record.error ?? 'MCP stdio initialize handshake failed'
        : !executableAndScriptExist ? record?.error ?? `Deployed MCP executable or entrypoint script is missing for ${spec.id}.`
          : record && record.fingerprint !== fingerprint ? 'MCP launch configuration changed since last handshake verification.' : null;
    return { pluginConfigured: true, handshakeVerified: false, verifiedAt: null, handshakeError };
  }

  async function verifyHostMcpHandshake(params: { hostId: SupportedPluginHostId; configDest: string; preLaunch: DeployedLaunchSpec; serverOrigin: string; childEnv: NodeJS.ProcessEnv }): Promise<{ ok: boolean; error: string | null }> {
    const { hostId, configDest, preLaunch, serverOrigin, childEnv } = params;
    if (!preLaunch.command) return { ok: false, error: `Deployed MCP config (${configDest}) is missing command.` };
    const probeEnv: NodeJS.ProcessEnv = {
      ...childEnv, ...preLaunch.env, DISABLE_HMR: 'true', FIELDNOTES_MCP_BIND_PORT: '0',
      FIELDNOTES_DATA_DIR: preLaunch.env.FIELDNOTES_DATA_DIR || baseDataDir,
      ...(preLaunch.env.FIELDNOTES_URL ? {} : { FIELDNOTES_URL: serverOrigin }),
    };
    let child: ChildProcess;
    try { child = spawnFn(preLaunch.command, preLaunch.args, { cwd: os.tmpdir(), env: probeEnv, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer | string) => { stderrBuf = `${stderrBuf}${chunk.toString()}`.slice(-2_048); });
    let settled = false;
    let earlyOutcome: { ok: boolean; error: string | null } | null = null;
    let resolveOutcome: ((res: { ok: boolean; error: string | null }) => void) | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (res: { ok: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (resolveOutcome) resolveOutcome(res);
      else earlyOutcome = res;
    };

    const parser = createMcpFrameParser((frame) => {
      const p = frame.payload as { id?: unknown; result?: { protocolVersion?: unknown; serverInfo?: unknown }; error?: { message?: unknown } } | null;
      if (!p || typeof p !== 'object' || p.id !== 1) return;
      if (p.error) return finish({ ok: false, error: typeof p.error.message === 'string' ? p.error.message : 'MCP initialize returned JSON-RPC error.' });
      if (p.result && typeof p.result === 'object' && (typeof p.result.protocolVersion === 'string' || typeof p.result.serverInfo === 'object')) return finish({ ok: true, error: null });
      finish({ ok: false, error: 'Invalid MCP initialize response payload.' });
    });
    child.stdout?.on('data', (chunk: Buffer | string) => parser.push(chunk));
    child.once('error', (err) => finish({ ok: false, error: err.message }));
    child.once('exit', (code, signal) => {
      parser.flush();
      if (!settled) finish({ ok: false, error: `MCP server exited (code=${String(code)}, signal=${String(signal)}) before completing initialize handshake${stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''}` });
    });
    try { await options.onHandshakeChildSpawned?.({ hostId, configDest, pid: child.pid }); }
    catch (err) { finish({ ok: false, error: err instanceof Error ? err.message : String(err) }); }

    const outcome = await new Promise<{ ok: boolean; error: string | null }>((resolve) => {
      if (earlyOutcome) return resolve(earlyOutcome);
      resolveOutcome = resolve;
      timeoutTimer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        finish({ ok: false, error: `Timed out waiting for MCP initialize handshake after ${handshakeTimeoutMs}ms${stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''}` });
      }, handshakeTimeoutMs);
      timeoutTimer.unref?.();
      try {
        child.stdin?.on('error', () => undefined);
        child.stdin?.write(encodeMcpFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fieldnotes-host-setup', version: '1.0.0' } } }, 'content-length'), 'utf8');
      } catch (err) { finish({ ok: false, error: err instanceof Error ? err.message : String(err) }); }
    });

    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        const killFallback = setTimeout(() => {
          try { child.kill(outcome.ok ? 'SIGTERM' : 'SIGKILL'); } catch { /* ignore */ }
          resolveExit();
        }, outcome.ok ? 3_500 : 250);
        killFallback.unref?.();
        child.once('exit', () => {
          clearTimeout(killFallback);
          resolveExit();
        });
        try {
          if (!outcome.ok) child.kill('SIGTERM');
          child.stdin?.end();
        } catch {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          clearTimeout(killFallback);
          resolveExit();
        }
      });
    }
    return outcome;
  }

  async function runAndPersistHandshake(params: {
    hostId: SupportedPluginHostId; spec: HostPluginConfigSpec; configDest: string; skillDest: string;
    anchorRepoRoot: string; serverOrigin: string; childEnv: NodeJS.ProcessEnv;
  }): Promise<{ ok: boolean; error: string | null }> {
    const { hostId, spec, configDest, skillDest, anchorRepoRoot, serverOrigin, childEnv } = params;
    const record = async (verified: boolean, fingerprint: string, error: string | null) => {
      await handshakeLedger.write(hostId, { verified, fingerprint, verifiedAt: new Date().toISOString(), error });
      return { ok: verified, error };
    };
    let preLaunchRaw: DeployedLaunchSpec | null = null;
    let preReadError: string | null = null;
    try { preLaunchRaw = await readDeployedLaunchSpec(configDest, spec); }
    catch (err) { preReadError = err instanceof Error ? err.message : String(err); }
    if (!preLaunchRaw?.command) return record(false, 'unreadable-launch-spec', preReadError ?? `Deployed MCP config (${configDest}) is missing command.`);
    const preLaunch: DeployedLaunchSpec = { command: preLaunchRaw.command, args: [...preLaunchRaw.args], env: { ...preLaunchRaw.env } };
    const preFp = computeHostLaunchFingerprint({ spec, configDest, skillDest, launchSpec: preLaunch, childEnv, repoRoot: anchorRepoRoot });
    if (!preFp.executableAndScriptExist) return record(false, preFp.fingerprint, `Deployed MCP executable or entrypoint script is missing for ${spec.id}.`);
    const result = await verifyHostMcpHandshake({ hostId, configDest, preLaunch, serverOrigin, childEnv });
    const postLaunch = await readDeployedLaunchSpec(configDest, spec).catch(() => null);
    const postFp = computeHostLaunchFingerprint({ spec, configDest, skillDest, launchSpec: postLaunch ?? { command: '', args: [], env: {} }, childEnv, repoRoot: anchorRepoRoot });
    if (!postLaunch || !postFp.executableAndScriptExist || postFp.fingerprint !== preFp.fingerprint) {
      return record(false, postFp.fingerprint, 'MCP configuration or executable changed during handshake verification.');
    }
    return record(result.ok, postFp.fingerprint, result.ok ? null : (result.error ?? 'MCP stdio initialize handshake failed'));
  }

  function probeExternalEditorHostInstalled(hostId: 'cindy' | 'cursor', childEnv: NodeJS.ProcessEnv): boolean {
    const desc = HOST_DESCRIPTORS[hostId];
    const customEnv = desc.envPathVar ? envSource[desc.envPathVar]?.trim() : '';
    if (customEnv) return Boolean(resolveCliBinaryPath(customEnv, { env: childEnv }));
    if (desc.binaryName && resolveCliBinaryPath(desc.binaryName, { env: childEnv })) return true;
    const candidates =
      hostId === 'cursor'
        ? process.platform === 'darwin'
          ? ['/Applications/Cursor.app', path.join(homeDir, 'Applications', 'Cursor.app')]
          : process.platform === 'win32'
            ? (envSource.LOCALAPPDATA ? [path.win32.join(envSource.LOCALAPPDATA, 'Programs', 'cursor', 'Cursor.exe')] : [])
            : ['/usr/share/cursor', '/opt/Cursor']
        : process.platform === 'darwin'
          ? ['/Applications/Cindy.app', path.join(homeDir, 'Applications', 'Cindy.app')]
          : [];
    return candidates.some((c) => { try { return fsSync.existsSync(c); } catch { return false; } });
  }

  async function deployPluginFiles(hostId: SupportedPluginHostId, serverOrigin: string) {
    const guide = buildGuide(serverOrigin);
    const spec = guide.hosts.find((h) => h.id === hostId);
    if (!spec) throw new Error(`Unsupported host "${hostId}".`);
    const skillContent = await fs
      .readFile(guide.skillSourcePath, 'utf8')
      .catch(() => fs.readFile(resolvePackageAssetPathFrom({ root: guide.repoRoot }, 'plugins', 'fieldnotes-skill', 'SKILL.md'), 'utf8'));
    const skillDest = resolveConfinedPath(spec.skillInstallPath, homeDir, guide.repoRoot, options.workspaceDir);
    await writeFileAtomic(skillDest, skillContent, 0o644);
    const configDest = resolveConfinedPath(spec.configPath, homeDir, guide.repoRoot, options.workspaceDir);
    if (spec.configFormat === 'toml') await upsertValidatedCodexTomlFile(configDest, spec.configSnippet);
    else await mergeMcpJsonConfigFile(configDest, parseJsoncObjectOrThrow(spec.configSnippet, configDest));
    return { spec, configDest, skillDest, anchorRepoRoot: guide.repoRoot };
  }

  async function probeCliHost(
    hostId: 'codex' | 'antigravity' | 'claude_code',
    childEnv: NodeJS.ProcessEnv,
    preloadedAgy?: ModelOnboardingStatus['antigravityAcp'],
  ): Promise<{ installed: boolean; loggedIn: boolean; detail: string }> {
    if (hostId === 'antigravity' && options.modelRouter && envSource.FIELDNOTES_AGY_PATH === undefined) {
      if (!(await fileExistsNonEmpty(path.join(localCliBinDir, 'agy')))) {
        const s = preloadedAgy ?? (await options.modelRouter.getAntigravityAcpStatus());
        return {
          installed: s.installed,
          loggedIn: Boolean(s.loggedIn && s.acpSupported),
          detail: s.loggedIn
            ? 'Google Antigravity 账号已通过官方 ACP 连接就绪。'
            : s.installed
              ? '已检测到 Antigravity CLI，点击下方按钮登录账号。'
              : isCloudAiStudio
                ? '云端 AI Studio 容器未预装本机 Antigravity 客户端；当前已自动启用内置 Gemini 引擎。'
                : '尚未检测到本机 Antigravity (`agy`) 客户端。',
        };
      }
    }
    const bin = resolveBinaryPath(hostId);
    const checkArgs = hostId === 'codex' ? [['login', 'status']] : hostId === 'claude_code' ? [['--version'], ['auth', 'status']] : [['--version'], ['acp', '--help']];
    const first = await execRunner(bin, checkArgs[0]!, { timeoutMs: hostId === 'codex' ? 4_500 : 4_000, env: childEnv });
    if (!first.ok && (first.errnoCode === 'ENOENT' || first.errnoCode === 'EACCES')) {
      const missing: Record<typeof hostId, string> = {
        codex: isCloudAiStudio ? '云端 AI Studio 容器未预装本机 Codex CLI；你可以直接使用内置 Gemini 引擎，或粘贴 OpenAI 密钥直连。' : '尚未检测到本机 Codex CLI，可点击一键安装或直接粘贴 OpenAI 密钥登录。',
        claude_code: isCloudAiStudio ? '云端 AI Studio 容器未预装本机 Claude Code CLI；你可以直接使用内置 Gemini 引擎，或输入 Anthropic 密钥直连。' : '尚未检测到本机 Claude Code CLI，可一键自动安装或使用 Anthropic 密钥直接连接。',
        antigravity: isCloudAiStudio ? '云端 AI Studio 容器未预装本机 Antigravity 客户端；当前已自动启用内置 Gemini 引擎。' : '尚未检测到本机 Antigravity (`agy`) 客户端。',
      };
      return { installed: false, loggedIn: false, detail: missing[hostId] };
    }
    const authRes = checkArgs[1] ? await execRunner(bin, checkArgs[1], { timeoutMs: 4_000, env: childEnv }) : first;
    const loggedIn = classifyCliAuthProbeOutput(authRes.stdout, authRes.stderr, authRes.ok).loggedIn;
    const details: Record<typeof hostId, [string, string]> = {
      codex: ['OpenAI Codex 账号已登录并就绪。', 'Codex CLI 已就绪，请在当前页面完成账号登录。'],
      claude_code: ['Claude Code 账号已登录，可直接协同调用工作区。', 'Claude Code 已安装，点击下方按钮即可在页面内登录账号或使用密钥直连。'],
      antigravity: ['Google Antigravity ACP 已就绪。', '已安装 Antigravity CLI，请完成账号授权登录。'],
    };
    return { installed: true, loggedIn, detail: loggedIn ? details[hostId][0] : details[hostId][1] };
  }

  const isProfileVerified = (
    hostId: SupportedPluginHostId,
    p: ProviderProfileDTO,
    ledger: Partial<Record<SupportedPluginHostId, HostApiAuthLedgerEntry>>,
    onboarding: ModelOnboardingStatus | null,
  ) => {
    const allowKeyless =
      hostId === 'antigravity' &&
      (p.kind === 'vertex_adc'
        ? Boolean(p.extraConfig?.hasCredentialsJson || onboarding?.envDetected?.vertexAdc)
        : p.kind === 'gemini_api' && !normalizeOrigin(p.baseUrl)
          ? Boolean(onboarding?.envDetected?.geminiApiKey || envSource.GEMINI_API_KEY?.trim())
          : false);
    return isHostApiProfileVerified(hostId, p, ledger, allowKeyless);
  };

  async function ensureCompanionGeminiSlots() {
    if (!options.modelRouter) return;
    const latest = await options.modelRouter.getOnboardingStatus().catch(() => null);
    if (!latest?.envDetected?.geminiApiKey && !envSource.GEMINI_API_KEY?.trim()) return;
    const bindSlots: Partial<Record<'multimodal_ingest' | 'embedding', string>> = {};
    if (!latest?.slots?.multimodal_ingest?.configured) bindSlots.multimodal_ingest = 'gemini-4-hydrogen';
    if (!latest?.slots?.embedding?.configured) bindSlots.embedding = 'gemini-embedding-2';
    if (Object.keys(bindSlots).length > 0) {
      await options.modelRouter.upsertProviderProfile({
        id: 'prov-aistudio-builtin-gemini', kind: 'gemini_api', label: 'AI Studio Built-in Gemini',
        defaultModel: 'gemini-4-hydrogen', enabled: true, bindSlots,
      });
    }
  }

  async function autoBindInRouterIfEligible(
    hostId: SupportedPluginHostId,
    opts?: { prefer?: 'cli' | 'api' },
  ): Promise<{ ok: boolean; providerId: string | null; error?: string }> {
    const desc = HOST_DESCRIPTORS[hostId];
    if (desc.mcpOnly) return { ok: false, providerId: null };
    if (!options.modelRouter) return { ok: false, providerId: null, error: '模型路由服务未初始化。' };
    try {
      const childEnv = buildChildEnv();
      const [onboarding, apiAuthLedger] = await Promise.all([
        options.modelRouter.getOnboardingStatus().catch(() => null),
        apiAuthLedgerStore.read(),
      ]);
      const activeSlotOrder = getActiveSlotOrder(onboarding);
      const activeSlotIds = new Set(activeSlotOrder);
      const { keyProfiles } = findHostProfiles(hostId, onboarding?.providers ?? []);
      const verifiedKeys = keyProfiles.filter((p) => isProfileVerified(hostId, p, apiAuthLedger, onboarding));
      const activeKeyId = activeSlotOrder.find((id) => verifiedKeys.some((p) => p.id === id)) ?? null;
      const keyProfile = pickPrimaryKeyProfile(verifiedKeys, activeKeyId, desc.keyId, () => true);
      let targetProviderId: string | null = null;

      const bindCliProfile = async () => {
        await options.modelRouter!.upsertProviderProfile({
          id: desc.canonicalCliId!,
          kind: desc.cliKind!,
          label: desc.cliLabel!,
          defaultModel: desc.cliDefaultModel!,
          enabled: true,
          bindSlots: { fast_extract: desc.cliDefaultModel!, deep_reasoning: desc.cliDefaultModel! },
        });
        await ensureCompanionGeminiSlots();
        targetProviderId = desc.canonicalCliId!;
      };

      const bindKeyProfile = async (profile: ProviderProfileDTO) => {
        const modelId = profile.defaultModel || desc.defaultKeyModel!;
        await options.modelRouter!.updateSlotBindings({
          bindings:
            hostId === 'antigravity'
              ? [
                  { slot: 'multimodal_ingest', providerId: profile.id, modelId },
                  { slot: 'fast_extract', providerId: profile.id, modelId: 'gemini-3.1-flash-lite' },
                  { slot: 'deep_reasoning', providerId: profile.id, modelId },
                  { slot: 'embedding', providerId: profile.id, modelId: 'gemini-embedding-2' },
                ]
              : [
                  { slot: 'fast_extract', providerId: profile.id, modelId },
                  { slot: 'deep_reasoning', providerId: profile.id, modelId },
                ],
        });
        if (hostId !== 'antigravity') await ensureCompanionGeminiSlots();
        targetProviderId = profile.id;
      };

      if (hostId === 'antigravity') {
        const cli = await probeCliHost('antigravity', childEnv, onboarding?.antigravityAcp);
        if (opts?.prefer !== 'api' && cli.installed && cli.loggedIn) {
          await bindCliProfile();
        } else if (keyProfile?.hasApiKey) {
          await bindKeyProfile(keyProfile);
        } else if (onboarding?.envDetected?.geminiApiKey || envSource.GEMINI_API_KEY?.trim() || onboarding?.envDetected?.vertexAdc) {
          const isGemini = Boolean(onboarding?.envDetected?.geminiApiKey || envSource.GEMINI_API_KEY?.trim());
          const deepModel = isGemini ? (keyProfile?.defaultModel || 'gemini-4-hydrogen') : 'gemini-4-hydrogen';
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-agy-gemini',
            kind: isGemini ? 'gemini_api' : 'vertex_adc',
            label: isGemini ? 'Google Antigravity (Gemini)' : 'Google Antigravity (Vertex AI)',
            defaultModel: deepModel,
            enabled: true,
            bindSlots: { multimodal_ingest: deepModel, fast_extract: 'gemini-3.1-flash-lite', deep_reasoning: deepModel, embedding: 'gemini-embedding-2' },
          });
          await apiAuthLedgerStore.write('antigravity', {
            verified: true, providerId: 'prov-host-agy-gemini', maskedApiKey: null, normalizedOrigin: null, modelId: deepModel, verifiedAt: new Date().toISOString(),
          });
          targetProviderId = 'prov-host-agy-gemini';
        } else {
          return { ok: false, providerId: null, error: 'Google Antigravity 尚未连接 ACP 或 Gemini 密钥。' };
        }
      } else if (hostId === 'deepseek_harness') {
        const dsh = onboarding?.cliHarnesses?.find((h) => h.id === 'dsh');
        if (keyProfile?.hasApiKey) await bindKeyProfile(keyProfile);
        else if (dsh?.loggedIn && dsh?.ready) await bindCliProfile();
        else return { ok: false, providerId: null, error: 'DeepSeek 尚未配置有效 API 密钥。' };
      } else {
        const cli = await probeCliHost(hostId as 'codex' | 'claude_code', childEnv);
        const preferKey = Boolean(keyProfile) && (opts?.prefer === 'api' || (opts?.prefer !== 'cli' && (activeSlotIds.has(keyProfile!.id) || !cli.loggedIn)));
        if (preferKey && keyProfile) await bindKeyProfile(keyProfile);
        else if (cli.loggedIn) await bindCliProfile();
        else if (keyProfile) await bindKeyProfile(keyProfile);
        else {
          return {
            ok: false,
            providerId: null,
            error: hostId === 'codex' ? 'Codex 尚未登录账号或绑定有效 OpenAI 密钥。' : 'Claude Code 尚未登录账号或绑定 Anthropic 密钥。',
          };
        }
      }

      const readBack = await options.modelRouter.getOnboardingStatus().catch(() => null);
      const boundMatches = Boolean(
        targetProviderId &&
          readBack?.slots?.deep_reasoning?.configured && readBack.slots.deep_reasoning.providerId === targetProviderId &&
          readBack?.slots?.fast_extract?.configured && readBack.slots.fast_extract.providerId === targetProviderId,
      );
      if (!boundMatches) {
        return { ok: false, providerId: null, error: `模型路由未确认绑定 ${targetProviderId ?? hostId}，请检查对应凭据或 CLI 就绪状态。` };
      }
      return { ok: true, providerId: targetProviderId };
    } catch (err) {
      return { ok: false, providerId: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function buildHostState(
    spec: HostPluginConfigSpec,
    anchorRepoRoot?: string,
    opts?: { preloadedOnboarding?: ModelOnboardingStatus | null },
  ): Promise<HostAgentLiveState> {
    const desc = HOST_DESCRIPTORS[spec.id];
    const childEnv = buildChildEnv();
    const [deployment, apiAuthLedger, onboarding] = await Promise.all([
      inspectDeploymentAndHandshake(spec, childEnv, anchorRepoRoot),
      apiAuthLedgerStore.read(),
      opts?.preloadedOnboarding !== undefined
        ? Promise.resolve(opts.preloadedOnboarding)
        : options.modelRouter
          ? options.modelRouter.getOnboardingStatus().catch(() => null)
          : Promise.resolve(null),
    ]);
    const { pluginConfigured, handshakeVerified, verifiedAt, handshakeError } = deployment;
    const unverifiedStatusLabel = handshakeError ? 'MCP 自检未通过' : 'MCP 待自检验证';
    const unverifiedDetail = handshakeError
      ? `配置已写入 ${spec.configPath}，但本地 MCP stdio initialize 握手自检未通过：${handshakeError}`
      : `配置文件 ${spec.configPath} 已存在，请重新执行一键部署完成 MCP stdio 握手验证。`;
    const baseFields = {
      id: desc.id, name: desc.name, shortName: desc.shortName, accountProviderName: desc.accountProviderName, tagline: desc.tagline,
      pluginConfigured, handshakeVerified, mcpHandshakeVerified: handshakeVerified, verifiedAt, handshakeError,
      apiKeyLabel: desc.apiKeyLabel, apiKeyPlaceholder: desc.apiKeyPlaceholder, apiKeyPortalUrl: desc.apiKeyPortalUrl,
      fallbackInstallCommand: desc.fallbackInstallCommand, fallbackLoginCommand: desc.fallbackLoginCommand,
      configPath: spec.configPath, skillInstallPath: spec.skillInstallPath,
    };

    if (desc.mcpOnly) {
      const ready = pluginConfigured && handshakeVerified;
      return {
        ...baseFields,
        cliInstalled: probeExternalEditorHostInstalled(desc.id as 'cindy' | 'cursor', childEnv),
        loggedIn: false, boundInRouter: false, ready, cliLoggedIn: false, apiVerified: false, hasStoredKey: false,
        activeProviderId: null, accounts: [], matchedProfiles: [],
        restartHint: buildRestartHint(desc.name, true, pluginConfigured, handshakeVerified),
        statusLabel: ready ? desc.readyConnectedLabel : pluginConfigured ? unverifiedStatusLabel : '点击一键部署',
        detailMessage: ready
          ? `${desc.name} 配置文件与 SKILL.md 已写入且 MCP 握手自检通过（仅 MCP 接入，重启/刷新 ${desc.name} 后即可调用全部 FieldNotes 研究工具）。`
          : pluginConfigured ? unverifiedDetail : `支持一键写入 ${spec.configPath} 与研究 SKILL.md（仅 MCP 接入），无需账号登录。`,
        supportsAutoCliInstall: false, supportsBrowserLogin: false, supportsApiKeyLogin: false,
        supportsRouterBinding: false, supportsAccountLogin: false, defaultModel: 'host-agent-session', loginSession: null,
      };
    }

    const orderedSlots = getActiveSlotOrder(onboarding);
    const configuredSlotSet = new Set(
      orderedSlots.length > 0
        ? orderedSlots
        : Object.values(onboarding?.slots ?? {}).filter((s) => Boolean(s?.configured && s?.providerId)).map((s) => s!.providerId!),
    );
    const { cliProfiles, keyProfiles } = findHostProfiles(spec.id, onboarding?.providers ?? []);
    const candidates = [...keyProfiles.map((p) => p.id), ...cliProfiles.map((p) => p.id), ...(desc.cliSlotId ? [desc.cliSlotId] : [])];
    const activeProviderId =
      orderedSlots.find((id) => candidates.includes(id)) ??
      candidates.find((id) => configuredSlotSet.has(id)) ??
      null;
    const boundInRouter = Boolean(activeProviderId);
    const checkVerified = (p: ProviderProfileDTO) => isProfileVerified(spec.id, p, apiAuthLedger, onboarding);
    const primaryKey = pickPrimaryKeyProfile(keyProfiles, activeProviderId, desc.keyId, checkVerified);
    const activeKey = activeProviderId ? keyProfiles.find((p) => p.id === activeProviderId) : undefined;
    const apiVerified = activeKey ? checkVerified(activeKey) : keyProfiles.some(checkVerified);
    const hasStoredKey = keyProfiles.some((p) => Boolean(p.hasApiKey));

    const seen = new Set<string>();
    const matchedProfiles: HostMatchedProfileSummary[] = [];
    for (const [list, isKey] of [[keyProfiles, true], [cliProfiles, false]] as const) {
      for (const p of list) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        matchedProfiles.push({
          id: p.id, kind: p.kind, label: p.label, baseUrl: p.baseUrl ?? null, defaultModel: p.defaultModel ?? null,
          hasApiKey: Boolean(p.hasApiKey), maskedApiKey: p.maskedApiKey ?? null,
          apiVerified: isKey ? checkVerified(p) : false, active: Boolean(activeProviderId && p.id === activeProviderId),
        });
      }
    }

    let cliInstalled = false;
    let cliLoggedIn = false;
    let cliDetail = '';
    const builtInGeminiAvailable = Boolean(
      onboarding?.envDetected?.geminiApiKey || envSource.GEMINI_API_KEY?.trim() || onboarding?.envDetected?.vertexAdc,
    );

    if (spec.id === 'deepseek_harness') {
      const dsh = onboarding?.cliHarnesses?.find((h) => h.id === 'dsh');
      cliInstalled = Boolean(dsh?.installed ?? true);
      cliLoggedIn = Boolean(dsh?.loggedIn && dsh?.ready);
    } else {
      const cli = await probeCliHost(spec.id as 'codex' | 'antigravity' | 'claude_code', childEnv, onboarding?.antigravityAcp);
      cliInstalled = cli.installed;
      cliLoggedIn = Boolean(cli.loggedIn);
      cliDetail = cli.detail;
    }

    const loggedIn = cliLoggedIn || apiVerified;
    const ready = pluginConfigured && handshakeVerified && loggedIn;
    const sessionSnap = getSessionSnapshot(spec.id);
    if (sessionSnap?.active && (spec.id === 'antigravity' ? loggedIn : cliLoggedIn)) clearSession(spec.id);

    const statusLabel = ready
      ? boundInRouter ? '已就绪 · 当前引擎' : desc.readyConnectedLabel
      : pluginConfigured
        ? !handshakeVerified
          ? unverifiedStatusLabel
          : spec.id === 'antigravity'
            ? builtInGeminiAvailable ? '插件已就绪 · 可一键启用' : cliInstalled ? '已部署 · 待登录账号' : '插件已就绪 · 待连接密钥或客户端'
            : desc.pendingLoginLabel!
        : '点击一键部署';

    const usingKey = Boolean(primaryKey) && apiVerified && (activeProviderId === primaryKey!.id || !cliLoggedIn);
    let detailMessage: string;
    if (pluginConfigured && !handshakeVerified) {
      detailMessage = unverifiedDetail;
    } else if (spec.id === 'antigravity') {
      detailMessage =
        apiVerified && !cliLoggedIn
          ? primaryKey?.hasApiKey
            ? desc.keyConnectedDetail!
            : '已自动部署 Antigravity MCP 与研究技能，并启用内置 Gemini 深度推理引擎。'
          : !cliInstalled && builtInGeminiAvailable
            ? '点击下方一键按钮即可自动部署 Antigravity 配置并启用 Google Gemini 引擎（无需安装本机客户端）。'
            : cliDetail;
    } else if (spec.id === 'deepseek_harness') {
      detailMessage = ready
        ? apiVerified
          ? `DeepSeek 账号已连接（${primaryKey?.defaultModel ?? 'deepseek-chat'}），插件与内置引擎均已生效。`
          : 'DeepSeek Harness CLI 已登录并就绪，插件与内置引擎均已生效。'
        : '插件支持零命令行一键部署，输入你的 DeepSeek 账号密钥即可完成登录。';
    } else {
      detailMessage = usingKey ? desc.keyConnectedDetail! : cliDetail;
    }

    const defaultModel =
      spec.id === 'antigravity'
        ? primaryKey?.defaultModel || 'gemini-4-hydrogen'
        : spec.id === 'deepseek_harness'
          ? primaryKey?.defaultModel || 'deepseek-chat'
          : spec.id === 'claude_code'
            ? usingKey && primaryKey?.defaultModel ? primaryKey.defaultModel : cliLoggedIn ? 'default' : primaryKey?.defaultModel || desc.defaultKeyModel!
            : usingKey && primaryKey?.defaultModel ? primaryKey.defaultModel : 'default';

    return {
      ...baseFields,
      cliInstalled, loggedIn, boundInRouter, ready, cliLoggedIn, apiVerified, hasStoredKey, activeProviderId,
      accounts: matchedProfiles, matchedProfiles,
      restartHint: buildRestartHint(desc.shortName, false, pluginConfigured, handshakeVerified),
      statusLabel, detailMessage,
      supportsAutoCliInstall: Boolean(desc.supportsAutoCliInstall), supportsBrowserLogin: Boolean(desc.supportsBrowserLogin),
      supportsApiKeyLogin: Boolean(desc.supportsApiKeyLogin), supportsRouterBinding: true, supportsAccountLogin: true,
      defaultModel,
      loginSession: spec.id === 'deepseek_harness' ? null : (spec.id === 'antigravity' ? loggedIn : cliLoggedIn) ? null : getSessionSnapshot(spec.id),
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
      hostId, child: null, buffer: '', authUrl: null, userCode: null,
      acceptsCodeInput: false, error: null, startedAt: new Date().toISOString(), exited: false, timer: null,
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
        const spawnTarget = spawnFn === spawn ? resolveCliSpawnTarget(bin, chosenArgs, { env: childEnv }) : null;
        child = spawnFn(spawnTarget ? spawnTarget.command : bin, spawnTarget ? spawnTarget.args : chosenArgs, {
          env: { ...childEnv, ...(spawnTarget?.extraEnv ?? {}), BROWSER: 'true' },
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        state.exited = true;
        state.error = err instanceof Error ? err.message : String(err);
        return finishWait();
      }
      state.child = child;
      const onChunk = (chunk: Buffer | string) => {
        state.buffer = `${state.buffer}${chunk.toString()}`.slice(-16_384);
        const parsed = parseCliAuthOutput(state.buffer);
        if (parsed.authUrl) state.authUrl = parsed.authUrl;
        if (parsed.userCode) state.userCode = parsed.userCode;
        if (parsed.acceptsCodeInput) state.acceptsCodeInput = true;
        if (state.authUrl || state.userCode) finishWait();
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
        if (code === 0) void autoBindInRouterIfEligible(hostId, { prefer: 'cli' });
        else if (code !== 0 && argsList.length > 1 && /unknown option|unrecognized|invalid argument|unknown command/i.test(state.buffer)) {
          void spawnInteractiveCliLogin(hostId, bin, argsList.slice(1), childEnv).then(finishWait);
          return;
        }
        finishWait();
      });
      setTimeout(finishWait, 1_800).unref?.();
      state.timer = setTimeout(() => clearSession(hostId), 5 * 60 * 1000);
      state.timer.unref?.();
    });
  }

  const hostSlotMap = (hostId: SupportedPluginHostId, modelId: string): Record<string, string> =>
    hostId === 'antigravity'
      ? { multimodal_ingest: modelId, fast_extract: 'gemini-3.1-flash-lite', deep_reasoning: modelId, embedding: 'gemini-embedding-2' }
      : hostId === 'codex'
        ? { multimodal_ingest: modelId, fast_extract: modelId, deep_reasoning: modelId }
        : { fast_extract: modelId, deep_reasoning: modelId };

  const loginResponse = (host: HostAgentLiveState, overrides: Partial<HostLoginResponse> & { message: string }): HostLoginResponse => ({
    ok: false, verified: false, boundInRouter: false, providerId: null,
    cliLoggedIn: Boolean(host.cliLoggedIn), apiVerified: Boolean(host.apiVerified), mcpHandshakeVerified: host.handshakeVerified,
    fallbackRequired: false, handshakeVerified: host.handshakeVerified, restartRequired: true, handshakeError: host.handshakeError,
    host, ...overrides,
  });

  const makeHandshakeFailHost = (state: HostAgentLiveState, configPath: string, errMsg: string): HostAgentLiveState => ({
    ...state, ready: false, statusLabel: 'MCP 自检未通过',
    detailMessage: `配置已写入 ${configPath}，但本地 MCP stdio initialize 握手自检未通过：${errMsg}`,
    handshakeVerified: false, mcpHandshakeVerified: false, verifiedAt: null, restartRequired: true, handshakeError: errMsg,
  });

  return {
    isValidHostId: isValidPluginHostId,

    async getHostsStatus(serverOrigin: string): Promise<HostsStatusResponse> {
      const guide = buildGuide(serverOrigin, { ensureLaunchers: false });
      const onboarding = options.modelRouter ? await options.modelRouter.getOnboardingStatus().catch(() => null) : null;
      const hosts = await Promise.all(guide.hosts.map((spec) => buildHostState(spec, guide.repoRoot, { preloadedOnboarding: onboarding })));
      return {
        serverOrigin: guide.serverOrigin, mcpEndpointUrl: guide.mcpEndpointUrl,
        ppStructureUrl: guide.ppStructureConfiguredUrl ?? guide.ppStructureDefaultUrl,
        ppStructureConfigured: Boolean(envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim()),
        runtimeEnvironment: isCloudAiStudio ? 'cloud_aistudio' : 'local',
        builtInGeminiReady: Boolean(onboarding?.envDetected?.geminiApiKey), hosts,
      };
    },

    async getSingleHostState(hostId: SupportedPluginHostId, serverOrigin: string): Promise<HostAgentLiveState> {
      const guide = buildGuide(serverOrigin, { ensureLaunchers: false });
      const spec = guide.hosts.find((h) => h.id === hostId);
      if (!spec) throw new Error(`Unsupported host "${hostId}".`);
      return buildHostState(spec, guide.repoRoot);
    },

    async setupHost(hostId, serverOrigin, opts): Promise<HostSetupResponse> {
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const { spec, configDest, skillDest, anchorRepoRoot } = await deployPluginFiles(hostId, serverOrigin);
      const childEnv = buildChildEnv();
      const handshakeResult = verifyMcpHandshakeEnabled
        ? await runAndPersistHandshake({ hostId, spec, configDest, skillDest, anchorRepoRoot, serverOrigin, childEnv })
        : null;

      let installFailedMessage: string | null = null;
      const npmPkg = HOST_DESCRIPTORS[hostId].npmPackage;
      if ((!handshakeResult || handshakeResult.ok) && opts?.autoInstallCli && npmPkg) {
        await fs.mkdir(localCliPrefix, { recursive: true, mode: 0o700 }).catch(() => undefined);
        const installRes = await execRunner(
          'npm',
          ['install', '--prefix', localCliPrefix, '--no-audit', '--no-fund', '--loglevel=error', npmPkg],
          { timeoutMs: 45_000, env: childEnv },
        );
        if (!installRes.ok) {
          installFailedMessage = '插件配置已就绪，但当前环境自动安装 CLI 受限；你可以直接在页面内用密钥连接，或在终端运行下方备用安装命令。';
        }
      }

      const isMcpOnly = Boolean(HOST_DESCRIPTORS[hostId].mcpOnly);
      const stateAfter = await buildHostState(spec, anchorRepoRoot);
      let explicitBindResult: { ok: boolean; providerId: string | null; error?: string } | null = null;
      if ((!handshakeResult || handshakeResult.ok) && !isMcpOnly) {
        if (opts?.activateInRouter === true) explicitBindResult = await autoBindInRouterIfEligible(hostId);
        else if (opts?.activateInRouter !== false && stateAfter.loggedIn) await autoBindInRouterIfEligible(hostId);
      }
      const finalState = await buildHostState(spec, anchorRepoRoot);
      if (handshakeResult && !handshakeResult.ok) {
        const errMsg = handshakeResult.error ?? 'MCP stdio initialize handshake failed';
        const failedHost = makeHandshakeFailHost(finalState, spec.configPath, errMsg);
        return {
          ok: false, fallbackRequired: true, handshakeVerified: false, restartRequired: true, handshakeError: errMsg,
          boundInRouter: isMcpOnly ? false : failedHost.boundInRouter, providerId: isMcpOnly ? null : (failedHost.activeProviderId ?? null),
          verifiedAt: null, message: `${finalState.shortName} 配置已写入，但本地 MCP stdio initialize 握手自检未通过（${errMsg}）。`, host: failedHost,
        };
      }
      const host: HostAgentLiveState = {
        ...finalState, boundInRouter: isMcpOnly ? false : finalState.boundInRouter,
        activeProviderId: isMcpOnly ? null : (finalState.activeProviderId ?? null), mcpHandshakeVerified: finalState.handshakeVerified, restartRequired: true,
      };
      const baseResp = {
        handshakeVerified: host.handshakeVerified, restartRequired: true, handshakeError: null as string | null,
        boundInRouter: isMcpOnly ? false : host.boundInRouter, providerId: isMcpOnly ? null : (host.activeProviderId ?? null),
        verifiedAt: host.verifiedAt ?? null, host,
      };

      if (!isMcpOnly && opts?.activateInRouter === true && explicitBindResult && (!explicitBindResult.ok || !host.boundInRouter)) {
        return { ...baseResp, ok: false, fallbackRequired: false, boundInRouter: false, providerId: null, message: explicitBindResult.error || `无法将 ${host.shortName} 设为当前引擎，请先完成账号登录或密钥验证。` };
      }
      if (installFailedMessage) return { ...baseResp, ok: false, fallbackRequired: true, message: installFailedMessage };
      if (opts?.autoInstallCli && !host.cliInstalled) {
        return { ...baseResp, ok: false, fallbackRequired: true, message: '插件与技能已自动配置好，但未检测到本机客户端；请在终端执行下方命令完成安装。' };
      }
      const message = isMcpOnly
        ? `${host.shortName} MCP 与研究技能已写入且本地 MCP 握手自检通过（仅 MCP 接入，重启/刷新宿主客户端后生效 · Configured & MCP handshake verified, restart host to load）。`
        : host.ready
          ? host.boundInRouter
            ? `${host.shortName} 配置已写入且本地 MCP 握手自检通过，已设为当前引擎（重启/刷新宿主客户端后生效 · Configured & MCP handshake verified, restart host to load）。`
            : `${host.shortName} 配置已写入且本地 MCP 握手自检通过（重启/刷新宿主客户端后生效 · Configured & MCP handshake verified, restart host to load）。`
          : `${host.shortName} 插件已写入且本地 MCP 握手自检通过（重启/刷新宿主客户端并在页面登录账号后生效 · Configured & MCP handshake verified, restart host to load）。`;
      return { ...baseResp, ok: true, fallbackRequired: false, message };
    },

    async loginHost(hostId, serverOrigin, req): Promise<HostLoginResponse> {
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const { spec, configDest, skillDest, anchorRepoRoot } = await deployPluginFiles(hostId, serverOrigin);
      const childEnv = buildChildEnv();
      const desc = HOST_DESCRIPTORS[hostId];

      if (verifyMcpHandshakeEnabled) {
        const inspect = await inspectDeploymentAndHandshake(spec, childEnv, anchorRepoRoot);
        if (!inspect.handshakeVerified) {
          const hs = await runAndPersistHandshake({ hostId, spec, configDest, skillDest, anchorRepoRoot, serverOrigin, childEnv });
          if (!hs.ok) {
            const failed = await buildHostState(spec, anchorRepoRoot);
            const errMsg = hs.error ?? 'MCP stdio initialize handshake failed';
            return loginResponse(makeHandshakeFailHost(failed, spec.configPath, errMsg), {
              apiVerified: false, fallbackRequired: true, message: `${failed.shortName} 配置已写入，但本地 MCP stdio initialize 握手自检未通过（${errMsg}）。`,
            });
          }
        }
      }

      if (desc.mcpOnly) {
        const state = await buildHostState(spec, anchorRepoRoot);
        return loginResponse(state, {
          ok: state.ready, verified: state.ready, boundInRouter: false, providerId: null, cliLoggedIn: false, apiVerified: false,
          fallbackRequired: !state.ready,
          message: state.ready
            ? `${state.shortName} MCP 与研究技能包已自动配置完成（仅 MCP 接入，重启/刷新宿主客户端后生效）。`
            : `${state.shortName} MCP 配置已写入，但尚未完成握手自检验证。`,
        });
      }

      const failLogin = async (message: string, cliLoggedIn: boolean, fallbackRequired = false) => {
        const st = await buildHostState(spec, anchorRepoRoot);
        return loginResponse(st, { cliLoggedIn, apiVerified: false, fallbackRequired, restartRequired: st.pluginConfigured, message });
      };

      const runSafeTest = async (input: Parameters<NonNullable<typeof options.modelRouter>['testProviderConnection']>[0]) => {
        if (!options.modelRouter) return { ok: false, latencyMs: 0, message: '模型路由服务未初始化。' };
        try {
          const res = await options.modelRouter.testProviderConnection(input);
          return { ok: Boolean(res.ok), latencyMs: res.latencyMs ?? 0, message: res.message || (res.ok ? 'OK' : '连通性或凭据验证失败。') };
        } catch (err) {
          return { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : String(err) };
        }
      };

      if (req.mode === 'code') {
        const cleanCode = (req.authCode ?? '').trim();
        if (!cleanCode || CONTROL_CHAR_RE.test(cleanCode)) {
          return failLogin('请输入有效的授权验证码。', Boolean((await buildHostState(spec, anchorRepoRoot)).cliLoggedIn));
        }
        const session = activeSessions.get(hostId);
        if (session?.child?.stdin && !session.exited) {
          session.child.stdin.write(`${cleanCode}\n`);
          await new Promise((r) => setTimeout(r, 1_200));
        }
        if ((await buildHostState(spec, anchorRepoRoot)).cliLoggedIn) await autoBindInRouterIfEligible(hostId, { prefer: 'cli' });
        const refreshed = await buildHostState(spec, anchorRepoRoot);
        const verified = Boolean(refreshed.cliLoggedIn);
        return loginResponse(refreshed, {
          ok: verified, verified, boundInRouter: verified ? refreshed.boundInRouter : false, providerId: verified ? (refreshed.activeProviderId ?? null) : null,
          message: verified ? `${refreshed.shortName} 账号授权成功！` : '已提交授权码，正在等待客户端确认登录状态…',
        });
      }

      if (req.mode === 'api_key' || hostId === 'deepseek_harness') {
        const trimmedKey = (req.apiKey ?? '').trim();
        if (trimmedKey && CONTROL_CHAR_RE.test(trimmedKey)) {
          return failLogin('密钥格式无效（仅支持可打印 ASCII 字符）。', Boolean((await buildHostState(spec, anchorRepoRoot)).cliLoggedIn));
        }
        if (!options.modelRouter) {
          return failLogin('模型路由服务未初始化。', Boolean((await buildHostState(spec, anchorRepoRoot)).cliLoggedIn));
        }

        let targetId = desc.keyId!;
        let targetBaseUrl = desc.keyBaseUrl;
        let targetLabel = desc.keyLabel!;
        let cliLoggedIn = false;
        let codexCliInstalled = false;
        let useSavedAuth = false;

        if (hostId === 'deepseek_harness') {
          const onboarding = await options.modelRouter.getOnboardingStatus().catch(() => null);
          cliLoggedIn = Boolean(onboarding?.cliHarnesses?.find((h) => h.id === 'dsh')?.loggedIn);
          const { keyProfiles } = findHostProfiles('deepseek_harness', onboarding?.providers ?? []);
          const existing = keyProfiles.find((p) => p.id === desc.keyId && Boolean(p.hasApiKey)) ?? keyProfiles.find((p) => Boolean(p.hasApiKey));
          if (!trimmedKey && !existing?.hasApiKey) return failLogin('请输入你的 DeepSeek 账号密钥 (sk-...)。', cliLoggedIn);
          if (!trimmedKey && existing) {
            targetId = existing.id;
            targetBaseUrl = existing.baseUrl ?? desc.keyBaseUrl;
            targetLabel = existing.label;
            useSavedAuth = true;
          }
        } else if (hostId === 'antigravity') {
          const [onboarding, cli] = await Promise.all([options.modelRouter.getOnboardingStatus().catch(() => null), probeCliHost('antigravity', childEnv)]);
          cliLoggedIn = cli.loggedIn;
          if (!trimmedKey && !onboarding?.envDetected?.geminiApiKey && !envSource.GEMINI_API_KEY?.trim()) {
            return failLogin('请输入 Google Gemini API Key (AIzaSy...)。', cliLoggedIn);
          }
          useSavedAuth = !trimmedKey;
        } else {
          const cli = await probeCliHost(hostId as 'codex' | 'claude_code', childEnv);
          cliLoggedIn = cli.loggedIn;
          codexCliInstalled = hostId === 'codex' && cli.installed;
          if (!trimmedKey) {
            return failLogin(
              hostId === 'claude_code' ? '请输入 Anthropic API Key (sk-ant-...)，或使用浏览器授权登录。' : '请输入 OpenAI API Key (sk-...)，或使用上方浏览器登录按钮。',
              cliLoggedIn,
            );
          }
        }

        const chosenModel = (req.modelId ?? '').trim() || desc.defaultKeyModel!;
        const testRes = await runSafeTest({
          ...(useSavedAuth && hostId === 'deepseek_harness' ? { providerId: targetId } : {}),
          kind: desc.keyKind!,
          ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : {}),
          apiKey: trimmedKey || undefined,
          authMode: useSavedAuth ? 'saved' : 'replace',
          exactModelRequired: true,
          modelId: chosenModel,
        });
        if (!testRes.ok) {
          const prefix: Record<SupportedPluginHostId, string> = {
            deepseek_harness: 'DeepSeek 账号密钥验证失败',
            antigravity: 'Google Gemini 密钥验证失败',
            claude_code: 'Anthropic Claude 密钥验证失败',
            codex: 'OpenAI 账号密钥验证失败',
            cindy: '', cursor: '',
          };
          return failLogin(`${prefix[hostId]}：${testRes.message}`, cliLoggedIn);
        }

        if (codexCliInstalled) {
          await execRunner(resolveBinaryPath('codex'), ['login', '--with-api-key'], { timeoutMs: 8_000, env: childEnv, stdinText: `${trimmedKey}\n` });
        }

        const savedStatus = await options.modelRouter.upsertProviderProfile({
          id: targetId,
          kind: desc.keyKind!,
          label: targetLabel,
          ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : {}),
          apiKey: trimmedKey || undefined,
          defaultModel: chosenModel,
          enabled: true,
          bindSlots: hostSlotMap(hostId, chosenModel),
        });
        const savedProfile = savedStatus.providers.find((p) => p.id === targetId);
        await apiAuthLedgerStore.write(hostId, {
          verified: true, providerId: targetId, maskedApiKey: savedProfile?.maskedApiKey ?? null,
          normalizedOrigin: targetBaseUrl ? normalizeOrigin(targetBaseUrl) : null, modelId: chosenModel, verifiedAt: new Date().toISOString(),
        });
        if (hostId !== 'antigravity') await autoBindInRouterIfEligible(hostId, { prefer: 'api' });

        const hostState = await buildHostState(spec, anchorRepoRoot);
        const okMsgs: Record<SupportedPluginHostId, string> = {
          deepseek_harness: `DeepSeek 账号已连接并验证通过（${testRes.latencyMs}ms）。`,
          antigravity: `Google Antigravity 已连接并设为当前引擎（${testRes.latencyMs}ms）。`,
          claude_code: `Claude 账号密钥已验证并连接（${testRes.latencyMs}ms），Claude Code 插件已自动部署就绪。`,
          codex: `OpenAI 账号密钥已验证并完成绑定（${testRes.latencyMs}ms），Codex 插件与引擎均已就绪。`,
          cindy: '', cursor: '',
        };
        return loginResponse(hostState, {
          ok: true, verified: true, boundInRouter: hostState.boundInRouter, providerId: hostState.activeProviderId ?? targetId,
          apiVerified: true, message: okMsgs[hostId],
        });
      }

      // 3. Interactive browser / OAuth / device-auth CLI login
      const preState = await buildHostState(spec, anchorRepoRoot);
      if (preState.cliLoggedIn) {
        const bindRes = await autoBindInRouterIfEligible(hostId, { prefer: 'cli' });
        const refreshed = await buildHostState(spec, anchorRepoRoot);
        if (options.modelRouter && (!bindRes.ok || !refreshed.boundInRouter)) {
          return loginResponse(refreshed, { message: bindRes.error || `${refreshed.shortName} CLI 已登录，但未能确认绑定到模型路由。` });
        }
        return loginResponse(refreshed, {
          ok: true, verified: true, boundInRouter: refreshed.boundInRouter,
          providerId: refreshed.activeProviderId ?? bindRes.providerId, message: `${refreshed.shortName} 已就绪并设为当前引擎。`,
        });
      }

      if (!preState.cliInstalled) {
        if (hostId === 'antigravity' && options.modelRouter) {
          const onboarding = await options.modelRouter.getOnboardingStatus().catch(() => null);
          if (onboarding?.envDetected?.geminiApiKey || envSource.GEMINI_API_KEY?.trim() || onboarding?.envDetected?.vertexAdc) {
            const bindRes = await autoBindInRouterIfEligible('antigravity');
            const boundState = await buildHostState(spec, anchorRepoRoot);
            if (bindRes.ok && boundState.ready) {
              return loginResponse(boundState, {
                ok: true, verified: true, boundInRouter: boundState.boundInRouter,
                providerId: boundState.activeProviderId ?? bindRes.providerId,
                message: 'Google Antigravity 插件已一键部署，并已自动连接内置 Gemini 深度推理引擎！',
              });
            }
          }
          return loginResponse(preState, {
            cliLoggedIn: false, fallbackRequired: true,
            message: '尚未检测到本机 Antigravity 客户端；你可以直接在下方输入 Google Gemini API Key 一键直连，或在终端运行安装命令。',
          });
        }
        return loginResponse(preState, {
          cliLoggedIn: false, fallbackRequired: true,
          message: preState.supportsAutoCliInstall
            ? `尚未检测到本机 ${preState.shortName}，可点击“自动安装 CLI”或使用密钥直接连接；若安装受限可在终端运行下方命令。`
            : `尚未检测到本机 ${preState.shortName} 客户端，请在终端运行下方命令完成安装与登录。`,
        });
      }

      const bin = resolveBinaryPath(hostId);
      const argsQueue =
        hostId === 'codex'
          ? req.mode === 'browser' ? [['login'], ['login', '--device-auth']] : [['login', '--device-auth'], ['login']]
          : desc.cliLoginArgs!;
      await spawnInteractiveCliLogin(hostId as 'codex' | 'antigravity' | 'claude_code', bin, argsQueue, childEnv);

      const postState = await buildHostState(spec, anchorRepoRoot);
      if (postState.cliLoggedIn) {
        const bindRes = await autoBindInRouterIfEligible(hostId, { prefer: 'cli' });
        const refreshed = await buildHostState(spec, anchorRepoRoot);
        return loginResponse(refreshed, {
          ok: true, verified: true, boundInRouter: refreshed.boundInRouter,
          providerId: refreshed.activeProviderId ?? bindRes.providerId, message: `${refreshed.shortName} 账号登录成功！`,
        });
      }
      if (postState.loginSession?.authUrl) {
        return loginResponse(postState, { ok: true, cliLoggedIn: false, message: '已生成官方登录链接，请点击下方按钮在浏览器完成账号授权。' });
      }
      return loginResponse(postState, {
        cliLoggedIn: false, fallbackRequired: true,
        message: '当前环境无法直接拉起交互式登录窗口，可使用密钥直接连接或在终端执行下方登录命令。',
      });
    },

    closeAllSessions(): void {
      for (const id of Array.from(activeSessions.keys())) clearSession(id);
    },
  };
}
