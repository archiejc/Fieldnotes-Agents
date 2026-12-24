import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { createDatabase } from '../db/client';
import * as schema from '../db/schema';
import {
  createBlankProject,
  exportProjectBundle,
  hydrateWorkspaceState,
  importProjectBundle,
} from '../db/workspaceHydrator';
import { createMultimodalSlicerSkill } from '../skills/multimodal-slicer/handler';
import {
  ModelNotConfiguredError,
  type ModelRouterInterface,
  type StructuredGenerateInput,
} from '../skills/types';
import { LocalFsBlobStorage } from '../storage/blobStorage';
import type { ModalityParseResult, ModalityParserAdapter, ParsedAnchorDraft } from './modalityParser';
import {
  extractPPStructureBlocksFromPages,
  PPStructureV3DocumentParser,
  tryRemotePaddleXPStructureV3,
  type PositionedPdfLine,
} from './ppStructureV3Parser';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const NO_MODEL_ROUTER: ModelRouterInterface = {
  async isSlotConfigured() {
    return false;
  },
  async getOnboardingStatus() {
    throw new Error('not needed');
  },
  async generateStructured() {
    throw new ModelNotConfiguredError('multimodal_ingest');
  },
  async embedTexts() {
    throw new ModelNotConfiguredError('embedding');
  },
};

function escapePdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Builds a valid N-page PDF with real text streams on every page. */
function buildMultiPageTextPdf(pagesTexts: ReadonlyArray<ReadonlyArray<string>>): Buffer {
  const numPages = pagesTexts.length;
  const objects: string[] = [];
  const pageIds: number[] = [];
  // 1: Catalog, 2: Pages, 3: Font
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(''); // placeholder for Pages
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (let i = 0; i < numPages; i++) {
    const pageObjId = objects.length + 1;
    const contentObjId = pageObjId + 1;
    pageIds.push(pageObjId);

    const lines = pagesTexts[i]!;
    const cmds: string[] = ['BT', '/F1 10 Tf'];
    let y = 710;
    for (const line of lines) {
      if (line === '') {
        y -= 24;
        continue;
      }
      if (line.startsWith('## ')) {
        cmds.push(`/F1 13 Tf`);
        cmds.push(`1 0 0 1 54 ${y} Tm (${escapePdfString(line.slice(3))}) Tj`);
        cmds.push(`/F1 10 Tf`);
        y -= 20;
        continue;
      }
      cmds.push(`1 0 0 1 54 ${y} Tm (${escapePdfString(line)}) Tj`);
      y -= 14;
    }
    cmds.push('ET');
    const stream = cmds.join('\n');

    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>`,
    );
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`);
  }

  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${numPages} >>`;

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
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

function makeLine(pageNo: number, y: number, text: string, opts?: { x?: number; w?: number; h?: number; fontSize?: number }): PositionedPdfLine {
  const x = opts?.x ?? 8;
  const w = opts?.w ?? 82;
  const h = opts?.h ?? 2.2;
  const fontSize = opts?.fontSize ?? 11;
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

async function writeMockExecutable(dir: string, name: string, source: string): Promise<string> {
  const fullPath = path.join(dir, name);
  await fs.writeFile(fullPath, source, { encoding: 'utf8', mode: 0o755 });
  await fs.chmod(fullPath, 0o755);
  return fullPath;
}

function makeSyntheticAnchors(sourceId: string, count: number): ParsedAnchorDraft[] {
  return Array.from({ length: count }, (_, idx) => {
    const pageNo = Math.floor(idx / 6) + 1;
    const blockIdx = (idx % 6) + 1;
    return {
      id: `${sourceId}-anc-${String(idx + 1).padStart(3, '0')}`,
      anchorKind: 'paragraph',
      pageNo,
      locator: `Page ${pageNo} · Block ${blockIdx}`,
      startSec: null,
      endSec: null,
      bboxJson: { x: 8, y: 10 + blockIdx * 12, w: 84, h: 10 },
      speaker: null,
      rawText: `Empirical finding #${idx + 1} observed on page ${pageNo} block ${blockIdx} describing sensor calibration and urban lighting response.`,
      structuredPayloadJson: { parserProvenance: 'host_cli_vision', fallbackUsed: false },
      sortOrder: idx,
    };
  });
}

function makeStaticParser(anchors: ParsedAnchorDraft[], extra?: Partial<ModalityParseResult>): ModalityParserAdapter {
  return {
    id: 'pp-structure-v3',
    canParse: () => true,
    async parse() {
      return {
        modality: 'document',
        mimeType: 'application/pdf',
        summary: 'Long academic study synthetic summary.',
        meta: `Host CLI Vision · ${anchors.length} anchors`,
        dateRecorded: '2026-12-24',
        durationSec: null,
        waveform: null,
        anchors,
        parserId: 'pp-structure-v3',
        providerId: null,
        modelId: 'agy',
        provenance: 'host_cli_vision',
        parserMode: 'host_cli_vision',
        accelerator: 'host_cli_vision',
        elapsedMs: 42,
        fallbackUsed: false,
        fallbackOccurred: false,
        fallbackReason: null,
        actualParserSource: 'host_cli_vision',
        ...extra,
      };
    },
  };
}

function makeSliceForAnchor(anchorId: string, themeSlug = 'urban-lighting') {
  return {
    anchorId,
    method: 'PP-DocBlockLayout',
    headline: `Grounded finding for ${anchorId}`,
    summary: `Synthesized observation grounded in ${anchorId}.`,
    fields: [{ label: 'Anchor', value: anchorId }],
    signals: ['Sensor Calibration'],
    themeSlugs: [themeSlug],
    epistemicBoundary: `Scoped strictly to ${anchorId}.`,
    rawQuote: null,
    highlightSpan: null,
  };
}

function extractAnchorIdsFromPrompt(userPrompt: string): string[] {
  const ids: string[] = [];
  const re = /^\[([^\]]+)\]\s+kind=/gm;
  for (let m = re.exec(userPrompt); m; m = re.exec(userPrompt)) {
    ids.push(m[1]!);
  }
  return ids;
}

describe('FieldNotes unlock-42 & long-PDF resilience suite (T1–T15)', () => {
  let suiteRoot = '';
  let mockBinDir = '';
  let agyStateFile = '';

  before(async () => {
    suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-unlock42-suite-'));
    mockBinDir = path.join(suiteRoot, 'bin');
    agyStateFile = path.join(suiteRoot, 'agy-calls.json');
    await fs.mkdir(mockBinDir, { recursive: true });

    // Mock pdftoppm
    await writeMockExecutable(
      mockBinDir,
      'pdftoppm',
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const fIdx = args.indexOf('-f');
const lIdx = args.indexOf('-l');
const start = fIdx >= 0 ? Number(args[fIdx + 1]) : 1;
const end = lIdx >= 0 ? Number(args[lIdx + 1]) : 1;
const prefix = args[args.length - 1];
const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');
for (let p = start; p <= end; p++) fs.writeFileSync(prefix + '-' + p + '.png', png);
`,
    );

    // Configurable mock agy ACP binary driven by env vars
    await writeMockExecutable(
      mockBinDir,
      'agy',
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 2.2.0-unlock42-mock'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.log('Usage: agy acp [--login]'); process.exit(0); }
if (args[0] === 'acp') {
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
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
        }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { sessionId: 'agy-mock-1', models: { currentModelId: 'gemini-3.5-flash-low', availableModels: [{ modelId: 'gemini-3.5-flash-low' }] } },
        }) + '\\n');
      } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      } else if (msg.method === 'session/prompt') {
        const promptBlocks = Array.isArray(msg.params.prompt) ? msg.params.prompt : [];
        const textBlock = promptBlocks.find((b) => b.type === 'text')?.text || '';
        const pm = /Pages:\\s*\\[([0-9,\\s]+)\\]/.exec(textBlock);
        const pageNums = pm ? pm[1].split(',').map((x) => Number(x.trim())) : [1];
        const pageNo = pageNums[0] || 1;

        const stateFile = process.env.MOCK_AGY_STATE_FILE;
        let attempt = 1;
        if (stateFile) {
          fs.appendFileSync(stateFile, String(pageNo) + '\\n');
          const lines = fs.readFileSync(stateFile, 'utf8').trim().split('\\n').filter(Boolean);
          attempt = lines.filter((x) => Number(x) === pageNo).length;
        }

        const failOncePage = Number(process.env.MOCK_AGY_FAIL_ONCE_PAGE || '0');
        const failAlwaysPage = Number(process.env.MOCK_AGY_FAIL_ALWAYS_PAGE || '0');
        const blankPage = Number(process.env.MOCK_AGY_BLANK_PAGE || '0');
        const blocksPerPage = Number(process.env.MOCK_AGY_BLOCKS_PER_PAGE || '1');

        let payload;
        if (pageNo === failAlwaysPage) {
          payload = 'UNPARSEABLE_MODEL_ERROR_ON_PAGE_' + pageNo;
        } else if (pageNo === failOncePage && attempt === 1) {
          payload = 'TRANSIENT_BAD_JSON_PAGE_' + pageNo;
        } else if (pageNo === blankPage) {
          payload = JSON.stringify({ pages: [{ pageNo, blocks: [] }] });
        } else {
          const blocks = Array.from({ length: blocksPerPage }, (_, bi) => ({
            type: 'text',
            content: 'AGY extracted page ' + pageNo + ' block ' + (bi + 1) + ' containing detailed empirical study evidence.',
            bbox: { x: 8, y: 8 + bi * 13, w: 84, h: 10 },
          }));
          payload = JSON.stringify({ pages: [{ pageNo, blocks }] });
        }

        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { text: payload, stopReason: 'end_turn' },
        }) + '\\n');
      }
    }
  });
  return;
}
process.exit(0);
`,
    );
  });

  after(async () => {
    if (suiteRoot) await fs.rm(suiteRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  const buildMockAgyEnv = (extra?: Record<string, string>) => ({
    PATH: `${mockBinDir}:${process.env.PATH ?? ''}`,
    FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
    FIELDNOTES_LOCAL_VLM_URL: 'disabled',
    FIELDNOTES_PARSER_MODE: 'host_cli_vision',
    FIELDNOTES_VISION_CLI_HARNESS: 'agy',
    FIELDNOTES_VISION_CONCURRENCY: '3',
    ...(extra ?? {}),
  });

  it('T1: Mock agy 38 pages x 6 blocks yields 228 anchors covering pages 1..38 in ascending order', async () => {
    const pagesTexts = Array.from({ length: 38 }, (_, i) => [
      `Page ${i + 1} synthetic academic manuscript body paragraph with quantitative findings.`,
    ]);
    const pdfBuf = buildMultiPageTextPdf(pagesTexts);
    const parser = new PPStructureV3DocumentParser({
      env: buildMockAgyEnv({ MOCK_AGY_BLOCKS_PER_PAGE: '6' }),
    });
    const res = await parser.parse(
      { projectId: 'p1', sourceId: 'SRC-01', title: '38p Paper', filename: 'paper38.pdf', mimeType: 'application/pdf', modality: 'document', buffer: pdfBuf },
      { modelRouter: NO_MODEL_ROUTER },
    );

    assert.equal(res.anchors.length, 228);
    const pageSet = new Set(res.anchors.map((a) => a.pageNo));
    assert.equal(pageSet.size, 38);
    for (let p = 1; p <= 38; p++) assert.ok(pageSet.has(p), `Missing page ${p}`);
    for (let i = 1; i < res.anchors.length; i++) {
      assert.ok((res.anchors[i]!.pageNo ?? 0) >= (res.anchors[i - 1]!.pageNo ?? 0), 'Anchors must be ordered by pageNo');
    }
    assert.equal(res.pdfExtractionStats?.totalPages, 38);
    assert.equal(res.pdfExtractionStats?.extractedPages, 38);
    assert.equal(res.pdfExtractionStats?.failedPages.length, 0);
    assert.equal(res.pdfExtractionStats?.blockCount, 228);
    // Stats must NOT be duplicated into per-anchor structuredPayloadJson
    for (const anc of res.anchors) {
      assert.equal((anc.structuredPayloadJson as Record<string, unknown> | null)?.pdfExtractionStats, undefined);
    }
  });

  it('T2: Builtin local path on 40-page synthetic text PDF exceeds 42 blocks and keeps first/last page prose intact', async () => {
    const pagesTexts = Array.from({ length: 40 }, (_, i) => {
      const p = i + 1;
      return [
        `## ${p}.1 Primary Field Analysis`,
        `Page ${p} Paragraph A presents detailed fieldwork measurements across urban corridor ${p} showing calibrated illuminance readings,`,
        `pedestrian route choices, acoustic ambient profiles, relay cabinet thermal drifts, and longitudinal nighttime safety audits.`,
        `Multiple sensor nodes confirmed consistent variance patterns across rainy and clear weather intervals throughout sector ${p}.`,
        `These observations establish a comprehensive empirical baseline for section ${p} covering both hardware and behavioral signals.`,
        `Additional photometer sweeps across adjacent alleys verified sustained luminance gradients and reproducible voltage ripple signatures.`,
        `Extended longitudinal sampling throughout autumn and winter campaigns corroborated the primary lighting attenuation profile.`,
        `Detailed calibration curves documented systematic thermal drift in older sodium fixtures compared against retrofitted LED arrays.`,
        `Field instrumentation logged synchronized luminance and ambient temperature traces at ten-second intervals across sector ${p}.`,
        '',
        `## ${p}.2 Secondary Corroboration`,
        `Page ${p} Paragraph B documents independent ethnographic interviews and spatial detour logs collected across site ${p} without truncation.`,
        `Residents reported altering evening routes whenever fixture voltage dipped or corridor luminance fell below comfort thresholds.`,
        `Independent transit logs and municipal inspection ledgers align closely with qualitative accounts gathered during field walks.`,
        `Structured coding of community walk-along transcripts highlighted persistent visibility gaps near intersecting service passages.`,
        `Long-term maintenance records further demonstrated recurring contactor oxidation whenever humidity rose above seventy percent.`,
        `Comparative spatial regression across neighboring districts confirmed that local dark troughs account for most nocturnal detours.`,
        `Cross-checking photometer records confirms marker PAGE_TOKEN_${p}_END.`,
        '',
        `## ${p}.3 Hardware Diagnostics`,
        `Page ${p} Paragraph C summarizes relay cabinet electrical measurements, insulation resistance sweeps, and contact bounce oscillograms.`,
        `Oscilloscope captures recorded repeated chattering transients lasting between two hundred and six hundred milliseconds at twilight.`,
        `Thermal imaging revealed elevated junction temperatures across aging feeder splices serving luminaires along pathway ${p}.`,
        `Replacing corroded relay assemblies restored nominal voltage stability and eliminated nocturnal dark-interval anomalies on page ${p}.`,
      ];
    });
    const pdfBuf = buildMultiPageTextPdf(pagesTexts);
    const parser = new PPStructureV3DocumentParser({
      env: { FIELDNOTES_PP_STRUCTURE_URL: 'disabled', FIELDNOTES_LOCAL_VLM_URL: 'disabled', FIELDNOTES_PARSER_MODE: 'builtin' },
    });
    const res = await parser.parse(
      { projectId: 'p2', sourceId: 'SRC-02', title: '40p Local', filename: 'local40.pdf', mimeType: 'application/pdf', modality: 'document', buffer: pdfBuf },
      { modelRouter: NO_MODEL_ROUTER },
    );

    assert.ok(res.anchors.length > 42, `Expected >42 anchors on 40-page PDF, got ${res.anchors.length}`);
    assert.ok(res.anchors.some((a) => a.pageNo === 1), 'Page 1 must be present');
    assert.ok(res.anchors.some((a) => a.pageNo === 40), 'Page 40 must be present');
    const allText = res.anchors.map((a) => a.rawText).join('\n');
    for (const p of [1, 10, 20, 30, 40]) {
      assert.ok(allText.includes(`PAGE_TOKEN_${p}_END`), `Missing prose from page ${p}`);
    }
  });

  it('T3: Builtin local path retains all 12 formulas, 15 figures, and 6 footnotes without 8/10/4 limits', () => {
    const pagesLines: PositionedPdfLine[][] = [];
    const pagesImageBoxes: Array<Array<{ x: number; y: number; w: number; h: number }>> = [];

    // 15 pages: pages 1..12 each have 1 formula, 1 figure; pages 13..15 have remaining 3 figures; pages 1..6 also have footnotes
    for (let p = 1; p <= 15; p++) {
      const lines: PositionedPdfLine[] = [
        makeLine(p, 8, `${p}. Section ${p} Experimental Setup`, { fontSize: 13 }),
        makeLine(p, 14, `This section on page ${p} evaluates structural accuracy across diverse academic benchmarks and confirms no implicit caps drop elements.`),
      ];
      if (p <= 12) {
        lines.push(makeLine(p, 26, `L_${p}(x) = \\sum_{i=1}^{N} \\alpha_i x_i + \\beta_${p} (${p})`, { x: 20, w: 60 }));
      }
      lines.push(makeLine(p, 64, `Figure ${p}: Experimental plot illustrating metric trajectory on page ${p} across all tested configurations.`, { fontSize: 9.5 }));
      if (p <= 6) {
        lines.push(makeLine(p, 89, `${p} Footnote explanation ${p} clarifying calibration constant and instrumentation tolerance on page ${p}.`, { fontSize: 8.5 }));
      }
      pagesLines.push(lines);
      pagesImageBoxes.push([{ x: 12, y: 34, w: 72, h: 26 }]);
    }

    const blocks = extractPPStructureBlocksFromPages(pagesLines, pagesImageBoxes);
    assert.equal(blocks.filter((b) => b.kind === 'formula').length, 12, 'All 12 formulas must be kept');
    assert.equal(blocks.filter((b) => b.kind === 'figure').length, 15, 'All 15 figures must be kept');
    assert.equal(blocks.filter((b) => b.kind === 'footnote').length, 6, 'All 6 footnotes must be kept');
  });

  it('T5: Vision extraction retries page 7 once on first failure and succeeds with retriedPages=[7], failedPages=[]', async () => {
    const statePath = path.join(suiteRoot, 't5-state.txt');
    await fs.writeFile(statePath, '', 'utf8');
    const pagesTexts = Array.from({ length: 10 }, (_, i) => [
      `Page ${i + 1} academic body paragraph with sufficient content for extraction testing.`,
    ]);
    const pdfBuf = buildMultiPageTextPdf(pagesTexts);
    const parser = new PPStructureV3DocumentParser({
      env: buildMockAgyEnv({ MOCK_AGY_FAIL_ONCE_PAGE: '7', MOCK_AGY_STATE_FILE: statePath }),
    });
    const res = await parser.parse(
      { projectId: 'p5', sourceId: 'SRC-05', title: 'Retry Test', filename: 'retry10.pdf', mimeType: 'application/pdf', modality: 'document', buffer: pdfBuf },
      { modelRouter: NO_MODEL_ROUTER },
    );

    assert.equal(res.anchors.length, 10);
    assert.deepEqual(res.pdfExtractionStats?.retriedPages, [7]);
    assert.deepEqual(res.pdfExtractionStats?.failedPages, []);
    assert.deepEqual(res.pdfExtractionStats?.locallyBackfilledPages, []);
    assert.deepEqual(res.anchors.map((a) => a.pageNo), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('T6: Permanently failing page 7 is locally backfilled with block-level fallback tags and recorded in run outputMeta', async (t) => {
    const statePath = path.join(suiteRoot, 't6-state.txt');
    await fs.writeFile(statePath, '', 'utf8');
    const pagesTexts = Array.from({ length: 10 }, (_, i) => [
      `${i + 1}. Section ${i + 1} Findings`,
      `Page ${i + 1} contains substantive empirical measurements and local fallback text marker LOCAL_PAGE_${i + 1}_TEXT for verification.`,
    ]);
    const pdfBuf = buildMultiPageTextPdf(pagesTexts);
    const parser = new PPStructureV3DocumentParser({
      env: buildMockAgyEnv({ MOCK_AGY_FAIL_ALWAYS_PAGE: '7', MOCK_AGY_STATE_FILE: statePath }),
    });

    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 't6-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'T6 Backfill Project' });
    const slicer = createMultimodalSlicerSkill({ parser });

    const out = await slicer.run(
      { title: 'Backfill Paper', filename: 'backfill10.pdf', mimeType: 'application/pdf', fileBase64: pdfBuf.toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: NO_MODEL_ROUTER, projectId: project.id },
    );

    const dbAnchors = await dbCtx.db
      .select()
      .from(schema.sourceAnchors)
      .where(eq(schema.sourceAnchors.sourceId, out.source.id));
    const page7Anchors = dbAnchors.filter((a) => a.pageNo === 7);
    const page1Anchors = dbAnchors.filter((a) => a.pageNo === 1);
    assert.ok(page7Anchors.length >= 1, 'Page 7 must have locally backfilled anchor(s)');
    assert.ok(page7Anchors.some((a) => a.rawText.includes('LOCAL_PAGE_7_TEXT')));
    assert.equal(page7Anchors[0]!.structuredPayloadJson?.parserProvenance, 'builtin_local');
    assert.equal(page7Anchors[0]!.structuredPayloadJson?.fallbackUsed, true);
    assert.equal(page7Anchors[0]!.structuredPayloadJson?.fallbackReason, 'Vision failed on page 7');
    assert.equal(page1Anchors[0]!.structuredPayloadJson?.parserProvenance, 'host_cli_vision');
    assert.equal(page1Anchors[0]!.structuredPayloadJson?.fallbackUsed, false);

    const runs = await dbCtx.db
      .select()
      .from(schema.agentSkillRuns)
      .where(eq(schema.agentSkillRuns.projectId, project.id));
    assert.equal(runs.length, 1);
    const summary = runs[0]!.outputSummaryJson as Record<string, unknown>;
    assert.equal(summary.fallbackUsed, true);
    const extraction = summary.extraction as {
      failedPages: Array<{ pageNo: number; reason: string }>;
      locallyBackfilledPages: number[];
      retriedPages: number[];
    };
    assert.deepEqual(extraction.retriedPages, [7]);
    assert.deepEqual(extraction.locallyBackfilledPages, [7]);
    assert.equal(extraction.failedPages.length, 1);
    assert.equal(extraction.failedPages[0]!.pageNo, 7);
    assert.ok(extraction.failedPages[0]!.reason.length > 0);
  });

  it('T7: Legitimate blank page enters emptyPages and is NOT retried or marked failed', async () => {
    const statePath = path.join(suiteRoot, 't7-state.txt');
    await fs.writeFile(statePath, '', 'utf8');
    const pagesTexts = Array.from({ length: 5 }, (_, i) => [
      `Page ${i + 1} synthetic content.`,
    ]);
    const pdfBuf = buildMultiPageTextPdf(pagesTexts);
    const parser = new PPStructureV3DocumentParser({
      env: buildMockAgyEnv({ MOCK_AGY_BLANK_PAGE: '3', MOCK_AGY_STATE_FILE: statePath }),
    });
    const res = await parser.parse(
      { projectId: 'p7', sourceId: 'SRC-07', title: 'Blank Page Test', filename: 'blank5.pdf', mimeType: 'application/pdf', modality: 'document', buffer: pdfBuf },
      { modelRouter: NO_MODEL_ROUTER },
    );

    assert.deepEqual(res.pdfExtractionStats?.emptyPages, [3]);
    assert.deepEqual(res.pdfExtractionStats?.retriedPages, []);
    assert.deepEqual(res.pdfExtractionStats?.failedPages, []);
    const callLog = (await fs.readFile(statePath, 'utf8')).trim().split('\n').map(Number);
    assert.equal(callLog.filter((p) => p === 3).length, 1, 'Blank page 3 must only be dispatched once (no retry)');
  });

  it('T8: Hybrid VLM path supplements uncovered prose on the same page and remaining pages without duplicating covered blocks', async () => {
    const pagesTexts = Array.from({ length: 12 }, (_, i) => {
      const p = i + 1;
      return [
        `## ${p}.1 Chapter ${p} Sensor Calibration`,
        `Page ${p} first independent paragraph discussing acoustic field sensors and calibration methodology across district ${p} in detail.`,
        `Additional calibration telemetry confirms microphone array stability and spectral noise floors across every sensor node in district ${p}.`,
        `Repeated laboratory verification across temperature chambers validated linear sensitivity across all deployed acoustic channels.`,
        '',
        `## ${p}.2 Chapter ${p} Pedestrian Mobility`,
        `Page ${p} second distinct paragraph examining pedestrian detour frequency and nocturnal safety metrics across corridor ${p} in detail.`,
        `Field observers recorded consistent evening diversion trajectories whenever street illuminance dropped near corridor ${p}.`,
        `Qualitative interviews with neighborhood commuters confirmed systematic avoidance of dimly lit side alleys after dusk.`,
      ];
    });
    const pdfBuf = buildMultiPageTextPdf(pagesTexts);

    const mockHybridRouter: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'multimodal_ingest';
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        // Model returns only 20 anchors (1 paragraph for page 1..10, omitting the second paragraph on each page and all of pages 11..12)
        const anchors = Array.from({ length: 10 }, (_, idx) => {
          const p = idx + 1;
          return {
            anchorKind: 'paragraph' as const,
            pageNo: p,
            locator: `Page ${p} · Chapter ${p}`,
            startSec: null,
            endSec: null,
            bbox: { x: 8, y: 12, w: 84, h: 18 },
            speaker: null,
            rawText: `Page ${p} first independent paragraph discussing acoustic field sensors and calibration methodology across district ${p} in detail.`,
            markdownTable: null,
            latex: null,
            figureCaption: null,
            footnoteMarker: null,
            acousticEvent: null,
            scene: null,
          };
        });
        return {
          providerId: 'mock-vlm-provider',
          modelId: 'gemini-2.5-pro',
          data: input.outputSchema.parse({
            summary: 'Hybrid VLM summary',
            meta: 'PDF · 12 pages',
            dateRecorded: '2026-12-24',
            durationSec: null,
            anchors,
          }),
        };
      },
    };

    const parser = new PPStructureV3DocumentParser({
      env: { FIELDNOTES_PP_STRUCTURE_URL: 'disabled', FIELDNOTES_LOCAL_VLM_URL: 'disabled', FIELDNOTES_VISION_CLI_HARNESS: 'disabled' },
    });
    const res = await parser.parse(
      { projectId: 'p8', sourceId: 'SRC-08', title: 'Hybrid 12p', filename: 'hybrid12.pdf', mimeType: 'application/pdf', modality: 'document', buffer: pdfBuf },
      { modelRouter: mockHybridRouter },
    );

    const joined = res.anchors.map((a) => a.rawText).join('\n');
    // Uncovered second paragraph on pages 1..10 AND pages 11..12 must be supplemented!
    assert.ok(joined.includes('pedestrian detour frequency and nocturnal safety metrics across corridor 2'), 'Uncovered same-page prose on page 2 must be supplemented');
    assert.ok(res.anchors.some((a) => a.pageNo === 11), 'Page 11 must be supplemented');
    assert.ok(res.anchors.some((a) => a.pageNo === 12), 'Page 12 must be supplemented');
    // Page 2 first paragraph (covered by model) must NOT be duplicated
    const p2FirstMatches = res.anchors.filter(
      (a) => a.pageNo === 2 && a.rawText.includes('first independent paragraph discussing acoustic field sensors'),
    );
    assert.equal(p2FirstMatches.length, 1, 'Model-covered paragraph on page 2 must not be duplicated');
  });

  it('T9: 228-anchor synthesis uses batchSize<=10, maps 1-to-1 in order, and passes batch-1 themes to batches 2..N', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 't9-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'T9 Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 228);
    const seenPrompts: Array<{ batchAnchors: string[]; userPrompt: string }> = [];
    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'antigravity_acp' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        seenPrompts.push({ batchAnchors: ids, userPrompt: input.userPrompt });
        const isFirst = seenPrompts.length === 1;
        return {
          providerId: 'agy-provider',
          modelId: 'agy-model',
          data: input.outputSchema.parse({
            newThemes: isFirst
              ? [{ slug: 'batch-one-anchor-theme', label: 'Batch One Anchor Theme', takeaway: 'Core theme from batch 1', description: 'Anchored theme' }]
              : [],
            slices: ids.map((id) => makeSliceForAnchor(id, 'batch-one-anchor-theme')),
          }),
        };
      },
    };

    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    const out = await slicer.run(
      { title: '228 Anchor Paper', filename: 'paper228.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id },
    );

    assert.equal(out.anchorCount, 228);
    assert.equal(out.slices.length, 228);
    assert.equal(seenPrompts.length, 23);
    for (const p of seenPrompts) {
      assert.ok(p.batchAnchors.length > 0 && p.batchAnchors.length <= 10, `Batch size must be <=10, got ${p.batchAnchors.length}`);
    }
    for (let i = 1; i < seenPrompts.length; i++) {
      assert.ok(
        seenPrompts[i]!.userPrompt.includes('batch-one-anchor-theme'),
        `Batch ${i + 1} prompt must include batch-1 theme slug`,
      );
    }
    const dbAnchors = await dbCtx.db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.sourceId, out.source.id));
    assert.equal(dbAnchors.length, 228);
    assert.deepEqual(
      out.slices.map((s) => s.anchorId),
      dbAnchors.sort((a, b) => a.sortOrder - b.sortOrder).map((a) => a.id),
    );
  });

  it('T10: Recovers throwing batch (5+5 split), partial-missing batch, and duplicate/foreign anchorIds in single retry round', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 't10-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'T10 Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 35);
    let mainCalls = 0;
    const retryBatchSizes: number[] = [];
    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'openai_compatible' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        const isRetry = input.userPrompt.includes('Batch retry-');
        if (isRetry) {
          retryBatchSizes.push(ids.length);
          return {
            providerId: 'mock-p',
            modelId: 'mock-m',
            data: input.outputSchema.parse({
              newThemes: [],
              slices: ids.map((id) => makeSliceForAnchor(id)),
            }),
          };
        }
        const callNo = ++mainCalls;
        // Batch 2 (anchors 11..20): throw error
        if (ids.includes(anchors[10]!.id)) {
          throw new Error('Transient batch 2 failure');
        }
        // Batch 3 (anchors 21..30): omit last 3 anchors
        if (ids.includes(anchors[20]!.id)) {
          return {
            providerId: 'mock-p',
            modelId: 'mock-m',
            data: input.outputSchema.parse({
              newThemes: [],
              slices: ids.slice(0, ids.length - 3).map((id) => makeSliceForAnchor(id)),
            }),
          };
        }
        // Batch 4 (anchors 31..35): duplicate first anchorId + foreign anchorId + omit last anchor
        if (ids.includes(anchors[30]!.id)) {
          return {
            providerId: 'mock-p',
            modelId: 'mock-m',
            data: input.outputSchema.parse({
              newThemes: [],
              slices: [
                makeSliceForAnchor(ids[0]!),
                makeSliceForAnchor(ids[0]!),
                makeSliceForAnchor('FOREIGN-ANC-999'),
                ...ids.slice(1, ids.length - 1).map((id) => makeSliceForAnchor(id)),
              ],
            }),
          };
        }
        return {
          providerId: 'mock-p',
          modelId: 'mock-m',
          data: input.outputSchema.parse({
            newThemes: callNo === 1 ? [{ slug: 'urban-lighting', label: 'Urban Lighting', takeaway: 'Lighting', description: 'Lighting' }] : [],
            slices: ids.map((id) => makeSliceForAnchor(id)),
          }),
        };
      },
    };

    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    const out = await slicer.run(
      { title: 'T10 Paper', filename: 't10.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id },
    );

    assert.equal(out.slices.length, 35);
    assert.equal(new Set(out.slices.map((s) => s.anchorId)).size, 35, 'No duplicate anchorIds');
    // Failed batch 2 (10 anchors) splits into 5 + 5, plus 4 scattered missing (3 from batch 3 + 1 from batch 4)
    assert.deepEqual([...retryBatchSizes].sort((a, b) => a - b), [4, 5, 5]);
    const runs = await dbCtx.db.select().from(schema.agentSkillRuns).where(eq(schema.agentSkillRuns.projectId, project.id));
    const syn = (runs[0]!.outputSummaryJson as Record<string, unknown>).synthesis as {
      batchesTotal: number; batchesFailed: number; batchesRetried: number; llmSliceCount: number; backfilledSliceCount: number;
    };
    assert.equal(syn.batchesTotal, 4);
    assert.equal(syn.batchesFailed, 1);
    assert.equal(syn.batchesRetried, 3);
    assert.equal(syn.llmSliceCount, 35);
    assert.equal(syn.backfilledSliceCount, 0);
  });

  it('T11: Single batch timeout aborts its own signal without misclassifying as user cancellation', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 't11-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'T11 Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 25);
    let timedOutSignalAborted = false;
    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'antigravity_acp' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        const isRetry = input.userPrompt.includes('Batch retry-');
        // Batch 2 hangs on main round and rejects with AbortError when its signal aborts (mimicking killed CLI subprocess)
        if (!isRetry && ids.includes(anchors[10]!.id)) {
          return await new Promise<never>((_resolve, reject) => {
            input.signal?.addEventListener('abort', () => {
              timedOutSignalAborted = true;
              const abortErr = new Error('CLI subprocess killed on batch abort');
              abortErr.name = 'AbortError';
              reject(abortErr);
            }, { once: true });
          });
        }
        return {
          providerId: 'agy-p',
          modelId: 'agy-m',
          data: input.outputSchema.parse({
            newThemes: [],
            slices: ids.map((id) => makeSliceForAnchor(id)),
          }),
        };
      },
    };

    const userController = new AbortController();
    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors), batchTimeoutMs: 120 });
    const out = await slicer.run(
      { title: 'T11 Timeout Paper', filename: 't11.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id, signal: userController.signal },
    );

    assert.equal(timedOutSignalAborted, true, 'Timed-out batch AbortController must abort underlying call signal');
    assert.equal(userController.signal.aborted, false, 'Caller user signal must remain untouched');
    assert.equal(out.slices.length, 25, 'All 25 anchors must complete cleanly after single-batch timeout');
  });

  it('T12: Circuit breaker opens after 3 consecutive failures (calls <= 1 + 3 + concurrency) and backfills all slices', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 't12-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'T12 Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 120); // 12 batches
    let totalCalls = 0;
    const agyConcurrency = 3;
    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'antigravity_acp' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured() {
        totalCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('Simulated persistent CLI outage');
      },
    };

    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    const out = await slicer.run(
      { title: 'T12 Outage Paper', filename: 't12.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id },
    );

    assert.ok(totalCalls <= 1 + 3 + agyConcurrency, `Expected calls <= ${1 + 3 + agyConcurrency}, got ${totalCalls}`);
    assert.equal(out.slices.length, 120, 'All 120 slices must be deterministically backfilled');
    const runs = await dbCtx.db.select().from(schema.agentSkillRuns).where(eq(schema.agentSkillRuns.projectId, project.id));
    const summary = runs[0]!.outputSummaryJson as Record<string, unknown>;
    assert.equal(summary.fallbackUsed, true);
    const syn = summary.synthesis as { circuitOpen: boolean; batchesRetried: number; backfilledSliceCount: number; failureReasons: string[] };
    assert.equal(syn.circuitOpen, true);
    assert.equal(syn.batchesRetried, 0);
    assert.equal(syn.backfilledSliceCount, 120);
    assert.ok(syn.failureReasons.length >= 1 && syn.failureReasons.length <= 5);
  });

  it('T13: Mid-synthesis user cancellation rolls back with zero DB writes and cleans up blobs', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobRoot = path.join(suiteRoot, 't13-blobs');
    const blobStorage = new LocalFsBlobStorage(blobRoot);
    const { project } = await createBlankProject(dbCtx.db, { title: 'T13 Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 30);
    const userController = new AbortController();
    let calls = 0;
    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'antigravity_acp' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        calls += 1;
        if (calls === 2) {
          userController.abort();
          const err = new Error('Cancelled by user');
          err.name = 'AbortError';
          throw err;
        }
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        return {
          providerId: 'agy-p',
          modelId: 'agy-m',
          data: input.outputSchema.parse({ newThemes: [], slices: ids.map((id) => makeSliceForAnchor(id)) }),
        };
      },
    };

    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    await assert.rejects(
      () =>
        slicer.run(
          { title: 'T13 Cancel Paper', filename: 't13.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n%cancel').toString('base64') },
          { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id, signal: userController.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );

    const sources = await dbCtx.db.select().from(schema.sources).where(eq(schema.sources.projectId, project.id));
    const dbAnchors = await dbCtx.db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.projectId, project.id));
    const dbSlices = await dbCtx.db.select().from(schema.dataSlices).where(eq(schema.dataSlices.projectId, project.id));
    assert.equal(sources.length, 0);
    assert.equal(dbAnchors.length, 0);
    assert.equal(dbSlices.length, 0);
  });

  it('T14: Single source with 450 anchors inserts cleanly in chunks and round-trips via snapshot & backup export/import', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 't14-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'T14 450-Anchor Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 450);
    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    const out = await slicer.run(
      { title: '450 Anchor Monograph', filename: 'mono450.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n%450').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: NO_MODEL_ROUTER, projectId: project.id },
    );

    assert.equal(out.anchorCount, 450);
    assert.equal(out.slices.length, 450);

    const snap = await hydrateWorkspaceState(dbCtx.db, project.id);
    assert.equal(snap.slices.length, 450);

    const exported = await exportProjectBundle(dbCtx.db, project.id);
    assert.equal(exported.sourceAnchors.length, 450);
    assert.equal(exported.slices.length, 450);

    const imported = await importProjectBundle(dbCtx.db, exported, { mode: 'create_new', title: 'T14 Reimported' });
    const importedSnap = await hydrateWorkspaceState(dbCtx.db, imported.project.id);
    assert.equal(importedSnap.slices.length, 450);
    const importedAnchors = await dbCtx.db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.projectId, imported.project.id));
    assert.equal(importedAnchors.length, 450);
  });

  it('Remote PP-StructureV3 tracks failedPages on serial stop without silently dropping remaining pages', async (t) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ready', device: 'cpu', maxConcurrency: 1, recommendedBatchSize: 2 }));
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw) as { startPage?: number; endPage?: number };
        const startPage = body.startPage ?? 1;
        if (startPage >= 3 && startPage <= 4) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Simulated PP crash on pages 3-4' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          totalPages: 6,
          parsedPages: [startPage, startPage + 1],
          result: {
            layoutParsingResults: [startPage, startPage + 1].map((p) => ({
              pageNo: p,
              prunedResult: {
                width: 1000,
                height: 1400,
                parsing_res_list: [{ block_label: 'text', block_content: `Remote PP page ${p} content with empirical observations.`, block_bbox: [50, 100, 900, 220] }],
              },
            })),
          },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    t.after(async () => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const remoteRes = await tryRemotePaddleXPStructureV3(
      {
        projectId: 'p-pp',
        sourceId: 'SRC-PP',
        title: 'Remote PP Fail Test',
        filename: 'remote6.pdf',
        mimeType: 'application/pdf',
        modality: 'document',
        buffer: Buffer.from('%PDF-1.4\n%remote'),
      },
      { modelRouter: NO_MODEL_ROUTER },
      { FIELDNOTES_PP_STRUCTURE_URL: `http://127.0.0.1:${port}/layout-parsing`, FIELDNOTES_PP_STRUCTURE_BATCH_SIZE: '2', FIELDNOTES_PP_STRUCTURE_CONCURRENCY: '1' },
    );

    assert.ok(remoteRes);
    assert.equal(remoteRes.pdfExtractionStats?.totalPages, 6);
    assert.deepEqual(
      remoteRes.pdfExtractionStats?.failedPages.map((fp) => fp.pageNo),
      [3, 4, 5, 6],
      'Serial stop must record failed range AND all skipped trailing pages in failedPages',
    );
  });

  it('P1-1: Provider-internal AbortError before batch timer is treated as single-batch failure (5+5 retry -> 228 LLM slices, 0 backfill) while real ctx.signal.abort() still writes 0 rows', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 'p1-1-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'P1-1 Provider AbortError Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 228);
    const callerController = new AbortController();
    const retryBatchSizes: number[] = [];
    let batch2SawProviderAbort = false;

    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'gemini_api' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const label = /RULE \(Batch ([^/]+)/.exec(input.userPrompt)?.[1] ?? '';
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        if (label === '2') {
          assert.equal(input.signal?.aborted, false, 'Outer batch timer must not have fired yet');
          assert.equal(callerController.signal.aborted, false, 'Caller signal must not be aborted');
          batch2SawProviderAbort = true;
          throw new DOMException('Gemini request timed out', 'AbortError');
        }
        if (label.startsWith('retry-')) {
          retryBatchSizes.push(ids.length);
        }
        return {
          providerId: 'gemini-p',
          modelId: 'gemini-2.5-pro',
          data: input.outputSchema.parse({
            newThemes: label === '1' ? [{ slug: 'urban-lighting', label: 'Urban Lighting', takeaway: 'Lighting', description: 'Lighting' }] : [],
            slices: ids.map((id) => makeSliceForAnchor(id)),
          }),
        };
      },
    };

    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    const out = await slicer.run(
      { title: 'P1-1 Provider Timeout Paper', filename: 'p1-1.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n%p1-1').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id, signal: callerController.signal },
    );

    assert.equal(batch2SawProviderAbort, true);
    assert.equal(callerController.signal.aborted, false);
    assert.deepEqual(retryBatchSizes, [5, 5], 'Failed 10-anchor batch 2 must retry as 5+5');
    assert.equal(out.anchorCount, 228);
    assert.equal(out.slices.length, 228);
    assert.equal(new Set(out.slices.map((s) => s.anchorId)).size, 228);
    const runs = await dbCtx.db.select().from(schema.agentSkillRuns).where(eq(schema.agentSkillRuns.projectId, project.id));
    const syn = (runs[0]!.outputSummaryJson as Record<string, unknown>).synthesis as {
      batchesTotal: number; batchesFailed: number; batchesRetried: number; llmSliceCount: number; backfilledSliceCount: number; circuitOpen: boolean;
    };
    assert.equal(syn.batchesTotal, 23);
    assert.equal(syn.batchesFailed, 1);
    assert.equal(syn.batchesRetried, 2);
    assert.equal(syn.llmSliceCount, 228);
    assert.equal(syn.backfilledSliceCount, 0);
    assert.equal(syn.circuitOpen, false);

    // Contrast: genuine caller cancellation via ctx.signal.abort() still aborts with 0 DB writes
    const { project: cancelProject } = await createBlankProject(dbCtx.db, { title: 'P1-1 Real Cancel Project' });
    const realCancelController = new AbortController();
    const cancelRouter: ModelRouterInterface = {
      ...router,
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const label = /RULE \(Batch ([^/]+)/.exec(input.userPrompt)?.[1] ?? '';
        if (label === '2') {
          realCancelController.abort();
          throw new DOMException('Cancelled by caller', 'AbortError');
        }
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        return {
          providerId: 'gemini-p',
          modelId: 'gemini-2.5-pro',
          data: input.outputSchema.parse({ newThemes: [], slices: ids.map((id) => makeSliceForAnchor(id)) }),
        };
      },
    };
    await assert.rejects(
      () =>
        slicer.run(
          { title: 'P1-1 Real Cancel Paper', filename: 'p1-1-cancel.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n%p1-1c').toString('base64') },
          { db: dbCtx.db, blobStorage, modelRouter: cancelRouter, projectId: cancelProject.id, signal: realCancelController.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const cancelSlices = await dbCtx.db.select().from(schema.dataSlices).where(eq(schema.dataSlices.projectId, cancelProject.id));
    const cancelAnchors = await dbCtx.db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.projectId, cancelProject.id));
    assert.equal(cancelSlices.length, 0);
    assert.equal(cancelAnchors.length, 0);
  });

  it('P1-2: Out-of-order concurrent failures on non-adjacent batches 2, 4, 6 (with 3, 5 slow-succeeding) do NOT falsely open circuit breaker', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 'p1-2-blobs'));
    const { project } = await createBlankProject(dbCtx.db, { title: 'P1-2 Skewed Concurrency Project' });

    const anchors = makeSyntheticAnchors('SRC-01', 228);
    const completedOrder: string[] = [];
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async getSlotProviderKind(slot) {
        return slot === 'fast_extract' ? 'antigravity_acp' : null;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new ModelNotConfiguredError('embedding');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const label = /RULE \(Batch ([^/]+)/.exec(input.userPrompt)?.[1] ?? '';
        const batchNum = Number(label);
        const isMain = Number.isInteger(batchNum) && batchNum >= 1;
        const failThis = isMain && [2, 4, 6].includes(batchNum);
        await pause(isMain && [3, 5].includes(batchNum) ? 120 : 10);
        completedOrder.push(`${label}${failThis ? 'F' : 'S'}`);
        if (failThis) throw new Error(`Temporary transient failure on batch ${label}`);
        const ids = extractAnchorIdsFromPrompt(input.userPrompt);
        return {
          providerId: 'agy-p',
          modelId: 'agy-m',
          data: input.outputSchema.parse({
            newThemes: batchNum === 1 ? [{ slug: 'urban-lighting', label: 'Urban Lighting', takeaway: 'Lighting', description: 'Lighting' }] : [],
            slices: ids.map((id) => makeSliceForAnchor(id)),
          }),
        };
      },
    };

    const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
    const out = await slicer.run(
      { title: 'P1-2 Skewed Paper', filename: 'p1-2.pdf', mimeType: 'application/pdf', fileBase64: Buffer.from('%PDF-1.4\n%p1-2').toString('base64') },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id },
    );

    // Confirm completion order really experienced 2F, 4F, 6F before 3S/5S
    assert.ok(completedOrder.indexOf('6F') < completedOrder.indexOf('3S'), `Expected out-of-order completion (6F before 3S), got: ${completedOrder.slice(0, 8).join(', ')}`);
    assert.equal(out.anchorCount, 228);
    assert.equal(out.slices.length, 228);
    assert.equal(new Set(out.slices.map((s) => s.anchorId)).size, 228);
    const runs = await dbCtx.db.select().from(schema.agentSkillRuns).where(eq(schema.agentSkillRuns.projectId, project.id));
    const syn = (runs[0]!.outputSummaryJson as Record<string, unknown>).synthesis as {
      batchesTotal: number; batchesFailed: number; batchesRetried: number; llmSliceCount: number; backfilledSliceCount: number; circuitOpen: boolean;
    };
    assert.equal(syn.circuitOpen, false, 'Non-adjacent failures (batches 2, 4, 6) must NOT open circuit breaker');
    assert.equal(syn.batchesTotal, 23);
    assert.equal(syn.batchesFailed, 3);
    assert.equal(syn.batchesRetried, 6);
    assert.equal(syn.llmSliceCount, 228);
    assert.equal(syn.backfilledSliceCount, 0);
  });

  it('P1-3: Skewed all-fail (batches 3 & 6 slow-failing, others fast-failing under 3-way concurrency) enforces hard call quota <= 1 + 3 + concurrency', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(suiteRoot, 'p1-3-blobs'));
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const agyConcurrency = 3;
    const hardQuota = 1 + 3 + agyConcurrency; // 7

    for (const skew of [false, true]) {
      const { project } = await createBlankProject(dbCtx.db, { title: `P1-3 All-Fail Quota skew=${skew}` });
      const anchors = makeSyntheticAnchors('SRC-01', 228); // 23 batches
      const seenBatches: number[] = [];

      const router: ModelRouterInterface = {
        async isSlotConfigured(slot) {
          return slot === 'fast_extract';
        },
        async getSlotProviderKind(slot) {
          return slot === 'fast_extract' ? 'antigravity_acp' : null;
        },
        async getOnboardingStatus() {
          throw new Error('not needed');
        },
        async embedTexts() {
          throw new ModelNotConfiguredError('embedding');
        },
        async generateStructured(input) {
          const batchNum = Number(/RULE \(Batch (\d+)\//.exec(input.userPrompt)?.[1] ?? '0');
          seenBatches.push(batchNum);
          await pause(skew && (batchNum === 3 || batchNum === 6) ? 260 : 15);
          throw new Error(`Simulated persistent outage on batch ${batchNum}`);
        },
      };

      const slicer = createMultimodalSlicerSkill({ parser: makeStaticParser(anchors) });
      const out = await slicer.run(
        { title: `P1-3 Outage skew=${skew}`, filename: `p1-3-${skew}.pdf`, mimeType: 'application/pdf', fileBase64: Buffer.from(`%PDF-1.4\n%p1-3-${skew}`).toString('base64') },
        { db: dbCtx.db, blobStorage, modelRouter: router, projectId: project.id },
      );

      assert.ok(
        seenBatches.length <= hardQuota,
        `skew=${skew}: expected <= ${hardQuota} calls, got ${seenBatches.length} (${seenBatches.join(',')})`,
      );
      assert.equal(out.anchorCount, 228);
      assert.equal(out.slices.length, 228);
      assert.equal(new Set(out.slices.map((s) => s.anchorId)).size, 228);
      const runs = await dbCtx.db.select().from(schema.agentSkillRuns).where(eq(schema.agentSkillRuns.projectId, project.id));
      const summary = runs[0]!.outputSummaryJson as Record<string, unknown>;
      assert.equal(summary.fallbackUsed, true);
      const syn = summary.synthesis as {
        circuitOpen: boolean; batchesRetried: number; llmSliceCount: number; backfilledSliceCount: number;
      };
      assert.equal(syn.circuitOpen, true);
      assert.equal(syn.batchesRetried, 0);
      assert.equal(syn.llmSliceCount, 0);
      assert.equal(syn.backfilledSliceCount, 228);
    }
  });

  it('T15: Static check confirms MAX_PP_ANCHORS_PER_DOCUMENT appears 0 times in source tree', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const scanDirs = [path.join(repoRoot, 'server'), path.join(repoRoot, 'src')];
    const hits: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
          await walk(full);
        } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
          if (entry.name === 'unlock42AndLongPdfResilience.test.ts') continue;
          const content = await fs.readFile(full, 'utf8');
          if (content.includes('MAX_PP_ANCHORS_PER_DOCUMENT')) {
            hits.push(path.relative(repoRoot, full));
          }
        }
      }
    };

    for (const dir of scanDirs) await walk(dir);
    assert.deepEqual(hits, [], `Found forbidden MAX_PP_ANCHORS_PER_DOCUMENT in: ${hits.join(', ')}`);
  });
});
