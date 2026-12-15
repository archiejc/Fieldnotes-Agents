import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTestSandboxEnvironment } from '../listenOptions';

export interface CliResolverFsOps {
  statSync(targetPath: string): { isFile(): boolean; isDirectory(): boolean };
  accessSync(targetPath: string, mode?: number): void;
  readdirSync(targetPath: string): string[];
  readFileSync(targetPath: string, encoding: BufferEncoding): string;
}

export interface CliResolutionContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homedir?: string;
  fsOps?: CliResolverFsOps;
  nodeExecPath?: string;
  includePlatformExtras?: boolean;
  loginShellPathResolver?: (
    env: Record<string, string | undefined>,
    fsOps: CliResolverFsOps,
  ) => string[];
}

export interface ResolvedCliSpawnTarget {
  command: string;
  args: string[];
  shell: false;
  resolvedBinaryPath: string;
  shimKind:
    | 'direct_executable'
    | 'win32_node_cmd_shim'
    | 'win32_safe_batch';
  extraEnv?: Record<string, string>;
}

export class UnsafeWindowsBatchArgumentError extends Error {
  public readonly code = 'UNSAFE_WINDOWS_BATCH_ARGUMENT';

  constructor(message: string) {
    super(message);
    this.name = 'UnsafeWindowsBatchArgumentError';
  }
}

const DEFAULT_FS_OPS: CliResolverFsOps = {
  statSync: (p) => fsSync.statSync(p),
  accessSync: (p, mode) => fsSync.accessSync(p, mode),
  readdirSync: (p) => fsSync.readdirSync(p),
  readFileSync: (p, enc) => fsSync.readFileSync(p, enc),
};

// Reject Windows cmd.exe / batch metacharacters & control chars unconditionally
const BATCH_METACHAR_RE = /[&|;><^%!"\r\n\0]/;
const SAFE_BATCH_ARG_RE = /^(?:--?)?[A-Za-z0-9][A-Za-z0-9._=-]*$/;
const WINDOWS_EXEC_EXT_RE = /\.(?:exe|com|cmd|bat)$/i;
const WINDOWS_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;

const LOGIN_SHELL_PATH_START = '__FN_PATH_START__';
const LOGIN_SHELL_PATH_END = '__FN_PATH_END__';
let cachedMacLoginShellPath: string[] | null = null;

function defaultProbeMacLoginShellPath(
  env: Record<string, string | undefined>,
  fsOps: CliResolverFsOps,
): string[] {
  if (cachedMacLoginShellPath !== null) {
    return cachedMacLoginShellPath;
  }

  const candidateShells = ['/bin/zsh', '/bin/bash', '/usr/bin/zsh', '/usr/bin/bash'];
  const preferredShell = env.SHELL?.trim();
  const shellsToTry =
    preferredShell && candidateShells.includes(preferredShell)
      ? [preferredShell, ...candidateShells.filter((s) => s !== preferredShell)]
      : candidateShells;

  for (const shellBin of shellsToTry) {
    try {
      const st = fsOps.statSync(shellBin);
      if (!st.isFile()) continue;
      fsOps.accessSync(shellBin, fsSync.constants.X_OK);
    } catch {
      continue;
    }

    try {
      const out = execFileSync(
        shellBin,
        [
          '-lic',
          `printf "${LOGIN_SHELL_PATH_START}%s${LOGIN_SHELL_PATH_END}" "$PATH"`,
        ],
        {
          encoding: 'utf8',
          timeout: 1_200,
          maxBuffer: 256 * 1024,
          env: {
            HOME: env.HOME || os.homedir(),
            USER: env.USER || '',
            LOGNAME: env.LOGNAME || '',
            TERM: 'dumb',
          },
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const startIdx = out.indexOf(LOGIN_SHELL_PATH_START);
      const endIdx = out.indexOf(LOGIN_SHELL_PATH_END);
      if (startIdx >= 0 && endIdx > startIdx) {
        const rawPath = out.slice(startIdx + LOGIN_SHELL_PATH_START.length, endIdx);
        cachedMacLoginShellPath = rawPath
          .split(':')
          .map((p) => p.trim())
          .filter(Boolean);
        return cachedMacLoginShellPath;
      }
    } catch {
      // Bounded timeout or unavailable login shell: continue to static dirs
    }
  }

  cachedMacLoginShellPath = [];
  return cachedMacLoginShellPath;
}

export function resetLoginShellPathCacheForTesting(): void {
  cachedMacLoginShellPath = null;
}

function getCaseInsensitiveEnvValue(
  env: Record<string, string | undefined>,
  targetKey: string,
): { found: boolean; value: string } {
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) {
    return { found: true, value: env[targetKey] ?? '' };
  }
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) {
      return { found: true, value: v ?? '' };
    }
  }
  return { found: false, value: '' };
}

function parseSemverParts(dirName: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(dirName.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function resolveLatestNvmNodeBin(
  posixHome: string,
  fsOps: CliResolverFsOps,
): string | null {
  const versionsDir = path.posix.join(posixHome, '.nvm', 'versions', 'node');
  try {
    const entries = fsOps.readdirSync(versionsDir);
    const parsed = entries
      .map((name) => ({ name, ver: parseSemverParts(name) }))
      .filter((item): item is { name: string; ver: [number, number, number] } => item.ver !== null)
      .sort((a, b) => {
        if (b.ver[0] !== a.ver[0]) return b.ver[0] - a.ver[0];
        if (b.ver[1] !== a.ver[1]) return b.ver[1] - a.ver[1];
        return b.ver[2] - a.ver[2];
      });
    for (const candidate of parsed) {
      const binDir = path.posix.join(versionsDir, candidate.name, 'bin');
      try {
        if (fsOps.statSync(binDir).isDirectory()) {
          return binDir;
        }
      } catch {
        // continue checking earlier version
      }
    }
  } catch {
    // ~/.nvm not present
  }
  return null;
}

function deduplicateDirs(
  dirs: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function resolvePlatformExtraPathDirs(
  ctx: CliResolutionContext = {},
): string[] {
  const platform = ctx.platform ?? process.platform;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;

  if (platform === 'win32') {
    const winHome =
      ctx.homedir?.trim() ||
      getCaseInsensitiveEnvValue(env, 'USERPROFILE').value.trim() ||
      getCaseInsensitiveEnvValue(env, 'HOME').value.trim() ||
      os.homedir();
    const appData =
      getCaseInsensitiveEnvValue(env, 'APPDATA').value.trim() ||
      path.win32.join(winHome, 'AppData', 'Roaming');
    const localAppData =
      getCaseInsensitiveEnvValue(env, 'LOCALAPPDATA').value.trim() ||
      path.win32.join(winHome, 'AppData', 'Local');
    const programFiles =
      getCaseInsensitiveEnvValue(env, 'ProgramFiles').value.trim() ||
      'C:\\Program Files';
    const programFilesX86 =
      getCaseInsensitiveEnvValue(env, 'ProgramFiles(x86)').value.trim() ||
      'C:\\Program Files (x86)';

    return deduplicateDirs(
      [
        path.win32.join(appData, 'npm'),
        path.win32.join(localAppData, 'Programs'),
        path.win32.join(localAppData, 'pnpm'),
        path.win32.join(winHome, '.local', 'bin'),
        path.win32.join(winHome, '.volta', 'bin'),
        path.win32.join(winHome, '.cargo', 'bin'),
        path.win32.join(winHome, '.bun', 'bin'),
        path.win32.join(programFiles, 'nodejs'),
        path.win32.join(programFilesX86, 'nodejs'),
      ],
      'win32',
    );
  }

  const posixHome =
    ctx.homedir?.trim() || env.HOME?.trim() || os.homedir();
  const nvmBin = resolveLatestNvmNodeBin(posixHome, fsOps);

  if (platform === 'darwin') {
    const shouldProbeLoginShell =
      Boolean(ctx.loginShellPathResolver) || !isTestSandboxEnvironment(env);
    const loginShellDirs = shouldProbeLoginShell
      ? (ctx.loginShellPathResolver ?? defaultProbeMacLoginShellPath)(env, fsOps)
      : [];

    return deduplicateDirs(
      [
        path.posix.join(posixHome, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        path.posix.join(posixHome, '.npm-global', 'bin'),
        path.posix.join(posixHome, '.volta', 'bin'),
        path.posix.join(posixHome, 'Library', 'pnpm'),
        path.posix.join(posixHome, '.bun', 'bin'),
        path.posix.join(posixHome, '.cargo', 'bin'),
        ...(nvmBin ? [nvmBin] : []),
        ...loginShellDirs,
      ],
      'darwin',
    );
  }

  return deduplicateDirs(
    [
      path.posix.join(posixHome, '.local', 'bin'),
      '/usr/local/bin',
      path.posix.join(posixHome, '.npm-global', 'bin'),
      path.posix.join(posixHome, '.volta', 'bin'),
      path.posix.join(posixHome, '.local', 'share', 'pnpm'),
      path.posix.join(posixHome, '.bun', 'bin'),
      path.posix.join(posixHome, '.cargo', 'bin'),
      ...(nvmBin ? [nvmBin] : []),
    ],
    platform,
  );
}

/**
 * Returns deduplicated executable search directories preserving caller's explicit `PATH`/`Path`
 * entries first, followed by OS GUI installation paths unless caller explicitly passed `PATH: ''`.
 */
export function resolveEnrichedPathDirs(
  ctx: CliResolutionContext = {},
): string[] {
  const platform = ctx.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const envSpecified = ctx.env !== undefined;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const pathLookup = getCaseInsensitiveEnvValue(env, 'PATH');
  const existingEntries = pathLookup.value
    .split(pathMod.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  // Preserve strict test isolation when caller intentionally sets PATH: ''
  if (
    envSpecified &&
    pathLookup.found &&
    pathLookup.value.trim() === '' &&
    !ctx.includePlatformExtras
  ) {
    return [];
  }

  const extras = resolvePlatformExtraPathDirs(ctx);
  return deduplicateDirs([...existingEntries, ...extras], platform);
}

export function resolveEnrichedPathString(ctx: CliResolutionContext = {}): string {
  const platform = ctx.platform ?? process.platform;
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  return resolveEnrichedPathDirs(ctx).join(delimiter);
}

export function applyEnrichedPathToEnv(
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  ctx: Omit<CliResolutionContext, 'env'> = {},
): NodeJS.ProcessEnv {
  const platform = ctx.platform ?? process.platform;
  const pathLookup = getCaseInsensitiveEnvValue(
    baseEnv as Record<string, string | undefined>,
    'PATH',
  );
  const next: Record<string, string | undefined> = {};

  for (const [k, v] of Object.entries(baseEnv)) {
    if (k.toLowerCase() === 'path') {
      continue;
    }
    next[k] = v;
  }

  if (
    pathLookup.found &&
    pathLookup.value.trim() === '' &&
    !ctx.includePlatformExtras
  ) {
    next.PATH = '';
  } else {
    next.PATH = resolveEnrichedPathString({
      ...ctx,
      platform,
      env: baseEnv,
    });
  }

  return next as NodeJS.ProcessEnv;
}

function getOrderedWindowsExtensions(
  env: Record<string, string | undefined>,
): string[] {
  const rawPathext = getCaseInsensitiveEnvValue(env, 'PATHEXT').value.trim();
  const rawExts = (rawPathext || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim())
    .filter((e) => e.startsWith('.'))
    .map((e) => e.toUpperCase());

  const priority = ['.EXE', '.COM'];
  const batchExts = ['.CMD', '.BAT'];
  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const ext of [...priority, ...batchExts, ...rawExts]) {
    if (!seen.has(ext)) {
      seen.add(ext);
      ordered.push(ext);
    }
  }
  return ordered;
}

function isReadableExecutableFile(
  candidatePath: string,
  platform: NodeJS.Platform,
  fsOps: CliResolverFsOps,
): boolean {
  try {
    const st = fsOps.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') {
      return WINDOWS_EXEC_EXT_RE.test(candidatePath);
    }
    fsOps.accessSync(candidatePath, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a CLI binary across POSIX and Windows (`PATHEXT`, preferring `.EXE`/`.COM`
 * ahead of `.CMD`/`.BAT` and ignoring extensionless POSIX shell shims on `win32`).
 */
export function resolveCliBinaryPath(
  binarySpec: string,
  ctx: CliResolutionContext = {},
): string | null {
  const trimmed = (binarySpec ?? '').trim();
  if (!trimmed) return null;

  const platform = ctx.platform ?? process.platform;
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const pathMod =
    platform === 'win32' && !trimmed.startsWith('/')
      ? path.win32
      : path.posix;

  const hasExplicitSep =
    trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(path.sep);

  if (hasExplicitSep) {
    const candidate = pathMod.resolve(trimmed);
    if (platform === 'win32') {
      if (WINDOWS_EXEC_EXT_RE.test(candidate)) {
        return isReadableExecutableFile(candidate, 'win32', fsOps)
          ? candidate
          : null;
      }
      for (const ext of getOrderedWindowsExtensions(env)) {
        const withExt = `${candidate}${ext.toLowerCase()}`;
        if (isReadableExecutableFile(withExt, 'win32', fsOps)) {
          return withExt;
        }
        const withUpperExt = `${candidate}${ext}`;
        if (isReadableExecutableFile(withUpperExt, 'win32', fsOps)) {
          return withUpperExt;
        }
      }
      return null;
    }

    return isReadableExecutableFile(candidate, platform, fsOps)
      ? candidate
      : null;
  }

  const searchDirs = resolveEnrichedPathDirs(ctx);
  if (searchDirs.length === 0) return null;

  if (platform === 'win32') {
    const orderedExts = getOrderedWindowsExtensions(env);
    const hasExplicitWinExt =
      WINDOWS_EXEC_EXT_RE.test(trimmed) ||
      orderedExts.some((ext) => trimmed.toUpperCase().endsWith(ext));

    for (const dir of searchDirs) {
      const joinDir = dir.startsWith('/') ? path.posix.join : path.win32.join;
      if (hasExplicitWinExt) {
        const directCandidate = joinDir(dir, trimmed);
        if (isReadableExecutableFile(directCandidate, 'win32', fsOps)) {
          return directCandidate;
        }
        continue;
      }

      for (const ext of orderedExts) {
        const lowerCandidate = joinDir(dir, `${trimmed}${ext.toLowerCase()}`);
        if (isReadableExecutableFile(lowerCandidate, 'win32', fsOps)) {
          return lowerCandidate;
        }
        const upperCandidate = joinDir(dir, `${trimmed}${ext}`);
        if (upperCandidate !== lowerCandidate && isReadableExecutableFile(upperCandidate, 'win32', fsOps)) {
          return upperCandidate;
        }
      }
    }
    return null;
  }

  for (const dir of searchDirs) {
    const candidate = path.posix.join(dir, trimmed);
    if (isReadableExecutableFile(candidate, platform, fsOps)) {
      return candidate;
    }
  }

  return null;
}

const NODE_CMD_SHIM_LINE_RE =
  /(?:^|[\s&|@])(?:"?%_prog%"?|"?%~?dp0%?[\\/]?node(?:\.exe)?"?|"?node(?:\.exe)?"?)(?:\s+"?--[A-Za-z0-9._=-]+"?)*\s+["']?((?:%~dp0|%dp0%)[\\/]?[^"'\r\n]+?\.(?:mjs|cjs|js))["']?(?:\s+%\*(?:\s|$)|\s*$)/i;

function isPathInsideOrSiblingNodeModules(
  resolvedEntry: string,
  shimDir: string,
): boolean {
  const usePosix = shimDir.startsWith('/');
  const p = usePosix ? path.posix : path.win32;
  const sep = usePosix ? '/' : '\\';
  const normEntry = p.normalize(resolvedEntry).toLowerCase();
  const normShimDir = p.normalize(shimDir).toLowerCase();
  const shimPrefix = normShimDir.endsWith(sep) ? normShimDir : `${normShimDir}${sep}`;
  if (normEntry.startsWith(shimPrefix)) {
    return true;
  }
  const parentDir = p.dirname(normShimDir);
  const parentPrefix = parentDir.endsWith(sep) ? parentDir : `${parentDir}${sep}`;
  return (
    normEntry.startsWith(parentPrefix) &&
    normEntry.includes(`${sep}node_modules${sep}`)
  );
}

function extractNodeEntryFromWinCmdShim(
  shimContent: string,
  shimPath: string,
  fsOps: CliResolverFsOps,
): string | null {
  const usePosix = shimPath.startsWith('/');
  const shimDir = usePosix ? path.posix.dirname(shimPath) : path.win32.dirname(shimPath);
  const lines = shimContent.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:@?REM\b|::)/i.test(trimmed)) continue;

    const match = NODE_CMD_SHIM_LINE_RE.exec(trimmed);
    if (!match?.[1]) continue;

    const rawRef = match[1].trim();
    const relPart = rawRef.replace(/^(?:%~dp0|%dp0%)[\\/]?/i, '');
    if (!relPart || BATCH_METACHAR_RE.test(relPart)) {
      continue;
    }

    const candidateEntry = usePosix
      ? path.posix.resolve(shimDir, relPart.replace(/\\/g, '/'))
      : path.win32.resolve(shimDir, relPart);
    if (BATCH_METACHAR_RE.test(candidateEntry)) {
      continue;
    }
    if (!isPathInsideOrSiblingNodeModules(candidateEntry, shimDir)) {
      continue;
    }

    try {
      if (fsOps.statSync(candidateEntry).isFile()) {
        return candidateEntry;
      }
    } catch {
      // ignore missing target and continue checking lines
    }
  }

  return null;
}

function assertSafeWindowsBatchArgument(arg: string, index: number): void {
  if (BATCH_METACHAR_RE.test(arg) || !SAFE_BATCH_ARG_RE.test(arg)) {
    throw new UnsafeWindowsBatchArgumentError(
      `Rejected unsafe argument #${index} for Windows batch target under shell=false.`,
    );
  }
}

function resolveNodeExecutableForWinShim(
  shimPath: string,
  ctx: CliResolutionContext,
): { command: string; needsElectronRunAsNode: boolean } {
  if (ctx.nodeExecPath?.trim()) {
    return { command: ctx.nodeExecPath.trim(), needsElectronRunAsNode: false };
  }

  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const usePosix = shimPath.startsWith('/');
  const shimDir = usePosix ? path.posix.dirname(shimPath) : path.win32.dirname(shimPath);
  const siblingNode = usePosix
    ? path.posix.join(shimDir, 'node.exe')
    : path.win32.join(shimDir, 'node.exe');
  try {
    if (fsOps.statSync(siblingNode).isFile()) {
      return { command: siblingNode, needsElectronRunAsNode: false };
    }
  } catch {
    // ignore missing sibling node.exe
  }

  const pathNode = resolveCliBinaryPath('node.exe', {
    ...ctx,
    platform: 'win32',
  });
  if (pathNode) {
    return { command: pathNode, needsElectronRunAsNode: false };
  }

  return {
    command: process.execPath,
    needsElectronRunAsNode: Boolean(process.versions.electron),
  };
}

/**
 * Resolves a safe `shell: false` spawn specification across POSIX and Windows:
 * - Direct `.exe`/`.com`/POSIX binaries spawn directly (`shell: false`).
 * - Windows npm/pnpm/corepack `.cmd` Node shims unwrap the JS entry point and invoke
 *   `node <resolvedJsEntry> ...args` with `shell: false` (never passing `args` through `cmd.exe`).
 * - Non-Node `.cmd`/`.bat` scripts strictly enforce a metacharacter-free allowlist on all args
 *   and throw `UnsafeWindowsBatchArgumentError` if any argument contains unsafe characters.
 */
export function resolveCliSpawnTarget(
  binarySpec: string,
  args: ReadonlyArray<string>,
  ctx: CliResolutionContext = {},
): ResolvedCliSpawnTarget | null {
  const platform = ctx.platform ?? process.platform;
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;

  const resolvedPath = resolveCliBinaryPath(binarySpec, ctx);
  if (!resolvedPath) {
    return null;
  }

  if (platform === 'win32' && WINDOWS_BATCH_EXT_RE.test(resolvedPath)) {
    let shimContent = '';
    try {
      shimContent = fsOps.readFileSync(resolvedPath, 'utf8');
    } catch {
      shimContent = '';
    }

    const nodeEntry = extractNodeEntryFromWinCmdShim(
      shimContent,
      resolvedPath,
      fsOps,
    );
    if (nodeEntry) {
      const nodeSpec = resolveNodeExecutableForWinShim(resolvedPath, ctx);
      return {
        command: nodeSpec.command,
        args: [nodeEntry, ...args],
        shell: false,
        resolvedBinaryPath: resolvedPath,
        shimKind: 'win32_node_cmd_shim',
        ...(nodeSpec.needsElectronRunAsNode
          ? { extraEnv: { ELECTRON_RUN_AS_NODE: '1' } }
          : {}),
      };
    }

    if (BATCH_METACHAR_RE.test(resolvedPath)) {
      throw new UnsafeWindowsBatchArgumentError(
        'Rejected unsafe characters in Windows batch executable path.',
      );
    }
    for (let i = 0; i < args.length; i += 1) {
      assertSafeWindowsBatchArgument(args[i]!, i);
    }

    const comspec =
      getCaseInsensitiveEnvValue(env, 'ComSpec').value.trim() ||
      'C:\\Windows\\System32\\cmd.exe';
    return {
      command: comspec,
      args: ['/d', '/s', '/c', resolvedPath, ...args],
      shell: false,
      resolvedBinaryPath: resolvedPath,
      shimKind: 'win32_safe_batch',
    };
  }

  return {
    command: resolvedPath,
    args: [...args],
    shell: false,
    resolvedBinaryPath: resolvedPath,
    shimKind: 'direct_executable',
  };
}
