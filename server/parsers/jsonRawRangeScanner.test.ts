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
