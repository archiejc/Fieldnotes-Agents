import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  resolveDefaultRuntimeDataDir,
  resolveOsUserDataDir,
  resolveServerListenOptions,
  validateEarlyDatabaseUrl,
} from './listenOptions';

test('defaults host to 127.0.0.1 locally and 0.0.0.0 in managed cloud containers', () => {
  const localResolved = resolveServerListenOptions({}, []);
  assert.equal(localResolved.host, '127.0.0.1');
  assert.equal(localResolved.port, 3000);

  const cloudResolved = resolveServerListenOptions(
    { K_SERVICE: 'fieldnotes-cloud-service' },
    [],
  );
  assert.equal(cloudResolved.host, '0.0.0.0');
  assert.equal(cloudResolved.port, 3000);
});

test('falls back to DEFAULT_APP_PORT (3000) when PORT matches NGINX_PORT', () => {
  const resolved = resolveServerListenOptions(
    {
      PORT: '8080',
      NGINX_PORT: '8080',
      DEFAULT_APP_PORT: '3000',
    },
    [],
  );
  assert.equal(resolved.host, '0.0.0.0');
  assert.equal(resolved.port, 3000);
});

test('preserves explicit non-nginx PORT such as ephemeral PORT=0 in tests', () => {
  const resolved = resolveServerListenOptions(
    {
      HOST: '127.0.0.1',
      PORT: '0',
      NGINX_PORT: '8080',
      DEFAULT_APP_PORT: '3000',
    },
    [],
  );
  assert.equal(resolved.host, '127.0.0.1');
  assert.equal(resolved.port, 0);
});

test('honors PORT=8080 in standalone environments without NGINX_PORT', () => {
  const resolved = resolveServerListenOptions(
    {
      PORT: '8080',
    },
    [],
  );
  assert.equal(resolved.host, '127.0.0.1');
  assert.equal(resolved.port, 8080);
});

test('prefers CLI --port and --host flags over environment variables', () => {
  const resolved = resolveServerListenOptions(
    {
      PORT: '8080',
      NGINX_PORT: '8080',
      HOST: '127.0.0.1',
    },
    ['--port=3000', '--host', '0.0.0.0'],
  );
  assert.equal(resolved.host, '0.0.0.0');
  assert.equal(resolved.port, 3000);
});

test('rejects invalid port values', () => {
  assert.throws(
    () => resolveServerListenOptions({ PORT: '70000' }, []),
    /Invalid PORT/,
  );
});

test('isolates runtime data dir in cloud containers & test sandboxes and uses OS user dirs in production', () => {
  assert.equal(
    resolveDefaultRuntimeDataDir('/srv/cloud-workspace', { K_SERVICE: 'ais-dev-test' }),
    path.join(os.tmpdir(), 'fieldnotes-runtime-data'),
  );
  assert.equal(
    resolveDefaultRuntimeDataDir('/srv/cloud-workspace', { NGINX_PORT: '8080' }),
    path.join(os.tmpdir(), 'fieldnotes-runtime-data'),
  );

  // Under `tsx --test` / test sandbox, non-explicit dataDir must stay inside os.tmpdir()
  assert.equal(
    resolveDefaultRuntimeDataDir('/Users/researcher/fieldnotes', {}),
    path.join(os.tmpdir(), `fieldnotes-test-sandbox-${process.pid}`),
  );

  // Explicit FIELDNOTES_DATA_DIR wins over sandbox and OS conventions
  assert.equal(
    resolveDefaultRuntimeDataDir('/Users/researcher/fieldnotes', {
      FIELDNOTES_DATA_DIR: '/custom/fieldnotes/data',
    }),
    path.resolve('/custom/fieldnotes/data'),
  );

  // Pure OS standard directory assertions (bypassing test sandbox guard intentionally)
  assert.equal(
    resolveDefaultRuntimeDataDir(
      '/Users/researcher/fieldnotes',
      {},
      {
        platform: 'darwin',
        homedir: '/Users/researcher',
        allowOsDataDirForTest: true,
      },
    ),
    '/Users/researcher/Library/Application Support/FieldNotes',
  );
  assert.equal(
    resolveDefaultRuntimeDataDir(
      'C:\\Users\\researcher\\FieldNotes',
      { APPDATA: 'C:\\Users\\researcher\\AppData\\Roaming' },
      {
        platform: 'win32',
        homedir: 'C:\\Users\\researcher',
        allowOsDataDirForTest: true,
      },
    ),
    'C:\\Users\\researcher\\AppData\\Roaming\\FieldNotes',
  );
  assert.equal(
    resolveOsUserDataDir({
      platform: 'win32',
      env: {},
      homedir: 'C:\\Users\\researcher',
    }),
    'C:\\Users\\researcher\\AppData\\Roaming\\FieldNotes',
  );
  assert.equal(
    resolveOsUserDataDir({
      platform: 'linux',
      env: { XDG_DATA_HOME: '/var/opt/xdg-data' },
      homedir: '/home/researcher',
    }),
    '/var/opt/xdg-data/fieldnotes',
  );
  assert.equal(
    resolveOsUserDataDir({
      platform: 'linux',
      env: {},
      homedir: '/home/researcher',
    }),
    '/home/researcher/.local/share/fieldnotes',
  );
});

test('validates early DATABASE_URL scheme cleanly', () => {
  assert.doesNotThrow(() => validateEarlyDatabaseUrl(undefined));
  assert.doesNotThrow(() =>
    validateEarlyDatabaseUrl('postgresql://postgres:pass@127.0.0.1:5432/fieldnotes'),
  );
  assert.throws(() => validateEarlyDatabaseUrl('mysql://bad-scheme'), /Invalid DATABASE_URL/);
});
