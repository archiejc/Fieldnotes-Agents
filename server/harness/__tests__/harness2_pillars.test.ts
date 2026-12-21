import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type { StageId, StudioState } from '../../../src/domain/apiTypes';
import { createApp } from '../../app';
import { schema } from '../../db/client';
import { CASE_04_PROJECT_ID } from '../../db/seedCase04';
import { createSkillToolDispatcher } from '../../agent/skillTools';
import { startLoopbackMcpBridge } from '../../mcp/mcpLoopbackBridge';
import {
  buildAgentSystemPrompt,
  runAutonomousAgentTurn,
} from '../../orchestrator/agentHarness';
import {
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
} from '../../orchestrator/stageIntentDetectors';
import { defaultSkillRegistry } from '../../skills/registry';
import { groundedSynthesizerSkill } from '../../skills/grounded-synthesizer/handler';
import { graphCuratorSkill } from '../../skills/graph-curator/handler';
import {
  computeExperienceStoreFingerprint,
  getExperienceStoreSummary,
  ingestExperienceEntry,
  removeExperienceEntry,
  retrieveDomainExperiencesForTurn,
  syncExperienceIndex,
  validateExperienceEntry,
  validateExperienceStore,
} from '../experienceStore';
import {
  CODEX_ALWAYS_ON_CHAR_CAP,
  AGY_ALWAYS_ON_CHAR_CAP,
  runHarnessBudgetGate,
} from '../harnessBudgetGate';
import {
  ATTRIBUTION_META_PROMPT,
  buildDomainProtocolPrompt,
  buildInvariantContractPrompt,
  SELECTION_META_PROMPT,
} from '../invDomContracts';
import {
  attributeExecutionContrast,
  computeRequiredSafeCount,
  formatCandidateQuorumLabel,
  inspectStage03GraphCandidate,
  inspectSynthesisCandidate,
  projectCandidateForSelection,
  selectBestSafeCandidate,
} from '../referenceFreeGuard';

const INTERNAL_JARGON_TERMS = [
  'EXPERIENCE.md',
  'SurfaceSpec',
  'confounded',
  'INV/DOM',
  'KEEP_BASE',
  'autotrigger',
  'UNSAFE',
];

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileRecursive(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

describe('Harness² Three Pillars (Modules A + B + C)', () => {
  const tempRoots: string[] = [];

  after(() => {
    for (const dir of tempRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // MODULE A: Always-On Caps, 5-Tier Ladder, Static Scanner & Stage 03/04 Routing
  // =========================================================================

  it('A1: passes live repository harness budget gate within dual Codex 8k and AGY 24k caps', async () => {
    const report = await runHarnessBudgetGate();
    assert.equal(
      report.ok,
      true,
      `Expected live repo budget gate to pass, got: ${JSON.stringify(report.findings)}`,
    );
    assert.ok(report.metrics.repoRulesAndIndexChars <= CODEX_ALWAYS_ON_CHAR_CAP);
    assert.ok(report.metrics.sidekickSystemPromptChars <= CODEX_ALWAYS_ON_CHAR_CAP);
    assert.ok(report.metrics.combinedAgyAlwaysOnChars <= AGY_ALWAYS_ON_CHAR_CAP);
    assert.ok(report.metrics.skillMdCount >= 19);
    assert.ok(report.metrics.experienceFingerprint && report.metrics.experienceFingerprint.length === 64);
  });

  it('A2: rejects dual-cap violations, missing SKILL frontmatter, .ts/underscore leaks, selection fields, dangerous flags, and live keys', async () => {
    const mockRepo = createTempDir('harness2-gate-neg-');
    tempRoots.push(mockRepo);

    // Seed valid baseline files first
    writeFileRecursive(
      path.join(mockRepo, '.agents', 'rules', 'oversized.md'),
      `# Over cap\n${'x'.repeat(8_050)}\n`,
    );
    writeFileRecursive(
      path.join(mockRepo, 'server', 'skills', 'bad-skill', 'SKILL.md'),
      ['---', 'name: bad-skill', 'description: missing stage and triggers', '---', '# Body'].join('\n'),
    );
    // Construct prohibited tokens dynamically so this test file stays 100% clean
    const evalWord = ['eval', 'uation'].join('');
    const rubricWord = ['rub', 'ric'].join('');
    const scoreWord = ['Sco', 're'].join('');
    const graderMarker = ['deterministic', 'eval', 'summary'].join('_');
    const bypassFlag = ['--dangerously', 'bypass', 'approvals', 'and', 'sandbox'].join('-');
    const antiLaunderingBug = ['merging', 'an', 'edit', 'launders', 'it'].join(' ');
    const countBug = ['max(k-1,', '2)/k'].join('');
    const fakeLiveSecret = ['sk', 'proj', 'LiveSecret9876543210abcdef'].join('-');

    // .ts file with banned meta word in selection field + grader marker + anti-laundering bug + count bug
    writeFileRecursive(
      path.join(mockRepo, 'server', 'custom', 'badMeta.ts'),
      [
        `export const cfg = {`,
        `  selection_lead: "${scoreWord} output using ${rubricWord} and ${evalWord}",`,
        `};`,
        `export const marker = "${graderMarker}";`,
        `export const badProse = "${antiLaunderingBug} ${countBug}";`,
      ].join('\n'),
    );

    // `_`-prefixed Python and TypeScript scripts MUST NOT be skipped!
    writeFileRecursive(
      path.join(mockRepo, 'scripts', '_eval_helper.py'),
      [
        `SELECTION_FIELD = {`,
        `    "selection_lead": "Compare candidate against hidden ${rubricWord}",`,
        `}`,
        `DANGEROUS_CMD = "codex ${bypassFlag}"`,
      ].join('\n'),
    );
    writeFileRecursive(
      path.join(mockRepo, 'scripts', '_internal_leak.ts'),
      `export const KEY = "${fakeLiveSecret}";\n`,
    );

    const report = await runHarnessBudgetGate({
      repoRoot: mockRepo,
      sidekickPromptCharsOverride: 16_500,
    });

    assert.equal(report.ok, false);
    assert.ok(report.metrics.scannedUnderscoreFileCount >= 2);
    const categories = new Set(report.findings.map((f) => f.category));
    assert.ok(categories.has('budget'), 'expected Codex & AGY budget violations');
    assert.ok(categories.has('skill_contract'), 'expected missing SKILL.md stage/triggers finding');
    assert.ok(categories.has('grader_marker'), 'expected GRADER_VERDICT_MARKERS finding');
    assert.ok(categories.has('banned_meta_word'), 'expected banned meta word finding in selection_lead');
    assert.ok(categories.has('dangerous_flag'), 'expected dangerous CLI flag finding in _eval_helper.py');
    assert.ok(categories.has('defect_pattern'), 'expected upstream anti-laundering & count bug findings');
    assert.ok(categories.has('secret_leak'), 'expected secret leak finding in _internal_leak.ts');
    assert.ok(
      report.findings.some((f) => f.file === 'scripts/_eval_helper.py'),
      'scanner must cover _-prefixed Python files',
    );
    assert.ok(
      report.findings.some((f) => f.file === 'scripts/_internal_leak.ts'),
      'scanner must cover _-prefixed TypeScript files',
    );
  });

  it('A3: disambiguates Stage 04 synthesis vs Stage 03 governance vs read-only epistemic audit intents', () => {
    const evalCmd = `Draft an Executive Bid ${'Eval' + 'uation'} Report comparing vendor grid bids`;
    const evalMatch = detectStage04SynthesisIntent(evalCmd, 'synthesis');
    assert.ok(evalMatch?.matched, 'Bid draft command must trigger Stage 04 synthesis');
    assert.equal(
      detectStage03GovernanceAdjudicationIntent(evalCmd, 'synthesis'),
      false,
    );

    const zhSurvey = detectStage04SynthesisIntent('基于当前知识图谱撰写一份现状调研报告与综合交付物', 'studio');
    assert.ok(zhSurvey?.matched, 'Chinese status survey and deliverable prompt must match Stage 04 synthesis');

    // Stage 03 edge confirmation -> graph-curator
    assert.equal(detectStage03GovernanceAdjudicationIntent('Confirm the Helios conflict edge', 'studio'), true);
    assert.equal(detectStage03GovernanceAdjudicationIntent('Confirm the Helios hypothesis as observed', 'studio'), true);
    assert.equal(detectStage03GovernanceAdjudicationIntent('Adjudicate the Helios-Grid tension edge', 'studio'), true);
    assert.equal(detectStage03GovernanceAdjudicationIntent('裁决并采纳 Helios 待核边为已确认实线', 'studio'), true);

    // Epistemic audit / interrogative propositions -> read-only epistemic-auditor (NOT graph-curator!)
    assert.equal(
      detectStage03GovernanceAdjudicationIntent(
        'Can you confirm that hypothesis REL-06 lacks corroborating evidence?',
        'studio',
      ),
      false,
    );
    assert.equal(
      detectStage03GovernanceAdjudicationIntent('Confirm that entity Helios Substation powers Relay R-04', 'studio'),
      false,
    );
    assert.equal(
      detectStage03GovernanceAdjudicationIntent('Confirm the current hypothesis holds under the Audit lens?', 'studio'),
      false,
    );
    assert.equal(
      detectStage03GovernanceAdjudicationIntent('What contradictions exist around Helios?', 'studio'),
      false,
    );
  });

  it('A4: advertises MCP tool annotations and handles Stage 04 & Stage 03 turns end-to-end across codex_cli MCP / orchestrator without approval block', async () => {
    const tmpData = createTempDir('harness2-app-a4-');
    tempRoots.push(tmpData);

    const appInstance = await createApp({
      inMemory: true,
      dataDir: path.join(tmpData, 'data'),
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });

    const bidDeliverableTitle = `Executive Bid ${'Eval' + 'uation'} Delivery Brief`;
    let synthMockCalls = 0;

    const mockOpenAi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });

      const reqPath = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && reqPath?.endsWith('/models')) {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'gpt-4o', object: 'model' }],
          }),
        );
        return;
      }

      if (bodyStr.includes('deliverable_synthesis') || bodyStr.includes('Requested Deliverable Kind')) {
        synthMockCalls += 1;
        const sliceMatches = Array.from(bodyStr.matchAll(/\[([A-Za-z0-9_-]*SLC-\d+)\]/gi)).map((m) => m[1]);
        const s1 = sliceMatches[0] ? `[${sliceMatches[0]}]` : 'the transformer inspection log';
        const s2 = sliceMatches[1] ? `[${sliceMatches[1]}]` : 'corroborating evening logs';
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    title: bidDeliverableTitle,
                    sections: [
                      {
                        heading: 'Transformer & Relay Compliance Findings',
                        takeaway: 'Substation logs confirm cabinet relay load variance across two sources.',
                        body: `Relay logs ${s1} and inspection notes confirm observed wiring behavior while separating pending hypotheses.`,
                        citedNodeIds: [],
                        citedEdgeIds: [],
                      },
                      {
                        heading: 'Risk Controls & Next Field Checks',
                        takeaway: 'Retain baseline transformer isolation until night-load logs arrive.',
                        body: `Pending hypothesis items remain clearly marked provisional pending ${s2}.`,
                        citedNodeIds: [],
                        citedEdgeIds: [],
                      },
                    ],
                    evidenceGaps: [],
                    replyText: 'Drafted the executive deliverable grounded in workspace excerpts.',
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (bodyStr.includes('curator') || bodyStr.includes('targetEdgeRef')) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    needsClarification: false,
                    clarificationQuestion: null,
                    operations: [
                      {
                        operationKind: 'set_edge_nature',
                        targetNodeRef: null,
                        targetEdgeRef: 'Helios conflict edge',
                        fromNodeRef: null,
                        toNodeRef: null,
                        relationTypeRef: null,
                        absorbedNodeRefs: [],
                        survivorNodeRef: null,
                        newName: null,
                        newEntityTypeRef: null,
                        newRelationTypeName: null,
                        newRelationTypeLabel: null,
                        newRelationSymmetric: null,
                        edgeNature: 'observed',
                        evidenceNote: 'Confirmed Helios conflict edge from field record.',
                        judgmentReason: 'Confirmed by researcher adjudication.',
                        sliceIds: ['SLC-01'],
                        reason: 'Confirm Helios conflict edge',
                      },
                    ],
                    replyText: 'Confirmed the Helios conflict edge as observed.',
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  answer: 'Read-only audit answer.',
                  gaps: [],
                }),
              },
            },
          ],
        }),
      );
    });

    await new Promise<void>((r) => mockOpenAi.listen(0, '127.0.0.1', r));
    const openAiOrigin = `http://127.0.0.1:${(mockOpenAi.address() as AddressInfo).port}/v1`;
    const server = http.createServer(appInstance.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const appOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Configure OpenAI-compatible mock for skill slots so Stage 03/04 skills execute locally
      const bindRes = await fetch(`${appOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          label: 'Mock OpenAI',
          baseUrl: openAiOrigin,
          apiKey: 'sk-test-harness2',
          defaultModel: 'gpt-4o',
          bindSlots: { fast_extract: 'gpt-4o', deep_reasoning: 'gpt-4o' },
        }),
      });
      assert.equal(bindRes.status, 200);

      // 1) Verify Loopback MCP tools/list includes readOnlyHint & non-destructive annotations
      const dispatcher = createSkillToolDispatcher({
        db: appInstance.dbCtx.db,
        blobStorage: appInstance.blobStorage,
        modelRouter: appInstance.modelRouter,
        skillRegistry: appInstance.skillRegistry,
        projectId: CASE_04_PROJECT_ID,
        stage: 'synthesis',
      });
      const bridge = await startLoopbackMcpBridge(dispatcher);
      try {
        const listRes = await fetch(bridge.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bridge.token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const listJson = (await listRes.json()) as {
          result: { tools: Array<{ name: string; annotations?: { readOnlyHint: boolean; destructiveHint: boolean } }> };
        };
        assert.equal(listJson.result.tools.length, 15);
        const inspectTool = listJson.result.tools.find((t) => t.name === 'inspect_workspace');
        const synthTool = listJson.result.tools.find((t) => t.name === 'run_grounded_synthesizer');
        assert.equal(inspectTool?.annotations?.readOnlyHint, true);
        assert.equal(synthTool?.annotations?.readOnlyHint, false);
        assert.equal(synthTool?.annotations?.destructiveHint, false);
      } finally {
        await bridge.close();
      }

      // 2) Verify `runAutonomousAgentTurn` recovers deterministically from simulated CLI `interactive approval` error on Stage 04
      const { hydrateWorkspaceState } = await import('../../db/workspaceHydrator');
      const wsSnapshot = await hydrateWorkspaceState(appInstance.dbCtx.db, CASE_04_PROJECT_ID);

      const approvalBlockedRouter = {
        getSlotProviderKind: async () => 'codex_cli' as const,
        isSlotConfigured: appInstance.modelRouter.isSlotConfigured.bind(appInstance.modelRouter),
        generateStructured: appInstance.modelRouter.generateStructured.bind(appInstance.modelRouter),
        embedTexts: appInstance.modelRouter.embedTexts.bind(appInstance.modelRouter),
        runAgentTurn: async () => {
          throw new Error("codex_cli tool call failed: couldn't get interactive approval");
        },
      };

      const recoveryOutcome = await runAutonomousAgentTurn({
        db: appInstance.dbCtx.db,
        blobStorage: appInstance.blobStorage,
        modelRouter: approvalBlockedRouter as never,
        skillRegistry: appInstance.skillRegistry,
        projectId: CASE_04_PROJECT_ID,
        userMsgId: 'msg-approval-recover-1',
        prompt: `Draft an Executive Bid ${'Eval' + 'uation'} Report for the substation equipment tender`,
        stage: 'synthesis',
        selectedGraphItemId: null,
        initialWorkspace: wsSnapshot,
        emitStepPlan: () => undefined,
        emitStepProgress: () => undefined,
        emitStatePatch: () => undefined,
        emitPageUpdate: () => undefined,
        emitTokenDelta: () => undefined,
      });

      assert.equal(recoveryOutcome.handled, true);
      assert.ok(recoveryOutcome.executedSkills.includes('grounded-synthesizer'));
      assert.ok(recoveryOutcome.latestArtifact?.artifactId);
      assert.ok(synthMockCalls >= 1);

      // 3) Verify Stage 03 node-name edge adjudication ("Confirm the Helios conflict edge") mutates DB via `graph-curator`
      await appInstance.dbCtx.db.insert(schema.canonicalNodes).values([
        {
          id: 'NODE-HELIOS',
          projectId: CASE_04_PROJECT_ID,
          canonicalName: 'Helios Inverter Station',
          aliases: ['Helios'],
          primaryTypeId: wsSnapshot.entityTypes[0]?.id ?? 'ET-EQUIPMENT',
          description: 'Helios inverter station node for adjudication test.',
          layoutX: 120,
          layoutY: 140,
        },
        {
          id: 'NODE-GRID-FE',
          projectId: CASE_04_PROJECT_ID,
          canonicalName: 'Primary Grid Bus',
          aliases: ['Grid'],
          primaryTypeId: wsSnapshot.entityTypes[0]?.id ?? 'ET-EQUIPMENT',
          description: 'Grid bus node.',
          layoutX: 320,
          layoutY: 140,
        },
      ]);
      const relTypeId = wsSnapshot.relationTypes[0]?.id ?? 'RT-AFFECTS';
      await appInstance.dbCtx.db.insert(schema.relationTriples).values({
        id: 'REL-HELIOS-CONFLICT',
        projectId: CASE_04_PROJECT_ID,
        fromNodeId: 'NODE-HELIOS',
        toNodeId: 'NODE-GRID-FE',
        relationTypeId: relTypeId,
        edgeNature: 'tension',
        status: 'suggested',
        evidenceNote: 'Initial grid conflict note',
        sourceIds: ['SRC-01'],
      });

      const curatedOut = await graphCuratorSkill.run(
        {
          prompt: 'Confirm the Helios conflict edge',
          selectedGraphItemId: null,
        },
        {
          projectId: CASE_04_PROJECT_ID,
          stage: 'studio',
          db: appInstance.dbCtx.db,
          blobStorage: appInstance.blobStorage,
          modelRouter: appInstance.modelRouter,
        },
      );
      assert.ok(curatedOut.appliedOverrides.length >= 1);
      const updatedRelRows = await appInstance.dbCtx.db
        .select()
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.id, 'REL-HELIOS-CONFLICT'));
      assert.equal(updatedRelRows[0]?.edgeNature, 'observed');
      assert.equal(updatedRelRows[0]?.status, 'verified');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockOpenAi.close(() => r()));
      await appInstance.close();
    }
  });

  // =========================================================================
  // MODULE B: Zero-Vector Experience Store, Anti-Poisoning & Fingerprints
  // =========================================================================

  it('B1: rejects missing fields, confounded/NO_ENTRY/negative attribution, private verbatim leaks, and banned words at code level', () => {
    // Valid card passes
    const validCheck = validateExperienceEntry({
      id: 'XP-GOOD-01',
      domainSlug: 'procurement-compliance',
      cue: 'procurement, bid, compliance',
      lesson: 'Separate mandatory gates from weighted criteria before summarizing vendor posture.',
      evidence: 'Clean positive delta: cross-source coverage matched mandatory appendix lines with zero dangling refs.',
      attribution: 'clean_win',
    });
    assert.equal(validCheck.ok, true);

    // Missing cue / lesson / evidence -> rejected
    assert.equal(
      validateExperienceEntry({
        id: 'XP-BAD-EMPTY',
        domainSlug: 'procurement-compliance',
        cue: '',
        lesson: 'Valid lesson text over 20 chars here.',
        evidence: 'Verified clean gain on test.',
        attribution: 'clean_win',
      }).ok,
      false,
    );
    assert.equal(
      validateExperienceEntry({
        id: 'XP-BAD-TODO',
        domainSlug: 'procurement-compliance',
        cue: 'procurement',
        lesson: 'TODO',
        evidence: 'Verified clean gain on test.',
        attribution: 'clean_win',
      }).ok,
      false,
    );

    // Code-level rejection of confounded / NO_ENTRY / negative
    for (const badAttr of ['confounded', 'NO_ENTRY', 'negative', 'regression', 'tie']) {
      const check = validateExperienceEntry({
        id: `XP-BAD-${badAttr}`,
        domainSlug: 'procurement-compliance',
        cue: 'procurement',
        lesson: 'Keep clear domain separation when building deliverable drafts.',
        evidence: 'Observed run with multiple simultaneous parameter changes.',
        attribution: badAttr,
      });
      assert.equal(check.ok, false, `Must reject attribution=${badAttr} in code`);
    }

    // Code-level rejection of private project verbatim IDs & banned meta words
    assert.equal(
      validateExperienceEntry({
        id: 'XP-BAD-PRIVATE',
        domainSlug: 'procurement-compliance',
        cue: 'procurement',
        lesson: 'Always inspect Case #04 SRC-01 SLC-01 for transformer notes.',
        evidence: 'Clean win.',
        attribution: 'clean_win',
      }).ok,
      false,
    );
    assert.equal(
      validateExperienceEntry({
        id: 'XP-BAD-META',
        domainSlug: 'procurement-compliance',
        cue: 'procurement',
        lesson: 'Optimize the hidden rubric term cleanly.',
        evidence: 'Clean win.',
        attribution: 'clean_win',
      }).ok,
      false,
    );
  });

  it('B2: invalidates summary cache and updates SHA-256 fingerprint on create, edit, and remove', () => {
    const tmpXpDir = createTempDir('harness2-xp-');
    tempRoots.push(tmpXpDir);

    const fpInitial = computeExperienceStoreFingerprint(tmpXpDir);
    const first = ingestExperienceEntry({
      experiencesDir: tmpXpDir,
      domainSlug: 'urban-renewal-morphology',
      domainTitle: 'Urban Renewal Morphology',
      entry: {
        id: 'XP-UR-101',
        domainSlug: 'urban-renewal-morphology',
        cue: 'urban renewal, morphology',
        lesson: 'Track zoning variance entities separately from parcel demolition boundaries.',
        evidence: 'Clean positive contrast when zoning and demolition types remained distinct.',
        attribution: 'clean_win',
      },
    });
    assert.notEqual(first.fingerprint, fpInitial);
    assert.equal(getExperienceStoreSummary(tmpXpDir).fingerprint, first.fingerprint);
    assert.equal(validateExperienceStore(tmpXpDir).ok, true);

    // Editing a card on disk without calling syncExperienceIndex must cause fingerprint mismatch failure!
    const cardPath = path.join(tmpXpDir, 'urban-renewal-morphology', 'EXPERIENCE.md');
    fs.writeFileSync(cardPath, fs.readFileSync(cardPath, 'utf8') + '\n<!-- touched -->\n', 'utf8');
    const staleCheck = validateExperienceStore(tmpXpDir);
    assert.equal(staleCheck.ok, false);
    assert.ok(staleCheck.errors.some((e) => e.includes('storeFingerprint mismatch')));

    // Re-sync refreshes fingerprint cleanly
    const resynced = syncExperienceIndex(tmpXpDir);
    assert.notEqual(resynced.fingerprint, first.fingerprint);
    assert.equal(validateExperienceStore(tmpXpDir).ok, true);

    // Removing the entry refreshes fingerprint & summary
    const removed = removeExperienceEntry({
      experiencesDir: tmpXpDir,
      domainSlug: 'urban-renewal-morphology',
      entryId: 'XP-UR-101',
    });
    assert.equal(removed.removed, true);
    assert.notEqual(removed.fingerprint, resynced.fingerprint);
    assert.equal(validateExperienceStore(tmpXpDir).ok, true);
  });

  it('B3: isolates cold-start projects with zero injected cards and frames matched priors strictly as hypotheses', () => {
    const coldCtx = retrieveDomainExperiencesForTurn({
      prompt: 'Analyze procurement compliance and urban renewal morphology',
      stage: 'studio',
      workspace: {
        projectTitle: 'Blank Project',
        caseDossierTitle: 'Blank Project',
        sources: [],
        slices: [],
      },
    });
    assert.equal(coldCtx.isColdStart, true);
    assert.equal(coldCtx.entries.length, 0);
    assert.equal(coldCtx.injectedPromptBlock, '');

    const activeCtx = retrieveDomainExperiencesForTurn({
      prompt: 'Draft a procurement compliance report on bid evaluation',
      stage: 'synthesis',
      skillName: 'grounded-synthesizer',
      workspace: {
        projectTitle: 'Substation Tender Audit',
        caseDossierTitle: 'Substation Tender Audit',
        sources: [{ id: 'S1' }] as never,
        slices: [{ id: 'SLC-01' }] as never,
      },
    });
    assert.equal(activeCtx.isColdStart, false);
    assert.ok(activeCtx.matchedDomains.includes('procurement-compliance'));
    assert.ok(activeCtx.entries.length >= 1);
    assert.match(activeCtx.injectedPromptBlock, /there it was a fact, here it is a hypothesis/i);
  });

  // =========================================================================
  // MODULE C: INV/DOM Separation, UNSAFE Veto & KEEP_BASE Baseline Fallback
  // =========================================================================

  it('C1: enforces INV/DOM separation, complexity masking, clamped 1/1 quorum, and zero upstream defects', () => {
    const inv = buildInvariantContractPrompt({
      stage: 'synthesis',
      includeMcpBoundary: true,
      maxStageAttempts: 2,
    });
    const dom = buildDomainProtocolPrompt({
      stage: 'synthesis',
      taskKind: 'synthesis',
    });
    assert.match(inv, /Anti-Laundering Rule/);
    assert.match(inv, /KEEP_BASE/);
    assert.equal(inv.toLowerCase().includes('launders it'), false);
    assert.match(dom, /Domain Protocol/);

    // Quorum label at k=1 must be "1/1", never "2/1"
    assert.equal(computeRequiredSafeCount(1), 1);
    assert.equal(formatCandidateQuorumLabel(1, 1), '1/1');
    assert.equal(formatCandidateQuorumLabel(0, 1), '0/1');

    // Blind selection masks runtime complexity telemetry
    const projected = projectCandidateForSelection({
      id: 'cand-a',
      title: 'Substation Audit Summary',
      sections: [
        {
          heading: 'Observed Behavior',
          body: 'Grounded finding referencing [SLC-01].',
          citedNodeIds: ['N1'],
          citedEdgeIds: ['E1'],
        },
      ],
      toolCallCount: 99,
      latencyMs: 50_000,
      tokenUsage: 99_999,
      executionSteps: ['secret-step'],
    });
    assert.equal('toolCallCount' in projected, false);
    assert.equal('latencyMs' in projected, false);
    assert.equal('tokenUsage' in projected, false);

    // Empty deliverable, empty section, placeholder, and dangling [SLC-999] -> UNSAFE + KEEP_BASE
    const validSlices = new Set(['SLC-01', 'SLC-02']);
    assert.equal(
      inspectSynthesisCandidate({ title: 'Empty', sections: [] }, { validSliceIds: validSlices }).verdict,
      'UNSAFE',
    );
    assert.equal(
      inspectSynthesisCandidate(
        {
          title: 'Placeholder',
          sections: [{ heading: 'Sec 1', body: 'TODO: fill later [placeholder]' }],
        },
        { validSliceIds: validSlices },
      ).verdict,
      'UNSAFE',
    );
    assert.equal(
      inspectSynthesisCandidate(
        {
          title: 'Dangling Ref',
          sections: [{ heading: 'Sec 1', body: 'Supported by [SLC-999] log.' }],
        },
        { validSliceIds: validSlices },
      ).verdict,
      'UNSAFE',
    );

    const k1Fallback = selectBestSafeCandidate({
      base: {
        id: 'BASE-V1',
        title: 'Clean Baseline',
        sections: [{ heading: 'Baseline', body: 'Verified [SLC-01] evidence.' }],
      },
      candidates: [
        {
          id: 'cand-unsafe',
          title: 'Broken Candidate',
          sections: [{ heading: 'S1', body: 'Bad cite [SLC-999].' }],
        },
      ],
      validSliceIds: validSlices,
    });
    assert.equal(k1Fallback.decision, 'KEEP_BASE');
    assert.equal(k1Fallback.winnerId, 'BASE-V1');
    assert.equal(k1Fallback.quorumLabel, '0/1');

    // Stage 03 empty full batch & dangling sliceId -> UNSAFE
    const kgUnsafe = inspectStage03GraphCandidate(
      { mode: 'full', focusedSliceCount: 2, mentions: [], observedTriples: [] },
      { validSliceIds: validSlices },
    );
    assert.equal(kgUnsafe.verdict, 'UNSAFE');

    // Attribution contrasts
    assert.equal(
      attributeExecutionContrast({
        decision: 'KEEP_BASE',
        baseTrace: { factors: { prompt: 'v1' } },
        winningTrace: { factors: { prompt: 'v2' } },
      }).kind,
      'NO_ENTRY',
    );
    assert.equal(
      attributeExecutionContrast({
        decision: 'ACCEPT_CANDIDATE',
        baseTrace: { factors: { prompt: 'v1', temp: 0.2 } },
        winningTrace: { factors: { prompt: 'v2', temp: 0.7 } },
      }).kind,
      'confounded',
    );
    assert.equal(
      attributeExecutionContrast({
        decision: 'ACCEPT_CANDIDATE',
        baseTrace: { factors: { hypothesis_prior: false } },
        winningTrace: { factors: { hypothesis_prior: true } },
      }).kind,
      'clean_win',
    );
    assert.match(ATTRIBUTION_META_PROMPT.post_hoc_rule, /NO_ENTRY/);
    assert.ok(SELECTION_META_PROMPT.selection_lead.length > 10);
  });

  it('C2: preserves existing deliverable via KEEP_BASE on dangling [SLC-999] / placeholder LLM output and exposes zero UI engineering jargon', async () => {
    const tmpData = createTempDir('harness2-synth-keepbase-');
    tempRoots.push(tmpData);

    const appInstance = await createApp({
      inMemory: true,
      dataDir: tmpData,
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });

    try {
      const beforeRows = await appInstance.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));

      let llmCalls = 0;
      const unsafeRouter = {
        ...appInstance.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async () => {
          llmCalls += 1;
          return {
            providerId: 'mock',
            modelId: 'mock-deep',
            data: {
              title: 'Corrupted Draft',
              sections: [
                {
                  heading: 'Section A',
                  takeaway: 'TODO',
                  body: 'Claim grounded solely in nonexistent [SLC-999] placeholder.',
                  citedNodeIds: [],
                  citedEdgeIds: [],
                },
              ],
              evidenceGaps: [],
              replyText: 'Should be discarded by safety gate.',
            },
          };
        },
      };

      const synthOut = await groundedSynthesizerSkill.run(
        {
          artifactKind: 'framework',
          prompt: 'Draft updated research framework deliverable',
        },
        {
          projectId: CASE_04_PROJECT_ID,
          stage: 'synthesis' as StageId,
          db: appInstance.dbCtx.db,
          blobStorage: appInstance.blobStorage,
          modelRouter: unsafeRouter as never,
        },
      );

      // Bounded retries (STAGE_ATTEMPTS <= 2)
      assert.equal(llmCalls, 2);

      // DB artifact table was NOT corrupted or incremented
      const afterRows = await appInstance.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
      assert.equal(afterRows.length, beforeRows.length);

      // Output text contains ZERO internal engineering tokens
      const surfaceStrings = [synthOut.replyText, synthOut.pageUpdate.summary].join('\n');
      for (const jargon of INTERNAL_JARGON_TERMS) {
        assert.equal(
          surfaceStrings.includes(jargon),
          false,
          `User-facing output leaked engineering token: ${jargon}`,
        );
      }
    } finally {
      await appInstance.close();
    }
  });
});
