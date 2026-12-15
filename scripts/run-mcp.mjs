#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import util from 'node:util';

function writeStderrLine(...args) {
  try {
    process.stderr.write(`${util.format(...args)}\n`);
  } catch {
    // Ignore broken stderr during teardown
  }
}

// Guarantee stdout remains 100% pure MCP JSON-RPC before any module loads.
console.log = writeStderrLine;
console.info = writeStderrLine;
console.warn = writeStderrLine;
console.debug = writeStderrLine;

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compiledMcpPath = path.join(rootDir, 'dist-cli', 'fieldnotes-mcp.mjs');

async function main() {
  if (fs.existsSync(compiledMcpPath)) {
    const mod = await import(pathToFileURL(compiledMcpPath).href);
    if (typeof mod.startFieldnotesMcpStdio === 'function') {
      await mod.startFieldnotesMcpStdio();
      return;
    }
    throw new Error(
      `Compiled MCP entrypoint is missing startFieldnotesMcpStdio export: ${compiledMcpPath}`,
    );
  }

  // Source checkout fallback when dist-cli/ has not been built yet.
  const req = createRequire(import.meta.url);
  const tsxCliPath = req.resolve('tsx/dist/cli.mjs', { paths: [rootDir] });
  const tsSourceEntry = path.join(rootDir, 'server', 'mcp', 'fieldnotesMcpCli.ts');

  const child = spawn(
    process.execPath,
    [tsxCliPath, tsSourceEntry, ...process.argv.slice(2)],
    {
      cwd: rootDir,
      env: process.env,
      stdio: 'inherit',
      shell: false,
    },
  );

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };
  process.once('SIGTERM', () => forwardSignal('SIGTERM'));
  process.once('SIGINT', () => forwardSignal('SIGINT'));

  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) {
        resolve(1);
        return;
      }
      resolve(typeof code === 'number' ? code : 0);
    });
  });

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `[run-mcp] Failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
