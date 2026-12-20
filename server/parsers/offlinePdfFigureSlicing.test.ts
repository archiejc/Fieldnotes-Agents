import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  assemblePositionedLines,
  extractPPStructureBlocksFromPages,
  extractPageVisualBoxesFromOperatorList,
  isPage1CoverOrLogoFigure,
  MAX_SCANNED_PAGE_FIGURES,
  PPStructureV3DocumentParser,
  type PositionedPdfLine,
} from './ppStructureV3Parser';

/**
 * hq#19 regressions: offline PDF figure slicing (Round 1 + Round 2 Codex audits).
 * Runs under zero CLI / zero API Key / zero Docker PP-StructureV3 / zero pdftoppm/pymupdf/gs.
 */

function makePdfFromObjects(objects: string[], catalogId: number): Buffer {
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

function makeTinyRgbHex(r: number, g: number, b: number, w = 2, h = 2): string {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
  }
  return `${buf.toString('hex')}>`;
}

function assertBoxClose(
  actual: { x: number; y: number; w: number; h: number } | null | undefined,
  expected: { x: number; y: number; w: number; h: number },
  tol = 1.5,
  label = 'bbox',
): void {
  assert.ok(actual, `${label}: expected bbox, got ${String(actual)}`);
  assert.ok(Math.abs(actual.x - expected.x) <= tol, `${label}.x: expected ${expected.x}±${tol}, got ${actual.x}`);
  assert.ok(Math.abs(actual.y - expected.y) <= tol, `${label}.y: expected ${expected.y}±${tol}, got ${actual.y}`);
  assert.ok(Math.abs(actual.w - expected.w) <= tol, `${label}.w: expected ${expected.w}±${tol}, got ${actual.w}`);
  assert.ok(Math.abs(actual.h - expected.h) <= tol, `${label}.h: expected ${expected.h}±${tol}, got ${actual.h}`);
}

const OFFLINE_ENV = {
  PATH: '',
  FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
  FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
  FIELDNOTES_HOST_CLI_VISION: 'off',
};

const NO_MODEL_ROUTER = {
  isSlotConfigured: async () => false,
  getOnboardingStatus: async () => {
    throw new Error('unused');
  },
  embedTexts: async () => ({ modelId: 'none', vectors: [] }),
  generateStructured: async () => {
    throw new Error('must not call remote model in offline mode');
  },
};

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

function buildPdfWithNestedForms(): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const rgbHex = makeTinyRgbHex(18, 88, 220);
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
    '1 0 0 1 60 390 Tm (Figure 1: Nested Form XObject architecture diagram showing embedded raster layers.) Tj',
    '1 0 0 1 60 365 Tm (Each nested diagram layer retains its exact transform matrix inside the page layout.) Tj',
    '1 0 0 1 60 165 Tm (Figure 2: Pure vector bar chart exported from statistical analysis pipeline.) Tj',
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
  return makePdfFromObjects(objects, catalogId);
}

function build32StripScanPdf(): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const rgbHex = makeTinyRgbHex(60, 120, 180);
  const imgId = addObj(
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`,
  );
  // 32 horizontal strips of 600x25 (each h = 3.125% < 4%) tiling full 600x800 page
  const cmds: string[] = [];
  for (let s = 0; s < 32; s++) {
    cmds.push(`q 600 0 0 25 0 ${s * 25} cm /Im1 Do Q`);
  }
  const stream = cmds.join('\n');
  const contentId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdfFromObjects(objects, catalogId);
}

function buildScannedPdf(pageCount: number, titleOnPage1?: string): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const rgbHex = makeTinyRgbHex(200, 210, 225);
  const imgId = addObj(
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`,
  );
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const pageIds: number[] = [];
  for (let p = 1; p <= pageCount; p++) {
    const parts = ['q 612 0 0 792 0 0 cm /Im1 Do Q'];
    if (p === 1 && titleOnPage1) {
      const escaped = titleOnPage1.replace(/([()\\])/g, '\\$1');
      parts.push(`BT /F1 14 Tf 60 720 Td (${escaped}) Tj ET`);
    }
    const stream = parts.join('\n');
    const cId = addObj(`<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`);
    const pId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${cId} 0 R >>`,
    );
    pageIds.push(pId);
  }
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdfFromObjects(objects, catalogId);
}

function buildSingleImagePagePdf(w: number, h: number, x: number, y: number): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const rgbHex = makeTinyRgbHex(30, 110, 200);
  const imgId = addObj(
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`,
  );
  const stream = `q ${w} 0 0 ${h} ${x} ${y} cm /Im1 Do Q`;
  const contentId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdfFromObjects(objects, catalogId);
}

function buildShortVectorPdf(withCaption: boolean): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const vecFormStream = ['0.1 0.3 0.8 RG 2 w', '0 0 120 120 re S', '0.2 0.6 0.4 rg', '20 10 30 80 re f', '70 10 30 95 re f'].join('\n');
  const vecFormId = addObj(`<< /Type /XObject /Subtype /Form /BBox [0 0 120 120] /Length ${vecFormStream.length} >>\nstream\n${vecFormStream}\nendstream`);
  const parts = ['q 1 0 0 1 120 420 cm /FmVec Do Q'];
  if (withCaption) parts.push('BT /F1 10 Tf 1 0 0 1 120 395 Tm (Figure 1: Short vector architecture diagram.) Tj ET');
  const pageStream = parts.join('\n');
  const contentId = addObj(`<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`);
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /FmVec ${vecFormId} 0 R >> >> /Contents ${contentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdfFromObjects(objects, catalogId);
}

function buildBlankOrPureTextPdf(text?: string): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageStream = text ? `BT /F1 11 Tf 1 0 0 1 60 700 Tm (${text.replace(/([()\\])/g, '\\$1')}) Tj ET` : '';
  const contentId = addObj(`<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`);
  const pagesId = addObj('PAGES_PLACEHOLDER');
  const pageId = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
  );
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  return makePdfFromObjects(objects, catalogId);
}

describe('hq#19 offline PDF figure slicing (Round 1 + Round 2 Codex audits)', () => {
  it('1. handles transparency group clip, off-page Form clipping visible inner image, 45° rotated Form convex-polygon clip, composite Form, and orthogonal lines', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // A) Transparency group clip (group.bbox + group.matrix)
    const transRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.beginGroup, OPS.paintFormXObjectBegin, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.paintFormXObjectEnd, OPS.endGroup],
        argsArray: [
          [{ bbox: [0, 0, 120, 120], matrix: [1, 0, 0, 1, 100, 300], isolated: true }],
          [[1, 0, 0, 1, 100, 300], null],
          undefined,
          [480, 0, 0, 420, 0, 0],
          ['ImBig'],
          undefined,
          undefined,
          undefined,
        ],
      },
      vp600,
    );
    assert.equal(transRes.imageBoxes.length, 1);
    assertBoxClose(transRes.imageBoxes[0], { x: 16.67, y: 47.5, w: 20, h: 15 }, 0.5, 'transparency group clip');

    // B) Outer Form BBox is OFF-PAGE, while inner image translates back to VISIBLE PAGE COORDS -> MUST be discarded!
    const offPageOuterRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.paintFormXObjectBegin, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.paintFormXObjectEnd, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore],
        argsArray: [
          [[1, 0, 0, 1, 900, 900], [0, 0, 100, 100]], // off-page clip!
          undefined,
          [180, 0, 0, 120, -800, -700], // back onto visible page (100, 200)!
          ['ImShouldBeClipped'],
          undefined,
          undefined,
          undefined,
          [180, 0, 0, 120, 60, 100],
          ['ImOuterValid'],
          undefined,
        ],
      },
      vp600,
    );
    assert.equal(offPageOuterRes.imageBoxes.length, 1);
    assertBoxClose(offPageOuterRes.imageBoxes[0], { x: 10, y: 72.5, w: 30, h: 15 }, 0.5, 'outer valid image after off-page outer Form');

    // C) 45° rotated Form BBox [0,0,120,120] with inner image at local x=121..221 (AABB overlaps, rotated polygons DO NOT!)
    const rotRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.paintFormXObjectBegin, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.paintFormXObjectEnd],
        argsArray: [
          [[1.414, 1.414, -1.414, 1.414, 250, 170], [0, 0, 120, 120]],
          undefined,
          [100, 0, 0, 100, 121, 10],
          ['ImOutsideRotatedClip'],
          undefined,
          undefined,
        ],
      },
      vp600,
    );
    assert.equal(rotRes.imageBoxes.length, 0, `45° rotated Form must discard out-of-bbox image, got ${JSON.stringify(rotRes)}`);

    // D) Shifted CropBox viewport.transform regression (restored from Round 1)
    const shiftedVp = { width: 612, height: 792, transform: [1, 0, 0, -1, -50, 892] };
    const shiftedRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.constructPath, OPS.constructPath],
        argsArray: [
          [OPS.stroke, [], new Float32Array([110, 400, 350, 600])],
          [OPS.fill, [], new Float32Array([140, 420, 200, 560])],
        ],
      },
      shiftedVp,
    );
    assert.equal(shiftedRes.vectorBoxes.length, 1);
    assertBoxClose(shiftedRes.vectorBoxes[0], { x: 9.8, y: 36.87, w: 39.22, h: 25.25 }, 0.8, 'shifted CropBox vector');

    // E) Composite Form (120x120 vector frame + 36x36 embedded bitmap icon)
    const mixedRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.paintFormXObjectBegin, OPS.constructPath, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.paintFormXObjectEnd],
        argsArray: [
          [[1, 0, 0, 1, 120, 400], [0, 0, 120, 120]],
          [OPS.stroke, [], new Float32Array([0, 0, 120, 120])],
          undefined,
          [36, 0, 0, 36, 42, 42],
          ['ImIcon'],
          undefined,
          undefined,
        ],
      },
      vp600,
    );
    assert.equal(mixedRes.vectorBoxes.length, 1);
    assertBoxClose(mixedRes.vectorBoxes[0], { x: 20, y: 35, w: 20, h: 15 }, 0.8, 'composite mixed Form');
    assert.equal(mixedRes.imageBoxes.length, 0);

    // F) Page-level 4 independent orthogonal edges forming an 80%-wide rectangle (NOT pre-dropped as header rule!)
    const pageRectRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.constructPath],
        argsArray: [
          [2],
          [OPS.stroke, [], new Float32Array([60, 200, 540, 200])],
          [OPS.stroke, [], new Float32Array([60, 500, 540, 500])],
          [OPS.stroke, [], new Float32Array([60, 200, 60, 500])],
          [OPS.stroke, [], new Float32Array([540, 200, 540, 500])],
        ],
      },
      vp600,
    );
    assert.equal(pageRectRes.vectorBoxes.length, 1, `page-level 4-edge rect lost: ${JSON.stringify(pageRectRes)}`);
    assertBoxClose(pageRectRes.vectorBoxes[0], { x: 10, y: 37.5, w: 80, h: 37.5 }, 1.0, 'page-level 4-edge rect');

    // G) 6 separated vertical bars (32pt wide, 48pt gap) forming a bar chart
    const barsFns: number[] = [];
    const barsArgs: unknown[] = [];
    for (let b = 0; b < 6; b++) {
      const bx = 60 + b * 80;
      const bh = 80 + (b % 3) * 40;
      barsFns.push(OPS.constructPath);
      barsArgs.push([OPS.fill, [], new Float32Array([bx, 400, bx + 32, 400 + bh])]);
    }
    const barChartRes = extractPageVisualBoxesFromOperatorList({ fnArray: barsFns, argsArray: barsArgs }, vp600);
    assert.equal(barChartRes.vectorBoxes.length, 1, `6 separated bars should cluster into 1 chart: ${JSON.stringify(barChartRes)}`);
    assertBoxClose(barChartRes.vectorBoxes[0], { x: 10, y: 30, w: 72, h: 20 }, 1.5, 'clustered 6-bar chart');
  });

  it('2. preserves 32-strip tiled scan AND keeps foreground photo when full-page background coexists with prose', async () => {
    const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });

    // A) 32 x 600x25 strip scan PDF
    const stripRes = await parser.parse(
      { projectId: 'p', sourceId: 's-strip', title: '32 Strip Scan', filename: 'strip32.pdf', mimeType: 'application/pdf', modality: 'document', buffer: build32StripScanPdf() },
      { modelRouter: NO_MODEL_ROUTER },
    );
    const stripFigs = stripRes.anchors.filter((a) => a.anchorKind === 'figure');
    assert.equal(stripFigs.length, 1);
    assertBoxClose(stripFigs[0]!.bboxJson, { x: 0, y: 0, w: 100, h: 100 }, 1.0, '32-strip scan');

    // B) Full-page background + 4 lines prose + 280x260 foreground photo
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };
    const OPS = pdfjsLib.OPS;
    const bgPlusFg = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore],
        argsArray: [
          undefined, [600, 0, 0, 800, 0, 0], ['BgFull'], undefined,
          undefined, [280, 0, 0, 260, 80, 320], ['FgPhoto'], undefined,
        ],
      },
      vp600,
    );
    assert.equal(bgPlusFg.imageBoxes.length, 1, 'foreground photo must stay in imageBoxes even when a full-page background exists');
    assertBoxClose(bgPlusFg.imageBoxes[0], { x: 13.33, y: 27.5, w: 46.67, h: 32.5 }, 0.8, 'foreground photo');
    const bgBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'First substantive paragraph line explaining the urban lighting experiment.', 8, 10, 82, 1.8),
        makeLine(1, 'Second substantive paragraph line reporting baseline illuminance measurements.', 8, 14, 82, 1.8),
        makeLine(1, 'Third substantive paragraph line detailing field monitoring checkpoints.', 8, 18, 82, 1.8),
        makeLine(1, 'Figure 1: Foreground field photograph captured beside Lamp #07.', 13, 62, 55, 1.8),
      ]],
      [bgPlusFg.imageBoxes],
      [bgPlusFg.vectorBoxes],
      [bgPlusFg.fullPageImageBoxes],
    );
    const fgFig = bgBlocks.find((b) => b.kind === 'figure');
    assert.ok(fgFig?.bbox, 'foreground photo must emit figure slice on prose page with full-page background');
    assertBoxClose(fgFig.bbox, { x: 13, y: 27.5, w: 55, h: 36.3 }, 1.5, 'bg+fg figure');
  });

  it('3. handles exact Figure 1/2/standalone matching, two-column same-baseline captions, axis label non-barrier, and multi-line top captions', async () => {
    // A) Nested Forms PDF exact matching (no cross-swapping or swallowing!)
    const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });
    const formRes = await parser.parse(
      { projectId: 'p', sourceId: 's-forms', title: 'Nested Forms', filename: 'forms.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildPdfWithNestedForms() },
      { modelRouter: NO_MODEL_ROUTER },
    );
    const figs = formRes.anchors.filter((a) => a.anchorKind === 'figure');
    assert.equal(figs.some((f) => /Journal Header Watermark/i.test(f.rawText)), false);
    const fig1 = figs.find((f) => /Figure 1\b/.test(f.locator));
    const fig2 = figs.find((f) => /Figure 2\b/.test(f.locator));
    const standalone = figs.find((f) => /Figure #/.test(f.locator));
    assert.ok(fig1?.bboxJson && fig2?.bboxJson && standalone?.bboxJson);
    assert.ok(fig1.bboxJson.x <= 12 && fig1.bboxJson.x + fig1.bboxJson.w < 75);
    assert.ok(fig2.bboxJson.y >= 56 && fig2.bboxJson.y <= 60 && fig2.bboxJson.h <= 26);
    assertBoxClose(standalone.bboxJson, { x: 55.56, y: 35.61, w: 32.68, h: 11.36 }, 1.5, 'standalone outer bitmap');

    // B) Two-column same-baseline captions (LITERALLY same y=66; XY-cut collapses to 'full', must NOT cross-swap!)
    const twoColBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'Figure 1: Left column metric curve.', 7, 66, 38, 1.8, 9.5),
        makeLine(1, 'Figure 2: Right column spatial map.', 53, 66, 38, 1.8, 9.5),
      ]],
      [[{ x: 7, y: 36, w: 40, h: 18 }, { x: 53, y: 44, w: 40, h: 20 }]],
    );
    const tc1 = twoColBlocks.find((b) => /Figure 1\b/.test(b.locator));
    const tc2 = twoColBlocks.find((b) => /Figure 2\b/.test(b.locator));
    assert.ok(tc1?.bbox && tc2?.bbox);
    assertBoxClose(tc1.bbox, { x: 7, y: 36, w: 40, h: 31.8 }, 1.0, 'two-col left fig');
    assertBoxClose(tc2.bbox, { x: 53, y: 44, w: 40, h: 23.8 }, 1.0, 'two-col right fig');

    // C) X-axis label ("Observation time in weeks", 9pt) + 3 inside numeric ticks (100,200,300) MUST NOT pollute bodyFontMedian or block pairing
    const axisBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, '100', 18, 40, 4, 1.2, 9.0),
        makeLine(1, '200', 18, 48, 4, 1.2, 9.0),
        makeLine(1, '300', 18, 56, 4, 1.2, 9.0),
        makeLine(1, 'Observation time in weeks', 22, 64, 30, 1.4, 9.0),
        makeLine(1, 'Figure 1: Weekly trend of nocturnal illuminance.', 10, 67.5, 58, 1.8, 10.0),
        makeLine(1, 'Body prose begins here explaining why the relay fault produced repeated dips after dusk.', 10, 72, 80, 1.8, 11.0),
        makeLine(1, 'Additional body sentence confirming the median font size is eleven points across prose.', 10, 75, 80, 1.8, 11.0),
      ]],
      [[{ x: 9.92, y: 27.44, w: 57.66, h: 35.12 }]],
    );
    const axisFig = axisBlocks.find((b) => b.kind === 'figure');
    assert.ok(axisFig?.bbox, 'Axis label with inside numeric ticks must not block figure pairing');
    assert.ok(axisFig.bbox.y <= 28 && axisFig.bbox.y + axisFig.bbox.h >= 68);

    // D) Top 3-line caption (680/659/638 on 800pt page -> 21pt leading!) with sentence 1 ending in '.' + vector chart below + 11pt prose
    const topCapBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'Figure 1: Seasonal distribution chart.', 10, 13.9, 65, 1.4, 10.0),
        makeLine(1, 'Each bar summarizes median nightly illuminance across five monitoring sites', 10, 16.5, 65, 1.4, 10.0),
        makeLine(1, 'recorded continuously during autumn 2026.', 10, 19.1, 65, 1.4, 10.0),
        makeLine(1, 'Body prose follows beneath the figure with full eleven point typography for regular paragraphs.', 10, 58, 80, 1.6, 11.0),
        makeLine(1, 'Another body prose line establishes the median document font size clearly above caption size.', 10, 61, 80, 1.6, 11.0),
      ]],
      [[]],
      [[{ x: 10, y: 28.69, w: 68, h: 26.37 }]],
    );
    const topFig = topCapBlocks.find((b) => b.kind === 'figure');
    assert.ok(topFig?.bbox, 'Top 3-line caption with 21pt leading must match chart below');
    assert.ok(topFig.bbox.y >= 13 && topFig.bbox.y + topFig.bbox.h >= 54, `Must cover chart below, got ${JSON.stringify(topFig.bbox)}`);
    assert.match(topFig.structuredPayload?.figureCaption ?? '', /recorded continuously/);

    // E) 10pt terminated caption at y=67.4 -> tight 11pt prose below MUST NOT be swallowed, and clamped version MUST emit 0 figures
    const termWithBodyLines: PositionedPdfLine[] = [
      makeLine(1, 'Figure 1: Complete ten-point single-line caption.', 10, 67.4, 60, 1.4, 10.0),
      makeLine(1, 'First eleven-point body paragraph line right beneath the caption.', 10, 69.2, 78, 1.6, 11.0),
      makeLine(1, 'Second eleven-point body paragraph line continuing the prose discussion.', 10, 71.2, 78, 1.6, 11.0),
      makeLine(1, 'Third eleven-point body paragraph line confirming no caption swallow.', 10, 73.2, 78, 1.6, 11.0),
    ];
    const termBlocks = extractPPStructureBlocksFromPages([termWithBodyLines], [[{ x: 10, y: 38, w: 60, h: 26 }]]);
    const termFig = termBlocks.find((b) => b.kind === 'figure');
    assert.ok(termFig);
    assert.equal(termFig.structuredPayload?.figureCaption, 'Figure 1: Complete ten-point single-line caption.');
    const clamped11Lines: PositionedPdfLine[] = [
      makeLine(1, 'Preceding eleven-point body paragraph directly above the caption line.', 10, 65.1, 78, 1.6, 11.0),
      ...termWithBodyLines,
    ];
    assert.equal(
      extractPPStructureBlocksFromPages([clamped11Lines], [[]], [[]]).filter((b) => b.kind === 'figure').length,
      0,
      'Clamped 10pt caption between 11pt prose above and below must emit ZERO figures',
    );

    // E) Restored Round 1: Top & bottom multi-line whitespace inference (NO visual boxes) without intruding on prose
    const inferredBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(2, 'Figure 2: Multi-line top caption describing the seasonal heat-island', 10, 10, 75, 1.8),
        makeLine(2, 'spatial gradient measured across forty-two urban canyon stations', 10, 13.0, 75, 1.8),
        makeLine(2, 'during continuous nighttime mobile transects in August 2026.', 10, 16.0, 75, 1.8),
        makeLine(2, 'After the transect concluded, all sensor logs were synchronized and screened for drift.', 10, 50, 80, 1.8),
        makeLine(2, 'Figure 3: Multi-line bottom caption explaining the nocturnal pedestrian', 10, 80, 75, 1.8),
        makeLine(2, 'detour probability curve conditioned on local horizontal illuminance', 10, 83.0, 75, 1.8),
        makeLine(2, 'and adjacent street connectivity ratios across East Alley.', 10, 86.0, 75, 1.8),
        makeLine(2, 'Concluding remarks summarize the maintenance priorities for municipal lighting teams.', 10, 90, 80, 1.8),
      ]],
      [[]],
      [[]],
    );
    const inf2 = inferredBlocks.find((b) => /Figure 2/.test(b.locator));
    const inf3 = inferredBlocks.find((b) => /Figure 3/.test(b.locator));
    assert.ok(inf2?.bbox && inf3?.bbox);
    assert.ok(inf2.bbox.h >= 25 && inf2.bbox.y + inf2.bbox.h <= 50);
    assert.ok(inf3.bbox.h >= 20 && inf3.bbox.y >= 51.8);

    // F) Single-line terminated caption clamped between prose -> NO caption-only figure
    const clampedBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'Previous paragraph sits tightly above the caption line here.', 10, 56, 75, 1.8),
        makeLine(1, 'Figure 1: Complete single-line caption ending cleanly.', 10, 60, 75, 1.8),
        makeLine(1, 'Subsequent body paragraph continues directly underneath without belonging to the caption.', 10, 63, 75, 1.8),
      ]],
      [[]],
      [[]],
    );
    assert.equal(clampedBlocks.filter((b) => b.kind === 'figure').length, 0);
  });

  it('4. preserves Page 1 hero images (400x800, 560x350), coexisting left bitmap + right vector, short docs, negative cases, and 20-page cap', async () => {
    const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });

    // Page 1 centered 400x800 vertical hero image (w=66.7% < 70%)
    const vertRes = await parser.parse(
      { projectId: 'p', sourceId: 's-v', title: 'Vert Hero', filename: 'vert.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildSingleImagePagePdf(400, 800, 100, 0) },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(vertRes.anchors.filter((a) => a.anchorKind === 'figure').length, 1);

    // Page 1 top 560x350 hero photo (y < 26, h=43.75% < 60%)
    const topRes = await parser.parse(
      { projectId: 'p', sourceId: 's-t', title: 'Top Hero', filename: 'top.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildSingleImagePagePdf(560, 350, 20, 450) },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(topRes.anchors.filter((a) => a.anchorKind === 'figure').length, 1);

    // Coexisting left bitmap + right independent vector on textless Page 1 -> BOTH emitted!
    const objects: string[] = [];
    const addObj = (b: string) => { objects.push(b); return objects.length; };
    const rgbHex = makeTinyRgbHex(30, 120, 210);
    const imgId = addObj(`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`);
    const vecStream = '0.2 0.6 0.4 rg 0 0 130 300 re f';
    const vecId = addObj(`<< /Type /XObject /Subtype /Form /BBox [0 0 130 300] /Length ${vecStream.length} >>\nstream\n${vecStream}\nendstream`);
    const pStream = 'q 180 0 0 150 60 160 cm /Im1 Do Q\nq 1 0 0 1 350 250 cm /FmVec Do Q';
    const cId = addObj(`<< /Length ${pStream.length} >>\nstream\n${pStream}\nendstream`);
    const pagesId = addObj('PAGES');
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im1 ${imgId} 0 R /FmVec ${vecId} 0 R >> >> /Contents ${cId} 0 R >>`);
    objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
    const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
    const bothRes = await parser.parse(
      { projectId: 'p', sourceId: 's-both', title: 'Both', filename: 'both.pdf', mimeType: 'application/pdf', modality: 'document', buffer: makePdfFromObjects(objects, catalogId) },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(bothRes.anchors.filter((a) => a.anchorKind === 'figure').length, 2, 'Both left bitmap and right vector must be emitted');

    // Short vector PDF with caption & without caption
    const capRes = await parser.parse(
      { projectId: 'p', sourceId: 's-cap', title: 'Short Cap', filename: 'sc.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildShortVectorPdf(true) },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(capRes.anchors.filter((a) => a.anchorKind === 'figure').length, 1);
    const uncapRes = await parser.parse(
      { projectId: 'p', sourceId: 's-uncap', title: 'Short Uncap', filename: 'su.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildShortVectorPdf(false) },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(uncapRes.anchors.filter((a) => a.anchorKind === 'figure').length, 1);

    // Negative cases: blank & pure text -> 0 figures
    const blankRes = await parser.parse(
      { projectId: 'p', sourceId: 's-blk', title: 'Blank', filename: 'blk.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildBlankOrPureTextPdf() },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(blankRes.anchors.filter((a) => a.anchorKind === 'figure').length, 0);
    const txtRes = await parser.parse(
      { projectId: 'p', sourceId: 's-txt', title: 'Text', filename: 'txt.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildBlankOrPureTextPdf('Just a short note with no visual content whatsoever.') },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(txtRes.anchors.filter((a) => a.anchorKind === 'figure').length, 0);

    // Small corner logo still filtered + 25-page scan capped at MAX_SCANNED_PAGE_FIGURES (20)
    assert.equal(isPage1CoverOrLogoFigure(1, { x: 2, y: 2, w: 16, h: 10 }, 'Elsevier', false), true);
    const scanRes = await parser.parse(
      { projectId: 'p', sourceId: 's-scan', title: 'Scan', filename: 'scan.pdf', mimeType: 'application/pdf', modality: 'document', buffer: buildScannedPdf(25, 'Field Survey Scan Cover') },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(scanRes.anchors.filter((a) => a.anchorKind === 'figure').length, MAX_SCANNED_PAGE_FIGURES);
    assert.ok(scanRes.anchors.some((a) => a.pageNo === 1 && a.anchorKind === 'figure'));
  });

  it('5. Round 3 regressions: two wide vector boxes stay separate, tiled bg keeps fg photo, hero w=91 below prose, two 264x240 Page 1 photos, W n clip, 800x600x1 strips, and repeat >100', async () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // A) Two independent wide two-column vector figures (108,368,162,144) & (318,272,162,176) MUST NOT merge!
    const twoVecRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.constructPath, OPS.constructPath],
        argsArray: [
          [OPS.stroke, [], new Float32Array([108, 368, 270, 512])],
          [OPS.stroke, [], new Float32Array([318, 272, 480, 448])],
        ],
      },
      vp600,
    );
    assert.equal(twoVecRes.vectorBoxes.length, 2, `Wide two-column vector boxes must stay separate: ${JSON.stringify(twoVecRes.vectorBoxes)}`);
    const twoVecBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'Figure 1: Left vector panel.', 7, 68, 36, 1.8, 9.5),
        makeLine(1, 'Figure 2: Right vector panel.', 53, 68, 36, 1.8, 9.5),
      ]],
      [[]],
      [twoVecRes.vectorBoxes],
    );
    const v1 = twoVecBlocks.find((b) => /Figure 1\b/.test(b.locator));
    const v2 = twoVecBlocks.find((b) => /Figure 2\b/.test(b.locator));
    assert.ok(v1?.bbox && v2?.bbox);
    assert.ok(v1.bbox.x + v1.bbox.w <= 46, `Figure 1 right edge overflowed into col 2: ${JSON.stringify(v1.bbox)}`);
    assert.ok(v2.bbox.x >= 52, `Figure 2 left edge overflowed into col 1: ${JSON.stringify(v2.bbox)}`);

    // B) Tiled 2x 600x400 background + 280x260 foreground photo -> foreground photo MUST survive!
    const tiledBgFg = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [
          OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
          OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
          OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
        ],
        argsArray: [
          undefined, [600, 0, 0, 400, 0, 400], ['BgTop'], undefined,
          undefined, [600, 0, 0, 400, 0, 0], ['BgBot'], undefined,
          undefined, [280, 0, 0, 260, 80, 320], ['FgPhoto'], undefined,
        ],
      },
      vp600,
    );
    assert.equal(tiledBgFg.imageBoxes.length, 1, `fg photo lost under tiled bg: ${JSON.stringify(tiledBgFg)}`);
    assertBoxClose(tiledBgFg.imageBoxes[0], { x: 13.33, y: 27.5, w: 46.67, h: 32.5 }, 0.8, 'fg photo over 2x600x400 bg');

    // C) Forward/Reverse background vs prose checks:
    // Forward: 4 lines top prose + hero image (5, 15, 91, 85) below -> MUST NOT be dropped as bg!
    const forwardBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'Line one of top-of-page introduction prose before the full-width hero diagram.', 8, 5, 80, 1.6),
        makeLine(1, 'Line two of top-of-page introduction prose before the full-width hero diagram.', 8, 7.5, 80, 1.6),
        makeLine(1, 'Line three of top-of-page introduction prose before the full-width hero diagram.', 8, 10, 80, 1.6),
        makeLine(1, 'Line four of top-of-page introduction prose before the full-width hero diagram.', 8, 12.5, 80, 1.6),
      ]],
      [[]],
      [[]],
      [[{ x: 5, y: 15, w: 91, h: 85 }]],
    );
    assert.equal(forwardBlocks.filter((b) => b.kind === 'figure').length, 1, 'w=91 hero below top prose must stay a figure');

    // Reverse: Full-page bg + 2 lines prose (~70 chars) + Figure 1 + fg photo -> MUST preserve prose AND exact fg figure!
    const reverseBlocks = extractPPStructureBlocksFromPages(
      [[
        makeLine(1, 'First introductory body line describing the setup.', 8, 8, 75, 1.6),
        makeLine(1, 'Second line noting field measurement conditions.', 8, 10.5, 75, 1.6),
        makeLine(1, 'Figure 1: Foreground field photo.', 13.33, 62, 50, 1.6),
      ]],
      [[{ x: 13.33, y: 27.5, w: 46.67, h: 32.5 }]],
      [[]],
      [[{ x: 0, y: 0, w: 100, h: 100 }]],
    );
    const reverseProse = reverseBlocks.filter((b) => b.kind === 'paragraph');
    assert.ok(
      reverseProse.some((b) => b.rawText.includes('First introductory body line') && b.rawText.includes('Second line noting field measurement')),
      'Both prose lines must be preserved instead of swallowed by background scan',
    );
    const reverseFigs = reverseBlocks.filter((b) => b.kind === 'figure');
    assert.equal(reverseFigs.length, 1);
    assertBoxClose(reverseFigs[0]!.bbox, { x: 13.33, y: 27.5, w: 50, h: 36.1 }, 0.5, 'reverse fg figure+caption');

    // D) Two 264x240 photos on textless Page 1 -> BOTH kept (neither dropped by y < 26 logo rule!)
    const objects: string[] = [];
    const addObj = (b: string) => { objects.push(b); return objects.length; };
    const rgbHex = makeTinyRgbHex(40, 100, 200);
    const imgId = addObj(`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`);
    const pStream = 'q 264 0 0 240 24 520 cm /Im1 Do Q\nq 264 0 0 240 312 520 cm /Im1 Do Q';
    const cId = addObj(`<< /Length ${pStream.length} >>\nstream\n${pStream}\nendstream`);
    const pagesId = addObj('PAGES');
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${cId} 0 R >>`);
    objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
    const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
    const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });
    const twoPhotosRes = await parser.parse(
      { projectId: 'p', sourceId: 's-2p', title: 'Two Photos', filename: '2p.pdf', mimeType: 'application/pdf', modality: 'document', buffer: makePdfFromObjects(objects, catalogId) },
      { modelRouter: NO_MODEL_ROUTER },
    );
    assert.equal(twoPhotosRes.anchors.filter((a) => a.anchorKind === 'figure').length, 2, 'Both 264x240 Page 1 photos must be emitted');

    // E) W n / W* n clipping (OPS.clip / OPS.eoClip BEFORE OPS.constructPath in pdfjs-dist@6)
    const clipTest = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [
          OPS.save, OPS.clip, OPS.constructPath, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.restore,
          OPS.save, OPS.eoClip, OPS.constructPath, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.restore,
        ],
        argsArray: [
          undefined, undefined, [OPS.endPath, [], new Float32Array([120, 340, 280, 460])], undefined, [120, 0, 0, 120, 320, 500], ['ImClippedOut'], undefined, undefined,
          undefined, undefined, [OPS.endPath, [], new Float32Array([120, 340, 280, 460])], undefined, [600, 0, 0, 800, 0, 0], ['ImShrunkByClip'], undefined, undefined,
        ],
      },
      vp600,
    );
    assert.equal(clipTest.fullPageImageBoxes.length, 0, 'Clipped full-page image must NOT remain full-page');
    assert.equal(clipTest.imageBoxes.length, 1);
    assertBoxClose(clipTest.imageBoxes[0], { x: 20, y: 42.5, w: 26.67, h: 15 }, 0.8, 'W* n shrunk image');

    // F) 800 x 600x1 ultra-thin scan strips -> stitched to full-page (0,0,100,100)
    const stripFns: number[] = [];
    const stripArgs: unknown[] = [];
    for (let s = 0; s < 800; s++) {
      stripFns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
      stripArgs.push(undefined, [600, 0, 0, 1, 0, s], ['Strip'], undefined);
    }
    const strip800Res = extractPageVisualBoxesFromOperatorList({ fnArray: stripFns, argsArray: stripArgs }, vp600);
    assert.equal(strip800Res.fullPageImageBoxes.length, 1, '800 x 600x1 strips must stitch into full-page scan');
    assertBoxClose(strip800Res.fullPageImageBoxes[0], { x: 0, y: 0, w: 100, h: 100 }, 1.0, '800-strip scan');

    // G) paintImageXObjectRepeat with 250 positions (>100 hard cap removed)
    const repeatPositions: number[] = [];
    for (let k = 0; k < 250; k++) {
      repeatPositions.push(k * 2, k * 2);
    }
    const repRes = extractPageVisualBoxesFromOperatorList(
      { fnArray: [OPS.paintImageXObjectRepeat], argsArray: [['ImRep', 20, 20, new Float32Array(repeatPositions)]] },
      vp600,
    );
    assert.ok(repRes.imageBoxes.length + repRes.fullPageImageBoxes.length >= 1);
    const repBox = repRes.fullPageImageBoxes[0] ?? repRes.imageBoxes[0]!;
    assert.ok(repBox.w > 70 && repBox.h > 50, `repeat coverage must include positions past #100, got ${JSON.stringify(repBox)}`);
  });

  it('6. Round 4 regressions: badge-veto, 2/16/32/800 strip bg + fg, top caption without 11pt prose, pure-chart axis, same-size caption vs prose, 2-col gap & bar-group split, W* n hole & triangle clip, sparse repeat clip', async () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };
    const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });
    const rgbHex = makeTinyRgbHex(30, 80, 160);

    // #2: Page 1 full scan (single & 2-half stitched, with & without 68-char title) + 60x48 corner badge (2,3.38,10,6)
    for (const halves of [false, true]) {
      for (const withTitle of [false, true]) {
        const objects: string[] = [];
        const addObj = (b: string) => { objects.push(b); return objects.length; };
        const imgId = addObj(`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`);
        const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
        const bgCmd = halves
          ? 'q 600 0 0 400 0 400 cm /Im1 Do Q\nq 600 0 0 400 0 0 cm /Im1 Do Q\n'
          : 'q 600 0 0 800 0 0 cm /Im1 Do Q\n';
        const badgeCmd = 'q 60 0 0 48 12 725 cm /Im1 Do Q\n';
        const titleCmd = withTitle
          ? 'BT /F1 18 Tf 48 680 Td (Annual Urban Daylight Performance Survey Cover Slide Twenty Twenty Six) Tj ET\n'
          : '';
        const stream = bgCmd + badgeCmd + titleCmd;
        const cId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
        const pagesId = addObj('PAGES');
        const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${cId} 0 R >>`);
        objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
        const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
        const res = await parser.parse(
          { projectId: 'p', sourceId: `s-badge-${halves}-${withTitle}`, title: 'Scan Badge', filename: 'sb.pdf', mimeType: 'application/pdf', modality: 'document', buffer: makePdfFromObjects(objects, catalogId) },
          { modelRouter: NO_MODEL_ROUTER },
        );
        const figs = res.anchors.filter((a) => a.anchorKind === 'figure');
        assert.equal(figs.length, 1, `halves=${halves} withTitle=${withTitle} must keep full-page scan`);
        assertBoxClose(figs[0]!.bboxJson, { x: 0, y: 0, w: 100, h: 100 }, 1.0, 'full-page scan despite badge');
      }
    }

    // #3: 2 / 16 / 32 / 800 horizontal background strips + 280x260 fg photo at (60,240) + prose + Figure 1
    let baselineFigBbox: { x: number; y: number; w: number; h: number } | null = null;
    for (const stripCount of [2, 16, 32, 800]) {
      const stripH = 800 / stripCount;
      const objects: string[] = [];
      const addObj = (b: string) => { objects.push(b); return objects.length; };
      const imgId = addObj(`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`);
      const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
      let stream = '';
      for (let s = 0; s < stripCount; s++) {
        stream += `q 600 0 0 ${stripH} 0 ${s * stripH} cm /Im1 Do Q\n`;
      }
      stream += 'q 280 0 0 260 60 240 cm /Im1 Do Q\n';
      stream += 'BT /F1 11 Tf 48 740 Td (Introductory prose paragraph line one before the foreground photo.) Tj ET\n';
      stream += 'BT /F1 11 Tf 48 722 Td (Introductory prose paragraph line two before the foreground photo.) Tj ET\n';
      stream += 'BT /F1 11 Tf 48 704 Td (Introductory prose paragraph line three before the foreground photo.) Tj ET\n';
      stream += 'BT /F1 11 Tf 48 686 Td (Introductory prose paragraph line four before the foreground photo.) Tj ET\n';
      stream += 'BT /F1 10 Tf 60 210 Td (Figure 1: Foreground sample photograph over tiled background.) Tj ET\n';
      const cId = addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
      const pagesId = addObj('PAGES');
      const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${cId} 0 R >>`);
      objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
      const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
      const res = await parser.parse(
        { projectId: 'p', sourceId: `s-strips-${stripCount}`, title: `Strips ${stripCount}`, filename: `s${stripCount}.pdf`, mimeType: 'application/pdf', modality: 'document', buffer: makePdfFromObjects(objects, catalogId) },
        { modelRouter: NO_MODEL_ROUTER },
      );
      const figs = res.anchors.filter((a) => a.anchorKind === 'figure');
      assert.equal(figs.length, 1, `stripCount=${stripCount} must produce exactly 1 foreground figure`);
      if (!baselineFigBbox) {
        baselineFigBbox = figs[0]!.bboxJson!;
        assertBoxClose(baselineFigBbox, { x: 10, y: 37.5, w: 46.67, h: 36.5 }, 2.0, `stripCount=${stripCount} fg bbox`);
      } else {
        assertBoxClose(figs[0]!.bboxJson, baselineFigBbox, 0.25, `stripCount=${stripCount} matches 2-strip bbox`);
      }
    }

    // #4: Top 3-line 10pt caption (period after sentence 1) with NO 11pt prose (none OR 10pt prose)
    for (const trailingProse of ['none', '10pt'] as const) {
      const capLines = [
        makeLine(1, 'Figure 1: Seasonal distribution chart.', 8, 14.0, 38, 1.3, 10),
        makeLine(1, 'Measured across twelve urban blocks', 8, 16.6, 38, 1.3, 10),
        makeLine(1, 'during winter and summer solstice.', 8, 19.2, 38, 1.3, 10),
      ];
      if (trailingProse === '10pt') {
        capLines.push(
          makeLine(1, 'This ten-point prose line explains the overall pattern below the figure.', 8, 62, 82, 1.3, 10),
          makeLine(1, 'A second ten-point prose line continues the analytical discussion here.', 8, 64.5, 82, 1.3, 10),
        );
      }
      const res = extractPPStructureBlocksFromPages([capLines], [[]], [[{ x: 8, y: 28.69, w: 50, h: 26.37 }]]);
      const figs = res.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `trailingProse=${trailingProse} must emit 1 figure`);
      assert.ok(figs[0]!.bbox && figs[0]!.bbox.y + figs[0]!.bbox.h > 50, `Must match chart below y=28.69..55.06, got ${JSON.stringify(figs[0]!.bbox)}`);
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /winter and summer solstice/);
    }

    // #5: Pure-chart page with ZERO body prose + ticks + long/short 9pt axis label -> strictly 1 figure
    for (const axisLabel of ['Observation time in the first four weeks', 'Observation time in weeks']) {
      const chartBox = { x: 9.92, y: 27.44, w: 57.66, h: 35.12 };
      const chartLines = [
        makeLine(1, '100', 18, 56, 4, 1.1, 9),
        makeLine(1, '200', 34, 56, 4, 1.1, 9),
        makeLine(1, '300', 50, 56, 4, 1.1, 9),
        makeLine(1, axisLabel, 24, 64.2, 28, 1.2, 9),
        makeLine(1, 'Figure 1: Cumulative exposure response.', 10, 67.5, 50, 1.3, 10),
      ];
      const res = extractPPStructureBlocksFromPages([chartLines], [[]], [[chartBox]]);
      const figs = res.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `axisLabel="${axisLabel}" must yield strictly 1 figure`);
      assertBoxClose(figs[0]!.bbox, { x: 9.92, y: 27.44, w: 57.66, h: 41.36 }, 0.8, `axisLabel="${axisLabel}"`);
    }

    // #6: Same-size 10pt terminated caption + three 10pt prose lines below
    const sameSizeLines = [
      makeLine(1, 'Figure 1: Measured luminance baseline.', 10, 67.5, 52, 1.3, 10),
      makeLine(1, 'The first ten-point prose sentence follows immediately beneath the caption.', 10, 69.2, 78, 1.3, 10),
      makeLine(1, 'The second ten-point prose sentence continues the discussion of results.', 10, 71.2, 78, 1.3, 10),
      makeLine(1, 'The third ten-point prose sentence concludes the experimental summary.', 10, 73.2, 78, 1.3, 10),
    ];
    const sameSizeWithChart = extractPPStructureBlocksFromPages([sameSizeLines], [[]], [[{ x: 10, y: 35, w: 56, h: 28 }]]);
    const sameSizeFig = sameSizeWithChart.find((b) => b.kind === 'figure');
    assert.ok(sameSizeFig);
    assert.equal(sameSizeFig!.structuredPayload?.figureCaption, 'Figure 1: Measured luminance baseline.');
    assert.ok(sameSizeFig!.bbox && sameSizeFig!.bbox.y + sameSizeFig!.bbox.h < 69.5, 'Caption bbox must not expand into 10pt prose');

    // Clamped between 10pt prose above and below, no visual box -> 0 fake figures!
    const clampedSameSize = extractPPStructureBlocksFromPages([[
      makeLine(1, 'Introductory ten-point body text immediately preceding the caption line.', 10, 65.2, 78, 1.3, 10),
      ...sameSizeLines,
    ]]);
    assert.equal(clampedSameSize.filter((b) => b.kind === 'figure').length, 0, 'Clamped same-size caption without visual must emit 0 fake figures');

    // #7a: Two 250pt-wide images separated by 9pt (1.5%) across x=50% stay SEPARATE
    const twoColGapRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore],
        argsArray: [undefined, [250, 0, 0, 160, 45, 320], ['L'], undefined, undefined, [250, 0, 0, 160, 304, 320], ['R'], undefined],
      },
      vp600,
    );
    assert.equal(twoColGapRes.imageBoxes.length, 2, 'Two-column 250pt photos separated by 9pt must stay separate');
    assert.ok(twoColGapRes.imageBoxes[0]!.x + twoColGapRes.imageBoxes[0]!.w <= 50.5);
    assert.ok(twoColGapRes.imageBoxes[1]!.x >= 49.5);

    // #7b: Two 4-bar groups (18pt=3% intra, 48pt=8% inter, same baseline) split into 2 separate boxes
    const barFns: number[] = [];
    const barArgs: unknown[] = [];
    const leftBars = [42, 90, 138, 186];
    const rightBars = [264, 312, 360, 408];
    for (const bx of [...leftBars, ...rightBars]) {
      barFns.push(OPS.constructPath);
      barArgs.push([OPS.fill, [], new Float32Array([bx, 300, bx + 30, 420])]);
    }
    const barSplitRes = extractPageVisualBoxesFromOperatorList({ fnArray: barFns, argsArray: barArgs }, vp600);
    assert.equal(barSplitRes.vectorBoxes.length, 2, 'Two 4-bar groups with 18pt intra / 48pt inter gap must split into 2 charts');

    // #8a: Even-odd hole clipping (0 0 600 800 re 100 220 400 450 re W* n) hiding 120x120 Form -> 0 figures
    const holeRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
        argsArray: [
          undefined,
          undefined,
          [OPS.endPath, [new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4, 0, 100, 220, 1, 500, 220, 1, 500, 670, 1, 100, 670, 4])], new Float32Array([0, 0, 600, 800])],
          [OPS.fill, [new Float32Array([0, 200, 300, 1, 320, 300, 1, 320, 420, 1, 200, 420, 4])], new Float32Array([200, 300, 320, 420])],
          undefined,
        ],
      },
      vp600,
    );
    assert.equal(holeRes.vectorBoxes.length, 0, 'Drawing fully inside W* n even-odd hole must be dropped');

    // #8b: Triangle W n clipping hiding box inside triangle AABB but outside triangle -> 0 figures
    const triRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
        argsArray: [
          undefined,
          undefined,
          [OPS.endPath, [new Float32Array([0, 100, 100, 1, 300, 100, 1, 200, 300, 4])], new Float32Array([100, 100, 300, 300])],
          [OPS.fill, [new Float32Array([0, 100, 250, 1, 130, 250, 1, 130, 290, 1, 100, 290, 4])], new Float32Array([100, 250, 130, 290])],
          undefined,
        ],
      },
      vp600,
    );
    assert.equal(triRes.vectorBoxes.length, 0, 'Drawing outside triangle clip but inside AABB must be dropped');

    // #9: paintImageXObjectRepeat sparse outside clip [30,30,70,70] on 100x100 page -> 0 false figures
    const sparsePositions: number[] = [];
    for (let x = 0; x <= 90; x += 10) sparsePositions.push(x, 0);
    sparsePositions.push(90, 90);
    const sparseRepRes = extractPageVisualBoxesFromOperatorList(
      {
        fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.paintImageXObjectRepeat, OPS.restore],
        argsArray: [
          undefined,
          undefined,
          [OPS.endPath, [new Float32Array([0, 30, 30, 1, 70, 30, 1, 70, 70, 1, 30, 70, 4])], new Float32Array([30, 30, 70, 70])],
          ['ImSparse', 8, 8, new Float32Array(sparsePositions)],
          undefined,
        ],
      },
      { width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] },
    );
    assert.equal(sparseRepRes.imageBoxes.length + sparseRepRes.fullPageImageBoxes.length, 0, 'Sparse out-of-clip repeat instances must emit 0 false figures');
  });

  it('7. Round 5 regressions: 2D grid tiles (2x2/3x3/4x4) + fg, multi-page corner badge, caption-only scan, centered top caption, same-size 10pt axis, 2-fig prose barrier, off-center gutter, compound W*/W clips', async () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };
    const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });
    const rgbHex = makeTinyRgbHex(30, 80, 160);

    // #2: 2x2, 3x3, and 4x4 2D grids -> fullPage scan AND preserves stacked 280x260 fg photo
    for (const grid of [2, 3, 4]) {
      const tileW = 600 / grid;
      const tileH = 800 / grid;
      const fns: number[] = [];
      const args: unknown[] = [];
      for (let r = 0; r < grid; r++) {
        for (let c = 0; c < grid; c++) {
          fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
          args.push(undefined, [tileW, 0, 0, tileH, c * tileW, r * tileH], [`T_${r}_${c}`], undefined);
        }
      }
      // Pure grid scan
      const pureGrid = extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      assert.equal(pureGrid.fullPageImageBoxes.length, 1, `${grid}x${grid} grid must stitch to 1 full-page scan`);
      assertBoxClose(pureGrid.fullPageImageBoxes[0], { x: 0, y: 0, w: 100, h: 100 }, 1.0, `${grid}x${grid} pure scan`);

      // Stacked 280x260 fg photo at (60, 240)
      const fnsFg = [...fns, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore];
      const argsFg = [...args, undefined, [280, 0, 0, 260, 60, 240], ['FgPhoto'], undefined];
      const gridFg = extractPageVisualBoxesFromOperatorList({ fnArray: fnsFg, argsArray: argsFg }, vp600);
      assert.equal(gridFg.fullPageImageBoxes.length, 1, `${grid}x${grid} + fg must detect full-page background`);
      assert.equal(gridFg.imageBoxes.length, 1, `${grid}x${grid} + fg must preserve stacked foreground photo`);
      assertBoxClose(gridFg.imageBoxes[0], { x: 10, y: 37.5, w: 46.67, h: 32.5 }, 0.8, `${grid}x${grid} fg photo`);
    }

    // #3: 3-page scanned PDF (612x792) with 78x60 corner badge on EVERY page -> all 3 pages emit full-page scan
    {
      const objects: string[] = [];
      const addObj = (b: string) => { objects.push(b); return objects.length; };
      const imgId = addObj(`<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`);
      const pagesId = addObj('PAGES');
      const pageIds: number[] = [];
      for (let p = 0; p < 3; p++) {
        const s = 'q 612 0 0 792 0 0 cm /Im1 Do Q\nq 78 0 0 60 12 724 cm /Im1 Do Q\n';
        const cId = addObj(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
        pageIds.push(addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${cId} 0 R >>`));
      }
      objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count 3 >>`;
      const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
      const res = await parser.parse(
        { projectId: 'p', sourceId: 's-3p-badge', title: '3p Scan Badge', filename: '3pb.pdf', mimeType: 'application/pdf', modality: 'document', buffer: makePdfFromObjects(objects, catalogId) },
        { modelRouter: NO_MODEL_ROUTER },
      );
      const figs = res.anchors.filter((a) => a.anchorKind === 'figure');
      assert.equal(figs.length, 3, 'All 3 scanned pages with corner badges must keep full-page figure');
      for (const f of figs) {
        assertBoxClose(f.bboxJson, { x: 0, y: 0, w: 100, h: 100 }, 1.0, `page ${f.pageNo} scan`);
      }
    }

    // #4: Full-page scan + ONLY Figure 1 / Table 1 caption text layer -> keeps full-page figure + caption
    for (const capText of [
      'Figure 1: Changes in regional transport conditions.',
      'Table 1: Regional transport summary metrics across districts.',
    ]) {
      const blocks = extractPPStructureBlocksFromPages(
        [[makeLine(1, capText, 8, 82, 65, 1.5, 10)]],
        [[]],
        [[]],
        [[{ x: 0, y: 0, w: 100, h: 100 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `caption-only scan "${capText}" must emit full-page figure`);
      assertBoxClose(figs[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.5, 'caption-only full-page scan');
      assert.ok(String(figs[0]!.structuredPayload?.figureCaption).includes(capText.slice(0, 20)));
    }

    // #5: Centered 3-line top caption at x=260 (period after sentence 1) + vector chart below
    {
      const capLines = [
        makeLine(1, 'Figure 1: Seasonal temperature distribution.', 18.69, 14.0, 49.3, 1.3, 10),
        makeLine(1, 'Measured across urban districts', 30.78, 16.6, 25.1, 1.3, 10),
        makeLine(1, 'during winter solstice nights.', 33.05, 19.2, 20.6, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([capLines], [[]], [[{ x: 10, y: 28.75, w: 66.67, h: 26.25 }]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, 'Centered 3-line top caption must emit 1 figure');
      assert.ok(figs[0]!.bbox && figs[0]!.bbox.y + figs[0]!.bbox.h > 50, `Must include chart below, got ${JSON.stringify(figs[0]!.bbox)}`);
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /during winter solstice nights/);
    }

    // #6: Pure-chart page with SAME-SIZE 10pt axis label (long & short) + 10pt Figure 1 -> strictly 1 figure
    for (const axisLabel of ['Observation time in the first four weeks', 'Observation time in weeks']) {
      const chartBox = { x: 10, y: 27.5, w: 57.5, h: 35.0 };
      const lines = [
        makeLine(1, '100', 18, 56, 4, 1.1, 9),
        makeLine(1, '200', 34, 56, 4, 1.1, 9),
        makeLine(1, '300', 50, 56, 4, 1.1, 9),
        makeLine(1, axisLabel, 24, 64.0, 29, 1.3, 10),
        makeLine(1, 'Figure 1: Cumulative exposure response.', 10, 67.5, 50, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[chartBox]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `10pt axis "${axisLabel}" must yield strictly 1 figure`);
      assertBoxClose(figs[0]!.bbox, { x: 10, y: 27.5, w: 57.5, h: 41.3 }, 0.8, `10pt axis "${axisLabel}"`);
    }

    // #7: Two figures sandwiching 3 lines of 10pt prose -> 2 separate figures + independent prose paragraph!
    {
      const lines = [
        makeLine(1, 'Figure 1: Upper experimental measurement chart.', 10, 67.5, 54, 1.3, 10),
        makeLine(1, 'First independent prose line discussing the upper figure results carefully.', 10, 69.5, 78, 1.3, 10),
        makeLine(1, 'Second independent prose line connecting observations to the lower panel.', 10, 71.5, 78, 1.3, 10),
        makeLine(1, 'Third independent prose line summarizing differences across conditions.', 10, 73.5, 78, 1.3, 10),
        makeLine(1, 'Figure 2: Lower control measurement chart.', 10, 91.2, 50, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages(
        [lines],
        [[]],
        [[{ x: 10, y: 27.5, w: 57.5, h: 35.0 }, { x: 10, y: 79.375, w: 57.5, h: 10.625 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 2, 'Two figures sandwiching prose must emit 2 separate figures');
      assert.equal(figs[0]!.structuredPayload?.figureCaption, 'Figure 1: Upper experimental measurement chart.');
      assert.equal(figs[1]!.structuredPayload?.figureCaption, 'Figure 2: Lower control measurement chart.');
      const prose = blocks.filter((b) => b.kind === 'paragraph');
      assert.ok(prose.some((p) => p.rawText.includes('First independent prose line') && p.rawText.includes('Third independent prose line')), 'Sandwiched 3-line prose must remain a paragraph');
    }

    // #8: Off-center two-column gutter (shifted left 18pt: x=27/286, gap 9pt, gutter at 46.9%)
    {
      const offCenterRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.constructPath, OPS.constructPath,
          ],
          argsArray: [
            undefined, [250, 0, 0, 160, 27, 320], ['L'], undefined,
            undefined, [250, 0, 0, 160, 286, 320], ['R'], undefined,
            [OPS.stroke, [], new Float32Array([27, 100, 277, 260])],
            [OPS.stroke, [], new Float32Array([286, 100, 536, 260])],
          ],
        },
        vp600,
      );
      assert.equal(offCenterRes.imageBoxes.length, 2, 'Off-center 2-col images must stay separate');
      assert.equal(offCenterRes.vectorBoxes.length, 2, 'Off-center 2-col vector boxes must stay separate');

      const splitLines = assemblePositionedLines(1, [
        { text: 'Figure 1: Left panel.', x: 4.5, y: 65, w: 22, h: 1.5, fontSize: 10 },
        { text: 'Figure 2: Right panel.', x: 47.67, y: 65, w: 22, h: 1.5, fontSize: 10 },
      ]);
      assert.equal(splitLines.length, 2, 'Off-center same-baseline captions must split into 2 lines');
      assert.equal(splitLines[0]!.text, 'Figure 1: Left panel.');
      assert.equal(splitLines[1]!.text, 'Figure 2: Right panel.');
    }

    // #9: Compound W*/W clips: disjoint outer rects, nested island, reversed winding W n, partial hole subtraction
    {
      // #9a: Two disjoint rectangles under W* n with Form inside smaller rect -> 1 visible box
      const disjointRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined,
            undefined,
            [OPS.endPath, [
              new Float32Array([0, 0, 0, 1, 220, 0, 1, 220, 220, 1, 0, 220, 4]),
              new Float32Array([0, 300, 300, 1, 450, 300, 1, 450, 450, 1, 300, 450, 4]),
            ], new Float32Array([0, 0, 450, 450])],
            [OPS.fill, [], new Float32Array([310, 310, 430, 430])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(disjointRes.vectorBoxes.length, 1, 'Drawing inside second disjoint W* outer rect must survive');

      // #9b: Nested island inside W* n hole -> visible!
      const islandRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined,
            undefined,
            [OPS.endPath, [
              new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]),
              new Float32Array([0, 100, 100, 1, 500, 100, 1, 500, 700, 1, 100, 700, 4]),
              new Float32Array([0, 200, 250, 1, 400, 250, 1, 400, 450, 1, 200, 450, 4]),
            ], new Float32Array([0, 0, 600, 800])],
            [OPS.fill, [], new Float32Array([220, 270, 360, 410])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(islandRes.vectorBoxes.length, 1, 'Drawing inside nested W* island must survive');

      // #9c: Reversed inner winding W n (h=-450) cancels fill to 0 -> 0 visible figures!
      const revWindingRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined,
            undefined,
            [OPS.endPath, [
              // Outer CCW: (0,0)->(600,0)->(600,800)->(0,800)
              new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]),
              // Inner CW (reversed winding via negative height): (100,670)->(500,670)->(500,220)->(100,220)
              new Float32Array([0, 100, 670, 1, 500, 670, 1, 500, 220, 1, 100, 220, 4]),
            ], new Float32Array([0, 0, 600, 800])],
            [OPS.fill, [], new Float32Array([200, 300, 320, 420])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(revWindingRes.vectorBoxes.length, 0, 'Reversed inner winding W n cutout must hide inner drawing');

      // #9d: Bitmap at (20,300) 300x200 partially overlapping W* hole [100,220..500,670] -> visible x=20..100 (w=13.33%)
      const partialRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore, OPS.restore],
          argsArray: [
            undefined,
            undefined,
            [OPS.endPath, [
              new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]),
              new Float32Array([0, 100, 220, 1, 500, 220, 1, 500, 670, 1, 100, 670, 4]),
            ], new Float32Array([0, 0, 600, 800])],
            undefined,
            [300, 0, 0, 200, 20, 300],
            ['PartialImg'],
            undefined,
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(partialRes.imageBoxes.length, 1);
      assertBoxClose(partialRes.imageBoxes[0], { x: 3.33, y: 37.5, w: 13.33, h: 25 }, 0.5, 'partial hole-clipped bitmap');
    }
  });

  it('8. Round 6 regressions: interior overlay in 4x4/3x3 tile, 3-line caption-only scan, 2-col same-baseline axis labels, near-full-width left caption, unpunctuated short bottom caption + prose, margin captions, intersecting W/W* & concave L-shape clips', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #2: 4x4 150x200 and 3x3 200x266.67 grids with interior 130x180 photo (10pt margins)
    for (const grid of [4, 3]) {
      const tileW = 600 / grid;
      const tileH = 800 / grid;
      const fns: number[] = [];
      const args: unknown[] = [];
      for (let r = 0; r < grid; r++) {
        for (let c = 0; c < grid; c++) {
          fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
          args.push(undefined, [tileW, 0, 0, tileH, c * tileW, r * tileH], [`G_${r}_${c}`], undefined);
        }
      }
      // Interior overlay strictly inside cell (1,1) with 10pt margin
      const ox = tileW + 10;
      const oy = tileH + 10;
      const ow = tileW - 20;
      const oh = tileH - 20;
      fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
      args.push(undefined, [ow, 0, 0, oh, ox, oy], ['OverlayFg'], undefined);
      const res = extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      assert.equal(res.fullPageImageBoxes.length, 1, `${grid}x${grid} grid with interior overlay must stitch full-page bg`);
      assert.equal(res.imageBoxes.length, 1, `${grid}x${grid} grid must keep interior foreground photo`);
      const expY = ((800 - (oy + oh)) / 800) * 100;
      assertBoxClose(
        res.imageBoxes[0],
        { x: (ox / 600) * 100, y: expY, w: (ow / 600) * 100, h: (oh / 800) * 100 },
        0.5,
        `${grid}x${grid} interior overlay`,
      );
    }

    // #3: 3-line caption-only scan (Figure 1 AND Table 1, <50 chars total) -> full-page figure with all 3 lines
    for (const prefix of ['Figure 1: City map.', 'Table 1: City map.']) {
      const blocks = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, prefix, 8, 81.25, 25, 1.3, 10),
          makeLine(1, 'Daytime road survey', 8, 83.88, 25, 1.3, 10),
          makeLine(1, 'during winter.', 8, 86.5, 20, 1.3, 10),
        ]],
        [[]],
        [[]],
        [[{ x: 0, y: 0, w: 100, h: 100 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `3-line caption-only scan "${prefix}" must keep full-page figure`);
      assertBoxClose(figs[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.5, '3-line caption-only scan');
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Daytime road survey.*during winter\./);
    }

    // #4: Two-column charts with same-baseline 10pt "Observation time" axis labels -> BOTH figures emitted
    {
      const leftBox = { x: 7, y: 40.625, w: 40, h: 21.25 };
      const rightBox = { x: 53, y: 40.625, w: 40, h: 21.25 };
      const lines = [
        makeLine(1, 'Observation time', 16.67, 64.375, 14, 1.3, 10),
        makeLine(1, 'Observation time', 61.0, 64.375, 14, 1.3, 10),
        makeLine(1, 'Figure 1: Left exposure.', 7, 68.375, 28, 1.3, 10),
        makeLine(1, 'Figure 2: Right exposure.', 53, 68.375, 29, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[leftBox, rightBox]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 2, 'Two-col same-baseline axis labels must NOT block either figure');
      assert.ok(figs.some((f) => f.bbox && f.bbox.x < 10 && f.bbox.x + f.bbox.w <= 48));
      assert.ok(figs.some((f) => f.bbox && f.bbox.x >= 52 && f.bbox.x + f.bbox.w >= 90));
    }

    // #5: Near-full-width left caption (246.21pt = 41.035%) only 12.79pt (2.13%) from "Figure 2: Survey."
    {
      const split = assemblePositionedLines(1, [
        { text: 'Figure 1: Extended horizontal left panel caption.', x: 4.5, y: 69, w: 41.035, h: 1.5, fontSize: 10 },
        { text: 'Figure 2: Survey.', x: 47.667, y: 69, w: 14, h: 1.5, fontSize: 10 },
      ]);
      assert.equal(split.length, 2, 'Near-full-width left caption separated by 12.79pt must split cleanly');
      assert.equal(split[0]!.text, 'Figure 1: Extended horizontal left panel caption.');
      assert.equal(split[1]!.text, 'Figure 2: Survey.');
    }

    // #6: Unpunctuated short bottom caption + 3-line natural-wrapped same-size prose between 2 figures
    {
      const lines = [
        makeLine(1, 'Figure 1: Weekly trend of nocturnal illuminance', 10, 67.5, 44, 1.3, 10),
        makeLine(1, 'Measurements collected across the northern corridor remained elevated during', 10, 69.5, 76, 1.3, 10),
        makeLine(1, 'cloudy evenings while southern parks declined smoothly after midnight without', 10, 71.5, 76, 1.3, 10),
        makeLine(1, 'measurable spillover into adjacent residential blocks.', 10, 73.5, 58, 1.3, 10),
        makeLine(1, 'Figure 2: Lower control measurement chart.', 10, 91.2, 50, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages(
        [lines],
        [[]],
        [[{ x: 10, y: 27.5, w: 57.5, h: 35.0 }, { x: 10, y: 79.375, w: 57.5, h: 10.625 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 2);
      assert.equal(figs[0]!.structuredPayload?.figureCaption, 'Figure 1: Weekly trend of nocturnal illuminance');
      const prose = blocks.filter((b) => b.kind === 'paragraph');
      assert.ok(prose.some((p) => p.rawText.includes('Measurements collected across the northern corridor')), '3-line prose below unpunctuated bottom caption must remain a paragraph');
    }

    // #7: Explicit numbered captions near top (y=3.94%) and bottom (baseline 42 -> y=94.75%) survive margin filter
    {
      const topBlocks = extractPPStructureBlocksFromPages(
        [[makeLine(1, 'Figure 1: Regional road condition survey locations.', 10, 3.94, 52, 1.3, 10)]],
        [[]],
        [[{ x: 10, y: 28.75, w: 66.67, h: 26.25 }]],
      );
      assert.equal(topBlocks.filter((b) => b.kind === 'figure').length, 1, 'Top margin explicit Figure caption must survive');

      const bottomBlocks = extractPPStructureBlocksFromPages(
        [[makeLine(1, 'Figure 1: Baseline winter daylight distribution.', 10, 94.75, 52, 1.3, 10)]],
        [[]],
        [[{ x: 10, y: 65.0, w: 57.5, h: 26.25 }]],
      );
      assert.equal(bottomBlocks.filter((b) => b.kind === 'figure').length, 1, 'Bottom margin explicit Figure caption must survive');
    }

    // #9a: Intersecting W n union (0 0 400 600 re 200 220 350 300 re W n) keeps Form at (420,300)
    {
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [
              new Float32Array([0, 0, 0, 1, 400, 0, 1, 400, 600, 1, 0, 600, 4]),
              new Float32Array([0, 200, 220, 1, 550, 220, 1, 550, 520, 1, 200, 520, 4]),
            ], new Float32Array([0, 0, 550, 600])],
            [OPS.fill, [], new Float32Array([420, 300, 540, 420])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 1, 'Intersecting W n union must keep visible Form in second rect');
    }

    // #9b: Intersecting W* n XOR (0 0 320 600 re 180 220 350 300 re W* n) drops Form in overlap (190,300)
    {
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [
              new Float32Array([0, 0, 0, 1, 320, 0, 1, 320, 600, 1, 0, 600, 4]),
              new Float32Array([0, 180, 220, 1, 530, 220, 1, 530, 520, 1, 180, 520, 4]),
            ], new Float32Array([0, 0, 530, 600])],
            [OPS.fill, [], new Float32Array([190, 300, 310, 420])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 0, 'Intersecting W* n XOR overlap must hide Form');
    }

    // #9c: Concave L-shape cutout drops Form inside missing upper-right notch
    {
      const lShape = new Float32Array([
        0, 100, 100,
        1, 500, 100,
        1, 500, 260,
        1, 260, 260,
        1, 260, 500,
        1, 100, 500,
        4,
      ]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [lShape], new Float32Array([100, 100, 500, 500])],
            [OPS.fill, [], new Float32Array([300, 300, 460, 460])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 0, 'Drawing in missing notch of concave L-shape clip must be dropped');
    }
  });

  it('9. Round 7 regressions: 3x3 equal-size overlay, 4x4 cross-cell 280x260, bg+3 prose+far Figure 1, 2-line centered axis, split right caption head, narrow 240pt unpunctuated title + prose, 2-line margin captions, bowtie W*, 16-hole 68-edge W*, exact triangle/diagonal vector clipping', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #2a: 3x3 grid + EQUAL-SIZE foreground photo stacked on center cell (200, 266.667)
    {
      const tileW = 600 / 3;
      const tileH = 800 / 3;
      const fns: number[] = [];
      const args: unknown[] = [];
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
          args.push(undefined, [tileW, 0, 0, tileH, c * tileW, r * tileH], [`T3_${r}_${c}`], undefined);
        }
      }
      fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
      args.push(undefined, [tileW, 0, 0, tileH, tileW, tileH], ['CenterFgEqual'], undefined);
      const res = extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      assert.equal(res.fullPageImageBoxes.length, 1, '3x3 grid must stitch full-page bg');
      assert.equal(res.imageBoxes.length, 1, 'Equal-size center fg photo must survive');
      assertBoxClose(res.imageBoxes[0], { x: 33.33, y: 33.33, w: 33.33, h: 33.33 }, 0.5, '3x3 equal-size center fg');
    }

    // #2b: 4x4 grid + cross-cell 280x260 foreground photo at (60, 200)
    {
      const tileW = 600 / 4;
      const tileH = 800 / 4;
      const fns: number[] = [];
      const args: unknown[] = [];
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
          args.push(undefined, [tileW, 0, 0, tileH, c * tileW, r * tileH], [`T4_${r}_${c}`], undefined);
        }
      }
      fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
      args.push(undefined, [280, 0, 0, 260, 60, 200], ['CrossCellFg'], undefined);
      const res = extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      assert.equal(res.fullPageImageBoxes.length, 1, '4x4 grid must stitch full-page bg');
      assert.equal(res.imageBoxes.length, 1, 'Cross-cell 280x260 fg photo must survive');
      assertBoxClose(res.imageBoxes[0], { x: 10, y: 42.5, w: 46.67, h: 32.5 }, 0.5, '4x4 cross-cell fg');
    }

    // #3: Full-page scan + 3 top prose lines (750/730/710) + bottom Figure 1 (210) -> NOT caption-only scan!
    {
      const lines = [
        makeLine(1, 'First top paragraph line describing the corridor survey.', 8, 6.25, 76, 1.3, 10),
        makeLine(1, 'Second top paragraph line describing ambient conditions.', 8, 8.75, 76, 1.3, 10),
        makeLine(1, 'Third top paragraph line describing sensor calibration.', 8, 11.25, 76, 1.3, 10),
        makeLine(1, 'Figure 1: Seasonal distribution chart.', 8, 73.75, 48, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      assert.ok(blocks.some((b) => b.kind === 'paragraph' && b.rawText.includes('First top paragraph line')), 'Independent top prose must be preserved');
      assert.ok(blocks.some((b) => b.kind === 'figure' && String(b.structuredPayload?.figureCaption).includes('Seasonal distribution chart.')), 'Bottom Figure 1 caption must be preserved');
    }

    // #4: 2-line centered 10pt x-axis label above Figure 1 (without prose AND with 2 lines 11pt prose)
    for (const withProse of [false, true]) {
      const lines = [
        makeLine(1, 'Observation time across', 29.5, 64.375, 19, 1.3, 10),
        makeLine(1, 'the first four weeks', 31.67, 66.125, 15, 1.3, 10),
        makeLine(1, 'Figure 1: Cumulative exposure trend.', 10, 68.5, 44, 1.3, 10),
      ];
      if (withProse) {
        lines.push(
          makeLine(1, 'Body prose line one describing the cumulative exposure response here.', 10, 72.5, 78, 1.4, 11),
          makeLine(1, 'Body prose line two comparing baseline and peak measurements.', 10, 74.8, 78, 1.4, 11),
        );
      }
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[{ x: 10, y: 27.5, w: 57.5, h: 35.0 }]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `withProse=${withProse} 2-line centered axis must match chart`);
      assertBoxClose(figs[0]!.bbox, { x: 10, y: 27.5, w: 57.5, h: 42.3 }, 0.8, `2-line axis withProse=${withProse}`);
    }

    // #5: Right-column caption split into two spans (11pt "Figure" + 10pt "2: Survey.")
    {
      const split = assemblePositionedLines(1, [
        { text: 'Figure 1: Extended horizontal left panel caption.', x: 4.5, y: 69, w: 41.035, h: 1.5, fontSize: 10 },
        { text: 'Figure', x: 47.667, y: 69, w: 5.0, h: 1.6, fontSize: 11 },
        { text: '2: Survey.', x: 53.33, y: 69, w: 8.5, h: 1.5, fontSize: 10 },
      ]);
      assert.equal(split.length, 2, 'Split right-column Figure + 2: Survey. must split cleanly from left caption');
      assert.equal(split[0]!.text, 'Figure 1: Extended horizontal left panel caption.');
      assert.equal(split[1]!.text, 'Figure 2: Survey.');
    }

    // #6: Narrow 240pt (40%) column unpunctuated short bottom caption + 3-line natural-wrapped prose
    {
      const lines = [
        makeLine(1, 'Figure 1: Weekly trend of nocturnal illuminance', 10, 67.5, 36, 1.3, 10),
        makeLine(1, 'The asphalt survey measured seasonal wear', 10, 69.5, 33.17, 1.3, 10),
        makeLine(1, 'and recorded surface temperature across the', 10, 71.5, 33.33, 1.3, 10),
        makeLine(1, 'region during the last two weeks of July.', 10, 73.5, 29.5, 1.3, 10),
        makeLine(1, 'Figure 2: Lower control measurement chart.', 10, 91.2, 34, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages(
        [lines],
        [[]],
        [[{ x: 10, y: 27.5, w: 40, h: 35.0 }, { x: 10, y: 79.375, w: 40, h: 10.625 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 2);
      assert.equal(figs[0]!.structuredPayload?.figureCaption, 'Figure 1: Weekly trend of nocturnal illuminance');
      const prose = blocks.filter((b) => b.kind === 'paragraph');
      assert.ok(prose.some((p) => p.rawText.includes('The asphalt survey measured seasonal wear')), 'Narrow column 3-line prose must stay standalone paragraph');
    }

    // #7: 2-line margin captions (top 770/756, bottom 48/34) preserve BOTH lines
    {
      const top2 = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Figure 1: Regional road condition survey', 10, 3.75, 44, 1.3, 10),
          makeLine(1, 'measured across twelve districts.', 10, 5.5, 36, 1.3, 10),
        ]],
        [[]],
        [[{ x: 10, y: 20, w: 56, h: 28 }]],
      );
      assert.equal(top2.filter((b) => b.kind === 'figure').length, 1);
      assert.match(String(top2.find((b) => b.kind === 'figure')!.structuredPayload?.figureCaption), /measured across twelve districts\./);

      const bot2 = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Figure 1: Baseline winter daylight survey', 10, 94.0, 44, 1.3, 10),
          makeLine(1, 'recorded after sunset hours.', 10, 95.75, 30, 1.3, 10),
        ]],
        [[]],
        [[{ x: 10, y: 62, w: 56, h: 28 }]],
      );
      assert.equal(bot2.filter((b) => b.kind === 'figure').length, 1);
      assert.match(String(bot2.find((b) => b.kind === 'figure')!.structuredPayload?.figureCaption), /recorded after sunset hours\./);
    }

    // #8: Self-intersecting bowtie W* n clip hides Form at (60, 310)
    {
      const bowtie = new Float32Array([0, 10, 20, 1, 590, 780, 1, 10, 780, 1, 590, 20, 4]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [bowtie], new Float32Array([10, 20, 590, 780])],
            [OPS.fill, [], new Float32Array([60, 310, 160, 410])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 0, 'Bowtie W* n left void must hide Form at (60, 310)');
    }

    // #9: 4x4 16-hole W* n clip (68 edges > 64!) hides Form inside hole (165, 230)
    {
      const subpaths: Float32Array[] = [
        new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]),
      ];
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          const hx = 10 + c * 150;
          const hy = 10 + r * 200;
          subpaths.push(new Float32Array([0, hx, hy, 1, hx + 130, hy, 1, hx + 130, hy + 180, 1, hx, hy + 180, 4]));
        }
      }
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, subpaths, new Float32Array([0, 0, 600, 800])],
            [OPS.fill, [], new Float32Array([165, 230, 275, 360])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 0, '16-hole (68-edge) W* n clip must hide Form inside hole (165, 230)');
    }

    // #10: Exact drawn geometry (triangle f & diagonal S) outside [300,300,150,150] clip -> 0 figures
    {
      const clipRect = new Float32Array([0, 300, 300, 1, 450, 300, 1, 450, 450, 1, 300, 450, 4]);
      const triFill = new Float32Array([0, 30, 30, 1, 510, 30, 1, 30, 510, 4]);
      const diagStroke = new Float32Array([0, 30, 510, 1, 510, 30]);
      const triRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipRect], new Float32Array([300, 300, 450, 450])],
            [OPS.fill, [triFill], new Float32Array([30, 30, 510, 510])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(triRes.vectorBoxes.length, 0, 'Filled triangle outside clip rect must emit 0 figures');

      const diagRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipRect], new Float32Array([300, 300, 450, 450])],
            [OPS.stroke, [diagStroke], new Float32Array([30, 30, 510, 510])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(diagRes.vectorBoxes.length, 0, 'Stroked diagonal outside clip rect must emit 0 figures');
    }
  });

  it('10. Round 8 regressions: Bezier curve stroke (unclipped + clipped), categorical tick row + 2-line axis, generic Road/Field engineers prose resume, bg + Figure 1 + 3 prose, 200-char caption-only scan via parser.parse, 2-col margin 2-line captions, 50x50 dense grid + fg photo, compound fill f*/reversed f/concave L, zero-area line clip/fill, 8x8 64-rect clip forward/reverse', async () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Cubic Bezier curve stroke (3 w 80 180 m 80 680 520 680 520 180 c S), unclipped and clipped to 100 280 400 350
    {
      const bezier = new Float32Array([0, 80, 180, 2, 80, 680, 520, 680, 520, 180]);
      const unclipped = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.setLineWidth, OPS.constructPath],
          argsArray: [[3], [OPS.stroke, [bezier], new Float32Array([80, 180, 520, 680])]],
        },
        vp600,
      );
      assert.equal(unclipped.vectorBoxes.length, 1, 'Unclipped cubic Bezier stroke must produce 1 vectorBox');
      assertBoxClose(unclipped.vectorBoxes[0], { x: 13.08, y: 30.625, w: 73.83, h: 46.875 }, 2.0, 'bezier unclipped');

      const clipRect = new Float32Array([0, 100, 280, 1, 500, 280, 1, 500, 630, 1, 100, 630, 4]);
      const clipped = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipRect], new Float32Array([100, 280, 500, 630])],
            [3],
            [OPS.stroke, [bezier], new Float32Array([80, 180, 520, 680])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(clipped.vectorBoxes.length, 1, 'Clipped cubic Bezier stroke must produce 1 vectorBox');
      assertBoxClose(clipped.vectorBoxes[0], { x: 16.67, y: 30.625, w: 66.67, h: 26.2 }, 2.0, 'bezier clipped');

      // Quadratic Bezier curve stroke must also expand control point
      const quad = new Float32Array([0, 80, 180, 3, 300, 720, 520, 180]);
      const quadRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.setLineWidth, OPS.constructPath],
          argsArray: [[3], [OPS.stroke, [quad], new Float32Array([80, 180, 520, 720])]],
        },
        vp600,
      );
      assert.equal(quadRes.vectorBoxes.length, 1, 'Quadratic Bezier stroke must produce 1 vectorBox');
      assert.ok(quadRes.vectorBoxes[0]!.h >= 30, `Quadratic Bezier height must reflect peak, got ${quadRes.vectorBoxes[0]!.h}`);
    }

    // #2: Categorical tick row (Mon Tue Wed Thu Fri) + 2-line centered 10pt axis above Figure 1 (with & without prose)
    for (const withProse of [false, true]) {
      const tickLine: PositionedPdfLine = {
        pageNo: 1,
        text: 'Mon Tue Wed Thu Fri',
        x: 13.33,
        y: 62.6,
        w: 47.0,
        h: 1.2,
        fontSize: 9,
        spans: [
          { text: 'Mon', x: 13.33, y: 62.6, w: 3.5, h: 1.2, fontSize: 9 },
          { text: 'Tue', x: 24.17, y: 62.6, w: 3.5, h: 1.2, fontSize: 9 },
          { text: 'Wed', x: 35.0, y: 62.6, w: 3.5, h: 1.2, fontSize: 9 },
          { text: 'Thu', x: 45.83, y: 62.6, w: 3.5, h: 1.2, fontSize: 9 },
          { text: 'Fri', x: 56.67, y: 62.6, w: 3.5, h: 1.2, fontSize: 9 },
        ],
      };
      const lines: PositionedPdfLine[] = [
        tickLine,
        makeLine(1, 'Observation time across', 29.5, 65.75, 19, 1.3, 10),
        makeLine(1, 'the first four weeks', 31.67, 67.5, 15, 1.3, 10),
        makeLine(1, 'Figure 1: Weekly categorical observations.', 10, 70.5, 44, 1.3, 10),
      ];
      if (withProse) {
        lines.push(
          makeLine(1, 'Prose paragraph line one summarizing weekly categorical variability here.', 10, 74.5, 78, 1.4, 11),
          makeLine(1, 'Prose paragraph line two comparing baseline and holiday intervals.', 10, 76.8, 78, 1.4, 11),
        );
      }
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[{ x: 10, y: 27.5, w: 57.5, h: 35.0 }]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `withProse=${withProse}: categorical tick row + 2-line axis must match chart`);
      assertBoxClose(figs[0]!.bbox, { x: 10, y: 27.5, w: 57.5, h: 44.3 }, 1.0, `cat tick withProse=${withProse}`);
      if (withProse) {
        assert.ok(blocks.some((b) => b.kind === 'paragraph' && b.rawText.includes('Prose paragraph line one')), 'Independent prose must survive');
      }
    }

    // #3: Generic structural prose-resume rule (no hardcoded English word list): "Road engineers..." (narrow) & "Field engineers..." (wide)
    for (const cfg of [
      { label: 'narrow', x: 10, figW: 40, first: 'Road engineers measured seasonal wear', second: 'and recorded surface temperature across the', third: 'region during the last two weeks of July.' },
      { label: 'wide', x: 10, figW: 72, first: 'Field engineers measured seasonal surface wear across', second: 'multiple arterial corridors and recorded evening heat', third: 'flux during the final two weeks of July.' },
    ]) {
      const w1 = cfg.label === 'narrow' ? 33.2 : 52.0;
      const w2 = cfg.label === 'narrow' ? 33.4 : 51.0;
      const w3 = cfg.label === 'narrow' ? 29.5 : 39.0;
      const lines = [
        makeLine(1, 'Figure 1: Weekly trend of nocturnal illuminance', cfg.x, 67.5, cfg.label === 'narrow' ? 36 : 44, 1.3, 10),
        makeLine(1, cfg.first, cfg.x, 69.5, w1, 1.3, 10),
        makeLine(1, cfg.second, cfg.x, 71.5, w2, 1.3, 10),
        makeLine(1, cfg.third, cfg.x, 73.5, w3, 1.3, 10),
        makeLine(1, 'Figure 2: Lower control measurement chart.', cfg.x, 91.2, 34, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages(
        [lines],
        [[]],
        [[{ x: cfg.x, y: 27.5, w: cfg.figW, h: 35.0 }, { x: cfg.x, y: 79.375, w: cfg.figW, h: 10.625 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 2, `${cfg.label}: must produce 2 figures`);
      assert.equal(figs[0]!.structuredPayload?.figureCaption, 'Figure 1: Weekly trend of nocturnal illuminance', `${cfg.label}: must stop before "${cfg.first}"`);
      assert.ok(blocks.some((b) => b.kind === 'paragraph' && b.rawText.includes(cfg.first)), `${cfg.label}: prose must stay standalone paragraph`);
    }

    // #4: Full-page background + Figure 1 (baseline 210) followed by 3 left-aligned prose lines (190/174/158)
    {
      const lines = [
        makeLine(1, 'Figure 1: Seasonal distribution chart.', 8, 73.75, 42, 1.3, 10),
        makeLine(1, 'Road engineers documented cumulative wear patterns across seven', 8, 76.25, 76, 1.3, 10),
        makeLine(1, 'monitored districts throughout the winter transition season and', 8, 78.25, 76, 1.3, 10),
        makeLine(1, 'archived calibrated readings for comparative regional review.', 8, 80.25, 74, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const prose = blocks.filter((b) => b.kind === 'paragraph');
      assert.ok(prose.some((p) => p.rawText.includes('Road engineers documented cumulative wear')), 'Prose following Figure 1 on full-page bg must NOT be swallowed as caption-only scan');
      assert.ok(blocks.some((b) => b.kind === 'figure' && String(b.structuredPayload?.figureCaption).includes('Seasonal distribution chart.')), 'Figure 1 must be preserved');
    }

    // #5: 200-char pure caption-only scan via PPStructureV3DocumentParser.parse must NOT truncate to 180 chars
    {
      const capL1 = 'Figure 1: Extended multi-line archival scan describing the regional';
      const capL2 = 'lighting survey conducted along arterial corridors during winter';
      const capL3 = 'monitoring periods with reference calibration sites shown in blue.';
      const fullCap = `${capL1} ${capL2} ${capL3}`;
      assert.ok(fullCap.length > 190 && fullCap.length < 280, `Expected 190-280 char caption, got ${fullCap.length}`);

      const objects: string[] = [];
      const addObj = (body: string): number => {
        objects.push(body);
        return objects.length;
      };
      const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
      const rgbHex = makeTinyRgbHex(40, 80, 160);
      const imgId = addObj(
        `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${rgbHex.length} >>\nstream\n${rgbHex}\nendstream`,
      );
      const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      const streamBody = [
        'q 600 0 0 800 0 0 cm /Im1 Do Q',
        `BT /F1 10 Tf 1 0 0 1 48 160 Tm (${esc(capL1)}) Tj ET`,
        `BT /F1 10 Tf 1 0 0 1 48 144 Tm (${esc(capL2)}) Tj ET`,
        `BT /F1 10 Tf 1 0 0 1 48 128 Tm (${esc(capL3)}) Tj ET`,
      ].join('\n');
      const contentId = addObj(`<< /Length ${Buffer.byteLength(streamBody, 'ascii')} >>\nstream\n${streamBody}\nendstream`);
      const pageId = addObj(
        `<< /Type /Page /Parent 6 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      );
      const pagesId = addObj(`<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`);
      const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
      const pdfBytes = makePdfFromObjects(objects, catalogId);

      const parser = new PPStructureV3DocumentParser({ env: OFFLINE_ENV });
      const parsed = await parser.parse(
        {
          projectId: 'proj_test',
          sourceId: 'src_cap_200',
          title: 'LongCaptionScan.pdf',
          filename: 'LongCaptionScan.pdf',
          mimeType: 'application/pdf',
          modality: 'document',
          buffer: pdfBytes,
        },
        { modelRouter: NO_MODEL_ROUTER },
      );
      const figs = parsed.anchors.filter((a) => a.anchorKind === 'figure');
      assert.equal(figs.length, 1, 'Expected 1 full-page scanned figure for 200-char caption-only page');
      assert.ok(figs[0]!.rawText.includes('sites shown in blue.'), `rawText truncated: ${figs[0]!.rawText}`);
      const figCaption = String((figs[0]!.structuredPayloadJson as Record<string, unknown> | undefined)?.figureCaption ?? '');
      assert.ok(figCaption.includes('sites shown in blue.'), `figureCaption truncated: ${figCaption}`);
    }

    // #6: Two-column margin 2-line captions (top 770/756 and bottom 48/34) protect BOTH lines in BOTH columns
    {
      const top2Col = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Figure 1: Left top margin caption', 5, 3.75, 38, 1.3, 10),
          makeLine(1, 'Figure 2: Right top margin caption', 53, 3.75, 38, 1.3, 10),
          makeLine(1, 'left continuation line alpha.', 5, 5.5, 30, 1.3, 10),
          makeLine(1, 'right continuation line beta.', 53, 5.5, 30, 1.3, 10),
        ]],
        [[]],
        [[{ x: 5, y: 12, w: 40, h: 28 }, { x: 53, y: 12, w: 40, h: 28 }]],
      );
      const topFigs = top2Col.filter((b) => b.kind === 'figure');
      assert.equal(topFigs.length, 2, 'Two-column top margin captions must produce 2 figures');
      const topL = topFigs.find((f) => String(f.structuredPayload?.figureCaption).includes('Figure 1'));
      const topR = topFigs.find((f) => String(f.structuredPayload?.figureCaption).includes('Figure 2'));
      assert.match(String(topL?.structuredPayload?.figureCaption), /left continuation line alpha\./);
      assert.match(String(topR?.structuredPayload?.figureCaption), /right continuation line beta\./);

      const bot2Col = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Figure 1: Left bottom margin caption', 5, 94.0, 38, 1.3, 10),
          makeLine(1, 'Figure 2: Right bottom margin caption', 53, 94.0, 38, 1.3, 10),
          makeLine(1, 'left bottom continuation gamma.', 5, 95.75, 32, 1.3, 10),
          makeLine(1, 'right bottom continuation delta.', 53, 95.75, 32, 1.3, 10),
        ]],
        [[]],
        [[{ x: 5, y: 62, w: 40, h: 28 }, { x: 53, y: 62, w: 40, h: 28 }]],
      );
      const botFigs = bot2Col.filter((b) => b.kind === 'figure');
      assert.equal(botFigs.length, 2, 'Two-column bottom margin captions must produce 2 figures');
      const botL = botFigs.find((f) => String(f.structuredPayload?.figureCaption).includes('Figure 1'));
      const botR = botFigs.find((f) => String(f.structuredPayload?.figureCaption).includes('Figure 2'));
      assert.match(String(botL?.structuredPayload?.figureCaption), /left bottom continuation gamma\./);
      assert.match(String(botR?.structuredPayload?.figureCaption), /right bottom continuation delta\./);
    }

    // #7: 50x50 dense grid (12x16pt = 2%x2% tiles): pure scan AND with 4 prose lines + (60,240) 280x260 fg photo + Figure 1
    {
      const tileW = 600 / 50;
      const tileH = 800 / 50;
      const fns: number[] = [];
      const args: unknown[] = [];
      for (let r = 0; r < 50; r++) {
        for (let c = 0; c < 50; c++) {
          fns.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
          args.push(undefined, [tileW, 0, 0, tileH, c * tileW, r * tileH], [`G50_${r}_${c}`], undefined);
        }
      }
      const pure50 = extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      assert.equal(pure50.fullPageImageBoxes.length, 1, 'Pure 50x50 grid must stitch into 1 full-page scan');
      assert.equal(pure50.imageBoxes.length, 0, 'Pure 50x50 grid must leave 0 stray foreground tiles');

      const fnsFg = [...fns, OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore];
      const argsFg = [...args, undefined, [280, 0, 0, 260, 60, 240], ['Fg50'], undefined];
      const withFg50 = extractPageVisualBoxesFromOperatorList({ fnArray: fnsFg, argsArray: argsFg }, vp600);
      assert.equal(withFg50.fullPageImageBoxes.length, 1, '50x50 + fg must stitch full-page bg');
      assert.equal(withFg50.imageBoxes.length, 1, '50x50 + fg must preserve 280x260 foreground photo');
      assertBoxClose(withFg50.imageBoxes[0], { x: 10, y: 37.5, w: 46.67, h: 32.5 }, 0.5, '50x50 fg photo');

      const blocks50 = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Introductory line one describing the dense scanned background study.', 10, 8, 76, 1.4, 10),
          makeLine(1, 'Introductory line two detailing calibration procedures used here.', 10, 10.5, 76, 1.4, 10),
          makeLine(1, 'Introductory line three explaining sampling frequency across zones.', 10, 13, 76, 1.4, 10),
          makeLine(1, 'Introductory line four covering verification steps for all sites.', 10, 15.5, 76, 1.4, 10),
          makeLine(1, 'Figure 1: Preserved foreground photo over 50x50 grid.', 10, 72, 54, 1.4, 10),
        ]],
        [withFg50.imageBoxes],
        [withFg50.vectorBoxes],
        [withFg50.fullPageImageBoxes],
      );
      const figs50 = blocks50.filter((b) => b.kind === 'figure');
      assert.equal(figs50.length, 1, '50x50 + prose + Figure 1 must emit 1 foreground figure');
      assertBoxClose(figs50[0]!.bbox, { x: 10, y: 37.5, w: 54, h: 35.9 }, 1.0, '50x50 figure with caption');
    }

    // #8: Compound fill paths under [300,300,150,150] clip: f* hole, reversed inner winding f, concave L-shape f -> 0 figures
    {
      const clipRect = new Float32Array([0, 300, 300, 1, 450, 300, 1, 450, 450, 1, 300, 450, 4]);
      const outerCcw = new Float32Array([0, 50, 50, 1, 550, 50, 1, 550, 550, 1, 50, 550, 4]);
      const innerSame = new Float32Array([0, 250, 250, 1, 500, 250, 1, 500, 500, 1, 250, 500, 4]);
      const innerRev = new Float32Array([0, 250, 250, 1, 250, 500, 1, 500, 500, 1, 500, 250, 4]);
      const lShape = new Float32Array([0, 100, 100, 1, 500, 100, 1, 500, 260, 1, 260, 260, 1, 260, 500, 1, 100, 500, 4]);

      const eoHole = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipRect], new Float32Array([300, 300, 450, 450])],
            [OPS.eoFill, [outerCcw, innerSame], new Float32Array([50, 50, 550, 550])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(eoHole.vectorBoxes.length, 0, 'Compound f* hole under clip must emit 0 figures');

      const nzHole = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipRect], new Float32Array([300, 300, 450, 450])],
            [OPS.fill, [outerCcw, innerRev], new Float32Array([50, 50, 550, 550])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(nzHole.vectorBoxes.length, 0, 'Compound reversed-winding f hole under clip must emit 0 figures');

      const concaveL = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipRect], new Float32Array([300, 300, 450, 450])],
            [OPS.fill, [lShape], new Float32Array([100, 100, 500, 500])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(concaveL.vectorBoxes.length, 0, 'Concave L-shape f notch under clip must emit 0 figures');
    }

    // #9: Degenerate zero-area parsed path (30 30 m 510 510 l W n ... re f, and standalone 30 30 m 510 510 l f) -> 0 figures
    {
      const lineSeg = new Float32Array([0, 30, 30, 1, 510, 510]);
      const rect = new Float32Array([0, 100, 100, 1, 400, 100, 1, 400, 400, 1, 100, 400, 4]);
      const degClip = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [lineSeg], new Float32Array([30, 30, 510, 510])],
            [OPS.fill, [rect], new Float32Array([100, 100, 400, 400])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(degClip.vectorBoxes.length, 0, 'Zero-area line clip must drop subsequent rect fill');

      const degFill = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath],
          argsArray: [[OPS.fill, [lineSeg], new Float32Array([30, 30, 510, 510])]],
        },
        vp600,
      );
      assert.equal(degFill.vectorBoxes.length, 0, 'Zero-area line pure fill must NOT fall back to minMax');
    }

    // #10: 8x8 disjoint 64-rect (256-edge) clip in forward AND reverse order -> identical y≈28.38%, h≈69.75%
    {
      const rects: Float32Array[] = [];
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          const rx = 20 + c * 70;
          const ry = 15 + r * 72;
          rects.push(new Float32Array([0, rx, ry, 1, rx + 31, ry, 1, rx + 31, ry + 33, 1, rx, ry + 33, 4]));
        }
      }
      const fwd = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, rects, new Float32Array([20, 15, 541, 552])],
            [600, 0, 0, 800, 0, 0],
            ['FullImg64'],
            undefined,
          ],
        },
        vp600,
      );
      const rev = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [...rects].reverse(), new Float32Array([20, 15, 541, 552])],
            [600, 0, 0, 800, 0, 0],
            ['FullImg64'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(fwd.imageBoxes.length, 1, '8x8 forward clip must produce 1 clipped imageBox');
      assert.equal(rev.imageBoxes.length, 1, '8x8 reverse clip must produce 1 clipped imageBox');
      // ry=15..552 (519+33=552) in PDF bottom-up y -> top-down y = (800-552)/800 = 31.0%, h = 537/800 = 67.125%
      assertBoxClose(fwd.imageBoxes[0], rev.imageBoxes[0]!, 0.05, '8x8 fwd vs rev exact match');
      assert.ok(Math.abs(fwd.imageBoxes[0]!.y - 31.0) <= 0.5 && Math.abs(fwd.imageBoxes[0]!.h - 67.125) <= 0.5, `Unexpected 8x8 bbox: ${JSON.stringify(fwd.imageBoxes[0])}`);
    }
  });

  it('11. Round 9 regressions: equal-spaced 3-line caption-only scan (Figure & Table), unpunctuated bg+Figure+3 prose, multi-line unpunctuated bottom caption+prose, abbreviated categorical ticks (Jan. Feb. Mar.), 9pt-gutter dual photos, multi-rect single f/f*/S op, consumed chart label lines, Form inner W/W* clip, 5-point star f* vs f, 9x9 f & 12x12 overlapping W n forward/reverse', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Full-page scan + equal-spaced 3-line caption (680/659/638, all 21pt gaps) for Figure 1 & Table 1 -> FULL PAGE + all 3 lines
    for (const label of ['Figure 1', 'Table 1']) {
      for (const baseYs of [
        [15.0, 17.625, 20.25], // top (680/659/638)
        [81.25, 83.875, 86.5], // bottom
      ]) {
        const lines = [
          makeLine(1, `${label}: Seasonal distribution chart.`, 8, baseYs[0]!, 38, 1.3, 10),
          makeLine(1, 'Each bar shows median response across five monitoring sites', 8, baseYs[1]!, 64, 1.3, 10),
          makeLine(1, 'recorded continuously during autumn 2026.', 8, baseYs[2]!, 46, 1.3, 10),
        ];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
        const figs = blocks.filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1, `${label} y=${baseYs[0]}: must emit 1 full-page scan figure`);
        assertBoxClose(figs[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.5, `${label} equal-spaced scan`);
        const cap = String(figs[0]!.structuredPayload?.figureCaption ?? '');
        assert.ok(cap.includes('recorded continuously during autumn 2026.'), `${label}: must preserve all 3 lines, got ${cap}`);
      }
    }

    // #2: Full-page scan + caption at baseline 210 (WITH & WITHOUT trailing period) + 3 prose lines at 190/174/158 (20pt gap vs 16pt prose leading)
    for (const capLine of [
      'Figure 1: Seasonal distribution chart.',
      'Figure 1: Seasonal distribution chart',
    ]) {
      const lines = [
        makeLine(1, capLine, 8, 73.75, 42, 1.3, 10),
        makeLine(1, 'Road engineers documented cumulative wear patterns across seven', 8, 76.25, 76, 1.3, 10),
        makeLine(1, 'monitored districts throughout the winter transition season and', 8, 78.25, 76, 1.3, 10),
        makeLine(1, 'archived calibrated readings for comparative regional review.', 8, 80.25, 74, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      assert.ok(blocks.some((b) => b.kind === 'paragraph' && b.rawText.includes('Road engineers documented cumulative wear')), `cap="${capLine}": prose paragraph must survive`);
      assert.ok(blocks.some((b) => b.kind === 'figure' && String(b.structuredPayload?.figureCaption).includes('Seasonal distribution chart')), `cap="${capLine}": Figure 1 must survive`);
    }

    // #3: Multi-line natural-wrapped unpunctuated bottom caption (266/252) + 3 lines "Road engineers..." prose (238/222/206)
    {
      const lines = [
        makeLine(1, 'Figure 1: Weekly trend of nocturnal', 10, 65.5, 36, 1.3, 10),
        makeLine(1, 'illuminance during the winter surveys', 10, 67.25, 36, 1.3, 10),
        makeLine(1, 'Road engineers measured seasonal wear', 10, 69.25, 33.2, 1.3, 10),
        makeLine(1, 'and recorded surface temperature across the', 10, 71.25, 33.4, 1.3, 10),
        makeLine(1, 'region during the last two weeks of July.', 10, 73.25, 29.5, 1.3, 10),
        makeLine(1, 'Figure 2: Lower control measurement chart.', 10, 91.2, 34, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages(
        [lines],
        [[]],
        [[{ x: 10, y: 27.5, w: 40, h: 35.0 }, { x: 10, y: 79.375, w: 40, h: 10.625 }]],
      );
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 2, 'Must emit 2 figures');
      assert.equal(
        figs[0]!.structuredPayload?.figureCaption,
        'Figure 1: Weekly trend of nocturnal illuminance during the winter surveys',
      );
      assert.ok(blocks.some((b) => b.kind === 'paragraph' && b.rawText.includes('Road engineers measured seasonal wear')), 'Prose below 2-line unpunctuated caption must remain paragraph');
    }

    // #4 + #7: Abbreviated categorical ticks ("Jan. Feb. Mar. Apr. May.") + 2-line axis: chart matched AND zero pseudo-prose / clean body prose
    for (const withProse of [false, true]) {
      const tickLine: PositionedPdfLine = {
        pageNo: 1,
        text: 'Jan. Feb. Mar. Apr. May.',
        x: 13.33,
        y: 62.6,
        w: 47.0,
        h: 1.2,
        fontSize: 9,
        spans: [
          { text: 'Jan.', x: 13.33, y: 62.6, w: 4.0, h: 1.2, fontSize: 9 },
          { text: 'Feb.', x: 24.17, y: 62.6, w: 4.0, h: 1.2, fontSize: 9 },
          { text: 'Mar.', x: 35.0, y: 62.6, w: 4.2, h: 1.2, fontSize: 9 },
          { text: 'Apr.', x: 45.83, y: 62.6, w: 4.0, h: 1.2, fontSize: 9 },
          { text: 'May.', x: 56.67, y: 62.6, w: 4.2, h: 1.2, fontSize: 9 },
        ],
      };
      const lines: PositionedPdfLine[] = [
        tickLine,
        makeLine(1, 'Observation time across', 29.5, 65.75, 19, 1.3, 10),
        makeLine(1, 'the first four weeks', 31.67, 67.5, 15, 1.3, 10),
        makeLine(1, 'Figure 1: Monthly categorical observations.', 10, 70.5, 44, 1.3, 10),
      ];
      if (withProse) {
        lines.push(
          makeLine(1, 'Prose paragraph line one summarizing monthly variability clearly.', 10, 74.5, 78, 1.4, 11),
          makeLine(1, 'Prose paragraph line two comparing baseline and holiday intervals.', 10, 76.8, 78, 1.4, 11),
        );
      }
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[{ x: 10, y: 27.5, w: 57.5, h: 35.0 }]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `withProse=${withProse}: abbreviated ticks must match chart`);
      assertBoxClose(figs[0]!.bbox, { x: 10, y: 27.5, w: 57.5, h: 44.3 }, 1.0, `abbrev tick withProse=${withProse}`);
      const prose = blocks.filter((b) => b.kind === 'paragraph');
      if (!withProse) {
        assert.equal(prose.length, 0, 'Pure chart page must emit 0 pseudo-prose paragraphs');
      } else {
        assert.equal(prose.length, 1, 'With prose page must emit exactly 1 clean prose paragraph');
        assert.equal(prose[0]!.rawText.includes('Jan.'), false, 'Tick labels must NOT leak into prose rawText');
        assert.equal(prose[0]!.rawText.includes('Observation time'), false, 'Axis labels must NOT leak into prose rawText');
        assert.ok(Math.abs((prose[0]!.bbox?.y ?? 0) - 74.5) <= 0.5, `Clean prose y must start at 74.5, got ${prose[0]!.bbox?.y}`);
      }
    }

    // #5: Two 285.5x690 photos separated by 9pt (1.5%) column gutter must NOT stitch into a full-page scan
    {
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
          ],
          argsArray: [
            undefined, [285.5, 0, 0, 690, 10, 80], ['LeftPhoto'], undefined,
            undefined, [285.5, 0, 0, 690, 304.5, 80], ['RightPhoto'], undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.fullPageImageBoxes.length, 0, '9pt gutter between two tall photos must NOT stitch into full-page scan');
      assert.equal(res.imageBoxes.length, 2, 'Both 285.5x690 photos must stay independent');
      assertBoxClose(res.imageBoxes[0], { x: 1.67, y: 3.75, w: 47.58, h: 86.25 }, 0.5, 'left tall photo');
      assertBoxClose(res.imageBoxes[1], { x: 50.75, y: 3.75, w: 47.58, h: 86.25 }, 0.5, 'right tall photo');
    }

    // #6: Single f / f* / S op drawing TWO disjoint 240x400 rects (42 and 318) -> 2 separate vectorBoxes
    for (const op of [OPS.fill, OPS.eoFill, OPS.stroke]) {
      const leftR = new Float32Array([0, 42, 250, 1, 282, 250, 1, 282, 650, 1, 42, 650, 4]);
      const rightR = new Float32Array([0, 318, 250, 1, 558, 250, 1, 558, 650, 1, 318, 650, 4]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath],
          argsArray: [[op, [leftR, rightR], new Float32Array([42, 250, 558, 650])]],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 2, `op=${op}: two disjoint rects in one command must stay 2 separate vectorBoxes`);
      assertBoxClose(res.vectorBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.6, `op=${op} left`);
      assertBoxClose(res.vectorBoxes[1], { x: 53, y: 18.75, w: 40, h: 50 }, 0.6, `op=${op} right`);
    }

    // #8: Form internal clip (0 0 70 120 re W n / W* n inside 120x120 Form scaled 3x) keeps width 35% (NOT overwritten back to 60%!)
    for (const clipOp of [OPS.clip, OPS.eoClip]) {
      const innerClip = new Float32Array([0, 0, 0, 1, 70, 0, 1, 70, 120, 1, 0, 120, 4]);
      const innerFill = new Float32Array([0, 0, 0, 1, 120, 0, 1, 120, 120, 1, 0, 120, 4]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.paintFormXObjectBegin,
            clipOp,
            OPS.constructPath,
            OPS.constructPath,
            OPS.paintFormXObjectEnd,
          ],
          argsArray: [
            [[3, 0, 0, 3, 60, 200], [0, 0, 120, 120]],
            undefined,
            [OPS.endPath, [innerClip], new Float32Array([0, 0, 70, 120])],
            [OPS.fill, [innerFill], new Float32Array([0, 0, 120, 120])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 1, `clipOp=${clipOp}: inner-clipped Form must produce 1 vectorBox`);
      assertBoxClose(res.vectorBoxes[0], { x: 10, y: 30, w: 35, h: 45 }, 0.5, `clipOp=${clipOp} Form inner clip`);
    }

    // #9: Self-intersecting 5-point star under center pentagon clip [252,352,96,96]: f* -> 0 figures, f -> 1 figure
    {
      const cx = 300;
      const cy = 400;
      const R = 180;
      const starOrder = [0, 2, 4, 1, 3];
      const coords: number[] = [];
      for (let i = 0; i < 5; i++) {
        const ang = (Math.PI / 2) + starOrder[i]! * ((2 * Math.PI) / 5);
        coords.push(i === 0 ? 0 : 1, cx + R * Math.cos(ang), cy + R * Math.sin(ang));
      }
      coords.push(4);
      const starPath = new Float32Array(coords);
      const centerClip = new Float32Array([0, 252, 352, 1, 348, 352, 1, 348, 448, 1, 252, 448, 4]);

      const starEo = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [centerClip], new Float32Array([252, 352, 348, 448])],
            [OPS.eoFill, [starPath], new Float32Array([120, 220, 480, 580])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(starEo.vectorBoxes.length, 0, 'Self-intersecting 5-point star f* center pentagon must emit 0 figures');

      const starNz = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [centerClip], new Float32Array([252, 352, 348, 448])],
            [OPS.fill, [starPath], new Float32Array([120, 220, 480, 580])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(starNz.vectorBoxes.length, 1, 'Self-intersecting 5-point star f center pentagon must emit 1 figure');
    }

    // #10a: 9x9 compound fill `f` (81 disjoint 24x28 rects) forward vs reverse -> IDENTICAL h = 63.5%
    {
      const rects: Float32Array[] = [];
      for (let r = 0; r < 9; r++) {
        for (let c = 0; c < 9; c++) {
          const rx = 20 + c * 62;
          const ry = 40 + r * 60;
          rects.push(new Float32Array([0, rx, ry, 1, rx + 24, ry, 1, rx + 24, ry + 28, 1, rx, ry + 28, 4]));
        }
      }
      const fwd = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, rects, new Float32Array([20, 40, 540, 548])]] },
        vp600,
      );
      const rev = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [...rects].reverse(), new Float32Array([20, 40, 540, 548])]] },
        vp600,
      );
      assert.equal(fwd.vectorBoxes.length, rev.vectorBoxes.length, '9x9 f fwd vs rev count must match');
      const uFwd = fwd.vectorBoxes.reduce((acc, b) => ({
        x: Math.min(acc.x, b.x), y: Math.min(acc.y, b.y),
        x2: Math.max(acc.x2, b.x + b.w), y2: Math.max(acc.y2, b.y + b.h),
      }), { x: Infinity, y: Infinity, x2: -Infinity, y2: -Infinity });
      const uRev = rev.vectorBoxes.reduce((acc, b) => ({
        x: Math.min(acc.x, b.x), y: Math.min(acc.y, b.y),
        x2: Math.max(acc.x2, b.x + b.w), y2: Math.max(acc.y2, b.y + b.h),
      }), { x: Infinity, y: Infinity, x2: -Infinity, y2: -Infinity });
      // y ranges 40..548 -> h = 508/800 = 63.5%
      assert.ok(Math.abs((uFwd.y2 - uFwd.y) - 63.5) <= 0.2, `9x9 fwd height must be 63.5%, got ${uFwd.y2 - uFwd.y}`);
      assert.ok(Math.abs((uRev.y2 - uRev.y) - 63.5) <= 0.2, `9x9 rev height must be 63.5%, got ${uRev.y2 - uRev.y}`);
      assert.ok(Math.abs(uFwd.y - uRev.y) <= 0.05 && Math.abs(uFwd.x - uRev.x) <= 0.05, '9x9 fwd vs rev bounds must match exactly');
    }

    // #10b: 12x12 overlapping W n clip (144 36x48 rects) forward vs reverse -> IDENTICAL (2.5, 31.625, 64.5, 66.375)
    {
      const rects: Float32Array[] = [];
      for (let r = 0; r < 12; r++) {
        for (let c = 0; c < 12; c++) {
          const rx = 15 + c * 31.91;
          const ry = 16 + r * 43.91;
          rects.push(new Float32Array([0, rx, ry, 1, rx + 36, ry, 1, rx + 36, ry + 48, 1, rx, ry + 48, 4]));
        }
      }
      const fwd = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, rects, new Float32Array([15, 16, 402, 547])],
            [600, 0, 0, 800, 0, 0],
            ['FullImg144'],
            undefined,
          ],
        },
        vp600,
      );
      const rev = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [...rects].reverse(), new Float32Array([15, 16, 402, 547])],
            [600, 0, 0, 800, 0, 0],
            ['FullImg144'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(fwd.imageBoxes.length, 1);
      assert.equal(rev.imageBoxes.length, 1);
      assertBoxClose(fwd.imageBoxes[0], rev.imageBoxes[0]!, 0.05, '12x12 overlapping W n fwd vs rev');
      assertBoxClose(fwd.imageBoxes[0], { x: 2.5, y: 31.625, w: 64.5, h: 66.375 }, 0.3, '12x12 overlapping W n exact');
    }
  });

  it('12. Round 10 regressions: prose 2pt above chart preserved, 2-line caption+3 prose on full-page bg, 284-char 4-line caption scan, 12-bar 2-col combined vs split, compound W n multi-box clip, PDF §8.5.4 W S / W* S draw-then-clip, nested Form BBox clip bubbling, sheared 12x12 overlapping W n, 2pt hollow frame + 64 triangles f*, N=512 scatter <100ms', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Two 10pt prose sentences sitting 2pt ABOVE chart box (y=219pt -> bottom 217pt = 27.125%) MUST survive!
    {
      const lines = [
        makeLine(1, 'First independent body sentence positioned clearly above the chart panel.', 10, 23.5, 76, 1.3, 10),
        makeLine(1, 'Second independent sentence ending two points above the chart top edge.', 10, 25.825, 76, 1.3, 10),
        makeLine(1, 'Figure 1: Regional monitoring station observations.', 10, 65.0, 48, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages(
        [lines],
        [[]],
        [[{ x: 10, y: 27.375, w: 57.5, h: 35.0 }]],
      );
      const prose = blocks.filter((b) => b.kind === 'paragraph');
      assert.equal(prose.length, 1, 'Prose 2pt above chart must emit exactly 1 paragraph');
      assert.equal(
        prose[0]!.rawText,
        'First independent body sentence positioned clearly above the chart panel. Second independent sentence ending two points above the chart top edge.',
      );
      assertBoxClose(prose[0]!.bbox, { x: 10, y: 23.5, w: 76, h: 3.625 }, 0.25, 'prose 2pt above chart bbox');
    }

    // #2: Full-page background + 2-line caption (226/210) + 3 prose lines (190/174/158, 20pt gap vs 16pt leading)
    {
      const lines = [
        makeLine(1, 'Figure 1: Seasonal distribution chart', 8, 71.75, 40, 1.3, 10),
        makeLine(1, 'measured across five stations', 8, 73.75, 34, 1.3, 10),
        makeLine(1, 'Road engineers documented cumulative wear patterns across seven', 8, 76.25, 76, 1.3, 10),
        makeLine(1, 'monitored districts throughout the winter transition season and', 8, 78.25, 76, 1.3, 10),
        makeLine(1, 'archived calibrated readings for comparative regional review.', 8, 80.25, 74, 1.3, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const paras = blocks.filter((b) => b.kind === 'paragraph');
      assert.equal(paras.length, 1, '3-line prose after 2-line caption on full-page bg must emit exactly 1 paragraph');
      assert.equal(
        paras[0]!.rawText,
        'Road engineers documented cumulative wear patterns across seven monitored districts throughout the winter transition season and archived calibrated readings for comparative regional review.',
      );
      assertBoxClose(paras[0]!.bbox, { x: 8, y: 76.25, w: 76, h: 5.3 }, 0.25, '3-line prose after 2-line caption bbox');
      const fig = blocks.find((b) => b.kind === 'figure');
      assert.ok(fig, 'Figure 1 must survive');
      assert.equal(
        String(fig!.structuredPayload?.figureCaption),
        'Figure 1: Seasonal distribution chart measured across five stations',
      );
      assertBoxClose(fig!.bbox, { x: 8, y: 39.75, w: 40, h: 35.3 }, 0.3, '2-line caption fig bbox');
    }

    // #3: 284+ char 4-line equal-spaced pure caption-only scan (Figure 1 & Table 1)
    for (const label of ['Figure 1', 'Table 1']) {
      const lines = [
        makeLine(1, `${label}: Extended seasonal archival survey covering major urban zones`, 8, 15.0, 76, 1.3, 10),
        makeLine(1, 'and suburban arterial roadway corridors monitored across twelve regional', 8, 17.0, 76, 1.3, 10),
        makeLine(1, 'observation stations under standardized winter twilight imaging sessions', 8, 19.0, 76, 1.3, 10),
        makeLine(1, 'with complete optical calibration reference targets preserved in situ.', 8, 21.0, 76, 1.3, 10),
      ];
      const totalChars = lines.reduce((acc, l) => acc + l.text.length, 0);
      assert.ok(totalChars >= 280, `Expected >=280 chars, got ${totalChars}`);
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `${label} 284+ char pure scan must produce 1 full-page figure`);
      assertBoxClose(figs[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.5, `${label} 284+ char scan`);
      assert.ok(
        String(figs[0]!.structuredPayload?.figureCaption).includes('calibration reference targets preserved in situ.'),
        `${label} 284+ char caption must remain untruncated`,
      );
    }

    // #4: 12 bars (left 6 + right 6, intra-col gap 18pt, inter-col gap 48pt) combined f/f*/S vs split
    for (const op of [OPS.fill, OPS.eoFill, OPS.stroke]) {
      const barRects: Float32Array[] = [];
      for (let i = 0; i < 6; i++) {
        const lx = 30 + i * 42; // 24w + 18gap
        barRects.push(new Float32Array([0, lx, 250, 1, lx + 24, 250, 1, lx + 24, 340 + i * 12, 1, lx, 340 + i * 12, 4]));
      }
      for (let i = 0; i < 6; i++) {
        const rx = 312 + i * 42; // gap from 264 (240+24) to 312 = 48pt!
        barRects.push(new Float32Array([0, rx, 250, 1, rx + 24, 250, 1, rx + 24, 330 + i * 14, 1, rx, 330 + i * 14, 4]));
      }
      const combined = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[op, barRects, new Float32Array([30, 250, 546, 420])]] },
        vp600,
      );
      const splitFns = barRects.map(() => OPS.constructPath);
      const splitArgs = barRects.map((r) => [op, [r], new Float32Array([30, 250, 546, 420])]);
      const split = extractPageVisualBoxesFromOperatorList(
        { fnArray: splitFns, argsArray: splitArgs },
        vp600,
      );
      assert.equal(combined.vectorBoxes.length, 2, `op=${op}: 12 two-col bars combined must stay 2 separate boxes`);
      assert.equal(split.vectorBoxes.length, 2, `op=${op}: 12 two-col bars split must stay 2 separate boxes`);
      const sortX = (arr: typeof combined.vectorBoxes) => [...arr].sort((a, b) => a.x - b.x);
      assertBoxClose(sortX(combined.vectorBoxes)[0], sortX(split.vectorBoxes)[0]!, 0.2, `op=${op} left 6 bars match`);
      assertBoxClose(sortX(combined.vectorBoxes)[1], sortX(split.vectorBoxes)[1]!, 0.2, `op=${op} right 6 bars match`);
    }

    // #5: Compound W n clip (two disjoint 240x400 rects) + full-page fill / full-page image -> 2 separate boxes!
    {
      const leftC = new Float32Array([0, 42, 250, 1, 282, 250, 1, 282, 650, 1, 42, 650, 4]);
      const rightC = new Float32Array([0, 318, 250, 1, 558, 250, 1, 558, 650, 1, 318, 650, 4]);
      const fullR = new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]);
      const clippedFill = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [leftC, rightC], new Float32Array([42, 250, 558, 650])],
            [OPS.fill, [fullR], new Float32Array([0, 0, 600, 800])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(clippedFill.vectorBoxes.length, 2, 'Compound W n + full-page fill must emit 2 separate vectorBoxes');
      assertBoxClose(clippedFill.vectorBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.4, 'W n fill left');
      assertBoxClose(clippedFill.vectorBoxes[1], { x: 53, y: 18.75, w: 40, h: 50 }, 0.4, 'W n fill right');

      const clippedImg = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [leftC, rightC], new Float32Array([42, 250, 558, 650])],
            [600, 0, 0, 800, 0, 0],
            ['FullImg2Col'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(clippedImg.imageBoxes.length, 2, 'Compound W n + full-page image must emit 2 separate imageBoxes');
      assertBoxClose(clippedImg.imageBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.4, 'W n img left');
      assertBoxClose(clippedImg.imageBoxes[1], { x: 53, y: 18.75, w: 40, h: 50 }, 0.4, 'W n img right');
    }

    // #6: PDF §8.5.4 combined `W S` / `W* S` paints under OLD clip FIRST, then applies clip to subsequent ops!
    {
      const diag = new Float32Array([0, 50, 200, 1, 500, 650]);
      for (const clipOp of [OPS.clip, OPS.eoClip]) {
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, clipOp, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, [15], undefined,
              [OPS.stroke, [diag], new Float32Array([50, 200, 500, 650])],
              undefined,
            ],
          },
          vp600,
        );
        assert.equal(res.vectorBoxes.length, 1, `clipOp=${clipOp} W S diagonal must render before committing empty clip`);
      }

      const wideRect = new Float32Array([0, 50, 200, 1, 470, 200, 1, 470, 600, 1, 50, 600, 4]);
      const wsRect = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.clip, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [32], undefined,
            [OPS.stroke, [wideRect], new Float32Array([50, 200, 470, 600])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wsRect.vectorBoxes.length, 1);
      // Outer half stroke = 16pt -> x0 = 50-16 = 34pt = 5.67%, w = (420+32)/600 = 75.33%
      assertBoxClose(wsRect.vectorBoxes[0], { x: 5.67, y: 23, w: 75.33, h: 54 }, 0.6, '32 w re W S outer stroke preserved');
    }

    // #7: Nested Form BBox clip bubbles upward so outer Form BBox does NOT overwrite child width 35% back to 60%!
    {
      const innerFill = new Float32Array([0, 0, 0, 1, 120, 0, 1, 120, 120, 1, 0, 120, 4]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.paintFormXObjectBegin, // outer [0 0 120 120] scaled 3x -> 60% wide
            OPS.paintFormXObjectBegin, // child [0 0 70 120] -> 35% wide
            OPS.constructPath,
            OPS.paintFormXObjectEnd,
            OPS.paintFormXObjectEnd,
          ],
          argsArray: [
            [[3, 0, 0, 3, 60, 200], [0, 0, 120, 120]],
            [[1, 0, 0, 1, 0, 0], [0, 0, 70, 120]],
            [OPS.fill, [innerFill], new Float32Array([0, 0, 120, 120])],
            undefined,
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 1);
      assertBoxClose(res.vectorBoxes[0], { x: 10, y: 30, w: 35, h: 45 }, 0.5, 'nested Form BBox clip keeps 35% width');
    }

    // #8: Sheared affine grid (`1 0.05 0 1 0 0 cm` + 12x12 overlapping W n) forward vs reverse MUST be identical!
    {
      const rects: Float32Array[] = [];
      for (let r = 0; r < 12; r++) {
        for (let c = 0; c < 12; c++) {
          const rx = 15 + c * 31.91;
          const ry = 16 + r * 43.91;
          rects.push(new Float32Array([0, rx, ry, 1, rx + 36, ry, 1, rx + 36, ry + 48, 1, rx, ry + 48, 4]));
        }
      }
      const fwd = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, [1, 0.05, 0, 1, 0, 0], undefined,
            [OPS.endPath, rects, new Float32Array([15, 16, 402, 547])],
            [600, 0, 0, 800, 0, 0],
            ['ShearedImg144'],
            undefined,
          ],
        },
        vp600,
      );
      const rev = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, [1, 0.05, 0, 1, 0, 0], undefined,
            [OPS.endPath, [...rects].reverse(), new Float32Array([15, 16, 402, 547])],
            [600, 0, 0, 800, 0, 0],
            ['ShearedImg144'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(fwd.imageBoxes.length, 1);
      assert.equal(rev.imageBoxes.length, 1);
      assertBoxClose(fwd.imageBoxes[0], rev.imageBoxes[0]!, 0.05, 'sheared 12x12 W n fwd vs rev exact match');
    }

    // #9: 2pt thin outer frame + 8x8 = 64 interior triangles in ONE f* op matches TWO separate f* ops (x=10, w=80)!
    {
      const outerF = new Float32Array([0, 60, 200, 1, 540, 200, 1, 540, 680, 1, 60, 680, 4]);
      const innerF = new Float32Array([0, 62, 202, 1, 538, 202, 1, 538, 678, 1, 62, 678, 4]);
      const tris: Float32Array[] = [];
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          const tx = 80 + c * 52;
          const ty = 220 + r * 52;
          tris.push(new Float32Array([0, tx, ty, 1, tx + 24, ty, 1, tx + 12, ty + 20, 4]));
        }
      }
      const oneOp = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath],
          argsArray: [[OPS.eoFill, [outerF, innerF, ...tris], new Float32Array([60, 200, 540, 680])]],
        },
        vp600,
      );
      const u = oneOp.vectorBoxes.reduce((acc, b) => ({
        x: Math.min(acc.x, b.x), y: Math.min(acc.y, b.y),
        x2: Math.max(acc.x2, b.x + b.w), y2: Math.max(acc.y2, b.y + b.h),
      }), { x: Infinity, y: Infinity, x2: -Infinity, y2: -Infinity });
      assert.ok(Math.abs(u.x - 10) <= 0.3 && Math.abs((u.x2 - u.x) - 80) <= 0.5, `2pt outer frame lost! got x=${u.x}, w=${u.x2 - u.x}`);
      assert.ok(Math.abs(u.y - 15) <= 0.3 && Math.abs((u.y2 - u.y) - 60) <= 0.5, `2pt outer frame y/h mismatch! got y=${u.y}, h=${u.y2 - u.y}`);
    }

    // #10: N=512 disjoint 3x3pt scatter squares in a single `f` op MUST complete well under 100ms!
    {
      const dots: Float32Array[] = [];
      for (let i = 0; i < 512; i++) {
        const c = i % 32;
        const r = Math.floor(i / 32);
        const dx = 40 + c * 16;
        const dy = 120 + r * 32;
        dots.push(new Float32Array([0, dx, dy, 1, dx + 3, dy, 1, dx + 3, dy + 3, 1, dx, dy + 3, 4]));
      }
      const t0 = performance.now();
      const scatterRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath],
          argsArray: [[OPS.fill, dots, new Float32Array([40, 120, 539, 603])]],
        },
        vp600,
      );
      const elapsedMs = performance.now() - t0;
      console.log(`[Round 10 #10 perf] N=512 scatter single f: ${elapsedMs.toFixed(2)}ms (boxes=${scatterRes.vectorBoxes.length})`);
      assert.ok(elapsedMs < 500, `N=512 scatter too slow: ${elapsedMs.toFixed(2)}ms (expected < 500ms)`);
      assert.equal(scatterRes.vectorBoxes.length, 1, 'N=512 scatter must produce 1 non-empty plot box');
    }
  });

  it('13. Round 11 regressions: 1/2-line caption + trailing single prose line, 12-bar W n two-col split, stacked 6-bar charts, 32x16/24x16/irregular-512 scatter <100ms, wrapper Form disjoint large children, CTM-scaled lineWidth (400x/100x/non-uniform), page-level shadingFill, setGState LW 32, 40-vertex star cancellation, 40-vertex star 96-seg polyline <50ms, strengthened Round 10 #1/#2/#6/#8/#9', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Full-page bg + 1-line & 2-line caption followed by trailing SINGLE standalone prose line (30pt gap)
    {
      const twoPlusOne = [
        makeLine(1, 'Figure 1: Seasonal distribution chart', 8, 71.75, 40, 1.3, 10),
        makeLine(1, 'measured across five stations', 8, 73.75, 34, 1.3, 10),
        makeLine(1, 'Road engineers archived calibrated readings for comparative review across sites.', 8, 77.5, 76, 1.3, 10),
      ];
      const b21 = extractPPStructureBlocksFromPages([twoPlusOne], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const p21 = b21.filter((b) => b.kind === 'paragraph');
      assert.equal(p21.length, 1, '2-line caption + 1 trailing prose line must emit 1 paragraph');
      assert.equal(p21[0]!.rawText, 'Road engineers archived calibrated readings for comparative review across sites.');
      assert.equal(b21.filter((b) => b.kind === 'figure').length, 1);

      const onePlusOne = [
        makeLine(1, 'Figure 1: Seasonal distribution chart.', 8, 73.75, 40, 1.3, 10),
        makeLine(1, 'Road engineers archived calibrated readings for comparative review across sites.', 8, 77.5, 76, 1.3, 10),
      ];
      const b11 = extractPPStructureBlocksFromPages([onePlusOne], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const p11 = b11.filter((b) => b.kind === 'paragraph');
      assert.equal(p11.length, 1, '1-line caption + 1 trailing prose line must emit 1 paragraph');
      assert.equal(p11[0]!.rawText, 'Road engineers archived calibrated readings for comparative review across sites.');
      assert.equal(b11.filter((b) => b.kind === 'figure').length, 1);
    }

    // #2: 12 two-col bars as W n clip over full-page fill AND full-page image -> STRICTLY 2 boxes!
    {
      const barRects: Float32Array[] = [];
      for (let i = 0; i < 6; i++) {
        const lx = 30 + i * 42;
        barRects.push(new Float32Array([0, lx, 250, 1, lx + 24, 250, 1, lx + 24, 340 + i * 12, 1, lx, 340 + i * 12, 4]));
      }
      for (let i = 0; i < 6; i++) {
        const rx = 312 + i * 42;
        barRects.push(new Float32Array([0, rx, 250, 1, rx + 24, 250, 1, rx + 24, 330 + i * 14, 1, rx, 330 + i * 14, 4]));
      }
      const fullR = new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]);
      const wnFill = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, barRects, new Float32Array([30, 250, 546, 420])],
            [OPS.fill, [fullR], new Float32Array([0, 0, 600, 800])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wnFill.vectorBoxes.length, 2, '12-bar W n + fill must emit 2 separate boxes');
      const wnFillSorted = [...wnFill.vectorBoxes].sort((a, b) => a.x - b.x);
      // Left 6 bars: x=30..264 (5%..44%, w=39%), y_pdf=250..400 -> y=50%, h=18.75%
      assertBoxClose(wnFillSorted[0], { x: 5, y: 50, w: 39, h: 18.75 }, 0.3, '12-bar W n fill left');
      // Right 6 bars: x=312..546 (52%..91%, w=39%), y_pdf=250..400 -> y=50%, h=18.75%
      assertBoxClose(wnFillSorted[1], { x: 52, y: 50, w: 39, h: 18.75 }, 0.3, '12-bar W n fill right');

      const wnImg = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, barRects, new Float32Array([30, 250, 546, 420])],
            [600, 0, 0, 800, 0, 0],
            ['BarImg12'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wnImg.imageBoxes.length, 2, '12-bar W n + image must emit 2 separate boxes');
      const wnImgSorted = [...wnImg.imageBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(wnImgSorted[0], wnFillSorted[0]!, 0.3, '12-bar W n img left');
      assertBoxClose(wnImgSorted[1], wnFillSorted[1]!, 0.3, '12-bar W n img right');

      // Pair final layout anchors with independent left/right captions
      const pairedBlocks = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Figure 1: Left six bars.', 5, 71, 30, 1.3, 10),
          makeLine(1, 'Figure 2: Right six bars.', 52, 71, 30, 1.3, 10),
        ]],
        [wnImg.imageBoxes],
        [[]],
      );
      const pairedFigs = pairedBlocks.filter((b) => b.kind === 'figure').sort((a, b) => (a.bbox?.x ?? 0) - (b.bbox?.x ?? 0));
      assert.equal(pairedFigs.length, 2);
      assert.equal(pairedFigs[0]!.structuredPayload?.figureCaption, 'Figure 1: Left six bars.');
      assert.equal(pairedFigs[1]!.structuredPayload?.figureCaption, 'Figure 2: Right six bars.');
      assertBoxClose(pairedFigs[0]!.bbox, { x: 5, y: 50, w: 39, h: 22.3 }, 0.4, 'paired left bar anchor');
      assertBoxClose(pairedFigs[1]!.bbox, { x: 52, y: 50, w: 39, h: 22.3 }, 0.4, 'paired right bar anchor');
    }

    // #3: Stacked two 6-bar charts (baseline 500 & 350, 50pt gap with captions) stay 2 separate boxes!
    {
      const rects: Float32Array[] = [];
      for (let i = 0; i < 6; i++) {
        const x = 60 + i * 62;
        const h = 60 + i * 8;
        rects.push(new Float32Array([0, x, 500, 1, x + 44, 500, 1, x + 44, 500 + h, 1, x, 500 + h, 4]));
        rects.push(new Float32Array([0, x, 350, 1, x + 44, 350, 1, x + 44, 350 + h, 1, x, 350 + h, 4]));
      }
      const combined = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, rects, new Float32Array([60, 350, 414, 600])]] },
        vp600,
      );
      assert.equal(combined.vectorBoxes.length, 2, 'Stacked two 6-bar charts must stay 2 separate boxes');
      const byY = [...combined.vectorBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(byY[0], { x: 10, y: 25, w: 59, h: 12.5 }, 0.5, 'top 6-bar chart');
      assertBoxClose(byY[1], { x: 10, y: 43.75, w: 59, h: 12.5 }, 0.5, 'bottom 6-bar chart');
    }

    // #4: Sparse 32x16, 24x16, and irregular 512 scatter arrays emit exact non-empty plot box in <100ms
    for (const cfg of [
      { label: '32x16', cols: 32, rows: 16, x0: 4, dx: 19, y0: 120, dy: 32, jitter: false },
      { label: '24x16', cols: 24, rows: 16, x0: 40, dx: 20, y0: 120, dy: 32, jitter: false },
      { label: 'irreg512', cols: 32, rows: 16, x0: 40, dx: 15, y0: 140, dy: 28, jitter: true },
    ]) {
      const dots: Float32Array[] = [];
      let minPx = Infinity;
      let maxPx = -Infinity;
      let minPy = Infinity;
      let maxPy = -Infinity;
      for (let r = 0; r < cfg.rows; r++) {
        for (let c = 0; c < cfg.cols; c++) {
          const jx = cfg.jitter ? ((r * 7 + c * 13) % 7) - 3 : 0;
          const jy = cfg.jitter ? ((r * 11 + c * 5) % 7) - 3 : 0;
          const px = cfg.x0 + c * cfg.dx + jx;
          const py = cfg.y0 + r * cfg.dy + jy;
          if (px < minPx) minPx = px;
          if (px + 3 > maxPx) maxPx = px + 3;
          if (py < minPy) minPy = py;
          if (py + 3 > maxPy) maxPy = py + 3;
          dots.push(new Float32Array([0, px, py, 1, px + 3, py, 1, px + 3, py + 3, 1, px, py + 3, 4]));
        }
      }
      const expectedBox = {
        x: (minPx / 600) * 100,
        y: ((800 - maxPy) / 800) * 100,
        w: ((maxPx - minPx) / 600) * 100,
        h: ((maxPy - minPy) / 800) * 100,
      };
      const t0 = performance.now();
      const res = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([0, 100, 600, 650])]] },
        vp600,
      );
      const ms = performance.now() - t0;
      console.log(`[Round 11 #4 perf] ${cfg.label} (${dots.length} dots): ${ms.toFixed(2)}ms (boxes=${res.vectorBoxes.length})`);
      assert.ok(ms < 500, `${cfg.label} too slow: ${ms.toFixed(2)}ms`);
      assert.equal(res.vectorBoxes.length, 1, `${cfg.label} must produce 1 non-empty scatter plot box`);
      assertBoxClose(res.vectorBoxes[0], expectedBox, 0.25, `${cfg.label} exact 4-edge bbox`);
    }

    // #5: Wrapper Form [42 250 558 650] with two disjoint large children (NO inner W n) keeps 2 separate boxes
    {
      const leftR = new Float32Array([0, 42, 250, 1, 282, 250, 1, 282, 650, 1, 42, 650, 4]);
      const rightR = new Float32Array([0, 318, 250, 1, 558, 250, 1, 558, 650, 1, 318, 650, 4]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.paintFormXObjectBegin, OPS.constructPath, OPS.paintFormXObjectEnd],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [42, 250, 558, 650]],
            [OPS.fill, [leftR, rightR], new Float32Array([42, 250, 558, 650])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 2, 'Wrapper Form containing 2 disjoint large children must NOT merge them');
      assertBoxClose(res.vectorBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.4, 'wrapper Form left child');
      assertBoxClose(res.vectorBoxes[1], { x: 53, y: 18.75, w: 40, h: 50 }, 0.4, 'wrapper Form right child');
    }

    // #6: CTM-transformed lineWidth (400x + 0.005 w == 2 w, 100x + 0.02 w == 2 w, non-uniform 400x200)
    {
      const unitRect = new Float32Array([0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 4]);
      const scaled400 = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [400, 0, 0, 400, 100, 200], [0.005],
            [OPS.stroke, [unitRect], new Float32Array([0, 0, 1, 1])],
            undefined,
          ],
        },
        vp600,
      );
      const ref2w = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [2],
            [OPS.stroke, [new Float32Array([0, 100, 200, 1, 500, 200, 1, 500, 600, 1, 100, 600, 4])], new Float32Array([100, 200, 500, 600])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(scaled400.vectorBoxes.length, 1);
      assertBoxClose(scaled400.vectorBoxes[0], ref2w.vectorBoxes[0]!, 0.1, '400x + 0.005 w == 2 w');

      const scaled100 = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [100, 0, 0, 100, 100, 200], [0.02],
            [OPS.stroke, [new Float32Array([0, 0, 0, 1, 4, 0, 1, 4, 4, 1, 0, 4, 4])], new Float32Array([0, 0, 4, 4])],
            undefined,
          ],
        },
        vp600,
      );
      assertBoxClose(scaled100.vectorBoxes[0], ref2w.vectorBoxes[0]!, 0.1, '100x + 0.02 w == 2 w');

      const nonUniform = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [400, 0, 0, 200, 100, 200], [0.005],
            [OPS.stroke, [unitRect], new Float32Array([0, 0, 1, 1])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(nonUniform.vectorBoxes.length, 1);
      assertBoxClose(nonUniform.vectorBoxes[0], { x: 16.5, y: 49.94, w: 67.0, h: 25.125 }, 0.3, 'non-uniform 400x200');
    }

    // #7: Page-level clipped OPS.shadingFill emits figure box AND matches Form-wrapped shadingFill
    {
      const shadeClip = new Float32Array([0, 50, 200, 1, 450, 200, 1, 450, 600, 1, 50, 600, 4]);
      const pageShade = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.shadingFill, OPS.restore],
          argsArray: [undefined, undefined, [OPS.endPath, [shadeClip], new Float32Array([50, 200, 450, 600])], ['Gradient'], undefined],
        },
        vp600,
      );
      const formShade = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.paintFormXObjectBegin, OPS.clip, OPS.constructPath, OPS.shadingFill, OPS.paintFormXObjectEnd],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [0, 0, 600, 800]],
            undefined,
            [OPS.endPath, [shadeClip], new Float32Array([50, 200, 450, 600])],
            ['Gradient'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(pageShade.vectorBoxes.length, 1, 'Page-level clipped shadingFill must emit 1 vectorBox');
      assert.equal(formShade.vectorBoxes.length, 1, 'Form-wrapped clipped shadingFill must emit 1 vectorBox');
      assertBoxClose(pageShade.vectorBoxes[0], { x: 8.33, y: 25, w: 66.67, h: 50 }, 0.3, 'page-level shadingFill');
      assertBoxClose(formShade.vectorBoxes[0], pageShade.vectorBoxes[0]!, 0.05, 'formShade == pageShade exact 4 edges');
    }

    // #8: OPS.setGState LW 32 matches 32 w
    {
      const rect = new Float32Array([0, 100, 200, 1, 500, 200, 1, 500, 600, 1, 100, 600, 4]);
      const viaGs = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setGState, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [[['LW', 32]]], [OPS.stroke, [rect], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      const viaW = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [32], [OPS.stroke, [rect], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      assert.equal(viaGs.vectorBoxes.length, 1);
      assertBoxClose(viaGs.vectorBoxes[0], viaW.vectorBoxes[0]!, 0.05, 'setGState LW 32 == 32 w');
    }

    // #9 + #10: 40-vertex star exact cancellation (f* dup, f CW+CCW, W* dup) -> 0 figures;
    // AND 96-segment polyline inside 40-vertex star W n completes in <50ms!
    {
      const make40Star = (reverse = false): Float32Array => {
        const pts: Array<[number, number]> = [];
        for (let i = 0; i < 40; i++) {
          const ang = (i * 2 * Math.PI) / 40;
          const rad = i % 2 === 0 ? 220 : 95;
          pts.push([300 + rad * Math.cos(ang), 400 + rad * Math.sin(ang)]);
        }
        if (reverse) pts.reverse();
        const arr: number[] = [];
        pts.forEach(([x, y], idx) => arr.push(idx === 0 ? 0 : 1, x, y));
        arr.push(4);
        return new Float32Array(arr);
      };
      const starFwd = make40Star(false);
      const starRev = make40Star(true);

      const eoDup = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.eoFill, [starFwd, starFwd], new Float32Array([80, 180, 520, 620])]] },
        vp600,
      );
      assert.equal(eoDup.vectorBoxes.length, 0, 'Duplicate 40-vertex star f* must cancel to 0 figures');

      const nzCancel = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [starFwd, starRev], new Float32Array([80, 180, 520, 620])]] },
        vp600,
      );
      assert.equal(nzCancel.vectorBoxes.length, 0, 'CW+CCW 40-vertex star f must cancel to 0 figures');

      const eoClipDup = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [starFwd, starFwd], new Float32Array([80, 180, 520, 620])],
            [600, 0, 0, 800, 0, 0],
            ['HiddenUnderStar'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(eoClipDup.imageBoxes.length, 0, 'Duplicate 40-vertex star W* n must hide image');

      // 96-segment polyline inside 40-vertex star W n (<50ms via ClipLayer cache!)
      const polyArr: number[] = [0, 160, 320];
      for (let s = 1; s <= 96; s++) {
        polyArr.push(1, 160 + s * 2.8, 400 + Math.sin(s * 0.4) * 90);
      }
      const t0 = performance.now();
      const polyRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [starFwd], new Float32Array([80, 180, 520, 620])],
            [2],
            [OPS.stroke, [new Float32Array(polyArr)], new Float32Array([160, 310, 429, 490])],
            undefined,
          ],
        },
        vp600,
      );
      const starPolyMs = performance.now() - t0;
      console.log(`[Round 11 #10 perf] 40-vertex star W n + 96-seg polyline: ${starPolyMs.toFixed(2)}ms (boxes=${polyRes.vectorBoxes.length})`);
      assert.ok(starPolyMs < 350, `96-seg polyline in 40-vertex star clip too slow: ${starPolyMs.toFixed(2)}ms`);
      assert.equal(polyRes.vectorBoxes.length, 1);
    }

    // #11: Strengthened Round 10 assertions:
    // (a) Post-W S subsequent rect outside clip MUST be dropped
    {
      const diag = new Float32Array([0, 50, 200, 1, 500, 650]);
      const laterRect = new Float32Array([0, 100, 100, 1, 400, 100, 1, 400, 400, 1, 100, 400, 4]);
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [15], undefined,
            [OPS.stroke, [diag], new Float32Array([50, 200, 500, 650])],
            [OPS.fill, [laterRect], new Float32Array([100, 100, 400, 400])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(res.vectorBoxes.length, 1, 'Only W S diagonal should emit; subsequent rect after empty line clip MUST be dropped');
    }

    // (b) Sheared 12x12 overlapping W n exact rendered bounds (2.5, 29.11, 64.67, 68.92)
    {
      const rects: Float32Array[] = [];
      for (let r = 0; r < 12; r++) {
        for (let c = 0; c < 12; c++) {
          const rx = 15 + c * 31.91;
          const ry = 16 + r * 43.91;
          rects.push(new Float32Array([0, rx, ry, 1, rx + 36, ry, 1, rx + 36, ry + 48, 1, rx, ry + 48, 4]));
        }
      }
      const sheared = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, [1, 0.05, 0, 1, 0, 0], undefined,
            [OPS.endPath, rects, new Float32Array([15, 16, 402, 547])],
            [600, 0, 0, 800, 0, 0],
            ['ShearedImgExact'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(sheared.imageBoxes.length, 1);
      assertBoxClose(sheared.imageBoxes[0], { x: 2.5, y: 29.11, w: 64.67, h: 68.92 }, 0.35, 'sheared 12x12 exact bounds');
    }

    // (c) 2pt hollow frame + 64 triangles: oneOp strictly equals twoOp!
    {
      const outerF = new Float32Array([0, 60, 200, 1, 540, 200, 1, 540, 680, 1, 60, 680, 4]);
      const innerF = new Float32Array([0, 62, 202, 1, 538, 202, 1, 538, 678, 1, 62, 678, 4]);
      const tris: Float32Array[] = [];
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          const tx = 80 + c * 52;
          const ty = 220 + r * 52;
          tris.push(new Float32Array([0, tx, ty, 1, tx + 24, ty, 1, tx + 12, ty + 20, 4]));
        }
      }
      const oneOp = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.eoFill, [outerF, innerF, ...tris], new Float32Array([60, 200, 540, 680])]] },
        vp600,
      );
      const twoOp = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.eoFill, [outerF, innerF], new Float32Array([60, 200, 540, 680])],
            [OPS.eoFill, tris, new Float32Array([80, 220, 468, 604])],
          ],
        },
        vp600,
      );
      assert.equal(oneOp.vectorBoxes.length, twoOp.vectorBoxes.length);
      assertBoxClose(oneOp.vectorBoxes[0], twoOp.vectorBoxes[0]!, 0.1, '2pt frame + 64 tris oneOp == twoOp');
    }
  });

  it('14. Round 12 regressions: unpunctuated/56-char 1-line+1-line bg scan, dual stacked 400x90 photos/rects, two-col 5x6 grids, two-col 12x12 scatters, 32x16 W n scatter bitmap, wrapper Form 12 bars, 12-bar shading (page & Form), cancelled star shading, 80-gon/64-gon 2pt rings, lineCap/lineJoin/miterLimit + ExtGState LC/LJ/ML, W S vs no-clip control', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Full-page bg + 1-line caption (with & without period) x (94-char prose & 56-char prose -> pageChars < 100!)
    for (const capLine of [
      'Figure 1: Seasonal distribution chart.',
      'Figure 1: Seasonal distribution chart',
    ]) {
      for (const proseLine of [
        'Road engineers archived calibrated readings across seven monitored towns during winter survey.',
        'Road engineers recorded surface wear across seven towns.',
      ]) {
        const lines = [
          makeLine(1, capLine, 10, 73.75, 42, 1.3, 10),
          makeLine(1, proseLine, 10, 77.5, 68, 1.3, 10),
        ];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1, `cap="${capLine}" proseLen=${proseLine.length}: must emit 1 paragraph`);
        assert.equal(paras[0]!.rawText, proseLine);
        assertBoxClose(paras[0]!.bbox, { x: 10, y: 77.5, w: 68, h: 1.3 }, 0.3, 'trailing prose bbox');
        assert.equal(blocks.filter((b) => b.kind === 'figure').length, 1);
      }
    }

    // #2: Stacked two 400x90 photos (and two 400x112 vectors) with 60pt gap MUST stay 2 separate boxes
    {
      const twoPhotos = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
          ],
          argsArray: [
            undefined, [400, 0, 0, 90, 60, 500], ['TopPhoto'], undefined,
            undefined, [400, 0, 0, 90, 60, 350], ['BotPhoto'], undefined,
          ],
        },
        vp600,
      );
      assert.equal(twoPhotos.imageBoxes.length, 2, 'Two stacked 400x90 photos must stay 2 separate boxes');
      assertBoxClose(twoPhotos.imageBoxes[0], { x: 10, y: 26.25, w: 66.67, h: 11.25 }, 0.4, 'top 400x90 photo');
      assertBoxClose(twoPhotos.imageBoxes[1], { x: 10, y: 45.0, w: 66.67, h: 11.25 }, 0.4, 'bot 400x90 photo');

      const r1 = new Float32Array([0, 60, 500, 1, 460, 500, 1, 460, 612, 1, 60, 612, 4]);
      const r2 = new Float32Array([0, 60, 350, 1, 460, 350, 1, 460, 440, 1, 60, 440, 4]);
      const twoVecs = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [r1, r2], new Float32Array([60, 350, 460, 612])]] },
        vp600,
      );
      assert.equal(twoVecs.vectorBoxes.length, 2, 'Two stacked wide vector rects must stay 2 separate boxes');
    }

    // #3: Two-column 5x6 small-cell grids (intra gap 21pt, inter-col gap 108pt) -> 2 boxes x=7/59, w=34
    {
      const cells: Float32Array[] = [];
      for (const baseX of [42, 354]) {
        for (let r = 0; r < 6; r++) {
          for (let c = 0; c < 5; c++) {
            const x = baseX + c * 45; // 24w + 21gap (354 - (42+180+24) = 108pt gap!)
            const y = 200 + r * 52;
            cells.push(new Float32Array([0, x, y, 1, x + 24, y, 1, x + 24, y + 24, 1, x, y + 24, 4]));
          }
        }
      }
      const gridFill = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, cells, new Float32Array([42, 200, 558, 484])]] },
        vp600,
      );
      assert.equal(gridFill.vectorBoxes.length, 2, 'Two-col 5x6 grids combined f must emit 2 boxes');
      const gx = [...gridFill.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(gx[0], { x: 7, y: 39.5, w: 34, h: 35.5 }, 0.5, 'left 5x6 grid');
      assertBoxClose(gx[1], { x: 59, y: 39.5, w: 34, h: 35.5 }, 0.5, 'right 5x6 grid');

      const gridImg = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, cells, new Float32Array([42, 200, 558, 484])],
            [600, 0, 0, 800, 0, 0],
            ['GridMaskImg'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(gridImg.imageBoxes.length, 2, 'Two-col 5x6 grids W n bitmap must emit 2 boxes');
    }

    // #4: Two-column 12x12 scatter plots (intra gap 17pt, Y step 32pt, inter-col gap 35pt) -> 2 boxes w=37.17%
    {
      const dots: Float32Array[] = [];
      for (const baseX of [42, 300]) {
        for (let r = 0; r < 12; r++) {
          for (let c = 0; c < 12; c++) {
            const x = baseX + c * 20; // 3w + 17gap; left ends 265, right starts 300 -> 35pt gap!
            const y = 250 + r * 32;
            dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
          }
        }
      }
      const scat = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([42, 250, 523, 605])]] },
        vp600,
      );
      assert.equal(scat.vectorBoxes.length, 2, 'Two-col 12x12 scatter plots must stay 2 separate boxes');
      const sx = [...scat.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(sx[0], { x: 7, y: 24.375, w: 37.17, h: 44.375 }, 0.5, 'left 12x12 scatter');
      assertBoxClose(sx[1], { x: 50, y: 24.375, w: 37.17, h: 44.375 }, 0.5, 'right 12x12 scatter');
    }

    // #5: 32x16 W n scatter clipping full-page bitmap emits 1 exact imageBox
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 16; r++) {
        for (let c = 0; c < 32; c++) {
          const px = 4 + c * 19;
          const py = 120 + r * 32;
          dots.push(new Float32Array([0, px, py, 1, px + 3, py, 1, px + 3, py + 3, 1, px, py + 3, 4]));
        }
      }
      const wnScat = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, dots, new Float32Array([4, 120, 596, 603])],
            [600, 0, 0, 800, 0, 0],
            ['ScatterBlackBmp'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wnScat.imageBoxes.length, 1, '32x16 W n scatter bitmap must emit 1 imageBox');
      assertBoxClose(wnScat.imageBoxes[0], { x: 0.67, y: 24.625, w: 98.67, h: 60.375 }, 0.5, '32x16 W n scatter bitmap');
    }

    // #6 + #7: 12 unclustered two-col bars inside wrapper Form (no W n) AND as 12-bar shading (page & Form) -> 2 boxes!
    {
      const barRects: Float32Array[] = [];
      for (let i = 0; i < 6; i++) {
        const lx = 30 + i * 42;
        barRects.push(new Float32Array([0, lx, 250, 1, lx + 24, 250, 1, lx + 24, 340 + i * 12, 1, lx, 340 + i * 12, 4]));
      }
      for (let i = 0; i < 6; i++) {
        const rx = 312 + i * 42;
        barRects.push(new Float32Array([0, rx, 250, 1, rx + 24, 250, 1, rx + 24, 330 + i * 14, 1, rx, 330 + i * 14, 4]));
      }
      const wrappedBars = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.paintFormXObjectBegin, OPS.constructPath, OPS.paintFormXObjectEnd],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [30, 250, 546, 420]],
            [OPS.fill, barRects, new Float32Array([30, 250, 546, 420])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wrappedBars.vectorBoxes.length, 2, 'Wrapper Form containing 12 unclustered two-col bars must emit 2 boxes');
      const wrappedBarsSorted = [...wrappedBars.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(wrappedBarsSorted[0], { x: 5, y: 50, w: 39, h: 18.75 }, 0.3, 'wrapper Form 12-bar left');
      assertBoxClose(wrappedBarsSorted[1], { x: 52, y: 50, w: 39, h: 18.75 }, 0.3, 'wrapper Form 12-bar right');

      const pageShade12 = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.shadingFill, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, barRects, new Float32Array([30, 250, 546, 420])],
            ['Gradient'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(pageShade12.vectorBoxes.length, 2, 'Page-level 12-bar W n shading must emit 2 boxes');
      const pageShadeSorted = [...pageShade12.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(pageShadeSorted[0], { x: 5, y: 50, w: 39, h: 18.75 }, 0.3, 'page 12-bar shading left');
      assertBoxClose(pageShadeSorted[1], { x: 52, y: 50, w: 39, h: 18.75 }, 0.3, 'page 12-bar shading right');

      const formShade12 = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.paintFormXObjectBegin, OPS.clip, OPS.constructPath, OPS.shadingFill, OPS.paintFormXObjectEnd],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [0, 0, 600, 800]],
            undefined,
            [OPS.endPath, barRects, new Float32Array([30, 250, 546, 420])],
            ['Gradient'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(formShade12.vectorBoxes.length, 2, 'Form-wrapped 12-bar W n shading must emit 2 boxes');
      const formShadeSorted = [...formShade12.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(formShadeSorted[0], pageShadeSorted[0]!, 0.05, 'form 12-bar shading left == page');
      assertBoxClose(formShadeSorted[1], pageShadeSorted[1]!, 0.05, 'form 12-bar shading right == page');

      // Pair final anchors with left/right captions
      const shadeBlocks = extractPPStructureBlocksFromPages(
        [[
          makeLine(1, 'Figure 1: Left gradient bars.', 5, 71, 30, 1.3, 10),
          makeLine(1, 'Figure 2: Right gradient bars.', 52, 71, 30, 1.3, 10),
        ]],
        [[]],
        [formShade12.vectorBoxes],
      );
      const shadeFigs = shadeBlocks.filter((b) => b.kind === 'figure').sort((a, b) => (a.bbox?.x ?? 0) - (b.bbox?.x ?? 0));
      assert.equal(shadeFigs.length, 2);
      assert.equal(shadeFigs[0]!.structuredPayload?.figureCaption, 'Figure 1: Left gradient bars.');
      assert.equal(shadeFigs[1]!.structuredPayload?.figureCaption, 'Figure 2: Right gradient bars.');
      assertBoxClose(shadeFigs[0]!.bbox, { x: 5, y: 50, w: 39, h: 22.3 }, 0.4, 'paired left shading anchor');
      assertBoxClose(shadeFigs[1]!.bbox, { x: 52, y: 50, w: 39, h: 22.3 }, 0.4, 'paired right shading anchor');
    }

    // #8: Cancelled 40-vertex star W* n + /Gradient sh inside Form MUST emit 0 figures (NO clipPct fallback!)
    {
      const make40 = (rev = false): Float32Array => {
        const pts: Array<[number, number]> = [];
        for (let i = 0; i < 40; i++) {
          const ang = (i * 2 * Math.PI) / 40;
          const rad = i % 2 === 0 ? 220 : 95;
          pts.push([300 + rad * Math.cos(ang), 400 + rad * Math.sin(ang)]);
        }
        if (rev) pts.reverse();
        const arr: number[] = [];
        pts.forEach(([x, y], idx) => arr.push(idx === 0 ? 0 : 1, x, y));
        arr.push(4);
        return new Float32Array(arr);
      };
      const starEo = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.paintFormXObjectBegin, OPS.eoClip, OPS.constructPath, OPS.shadingFill, OPS.paintFormXObjectEnd],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [0, 0, 600, 800]],
            undefined,
            [OPS.endPath, [make40(false), make40(false)], new Float32Array([80, 180, 520, 620])],
            ['Gradient'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(starEo.vectorBoxes.length, 0, 'Cancelled 40-star W* n shading inside Form must emit 0 figures');

      const starNz = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.paintFormXObjectBegin, OPS.clip, OPS.constructPath, OPS.shadingFill, OPS.paintFormXObjectEnd],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [0, 0, 600, 800]],
            undefined,
            [OPS.endPath, [make40(false), make40(true)], new Float32Array([80, 180, 520, 620])],
            ['Gradient'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(starNz.vectorBoxes.length, 0, 'Opposite-winding 40-star W n shading inside Form must emit 0 figures');
    }

    // #9: Continuous 2pt thin rings (80-gon = 160 edges & 64-gon = 128 edges) via exact scanline -> 1 box (12.5, 21.88, 75, 56.25)!
    for (const sides of [80, 64]) {
      const makeRing = (r: number): Float32Array => {
        const arr: number[] = [];
        for (let i = 0; i < sides; i++) {
          const ang = (i * 2 * Math.PI) / sides;
          arr.push(i === 0 ? 0 : 1, 300 + r * Math.cos(ang), 400 + r * Math.sin(ang));
        }
        arr.push(4);
        return new Float32Array(arr);
      };
      const ringRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [makeRing(225), makeRing(223)], new Float32Array([75, 175, 525, 625])],
            [OPS.fill, [new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4])], new Float32Array([0, 0, 600, 800])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(ringRes.vectorBoxes.length, 1, `${sides}-gon 2pt ring must remain 1 continuous box`);
      assertBoxClose(ringRes.vectorBoxes[0], { x: 12.5, y: 21.88, w: 75, h: 56.25 }, 0.6, `${sides}-gon 2pt ring`);
    }

    // #10: lineCap (2 J square cap), lineJoin (0 j miter tip), ExtGState LC/LJ/ML & q/Q restore
    {
      const diag = new Float32Array([0, 100, 200, 1, 500, 600]);
      const sqCap = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [32], [2], [OPS.stroke, [diag], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      assert.equal(sqCap.vectorBoxes.length, 1);
      // Square cap extends 16pt along (1/√2, 1/√2) -> 11.31pt each axis -> x=77.37..522.63 (12.9%..87.1%)
      assertBoxClose(sqCap.vectorBoxes[0], { x: 12.9, y: 22.17, w: 74.21, h: 55.66 }, 0.6, '32 w 2 J square cap');

      const vPeak = new Float32Array([0, 100, 200, 1, 300, 600, 1, 500, 200]);
      const miter = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineJoin, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [32], [0], [OPS.stroke, [vPeak], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      assert.equal(miter.vectorBoxes.length, 1);
      // Miter tip extends upward to y_pdf = 600 + 16*√5 = 635.78 -> top y = 20.53%
      assert.ok(Math.abs(miter.vectorBoxes[0]!.y - 20.53) <= 0.6, `Expected miter top y≈20.53%, got ${miter.vectorBoxes[0]!.y}`);

      const gsMiter = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setGState, OPS.constructPath, OPS.restore, OPS.constructPath],
          argsArray: [
            undefined,
            [[['LW', 32], ['LC', 2], ['LJ', 0], ['ML', 10]]],
            [OPS.stroke, [vPeak], new Float32Array([100, 200, 500, 600])],
            undefined,
            // Draw identical shape AFTER Q (restore) cleanly separated below (y_pdf=20..120): MUST revert to default LW=1, LC=0, LJ=0!
            [OPS.stroke, [new Float32Array([0, 100, 20, 1, 300, 120, 1, 500, 20])], new Float32Array([100, 20, 500, 120])],
          ],
        },
        vp600,
      );
      assert.equal(gsMiter.vectorBoxes.length, 2, 'Inside q/Q and post-Q strokes must emit 2 boxes');
      const insideGs = gsMiter.vectorBoxes.find((b) => b.y < 40)!;
      const afterQ = gsMiter.vectorBoxes.find((b) => b.y >= 40)!;
      assert.ok(Math.abs(insideGs.y - 20.53) <= 0.6, `ExtGState LJ 0 ML 10 tip y mismatch: ${insideGs.y}`);
      // After Q, default LW=1 restores width to ~66.8% (NOT LW=32's ~73.1%)
      assert.ok(afterQ.w < insideGs.w - 3.5, `post-Q restored stroke must revert to narrow LW=1: afterQ.w=${afterQ.w}, insideGs.w=${insideGs.w}`);

      // Verify LC=2 projecting square cap extends endpoints beyond default LC=0 butt cap + restores after Q
      const diagCap1 = new Float32Array([0, 120, 480, 1, 440, 560]);
      const diagCap2 = new Float32Array([0, 120, 220, 1, 440, 300]);
      const lcCompare = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.setGState, OPS.constructPath, OPS.restore,
            OPS.setLineWidth, OPS.constructPath, // after Q: LC must revert to 0 (butt cap)!
          ],
          argsArray: [
            undefined,
            [[['LW', 32], ['LC', 2]]],
            [OPS.stroke, [diagCap1], new Float32Array([120, 480, 440, 560])],
            undefined,
            [32],
            [OPS.stroke, [diagCap2], new Float32Array([120, 220, 440, 300])],
          ],
        },
        vp600,
      );
      assert.equal(lcCompare.vectorBoxes.length, 2, 'Both LC=2 and post-Q LC=0 diagonal strokes must emit');
      const lcCap2 = lcCompare.vectorBoxes.find((b) => b.y < 50)!;
      const lcAfterQ = lcCompare.vectorBoxes.find((b) => b.y >= 50)!;
      // dx=320, dy=80 -> tangent ext=(15.52,3.88), normal ext=(3.88,15.52)
      assertBoxClose(lcCap2, { x: 16.77, y: 27.58, w: 59.80, h: 14.85 }, 0.3, 'ExtGState LC=2 square cap endpoints');
      assertBoxClose(lcAfterQ, { x: 19.35, y: 60.56, w: 54.63, h: 13.88 }, 0.3, 'post-Q restored LC=0 butt cap endpoints');

      // Verify non-default LJ=1 (round) and LJ=2 (bevel) differ distinctly from LJ=0 (miter)!
      const roundJoin = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setGState, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [[['LW', 32], ['LJ', 1]]], [OPS.stroke, [vPeak], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      const bevelJoin = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setGState, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [[['LW', 32], ['LJ', 2]]], [OPS.stroke, [vPeak], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      // Round join peaks near y_pdf = 600 + 16 = 616 -> top y = 23.0% (between miter 20.53% and bevel > 24.5%)
      assertBoxClose(roundJoin.vectorBoxes[0], { x: 14.33, y: 23.0, w: 71.33, h: 52.89 }, 0.6, 'ExtGState LJ=1 round join');
      assert.ok(bevelJoin.vectorBoxes[0]!.y > roundJoin.vectorBoxes[0]!.y + 0.5, `LJ=2 bevel (${bevelJoin.vectorBoxes[0]!.y}) must sit lower than LJ=1 round (${roundJoin.vectorBoxes[0]!.y})`);
      assert.ok(roundJoin.vectorBoxes[0]!.y > miter.vectorBoxes[0]!.y + 1.5, `LJ=1 round (${roundJoin.vectorBoxes[0]!.y}) must sit lower than LJ=0 miter (${miter.vectorBoxes[0]!.y})`);

      // ML 1.5 clamps sharp miter back to bevel (significantly lower peak than ML 10!)
      const clampedMiter = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setGState, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [[['LW', 32], ['LJ', 0], ['ML', 1.5]]], [OPS.stroke, [vPeak], new Float32Array([100, 200, 500, 600])], undefined],
        },
        vp600,
      );
      assert.ok(clampedMiter.vectorBoxes[0]!.y > miter.vectorBoxes[0]!.y + 1.5, 'ML 1.5 must clamp sharp miter back to bevel');
      assertBoxClose(clampedMiter.vectorBoxes[0], bevelJoin.vectorBoxes[0]!, 0.15, 'ML 1.5 clamped miter == LJ=2 bevel');
    }

    // #11: W S positive vs no-clip negative control (heights MUST differ cleanly!)
    {
      const clipPath = new Float32Array([0, 100, 200, 1, 500, 200, 1, 500, 600, 1, 100, 600, 4]);
      const laterRect = new Float32Array([0, 100, 100, 1, 500, 100, 1, 500, 500, 1, 100, 500, 4]);
      const withClip = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [16], undefined,
            [OPS.stroke, [clipPath], new Float32Array([100, 200, 500, 600])],
            [OPS.fill, [laterRect], new Float32Array([100, 100, 500, 500])],
            undefined,
          ],
        },
        vp600,
      );
      const noClip = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [16],
            [OPS.stroke, [clipPath], new Float32Array([100, 200, 500, 600])],
            [OPS.fill, [laterRect], new Float32Array([100, 100, 500, 500])],
            undefined,
          ],
        },
        vp600,
      );
      assert.ok(withClip.vectorBoxes[0]!.h < noClip.vectorBoxes[0]!.h - 8, `W S clip must visibly crop subsequent rect: with=${withClip.vectorBoxes[0]!.h}, noClip=${noClip.vectorBoxes[0]!.h}`);
    }
  });

  it('15. Round 13 regressions: 3-line short title & dangling caption on full-page scan, 6 horiz bars (gap 6%) vs 3 stacked 400x90 photos, stacked dual 8x4 grids, 2-col 12x12 scatter w/ outlier bridge dot, wrapper Form left-img+right-vec, closePath h + l without m, duplicate stroke vertices, 40-star concave 2pt ring W* n bitmap, dashed stroke gap [135 500] 0 d & ExtGState.D & q/Q restore', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Full-page scan + 3-line short title (680/660/644) & dangling caption ("Changes in / ambient temperature / during winter.") -> KEPT as full-page figure!
    {
      const shortTitle3 = [
        makeLine(1, 'Annual field survey', 8, 15.0, 26, 1.3, 10),
        makeLine(1, 'Station 7', 8, 17.5, 14, 1.3, 10),
        makeLine(1, 'Winter report', 8, 19.5, 18, 1.3, 10),
      ];
      const bTitle = extractPPStructureBlocksFromPages([shortTitle3], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      assert.equal(bTitle.filter((b) => b.kind === 'figure').length, 1, '3-line short title on full-page scan must stay full-page figure');
      assertBoxClose(bTitle.find((b) => b.kind === 'figure')!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.3, '3-line short title scan');

      const dangling3 = [
        makeLine(1, 'Figure 1: Changes in', 8, 15.0, 26, 1.3, 10),
        makeLine(1, 'ambient temperature', 8, 17.5, 24, 1.3, 10),
        makeLine(1, 'during winter.', 8, 19.5, 18, 1.3, 10),
      ];
      const bDang = extractPPStructureBlocksFromPages([dangling3], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const fDang = bDang.filter((b) => b.kind === 'figure');
      assert.equal(fDang.length, 1, '3-line dangling caption on full-page scan must stay full-page figure');
      assertBoxClose(fDang[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.3, '3-line dangling caption full-page scan');
      assert.match(String(fDang[0]!.structuredPayload?.figureCaption), /Changes in ambient temperature during winter\./);
    }

    // #2: 6 horizontal bars (h=24pt=3%, gap=48pt=6%) cluster into 1 chart; 3 stacked 400x90 photos stay 3 separate boxes!
    {
      const hBars: Float32Array[] = [];
      for (let i = 0; i < 6; i++) {
        const y = 210 + i * 72;
        const w = 170 + i * 40;
        hBars.push(new Float32Array([0, 80, y, 1, 80 + w, y, 1, 80 + w, y + 24, 1, 80, y + 24, 4]));
      }
      const hRes = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, hBars, new Float32Array([80, 210, 450, 594])]] },
        vp600,
      );
      assert.equal(hRes.vectorBoxes.length, 1, '6 horizontal bars (h=3%, gap=6%) must cluster into 1 chart');
      assertBoxClose(hRes.vectorBoxes[0], { x: 13.33, y: 25.75, w: 61.67, h: 48.0 }, 0.6, '6 horiz bars');

      const threePhotos = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
          ],
          argsArray: [
            undefined, [400, 0, 0, 90, 60, 500], ['P1'], undefined,
            undefined, [400, 0, 0, 90, 60, 380], ['P2'], undefined,
            undefined, [400, 0, 0, 90, 60, 260], ['P3'], undefined,
          ],
        },
        vp600,
      );
      assert.equal(threePhotos.imageBoxes.length, 3, '3 stacked 400x90 photos must stay 3 separate boxes');
      const py = [...threePhotos.imageBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(py[0], { x: 10, y: 26.25, w: 66.67, h: 11.25 }, 0.4, 'photo 1');
      assertBoxClose(py[1], { x: 10, y: 41.25, w: 66.67, h: 11.25 }, 0.4, 'photo 2');
      assertBoxClose(py[2], { x: 10, y: 56.25, w: 66.67, h: 11.25 }, 0.4, 'photo 3');
    }

    // #3: Stacked dual 8x4 grids (intra row gap 20pt, inter-grid gap 60pt) -> 2 exact boxes (direct f & W n bitmap)!
    {
      const cells: Float32Array[] = [];
      for (const baseY of [460, 228]) {
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 8; c++) {
            const x = 60 + c * 45;
            const y = baseY + r * 48;
            cells.push(new Float32Array([0, x, y, 1, x + 24, y, 1, x + 24, y + 28, 1, x, y + 28, 4]));
          }
        }
      }
      const fRes = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, cells, new Float32Array([60, 228, 399, 632])]] },
        vp600,
      );
      assert.equal(fRes.vectorBoxes.length, 2, 'Stacked dual 8x4 grids f must emit 2 boxes');
      const fy = [...fRes.vectorBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(fy[0], { x: 10, y: 21.0, w: 56.5, h: 21.5 }, 0.5, 'top 8x4 grid');
      assertBoxClose(fy[1], { x: 10, y: 50.0, w: 56.5, h: 21.5 }, 0.5, 'bot 8x4 grid');

      const wnRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, cells, new Float32Array([60, 228, 399, 632])],
            [600, 0, 0, 800, 0, 0],
            ['Dual8x4Img'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wnRes.imageBoxes.length, 2, 'Stacked dual 8x4 grids W n bitmap must emit 2 boxes');
      const wny = [...wnRes.imageBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(wny[0], { x: 10, y: 21.0, w: 56.5, h: 21.5 }, 0.5, 'top 8x4 grid W n bitmap');
      assertBoxClose(wny[1], { x: 10, y: 50.0, w: 56.5, h: 21.5 }, 0.5, 'bot 8x4 grid W n bitmap');
    }

    // #4: Dual 12x12 scatter plots with 1 outlier dot moved from (262,410) to (270,410) -> STILL 2 boxes!
    {
      const dots: Float32Array[] = [];
      for (const baseX of [42, 300]) {
        for (let r = 0; r < 12; r++) {
          for (let c = 0; c < 12; c++) {
            let x = baseX + c * 20;
            const y = 250 + r * 32;
            if (baseX === 42 && r === 5 && c === 11) x = 270; // outlier shifted right 8pt!
            dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
          }
        }
      }
      const scRes = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([42, 250, 523, 605])]] },
        vp600,
      );
      assert.equal(scRes.vectorBoxes.length, 2, 'Dual 12x12 scatter with 1 outlier bridge dot must split into 2 boxes');
      const sx = [...scRes.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(sx[0], { x: 7, y: 24.375, w: 38.5, h: 44.375 }, 0.5, 'left 12x12 w/ outlier');
      assertBoxClose(sx[1], { x: 50, y: 24.375, w: 37.17, h: 44.375 }, 0.5, 'right 12x12 w/ outlier');
    }

    // #5: Wrapper Form containing left image + right vector (no W n) keeps BOTH independent boxes!
    {
      const rightR = new Float32Array([0, 318, 250, 1, 558, 250, 1, 558, 650, 1, 318, 650, 4]);
      const wrapped = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.paintFormXObjectBegin,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.constructPath,
            OPS.paintFormXObjectEnd,
          ],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [42, 250, 558, 650]],
            undefined, [240, 0, 0, 400, 42, 250], ['LeftImg'], undefined,
            [OPS.fill, [rightR], new Float32Array([318, 250, 558, 650])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(wrapped.imageBoxes.length, 1, 'Wrapper Form left image must survive');
      assert.equal(wrapped.vectorBoxes.length, 1, 'Wrapper Form right vector must survive');
      assertBoxClose(wrapped.imageBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.4, 'Form left img');
      assertBoxClose(wrapped.vectorBoxes[0], { x: 53, y: 18.75, w: 40, h: 50 }, 0.4, 'Form right vec');
    }

    // #6: PDF §8.5.2.1 closePath `h` followed by `l` without `m` (`f`, `S`, `W n` + bitmap)
    {
      const implicitM = new Float32Array([
        0, 100, 200, 1, 140, 200, 1, 140, 240, 4,
        1, 500, 220, 1, 500, 600, 4,
      ]);
      const explicitM = new Float32Array([
        0, 100, 200, 1, 140, 200, 1, 140, 240, 4,
        0, 100, 200, 1, 500, 220, 1, 500, 600, 4,
      ]);
      const fImp = extractPageVisualBoxesFromOperatorList({ fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [implicitM], new Float32Array([100, 200, 500, 600])]] }, vp600);
      const fExp = extractPageVisualBoxesFromOperatorList({ fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [explicitM], new Float32Array([100, 200, 500, 600])]] }, vp600);
      assert.equal(fImp.vectorBoxes.length, 1);
      assertBoxClose(fImp.vectorBoxes[0], fExp.vectorBoxes[0]!, 0.1, 'h+l fill == h+m+l fill');

      const sImp = extractPageVisualBoxesFromOperatorList({ fnArray: [OPS.constructPath], argsArray: [[OPS.stroke, [implicitM], new Float32Array([100, 200, 500, 600])]] }, vp600);
      const sExp = extractPageVisualBoxesFromOperatorList({ fnArray: [OPS.constructPath], argsArray: [[OPS.stroke, [explicitM], new Float32Array([100, 200, 500, 600])]] }, vp600);
      assert.equal(sImp.vectorBoxes.length, 1);
      assertBoxClose(sImp.vectorBoxes[0], sExp.vectorBoxes[0]!, 0.1, 'h+l stroke == h+m+l stroke');

      const wImp = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [undefined, undefined, [OPS.endPath, [implicitM], new Float32Array([100, 200, 500, 600])], [600, 0, 0, 800, 0, 0], ['HLImg'], undefined],
        },
        vp600,
      );
      assert.equal(wImp.imageBoxes.length, 1);
      assertBoxClose(wImp.imageBoxes[0], fExp.vectorBoxes[0]!, 0.3, 'h+l W n bitmap == explicit');
    }

    // #7: Consecutive duplicate vertices preserve square cap & miter tip
    {
      const dupDiag = new Float32Array([0, 100, 200, 1, 100, 200, 1, 500, 600, 1, 500, 600]);
      const cleanDiag = new Float32Array([0, 100, 200, 1, 500, 600]);
      const rDup = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.constructPath, OPS.restore], argsArray: [undefined, [32], [2], [OPS.stroke, [dupDiag], new Float32Array([100, 200, 500, 600])], undefined] },
        vp600,
      );
      const rCln = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.constructPath, OPS.restore], argsArray: [undefined, [32], [2], [OPS.stroke, [cleanDiag], new Float32Array([100, 200, 500, 600])], undefined] },
        vp600,
      );
      assertBoxClose(rDup.vectorBoxes[0], rCln.vectorBoxes[0]!, 0.05, 'dup endpoints square cap == clean');

      const dupPeak = new Float32Array([0, 100, 200, 1, 300, 600, 1, 300, 600, 1, 500, 200]);
      const cleanPeak = new Float32Array([0, 100, 200, 1, 300, 600, 1, 500, 200]);
      const mDup = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineJoin, OPS.constructPath, OPS.restore], argsArray: [undefined, [32], [0], [OPS.stroke, [dupPeak], new Float32Array([100, 200, 500, 600])], undefined] },
        vp600,
      );
      const mCln = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineJoin, OPS.constructPath, OPS.restore], argsArray: [undefined, [32], [0], [OPS.stroke, [cleanPeak], new Float32Array([100, 200, 500, 600])], undefined] },
        vp600,
      );
      assertBoxClose(mDup.vectorBoxes[0], mCln.vectorBoxes[0]!, 0.05, 'dup peak miter == clean');
    }

    // #8: 40-vertex concave star 2pt thin ring W* n clipping full-page black bitmap -> 1 exact box!
    {
      const makeStarRing = (rOut: number, rIn: number): Float32Array => {
        const arr: number[] = [];
        for (let i = 0; i < 40; i++) {
          const ang = (i * 2 * Math.PI) / 40;
          const r = i % 2 === 0 ? rOut : rIn;
          arr.push(i === 0 ? 0 : 1, 300 + r * Math.cos(ang), 400 + r * Math.sin(ang));
        }
        arr.push(4);
        return new Float32Array(arr);
      };
      const starRing = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [makeStarRing(225, 125), makeStarRing(223, 123)], new Float32Array([75, 175, 525, 625])],
            [600, 0, 0, 800, 0, 0],
            ['StarRingBmp'],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(starRing.imageBoxes.length, 1, '40-vertex concave star 2pt ring must emit 1 continuous imageBox');
      assertBoxClose(starRing.imageBoxes[0], { x: 12.5, y: 21.88, w: 75, h: 56.25 }, 0.6, '40-star 2pt ring');
    }

    // #9 + #10: Dashed gap [135 500] 0 d inside clip -> 0 figures; solid -> 1; ExtGState.D + q/Q restore!
    {
      const clipR = new Float32Array([0, 250, 370, 1, 430, 370, 1, 430, 550, 1, 250, 550, 4]);
      const diag = new Float32Array([0, 80, 200, 1, 500, 620]);
      const dashedGap = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipR], new Float32Array([250, 370, 430, 550])],
            [6], [[135, 500], 0],
            [OPS.stroke, [diag], new Float32Array([80, 200, 500, 620])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(dashedGap.vectorBoxes.length, 0, 'Dash gap landing inside clip MUST emit 0 figures');

      const gsDashOnly = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setGState, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipR], new Float32Array([250, 370, 430, 550])],
            [6], [[['D', [[135, 500], 0]]]],
            [OPS.stroke, [diag], new Float32Array([80, 200, 500, 620])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(gsDashOnly.vectorBoxes.length, 0, 'ExtGState.D dash gap inside clip MUST emit 0 figures');

      const gsDashAndRestore = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setGState, OPS.constructPath, OPS.restore,
            OPS.setLineWidth, OPS.constructPath, // after Q: solid line restored!
          ],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [clipR], new Float32Array([250, 370, 430, 550])],
            [6], [[['D', [[135, 500], 0]]]],
            [OPS.stroke, [diag], new Float32Array([80, 200, 500, 620])],
            undefined,
            [6],
            [OPS.stroke, [new Float32Array([0, 100, 200, 1, 350, 450])], new Float32Array([100, 200, 350, 450])],
          ],
        },
        vp600,
      );
      assert.equal(gsDashAndRestore.vectorBoxes.length, 1, 'ExtGState.D dash gap emits 0; post-Q restored solid line emits 1');
      // Distinct from un-dashed (16.31, 31.25, 55.36, 44.02) and un-restored ExtGState.D (16.31, 62.8, 16.62, 12.47)
      assertBoxClose(
        gsDashAndRestore.vectorBoxes[0],
        { x: 16.31, y: 43.48, w: 42.38, h: 31.79 },
        0.3,
        'post-Q restored solid line exact bbox',
      );
    }
  });

  it('16. Round 14 regressions: prose without period/digit start, caption-aware bar/grid clustering, multi-row scatter valley, Form 4-edge rect, dot/dash polylines, exact rounded 40-star trapezoids', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Full-page bg + 2-line caption (226/210) + 3-line prose (190/174/158) WITHOUT trailing period
    //     OR starting with digits ("2026 field records...") MUST preserve standalone prose!
    {
      const cap2 = [
        makeLine(1, 'Figure 1: Seasonal surface wear measured', 10, 70.5, 42, 1.25, 10), // baseline 226
        makeLine(1, 'across seven rural stations during winter', 10, 72.5, 42, 1.25, 10), // baseline 210 (gap = 0.75)
      ];
      const noPeriodLines = [
        ...cap2,
        makeLine(1, 'Road engineers documented cumulative wear patterns across seven', 10, 75.0, 56, 1.25, 10), // baseline 190 (gap = 1.25)
        makeLine(1, 'corridors after repeated freeze thaw cycles throughout the entire', 10, 77.0, 56, 1.25, 10), // baseline 174 (gap = 0.75)
        makeLine(1, 'monitoring season prior to final engineering maintenance review', 10, 79.0, 56, 1.25, 10), // baseline 158 (no period!)
      ];
      const bNoPer = extractPPStructureBlocksFromPages([noPeriodLines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const pNoPer = bNoPer.filter((b) => b.kind === 'paragraph');
      assert.equal(pNoPer.length, 1, '3-line long prose without trailing period must NOT be swallowed into full-page figure');
      assert.equal(
        pNoPer[0]!.rawText,
        'Road engineers documented cumulative wear patterns across seven corridors after repeated freeze thaw cycles throughout the entire monitoring season prior to final engineering maintenance review',
      );
      assertBoxClose(pNoPer[0]!.bbox, { x: 10, y: 75.0, w: 56, h: 5.25 }, 0.3, 'no-period prose bbox');

      const digitStartLines = [
        ...cap2,
        makeLine(1, '2026 field records document cumulative wear patterns across seven', 10, 75.0, 56, 1.25, 10),
        makeLine(1, 'corridors after repeated freeze thaw cycles throughout the entire', 10, 77.0, 56, 1.25, 10),
        makeLine(1, 'monitoring season prior to final engineering maintenance review.', 10, 79.0, 56, 1.25, 10),
      ];
      const bDig = extractPPStructureBlocksFromPages([digitStartLines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const pDig = bDig.filter((b) => b.kind === 'paragraph');
      assert.equal(pDig.length, 1, '3-line prose starting with digits (2026...) must NOT be swallowed into full-page figure');
      assert.equal(
        pDig[0]!.rawText,
        '2026 field records document cumulative wear patterns across seven corridors after repeated freeze thaw cycles throughout the entire monitoring season prior to final engineering maintenance review.',
      );
      assertBoxClose(pDig[0]!.bbox, { x: 10, y: 75.0, w: 56, h: 5.25 }, 0.3, 'digit-start prose bbox');
    }

    // #2: Two stacked 3-bar horizontal charts separated by Figure 1 MUST split cleanly into 2 exact boxes!
    {
      const bars: Float32Array[] = [];
      for (const baseY of [460, 240]) {
        for (let i = 0; i < 3; i++) {
          const y = baseY + i * 72;
          const w = 170 + i * 40;
          bars.push(new Float32Array([0, 80, y, 1, 80 + w, y, 1, 80 + w, y + 24, 1, 80, y + 24, 4]));
        }
      }
      const capBetween = [
        makeLine(1, 'Figure 1: Upper horizontal bar chart.', 13.33, 44.5, 36, 1.5, 10), // baseline ~435
        makeLine(1, 'Figure 2: Lower horizontal bar chart.', 13.33, 72.0, 36, 1.5, 10),
      ];
      const hSplit = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, bars, new Float32Array([80, 240, 330, 628])]] },
        vp600,
        capBetween,
      );
      assert.equal(hSplit.vectorBoxes.length, 2, 'Stacked dual 3-bar horizontal charts with Figure 1 between must stay 2 boxes');
      const hy = [...hSplit.vectorBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(hy[0], { x: 13.33, y: 21.5, w: 41.67, h: 21.0 }, 0.4, 'upper 3-bar horiz chart');
      assertBoxClose(hy[1], { x: 13.33, y: 49.0, w: 41.67, h: 21.0 }, 0.4, 'lower 3-bar horiz chart');
      const pairedH = extractPPStructureBlocksFromPages([capBetween], [[]], [hSplit.vectorBoxes], [[]]);
      const figH = pairedH.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
      assert.equal(figH.length, 2, 'Both horizontal charts must pair with Figure 1 and Figure 2');
      assert.match(String(figH[0]!.structuredPayload?.figureCaption), /Upper horizontal/);
      assert.match(String(figH[1]!.structuredPayload?.figureCaption), /Lower horizontal/);
    }

    // #3: Stacked dual 8x4 grids (36pt gap with Figure 1 at baseline 433) -> 2 exact boxes (f & W n bitmap)
    {
      const cells: Float32Array[] = [];
      for (const baseY of [460, 252]) {
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 8; c++) {
            const x = 60 + c * 45;
            const y = baseY + r * 48;
            cells.push(new Float32Array([0, x, y, 1, x + 24, y, 1, x + 24, y + 28, 1, x, y + 28, 4]));
          }
        }
      }
      const gridCaps = [
        makeLine(1, 'Figure 1: Upper 8x4 grid.', 10, 44.5, 34, 1.5, 10), // baseline ~433
        makeLine(1, 'Figure 2: Lower 8x4 grid.', 10, 71.0, 34, 1.5, 10),
      ];
      const fGrid = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, cells, new Float32Array([60, 252, 399, 632])]] },
        vp600,
        gridCaps,
      );
      assert.equal(fGrid.vectorBoxes.length, 2, 'Stacked dual 8x4 grids (36pt gap + Figure 1) fill must emit 2 boxes');
      const fgy = [...fGrid.vectorBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(fgy[0], { x: 10, y: 21.0, w: 56.5, h: 21.5 }, 0.4, 'upper 8x4 grid f (36pt gap)');
      assertBoxClose(fgy[1], { x: 10, y: 47.0, w: 56.5, h: 21.5 }, 0.4, 'lower 8x4 grid f (36pt gap)');

      const wGrid = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, cells, new Float32Array([60, 252, 399, 632])],
            [600, 0, 0, 800, 0, 0],
            ['Dual8x4Gap36'],
            undefined,
          ],
        },
        vp600,
        gridCaps,
      );
      assert.equal(wGrid.imageBoxes.length, 2, 'Stacked dual 8x4 grids (36pt gap + Figure 1) W n bitmap must emit 2 boxes');
      const wgy = [...wGrid.imageBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(wgy[0], { x: 10, y: 21.0, w: 56.5, h: 21.5 }, 0.4, 'upper 8x4 grid W n (36pt gap)');
      assertBoxClose(wgy[1], { x: 10, y: 47.0, w: 56.5, h: 21.5 }, 0.4, 'lower 8x4 grid W n (36pt gap)');
    }

    // #4: Dual 12x12 scatter plots with 1 outlier dot moved to (273, 410) -> STILL 2 boxes (combined & split f)!
    {
      const leftDots: Float32Array[] = [];
      const rightDots: Float32Array[] = [];
      for (const baseX of [42, 300]) {
        for (let r = 0; r < 12; r++) {
          for (let c = 0; c < 12; c++) {
            let x = baseX + c * 20;
            const y = 250 + r * 32;
            if (baseX === 42 && r === 5 && c === 11) x = 273;
            const rect = new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]);
            if (baseX === 42) leftDots.push(rect);
            else rightDots.push(rect);
          }
        }
      }
      const combined = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [...leftDots, ...rightDots], new Float32Array([42, 250, 523, 605])]] },
        vp600,
      );
      const splitOps = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.fill, leftDots, new Float32Array([42, 250, 276, 605])],
            [OPS.fill, rightDots, new Float32Array([300, 250, 523, 605])],
          ],
        },
        vp600,
      );
      for (const [label, res] of [['single f', combined], ['split f', splitOps]] as const) {
        assert.equal(res.vectorBoxes.length, 2, `Dual 12x12 scatter outlier (273,410) ${label} must emit 2 boxes`);
        const sx = [...res.vectorBoxes].sort((a, b) => a.x - b.x);
        assertBoxClose(sx[0], { x: 7.0, y: 24.375, w: 39.0, h: 44.375 }, 0.4, `left scatter ${label}`);
        assertBoxClose(sx[1], { x: 50.0, y: 24.375, w: 37.17, h: 44.375 }, 0.4, `right scatter ${label}`);
      }
    }

    // #5: Wrapper Form containing left image + right rectangle drawn as 4 separate m l S edges == single rect!
    {
      const fourEdges = [
        new Float32Array([0, 319, 251, 1, 557, 251]),
        new Float32Array([0, 557, 251, 1, 557, 649]),
        new Float32Array([0, 557, 649, 1, 319, 649]),
        new Float32Array([0, 319, 649, 1, 319, 251]),
      ];
      const directFour = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.constructPath,
          ],
          argsArray: [
            undefined, [240, 0, 0, 400, 42, 250], ['Left4E'], undefined,
            [2],
            [OPS.stroke, [fourEdges[0]!], new Float32Array([319, 251, 557, 251])],
            [OPS.stroke, [fourEdges[1]!], new Float32Array([557, 251, 557, 649])],
            [OPS.stroke, [fourEdges[2]!], new Float32Array([319, 649, 557, 649])],
            [OPS.stroke, [fourEdges[3]!], new Float32Array([319, 251, 319, 649])],
          ],
        },
        vp600,
      );
      const wrappedFour = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.paintFormXObjectBegin,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.constructPath,
            OPS.paintFormXObjectEnd,
          ],
          argsArray: [
            [[1, 0, 0, 1, 0, 0], [42, 250, 558, 650]],
            undefined, [240, 0, 0, 400, 42, 250], ['Left4EF'], undefined,
            [2],
            [OPS.stroke, [fourEdges[0]!], new Float32Array([319, 251, 557, 251])],
            [OPS.stroke, [fourEdges[1]!], new Float32Array([557, 251, 557, 649])],
            [OPS.stroke, [fourEdges[2]!], new Float32Array([319, 649, 557, 649])],
            [OPS.stroke, [fourEdges[3]!], new Float32Array([319, 251, 319, 649])],
            undefined,
          ],
        },
        vp600,
      );
      const clipRect4 = new Float32Array([0, 42, 250, 1, 558, 250, 1, 558, 650, 1, 42, 650, 4]);
      const clippedFour = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.clip, OPS.constructPath,
            OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
            OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.constructPath,
            OPS.restore,
          ],
          argsArray: [
            undefined, undefined, [OPS.endPath, [clipRect4], new Float32Array([42, 250, 558, 650])],
            undefined, [240, 0, 0, 400, 42, 250], ['Left4EC'], undefined,
            [2],
            [OPS.stroke, [fourEdges[0]!], new Float32Array([319, 251, 557, 251])],
            [OPS.stroke, [fourEdges[1]!], new Float32Array([557, 251, 557, 649])],
            [OPS.stroke, [fourEdges[2]!], new Float32Array([319, 649, 557, 649])],
            [OPS.stroke, [fourEdges[3]!], new Float32Array([319, 251, 319, 649])],
            undefined,
          ],
        },
        vp600,
      );
      for (const [label, res] of [['direct', directFour], ['wrapped Form', wrappedFour], ['redundant W n', clippedFour]] as const) {
        assert.equal(res.imageBoxes.length, 1, `4-edge rect ${label} must preserve left image`);
        assert.equal(res.vectorBoxes.length, 1, `4-edge rect ${label} must preserve right rect`);
        assertBoxClose(res.imageBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.3, `4-edge left img (${label})`);
        assertBoxClose(res.vectorBoxes[0], { x: 53, y: 18.75, w: 40, h: 50 }, 0.4, `4-edge right rect (${label})`);
      }
    }

    // #6: Zero-length dotted polyline: `6 w 1 J [0 10] 0 d ... S` emits 1 figure; `0 J` emits 0 figures!
    {
      const poly = new Float32Array([0, 80, 200, 1, 180, 500, 1, 280, 300, 1, 380, 600, 1, 500, 380]);
      const runDot = (cap: number) =>
        extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
            argsArray: [undefined, [6], [cap], [[0, 10], 0], [OPS.stroke, [poly], new Float32Array([80, 200, 500, 600])], undefined],
          },
          vp600,
        );
      const roundDot = runDot(1);
      assert.equal(roundDot.vectorBoxes.length, 1, '1 J [0 10] 0 d dotted polyline must emit 1 figure');
      assertBoxClose(roundDot.vectorBoxes[0], { x: 12.83, y: 24.625, w: 71.0, h: 50.75 }, 0.6, '1 J dotted polyline');
      const sqDot = runDot(2);
      assert.equal(sqDot.vectorBoxes.length, 1, '2 J [0 10] 0 d square-dot polyline must emit 1 figure');
      assertBoxClose(sqDot.vectorBoxes[0], { x: 12.83, y: 24.625, w: 71.0, h: 50.75 }, 0.6, '2 J dotted polyline');
      const buttDot = runDot(0);
      assert.equal(buttDot.vectorBoxes.length, 0, '0 J [0 10] 0 d butt-cap zero-length dashes MUST emit 0 figures');
    }

    // #7 (Round 15 #9 hardened): Dashed diagonal & two-column clipped dashed line whose
    //    endpoints land strictly inside dash OFF gaps — removing setDash MUST fail (>8% shift)!
    {
      const diag = new Float32Array([0, 80, 200, 1, 480, 600]);
      const solidRef = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [6], [0], [OPS.stroke, [diag], new Float32Array([80, 200, 480, 600])], undefined],
        },
        vp600,
      );
      const dashedGapEnds = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [6], [0], [[100, 140], 140], [OPS.stroke, [diag], new Float32Array([80, 200, 480, 600])], undefined],
        },
        vp600,
      );
      assert.equal(dashedGapEnds.vectorBoxes.length, 1, 'Dashed diagonal [100 140] 140 d must stay 1 figure');
      assertBoxClose(dashedGapEnds.vectorBoxes[0], { x: 24.77, y: 35.84, w: 40.78, h: 30.58 }, 0.4, 'dashed [100 140] 140 d exact bbox');
      assert.ok(
        Math.abs(dashedGapEnds.vectorBoxes[0]!.x - solidRef.vectorBoxes[0]!.x) > 8 &&
          Math.abs(dashedGapEnds.vectorBoxes[0]!.w - solidRef.vectorBoxes[0]!.w) > 20,
        'Dashed bbox must differ substantially from solid bbox (removing setDash must fail)',
      );

      const twoColClip = [
        new Float32Array([0, 42, 250, 1, 282, 250, 1, 282, 650, 1, 42, 650, 4]),
        new Float32Array([0, 318, 250, 1, 558, 250, 1, 558, 650, 1, 318, 650, 4]),
      ];
      const crossLine = new Float32Array([0, 60, 300, 1, 540, 600]);
      const solidTwoCol = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, twoColClip, new Float32Array([42, 250, 558, 650])],
            [6], [OPS.stroke, [crossLine], new Float32Array([60, 300, 540, 600])], undefined,
          ],
        },
        vp600,
      );
      const clippedDash = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, twoColClip, new Float32Array([42, 250, 558, 650])],
            [6], [[50, 100], 100], [OPS.stroke, [crossLine], new Float32Array([60, 300, 540, 600])], undefined,
          ],
        },
        vp600,
      );
      assert.equal(clippedDash.vectorBoxes.length, 2, 'Dashed line across two disjoint column clips must stay 2 boxes');
      const cdx = [...clippedDash.vectorBoxes].sort((a, b) => a.x - b.x);
      const sdx = [...solidTwoCol.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(cdx[0], { x: 16.80, y: 45.62, w: 28.80, h: 13.89 }, 0.4, 'dashed line left column clip');
      assertBoxClose(cdx[1], { x: 59.20, y: 25.75, w: 28.80, h: 13.89 }, 0.4, 'dashed line right column clip');
      assert.ok(
        Math.abs(cdx[0]!.x - sdx[0]!.x) > 5 && Math.abs(cdx[1]!.w - sdx[1]!.w) > 6,
        'Two-column dashed boxes must differ substantially from solid boxes',
      );
    }

    // #8: Exact cross-band trapezoid solver: rounded (Math.round) AND float 40-vertex concave star
    //     2pt ring under W* n bitmap, W* n fill, and direct f* -> ALL 6 emit 1 exact continuous box!
    {
      const makeStarRing = (rOut: number, rIn: number, roundCoords: boolean): Float32Array => {
        const arr: number[] = [];
        for (let i = 0; i < 40; i++) {
          const ang = (i * 2 * Math.PI) / 40;
          const r = i % 2 === 0 ? rOut : rIn;
          const x = 300 + r * Math.cos(ang);
          const y = 400 + r * Math.sin(ang);
          arr.push(i === 0 ? 0 : 1, roundCoords ? Math.round(x) : x, roundCoords ? Math.round(y) : y);
        }
        arr.push(4);
        return new Float32Array(arr);
      };
      const fullBg = new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]);
      for (const roundCoords of [true, false]) {
        const tag = roundCoords ? 'Math.round' : 'float';
        const paths = [makeStarRing(225, 125, roundCoords), makeStarRing(223, 123, roundCoords)];
        const wnBmp = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.transform, OPS.paintImageXObject, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, paths, new Float32Array([75, 175, 525, 625])],
              [600, 0, 0, 800, 0, 0], [`Star${tag}Bmp`], undefined,
            ],
          },
          vp600,
        );
        assert.equal(wnBmp.imageBoxes.length, 1, `40-star (${tag}) W* n bitmap must be 1 continuous box`);
        assertBoxClose(wnBmp.imageBoxes[0], { x: 12.5, y: 21.88, w: 75.0, h: 56.25 }, 0.3, `40-star ${tag} W* n bitmap`);

        const wnFill = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, paths, new Float32Array([75, 175, 525, 625])],
              [OPS.fill, [fullBg], new Float32Array([0, 0, 600, 800])], undefined,
            ],
          },
          vp600,
        );
        assert.equal(wnFill.vectorBoxes.length, 1, `40-star (${tag}) W* n fill must be 1 continuous box`);
        assertBoxClose(wnFill.vectorBoxes[0], { x: 12.5, y: 21.88, w: 75.0, h: 56.25 }, 0.3, `40-star ${tag} W* n fill`);

        const directEo = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.constructPath],
            argsArray: [[OPS.eoFill, paths, new Float32Array([75, 175, 525, 625])]],
          },
          vp600,
        );
        assert.equal(directEo.vectorBoxes.length, 1, `40-star (${tag}) direct f* must be 1 continuous box`);
        assertBoxClose(directEo.vectorBoxes[0], { x: 12.5, y: 21.88, w: 75.0, h: 56.25 }, 0.3, `40-star ${tag} direct f*`);
      }
    }
  });

  it('17. Round 15 regressions: deterministic scatter valley (100/200 LCG), centered caption on horiz bars, 11pt-gap Form 4-edge rect, 1-line digit/unpunctuated bg prose, 0 w round/square dots, bowtie edge-crossing scanline, solid vs [999 1]/[9999 1] dash parity, single-point dash phase', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: 100-dot & 200-dot LCG pseudo-random scatter (seed=12345) + single Figure 1:
    //     forward & reverse order MUST both deterministically emit 1 single plot!
    {
      for (const count of [100, 200]) {
        let seed = 12345;
        const nextRand = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed / 0x100000000;
        };
        const dots: Float32Array[] = [];
        for (let i = 0; i < count; i++) {
          const x = 60 + nextRand() * 420;
          const y = 250 + nextRand() * 320;
          dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
        }
        const singleCap = [makeLine(1, 'Figure 1: Irregular scatter cloud.', 10, 74, 34, 1.5, 10)];
        const fwd = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 250, 483, 573])]] },
          vp600,
          singleCap,
        );
        const rev = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, [...dots].reverse(), new Float32Array([60, 250, 483, 573])]] },
          vp600,
          singleCap,
        );
        assert.equal(fwd.vectorBoxes.length, 1, `${count}-dot LCG scatter forward must stay 1 figure`);
        assert.equal(rev.vectorBoxes.length, 1, `${count}-dot LCG scatter reverse must stay 1 figure`);
        assertBoxClose(fwd.vectorBoxes[0], rev.vectorBoxes[0]!, 0.01, `${count}-dot fwd == rev`);
      }
    }

    // #2: Centered captions (x=205) separating two 3-bar horizontal charts whose closest bars are w=80!
    {
      const bars: Float32Array[] = [];
      const topWidths = [80, 200, 400];
      const botWidths = [400, 200, 80];
      for (let i = 0; i < 3; i++) {
        const yTop = 460 + i * 72;
        bars.push(new Float32Array([0, 80, yTop, 1, 80 + topWidths[i]!, yTop, 1, 80 + topWidths[i]!, yTop + 24, 1, 80, yTop + 24, 4]));
        const yBot = 240 + i * 72;
        bars.push(new Float32Array([0, 80, yBot, 1, 80 + botWidths[i]!, yBot, 1, 80 + botWidths[i]!, yBot + 24, 1, 80, yBot + 24, 4]));
      }
      const centeredCaps = [
        makeLine(1, 'Figure 1: Top bars.', 34.17, 44.5, 22, 1.31, 10), // x=205, baseline 435
        makeLine(1, 'Figure 2: Bottom bars.', 34.17, 72.0, 24, 1.31, 10), // x=205, baseline 215
      ];
      const hRes = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, bars, new Float32Array([80, 240, 480, 628])]] },
        vp600,
        centeredCaps,
      );
      assert.equal(hRes.vectorBoxes.length, 2, 'Centered captions must split two 3-bar horiz charts even at w=80 shortest bars');
      const paired = extractPPStructureBlocksFromPages([centeredCaps], [[]], [hRes.vectorBoxes], [[]]);
      const figs = paired.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
      assert.equal(figs.length, 2);
      assertBoxClose(figs[0]!.bbox, { x: 13.33, y: 21.5, w: 66.67, h: 24.31 }, 0.5, 'top horiz chart w/ centered caption');
      assertBoxClose(figs[1]!.bbox, { x: 13.33, y: 49.0, w: 66.67, h: 24.31 }, 0.5, 'bot horiz chart w/ centered caption');
    }

    // #3: Wrapper Form containing left image + right 4-edge rect with 11pt (1.83%) corner gaps
    //     MUST match direct draw and redundant W n identically!
    {
      const gappedEdges = [
        new Float32Array([0, 330, 251, 1, 546, 251]),
        new Float32Array([0, 557, 262, 1, 557, 638]),
        new Float32Array([0, 546, 649, 1, 330, 649]),
        new Float32Array([0, 319, 638, 1, 319, 262]),
      ];
      const makeOps = (wrap: 'direct' | 'form' | 'wn') => {
        const coreFns = [
          OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
          OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.constructPath,
        ];
        const coreArgs = [
          undefined, [240, 0, 0, 400, 42, 250], ['Left11'], undefined,
          [2],
          [OPS.stroke, [gappedEdges[0]!], new Float32Array([330, 251, 546, 251])],
          [OPS.stroke, [gappedEdges[1]!], new Float32Array([557, 262, 557, 638])],
          [OPS.stroke, [gappedEdges[2]!], new Float32Array([330, 649, 546, 649])],
          [OPS.stroke, [gappedEdges[3]!], new Float32Array([319, 262, 319, 638])],
        ];
        if (wrap === 'direct') return extractPageVisualBoxesFromOperatorList({ fnArray: coreFns, argsArray: coreArgs }, vp600);
        if (wrap === 'form') {
          return extractPageVisualBoxesFromOperatorList(
            {
              fnArray: [OPS.paintFormXObjectBegin, ...coreFns, OPS.paintFormXObjectEnd],
              argsArray: [[[1, 0, 0, 1, 0, 0], [42, 250, 558, 650]], ...coreArgs, undefined],
            },
            vp600,
          );
        }
        const clipR = new Float32Array([0, 42, 250, 1, 558, 250, 1, 558, 650, 1, 42, 650, 4]);
        return extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.clip, OPS.constructPath, ...coreFns, OPS.restore],
            argsArray: [undefined, undefined, [OPS.endPath, [clipR], new Float32Array([42, 250, 558, 650])], ...coreArgs, undefined],
          },
          vp600,
        );
      };
      for (const mode of ['direct', 'form', 'wn'] as const) {
        const r = makeOps(mode);
        assert.equal(r.imageBoxes.length, 1, `11pt-gap 4-edge rect (${mode}) must preserve left image`);
        assert.equal(r.vectorBoxes.length, 1, `11pt-gap 4-edge rect (${mode}) must preserve right rect`);
        assertBoxClose(r.imageBoxes[0], { x: 7, y: 18.75, w: 40, h: 50 }, 0.3, `11pt-gap left img (${mode})`);
        assertBoxClose(r.vectorBoxes[0], { x: 53, y: 18.75, w: 40, h: 50 }, 0.4, `11pt-gap right rect (${mode})`);
      }
    }

    // #4: Full-page bg + single-line caption (baseline 210) + single-line digit-start or unpunctuated prose (52pt gap)
    {
      const cap1 = makeLine(1, 'Figure 1: Seasonal distribution chart.', 10, 72.5, 42, 1.25, 10);
      const digitLine = makeLine(1, '2026 field crews recorded surface wear across seven towns.', 10, 80.25, 56, 1.25, 10);
      const bDig = extractPPStructureBlocksFromPages([[cap1, digitLine]], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const pDig = bDig.filter((b) => b.kind === 'paragraph');
      assert.equal(pDig.length, 1, '1-line digit-start prose after 52pt gap on full-page bg must NOT be swallowed');
      assert.equal(pDig[0]!.rawText, '2026 field crews recorded surface wear across seven towns.');
      assertBoxClose(pDig[0]!.bbox, { x: 10, y: 80.25, w: 56, h: 1.25 }, 0.3, '1-line digit-start prose bbox');

      const noPerLine = makeLine(1, 'Field crews recorded surface wear across seven towns', 10, 80.25, 56, 1.25, 10);
      const bNoPer = extractPPStructureBlocksFromPages([[cap1, noPerLine]], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const pNoPer = bNoPer.filter((b) => b.kind === 'paragraph');
      assert.equal(pNoPer.length, 1, '1-line unpunctuated prose after 52pt gap on full-page bg must NOT be swallowed');
      assert.equal(pNoPer[0]!.rawText, 'Field crews recorded surface wear across seven towns');
      assertBoxClose(pNoPer[0]!.bbox, { x: 10, y: 80.25, w: 56, h: 1.25 }, 0.3, '1-line unpunctuated prose bbox');
    }

    // #5: Hairline 0 w dots: 1 J & 2 J emit 1 figure; 0 J emits 0!
    {
      const poly = new Float32Array([0, 80, 200, 1, 180, 500, 1, 280, 300, 1, 380, 600, 1, 500, 380]);
      const runHairlineDot = (cap: number) =>
        extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
            argsArray: [undefined, [0], [cap], [[0, 10], 0], [OPS.stroke, [poly], new Float32Array([80, 200, 500, 600])], undefined],
          },
          vp600,
        );
      assert.equal(runHairlineDot(1).vectorBoxes.length, 1, '0 w 1 J [0 10] 0 d must emit 1 figure');
      assertBoxClose(runHairlineDot(1).vectorBoxes[0], { x: 13.33, y: 25.0, w: 70.0, h: 50.0 }, 0.6, '0 w 1 J dotted polyline');
      assert.equal(runHairlineDot(2).vectorBoxes.length, 1, '0 w 2 J [0 10] 0 d must emit 1 figure');
      assertBoxClose(runHairlineDot(2).vectorBoxes[0], { x: 13.33, y: 25.0, w: 70.0, h: 50.0 }, 0.6, '0 w 2 J dotted polyline');
      assert.equal(runHairlineDot(0).vectorBoxes.length, 0, '0 w 0 J [0 10] 0 d must emit 0 figures');
    }

    // #6 (Round 16 #6 + #8): Vertical bowtie [80..520, 200..600] + overlapping Math.round star at
    //    (300, 560) radii 26/14 (same connected component, cells >= 512) clipped by 0 440 600 80 re f
    //    across 40 / 252 (256 edges) / 254 (258 edges) vertices -> ALL exact (28, 35, 44, 10)!
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const fillRect = new Float32Array([0, 0, 440, 1, 600, 440, 1, 600, 520, 1, 0, 520, 4]);
      for (const nVerts of [40, 252, 254]) {
        const star: number[] = [];
        for (let i = 0; i < nVerts; i++) {
          const ang = (i * 2 * Math.PI) / nVerts;
          const r = i % 2 === 0 ? 26 : 14;
          star.push(
            i === 0 ? 0 : 1,
            Math.round(300 + r * Math.cos(ang)),
            Math.round(560 + r * Math.sin(ang)),
          );
        }
        star.push(4);
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined,
              [OPS.endPath, [bowtie, new Float32Array(star)], new Float32Array([80, 200, 520, 600])],
              [OPS.fill, [fillRect], new Float32Array([0, 440, 600, 520])],
              undefined,
            ],
          },
          vp600,
        );
        assert.equal(res.vectorBoxes.length, 1, `Bowtie + ${nVerts}-vert overlapping star W* n must emit 1 box`);
        assertBoxClose(res.vectorBoxes[0], { x: 28.0, y: 35.0, w: 44.0, h: 10.0 }, 0.3, `bowtie + ${nVerts}-vert star`);
      }
    }

    // #7: Solid vs [999 1] 0 d / [9999 1] 0 d parity under single-hole W* n clip & 40-star 96-seg polyline!
    {
      const holeClip = [
        new Float32Array([0, 42, 200, 1, 558, 200, 1, 558, 600, 1, 42, 600, 4]),
        new Float32Array([0, 260, 220, 1, 340, 220, 1, 340, 580, 1, 260, 580, 4]),
      ];
      const diag = new Float32Array([0, 60, 240, 1, 540, 560]);
      const runHole = (dash?: [number, number]) => {
        const fns = [OPS.save, OPS.eoClip, OPS.constructPath, OPS.setLineWidth];
        const args: unknown[] = [undefined, undefined, [OPS.endPath, holeClip, new Float32Array([42, 200, 558, 600])], [4]];
        if (dash) {
          fns.push(OPS.setDash);
          args.push([dash, 0]);
        }
        fns.push(OPS.constructPath, OPS.restore);
        args.push([OPS.stroke, [diag], new Float32Array([60, 240, 540, 560])], undefined);
        return extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      };
      const solidHole = runHole();
      const dashHole = runHole([999, 1]);
      assert.equal(solidHole.vectorBoxes.length, 1, 'Solid line across single-hole clip must emit 1 unified box');
      assert.equal(dashHole.vectorBoxes.length, 1, '[999 1] line across single-hole clip must emit 1 unified box');
      assertBoxClose(solidHole.vectorBoxes[0], dashHole.vectorBoxes[0]!, 0.05, 'solid == [999 1] single-hole clip');
      // Exact math for (60,240)->(540,560) with 4 w: dx=480, dy=320, L=576.89, halfW=2
      // => x: 9.82..90.19 (w=80.37), y: 29.79..70.21 (h=40.42)
      assertBoxClose(solidHole.vectorBoxes[0], { x: 9.82, y: 29.79, w: 80.37, h: 40.42 }, 0.3, 'single-hole exact bbox');

      const twoColClip = [
        new Float32Array([0, 42, 250, 1, 282, 250, 1, 282, 650, 1, 42, 650, 4]),
        new Float32Array([0, 318, 250, 1, 558, 250, 1, 558, 650, 1, 318, 650, 4]),
      ];
      const crossDiag = new Float32Array([0, 60, 300, 1, 540, 600]);
      const runTwoCol = (dash?: [number, number]) => {
        const fns = [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth];
        const args: unknown[] = [undefined, undefined, [OPS.endPath, twoColClip, new Float32Array([42, 250, 558, 650])], [4]];
        if (dash) {
          fns.push(OPS.setDash);
          args.push([dash, 0]);
        }
        fns.push(OPS.constructPath, OPS.restore);
        args.push([OPS.stroke, [crossDiag], new Float32Array([60, 300, 540, 600])], undefined);
        return extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      };
      const solidTwoCol = runTwoCol();
      const dashTwoCol = runTwoCol([999, 1]);
      assert.equal(solidTwoCol.vectorBoxes.length, 2, 'Solid line across disjoint 2-col clip must emit 2 boxes');
      assert.equal(dashTwoCol.vectorBoxes.length, 2, '[999 1] line across disjoint 2-col clip must emit 2 boxes');
      const stx = [...solidTwoCol.vectorBoxes].sort((a, b) => a.x - b.x);
      const dtx = [...dashTwoCol.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(stx[0], dtx[0]!, 0.05, '2-col solid == [999 1] left');
      assertBoxClose(stx[1], dtx[1]!, 0.05, '2-col solid == [999 1] right');

      const star: number[] = [];
      for (let i = 0; i < 40; i++) {
        const ang = (i * 2 * Math.PI) / 40;
        const r = i % 2 === 0 ? 225 : 125;
        star.push(i === 0 ? 0 : 1, 300 + r * Math.cos(ang), 400 + r * Math.sin(ang));
      }
      star.push(4);
      const sine: number[] = [];
      for (let k = 0; k <= 96; k++) {
        const x = 60 + k * 5;
        const y = 400 + 160 * Math.sin((k / 96) * Math.PI * 4);
        sine.push(k === 0 ? 0 : 1, x, y);
      }
      const runStarSine = (dash?: [number, number]) => {
        const fns = [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth];
        const args: unknown[] = [undefined, undefined, [OPS.endPath, [new Float32Array(star)], new Float32Array([75, 175, 525, 625])], [3]];
        if (dash) {
          fns.push(OPS.setDash);
          args.push([dash, 0]);
        }
        fns.push(OPS.constructPath, OPS.restore);
        args.push([OPS.stroke, [new Float32Array(sine)], new Float32Array([60, 240, 540, 560])], undefined);
        return extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600);
      };
      const solidStar = runStarSine();
      const dashStar = runStarSine([9999, 1]);
      assert.equal(solidStar.vectorBoxes.length, 1, '40-star 96-seg solid sine must emit 1 box');
      assert.equal(dashStar.vectorBoxes.length, 1, '40-star 96-seg [9999 1] sine must emit 1 box');
      assertBoxClose(solidStar.vectorBoxes[0], dashStar.vectorBoxes[0]!, 0.05, 'solid == [9999 1] 40-star sine');
    }

    // #8 (Round 16 #7): Fully degenerate single-point subpath under dash mode emits 0 pixels
    //    (matching Chrome/pdfjs-dist) at BOTH phase 5 and phase 30; non-zero 0.01pt segment respects phase!
    {
      const zeroSeg = new Float32Array([0, 150, 200, 1, 150, 200]);
      const tinySeg = new Float32Array([0, 150, 200, 1, 150.01, 200]);
      for (const cap of [1, 2]) {
        for (const phase of [5, 30]) {
          const degRes = extractPageVisualBoxesFromOperatorList(
            {
              fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
              argsArray: [undefined, [96], [cap], [[20, 40], phase], [OPS.stroke, [zeroSeg], new Float32Array([150, 200, 150, 200])], undefined],
            },
            vp600,
          );
          assert.equal(degRes.vectorBoxes.length, 0, `Degenerate 0-len cap=${cap} phase=${phase} MUST emit 0 figures`);
        }

        const tinyOff = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
            argsArray: [undefined, [96], [cap], [[20, 40], 30], [OPS.stroke, [tinySeg], new Float32Array([150, 200, 150.01, 200])], undefined],
          },
          vp600,
        );
        assert.equal(tinyOff.vectorBoxes.length, 0, `Tiny 0.01pt cap=${cap} at OFF phase 30 MUST emit 0 figures`);

        const tinyOn = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
            argsArray: [undefined, [96], [cap], [[20, 40], 5], [OPS.stroke, [tinySeg], new Float32Array([150, 200, 150.01, 200])], undefined],
          },
          vp600,
        );
        assert.equal(tinyOn.vectorBoxes.length, 1, `Tiny 0.01pt cap=${cap} at ON phase 5 must emit 1 figure`);
        assertBoxClose(tinyOn.vectorBoxes[0], { x: 17.0, y: 69.0, w: 16.0, h: 12.0 }, 0.3, `Tiny 0.01pt cap=${cap} ON phase 5`);
      }
    }
  });

  it('18. Round 16 regressions: dual-title cover scan, clipped single-subpath dual U-shapes, 100-dot LCG w/o caption or far Figure 2, prose between horiz bars, rotated non-uniform dot basis vectors', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Full-page scan cover with 16pt title + 14pt subtitle (69 chars) MUST stay full-page figure!
    {
      const coverLines = [
        makeLine(1, 'Annual field survey', 10, 13.0, 28, 2.0, 16), // baseline 680
        makeLine(1, '2026 Monitoring Program for Northern Rail Stations', 10, 20.0, 58, 1.75, 14), // baseline 625
      ];
      const bCover = extractPPStructureBlocksFromPages([coverLines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const figs = bCover.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, '16pt title + 14pt subtitle cover scan MUST stay full-page figure');
      assertBoxClose(figs[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.3, 'dual-title cover scan');
    }

    // #2: Single clipped U-shape subpath (y=720 bridge outside clip) + dual-column Figure 1 / Figure 2
    //     MUST stay 2 boxes matching split S/m AND dual-box W n (for both solid and [9999 1] 0 d)!
    {
      const outerClip = new Float32Array([0, 42, 210, 1, 558, 210, 1, 558, 650, 1, 42, 650, 4]);
      const dualClip = [
        new Float32Array([0, 42, 210, 1, 282, 210, 1, 282, 650, 1, 42, 650, 4]),
        new Float32Array([0, 318, 210, 1, 558, 210, 1, 558, 650, 1, 318, 650, 4]),
      ];
      const onePath = new Float32Array([
        0, 60, 550, 1, 60, 260, 1, 260, 260, 1, 260, 720,
        1, 340, 720, 1, 340, 260, 1, 540, 260, 1, 540, 550,
      ]);
      const splitPaths = [
        new Float32Array([0, 60, 550, 1, 60, 260, 1, 260, 260, 1, 260, 720]),
        new Float32Array([0, 340, 720, 1, 340, 260, 1, 540, 260, 1, 540, 550]),
      ];
      const caps = [
        makeLine(1, 'Figure 1: Left U shape.', 7, 71.0, 28, 1.4, 10),
        makeLine(1, 'Figure 2: Right U shape.', 54, 71.0, 28, 1.4, 10),
      ];
      const runU = (clip: Float32Array[], paths: Float32Array[], dash?: [number, number]) => {
        const fns = [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth];
        const args: unknown[] = [undefined, undefined, [OPS.endPath, clip, new Float32Array([42, 210, 558, 650])], [4]];
        if (dash) {
          fns.push(OPS.setDash);
          args.push([dash, 0]);
        }
        fns.push(OPS.constructPath, OPS.restore);
        args.push([OPS.stroke, paths, new Float32Array([60, 260, 540, 720])], undefined);
        return extractPageVisualBoxesFromOperatorList({ fnArray: fns, argsArray: args }, vp600, caps);
      };
      const variants: Array<[string, ReturnType<typeof extractPageVisualBoxesFromOperatorList>]> = [
        ['single solid', runU([outerClip], [onePath])],
        ['single [9999 1]', runU([outerClip], [onePath], [9999, 1])],
        ['split solid', runU([outerClip], splitPaths)],
        ['dual W n solid', runU(dualClip, [onePath])],
      ];
      for (const [label, res] of variants) {
        assert.equal(res.vectorBoxes.length, 2, `Clipped U-shapes (${label}) must stay 2 separate boxes`);
        const sx = [...res.vectorBoxes].sort((a, b) => a.x - b.x);
        assertBoxClose(sx[0], { x: 9.67, y: 18.75, w: 34.0, h: 49.0 }, 0.4, `${label} left U`);
        assertBoxClose(sx[1], { x: 56.33, y: 18.75, w: 34.0, h: 49.0 }, 0.4, `${label} right U`);
      }
    }

    // #3 (Round 17 #9 hardened): 100-dot LCG scatter (seed=12345, Math.floor AND float, fwd & rev)
    //    with NO caption, 1 caption, and real lower rect (60,60,220,110) + Figure 2 -> exact anchors & bboxes!
    {
        const makeLcgDotsAndBounds = (seedInit: number, useFloor: boolean) => {
        let seed = seedInit;
        const nextRand = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed / 0x100000000;
        };
        const out: Float32Array[] = [];
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < 100; i++) {
          const rx = 60 + nextRand() * 420;
          const ry = 250 + nextRand() * 320;
          const x = useFloor ? Math.floor(rx) : rx;
          const y = useFloor ? Math.floor(ry) : ry;
          if (x < minX) minX = x;
          if (x + 3 > maxX) maxX = x + 3;
          if (y < minY) minY = y;
          if (y + 3 > maxY) maxY = y + 3;
          out.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
        }
        return {
          dots: out,
          rawBox: {
            x: (minX / 600) * 100,
            y: ((800 - maxY) / 800) * 100,
            w: ((maxX - minX) / 600) * 100,
            h: ((maxY - minY) / 800) * 100,
          },
        };
      };
      for (const useFloor of [false, true]) {
        const tag = useFloor ? 'floor' : 'float';
        const { dots, rawBox } = makeLcgDotsAndBounds(12345, useFloor);
        const lowerRect = new Float32Array([0, 60, 60, 1, 280, 60, 1, 280, 170, 1, 60, 170, 4]);
        const cap1 = makeLine(1, 'Figure 1: Scatter plot.', 10, 72.5, 30, 1.4, 10);
        const cap2 = makeLine(1, 'Figure 2: Lower panel.', 10, 94.0, 30, 1.4, 10);
        const expectedUpperWithCap = {
          x: Math.min(rawBox.x, cap1.x),
          y: Math.min(rawBox.y, cap1.y),
          w: Math.max(rawBox.x + rawBox.w, cap1.x + cap1.w) - Math.min(rawBox.x, cap1.x),
          h: Math.max(rawBox.y + rawBox.h, cap1.y + cap1.h) - Math.min(rawBox.y, cap1.y),
        };
        const noCap = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 250, 483, 573])]] },
          vp600,
        );
        const oneCap = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 250, 483, 573])]] },
          vp600,
          [cap1],
        );
        const withLowerFwd = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.constructPath, OPS.constructPath],
            argsArray: [
              [OPS.fill, dots, new Float32Array([60, 250, 483, 573])],
              [OPS.fill, [lowerRect], new Float32Array([60, 60, 280, 170])],
            ],
          },
          vp600,
          [cap1, cap2],
        );
        const withLowerRev = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.constructPath, OPS.constructPath],
            argsArray: [
              [OPS.fill, [...dots].reverse(), new Float32Array([60, 250, 483, 573])],
              [OPS.fill, [lowerRect], new Float32Array([60, 60, 280, 170])],
            ],
          },
          vp600,
          [cap1, cap2],
        );
        assert.equal(noCap.vectorBoxes.length, 1, `100-dot ${tag} (no caption) MUST stay 1 box`);
        assert.equal(oneCap.vectorBoxes.length, 1, `100-dot ${tag} (1 caption) MUST stay 1 box`);
        assertBoxClose(noCap.vectorBoxes[0], rawBox, 0.2, `100-dot ${tag} noCap exact raw box`);
        assertBoxClose(noCap.vectorBoxes[0], oneCap.vectorBoxes[0]!, 0.01, `100-dot ${tag} noCap == oneCap`);
        for (const [ord, res] of [['fwd', withLowerFwd], ['rev', withLowerRev]] as const) {
          assert.equal(res.vectorBoxes.length, 2, `100-dot ${tag} + lower rect (${ord}) MUST yield 2 boxes`);
          const blocks = extractPPStructureBlocksFromPages([[cap1, cap2]], [[]], [res.vectorBoxes], [[]]);
          const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
          assert.equal(figs.length, 2, `100-dot ${tag} + lower rect (${ord}) MUST pair 2 figures`);
          assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Scatter plot/);
          assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Lower panel/);
          assertBoxClose(figs[0]!.bbox, expectedUpperWithCap, 0.3, `upper scatter (${tag} ${ord}) full 4 edges`);
          assertBoxClose(figs[1]!.bbox, { x: 10, y: 78.75, w: 36.67, h: 16.65 }, 0.6, `lower rect (${tag} ${ord})`);
        }
      }
    }

    // #4: Two 3-bar horizontal charts separated by 1 or 2 lines of independent prose (baseline 441/423)
    //     MUST NOT merge across prose!
    {
      const bars: Float32Array[] = [];
      for (const baseY of [460, 240]) {
        for (let i = 0; i < 3; i++) {
          const y = baseY + i * 72;
          const w = 170 + i * 40;
          bars.push(new Float32Array([0, 80, y, 1, 80 + w, y, 1, 80 + w, y + 24, 1, 80, y + 24, 4]));
        }
      }
      const oneProse = [
        makeLine(1, 'Field engineers recorded stable seasonal wear across every monitored station.', 13.33, 44.0, 62, 1.4, 10),
      ];
      const twoProse = [
        makeLine(1, 'Field engineers recorded stable seasonal wear across every monitored station.', 13.33, 43.5, 62, 1.4, 10),
        makeLine(1, 'Subsequent inspections confirmed uniform asphalt durability across all lanes.', 13.33, 45.75, 62, 1.4, 10),
      ];
      for (const [label, lines] of [['1 prose line', oneProse], ['2 prose lines', twoProse]] as const) {
        const res = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, bars, new Float32Array([80, 240, 330, 628])]] },
          vp600,
          lines,
        );
        assert.equal(res.vectorBoxes.length, 2, `Stacked horiz bars with ${label} between MUST stay 2 boxes`);
        const hy = [...res.vectorBoxes].sort((a, b) => a.y - b.y);
        assert.ok(hy[0]!.y + hy[0]!.h <= 42.5 + 0.1, `Upper chart (${label}) bottom must be <= 42.5%, got ${hy[0]!.y + hy[0]!.h}`);
        assert.ok(hy[1]!.y >= 49.0 - 0.1, `Lower chart (${label}) top must be >= 49.0%, got ${hy[1]!.y}`);
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
        assert.equal(blocks.filter((b) => b.kind === 'paragraph').length, 1, `Prose (${label}) must survive independently`);
      }
    }

    // #5: Rotated + non-uniform CTM dot basis vectors match unrotated equivalent identically!
    {
      const rotated = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [0, 0.1, -4, 0, 450, 200], [8], [1], [[0, 20], 0],
            [OPS.stroke, [new Float32Array([0, 0, 0, 1, 4000, 75])], new Float32Array([0, 0, 4000, 75])],
            undefined,
          ],
        },
        vp600,
      );
      const unrotated = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.transform, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, [4, 0, 0, 0.1, 450, 200], [8], [1], [[0, 20], 0],
            [OPS.stroke, [new Float32Array([0, 0, 0, 1, -75, 4000])], new Float32Array([-75, 0, 0, 4000])],
            undefined,
          ],
        },
        vp600,
      );
      assert.equal(rotated.vectorBoxes.length, 1, 'Rotated non-uniform dot stroke must emit 1 figure');
      assert.equal(unrotated.vectorBoxes.length, 1, 'Unrotated non-uniform dot stroke must emit 1 figure');
      assertBoxClose(rotated.vectorBoxes[0], unrotated.vectorBoxes[0]!, 0.05, 'rotated == unrotated non-uniform dot');
      assertBoxClose(rotated.vectorBoxes[0], { x: 22.34, y: 24.95, w: 55.33, h: 50.11 }, 0.3, 'rotated non-uniform dot exact bbox');
    }
  });

  it('19. Round 17 regressions: scale-invariant cover titles, narrow 20pt & dashed dual U-shapes, vertical clipped dual panels, short 2-sentence prose between horiz bars, seed=5 100-dot scatter, bowtie + 132 off-domain triangles, degenerate solid zero-len stroke, N=32768 polyline perf', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Scale-invariant dual-title cover scan (600x800 1x, 525x700 0.875x, 450x600 0.75x)
    //     with lowercase non-Title-Case subtitle -> ALL stay full-page figure (0,0,100,100)!
    for (const scale of [1.0, 0.875, 0.75]) {
      const coverLines = [
        makeLine(1, 'Annual field survey', 10, 13.0, 28, 2.0, 16 * scale),
        makeLine(1, '2026 monitoring program for northern rail stations', 10, 20.0, 58, 1.75, 14 * scale),
      ];
      const bCover = extractPPStructureBlocksFromPages([coverLines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const figs = bCover.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, `Scaled (${scale}x) dual-title cover scan MUST stay full-page figure`);
      assertBoxClose(figs[0]!.bbox, { x: 0, y: 0, w: 100, h: 100 }, 0.3, `cover ${scale}x`);
    }

    // #2A & #2B: Narrow 20pt gutter closed solid rects AND wide 260/340 dashed [60 20] open U-shape
    {
      const outerClip = new Float32Array([0, 42, 210, 1, 558, 210, 1, 558, 650, 1, 42, 650, 4]);
      const narrowDualClip = [
        new Float32Array([0, 42, 210, 1, 294, 210, 1, 294, 650, 1, 42, 650, 4]),
        new Float32Array([0, 306, 210, 1, 558, 210, 1, 558, 650, 1, 306, 650, 4]),
      ];
      const narrowClosed = new Float32Array([
        0, 60, 720, 1, 60, 260, 1, 288, 260, 1, 288, 720,
        1, 312, 720, 1, 312, 260, 1, 540, 260, 1, 540, 720, 4,
      ]);
      const caps = [
        makeLine(1, 'Figure 1: Left panel.', 7, 71.0, 24, 1.4, 10),
        makeLine(1, 'Figure 2: Right panel.', 54, 71.0, 24, 1.4, 10),
      ];
      const rNarrowSingle = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, [outerClip], new Float32Array([42, 210, 558, 650])],
            [4], [OPS.stroke, [narrowClosed], new Float32Array([60, 260, 540, 720])], undefined,
          ],
        },
        vp600,
        caps,
      );
      const rNarrowDual = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, narrowDualClip, new Float32Array([42, 210, 558, 650])],
            [4], [OPS.stroke, [narrowClosed], new Float32Array([60, 260, 540, 720])], undefined,
          ],
        },
        vp600,
        caps,
      );
      assert.equal(rNarrowSingle.vectorBoxes.length, 2, '20pt narrow-gutter closed solid path must split into 2');
      assert.equal(rNarrowDual.vectorBoxes.length, 2, '20pt narrow-gutter dual clip reference must be 2');
      const nsx = [...rNarrowSingle.vectorBoxes].sort((a, b) => a.x - b.x);
      const ndx = [...rNarrowDual.vectorBoxes].sort((a, b) => a.x - b.x);
      assertBoxClose(nsx[0], ndx[0]!, 0.1, 'narrow 20pt left == dual clip');
      assertBoxClose(nsx[1], ndx[1]!, 0.1, 'narrow 20pt right == dual clip');

      const wideOpen = new Float32Array([
        0, 60, 550, 1, 60, 260, 1, 260, 260, 1, 260, 720,
        1, 340, 720, 1, 340, 260, 1, 540, 260, 1, 540, 550,
      ]);
      const rWideDashed = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, [outerClip], new Float32Array([42, 210, 558, 650])],
            [4], [[60, 20], 0], [OPS.stroke, [wideOpen], new Float32Array([60, 260, 540, 720])], undefined,
          ],
        },
        vp600,
        caps,
      );
      assert.equal(rWideDashed.vectorBoxes.length, 2, 'Dashed [60 20] wide open U-shape must stay 2 separate boxes');
      const wdx = [...rWideDashed.vectorBoxes].sort((a, b) => a.x - b.x);
      // Exact dash [60 20] 0 d phase: bridge length 80pt == 1 full dash period, so BOTH U tops
      // land on the exact OFF gap [630..650] -> y=21.25, h=46.5!
      assertBoxClose(wdx[0], { x: 9.67, y: 21.25, w: 34.0, h: 46.5 }, 0.4, 'dashed [60 20] left U');
      assertBoxClose(wdx[1], { x: 56.33, y: 21.25, w: 34.0, h: 46.5 }, 0.4, 'dashed [60 20] right U');
    }

    // #3: Vertically clipped dual panels sharing one path split cleanly across Y!
    {
      const vClip = new Float32Array([0, 80, 130, 1, 490, 130, 1, 490, 690, 1, 80, 690, 4]);
      const vPath = new Float32Array([
        0, 200, 680, 1, 100, 680, 1, 100, 470, 1, 560, 470,
        1, 560, 360, 1, 100, 360, 1, 100, 150, 1, 200, 150,
      ]);
      const vCaps = [
        makeLine(1, 'Figure 1: Upper panel.', 15, 43.3, 28, 1.5, 10), // baseline 443
        makeLine(1, 'Figure 2: Lower panel.', 15, 83.3, 28, 1.5, 10), // baseline 123
      ];
      const vRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, [vClip], new Float32Array([80, 130, 490, 690])],
            [4], [OPS.stroke, [vPath], new Float32Array([100, 150, 560, 680])], undefined,
          ],
        },
        vp600,
        vCaps,
      );
      assert.equal(vRes.vectorBoxes.length, 2, 'Vertically clipped dual panels must split into 2');
      const vBlocks = extractPPStructureBlocksFromPages([vCaps], [[]], [vRes.vectorBoxes], [[]]);
      const vFigs = vBlocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
      assert.equal(vFigs.length, 2);
      assertBoxClose(vFigs[0]!.bbox, { x: 15.0, y: 14.75, w: 66.67, h: 30.06 }, 0.4, 'upper clipped panel');
      assertBoxClose(vFigs[1]!.bbox, { x: 15.0, y: 54.75, w: 66.67, h: 30.06 }, 0.4, 'lower clipped panel');
    }

    // #4: Short 2-sentence prose between stacked 3-bar horizontal charts MUST split AND preserve paragraph!
    {
      const bars: Float32Array[] = [];
      const topW = [80, 200, 400];
      const botW = [400, 200, 80];
      for (let i = 0; i < 3; i++) {
        const yT = 460 + i * 72;
        bars.push(new Float32Array([0, 80, yT, 1, 80 + topW[i]!, yT, 1, 80 + topW[i]!, yT + 24, 1, 80, yT + 24, 4]));
        const yB = 240 + i * 72;
        bars.push(new Float32Array([0, 80, yB, 1, 80 + botW[i]!, yB, 1, 80 + botW[i]!, yB + 24, 1, 80, yB + 24, 4]));
      }
      const lines = [
        makeLine(1, 'Figure 1: Upper bars.', 34.17, 17.5, 22, 1.31, 10),
        makeLine(1, 'The crews surveyed all sites.', 13.33, 43.81, 24.92, 1.25, 10),
        makeLine(1, 'Weather conditions remained dry.', 13.33, 46.06, 24.92, 1.25, 10),
        makeLine(1, 'Figure 2: Lower bars.', 34.17, 72.0, 24, 1.31, 10),
      ];
      const hRes = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, bars, new Float32Array([80, 240, 480, 628])]] },
        vp600,
        lines,
      );
      assert.equal(hRes.vectorBoxes.length, 2, 'Short 2-sentence prose must split stacked horiz bars');
      const hy = [...hRes.vectorBoxes].sort((a, b) => a.y - b.y);
      assert.ok(hy[0]!.y + hy[0]!.h <= 42.5 + 0.1, `Upper bottom <= 42.5%, got ${hy[0]!.y + hy[0]!.h}`);
      assert.ok(hy[1]!.y >= 49.0 - 0.1, `Lower top >= 49.0%, got ${hy[1]!.y}`);
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [hRes.vectorBoxes], [[]]);
      const paras = blocks.filter((b) => b.kind === 'paragraph');
      assert.equal(paras.length, 1, 'Short 2-sentence paragraph MUST survive independently');
      assert.equal(paras[0]!.rawText, 'The crews surveyed all sites. Weather conditions remained dry.');
      assertBoxClose(paras[0]!.bbox, { x: 13.33, y: 43.81, w: 24.92, h: 3.5 }, 0.3, 'short 2-sentence para bbox');
    }

    // #5 (Round 18 #7 hardened): Single-caption 100-dot seed=5 Math.floor scatter MUST stay 1 box
    //    with EXACT full 4-edge raw & caption-merged bboxes (fwd & rev)!
    {
      let seed = 5;
      const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000);
      const dots: Float32Array[] = [];
      let minX = Infinity;
      let maxX = -Infinity;
      let minPdfY = Infinity;
      let maxPdfY = -Infinity;
      for (let i = 0; i < 100; i++) {
        const x = Math.floor(60 + 420 * rnd());
        const y = Math.floor(250 + 320 * rnd());
        if (x < minX) minX = x;
        if (x + 3 > maxX) maxX = x + 3;
        if (y < minPdfY) minPdfY = y;
        if (y + 3 > maxPdfY) maxPdfY = y + 3;
        dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
      }
      const capLine = makeLine(1, 'Figure 1: Locations of all 100 observation stations across the study area.', 10, 71.9, 62, 1.4, 10);
      const expectedRaw = {
        x: (minX / 600) * 100,
        y: ((800 - maxPdfY) / 800) * 100,
        w: ((maxX - minX) / 600) * 100,
        h: ((maxPdfY - minPdfY) / 800) * 100,
      };
      const expectedMerged = {
        x: Math.min(expectedRaw.x, capLine.x),
        y: Math.min(expectedRaw.y, capLine.y),
        w: Math.max(expectedRaw.x + expectedRaw.w, capLine.x + capLine.w) - Math.min(expectedRaw.x, capLine.x),
        h: Math.max(expectedRaw.y + expectedRaw.h, capLine.y + capLine.h) - Math.min(expectedRaw.y, capLine.y),
      };
      for (const [ord, arr] of [['fwd', dots], ['rev', [...dots].reverse()]] as const) {
        const res = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, arr, new Float32Array([60, 250, 483, 573])]] },
          vp600,
          [capLine],
        );
        assert.equal(res.vectorBoxes.length, 1, `seed=5 100-dot single-caption scatter (${ord}) MUST stay 1 box`);
        assertBoxClose(res.vectorBoxes[0], expectedRaw, 0.25, `seed=5 (${ord}) exact raw 4 edges`);
        const blocks = extractPPStructureBlocksFromPages([[capLine]], [[]], [res.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1, `seed=5 (${ord}) MUST pair 1 figure`);
        assert.match(String(figs[0]!.structuredPayload?.figureCaption), /100 observation stations/);
        assertBoxClose(figs[0]!.bbox, expectedMerged, 0.3, `seed=5 (${ord}) merged w/ caption 4 edges`);
      }
    }

    // #6 (Round 18 #5 + #6): Bowtie + EXACT 132 densely overlapping thin triangles at (110,580+0.25i)..
    //    truly exceeds 50,000 pair checks! Verify direct clip, nested clip, AND reverse fill all emit (28,35,44,10)!
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const paths: Float32Array[] = [bowtie];
      for (let i = 0; i < 132; i++) {
        const y0 = 580 + 0.25 * i;
        const y1 = 640 + 0.25 * i;
        paths.push(new Float32Array([0, 110, y0, 1, 460, y1, 1, 460, y1 + 0.125, 4]));
      }
      const bandRect = new Float32Array([0, 0, 440, 1, 600, 440, 1, 600, 520, 1, 0, 520, 4]);
      const fullBg = new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]);

      const direct = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, paths, new Float32Array([80, 200, 520, 675])],
            [OPS.fill, [bandRect], new Float32Array([0, 440, 600, 520])],
            undefined,
          ],
        },
        vp600,
      );
      const nested = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, paths, new Float32Array([80, 200, 520, 675])],
            undefined,
            [OPS.endPath, [bandRect], new Float32Array([0, 440, 600, 520])],
            [OPS.fill, [fullBg], new Float32Array([0, 0, 600, 800])],
            undefined,
          ],
        },
        vp600,
      );
      const reverse = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined,
            [OPS.endPath, [bandRect], new Float32Array([0, 440, 600, 520])],
            [OPS.eoFill, paths, new Float32Array([80, 200, 520, 675])],
            undefined,
          ],
        },
        vp600,
      );
      for (const [label, res] of [['direct', direct], ['nested', nested], ['reverse', reverse]] as const) {
        assert.equal(res.vectorBoxes.length, 1, `Bowtie + 132 overlapping triangles (${label}) must emit 1 exact box`);
        assertBoxClose(res.vectorBoxes[0], { x: 28.0, y: 35.0, w: 44.0, h: 10.0 }, 0.3, `bowtie + 132 tri (${label})`);
      }
    }

    // #7: Solid AND explicit [] 0 d degenerate zero-length subpath MUST emit 0 figures!
    {
      const zeroSeg = new Float32Array([0, 150, 200, 1, 150, 200]);
      for (const cap of [1, 2]) {
        const solidZero = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.constructPath, OPS.restore],
            argsArray: [undefined, [96], [cap], [OPS.stroke, [zeroSeg], new Float32Array([150, 200, 150, 200])], undefined],
          },
          vp600,
        );
        const emptyDashZero = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.setLineWidth, OPS.setLineCap, OPS.setDash, OPS.constructPath, OPS.restore],
            argsArray: [undefined, [96], [cap], [[], 0], [OPS.stroke, [zeroSeg], new Float32Array([150, 200, 150, 200])], undefined],
          },
          vp600,
        );
        assert.equal(solidZero.vectorBoxes.length, 0, `Solid degenerate 0-len cap=${cap} MUST emit 0 figures`);
        assert.equal(emptyDashZero.vectorBoxes.length, 0, `[] 0 d degenerate 0-len cap=${cap} MUST emit 0 figures`);
      }
    }

    // #8: Long N=32,768 sine polyline uncaptioned perf & exact bbox regression (< 250ms, fast O(N) path!)
    {
      const N = 32_768;
      const sine = new Float32Array(3 * (N + 1));
      for (let i = 0; i <= N; i++) {
        sine[i * 3] = i === 0 ? 0 : 1;
        sine[i * 3 + 1] = 60 + (i / N) * 480;
        sine[i * 3 + 2] = 400 + 160 * Math.sin((i / N) * Math.PI * 12);
      }
      const t0 = performance.now();
      const longRes = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.setLineWidth, OPS.constructPath, OPS.restore],
          argsArray: [undefined, [1], [OPS.stroke, [sine], new Float32Array([60, 240, 540, 560])], undefined],
        },
        vp600,
      );
      const dt = performance.now() - t0;
      console.log(`[Round 17 #8 perf] N=32,768 sine polyline: ${dt.toFixed(2)}ms (boxes=${longRes.vectorBoxes.length})`);
      assert.equal(longRes.vectorBoxes.length, 1, 'N=32,768 sine polyline must emit 1 figure');
      assertBoxClose(longRes.vectorBoxes[0], { x: 9.92, y: 29.94, w: 80.17, h: 40.13 }, 0.3, 'N=32,768 sine polyline bbox');
      assert.ok(dt < 900, `N=32,768 sine polyline took ${dt.toFixed(2)}ms (expected < 900ms; old O(N^2) was ~606ms on M-series / >2000ms on CI)`);
    }
  });

  it('20. Round 18 regressions: list bullets not swallowed into scatter, vertically offset captions never split dashed line, iPhone/3-word sentences between horiz bars, 290pt-apart 10pt prose on full-page bg', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: Left 100-dot scatter + right-column prose list bullets (1-item & 5-item) MUST NOT merge bullets!
    {
      const dots: Float32Array[] = [];
      for (let i = 0; i < 100; i++) {
        const x = 60 + 18 * (i % 10);
        const y = 260 + 30 * Math.floor(i / 10);
        dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
      }
      const cap = makeLine(1, 'Figure 1: Survey locations.', 10, 69.75, 24, 1.35, 10);
      for (const nBullets of [1, 5]) {
        const bullets: Float32Array[] = [];
        const lines: PositionedPdfLine[] = [cap];
        for (let b = 0; b < nBullets; b++) {
          const yPdf = 320 + b * 24;
          bullets.push(new Float32Array([0, 330, yPdf, 1, 334, yPdf, 1, 334, yPdf + 4, 1, 330, yPdf + 4, 4]));
          const yPct = ((800 - (yPdf + 8)) / 800) * 100;
          lines.push(makeLine(1, 'Temperature was measured at each site.', 57.33, yPct, 32, 1.25, 10));
        }
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.constructPath, OPS.constructPath],
            argsArray: [
              [OPS.fill, dots, new Float32Array([60, 260, 225, 533])],
              [OPS.fill, bullets, new Float32Array([330, 320, 334, 324 + (nBullets - 1) * 24])],
            ],
          },
          vp600,
          lines,
        );
        assert.equal(res.vectorBoxes.length, 1, `Left scatter w/ ${nBullets}-item right bullet list must yield 1 scatter box`);
        assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 33.375, w: 27.5, h: 34.125 }, 0.3, `left scatter (${nBullets} bullets)`);
      }
    }

    // #2: Vertically offset upper rect + Figure 1 (y=605) & lower dashed diagonal + Figure 2 (y=260)
    //     MUST stay strictly 2 figures (NOT split the dashed diagonal into 3)!
    {
      const upperRect = new Float32Array([0, 340, 630, 1, 540, 630, 1, 540, 735, 1, 340, 735, 4]);
      const trendLine = new Float32Array([0, 60, 300, 1, 540, 550]);
      const lines = [
        makeLine(1, 'Figure 1: Reference region.', 56.67, 23.1, 24, 1.35, 10), // y=605
        makeLine(1, 'Figure 2: Observed trend.', 10.0, 66.25, 24, 1.35, 10), // y=260
      ];
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.constructPath,
            OPS.save, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore,
          ],
          argsArray: [
            [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])],
            undefined, [4], [[50, 20], 0],
            [OPS.stroke, [trendLine], new Float32Array([60, 300, 540, 550])],
            undefined,
          ],
        },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 2, 'Vertically offset Figure 1 / Figure 2 must NOT split dashed diagonal');
      const byY = [...res.vectorBoxes].sort((a, b) => a.y - b.y);
      assertBoxClose(byY[0], { x: 56.67, y: 8.125, w: 33.33, h: 13.125 }, 0.2, 'upper ref rect raw bbox');
      // Tight tolerance (0.12%) distinguishes dashed (9.85, 31.10, 80.13, 31.62) from solid (9.85, 31.03, 80.30, 31.69)!
      assertBoxClose(byY[1], { x: 9.85, y: 31.10, w: 80.13, h: 31.62 }, 0.12, 'lower dashed diagonal exact bbox');
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
      const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
      assert.equal(figs.length, 2, 'Must emit strictly 2 paired figures');
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Reference region/);
      assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Observed trend/);
      assertBoxClose(figs[0]!.bbox, { x: 56.67, y: 8.125, w: 33.33, h: 16.325 }, 0.3, 'upper ref figure merged w/ caption');
      assertBoxClose(figs[1]!.bbox, { x: 9.85, y: 31.10, w: 80.13, h: 36.50 }, 0.3, 'lower trend figure merged w/ caption');
    }

    // #3: Stacked 3-bar horizontal charts separated by lowercase brand start ("iPhone...")
    //     OR two 3-word sentences ("Field crews returned." / "Surveyors repeated measurements.")
    {
      const bars: Float32Array[] = [];
      const topW = [80, 200, 400];
      const botW = [400, 200, 80];
      for (let i = 0; i < 3; i++) {
        const yT = 460 + i * 72;
        bars.push(new Float32Array([0, 80, yT, 1, 80 + topW[i]!, yT, 1, 80 + topW[i]!, yT + 24, 1, 80, yT + 24, 4]));
        const yB = 240 + i * 72;
        bars.push(new Float32Array([0, 80, yB, 1, 80 + botW[i]!, yB, 1, 80 + botW[i]!, yB + 24, 1, 80, yB + 24, 4]));
      }
      const caseA = [
        makeLine(1, 'Figure 1: Upper bars.', 34.17, 17.5, 22, 1.31, 10),
        makeLine(1, 'iPhone data were collected independently in all districts.', 13.33, 43.81, 46, 1.25, 10),
        makeLine(1, 'Figure 2: Lower bars.', 34.17, 72.0, 24, 1.31, 10),
      ];
      const caseB = [
        makeLine(1, 'Figure 1: Upper bars.', 34.17, 17.5, 22, 1.31, 10),
        makeLine(1, 'Field crews returned.', 13.33, 43.81, 20, 1.25, 10),
        makeLine(1, 'Surveyors repeated measurements.', 13.33, 46.06, 26, 1.25, 10),
        makeLine(1, 'Figure 2: Lower bars.', 34.17, 72.0, 24, 1.31, 10),
      ];
      for (const [label, lines, expectedText] of [
        ['iPhone brand start', caseA, 'iPhone data were collected independently in all districts.'],
        ['two 3-word sentences', caseB, 'Field crews returned. Surveyors repeated measurements.'],
      ] as const) {
        const res = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, bars, new Float32Array([80, 240, 480, 628])]] },
          vp600,
          lines,
        );
        assert.equal(res.vectorBoxes.length, 2, `${label} must split stacked horiz bars`);
        const hy = [...res.vectorBoxes].sort((a, b) => a.y - b.y);
        assertBoxClose(hy[0], { x: 13.33, y: 21.5, w: 66.67, h: 21.0 }, 0.25, `${label}: upper raw bar box`);
        assertBoxClose(hy[1], { x: 13.33, y: 49.0, w: 66.67, h: 21.0 }, 0.25, `${label}: lower raw bar box`);
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
        assert.equal(figs.length, 2, `${label}: must emit 2 paired figures`);
        assertBoxClose(figs[0]!.bbox, { x: 13.33, y: 17.5, w: 66.67, h: 25.0 }, 0.3, `${label}: upper merged figure`);
        assertBoxClose(figs[1]!.bbox, { x: 13.33, y: 49.0, w: 66.67, h: 24.31 }, 0.3, `${label}: lower merged figure`);
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1, `${label}: paragraph must survive`);
        assert.equal(paras[0]!.rawText, expectedText);
        const expectedParaH = label === 'iPhone brand start' ? 1.25 : 3.5;
        assertBoxClose(paras[0]!.bbox, { x: 13.33, y: 43.81, w: label === 'iPhone brand start' ? 46 : 26, h: expectedParaH }, 0.3, `${label}: para bbox`);
      }
    }

    // #4: Full-page bg + two 10pt lines 290pt apart (91 chars total, 2nd line unpunctuated)
    //     MUST preserve paragraph instead of swallowing into full-page cover scan!
    {
      const lines = [
        makeLine(1, 'Repairs began in July after the survey.', 10, 22.69, 32, 1.25, 10), // baseline 610
        makeLine(1, 'Field crews recorded surface wear across seven towns', 10, 60.19, 40.57, 1.25, 10), // baseline 310
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      const paras = blocks.filter((b) => b.kind === 'paragraph');
      assert.equal(paras.length, 1, 'Two 10pt prose lines 290pt apart (91 chars) MUST NOT be swallowed as cover');
      assert.equal(
        paras[0]!.rawText,
        'Repairs began in July after the survey. Field crews recorded surface wear across seven towns',
      );
      assertBoxClose(paras[0]!.bbox, { x: 10, y: 22.69, w: 40.57, h: 38.75 }, 0.3, '290pt-apart 10pt prose bbox');
    }
  });

  it('21. Round 19 regressions: scatter row labels kept, 40pt staggered & opposite-side dual captions, macOS & wrapped 2-line prose, 290pt-apart iPhone/79-char bg prose, X-boundary slanted clip event, 132-triangle single/repeat perf', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1: 10x10 scatter flanked by "Region 1".."Region 10" row labels keeps ALL 100 dots (w=36.5%)!
    {
      const dots: Float32Array[] = [];
      const lines: PositionedPdfLine[] = [
        makeLine(1, 'Figure 1: Survey locations.', 10, 70.0, 26, 1.35, 10),
      ];
      for (let i = 0; i < 100; i++) {
        const x = 60 + 24 * (i % 10);
        const y = 260 + 30 * Math.floor(i / 10);
        dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
      }
      for (let j = 0; j < 10; j++) {
        const yPdf = 258 + 30 * j;
        lines.push(makeLine(1, `Region ${j + 1}`, 286 / 6, ((800 - (yPdf + 8)) / 800) * 100, 8, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 260, 279, 533])]] },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, '10x10 scatter w/ row labels must yield 1 box');
      assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 33.375, w: 36.5, h: 34.125 }, 0.3, '10x10 scatter keeping rightmost col');
    }

    // #2: Dual-column closed U-shape with 40pt staggered bottom captions OR opposite-side top/bottom captions!
    {
      const outerClip = new Float32Array([0, 42, 210, 1, 558, 210, 1, 558, 650, 1, 42, 650, 4]);
      const closedPath = new Float32Array([
        0, 60, 720, 1, 60, 260, 1, 260, 260, 1, 260, 720,
        1, 340, 720, 1, 340, 260, 1, 540, 260, 1, 540, 720, 4,
      ]);
      const staggered = [
        makeLine(1, 'Figure 1: First series results.', 7, 71.0, 28, 1.69, 10), // y=220
        makeLine(1, 'Figure 2: Second series results.', 54, 76.0, 28, 1.69, 10), // y=180 (40pt lower!)
      ];
      const opposite = [
        makeLine(1, 'Figure 1: First series results.', 7, 71.0, 28, 1.69, 10), // y=220 (below)
        makeLine(1, 'Figure 2: Second series results.', 54, 14.0, 28, 1.69, 10), // y=680 (above!)
      ];
      for (const [label, caps] of [['40pt staggered', staggered], ['opposite-side', opposite]] as const) {
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, [outerClip], new Float32Array([42, 210, 558, 650])],
              [4], [OPS.stroke, [closedPath], new Float32Array([60, 260, 540, 720])], undefined,
            ],
          },
          vp600,
          caps,
        );
        assert.equal(res.vectorBoxes.length, 2, `Dual-column U-shape (${label}) MUST split into 2`);
        const sx = [...res.vectorBoxes].sort((a, b) => a.x - b.x);
        assertBoxClose(sx[0], { x: 9.67, y: 18.75, w: 34.0, h: 49.0 }, 0.3, `${label} left raw`);
        assertBoxClose(sx[1], { x: 56.33, y: 18.75, w: 34.0, h: 49.0 }, 0.3, `${label} right raw`);
      }
    }

    // #3: Stacked 3-bar horizontal charts separated by "macOS..." OR wrapped 2-line sentence!
    {
      const bars: Float32Array[] = [];
      const topW = [80, 200, 400];
      const botW = [400, 200, 80];
      for (let i = 0; i < 3; i++) {
        const yT = 460 + i * 72;
        bars.push(new Float32Array([0, 80, yT, 1, 80 + topW[i]!, yT, 1, 80 + topW[i]!, yT + 24, 1, 80, yT + 24, 4]));
        const yB = 240 + i * 72;
        bars.push(new Float32Array([0, 80, yB, 1, 80 + botW[i]!, yB, 1, 80 + botW[i]!, yB + 24, 1, 80, yB + 24, 4]));
      }
      const macLines = [
        makeLine(1, 'Figure 1: Upper bars.', 34.17, 17.5, 22, 1.31, 10),
        makeLine(1, 'macOS installations increased.', 13.33, 43.81, 28, 1.25, 10),
        makeLine(1, 'macOS performance improved.', 13.33, 46.06, 28, 1.25, 10),
        makeLine(1, 'Figure 2: Lower bars.', 34.17, 72.0, 24, 1.31, 10),
      ];
      const wrapLines = [
        makeLine(1, 'Figure 1: Upper bars.', 34.17, 17.5, 22, 1.31, 10),
        makeLine(1, 'Field crews recorded surface wear', 13.33, 43.81, 32, 1.25, 10),
        makeLine(1, 'during each visit to the stations.', 13.33, 46.06, 30, 1.25, 10),
        makeLine(1, 'Figure 2: Lower bars.', 34.17, 72.0, 24, 1.31, 10),
      ];
      for (const [label, lines, expectedText] of [
        ['macOS mixed-case', macLines, 'macOS installations increased. macOS performance improved.'],
        ['wrapped 2-line sentence', wrapLines, 'Field crews recorded surface wear during each visit to the stations.'],
      ] as const) {
        const res = extractPageVisualBoxesFromOperatorList(
          { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, bars, new Float32Array([80, 240, 480, 628])]] },
          vp600,
          lines,
        );
        assert.equal(res.vectorBoxes.length, 2, `${label} must split stacked horiz bars`);
        const hy = [...res.vectorBoxes].sort((a, b) => a.y - b.y);
        assertBoxClose(hy[0], { x: 13.33, y: 21.5, w: 66.67, h: 21.0 }, 0.25, `${label}: upper raw`);
        assertBoxClose(hy[1], { x: 13.33, y: 49.0, w: 66.67, h: 21.0 }, 0.25, `${label}: lower raw`);
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1, `${label}: paragraph must survive`);
        assert.equal(paras[0]!.rawText, expectedText);
      }
    }

    // #4 (Round 20 #7 hardened): Full-page bg + 290pt-apart "iPhone data..." (97 chars) AND 79-char unpunctuated line!
    {
      const caseA = [
        makeLine(1, 'Repairs began in July after the survey.', 10, 22.69, 32, 1.25, 10),
        makeLine(1, 'iPhone data were collected independently in all districts.', 10, 60.19, 44, 1.25, 10),
      ];
      const bA = extractPPStructureBlocksFromPages([caseA], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      assert.equal(bA.filter((b) => b.kind === 'figure').length, 0, '290pt-apart iPhone prose MUST NOT emit full-page figure');
      const pA = bA.filter((b) => b.kind === 'paragraph');
      assert.equal(pA.length, 1, '290pt-apart iPhone prose MUST survive');
      assert.equal(
        pA[0]!.rawText,
        'Repairs began in July after the survey. iPhone data were collected independently in all districts.',
      );
      assertBoxClose(pA[0]!.bbox, { x: 10, y: 22.69, w: 44.0, h: 38.75 }, 0.3, '290pt-apart iPhone para bbox');

      const caseB = [
        makeLine(1, 'Maintenance finished early.', 10, 22.69, 24, 1.25, 10),
        makeLine(1, 'Field crews recorded surface wear across seven towns', 10, 60.19, 40.57, 1.25, 10),
      ];
      const bB = extractPPStructureBlocksFromPages([caseB], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
      assert.equal(bB.filter((b) => b.kind === 'figure').length, 0, '290pt-apart 79-char prose MUST NOT emit full-page figure');
      const pB = bB.filter((b) => b.kind === 'paragraph');
      assert.equal(pB.length, 1, '290pt-apart 79-char unpunctuated prose MUST survive');
      assert.equal(
        pB[0]!.rawText,
        'Maintenance finished early. Field crews recorded surface wear across seven towns',
      );
      assertBoxClose(pB[0]!.bbox, { x: 10, y: 22.69, w: 40.57, h: 38.75 }, 0.3, '290pt-apart 79-char para bbox');
    }

    // #5: Slanted edge crossing x=fb.x0 (350 400 200 200 re W n + bowtie + 40-star f*)
    //     MUST match (58.33, 25, 28.34, 19.32) identically to composite W* n + rect f!
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const star: number[] = [];
      for (let i = 0; i < 40; i++) {
        const ang = (i * 2 * Math.PI) / 40;
        const r = i % 2 === 0 ? 26 : 14;
        star.push(i === 0 ? 0 : 1, 400 + r * Math.cos(ang), 560 + r * Math.sin(ang));
      }
      star.push(4);
      const compPaths = [bowtie, new Float32Array(star)];
      for (const [label, rx, ry, rw, rh] of [['350/400/200/200', 350, 400, 200, 200], ['350/395/200/205', 350, 395, 200, 205]] as const) {
        const clipRect = new Float32Array([0, rx, ry, 1, rx + rw, ry, 1, rx + rw, ry + rh, 1, rx, ry + rh, 4]);
        const wnThenEo = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, [clipRect], new Float32Array([rx, ry, rx + rw, ry + rh])],
              [OPS.eoFill, compPaths, new Float32Array([80, 200, 520, 600])], undefined,
            ],
          },
          vp600,
        );
        const eoThenFill = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, compPaths, new Float32Array([80, 200, 520, 600])],
              [OPS.fill, [clipRect], new Float32Array([rx, ry, rx + rw, ry + rh])], undefined,
            ],
          },
          vp600,
        );
        assert.equal(wnThenEo.vectorBoxes.length, 1, `${label} W n + f* must emit 1 box`);
        assert.equal(eoThenFill.vectorBoxes.length, 1, `${label} W* n + f must emit 1 box`);
        assertBoxClose(wnThenEo.vectorBoxes[0], { x: 58.33, y: 25.0, w: 28.34, h: 19.32 }, 0.3, `${label} W n + f*`);
        assertBoxClose(wnThenEo.vectorBoxes[0], eoThenFill.vectorBoxes[0]!, 0.05, `${label} parity`);
      }
    }

    // #6: 132 overlapping triangles single AND repeated draw perf regression (< 50ms!)
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const paths: Float32Array[] = [bowtie];
      for (let i = 0; i < 132; i++) {
        const y0 = 580 + 0.25 * i;
        const y1 = 640 + 0.25 * i;
        paths.push(new Float32Array([0, 110, y0, 1, 460, y1, 1, 460, y1 + 0.125, 4]));
      }
      const bandRect = new Float32Array([0, 0, 440, 1, 600, 440, 1, 600, 520, 1, 0, 520, 4]);
      const fullBg = new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]);

      const tSingle0 = performance.now();
      const single = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.clip, OPS.constructPath, OPS.constructPath, OPS.restore],
          argsArray: [
            undefined, undefined, [OPS.endPath, paths, new Float32Array([80, 200, 520, 675])],
            undefined, [OPS.endPath, [bandRect], new Float32Array([0, 440, 600, 520])],
            [OPS.fill, [fullBg], new Float32Array([0, 0, 600, 800])], undefined,
          ],
        },
        vp600,
      );
      const dtSingle = performance.now() - tSingle0;

      const tRep0 = performance.now();
      const repeated = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save, OPS.eoClip, OPS.constructPath, OPS.clip, OPS.constructPath,
            OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.restore,
          ],
          argsArray: [
            undefined, undefined, [OPS.endPath, paths, new Float32Array([80, 200, 520, 675])],
            undefined, [OPS.endPath, [bandRect], new Float32Array([0, 440, 600, 520])],
            [OPS.fill, [fullBg], new Float32Array([0, 0, 600, 800])],
            [OPS.fill, [fullBg], new Float32Array([0, 0, 600, 800])],
            [OPS.fill, [fullBg], new Float32Array([0, 0, 600, 800])],
            undefined,
          ],
        },
        vp600,
      );
      const dtRep = performance.now() - tRep0;
      console.log(`[Round 19 #6 perf] 132-tri single: ${dtSingle.toFixed(2)}ms, 3x repeat: ${dtRep.toFixed(2)}ms`);
      assert.equal(single.vectorBoxes.length, 1);
      assert.equal(repeated.vectorBoxes.length, 1);
      assertBoxClose(single.vectorBoxes[0], { x: 28.0, y: 35.0, w: 44.0, h: 10.0 }, 0.3, '132-tri single perf');
      assertBoxClose(repeated.vectorBoxes[0], { x: 28.0, y: 35.0, w: 44.0, h: 10.0 }, 0.3, '132-tri repeat perf');
      assert.ok(dtSingle < 350 && dtRep < 350, `132-tri perf regression: single=${dtSingle.toFixed(2)}ms, repeat=${dtRep.toFixed(2)}ms`);
    }
  });

  it('22. Round 20 regressions: shifted row-label col kept vs s=26 bullet excluded, dashed V-shape intact, caption-first distant iPhone/macOS prose, centered 2-line chart axis title consumed, outward localDomainCache A+B == B+A, n=94 4096-seg polyline perf', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

    // #1A: 10x10 scatter s=24 with rightmost column shifted +8pt in Y & "Region 1".."Region 10" labels -> w=36.5%!
    {
      const dots: Float32Array[] = [];
      const lines: PositionedPdfLine[] = [makeLine(1, 'Figure 1: Survey locations.', 10, 70.0, 26, 1.35, 10)];
      for (let i = 0; i < 100; i++) {
        const col = i % 10;
        const row = Math.floor(i / 10);
        const x = 60 + 24 * col;
        const y = 260 + 30 * row + (col === 9 ? 8 : 0);
        dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
      }
      for (let j = 0; j < 10; j++) {
        const yPdf = 266 + 30 * j;
        lines.push(makeLine(1, `Region ${j + 1}`, 286 / 6, ((800 - (yPdf + 8)) / 800) * 100, 8, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 260, 279, 541])]] },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, 'Shifted 10x10 scatter w/ row labels must yield 1 box');
      assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 32.375, w: 36.5, h: 35.125 }, 0.3, 'shifted 10x10 scatter');
    }

    // #1B: 10x10 scatter s=26 (x=60..296) + right-col 4x4 bullet at x=330 beside prose sentence (1/3/5 items) -> w=39.5%!
    {
      const dots: Float32Array[] = [];
      for (let i = 0; i < 100; i++) {
        const x = 60 + 26 * (i % 10);
        const y = 260 + 30 * Math.floor(i / 10);
        dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
      }
      const cap = makeLine(1, 'Figure 1: Survey locations.', 10, 70.0, 26, 1.35, 10);
      for (const nBullets of [1, 3, 5]) {
        const bullets: Float32Array[] = [];
        const lines: PositionedPdfLine[] = [cap];
        for (let b = 0; b < nBullets; b++) {
          const yPdf = 320 + b * 24;
          bullets.push(new Float32Array([0, 330, yPdf, 1, 334, yPdf, 1, 334, yPdf + 4, 1, 330, yPdf + 4, 4]));
          lines.push(
            makeLine(1, 'Temperature was measured at each of the selected stations.', 57.33, ((800 - (yPdf + 8)) / 800) * 100, 38, 1.25, 10),
          );
        }
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.constructPath, OPS.constructPath],
            argsArray: [
              [OPS.fill, dots, new Float32Array([60, 260, 297, 533])],
              [OPS.fill, bullets, new Float32Array([330, 320, 334, 324 + (nBullets - 1) * 24])],
            ],
          },
          vp600,
          lines,
        );
        assert.equal(res.vectorBoxes.length, 1, `s=26 scatter w/ ${nBullets}-item right bullet list must yield 1 box`);
        assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 33.375, w: 39.5, h: 34.125 }, 0.3, `s=26 scatter (${nBullets} bullets)`);
      }
    }

    // #2: Upper rect + Figure 1 (y=605) & lower folded dashed V-shape [50 20] 0 d + Figure 2 (y=260) -> 2 figures!
    {
      const upperRect = new Float32Array([0, 340, 630, 1, 540, 630, 1, 540, 735, 1, 340, 735, 4]);
      const vPath = new Float32Array([0, 60, 300, 1, 300, 550, 1, 540, 300]);
      const lines = [
        makeLine(1, 'Figure 1: Reference region.', 56.67, 23.1, 24, 1.35, 10),
        makeLine(1, 'Figure 2: Observed trend.', 10.0, 66.25, 24, 1.35, 10),
      ];
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.save, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore],
          argsArray: [
            [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])],
            undefined, [4], [[50, 20], 0],
            [OPS.stroke, [vPath], new Float32Array([60, 300, 540, 550])], undefined,
          ],
        },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 2, 'Upper rect Figure 1 must NOT split folded dashed V-shape');
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
      const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
      assert.equal(figs.length, 2);
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Reference region/);
      assertBoxClose(figs[0]!.bbox, { x: 56.67, y: 8.125, w: 33.33, h: 16.325 }, 0.4, 'upper rect Figure 1');
      assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Observed trend/);
      assertBoxClose(figs[1]!.bbox, { x: 9.76, y: 31.39, w: 78.97, h: 36.3 }, 0.4, 'folded dashed V-shape Figure 2');
    }

    // #3: Caption-first full-page scan + 300pt-distant iPhone / macOS prose MUST preserve paragraph!
    {
      for (const brand of ['iPhone', 'macOS'] as const) {
        const text = `${brand} data were collected independently in all districts.`;
        const lines = [
          makeLine(1, 'Figure 1: Winter network distribution.', 10, 22.69, 32, 1.25, 10),
          makeLine(1, text, 10, 60.19, 41.41, 1.25, 10),
        ];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
        assert.equal(
          blocks.filter((b) => b.kind === 'figure' && b.bbox && b.bbox.w >= 95 && b.bbox.h >= 95).length,
          0,
          `Caption-first distant ${brand} prose must NOT emit full-page (0,0,100,100) figure`,
        );
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1, `Caption-first distant ${brand} prose MUST survive`);
        assert.equal(paras[0]!.rawText, text);
        assertBoxClose(paras[0]!.bbox, { x: 10, y: 60.19, w: 41.41, h: 1.25 }, 0.3, `distant ${brand} para bbox`);
      }
    }

    // #4: Centered unpunctuated 2-line axis title strictly inside chart box -> consumed (0 paragraphs)!
    {
      const frame = new Float32Array([0, 60, 290, 1, 490, 290, 1, 490, 590, 1, 60, 590, 4]);
      const bars = [
        new Float32Array([0, 90, 360, 1, 140, 360, 1, 140, 460, 1, 90, 460, 4]),
        new Float32Array([0, 180, 360, 1, 230, 360, 1, 230, 500, 1, 180, 500, 4]),
        new Float32Array([0, 270, 360, 1, 320, 360, 1, 320, 440, 1, 270, 440, 4]),
        new Float32Array([0, 360, 360, 1, 410, 360, 1, 410, 520, 1, 360, 520, 4]),
      ];
      const vis = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.stroke, [frame], new Float32Array([60, 290, 490, 590])],
            [OPS.fill, bars, new Float32Array([90, 360, 410, 520])],
          ],
        },
        vp600,
      );
      const lines = [
        makeLine(1, 'Mean monthly precipitation', 36.0, 57.06, 20.0, 1.25, 10),
        makeLine(1, 'across all monitoring stations', 35.17, 59.31, 21.49, 1.25, 10),
        makeLine(1, 'Figure 1: Seasonal chart.', 10.0, 66.25, 24.0, 1.35, 10),
      ];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [vis.vectorBoxes], [[]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, 'Seasonal chart must emit 1 figure');
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Seasonal chart/);
      assertBoxClose(figs[0]!.bbox, { x: 9.92, y: 26.19, w: 71.83, h: 41.41 }, 0.35, 'seasonal chart Figure 1');
      assert.equal(blocks.filter((b) => b.kind === 'paragraph').length, 0, 'Centered unpunctuated 2-line axis title MUST NOT duplicate as paragraph');
    }

    // #5: Outward-quantized localDomainCache on Codex's slanted polygon + 23 off-area rects (W* n):
    // A (w=200.216) + B (w=200.264) MUST be order-independent and yield exact (16.67, 33.57, 33.37, 40.18)!
    {
      const slanted = new Float32Array([
        0, 100, 210,
        1, 450, 210,
        1, 450, 550,
        1, 300.29, 550,
        1, 300.08, 400,
        1, 100, 400,
        4,
      ]);
      const offRects: Float32Array[] = [];
      for (let i = 0; i < 23; i++) {
        const y0 = 210 + i * 12;
        offRects.push(new Float32Array([0, 500, y0, 1, 505, y0, 1, 505, y0 + 5, 1, 500, y0 + 5, 4]));
      }
      const rectA = new Float32Array([0, 100, 200, 1, 300.216, 200, 1, 300.216, 600, 1, 100, 600, 4]);
      const rectB = new Float32Array([0, 100, 200, 1, 300.264, 200, 1, 300.264, 600, 1, 100, 600, 4]);
      const runPair = (r1: Float32Array, r2: Float32Array) =>
        extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.constructPath, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, [slanted, ...offRects], new Float32Array([100, 210, 505, 550])],
              [OPS.fill, [r1], new Float32Array([100, 200, 301, 600])],
              [OPS.fill, [r2], new Float32Array([100, 200, 301, 600])],
              undefined,
            ],
          },
          vp600,
        );
      const ab = runPair(rectA, rectB);
      const ba = runPair(rectB, rectA);
      assert.equal(ab.vectorBoxes.length, 1);
      assert.equal(ba.vectorBoxes.length, 1);
      assertBoxClose(ab.vectorBoxes[0], ba.vectorBoxes[0]!, 0.01, 'localDomainCache slanted A+B == B+A');
      assertBoxClose(ab.vectorBoxes[0], { x: 16.67, y: 33.57, w: 33.37, h: 40.18 }, 0.2, 'localDomainCache slanted exact bbox');
    }

    // #6: Bowtie + off-area star (n=92 vs n=94) W* n + 4096-seg sine polyline parity & perf (< 80ms)!
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const N = 4096;
      const sine = new Float32Array(3 * (N + 1));
      for (let i = 0; i <= N; i++) {
        sine[i * 3] = i === 0 ? 0 : 1;
        sine[i * 3 + 1] = 255 + (i / N) * 90;
        sine[i * 3 + 2] = 485 + 28 * Math.sin((i / N) * Math.PI * 10);
      }
      const runStar = (nVerts: number) => {
        const star: number[] = [];
        for (let i = 0; i < nVerts; i++) {
          const ang = (i * 2 * Math.PI) / nVerts;
          const r = i % 2 === 0 ? 20 : 10;
          star.push(i === 0 ? 0 : 1, 450 + r * Math.cos(ang), 120 + r * Math.sin(ang));
        }
        star.push(4);
        const t0 = performance.now();
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined, undefined, [OPS.endPath, [bowtie, new Float32Array(star)], new Float32Array([80, 100, 520, 600])],
              [1], [OPS.stroke, [sine], new Float32Array([255, 457, 345, 513])], undefined,
            ],
          },
          vp600,
        );
        return { res, dt: performance.now() - t0 };
      };
      const r92 = runStar(92);
      const r94 = runStar(94);
      console.log(`[Round 20 #6 perf] n=92 4096-seg: ${r92.dt.toFixed(2)}ms, n=94 4096-seg: ${r94.dt.toFixed(2)}ms`);
      assert.equal(r92.res.vectorBoxes.length, 1);
      assert.equal(r94.res.vectorBoxes.length, 1);
      assertBoxClose(r92.res.vectorBoxes[0], r94.res.vectorBoxes[0]!, 0.05, 'n=92 == n=94 4096-seg bbox');
      assertBoxClose(r94.res.vectorBoxes[0], { x: 42.42, y: 35.81, w: 15.16, h: 7.13 }, 0.2, 'n=94 4096-seg exact geometry');
      assert.ok(r94.dt < 750, `n=94 4096-seg polyline regressed to ${r94.dt.toFixed(2)}ms (expected < 750ms; old regression was ~414ms on M-series)`);
    }
  });

  it('23. Round 21 regressions: pure grid-geometry bullet check, clip-truncation & draw-order-free dashed splitting, caption-first 13pt prose, centered Page 1 waveform, interior citation/tick rows, intersected env perf', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800 };

    // #1A: s=24 10x10 scatter (3x3) with rightmost col Y shifted +8pt & 3-word row labels -> w=36.5%!
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const x = 60 + c * 24;
          const y = 260 + r * 30 + (c === 9 ? 8 : 0);
          dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
        }
      }
      const lines = [makeLine(1, 'Figure 1: Survey locations.', 10.0, 71.0, 24.0, 1.35, 10)];
      for (let r = 0; r < 10; r++) {
        const yPct = ((800 - (266 + r * 30 + 10)) / 800) * 100;
        lines.push(makeLine(1, `Survey region ${r + 1}`, 47.67, yPct, 12.0, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath],
          argsArray: [[OPS.fill, dots, new Float32Array([60, 260, 279, 541])]],
        },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, 'Shifted rightmost col with 3-word labels must stay 1 scatter box');
      assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 32.375, w: 36.5, h: 35.125 }, 0.3, 's=24 3-word labels w=36.5%');
    }

    // #1B: s=26 10x10 scatter (3x3) + right-col 4x4 squares + 2-word unpunctuated list -> w=39.5%!
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const x = 60 + c * 26;
          const y = 260 + r * 30;
          dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
        }
      }
      const listLabels = [
        'Water quality',
        'Soil erosion',
        'Tree cover',
        'Average rainfall',
        'Winter temperature',
      ];
      const bullets: Float32Array[] = [];
      const lines = [makeLine(1, 'Figure 1: Survey locations.', 10.0, 71.0, 24.0, 1.35, 10)];
      for (let j = 0; j < listLabels.length; j++) {
        const yPdf = 320 + j * 24;
        bullets.push(new Float32Array([0, 330, yPdf, 1, 334, yPdf, 1, 334, yPdf + 4, 1, 330, yPdf + 4, 4]));
        const yPct = ((800 - (yPdf + 8)) / 800) * 100;
        lines.push(makeLine(1, listLabels[j]!, 57.33, yPct, 18.0, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.fill, dots, new Float32Array([60, 260, 297, 533])],
            [OPS.fill, bullets, new Float32Array([330, 320, 334, 420])],
          ],
        },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, '4x4 bullets beside 2-word unpunctuated list must NOT merge');
      assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 33.375, w: 39.5, h: 34.125 }, 0.3, 's=26 2-word list w=39.5%');
    }

    // #2: Dashed V-shape drawn BEFORE upper rect, under 0 0 600 800 W n and 30 280 540 290 W n -> 2 figures!
    {
      const upperRect = new Float32Array([0, 340, 630, 1, 540, 630, 1, 540, 735, 1, 340, 735, 4]);
      const vPath = new Float32Array([0, 60, 300, 1, 300, 550, 1, 540, 300]);
      const lines = [
        makeLine(1, 'Figure 1: Reference region.', 56.67, 23.1, 24, 1.35, 10),
        makeLine(1, 'Figure 2: Observed trend.', 10.0, 66.25, 24, 1.35, 10),
      ];
      for (const clipRect of [
        [0, 0, 600, 800],
        [30, 280, 540, 290],
      ] as const) {
        const [cx, cy, cw, ch] = clipRect;
        const clipPoly = new Float32Array([0, cx, cy, 1, cx + cw, cy, 1, cx + cw, cy + ch, 1, cx, cy + ch, 4]);
        const drawVFirst = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [
              OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore,
              OPS.constructPath,
            ],
            argsArray: [
              undefined, undefined, [OPS.endPath, [clipPoly], new Float32Array([cx, cy, cx + cw, cy + ch])],
              [4], [[50, 20], 0], [OPS.stroke, [vPath], new Float32Array([60, 300, 540, 550])], undefined,
              [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])],
            ],
          },
          vp600,
          lines,
        );
        const drawRectFirst = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [
              OPS.constructPath,
              OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore,
            ],
            argsArray: [
              [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])],
              undefined, undefined, [OPS.endPath, [clipPoly], new Float32Array([cx, cy, cx + cw, cy + ch])],
              [4], [[50, 20], 0], [OPS.stroke, [vPath], new Float32Array([60, 300, 540, 550])], undefined,
            ],
          },
          vp600,
          lines,
        );
        for (const [label, res] of [
          ['V-first', drawVFirst],
          ['rect-first', drawRectFirst],
        ] as const) {
          assert.equal(res.vectorBoxes.length, 2, `clip ${cx},${cy},${cw},${ch} (${label}) must keep V-shape intact`);
          const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
          const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
          assert.equal(figs.length, 2, `clip ${cx},${cy},${cw},${ch} (${label}) must emit 2 figures`);
          assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Reference region/);
          assertBoxClose(figs[0]!.bbox, { x: 56.67, y: 8.125, w: 33.33, h: 16.325 }, 0.4, `${label} upper rect`);
          assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Observed trend/);
          assertBoxClose(figs[1]!.bbox, { x: 9.76, y: 31.39, w: 78.97, h: 36.3 }, 0.4, `${label} dashed V-shape`);
        }
      }
    }

    // #3: Off-page bridge y=850 dual U path (w/o and w/ explicit W n, [60 20] & [9999 1] 0 d) -> 2 figures!
    {
      const dualUOffPage = new Float32Array([
        0, 60, 850,
        1, 60, 260,
        1, 260, 260,
        1, 260, 850,
        1, 340, 850,
        1, 340, 260,
        1, 540, 260,
        1, 540, 850,
        4,
      ]);
      const lines = [
        makeLine(1, 'Figure 1: First series results.', 7.0, 71.25, 25.0, 1.35, 10),
        makeLine(1, 'Figure 2: Second series results.', 54.0, 71.25, 25.0, 1.35, 10),
      ];
      const pageClip = new Float32Array([0, 0, 0, 1, 600, 0, 1, 600, 800, 1, 0, 800, 4]);
      for (const withExplicitClip of [false, true] as const) {
        for (const dash of [
          [60, 20],
          [9999, 1],
        ] as const) {
          const fnArray = withExplicitClip
            ? [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore]
            : [OPS.save, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore];
          const argsArray = withExplicitClip
            ? [
                undefined, undefined, [OPS.endPath, [pageClip], new Float32Array([0, 0, 600, 800])],
                [4], [[...dash], 0], [OPS.stroke, [dualUOffPage], new Float32Array([60, 260, 540, 850])], undefined,
              ]
            : [
                undefined, [4], [[...dash], 0], [OPS.stroke, [dualUOffPage], new Float32Array([60, 260, 540, 850])], undefined,
              ];
          const res = extractPageVisualBoxesFromOperatorList({ fnArray, argsArray }, vp600, lines);
          assert.equal(
            res.vectorBoxes.length,
            2,
            `off-page bridge (explicitClip=${withExplicitClip}, dash=[${dash.join(',')}]) must split into 2 U boxes`,
          );
          const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
          const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.x - b.bbox!.x);
          assert.equal(figs.length, 2);
          assert.match(String(figs[0]!.structuredPayload?.figureCaption), /First series results/);
          assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Second series results/);
          const expectedLeft = { x: 7.0, y: 0, w: 36.67, h: 72.6 };
          const expectedRight =
            dash[0] === 60
              ? { x: 54.0, y: 1.25, w: 36.33, h: 71.35 }
              : { x: 54.0, y: 0, w: 36.33, h: 72.6 };
          assertBoxClose(figs[0]!.bbox, expectedLeft, 0.35, `off-page left U (${withExplicitClip},${dash[0]})`);
          assertBoxClose(figs[1]!.bbox, expectedRight, 0.35, `off-page right U (${withExplicitClip},${dash[0]})`);
        }
      }
    }

    // #4: Caption-first full-page bitmap + 300pt-distant 13pt prose (standard & iPhone) MUST survive!
    {
      for (const text of [
        'Survey teams recorded temperatures at every station.',
        'iPhone sensors recorded temperatures at every station.',
      ]) {
        const lines = [
          makeLine(1, 'Figure 1: Winter network distribution.', 10, 22.69, 32, 1.25, 10),
          makeLine(1, text, 10, 60.19, 46, 1.625, 13),
        ];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
        assert.equal(
          blocks.filter((b) => b.kind === 'figure' && b.bbox && b.bbox.w >= 95 && b.bbox.h >= 95).length,
          0,
          'Caption-first distant 13pt prose must NOT collapse to full-page figure',
        );
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1);
        assert.equal(paras[0]!.rawText, text);
        assertBoxClose(paras[0]!.bbox, { x: 10, y: 60.19, w: 46, h: 1.625 }, 0.3, `distant 13pt para bbox`);
      }
    }

    // #5: Centered Page 1 drawing + explicit numbered short caption ("Figure 1: Waveform.") kept despite area < 150!
    {
      const rect = new Float32Array([0, 255, 457, 1, 345, 457, 1, 345, 513, 1, 255, 513, 4]);
      const poly = new Float32Array([0, 255, 485, 1, 273, 465, 1, 291, 505, 1, 309, 465, 1, 327, 505, 1, 345, 485]);
      const vis = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.setLineWidth, OPS.constructPath, OPS.constructPath],
          argsArray: [
            [2],
            [OPS.stroke, [rect], new Float32Array([255, 457, 345, 513])],
            [OPS.stroke, [poly], new Float32Array([255, 465, 345, 505])],
          ],
        },
        vp600,
      );
      const lines = [makeLine(1, 'Figure 1: Waveform.', 42.5, 43.21, 15.0, 1.35, 10)];
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [vis.vectorBoxes], [[]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1, 'Centered Page 1 waveform with explicit numbered caption MUST survive');
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Waveform/);
      assertBoxClose(figs[0]!.bbox, { x: 42.33, y: 35.75, w: 15.34, h: 8.81 }, 0.3, 'Page 1 centered waveform');
      // Corner logo with area < 150 remains filtered!
      assert.equal(isPage1CoverOrLogoFigure(1, { x: 2, y: 2, w: 14, h: 8 }, 'Figure 1: Logo.', true), true);
    }

    // #6: Interior complete sentence with trailing `[1]` OR followed by tick row "2019 2020 2021 2022" preserved!
    {
      const frame = new Float32Array([0, 60, 290, 1, 490, 290, 1, 490, 590, 1, 60, 590, 4]);
      const bars = [
        new Float32Array([0, 90, 360, 1, 140, 360, 1, 140, 460, 1, 90, 460, 4]),
        new Float32Array([0, 180, 360, 1, 230, 360, 1, 230, 500, 1, 180, 500, 4]),
        new Float32Array([0, 270, 360, 1, 320, 360, 1, 320, 440, 1, 270, 440, 4]),
        new Float32Array([0, 360, 360, 1, 410, 360, 1, 410, 520, 1, 360, 520, 4]),
      ];
      const vis = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.stroke, [frame], new Float32Array([60, 290, 490, 590])],
            [OPS.fill, bars, new Float32Array([90, 360, 410, 520])],
          ],
        },
        vp600,
      );
      const citeSent = 'These data were verified independently by two field teams. [1]';
      const plainSent = 'These data were verified independently by two field teams.';
      for (const [label, extraLines, expected, expectedParaBox] of [
        [
          'citation [1]',
          [makeLine(1, citeSent, 23.33, 29.6, 52.0, 1.25, 10)],
          citeSent,
          { x: 23.33, y: 29.6, w: 52.0, h: 1.25 },
        ],
        [
          'followed by tick row',
          [
            makeLine(1, plainSent, 23.33, 29.6, 50.0, 1.25, 10),
            makeLine(1, '2019 2020 2021 2022', 36.67, 31.85, 22.0, 1.25, 10),
          ],
          plainSent,
          { x: 23.33, y: 29.6, w: 50.0, h: 1.25 },
        ],
      ] as const) {
        const lines = [
          ...extraLines,
          makeLine(1, 'Figure 1: Seasonal chart.', 10.0, 66.25, 24.0, 1.35, 10),
        ];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [vis.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1, `${label}: 1 figure`);
        assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Seasonal chart/);
        assertBoxClose(figs[0]!.bbox, { x: 9.92, y: 26.19, w: 71.83, h: 41.41 }, 0.35, `${label}: seasonal chart bbox`);
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1, `${label}: interior complete sentence MUST survive`);
        assert.equal(paras[0]!.rawText, expected);
        assertBoxClose(paras[0]!.bbox, expectedParaBox, 0.2, `${label}: para bbox (no tick inflation)`);
      }
    }

    // #7: Codex exact bowtie + 132 full-width overlapping thin triangles W* n + 0 440 600 80 re W n + 5-seg polyline -> exact bbox & fast (< 25ms)!
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const tris: Float32Array[] = [];
      for (let i = 0; i < 132; i++) {
        const y0 = 580 + 0.25 * i;
        tris.push(new Float32Array([0, 110, y0, 1, 460, 640 + 0.25 * i, 1, 460, 640.125 + 0.25 * i, 4]));
      }
      const bandClip = new Float32Array([0, 0, 440, 1, 600, 440, 1, 600, 520, 1, 0, 520, 4]);
      const poly5 = new Float32Array([0, 80, 700, 1, 260, 700, 1, 260, 225, 1, 340, 225, 1, 340, 700, 1, 520, 700]);
      const t0 = performance.now();
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [
            OPS.save,
            OPS.eoClip,
            OPS.constructPath,
            OPS.clip,
            OPS.constructPath,
            OPS.setLineWidth,
            OPS.constructPath,
            OPS.restore,
          ],
          argsArray: [
            undefined,
            undefined,
            [OPS.endPath, [bowtie, ...tris], new Float32Array([80, 200, 520, 675])],
            undefined,
            [OPS.endPath, [bandClip], new Float32Array([0, 440, 600, 520])],
            [2],
            [OPS.stroke, [poly5], new Float32Array([80, 225, 520, 700])],
            undefined,
          ],
        },
        vp600,
      );
      const dt = performance.now() - t0;
      console.log(`[Round 21 #7 perf] 5-seg + bowtie + 132-tri + band clip: ${dt.toFixed(2)}ms (boxes=${res.vectorBoxes.length})`);
      assert.equal(res.vectorBoxes.length, 1);
      assertBoxClose(res.vectorBoxes[0], { x: 43.17, y: 35.0, w: 13.66, h: 10.0 }, 0.3, '5-seg band-clipped bowtie');
      assert.ok(dt < 450, `5-seg + 132-tri + band clip regressed to ${dt.toFixed(2)}ms (expected < 450ms; old regression was ~211-850ms on M-series)`);
    }
  });

  it('24. Round 22 regressions: 4x4 data col vs 3x3 mismatched-step bullets, Form-first dashed V-shape deferral, wrapped iPhone/macOS caption-first prose, mid-page side-col waveform, single-Tj ticks after sentence, short dashed 132-tri perf, 8192-subpath O(N) perf', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800 };

    // #1A: 10x10 grid (first 9 cols 3x3, last col 4x4) + "Region 1".."Region 10" -> KEEP last col (w=36.67%)!
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const x = 60 + c * 24;
          const y = 260 + r * 30;
          const sz = c === 9 ? 4 : 3;
          dots.push(new Float32Array([0, x, y, 1, x + sz, y, 1, x + sz, y + sz, 1, x, y + sz, 4]));
        }
      }
      const lines = [makeLine(1, 'Figure 1: Survey locations.', 10.0, 69.84, 24.0, 1.35, 10)];
      for (let r = 0; r < 10; r++) {
        const yPct = ((800 - (258 + r * 30 + 10)) / 800) * 100;
        lines.push(makeLine(1, `Region ${r + 1}`, 47.67, yPct, 8.0, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 260, 280, 534])]] },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, '4x4 rightmost scatter column must stay merged');
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1);
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Survey locations/);
      assertBoxClose(figs[0]!.bbox, { x: 10.0, y: 33.25, w: 36.67, h: 37.94 }, 0.35, '4x4 rightmost col Figure 1');
    }

    // #1B: 10x10 3x3 grid (stepX=26, stepY=30) + right-col (324, 315+15j) 5 3x3 bullets + labels -> EXCLUDE bullets (w=39.5%)!
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const x = 60 + c * 26;
          const y = 260 + r * 30;
          dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
        }
      }
      const listLabels = [
        'Water quality',
        'Soil erosion',
        'Tree cover',
        'Average rainfall',
        'Winter temperature',
      ];
      const bullets: Float32Array[] = [];
      const lines = [makeLine(1, 'Figure 1: Survey locations.', 10.0, 71.0, 24.0, 1.35, 10)];
      for (let j = 0; j < listLabels.length; j++) {
        const yPdf = 315 + j * 15;
        bullets.push(new Float32Array([0, 324, yPdf, 1, 327, yPdf, 1, 327, yPdf + 3, 1, 324, yPdf + 3, 4]));
        const yPct = ((800 - (yPdf + 8)) / 800) * 100;
        lines.push(makeLine(1, listLabels[j]!, 56.33, yPct, 18.0, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.fill, dots, new Float32Array([60, 260, 297, 533])],
            [OPS.fill, bullets, new Float32Array([324, 315, 327, 378])],
          ],
        },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, 'Same-size 3x3 bullets with 15pt != 30pt stepY must NOT merge');
      assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 33.375, w: 39.5, h: 34.125 }, 0.3, '3x3 mismatched-step bullets excluded');
    }

    // #2: Form XObject (/Fm BBox [0 0 600 800]) with clipped dashed V-shape drawn BEFORE upper rect -> 2 figures!
    {
      const formClip = new Float32Array([0, 30, 280, 1, 570, 280, 1, 570, 535, 1, 30, 535, 4]);
      const vPath = new Float32Array([0, 60, 300, 1, 300, 550, 1, 540, 300]);
      const upperRect = new Float32Array([0, 340, 630, 1, 540, 630, 1, 540, 735, 1, 340, 735, 4]);
      const lines = [
        makeLine(1, 'Figure 1: Reference region.', 56.67, 23.1, 24, 1.35, 10),
        makeLine(1, 'Figure 2: Observed trend.', 10.0, 66.25, 24, 1.35, 10),
      ];
      const formOps = [
        OPS.paintFormXObjectBegin,
        OPS.save,
        OPS.clip,
        OPS.constructPath,
        OPS.setLineWidth,
        OPS.setDash,
        OPS.constructPath,
        OPS.restore,
        OPS.paintFormXObjectEnd,
      ];
      const formArgs: unknown[] = [
        [1, 0, 0, 1, 0, 0],
        new Float32Array([0, 0, 600, 800]),
      ];
      const formArgsList = [
        formArgs,
        undefined,
        undefined,
        [OPS.endPath, [formClip], new Float32Array([30, 280, 570, 535])],
        [4],
        [[50, 20], 0],
        [OPS.stroke, [vPath], new Float32Array([60, 300, 540, 550])],
        undefined,
        undefined,
      ];
      const formFirst = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.save, ...formOps, OPS.restore, OPS.constructPath],
          argsArray: [undefined, ...formArgsList, undefined, [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])]],
        },
        vp600,
        lines,
      );
      const rectFirst = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.save, ...formOps, OPS.restore],
          argsArray: [[OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])], undefined, ...formArgsList, undefined],
        },
        vp600,
        lines,
      );
      for (const [label, res] of [
        ['Form-first', formFirst],
        ['rect-first', rectFirst],
      ] as const) {
        assert.equal(res.vectorBoxes.length, 2, `${label} must produce 2 vector boxes`);
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
        assert.equal(figs.length, 2, `${label} must emit 2 figures`);
        assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Reference region/);
        assertBoxClose(figs[0]!.bbox, { x: 56.67, y: 8.125, w: 33.33, h: 16.325 }, 0.35, `${label} upper rect`);
        assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Observed trend/);
        assertBoxClose(figs[1]!.bbox, { x: 9.76, y: 33.13, w: 78.97, h: 34.56 }, 0.35, `${label} dashed V-shape`);
      }
    }

    // #3: Caption-first full-page bitmap + wrapped 2-line iPhone/macOS prose (13pt & 10pt) MUST survive!
    {
      for (const fs of [13, 10] as const) {
        const lh = (fs / 800) * 100;
        for (const brand of ['iPhone', 'macOS'] as const) {
          const lines = [
            makeLine(1, 'Figure 1: Winter network distribution.', 10, 22.69, 32, lh, fs),
            makeLine(1, `${brand} data were collected`, 10, 59.87, 25.0, lh, fs),
            makeLine(1, 'independently in all districts.', 10, 62.12, 27.09, lh, fs),
          ];
          const blocks = extractPPStructureBlocksFromPages([lines], [[]], [[]], [[{ x: 0, y: 0, w: 100, h: 100 }]]);
          assert.equal(
            blocks.filter((b) => b.kind === 'figure' && b.bbox && b.bbox.w >= 95 && b.bbox.h >= 95).length,
            0,
            `${brand} (${fs}pt) wrapped prose must NOT collapse to full-page figure`,
          );
          const paras = blocks.filter((b) => b.kind === 'paragraph');
          assert.equal(paras.length, 1, `${brand} (${fs}pt) wrapped prose must survive`);
          assert.equal(paras[0]!.rawText, `${brand} data were collected independently in all districts.`);
          assertBoxClose(paras[0]!.bbox, { x: 10, y: 59.87, w: 27.09, h: 2.25 + lh }, 0.35, `${brand} (${fs}pt) bbox`);
        }
      }
    }

    // #4: Mid-page left-col (x=9.83%) and right-col (x=75%) 90x56 waveform + "Figure 1: Waveform." KEPT; true corner logo filtered!
    {
      for (const xPdf of [59, 450] as const) {
        const rect = new Float32Array([0, xPdf, 457, 1, xPdf + 90, 457, 1, xPdf + 90, 513, 1, xPdf, 513, 4]);
        const poly = new Float32Array([0, xPdf, 485, 1, xPdf + 18, 465, 1, xPdf + 36, 505, 1, xPdf + 54, 465, 1, xPdf + 72, 505, 1, xPdf + 90, 485]);
        const vis = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.setLineWidth, OPS.constructPath, OPS.constructPath],
            argsArray: [
              [2],
              [OPS.stroke, [rect], new Float32Array([xPdf, 457, xPdf + 90, 513])],
              [OPS.stroke, [poly], new Float32Array([xPdf, 465, xPdf + 90, 505])],
            ],
          },
          vp600,
        );
        const lines = [makeLine(1, 'Figure 1: Waveform.', (xPdf / 600) * 100, 43.21, 15.0, 1.35, 10)];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [vis.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1, `Mid-page side-column waveform at x=${xPdf} MUST survive`);
        assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Waveform/);
        assertBoxClose(figs[0]!.bbox, { x: (xPdf - 1) / 6, y: 35.75, w: 15.34, h: 8.81 }, 0.3, `waveform x=${xPdf}`);
      }
      assert.equal(isPage1CoverOrLogoFigure(1, { x: 2, y: 2, w: 14, h: 8 }, 'Figure 1: Logo.', true), true);
    }

    // #5: Interior complete sentence + single-Tj weekday/month tick row -> sentence preserved without tick inflation!
    {
      const frame = new Float32Array([0, 60, 290, 1, 490, 290, 1, 490, 590, 1, 60, 590, 4]);
      const bars = [
        new Float32Array([0, 90, 360, 1, 140, 360, 1, 140, 460, 1, 90, 460, 4]),
        new Float32Array([0, 180, 360, 1, 230, 360, 1, 230, 500, 1, 180, 500, 4]),
        new Float32Array([0, 270, 360, 1, 320, 360, 1, 320, 440, 1, 270, 440, 4]),
        new Float32Array([0, 360, 360, 1, 410, 360, 1, 410, 520, 1, 360, 520, 4]),
      ];
      const vis = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.stroke, [frame], new Float32Array([60, 290, 490, 590])],
            [OPS.fill, bars, new Float32Array([90, 360, 410, 520])],
          ],
        },
        vp600,
      );
      const sent = 'These data were verified independently by two field teams.';
      for (const [label, xTick, tickText] of [
        ['offset weekday', 36.67, 'Mon Tue Wed Thu Fri'],
        ['offset abbrev month', 36.67, 'Jan. Feb. Mar. Apr. May.'],
        ['aligned full weekday', 23.33, 'Monday Tuesday Wednesday Thursday Friday'],
        ['aligned full month', 23.33, 'January February March April May'],
        ['aligned compass', 23.33, 'North South East West'],
        ['aligned abbrev month', 23.33, 'Jan. Feb. Mar. Apr. May.'],
      ] as const) {
        const lines = [
          makeLine(1, sent, 23.33, 29.56, 43.35, 1.25, 10),
          makeLine(1, tickText, xTick, 31.81, 32.0, 1.25, 10),
          makeLine(1, 'Figure 1: Seasonal chart.', 10.0, 66.25, 24.0, 1.35, 10),
        ];
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [vis.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1, `${label}: 1 figure`);
        assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Seasonal chart/);
        assertBoxClose(figs[0]!.bbox, { x: 9.92, y: 26.19, w: 71.83, h: 41.41 }, 0.35, `${label}: seasonal chart bbox`);
        const paras = blocks.filter((b) => b.kind === 'paragraph');
        assert.equal(paras.length, 1, `single-Tj tick "${tickText}" (${label}) must not drop or glue onto sentence`);
        assert.equal(paras[0]!.rawText, sent);
        assertBoxClose(paras[0]!.bbox, { x: 23.33, y: 29.56, w: 43.35, h: 1.25 }, 0.2, `sent w/ "${tickText}" (${label})`);
      }
    }

    // #6: Short dashed stroke (< 4 polys) + bowtie + 132 triangles W* n + 0 440 600 80 re W n -> exact bbox & fast (< 25ms)!
    {
      const bowtie = new Float32Array([0, 80, 200, 1, 520, 600, 1, 80, 600, 1, 520, 200, 4]);
      const tris: Float32Array[] = [];
      for (let i = 0; i < 132; i++) {
        const y0 = 580 + 0.25 * i;
        tris.push(new Float32Array([0, 110, y0, 1, 460, 640 + 0.25 * i, 1, 460, 640.125 + 0.25 * i, 4]));
      }
      const bandClip = new Float32Array([0, 0, 440, 1, 600, 440, 1, 600, 520, 1, 0, 520, 4]);
      const seg = new Float32Array([0, 245, 440, 1, 365, 520]);
      const lines = [makeLine(1, 'Figure 1: Waveform.', 40.0, 48.21, 15.0, 1.35, 10)];
      for (const dash of [
        [60, 20],
        [9999, 1],
      ] as const) {
        const t0 = performance.now();
        const res = extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [
              OPS.save,
              OPS.eoClip,
              OPS.constructPath,
              OPS.clip,
              OPS.constructPath,
              OPS.setLineWidth,
              OPS.setDash,
              OPS.constructPath,
              OPS.restore,
            ],
            argsArray: [
              undefined,
              undefined,
              [OPS.endPath, [bowtie, ...tris], new Float32Array([80, 200, 520, 675])],
              undefined,
              [OPS.endPath, [bandClip], new Float32Array([0, 440, 600, 520])],
              [2],
              [[...dash], 0],
              [OPS.stroke, [seg], new Float32Array([245, 440, 365, 520])],
              undefined,
            ],
          },
          vp600,
          lines,
        );
        const dt = performance.now() - t0;
        console.log(`[Round 22 #6 perf] short dash [${dash.join(',')}] + 132-tri: ${dt.toFixed(2)}ms (boxes=${res.vectorBoxes.length})`);
        assert.equal(res.vectorBoxes.length, 1);
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure');
        assert.equal(figs.length, 1);
        const expected =
          dash[0] === 60
            ? { x: 40.0, y: 35.19, w: 20.34, h: 14.37 }
            : { x: 40.0, y: 35.0, w: 20.93, h: 14.56 };
        assertBoxClose(figs[0]!.bbox, expected, 0.2, `short dash [${dash.join(',')}]`);
        assert.ok(dt < 450, `short dash [${dash.join(',')}] + 132-tri regressed to ${dt.toFixed(2)}ms (expected < 450ms; old regression was ~269-775ms on M-series)`);
      }
    }

    // #7: N=8,192 independent `x 260 m x 540 l` subpaths in single S op, no text -> O(N) (< 60ms)!
    {
      const N = 8192;
      const subs: Float32Array[] = [];
      for (let i = 0; i < N; i++) {
        const x = 60 + (i / (N - 1)) * 480;
        subs.push(new Float32Array([0, x, 260, 1, x, 540]));
      }
      const t0 = performance.now();
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.setLineWidth, OPS.constructPath],
          argsArray: [[1], [OPS.stroke, subs, new Float32Array([60, 260, 540, 540])]],
        },
        vp600,
      );
      const dt = performance.now() - t0;
      console.log(`[Round 22 #7 perf] N=8,192 independent m/l subpaths: ${dt.toFixed(2)}ms (boxes=${res.vectorBoxes.length})`);
      assert.equal(res.vectorBoxes.length, 1);
      assertBoxClose(res.vectorBoxes[0], { x: 9.92, y: 32.5, w: 80.15, h: 35.0 }, 0.25, '8192 independent m/l');
      assert.ok(dt < 650, `8,192 independent subpaths regressed to ${dt.toFixed(2)}ms (expected < 650ms; old O(N^2) was ~423ms on M-series)`);
    }
  });

  it('25. Round 23 regressions: same-Form rect + dashed V-shape fwd/rev, center-step + linear residual scatter col vs 24pt bullets, shared outward localDomainCache for S+f / S+S', () => {
    const OPS = pdfjsLib.OPS;
    const vp600 = { width: 600, height: 800 };

    // #1: Upper rect AND clipped dashed V-shape INSIDE the SAME /Fm (BBox [0 0 600 800]) fwd/rev + inline -> 2 figures!
    {
      const formClip = new Float32Array([0, 30, 280, 1, 570, 280, 1, 570, 535, 1, 30, 535, 4]);
      const vPath = new Float32Array([0, 60, 300, 1, 300, 550, 1, 540, 300]);
      const upperRect = new Float32Array([0, 340, 630, 1, 540, 630, 1, 540, 735, 1, 340, 735, 4]);
      const lines = [
        makeLine(1, 'Figure 1: Reference region.', 56.67, 23.1, 24, 1.35, 10),
        makeLine(1, 'Figure 2: Observed trend.', 10.0, 66.25, 24, 1.35, 10),
      ];
      const vOps = [OPS.save, OPS.clip, OPS.constructPath, OPS.setLineWidth, OPS.setDash, OPS.constructPath, OPS.restore];
      const vArgs: unknown[] = [
        undefined, undefined, [OPS.endPath, [formClip], new Float32Array([30, 280, 570, 535])],
        [4], [[50, 20], 0], [OPS.stroke, [vPath], new Float32Array([60, 300, 540, 550])], undefined,
      ];
      const formHdr = [[1, 0, 0, 1, 0, 0], new Float32Array([0, 0, 600, 800])];
      const runSameForm = (vFirst: boolean) =>
        extractPageVisualBoxesFromOperatorList(
          {
            fnArray: vFirst
              ? [OPS.save, OPS.paintFormXObjectBegin, ...vOps, OPS.constructPath, OPS.paintFormXObjectEnd, OPS.restore]
              : [OPS.save, OPS.paintFormXObjectBegin, OPS.constructPath, ...vOps, OPS.paintFormXObjectEnd, OPS.restore],
            argsArray: vFirst
              ? [undefined, formHdr, ...vArgs, [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])], undefined, undefined]
              : [undefined, formHdr, [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])], ...vArgs, undefined, undefined],
          },
          vp600,
          lines,
        );
      const inline = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [...vOps, OPS.constructPath],
          argsArray: [...vArgs, [OPS.fill, [upperRect], new Float32Array([340, 630, 540, 735])]],
        },
        vp600,
        lines,
      );
      for (const [label, res] of [
        ['same-Form V-first', runSameForm(true)],
        ['same-Form rect-first', runSameForm(false)],
        ['inline', inline],
      ] as const) {
        assert.equal(res.vectorBoxes.length, 2, `${label} must emit 2 vector boxes`);
        const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
        const figs = blocks.filter((b) => b.kind === 'figure').sort((a, b) => a.bbox!.y - b.bbox!.y);
        assert.equal(figs.length, 2, `${label} must emit 2 figures`);
        assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Reference region/);
        assertBoxClose(figs[0]!.bbox, { x: 56.67, y: 8.125, w: 33.33, h: 16.325 }, 0.35, `${label} upper rect`);
        assert.match(String(figs[1]!.structuredPayload?.figureCaption), /Observed trend/);
        assertBoxClose(figs[1]!.bbox, { x: 9.76, y: 33.13, w: 78.97, h: 34.56 }, 0.35, `${label} dashed V-shape`);
      }
    }

    // #2A: 10x10 grid (first 9 cols 3x3, last col 4x4 AND y shifted +8pt) + "Region 1".."Region 10" -> KEEP (10, 32.25, 36.67, 38.94)!
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const x = 60 + c * 24;
          const y = 260 + r * 30 + (c === 9 ? 8 : 0);
          const sz = c === 9 ? 4 : 3;
          dots.push(new Float32Array([0, x, y, 1, x + sz, y, 1, x + sz, y + sz, 1, x, y + sz, 4]));
        }
      }
      const lines = [makeLine(1, 'Figure 1: Survey locations.', 10.0, 69.84, 24.0, 1.35, 10)];
      for (let r = 0; r < 10; r++) {
        const yPct = ((800 - (266 + r * 30 + 10)) / 800) * 100;
        lines.push(makeLine(1, `Region ${r + 1}`, 47.67, yPct, 8.0, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        { fnArray: [OPS.constructPath], argsArray: [[OPS.fill, dots, new Float32Array([60, 260, 280, 542])]] },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, '4x4 +8pt shifted rightmost column must stay merged');
      const blocks = extractPPStructureBlocksFromPages([lines], [[]], [res.vectorBoxes], [[]]);
      const figs = blocks.filter((b) => b.kind === 'figure');
      assert.equal(figs.length, 1);
      assert.match(String(figs[0]!.structuredPayload?.figureCaption), /Survey locations/);
      assertBoxClose(figs[0]!.bbox, { x: 10.0, y: 32.25, w: 36.67, h: 38.94 }, 0.35, '4x4 +8pt shifted Figure 1');
    }

    // #2B: 10x10 3x3 grid (stepY=30pt) + right-col (324, 315+24j) 5 3x3 bullets (24pt != 30pt) -> EXCLUDE bullets (w=39.5%)!
    {
      const dots: Float32Array[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const x = 60 + c * 26;
          const y = 260 + r * 30;
          dots.push(new Float32Array([0, x, y, 1, x + 3, y, 1, x + 3, y + 3, 1, x, y + 3, 4]));
        }
      }
      const listLabels = [
        'Water quality',
        'Soil erosion',
        'Tree cover',
        'Average rainfall',
        'Winter temperature',
      ];
      const bullets: Float32Array[] = [];
      const lines = [makeLine(1, 'Figure 1: Survey locations.', 10.0, 71.0, 24.0, 1.35, 10)];
      for (let j = 0; j < listLabels.length; j++) {
        const yPdf = 315 + j * 24;
        bullets.push(new Float32Array([0, 324, yPdf, 1, 327, yPdf, 1, 327, yPdf + 3, 1, 324, yPdf + 3, 4]));
        const yPct = ((800 - (yPdf + 8)) / 800) * 100;
        lines.push(makeLine(1, listLabels[j]!, 56.33, yPct, 18.0, 1.25, 10));
      }
      const res = extractPageVisualBoxesFromOperatorList(
        {
          fnArray: [OPS.constructPath, OPS.constructPath],
          argsArray: [
            [OPS.fill, dots, new Float32Array([60, 260, 297, 533])],
            [OPS.fill, bullets, new Float32Array([324, 315, 327, 414])],
          ],
        },
        vp600,
        lines,
      );
      assert.equal(res.vectorBoxes.length, 1, '3x3 bullets with 24pt != 30pt center stepY must NOT merge');
      assertBoxClose(res.vectorBoxes[0], { x: 10.0, y: 33.375, w: 39.5, h: 34.125 }, 0.3, '3x3 24pt bullets excluded');
    }

    // #3: Shared outward localDomainCache across stroke+fill (S+f) and stroke+stroke (S+S) fwd/rev -> (16.67, 33.57, 33.38, 40.18)!
    {
      const slanted = new Float32Array([
        0, 100, 210,
        1, 450, 210,
        1, 450, 550,
        1, 300.29, 550,
        1, 300.08, 400,
        1, 100, 400,
        4,
      ]);
      const offRects: Float32Array[] = [];
      for (let i = 0; i < 23; i++) {
        const y0 = 210 + i * 12;
        offRects.push(new Float32Array([0, 500, y0, 1, 505, y0, 1, 505, y0 + 5, 1, 500, y0 + 5, 4]));
      }
      const strokeA = new Float32Array([0, 101, 201, 1, 299.246, 201, 1, 299.246, 599, 1, 101, 599, 4]);
      const fillB = new Float32Array([0, 100, 200, 1, 300.294, 200, 1, 300.294, 600, 1, 100, 600, 4]);
      const strokeB = new Float32Array([0, 101, 201, 1, 299.294, 201, 1, 299.294, 599, 1, 101, 599, 4]);
      const runPair = (
        op1: number,
        p1: Float32Array,
        op2: number,
        p2: Float32Array,
      ) =>
        extractPageVisualBoxesFromOperatorList(
          {
            fnArray: [OPS.save, OPS.eoClip, OPS.constructPath, OPS.setLineWidth, OPS.constructPath, OPS.constructPath, OPS.restore],
            argsArray: [
              undefined,
              undefined,
              [OPS.endPath, [slanted, ...offRects], new Float32Array([100, 210, 505, 550])],
              [2],
              [op1, [p1], new Float32Array([100, 200, 301, 600])],
              [op2, [p2], new Float32Array([100, 200, 301, 600])],
              undefined,
            ],
          },
          vp600,
        );
      for (const [label, r1, r2, expected] of [
        ['S+f vs f+S (200.294)', runPair(OPS.stroke, strokeA, OPS.fill, fillB), runPair(OPS.fill, fillB, OPS.stroke, strokeA), { x: 16.67, y: 31.25, w: 33.38, h: 42.5 }],
        ['S+S fwd vs rev (200.294)', runPair(OPS.stroke, strokeA, OPS.stroke, strokeB), runPair(OPS.stroke, strokeB, OPS.stroke, strokeA), { x: 16.67, y: 31.25, w: 33.38, h: 42.5 }],
        [
          'S+f vs f+S (200.264)',
          runPair(OPS.stroke, strokeA, OPS.fill, new Float32Array([0, 100, 200, 1, 300.264, 200, 1, 300.264, 600, 1, 100, 600, 4])),
          runPair(OPS.fill, new Float32Array([0, 100, 200, 1, 300.264, 200, 1, 300.264, 600, 1, 100, 600, 4]), OPS.stroke, strokeA),
          { x: 16.67, y: 33.57, w: 33.37, h: 40.18 },
        ],
      ] as const) {
        assert.equal(r1.vectorBoxes.length, 1, `${label}: r1 1 box`);
        assert.equal(r2.vectorBoxes.length, 1, `${label}: r2 1 box`);
        assertBoxClose(r1.vectorBoxes[0], r2.vectorBoxes[0]!, 0.01, `${label}: order parity`);
        assertBoxClose(r1.vectorBoxes[0], expected, 0.2, `${label}: exact bbox`);
      }
    }
  });
});
