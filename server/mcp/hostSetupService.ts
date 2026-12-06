import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ManageableModelRouter } from '../providers/modelRouter';
import {
  buildPluginInstallGuide,
  type HostAgentLiveState,
  type HostLoginRequest,
  type HostLoginResponse,
  type HostLoginSessionSnapshot,
  type HostPluginConfigSpec,
  type HostSetupResponse,
  type HostsStatusResponse,
  type SupportedPluginHostId,
} from './hostConfigs';

export const SUPPORTED_PLUGIN_HOSTS: ReadonlyArray<SupportedPluginHostId> = [
  'codex',
  'antigravity',
  'claude_code',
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
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      {
        timeout: options.timeoutMs,
        env: options.env,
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
  env?: Record<string, string | undefined>;
  modelRouter?: ManageableModelRouter;
  execRunner?: ExecFileRunner;
  spawnImpl?: typeof spawn;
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
    opts?: { autoInstallCli?: boolean },
  ): Promise<HostSetupResponse>;
  loginHost(
    hostId: SupportedPluginHostId,
    serverOrigin: string,
    req: HostLoginRequest,
  ): Promise<HostLoginResponse>;
  closeAllSessions(): void;
}

function resolveConfinedPath(
  targetSpecPath: string,
  homeDir: string,
  repoRoot: string,
): string {
  const normalizedHome = path.resolve(homeDir);
  const normalizedRepo = path.resolve(repoRoot);

  if (targetSpecPath.startsWith('~/')) {
    const resolved = path.resolve(normalizedHome, targetSpecPath.slice(2));
    if (
      resolved !== normalizedHome &&
      !resolved.startsWith(normalizedHome + path.sep)
    ) {
      throw new Error('Target home config path escapes home directory boundary.');
    }
    return resolved;
  }

  const resolved = path.resolve(normalizedRepo, targetSpecPath);
  if (
    resolved !== normalizedRepo &&
    !resolved.startsWith(normalizedRepo + path.sep)
  ) {
    throw new Error('Target project config path escapes repository boundary.');
  }
  return resolved;
}

async function fileContains(filePath: string, needle: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw.includes(needle);
  } catch {
    return false;
  }
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function mergeJsonConfigFile(
  filePath: string,
  patch: Record<string, unknown>,
): Promise<void> {
  let current: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      current = parsed as Record<string, unknown>;
    }
  } catch {
    current = {};
  }

  const next: Record<string, unknown> = { ...current };
  for (const [key, val] of Object.entries(patch)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      current[key] &&
      typeof current[key] === 'object' &&
      !Array.isArray(current[key])
    ) {
      next[key] = {
        ...(current[key] as Record<string, unknown>),
        ...(val as Record<string, unknown>),
      };
    } else if (Array.isArray(val) && Array.isArray(current[key])) {
      const merged = [...(current[key] as unknown[])];
      for (const item of val) {
        if (!merged.includes(item)) merged.push(item);
      }
      next[key] = merged;
    } else {
      next[key] = val;
    }
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

async function upsertCodexTomlFile(
  filePath: string,
  tomlSnippet: string,
): Promise<void> {
  let existing = '';
  try {
    existing = await fs.readFile(filePath, 'utf8');
  } catch {
    existing = '';
  }

  const body = tomlSnippet.replace(/^#.*\n/, '').trim();
  if (existing.includes('[mcp_servers.fieldnotes]')) {
    return;
  }

  const next = existing.trim()
    ? `${existing.trimEnd()}\n\n${body}\n`
    : `${body}\n`;

  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, next, 'utf8');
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
  const localCliPrefix = path.join(baseDataDir, 'cli-bin');
  const localCliBinDir = path.join(localCliPrefix, 'node_modules', '.bin');

  const activeSessions = new Map<SupportedPluginHostId, ActiveLoginProcess>();

  function buildChildEnv(): NodeJS.ProcessEnv {
    const basePath = envSource.PATH || process.env.PATH || '';
    const childEnv: NodeJS.ProcessEnv = {
      ...(process.env as NodeJS.ProcessEnv),
      ...(envSource as NodeJS.ProcessEnv),
      HOME: homeDir,
      PATH: `${localCliBinDir}${path.delimiter}${basePath}`,
      TMPDIR: scratchDir,
      NO_COLOR: '1',
    };
    delete childEnv.NODE_OPTIONS;
    return childEnv;
  }

  async function resolveBinaryPath(
    hostId: SupportedPluginHostId,
  ): Promise<string> {
    if (hostId === 'codex') {
      const custom = envSource.FIELDNOTES_CODEX_PATH?.trim();
      if (custom) return custom;
      const localBin = path.join(localCliBinDir, 'codex');
      if (await fileExistsNonEmpty(localBin)) return localBin;
      return 'codex';
    }
    if (hostId === 'antigravity') {
      const custom = envSource.FIELDNOTES_AGY_PATH?.trim();
      if (custom) return custom;
      const localBin = path.join(localCliBinDir, 'agy');
      if (await fileExistsNonEmpty(localBin)) return localBin;
      return 'agy';
    }
    if (hostId === 'claude_code') {
      const custom = envSource.FIELDNOTES_CLAUDE_PATH?.trim();
      if (custom) return custom;
      const localBin = path.join(localCliBinDir, 'claude');
      if (await fileExistsNonEmpty(localBin)) return localBin;
      return 'claude';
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

  async function isPluginDeployed(spec: HostPluginConfigSpec): Promise<boolean> {
    const skillDest = resolveConfinedPath(
      spec.skillInstallPath,
      homeDir,
      repoRoot,
    );
    const configDest = resolveConfinedPath(spec.configPath, homeDir, repoRoot);
    const hasSkill = await fileExistsNonEmpty(skillDest);
    const hasMcp = await fileContains(configDest, 'fieldnotes');
    return hasSkill && hasMcp;
  }

  async function deployPluginFiles(
    hostId: SupportedPluginHostId,
    serverOrigin: string,
  ): Promise<HostPluginConfigSpec> {
    const guide = buildPluginInstallGuide({
      serverOrigin,
      repoRoot,
      nodeExecPath: process.execPath,
      ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      includeTokenPlaceholder: Boolean(envSource.FIELDNOTES_MCP_TOKEN?.trim()),
    });

    const spec = guide.hosts.find((h) => h.id === hostId);
    if (!spec) {
      throw new Error(`Unsupported host "${hostId}".`);
    }

    const skillContent = await fs.readFile(guide.skillSourcePath, 'utf8');
    const skillDest = resolveConfinedPath(
      spec.skillInstallPath,
      homeDir,
      repoRoot,
    );
    await fs.mkdir(path.dirname(skillDest), { recursive: true, mode: 0o700 });
    await fs.writeFile(skillDest, skillContent, 'utf8');

    const configDest = resolveConfinedPath(spec.configPath, homeDir, repoRoot);
    if (spec.configFormat === 'toml') {
      await upsertCodexTomlFile(configDest, spec.configSnippet);
    } else {
      const parsed = JSON.parse(spec.configSnippet) as Record<string, unknown>;
      await mergeJsonConfigFile(configDest, parsed);
    }

    return spec;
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
        detail: '尚未检测到本机 Claude Code CLI，可一键自动安装或使用 Anthropic 密钥直接连接。',
      };
    }

    const auth = await execRunner(bin, ['auth', 'status'], {
      timeoutMs: 4_000,
      env: childEnv,
    });
    const combined = `${auth.stdout}\n${auth.stderr}`.toLowerCase();
    const loggedIn =
      auth.ok &&
      !/not logged in|unauthenticated|logged out|login required|false/.test(
        combined,
      ) &&
      (combined.includes('logged') ||
        combined.includes('authenticated') ||
        combined.includes('claude') ||
        combined.includes('account') ||
        combined.includes('active') ||
        combined.includes('true'));

    return {
      installed: true,
      loggedIn,
      detail: loggedIn
        ? 'Claude Code 账号已登录，可直接协同调用工作区。'
        : 'Claude Code 已安装，点击下方按钮即可在页面内登录账号。',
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
        detail: '尚未检测到本机 Codex CLI，可点击一键安装或直接粘贴 OpenAI 密钥登录。',
      };
    }
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    const lower = combined.toLowerCase();
    const loggedOut =
      !res.ok ||
      /not logged in|logged out|unauthenticated|no active|not authenticated|please log in|session expired/.test(
        lower,
      );
    return {
      installed: true,
      loggedIn: !loggedOut,
      detail: !loggedOut
        ? 'OpenAI Codex 账号已登录并就绪。'
        : 'Codex CLI 已就绪，请在当前页面完成账号登录。',
    };
  }

  async function probeAntigravityCli(
    childEnv: NodeJS.ProcessEnv,
  ): Promise<{ installed: boolean; loggedIn: boolean; detail: string }> {
    if (options.modelRouter && envSource.FIELDNOTES_AGY_PATH === undefined) {
      const localBin = path.join(localCliBinDir, 'agy');
      if (!(await fileExistsNonEmpty(localBin))) {
        const agyStatus = await options.modelRouter.getAntigravityAcpStatus();
        return {
          installed: agyStatus.installed,
          loggedIn: Boolean(agyStatus.loggedIn && agyStatus.acpSupported),
          detail: agyStatus.loggedIn
            ? 'Google Antigravity 账号已通过官方 ACP 连接就绪。'
            : agyStatus.installed
              ? '已检测到 Antigravity CLI，点击下方按钮登录账号。'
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
        detail: '尚未检测到本机 Antigravity (`agy`) 客户端。',
      };
    }
    const help = await execRunner(bin, ['acp', '--help'], {
      timeoutMs: 4_000,
      env: childEnv,
    });
    return {
      installed: true,
      loggedIn: help.ok,
      detail: help.ok
        ? 'Google Antigravity ACP 已就绪。'
        : '已安装 Antigravity CLI，请完成账号授权登录。',
    };
  }

  async function autoBindInRouterIfEligible(
    hostId: SupportedPluginHostId,
  ): Promise<void> {
    if (!options.modelRouter) return;
    try {
      if (hostId === 'codex') {
        await options.modelRouter.upsertProviderProfile({
          id: 'prov-host-codex',
          kind: 'codex_cli',
          label: 'OpenAI Codex CLI',
          defaultModel: 'gpt-5-codex',
          enabled: true,
          bindSlots: {
            fast_extract: 'gpt-5-codex',
            deep_reasoning: 'gpt-5-codex',
          },
        });
      } else if (hostId === 'antigravity') {
        await options.modelRouter.upsertProviderProfile({
          id: 'prov-host-agy',
          kind: 'antigravity_acp',
          label: 'Google Antigravity (ACP)',
          defaultModel: 'gemini-3.5-pro',
          enabled: true,
          bindSlots: {
            fast_extract: 'gemini-3.5-pro',
            deep_reasoning: 'gemini-3.5-pro',
          },
        });
      }
    } catch {
      // Non-fatal if router slot validation skips
    }
  }

  async function buildHostState(
    spec: HostPluginConfigSpec,
  ): Promise<HostAgentLiveState> {
    await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    const childEnv = buildChildEnv();
    const pluginConfigured = await isPluginDeployed(spec);
    const onboarding = options.modelRouter
      ? await options.modelRouter.getOnboardingStatus().catch(() => null)
      : null;
    const providers = onboarding?.providers ?? [];
    const activeProviderIds = new Set(
      Object.values(onboarding?.slots ?? {})
        .map((s) => s?.providerId)
        .filter((v): v is string => Boolean(v)),
    );

    const sessionSnap = getSessionSnapshot(spec.id);

    if (spec.id === 'codex') {
      const cli = await probeCodexCli(childEnv);
      const codexProvider = providers.find(
        (p) =>
          p.enabled &&
          (p.kind === 'codex_cli' ||
            p.id === 'prov-host-codex-key' ||
            (p.kind === 'openai_compatible' &&
              Boolean(p.hasApiKey) &&
              /openai\.com/i.test(p.baseUrl ?? ''))),
      );
      const hasKeyFallback = Boolean(
        codexProvider && codexProvider.kind === 'openai_compatible' && codexProvider.hasApiKey,
      );
      const boundInRouter = Boolean(
        codexProvider && activeProviderIds.has(codexProvider.id),
      );
      const loggedIn = cli.loggedIn || hasKeyFallback;
      const ready = pluginConfigured && loggedIn;

      if (cli.loggedIn && sessionSnap?.active) {
        clearSession('codex');
      }

      const statusLabel = ready
        ? '已就绪 · 账号已连接'
        : pluginConfigured
          ? '已部署 · 待登录账号'
          : '点击一键部署';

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
        statusLabel,
        detailMessage: hasKeyFallback && !cli.loggedIn
          ? '已通过 OpenAI 密钥连接并写入 Codex 插件配置。'
          : cli.detail,
        supportsAutoCliInstall: true,
        supportsBrowserLogin: true,
        supportsApiKeyLogin: true,
        apiKeyLabel: 'OpenAI API Key（可选免终端直连）',
        apiKeyPlaceholder: 'sk-proj-...',
        apiKeyPortalUrl: 'https://platform.openai.com/api-keys',
        defaultModel: 'gpt-5-codex',
        fallbackInstallCommand: 'npm install -g @openai/codex && codex login',
        fallbackLoginCommand: 'codex login',
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: cli.loggedIn ? null : getSessionSnapshot('codex'),
      };
    }

    if (spec.id === 'antigravity') {
      const cli = await probeAntigravityCli(childEnv);
      const agyProvider = providers.find(
        (p) => p.enabled && p.kind === 'antigravity_acp',
      );
      const boundInRouter = Boolean(
        agyProvider && activeProviderIds.has(agyProvider.id),
      );
      const loggedIn = cli.loggedIn;
      const ready = pluginConfigured && loggedIn;

      if (loggedIn && sessionSnap?.active) {
        clearSession('antigravity');
      }

      const statusLabel = ready
        ? '已就绪 · ACP 已连接'
        : pluginConfigured
          ? cli.installed
            ? '已部署 · 待登录账号'
            : '插件已就绪 · 待安装客户端'
          : '点击一键部署';

      return {
        id: 'antigravity',
        name: 'Google Antigravity',
        shortName: 'Antigravity',
        accountProviderName: 'Google Antigravity',
        tagline: '自动写入 Antigravity MCP 与研究技能，通过官方 ACP 协议安全连接账号',
        pluginConfigured,
        cliInstalled: cli.installed,
        loggedIn,
        boundInRouter,
        ready,
        statusLabel,
        detailMessage: cli.detail,
        supportsAutoCliInstall: false,
        supportsBrowserLogin: true,
        supportsApiKeyLogin: false,
        apiKeyLabel: '',
        apiKeyPlaceholder: '',
        apiKeyPortalUrl: 'https://idx.google.com/',
        defaultModel: 'gemini-3.5-pro',
        fallbackInstallCommand: 'agy acp --login',
        fallbackLoginCommand: 'agy acp --login',
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: loggedIn ? null : getSessionSnapshot('antigravity'),
      };
    }

    if (spec.id === 'claude_code') {
      const cli = await probeClaudeCodeStatus(childEnv);
      const claudeProvider = providers.find(
        (p) =>
          p.enabled &&
          (p.id === 'prov-host-claude' ||
            (/anthropic|claude/i.test(p.label) && p.hasApiKey)),
      );
      const hasKeyLogin = Boolean(claudeProvider?.hasApiKey);
      const boundInRouter = Boolean(
        claudeProvider && activeProviderIds.has(claudeProvider.id),
      );
      const loggedIn = cli.loggedIn || hasKeyLogin;
      const ready = pluginConfigured && loggedIn;

      if (cli.loggedIn && sessionSnap?.active) {
        clearSession('claude_code');
      }

      const statusLabel = ready
        ? '已就绪 · Claude 已连接'
        : pluginConfigured
          ? '已部署 · 待登录账号'
          : '点击一键部署';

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
        statusLabel,
        detailMessage: hasKeyLogin && !cli.loggedIn
          ? '已通过 Anthropic 账号密钥完成连接，并部署好 Claude Code 插件。'
          : cli.detail,
        supportsAutoCliInstall: true,
        supportsBrowserLogin: true,
        supportsApiKeyLogin: true,
        apiKeyLabel: 'Anthropic API Key（可选直接登录）',
        apiKeyPlaceholder: 'sk-ant-...',
        apiKeyPortalUrl: 'https://console.anthropic.com/settings/keys',
        defaultModel: 'claude-sonnet-4-20250514',
        fallbackInstallCommand:
          'npm install -g @anthropic-ai/claude-code && claude auth login',
        fallbackLoginCommand: 'claude auth login',
        configPath: spec.configPath,
        skillInstallPath: spec.skillInstallPath,
        loginSession: cli.loggedIn ? null : getSessionSnapshot('claude_code'),
      };
    }

    // deepseek_harness
    const dsProvider = providers.find(
      (p) =>
        p.enabled &&
        (p.id === 'prov-host-deepseek' ||
          /deepseek/i.test(p.label) ||
          /deepseek\.com/i.test(p.baseUrl ?? '')),
    );
    const loggedIn = Boolean(dsProvider?.hasApiKey);
    const boundInRouter = Boolean(
      dsProvider && activeProviderIds.has(dsProvider.id),
    );
    const ready = pluginConfigured && loggedIn;

    return {
      id: 'deepseek_harness',
      name: 'DeepSeek',
      shortName: 'DeepSeek',
      accountProviderName: 'DeepSeek 开放平台',
      tagline: '一键部署 DeepSeek Harness 插件并连接你的 DeepSeek 账号，无需命令行配置',
      pluginConfigured,
      cliInstalled: true,
      loggedIn,
      boundInRouter,
      ready,
      statusLabel: ready
        ? '已就绪 · DeepSeek 已连接'
        : pluginConfigured
          ? '已部署 · 待绑定账号'
          : '点击一键部署',
      detailMessage: ready
        ? `DeepSeek 账号已连接（${dsProvider?.defaultModel ?? 'deepseek-chat'}），插件与内置引擎均已生效。`
        : '插件支持零命令行一键部署，输入你的 DeepSeek 账号密钥即可完成登录。',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: true,
      apiKeyLabel: 'DeepSeek 账号密钥 (API Key)',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: 'https://platform.deepseek.com/api_keys',
      defaultModel: dsProvider?.defaultModel || 'deepseek-chat',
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
        child = spawnFn(bin, chosenArgs, {
          env: childEnv,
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
          void autoBindInRouterIfEligible(hostId);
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
      const guide = buildPluginInstallGuide({
        serverOrigin,
        repoRoot,
        nodeExecPath: process.execPath,
        ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      });

      const hosts = await Promise.all(
        guide.hosts.map((spec) => buildHostState(spec)),
      );

      return {
        serverOrigin: guide.serverOrigin,
        mcpEndpointUrl: guide.mcpEndpointUrl,
        ppStructureUrl:
          guide.ppStructureConfiguredUrl ?? guide.ppStructureDefaultUrl,
        hosts,
      };
    },

    async getSingleHostState(
      hostId: SupportedPluginHostId,
      serverOrigin: string,
    ): Promise<HostAgentLiveState> {
      const guide = buildPluginInstallGuide({
        serverOrigin,
        repoRoot,
        nodeExecPath: process.execPath,
        ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      });
      const spec = guide.hosts.find((h) => h.id === hostId);
      if (!spec) {
        throw new Error(`Unsupported host "${hostId}".`);
      }
      return buildHostState(spec);
    },

    async setupHost(
      hostId: SupportedPluginHostId,
      serverOrigin: string,
      opts?: { autoInstallCli?: boolean },
    ): Promise<HostSetupResponse> {
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const spec = await deployPluginFiles(hostId, serverOrigin);
      const childEnv = buildChildEnv();

      let installFailedMessage: string | null = null;
      const npmPkg = NPM_INSTALLABLE_PACKAGES[hostId];

      if (opts?.autoInstallCli && npmPkg) {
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

      const stateAfter = await buildHostState(spec);
      if (stateAfter.loggedIn) {
        await autoBindInRouterIfEligible(hostId);
      }
      const finalState = await buildHostState(spec);

      if (installFailedMessage) {
        return {
          ok: false,
          fallbackRequired: true,
          message: installFailedMessage,
          host: finalState,
        };
      }

      if (opts?.autoInstallCli && !finalState.cliInstalled) {
        return {
          ok: false,
          fallbackRequired: true,
          message:
            '插件与技能已自动配置好，但未检测到本机客户端；请在终端执行下方命令完成安装。',
          host: finalState,
        };
      }

      return {
        ok: true,
        fallbackRequired: false,
        message: finalState.ready
          ? `${finalState.shortName} 已完成一键部署并连接账号。`
          : `${finalState.shortName} 插件已自动部署完成，接下来在页面内登录账号即可使用。`,
        host: finalState,
      };
    },

    async loginHost(
      hostId: SupportedPluginHostId,
      serverOrigin: string,
      req: HostLoginRequest,
    ): Promise<HostLoginResponse> {
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
      const spec = await deployPluginFiles(hostId, serverOrigin);
      const childEnv = buildChildEnv();

      // 1. Submit verification/authorization code to an active waiting CLI process
      if (req.mode === 'code') {
        const cleanCode = (req.authCode ?? '').trim();
        if (!cleanCode || CONTROL_CHAR_RE.test(cleanCode)) {
          return {
            ok: false,
            fallbackRequired: false,
            message: '请输入有效的授权验证码。',
            host: await buildHostState(spec),
          };
        }
        const session = activeSessions.get(hostId);
        if (session?.child?.stdin && !session.exited) {
          session.child.stdin.write(`${cleanCode}\n`);
          await new Promise((r) => setTimeout(r, 1_200));
        }
        const nextState = await buildHostState(spec);
        if (nextState.loggedIn) {
          await autoBindInRouterIfEligible(hostId);
        }
        const refreshed = await buildHostState(spec);
        return {
          ok: refreshed.loggedIn,
          fallbackRequired: false,
          message: refreshed.loggedIn
            ? `${refreshed.shortName} 账号授权成功！`
            : '已提交授权码，正在等待客户端确认登录状态…',
          host: refreshed,
        };
      }

      // 2. Direct in-page API Key / Account Token login (DeepSeek, Claude Code, Codex)
      if (req.mode === 'api_key' || hostId === 'deepseek_harness') {
        const trimmedKey = (req.apiKey ?? '').trim();
        if (trimmedKey && CONTROL_CHAR_RE.test(trimmedKey)) {
          return {
            ok: false,
            fallbackRequired: false,
            message: '密钥格式无效（仅支持可打印 ASCII 字符）。',
            host: await buildHostState(spec),
          };
        }

        if (!options.modelRouter) {
          return {
            ok: false,
            fallbackRequired: false,
            message: '模型路由服务未初始化。',
            host: await buildHostState(spec),
          };
        }

        if (hostId === 'deepseek_harness') {
          const chosenModel = (req.modelId ?? '').trim() || 'deepseek-chat';
          if (!trimmedKey) {
            const existingState = await buildHostState(spec);
            if (!existingState.loggedIn) {
              return {
                ok: false,
                fallbackRequired: false,
                message: '请输入你的 DeepSeek 账号密钥 (sk-...)。',
                host: existingState,
              };
            }
          }

          const testRes = await options.modelRouter.testProviderConnection({
            providerId: trimmedKey ? undefined : 'prov-host-deepseek',
            kind: 'openai_compatible',
            baseUrl: 'https://api.deepseek.com',
            apiKey: trimmedKey || undefined,
            modelId: chosenModel,
          });

          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-deepseek',
            kind: 'openai_compatible',
            label: 'DeepSeek',
            baseUrl: 'https://api.deepseek.com',
            apiKey: trimmedKey || undefined,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              fast_extract: chosenModel,
              deep_reasoning: chosenModel,
            },
          });

          const hostState = await buildHostState(spec);
          return {
            ok: true,
            fallbackRequired: false,
            message: testRes.ok
              ? `DeepSeek 账号已连接并验证通过（${testRes.latencyMs}ms）。`
              : `已保存 DeepSeek 配置与插件（连通性提示：${testRes.message}）。`,
            host: hostState,
          };
        }

        if (hostId === 'claude_code') {
          if (!trimmedKey) {
            return {
              ok: false,
              fallbackRequired: false,
              message: '请输入 Anthropic API Key (sk-ant-...)，或使用浏览器授权登录。',
              host: await buildHostState(spec),
            };
          }
          const chosenModel =
            (req.modelId ?? '').trim() || 'claude-sonnet-4-20250514';
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-claude',
            kind: 'openai_compatible',
            label: 'Anthropic Claude',
            baseUrl: 'https://api.anthropic.com/v1/',
            apiKey: trimmedKey,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              fast_extract: chosenModel,
              deep_reasoning: chosenModel,
            },
          });

          return {
            ok: true,
            fallbackRequired: false,
            message: 'Claude 账号密钥已绑定，且 Claude Code 插件已自动部署就绪。',
            host: await buildHostState(spec),
          };
        }

        if (hostId === 'codex') {
          if (!trimmedKey) {
            return {
              ok: false,
              fallbackRequired: false,
              message: '请输入 OpenAI API Key (sk-...)，或使用上方浏览器登录按钮。',
              host: await buildHostState(spec),
            };
          }

          const codexBin = await resolveBinaryPath('codex');
          const cliProbe = await probeCodexCli(childEnv);
          if (cliProbe.installed) {
            await execRunner(codexBin, ['login', '--with-api-key'], {
              timeoutMs: 8_000,
              env: childEnv,
              stdinText: `${trimmedKey}\n`,
            });
          }

          const chosenModel = (req.modelId ?? '').trim() || 'gpt-4o';
          await options.modelRouter.upsertProviderProfile({
            id: 'prov-host-codex-key',
            kind: 'openai_compatible',
            label: 'OpenAI (Codex Direct)',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: trimmedKey,
            defaultModel: chosenModel,
            enabled: true,
            bindSlots: {
              fast_extract: chosenModel,
              deep_reasoning: chosenModel,
            },
          });

          const afterCli = await probeCodexCli(childEnv);
          if (afterCli.loggedIn) {
            await autoBindInRouterIfEligible('codex');
          }

          return {
            ok: true,
            fallbackRequired: false,
            message: 'OpenAI 账号密钥已完成登录绑定，Codex 插件与引擎均已就绪。',
            host: await buildHostState(spec),
          };
        }
      }

      // 3. Interactive Browser / OAuth / Device-Auth CLI Login
      const preState = await buildHostState(spec);
      if (preState.loggedIn) {
        await autoBindInRouterIfEligible(hostId);
        return {
          ok: true,
          fallbackRequired: false,
          message: `${preState.shortName} 账号已处于登录就绪状态。`,
          host: await buildHostState(spec),
        };
      }

      if (!preState.cliInstalled) {
        return {
          ok: false,
          fallbackRequired: true,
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

      const postState = await buildHostState(spec);
      if (postState.loggedIn) {
        await autoBindInRouterIfEligible(hostId);
        return {
          ok: true,
          fallbackRequired: false,
          message: `${postState.shortName} 账号登录成功！`,
          host: await buildHostState(spec),
        };
      }

      if (postState.loginSession?.authUrl) {
        return {
          ok: true,
          fallbackRequired: false,
          message: '已生成官方登录链接，请点击下方按钮在浏览器完成账号授权。',
          host: postState,
        };
      }

      return {
        ok: false,
        fallbackRequired: true,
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
