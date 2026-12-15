import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function canResolvePackage(pkgName) {
  try {
    require.resolve(pkgName, { paths: [ROOT_DIR] });
    return true;
  } catch {
    return false;
  }
}

function hasPrebuiltArtifacts() {
  return (
    fs.existsSync(path.join(ROOT_DIR, 'dist', 'index.html')) &&
    fs.existsSync(path.join(ROOT_DIR, 'dist-cli', 'fieldnotes.mjs')) &&
    fs.existsSync(path.join(ROOT_DIR, 'dist-cli', 'fieldnotes-mcp.mjs'))
  );
}

async function main() {
  if (process.env.FIELDNOTES_SKIP_PREPARE === '1') {
    return;
  }

  const hasVite = canResolvePackage('vite');
  const hasEsbuild = canResolvePackage('esbuild');
  const hasFrontendSource = fs.existsSync(path.join(ROOT_DIR, 'src', 'main.tsx'));

  if (!hasVite || !hasEsbuild || !hasFrontendSource) {
    if (hasPrebuiltArtifacts()) {
      return;
    }
    return;
  }

  // `npm pack` invokes `prepack` (`npm run build`) just before `prepare`; avoid building twice when fresh artifacts exist during pack.
  if (process.env.npm_command === 'pack' && hasPrebuiltArtifacts()) {
    return;
  }

  const viteEntry = require.resolve('vite', { paths: [ROOT_DIR] });
  const { build: viteBuild } = await import(pathToFileURL(viteEntry).href);
  await viteBuild({ root: ROOT_DIR });

  execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'build-cli.mjs')], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
}

main().catch((err) => {
  process.stderr.write(
    `[prepare-build] Failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
