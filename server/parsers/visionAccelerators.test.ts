import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import express from 'express';
import { z } from 'zod';
import type {
  CliHarnessId,
  CliHarnessStatus,
  ModelOnboardingStatus,
  ParserServiceStatus,
} from '../../src/domain/apiTypes';
import { createApp } from '../app';
import { createDatabase } from '../db/client';
import {
  ANTIGRAVITY_ELIGIBLE_SLOTS,
  AntigravityAcpProviderAdapter,
} from '../providers/antigravityAcpProvider';
import {
  CLI_ELIGIBLE_SLOTS,
  GenericCliHarnessAdapter,
  detectAllCliHarnesses,
  detectVisionCliHarnesses,
  visionHarnessesFromStatuses,
} from '../providers/cliHarnessRegistry';
import {
  CODEX_ELIGIBLE_SLOTS,
  CodexCliProviderAdapter,
} from '../providers/codexCliProvider';
import { createModelRouter } from '../providers/modelRouter';
import { createModelsRouter } from '../routes/models';
import { createMultimodalSlicerSkill } from '../skills/multimodal-slicer/handler';
import { createSkillRegistry, withAppModalityParser } from '../skills/registry';
import type { ModelRouterInterface } from '../skills/types';
import {
  deriveHostCliVisionStatus,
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
  PPStructureV3DocumentParser,
  type ModalityParseInput,
  type ModalityParserAdapter,
} from './modalityParser';
import {
  getUnifiedParserServiceStatus,
  invalidateHostCliVisionStatusCache,
} from './ppStructureV3Parser';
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
    // A PATH directory holding ONLY `node` (a symlink), so the node-shebang CLI mocks run
    // but no host CLI that happens to sit beside the real node binary can be detected.
    let nodeOnlyBin = '';
    // Explicit non-existent binaries: a CLI under test is "not installed" without ever
    // consulting (or executing) real host CLIs that the enriched PATH could expose.
    const MISSING_CLI = (name: string) => path.join(os.tmpdir(), 'fn-missing-cli', name);

    before(async () => {
      mockCliBin = path.join(suiteRoot, 'cli-vision-bin');
      mockHome = path.join(suiteRoot, 'cli-vision-home');
      cliAuditFile = path.join(suiteRoot, 'cli-vision-audit.jsonl');
      nodeOnlyBin = path.join(suiteRoot, 'node-only-bin');
      await fs.mkdir(nodeOnlyBin, { recursive: true, mode: 0o700 });
      await fs.symlink(process.execPath, path.join(nodeOnlyBin, 'node'));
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
      return {
        PATH: `${mockCliBin}${path.delimiter}${nodeOnlyBin}`,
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
        const noClaudeEnv: Record<string, string> = {
          PATH: `${noClaudeBin}${path.delimiter}${nodeOnlyBin}`,
          HOME: mockHome,
          NODE_OPTIONS: '--max-old-space-size=256',
        };

        const noClaudeOpts = { claudePath: MISSING_CLI('claude') };
        const claudeMissing = await detectVisionCliHarnesses({
          env: noClaudeEnv,
          ...noClaudeOpts,
        });
        assert.equal(
          claudeMissing.find((h) => h.id === 'claude')?.ready ?? false,
          false,
        );

        const fallbackStatus = await getHostCliVisionStatus(
          noClaudeEnv,
          noClaudeOpts,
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
          { env: noClaudeEnv, harnessOptions: noClaudeOpts, preferredHarnessId: 'claude' },
        );
        assert.equal(res.ok, true);
        if (res.ok) assert.equal(res.harnessId, 'agy');
        const fresh = (await readAuditEntries()).slice(beforeCount);
        assert.equal(fresh.filter((e) => e.bin === 'claude').length, 0);
        assert.equal(fresh.filter((e) => e.bin === 'agy').length, 1);
      });

      it('(d) per-preference selection is derived from ONE raw probe; invalidation and same-round harness lists beat stale cache; stale in-flight probes never publish', async () => {
        const dir = path.join(suiteRoot, 'hq18-d-bin');
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.copyFile(path.join(mockCliBin, 'pdftoppm'), path.join(dir, 'pdftoppm'));
        await fs.chmod(path.join(dir, 'pdftoppm'), 0o755);
        const codexOff = path.join(dir, 'codex.off');
        const agySlow = path.join(dir, 'agy.slow');
        await writeMockExecutable(
          dir,
          'codex',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(codexOff)}) && process.argv[2] === 'login') {
  console.error('Not logged in');
  process.exit(1);
}
require(${JSON.stringify(path.join(mockCliBin, 'codex'))});
`,
        );
        await writeMockExecutable(
          dir,
          'agy',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(agySlow)}) && process.argv[2] === '--version') {
  setTimeout(() => require(${JSON.stringify(path.join(mockCliBin, 'agy'))}), 700);
} else {
  require(${JSON.stringify(path.join(mockCliBin, 'agy'))});
}
`,
        );
        const env: Record<string, string> = {
          PATH: `${dir}${path.delimiter}${nodeOnlyBin}`,
          HOME: mockHome,
          FIELDNOTES_PARSER_ACCELERATOR: 'auto',
          FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
          FIELDNOTES_LOCAL_VLM_URL: '',
        };
        const hostVision = async (
          preferred: CliHarnessId | null,
          extra?: { precomputedCliHarnesses?: Awaited<ReturnType<typeof detectAllCliHarnesses>> },
        ) => {
          const st = await getUnifiedParserServiceStatus(env, {
            cliHarnessOptions: dOpts,
            preferredCliHarnessId: preferred,
            ...extra,
          });
          return st.channels!.hostCliVision!;
        };
        const dOpts = {
          piPath: MISSING_CLI('pi'),
          claudePath: MISSING_CLI('claude'),
          dshPath: MISSING_CLI('dsh'),
        };
        await fs.rm(codexOff, { force: true });
        await fs.rm(agySlow, { force: true });
        invalidateHostCliVisionStatusCache();

        // (d1) one cached raw probe, selection derived per preference; the input is recorded
        const forCodex = await hostVision('codex');
        const forAgy = await hostVision('agy');
        const forNone = await hostVision(null);
        assert.equal(forCodex.selectedHarness, 'codex');
        assert.equal(forCodex.preferredHarness, 'codex');
        assert.equal(forAgy.selectedHarness, 'agy');
        assert.equal(forAgy.preferredHarness, 'agy');
        assert.equal(forNone.selectedHarness, 'agy', 'no preference -> static priority');
        assert.equal(forNone.preferredHarness, null);
        const providedNothing = await getUnifiedParserServiceStatus(env, {
          cliHarnessOptions: dOpts,
        });
        assert.equal(
          providedNothing.channels!.hostCliVision!.preferredHarness,
          undefined,
          'an unspecified preference is not recorded as null',
        );

        // (d2) explicit invalidation (binding change / forced refresh) drops a stale verdict
        await fs.writeFile(codexOff, 'off');
        invalidateHostCliVisionStatusCache();
        const codexDown = await hostVision('codex');
        assert.equal(codexDown.selectedHarness, 'agy', 'offline soft preference falls back');
        assert.deepEqual(codexDown.availableHarnesses, ['agy']);

        // (d3) a same-round harness list (model router probe) replaces the cache without
        // waiting for the 10s TTL: codex recovers -> selected again immediately
        await fs.rm(codexOff, { force: true });
        const sameRound = await detectAllCliHarnesses({ env, ...dOpts });
        const codexBack = await hostVision('codex', { precomputedCliHarnesses: sameRound });
        assert.equal(codexBack.selectedHarness, 'codex');
        assert.equal((await hostVision('codex')).selectedHarness, 'codex', 'cache primed by the round');

        // (d4) epoch fence: an older, slower in-flight probe must not overwrite newer state
        await fs.writeFile(agySlow, 'slow');
        invalidateHostCliVisionStatusCache();
        const slowOld = hostVision('codex'); // starts with codex ready, finishes late (~700ms)
        await new Promise((r) => setTimeout(r, 150));
        await fs.rm(agySlow, { force: true });
        await fs.writeFile(codexOff, 'off');
        invalidateHostCliVisionStatusCache();
        const fastNew = await hostVision('codex'); // codex offline, fast
        assert.equal(fastNew.selectedHarness, 'agy');
        const oldResult = await slowOld;
        assert.equal(oldResult.selectedHarness, 'codex', 'the old caller still gets its own snapshot');
        const afterBoth = await hostVision('codex');
        assert.equal(
          afterBoth.selectedHarness,
          'agy',
          'the stale in-flight probe must not have written codex-ready back',
        );
        await fs.rm(codexOff, { force: true });
        invalidateHostCliVisionStatusCache();
      });

      it('(e1) explicit harnessId pierces FIELDNOTES_VISION_CLI_HARNESS lock/disabled (not the global switch) in readiness, auto and forced parsing', async () => {
        const stubNoMultimodalRouter = {
          isSlotConfigured: async () => false,
        } as unknown as ModelRouterInterface;
        const run = async (
          mode: 'auto' | 'host_cli_vision',
          baseEnv: Record<string, string>,
          extra: Record<string, string>,
          harnessId: CliHarnessId | undefined,
          harnessOptions: Record<string, string> = {},
        ) => {
          const before = (await readAuditEntries()).length;
          const parser = new PPStructureV3DocumentParser({
            env: {
              ...baseEnv,
              FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
              FIELDNOTES_LOCAL_VLM_URL: '',
              FIELDNOTES_PARSER_ACCELERATOR: mode,
              ...extra,
            },
            hostCliVisionOptions: { ...(harnessId ? { harnessId } : {}), harnessOptions },
          });
          const res = await parser.parse(
            {
              projectId: 'p',
              sourceId: 's',
              title: 't',
              filename: 'pin.pdf',
              mimeType: 'application/pdf',
              modality: 'document',
              buffer: samplePdf1Page,
            } as ModalityParseInput,
            { modelRouter: stubNoMultimodalRouter },
          );
          const entries = (await readAuditEntries()).slice(before);
          return { res, entries };
        };

        const locks: Array<{
          extra: Record<string, string>;
          harnessOptions: Record<string, string>;
        }> = [
          { extra: { FIELDNOTES_VISION_CLI_HARNESS: 'disabled' }, harnessOptions: {} },
          {
            extra: { FIELDNOTES_VISION_CLI_HARNESS: 'claude' },
            harnessOptions: { claudePath: MISSING_CLI('claude') },
          },
        ];
        for (const lock of locks) {
          for (const mode of ['auto', 'host_cli_vision'] as const) {
            invalidateHostCliVisionStatusCache();
            const { res, entries } = await run(
              mode,
              buildEnv(),
              lock.extra,
              'codex',
              lock.harnessOptions,
            );
            assert.equal(res.provenance, 'host_cli_vision', `${mode}/${JSON.stringify(lock.extra)}`);
            assert.equal(res.modelId, 'codex');
            assert.equal(entries.filter((e) => e.bin === 'codex').length, 1);
            assert.equal(entries.filter((e) => e.bin === 'agy').length, 0);
          }
        }
        // without an explicit pin those locks keep their meaning (disabled / missing CLI)
        invalidateHostCliVisionStatusCache();
        const unpinned = await run('auto', buildEnv(), locks[0]!.extra, undefined);
        assert.notEqual(unpinned.res.provenance, 'host_cli_vision');
        // the global channel switch still wins over an explicit pin
        invalidateHostCliVisionStatusCache();
        const globallyOff = await run(
          'auto',
          buildEnv(),
          { FIELDNOTES_HOST_CLI_VISION: 'disabled' },
          'codex',
        );
        assert.notEqual(globallyOff.res.provenance, 'host_cli_vision');
        assert.equal(globallyOff.entries.filter((e) => e.bin === 'codex').length, 0);
      });

      /** Shared fixture for the createApp end-to-end cases: managed codex + PATH-only agy. */
      async function createManagedCliApp(
        label: string,
        extraEnv: Record<string, string> = {},
        appOptions: Partial<Parameters<typeof createApp>[0]> = {},
        opts: { codexOfflineAtStart?: boolean } = {},
      ) {
        const root = path.join(suiteRoot, `hq18-app-${label}`);
        const mainBin = path.join(root, 'main-bin');
        const dataDir = path.join(root, 'data');
        const managedBin = path.join(dataDir, 'cli-bin', 'node_modules', '.bin');
        const codexOff = path.join(root, 'codex.off');
        const agyOff = path.join(root, 'agy.off');
        await fs.mkdir(mainBin, { recursive: true, mode: 0o700 });
        await fs.mkdir(managedBin, { recursive: true, mode: 0o700 });
        if (opts.codexOfflineAtStart === true) {
          await fs.writeFile(codexOff, 'off');
        }
        await fs.copyFile(path.join(mockCliBin, 'pdftoppm'), path.join(mainBin, 'pdftoppm'));
        await fs.chmod(path.join(mainBin, 'pdftoppm'), 0o755);
        // agy on the process PATH; every ACP session start (not `--help`) is counted.
        // Writing `agy.off` takes AGY offline out of band (R5 P2 reverse direction).
        const agyProbeLog = path.join(root, 'agy-acp-starts.log');
        await writeMockExecutable(
          mainBin,
          'agy',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(agyOff)})) process.exit(1);
if (process.argv[2] === 'acp' && process.argv[3] !== '--help') {
  fs.appendFileSync(${JSON.stringify(agyProbeLog)}, 'x\\n');
}
require(${JSON.stringify(path.join(mockCliBin, 'agy'))});
`,
        );
        // codex lives ONLY in the managed cli-bin dir (not on the process PATH)
        await writeMockExecutable(
          managedBin,
          'codex',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(codexOff)}) && process.argv[2] === 'login') {
  console.error('Not logged in');
  process.exit(1);
}
require(${JSON.stringify(path.join(mockCliBin, 'codex'))});
`,
        );
        const appInstance = await createApp({
          ...appOptions,
          inMemory: true,
          dataDir,
          mode: 'api_only',
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          piPath: MISSING_CLI('pi'),
          claudePath: MISSING_CLI('claude'),
          dshPath: MISSING_CLI('dsh'),
          localFetchFn:
            appOptions.localFetchFn ??
            (async (): Promise<Response> => {
              throw new Error('local deploy probe disabled for hermetic test');
            }),
          env: {
            PATH: `${mainBin}${path.delimiter}${nodeOnlyBin}`,
            HOME: mockHome,
            FIELDNOTES_PARSER_ACCELERATOR: 'auto',
            FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
            FIELDNOTES_LOCAL_VLM_URL: '',
            ...extraEnv,
          },
        });
        const srv = http.createServer(appInstance.app);
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
        const getJson = async <T,>(url: string): Promise<T> => {
          const res = await fetch(`${origin}${url}`);
          assert.equal(res.status, 200, url);
          return (await res.json()) as T;
        };
        const modelStatus = (refresh: 0 | 1) =>
          getJson<ModelOnboardingStatus>(`/api/models/status?refresh=${refresh}`);
        const parserStatus = () => getJson<ParserServiceStatus>('/api/parsers/status');
        const parsePdf = async () => {
          const before = (await readAuditEntries()).length;
          const res = await appInstance.modalityParser!.parse(
            {
              projectId: 'p',
              sourceId: 's',
              title: 't',
              filename: 'e2e.pdf',
              mimeType: 'application/pdf',
              modality: 'document',
              buffer: samplePdf1Page,
            } as ModalityParseInput,
            { modelRouter: appInstance.modelRouter },
          );
          const entries = (await readAuditEntries()).slice(before);
          return { res, entries };
        };
        const agyAcpStarts = async (): Promise<number> =>
          (await fs.readFile(agyProbeLog, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
        return {
          appInstance,
          origin,
          codexOff,
          agyOff,
          agyAcpStarts,
          modelStatus,
          parserStatus,
          parsePdf,
          close: async () => {
            await new Promise<void>((resolve) => srv.close(() => resolve()));
            await appInstance.close();
          },
        };
      }

      function receiverOf(entries: Array<Record<string, unknown>>): string | null {
        const bins = entries
          .map((e) => e.bin)
          .filter((b): b is string => b === 'codex' || b === 'agy');
        return bins.length > 0 ? bins[bins.length - 1]! : null;
      }

      it('(e2) createApp end-to-end: managed codex, Codex -> AGY -> API -> Codex switching, refresh=0/1, outage + recovery, status and real PDF parsing always agree', async (t) => {
        invalidateHostCliVisionStatusCache();
        const ctx = await createManagedCliApp('switch');
        t.after(() => ctx.close());

        const assertAgree = async (
          expectActive: CliHarnessId | null,
          expectSelected: CliHarnessId,
          expectPreferred: CliHarnessId | null,
          label: string,
          refreshOrder: ReadonlyArray<0 | 1> = [0, 1],
        ) => {
          for (const refresh of refreshOrder) {
            const ms = await ctx.modelStatus(refresh);
            assert.equal(ms.activeCliHarnessId ?? null, expectActive, `${label} refresh=${refresh}: active`);
            const hv = ms.parserService?.channels?.hostCliVision;
            assert.equal(hv?.selectedHarness, expectSelected, `${label} refresh=${refresh}: models/status selected`);
            assert.equal(hv?.preferredHarness, expectPreferred, `${label} refresh=${refresh}: recorded input`);
            assert.equal(ms.parserService?.activeAccelerator, 'host_cli_vision');
          }
          const ps = await ctx.parserStatus();
          assert.equal(ps.channels?.hostCliVision?.selectedHarness, expectSelected, `${label}: parsers/status selected`);
          const { res, entries } = await ctx.parsePdf();
          assert.equal(res.provenance, 'host_cli_vision', `${label}: parse provenance`);
          assert.equal(res.modelId, expectSelected, `${label}: parse receiver`);
          assert.equal(receiverOf(entries), expectSelected, `${label}: actual CLI that received the images`);
        };

        // 1. empty DB -> auto routing picks the managed Codex everywhere (PDF parser included)
        await assertAgree('codex', 'codex', 'codex', 'auto codex (managed cli-bin)');

        // 2. manual AGY binding
        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'antigravity_acp',
          label: 'AGY',
          defaultModel: 'gemini-3.5-pro',
          enabled: true,
          bindSlots: { fast_extract: 'gemini-3.5-pro', deep_reasoning: 'gemini-3.5-pro' },
        });
        await assertAgree('agy', 'agy', 'agy', 'bound agy');

        // 3. back to Codex
        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'codex_cli',
          label: 'Codex',
          defaultModel: 'default',
          enabled: true,
          bindSlots: { fast_extract: 'default', deep_reasoning: 'default' },
        });
        await assertAgree('codex', 'codex', 'codex', 'bound codex');

        // 4. Codex logs out: no CLI is active, vision falls back to the static priority (agy)
        await fs.writeFile(ctx.codexOff, 'off');
        const down = await ctx.modelStatus(1);
        assert.equal(down.activeCliHarnessId ?? null, null, 'offline codex cannot be active');
        for (const refresh of [0, 1] as const) {
          const ms = await ctx.modelStatus(refresh);
          assert.equal(ms.parserService?.channels?.hostCliVision?.preferredHarness, null);
          assert.equal(ms.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
          assert.deepEqual(ms.parserService?.channels?.hostCliVision?.availableHarnesses, ['agy']);
        }
        assert.equal(receiverOf((await ctx.parsePdf()).entries), 'agy');

        // 5. Codex recovers: a forced refresh brings it back everywhere
        await fs.rm(ctx.codexOff, { force: true });
        // (an out-of-band recovery is only visible after a forced refresh; refresh=0 may
        // keep the cached outage verdict until then - and must then agree with itself)
        await assertAgree('codex', 'codex', 'codex', 'recovered codex', [1, 0]);

        // 6. non-CLI (API) conversation engine: nothing active, vision uses the priority list
        const mockApi = http.createServer((req, res) => {
          res.setHeader('content-type', 'application/json');
          if (req.url?.endsWith('/models')) {
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }] }));
            return;
          }
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            }),
          );
        });
        await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
        t.after(() => mockApi.close());
        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'openai_compatible',
          label: 'API',
          baseUrl: `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}/v1`,
          apiKey: 'sk-hq18-test',
          defaultModel: 'gpt-4o-mini',
          enabled: true,
          bindSlots: { fast_extract: 'gpt-4o-mini', deep_reasoning: 'gpt-4o-mini' },
        });
        await assertAgree(null, 'agy', null, 'api (no active CLI)');

        // 7. and once more back to Codex (the null-keyed warm-up must not leak back)
        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'codex_cli',
          label: 'Codex',
          defaultModel: 'default',
          enabled: true,
          bindSlots: { fast_extract: 'default', deep_reasoning: 'default' },
        });
        await assertAgree('codex', 'codex', 'codex', 'codex after api');
      });

      it('(e3) a configured multimodal_ingest slot makes auto plan, both status endpoints and parse() agree (builtin + multimodal, CLI readiness still reported)', async (t) => {
        invalidateHostCliVisionStatusCache();
        const ctx = await createManagedCliApp('multimodal');
        t.after(() => ctx.close());
        const mockApi = http.createServer((req, res) => {
          res.setHeader('content-type', 'application/json');
          if (req.url?.endsWith('/models')) {
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }] }));
            return;
          }
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            }),
          );
        });
        await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
        t.after(() => mockApi.close());

        const before = await ctx.modelStatus(1);
        assert.equal(before.parserService?.activeAccelerator, 'host_cli_vision');
        assert.equal(before.parserService?.plannedRoute?.mode, 'host_cli_vision');

        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'openai_compatible',
          label: 'MM API',
          baseUrl: `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}/v1`,
          apiKey: 'sk-hq18-test',
          defaultModel: 'gpt-4o-mini',
          enabled: true,
          bindSlots: { multimodal_ingest: 'gpt-4o-mini' },
        });

        for (const refresh of [0, 1] as const) {
          const ms = await ctx.modelStatus(refresh);
          assert.equal(ms.slots.multimodal_ingest.configured, true);
          assert.equal(ms.parserService?.activeAccelerator, 'builtin', `models/status refresh=${refresh}`);
          assert.equal(ms.parserService?.plannedRoute?.mode, 'builtin_local');
          assert.equal(ms.parserService?.channels?.hostCliVision?.ready, true, 'CLI readiness stays visible');
          assert.ok(ms.parserService?.availableAccelerators?.includes('host_cli_vision'));
        }
        const ps = await ctx.parserStatus();
        assert.equal(ps.activeAccelerator, 'builtin', 'parsers/status');
        assert.equal(ps.plannedRoute?.mode, 'builtin_local');
        assert.equal(ps.channels?.hostCliVision?.ready, true);
        // both surfaces derive the plan from the same multimodal slot metadata
        const msAfter = await ctx.modelStatus(0);
        assert.deepEqual(
          ps.plannedRoute,
          msAfter.parserService?.plannedRoute,
          'parsers/status and models/status plannedRoute are identical',
        );
        assert.equal(ps.plannedRoute?.isGuaranteedOffline, true, 'loopback multimodal API is offline');
        assert.equal(ps.plannedRoute?.mayUseRemoteModel, false);

        const { res, entries } = await ctx.parsePdf();
        assert.notEqual(res.provenance, 'host_cli_vision', 'parse() skips the CLI channel too');
        assert.equal(receiverOf(entries), null, 'no CLI received any image');
      });

      it('(e4) a legal VISION_CLI_HARNESS hard lock differing from Sidekick is not a mismatch: refresh=0 reads cause no extra /health probes and no CLI re-probing', async (t) => {
        invalidateHostCliVisionStatusCache();
        let healthHits = 0;
        const pp = http.createServer((req, res) => {
          if (req.url?.includes('/health')) healthHits += 1;
          res.statusCode = 503;
          res.end('down');
        });
        await new Promise<void>((resolve) => pp.listen(0, '127.0.0.1', resolve));
        t.after(() => pp.close());
        const ctx = await createManagedCliApp('hardlock', {
          FIELDNOTES_PP_STRUCTURE_URL: `http://127.0.0.1:${(pp.address() as AddressInfo).port}`,
          FIELDNOTES_VISION_CLI_HARNESS: 'agy',
        });
        t.after(() => ctx.close());

        const warm = await ctx.modelStatus(1); // codex is the Sidekick CLI, agy is hard-pinned
        assert.equal(warm.activeCliHarnessId, 'codex');
        assert.equal(warm.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
        assert.equal(warm.parserService?.channels?.hostCliVision?.preferredHarness, 'codex');

        const baseline = healthHits;
        const auditBefore = (await readAuditEntries()).length;
        for (let i = 0; i < 2; i += 1) {
          const ms = await ctx.modelStatus(0);
          assert.equal(ms.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
        }
        await Promise.all([ctx.modelStatus(0), ctx.modelStatus(0), ctx.modelStatus(0), ctx.modelStatus(0)]);
        assert.equal(healthHits - baseline, 0, 'no /health probes for plain refresh=0 reads');
        assert.equal((await readAuditEntries()).length, auditBefore, 'nothing was executed');
      });

      it('(e5) a throwing parser status callback revokes the mismatched old ready snapshot and keeps the diagnostic', async (t) => {
        invalidateHostCliVisionStatusCache();
        const dbCtx = await createDatabase({ inMemory: true });
        t.after(async () => dbCtx.close());
        const root = path.join(suiteRoot, 'hq18-e5');
        await fs.mkdir(root, { recursive: true });
        let mode: 'ok' | 'throw' = 'ok';
        const readyCodexStatus = (preferred: CliHarnessId | null): ParserServiceStatus => ({
          mode: 'host_cli_vision',
          endpoint: null,
          healthy: true,
          reachable: true,
          capabilities: {
            layout: true,
            tableMarkdown: true,
            formulaLatex: true,
            figureCrop: false,
            page1CoverFilter: true,
          },
          statusText: 'Host CLI vision ready via codex',
          requestedAccelerator: 'auto',
          activeAccelerator: 'host_cli_vision',
          channels: {
            hostCliVision: {
              ready: true,
              preferredHarness: preferred,
              selectedHarness: 'codex',
              protocol: 'codex_exec_image',
              rasterizerBackend: 'pdftoppm',
              availableHarnesses: ['codex', 'agy'],
              statusText: 'ready',
            },
          },
        });
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(root, '.secret.key'),
          env: { PATH: `${mockCliBin}${path.delimiter}${nodeOnlyBin}`, HOME: mockHome },
          piPath: MISSING_CLI('pi'),
          claudePath: MISSING_CLI('claude'),
          dshPath: MISSING_CLI('dsh'),
          scratchDir: path.join(root, 'scratch'),
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: async () => {
            throw new Error('local deploy probe disabled for hermetic test');
          },
          getParserStatus: async (opts) => {
            if (mode === 'throw') throw new Error('Simulated parser daemon socket crash');
            return readyCodexStatus(opts?.preferredCliHarnessId ?? null);
          },
        });
        const first = await router.getOnboardingStatus({ refresh: true });
        assert.equal(first.activeCliHarnessId, 'codex');
        assert.equal(first.parserService?.channels?.hostCliVision?.ready, true);

        // switch to AGY (binding change) while the callback is now broken
        mode = 'throw';
        await router.upsertProviderProfile({
          kind: 'antigravity_acp',
          label: 'AGY',
          defaultModel: 'gemini-3.5-pro',
          enabled: true,
          bindSlots: { fast_extract: 'gemini-3.5-pro', deep_reasoning: 'gemini-3.5-pro' },
        });
        for (const refresh of [false, true]) {
          const st = await router.getOnboardingStatus({ refresh });
          assert.equal(st.activeCliHarnessId, 'agy');
          assert.equal(
            st.parserService,
            undefined,
            `refresh=${refresh}: the codex-derived ready snapshot is revoked`,
          );
          assert.match(st.probeDiagnostics?.parserProbeError ?? '', /Simulated parser daemon socket crash/);
        }

        // the HTTP route degrades the same way when it has to refetch
        const routeApp = express();
        routeApp.use(express.json());
        routeApp.use(
          '/api',
          createModelsRouter({
            modelRouter: router,
            getParserStatus: async () => {
              throw new Error('Simulated parser daemon socket crash');
            },
          }),
        );
        const srv = http.createServer(routeApp);
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
        t.after(() => srv.close());
        const res = await fetch(
          `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/models/status?refresh=1`,
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as ModelOnboardingStatus;
        assert.equal(body.parserService, undefined);
        assert.match(body.probeDiagnostics?.parserProbeError ?? '', /Simulated parser daemon socket crash/);
      });

      it('(f1) P1-1: a caller-supplied default createSkillRegistry() still parses with the app CLI environment; custom parsers/modules and the shared registry stay untouched', async (t) => {
        invalidateHostCliVisionStatusCache();
        const ctx = await createManagedCliApp('extreg', {}, { skillRegistry: createSkillRegistry() });
        t.after(() => ctx.close());

        const bootRes = await fetch(`${ctx.origin}/api/bootstrap`);
        const boot = (await bootRes.json()) as { activeProjectId: string | null };
        // Empty in-memory DB: bootstrap has no active project, so create a real one
        // through the actual route and upload through the real sources route - this is
        // the only way to exercise the caller-supplied external `createSkillRegistry()`
        // + `multimodal-slicer` slice path end to end.
        let projectId = boot.activeProjectId;
        if (!projectId) {
          const createRes = await fetch(`${ctx.origin}/api/projects`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'External registry PDF' }),
          });
          assert.equal(createRes.status, 201, `create project status ${createRes.status}`);
          const created = (await createRes.json()) as { project: { id: string } };
          projectId = created.project.id;
          assert.ok(projectId, 'created project has an id');
        }
        const before = (await readAuditEntries()).length;
        const form = new FormData();
        form.append(
          'file',
          new Blob([new Uint8Array(samplePdf1Page)], { type: 'application/pdf' }),
          'extreg.pdf',
        );
        form.append('title', 'External registry PDF');
        const up = await fetch(
          `${ctx.origin}/api/projects/${encodeURIComponent(projectId)}/sources/upload`,
          { method: 'POST', body: form },
        );
        assert.ok(up.status === 200 || up.status === 201, `upload status ${up.status}`);
        const entries = (await readAuditEntries()).slice(before);
        assert.ok(
          entries.some(
            (e) => e.bin === 'codex' && Array.isArray(e.imagePaths) && e.imagePaths.length > 0,
          ),
          'the managed Codex received the page images',
        );
        assert.ok(
          !entries.some((e) => e.bin === 'agy' && Number(e.promptImageBlocks) > 0),
          'the PATH agy received no page image',
        );

        // wrapper semantics: custom slicers / modules are returned untouched, the shared
        // registry instance is never mutated
        const customParser = {
          id: 'custom',
          canParse: () => true,
          parse: async () => {
            throw new Error('not used');
          },
        } as unknown as ModalityParserAdapter;
        const customRegistry = createSkillRegistry({
          'multimodal-slicer': createMultimodalSlicerSkill({ parser: customParser }),
        });
        assert.equal(withAppModalityParser(customRegistry, customParser), customRegistry);
        const shared = createSkillRegistry();
        const originalSlicer = shared.modules['multimodal-slicer'];
        const wrapped = withAppModalityParser(shared, customParser);
        assert.notEqual(wrapped, shared);
        assert.equal(shared.modules['multimodal-slicer'], originalSlicer, 'shared registry not mutated');
        assert.equal(wrapped.getSkill('multimodal-slicer') === originalSlicer, false);
        assert.equal(wrapped.listSkills().length, shared.listSkills().length);
      });

      it('(f2) P1-2: createApp builtin accelerator / global disable never send images; nested env or explicit harnessId cannot lift the global switch', async (t) => {
        invalidateHostCliVisionStatusCache();
        // the effective app env says builtin even though the process env is auto
        const ctx = await createManagedCliApp('builtin', { FIELDNOTES_PARSER_ACCELERATOR: 'builtin' });
        t.after(() => ctx.close());
        const ms = await ctx.modelStatus(1);
        assert.equal(ms.parserService?.requestedAccelerator, 'builtin');
        assert.equal(ms.parserService?.plannedRoute?.isGuaranteedOffline, true);
        const { res, entries } = await ctx.parsePdf();
        assert.notEqual(res.provenance, 'host_cli_vision');
        assert.equal(receiverOf(entries), null, 'zero images leave the machine in builtin mode');

        // global disable in the parser env + a nested env without it + explicit harnessId
        const stubRouter = { isSlotConfigured: async () => false } as unknown as ModelRouterInterface;
        for (const mode of ['auto', 'host_cli_vision'] as const) {
          invalidateHostCliVisionStatusCache();
          const before = (await readAuditEntries()).length;
          const parser = new PPStructureV3DocumentParser({
            env: {
              ...buildEnv(),
              FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
              FIELDNOTES_LOCAL_VLM_URL: '',
              FIELDNOTES_PARSER_ACCELERATOR: mode,
              FIELDNOTES_HOST_CLI_VISION: 'disabled',
            },
            hostCliVisionOptions: { harnessId: 'codex', env: buildEnv() },
          });
          const parsed = await parser.parse(
            {
              projectId: 'p',
              sourceId: 's',
              title: 't',
              filename: 'off.pdf',
              mimeType: 'application/pdf',
              modality: 'document',
              buffer: samplePdf1Page,
            } as ModalityParseInput,
            { modelRouter: stubRouter },
          );
          assert.notEqual(parsed.provenance, 'host_cli_vision', mode);
          assert.equal(receiverOf((await readAuditEntries()).slice(before)), null, mode);
        }
      });

      it('(f3) P1-3: an old refresh that crosses a rebinding never republishes the outdated CLI list', async (t) => {
        invalidateHostCliVisionStatusCache();
        let healthHits = 0;
        let releaseHealth: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          releaseHealth = resolve;
        });
        const pp = http.createServer((req, res) => {
          if (req.url?.includes('/health')) {
            healthHits += 1;
            if (healthHits === 1) {
              void gate.then(() => {
                res.statusCode = 503;
                res.end('down');
              });
              return;
            }
          }
          res.statusCode = 503;
          res.end('down');
        });
        await new Promise<void>((resolve) => pp.listen(0, '127.0.0.1', resolve));
        t.after(() => pp.close());
        const ctx = await createManagedCliApp('race', {
          FIELDNOTES_PP_STRUCTURE_URL: `http://127.0.0.1:${(pp.address() as AddressInfo).port}`,
        });
        t.after(() => ctx.close());

        const oldRefresh = ctx.modelStatus(1); // codex + agy online, parser /health paused
        for (let i = 0; i < 200 && healthHits < 1; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(healthHits >= 1, 'the old refresh reached the paused parser probe');

        // while it is paused: codex goes offline and the user binds AGY
        await fs.writeFile(ctx.codexOff, 'off');
        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'antigravity_acp',
          label: 'AGY',
          defaultModel: 'gemini-3.5-pro',
          enabled: true,
          bindSlots: { fast_extract: 'gemini-3.5-pro', deep_reasoning: 'gemini-3.5-pro' },
        });
        releaseHealth();
        await oldRefresh;

        const ps = await ctx.parserStatus();
        assert.equal(ps.channels?.hostCliVision?.selectedHarness, 'agy', 'fresh parsers/status');
        assert.ok(
          !ps.channels?.hostCliVision?.availableHarnesses.includes('codex'),
          'the offline codex must not be re-announced',
        );
        const ms = await ctx.modelStatus(0);
        assert.equal(ms.activeCliHarnessId, 'agy');
        assert.equal(ms.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
        assert.equal(receiverOf((await ctx.parsePdf()).entries), 'agy');
      });

      it('(f4) P1-4: an HTTP-only pi (no executable) is never a ready vision harness; soft preference falls back, an explicit pin fails clearly', async () => {
        const mk = (
          id: CliHarnessId,
          providerKind: string,
          extra: Record<string, unknown> = {},
        ) =>
          ({
            id,
            providerKind,
            displayName: id,
            binaryPath: `/bin/${id}`,
            installed: true,
            loggedIn: true,
            ready: true,
            statusText: `${id} ready`,
            ...extra,
          }) as unknown as CliHarnessStatus;
        const statuses = [
          mk('agy', 'antigravity_acp'),
          mk('codex', 'codex_cli'),
          mk('pi', 'pi_cli', {
            binaryPath: null,
            authMode: 'local_openai',
            statusText: 'Local OpenAI-compatible service healthy',
          }),
          mk('claude', 'claude_cli', { ready: false, loggedIn: false }),
          mk('dsh', 'dsh_cli', { ready: false, installed: false, loggedIn: false }),
        ];
        const visionList = visionHarnessesFromStatuses(statuses);
        const pi = visionList.find((h) => h.id === 'pi')!;
        assert.equal(pi.ready, false, 'HTTP-only pi has no @image capability');
        assert.match(pi.statusText, /HTTP-only|executable/i);
        // with a real executable it stays eligible
        const withBinary = visionHarnessesFromStatuses([mk('pi', 'pi_cli')]);
        assert.equal(withBinary.find((h) => h.id === 'pi')!.ready, true);

        const raw = {
          harnesses: visionList,
          renderers: {
            pdftoppm: '/bin/pdftoppm',
            pymupdf: false,
            gs: null,
            preferredBackend: 'pdftoppm' as const,
          },
        };
        const soft = deriveHostCliVisionStatus(raw, {}, 'pi');
        assert.equal(soft.selectedHarness, 'agy', 'soft preference falls back smoothly');
        const hard = deriveHostCliVisionStatus(raw, {}, null, 'pi');
        assert.equal(hard.ready, false, 'an explicit pin fails instead of falling back');
        assert.equal(hard.selectedHarness, null);
        assert.equal(hard.pinnedHarness, 'pi');
      });

      it('(f5) P2-1: a failing route refetch revokes a mismatched router snapshot instead of leaking it back', async (t) => {
        const dbCtx = await createDatabase({ inMemory: true });
        t.after(async () => dbCtx.close());
        const root = path.join(suiteRoot, 'hq18-f5');
        await fs.mkdir(root, { recursive: true });
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(root, '.secret.key'),
          env: { PATH: `${mockCliBin}${path.delimiter}${nodeOnlyBin}`, HOME: mockHome },
          piPath: MISSING_CLI('pi'),
          claudePath: MISSING_CLI('claude'),
          dshPath: MISSING_CLI('dsh'),
          scratchDir: path.join(root, 'scratch'),
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: async () => {
            throw new Error('local deploy probe disabled for hermetic test');
          },
        });
        const base = await router.getOnboardingStatus({ refresh: true });
        const staleCodexSnapshot = {
          mode: 'host_cli_vision',
          endpoint: null,
          healthy: true,
          reachable: true,
          capabilities: {
            layout: true,
            tableMarkdown: true,
            formulaLatex: true,
            figureCrop: false,
            page1CoverFilter: true,
          },
          statusText: 'ready via codex',
          requestedAccelerator: 'auto',
          activeAccelerator: 'host_cli_vision',
          channels: {
            hostCliVision: {
              ready: true,
              preferredHarness: 'codex',
              selectedHarness: 'codex',
              protocol: 'codex_exec_image',
              rasterizerBackend: 'pdftoppm',
              availableHarnesses: ['codex'],
              statusText: 'ready',
            },
          },
        } as ParserServiceStatus;
        const stubRouter = {
          getOnboardingStatus: async () => ({
            ...base,
            activeCliHarnessId: 'agy' as const,
            parserService: staleCodexSnapshot,
          }),
        } as unknown as Parameters<typeof createModelsRouter>[0]['modelRouter'];

        const mount = async (getParserStatus: () => Promise<ParserServiceStatus>) => {
          const routeApp = express();
          routeApp.use(express.json());
          routeApp.use('/api', createModelsRouter({ modelRouter: stubRouter, getParserStatus }));
          const srv = http.createServer(routeApp);
          await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
          t.after(() => srv.close());
          const res = await fetch(
            `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/models/status`,
          );
          assert.equal(res.status, 200);
          return (await res.json()) as ModelOnboardingStatus;
        };

        let calls = 0;
        const failing = await mount(async () => {
          calls += 1;
          throw new Error('synthetic sync failure');
        });
        assert.equal(calls, 1, 'the route had to refetch (recorded input != live CLI)');
        assert.equal(failing.parserService, undefined, 'the codex snapshot must not leak back');
        assert.match(failing.probeDiagnostics?.parserProbeError ?? '', /synthetic sync failure/);

        const succeeding = await mount(async () => ({
          ...staleCodexSnapshot,
          channels: {
            hostCliVision: {
              ...staleCodexSnapshot.channels!.hostCliVision!,
              preferredHarness: 'agy' as const,
              selectedHarness: 'agy' as const,
            },
          },
        }));
        assert.equal(succeeding.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
      });

      it('(f6) P2-2: reusing a same-round CLI list never extends the rasterizer cache lifetime', async (t) => {
        const dir = path.join(suiteRoot, 'hq18-f6-bin');
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        for (const name of ['pdftoppm', 'codex', 'agy']) {
          await fs.copyFile(path.join(mockCliBin, name), path.join(dir, name));
          await fs.chmod(path.join(dir, name), 0o755);
        }
        const env: Record<string, string> = {
          PATH: `${dir}${path.delimiter}${nodeOnlyBin}`,
          HOME: mockHome,
          FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
          FIELDNOTES_LOCAL_VLM_URL: '',
        };
        const opts = {
          piPath: MISSING_CLI('pi'),
          claudePath: MISSING_CLI('claude'),
          dshPath: MISSING_CLI('dsh'),
        };
        const realNow = Date.now.bind(Date);
        let offsetMs = 0;
        const nowMock = mock.method(Date, 'now', () => realNow() + offsetMs);
        t.after(() => nowMock.mock.restore());

        invalidateHostCliVisionStatusCache();
        const probe = async () => {
          const harnesses = await detectAllCliHarnesses({ env, ...opts });
          const st = await getUnifiedParserServiceStatus(env, {
            cliHarnessOptions: opts,
            preferredCliHarnessId: 'codex',
            precomputedCliHarnesses: harnesses,
          });
          return st.channels!.hostCliVision!;
        };
        const first = await probe();
        assert.equal(first.rasterizerBackend, 'pdftoppm');
        assert.equal(first.ready, true);

        // the rasterizer disappears; the first refresh (+6s) may still reuse it ...
        await fs.rename(path.join(dir, 'pdftoppm'), path.join(dir, 'pdftoppm.gone'));
        offsetMs = 6_000;
        const within = await probe();
        assert.equal(within.rasterizerBackend, 'pdftoppm', 'still inside its own 10s lifetime');
        // ... but the second one (+12s) must NOT: the lifetime was not renewed at +6s
        offsetMs = 12_000;
        const expired = await probe();
        assert.equal(expired.rasterizerBackend, 'pure_js_fallback', 'renderers were probed again');
        assert.equal(expired.ready, false);
      });

      it('(f8) P2-4: one /health per refresh and CLI probes are single-flighted across concurrent status reads', async (t) => {
        invalidateHostCliVisionStatusCache();
        let healthHits = 0;
        const pp = http.createServer((req, res) => {
          if (req.url?.includes('/health')) healthHits += 1;
          res.statusCode = 503;
          res.end('down');
        });
        await new Promise<void>((resolve) => pp.listen(0, '127.0.0.1', resolve));
        t.after(() => pp.close());
        const ctx = await createManagedCliApp('flight', {
          FIELDNOTES_PP_STRUCTURE_URL: `http://127.0.0.1:${(pp.address() as AddressInfo).port}`,
        });
        t.after(() => ctx.close());

        await ctx.modelStatus(1);
        const beforeRefresh = healthHits;
        await ctx.modelStatus(1);
        assert.equal(healthHits - beforeRefresh, 1, 'a forced refresh probes /health exactly once');

        // manual AGY binding, then concurrent status reads
        await ctx.appInstance.modelRouter.upsertProviderProfile({
          kind: 'antigravity_acp',
          label: 'AGY',
          defaultModel: 'gemini-3.5-pro',
          enabled: true,
          bindSlots: { fast_extract: 'gemini-3.5-pro', deep_reasoning: 'gemini-3.5-pro' },
        });
        const startsBeforeParsers = await ctx.agyAcpStarts();
        await Promise.all([ctx.parserStatus(), ctx.parserStatus(), ctx.parserStatus(), ctx.parserStatus()]);
        const parserStarts = (await ctx.agyAcpStarts()) - startsBeforeParsers;
        assert.ok(parserStarts <= 2, `4 concurrent /api/parsers/status started ${parserStarts} AGY probes`);

        await new Promise((r) => setTimeout(r, 400)); // let the probe linger window pass
        const startsBeforeRefresh = await ctx.agyAcpStarts();
        await Promise.all([ctx.modelStatus(1), ctx.modelStatus(1), ctx.modelStatus(1), ctx.modelStatus(1)]);
        const refreshStarts = (await ctx.agyAcpStarts()) - startsBeforeRefresh;
        assert.ok(refreshStarts <= 2, `4 concurrent refreshes started ${refreshStarts} AGY probes`);
      });

      /**
       * Shared fixture for the R4 P1-1 cases: an executable `pi` binary (optionally
       * with a REAL `.pi/agent/auth.json` login) living next to a healthy loopback
       * OpenAI-compatible local model service saved as the bound `pi_cli` profile.
       */
      async function createPiLocalDeployApp(
        label: string,
        opts: {
          piLoggedIn: boolean;
          piBinary?: boolean;
          extraEnv?: Record<string, string>;
          /**
           * hq#18 R5 P1: make the REAL `pi --version` probe print an explicit
           * session-expired / unauthenticated negation (with a configurable exit
           * code) while the healthy loopback HTTP text service stays healthy.
           */
          piVersion?: { text: string; exitCode: number };
        },
      ) {
        const root = path.join(suiteRoot, `hq18-pihttp-${label}`);
        const mainBin = path.join(root, 'main-bin');
        const home = path.join(root, 'home');
        const dataDir = path.join(root, 'data');
        const codexOff = path.join(root, 'codex.off');
        const agyOff = path.join(root, 'agy.off');
        await fs.mkdir(mainBin, { recursive: true, mode: 0o700 });
        await fs.mkdir(home, { recursive: true, mode: 0o700 });
        if (opts.piLoggedIn) {
          await fs.mkdir(path.join(home, '.pi', 'agent'), { recursive: true, mode: 0o700 });
          await fs.writeFile(
            path.join(home, '.pi', 'agent', 'auth.json'),
            '{"token":"pi-local-deploy-test"}',
            { mode: 0o600 },
          );
        }
        await fs.copyFile(path.join(mockCliBin, 'pdftoppm'), path.join(mainBin, 'pdftoppm'));
        await fs.chmod(path.join(mainBin, 'pdftoppm'), 0o755);
        if (opts.piBinary !== false) {
          if (opts.piVersion) {
            // R5 P1: a `pi` binary whose REAL `--version` probe prints the explicit
            // negation (exit 0 or 1). Image handling mirrors the shared mock so any
            // received page image is still recorded in the CLI audit log.
            await writeMockExecutable(
              mainBin,
              'pi',
              `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(${JSON.stringify(opts.piVersion.text)}); process.exit(${opts.piVersion.exitCode}); }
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
          } else {
            await fs.copyFile(path.join(mockCliBin, 'pi'), path.join(mainBin, 'pi'));
            await fs.chmod(path.join(mainBin, 'pi'), 0o755);
          }
        }
        await writeMockExecutable(
          mainBin,
          'agy',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(agyOff)})) process.exit(1);
require(${JSON.stringify(path.join(mockCliBin, 'agy'))});
`,
        );
        await writeMockExecutable(
          mainBin,
          'codex',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(codexOff)})) {
  console.error('Not logged in');
  process.exit(1);
}
require(${JSON.stringify(path.join(mockCliBin, 'codex'))});
`,
        );
        // Healthy loopback OpenAI-compatible local model service (`pi_cli` HTTP endpoint)
        const api = http.createServer((req, res) => {
          res.setHeader('content-type', 'application/json');
          if (req.url?.endsWith('/models')) {
            res.end(
              JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            }),
          );
        });
        await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
        const appInstance = await createApp({
          inMemory: true,
          dataDir,
          mode: 'api_only',
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          ...(opts.piBinary === false ? { piPath: MISSING_CLI('pi') } : {}),
          claudePath: MISSING_CLI('claude'),
          dshPath: MISSING_CLI('dsh'),
          env: {
            PATH: `${mainBin}${path.delimiter}${nodeOnlyBin}`,
            HOME: home,
            FIELDNOTES_PARSER_ACCELERATOR: 'auto',
            FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
            FIELDNOTES_LOCAL_VLM_URL: '',
            ...opts.extraEnv,
          },
        });
        const srv = http.createServer(appInstance.app);
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
        const getJson = async <T,>(url: string): Promise<T> => {
          const res = await fetch(`${origin}${url}`);
          assert.equal(res.status, 200, url);
          return (await res.json()) as T;
        };
        const modelStatus = (refresh: 0 | 1) =>
          getJson<ModelOnboardingStatus>(`/api/models/status?refresh=${refresh}`);
        const parserStatus = () => getJson<ParserServiceStatus>('/api/parsers/status');
        const parsePdf = async () => {
          const before = (await readAuditEntries()).length;
          const res = await appInstance.modalityParser!.parse(
            {
              projectId: 'p',
              sourceId: 's',
              title: 't',
              filename: 'pi-doc.pdf',
              mimeType: 'application/pdf',
              modality: 'document',
              buffer: samplePdf1Page,
            } as ModalityParseInput,
            { modelRouter: appInstance.modelRouter },
          );
          return { res, entries: (await readAuditEntries()).slice(before) };
        };
        const saveLocalPi = (bindSlots: boolean) =>
          appInstance.modelRouter.upsertProviderProfile({
            kind: 'pi_cli',
            label: 'Local Pi',
            baseUrl: `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1`,
            defaultModel: 'local-model',
            enabled: true,
            ...(bindSlots
              ? { bindSlots: { fast_extract: 'local-model', deep_reasoning: 'local-model' } }
              : {}),
          });
        return {
          appInstance,
          origin,
          codexOff,
          agyOff,
          modelStatus,
          parserStatus,
          parsePdf,
          saveLocalPi,
          close: async () => {
            await new Promise<void>((resolve) => srv.close(() => resolve()));
            await new Promise<void>((resolve) => api.close(() => resolve()));
            await appInstance.close();
          },
        };
      }

      it('(g1) R4 P1-1: a LOGGED-IN pi binary beside a healthy HTTP local model keeps status, auto, FIELDNOTES_VISION_CLI_HARNESS=pi and the real PDF all on pi; an UNAUTHENTICATED pi binary still soft-falls back to AGY while its HTTP text capability survives', async (t) => {
        invalidateHostCliVisionStatusCache();
        const ctx = await createPiLocalDeployApp('coexist', { piLoggedIn: true });
        t.after(() => ctx.close());
        await ctx.saveLocalPi(true);

        // 1. both status endpoints: pi stays the ACTIVE text engine AND the vision harness
        for (const refresh of [1, 0] as const) {
          const ms = await ctx.modelStatus(refresh);
          assert.equal(ms.activeCliHarnessId, 'pi', `refresh=${refresh}: logged-in pi stays active (HTTP text intact)`);
          assert.equal(ms.localDeploy?.healthy, true, `refresh=${refresh}: local model HTTP health unchanged`);
          assert.equal(ms.slots.deep_reasoning.providerKind, 'pi_cli');
          const hv = ms.parserService?.channels?.hostCliVision;
          assert.equal(hv?.ready, true, `refresh=${refresh}: pi_at_file is ready next to healthy HTTP`);
          assert.equal(hv?.selectedHarness, 'pi', `refresh=${refresh}: vision selects pi`);
          assert.equal(hv?.protocol, 'pi_at_file');
          assert.ok(hv?.availableHarnesses?.includes('pi'), `refresh=${refresh}: pi in the vision list`);
        }
        const ps = await ctx.parserStatus();
        assert.equal(ps.channels?.hostCliVision?.selectedHarness, 'pi', 'parsers/status agrees');
        assert.ok(ps.channels?.hostCliVision?.availableHarnesses?.includes('pi'));

        // 2. the real PDF actually reaches pi (status and receiver no longer diverge)
        const parsed = await ctx.parsePdf();
        assert.equal(parsed.res.provenance, 'host_cli_vision');
        assert.equal(parsed.res.modelId, 'pi', 'the PDF is dispatched to pi');
        const piRuns = parsed.entries.filter((e) => e.bin === 'pi');
        assert.ok(piRuns.length >= 1, 'the pi executable ran');
        assert.ok(
          piRuns.every(
            (e) =>
              Array.isArray(e.atPaths) &&
              (e.atPaths as string[]).length > 0 &&
              Array.isArray(e.existed) &&
              (e.existed as boolean[]).every(Boolean),
          ),
          'pi received the rasterized page images via @<path>',
        );
        assert.equal(
          parsed.entries.filter((e) => e.bin === 'agy' && Number(e.promptImageBlocks) > 0).length,
          0,
          'agy received no page image',
        );

        // 3. pi-only online: auto still selects the eligible logged-in pi (no builtin fallback)
        await fs.writeFile(ctx.agyOff, 'off');
        await fs.writeFile(ctx.codexOff, 'off');
        const piOnly = await ctx.modelStatus(1);
        assert.equal(piOnly.parserService?.channels?.hostCliVision?.selectedHarness, 'pi', 'pi-only auto selects pi');
        assert.deepEqual(piOnly.parserService?.channels?.hostCliVision?.availableHarnesses, ['pi']);
        const piOnlyParsed = await ctx.parsePdf();
        assert.equal(piOnlyParsed.res.modelId, 'pi', 'pi-only PDF still goes to pi');
        assert.ok(piOnlyParsed.entries.some((e) => e.bin === 'pi'));

        // 4. FIELDNOTES_VISION_CLI_HARNESS=pi hard pin (unbound slots) also receives images
        const pinned = await createPiLocalDeployApp('pin', {
          piLoggedIn: true,
          extraEnv: { FIELDNOTES_VISION_CLI_HARNESS: 'pi' },
        });
        t.after(() => pinned.close());
        await pinned.saveLocalPi(false);
        const pinMs = await pinned.modelStatus(1);
        assert.equal(pinMs.activeCliHarnessId ?? null, null, 'unbound slots keep no active CLI');
        assert.equal(pinMs.parserService?.channels?.hostCliVision?.selectedHarness, 'pi', 'the env pin selects pi');
        const pinParsed = await pinned.parsePdf();
        assert.equal(pinParsed.res.modelId, 'pi', 'pinned PDF goes to pi');
        assert.ok(pinParsed.entries.some((e) => e.bin === 'pi'));

        // 5. counter-example: executable pi WITHOUT a CLI login + healthy HTTP -> vision
        //    soft-falls back to AGY while pi remains the active HTTP text engine
        const unauth = await createPiLocalDeployApp('unauth', { piLoggedIn: false });
        t.after(() => unauth.close());
        await unauth.saveLocalPi(true);
        const unauthMs = await unauth.modelStatus(1);
        assert.equal(unauthMs.activeCliHarnessId, 'pi', 'the healthy HTTP text capability of pi survives');
        assert.equal(unauthMs.localDeploy?.healthy, true);
        const unauthHv = unauthMs.parserService?.channels?.hostCliVision;
        assert.equal(unauthHv?.selectedHarness, 'agy', 'vision soft-falls back to AGY');
        assert.ok(!unauthHv?.availableHarnesses?.includes('pi'), 'the unlogged-in pi is never vision-ready');
        const unauthPs = await unauth.parserStatus();
        assert.equal(unauthPs.channels?.hostCliVision?.selectedHarness, 'agy', 'parsers/status agrees');
        const unauthParsed = await unauth.parsePdf();
        assert.equal(unauthParsed.res.modelId, 'agy', 'the PDF soft-falls back to AGY');
        assert.equal(unauthParsed.entries.filter((e) => e.bin === 'pi').length, 0, 'pi never receives an image');

        // 6. R5 P1 counter-examples: NON-EMPTY auth.json + healthy HTTP text service,
        //    but the REAL `pi --version` probe prints "Session expired. Please log in"
        //    (exit 0 AND exit 1). The status endpoint must never report the
        //    session-expired pi as vision-ready and the PDF must agree: soft -> AGY,
        //    hard pin / pi-only -> no false pi readiness.
        for (const exitCode of [0, 1] as const) {
          const suffix = `expired-exit${exitCode}`;
          const expired = await createPiLocalDeployApp(suffix, {
            piLoggedIn: true,
            piVersion: { text: 'Session expired. Please log in', exitCode },
          });
          t.after(() => expired.close());
          await expired.saveLocalPi(true);

          // soft preference: pi stays the active HTTP TEXT engine; vision falls back
          for (const refresh of [1, 0] as const) {
            const ms = await expired.modelStatus(refresh);
            assert.equal(ms.activeCliHarnessId, 'pi', `${suffix}: refresh=${refresh}: the healthy HTTP text capability of pi survives`);
            assert.equal(ms.localDeploy?.healthy, true, `${suffix}: refresh=${refresh}: local model HTTP health unchanged`);
            const hv = ms.parserService?.channels?.hostCliVision;
            assert.equal(hv?.selectedHarness, 'agy', `${suffix}: refresh=${refresh}: a session-expired pi is never vision-ready`);
            assert.ok(!hv?.availableHarnesses?.includes('pi'), `${suffix}: refresh=${refresh}: no pi in the vision list`);
          }
          const expiredPs = await expired.parserStatus();
          assert.equal(expiredPs.channels?.hostCliVision?.selectedHarness, 'agy', `${suffix}: parsers/status agrees`);
          const expiredParsed = await expired.parsePdf();
          assert.equal(expiredParsed.res.modelId, 'agy', `${suffix}: the PDF agrees with the status and reaches AGY`);
          assert.equal(expiredParsed.entries.filter((e) => e.bin === 'pi').length, 0, `${suffix}: pi never receives an image`);

          // pi-only online (AGY + codex offline): no false "pi ready"
          await fs.writeFile(expired.agyOff, 'off');
          await fs.writeFile(expired.codexOff, 'off');
          const piOnlyMs = await expired.modelStatus(1);
          const piOnlyHv = piOnlyMs.parserService?.channels?.hostCliVision;
          assert.notEqual(piOnlyHv?.selectedHarness, 'pi', `${suffix}: pi-only never reports the session-expired pi as ready`);
          assert.ok(!(piOnlyHv?.availableHarnesses ?? []).includes('pi'), `${suffix}: pi-only vision list stays empty`);
          const piOnlyParsed = await expired.parsePdf();
          assert.notEqual(piOnlyParsed.res.modelId, 'pi', `${suffix}: the pi-only PDF never goes to the session-expired pi`);
          assert.equal(piOnlyParsed.entries.filter((e) => e.bin === 'pi').length, 0);

          // hard pin FIELDNOTES_VISION_CLI_HARNESS=pi: never falsely reported ready
          const pinned = await createPiLocalDeployApp(`${suffix}-pin`, {
            piLoggedIn: true,
            piVersion: { text: 'Session expired. Please log in', exitCode },
            extraEnv: { FIELDNOTES_VISION_CLI_HARNESS: 'pi' },
          });
          t.after(() => pinned.close());
          await pinned.saveLocalPi(false);
          const pinMs = await pinned.modelStatus(1);
          const pinHv = pinMs.parserService?.channels?.hostCliVision;
          assert.notEqual(pinHv?.selectedHarness, 'pi', `${suffix}: the env pin never selects a session-expired pi`);
          assert.notEqual(pinHv?.ready, true, `${suffix}: the env pin never reports a false ready for a session-expired pi`);
          const pinParsed = await pinned.parsePdf();
          assert.notEqual(pinParsed.res.modelId, 'pi', `${suffix}: the pinned PDF never reaches the session-expired pi`);
          assert.equal(pinParsed.entries.filter((e) => e.bin === 'pi').length, 0);
        }
      });

      it('(g2) R4 P1-2: after a concurrent models/status?refresh=1 + parsers/status race on an AGY-only warm-up, the active-CLI resolution AND the FIRST PDF right after the refresh already go to the recovered codex (zero stale-250ms window)', async (t) => {
        invalidateHostCliVisionStatusCache();
        const ctx = await createManagedCliApp(
          'concurrent-refresh',
          {},
          {},
          { codexOfflineAtStart: true },
        );
        t.after(() => ctx.close());

        // warm-up with ONLY agy online (codex offline from boot)
        const warm = await ctx.modelStatus(1);
        assert.equal(warm.activeCliHarnessId, 'agy');
        assert.equal(warm.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
        await new Promise((r) => setTimeout(r, 360));

        // codex recovers out of band; fire the refresh button's two reads CONCURRENTLY
        await fs.rm(ctx.codexOff, { force: true });
        await Promise.all([ctx.modelStatus(1), ctx.parserStatus()]);

        // the forced refresh committed codex ... and IMMEDIATELY afterwards (no 250ms
        // stale active-cli linger) every new read and the very first PDF agree on codex
        const active = await ctx.appInstance.modelRouter.resolveActiveCliHarnessId?.();
        assert.equal(active, 'codex', 'the stale active-cli cache must not survive the committed round');
        const { res, entries } = await ctx.parsePdf();
        assert.equal(res.provenance, 'host_cli_vision');
        assert.equal(res.modelId, 'codex', 'the FIRST PDF right after the concurrent refresh goes to codex');
        assert.equal(receiverOf(entries), 'codex', 'codex really received the page images');
        const ms = await ctx.modelStatus(0);
        assert.equal(ms.activeCliHarnessId, 'codex');
        const ps = await ctx.parserStatus();
        assert.equal(ps.channels?.hostCliVision?.selectedHarness, 'codex', 'a fresh parsers/status agrees too');
      });

      it('(g3) R4 P2-1: a late-finishing forced refresh A superseded by round B never mixes rounds - A OWN activeCliHarnessId / cliHarnesses and its parserService vision verdict all come from the committed B snapshot (no stitched stale-active + fresh-vision body)', async (t) => {
        invalidateHostCliVisionStatusCache();
        let gateHit = false;
        let enteredGate!: () => void;
        const gateEntered = new Promise<void>((resolve) => {
          enteredGate = resolve;
        });
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        let pauseArmed = false;
        const gatedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (pauseArmed) {
            pauseArmed = false;
            gateHit = true;
            enteredGate();
            await gate;
          }
          return fetch(input, init);
        }) as typeof fetch;
        const ctx = await createManagedCliApp('late-refresh', {}, {
          localFetchFn: gatedFetch,
        });
        t.after(() => ctx.close());

        // A: forced refresh whose local-model probe pauses mid-flight (codex+agy online)
        pauseArmed = true;
        const oldA = ctx.modelStatus(1);
        for (let i = 0; i < 1_000 && !gateHit; i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(gateHit, true, 'refresh A reached the paused local-model probe');
        await gateEntered;

        // switch the online CLI from codex to AGY while A is paused (NO binding change:
        // the configuration epoch stays, so only the probe-sequence fence can help)
        await fs.writeFile(ctx.codexOff, 'off');
        // B: a newer forced refresh for the SAME configuration commits the AGY verdict
        const newB = await ctx.modelStatus(1);
        assert.equal(newB.activeCliHarnessId, 'agy');
        assert.equal(newB.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');

        // release A: it finishes strictly AFTER B committed
        releaseGate();
        const respA = await oldA;

        // A's OWN response must be internally consistent - every field from the
        // committed B round, never a stitched old-active-slot + new-vision-list body
        assert.equal(respA.activeCliHarnessId, 'agy', 'A must not report the pre-switch codex slot');
        // the test app also brings up a healthy localDeploy loop, so pi is ready too;
        // what must NOT happen is a stale codex leaking back in as ready
        const readyIdsA = (respA.cliHarnesses ?? []).filter((h) => h.ready).map((h) => h.id);
        assert.ok(readyIdsA.includes('agy'), 'A reports the committed agy round as ready');
        assert.ok(!readyIdsA.includes('codex'), 'A must not report codex as a ready harness');
        assert.deepEqual(
          readyIdsA.filter((id) => id !== 'pi').sort(),
          ['agy'],
          'besides the healthy local pi slot, agy is the only ready harness',
        );
        const hvA = respA.parserService?.channels?.hostCliVision;
        assert.equal(hvA?.selectedHarness, 'agy', 'A vision selection comes from the committed round');
        assert.equal(hvA?.preferredHarness, respA.activeCliHarnessId, 'vision preference and active slot agree');
        assert.ok(!hvA?.availableHarnesses?.includes('codex'), 'no stale codex in the vision list');
        assert.equal(respA.probeDiagnostics?.stale, false);

        // and every later read + the first PDF stay on the committed AGY round
        const ms = await ctx.modelStatus(0);
        assert.equal(ms.activeCliHarnessId, 'agy');
        assert.equal(ms.parserService?.channels?.hostCliVision?.selectedHarness, 'agy');
        assert.equal(receiverOf((await ctx.parsePdf()).entries), 'agy');
      });

      it('(g3b) R5 P2: a forced refresh A that ALREADY COMMITTED its own round and is then superseded by B during the async DB re-check / parser alignment rebuilds its WHOLE response from the committed B snapshot (strictly self-consistent, both switch directions)', async (t) => {
        const runSupersededAfterCommit = async (
          label: string,
          direction: 'codex-to-agy' | 'agy-to-codex',
        ) => {
          invalidateHostCliVisionStatusCache();
          const ctx = await createManagedCliApp(
            label,
            {},
            {},
            direction === 'agy-to-codex' ? { codexOfflineAtStart: true } : {},
          );
          t.after(() => ctx.close());

          // warm-up round committed; remember the initial verdict
          const warm = await ctx.modelStatus(1);
          assert.equal(
            warm.activeCliHarnessId,
            direction === 'codex-to-agy' ? 'codex' : 'agy',
            `${direction}: warm-up baseline`,
          );

          // Pause A AFTER it committed its own round: gate the THIRD
          // readResetGeneration() call since arming (A's own start read, the
          // commit-time re-check inside runLiveProbes, then the async DB re-check
          // that follows the commit). The gate only delays the promise - no DB,
          // config, probe value or return content is touched.
          const router = ctx.appInstance.modelRouter as unknown as {
            readResetGeneration: () => Promise<number>;
            latestCommittedProbeSeq?: number;
          };
          const origReadResetGeneration = router.readResetGeneration.bind(
            ctx.appInstance.modelRouter,
          );
          let callsSinceArm = 0;
          let armGate = false;
          let gateHit = false;
          let enteredGate!: () => void;
          const gateEntered = new Promise<void>((resolve) => {
            enteredGate = resolve;
          });
          let releaseGate!: () => void;
          const gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          (router as { readResetGeneration: unknown }).readResetGeneration =
            async () => {
              if (armGate) {
                callsSinceArm += 1;
                if (callsSinceArm === 3) {
                  gateHit = true;
                  enteredGate();
                  await gate;
                }
              }
              return origReadResetGeneration();
            };

          armGate = true;
          const oldA = ctx.modelStatus(1);
          for (let i = 0; i < 2_000 && !gateHit; i += 1) {
            await new Promise((r) => setTimeout(r, 5));
          }
          assert.equal(
            gateHit,
            true,
            `${direction}: refresh A reached the gated async DB re-check`,
          );
          await gateEntered;
          // A really has committed its OWN round before being superseded
          assert.ok(
            (router.latestCommittedProbeSeq ?? 0) >= 2,
            `${direction}: A committed its own probe round before the pause`,
          );

          // switch the online CLI while A is paused (NO binding change: the config
          // epoch stays, so only the same-config probe-sequence fence can catch this)
          if (direction === 'codex-to-agy') {
            await fs.writeFile(ctx.codexOff, 'off');
          } else {
            await fs.rm(ctx.codexOff, { force: true });
          }
          // B: a newer forced refresh for the SAME configuration commits the flipped
          // verdict; wait for its HTTP 200 and parser agreement
          const expected = direction === 'codex-to-agy' ? 'agy' : 'codex';
          const newB = await ctx.modelStatus(1);
          assert.equal(newB.activeCliHarnessId, expected);
          assert.equal(
            newB.parserService?.channels?.hostCliVision?.selectedHarness,
            expected,
          );

          // release A: it resumes strictly AFTER B committed
          releaseGate();
          const respA = await oldA;
          (router as { readResetGeneration: unknown }).readResetGeneration =
            origReadResetGeneration;

          // A's OWN response is rebuilt from the committed B round: active CLI,
          // ready list and parser/vision verdict are strictly self-consistent and
          // never a stitched A-model-fields + B-parser-verdict body
          assert.equal(
            respA.activeCliHarnessId,
            expected,
            `${direction}: A must not report its own pre-switch verdict`,
          );
          const readyIdsA = (respA.cliHarnesses ?? [])
            .filter((h) => h.ready)
            .map((h) => h.id)
            .sort();
          const readyIdsB = (newB.cliHarnesses ?? [])
            .filter((h) => h.ready)
            .map((h) => h.id)
            .sort();
          assert.deepEqual(
            readyIdsA,
            readyIdsB,
            `${direction}: A's ready harness list equals the committed B round`,
          );
          assert.ok(
            readyIdsA.includes(expected),
            `${direction}: A reports the committed ${expected} round as ready`,
          );
          if (direction === 'codex-to-agy') {
            assert.ok(
              !readyIdsA.includes('codex'),
              'A must not report the switched-off codex as a ready harness',
            );
          }
          const hvA = respA.parserService?.channels?.hostCliVision;
          const hvB = newB.parserService?.channels?.hostCliVision;
          assert.equal(
            hvA?.selectedHarness,
            expected,
            `${direction}: A vision selection comes from the committed round`,
          );
          assert.equal(
            hvA?.preferredHarness,
            respA.activeCliHarnessId,
            `${direction}: vision preference and active slot agree`,
          );
          assert.deepEqual(
            hvA?.availableHarnesses,
            hvB?.availableHarnesses,
            `${direction}: A's vision list equals the committed B round`,
          );
          assert.equal(
            respA.probeDiagnostics?.stale,
            false,
            `${direction}: the rebuilt response is not stale`,
          );

          // and every later read + the first PDF stay on the committed round
          const ms = await ctx.modelStatus(0);
          assert.equal(ms.activeCliHarnessId, expected);
          assert.equal(ms.parserService?.channels?.hostCliVision?.selectedHarness, expected);
          assert.equal(receiverOf((await ctx.parsePdf()).entries), expected);
        };

        await runSupersededAfterCommit('late-after-commit-mix', 'codex-to-agy');
        await runSupersededAfterCommit('late-after-commit-reverse', 'agy-to-codex');
      });
    });
  });
});
