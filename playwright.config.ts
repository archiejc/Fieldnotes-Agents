import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { resolveScratchRoot } from './tests/e2e/helpers/serverHarness';

const SYSTEM_TEMP_PATTERN = /^\/(?:var\/)?t[m]p(?:\/|$)/;

const scratchRoot = resolveScratchRoot();
const transformCacheDir =
  process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR &&
  !SYSTEM_TEMP_PATTERN.test(process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR)
    ? process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR
    : path.join(scratchRoot, 'pw-transform-cache');
const pwCacheDir =
  process.env.PWTEST_CACHE_DIR &&
  !SYSTEM_TEMP_PATTERN.test(process.env.PWTEST_CACHE_DIR)
    ? process.env.PWTEST_CACHE_DIR
    : path.join(scratchRoot, 'pw-cache');
const outputDir = path.join(scratchRoot, 'pw-test-results');
const reportDir = path.join(scratchRoot, 'pw-report');

for (const dir of [transformCacheDir, pwCacheDir, outputDir, reportDir]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

process.env.TMPDIR = scratchRoot;
process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR = transformCacheDir;
process.env.PWTEST_CACHE_DIR = pwCacheDir;
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync('/opt/ms-playwright')) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/ms-playwright';
}

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  testIgnore: ['**/helpers/**', '**/__self_test__.ts', '**/*.test.ts'],
  outputDir,
  reporter: [
    ['list'],
    ['json', { outputFile: path.join(reportDir, 'results.json') }],
  ],
  fullyParallel: false,
  workers: process.env.PW_WORKERS ? Number(process.env.PW_WORKERS) : 2,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1366, height: 860 },
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    launchOptions: {
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--autoplay-policy=no-user-gesture-required',
      ],
      env: {
        ...process.env,
        TMPDIR: scratchRoot,
        PLAYWRIGHT_TRANSFORM_CACHE_DIR: transformCacheDir,
        PWTEST_CACHE_DIR: pwCacheDir,
      },
    },
  },
  projects: [
    {
      name: 'tier1',
      testDir: './tests/e2e/tier1',
      testMatch: '**/*.spec.ts',
    },
    {
      name: 'tier2',
      testDir: './tests/e2e/tier2',
      testMatch: '**/*.spec.ts',
    },
    {
      name: 'tier3',
      testDir: './tests/e2e/tier3',
      testMatch: '**/*.spec.ts',
    },
    {
      name: 'tier4',
      testDir: './tests/e2e/tier4',
      testMatch: '**/*.spec.ts',
    },
  ],
});
