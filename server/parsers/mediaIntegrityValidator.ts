import { crc32, inflateSync } from 'node:zlib';

export type MediaValidationResult =
  | { ok: true; detectedMime?: string }
  | { ok: false; reason: string };

const fail = (reason: string): MediaValidationResult => ({ ok: false, reason });
const okMime = (detectedMime?: string): MediaValidationResult =>
  detectedMime ? { ok: true, detectedMime } : { ok: true };
const ascii = (buf: Buffer, start: number, len: number) =>
  buf.subarray(start, start + len).toString('ascii');
const readU24LE = (buf: Buffer, off: number) =>
  buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16);
const readU24BE = (buf: Buffer, off: number) =>
  (buf[off]! << 16) | (buf[off + 1]! << 8) | buf[off + 2]!;
const readU64BE = (buf: Buffer, off: number) =>
  buf.readUInt32BE(off) * 4294967296 + buf.readUInt32BE(off + 4);
const isSafeSpan = (start: number, bytes: number, limit: number) =>
  Number.isSafeInteger(bytes) && Number.isSafeInteger(start) && Number.isSafeInteger(start + bytes) && start >= 0 && start + bytes <= limit;
const skipFf = (buf: Buffer, pos: number) => {
  while (pos < buf.byteLength && buf[pos] === 0xff) pos += 1;
  return pos;
};
const isDigit = (b: number) => b >= 0x30 && b <= 0x39;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const PNG_LEGAL_BIT_DEPTHS: Record<number, ReadonlyArray<number>> = {
  0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
};
const PNG_SAMPLES_PER_PIXEL: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

function isAsciiAlpha4(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const c = buf[offset + i]!;
    if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a))) return false;
  }
  return true;
}

export function validatePngBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return fail('The PNG file header is missing or truncated.');
  }
  let offset = 8, chunkIndex = 0, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let hasIhdr = false, hasPlte = false, seenIdat = false, idatClosed = false, foundIend = false, totalIdatBytes = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buf.byteLength) {
    const chunkLength = buf.readUInt32BE(offset);
    if (chunkLength > 0x7fffffff) return fail('The PNG chunk length is invalid.');
    if (!isAsciiAlpha4(buf, offset + 4)) return fail('The PNG chunk type is invalid.');
    const chunkType = ascii(buf, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const nextOffset = dataEnd + 4;
    if (nextOffset > buf.byteLength) return fail('The PNG file is truncated inside a chunk.');
    if ((crc32(buf.subarray(offset + 4, dataEnd)) >>> 0) !== buf.readUInt32BE(dataEnd)) {
      return fail('The PNG file failed CRC32 integrity verification.');
    }

    if (chunkIndex === 0) {
      if (chunkType !== 'IHDR' || chunkLength !== 13) return fail('The PNG file is missing a valid IHDR header chunk.');
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!, filterMethod = buf[dataStart + 11]!;
      interlace = buf[dataStart + 12]!;
      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) return fail('The PNG image dimensions are invalid.');
      if (!PNG_LEGAL_BIT_DEPTHS[colorType]?.includes(bitDepth)) return fail('The PNG color type and bit depth combination is invalid.');
      if (compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
        return fail('The PNG compression, filter, or interlace method is invalid.');
      }
      hasIhdr = true;
    } else if (chunkType === 'IHDR') {
      return fail('The PNG file contains a duplicate IHDR chunk.');
    } else if (chunkType === 'PLTE') {
      if (seenIdat) return fail('The PNG PLTE palette appears after IDAT image data.');
      if (colorType === 0 || colorType === 4) return fail('Grayscale PNG files must not contain a PLTE palette.');
      if (chunkLength === 0 || chunkLength % 3 !== 0 || chunkLength > 768) return fail('The PNG PLTE palette chunk size is invalid.');
      hasPlte = true;
    } else if (chunkType === 'IDAT') {
      if (idatClosed) return fail('The PNG IDAT chunks are non-contiguous.');
      if (colorType === 3 && !hasPlte) return fail('Indexed-color PNG file is missing a PLTE palette before IDAT.');
      seenIdat = true;
      if (chunkLength > 0) {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
        totalIdatBytes += chunkLength;
      }
    } else {
      if (seenIdat) idatClosed = true;
      if (chunkType === 'IEND') {
        if (chunkLength !== 0) return fail('The PNG IEND trailer must be empty.');
        foundIend = true;
        break;
      }
    }
    offset = nextOffset;
    chunkIndex += 1;
  }

  if (!hasIhdr || !foundIend || totalIdatBytes === 0) return fail('The PNG file is incomplete or missing required IHDR/IDAT/IEND chunks.');
  if (colorType === 3 && !hasPlte) return fail('Indexed-color PNG file is missing a required PLTE chunk.');

  const spp = PNG_SAMPLES_PER_PIXEL[colorType]!;
  const filterOffsets: number[] = [];
  let expectedBytes = 0;
  const passes = interlace === 0 ? [[0, 0, 1, 1] as const] : ADAM7_PASSES;
  for (const [x0, y0, dx, dy] of passes) {
    if (width <= x0 || height <= y0) continue;
    const passW = Math.ceil((width - x0) / dx);
    const passH = Math.ceil((height - y0) / dy);
    const rowBytes = 1 + Math.ceil((passW * spp * bitDepth) / 8);
    const passBytes = passH * rowBytes;
    if (!Number.isSafeInteger(expectedBytes + passBytes) || expectedBytes + passBytes > MAX_PNG_UNCOMPRESSED_BYTES) {
      return fail('The PNG image dimensions exceed supported decoder bounds.');
    }
    for (let y = 0; y < passH; y += 1) filterOffsets.push(expectedBytes + y * rowBytes);
    expectedBytes += passBytes;
  }

  let inflated: Buffer;
  try {
    const idatAll = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks, totalIdatBytes);
    inflated = inflateSync(idatAll, { maxOutputLength: expectedBytes + 1 });
  } catch {
    return fail('The PNG compressed image data stream is corrupted.');
  }
  if (inflated.byteLength !== expectedBytes) return fail('The PNG pixel stream length does not match its declared IHDR dimensions.');
  for (const off of filterOffsets) {
    if (inflated[off]! > 4) return fail('The PNG scanline filter type is invalid.');
  }
  return okMime('image/png');
}

interface JpegHuffmanTable { minCode: Int32Array; maxCode: Int32Array; valPtr: Int32Array; symbols: Uint8Array }
interface JpegFrameComponent { id: number; h: number; v: number; qTableId: number }
interface JpegFrameInfo { sofMarker: number; precision: number; width: number; height: number; components: JpegFrameComponent[]; maxH: number; maxV: number }

class JpegBitReader {
  public pos: number;
  private bitBuf = 0;
  private bitCount = 0;
  private stopped = false;

  constructor(private readonly buf: Buffer, startPos: number) {
    this.pos = startPos;
  }
  discardPaddingBits() {
    this.bitCount = 0;
    this.bitBuf = 0;
  }
  readBit(): number {
    if (this.bitCount === 0 && !this.fillByte()) return -1;
    this.bitCount -= 1;
    return (this.bitBuf >> this.bitCount) & 1;
  }
  readBits(count: number): number {
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const bit = this.readBit();
      if (bit < 0) return -1;
      val = (val << 1) | bit;
    }
    return val;
  }
  private stop(): false {
    this.stopped = true;
    return false;
  }
  private fillByte(): boolean {
    if (this.stopped) return false;
    if (this.pos >= this.buf.byteLength) return this.stop();
    const byte = this.buf[this.pos++]!;
    if (byte === 0xff) {
      const nextFf = skipFf(this.buf, this.pos);
      const extraFf = nextFf - this.pos;
      this.pos = nextFf;
      if (this.pos >= this.buf.byteLength) return this.stop();
      const next = this.buf[this.pos++]!;
      if (next === 0x00 && extraFf === 0) {
        this.bitBuf = 0xff;
        this.bitCount = 8;
        return true;
      }
      return this.stop();
    }
    this.bitBuf = byte;
    this.bitCount = 8;
    return true;
  }
}

function decodeJpegHuffmanSymbol(reader: JpegBitReader, table: JpegHuffmanTable): number {
  let code = 0;
  for (let bitLen = 1; bitLen <= 16; bitLen += 1) {
    const bit = reader.readBit();
    if (bit < 0) return -1;
    code = (code << 1) | bit;
    const min = table.minCode[bitLen]!, max = table.maxCode[bitLen]!;
    if (max >= 0 && code >= min && code <= max) {
      const idx = table.valPtr[bitLen]! + (code - min);
      return idx >= 0 && idx < table.symbols.length ? table.symbols[idx]! : -1;
    }
  }
  return -1;
}

function decodeBaselineJpegBlock(reader: JpegBitReader, dcTable: JpegHuffmanTable, acTable: JpegHuffmanTable): boolean {
  const dcSize = decodeJpegHuffmanSymbol(reader, dcTable);
  if (dcSize < 0 || dcSize > 11) return false;
  if (dcSize > 0 && reader.readBits(dcSize) < 0) return false;
  let k = 1;
  while (k < 64) {
    const rs = decodeJpegHuffmanSymbol(reader, acTable);
    if (rs < 0) return false;
    const run = (rs >> 4) & 0x0f, size = rs & 0x0f;
    if (size === 0) {
      if (run === 0) break;
      if (run !== 15 || k + 16 > 64) return false;
      k += 16;
      continue;
    }
    if (size > 10 || k + run >= 64 || reader.readBits(size) < 0) return false;
    k += run + 1;
  }
  return true;
}

export function validateJpegBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return fail('The JPEG file is missing a valid SOI header.');
  const dqtTables = new Set<number>();
  const dhtTables = new Map<string, JpegHuffmanTable>();
  let frame: JpegFrameInfo | null = null;
  let restartInterval = 0, scanCount = 0, foundEoi = false, pos = 2;

  while (pos < buf.byteLength) {
    if (buf[pos] !== 0xff) return fail('The JPEG marker framing is malformed.');
    pos = skipFf(buf, pos);
    if (pos >= buf.byteLength) return fail('The JPEG file is truncated at a marker boundary.');
    const marker = buf[pos++]!;
    if (marker === 0x00 || marker === 0xd8) return fail('The JPEG stream contains an unexpected marker.');
    if (marker === 0xd9) {
      foundEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > buf.byteLength) return fail('The JPEG marker segment header is truncated.');
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.byteLength) return fail('The JPEG marker segment length is out of bounds.');
    const payload = buf.subarray(pos + 2, pos + segLen);
    pos += segLen;

    if (marker === 0xdb) {
      if (payload.byteLength === 0) return fail('The JPEG DQT quantization segment is empty.');
      for (let p = 0; p < payload.byteLength;) {
        const pqTq = payload[p++]!, pq = (pqTq >> 4) & 0x0f, tq = pqTq & 0x0f;
        const tableBytes = pq === 0 ? 64 : 128;
        if ((pq !== 0 && pq !== 1) || tq > 3 || p + tableBytes > payload.byteLength) {
          return fail('The JPEG DQT quantization table is invalid or truncated.');
        }
        dqtTables.add(tq);
        p += tableBytes;
      }
    } else if (marker === 0xc4) {
      if (payload.byteLength === 0) return fail('The JPEG DHT Huffman segment is empty.');
      for (let p = 0; p < payload.byteLength;) {
        if (p + 17 > payload.byteLength) return fail('The JPEG DHT Huffman table header is truncated.');
        const tcTh = payload[p++]!, tc = (tcTh >> 4) & 0x0f, th = tcTh & 0x0f;
        if ((tc !== 0 && tc !== 1) || th > 3) return fail('The JPEG DHT Huffman table class or slot is invalid.');
        let totalSymbols = 0, kraftSum = 0;
        const counts = new Uint8Array(16);
        for (let i = 0; i < 16; i += 1) {
          const c = payload[p + i]!;
          counts[i] = c;
          totalSymbols += c;
          kraftSum += c * (1 << (15 - i));
        }
        p += 16;
        if (totalSymbols > 256 || kraftSum > 65536 || p + totalSymbols > payload.byteLength) {
          return fail('The JPEG DHT Huffman code lengths violate Kraft bounds or are truncated.');
        }
        const symbols = new Uint8Array(payload.subarray(p, p + totalSymbols));
        p += totalSymbols;
        const minCode = new Int32Array(17).fill(-1), maxCode = new Int32Array(17).fill(-1), valPtr = new Int32Array(17);
        for (let bitLen = 1, code = 0, symIdx = 0; bitLen <= 16; bitLen += 1) {
          const c = counts[bitLen - 1]!;
          if (c > 0) {
            minCode[bitLen] = code;
            maxCode[bitLen] = code + c - 1;
            valPtr[bitLen] = symIdx;
            symIdx += c;
          }
          code = (code + c) << 1;
        }
        dhtTables.set(`${tc}:${th}`, { minCode, maxCode, valPtr, symbols });
      }
    } else if (marker === 0xdd) {
      if (segLen !== 4) return fail('The JPEG DRI restart interval segment has an invalid length.');
      restartInterval = payload.readUInt16BE(0);
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame !== null || payload.byteLength < 6) return fail('The JPEG SOF frame header is duplicate or truncated.');
      const precision = payload[0]!, height = payload.readUInt16BE(1), width = payload.readUInt16BE(3), numComp = payload[5]!;
      if (marker === 0xc0 ? precision !== 8 : precision !== 8 && precision !== 12) return fail('The JPEG SOF sample precision is unsupported.');
      if (width === 0 || height === 0 || (numComp !== 1 && numComp !== 3 && numComp !== 4) || payload.byteLength !== 6 + numComp * 3) {
        return fail('The JPEG SOF frame parameters are invalid.');
      }
      const seen = new Set<number>();
      const components: JpegFrameComponent[] = [];
      let maxH = 1, maxV = 1;
      for (let i = 0; i < numComp; i += 1) {
        const id = payload[6 + i * 3]!, hv = payload[7 + i * 3]!, h = (hv >> 4) & 0x0f, v = hv & 0x0f, qTableId = payload[8 + i * 3]!;
        if (seen.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || qTableId > 3) return fail('The JPEG SOF component parameters are invalid.');
        seen.add(id);
        maxH = Math.max(maxH, h);
        maxV = Math.max(maxV, v);
        components.push({ id, h, v, qTableId });
      }
      frame = { sofMarker: marker, precision, width, height, components, maxH, maxV };
    } else if (marker === 0xc3 || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return fail('The JPEG coding mode is unsupported or invalid.');
    } else if (marker === 0xda) {
      if (!frame || dqtTables.size === 0 || payload.byteLength < 1) return fail('The JPEG SOS scan appeared before valid tables.');
      const ns = payload[0]!;
      if (ns < 1 || ns > frame.components.length || payload.byteLength !== 1 + ns * 2 + 3) return fail('The JPEG SOS scan component specification is invalid.');
      const seen = new Set<number>();
      const scanComponents: Array<{ comp: JpegFrameComponent; td: number; ta: number }> = [];
      for (let i = 0; i < ns; i += 1) {
        const cs = payload[1 + i * 2]!, tdTa = payload[2 + i * 2]!, td = (tdTa >> 4) & 0x0f, ta = tdTa & 0x0f;
        const comp = frame.components.find((c) => c.id === cs);
        if (!comp || seen.has(cs) || td > 3 || ta > 3 || !dqtTables.has(comp.qTableId)) {
          return fail('The JPEG SOS scan references missing components or quantization tables.');
        }
        seen.add(cs);
        scanComponents.push({ comp, td, ta });
      }
      const ss = payload[1 + ns * 2]!, se = payload[2 + ns * 2]!, ahAl = payload[3 + ns * 2]!, ah = (ahAl >> 4) & 0x0f, al = ahAl & 0x0f;
      if (frame.sofMarker === 0xc0 || frame.sofMarker === 0xc1) {
        const mode = frame.sofMarker === 0xc0 ? 'baseline' : 'extended';
        if (ss !== 0 || se !== 63 || ah !== 0 || al !== 0) return fail(`The ${mode} JPEG SOS spectral selection parameters are invalid.`);
        if (scanComponents.some((sc) => !dhtTables.has(`0:${sc.td}`) || !dhtTables.has(`1:${sc.ta}`))) {
          return fail(`The ${mode} JPEG SOS scan references missing Huffman tables.`);
        }
      }
      if (frame.sofMarker === 0xc0) {
        const totalMcus = ns === 1
          ? Math.ceil(Math.ceil((frame.width * scanComponents[0]!.comp.h) / frame.maxH) / 8) *
            Math.ceil(Math.ceil((frame.height * scanComponents[0]!.comp.v) / frame.maxV) / 8)
          : Math.ceil(frame.width / (frame.maxH * 8)) * Math.ceil(frame.height / (frame.maxV * 8));
        const reader = new JpegBitReader(buf, pos);
        let rstCount = 0;
        for (let mcuIdx = 0; mcuIdx < totalMcus; mcuIdx += 1) {
          for (const sc of scanComponents) {
            const dc = dhtTables.get(`0:${sc.td}`)!, ac = dhtTables.get(`1:${sc.ta}`)!;
            const blockCount = ns === 1 ? 1 : sc.comp.h * sc.comp.v;
            for (let b = 0; b < blockCount; b += 1) {
              if (!decodeBaselineJpegBlock(reader, dc, ac)) return fail('The baseline JPEG Huffman entropy bitstream is corrupted or truncated.');
            }
          }
          if (restartInterval > 0 && mcuIdx + 1 < totalMcus && (mcuIdx + 1) % restartInterval === 0) {
            reader.discardPaddingBits();
            if (reader.pos >= buf.byteLength || buf[reader.pos] !== 0xff) return fail('The JPEG entropy stream is missing an expected restart marker.');
            const p = skipFf(buf, reader.pos);
            if (p >= buf.byteLength || buf[p] !== 0xd0 + (rstCount & 7)) return fail('The JPEG restart marker sequence is invalid or misaligned.');
            reader.pos = p + 1;
            rstCount += 1;
          }
        }
        reader.discardPaddingBits();
        if (reader.pos >= buf.byteLength || buf[reader.pos] !== 0xff) return fail('The baseline JPEG entropy scan did not terminate cleanly at a marker.');
        const checkPos = skipFf(buf, reader.pos);
        if (checkPos >= buf.byteLength || buf[checkPos] === 0x00) return fail('The baseline JPEG entropy scan ended with trailing non-marker bytes.');
        pos = reader.pos;
      } else {
        if (frame.sofMarker === 0xc2) {
          if (ss > se || se > 63 || ah > 13 || al > 13) return fail('The progressive JPEG SOS spectral selection parameters are invalid.');
          if (ss === 0) {
            if (se !== 0) return fail('The progressive JPEG DC scan must specify Se=0.');
            if (ah === 0 && scanComponents.some((sc) => !dhtTables.has(`0:${sc.td}`))) {
              return fail('The progressive JPEG DC scan references a missing Huffman table.');
            }
          } else if (ns !== 1 || !dhtTables.has(`1:${scanComponents[0]!.ta}`)) {
            return fail('The progressive JPEG AC scan specification or Huffman table is invalid.');
          }
        }
        const scanStart = pos;
        let foundNext = false;
        while (pos < buf.byteLength) {
          if (buf[pos] !== 0xff) {
            pos += 1;
            continue;
          }
          if (pos + 1 >= buf.byteLength) return fail('The JPEG entropy stream was truncated at EOF.');
          const next = buf[pos + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            pos += 2;
            continue;
          }
          if (next === 0xff) {
            pos += 1;
            continue;
          }
          if (pos === scanStart) return fail('The JPEG entropy scan contains zero bytes.');
          foundNext = true;
          break;
        }
        if (!foundNext) return fail('The JPEG entropy stream reached EOF without a terminating marker.');
      }
      scanCount += 1;
    }
  }
  if (!foundEoi || !frame || scanCount < 1 || dqtTables.size < 1) {
    return fail('The JPEG file is incomplete or missing required frame, scan, or EOI markers.');
  }
  return okMime('image/jpeg');
}

function validateVp8KeyframeChunk(chunk: Buffer): boolean {
  if (chunk.byteLength < 10) return false;
  const frameTag = readU24LE(chunk, 0);
  if ((frameTag & 1) !== 0 || chunk[3] !== 0x9d || chunk[4] !== 0x01 || chunk[5] !== 0x2a) return false;
  const width = chunk.readUInt16LE(6) & 0x3fff, height = chunk.readUInt16LE(8) & 0x3fff;
  return width > 0 && height > 0 && 10 + (frameTag >>> 5) <= chunk.byteLength;
}

const VP8L_MAX_DIMENSION = 16384;
const VP8L_MAX_PIXELS = 64_000_000;
const VP8L_CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
const VP8L_DISTANCE_MAP: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 0], [1, 1], [-1, 1], [0, 2], [2, 0], [1, 2], [-1, 2], [2, 1], [-2, 1], [2, 2], [-2, 2],
  [0, 3], [3, 0], [1, 3], [-1, 3], [3, 1], [-3, 1], [2, 3], [-2, 3], [3, 2], [-3, 2], [0, 4], [4, 0],
  [1, 4], [-1, 4], [4, 1], [-4, 1], [3, 3], [-3, 3], [2, 4], [-2, 4], [4, 2], [-4, 2], [0, 5], [3, 4],
  [-3, 4], [4, 3], [-4, 3], [5, 0], [1, 5], [-1, 5], [5, 1], [-5, 1], [2, 5], [-2, 5], [5, 2], [-5, 2],
  [4, 4], [-4, 4], [3, 5], [-3, 5], [5, 3], [-5, 3], [0, 6], [6, 0], [1, 6], [-1, 6], [6, 1], [-6, 1],
  [2, 6], [-2, 6], [6, 2], [-6, 2], [4, 5], [-4, 5], [5, 4], [-5, 4], [3, 6], [-3, 6], [6, 3], [-6, 3],
  [0, 7], [7, 0], [1, 7], [-1, 7], [5, 5], [-5, 5], [7, 1], [-7, 1], [4, 6], [-4, 6], [6, 4], [-6, 4],
  [2, 7], [-2, 7], [7, 2], [-7, 2], [3, 7], [-3, 7], [7, 3], [-7, 3], [5, 6], [-5, 6], [6, 5], [-6, 5],
  [8, 0], [4, 7], [-4, 7], [7, 4], [-7, 4], [8, 1], [8, 2], [6, 6], [-6, 6], [8, 3], [5, 7], [-5, 7],
  [7, 5], [-7, 5], [8, 4], [6, 7], [-6, 7], [7, 6], [-7, 6], [8, 5], [7, 7], [-7, 7], [8, 6], [8, 7],
];

class Vp8lBitReader {
  private bytePos = 5;
  private bitBuf = 0;
  private bitCount = 0;
  public error = false;
  constructor(private readonly buf: Buffer) {}
  private nextByte(): number {
    if (this.bytePos >= this.buf.byteLength) {
      this.error = true;
      return 0;
    }
    return this.buf[this.bytePos++]!;
  }
  readBit(): number {
    if (this.error) return 0;
    if (this.bitCount === 0) {
      this.bitBuf = this.nextByte();
      if (this.error) return 0;
      this.bitCount = 8;
    }
    const bit = this.bitBuf & 1;
    this.bitBuf >>>= 1;
    this.bitCount -= 1;
    return bit;
  }
  readBits(count: number): number {
    if (this.error || count === 0) return 0;
    while (this.bitCount < count) {
      this.bitBuf |= this.nextByte() << this.bitCount;
      if (this.error) return 0;
      this.bitCount += 8;
    }
    const val = this.bitBuf & ((1 << count) - 1);
    this.bitBuf >>>= count;
    this.bitCount -= count;
    return val;
  }
}

type Vp8lPrefixTree = { single: number } | { single?: undefined; left: Int32Array; right: Int32Array; sym: Int32Array };

function buildVp8lPrefixTree(lengths: Uint8Array): Vp8lPrefixTree | null {
  const counts = new Int32Array(16);
  let maxBits = 0, nonZeroCount = 0, singleSym = -1;
  for (let s = 0; s < lengths.length; s += 1) {
    const len = lengths[s]!;
    if (len > 0) {
      if (len > 15) return null;
      counts[len] = counts[len]! + 1;
      if (len > maxBits) maxBits = len;
      nonZeroCount += 1;
      singleSym = s;
    }
  }
  if (nonZeroCount === 0) return null;
  if (nonZeroCount === 1) return lengths[singleSym] === 1 ? { single: singleSym } : null;
  let kraftSum = 0;
  for (let len = 1; len <= maxBits; len += 1) kraftSum += counts[len]! << (maxBits - len);
  if (kraftSum !== 1 << maxBits) return null;
  const nextCode = new Int32Array(maxBits + 1);
  for (let bits = 1, code = 0; bits <= maxBits; bits += 1) {
    code = (code + counts[bits - 1]!) << 1;
    nextCode[bits] = code;
  }
  const maxNodes = nonZeroCount * 2;
  const left = new Int32Array(maxNodes).fill(-1), right = new Int32Array(maxNodes).fill(-1), sym = new Int32Array(maxNodes).fill(-1);
  let nodeCount = 1;
  for (let s = 0; s < lengths.length; s += 1) {
    const len = lengths[s]!;
    if (len === 0) continue;
    const c = nextCode[len]!;
    nextCode[len] = c + 1;
    let node = 0;
    for (let bit = len - 1; bit >= 0; bit -= 1) {
      const b = (c >>> bit) & 1;
      let next = b === 0 ? left[node]! : right[node]!;
      if (next === -1) {
        if (nodeCount >= maxNodes) return null;
        next = nodeCount++;
        if (b === 0) left[node] = next;
        else right[node] = next;
      }
      node = next;
    }
    if (sym[node] !== -1) return null;
    sym[node] = s;
  }
  return { left, right, sym };
}

function readVp8lSymbol(br: Vp8lBitReader, tree: Vp8lPrefixTree): number {
  if (tree.single !== undefined) return tree.single;
  let node = 0;
  while (tree.sym[node]! === -1) {
    const bit = br.readBit();
    if (br.error) return -1;
    node = bit === 0 ? tree.left[node]! : tree.right[node]!;
    if (node === -1) return -1;
  }
  return tree.sym[node]!;
}

function readVp8lPrefixCode(br: Vp8lBitReader, alphabetSize: number): Vp8lPrefixTree | null {
  const isSimple = br.readBit();
  if (br.error) return null;
  if (isSimple === 1) {
    const numSymbols = br.readBit() + 1;
    const sym0 = br.readBits(br.readBit() === 1 ? 8 : 1);
    if (br.error || sym0 >= alphabetSize) return null;
    if (numSymbols === 1) return { single: sym0 };
    const sym1 = br.readBits(8);
    if (br.error || sym1 >= alphabetSize || sym1 === sym0) return null;
    const lengths = new Uint8Array(alphabetSize);
    lengths[sym0] = 1;
    lengths[sym1] = 1;
    return buildVp8lPrefixTree(lengths);
  }
  const numCodeLengths = br.readBits(4) + 4;
  if (br.error) return null;
  const codeLengthCodeLengths = new Uint8Array(19);
  for (let i = 0; i < numCodeLengths; i += 1) codeLengthCodeLengths[VP8L_CODE_LENGTH_ORDER[i]!] = br.readBits(3);
  if (br.error) return null;
  const codeLengthTree = buildVp8lPrefixTree(codeLengthCodeLengths);
  if (!codeLengthTree) return null;
  const useLength = br.readBit();
  let remaining = useLength === 1 ? 2 + br.readBits(2 + 2 * br.readBits(3)) : alphabetSize;
  if (br.error || remaining > alphabetSize) return null;
  const lengths = new Uint8Array(alphabetSize);
  let prevCodeLen = 8, s = 0;
  while (s < alphabetSize && remaining > 0) {
    remaining -= 1;
    const sym = readVp8lSymbol(br, codeLengthTree);
    if (sym < 0 || br.error) return null;
    if (sym < 16) {
      lengths[s++] = sym;
      if (sym > 0) prevCodeLen = sym;
    } else {
      const repeat = sym === 16 ? br.readBits(2) + 3 : sym === 17 ? br.readBits(3) + 3 : br.readBits(7) + 11;
      if (br.error || s + repeat > alphabetSize) return null;
      if (sym === 16) lengths.fill(prevCodeLen, s, s + repeat);
      s += repeat;
    }
  }
  return buildVp8lPrefixTree(lengths);
}

type Vp8lPrefixGroup = readonly [Vp8lPrefixTree, Vp8lPrefixTree, Vp8lPrefixTree, Vp8lPrefixTree, Vp8lPrefixTree];

function decodeVp8lExtra(br: Vp8lBitReader, code: number): number {
  if (code < 4) return code + 1;
  const extra = (code - 2) >> 1;
  return ((2 + (code & 1)) << extra) + br.readBits(extra) + 1;
}

function decodeVp8lImageStream(
  br: Vp8lBitReader, width: number, height: number, isPrimary: boolean, needPixels: boolean, depth: number,
): Uint32Array | boolean | null {
  const bad = needPixels ? null : false;
  if (depth > 4 || width < 1 || height < 1) return bad;
  let curW = width;
  if (isPrimary) {
    let usedTransforms = 0, transformCount = 0;
    while (br.readBit() === 1) {
      const t = br.readBits(2);
      if (br.error || transformCount >= 4 || (usedTransforms & (1 << t)) !== 0) return bad;
      usedTransforms |= 1 << t;
      transformCount += 1;
      if (t === 0 || t === 1) {
        const sizeBits = br.readBits(3) + 2;
        if (br.error || !decodeVp8lImageStream(br, Math.ceil(curW / (1 << sizeBits)), Math.ceil(height / (1 << sizeBits)), false, false, depth + 1)) return bad;
      } else if (t === 3) {
        const colorTableSize = br.readBits(8) + 1;
        const widthBits = colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0;
        if (br.error || !decodeVp8lImageStream(br, colorTableSize, 1, false, false, depth + 1)) return bad;
        curW = Math.ceil(curW / (1 << widthBits));
      }
    }
    if (br.error) return bad;
  }

  const cacheBits = br.readBit() === 1 ? br.readBits(4) : 0;
  if (br.error || (cacheBits !== 0 && (cacheBits < 1 || cacheBits > 11))) return bad;
  const cacheSize = cacheBits > 0 ? 1 << cacheBits : 0;

  let huffBits = 0, entropyW = 0, entropyPixels: Uint32Array | null = null, numGroups = 1;
  if (isPrimary && br.readBit() === 1) {
    huffBits = br.readBits(3) + 2;
    if (br.error) return bad;
    entropyW = Math.ceil(curW / (1 << huffBits));
    entropyPixels = decodeVp8lImageStream(br, entropyW, Math.ceil(height / (1 << huffBits)), false, true, depth + 1) as Uint32Array | null;
    if (!entropyPixels) return bad;
    let maxGroup = 0;
    for (let i = 0; i < entropyPixels.length; i += 1) maxGroup = Math.max(maxGroup, (entropyPixels[i]! >>> 8) & 0xffff);
    numGroups = maxGroup + 1;
    if (numGroups > 65536) return bad;
  }
  if (br.error) return bad;

  const groups: Vp8lPrefixGroup[] = [];
  for (let g = 0; g < numGroups; g += 1) {
    const grp = [256 + 24 + cacheSize, 256, 256, 256, 40].map((size) => readVp8lPrefixCode(br, size));
    if (grp.some((t) => !t) || br.error) return bad;
    groups.push(grp as unknown as Vp8lPrefixGroup);
  }

  const totalPixels = curW * height;
  if (!Number.isSafeInteger(totalPixels) || totalPixels < 1 || totalPixels > VP8L_MAX_PIXELS) return bad;
  const pixels = needPixels ? new Uint32Array(totalPixels) : null;
  const cache = needPixels && cacheSize > 0 ? new Uint32Array(cacheSize) : null;

  if (numGroups === 1) {
    const g0 = groups[0]!;
    if (g0[0].single !== undefined && g0[0].single < 256 && g0[1].single !== undefined && g0[2].single !== undefined && g0[3].single !== undefined) {
      if (!pixels) return true;
      pixels.fill(((g0[3].single << 24) | (g0[1].single << 16) | (g0[0].single << 8) | g0[2].single) >>> 0);
      return pixels;
    }
    if (!needPixels && g0[0].single !== undefined && g0[0].single >= 280) return g0[0].single - 280 < cacheSize;
  }

  for (let px = 0; px < totalPixels;) {
    const groupIdx = entropyPixels
      ? (entropyPixels[(Math.floor(px / curW) >> huffBits) * entropyW + ((px % curW) >> huffBits)]! >>> 8) & 0xffff
      : 0;
    const group = groups[groupIdx]!;
    const green = readVp8lSymbol(br, group[0]);
    if (green < 0 || br.error) return bad;
    if (green < 256) {
      const red = readVp8lSymbol(br, group[1]), blue = readVp8lSymbol(br, group[2]), alpha = readVp8lSymbol(br, group[3]);
      if (red < 0 || blue < 0 || alpha < 0 || br.error) return bad;
      if (pixels) {
        const argb = ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
        pixels[px] = argb;
        if (cache) cache[Math.imul(argb, 0x1e35a7bd) >>> (32 - cacheBits)] = argb;
      }
      px += 1;
    } else if (green < 280) {
      const copyLength = decodeVp8lExtra(br, green - 256);
      const distCode = readVp8lSymbol(br, group[4]);
      if (distCode < 0 || br.error) return bad;
      const distRaw = decodeVp8lExtra(br, distCode);
      if (br.error) return bad;
      const dist = distRaw <= 120
        ? Math.max(1, VP8L_DISTANCE_MAP[distRaw - 1]![1] * curW + VP8L_DISTANCE_MAP[distRaw - 1]![0])
        : distRaw - 120;
      if (dist > px || px + copyLength > totalPixels) return bad;
      if (pixels) {
        for (let i = 0; i < copyLength; i += 1) {
          const argb = pixels[px - dist + i]!;
          pixels[px + i] = argb;
          if (cache) cache[Math.imul(argb, 0x1e35a7bd) >>> (32 - cacheBits)] = argb;
        }
      }
      px += copyLength;
    } else {
      const cacheIdx = green - 280;
      if (cacheIdx >= cacheSize) return bad;
      if (pixels) pixels[px] = cache![cacheIdx]!;
      px += 1;
    }
  }
  return pixels ?? true;
}

function validateVp8lChunk(chunk: Buffer): boolean {
  if (chunk.byteLength <= 5 || chunk[0] !== 0x2f) return false;
  const bits = chunk.readUInt32LE(1);
  const width = (bits & 0x3fff) + 1, height = ((bits >>> 14) & 0x3fff) + 1, version = (bits >>> 29) & 0x07;
  if (version !== 0 || width > VP8L_MAX_DIMENSION || height > VP8L_MAX_DIMENSION || width * height > VP8L_MAX_PIXELS) return false;
  const br = new Vp8lBitReader(chunk);
  return Boolean(decodeVp8lImageStream(br, width, height, true, false, 0)) && !br.error;
}

function validateAnmfChunk(chunk: Buffer): boolean {
  if (chunk.byteLength < 16 || readU24LE(chunk, 6) + 1 <= 0 || readU24LE(chunk, 9) + 1 <= 0) return false;
  let hasFrame = false;
  for (let offset = 16; offset < chunk.byteLength;) {
    if (offset + 8 > chunk.byteLength) return false;
    const subId = ascii(chunk, offset, 4), subSize = chunk.readUInt32LE(offset + 4), dataStart = offset + 8, dataEnd = dataStart + subSize;
    if (dataEnd > chunk.byteLength) return false;
    const subData = chunk.subarray(dataStart, dataEnd);
    if (subId === 'VP8 ' || subId === 'VP8L') {
      if (!(subId === 'VP8 ' ? validateVp8KeyframeChunk(subData) : validateVp8lChunk(subData))) return false;
      hasFrame = true;
    }
    offset = dataEnd + (subSize & 1);
  }
  return hasFrame;
}

function walkRiffChunks(
  buf: Buffer,
  minLen: number,
  formType: string,
  label: string,
  onChunk: (chunkId: string, payload: Buffer, chunkSize: number) => string | null,
): MediaValidationResult | null {
  if (buf.byteLength < minLen || ascii(buf, 0, 4) !== 'RIFF' || ascii(buf, 8, 4) !== formType) {
    return fail(`The ${label} file is missing a valid RIFF/${formType} header.`);
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 4 || 8 + riffSize > buf.byteLength) return fail(`The ${label} RIFF container size is invalid or truncated.`);
  const riffEnd = 8 + riffSize;
  for (let offset = 12; offset < riffEnd;) {
    if (offset + 8 > riffEnd) return fail(`The ${label} chunk header is truncated.`);
    const chunkId = ascii(buf, offset, 4), chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8, dataEnd = dataStart + chunkSize;
    if (dataEnd > riffEnd) return fail(`The ${label} chunk extends past container bounds.`);
    const err = onChunk(chunkId, buf.subarray(dataStart, dataEnd), chunkSize);
    if (err) return fail(err);
    offset = dataEnd + (chunkSize & 1);
  }
  return null;
}

export function validateWebpBuffer(buf: Buffer): MediaValidationResult {
  let hasSimpleFrame = false, hasVp8x = false, hasExtendedPayload = false;
  const err = walkRiffChunks(buf, 20, 'WEBP', 'WebP', (id, payload) => {
    if (id === 'VP8 ' || id === 'VP8L') {
      if (!(id === 'VP8 ' ? validateVp8KeyframeChunk(payload) : validateVp8lChunk(payload))) {
        return `The WebP ${id.trim()} bitstream header is invalid or truncated.`;
      }
      if (hasVp8x) hasExtendedPayload = true;
      else hasSimpleFrame = true;
    } else if (id === 'VP8X') {
      if (payload.byteLength !== 10 || readU24LE(payload, 4) + 1 <= 0 || readU24LE(payload, 7) + 1 <= 0) {
        return 'The WebP VP8X extended header is invalid.';
      }
      hasVp8x = true;
    } else if (id === 'ANMF') {
      if (!hasVp8x || !validateAnmfChunk(payload)) return 'The WebP ANMF animation frame chunk is invalid.';
      hasExtendedPayload = true;
    }
    return null;
  });
  if (err) return err;
  return (hasVp8x ? hasExtendedPayload : hasSimpleFrame)
    ? okMime('image/webp')
    : fail('The WebP container is missing valid VP8, VP8L, or ANMF image frames.');
}

function skipGifSubBlocks(buf: Buffer, startPos: number): { ok: true; nextPos: number; totalDataBytes: number } | { ok: false } {
  let pos = startPos, totalDataBytes = 0;
  while (pos < buf.byteLength) {
    const blockSize = buf[pos++]!;
    if (blockSize === 0) return { ok: true, nextPos: pos, totalDataBytes };
    if (pos + blockSize > buf.byteLength) return { ok: false };
    totalDataBytes += blockSize;
    pos += blockSize;
  }
  return { ok: false };
}

export function validateGifBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 14) return fail('The GIF file is too short to be valid.');
  const sig = ascii(buf, 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return fail('The GIF signature header is missing or invalid.');
  if (buf.readUInt16LE(6) === 0 || buf.readUInt16LE(8) === 0) return fail('The GIF logical screen dimensions must be positive.');
  const gctBytes = (buf[10]! & 0x80) !== 0 ? 3 * (1 << ((buf[10]! & 0x07) + 1)) : 0;
  let pos = 13 + gctBytes, imageCount = 0, foundTrailer = false;
  if (pos > buf.byteLength) return fail('The GIF global color table is truncated.');

  while (pos < buf.byteLength) {
    const introducer = buf[pos++]!;
    if (introducer === 0x3b) {
      foundTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      if (pos >= buf.byteLength) return fail('The GIF extension block is truncated.');
      const sub = skipGifSubBlocks(buf, pos + 1);
      if (!sub.ok) return fail('The GIF extension sub-block stream is truncated.');
      pos = sub.nextPos;
    } else if (introducer === 0x2c) {
      if (pos + 9 > buf.byteLength) return fail('The GIF image descriptor is truncated.');
      if (buf.readUInt16LE(pos + 4) === 0 || buf.readUInt16LE(pos + 6) === 0) return fail('The GIF frame dimensions must be positive.');
      const lctBytes = (buf[pos + 8]! & 0x80) !== 0 ? 3 * (1 << ((buf[pos + 8]! & 0x07) + 1)) : 0;
      pos += 9 + lctBytes;
      if (pos >= buf.byteLength) return fail('The GIF local color table or image stream is truncated.');
      const lzwMin = buf[pos++]!;
      if (lzwMin < 2 || lzwMin > 11) return fail('The GIF LZW minimum code size is invalid.');
      const lzwSub = skipGifSubBlocks(buf, pos);
      if (!lzwSub.ok || lzwSub.totalDataBytes === 0) return fail('The GIF LZW image data stream is empty or truncated.');
      pos = lzwSub.nextPos;
      imageCount += 1;
    } else return fail('The GIF stream contains an unrecognized block marker.');
  }
  return foundTrailer && imageCount >= 1 ? okMime('image/gif') : fail('The GIF file is missing image data or a terminating trailer.');
}

export function validateBmpBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return fail('The BMP file is truncated or missing a BM header.');
  const bfSize = buf.readUInt32LE(2), bfOffBits = buf.readUInt32LE(10), dibSize = buf.readUInt32LE(14);
  if (bfSize < 54 || bfSize > buf.byteLength) return fail('The BMP file size header exceeds or mismatches the buffer length.');
  if (bfOffBits < 54 || bfOffBits >= bfSize) return fail('The BMP pixel data offset is out of bounds.');
  if (dibSize < 40 || 14 + dibSize > bfOffBits) return fail('The BMP DIB header size is invalid.');
  const width = buf.readInt32LE(18), height = buf.readInt32LE(22), planes = buf.readUInt16LE(26), bpp = buf.readUInt16LE(28), compression = buf.readUInt32LE(30);
  if (width <= 0 || height === 0 || planes !== 1 || ![1, 4, 8, 16, 24, 32].includes(bpp)) return fail('The BMP image header parameters are invalid.');
  if (compression === 0 || compression === 3) {
    const pixelBytes = Math.floor((width * bpp + 31) / 32) * 4 * Math.abs(height);
    if (!Number.isSafeInteger(pixelBytes) || bfOffBits + pixelBytes > bfSize) return fail('The BMP pixel array is truncated relative to its dimensions.');
  }
  return okMime('image/bmp');
}

function skipLeadingId3v2Tags(buf: Buffer): { ok: true; offset: number } | { ok: false; reason: string } {
  let offset = 0, tagCount = 0;
  while (tagCount < 4 && offset + 10 <= buf.byteLength && ascii(buf, offset, 3) === 'ID3') {
    const major = buf[offset + 3]!, revision = buf[offset + 4]!, flags = buf[offset + 5]!;
    if (major < 2 || major > 4 || revision === 0xff) return { ok: false, reason: 'The ID3v2 metadata tag header is invalid.' };
    const invalidMask = major === 2 ? 0x3f : major === 3 ? 0x1f : 0x0f;
    if ((flags & invalidMask) !== 0) return { ok: false, reason: 'The ID3v2 metadata tag flags are invalid.' };
    const [b6, b7, b8, b9] = [buf[offset + 6]!, buf[offset + 7]!, buf[offset + 8]!, buf[offset + 9]!];
    if ((b6 | b7 | b8 | b9) >= 0x80) return { ok: false, reason: 'The ID3v2 tag size is not syncsafe.' };
    const total = 10 + ((b6 << 21) | (b7 << 14) | (b8 << 7) | b9) + (major === 4 && (flags & 0x10) !== 0 ? 10 : 0);
    if (offset + total > buf.byteLength) return { ok: false, reason: 'The ID3v2 metadata tag is truncated.' };
    offset += total;
    tagCount += 1;
  }
  while (offset < buf.byteLength && buf[offset] === 0x00) offset += 1;
  return { ok: true, offset };
}

const MP3_BITRATE_V1_L1 = [0, 32000, 64000, 96000, 128000, 160000, 192000, 224000, 256000, 288000, 320000, 352000, 384000, 416000, 448000, 0];
const MP3_BITRATE_V1_L2 = [0, 32000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 160000, 192000, 224000, 256000, 320000, 384000, 0];
const MP3_BITRATE_V1_L3 = [0, 32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 160000, 192000, 224000, 256000, 320000, 0];
const MP3_BITRATE_V2_L1 = [0, 32000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 144000, 160000, 176000, 192000, 224000, 256000, 0];
const MP3_BITRATE_V2_L23 = [0, 8000, 16000, 24000, 32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 144000, 160000, 0];
const MP3_SAMPLE_RATES: Record<number, readonly [number, number, number]> = {
  3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000],
};

interface ParsedMpegFrame { versionBits: number; layerBits: number; hasCrc: boolean; channelMode: number; frameLength: number }

function parseMpegAudioFrameHeader(buf: Buffer, pos: number): ParsedMpegFrame | null {
  if (pos + 4 > buf.byteLength || buf[pos] !== 0xff || (buf[pos + 1]! & 0xe0) !== 0xe0) return null;
  const b1 = buf[pos + 1]!, b2 = buf[pos + 2]!, b3 = buf[pos + 3]!;
  const versionBits = (b1 >> 3) & 3, layerBits = (b1 >> 1) & 3, hasCrc = (b1 & 1) === 0;
  const bitrateIdx = (b2 >> 4) & 15, sampleRateIdx = (b2 >> 2) & 3, padding = (b2 >> 1) & 1, channelMode = (b3 >> 6) & 3;
  const sampleRates = MP3_SAMPLE_RATES[versionBits];
  if (!sampleRates || versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) return null;
  const bitrate = versionBits === 3
    ? (layerBits === 3 ? MP3_BITRATE_V1_L1 : layerBits === 2 ? MP3_BITRATE_V1_L2 : MP3_BITRATE_V1_L3)[bitrateIdx]!
    : (layerBits === 3 ? MP3_BITRATE_V2_L1 : MP3_BITRATE_V2_L23)[bitrateIdx]!;
  if (bitrate <= 0) return null;
  const sr = sampleRates[sampleRateIdx]!;
  const frameLength = layerBits === 3
    ? (Math.floor((12 * bitrate) / sr) + padding) * 4
    : Math.floor(((layerBits === 2 || versionBits === 3 ? 144 : 72) * bitrate) / sr) + padding;
  return frameLength >= 24 && pos + frameLength <= buf.byteLength ? { versionBits, layerBits, hasCrc, channelMode, frameLength } : null;
}

function isMp3InfoOrVbriFrame(buf: Buffer, frameStart: number, frame: ParsedMpegFrame): boolean {
  const frameEnd = frameStart + frame.frameLength;
  const sideInfo = frame.versionBits === 3 ? (frame.channelMode === 3 ? 17 : 32) : (frame.channelMode === 3 ? 9 : 17);
  const xingOff = frameStart + 4 + (frame.hasCrc ? 2 : 0) + sideInfo;
  if (xingOff + 4 <= frameEnd && (ascii(buf, xingOff, 4) === 'Xing' || ascii(buf, xingOff, 4) === 'Info')) return true;
  for (const delta of frame.hasCrc ? [36, 38] : [36]) {
    if (frameStart + delta <= frameEnd - 4 && ascii(buf, frameStart + delta, 4) === 'VBRI') return true;
  }
  return false;
}

function isCleanAudioTail(buf: Buffer, pos: number, frameCount: number): boolean {
  const atTag = (p: number) =>
    p === buf.byteLength ||
    (p + 128 === buf.byteLength && ascii(buf, p, 3) === 'TAG') ||
    (buf.byteLength - p >= 32 && ascii(buf, p, 8) === 'APETAGEX');
  if (atTag(pos)) return true;
  if (frameCount >= 2 && buf.byteLength - pos <= 4096) {
    let p = pos;
    while (p < buf.byteLength && buf[p] === 0) p += 1;
    return atTag(p);
  }
  return false;
}

function walkAudioFrames(
  buf: Buffer,
  emptyReason: string,
  missingFirstReason: string,
  corruptReason: string,
  mime: string,
  parseFrame: (buf: Buffer, pos: number) => { length: number; isAudio: boolean; compatKey?: string } | null,
  onlyMetaReason?: string,
): MediaValidationResult {
  const skipped = skipLeadingId3v2Tags(buf);
  if (!skipped.ok) return skipped;
  let pos = skipped.offset;
  if (pos >= buf.byteLength) return fail(emptyReason);
  const first = parseFrame(buf, pos);
  if (!first) return fail(missingFirstReason);
  let audioFrames = first.isAudio ? 1 : 0;
  pos += first.length;
  while (pos < buf.byteLength && !isCleanAudioTail(buf, pos, audioFrames)) {
    const next = parseFrame(buf, pos);
    if (!next || (first.compatKey !== undefined && next.compatKey !== first.compatKey)) return fail(corruptReason);
    if (next.isAudio) audioFrames += 1;
    pos += next.length;
  }
  return audioFrames >= 1 ? okMime(mime) : fail(onlyMetaReason ?? emptyReason);
}

export function validateMp3Buffer(buf: Buffer): MediaValidationResult {
  return walkAudioFrames(
    buf,
    'The MP3 file contains metadata without any audio frames.',
    'The MP3 file is missing a valid MPEG audio frame.',
    'The MP3 audio frame stream is truncated or corrupted.',
    'audio/mpeg',
    (b, p) => {
      const f = parseMpegAudioFrameHeader(b, p);
      return f ? { length: f.frameLength, isAudio: !isMp3InfoOrVbriFrame(b, p, f), compatKey: `${f.versionBits}:${f.layerBits}` } : null;
    },
    'The MP3 file contains only VBR/Info header metadata without audio frames.',
  );
}

function parseAacAdtsFrameLength(buf: Buffer, pos: number): number | null {
  if (pos + 7 > buf.byteLength || buf[pos] !== 0xff || (buf[pos + 1]! & 0xf6) !== 0xf0) return null;
  if (((buf[pos + 2]! >> 2) & 0x0f) >= 13) return null;
  const minHdr = (buf[pos + 1]! & 1) === 1 ? 7 : 9;
  const len = ((buf[pos + 3]! & 3) << 11) | (buf[pos + 4]! << 3) | ((buf[pos + 5]! >> 5) & 7);
  return len >= minHdr && pos + len <= buf.byteLength ? len : null;
}

export function validateAacAdtsBuffer(buf: Buffer): MediaValidationResult {
  return walkAudioFrames(
    buf,
    'The AAC ADTS file contains no audio frames.',
    'The AAC file is missing a valid ADTS audio frame.',
    'The AAC ADTS frame stream is truncated or corrupted.',
    'audio/aac',
    (b, p) => {
      const len = parseAacAdtsFrameLength(b, p);
      return len !== null ? { length: len, isAudio: true } : null;
    },
  );
}

export function validateWavBuffer(buf: Buffer): MediaValidationResult {
  let hasFmt = false, hasData = false;
  const err = walkRiffChunks(buf, 12, 'WAVE', 'WAV', (id, payload, size) => {
    if (id === 'fmt ') {
      if (size < 16) return 'The WAV fmt chunk is smaller than 16 bytes.';
      if (payload.readUInt16LE(0) === 0 || payload.readUInt16LE(2) < 1 || payload.readUInt32LE(4) === 0 || payload.readUInt32LE(8) === 0 || payload.readUInt16LE(12) === 0) {
        return 'The WAV fmt audio parameters are invalid.';
      }
      hasFmt = true;
    } else if (id === 'data') {
      if (size === 0) return 'The WAV data chunk is empty.';
      hasData = true;
    }
    return null;
  });
  if (err) return err;
  return hasFmt && hasData ? okMime('audio/wav') : fail('The WAV file is missing required fmt or non-empty data chunks.');
}

type OggAudioCodec = 'opus' | 'vorbis' | 'flac' | 'speex' | 'other';
interface OggStreamState {
  codec: OggAudioCodec; packetIndex: number; audioPacketCount: number; flacMetadataEnded: boolean;
  hasPending: boolean; ended: boolean; pendingLen: number; pendingPrefix: Buffer; pendingPrefixLen: number;
}
const oggEq = (prefix: Buffer, len: number, target: Buffer) => len >= target.byteLength && prefix.subarray(0, target.byteLength).equals(target);
const vorbisHdr = (t: number) => Buffer.from([t, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]);
const OGG_CODEC_SIGNATURES: ReadonlyArray<{ codec: OggAudioCodec; prefix: Buffer; headCount: number; skipPrefixes: ReadonlyArray<Buffer> }> = [
  { codec: 'opus', prefix: Buffer.from('OpusHead', 'ascii'), headCount: 2, skipPrefixes: [Buffer.from('OpusHead', 'ascii'), Buffer.from('OpusTags', 'ascii')] },
  { codec: 'vorbis', prefix: vorbisHdr(1), headCount: 3, skipPrefixes: [vorbisHdr(1), vorbisHdr(3), vorbisHdr(5)] },
  { codec: 'flac', prefix: Buffer.from([0x7f, 0x46, 0x4c, 0x41, 0x43]), headCount: 1, skipPrefixes: [] },
  { codec: 'speex', prefix: Buffer.from('Speex   ', 'ascii'), headCount: 2, skipPrefixes: [Buffer.from('Speex   ', 'ascii')] },
];

export function validateOggBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 27 || ascii(buf, 0, 4) !== 'OggS') return fail('The OGG file is missing an OggS capture header.');
  let pos = 0, pageCount = 0, hasRecognizedBos = false;
  const streams = new Map<number, OggStreamState>();
  const allStreams: OggStreamState[] = [];

  while (pos < buf.byteLength) {
    if (pos + 27 > buf.byteLength) return fail('The OGG page header is truncated.');
    if (ascii(buf, pos, 4) !== 'OggS') return fail('The OGG page sync pattern is invalid.');
    const version = buf[pos + 4]!, headerType = buf[pos + 5]!;
    if (version !== 0 || (headerType & 0xf8) !== 0) return fail('The OGG page version or header flags are invalid.');
    const isContinued = (headerType & 1) !== 0, isBos = (headerType & 2) !== 0, isEos = (headerType & 4) !== 0;
    const serial = buf.readUInt32LE(pos + 14), numSegments = buf[pos + 26]!;
    const lacingStart = pos + 27, bodyStart = lacingStart + numSegments;
    if (bodyStart > buf.byteLength) return fail('The OGG segment lacing table is truncated.');
    let bodySize = 0;
    for (let i = 0; i < numSegments; i += 1) bodySize += buf[lacingStart + i]!;
    const pageEnd = bodyStart + bodySize;
    if (pageEnd > buf.byteLength) return fail('The OGG page payload is truncated.');

    let stream: OggStreamState;
    if (isBos) {
      if (isContinued) return fail('The OGG BOS page cannot set the continuation flag.');
      const existing = streams.get(serial);
      if (existing && !existing.ended) return fail('The OGG stream contains a duplicate active BOS page.');
      stream = {
        codec: 'other', packetIndex: 0, audioPacketCount: 0, flacMetadataEnded: false,
        hasPending: false, ended: false, pendingLen: 0, pendingPrefix: Buffer.allocUnsafe(16), pendingPrefixLen: 0,
      };
      streams.set(serial, stream);
      allStreams.push(stream);
    } else {
      const existing = streams.get(serial);
      if (!existing || existing.ended || isContinued !== existing.hasPending) return fail('The OGG page stream reference or continuation flag is invalid.');
      stream = existing;
    }

    let cursor = bodyStart;
    for (let i = 0; i < numSegments; i += 1) {
      const segLen = buf[lacingStart + i]!;
      if (!stream.hasPending) {
        stream.hasPending = true;
        stream.pendingLen = 0;
        stream.pendingPrefixLen = 0;
      }
      if (segLen > 0 && stream.pendingPrefixLen < 16) {
        const take = Math.min(segLen, 16 - stream.pendingPrefixLen);
        buf.copy(stream.pendingPrefix, stream.pendingPrefixLen, cursor, cursor + take);
        stream.pendingPrefixLen += take;
      }
      stream.pendingLen += segLen;
      cursor += segLen;

      if (segLen < 255) {
        const { packetIndex: idx, pendingLen: pktLen, pendingPrefix: pfx, pendingPrefixLen: pfxLen } = stream;
        if (idx === 0) {
          const matched = OGG_CODEC_SIGNATURES.find((c) => oggEq(pfx, pfxLen, c.prefix));
          stream.codec = matched?.codec ?? 'other';
          if (matched) {
            hasRecognizedBos = true;
            if (matched.codec === 'flac' && pktLen >= 14 && (pfx[13]! & 0x80) !== 0) stream.flacMetadataEnded = true;
          }
        } else if (pktLen > 0) {
          if (stream.codec === 'flac') {
            if (!stream.flacMetadataEnded) { if ((pfx[0]! & 0x80) !== 0) stream.flacMetadataEnded = true; }
            else stream.audioPacketCount += 1;
          } else {
            const spec = OGG_CODEC_SIGNATURES.find((c) => c.codec === stream.codec);
            if (spec && idx >= spec.headCount && !spec.skipPrefixes.some((sp) => oggEq(pfx, pfxLen, sp))) {
              stream.audioPacketCount += 1;
            }
          }
        }
        stream.packetIndex += 1;
        stream.hasPending = false;
        stream.pendingLen = 0;
        stream.pendingPrefixLen = 0;
      }
    }
    if (isEos) stream.ended = true;
    pos = pageEnd;
    pageCount += 1;
  }

  return pos === buf.byteLength && hasRecognizedBos && pageCount >= 2 &&
    allStreams.some((s) => s.codec !== 'other' && s.audioPacketCount >= 1) &&
    !allStreams.some((s) => s.codec !== 'other' && s.hasPending)
    ? okMime('audio/ogg')
    : fail('The OGG audio stream is incomplete or lacks audio packets.');
}

const makeCrcTable = (bits: 8 | 16, poly: number) => {
  const mask = bits === 8 ? 0xff : 0xffff, top = bits === 8 ? 0x80 : 0x8000;
  const table = bits === 8 ? new Uint8Array(256) : new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = bits === 8 ? i : i << 8;
    for (let b = 0; b < 8; b += 1) crc = (crc & top) !== 0 ? ((crc << 1) ^ poly) & mask : (crc << 1) & mask;
    table[i] = crc;
  }
  return table;
};
const stepFlacCrc16 = (crc: number, byte: number) =>
  ((crc << 8) ^ FLAC_CRC16_TABLE[((crc >> 8) ^ byte) & 0xff]!) & 0xffff;
const FLAC_CRC8_TABLE = makeCrcTable(8, 0x07);
const FLAC_CRC16_TABLE = makeCrcTable(16, 0x8005);

interface ParsedFlacFrameHeader { blockingStrategy: number; codedNumber: number; headerEnd: number }

function parseFlacFrameHeader(buf: Buffer, frameStart: number): ParsedFlacFrameHeader | null {
  if (frameStart + 6 > buf.byteLength) return null;
  const b0 = buf[frameStart]!, b1 = buf[frameStart + 1]!, b2 = buf[frameStart + 2]!, b3 = buf[frameStart + 3]!;
  const blockSizeCode = (b2 >> 4) & 15, sampleRateCode = b2 & 15, chanAssign = (b3 >> 4) & 15, sampleSizeCode = (b3 >> 1) & 7;
  if (b0 !== 0xff || (b1 & 0xfe) !== 0xf8 || blockSizeCode === 0 || sampleRateCode === 15 || chanAssign > 10 || sampleSizeCode > 6 || sampleSizeCode === 3 || (b3 & 1) !== 0) return null;

  let p = frameStart + 4;
  const first = buf[p++]!;
  let contBytes = 0;
  if ((first & 0x80) !== 0) {
    while (contBytes < 6 && (first & (0x80 >> (contBytes + 1))) !== 0) contBytes += 1;
    if (contBytes === 0 || contBytes > 6 || (first === 0xff)) return null;
  }
  let codedNumber = first === 0xfe ? 0 : (first & (contBytes === 0 ? 0x7f : (0x3f >> contBytes)));
  for (let i = 0; i < contBytes; i += 1) {
    if (p >= buf.byteLength || (buf[p]! & 0xc0) !== 0x80) return null;
    codedNumber = codedNumber * 64 + (buf[p++]! & 0x3f);
  }
  p += blockSizeCode === 6 ? 1 : blockSizeCode === 7 ? 2 : 0;
  p += sampleRateCode === 12 ? 1 : sampleRateCode === 13 || sampleRateCode === 14 ? 2 : 0;
  if (p + 1 > buf.byteLength) return null;

  let crc8 = 0;
  for (let i = frameStart; i < p; i += 1) crc8 = FLAC_CRC8_TABLE[crc8 ^ buf[i]!]!;
  return crc8 === buf[p]! ? { blockingStrategy: b1 & 1, codedNumber, headerEnd: p + 1 } : null;
}

export function validateFlacBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 46 || ascii(buf, 0, 4) !== 'fLaC') return fail('The FLAC file is missing a valid fLaC stream header.');
  let pos = 4, blockIndex = 0, hasStreamInfo = false, foundLastMeta = false;
  while (pos + 4 <= buf.byteLength) {
    const hdr = buf[pos]!, isLast = (hdr & 0x80) !== 0, blockType = hdr & 0x7f;
    if (blockType === 127) return fail('The FLAC metadata block type is invalid.');
    const blockLen = readU24BE(buf, pos + 1), dataStart = pos + 4, dataEnd = dataStart + blockLen;
    if (dataEnd > buf.byteLength) return fail('The FLAC metadata block is truncated.');
    if (blockIndex === 0) {
      if (blockType !== 0 || blockLen !== 34) return fail('The FLAC file must begin with a 34-byte STREAMINFO block.');
      const minBlock = buf.readUInt16BE(dataStart), maxBlock = buf.readUInt16BE(dataStart + 2);
      const sampleRate = (buf[dataStart + 10]! << 12) | (buf[dataStart + 11]! << 4) | ((buf[dataStart + 12]! >> 4) & 15);
      if (minBlock < 16 || maxBlock < minBlock || sampleRate === 0) return fail('The FLAC STREAMINFO audio parameters are invalid.');
      hasStreamInfo = true;
    }
    pos = dataEnd;
    blockIndex += 1;
    if (isLast) {
      foundLastMeta = true;
      break;
    }
  }
  if (!hasStreamInfo || !foundLastMeta || pos + 6 > buf.byteLength) return fail('The FLAC file is missing complete metadata or audio frames.');
  let curFrameStart = pos;
  let curHdr = parseFlacFrameHeader(buf, pos);
  if (!curHdr) return fail('The FLAC file is missing a valid audio frame sync header.');

  while (true) {
    if (curHdr.headerEnd + 3 > buf.byteLength) return fail('The FLAC audio frame is truncated or failed CRC-16 verification.');
    let crc16 = 0;
    for (let i = curFrameStart; i < curHdr.headerEnd + 1; i += 1) crc16 = stepFlacCrc16(crc16, buf[i]!);
    let advanced = false;
    for (let k = curHdr.headerEnd + 1; k <= buf.byteLength - 2; k += 1) {
      if (crc16 === buf.readUInt16BE(k)) {
        if (k + 2 === buf.byteLength) return okMime('audio/flac');
        const nextHdr = parseFlacFrameHeader(buf, k + 2);
        if (nextHdr && nextHdr.blockingStrategy === curHdr.blockingStrategy && nextHdr.codedNumber > curHdr.codedNumber) {
          curFrameStart = k + 2;
          curHdr = nextHdr;
          advanced = true;
          break;
        }
      }
      crc16 = stepFlacCrc16(crc16, buf[k]!);
    }
    if (!advanced) return fail('The FLAC audio frame is truncated or failed CRC-16 verification.');
  }
}

interface IsoBmffInspection { ok: true; majorBrand: string; hasVideoTrack: boolean; hasAudioTrack: boolean }
interface IsoMdatSpan { dataStart: number; dataEnd: number }
interface IsoTrackInfo {
  handlerType: string | null; trackId: number | null; hasStbl: boolean; stsdEntryCount: number;
  stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> | null; hasSampleSizeBox: boolean;
  sampleSizes: Uint32Array | null; constantSampleSize: number; sampleCount: number; chunkOffsets: number[] | null;
}
const ISO_CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'dinf', 'edts', 'stbl', 'mvex', 'moof', 'traf']);

function isRangeInsideMdat(start: number, bytes: number, spans: ReadonlyArray<IsoMdatSpan>): boolean {
  const end = start + bytes;
  return spans.some((s) => start >= s.dataStart && end <= s.dataEnd);
}

function validateIsoTrackSampleTable(track: IsoTrackInfo, bufLen: number, mdatSpans: ReadonlyArray<IsoMdatSpan>): string | null {
  if (!track.hasStbl || track.stsdEntryCount < 1) return 'The MP4/MOV media track is missing a valid stbl/stsd sample description.';
  if (!track.hasSampleSizeBox || track.sampleCount < 1 || !track.chunkOffsets?.length || !track.stscEntries?.length || track.stscEntries[0]!.firstChunk !== 1) {
    return 'The MP4/MOV media track sample table is empty or missing required stsc/stsz/stco entries.';
  }
  let stscIdx = 0, sampleCursor = 0, totalTrackBytes = 0;
  for (let chunkNum = 1; chunkNum <= track.chunkOffsets.length; chunkNum += 1) {
    while (stscIdx + 1 < track.stscEntries.length && track.stscEntries[stscIdx + 1]!.firstChunk <= chunkNum) stscIdx += 1;
    const samplesInChunk = track.stscEntries[stscIdx]!.samplesPerChunk;
    if (sampleCursor + samplesInChunk > track.sampleCount) return 'The MP4/MOV stsc chunk mapping exceeds declared sample count.';
    let chunkBytes = 0;
    if (track.sampleSizes) {
      for (let s = 0; s < samplesInChunk; s += 1) chunkBytes += track.sampleSizes[sampleCursor + s]!;
    } else chunkBytes = samplesInChunk * track.constantSampleSize;
    sampleCursor += samplesInChunk;
    const chunkStart = track.chunkOffsets[chunkNum - 1]!;
    if (!isSafeSpan(chunkStart, chunkBytes, bufLen)) return 'The MP4/MOV media chunk extent exceeds file bounds.';
    if (chunkBytes > 0 && !isRangeInsideMdat(chunkStart, chunkBytes, mdatSpans)) return 'The MP4/MOV media chunk lies outside valid mdat payload bounds.';
    totalTrackBytes += chunkBytes;
  }
  return sampleCursor === track.sampleCount && totalTrackBytes > 0 ? null : 'The MP4/MOV media track sample table does not cover positive media data.';
}

function inspectIsoBmff(buf: Buffer): IsoBmffInspection | { ok: false; reason: string } {
  if (buf.byteLength < 16 || ascii(buf, 4, 4) !== 'ftyp') return { ok: false, reason: 'The MP4/MOV file is missing a valid ftyp box.' };
  let hasFtyp = false, majorBrand = '', hasMoov = false, hasMvhd = false, hasMvex = false, hasHdlr = false;
  let hasVideoTrack = false, hasAudioTrack = false, hasNonEmptyMdat = false, failReason: string | null = null;
  const mdatSpans: IsoMdatSpan[] = [], tracks: IsoTrackInfo[] = [], trexDefault = new Map<number, number>(), trunRuns: Array<{ start: number; bytes: number }> = [];
  const abort = (msg: string) => {
    failReason = msg;
    return false;
  };

  const walk = (
    start: number, end: number, depth: number, parentType: string | null,
    inMoov: boolean, inMvex: boolean, track: IsoTrackInfo | null, inMdia: boolean, inStbl: boolean,
    moof: { moofStart: number; prevTrafDataEnd: number | null } | null,
    traf: { hasTfhd: boolean; baseDataOffset: number; cursor: number; defaultSampleSize: number } | null,
  ): boolean => {
    if (depth > 16) return abort('The MP4/MOV container nesting exceeds maximum depth.');
    for (let pos = start, boxIndex = 0; pos < end; boxIndex += 1) {
      if (parentType === 'udta' && pos + 4 === end && buf.readUInt32BE(pos) === 0) break;
      if (pos + 8 > end) return abort('The MP4/MOV box header is truncated.');
      const size32 = buf.readUInt32BE(pos), boxType = ascii(buf, pos + 4, 4);
      let headerSize = 8, boxEnd = 0;
      if (size32 === 1) {
        if (pos + 16 > end) return abort('The MP4/MOV 64-bit box header is truncated.');
        const largeSize = readU64BE(buf, pos + 8);
        if (!Number.isSafeInteger(largeSize) || largeSize < 16) return abort('The MP4/MOV 64-bit box size is invalid.');
        headerSize = 16;
        boxEnd = pos + largeSize;
      } else if (size32 === 0) {
        if (depth !== 0) return abort('Nested MP4/MOV boxes must specify an explicit byte size.');
        boxEnd = end;
      } else {
        if (size32 < 8) return abort('The MP4/MOV box size is smaller than its 8-byte header.');
        boxEnd = pos + size32;
      }
      if (boxEnd > end) return abort('An MP4/MOV box extends past its parent container bounds.');
      const pStart = pos + headerSize, pLen = boxEnd - pStart;
      let nextTrack = track, nextMoof = moof, nextTraf = traf;

      if (depth === 0 && boxIndex === 0) {
        if (boxType !== 'ftyp' || pLen < 8) return abort('The MP4/MOV file must begin with a valid ftyp box.');
        hasFtyp = true;
        majorBrand = ascii(buf, pStart, 4);
      } else if (depth === 0 && boxType === 'moov') hasMoov = true;
      else if (depth === 0 && boxType === 'mdat' && pLen > 0) {
        hasNonEmptyMdat = true;
        mdatSpans.push({ dataStart: pStart, dataEnd: boxEnd });
      } else if (depth === 0 && boxType === 'moof') nextMoof = { moofStart: pos, prevTrafDataEnd: null };
      else if (inMoov && !track && !inMvex && boxType === 'mvhd') {
        if (pLen < 96) return abort('The MP4/MOV mvhd movie header box is truncated.');
        hasMvhd = true;
      } else if (inMoov && !track && !inMvex && boxType === 'mvex') hasMvex = true;
      else if (inMvex && boxType === 'trex') {
        if (pLen < 20) return abort('The MP4/MOV trex box is truncated.');
        trexDefault.set(buf.readUInt32BE(pStart + 4), buf.readUInt32BE(pStart + 16));
      } else if (inMoov && !track && !inMvex && boxType === 'trak') {
        nextTrack = {
          handlerType: null, trackId: null, hasStbl: false, stsdEntryCount: 0, stscEntries: null,
          hasSampleSizeBox: false, sampleSizes: null, constantSampleSize: 0, sampleCount: 0, chunkOffsets: null,
        };
        tracks.push(nextTrack);
      } else if (track && !inMdia && boxType === 'tkhd' && pLen >= 4) {
        const ver = buf[pStart]!;
        if (ver === 0 && pLen >= 84) track.trackId = buf.readUInt32BE(pStart + 12);
        else if (ver === 1 && pLen >= 96) track.trackId = buf.readUInt32BE(pStart + 20);
      } else if (track && inMdia && boxType === 'hdlr') {
        if (pLen < 12) return abort('The MP4/MOV hdlr track handler box is truncated.');
        const hType = ascii(buf, pStart + 8, 4);
        track.handlerType = hType;
        if (hType === 'vide') hasVideoTrack = true;
        else if (hType === 'soun') hasAudioTrack = true;
        hasHdlr = true;
      } else if (track && inMdia && boxType === 'stbl') track.hasStbl = true;
      else if (track && inStbl && boxType === 'stsd') {
        if (pLen < 8) return abort('The MP4/MOV stsd box is truncated.');
        const entryCount = buf.readUInt32BE(pStart + 4);
        for (let i = 0, ep = pStart + 8; i < entryCount; i += 1) {
          if (ep + 8 > boxEnd) return abort('The MP4/MOV stsd sample entry is truncated.');
          const eSize = buf.readUInt32BE(ep);
          if (eSize < 8 || ep + eSize > boxEnd) return abort('The MP4/MOV stsd sample entry size is out of bounds.');
          ep += eSize;
        }
        track.stsdEntryCount = entryCount;
      } else if (track && inStbl && boxType === 'stsc') {
        if (pLen < 8) return abort('The MP4/MOV stsc box is truncated.');
        const count = buf.readUInt32BE(pStart + 4);
        if (count > Math.floor((pLen - 8) / 12)) return abort('The MP4/MOV stsc entry table is truncated.');
        const entries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
        for (let i = 0; i < count; i += 1) {
          const fc = buf.readUInt32BE(pStart + 8 + i * 12), spc = buf.readUInt32BE(pStart + 12 + i * 12);
          if (fc < 1 || (i > 0 && fc <= entries[i - 1]!.firstChunk)) return abort('The MP4/MOV stsc first_chunk sequence is invalid.');
          entries.push({ firstChunk: fc, samplesPerChunk: spc });
        }
        track.stscEntries = entries;
      } else if (track && inStbl && (boxType === 'stsz' || boxType === 'stz2')) {
        if (track.hasSampleSizeBox || pLen < 12) return abort(`The MP4/MOV ${boxType} sample size box is duplicate or truncated.`);
        const count = buf.readUInt32BE(pStart + 8);
        if (boxType === 'stsz') {
          const sampleSize = buf.readUInt32BE(pStart + 4);
          if (sampleSize !== 0) {
            track.sampleSizes = null;
            track.constantSampleSize = sampleSize;
          } else {
            if (count > Math.floor((pLen - 12) / 4)) return abort('The MP4/MOV stsz entry table is truncated.');
            track.sampleSizes = Uint32Array.from({ length: count }, (_, i) => buf.readUInt32BE(pStart + 12 + i * 4));
          }
        } else {
          const fs = buf[pStart + 7]!;
          if (fs !== 4 && fs !== 8 && fs !== 16) return abort('The MP4/MOV stz2 field_size must be 4, 8, or 16.');
          if ((fs === 4 ? Math.ceil(count / 2) : fs === 8 ? count : count * 2) > pLen - 12) return abort('The MP4/MOV stz2 entry table is truncated.');
          track.sampleSizes = Uint32Array.from({ length: count }, (_, i) =>
            fs === 4 ? (buf[pStart + 12 + (i >> 1)]! >> (i & 1 ? 0 : 4)) & 15 : fs === 8 ? buf[pStart + 12 + i]! : buf.readUInt16BE(pStart + 12 + i * 2));
        }
        track.sampleCount = count;
        track.hasSampleSizeBox = true;
      } else if (track && inStbl && (boxType === 'stco' || boxType === 'co64')) {
        if (track.chunkOffsets !== null || pLen < 8) return abort(`The MP4/MOV ${boxType} chunk offset box is duplicate or truncated.`);
        const count = buf.readUInt32BE(pStart + 4), is64 = boxType === 'co64';
        if (count > Math.floor((pLen - 8) / (is64 ? 8 : 4))) return abort(`The MP4/MOV ${boxType} entry table is truncated.`);
        const offsets = new Array<number>(count);
        for (let i = 0; i < count; i += 1) {
          const off = is64 ? readU64BE(buf, pStart + 8 + i * 8) : buf.readUInt32BE(pStart + 8 + i * 4);
          if (!Number.isSafeInteger(off)) return abort('The MP4/MOV co64 chunk offset exceeds safe integer range.');
          offsets[i] = off;
        }
        track.chunkOffsets = offsets;
      } else if (moof && !traf && boxType === 'traf') {
        const def = moof.prevTrafDataEnd ?? moof.moofStart;
        nextTraf = { hasTfhd: false, baseDataOffset: def, cursor: def, defaultSampleSize: 0 };
      } else if (moof && traf && boxType === 'tfhd') {
        if (pLen < 8) return abort('The MP4/MOV tfhd track fragment header is truncated.');
        const flags = readU24BE(buf, pStart + 1), tid = buf.readUInt32BE(pStart + 4);
        let p = pStart + 8;
        let baseOff = (flags & 0x020000) !== 0 ? moof.moofStart : (moof.prevTrafDataEnd ?? moof.moofStart);
        if ((flags & 1) !== 0) {
          if (p + 8 > boxEnd) return abort('The MP4/MOV tfhd base_data_offset is truncated.');
          baseOff = readU64BE(buf, p);
          if (!Number.isSafeInteger(baseOff)) return abort('The MP4/MOV tfhd base_data_offset exceeds safe integer range.');
          p += 8;
        }
        if (flags & 2) p += 4;
        if (flags & 8) p += 4;
        let defSample = trexDefault.get(tid) ?? 0;
        if (flags & 16) {
          if (p + 4 > boxEnd) return abort('The MP4/MOV tfhd default_sample_size is truncated.');
          defSample = buf.readUInt32BE(p);
          p += 4;
        }
        if (flags & 32) p += 4;
        if (p > boxEnd) return abort('The MP4/MOV tfhd track fragment header is out of bounds.');
        traf.hasTfhd = true;
        traf.baseDataOffset = baseOff;
        traf.cursor = baseOff;
        traf.defaultSampleSize = defSample;
      } else if (moof && traf && boxType === 'trun') {
        if (!traf.hasTfhd || pLen < 8) return abort('The MP4/MOV trun track run is missing tfhd or truncated.');
        const flags = readU24BE(buf, pStart + 1), sampleCount = buf.readUInt32BE(pStart + 4);
        let p = pStart + 8, hasOffset = false, dataOffset = 0;
        if (flags & 1) {
          if (p + 4 > boxEnd) return abort('The MP4/MOV trun data_offset is truncated.');
          dataOffset = buf.readInt32BE(p);
          hasOffset = true;
          p += 4;
        }
        if (flags & 4) p += 4;
        const hasDur = Boolean(flags & 0x100), hasSize = Boolean(flags & 0x200);
        const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
        if (p > boxEnd || (stride > 0 && sampleCount > Math.floor((boxEnd - p) / stride))) return abort('The MP4/MOV trun sample table is truncated.');
        let runBytes = 0;
        if (hasSize) {
          const szOff = hasDur ? 4 : 0;
          for (let i = 0; i < sampleCount; i += 1) runBytes += buf.readUInt32BE(p + i * stride + szOff);
        } else runBytes = sampleCount * traf.defaultSampleSize;
        const runStart = hasOffset ? traf.baseDataOffset + dataOffset : traf.cursor;
        if (!Number.isSafeInteger(runBytes) || !Number.isSafeInteger(runStart) || !Number.isSafeInteger(runStart + runBytes)) {
          return abort('The MP4/MOV trun run extent overflows safe bounds.');
        }
        trunRuns.push({ start: runStart, bytes: runBytes });
        traf.cursor = runStart + runBytes;
        moof.prevTrafDataEnd = traf.cursor;
      }

      if (ISO_CONTAINER_BOXES.has(boxType)) {
        const ok = walk(
          pStart, boxEnd, depth + 1, boxType, inMoov || (depth === 0 && boxType === 'moov'),
          inMvex || (inMoov && !track && boxType === 'mvex'), nextTrack, inMdia || (nextTrack !== null && boxType === 'mdia'),
          inStbl || (nextTrack !== null && inMdia && boxType === 'stbl'), nextMoof, nextTraf,
        );
        if (!ok) return false;
      }
      pos = boxEnd;
    }
    return true;
  };

  if (!walk(0, buf.byteLength, 0, null, false, false, null, false, false, null, null)) return { ok: false, reason: failReason ?? 'The MP4/MOV container structure is invalid.' };
  if (!hasFtyp || !hasMoov || !hasMvhd || !hasHdlr || !hasNonEmptyMdat) return { ok: false, reason: 'The MP4/MOV file is missing required ftyp, moov/mvhd/hdlr, or non-empty mdat boxes.' };
  const mediaTracks = tracks.filter((t) => t.handlerType === 'vide' || t.handlerType === 'soun');
  if ((!hasVideoTrack && !hasAudioTrack) || mediaTracks.length === 0) return { ok: false, reason: 'The MP4/MOV container has no valid audio or video tracks.' };

  if (hasMvex) {
    for (const track of mediaTracks) {
      if (!track.hasStbl || track.stsdEntryCount < 1) return { ok: false, reason: 'The fragmented MP4/MOV media track is missing a valid stbl/stsd box.' };
      if (track.sampleCount > 0 || (track.chunkOffsets?.length ?? 0) > 0) {
        const err = validateIsoTrackSampleTable(track, buf.byteLength, mdatSpans);
        if (err) return { ok: false, reason: err };
      }
    }
    let totalBytes = 0;
    for (const run of trunRuns) {
      if (run.start < 0 || run.start + run.bytes > buf.byteLength) return { ok: false, reason: 'The fragmented MP4/MOV trun extent exceeds file bounds.' };
      if (run.bytes > 0 && !isRangeInsideMdat(run.start, run.bytes, mdatSpans)) return { ok: false, reason: 'The fragmented MP4/MOV trun sample payload lies outside mdat bounds.' };
      totalBytes += run.bytes;
    }
    if (totalBytes <= 0) return { ok: false, reason: 'The fragmented MP4/MOV file contains no sample payload bytes.' };
  } else {
    for (const track of mediaTracks) {
      const err = validateIsoTrackSampleTable(track, buf.byteLength, mdatSpans);
      if (err) return { ok: false, reason: err };
    }
  }
  return { ok: true, majorBrand, hasVideoTrack, hasAudioTrack };
}

function checkModality(info: { hasVideoTrack: boolean; hasAudioTrack: boolean }, label: string, expected?: 'audio' | 'video'): string | null {
  if (expected === 'video' && !info.hasVideoTrack) return `The ${label} file does not contain a video track.`;
  if (expected === 'audio' && (!info.hasAudioTrack || info.hasVideoTrack)) return `The audio ${label} file must contain only audio tracks without video.`;
  return null;
}

export function validateIsoBmffBuffer(buf: Buffer, options?: { expectedModality?: 'audio' | 'video' }): MediaValidationResult {
  const info = inspectIsoBmff(buf);
  if (!info.ok) return info;
  const err = checkModality(info, 'MP4/MOV', options?.expectedModality);
  if (err) return fail(err);
  return okMime(info.hasVideoTrack ? (info.majorBrand === 'qt  ' ? 'video/quicktime' : 'video/mp4') : 'audio/mp4');
}

interface EbmlHeaderRead { id: number; size: number; isUnknownSize: boolean; dataStart: number }

function readEbmlElementHeader(buf: Buffer, pos: number, end: number): EbmlHeaderRead | null {
  const readVint = (offset: number, maxWidth: number, stripMarker: boolean) => {
    if (offset >= end || buf[offset] === 0) return null;
    const first = buf[offset]!;
    let width = 1, mask = 0x80;
    while (width <= maxWidth && (first & mask) === 0) {
      mask >>= 1;
      width += 1;
    }
    if (width > maxWidth || offset + width > end) return null;
    let val = stripMarker ? first & (mask - 1) : first, allOnes = stripMarker && val === mask - 1;
    for (let i = 1; i < width; i += 1) {
      const b = buf[offset + i]!;
      if (b !== 0xff) allOnes = false;
      val = val * 256 + b;
    }
    return { val, width, allOnes };
  };
  const idInfo = readVint(pos, 4, false);
  if (!idInfo) return null;
  const szInfo = readVint(pos + idInfo.width, 8, true);
  if (!szInfo || (!szInfo.allOnes && (!Number.isSafeInteger(szInfo.val) || szInfo.val < 0))) return null;
  return { id: idInfo.val, size: szInfo.allOnes ? 0 : szInfo.val, isUnknownSize: szInfo.allOnes, dataStart: pos + idInfo.width + szInfo.width };
}

function forEachEbmlChild(
  buf: Buffer, start: number, end: number, label: string,
  visit: (child: EbmlHeaderRead, childEnd: number) => string | null,
): string | null {
  for (let pos = start; pos < end;) {
    const child = readEbmlElementHeader(buf, pos, end);
    if (!child || child.isUnknownSize || child.dataStart + child.size > end) return label;
    const childEnd = child.dataStart + child.size;
    const err = visit(child, childEnd);
    if (err) return err;
    pos = childEnd;
  }
  return null;
}

function inspectEbmlWebm(buf: Buffer): { ok: true; hasVideoTrack: boolean; hasAudioTrack: boolean } | { ok: false; reason: string } {
  if (buf.byteLength < 16 || buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) return { ok: false, reason: 'The WebM file is missing an EBML header.' };
  const ebmlHdr = readEbmlElementHeader(buf, 0, buf.byteLength);
  if (!ebmlHdr || ebmlHdr.id !== 0x1a45dfa3 || ebmlHdr.isUnknownSize || ebmlHdr.dataStart + ebmlHdr.size > buf.byteLength) {
    return { ok: false, reason: 'The WebM EBML header element is invalid or truncated.' };
  }
  const ebmlEnd = ebmlHdr.dataStart + ebmlHdr.size;
  let docType = '';
  const hdrErr = forEachEbmlChild(buf, ebmlHdr.dataStart, ebmlEnd, 'The WebM EBML header contains an invalid child element.', (c) => {
    if (c.id === 0x4282) docType = ascii(buf, c.dataStart, c.size).replace(/\0+$/, '');
    return null;
  });
  if (hdrErr) return { ok: false, reason: hdrErr };
  if (docType !== 'webm' && docType !== 'matroska') return { ok: false, reason: 'The EBML DocType must be webm or matroska.' };

  let segHdr: EbmlHeaderRead | null = null;
  for (let pos = ebmlEnd; pos < buf.byteLength;) {
    const top = readEbmlElementHeader(buf, pos, buf.byteLength);
    if (!top) return { ok: false, reason: 'The WebM top-level container structure is invalid.' };
    if (top.id === 0x18538067) {
      segHdr = top;
      break;
    }
    if (top.isUnknownSize || top.dataStart + top.size > buf.byteLength) return { ok: false, reason: 'Invalid top-level WebM EBML element before Segment.' };
    pos = top.dataStart + top.size;
  }
  if (!segHdr) return { ok: false, reason: 'The WebM file is missing a Segment element.' };
  const segEnd = segHdr.isUnknownSize ? buf.byteLength : segHdr.dataStart + segHdr.size;
  if (segEnd > buf.byteLength) return { ok: false, reason: 'The WebM Segment element extends past EOF.' };

  let hasVideoTrack = false, hasAudioTrack = false, hasNonEmptyCluster = false;
  for (let sp = segHdr.dataStart; sp < segEnd;) {
    const child = readEbmlElementHeader(buf, sp, segEnd);
    if (!child) return { ok: false, reason: 'The WebM Segment contains a malformed EBML element.' };
    if (child.isUnknownSize) {
      if (child.id !== 0x1f43b675 || child.dataStart >= segEnd) return { ok: false, reason: 'Unexpected or empty unknown-size element inside WebM Segment.' };
      hasNonEmptyCluster = true;
      break;
    }
    const childEnd = child.dataStart + child.size;
    if (childEnd > segEnd) return { ok: false, reason: 'A WebM Segment element is truncated.' };
    if (child.id === 0x1654ae6b) {
      const trErr = forEachEbmlChild(buf, child.dataStart, childEnd, 'The WebM Tracks list contains a malformed TrackEntry.', (entry, entryEnd) =>
        entry.id !== 0xae ? null : forEachEbmlChild(buf, entry.dataStart, entryEnd, 'A WebM TrackEntry contains a malformed field.', (f) => {
          if (f.id !== 0x83) return null;
          if (f.size < 1 || f.size > 8) return 'The WebM TrackType field has an invalid byte length.';
          let tt = 0;
          for (let i = f.dataStart; i < f.dataStart + f.size; i += 1) tt = tt * 256 + buf[i]!;
          if (tt === 1) hasVideoTrack = true;
          else if (tt === 2) hasAudioTrack = true;
          return null;
        }),
      );
      if (trErr) return { ok: false, reason: trErr };
    } else if (child.id === 0x1f43b675 && child.size > 0) hasNonEmptyCluster = true;
    sp = childEnd;
  }
  return (hasVideoTrack || hasAudioTrack) && hasNonEmptyCluster
    ? { ok: true, hasVideoTrack, hasAudioTrack }
    : { ok: false, reason: 'The WebM container is missing valid audio/video track definitions or media clusters.' };
}

export function validateWebmBuffer(buf: Buffer, options?: { expectedModality?: 'audio' | 'video' }): MediaValidationResult {
  const info = inspectEbmlWebm(buf);
  if (!info.ok) return info;
  const err = checkModality(info, 'WebM', options?.expectedModality);
  return err ? fail(err) : okMime(info.hasVideoTrack ? 'video/webm' : 'audio/webm');
}

const PDF_DELIMS = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0c, 0x00, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);
const isPdfWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c || b === 0x00;

export function validatePdfBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 16 || ascii(buf, 0, 5) !== '%PDF-' || (buf[5] !== 0x31 && buf[5] !== 0x32) || buf[6] !== 0x2e || !isDigit(buf[7]!)) {
    return fail('The PDF file is missing a valid %PDF-1.x or %PDF-2.x header.');
  }
  const eofPos = buf.lastIndexOf('%%EOF');
  if (eofPos === -1 || eofPos < Math.max(8, buf.byteLength - 1024)) {
    return fail('The PDF file is missing a terminating %%EOF trailer within its final 1024 bytes.');
  }
  for (let searchPos = 8; searchPos < eofPos;) {
    const objPos = buf.indexOf('obj', searchPos);
    if (objPos === -1 || objPos >= eofPos) break;
    searchPos = objPos + 3;
    if ((objPos >= 3 && ascii(buf, objPos - 3, 3) === 'end') || searchPos >= eofPos || !PDF_DELIMS.has(buf[searchPos]!)) continue;
    let p = objPos - 1;
    const scanBack = (pred: (b: number) => boolean) => {
      const s = p;
      while (p >= 8 && pred(buf[p]!)) p -= 1;
      return s - p;
    };
    if (scanBack(isPdfWs) === 0 || scanBack(isDigit) === 0 || scanBack(isPdfWs) === 0 || scanBack(isDigit) === 0) continue;
    if (p >= 8 && !PDF_DELIMS.has(buf[p]!)) continue;
    for (let endSearch = searchPos; endSearch < eofPos;) {
      const endPos = buf.indexOf('endobj', endSearch);
      if (endPos === -1 || endPos >= eofPos) break;
      endSearch = endPos + 6;
      if ((endPos === 0 || PDF_DELIMS.has(buf[endPos - 1]!)) && (endSearch === eofPos || PDF_DELIMS.has(buf[endSearch]!))) {
        return okMime('application/pdf');
      }
    }
  }
  return fail('The PDF file contains no valid indirect PDF objects before %%EOF.');
}

export function validateUtf8TextBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength === 0) return fail('The text document must not be empty.');
  if (buf.includes(0x00)) return fail('The text document contains invalid NUL bytes.');
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return okMime();
  } catch {
    return fail('The text document is not valid UTF-8 text.');
  }
}

const MAGIC_PREFIXES: ReadonlyArray<readonly [number, string, string]> = [
  [0, '%PDF-', 'application/pdf'], [0, 'OggS', 'audio/ogg'], [0, 'fLaC', 'audio/flac'],
  [0, 'GIF87a', 'image/gif'], [0, 'GIF89a', 'image/gif'],
];

export function detectRebindMediaMagicMime(buf: Buffer): string | null {
  const len = buf.byteLength;
  for (const [off, sig, mime] of MAGIC_PREFIXES) {
    if (len >= off + sig.length && ascii(buf, off, sig.length) === sig) return mime;
  }
  if (len >= 12 && ascii(buf, 0, 4) === 'RIFF') {
    const form = ascii(buf, 8, 4);
    if (form === 'WAVE') return 'audio/wav';
    if (form === 'WEBP') return 'image/webp';
  }
  if (len >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (len >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (len >= 14 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  if (len >= 8 && ascii(buf, 4, 4) === 'ftyp') {
    const iso = inspectIsoBmff(buf);
    return !iso.ok ? null : iso.hasVideoTrack ? (iso.majorBrand === 'qt  ' ? 'video/quicktime' : 'video/mp4') : iso.hasAudioTrack ? 'audio/mp4' : null;
  }
  if (len >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const webm = inspectEbmlWebm(buf);
    return !webm.ok ? null : webm.hasVideoTrack ? 'video/webm' : webm.hasAudioTrack ? 'audio/webm' : null;
  }
  if ((len >= 3 && ascii(buf, 0, 3) === 'ID3') || (len >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) {
    return validateMp3Buffer(buf).ok ? 'audio/mpeg' : validateAacAdtsBuffer(buf).ok ? 'audio/aac' : null;
  }
  return null;
}

type BufValidator = (buf: Buffer) => MediaValidationResult;
const mapMimes = (validator: BufValidator, mimes: ReadonlyArray<string>): Record<string, BufValidator> =>
  Object.fromEntries(mimes.map((m) => [m, validator]));
const REBIND_VALIDATORS: Record<'image' | 'pdf' | 'audio' | 'video' | 'text', { fallback: string; map: Record<string, BufValidator> }> = {
  image: {
    fallback: 'Unsupported image format.',
    map: {
      'image/png': validatePngBuffer, 'image/jpeg': validateJpegBuffer,
      'image/webp': validateWebpBuffer, 'image/gif': validateGifBuffer,
      ...mapMimes(validateBmpBuffer, ['image/bmp', 'image/x-ms-bmp']),
    },
  },
  pdf: { fallback: 'The uploaded document must be a valid PDF.', map: { 'application/pdf': validatePdfBuffer } },
  audio: {
    fallback: 'The uploaded audio file has an unsupported audio format.',
    map: {
      ...mapMimes(validateMp3Buffer, ['audio/mpeg', 'audio/mp3']),
      ...mapMimes(validateAacAdtsBuffer, ['audio/aac', 'audio/x-aac']),
      ...mapMimes(validateWavBuffer, ['audio/wav', 'audio/x-wav', 'audio/wave']),
      'audio/ogg': validateOggBuffer,
      ...mapMimes(validateFlacBuffer, ['audio/flac', 'audio/x-flac']),
      ...mapMimes((b) => validateIsoBmffBuffer(b, { expectedModality: 'audio' }), ['audio/mp4', 'audio/x-m4a']),
      'audio/webm': (b) => validateWebmBuffer(b, { expectedModality: 'audio' }),
    },
  },
  video: {
    fallback: 'The uploaded video file has an unsupported video format.',
    map: {
      ...mapMimes((b) => validateIsoBmffBuffer(b, { expectedModality: 'video' }), ['video/mp4', 'video/quicktime']),
      'video/webm': (b) => validateWebmBuffer(b, { expectedModality: 'video' }),
    },
  },
  text: {
    fallback: 'The uploaded text file has an unsupported text format.',
    map: mapMimes(validateUtf8TextBuffer, ['text/plain', 'text/markdown', 'text/x-markdown', 'application/markdown', 'text/csv', 'text/tab-separated-values']),
  },
};

export function validateRebindMediaIntegrity(input: {
  expectedMediaFamily: 'image' | 'pdf' | 'audio' | 'video' | 'text';
  mimeType: string;
  buffer: Buffer;
}): MediaValidationResult {
  const cleanMime = input.mimeType.split(';')[0]!.trim().toLowerCase();
  const group = REBIND_VALIDATORS[input.expectedMediaFamily];
  const validator = group.map[cleanMime];
  return validator ? validator(input.buffer) : fail(group.fallback);
}
