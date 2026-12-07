import path from 'node:path';

export type SupportedPluginHostId =
  | 'codex'
  | 'antigravity'
  | 'claude_code'
  | 'deepseek_harness';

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

export interface PluginInstallGuide {
  serverOrigin: string;
  mcpEndpointUrl: string;
  repoRoot: string;
  skillSourcePath: string;
  mcpCliPath: string;
  ppStructureDefaultUrl: string;
  ppStructureConfiguredUrl: string | null;
  stdioCommand: {
    command: string;
    args: string[];
    env: Record<string, string>;
  };
  hosts: HostPluginConfigSpec[];
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Generates copy-pasteable MCP + SKILL.md configuration snippets for
 * Codex CLI, Antigravity CLI (`agy`), Claude Code, and DeepSeek Harness.
 * Pure deterministic function — safe for unit tests and HTTP `/api/mcp/install-guide`.
 */
export function buildPluginInstallGuide(params: {
  serverOrigin: string;
  repoRoot: string;
  nodeExecPath?: string;
  ppStructureUrl?: string | null;
  includeTokenPlaceholder?: boolean;
}): PluginInstallGuide {
  const cleanOrigin = params.serverOrigin.replace(/\/+$/, '');
  const localLoopbackUrl = cleanOrigin.replace(
    /^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i,
    'http://$1$2',
  );
  const repoRoot = path.resolve(params.repoRoot);
  const mcpEndpointUrl = `${cleanOrigin}/api/mcp`;
  const skillSourcePath = path.join(repoRoot, 'plugins', 'fieldnotes-skill', 'SKILL.md');
  const mcpCliPath = path.join(repoRoot, 'server', 'mcp', 'fieldnotesMcpCli.ts');
  const tsxCliPath = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const nodeExec = params.nodeExecPath?.trim() || 'node';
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
    args: [tsxCliPath, mcpCliPath],
    env: baseEnv,
  };

  const codexToml = [
    '# ~/.codex/config.toml',
    '[mcp_servers.fieldnotes]',
    `command = "${escapeTomlString(stdioCommand.command)}"`,
    `args = [${stdioCommand.args.map((a) => `"${escapeTomlString(a)}"`).join(', ')}]`,
    '',
    '[mcp_servers.fieldnotes.env]',
    ...Object.entries(baseEnv).map(
      ([k, v]) => `${k} = "${escapeTomlString(v)}"`,
    ),
  ].join('\n');

  const antigravityJson = JSON.stringify(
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
      skills: [path.join(repoRoot, 'plugins', 'fieldnotes-skill')],
    },
    null,
    2,
  );

  const hosts: HostPluginConfigSpec[] = [
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      shortName: 'Codex',
      tagline: 'Zero-API-key: reuses your Codex / ChatGPT session via stdio MCP + SKILL.md',
      configPath: '~/.codex/config.toml',
      skillInstallPath: '~/.codex/skills/fieldnotes/SKILL.md',
      configFormat: 'toml',
      configSnippet: codexToml,
      quickCommand: 'npm run plugin:install -- --host=codex',
      notes: [
        'Codex reads your field files, runs reasoning with its own session, and writes slices/ontology/graph directly to FieldNotes via MCP.',
        `Open ${cleanOrigin} in your IDE browser or Chrome to inspect 01 Curate, 02 Ontology, and 03 Graph live.`,
      ],
    },
    {
      id: 'antigravity',
      name: 'Google Antigravity (agy)',
      shortName: 'Antigravity',
      tagline: 'Official unmodified Antigravity IDE / ACP MCP server + local skill bundle',
      configPath: '~/.gemini/antigravity/mcp_config.json',
      skillInstallPath: '~/.gemini/antigravity/skills/fieldnotes/SKILL.md',
      configFormat: 'json',
      configSnippet: antigravityJson,
      quickCommand: 'npm run plugin:install -- --host=antigravity',
      notes: [
        'No OAuth token extraction or API key needed — Antigravity calls FieldNotes MCP tools directly.',
        `Open ${cleanOrigin} inside Antigravity’s built-in browser panel to follow live updates.`,
      ],
    },
    {
      id: 'claude_code',
      name: 'Claude Code',
      shortName: 'Claude Code',
      tagline: 'Project or global .mcp.json + .claude/skills/fieldnotes/SKILL.md',
      configPath: '.mcp.json',
      skillInstallPath: '.claude/skills/fieldnotes/SKILL.md',
      configFormat: 'json',
      configSnippet: claudeCodeJson,
      quickCommand: 'npm run plugin:install -- --host=claude_code',
      notes: [
        'Invoke with `/fieldnotes` or natural language ("curate these interviews into FieldNotes and build an ontology").',
        `Claude Code also supports Streamable HTTP directly at ${mcpEndpointUrl}.`,
      ],
    },
    {
      id: 'deepseek_harness',
      name: 'DeepSeek Harness',
      shortName: 'DeepSeek',
      tagline: 'Stdio MCP server + Streamable HTTP JSON-RPC fallback + Skill directory',
      configPath: '~/.deepseek/mcp_servers.json',
      skillInstallPath: '~/.deepseek/skills/fieldnotes/SKILL.md',
      configFormat: 'json',
      configSnippet: deepseekHarnessJson,
      quickCommand: 'npm run plugin:install -- --host=deepseek_harness',
      notes: [
        'Supports both stdio JSON-RPC 2.0 and direct HTTP POST to /api/mcp (127.0.0.1 loopback).',
        'Pair with a local PP-Structure service (http://127.0.0.1:8080) for offline PDF/table/image layout slicing.',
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
    stdioCommand,
    hosts,
  };
}
