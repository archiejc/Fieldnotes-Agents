import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import type { CliHarnessId } from '../../src/domain/apiTypes';
import {
  ANTIGRAVITY_ELIGIBLE_SLOTS,
  AntigravityAcpProviderAdapter,
} from '../providers/antigravityAcpProvider';
import {
  CLI_ELIGIBLE_SLOTS,
  GenericCliHarnessAdapter,
  detectVisionCliHarnesses,
} from '../providers/cliHarnessRegistry';
import {
  CODEX_ELIGIBLE_SLOTS,
  CodexCliProviderAdapter,
} from '../providers/codexCliProvider';
import {
  defaultBatchSizeForHarness,
  defaultConcurrencyForHarness,
  getHostCliVisionStatus,
  parsePdfWithHostCliVision,
} from './hostCliVisionParser';
import {
  getLocalVlmStatus,
  parsePdfWithLocalVlm,
} from './localVlmParser';
import {
  DEFAULT_VISION_RENDER_DPI,
  detectAvailablePdfRenderers,
  renderPdfPagesToPng,
  renderSinglePdfPagePng,
  resolveVisionRenderDpi,
} from './pdfPageRenderer';
import {
  buildVisionPageExtractionPrompt,
  parseVisionExtractionToBlocks,
} from './visionExtractionContract';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

function buildMultiPageMinimalPdf(pagesLines: string[][]): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const pageIds: number[] = [];

  for (const lines of pagesLines) {
    const cmds: string[] = ['BT', '/F1 10 Tf'];
    let y = 740;
    for (const ln of lines) {
      const escaped = ln.replace(/([()\\])/g, '\\$1');
      cmds.push(`1 0 0 1 54 ${y} Tm (${escaped}) Tj`);
      y -= 20;
    }
    cmds.push('ET');
    const stream = cmds.join('\n');
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`,
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

function isValidPngBuffer(buf: Buffer): boolean {
  return (
    buf.byteLength >= 33 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.includes(Buffer.from('IHDR', 'ascii')) &&
    buf.includes(Buffer.from('IDAT', 'ascii')) &&
    buf.includes(Buffer.from('IEND', 'ascii'))
  );
}

async function writeMockExecutable(dir: string, name: string, source: string): Promise<string> {
  const fullPath = path.join(dir, name);
  await fs.writeFile(fullPath, source, { encoding: 'utf8', mode: 0o755 });
  return fullPath;
}

describe('Channel C Core: PDF Page Renderer, Vision Extraction Contract, Local VLM & Host CLI Vision', () => {
  let suiteRoot = '';
  let samplePdf3Pages: Buffer;
  let samplePdf1Page: Buffer;

  before(async () => {
    suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-vision-accel-test-'));
    samplePdf3Pages = buildMultiPageMinimalPdf([
      ['Page 1 Title: Pedestrian Night Lighting Study'],
      ['Page 2 Methods and Results Table'],
      ['Page 3 Discussion and Figure 2'],
    ]);
    samplePdf1Page = buildMultiPageMinimalPdf([['Single page sample document']]);
  });

  after(async () => {
    if (suiteRoot) {
      await fs.rm(suiteRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe('1. pdfPageRenderer', () => {
    it('clamps FIELDNOTES_VISION_RENDER_DPI within [96..300] and defaults to 150', () => {
      assert.equal(DEFAULT_VISION_RENDER_DPI, 150);
      assert.equal(resolveVisionRenderDpi(undefined, {}), 150);
      assert.equal(resolveVisionRenderDpi(undefined, { FIELDNOTES_VISION_RENDER_DPI: '200' }), 200);
      assert.equal(resolveVisionRenderDpi(undefined, { FIELDNOTES_VISION_RENDER_DPI: '40' }), 96);
      assert.equal(resolveVisionRenderDpi(undefined, { FIELDNOTES_VISION_RENDER_DPI: '900' }), 300);
      assert.equal(resolveVisionRenderDpi(undefined, { FIELDNOTES_VISION_RENDER_DPI: 'not-a-num' }), 150);
      assert.equal(resolveVisionRenderDpi(72, { FIELDNOTES_VISION_RENDER_DPI: '200' }), 96);
      assert.equal(resolveVisionRenderDpi(450, {}), 300);
    });

    it('enforces native backend priority (pdftoppm > pymupdf > gs > pure_js_fallback) and strips NODE_OPTIONS', async () => {
      const binAll = path.join(suiteRoot, 'render-all');
      const binPyGs = path.join(suiteRoot, 'render-py-gs');
      const binGsOnly = path.join(suiteRoot, 'render-gs-only');
      const binEmpty = path.join(suiteRoot, 'render-empty');
      await Promise.all([
        fs.mkdir(binAll, { recursive: true }),
        fs.mkdir(binPyGs, { recursive: true }),
        fs.mkdir(binGsOnly, { recursive: true }),
        fs.mkdir(binEmpty, { recursive: true }),
      ]);

      const auditLog = path.join(suiteRoot, 'renderer-audit.jsonl');

      const mockPdftoppmSrc = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  tool: 'pdftoppm',
  args,
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
const fIdx = args.indexOf('-f');
const lIdx = args.indexOf('-l');
const start = fIdx >= 0 ? Number(args[fIdx + 1]) : 1;
const end = lIdx >= 0 ? Number(args[lIdx + 1]) : start;
const prefix = args[args.length - 1];
const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');
for (let p = start; p <= end; p++) {
  fs.writeFileSync(prefix + '-' + p + '.png', png);
}
`;

      const mockPythonSrc = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  tool: 'python3',
  args,
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === '-c' && args[1] === 'import fitz') {
  process.exit(0);
}
const outDir = args[3];
const start = Number(args[4]);
const end = Number(args[5]);
const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');
for (let p = start; p <= end; p++) {
  fs.writeFileSync(path.join(outDir, 'page-' + String(p).padStart(4, '0') + '.png'), png);
}
`;

      const mockGsSrc = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditLog)}, JSON.stringify({
  tool: 'gs',
  args,
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
let first = 1, last = 1, outPattern = '';
for (const a of args) {
  if (a.startsWith('-dFirstPage=')) first = Number(a.slice('-dFirstPage='.length));
  if (a.startsWith('-dLastPage=')) last = Number(a.slice('-dLastPage='.length));
  if (a.startsWith('-sOutputFile=')) outPattern = a.slice('-sOutputFile='.length);
}
const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');
let seq = 1;
for (let p = first; p <= last; p++) {
  const filePath = outPattern.replace('%04d', String(seq).padStart(4, '0'));
  fs.writeFileSync(filePath, png);
  seq++;
}
`;

      // Put all 3 in binAll
      await writeMockExecutable(binAll, 'pdftoppm', mockPdftoppmSrc);
      await writeMockExecutable(binAll, 'python3', mockPythonSrc);
      await writeMockExecutable(binAll, 'gs', mockGsSrc);

      // Put python3 + gs in binPyGs
      await writeMockExecutable(binPyGs, 'python3', mockPythonSrc);
      await writeMockExecutable(binPyGs, 'gs', mockGsSrc);

      // Put gs only in binGsOnly
      await writeMockExecutable(binGsOnly, 'gs', mockGsSrc);

      const nodeDir = path.dirname(process.execPath);
      const envAll = { PATH: `${binAll}${path.delimiter}${nodeDir}`, NODE_OPTIONS: '--max-old-space-size=128' };
      const envPyGs = { PATH: `${binPyGs}${path.delimiter}${nodeDir}`, NODE_OPTIONS: '--max-old-space-size=128' };
      const envGsOnly = { PATH: `${binGsOnly}${path.delimiter}${nodeDir}`, NODE_OPTIONS: '--max-old-space-size=128' };
      const envEmpty = { PATH: binEmpty };

      const detAll = await detectAvailablePdfRenderers(envAll);
      assert.equal(detAll.preferredBackend, 'pdftoppm');
      assert.ok(detAll.pdftoppm);
      assert.equal(detAll.pymupdf, true);
      assert.ok(detAll.gs);

      const detPy = await detectAvailablePdfRenderers(envPyGs);
      assert.equal(detPy.preferredBackend, 'pymupdf');
      assert.equal(detPy.pdftoppm, null);
      assert.equal(detPy.pymupdf, true);
      assert.ok(detPy.gs);

      const detGs = await detectAvailablePdfRenderers(envGsOnly);
      assert.equal(detGs.preferredBackend, 'gs');
      assert.equal(detGs.pdftoppm, null);
      assert.equal(detGs.pymupdf, false);
      assert.ok(detGs.gs);

      const detEmpty = await detectAvailablePdfRenderers(envEmpty);
      assert.equal(detEmpty.preferredBackend, 'pure_js_fallback');
      assert.equal(detEmpty.pdftoppm, null);
      assert.equal(detEmpty.pymupdf, false);
      assert.equal(detEmpty.gs, null);

      // Render via each backend and verify outputs + cleanup
      const r1 = await renderPdfPagesToPng(samplePdf3Pages, {
        env: envAll,
        startPage: 1,
        endPage: 2,
        dpi: 180,
      });
      assert.equal(r1.backend, 'pdftoppm');
      assert.equal(r1.totalPages, 3);
      assert.equal(r1.pages.length, 2);
      assert.equal(r1.tempDir, null); // cleaned up automatically when keepFiles is false
      assert.ok(isValidPngBuffer(r1.pages[0]!.pngBuffer));

      const r2 = await renderPdfPagesToPng(samplePdf3Pages, {
        env: envPyGs,
        startPage: 2,
        endPage: 3,
      });
      assert.equal(r2.backend, 'pymupdf');
      assert.deepEqual(
        r2.pages.map((p) => p.pageNo),
        [2, 3],
      );

      const r3 = await renderPdfPagesToPng(samplePdf3Pages, {
        env: envGsOnly,
        startPage: 2,
        endPage: 3,
      });
      assert.equal(r3.backend, 'gs');
      assert.deepEqual(
        r3.pages.map((p) => p.pageNo),
        [2, 3],
      );

      // Pure-JS fallback with keepFiles: true -> verify file exists until cleanup()
      const r4 = await renderPdfPagesToPng(samplePdf3Pages, {
        env: envEmpty,
        maxPages: 2,
        keepFiles: true,
      });
      assert.equal(r4.backend, 'pure_js_fallback');
      assert.equal(r4.totalPages, 3);
      assert.equal(r4.pages.length, 2);
      assert.ok(r4.tempDir && fsSync.existsSync(r4.tempDir));
      assert.ok(fsSync.existsSync(r4.pages[0]!.pngPath));
      assert.ok(isValidPngBuffer(r4.pages[0]!.pngBuffer));
      await r4.cleanup();
      assert.equal(fsSync.existsSync(r4.tempDir!), false);

      // renderSinglePdfPagePng behavior with and without allowPureJsFallback
      const singleNull = await renderSinglePdfPagePng(samplePdf1Page, 1, { env: envEmpty });
      assert.equal(singleNull, null);

      const singleAllowed = await renderSinglePdfPagePng(samplePdf1Page, 1, {
        env: envEmpty,
        allowPureJsFallback: true,
      });
      assert.ok(singleAllowed);
      assert.equal(singleAllowed.backend, 'pure_js_fallback');
      assert.ok(isValidPngBuffer(singleAllowed.buffer));

      const singleNative = await renderSinglePdfPagePng(samplePdf1Page, 1, { env: envAll });
      assert.ok(singleNative);
      assert.equal(singleNative.backend, 'pdftoppm');
      assert.ok(isValidPngBuffer(singleNative.buffer));

      // Verify NODE_OPTIONS was stripped on every subprocess call
      const auditLines = (await fs.readFile(auditLog, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { tool: string; hasNodeOptions: boolean });
      assert.ok(auditLines.length >= 4);
      for (const entry of auditLines) {
        assert.equal(entry.hasNodeOptions, false, `NODE_OPTIONS leaked to ${entry.tool}`);
      }
    });
  });

  describe('2. visionExtractionContract', () => {
    it('builds strict JSON vision prompt with GFM table, LaTeX, chart transcription, and Page-1 exclusion rules', () => {
      const prompt = buildVisionPageExtractionPrompt({
        filename: 'urban_lighting_2025.pdf',
        pageNumbers: [1, 2],
        totalPages: 12,
      });
      assert.match(prompt, /urban_lighting_2025\.pdf/);
      assert.match(prompt, /Extracted Table Region/);
      assert.match(prompt, /GFM Markdown pipe tables/i);
      assert.match(prompt, /LaTeX/i);
      assert.match(prompt, /axis titles/i);
      assert.match(prompt, /CrossMark/i);
    });

    it('parses fenced JSON, preserves GFM tables, converts HTML tables, rejects table stubs, validates LaTeX vs prose, filters Page-1 logos, and propagates telemetry', () => {
      const rawVisionOutput = [
        'Here is the extracted layout:',
        '```json',
        JSON.stringify({
          pages: [
            {
              pageNo: 1,
              blocks: [
                {
                  type: 'figure',
                  content: 'Elsevier ScienceDirect journal cover thumbnail',
                  figureCaption: 'Elsevier ScienceDirect Journal Cover',
                  bbox: { x: 4, y: 3, w: 15, h: 18 },
                },
                {
                  type: 'figure',
                  content: 'CrossMark Check for updates badge',
                  figureCaption: 'Check for updates',
                  bbox: { x: 84, y: 4, w: 10, h: 8 },
                },
                {
                  type: 'heading',
                  content: '1. Introduction',
                  bbox: { x: 8, y: 28, w: 40, h: 3 },
                },
                {
                  type: 'table',
                  content: 'Extracted Table Region',
                  markdownTable: 'Extracted Table Region',
                  bbox: { x: 8, y: 34, w: 80, h: 12 },
                },
                {
                  type: 'table',
                  content: 'Table 1. Street lighting illuminance measurements',
                  markdownTable:
                    '| Segment | Mean Lux | Detour Rate (%) |\n| --- | --- | --- |\n| Alley A | 1.8 | 68.4 |\n| Main St | 14.2 | 12.1 |',
                  bbox: { x: 8, y: 40, w: 82, h: 18 },
                },
                {
                  type: 'table',
                  content: 'Table 2. HTML fallback table',
                  markdownTable:
                    '<table><tr><th>Model</th><th>F1</th></tr><tr><td>Qwen2.5-VL</td><td>94.2</td></tr></table>',
                  bbox: { x: 8, y: 60, w: 82, h: 12 },
                },
                {
                  type: 'formula',
                  content: 'Safety index equation',
                  latex: '$$S_i = \\frac{\\sum_{j=1}^{n} w_j L_{ij}}{\\sigma_i + \\epsilon}$$',
                  bbox: { x: 18, y: 74, w: 60, h: 6 },
                },
                {
                  type: 'formula',
                  content: 'Participants reported avoiding dimly lit alleys after sunset during winter.',
                  latex: 'Participants reported avoiding dimly lit alleys after sunset during winter.',
                  bbox: { x: 8, y: 82, w: 80, h: 4 },
                },
                {
                  type: 'figure',
                  content:
                    'Figure 1: Scatter plot of illuminance (x-axis: 0–20 lux) vs detour probability (y-axis: 0–100%). Legend: Solid blue = Winter (R^2 = 0.89), Dashed orange = Summer (R^2 = 0.74). Callout at 2.0 lux = 66%.',
                  figureCaption: 'Figure 1. Illuminance vs pedestrian detour probability',
                  bbox: { x: 52, y: 58, w: 40, h: 24 },
                },
              ],
            },
          ],
        }),
        '```',
      ].join('\n');

      const blocks = parseVisionExtractionToBlocks(rawVisionOutput, [1], {
        provenance: 'local_vlm_openai',
        parserMode: 'local_vlm_openai',
        accelerator: 'mlx_vlm',
        elapsedMs: 1234,
        fallbackUsed: false,
        fallbackReason: null,
        attemptedChain: ['local_vlm_openai'],
      });

      // Page-1 Elsevier cover & CrossMark badges MUST be filtered out
      assert.equal(
        blocks.some((b) => /elsevier|crossmark/i.test(b.rawText)),
        false,
      );

      // Stub "Extracted Table Region" MUST be dropped
      assert.equal(
        blocks.some((b) => /extracted table region/i.test(b.rawText)),
        false,
      );

      // Real GFM table + converted HTML table MUST both be preserved
      const tables = blocks.filter((b) => b.kind === 'table');
      assert.equal(tables.length, 2);
      assert.match(tables[0]!.structuredPayload?.markdownTable ?? '', /\| Alley A \| 1\.8 \| 68\.4 \|/);
      assert.match(tables[1]!.structuredPayload?.markdownTable ?? '', /\| Qwen2\.5-VL \| 94\.2 \|/);

      // Valid LaTeX equation MUST remain 'formula'; English prose MUST be downgraded to 'paragraph'
      const formulas = blocks.filter((b) => b.kind === 'formula');
      assert.equal(formulas.length, 1);
      assert.match(formulas[0]!.structuredPayload?.latex ?? '', /\\frac/);

      const downgradedProse = blocks.find((b) =>
        b.rawText.includes('Participants reported avoiding dimly lit alleys'),
      );
      assert.ok(downgradedProse);
      assert.equal(downgradedProse.kind, 'paragraph');
      assert.equal(downgradedProse.structuredPayload?.latex, undefined);

      // High-density Figure 1 transcription preserved with caption & axis details
      const figures = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figures.length, 1);
      assert.match(figures[0]!.rawText, /0–20 lux/);
      assert.match(figures[0]!.rawText, /R\^2 = 0\.89/);
      assert.match(figures[0]!.structuredPayload?.figureCaption ?? '', /Figure 1/);

      // Telemetry metadata propagated on every block
      for (const blk of blocks) {
        assert.equal(blk.structuredPayload?.parserProvenance, 'local_vlm_openai');
        assert.equal(blk.structuredPayload?.parserMode, 'local_vlm_openai');
        assert.equal(blk.structuredPayload?.accelerator, 'mlx_vlm');
        assert.equal(blk.structuredPayload?.elapsedMs, 1234);
        assert.equal(blk.structuredPayload?.fallbackUsed, false);
        assert.deepEqual(blk.structuredPayload?.attemptedChain, ['local_vlm_openai']);
      }
    });
  });

  describe('3. localVlmParser (OpenAI-compatible mlx_vlm / Ollama / LM Studio)', () => {
    it('returns unconfigured immediately with ZERO network requests when FIELDNOTES_LOCAL_VLM_URL is unset or disabled', async () => {
      let fetchCalls = 0;
      const trapFetch = (async () => {
        fetchCalls += 1;
        throw new Error('Network should NOT be called');
      }) as unknown as typeof fetch;

      const s1 = await getLocalVlmStatus({}, trapFetch);
      assert.equal(s1.configured, false);
      assert.equal(s1.healthy, false);
      assert.equal(s1.reachable, false);
      assert.equal(fetchCalls, 0);

      const s2 = await getLocalVlmStatus({ FIELDNOTES_LOCAL_VLM_URL: 'disabled' }, trapFetch);
      assert.equal(s2.configured, false);
      assert.equal(s2.healthy, false);
      assert.equal(fetchCalls, 0);
    });

    it('probes /models, sends OpenAI image_url data URIs with bounded concurrency, never leaks Bearer key, and handles timeouts/errors', async () => {
      const secretKey = 'sk-local-vlm-super-secret-9999';
      let activeConcurrent = 0;
      let peakConcurrent = 0;
      let receivedAuthHeader = '';
      const receivedRequests: Array<{
        model: string;
        imageCount: number;
        firstImagePrefix: string;
      }> = [];
      let serverMode: 'ok' | 'timeout' | 'http500' = 'ok';

      const mockServer = http.createServer((req, res) => {
        receivedAuthHeader = String(req.headers.authorization || '');
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              data: [{ id: 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit' }],
            }),
          );
          return;
        }

        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          if (serverMode === 'timeout') {
            // Delay longer than test timeout
            setTimeout(() => {
              if (!res.writableEnded) {
                res.statusCode = 200;
                res.end('{}');
              }
            }, 3_000).unref();
            return;
          }
          if (serverMode === 'http500') {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'text/plain');
            res.end(`Backend failure echoing ${secretKey}`);
            return;
          }

          activeConcurrent += 1;
          peakConcurrent = Math.max(peakConcurrent, activeConcurrent);
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              model: string;
              messages: Array<{
                role: string;
                content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
              }>;
            };
            const userMsg = body.messages.find((m) => m.role === 'user');
            const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
            const textPart = parts.find((p) => p.type === 'text')?.text ?? '';
            const imageParts = parts.filter((p) => p.type === 'image_url');
            receivedRequests.push({
              model: body.model,
              imageCount: imageParts.length,
              firstImagePrefix: imageParts[0]?.image_url?.url.slice(0, 26) ?? '',
            });

            const pageMatch = /Pages:\s*\[([0-9,\s]+)\]/.exec(textPart);
            const pageNums = pageMatch
              ? pageMatch[1]!.split(',').map((s) => Number(s.trim()))
              : [1];

            setTimeout(() => {
              activeConcurrent -= 1;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json');
              res.end(
                JSON.stringify({
                  choices: [
                    {
                      message: {
                        content: JSON.stringify({
                          pages: pageNums.map((pNo) => ({
                            pageNo: pNo,
                            blocks: [
                              {
                                type: 'text',
                                content: `Extracted page ${pNo} analytical content via Local VLM.`,
                                bbox: { x: 10, y: 20, w: 80, h: 15 },
                              },
                            ],
                          })),
                        }),
                      },
                    },
                  ],
                }),
              );
            }, 40);
          });
          return;
        }

        res.statusCode = 404;
        res.end('Not found');
      });

      await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
      const { port } = mockServer.address() as AddressInfo;
      const vlmUrl = `http://127.0.0.1:${port}/v1`;

      // Prepare mock pdftoppm dir so native rasterizer is active
      const nativeBin = path.join(suiteRoot, 'vlm-native-bin');
      await fs.mkdir(nativeBin, { recursive: true });
      await writeMockExecutable(
        nativeBin,
        'pdftoppm',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const start = Number(args[args.indexOf('-f') + 1]);
const end = Number(args[args.indexOf('-l') + 1]);
const prefix = args[args.length - 1];
const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');
for (let p = start; p <= end; p++) fs.writeFileSync(prefix + '-' + p + '.png', png);
`,
      );
      const nodeDir = path.dirname(process.execPath);

      try {
        const baseEnv: Record<string, string> = {
          PATH: `${nativeBin}${path.delimiter}${nodeDir}`,
          FIELDNOTES_LOCAL_VLM_URL: vlmUrl,
          FIELDNOTES_LOCAL_VLM_API_KEY: secretKey,
          FIELDNOTES_VISION_CONCURRENCY: '2',
          FIELDNOTES_VISION_BATCH_PAGES: '1',
        };

        // 1. Health check
        const status = await getLocalVlmStatus(baseEnv);
        assert.equal(status.configured, true);
        assert.equal(status.healthy, true);
        assert.equal(status.reachable, true);
        assert.equal(status.model, 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit');
        assert.equal(receivedAuthHeader, `Bearer ${secretKey}`);
        assert.equal(status.statusText.includes(secretKey), false);

        // 2. Reject pure_js_fallback when native rasterizer absent unless allowPureJsFallback
        const noNative = await parsePdfWithLocalVlm(
          { buffer: samplePdf1Page, filename: 'paper.pdf', title: 'paper' },
          undefined,
          { env: { ...baseEnv, PATH: path.join(suiteRoot, 'render-empty') } },
        );
        assert.equal(noNative.ok, false);
        if (!noNative.ok) {
          assert.match(noNative.reason, /No native PDF rasterizer/i);
        }

        // 3. Full 3-page concurrent extraction
        const parsed = await parsePdfWithLocalVlm(
          { buffer: samplePdf3Pages, filename: 'paper.pdf', title: 'paper' },
          undefined,
          { env: baseEnv },
        );
        assert.equal(parsed.ok, true);
        if (parsed.ok) {
          assert.equal(parsed.provenance, 'local_vlm_openai');
          assert.equal(parsed.numPages, 3);
          assert.equal(parsed.blocks.length, 3);
          assert.deepEqual(
            parsed.blocks.map((b) => b.pageNo),
            [1, 2, 3],
          );
        }
        assert.equal(receivedRequests.length, 3);
        assert.ok(peakConcurrent <= 2, `Expected peak concurrency <= 2, got ${peakConcurrent}`);
        for (const reqInfo of receivedRequests) {
          assert.equal(reqInfo.imageCount, 1);
          assert.equal(reqInfo.firstImagePrefix, 'data:image/png;base64,iVBO');
        }

        // 4. HTTP 500 error redacts API key
        serverMode = 'http500';
        const errRes = await parsePdfWithLocalVlm(
          { buffer: samplePdf1Page, filename: 'paper.pdf', title: 'paper' },
          undefined,
          { env: baseEnv },
        );
        assert.equal(errRes.ok, false);
        if (!errRes.ok) {
          assert.equal(errRes.reason.includes(secretKey), false, 'API key must never leak in error reason');
          assert.match(errRes.reason, /HTTP 500/);
        }

        // 5. Timeout graceful failure
        serverMode = 'timeout';
        const timeoutRes = await parsePdfWithLocalVlm(
          { buffer: samplePdf1Page, filename: 'paper.pdf', title: 'paper' },
          undefined,
          { env: { ...baseEnv, FIELDNOTES_VISION_TIMEOUT_MS: '180' } },
        );
        assert.equal(timeoutRes.ok, false);
        if (!timeoutRes.ok) {
          assert.match(timeoutRes.reason, /timed out/i);
        }
      } finally {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    });
  });

  describe('4. hostCliVisionParser & Provider Vision Extensions (agy, codex, gemini, pi, claude)', () => {
    let mockCliBin = '';
    let mockHome = '';
    let cliAuditFile = '';

    before(async () => {
      mockCliBin = path.join(suiteRoot, 'cli-vision-bin');
      mockHome = path.join(suiteRoot, 'cli-vision-home');
      cliAuditFile = path.join(suiteRoot, 'cli-vision-audit.jsonl');
      await fs.mkdir(mockCliBin, { recursive: true, mode: 0o700 });
      await fs.mkdir(mockHome, { recursive: true, mode: 0o700 });

      // Unreadable OAuth canary traps
      for (const rel of [
        path.join('.codex', 'auth.json'),
        path.join('.gemini', 'oauth_creds.json'),
        '.claude.json',
        path.join('.pi', 'agent', 'auth.json'),
      ]) {
        const full = path.join(mockHome, rel);
        await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
        await fs.writeFile(full, '{"token":"FORBIDDEN_CANARY"}', { mode: 0o000 });
      }

      // Mock pdftoppm
      await writeMockExecutable(
        mockCliBin,
        'pdftoppm',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const start = Number(args[args.indexOf('-f') + 1]);
const end = Number(args[args.indexOf('-l') + 1]);
const prefix = args[args.length - 1];
const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');
for (let p = start; p <= end; p++) fs.writeFileSync(prefix + '-' + p + '.png', png);
`,
      );

      // 1. Mock agy (ACP with promptCapabilities.image, model/thought_level negotiation, and image blocks)
      await writeMockExecutable(
        mockCliBin,
        'agy',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 2.2.0-vision-mock'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.log('Usage: agy acp [--login]'); process.exit(0); }
if (args[0] === 'acp') {
  const seen = { bin: 'agy', setModel: null, setThought: null, promptImageBlocks: 0, hasNodeOptions: 'NODE_OPTIONS' in process.env };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        const imageCap = process.env.MOCK_AGY_NO_IMAGE === '1' ? false : true;
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: imageCap } } },
        }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'agy-vis-1',
            models: {
              currentModelId: 'gemini-3.5-pro-high',
              availableModels: [
                { modelId: 'gemini-3.5-pro-high' },
                { modelId: 'gemini-3.5-flash-low' },
              ],
            },
            configOptions: [
              { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
            ],
          },
        }) + '\\n');
      } else if (msg.method === 'session/set_model') {
        seen.setModel = msg.params.modelId;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      } else if (msg.method === 'session/set_config_option') {
        seen.setThought = msg.params.value;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      } else if (msg.method === 'session/prompt') {
        const promptBlocks = Array.isArray(msg.params.prompt) ? msg.params.prompt : [];
        const imgs = promptBlocks.filter((b) => b.type === 'image' && b.mimeType === 'image/png' && typeof b.data === 'string' && b.data.length > 10);
        seen.promptImageBlocks = imgs.length;
        fs.appendFileSync(${JSON.stringify(cliAuditFile)}, JSON.stringify(seen) + '\\n');
        if (process.env.MOCK_AGY_HANG === '1') return;
        const textBlock = promptBlocks.find((b) => b.type === 'text')?.text || '';
        const pm = /Pages:\\s*\\[([0-9,\\s]+)\\]/.exec(textBlock);
        const pageNums = pm ? pm[1].split(',').map((x) => Number(x.trim())) : [1];
        const payload = process.env.MOCK_AGY_BAD_JSON === '1'
          ? 'NOT VALID JSON OUTPUT'
          : JSON.stringify({
              pages: pageNums.map((p) => ({
                pageNo: p,
                blocks: [{ type: 'text', content: 'AGY vision page ' + p, bbox: { x: 10, y: 20, w: 70, h: 10 } }],
              })),
            });
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { text: payload, stopReason: 'end_turn' } }) + '\\n');
      }
    }
  });
  return;
}
process.exit(0);
`,
      );

      // 2. Mock codex (verifies -i <file> -c model_reasoning_effort="low" --output-last-message <out> --skip-git-repo-check -)
      await writeMockExecutable(
        mockCliBin,
        'codex',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT Pro');
  process.exit(0);
}
if (args[0] === 'exec') {
  const imagePaths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-i' && args[i + 1]) imagePaths.push(args[i + 1]);
  }
  const imagesExisted = imagePaths.map((p) => fs.existsSync(p));
  const outIdx = args.indexOf('--output-last-message');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  fs.appendFileSync(${JSON.stringify(cliAuditFile)}, JSON.stringify({
    bin: 'codex',
    args,
    imagePaths,
    imagesExisted,
    hasNodeOptions: 'NODE_OPTIONS' in process.env,
  }) + '\\n');
  if (process.env.MOCK_CODEX_HANG === '1') {
    setInterval(() => {}, 1000);
    return;
  }
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { prompt += c; });
  process.stdin.on('end', () => {
    const pm = /Pages:\\s*\\[([0-9,\\s]+)\\]/.exec(prompt);
    const pageNums = pm ? pm[1].split(',').map((x) => Number(x.trim())) : [1];
    const payload = JSON.stringify({
      pages: pageNums.map((p) => ({
        pageNo: p,
        blocks: [{ type: 'table', content: 'Table 1', markdownTable: '| Metric | Value |\\n| --- | --- |\\n| Lux | 12.4 |', bbox: { x: 10, y: 30, w: 80, h: 20 } }],
      })),
    });
    if (outPath) fs.writeFileSync(outPath, payload, 'utf8');
    console.log(payload);
    process.exit(0);
  });
  return;
}
process.exit(1);
`,
      );

      // 3. Mock dsh (--version, --help, --profile headless -) with ~/.dsh session marker
      await fs.mkdir(path.join(mockHome, '.dsh'), { recursive: true });
      await fs.writeFile(path.join(mockHome, '.dsh', '.credentials.yaml'), 'session: ok\n', 'utf8');
      await writeMockExecutable(
        mockCliBin,
        'dsh',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('dsh 0.2.1-rc.2-mock'); process.exit(0); }
if (args[0] === '--help') { console.log('Usage: dsh --profile acp | dsh --profile headless [--json] [task...]'); process.exit(0); }
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(cliAuditFile)}, JSON.stringify({
    bin: 'dsh',
    args,
    hasNodeOptions: 'NODE_OPTIONS' in process.env,
  }) + '\\n');
  const payload = JSON.stringify({
    pages: [{ pageNo: 1, blocks: [{ type: 'formula', content: 'Equation', latex: '$$E = mc^2$$', bbox: { x: 20, y: 40, w: 40, h: 8 } }] }],
  });
  console.log(payload);
  process.exit(0);
});
`,
      );

      // 4. Mock pi (-p --no-session --no-tools @<image_path> <prompt>)
      await writeMockExecutable(
        mockCliBin,
        'pi',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('pi 1.0.0-mock'); process.exit(0); }
if (args[0] === '--help') { console.log('Usage: pi -p'); process.exit(0); }
const atPaths = args.filter((a) => a.startsWith('@')).map((a) => a.slice(1));
const existed = atPaths.map((p) => fs.existsSync(p));
fs.appendFileSync(${JSON.stringify(cliAuditFile)}, JSON.stringify({
  bin: 'pi',
  args: args.slice(0, -1),
  atPaths,
  existed,
  hasNodeOptions: 'NODE_OPTIONS' in process.env,
}) + '\\n');
console.log(JSON.stringify({
  pages: [{ pageNo: 1, blocks: [{ type: 'text', content: 'Pi CLI vision output', bbox: { x: 10, y: 15, w: 80, h: 12 } }] }],
}));
process.exit(0);
`,
      );

      // 5. Mock claude
      await writeMockExecutable(
        mockCliBin,
        'claude',
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('claude 1.2.0-mock'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude_oauth' })); process.exit(0); }
let stdinText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinText += c; });
process.stdin.on('end', () => {
  const pathMatch = /1\\.\\s+(\\/[^\\n]+\\.png)/.exec(stdinText);
  const imgPath = pathMatch ? pathMatch[1] : null;
  fs.appendFileSync(${JSON.stringify(cliAuditFile)}, JSON.stringify({
    bin: 'claude',
    args,
    imgPath,
    existed: imgPath ? fs.existsSync(imgPath) : false,
    hasNodeOptions: 'NODE_OPTIONS' in process.env,
  }) + '\\n');
  console.log(JSON.stringify({
    pages: [{ pageNo: 1, blocks: [{ type: 'text', content: 'Claude CLI vision output', bbox: { x: 10, y: 15, w: 80, h: 12 } }] }],
  }));
  process.exit(0);
});
`,
      );
    });

    function buildEnv(extra: Record<string, string> = {}): Record<string, string> {
      const nodeDir = path.dirname(process.execPath);
      return {
        PATH: `${mockCliBin}${path.delimiter}${nodeDir}`,
        HOME: mockHome,
        NODE_OPTIONS: '--max-old-space-size=256',
        ...extra,
      };
    }

    async function readAuditEntries(): Promise<Array<Record<string, unknown>>> {
      try {
        const text = await fs.readFile(cliAuditFile, 'utf8');
        return text
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      } catch {
        return [];
      }
    }

    it('detects all 5 vision CLI harnesses with correct protocol tags and status priority', async () => {
      const harnesses = await detectVisionCliHarnesses({ env: buildEnv() });
      assert.deepEqual(
        harnesses.map((h) => [h.id, h.protocol, h.ready]),
        [
          ['agy', 'acp_image', true],
          ['codex', 'codex_exec_image', true],
          ['pi', 'pi_at_file', true],
          ['claude', 'claude_cli', true],
          ['dsh', 'dsh_headless', true],
        ],
      );

      const defaultStatus = await getHostCliVisionStatus(buildEnv());
      assert.equal(defaultStatus.ready, true);
      assert.equal(defaultStatus.selectedHarness, 'agy');
      assert.equal(defaultStatus.selectedProtocol, 'acp_image');
      assert.equal(defaultStatus.defaultBatchPages, 1);
      assert.equal(defaultStatus.defaultConcurrency, 3);

      const pinnedStatus = await getHostCliVisionStatus(
        buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'codex' }),
      );
      assert.equal(pinnedStatus.ready, true);
      assert.equal(pinnedStatus.selectedHarness, 'codex');
      assert.equal(pinnedStatus.pinnedHarness, 'codex');
      assert.equal(pinnedStatus.defaultBatchPages, 1);
      assert.equal(pinnedStatus.defaultConcurrency, 2);

      const disabledStatus = await getHostCliVisionStatus(
        buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'disabled' }),
      );
      assert.equal(disabledStatus.ready, false);
      assert.equal(disabledStatus.disabled, true);
    });

    it('defaults agy to p1/c3 (batchPages=1, concurrency=3) while allowing env and option overrides', async () => {
      assert.equal(defaultBatchSizeForHarness('agy'), 1);
      assert.equal(defaultConcurrencyForHarness('agy'), 3);
      assert.equal(defaultBatchSizeForHarness('dsh'), 1);
      assert.equal(defaultConcurrencyForHarness('dsh'), 2);
      assert.equal(defaultBatchSizeForHarness('codex'), 1);
      assert.equal(defaultConcurrencyForHarness('codex'), 2);
      assert.equal(defaultBatchSizeForHarness('pi'), 1);
      assert.equal(defaultConcurrencyForHarness('pi'), 2);
      assert.equal(defaultBatchSizeForHarness('claude'), 1);
      assert.equal(defaultConcurrencyForHarness('claude'), 2);

      const overriddenStatus = await getHostCliVisionStatus(
        buildEnv({
          FIELDNOTES_VISION_CLI_HARNESS: 'agy',
          FIELDNOTES_VISION_BATCH_PAGES: '2',
          FIELDNOTES_VISION_CONCURRENCY: '4',
        }),
      );
      assert.equal(overriddenStatus.defaultBatchPages, 2);
      assert.equal(overriddenStatus.defaultConcurrency, 4);

      // Verify FIELDNOTES_VISION_BATCH_PAGES=2 overrides agy p1 default on a 3-page PDF -> 2 batches ([1, 2])
      const beforeCount = (await readAuditEntries()).length;
      const overrideRes = await parsePdfWithHostCliVision(
        { buffer: samplePdf3Pages, filename: 'override.pdf', title: 'override' },
        undefined,
        {
          env: buildEnv({
            FIELDNOTES_VISION_CLI_HARNESS: 'agy',
            FIELDNOTES_VISION_BATCH_PAGES: '2',
            FIELDNOTES_VISION_CONCURRENCY: '1',
          }),
        },
      );
      assert.equal(overrideRes.ok, true);
      const overrideEntries = (await readAuditEntries())
        .slice(beforeCount)
        .filter((e) => e.bin === 'agy');
      assert.equal(overrideEntries.length, 2);
      assert.deepEqual(
        overrideEntries.map((e) => Number(e.promptImageBlocks)).sort((a, b) => a - b),
        [1, 2],
      );
    });

    it('runs agy ACP vision with image blocks, fast model/thought_level negotiation, and promptCapabilities.image guardrail', async () => {
      const beforeCount = (await readAuditEntries()).length;
      const res = await parsePdfWithHostCliVision(
        { buffer: samplePdf3Pages, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'agy' }) },
      );

      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.harnessId, 'agy');
        assert.equal(res.protocol, 'acp_image');
        assert.equal(res.provenance, 'host_cli_vision');
        assert.equal(res.blocks.length, 3);
        assert.equal(res.blocks[0]!.rawText, 'AGY vision page 1');
      }

      const entries = (await readAuditEntries()).slice(beforeCount);
      const agyEntries = entries.filter((e) => e.bin === 'agy');
      assert.equal(agyEntries.length, 3); // 3 pages with agy default p1/c3 -> 3 single-page turns ([1], [2], [3])
      assert.deepEqual(
        agyEntries.map((e) => Number(e.promptImageBlocks)).sort((a, b) => a - b),
        [1, 1, 1],
      );
      for (const entry of agyEntries) {
        assert.equal(entry.setModel, 'gemini-3.5-flash-low');
        assert.equal(entry.setThought, 'low');
        assert.equal(entry.hasNodeOptions, false);
      }

      // When promptCapabilities.image is explicitly false -> fails cleanly
      const noImgRes = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'agy', MOCK_AGY_NO_IMAGE: '1' }) },
      );
      assert.equal(noImgRes.ok, false);
      if (!noImgRes.ok) {
        assert.match(noImgRes.reason, /promptCapabilities\.image/i);
      }
    });

    it('runs codex exec -i <file> -c model_reasoning_effort="low" and cleans up temp PNG files on success and timeout', async () => {
      const beforeCount = (await readAuditEntries()).length;
      const res = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'codex' }) },
      );

      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.harnessId, 'codex');
        assert.equal(res.protocol, 'codex_exec_image');
        assert.equal(res.blocks[0]!.kind, 'table');
        assert.match(res.blocks[0]!.structuredPayload?.markdownTable ?? '', /\| Lux \| 12\.4 \|/);
      }

      const codexEntry = (await readAuditEntries())
        .slice(beforeCount)
        .find((e) => e.bin === 'codex') as
        | { args: string[]; imagePaths: string[]; imagesExisted: boolean[]; hasNodeOptions: boolean }
        | undefined;
      assert.ok(codexEntry);
      assert.equal(codexEntry.hasNodeOptions, false);
      assert.ok(codexEntry.args.includes('-i'));
      assert.ok(codexEntry.args.includes('--output-last-message'));
      assert.ok(codexEntry.args.includes('--skip-git-repo-check'));
      assert.ok(codexEntry.args.includes('model_reasoning_effort="low"'));
      assert.deepEqual(codexEntry.imagesExisted, [true]);

      // Temp PNG file AND its temp directory MUST be deleted in finally!
      for (const p of codexEntry.imagePaths) {
        assert.equal(fsSync.existsSync(p), false, `Temp PNG was not cleaned up: ${p}`);
        assert.equal(
          fsSync.existsSync(path.dirname(p)),
          false,
          `Temp render dir was not cleaned up: ${path.dirname(p)}`,
        );
      }

      // Verify cleanup on timeout too!
      const beforeTimeoutCount = (await readAuditEntries()).length;
      const timeoutRes = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        {
          env: buildEnv({
            FIELDNOTES_VISION_CLI_HARNESS: 'codex',
            MOCK_CODEX_HANG: '1',
            FIELDNOTES_VISION_TIMEOUT_MS: '250',
          }),
        },
      );
      assert.equal(timeoutRes.ok, false);
      if (!timeoutRes.ok) {
        assert.match(timeoutRes.reason, /timed out/i);
      }
      const timeoutEntry = (await readAuditEntries())
        .slice(beforeTimeoutCount)
        .find((e) => e.bin === 'codex') as { imagePaths: string[] } | undefined;
      if (timeoutEntry) {
        for (const p of timeoutEntry.imagePaths) {
          assert.equal(fsSync.existsSync(p), false, 'Temp PNG leaked on timeout');
        }
      }
    });

    it('runs dsh --profile headless vision cleanly and confirms gemini is removed from host_cli_vision', async () => {
      const detected = await detectVisionCliHarnesses({ env: buildEnv() });
      assert.equal(
        detected.some((h) => (h.id as string) === 'gemini'),
        false,
        'gemini must be completely removed from host_cli_vision harnesses',
      );
      assert.equal(
        detected.some((h) => h.id === 'dsh' && h.ready),
        true,
        'dsh must be detected as ready when ~/.dsh marker is present',
      );

      const beforeCount = (await readAuditEntries()).length;
      const res = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'dsh' }) },
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.harnessId, 'dsh');
        assert.equal(res.protocol, 'dsh_headless');
        assert.equal(res.blocks[0]!.kind, 'formula');
        assert.equal(res.blocks[0]!.structuredPayload?.latex, '$$E = mc^2$$');
      }

      const dshEntry = (await readAuditEntries())
        .slice(beforeCount)
        .find((e) => e.bin === 'dsh');
      assert.ok(dshEntry);
      assert.equal(dshEntry.hasNodeOptions, false);

      // Legacy FIELDNOTES_VISION_CLI_HARNESS=gemini must NOT resolve to gemini
      const legacyStatus = await getHostCliVisionStatus(
        buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'gemini' }),
      );
      assert.notEqual(legacyStatus.selectedHarness as string, 'gemini');
    });

    it('runs pi -p --no-session --no-tools @<image_path> and claude CLI vision, cleaning up all temp PNGs', async () => {
      const beforePi = (await readAuditEntries()).length;
      const piRes = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'pi' }) },
      );
      assert.equal(piRes.ok, true);
      if (piRes.ok) {
        assert.equal(piRes.harnessId, 'pi');
        assert.equal(piRes.protocol, 'pi_at_file');
        assert.equal(piRes.blocks[0]!.rawText, 'Pi CLI vision output');
      }

      const piEntry = (await readAuditEntries())
        .slice(beforePi)
        .find((e) => e.bin === 'pi') as
        | { args: string[]; atPaths: string[]; existed: boolean[]; hasNodeOptions: boolean }
        | undefined;
      assert.ok(piEntry);
      assert.equal(piEntry.hasNodeOptions, false);
      assert.deepEqual(piEntry.args.slice(0, 3), ['-p', '--no-session', '--no-tools']);
      assert.deepEqual(piEntry.existed, [true]);
      for (const p of piEntry.atPaths) {
        assert.equal(fsSync.existsSync(p), false, `Pi temp PNG leaked: ${p}`);
      }

      const beforeClaude = (await readAuditEntries()).length;
      const claudeRes = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'claude' }) },
      );
      assert.equal(claudeRes.ok, true);
      if (claudeRes.ok) {
        assert.equal(claudeRes.harnessId, 'claude');
        assert.equal(claudeRes.protocol, 'claude_cli');
        assert.equal(claudeRes.blocks[0]!.rawText, 'Claude CLI vision output');
      }

      const claudeEntry = (await readAuditEntries())
        .slice(beforeClaude)
        .find((e) => e.bin === 'claude') as
        | { args: string[]; imgPath: string | null; existed: boolean; hasNodeOptions: boolean }
        | undefined;
      assert.ok(claudeEntry);
      assert.equal(claudeEntry.hasNodeOptions, false);
      assert.deepEqual(claudeEntry.args, ['-p', '--output-format', 'text']);
      assert.equal(claudeEntry.existed, true);
      assert.ok(claudeEntry.imgPath);
      assert.equal(fsSync.existsSync(claudeEntry.imgPath!), false, 'Claude temp PNG leaked');
    });

    it('returns graceful { ok: false } on unparseable JSON and preserves existing text-only generateStructured guardrails', async () => {
      const badJsonRes = await parsePdfWithHostCliVision(
        { buffer: samplePdf1Page, filename: 'study.pdf', title: 'study' },
        undefined,
        { env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'agy', MOCK_AGY_BAD_JSON: '1' }) },
      );
      assert.equal(badJsonRes.ok, false);
      if (!badJsonRes.ok) {
        assert.equal(badJsonRes.harnessId, 'agy');
        assert.match(badJsonRes.reason, /unparseable|empty/i);
      }

      // Compatibility invariant checks: eligible slots and text-only generateStructured guardrails unchanged
      assert.deepEqual(ANTIGRAVITY_ELIGIBLE_SLOTS, ['fast_extract', 'deep_reasoning']);
      assert.deepEqual(CODEX_ELIGIBLE_SLOTS, ['fast_extract', 'deep_reasoning']);
      assert.deepEqual(CLI_ELIGIBLE_SLOTS, ['fast_extract', 'deep_reasoning']);

      const dummySchema = z.object({ ok: z.boolean() });
      const attachmentInput = {
        slot: 'fast_extract' as const,
        schemaName: 'test',
        outputSchema: dummySchema,
        systemInstruction: 'sys',
        userPrompt: 'usr',
        attachments: [{ mimeType: 'image/png', buffer: Buffer.from(TINY_PNG_BASE64, 'base64') }],
      };

      const agyAdapter = new AntigravityAcpProviderAdapter({ env: buildEnv() });
      await assert.rejects(
        () => agyAdapter.generateStructured('default', attachmentInput),
        /only supports text prompts/i,
      );

      const codexAdapter = new CodexCliProviderAdapter({ env: buildEnv() });
      await assert.rejects(
        () => codexAdapter.generateStructured('default', attachmentInput),
        /only supports text prompts/i,
      );

      const genericAdapter = new GenericCliHarnessAdapter('pi', { env: buildEnv() });
      await assert.rejects(
        () => genericAdapter.generateStructured('default', attachmentInput),
        /only supports text prompts/i,
      );
    });

    describe('hq#18: Sidekick active-CLI soft preference (preferredHarnessId)', () => {
      it('(a) selects codex via preferredHarnessId when agy & codex are both ready (status + parse, codex_exec_image, concurrency 2)', async () => {
        const preferredStatus = await getHostCliVisionStatus(
          buildEnv(),
          undefined,
          'codex',
        );
        assert.equal(preferredStatus.ready, true);
        assert.equal(preferredStatus.selectedHarness, 'codex');
        assert.equal(preferredStatus.selectedProtocol, 'codex_exec_image');
        assert.equal(preferredStatus.defaultBatchPages, 1);
        assert.equal(preferredStatus.defaultConcurrency, 2);
        assert.match(preferredStatus.statusText, /codex/);

        const beforeCount = (await readAuditEntries()).length;
        const res = await parsePdfWithHostCliVision(
          { buffer: samplePdf1Page, filename: 'pref.pdf', title: 'pref' },
          undefined,
          { env: buildEnv(), preferredHarnessId: 'codex' },
        );
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.harnessId, 'codex');
          assert.equal(res.protocol, 'codex_exec_image');
          assert.equal(res.provenance, 'host_cli_vision');
        }
        const fresh = (await readAuditEntries()).slice(beforeCount);
        assert.equal(fresh.filter((e) => e.bin === 'codex').length, 1);
        assert.equal(
          fresh.filter((e) => e.bin === 'agy').length,
          0,
          'agy must NOT be spawned when preferredHarnessId=codex',
        );
      });

      it('(b) FIELDNOTES_VISION_CLI_HARNESS hard pin still overrides preferredHarnessId; disabled value still disables', async () => {
        const overridden = await getHostCliVisionStatus(
          buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'agy' }),
          undefined,
          'codex',
        );
        assert.equal(overridden.ready, true);
        assert.equal(overridden.selectedHarness, 'agy');
        assert.equal(overridden.pinnedHarness, 'agy');
        assert.equal(overridden.defaultConcurrency, 3);

        // Parse-level: env pin beats the soft Sidekick preference
        const beforeCount = (await readAuditEntries()).length;
        const pinRes = await parsePdfWithHostCliVision(
          { buffer: samplePdf1Page, filename: 'pin.pdf', title: 'pin' },
          undefined,
          {
            env: buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'agy' }),
            preferredHarnessId: 'codex',
          },
        );
        assert.equal(pinRes.ok, true);
        if (pinRes.ok) assert.equal(pinRes.harnessId, 'agy');
        const fresh = (await readAuditEntries()).slice(beforeCount);
        assert.equal(fresh.filter((e) => e.bin === 'agy').length, 1);
        assert.equal(fresh.filter((e) => e.bin === 'codex').length, 0);

        const disabled = await getHostCliVisionStatus(
          buildEnv({ FIELDNOTES_VISION_CLI_HARNESS: 'disabled' }),
          undefined,
          'codex',
        );
        assert.equal(disabled.disabled, true);
        assert.equal(disabled.ready, false);
        assert.equal(disabled.selectedHarness, null);
        assert.equal(disabled.defaultConcurrency, undefined);
      });

      it('(c) not-ready / null / invalid preferredHarnessId falls back smoothly (claude missing -> priority; null -> FIELDNOTES_CLI_HARNESS -> priority)', async () => {
        // Restricted PATH without claude: preferred 'claude' is not ready.
        const noClaudeBin = path.join(suiteRoot, 'cli-vision-bin-noclaude');
        await fs.mkdir(noClaudeBin, { recursive: true, mode: 0o700 });
        for (const name of await fs.readdir(mockCliBin)) {
          if (name === 'claude') continue;
          const dest = path.join(noClaudeBin, name);
          await fs.copyFile(path.join(mockCliBin, name), dest);
          await fs.chmod(dest, 0o755);
        }
        const nodeDir = path.dirname(process.execPath);
        const noClaudeEnv: Record<string, string> = {
          PATH: `${noClaudeBin}${path.delimiter}${nodeDir}`,
          HOME: mockHome,
          NODE_OPTIONS: '--max-old-space-size=256',
        };

        const claudeMissing = await detectVisionCliHarnesses({ env: noClaudeEnv });
        assert.equal(
          claudeMissing.find((h) => h.id === 'claude')?.ready ?? false,
          false,
        );

        const fallbackStatus = await getHostCliVisionStatus(
          noClaudeEnv,
          undefined,
          'claude',
        );
        assert.equal(fallbackStatus.ready, true);
        assert.equal(
          fallbackStatus.selectedHarness,
          'agy',
          'must smoothly fall back to VISION_CLI_HARNESS_PRIORITY (agy first)',
        );
        assert.equal(fallbackStatus.pinnedHarness, null);

        // preferred=null -> FIELDNOTES_CLI_HARNESS soft pin applies
        const generalPref = await getHostCliVisionStatus(
          buildEnv({ FIELDNOTES_CLI_HARNESS: 'codex' }),
          undefined,
          null,
        );
        assert.equal(generalPref.selectedHarness, 'codex');

        // preferred=null + no env pin -> static priority fallback (agy)
        const nonePref = await getHostCliVisionStatus(buildEnv(), undefined, null);
        assert.equal(nonePref.selectedHarness, 'agy');

        // Invalid (non-harness) preferred id is ignored smoothly
        const invalidPref = await getHostCliVisionStatus(
          buildEnv(),
          undefined,
          'gemini' as unknown as CliHarnessId,
        );
        assert.equal(invalidPref.selectedHarness, 'agy');

        // Parse level: smooth fallback also works end-to-end
        const beforeCount = (await readAuditEntries()).length;
        const res = await parsePdfWithHostCliVision(
          { buffer: samplePdf1Page, filename: 'fb.pdf', title: 'fb' },
          undefined,
          { env: noClaudeEnv, preferredHarnessId: 'claude' },
        );
        assert.equal(res.ok, true);
        if (res.ok) assert.equal(res.harnessId, 'agy');
        const fresh = (await readAuditEntries()).slice(beforeCount);
        assert.equal(fresh.filter((e) => e.bin === 'claude').length, 0);
        assert.equal(fresh.filter((e) => e.bin === 'agy').length, 1);
      });
    });
  });
});
