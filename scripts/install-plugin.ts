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
  ALL_SUPPORTED_PLUGIN_HOST_IDS,
  buildPluginInstallGuide,
  type SupportedPluginHostId,
} from '../server/mcp/hostConfigs';
import { resolvePackageRoot } from '../server/runtimePaths';

const REPO_ROOT = resolvePackageRoot(import.meta.url, process.env);
const VALID_HOSTS: ReadonlyArray<SupportedPluginHostId> =
  ALL_SUPPORTED_PLUGIN_HOST_IDS;

function expandHome(p: string): string {
  if (p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(2));
  }
  if (/^%USERPROFILE%[\\/]/i.test(p)) {
    const winHome = process.env.USERPROFILE?.trim() || os.homedir();
    return path.join(winHome, p.slice('%USERPROFILE%/'.length).replace(/\\/g, path.sep));
  }
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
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

async function mergeJsonFile(
  filePath: string,
  patch: Record<string, unknown>,
  dryRun: boolean,
): Promise<void> {
  let current: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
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

  if (dryRun) {
    process.stdout.write(`[dry-run] Would write JSON config -> ${filePath}\n`);
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  process.stdout.write(`[ok] Updated MCP config -> ${filePath}\n`);
}

async function upsertCodexToml(
  filePath: string,
  tomlSnippet: string,
  dryRun: boolean,
): Promise<void> {
  let existing = '';
  try {
    existing = await fs.readFile(filePath, 'utf8');
  } catch {
    existing = '';
  }

  const body = tomlSnippet.replace(/^#.*\n/, '').trim();
  if (existing.includes('[mcp_servers.fieldnotes]')) {
    process.stdout.write(
      `[skip] [mcp_servers.fieldnotes] already exists in ${filePath}\n`,
    );
    return;
  }

  const next = existing.trim()
    ? `${existing.trimEnd()}\n\n${body}\n`
    : `${body}\n`;

  if (dryRun) {
    process.stdout.write(`[dry-run] Would append [mcp_servers.fieldnotes] -> ${filePath}\n`);
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, next, 'utf8');
  process.stdout.write(`[ok] Updated Codex config -> ${filePath}\n`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const hostArg =
    args.find((a) => a.startsWith('--host='))?.slice('--host='.length).trim() ||
    'all';
  const urlArg =
    args.find((a) => a.startsWith('--url='))?.slice('--url='.length).trim() ||
    process.env.FIELDNOTES_URL?.trim() ||
    'http://127.0.0.1:3000';

  const targets: SupportedPluginHostId[] =
    hostArg === 'all'
      ? [...VALID_HOSTS]
      : VALID_HOSTS.includes(hostArg as SupportedPluginHostId)
        ? [hostArg as SupportedPluginHostId]
        : [];

  if (targets.length === 0) {
    process.stderr.write(
      `Invalid --host="${hostArg}". Expected one of: ${VALID_HOSTS.join(', ')}, all\n`,
    );
    process.exit(1);
  }

  const guide = buildPluginInstallGuide({
    serverOrigin: urlArg,
    repoRoot: REPO_ROOT,
    nodeExecPath: process.execPath,
    ppStructureUrl: process.env.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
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
      await fs.mkdir(path.dirname(destSkillPath), { recursive: true });
      await fs.writeFile(destSkillPath, skillContent, 'utf8');
      process.stdout.write(`[ok] Installed SKILL.md -> ${destSkillPath}\n`);
    }

    const destConfigPath = expandHome(spec.configPath);
    if (spec.configFormat === 'toml') {
      await upsertCodexToml(destConfigPath, spec.configSnippet, dryRun);
    } else {
      const parsed = JSON.parse(spec.configSnippet) as Record<string, unknown>;
      await mergeJsonFile(destConfigPath, parsed, dryRun);
    }
  }

  process.stdout.write(
    `\nDone. Open ${guide.serverOrigin} in your IDE browser, Chrome, or FieldNotes Desktop to view live updates.\n`,
  );
}

main().catch((err) => {
  process.stderr.write(
    `[plugin:install] Failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
