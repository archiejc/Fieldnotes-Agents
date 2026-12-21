import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { eq } from 'drizzle-orm';
import type {
  HealthResponse,
  ModelOnboardingStatus,
  ParserServiceStatus,
} from '../../src/domain/apiTypes';
import { createApp } from '../app';
import { createDatabase, schema } from '../db/client';
import { createBlobStorage } from '../storage/blobStorage';
import { createParsersRouter } from '../routes/parsers';
import {
  DEFAULT_PP_STRUCTURE_BATCH_SIZE,
  DEFAULT_PP_STRUCTURE_TIMEOUT_MS,
  extractPPStructureBlocksFromPages,
  getPPStructureServiceStatus,
  getUnifiedParserServiceStatus,
  isPage1CoverOrLogoFigure,
  isValidFormulaExpression,
  postJsonWithNodeHttp,
  PPStructureV3DocumentParser,
  resolveParserAcceleratorMode,
  tryRemotePaddleXPStructureV3,
  type PositionedPdfLine,
} from './ppStructureV3Parser';
import { GeminiNativeModalityParser } from './modalityParser';
import { multimodalSlicerSkill } from '../skills/multimodal-slicer/handler';
import type { ModelRouterInterface } from '../skills/types';

function buildMinimalPdf(lines: string[]): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const cmds: string[] = ['BT', '/F1 10 Tf'];
  let y = 740;
  for (const ln of lines) {
    const escaped = ln.replace(/([()\\])/g, '\\$1');
    cmds.push(`1 0 0 1 54 ${y} Tm (${escaped}) Tj`);
    y -= 22;
  }
  cmds.push('ET');
  const stream = cmds.join('\n');
  const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`);
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const page1Id = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${page1Id} 0 R] /Count 1 >>`;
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

function buildTinyWav(durationSec = 1): Buffer {
  const sampleRate = 8000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 14000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

function buildMinimalMp4(durationSec = 3): Buffer {
  const header = Buffer.alloc(28);
  header.writeUInt32BE(header.length, 0);
  header.write('mvhd', 4, 'ascii');
  header.writeUInt8(0, 8);
  header.writeUInt32BE(1_000, 20);
  header.writeUInt32BE(durationSec * 1_000, 24);

  const movie = Buffer.alloc(8);
  movie.writeUInt32BE(movie.length + header.length, 0);
  movie.write('moov', 4, 'ascii');
  return Buffer.concat([movie, header]);
}

// Valid 1x1 PNG buffer
const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

function createZeroKeyRouter(overrides?: Partial<ModelRouterInterface>): ModelRouterInterface {
  return {
    async isSlotConfigured() {
      return false;
    },
    async getSlotProviderKind() {
      return null;
    },
    async getOnboardingStatus() {
      throw new Error('Not needed in zero-key unit test');
    },
    async generateStructured() {
      throw new Error('Zero-key router should not be called');
    },
    async embedTexts() {
      throw new Error('Embedding not configured');
    },
    ...overrides,
  };
}

test('1. Mock Docker PP-StructureV3 multi-page batching, Markdown tables, LaTeX formulas, figure crops, Page 1 cover filtering & /parsers/status', async (t) => {
  const receivedBatches: Array<{ startPage?: number; endPage?: number; fileType?: number }> = [];
  const sampleCropUri = `data:image/png;base64,${TINY_PNG_BUF.toString('base64')}`;

  const mockDocker = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          version: '3.0.0-docker-test',
          capabilities: {
            layout: true,
            tableMarkdown: true,
            formulaLatex: true,
            figureCrop: true,
            page1CoverFilter: true,
          },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/layout-parsing') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as {
          fileType?: number;
          startPage?: number;
          endPage?: number;
        };
        receivedBatches.push({
          fileType: body.fileType,
          startPage: body.startPage,
          endPage: body.endPage,
        });

        // Simulate a 9-page PDF parsed in batches (1..4, 5..8, 9..9)
        const totalPages = 9;
        const start = Math.max(1, body.startPage ?? 1);
        const end = Math.min(totalPages, body.endPage ?? totalPages);
        const parsedPages: number[] = [];
        const layoutParsingResults: Array<Record<string, unknown>> = [];

        for (let p = start; p <= end; p++) {
          parsedPages.push(p);
          const blocks: Array<Record<string, unknown>> = [];
          if (p === 1) {
            // Page 1 cover thumbnail (top-right corner) -> MUST be filtered!
            blocks.push({
              block_label: 'image',
              block_content: 'Elsevier Journal Cover',
              block_bbox: [800, 40, 950, 210],
              block_order: 0,
              crop_uri: sampleCropUri,
            });
            // Page 1 prose falsely tagged as formula -> MUST be downgraded to paragraph, NOT formula!
            blocks.push({
              block_label: 'formula',
              block_content:
                'Urban morphology regionalization captures how street blocks assemble into coherent districts across cities.',
              block_bbox: [80, 260, 900, 320],
              block_order: 1,
            });
            // Valid LaTeX equation -> MUST be kept as formula
            blocks.push({
              block_label: 'formula',
              block_content: '$$E(d) = \\frac{I_0 \\cos(\\theta)}{d^2}$$',
              latex: 'E(d) = \\frac{I_0 \\cos(\\theta)}{d^2}',
              block_bbox: [150, 360, 820, 430],
              block_order: 2,
            });
            // Captioned Page 1 Figure 1 with cropUri -> MUST be preserved!
            blocks.push({
              block_label: 'figure',
              block_content: 'Figure 1: Spatial illuminance contour around Lamp #07.',
              figure_caption: 'Figure 1: Spatial illuminance contour around Lamp #07.',
              block_bbox: [100, 520, 880, 920],
              block_order: 3,
              crop_uri: sampleCropUri,
            });
          } else if (p === 5) {
            // Page 5 HTML table -> MUST be converted to GFM pipe table with zero stubs
            blocks.push({
              block_label: 'table',
              block_content:
                '<table><tr><th>Model</th><th>NMI</th><th>F1</th></tr><tr><td>RA-HGNN</td><td>0.842</td><td>0.881</td></tr></table>',
              block_bbox: [90, 200, 900, 620],
              block_order: 0,
            });
          } else if (p === 9) {
            blocks.push({
              block_label: 'paragraph_title',
              block_content: '5. Conclusion',
              block_bbox: [90, 120, 500, 170],
              block_order: 0,
            });
            blocks.push({
              block_label: 'text',
              block_content:
                'Replacing the oxidized relay contactor restored 16.5 lux illuminance and rebounded evening pedestrian flow to 61 per hour.',
              block_bbox: [90, 200, 900, 360],
              block_order: 1,
            });
          } else {
            blocks.push({
              block_label: 'text',
              block_content: `Analytical field findings documented on page ${p} with verified photometric sensor telemetry and pedestrian counts.`,
              block_bbox: [90, 200, 900, 340],
              block_order: 0,
            });
          }

          layoutParsingResults.push({
            pageNo: p,
            prunedResult: {
              width: 1000,
              height: 1400,
              parsing_res_list: blocks,
            },
          });
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            totalPages,
            parsedPages,
            provenance: 'pp_structure_v3_docker',
            result: { layoutParsingResults },
          }),
        );
      });
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => mockDocker.listen(0, '127.0.0.1', resolve));
  t.after(() => mockDocker.close());
  const dockerPort = (mockDocker.address() as { port: number }).port;
  const dockerUrl = `http://127.0.0.1:${dockerPort}`;

  // 1a. Verify getPPStructureServiceStatus (healthy, disabled, unreachable)
  const healthyStatus = await getPPStructureServiceStatus({
    FIELDNOTES_PP_STRUCTURE_URL: dockerUrl,
  });
  assert.equal(healthyStatus.mode, 'pp_structure_v3_docker');
  assert.equal(healthyStatus.healthy, true);
  assert.equal(healthyStatus.reachable, true);
  assert.equal(healthyStatus.capabilities.figureCrop, true);

  const disabledStatus = await getPPStructureServiceStatus({
    FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
  });
  assert.equal(disabledStatus.mode, 'builtin_local');
  assert.equal(disabledStatus.healthy, false);
  assert.equal(disabledStatus.endpoint, null);

  // 1b. Verify createParsersRouter GET /parsers/status
  const miniApp = express();
  miniApp.use('/api', createParsersRouter({ env: { FIELDNOTES_PP_STRUCTURE_URL: dockerUrl } }));
  const routeServer = http.createServer(miniApp);
  await new Promise<void>((resolve) => routeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => routeServer.close());
  const routePort = (routeServer.address() as { port: number }).port;
  const routeRes = await fetch(`http://127.0.0.1:${routePort}/api/parsers/status`);
  assert.equal(routeRes.status, 200);
  const routeJson = (await routeRes.json()) as { mode: string; healthy: boolean };
  assert.equal(routeJson.mode, 'pp_structure_v3_docker');
  assert.equal(routeJson.healthy, true);

  // 1c. Parse PDF with page batching (batchSize=4 across 9 pages -> 3 batches)
  const prevUrl = process.env.FIELDNOTES_PP_STRUCTURE_URL;
  const prevBatch = process.env.FIELDNOTES_PP_STRUCTURE_BATCH_SIZE;
  process.env.FIELDNOTES_PP_STRUCTURE_URL = dockerUrl;
  process.env.FIELDNOTES_PP_STRUCTURE_BATCH_SIZE = '4';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_URL;
    else process.env.FIELDNOTES_PP_STRUCTURE_URL = prevUrl;
    if (prevBatch === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_BATCH_SIZE;
    else process.env.FIELDNOTES_PP_STRUCTURE_BATCH_SIZE = prevBatch;
  });

  const parser = new PPStructureV3DocumentParser();
  const pdfBuf = buildMinimalPdf(['East Alley Field Report']);
  const result = await parser.parse(
    {
      projectId: 'proj-docker',
      sourceId: 'src-docker-01',
      title: 'East Alley Multi-Page Study',
      filename: 'east_alley_9p.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
  );

  assert.equal(receivedBatches.length, 3, 'Expected 3 batches for 9 pages at batchSize=4');
  assert.deepEqual(
    receivedBatches.map((b) => [b.startPage, b.endPage]),
    [
      [1, 4],
      [5, 8],
      [9, 9],
    ],
  );
  assert.equal(result.provenance, 'pp_structure_v3_docker');
  assert.ok(
    result.anchors.every((a) => a.structuredPayloadJson?.parserProvenance === 'pp_structure_v3_docker'),
    'Every anchor from Docker service must record parserProvenance="pp_structure_v3_docker"',
  );

  // Page 1 Elsevier cover thumbnail filtered out, captioned Figure 1 preserved with cropUri
  const figAnchors = result.anchors.filter((a) => a.anchorKind === 'figure');
  assert.equal(figAnchors.length, 1);
  assert.match(figAnchors[0]!.rawText, /Figure 1/);
  assert.equal(figAnchors[0]!.structuredPayloadJson?.cropUri, sampleCropUri);

  // Prose formula downgraded to paragraph; genuine LaTeX formula kept
  const formulaAnchors = result.anchors.filter((a) => a.anchorKind === 'formula');
  assert.equal(formulaAnchors.length, 1);
  assert.equal(formulaAnchors[0]!.structuredPayloadJson?.latex, 'E(d) = \\frac{I_0 \\cos(\\theta)}{d^2}');
  assert.ok(
    result.anchors.some(
      (a) => a.anchorKind === 'paragraph' && a.rawText.includes('Urban morphology regionalization'),
    ),
    'False-positive prose formula should be preserved as paragraph prose',
  );

  // Page 5 HTML table converted to Markdown pipe table with zero stub text
  const tableAnchors = result.anchors.filter((a) => a.anchorKind === 'table');
  assert.equal(tableAnchors.length, 1);
  assert.equal(tableAnchors[0]!.pageNo, 5);
  assert.match(tableAnchors[0]!.structuredPayloadJson?.markdownTable ?? '', /\| RA-HGNN \| 0\.842 \| 0\.881 \|/);
  assert.equal(
    result.anchors.some((a) => JSON.stringify(a).includes('Extracted Table Region')),
    false,
    'Must never emit "Extracted Table Region"',
  );

  // Page 9 conclusion reached through batch 3
  assert.ok(result.anchors.some((a) => a.pageNo === 9 && /oxidized relay contactor/i.test(a.rawText)));
});

test('2. Page 1 cover/logo filter, formula validation & zero "Extracted Table Region" stubs in built-in local extractor', () => {
  // Page 1 cover/logo filter checks
  assert.equal(isPage1CoverOrLogoFigure(1, { x: 6, y: 4, w: 12, h: 12 }, '', false), true);
  assert.equal(isPage1CoverOrLogoFigure(1, { x: 78, y: 5, w: 15, h: 19 }, '', false), true);
  assert.equal(isPage1CoverOrLogoFigure(1, { x: 30, y: 40, w: 28, h: 18 }, 'ScienceDirect Logo', false), true);
  assert.equal(isPage1CoverOrLogoFigure(1, { x: 40, y: 50, w: 10, h: 10 }, '', false), true);
  // Preserves substantial uncaptioned mid-page figure (matches pdfCurationUpgrade.test.ts Test 1)
  assert.equal(isPage1CoverOrLogoFigure(1, { x: 64, y: 60, w: 28, h: 18 }, '', false), false);
  // Preserves explicitly captioned Page 1 figure
  assert.equal(
    isPage1CoverOrLogoFigure(1, { x: 10, y: 20, w: 72, h: 24 }, 'Figure 1: System Architecture.', true),
    false,
  );

  // Formula validation checks
  assert.equal(isValidFormulaExpression('E(d) = I_0 * cos(theta) / d^2 (1)'), true);
  assert.equal(isValidFormulaExpression('\\frac{NIR - R}{NIR + R}'), true);
  assert.equal(
    isValidFormulaExpression('We evaluate multi-scale urban morphology across all 12 districts (1)'),
    false,
  );
  assert.equal(
    isValidFormulaExpression('我们提出了一种基于异构图神经网络的城市形态分析方法 (1)'),
    false,
  );

  // Built-in extractor must never emit "Extracted Table Region" even when table has zero/single-span rows
  const lines: PositionedPdfLine[] = [
    {
      pageNo: 1,
      text: 'Table 1: Empty summary table without separate cell spans.',
      x: 10,
      y: 28,
      w: 75,
      h: 2,
      fontSize: 10,
      spans: [{ text: 'Table 1: Empty summary table without separate cell spans.', x: 10, y: 28, w: 75, h: 2, fontSize: 10 }],
    },
    {
      pageNo: 1,
      text: 'We evaluate multi-scale urban morphology across all 12 districts (1)',
      x: 10,
      y: 42,
      w: 78,
      h: 2,
      fontSize: 10,
      spans: [{ text: 'We evaluate multi-scale urban morphology across all 12 districts (1)', x: 10, y: 42, w: 78, h: 2, fontSize: 10 }],
    },
  ];
  const blocks = extractPPStructureBlocksFromPages(
    [lines],
    [
      [
        { x: 6, y: 4, w: 12, h: 12 }, // Elsevier logo -> filtered
        { x: 64, y: 60, w: 28, h: 18 }, // Mid-page diagram -> preserved
      ],
    ],
  );
  assert.equal(
    blocks.some((b) => JSON.stringify(b).includes('Extracted Table Region')),
    false,
    'Built-in table reconstruction must never emit "Extracted Table Region"',
  );
  assert.equal(
    blocks.filter((b) => b.kind === 'formula').length,
    0,
    'Prose sentence ending in (1) must not be classified as a formula',
  );
  const figs = blocks.filter((b) => b.kind === 'figure');
  assert.equal(figs.length, 1);
  assert.deepEqual(figs[0]!.bbox, { x: 64, y: 60, w: 28, h: 18 });
});

test('3. Graceful builtin_local fallback when Docker is offline & zero API keys across PDF, PNG, WAV, MP4', async (t) => {
  const prevUrl = process.env.FIELDNOTES_PP_STRUCTURE_URL;
  const prevHostVision = process.env.FIELDNOTES_HOST_CLI_VISION;
  process.env.FIELDNOTES_PP_STRUCTURE_URL = 'disabled';
  process.env.FIELDNOTES_HOST_CLI_VISION = 'disabled';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_URL;
    else process.env.FIELDNOTES_PP_STRUCTURE_URL = prevUrl;
    if (prevHostVision === undefined) delete process.env.FIELDNOTES_HOST_CLI_VISION;
    else process.env.FIELDNOTES_HOST_CLI_VISION = prevHostVision;
  });

  const zeroRouter = createZeroKeyRouter();

  // 3a. Minimal PDF succeeds locally without ModelNotConfiguredError
  const pdfParser = new PPStructureV3DocumentParser();
  const minPdf = buildMinimalPdf(['East Alley short scan note.']);
  const pdfRes = await pdfParser.parse(
    {
      projectId: 'proj-off',
      sourceId: 'src-pdf-min',
      title: 'Minimal Scan',
      filename: 'minimal.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: minPdf,
    },
    { modelRouter: zeroRouter },
  );
  assert.equal(pdfRes.provenance, 'builtin_local');
  assert.ok(pdfRes.anchors.length >= 1);

  // 3b. Image, Audio, Video succeed locally with GeminiNativeModalityParser under zero API keys
  const mediaParser = new GeminiNativeModalityParser();

  const pngRes = await mediaParser.parse(
    {
      projectId: 'proj-off',
      sourceId: 'src-img-01',
      title: 'Alley Photo',
      filename: 'alley.png',
      mimeType: 'image/png',
      modality: 'image',
      buffer: TINY_PNG_BUF,
    },
    { modelRouter: zeroRouter },
  );
  assert.equal(pngRes.provenance, 'builtin_local');
  assert.equal(pngRes.anchors[0]?.anchorKind, 'image_region');
  assert.equal(pngRes.anchors[0]?.locator, 'Box #1 · Full Frame');

  const wavRes = await mediaParser.parse(
    {
      projectId: 'proj-off',
      sourceId: 'src-aud-01',
      title: 'Relay Hum',
      filename: 'relay.wav',
      mimeType: 'audio/wav',
      modality: 'audio',
      buffer: buildTinyWav(1.5),
    },
    { modelRouter: zeroRouter },
  );
  assert.equal(wavRes.provenance, 'builtin_local');
  assert.equal(wavRes.anchors[0]?.anchorKind, 'audio_segment');
  assert.ok(wavRes.durationSec !== null && Math.abs(wavRes.durationSec - 1.5) < 0.05);
  assert.equal(wavRes.waveform?.length, 24);

  const mp4Res = await mediaParser.parse(
    {
      projectId: 'proj-off',
      sourceId: 'src-vid-01',
      title: 'Walkthrough Clip',
      filename: 'walkthrough.mp4',
      mimeType: 'video/mp4',
      modality: 'video',
      buffer: buildMinimalMp4(3),
    },
    { modelRouter: zeroRouter },
  );
  assert.equal(mp4Res.provenance, 'builtin_local');
  assert.equal(mp4Res.durationSec, 3);
  assert.equal(mp4Res.anchors[0]?.anchorKind, 'video_keyframe');
});

test('4. Zero-API-key multimodalSlicerSkill.run() ingests binary PDF & PNG cleanly and records parserProvenance', async (t) => {
  const prevUrl = process.env.FIELDNOTES_PP_STRUCTURE_URL;
  const prevHostVision = process.env.FIELDNOTES_HOST_CLI_VISION;
  process.env.FIELDNOTES_PP_STRUCTURE_URL = 'disabled';
  process.env.FIELDNOTES_HOST_CLI_VISION = 'disabled';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_URL;
    else process.env.FIELDNOTES_PP_STRUCTURE_URL = prevUrl;
    if (prevHostVision === undefined) delete process.env.FIELDNOTES_HOST_CLI_VISION;
    else process.env.FIELDNOTES_HOST_CLI_VISION = prevHostVision;
  });

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fn-zero-key-slicer-'));
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = createBlobStorage({ blobsDir: path.join(tmpDir, 'blobs') });
  t.after(async () => {
    await dbCtx.close();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const projectId = 'proj-zero-key';
  const now = new Date();
  await dbCtx.db.insert(schema.projects).values({
    id: projectId,
    title: 'Zero-Key Multimodal Test',
    description: 'Testing zero-API-key binary ingestion',
    caseDossierTitle: 'Zero-Key Case',
    isCase04Seed: false,
    isActive: true,
    activeStage: 'sources',
    activeLensId: null,
    ontologyColdStart: true,
    schemaVersion: 1,
    uiStateJson: {},
    createdAt: now,
    updatedAt: now,
  });

  // Router with NO API keys configured, and an embedding mock that throws (to verify graceful catch)
  const zeroRouter = createZeroKeyRouter({
    async isSlotConfigured(slot) {
      return slot === 'embedding';
    },
    async embedTexts() {
      throw new Error('Custom mock embedder failure');
    },
  });

  const richPdf = buildMinimalPdf([
    '1. Introduction',
    'Urban alley lighting reliability directly governs nighttime pedestrian route choice and safety perception across East Alley.',
    'Field measurements revealed severe illuminance drop below 1.8 lux near Lamp #07 after 21:00 every evening.',
    'Residents consistently detoured onto South Commercial Street despite closed maintenance tickets in the municipal log.',
    'Sensor telemetry and acoustic checks at Relay Cabinet R-04 showed repeated switching clicks without load latch.',
    'Table 1: Nighttime illuminance measurements across alley checkpoints.',
    'Checkpoint    Lux_Mean    Pedestrians_hr',
    'North_Entry   14.2        68',
    'Lamp_07       1.8         9',
    'E(d) = I_0 * cos(theta) / d^2   (1)',
    'The quantitative contrast confirms that darkness suppresses through-alley footfall by 86 percent during evening hours.',
    'Daytime visual inspection failed to reproduce the fault because photocell R-04 remained bypassed before dusk.',
    'Post-repair evening counts showed pedestrian flow rebounding from 9 per hour to 61 per hour within three nights.',
  ]);

  const pdfOut = await multimodalSlicerSkill.run(
    {
      title: 'Zero-Key Photometric PDF',
      filename: 'photometric.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      fileBase64: richPdf.toString('base64'),
      persistMessage: true,
    },
    {
      db: dbCtx.db,
      blobStorage,
      modelRouter: zeroRouter,
      projectId,
    },
  );

  assert.equal(pdfOut.source.modality, 'document');
  assert.ok(pdfOut.slices.length >= 2, `Expected >=2 slices from zero-key PDF, got ${pdfOut.slices.length}`);
  assert.equal(
    pdfOut.slices.some((s) => JSON.stringify(s).includes('Extracted Table Region')),
    false,
  );

  const pngOut = await multimodalSlicerSkill.run(
    {
      title: 'Zero-Key Alley Photo',
      filename: 'alley_photo.png',
      mimeType: 'image/png',
      modality: 'image',
      fileBase64: TINY_PNG_BUF.toString('base64'),
      persistMessage: true,
    },
    {
      db: dbCtx.db,
      blobStorage,
      modelRouter: zeroRouter,
      projectId,
    },
  );

  assert.equal(pngOut.source.modality, 'image');
  assert.equal(pngOut.slices.length, 1);

  // Verify parserProvenance was recorded in agent_skill_runs.outputSummaryJson
  const skillRuns = await dbCtx.db
    .select()
    .from(schema.agentSkillRuns)
    .where(eq(schema.agentSkillRuns.projectId, projectId));
  assert.equal(skillRuns.length, 2);
  for (const run of skillRuns) {
    const outSummary = run.outputSummaryJson as Record<string, unknown>;
    assert.equal(outSummary.parserProvenance, 'builtin_local');
  }

  // Also test host CLI harness (`claude_cli` on `fast_extract`, no `multimodal_ingest`) falling back cleanly on batch failure
  let fastExtractCalled = 0;
  const cliHarnessRouter = createZeroKeyRouter({
    async isSlotConfigured(slot) {
      return slot === 'fast_extract';
    },
    async getSlotProviderKind(slot) {
      return slot === 'fast_extract' ? 'claude_cli' : null;
    },
    async generateStructured() {
      fastExtractCalled += 1;
      throw new Error('Simulated CLI harness transient failure');
    },
  });

  const cliFallbackOut = await multimodalSlicerSkill.run(
    {
      title: 'CLI Harness Fallback PNG',
      filename: 'cli_fallback.png',
      // Reuse the same image to compare parser paths while preserving the zero-key result.
      duplicatePolicy: 'keep_both',
      mimeType: 'image/png',
      modality: 'image',
      fileBase64: TINY_PNG_BUF.toString('base64'),
      persistMessage: false,
    },
    {
      db: dbCtx.db,
      blobStorage,
      modelRouter: cliHarnessRouter,
      projectId,
    },
  );
  assert.equal(fastExtractCalled, 1, 'Expected claude_cli fast_extract to be attempted for binary image');
  assert.equal(cliFallbackOut.slices.length, 1, 'Expected clean deterministic fallback after batch failure');
  assert.notEqual(cliFallbackOut.source.id, pngOut.source.id);
});

test('5. Defaults FIELDNOTES_PP_STRUCTURE_BATCH_SIZE to 2, honors explicit batch size 4, and handles abort/timeout cleanly over node:http', async (t) => {
  assert.equal(DEFAULT_PP_STRUCTURE_BATCH_SIZE, 2);
  assert.equal(DEFAULT_PP_STRUCTURE_TIMEOUT_MS, 600_000);

  const receivedBatches: Array<[number | undefined, number | undefined]> = [];
  let hangMode = false;
  const pendingSockets = new Set<import('node:net').Socket>();

  const mockDocker = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, ready: true, version: '3.2.2-test' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/layout-parsing') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        if (hangMode) {
          // Intentionally never respond so AbortController / socket timeout exercises cancellation
          return;
        }
        const body = JSON.parse(raw) as { startPage?: number; endPage?: number };
        receivedBatches.push([body.startPage, body.endPage]);

        const totalPages = 5;
        const start = Math.max(1, body.startPage ?? 1);
        const end = Math.min(totalPages, body.endPage ?? totalPages);
        const parsedPages: number[] = [];
        const layoutParsingResults: Array<Record<string, unknown>> = [];

        for (let p = start; p <= end; p++) {
          parsedPages.push(p);
          layoutParsingResults.push({
            pageNo: p,
            prunedResult: {
              width: 1000,
              height: 1400,
              parsing_res_list: [
                {
                  block_label: 'text',
                  block_content: `Verified analytical findings extracted from page ${p} of the 5-page corpus.`,
                  block_bbox: [80, 120, 900, 320],
                  block_order: 0,
                },
              ],
            },
          });
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            totalPages,
            parsedPages,
            provenance: 'pp_structure_v3_docker',
            result: { layoutParsingResults },
          }),
        );
      });
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  mockDocker.on('connection', (sock) => {
    pendingSockets.add(sock);
    sock.on('close', () => pendingSockets.delete(sock));
  });

  await new Promise<void>((resolve) => mockDocker.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const sock of pendingSockets) {
      sock.destroy();
    }
    mockDocker.close();
  });

  const dockerUrl = `http://127.0.0.1:${(mockDocker.address() as { port: number }).port}`;
  const pdfBuf = buildMinimalPdf(['Five page test document line.']);

  // 5a. Default batch size = 2 on a 5-page PDF -> [1,2], [3,4], [5,5]
  receivedBatches.length = 0;
  const defaultRes = await tryRemotePaddleXPStructureV3(
    {
      projectId: 'proj-batch-default',
      sourceId: 'src-5p',
      title: 'Five Page Study',
      filename: 'five_pages.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
    { FIELDNOTES_PP_STRUCTURE_URL: dockerUrl },
  );
  assert.ok(defaultRes);
  assert.deepEqual(receivedBatches, [
    [1, 2],
    [3, 4],
    [5, 5],
  ]);

  // 5b. Explicit FIELDNOTES_PP_STRUCTURE_BATCH_SIZE=4 -> [1,4], [5,5]
  receivedBatches.length = 0;
  const explicitRes = await tryRemotePaddleXPStructureV3(
    {
      projectId: 'proj-batch-4',
      sourceId: 'src-5p',
      title: 'Five Page Study',
      filename: 'five_pages.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
    {
      FIELDNOTES_PP_STRUCTURE_URL: dockerUrl,
      FIELDNOTES_PP_STRUCTURE_BATCH_SIZE: '4',
    },
  );
  assert.ok(explicitRes);
  assert.deepEqual(receivedBatches, [
    [1, 4],
    [5, 5],
  ]);

  // 5c. Direct postJsonWithNodeHttp AbortSignal cancellation & timeout fallback in PPStructureV3DocumentParser
  hangMode = true;
  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(), 80);
  await assert.rejects(
    () =>
      postJsonWithNodeHttp({
        url: `${dockerUrl}/layout-parsing`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'Zm9v', fileType: 0 }),
        timeoutMs: 10_000,
        signal: abortCtrl.signal,
      }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );

  const prevUrl = process.env.FIELDNOTES_PP_STRUCTURE_URL;
  const prevTimeout = process.env.FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS;
  process.env.FIELDNOTES_PP_STRUCTURE_URL = dockerUrl;
  process.env.FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS = '1000';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_URL;
    else process.env.FIELDNOTES_PP_STRUCTURE_URL = prevUrl;
    if (prevTimeout === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS;
    else process.env.FIELDNOTES_PP_STRUCTURE_TIMEOUT_MS = prevTimeout;
  });

  const parser = new PPStructureV3DocumentParser();
  const fallbackRes = await parser.parse(
    {
      projectId: 'proj-timeout-fallback',
      sourceId: 'src-hang',
      title: 'Timeout Fallback Study',
      filename: 'hang_fallback.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
  );
  assert.equal(
    fallbackRes.provenance,
    'builtin_local',
    'Timeout over node:http transport must cleanly fall back to builtin_local',
  );
  assert.ok(fallbackRes.anchors.length >= 1);
});

test('6. GPU /health telemetry parsing upgrades adaptive batch size (2 -> 6) and runs remaining batches concurrently (concurrency=2) while preserving ascending page order', async (t) => {
  const receivedBatches: Array<{ startPage?: number; endPage?: number }> = [];
  let activeInflightBatches = 0;
  let maxObservedConcurrentBatches = 0;

  const mockGpuServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          status: 'ready',
          version: '3.0.0-gpu',
          serviceVersion: '3.0.0-gpu',
          device: 'gpu',
          gpuAvailable: true,
          gpuName: 'NVIDIA A100-SXM4-40GB',
          recommendedBatchSize: 6,
          maxConcurrency: 2,
          authRequired: false,
          capabilities: {
            layout: true,
            tableMarkdown: true,
            formulaLatex: true,
            figureCrop: true,
            page1CoverFilter: true,
          },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/layout-parsing') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { startPage?: number; endPage?: number };
        receivedBatches.push({ startPage: body.startPage, endPage: body.endPage });

        activeInflightBatches += 1;
        if (activeInflightBatches > maxObservedConcurrentBatches) {
          maxObservedConcurrentBatches = activeInflightBatches;
        }

        const totalPages = 18;
        const start = Math.max(1, body.startPage ?? 1);
        const end = Math.min(totalPages, body.endPage ?? totalPages);
        // Intentionally delay middle batch [7..12] longer than [13..18] to prove strict ascending page ordering!
        const delayMs = start === 7 ? 75 : start === 13 ? 15 : 5;

        setTimeout(() => {
          activeInflightBatches -= 1;
          const parsedPages: number[] = [];
          const layoutParsingResults: Array<Record<string, unknown>> = [];

          for (let p = start; p <= end; p++) {
            parsedPages.push(p);
            layoutParsingResults.push({
              pageNo: p,
              prunedResult: {
                width: 1000,
                height: 1400,
                parsing_res_list: [
                  {
                    block_label: 'text',
                    block_content: `GPU accelerated photometric observation on page ${String(p).padStart(2, '0')} verifying spatial order integrity.`,
                    block_bbox: [80, 140, 900, 320],
                    block_order: 0,
                  },
                ],
              },
            });
          }

          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              ok: true,
              totalPages,
              parsedPages,
              provenance: 'pp_structure_v3_docker',
              result: { layoutParsingResults },
            }),
          );
        }, delayMs);
      });
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => mockGpuServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockGpuServer.close());
  const gpuUrl = `http://127.0.0.1:${(mockGpuServer.address() as { port: number }).port}`;

  const gpuEnv = {
    FIELDNOTES_PP_STRUCTURE_URL: gpuUrl,
  };

  // 6a. Verify GPU /health telemetry fields in getPPStructureServiceStatus & getUnifiedParserServiceStatus
  const status = await getPPStructureServiceStatus(gpuEnv);
  assert.equal(status.mode, 'pp_structure_v3_docker');
  assert.equal(status.healthy, true);
  assert.equal(status.device, 'gpu');
  assert.equal(status.gpuAvailable, true);
  assert.equal(status.gpuName, 'NVIDIA A100-SXM4-40GB');
  assert.equal(status.recommendedBatchSize, 6);
  assert.equal(status.maxConcurrency, 2);
  assert.equal(status.activeAccelerator, 'pp_structure_gpu');
  assert.equal(status.channels?.ppStructure?.device, 'gpu');
  assert.equal(status.channels?.ppStructure?.gpuName, 'NVIDIA A100-SXM4-40GB');

  // 6b. Verify adaptive batch size (6) + concurrent batch execution (concurrency 2) + exact ascending page order
  const pdfBuf = buildMinimalPdf(['Eighteen page GPU study']);
  const directGpu = await tryRemotePaddleXPStructureV3(
    {
      projectId: 'proj-gpu',
      sourceId: 'src-gpu-18p',
      title: '18-Page GPU Study',
      filename: 'gpu_18p.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
    gpuEnv,
  );
  assert.ok(directGpu);
  assert.equal(directGpu.device, 'gpu');
  assert.equal(directGpu.batchSizeUsed, 6);
  assert.equal(directGpu.concurrencyUsed, 2);
  assert.ok(directGpu.elapsedMs >= 1);
  assert.equal(receivedBatches.length, 3, 'Expected 3 batches of 6 pages across 18 pages');
  assert.deepEqual(
    receivedBatches.map((b) => [b.startPage, b.endPage]),
    [
      [1, 6],
      [7, 12],
      [13, 18],
    ],
  );
  assert.equal(
    maxObservedConcurrentBatches,
    2,
    'Remaining batches [7..12] and [13..18] must execute concurrently (concurrency=2)',
  );

  const pageOrder = directGpu.blocks.map((b) => b.pageNo);
  assert.deepEqual(
    pageOrder,
    Array.from({ length: 18 }, (_, i) => i + 1),
    'Concurrent out-of-order batch completions must be reassembled in strict ascending page order 1..18',
  );

  // 6c. Verify PPStructureV3DocumentParser stamps GPU provenance & telemetry onto result and anchors
  const gpuParser = new PPStructureV3DocumentParser({ env: gpuEnv });
  const parsedRes = await gpuParser.parse(
    {
      projectId: 'proj-gpu',
      sourceId: 'src-gpu-doc',
      title: 'GPU Scheduled Study',
      filename: 'gpu_scheduled.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
  );
  assert.equal(parsedRes.parserMode, 'pp_structure_v3_gpu');
  assert.equal(parsedRes.accelerator, 'pp_structure_gpu');
  assert.equal(parsedRes.fallbackUsed, false);
  assert.equal(parsedRes.fallbackReason, null);
  assert.deepEqual(parsedRes.attemptedChain, ['pp_structure_gpu']);
  assert.ok((parsedRes.elapsedMs ?? 0) >= 1);
  assert.equal(parsedRes.anchors.length, 18);
  assert.ok(
    parsedRes.anchors.every(
      (a) =>
        a.structuredPayloadJson?.parserMode === 'pp_structure_v3_gpu' &&
        a.structuredPayloadJson?.accelerator === 'pp_structure_gpu' &&
        a.structuredPayloadJson?.fallbackUsed === false &&
        Array.isArray(a.structuredPayloadJson?.attemptedChain),
    ),
  );
});

test('7. Bearer Token authentication on /health and /layout-parsing, 401 rejection, and zero secret token leakage', async (t) => {
  const EXPECTED_SECRET = 'fn_colab_super_secret_token_998877';
  const WRONG_SECRET = 'fn_colab_wrong_secret_token_112233';
  const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = [];
  let rejectLayoutOnly = false;

  const mockColabServer = http.createServer((req, res) => {
    const authHeader = req.headers.authorization;
    seenAuthHeaders.push({ url: req.url ?? '', auth: authHeader });

    const isAuthorized = authHeader === `Bearer ${EXPECTED_SECRET}`;
    if (req.method === 'GET' && req.url === '/health') {
      if (!isAuthorized && !rejectLayoutOnly) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        // Deliberately echo the incoming header back in 401 detail to verify client redaction!
        res.end(
          JSON.stringify({
            detail: `Unauthorized header "${authHeader ?? 'none'}" (expected ${EXPECTED_SECRET})`,
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          device: 'gpu',
          gpuAvailable: true,
          gpuName: 'Tesla T4',
          recommendedBatchSize: 6,
          maxConcurrency: 2,
          authRequired: true,
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/layout-parsing') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        if (!isAuthorized || rejectLayoutOnly) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              detail: `Rejected Bearer token ${authHeader ?? 'missing'} against ${EXPECTED_SECRET}`,
            }),
          );
          return;
        }
        const _parsed = raw.length;
        void _parsed;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            totalPages: 1,
            parsedPages: [1],
            result: {
              layoutParsingResults: [
                {
                  pageNo: 1,
                  prunedResult: {
                    width: 1000,
                    height: 1400,
                    parsing_res_list: [
                      {
                        block_label: 'text',
                        block_content:
                          'Authenticated Colab GPU PP-StructureV3 extraction succeeded with Bearer token.',
                        block_bbox: [80, 150, 900, 320],
                        block_order: 0,
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      });
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => mockColabServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockColabServer.close());
  const colabUrl = `http://127.0.0.1:${(mockColabServer.address() as { port: number }).port}`;

  const capturedWarnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    capturedWarnings.push(args.map((a) => String(a)).join(' '));
  };
  t.after(() => {
    console.warn = origWarn;
  });

  const pdfBuf = buildMinimalPdf([
    '1. Introduction',
    'Authenticated remote GPU test document with sufficient lines and characters for deterministic fallback verification.',
    'Nighttime illuminance dropped to 1.8 lux near Lamp #07 across East Alley checkpoints.',
  ]);

  // 7a. Missing token -> 401 on /health -> status healthy=false, authRequired=true, zero secret leak
  const missingTokStatus = await getUnifiedParserServiceStatus({
    FIELDNOTES_PP_STRUCTURE_URL: colabUrl,
  });
  assert.equal(missingTokStatus.healthy, false);
  assert.equal(missingTokStatus.reachable, true);
  assert.equal(missingTokStatus.authRequired, true);
  assert.equal(JSON.stringify(missingTokStatus).includes(EXPECTED_SECRET), false);

  // 7b. Wrong token on /health AND on /layout-parsing (even when upstream 401 echoes token!) -> falls back cleanly with ZERO token leak
  const wrongHealthParser = new PPStructureV3DocumentParser({
    env: {
      FIELDNOTES_PP_STRUCTURE_URL: colabUrl,
      PP_STRUCTURE_V3_TOKEN: WRONG_SECRET,
      FIELDNOTES_HOST_CLI_VISION: 'disabled',
    },
  });
  const wrongHealthRes = await wrongHealthParser.parse(
    {
      projectId: 'proj-auth',
      sourceId: 'src-auth-401-health',
      title: 'Wrong Token Health',
      filename: 'wrong_health.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
  );
  assert.equal(wrongHealthRes.parserMode, 'builtin_local');
  assert.equal(wrongHealthRes.fallbackUsed, true);
  assert.ok(wrongHealthRes.fallbackReason && /401/.test(wrongHealthRes.fallbackReason));
  assert.equal(JSON.stringify(wrongHealthRes).includes(WRONG_SECRET), false);
  assert.equal(JSON.stringify(wrongHealthRes).includes(EXPECTED_SECRET), false);

  // Also test 401 on /layout-parsing where upstream body echoes the configured token back
  rejectLayoutOnly = true;
  const wrongLayoutParser = new PPStructureV3DocumentParser({
    env: {
      FIELDNOTES_PP_STRUCTURE_URL: colabUrl,
      PP_STRUCTURE_V3_TOKEN: EXPECTED_SECRET,
      FIELDNOTES_HOST_CLI_VISION: 'disabled',
    },
  });
  const wrongLayoutRes = await wrongLayoutParser.parse(
    {
      projectId: 'proj-auth',
      sourceId: 'src-auth-401-layout',
      title: 'Echoed Token 401 Layout',
      filename: 'wrong_layout.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
  );
  rejectLayoutOnly = false;
  assert.equal(wrongLayoutRes.parserMode, 'builtin_local');
  assert.equal(wrongLayoutRes.fallbackUsed, true);
  assert.equal(
    JSON.stringify(wrongLayoutRes).includes(EXPECTED_SECRET),
    false,
    'Configured token must NEVER leak into fallbackReason or result even if upstream 401 echoes it',
  );
  assert.equal(
    capturedWarnings.some((w) => w.includes(EXPECTED_SECRET) || w.includes(WRONG_SECRET)),
    false,
    'Configured token must NEVER leak into console.warn logs',
  );

  // 7c. Valid PP_STRUCTURE_V3_TOKEN -> sends Authorization: Bearer <token> on BOTH /health and /layout-parsing & succeeds
  seenAuthHeaders.length = 0;
  const validAuthEnv = {
    FIELDNOTES_PP_STRUCTURE_URL: colabUrl,
    PP_STRUCTURE_V3_TOKEN: EXPECTED_SECRET,
    FIELDNOTES_PARSER_ACCELERATOR: 'pp_structure_remote',
  };
  const validStatus = await getUnifiedParserServiceStatus(validAuthEnv);
  assert.equal(validStatus.healthy, true);
  assert.equal(validStatus.authRequired, true);
  assert.equal(validStatus.activeAccelerator, 'pp_structure_remote');
  assert.equal(JSON.stringify(validStatus).includes(EXPECTED_SECRET), false);

  const validParser = new PPStructureV3DocumentParser({ env: validAuthEnv });
  const validRes = await validParser.parse(
    {
      projectId: 'proj-auth',
      sourceId: 'src-auth-ok',
      title: 'Valid Colab Auth',
      filename: 'colab_ok.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: createZeroKeyRouter() },
  );
  assert.equal(validRes.parserMode, 'pp_structure_v3_remote');
  assert.equal(validRes.accelerator, 'pp_structure_remote');
  assert.equal(validRes.fallbackUsed, false);
  assert.equal(validRes.fallbackReason, null);
  assert.deepEqual(validRes.attemptedChain, ['pp_structure_remote']);
  assert.match(validRes.anchors[0]!.rawText, /Authenticated Colab GPU/);
  assert.ok(
    seenAuthHeaders.some((h) => h.url === '/health' && h.auth === `Bearer ${EXPECTED_SECRET}`),
    'Expected Authorization: Bearer <token> on /health',
  );
  assert.ok(
    seenAuthHeaders.some(
      (h) => h.url === '/layout-parsing' && h.auth === `Bearer ${EXPECTED_SECRET}`,
    ),
    'Expected Authorization: Bearer <token> on /layout-parsing',
  );
  assert.equal(JSON.stringify(validRes).includes(EXPECTED_SECRET), false);
});

test('8. Unified FIELDNOTES_PARSER_ACCELERATOR scheduling (auto, local_vlm, host_cli_vision, pp_structure_gpu, builtin) & seamless multi-hop fallback chains', async (t) => {
  assert.equal(resolveParserAcceleratorMode({}), 'auto');
  assert.equal(
    resolveParserAcceleratorMode({ FIELDNOTES_PARSER_ACCELERATOR: 'local_vlm' }),
    'local_vlm',
  );
  assert.equal(
    resolveParserAcceleratorMode({ FIELDNOTES_PARSER_ACCELERATOR: 'host_cli_vision' }),
    'host_cli_vision',
  );
  assert.equal(
    resolveParserAcceleratorMode({ FIELDNOTES_PARSER_ACCELERATOR: 'pp_structure_gpu' }),
    'pp_structure_gpu',
  );
  assert.equal(
    resolveParserAcceleratorMode({ FIELDNOTES_PARSER_ACCELERATOR: 'builtin' }),
    'builtin',
  );

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fn-unified-scheduler-'));
  t.after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  const mockBinDir = path.join(tmpRoot, 'bin');
  await fsp.mkdir(mockBinDir, { recursive: true });

  const tinyPngB64 = TINY_PNG_BUF.toString('base64');

  // Mock native pdftoppm executable
  const pdftoppmPath = path.join(mockBinDir, 'pdftoppm');
  await fsp.writeFile(
    pdftoppmPath,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const fIdx = args.indexOf('-f');
const lIdx = args.indexOf('-l');
const start = fIdx >= 0 ? Number(args[fIdx + 1]) : 1;
const end = lIdx >= 0 ? Number(args[lIdx + 1]) : start;
const prefix = args[args.length - 1];
const png = Buffer.from(${JSON.stringify(tinyPngB64)}, 'base64');
for (let p = start; p <= end; p++) {
  fs.writeFileSync(prefix + '-' + p + '.png', png);
}
`,
    { mode: 0o755 },
  );

  // Mock codex CLI executable (supports login status + vision exec + failure flag)
  const codexPath = path.join(mockBinDir, 'codex');
  await fsp.writeFile(
    codexPath,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-V') {
  console.log('codex 0.45.0');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT Pro');
  process.exit(0);
}
if (args[0] === 'exec') {
  if (process.env.MOCK_CODEX_VISION_FAIL === '1') {
    console.error('Simulated codex vision CLI failure');
    process.exit(1);
  }
  const outIdx = args.indexOf('--output-last-message');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { prompt += c; });
  process.stdin.on('end', () => {
    const payload = JSON.stringify({
      pages: [
        {
          pageNo: 1,
          blocks: [
            {
              type: 'table',
              content: 'Table 1: Host CLI Vision Photometric Grid',
              markdownTable: '| Station | Lux |\\n| --- | --- |\\n| Lamp #07 | 1.8 |',
              bbox: { x: 10, y: 25, w: 80, h: 20 },
            },
          ],
        },
      ],
    });
    if (outPath) fs.writeFileSync(outPath, payload, 'utf8');
    console.log(payload);
  });
  return;
}
process.exit(0);
`,
    { mode: 0o755 },
  );

  // Mock OpenAI-compatible Local VLM server
  let vlmMode: 'ok' | 'error500' = 'ok';
  let vlmRequests = 0;
  const mockVlm = http.createServer((req, res) => {
    vlmRequests += 1;
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ id: 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit' }],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        void body;
        if (vlmMode === 'error500') {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Simulated MLX-VLM OOM failure' } }));
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    pages: [
                      {
                        pageNo: 1,
                        blocks: [
                          {
                            type: 'formula',
                            content: 'Inverse square law extracted by MLX Local VLM',
                            latex: 'E(d) = \\frac{I_0 \\cos(\\theta)}{d^2}',
                            bbox: { x: 12, y: 30, w: 72, h: 12 },
                          },
                        ],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => mockVlm.listen(0, '127.0.0.1', resolve));
  t.after(() => mockVlm.close());
  const vlmUrl = `http://127.0.0.1:${(mockVlm.address() as { port: number }).port}/v1`;

  // Mock PP-StructureV3 server (CPU or GPU toggle + layout-parsing fail toggle)
  let ppDevice: 'cpu' | 'gpu' = 'cpu';
  let ppFailLayout = false;
  let ppRequests = 0;
  const mockPp = http.createServer((req, res) => {
    ppRequests += 1;
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          device: ppDevice,
          gpuAvailable: ppDevice === 'gpu',
          gpuName: ppDevice === 'gpu' ? 'NVIDIA RTX 4090' : null,
          recommendedBatchSize: ppDevice === 'gpu' ? 6 : 2,
          maxConcurrency: ppDevice === 'gpu' ? 2 : 1,
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/layout-parsing') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        void body;
        if (ppFailLayout) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ detail: 'Simulated PP-StructureV3 worker crash' }));
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            totalPages: 1,
            parsedPages: [1],
            result: {
              layoutParsingResults: [
                {
                  pageNo: 1,
                  prunedResult: {
                    width: 1000,
                    height: 1400,
                    parsing_res_list: [
                      {
                        block_label: 'text',
                        block_content:
                          'Recovered document layout block extracted cleanly by PP-StructureV3 fallback service.',
                        block_bbox: [80, 140, 900, 320],
                        block_order: 0,
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => mockPp.listen(0, '127.0.0.1', resolve));
  t.after(() => mockPp.close());
  const ppUrl = `http://127.0.0.1:${(mockPp.address() as { port: number }).port}`;

  const samplePdf = buildMinimalPdf([
    '1. Introduction',
    'Unified scheduler verification PDF containing sufficient prose lines to exercise built-in local XY-cut extraction when needed.',
    'Measurements at Lamp #07 recorded 1.8 lux after 21:00 across East Alley.',
  ]);
  const parseInput = {
    projectId: 'proj-sched',
    sourceId: 'src-sched',
    title: 'Scheduler Test PDF',
    filename: 'scheduler.pdf',
    mimeType: 'application/pdf',
    modality: 'document' as const,
    buffer: samplePdf,
  };

  // 8a. auto mode prioritization: when PP-Structure is CPU and Local VLM is healthy, auto prefers local_vlm; when PP-Structure is GPU, auto prefers pp_structure_gpu!
  ppDevice = 'cpu';
  vlmMode = 'ok';
  const autoPrefersVlmOverCpu = new PPStructureV3DocumentParser({
    env: {
      PATH: mockBinDir,
      FIELDNOTES_PARSER_ACCELERATOR: 'auto',
      FIELDNOTES_PP_STRUCTURE_URL: ppUrl,
      FIELDNOTES_LOCAL_VLM_URL: vlmUrl,
    },
  });
  const autoVlmRes = await autoPrefersVlmOverCpu.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(autoVlmRes.parserMode, 'local_vlm_openai');
  assert.equal(autoVlmRes.accelerator, 'local_vlm');
  assert.equal(autoVlmRes.fallbackUsed, false);
  assert.deepEqual(autoVlmRes.attemptedChain, ['local_vlm']);

  ppDevice = 'gpu';
  const autoPrefersGpuRes = await autoPrefersVlmOverCpu.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(autoPrefersGpuRes.parserMode, 'pp_structure_v3_gpu');
  assert.equal(autoPrefersGpuRes.accelerator, 'pp_structure_gpu');
  assert.equal(autoPrefersGpuRes.fallbackUsed, false);
  assert.deepEqual(autoPrefersGpuRes.attemptedChain, ['pp_structure_gpu']);

  // 8b. auto mode on Mac-Studio-like zero-Docker setup: Docker offline + no Local VLM -> auto-selects ready host_cli_vision!
  const autoHostCliParser = new PPStructureV3DocumentParser({
    env: {
      PATH: mockBinDir,
      FIELDNOTES_PARSER_ACCELERATOR: 'auto',
      FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
      FIELDNOTES_VISION_CLI_HARNESS: 'codex',
    },
  });
  const autoHostCliRes = await autoHostCliParser.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(autoHostCliRes.parserMode, 'host_cli_vision');
  assert.equal(autoHostCliRes.accelerator, 'host_cli_vision');
  assert.equal(autoHostCliRes.fallbackUsed, false);
  assert.deepEqual(autoHostCliRes.attemptedChain, ['host_cli_vision']);
  assert.equal(autoHostCliRes.anchors[0]?.anchorKind, 'table');

  // 8c. Explicit local_vlm failure -> fallback to healthy PP-StructureV3 -> and 3-hop fallback local_vlm -> PP-StructureV3 -> builtin_local
  ppDevice = 'cpu';
  ppFailLayout = false;
  vlmMode = 'error500';
  const vlmToPpParser = new PPStructureV3DocumentParser({
    env: {
      PATH: mockBinDir,
      FIELDNOTES_PARSER_ACCELERATOR: 'local_vlm',
      FIELDNOTES_LOCAL_VLM_URL: vlmUrl,
      FIELDNOTES_PP_STRUCTURE_URL: ppUrl,
    },
  });
  const vlmToPpRes = await vlmToPpParser.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(vlmToPpRes.parserMode, 'pp_structure_v3_docker');
  assert.equal(vlmToPpRes.accelerator, 'pp_structure_cpu');
  assert.equal(vlmToPpRes.fallbackUsed, true);
  assert.match(vlmToPpRes.fallbackReason ?? '', /500|MLX-VLM/i);
  assert.deepEqual(vlmToPpRes.attemptedChain, ['local_vlm', 'pp_structure_cpu']);

  // Now fail PP-StructureV3 layout-parsing too -> full 3-hop chain ['local_vlm', 'pp_structure_cpu', 'builtin_local']!
  ppFailLayout = true;
  const vlmToBuiltinRes = await vlmToPpParser.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(vlmToBuiltinRes.parserMode, 'builtin_local');
  assert.equal(vlmToBuiltinRes.accelerator, 'builtin');
  assert.equal(vlmToBuiltinRes.fallbackUsed, true);
  assert.deepEqual(vlmToBuiltinRes.attemptedChain, [
    'local_vlm',
    'pp_structure_cpu',
    'builtin_local',
  ]);
  assert.ok(
    vlmToBuiltinRes.anchors.every(
      (a) =>
        a.structuredPayloadJson?.parserMode === 'builtin_local' &&
        a.structuredPayloadJson?.accelerator === 'builtin' &&
        a.structuredPayloadJson?.fallbackUsed === true &&
        typeof a.structuredPayloadJson?.fallbackReason === 'string' &&
        typeof a.structuredPayloadJson?.elapsedMs === 'number' &&
        a.structuredPayloadJson.elapsedMs >= 1 &&
        Array.isArray(a.structuredPayloadJson?.attemptedChain) &&
        a.structuredPayloadJson.attemptedChain.length === 3,
    ),
  );

  // 8d. Explicit host_cli_vision failure -> fallback to PP-StructureV3 -> fallback to builtin_local
  ppFailLayout = false;
  const cliFailToPpParser = new PPStructureV3DocumentParser({
    env: {
      PATH: mockBinDir,
      FIELDNOTES_PARSER_ACCELERATOR: 'host_cli_vision',
      FIELDNOTES_VISION_CLI_HARNESS: 'codex',
      MOCK_CODEX_VISION_FAIL: '1',
      FIELDNOTES_PP_STRUCTURE_URL: ppUrl,
    },
  });
  const cliToPpRes = await cliFailToPpParser.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(cliToPpRes.parserMode, 'pp_structure_v3_docker');
  assert.equal(cliToPpRes.accelerator, 'pp_structure_cpu');
  assert.equal(cliToPpRes.fallbackUsed, true);
  assert.deepEqual(cliToPpRes.attemptedChain, ['host_cli_vision', 'pp_structure_cpu']);

  ppFailLayout = true;
  const cliToBuiltinRes = await cliFailToPpParser.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(cliToBuiltinRes.parserMode, 'builtin_local');
  assert.equal(cliToBuiltinRes.accelerator, 'builtin');
  assert.equal(cliToBuiltinRes.fallbackUsed, true);
  assert.deepEqual(cliToBuiltinRes.attemptedChain, [
    'host_cli_vision',
    'pp_structure_cpu',
    'builtin_local',
  ]);

  // 8e. Explicit builtin mode makes ZERO external HTTP calls to VLM or PP-StructureV3
  const prevVlmReq = vlmRequests;
  const prevPpReq = ppRequests;
  const builtinOnlyParser = new PPStructureV3DocumentParser({
    env: {
      PATH: mockBinDir,
      FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
      FIELDNOTES_LOCAL_VLM_URL: vlmUrl,
      FIELDNOTES_PP_STRUCTURE_URL: ppUrl,
    },
  });
  const builtinRes = await builtinOnlyParser.parse(parseInput, {
    modelRouter: createZeroKeyRouter(),
  });
  assert.equal(builtinRes.parserMode, 'builtin_local');
  assert.equal(builtinRes.accelerator, 'builtin');
  assert.equal(builtinRes.fallbackUsed, false);
  assert.equal(builtinRes.fallbackReason, null);
  assert.deepEqual(builtinRes.attemptedChain, ['builtin_local']);
  assert.equal(vlmRequests, prevVlmReq, 'builtin mode must not probe Local VLM');
  assert.equal(ppRequests, prevPpReq, 'builtin mode must not probe PP-StructureV3');
});

test('9. GET /api/parsers/status, GET /api/providers/status, GET /api/models/status, and zero-subprocess GET /api/health', async (t) => {
  const mockGpu = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          version: '3.0.0-gpu',
          device: 'gpu',
          gpuAvailable: true,
          gpuName: 'NVIDIA L4',
          recommendedBatchSize: 8,
          maxConcurrency: 2,
          authRequired: false,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => mockGpu.listen(0, '127.0.0.1', resolve));
  t.after(() => mockGpu.close());
  const gpuUrl = `http://127.0.0.1:${(mockGpu.address() as { port: number }).port}`;

  const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fn-accel-routes-'));
  const appInstance = await createApp({
    inMemory: true,
    dataDir: tmpDataDir,
    mode: 'api_only',
    enableEnvFallback: false,
    enableCliAutoDetect: false,
    env: {
      FIELDNOTES_PARSER_ACCELERATOR: 'auto',
      FIELDNOTES_PP_STRUCTURE_URL: gpuUrl,
      FIELDNOTES_LOCAL_VLM_URL: '',
      FIELDNOTES_VISION_CLI_HARNESS: 'agy',
    },
  });
  t.after(async () => {
    await appInstance.close();
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const srv = http.createServer(appInstance.app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  // 9a. GET /api/health includes lightweight synchronous parserAccelerator summary
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as HealthResponse;
  assert.equal(healthJson.ok, true);
  assert.deepEqual(healthJson.parserAccelerator, {
    requestedMode: 'auto',
    ppStructureConfigured: true,
    ppStructureEndpoint: `${gpuUrl}/layout-parsing`,
    localVlmConfigured: false,
    visionCliHint: 'agy',
  });

  // 9b. GET /api/parsers/status returns full enriched ParserServiceStatus + channels
  const parsersRes = await fetch(`${baseUrl}/api/parsers/status`);
  assert.equal(parsersRes.status, 200);
  const parsersJson = (await parsersRes.json()) as ParserServiceStatus;
  assert.equal(parsersJson.mode, 'pp_structure_v3_docker');
  assert.equal(parsersJson.healthy, true);
  assert.equal(parsersJson.requestedAccelerator, 'auto');
  assert.equal(parsersJson.activeAccelerator, 'pp_structure_gpu');
  assert.equal(parsersJson.device, 'gpu');
  assert.equal(parsersJson.gpuAvailable, true);
  assert.equal(parsersJson.gpuName, 'NVIDIA L4');
  assert.equal(parsersJson.recommendedBatchSize, 8);
  assert.equal(parsersJson.maxConcurrency, 2);
  assert.equal(parsersJson.channels?.ppStructure?.healthy, true);
  assert.equal(parsersJson.channels?.ppStructure?.gpuName, 'NVIDIA L4');
  assert.equal(parsersJson.channels?.localVlm?.configured, false);
  assert.equal(parsersJson.channels?.builtin?.ready, true);

  // 9c. GET /api/providers/status and GET /api/models/status return matching enriched parserService
  const [providersRes, modelsRes] = await Promise.all([
    fetch(`${baseUrl}/api/providers/status`),
    fetch(`${baseUrl}/api/models/status`),
  ]);
  assert.equal(providersRes.status, 200);
  assert.equal(modelsRes.status, 200);
  const providersJson = (await providersRes.json()) as ModelOnboardingStatus;
  const modelsJson = (await modelsRes.json()) as ModelOnboardingStatus;
  assert.equal(providersJson.parserService?.activeAccelerator, 'pp_structure_gpu');
  assert.equal(providersJson.parserService?.gpuName, 'NVIDIA L4');
  assert.deepEqual(providersJson.parserService, modelsJson.parserService);

  // 9d. SSR verification of SidekickModelSetupCard & SourcesStage accelerator provenance badges
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { LocaleProvider } = await import('../../src/domain/i18n');
  const { SidekickModelSetupCard } = await import('../../src/components/SidekickModelSetupCard');
  const { SourcesStage } = await import('../../src/components/SourcesStage');
  const { INITIAL_SOURCES, INITIAL_SLICES, CASE_04_PROJECT_ID } = await import(
    '../../src/domain/data'
  );

  const setupGpuHtml = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'en', setLocale: () => {} },
      React.createElement(SidekickModelSetupCard, { modelStatus: providersJson }),
    ),
  );
  assert.match(setupGpuHtml, /data-testid="local-parser-status-badge"/);
  assert.match(setupGpuHtml, /PP-StructureV3 GPU/);
  assert.match(setupGpuHtml, /NVIDIA L4 · batch 8×2/);
  assert.match(setupGpuHtml, /data-testid="parser-acceleration-channels"/);

  const accelSlices = [
    {
      ...INITIAL_SLICES[0]!,
      id: 'SLC-VLM-1',
      structuredPayload: { parserMode: 'local_vlm_openai' },
    },
    {
      ...INITIAL_SLICES[1]!,
      id: 'SLC-CLI-2',
      structuredPayload: { parserMode: 'host_cli_vision' },
    },
    {
      ...INITIAL_SLICES[2]!,
      id: 'SLC-GPU-3',
      structuredPayload: { parserMode: 'pp_structure_v3_gpu' },
    },
    {
      ...INITIAL_SLICES[3]!,
      id: 'SLC-REM-4',
      structuredPayload: { parserMode: 'pp_structure_v3_remote' },
    },
  ];
  const sourcesEnHtml = renderToStaticMarkup(
    React.createElement(
      LocaleProvider,
      { locale: 'en', setLocale: () => {} },
      React.createElement(SourcesStage, {
        projectId: CASE_04_PROJECT_ID,
        sources: INITIAL_SOURCES,
        slices: accelSlices,
        highlightedSliceId: null,
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: () => {},
        onResetFilters: () => {},
      }),
    ),
  );
  assert.match(sourcesEnHtml, /Local VLM/);
  assert.match(sourcesEnHtml, /Host CLI Vision/);
  assert.match(sourcesEnHtml, /PP-StructureV3 GPU/);
  assert.match(sourcesEnHtml, /PP-StructureV3 Remote/);

  const sourcesZhHtml = renderToStaticMarkup(
    React.createElement(SourcesStage, {
      projectId: CASE_04_PROJECT_ID,
      sources: INITIAL_SOURCES,
      slices: accelSlices,
      highlightedSliceId: null,
      sourceFilterId: null,
      modalityFilter: null,
      signalFilterId: null,
      activeSliceTheme: 'all',
      onUpdateFilters: () => {},
      onResetFilters: () => {},
    }),
  );
  assert.match(sourcesZhHtml, /本机视觉模型/);
  assert.match(sourcesZhHtml, /宿主机 CLI 视觉/);
});



