import fsSync from 'node:fs';
import path from 'node:path';

export type SupportedPluginHostId = 'codex' | 'antigravity' | 'claude_code' | 'cindy' | 'cursor' | 'deepseek_harness';
export const ALL_SUPPORTED_PLUGIN_HOST_IDS: ReadonlyArray<SupportedPluginHostId> = ['codex', 'antigravity', 'claude_code', 'cindy', 'cursor', 'deepseek_harness'];
export function isValidPluginHostId(raw: unknown): raw is SupportedPluginHostId {
  return typeof raw === 'string' && (ALL_SUPPORTED_PLUGIN_HOST_IDS as readonly string[]).includes(raw);
}

export interface HostLoginSessionSnapshot {
  active: boolean; authUrl: string | null; userCode: string | null; promptMessage: string | null;
  acceptsCodeInput: boolean; error: string | null; startedAt: string | null;
}
export interface HostMatchedProfileSummary {
  id: string; kind: string; label: string; baseUrl: string | null; defaultModel: string | null;
  hasApiKey: boolean; maskedApiKey: string | null; apiVerified: boolean; active: boolean;
}
export interface HostAgentLiveState {
  id: SupportedPluginHostId; name: string; shortName: string; accountProviderName: string; tagline: string;
  pluginConfigured: boolean; cliInstalled: boolean; loggedIn: boolean; boundInRouter: boolean; ready: boolean;
  statusLabel: string; detailMessage: string; supportsAutoCliInstall: boolean; supportsBrowserLogin: boolean;
  supportsApiKeyLogin: boolean; supportsRouterBinding?: boolean; supportsAccountLogin?: boolean;
  apiKeyLabel: string; apiKeyPlaceholder: string; apiKeyPortalUrl: string | null; defaultModel: string;
  fallbackInstallCommand: string; fallbackLoginCommand: string; configPath: string; skillInstallPath: string;
  loginSession: HostLoginSessionSnapshot | null; handshakeVerified: boolean; mcpHandshakeVerified?: boolean;
  verifiedAt?: string | null; cliLoggedIn?: boolean; apiVerified?: boolean; hasStoredKey?: boolean;
  activeProviderId?: string | null; accounts?: HostMatchedProfileSummary[]; matchedProfiles?: HostMatchedProfileSummary[];
  restartHint?: string | null; restartRequired?: boolean; handshakeError: string | null;
}
export interface HostsStatusResponse {
  serverOrigin: string; mcpEndpointUrl: string; ppStructureUrl: string; ppStructureConfigured?: boolean;
  runtimeEnvironment?: 'cloud_aistudio' | 'local'; builtInGeminiReady?: boolean; hosts: HostAgentLiveState[];
}
export interface HostSetupResponse {
  ok: boolean; fallbackRequired: boolean; message: string; host: HostAgentLiveState;
  handshakeVerified?: boolean; restartRequired?: boolean; handshakeError?: string | null;
  boundInRouter?: boolean; providerId?: string | null; verifiedAt?: string | null;
}
export interface HostLoginRequest { mode?: 'browser' | 'device' | 'api_key' | 'code'; apiKey?: string; modelId?: string; authCode?: string; }
export interface HostLoginResponse {
  ok: boolean; fallbackRequired: boolean; message: string; host: HostAgentLiveState;
  handshakeVerified?: boolean; restartRequired?: boolean; handshakeError?: string | null;
  verified?: boolean; boundInRouter?: boolean; providerId?: string | null; cliLoggedIn?: boolean;
  apiVerified?: boolean; mcpHandshakeVerified?: boolean;
}
export interface HostPluginConfigSpec {
  id: SupportedPluginHostId; name: string; shortName: string; tagline: string; configPath: string;
  skillInstallPath: string; configFormat: 'toml' | 'json'; configSnippet: string; quickCommand: string; notes: string[];
}
export interface PluginInstallGuide {
  serverOrigin: string; mcpEndpointUrl: string; repoRoot: string; skillSourcePath: string; mcpCliPath: string;
  ppStructureDefaultUrl: string; ppStructureConfiguredUrl: string | null; githubRepoUrl: string;
  npxMcpCommand: string; npxPublishedCommand: string; pasteUrlAgentPrompt: string;
  stdioCommand: { command: string; args: string[]; env: Record<string, string> };
  launcherPaths?: { posix: string; windows: string }; hosts: HostPluginConfigSpec[];
}

const ASAR_LIKE_RE = /\.asar(?:\.unpacked)?(?:[/\\]|$)/i;
const ASAR_SEGMENT_RE = /([^/\\]+\.asar)([/\\]|$)/i;
const ALREADY_UNPACKED_RE = /\.asar\.unpacked(?:[/\\]|$)/i;

const escapeTomlString = (value: string) =>
  value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\x08/g, '\\b')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\f/g, '\\f')
    .replace(/\r/g, '\\r')
    .replace(/[\x00-\x1f\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

const escapePosixSingleQuoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function toUnpackedRoot(rootPath: string): string {
  if (!rootPath || ALREADY_UNPACKED_RE.test(rootPath)) return rootPath;
  return ASAR_SEGMENT_RE.test(rootPath) ? rootPath.replace(ASAR_SEGMENT_RE, '$1.unpacked$2') : rootPath;
}

const looksLikeNodeBinary = (execPath: string) => ['node', 'node.exe'].includes(path.basename(execPath).toLowerCase());
const looksLikeElectronBinary = (execPath: string) => {
  const base = path.basename(execPath).toLowerCase();
  return base.includes('electron') || base === 'fieldnotes' || base === 'fieldnotes.exe';
};

/** Derives the packaged Desktop Electron executable path across macOS, Windows, and Linux. */
export function derivePackagedElectronExecPath(
  repoRoot: string,
  platform: NodeJS.Platform,
  allowDiskProbe: boolean,
): string | null {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const appRootDir = pathMod.dirname(pathMod.dirname(toUnpackedRoot(repoRoot)));
  const candidates =
    platform === 'darwin'
      ? [path.posix.join(appRootDir, 'MacOS', 'FieldNotes'), path.posix.join(appRootDir, 'MacOS', 'Electron')]
      : platform === 'win32'
        ? [path.win32.join(appRootDir, 'FieldNotes.exe'), path.win32.join(appRootDir, 'electron.exe')]
        : [
            path.posix.join(appRootDir, 'fieldnotes'),
            path.posix.join(appRootDir, 'FieldNotes'),
            path.posix.join(appRootDir, 'electron'),
          ];

  if (allowDiskProbe) {
    const hit = candidates.find((c) => fsSync.existsSync(c));
    if (hit) return hit;
    if (platform === 'darwin') {
      try {
        const entries = fsSync.readdirSync(path.posix.join(appRootDir, 'MacOS'));
        if (entries.length > 0) return path.posix.join(appRootDir, 'MacOS', entries[0]!);
      } catch {
        // fall through
      }
    }
  }
  return candidates[0]!;
}

/** Writes cross-platform zero-Node launcher scripts under `<baseDataDir>/bin/`. */
export function ensurePackagedMcpLaunchers(params: {
  baseDataDir: string;
  electronExecPath: string;
  mcpCliPath: string;
  appRoot: string;
  ppStructureUrl?: string | null;
}): { posix: string; windows: string } {
  const resolvedDataDir = path.resolve(params.baseDataDir);
  const binDir = path.join(resolvedDataDir, 'bin');
  fsSync.mkdirSync(binDir, { recursive: true, mode: 0o755 });

  const writeAtomicSync = (targetPath: string, content: string, mode: number) => {
    const tmpPath = path.join(binDir, `.${path.basename(targetPath)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    fsSync.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    fsSync.chmodSync(tmpPath, mode);
    fsSync.renameSync(tmpPath, targetPath);
    fsSync.chmodSync(targetPath, mode);
  };
  const envPairs: Array<[string, string]> = [
    ['ELECTRON_RUN_AS_NODE', '1'], ['FIELDNOTES_DESKTOP_PACKAGED', '1'],
    ['FIELDNOTES_APP_ROOT', params.appRoot], ['FIELDNOTES_DATA_DIR', resolvedDataDir],
    ...(params.ppStructureUrl ? [['FIELDNOTES_PP_STRUCTURE_URL', params.ppStructureUrl] as [string, string]] : []),
  ];
  const posixPath = path.join(binDir, 'fieldnotes-mcp');
  const winPath = path.join(binDir, 'fieldnotes-mcp.cmd');
  writeAtomicSync(posixPath, ['#!/bin/sh', ...envPairs.map(([k, v]) => `export ${k}=${escapePosixSingleQuoted(v)}`), `exec ${escapePosixSingleQuoted(params.electronExecPath)} ${escapePosixSingleQuoted(params.mcpCliPath)} "$@"`, ''].join('\n'), 0o755);
  writeAtomicSync(winPath, ['@echo off', 'setlocal', ...envPairs.map(([k, v]) => `set "${k}=${v}"`), `"${params.electronExecPath}" "${params.mcpCliPath}" %*`, ''].join('\r\n'), 0o644);
  return { posix: posixPath, windows: winPath };
}

function resolveCanonicalSkillDirAndFile(
  repoRoot: string,
  pathMod: typeof path.posix | typeof path.win32,
  allowDiskProbe: boolean,
): { skillDir: string; skillFile: string } {
  const canonicalDir = pathMod.join(repoRoot, 'skills', 'fieldnotes');
  const canonicalFile = pathMod.join(canonicalDir, 'SKILL.md');
  if (!allowDiskProbe || fsSync.existsSync(canonicalFile)) return { skillDir: canonicalDir, skillFile: canonicalFile };
  const legacyDir = pathMod.join(repoRoot, 'plugins', 'fieldnotes-skill');
  const legacyFile = pathMod.join(legacyDir, 'SKILL.md');
  return fsSync.existsSync(legacyFile)
    ? { skillDir: legacyDir, skillFile: legacyFile }
    : { skillDir: canonicalDir, skillFile: canonicalFile };
}

/** Generates MCP + SKILL.md configuration snippets for all 6 supported host agents. */
export function buildPluginInstallGuide(params: {
  serverOrigin: string;
  repoRoot: string;
  nodeExecPath?: string;
  electronExecPath?: string;
  baseDataDir?: string;
  workspaceDir?: string | null;
  ppStructureUrl?: string | null;
  includeTokenPlaceholder?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  isPackaged?: boolean;
  ensureLaunchers?: boolean;
}): PluginInstallGuide {
  const platform = params.platform ?? process.platform;
  const isWin32 = platform === 'win32';
  const pathMod = isWin32 ? path.win32 : path;
  const envSource = params.env ?? process.env;
  const allowDiskProbe = platform === process.platform;

  const cleanOrigin = params.serverOrigin.replace(/\/+$/, '');
  const localLoopbackUrl = cleanOrigin.replace(/^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i, 'http://$1$2');
  const rawRepoRoot = pathMod.isAbsolute(params.repoRoot) ? pathMod.normalize(params.repoRoot) : pathMod.resolve(params.repoRoot);
  const mcpEndpointUrl = `${cleanOrigin}/api/mcp`;

  const isPackagedDesktop =
    params.isPackaged === false
      ? false
      : Boolean(params.isPackaged === true || envSource.FIELDNOTES_DESKTOP_PACKAGED?.trim() === '1' || ASAR_LIKE_RE.test(rawRepoRoot));
  const repoRoot = isPackagedDesktop ? toUnpackedRoot(rawRepoRoot) : rawRepoRoot;
  const { skillDir, skillFile: skillSourcePath } = resolveCanonicalSkillDirAndFile(repoRoot, pathMod, allowDiskProbe);

  const compiledMcpPath = pathMod.join(repoRoot, 'dist-cli', 'fieldnotes-mcp.mjs');
  const runMcpPath = pathMod.join(repoRoot, 'scripts', 'run-mcp.mjs');
  const mcpCliPath = isPackagedDesktop || (allowDiskProbe && fsSync.existsSync(compiledMcpPath)) ? compiledMcpPath : runMcpPath;

  const explicitElectron = params.electronExecPath?.trim() || envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() || '';
  const explicitNode = params.nodeExecPath?.trim() || '';
  let commandExec: string;
  if (isPackagedDesktop) {
    const derived = derivePackagedElectronExecPath(rawRepoRoot, platform, allowDiskProbe);
    if (explicitElectron) commandExec = explicitElectron;
    else if (process.versions.electron && explicitNode === process.execPath) commandExec = process.execPath;
    else if (derived && (!allowDiskProbe || fsSync.existsSync(derived))) commandExec = derived;
    else if (explicitNode && !looksLikeNodeBinary(explicitNode)) commandExec = explicitNode;
    else commandExec = derived || explicitNode || 'node';
  } else {
    commandExec = explicitNode || explicitElectron || 'node';
  }

  const usesElectronBinary = isPackagedDesktop || looksLikeElectronBinary(commandExec);
  const ppDefault = 'http://127.0.0.1:8080';
  const ppConfigured = params.ppStructureUrl?.trim() || null;
  const resolvedBaseDataDir = params.baseDataDir?.trim()
    ? pathMod.normalize(params.baseDataDir.trim())
    : envSource.FIELDNOTES_DATA_DIR?.trim()
      ? pathMod.normalize(envSource.FIELDNOTES_DATA_DIR.trim())
      : undefined;
  const explicitOrigin = envSource.FIELDNOTES_PUBLIC_URL?.trim() || envSource.FIELDNOTES_URL?.trim() || '';

  const baseEnv: Record<string, string> = {
    ...(usesElectronBinary ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    ...(isPackagedDesktop ? { FIELDNOTES_DESKTOP_PACKAGED: '1', FIELDNOTES_APP_ROOT: rawRepoRoot } : {}),
    ...(resolvedBaseDataDir ? { FIELDNOTES_DATA_DIR: resolvedBaseDataDir } : {}),
    ...(!isPackagedDesktop
      ? { FIELDNOTES_URL: localLoopbackUrl }
      : explicitOrigin
        ? { FIELDNOTES_URL: explicitOrigin.replace(/\/+$/, '') }
        : {}),
    FIELDNOTES_PP_STRUCTURE_URL: ppConfigured ?? ppDefault,
    ...(params.includeTokenPlaceholder ? { FIELDNOTES_MCP_TOKEN: '<your-optional-token>' } : {}),
  };

  let launcherPaths: { posix: string; windows: string } | undefined;
  if (isPackagedDesktop && resolvedBaseDataDir && allowDiskProbe && params.ensureLaunchers !== false) {
    try {
      launcherPaths = ensurePackagedMcpLaunchers({
        baseDataDir: resolvedBaseDataDir,
        electronExecPath: commandExec,
        mcpCliPath,
        appRoot: rawRepoRoot,
        ppStructureUrl: ppConfigured ?? ppDefault,
      });
    } catch {
      // Non-fatal in pure inspection contexts
    }
  }

  const stdioCommand = { command: commandExec, args: [mcpCliPath], env: baseEnv };
  const formatUserPath = (posixRel: string) => {
    if (!isWin32) return `~/${posixRel}`;
    const winRel = posixRel.replace(/\//g, '\\');
    const cleanHome = params.homeDir?.trim();
    return cleanHome ? path.win32.join(path.win32.normalize(cleanHome), winRel) : `%USERPROFILE%\\${winRel}`;
  };

  const explicitWorkspaceDir = params.workspaceDir?.trim() || '';
  let useProjectScopedClaude = false;
  if (explicitWorkspaceDir && !isPackagedDesktop && !ASAR_LIKE_RE.test(explicitWorkspaceDir)) {
    if (!allowDiskProbe) useProjectScopedClaude = true;
    else {
      try {
        const probeDir = fsSync.existsSync(explicitWorkspaceDir) ? explicitWorkspaceDir : pathMod.dirname(explicitWorkspaceDir);
        fsSync.accessSync(probeDir, fsSync.constants.W_OK);
        useProjectScopedClaude = true;
      } catch {
        useProjectScopedClaude = false;
      }
    }
  }

  const codexToml = [
    `# ${formatUserPath('.codex/config.toml')}`,
    '[mcp_servers.fieldnotes]',
    `command = "${escapeTomlString(stdioCommand.command)}"`,
    `args = [${stdioCommand.args.map((a) => `"${escapeTomlString(a)}"`).join(', ')}]`,
    '',
    '[mcp_servers.fieldnotes.env]',
    ...Object.entries(baseEnv).map(([k, v]) => `${k} = "${escapeTomlString(v)}"`),
  ].join('\n');

  const standardMcpJson = JSON.stringify({ mcpServers: { fieldnotes: stdioCommand } }, null, 2);
  const claudeCodeJson = JSON.stringify({ mcpServers: { fieldnotes: { type: 'stdio', ...stdioCommand } } }, null, 2);
  const deepseekHarnessJson = JSON.stringify(
    { mcp_servers: { fieldnotes: { transport: 'stdio', ...stdioCommand, http_fallback_url: mcpEndpointUrl } }, skills: [skillDir] },
    null,
    2,
  );

  const githubRepoUrl = 'https://github.com/archiejc/Fieldnotes-Agents';
  const npxMcpCommand = 'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp';
  const npxPublishedCommand = 'npx -y fieldnotes mcp';
  const pasteUrlAgentPrompt = `Install & configure FieldNotes MCP (${npxMcpCommand}, or HTTP ${mcpEndpointUrl}) and load ${githubRepoUrl}/blob/main/skills/fieldnotes/SKILL.md so you can curate my research files, induce ontologies, and update the FieldNotes Knowledge Graph.`;

  const hostRows: ReadonlyArray<[SupportedPluginHostId, string, string, string, string, string, 'toml' | 'json', string, string[]]> = [
    [
      'codex', 'OpenAI Codex CLI', 'Codex',
      'Zero-API-key: reuses your Codex / ChatGPT session via stdio MCP + SKILL.md',
      formatUserPath('.codex/config.toml'), formatUserPath('.codex/skills/fieldnotes/SKILL.md'),
      'toml', codexToml,
      [
        'Codex reads your field files, runs reasoning with its own session, and writes slices/ontology/graph directly to FieldNotes via MCP.',
        `Open ${cleanOrigin} in your IDE browser or FieldNotes Desktop to inspect 01 Curate, 02 Ontology, and 03 Graph live.`,
      ],
    ],
    [
      'antigravity', 'Google Antigravity (agy)', 'Antigravity',
      'Official unmodified Antigravity IDE / ACP MCP server + local skill bundle',
      formatUserPath('.gemini/antigravity/mcp_config.json'), formatUserPath('.gemini/antigravity/skills/fieldnotes/SKILL.md'),
      'json', standardMcpJson,
      [
        'No OAuth token extraction or API key needed — Antigravity calls FieldNotes MCP tools directly.',
        `Open ${cleanOrigin} inside Antigravity’s built-in browser panel or FieldNotes Desktop to follow live updates.`,
      ],
    ],
    [
      'claude_code', 'Claude Code', 'Claude Code',
      'Global ~/.claude.json + ~/.claude/skills/fieldnotes/SKILL.md',
      useProjectScopedClaude ? pathMod.join(explicitWorkspaceDir, '.mcp.json') : formatUserPath('.claude.json'),
      useProjectScopedClaude
        ? pathMod.join(explicitWorkspaceDir, '.claude', 'skills', 'fieldnotes', 'SKILL.md')
        : formatUserPath('.claude/skills/fieldnotes/SKILL.md'),
      'json', claudeCodeJson,
      [
        'Invoke with `/fieldnotes` or natural language ("curate these interviews into FieldNotes and build an ontology").',
        `Claude Code also supports Streamable HTTP directly at ${mcpEndpointUrl}.`,
      ],
    ],
    [
      'cindy', 'Cindy', 'Cindy',
      'Drop-in FieldNotes MCP + SKILL.md integration for Cindy workspaces',
      formatUserPath('.cindy/mcp.json'), formatUserPath('.cindy/skills/fieldnotes/SKILL.md'),
      'json', standardMcpJson,
      [
        'Paste the FieldNotes GitHub URL into Cindy or run one-click deploy to load `skills/fieldnotes/SKILL.md` and `fieldnotes-mcp`.',
        `Automatically shares the OS data directory with FieldNotes Desktop (${cleanOrigin}).`,
      ],
    ],
    [
      'cursor', 'Cursor', 'Cursor',
      'Standard ~/.cursor/mcp.json stdio server + local research SKILL.md',
      formatUserPath('.cursor/mcp.json'), formatUserPath('.cursor/skills/fieldnotes/SKILL.md'),
      'json', standardMcpJson,
      [
        'Restart Cursor MCP settings after clicking deploy to expose all 11 FieldNotes workflow tools to Composer/Agent.',
        `Automatically syncs live to FieldNotes Desktop (${cleanOrigin}).`,
      ],
    ],
    [
      'deepseek_harness', 'DeepSeek Harness', 'DeepSeek',
      'Stdio MCP server + Streamable HTTP JSON-RPC fallback + Skill directory',
      formatUserPath('.deepseek/mcp_servers.json'), formatUserPath('.deepseek/skills/fieldnotes/SKILL.md'),
      'json', deepseekHarnessJson,
      [
        'Works with both stdio MCP harnesses and HTTP JSON-RPC clients.',
        `Compatible with \`${npxMcpCommand}\` without requiring any runtime TypeScript compilation.`,
      ],
    ],
  ];

  const hosts: HostPluginConfigSpec[] = hostRows.map(
    ([id, name, shortName, tagline, configPath, skillInstallPath, configFormat, configSnippet, notes]) => ({
      id, name, shortName, tagline, configPath, skillInstallPath, configFormat, configSnippet,
      quickCommand: `npm run plugin:install -- --host=${id}`,
      notes,
    }),
  );

  return {
    serverOrigin: cleanOrigin,
    mcpEndpointUrl,
    repoRoot,
    skillSourcePath,
    mcpCliPath,
    ppStructureDefaultUrl: ppDefault,
    ppStructureConfiguredUrl: ppConfigured,
    githubRepoUrl,
    npxMcpCommand,
    npxPublishedCommand,
    pasteUrlAgentPrompt,
    stdioCommand,
    ...(launcherPaths ? { launcherPaths } : {}),
    hosts,
  };
}
