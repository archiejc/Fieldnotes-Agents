import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRouterInterface, StructuredGenerateInput } from '../skills/types';
import { isCoInvestigatorDiscussionPrompt } from '../orchestrator/sidekickOrchestrator';
import {
  DeterministicTextParser,
  GeminiNativeModalityParser,
  normalizeBBox0To100,
  type GeminiModalityParsePayload,
} from './modalityParser';
import {
  assemblePositionedLines,
  convertHtmlTableToMarkdown,
  extractPPStructureBlocksFromPages,
  orderPageLinesByXYCut,
  type PositionedPdfLine,
} from './ppStructureV3Parser';

type ProviderAnchor = GeminiModalityParsePayload['anchors'][number];

function createAnchor(overrides: Partial<ProviderAnchor>): ProviderAnchor {
  return {
    anchorKind: 'paragraph',
    pageNo: null,
    locator: null,
    startSec: null,
    endSec: null,
    bbox: null,
    speaker: null,
    rawText: 'A researcher observed the site.',
    markdownTable: null,
    latex: null,
    figureCaption: null,
    footnoteMarker: null,
    acousticEvent: null,
    scene: null,
    ...overrides,
  };
}

function createRouter(anchors: ProviderAnchor[], durationSec: number | null = null): ModelRouterInterface {
  return {
    async isSlotConfigured() { return true; },
    async getOnboardingStatus() { throw new Error('Unexpected onboarding call'); },
    async embedTexts() { throw new Error('Unexpected embedding call'); },
    async generateStructured<T>(input: StructuredGenerateInput<T>) {
      return {
        data: input.outputSchema.parse({
          anchors,
          durationSec,
          summary: 'A researcher observed the site.',
          meta: '',
          dateRecorded: null,
        }),
        providerId: 'fixture-provider',
        modelId: 'fixture-model',
      };
    },
  };
}

const input = { projectId: 'project', sourceId: 'source', title: 'Field observation' };

function smallMovie(version: 0 | 1): Buffer {
  const header = Buffer.alloc(version === 0 ? 28 : 40);
  header.writeUInt32BE(header.length, 0);
  header.write('mvhd', 4, 'ascii');
  header.writeUInt8(version, 8);
  if (version === 0) {
    header.writeUInt32BE(1_000, 20);
    header.writeUInt32BE(2_000, 24);
  } else {
    header.writeUInt32BE(1_000, 28);
    header.writeBigUInt64BE(2_000n, 32);
  }

  const movie = Buffer.alloc(8);
  movie.writeUInt32BE(movie.length + header.length, 0);
  movie.write('moov', 4, 'ascii');
  return Buffer.concat([movie, header]);
}

test('binary source anchors keep physical locations and reject fabricated page or region defaults', async () => {
  const parser = new GeminiNativeModalityParser();
  const pdfInput = {
    ...input,
    filename: 'field.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4'),
  };
  await assert.rejects(
    parser.parse(pdfInput, { modelRouter: createRouter([createAnchor({})]) }),
    /usable location/,
  );
  const pdf = await parser.parse(pdfInput, {
    modelRouter: createRouter([
      createAnchor({}),
      createAnchor({ pageNo: 3 }),
      createAnchor({ pageNo: 0x8000_0000 }),
      createAnchor({ anchorKind: 'video_keyframe', pageNo: 1 }),
    ]),
  });
  assert.deepEqual(pdf.anchors.map((anchor) => anchor.pageNo), [3]);

  assert.equal(normalizeBBox0To100({ x: 10, y: 10, w: 0, h: 5 }), null);
  assert.equal(normalizeBBox0To100({ x: 110, y: 10, w: 10, h: 5 }), null);
  const photo = await parser.parse({
    ...input,
    filename: 'field.png',
    mimeType: 'image/png',
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  }, { modelRouter: createRouter([createAnchor({ anchorKind: 'image_region' })]) });
  assert.equal(photo.anchors[0]?.locator, 'Box #1 · Full Frame');
  assert.deepEqual(photo.anchors[0]?.bboxJson, { x: 0, y: 0, w: 100, h: 100 });
});

test('movie anchors obey the measured timeline and retain point observations as points', async () => {
  const parser = new GeminiNativeModalityParser();
  const router = createRouter([
    createAnchor({ anchorKind: 'video_keyframe', startSec: 1.25 }),
    createAnchor({ anchorKind: 'audio_segment', startSec: 1.5, endSec: 6 }),
    createAnchor({ anchorKind: 'video_keyframe', startSec: 5, endSec: 8 }),
    createAnchor({ anchorKind: 'image_region', startSec: 1 }),
  ], 12);

  for (const version of [0, 1] as const) {
    const result = await parser.parse({
      ...input,
      filename: 'field.mp4',
      mimeType: 'video/mp4',
      buffer: smallMovie(version),
    }, { modelRouter: router });
    assert.equal(result.durationSec, 2);
    assert.deepEqual(result.anchors.map(({ anchorKind, startSec, endSec, structuredPayloadJson }) =>
      [anchorKind, startSec, endSec, structuredPayloadJson]), [
      ['video_keyframe', 1.25, null, null],
      ['audio_segment', 1.5, 2, null],
    ]);
  }
});

test('notes about media provide text evidence with the selected modality and no invented media metadata', async () => {
  const parser = new DeterministicTextParser();
  for (const modality of ['audio', 'video', 'image'] as const) {
    const note = await parser.parse({
      ...input,
      filename: 'field.txt',
      mimeType: 'text/plain',
      modality,
      textContent: 'The researcher described what they observed.',
    });
    assert.equal(note.modality, modality);
    assert.equal(note.durationSec, null);
    assert.equal(note.waveform, null);
    assert.deepEqual(note.anchors.map(({ anchorKind, startSec, endSec, bboxJson }) =>
      [anchorKind, startSec, endSec, bboxJson]), [['paragraph', null, null, null]]);
  }
});

test('PP-StructureV3 XY-cut reading order separates two-column layouts and extracts tables, formulas, figures, and section prose', () => {
  const mkLine = (
    pageNo: number,
    x: number,
    y: number,
    w: number,
    text: string,
    extraSpans?: Array<{ x: number; text: string }>,
  ): PositionedPdfLine =>
    assemblePositionedLines(
      pageNo,
      extraSpans
        ? extraSpans.map((sp) => ({
            text: sp.text,
            x: sp.x,
            y,
            w: 14,
            h: 1.8,
            fontSize: 10,
          }))
        : [{ text, x, y, w, h: 1.8, fontSize: 10 }],
    )[0]!;

  const page1Lines: PositionedPdfLine[] = [
    mkLine(1, 8, 2, 40, 'Contents lists available at ScienceDirect'),
    mkLine(1, 10, 9, 80, 'Relation-Aware Heterogeneous Graph Neural Networks for Urban Morphology'),
    // Left column (x=8..46)
    mkLine(1, 8, 18, 28, '1. Introduction'),
    mkLine(
      1,
      8,
      22,
      38,
      'Urban morphology regionalization requires multi-scale spatial topology and functional street blocks across metropolitan neighborhoods.',
    ),
    // Right column (x=54..92) interleaved at same Y=18..36
    mkLine(1, 54, 18, 30, '2. Methodology'),
    mkLine(
      1,
      54,
      22,
      38,
      'We formulate message passing over relation-aware heterogeneous edges to capture adjacency and hierarchical containment.',
    ),
    mkLine(1, 54, 28, 36, 'h_i^{(l+1)} = \\sigma(\\sum_{r \\in R} W_r h_j^{(l)}) (1)'),
    mkLine(1, 54, 34, 38, 'Figure 1: Multi-stage heterogeneous urban graph encoder architecture.'),
    // Spanning table at bottom of page 1
    mkLine(1, 10, 56, 75, 'Table 1: Quantitative comparison of regionalization metrics'),
    mkLine(1, 10, 60, 75, '', [
      { x: 10, text: 'Model' },
      { x: 42, text: 'NMI' },
      { x: 68, text: 'Silhouette' },
    ]),
    mkLine(1, 10, 63, 75, '', [
      { x: 10, text: 'RA-HGNN' },
      { x: 42, text: '0.842' },
      { x: 68, text: '0.691' },
    ]),
    // Page 1 References section at very bottom (prose after References should be skipped)
    mkLine(1, 10, 82, 24, 'References'),
    mkLine(1, 10, 86, 78, '[1] Author A, 2024. Journal of Urban Systems 12, 101-120.'),
  ];

  const zones = orderPageLinesByXYCut(page1Lines);
  const orderedText = zones.flatMap((z) => z.lines.map((l) => l.text));
  const introIdx = orderedText.findIndex((t) => t.includes('1. Introduction'));
  const methodIdx = orderedText.findIndex((t) => t.includes('2. Methodology'));
  assert.ok(introIdx >= 0 && methodIdx > introIdx, 'Left column must precede right column');
  assert.ok(
    !orderedText.some((t) => t.includes('ScienceDirect')),
    'Running header boilerplate must be stripped',
  );

  const blocks = extractPPStructureBlocksFromPages([page1Lines]);
  const kinds = blocks.map((b) => b.kind);
  assert.ok(kinds.includes('paragraph'));
  assert.ok(kinds.includes('formula'));
  assert.ok(kinds.includes('figure'));
  assert.ok(kinds.includes('table'));
  assert.ok(
    !blocks.some((b) => b.rawText.includes('Journal of Urban Systems')),
    'Bibliography prose after References heading must not pollute analytical slices',
  );

  const tableBlock = blocks.find((b) => b.kind === 'table');
  assert.ok(tableBlock?.structuredPayload?.markdownTable?.includes('| RA-HGNN | 0.842 | 0.691 |'));

  const htmlMd = convertHtmlTableToMarkdown(
    '<table><tr><th>Metric</th><th>Score</th></tr><tr><td>F1</td><td>0.91</td></tr></table>',
  );
  assert.equal(htmlMd, '| Metric | Score |\n| --- | --- |\n| F1 | 0.91 |');

  // Regression guard: embedded Type1/CID math fonts often emit NUL (\u0000) bytes that must be stripped before PostgreSQL UTF-8 inserts
  const mathLines = assemblePositionedLines(2, [
    { text: 'G = (V,\u0000 E,\u0000 R)', x: 12, y: 20, w: 30, h: 1.8, fontSize: 10 },
  ]);
  assert.equal(mathLines.length, 1);
  assert.equal(mathLines[0]!.text.includes('\u0000'), false);
  assert.equal(mathLines[0]!.text, 'G = (V, E, R)');

  // Regression guard: 2-line ScienceDirect "Table 2" + caption IS extracted as table, while prose "Table 5 summarizes..." stays paragraph
  const page2Lines: PositionedPdfLine[] = [
    mkLine(2, 10, 14, 78, 'Table 5 summarizes the main qualitative rules used in the current residential floor-plan evaluation workflow.'),
    mkLine(2, 10, 26, 18, 'Table 2'),
    mkLine(2, 10, 29, 72, 'Deterministic mapping from intermediate JSON fields to natural language'),
    mkLine(2, 10, 33, 72, '', [
      { x: 10, text: 'Field' },
      { x: 45, text: 'Rule Template' },
    ]),
    mkLine(2, 10, 36, 72, '', [
      { x: 10, text: 'area_m2' },
      { x: 45, text: 'Room usable floor area' },
    ]),
  ];
  const p2Blocks = extractPPStructureBlocksFromPages([page2Lines]);
  const p2Tables = p2Blocks.filter((b) => b.kind === 'table');
  assert.equal(p2Tables.length, 1);
  assert.equal(p2Tables[0]!.locator, 'Page 2 · Table 2');
  assert.ok(p2Tables[0]!.structuredPayload?.markdownTable?.includes('| area_m2 | Room usable floor area |'));
});

test('Sidekick Co-Investigator classifier distinguishes plan/methodology discussions from slice scoping commands', () => {
  assert.equal(
    isCoInvestigatorDiscussionPrompt('现在和sidekick对话任何内容都只会执行一种事情？它不能讨论方案吗？'),
    true,
  );
  assert.equal(
    isCoInvestigatorDiscussionPrompt('结合这两篇论文的切片，帮我讨论一下接下来怎么设计研究方案和本体视角？'),
    true,
  );
  assert.equal(
    isCoInvestigatorDiscussionPrompt("Let's discuss our research plan and compare current sources"),
    true,
  );
  assert.equal(
    isCoInvestigatorDiscussionPrompt('Focus on hardware slices involving Wall Relay Cabinet R-04'),
    false,
  );
  assert.equal(
    isCoInvestigatorDiscussionPrompt('只看包含表格数据的切片'),
    false,
  );
  assert.equal(
    isCoInvestigatorDiscussionPrompt('Restore all slices in Curate'),
    false,
  );
});

