import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRail } from '../AgentRail';
import {
  localizeStudioStateForLocale,
  synthesizeDeliverableForLocale,
} from '../../domain/case04En';
import { case04StoredId } from '../../domain/case04Ids';
import { LocaleProvider } from '../../domain/i18n';
import {
  addPresetSource,
  approveGraphLead,
  createInitialStudioState,
  deriveKnowledgeGraph,
  focusAllSources,
  formatArtifactAsMarkdown,
  generateArtifactFromKG,
  toggleSliceFocus,
  type StudioState,
} from '../../domain/workspace';

const noop = () => {};

for (const locale of ['zh', 'en'] as const) {
  test(`Sidekick preserves user and model text during and after streaming in ${locale}`, () => {
    const seed = createInitialStudioState();
    const quote = locale === 'zh'
      ? '对比案例 #12 与案例 #13 的病理切片 [SLC-*]'
      : 'Compare Case #12 and Case #13 pathology slices [SLC-*]';
    const state = localizeStudioStateForLocale({
      ...seed,
      agentMessages: [
        ...seed.agentMessages,
        { id: 'user', role: 'user', timestamp: '12:01', text: `User · ${quote}` },
        { id: 'agent', role: 'agent', timestamp: '12:02', text: `Reply · ${quote}` },
      ],
    }, locale);

    const html = renderToStaticMarkup(
      <LocaleProvider locale={locale}>
        <AgentRail
          stage="sources"
          contextLabel="01"
          messages={state.agentMessages}
          graph={deriveKnowledgeGraph(state)}
          open
          workingState={{
            prompt: `Prompt · ${quote}`,
            streamingText: `Streaming · ${quote}`,
            steps: [],
            activeStepIdx: 0,
          }}
          recentPageUpdate={null}
          onToggleOpen={noop}
          onSendMessage={noop}
          onTriggerAction={noop}
          onTraceGraphItem={noop}
          onTriggerGapAction={noop}
        />
      </LocaleProvider>,
    );
    for (const prefix of ['User', 'Reply', 'Prompt', 'Streaming']) {
      assert.ok(html.includes(`${prefix} · ${quote}`));
    }
    assert.match(html, locale === 'zh' ? /11 条研究摘录/ : /11 research excerpts/);
  });
}

test('the English v1 report keeps its original evidence, gaps and citations after later imports and edits', () => {
  const seed = createInitialStudioState();
  const v1 = {
    ...seed.generatedArtifact!,
    id: 'ART-CASE04-V1',
    versionNo: 1,
    markdownContent: formatArtifactAsMarkdown(seed, seed.generatedArtifact!),
  };
  const project = (state: StudioState) => localizeStudioStateForLocale({
    ...state, generatedArtifact: v1, latestArtifact: v1, artifactHistory: [v1],
  }, 'en');
  const before = project(seed).latestArtifact!;
  assert.equal(before.groundedEdgeCount, 4);
  assert.equal(before.groundedNodeCount, 6);
  assert.deepEqual(before.sections.map((s) => s.citedEdgeIds), v1.sections.map((s) => s.citedEdgeIds));
  assert.deepEqual(before.evidenceGaps.map((g) => g.payload), v1.evidenceGaps.map((g) => g.payload));
  assert.match(before.markdownContent!, /R-04 remains a hypothesis/);
  assert.doesNotMatch(before.markdownContent!, /oxidized|62%|48%|SLC-1[234]/);
  const withSensor = addPresetSource(seed, 'PRESET-PDF-SENSOR');
  const withCabinet = addPresetSource(withSensor, 'PRESET-IMG-RELAY');
  const edited = focusAllSources(approveGraphLead(withCabinet, 'REL-06'), false);
  for (const state of [withSensor, withCabinet, edited]) {
    const translated = project(state);
    assert.deepEqual(translated.latestArtifact, before);
    assert.deepEqual(translated.generatedArtifact, before);
    assert.deepEqual(translated.artifactHistory, [before]);
  }

  const revised = { ...v1, sections: v1.sections.map((s) => ({ ...s, body: '案例 #13 的病理切片' })) };
  assert.equal(localizeStudioStateForLocale({ ...seed, latestArtifact: revised }, 'en').latestArtifact, revised);
});

test('switching languages cannot create a report in a project without one', () => {
  const empty = localizeStudioStateForLocale({
    ...createInitialStudioState(),
    generatedArtifact: null,
    latestArtifact: null,
    artifactHistory: [],
  }, 'en');
  assert.equal(empty.generatedArtifact, null);
  assert.equal(empty.latestArtifact, null);
  assert.deepEqual(empty.artifactHistory, []);
});

test('English v1 links preserve namespaced sample excerpt IDs in both prose and Markdown', () => {
  const seed = createInitialStudioState();
  const project = localizeStudioStateForLocale({
    ...seed,
    slices: seed.slices.map((sl) => ({ ...sl, id: case04StoredId(sl.id, 2) })),
  }, 'en');
  const artifact = project.latestArtifact!;
  assert.match(artifact.sections[0].body, /\[SLC-CASE04_2-01\]/);
  assert.match(artifact.markdownContent!, /SLC-CASE04_2-01 \(Page 2/);
  assert.doesNotMatch(artifact.markdownContent!, /SLC-\d+/);
});

test('the R-04 hypothesis, verification and cabinet inspection are separate facts', () => {
  const seed = createInitialStudioState();
  const preview = (state: StudioState) =>
    synthesizeDeliverableForLocale(state, 'framework', 'en')!.sections[2].body;
  const photo = addPresetSource(seed, 'PRESET-IMG-RELAY');
  assert.match(preview(seed), /remains a hypothesis/);
  assert.match(preview(photo), /remains a hypothesis/);
  const offline = localizeStudioStateForLocale(photo, 'en');
  assert.match(offline.latestArtifact!.sections[2].body, /remains a hypothesis/);
  assert.doesNotMatch(offline.artifactHistory![0].sections[2].body, /SLC-12/);
  assert.doesNotMatch(generateArtifactFromKG(photo, 'framework').sections[2].body, /已核验为/);

  const approved = approveGraphLead(seed, 'REL-06');
  assert.equal(approved.relations.find((r) => r.id === 'REL-06')?.edgeNature, 'observed');
  assert.equal(approveGraphLead(seed, 'REL-05').relations.find((r) => r.id === 'REL-05')?.edgeNature, 'tension');
  assert.match(preview(approved), /verified causal link/);
  assert.doesNotMatch(preview(approved), /oxidized|SLC-1[23]/);
  const both = addPresetSource(approved, 'PRESET-IMG-RELAY');
  assert.match(preview(both), /oxidized.*SLC-12.*SLC-13/);
  assert.doesNotMatch(preview(toggleSliceFocus(both, 'SLC-12')), /oxidized|SLC-12/);
});
