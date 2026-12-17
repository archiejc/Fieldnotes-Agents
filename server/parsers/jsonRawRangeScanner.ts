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

function skipWhitespace(buf: Buffer, pos: number, len: number): number {
  while (pos < len) {
    const b = buf[pos];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function isHexDigit(b: number): boolean {
  return (
    (b >= 0x30 && b <= 0x39) ||
    (b >= 0x41 && b <= 0x46) ||
    (b >= 0x61 && b <= 0x66)
  );
}

function scanStringEnd(buf: Buffer, startQuote: number, len: number): number {
  let i = startQuote + 1;
  while (i < len) {
    const b = buf[i];
    if (b >= 0x20 && b < 0x80 && b !== 0x22 && b !== 0x5c) {
      i += 1;
      continue;
    }
    if (b === 0x22 /* '"' */) {
      return i;
    }
    if (b === 0x5c /* '\\' */) {
      i += 1;
      if (i >= len) {
        return -1;
      }
      const esc = buf[i];
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        i += 1;
        continue;
      }
      if (esc === 0x75 /* 'u' */) {
        if (i + 4 >= len) {
          return -1;
        }
        if (
          !isHexDigit(buf[i + 1]) ||
          !isHexDigit(buf[i + 2]) ||
          !isHexDigit(buf[i + 3]) ||
          !isHexDigit(buf[i + 4])
        ) {
          return -1;
        }
        i += 5;
        continue;
      }
      return -1;
    }
    if (b < 0x20) {
      return -1;
    }
    // Validate and advance over multi-byte UTF-8 sequences byte-accurately
    if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= len || (buf[i + 1] & 0xc0) !== 0x80) {
        return -1;
      }
      i += 2;
      continue;
    }
    if (b >= 0xe0 && b <= 0xef) {
      if (i + 2 >= len) {
        return -1;
      }
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      if ((b2 & 0xc0) !== 0x80) {
        return -1;
      }
      if (b === 0xe0) {
        if (b1 < 0xa0 || b1 > 0xbf) {
          return -1;
        }
      } else if (b === 0xed) {
        if (b1 < 0x80 || b1 > 0x9f) {
          return -1;
        }
      } else if ((b1 & 0xc0) !== 0x80) {
        return -1;
      }
      i += 3;
      continue;
    }
    if (b >= 0xf0 && b <= 0xf4) {
      if (i + 3 >= len) {
        return -1;
      }
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      const b3 = buf[i + 3];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        return -1;
      }
      if (b === 0xf0) {
        if (b1 < 0x90 || b1 > 0xbf) {
          return -1;
        }
      } else if (b === 0xf4) {
        if (b1 < 0x80 || b1 > 0x8f) {
          return -1;
        }
      } else if ((b1 & 0xc0) !== 0x80) {
        return -1;
      }
      i += 4;
      continue;
    }
    return -1;
  }
  return -1;
}

function scanNumberEnd(buf: Buffer, start: number, len: number): number {
  let i = start;
  if (i < len && buf[i] === 0x2d /* '-' */) {
    i += 1;
  }
  if (i >= len) {
    return -1;
  }
  const firstDigit = buf[i];
  if (firstDigit === 0x30 /* '0' */) {
    i += 1;
    if (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      return -1;
    }
  } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
    i += 1;
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      i += 1;
    }
  } else {
    return -1;
  }

  if (i < len && buf[i] === 0x2e /* '.' */) {
    i += 1;
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) {
      return -1;
    }
    i += 1;
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      i += 1;
    }
  }

  if (i < len && (buf[i] === 0x65 /* 'e' */ || buf[i] === 0x45 /* 'E' */)) {
    i += 1;
    if (i < len && (buf[i] === 0x2b /* '+' */ || buf[i] === 0x2d /* '-' */)) {
      i += 1;
    }
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) {
      return -1;
    }
    i += 1;
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) {
      i += 1;
    }
  }

  return i;
}

function isTopLevelBundleKey(
  buf: Buffer,
  keyStartQuote: number,
  keyEndQuote: number,
): boolean | null {
  const keySpanBytes = keyEndQuote - keyStartQuote + 1;
  if (keySpanBytes > MAX_TOP_LEVEL_KEY_DECODE_BYTES || keySpanBytes < 8) {
    return false;
  }
  const innerStart = keyStartQuote + 1;
  if (keySpanBytes === 8) {
    return (
      buf[innerStart] === 0x62 &&
      buf[innerStart + 1] === 0x75 &&
      buf[innerStart + 2] === 0x6e &&
      buf[innerStart + 3] === 0x64 &&
      buf[innerStart + 4] === 0x6c &&
      buf[innerStart + 5] === 0x65
    );
  }
  const inner = buf.subarray(innerStart, keyEndQuote);
  if (!inner.includes(0x5c /* '\\' */)) {
    return false;
  }
  try {
    const decoded = JSON.parse(
      buf.subarray(keyStartQuote, keyEndQuote + 1).toString('utf8'),
    ) as unknown;
    return decoded === 'bundle';
  } catch {
    return null;
  }
}

export function inspectImportPayloadRawRanges(
  buf: Buffer,
): ImportPayloadByteRanges | null {
  if (!Buffer.isBuffer(buf)) {
    return null;
  }
  const len = buf.byteLength;
  // Allow a single leading UTF-8 BOM (0xEF 0xBB 0xBF); a second BOM fails below just like JSON.parse.
  const hasUtf8Bom =
    len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const startOffset = hasUtf8Bom ? 3 : 0;
  let pos = skipWhitespace(buf, startOffset, len);
  if (pos >= len || buf[pos] !== 0x7b /* '{' */) {
    return null;
  }

  pos += 1;
  const stack: number[] = [FRAME_OBJECT];
  let state = STATE_OBJ_START_OR_END;

  let hasBundleWrapper = false;
  let duplicateBundleKey = false;
  let expectBundleValue = false;
  let inBundleValue = false;
  let bundleValueStart = -1;
  let bundleValueEnd = -1;

  while (stack.length > 0) {
    pos = skipWhitespace(buf, pos, len);
    if (pos >= len) {
      return null;
    }
    const b = buf[pos];

    if (state === STATE_OBJ_START_OR_END) {
      if (b === 0x7d /* '}' */) {
        pos += 1;
        stack.pop();
        if (stack.length === 0) {
          break;
        }
        if (inBundleValue && stack.length === 1) {
          bundleValueEnd = pos;
          inBundleValue = false;
        }
        state =
          stack[stack.length - 1] === FRAME_OBJECT
            ? STATE_OBJ_COMMA_OR_END
            : STATE_ARR_COMMA_OR_END;
        continue;
      }
      if (b !== 0x22 /* '"' */) {
        return null;
      }
      const keyEnd = scanStringEnd(buf, pos, len);
      if (keyEnd < 0) {
        return null;
      }
      if (stack.length === 1) {
        const isBundle = isTopLevelBundleKey(buf, pos, keyEnd);
        if (isBundle === null) {
          return null;
        }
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

    if (state === STATE_OBJ_KEY) {
      if (b !== 0x22 /* '"' */) {
        return null;
      }
      const keyEnd = scanStringEnd(buf, pos, len);
      if (keyEnd < 0) {
        return null;
      }
      if (stack.length === 1) {
        const isBundle = isTopLevelBundleKey(buf, pos, keyEnd);
        if (isBundle === null) {
          return null;
        }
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
      if (b !== 0x3a /* ':' */) {
        return null;
      }
      pos += 1;
      state = STATE_OBJ_VALUE;
      continue;
    }

    if (state === STATE_OBJ_COMMA_OR_END) {
      if (b === 0x2c /* ',' */) {
        pos += 1;
        state = STATE_OBJ_KEY;
        continue;
      }
      if (b === 0x7d /* '}' */) {
        pos += 1;
        stack.pop();
        if (stack.length === 0) {
          break;
        }
        if (inBundleValue && stack.length === 1) {
          bundleValueEnd = pos;
          inBundleValue = false;
        }
        state =
          stack[stack.length - 1] === FRAME_OBJECT
            ? STATE_OBJ_COMMA_OR_END
            : STATE_ARR_COMMA_OR_END;
        continue;
      }
      return null;
    }

    if (state === STATE_ARR_COMMA_OR_END) {
      if (b === 0x2c /* ',' */) {
        pos += 1;
        state = STATE_ARR_VALUE;
        continue;
      }
      if (b === 0x5d /* ']' */) {
        pos += 1;
        stack.pop();
        if (stack.length === 0) {
          return null;
        }
        if (inBundleValue && stack.length === 1) {
          bundleValueEnd = pos;
          inBundleValue = false;
        }
        state =
          stack[stack.length - 1] === FRAME_OBJECT
            ? STATE_OBJ_COMMA_OR_END
            : STATE_ARR_COMMA_OR_END;
        continue;
      }
      return null;
    }

    if (state === STATE_ARR_START_OR_END && b === 0x5d /* ']' */) {
      pos += 1;
      stack.pop();
      if (stack.length === 0) {
        return null;
      }
      if (inBundleValue && stack.length === 1) {
        bundleValueEnd = pos;
        inBundleValue = false;
      }
      state =
        stack[stack.length - 1] === FRAME_OBJECT
          ? STATE_OBJ_COMMA_OR_END
          : STATE_ARR_COMMA_OR_END;
      continue;
    }

    if (
      state === STATE_OBJ_VALUE ||
      state === STATE_ARR_VALUE ||
      state === STATE_ARR_START_OR_END
    ) {
      const startingBundleValue = expectBundleValue && stack.length === 1;
      if (startingBundleValue) {
        expectBundleValue = false;
        bundleValueStart = pos;
        inBundleValue = true;
      }

      if (b === 0x7b /* '{' */) {
        pos += 1;
        stack.push(FRAME_OBJECT);
        state = STATE_OBJ_START_OR_END;
        continue;
      }
      if (b === 0x5b /* '[' */) {
        pos += 1;
        stack.push(FRAME_ARRAY);
        state = STATE_ARR_START_OR_END;
        continue;
      }
      if (b === 0x22 /* '"' */) {
        const strEnd = scanStringEnd(buf, pos, len);
        if (strEnd < 0) {
          return null;
        }
        pos = strEnd + 1;
      } else if (b === 0x74 /* 't' */) {
        if (
          pos + 4 > len ||
          buf[pos + 1] !== 0x72 ||
          buf[pos + 2] !== 0x75 ||
          buf[pos + 3] !== 0x65
        ) {
          return null;
        }
        pos += 4;
      } else if (b === 0x66 /* 'f' */) {
        if (
          pos + 5 > len ||
          buf[pos + 1] !== 0x61 ||
          buf[pos + 2] !== 0x6c ||
          buf[pos + 3] !== 0x73 ||
          buf[pos + 4] !== 0x65
        ) {
          return null;
        }
        pos += 5;
      } else if (b === 0x6e /* 'n' */) {
        if (
          pos + 4 > len ||
          buf[pos + 1] !== 0x75 ||
          buf[pos + 2] !== 0x6c ||
          buf[pos + 3] !== 0x6c
        ) {
          return null;
        }
        pos += 4;
      } else if (b === 0x2d /* '-' */ || (b >= 0x30 && b <= 0x39)) {
        const numEnd = scanNumberEnd(buf, pos, len);
        if (numEnd < 0) {
          return null;
        }
        pos = numEnd;
      } else {
        return null;
      }

      if (startingBundleValue) {
        bundleValueEnd = pos;
        inBundleValue = false;
      }
      state =
        stack[stack.length - 1] === FRAME_OBJECT
          ? STATE_OBJ_COMMA_OR_END
          : STATE_ARR_COMMA_OR_END;
      continue;
    }

    return null;
  }

  pos = skipWhitespace(buf, pos, len);
  if (pos !== len) {
    return null;
  }

  if (hasBundleWrapper) {
    if (bundleValueStart < 0 || bundleValueEnd < bundleValueStart) {
      return null;
    }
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

  return {
    hasBundleWrapper: false,
    duplicateBundleKey: false,
    rawTotalBytes: len,
    rawBundleBytes: len,
    rawEnvelopeBytes: 0,
  };
}
