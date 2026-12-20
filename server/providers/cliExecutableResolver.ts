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
  realpathSync?(targetPath: string): string;
}

export interface CliResolutionContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homedir?: string;
  fsOps?: CliResolverFsOps;
  nodeExecPath?: string;
  includePlatformExtras?: boolean;
  loginShellPathResolver?: (env: Record<string, string | undefined>, fsOps: CliResolverFsOps) => string[];
}

export interface ResolvedCliSpawnTarget {
  command: string;
  args: string[];
  shell: false;
  resolvedBinaryPath: string;
  shimKind: 'direct_executable' | 'win32_node_cmd_shim' | 'win32_safe_batch';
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
  realpathSync: (p) => fsSync.realpathSync(p),
};

const BATCH_METACHAR_RE = /[&|;><^%!"\r\n\0]/;
const SAFE_BATCH_ARG_RE = /^(?:--?)?[A-Za-z0-9][A-Za-z0-9._=-]*$/;
const WINDOWS_EXEC_EXT_RE = /\.(?:exe|com|cmd|bat)$/i;
const WINDOWS_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
const NODE_JS_ENTRY_EXT_RE = /\.(?:mjs|cjs|js)$/i;
const BATCH_STATIC_SET_RE =
  /^@?SET\s+(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_]*)=([^\r\n&|><^!]+))$/i;

const LOGIN_SHELL_PATH_START = '__FN_PATH_START__';
const LOGIN_SHELL_PATH_END = '__FN_PATH_END__';
let cachedMacLoginShellPath: string[] | null = null;

function defaultProbeMacLoginShellPath(env: Record<string, string | undefined>, fsOps: CliResolverFsOps): string[] {
  if (cachedMacLoginShellPath !== null) return cachedMacLoginShellPath;
  const defaults = ['/bin/zsh', '/bin/bash', '/usr/bin/zsh', '/usr/bin/bash'];
  const preferred = env.SHELL?.trim();
  const shells = preferred && defaults.includes(preferred) ? [preferred, ...defaults.filter((s) => s !== preferred)] : defaults;

  for (const shellBin of shells) {
    try {
      if (!fsOps.statSync(shellBin).isFile()) continue;
      fsOps.accessSync(shellBin, fsSync.constants.X_OK);
    } catch {
      continue;
    }
    try {
      const out = execFileSync(shellBin, ['-lic', `printf "${LOGIN_SHELL_PATH_START}%s${LOGIN_SHELL_PATH_END}" "$PATH"`], {
        encoding: 'utf8',
        timeout: 1_200,
        maxBuffer: 256 * 1024,
        env: { HOME: env.HOME || os.homedir(), USER: env.USER || '', LOGNAME: env.LOGNAME || '', TERM: 'dumb' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const startIdx = out.indexOf(LOGIN_SHELL_PATH_START);
      const endIdx = out.indexOf(LOGIN_SHELL_PATH_END);
      if (startIdx >= 0 && endIdx > startIdx) {
        cachedMacLoginShellPath = out
          .slice(startIdx + LOGIN_SHELL_PATH_START.length, endIdx)
          .split(':')
          .map((p) => p.trim())
          .filter(Boolean);
        return cachedMacLoginShellPath;
      }
    } catch {
      // Bounded timeout or unavailable login shell: continue.
    }
  }
  cachedMacLoginShellPath = [];
  return cachedMacLoginShellPath;
}

export function resetLoginShellPathCacheForTesting(): void {
  cachedMacLoginShellPath = null;
}

function getEnvCI(env: Record<string, string | undefined>, targetKey: string): { found: boolean; value: string } {
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) {
    return { found: true, value: env[targetKey] ?? '' };
  }
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return { found: true, value: v ?? '' };
  }
  return { found: false, value: '' };
}

function resolveLatestNvmNodeBin(posixHome: string, fsOps: CliResolverFsOps): string | null {
  const versionsDir = path.posix.join(posixHome, '.nvm', 'versions', 'node');
  try {
    const parsed = fsOps
      .readdirSync(versionsDir)
      .map((name) => {
        const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(name.trim());
        return m ? { name, ver: [Number(m[1]), Number(m[2]), Number(m[3])] as const } : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.ver[0] - a.ver[0] || b.ver[1] - a.ver[1] || b.ver[2] - a.ver[2]);
    for (const candidate of parsed) {
      const binDir = path.posix.join(versionsDir, candidate.name, 'bin');
      try {
        if (fsOps.statSync(binDir).isDirectory()) return binDir;
      } catch {
        // continue
      }
    }
  } catch {
    // ~/.nvm absent
  }
  return null;
}

function deduplicateDirs(dirs: ReadonlyArray<string>, platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export function resolvePlatformExtraPathDirs(ctx: CliResolutionContext = {}): string[] {
  const platform = ctx.platform ?? process.platform;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;

  const buildDirList = (home: string, map: ReadonlyArray<[string, ...string[]]>, mod: typeof path.posix | typeof path.win32) =>
    map.map(([base, ...segs]) => (segs.length ? mod.join(base, ...segs) : base));
  if (platform === 'win32') {
    const home = ctx.homedir?.trim() || getEnvCI(env, 'USERPROFILE').value.trim() || getEnvCI(env, 'HOME').value.trim() || os.homedir();
    const appData = getEnvCI(env, 'APPDATA').value.trim() || path.win32.join(home, 'AppData', 'Roaming');
    const localAppData = getEnvCI(env, 'LOCALAPPDATA').value.trim() || path.win32.join(home, 'AppData', 'Local');
    const pf = getEnvCI(env, 'ProgramFiles').value.trim() || 'C:\\Program Files';
    const pf86 = getEnvCI(env, 'ProgramFiles(x86)').value.trim() || 'C:\\Program Files (x86)';
    return deduplicateDirs(buildDirList(home, [[appData, 'npm'], [localAppData, 'Programs'], [localAppData, 'pnpm'], [home, '.local', 'bin'], [home, '.volta', 'bin'], [home, '.cargo', 'bin'], [home, '.bun', 'bin'], [pf, 'nodejs'], [pf86, 'nodejs']], path.win32), 'win32');
  }
  const home = ctx.homedir?.trim() || env.HOME?.trim() || os.homedir();
  const nvmBin = resolveLatestNvmNodeBin(home, fsOps);
  const pnpmSegs = platform === 'darwin' ? ['Library', 'pnpm'] : ['.local', 'share', 'pnpm'];
  const commonPosix = [
    ...buildDirList(home, [[home, '.local', 'bin'], ...(platform === 'darwin' ? [['/opt/homebrew/bin'] as [string], ['/opt/homebrew/sbin'] as [string]] : []), ['/usr/local/bin'], [home, '.npm-global', 'bin'], [home, '.volta', 'bin'], [home, ...pnpmSegs], [home, '.bun', 'bin'], [home, '.cargo', 'bin']], path.posix),
    ...(nvmBin ? [nvmBin] : []),
  ];
  const loginDirs = platform === 'darwin' && (Boolean(ctx.loginShellPathResolver) || !isTestSandboxEnvironment(env))
    ? (ctx.loginShellPathResolver ?? defaultProbeMacLoginShellPath)(env, fsOps) : [];
  return deduplicateDirs([...commonPosix, ...loginDirs], platform);
}

/** Returns deduplicated search dirs preserving caller's PATH first; respects explicit empty `PATH: ''`. */
export function resolveEnrichedPathDirs(ctx: CliResolutionContext = {}): string[] {
  const platform = ctx.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const lookup = getEnvCI(env, 'PATH');
  if (ctx.env !== undefined && lookup.found && lookup.value.trim() === '' && !ctx.includePlatformExtras) {
    return [];
  }
  const existing = lookup.value.split(pathMod.delimiter).map((e) => e.trim()).filter(Boolean);
  return deduplicateDirs([...existing, ...resolvePlatformExtraPathDirs(ctx)], platform);
}

export function resolveEnrichedPathString(ctx: CliResolutionContext = {}): string {
  const platform = ctx.platform ?? process.platform;
  return resolveEnrichedPathDirs(ctx).join(platform === 'win32' ? path.win32.delimiter : path.posix.delimiter);
}

export function applyEnrichedPathToEnv(
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  ctx: Omit<CliResolutionContext, 'env'> = {},
): NodeJS.ProcessEnv {
  const platform = ctx.platform ?? process.platform;
  const lookup = getEnvCI(baseEnv as Record<string, string | undefined>, 'PATH');
  const next: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (k.toLowerCase() !== 'path') next[k] = v;
  }
  next.PATH =
    lookup.found && lookup.value.trim() === '' && !ctx.includePlatformExtras
      ? ''
      : resolveEnrichedPathString({ ...ctx, platform, env: baseEnv });
  return next as NodeJS.ProcessEnv;
}

function getOrderedWindowsExtensions(env: Record<string, string | undefined>): string[] {
  const rawExts = (getEnvCI(env, 'PATHEXT').value.trim() || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toUpperCase())
    .filter((e) => e.startsWith('.'));
  return [...new Set(['.EXE', '.COM', '.CMD', '.BAT', ...rawExts])];
}

function isReadableExecutableFile(candidate: string, platform: NodeJS.Platform, fsOps: CliResolverFsOps): boolean {
  try {
    if (!fsOps.statSync(candidate).isFile()) return false;
    if (platform === 'win32') return WINDOWS_EXEC_EXT_RE.test(candidate);
    fsOps.accessSync(candidate, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function tryWindowsExtensions(
  basePath: string,
  orderedExts: ReadonlyArray<string>,
  fsOps: CliResolverFsOps,
): string | null {
  for (const ext of orderedExts) {
    const lower = `${basePath}${ext.toLowerCase()}`;
    if (isReadableExecutableFile(lower, 'win32', fsOps)) return lower;
    const upper = `${basePath}${ext}`;
    if (upper !== lower && isReadableExecutableFile(upper, 'win32', fsOps)) return upper;
  }
  return null;
}

/** Resolves a CLI binary across POSIX and Windows (`PATHEXT`, preferring `.EXE`/`.COM` over `.CMD`/`.BAT`). */
export function resolveCliBinaryPath(binarySpec: string, ctx: CliResolutionContext = {}): string | null {
  const trimmed = (binarySpec ?? '').trim();
  if (!trimmed) return null;
  const platform = ctx.platform ?? process.platform;
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const pathMod = platform === 'win32' && !trimmed.startsWith('/') ? path.win32 : path.posix;

  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(path.sep)) {
    const candidate = pathMod.resolve(trimmed);
    if (platform === 'win32' && !WINDOWS_EXEC_EXT_RE.test(candidate)) {
      return tryWindowsExtensions(candidate, getOrderedWindowsExtensions(env), fsOps);
    }
    return isReadableExecutableFile(candidate, platform, fsOps) ? candidate : null;
  }

  const searchDirs = resolveEnrichedPathDirs(ctx);
  if (searchDirs.length === 0) return null;

  if (platform === 'win32') {
    const orderedExts = getOrderedWindowsExtensions(env);
    const hasWinExt = WINDOWS_EXEC_EXT_RE.test(trimmed) || orderedExts.some((e) => trimmed.toUpperCase().endsWith(e));
    for (const dir of searchDirs) {
      const joined = (dir.startsWith('/') ? path.posix.join : path.win32.join)(dir, trimmed);
      const hit = hasWinExt
        ? isReadableExecutableFile(joined, 'win32', fsOps) ? joined : null
        : tryWindowsExtensions(joined, orderedExts, fsOps);
      if (hit) return hit;
    }
    return null;
  }

  for (const dir of searchDirs) {
    const candidate = path.posix.join(dir, trimmed);
    if (isReadableExecutableFile(candidate, platform, fsOps)) return candidate;
  }
  return null;
}

function isTargetPathInsideControlledNodeModules(candidateEntry: string, shimDir: string, usePosix: boolean): boolean {
  const p = usePosix ? path.posix : path.win32;
  const sep = usePosix ? '/' : '\\';
  const norm = (val: string) => (usePosix ? p.normalize(val) : p.normalize(val).toLowerCase());
  const normEntry = norm(candidateEntry);
  const normShimDir = norm(shimDir);
  if (!NODE_JS_ENTRY_EXT_RE.test(normEntry)) return false;

  const ensureSuffix = (dir: string) => (dir.endsWith(sep) ? dir : `${dir}${sep}`);
  const hasPkgDepth = (parts: string[]) =>
    parts.length >= (parts[0]?.startsWith('@') ? 3 : 2);

  if (p.basename(normShimDir) === '.bin' && p.basename(p.dirname(normShimDir)) === 'node_modules') {
    const nmPrefix = ensureSuffix(p.dirname(normShimDir));
    if (!normEntry.startsWith(nmPrefix)) return false;
    const parts = normEntry.slice(nmPrefix.length).split(sep).filter(Boolean);
    if (parts.length < 2 || parts[0] === '.bin' || parts[0] === '..' || parts[0] === '.') return false;
    if (parts[0] === '.pnpm') {
      const innerIdx = parts.indexOf('node_modules', 1);
      return innerIdx !== -1 && hasPkgDepth(parts.slice(innerIdx + 1));
    }
    return hasPkgDepth(parts);
  }

  const shimPrefix = ensureSuffix(normShimDir);
  if (!normEntry.startsWith(shimPrefix)) return false;
  const segments = normEntry.slice(shimPrefix.length).split(sep).filter(Boolean);
  const lastNmIdx = segments.lastIndexOf('node_modules');
  if (lastNmIdx === -1) return false;
  const after = segments.slice(lastNmIdx + 1);
  return after.length > 0 && (after[0] === '.pnpm' ? after.length >= 3 : hasPkgDepth(after));
}

function isAllowedWinCmdScriptBoundary(candidateEntry: string, shimDir: string, fsOps: CliResolverFsOps): boolean {
  if (!isTargetPathInsideControlledNodeModules(candidateEntry, shimDir, shimDir.startsWith('/'))) return false;
  if (fsOps.realpathSync) {
    try {
      const realEntry = fsOps.realpathSync(candidateEntry);
      const realShimDir = fsOps.realpathSync(shimDir);
      if (!isTargetPathInsideControlledNodeModules(realEntry, realShimDir, realShimDir.startsWith('/'))) return false;
    } catch {
      // Fall back to normalized path check if paths do not yet exist.
    }
  }
  return true;
}

function expandStaticWinCmdVariables(rawExpr: string, vars: ReadonlyMap<string, string>): string | null {
  let current = rawExpr.trim();
  if (!current || current.includes('%%') || current.includes('!')) return null;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    let unknown = false;
    current = current.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, varName: string) => {
      const key = varName.toUpperCase();
      if (key === 'DP0') return full;
      const val = vars.get(key);
      if (val === undefined) {
        unknown = true;
        return full;
      }
      changed = true;
      return val;
    });
    if (unknown) return null;
    if (!changed) break;
  }
  if (current.includes('%%') || current.includes('!') || current.replace(/%~dp0|%dp0%/gi, '').includes('%')) {
    return null;
  }
  return current;
}

function tokenizeBatchSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  for (const ch of segment) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && /\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else current += ch;
  }
  if (inQuotes) return [];
  if (current) tokens.push(current);
  return tokens;
}

function extractScriptFromBatchLine(
  trimmedLine: string,
  shimDir: string,
  usePosix: boolean,
  vars: ReadonlyMap<string, string>,
): string | null {
  if (/^(?:@?REM\b|::|@?ECHO\b|GOTO\b|EXIT\b|:|@?FOR\b|@?CALL\b)/i.test(trimmedLine)) return null;
  for (const segment of trimmedLine.split(/(?:\|\||&&|[&|()])/).map((s) => s.trim()).filter(Boolean)) {
    if (/^(?:IF|NOT|EXIST|ELSE|SET|SETLOCAL|ENDLOCAL|TITLE|GOTO|EXIT|CALL|FOR)\b/i.test(segment)) continue;
    const tokens = tokenizeBatchSegment(segment);
    if (tokens.length < 2) continue;
    const execToken = tokens[0]!.replace(/^@+/, '').trim();
    const isNode =
      /^%(?:_prog|node_exe)%$/i.test(execToken) ||
      (() => {
        const exp = execToken ? expandStaticWinCmdVariables(execToken, vars) : null;
        return Boolean(exp && /^(?:(?:%~dp0|%dp0%)[\\/]?node(?:\.exe)?|node(?:\.exe)?)$/i.test(exp));
      })();
    if (!isNode) continue;

    let idx = 1;
    while (idx < tokens.length && /^--[A-Za-z0-9._=-]+$/.test(tokens[idx]!)) idx++;
    if (idx >= tokens.length) continue;
    const rest = tokens.slice(idx + 1);
    if (rest.length > 0 && !(rest.length === 1 && rest[0] === '%*')) continue;

    const expanded = expandStaticWinCmdVariables(tokens[idx]!, vars);
    if (!expanded || !/^(?:%~dp0|%dp0%)[\\/]/i.test(expanded)) continue;
    const relPart = expanded.replace(/^(?:%~dp0|%dp0%)[\\/]?/i, '');
    if (!relPart || BATCH_METACHAR_RE.test(relPart) || !NODE_JS_ENTRY_EXT_RE.test(relPart)) continue;
    const candidate = usePosix
      ? path.posix.resolve(shimDir, relPart.replace(/\\/g, '/'))
      : path.win32.resolve(shimDir, relPart);
    if (!BATCH_METACHAR_RE.test(candidate)) return candidate;
  }
  return null;
}

function extractNodeEntryFromWinCmdShim(shimContent: string, shimPath: string, fsOps: CliResolverFsOps): string | null {
  const usePosix = shimPath.startsWith('/');
  const shimDir = (usePosix ? path.posix : path.win32).dirname(shimPath);
  const vars = new Map<string, string>();
  let blockDepth = 0;

  for (const rawLine of shimContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^(?:@?REM\b|::)/i.test(trimmed)) continue;
    const setMatch = BATCH_STATIC_SET_RE.exec(trimmed);
    if (setMatch) {
      const key = (setMatch[1] ?? setMatch[3] ?? '').trim().toUpperCase();
      const expandedVal = expandStaticWinCmdVariables((setMatch[2] ?? setMatch[4] ?? '').trim(), vars);
      const insideBlock = blockDepth > 0 || rawLine !== trimmed;
      if (key && expandedVal !== null) {
        const prev = vars.get(key);
        const keepPrev = insideBlock && prev !== undefined && (/^node(?:\.exe)?$/i.test(expandedVal) || !NODE_JS_ENTRY_EXT_RE.test(expandedVal));
        if (!keepPrev) vars.set(key, expandedVal);
      }
      continue;
    }
    const candidate = extractScriptFromBatchLine(trimmed, shimDir, usePosix, vars);
    blockDepth = Math.max(0, blockDepth + (trimmed.match(/\(/g) ?? []).length - (trimmed.match(/\)/g) ?? []).length);
    if (!candidate || !isAllowedWinCmdScriptBoundary(candidate, shimDir, fsOps)) continue;
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue checking remaining lines
    }
  }
  return null;
}

function resolveNodeExecutableForWinShim(
  shimPath: string,
  ctx: CliResolutionContext,
): { command: string; needsElectronRunAsNode: boolean } {
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const p = shimPath.startsWith('/') ? path.posix : path.win32;
  const siblingNode = p.join(p.dirname(shimPath), 'node.exe');
  try {
    if (fsOps.statSync(siblingNode).isFile()) return { command: siblingNode, needsElectronRunAsNode: false };
  } catch {
    // continue
  }
  if (ctx.nodeExecPath?.trim()) return { command: ctx.nodeExecPath.trim(), needsElectronRunAsNode: false };
  const pathNode = resolveCliBinaryPath('node.exe', { ...ctx, platform: 'win32' });
  if (pathNode) return { command: pathNode, needsElectronRunAsNode: false };
  return { command: process.execPath, needsElectronRunAsNode: Boolean(process.versions.electron) };
}

/** Resolves a safe `shell: false` spawn target across POSIX and Windows (unwrapping Node `.cmd` shims). */
export function resolveCliSpawnTarget(
  binarySpec: string,
  args: ReadonlyArray<string>,
  ctx: CliResolutionContext = {},
): ResolvedCliSpawnTarget | null {
  const platform = ctx.platform ?? process.platform;
  const fsOps = ctx.fsOps ?? DEFAULT_FS_OPS;
  const env = (ctx.env ?? process.env) as Record<string, string | undefined>;
  const resolvedPath = resolveCliBinaryPath(binarySpec, ctx);
  if (!resolvedPath) return null;

  if (platform === 'win32' && WINDOWS_BATCH_EXT_RE.test(resolvedPath)) {
    let shimContent = '';
    try {
      shimContent = fsOps.readFileSync(resolvedPath, 'utf8');
    } catch {
      shimContent = '';
    }
    const nodeEntry = extractNodeEntryFromWinCmdShim(shimContent, resolvedPath, fsOps);
    if (nodeEntry) {
      const nodeSpec = resolveNodeExecutableForWinShim(resolvedPath, ctx);
      return {
        command: nodeSpec.command,
        args: [nodeEntry, ...args],
        shell: false,
        resolvedBinaryPath: resolvedPath,
        shimKind: 'win32_node_cmd_shim',
        ...(nodeSpec.needsElectronRunAsNode ? { extraEnv: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
      };
    }
    if (BATCH_METACHAR_RE.test(resolvedPath)) {
      throw new UnsafeWindowsBatchArgumentError('Rejected unsafe characters in Windows batch executable path.');
    }
    for (let i = 0; i < args.length; i++) {
      if (BATCH_METACHAR_RE.test(args[i]!) || !SAFE_BATCH_ARG_RE.test(args[i]!)) {
        throw new UnsafeWindowsBatchArgumentError(
          `Rejected unsafe argument #${i} for Windows batch target under shell=false.`,
        );
      }
    }
    return {
      command: getEnvCI(env, 'ComSpec').value.trim() || 'C:\\Windows\\System32\\cmd.exe',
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
