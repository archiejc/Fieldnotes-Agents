import { z } from 'zod';
import type { SourceAnchorKind, SourceModality } from '../../src/domain/data';
import type { AnchorBBoxJson, AnchorStructuredPayloadJson } from '../../src/domain/apiTypes';
import type { ModelRouterInterface } from '../skills/types';
import { deduplicateDocumentAnchorDrafts } from './figureDedup';
import { clamp } from './parserShared';
import {
  PPStructureV3DocumentParser,
  tryRemotePaddleXPStructureV3,
  type PPStructureV3ParserOptions,
} from './ppStructureV3Parser';

export { PPStructureV3DocumentParser };

export interface ModalityParseInput { projectId: string; sourceId: string; title: string; filename: string; mimeType: string; modality?: SourceModality; buffer?: Buffer; localPath?: string; textContent?: string; dateRecorded?: string }
export interface ParsedAnchorDraft { id: string; anchorKind: SourceAnchorKind; pageNo: number | null; locator: string; startSec: number | null; endSec: number | null; bboxJson: AnchorBBoxJson | null; speaker: string | null; rawText: string; structuredPayloadJson: AnchorStructuredPayloadJson | null; sortOrder: number }
export interface PdfExtractionStats {
  totalPages: number;
  renderedPages: number;
  extractedPages: number;
  emptyPages: number[];
  failedPages: Array<{ pageNo: number; reason: string }>;
  retriedPages: number[];
  locallyBackfilledPages: number[];
  blockCount: number;
}
export interface ModalityParseResult {
  modality: SourceModality; mimeType: string; summary: string; meta: string; dateRecorded: string;
  durationSec: number | null; waveform: number[] | null; anchors: ParsedAnchorDraft[];
  parserId: string; providerId: string | null; modelId: string | null;
  provenance?: 'pp_structure_v3_docker' | 'pp_structure_v3_gpu' | 'pp_structure_v3_remote' | 'local_vlm_openai' | 'host_cli_vision' | 'builtin_local' | 'hybrid_vlm' | string;
  parserMode?: string; accelerator?: string; elapsedMs?: number; fallbackUsed?: boolean;
  fallbackOccurred?: boolean; fallbackReason?: string | null; attemptedChain?: string[]; actualParserSource?: string;
  pdfExtractionStats?: PdfExtractionStats;
}
export interface ModalityParserContext { modelRouter: ModelRouterInterface; emitStep?: (stepLabel: string) => void; signal?: AbortSignal }
export interface ModalityParserDescriptor { modality: SourceModality; mimeType: string; filename: string; hasBinaryBuffer: boolean }
export interface ModalityParserAdapter {
  readonly id: string;
  canParse(desc: ModalityParserDescriptor): boolean;
  parse(input: ModalityParseInput, ctx: ModalityParserContext): Promise<ModalityParseResult>;
}

const ALL_ANCHOR_KINDS = [
  'paragraph', 'speaker_turn', 'table', 'formula', 'figure', 'footnote',
  'audio_segment', 'audio_event', 'image_region', 'video_keyframe',
] as const satisfies ReadonlyArray<SourceAnchorKind>;

const ANCHOR_KINDS_BY_MODALITY: Record<SourceModality, ReadonlySet<SourceAnchorKind>> = {
  document: new Set(['paragraph', 'speaker_turn', 'table', 'formula', 'figure', 'footnote']),
  audio: new Set(['speaker_turn', 'audio_segment', 'audio_event']),
  image: new Set(['image_region']),
  video: new Set(['video_keyframe', 'speaker_turn', 'audio_segment', 'audio_event']),
};

export const GeminiModalityAnchorSchema = z.object({
  anchorKind: z.enum(ALL_ANCHOR_KINDS), pageNo: z.number().int().nullable(), locator: z.string().nullable(),
  startSec: z.number().nullable(), endSec: z.number().nullable(),
  bbox: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).nullable(),
  speaker: z.string().nullable(), rawText: z.string(), markdownTable: z.string().nullable(),
  latex: z.string().nullable(), figureCaption: z.string().nullable(), footnoteMarker: z.string().nullable(),
  acousticEvent: z.string().nullable(), scene: z.string().nullable(),
});
export const GeminiModalityParseSchema = z.object({
  summary: z.string(), meta: z.string(), dateRecorded: z.string().nullable(), durationSec: z.number().nullable(), anchors: z.array(GeminiModalityAnchorSchema),
});

export type GeminiModalityParsePayload = z.infer<typeof GeminiModalityParseSchema>;

function hasBinaryMagicHeader(buf: Buffer | undefined): boolean {
  if (!buf || buf.byteLength < 4) return false;
  const a4 = buf.subarray(0, 4).toString('ascii');
  return (
    (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') ||
    (buf.byteLength >= 12 && a4 === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') ||
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
    (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
    a4.startsWith('ID3') || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) || a4 === 'OggS' ||
    (buf.byteLength >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp')
  );
}

export function inferSourceModality(
  mimeType?: string | null,
  filename?: string | null,
  explicit?: SourceModality | null,
): SourceModality {
  if (explicit === 'document' || explicit === 'audio' || explicit === 'image' || explicit === 'video') return explicit;
  const mime = (mimeType ?? '').toLowerCase().trim();
  const ext = (filename ?? '').toLowerCase().trim();
  if (mime.startsWith('audio/') || /\.(wav|mp3|ogg|m4a|flac|aac)$/.test(ext)) return 'audio';
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg)$/.test(ext)) return 'image';
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/.test(ext)) return 'video';
  return 'document';
}

export function isBinaryMediaInput(input: {
  mimeType?: string | null;
  filename?: string | null;
  buffer?: Buffer;
  textContent?: string;
}): boolean {
  if (hasBinaryMagicHeader(input.buffer)) return true;
  if (input.textContent !== undefined && (!input.buffer || input.buffer.byteLength === 0)) return false;
  const mime = (input.mimeType ?? '').toLowerCase().split(';')[0]!.trim();
  const lowerName = (input.filename ?? '').toLowerCase().trim();
  if (mime.startsWith('text/') || mime === 'application/markdown' || /\.(txt|md|markdown|csv|tsv)$/.test(lowerName)) return false;
  if (
    mime === 'application/pdf' ||
    mime.startsWith('audio/') || mime.startsWith('image/') || mime.startsWith('video/') ||
    /\.(pdf|wav|mp3|ogg|m4a|flac|png|jpe?g|webp|gif|mp4|mov|webm)$/.test(lowerName)
  ) return true;
  return Boolean(input.buffer && input.buffer.byteLength > 0);
}

/** Returns the visible portion of a valid bounding box in `[0..100]` percentages. */
export function normalizeBBox0To100(raw: Partial<AnchorBBoxJson> | null | undefined): AnchorBBoxJson | null {
  const { x, y, w, h } = raw ?? {};
  if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number' || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
    return null;
  }
  const left = Math.round(clamp(x, 0, 100) * 100);
  const top = Math.round(clamp(y, 0, 100) * 100);
  const right = Math.round(clamp(x + w, 0, 100) * 100);
  const bottom = Math.round(clamp(y + h, 0, 100) * 100);
  if (right <= left || bottom <= top) return null;
  const nx = left / 100;
  const ny = top / 100;
  return { x: nx, y: ny, w: Math.min((right - left) / 100, 100 - nx), h: Math.min((bottom - top) / 100, 100 - ny) };
}

function formatMMSS(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

export function formatTimeRangeLocator(startSec: number, endSec: number): string {
  return `${formatMMSS(startSec)}\u2013${formatMMSS(Math.max(startSec, endSec))}`;
}

/** Computes `[10..100]` waveform bars from RIFF/WAVE PCM RMS windows or ID3-stripped byte energy. */
export function computeAudioWaveformBars(
  buffer: Buffer | undefined,
  barCount = 24,
): { waveformBars: number[]; durationSec: number | null } {
  const nBars = Number.isFinite(barCount) ? clamp(Math.floor(barCount), 4, 256) : 24;
  if (!buffer || buffer.byteLength === 0) return { waveformBars: new Array<number>(nBars).fill(15), durationSec: null };

  if (buffer.byteLength >= 44 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE') {
    let audioFormat = 0, numChannels = 0, sampleRate = 0, blockAlign = 2, bitsPerSample = 16;
    let dataStart = -1, dataLength = 0, offset = 12;
    while (offset + 8 <= buffer.byteLength) {
      const id = buffer.subarray(offset, offset + 4).toString('ascii');
      const size = buffer.readUInt32LE(offset + 4);
      const body = offset + 8;
      if (id === 'fmt ' && size >= 16 && body + 16 <= buffer.byteLength) {
        audioFormat = buffer.readUInt16LE(body);
        numChannels = buffer.readUInt16LE(body + 2);
        sampleRate = buffer.readUInt32LE(body + 4);
        blockAlign = Math.max(1, buffer.readUInt16LE(body + 12));
        bitsPerSample = Math.max(8, buffer.readUInt16LE(body + 14));
        if (audioFormat === 0xfffe && size >= 40 && body + 26 <= buffer.byteLength) audioFormat = buffer.readUInt16LE(body + 24);
      } else if (id === 'data') {
        dataStart = body;
        dataLength = Math.max(0, Math.min(size, buffer.byteLength - body));
        break;
      }
      offset = body + size + (size % 2);
    }
    if (dataStart >= 0 && dataLength > 0 && sampleRate > 0 && numChannels > 0 && (audioFormat === 1 || audioFormat === 3)) {
      const bps = Math.max(1, Math.floor(bitsPerSample / 8));
      const frameSize = Math.max(blockAlign, bps * numChannels);
      const totalFrames = Math.floor(dataLength / frameSize);
      const durationSec = totalFrames / sampleRate;
      if (totalFrames > 0) {
        const readSample = (pos: number): number => {
          if (pos + bps > buffer.byteLength) return 0;
          if (audioFormat === 3 && bps === 4) {
            const v = buffer.readFloatLE(pos);
            return Number.isFinite(v) ? clamp(v, -1, 1) : 0;
          }
          if (bps === 1) return (buffer.readUInt8(pos) - 128) / 128;
          if (bps === 2) return buffer.readInt16LE(pos) / 32768;
          if (bps === 3) return (((buffer[pos]! | (buffer[pos + 1]! << 8) | (buffer[pos + 2]! << 16)) << 8) >> 8) / 8388608;
          return buffer.readInt32LE(pos) / 2147483648;
        };
        const rms = new Array<number>(nBars).fill(0);
        for (let b = 0; b < nBars; b++) {
          const sf = Math.floor((b * totalFrames) / nBars);
          const ef = Math.max(sf + 1, Math.floor(((b + 1) * totalFrames) / nBars));
          let sumSq = 0, count = 0;
          for (let f = sf; f < ef && f < totalFrames; f++) {
            for (let ch = 0; ch < numChannels; ch++) {
              const s = readSample(dataStart + f * frameSize + ch * bps);
              sumSq += s * s;
              count += 1;
            }
          }
          rms[b] = count > 0 ? Math.sqrt(sumSq / count) : 0;
        }
        const maxRms = Math.max(...rms, 0);
        return {
          waveformBars: maxRms <= 1e-6 ? new Array<number>(nBars).fill(15) : rms.map((v) => clamp(Math.round(12 + (v / maxRms) * 86), 10, 100)),
          durationSec,
        };
      }
    }
  }

  let payloadOffset = 0;
  if (buffer.byteLength >= 10 && buffer.subarray(0, 3).toString('ascii') === 'ID3') {
    payloadOffset = Math.min(buffer.byteLength, 10 + (((buffer[6]! & 0x7f) << 21) | ((buffer[7]! & 0x7f) << 14) | ((buffer[8]! & 0x7f) << 7) | (buffer[9]! & 0x7f)));
  }
  const payload = buffer.subarray(payloadOffset);
  if (payload.byteLength === 0) return { waveformBars: new Array<number>(nBars).fill(18), durationSec: null };

  const energies = new Array<number>(nBars).fill(0);
  for (let b = 0; b < nBars; b++) {
    const start = Math.floor((b * payload.byteLength) / nBars);
    const len = Math.min(payload.byteLength, Math.max(start + 1, Math.floor(((b + 1) * payload.byteLength) / nBars))) - start;
    if (len <= 0) continue;
    let mean = 0;
    for (let i = start; i < start + len; i++) mean += payload[i]!;
    mean /= len;
    let varSum = 0, diffSum = 0;
    for (let i = start; i < start + len; i++) {
      const diff = payload[i]! - mean;
      varSum += diff * diff;
      if (i > start) diffSum += Math.abs(payload[i]! - payload[i - 1]!);
    }
    energies[b] = Math.sqrt(varSum / len) * 0.65 + (len > 1 ? diffSum / (len - 1) : 0) * 0.35;
  }
  const maxE = Math.max(...energies, 0);
  const minE = Math.min(...energies, maxE);
  if (maxE <= 1e-6) return { waveformBars: new Array<number>(nBars).fill(18), durationSec: null };
  const spread = maxE - minE;
  return {
    waveformBars: energies.map((e) => clamp(Math.round(20 + (spread > 1e-3 ? (e - minE) / spread : e / maxE) * 74), 18, 96)),
    durationSec: null,
  };
}

function findMp4Box(buffer: Buffer, type: string, start: number, end: number): [number, number] | null {
  for (let offset = start; offset + 8 <= end;) {
    let size = buffer.readUInt32BE(offset);
    let headerSize = 8;
    if (size === 1) {
      headerSize = 16;
      if (offset + headerSize > end) return null;
      size = Number(buffer.readBigUInt64BE(offset + 8));
    } else if (size === 0) size = end - offset;
    if (size < headerSize || size > end - offset) return null;
    if (buffer.toString('ascii', offset + 4, offset + 8) === type) return [offset + headerSize, offset + size];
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
  if ((version !== 0 && version !== 1) || end - start < (version === 0 ? 20 : 32)) return null;
  const timescale = buffer.readUInt32BE(start + (version === 0 ? 12 : 20));
  if (timescale === 0) return null;
  const ticks = version === 0 ? BigInt(buffer.readUInt32BE(start + 16)) : buffer.readBigUInt64BE(start + 24);
  const unknown = version === 0 ? 0xffff_ffffn : 0xffff_ffff_ffff_ffffn;
  return ticks > 0n && ticks !== unknown ? Number(ticks) / timescale : null;
}

const ANCHOR_LABELS: Record<string, string> = {
  table: 'Table', formula: 'Formula', figure: 'Figure', footnote: 'Footnote', paragraph: 'Clause',
};

function buildCanonicalLocator(
  modality: SourceModality, anchorKind: SourceAnchorKind, indexOneBased: number,
  rawLocator: string | null, pageNo: number | null, startSec: number | null, endSec: number | null,
): string {
  const trimmed = (rawLocator ?? '').trim();
  const padded = String(indexOneBased).padStart(2, '0');
  if (modality === 'audio' || modality === 'video') {
    if (startSec === null) return `Section ${padded}`;
    if (endSec !== null) return formatTimeRangeLocator(startSec, endSec);
    return anchorKind === 'video_keyframe' ? `${formatMMSS(startSec)} · Keyframe ${indexOneBased}` : formatMMSS(startSec);
  }
  if (anchorKind === 'image_region') return /^box\s*#/i.test(trimmed) ? trimmed : `Box #${indexOneBased} · ${trimmed || `Region ${indexOneBased}`}`;
  if (trimmed) return trimmed;
  if (pageNo !== null && pageNo > 0) return `Page ${pageNo} · ${ANCHOR_LABELS[anchorKind] ?? 'Block'} ${indexOneBased}`;
  if (anchorKind === 'speaker_turn') return `Turn ${padded}`;
  return anchorKind === 'paragraph' ? `Section ${padded}` : `${ANCHOR_LABELS[anchorKind] ?? 'Section'} ${indexOneBased}`;
}

function makeParserAbortError(message: string, signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') return signal.reason;
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfParserAborted(signal?: AbortSignal, message = 'Source parsing cancelled by caller AbortSignal.'): void {
  if (signal?.aborted) throw makeParserAbortError(message, signal);
}

export class GeminiNativeModalityParser implements ModalityParserAdapter {
  public readonly id = 'gemini-native-multimodal';

  canParse(desc: ModalityParserDescriptor): boolean {
    return desc.hasBinaryBuffer;
  }

  async parse(input: ModalityParseInput, ctx: ModalityParserContext): Promise<ModalityParseResult> {
    throwIfParserAborted(ctx.signal);
    const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
    if (!input.buffer || input.buffer.byteLength === 0) throw new Error(`Binary buffer is required to parse "${input.filename}".`);

    const audioMetrics = modality === 'audio' ? computeAudioWaveformBars(input.buffer, 24) : null;
    const measuredDuration = modality === 'video' ? readMp4Duration(input.buffer) : audioMetrics?.durationSec ?? null;
    const dateRecorded = input.dateRecorded?.trim() || new Date().toISOString().slice(0, 10);
    const labelName = input.title || input.filename;
    const anchorId = (idx1: number) => `${input.sourceId}-anc-${String(idx1).padStart(2, '0')}`;

    const makeDraft = (
      idx: number, anchorKind: SourceAnchorKind, locator: string, rawText: string,
      extra?: Partial<ParsedAnchorDraft>,
    ): ParsedAnchorDraft => ({
      id: anchorId(idx), anchorKind, pageNo: null, locator,
      startSec: null, endSec: null, bboxJson: null, speaker: null, rawText,
      structuredPayloadJson: { parserProvenance: 'builtin_local' }, sortOrder: idx - 1, ...extra,
    });

    const configured = await ctx.modelRouter.isSlotConfigured('multimodal_ingest');
    if (!configured) {
      const kb = Math.max(1, Math.round(input.buffer.byteLength / 1024));
      const makeLocal = (
        mimeFallback: string, meta: string, summary: string, anchors: ParsedAnchorDraft[],
        extra?: Partial<Pick<ModalityParseResult, 'durationSec' | 'waveform' | 'parserId' | 'provenance'>>,
      ): ModalityParseResult => ({
        modality, mimeType: input.mimeType || mimeFallback, summary, meta, dateRecorded,
        durationSec: extra?.durationSec ?? null, waveform: extra?.waveform ?? null, anchors,
        parserId: extra?.parserId ?? this.id, providerId: null, modelId: null,
        provenance: extra?.provenance ?? 'builtin_local',
      });

      if (modality === 'image') {
        throwIfParserAborted(ctx.signal);
        const remoteImg = await tryRemotePaddleXPStructureV3({ ...input, modality: 'image' }, ctx);
        throwIfParserAborted(ctx.signal);
        if (remoteImg && remoteImg.blocks.length > 0) {
          const anchors = remoteImg.blocks.map((blk, idx) => makeDraft(idx + 1, 'image_region',
            `Box #${idx + 1} · ${blk.locator || `Region ${idx + 1}`}`, blk.rawText || input.title, {
              bboxJson: blk.bbox ?? { x: 0, y: 0, w: 100, h: 100 },
              structuredPayloadJson: { ...(blk.structuredPayload ?? {}), parserProvenance: 'pp_structure_v3_docker' },
            }));
          const summary = anchors[0]?.rawText.slice(0, 220) || `${input.title} (${anchors.length} regions)`;
          return makeLocal('image/png', `IMAGE · PP-StructureV3 (Docker) · ${anchors.length} regions`, summary, anchors, { parserId: 'pp-structure-v3', provenance: 'pp_structure_v3_docker' });
        }
        const rawText = `Image "${labelName}" (${kb} KB) — full-frame visual evidence anchor.`;
        return makeLocal('image/png', 'IMAGE · Local Full-Frame Anchor', rawText, [
          makeDraft(1, 'image_region', 'Box #1 · Full Frame', rawText, { bboxJson: { x: 0, y: 0, w: 100, h: 100 } }),
        ]);
      }
      if (modality === 'audio') {
        const waveformBars = audioMetrics?.waveformBars ?? new Array<number>(24).fill(18);
        const durLabel = measuredDuration !== null ? `${measuredDuration.toFixed(1)}s` : 'audio clip';
        const rawText = `Audio recording "${labelName}" (${durLabel}) — waveform extracted locally.`;
        const hasDur = measuredDuration !== null && measuredDuration > 0;
        const anc = makeDraft(1, 'audio_segment', hasDur ? formatTimeRangeLocator(0, measuredDuration!) : 'Section 01', rawText, {
          startSec: 0, endSec: hasDur ? measuredDuration : null, structuredPayloadJson: { waveformBars, parserProvenance: 'builtin_local' },
        });
        return makeLocal('audio/wav', `AUDIO · ${durLabel} · Local Waveform`, rawText, [anc], { durationSec: measuredDuration, waveform: waveformBars });
      }
      if (modality === 'video') {
        const durLabel = measuredDuration !== null ? `${measuredDuration.toFixed(1)}s` : 'video clip';
        const rawText = `Video recording "${labelName}" (${durLabel}) — opening keyframe indexed locally.`;
        const anchors = [makeDraft(1, 'video_keyframe', '00:00 · Keyframe 1', rawText, {
          startSec: 0, structuredPayloadJson: { scene: 'opening-frame', parserProvenance: 'builtin_local' },
        })];
        if (measuredDuration !== null && measuredDuration > 0) {
          const loc = formatTimeRangeLocator(0, measuredDuration);
          anchors.push(makeDraft(2, 'audio_segment', loc, `Full timeline segment (${loc}) of "${labelName}".`, { startSec: 0, endSec: measuredDuration }));
        }
        return makeLocal('video/mp4', `VIDEO · ${durLabel} · Local Keyframe`, rawText, anchors, { durationSec: measuredDuration });
      }
      const rawText = `Document "${labelName}" (${kb} KB) — local fallback anchor.`;
      return makeLocal('application/pdf', 'DOCUMENT · Local Fallback Anchor', rawText, [
        makeDraft(1, 'paragraph', 'Page 1 · Document Overview', rawText, { pageNo: 1, bboxJson: { x: 5, y: 5, w: 90, h: 90 } }),
      ]);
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
      audioMetrics?.durationSec != null ? `Measured Audio Duration: ${audioMetrics.durationSec}s` : '',
      modality === 'video' && measuredDuration !== null ? `Measured Video Duration: ${measuredDuration}s` : '',
      'Extract summary, metadata line (`meta`), recorded date if visible, duration if temporal, and ordered granular anchors.',
    ].filter(Boolean).join('\n');

    throwIfParserAborted(ctx.signal);
    const generated = await ctx.modelRouter.generateStructured({
      slot: 'multimodal_ingest',
      schemaName: 'gemini_modality_parse',
      outputSchema: GeminiModalityParseSchema,
      systemInstruction,
      userPrompt,
      signal: ctx.signal,
      attachments: [{ buffer: input.buffer, mimeType: input.mimeType || 'application/octet-stream', filename: input.filename, ...(input.localPath ? { localPath: input.localPath } : {}) }],
    });
    throwIfParserAborted(ctx.signal);

    const payload = generated.data;
    const anchors: ParsedAnchorDraft[] = [];
    const temporal = modality === 'audio' || modality === 'video';
    const resolvedDurationSec = temporal ? measuredDuration ?? (payload.durationSec !== null && payload.durationSec > 0 ? payload.durationSec : null) : null;

    for (const rawAnc of payload.anchors) {
      if (!ANCHOR_KINDS_BY_MODALITY[modality].has(rawAnc.anchorKind)) continue;
      const idx1 = anchors.length + 1;
      const bboxJson = temporal ? null : normalizeBBox0To100(rawAnc.bbox);
      const pageNo = modality === 'document' && rawAnc.pageNo !== null && rawAnc.pageNo > 0 && rawAnc.pageNo <= 0x7fff_ffff ? rawAnc.pageNo : null;
      const startSec = temporal && rawAnc.startSec !== null && rawAnc.startSec >= 0 ? rawAnc.startSec : null;
      const cappedEnd = rawAnc.endSec === null ? null : Math.min(rawAnc.endSec, resolvedDurationSec ?? rawAnc.endSec);
      const endSec = startSec !== null && cappedEnd !== null && cappedEnd > startSec ? cappedEnd : null;

      if (modality === 'document' && pageNo === null) continue;
      if (modality === 'image' && !bboxJson) continue;
      if (temporal && (startSec === null || (resolvedDurationSec !== null && startSec >= resolvedDurationSec))) continue;

      const structured: AnchorStructuredPayloadJson = {};
      for (const k of ['markdownTable', 'latex', 'figureCaption', 'footnoteMarker', 'acousticEvent', 'scene'] as const) {
        if (rawAnc[k]) structured[k] = rawAnc[k];
      }
      if (modality === 'audio' && audioMetrics && anchors.length === 0) structured.waveformBars = audioMetrics.waveformBars;

      const rawText = rawAnc.rawText.trim() || rawAnc.markdownTable?.trim() || rawAnc.latex?.trim() || rawAnc.figureCaption?.trim() || rawAnc.acousticEvent?.trim() || `${rawAnc.anchorKind} #${idx1}`;
      anchors.push({
        id: anchorId(idx1),
        anchorKind: rawAnc.anchorKind,
        pageNo,
        locator: buildCanonicalLocator(modality, rawAnc.anchorKind, idx1, rawAnc.locator, pageNo, startSec, endSec),
        startSec,
        endSec,
        bboxJson,
        speaker: rawAnc.speaker?.trim() || null,
        rawText,
        structuredPayloadJson: Object.keys(structured).length > 0 ? structured : null,
        sortOrder: anchors.length,
      });
    }

    if (anchors.length === 0) {
      const rawText = payload.summary.trim() || input.title;
      if (modality === 'image') {
        anchors.push(makeDraft(1, 'image_region', 'Box #1 · Full Frame', rawText, { bboxJson: { x: 0, y: 0, w: 100, h: 100 }, structuredPayloadJson: null }));
      } else if (temporal && measuredDuration !== null) {
        anchors.push(makeDraft(1, 'audio_segment', formatTimeRangeLocator(0, measuredDuration), rawText, { startSec: 0, endSec: measuredDuration, structuredPayloadJson: audioMetrics ? { waveformBars: audioMetrics.waveformBars } : null }));
      } else {
        throw new Error('The model did not return any anchors with a usable location in the uploaded source.');
      }
    }

    const finalAnchors = modality === 'document' ? deduplicateDocumentAnchorDrafts(anchors) : anchors;
    return {
      modality, mimeType: input.mimeType,
      summary: payload.summary.trim() || `${input.title} (${finalAnchors.length} anchors parsed)`,
      meta: payload.meta.trim() || `${modality.toUpperCase()} · ${finalAnchors.length} anchors`,
      dateRecorded: input.dateRecorded?.trim() || payload.dateRecorded?.trim() || dateRecorded,
      durationSec: resolvedDurationSec, waveform: modality === 'audio' ? (audioMetrics?.waveformBars ?? null) : null,
      anchors: finalAnchors, parserId: this.id, providerId: generated.providerId, modelId: generated.modelId,
      provenance: 'hybrid_vlm', parserMode: 'hybrid_vlm', accelerator: 'hybrid_vlm',
      fallbackUsed: false, fallbackOccurred: false, fallbackReason: null, actualParserSource: 'hybrid_vlm',
    };
  }
}

/** Deterministic zero-LLM Markdown & plain-text parser. */
export class DeterministicTextParser implements ModalityParserAdapter {
  public readonly id = 'deterministic-text';

  canParse(desc: ModalityParserDescriptor): boolean {
    return !desc.hasBinaryBuffer;
  }

  async parse(input: ModalityParseInput, ctx?: ModalityParserContext): Promise<ModalityParseResult> {
    throwIfParserAborted(ctx?.signal);
    const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
    const normalized = (input.textContent !== undefined ? input.textContent : input.buffer ? input.buffer.toString('utf8') : '').replace(/\r\n/g, '\n').trim();
    const lines = normalized.split('\n');
    const anchors: ParsedAnchorDraft[] = [];
    let sectionCount = 0, tableCount = 0, formulaCount = 0, figureCount = 0, footnoteCount = 0, turnCount = 0, paragraphCount = 0;
    let currentHeading = '';
    const paraBuf: string[] = [];

    const push = (anchorKind: SourceAnchorKind, locator: string, rawText: string, structuredPayloadJson: AnchorStructuredPayloadJson | null = null, speaker: string | null = null) => {
      const idx = anchors.length + 1;
      anchors.push({ id: `${input.sourceId}-anc-${String(idx).padStart(2, '0')}`, anchorKind, pageNo: null, locator, startSec: null, endSec: null, bboxJson: null, speaker, rawText, structuredPayloadJson, sortOrder: idx - 1 });
    };
    const flushPara = () => {
      const joined = paraBuf.join(' ').replace(/\s+/g, ' ').trim();
      paraBuf.length = 0;
      if (!joined) return;
      paragraphCount += 1;
      const loc = currentHeading ? `Section ${String(Math.max(1, sectionCount || paragraphCount)).padStart(2, '0')} · ${currentHeading}` : `Section ${String(paragraphCount).padStart(2, '0')}`;
      push('paragraph', loc, joined);
    };

    for (let i = 0; i < lines.length;) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) {
        flushPara();
        i += 1;
        continue;
      }

      const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
      if (heading) {
        flushPara();
        sectionCount += 1;
        currentHeading = heading[1]!.trim();
        i += 1;
        continue;
      }

      if (trimmed.startsWith('$$')) {
        flushPara();
        let latex = '';
        if (trimmed.endsWith('$$') && trimmed.length >= 4) {
          latex = trimmed.slice(2, -2).trim();
          i += 1;
          if (!latex) continue;
        } else {
          const mathLines = [trimmed.slice(2)];
          i += 1;
          while (i < lines.length) {
            const nt = lines[i]!.trim();
            if (nt.endsWith('$$')) {
              mathLines.push(nt.slice(0, -2));
              i += 1;
              break;
            }
            mathLines.push(lines[i]!);
            i += 1;
          }
          latex = mathLines.join('\n').trim();
        }
        formulaCount += 1;
        push('formula', `Formula ${formulaCount}`, latex || '$$formula$$', { latex, displayMode: true });
        continue;
      }

      if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|\s*[:\-| ]+\|\s*$/.test(lines[i + 1]!.trim())) {
        flushPara();
        const tbl: string[] = [];
        while (i < lines.length && lines[i]!.trim().startsWith('|')) tbl.push(lines[i++]!.trim());
        const md = tbl.join('\n');
        tableCount += 1;
        push('table', `Table ${tableCount}`, md, { markdownTable: md });
        continue;
      }

      const fig = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(trimmed);
      if (fig) {
        flushPara();
        figureCount += 1;
        const caption = fig[1]!.trim() || `Figure ${figureCount}`;
        push('figure', `Figure ${figureCount}`, caption, { figureCaption: caption, cropUri: fig[2]!.trim() });
        i += 1;
        continue;
      }

      const fnBracket = /^\[\^([^\]]+)\]:\s*(.+)$/.exec(trimmed);
      const fnWord = /^Footnote(?:\s*\[?(\d+|[a-zA-Z])\]?)?:\s*(.+)$/i.exec(trimmed);
      if (fnBracket || fnWord) {
        flushPara();
        footnoteCount += 1;
        const marker = (fnBracket?.[1] ?? fnWord?.[1] ?? String(footnoteCount)).trim();
        push('footnote', `Footnote ${marker}`, (fnBracket?.[2] ?? fnWord?.[2] ?? trimmed).trim(), { footnoteMarker: marker });
        i += 1;
        continue;
      }

      const timedSpk = /^([A-Za-z\u4E00-\u9FFF][A-Za-z0-9\u4E00-\u9FFF ._-]{0,36}?)\s*[\[(](\d{1,2}:\d{2}(?::\d{2})?)[\])]\s*:\s*(.+)$/.exec(trimmed);
      const plainSpk = !timedSpk && !/^(?:https?|ftp|mailto|note|summary|location|date|time|status)\b/i.test(trimmed)
        ? /^([A-Z\u4E00-\u9FFF][A-Za-z0-9\u4E00-\u9FFF ._-]{1,32})\s*:\s+(.+)$/.exec(trimmed)
        : null;
      if (timedSpk || plainSpk) {
        flushPara();
        turnCount += 1;
        const speaker = (timedSpk?.[1] ?? plainSpk?.[1] ?? 'Speaker').trim();
        const ts = timedSpk?.[2]?.trim();
        const pad = String(turnCount).padStart(2, '0');
        push('speaker_turn', ts ? `Turn ${pad} · ${ts}` : `Turn ${pad}`, (timedSpk?.[3] ?? plainSpk?.[2] ?? '').trim(), null, speaker);
        i += 1;
        continue;
      }

      paraBuf.push(trimmed);
      i += 1;
    }
    flushPara();
    if (anchors.length === 0) push('paragraph', 'Section 01', normalized || input.title);

    const kindCounts = new Set(anchors.map((a) => a.anchorKind));
    return {
      modality, mimeType: input.mimeType || 'text/markdown; charset=utf-8',
      summary: anchors[0]!.rawText.replace(/\s+/g, ' ').slice(0, 200) || input.title,
      meta: turnCount > 0 && kindCounts.size === 1 ? `Transcript · ${turnCount} speaker turns` : `Researcher Note · ${anchors.length} structural anchors`,
      dateRecorded: input.dateRecorded?.trim() || new Date().toISOString().slice(0, 10),
      durationSec: null, waveform: null, anchors, parserId: this.id, providerId: null, modelId: null,
      provenance: 'builtin_local', parserMode: 'builtin_local', accelerator: 'builtin',
      fallbackUsed: false, fallbackOccurred: false, fallbackReason: null, actualParserSource: 'builtin_local',
    };
  }
}

export class ModalityParserRegistry implements ModalityParserAdapter {
  public readonly id = 'modality-parser-registry';
  private readonly adapters: ModalityParserAdapter[] = [];

  register(adapter: ModalityParserAdapter, opts?: { prepend?: boolean }): this {
    if (opts?.prepend ?? true) this.adapters.unshift(adapter);
    else this.adapters.push(adapter);
    return this;
  }

  listAdapters(): ReadonlyArray<ModalityParserAdapter> {
    return [...this.adapters];
  }

  resolveAdapter(desc: ModalityParserDescriptor): ModalityParserAdapter {
    const found = this.adapters.find((a) => a.canParse(desc));
    if (found) return found;
    throw new Error(`No ModalityParserAdapter registered for modality="${desc.modality}", mimeType="${desc.mimeType}", filename="${desc.filename}".`);
  }

  canParse(desc: ModalityParserDescriptor): boolean {
    return this.adapters.some((a) => a.canParse(desc));
  }

  async parse(input: ModalityParseInput, ctx: ModalityParserContext): Promise<ModalityParseResult> {
    throwIfParserAborted(ctx.signal);
    const modality = inferSourceModality(input.mimeType, input.filename, input.modality);
    const hasBinaryBuffer = isBinaryMediaInput({ mimeType: input.mimeType, filename: input.filename, buffer: input.buffer, textContent: input.textContent });
    return this.resolveAdapter({ modality, mimeType: input.mimeType, filename: input.filename, hasBinaryBuffer }).parse({ ...input, modality }, ctx);
  }
}

export interface CreateDefaultModalityParserOptions {
  ppStructure?: PPStructureV3ParserOptions;
}

export function createDefaultModalityParser(options?: CreateDefaultModalityParserOptions): ModalityParserRegistry {
  return new ModalityParserRegistry()
    .register(new DeterministicTextParser(), { prepend: false })
    .register(new PPStructureV3DocumentParser(options?.ppStructure), { prepend: false })
    .register(new GeminiNativeModalityParser(), { prepend: false });
}
