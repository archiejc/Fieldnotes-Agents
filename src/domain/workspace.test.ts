import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addCustomNoteSource,
  addEntityType,
  addManualRelation,
  addPresetSource,
  addRelationType,
  applyCurateFilters,
  applyOntologyLens,
  applySliceFocusCluster,
  applySliceIdsFocus,
  approveAllHighStakesLeads,
  approveGraphLead,
  createInitialStudioState,
  deriveKnowledgeGraph,
  dismissStageNudge,
  focusAllSources,
  formatArtifactAsMarkdown,
  generateArtifactFromKG,
  getActiveStageNudge,
  includeSlicesInFocus,
  jumpToCuratedSlice,
  jumpToSourceSubPage,
  planSidekickThinkingSteps,
  resetCurateFilters,
  resetToColdStart,
  reviewRelation,
  sendAgentMessage,
  setSourcesSubPage,
  toggleSliceFocus,
  toggleSourceInclusion,
  updateOrMergeNode,
} from './workspace';
import { computeSliceDistribution } from './distribution';

test('initial state opens on Curate with 5 sources across 4 pure media modalities (document, audio, image, video) and 11 slices', () => {
  const state = createInitialStudioState();
  assert.equal(state.stage, 'sources');
  assert.equal(state.sources.length, 5);
  assert.equal(state.slices.length, 11);
  const distinctModalities = Array.from(new Set(state.sources.map((s) => s.modality))).sort();
  assert.deepEqual(distinctModalities, ['audio', 'document', 'image', 'video']);

  const verifiedOnly = deriveKnowledgeGraph(state, false);
  const lampNode = verifiedOnly.nodes.find((n) => n.id === 'node-lamp-07');
  assert.ok(lampNode);
  assert.deepEqual(lampNode.modalities.sort(), ['document', 'image', 'video']);
  assert.equal(verifiedOnly.edges.length, 4);

  const fullGraph = deriveKnowledgeGraph(state, true);
  const pendingLeads = fullGraph.edges.filter((e) => e.status === 'suggested');
  assert.equal(pendingLeads.length, 2);
  assert.deepEqual(
    pendingLeads.map((e) => e.id).sort(),
    ['REL-05', 'REL-06'],
  );
});

test('atomic lead approval verifies ghost endpoint mentions so newly approved edges stay visible in Verified KG & artifacts', () => {
  let state = createInitialStudioState();

  assert.equal(
    deriveKnowledgeGraph(state, false).nodes.some((n) => n.id === 'node-relay-r04'),
    false,
  );

  state = approveGraphLead(state, 'REL-06');
  const verifiedAfterR04 = deriveKnowledgeGraph(state, false);
  assert.equal(
    verifiedAfterR04.nodes.some((n) => n.id === 'node-relay-r04'),
    true,
  );
  assert.equal(
    verifiedAfterR04.edges.some((e) => e.id === 'REL-06'),
    true,
  );

  const frameworkAfterR04 = generateArtifactFromKG(state, 'framework');
  assert.match(frameworkAfterR04.sections[2].body, /Wall Relay Cabinet R-04 is verified/);

  const beforeAudit = generateArtifactFromKG(state, 'contradictions');
  assert.match(beforeAudit.sections[0].body, /UNVERIFIED LEAD/);

  state = approveAllHighStakesLeads(state);
  const afterAudit = generateArtifactFromKG(state, 'contradictions');
  assert.match(afterAudit.sections[0].body, /CONFIRMED CONFLICT IN KG/);
});

test('slice-level scoping cleanly filters both KG nodes and slice-anchored relations', () => {
  let state = createInitialStudioState();

  // Focus only on "Repair vs. Darkness" -> 7 contradiction slices across document, audio, image, video
  state = applySliceFocusCluster(state, 'contradiction');
  assert.equal(state.slices.filter((sl) => sl.focused).length, 7);
  const scopedGraph = deriveKnowledgeGraph(state, true);
  assert.equal(scopedGraph.nodes.some((n) => n.id === 'node-lin'), false);
  assert.equal(scopedGraph.edges.some((e) => e.id === 'REL-03'), false);
  assert.equal(scopedGraph.nodes.some((n) => n.id === 'node-lamp-07'), true);

  state = toggleSliceFocus(state, 'SLC-03');
  assert.equal(deriveKnowledgeGraph(state, true).nodes.some((n) => n.id === 'node-lin'), true);
  assert.equal(deriveKnowledgeGraph(state, true).edges.some((e) => e.id === 'REL-03'), true);

  state = focusAllSources(state, false);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 0);
  state = focusAllSources(state, true);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 11);
});

test('ontology lenses preserve human-verified decisions when switching lenses and support custom types', () => {
  let state = createInitialStudioState();
  state = approveGraphLead(state, 'REL-05');
  assert.equal(state.relations.find((r) => r.id === 'REL-05')?.status, 'verified');

  state = applyOntologyLens(state, 'safety');
  assert.equal(deriveKnowledgeGraph(state, false).edges.some((e) => e.id === 'REL-05'), false);

  state = applyOntologyLens(state, 'balanced');
  assert.equal(deriveKnowledgeGraph(state, false).edges.some((e) => e.id === 'REL-05'), true);

  state = resetToColdStart(state);
  assert.equal(state.ontologyColdStart, true);
  assert.equal(state.entityTypes.length, 0);
  assert.equal(deriveKnowledgeGraph(state, true).nodes.length, 0);

  state = applyOntologyLens(state, 'safety');
  const addedEntity = addEntityType(state, 'SensorMetric', 'forest', 'Quantitative footfall count');
  assert.equal(addedEntity.error, null);
  state = addedEntity.state;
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

test('theme scoping in Ontology accurately surfaces found vs. to-investigate entities and relations', () => {
  let state = createInitialStudioState();

  // Hardware theme preserves GridAsset (Lamp #07 found, R-04 to investigate) + TRIGGERS lead
  state = applySliceFocusCluster(state, 'hardware');
  const hwGraph = deriveKnowledgeGraph(state, true);
  assert.equal(hwGraph.nodes.some((n) => n.id === 'node-lin'), false);
  assert.equal(hwGraph.nodes.some((n) => n.id === 'node-relay-r04' && n.verifiedCount === 0), true);
  assert.equal(hwGraph.edges.some((e) => e.id === 'REL-06' && e.status === 'suggested'), true);
  assert.equal(hwGraph.edges.some((e) => e.id === 'REL-01' && e.status === 'verified'), true);

  // Mobility theme surfaces Actor + Corridor behavioral routes and hides Maintenance records
  state = applySliceFocusCluster(state, 'mobility');
  const mobGraph = deriveKnowledgeGraph(state, true);
  assert.equal(mobGraph.nodes.some((n) => n.id === 'node-lin' && n.verifiedCount > 0), true);
  assert.equal(mobGraph.nodes.some((n) => n.id === 'node-wo-612'), false);
  assert.deepEqual(
    mobGraph.edges.map((e) => e.id).sort(),
    ['REL-03', 'REL-04'],
  );

  // Maintenance Chain lens + Contradiction theme keeps both high-stakes leads visible to investigate
  state = applySliceFocusCluster(state, 'contradiction');
  state = applyOntologyLens(state, 'audit');
  const auditGraph = deriveKnowledgeGraph(state, true);
  assert.deepEqual(
    auditGraph.edges.filter((e) => e.status === 'suggested').map((e) => e.id).sort(),
    ['REL-05', 'REL-06'],
  );
});

test('inline Graph Studio controls support renaming, re-typing, merging duplicate nodes, and manual linking', () => {
  let state = createInitialStudioState();

  const renamed = updateOrMergeNode(state, 'node-lamp-07', {
    newName: 'Streetlamp Pole #07',
    newEntityTypeId: 'ET-ASSET',
  });
  assert.equal(renamed.error, null);
  state = renamed.state;
  assert.equal(
    deriveKnowledgeGraph(state, false).nodes.find((n) => n.id === 'node-lamp-07')?.name,
    'Streetlamp Pole #07',
  );

  const linked = addManualRelation(state, {
    fromNodeId: 'node-lamp-07',
    relationTypeId: 'RT-CAUSES',
    toNodeId: 'node-blackout',
    evidenceNote: 'Confirmed unlit fixture drives corner darkness.',
    sliceId: 'SLC-10',
  });
  assert.equal(linked.error, null);
  state = linked.state;
  const createdEdge = deriveKnowledgeGraph(state, false).edges.find(
    (e) => e.fromNodeId === 'node-lamp-07' && e.toNodeId === 'node-blackout',
  );
  assert.ok(createdEdge);
  assert.deepEqual(createdEdge.sliceIds, ['SLC-10']);

  const beforeCount = deriveKnowledgeGraph(state, true).nodes.length;
  const merged = updateOrMergeNode(state, 'node-relay-r04', {
    mergeIntoNodeId: 'node-lamp-07',
  });
  assert.equal(merged.error, null);
  state = merged.state;
  assert.equal(deriveKnowledgeGraph(state, true).nodes.length, beforeCount - 1);
  assert.equal(
    deriveKnowledgeGraph(state, true).nodes.some((n) => n.id === 'node-relay-r04'),
    false,
  );
});

test('custom KG synthesis, Markdown export with citations, and stage nudges work coherently', () => {
  let state = createInitialStudioState();
  state = approveAllHighStakesLeads(state);

  const customArtifact = generateArtifactFromKG(state, 'custom', 'Draft a chronological timeline');
  assert.equal(customArtifact.kind, 'custom');
  assert.match(customArtifact.title, /Timeline/);
  assert.ok(customArtifact.sections.every((s) => s.takeaway.length > 0));
  assert.ok(customArtifact.evidenceGaps.length > 0);

  const md = formatArtifactAsMarkdown(state, customArtifact);
  assert.match(md, /# Verified Evidence Timeline/);
  assert.match(md, /Verified KG Trace/);

  const curNudge = getActiveStageNudge(state);
  assert.ok(curNudge);
  state = dismissStageNudge(state, curNudge.id);
  assert.equal(getActiveStageNudge(state), null);
});

test('schema-free Stage 01 signal distribution spans all 4 media modalities including video', () => {
  let state = createInitialStudioState();

  const signalDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    sourceFilterId: null,
    mode: 'signals',
  });
  assert.equal(signalDist.poolSize, 11);
  assert.ok(signalDist.peakCluster);
  assert.equal(signalDist.peakCluster.label, 'Lamp #07');
  assert.equal(signalDist.peakCluster.totalCount, 7);
  assert.equal(signalDist.peakCluster.modalityCount, 4);
  assert.equal(signalDist.peakCluster.isHighDensity, true);

  const videoDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    sourceFilterId: null,
    modalityFilter: 'video',
    mode: 'signals',
  });
  assert.equal(videoDist.poolSize, 2);
  assert.equal(videoDist.peakCluster?.label, 'East Alley Junction');

  const relayCluster = signalDist.items.find((i) => i.label === 'Relay Cabinet R-04');
  assert.ok(relayCluster);
  state = applySliceIdsFocus(state, relayCluster.sliceIds, relayCluster.label);
  assert.equal(state.sources.find((s) => s.id === 'SRC-02')?.included, false);

  state = addPresetSource(state, 'PRESET-IMG-RELAY');
  const updatedDist = computeSliceDistribution({
    sources: state.sources,
    slices: state.slices,
    sourceFilterId: null,
    mode: 'signals',
  });
  const updatedRelay = updatedDist.items.find((i) => i.label === 'Relay Cabinet R-04');
  assert.ok(updatedRelay);
  assert.equal(updatedRelay.totalCount, relayCluster.totalCount + 2);
});

test('adding custom video/document sources, jumping to video provenance, and Co-Investigator chat work end-to-end', () => {
  let state = createInitialStudioState();
  state = toggleSourceInclusion(state, 'SRC-02');
  assert.equal(state.slices.filter((sl) => sl.sourceId === 'SRC-02' && sl.focused).length, 0);

  const custom = addCustomNoteSource(
    state,
    'Electrician Follow-Up Clip',
    'video',
    'Filmed Lamp #07 base fuse; fuse is intact while R-04 stays unlatched.',
  );
  assert.equal(custom.error, null);
  assert.equal(custom.state.sources.length, 6);
  assert.equal(custom.state.slices.length, 12);
  assert.ok(custom.state.slices.at(-1)?.videoRangeSec);

  state = jumpToCuratedSlice(custom.state, 'SLC-10');
  assert.equal(state.sourcesSubPage, 'video');
  assert.equal(state.highlightedSliceId, 'SLC-10');

  state = jumpToSourceSubPage(state, 'SRC-01');
  assert.equal(state.sourcesSubPage, 'document');
  assert.equal(state.sourceFilterId, 'SRC-01');

  state = setSourcesSubPage(state, 'curation');
  assert.equal(state.sourcesSubPage, 'curation');

  state = focusAllSources(state, false);
  state = includeSlicesInFocus(state, ['SLC-01', 'SLC-02']);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 2);

  state = reviewRelation(state, 'REL-01', 'rejected');
  assert.equal(deriveKnowledgeGraph(state, true).edges.some((e) => e.id === 'REL-01'), false);

  const chatted = sendAgentMessage(state, 'Which slices isolate the tension?');
  assert.equal(chatted.agentMessages.length, 3);
  assert.ok((chatted.agentMessages.at(-1)?.actions?.length ?? 0) > 0);
});

test('unified Curate filters (Source x Modality x Signal x Theme) directly drive Ontology & KG scope', () => {
  let state = createInitialStudioState();

  // Filter by Signal (Lamp #07) + Theme (Repair vs. Darkness) -> directly updates focused slices & KG
  state = applyCurateFilters(state, {
    signalFilterId: 'sig-lamp-07',
    themeFilter: 'contradiction',
  });
  const focusedIds = state.slices.filter((sl) => sl.focused).map((sl) => sl.id);
  assert.ok(focusedIds.length > 0 && focusedIds.length < state.slices.length);
  assert.equal(state.activeSliceTheme, 'contradiction');
  assert.equal(deriveKnowledgeGraph(state, true).nodes.some((n) => n.id === 'node-lin'), false);
  assert.equal(deriveKnowledgeGraph(state, true).nodes.some((n) => n.id === 'node-lamp-07'), true);

  // Add Modality filter (Video) -> narrows intersection to video slices matching Lamp #07 + Contradiction
  state = applyCurateFilters(state, { modalityFilter: 'video' });
  assert.equal(state.curateModalityFilter, 'video');
  assert.equal(state.slices.filter((sl) => sl.focused).length, 1);
  assert.equal(state.slices.find((sl) => sl.focused)?.id, 'SLC-10');

  // Selecting a specific Source clears an incompatible Modality filter instead of dead-ending
  state = applyCurateFilters(state, { sourceFilterId: 'SRC-01', signalFilterId: null, themeFilter: 'all' });
  assert.equal(state.curateModalityFilter, null);
  assert.equal(state.sourceFilterId, 'SRC-01');
  assert.equal(state.slices.filter((sl) => sl.focused).every((sl) => sl.sourceId === 'SRC-01'), true);

  // Reset restores all 11 slices directly into scope
  state = resetCurateFilters(state);
  assert.equal(state.slices.filter((sl) => sl.focused).length, 11);
  assert.equal(state.sourceFilterId, null);
  assert.equal(state.curateModalityFilter, null);
  assert.equal(state.curateSignalFilterId, null);
  assert.equal(state.activeSliceTheme, 'all');
});

test('Sidekick drafts structured full-graph deliverables with Markdown trace inline in conversation', () => {
  let state = createInitialStudioState();
  state = sendAgentMessage(state, 'Draft a Research Framework from the current graph');
  const fwReply = state.agentMessages.at(-1);
  assert.ok(fwReply?.artifact);
  assert.equal(fwReply.artifact.kind, 'framework');
  assert.equal(fwReply.artifact.groundedNodeCount, 7);
  assert.equal(fwReply.artifact.groundedEdgeCount, 6);
  assert.ok(fwReply.artifactMarkdown && fwReply.artifactMarkdown.includes('# Nighttime Mobility Research Framework'));
  assert.ok(fwReply.artifact.evidenceGaps.some((g) => g.actionType === 'ingest_preset'));

  state = sendAgentMessage(state, 'Draft a chronological timeline from the current graph');
  const tlReply = state.agentMessages.at(-1);
  assert.ok(tlReply?.artifact);
  assert.equal(tlReply.artifact.kind, 'custom');
  assert.match(tlReply.artifact.title, /Timeline/);
  assert.equal(tlReply.artifact.groundedEdgeCount, 6);
});

test('unified floating Sidekick plans working steps and live-updates Curate, Ontology, and Graph in place', () => {
  let state = createInitialStudioState();

  // Stage 01 (Curate): focusing tension & filtering modality live-updates the page
  assert.equal(planSidekickThinkingSteps(state, 'Focus the #WO-612 tension').length, 2);
  state = sendAgentMessage(state, 'Focus the #WO-612 tension');
  assert.equal(state.activeSliceTheme, 'contradiction');
  assert.ok(state.agentMessages.at(-1)?.pageUpdate?.summary.includes('Repair vs. Darkness'));

  state = sendAgentMessage(state, '只看视频切片');
  assert.equal(state.curateModalityFilter, 'video');
  assert.ok(state.slices.filter((sl) => sl.focused).length < 11);

  state = sendAgentMessage(state, 'Restore all slices');
  assert.equal(state.slices.filter((sl) => sl.focused).length, 11);

  // Stage 02 (Ontology): switching lens & adding custom Community Trust angle live-updates schema
  state = { ...state, stage: 'ontology' };
  state = sendAgentMessage(state, 'Switch to the Maintenance Chain lens');
  assert.equal(state.activeLens, 'audit');
  assert.ok(state.agentMessages.at(-1)?.pageUpdate?.summary.includes('Maintenance Chain'));

  const beforeTypes = state.entityTypes.length;
  state = sendAgentMessage(state, 'Explore another angle focusing on Community Trust');
  assert.equal(state.activeLens, 'custom');
  assert.equal(state.entityTypes.length, beforeTypes + 1);
  assert.ok(state.entityTypes.some((et) => et.name === 'Community Trust'));

  // Stage 03 (Graph): highlighting tensions, focusing entity, and ingesting R-04 photo live-update Graph
  state = { ...applyOntologyLens(state, 'balanced'), stage: 'studio' };
  state = sendAgentMessage(state, 'Highlight tensions on the graph');
  assert.deepEqual(state.graphCanvasFilter, { kind: 'edgeNature', nature: 'hypothesis' });

  state = sendAgentMessage(state, 'Focus Lamp #07');
  assert.equal(state.selectedGraphItemId, 'node-lamp-07');
  assert.equal(state.graphCanvasFilter, null);

  const beforeSources = state.sources.length;
  state = sendAgentMessage(state, 'Add R-04 inspection photo');
  assert.equal(state.sources.length, beforeSources + 1);
  assert.equal(state.stage, 'studio');
  assert.equal(state.selectedGraphItemId, 'REL-07');
});


