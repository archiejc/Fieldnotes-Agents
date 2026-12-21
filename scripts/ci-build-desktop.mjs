import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

export function buildMergedElectronBuilderConfig({
  baseConfigPath = path.join(ROOT_DIR, 'electron-builder.yml'),
  platform,
  arch,
  unsigned = false,
}) {
  const yaml = require('js-yaml');
  const raw = fs.readFileSync(baseConfigPath, 'utf8');
  const parsed = yaml.load(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid electron-builder config at ${baseConfigPath}`);
  }

  const merged = JSON.parse(JSON.stringify(parsed));
  const files = Array.isArray(merged.files) ? [...merged.files] : [];

  if (platform === 'mac') {
    const otherArch = arch === 'arm64' ? 'x64' : 'arm64';
    const exclusion = `!node_modules/@napi-rs/canvas-darwin-${otherArch}/**`;
    if (!files.includes(exclusion)) {
      files.push(exclusion);
    }
    if (unsigned) {
      merged.mac = {
        ...(merged.mac && typeof merged.mac === 'object' ? merged.mac : {}),
        identity: null,
      };
    }
  }

  merged.files = files;
  return merged;
}

export function writeMergedElectronBuilderConfig({
  baseConfigPath = path.join(ROOT_DIR, 'electron-builder.yml'),
  platform,
  arch,
  unsigned = false,
  outDir = os.tmpdir(),
}) {
  const config = buildMergedElectronBuilderConfig({
    baseConfigPath,
    platform,
    arch,
    unsigned,
  });
  fs.mkdirSync(outDir, { recursive: true });
  const filename = `fieldnotes-eb-${platform}-${arch}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const configPath = path.join(outDir, filename);

  let cleaned = false;
  const onExit = () => {
    cleanup();
  };
  const onSigInt = () => {
    cleanup();
    process.exit(130);
  };
  const onSigTerm = () => {
    cleanup();
    process.exit(143);
  };

  function cleanup() {
    if (cleaned) {
      return;
    }
    cleaned = true;
    process.removeListener('exit', onExit);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    try {
      fs.rmSync(configPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
  }

  process.on('exit', onExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  } catch (err) {
    cleanup();
    throw err;
  }

  return { configPath, config, cleanup };
}

export function listAsarEntries(asarFilePath) {
  const fd = fs.openSync(asarFilePath, 'r');
  try {
    const sizeBuf = Buffer.alloc(8);
    if (fs.readSync(fd, sizeBuf, 0, 8, 0) !== 8) {
      throw new Error(`Unable to read ASAR size header from ${asarFilePath}`);
    }
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > 64 * 1024 * 1024) {
      throw new Error(`Unexpected ASAR headerSize=${headerSize} in ${asarFilePath}`);
    }
    const headerBuf = Buffer.alloc(headerSize);
    if (fs.readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) {
      throw new Error(`Unable to read ASAR header body from ${asarFilePath}`);
    }
    const jsonByteLength = headerBuf.readInt32LE(4);
    if (jsonByteLength <= 0 || 8 + jsonByteLength > headerBuf.length) {
      throw new Error(
        `Unexpected ASAR header JSON length=${jsonByteLength} in ${asarFilePath}`,
      );
    }
    const headerJson = headerBuf.subarray(8, 8 + jsonByteLength).toString('utf8');
    const parsed = JSON.parse(headerJson);
    const entries = [];
    const walk = (node, prefix) => {
      if (
        !node ||
        typeof node !== 'object' ||
        !node.files ||
        typeof node.files !== 'object'
      ) {
        return;
      }
      for (const [name, child] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (
          child &&
          typeof child === 'object' &&
          child.files &&
          typeof child.files === 'object'
        ) {
          entries.push(`${rel}/`);
          walk(child, rel);
        } else {
          entries.push(rel);
        }
      }
    };
    walk(parsed, '');
    entries.sort();
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

export function isFormalReleaseTag(env = process.env) {
  return (
    env?.FIELDNOTES_REQUIRE_MAC_SIGNING === '1' ||
    /^refs\/tags\/v/.test((env?.GITHUB_REF ?? '').trim())
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function planDesktopBuild({
  platform,
  arch,
  env = process.env,
  hostArch = process.arch,
  configPath = null,
  extraArgs = [],
  requireMacSigning,
}) {
  if (platform !== 'mac' && platform !== 'win') {
    throw new Error(
      `Unsupported desktop build platform "${String(platform)}". Expected "mac" or "win".`,
    );
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(
      `Unsupported desktop build architecture "${String(arch)}". Expected "arm64" or "x64".`,
    );
  }

  const nextEnv = { ...env };
  const enforceMacSigning =
    platform === 'mac' &&
    (typeof requireMacSigning === 'boolean'
      ? requireMacSigning
      : isFormalReleaseTag(nextEnv));
  const args = [];
  let unsigned = false;
  let notarized = false;
  let excludedCanvasArch = null;

  const configArgs =
    typeof configPath === 'string' && configPath.trim()
      ? ['--config', configPath.trim()]
      : [];

  if (platform === 'mac') {
    const otherArch = arch === 'arm64' ? 'x64' : 'arm64';
    excludedCanvasArch = otherArch;

    const cscLink = (nextEnv.CSC_LINK ?? '').trim();
    const cscKeyPassword = (nextEnv.CSC_KEY_PASSWORD ?? '').trim();
    const appleId = (nextEnv.APPLE_ID ?? '').trim();
    const appleAppPassword = (nextEnv.APPLE_APP_SPECIFIC_PASSWORD ?? '').trim();
    const appleTeamId = (nextEnv.APPLE_TEAM_ID ?? '').trim();

    if (enforceMacSigning) {
      const missingCreds = [];
      if (!cscLink) missingCreds.push('CSC_LINK');
      if (!cscKeyPassword) missingCreds.push('CSC_KEY_PASSWORD');
      if (!appleId) missingCreds.push('APPLE_ID');
      if (!appleAppPassword) missingCreds.push('APPLE_APP_SPECIFIC_PASSWORD');
      if (!appleTeamId) missingCreds.push('APPLE_TEAM_ID');

      if (missingCreds.length > 0) {
        throw new Error(
          `Formal release tag macOS build requires signing & notarization credentials; missing: ${missingCreds.join(', ')}`,
        );
      }

      unsigned = false;
      notarized = true;
      nextEnv.CSC_LINK = cscLink;
      nextEnv.CSC_KEY_PASSWORD = cscKeyPassword;
      nextEnv.APPLE_ID = appleId;
      nextEnv.APPLE_APP_SPECIFIC_PASSWORD = appleAppPassword;
      nextEnv.APPLE_TEAM_ID = appleTeamId;
      args.push(
        '--mac',
        'dmg',
        'zip',
        `--${arch}`,
        '--publish',
        'never',
        ...configArgs,
        ...extraArgs,
      );
    } else if (!cscLink || !cscKeyPassword) {
      unsigned = true;
      notarized = false;
      nextEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
      delete nextEnv.CSC_LINK;
      delete nextEnv.CSC_KEY_PASSWORD;
      delete nextEnv.APPLE_ID;
      delete nextEnv.APPLE_APP_SPECIFIC_PASSWORD;
      delete nextEnv.APPLE_TEAM_ID;
      args.push(
        '--mac',
        'dmg',
        'zip',
        `--${arch}`,
        '--publish',
        'never',
        '-c.mac.identity=null',
        ...configArgs,
        ...extraArgs,
      );
    } else if (!appleId || !appleAppPassword || !appleTeamId) {
      unsigned = false;
      notarized = false;
      nextEnv.CSC_LINK = cscLink;
      nextEnv.CSC_KEY_PASSWORD = cscKeyPassword;
      delete nextEnv.APPLE_ID;
      delete nextEnv.APPLE_APP_SPECIFIC_PASSWORD;
      delete nextEnv.APPLE_TEAM_ID;
      args.push(
        '--mac',
        'dmg',
        'zip',
        `--${arch}`,
        '--publish',
        'never',
        ...configArgs,
        ...extraArgs,
      );
    } else {
      unsigned = false;
      notarized = true;
      nextEnv.CSC_LINK = cscLink;
      nextEnv.CSC_KEY_PASSWORD = cscKeyPassword;
      nextEnv.APPLE_ID = appleId;
      nextEnv.APPLE_APP_SPECIFIC_PASSWORD = appleAppPassword;
      nextEnv.APPLE_TEAM_ID = appleTeamId;
      args.push(
        '--mac',
        'dmg',
        'zip',
        `--${arch}`,
        '--publish',
        'never',
        ...configArgs,
        ...extraArgs,
      );
    }
  } else {
    const winCscLink = (nextEnv.WIN_CSC_LINK ?? '').trim();
    const winCscKeyPassword = (nextEnv.WIN_CSC_KEY_PASSWORD ?? '').trim();

    if (!winCscLink || !winCscKeyPassword) {
      unsigned = true;
      notarized = false;
      nextEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
      delete nextEnv.WIN_CSC_LINK;
      delete nextEnv.WIN_CSC_KEY_PASSWORD;
      delete nextEnv.CSC_LINK;
      delete nextEnv.CSC_KEY_PASSWORD;
    } else {
      unsigned = false;
      notarized = false;
      nextEnv.CSC_LINK = winCscLink;
      nextEnv.CSC_KEY_PASSWORD = winCscKeyPassword;
    }

    args.push(
      '--win',
      'nsis',
      `--${arch}`,
      '--publish',
      'never',
      ...configArgs,
      ...extraArgs,
    );
  }

  return {
    platform,
    arch,
    hostArch,
    args,
    env: nextEnv,
    unsigned,
    notarized,
    excludedCanvasArch,
    requireMacSigning: enforceMacSigning,
  };
}

export function findPackagedMacAppPath({ releaseDir, arch }) {
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(
      `Unsupported macOS architecture "${String(arch)}" for app verification. Expected "arm64" or "x64".`,
    );
  }
  if (!releaseDir || !fs.existsSync(releaseDir)) {
    throw new Error(`Release output directory does not exist: ${releaseDir}`);
  }

  const candidateDirs = [path.join(releaseDir, `mac-${arch}`)];
  if (arch === 'x64') {
    candidateDirs.push(path.join(releaseDir, 'mac'));
  }

  for (const dir of candidateDirs) {
    const namedApp = path.join(dir, 'FieldNotes.app');
    if (fs.existsSync(namedApp) && fs.statSync(namedApp).isDirectory()) {
      return namedApp;
    }
  }

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      continue;
    }
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
      .map((entry) => entry.name)
      .sort();
    if (entries.length > 0) {
      return path.join(dir, entries[0]);
    }
  }

  throw new Error(
    `Unable to locate packaged macOS .app bundle for arch="${arch}" in ${releaseDir} (checked: ${candidateDirs.join(', ')})`,
  );
}

function combineExecOutput(result) {
  if (typeof result === 'string') {
    return result;
  }
  if (Buffer.isBuffer(result)) {
    return result.toString('utf8');
  }
  if (result && typeof result === 'object') {
    const stdoutText = Buffer.isBuffer(result.stdout)
      ? result.stdout.toString('utf8')
      : String(result.stdout ?? '');
    const stderrText = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString('utf8')
      : String(result.stderr ?? '');
    return [stdoutText, stderrText].filter(Boolean).join('\n');
  }
  return String(result ?? '');
}

function findExtractedMacAppPath(extractDir) {
  const namedApp = path.join(extractDir, 'FieldNotes.app');
  if (fs.existsSync(namedApp) && fs.statSync(namedApp).isDirectory()) {
    return namedApp;
  }
  if (fs.existsSync(extractDir) && fs.statSync(extractDir).isDirectory()) {
    const entries = fs
      .readdirSync(extractDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
      .map((entry) => entry.name)
      .sort();
    if (entries.length > 0) {
      return path.join(extractDir, entries[0]);
    }
  }
  throw new Error(
    `Unable to locate extracted FieldNotes.app inside ${extractDir}`,
  );
}

export function verifyMacAppSigningAndNotarization({
  releaseDir,
  arch,
  expectedTeamId,
  execFileSyncFn = execFileSync,
  tmpBaseDir = os.tmpdir(),
}) {
  const trimmedTeamId = (expectedTeamId ?? '').trim();
  const appPath = findPackagedMacAppPath({ releaseDir, arch });
  const isDefaultExec = execFileSyncFn === execFileSync;

  const runTool = (cmd, args, label) => {
    try {
      if (isDefaultExec) {
        const res = spawnSync(cmd, args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const combined = combineExecOutput(res);
        if (res.error) {
          throw res.error;
        }
        if (typeof res.status === 'number' && res.status !== 0) {
          throw new Error(
            `${cmd} exited with status ${res.status}${combined ? `: ${combined.trim()}` : ''}`,
          );
        }
        if (res.signal) {
          throw new Error(`${cmd} terminated by signal ${res.signal}`);
        }
        return combined;
      }

      const raw = execFileSyncFn(cmd, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return combineExecOutput(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `[${label}] ${cmd} verification failed: ${detail}`,
        { cause: err },
      );
    }
  };

  const verifySingleApp = (targetAppPath, label) => {
    if (!targetAppPath.toLowerCase().endsWith('.app')) {
      throw new Error(
        `[${label}] Expected a .app bundle path for verification, got: ${targetAppPath}`,
      );
    }

    runTool(
      'codesign',
      ['--verify', '--deep', '--strict', '--verbose=2', targetAppPath],
      label,
    );

    const detailsOutput = runTool(
      'codesign',
      ['-dv', '--verbose=4', targetAppPath],
      label,
    );
    if (/Signature=adhoc/i.test(detailsOutput)) {
      throw new Error(
        `[${label}] Ad-hoc signature is not allowed for release macOS bundle: ${targetAppPath}`,
      );
    }
    if (!detailsOutput.includes('Authority=Developer ID Application:')) {
      throw new Error(
        `[${label}] Missing "Authority=Developer ID Application:" in codesign output for ${targetAppPath}`,
      );
    }
    if (trimmedTeamId) {
      const teamIdPattern = new RegExp(
        `(?:^|\\r?\\n)TeamIdentifier=${escapeRegExp(trimmedTeamId)}(?:\\r?\\n|$)`,
      );
      if (!teamIdPattern.test(detailsOutput)) {
        throw new Error(
          `[${label}] Signature TeamIdentifier does not match expected "${trimmedTeamId}" for ${targetAppPath}`,
        );
      }
    }

    runTool(
      'spctl',
      ['--assess', '--type', 'exec', '--verbose=4', targetAppPath],
      label,
    );
    runTool('xcrun', ['stapler', 'validate', targetAppPath], label);
  };

  verifySingleApp(appPath, 'packaged-app');

  let zipVerified = false;
  const zipFiles = fs
    .readdirSync(releaseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.zip'))
    .map((entry) => entry.name)
    .sort();

  const archZipRegex = new RegExp(`(?:^|[-_.])${arch}(?:[-_.]|$)`, 'i');
  const selectedZip =
    zipFiles.find((name) => archZipRegex.test(name)) ??
    (zipFiles.length === 1 ? zipFiles[0] : null);

  if (selectedZip) {
    const zipPath = path.join(releaseDir, selectedZip);
    const extractDir = fs.mkdtempSync(path.join(tmpBaseDir, 'fn-verify-zip-'));
    try {
      runTool('ditto', ['-x', '-k', zipPath, extractDir], 'zip-extract');
      const extractedAppPath = findExtractedMacAppPath(extractDir);
      verifySingleApp(extractedAppPath, 'zip-app');
      zipVerified = true;
    } finally {
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
  }

  return {
    ok: true,
    appPath,
    zipVerified,
    teamId: trimmedTeamId || null,
  };
}

export function ensureTargetDarwinCanvasPackage({
  rootDir = ROOT_DIR,
  arch,
  hostArch = process.arch,
}) {
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(`Unsupported macOS architecture "${String(arch)}".`);
  }
  const canvasPkgPath = path.join(rootDir, 'node_modules', '@napi-rs', 'canvas', 'package.json');
  if (!fs.existsSync(canvasPkgPath)) {
    return { installed: false, reason: 'canvas_not_installed' };
  }

  const targetPkgName = `@napi-rs/canvas-darwin-${arch}`;
  const targetDir = path.join(rootDir, 'node_modules', '@napi-rs', `canvas-darwin-${arch}`);
  if (fs.existsSync(path.join(targetDir, 'package.json'))) {
    return { installed: true, reason: 'already_present', targetDir };
  }

  const canvasPkg = JSON.parse(fs.readFileSync(canvasPkgPath, 'utf8'));
  const lockedVersion = canvasPkg?.optionalDependencies?.[targetPkgName];
  if (!lockedVersion || typeof lockedVersion !== 'string') {
    return { installed: false, reason: 'missing_optional_dep_version' };
  }

  const tmpPackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-canvas-pack-'));
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const packedName = execFileSync(
      npmBin,
      ['pack', `${targetPkgName}@${lockedVersion}`, '--pack-destination', tmpPackDir, '--silent'],
      { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
      .trim()
      .split(/\r?\n/)
      .pop();

    if (!packedName) {
      throw new Error(`npm pack did not output a tarball filename for ${targetPkgName}`);
    }

    const tarballPath = path.join(tmpPackDir, packedName);
    const extractDir = path.join(tmpPackDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir], {
      stdio: 'pipe',
    });

    const unpackedPkgDir = path.join(extractDir, 'package');
    if (!fs.existsSync(path.join(unpackedPkgDir, 'package.json'))) {
      throw new Error(`Tarball for ${targetPkgName} missing package/package.json`);
    }

    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.cpSync(unpackedPkgDir, targetDir, { recursive: true });

    process.stdout.write(
      `[ci-build-desktop] Materialized ${targetPkgName}@${lockedVersion} for cross-arch build (host=${hostArch} -> target=${arch}).\n`,
    );
    return { installed: true, reason: 'packed_and_extracted', targetDir };
  } finally {
    fs.rmSync(tmpPackDir, { recursive: true, force: true });
  }
}

function inferMacArchFromFilenames(fileNames) {
  let hasArm64 = false;
  let hasX64 = false;
  for (const name of fileNames) {
    if (/(?:^|[-_.])arm64(?:[-_.]|$)/i.test(name)) {
      hasArm64 = true;
    }
    if (/(?:^|[-_.])x64(?:[-_.]|$)/i.test(name)) {
      hasX64 = true;
    }
  }
  if (hasArm64 && !hasX64) {
    return 'arm64';
  }
  if (hasX64 && !hasArm64) {
    return 'x64';
  }
  return null;
}

export function stageDesktopArtifacts({
  releaseDir = path.join(ROOT_DIR, 'release'),
  stageDir,
  platform,
  arch,
}) {
  if (!stageDir) {
    throw new Error('stageDir is required.');
  }
  if (platform !== 'mac' && platform !== 'win') {
    throw new Error(`Unsupported platform "${String(platform)}" for staging.`);
  }
  if (arch !== undefined && arch !== '' && arch !== 'arm64' && arch !== 'x64') {
    throw new Error(
      `Unsupported desktop build architecture "${String(arch)}" for staging. Expected "arm64" or "x64".`,
    );
  }
  if (!fs.existsSync(releaseDir)) {
    throw new Error(`Release output directory does not exist: ${releaseDir}`);
  }

  const fileNames = fs
    .readdirSync(releaseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();

  const copyPlan = [];

  if (platform === 'mac') {
    const dmgFiles = fileNames.filter((name) => name.toLowerCase().endsWith('.dmg'));
    const dmgBlockmaps = fileNames.filter((name) =>
      name.toLowerCase().endsWith('.dmg.blockmap'),
    );
    const zipFiles = fileNames.filter((name) => name.toLowerCase().endsWith('.zip'));
    const zipBlockmaps = fileNames.filter((name) =>
      name.toLowerCase().endsWith('.zip.blockmap'),
    );
    const latestMac = fileNames.find((name) => name === 'latest-mac.yml');

    const missing = [];
    if (dmgFiles.length === 0) missing.push('.dmg');
    if (dmgBlockmaps.length === 0) missing.push('.dmg.blockmap');
    if (zipFiles.length === 0) missing.push('.zip');
    if (zipBlockmaps.length === 0) missing.push('.zip.blockmap');
    if (!latestMac) missing.push('latest-mac.yml');

    if (missing.length > 0) {
      throw new Error(
        `Missing required macOS release artifact(s) in ${releaseDir}: ${missing.join(', ')}`,
      );
    }

    const artifactFiles = [
      ...dmgFiles,
      ...dmgBlockmaps,
      ...zipFiles,
      ...zipBlockmaps,
    ];
    for (const fileName of artifactFiles) {
      copyPlan.push({ srcName: fileName, dstName: fileName });
    }

    const resolvedArch =
      arch === 'arm64' || arch === 'x64'
        ? arch
        : inferMacArchFromFilenames([...zipFiles, ...dmgFiles]);
    const metadataDstName = resolvedArch
      ? `latest-mac-${resolvedArch}.yml`
      : 'latest-mac.yml';
    copyPlan.push({ srcName: latestMac, dstName: metadataDstName });
  } else {
    const exeFiles = fileNames.filter((name) => name.toLowerCase().endsWith('.exe'));
    const exeBlockmaps = fileNames.filter((name) =>
      name.toLowerCase().endsWith('.exe.blockmap'),
    );
    const latestWin = fileNames.find((name) => name === 'latest.yml');

    const missing = [];
    if (exeFiles.length === 0) missing.push('.exe');
    if (exeBlockmaps.length === 0) missing.push('.exe.blockmap');
    if (!latestWin) missing.push('latest.yml');

    if (missing.length > 0) {
      throw new Error(
        `Missing required Windows release artifact(s) in ${releaseDir}: ${missing.join(', ')}`,
      );
    }

    for (const fileName of [...exeFiles, ...exeBlockmaps, latestWin]) {
      copyPlan.push({ srcName: fileName, dstName: fileName });
    }
  }

  fs.mkdirSync(stageDir, { recursive: true });
  const copiedPaths = [];
  for (const { srcName, dstName } of copyPlan) {
    const src = path.join(releaseDir, srcName);
    const dst = path.join(stageDir, dstName);
    fs.copyFileSync(src, dst);
    copiedPaths.push(dst);
  }
  return copiedPaths;
}

function parseCliArgs(argv) {
  let platform = '';
  let arch = '';
  let stageDir = '';
  let dryRun = false;
  let requireMacSigning = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length).trim();
    } else if (arg === '--platform' && argv[i + 1]) {
      platform = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--arch=')) {
      arch = arg.slice('--arch='.length).trim();
    } else if (arg === '--arch' && argv[i + 1]) {
      arch = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--stage-dir=')) {
      stageDir = arg.slice('--stage-dir='.length).trim();
    } else if (arg === '--stage-dir' && argv[i + 1]) {
      stageDir = argv[i + 1].trim();
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--require-mac-signing') {
      requireMacSigning = true;
    }
  }

  return { platform, arch, stageDir, dryRun, requireMacSigning };
}

function runElectronBuilder(ebCliPath, args, { cwd, env }) {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(process.execPath, [ebCliPath, ...args], {
      cwd,
      env,
      stdio: 'inherit',
      shell: false,
    });

    const forwardSignal = (sig) => {
      if (!child.killed) {
        try {
          child.kill(sig);
        } catch {
          // ignore if child already exited
        }
      }
    };
    const onSigInt = () => forwardSignal('SIGINT');
    const onSigTerm = () => forwardSignal('SIGTERM');
    process.prependListener('SIGINT', onSigInt);
    process.prependListener('SIGTERM', onSigTerm);

    const cleanupChildListeners = () => {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    };

    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupChildListeners();
      resolve({ status: null, signal: null, error });
    });

    child.once('close', (status, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupChildListeners();
      resolve({ status, signal, error: null });
    });
  });
}

export async function runCli(argv = process.argv.slice(2)) {
  const { platform, arch, stageDir, dryRun, requireMacSigning } = parseCliArgs(argv);
  const macSigningOverride = requireMacSigning ? true : undefined;
  const preliminaryPlan = planDesktopBuild({
    platform,
    arch,
    env: process.env,
    requireMacSigning: macSigningOverride,
  });
  const { configPath: mergedConfigPath, cleanup: cleanupMergedConfig } =
    writeMergedElectronBuilderConfig({
      platform: preliminaryPlan.platform,
      arch: preliminaryPlan.arch,
      unsigned: preliminaryPlan.unsigned,
    });

  let exitCode = 0;
  try {
    const plan = planDesktopBuild({
      platform,
      arch,
      env: process.env,
      configPath: mergedConfigPath,
      requireMacSigning: macSigningOverride,
    });

    process.stdout.write(
      `[ci-build-desktop] platform=${plan.platform} arch=${plan.arch} unsigned=${plan.unsigned} notarized=${plan.notarized} requireMacSigning=${plan.requireMacSigning} args=${JSON.stringify(plan.args)}\n`,
    );

    if (dryRun) {
      return;
    }

    const testEbCliPath = process.env.FIELDNOTES_TEST_EB_CLI_PATH?.trim();
    if (plan.platform === 'mac' && !testEbCliPath) {
      ensureTargetDarwinCanvasPackage({ rootDir: ROOT_DIR, arch: plan.arch });
    }

    const ebCliPath = testEbCliPath
      ? fs.existsSync(testEbCliPath)
        ? path.resolve(testEbCliPath)
        : testEbCliPath
      : require.resolve('electron-builder/cli.js', {
          paths: [ROOT_DIR],
        });
    const result = await runElectronBuilder(ebCliPath, plan.args, {
      cwd: ROOT_DIR,
      env: plan.env,
    });

    if (result.error) {
      throw result.error;
    }
    if (typeof result.status === 'number' && result.status !== 0) {
      exitCode = result.status;
    } else if (result.signal) {
      process.stderr.write(
        `[ci-build-desktop] electron-builder terminated by signal ${result.signal}\n`,
      );
      exitCode = 1;
    } else {
      if (plan.platform === 'mac' && plan.requireMacSigning && !testEbCliPath) {
        const verification = verifyMacAppSigningAndNotarization({
          releaseDir: path.join(ROOT_DIR, 'release'),
          arch: plan.arch,
          expectedTeamId: plan.env.APPLE_TEAM_ID,
        });
        process.stdout.write(
          `[ci-build-desktop] Verified macOS .app signing & notarization (${verification.appPath}, zipVerified=${verification.zipVerified}, teamId=${verification.teamId ?? 'unknown'})\n`,
        );
      }
      if (stageDir) {
        const resolvedStageDir = path.isAbsolute(stageDir)
          ? stageDir
          : path.resolve(ROOT_DIR, stageDir);
        const copied = stageDesktopArtifacts({
          releaseDir: path.join(ROOT_DIR, 'release'),
          stageDir: resolvedStageDir,
          platform: plan.platform,
          arch: plan.arch,
        });
        process.stdout.write(
          `[ci-build-desktop] Staged ${copied.length} artifact(s) into ${resolvedStageDir}\n`,
        );
      }
    }
  } finally {
    cleanupMergedConfig();
  }

  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    await runCli();
  } catch (err) {
    process.stderr.write(
      `[ci-build-desktop] Failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  }
}
