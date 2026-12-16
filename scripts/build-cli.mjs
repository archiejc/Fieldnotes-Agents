import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT_DIR, 'dist-cli');

const CJS_ESM_SHIM = [
  "import { createRequire as __fnCreateRequire } from 'node:module';",
  "import { fileURLToPath as __fnFileURLToPath } from 'node:url';",
  "import { dirname as __fnDirname } from 'node:path';",
  'const require = __fnCreateRequire(import.meta.url);',
  'const __filename = __fnFileURLToPath(import.meta.url);',
  'const __dirname = __fnDirname(__filename);',
].join(' ');

const EXTERNAL_PACKAGES = [
  'electron',
  '@electric-sql/pglite',
  '@electric-sql/pglite/*',
  '@electric-sql/pglite-pgvector',
  '@electric-sql/pglite-pgvector/*',
  'pdfjs-dist',
  'pdfjs-dist/*',
  '@napi-rs/canvas',
  '@napi-rs/canvas-*',
  'pg-native',
  'fsevents',
  'vite',
];

async function normalizeBuiltMjsFile(filePath, expectShebang) {
  const raw = await fs.readFile(filePath, 'utf8');
  const rawLines = raw.split(/\r?\n/);
  const filteredBodyLines = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line.startsWith('#!')) {
      continue;
    }
    filteredBodyLines.push(line);
  }

  let bodyText = filteredBodyLines.join('\n').replace(/^\s*\n/, '');
  if (!bodyText.startsWith(CJS_ESM_SHIM)) {
    bodyText = `${CJS_ESM_SHIM}\n${bodyText}`;
  }

  const normalizedText = expectShebang
    ? `#!/usr/bin/env node\n${bodyText}`
    : bodyText;

  await fs.writeFile(filePath, normalizedText, 'utf8');

  // Assert single-line shebang discipline & zero nested shebangs
  const checkLines = normalizedText.split('\n');
  if (expectShebang) {
    if (checkLines[0] !== '#!/usr/bin/env node') {
      throw new Error(
        `[build-cli] Expected line 1 shebang in ${filePath}, got "${checkLines[0] ?? ''}"`,
      );
    }
    for (let i = 1; i < checkLines.length; i += 1) {
      if (checkLines[i].startsWith('#!')) {
        throw new Error(
          `[build-cli] Unexpected duplicate shebang at line ${i + 1} in ${filePath}`,
        );
      }
    }
  } else {
    for (let i = 0; i < checkLines.length; i += 1) {
      if (checkLines[i].startsWith('#!')) {
        throw new Error(
          `[build-cli] Unexpected shebang at line ${i + 1} in library bundle ${filePath}`,
        );
      }
    }
  }
}

export async function buildCliArtifacts(opts = {}) {
  const outDir = opts.outDir ? path.resolve(opts.outDir) : OUT_DIR;
  const envSource = opts.env ?? process.env;
  const hasFieldnotesClientId = Boolean(
    (envSource.FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID || '').trim(),
  );
  const bundledGoogleOAuthClientId = (
    envSource.FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID ||
    envSource.GOOGLE_OAUTH_CLIENT_ID ||
    ''
  ).trim();
  const bundledGoogleOAuthClientSecret = (
    hasFieldnotesClientId
      ? envSource.FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET || ''
      : envSource.GOOGLE_OAUTH_CLIENT_SECRET ||
        envSource.FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET ||
        ''
  ).trim();
  await fs.mkdir(outDir, { recursive: true });

  const commonConfig = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    external: EXTERNAL_PACKAGES,
    sourcemap: false,
    logLevel: 'info',
    define: {
      __FIELDNOTES_GOOGLE_OAUTH_CLIENT_ID__: JSON.stringify(
        bundledGoogleOAuthClientId,
      ),
      __FIELDNOTES_GOOGLE_OAUTH_CLIENT_SECRET__: JSON.stringify(
        bundledGoogleOAuthClientSecret,
      ),
    },
  };

  const executableTargets = [
    {
      entry: path.join(ROOT_DIR, 'server', 'cli', 'fieldnotesCli.ts'),
      outfile: path.join(outDir, 'fieldnotes.mjs'),
    },
    {
      entry: path.join(ROOT_DIR, 'server', 'mcp', 'fieldnotesMcpCli.ts'),
      outfile: path.join(outDir, 'fieldnotes-mcp.mjs'),
    },
    {
      entry: path.join(ROOT_DIR, 'server', 'mcp', 'fieldnotesMcpServer.ts'),
      outfile: path.join(outDir, 'fieldnotes-mcp-server.mjs'),
    },
  ];

  const builtFiles = [];

  for (const target of executableTargets) {
    await build({
      ...commonConfig,
      entryPoints: [target.entry],
      outfile: target.outfile,
      banner: {
        js: `#!/usr/bin/env node\n${CJS_ESM_SHIM}`,
      },
    });
    await normalizeBuiltMjsFile(target.outfile, true);
    await fs.chmod(target.outfile, 0o755);
    builtFiles.push(target.outfile);
  }

  const desktopRuntimeOut = path.join(outDir, 'desktop-runtime.mjs');
  await build({
    ...commonConfig,
    entryPoints: [path.join(ROOT_DIR, 'server', 'desktop', 'desktopLifecycle.ts')],
    outfile: desktopRuntimeOut,
    banner: {
      js: CJS_ESM_SHIM,
    },
  });
  await normalizeBuiltMjsFile(desktopRuntimeOut, false);
  builtFiles.push(desktopRuntimeOut);

  for (const builtFile of builtFiles) {
    execFileSync(process.execPath, ['--check', builtFile], {
      cwd: ROOT_DIR,
      stdio: 'pipe',
    });
  }

  return builtFiles;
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
