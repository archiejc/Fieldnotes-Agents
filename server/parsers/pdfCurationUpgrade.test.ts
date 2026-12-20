import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import {
  assemblePositionedLines,
  extractPPStructureBlocksFromPages,
  PPStructureV3DocumentParser,
  type PositionedPdfLine,
} from './ppStructureV3Parser';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenAICompatibleProviderAdapter } from '../providers/openaiCompatibleProvider';
import { createApp } from '../app';

/**
 * Builds a valid 2-page PDF containing:
 * - Page 1: Title, >= 14 lines of body prose (> 400 chars/page), a table, a formula, and an embedded 4x4 RGB Image XObject (`/Im1 Do`).
 * - Page 2: Second section heading + body prose paragraphs (> 300 chars) to test multi-page hybrid VLM + heuristic backfill.
 */
function buildRichPdfWithEmbeddedImage(): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  // 4x4 RGB raw bitmap (48 bytes)
  const rawRgb = Buffer.alloc(48);
  for (let i = 0; i < 48; i += 3) {
    rawRgb[i] = 24;
    rawRgb[i + 1] = 118;
    rawRgb[i + 2] = 210;
  }
  const rgbAsciiHex = `${rawRgb.toString('hex')}>`;
  const imgObjId = addObj(
    `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbAsciiHex.length} >>\nstream\n${rgbAsciiHex}\nendstream`,
  );

  const p1Lines = [
    '1. Introduction',
    'Urban alley lighting reliability directly governs nighttime pedestrian route choice and safety perception.',
    'Field measurements in East Alley revealed severe illuminance drop below 1.8 lux near Lamp #07 after 21:00.',
    'Residents consistently detoured onto South Commercial Street despite closed maintenance tickets on record.',
    'Sensor telemetry and acoustic checks at Relay Cabinet R-04 showed repeated switching clicks without load latch.',
    'Figure 1: Spatial illuminance contour and pedestrian detour trajectory around Lamp #07.',
    'E(d) = I_0 * cos(theta) / d^2   (1)',
    'Table 1: Nighttime illuminance and pedestrian count across East Alley checkpoints.',
    'Checkpoint          Lux_Mean    Pedestrians_hr',
    'North_Entry         14.2        68',
    'Lamp_07_Midpoint    1.8         9',
    'South_Spill_Zone    19.6        84',
    'The quantitative contrast confirms that darkness around Lamp #07 suppresses through-alley footfall by 86%.',
    'Daytime visual inspection failed to reproduce the fault because photocell R-04 stayed bypassed before dusk.',
  ];

  const p1Commands: string[] = ['BT', '/F1 10 Tf'];
  let y = 740;
  for (const ln of p1Lines) {
    const escaped = ln.replace(/([()\\])/g, '\\$1');
    p1Commands.push(`1 0 0 1 54 ${y} Tm (${escaped}) Tj`);
    y -= 24;
  }
  p1Commands.push('ET');
  // Paint embedded image XObject at (x=90, y=220, w=260, h=140) on 612x792 page
  p1Commands.push('q 260 0 0 140 90 220 cm /Im1 Do Q');
  const p1Stream = p1Commands.join('\n');
  const p1ContentId = addObj(`<< /Length ${Buffer.byteLength(p1Stream, 'ascii')} >>\nstream\n${p1Stream}\nendstream`);

  const p2Lines = [
    '2. Hardware Root Cause Analysis',
    'Opening Cabinet R-04 exposed oxidized copper contacts and thermal pitting across the secondary relay coil.',
    'Whenever ambient twilight fell below 12 lux, the relay armature chattered at 2 Hz without closing the circuit.',
    'Replacing the oxidized contactor and adding a dusk-load verification step restored 16.5 lux across East Alley.',
    'Post-repair evening counts showed pedestrian flow rebounding from 9/hr to 61/hr within three nights.',
  ];
  const p2Commands: string[] = ['BT', '/F1 10 Tf'];
  let y2 = 730;
  for (const ln of p2Lines) {
    const escaped = ln.replace(/([()\\])/g, '\\$1');
    p2Commands.push(`1 0 0 1 54 ${y2} Tm (${escaped}) Tj`);
    y2 -= 24;
  }
  p2Commands.push('ET');
  const p2Stream = p2Commands.join('\n');
  const p2ContentId = addObj(`<< /Length ${Buffer.byteLength(p2Stream, 'ascii')} >>\nstream\n${p2Stream}\nendstream`);

  const pagesId = addObj('PAGES_PLACEHOLDER');
  const page1Id = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imgObjId} 0 R >> >> /Contents ${p1ContentId} 0 R >>`,
  );
  const page2Id = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${p2ContentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${page1Id} 0 R ${page2Id} 0 R] /Count 2 >>`;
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

test('1. assemblePositionedLines & extractPPStructureBlocksFromPages preserve CJK prose without spurious spaces and pair embedded image boxes with figures', () => {
  const cjkSpans = [
    { text: '东巷', x: 10, y: 15, w: 4.0, h: 1.8, fontSize: 10.5 },
    { text: '夜间照明', x: 14.45, y: 15, w: 8.0, h: 1.8, fontSize: 10.5 },
    { text: '与行人绕行', x: 22.9, y: 15, w: 10.0, h: 1.8, fontSize: 10.5 },
    { text: '实地调查报告。', x: 33.35, y: 15, w: 12.0, h: 1.8, fontSize: 10.5 },
  ];
  const lines = assemblePositionedLines(1, cjkSpans);
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0]!.text,
    '东巷夜间照明与行人绕行实地调查报告。',
    'Normal CJK glyph advances must NOT insert spaces between Chinese characters',
  );

  // Embedded image box paired with Figure 1 caption + uncaptioned standalone diagram on Page 1
  const page1Lines: PositionedPdfLine[] = [
    lines[0]!,
    {
      pageNo: 1,
      text: '图1：东巷路灯照度分布与居民绕行热力示意图。',
      x: 12,
      y: 52,
      w: 48,
      h: 1.8,
      fontSize: 9.5,
      spans: [{ text: '图1：东巷路灯照度分布与居民绕行热力示意图。', x: 12, y: 52, w: 48, h: 1.8, fontSize: 9.5 }],
    },
  ];
  const blocks = extractPPStructureBlocksFromPages(
    [page1Lines],
    [
      [
        { x: 12, y: 26, w: 50, h: 24 }, // right above 图1 caption
        { x: 64, y: 60, w: 28, h: 18 }, // standalone uncaptioned diagram
      ],
    ],
  );

  const figBlocks = blocks.filter((b) => b.kind === 'figure');
  assert.equal(figBlocks.length, 2, 'Should emit both captioned figure and uncaptioned embedded figure');
  assert.ok(
    figBlocks[0]!.bbox && figBlocks[0]!.bbox.y <= 26.5 && figBlocks[0]!.bbox.h >= 26,
    'Captioned figure bbox must union the visual image box and caption box',
  );
  assert.deepEqual(figBlocks[1]!.bbox, { x: 64, y: 60, w: 28, h: 18 });
});

test('2. PPStructureV3DocumentParser runs Hybrid VLM + PP-StructureV3 curation, backfilling embedded image bbox and uncovered page prose', async () => {
  const pdfBuf = buildRichPdfWithEmbeddedImage();
  const parser = new PPStructureV3DocumentParser();
  let vlmCalled = 0;

  const mockRouter = {
    isSlotConfigured: async () => true,
    getOnboardingStatus: async () => {
      throw new Error('unused');
    },
    embedTexts: async () => ({ modelId: 'mock', vectors: [] }),
    generateStructured: async <T>(req: {
      slot: string;
      schemaName: string;
      userPrompt: string;
    }): Promise<{ data: T; providerId: string; modelId: string }> => {
      vlmCalled += 1;
      assert.equal(req.slot, 'multimodal_ingest');
      assert.equal(req.schemaName, 'gemini_modality_parse');
      assert.match(req.userPrompt, /Detected Embedded PDF Image Regions/);

      // Simulate VLM curating Page 1 paragraph, figure (with null bbox to test XObject backfill!), formula (LaTeX), and table,
      // while omitting Page 2 so hybrid page-coverage backfill is also exercised!
      const payload = {
        summary: 'Photometric and relay hardware root-cause study of East Alley Lamp #07.',
        meta: '2 pages',
        dateRecorded: '2026-03-15',
        durationSec: null,
        anchors: [
          {
            anchorKind: 'paragraph',
            pageNo: 1,
            locator: 'Page 1 · 1. Introduction',
            startSec: null,
            endSec: null,
            bbox: { x: 8, y: 7, w: 82, h: 18 },
            speaker: null,
            rawText:
              'Urban alley lighting reliability directly governs nighttime pedestrian route choice and safety perception. Field measurements in East Alley revealed severe illuminance drop below 1.8 lux near Lamp #07 after 21:00.',
            markdownTable: null,
            latex: null,
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
          {
            anchorKind: 'figure',
            pageNo: 1,
            locator: 'Page 1 · Figure 1',
            startSec: null,
            endSec: null,
            bbox: null,
            speaker: null,
            rawText:
              'Figure 1: Spatial illuminance contour around Lamp #07 showing a 1.8 lux dark trough at midpoint and 84 pedestrians/hr detouring along South Commercial Street.',
            markdownTable: null,
            latex: null,
            figureCaption:
              'Figure 1: Spatial illuminance contour and pedestrian detour trajectory around Lamp #07.',
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
          {
            anchorKind: 'formula',
            pageNo: 1,
            locator: 'Page 1 · Formula (1)',
            startSec: null,
            endSec: null,
            bbox: { x: 8, y: 24, w: 48, h: 5 },
            speaker: null,
            rawText: 'Inverse-square illuminance attenuation law where I_0 is luminous intensity and d is distance.',
            markdownTable: null,
            latex: 'E(d) = \\frac{I_0 \\cos(\\theta)}{d^2}',
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
          {
            anchorKind: 'table',
            pageNo: 1,
            locator: 'Page 1 · Table 1',
            startSec: null,
            endSec: null,
            bbox: { x: 8, y: 31, w: 75, h: 16 },
            speaker: null,
            rawText: 'Table 1: Nighttime illuminance and pedestrian count across East Alley checkpoints.',
            markdownTable:
              '| Checkpoint | Lux Mean | Pedestrians / hr |\n| --- | --- | --- |\n| North Entry | 14.2 | 68 |\n| Lamp #07 Midpoint | 1.8 | 9 |\n| South Spill Zone | 19.6 | 84 |',
            latex: null,
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          },
        ],
      };

      return {
        data: payload as unknown as T,
        providerId: 'prov-qwen-vl',
        modelId: 'qwen-vl-max',
      };
    },
  };

  const res = await parser.parse(
    {
      projectId: 'proj-test',
      sourceId: 'src-pdf-01',
      title: 'East Alley Photometric Study',
      filename: 'east_alley_study.pdf',
      mimeType: 'application/pdf',
      modality: 'document',
      buffer: pdfBuf,
    },
    { modelRouter: mockRouter },
  );

  assert.equal(vlmCalled, 1, 'Born-digital PDFs must invoke multimodal_ingest VLM in hybrid mode');
  assert.equal(res.parserId, 'pp-structure-v3');
  assert.equal(res.modelId, 'qwen-vl-max');
  assert.match(res.meta, /PP-StructureV3 \+ qwen-vl-max/);

  const kinds = res.anchors.map((a) => a.anchorKind);
  assert.ok(kinds.includes('paragraph'));
  assert.ok(kinds.includes('figure'));
  assert.ok(kinds.includes('formula'));
  assert.ok(kinds.includes('table'));

  const figAnchor = res.anchors.find((a) => a.anchorKind === 'figure')!;
  assert.ok(
    figAnchor.bboxJson && figAnchor.bboxJson.w >= 35 && figAnchor.bboxJson.h >= 14,
    `Expected VLM figure with null bbox to be backfilled from embedded PDF Image XObject, got ${JSON.stringify(figAnchor.bboxJson)}`,
  );

  const formulaAnchor = res.anchors.find((a) => a.anchorKind === 'formula')!;
  assert.equal(formulaAnchor.structuredPayloadJson?.latex, 'E(d) = \\frac{I_0 \\cos(\\theta)}{d^2}');

  const page2Prose = res.anchors.filter((a) => a.pageNo === 2 && a.anchorKind === 'paragraph');
  assert.ok(page2Prose.length >= 1, 'Uncovered Page 2 prose must be backfilled from XY-Cut layout blocks');
  assert.match(page2Prose[0]!.rawText, /oxidized copper contacts/i);
});

test('3. OpenAICompatibleProviderAdapter degrades PDF for both Qwen-VL (JPEG page renders + pdfjs text) and text-only Qwen 27B (clean pdfjs text)', async (t) => {
  const pdfBuf = buildRichPdfWithEmbeddedImage();
  const receivedPayloads: Array<{ model: string; content: unknown }> = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      const userMsg = body.messages.find((m) => m.role === 'user');
      receivedPayloads.push({ model: body.model, content: userMsg?.content });

      // Simulate DashScope / vLLM OpenAI-compatible gateway:
      // - Rejects OpenAI-proprietary `type: "file"` (`file_data`) for ALL models
      // - Accepts `image_url` on `qwen-vl-max`, but rejects `image_url` on text-only `qwen2.5-27b-instruct`
      if (Array.isArray(userMsg?.content)) {
        const types = (userMsg.content as Array<{ type?: string }>).map((p) => p.type);
        if (types.includes('file')) {
          res.statusCode = 400;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Unknown content part variant `file_data`' } }));
          return;
        }
        if (body.model === 'qwen2.5-27b-instruct' && types.includes('image_url')) {
          res.statusCode = 400;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Model does not support vision image_url input' } }));
          return;
        }
      }

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({ extractedTitle: 'East Alley Study', pageCount: 2 }),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };

  const adapter = new OpenAICompatibleProviderAdapter({
    apiKey: 'sk-qwen-test',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    maxRetries: 0,
  });

  const Schema = z.object({ extractedTitle: z.string(), pageCount: z.number() });

  // Case A: Vision model `qwen-vl-max` -> degrades from `file` to `image_url` JPEG pages + extracted pdfjs text
  receivedPayloads.length = 0;
  const vlRes = await adapter.generateStructured('qwen-vl-max', {
    slot: 'multimodal_ingest',
    schemaName: 'pdf_test',
    outputSchema: Schema,
    systemInstruction: 'Extract title.',
    userPrompt: 'Parse PDF.',
    attachments: [{ buffer: pdfBuf, mimeType: 'application/pdf', filename: 'study.pdf' }],
  });
  assert.equal(vlRes.extractedTitle, 'East Alley Study');
  const vlAcceptedContent = receivedPayloads.at(-1)!.content as Array<{
    type: string;
    text?: string;
    image_url?: { url?: string };
  }>;
  assert.ok(Array.isArray(vlAcceptedContent));
  const vlImageParts = vlAcceptedContent.filter((p) => p.type === 'image_url');
  assert.ok(
    vlImageParts.length >= 1,
    'qwen-vl-max must receive rendered PDF page image_url parts when file_data is unsupported',
  );
  for (const imgPart of vlImageParts) {
    assert.match(
      imgPart.image_url?.url ?? '',
      /^data:image\/(?:jpeg|png);base64,/,
      'Rendered PDF page image_url must be a base64 JPEG (gs) or PNG (pdftoppm/pymupdf/pure-JS fallback) data URL',
    );
  }
  assert.ok(
    vlAcceptedContent.some((p) => p.type === 'text' && p.text?.includes('Urban alley lighting reliability')),
    'qwen-vl-max must also receive clean pdfjs extracted page text',
  );

  // Case B: Text-only model `qwen2.5-27b-instruct` -> degrades cleanly to pure UTF-8 pdfjs text string
  receivedPayloads.length = 0;
  const textRes = await adapter.generateStructured('qwen2.5-27b-instruct', {
    slot: 'multimodal_ingest',
    schemaName: 'pdf_test',
    outputSchema: Schema,
    systemInstruction: 'Extract title.',
    userPrompt: 'Parse PDF.',
    attachments: [{ buffer: pdfBuf, mimeType: 'application/pdf', filename: 'study.pdf' }],
  });
  assert.equal(textRes.pageCount, 2);
  const textAcceptedContent = receivedPayloads.at(-1)!.content;
  assert.equal(typeof textAcceptedContent, 'string');
  assert.match(textAcceptedContent as string, /--- \[PDF Page 1 of 2\] ---/);
  assert.match(textAcceptedContent as string, /Hardware Root Cause Analysis/);
});

test('4. Uploading PDF enriches DataSlice with bbox & serves rendered PNG at /pdf-page/:pageNo', async (t) => {
  const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fn-pdf-upgrade-test-'));
  const appCtx = await createApp({
    inMemory: true,
    dataDir: tmpDataDir,
    mode: 'api_only',
    enableEnvFallback: false,
    seedOnBoot: true,
    env: {},
  });
  t.after(async () => {
    await appCtx.close();
    await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const server = http.createServer(appCtx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Configure mock OpenAI-compatible provider for multimodal_ingest & fast_extract
  const mockLlm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as { messages?: Array<{ content?: unknown }> }) : {};
      const sysText = JSON.stringify(parsed.messages?.[0]?.content ?? '');
      res.setHeader('content-type', 'application/json');

      const responseJson = sysText.includes('PP-StructureV3 + Vision-Language')
        ? {
            summary: 'East Alley PDF study.',
            meta: '2p',
            dateRecorded: '2026-03-15',
            durationSec: null,
            anchors: [
              {
                anchorKind: 'figure',
                pageNo: 1,
                locator: 'Page 1 · Figure 1',
                startSec: null,
                endSec: null,
                bbox: { x: 14, y: 27, w: 42, h: 18 },
                speaker: null,
                rawText: 'Figure 1: Spatial illuminance contour around Lamp #07.',
                markdownTable: null,
                latex: null,
                figureCaption: 'Figure 1: Spatial illuminance contour around Lamp #07.',
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
            ],
          }
        : {
            newThemes: [
              {
                slug: 'photometric-drop',
                label: 'Photometric Drop',
                takeaway: 'Illuminance drops to 1.8 lux near Lamp #07.',
                description: 'Measurements of East Alley illuminance.',
              },
            ],
            slices: [],
          };

      res.end(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          created: 1700000000,
          model: 'qwen-vl-max',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(responseJson) },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  t.after(() => mockLlm.close());
  const llmPort = (mockLlm.address() as { port: number }).port;

  await appCtx.modelRouter.upsertProviderProfile({
    kind: 'openai_compatible',
    label: 'Mock Qwen VL',
    baseUrl: `http://127.0.0.1:${llmPort}/v1`,
    apiKey: 'sk-test',
    defaultModel: 'qwen-vl-max',
    enabled: true,
    bindSlots: {
      multimodal_ingest: 'qwen-vl-max',
      fast_extract: 'qwen-vl-max',
      deep_reasoning: 'qwen-vl-max',
    },
  });

  const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
  const bootJson = (await bootRes.json()) as { activeProjectId: string };
  const projectId = bootJson.activeProjectId;

  const pdfBuf = buildRichPdfWithEmbeddedImage();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), 'east_alley_study.pdf');
  form.append('title', 'East Alley PDF');

  const upRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/sources/upload`, {
    method: 'POST',
    body: form,
  });
  assert.ok(upRes.status === 200 || upRes.status === 201, `Expected 200/201, got ${upRes.status}`);
  const upJson = (await upRes.json()) as {
    source: { id: string };
    slices: Array<{
      sourceId: string;
      anchorKind?: string;
      pageNo?: number;
      bbox?: { x: number; y: number; w: number; h: number } | null;
    }>;
    workspace: {
      slices: Array<{
        sourceId: string;
        anchorKind?: string;
        pageNo?: number;
        bbox?: { x: number; y: number; w: number; h: number } | null;
      }>;
    };
  };

  const pdfSlices = upJson.workspace.slices.filter((s) => s.sourceId === upJson.source.id);
  assert.ok(pdfSlices.length >= 2, 'Should produce figure slice + backfilled prose slices');
  const figSlice = pdfSlices.find((s) => s.anchorKind === 'figure');
  assert.ok(figSlice, 'Figure slice must be present in workspace');
  assert.deepEqual(figSlice.bbox, { x: 14, y: 27, w: 42, h: 18 });

  // Verify /pdf-page/1 returns a real PNG when a host rasterizer is available,
  // or cleanly returns 501 PDF_RENDER_UNAVAILABLE (never a 48px fake white PNG) when not.
  const { detectAvailablePdfRenderers } = await import('./pdfPageRenderer');
  const renderers = await detectAvailablePdfRenderers(process.env);
  const hasRealRasterizer = Boolean(
    renderers.pdftoppm || renderers.pymupdf || renderers.gs,
  );
  const pngRes = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(upJson.source.id)}/pdf-page/1`,
  );
  if (hasRealRasterizer) {
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    const pngBytes = Buffer.from(await pngRes.arrayBuffer());
    assert.equal(pngBytes.subarray(0, 4).toString('hex'), '89504e47', 'Response must start with PNG magic header');
  } else {
    assert.equal(pngRes.status, 501);
    const errJson = (await pngRes.json()) as { errorCode?: string };
    assert.equal(errJson.errorCode, 'PDF_RENDER_UNAVAILABLE');
  }

  // Verify PATCH /curation with contentCategoryFilter: 'image' focuses PDF figure slice on server
  const filterRes = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/curation`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFilterId: upJson.source.id,
        contentCategoryFilter: 'image',
      }),
    },
  );
  assert.equal(filterRes.status, 200);
  const filterJson = (await filterRes.json()) as {
    workspace: {
      curateContentCategoryFilter?: string | null;
      slices: Array<{ id: string; sourceId: string; anchorKind?: string; focused: boolean }>;
    };
  };
  assert.equal(filterJson.workspace.curateContentCategoryFilter, 'image');
  const focusedPdfImageSlices = filterJson.workspace.slices.filter(
    (s) => s.sourceId === upJson.source.id && s.focused,
  );
  assert.equal(focusedPdfImageSlices.length, 1, 'Filtering PDF by contentCategoryFilter="image" must focus the figure slice');
  assert.equal(focusedPdfImageSlices[0]!.anchorKind, 'figure');
});

test('5. Slice data-type classification & academic paper anti-fragmentation (24-row table, stacked fraction formula, prose coalescing)', async () => {
  const { coalesceAcademicProseBlocks } = await import('./ppStructureV3Parser');
  const { getSliceContentCategory } = await import('../../src/domain/data');

  // A. Extracted data-type classification from PDF slices & media slices
  assert.equal(
    getSliceContentCategory({ modality: 'document', anchorKind: 'paragraph' }),
    'text',
  );
  assert.equal(
    getSliceContentCategory({ modality: 'document', anchorKind: 'figure' }),
    'image',
  );
  assert.equal(
    getSliceContentCategory({ modality: 'document', anchorKind: 'table' }),
    'table',
  );
  assert.equal(
    getSliceContentCategory({ modality: 'document', anchorKind: 'formula' }),
    'formula',
  );
  assert.equal(
    getSliceContentCategory({ modality: 'audio', anchorKind: 'speaker_turn' }),
    'audio',
  );
  assert.equal(
    getSliceContentCategory({ modality: 'video', anchorKind: 'video_keyframe' }),
    'video',
  );

  // B. 24-row academic Table 1 + stacked fraction equation (NIR - R) / (NIR + R)
  const makeLine = (
    text: string,
    y: number,
    spans?: PositionedPdfLine['spans'],
  ): PositionedPdfLine => ({
    pageNo: 3,
    text,
    x: 10,
    y,
    w: 78,
    h: 1.4,
    fontSize: 9.5,
    spans: spans ?? [{ text, x: 10, y, w: 78, h: 1.4, fontSize: 9.5 }],
  });

  const pageLines: PositionedPdfLine[] = [
    makeLine('3. Urban Morphology Indicators', 6),
    makeLine(
      'We quantify block-level land surface and vegetation indices across twenty-four morphological metrics in Table 1 before constructing the heterogeneous graph.',
      9,
    ),
    makeLine('Table 1: Hierarchical morphological indicators across urban study blocks.', 13),
    makeLine('Indicator   Category   Unit   Mean', 15.2, [
      { text: 'Indicator', x: 10, y: 15.2, w: 18, h: 1.3, fontSize: 8.5 },
      { text: 'Category', x: 34, y: 15.2, w: 18, h: 1.3, fontSize: 8.5 },
      { text: 'Unit', x: 58, y: 15.2, w: 12, h: 1.3, fontSize: 8.5 },
      { text: 'Mean', x: 76, y: 15.2, w: 10, h: 1.3, fontSize: 8.5 },
    ]),
  ];

  let curY = 17.0;
  for (let r = 1; r <= 24; r++) {
    pageLines.push(
      makeLine(`Metric_${r}   Building_Form   m2   ${(r * 1.35).toFixed(2)}`, curY, [
        { text: `Metric_${r}`, x: 10, y: curY, w: 18, h: 1.3, fontSize: 8.5 },
        { text: 'Building_Form', x: 34, y: curY, w: 18, h: 1.3, fontSize: 8.5 },
        { text: 'm2', x: 58, y: curY, w: 10, h: 1.3, fontSize: 8.5 },
        { text: (r * 1.35).toFixed(2), x: 76, y: curY, w: 10, h: 1.3, fontSize: 8.5 },
      ]),
    );
    curY += 1.65;
  }

  // Stacked fraction formula: numerator above main `NDVI = ... (2)` line and denominator `NIR + R` below
  pageLines.push(makeLine('NIR - R', curY + 2.0));
  pageLines.push(makeLine('NDVI = (NIR - R) / (NIR + R)   (2)', curY + 3.8));
  pageLines.push(makeLine('NIR + R', curY + 5.6));
  pageLines.push(
    makeLine(
      'Following normalization, each block node aggregates multi-scale adjacency relations across street segments and natural boundaries.',
      curY + 8.8,
    ),
  );

  const extracted = extractPPStructureBlocksFromPages([pageLines]);
  const tableBlocks = extracted.filter((b) => b.kind === 'table');
  assert.equal(tableBlocks.length, 1, 'Expected 1 consolidated table block');
  assert.match(
    tableBlocks[0]!.structuredPayload?.markdownTable ?? '',
    /Metric_24/,
    '24th row of Table 1 must stay inside markdownTable rather than leaking into prose',
  );

  const proseTexts = extracted.filter((b) => b.kind === 'paragraph').map((b) => b.rawText);
  assert.equal(
    proseTexts.some((t) => /Metric_24|NIR \+ R/.test(t)),
    false,
    'Neither trailing Table 1 rows nor stacked fraction denominator NIR + R may leak into prose slices',
  );

  const formulaBlocks = extracted.filter((b) => b.kind === 'formula');
  assert.equal(formulaBlocks.length, 1);
  assert.match(formulaBlocks[0]!.rawText, /NIR \+ R/);

  // C. coalesceAcademicProseBlocks prunes isolated "J." / journal noise and merges fragmented same-section paragraphs
  const coalesced = coalesceAcademicProseBlocks([
    {
      pageNo: 1,
      kind: 'paragraph',
      sectionTitle: 'Overview & Abstract',
      locator: 'Page 1 (§1)',
      bbox: { x: 10, y: 5, w: 12, h: 2 },
      rawText: 'J.',
      structuredPayload: null,
    },
    {
      pageNo: 1,
      kind: 'paragraph',
      sectionTitle: '1. Introduction',
      locator: 'Page 1 · 1. Introduction (§2)',
      bbox: { x: 10, y: 15, w: 80, h: 10 },
      rawText:
        'Hierarchical regionalization of urban morphology captures how individual building footprints, plots, and street blocks assemble into coherent functional districts across metropolitan regions',
      structuredPayload: null,
    },
    {
      pageNo: 1,
      kind: 'paragraph',
      sectionTitle: '1. Introduction',
      locator: 'Page 1 · 1. Introduction (§3)',
      bbox: { x: 10, y: 27, w: 80, h: 10 },
      rawText:
        'while preserving heterogeneous spatial relations across administrative boundaries and natural river corridors.',
      structuredPayload: null,
    },
    {
      pageNo: 1,
      kind: 'paragraph',
      sectionTitle: '1. Introduction',
      locator: 'Page 1 · 1. Introduction (§4)',
      bbox: { x: 10, y: 39, w: 80, h: 10 },
      rawText:
        'Existing homogeneous graph neural networks struggle to differentiate multi-relational adjacency edges.',
      structuredPayload: null,
    },
  ]);

  assert.equal(coalesced.length, 1, 'Noise stub "J." must be dropped and same-section fragments merged into 1 cohesive block');
  assert.equal(coalesced[0]!.rawText.includes('J.'), false);
  assert.match(coalesced[0]!.rawText, /Hierarchical regionalization[\s\S]*multi-relational adjacency edges\./);
});

