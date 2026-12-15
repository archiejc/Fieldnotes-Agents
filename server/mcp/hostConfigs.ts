import fsSync from 'node:fs';
import path from 'node:path';

export type SupportedPluginHostId =
  | 'codex'
  | 'antigravity'
  | 'claude_code'
  | 'cindy'
  | 'cursor'
  | 'deepseek_harness';

export const ALL_SUPPORTED_PLUGIN_HOST_IDS: ReadonlyArray<SupportedPluginHostId> = [
  'codex',
  'antigravity',
  'claude_code',
  'cindy',
  'cursor',
  'deepseek_harness',
];

export function isValidPluginHostId(raw: unknown): raw is SupportedPluginHostId {
  return (
    typeof raw === 'string' &&
    (ALL_SUPPORTED_PLUGIN_HOST_IDS as readonly string[]).includes(raw)
  );
}

export interface HostLoginSessionSnapshot {
  active: boolean;
  authUrl: string | null;
  userCode: string | null;
  promptMessage: string | null;
  acceptsCodeInput: boolean;
  error: string | null;
  startedAt: string | null;
}

export interface HostAgentLiveState {
  id: SupportedPluginHostId;
  name: string;
  shortName: string;
  accountProviderName: string;
  tagline: string;
  pluginConfigured: boolean;
  cliInstalled: boolean;
  loggedIn: boolean;
  boundInRouter: boolean;
  ready: boolean;
  statusLabel: string;
  detailMessage: string;
  supportsAutoCliInstall: boolean;
  supportsBrowserLogin: boolean;
  supportsApiKeyLogin: boolean;
  apiKeyLabel: string;
  apiKeyPlaceholder: string;
  apiKeyPortalUrl: string | null;
  defaultModel: string;
  fallbackInstallCommand: string;
  fallbackLoginCommand: string;
  configPath: string;
  skillInstallPath: string;
  loginSession: HostLoginSessionSnapshot | null;
}

export interface HostsStatusResponse {
  serverOrigin: string;
  mcpEndpointUrl: string;
  ppStructureUrl: string;
  ppStructureConfigured?: boolean;
  runtimeEnvironment?: 'cloud_aistudio' | 'local';
  builtInGeminiReady?: boolean;
  hosts: HostAgentLiveState[];
}

export interface HostSetupResponse {
  ok: boolean;
  fallbackRequired: boolean;
  message: string;
  host: HostAgentLiveState;
}

export interface HostLoginRequest {
  mode?: 'browser' | 'device' | 'api_key' | 'code';
  apiKey?: string;
  modelId?: string;
  authCode?: string;
}

export interface HostLoginResponse {
  ok: boolean;
  fallbackRequired: boolean;
  message: string;
  host: HostAgentLiveState;
}

export interface HostPluginConfigSpec {
  id: SupportedPluginHostId;
  name: string;
  shortName: string;
  tagline: string;
  configPath: string;
  skillInstallPath: string;
  configFormat: 'toml' | 'json';
  configSnippet: string;
  quickCommand: string;
  notes: string[];
}

export interface PluginInstallGuide {
  serverOrigin: string;
  mcpEndpointUrl: string;
  repoRoot: string;
  skillSourcePath: string;
  mcpCliPath: string;
  ppStructureDefaultUrl: string;
  ppStructureConfiguredUrl: string | null;
  githubRepoUrl: string;
  npxMcpCommand: string;
  npxPublishedCommand: string;
  pasteUrlAgentPrompt: string;
  stdioCommand: {
    command: string;
    args: string[];
    env: Record<string, string>;
  };
  hosts: HostPluginConfigSpec[];
}

function escapeTomlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function resolveCanonicalSkillDirAndFile(
  repoRoot: string,
  pathMod: typeof path.posix | typeof path.win32,
  allowDiskProbe: boolean,
): { skillDir: string; skillFile: string } {
  const canonicalDir = pathMod.join(repoRoot, 'skills', 'fieldnotes');
  const canonicalFile = pathMod.join(canonicalDir, 'SKILL.md');
  if (!allowDiskProbe || fsSync.existsSync(canonicalFile)) {
    return { skillDir: canonicalDir, skillFile: canonicalFile };
  }
  const legacyDir = pathMod.join(repoRoot, 'plugins', 'fieldnotes-skill');
  const legacyFile = pathMod.join(legacyDir, 'SKILL.md');
  if (fsSync.existsSync(legacyFile)) {
    return { skillDir: legacyDir, skillFile: legacyFile };
  }
  return { skillDir: canonicalDir, skillFile: canonicalFile };
}

/**
 * Generates copy-pasteable MCP + SKILL.md configuration snippets for
 * Codex CLI, Antigravity (`agy`), Claude Code, Cindy, Cursor, and DeepSeek Harness.
 * Supports deterministic cross-platform path rendering (`platform: 'win32' | 'darwin' | 'linux'`)
 * with zero-tsx compiled entrypoint preference (`dist-cli/fieldnotes-mcp.mjs` -> `scripts/run-mcp.mjs`).
 */
export function buildPluginInstallGuide(params: {
  serverOrigin: string;
  repoRoot: string;
  nodeExecPath?: string;
  ppStructureUrl?: string | null;
  includeTokenPlaceholder?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): PluginInstallGuide {
  const platform = params.platform ?? process.platform;
  const isWin32 = platform === 'win32';
  const pathMod = isWin32 ? path.win32 : path;

  const cleanOrigin = params.serverOrigin.replace(/\/+$/, '');
  const localLoopbackUrl = cleanOrigin.replace(
    /^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i,
    'http://$1$2',
  );
  const repoRoot = pathMod.isAbsolute(params.repoRoot)
    ? pathMod.normalize(params.repoRoot)
    : pathMod.resolve(params.repoRoot);
  const mcpEndpointUrl = `${cleanOrigin}/api/mcp`;

  const allowDiskProbe = platform === process.platform;
  const { skillDir, skillFile: skillSourcePath } =
    resolveCanonicalSkillDirAndFile(repoRoot, pathMod, allowDiskProbe);

  const compiledMcpPath = pathMod.join(repoRoot, 'dist-cli', 'fieldnotes-mcp.mjs');
  const runMcpPath = pathMod.join(repoRoot, 'scripts', 'run-mcp.mjs');
  const useCompiledCli = allowDiskProbe && fsSync.existsSync(compiledMcpPath);
  const mcpCliPath = useCompiledCli ? compiledMcpPath : runMcpPath;

  const rawNode = params.nodeExecPath?.trim() || 'node';
  const nodeExec =
    !isWin32 && process.versions.electron && rawNode === process.execPath
      ? 'node'
      : rawNode;

  const ppDefault = 'http://127.0.0.1:8080';
  const ppConfigured = params.ppStructureUrl?.trim() || null;

  const baseEnv: Record<string, string> = {
    FIELDNOTES_URL: localLoopbackUrl,
    FIELDNOTES_PP_STRUCTURE_URL: ppConfigured ?? ppDefault,
    ...(params.includeTokenPlaceholder
      ? { FIELDNOTES_MCP_TOKEN: '<your-optional-token>' }
      : {}),
  };

  const stdioCommand = {
    command: nodeExec,
    args: [mcpCliPath],
    env: baseEnv,
  };

  const formatUserPath = (winRel: string, posixRel: string): string => {
    if (!isWin32) {
      return `~/${posixRel}`;
    }
    const cleanHome = params.homeDir?.trim();
    if (cleanHome) {
      return path.win32.join(path.win32.normalize(cleanHome), winRel);
    }
    return `%USERPROFILE%\\${winRel}`;
  };

  const codexToml = [
    `# ${formatUserPath('.codex\\config.toml', '.codex/config.toml')}`,
    '[mcp_servers.fieldnotes]',
    `command = "${escapeTomlString(stdioCommand.command)}"`,
    `args = [${stdioCommand.args.map((a) => `"${escapeTomlString(a)}"`).join(', ')}]`,
    '',
    '[mcp_servers.fieldnotes.env]',
    ...Object.entries(baseEnv).map(
      ([k, v]) => `${k} = "${escapeTomlString(v)}"`,
    ),
  ].join('\n');

  const standardMcpJson = JSON.stringify(
    {
      mcpServers: {
        fieldnotes: {
          command: stdioCommand.command,
          args: stdioCommand.args,
          env: baseEnv,
        },
      },
    },
    null,
    2,
  );

  const claudeCodeJson = JSON.stringify(
    {
      mcpServers: {
        fieldnotes: {
          type: 'stdio',
          command: stdioCommand.command,
          args: stdioCommand.args,
          env: baseEnv,
        },
      },
    },
    null,
    2,
  );

  const deepseekHarnessJson = JSON.stringify(
    {
      mcp_servers: {
        fieldnotes: {
          transport: 'stdio',
          command: stdioCommand.command,
          args: stdioCommand.args,
          env: baseEnv,
          http_fallback_url: mcpEndpointUrl,
        },
      },
      skills: [skillDir],
    },
    null,
    2,
  );

  const githubRepoUrl = 'https://github.com/archiejc/Fieldnotes-Agents';
  const npxMcpCommand =
    'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp';
  const npxPublishedCommand = 'npx -y fieldnotes mcp';
  const pasteUrlAgentPrompt = `Install FieldNotes MCP (${npxMcpCommand}) and load ${githubRepoUrl}/blob/main/skills/fieldnotes/SKILL.md so you can curate my research files, induce ontologies, and update the FieldNotes Knowledge Graph.`;

  const hosts: HostPluginConfigSpec[] = [
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      shortName: 'Codex',
      tagline: 'Zero-API-key: reuses your Codex / ChatGPT session via stdio MCP + SKILL.md',
      configPath: formatUserPath('.codex\\config.toml', '.codex/config.toml'),
      skillInstallPath: formatUserPath(
        '.codex\\skills\\fieldnotes\\SKILL.md',
        '.codex/skills/fieldnotes/SKILL.md',
      ),
      configFormat: 'toml',
      configSnippet: codexToml,
      quickCommand: 'npm run plugin:install -- --host=codex',
      notes: [
        'Codex reads your field files, runs reasoning with its own session, and writes slices/ontology/graph directly to FieldNotes via MCP.',
        `Open ${cleanOrigin} in your IDE browser or FieldNotes Desktop to inspect 01 Curate, 02 Ontology, and 03 Graph live.`,
      ],
    },
    {
      id: 'antigravity',
      name: 'Google Antigravity (agy)',
      shortName: 'Antigravity',
      tagline: 'Official unmodified Antigravity IDE / ACP MCP server + local skill bundle',
      configPath: formatUserPath(
        '.gemini\\antigravity\\mcp_config.json',
        '.gemini/antigravity/mcp_config.json',
      ),
      skillInstallPath: formatUserPath(
        '.gemini\\antigravity\\skills\\fieldnotes\\SKILL.md',
        '.gemini/antigravity/skills/fieldnotes/SKILL.md',
      ),
      configFormat: 'json',
      configSnippet: standardMcpJson,
      quickCommand: 'npm run plugin:install -- --host=antigravity',
      notes: [
        'No OAuth token extraction or API key needed — Antigravity calls FieldNotes MCP tools directly.',
        `Open ${cleanOrigin} inside Antigravity’s built-in browser panel or FieldNotes Desktop to follow live updates.`,
      ],
    },
    {
      id: 'claude_code',
      name: 'Claude Code',
      shortName: 'Claude Code',
      tagline: 'Project or global .mcp.json + .claude/skills/fieldnotes/SKILL.md',
      configPath: '.mcp.json',
      skillInstallPath: isWin32
        ? '.claude\\skills\\fieldnotes\\SKILL.md'
        : '.claude/skills/fieldnotes/SKILL.md',
      configFormat: 'json',
      configSnippet: claudeCodeJson,
      quickCommand: 'npm run plugin:install -- --host=claude_code',
      notes: [
        'Invoke with `/fieldnotes` or natural language ("curate these interviews into FieldNotes and build an ontology").',
        `Claude Code also supports Streamable HTTP directly at ${mcpEndpointUrl}.`,
      ],
    },
    {
      id: 'cindy',
      name: 'Cindy',
      shortName: 'Cindy',
      tagline: 'Drop-in FieldNotes MCP + SKILL.md integration for Cindy workspaces',
      configPath: formatUserPath('.cindy\\mcp.json', '.cindy/mcp.json'),
      skillInstallPath: formatUserPath(
        '.cindy\\skills\\fieldnotes\\SKILL.md',
        '.cindy/skills/fieldnotes/SKILL.md',
      ),
      configFormat: 'json',
      configSnippet: standardMcpJson,
      quickCommand: 'npm run plugin:install -- --host=cindy',
      notes: [
        'Paste the FieldNotes GitHub URL into Cindy or run one-click deploy to load `skills/fieldnotes/SKILL.md` and `fieldnotes-mcp`.',
        `Automatically shares the OS data directory with FieldNotes Desktop (${cleanOrigin}).`,
      ],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      shortName: 'Cursor',
      tagline: 'Standard ~/.cursor/mcp.json stdio server + local research SKILL.md',
      configPath: formatUserPath('.cursor\\mcp.json', '.cursor/mcp.json'),
      skillInstallPath: formatUserPath(
        '.cursor\\skills\\fieldnotes\\SKILL.md',
        '.cursor/skills/fieldnotes/SKILL.md',
      ),
      configFormat: 'json',
      configSnippet: standardMcpJson,
      quickCommand: 'npm run plugin:install -- --host=cursor',
      notes: [
        'Restart Cursor MCP settings after clicking deploy to expose all 11 FieldNotes workflow tools to Composer/Agent.',
        `Automatically syncs live to FieldNotes Desktop (${cleanOrigin}).`,
      ],
    },
    {
      id: 'deepseek_harness',
      name: 'DeepSeek Harness',
      shortName: 'DeepSeek',
      tagline: 'Stdio MCP server + Streamable HTTP JSON-RPC fallback + Skill directory',
      configPath: formatUserPath(
        '.deepseek\\mcp_servers.json',
        '.deepseek/mcp_servers.json',
      ),
      skillInstallPath: formatUserPath(
        '.deepseek\\skills\\fieldnotes\\SKILL.md',
        '.deepseek/skills/fieldnotes/SKILL.md',
      ),
      configFormat: 'json',
      configSnippet: deepseekHarnessJson,
      quickCommand: 'npm run plugin:install -- --host=deepseek_harness',
      notes: [
        'Works with both stdio MCP harnesses and HTTP JSON-RPC clients.',
        `Compatible with \`${npxMcpCommand}\` without requiring any runtime TypeScript compilation.`,
      ],
    },
  ];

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
    hosts,
  };
}
