import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT_DIR, 'dist-cli');

export async function buildCliArtifacts() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const commonConfig = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'external',
    sourcemap: false,
    logLevel: 'info',
  };

  const executableBanner = {
    js: '#!/usr/bin/env node',
  };

  const executableTargets = [
    {
      entry: path.join(ROOT_DIR, 'server', 'cli', 'fieldnotesCli.ts'),
      outfile: path.join(OUT_DIR, 'fieldnotes.mjs'),
    },
    {
      entry: path.join(ROOT_DIR, 'server', 'mcp', 'fieldnotesMcpCli.ts'),
      outfile: path.join(OUT_DIR, 'fieldnotes-mcp.mjs'),
    },
    {
      entry: path.join(ROOT_DIR, 'server', 'mcp', 'fieldnotesMcpServer.ts'),
      outfile: path.join(OUT_DIR, 'fieldnotes-mcp-server.mjs'),
    },
  ];

  for (const target of executableTargets) {
    await build({
      ...commonConfig,
      entryPoints: [target.entry],
      outfile: target.outfile,
      banner: executableBanner,
    });
    await fs.chmod(target.outfile, 0o755);
  }

  await build({
    ...commonConfig,
    entryPoints: [path.join(ROOT_DIR, 'server', 'desktop', 'desktopLifecycle.ts')],
    outfile: path.join(OUT_DIR, 'desktop-runtime.mjs'),
  });
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  buildCliArtifacts().catch((err) => {
    process.stderr.write(
      `[build-cli] Failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
