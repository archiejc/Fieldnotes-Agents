import {
  CASE_04_EXPECTED,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  expect,
  test,
} from '../helpers/fixtures';

test.describe('Tier 2 · F12–F16 Ontology Guards, Override Locks, Curator Cycles & Citation Stripping', () => {
  // ==========================================================================
  // F12: Skill 3: ontology-architect (6 Cold-Start & Schema Boundary Specs)
  // ==========================================================================

  test('[F12] inducing lenses on a blank project with 0 slices is blocked by Curate-First gate with 0 lenses created', async ({
    api,
    mockLlm,
  }) => {
    const blank = await api.createProject({ title: 'Empty Cold Start Gate' });
    mockLlm.clearRequests();

    const sse = await api.streamSidekick(blank.project.id, {
      prompt: 'Induce research lenses from focused slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    expect(sse.httpStatus).toBeLessThan(500);

    const bundle = await api.exportProject(blank.project.id);
    expect(bundle.project.ontologyColdStart).toBe(true);
    expect(bundle.ontologyPool.lenses).toHaveLength(0);
    expect(bundle.ontologyPool.entityTypes).toHaveLength(0);
    expect(bundle.ontologyPool.relationTypes).toHaveLength(0);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(0);
  });

  test('[F12] inducing lenses when all project slices are unfocused (focusedSliceCount === 0) is blocked cleanly with Curate-First guidance', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'All Slices Unfocused Gate' });
    const pid = proj.project.id;

    await api.uploadSource(pid, createPdfFixture());
    const unfocused = await api.patchCuration(pid, { focusOnlySliceIds: [] });
    expect(unfocused.workspace.slices.every((s) => !s.focused)).toBe(true);

    const sse = await api.streamSidekick(pid, {
      prompt: 'Induce research lenses now',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(sse.httpStatus).toBeLessThan(500);

    const bundle = await api.exportProject(pid);
    expect(bundle.project.ontologyColdStart).toBe(true);
    expect(bundle.ontologyPool.lenses).toHaveLength(0);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(0);
  });

  test('[F12] evolving ontology twice with duplicate custom entity type name deduplicates cleanly without creating duplicate pool entries', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    const firstEvo = await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "GovernanceGap" in forest color',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'GovernanceGap',
        color: 'forest',
        description: 'Institutional maintenance blind spot',
      },
    });
    expect(firstEvo.httpStatus).toBe(200);
    expect(firstEvo.errorEvent).toBeNull();

    const secondEvo = await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "governancegap" again',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'governancegap',
        color: 'forest',
        description: 'Duplicate case-insensitive entity request',
      },
    });
    expect(secondEvo.httpStatus).toBe(200);
    expect(secondEvo.errorEvent).toBeNull();

    const bundle = await api.exportProject(pid);
    expect(bundle.project.schemaVersion).toBeGreaterThanOrEqual(2);
    const matching = bundle.ontologyPool.entityTypes.filter(
      (et) => et.name.trim().toLowerCase() === 'governancegap',
    );
    expect(matching).toHaveLength(1);
    expect(matching[0].color).toBe('forest');
  });

  test('[F12] evolving custom relation with nonexistent endpoint type IDs guards Domain -> Range referential integrity', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    const sse = await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "SensorNode" and relation "MONITORS_ZONE"',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'SensorNode',
        relationName: 'MONITORS_ZONE',
        fromTypeId: 'ET-DOES-NOT-EXIST-999',
        toTypeId: 'ET-MISSING-RANGE-888',
      },
    });
    expect(sse.httpStatus).toBeLessThan(500);

    const bundle = await api.exportProject(pid);
    const validEntityTypeIds = new Set(
      bundle.ontologyPool.entityTypes.map((et) => et.id),
    );
    expect(validEntityTypeIds.size).toBeGreaterThanOrEqual(5);

    for (const rt of bundle.ontologyPool.relationTypes) {
      expect(validEntityTypeIds.has(rt.fromTypeId)).toBe(true);
      expect(validEntityTypeIds.has(rt.toTypeId)).toBe(true);
    }
  });

  test('[F12] switching across all 3 induced candidate lenses on a custom project completes rapidly with zero LLM calls', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Zero-LLM Induced Lens Switch' });
    const pid = proj.project.id;

    await api.uploadSource(pid, createPdfFixture());
    const induced = await api.streamSidekick(pid, {
      prompt: 'Induce 3 candidate research lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(induced.httpStatus).toBe(200);

    const wsAfterInduce = (await api.getWorkspace(pid)).workspace;
    expect(wsAfterInduce.ontologyColdStart).toBe(false);
    const lenses = wsAfterInduce.lenses ?? [];
    expect(lenses.length).toBeGreaterThanOrEqual(3);

    mockLlm.clearRequests();
    for (const lens of lenses) {
      const switched = await api.switchLens(pid, lens.id);
      expect(switched.elapsedMs).toBeLessThan(50);
      expect(switched.workspace.entityTypes.length).toBeGreaterThanOrEqual(1);
      expect(switched.workspace.relationTypes.length).toBeGreaterThanOrEqual(1);
    }
    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  test('[F12] triggering lens induction when deep_reasoning slot is unconfigured routes to Skill 0 onboarding instead of HTTP 500', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({ omitCodexFromPath: true });
    const proj = await srv.api.createProject({ title: 'Unconfigured Deep Reasoning Induction' });
    await srv.api.addNoteSource(proj.project.id, {
      title: 'Deterministic Field Note',
      modality: 'document',
      content: 'Lamp #07 remained dark at 22:15 while commuters detoured to South Street.',
    });

    const sse = await srv.api.streamSidekick(proj.project.id, {
      prompt: 'Induce research lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    expect(sse.httpStatus).toBe(200);
    const surfacedOnboarding =
      sse.messageFinal?.message.modelSetupCard === true ||
      sse.errorEvent?.onboardingRequired === true ||
      Boolean(sse.messageFinal?.modelStatus || sse.errorEvent?.modelStatus);
    expect(surfacedOnboarding).toBe(true);
  });

  // ==========================================================================
  // F13: Skill 4: kg-extractor-resolver (6 Layout Bounds & Override Lock Specs)
  // ==========================================================================

  test('[F13] layoutEngine places all extracted canonical nodes strictly inside 940x500 canvas bounds without NaN or exact coordinate collapse', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Canvas Bounds Layout Audit' });
    const pid = proj.project.id;

    await api.uploadSource(pid, createPdfFixture());
    await api.uploadSource(pid, createWavFixture({ durationSec: 4 }));
    await api.uploadSource(pid, createPngFixture());
    await api.addNoteSource(pid, {
      title: 'Supplementary Substation Note',
      modality: 'document',
      content: 'Substation Feeder B-09 supplies East Alley Junction and South Street.',
    });

    await api.streamSidekick(pid, {
      prompt: 'Induce research lenses from focused slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "WeatherCondition" in lapis color',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'WeatherCondition',
        color: 'lapis',
      },
    });

    const bundle = await api.exportProject(pid);
    const activeNodes = bundle.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null,
    );
    expect(activeNodes.length).toBeGreaterThanOrEqual(2);

    const coordKeys = new Set<string>();
    for (const node of activeNodes) {
      expect(Number.isFinite(node.layoutX)).toBe(true);
      expect(Number.isFinite(node.layoutY)).toBe(true);
      expect(node.layoutX).toBeGreaterThan(0);
      expect(node.layoutX).toBeLessThan(940);
      expect(node.layoutY).toBeGreaterThan(0);
      expect(node.layoutY).toBeLessThan(500);
      coordKeys.add(`${Math.round(node.layoutX)}:${Math.round(node.layoutY)}`);
    }
    expect(coordKeys.size).toBe(activeNodes.length);
  });

  test('[F13] unfocused slices (focused: false) are strictly excluded from Stage 02 KG extraction mentions and tripleSlices', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Unfocused Slice Exclusion Check' });
    const pid = proj.project.id;

    const excludedNote = await api.addNoteSource(pid, {
      title: 'Excluded Harbor Note',
      modality: 'document',
      content: 'Unrelated Harbor Crane #99 maintenance record from dockyard.',
    });
    const focusedPdf = await api.uploadSource(pid, createPdfFixture());

    await api.patchCuration(pid, {
      setSourceIncluded: { sourceId: excludedNote.source.id, included: false },
    });

    const wsBefore = (await api.getWorkspace(pid)).workspace;
    const unfocusedIds = new Set(
      wsBefore.slices.filter((s) => !s.focused).map((s) => s.id),
    );
    expect(unfocusedIds.size).toBeGreaterThanOrEqual(1);
    expect(
      wsBefore.slices.some(
        (s) => s.sourceId === focusedPdf.source.id && s.focused,
      ),
    ).toBe(true);

    await api.streamSidekick(pid, {
      prompt: 'Induce research lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const bundle = await api.exportProject(pid);
    for (const mention of bundle.knowledgeGraph.mentions) {
      expect(mention.sourceId).not.toBe(excludedNote.source.id);
      if (mention.sliceId) {
        expect(unfocusedIds.has(mention.sliceId)).toBe(false);
      }
    }
    for (const ts of bundle.knowledgeGraph.tripleSlices) {
      expect(ts.sourceId).not.toBe(excludedNote.source.id);
      expect(unfocusedIds.has(ts.sliceId)).toBe(false);
    }
  });

  test('[F13] user-merged canonical nodes in user_graph_overrides never split apart during subsequent incremental KG extraction', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Merge node-east-alley into node-south-street',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-east-alley',
      },
    });

    const afterMerge = await api.exportProject(pid);
    const mergedNode = afterMerge.knowledgeGraph.canonicalNodes.find(
      (n) => n.mergedIntoId !== null,
    );
    expect(mergedNode).toBeDefined();

    // Trigger incremental ontology evolution + KG re-extraction
    await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "WeatherCondition" in teal',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'WeatherCondition',
        color: 'teal',
      },
    });

    const afterReextract = await api.exportProject(pid);
    const stillMerged = afterReextract.knowledgeGraph.canonicalNodes.find(
      (n) => n.id === mergedNode!.id,
    );
    expect(stillMerged).toBeDefined();
    expect(stillMerged!.mergedIntoId).toBe(mergedNode!.mergedIntoId);
    expect(
      (afterReextract.workspace.canonicalNodes ?? []).some(
        (n) => n.id === mergedNode!.id,
      ),
    ).toBe(false);
  });

  test('[F13] user-deleted relation edge in user_graph_overrides never resurrects during incremental KG re-extraction', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Delete edge REL-02',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-02',
      },
    });

    const wsAfterDelete = (await api.getWorkspace(pid)).workspace;
    expect(wsAfterDelete.relations.some((r) => r.id === 'REL-02')).toBe(false);

    await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "InspectionContractor" in plum',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'InspectionContractor',
        color: 'plum',
      },
    });

    const wsAfterEvolution = (await api.getWorkspace(pid)).workspace;
    expect(wsAfterEvolution.relations.some((r) => r.id === 'REL-02')).toBe(false);
  });

  test('[F13] user-locked rename_node and retype_node overrides persist intact across subsequent KG re-extraction', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Rename node-lamp-07 to "Luminaire #07 (Locked)"',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: 'node-lamp-07',
      },
    });
    await api.streamSidekick(pid, {
      prompt: 'Retype node-wo-612 to entity type ET-EVENT',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'retype_node',
        targetId: 'node-wo-612',
      },
    });

    await api.streamSidekick(pid, {
      prompt: 'Add custom entity type "PowerMeter" in amber',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'PowerMeter',
        color: 'amber',
      },
    });

    const ws = (await api.getWorkspace(pid)).workspace;
    const lamp = (ws.canonicalNodes ?? []).find((n) => n.id === 'node-lamp-07');
    const wo = (ws.canonicalNodes ?? []).find((n) => n.id === 'node-wo-612');
    expect(lamp).toBeDefined();
    expect(lamp!.canonicalName).toBe('Luminaire #07 (Locked)');
    expect(wo).toBeDefined();
    expect(wo!.primaryTypeId).toBe('ET-EVENT');
  });

  test('[F13] cross-modal co-reference resolution consolidates R-04 alias variants into a single CanonicalNode without duplicates', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Cross-Modal Co-Reference Dedup' });
    const pid = proj.project.id;

    await api.uploadSource(pid, createPdfFixture());
    await api.uploadSource(pid, createWavFixture({ durationSec: 4 }));
    const sse = await api.streamSidekick(pid, {
      prompt: 'Induce research lenses from focused slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.errorEvent).toBeNull();

    const bundle = await api.exportProject(pid);
    const r04Nodes = bundle.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null && /\br-?04\b/i.test(n.canonicalName),
    );
    expect(r04Nodes).toHaveLength(1);

    const r04SourceIds = new Set(
      bundle.knowledgeGraph.mentions
        .filter((m) => m.canonicalNodeId === r04Nodes[0].id)
        .map((m) => m.sourceId),
    );
    expect(r04SourceIds.size).toBeGreaterThanOrEqual(2);
  });

  // ==========================================================================
  // F14: Skill 5: epistemic-auditor (6 Non-Resurrection & Provenance Specs)
  // ==========================================================================

  test('[F14] dismissed hypothesis edge REL-06 in user_graph_overrides never resurrects when run_epistemic_audit is re-executed', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Dismiss weak hypothesis edge REL-06',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-06',
      },
    });

    expect(
      (await api.getWorkspace(pid)).workspace.relations.some(
        (r) => r.id === 'REL-06',
      ),
    ).toBe(false);

    const auditSse = await api.streamSidekick(pid, {
      prompt: 'Run epistemic audit for tensions and causal hypotheses',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });
    expect(auditSse.httpStatus).toBe(200);

    const wsAfterAudit = (await api.getWorkspace(pid)).workspace;
    expect(wsAfterAudit.relations.some((r) => r.id === 'REL-06')).toBe(false);
    expect(
      wsAfterAudit.relations.some(
        (r) =>
          r.fromNodeId === 'node-relay-r04' &&
          r.relationTypeId === 'RT-CAUSES' &&
          r.toNodeId === 'node-blackout',
      ),
    ).toBe(false);
  });

  test('[F14] dismissed tension edge REL-05 in user_graph_overrides never resurrects across epistemic re-audit', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Delete edge REL-05',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-05',
      },
    });

    await api.streamSidekick(pid, {
      prompt: 'Audit cross-source tensions and gaps',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    const wsAfter = (await api.getWorkspace(pid)).workspace;
    expect(wsAfter.relations.some((r) => r.id === 'REL-05')).toBe(false);
    expect(
      wsAfter.relations.some(
        (r) =>
          r.fromNodeId === 'node-blackout' &&
          r.relationTypeId === 'RT-CONTRADICTS' &&
          r.toNodeId === 'node-wo-612',
      ),
    ).toBe(false);
  });

  test('[F14] hypothesis edge promoted to observed via set_edge_nature remains observed and verified after run_epistemic_audit', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Promote edge REL-06 and mark as observed',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'set_edge_nature',
        targetId: 'REL-06',
      },
    });

    const promoted = (await api.getWorkspace(pid)).workspace.relations.find(
      (r) => r.id === 'REL-06',
    );
    expect(promoted).toBeDefined();
    expect(promoted!.edgeNature).toBe('observed');

    await api.streamSidekick(pid, {
      prompt: 'Re-run epistemic audit',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    const afterReaudit = (await api.getWorkspace(pid)).workspace.relations.find(
      (r) => r.id === 'REL-06',
    );
    expect(afterReaudit).toBeDefined();
    expect(afterReaudit!.edgeNature).toBe('observed');
  });

  test('[F14] every tension and hypothesis triple inferred by epistemic-auditor cites valid existing project sliceIds and nodeIds', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();
    const sse = await api.streamSidekick(pid, {
      prompt: 'Audit cross-source tensions and causal hypotheses',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });
    expect(sse.httpStatus).toBe(200);

    const bundle = await api.exportProject(pid);
    const validSliceIds = new Set(bundle.slices.map((s) => s.id));
    const validNodeIds = new Set(bundle.knowledgeGraph.canonicalNodes.map((n) => n.id));

    const epistemicTriples = bundle.knowledgeGraph.relations.filter(
      (r) => r.edgeNature === 'tension' || r.edgeNature === 'hypothesis',
    );
    expect(epistemicTriples.length).toBeGreaterThanOrEqual(2);

    for (const triple of epistemicTriples) {
      expect(validNodeIds.has(triple.fromNodeId)).toBe(true);
      expect(validNodeIds.has(triple.toNodeId)).toBe(true);
      expect(triple.sliceIds.length).toBeGreaterThanOrEqual(1);
      expect(triple.sliceIds.every((id) => validSliceIds.has(id))).toBe(true);
      expect(
        (triple.judgmentReason ?? triple.evidenceNote).trim().length,
      ).toBeGreaterThan(0);
    }
  });

  test('[F14] running run_epistemic_audit on a blank empty-graph project (0 nodes) returns graceful guidance without HTTP 500', async ({
    api,
  }) => {
    const blank = await api.createProject({ title: 'Zero Node Audit Boundary' });
    const sse = await api.streamSidekick(blank.project.id, {
      prompt: 'Audit tensions on empty graph',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    expect(sse.httpStatus).toBeLessThan(500);
    const bundle = await api.exportProject(blank.project.id);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(0);
    expect(bundle.knowledgeGraph.relations).toHaveLength(0);
  });

  test('[F14] auditing a single-source project diagnoses corroboration evidence gaps without fabricating phantom sourceIds', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Single Source Corroboration Gap' });
    const pid = proj.project.id;

    const onlySource = await api.addNoteSource(pid, {
      title: 'Sole Patrol Observation',
      modality: 'document',
      content: 'Lamp #07 remained dark at 22:15 while Relay Cabinet R-04 clicked repeatedly.',
    });
    await api.streamSidekick(pid, {
      prompt: 'Induce lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    const auditRes = await api.streamSidekick(pid, {
      prompt: 'Audit single-source evidence gaps',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });
    expect(auditRes.httpStatus).toBe(200);

    const bundle = await api.exportProject(pid);
    expect(bundle.sources).toHaveLength(1);
    for (const rel of bundle.knowledgeGraph.relations) {
      expect(rel.sourceIds.every((sid) => sid === onlySource.source.id)).toBe(true);
    }
  });

  // ==========================================================================
  // F15: Skill 6: graph-curator (6 Self-Merge, Cycle & Parallel-Edge Specs)
  // ==========================================================================

  test('[F15] self-merge request (merge node-lamp-07 into node-lamp-07) is rejected without hiding or corrupting node-lamp-07', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    const sse = await api.streamSidekick(pid, {
      prompt: 'Merge node-lamp-07 into node-lamp-07',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-lamp-07',
      },
    });
    expect(sse.httpStatus).toBeLessThan(500);

    const bundle = await api.exportProject(pid);
    const lampRow = bundle.knowledgeGraph.canonicalNodes.find(
      (n) => n.id === 'node-lamp-07',
    );
    expect(lampRow).toBeDefined();
    expect(lampRow!.mergedIntoId).toBeNull();
    expect(
      (bundle.workspace.canonicalNodes ?? []).some((n) => n.id === 'node-lamp-07'),
    ).toBe(true);
  });

  test('[F15] cyclic merge attempt (A -> B followed by B -> A) prevents cycles in mergedIntoId pointers so surviving node stays active', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Merge node-east-alley into node-south-street',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-east-alley',
      },
    });

    await api.streamSidekick(pid, {
      prompt: 'Merge node-south-street into node-east-alley',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-south-street',
      },
    });

    const bundle = await api.exportProject(pid);
    const byId = new Map(
      bundle.knowledgeGraph.canonicalNodes.map((n) => [n.id, n]),
    );

    // Every merge chain must terminate at mergedIntoId === null without cycles
    for (const node of bundle.knowledgeGraph.canonicalNodes) {
      const visited = new Set<string>();
      let cur: string | null = node.id;
      while (cur !== null) {
        expect(visited.has(cur)).toBe(false);
        visited.add(cur);
        cur = byId.get(cur)?.mergedIntoId ?? null;
      }
    }

    // At least one of the two corridor nodes must remain active in the workspace
    const activeIds = new Set(
      (bundle.workspace.canonicalNodes ?? []).map((n) => n.id),
    );
    expect(
      activeIds.has('node-east-alley') || activeIds.has('node-south-street'),
    ).toBe(true);
  });

  test('[F15] merging directly connected nodes (node-lamp-07 into node-east-alley) eliminates self-loop edges and rewires incident edges', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    // REL-01 connects node-lamp-07 -> node-east-alley; REL-02 connects node-wo-612 -> node-lamp-07
    await api.streamSidekick(pid, {
      prompt: 'Merge node-lamp-07 into node-east-alley',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-lamp-07',
      },
    });

    const bundle = await api.exportProject(pid);
    const mergedPair = bundle.knowledgeGraph.canonicalNodes.filter(
      (n) => n.id === 'node-lamp-07' || n.id === 'node-east-alley',
    );
    const mergedAway = mergedPair.find((n) => n.mergedIntoId !== null);
    const survivor = mergedPair.find((n) => n.mergedIntoId === null);
    expect(mergedAway).toBeDefined();
    expect(survivor).toBeDefined();

    const activeRels = bundle.workspace.relations;
    // Zero self-loops on active graph
    expect(activeRels.every((r) => r.fromNodeId !== r.toNodeId)).toBe(true);
    // Zero dangling references to the merged-away node
    expect(
      activeRels.every(
        (r) => r.fromNodeId !== mergedAway!.id && r.toNodeId !== mergedAway!.id,
      ),
    ).toBe(true);
    // Incident edge from node-wo-612 is preserved on the survivor
    expect(
      activeRels.some(
        (r) =>
          (r.fromNodeId === 'node-wo-612' && r.toNodeId === survivor!.id) ||
          (r.fromNodeId === survivor!.id && r.toNodeId === 'node-wo-612'),
      ),
    ).toBe(true);
  });

  test('[F15] merging nodes that converge onto identical endpoints deduplicates parallel edges of the same relationTypeId', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    // Add an edge with RT-LOCATED from node-lamp-07 to node-south-street, then merge corridors
    await api.streamSidekick(pid, {
      prompt: 'Add edge linking node-lamp-07 to node-south-street via RT-LOCATED',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'add_edge',
        targetId: 'node-lamp-07',
      },
    });

    await api.streamSidekick(pid, {
      prompt: 'Merge node-east-alley into node-south-street',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-east-alley',
      },
    });

    const ws = (await api.getWorkspace(pid)).workspace;
    expect(ws.relations.every((r) => r.fromNodeId !== r.toNodeId)).toBe(true);

    const endpointTypeKeys = ws.relations.map(
      (r) => `${r.fromNodeId}::${r.relationTypeId}::${r.toNodeId}`,
    );
    expect(new Set(endpointTypeKeys).size).toBe(endpointTypeKeys.length);
  });

  test('[F15] referencing nonexistent node or edge IDs in graph-curator returns safe clarification without mutating existing graph', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    const delMissing = await api.streamSidekick(pid, {
      prompt: 'Delete edge REL-NONEXISTENT-999',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-NONEXISTENT-999',
      },
    });
    expect(delMissing.httpStatus).toBeLessThan(500);

    const mergeMissing = await api.streamSidekick(pid, {
      prompt: 'Merge node-ghost-999 into node-phantom-888',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-ghost-999',
      },
    });
    expect(mergeMissing.httpStatus).toBeLessThan(500);

    const ws = (await api.getWorkspace(pid)).workspace;
    expect(ws.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
    expect(ws.relations).toHaveLength(CASE_04_EXPECTED.counts.edges);
  });

  test('[F15] user_graph_overrides survive round-trip lens switching (balanced -> safety -> audit -> balanced) without loss', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    await api.streamSidekick(pid, {
      prompt: 'Rename node-relay-r04 to "Cabinet R-04 (Governance Locked)"',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: 'node-relay-r04',
      },
    });
    await api.streamSidekick(pid, {
      prompt: 'Promote edge REL-06 and mark as observed',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'set_edge_nature',
        targetId: 'REL-06',
      },
    });

    await api.switchLens(pid, 'safety');
    const auditView = await api.switchLens(pid, 'audit');
    expect(
      (auditView.workspace.canonicalNodes ?? []).find(
        (n) => n.id === 'node-relay-r04',
      )?.canonicalName,
    ).toBe('Cabinet R-04 (Governance Locked)');
    expect(
      auditView.workspace.relations.find((r) => r.id === 'REL-06')?.edgeNature,
    ).toBe('observed');

    const balancedView = await api.switchLens(pid, 'balanced');
    expect(
      (balancedView.workspace.canonicalNodes ?? []).find(
        (n) => n.id === 'node-relay-r04',
      )?.canonicalName,
    ).toBe('Cabinet R-04 (Governance Locked)');
    expect(
      balancedView.workspace.relations.find((r) => r.id === 'REL-06')?.edgeNature,
    ).toBe('observed');
  });

  // ==========================================================================
  // F16: Skill 7: grounded-synthesizer (6 Citation Validator & Boundary Specs)
  // ==========================================================================

  test('[F16] deterministic citationValidator strips injected node-hallucinated-999 and REL-HALLUCINATED-999 while preserving valid KG IDs', async ({
    api,
    mockLlm,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();
    mockLlm.setMode({ injectHallucinatedCitations: true });

    const sse = await api.streamSidekick(pid, {
      prompt: 'Synthesize contradictions brief __E2E_INJECT_HALLUCINATION__',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();

    const validNodeIds = new Set<string>(CASE_04_EXPECTED.nodes.map((n) => n.id));
    const validEdgeIds = new Set<string>(CASE_04_EXPECTED.edges.map((e) => e.id));

    const artifacts = (await api.listArtifacts(pid)).artifacts;
    const latest =
      sse.messageFinal!.message.artifact ??
      artifacts.find((a) => a.kind === 'contradictions')!;
    expect(latest).toBeDefined();
    expect(latest.sections.length).toBeGreaterThanOrEqual(1);

    let totalValidCitedNodes = 0;
    let totalValidCitedEdges = 0;
    for (const sec of latest.sections) {
      expect(sec.citedNodeIds).not.toContain('node-hallucinated-999');
      expect(sec.citedEdgeIds).not.toContain('REL-HALLUCINATED-999');
      for (const nid of sec.citedNodeIds) {
        expect(validNodeIds.has(nid)).toBe(true);
        totalValidCitedNodes += 1;
      }
      for (const eid of sec.citedEdgeIds) {
        expect(validEdgeIds.has(eid)).toBe(true);
        totalValidCitedEdges += 1;
      }
    }
    expect(totalValidCitedNodes).toBeGreaterThanOrEqual(1);
    expect(totalValidCitedEdges).toBeGreaterThanOrEqual(1);

    if (latest.id) {
      const md = await api.downloadArtifactMarkdown(pid, latest.id);
      expect(md.markdown).not.toContain('node-hallucinated-999');
      expect(md.markdown).not.toContain('REL-HALLUCINATED-999');
    }
  });

  test('[F16] deterministic citationValidator strips hallucinated citations during v2 section-level inline rewrite while preserving sibling sections', async ({
    api,
    mockLlm,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();
    const v1 = (await api.getWorkspace(pid)).workspace.generatedArtifact!;
    expect(v1.id).toBe('ART-CASE04-V1');

    mockLlm.setMode({ injectHallucinatedCitations: true });
    const sse = await api.streamSidekick(pid, {
      prompt: 'Rewrite section 1 focusing on Lamp #07 __E2E_INJECT_HALLUCINATION__',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
        parentArtifactId: 'ART-CASE04-V1',
        targetSectionIndex: 0,
      },
    });
    expect(sse.httpStatus).toBe(200);

    const wsAfter = (await api.getWorkspace(pid)).workspace;
    const v2 = wsAfter.latestArtifact ?? wsAfter.generatedArtifact!;
    expect(v2.versionNo).toBe(2);
    expect(v2.parentArtifactId).toBe('ART-CASE04-V1');
    expect(v2.sections).toHaveLength(v1.sections.length);

    for (const sec of v2.sections) {
      expect(sec.citedNodeIds).not.toContain('node-hallucinated-999');
      expect(sec.citedEdgeIds).not.toContain('REL-HALLUCINATED-999');
    }
    expect(v2.sections[2].heading).toBe(v1.sections[2].heading);
  });

  test('[F16] synthesizing a deliverable on an empty 0-node graph succeeds gracefully with groundedNodeCount: 0 and zero hallucinated citations', async ({
    api,
    mockLlm,
  }) => {
    const blank = await api.createProject({ title: 'Zero Node Synthesis Check' });
    mockLlm.setMode({ injectHallucinatedCitations: true });

    const sse = await api.streamSidekick(blank.project.id, {
      prompt: 'Synthesize preliminary framework summary on empty graph',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
      },
    });
    expect(sse.httpStatus).toBeLessThan(500);

    const ws = (await api.getWorkspace(blank.project.id)).workspace;
    if (ws.latestArtifact) {
      expect(ws.latestArtifact.groundedNodeCount).toBe(0);
      expect(ws.latestArtifact.groundedEdgeCount).toBe(0);
      for (const sec of ws.latestArtifact.sections) {
        expect(sec.citedNodeIds).toHaveLength(0);
        expect(sec.citedEdgeIds).toHaveLength(0);
      }
    }
  });

  test('[F16] out-of-bounds targetSectionIndex during section rewrite is handled safely without 500 TypeError or undefined sections', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();
    const sse = await api.streamSidekick(pid, {
      prompt: 'Rewrite section 99 to emphasize dusk relay diagnostics',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
        parentArtifactId: 'ART-CASE04-V1',
        targetSectionIndex: 99,
      },
    });

    expect(sse.httpStatus).toBeLessThan(500);
    const ws = (await api.getWorkspace(pid)).workspace;
    const latest = ws.latestArtifact ?? ws.generatedArtifact;
    expect(latest).not.toBeNull();
    expect(latest!.sections.length).toBeGreaterThanOrEqual(1);
    expect(latest!.sections.every((s) => Boolean(s && typeof s.heading === 'string'))).toBe(
      true,
    );
  });

  test('[F16] GET /api/projects/:id/artifacts/:artifactId/markdown returns HTTP 404 for unknown or cross-project artifactId', async ({
    api,
  }) => {
    await api.seedCase04();
    const missingArt = await api.requestJson(
      'GET',
      `/api/projects/${CASE_04_EXPECTED.projectId}/artifacts/ART-UNKNOWN-999/markdown`,
    );
    expect(missingArt.status).toBe(404);

    const otherProject = await api.createProject({ title: 'Cross-Project Markdown Isolation' });
    const crossProjectArt = await api.requestJson(
      'GET',
      `/api/projects/${otherProject.project.id}/artifacts/ART-CASE04-V1/markdown`,
    );
    expect(crossProjectArt.status).toBe(404);
  });

  test('[F16] synthesize_artifact with nonexistent parentArtifactId handles broken lineage cleanly without foreign-key 500 crash', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();
    const sse = await api.streamSidekick(pid, {
      prompt: 'Draft design brief from missing parent artifact',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
        parentArtifactId: 'ART-GHOST-PARENT-999',
      },
    });

    expect(sse.httpStatus).toBeLessThan(500);
    const list = await api.listArtifacts(pid);
    expect(list.artifacts.length).toBeGreaterThanOrEqual(1);
  });
});
