import { crc32, inflateSync } from 'node:zlib';

export type MediaValidationResult =
  | { ok: true; detectedMime?: string }
  | { ok: false; reason: string };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

const PNG_LEGAL_BIT_DEPTHS: Record<number, ReadonlyArray<number>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

const PNG_SAMPLES_PER_PIXEL: Record<number, number> = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function isAsciiAlpha4(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const c = buf[offset + i]!;
    const isUpper = c >= 0x41 && c <= 0x5a;
    const isLower = c >= 0x61 && c <= 0x7a;
    if (!isUpper && !isLower) return false;
  }
  return true;
}

export function validatePngBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: 'The PNG file header is missing or truncated.' };
  }

  let offset = 8;
  let chunkIndex = 0;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let hasIhdr = false;
  let hasPlte = false;
  let seenIdat = false;
  let idatClosed = false;
  let foundIend = false;
  const idatChunks: Buffer[] = [];
  let totalIdatBytes = 0;

  while (offset + 12 <= buf.byteLength) {
    const chunkLength = buf.readUInt32BE(offset);
    if (chunkLength > 0x7fffffff) {
      return { ok: false, reason: 'The PNG chunk length is invalid.' };
    }
    if (!isAsciiAlpha4(buf, offset + 4)) {
      return { ok: false, reason: 'The PNG chunk type is invalid.' };
    }
    const chunkType = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const crcOffset = dataEnd;
    const nextOffset = crcOffset + 4;
    if (nextOffset > buf.byteLength) {
      return { ok: false, reason: 'The PNG file is truncated inside a chunk.' };
    }

    const expectedCrc = buf.readUInt32BE(crcOffset);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) {
      return { ok: false, reason: 'The PNG file failed CRC32 integrity verification.' };
    }

    if (chunkIndex === 0) {
      if (chunkType !== 'IHDR' || chunkLength !== 13) {
        return { ok: false, reason: 'The PNG file is missing a valid IHDR header chunk.' };
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!;
      const filterMethod = buf[dataStart + 11]!;
      interlace = buf[dataStart + 12]!;

      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) {
        return { ok: false, reason: 'The PNG image dimensions are invalid.' };
      }
      const allowedDepths = PNG_LEGAL_BIT_DEPTHS[colorType];
      if (!allowedDepths || !allowedDepths.includes(bitDepth)) {
        return { ok: false, reason: 'The PNG color type and bit depth combination is invalid.' };
      }
      if (compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, reason: 'The PNG compression, filter, or interlace method is invalid.' };
      }
      hasIhdr = true;
    } else if (chunkType === 'IHDR') {
      return { ok: false, reason: 'The PNG file contains a duplicate IHDR chunk.' };
    } else if (chunkType === 'PLTE') {
      if (seenIdat) {
        return { ok: false, reason: 'The PNG PLTE palette appears after IDAT image data.' };
      }
      if (colorType === 0 || colorType === 4) {
        return { ok: false, reason: 'Grayscale PNG files must not contain a PLTE palette.' };
      }
      if (chunkLength === 0 || chunkLength % 3 !== 0 || chunkLength > 768) {
        return { ok: false, reason: 'The PNG PLTE palette chunk size is invalid.' };
      }
      hasPlte = true;
    } else if (chunkType === 'IDAT') {
      if (idatClosed) {
        return { ok: false, reason: 'The PNG IDAT chunks are non-contiguous.' };
      }
      if (colorType === 3 && !hasPlte) {
        return { ok: false, reason: 'Indexed-color PNG file is missing a PLTE palette before IDAT.' };
      }
      seenIdat = true;
      if (chunkLength > 0) {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
        totalIdatBytes += chunkLength;
      }
    } else {
      if (seenIdat) {
        idatClosed = true;
      }
      if (chunkType === 'IEND') {
        if (chunkLength !== 0) {
          return { ok: false, reason: 'The PNG IEND trailer must be empty.' };
        }
        foundIend = true;
        break;
      }
    }

    offset = nextOffset;
    chunkIndex += 1;
  }

  if (!hasIhdr || !foundIend || totalIdatBytes === 0) {
    return { ok: false, reason: 'The PNG file is incomplete or missing required IHDR/IDAT/IEND chunks.' };
  }
  if (colorType === 3 && !hasPlte) {
    return { ok: false, reason: 'Indexed-color PNG file is missing a required PLTE chunk.' };
  }

  const samplesPerPixel = PNG_SAMPLES_PER_PIXEL[colorType]!;
  let expectedUncompressedBytes = 0;
  const filterOffsets: number[] = [];

  if (interlace === 0) {
    const rowBytes = 1 + Math.ceil((width * samplesPerPixel * bitDepth) / 8);
    expectedUncompressedBytes = height * rowBytes;
    if (!Number.isSafeInteger(expectedUncompressedBytes) || expectedUncompressedBytes > MAX_PNG_UNCOMPRESSED_BYTES) {
      return { ok: false, reason: 'The PNG image dimensions exceed supported decoder bounds.' };
    }
    for (let y = 0; y < height; y += 1) {
      filterOffsets.push(y * rowBytes);
    }
  } else {
    let cursor = 0;
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      if (width <= x0 || height <= y0) continue;
      const passW = Math.ceil((width - x0) / dx);
      const passH = Math.ceil((height - y0) / dy);
      const rowBytes = 1 + Math.ceil((passW * samplesPerPixel * bitDepth) / 8);
      const passBytes = passH * rowBytes;
      if (!Number.isSafeInteger(cursor + passBytes) || cursor + passBytes > MAX_PNG_UNCOMPRESSED_BYTES) {
        return { ok: false, reason: 'The interlaced PNG image dimensions exceed supported decoder bounds.' };
      }
      for (let y = 0; y < passH; y += 1) {
        filterOffsets.push(cursor + y * rowBytes);
      }
      cursor += passBytes;
    }
    expectedUncompressedBytes = cursor;
  }

  let inflated: Buffer;
  try {
    const idatAll = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks, totalIdatBytes);
    inflated = inflateSync(idatAll, { maxOutputLength: expectedUncompressedBytes + 1 });
  } catch {
    return { ok: false, reason: 'The PNG compressed image data stream is corrupted.' };
  }

  if (inflated.byteLength !== expectedUncompressedBytes) {
    return { ok: false, reason: 'The PNG pixel stream length does not match its declared IHDR dimensions.' };
  }

  for (let i = 0; i < filterOffsets.length; i += 1) {
    if (inflated[filterOffsets[i]!]! > 4) {
      return { ok: false, reason: 'The PNG scanline filter type is invalid.' };
    }
  }

  return { ok: true, detectedMime: 'image/png' };
}

interface JpegHuffmanTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  symbols: Uint8Array;
}

interface JpegFrameComponent {
  id: number;
  h: number;
  v: number;
  qTableId: number;
}

interface JpegFrameInfo {
  sofMarker: number;
  precision: number;
  width: number;
  height: number;
  components: JpegFrameComponent[];
  maxH: number;
  maxV: number;
}

class JpegBitReader {
  public pos: number;
  private bitBuf = 0;
  private bitCount = 0;
  public hitMarker: number | null = null;
  public hitEof = false;

  constructor(private readonly buf: Buffer, startPos: number) {
    this.pos = startPos;
  }

  public discardPaddingBits(): void {
    this.bitCount = 0;
    this.bitBuf = 0;
  }

  public readBit(): number {
    if (this.bitCount === 0) {
      if (!this.fillByte()) return -1;
    }
    this.bitCount -= 1;
    return (this.bitBuf >> this.bitCount) & 1;
  }

  public readBits(count: number): number {
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const bit = this.readBit();
      if (bit < 0) return -1;
      val = (val << 1) | bit;
    }
    return val;
  }

  private fillByte(): boolean {
    if (this.hitMarker !== null || this.hitEof) return false;
    if (this.pos >= this.buf.byteLength) {
      this.hitEof = true;
      return false;
    }
    const byte = this.buf[this.pos++]!;
    if (byte === 0xff) {
      let extraFf = 0;
      while (this.pos < this.buf.byteLength && this.buf[this.pos] === 0xff) {
        this.pos += 1;
        extraFf += 1;
      }
      if (this.pos >= this.buf.byteLength) {
        this.hitEof = true;
        return false;
      }
      const next = this.buf[this.pos++]!;
      if (next === 0x00 && extraFf === 0) {
        this.bitBuf = 0xff;
        this.bitCount = 8;
        return true;
      }
      this.hitMarker = next;
      return false;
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
    const max = table.maxCode[bitLen]!;
    const min = table.minCode[bitLen]!;
    if (max >= 0 && code >= min && code <= max) {
      const symIdx = table.valPtr[bitLen]! + (code - min);
      if (symIdx < 0 || symIdx >= table.symbols.length) return -1;
      return table.symbols[symIdx]!;
    }
  }
  return -1;
}

function decodeBaselineJpegBlock(
  reader: JpegBitReader,
  dcTable: JpegHuffmanTable,
  acTable: JpegHuffmanTable,
): boolean {
  const dcSize = decodeJpegHuffmanSymbol(reader, dcTable);
  if (dcSize < 0 || dcSize > 11) return false;
  if (dcSize > 0) {
    const dcExtra = reader.readBits(dcSize);
    if (dcExtra < 0) return false;
  }

  let k = 1;
  while (k < 64) {
    const rs = decodeJpegHuffmanSymbol(reader, acTable);
    if (rs < 0) return false;
    const run = (rs >> 4) & 0x0f;
    const size = rs & 0x0f;
    if (size === 0) {
      if (run === 0) {
        break;
      }
      if (run === 15) {
        if (k + 16 > 64) return false;
        k += 16;
        continue;
      }
      return false;
    }
    if (size > 10) return false;
    if (k + run >= 64) return false;
    k += run;
    const acExtra = reader.readBits(size);
    if (acExtra < 0) return false;
    k += 1;
  }

  return true;
}

export function validateJpegBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return { ok: false, reason: 'The JPEG file is missing a valid SOI header.' };
  }

  const dqtTables = new Set<number>();
  const dhtTables = new Map<string, JpegHuffmanTable>();
  let frame: JpegFrameInfo | null = null;
  let restartInterval = 0;
  let scanCount = 0;
  let foundEoi = false;
  let pos = 2;

  while (pos < buf.byteLength) {
    if (buf[pos] !== 0xff) {
      return { ok: false, reason: 'The JPEG marker framing is malformed.' };
    }
    while (pos < buf.byteLength && buf[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= buf.byteLength) {
      return { ok: false, reason: 'The JPEG file is truncated at a marker boundary.' };
    }
    const marker = buf[pos++]!;

    if (marker === 0x00 || marker === 0xd8) {
      return { ok: false, reason: 'The JPEG stream contains an unexpected marker.' };
    }
    if (marker === 0xd9) {
      foundEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (pos + 2 > buf.byteLength) {
      return { ok: false, reason: 'The JPEG marker segment header is truncated.' };
    }
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.byteLength) {
      return { ok: false, reason: 'The JPEG marker segment length is out of bounds.' };
    }
    const payload = buf.subarray(pos + 2, pos + segLen);
    pos += segLen;

    if (marker === 0xdb) {
      // DQT
      if (payload.byteLength === 0) {
        return { ok: false, reason: 'The JPEG DQT quantization segment is empty.' };
      }
      let p = 0;
      while (p < payload.byteLength) {
        const pqTq = payload[p++]!;
        const pq = (pqTq >> 4) & 0x0f;
        const tq = pqTq & 0x0f;
        if ((pq !== 0 && pq !== 1) || tq > 3) {
          return { ok: false, reason: 'The JPEG DQT table descriptor is invalid.' };
        }
        const tableBytes = pq === 0 ? 64 : 128;
        if (p + tableBytes > payload.byteLength) {
          return { ok: false, reason: 'The JPEG DQT quantization table is truncated.' };
        }
        dqtTables.add(tq);
        p += tableBytes;
      }
    } else if (marker === 0xc4) {
      // DHT
      if (payload.byteLength === 0) {
        return { ok: false, reason: 'The JPEG DHT Huffman segment is empty.' };
      }
      let p = 0;
      while (p < payload.byteLength) {
        if (p + 17 > payload.byteLength) {
          return { ok: false, reason: 'The JPEG DHT Huffman table header is truncated.' };
        }
        const tcTh = payload[p++]!;
        const tc = (tcTh >> 4) & 0x0f;
        const th = tcTh & 0x0f;
        if ((tc !== 0 && tc !== 1) || th > 3) {
          return { ok: false, reason: 'The JPEG DHT Huffman table class or slot is invalid.' };
        }
        let totalSymbols = 0;
        let kraftSum = 0;
        const counts = new Uint8Array(16);
        for (let i = 0; i < 16; i += 1) {
          const c = payload[p + i]!;
          counts[i] = c;
          totalSymbols += c;
          kraftSum += c * (1 << (15 - i));
        }
        p += 16;
        if (totalSymbols > 256 || kraftSum > 65536 || p + totalSymbols > payload.byteLength) {
          return { ok: false, reason: 'The JPEG DHT Huffman code lengths violate Kraft bounds or are truncated.' };
        }
        const symbols = new Uint8Array(payload.subarray(p, p + totalSymbols));
        p += totalSymbols;

        const minCode = new Int32Array(17).fill(-1);
        const maxCode = new Int32Array(17).fill(-1);
        const valPtr = new Int32Array(17).fill(0);
        let code = 0;
        let symIdx = 0;
        for (let bitLen = 1; bitLen <= 16; bitLen += 1) {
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
      // DRI
      if (segLen !== 4) {
        return { ok: false, reason: 'The JPEG DRI restart interval segment has an invalid length.' };
      }
      restartInterval = payload.readUInt16BE(0);
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // SOF0 / SOF1 / SOF2
      if (frame !== null) {
        return { ok: false, reason: 'The JPEG file contains duplicate start-of-frame markers.' };
      }
      if (payload.byteLength < 6) {
        return { ok: false, reason: 'The JPEG SOF frame header is truncated.' };
      }
      const precision = payload[0]!;
      if (marker === 0xc0 ? precision !== 8 : precision !== 8 && precision !== 12) {
        return { ok: false, reason: 'The JPEG SOF sample precision is unsupported or invalid.' };
      }
      const height = payload.readUInt16BE(1);
      const width = payload.readUInt16BE(3);
      const numComp = payload[5]!;
      if (width === 0 || height === 0) {
        return { ok: false, reason: 'The JPEG SOF image dimensions must be positive.' };
      }
      if (numComp !== 1 && numComp !== 3 && numComp !== 4) {
        return { ok: false, reason: 'The JPEG SOF component count is invalid.' };
      }
      if (payload.byteLength !== 6 + numComp * 3) {
        return { ok: false, reason: 'The JPEG SOF frame segment length does not match component count.' };
      }
      const seenCompIds = new Set<number>();
      const components: JpegFrameComponent[] = [];
      let maxH = 1;
      let maxV = 1;
      for (let i = 0; i < numComp; i += 1) {
        const id = payload[6 + i * 3]!;
        const hv = payload[6 + i * 3 + 1]!;
        const h = (hv >> 4) & 0x0f;
        const v = hv & 0x0f;
        const qTableId = payload[6 + i * 3 + 2]!;
        if (seenCompIds.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || qTableId > 3) {
          return { ok: false, reason: 'The JPEG SOF component parameters are invalid.' };
        }
        seenCompIds.add(id);
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        components.push({ id, h, v, qTableId });
      }
      frame = { sofMarker: marker, precision, width, height, components, maxH, maxV };
    } else if (
      marker === 0xc3 ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return { ok: false, reason: 'The JPEG coding mode is unsupported or invalid.' };
    } else if (marker === 0xda) {
      // SOS
      if (!frame || dqtTables.size === 0) {
        return { ok: false, reason: 'The JPEG SOS scan appeared before valid frame and quantization tables.' };
      }
      if (payload.byteLength < 1) {
        return { ok: false, reason: 'The JPEG SOS scan header is empty.' };
      }
      const ns = payload[0]!;
      if (ns < 1 || ns > frame.components.length || payload.byteLength !== 1 + ns * 2 + 3) {
        return { ok: false, reason: 'The JPEG SOS scan component specification is invalid.' };
      }

      const seenScanComps = new Set<number>();
      const scanComponents: Array<{
        comp: JpegFrameComponent;
        td: number;
        ta: number;
      }> = [];
      for (let i = 0; i < ns; i += 1) {
        const cs = payload[1 + i * 2]!;
        const tdTa = payload[1 + i * 2 + 1]!;
        const td = (tdTa >> 4) & 0x0f;
        const ta = tdTa & 0x0f;
        const comp = frame.components.find((c) => c.id === cs);
        if (!comp || seenScanComps.has(cs) || td > 3 || ta > 3 || !dqtTables.has(comp.qTableId)) {
          return { ok: false, reason: 'The JPEG SOS scan references missing components or quantization tables.' };
        }
        seenScanComps.add(cs);
        scanComponents.push({ comp, td, ta });
      }

      const ss = payload[1 + ns * 2]!;
      const se = payload[1 + ns * 2 + 1]!;
      const ahAl = payload[1 + ns * 2 + 2]!;
      const ah = (ahAl >> 4) & 0x0f;
      const al = ahAl & 0x0f;

      if (frame.sofMarker === 0xc0) {
        if (ss !== 0 || se !== 63 || ah !== 0 || al !== 0) {
          return { ok: false, reason: 'The baseline JPEG SOS spectral selection parameters are invalid.' };
        }
        for (const sc of scanComponents) {
          if (!dhtTables.has(`0:${sc.td}`) || !dhtTables.has(`1:${sc.ta}`)) {
            return { ok: false, reason: 'The baseline JPEG SOS scan references missing Huffman tables.' };
          }
        }

        let totalMcus = 0;
        if (ns === 1) {
          const comp = scanComponents[0]!.comp;
          const compWidth = Math.ceil((frame.width * comp.h) / frame.maxH);
          const compHeight = Math.ceil((frame.height * comp.v) / frame.maxV);
          const blocksX = Math.ceil(compWidth / 8);
          const blocksY = Math.ceil(compHeight / 8);
          totalMcus = blocksX * blocksY;
        } else {
          const mcusX = Math.ceil(frame.width / (frame.maxH * 8));
          const mcusY = Math.ceil(frame.height / (frame.maxV * 8));
          totalMcus = mcusX * mcusY;
        }

        const reader = new JpegBitReader(buf, pos);
        let rstCount = 0;
        for (let mcuIdx = 0; mcuIdx < totalMcus; mcuIdx += 1) {
          if (ns === 1) {
            const sc = scanComponents[0]!;
            const dcTable = dhtTables.get(`0:${sc.td}`)!;
            const acTable = dhtTables.get(`1:${sc.ta}`)!;
            if (!decodeBaselineJpegBlock(reader, dcTable, acTable)) {
              return { ok: false, reason: 'The baseline JPEG Huffman entropy bitstream is corrupted or truncated.' };
            }
          } else {
            for (const sc of scanComponents) {
              const dcTable = dhtTables.get(`0:${sc.td}`)!;
              const acTable = dhtTables.get(`1:${sc.ta}`)!;
              const blockCount = sc.comp.h * sc.comp.v;
              for (let b = 0; b < blockCount; b += 1) {
                if (!decodeBaselineJpegBlock(reader, dcTable, acTable)) {
                  return { ok: false, reason: 'The baseline JPEG Huffman entropy bitstream is corrupted or truncated.' };
                }
              }
            }
          }

          if (restartInterval > 0 && mcuIdx + 1 < totalMcus && (mcuIdx + 1) % restartInterval === 0) {
            reader.discardPaddingBits();
            let p = reader.pos;
            if (p >= buf.byteLength || buf[p] !== 0xff) {
              return { ok: false, reason: 'The JPEG entropy stream is missing an expected restart marker.' };
            }
            while (p < buf.byteLength && buf[p] === 0xff) {
              p += 1;
            }
            if (p >= buf.byteLength || buf[p] !== 0xd0 + (rstCount & 7)) {
              return { ok: false, reason: 'The JPEG restart marker sequence is invalid or misaligned.' };
            }
            reader.pos = p + 1;
            rstCount += 1;
          }
        }

        reader.discardPaddingBits();
        if (reader.pos >= buf.byteLength || buf[reader.pos] !== 0xff) {
          return { ok: false, reason: 'The baseline JPEG entropy scan did not terminate cleanly at a marker.' };
        }
        let checkPos = reader.pos;
        while (checkPos < buf.byteLength && buf[checkPos] === 0xff) {
          checkPos += 1;
        }
        if (checkPos >= buf.byteLength || buf[checkPos] === 0x00) {
          return { ok: false, reason: 'The baseline JPEG entropy scan ended with trailing non-marker bytes.' };
        }
        pos = reader.pos;
      } else {
        // SOF1 / SOF2
        if (frame.sofMarker === 0xc1) {
          if (ss !== 0 || se !== 63 || ah !== 0 || al !== 0) {
            return { ok: false, reason: 'The extended JPEG SOS spectral selection parameters are invalid.' };
          }
          for (const sc of scanComponents) {
            if (!dhtTables.has(`0:${sc.td}`) || !dhtTables.has(`1:${sc.ta}`)) {
              return { ok: false, reason: 'The extended JPEG SOS scan references missing Huffman tables.' };
            }
          }
        } else {
          if (ss > se || se > 63 || ah > 13 || al > 13) {
            return { ok: false, reason: 'The progressive JPEG SOS spectral selection parameters are invalid.' };
          }
          if (ss === 0) {
            if (se !== 0) {
              return { ok: false, reason: 'The progressive JPEG DC scan must specify Se=0.' };
            }
            if (ah === 0) {
              for (const sc of scanComponents) {
                if (!dhtTables.has(`0:${sc.td}`)) {
                  return { ok: false, reason: 'The progressive JPEG DC scan references a missing Huffman table.' };
                }
              }
            }
          } else {
            if (ns !== 1) {
              return { ok: false, reason: 'The progressive JPEG AC scan must be non-interleaved.' };
            }
            if (!dhtTables.has(`1:${scanComponents[0]!.ta}`)) {
              return { ok: false, reason: 'The progressive JPEG AC scan references a missing Huffman table.' };
            }
          }
        }

        const scanStart = pos;
        let foundNextMarker = false;
        while (pos < buf.byteLength) {
          if (buf[pos] !== 0xff) {
            pos += 1;
            continue;
          }
          if (pos + 1 >= buf.byteLength) {
            return { ok: false, reason: 'The JPEG entropy stream was truncated at EOF.' };
          }
          const next = buf[pos + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            pos += 2;
            continue;
          }
          if (next === 0xff) {
            pos += 1;
            continue;
          }
          if (pos === scanStart) {
            return { ok: false, reason: 'The JPEG entropy scan contains zero bytes.' };
          }
          foundNextMarker = true;
          break;
        }
        if (!foundNextMarker) {
          return { ok: false, reason: 'The JPEG entropy stream reached EOF without a terminating marker.' };
        }
      }

      scanCount += 1;
    }
  }

  if (!foundEoi || !frame || scanCount < 1 || dqtTables.size < 1) {
    return { ok: false, reason: 'The JPEG file is incomplete or missing required frame, scan, or EOI markers.' };
  }

  return { ok: true, detectedMime: 'image/jpeg' };
}

function validateVp8KeyframeChunk(chunk: Buffer): boolean {
  if (chunk.byteLength < 10) return false;
  const frameTag = chunk[0]! | (chunk[1]! << 8) | (chunk[2]! << 16);
  const isKeyframe = (frameTag & 0x01) === 0;
  const firstPartSize = frameTag >>> 5;
  if (!isKeyframe) return false;
  if (chunk[3] !== 0x9d || chunk[4] !== 0x01 || chunk[5] !== 0x2a) return false;
  const width = chunk.readUInt16LE(6) & 0x3fff;
  const height = chunk.readUInt16LE(8) & 0x3fff;
  if (width === 0 || height === 0) return false;
  return 10 + firstPartSize <= chunk.byteLength;
}

const VP8L_MAX_DIMENSION = 16384;
const VP8L_MAX_PIXELS = 64_000_000;
const VP8L_CODE_LENGTH_ORDER = [
  17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
] as const;

const VP8L_DISTANCE_MAP: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 0], [1, 1], [-1, 1], [0, 2], [2, 0], [1, 2], [-1, 2],
  [2, 1], [-2, 1], [2, 2], [-2, 2], [0, 3], [3, 0], [1, 3], [-1, 3],
  [3, 1], [-3, 1], [2, 3], [-2, 3], [3, 2], [-3, 2], [0, 4], [4, 0],
  [1, 4], [-1, 4], [4, 1], [-4, 1], [3, 3], [-3, 3], [2, 4], [-2, 4],
  [4, 2], [-4, 2], [0, 5], [3, 4], [-3, 4], [4, 3], [-4, 3], [5, 0],
  [1, 5], [-1, 5], [5, 1], [-5, 1], [2, 5], [-2, 5], [5, 2], [-5, 2],
  [4, 4], [-4, 4], [3, 5], [-3, 5], [5, 3], [-5, 3], [0, 6], [6, 0],
  [1, 6], [-1, 6], [6, 1], [-6, 1], [2, 6], [-2, 6], [6, 2], [-6, 2],
  [4, 5], [-4, 5], [5, 4], [-5, 4], [3, 6], [-3, 6], [6, 3], [-6, 3],
  [0, 7], [7, 0], [1, 7], [-1, 7], [5, 5], [-5, 5], [7, 1], [-7, 1],
  [4, 6], [-4, 6], [6, 4], [-6, 4], [2, 7], [-2, 7], [7, 2], [-7, 2],
  [3, 7], [-3, 7], [7, 3], [-7, 3], [5, 6], [-5, 6], [6, 5], [-6, 5],
  [8, 0], [4, 7], [-4, 7], [7, 4], [-7, 4], [8, 1], [8, 2], [6, 6],
  [-6, 6], [8, 3], [5, 7], [-5, 7], [7, 5], [-7, 5], [8, 4], [6, 7],
  [-6, 7], [7, 6], [-7, 6], [8, 5], [7, 7], [-7, 7], [8, 6], [8, 7],
];

class Vp8lBitReader {
  private bytePos = 5;
  private bitBuf = 0;
  private bitCount = 0;
  public error = false;

  constructor(private readonly buf: Buffer) {}

  public readBit(): number {
    if (this.error) return 0;
    if (this.bitCount === 0) {
      if (this.bytePos >= this.buf.byteLength) {
        this.error = true;
        return 0;
      }
      this.bitBuf = this.buf[this.bytePos++]!;
      this.bitCount = 8;
    }
    const bit = this.bitBuf & 1;
    this.bitBuf >>>= 1;
    this.bitCount -= 1;
    return bit;
  }

  public readBits(count: number): number {
    if (this.error || count === 0) return 0;
    while (this.bitCount < count) {
      if (this.bytePos >= this.buf.byteLength) {
        this.error = true;
        return 0;
      }
      this.bitBuf |= this.buf[this.bytePos++]! << this.bitCount;
      this.bitCount += 8;
    }
    const val = this.bitBuf & ((1 << count) - 1);
    this.bitBuf >>>= count;
    this.bitCount -= count;
    return val;
  }
}

type Vp8lPrefixTree =
  | { single: number }
  | { single?: undefined; left: Int32Array; right: Int32Array; sym: Int32Array };

function buildVp8lPrefixTree(lengths: Uint8Array): Vp8lPrefixTree | null {
  const counts = new Int32Array(16);
  let maxBits = 0;
  let nonZeroCount = 0;
  let singleSym = -1;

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
  if (nonZeroCount === 1) {
    if (lengths[singleSym]! !== 1) return null;
    return { single: singleSym };
  }

  let kraftSum = 0;
  for (let len = 1; len <= maxBits; len += 1) {
    kraftSum += counts[len]! << (maxBits - len);
  }
  if (kraftSum !== 1 << maxBits) return null;

  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    code = (code + counts[bits - 1]!) << 1;
    nextCode[bits] = code;
  }

  const maxNodes = nonZeroCount * 2;
  const left = new Int32Array(maxNodes).fill(-1);
  const right = new Int32Array(maxNodes).fill(-1);
  const sym = new Int32Array(maxNodes).fill(-1);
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
        next = nodeCount;
        nodeCount += 1;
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
    const isFirst8Bits = br.readBit();
    const sym0 = br.readBits(isFirst8Bits === 1 ? 8 : 1);
    if (br.error || sym0 >= alphabetSize) return null;
    if (numSymbols === 1) {
      return { single: sym0 };
    }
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
  for (let i = 0; i < numCodeLengths; i += 1) {
    codeLengthCodeLengths[VP8L_CODE_LENGTH_ORDER[i]!] = br.readBits(3);
  }
  if (br.error) return null;

  const codeLengthTree = buildVp8lPrefixTree(codeLengthCodeLengths);
  if (!codeLengthTree) return null;

  const useLength = br.readBit();
  let remainingSymbols = alphabetSize;
  if (useLength === 1) {
    const lengthNBits = 2 + 2 * br.readBits(3);
    remainingSymbols = 2 + br.readBits(lengthNBits);
    if (br.error || remainingSymbols > alphabetSize) return null;
  }
  if (br.error) return null;

  const lengths = new Uint8Array(alphabetSize);
  let prevCodeLen = 8;
  let s = 0;
  while (s < alphabetSize) {
    if (remainingSymbols === 0) break;
    remainingSymbols -= 1;
    const sym = readVp8lSymbol(br, codeLengthTree);
    if (sym < 0 || br.error) return null;
    if (sym < 16) {
      lengths[s++] = sym;
      if (sym > 0) prevCodeLen = sym;
    } else if (sym === 16) {
      const repeat = br.readBits(2) + 3;
      if (br.error || s + repeat > alphabetSize) return null;
      for (let k = 0; k < repeat; k += 1) {
        lengths[s++] = prevCodeLen;
      }
    } else if (sym === 17) {
      const repeat = br.readBits(3) + 3;
      if (br.error || s + repeat > alphabetSize) return null;
      s += repeat;
    } else {
      const repeat = br.readBits(7) + 11;
      if (br.error || s + repeat > alphabetSize) return null;
      s += repeat;
    }
  }

  return buildVp8lPrefixTree(lengths);
}

type Vp8lPrefixGroup = readonly [
  Vp8lPrefixTree,
  Vp8lPrefixTree,
  Vp8lPrefixTree,
  Vp8lPrefixTree,
  Vp8lPrefixTree,
];

function decodeVp8lImageStream(
  br: Vp8lBitReader,
  width: number,
  height: number,
  isPrimary: boolean,
  needPixels: true,
  depth: number,
): Uint32Array | null;
function decodeVp8lImageStream(
  br: Vp8lBitReader,
  width: number,
  height: number,
  isPrimary: boolean,
  needPixels: false,
  depth: number,
): boolean;
function decodeVp8lImageStream(
  br: Vp8lBitReader,
  width: number,
  height: number,
  isPrimary: boolean,
  needPixels: boolean,
  depth: number,
): Uint32Array | boolean | null {
  if (depth > 4 || width < 1 || height < 1) {
    return needPixels ? null : false;
  }

  let curW = width;
  if (isPrimary) {
    let usedTransforms = 0;
    let transformCount = 0;
    while (br.readBit() === 1) {
      if (br.error || transformCount >= 4) return needPixels ? null : false;
      const transformType = br.readBits(2);
      if (br.error || (usedTransforms & (1 << transformType)) !== 0) {
        return needPixels ? null : false;
      }
      usedTransforms |= 1 << transformType;
      transformCount += 1;

      if (transformType === 0 || transformType === 1) {
        const sizeBits = br.readBits(3) + 2;
        if (br.error) return needPixels ? null : false;
        const blockW = Math.ceil(curW / (1 << sizeBits));
        const blockH = Math.ceil(height / (1 << sizeBits));
        if (!decodeVp8lImageStream(br, blockW, blockH, false, false, depth + 1)) {
          return needPixels ? null : false;
        }
      } else if (transformType === 3) {
        const colorTableSize = br.readBits(8) + 1;
        if (br.error) return needPixels ? null : false;
        const widthBits =
          colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0;
        if (!decodeVp8lImageStream(br, colorTableSize, 1, false, false, depth + 1)) {
          return needPixels ? null : false;
        }
        curW = Math.ceil(curW / (1 << widthBits));
      }
    }
    if (br.error) return needPixels ? null : false;
  }

  const useCache = br.readBit();
  let cacheBits = 0;
  if (useCache === 1) {
    cacheBits = br.readBits(4);
    if (br.error || cacheBits < 1 || cacheBits > 11) {
      return needPixels ? null : false;
    }
  }
  const cacheSize = cacheBits > 0 ? 1 << cacheBits : 0;

  let huffBits = 0;
  let entropyW = 0;
  let entropyPixels: Uint32Array | null = null;
  let numGroups = 1;

  if (isPrimary && br.readBit() === 1) {
    huffBits = br.readBits(3) + 2;
    if (br.error) return needPixels ? null : false;
    entropyW = Math.ceil(curW / (1 << huffBits));
    const entropyH = Math.ceil(height / (1 << huffBits));
    entropyPixels = decodeVp8lImageStream(br, entropyW, entropyH, false, true, depth + 1);
    if (!entropyPixels) return needPixels ? null : false;
    let maxGroup = 0;
    for (let i = 0; i < entropyPixels.length; i += 1) {
      const groupId = (entropyPixels[i]! >>> 8) & 0xffff;
      if (groupId > maxGroup) maxGroup = groupId;
    }
    numGroups = maxGroup + 1;
    if (numGroups > 65536) return needPixels ? null : false;
  }
  if (br.error) return needPixels ? null : false;

  const groups: Vp8lPrefixGroup[] = [];
  for (let g = 0; g < numGroups; g += 1) {
    const tGreen = readVp8lPrefixCode(br, 256 + 24 + cacheSize);
    const tRed = readVp8lPrefixCode(br, 256);
    const tBlue = readVp8lPrefixCode(br, 256);
    const tAlpha = readVp8lPrefixCode(br, 256);
    const tDist = readVp8lPrefixCode(br, 40);
    if (!tGreen || !tRed || !tBlue || !tAlpha || !tDist || br.error) {
      return needPixels ? null : false;
    }
    groups.push([tGreen, tRed, tBlue, tAlpha, tDist]);
  }

  const totalPixels = curW * height;
  if (!Number.isSafeInteger(totalPixels) || totalPixels < 1 || totalPixels > VP8L_MAX_PIXELS) {
    return needPixels ? null : false;
  }

  const pixels = needPixels ? new Uint32Array(totalPixels) : null;
  const cache = needPixels && cacheSize > 0 ? new Uint32Array(cacheSize) : null;

  // Fast path for single-group constant-symbol streams (avoids O(width * height) zero-bit loops)
  if (numGroups === 1) {
    const g0 = groups[0]!;
    if (
      g0[0].single !== undefined &&
      g0[0].single < 256 &&
      g0[1].single !== undefined &&
      g0[2].single !== undefined &&
      g0[3].single !== undefined
    ) {
      const argb =
        ((g0[3].single << 24) | (g0[1].single << 16) | (g0[0].single << 8) | g0[2].single) >>> 0;
      if (pixels) {
        pixels.fill(argb);
        return pixels;
      }
      return true;
    }
    if (!needPixels && g0[0].single !== undefined && g0[0].single >= 280) {
      const cacheIdx = g0[0].single - 280;
      return cacheIdx < cacheSize;
    }
  }

  let px = 0;
  while (px < totalPixels) {
    let groupIdx = 0;
    if (entropyPixels) {
      const x = px % curW;
      const y = Math.floor(px / curW);
      groupIdx = (entropyPixels[(y >> huffBits) * entropyW + (x >> huffBits)]! >>> 8) & 0xffff;
    }
    const group = groups[groupIdx]!;
    const green = readVp8lSymbol(br, group[0]);
    if (green < 0 || br.error) return needPixels ? null : false;

    if (green < 256) {
      const red = readVp8lSymbol(br, group[1]);
      const blue = readVp8lSymbol(br, group[2]);
      const alpha = readVp8lSymbol(br, group[3]);
      if (red < 0 || blue < 0 || alpha < 0 || br.error) {
        return needPixels ? null : false;
      }
      if (pixels) {
        const argb = ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
        pixels[px] = argb;
        if (cache) {
          cache[Math.imul(argb, 0x1e35a7bd) >>> (32 - cacheBits)] = argb;
        }
      }
      px += 1;
    } else if (green < 280) {
      const lenCode = green - 256;
      const lenExtra = lenCode < 4 ? 0 : (lenCode - 2) >> 1;
      const copyLength =
        lenCode < 4 ? lenCode + 1 : ((2 + (lenCode & 1)) << lenExtra) + br.readBits(lenExtra) + 1;
      const distCode = readVp8lSymbol(br, group[4]);
      if (distCode < 0 || br.error) return needPixels ? null : false;
      const distExtra = distCode < 4 ? 0 : (distCode - 2) >> 1;
      const distRaw =
        distCode < 4 ? distCode + 1 : ((2 + (distCode & 1)) << distExtra) + br.readBits(distExtra) + 1;
      if (br.error) return needPixels ? null : false;

      let dist = distRaw;
      if (distRaw <= 120) {
        const [dx, dy] = VP8L_DISTANCE_MAP[distRaw - 1]!;
        dist = dy * curW + dx;
        if (dist < 1) dist = 1;
      } else {
        dist = distRaw - 120;
      }

      if (dist > px || px + copyLength > totalPixels) {
        return needPixels ? null : false;
      }

      if (pixels) {
        for (let i = 0; i < copyLength; i += 1) {
          const argb = pixels[px - dist + i]!;
          pixels[px + i] = argb;
          if (cache) {
            cache[Math.imul(argb, 0x1e35a7bd) >>> (32 - cacheBits)] = argb;
          }
        }
      }
      px += copyLength;
    } else {
      const cacheIdx = green - 280;
      if (cacheIdx >= cacheSize) return needPixels ? null : false;
      if (pixels) {
        pixels[px] = cache![cacheIdx]!;
      }
      px += 1;
    }
  }

  return pixels ?? true;
}

function validateVp8lChunk(chunk: Buffer): boolean {
  if (chunk.byteLength <= 5 || chunk[0] !== 0x2f) return false;
  const bits = chunk.readUInt32LE(1);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  const version = (bits >>> 29) & 0x07;
  if (
    version !== 0 ||
    width < 1 ||
    height < 1 ||
    width > VP8L_MAX_DIMENSION ||
    height > VP8L_MAX_DIMENSION ||
    width * height > VP8L_MAX_PIXELS
  ) {
    return false;
  }
  const br = new Vp8lBitReader(chunk);
  return decodeVp8lImageStream(br, width, height, true, false, 0) && !br.error;
}

function validateAnmfChunk(chunk: Buffer): boolean {
  if (chunk.byteLength < 16) return false;
  const frameWidth = (chunk[6]! | (chunk[7]! << 8) | (chunk[8]! << 16)) + 1;
  const frameHeight = (chunk[9]! | (chunk[10]! << 8) | (chunk[11]! << 16)) + 1;
  if (frameWidth <= 0 || frameHeight <= 0) return false;

  let offset = 16;
  let hasValidFramePayload = false;
  while (offset < chunk.byteLength) {
    if (offset + 8 > chunk.byteLength) return false;
    const subId = chunk.subarray(offset, offset + 4).toString('ascii');
    const subSize = chunk.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + subSize;
    if (dataEnd > chunk.byteLength) return false;
    const subData = chunk.subarray(dataStart, dataEnd);
    if (subId === 'VP8 ') {
      if (!validateVp8KeyframeChunk(subData)) return false;
      hasValidFramePayload = true;
    } else if (subId === 'VP8L') {
      if (!validateVp8lChunk(subData)) return false;
      hasValidFramePayload = true;
    }
    offset = dataEnd + (subSize & 1);
  }
  return hasValidFramePayload;
}

export function validateWebpBuffer(buf: Buffer): MediaValidationResult {
  if (
    buf.byteLength < 20 ||
    buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buf.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return { ok: false, reason: 'The WebP file is missing a valid RIFF/WEBP header.' };
  }

  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 4 || 8 + riffSize > buf.byteLength) {
    return { ok: false, reason: 'The WebP RIFF container size is invalid or truncated.' };
  }
  const riffEnd = 8 + riffSize;

  let offset = 12;
  let hasSimpleFrame = false;
  let hasVp8x = false;
  let hasExtendedPayload = false;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      return { ok: false, reason: 'The WebP chunk header is truncated.' };
    }
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > riffEnd) {
      return { ok: false, reason: 'The WebP chunk payload extends past container bounds.' };
    }

    const payload = buf.subarray(dataStart, dataEnd);
    if (chunkId === 'VP8 ') {
      if (!validateVp8KeyframeChunk(payload)) {
        return { ok: false, reason: 'The WebP VP8 bitstream header is invalid or truncated.' };
      }
      if (hasVp8x) {
        hasExtendedPayload = true;
      } else {
        hasSimpleFrame = true;
      }
    } else if (chunkId === 'VP8L') {
      if (!validateVp8lChunk(payload)) {
        return { ok: false, reason: 'The WebP VP8L lossless bitstream header is invalid.' };
      }
      if (hasVp8x) {
        hasExtendedPayload = true;
      } else {
        hasSimpleFrame = true;
      }
    } else if (chunkId === 'VP8X') {
      if (payload.byteLength !== 10) {
        return { ok: false, reason: 'The WebP VP8X extended header must be 10 bytes.' };
      }
      const canvasW = (payload[4]! | (payload[5]! << 8) | (payload[6]! << 16)) + 1;
      const canvasH = (payload[7]! | (payload[8]! << 8) | (payload[9]! << 16)) + 1;
      if (canvasW <= 0 || canvasH <= 0) {
        return { ok: false, reason: 'The WebP VP8X canvas dimensions are invalid.' };
      }
      hasVp8x = true;
    } else if (chunkId === 'ANMF') {
      if (!hasVp8x || !validateAnmfChunk(payload)) {
        return { ok: false, reason: 'The WebP ANMF animation frame chunk is invalid.' };
      }
      hasExtendedPayload = true;
    }

    offset = dataEnd + (chunkSize & 1);
  }

  if (hasVp8x ? !hasExtendedPayload : !hasSimpleFrame) {
    return { ok: false, reason: 'The WebP container is missing valid VP8, VP8L, or ANMF image frames.' };
  }

  return { ok: true, detectedMime: 'image/webp' };
}

function skipGifSubBlocks(
  buf: Buffer,
  startPos: number,
): { ok: true; nextPos: number; totalDataBytes: number } | { ok: false } {
  let pos = startPos;
  let totalDataBytes = 0;
  while (pos < buf.byteLength) {
    const blockSize = buf[pos++]!;
    if (blockSize === 0) {
      return { ok: true, nextPos: pos, totalDataBytes };
    }
    if (pos + blockSize > buf.byteLength) {
      return { ok: false };
    }
    totalDataBytes += blockSize;
    pos += blockSize;
  }
  return { ok: false };
}

export function validateGifBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 14) {
    return { ok: false, reason: 'The GIF file is too short to be valid.' };
  }
  const sig = buf.subarray(0, 6).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') {
    return { ok: false, reason: 'The GIF signature header is missing or invalid.' };
  }

  const screenWidth = buf.readUInt16LE(6);
  const screenHeight = buf.readUInt16LE(8);
  if (screenWidth === 0 || screenHeight === 0) {
    return { ok: false, reason: 'The GIF logical screen dimensions must be positive.' };
  }

  const packed = buf[10]!;
  const hasGct = (packed & 0x80) !== 0;
  const gctBytes = hasGct ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  let pos = 13 + gctBytes;
  if (pos > buf.byteLength) {
    return { ok: false, reason: 'The GIF global color table is truncated.' };
  }

  let imageCount = 0;
  let foundTrailer = false;

  while (pos < buf.byteLength) {
    const introducer = buf[pos++]!;
    if (introducer === 0x3b) {
      foundTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      if (pos >= buf.byteLength) {
        return { ok: false, reason: 'The GIF extension block is truncated.' };
      }
      pos += 1; // extension label
      const sub = skipGifSubBlocks(buf, pos);
      if (!sub.ok) {
        return { ok: false, reason: 'The GIF extension sub-block stream is truncated.' };
      }
      pos = sub.nextPos;
    } else if (introducer === 0x2c) {
      if (pos + 9 > buf.byteLength) {
        return { ok: false, reason: 'The GIF image descriptor is truncated.' };
      }
      const imgWidth = buf.readUInt16LE(pos + 4);
      const imgHeight = buf.readUInt16LE(pos + 6);
      if (imgWidth === 0 || imgHeight === 0) {
        return { ok: false, reason: 'The GIF frame dimensions must be positive.' };
      }
      const imgPacked = buf[pos + 8]!;
      const hasLct = (imgPacked & 0x80) !== 0;
      const lctBytes = hasLct ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0;
      pos += 9 + lctBytes;
      if (pos >= buf.byteLength) {
        return { ok: false, reason: 'The GIF local color table or image stream is truncated.' };
      }
      const lzwMinCodeSize = buf[pos++]!;
      if (lzwMinCodeSize < 2 || lzwMinCodeSize > 11) {
        return { ok: false, reason: 'The GIF LZW minimum code size is invalid.' };
      }
      const lzwSub = skipGifSubBlocks(buf, pos);
      if (!lzwSub.ok || lzwSub.totalDataBytes === 0) {
        return { ok: false, reason: 'The GIF LZW image data stream is empty or truncated.' };
      }
      pos = lzwSub.nextPos;
      imageCount += 1;
    } else {
      return { ok: false, reason: 'The GIF stream contains an unrecognized block marker.' };
    }
  }

  if (!foundTrailer || imageCount < 1) {
    return { ok: false, reason: 'The GIF file is missing image data or a terminating trailer.' };
  }

  return { ok: true, detectedMime: 'image/gif' };
}

export function validateBmpBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) {
    return { ok: false, reason: 'The BMP file is truncated or missing a BM header.' };
  }

  const bfSize = buf.readUInt32LE(2);
  const bfOffBits = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  if (bfSize < 54 || bfSize > buf.byteLength) {
    return { ok: false, reason: 'The BMP file size header exceeds or mismatches the buffer length.' };
  }
  if (bfOffBits < 54 || bfOffBits >= bfSize) {
    return { ok: false, reason: 'The BMP pixel data offset is out of bounds.' };
  }
  if (dibSize < 40 || 14 + dibSize > bfOffBits) {
    return { ok: false, reason: 'The BMP DIB header size is invalid.' };
  }

  const width = buf.readInt32LE(18);
  const height = buf.readInt32LE(22);
  const planes = buf.readUInt16LE(26);
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);

  if (width <= 0 || height === 0) {
    return { ok: false, reason: 'The BMP image dimensions are invalid.' };
  }
  if (planes !== 1) {
    return { ok: false, reason: 'The BMP color plane count must be 1.' };
  }
  if (bpp !== 1 && bpp !== 4 && bpp !== 8 && bpp !== 16 && bpp !== 24 && bpp !== 32) {
    return { ok: false, reason: 'The BMP bits-per-pixel value is invalid.' };
  }

  if (compression === 0 || compression === 3) {
    const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
    const pixelBytes = rowStride * Math.abs(height);
    if (!Number.isSafeInteger(pixelBytes) || bfOffBits + pixelBytes > bfSize) {
      return { ok: false, reason: 'The BMP pixel array is truncated relative to its dimensions.' };
    }
  }

  return { ok: true, detectedMime: 'image/bmp' };
}

function skipLeadingId3v2Tags(buf: Buffer): { ok: true; offset: number } | { ok: false; reason: string } {
  let offset = 0;
  let tagCount = 0;
  while (
    tagCount < 4 &&
    offset + 10 <= buf.byteLength &&
    buf[offset] === 0x49 &&
    buf[offset + 1] === 0x44 &&
    buf[offset + 2] === 0x33
  ) {
    const major = buf[offset + 3]!;
    const revision = buf[offset + 4]!;
    const flags = buf[offset + 5]!;
    if (major < 2 || major > 4 || revision === 0xff) {
      return { ok: false, reason: 'The ID3v2 metadata tag header is invalid.' };
    }
    if (
      (major === 2 && (flags & 0x3f) !== 0) ||
      (major === 3 && (flags & 0x1f) !== 0) ||
      (major === 4 && (flags & 0x0f) !== 0)
    ) {
      return { ok: false, reason: 'The ID3v2 metadata tag flags are invalid.' };
    }
    const b6 = buf[offset + 6]!;
    const b7 = buf[offset + 7]!;
    const b8 = buf[offset + 8]!;
    const b9 = buf[offset + 9]!;
    if (b6 >= 0x80 || b7 >= 0x80 || b8 >= 0x80 || b9 >= 0x80) {
      return { ok: false, reason: 'The ID3v2 tag size is not syncsafe.' };
    }
    const tagSize = (b6 << 21) | (b7 << 14) | (b8 << 7) | b9;
    const footerBytes = major === 4 && (flags & 0x10) !== 0 ? 10 : 0;
    const totalTagBytes = 10 + tagSize + footerBytes;
    if (offset + totalTagBytes > buf.byteLength) {
      return { ok: false, reason: 'The ID3v2 metadata tag is truncated.' };
    }
    offset += totalTagBytes;
    tagCount += 1;
  }

  while (offset < buf.byteLength && buf[offset] === 0x00) {
    offset += 1;
  }

  return { ok: true, offset };
}

const MP3_BITRATE_V1_L1 = [0, 32000, 64000, 96000, 128000, 160000, 192000, 224000, 256000, 288000, 320000, 352000, 384000, 416000, 448000, 0];
const MP3_BITRATE_V1_L2 = [0, 32000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 160000, 192000, 224000, 256000, 320000, 384000, 0];
const MP3_BITRATE_V1_L3 = [0, 32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 160000, 192000, 224000, 256000, 320000, 0];
const MP3_BITRATE_V2_L1 = [0, 32000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 144000, 160000, 176000, 192000, 224000, 256000, 0];
const MP3_BITRATE_V2_L23 = [0, 8000, 16000, 24000, 32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 144000, 160000, 0];

const MP3_SAMPLE_RATES: Record<number, readonly [number, number, number]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

interface ParsedMpegFrame {
  versionBits: number;
  layerBits: number;
  hasCrc: boolean;
  channelMode: number;
  frameLength: number;
}

function parseMpegAudioFrameHeader(buf: Buffer, pos: number): ParsedMpegFrame | null {
  if (pos + 4 > buf.byteLength) return null;
  const b0 = buf[pos]!;
  const b1 = buf[pos + 1]!;
  const b2 = buf[pos + 2]!;
  const b3 = buf[pos + 3]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const hasCrc = (b1 & 0x01) === 0;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;

  if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
    return null;
  }

  const sampleRates = MP3_SAMPLE_RATES[versionBits];
  if (!sampleRates) return null;
  const sampleRate = sampleRates[sampleRateIdx]!;

  let bitrate = 0;
  if (versionBits === 3) {
    bitrate =
      layerBits === 3
        ? MP3_BITRATE_V1_L1[bitrateIdx]!
        : layerBits === 2
          ? MP3_BITRATE_V1_L2[bitrateIdx]!
          : MP3_BITRATE_V1_L3[bitrateIdx]!;
  } else {
    bitrate = layerBits === 3 ? MP3_BITRATE_V2_L1[bitrateIdx]! : MP3_BITRATE_V2_L23[bitrateIdx]!;
  }
  if (bitrate <= 0) return null;

  let frameLength = 0;
  if (layerBits === 3) {
    frameLength = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else if (layerBits === 2) {
    frameLength = Math.floor((144 * bitrate) / sampleRate) + padding;
  } else {
    const multiplier = versionBits === 3 ? 144 : 72;
    frameLength = Math.floor((multiplier * bitrate) / sampleRate) + padding;
  }

  if (frameLength < 24 || pos + frameLength > buf.byteLength) return null;
  return { versionBits, layerBits, hasCrc, channelMode, frameLength };
}

function isMp3InfoOrVbriFrame(buf: Buffer, frameStart: number, frame: ParsedMpegFrame): boolean {
  const frameEnd = frameStart + frame.frameLength;
  const crcBytes = frame.hasCrc ? 2 : 0;
  const sideInfoSize =
    frame.versionBits === 3
      ? frame.channelMode === 3
        ? 17
        : 32
      : frame.channelMode === 3
        ? 9
        : 17;
  const xingOffset = frameStart + 4 + crcBytes + sideInfoSize;
  if (xingOffset + 4 <= frameEnd) {
    const tag = buf.subarray(xingOffset, xingOffset + 4).toString('ascii');
    if (tag === 'Xing' || tag === 'Info') {
      return true;
    }
  }
  const vbriOffset = frameStart + 4 + 32;
  if (vbriOffset <= frameEnd - 4 && buf.subarray(vbriOffset, vbriOffset + 4).toString('ascii') === 'VBRI') {
    return true;
  }
  if (frame.hasCrc) {
    const vbriCrcOffset = frameStart + 4 + 34;
    if (
      vbriCrcOffset <= frameEnd - 4 &&
      buf.subarray(vbriCrcOffset, vbriCrcOffset + 4).toString('ascii') === 'VBRI'
    ) {
      return true;
    }
  }
  return false;
}

function isCleanAudioTail(buf: Buffer, pos: number, frameCount: number): boolean {
  if (pos === buf.byteLength) return true;
  if (pos + 128 === buf.byteLength && buf.subarray(pos, pos + 3).toString('ascii') === 'TAG') {
    return true;
  }
  if (buf.byteLength - pos >= 32 && buf.subarray(pos, pos + 8).toString('ascii') === 'APETAGEX') {
    return true;
  }
  if (frameCount >= 2 && buf.byteLength - pos <= 4096) {
    let p = pos;
    while (p < buf.byteLength && buf[p] === 0x00) {
      p += 1;
    }
    if (p === buf.byteLength) return true;
    if (p + 128 === buf.byteLength && buf.subarray(p, p + 3).toString('ascii') === 'TAG') {
      return true;
    }
    if (buf.byteLength - p >= 32 && buf.subarray(p, p + 8).toString('ascii') === 'APETAGEX') {
      return true;
    }
  }
  return false;
}

export function validateMp3Buffer(buf: Buffer): MediaValidationResult {
  const skipped = skipLeadingId3v2Tags(buf);
  if (!skipped.ok) return skipped;
  let pos = skipped.offset;
  if (pos >= buf.byteLength) {
    return { ok: false, reason: 'The MP3 file contains metadata without any audio frames.' };
  }

  const firstFrame = parseMpegAudioFrameHeader(buf, pos);
  if (!firstFrame) {
    return { ok: false, reason: 'The MP3 file is missing a valid MPEG audio frame.' };
  }
  let audioFrameCount = isMp3InfoOrVbriFrame(buf, pos, firstFrame) ? 0 : 1;
  pos += firstFrame.frameLength;

  while (pos < buf.byteLength) {
    if (isCleanAudioTail(buf, pos, audioFrameCount)) {
      break;
    }
    const nextFrame = parseMpegAudioFrameHeader(buf, pos);
    if (
      !nextFrame ||
      nextFrame.versionBits !== firstFrame.versionBits ||
      nextFrame.layerBits !== firstFrame.layerBits
    ) {
      return { ok: false, reason: 'The MP3 audio frame stream is truncated or corrupted.' };
    }
    if (!isMp3InfoOrVbriFrame(buf, pos, nextFrame)) {
      audioFrameCount += 1;
    }
    pos += nextFrame.frameLength;
  }

  if (audioFrameCount < 1) {
    return {
      ok: false,
      reason: 'The MP3 file contains only VBR/Info header metadata without audio frames.',
    };
  }

  return { ok: true, detectedMime: 'audio/mpeg' };
}

function parseAacAdtsFrameLength(buf: Buffer, pos: number): number | null {
  if (pos + 7 > buf.byteLength) return null;
  const b0 = buf[pos]!;
  const b1 = buf[pos + 1]!;
  const b2 = buf[pos + 2]!;
  const b3 = buf[pos + 3]!;
  const b4 = buf[pos + 4]!;
  const b5 = buf[pos + 5]!;

  if (b0 !== 0xff || (b1 & 0xf6) !== 0xf0) return null;
  const sampleRateIdx = (b2 >> 2) & 0x0f;
  if (sampleRateIdx >= 13) return null;

  const protectionAbsent = b1 & 0x01;
  const minHdr = protectionAbsent === 1 ? 7 : 9;
  const frameLength = ((b3 & 0x03) << 11) | (b4 << 3) | ((b5 >> 5) & 0x07);
  if (frameLength < minHdr || pos + frameLength > buf.byteLength) return null;
  return frameLength;
}

export function validateAacAdtsBuffer(buf: Buffer): MediaValidationResult {
  const skipped = skipLeadingId3v2Tags(buf);
  if (!skipped.ok) return skipped;
  let pos = skipped.offset;
  if (pos >= buf.byteLength) {
    return { ok: false, reason: 'The AAC ADTS file contains no audio frames.' };
  }

  const firstLen = parseAacAdtsFrameLength(buf, pos);
  if (firstLen === null) {
    return { ok: false, reason: 'The AAC file is missing a valid ADTS audio frame.' };
  }
  pos += firstLen;
  let frameCount = 1;

  while (pos < buf.byteLength) {
    if (isCleanAudioTail(buf, pos, frameCount)) {
      return { ok: true, detectedMime: 'audio/aac' };
    }
    const nextLen = parseAacAdtsFrameLength(buf, pos);
    if (nextLen === null) {
      return { ok: false, reason: 'The AAC ADTS frame stream is truncated or corrupted.' };
    }
    pos += nextLen;
    frameCount += 1;
  }

  return { ok: true, detectedMime: 'audio/aac' };
}

export function validateWavBuffer(buf: Buffer): MediaValidationResult {
  if (
    buf.byteLength < 12 ||
    buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buf.subarray(8, 12).toString('ascii') !== 'WAVE'
  ) {
    return { ok: false, reason: 'The WAV file is missing a valid RIFF/WAVE header.' };
  }

  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 4 || 8 + riffSize > buf.byteLength) {
    return { ok: false, reason: 'The WAV RIFF container size is invalid or truncated.' };
  }
  const riffEnd = 8 + riffSize;

  let offset = 12;
  let hasValidFmt = false;
  let hasValidData = false;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      return { ok: false, reason: 'The WAV chunk header is truncated.' };
    }
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > riffEnd) {
      return { ok: false, reason: 'The WAV chunk extends past container bounds.' };
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        return { ok: false, reason: 'The WAV fmt chunk is smaller than 16 bytes.' };
      }
      const audioFormat = buf.readUInt16LE(dataStart);
      const channels = buf.readUInt16LE(dataStart + 2);
      const sampleRate = buf.readUInt32LE(dataStart + 4);
      const byteRate = buf.readUInt32LE(dataStart + 8);
      const blockAlign = buf.readUInt16LE(dataStart + 12);
      if (audioFormat === 0 || channels < 1 || sampleRate === 0 || byteRate === 0 || blockAlign === 0) {
        return { ok: false, reason: 'The WAV fmt audio parameters are invalid.' };
      }
      hasValidFmt = true;
    } else if (chunkId === 'data') {
      if (chunkSize === 0) {
        return { ok: false, reason: 'The WAV data chunk is empty.' };
      }
      hasValidData = true;
    }

    offset = dataEnd + (chunkSize & 1);
  }

  if (!hasValidFmt || !hasValidData) {
    return { ok: false, reason: 'The WAV file is missing required fmt or non-empty data chunks.' };
  }

  return { ok: true, detectedMime: 'audio/wav' };
}

const OGG_VORBIS_PREFIX = Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]);
const OGG_VORBIS_COMMENT_PREFIX = Buffer.from([0x03, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]);
const OGG_VORBIS_SETUP_PREFIX = Buffer.from([0x05, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]);
const OGG_OPUS_PREFIX = Buffer.from('OpusHead', 'ascii');
const OGG_OPUS_TAGS_PREFIX = Buffer.from('OpusTags', 'ascii');
const OGG_FLAC_PREFIX = Buffer.from([0x7f, 0x46, 0x4c, 0x41, 0x43]);
const OGG_SPEEX_PREFIX = Buffer.from('Speex   ', 'ascii');

type OggAudioCodec = 'opus' | 'vorbis' | 'flac' | 'speex' | 'other';

interface OggStreamState {
  codec: OggAudioCodec;
  packetIndex: number;
  audioPacketCount: number;
  flacMetadataEnded: boolean;
  hasPending: boolean;
  ended: boolean;
  pendingLen: number;
  pendingPrefix: Buffer;
  pendingPrefixLen: number;
}

function oggPrefixEquals(prefix: Buffer, prefixLen: number, target: Buffer): boolean {
  return prefixLen >= target.byteLength && prefix.subarray(0, target.byteLength).equals(target);
}

export function validateOggBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 27 || buf.subarray(0, 4).toString('ascii') !== 'OggS') {
    return { ok: false, reason: 'The OGG file is missing an OggS capture header.' };
  }

  let pos = 0;
  let pageCount = 0;
  let hasRecognizedBos = false;
  const streams = new Map<number, OggStreamState>();
  const allStreams: OggStreamState[] = [];

  while (pos < buf.byteLength) {
    if (pos + 27 > buf.byteLength) {
      return { ok: false, reason: 'The OGG page header is truncated.' };
    }
    if (
      buf[pos] !== 0x4f ||
      buf[pos + 1] !== 0x67 ||
      buf[pos + 2] !== 0x67 ||
      buf[pos + 3] !== 0x53
    ) {
      return { ok: false, reason: 'The OGG page sync pattern is invalid.' };
    }
    const version = buf[pos + 4]!;
    const headerType = buf[pos + 5]!;
    if (version !== 0 || (headerType & 0xf8) !== 0) {
      return { ok: false, reason: 'The OGG page version or header flags are invalid.' };
    }

    const isContinued = (headerType & 0x01) !== 0;
    const isBos = (headerType & 0x02) !== 0;
    const isEos = (headerType & 0x04) !== 0;
    const serial = buf.readUInt32LE(pos + 14);

    const numSegments = buf[pos + 26]!;
    const lacingStart = pos + 27;
    const bodyStart = lacingStart + numSegments;
    if (bodyStart > buf.byteLength) {
      return { ok: false, reason: 'The OGG segment lacing table is truncated.' };
    }

    let bodySize = 0;
    for (let i = 0; i < numSegments; i += 1) {
      bodySize += buf[lacingStart + i]!;
    }
    const pageEnd = bodyStart + bodySize;
    if (pageEnd > buf.byteLength) {
      return { ok: false, reason: 'The OGG page payload is truncated.' };
    }

    let stream: OggStreamState;
    if (isBos) {
      if (isContinued) {
        return { ok: false, reason: 'The OGG BOS page cannot set the continuation flag.' };
      }
      const existing = streams.get(serial);
      if (existing && !existing.ended) {
        return { ok: false, reason: 'The OGG stream contains a duplicate active BOS page.' };
      }
      stream = {
        codec: 'other',
        packetIndex: 0,
        audioPacketCount: 0,
        flacMetadataEnded: false,
        hasPending: false,
        ended: false,
        pendingLen: 0,
        pendingPrefix: Buffer.allocUnsafe(16),
        pendingPrefixLen: 0,
      };
      streams.set(serial, stream);
      allStreams.push(stream);
    } else {
      const existing = streams.get(serial);
      if (!existing || existing.ended) {
        return { ok: false, reason: 'The OGG page references a missing or already-ended stream.' };
      }
      if (isContinued !== existing.hasPending) {
        return { ok: false, reason: 'The OGG page continuation flag mismatches packet state.' };
      }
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
        const idx = stream.packetIndex;
        const pktLen = stream.pendingLen;
        const prefix = stream.pendingPrefix;
        const prefixLen = stream.pendingPrefixLen;

        if (idx === 0) {
          if (oggPrefixEquals(prefix, prefixLen, OGG_OPUS_PREFIX)) {
            stream.codec = 'opus';
            hasRecognizedBos = true;
          } else if (oggPrefixEquals(prefix, prefixLen, OGG_VORBIS_PREFIX)) {
            stream.codec = 'vorbis';
            hasRecognizedBos = true;
          } else if (oggPrefixEquals(prefix, prefixLen, OGG_FLAC_PREFIX)) {
            stream.codec = 'flac';
            hasRecognizedBos = true;
            if (pktLen >= 14 && (prefix[13]! & 0x80) !== 0) {
              stream.flacMetadataEnded = true;
            }
          } else if (oggPrefixEquals(prefix, prefixLen, OGG_SPEEX_PREFIX)) {
            stream.codec = 'speex';
            hasRecognizedBos = true;
          } else {
            stream.codec = 'other';
          }
        } else if (pktLen > 0) {
          if (stream.codec === 'opus') {
            if (
              idx !== 1 &&
              !oggPrefixEquals(prefix, prefixLen, OGG_OPUS_PREFIX) &&
              !oggPrefixEquals(prefix, prefixLen, OGG_OPUS_TAGS_PREFIX)
            ) {
              stream.audioPacketCount += 1;
            }
          } else if (stream.codec === 'vorbis') {
            if (
              idx > 2 &&
              !oggPrefixEquals(prefix, prefixLen, OGG_VORBIS_PREFIX) &&
              !oggPrefixEquals(prefix, prefixLen, OGG_VORBIS_COMMENT_PREFIX) &&
              !oggPrefixEquals(prefix, prefixLen, OGG_VORBIS_SETUP_PREFIX)
            ) {
              stream.audioPacketCount += 1;
            }
          } else if (stream.codec === 'flac') {
            if (!stream.flacMetadataEnded) {
              if ((prefix[0]! & 0x80) !== 0) {
                stream.flacMetadataEnded = true;
              }
            } else {
              stream.audioPacketCount += 1;
            }
          } else if (stream.codec === 'speex') {
            if (idx > 1 && !oggPrefixEquals(prefix, prefixLen, OGG_SPEEX_PREFIX)) {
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

    if (isEos) {
      stream.ended = true;
    }

    pos = pageEnd;
    pageCount += 1;
  }

  const hasAudioPackets = allStreams.some(
    (s) => s.codec !== 'other' && s.audioPacketCount >= 1,
  );
  const hasDanglingPendingPacket = allStreams.some(
    (s) => s.codec !== 'other' && s.hasPending,
  );

  if (
    pos !== buf.byteLength ||
    !hasRecognizedBos ||
    pageCount < 2 ||
    !hasAudioPackets ||
    hasDanglingPendingPacket
  ) {
    return { ok: false, reason: 'The OGG audio stream is incomplete or lacks audio packets.' };
  }

  return { ok: true, detectedMime: 'audio/ogg' };
}

const FLAC_CRC8_TABLE = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
    table[i] = crc;
  }
  return table;
})();

const FLAC_CRC16_TABLE = (() => {
  const table = new Uint16Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
    }
    table[i] = crc;
  }
  return table;
})();

interface ParsedFlacFrameHeader {
  blockingStrategy: number;
  codedNumber: number;
  headerEnd: number;
}

function parseFlacFrameHeader(buf: Buffer, frameStart: number): ParsedFlacFrameHeader | null {
  if (frameStart + 6 > buf.byteLength) return null;
  const b0 = buf[frameStart]!;
  const b1 = buf[frameStart + 1]!;
  const b2 = buf[frameStart + 2]!;
  const b3 = buf[frameStart + 3]!;

  if (b0 !== 0xff || (b1 & 0xfe) !== 0xf8) return null;
  const blockingStrategy = b1 & 0x01;
  const blockSizeCode = (b2 >> 4) & 0x0f;
  const sampleRateCode = b2 & 0x0f;
  const channelAssignment = (b3 >> 4) & 0x0f;
  const sampleSizeCode = (b3 >> 1) & 0x07;

  if (
    blockSizeCode === 0 ||
    sampleRateCode === 15 ||
    channelAssignment > 10 ||
    sampleSizeCode > 6 ||
    sampleSizeCode === 3 ||
    (b3 & 0x01) !== 0
  ) {
    return null;
  }

  let p = frameStart + 4;
  const first = buf[p++]!;
  let codedNumber = 0;
  let contBytes = 0;
  if ((first & 0x80) === 0) {
    codedNumber = first;
  } else if ((first & 0xe0) === 0xc0) {
    codedNumber = first & 0x1f;
    contBytes = 1;
  } else if ((first & 0xf0) === 0xe0) {
    codedNumber = first & 0x0f;
    contBytes = 2;
  } else if ((first & 0xf8) === 0xf0) {
    codedNumber = first & 0x07;
    contBytes = 3;
  } else if ((first & 0xfc) === 0xf8) {
    codedNumber = first & 0x03;
    contBytes = 4;
  } else if ((first & 0xfe) === 0xfc) {
    codedNumber = first & 0x01;
    contBytes = 5;
  } else if (first === 0xfe) {
    codedNumber = 0;
    contBytes = 6;
  } else {
    return null;
  }

  for (let i = 0; i < contBytes; i += 1) {
    if (p >= buf.byteLength) return null;
    const c = buf[p++]!;
    if ((c & 0xc0) !== 0x80) return null;
    codedNumber = codedNumber * 64 + (c & 0x3f);
  }

  if (blockSizeCode === 6) p += 1;
  else if (blockSizeCode === 7) p += 2;

  if (sampleRateCode === 12) p += 1;
  else if (sampleRateCode === 13 || sampleRateCode === 14) p += 2;

  if (p + 1 > buf.byteLength) return null;

  let crc8 = 0;
  for (let i = frameStart; i < p; i += 1) {
    crc8 = FLAC_CRC8_TABLE[crc8 ^ buf[i]!]!;
  }
  if (crc8 !== buf[p]!) return null;

  return {
    blockingStrategy,
    codedNumber,
    headerEnd: p + 1,
  };
}

export function validateFlacBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength < 46 || buf.subarray(0, 4).toString('ascii') !== 'fLaC') {
    return { ok: false, reason: 'The FLAC file is missing a valid fLaC stream header.' };
  }

  let pos = 4;
  let blockIndex = 0;
  let hasStreamInfo = false;
  let foundLastMeta = false;

  while (pos + 4 <= buf.byteLength) {
    const hdr = buf[pos]!;
    const isLast = (hdr & 0x80) !== 0;
    const blockType = hdr & 0x7f;
    if (blockType === 127) {
      return { ok: false, reason: 'The FLAC metadata block type is invalid.' };
    }
    const blockLen = (buf[pos + 1]! << 16) | (buf[pos + 2]! << 8) | buf[pos + 3]!;
    const dataStart = pos + 4;
    const dataEnd = dataStart + blockLen;
    if (dataEnd > buf.byteLength) {
      return { ok: false, reason: 'The FLAC metadata block is truncated.' };
    }

    if (blockIndex === 0) {
      if (blockType !== 0 || blockLen !== 34) {
        return { ok: false, reason: 'The FLAC file must begin with a 34-byte STREAMINFO block.' };
      }
      const minBlockSize = buf.readUInt16BE(dataStart);
      const maxBlockSize = buf.readUInt16BE(dataStart + 2);
      const b10 = buf[dataStart + 10]!;
      const b11 = buf[dataStart + 11]!;
      const b12 = buf[dataStart + 12]!;
      const sampleRate = (b10 << 12) | (b11 << 4) | ((b12 >> 4) & 0x0f);
      const channels = ((b12 >> 1) & 0x07) + 1;
      if (minBlockSize < 16 || maxBlockSize < minBlockSize || sampleRate === 0 || channels < 1) {
        return { ok: false, reason: 'The FLAC STREAMINFO audio parameters are invalid.' };
      }
      hasStreamInfo = true;
    }

    pos = dataEnd;
    blockIndex += 1;
    if (isLast) {
      foundLastMeta = true;
      break;
    }
  }

  if (!hasStreamInfo || !foundLastMeta || pos + 6 > buf.byteLength) {
    return { ok: false, reason: 'The FLAC file is missing complete metadata or audio frames.' };
  }

  const firstHdr = parseFlacFrameHeader(buf, pos);
  if (!firstHdr) {
    return { ok: false, reason: 'The FLAC file is missing a valid audio frame sync header.' };
  }

  let curFrameStart = pos;
  let curHdr: ParsedFlacFrameHeader = firstHdr;

  while (true) {
    if (curHdr.headerEnd + 3 > buf.byteLength) {
      return { ok: false, reason: 'The FLAC audio frame is truncated or failed CRC-16 verification.' };
    }

    let crc16 = 0;
    for (let i = curFrameStart; i < curHdr.headerEnd + 1; i += 1) {
      crc16 = ((crc16 << 8) ^ FLAC_CRC16_TABLE[((crc16 >> 8) ^ buf[i]!) & 0xff]!) & 0xffff;
    }

    let advanced = false;
    for (let k = curHdr.headerEnd + 1; k <= buf.byteLength - 2; k += 1) {
      if (crc16 === buf.readUInt16BE(k)) {
        if (k + 2 === buf.byteLength) {
          return { ok: true, detectedMime: 'audio/flac' };
        }
        const nextHdr = parseFlacFrameHeader(buf, k + 2);
        if (
          nextHdr &&
          nextHdr.blockingStrategy === curHdr.blockingStrategy &&
          nextHdr.codedNumber > curHdr.codedNumber
        ) {
          curFrameStart = k + 2;
          curHdr = nextHdr;
          advanced = true;
          break;
        }
      }
      crc16 = ((crc16 << 8) ^ FLAC_CRC16_TABLE[((crc16 >> 8) ^ buf[k]!) & 0xff]!) & 0xffff;
    }

    if (!advanced) {
      return { ok: false, reason: 'The FLAC audio frame is truncated or failed CRC-16 verification.' };
    }
  }
}

interface IsoBmffInspection {
  ok: true;
  majorBrand: string;
  hasVideoTrack: boolean;
  hasAudioTrack: boolean;
}

interface IsoMdatSpan {
  dataStart: number;
  dataEnd: number;
}

interface IsoStscEntry {
  firstChunk: number;
  samplesPerChunk: number;
}

interface IsoTrackInfo {
  handlerType: string | null;
  trackId: number | null;
  hasStbl: boolean;
  stsdEntryCount: number;
  stscEntries: IsoStscEntry[] | null;
  hasSampleSizeBox: boolean;
  sampleSizes: Uint32Array | null;
  constantSampleSize: number;
  sampleCount: number;
  chunkOffsets: number[] | null;
}

interface IsoMoofState {
  moofStart: number;
  prevTrafDataEnd: number | null;
}

interface IsoTrafState {
  hasTfhd: boolean;
  baseDataOffset: number;
  cursor: number;
  defaultSampleSize: number;
}

interface IsoTrunRun {
  start: number;
  bytes: number;
}

const ISO_CONTAINER_BOXES = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'dinf',
  'edts',
  'stbl',
  'mvex',
  'moof',
  'traf',
]);

function isRangeInsideMdat(start: number, bytes: number, mdatSpans: ReadonlyArray<IsoMdatSpan>): boolean {
  const end = start + bytes;
  for (let i = 0; i < mdatSpans.length; i += 1) {
    const span = mdatSpans[i]!;
    if (start >= span.dataStart && end <= span.dataEnd) {
      return true;
    }
  }
  return false;
}

function validateIsoTrackSampleTable(
  track: IsoTrackInfo,
  bufByteLength: number,
  mdatSpans: ReadonlyArray<IsoMdatSpan>,
): string | null {
  if (!track.hasStbl || track.stsdEntryCount < 1) {
    return 'The MP4/MOV media track is missing a valid stbl/stsd sample description.';
  }
  if (
    !track.hasSampleSizeBox ||
    track.sampleCount < 1 ||
    !track.chunkOffsets ||
    track.chunkOffsets.length < 1 ||
    !track.stscEntries ||
    track.stscEntries.length < 1 ||
    track.stscEntries[0]!.firstChunk !== 1
  ) {
    return 'The MP4/MOV media track sample table is empty or missing required stsc/stsz/stco entries.';
  }

  const totalChunks = track.chunkOffsets.length;
  let stscIdx = 0;
  let sampleCursor = 0;
  let totalTrackBytes = 0;

  for (let chunkNum = 1; chunkNum <= totalChunks; chunkNum += 1) {
    while (
      stscIdx + 1 < track.stscEntries.length &&
      track.stscEntries[stscIdx + 1]!.firstChunk <= chunkNum
    ) {
      stscIdx += 1;
    }
    const samplesInChunk = track.stscEntries[stscIdx]!.samplesPerChunk;
    if (sampleCursor + samplesInChunk > track.sampleCount) {
      return 'The MP4/MOV stsc chunk mapping exceeds declared sample count.';
    }

    let chunkBytes = 0;
    if (track.sampleSizes) {
      for (let s = 0; s < samplesInChunk; s += 1) {
        chunkBytes += track.sampleSizes[sampleCursor + s]!;
      }
    } else {
      chunkBytes = samplesInChunk * track.constantSampleSize;
    }
    sampleCursor += samplesInChunk;

    const chunkStart = track.chunkOffsets[chunkNum - 1]!;
    if (
      !Number.isSafeInteger(chunkBytes) ||
      !Number.isSafeInteger(chunkStart) ||
      !Number.isSafeInteger(chunkStart + chunkBytes) ||
      chunkStart < 0 ||
      chunkStart + chunkBytes > bufByteLength
    ) {
      return 'The MP4/MOV media chunk extent exceeds file bounds.';
    }
    if (chunkBytes > 0 && !isRangeInsideMdat(chunkStart, chunkBytes, mdatSpans)) {
      return 'The MP4/MOV media chunk lies outside valid mdat payload bounds.';
    }
    totalTrackBytes += chunkBytes;
  }

  if (sampleCursor !== track.sampleCount || totalTrackBytes <= 0) {
    return 'The MP4/MOV media track sample table does not cover positive media data.';
  }
  return null;
}

function inspectIsoBmff(
  buf: Buffer,
): IsoBmffInspection | { ok: false; reason: string } {
  if (buf.byteLength < 16 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') {
    return { ok: false, reason: 'The MP4/MOV file is missing a valid ftyp box.' };
  }

  let hasFtyp = false;
  let majorBrand = '';
  let hasMoov = false;
  let hasMvhd = false;
  let hasMvex = false;
  let hasHdlr = false;
  let hasVideoTrack = false;
  let hasAudioTrack = false;
  let hasNonEmptyMdat = false;
  let failReason: string | null = null;

  const mdatSpans: IsoMdatSpan[] = [];
  const tracks: IsoTrackInfo[] = [];
  const trexDefaultSampleSize = new Map<number, number>();
  const trunRuns: IsoTrunRun[] = [];

  const walkBoxes = (
    start: number,
    end: number,
    depth: number,
    parentType: string | null,
    inMoov: boolean,
    inMvex: boolean,
    currentTrack: IsoTrackInfo | null,
    inMdia: boolean,
    inStbl: boolean,
    currentMoof: IsoMoofState | null,
    currentTraf: IsoTrafState | null,
  ): boolean => {
    if (depth > 16) {
      failReason = 'The MP4/MOV container nesting exceeds maximum depth.';
      return false;
    }

    let pos = start;
    let boxIndex = 0;

    while (pos < end) {
      if (parentType === 'udta' && pos + 4 === end && buf.readUInt32BE(pos) === 0) {
        pos += 4;
        break;
      }
      if (pos + 8 > end) {
        failReason = 'The MP4/MOV box header is truncated.';
        return false;
      }
      const size32 = buf.readUInt32BE(pos);
      const boxType = buf.subarray(pos + 4, pos + 8).toString('ascii');

      let headerSize = 8;
      let boxEnd = 0;

      if (size32 === 1) {
        if (pos + 16 > end) {
          failReason = 'The MP4/MOV 64-bit box header is truncated.';
          return false;
        }
        const hi = buf.readUInt32BE(pos + 8);
        const lo = buf.readUInt32BE(pos + 12);
        const largeSize = hi * 4294967296 + lo;
        if (!Number.isSafeInteger(largeSize) || largeSize < 16) {
          failReason = 'The MP4/MOV 64-bit box size is invalid.';
          return false;
        }
        headerSize = 16;
        boxEnd = pos + largeSize;
      } else if (size32 === 0) {
        if (depth !== 0) {
          failReason = 'Nested MP4/MOV boxes must specify an explicit byte size.';
          return false;
        }
        boxEnd = end;
      } else {
        if (size32 < 8) {
          failReason = 'The MP4/MOV box size is smaller than its 8-byte header.';
          return false;
        }
        boxEnd = pos + size32;
      }

      if (boxEnd > end) {
        failReason = 'An MP4/MOV box extends past its parent container bounds.';
        return false;
      }

      const payloadStart = pos + headerSize;
      const payloadLen = boxEnd - payloadStart;

      let nextTrack = currentTrack;
      let nextMoof = currentMoof;
      let nextTraf = currentTraf;

      if (depth === 0 && boxIndex === 0) {
        if (boxType !== 'ftyp' || payloadLen < 8) {
          failReason = 'The MP4/MOV file must begin with a valid ftyp box.';
          return false;
        }
        hasFtyp = true;
        majorBrand = buf.subarray(payloadStart, payloadStart + 4).toString('ascii');
      } else if (depth === 0 && boxType === 'moov') {
        hasMoov = true;
      } else if (depth === 0 && boxType === 'mdat') {
        if (payloadLen > 0) {
          hasNonEmptyMdat = true;
          mdatSpans.push({ dataStart: payloadStart, dataEnd: boxEnd });
        }
      } else if (depth === 0 && boxType === 'moof') {
        nextMoof = { moofStart: pos, prevTrafDataEnd: null };
      } else if (inMoov && currentTrack === null && !inMvex && boxType === 'mvhd') {
        if (payloadLen < 96) {
          failReason = 'The MP4/MOV mvhd movie header box is truncated.';
          return false;
        }
        hasMvhd = true;
      } else if (inMoov && currentTrack === null && boxType === 'mvex') {
        hasMvex = true;
      } else if (inMvex && boxType === 'trex') {
        if (payloadLen < 20) {
          failReason = 'The MP4/MOV trex box is truncated.';
          return false;
        }
        const trackId = buf.readUInt32BE(payloadStart + 4);
        const defaultSampleSize = buf.readUInt32BE(payloadStart + 16);
        trexDefaultSampleSize.set(trackId, defaultSampleSize);
      } else if (inMoov && currentTrack === null && !inMvex && boxType === 'trak') {
        nextTrack = {
          handlerType: null,
          trackId: null,
          hasStbl: false,
          stsdEntryCount: 0,
          stscEntries: null,
          hasSampleSizeBox: false,
          sampleSizes: null,
          constantSampleSize: 0,
          sampleCount: 0,
          chunkOffsets: null,
        };
        tracks.push(nextTrack);
      } else if (currentTrack && !inMdia && boxType === 'tkhd') {
        if (payloadLen >= 4) {
          const version = buf[payloadStart]!;
          if (version === 0 && payloadLen >= 84) {
            currentTrack.trackId = buf.readUInt32BE(payloadStart + 12);
          } else if (version === 1 && payloadLen >= 96) {
            currentTrack.trackId = buf.readUInt32BE(payloadStart + 20);
          }
        }
      } else if (currentTrack && inMdia && boxType === 'hdlr') {
        if (payloadLen < 12) {
          failReason = 'The MP4/MOV hdlr track handler box is truncated.';
          return false;
        }
        const handlerType = buf.subarray(payloadStart + 8, payloadStart + 12).toString('ascii');
        currentTrack.handlerType = handlerType;
        if (handlerType === 'vide') {
          hasVideoTrack = true;
        } else if (handlerType === 'soun') {
          hasAudioTrack = true;
        }
        hasHdlr = true;
      } else if (currentTrack && inMdia && boxType === 'stbl') {
        currentTrack.hasStbl = true;
      } else if (currentTrack && inStbl && boxType === 'stsd') {
        if (payloadLen < 8) {
          failReason = 'The MP4/MOV stsd box is truncated.';
          return false;
        }
        const entryCount = buf.readUInt32BE(payloadStart + 4);
        let ep = payloadStart + 8;
        for (let i = 0; i < entryCount; i += 1) {
          if (ep + 8 > boxEnd) {
            failReason = 'The MP4/MOV stsd sample entry is truncated.';
            return false;
          }
          const entrySize = buf.readUInt32BE(ep);
          if (entrySize < 8 || ep + entrySize > boxEnd) {
            failReason = 'The MP4/MOV stsd sample entry size is out of bounds.';
            return false;
          }
          ep += entrySize;
        }
        currentTrack.stsdEntryCount = entryCount;
      } else if (currentTrack && inStbl && boxType === 'stsc') {
        if (payloadLen < 8) {
          failReason = 'The MP4/MOV stsc box is truncated.';
          return false;
        }
        const entryCount = buf.readUInt32BE(payloadStart + 4);
        if (entryCount > Math.floor((payloadLen - 8) / 12)) {
          failReason = 'The MP4/MOV stsc entry table is truncated.';
          return false;
        }
        const entries: IsoStscEntry[] = [];
        for (let i = 0; i < entryCount; i += 1) {
          const base = payloadStart + 8 + i * 12;
          const firstChunk = buf.readUInt32BE(base);
          const samplesPerChunk = buf.readUInt32BE(base + 4);
          if (firstChunk < 1 || (i > 0 && firstChunk <= entries[i - 1]!.firstChunk)) {
            failReason = 'The MP4/MOV stsc first_chunk sequence is invalid.';
            return false;
          }
          entries.push({ firstChunk, samplesPerChunk });
        }
        currentTrack.stscEntries = entries;
      } else if (currentTrack && inStbl && boxType === 'stsz') {
        if (currentTrack.hasSampleSizeBox || payloadLen < 12) {
          failReason = 'The MP4/MOV stsz sample size box is duplicate or truncated.';
          return false;
        }
        const sampleSize = buf.readUInt32BE(payloadStart + 4);
        const sampleCount = buf.readUInt32BE(payloadStart + 8);
        if (sampleSize === 0) {
          if (sampleCount > Math.floor((payloadLen - 12) / 4)) {
            failReason = 'The MP4/MOV stsz entry table is truncated.';
            return false;
          }
          const sizes = new Uint32Array(sampleCount);
          for (let i = 0; i < sampleCount; i += 1) {
            sizes[i] = buf.readUInt32BE(payloadStart + 12 + i * 4);
          }
          currentTrack.sampleSizes = sizes;
          currentTrack.constantSampleSize = 0;
        } else {
          currentTrack.sampleSizes = null;
          currentTrack.constantSampleSize = sampleSize;
        }
        currentTrack.sampleCount = sampleCount;
        currentTrack.hasSampleSizeBox = true;
      } else if (currentTrack && inStbl && boxType === 'stz2') {
        if (currentTrack.hasSampleSizeBox || payloadLen < 12) {
          failReason = 'The MP4/MOV stz2 sample size box is duplicate or truncated.';
          return false;
        }
        const fieldSize = buf[payloadStart + 7]!;
        if (fieldSize !== 4 && fieldSize !== 8 && fieldSize !== 16) {
          failReason = 'The MP4/MOV stz2 field_size must be 4, 8, or 16.';
          return false;
        }
        const sampleCount = buf.readUInt32BE(payloadStart + 8);
        const neededBytes =
          fieldSize === 4 ? Math.ceil(sampleCount / 2) : fieldSize === 8 ? sampleCount : sampleCount * 2;
        if (neededBytes > payloadLen - 12) {
          failReason = 'The MP4/MOV stz2 entry table is truncated.';
          return false;
        }
        const sizes = new Uint32Array(sampleCount);
        const tableStart = payloadStart + 12;
        if (fieldSize === 4) {
          for (let i = 0; i < sampleCount; i += 1) {
            const byteVal = buf[tableStart + (i >> 1)]!;
            sizes[i] = (i & 1) === 0 ? (byteVal >> 4) & 0x0f : byteVal & 0x0f;
          }
        } else if (fieldSize === 8) {
          for (let i = 0; i < sampleCount; i += 1) {
            sizes[i] = buf[tableStart + i]!;
          }
        } else {
          for (let i = 0; i < sampleCount; i += 1) {
            sizes[i] = buf.readUInt16BE(tableStart + i * 2);
          }
        }
        currentTrack.sampleSizes = sizes;
        currentTrack.constantSampleSize = 0;
        currentTrack.sampleCount = sampleCount;
        currentTrack.hasSampleSizeBox = true;
      } else if (currentTrack && inStbl && boxType === 'stco') {
        if (currentTrack.chunkOffsets !== null || payloadLen < 8) {
          failReason = 'The MP4/MOV stco chunk offset box is duplicate or truncated.';
          return false;
        }
        const entryCount = buf.readUInt32BE(payloadStart + 4);
        if (entryCount > Math.floor((payloadLen - 8) / 4)) {
          failReason = 'The MP4/MOV stco entry table is truncated.';
          return false;
        }
        const offsets = new Array<number>(entryCount);
        for (let i = 0; i < entryCount; i += 1) {
          offsets[i] = buf.readUInt32BE(payloadStart + 8 + i * 4);
        }
        currentTrack.chunkOffsets = offsets;
      } else if (currentTrack && inStbl && boxType === 'co64') {
        if (currentTrack.chunkOffsets !== null || payloadLen < 8) {
          failReason = 'The MP4/MOV co64 chunk offset box is duplicate or truncated.';
          return false;
        }
        const entryCount = buf.readUInt32BE(payloadStart + 4);
        if (entryCount > Math.floor((payloadLen - 8) / 8)) {
          failReason = 'The MP4/MOV co64 entry table is truncated.';
          return false;
        }
        const offsets = new Array<number>(entryCount);
        for (let i = 0; i < entryCount; i += 1) {
          const base = payloadStart + 8 + i * 8;
          const off = buf.readUInt32BE(base) * 4294967296 + buf.readUInt32BE(base + 4);
          if (!Number.isSafeInteger(off)) {
            failReason = 'The MP4/MOV co64 chunk offset exceeds safe integer range.';
            return false;
          }
          offsets[i] = off;
        }
        currentTrack.chunkOffsets = offsets;
      } else if (currentMoof && currentTraf === null && boxType === 'traf') {
        const defaultBase = currentMoof.prevTrafDataEnd ?? currentMoof.moofStart;
        nextTraf = {
          hasTfhd: false,
          baseDataOffset: defaultBase,
          cursor: defaultBase,
          defaultSampleSize: 0,
        };
      } else if (currentMoof && currentTraf && boxType === 'tfhd') {
        if (payloadLen < 8) {
          failReason = 'The MP4/MOV tfhd track fragment header is truncated.';
          return false;
        }
        const tfFlags =
          (buf[payloadStart + 1]! << 16) | (buf[payloadStart + 2]! << 8) | buf[payloadStart + 3]!;
        const trackId = buf.readUInt32BE(payloadStart + 4);
        let p = payloadStart + 8;
        let baseDataOffset =
          (tfFlags & 0x020000) !== 0
            ? currentMoof.moofStart
            : (currentMoof.prevTrafDataEnd ?? currentMoof.moofStart);
        if ((tfFlags & 0x000001) !== 0) {
          if (p + 8 > boxEnd) {
            failReason = 'The MP4/MOV tfhd base_data_offset is truncated.';
            return false;
          }
          baseDataOffset = buf.readUInt32BE(p) * 4294967296 + buf.readUInt32BE(p + 4);
          if (!Number.isSafeInteger(baseDataOffset)) {
            failReason = 'The MP4/MOV tfhd base_data_offset exceeds safe integer range.';
            return false;
          }
          p += 8;
        }
        if ((tfFlags & 0x000002) !== 0) p += 4; // sample_description_index
        if ((tfFlags & 0x000008) !== 0) p += 4; // default_sample_duration
        let defaultSampleSize = trexDefaultSampleSize.get(trackId) ?? 0;
        if ((tfFlags & 0x000010) !== 0) {
          if (p + 4 > boxEnd) {
            failReason = 'The MP4/MOV tfhd default_sample_size is truncated.';
            return false;
          }
          defaultSampleSize = buf.readUInt32BE(p);
          p += 4;
        }
        if ((tfFlags & 0x000020) !== 0) p += 4; // default_sample_flags
        if (p > boxEnd) {
          failReason = 'The MP4/MOV tfhd track fragment header is out of bounds.';
          return false;
        }
        currentTraf.hasTfhd = true;
        currentTraf.baseDataOffset = baseDataOffset;
        currentTraf.cursor = baseDataOffset;
        currentTraf.defaultSampleSize = defaultSampleSize;
      } else if (currentMoof && currentTraf && boxType === 'trun') {
        if (!currentTraf.hasTfhd || payloadLen < 8) {
          failReason = 'The MP4/MOV trun track run is missing tfhd or truncated.';
          return false;
        }
        const trFlags =
          (buf[payloadStart + 1]! << 16) | (buf[payloadStart + 2]! << 8) | buf[payloadStart + 3]!;
        const sampleCount = buf.readUInt32BE(payloadStart + 4);
        let p = payloadStart + 8;
        let hasDataOffset = false;
        let dataOffset = 0;
        if ((trFlags & 0x000001) !== 0) {
          if (p + 4 > boxEnd) {
            failReason = 'The MP4/MOV trun data_offset is truncated.';
            return false;
          }
          dataOffset = buf.readInt32BE(p);
          hasDataOffset = true;
          p += 4;
        }
        if ((trFlags & 0x000004) !== 0) p += 4; // first_sample_flags
        const hasDuration = (trFlags & 0x000100) !== 0;
        const hasSize = (trFlags & 0x000200) !== 0;
        const hasFlags = (trFlags & 0x000400) !== 0;
        const hasCtsOffset = (trFlags & 0x000800) !== 0;
        const perSampleBytes =
          (hasDuration ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCtsOffset ? 4 : 0);
        if (p > boxEnd || (perSampleBytes > 0 && sampleCount > Math.floor((boxEnd - p) / perSampleBytes))) {
          failReason = 'The MP4/MOV trun sample table is truncated.';
          return false;
        }
        let runBytes = 0;
        if (hasSize) {
          const sizeOffset = hasDuration ? 4 : 0;
          for (let i = 0; i < sampleCount; i += 1) {
            runBytes += buf.readUInt32BE(p + i * perSampleBytes + sizeOffset);
          }
        } else {
          runBytes = sampleCount * currentTraf.defaultSampleSize;
        }
        const runStart = hasDataOffset ? currentTraf.baseDataOffset + dataOffset : currentTraf.cursor;
        if (
          !Number.isSafeInteger(runBytes) ||
          !Number.isSafeInteger(runStart) ||
          !Number.isSafeInteger(runStart + runBytes)
        ) {
          failReason = 'The MP4/MOV trun run extent overflows safe bounds.';
          return false;
        }
        trunRuns.push({ start: runStart, bytes: runBytes });
        currentTraf.cursor = runStart + runBytes;
        currentMoof.prevTrafDataEnd = currentTraf.cursor;
      }

      if (ISO_CONTAINER_BOXES.has(boxType)) {
        const nextInMoov = inMoov || (depth === 0 && boxType === 'moov');
        const nextInMvex = inMvex || (inMoov && currentTrack === null && boxType === 'mvex');
        const nextInMdia = inMdia || (nextTrack !== null && boxType === 'mdia');
        const nextInStbl = inStbl || (nextTrack !== null && inMdia && boxType === 'stbl');
        const ok = walkBoxes(
          payloadStart,
          boxEnd,
          depth + 1,
          boxType,
          nextInMoov,
          nextInMvex,
          nextTrack,
          nextInMdia,
          nextInStbl,
          nextMoof,
          nextTraf,
        );
        if (!ok) return false;
      }

      pos = boxEnd;
      boxIndex += 1;
    }

    return true;
  };

  if (!walkBoxes(0, buf.byteLength, 0, null, false, false, null, false, false, null, null)) {
    return { ok: false, reason: failReason ?? 'The MP4/MOV container structure is invalid.' };
  }

  if (!hasFtyp || !hasMoov || !hasMvhd || !hasHdlr || !hasNonEmptyMdat) {
    return {
      ok: false,
      reason: 'The MP4/MOV file is missing required ftyp, moov/mvhd/hdlr, or non-empty mdat boxes.',
    };
  }
  if (!hasVideoTrack && !hasAudioTrack) {
    return { ok: false, reason: 'The MP4/MOV container has neither video nor audio tracks.' };
  }

  const mediaTracks = tracks.filter(
    (t) => t.handlerType === 'vide' || t.handlerType === 'soun',
  );
  if (mediaTracks.length === 0) {
    return { ok: false, reason: 'The MP4/MOV container has no valid audio or video tracks.' };
  }

  if (hasMvex) {
    for (const track of mediaTracks) {
      if (!track.hasStbl || track.stsdEntryCount < 1) {
        return {
          ok: false,
          reason: 'The fragmented MP4/MOV media track is missing a valid stbl/stsd box.',
        };
      }
      if (track.sampleCount > 0 || (track.chunkOffsets?.length ?? 0) > 0) {
        const trackErr = validateIsoTrackSampleTable(track, buf.byteLength, mdatSpans);
        if (trackErr) return { ok: false, reason: trackErr };
      }
    }
    let totalFragmentedBytes = 0;
    for (let i = 0; i < trunRuns.length; i += 1) {
      const run = trunRuns[i]!;
      if (run.start < 0 || run.start + run.bytes > buf.byteLength) {
        return { ok: false, reason: 'The fragmented MP4/MOV trun extent exceeds file bounds.' };
      }
      if (run.bytes > 0 && !isRangeInsideMdat(run.start, run.bytes, mdatSpans)) {
        return {
          ok: false,
          reason: 'The fragmented MP4/MOV trun sample payload lies outside mdat bounds.',
        };
      }
      totalFragmentedBytes += run.bytes;
    }
    if (totalFragmentedBytes <= 0) {
      return { ok: false, reason: 'The fragmented MP4/MOV file contains no sample payload bytes.' };
    }
  } else {
    for (const track of mediaTracks) {
      const trackErr = validateIsoTrackSampleTable(track, buf.byteLength, mdatSpans);
      if (trackErr) {
        return { ok: false, reason: trackErr };
      }
    }
  }

  return { ok: true, majorBrand, hasVideoTrack, hasAudioTrack };
}

export function validateIsoBmffBuffer(
  buf: Buffer,
  options?: { expectedModality?: 'audio' | 'video' },
): MediaValidationResult {
  const info = inspectIsoBmff(buf);
  if (!info.ok) return info;

  if (options?.expectedModality === 'video' && !info.hasVideoTrack) {
    return { ok: false, reason: 'The MP4/MOV file does not contain a video track.' };
  }
  if (options?.expectedModality === 'audio' && (!info.hasAudioTrack || info.hasVideoTrack)) {
    return { ok: false, reason: 'The audio MP4/M4A file must contain only audio tracks without video.' };
  }

  const detectedMime = info.hasVideoTrack
    ? info.majorBrand === 'qt  '
      ? 'video/quicktime'
      : 'video/mp4'
    : 'audio/mp4';

  return { ok: true, detectedMime };
}

interface EbmlHeaderRead {
  id: number;
  size: number;
  isUnknownSize: boolean;
  dataStart: number;
}

function readEbmlElementHeader(buf: Buffer, pos: number, end: number): EbmlHeaderRead | null {
  if (pos >= end) return null;
  const firstIdByte = buf[pos]!;
  if (firstIdByte === 0) return null;

  let idWidth = 1;
  let idMask = 0x80;
  while (idWidth <= 4 && (firstIdByte & idMask) === 0) {
    idMask >>= 1;
    idWidth += 1;
  }
  if (idWidth > 4 || pos + idWidth > end) return null;

  let id = 0;
  for (let i = 0; i < idWidth; i += 1) {
    id = id * 256 + buf[pos + i]!;
  }

  const sizePos = pos + idWidth;
  if (sizePos >= end) return null;
  const firstSizeByte = buf[sizePos]!;
  if (firstSizeByte === 0) return null;

  let sizeWidth = 1;
  let sizeMask = 0x80;
  while (sizeWidth <= 8 && (firstSizeByte & sizeMask) === 0) {
    sizeMask >>= 1;
    sizeWidth += 1;
  }
  if (sizeWidth > 8 || sizePos + sizeWidth > end) return null;

  const firstVal = firstSizeByte & (sizeMask - 1);
  let allOnes = firstVal === sizeMask - 1;
  let size = firstVal;
  for (let i = 1; i < sizeWidth; i += 1) {
    const b = buf[sizePos + i]!;
    if (b !== 0xff) allOnes = false;
    size = size * 256 + b;
  }

  const dataStart = sizePos + sizeWidth;
  if (!allOnes && (!Number.isSafeInteger(size) || size < 0)) {
    return null;
  }

  return {
    id,
    size: allOnes ? 0 : size,
    isUnknownSize: allOnes,
    dataStart,
  };
}

interface EbmlWebmInspection {
  ok: true;
  hasVideoTrack: boolean;
  hasAudioTrack: boolean;
}

function inspectEbmlWebm(
  buf: Buffer,
): EbmlWebmInspection | { ok: false; reason: string } {
  if (
    buf.byteLength < 16 ||
    buf[0] !== 0x1a ||
    buf[1] !== 0x45 ||
    buf[2] !== 0xdf ||
    buf[3] !== 0xa3
  ) {
    return { ok: false, reason: 'The WebM file is missing an EBML header.' };
  }

  const ebmlHdr = readEbmlElementHeader(buf, 0, buf.byteLength);
  if (!ebmlHdr || ebmlHdr.id !== 0x1a45dfa3 || ebmlHdr.isUnknownSize) {
    return { ok: false, reason: 'The WebM EBML header element is invalid.' };
  }
  const ebmlEnd = ebmlHdr.dataStart + ebmlHdr.size;
  if (ebmlEnd > buf.byteLength) {
    return { ok: false, reason: 'The WebM EBML header is truncated.' };
  }

  let docType = '';
  let ep = ebmlHdr.dataStart;
  while (ep < ebmlEnd) {
    const child = readEbmlElementHeader(buf, ep, ebmlEnd);
    if (!child || child.isUnknownSize) {
      return { ok: false, reason: 'The WebM EBML header contains an invalid child element.' };
    }
    const childEnd = child.dataStart + child.size;
    if (childEnd > ebmlEnd) {
      return { ok: false, reason: 'A WebM EBML header child element is truncated.' };
    }
    if (child.id === 0x4282) {
      docType = buf.subarray(child.dataStart, childEnd).toString('ascii').replace(/\0+$/, '');
    }
    ep = childEnd;
  }

  if (docType !== 'webm' && docType !== 'matroska') {
    return { ok: false, reason: 'The EBML DocType must be webm or matroska.' };
  }

  let pos = ebmlEnd;
  let segHdr: EbmlHeaderRead | null = null;
  while (pos < buf.byteLength) {
    const top = readEbmlElementHeader(buf, pos, buf.byteLength);
    if (!top) {
      return { ok: false, reason: 'The WebM top-level container structure is invalid.' };
    }
    if (top.id === 0x18538067) {
      segHdr = top;
      break;
    }
    if (top.isUnknownSize) {
      return { ok: false, reason: 'Unexpected unknown-size EBML element before Segment.' };
    }
    const nextPos = top.dataStart + top.size;
    if (nextPos > buf.byteLength) {
      return { ok: false, reason: 'A top-level WebM EBML element is truncated.' };
    }
    pos = nextPos;
  }

  if (!segHdr) {
    return { ok: false, reason: 'The WebM file is missing a Segment element.' };
  }

  const segEnd = segHdr.isUnknownSize ? buf.byteLength : segHdr.dataStart + segHdr.size;
  if (segEnd > buf.byteLength) {
    return { ok: false, reason: 'The WebM Segment element extends past EOF.' };
  }

  let hasVideoTrack = false;
  let hasAudioTrack = false;
  let hasNonEmptyCluster = false;

  let sp = segHdr.dataStart;
  while (sp < segEnd) {
    const child = readEbmlElementHeader(buf, sp, segEnd);
    if (!child) {
      return { ok: false, reason: 'The WebM Segment contains a malformed EBML element.' };
    }
    if (child.isUnknownSize) {
      if (child.id !== 0x1f43b675 || child.dataStart >= segEnd) {
        return { ok: false, reason: 'Unexpected or empty unknown-size element inside WebM Segment.' };
      }
      hasNonEmptyCluster = true;
      sp = segEnd;
      break;
    }

    const childEnd = child.dataStart + child.size;
    if (childEnd > segEnd) {
      return { ok: false, reason: 'A WebM Segment element is truncated.' };
    }

    if (child.id === 0x1654ae6b) {
      // Tracks
      let tp = child.dataStart;
      while (tp < childEnd) {
        const trackEntry = readEbmlElementHeader(buf, tp, childEnd);
        if (!trackEntry || trackEntry.isUnknownSize) {
          return { ok: false, reason: 'The WebM Tracks list contains a malformed TrackEntry.' };
        }
        const entryEnd = trackEntry.dataStart + trackEntry.size;
        if (entryEnd > childEnd) {
          return { ok: false, reason: 'A WebM TrackEntry element is truncated.' };
        }
        if (trackEntry.id === 0xae) {
          let tep = trackEntry.dataStart;
          while (tep < entryEnd) {
            const field = readEbmlElementHeader(buf, tep, entryEnd);
            if (!field || field.isUnknownSize) {
              return { ok: false, reason: 'A WebM TrackEntry contains a malformed field.' };
            }
            const fieldEnd = field.dataStart + field.size;
            if (fieldEnd > entryEnd) {
              return { ok: false, reason: 'A WebM TrackEntry field is truncated.' };
            }
            if (field.id === 0x83) {
              if (field.size < 1 || field.size > 8) {
                return { ok: false, reason: 'The WebM TrackType field has an invalid byte length.' };
              }
              let trackType = 0;
              for (let i = field.dataStart; i < fieldEnd; i += 1) {
                trackType = trackType * 256 + buf[i]!;
              }
              if (trackType === 1) hasVideoTrack = true;
              else if (trackType === 2) hasAudioTrack = true;
            }
            tep = fieldEnd;
          }
        }
        tp = entryEnd;
      }
    } else if (child.id === 0x1f43b675) {
      if (child.size > 0) {
        hasNonEmptyCluster = true;
      }
    }

    sp = childEnd;
  }

  if ((!hasVideoTrack && !hasAudioTrack) || !hasNonEmptyCluster) {
    return {
      ok: false,
      reason: 'The WebM container is missing valid audio/video track definitions or media clusters.',
    };
  }

  return { ok: true, hasVideoTrack, hasAudioTrack };
}

export function validateWebmBuffer(
  buf: Buffer,
  options?: { expectedModality?: 'audio' | 'video' },
): MediaValidationResult {
  const info = inspectEbmlWebm(buf);
  if (!info.ok) return info;

  if (options?.expectedModality === 'video' && !info.hasVideoTrack) {
    return { ok: false, reason: 'The WebM file does not contain a video track.' };
  }
  if (options?.expectedModality === 'audio' && (!info.hasAudioTrack || info.hasVideoTrack)) {
    return { ok: false, reason: 'The audio WebM file must contain only audio tracks without video.' };
  }

  return { ok: true, detectedMime: info.hasVideoTrack ? 'video/webm' : 'audio/webm' };
}

const PDF_EOF_MARKER = Buffer.from('%%EOF', 'ascii');
const PDF_OBJ_MARKER = Buffer.from('obj', 'ascii');
const PDF_ENDOBJ_MARKER = Buffer.from('endobj', 'ascii');

function isPdfWhitespace(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0d ||
    byte === 0x0c ||
    byte === 0x00
  );
}

function isPdfDelimiter(byte: number): boolean {
  return (
    byte === 0x28 || // (
    byte === 0x29 || // )
    byte === 0x3c || // <
    byte === 0x3e || // >
    byte === 0x5b || // [
    byte === 0x5d || // ]
    byte === 0x7b || // {
    byte === 0x7d || // }
    byte === 0x2f || // /
    byte === 0x25 // %
  );
}

function isPdfTokenBoundary(byte: number): boolean {
  return isPdfWhitespace(byte) || isPdfDelimiter(byte);
}

function isAsciiDigit(byte: number): boolean {
  return byte >= 0x30 && byte <= 0x39;
}

export function validatePdfBuffer(buf: Buffer): MediaValidationResult {
  if (
    buf.byteLength < 16 ||
    buf.subarray(0, 5).toString('ascii') !== '%PDF-' ||
    (buf[5] !== 0x31 && buf[5] !== 0x32) ||
    buf[6] !== 0x2e ||
    !isAsciiDigit(buf[7]!)
  ) {
    return { ok: false, reason: 'The PDF file is missing a valid %PDF-1.x or %PDF-2.x header.' };
  }

  const tailStart = Math.max(8, buf.byteLength - 1024);
  const eofPos = buf.lastIndexOf(PDF_EOF_MARKER);
  if (eofPos === -1 || eofPos < tailStart) {
    return { ok: false, reason: 'The PDF file is missing a terminating %%EOF trailer within its final 1024 bytes.' };
  }

  let searchPos = 8;
  let hasIndirectObject = false;

  while (searchPos < eofPos) {
    const objPos = buf.indexOf(PDF_OBJ_MARKER, searchPos);
    if (objPos === -1 || objPos >= eofPos) break;
    searchPos = objPos + 3;

    if (
      objPos >= 3 &&
      buf[objPos - 3] === 0x65 &&
      buf[objPos - 2] === 0x6e &&
      buf[objPos - 1] === 0x64
    ) {
      continue;
    }

    const afterObj = objPos + 3;
    if (afterObj >= eofPos || !isPdfTokenBoundary(buf[afterObj]!)) {
      continue;
    }

    let p = objPos - 1;
    let wsBeforeObj = 0;
    while (p >= 8 && isPdfWhitespace(buf[p]!)) {
      wsBeforeObj += 1;
      p -= 1;
    }
    if (wsBeforeObj === 0) continue;

    let genDigits = 0;
    while (p >= 8 && isAsciiDigit(buf[p]!)) {
      genDigits += 1;
      p -= 1;
    }
    if (genDigits === 0) continue;

    let wsBetweenNums = 0;
    while (p >= 8 && isPdfWhitespace(buf[p]!)) {
      wsBetweenNums += 1;
      p -= 1;
    }
    if (wsBetweenNums === 0) continue;

    let objDigits = 0;
    while (p >= 8 && isAsciiDigit(buf[p]!)) {
      objDigits += 1;
      p -= 1;
    }
    if (objDigits === 0) continue;

    if (p >= 8 && !isPdfTokenBoundary(buf[p]!)) {
      continue;
    }

    let endSearch = afterObj;
    while (endSearch < eofPos) {
      const endPos = buf.indexOf(PDF_ENDOBJ_MARKER, endSearch);
      if (endPos === -1 || endPos >= eofPos) break;
      endSearch = endPos + 6;
      const prevOk = endPos === 0 || isPdfTokenBoundary(buf[endPos - 1]!);
      const nextOk = endPos + 6 === eofPos || isPdfTokenBoundary(buf[endPos + 6]!);
      if (prevOk && nextOk) {
        hasIndirectObject = true;
        break;
      }
    }
    if (hasIndirectObject) break;
  }

  if (!hasIndirectObject) {
    return { ok: false, reason: 'The PDF file contains no valid indirect PDF objects before %%EOF.' };
  }

  return { ok: true, detectedMime: 'application/pdf' };
}

export function validateUtf8TextBuffer(buf: Buffer): MediaValidationResult {
  if (buf.byteLength === 0) {
    return { ok: false, reason: 'The text document must not be empty.' };
  }
  if (buf.includes(0x00)) {
    return { ok: false, reason: 'The text document contains invalid NUL bytes.' };
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return { ok: false, reason: 'The text document is not valid UTF-8 text.' };
  }
  return { ok: true };
}

export function detectRebindMediaMagicMime(buf: Buffer): string | null {
  if (buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buf.byteLength >= PNG_SIGNATURE.byteLength && buf.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) {
    return 'image/png';
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.byteLength >= 6) {
    const gifHdr = buf.subarray(0, 6).toString('ascii');
    if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (buf.byteLength >= 14 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (buf.byteLength >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.byteLength >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac';
  }
  if (buf.byteLength >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const iso = inspectIsoBmff(buf);
    if (!iso.ok) return null;
    if (iso.hasVideoTrack) {
      return iso.majorBrand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    }
    if (iso.hasAudioTrack) {
      return 'audio/mp4';
    }
    return null;
  }
  if (
    buf.byteLength >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    const webm = inspectEbmlWebm(buf);
    if (!webm.ok) return null;
    if (webm.hasVideoTrack) return 'video/webm';
    if (webm.hasAudioTrack) return 'audio/webm';
    return null;
  }
  if (
    (buf.byteLength >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') ||
    (buf.byteLength >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)
  ) {
    if (validateMp3Buffer(buf).ok) return 'audio/mpeg';
    if (validateAacAdtsBuffer(buf).ok) return 'audio/aac';
    return null;
  }
  return null;
}

export function validateRebindMediaIntegrity(input: {
  expectedMediaFamily: 'image' | 'pdf' | 'audio' | 'video' | 'text';
  mimeType: string;
  buffer: Buffer;
}): MediaValidationResult {
  const cleanMime = input.mimeType.split(';')[0]!.trim().toLowerCase();
  const { expectedMediaFamily, buffer } = input;

  switch (expectedMediaFamily) {
    case 'image': {
      switch (cleanMime) {
        case 'image/png':
          return validatePngBuffer(buffer);
        case 'image/jpeg':
          return validateJpegBuffer(buffer);
        case 'image/webp':
          return validateWebpBuffer(buffer);
        case 'image/gif':
          return validateGifBuffer(buffer);
        case 'image/bmp':
        case 'image/x-ms-bmp':
          return validateBmpBuffer(buffer);
        default:
          return { ok: false, reason: 'Unsupported image format.' };
      }
    }
    case 'pdf': {
      if (cleanMime !== 'application/pdf') {
        return { ok: false, reason: 'The uploaded document must be a valid PDF.' };
      }
      return validatePdfBuffer(buffer);
    }
    case 'audio': {
      switch (cleanMime) {
        case 'audio/mpeg':
        case 'audio/mp3':
          return validateMp3Buffer(buffer);
        case 'audio/aac':
        case 'audio/x-aac':
          return validateAacAdtsBuffer(buffer);
        case 'audio/wav':
        case 'audio/x-wav':
        case 'audio/wave':
          return validateWavBuffer(buffer);
        case 'audio/ogg':
          return validateOggBuffer(buffer);
        case 'audio/flac':
        case 'audio/x-flac':
          return validateFlacBuffer(buffer);
        case 'audio/mp4':
        case 'audio/x-m4a':
          return validateIsoBmffBuffer(buffer, { expectedModality: 'audio' });
        case 'audio/webm':
          return validateWebmBuffer(buffer, { expectedModality: 'audio' });
        default:
          return { ok: false, reason: 'The uploaded audio file has an unsupported audio format.' };
      }
    }
    case 'video': {
      switch (cleanMime) {
        case 'video/mp4':
        case 'video/quicktime':
          return validateIsoBmffBuffer(buffer, { expectedModality: 'video' });
        case 'video/webm':
          return validateWebmBuffer(buffer, { expectedModality: 'video' });
        default:
          return { ok: false, reason: 'The uploaded video file has an unsupported video format.' };
      }
    }
    case 'text': {
      switch (cleanMime) {
        case 'text/plain':
        case 'text/markdown':
        case 'text/x-markdown':
        case 'application/markdown':
        case 'text/csv':
        case 'text/tab-separated-values':
          return validateUtf8TextBuffer(buffer);
        default:
          return { ok: false, reason: 'The uploaded text file has an unsupported text format.' };
      }
    }
  }
}
