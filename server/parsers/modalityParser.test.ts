import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRouterInterface, StructuredGenerateInput } from '../skills/types';
import {
  DeterministicTextParser,
  GeminiNativeModalityParser,
  normalizeBBox0To100,
  type GeminiModalityParsePayload,
} from './modalityParser';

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
