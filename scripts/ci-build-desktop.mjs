import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

export function planDesktopBuild({
  platform,
  arch,
  env = process.env,
  hostArch = process.arch,
  extraArgs = [],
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
  const args = [];
  let unsigned = false;
  let notarized = false;
  let excludedCanvasArch = null;

  if (platform === 'mac') {
    const otherArch = arch === 'arm64' ? 'x64' : 'arm64';
    excludedCanvasArch = otherArch;
    const excludeOtherCanvasArg = `-c.files=!node_modules/@napi-rs/canvas-darwin-${otherArch}/**`;

    const cscLink = (nextEnv.CSC_LINK ?? '').trim();
    const cscKeyPassword = (nextEnv.CSC_KEY_PASSWORD ?? '').trim();
    const appleId = (nextEnv.APPLE_ID ?? '').trim();
    const appleAppPassword = (nextEnv.APPLE_APP_SPECIFIC_PASSWORD ?? '').trim();
    const appleTeamId = (nextEnv.APPLE_TEAM_ID ?? '').trim();

    if (!cscLink || !cscKeyPassword) {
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
        `--${arch}`,
        '--publish',
        'never',
        '-c.mac.identity=null',
        excludeOtherCanvasArg,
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
        `--${arch}`,
        '--publish',
        'never',
        excludeOtherCanvasArg,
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
        `--${arch}`,
        '--publish',
        'never',
        excludeOtherCanvasArg,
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

    args.push('--win', 'nsis', `--${arch}`, '--publish', 'never', ...extraArgs);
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

export function stageDesktopArtifacts({
  releaseDir = path.join(ROOT_DIR, 'release'),
  stageDir,
  platform,
}) {
  if (!stageDir) {
    throw new Error('stageDir is required.');
  }
  const ext = platform === 'mac' ? '.dmg' : platform === 'win' ? '.exe' : '';
  if (!ext) {
    throw new Error(`Unsupported platform "${String(platform)}" for staging.`);
  }
  if (!fs.existsSync(releaseDir)) {
    throw new Error(`Release output directory does not exist: ${releaseDir}`);
  }

  const matches = fs
    .readdirSync(releaseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(ext))
    .map((entry) => entry.name)
    .sort();

  if (matches.length === 0) {
    throw new Error(`No ${ext} desktop installer artifacts found in ${releaseDir}`);
  }

  fs.mkdirSync(stageDir, { recursive: true });
  const copiedPaths = [];
  for (const fileName of matches) {
    const src = path.join(releaseDir, fileName);
    const dst = path.join(stageDir, fileName);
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
    }
  }

  return { platform, arch, stageDir, dryRun };
}

function runCli() {
  const { platform, arch, stageDir, dryRun } = parseCliArgs(process.argv.slice(2));
  const plan = planDesktopBuild({ platform, arch, env: process.env });

  process.stdout.write(
    `[ci-build-desktop] platform=${plan.platform} arch=${plan.arch} unsigned=${plan.unsigned} notarized=${plan.notarized} args=${JSON.stringify(plan.args)}\n`,
  );

  if (dryRun) {
    return;
  }

  if (plan.platform === 'mac') {
    ensureTargetDarwinCanvasPackage({ rootDir: ROOT_DIR, arch: plan.arch });
  }

  const ebCliPath = require.resolve('electron-builder/cli.js', { paths: [ROOT_DIR] });
  const result = spawnSync(process.execPath, [ebCliPath, ...plan.args], {
    cwd: ROOT_DIR,
    env: plan.env,
    stdio: 'inherit',
    shell: false,
  });

  if (result.error) {
    throw result.error;
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    process.exit(result.status);
  }
  if (result.signal) {
    process.stderr.write(`[ci-build-desktop] electron-builder terminated by signal ${result.signal}\n`);
    process.exit(1);
  }

  if (stageDir) {
    const resolvedStageDir = path.isAbsolute(stageDir)
      ? stageDir
      : path.resolve(ROOT_DIR, stageDir);
    const copied = stageDesktopArtifacts({
      releaseDir: path.join(ROOT_DIR, 'release'),
      stageDir: resolvedStageDir,
      platform: plan.platform,
    });
    process.stdout.write(
      `[ci-build-desktop] Staged ${copied.length} artifact(s) into ${resolvedStageDir}\n`,
    );
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    runCli();
  } catch (err) {
    process.stderr.write(
      `[ci-build-desktop] Failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
