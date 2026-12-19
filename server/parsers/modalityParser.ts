import { z } from 'zod';
import type { SourceAnchorKind, SourceModality } from '../../src/domain/data';
import type {
  AnchorBBoxJson,
  AnchorStructuredPayloadJson,
} from '../../src/domain/apiTypes';
import { type ModelRouterInterface } from '../skills/types';
import {
  PPStructureV3DocumentParser,
  tryRemotePaddleXPStructureV3,
  type PPStructureV3ParserOptions,
} from './ppStructureV3Parser';

export { PPStructureV3DocumentParser };

export interface ModalityParseInput {
  projectId: string;
  sourceId: string;
  title: string;
  filename: string;
  mimeType: string;
  modality?: SourceModality;
  buffer?: Buffer;
  localPath?: string;
  textContent?: string;
  dateRecorded?: string;
}

export interface ParsedAnchorDraft {
  id: string;
  anchorKind: SourceAnchorKind;
  pageNo: number | null;
  locator: string;
  startSec: number | null;
  endSec: number | null;
  bboxJson: AnchorBBoxJson | null;
  speaker: string | null;
  rawText: string;
  structuredPayloadJson: AnchorStructuredPayloadJson | null;
  sortOrder: number;
}

export interface ModalityParseResult {
  modality: SourceModality;
  mimeType: string;
  summary: string;
  meta: string;
  dateRecorded: string;
  durationSec: number | null;
  waveform: number[] | null;
  anchors: ParsedAnchorDraft[];
  parserId: string;
  providerId: string | null;
  modelId: string | null;
  provenance?:
    | 'pp_structure_v3_docker'
    | 'pp_structure_v3_gpu'
    | 'pp_structure_v3_remote'
    | 'local_vlm_openai'
    | 'host_cli_vision'
    | 'builtin_local'
    | 'hybrid_vlm'
    | string;
  parserMode?: string;
  accelerator?: string;
  elapsedMs?: number;
  fallbackUsed?: boolean;
  fallbackOccurred?: boolean;
  fallbackReason?: string | null;
  attemptedChain?: string[];
  actualParserSource?: string;
}

export interface ModalityParserContext {
  modelRouter: ModelRouterInterface;
  emitStep?: (stepLabel: string) => void;
}

export interface ModalityParserDescriptor {
  modality: SourceModality;
  mimeType: string;
  filename: string;
  hasBinaryBuffer: boolean;
}

export interface ModalityParserAdapter {
  readonly id: string;
  canParse(desc: ModalityParserDescriptor): boolean;
  parse(input: ModalityParseInput, ctx: ModalityParserContext): Promise<ModalityParseResult>;
}

const ALL_ANCHOR_KINDS = [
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
] as const satisfies ReadonlyArray<SourceAnchorKind>;

const ANCHOR_KINDS_BY_MODALITY: Record<SourceModality, ReadonlySet<SourceAnchorKind>> = {
  document: new Set(['paragraph', 'speaker_turn', 'table', 'formula', 'figure', 'footnote']),
  audio: new Set(['speaker_turn', 'audio_segment', 'audio_event']),
  image: new Set(['image_region']),
  video: new Set(['video_keyframe', 'speaker_turn', 'audio_segment', 'audio_event']),
};

export const GeminiModalityAnchorSchema = z.object({
  anchorKind: z.enum(ALL_ANCHOR_KINDS),
  pageNo: z.number().int().nullable(),
  locator: z.string().nullable(),
  startSec: z.number().nullable(),
  endSec: z.number().nullable(),
  bbox: z
    .object({
      x: z.number(),
      y: z.number(),
      w: z.number(),
      h: z.number(),
    })
    .nullable(),
  speaker: z.string().nullable(),
  rawText: z.string(),
  markdownTable: z.string().nullable(),
  latex: z.string().nullable(),
  figureCaption: z.string().nullable(),
  footnoteMarker: z.string().nullable(),
  acousticEvent: z.string().nullable(),
  scene: z.string().nullable(),
});

export const GeminiModalityParseSchema = z.object({
  summary: z.string(),
  meta: z.string(),
  dateRecorded: z.string().nullable(),
  durationSec: z.number().nullable(),
  anchors: z.array(GeminiModalityAnchorSchema),
});

export type GeminiModalityParsePayload = z.infer<typeof GeminiModalityParseSchema>;

function hasBinaryMagicHeader(buf: Buffer | undefined): boolean {
  if (!buf || buf.byteLength < 4) return false;
  // %PDF-
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return true;
  // RIFF....WAVE
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return true;
  }
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // ID3v2 MP3 or MP3 frame sync FF FB / FF F3 / FF F2
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) return true;
  // OggS
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return true;
  // ISO BMFF MP4/M4A: ....ftyp
  if (buf.byteLength >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  return false;
}

export function inferSourceModality(
  mimeType?: string | null,
  filename?: string | null,
  explicit?: SourceModality | null,
): SourceModality {
  if (
    explicit === 'document' ||
    explicit === 'audio' ||
    explicit === 'image' ||
    explicit === 'video'
  ) {
    return explicit;
  }

  const mime = (mimeType ?? '').toLowerCase().trim();
  const ext = (filename ?? '').toLowerCase().trim();

  if (mime.startsWith('audio/') || /\.(wav|mp3|ogg|m4a|flac|aac)$/.test(ext)) {
    return 'audio';
  }
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg)$/.test(ext)) {
    return 'image';
  }
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/.test(ext)) {
    return 'video';
  }
  return 'document';
}

export function isBinaryMediaInput(input: {
  mimeType?: string | null;
  filename?: string | null;
  buffer?: Buffer;
  textContent?: string;
}): boolean {
  if (hasBinaryMagicHeader(input.buffer)) {
    return true;
  }

  if (input.textContent !== undefined && (!input.buffer || input.buffer.byteLength === 0)) {
    return false;
  }

  const mime = (input.mimeType ?? '').toLowerCase().split(';')[0]!.trim();
  const lowerName = (input.filename ?? '').toLowerCase().trim();

  if (
    mime.startsWith('text/') ||
    mime === 'application/markdown' ||
    /\.(txt|md|markdown|csv|tsv)$/.test(lowerName)
  ) {
    return false;
  }

  if (
    mime === 'application/pdf' ||
    mime.startsWith('audio/') ||
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    /\.(pdf|wav|mp3|ogg|m4a|flac|png|jpe?g|webp|gif|mp4|mov|webm)$/.test(lowerName)
  ) {
    return true;
  }

  return Boolean(input.buffer && input.buffer.byteLength > 0);
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/** Returns the visible portion of a valid bounding box in `[0..100]` percentages. */
export function normalizeBBox0To100(
  raw: Partial<AnchorBBoxJson> | null | undefined,
): AnchorBBoxJson | null {
  const { x, y, w, h } = raw ?? {};
  if (
    typeof x !== 'number' || typeof y !== 'number' ||
    typeof w !== 'number' || typeof h !== 'number' ||
    ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0
  ) return null;

  // Work in hundredths so rounding does not extend a clipped box past the image.
  const left = Math.round(clamp(x, 0, 100) * 100);
  const top = Math.round(clamp(y, 0, 100) * 100);
  const right = Math.round(clamp(x + w, 0, 100) * 100);
  const bottom = Math.round(clamp(y + h, 0, 100) * 100);
  if (right <= left || bottom <= top) return null;
  const normalizedX = left / 100;
  const normalizedY = top / 100;
  return {
    x: normalizedX,
    y: normalizedY,
    w: Math.min((right - left) / 100, 100 - normalizedX),
    h: Math.min((bottom - top) / 100, 100 - normalizedY),
  };
}

function formatMMSS(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const mm = String(Math.floor(safe / 60)).padStart(2, '0');
  const ss = String(safe % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function formatTimeRangeLocator(startSec: number, endSec: number): string {
  return `${formatMMSS(startSec)}\u2013${formatMMSS(Math.max(startSec, endSec))}`;
}

/**
 * Computes 24 `[10..100]` percentage waveform bars from:
 * 1. Authentic RIFF/WAVE PCM (`8`/`16`/`24`/`32`-bit PCM or `32`-bit IEEE float) RMS windows + exact `durationSec`.
 * 2. ID3v2-stripped compressed audio byte-energy windows when given MP3/OGG/M4A bytes.
 */
export function computeAudioWaveformBars(
  buffer: Buffer | undefined,
  barCount = 24,
): { waveformBars: number[]; durationSec: number | null } {
  const safeBarCount = Number.isFinite(barCount) ? clamp(Math.floor(barCount), 4, 256) : 24;
  if (!buffer || buffer.byteLength === 0) {
    return {
      waveformBars: new Array<number>(safeBarCount).fill(15),
      durationSec: null,
    };
  }

  // 1. Authentic RIFF/WAVE PCM Parser
  if (
    buffer.byteLength >= 44 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    let audioFormat = 0;
    let numChannels = 0;
    let sampleRate = 0;
    let blockAlign = 2;
    let bitsPerSample = 16;
    let dataStart = -1;
    let dataLength = 0;

    let offset = 12;
    while (offset + 8 <= buffer.byteLength) {
      const chunkId = buffer.subarray(offset, offset + 4).toString('ascii');
      const chunkSize = buffer.readUInt32LE(offset + 4);
      const chunkBodyOffset = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && chunkBodyOffset + 16 <= buffer.byteLength) {
        audioFormat = buffer.readUInt16LE(chunkBodyOffset);
        numChannels = buffer.readUInt16LE(chunkBodyOffset + 2);
        sampleRate = buffer.readUInt32LE(chunkBodyOffset + 4);
        blockAlign = Math.max(1, buffer.readUInt16LE(chunkBodyOffset + 12));
        bitsPerSample = Math.max(8, buffer.readUInt16LE(chunkBodyOffset + 14));
        if (
          audioFormat === 0xfffe &&
          chunkSize >= 40 &&
          chunkBodyOffset + 26 <= buffer.byteLength
        ) {
          audioFormat = buffer.readUInt16LE(chunkBodyOffset + 24);
        }
      } else if (chunkId === 'data') {
        dataStart = chunkBodyOffset;
        dataLength = Math.max(0, Math.min(chunkSize, buffer.byteLength - chunkBodyOffset));
        break;
      }

      const padded = chunkSize + (chunkSize % 2);
      offset = chunkBodyOffset + padded;
    }

    if (
      dataStart >= 0 && dataLength > 0 && sampleRate > 0 && numChannels > 0 &&
      (audioFormat === 1 || audioFormat === 3)
    ) {
      const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
      const frameSize = Math.max(blockAlign, bytesPerSample * numChannels);
      const totalFrames = Math.floor(dataLength / frameSize);
      const durationSec = totalFrames / sampleRate;

      if (totalFrames > 0) {
        const rmsPerBar = new Array<number>(safeBarCount).fill(0);

        const readSampleNormalized = (samplePos: number): number => {
          if (samplePos + bytesPerSample > buffer.byteLength) return 0;
          if (audioFormat === 3 && bytesPerSample === 4) {
            const v = buffer.readFloatLE(samplePos);
            return Number.isFinite(v) ? clamp(v, -1, 1) : 0;
          }
          if (bytesPerSample === 1) {
            return (buffer.readUInt8(samplePos) - 128) / 128;
          }
          if (bytesPerSample === 2) {
            return buffer.readInt16LE(samplePos) / 32768;
          }
          if (bytesPerSample === 3) {
            const b0 = buffer[samplePos]!;
            const b1 = buffer[samplePos + 1]!;
            const b2 = buffer[samplePos + 2]!;
            const signed24 = ((b0 | (b1 << 8) | (b2 << 16)) << 8) >> 8;
            return signed24 / 8388608;
          }
          if (bytesPerSample >= 4) {
            return buffer.readInt32LE(samplePos) / 2147483648;
          }
          return 0;
        };

        for (let b = 0; b < safeBarCount; b++) {
          const startFrame = Math.floor((b * totalFrames) / safeBarCount);
          const endFrame = Math.max(
            startFrame + 1,
            Math.floor(((b + 1) * totalFrames) / safeBarCount),
          );
          let sumSq = 0;
          let count = 0;

          for (let f = startFrame; f < endFrame && f < totalFrames; f++) {
            const frameOffset = dataStart + f * frameSize;
            for (let ch = 0; ch < numChannels; ch++) {
              const sample = readSampleNormalized(frameOffset + ch * bytesPerSample);
              sumSq += sample * sample;
              count += 1;
            }
          }

          rmsPerBar[b] = count > 0 ? Math.sqrt(sumSq / count) : 0;
        }

        const maxRms = Math.max(...rmsPerBar, 0);
        if (maxRms <= 1e-6) {
          return {
            waveformBars: new Array<number>(safeBarCount).fill(15),
            durationSec,
          };
        }

        const waveformBars = rmsPerBar.map((rms) =>
          clamp(Math.round(12 + (rms / maxRms) * 86), 10, 100),
        );
        return { waveformBars, durationSec };
      }
    }
  }

  // 2. Compressed Audio (MP3/OGG/M4A) ID3-Stripped Byte-Energy Fallback
  let payloadOffset = 0;
  if (
    buffer.byteLength >= 10 &&
    buffer.subarray(0, 3).toString('ascii') === 'ID3'
  ) {
    const syncSafeSize =
      ((buffer[6]! & 0x7f) << 21) |
      ((buffer[7]! & 0x7f) << 14) |
      ((buffer[8]! & 0x7f) << 7) |
      (buffer[9]! & 0x7f);
    payloadOffset = Math.min(buffer.byteLength, 10 + syncSafeSize);
  }

  const payload = buffer.subarray(payloadOffset);
  if (payload.byteLength === 0) {
    return {
      waveformBars: new Array<number>(safeBarCount).fill(18),
      durationSec: null,
    };
  }

  const energies = new Array<number>(safeBarCount).fill(0);
  for (let b = 0; b < safeBarCount; b++) {
    const startIdx = Math.floor((b * payload.byteLength) / safeBarCount);
    const endIdx = Math.max(
      startIdx + 1,
      Math.floor(((b + 1) * payload.byteLength) / safeBarCount),
    );
    const len = Math.min(payload.byteLength, endIdx) - startIdx;
    if (len <= 0) {
      energies[b] = 0;
      continue;
    }

    let mean = 0;
    for (let i = startIdx; i < startIdx + len; i++) {
      mean += payload[i]!;
    }
    mean /= len;

    let varSum = 0;
    let diffSum = 0;
    for (let i = startIdx; i < startIdx + len; i++) {
      const diff = payload[i]! - mean;
      varSum += diff * diff;
      if (i > startIdx) {
        diffSum += Math.abs(payload[i]! - payload[i - 1]!);
      }
    }
    const stdDev = Math.sqrt(varSum / len);
    const meanDelta = len > 1 ? diffSum / (len - 1) : 0;
    energies[b] = stdDev * 0.65 + meanDelta * 0.35;
  }

  const maxEnergy = Math.max(...energies, 0);
  const minEnergy = Math.min(...energies, maxEnergy);
  if (maxEnergy <= 1e-6) {
    return {
      waveformBars: new Array<number>(safeBarCount).fill(18),
      durationSec: null,
    };
  }

  const spread = maxEnergy - minEnergy;
  const waveformBars = energies.map((e) => {
    const ratio = spread > 1e-3 ? (e - minEnergy) / spread : e / maxEnergy;
    return clamp(Math.round(20 + ratio * 74), 18, 96);
  });

  return { waveformBars, durationSec: null };
}

function findMp4Box(buffer: Buffer, type: string, start: number, end: number): [number, number] | null {
  for (let offset = start; offset + 8 <= end;) {
    let size = buffer.readUInt32BE(offset);
    let headerSize = 8;
    if (size === 1) {
      headerSize = 16;
      if (offset + headerSize > end) return null;
      size = Number(buffer.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || size > end - offset) return null;
    if (buffer.toString('ascii', offset + 4, offset + 8) === type) {
      return [offset + headerSize, offset + size];
    }
    offset += size;
  }
  return null;
}

function readMp4Duration(buffer: Buffer): number | null {
  const movie = findMp4Box(buffer, 'moov', 0, buffer.length);
  const header = movie && findMp4Box(buffer, 'mvhd', movie[0], movie[1]);
  if (!header) return null;
  const [start, end] = header;
  const version = buffer[start];
  if (version !== 0 && version !== 1) return null;
  if (end - start < (version === 0 ? 20 : 32)) return null;
  const timescale = buffer.readUInt32BE(start + (version === 0 ? 12 : 20));
  if (timescale === 0) return null;
  const ticks = version === 0 ? BigInt(buffer.readUInt32BE(start + 16)) : buffer.readBigUInt64BE(start + 24);
  const unknown = version === 0 ? 0xffff_ffffn : 0xffff_ffff_ffff_ffffn;
  return ticks > 0n && ticks !== unknown ? Number(ticks) / timescale : null;
}

function buildCanonicalLocator(
  modality: SourceModality,
  anchorKind: SourceAnchorKind,
  indexOneBased: number,
  rawLocator: string | null,
  pageNo: number | null,
  startSec: number | null,
  endSec: number | null,
): string {
  const trimmed = (rawLocator ?? '').trim();
  const padded = String(indexOneBased).padStart(2, '0');
  if (modality === 'audio' || modality === 'video') {
    if (startSec === null) return `Section ${padded}`;
    if (endSec !== null) return formatTimeRangeLocator(startSec, endSec);
    return anchorKind === 'video_keyframe'
      ? `${formatMMSS(startSec)} · Keyframe ${indexOneBased}`
      : formatMMSS(startSec);
  }

  if (anchorKind === 'image_region') {
    if (/^box\s*#/i.test(trimmed)) return trimmed;
    return `Box #${indexOneBased} · ${trimmed || `Region ${indexOneBased}`}`;
  }
  if (trimmed) return trimmed;
  if (pageNo !== null && pageNo > 0) {
    const labelMap: Record<string, string> = {
      table: `Table ${indexOneBased}`,
      formula: `Formula ${indexOneBased}`,
      figure: `Figure ${indexOneBased}`,
      footnote: `Footnote ${indexOneBased}`,
      paragraph: `Clause ${indexOneBased}`,
    };
    return `Page ${pageNo} · ${labelMap[anchorKind] ?? `Block ${indexOneBased}`}`;
  }
  if (anchorKind === 'speaker_turn') return `Turn ${padded}`;

  const noteLabelMap: Record<string, string> = {
    table: `Table ${indexOneBased}`,
    formula: `Formula ${indexOneBased}`,
    figure: `Figure ${indexOneBased}`,
    footnote: `Footnote ${indexOneBased}`,
    paragraph: `Section ${padded}`,
  };
  return noteLabelMap[anchorKind] ?? `Section ${padded}`;
}

export class GeminiNativeModalityParser implements ModalityParserAdapter {
  public readonly id = 'gemini-native-multimodal';

  canParse(desc: ModalityParserDescriptor): boolean {
    return desc.hasBinaryBuffer;
  }

  async parse(
    input: ModalityParseInput,
    ctx: ModalityParserContext,
  ): Promise<ModalityParseResult> {
    const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
    if (!input.buffer || input.buffer.byteLength === 0) {
      throw new Error(`Binary buffer is required to parse "${input.filename}".`);
    }

    const audioMetrics =
      modality === 'audio' ? computeAudioWaveformBars(input.buffer, 24) : null;
    const measuredDuration =
      modality === 'video' ? readMp4Duration(input.buffer) : audioMetrics?.durationSec ?? null;
    const todayStr = input.dateRecorded?.trim() || new Date().toISOString().slice(0, 10);

    const configured = await ctx.modelRouter.isSlotConfigured('multimodal_ingest');
    if (!configured) {
      // Zero-API-key path: run local Docker PP-StructureV3 on images if healthy,
      // or emit authentic local signal/frame anchors (`builtin_local`) without throwing.
      if (modality === 'image') {
        const remoteImg = await tryRemotePaddleXPStructureV3(
          { ...input, modality: 'image' },
          ctx,
        );
        if (remoteImg && remoteImg.blocks.length > 0) {
          const anchors: ParsedAnchorDraft[] = remoteImg.blocks.map((blk, idx) => {
            const idx1 = idx + 1;
            const bboxJson = blk.bbox ?? { x: 0, y: 0, w: 100, h: 100 };
            const structured: AnchorStructuredPayloadJson = {
              ...(blk.structuredPayload ?? {}),
              parserProvenance: 'pp_structure_v3_docker',
            };
            return {
              id: `${input.sourceId}-anc-${String(idx1).padStart(2, '0')}`,
              anchorKind: 'image_region',
              pageNo: null,
              locator: `Box #${idx1} · ${blk.locator || `Region ${idx1}`}`,
              startSec: null,
              endSec: null,
              bboxJson,
              speaker: null,
              rawText: blk.rawText || input.title,
              structuredPayloadJson: structured,
              sortOrder: idx,
            };
          });
          return {
            modality: 'image',
            mimeType: input.mimeType || 'image/png',
            summary: anchors[0]?.rawText.slice(0, 220) || `${input.title} (${anchors.length} regions)`,
            meta: `IMAGE · PP-StructureV3 (Docker) · ${anchors.length} regions`,
            dateRecorded: todayStr,
            durationSec: null,
            waveform: null,
            anchors,
            parserId: 'pp-structure-v3',
            providerId: null,
            modelId: null,
            provenance: 'pp_structure_v3_docker',
          };
        }

        const rawText = `Image "${input.title || input.filename}" (${Math.max(1, Math.round(input.buffer.byteLength / 1024))} KB) — full-frame visual evidence anchor.`;
        return {
          modality: 'image',
          mimeType: input.mimeType || 'image/png',
          summary: rawText,
          meta: 'IMAGE · Local Full-Frame Anchor',
          dateRecorded: todayStr,
          durationSec: null,
          waveform: null,
          anchors: [
            {
              id: `${input.sourceId}-anc-01`,
              anchorKind: 'image_region',
              pageNo: null,
              locator: 'Box #1 · Full Frame',
              startSec: null,
              endSec: null,
              bboxJson: { x: 0, y: 0, w: 100, h: 100 },
              speaker: null,
              rawText,
              structuredPayloadJson: { parserProvenance: 'builtin_local' },
              sortOrder: 0,
            },
          ],
          parserId: this.id,
          providerId: null,
          modelId: null,
          provenance: 'builtin_local',
        };
      }

      if (modality === 'audio') {
        const waveformBars = audioMetrics?.waveformBars ?? new Array<number>(24).fill(18);
        const durationSec = measuredDuration;
        const locator =
          durationSec !== null && durationSec > 0
            ? formatTimeRangeLocator(0, durationSec)
            : 'Section 01';
        const durLabel = durationSec !== null ? `${durationSec.toFixed(1)}s` : 'audio clip';
        const rawText = `Audio recording "${input.title || input.filename}" (${durLabel}) — waveform extracted locally.`;
        return {
          modality: 'audio',
          mimeType: input.mimeType || 'audio/wav',
          summary: rawText,
          meta: `AUDIO · ${durLabel} · Local Waveform`,
          dateRecorded: todayStr,
          durationSec,
          waveform: waveformBars,
          anchors: [
            {
              id: `${input.sourceId}-anc-01`,
              anchorKind: 'audio_segment',
              pageNo: null,
              locator,
              startSec: 0,
              endSec: durationSec !== null && durationSec > 0 ? durationSec : null,
              bboxJson: null,
              speaker: null,
              rawText,
              structuredPayloadJson: {
                waveformBars,
                parserProvenance: 'builtin_local',
              },
              sortOrder: 0,
            },
          ],
          parserId: this.id,
          providerId: null,
          modelId: null,
          provenance: 'builtin_local',
        };
      }

      if (modality === 'video') {
        const durationSec = measuredDuration;
        const durLabel = durationSec !== null ? `${durationSec.toFixed(1)}s` : 'video clip';
        const rawText = `Video recording "${input.title || input.filename}" (${durLabel}) — opening keyframe indexed locally.`;
        const anchors: ParsedAnchorDraft[] = [
          {
            id: `${input.sourceId}-anc-01`,
            anchorKind: 'video_keyframe',
            pageNo: null,
            locator: '00:00 · Keyframe 1',
            startSec: 0,
            endSec: null,
            bboxJson: null,
            speaker: null,
            rawText,
            structuredPayloadJson: {
              scene: 'opening-frame',
              parserProvenance: 'builtin_local',
            },
            sortOrder: 0,
          },
        ];
        if (durationSec !== null && durationSec > 0) {
          anchors.push({
            id: `${input.sourceId}-anc-02`,
            anchorKind: 'audio_segment',
            pageNo: null,
            locator: formatTimeRangeLocator(0, durationSec),
            startSec: 0,
            endSec: durationSec,
            bboxJson: null,
            speaker: null,
            rawText: `Full timeline segment (${formatTimeRangeLocator(0, durationSec)}) of "${input.title || input.filename}".`,
            structuredPayloadJson: {
              parserProvenance: 'builtin_local',
            },
            sortOrder: 1,
          });
        }
        return {
          modality: 'video',
          mimeType: input.mimeType || 'video/mp4',
          summary: rawText,
          meta: `VIDEO · ${durLabel} · Local Keyframe`,
          dateRecorded: todayStr,
          durationSec,
          waveform: null,
          anchors,
          parserId: this.id,
          providerId: null,
          modelId: null,
          provenance: 'builtin_local',
        };
      }

      const rawText = `Document "${input.title || input.filename}" (${Math.max(1, Math.round(input.buffer.byteLength / 1024))} KB) — local fallback anchor.`;
      return {
        modality: 'document',
        mimeType: input.mimeType || 'application/pdf',
        summary: rawText,
        meta: 'DOCUMENT · Local Fallback Anchor',
        dateRecorded: todayStr,
        durationSec: null,
        waveform: null,
        anchors: [
          {
            id: `${input.sourceId}-anc-01`,
            anchorKind: 'paragraph',
            pageNo: 1,
            locator: 'Page 1 · Document Overview',
            startSec: null,
            endSec: null,
            bboxJson: { x: 5, y: 5, w: 90, h: 90 },
            speaker: null,
            rawText,
            structuredPayloadJson: { parserProvenance: 'builtin_local' },
            sortOrder: 0,
          },
        ],
        parserId: this.id,
        providerId: null,
        modelId: null,
        provenance: 'builtin_local',
      };
    }

    ctx.emitStep?.(`Running native multimodal parser on ${modality} "${input.filename}"…`);

    const systemInstruction = [
      'You are the FieldNotes Native Multimodal Layout & Signal Parser (`PP-Structure`-compatible anchor extractor).',
      'Decompose the attached field source into granular, non-overlapping anchors preserving exact provenance:',
      '- For PDF/documents (`modality: "document"`): emit `paragraph`, `table` (with `markdownTable`), `formula` (with `latex`), `figure` (with `figureCaption`), `footnote` (with `footnoteMarker`), or `speaker_turn`, always setting 1-based `pageNo` and `0..100` `bbox` if layout-localized.',
      '- For Audio (`modality: "audio"`): emit verbatim ASR `audio_segment` / `speaker_turn` anchors AND non-speech environmental `audio_event` anchors (e.g. relay buzz, footfall, hum) with `startSec` and `endSec`.',
      '- For Photos (`modality: "image"`): emit `image_region` anchors with normalized `[0..100]` percentage `bbox: { x, y, w, h }` and descriptive `rawText` captions.',
      '- For Video (`modality: "video"`): emit BOTH `video_keyframe` anchors (`startSec` timestamp + `scene` tag) AND time-ranged `audio_segment` / `audio_event` motion/narration intervals (`startSec`, `endSec`).',
      'Emit only locations supported by the source. Leave the end timestamp null for an instantaneous observation. Never invent facts absent from the source.',
    ].join('\n');

    const userPrompt = [
      `Source Title: ${input.title}`,
      `Filename: ${input.filename}`,
      `Modality: ${modality}`,
      `MIME Type: ${input.mimeType}`,
      audioMetrics?.durationSec != null
        ? `Measured Audio Duration: ${audioMetrics.durationSec}s`
        : '',
      modality === 'video' && measuredDuration !== null
        ? `Measured Video Duration: ${measuredDuration}s`
        : '',
      'Extract summary, metadata line (`meta`), recorded date if visible, duration if temporal, and ordered granular anchors.',
    ]
      .filter(Boolean)
      .join('\n');

    const generated = await ctx.modelRouter.generateStructured({
      slot: 'multimodal_ingest',
      schemaName: 'gemini_modality_parse',
      outputSchema: GeminiModalityParseSchema,
      systemInstruction,
      userPrompt,
      attachments: [
        {
          buffer: input.buffer,
          mimeType: input.mimeType || 'application/octet-stream',
          filename: input.filename,
          ...(input.localPath ? { localPath: input.localPath } : {}),
        },
      ],
    });

    const payload = generated.data;
    const anchors: ParsedAnchorDraft[] = [];
    const temporal = modality === 'audio' || modality === 'video';
    const resolvedDurationSec = temporal
      ? measuredDuration ?? (payload.durationSec !== null && payload.durationSec > 0 ? payload.durationSec : null)
      : null;

    for (const rawAnc of payload.anchors) {
      if (!ANCHOR_KINDS_BY_MODALITY[modality].has(rawAnc.anchorKind)) continue;
      const idx1 = anchors.length + 1;
      const anchorId = `${input.sourceId}-anc-${String(idx1).padStart(2, '0')}`;
      const bboxJson = temporal ? null : normalizeBBox0To100(rawAnc.bbox);
      const pageNo = modality === 'document' && rawAnc.pageNo !== null && rawAnc.pageNo > 0 && rawAnc.pageNo <= 0x7fff_ffff
        ? rawAnc.pageNo
        : null;
      const startSec = temporal && rawAnc.startSec !== null && rawAnc.startSec >= 0
        ? rawAnc.startSec
        : null;
      const cappedEnd = rawAnc.endSec === null
        ? null
        : Math.min(rawAnc.endSec, resolvedDurationSec ?? rawAnc.endSec);
      const endSec = startSec !== null && cappedEnd !== null && cappedEnd > startSec
        ? cappedEnd
        : null;

      if (modality === 'document' && pageNo === null) continue;
      if (modality === 'image' && !bboxJson) continue;
      if (
        temporal && (
          startSec === null || (resolvedDurationSec !== null && startSec >= resolvedDurationSec)
        )
      ) continue;

      const structured: AnchorStructuredPayloadJson = {};
      if (rawAnc.markdownTable) structured.markdownTable = rawAnc.markdownTable;
      if (rawAnc.latex) structured.latex = rawAnc.latex;
      if (rawAnc.figureCaption) structured.figureCaption = rawAnc.figureCaption;
      if (rawAnc.footnoteMarker) structured.footnoteMarker = rawAnc.footnoteMarker;
      if (rawAnc.acousticEvent) structured.acousticEvent = rawAnc.acousticEvent;
      if (rawAnc.scene) structured.scene = rawAnc.scene;
      if (modality === 'audio' && audioMetrics && anchors.length === 0) {
        structured.waveformBars = audioMetrics.waveformBars;
      }

      const rawTextFallback =
        rawAnc.rawText.trim() ||
        rawAnc.markdownTable?.trim() ||
        rawAnc.latex?.trim() ||
        rawAnc.figureCaption?.trim() ||
        rawAnc.acousticEvent?.trim() ||
        `${rawAnc.anchorKind} #${idx1}`;

      anchors.push({
        id: anchorId,
        anchorKind: rawAnc.anchorKind,
        pageNo,
        locator: buildCanonicalLocator(
          modality,
          rawAnc.anchorKind,
          idx1,
          rawAnc.locator,
          pageNo,
          startSec,
          endSec,
        ),
        startSec,
        endSec,
        bboxJson,
        speaker: rawAnc.speaker?.trim() || null,
        rawText: rawTextFallback,
        structuredPayloadJson: Object.keys(structured).length > 0 ? structured : null,
        sortOrder: anchors.length,
      });
    }

    // A source-wide observation can be grounded by the frame or measured media bounds.
    if (anchors.length === 0) {
      const rawText = payload.summary.trim() || input.title;
      if (modality === 'image') {
        anchors.push({
          id: `${input.sourceId}-anc-01`,
          anchorKind: 'image_region',
          pageNo: null,
          locator: 'Box #1 · Full Frame',
          startSec: null,
          endSec: null,
          bboxJson: { x: 0, y: 0, w: 100, h: 100 },
          speaker: null,
          rawText,
          structuredPayloadJson: null,
          sortOrder: 0,
        });
      } else if (temporal && measuredDuration !== null) {
        anchors.push({
          id: `${input.sourceId}-anc-01`,
          anchorKind: 'audio_segment',
          pageNo: null,
          locator: formatTimeRangeLocator(0, measuredDuration),
          startSec: 0,
          endSec: measuredDuration,
          bboxJson: null,
          speaker: null,
          rawText,
          structuredPayloadJson: audioMetrics
            ? { waveformBars: audioMetrics.waveformBars }
            : null,
          sortOrder: 0,
        });
      } else {
        throw new Error('The model did not return any anchors with a usable location in the uploaded source.');
      }
    }

    const resolvedDateStr =
      input.dateRecorded?.trim() || payload.dateRecorded?.trim() || todayStr;

    return {
      modality,
      mimeType: input.mimeType,
      summary: payload.summary.trim() || `${input.title} (${anchors.length} anchors parsed)`,
      meta:
        payload.meta.trim() ||
        `${modality.toUpperCase()} · ${anchors.length} anchors`,
      dateRecorded: resolvedDateStr,
      durationSec: resolvedDurationSec,
      waveform: modality === 'audio' ? (audioMetrics?.waveformBars ?? null) : null,
      anchors,
      parserId: this.id,
      providerId: generated.providerId,
      modelId: generated.modelId,
      provenance: 'hybrid_vlm',
      parserMode: 'hybrid_vlm',
      accelerator: 'hybrid_vlm',
      fallbackUsed: false,
      fallbackOccurred: false,
      fallbackReason: null,
      actualParserSource: 'hybrid_vlm',
    };
  }
}

/**
 * Deterministic zero-LLM Markdown & plain-text parser supporting:
 * - Markdown pipe tables (`table` + `markdownTable`)
 * - Display LaTeX math (`formula` + `latex`)
 * - Markdown figures `![caption](uri)` (`figure` + `figureCaption`/`cropUri`)
 * - Footnotes `[^id]: text` / `Footnote: text` (`footnote` + `footnoteMarker`)
 * - Speaker turns `Speaker [HH:MM]: text` / `Name: text` (`speaker_turn` + `speaker`)
 * - Section-aware prose paragraphs (`paragraph`)
 */
export class DeterministicTextParser implements ModalityParserAdapter {
  public readonly id = 'deterministic-text';

  canParse(desc: ModalityParserDescriptor): boolean {
    return !desc.hasBinaryBuffer;
  }

  async parse(input: ModalityParseInput): Promise<ModalityParseResult> {
    const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
    const rawBody =
      input.textContent !== undefined
        ? input.textContent
        : input.buffer
          ? input.buffer.toString('utf8')
          : '';
    const normalized = rawBody.replace(/\r\n/g, '\n').trim();
    const todayStr = input.dateRecorded?.trim() || new Date().toISOString().slice(0, 10);

    const lines = normalized.split('\n');
    const anchors: ParsedAnchorDraft[] = [];

    let sectionCount = 0;
    let currentSectionHeading = '';
    let tableCount = 0;
    let formulaCount = 0;
    let figureCount = 0;
    let footnoteCount = 0;
    let turnCount = 0;
    let paragraphCount = 0;

    const pushAnchor = (draft: Omit<ParsedAnchorDraft, 'id' | 'sortOrder'>): void => {
      const idx = anchors.length + 1;
      anchors.push({
        id: `${input.sourceId}-anc-${String(idx).padStart(2, '0')}`,
        sortOrder: idx - 1,
        ...draft,
      });
    };

    let i = 0;
    const paragraphBuffer: string[] = [];

    const flushParagraph = (): void => {
      const joined = paragraphBuffer.join(' ').replace(/\s+/g, ' ').trim();
      paragraphBuffer.length = 0;
      if (!joined) return;
      paragraphCount += 1;
      const secNum = String(Math.max(1, sectionCount || paragraphCount)).padStart(2, '0');
      const locator = currentSectionHeading
        ? `Section ${secNum} · ${currentSectionHeading}`
        : `Section ${String(paragraphCount).padStart(2, '0')}`;
      pushAnchor({
        anchorKind: 'paragraph',
        pageNo: null,
        locator,
        startSec: null,
        endSec: null,
        bboxJson: null,
        speaker: null,
        rawText: joined,
        structuredPayloadJson: null,
      });
    };

    while (i < lines.length) {
      const rawLine = lines[i]!;
      const trimmed = rawLine.trim();

      if (!trimmed) {
        flushParagraph();
        i += 1;
        continue;
      }

      // 1. Markdown Heading
      const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        flushParagraph();
        sectionCount += 1;
        currentSectionHeading = headingMatch[1]!.trim();
        i += 1;
        continue;
      }

      // 2. Display LaTeX Formula Block ($$ ... $$ single-line or multi-line)
      if (trimmed.startsWith('$$')) {
        flushParagraph();
        let latexBody = '';
        if (trimmed.endsWith('$$') && trimmed.length >= 4) {
          latexBody = trimmed.slice(2, -2).trim();
          i += 1;
          if (!latexBody) {
            continue;
          }
        } else {
          const mathLines: string[] = [trimmed.slice(2)];
          i += 1;
          while (i < lines.length) {
            const nextTrim = lines[i]!.trim();
            if (nextTrim.endsWith('$$')) {
              mathLines.push(nextTrim.slice(0, -2));
              i += 1;
              break;
            }
            mathLines.push(lines[i]!);
            i += 1;
          }
          latexBody = mathLines.join('\n').trim();
        }
        formulaCount += 1;
        pushAnchor({
          anchorKind: 'formula',
          pageNo: null,
          locator: `Formula ${formulaCount}`,
          startSec: null,
          endSec: null,
          bboxJson: null,
          speaker: null,
          rawText: latexBody || '$$formula$$',
          structuredPayloadJson: {
            latex: latexBody,
            displayMode: true,
          },
        });
        continue;
      }

      // 3. Markdown Pipe Table (header row + separator row `| --- |`)
      if (
        trimmed.startsWith('|') &&
        i + 1 < lines.length &&
        /^\|\s*[:\-| ]+\|\s*$/.test(lines[i + 1]!.trim())
      ) {
        flushParagraph();
        const tableLines: string[] = [];
        while (i < lines.length && lines[i]!.trim().startsWith('|')) {
          tableLines.push(lines[i]!.trim());
          i += 1;
        }
        const markdownTable = tableLines.join('\n');
        tableCount += 1;
        pushAnchor({
          anchorKind: 'table',
          pageNo: null,
          locator: `Table ${tableCount}`,
          startSec: null,
          endSec: null,
          bboxJson: null,
          speaker: null,
          rawText: markdownTable,
          structuredPayloadJson: {
            markdownTable,
          },
        });
        continue;
      }

      // 4. Markdown Image / Figure `![caption](uri)`
      const figMatch = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(trimmed);
      if (figMatch) {
        flushParagraph();
        figureCount += 1;
        const caption = figMatch[1]!.trim() || `Figure ${figureCount}`;
        const cropUri = figMatch[2]!.trim();
        pushAnchor({
          anchorKind: 'figure',
          pageNo: null,
          locator: `Figure ${figureCount}`,
          startSec: null,
          endSec: null,
          bboxJson: null,
          speaker: null,
          rawText: caption,
          structuredPayloadJson: {
            figureCaption: caption,
            cropUri,
          },
        });
        i += 1;
        continue;
      }

      // 5. Footnote `[^marker]: text` or `Footnote: text`
      const fnBracketMatch = /^\[\^([^\]]+)\]:\s*(.+)$/.exec(trimmed);
      const fnWordMatch = /^Footnote(?:\s*\[?(\d+|[a-zA-Z])\]?)?:\s*(.+)$/i.exec(trimmed);
      if (fnBracketMatch || fnWordMatch) {
        flushParagraph();
        footnoteCount += 1;
        const marker = (fnBracketMatch?.[1] ?? fnWordMatch?.[1] ?? String(footnoteCount)).trim();
        const fnText = (fnBracketMatch?.[2] ?? fnWordMatch?.[2] ?? trimmed).trim();
        pushAnchor({
          anchorKind: 'footnote',
          pageNo: null,
          locator: `Footnote ${marker}`,
          startSec: null,
          endSec: null,
          bboxJson: null,
          speaker: null,
          rawText: fnText,
          structuredPayloadJson: {
            footnoteMarker: marker,
          },
        });
        i += 1;
        continue;
      }

      // 6. Speaker Turn `Speaker [21:05]: utterance` or `Speaker Name: utterance`
      const timedSpeakerMatch =
        /^([A-Za-z\u4E00-\u9FFF][A-Za-z0-9\u4E00-\u9FFF ._-]{0,36}?)\s*[\[(](\d{1,2}:\d{2}(?::\d{2})?)[\])]\s*:\s*(.+)$/.exec(
          trimmed,
        );
      const plainSpeakerMatch =
        !timedSpeakerMatch &&
        !/^(?:https?|ftp|mailto|note|summary|location|date|time|status)\b/i.test(trimmed)
          ? /^([A-Z\u4E00-\u9FFF][A-Za-z0-9\u4E00-\u9FFF ._-]{1,32})\s*:\s+(.+)$/.exec(trimmed)
          : null;

      if (timedSpeakerMatch || plainSpeakerMatch) {
        flushParagraph();
        turnCount += 1;
        const speaker = (timedSpeakerMatch?.[1] ?? plainSpeakerMatch?.[1] ?? 'Speaker').trim();
        const tsBadge = timedSpeakerMatch?.[2]?.trim() ?? null;
        const utterance = (timedSpeakerMatch?.[3] ?? plainSpeakerMatch?.[2] ?? '').trim();
        const turnPad = String(turnCount).padStart(2, '0');
        pushAnchor({
          anchorKind: 'speaker_turn',
          pageNo: null,
          locator: tsBadge ? `Turn ${turnPad} · ${tsBadge}` : `Turn ${turnPad}`,
          startSec: null,
          endSec: null,
          bboxJson: null,
          speaker,
          rawText: utterance,
          structuredPayloadJson: null,
        });
        i += 1;
        continue;
      }

      // 7. Accumulate prose line into paragraph
      paragraphBuffer.push(trimmed);
      i += 1;
    }

    flushParagraph();

    if (anchors.length === 0) {
      pushAnchor({
        anchorKind: 'paragraph',
        pageNo: null,
        locator: 'Section 01',
        startSec: null,
        endSec: null,
        bboxJson: null,
        speaker: null,
        rawText: normalized || input.title,
        structuredPayloadJson: null,
      });
    }

    const firstPreview = anchors[0]!.rawText.replace(/\s+/g, ' ').slice(0, 200);
    const kindCounts = new Set(anchors.map((a) => a.anchorKind));
    const metaLabel =
      turnCount > 0 && kindCounts.size === 1
        ? `Transcript · ${turnCount} speaker turns`
        : `Researcher Note · ${anchors.length} structural anchors`;

    return {
      modality,
      mimeType: input.mimeType || 'text/markdown; charset=utf-8',
      summary: firstPreview || input.title,
      meta: metaLabel,
      dateRecorded: todayStr,
      durationSec: null,
      waveform: null,
      anchors,
      parserId: this.id,
      providerId: null,
      modelId: null,
      provenance: 'builtin_local',
      parserMode: 'builtin_local',
      accelerator: 'builtin',
      fallbackUsed: false,
      fallbackOccurred: false,
      fallbackReason: null,
      actualParserSource: 'builtin_local',
    };
  }
}

export class ModalityParserRegistry implements ModalityParserAdapter {
  public readonly id = 'modality-parser-registry';
  private readonly adapters: ModalityParserAdapter[] = [];

  register(adapter: ModalityParserAdapter, opts?: { prepend?: boolean }): this {
    const prepend = opts?.prepend ?? true;
    if (prepend) {
      this.adapters.unshift(adapter);
    } else {
      this.adapters.push(adapter);
    }
    return this;
  }

  listAdapters(): ReadonlyArray<ModalityParserAdapter> {
    return [...this.adapters];
  }

  resolveAdapter(desc: ModalityParserDescriptor): ModalityParserAdapter {
    for (const adapter of this.adapters) {
      if (adapter.canParse(desc)) {
        return adapter;
      }
    }
    throw new Error(
      `No ModalityParserAdapter registered for modality="${desc.modality}", mimeType="${desc.mimeType}", filename="${desc.filename}".`,
    );
  }

  canParse(desc: ModalityParserDescriptor): boolean {
    return this.adapters.some((a) => a.canParse(desc));
  }

  async parse(
    input: ModalityParseInput,
    ctx: ModalityParserContext,
  ): Promise<ModalityParseResult> {
    const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
    const hasBinaryBuffer = isBinaryMediaInput({
      mimeType: input.mimeType,
      filename: input.filename,
      buffer: input.buffer,
      textContent: input.textContent,
    });
    const adapter = this.resolveAdapter({
      modality,
      mimeType: input.mimeType,
      filename: input.filename,
      hasBinaryBuffer,
    });
    return adapter.parse({ ...input, modality }, ctx);
  }
}

export interface CreateDefaultModalityParserOptions {
  /**
   * Options of the built-in PDF pipeline (env, host CLI paths/env). `createApp` passes the
   * same env / CLI options its status probes use so probing and parsing agree.
   */
  ppStructure?: PPStructureV3ParserOptions;
}

export function createDefaultModalityParser(
  options?: CreateDefaultModalityParserOptions,
): ModalityParserRegistry {
  const registry = new ModalityParserRegistry();
  // Register built-ins in priority order (`append`): text notes first, PP-StructureV3 PDF pipeline second,
  // native multimodal media parser third. Any custom plugin calling `registry.register(plugin)`
  // defaults to `prepend: true` and automatically overrides built-ins for matching descriptors.
  registry.register(new DeterministicTextParser(), { prepend: false });
  registry.register(new PPStructureV3DocumentParser(options?.ppStructure), { prepend: false });
  registry.register(new GeminiNativeModalityParser(), { prepend: false });
  return registry;
}
