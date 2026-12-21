import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parsePdfWithLocalVlm } from './localVlmParser';

const MINIMAL_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n',
  'ascii',
);

const input = { buffer: MINIMAL_PDF_BYTES, title: 'Survey', filename: 'survey.pdf' };
const endpoint = { FIELDNOTES_LOCAL_VLM_URL: 'http://127.0.0.1:1/v1' };

test('Local VLM cancellation interrupts model discovery', async () => {
  const controller = new AbortController();
  let aborted = false;
  const result = parsePdfWithLocalVlm(input, { signal: controller.signal }, {
    env: endpoint,
    fetchFn: async (_, init) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; });
      controller.abort();
      throw new Error('discovery stopped');
    },
  });
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(aborted, true);
});

test('cancelling through Local VLM stops a running PDF renderer before dispatch', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vision-cancel-'));
  const marker = path.join(dir, 'renderer.pid');
  const controller = new AbortController();
  let dispatched = false;
  try {
    await writeFile(path.join(dir, 'pdftoppm'),
      `#!/bin/sh\necho $$ > "${marker}"\nexec /bin/sleep 8\n`, { mode: 0o755 });
    const result = parsePdfWithLocalVlm(input, undefined, {
      env: { ...endpoint, FIELDNOTES_LOCAL_VLM_MODEL: 'fixture', PATH: dir },
      forceRenderBackend: 'pdftoppm',
      signal: controller.signal,
      fetchFn: async () => { dispatched = true; throw new Error('unexpected dispatch'); },
    });
    let pid = 0;
    for (let i = 0; i < 250 && !pid; i++) {
      await delay(20);
      pid = Number(await readFile(marker, 'utf8').catch(() => ''));
    }
    const start = Date.now();
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    assert.ok(pid > 0, 'renderer must actually start');
    const alive = () => {
      try { process.kill(pid, 0); return true; }
      catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false; throw err; }
    };
    while (alive() && Date.now() - start < 2500) await delay(20);
    assert.equal(alive(), false);
    assert.ok(Date.now() - start < 3000);
    assert.equal(dispatched, false);
  } finally {
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
});
