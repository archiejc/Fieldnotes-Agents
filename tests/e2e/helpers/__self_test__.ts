import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { chromium } from '@playwright/test';
import { createApiClient } from './apiClient';
import {
  computePngCrc32,
  createCorruptedFixture,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  createZeroByteFixture,
} from './mediaFixtures';
import { createMockCodexCli } from './mockCodexCli';
import {
  computeTopicSensitiveEmbedding,
  cosineSimilarity,
  normalizeVectorTo768,
  startMockLlmServer,
  type MockLlmServerHandle,
} from './mockLlmServer';
import {
  assertNonSystemScratchPath,
  createWorkerScratchDir,
  resolveScratchRoot,
} from './serverHarness';
import { streamSidekickSse } from './sseClient';
import {
  addCase04PresetViaModal,
  createBlankProjectViaUi,
  ensureSidekickThreadOpen,
  getAddSourceModal,
  getModelSetupCardLocators,
  openWorkbench,
  pasteNoteViaModal,
  switchProjectViaUi,
} from './uiSelectors';
import { CASE_04_EXPECTED } from './wireTypes';

// Recursive strict Draft 2020-12 JSON Schema validator for self-testing mockLlmServer
function assertValidStrictJsonSchema(
  value: unknown,
  rawSchema: Record<string, unknown>,
  rootSchema: Record<string, unknown> = rawSchema,
  jsonPath = '$',
): void {
  let schema = rawSchema;
  let hops = 0;
  while (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/') && hops < 16) {
    const parts = schema.$ref
      .slice(2)
      .split('/')
      .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target: unknown = rootSchema;
    for (const p of parts) {
      target = (target as Record<string, unknown>)[p];
    }
    schema = target as Record<string, unknown>;
    hops += 1;
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = (schema.anyOf as Array<Record<string, unknown>>).some((branch) => {
      try {
        assertValidStrictJsonSchema(value, branch, rootSchema, jsonPath);
        return true;
      } catch {
        return false;
      }
    });
    assert.equal(
      matched,
      true,
      `Value at ${jsonPath} did not match any branch of anyOf: ${JSON.stringify(value)}`,
    );
    return;
  }

  if (Array.isArray(schema.type)) {
    const types = schema.type as string[];
    if (value === null) {
      assert.equal(types.includes('null'), true, `Null not allowed at ${jsonPath}`);
      return;
    }
    const nonNull = types.filter((t) => t !== 'null');
    assertValidStrictJsonSchema(
      value,
      { ...schema, type: nonNull.length === 1 ? nonNull[0] : nonNull },
      rootSchema,
      jsonPath,
    );
    return;
  }

  if ('const' in schema) {
    assert.deepEqual(value, schema.const, `Const mismatch at ${jsonPath}`);
    return;
  }

  if (Array.isArray(schema.enum)) {
    assert.equal(
      schema.enum.includes(value),
      true,
      `Enum mismatch at ${jsonPath}: got ${JSON.stringify(value)}, expected one of ${JSON.stringify(schema.enum)}`,
    );
  }

  const t = schema.type;
  if (t === 'null') {
    assert.equal(value, null, `Expected null at ${jsonPath}`);
    return;
  }
  if (t === 'string') {
    assert.equal(typeof value, 'string', `Expected string at ${jsonPath}`);
    if (typeof schema.minLength === 'number') {
      assert.ok((value as string).length >= schema.minLength, `String too short at ${jsonPath}`);
    }
    return;
  }
  if (t === 'boolean') {
    assert.equal(typeof value, 'boolean', `Expected boolean at ${jsonPath}`);
    return;
  }
  if (t === 'number' || t === 'integer') {
    assert.equal(typeof value, 'number', `Expected number at ${jsonPath}`);
    assert.ok(Number.isFinite(value as number), `Expected finite number at ${jsonPath}`);
    if (t === 'integer') {
      assert.equal(Number.isInteger(value as number), true, `Expected integer at ${jsonPath}`);
    }
    if (typeof schema.minimum === 'number') {
      assert.ok((value as number) >= schema.minimum, `Below minimum at ${jsonPath}`);
    }
    if (typeof schema.maximum === 'number') {
      assert.ok((value as number) <= schema.maximum, `Above maximum at ${jsonPath}`);
    }
    return;
  }
  if (t === 'array') {
    assert.equal(Array.isArray(value), true, `Expected array at ${jsonPath}`);
    const arr = value as unknown[];
    if (typeof schema.minItems === 'number') {
      assert.ok(arr.length >= schema.minItems, `Too few items at ${jsonPath}`);
    }
    if (typeof schema.maxItems === 'number') {
      assert.ok(arr.length <= schema.maxItems, `Too many items at ${jsonPath}`);
    }
    if (Array.isArray(schema.prefixItems)) {
      (schema.prefixItems as Array<Record<string, unknown>>).forEach((sub, idx) => {
        assertValidStrictJsonSchema(arr[idx], sub, rootSchema, `${jsonPath}[${idx}]`);
      });
    } else if (schema.items && typeof schema.items === 'object') {
      arr.forEach((item, idx) => {
        assertValidStrictJsonSchema(
          item,
          schema.items as Record<string, unknown>,
          rootSchema,
          `${jsonPath}[${idx}]`,
        );
      });
    }
    return;
  }
  if (t === 'object' || schema.properties) {
    assert.ok(
      value !== null && typeof value === 'object' && !Array.isArray(value),
      `Expected object at ${jsonPath}`,
    );
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const reqList = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const reqKey of reqList) {
      assert.equal(reqKey in obj, true, `Missing required property "${reqKey}" at ${jsonPath}`);
    }
    if (schema.additionalProperties === false) {
      for (const actualKey of Object.keys(obj)) {
        assert.equal(
          actualKey in props,
          true,
          `Forbidden additional property "${actualKey}" at ${jsonPath}`,
        );
      }
    }
    for (const [k, subSchema] of Object.entries(props)) {
      if (k in obj) {
        assertValidStrictJsonSchema(obj[k], subSchema, rootSchema, `${jsonPath}.${k}`);
      }
    }
  }
}

function runCommandCapture(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; stdinText?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; errorCode?: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cmd, args, {
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.once('error', (err: NodeJS.ErrnoException) => {
      resolve({
        code: null,
        stdout,
        stderr: stderr + String(err.message),
        errorCode: err.code,
      });
    });
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf-8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf-8');
    });
    child.once('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

describe('E2E Shared Harness & Fixtures Standalone Self-Test (__self_test__.ts)', () => {
  let suiteScratchDir = '';
  let mockLlm: MockLlmServerHandle;

  before(async () => {
    suiteScratchDir = createWorkerScratchDir('self-test');
    mockLlm = await startMockLlmServer();
  });

  after(async () => {
    if (mockLlm) {
      await mockLlm.close();
    }
    if (suiteScratchDir && fs.existsSync(suiteScratchDir)) {
      fs.rmSync(suiteScratchDir, { recursive: true, force: true });
    }
  });

  it('1. enforces non-system scratch directories with 0700 permissions and Case #04 wire parity', () => {
    const root = resolveScratchRoot();
    assert.ok(path.isAbsolute(root));
    assert.equal(assertNonSystemScratchPath(root), root);
    assert.equal(path.dirname(suiteScratchDir), root);
    const childDir = createWorkerScratchDir('perm-check', suiteScratchDir);
    const stat = fs.statSync(childDir);
    assert.equal(stat.mode & 0o777, 0o700);

    const forbiddenSysPath = '/' + ['t', 'm', 'p'].join('') + '/forbidden-probe';
    assert.throws(() => assertNonSystemScratchPath(forbiddenSysPath), /Forbidden system temp/);

    fs.rmSync(childDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(childDir), false);

    assert.equal(CASE_04_EXPECTED.projectId, 'case-04-east-alley');
    assert.equal(CASE_04_EXPECTED.counts.sources, 5);
    assert.equal(CASE_04_EXPECTED.counts.slices, 11);
    assert.equal(CASE_04_EXPECTED.counts.nodes, 7);
    assert.equal(CASE_04_EXPECTED.counts.edges, 6);
  });

  it('2. generates byte-valid PDF, WAV, PNG (CRC32 + BBox), MP4 (ISO BMFF H.264 I_PCM), and negative fixtures', () => {
    // 2a. PDF
    const pdf = createPdfFixture({ pageCount: 3 });
    assert.equal(pdf.mimeType, 'application/pdf');
    assert.ok(pdf.sizeBytes >= 4096, `Expected PDF >= 4KB, got ${pdf.sizeBytes}`);
    assert.equal(pdf.buffer.subarray(0, 8).toString('ascii'), '%PDF-1.4');
    const pdfAscii = pdf.buffer.toString('latin1');
    assert.ok(pdfAscii.trimEnd().endsWith('%%EOF'));
    const pageMatches = pdfAscii.match(/\/Type \/Page\b/g) ?? [];
    assert.equal(pageMatches.length, 3);

    // Verify exact xref byte offsets
    const startXrefMatch = /startxref\n(\d+)\n%%EOF/.exec(pdfAscii);
    assert.ok(startXrefMatch, 'Missing startxref in PDF');
    const xrefPos = Number(startXrefMatch[1]);
    assert.equal(pdfAscii.slice(xrefPos, xrefPos + 5), 'xref\n');
    const xrefEntries = [...pdfAscii.slice(xrefPos).matchAll(/(\d{10}) 00000 n \n/g)];
    assert.ok(xrefEntries.length >= 9);
    xrefEntries.forEach((m, idx) => {
      const objOffset = Number(m[1]);
      const objHeader = pdf.buffer.subarray(objOffset, objOffset + 12).toString('ascii');
      assert.ok(
        objHeader.startsWith(`${idx + 1} 0 obj\n`),
        `PDF xref entry ${idx + 1} pointed to "${objHeader}" instead of "${idx + 1} 0 obj"`,
      );
    });

    // 2b. WAV (12s @ 24kHz 16-bit mono = 576,044 bytes)
    const wav = createWavFixture();
    assert.equal(wav.mimeType, 'audio/wav');
    assert.equal(wav.sizeBytes, 576_044);
    assert.equal(wav.buffer.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.buffer.readUInt32LE(4), 576_036);
    assert.equal(wav.buffer.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.buffer.toString('ascii', 12, 16), 'fmt ');
    assert.equal(wav.buffer.readUInt16LE(20), 1); // PCM
    assert.equal(wav.buffer.readUInt16LE(22), 1); // mono
    assert.equal(wav.buffer.readUInt32LE(24), 24_000);
    assert.equal(wav.buffer.readUInt16LE(34), 16);
    assert.equal(wav.buffer.toString('ascii', 36, 40), 'data');
    assert.equal(wav.buffer.readUInt32LE(40), 576_000);

    // 2c. PNG (320x200 + IEEE 802.3 CRC32 + BBox pixel verification)
    const png = createPngFixture({
      width: 320,
      height: 200,
      highlights: [{ x: 20, y: 20, w: 25, h: 25, r: 250, g: 140, b: 12 }],
    });
    assert.equal(png.mimeType, 'image/png');
    assert.deepEqual(
      [...png.buffer.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    );
    let pos = 8;
    const chunkTypes: string[] = [];
    const idatParts: Buffer[] = [];
    while (pos < png.buffer.length) {
      const len = png.buffer.readUInt32BE(pos);
      const cType = png.buffer.toString('ascii', pos + 4, pos + 8);
      const cData = png.buffer.subarray(pos + 8, pos + 8 + len);
      const expectedCrc = png.buffer.readUInt32BE(pos + 8 + len);
      const actualCrc = computePngCrc32(png.buffer.subarray(pos + 4, pos + 8 + len));
      assert.equal(actualCrc, expectedCrc, `CRC32 mismatch on PNG chunk ${cType}`);
      chunkTypes.push(cType);
      if (cType === 'IHDR') {
        assert.equal(cData.readUInt32BE(0), 320);
        assert.equal(cData.readUInt32BE(4), 200);
      } else if (cType === 'IDAT') {
        idatParts.push(cData);
      }
      pos += 12 + len;
    }
    assert.deepEqual(chunkTypes, ['IHDR', 'IDAT', 'IEND']);
    const inflated = zlib.inflateSync(Buffer.concat(idatParts));
    assert.equal(inflated.length, 200 * (1 + 320 * 3));
    // Border pixel at (64, 40) corresponds to x=20%, y=20% -> exact highlight RGB (250, 140, 12)
    const borderPxIdx = 40 * (1 + 320 * 3) + 1 + 64 * 3;
    assert.equal(inflated[borderPxIdx], 250);
    assert.equal(inflated[borderPxIdx + 1], 140);
    assert.equal(inflated[borderPxIdx + 2], 12);

    // 2d. MP4 (ISO BMFF ftypisom + moov + mdat, H.264 Baseline profile_idc=66 I_PCM)
    const mp4 = createMp4Fixture();
    assert.equal(mp4.mimeType, 'video/mp4');
    assert.ok(mp4.sizeBytes > 500_000, `Expected MP4 > 500KB, got ${mp4.sizeBytes}`);
    const topBoxes: string[] = [];
    let mp4Cursor = 0;
    let mdatStart = 0;
    let mdatEnd = 0;
    while (mp4Cursor < mp4.buffer.length) {
      const boxSize = mp4.buffer.readUInt32BE(mp4Cursor);
      const boxType = mp4.buffer.toString('ascii', mp4Cursor + 4, mp4Cursor + 8);
      topBoxes.push(boxType);
      if (boxType === 'mdat') {
        mdatStart = mp4Cursor + 8;
        mdatEnd = mp4Cursor + boxSize;
      }
      mp4Cursor += boxSize;
    }
    assert.deepEqual(topBoxes, ['ftyp', 'moov', 'mdat']);
    // Verify all 24 length-prefixed IDR NAL units in mdat have zero illegal 00 00 00..02 start-code collisions
    let sampleCursor = mdatStart;
    let idrCount = 0;
    while (sampleCursor < mdatEnd) {
      const nalLen = mp4.buffer.readUInt32BE(sampleCursor);
      const nal = mp4.buffer.subarray(sampleCursor + 4, sampleCursor + 4 + nalLen);
      assert.equal(nal[0] & 0x1f, 5, 'Expected IDR NAL unit type 5');
      let zc = 0;
      for (let i = 1; i < nal.length; i++) {
        if (zc >= 2) {
          assert.ok(nal[i] >= 0x03, `Unescaped start-code byte ${nal[i]} in IDR NAL ${idrCount}`);
        }
        zc = nal[i] === 0 ? zc + 1 : 0;
      }
      idrCount += 1;
      sampleCursor += 4 + nalLen;
    }
    assert.equal(idrCount, 24);

    // 2e. Negative fixtures
    const zero = createZeroByteFixture();
    assert.equal(zero.sizeBytes, 0);
    assert.equal(createCorruptedFixture('exe').mimeType, 'application/x-msdownload');
  });

  it('3. synthesizes strict JSON Schema outputs across all 7 skills, 3-tier fallbacks, hallucination toggle, and MRL embeddings', async () => {
    const postChat = async (body: Record<string, unknown>, authKey = 'sk-valid-test') => {
      const res = await fetch(`${mockLlm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authKey}`,
        },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    };

    // Skill 1 + ModalityParser strict schema
    const slicerSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'anchors', 'slices', 'proposedThemes'],
      properties: {
        summary: { type: 'string' },
        anchors: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['anchorKind', 'pageNo', 'locator', 'rawText', 'bbox', 'structuredPayload'],
            properties: {
              anchorKind: {
                type: 'string',
                enum: [
                  'paragraph',
                  'speaker_turn',
                  'table',
                  'formula',
                  'figure',
                  'footnote',
                  'audio_segment',
                  'audio_event',
                  'image_region',
                  'video_keyframe',
                ],
              },
              pageNo: { type: ['integer', 'null'] },
              locator: { type: 'string' },
              rawText: { type: 'string' },
              bbox: {
                anyOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['x', 'y', 'w', 'h'],
                    properties: {
                      x: { type: 'number', minimum: 0, maximum: 100 },
                      y: { type: 'number', minimum: 0, maximum: 100 },
                      w: { type: 'number', minimum: 0, maximum: 100 },
                      h: { type: 'number', minimum: 0, maximum: 100 },
                    },
                  },
                  { type: 'null' },
                ],
              },
              structuredPayload: {
                anyOf: [{ type: 'object' }, { type: 'null' }],
              },
            },
          },
        },
        slices: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['headline', 'summary', 'signals', 'themes', 'epistemicBoundary'],
            properties: {
              headline: { type: 'string' },
              summary: { type: 'string' },
              signals: { type: 'array', items: { type: 'string' } },
              themes: { type: 'array', items: { type: 'string' } },
              epistemicBoundary: { type: 'string', minLength: 12 },
            },
          },
        },
        proposedThemes: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'label', 'takeaway', 'description'],
            properties: {
              slug: { type: 'string' },
              label: { type: 'string' },
              takeaway: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
      },
    };

    const sk1Res = await postChat({
      model: 'mock-multimodal-v1',
      messages: [
        { role: 'system', content: 'Skill: multimodal-slicer' },
        { role: 'user', content: 'Parse uploaded Municipal_Audit.pdf for Lamp #07 and #WO-612.' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'multimodal_slicer_output', strict: true, schema: slicerSchema },
      },
    });
    assert.equal(sk1Res.status, 200);
    const sk1Data = JSON.parse(
      ((sk1Res.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as Record<string, unknown>;
    assertValidStrictJsonSchema(sk1Data, slicerSchema);
    const anchorKinds = (sk1Data.anchors as Array<{ anchorKind: string }>).map((a) => a.anchorKind);
    assert.ok(anchorKinds.includes('table') && anchorKinds.includes('formula'));

    // Skill 2: curation-scoper (normal & zero-match)
    const scoperSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['semanticQuery', 'modalityFilter', 'matchedSliceIds', 'resetFilters'],
      properties: {
        semanticQuery: { type: ['string', 'null'] },
        modalityFilter: {
          anyOf: [
            { type: 'string', enum: ['document', 'audio', 'image', 'video'] },
            { type: 'null' },
          ],
        },
        matchedSliceIds: { type: 'array', items: { type: 'string' } },
        resetFilters: { type: 'boolean' },
      },
    };
    const sk2Zero = await postChat({
      model: 'mock-fast-v1',
      messages: [
        { role: 'user', content: 'Slices: SLC-01, SLC-05. Filter query: __E2E_ZERO_MATCH__' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'curation_scoper', strict: true, schema: scoperSchema },
      },
    });
    const sk2ZeroData = JSON.parse(
      ((sk2Zero.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as { matchedSliceIds: string[] };
    assertValidStrictJsonSchema(sk2ZeroData, scoperSchema);
    assert.equal(sk2ZeroData.matchedSliceIds.length, 0);

    // Skill 3: ontology-architect (3 candidate lenses + Domain->Range integrity)
    const ontologySchema = {
      type: 'object',
      additionalProperties: false,
      required: ['entityTypes', 'relationTypes', 'lenses'],
      properties: {
        entityTypes: {
          type: 'array',
          minItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'name', 'color', 'description', 'examples'],
            properties: {
              slug: { type: 'string' },
              name: { type: 'string' },
              color: {
                type: 'string',
                enum: ['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest'],
              },
              description: { type: 'string' },
              examples: { type: 'string' },
            },
          },
        },
        relationTypes: {
          type: 'array',
          minItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'name', 'label', 'fromTypeSlug', 'toTypeSlug', 'description'],
            properties: {
              slug: { type: 'string' },
              name: { type: 'string' },
              label: { type: 'string' },
              fromTypeSlug: { type: 'string' },
              toTypeSlug: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
        lenses: {
          type: 'array',
          minItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'name', 'shortLabel', 'tagline', 'entityTypeSlugs', 'relationTypeSlugs'],
            properties: {
              slug: { type: 'string' },
              name: { type: 'string' },
              shortLabel: { type: 'string' },
              tagline: { type: 'string' },
              entityTypeSlugs: { type: 'array', items: { type: 'string' } },
              relationTypeSlugs: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    };
    const sk3Res = await postChat({
      model: 'mock-deep-v1',
      messages: [{ role: 'user', content: 'Induce 3 cold-start lenses from SLC-01, SLC-06.' }],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'ontology_architect_cold_start', strict: true, schema: ontologySchema },
      },
    });
    const sk3Data = JSON.parse(
      ((sk3Res.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as {
      entityTypes: Array<{ slug: string }>;
      relationTypes: Array<{ fromTypeSlug: string; toTypeSlug: string }>;
      lenses: Array<{ slug: string }>;
    };
    assertValidStrictJsonSchema(sk3Data, ontologySchema);
    assert.equal(sk3Data.lenses.length, 3);
    const validSlugs = new Set(sk3Data.entityTypes.map((e) => e.slug));
    for (const rel of sk3Data.relationTypes) {
      assert.ok(validSlugs.has(rel.fromTypeSlug), `Broken domain ${rel.fromTypeSlug}`);
      assert.ok(validSlugs.has(rel.toTypeSlug), `Broken range ${rel.toTypeSlug}`);
    }

    // Skill 4: kg-extractor-resolver (cross-modal co-reference aliases + observed triples)
    const extractorSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['entities', 'relations'],
      properties: {
        entities: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['canonicalName', 'aliases', 'entityTypeId', 'sliceId', 'sourceId', 'excerpt', 'confidence'],
            properties: {
              canonicalName: { type: 'string' },
              aliases: { type: 'array', items: { type: 'string' } },
              entityTypeId: { type: 'string' },
              sliceId: { type: 'string' },
              sourceId: { type: 'string' },
              excerpt: { type: 'string' },
              confidence: { type: 'number', minimum: 0, maximum: 1 },
            },
          },
        },
        relations: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['relationTypeId', 'fromEntityName', 'toEntityName', 'edgeNature', 'sliceIds'],
            properties: {
              relationTypeId: { type: 'string' },
              fromEntityName: { type: 'string' },
              toEntityName: { type: 'string' },
              edgeNature: { type: 'string', enum: ['observed', 'tension', 'hypothesis'] },
              sliceIds: { type: 'array', minItems: 1, items: { type: 'string' } },
            },
          },
        },
      },
    };
    const sk4Res = await postChat({
      model: 'mock-fast-v1',
      messages: [
        {
          role: 'user',
          content:
            'Skill: kg-extractor-resolver. EntityTypes: ET-ASSET, ET-PLACE. RelationTypes: RT-LOCATED. Sources: SRC-01, SRC-03. Slices: SLC-02, SLC-06.',
        },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'kg_extractor_resolver', strict: true, schema: extractorSchema },
      },
    });
    const sk4Data = JSON.parse(
      ((sk4Res.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as {
      entities: Array<{ canonicalName: string; aliases: string[] }>;
      relations: Array<{ edgeNature: string }>;
    };
    assertValidStrictJsonSchema(sk4Data, extractorSchema);
    assert.ok(sk4Data.entities.some((e) => e.aliases.includes('Relay Cabinet R-04')));
    assert.equal(sk4Data.relations[0]?.edgeNature, 'observed');

    // Skill 5: epistemic-auditor (tension + hypothesis + evidenceGaps)
    const auditorSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['inferredTriples', 'evidenceGaps'],
      properties: {
        inferredTriples: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['fromNodeId', 'toNodeId', 'relationTypeId', 'edgeNature', 'judgmentReason', 'sliceIds'],
            properties: {
              fromNodeId: { type: 'string' },
              toNodeId: { type: 'string' },
              relationTypeId: { type: 'string' },
              edgeNature: { type: 'string', enum: ['observed', 'tension', 'hypothesis'] },
              judgmentReason: { type: 'string' },
              sliceIds: { type: 'array', minItems: 1, items: { type: 'string' } },
            },
          },
        },
        evidenceGaps: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'label', 'detail', 'actionType', 'payload'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              detail: { type: 'string' },
              actionType: { type: 'string', enum: ['ingest_preset', 'open_add_source', 'review_lead'] },
              payload: { type: 'string' },
            },
          },
        },
      },
    };
    const sk5Res = await postChat({
      model: 'mock-deep-v1',
      messages: [
        {
          role: 'user',
          content:
            'Skill: epistemic-auditor. Nodes: node-blackout, node-wo-612, node-relay-r04. Relations: RT-CONTRADICTS, RT-CAUSES. Slices: SLC-04, SLC-06.',
        },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'epistemic_auditor', strict: true, schema: auditorSchema },
      },
    });
    const sk5Data = JSON.parse(
      ((sk5Res.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as { inferredTriples: Array<{ edgeNature: string }> };
    assertValidStrictJsonSchema(sk5Data, auditorSchema);
    assert.ok(sk5Data.inferredTriples.some((t) => t.edgeNature === 'tension'));
    assert.ok(sk5Data.inferredTriples.some((t) => t.edgeNature === 'hypothesis'));

    // OpenAI stream: true SSE chunks + Gemini REST + error & rejectDimensionsParam simulation
    const streamRes = await fetch(`${mockLlm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-fast-v1',
        stream: true,
        messages: [{ role: 'user', content: 'Slices: SLC-01, SLC-05. Focus audio.' }],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'curation_scoper', strict: true, schema: scoperSchema },
        },
      }),
    });
    assert.equal(streamRes.status, 200);
    const streamText = await streamRes.text();
    assert.ok(streamText.includes('data: [DONE]'));

    const gemRes = await fetch(
      `${mockLlm.origin}/v1beta/models/gemini-2.5-flash:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType: 'video/mp4', data: 'AAAA' } },
                { text: 'Parse video keyframes for East Alley.' },
              ],
            },
          ],
          generationConfig: { responseJsonSchema: slicerSchema },
        }),
      },
    );
    assert.equal(gemRes.status, 200);
    const gemJson = (await gemRes.json()) as {
      candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
    };
    const gemOut = JSON.parse(gemJson.candidates[0].content.parts[0].text) as {
      anchors: Array<{ anchorKind: string }>;
    };
    assertValidStrictJsonSchema(gemOut, slicerSchema);
    assert.equal(gemOut.anchors[0]?.anchorKind, 'video_keyframe');

    mockLlm.setMode({ simulateErrorStatus: 429, simulateErrorCount: 1 });
    const err429 = await postChat({ model: 'mock-fast-v1', messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(err429.status, 429);
    const okAfter429 = await postChat({ model: 'mock-fast-v1', messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(okAfter429.status, 200);

    mockLlm.setMode({ rejectDimensionsParam: true });
    const rejDim = await fetch(`${mockLlm.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-embed-768', dimensions: 768, input: 'test' }),
    });
    assert.equal(rejDim.status, 400);
    const okNoDim = await fetch(`${mockLlm.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-embed-768', input: 'test' }),
    });
    assert.equal(okNoDim.status, 200);
    mockLlm.resetMode();

    // Skill 6 (graph-curator EN/ZH), Skill 7 (grounded-synthesizer + hallucination toggle)
    const curatorSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['overrideKind', 'targetNodeId', 'mergedIntoNodeId', 'targetEdgeId', 'edgeNature', 'reason'],
      properties: {
        overrideKind: {
          type: 'string',
          enum: [
            'merge_node',
            'rename_node',
            'retype_node',
            'delete_node',
            'delete_edge',
            'set_edge_nature',
            'add_edge',
          ],
        },
        targetNodeId: { type: ['string', 'null'] },
        mergedIntoNodeId: { type: ['string', 'null'] },
        targetEdgeId: { type: ['string', 'null'] },
        edgeNature: {
          anyOf: [
            { type: 'string', enum: ['observed', 'tension', 'hypothesis'] },
            { type: 'null' },
          ],
        },
        reason: { type: 'string' },
      },
    };
    const sk6Zh = await postChat({
      model: 'mock-fast-v1',
      messages: [
        {
          role: 'user',
          content:
            'Nodes: node-east-alley (East Alley Junction), node-south-street (South Street). Instruction: 把东巷口和南街合并',
        },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'graph_curator', strict: true, schema: curatorSchema },
      },
    });
    const sk6Data = JSON.parse(
      ((sk6Zh.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as { overrideKind: string; targetNodeId: string; mergedIntoNodeId: string };
    assertValidStrictJsonSchema(sk6Data, curatorSchema);
    assert.equal(sk6Data.overrideKind, 'merge_node');
    assert.equal(sk6Data.targetNodeId, 'node-east-alley');
    assert.equal(sk6Data.mergedIntoNodeId, 'node-south-street');

    // Skill 7 hallucination injection toggle
    const synthSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'subtitle', 'sections'],
      properties: {
        title: { type: 'string' },
        subtitle: { type: 'string' },
        sections: {
          type: 'array',
          minItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['heading', 'takeaway', 'body', 'citedNodeIds', 'citedEdgeIds'],
            properties: {
              heading: { type: 'string' },
              takeaway: { type: 'string' },
              body: { type: 'string' },
              citedNodeIds: { type: 'array', items: { type: 'string' } },
              citedEdgeIds: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    };
    mockLlm.setMode({ injectHallucinatedCitations: true });
    const sk7Halluc = await postChat({
      model: 'mock-deep-v1',
      messages: [
        { role: 'user', content: 'Active nodes: node-lamp-07, node-wo-612. Active edges: REL-01, REL-05.' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'grounded_synthesizer', strict: true, schema: synthSchema },
      },
    });
    const sk7Data = JSON.parse(
      ((sk7Halluc.json.choices as Array<{ message: { content: string } }>)[0]).message.content,
    ) as { sections: Array<{ citedNodeIds: string[]; citedEdgeIds: string[] }> };
    assertValidStrictJsonSchema(sk7Data, synthSchema);
    assert.ok(sk7Data.sections[0].citedNodeIds.includes('node-hallucinated-999'));
    assert.ok(sk7Data.sections[0].citedEdgeIds.includes('REL-HALLUCINATED-999'));
    mockLlm.resetMode();

    // Tier 2 & Tier 3 structured output fallbacks
    mockLlm.setMode({ structuredTier: 'force_tier2' });
    const t2Reject = await postChat({
      model: 'mock-fast-v1',
      messages: [{ role: 'user', content: 'Test tier2' }],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'curation_scoper', schema: scoperSchema },
      },
    });
    assert.equal(t2Reject.status, 400);
    const t2Accept = await postChat({
      model: 'mock-fast-v1',
      messages: [
        { role: 'system', content: `Respond with JSON matching schema: ${JSON.stringify(scoperSchema)}` },
        { role: 'user', content: 'Focus audio slices SLC-05, SLC-06' },
      ],
      response_format: { type: 'json_object' },
    });
    assert.equal(t2Accept.status, 200);
    assertValidStrictJsonSchema(
      JSON.parse(((t2Accept.json.choices as Array<{ message: { content: string } }>)[0]).message.content),
      scoperSchema,
    );

    mockLlm.setMode({ structuredTier: 'force_tier3' });
    const t3Reject = await postChat({
      model: 'mock-fast-v1',
      messages: [{ role: 'user', content: 'Test tier3' }],
      response_format: { type: 'json_object' },
    });
    assert.equal(t3Reject.status, 400);
    const t3Accept = await postChat({
      model: 'mock-fast-v1',
      messages: [
        { role: 'system', content: `Schema:\n${JSON.stringify(scoperSchema)}` },
        { role: 'user', content: 'Focus audio slices SLC-05' },
      ],
    });
    assert.equal(t3Accept.status, 200);
    const fencedText = ((t3Accept.json.choices as Array<{ message: { content: string } }>)[0]).message
      .content;
    assert.ok(fencedText.includes('```json'));
    mockLlm.resetMode();

    // MRL-Safe Embeddings across 384, 768, 1536 dims
    const textHwEn1 = 'Breaker Box #B14 oxidized contactor voltage drop on Lamp #07';
    const textHwEn2 = 'Electrical luminaire pole wiring and relay cabinet hardware fault';
    const textHwZh = '配电箱继电器触点氧化导致路灯硬件断电故障';
    const textUnrelated = 'Clinical patient triage vitals and hospital ward dosage chart';

    for (const dims of [384, 768, 1536]) {
      const embRes = await fetch(`${mockLlm.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-embed-768',
          dimensions: dims,
          input: [textHwEn1, textHwEn2, textHwZh, textUnrelated],
        }),
      });
      assert.equal(embRes.status, 200);
      const embJson = (await embRes.json()) as {
        data: Array<{ embedding: number[] }>;
      };
      const rawVecs = embJson.data.map((d) => d.embedding);
      assert.equal(rawVecs[0].length, dims);

      const normVecs = rawVecs.map(normalizeVectorTo768);
      const simEnEn = cosineSimilarity(normVecs[0], normVecs[1]);
      const simEnZh = cosineSimilarity(normVecs[0], normVecs[2]);
      const simUnrel = cosineSimilarity(normVecs[0], normVecs[3]);

      assert.ok(simEnEn > 0.85, `Expected EN-EN sim > 0.85 at dims=${dims}, got ${simEnEn}`);
      assert.ok(simEnZh > 0.85, `Expected EN-ZH sim > 0.85 at dims=${dims}, got ${simEnZh}`);
      assert.ok(Math.abs(simUnrel) < 0.15, `Expected unrelated |sim| < 0.15 at dims=${dims}, got ${simUnrel}`);
    }

    // Verify MRL invariance: 384 zero-padded vs 1536 truncated are identical in 768-d space
    const v384 = normalizeVectorTo768(computeTopicSensitiveEmbedding(textHwEn1, 384));
    const v1536 = normalizeVectorTo768(computeTopicSensitiveEmbedding(textHwEn1, 1536));
    assert.ok(cosineSimilarity(v384, v1536) > 0.99999);
  });

  it('4. executes mockCodexCli login status modes (chatgpt, api_key, logged-out, uninstalled) and codex exec --output-schema', async () => {
    const codex = createMockCodexCli({
      scratchDir: suiteScratchDir,
      mockLlmOrigin: mockLlm.origin,
    });
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: codex.buildPathEnv(),
      CODEX_HOME: codex.codexHomeDir,
      TMPDIR: suiteScratchDir,
    };

    // 4a. Logged-in ChatGPT
    const stChatgpt = await runCommandCapture('codex', ['login', 'status'], { env: childEnv });
    assert.equal(stChatgpt.code, 0);
    assert.match(stChatgpt.stdout, /Logged in using ChatGPT/);

    // 4b. Logged-in API key
    codex.setState({ loggedIn: true, authMode: 'api_key' });
    const stApiKey = await runCommandCapture('codex', ['login', 'status'], { env: childEnv });
    assert.equal(stApiKey.code, 0);
    assert.match(stApiKey.stdout, /Logged in using an API key/);

    // 4c. Logged-out -> exit 1
    codex.setState({ loggedIn: false });
    const stOut = await runCommandCapture('codex', ['login', 'status'], { env: childEnv });
    assert.equal(stOut.code, 1);
    assert.match(stOut.stderr, /Not logged in/i);

    // 4d. Uninstalled -> ENOENT when using isolated PATH containing only codex.binDir
    codex.setState({ installed: false });
    const stMissing = await runCommandCapture('codex', ['login', 'status'], {
      env: { ...childEnv, PATH: codex.binDir },
    });
    assert.equal(stMissing.errorCode, 'ENOENT');

    // 4e. Restore installed + loggedIn and run `codex exec --output-schema <file> -o <out> -`
    codex.setState({ installed: true, loggedIn: true, authMode: 'chatgpt' });
    const schemaFile = path.join(suiteScratchDir, 'codex-schema.json');
    const outFile = path.join(suiteScratchDir, 'codex-out.json');
    const execSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['triples', 'evidenceGaps'],
      properties: {
        triples: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['fromNodeId', 'toNodeId', 'edgeNature', 'judgmentReason', 'sliceIds'],
            properties: {
              fromNodeId: { type: 'string' },
              toNodeId: { type: 'string' },
              edgeNature: { type: 'string', enum: ['observed', 'tension', 'hypothesis'] },
              judgmentReason: { type: 'string' },
              sliceIds: { type: 'array', minItems: 1, items: { type: 'string' } },
            },
          },
        },
        evidenceGaps: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'label', 'detail', 'actionType', 'payload'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              detail: { type: 'string' },
              actionType: {
                type: 'string',
                enum: ['ingest_preset', 'open_add_source', 'review_lead'],
              },
              payload: { type: 'string' },
            },
          },
        },
      },
    };
    fs.writeFileSync(schemaFile, JSON.stringify(execSchema), 'utf-8');

    const execRes = await runCommandCapture(
      'codex',
      ['exec', '--ephemeral', '--skip-git-repo-check', '--output-schema', schemaFile, '-o', outFile, '-'],
      {
        env: childEnv,
        stdinText:
          'Skill: epistemic-auditor\nNodes: node-blackout, node-wo-612, node-relay-r04\nSlices: SLC-02, SLC-05, SLC-06',
      },
    );
    assert.equal(execRes.code, 0, `codex exec failed: ${execRes.stderr}`);
    const parsedOut = JSON.parse(fs.readFileSync(outFile, 'utf-8')) as Record<string, unknown>;
    assertValidStrictJsonSchema(parsedOut, execSchema);
    assert.ok(codex.getInvocations().some((inv) => inv.subcommand === 'exec'));
  });

  it('5. parses chunked UTF-8 Sidekick SSE frames and supports mid-stream AbortController cancellation', async () => {
    const sseSrv = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      res.write(': heartbeat\n\n');
      res.write(
        `event: step_plan\ndata: ${JSON.stringify({ steps: ['Induce lenses', 'Extract KG'], skillChain: ['ontology-architect', 'kg-extractor-resolver'] })}\n\n`,
      );
      res.write(
        `event: step_progress\ndata: ${JSON.stringify({ activeStepIdx: 0, stepLabel: '东巷夜间照明透镜归纳', skill: 'ontology-architect' })}\n\n`,
      );

      if (url.includes('slow')) {
        await new Promise((r) => setTimeout(r, 5_000));
      }

      // Deliberately split multi-byte UTF-8 character across two TCP writes
      const deltaBlock = Buffer.from(
        `event: token_delta\ndata: ${JSON.stringify({ delta: '已生成东巷夜间照明分析结论' })}\n\n`,
        'utf-8',
      );
      const splitIdx = deltaBlock.indexOf(0xe4) + 1; // right inside a 3-byte UTF-8 CJK char
      res.write(deltaBlock.subarray(0, splitIdx));
      await new Promise((r) => setTimeout(r, 10));
      res.write(deltaBlock.subarray(splitIdx));

      res.write(
        `event: page_update\ndata: ${JSON.stringify({ stage: 'ontology', summary: '3 candidate lenses ready' })}\n\n`,
      );
      res.write(
        `event: message_final\ndata: ${JSON.stringify({
          message: { id: 'MSG-SSE-1', role: 'agent', timestamp: '23:01', text: 'Completed.' },
          workspace: { stage: 'ontology', seq: 101 },
        })}\n\n`,
      );
      res.end();
    });

    await new Promise<void>((resolve) => sseSrv.listen(0, '127.0.0.1', () => resolve()));
    const ssePort = (sseSrv.address() as AddressInfo).port;
    const sseOrigin = `http://127.0.0.1:${ssePort}`;

    try {
      const fullRun = await streamSidekickSse(`${sseOrigin}/sidekick`, {
        prompt: 'Induce lenses',
        stage: 'ontology',
      });
      assert.equal(fullRun.httpStatus, 200);
      assert.equal(fullRun.aborted, false);
      assert.deepEqual(fullRun.stepPlan?.skillChain, [
        'ontology-architect',
        'kg-extractor-resolver',
      ]);
      assert.equal(fullRun.stepProgressList[0]?.stepLabel, '东巷夜间照明透镜归纳');
      assert.deepEqual(fullRun.tokenDeltas, ['已生成东巷夜间照明分析结论']);
      assert.equal(fullRun.pageUpdates[0]?.stage, 'ontology');
      assert.equal(fullRun.messageFinal?.message.id, 'MSG-SSE-1');

      // Mid-stream abort test
      const abortCtrl = new AbortController();
      const abortedRun = await streamSidekickSse(
        `${sseOrigin}/sidekick?slow=1`,
        { prompt: 'Slow stream', stage: 'ontology' },
        {
          signal: abortCtrl.signal,
          onEvent(ev) {
            if (ev.event === 'step_progress') {
              abortCtrl.abort();
            }
          },
        },
      );
      assert.equal(abortedRun.aborted, true);
      assert.equal(abortedRun.events.length, 2);
      assert.equal(abortedRun.messageFinal, null);
    } finally {
      await new Promise<void>((resolve) => sseSrv.close(() => resolve()));
    }
  });

  it('6. decodes & seeks PNG, WAV, and MP4 in live Headless Chromium over RFC 9110 HTTP 206 Partial Content Range', async () => {
    const pdf = createPdfFixture();
    const png = createPngFixture();
    const wav = createWavFixture();
    const mp4 = createMp4Fixture();

    const assets: Record<string, { buf: Buffer; mime: string }> = {
      '/media/doc.pdf': { buf: pdf.buffer, mime: pdf.mimeType },
      '/media/photo.png': { buf: png.buffer, mime: png.mimeType },
      '/media/clip.wav': { buf: wav.buffer, mime: wav.mimeType },
      '/media/clip.mp4': { buf: mp4.buffer, mime: mp4.mimeType },
    };

    const recordedRanges: Array<{ path: string; range: string | null; status: number }> = [];

    const rangeSrv = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (urlPath === '/player') {
        const html = `<!doctype html><html><body>
          <img id="img" src="/media/photo.png" />
          <audio id="aud" preload="auto" src="/media/clip.wav"></audio>
          <video id="vid" preload="auto" muted playsinline src="/media/clip.mp4"></video>
        </body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      const entry = assets[urlPath];
      if (!entry) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      const total = entry.buf.length;
      const rangeHdr = req.headers.range;
      if (!rangeHdr) {
        recordedRanges.push({ path: urlPath, range: null, status: 200 });
        res.writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Type': entry.mime,
          'Content-Length': String(total),
        });
        res.end(req.method === 'HEAD' ? undefined : entry.buf);
        return;
      }

      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        recordedRanges.push({ path: urlPath, range: rangeHdr, status: 416 });
        res.writeHead(416, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${total}`,
          'Content-Length': '0',
        });
        res.end();
        return;
      }

      let start: number;
      let end: number;
      if (m[1] === '') {
        const suffix = Number(m[2]);
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? total - 1 : Math.min(total - 1, Number(m[2]));
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
        recordedRanges.push({ path: urlPath, range: rangeHdr, status: 416 });
        res.writeHead(416, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${total}`,
          'Content-Length': '0',
        });
        res.end();
        return;
      }

      const slice = entry.buf.subarray(start, end + 1);
      recordedRanges.push({ path: urlPath, range: rangeHdr, status: 206 });
      res.writeHead(206, {
        'Accept-Ranges': 'bytes',
        'Content-Type': entry.mime,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(slice.length),
      });
      res.end(req.method === 'HEAD' ? undefined : slice);
    });

    await new Promise<void>((resolve) => rangeSrv.listen(0, '127.0.0.1', () => resolve()));
    const port = (rangeSrv.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const api = createApiClient(origin);

    const browserScratch = createWorkerScratchDir('chromium-range', suiteScratchDir);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      // Direct RFC 9110 Range checks via apiClient.rawHttpGet
      const pdfSlice = await api.rawHttpGet('/media/doc.pdf', { Range: 'bytes=0-1023' });
      assert.equal(pdfSlice.status, 206);
      assert.equal(pdfSlice.contentRange, `bytes 0-1023/${pdf.sizeBytes}`);
      assert.equal(pdfSlice.body.length, 1024);

      const badRange = await api.rawHttpGet('/media/doc.pdf', { Range: 'bytes=99999999-' });
      assert.equal(badRange.status, 416);

      // Live Headless Chromium verification
      browser = await chromium.launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-gpu',
          '--autoplay-policy=no-user-gesture-required',
        ],
        env: {
          ...process.env,
          TMPDIR: browserScratch,
          PLAYWRIGHT_BROWSERS_PATH:
            process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/ms-playwright',
        },
      });

      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${origin}/player`, { waitUntil: 'load' });

      const mediaReport = await page.evaluate(async () => {
        const img = document.getElementById('img') as HTMLImageElement;
        const aud = document.getElementById('aud') as HTMLAudioElement;
        const vid = document.getElementById('vid') as HTMLVideoElement;

        for (const el of [aud, vid]) {
          if (el.error) {
            throw new Error(`Media error code ${el.error.code}`);
          }
          if (el.readyState < 4) {
            await new Promise<void>((resolve, reject) => {
              el.addEventListener(
                'canplaythrough',
                () => {
                  resolve();
                },
                { once: true },
              );
              el.addEventListener(
                'error',
                () => {
                  reject(new Error(`Media failed: ${el.error?.message ?? el.error?.code}`));
                },
                { once: true },
              );
            });
          }
        }

        const videoFrames = {
          seek(time: number): Promise<number> {
            return new Promise((resolve, reject) => {
              let callbackId = 0;
              const timeout = window.setTimeout(() => {
                vid.cancelVideoFrameCallback(callbackId);
                reject(new Error(`Video frame not presented after seeking to ${time}s`));
              }, 10_000);
              // A frame may reach the compositor before the seek is complete.
              // Keep the original deadline for both presentation and buffering.
              let frameReady = false;
              const presented = {
                finish() {
                  if (!frameReady || vid.seeking || vid.readyState < vid.HAVE_ENOUGH_DATA) return;
                  window.clearTimeout(timeout);
                  vid.removeEventListener('seeked', presented.finish);
                  vid.removeEventListener('canplaythrough', presented.finish);
                  resolve(vid.currentTime);
                },
                onFrame(_now: number, frame: VideoFrameCallbackMetadata) {
                  if (Math.abs(frame.mediaTime - time) > 0.5) {
                    callbackId = vid.requestVideoFrameCallback(presented.onFrame);
                    return;
                  }
                  frameReady = true;
                  presented.finish();
                },
              };
              vid.addEventListener('seeked', presented.finish);
              vid.addEventListener('canplaythrough', presented.finish);
              callbackId = vid.requestVideoFrameCallback(presented.onFrame);
              vid.currentTime = time;
            });
          },
        };

        await videoFrames.seek(1.0);

        const canvas = document.createElement('canvas');
        canvas.width = vid.videoWidth;
        canvas.height = vid.videoHeight;
        const ctx2d = canvas.getContext('2d')!;
        ctx2d.drawImage(vid, 0, 0);
        const earlyData = ctx2d.getImageData(
          Math.floor(vid.videoWidth / 2),
          Math.floor(vid.videoHeight / 2),
          1,
          1,
        ).data;
        const earlyRgba = [earlyData[0], earlyData[1], earlyData[2], earlyData[3]];

        const audioSeekedTime = await new Promise<number>((resolve, reject) => {
          aud.addEventListener('seeked', () => resolve(aud.currentTime), { once: true });
          aud.currentTime = 8.5;
          setTimeout(() => reject(new Error('Audio seek timeout at 8.5s')), 10_000);
        });

        const videoSeekedTime = await videoFrames.seek(8.5);

        ctx2d.drawImage(vid, 0, 0);
        const lateData = ctx2d.getImageData(
          Math.floor(vid.videoWidth / 2),
          Math.floor(vid.videoHeight / 2),
          1,
          1,
        ).data;
        const lateRgba = [lateData[0], lateData[1], lateData[2], lateData[3]];

        return {
          imgComplete: img.complete,
          imgWidth: img.naturalWidth,
          imgHeight: img.naturalHeight,
          audDuration: aud.duration,
          audReadyState: aud.readyState,
          audError: aud.error ? aud.error.code : null,
          audioSeekedTime,
          vidDuration: vid.duration,
          vidWidth: vid.videoWidth,
          vidHeight: vid.videoHeight,
          vidReadyState: vid.readyState,
          vidError: vid.error ? vid.error.code : null,
          videoSeekedTime,
          earlyRgba,
          lateRgba,
        };
      });

      // Assert PNG
      assert.equal(mediaReport.imgComplete, true);
      assert.equal(mediaReport.imgWidth, 320);
      assert.equal(mediaReport.imgHeight, 200);

      // Assert WAV
      assert.equal(mediaReport.audError, null);
      assert.equal(mediaReport.audDuration, 12);
      assert.equal(mediaReport.audReadyState, 4);
      assert.ok(Math.abs(mediaReport.audioSeekedTime - 8.5) < 0.5);

      // Assert MP4
      assert.equal(mediaReport.vidError, null);
      assert.equal(mediaReport.vidDuration, 12);
      assert.equal(mediaReport.vidWidth, 160);
      assert.equal(mediaReport.vidHeight, 96);
      assert.equal(mediaReport.vidReadyState, 4);
      assert.ok(Math.abs(mediaReport.videoSeekedTime - 8.5) < 0.6);

      // Assert non-zero decoded RGBA frame pixels AND distinct temporal frame colors
      assert.equal(mediaReport.earlyRgba[3], 255);
      assert.equal(mediaReport.lateRgba[3], 255);
      assert.ok(
        mediaReport.earlyRgba[0] + mediaReport.earlyRgba[1] + mediaReport.earlyRgba[2] > 50,
        `Expected non-black early frame RGBA, got ${JSON.stringify(mediaReport.earlyRgba)}`,
      );
      const colorDelta =
        Math.abs(mediaReport.earlyRgba[0] - mediaReport.lateRgba[0]) +
        Math.abs(mediaReport.earlyRgba[1] - mediaReport.lateRgba[1]) +
        Math.abs(mediaReport.earlyRgba[2] - mediaReport.lateRgba[2]);
      assert.ok(
        colorDelta > 30,
        `Expected distinct frame colors between 1.0s (${JSON.stringify(mediaReport.earlyRgba)}) and 8.5s (${JSON.stringify(mediaReport.lateRgba)})`,
      );

      // Assert genuine 206 Partial Content Range headers issued by Chromium
      const wav206 = recordedRanges.filter((r) => r.path === '/media/clip.wav' && r.status === 206);
      const mp4206 = recordedRanges.filter((r) => r.path === '/media/clip.mp4' && r.status === 206);
      assert.ok(wav206.length >= 1, 'Expected Chromium to issue 206 Range request for WAV');
      assert.ok(mp4206.length >= 1, 'Expected Chromium to issue 206 Range request for MP4');
      assert.ok(
        wav206.some((r) => (r.range ?? '').startsWith('bytes=')) &&
          mp4206.some((r) => (r.range ?? '').startsWith('bytes=')),
      );
      } finally {
      if (browser) {
        await browser.close();
      }
      await new Promise<void>((resolve) => rangeSrv.close(() => resolve()));
      fs.rmSync(browserScratch, { recursive: true, force: true });
    }
  });

  it('7. validates exact M2/M3 strict schemas, chained $ref -> $ref -> anyOf, GeoJSON force_tier2 guard, and codex exec evolution', async () => {
    mockLlm.resetMode();

    // 7a. Chained $ref -> $ref -> anyOf discriminated union
    const chainedRefSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['payload', 'optionalNote'],
      $defs: {
        AliasLevel1: { $ref: '#/$defs/AliasLevel2' },
        AliasLevel2: {
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'code'],
              properties: {
                kind: { const: 'alpha' },
                code: { type: 'string' },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'count'],
              properties: {
                kind: { const: 'beta' },
                count: { type: 'integer' },
              },
            },
          ],
        },
      },
      properties: {
        payload: { $ref: '#/$defs/AliasLevel1' },
        optionalNote: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    };
    const chainedOut = mockLlm.synthesizeDirect({
      schemaName: 'adversarial_chained_ref',
      schema: chainedRefSchema,
      promptText: 'Parse PDF for Lamp #07',
    }) as { payload: { kind: string }; optionalNote: string | null };
    assertValidStrictJsonSchema(chainedOut, chainedRefSchema);
    assert.equal(chainedOut.payload.kind, 'alpha');
    assert.equal(chainedOut.optionalNote, null);

    // 7b. GeminiModalityParseSchema (top-level markdownTable, latex, acousticEvent, scene & null non-applicable fields)
    const geminiParseSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'meta', 'dateRecorded', 'durationSec', 'anchors'],
      properties: {
        summary: { type: 'string' },
        meta: { type: 'string' },
        dateRecorded: { type: ['string', 'null'] },
        durationSec: { type: ['number', 'null'] },
        anchors: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'anchorKind',
              'pageNo',
              'locator',
              'startSec',
              'endSec',
              'bbox',
              'speaker',
              'rawText',
              'markdownTable',
              'latex',
              'figureCaption',
              'footnoteMarker',
              'acousticEvent',
              'scene',
            ],
            properties: {
              anchorKind: { type: 'string' },
              pageNo: { type: ['integer', 'null'] },
              locator: { type: ['string', 'null'] },
              startSec: { type: ['number', 'null'] },
              endSec: { type: ['number', 'null'] },
              bbox: {
                anyOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['x', 'y', 'w', 'h'],
                    properties: {
                      x: { type: 'number' },
                      y: { type: 'number' },
                      w: { type: 'number' },
                      h: { type: 'number' },
                    },
                  },
                  { type: 'null' },
                ],
              },
              speaker: { type: ['string', 'null'] },
              rawText: { type: 'string' },
              markdownTable: { type: ['string', 'null'] },
              latex: { type: ['string', 'null'] },
              figureCaption: { type: ['string', 'null'] },
              footnoteMarker: { type: ['string', 'null'] },
              acousticEvent: { type: ['string', 'null'] },
              scene: { type: ['string', 'null'] },
            },
          },
        },
      },
    };
    const pdfParsed = mockLlm.synthesizeDirect({
      schemaName: 'gemini_modality_parse',
      schema: geminiParseSchema,
      promptText: 'Source Title: Municipal_Audit.pdf\nModality: document\nMIME Type: application/pdf',
      attachments: [{ mimeType: 'application/pdf', filename: 'Municipal_Audit.pdf' }],
    }) as {
      dateRecorded: string | null;
      anchors: Array<{
        anchorKind: string;
        markdownTable: string | null;
        latex: string | null;
        acousticEvent: string | null;
      }>;
    };
    assertValidStrictJsonSchema(pdfParsed, geminiParseSchema);
    assert.equal(pdfParsed.dateRecorded, '2026-03-19');
    const paraAnc = pdfParsed.anchors.find((a) => a.anchorKind === 'paragraph');
    const tblAnc = pdfParsed.anchors.find((a) => a.anchorKind === 'table');
    const frmAnc = pdfParsed.anchors.find((a) => a.anchorKind === 'formula');
    assert.equal(paraAnc?.markdownTable, null);
    assert.ok(tblAnc?.markdownTable?.includes('|'));
    assert.ok(frmAnc?.latex?.includes('E_{min}'));

    // 7c. Skill 1 multimodal_slice_synthesis with composite SRC-06-anc-01 IDs
    const sliceSynthSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['newThemes', 'slices'],
      properties: {
        newThemes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'label', 'takeaway', 'description'],
            properties: {
              slug: { type: 'string' },
              label: { type: 'string' },
              takeaway: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
        slices: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'anchorId',
              'method',
              'headline',
              'summary',
              'fields',
              'signals',
              'themeSlugs',
              'epistemicBoundary',
              'rawQuote',
              'highlightSpan',
            ],
            properties: {
              anchorId: { type: 'string' },
              method: { type: 'string' },
              headline: { type: 'string' },
              summary: { type: 'string' },
              fields: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['label', 'value'],
                  properties: { label: { type: 'string' }, value: { type: 'string' } },
                },
              },
              signals: { type: 'array', items: { type: 'string' } },
              themeSlugs: { type: 'array', items: { type: 'string' } },
              epistemicBoundary: { type: 'string' },
              rawQuote: { type: ['string', 'null'] },
              highlightSpan: { type: ['string', 'null'] },
            },
          },
        },
      },
    };
    const sliceSynthOut = mockLlm.synthesizeDirect({
      schemaName: 'multimodal_slice_synthesis',
      schema: sliceSynthSchema,
      promptText:
        'Source Title: R04_Inspection\n[SRC-06-anc-01] kind=paragraph | locator="Page 1"\nDaytime closure on Lamp #07.\n[SRC-06-anc-02] kind=table | locator="Page 1 Table"\n| Lamp #07 | 0.4 lux |',
    }) as { slices: Array<{ anchorId: string }> };
    assertValidStrictJsonSchema(sliceSynthOut, sliceSynthSchema);
    assert.deepEqual(
      sliceSynthOut.slices.map((s) => s.anchorId),
      ['SRC-06-anc-01', 'SRC-06-anc-02'],
    );

    // 7d. CompiledCurationPlanSchema filter & reset_all
    const compiledPlanSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: [
        'mode',
        'modalities',
        'sourceIds',
        'excludeSourceIds',
        'includeSourceIds',
        'themeSlugs',
        'signals',
        'keywords',
        'semanticQuery',
        'minSimilarity',
        'topK',
        'rationale',
      ],
      properties: {
        mode: { type: 'string', enum: ['filter', 'reset_all'] },
        modalities: {
          anyOf: [
            { type: 'array', items: { type: 'string', enum: ['document', 'audio', 'image', 'video'] } },
            { type: 'null' },
          ],
        },
        sourceIds: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        excludeSourceIds: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        includeSourceIds: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        themeSlugs: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        signals: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        keywords: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
        semanticQuery: { type: ['string', 'null'] },
        minSimilarity: { type: ['number', 'null'] },
        topK: { type: ['integer', 'null'] },
        rationale: { type: 'string' },
      },
    };
    const planFilter = mockLlm.synthesizeDirect({
      schemaName: 'curation_scoper_plan',
      schema: compiledPlanSchema,
      promptText:
        'Project: Case #04\nResearcher Instruction: Focus audio recordings on relay chatter\nAvailable Active Sources:\n- id="SRC-01" | modality="document"\n- id="SRC-03" | modality="audio"',
    }) as {
      mode: string;
      modalities: string[] | null;
      sourceIds: string[] | null;
      excludeSourceIds: string[] | null;
    };
    assertValidStrictJsonSchema(planFilter, compiledPlanSchema);
    assert.equal(planFilter.mode, 'filter');
    assert.deepEqual(planFilter.modalities, ['audio']);
    assert.equal(planFilter.sourceIds, null);
    assert.equal(planFilter.excludeSourceIds, null);

    const planReset = mockLlm.synthesizeDirect({
      schemaName: 'curation_scoper_plan',
      schema: compiledPlanSchema,
      promptText: 'Project: Case #04\nResearcher Instruction: Restore all slices\nAvailable Active Sources:\n- id="SRC-01" | modality="document"',
    }) as { mode: string; semanticQuery: string | null };
    assertValidStrictJsonSchema(planReset, compiledPlanSchema);
    assert.equal(planReset.mode, 'reset_all');
    assert.equal(planReset.semanticQuery, null);

    // 7e. OntologyInductionLlmSchema & OntologyEvolutionLlmSchema via codex exec
    const ontInductionSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: [
        'sharedEntityTypes',
        'sharedRelationTypes',
        'lenses',
        'recommendedActiveLensSlug',
        'replyText',
      ],
      properties: {
        sharedEntityTypes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'name', 'color', 'description', 'examples'],
            properties: {
              key: { type: 'string' },
              name: { type: 'string' },
              color: { type: 'string', enum: ['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest'] },
              description: { type: 'string' },
              examples: { type: 'string' },
            },
          },
        },
        sharedRelationTypes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'name', 'label', 'fromEntityKey', 'toEntityKey', 'description', 'isSymmetric'],
            properties: {
              key: { type: 'string' },
              name: { type: 'string' },
              label: { type: 'string' },
              fromEntityKey: { type: 'string' },
              toEntityKey: { type: 'string' },
              description: { type: 'string' },
              isSymmetric: { type: 'boolean' },
            },
          },
        },
        lenses: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['slug', 'name', 'shortLabel', 'tagline', 'description', 'entityMemberships', 'relationMemberships'],
            properties: {
              slug: { type: 'string' },
              name: { type: 'string' },
              shortLabel: { type: 'string' },
              tagline: { type: 'string' },
              description: { type: 'string' },
              entityMemberships: { type: 'array', items: { type: 'object' } },
              relationMemberships: { type: 'array', items: { type: 'object' } },
            },
          },
        },
        recommendedActiveLensSlug: { type: 'string' },
        replyText: { type: 'string' },
      },
    };
    const indOut = mockLlm.synthesizeDirect({
      schemaName: 'ontology_induction',
      schema: ontInductionSchema,
      promptText: 'Focused Empirical Slices (2):\n- [SLC-01] | label="contradiction"',
    }) as { sharedEntityTypes: Array<{ name: string }>; sharedRelationTypes: unknown[]; lenses: unknown[] };
    assertValidStrictJsonSchema(indOut, ontInductionSchema);
    assert.ok(indOut.sharedEntityTypes.length >= 4);
    assert.ok(indOut.sharedRelationTypes.length >= 4);
    assert.equal(indOut.lenses.length, 3);
    assert.ok(!indOut.sharedEntityTypes[0].name.includes('Grounded analysis'));

    const ontEvoSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['newEntityTypes', 'newRelationTypes', 'replyText'],
      properties: {
        newEntityTypes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'name', 'color', 'description', 'examples'],
            properties: {
              key: { type: 'string' },
              name: { type: 'string' },
              color: { type: 'string', enum: ['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest'] },
              description: { type: 'string' },
              examples: { type: 'string' },
            },
          },
        },
        newRelationTypes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'label', 'fromRef', 'toRef', 'description', 'isSymmetric'],
            properties: {
              name: { type: 'string' },
              label: { type: 'string' },
              fromRef: { type: 'string' },
              toRef: { type: 'string' },
              description: { type: 'string' },
              isSymmetric: { type: 'boolean' },
            },
          },
        },
        replyText: { type: 'string' },
      },
    };
    const codex = createMockCodexCli({
      scratchDir: suiteScratchDir,
      mockLlmOrigin: mockLlm.origin,
    });
    const evoSchemaPath = path.join(suiteScratchDir, 'evo-schema.json');
    const evoOutPath = path.join(suiteScratchDir, 'evo-out.json');
    fs.writeFileSync(evoSchemaPath, JSON.stringify(ontEvoSchema), 'utf-8');
    const evoExec = await runCommandCapture(
      'codex',
      ['exec', '--output-schema', evoSchemaPath, '-o', evoOutPath, '-'],
      {
        env: {
          ...process.env,
          PATH: codex.buildPathEnv(),
          CODEX_HOME: codex.codexHomeDir,
          TMPDIR: suiteScratchDir,
        },
        stdinText:
          'Existing Shared Entity Types (2):\n- [ET-ASSET] GridAsset (amber): Hardware\n\nResearcher Evolution Request: Add BarrierThreshold dimension and BLOCKS_CORRIDOR relation\n\nFocused Empirical Slices (1):\n- [SLC-01] Lamp #07 dark',
      },
    );
    assert.equal(evoExec.code, 0, evoExec.stderr);
    const evoParsed = JSON.parse(fs.readFileSync(evoOutPath, 'utf-8')) as {
      newEntityTypes: Array<{ key: string; name: string }>;
      newRelationTypes: Array<{ name: string; fromRef: string; toRef: string }>;
    };
    assertValidStrictJsonSchema(evoParsed, ontEvoSchema);
    assert.equal(evoParsed.newEntityTypes[0].name, 'BarrierThreshold');
    assert.equal(evoParsed.newRelationTypes[0].fromRef, evoParsed.newEntityTypes[0].key);
    assert.equal(evoParsed.newRelationTypes[0].toRef, 'ET-ASSET');

    // 7f. KgExtractionBatchLlmSchema
    const kgBatchSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['mentions', 'observedTriples'],
      properties: {
        mentions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'mentionTempId',
              'sliceId',
              'surfaceName',
              'canonicalName',
              'aliases',
              'entityTypeId',
              'matchedExistingNodeId',
              'description',
              'excerpt',
              'confidence',
              'rationale',
            ],
            properties: {
              mentionTempId: { type: 'string' },
              sliceId: { type: 'string' },
              surfaceName: { type: 'string' },
              canonicalName: { type: 'string' },
              aliases: { type: 'array', items: { type: 'string' } },
              entityTypeId: { type: 'string' },
              matchedExistingNodeId: { type: ['string', 'null'] },
              description: { type: 'string' },
              excerpt: { type: 'string' },
              confidence: { type: 'number' },
              rationale: { type: 'string' },
            },
          },
        },
        observedTriples: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['fromRef', 'toRef', 'relationTypeId', 'sliceIds', 'evidenceNote', 'confidence'],
            properties: {
              fromRef: { type: 'string' },
              toRef: { type: 'string' },
              relationTypeId: { type: 'string' },
              sliceIds: { type: 'array', items: { type: 'string' } },
              evidenceNote: { type: 'string' },
              confidence: { type: 'number' },
            },
          },
        },
      },
    };
    const kgOut = mockLlm.synthesizeDirect({
      schemaName: 'kg_extraction_batch',
      schema: kgBatchSchema,
      promptText: [
        'Extraction Mode: full',
        'Target Entity Types (2):',
        '- [et-111-asset] GridAsset: Hardware',
        '- [et-111-place] Corridor: Place',
        '',
        'Target Relation Types (1):',
        '- [rt-111-located] LOCATED_AT ("located at"): et-111-asset -> et-111-place',
        '',
        'Existing Surviving Canonical Nodes (0):',
        '- (none yet)',
        '',
        'Focused Slices Batch (2):',
        '- Slice [SLC-01] (sourceId=SRC-01, modality=document, locator="Page 1")',
        '- Slice [SLC-02] (sourceId=SRC-02, modality=audio, locator="00:05")',
      ].join('\n'),
    }) as {
      mentions: Array<{ mentionTempId: string; matchedExistingNodeId: string | null; sliceId: string }>;
      observedTriples: Array<{ fromRef: string; toRef: string; relationTypeId: string }>;
    };
    assertValidStrictJsonSchema(kgOut, kgBatchSchema);
    const tempIds = kgOut.mentions.map((m) => m.mentionTempId);
    assert.equal(new Set(tempIds).size, tempIds.length, 'Expected unique mentionTempIds');
    assert.ok(kgOut.mentions.every((m) => m.matchedExistingNodeId === null));
    assert.ok(tempIds.includes(kgOut.observedTriples[0].fromRef));
    assert.ok(tempIds.includes(kgOut.observedTriples[0].toRef));
    assert.notEqual(kgOut.observedTriples[0].fromRef, kgOut.observedTriples[0].toRef);

    // 7g. GraphGovernanceLlmSchema (valid merge + nonexistent edge clarification)
    const govSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['needsClarification', 'clarificationQuestion', 'operations', 'replyText'],
      properties: {
        needsClarification: { type: 'boolean' },
        clarificationQuestion: { type: ['string', 'null'] },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'operationKind',
              'targetNodeRef',
              'absorbedNodeRefs',
              'survivorNodeRef',
              'newName',
              'newEntityTypeRef',
              'targetEdgeRef',
              'fromNodeRef',
              'toNodeRef',
              'relationTypeRef',
              'edgeNature',
              'evidenceNote',
              'judgmentReason',
              'sliceIds',
              'reason',
            ],
            properties: {
              operationKind: { type: 'string' },
              targetNodeRef: { type: ['string', 'null'] },
              absorbedNodeRefs: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
              survivorNodeRef: { type: ['string', 'null'] },
              newName: { type: ['string', 'null'] },
              newEntityTypeRef: { type: ['string', 'null'] },
              targetEdgeRef: { type: ['string', 'null'] },
              fromNodeRef: { type: ['string', 'null'] },
              toNodeRef: { type: ['string', 'null'] },
              relationTypeRef: { type: ['string', 'null'] },
              edgeNature: { type: ['string', 'null'] },
              evidenceNote: { type: ['string', 'null'] },
              judgmentReason: { type: ['string', 'null'] },
              sliceIds: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
              reason: { type: 'string' },
            },
          },
        },
        replyText: { type: 'string' },
      },
    };
    const govMerge = mockLlm.synthesizeDirect({
      schemaName: 'graph_governance_plan',
      schema: govSchema,
      promptText: [
        'Researcher Command: Merge node-south-street into node-east-alley',
        '',
        'Surviving Canonical Nodes (3):',
        '- [node-lamp-07] "Lamp #07" (type=ET-ASSET)',
        '- [node-east-alley] "East Alley Junction" (type=ET-PLACE)',
        '- [node-south-street] "South Street" (type=ET-PLACE)',
      ].join('\n'),
    }) as {
      needsClarification: boolean;
      operations: Array<{ absorbedNodeRefs: string[]; survivorNodeRef: string }>;
    };
    assertValidStrictJsonSchema(govMerge, govSchema);
    assert.equal(govMerge.needsClarification, false);
    assert.deepEqual(govMerge.operations[0].absorbedNodeRefs, ['node-south-street']);
    assert.equal(govMerge.operations[0].survivorNodeRef, 'node-east-alley');

    // Regression guard: natural-language 2-node prose merge without explicit node-* IDs must NEVER backtrack hyphenated IDs into 'node-east'
    const govNaturalProseMerge = mockLlm.synthesizeDirect({
      schemaName: 'graph_governance_plan',
      schema: govSchema,
      promptText: [
        'Researcher Command: Merge East Alley Junction into South Street',
        '',
        'Shared Entity Types (2):',
        '- [et-9f8e-grid-asset] GridAsset (amber)',
        '- [et-9f8e-corridor-place] CorridorPlace (teal)',
        '',
        'Surviving Canonical Nodes (7):',
        '- [node-lamp-07] "Lamp #07" (type=et-9f8e-grid-asset)',
        '- [node-east-alley] "East Alley Junction" (type=et-9f8e-corridor-place)',
        '- [node-south-street] "South Street" (type=et-9f8e-corridor-place)',
        '- [node-wo-612] "Work Order #WO-612" (type=ET-RECORD)',
        '- [node-blackout] "Nighttime Blackout" (type=ET-INCIDENT)',
        '- [node-relay-r04] "Relay Cabinet R-04" (type=et-9f8e-grid-asset)',
        '- [node-lin] "Resident Lin" (type=ET-ACTOR)',
      ].join('\n'),
    }) as {
      needsClarification: boolean;
      operations: Array<{
        operationKind: string;
        absorbedNodeRefs: string[];
        survivorNodeRef: string;
      }>;
    };
    assertValidStrictJsonSchema(govNaturalProseMerge, govSchema);
    assert.equal(govNaturalProseMerge.needsClarification, false);
    assert.equal(govNaturalProseMerge.operations[0].operationKind, 'merge_node');
    assert.deepEqual(govNaturalProseMerge.operations[0].absorbedNodeRefs, ['node-east-alley']);
    assert.equal(govNaturalProseMerge.operations[0].survivorNodeRef, 'node-south-street');
    assert.notEqual(govNaturalProseMerge.operations[0].survivorNodeRef, 'node-east');

    const govMissing = mockLlm.synthesizeDirect({
      schemaName: 'graph_governance_plan',
      schema: govSchema,
      promptText: [
        'Researcher Command: Delete edge REL-NONEXISTENT-999',
        '',
        'Surviving Canonical Nodes (1):',
        '- [node-lamp-07] "Lamp #07" (type=ET-ASSET)',
        '',
        'Governed Active Edges (1):',
        '- [REL-01] (observed, verified): node-lamp-07 -[RT-LOCATED]-> node-east-alley',
      ].join('\n'),
    }) as { needsClarification: boolean; operations: unknown[] };
    assertValidStrictJsonSchema(govMissing, govSchema);
    assert.equal(govMissing.needsClarification, true);
    assert.equal(govMissing.operations.length, 0);

    // 7h. Lowercase rel-* extraction & SectionRewriteLlmSchema hallucination injection
    const sectionRewriteSchema: Record<string, unknown> = {
      type: 'object',
      additionalProperties: false,
      required: ['updatedTitle', 'rewrittenSections', 'evidenceGaps', 'replyText'],
      properties: {
        updatedTitle: { type: ['string', 'null'] },
        rewrittenSections: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['sectionIndex', 'heading', 'takeaway', 'body', 'citedNodeIds', 'citedEdgeIds'],
            properties: {
              sectionIndex: { type: 'integer' },
              heading: { type: 'string' },
              takeaway: { type: 'string' },
              body: { type: 'string' },
              citedNodeIds: { type: 'array', items: { type: 'string' } },
              citedEdgeIds: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        evidenceGaps: {
          anyOf: [{ type: 'array', items: { type: 'object' } }, { type: 'null' }],
        },
        replyText: { type: 'string' },
      },
    };
    mockLlm.setMode({ injectHallucinatedCitations: true });
    const rewriteOut = mockLlm.synthesizeDirect({
      schemaName: 'artifact_section_rewrite',
      schema: sectionRewriteSchema,
      promptText: [
        'ACTIVE SUBGRAPH ENTITIES (count=2):',
        '- [node-custom-1] "Relay R-04"',
        '[SOLID OBSERVED FACTS] (count=1):',
        '- [rel-kgx-01] Relay R-04 -> East Alley',
        'TARGET SECTION INDEX(ES) TO REWRITE (0-based): [1]',
        'Researcher Refinement Request: Focus on Relay R-04 oxidation',
      ].join('\n'),
    }) as {
      updatedTitle: string | null;
      rewrittenSections: Array<{
        sectionIndex: number;
        citedNodeIds: string[];
        citedEdgeIds: string[];
      }>;
    };
    assertValidStrictJsonSchema(rewriteOut, sectionRewriteSchema);
    assert.equal(rewriteOut.updatedTitle, null);
    assert.equal(rewriteOut.rewrittenSections[0].sectionIndex, 1);
    assert.ok(rewriteOut.rewrittenSections[0].citedEdgeIds.includes('rel-kgx-01'));
    assert.ok(rewriteOut.rewrittenSections[0].citedNodeIds.includes('node-hallucinated-999'));
    assert.ok(rewriteOut.rewrittenSections[0].citedEdgeIds.includes('REL-HALLUCINATED-999'));
    mockLlm.resetMode();

    // 7i. GeoJSON "properties" distractor in force_tier2 user message must NEVER crash with HTTP 500
    mockLlm.setMode({ structuredTier: 'force_tier2' });
    const geoRes = await fetch(`${mockLlm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-fast-v1',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `Output JSON matching schema: ${JSON.stringify(compiledPlanSchema)}` },
          {
            role: 'user',
            content:
              'Researcher Instruction: Focus audio recordings\nGeoJSON note: {"type":"Feature","properties":{"pole":"07","lux":0.4}}',
          },
        ],
      }),
    });
    assert.equal(geoRes.status, 200);
    const geoJson = (await geoRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    assertValidStrictJsonSchema(JSON.parse(geoJson.choices[0].message.content), compiledPlanSchema);
    mockLlm.resetMode();
  });

  it('8. verifies createBlankProjectViaUi, switchProjectViaUi, getModelSetupCardLocators, ensureSidekickThreadOpen, addCase04PresetViaModal, and pasteNoteViaModal in live Headless Chromium', async () => {
    const sampleId = CASE_04_EXPECTED.projectId;
    const sampleTitle = 'Case #04 · East Alley Nighttime Mobility & Lighting Audit';
    let seeded = false;
    const uiSrv = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      const json = (payload: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && reqUrl === '/api/projects/seed-case04') {
        const created = !seeded;
        seeded = true;
        return json({
          seeded: created,
          activeProjectId: sampleId,
          project: { id: sampleId, title: sampleTitle, isCase04Seed: true },
          workspace: { projectId: sampleId, isCase04Seed: true },
        });
      }
      if (!seeded) return json({ error: 'Load the sample first' }, 404);
      if (req.method === 'GET' && reqUrl === '/api/bootstrap') {
        return json({
          activeProjectId: sampleId,
          projects: [{ id: sampleId, title: sampleTitle, isCase04Seed: true }],
          workspace: { projectId: sampleId, isCase04Seed: true },
        });
      }
      if (req.method === 'POST' && (
        reqUrl === `/api/projects/${sampleId}/sources/preset` ||
        reqUrl === `/api/projects/${sampleId}/sources/note`
      )) {
        setTimeout(() => json({ workspace: { projectId: sampleId } }), 60);
        return;
      }
      if (reqUrl.startsWith('/api/')) return json({ error: 'Unknown route' }, 404);

      const html = `<!doctype html><html><head><style>
        .hidden{display:none!important;}
        .fn-accordion{display:grid;grid-template-rows:0fr;overflow:hidden;}
        .fn-accordion[data-open="true"]{grid-template-rows:1fr;}
        .fn-accordion-inner{min-height:0;overflow:hidden;}
      </style></head><body>
        <header class="lg-header">
          <button type="button" id="proj-capsule" hidden data-testid="project-switcher-trigger" aria-haspopup="dialog" aria-expanded="false" aria-label="Active project: ${sampleTitle}">
            <span>${sampleTitle}</span>
          </button>
          <div id="proj-dialog" data-testid="project-switcher-menu" role="dialog" aria-label="Project switcher" class="hidden">
            <div role="listbox" aria-label="Available research projects">
              <div>
                <button type="button" role="option" aria-selected="true" id="sample-project" data-testid="project-item-${sampleId}"><p>${sampleTitle}</p><span>Sample project</span></button>
                <button type="button" data-testid="project-delete-${sampleId}" aria-label="Delete project Case #04">Del</button>
              </div>
              <div id="extra-projects"></div>
            </div>
            <form id="new-proj-form">
              <input type="text" id="new-proj-input" placeholder="New blank project…" aria-label="New project title" data-testid="new-project-input" />
              <button type="submit" id="create-proj-btn" data-testid="create-project-btn" disabled><span>New</span></button>
            </form>
          </div>
          <nav role="tablist">
            <button role="tab" id="desktop-stage-sources" aria-selected="true">01 Sources</button>
            <button role="tab" id="desktop-stage-ontology" aria-selected="false">02 Ontology</button>
            <button role="tab" id="desktop-stage-studio" aria-selected="false">03 Graph</button>
            <button role="tab" id="desktop-stage-synthesis" aria-selected="false">04 Synthesis</button>
          </nav>
          <button type="button" id="open-add-source-btn" data-testid="topnav-add-source-btn">Add source</button>
          <button type="button" id="open-settings" data-testid="topnav-settings-btn">Settings</button>
          <button type="button" id="expand-thread-btn" data-testid="sidekick-dock-toggle" aria-expanded="false">Sidekick</button>
        </header>

        <div id="add-source-modal" role="dialog" aria-modal="true" aria-labelledby="add-source-modal-title" class="hidden">
          <h2 id="add-source-modal-title">Add Source</h2>
          <div>
            <button type="button" id="tab-src-custom" data-testid="add-source-tab-custom">Paste Note</button>
            <button type="button" id="tab-src-presets" data-testid="add-source-tab-presets">Case Files</button>
          </div>
          <div id="src-presets-pane" class="hidden">
            <div>
              <div><h3>R-04 Relay Cabinet Daytime Interior Photo</h3></div>
              <button type="button" id="preset-add-r04">Add</button>
            </div>
          </div>
          <form id="src-note-form">
            <label for="custom-src-title">Title</label>
            <input id="custom-src-title" type="text" />
            <label for="custom-src-mod">Modality</label>
            <select id="custom-src-mod"><option value="document">Document</option></select>
            <label for="custom-src-body">Excerpt or Transcript</label>
            <textarea id="custom-src-body"></textarea>
            <p id="src-note-alert" role="alert" class="hidden"></p>
            <button type="submit">Add Source</button>
          </form>
        </div>

        <div id="sidekick-wrapper" inert>
        <aside data-testid="sidekick-right-dock" aria-label="Sidekick command and thread bar" class="lg-dock">
          <div class="fn-dock-shell">
            <div class="fn-reveal">
              <div id="outer-thread-accordion" class="fn-accordion" data-open="false">
                <div class="fn-accordion-inner">
                  <button type="button" id="min-sidekick-btn" data-testid="sidekick-collapse-btn" aria-label="Collapse Sidekick">Minimize</button>
                  <div data-testid="sidekick-deliverable-card">
                    <div class="fn-accordion" data-open="true">
                      <div class="fn-accordion-inner">
                        <button type="button" id="deliv-chip-btn">Trace Lamp #07</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <form id="composer-form">
                <textarea id="sidekick-floating-input" aria-label="Ask Sidekick"></textarea>
              </form>
            </div>
          </div>
        </aside>
        </div>

        <div role="dialog" aria-label="AI Engine Settings" data-testid="engine-settings-dialog" id="settings-dialog" class="hidden">
          <div data-testid="sidekick-model-setup-card">
            <div>
              <span>multimodal_ingest</span>
              <span>fast_extract</span>
              <span>deep_reasoning</span>
              <span>embedding</span>
              <input id="fn-slot-model-multimodal_ingest" aria-label="Model ID for multimodal_ingest" value="gemini-2.5-flash" />
              <button type="button" data-testid="save-slot-bindings-btn">Save Slot Bindings</button>
            </div>
            <div role="tablist">
              <button type="button" role="tab" id="tab-google" data-testid="setup-channel-tab-google" aria-selected="true">① Google Official</button>
              <button type="button" role="tab" id="tab-codex" aria-selected="false">② OpenAI Codex CLI</button>
              <button type="button" role="tab" id="tab-openai" data-testid="setup-channel-tab-openai_compatible" aria-selected="false">③ OpenAI-Compatible API</button>
            </div>
            <form id="panel-google" data-testid="channel-panel-google">
              <p>Clause 6 agy OAuth prohibit — AI Studio / Vertex ADC / Cloud Credits</p>
              <label for="fn-google-api-key">Google AI Studio API Key</label>
              <input id="fn-google-api-key" type="password" />
              <label for="fn-google-chat-model">Multimodal &amp; Fast Model</label>
              <input id="fn-google-chat-model" type="text" value="gemini-2.5-flash" />
              <button type="button" data-testid="test-google-provider-btn">Test Gemini Connection</button>
              <button type="submit" data-testid="save-google-provider-btn">Save &amp; Bind All 4 Slots</button>
            </form>
            <form id="panel-codex" data-testid="channel-panel-codex" class="hidden" aria-hidden="true">
              <label for="fn-codex-model">Codex Model ID</label>
              <input id="fn-codex-model" type="text" value="gpt-5-codex" />
              <button type="submit" data-testid="save-codex-provider-btn">Bind Codex CLI to Text Slots</button>
            </form>
            <form id="panel-openai" data-testid="channel-panel-openai" class="hidden" aria-hidden="true">
              <label for="fn-oai-base-url">OpenAI-Compatible baseURL</label>
              <input id="fn-oai-base-url" data-testid="openai-base-url-input" type="url" placeholder="https://api.openai.com/v1" />
              <label for="fn-oai-api-key">API Key</label>
              <input id="fn-oai-api-key" data-testid="openai-api-key-input" type="password" placeholder="sk-..." />
              <label for="fn-oai-model">Chat Model</label>
              <input id="fn-oai-model" data-testid="openai-model-input" type="text" placeholder="gpt-4o" />
              <button type="button" data-testid="test-openai-provider-btn">Test Connection · 测试连通性</button>
              <button type="submit" data-testid="save-openai-provider-btn">Save &amp; Bind Provider</button>
            </form>
          </div>
        </div>

        <script>
          window.__createdProjects = [];
          window.__switchedTo = null;
          window.__deletedClicked = false;
          window.__savedOpenAiKey = null;
          window.__threadExpandClicks = 0;
          window.__chipClicked = false;
          window.__ingestedPresets = [];
          window.__savedNotes = [];

          const cap = document.getElementById('proj-capsule');
          const dlg = document.getElementById('proj-dialog');
          const inp = document.getElementById('new-proj-input');
          const createBtn = document.getElementById('create-proj-btn');
          const extra = document.getElementById('extra-projects');
          const outerAcc = document.getElementById('outer-thread-accordion');
          const dockToggle = document.getElementById('expand-thread-btn');
          const settings = document.getElementById('settings-dialog');
          const sample = document.getElementById('sample-project');
          const srcModal = document.getElementById('add-source-modal');
          const presetsPane = document.getElementById('src-presets-pane');
          const noteForm = document.getElementById('src-note-form');
          const noteAlert = document.getElementById('src-note-alert');

          fetch('/api/bootstrap').then((res) => res.json()).then((data) => {
            const active = data.projects.find((project) => project.id === data.activeProjectId);
            cap.querySelector('span').textContent = active.title;
            cap.hidden = false;
          });

          cap.addEventListener('click', () => {
            const open = cap.getAttribute('aria-expanded') === 'true';
            cap.setAttribute('aria-expanded', open ? 'false' : 'true');
            dlg.classList.toggle('hidden', open);
          });

          function activateProject(option) {
            const title = option.querySelector('p').textContent;
            cap.querySelector('span').textContent = title;
            cap.setAttribute('aria-label', 'Active project: ' + title);
            for (const entry of dlg.querySelectorAll('[role="option"]')) {
              entry.setAttribute('aria-selected', String(entry === option));
            }
            cap.setAttribute('aria-expanded', 'false');
            dlg.classList.add('hidden');
            document.getElementById('tab-src-presets').hidden = option !== sample;
          }

          sample.addEventListener('click', () => {
            window.__switchedTo = sample.querySelector('p').textContent;
            activateProject(sample);
          });

          inp.addEventListener('input', () => {
            createBtn.disabled = !inp.value.trim();
          });

          document.getElementById('new-proj-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const title = inp.value.trim();
            if (!title) return;
            window.__createdProjects.push(title);
            const row = document.createElement('div');
            row.innerHTML = '<button type="button" role="option"><p></p><p>No sources yet</p></button>' +
                            '<button type="button" data-testid="project-delete-new">Del</button>';
            const option = row.querySelector('[role="option"]');
            option.querySelector('p').textContent = title;
            row.querySelector('[data-testid="project-delete-new"]').setAttribute('aria-label', 'Delete project ' + title);
            option.addEventListener('click', () => {
              window.__switchedTo = title;
              activateProject(option);
            });
            row.querySelector('[data-testid="project-delete-new"]').addEventListener('click', () => {
              window.__deletedClicked = true;
            });
            extra.appendChild(row);
            inp.value = '';
            createBtn.disabled = true;
            activateProject(option);
          });

          document.getElementById('open-settings').addEventListener('click', () => {
            settings.classList.remove('hidden');
          });

          document.getElementById('tab-openai').addEventListener('click', () => {
            document.getElementById('panel-google').classList.add('hidden');
            document.getElementById('panel-codex').classList.add('hidden');
            const oai = document.getElementById('panel-openai');
            oai.classList.remove('hidden');
            oai.setAttribute('aria-hidden', 'false');
          });

          document.getElementById('panel-openai').addEventListener('submit', (e) => {
            e.preventDefault();
            window.__savedOpenAiKey = document.getElementById('fn-oai-api-key').value;
            settings.classList.add('hidden');
          });

          dockToggle.addEventListener('click', () => {
            const open = dockToggle.getAttribute('aria-expanded') !== 'true';
            if (open) window.__threadExpandClicks += 1;
            dockToggle.setAttribute('aria-expanded', String(open));
            document.getElementById('sidekick-wrapper').inert = !open;
            outerAcc.setAttribute('data-open', String(open));
          });

          document.getElementById('deliv-chip-btn').addEventListener('click', () => {
            window.__chipClicked = true;
          });

          document.getElementById('open-add-source-btn').addEventListener('click', () => {
            noteAlert.classList.add('hidden');
            noteAlert.textContent = '';
            srcModal.classList.remove('hidden');
          });

          document.getElementById('tab-src-presets').addEventListener('click', () => {
            noteAlert.classList.add('hidden');
            noteForm.classList.add('hidden');
            presetsPane.classList.remove('hidden');
          });

          document.getElementById('tab-src-custom').addEventListener('click', () => {
            noteAlert.classList.add('hidden');
            presetsPane.classList.add('hidden');
            noteForm.classList.remove('hidden');
          });

          document.getElementById('preset-add-r04').addEventListener('click', async () => {
            const response = await fetch('/api/projects/${sampleId}/sources/preset', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ presetId: 'PRESET-IMG-RELAY' }),
            });
            if (!response.ok) return;
            window.__ingestedPresets.push('PRESET-IMG-RELAY');
            srcModal.classList.add('hidden');
          });

          noteForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const t = document.getElementById('custom-src-title').value.trim();
            const c = document.getElementById('custom-src-body').value.trim();
            if (!t || !c) {
              noteAlert.textContent = 'Please provide both a source title and excerpt content.';
              noteAlert.classList.remove('hidden');
              return;
            }
            const response = await fetch('/api/projects/${sampleId}/sources/note', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ title: t, modality: document.getElementById('custom-src-mod').value, content: c }),
            });
            if (!response.ok) return;
            window.__savedNotes.push(t);
            srcModal.classList.add('hidden');
          });
        </script>
      </body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });

    await new Promise<void>((resolve) => uiSrv.listen(0, '127.0.0.1', () => resolve()));
    const port = (uiSrv.address() as AddressInfo).port;
    const browserScratch = createWorkerScratchDir('chromium-ui-selectors', suiteScratchDir);
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
        env: {
          ...process.env,
          TMPDIR: browserScratch,
          PLAYWRIGHT_BROWSERS_PATH:
            process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/ms-playwright',
        },
      });
      const page = await (await browser.newContext()).newPage();
      const origin = `http://127.0.0.1:${port}`;
      const loaded = await createApiClient(origin).seedCase04();
      assert.equal(loaded.seeded, true);
      assert.equal(loaded.activeProjectId, sampleId);
      await openWorkbench(page, origin);

      // 8a. createBlankProjectViaUi happy path + whitespace negative path (must not hang on disabled button!)
      await createBlankProjectViaUi(page, 'Harbor Substation Audit');
      await createBlankProjectViaUi(page, '     ');
      await switchProjectViaUi(page, sampleTitle);
      await switchProjectViaUi(page, 'Harbor Substation Audit');

      const projState = await page.evaluate(() => {
        const w = window as unknown as {
          __createdProjects: string[];
          __switchedTo: string | null;
          __deletedClicked: boolean;
        };
        return {
          created: w.__createdProjects,
          switchedTo: w.__switchedTo,
          deletedClicked: w.__deletedClicked,
        };
      });
      assert.deepEqual(projState.created, ['Harbor Substation Audit']);
      assert.equal(projState.switchedTo, 'Harbor Substation Audit');
      assert.equal(projState.deletedClicked, false);

      // 8b. getModelSetupCardLocators resolves strictly to visible OpenAI channel form
      await page.getByTestId('topnav-settings-btn').click();
      const setup = getModelSetupCardLocators(page);
      await setup.openAiChannelOption.click();
      assert.equal(await setup.baseUrlInput.isVisible(), true);
      assert.equal(await setup.apiKeyInput.isVisible(), true);
      assert.equal(await setup.modelIdInput.isVisible(), true);
      assert.equal(await setup.testConnectionBtn.isVisible(), true);
      assert.equal(await setup.saveConfigBtn.isVisible(), true);

      assert.equal(await setup.apiKeyInput.getAttribute('id'), 'fn-oai-api-key');
      assert.equal(await setup.modelIdInput.getAttribute('id'), 'fn-oai-model');
      assert.equal(
        await setup.saveConfigBtn.getAttribute('data-testid'),
        'save-openai-provider-btn',
      );

      await setup.baseUrlInput.fill(mockLlm.baseUrl);
      await setup.apiKeyInput.fill('sk-test-channel-9941');
      await setup.modelIdInput.fill('mock-fast-v1');
      await setup.saveConfigBtn.click();

      const savedKey = await page.evaluate(
        () => (window as unknown as { __savedOpenAiKey: string | null }).__savedOpenAiKey,
      );
      assert.equal(savedKey, 'sk-test-channel-9941');

      // 8c. An expanded nested card must not mask the collapsed, inert Sidekick dock.
      assert.equal(
        await page.locator('#outer-thread-accordion').getAttribute('data-open'),
        'false',
      );
      assert.equal(
        await page
          .locator('[data-testid="sidekick-deliverable-card"] .fn-accordion[data-open="true"]')
          .count(),
        1,
      );
      await ensureSidekickThreadOpen(page);
      await ensureSidekickThreadOpen(page);
      assert.equal(
        await page.locator('#outer-thread-accordion').getAttribute('data-open'),
        'true',
      );
      await page.locator('#deliv-chip-btn').click();
      const threadState = await page.evaluate(() => {
        const w = window as unknown as {
          __threadExpandClicks: number;
          __chipClicked: boolean;
        };
        return { clicks: w.__threadExpandClicks, chipClicked: w.__chipClicked };
      });
      assert.equal(threadState.clicks, 1);
      assert.equal(threadState.chipClicked, true);

      // 8d. Back-to-back addCase04PresetViaModal -> pasteNoteViaModal awaits async POST + modal auto-close; empty note returns fast on [role="alert"]
      await switchProjectViaUi(page, sampleTitle);
      await addCase04PresetViaModal(page, 'R-04 Relay Cabinet Daytime Interior Photo');
      assert.equal(await getAddSourceModal(page).isVisible(), false);

      await pasteNoteViaModal(page, {
        title: 'Caretaker Midnight Log',
        modality: 'document',
        content: 'Caretaker confirmed Lamp #07 went dark at 21:50.',
      });
      assert.equal(await getAddSourceModal(page).isVisible(), false);

      const t0 = Date.now();
      await pasteNoteViaModal(page, { title: '   ', content: '   ' });
      const elapsedBlankMs = Date.now() - t0;
      assert.ok(elapsedBlankMs < 3_000, `Expected fast return on blank note, took ${elapsedBlankMs}ms`);
      assert.equal(await getAddSourceModal(page).getByRole('alert').isVisible(), true);

      const modalState = await page.evaluate(() => {
        const w = window as unknown as {
          __ingestedPresets: string[];
          __savedNotes: string[];
        };
        return { presets: w.__ingestedPresets, notes: w.__savedNotes };
      });
      assert.deepEqual(modalState.presets, ['PRESET-IMG-RELAY']);
      assert.deepEqual(modalState.notes, ['Caretaker Midnight Log']);
    } finally {
      if (browser) {
        await browser.close();
      }
      await new Promise<void>((resolve) => uiSrv.close(() => resolve()));
      fs.rmSync(browserScratch, { recursive: true, force: true });
    }
  });
});
