import {
  CASE_04_EXPECTED,
  assertGraphNodesInViewBox,
  assertZeroGraphApprovalButtons,
  createPdfFixture,
  ensureSidekickThreadOpen,
  expect,
  getDeliverableCardByTitle,
  getGraphCanvasSvg,
  getGraphDossier,
  getGraphEdgeGroups,
  getGraphNodeByName,
  getGraphNodeGroups,
  getSidekickDock,
  openWorkbench,
  readEdgeVisualState,
  selectStageTab,
  sendSidekickPromptViaUi,
  test,
} from '../helpers/fixtures';

test.describe('Tier 3 Cross-Feature Pairwise & Triplet Workflows — Governance Overrides, Evolution & Audit Locks', () => {
  test('[T3-11] [F12×F13×F14×F15] Canonical Non-Resurrection Proof: graph-curator merges two nodes + deletes a hypothesis edge -> Stage 02 incremental custom dimension evolution (evolve_ontology) + run_epistemic_audit -> proves deleted edge & merged source node NEVER resurrect', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;

    // 1. Merge 'node-south-street' into 'node-east-alley' via Skill 6 (graph-curator)
    const mergeRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Merge node-south-street into node-east-alley',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-south-street',
      },
    });
    expect(mergeRun.httpStatus).toBe(200);
    expect(mergeRun.errorEvent).toBeNull();

    // 2. Dismiss/delete hypothesis edge 'REL-06' (node-relay-r04 -> node-blackout) via Skill 6
    const deleteEdgeRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Delete edge REL-06 weak causal hypothesis link',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-06',
      },
    });
    expect(deleteEdgeRun.httpStatus).toBe(200);
    expect(deleteEdgeRun.errorEvent).toBeNull();

    const postCurateWs = (await srv.api.getWorkspace(projectId)).workspace;
    expect(
      (postCurateWs.canonicalNodes ?? []).some((n) => n.id === 'node-south-street'),
    ).toBe(false);
    expect(postCurateWs.relations.some((r) => r.id === 'REL-06')).toBe(false);

    const preEvolutionExport = await srv.api.exportProject(projectId);
    expect(
      preEvolutionExport.knowledgeGraph.overrides.some(
        (o) => o.overrideKind === 'merge_node' && o.active,
      ),
    ).toBe(true);
    expect(
      preEvolutionExport.knowledgeGraph.overrides.some(
        (o) => o.overrideKind === 'delete_edge' && o.active,
      ),
    ).toBe(true);

    // 3. Stage 02 Incremental Custom Dimension Evolution (triggers incremental Skill 4 extraction)
    const evolveRun = await srv.api.streamSidekick(projectId, {
      stage: 'ontology',
      prompt: 'Add custom entity type "ThermalDrift" in amber color',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'ThermalDrift',
        color: 'amber',
        description: 'Thermal contactor drift states observed after dusk',
      },
    });
    expect(evolveRun.httpStatus).toBe(200);
    expect(evolveRun.errorEvent).toBeNull();

    // 4. Stage 03 Re-run Skill 5 Epistemic Audit across all slices
    const reAuditRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Run epistemic audit for cross-source tensions and causal hypotheses',
      explicitAction: { kind: 'run_epistemic_audit' },
    });
    expect(reAuditRun.httpStatus).toBe(200);
    expect(reAuditRun.errorEvent).toBeNull();

    // 5. Canonical Non-Resurrection Proof
    const finalWs = (await srv.api.getWorkspace(projectId)).workspace;
    expect(finalWs.entityTypes.some((et) => /ThermalDrift/i.test(et.name))).toBe(
      true,
    );
    expect(
      (finalWs.canonicalNodes ?? []).some((n) => n.id === 'node-south-street'),
    ).toBe(false);
    expect(
      finalWs.mentions.every((m) => m.canonicalNodeId !== 'node-south-street'),
    ).toBe(true);
    expect(finalWs.relations.some((r) => r.id === 'REL-06')).toBe(false);
    expect(
      finalWs.relations.some(
        (r) =>
          r.fromNodeId === 'node-relay-r04' &&
          r.relationTypeId === 'RT-CAUSES' &&
          r.toNodeId === 'node-blackout',
      ),
    ).toBe(false);
  });

  test('[T3-12] [F14×F15×F19×F20] graph-curator promotes hypothesis edge (REL-06) to observed -> GraphStudioStage SVG switches from stroke-dasharray="5 4" amber to solid stroke-dasharray === null AND stays observed across re-audit & lens switch', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;

    await openWorkbench(page, srv.origin);
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    const svg = getGraphCanvasSvg(page);
    const rel06EdgeGroup = svg.locator('[data-edge-id="REL-06"]');
    await expect(rel06EdgeGroup).toHaveAccessibleName(
      /Relation R-04 Wall Relay Cabinet .* Post-Repair Night Blackout/i,
    );
    await expect(rel06EdgeGroup).toBeVisible();

    // 1. Verify initial 'hypothesis' edge renders dashed amber ("5 4")
    const beforeVis = await readEdgeVisualState(rel06EdgeGroup);
    expect(beforeVis.isDashed).toBe(true);
    expect(beforeVis.strokeDasharray).toBe('5 4');
    expect(beforeVis.className).toContain('#F59E0B');

    // 2. Promote REL-06 to confirmed 'observed' fact via Sidekick natural language
    await sendSidekickPromptViaUi(
      page,
      'Promote edge REL-06 to confirmed observed fact',
    );

    await expect
      .poll(async () => {
        const state = await readEdgeVisualState(rel06EdgeGroup);
        return state.strokeDasharray;
      })
      .toBeNull();

    const afterVis = await readEdgeVisualState(rel06EdgeGroup);
    expect(afterVis.isSolid).toBe(true);
    expect(afterVis.isDashed).toBe(false);
    expect(afterVis.strokeDasharray).toBeNull();
    expect(afterVis.className).not.toContain('#F59E0B');

    // 3. Re-run epistemic audit & switch lenses (balanced -> audit -> balanced)
    const auditRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Audit cross-source tensions and causal hypotheses',
      explicitAction: { kind: 'run_epistemic_audit' },
    });
    expect(auditRun.httpStatus).toBe(200);

    const auditLensRes = await srv.api.switchLens(projectId, 'audit');
    expect(auditLensRes.elapsedMs).toBeLessThan(10);
    const rel06InAudit = auditLensRes.workspace.relations.find(
      (r) => r.id === 'REL-06',
    );
    expect(rel06InAudit).toBeDefined();
    expect(rel06InAudit!.edgeNature).toBe('observed');
    expect(rel06InAudit!.status).toBe('verified');

    const balancedLensRes = await srv.api.switchLens(projectId, 'balanced');
    expect(balancedLensRes.elapsedMs).toBeLessThan(10);
    const rel06InBalanced = balancedLensRes.workspace.relations.find(
      (r) => r.id === 'REL-06',
    );
    expect(rel06InBalanced?.edgeNature).toBe('observed');

    await page.reload();
    await selectStageTab(page, 'studio');
    const persistedVis = await readEdgeVisualState(rel06EdgeGroup);
    expect(persistedVis.strokeDasharray).toBeNull();
    expect(persistedVis.isSolid).toBe(true);
  });

  test('[T3-13] [F10×F13×F15] graph-curator renames & retypes a node -> subsequent upload + incremental KG extraction preserves user-locked canonical name and entity type', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;
    const originalName = CASE_04_EXPECTED.nodes.find((n) => n.id === 'node-relay-r04')!.canonicalName;
    const lockedName = 'Substation Relay Enclosure R-04-Locked';

    // 1. Rename 'node-relay-r04' via graph-curator
    const renameRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: `Rename node-relay-r04 to "${lockedName}"`,
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: 'node-relay-r04',
      },
    });
    expect(renameRun.httpStatus).toBe(200);
    expect(renameRun.errorEvent).toBeNull();

    // 2. Retype 'node-relay-r04' from ET-ASSET to ET-EVENT via graph-curator
    const retypeRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Retype node-relay-r04 to entity type ET-EVENT',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'retype_node',
        targetId: 'node-relay-r04',
      },
    });
    expect(retypeRun.httpStatus).toBe(200);
    expect(retypeRun.errorEvent).toBeNull();

    const lockedWs = (await srv.api.getWorkspace(projectId)).workspace;
    const lockedNode = (lockedWs.canonicalNodes ?? []).find(
      (n) => n.id === 'node-relay-r04',
    );
    expect(lockedNode).toBeDefined();
    expect(lockedNode!.canonicalName).toBe(lockedName);
    expect(lockedNode!.primaryTypeId).toBe('ET-EVENT');

    // 3. The follow-up PDF cites the original canonical name.
    const upRes = await srv.api.uploadSource(
      projectId,
      createPdfFixture({
        filename: 'Followup_R04_Inspection.pdf',
        title: `${originalName} Follow-Up Inspection`,
      }),
      { title: `${originalName} Follow-Up Inspection` },
    );
    expect(upRes.slices.length).toBeGreaterThanOrEqual(1);

    // 4. Trigger incremental KG extraction via custom ontology evolution
    const evolveRun = await srv.api.streamSidekick(projectId, {
      stage: 'ontology',
      prompt: 'Add custom entity type "InspectionRecord" in plum color',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'InspectionRecord',
        color: 'plum',
        description: 'Follow-up field inspection logs',
      },
    });
    expect(evolveRun.httpStatus).toBe(200);
    expect(evolveRun.errorEvent).toBeNull();

    // 5. Verify user-locked canonicalName & primaryTypeId were NOT overwritten or duplicated
    const afterWs = (await srv.api.getWorkspace(projectId)).workspace;
    const r04After = (afterWs.canonicalNodes ?? []).find(
      (n) => n.id === 'node-relay-r04',
    );
    expect(r04After).toBeDefined();
    expect(r04After!.canonicalName).toBe(lockedName);
    expect(r04After!.primaryTypeId).toBe('ET-EVENT');
    expect(
      (afterWs.canonicalNodes ?? []).filter(
        (n) => n.canonicalName === originalName,
      ),
    ).toHaveLength(0);
  });

  test('[T3-14] [F03×F05×F15×F20] Multi-step chain merge (Node A -> Node B, then Node B -> Node C) resolves transitive mergedIntoId cleanly across Mentions, Edges, Dossier, and Export Bundle while rejecting reverse cycle C -> A', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;

    // Chain step 1: Merge Node A ('node-south-street') -> Node B ('node-east-alley')
    const mergeAB = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Merge node-south-street into node-east-alley',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-south-street',
      },
    });
    expect(mergeAB.httpStatus).toBe(200);
    expect(mergeAB.errorEvent).toBeNull();

    // Chain step 2: Merge Node B ('node-east-alley') -> Node C ('node-lamp-07')
    const mergeBC = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Merge node-east-alley into node-lamp-07',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-east-alley',
      },
    });
    expect(mergeBC.httpStatus).toBe(200);
    expect(mergeBC.errorEvent).toBeNull();

    const chainedWs = (await srv.api.getWorkspace(projectId)).workspace;
    const activeNodeIds = new Set(
      (chainedWs.canonicalNodes ?? []).map((n) => n.id),
    );
    expect(activeNodeIds.has('node-south-street')).toBe(false);
    expect(activeNodeIds.has('node-east-alley')).toBe(false);
    expect(activeNodeIds.has('node-lamp-07')).toBe(true);
    expect(activeNodeIds.size).toBe(5);

    // Transitive mention & edge resolution + zero self-loops (REL-01 dropped cleanly)
    const lampMentions = chainedWs.mentions.filter(
      (m) => m.canonicalNodeId === 'node-lamp-07',
    );
    // Original M-02, M-09, M-09C (3) + M-02B, M-05 (2) + M-06, M-09B, M-09D (3) = 8 mentions
    expect(lampMentions.length).toBeGreaterThanOrEqual(8);
    expect(
      chainedWs.mentions.some(
        (m) =>
          m.canonicalNodeId === 'node-south-street' ||
          m.canonicalNodeId === 'node-east-alley',
      ),
    ).toBe(false);

    for (const rel of chainedWs.relations) {
      expect(rel.fromNodeId).not.toBe('node-south-street');
      expect(rel.toNodeId).not.toBe('node-south-street');
      expect(rel.fromNodeId).not.toBe('node-east-alley');
      expect(rel.toNodeId).not.toBe('node-east-alley');
      expect(rel.fromNodeId).not.toBe(rel.toNodeId);
    }

    // Attempt reverse cycle C -> A ('node-lamp-07' -> 'node-south-street'): must NOT corrupt root node C
    const reverseAttempt = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Merge node-lamp-07 into node-south-street',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-lamp-07',
      },
    });
    expect(reverseAttempt.httpStatus).toBeLessThan(500);

    const exportBundle = await srv.api.exportProject(projectId);
    const exportedLamp = exportBundle.knowledgeGraph.canonicalNodes.find(
      (n) => n.id === 'node-lamp-07',
    );
    expect(exportedLamp).toBeDefined();
    expect(exportedLamp!.mergedIntoId).toBeNull();

    // Verify Dossier in Browser UI aggregates transitive evidence on Lamp #07
    await openWorkbench(page, srv.origin);
    await selectStageTab(page, 'studio');
    const lampNodeSvg = getGraphNodeByName(page, 'Streetlamp #07');
    await expect(lampNodeSvg).toBeVisible();
    await lampNodeSvg.click();

    const dossier = getGraphDossier(page);
    await expect(dossier).toBeVisible();
    await expect(dossier).toContainText('Streetlamp #07');
  });

  test('[T3-15] [F15×F16×F20×F21] graph-curator adds manual grounded relation (add_edge) -> grounded-synthesizer cites the user-added edge in v1 deliverable -> clicking citation chip in AgentRail selects that edge in GraphStudioStage Dossier', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;

    // Switch to 'safety' lens (3 initial edges: REL-01, REL-03, REL-04) and remove seeded edges
    // so our manual user-added edge is unambiguously the sole active relation in the subgraph
    await srv.api.switchLens(projectId, 'safety');
    for (const seedEdgeId of ['REL-01', 'REL-03', 'REL-04']) {
      await srv.api.streamSidekick(projectId, {
        stage: 'studio',
        prompt: `Delete edge ${seedEdgeId} from graph`,
        explicitAction: {
          kind: 'curate_graph',
          operation: 'delete_edge',
          targetId: seedEdgeId,
        },
      });
    }

    // 1. Add manual grounded relation (node-relay-r04 -> node-east-alley) via Skill 6
    const addEdgeRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Add edge connecting node-relay-r04 to node-east-alley',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'add_edge',
      },
    });
    expect(addEdgeRun.httpStatus).toBe(200);
    expect(addEdgeRun.errorEvent).toBeNull();

    const afterAddWs = (await srv.api.getWorkspace(projectId)).workspace;
    const addedEdge = afterAddWs.relations.find(
      (r) =>
        r.fromNodeId === 'node-relay-r04' && r.toNodeId === 'node-east-alley',
    );
    expect(addedEdge).toBeDefined();

    // Ensure Wall Relay Cabinet R-04 is verified/included in active graph projection
    const exportAfterAdd = await srv.api.exportProject(projectId);
    expect(
      exportAfterAdd.knowledgeGraph.overrides.some(
        (o) => o.overrideKind === 'add_edge' && o.active,
      ),
    ).toBe(true);

    // 2. Synthesize 'design' v1 deliverable via Skill 7 -> cites user-added edge
    const synthRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: `Draft a grounded safety design brief citing ${addedEdge!.id}`,
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
      },
    });
    expect(synthRun.httpStatus).toBe(200);
    expect(synthRun.errorEvent).toBeNull();

    const synthWs = synthRun.messageFinal!.workspace;
    const artifact = synthWs.latestArtifact ?? synthWs.generatedArtifact;
    expect(artifact).not.toBeNull();
    expect(artifact!.kind).toBe('design');
    const allCitedEdges = artifact!.sections.flatMap((sec) => sec.citedEdgeIds);
    expect(allCitedEdges).toContain(addedEdge!.id);

    // 3. Open AgentRail in Browser UI -> click citation chip -> selects edge in Stage 03 Dossier
    await openWorkbench(page, srv.origin);
    await selectStageTab(page, 'sources');
    await ensureSidekickThreadOpen(page);

    const card = getDeliverableCardByTitle(page, artifact!.title);
    await expect(card).toBeVisible();

    await card.getByTestId('deliverable-entities-toggle').click();
    // Chips follow citation order with repeated edge IDs deduplicated.
    const citedEdges = [...new Set(allCitedEdges)];
    const chips = card.getByTestId('deliverable-relation-chip');
    await expect(chips).toHaveCount(citedEdges.length);
    const edgeChipBtn = chips.nth(citedEdges.indexOf(addedEdge!.id));
    await expect(edgeChipBtn).toBeVisible();
    await edgeChipBtn.click();

    // Clicking the citation chip navigates to Stage 03 Graph and opens the edge in Dossier
    const dossier = getGraphDossier(page);
    await expect(dossier).toBeVisible();
    await expect(dossier).toContainText(/R-04 Wall Relay Cabinet/i);
    await expect(dossier).toContainText(/East Alley Corner/i);
    await assertZeroGraphApprovalButtons(page);
  });

  test('[T3-16] [F13×F15×F16] Deleting a node (delete_node override) removes incident edges from derived KG & prevents grounded-synthesizer from citing deleted node/edges', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;

    // 'node-wo-612' has incident edges REL-02 (wo-612 -> lamp-07) and REL-05 (blackout -> wo-612)
    const delNodeRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Delete node node-wo-612 from the graph',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_node',
        targetId: 'node-wo-612',
      },
    });
    expect(delNodeRun.httpStatus).toBe(200);
    expect(delNodeRun.errorEvent).toBeNull();

    const wsAfterDelete = (await srv.api.getWorkspace(projectId)).workspace;
    expect(
      (wsAfterDelete.canonicalNodes ?? []).some((n) => n.id === 'node-wo-612'),
    ).toBe(false);
    expect(
      wsAfterDelete.mentions.some((m) => m.canonicalNodeId === 'node-wo-612'),
    ).toBe(false);
    expect(
      wsAfterDelete.relations.some(
        (r) =>
          r.id === 'REL-02' ||
          r.id === 'REL-05' ||
          r.fromNodeId === 'node-wo-612' ||
          r.toNodeId === 'node-wo-612',
      ),
    ).toBe(false);

    const exportAfterDelete = await srv.api.exportProject(projectId);
    expect(
      exportAfterDelete.knowledgeGraph.overrides.some(
        (o) =>
          o.overrideKind === 'delete_node' &&
          o.targetNodeId === 'node-wo-612' &&
          o.active,
      ),
    ).toBe(true);

    // Synthesize deliverable even while mentioning deleted IDs in prompt -> validator strips them
    const synthRun = await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt:
        'Synthesize a contradictions brief focusing on remaining East Alley hardware evidence (excluding deleted node-wo-612 and REL-05)',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    expect(synthRun.httpStatus).toBe(200);
    expect(synthRun.errorEvent).toBeNull();

    const artifact = synthRun.messageFinal!.workspace.latestArtifact;
    expect(artifact).not.toBeNull();
    for (const sec of artifact!.sections) {
      expect(sec.citedNodeIds).not.toContain('node-wo-612');
      expect(sec.citedEdgeIds).not.toContain('REL-02');
      expect(sec.citedEdgeIds).not.toContain('REL-05');
    }
  });

  test('[T3-17] [F05×F15×F19] Switching lenses (balanced -> audit -> safety -> balanced) preserves all user_graph_overrides with <10ms server projection latency', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;
    const renamedLamp = 'Pole #07 Smart Luminaire';

    // Apply 3 orthogonal overrides: rename_node, set_edge_nature, delete_edge
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: `Rename node-lamp-07 to "${renamedLamp}"`,
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: 'node-lamp-07',
      },
    });
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Promote edge REL-06 to confirmed observed fact',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'set_edge_nature',
        targetId: 'REL-06',
      },
    });
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Delete edge REL-03 from graph',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-03',
      },
    });

    const llmBefore = mockLlm.getRequests().length;

    // 1. Switch to 'audit' lens (<10ms)
    const auditSwitch = await srv.api.switchLens(projectId, 'audit');
    expect(auditSwitch.elapsedMs).toBeLessThan(10);
    expect(
      (auditSwitch.workspace.canonicalNodes ?? []).find(
        (n) => n.id === 'node-lamp-07',
      )?.canonicalName,
    ).toBe(renamedLamp);
    expect(
      auditSwitch.workspace.relations.find((r) => r.id === 'REL-06')?.edgeNature,
    ).toBe('observed');

    // 2. Switch to 'safety' lens (<10ms) -> REL-03 (RT-AVOIDS) stays deleted!
    const safetySwitch = await srv.api.switchLens(projectId, 'safety');
    expect(safetySwitch.elapsedMs).toBeLessThan(10);
    expect(
      (safetySwitch.workspace.canonicalNodes ?? []).find(
        (n) => n.id === 'node-lamp-07',
      )?.canonicalName,
    ).toBe(renamedLamp);
    expect(
      safetySwitch.workspace.relations.some((r) => r.id === 'REL-03'),
    ).toBe(false);

    // 3. Switch back to 'balanced' lens (<10ms) -> all 3 overrides remain active
    const balancedSwitch = await srv.api.switchLens(projectId, 'balanced');
    expect(balancedSwitch.elapsedMs).toBeLessThan(10);
    expect(
      (balancedSwitch.workspace.canonicalNodes ?? []).find(
        (n) => n.id === 'node-lamp-07',
      )?.canonicalName,
    ).toBe(renamedLamp);
    expect(
      balancedSwitch.workspace.relations.find((r) => r.id === 'REL-06')?.edgeNature,
    ).toBe('observed');
    expect(
      balancedSwitch.workspace.relations.some((r) => r.id === 'REL-03'),
    ).toBe(false);

    expect(mockLlm.getRequests().length).toBe(llmBefore);
  });

  test('[T3-18] [F12×F13×F19×F20] Custom ontology dimension added in Stage 02 (evolve_ontology) immediately triggers incremental kg-extractor-resolver so new type shows >0 instances in OntologyStage and new nodes in GraphStudioStage', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;

    const initialWs = (await srv.api.getWorkspace(projectId)).workspace;
    const initialNodeCount = (initialWs.canonicalNodes ?? []).length;
    expect(initialNodeCount).toBe(7);

    // Evolve custom ontology dimension in Stage 02 -> chains incremental KG extractor
    const evolveRun = await srv.api.streamSidekick(projectId, {
      stage: 'ontology',
      prompt: 'Add custom entity type "GovernanceGap" in forest color',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'GovernanceGap',
        color: 'forest',
        description: 'Institutional gap between closed work orders and night field darkness',
      },
    });
    expect(evolveRun.httpStatus).toBe(200);
    expect(evolveRun.errorEvent).toBeNull();

    const evolvedWs = (await srv.api.getWorkspace(projectId)).workspace;
    expect(evolvedWs.schemaVersion).toBeGreaterThan(initialWs.schemaVersion);

    const customType = evolvedWs.entityTypes.find((et) =>
      /GovernanceGap/i.test(et.name),
    );
    expect(customType).toBeDefined();
    expect(customType!.origin).toBe('user');

    const mentionsForCustomType = evolvedWs.mentions.filter(
      (m) => m.entityTypeId === customType!.id,
    );
    expect(mentionsForCustomType.length).toBeGreaterThanOrEqual(1);
    expect((evolvedWs.canonicalNodes ?? []).length).toBeGreaterThan(
      initialNodeCount,
    );

    // Verify the new type and its instances in the ontology and the fitted graph.
    await openWorkbench(page, srv.origin);
    await selectStageTab(page, 'ontology');
    const govCard = page.getByTestId(`ontology-entity-type-row-${customType!.id}`);
    await expect(govCard).toBeVisible();
    await expect(govCard).toContainText('GovernanceGap');
    await expect(govCard).toContainText(/[1-9]\d*/);

    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);
    const coords = await assertGraphNodesInViewBox(page);
    expect(coords.length).toBeGreaterThan(initialNodeCount);
  });

  test('[T3-19] [F02×F13×F14×F15] user_graph_overrides survive full server restart() (FIELDNOTES_PGDATA_DIR on disk) and continue blocking resurrection on post-restart extraction', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const projectId = CASE_04_EXPECTED.projectId;
    const lockedLampName = 'Lamp #07 Post-Restart Verified';

    // 1. Persist merge_node, rename_node, and delete_edge overrides on disk PGlite
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Merge node-south-street into node-east-alley',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-south-street',
      },
    });
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: `Rename node-lamp-07 to "${lockedLampName}"`,
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: 'node-lamp-07',
      },
    });
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Delete edge REL-06 weak causal hypothesis',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'delete_edge',
        targetId: 'REL-06',
      },
    });

    // 2. Restart server process on same FIELDNOTES_PGDATA_DIR & FIELDNOTES_MASTER_KEY
    await srv.restart();

    const healthAfterRestart = await srv.api.getHealth();
    expect(healthAfterRestart.ok).toBe(true);
    expect(healthAfterRestart.storageMode).toBe('pglite');
    expect(healthAfterRestart.modelConfigured).toBe(true);

    const wsAfterRestart = (await srv.api.getWorkspace(projectId)).workspace;
    // Idempotent boot check: 0 duplicate seed sources/slices
    expect(wsAfterRestart.sources).toHaveLength(5);
    expect(wsAfterRestart.slices).toHaveLength(11);
    expect(
      (wsAfterRestart.canonicalNodes ?? []).some(
        (n) => n.id === 'node-south-street',
      ),
    ).toBe(false);
    expect(
      (wsAfterRestart.canonicalNodes ?? []).find((n) => n.id === 'node-lamp-07')
        ?.canonicalName,
    ).toBe(lockedLampName);
    expect(wsAfterRestart.relations.some((r) => r.id === 'REL-06')).toBe(false);

    // 3. Post-restart upload + incremental evolution + epistemic audit -> overrides STILL block resurrection
    await srv.api.uploadSource(
      projectId,
      createPdfFixture({ filename: 'Post_Restart_Field_Audit.pdf' }),
      { title: 'Post-Restart Field Audit' },
    );
    await srv.api.streamSidekick(projectId, {
      stage: 'ontology',
      prompt: 'Add custom entity type "PostRestartCheck" in teal color',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'PostRestartCheck',
        color: 'teal',
      },
    });
    await srv.api.streamSidekick(projectId, {
      stage: 'studio',
      prompt: 'Run epistemic audit across all post-restart slices',
      explicitAction: { kind: 'run_epistemic_audit' },
    });

    const finalWs = (await srv.api.getWorkspace(projectId)).workspace;
    expect(
      (finalWs.canonicalNodes ?? []).some((n) => n.id === 'node-south-street'),
    ).toBe(false);
    expect(
      (finalWs.canonicalNodes ?? []).find((n) => n.id === 'node-lamp-07')
        ?.canonicalName,
    ).toBe(lockedLampName);
    expect(finalWs.relations.some((r) => r.id === 'REL-06')).toBe(false);
  });

  test('[T3-20] [F15×F20×F21×F22] Browser UI Sidekick natural-language governance in Stage 03 updates SVG canvas & Graph Evidence Dossier live via SSE state_patch + page_update with 0 approval buttons', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    await srv.api.seedCase04();
    const newAlleyName = 'East Alley Night Threshold';

    await openWorkbench(page, srv.origin);
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    await expect(getGraphNodeGroups(page)).toHaveCount(7);
    await expect(getGraphEdgeGroups(page)).toHaveCount(6);

    // Select 'East Alley Corner' before live rename
    const initialAlleyNode = getGraphNodeByName(page, 'East Alley Corner');
    await expect(initialAlleyNode).toBeVisible();
    await initialAlleyNode.click();
    await expect(getGraphDossier(page)).toContainText('East Alley Corner');

    // 1. Capture live SSE wire response while submitting natural-language rename in AgentRail
    const sseRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
      { timeout: 30_000 },
    );

    await sendSidekickPromptViaUi(
      page,
      `Rename node-east-alley to "${newAlleyName}"`,
      { waitForStreamComplete: true },
    );

    const sseResp = await sseRespPromise;
    expect(sseResp.status()).toBe(200);
    expect(sseResp.headers()['content-type'] ?? '').toContain('text/event-stream');
    const rawSseBody = await sseResp.text();
    expect(rawSseBody).toContain('event: step_plan');
    expect(
      rawSseBody.includes('event: state_patch') ||
        rawSseBody.includes('event: message_final'),
    ).toBe(true);
    expect(rawSseBody).toContain('event: page_update');

    // Verify SVG canvas & Dossier updated live WITHOUT page.reload()
    const renamedNode = getGraphNodeByName(page, newAlleyName);
    await expect(renamedNode).toBeVisible();
    await expect(getGraphNodeByName(page, 'East Alley Corner')).toHaveCount(0);

    await renamedNode.click();
    await expect(getGraphDossier(page)).toContainText(newAlleyName);

    // Verify PageUpdateNotice ("Updated · ...") rendered inside Sidekick dock
    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/Updated\s*·/i);

    // 2. Second live natural-language governance instruction: dismiss hypothesis edge REL-06
    await sendSidekickPromptViaUi(
      page,
      'Delete edge REL-06 weak causal hypothesis link',
      { waitForStreamComplete: true },
    );

    await expect(getGraphEdgeGroups(page)).toHaveCount(5);
    await assertZeroGraphApprovalButtons(page);
  });
});
