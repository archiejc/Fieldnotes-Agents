import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspectImportPayloadRawRanges } from './jsonRawRangeScanner';

describe('inspectImportPayloadRawRanges (R5-03)', () => {
  it('measures exact raw UTF-8 byte ranges for compact, internal-space, and pretty-printed bundles', () => {
    const bundle = {
      formatVersion: 'fieldnotes-project-export-v1',
      project: { id: 'p-1', title: 'Test 审阅☕' },
      payload: 'X'.repeat(200),
    };
    const compactBundleStr = JSON.stringify(bundle);
    const compactWrap = Buffer.from(
      JSON.stringify({ bundle, mode: 'create_new', title: 'Outer 审阅' }),
      'utf8',
    );
    const compactRanges = inspectImportPayloadRawRanges(compactWrap);
    assert.ok(compactRanges);
    assert.equal(compactRanges.hasBundleWrapper, true);
    assert.equal(compactRanges.duplicateBundleKey, false);
    assert.equal(compactRanges.rawTotalBytes, compactWrap.byteLength);
    assert.equal(
      compactRanges.rawBundleBytes,
      Buffer.byteLength(compactBundleStr, 'utf8'),
    );
    assert.equal(
      compactRanges.rawEnvelopeBytes,
      compactWrap.byteLength - Buffer.byteLength(compactBundleStr, 'utf8'),
    );

    // Internal space right after '{' inside "bundle" belongs to rawBundleBytes, NOT rawEnvelopeBytes
    assert.equal(compactBundleStr[0], '{');
    const innerSpaceBundleStr = `{ ${compactBundleStr.slice(1)}`;
    const innerSpaceWrap = Buffer.from(
      `{"bundle":${innerSpaceBundleStr},"mode":"create_new"}`,
      'utf8',
    );
    const innerSpaceRanges = inspectImportPayloadRawRanges(innerSpaceWrap);
    assert.ok(innerSpaceRanges);
    assert.equal(
      innerSpaceRanges.rawBundleBytes,
      Buffer.byteLength(compactBundleStr, 'utf8') + 1,
    );
    assert.equal(
      innerSpaceRanges.rawEnvelopeBytes,
      Buffer.byteLength('{"bundle":,"mode":"create_new"}', 'utf8'),
    );

    // 2-space pretty-printed bundle (~320 KB) keeps outer envelope exact (256 B)
    const largeItems = Array.from({ length: 2500 }, (_, i) => ({
      id: `SLC-${i}`,
      text: `Excerpt line ${i} with nested {"bundle": true}`,
    }));
    const prettyBundleStr = JSON.stringify({ items: largeItems }, null, 2);
    assert.ok(Buffer.byteLength(prettyBundleStr, 'utf8') > 150_000);
    const baseOuter = '{"mode":"create_new","bundle":,"title":""}';
    const titlePadLen = 256 - Buffer.byteLength(baseOuter, 'utf8');
    assert.ok(titlePadLen > 0);
    const prettyWrap = Buffer.from(
      `{"mode":"create_new","bundle":${prettyBundleStr},"title":"${'T'.repeat(titlePadLen)}"}`,
      'utf8',
    );
    const prettyRanges = inspectImportPayloadRawRanges(prettyWrap);
    assert.ok(prettyRanges);
    assert.equal(prettyRanges.hasBundleWrapper, true);
    assert.equal(
      prettyRanges.rawBundleBytes,
      Buffer.byteLength(prettyBundleStr, 'utf8'),
    );
    assert.equal(prettyRanges.rawEnvelopeBytes, 256);
    assert.equal(prettyRanges.rawTotalBytes, prettyWrap.byteLength);
  });

  it('bills outer whitespace outside "bundle" strictly to rawEnvelopeBytes', () => {
    const bundleStr = '{"a":1}';
    const outerSpaces = ' '.repeat(65_537);
    const raw = Buffer.from(
      `{"bundle": ${outerSpaces}${bundleStr}${outerSpaces},"mode":"create_new"}`,
      'utf8',
    );
    const ranges = inspectImportPayloadRawRanges(raw);
    assert.ok(ranges);
    assert.equal(ranges.hasBundleWrapper, true);
    assert.equal(ranges.rawBundleBytes, Buffer.byteLength(bundleStr, 'utf8'));
    assert.equal(ranges.rawEnvelopeBytes, raw.byteLength - Buffer.byteLength(bundleStr, 'utf8'));
    assert.ok(ranges.rawEnvelopeBytes > 65_536);
  });

  it('supports bare legacy backups without top-level "bundle" and handles scalar/empty values', () => {
    const bare = Buffer.from('  { "formatVersion": "v1", "nested": { "bundle": 1 } }  ', 'utf8');
    const bareRanges = inspectImportPayloadRawRanges(bare);
    assert.ok(bareRanges);
    assert.equal(bareRanges.hasBundleWrapper, false);
    assert.equal(bareRanges.duplicateBundleKey, false);
    assert.equal(bareRanges.rawTotalBytes, bare.byteLength);
    assert.equal(bareRanges.rawBundleBytes, bare.byteLength);
    assert.equal(bareRanges.rawEnvelopeBytes, 0);

    for (const [valStr, expectedLen] of [
      ['null', 4],
      ['{}', 2],
      ['[]', 2],
      ['123.45e-2', 9],
      ['"🧪ok"', Buffer.byteLength('"🧪ok"', 'utf8')],
    ] as const) {
      const wrapped = Buffer.from(`{"bundle": ${valStr} }`, 'utf8');
      const r = inspectImportPayloadRawRanges(wrapped);
      assert.ok(r);
      assert.equal(r.hasBundleWrapper, true);
      assert.equal(r.rawBundleBytes, expectedLen);
      assert.equal(r.rawEnvelopeBytes, wrapped.byteLength - expectedLen);
    }
  });

  it('detects escaped "bun\\u0064le" keys, duplicate top-level "bundle" keys, deep nesting, and malformed inputs', () => {
    const escapedKey = Buffer.from('{"bun\\u0064le":{"ok":true},"mode":"create_new"}', 'utf8');
    const escapedRanges = inspectImportPayloadRawRanges(escapedKey);
    assert.ok(escapedRanges);
    assert.equal(escapedRanges.hasBundleWrapper, true);
    assert.equal(escapedRanges.duplicateBundleKey, false);
    assert.equal(escapedRanges.rawBundleBytes, Buffer.byteLength('{"ok":true}', 'utf8'));

    const dupLiteral = Buffer.from('{"bundle":{"a":1},"mode":"create_new","bundle":{"b":2}}', 'utf8');
    const dupLiteralRanges = inspectImportPayloadRawRanges(dupLiteral);
    assert.ok(dupLiteralRanges);
    assert.equal(dupLiteralRanges.duplicateBundleKey, true);

    const dupEscaped = Buffer.from('{"bundle":{"a":1},"bun\\u0064le":{"b":2}}', 'utf8');
    const dupEscapedRanges = inspectImportPayloadRawRanges(dupEscaped);
    assert.ok(dupEscapedRanges);
    assert.equal(dupEscapedRanges.duplicateBundleKey, true);

    // Deep nesting (5,500 levels) must succeed iteratively without stack overflow
    const depth = 5500;
    const deepInner = `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
    const deepWrapped = Buffer.from(`{"bundle":${deepInner},"mode":"create_new"}`, 'utf8');
    const deepRanges = inspectImportPayloadRawRanges(deepWrapped);
    assert.ok(deepRanges);
    assert.equal(deepRanges.hasBundleWrapper, true);
    assert.equal(deepRanges.rawBundleBytes, Buffer.byteLength(deepInner, 'utf8'));

    // Malformed / non-object roots return null cleanly without throwing
    for (const invalid of [
      Buffer.from('[]', 'utf8'),
      Buffer.from('{"bundle":', 'utf8'),
      Buffer.from('{"bundle":{}', 'utf8'),
      Buffer.from('{"bundle":{}} trailing', 'utf8'),
      Buffer.from('{"bundle":"\x01"}', 'utf8'),
      Buffer.from([0x7b, 0x22, 0x62, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]),
    ]) {
      assert.equal(inspectImportPayloadRawRanges(invalid), null);
    }
  });
});

describe('inspectImportPayloadRawRanges UTF-8 BOM (R6-04)', () => {
  const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

  function withBom(input: string | Buffer): Buffer {
    const body = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    return Buffer.concat([UTF8_BOM, body]);
  }

  function buildExactCompactBundle(targetBytes: number): string {
    const base = {
      formatVersion: 'fieldnotes-project-export-v1',
      payload: '',
    };
    const baseLen = Buffer.byteLength(JSON.stringify(base), 'utf8');
    assert.ok(
      targetBytes >= baseLen,
      `targetBytes (${targetBytes}) must be >= baseLen (${baseLen})`,
    );
    return JSON.stringify({
      ...base,
      payload: 'X'.repeat(targetBytes - baseLen),
    });
  }

  function buildBomWrappedBuffer(
    rawBundleJson: string,
    opts: { key?: string; targetEnvelopeBytes: number; leadingOuterWs?: string },
  ): Buffer {
    const keyToken = opts.key ? `"${opts.key}"` : '"bundle"';
    const leadingWs = opts.leadingOuterWs ?? '';
    const prefix = `${leadingWs}{${keyToken}:`;
    const middle = ',"mode":"create_new","title":"';
    const suffix = '"}';
    const fixedOuterBytes =
      UTF8_BOM.byteLength +
      Buffer.byteLength(prefix, 'utf8') +
      Buffer.byteLength(middle, 'utf8') +
      Buffer.byteLength(suffix, 'utf8');
    const padBytes = opts.targetEnvelopeBytes - fixedOuterBytes;
    assert.ok(
      padBytes >= 0,
      `fixedOuterBytes (${fixedOuterBytes}) exceeds target (${opts.targetEnvelopeBytes})`,
    );
    const body = `${prefix}${rawBundleJson}${middle}${'E'.repeat(padBytes)}${suffix}`;
    const buf = withBom(body);
    assert.equal(
      buf.byteLength - Buffer.byteLength(rawBundleJson, 'utf8'),
      opts.targetEnvelopeBytes,
    );
    return buf;
  }

  it('detects duplicate literal and escaped top-level "bundle" keys identically with and without UTF-8 BOM across all value types', () => {
    const payloads = [
      '{"bundle":null,"bundle":{"ok":true}}',
      '{"bundle":{"ok":true},"bundle":null}',
      '{"bundle":{},"bundle":123}',
      '{"bundle":true,"bundle":[1,2]}',
      '{"bundle":[1,2],"bundle":"scalar"}',
      '{"bundle":null,"\\u0062undle":{"ok":true}}',
      '{"\\u0062undle":{"ok":true},"bundle":null}',
      '{"bundle":42,"\\u0062undle":[]}',
      '{"\\u0062undle":[1],"bundle":{}}',
      '{"bundle":{"a":1},"bun\\u0064le":{"b":2}}',
      '{"bun\\u0064le":{"b":2},"bundle":{"a":1}}',
    ];

    for (const jsonText of payloads) {
      const noBom = inspectImportPayloadRawRanges(Buffer.from(jsonText, 'utf8'));
      const bom = inspectImportPayloadRawRanges(withBom(jsonText));
      assert.ok(noBom, `Expected non-null without BOM for ${jsonText}`);
      assert.ok(bom, `Expected non-null with BOM for ${jsonText}`);
      assert.equal(noBom.hasBundleWrapper, true);
      assert.equal(bom.hasBundleWrapper, true);
      assert.equal(noBom.duplicateBundleKey, true, `noBom duplicate check failed for ${jsonText}`);
      assert.equal(bom.duplicateBundleKey, true, `bom duplicate check failed for ${jsonText}`);
      assert.equal(bom.rawBundleBytes, noBom.rawBundleBytes);
      assert.equal(bom.rawTotalBytes, noBom.rawTotalBytes + UTF8_BOM.byteLength);
      assert.equal(bom.rawEnvelopeBytes, noBom.rawEnvelopeBytes + UTF8_BOM.byteLength);
    }
  });

  it('counts 3-byte UTF-8 BOM in rawEnvelopeBytes and rawTotalBytes while preserving exact 57,419 B rawBundleBytes across inner-space, compact, and escaped "\\u0062undle" keys', () => {
    const compact57419 = buildExactCompactBundle(57_419);
    assert.equal(Buffer.byteLength(compact57419, 'utf8'), 57_419);

    const compact57418 = buildExactCompactBundle(57_418);
    assert.equal(compact57418[0], '{');
    const innerSpace57419 = `{ ${compact57418.slice(1)}`;
    assert.equal(Buffer.byteLength(innerSpace57419, 'utf8'), 57_419);

    for (const [label, rawBundleJson, key] of [
      ['BOM + inner-space', innerSpace57419, undefined],
      ['BOM + escaped \\u0062undle + inner-space', innerSpace57419, '\\u0062undle'],
      ['BOM + compact', compact57419, undefined],
    ] as const) {
      for (const targetEnvelopeBytes of [65_536, 65_537] as const) {
        const buf = buildBomWrappedBuffer(rawBundleJson, {
          key,
          targetEnvelopeBytes,
        });
        const ranges = inspectImportPayloadRawRanges(buf);
        assert.ok(ranges, `Expected ranges for ${label} @ ${targetEnvelopeBytes}`);
        assert.equal(ranges.hasBundleWrapper, true);
        assert.equal(ranges.duplicateBundleKey, false);
        assert.equal(ranges.rawBundleBytes, 57_419, label);
        assert.equal(ranges.rawEnvelopeBytes, targetEnvelopeBytes, label);
        assert.equal(ranges.rawTotalBytes, buf.byteLength, label);
        assert.equal(ranges.rawTotalBytes, 57_419 + targetEnvelopeBytes, label);
        assert.equal(
          buf.subarray(ranges.bundleValueStart!, ranges.bundleValueEnd!).toString('utf8'),
          rawBundleJson,
        );
      }
    }
  });

  it('handles UTF-8 BOM with nested {"x":{"bundle":{},"名":"☕"},"bundle":...}, outer whitespace before "{", and bare legacy backups', () => {
    const innerBundle = '{"formatVersion":"v1","title":"审阅☕"}';
    const nestedOuterPrefix = '{"x":{"bundle":{},"名":"☕"},"bundle":';
    const nestedOuterSuffix = ',"mode":"create_new"}';
    const nestedBuf = withBom(`${nestedOuterPrefix}${innerBundle}${nestedOuterSuffix}`);
    const nestedRanges = inspectImportPayloadRawRanges(nestedBuf);
    assert.ok(nestedRanges);
    assert.equal(nestedRanges.hasBundleWrapper, true);
    assert.equal(nestedRanges.duplicateBundleKey, false);
    assert.equal(nestedRanges.rawBundleBytes, Buffer.byteLength(innerBundle, 'utf8'));
    assert.equal(nestedRanges.rawTotalBytes, nestedBuf.byteLength);
    assert.equal(
      nestedRanges.rawEnvelopeBytes,
      UTF8_BOM.byteLength +
        Buffer.byteLength(nestedOuterPrefix, 'utf8') +
        Buffer.byteLength(nestedOuterSuffix, 'utf8'),
    );

    const outerWsBuf = buildBomWrappedBuffer(innerBundle, {
      targetEnvelopeBytes: 128,
      leadingOuterWs: ' \t\r\n  ',
    });
    const outerWsRanges = inspectImportPayloadRawRanges(outerWsBuf);
    assert.ok(outerWsRanges);
    assert.equal(outerWsRanges.hasBundleWrapper, true);
    assert.equal(outerWsRanges.duplicateBundleKey, false);
    assert.equal(outerWsRanges.rawBundleBytes, Buffer.byteLength(innerBundle, 'utf8'));
    assert.equal(outerWsRanges.rawEnvelopeBytes, 128);
    assert.equal(outerWsRanges.rawTotalBytes, outerWsBuf.byteLength);

    const bareBuf = withBom(
      '  {"formatVersion":"fieldnotes-project-export-v1","nested":{"bundle":1}}  ',
    );
    const bareRanges = inspectImportPayloadRawRanges(bareBuf);
    assert.ok(bareRanges);
    assert.equal(bareRanges.hasBundleWrapper, false);
    assert.equal(bareRanges.duplicateBundleKey, false);
    assert.equal(bareRanges.rawTotalBytes, bareBuf.byteLength);
    assert.equal(bareRanges.rawBundleBytes, bareBuf.byteLength);
    assert.equal(bareRanges.rawEnvelopeBytes, 0);
  });

  it('rejects double BOM, non-leading BOM, BOM-only, partial BOM, BOM + array, and malformed BOM inputs with null', () => {
    for (const invalid of [
      Buffer.concat([UTF8_BOM, UTF8_BOM, Buffer.from('{}', 'utf8')]),
      Buffer.concat([UTF8_BOM, Buffer.from(' ', 'utf8'), UTF8_BOM, Buffer.from('{}', 'utf8')]),
      Buffer.concat([Buffer.from(' ', 'utf8'), UTF8_BOM, Buffer.from('{}', 'utf8')]),
      UTF8_BOM,
      Buffer.from([0xef, 0xbb]),
      withBom('[]'),
      withBom('{"bundle":'),
      withBom('{"bundle":{}} trailing'),
    ]) {
      assert.equal(inspectImportPayloadRawRanges(invalid), null);
    }
  });
});

