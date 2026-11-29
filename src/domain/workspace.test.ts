import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addCustomNoteSource,
  addEntityType,
  addManualMention,
  addManualRelation,
  addPresetSource,
  addRelationType,
  applyOntologyLens,
  applySliceFocusCluster,
  applySliceIdsFocus,
  approveHighConfidence,
  createInitialStudioState,
  deriveKnowledgeGraph,
  focusAllSources,
  generateArtifactFromKG,
  includeSlicesInFocus,
  jumpToCuratedSlice,
  jumpToSourceSubPage,
  resetToColdStart,
  reviewMention,
  reviewRelation,
  sendAgentMessage,
  setSourcesSubPage,
  toggleSliceFocus,
  toggleSourceInclusion,
} from './workspace';
import { computeSliceDistribution } from './distribution';

test('initial state opens on Sources with 10 preprocessed data slices and aggregates canonical KG nodes', () => {
  const state = createInitialStudioState();
  assert.equal(state.stage, 'sources');
  assert.equal(state.sources.length, 4);
  assert.equal(state.slices.length, 10);
  const modalities = state.sources.map((s) => s.modality).sort();
  assert.deepEqual(modalities, ['audio', 'image', 'pdf', 'transcript']);

  const verifiedOnly = deriveKnowledgeGraph(state, false);
  // Lamp #07 is verified in both PDF (SRC-01) and Image (SRC-04)
  const lampNode = verifiedOnly.nodes.find((n) => n.id === 'node-lamp-07');
  assert.ok(lampNode);
  assert.deepEqual(lampNode.modalities.sort(), ['image', 'pdf']);
  assert.equal(verifiedOnly.edges.length, 4);
});

test('focusing a slice cluster or toggling individual slices scopes downstream KG entities cleanly', () => {
  let state = createInitialStudioState();

  // Focus only on "Repair vs. Darkness" cluster -> commuter detour slice (SLC-03, Resident Lin) is unfocused
  state = applySliceFocusCluster(state, 'contradiction');
  const focusedContradiction = state.slices.filter((sl) => sl.focused);
  assert.equal(focusedContradiction.length, 6);
  const scopedGraph = deriveKnowledgeGraph(state, true);
  assert.equal(scopedGraph.nodes.some((n) => n.id === 'node-lin'), false);
  assert.equal(scopedGraph.nodes.some((n) => n.id === 'node-lamp-07'), true);

  // Toggling SLC-03 back into focus restores Resident Lin to the active scope
  state = toggleSliceFocus(state, 'SLC-03');
  assert.equal(deriveKnowledgeGraph(state, true).nodes.some((n) => n.id === 'node-lin'), true);

  // Clearing all sources unfocuses all slices, and selecting all restores all 10
  state = focusAllSources(state, false);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 0);
  state = focusAllSources(state, true);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 10);
});

test('cold-start ontology reset clears schema and applying agent lens restores structured NER/REL types', () => {
  let state = createInitialStudioState();
  state = resetToColdStart(state);
  assert.equal(state.ontologyColdStart, true);
  assert.equal(state.entityTypes.length, 0);
  assert.equal(deriveKnowledgeGraph(state, true).nodes.length, 0);

  state = applyOntologyLens(state, 'safety');
  assert.equal(state.ontologyColdStart, false);
  assert.equal(state.entityTypes.length, 4);

  const addedEntity = addEntityType(state, 'SensorMetric', 'forest', 'Quantitative footfall count');
  assert.equal(addedEntity.error, null);
  state = addedEntity.state;
  assert.equal(state.entityTypes.length, 5);

  const addedRel = addRelationType(
    state,
    'corroborates metric',
    state.entityTypes[0].id,
    state.entityTypes[4].id,
    'Links witness report to sensor count',
  );
  assert.equal(addedRel.error, null);
  assert.ok(addedRel.state.relationTypes.some((r) => r.name === 'CORROBORATES_METRIC'));
});

test('NER & REL labeling workflow approves candidates, supports manual tagging/linking, and updates KG artifacts', () => {
  let state = createInitialStudioState();
  const beforeArtifact = generateArtifactFromKG(state, 'contradictions');
  assert.match(beforeArtifact.sections[0].body, /UNVERIFIED LEAD/);

  // Approve Relay R-04 mentions and REL-05 (CONTRADICTS) + REL-06 (TRIGGERS)
  state = approveHighConfidence(state);
  const verifiedGraph = deriveKnowledgeGraph(state, false);
  assert.ok(verifiedGraph.edges.some((e) => e.id === 'REL-05'));
  assert.ok(verifiedGraph.edges.some((e) => e.id === 'REL-06'));

  const afterArtifact = generateArtifactFromKG(state, 'contradictions');
  assert.match(afterArtifact.sections[0].body, /CONFIRMED CONFLICT IN KG/);

  // Manual mention + manual relation validation and creation
  const badMention = addManualMention(state, {
    canonicalName: '',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-02',
    locator: 'Turn 03',
    excerpt: '',
  });
  assert.ok(badMention.error);

  const goodMention = addManualMention(state, {
    canonicalName: 'Cafe Storefront Sign',
    entityTypeId: 'ET-ASSET',
    sourceId: 'SRC-02',
    locator: 'Turn 02 · 21:06',
    excerpt: 'where the cafe storefronts stay lit',
  });
  assert.equal(goodMention.error, null);
  state = goodMention.state;

  const newNode = deriveKnowledgeGraph(state, false).nodes.find(
    (n) => n.name === 'Cafe Storefront Sign',
  );
  assert.ok(newNode);

  const manualRel = addManualRelation(state, {
    fromNodeId: newNode.id,
    relationTypeId: 'RT-LOCATED',
    toNodeId: 'node-south-street',
    sourceId: 'SRC-02',
    evidenceNote: 'Storefront sign illuminates South Street detour.',
  });
  assert.equal(manualRel.error, null);
  assert.equal(deriveKnowledgeGraph(manualRel.state, false).edges.length, verifiedGraph.edges.length + 1);
});

test('excluding a source unfocuses its slices and adding preset/custom sources expands preprocessed slices', () => {
  let state = createInitialStudioState();
  // Exclude SRC-02 (Resident Lin interview) -> Resident Lin node disappears from KG
  state = toggleSourceInclusion(state, 'SRC-02');
  assert.equal(state.slices.filter((sl) => sl.sourceId === 'SRC-02' && sl.focused).length, 0);
  const withoutInterview = deriveKnowledgeGraph(state, true);
  assert.equal(withoutInterview.nodes.some((n) => n.id === 'node-lin'), false);

  // Add preset inspection photo SRC-05 -> adds 2 new Vision Crop slices
  state = addPresetSource(state, 'PRESET-IMG-RELAY');
  assert.equal(state.sources.length, 5);
  assert.equal(state.slices.length, 12);

  // Add custom field note -> preprocesses into 1 new slice
  const custom = addCustomNoteSource(
    state,
    'Electrician Follow-Up Note',
    'transcript',
    'Checked Lamp #07 pole base fuse; fuse is intact.',
  );
  assert.equal(custom.error, null);
  assert.equal(custom.state.sources.length, 6);
  assert.equal(custom.state.slices.length, 13);

  // Rejecting a relation removes it from graph
  const afterReject = reviewRelation(custom.state, 'REL-01', 'rejected');
  assert.equal(deriveKnowledgeGraph(afterReject, true).edges.some((e) => e.id === 'REL-01'), false);

  // Reviewing mention updates status
  const afterMentionReject = reviewMention(afterReject, 'M-01', 'rejected');
  assert.equal(afterMentionReject.mentions.find((m) => m.id === 'M-01')?.status, 'rejected');

  // Agent chat appends user and agent turns with actionable chips
  const chatted = sendAgentMessage(afterMentionReject, 'Help me figure out an ontology');
  assert.equal(chatted.agentMessages.length, INITIAL_STATE_MSG_LEN + 2);
  assert.ok((chatted.agentMessages.at(-1)?.actions?.length ?? 0) > 0);
});

test('computeSliceDistribution ranks high-density entity mentions and source themes and scopes slice focus', () => {
  let state = createInitialStudioState();

  // 1. Entity Mentions distribution ranks Lamp #07 (5 slices, 4 modalities) at peak density
  const entityDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    mentions: state.mentions,
    sourceFilterId: null,
    mode: 'entities',
  });
  assert.equal(entityDist.poolSize, 10);
  assert.ok(entityDist.peakCluster);
  assert.equal(entityDist.peakCluster.id, 'node-lamp-07');
  assert.equal(entityDist.peakCluster.totalCount, 5);
  assert.equal(entityDist.peakCluster.modalityCount, 4);
  assert.equal(entityDist.peakCluster.isHighDensity, true);

  const linCluster = entityDist.items.find((i) => i.id === 'node-lin');
  assert.ok(linCluster);
  assert.equal(linCluster.totalCount, 2);
  assert.equal(linCluster.modalityCount, 1);
  assert.equal(linCluster.isHighDensity, false);

  // 2. Source Themes distribution ranks Repair vs. Darkness (6 slices, 4 modalities) at peak density
  const themeDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    mentions: state.mentions,
    sourceFilterId: null,
    mode: 'themes',
  });
  assert.ok(themeDist.peakCluster);
  assert.equal(themeDist.peakCluster.id, 'contradiction');
  assert.equal(themeDist.peakCluster.totalCount, 6);
  assert.equal(themeDist.peakCluster.modalityCount, 4);

  // 3. Focusing an entity cluster scopes slices & downstream KG cleanly
  const relayCluster = entityDist.items.find((i) => i.id === 'node-relay-r04');
  assert.ok(relayCluster);
  assert.equal(relayCluster.totalCount, 3);
  state = applySliceIdsFocus(state, relayCluster.sliceIds, relayCluster.label);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 3);
  // SRC-02 (Resident Lin transcript) has no R-04 slices, so it is automatically excluded
  assert.equal(state.sources.find((s) => s.id === 'SRC-02')?.included, false);

  // 4. Adding inspection photo preset dynamically grows Wall Relay Cabinet R-04 cluster
  state = addPresetSource(state, 'PRESET-IMG-RELAY');
  const updatedEntityDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    mentions: state.mentions,
    sourceFilterId: null,
    mode: 'entities',
  });
  const updatedRelay = updatedEntityDist.items.find((i) => i.id === 'node-relay-r04');
  assert.ok(updatedRelay);
  assert.equal(updatedRelay.totalCount, 4);
});

test('Data Curation tab jumps to dedicated source-type sub-pages and computes per-modality information clusters', () => {
  let state = createInitialStudioState();
  assert.equal(state.sourcesSubPage, 'curation');
  assert.equal(state.highlightedSliceId, null);

  // Clicking curated slice SLC-06 in Data Curation list jumps straight to MP3 Audio sub-page
  state = jumpToCuratedSlice(state, 'SLC-06');
  assert.equal(state.sourcesSubPage, 'audio');
  assert.equal(state.highlightedSliceId, 'SLC-06');

  // Audio sub-page distribution chart scopes strictly to the 3 MP3 slices
  const audioThemeDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    mentions: state.mentions,
    sourceFilterId: state.sourceFilterId,
    modalityFilter: 'audio',
    mode: 'themes',
  });
  assert.equal(audioThemeDist.poolSize, 3);
  assert.equal(audioThemeDist.peakCluster?.id, 'contradiction');
  assert.equal(audioThemeDist.peakCluster?.totalCount, 2);

  // Photo sub-page distribution chart scopes strictly to the 3 Image vision crops
  const photoEntityDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    mentions: state.mentions,
    sourceFilterId: null,
    modalityFilter: 'image',
    mode: 'entities',
  });
  assert.equal(photoEntityDist.poolSize, 3);
  assert.equal(photoEntityDist.peakCluster?.id, 'node-lamp-07');
  assert.equal(photoEntityDist.peakCluster?.totalCount, 2);

  // Jumping via left Sources panel opens that file's modality sub-page, and clearing returns to Data Curation
  state = jumpToSourceSubPage(state, 'SRC-01');
  assert.equal(state.sourcesSubPage, 'pdf');
  assert.equal(state.sourceFilterId, 'SRC-01');

  state = setSourcesSubPage(state, 'curation');
  assert.equal(state.sourcesSubPage, 'curation');
  assert.equal(state.sourceFilterId, null);

  // Re-including modality slices restores focus cleanly
  state = focusAllSources(state, false);
  state = includeSlicesInFocus(state, ['SLC-01', 'SLC-02']);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 2);
  assert.equal(state.sources.find((s) => s.id === 'SRC-01')?.included, true);
});

const INITIAL_STATE_MSG_LEN = 1;
