import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveServerListenOptions } from './listenOptions';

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
