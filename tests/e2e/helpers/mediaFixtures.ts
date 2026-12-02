import zlib from 'node:zlib';
import type { AnchorBBoxJson } from './wireTypes';

export interface PlaywrightFilePayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface MediaFixturePayload extends PlaywrightFilePayload {
  filename: string;
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  pageCount?: number;
  toFilePayload(): PlaywrightFilePayload;
}

export interface PdfFixtureOptions {
  filename?: string;
  title?: string;
  pageCount?: number;
  paragraphs?: string[];
  minBytes?: number;
}

export interface WavFixtureOptions {
  filename?: string;
  durationSec?: number;
  sampleRate?: number;
  baseFreqHz?: number;
}

export interface PngHighlightBox extends AnchorBBoxJson {
  r?: number;
  g?: number;
  b?: number;
}

export interface PngFixtureOptions {
  filename?: string;
  width?: number;
  height?: number;
  highlights?: PngHighlightBox[];
}

export interface Mp4FixtureOptions {
  filename?: string;
  width?: number;
  height?: number;
  fps?: number;
  durationSec?: number;
}

function wrapFixturePayload(
  filename: string,
  mimeType: string,
  buffer: Buffer,
  meta: Omit<
    MediaFixturePayload,
    'name' | 'filename' | 'mimeType' | 'buffer' | 'sizeBytes' | 'toFilePayload'
  > = {},
): MediaFixturePayload {
  return {
    name: filename,
    filename,
    mimeType,
    buffer,
    sizeBytes: buffer.byteLength,
    ...meta,
    toFilePayload(): PlaywrightFilePayload {
      return {
        name: filename,
        mimeType,
        buffer,
      };
    },
  };
}

// ============================================================================
// 1. Multi-Page %PDF-1.4 Generator (Exact Byte-Offset xref & %%EOF, >= 4 KB)
// ============================================================================

function escapePdfString(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, '?');
}

export function createPdfBuffer(opts: PdfFixtureOptions = {}): Buffer {
  const pageCount = Math.max(2, opts.pageCount ?? 2);
  const title = opts.title ?? 'Municipal Field Inspection & Maintenance Dossier #WO-612';
  const minBytes = opts.minBytes ?? 4800;
  const baseParagraphs = opts.paragraphs ?? [
    'Clause 4.2: Work Order #WO-612 closed daytime LED driver replacement on Lamp #07 at East Alley Junction.',
    'Table 1: Pole #07 | Daytime Status: Closed | Night Illumination: 0.4 lux | Relay Cabinet R-04: Untested.',
    'Formula 1: E_min = Phi / Area = 0.4 lux < 2.0 lux municipal pedestrian safety threshold.',
    'Footnote 2: Lower dusk contactor block inside Wall Relay Cabinet R-04 showed intermittent chatter.',
  ];

  // Object numbering:
  // 1: Catalog
  // 2: Pages
  // 3: Font Helvetica
  // For page i in 0..pageCount-1:
  //   pageObjId = 4 + i * 2
  //   contentObjId = 5 + i * 2
  const maxObjId = 3 + pageCount * 2;
  const pageObjIds: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageObjIds.push(4 + i * 2);
  }

  const objects = new Map<number, Buffer>();
  objects.set(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'));
  objects.set(
    2,
    Buffer.from(
      `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`,
      'ascii',
    ),
  );
  objects.set(
    3,
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'ascii'),
  );

  const perPagePaddingLines = Math.max(
    18,
    Math.ceil((minBytes - 900) / (pageCount * 96)),
  );

  for (let p = 0; p < pageCount; p++) {
    const pageObjId = 4 + p * 2;
    const contentObjId = 5 + p * 2;

    const lines: string[] = [
      'BT',
      '/F1 13 Tf',
      '50 740 Td',
      `(${escapePdfString(`${title} — Page ${p + 1} of ${pageCount}`)}) Tj`,
      '/F1 10 Tf',
    ];

    for (let idx = 0; idx < baseParagraphs.length; idx++) {
      const text = baseParagraphs[(idx + p) % baseParagraphs.length];
      lines.push('0 -22 Td');
      lines.push(`(${escapePdfString(`[P${p + 1}.${idx + 1}] ${text}`)}) Tj`);
    }

    for (let pad = 0; pad < perPagePaddingLines; pad++) {
      lines.push(
        `% Fieldnotes deterministic layout calibration record page=${p + 1} row=${String(pad + 1).padStart(3, '0')} anchor=PP-Structure-v1`,
      );
    }
    lines.push('ET');

    const streamBody = Buffer.from(lines.join('\n') + '\n', 'ascii');
    const streamHeader = Buffer.from(
      `<< /Length ${streamBody.byteLength} >>\nstream\n`,
      'ascii',
    );
    const streamFooter = Buffer.from('endstream', 'ascii');

    objects.set(
      pageObjId,
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>`,
        'ascii',
      ),
    );
    objects.set(contentObjId, Buffer.concat([streamHeader, streamBody, streamFooter]));
  }

  const chunks: Buffer[] = [];
  let cursor = 0;
  const pushBuf = (buf: Buffer): void => {
    chunks.push(buf);
    cursor += buf.byteLength;
  };

  // Standard PDF 1.4 header + 4 high-bit bytes signalling binary PDF content
  pushBuf(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]));
  pushBuf(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const offsets: number[] = new Array(maxObjId + 1).fill(0);
  for (let id = 1; id <= maxObjId; id++) {
    offsets[id] = cursor;
    const body = objects.get(id)!;
    pushBuf(Buffer.from(`${id} 0 obj\n`, 'ascii'));
    pushBuf(body);
    pushBuf(Buffer.from('\nendobj\n', 'ascii'));
  }

  const xrefOffset = cursor;
  const xrefLines: string[] = [
    'xref\n',
    `0 ${maxObjId + 1}\n`,
    '0000000000 65535 f \n',
  ];
  for (let id = 1; id <= maxObjId; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }
  pushBuf(Buffer.from(xrefLines.join(''), 'ascii'));

  const trailer =
    `trailer\n<< /Size ${maxObjId + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;
  pushBuf(Buffer.from(trailer, 'ascii'));

  return Buffer.concat(chunks);
}

export function createPdfFixture(opts: PdfFixtureOptions = {}): MediaFixturePayload {
  const filename = opts.filename ?? 'East_Alley_Inspection_Report.pdf';
  const pageCount = Math.max(2, opts.pageCount ?? 2);
  const buffer = createPdfBuffer({ ...opts, pageCount });
  return wrapFixturePayload(filename, 'application/pdf', buffer, { pageCount });
}

// ============================================================================
// 2. RIFF/WAVE 16-Bit PCM Mono Audio Generator (Default 12s @ 24kHz = 576,044 B)
// ============================================================================

export function createWavBuffer(opts: WavFixtureOptions = {}): Buffer {
  const durationSec = opts.durationSec ?? 12;
  const sampleRate = opts.sampleRate ?? 24_000;
  const baseFreqHz = opts.baseFreqHz ?? 320;
  const channels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = numSamples * channels * bytesPerSample;
  const byteRate = sampleRate * channels * bytesPerSample;
  const blockAlign = channels * bytesPerSample;

  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // Subchunk1Size for PCM
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (Linear PCM)
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  const thirdSamples = Math.max(1, Math.floor(numSamples / 3));
  const twoPi = 2 * Math.PI;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let freq = baseFreqHz;
    if (i >= thirdSamples && i < thirdSamples * 2) {
      freq = baseFreqHz * 1.5; // 480 Hz middle segment
    } else if (i >= thirdSamples * 2) {
      freq = baseFreqHz * 2.0; // 640 Hz final segment
    }
    // Add subtle deterministic click transient at 5.0s, 7.0s, and 9.0s to simulate relay clicks
    const phaseInSec = t - Math.floor(t);
    const clickImpulse =
      t >= 5 && t <= 11 && phaseInSec < 0.012
        ? Math.sin(twoPi * 1800 * t) * 0.45
        : 0;
    const sampleFloat = Math.sin(twoPi * freq * t) * 0.38 + clickImpulse;
    const clamped = Math.max(-32767, Math.min(32767, Math.round(sampleFloat * 32767)));
    buf.writeInt16LE(clamped, 44 + i * 2);
  }

  return buf;
}

export function createWavFixture(opts: WavFixtureOptions = {}): MediaFixturePayload {
  const filename = opts.filename ?? 'Field_Relay_Patrol_12s.wav';
  const durationSec = opts.durationSec ?? 12;
  const buffer = createWavBuffer({ ...opts, durationSec });
  return wrapFixturePayload(filename, 'audio/wav', buffer, { durationSec });
}

// ============================================================================
// 3. IEEE 802.3 CRC32-Valid PNG Generator with Normalized 0..100 BBox Regions
// ============================================================================

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function computePngCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPngChunk(chunkType: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(chunkType, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  const crc = computePngCrc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

export function createPngBuffer(opts: PngFixtureOptions = {}): Buffer {
  const width = Math.max(16, opts.width ?? 320);
  const height = Math.max(16, opts.height ?? 200);
  const highlights: PngHighlightBox[] = opts.highlights ?? [
    { x: 18, y: 12, w: 30, h: 34, r: 245, g: 158, b: 11 },
    { x: 58, y: 46, w: 28, h: 36, r: 14, g: 165, b: 233 },
  ];

  const pixelBoxes = highlights.map((box) => {
    const x0 = Math.max(0, Math.min(width - 1, Math.round((box.x / 100) * width)));
    const y0 = Math.max(0, Math.min(height - 1, Math.round((box.y / 100) * height)));
    const x1 = Math.max(
      x0 + 1,
      Math.min(width, Math.round(((box.x + box.w) / 100) * width)),
    );
    const y1 = Math.max(
      y0 + 1,
      Math.min(height, Math.round(((box.y + box.h) / 100) * height)),
    );
    return {
      x0,
      y0,
      x1,
      y1,
      r: box.r ?? 245,
      g: box.g ?? 158,
      b: box.b ?? 11,
    };
  });

  const stride = 1 + width * 3;
  const rawScanlines = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    rawScanlines[rowOffset] = 0; // Filter type 0 (None)
    for (let x = 0; x < width; x++) {
      let r = 24 + Math.floor((x / width) * 38);
      let g = 32 + Math.floor((y / height) * 44);
      let b = 58 + ((x ^ y) & 0x0f);

      for (const rect of pixelBoxes) {
        if (x >= rect.x0 && x < rect.x1 && y >= rect.y0 && y < rect.y1) {
          const onBorder =
            x - rect.x0 < 3 ||
            rect.x1 - 1 - x < 3 ||
            y - rect.y0 < 3 ||
            rect.y1 - 1 - y < 3;
          if (onBorder) {
            r = rect.r;
            g = rect.g;
            b = rect.b;
          } else {
            r = Math.min(255, Math.round(r * 0.45 + rect.r * 0.55));
            g = Math.min(255, Math.round(g * 0.45 + rect.g * 0.55));
            b = Math.min(255, Math.round(b * 0.45 + rect.b * 0.55));
          }
        }
      }

      const pxOffset = rowOffset + 1 + x * 3;
      rawScanlines[pxOffset] = r;
      rawScanlines[pxOffset + 1] = g;
      rawScanlines[pxOffset + 2] = b;
    }
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB truecolor
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filter 0
  ihdr[12] = 0; // non-interlaced

  const compressedIdat = zlib.deflateSync(rawScanlines, { level: 6 });

  return Buffer.concat([
    signature,
    buildPngChunk('IHDR', ihdr),
    buildPngChunk('IDAT', compressedIdat),
    buildPngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function createPngFixture(opts: PngFixtureOptions = {}): MediaFixturePayload {
  const filename = opts.filename ?? 'Relay_Cabinet_Night_Evidence.png';
  const width = Math.max(16, opts.width ?? 320);
  const height = Math.max(16, opts.height ?? 200);
  const buffer = createPngBuffer({ ...opts, width, height });
  return wrapFixturePayload(filename, 'image/png', buffer, { width, height });
}

// ============================================================================
// 4. Pure-Buffer ISO BMFF H.264 Baseline I_PCM (mb_type = 25) MP4 Generator
//    Zero subprocesses; natively decoded & Range-seeked by Headless Chromium.
// ============================================================================

class H264BitWriter {
  private bytes: number[] = [];
  private currentByte = 0;
  private bitsFilled = 0;

  writeBit(bit: number): void {
    this.currentByte = (this.currentByte << 1) | (bit & 1);
    this.bitsFilled += 1;
    if (this.bitsFilled === 8) {
      this.bytes.push(this.currentByte);
      this.currentByte = 0;
      this.bitsFilled = 0;
    }
  }

  writeBits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.writeBit((value >>> i) & 1);
    }
  }

  writeUE(value: number): void {
    const codeNum = Math.max(0, Math.floor(value));
    if (codeNum === 0) {
      this.writeBit(1);
      return;
    }
    const x = codeNum + 1;
    const leadingZeroBits = Math.floor(Math.log2(x));
    for (let i = 0; i < leadingZeroBits; i++) {
      this.writeBit(0);
    }
    this.writeBits(x, leadingZeroBits + 1);
  }

  writeSE(value: number): void {
    const v = Math.trunc(value);
    const codeNum = v === 0 ? 0 : v > 0 ? 2 * v - 1 : -2 * v;
    this.writeUE(codeNum);
  }

  alignWithZeroBits(): void {
    while (this.bitsFilled !== 0) {
      this.writeBit(0);
    }
  }

  writeRawBytes(buf: Uint8Array): void {
    if (this.bitsFilled !== 0) {
      throw new Error('H264BitWriter.writeRawBytes requires byte alignment');
    }
    for (let i = 0; i < buf.length; i++) {
      this.bytes.push(buf[i]);
    }
  }

  writeRbspTrailingBits(): void {
    this.writeBit(1);
    this.alignWithZeroBits();
  }

  toBuffer(): Buffer {
    if (this.bitsFilled !== 0) {
      this.alignWithZeroBits();
    }
    return Buffer.from(this.bytes);
  }
}

/**
 * Converts a full NAL unit buffer [nalHeader, ...rbsp] into EBSP by inserting
 * emulation_prevention_three_byte (0x03) per ITU-T H.264 §7.4.1.
 */
function nalRbspToEbsp(nalHeader: number, rbsp: Buffer): Buffer {
  const out: number[] = [nalHeader & 0xff];
  let zeroCount = 0;
  for (let i = 0; i < rbsp.length; i++) {
    const b = rbsp[i];
    if (zeroCount === 2 && b <= 0x03) {
      out.push(0x03);
      zeroCount = 0;
    }
    out.push(b);
    if (b === 0x00) {
      zeroCount += 1;
    } else {
      zeroCount = 0;
    }
  }
  return Buffer.from(out);
}

function buildSpsNal(mbWidth: number, mbHeight: number): Buffer {
  const bw = new H264BitWriter();
  bw.writeBits(66, 8); // profile_idc = 66 (Baseline)
  bw.writeBits(0xc0, 8); // constraint_set0_flag=1, constraint_set1_flag=1
  bw.writeBits(30, 8); // level_idc = 30 (Level 3.0)
  bw.writeUE(0); // seq_parameter_set_id = 0
  bw.writeUE(4); // log2_max_frame_num_minus4 = 4 (8-bit frame_num)
  bw.writeUE(2); // pic_order_cnt_type = 2
  bw.writeUE(1); // max_num_ref_frames = 1
  bw.writeBit(0); // gaps_in_frame_num_value_allowed_flag = 0
  bw.writeUE(mbWidth - 1); // pic_width_in_mbs_minus1
  bw.writeUE(mbHeight - 1); // pic_height_in_map_units_minus1
  bw.writeBit(1); // frame_mbs_only_flag = 1
  bw.writeBit(1); // direct_8x8_inference_flag = 1 (required for Level >= 3.0)
  bw.writeBit(0); // frame_cropping_flag = 0
  bw.writeBit(0); // vui_parameters_present_flag = 0
  bw.writeRbspTrailingBits();
  return nalRbspToEbsp(0x67, bw.toBuffer()); // nal_ref_idc=3, nal_unit_type=7 (SPS)
}

function buildPpsNal(): Buffer {
  const bw = new H264BitWriter();
  bw.writeUE(0); // pic_parameter_set_id = 0
  bw.writeUE(0); // seq_parameter_set_id = 0
  bw.writeBit(0); // entropy_coding_mode_flag = 0 (CAVLC)
  bw.writeBit(0); // bottom_field_pic_order_in_frame_present_flag = 0
  bw.writeUE(0); // num_slice_groups_minus1 = 0
  bw.writeUE(0); // num_ref_idx_l0_default_active_minus1 = 0
  bw.writeUE(0); // num_ref_idx_l1_default_active_minus1 = 0
  bw.writeBit(0); // weighted_pred_flag = 0
  bw.writeBits(0, 2); // weighted_bipred_idc = 0
  bw.writeSE(0); // pic_init_qp_minus26 = 0
  bw.writeSE(0); // pic_init_qs_minus26 = 0
  bw.writeSE(0); // chroma_qp_index_offset = 0
  bw.writeBit(1); // deblocking_filter_control_present_flag = 1
  bw.writeBit(0); // constrained_intra_pred_flag = 0
  bw.writeBit(0); // redundant_pic_cnt_present_flag = 0
  bw.writeRbspTrailingBits();
  return nalRbspToEbsp(0x68, bw.toBuffer()); // nal_ref_idc=3, nal_unit_type=8 (PPS)
}

function buildIdrIpcmNal(
  frameIdx: number,
  totalFrames: number,
  mbWidth: number,
  mbHeight: number,
): Buffer {
  const bw = new H264BitWriter();
  bw.writeUE(0); // first_mb_in_slice = 0
  bw.writeUE(7); // slice_type = 7 (all-I slice)
  bw.writeUE(0); // pic_parameter_set_id = 0
  bw.writeBits(0, 8); // frame_num = 0 (mandatory for IDR pictures)
  bw.writeUE(frameIdx); // idr_pic_id (distinct for adjacent IDRs)
  // dec_ref_pic_marking() for IDR:
  bw.writeBit(0); // no_output_of_prior_pics_flag = 0
  bw.writeBit(0); // long_term_reference_flag = 0
  bw.writeSE(0); // slice_qp_delta = 0
  bw.writeUE(1); // disable_deblocking_filter_idc = 1 (loop filter disabled)

  // Distinct studio-swing [40..200] YCbCr palette per temporal segment
  const progress = frameIdx / Math.max(1, totalFrames);
  let baseY = 92;
  let baseCb = 176;
  let baseCr = 84;
  if (progress >= 0.33 && progress < 0.66) {
    // Middle segment: bright warm amber
    baseY = 162;
    baseCb = 68;
    baseCr = 178;
  } else if (progress >= 0.66) {
    // Final segment: vivid crimson-magenta
    baseY = 128;
    baseCb = 154;
    baseCr = 196;
  }

  const mbPcm = new Uint8Array(384); // 256 Y + 64 Cb + 64 Cr
  for (let my = 0; my < mbHeight; my++) {
    for (let mx = 0; mx < mbWidth; mx++) {
      // Write mb_type = 25 (I_PCM) + alignment zero bits
      bw.writeUE(25);
      bw.alignWithZeroBits();

      const spatialShift = ((mx * 7 + my * 11 + frameIdx * 3) % 24) - 12;
      const yVal = Math.max(40, Math.min(200, baseY + spatialShift));
      const cbVal = Math.max(40, Math.min(200, baseCb));
      const crVal = Math.max(40, Math.min(200, baseCr));

      mbPcm.fill(yVal, 0, 256);
      mbPcm.fill(cbVal, 256, 320);
      mbPcm.fill(crVal, 320, 384);
      bw.writeRawBytes(mbPcm);
    }
  }

  bw.writeRbspTrailingBits();
  return nalRbspToEbsp(0x65, bw.toBuffer()); // nal_ref_idc=3, nal_unit_type=5 (IDR)
}

function mp4Box(type: string, ...payloads: Buffer[]): Buffer {
  let totalPayload = 0;
  for (const p of payloads) {
    totalPayload += p.byteLength;
  }
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + totalPayload, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, ...payloads]);
}

function mp4FullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: Buffer[]
): Buffer {
  const vf = Buffer.alloc(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return mp4Box(type, vf, ...payloads);
}

const UNITY_MATRIX_BYTES: Buffer = (() => {
  const b = Buffer.alloc(36);
  b.writeUInt32BE(0x00010000, 0);
  b.writeUInt32BE(0x00010000, 16);
  b.writeUInt32BE(0x40000000, 32);
  return b;
})();

function buildMoovBox(params: {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  spsNal: Buffer;
  ppsNal: Buffer;
  sampleSizes: number[];
  chunkOffsets: number[];
}): Buffer {
  const {
    width,
    height,
    fps,
    durationSec,
    spsNal,
    ppsNal,
    sampleSizes,
    chunkOffsets,
  } = params;
  const frameCount = sampleSizes.length;
  const movieTimescale = 1000;
  const movieDuration = Math.round(durationSec * movieTimescale);
  const mediaTimescale = fps * 1000;
  const mediaDuration = frameCount * 1000;

  // mvhd
  const mvhdBody = Buffer.alloc(96);
  mvhdBody.writeUInt32BE(0, 0); // creation_time
  mvhdBody.writeUInt32BE(0, 4); // modification_time
  mvhdBody.writeUInt32BE(movieTimescale, 8);
  mvhdBody.writeUInt32BE(movieDuration, 12);
  mvhdBody.writeUInt32BE(0x00010000, 16); // rate 1.0
  mvhdBody.writeUInt16BE(0x0100, 20); // volume 1.0
  UNITY_MATRIX_BYTES.copy(mvhdBody, 32);
  mvhdBody.writeUInt32BE(2, 92); // next_track_ID = 2
  const mvhd = mp4FullBox('mvhd', 0, 0, mvhdBody);

  // tkhd (flags = 0x000003: track_enabled | track_in_movie)
  const tkhdBody = Buffer.alloc(80);
  tkhdBody.writeUInt32BE(1, 8); // track_ID = 1
  tkhdBody.writeUInt32BE(movieDuration, 16);
  UNITY_MATRIX_BYTES.copy(tkhdBody, 36);
  tkhdBody.writeUInt32BE(width * 65536, 72);
  tkhdBody.writeUInt32BE(height * 65536, 76);
  const tkhd = mp4FullBox('tkhd', 0, 0x000003, tkhdBody);

  // mdhd
  const mdhdBody = Buffer.alloc(20);
  mdhdBody.writeUInt32BE(mediaTimescale, 8);
  mdhdBody.writeUInt32BE(mediaDuration, 12);
  mdhdBody.writeUInt16BE(0x55c4, 16); // 'und'
  const mdhd = mp4FullBox('mdhd', 0, 0, mdhdBody);

  // hdlr ('vide')
  const hdlrBody = Buffer.alloc(21 + 13);
  hdlrBody.write('vide', 4, 4, 'ascii');
  hdlrBody.write('VideoHandler\0', 20, 13, 'ascii');
  const hdlr = mp4FullBox('hdlr', 0, 0, hdlrBody);

  // vmhd
  const vmhd = mp4FullBox('vmhd', 0, 0x000001, Buffer.alloc(8));

  // dinf -> dref -> url
  const urlBox = mp4FullBox('url ', 0, 0x000001);
  const drefCount = Buffer.alloc(4);
  drefCount.writeUInt32BE(1, 0);
  const dref = mp4FullBox('dref', 0, 0, drefCount, urlBox);
  const dinf = mp4Box('dinf', dref);

  // avcC -> avc1 -> stsd
  const avcCPayload = Buffer.alloc(11 + spsNal.length + ppsNal.length);
  avcCPayload[0] = 1; // configurationVersion
  avcCPayload[1] = spsNal[1]; // AVCProfileIndication (66)
  avcCPayload[2] = spsNal[2]; // profile_compatibility (0xC0)
  avcCPayload[3] = spsNal[3]; // AVCLevelIndication (30)
  avcCPayload[4] = 0xff; // lengthSizeMinusOne = 3 (4-byte NAL lengths)
  avcCPayload[5] = 0xe1; // numOfSequenceParameterSets = 1
  avcCPayload.writeUInt16BE(spsNal.length, 6);
  spsNal.copy(avcCPayload, 8);
  const ppsStart = 8 + spsNal.length;
  avcCPayload[ppsStart] = 1; // numOfPictureParameterSets = 1
  avcCPayload.writeUInt16BE(ppsNal.length, ppsStart + 1);
  ppsNal.copy(avcCPayload, ppsStart + 3);
  const avcC = mp4Box('avcC', avcCPayload);

  const avc1Header = Buffer.alloc(78);
  avc1Header.writeUInt16BE(1, 6); // data_reference_index = 1
  avc1Header.writeUInt16BE(width, 24);
  avc1Header.writeUInt16BE(height, 26);
  avc1Header.writeUInt32BE(0x00480000, 28); // horizresolution 72 dpi
  avc1Header.writeUInt32BE(0x00480000, 32); // vertresolution 72 dpi
  avc1Header.writeUInt16BE(1, 40); // frame_count = 1
  avc1Header.writeUInt16BE(0x0018, 74); // depth = 24
  avc1Header.writeInt16BE(-1, 76); // pre_defined = -1
  const avc1 = mp4Box('avc1', avc1Header, avcC);

  const stsdCount = Buffer.alloc(4);
  stsdCount.writeUInt32BE(1, 0);
  const stsd = mp4FullBox('stsd', 0, 0, stsdCount, avc1);

  // stts (all frames have delta = 1000 in timescale = fps * 1000)
  const sttsBody = Buffer.alloc(12);
  sttsBody.writeUInt32BE(1, 0);
  sttsBody.writeUInt32BE(frameCount, 4);
  sttsBody.writeUInt32BE(1000, 8);
  const stts = mp4FullBox('stts', 0, 0, sttsBody);

  // stss (every frame is an IDR sync keyframe for instant seeking)
  const stssBody = Buffer.alloc(4 + frameCount * 4);
  stssBody.writeUInt32BE(frameCount, 0);
  for (let i = 0; i < frameCount; i++) {
    stssBody.writeUInt32BE(i + 1, 4 + i * 4);
  }
  const stss = mp4FullBox('stss', 0, 0, stssBody);

  // stsc (1 sample per chunk so every frame has an explicit byte offset in stco)
  const stscBody = Buffer.alloc(16);
  stscBody.writeUInt32BE(1, 0); // entry_count = 1
  stscBody.writeUInt32BE(1, 4); // first_chunk = 1
  stscBody.writeUInt32BE(1, 8); // samples_per_chunk = 1
  stscBody.writeUInt32BE(1, 12); // sample_description_index = 1
  const stsc = mp4FullBox('stsc', 0, 0, stscBody);

  // stsz
  const stszBody = Buffer.alloc(8 + frameCount * 4);
  stszBody.writeUInt32BE(0, 0); // variable sample_size = 0
  stszBody.writeUInt32BE(frameCount, 4);
  for (let i = 0; i < frameCount; i++) {
    stszBody.writeUInt32BE(sampleSizes[i], 8 + i * 4);
  }
  const stsz = mp4FullBox('stsz', 0, 0, stszBody);

  // stco
  const stcoBody = Buffer.alloc(4 + chunkOffsets.length * 4);
  stcoBody.writeUInt32BE(chunkOffsets.length, 0);
  for (let i = 0; i < chunkOffsets.length; i++) {
    stcoBody.writeUInt32BE(chunkOffsets[i], 4 + i * 4);
  }
  const stco = mp4FullBox('stco', 0, 0, stcoBody);

  const stbl = mp4Box('stbl', stsd, stts, stss, stsc, stsz, stco);
  const minf = mp4Box('minf', vmhd, dinf, stbl);
  const mdia = mp4Box('mdia', mdhd, hdlr, minf);
  const trak = mp4Box('trak', tkhd, mdia);
  return mp4Box('moov', mvhd, trak);
}

export function createMp4Buffer(opts: Mp4FixtureOptions = {}): Buffer {
  const mbWidth = Math.max(1, Math.round((opts.width ?? 160) / 16));
  const mbHeight = Math.max(1, Math.round((opts.height ?? 96) / 16));
  const width = mbWidth * 16;
  const height = mbHeight * 16;
  const fps = Math.max(1, Math.round(opts.fps ?? 2));
  const durationSec = Math.max(1, Math.round(opts.durationSec ?? 12));
  const frameCount = fps * durationSec;

  const spsNal = buildSpsNal(mbWidth, mbHeight);
  const ppsNal = buildPpsNal();

  const samples: Buffer[] = [];
  const sampleSizes: number[] = [];

  for (let i = 0; i < frameCount; i++) {
    const idrNal = buildIdrIpcmNal(i, frameCount, mbWidth, mbHeight);
    const lenPrefix = Buffer.alloc(4);
    lenPrefix.writeUInt32BE(idrNal.byteLength, 0);
    const sampleBuf = Buffer.concat([lenPrefix, idrNal]);
    samples.push(sampleBuf);
    sampleSizes.push(sampleBuf.byteLength);
  }

  const ftypBody = Buffer.alloc(24);
  ftypBody.write('isom', 0, 4, 'ascii');
  ftypBody.writeUInt32BE(0x00000200, 4);
  ftypBody.write('isom', 8, 4, 'ascii');
  ftypBody.write('iso2', 12, 4, 'ascii');
  ftypBody.write('avc1', 16, 4, 'ascii');
  ftypBody.write('mp41', 20, 4, 'ascii');
  const ftyp = mp4Box('ftyp', ftypBody);

  const zeroOffsets = new Array<number>(frameCount).fill(0);
  const provisionalMoov = buildMoovBox({
    width,
    height,
    fps,
    durationSec,
    spsNal,
    ppsNal,
    sampleSizes,
    chunkOffsets: zeroOffsets,
  });

  // mdat payload starts right after ftyp + moov + 8-byte mdat box header
  const mdatPayloadStart = ftyp.byteLength + provisionalMoov.byteLength + 8;
  const exactOffsets: number[] = [];
  let runningOffset = mdatPayloadStart;
  for (let i = 0; i < frameCount; i++) {
    exactOffsets.push(runningOffset);
    runningOffset += sampleSizes[i];
  }

  const finalMoov = buildMoovBox({
    width,
    height,
    fps,
    durationSec,
    spsNal,
    ppsNal,
    sampleSizes,
    chunkOffsets: exactOffsets,
  });
  const mdat = mp4Box('mdat', ...samples);

  return Buffer.concat([ftyp, finalMoov, mdat]);
}

export function createMp4Fixture(opts: Mp4FixtureOptions = {}): MediaFixturePayload {
  const mbWidth = Math.max(1, Math.round((opts.width ?? 160) / 16));
  const mbHeight = Math.max(1, Math.round((opts.height ?? 96) / 16));
  const width = mbWidth * 16;
  const height = mbHeight * 16;
  const durationSec = Math.max(1, Math.round(opts.durationSec ?? 12));
  const filename = opts.filename ?? 'East_Alley_Night_Walkthrough_12s.mp4';
  const buffer = createMp4Buffer({ ...opts, width, height, durationSec });
  return wrapFixturePayload(filename, 'video/mp4', buffer, {
    width,
    height,
    durationSec,
  });
}

// ============================================================================
// 5. Boundary, Zero-Byte & Corrupted Negative Test Fixtures
// ============================================================================

export function createZeroByteFixture(
  filename = 'Empty_Upload_0B.pdf',
  mimeType = 'application/pdf',
): MediaFixturePayload {
  return wrapFixturePayload(filename, mimeType, Buffer.alloc(0));
}

export function createCorruptedFixture(
  kind: 'pdf' | 'wav' | 'png' | 'mp4' | 'exe' = 'pdf',
): MediaFixturePayload {
  switch (kind) {
    case 'pdf':
      return wrapFixturePayload(
        'Corrupted_Truncated.pdf',
        'application/pdf',
        Buffer.from('%PDF-1.4\n%corrupted-truncated-without-xref-or-eof', 'ascii'),
      );
    case 'wav':
      return wrapFixturePayload(
        'Corrupted_Header.wav',
        'audio/wav',
        Buffer.from('RIFF\x08\x00\x00\x00NOPE_NOT_WAVE_PCM', 'binary'),
      );
    case 'png':
      return wrapFixturePayload(
        'Corrupted_BadCrc.png',
        'image/png',
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]),
      );
    case 'mp4':
      return wrapFixturePayload(
        'Corrupted_Atom.mp4',
        'video/mp4',
        Buffer.from([0x00, 0x00, 0x00, 0xff, 0x66, 0x74, 0x79, 0x70, 0x00, 0x01]),
      );
    case 'exe':
      return wrapFixturePayload(
        'Unsupported_Binary_Payload.exe',
        'application/x-msdownload',
        Buffer.from('MZ\x90\x00\x03\x00\x00\x00unsupported-executable-payload', 'binary'),
      );
  }
}
