export interface ImportPayloadByteRanges {
  hasBundleWrapper: boolean;
  duplicateBundleKey: boolean;
  rawTotalBytes: number;
  rawBundleBytes: number;
  rawEnvelopeBytes: number;
  bundleValueStart?: number;
  bundleValueEnd?: number;
}

const FRAME_OBJECT = 1;
const FRAME_ARRAY = 2;
const STATE_OBJ_START_OR_END = 0;
const STATE_OBJ_KEY = 1;
const STATE_OBJ_COLON = 2;
const STATE_OBJ_VALUE = 3;
const STATE_OBJ_COMMA_OR_END = 4;
const STATE_ARR_START_OR_END = 5;
const STATE_ARR_VALUE = 6;
const STATE_ARR_COMMA_OR_END = 7;
const MAX_TOP_LEVEL_KEY_DECODE_BYTES = 128;
const SIMPLE_ESCAPES = new Set([0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74]);
const BUNDLE_BYTES = Buffer.from('bundle', 'ascii');
const LITERALS: ReadonlyArray<readonly [number, Buffer]> = [
  [0x74, Buffer.from('true', 'ascii')],
  [0x66, Buffer.from('false', 'ascii')],
  [0x6e, Buffer.from('null', 'ascii')],
];

function skipWhitespace(buf: Buffer, pos: number, len: number): number {
  while (pos < len) {
    const b = buf[pos];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos += 1;
    else break;
  }
  return pos;
}

function isHexDigit(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
}

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function isCont(b: number): boolean {
  return (b & 0xc0) === 0x80;
}

function scanStringEnd(buf: Buffer, startQuote: number, len: number): number {
  let i = startQuote + 1;
  while (i < len) {
    const b = buf[i];
    if (b >= 0x20 && b < 0x80 && b !== 0x22 && b !== 0x5c) {
      i += 1;
      continue;
    }
    if (b === 0x22) return i;
    if (b === 0x5c) {
      i += 1;
      if (i >= len) return -1;
      const esc = buf[i];
      if (SIMPLE_ESCAPES.has(esc)) {
        i += 1;
        continue;
      }
      if (esc === 0x75 && i + 4 < len && isHexDigit(buf[i + 1]) && isHexDigit(buf[i + 2]) && isHexDigit(buf[i + 3]) && isHexDigit(buf[i + 4])) {
        i += 5;
        continue;
      }
      return -1;
    }
    if (b < 0x20) return -1;
    if (b >= 0xc2 && b <= 0xf4) {
      const seqLen = b <= 0xdf ? 2 : b <= 0xef ? 3 : 4;
      if (i + seqLen - 1 >= len) return -1;
      const b1 = buf[i + 1];
      const okB1 = b === 0xe0 ? b1 >= 0xa0 && b1 <= 0xbf
        : b === 0xed ? b1 >= 0x80 && b1 <= 0x9f
        : b === 0xf0 ? b1 >= 0x90 && b1 <= 0xbf
        : b === 0xf4 ? b1 >= 0x80 && b1 <= 0x8f
        : isCont(b1);
      if (!okB1 || (seqLen >= 3 && !isCont(buf[i + 2])) || (seqLen === 4 && !isCont(buf[i + 3]))) return -1;
      i += seqLen;
      continue;
    }
    return -1;
  }
  return -1;
}

function scanDigits(buf: Buffer, pos: number, len: number): number {
  let i = pos;
  while (i < len && isDigit(buf[i])) i += 1;
  return i;
}

function scanNumberEnd(buf: Buffer, start: number, len: number): number {
  let i = start < len && buf[start] === 0x2d ? start + 1 : start;
  if (i >= len) return -1;
  if (buf[i] === 0x30) {
    i += 1;
    if (i < len && isDigit(buf[i])) return -1;
  } else if (buf[i] >= 0x31 && buf[i] <= 0x39) {
    i = scanDigits(buf, i + 1, len);
  } else {
    return -1;
  }
  if (i < len && buf[i] === 0x2e) {
    const end = scanDigits(buf, i + 1, len);
    if (end === i + 1) return -1;
    i = end;
  }
  if (i < len && (buf[i] === 0x65 || buf[i] === 0x45)) {
    i += 1;
    if (i < len && (buf[i] === 0x2b || buf[i] === 0x2d)) i += 1;
    const end = scanDigits(buf, i, len);
    if (end === i) return -1;
    i = end;
  }
  return i;
}

function isTopLevelBundleKey(buf: Buffer, keyStartQuote: number, keyEndQuote: number): boolean | null {
  const keySpanBytes = keyEndQuote - keyStartQuote + 1;
  if (keySpanBytes > MAX_TOP_LEVEL_KEY_DECODE_BYTES || keySpanBytes < 8) return false;
  const inner = buf.subarray(keyStartQuote + 1, keyEndQuote);
  if (keySpanBytes === 8) return inner.equals(BUNDLE_BYTES);
  if (!inner.includes(0x5c)) return false;
  try {
    return JSON.parse(buf.subarray(keyStartQuote, keyEndQuote + 1).toString('utf8')) === 'bundle';
  } catch {
    return null;
  }
}

export function inspectImportPayloadRawRanges(buf: Buffer): ImportPayloadByteRanges | null {
  if (!Buffer.isBuffer(buf)) return null;
  const len = buf.byteLength;
  const startOffset = len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  let pos = skipWhitespace(buf, startOffset, len);
  if (pos >= len || buf[pos] !== 0x7b) return null;

  pos += 1;
  const stack: number[] = [FRAME_OBJECT];
  let state = STATE_OBJ_START_OR_END;
  let hasBundleWrapper = false;
  let duplicateBundleKey = false;
  let expectBundleValue = false;
  let inBundleValue = false;
  let bundleValueStart = -1;
  let bundleValueEnd = -1;

  const afterValueState = () =>
    stack[stack.length - 1] === FRAME_OBJECT ? STATE_OBJ_COMMA_OR_END : STATE_ARR_COMMA_OR_END;

  const closeFrame = (isObject: boolean): boolean => {
    pos += 1;
    stack.pop();
    if (stack.length === 0) return isObject;
    if (inBundleValue && stack.length === 1) {
      bundleValueEnd = pos;
      inBundleValue = false;
    }
    state = afterValueState();
    return true;
  };

  while (stack.length > 0) {
    pos = skipWhitespace(buf, pos, len);
    if (pos >= len) return null;
    const b = buf[pos];

    if (state === STATE_OBJ_START_OR_END && b === 0x7d) {
      if (!closeFrame(true)) return null;
      continue;
    }
    if (state === STATE_OBJ_START_OR_END || state === STATE_OBJ_KEY) {
      if (b !== 0x22) return null;
      const keyEnd = scanStringEnd(buf, pos, len);
      if (keyEnd < 0) return null;
      if (stack.length === 1) {
        const isBundle = isTopLevelBundleKey(buf, pos, keyEnd);
        if (isBundle === null) return null;
        if (isBundle) {
          if (hasBundleWrapper) {
            duplicateBundleKey = true;
            expectBundleValue = false;
          } else {
            hasBundleWrapper = true;
            expectBundleValue = true;
          }
        } else {
          expectBundleValue = false;
        }
      }
      pos = keyEnd + 1;
      state = STATE_OBJ_COLON;
      continue;
    }
    if (state === STATE_OBJ_COLON) {
      if (b !== 0x3a) return null;
      pos += 1;
      state = STATE_OBJ_VALUE;
      continue;
    }
    if (state === STATE_OBJ_COMMA_OR_END || state === STATE_ARR_COMMA_OR_END) {
      const isObj = state === STATE_OBJ_COMMA_OR_END;
      if (b === 0x2c) {
        pos += 1;
        state = isObj ? STATE_OBJ_KEY : STATE_ARR_VALUE;
        continue;
      }
      if (b === (isObj ? 0x7d : 0x5d) && closeFrame(isObj)) continue;
      return null;
    }
    if (state === STATE_ARR_START_OR_END && b === 0x5d) {
      if (!closeFrame(false)) return null;
      continue;
    }

    if (state === STATE_OBJ_VALUE || state === STATE_ARR_VALUE || state === STATE_ARR_START_OR_END) {
      const startingBundleValue = expectBundleValue && stack.length === 1;
      if (startingBundleValue) {
        expectBundleValue = false;
        bundleValueStart = pos;
        inBundleValue = true;
      }
      if (b === 0x7b || b === 0x5b) {
        pos += 1;
        stack.push(b === 0x7b ? FRAME_OBJECT : FRAME_ARRAY);
        state = b === 0x7b ? STATE_OBJ_START_OR_END : STATE_ARR_START_OR_END;
        continue;
      }
      const lit = LITERALS.find(([ch]) => ch === b);
      if (b === 0x22) {
        const strEnd = scanStringEnd(buf, pos, len);
        if (strEnd < 0) return null;
        pos = strEnd + 1;
      } else if (lit) {
        const [, bytes] = lit;
        if (pos + bytes.length > len || !buf.subarray(pos, pos + bytes.length).equals(bytes)) return null;
        pos += bytes.length;
      } else if (b === 0x2d || isDigit(b)) {
        const numEnd = scanNumberEnd(buf, pos, len);
        if (numEnd < 0) return null;
        pos = numEnd;
      } else {
        return null;
      }
      if (startingBundleValue) {
        bundleValueEnd = pos;
        inBundleValue = false;
      }
      state = afterValueState();
      continue;
    }
    return null;
  }

  if (skipWhitespace(buf, pos, len) !== len) return null;
  if (hasBundleWrapper) {
    if (bundleValueStart < 0 || bundleValueEnd < bundleValueStart) return null;
    const rawBundleBytes = bundleValueEnd - bundleValueStart;
    return {
      hasBundleWrapper: true,
      duplicateBundleKey,
      rawTotalBytes: len,
      rawBundleBytes,
      rawEnvelopeBytes: len - rawBundleBytes,
      bundleValueStart,
      bundleValueEnd,
    };
  }
  return { hasBundleWrapper: false, duplicateBundleKey: false, rawTotalBytes: len, rawBundleBytes: len, rawEnvelopeBytes: 0 };
}
