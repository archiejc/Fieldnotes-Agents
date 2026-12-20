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
import { EXPLICIT_FIGURE_NUM_RE } from './parserShared';
import {
  PPStructureV3DocumentParser,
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

  it('8. P1 #4 regression: offline nested-forms PDF keeps hierarchical chapter figures (2.1/2.2 and 2-1/2-2) + standalone separate', async () => {
    const makeNestedFormsPdf = (labelA: string, labelB: string): Buffer => {
      const objects: string[] = [];
      const addObj = (body: string): number => {
        objects.push(body);
        return objects.length;
      };
      const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
      const rgbHex = `${Buffer.from([18, 88, 220, 18, 88, 220, 18, 88, 220, 18, 88, 220]).toString('hex')}>`;
      const imgId = addObj(
        `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`,
      );
      const innerFormStream = 'q 180 0 0 110 10 15 cm /Im1 Do Q';
      const innerFormId = addObj(
        `<< /Type /XObject /Subtype /Form /BBox [0 0 200 140] /Resources << /XObject << /Im1 ${imgId} 0 R >> >> /Length ${innerFormStream.length} >>\nstream\n${innerFormStream}\nendstream`,
      );
      const outerFormStream = 'q 1 0 0 1 60 400 cm /FmInner Do Q';
      const outerFormId = addObj(
        `<< /Type /XObject /Subtype /Form /BBox [0 0 320 600] /Resources << /XObject << /FmInner ${innerFormId} 0 R >> >> /Length ${outerFormStream.length} >>\nstream\n${outerFormStream}\nendstream`,
      );
      const vecFormStream = [
        '0.1 0.3 0.8 RG 2 w',
        '10 10 180 120 re S',
        '0.2 0.6 0.4 rg',
        '30 20 30 70 re f',
        '80 20 30 95 re f',
        '130 20 30 50 re f',
      ].join('\n');
      const vecFormId = addObj(
        `<< /Type /XObject /Subtype /Form /BBox [0 0 200 140] /Length ${vecFormStream.length} >>\nstream\n${vecFormStream}\nendstream`,
      );
      const textFormStream = 'BT /F1 9 Tf 10 10 Td (Journal Header Watermark) Tj ET';
      const textFormId = addObj(
        `<< /Type /XObject /Subtype /Form /BBox [0 0 300 24] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Length ${textFormStream.length} >>\nstream\n${textFormStream}\nendstream`,
      );
      const pageStream = [
        'q 1 0 0 1 60 740 cm /FmText Do Q',
        'q 1 0 0 1 0 0 cm /FmOuter Do Q',
        'q 1 0 0 1 60 190 cm /FmVec Do Q',
        'BT /F1 10 Tf',
        '1 0 0 1 60 680 Tm (1. Introduction) Tj',
        '1 0 0 1 60 660 Tm (Urban lighting reliability and pedestrian route adaptation depend on nocturnal visibility.) Tj',
        '1 0 0 1 60 640 Tm (Field evidence gathered across twelve checkpoints confirms consistent detours after dusk.) Tj',
        '1 0 0 1 60 620 Tm (Maintenance tickets closed during daylight failed to capture twilight switching faults.) Tj',
        '1 0 0 1 60 600 Tm (Relay cabinets exhibited repeated contact chatter below twelve lux ambient illumination.) Tj',
        '1 0 0 1 60 580 Tm (Combining acoustic logs with photometric transects isolates the failing corridor segment.) Tj',
        '1 0 0 1 60 560 Tm (Multi-modal research curation preserves visual diagrams alongside grounded text excerpts.) Tj',
        `1 0 0 1 60 390 Tm (Figure ${labelA}: Nested Form XObject architecture diagram showing embedded raster layers.) Tj`,
        '1 0 0 1 60 365 Tm (Each nested diagram layer retains its exact transform matrix inside the page layout.) Tj',
        `1 0 0 1 60 165 Tm (Figure ${labelB}: Pure vector bar chart exported from statistical analysis pipeline.) Tj`,
        '1 0 0 1 60 140 Tm (Statistical bars quantify nightly pedestrian counts before and after relay repair.) Tj',
        '1 0 0 1 60 120 Tm (Post-repair measurements restored sixteen lux and normal evening footfall levels.) Tj',
        '1 0 0 1 60 100 Tm (All qualitative claims remain tightly anchored to page coordinates and source evidence.) Tj',
        'ET',
        'q 200 0 0 90 340 420 cm /Im1 Do Q',
      ].join('\n');
      const contentId = addObj(`<< /Length ${Buffer.byteLength(pageStream, 'ascii')} >>\nstream\n${pageStream}\nendstream`);
      const pagesId = addObj('PAGES_PLACEHOLDER');
      const pageId = addObj(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imgId} 0 R /FmOuter ${outerFormId} 0 R /FmVec ${vecFormId} 0 R /FmText ${textFormId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      );
      objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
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
    };

    const parser = new PPStructureV3DocumentParser({
      env: {
        PATH: '',
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
    });
    const noRouter: ModelRouterInterface = {
      isSlotConfigured: async () => false,
      getOnboardingStatus: async () => { throw new Error('unused'); },
      embedTexts: async () => ({ modelId: 'none', vectors: [] }),
      generateStructured: async () => { throw new Error('must not call remote model'); },
    };

    for (const [labelA, labelB] of [['2.1', '2.2'], ['2-1', '2-2']] as const) {
      const res = await parser.parse(
        {
          projectId: 'p',
          sourceId: `s-${labelA}`,
          title: `Nested ${labelA}`,
          filename: `nested-${labelA}.pdf`,
          mimeType: 'application/pdf',
          modality: 'document',
          buffer: makeNestedFormsPdf(labelA, labelB),
        },
        { modelRouter: noRouter },
      );
      const figs = res.anchors.filter((a) => a.anchorKind === 'figure');
      assert.equal(figs.length, 3, `${labelA}/${labelB}: expected 3 separate figures, got ${JSON.stringify(figs.map((f) => f.locator))}`);
      assert.ok(figs.some((f) => f.locator === `Page 1 · Figure ${labelA}`), `missing Figure ${labelA}`);
      assert.ok(figs.some((f) => f.locator === `Page 1 · Figure ${labelB}`), `missing Figure ${labelB}`);
      assert.ok(figs.some((f) => /Page 1 · Figure #\d+/.test(f.locator)), 'missing standalone figure');
    }
  });

  it('9. P1 #4 regression: dual vision keeps hierarchical 2.1/2.2 & 2-1/2-2 distinct, rejects "Figure illustrates" as Roman I, and handles true Roman numerals', () => {
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure illustrates the spatial distribution'), false);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure in Section 2'), false);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure In the study'), false);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure X-ray diffraction'), false);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure 2.1: Urban blocks'), true);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure 2-2: Bar chart'), true);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure I: Overview'), true);
    assert.equal(EXPLICIT_FIGURE_NUM_RE.test('Figure II. Comparison'), true);

    for (const provenance of ['host_cli_vision', 'local_vlm_openai'] as const) {
      for (const [labelA, labelB] of [['2.1', '2.2'], ['2-1', '2-2']] as const) {
        const json = JSON.stringify({
          pages: [{
            pageNo: 2,
            blocks: [
              {
                type: 'figure',
                content: `Figure ${labelA}: Spatial clustering across inner districts.`,
                figureCaption: `Figure ${labelA}: Spatial clustering across inner districts.`,
                bbox: { x: 8, y: 12, w: 80, h: 30 },
              },
              {
                type: 'figure',
                content: `Figure ${labelB}: Temporal shift across outer districts.`,
                figureCaption: `Figure ${labelB}: Temporal shift across outer districts.`,
                bbox: { x: 8, y: 48, w: 80, h: 30 },
              },
            ],
          }],
        });
        const figs = parseVisionExtractionToBlocks(json, [2], { provenance }).filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 2, `${provenance} ${labelA}/${labelB}: must stay 2 distinct figures`);
        assert.deepEqual(figs.map((f) => f.locator), [`Page 2 · Figure ${labelA}`, `Page 2 · Figure ${labelB}`]);
      }

      // Two disjoint unnumbered descriptions starting with "Figure illustrates ..." MUST stay 2 separate figures!
      const proseFigJson = JSON.stringify({
        pages: [{
          pageNo: 3,
          blocks: [
            {
              type: 'figure',
              content: 'Figure illustrates the spatial distribution of transit hubs across Hangzhou.',
              figureCaption: null,
              bbox: { x: 8, y: 10, w: 38, h: 28 },
            },
            {
              type: 'figure',
              content: 'Figure illustrates urban vitality scores across commercial streets.',
              figureCaption: null,
              bbox: { x: 54, y: 10, w: 38, h: 28 },
            },
          ],
        }],
      });
      const proseFigs = parseVisionExtractionToBlocks(proseFigJson, [3], { provenance }).filter((b) => b.kind === 'figure');
      assert.equal(proseFigs.length, 2, `${provenance}: "Figure illustrates..." must NOT merge as Roman numeral I`);
      assert.ok(proseFigs.every((f) => /Page 3 · Figure #\d+/.test(f.locator)));

      // True uppercase Roman numerals: Figure I and Figure II stay distinct; duplicate Figure I merges cleanly!
      const romanJson = JSON.stringify({
        pages: [{
          pageNo: 5,
          blocks: [
            {
              type: 'figure',
              content: 'Figure I: Baseline urban network topology.',
              figureCaption: 'Figure I: Baseline urban network topology.',
              bbox: { x: 8, y: 10, w: 38, h: 25 },
            },
            {
              type: 'figure',
              content: 'Figure I: Baseline urban network topology.',
              figureCaption: 'Figure I: Baseline urban network topology.',
              bbox: { x: 9, y: 11, w: 37, h: 24 },
            },
            {
              type: 'figure',
              content: 'Figure II: Optimized transit network topology.',
              figureCaption: 'Figure II: Optimized transit network topology.',
              bbox: { x: 54, y: 10, w: 38, h: 25 },
            },
          ],
        }],
      });
      const romanFigs = parseVisionExtractionToBlocks(romanJson, [5], { provenance }).filter((b) => b.kind === 'figure');
      assert.equal(romanFigs.length, 2, `${provenance}: Figure I dup merges and Figure II stays distinct`);
      assert.deepEqual(romanFigs.map((f) => f.locator), ['Page 5 · Figure I', 'Page 5 · Figure II']);
    }
  });

  it('10. P1 #5 regression: SRC02 P3 keeps parent Figure 1 identity & main caption stable when absorbing longer subpanel captions (all orders)', () => {
    const parent = {
      type: 'figure',
      content: 'Fig. 1. Location overview of study area.',
      figureCaption: 'Fig. 1. Location overview of study area.',
      bbox: { x: 12, y: 47, w: 76, h: 44 },
    };
    const subA = {
      type: 'figure',
      content: 'Fig. 1(a). Locations of the three cities in Jiangsu province.',
      figureCaption: 'Fig. 1(a). Locations of the three cities in Jiangsu province.',
      bbox: { x: 14, y: 50, w: 34, h: 36 },
    };
    const subB = {
      type: 'figure',
      content: 'Fig. 1(b). Land use.',
      figureCaption: 'Fig. 1(b). Land use.',
      bbox: { x: 52, y: 50, w: 34, h: 36 },
    };

    const orders = [
      ['parent->a->b', [parent, subA, subB]],
      ['a->b->parent', [subA, subB, parent]],
      ['b->a->parent', [subB, subA, parent]],
    ] as const;

    for (const provenance of ['host_cli_vision', 'local_vlm_openai'] as const) {
      for (const [label, blocks] of orders) {
        const json = JSON.stringify({ pages: [{ pageNo: 3, blocks }] });
        const figs = parseVisionExtractionToBlocks(json, [3], { provenance }).filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1, `${provenance} (${label}): expected 1 fused figure, got ${figs.length}`);
        assert.equal(figs[0]!.locator, 'Page 3 · Figure 1');
        assert.equal(figs[0]!.structuredPayload?.figureCaption, 'Fig. 1. Location overview of study area.');
        assertBoxClose(figs[0]!.bbox, { x: 12, y: 47, w: 76, h: 44 }, 0.2, `${provenance} (${label})`);
        assert.match(figs[0]!.rawText, /Location overview of study area/);
        assert.match(figs[0]!.rawText, /Jiangsu province/);
        assert.match(figs[0]!.rawText, /Land use/);
      }
    }
  });

  it('11. P1 #6 regression: tight Chinese table captions never emit figures AND table auto-counters never hijack adjacent captions', () => {
    assert.equal(isTableCaptionText('表1数据来源'), true);
    assert.equal(isTableCaptionText('表 1数据来源'), true);
    assert.equal(isTableCaptionText('表2.1城市形态指标'), true);
    assert.equal(isTableCaptionText('表2-1实验参数'), true);
    assert.equal(isTableCaptionText('Table 1 The profile of our used data.'), true);
    assert.equal(isTableCaptionText('Tab. 2: Ablation'), true);
    assert.equal(isTableCaptionText('Tablets were given'), false);
    assert.equal(isTableCaptionText('Table illustrates the trend.'), false);

    for (const provenance of ['host_cli_vision', 'local_vlm_openai'] as const) {
      // A) Tight Chinese table caption emitted as type="figure" or type="caption"
      for (const badType of ['figure', 'caption'] as const) {
        const tightZhJson = JSON.stringify({
          pages: [{
            pageNo: 4,
            blocks: [
              {
                type: badType,
                content: '表1数据来源',
                figureCaption: '表1数据来源',
                bbox: { x: 6, y: 6, w: 42, h: 3 },
              },
              {
                type: 'table',
                content: '',
                markdownTable: '| 城市 | 街区数 |\n| --- | --- |\n| 杭州 | 1420 |',
                bbox: { x: 6, y: 9, w: 88, h: 9 },
              },
            ],
          }],
        });
        const blocks = parseVisionExtractionToBlocks(tightZhJson, [4], { provenance });
        assert.equal(blocks.filter((b) => b.kind === 'figure').length, 0, `${provenance} (${badType}): tight Chinese table caption must emit 0 figures`);
        const tables = blocks.filter((b) => b.kind === 'table');
        assert.equal(tables.length, 1);
        assert.equal(tables[0]!.locator, 'Page 4 · Table 1');
        assertBoxClose(tables[0]!.bbox, { x: 6, y: 6, w: 88, h: 12 }, 0.2, `${provenance} tight zh (${badType})`);
        assert.match(tables[0]!.rawText, /^表1数据来源/);
      }

      // B) Multi-table same-page same-column WITHOUT embedded table captions (auto-counter 2 must NOT hijack Table 2!)
      const multiTableJson = JSON.stringify({
        pages: [{
          pageNo: 4,
          blocks: [
            {
              type: 'caption',
              content: 'Table 2 Counts for Hangzhou',
              figureCaption: 'Table 2 Counts for Hangzhou',
              bbox: { x: 8, y: 8, w: 48, h: 2 },
            },
            {
              type: 'table',
              content: '',
              markdownTable: '| District | Count |\n| --- | --- |\n| Xihu | 412 |',
              bbox: { x: 8, y: 10, w: 84, h: 10 },
            },
            {
              type: 'caption',
              content: 'Table 3 Counts for Beijing',
              figureCaption: 'Table 3 Counts for Beijing',
              bbox: { x: 8, y: 55, w: 48, h: 2 },
            },
            {
              type: 'table',
              content: '',
              markdownTable: '| District | Count |\n| --- | --- |\n| Haidian | 538 |',
              bbox: { x: 8, y: 57, w: 84, h: 10 },
            },
          ],
        }],
      });
      const multiBlocks = parseVisionExtractionToBlocks(multiTableJson, [4], { provenance });
      assert.equal(multiBlocks.filter((b) => b.kind === 'figure').length, 0, `${provenance}: 0 figures expected`);
      assert.equal(multiBlocks.filter((b) => b.kind === 'paragraph').length, 0, `${provenance}: 0 demoted table-caption paragraphs expected`);
      const multiTables = multiBlocks.filter((b) => b.kind === 'table');
      assert.equal(multiTables.length, 2, `${provenance}: expected 2 tables`);
      assert.equal(multiTables[0]!.locator, 'Page 4 · Table 2');
      assertBoxClose(multiTables[0]!.bbox, { x: 8, y: 8, w: 84, h: 12 }, 0.2, `${provenance} Hangzhou table`);
      assert.match(multiTables[0]!.rawText, /^Table 2 Counts for Hangzhou/);
      assert.match(multiTables[0]!.rawText, /Xihu/);
      assert.equal(multiTables[1]!.locator, 'Page 4 · Table 3');
      assertBoxClose(multiTables[1]!.bbox, { x: 8, y: 55, w: 84, h: 12 }, 0.2, `${provenance} Beijing table`);
      assert.match(multiTables[1]!.rawText, /^Table 3 Counts for Beijing/);
      assert.match(multiTables[1]!.rawText, /Haidian/);

      // C) Multi-table with explicit hierarchical printed numbers (Table 2.1 & Table 2.2)
      const explicitHierJson = JSON.stringify({
        pages: [{
          pageNo: 6,
          blocks: [
            {
              type: 'table',
              content: 'Table 2.1 Urban metrics',
              markdownTable: '| City | Score |\n| --- | --- |\n| Hangzhou | 0.88 |',
              bbox: { x: 8, y: 12, w: 84, h: 12 },
            },
            {
              type: 'table',
              content: 'Table 2.2 Ablation metrics',
              markdownTable: '| Model | F1 |\n| --- | --- |\n| Base | 0.79 |',
              bbox: { x: 8, y: 42, w: 84, h: 12 },
            },
          ],
        }],
      });
      const hierTables = parseVisionExtractionToBlocks(explicitHierJson, [6], { provenance }).filter((b) => b.kind === 'table');
      assert.equal(hierTables.length, 2);
      assert.deepEqual(hierTables.map((t) => t.locator), ['Page 6 · Table 2.1', 'Page 6 · Table 2.2']);

      // D) Single uncaptioned table with NO caption on page keeps clean `Page P · Table 1` locator
      const singleUncapJson = JSON.stringify({
        pages: [{
          pageNo: 7,
          blocks: [
            {
              type: 'table',
              content: '',
              markdownTable: '| Metric | Value |\n| --- | --- |\n| Lux | 12.4 |',
              bbox: { x: 10, y: 30, w: 80, h: 20 },
            },
          ],
        }],
      });
      const singleTables = parseVisionExtractionToBlocks(singleUncapJson, [7], { provenance }).filter((b) => b.kind === 'table');
      assert.equal(singleTables.length, 1);
      assert.equal(singleTables[0]!.locator, 'Page 7 · Table 1');
    }
  });
});
