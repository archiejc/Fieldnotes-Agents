import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeneratedArtifact } from './data';
import {
  extractSliceCitationIds,
  reportMarkdownFilename,
  resolveExcerptCitations,
  resolveReportSelection,
} from './reportHelpers';

function report(kind: GeneratedArtifact['kind'], versionNo: number): GeneratedArtifact {
  const id = `${kind}-${versionNo}`;
  return {
    id, kind, versionNo,
    title: id,
    subtitle: '',
    markdownContent: `# ${id}\n`,
    sections: [],
    evidenceGaps: [],
    generatedAtVersion: 1,
    groundedNodeCount: 0,
    groundedEdgeCount: 0,
  };
}

test('report selection follows the latest artifact ID across kinds and keeps explicit older choices', () => {
  const framework1 = report('framework', 1);
  const framework2 = report('framework', 2);
  const design1 = report('design', 1);
  const history = [design1, framework2, framework1];
  const latest = resolveReportSelection(design1, history, null);
  assert.equal(latest.activeArtifact, design1);
  assert.equal(latest.versions[latest.latestIndex], design1);
  assert.equal(latest.versionNo, 1);
  assert.equal(resolveReportSelection(design1, history, 'framework-1').activeArtifact, framework1);
  assert.equal(resolveReportSelection(design1, history, 'framework-2').activeArtifact, framework2);
  assert.equal(resolveReportSelection(design1, history, 'missing').activeArtifact, design1);
  assert.equal(resolveReportSelection(null, [], 'framework-2').activeArtifact, null);
});

test('report filenames retain the readable title and selected version without path separators', () => {
  assert.equal(reportMarkdownFilename('Night Walk / Brief', 2), 'night-walk-brief-v2.md');
  assert.equal(reportMarkdownFilename('夜间出行与照明', 1), '夜间出行与照明-v1.md');
  assert.equal(reportMarkdownFilename('...', 3), 'fieldnotes-report-v3.md');
});

test('shared excerpt citation parser catches Chinese ordinals, coordinated lists, and resolves valid citations', () => {
  const orderedSlices = [{ id: 'SLC-01' }, { id: 'SLC-02' }];
  const validSliceIds = new Set(['SLC-01', 'SLC-02']);

  for (const danglingSample of [
    'See 第99条摘录 for confirmation.',
    '依据摘录第99条所得结论。',
    'Grounded in Excerpt 1 and 99 together.',
    '对比第 1、99 条摘录可知。',
    'Excerpts 1, 2, and 99 agree here.',
    'See Excerpt 1-99.',
  ]) {
    const res = resolveExcerptCitations(danglingSample, { orderedSlices, validSliceIds });
    assert.ok(
      res.danglingRefs.length >= 1,
      `Expected dangling ref in sample: ${danglingSample}`,
    );
  }

  for (const validSample of [
    'Supported by Excerpt 1.',
    '参考摘录 1 的观测。',
    '详见第1条摘录。',
    '据SLC-01 所述。',
  ]) {
    assert.deepEqual(
      extractSliceCitationIds(validSample, { orderedSlices, validSliceIds }),
      ['SLC-01'],
      `Expected workspace-context extractSliceCitationIds -> ['SLC-01'] for: ${validSample}`,
    );
    assert.deepEqual(
      extractSliceCitationIds(validSample),
      ['SLC-01'],
      `Expected 1-arg extractSliceCitationIds -> ['SLC-01'] for: ${validSample}`,
    );
  }
});
