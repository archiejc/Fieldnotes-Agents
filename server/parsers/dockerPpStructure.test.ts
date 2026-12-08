import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { eq } from 'drizzle-orm';
import { createDatabase, schema } from '../db/client';
import { createBlobStorage } from '../storage/blobStorage';
import { createParsersRouter } from '../routes/parsers';
import {
  DEFAULT_PP_STRUCTURE_BATCH_SIZE,
  DEFAULT_PP_STRUCTURE_TIMEOUT_MS,
  extractPPStructureBlocksFromPages,
  getPPStructureServiceStatus,
  isPage1CoverOrLogoFigure,
  isValidFormulaExpression,
  postJsonWithNodeHttp,
  PPStructureV3DocumentParser,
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
  process.env.FIELDNOTES_PP_STRUCTURE_URL = 'disabled';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_URL;
    else process.env.FIELDNOTES_PP_STRUCTURE_URL = prevUrl;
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
  process.env.FIELDNOTES_PP_STRUCTURE_URL = 'disabled';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.FIELDNOTES_PP_STRUCTURE_URL;
    else process.env.FIELDNOTES_PP_STRUCTURE_URL = prevUrl;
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

