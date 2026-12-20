import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import type { ModelRouterInterface, StructuredGenerateInput } from '../skills/types';
import {
  bboxesOverlapSignificantly,
  deduplicatePageFigureBlocks,
  isTableCaptionText,
} from './figureDedup';
import {
  GeminiNativeModalityParser,
  type GeminiModalityParsePayload,
} from './modalityParser';
import {
  extractPPStructureBlocksFromPages,
  tryRemotePaddleXPStructureV3,
  type PPStructureLayoutBlock,
  type PositionedPdfLine,
} from './ppStructureV3Parser';
import {
  buildVisionPageExtractionPrompt,
  parseVisionExtractionToBlocks,
} from './visionExtractionContract';

function assertBoxClose(
  actual: { x: number; y: number; w: number; h: number } | null | undefined,
  expected: { x: number; y: number; w: number; h: number },
  tol = 0.25,
  label = 'bbox',
): void {
  assert.ok(actual, `${label}: expected bbox, got ${String(actual)}`);
  assert.ok(Math.abs(actual.x - expected.x) <= tol, `${label}.x: expected ${expected.x}±${tol}, got ${actual.x}`);
  assert.ok(Math.abs(actual.y - expected.y) <= tol, `${label}.y: expected ${expected.y}±${tol}, got ${actual.y}`);
  assert.ok(Math.abs(actual.w - expected.w) <= tol, `${label}.w: expected ${expected.w}±${tol}, got ${actual.w}`);
  assert.ok(Math.abs(actual.h - expected.h) <= tol, `${label}.h: expected ${expected.h}±${tol}, got ${actual.h}`);
}

function makeLine(
  pageNo: number,
  text: string,
  x: number,
  y: number,
  w: number,
  h = 1.6,
  fontSize = 9.5,
): PositionedPdfLine {
  return {
    pageNo,
    text,
    x,
    y,
    w,
    h,
    fontSize,
    spans: [{ text, x, y, w, h, fontSize }],
  };
}

describe('Unified figure deduplication, caption attachment & table-caption guard', () => {
  it('strengthens vision prompt rules for single-block figure+caption, table-caption non-figure, and sub-panel dedup', () => {
    const prompt = buildVisionPageExtractionPrompt({
      filename: 'hangzhou_blocks.pdf',
      pageNumbers: [3, 4],
      totalPages: 12,
    });
    assert.match(prompt, /Attach each table caption/i);
    assert.match(prompt, /NEVER emit a `type: "figure"`/i);
    assert.match(prompt, /Attach each figure caption/i);
    assert.match(prompt, /ONE block combining graphic \+ caption/i);
    assert.match(prompt, /duplicate overlapping or nested sub-panel/i);
  });

  it('1. SRC01 P3 Fig 1 empirical case: merges graphic + separate caption (type=caption and type=figure) into ONE figure', () => {
    for (const captionType of ['caption', 'figure'] as const) {
      const json = JSON.stringify({
        pages: [
          {
            pageNo: 3,
            blocks: [
              {
                type: 'figure',
                content: 'Satellite map and street block boundaries across Hangzhou urban districts.',
                figureCaption: null,
                bbox: { x: 52.4, y: 61.3, w: 40.3, h: 30.2 },
              },
              {
                type: captionType,
                content: 'Fig. 1. Urban blocks in Hangzhou city.',
                figureCaption: 'Fig. 1. Urban blocks in Hangzhou city.',
                bbox: { x: 61.8, y: 92.6, w: 21.4, h: 1.1 },
              },
            ],
          },
        ],
      });

      const blocks = parseVisionExtractionToBlocks(json, [3], { provenance: 'host_cli_vision' });
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `captionType=${captionType}: expected 1 fused figure, got ${figs.length}`);
      assert.equal(figs[0]!.locator, 'Page 3 · Figure 1');
      assertBoxClose(figs[0]!.bbox, { x: 52.4, y: 61.3, w: 40.3, h: 32.4 }, 0.2, `SRC01 P3 (${captionType})`);
      assert.match(figs[0]!.structuredPayload?.figureCaption ?? '', /Fig\. 1\. Urban blocks in Hangzhou city\./);
      assert.match(figs[0]!.rawText, /Fig\. 1\. Urban blocks in Hangzhou city\./);
      assert.match(figs[0]!.rawText, /Hangzhou urban districts/);
    }
  });

  it('2. SRC02 P3 Fig 1 empirical case: merges full-width graphic [12,47,76,44] + wider caption [9,92,82,1] into ONE figure', () => {
    const json = JSON.stringify({
      pages: [
        {
          pageNo: 3,
          blocks: [
            {
              type: 'figure',
              content: 'Multi-stage urban morphology graph framework with encoder, message passing, and clustering head.',
              figureCaption: null,
              bbox: { x: 12, y: 47, w: 76, h: 44 },
            },
            {
              type: 'caption',
              content: 'Fig. 1. Overall architecture of the proposed urban morphology regionalization framework.',
              figureCaption: 'Fig. 1. Overall architecture of the proposed urban morphology regionalization framework.',
              bbox: { x: 9, y: 92, w: 82, h: 1 },
            },
          ],
        },
      ],
    });

    const blocks = parseVisionExtractionToBlocks(json, [3], { provenance: 'local_vlm_openai' });
    const figs = blocks.filter((b) => b.kind === 'figure');
    assert.equal(figs.length, 1);
    assert.equal(figs[0]!.locator, 'Page 3 · Figure 1');
    assertBoxClose(figs[0]!.bbox, { x: 9, y: 47, w: 82, h: 46 }, 0.2, 'SRC02 P3 Fig 1');
    assert.match(figs[0]!.structuredPayload?.figureCaption ?? '', /Overall architecture/);
    assert.match(figs[0]!.rawText, /message passing/);
  });

  it('3. SRC01 P4 Table 1 empirical case: NEVER emits figure for table captions; attaches caption to matching table or demotes to paragraph', () => {
    assert.equal(isTableCaptionText('Table 1 The profile of our used data.'), true);
    assert.equal(isTableCaptionText('Tab. 2: Model ablations'), true);
    assert.equal(isTableCaptionText('表 1 实验数据统计'), true);
    assert.equal(isTableCaptionText('Fig. 1. Comparison with Table 1 metrics'), false);
    assert.equal(isTableCaptionText('Tablets were distributed to participants.'), false);

    for (const badType of ['caption', 'figure'] as const) {
      const json = JSON.stringify({
        pages: [
          {
            pageNo: 4,
            blocks: [
              {
                type: badType,
                content: 'Table 1 The profile of our used data.',
                figureCaption: 'Table 1 The profile of our used data.',
                bbox: { x: 6, y: 6, w: 42, h: 3 },
              },
              {
                type: 'table',
                content: '',
                markdownTable: '| Dataset | Blocks | Area (km2) |\n| --- | --- | --- |\n| Hangzhou | 1,420 | 312.5 |',
                bbox: { x: 6, y: 9, w: 88, h: 9 },
              },
              // Orphan Chinese table caption on Page 6 with NO table block -> must demote to paragraph, never figure!
              {
                type: badType,
                content: '表 2 城市形态指标汇总说明。',
                figureCaption: '表 2 城市形态指标汇总说明。',
                bbox: { x: 10, y: 12, w: 50, h: 2.5 },
              },
            ],
          },
        ],
      });

      const blocks = parseVisionExtractionToBlocks(json, [4], { provenance: 'host_cli_vision' });
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 0, `badType=${badType}: table captions must NEVER produce figures`);

      const tables = blocks.filter((b) => b.kind === 'table');
      assert.equal(tables.length, 1);
      assert.equal(tables[0]!.locator, 'Page 4 · Table 1');
      assertBoxClose(tables[0]!.bbox, { x: 6, y: 6, w: 88, h: 12 }, 0.2, `SRC01 P4 Table 1 (${badType})`);
      assert.match(tables[0]!.rawText, /^Table 1 The profile of our used data\./);
      assert.match(tables[0]!.structuredPayload?.markdownTable ?? '', /Hangzhou/);

      const demoted = blocks.find((b) => b.rawText.includes('表 2'));
      assert.ok(demoted, 'Orphan table caption should be demoted to paragraph, not dropped');
      assert.equal(demoted.kind, 'paragraph');
      assert.equal(demoted.structuredPayload?.figureCaption, undefined);
    }
  });

  it('4. merges nested/overlapping multi-scale boxes (outer figure + subpanels (a)/(b) + Form XObject bitmap) regardless of order', () => {
    const input: PPStructureLayoutBlock[] = [
      {
        pageNo: 5,
        kind: 'figure',
        sectionTitle: 'Methods',
        locator: 'Page 5 · Figure 2(a)',
        bbox: { x: 10, y: 14, w: 38, h: 35 },
        rawText: '(a) Spatial graph encoder producing node embeddings.',
        structuredPayload: { figureCaption: '(a) Spatial graph encoder' },
      },
      {
        pageNo: 5,
        kind: 'figure',
        sectionTitle: 'Methods',
        locator: 'Page 5 · Figure 2(b)',
        bbox: { x: 52, y: 14, w: 38, h: 35 },
        rawText: '(b) Contrastive fusion head with temperature scaling.',
        structuredPayload: { figureCaption: '(b) Contrastive fusion head' },
      },
      {
        pageNo: 5,
        kind: 'figure',
        sectionTitle: 'Methods',
        locator: 'Page 5 · Figure #5',
        bbox: { x: 14, y: 18, w: 28, h: 24 },
        rawText: 'Embedded Visual Figure #5 on Page 5 (Methods)',
        structuredPayload: { figureCaption: 'Embedded Visual Figure #5 on Page 5 (Methods)' },
      },
      {
        pageNo: 5,
        kind: 'figure',
        sectionTitle: 'Methods',
        locator: 'Page 5 · Figure 2',
        bbox: { x: 8, y: 10, w: 84, h: 45 },
        rawText: 'Fig. 2. End-to-end architecture across encoder and fusion modules.',
        structuredPayload: { figureCaption: 'Fig. 2. End-to-end architecture across encoder and fusion modules.' },
      },
    ];

    const out = deduplicatePageFigureBlocks(input);
    const figs = out.filter((b) => b.kind === 'figure');
    assert.equal(figs.length, 1);
    assert.equal(figs[0]!.locator, 'Page 5 · Figure 2');
    assertBoxClose(figs[0]!.bbox, { x: 8, y: 10, w: 84, h: 45 }, 0.2, 'Outer multi-panel bbox');
    assert.match(figs[0]!.structuredPayload?.figureCaption ?? '', /Fig\. 2\. End-to-end architecture/);
    assert.match(figs[0]!.rawText, /Spatial graph encoder/);
    assert.match(figs[0]!.rawText, /Contrastive fusion head/);
    assert.equal(figs[0]!.rawText.includes('Embedded Visual Figure #5'), false);
  });

  it('5. fuses reverse-inferred whitespace box with overlapping visual box cleanly', () => {
    const inferred: PPStructureLayoutBlock = {
      pageNo: 2,
      kind: 'figure',
      sectionTitle: 'Results',
      locator: 'Page 2 · Figure 2',
      bbox: { x: 10, y: 18, w: 80, h: 32 },
      rawText: 'Fig. 2. Seasonal land surface temperature gradient.',
      structuredPayload: { figureCaption: 'Fig. 2. Seasonal land surface temperature gradient.' },
    };
    const visual: PPStructureLayoutBlock = {
      pageNo: 2,
      kind: 'figure',
      sectionTitle: 'Results',
      locator: 'Page 2 · Figure #4',
      bbox: { x: 14, y: 22, w: 72, h: 24 },
      rawText: 'Embedded Visual Figure #4 on Page 2 (Results)',
      structuredPayload: { figureCaption: 'Embedded Visual Figure #4 on Page 2 (Results)' },
    };
    assert.equal(bboxesOverlapSignificantly(inferred.bbox!, visual.bbox!), true);

    const out = deduplicatePageFigureBlocks([inferred, visual]);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.locator, 'Page 2 · Figure 2');
    assertBoxClose(out[0]!.bbox, { x: 10, y: 18, w: 80, h: 32 });
    assert.match(out[0]!.structuredPayload?.figureCaption ?? '', /Fig\. 2\. Seasonal/);
    assert.equal(out[0]!.rawText.includes('Embedded Visual Figure #4'), false);
  });

  it('6. preserves distinct independent figures (different explicit numbers, disjoint unnumbered charts, side-by-side captions, cross-page same number)', () => {
    const input: PPStructureLayoutBlock[] = [
      // Page 5: Fig. 3 top and Fig. 4 bottom (even with slight edge overlap, different explicit nums NEVER merge!)
      {
        pageNo: 5,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 5 · Figure 3',
        bbox: { x: 10, y: 10, w: 80, h: 35 },
        rawText: 'Fig. 3. Top analysis chart.',
        structuredPayload: { figureCaption: 'Fig. 3. Top analysis chart.' },
      },
      {
        pageNo: 5,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 5 · Figure 4',
        bbox: { x: 10, y: 40, w: 80, h: 35 },
        rawText: 'Fig. 4. Bottom validation chart.',
        structuredPayload: { figureCaption: 'Fig. 4. Bottom validation chart.' },
      },
      // Page 6: Two spatially disjoint unnumbered charts
      {
        pageNo: 6,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 6 · Figure #1',
        bbox: { x: 8, y: 20, w: 38, h: 25 },
        rawText: 'Left histogram showing degree distribution.',
        structuredPayload: { figureCaption: 'Left histogram' },
      },
      {
        pageNo: 6,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 6 · Figure #2',
        bbox: { x: 54, y: 20, w: 38, h: 25 },
        rawText: 'Right scatter plot showing silhouette scores.',
        structuredPayload: { figureCaption: 'Right scatter plot' },
      },
      // Page 7: Side-by-side graphics with separate thin captions -> 2 figures, each with its own caption!
      {
        pageNo: 7,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 7 · Figure #3',
        bbox: { x: 8, y: 12, w: 38, h: 24 },
        rawText: 'Left map graphic.',
        structuredPayload: null,
      },
      {
        pageNo: 7,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 7 · Figure #4',
        bbox: { x: 54, y: 12, w: 38, h: 24 },
        rawText: 'Right heatmap graphic.',
        structuredPayload: null,
      },
      {
        pageNo: 7,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 7 · Figure 5',
        bbox: { x: 8, y: 37, w: 38, h: 1.5 },
        rawText: 'Fig. 5. Left study zone.',
        structuredPayload: { figureCaption: 'Fig. 5. Left study zone.' },
      },
      {
        pageNo: 7,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 7 · Figure 6',
        bbox: { x: 54, y: 37, w: 38, h: 1.5 },
        rawText: 'Fig. 6. Right thermal zone.',
        structuredPayload: { figureCaption: 'Fig. 6. Right thermal zone.' },
      },
      // Page 8: Fig. 3 again on a DIFFERENT page must stay separate from Page 5 Fig. 3
      {
        pageNo: 8,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 8 · Figure 3',
        bbox: { x: 10, y: 10, w: 80, h: 35 },
        rawText: 'Fig. 3. Appendix repeat on page 8.',
        structuredPayload: { figureCaption: 'Fig. 3. Appendix repeat on page 8.' },
      },
    ];

    const out = deduplicatePageFigureBlocks(input);
    assert.equal(out.filter((b) => b.pageNo === 5 && b.kind === 'figure').length, 2);
    assert.equal(out.filter((b) => b.pageNo === 6 && b.kind === 'figure').length, 2);
    const p7Figs = out.filter((b) => b.pageNo === 7 && b.kind === 'figure');
    assert.equal(p7Figs.length, 2);
    const fig5 = p7Figs.find((f) => f.locator === 'Page 7 · Figure 5');
    const fig6 = p7Figs.find((f) => f.locator === 'Page 7 · Figure 6');
    assert.ok(fig5 && fig6);
    assert.match(fig5.rawText, /Left map graphic/);
    assert.match(fig6.rawText, /Right heatmap graphic/);
    assert.equal(out.filter((b) => b.pageNo === 8 && b.kind === 'figure').length, 1);
  });

  it('6b. does not swallow an adjacent independent bitmap when only a wide caption line extends under it (visualBoxByIndex)', () => {
    const blocks: PPStructureLayoutBlock[] = [
      {
        pageNo: 1,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 1 · Figure 1',
        bbox: { x: 9.8, y: 33.71, w: 62.48, h: 17.23 }, // widened by wide caption text
        rawText: 'Figure 1: Nested Form XObject architecture diagram showing embedded raster layers.',
        structuredPayload: { figureCaption: 'Figure 1: Nested Form XObject architecture diagram showing embedded raster layers.' },
      },
      {
        pageNo: 1,
        kind: 'figure',
        sectionTitle: null,
        locator: 'Page 1 · Figure #2',
        bbox: { x: 55.56, y: 35.61, w: 32.68, h: 11.36 },
        rawText: 'Embedded Visual Figure #2 on Page 1',
        structuredPayload: { figureCaption: 'Embedded Visual Figure #2 on Page 1' },
      },
    ];
    const visualBoxByIndex = new Map([
      [0, { x: 11.44, y: 33.71, w: 29.41, h: 13.89 }],
      [1, { x: 55.56, y: 35.61, w: 32.68, h: 11.36 }],
    ]);
    const out = deduplicatePageFigureBlocks(blocks, { visualBoxByIndex });
    assert.equal(out.filter((b) => b.kind === 'figure').length, 2);
  });

  it('7a. offline extractPPStructureBlocksFromPages suppresses unclaimed Form XObject bitmaps nested inside claimed figures', () => {
    const pageLines: PositionedPdfLine[] = [
      makeLine(2, 'First line of substantive body prose establishing page font size cleanly.', 8, 8, 82, 1.6, 10.5),
      makeLine(2, 'Second line of substantive body prose describing the study district.', 8, 11, 82, 1.6, 10.5),
      makeLine(2, 'Figure 1: Composite multi-layer urban diagram.', 10, 56, 55, 1.6, 9.5),
    ];
    const blocks = extractPPStructureBlocksFromPages(
      [pageLines],
      [
        [
          { x: 10, y: 20, w: 60, h: 34 }, // primary outer graphic
          { x: 14, y: 24, w: 22, h: 18 }, // nested Form XObject bitmap inside primary graphic
          { x: 74, y: 65, w: 20, h: 16 }, // genuinely separate uncaptioned figure
        ],
      ],
    );

    const figs = blocks.filter((b) => b.kind === 'figure');
    assert.equal(figs.length, 2, `Expected 1 composite Fig 1 + 1 separate diagram, got ${JSON.stringify(figs)}`);
    const fig1 = figs.find((f) => /Figure 1\b/.test(f.locator));
    const separate = figs.find((f) => /Figure #/.test(f.locator));
    assert.ok(fig1?.bbox && separate?.bbox);
    assertBoxClose(fig1.bbox, { x: 10, y: 20, w: 60, h: 37.6 }, 0.5, 'composite fig1');
    assertBoxClose(separate.bbox, { x: 74, y: 65, w: 20, h: 16 }, 0.5, 'separate diagram');
  });

  it('7b. remote tryRemotePaddleXPStructureV3 merges figure_title into figure and redirects table_title to table', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, ready: true, device: 'cpu' }));
        return;
      }
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            totalPages: 4,
            parsedPages: [3, 4],
            result: {
              layoutParsingResults: [
                {
                  pageNo: 3,
                  prunedResult: {
                    width: 1000,
                    height: 1000,
                    parsing_res_list: [
                      {
                        block_label: 'image',
                        block_order: 1,
                        block_content: 'Urban blocks visual layout',
                        block_bbox: [524, 613, 927, 915],
                      },
                      {
                        block_label: 'figure_title',
                        block_order: 2,
                        block_content: 'Fig. 1. Urban blocks in Hangzhou city.',
                        block_bbox: [618, 926, 832, 937],
                      },
                    ],
                  },
                },
                {
                  pageNo: 4,
                  prunedResult: {
                    width: 1000,
                    height: 1000,
                    parsing_res_list: [
                      {
                        block_label: 'table_title',
                        block_order: 1,
                        block_content: 'Table 1 The profile of our used data.',
                        block_bbox: [60, 60, 480, 90],
                      },
                      {
                        block_label: 'table',
                        block_order: 2,
                        block_content: '<table><tr><th>City</th><th>Count</th></tr><tr><td>Hangzhou</td><td>1420</td></tr></table>',
                        block_bbox: [60, 90, 940, 180],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await tryRemotePaddleXPStructureV3(
        {
          projectId: 'p',
          sourceId: 's',
          title: 'Remote Test',
          filename: 'remote.pdf',
          mimeType: 'application/pdf',
          modality: 'document',
          buffer: Buffer.from('%PDF-1.4\n%%EOF\n'),
        },
        {
          modelRouter: {
            isSlotConfigured: async () => false,
            getOnboardingStatus: async () => { throw new Error('unused'); },
            embedTexts: async () => ({ modelId: 'none', vectors: [] }),
            generateStructured: async () => { throw new Error('unused'); },
          },
        },
        { FIELDNOTES_PP_STRUCTURE_URL: `http://127.0.0.1:${port}` },
      );

      assert.ok(res);
      const p3Figs = res.blocks.filter((b) => b.pageNo === 3 && b.kind === 'figure');
      assert.equal(p3Figs.length, 1);
      assert.equal(p3Figs[0]!.locator, 'Page 3 · Figure 1');
      assertBoxClose(p3Figs[0]!.bbox, { x: 52.4, y: 61.3, w: 40.3, h: 32.4 }, 0.3, 'remote P3 Fig 1');

      const p4Figs = res.blocks.filter((b) => b.pageNo === 4 && b.kind === 'figure');
      assert.equal(p4Figs.length, 0, 'remote table_title must NEVER emit a figure');
      const p4Tables = res.blocks.filter((b) => b.pageNo === 4 && b.kind === 'table');
      assert.equal(p4Tables.length, 1);
      assert.equal(p4Tables[0]!.locator, 'Page 4 · Table 1');
      assertBoxClose(p4Tables[0]!.bbox, { x: 6, y: 6, w: 88, h: 12 }, 0.3, 'remote P4 Table 1');
      assert.match(p4Tables[0]!.rawText, /^Table 1 The profile of our used data\./);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('7c. GeminiNativeModalityParser applies unified dedup/table-caption guard for modality=document', async () => {
    const parser = new GeminiNativeModalityParser();
    const payload: GeminiModalityParsePayload = {
      summary: 'Hangzhou study summary.',
      meta: '4 pages',
      dateRecorded: '2026-04-01',
      durationSec: null,
      anchors: [
        {
          anchorKind: 'figure',
          pageNo: 3,
          locator: 'Page 3 · Graphic',
          startSec: null,
          endSec: null,
          bbox: { x: 52.4, y: 61.3, w: 40.3, h: 30.2 },
          speaker: null,
          rawText: 'Urban blocks vector map showing arterial corridors.',
          markdownTable: null,
          latex: null,
          figureCaption: null,
          footnoteMarker: null,
          acousticEvent: null,
          scene: null,
        },
        {
          anchorKind: 'figure',
          pageNo: 3,
          locator: 'Page 3 · Caption',
          startSec: null,
          endSec: null,
          bbox: { x: 61.8, y: 92.6, w: 21.4, h: 1.1 },
          speaker: null,
          rawText: 'Fig. 1. Urban blocks in Hangzhou city.',
          markdownTable: null,
          latex: null,
          figureCaption: 'Fig. 1. Urban blocks in Hangzhou city.',
          footnoteMarker: null,
          acousticEvent: null,
          scene: null,
        },
        {
          anchorKind: 'figure',
          pageNo: 4,
          locator: 'Page 4 · Caption',
          startSec: null,
          endSec: null,
          bbox: { x: 6, y: 6, w: 42, h: 3 },
          speaker: null,
          rawText: 'Table 1 The profile of our used data.',
          markdownTable: null,
          latex: null,
          figureCaption: 'Table 1 The profile of our used data.',
          footnoteMarker: null,
          acousticEvent: null,
          scene: null,
        },
        {
          anchorKind: 'table',
          pageNo: 4,
          locator: 'Page 4 · Table 1',
          startSec: null,
          endSec: null,
          bbox: { x: 6, y: 9, w: 88, h: 9 },
          speaker: null,
          rawText: '| City | Blocks |\n| --- | --- |\n| Hangzhou | 1420 |',
          markdownTable: '| City | Blocks |\n| --- | --- |\n| Hangzhou | 1420 |',
          latex: null,
          figureCaption: null,
          footnoteMarker: null,
          acousticEvent: null,
          scene: null,
        },
      ],
    };

    const router: ModelRouterInterface = {
      isSlotConfigured: async () => true,
      getOnboardingStatus: async () => { throw new Error('unused'); },
      embedTexts: async () => { throw new Error('unused'); },
      generateStructured: async <T>(req: StructuredGenerateInput<T>) => ({
        data: req.outputSchema.parse(payload),
        providerId: 'mock',
        modelId: 'mock-vlm',
      }),
    };

    const res = await parser.parse(
      {
        projectId: 'p',
        sourceId: 'src-doc',
        title: 'Hangzhou Study',
        filename: 'hangzhou.pdf',
        mimeType: 'application/pdf',
        modality: 'document',
        buffer: Buffer.from('%PDF-1.4\n%%EOF\n'),
      },
      { modelRouter: router },
    );

    const p3Figs = res.anchors.filter((a) => a.pageNo === 3 && a.anchorKind === 'figure');
    assert.equal(p3Figs.length, 1);
    assert.equal(p3Figs[0]!.locator, 'Page 3 · Figure 1');
    assertBoxClose(p3Figs[0]!.bboxJson, { x: 52.4, y: 61.3, w: 40.3, h: 32.4 }, 0.2, 'GeminiNative P3 Fig 1');

    const p4Figs = res.anchors.filter((a) => a.pageNo === 4 && a.anchorKind === 'figure');
    assert.equal(p4Figs.length, 0);
    const p4Tables = res.anchors.filter((a) => a.pageNo === 4 && a.anchorKind === 'table');
    assert.equal(p4Tables.length, 1);
    assert.equal(p4Tables[0]!.locator, 'Page 4 · Table 1');
    assertBoxClose(p4Tables[0]!.bboxJson, { x: 6, y: 6, w: 88, h: 12 }, 0.2, 'GeminiNative P4 Table 1');
    assert.match(p4Tables[0]!.rawText, /^Table 1 The profile of our used data\./);
  });
});
