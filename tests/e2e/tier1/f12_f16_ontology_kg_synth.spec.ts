import {
  ALL_ENTITY_COLOR_KEYS,
  CASE_04_EXPECTED,
  createPdfFixture,
  createWavFixture,
  expect,
  test,
  type DeliverableKind,
} from '../helpers/fixtures';

test.describe('Tier 1 Happy-Path — F12 to F16 Stage 02-03 Ontology, Shared KG, Audit, Governance & Synthesis', () => {
  // ==========================================================================
  // F12: Skill 3: ontology-architect (6 tests)
  // ==========================================================================

  test('[F12] cold-start induce_lenses on curated slices generates 3 distinct candidate lenses with non-empty taglines', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Cold-Start 3-Lens Induction Lab' });
    await api.uploadSource(
      proj.project.id,
      createPdfFixture({ title: 'East Alley Closure & Lux Audit' }),
    );
    await api.addNoteSource(proj.project.id, {
      title: 'Commuter Detour Interview',
      modality: 'document',
      content:
        'Resident Lin: We avoid dark Lamp #07 at East Alley and detour via South Street.',
    });

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce comparative research lenses from focused Stage 01 slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();
    const ws = sse.messageFinal!.workspace;

    expect(ws.ontologyColdStart).toBe(false);
    expect(ws.lenses).toBeDefined();
    expect(ws.lenses).toHaveLength(3);

    const lensIds = new Set(ws.lenses!.map((l) => l.id));
    const lensNames = new Set(ws.lenses!.map((l) => l.name));
    expect(lensIds.size).toBe(3);
    expect(lensNames.size).toBe(3);

    for (const lens of ws.lenses!) {
      expect(lens.shortLabel.trim().length).toBeGreaterThan(0);
      expect(lens.tagline.trim().length).toBeGreaterThan(8);
      expect(lens.description.trim().length).toBeGreaterThan(8);
      expect(lens.entityTypes.length).toBeGreaterThanOrEqual(2);
      expect(lens.relationTypes.length).toBeGreaterThanOrEqual(1);
    }
  });

  test('[F12] cold-start induction populates shared entityTypes and relationTypes pool with valid Domain -> Range referential integrity', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Domain-Range Referential Pool Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    await api.streamSidekick(proj.project.id, {
      prompt: 'Induce research lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const bundle = await api.exportProject(proj.project.id);
    const { entityTypes, relationTypes, memberships } = bundle.ontologyPool;

    expect(entityTypes.length).toBeGreaterThanOrEqual(3);
    expect(relationTypes.length).toBeGreaterThanOrEqual(2);
    expect(memberships.length).toBeGreaterThanOrEqual(6);

    const validColors = new Set<string>(ALL_ENTITY_COLOR_KEYS);
    const entityIdSet = new Set(entityTypes.map((e) => e.id));

    for (const et of entityTypes) {
      expect(et.name.trim().length).toBeGreaterThan(0);
      expect(validColors.has(et.color)).toBe(true);
      expect(et.description.trim().length).toBeGreaterThan(0);
    }

    for (const rt of relationTypes) {
      expect(rt.name.trim().length).toBeGreaterThan(0);
      expect(rt.label.trim().length).toBeGreaterThan(0);
      expect(entityIdSet.has(rt.fromTypeId)).toBe(true);
      expect(entityIdSet.has(rt.toTypeId)).toBe(true);
    }
  });

  test('[F12] cold-start induction transitions schemaVersion from 0 to >= 1 and activates the primary induced lens', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Schema Version Transition Lab' });
    expect(proj.workspace.schemaVersion).toBe(0);
    expect(proj.workspace.activeLensId ?? null).toBeNull();

    await api.addNoteSource(proj.project.id, {
      title: 'Night Patrol Observation',
      modality: 'document',
      content: 'Pole #07 dark at 22:15; Relay Cabinet R-04 clicking at 0.1 Hz.',
    });

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Generate 3 candidate lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const ws = sse.messageFinal!.workspace;
    expect(ws.ontologyColdStart).toBe(false);
    expect(ws.schemaVersion).toBeGreaterThanOrEqual(1);
    expect(ws.activeLensId).toBeTruthy();
    expect(ws.lenses!.some((l) => l.id === ws.activeLensId)).toBe(true);
    expect(ws.entityTypes.length).toBeGreaterThanOrEqual(2);
  });

  test('[F12] switching across all 3 newly induced candidate lenses projects each lens subset in <10ms with zero LLM calls', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Induced Lens Zero-LLM Switch Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());

    const induced = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce 3 candidate lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    const lenses = induced.messageFinal!.workspace.lenses!;
    expect(lenses).toHaveLength(3);

    mockLlm.clearRequests();

    for (const targetLens of [lenses[1], lenses[2], lenses[0]]) {
      const switched = await api.switchLens(proj.project.id, targetLens.id);
      expect(switched.elapsedMs).toBeLessThan(10);
      expect(switched.workspace.activeLensId).toBe(targetLens.id);
      expect(switched.workspace.entityTypes.map((e) => e.id)).toEqual(
        targetLens.entityTypes.map((e) => e.id),
      );
    }

    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  test('[F12] conversational custom dimension evolution ("WeatherCondition") increments schemaVersion and extends ontology', async ({
    api,
  }) => {
    await api.seedCase04();
    const { workspace: before } = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(before.schemaVersion).toBe(1);

    const evolved = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt:
        'Add custom entity type "WeatherCondition" and relation "IMPACTS_OPERATION" to model rain and surface glare',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'WeatherCondition',
        color: 'forest',
        description: 'Nocturnal rain, mist, and wet asphalt glare conditions',
        relationName: 'IMPACTS_OPERATION',
        fromTypeId: 'ET-EVENT',
        toTypeId: 'ET-ASSET',
      },
    });

    expect(evolved.httpStatus).toBe(200);
    const after = evolved.messageFinal!.workspace;
    expect(after.schemaVersion).toBeGreaterThan(before.schemaVersion);
    expect(after.entityTypes.some((et) => /WeatherCondition/i.test(et.name))).toBe(true);
  });

  test('[F12] bilingual Chinese ontology evolution prompt ("新增实体类型「治理盲区」") adds user-origin dimension cleanly', async ({
    api,
  }) => {
    await api.seedCase04();
    const evolved = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: '新增实体类型「治理盲区」，用于追踪日间工单验收与夜间巡检之间的制度断层',
      stage: 'ontology',
    });

    expect(evolved.httpStatus).toBe(200);
    const ws = evolved.messageFinal!.workspace;
    expect(ws.schemaVersion).toBeGreaterThan(1);
    expect(ws.entityTypes.some((et) => et.name.includes('治理盲区'))).toBe(true);
  });

  // ==========================================================================
  // F13: Skill 4: kg-extractor-resolver (6 tests)
  // ==========================================================================

  test('[F13] union KG extraction populates canonicalNodes, grounded entity mentions, and observed relation triples from focused slices', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Union KG Extraction Lab' });
    const pdfUp = await api.uploadSource(proj.project.id, createPdfFixture());
    const wavUp = await api.uploadSource(
      proj.project.id,
      createWavFixture({ durationSec: 8 }),
    );

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and extract shared knowledge graph',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const ws = sse.messageFinal!.workspace;
    expect((ws.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
    expect(ws.mentions.length).toBeGreaterThanOrEqual(2);
    expect(
      ws.relations.some((r) => (r.edgeNature ?? 'observed') === 'observed'),
    ).toBe(true);

    const validSourceIds = new Set([pdfUp.source.id, wavUp.source.id]);
    const validSliceIds = new Set(ws.slices.map((s) => s.id));
    for (const m of ws.mentions) {
      expect(validSourceIds.has(m.sourceId)).toBe(true);
      if (m.sliceId) {
        expect(validSliceIds.has(m.sliceId)).toBe(true);
      }
    }
  });

  test('[F13] cross-modal entity co-reference resolution merges alias mentions ("Relay Cabinet R-04" / "Wall Relay Cabinet R-04") into one CanonicalNode', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Cross-Modal Entity Co-Reference Lab' });
    await api.uploadSource(
      proj.project.id,
      createPdfFixture({
        title: 'Work Order #WO-612 & Wall Relay Cabinet R-04 Footnote',
      }),
    );
    await api.uploadSource(
      proj.project.id,
      createWavFixture({ filename: 'Relay_Cabinet_R04_Audio.wav', durationSec: 8 }),
    );

    await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and resolve entities across PDF and audio slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const bundle = await api.exportProject(proj.project.id);
    const activeR04Nodes = bundle.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null && /R-?04/i.test(`${n.canonicalName} ${n.aliases.join(' ')}`),
    );

    // Co-reference resolver must merge surface variants of R-04 into a single canonical node
    expect(activeR04Nodes).toHaveLength(1);
    expect(activeR04Nodes[0].aliases.length).toBeGreaterThanOrEqual(1);
  });

  test('[F13] layoutEngine assigns deterministic, non-overlapping (layoutX, layoutY) coordinates strictly within 940x500 canvas', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: '940x500 Layout Engine Bounds Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and compute graph layout',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const nodes = sse.messageFinal!.workspace.canonicalNodes ?? [];
    expect(nodes.length).toBeGreaterThanOrEqual(2);

    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      expect(Number.isFinite(a.layoutX)).toBe(true);
      expect(Number.isFinite(a.layoutY)).toBe(true);
      expect(a.layoutX).toBeGreaterThan(0);
      expect(a.layoutX).toBeLessThan(940);
      expect(a.layoutY).toBeGreaterThan(0);
      expect(a.layoutY).toBeLessThan(500);

      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dist = Math.hypot(a.layoutX - b.layoutX, a.layoutY - b.layoutY);
        expect(dist).toBeGreaterThanOrEqual(30);
      }
    }
  });

  test('[F13] incremental ontology evolution backfills grounded mentions for newly added custom entity types', async ({
    api,
  }) => {
    await api.seedCase04();
    const evolved = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt:
        'Add custom entity type "WeatherCondition" to extract rain and nocturnal dampness mentions',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'WeatherCondition',
        color: 'forest',
        description: 'Environmental weather and moisture states',
      },
    });

    expect(evolved.httpStatus).toBe(200);
    const ws = evolved.messageFinal!.workspace;
    const weatherType = ws.entityTypes.find((et) => /WeatherCondition/i.test(et.name));
    expect(weatherType).toBeDefined();

    const weatherMentions = ws.mentions.filter((m) => m.entityTypeId === weatherType!.id);
    expect(weatherMentions.length).toBeGreaterThanOrEqual(1);
  });

  test('[F13] populates tripleSlices provenance join records linking extracted relation triples to concrete DataSlices', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'TripleSlices Provenance Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and build traced triples',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const bundle = await api.exportProject(proj.project.id);
    expect(bundle.knowledgeGraph.relations.length).toBeGreaterThanOrEqual(1);
    expect(bundle.knowledgeGraph.tripleSlices.length).toBeGreaterThanOrEqual(1);

    const tripleIdSet = new Set(bundle.knowledgeGraph.relations.map((r) => r.id));
    const sliceIdSet = new Set(bundle.slices.map((s) => s.id));
    for (const ts of bundle.knowledgeGraph.tripleSlices) {
      expect(tripleIdSet.has(ts.tripleId)).toBe(true);
      expect(sliceIdSet.has(ts.sliceId)).toBe(true);
    }
  });

  test('[F13] respects existing user_graph_overrides during subsequent incremental KG extraction', async ({
    api,
  }) => {
    await api.seedCase04();
    const renamed = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Rename East Alley Junction to "East Alley Locked Threshold"',
      stage: 'studio',
    });
    expect(
      renamed.messageFinal!.workspace.canonicalNodes?.find(
        (n) => n.id === 'node-east-alley',
      )?.canonicalName,
    ).toBe('East Alley Locked Threshold');

    // Trigger incremental extraction via ontology evolution
    const afterEvolution = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Add custom entity type "GovernanceGap" for maintenance sign-off gaps',
      stage: 'ontology',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'GovernanceGap',
        color: 'plum',
        description: 'Institutional sign-off gaps',
      },
    });

    const lockedNode = afterEvolution.messageFinal!.workspace.canonicalNodes?.find(
      (n) => n.id === 'node-east-alley',
    );
    expect(lockedNode?.canonicalName).toBe('East Alley Locked Threshold');
  });

  // ==========================================================================
  // F14: Skill 5: epistemic-auditor (6 tests)
  // ==========================================================================

  test('[F14] infers cross-source tension triples (edgeNature: tension) with judgmentReason and slice provenance', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Epistemic Tension Inference Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and audit cross-source tensions',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const tensions = sse.messageFinal!.workspace.relations.filter(
      (r) => r.edgeNature === 'tension',
    );
    expect(tensions.length).toBeGreaterThanOrEqual(1);
    for (const t of tensions) {
      expect(t.sliceIds.length).toBeGreaterThanOrEqual(1);
      expect((t.judgmentReason ?? t.evidenceNote).trim().length).toBeGreaterThan(10);
    }
  });

  test('[F14] infers causal mechanism hypothesis triples (edgeNature: hypothesis) distinct from solid observed triples', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Causal Hypothesis Inference Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and infer causal hypotheses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const relations = sse.messageFinal!.workspace.relations;
    const observed = relations.filter((r) => (r.edgeNature ?? 'observed') === 'observed');
    const hypotheses = relations.filter((r) => r.edgeNature === 'hypothesis');

    expect(observed.length).toBeGreaterThanOrEqual(1);
    expect(hypotheses.length).toBeGreaterThanOrEqual(1);
    for (const h of hypotheses) {
      expect(h.evidenceNote.trim().length).toBeGreaterThan(10);
      expect((h.judgmentReason ?? '').trim().length).toBeGreaterThan(5);
    }
  });

  test('[F14] diagnoses single-source cues and broken chains into actionable EvidenceGapAction[] items', async ({
    api,
  }) => {
    await api.seedCase04();
    const auditRun = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Audit evidence gaps and unresolved causal chains in the graph',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    expect(auditRun.httpStatus).toBe(200);
    expect(auditRun.messageFinal).not.toBeNull();
    const ws = auditRun.messageFinal!.workspace;

    const gaps = ws.generatedArtifact?.evidenceGaps ?? [];
    expect(gaps.length).toBeGreaterThanOrEqual(1);
    for (const gap of gaps) {
      expect(gap.id).toBeTruthy();
      expect(gap.label.trim().length).toBeGreaterThan(3);
      expect(gap.detail.trim().length).toBeGreaterThan(5);
      expect(['ingest_preset', 'open_add_source', 'review_lead']).toContain(
        gap.actionType,
      );
    }
  });

  test('[F14] executes automatically as the final step of the Stage 02 cold-start chain (SK3 -> SK4 -> SK5)', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Cold-Start SK3-SK4-SK5 Chain Lab' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses from focused slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const skillsSeen = new Set([
      ...(sse.stepPlan?.skillChain ?? []),
      ...sse.stepProgressList.map((s) => s.skill),
    ]);
    expect([...skillsSeen].some((s) => s.includes('auditor'))).toBe(true);

    const edgeNatures = new Set(
      sse.messageFinal!.workspace.relations.map((r) => r.edgeNature ?? 'observed'),
    );
    expect(edgeNatures.has('observed')).toBe(true);
    expect(edgeNatures.has('tension') || edgeNatures.has('hypothesis')).toBe(true);
  });

  test('[F14] explicitAction run_epistemic_audit refreshes Stage 03 audit insights after new preset evidence is ingested', async ({
    api,
  }) => {
    await api.seedCase04();
    await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-IMG-RELAY',
    });

    const auditSse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Re-run epistemic audit incorporating R-04 interior photo SRC-06',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    expect(auditSse.httpStatus).toBe(200);
    expect(auditSse.messageFinal?.message.text.trim().length).toBeGreaterThan(10);
    const validSliceIds = new Set(auditSse.messageFinal!.workspace.slices.map((s) => s.id));
    for (const rel of auditSse.messageFinal!.workspace.relations) {
      expect(rel.sliceIds.every((id) => validSliceIds.has(id))).toBe(true);
    }
  });

  test('[F14] respects user_graph_overrides by never resurrecting a dismissed hypothesis edge on re-audit', async ({
    api,
  }) => {
    await api.seedCase04();
    const dismissed = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Delete edge REL-06 from the active graph',
      stage: 'studio',
    });
    expect(
      dismissed.messageFinal!.workspace.relations.some((r) => r.id === 'REL-06'),
    ).toBe(false);

    const reAudited = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Run epistemic audit again',
      stage: 'studio',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    expect(
      reAudited.messageFinal!.workspace.relations.some((r) => r.id === 'REL-06'),
    ).toBe(false);
  });

  // ==========================================================================
  // F15: Skill 6: graph-curator (6 tests)
  // ==========================================================================

  test('[F15] natural-language merge_node combines two CanonicalNodes, redirects links, and persists mergedIntoId + override', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Merge node-south-street into node-east-alley',
      stage: 'studio',
      explicitAction: { kind: 'curate_graph', operation: 'merge_node' },
    });

    expect(sse.httpStatus).toBe(200);
    const ws = sse.messageFinal!.workspace;
    const activeNodeIds = new Set((ws.canonicalNodes ?? []).map((n) => n.id));
    expect(activeNodeIds.has('node-east-alley')).toBe(true);
    expect(activeNodeIds.has('node-south-street')).toBe(false);
    // Zero self-loop edges after merge
    expect(ws.relations.every((r) => r.fromNodeId !== r.toNodeId)).toBe(true);

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.knowledgeGraph.overrides.some(
        (ov) => ov.overrideKind === 'merge_node' && ov.active,
      ),
    ).toBe(true);
    const mergedRow = bundle.knowledgeGraph.canonicalNodes.find(
      (n) => n.id === 'node-south-street',
    );
    if (mergedRow) {
      expect(mergedRow.mergedIntoId).toBe('node-east-alley');
    }
  });

  test('[F15] natural-language rename_node updates canonicalName and persists rename_node in user_graph_overrides', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Rename East Alley Junction to "East Alley Nighttime Threshold"',
      stage: 'studio',
    });

    expect(sse.httpStatus).toBe(200);
    const target = sse.messageFinal!.workspace.canonicalNodes?.find(
      (n) => n.id === 'node-east-alley',
    );
    expect(target?.canonicalName).toBe('East Alley Nighttime Threshold');

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.knowledgeGraph.overrides.some(
        (ov) =>
          ov.overrideKind === 'rename_node' &&
          ov.targetNodeId === 'node-east-alley' &&
          ov.active,
      ),
    ).toBe(true);
  });

  test('[F15] natural-language retype_node reclassifies a CanonicalNode to target OntologyEntityType and locks override', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Retype node-wo-612 to entity type ET-EVENT',
      stage: 'studio',
    });

    expect(sse.httpStatus).toBe(200);
    const target = sse.messageFinal!.workspace.canonicalNodes?.find(
      (n) => n.id === 'node-wo-612',
    );
    expect(target?.primaryTypeId).toBe('ET-EVENT');

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.knowledgeGraph.overrides.some(
        (ov) =>
          ov.overrideKind === 'retype_node' &&
          ov.targetNodeId === 'node-wo-612' &&
          ov.active,
      ),
    ).toBe(true);
  });

  test('[F15] natural-language delete_edge dismisses a weak hypothesis edge from active graph and locks delete_edge override', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Delete edge REL-06 because interior contactor block is unverified',
      stage: 'studio',
    });

    expect(sse.httpStatus).toBe(200);
    const ws = sse.messageFinal!.workspace;
    expect(ws.relations.some((r) => r.id === 'REL-06')).toBe(false);
    expect(ws.relations).toHaveLength(CASE_04_EXPECTED.counts.edges - 1);

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.knowledgeGraph.overrides.some(
        (ov) =>
          ov.overrideKind === 'delete_edge' &&
          ov.targetEdgeId === 'REL-06' &&
          ov.active,
      ),
    ).toBe(true);
  });

  test('[F15] natural-language set_edge_nature promotes a hypothesis edge to confirmed observed status', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Promote edge REL-06 and mark as observed confirmed fact',
      stage: 'studio',
    });

    expect(sse.httpStatus).toBe(200);
    const promoted = sse.messageFinal!.workspace.relations.find(
      (r) => r.id === 'REL-06',
    );
    expect(promoted).toBeDefined();
    expect(promoted!.edgeNature).toBe('observed');
    expect(promoted!.status).toBe('verified');

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.knowledgeGraph.overrides.some(
        (ov) =>
          ov.overrideKind === 'set_edge_nature' &&
          ov.targetEdgeId === 'REL-06' &&
          ov.active,
      ),
    ).toBe(true);
  });

  test('[F15] natural-language add_edge creates a researcher-curated relation triple persisted in user_graph_overrides', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt:
        'Add edge connecting node-relay-r04 to node-east-alley with relation RT-LOCATED',
      stage: 'studio',
      explicitAction: { kind: 'curate_graph', operation: 'add_edge' },
    });

    expect(sse.httpStatus).toBe(200);
    const ws = sse.messageFinal!.workspace;
    expect(
      ws.relations.some(
        (r) => r.fromNodeId === 'node-relay-r04' && r.toNodeId === 'node-east-alley',
      ),
    ).toBe(true);

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.knowledgeGraph.overrides.some(
        (ov) => ov.overrideKind === 'add_edge' && ov.active,
      ),
    ).toBe(true);
  });

  // ==========================================================================
  // F16: Skill 7: grounded-synthesizer (6 tests)
  // ==========================================================================

  test('[F16] synthesizes framework deliverable with grounded sections, valid citedNodeIds/citedEdgeIds, and evidenceGaps', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize a Research Framework brief for East Alley night mobility',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
      },
    });

    expect(sse.httpStatus).toBe(200);
    const artifact = sse.messageFinal?.message.artifact;
    expect(artifact).toBeDefined();
    expect(artifact!.kind).toBe('framework');
    expect(artifact!.title.trim().length).toBeGreaterThan(5);
    expect(artifact!.sections.length).toBeGreaterThanOrEqual(2);
    expect(artifact!.groundedNodeCount).toBeGreaterThan(0);
    expect(artifact!.groundedEdgeCount).toBeGreaterThan(0);
    expect(artifact!.evidenceGaps.length).toBeGreaterThanOrEqual(1);
  });

  test('[F16] synthesizes design, contradictions, timeline, and custom DeliverableKind artifacts cleanly', async ({
    api,
  }) => {
    await api.seedCase04();
    const kinds: DeliverableKind[] = ['design', 'contradictions', 'timeline', 'custom'];

    for (const kind of kinds) {
      const run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
        prompt: `Synthesize a ${kind} deliverable focusing on Lamp #07 and Relay Cabinet R-04`,
        stage: 'studio',
        explicitAction: {
          kind: 'synthesize_artifact',
          artifactKind: kind,
        },
      });
      expect(run.httpStatus).toBe(200);
      expect(run.messageFinal?.message.artifact?.kind).toBe(kind);
      expect(run.messageFinal?.message.artifact?.sections.length).toBeGreaterThanOrEqual(1);
    }

    const listed = await api.listArtifacts(CASE_04_EXPECTED.projectId);
    const presentKinds = new Set(listed.artifacts.map((a) => a.kind));
    for (const kind of kinds) {
      expect(presentKinds.has(kind)).toBe(true);
    }
  });

  test('[F16] section-level inline rewrite creates versionNo: 2 linked via parentArtifactId while preserving sibling sections', async ({
    api,
  }) => {
    await api.seedCase04();
    const v1Run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize a design intervention brief for East Alley lighting',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
      },
    });
    const v1 = v1Run.messageFinal!.message.artifact!;
    expect(v1.id).toBeTruthy();
    expect(v1.versionNo).toBe(1);
    expect(v1.sections.length).toBeGreaterThanOrEqual(3);

    const v2Run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt:
        'Rewrite section 2 to focus specifically on Wall Relay Cabinet R-04 dusk contactor oxidation',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
        parentArtifactId: v1.id ?? null,
        targetSectionIndex: 1,
      },
    });
    const v2 = v2Run.messageFinal!.message.artifact!;
    expect(v2.id).toBeTruthy();
    expect(v2.id).not.toBe(v1.id);
    expect(v2.versionNo).toBe(2);
    expect(v2.parentArtifactId).toBe(v1.id);

    // Sibling sections 0 and 2 remain intact while section 1 is rewritten
    expect(v2.sections[0].heading).toBe(v1.sections[0].heading);
    expect(v2.sections[2].heading).toBe(v1.sections[2].heading);
    expect(`${v2.sections[1].heading} ${v2.sections[1].body}`).toMatch(/R-04|hardware|contactor/i);
  });

  test('[F16] GET /api/projects/:projectId/artifacts returns complete versioned deliverable history', async ({
    api,
  }) => {
    await api.seedCase04();
    const v1Run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Create v1 contradictions report',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    const v1 = v1Run.messageFinal!.message.artifact!;

    const v2Run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Rewrite section 2 of contradictions report around #WO-612',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
        parentArtifactId: v1.id ?? null,
        targetSectionIndex: 1,
      },
    });
    const v2 = v2Run.messageFinal!.message.artifact!;

    const { artifacts } = await api.listArtifacts(CASE_04_EXPECTED.projectId);
    expect(artifacts.length).toBeGreaterThanOrEqual(3);
    expect(artifacts.some((a) => a.id === CASE_04_EXPECTED.initialArtifact.id)).toBe(true);
    expect(artifacts.some((a) => a.id === v1.id && a.versionNo === 1)).toBe(true);
    expect(
      artifacts.some(
        (a) => a.id === v2.id && a.versionNo === 2 && a.parentArtifactId === v1.id,
      ),
    ).toBe(true);
  });

  test('[F16] GET /api/projects/:projectId/artifacts/:artifactId/markdown downloads traced Markdown attachment with graph citations', async ({
    api,
  }) => {
    await api.seedCase04();
    const seedMd = await api.downloadArtifactMarkdown(
      CASE_04_EXPECTED.projectId,
      CASE_04_EXPECTED.initialArtifact.id,
    );
    expect((seedMd.contentType ?? '').toLowerCase()).toContain('text/markdown');
    expect((seedMd.contentDisposition ?? '').toLowerCase()).toContain('attachment');
    expect(seedMd.markdown).toContain(`# ${CASE_04_EXPECTED.initialArtifact.title}`);
    expect(seedMd.markdown).toContain('**图谱证据溯源：**');
    expect(seedMd.markdown).toMatch(/REL-01.*SLC-01/);

    const synthRun = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize traced design brief',
      stage: 'studio',
      explicitAction: { kind: 'synthesize_artifact', artifactKind: 'design' },
    });
    const newId = synthRun.messageFinal!.message.artifact!.id!;
    const freshMd = await api.downloadArtifactMarkdown(
      CASE_04_EXPECTED.projectId,
      newId,
    );
    expect((freshMd.contentType ?? '').toLowerCase()).toContain('text/markdown');
    expect(freshMd.markdown).toContain('# ');
    expect(freshMd.markdown).toContain('## ');
    expect(freshMd.markdown).toMatch(/Verified KG Trace/i);
  });

  test('[F16] deterministic citation validator guarantees 100% of persisted citedNodeIds and citedEdgeIds belong to active subgraph', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize contradictions brief citing verified nodes and edges',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });

    const ws = sse.messageFinal!.workspace;
    const artifact = sse.messageFinal!.message.artifact!;
    const validNodes = new Set((ws.canonicalNodes ?? []).map((n) => n.id));
    const validEdges = new Set(ws.relations.map((r) => r.id));

    let totalCitedNodes = 0;
    let totalCitedEdges = 0;
    for (const section of artifact.sections) {
      for (const nid of section.citedNodeIds) {
        expect(validNodes.has(nid)).toBe(true);
        totalCitedNodes += 1;
      }
      for (const eid of section.citedEdgeIds) {
        expect(validEdges.has(eid)).toBe(true);
        totalCitedEdges += 1;
      }
    }
    expect(totalCitedNodes).toBeGreaterThan(0);
    expect(totalCitedEdges).toBeGreaterThan(0);
  });
});
