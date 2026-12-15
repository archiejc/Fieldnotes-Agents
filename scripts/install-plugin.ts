/**
 * One-command FieldNotes MCP + SKILL.md installer for:
 * - OpenAI Codex CLI (`--host=codex`)
 * - Google Antigravity (`--host=antigravity`)
 * - Claude Code (`--host=claude_code`)
 * - Cindy (`--host=cindy`)
 * - Cursor (`--host=cursor`)
 * - DeepSeek Harness (`--host=deepseek_harness`)
 * - All hosts (`--host=all`)
 *
 * Supports `--dry-run` to preview changes without touching user config files.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  mergeMcpJsonConfigFile,
  parseJsoncObjectOrThrow,
  upsertValidatedCodexTomlFile,
  writeFileAtomic,
} from '../server/mcp/configFileParser';
import {
  ALL_SUPPORTED_PLUGIN_HOST_IDS,
  buildPluginInstallGuide,
  type SupportedPluginHostId,
} from '../server/mcp/hostConfigs';
import { resolveDefaultRuntimeDataDir } from '../server/listenOptions';
import { resolvePackageRoot } from '../server/runtimePaths';

const REPO_ROOT = resolvePackageRoot(import.meta.url, process.env);
const VALID_HOSTS: ReadonlyArray<SupportedPluginHostId> =
  ALL_SUPPORTED_PLUGIN_HOST_IDS;

function expandHome(p: string): string {
  const homeDir = process.env.HOME?.trim() || os.homedir();
  if (p.startsWith('~/')) {
    return path.join(homeDir, p.slice(2));
  }
  if (/^%USERPROFILE%[\\/]/i.test(p)) {
    const winHome = process.env.USERPROFILE?.trim() || homeDir;
    return path.join(
      winHome,
      p.slice('%USERPROFILE%/'.length).replace(/\\/g, path.sep),
    );
  }
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

function readOptionalFlag(args: string[], flagName: string): string | null {
  const eqPrefix = `--${flagName}=`;
  const eqMatch = args.find((a) => a.startsWith(eqPrefix));
  if (eqMatch) {
    return eqMatch.slice(eqPrefix.length).trim() || null;
  }
  const idx = args.indexOf(`--${flagName}`);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1]!.trim() || null;
  }
  return null;
}

async function readSkillContent(guide: {
  skillSourcePath: string;
  repoRoot: string;
}): Promise<string> {
  try {
    return await fs.readFile(guide.skillSourcePath, 'utf8');
  } catch {
    return await fs.readFile(
      path.join(guide.repoRoot, 'plugins', 'fieldnotes-skill', 'SKILL.md'),
      'utf8',
    );
  }
}

export async function runInstallPluginCli(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const dryRun = argv.includes('--dry-run');
  const hostArg = readOptionalFlag(argv, 'host') ?? 'all';
  const urlArg =
    readOptionalFlag(argv, 'url') ||
    process.env.FIELDNOTES_URL?.trim() ||
    'http://127.0.0.1:3000';
  const projectDir = readOptionalFlag(argv, 'project-dir');

  const targets: SupportedPluginHostId[] =
    hostArg === 'all'
      ? [...VALID_HOSTS]
      : VALID_HOSTS.includes(hostArg as SupportedPluginHostId)
        ? [hostArg as SupportedPluginHostId]
        : [];

  if (targets.length === 0) {
    throw new Error(
      `Invalid --host="${hostArg}". Expected one of: ${VALID_HOSTS.join(', ')}, all`,
    );
  }

  const baseDataDir = resolveDefaultRuntimeDataDir(REPO_ROOT, process.env);
  const guide = buildPluginInstallGuide({
    serverOrigin: urlArg,
    repoRoot: REPO_ROOT,
    baseDataDir,
    workspaceDir: projectDir ? path.resolve(projectDir) : undefined,
    nodeExecPath:
      process.env.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() || process.execPath,
    electronExecPath: process.env.FIELDNOTES_ELECTRON_EXEC_PATH?.trim(),
    ppStructureUrl: process.env.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
    env: process.env,
    homeDir: process.env.HOME?.trim() || os.homedir(),
    ensureLaunchers: !dryRun,
  });

  const skillContent = await readSkillContent(guide);

  for (const hostId of targets) {
    const spec = guide.hosts.find((h) => h.id === hostId);
    if (!spec) continue;

    process.stdout.write(`\n--- ${spec.name} ---\n`);
    const destSkillPath = expandHome(spec.skillInstallPath);
    if (dryRun) {
      process.stdout.write(`[dry-run] Would copy SKILL.md -> ${destSkillPath}\n`);
    } else {
      await writeFileAtomic(destSkillPath, skillContent, 0o644);
      process.stdout.write(`[ok] Installed SKILL.md -> ${destSkillPath}\n`);
    }

    const destConfigPath = expandHome(spec.configPath);
    if (spec.configFormat === 'toml') {
      const outcome = await upsertValidatedCodexTomlFile(
        destConfigPath,
        spec.configSnippet,
        {
          dryRun,
          onDryRun: (targetPath) => {
            process.stdout.write(
              `[dry-run] Would write [mcp_servers.fieldnotes] -> ${targetPath}\n`,
            );
          },
        },
      );
      if (!dryRun) {
        process.stdout.write(
          `[ok] ${outcome === 'updated' ? 'Updated' : 'Created'} Codex config -> ${destConfigPath}\n`,
        );
      }
    } else {
      const parsed = parseJsoncObjectOrThrow(spec.configSnippet, destConfigPath);
      await mergeMcpJsonConfigFile(destConfigPath, parsed, {
        dryRun,
        onDryRun: (targetPath) => {
          process.stdout.write(`[dry-run] Would write JSON config -> ${targetPath}\n`);
        },
      });
      if (!dryRun) {
        process.stdout.write(`[ok] Updated MCP config -> ${destConfigPath}\n`);
      }
    }
  }

  process.stdout.write(
    `\nDone. Open ${guide.serverOrigin} in your IDE browser, Chrome, or FieldNotes Desktop to view live updates.\n`,
  );
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.basename(process.argv[1]!).toLowerCase() === 'install-plugin.ts';

if (isMainModule) {
  runInstallPluginCli().catch((err) => {
    process.stderr.write(
      `[plugin:install] Failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
