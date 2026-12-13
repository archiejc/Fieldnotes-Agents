import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeneratedArtifact } from './data';
import { reportMarkdownFilename, resolveReportSelection } from './reportHelpers';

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
