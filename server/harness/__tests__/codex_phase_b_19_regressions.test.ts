import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { eq } from 'drizzle-orm';
import type { StageId } from '../../../src/domain/apiTypes';
import {
  buildSectionRefinementPrompt,
  extractSliceCitationIds,
  resolveExcerptCitations,
} from '../../../src/domain/reportHelpers';
import { createApp } from '../../app';
import { createDatabase, schema } from '../../db/client';
import { CASE_04_PROJECT_ID, seedCase04 } from '../../db/seedCase04';
import { createBlankProject, hydrateWorkspaceState } from '../../db/workspaceHydrator';
import { createSkillToolDispatcher } from '../../agent/skillTools';
import { startLoopbackMcpBridge } from '../../mcp/mcpLoopbackBridge';
import {
  buildAgentSystemPrompt,
  runAutonomousAgentTurn,
} from '../../orchestrator/agentHarness';
import { createSidekickOrchestrator } from '../../orchestrator/sidekickOrchestrator';
import {
  classifyTurnWritePolicy,
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
} from '../../orchestrator/stageIntentDetectors';
import {
  CodexCliProviderAdapter,
  isControlledLocalFieldnotesMcpOnly,
} from '../../providers/codexCliProvider';
import { createModelRouter, type ManageableModelRouter } from '../../providers/modelRouter';
import { LocalFsBlobStorage } from '../../storage/blobStorage';
import { defaultSkillRegistry } from '../../skills/registry';
import { graphCuratorSkill } from '../../skills/graph-curator/handler';
import { groundedSynthesizerSkill } from '../../skills/grounded-synthesizer/handler';
import { kgExtractorResolverSkill } from '../../skills/kg-extractor-resolver/handler';
import {
  clearExperienceSummaryCache,
  evaluateContrastiveEvidencePolarity,
  getExperienceStoreSummary,
  ingestExperienceEntry,
  removeExperienceEntry,
  retrieveDomainExperiencesForTurn,
  syncExperienceIndex,
  validateDomainSlugStrict,
  validateExperienceEntry,
  validateExperienceStore,
} from '../experienceStore';
import {
  CODEX_ALWAYS_ON_CHAR_CAP,
  CODEX_REPO_TARGET_CHAR_CAP,
  parseSkillFrontmatterFields,
  runHarnessBudgetGate,
} from '../harnessBudgetGate';
import {
  inspectStage03GraphCandidate,
  inspectSynthesisCandidate,
  selectBestSafeCandidate,
} from '../referenceFreeGuard';
import { createStreamingSurfaceSanitizer, sanitizeResearcherSurfaceText } from '../surfaceSanitizer';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileRecursive(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeFakeSecretCanary(suffix = '9988776655443322aabbcc'): string {
  return ['sk', 'live', suffix].join('-');
}

function makeFakeGoogleCanary(): string {
  return `${['AI', 'za'].join('')}SySimulatedCanaryKey123456789012345678`;
}

async function callMcpJsonRpc(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params,
    }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

describe('Codex Phase-B 19 Finding Regressions (#1..#19)', () => {
  const tempRoots: string[] = [];

  after(() => {
    for (const dir of tempRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#1 [P0-1]: blocks negated/read-only turns across dispatcher & MCP tools/call, defaults auditor readOnly=true, and marks destructiveHint=true', async () => {
    const tmpDir = createTempDir('p0-1-ro-guard-');
    tempRoots.push(tmpDir);

    const policy = classifyTurnWritePolicy('Do not confirm the Helios edge yet', 'studio', false);
    assert.equal(policy.readOnly, true);

    const app = await createApp({
      inMemory: true,
      dataDir: tmpDir,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });

    try {
      const mockRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-audit',
          data: {
            inferredTriples: [],
            isolatedClaimNodeIds: [],
            brokenChainNotes: [],
            evidenceGaps: [],
            replyText: 'Read-only audit summary.',
          },
        }),
      } as unknown as ManageableModelRouter;

      const roDispatcher = createSkillToolDispatcher({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: mockRouter,
        skillRegistry: defaultSkillRegistry,
        projectId: CASE_04_PROJECT_ID,
        stage: 'studio',
        readOnlyTurn: true,
        readOnlyReason: policy.reason,
      });

      const directBlock = await roDispatcher.executeTool('run_graph_curator', {
        instruction: 'Confirm REL-06 as observed',
      });
      assert.equal(directBlock.ok, false);
      assert.equal(directBlock.result.blockedReadOnlyTurn, true);

      const bridge = await startLoopbackMcpBridge(roDispatcher);
      try {
        const listRes = await callMcpJsonRpc(bridge.url, bridge.token, 'tools/list');
        assert.equal(listRes.status, 200);
        const tools = (listRes.body.result as { tools: Array<Record<string, unknown>> }).tools;
        const auditorTool = tools.find((t) => t.name === 'run_epistemic_auditor');
        assert.ok(auditorTool);
        assert.equal((auditorTool.annotations as { readOnlyHint: boolean }).readOnlyHint, true);

        const mcpCallBlock = await callMcpJsonRpc(bridge.url, bridge.token, 'tools/call', {
          name: 'run_graph_curator',
          arguments: { instruction: 'Confirm REL-06 as observed' },
        });
        assert.equal(mcpCallBlock.status, 200);
        assert.equal((mcpCallBlock.body.result as { isError: boolean }).isError, true);

        const overrides = await app.dbCtx.db
          .select()
          .from(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        assert.equal(overrides.length, 0);
      } finally {
        await bridge.close();
      }

      const rwDispatcher = createSkillToolDispatcher({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: mockRouter,
        skillRegistry: defaultSkillRegistry,
        projectId: CASE_04_PROJECT_ID,
        stage: 'studio',
        readOnlyTurn: false,
      });
      const rwBridge = await startLoopbackMcpBridge(rwDispatcher);
      try {
        const listRes = await callMcpJsonRpc(rwBridge.url, rwBridge.token, 'tools/list');
        const tools = (listRes.body.result as { tools: Array<Record<string, unknown>> }).tools;
        const curatorTool = tools.find((t) => t.name === 'run_graph_curator');
        assert.ok(curatorTool);
        assert.equal((curatorTool.annotations as { destructiveHint: boolean }).destructiveHint, true);
      } finally {
        await rwBridge.close();
      }

      const auditCall = await rwDispatcher.executeTool('run_epistemic_auditor', {});
      assert.equal(auditCall.ok, true);
      assert.equal(auditCall.result.readOnly, true);
      assert.equal(auditCall.result.mutated, false);
      assert.equal(rwDispatcher.state.executedTools[0]?.mutatesWorkspace, false);
    } finally {
      await app.close();
    }
  });

  it('#2 [P0-2]: experienceStore rejects path traversal, slug collisions & symlink escapes, and deletes only EXPERIENCE.md', () => {
    const baseRoot = createTempDir('p0-2-xp-bounds-');
    tempRoots.push(baseRoot);
    const experiencesDir = path.join(baseRoot, 'experiences');
    const rulesDir = path.join(baseRoot, 'rules');
    fs.mkdirSync(experiencesDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'rule.md'), '# Rule\nConcise rule.\n');

    const canaryOutside = path.join(baseRoot, 'outside', 'EXPERIENCE.md');
    writeFileRecursive(canaryOutside, 'keep me intact');

    assert.equal(validateDomainSlugStrict('../outside').ok, false);
    assert.equal(validateDomainSlugStrict('BadSlug').ok, false);

    const badIngest = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: '../outside',
      entry: {
        id: 'exp-bad',
        domainSlug: '../outside',
        cue: 'traversal attempt',
        lesson: 'Must be rejected before path construction.',
        evidence: 'Baseline allows traversal vs rejected slug leaves outside file intact.',
        attribution: 'clean_win',
      },
    });
    assert.equal(badIngest.ok, false);
    assert.equal(fs.readFileSync(canaryOutside, 'utf8'), 'keep me intact');

    assert.throws(
      () =>
        removeExperienceEntry({
          experiencesDir,
          domainSlug: '../outside',
          entryId: 'exp-bad',
        }),
      /Unsafe domainSlug|disallowed/i,
    );
    assert.equal(fs.readFileSync(canaryOutside, 'utf8'), 'keep me intact');

    const goodIngest = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: 'alpha-beta',
      domainTitle: 'Alpha Beta Domain',
      entry: {
        id: 'exp-alpha-1',
        domainSlug: 'alpha-beta',
        cue: 'relay contactor bounce, thermal lag',
        lesson: 'Check contact wear logs before assuming permanent open circuit.',
        evidence: 'Baseline single-source guess failed vs cross-log verification isolated transient trips.',
        attribution: 'clean_win',
        changedFactors: ['added_relay_log_check'],
      },
    });
    assert.equal(goodIngest.ok, true, `Unexpected errors: ${goodIngest.errors.join('; ')}`);

    const collision = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: 'alphabeta',
      entry: {
        id: 'exp-alpha-2',
        domainSlug: 'alphabeta',
        cue: 'thermal runaway',
        lesson: 'Check normalization collision.',
        evidence: 'Baseline permits alias overwrite vs collision guard preserved existing card.',
        attribution: 'clean_win',
      },
    });
    assert.equal(collision.ok, false);

    const removed = removeExperienceEntry({
      experiencesDir,
      domainSlug: 'alpha-beta',
      entryId: 'exp-alpha-1',
    });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(path.join(experiencesDir, 'alpha-beta', 'EXPERIENCE.md')), false);
    assert.equal(fs.existsSync(path.join(experiencesDir, 'alpha-beta')), true);
    assert.equal(validateExperienceStore(experiencesDir).ok, true);

    const symDir = path.join(experiencesDir, 'sym-escape');
    fs.mkdirSync(symDir, { recursive: true });
    fs.symlinkSync(canaryOutside, path.join(symDir, 'EXPERIENCE.md'));
    const symStore = validateExperienceStore(experiencesDir);
    assert.equal(symStore.ok, false);
  });

  it('#3 [P0-3]: harnessBudgetGate redacts secret tokens in diagnostics and omits raw secrets from stdout/stderr', async () => {
    const tmpRepo = createTempDir('p0-3-redact-');
    tempRoots.push(tmpRepo);

    const fakeOpenAiSecret = makeFakeSecretCanary('canarylivesecret8877665544');
    const fakeGoogleSecret = makeFakeGoogleCanary();
    const metaWord = ['sco', 're'].join('');

    writeFileRecursive(
      path.join(tmpRepo, '.agents', 'rules', 'base.md'),
      '# Rules\nStay grounded.\n',
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill\nstage: studio\ntriggers:\n  - audit graph\n---\nBody.\n',
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'harness', 'leakCheckTarget.ts'),
      `const meta = { selection_lead: "prefer ${metaWord} winner", k: "${fakeOpenAiSecret}", g: "${fakeGoogleSecret}" };\nexport default meta;\n`,
    );

    const gateReport = await runHarnessBudgetGate({
      repoRoot: tmpRepo,
      requireExperienceStore: false,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(gateReport.ok, false);
    assert.ok(gateReport.findings.some((f) => f.category === 'banned_meta_word'));
    for (const f of gateReport.findings) {
      assert.equal(f.message.includes(fakeOpenAiSecret), false);
      assert.equal(f.message.includes(fakeGoogleSecret), false);
    }

    const cliRun = spawnSync(
      'npx',
      ['tsx', path.resolve('scripts/check-harness-budget.ts')],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HARNESS_BUDGET_REPO_ROOT: tmpRepo,
        },
        encoding: 'utf8',
      },
    );
    assert.notEqual(cliRun.status, 0);
    assert.equal(cliRun.stdout.includes(fakeOpenAiSecret), false);
    assert.equal(cliRun.stderr.includes(fakeOpenAiSecret), false);
    assert.equal(cliRun.stdout.includes(fakeGoogleSecret), false);
    assert.equal(cliRun.stderr.includes(fakeGoogleSecret), false);
    assert.ok(cliRun.stderr.includes('[REDACTED]'));
  });

  it('#4 [P1-4]: codexCliProvider restricts non-interactive flags to local fieldnotes MCP and never replays post-execution', async () => {
    const controlledMcpServer = {
      name: 'fieldnotes',
      command: process.execPath,
      args: ['mcp-stdio.mjs'],
      env: {
        FIELDNOTES_MCP_URL: 'http://127.0.0.1:43123/mcp',
        FIELDNOTES_MCP_TOKEN: 'tok-local',
      },
    };
    const thirdPartyMcpServer = {
      name: 'third-party-mcp',
      command: process.execPath,
      args: ['other-mcp.mjs'],
      env: {
        FIELDNOTES_MCP_URL: 'http://127.0.0.1:43123/mcp',
        FIELDNOTES_MCP_TOKEN: 'tok-local',
      },
    };
    const remoteMcpServer = {
      name: 'fieldnotes',
      command: process.execPath,
      args: ['mcp-stdio.mjs'],
      env: {
        FIELDNOTES_MCP_URL: 'https://remote.example.com/mcp',
        FIELDNOTES_MCP_TOKEN: 'tok-remote',
      },
    };

    assert.equal(isControlledLocalFieldnotesMcpOnly([controlledMcpServer]), true);
    assert.equal(isControlledLocalFieldnotesMcpOnly([thirdPartyMcpServer]), false);
    assert.equal(isControlledLocalFieldnotesMcpOnly([remoteMcpServer]), false);

    const shimRoot = createTempDir('p1-4-codex-shim-');
    tempRoots.push(shimRoot);
    const argsLogPath = path.join(shimRoot, 'invocations.jsonl');
    const modeFilePath = path.join(shimRoot, 'mode.txt');
    const codexShimPath = path.join(shimRoot, 'fake-codex.mjs');
    const dangerousFlag = ['--dangerously', 'bypass', 'approvals', 'and', 'sandbox'].join('-');

    writeFileRecursive(
      codexShimPath,
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        `const argsLog = ${JSON.stringify(argsLogPath)};`,
        `const modePath = ${JSON.stringify(modeFilePath)};`,
        'const argv = process.argv.slice(2);',
        "const count = fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').trim().split('\\n').filter(Boolean).length + 1 : 1;",
        "fs.appendFileSync(argsLog, JSON.stringify(argv) + '\\n', 'utf8');",
        "const mode = fs.readFileSync(modePath, 'utf8').trim();",
        "const outIdx = argv.indexOf('-o');",
        'const outFile = outIdx >= 0 ? argv[outIdx + 1] : null;',
        "if (mode === 'degrade_pre_exec' && count === 1) {",
        "  process.stderr.write('ERROR: unknown config key: features.apps\\n');",
        '  process.exit(1);',
        '}',
        "if (mode === 'fail_after_exec') {",
        '  process.stdout.write(JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call" } }) + "\\n");',
        "  process.stderr.write('ERROR: unknown config key: features.apps after exec\\n');",
        '  process.exit(1);',
        '}',
        "if (outFile) fs.writeFileSync(outFile, 'Done safely.', 'utf8');",
        'process.exit(0);',
      ].join('\n'),
    );
    fs.chmodSync(codexShimPath, 0o755);

    const adapter = new CodexCliProviderAdapter({
      codexPath: codexShimPath,
      scratchDir: path.join(shimRoot, 'scratch'),
    });

    // 4a. Non-fieldnotes MCP does NOT receive features.apps=false or approval_policy="never"
    fs.writeFileSync(modeFilePath, 'succeed', 'utf8');
    await adapter.runAgentTurn({
      systemInstruction: 'System',
      userPrompt: 'Hello',
      cwd: shimRoot,
      mcpServers: [thirdPartyMcpServer],
    });
    const firstCallArgs = JSON.parse(fs.readFileSync(argsLogPath, 'utf8').trim().split('\n')[0]!) as string[];
    assert.equal(firstCallArgs.includes('features.apps=false'), false);
    assert.equal(firstCallArgs.includes('approval_policy="never"'), false);

    // 4b. Pre-execution parse failure on features.apps degrades ONLY features.apps=false
    fs.unlinkSync(argsLogPath);
    fs.writeFileSync(modeFilePath, 'degrade_pre_exec', 'utf8');
    await adapter.runAgentTurn({
      systemInstruction: 'System',
      userPrompt: 'Hello',
      cwd: shimRoot,
      mcpServers: [controlledMcpServer],
    });
    const degradeCalls = fs
      .readFileSync(argsLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(degradeCalls.length, 2);
    assert.equal(degradeCalls[0]!.includes('features.apps=false'), true);
    assert.equal(degradeCalls[0]!.includes('approval_policy="never"'), true);
    assert.equal(degradeCalls[1]!.includes('features.apps=false'), false);
    assert.equal(degradeCalls[1]!.includes('approval_policy="never"'), true);
    assert.equal(degradeCalls.flat().includes(dangerousFlag), false);

    // 4c. Failure after execution starts must NEVER replay the turn
    fs.unlinkSync(argsLogPath);
    fs.writeFileSync(modeFilePath, 'fail_after_exec', 'utf8');
    await assert.rejects(
      () =>
        adapter.runAgentTurn({
          systemInstruction: 'System',
          userPrompt: 'Hello',
          cwd: shimRoot,
          mcpServers: [controlledMcpServer],
        }),
      /features\.apps/i,
    );
    const postExecCalls = fs
      .readFileSync(argsLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(postExecCalls.length, 1);
  });

  it('#5 [P1-5]: turn-level write ledger prevents double grounded-synthesizer commits on interactive approval fallback', async () => {
    const tmpDir = createTempDir('p1-5-write-ledger-');
    tempRoots.push(tmpDir);

    const app = await createApp({
      inMemory: true,
      dataDir: tmpDir,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });

    try {
      const beforeArtifacts = await app.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));

      let synthGenCalls = 0;
      const customRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'codex_cli' as const,
        generateStructured: async () => {
          synthGenCalls += 1;
          return {
            providerId: 'mock',
            modelId: 'mock-deep',
            data: {
              title: 'Outage Timeline Report',
              sections: [
                {
                  heading: '1 · Outage Sequence',
                  takeaway: 'Dark night footage aligns with SLC-01.',
                  body: 'Observed blackout records backed by [SLC-01] align with Relay R-04 findings.',
                  citedNodeIds: ['node-blackout', 'node-lamp-07'],
                  citedEdgeIds: ['REL-01'],
                },
                {
                  heading: '2 · Verification Checks',
                  takeaway: 'Confirm WO-612 timing against field logs.',
                  body: 'Field measurements in [SLC-02] corroborate intermittent cutout timing.',
                  citedNodeIds: ['node-relay-r04'],
                  citedEdgeIds: ['REL-02'],
                },
              ],
              evidenceGaps: [],
              replyText: 'Completed timeline synthesis.',
            },
          };
        },
        runAgentTurn: async (input: {
          mcpServer?: { env?: Record<string, string> };
        }) => {
          const mcpUrl = input.mcpServer?.env?.FIELDNOTES_MCP_URL ?? '';
          const mcpTok = input.mcpServer?.env?.FIELDNOTES_MCP_TOKEN ?? '';
          assert.ok(mcpUrl && mcpTok);
          const rpcRes = await callMcpJsonRpc(mcpUrl, mcpTok, 'tools/call', {
            name: 'run_grounded_synthesizer',
            arguments: {
              artifactKind: 'timeline',
              instruction: 'Draft timeline report for this project',
            },
          });
          assert.equal(rpcRes.status, 200);
          assert.equal((rpcRes.body.result as { isError: boolean }).isError, false);
          throw new Error('Codex CLI failed: interactive approval required after tool commit');
        },
      } as unknown as ManageableModelRouter;

      const ws = await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID);
      const outcome = await runAutonomousAgentTurn({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: customRouter,
        skillRegistry: defaultSkillRegistry,
        projectId: CASE_04_PROJECT_ID,
        userMsgId: 'msg-p1-5-unique',
        prompt: 'Draft a timeline deliverable from verified graph findings',
        stage: 'synthesis',
        selectedGraphItemId: null,
        initialWorkspace: ws,
        emitStepPlan: () => undefined,
        emitStepProgress: () => undefined,
        emitStatePatch: () => undefined,
        emitPageUpdate: () => undefined,
        emitTokenDelta: () => undefined,
      });

      assert.equal(outcome.handled, true);
      assert.equal(synthGenCalls, 1);

      const afterArtifacts = await app.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
      assert.equal(afterArtifacts.length, beforeArtifacts.length + 1);
    } finally {
      await app.close();
    }
  });

  it('#6 [P1-6]: classifies unpunctuated questions and conditional/deferred prompts as read-only', () => {
    for (const p of [
      '确认这条边有证据吗',
      'Confirm the Helios edge only after review',
      'Confirm whether Relay R-04 caused the outage',
      'Confirm that REL-06 already has field photos',
    ]) {
      assert.equal(detectStage03GovernanceAdjudicationIntent(p), false, `Expected false for "${p}"`);
      assert.equal(classifyTurnWritePolicy(p, 'studio', false).readOnly, true, `Expected readOnly for "${p}"`);
    }
    assert.equal(detectStage03GovernanceAdjudicationIntent('Confirm the Helios hypothesis as observed'), true);
  });

  it('#7 [P1-7]: graph-curator refuses silent fallback to sole neighbor edge when qualifiers (IP54 / conflict) mismatch', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const projId = 'PROJ-HELIOS-STRICT';
      const now = new Date();
      await dbCtx.db.insert(schema.projects).values({
        id: projId,
        title: 'Helios Case',
        description: 'Strict qualifier test',
        caseDossierTitle: 'Helios Case',
        isCase04Seed: false,
        isActive: true,
        activeStage: 'studio',
        activeLensId: 'balanced',
        ontologyColdStart: false,
        schemaVersion: 1,
        embeddingModelId: 'det-768',
        createdAt: now,
        updatedAt: now,
      });
      await dbCtx.db.insert(schema.ontologyEntityTypes).values({
        id: 'ET-DEV',
        projectId: projId,
        name: 'Device',
        color: 'teal',
        description: 'Hardware unit',
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.ontologyRelationTypes).values({
        id: 'RT-TRIG',
        projectId: projId,
        name: 'TRIGGERS',
        label: 'triggers',
        fromTypeId: 'ET-DEV',
        toTypeId: 'ET-DEV',
        isSymmetric: false,
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.canonicalNodes).values([
        {
          id: 'n-helios',
          projectId: projId,
          canonicalName: 'Helios Controller',
          aliases: [],
          primaryTypeId: 'ET-DEV',
          description: 'Power controller',
          layoutX: 100,
          layoutY: 100,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'n-sensor',
          projectId: projId,
          canonicalName: 'Dusk Sensor',
          aliases: [],
          primaryTypeId: 'ET-DEV',
          description: 'Sensor module',
          layoutX: 250,
          layoutY: 100,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await dbCtx.db.insert(schema.relationTriples).values({
        id: 'REL-HELIOS-1',
        projectId: projId,
        relationTypeId: 'RT-TRIG',
        fromNodeId: 'n-helios',
        toNodeId: 'n-sensor',
        edgeNature: 'hypothesis',
        status: 'suggested',
        trustTier: 'high_stakes',
        evidenceNote: 'Thermal reset behavior logged without enclosure test.',
        confidence: 0.72,
        sourceIds: [],
        active: true,
        origin: 'agent',
        isStagedPreset: false,
        createdAt: now,
        updatedAt: now,
      });

      const blobRoot = createTempDir('p1-7-blobs-');
      tempRoots.push(blobRoot);
      const mockRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            needsClarification: false,
            clarificationQuestion: null,
            operations: [
              {
                operationKind: 'set_edge_nature',
                targetNodeRef: null,
                absorbedNodeRefs: null,
                survivorNodeRef: null,
                newName: null,
                newEntityTypeRef: null,
                targetEdgeRef: 'REL-HELIOS-1',
                fromNodeRef: null,
                toNodeRef: null,
                relationTypeRef: null,
                edgeNature: 'observed',
                evidenceNote: 'Confirmed edge',
                judgmentReason: null,
                sliceIds: null,
                reason: 'Attempted greedy fallback',
              },
            ],
            replyText: 'Confirmed.',
          },
        }),
      };

      const res = await graphCuratorSkill.run(
        { prompt: 'Confirm the Helios IP54 conflict edge' },
        {
          db: dbCtx.db,
          blobStorage: new LocalFsBlobStorage(blobRoot),
          modelRouter: mockRouter as never,
          projectId: projId,
        },
      );
      assert.equal(res.status, 'clarification_needed');
      const overrides = await dbCtx.db
        .select()
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, projId));
      assert.equal(overrides.length, 0);
    } finally {
      await dbCtx.close();
    }
  });

  it('#8 [P1-8]: unifies read-only routing for report explanations & negated section rewrites', async () => {
    const app = await createApp({
      inMemory: true,
      dataDir: createTempDir('p1-8-ws-'),
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    tempRoots.push(app.paths.baseDataDir);

    try {
      const ws = await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID);
      const readOnlyPrompts = [
        '我只想知道这份报告写了什么',
        'Please explain the report',
        'Do not rewrite section 1',
      ];
      for (const prompt of readOnlyPrompts) {
        for (const stage of ['studio', 'synthesis'] as StageId[]) {
          assert.equal(detectStage04SynthesisIntent(prompt, stage), null, `Stage ${stage}: ${prompt}`);
          assert.equal(classifyTurnWritePolicy(prompt, stage, false).readOnly, true);
          const sysPrompt = buildAgentSystemPrompt(defaultSkillRegistry, ws, stage, null, prompt);
          assert.match(sysPrompt, /Active Turn Read-Only Guard/i);
        }
      }
    } finally {
      await app.close();
    }
  });

  it('#9 [P1-9]: experienceStore atomically rejects secrets in relatedSkills, project IDs, invalid skills, and long oral transcripts', () => {
    const baseRoot = createTempDir('p1-9-privacy-');
    tempRoots.push(baseRoot);
    const experiencesDir = path.join(baseRoot, 'experiences');
    const rulesDir = path.join(baseRoot, 'rules');
    fs.mkdirSync(experiencesDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'rule.md'), '# Rule\nCompact rule.\n');

    const baseline = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: 'clean-domain',
      domainTitle: 'Clean Domain',
      entry: {
        id: 'exp-base-1',
        domainSlug: 'clean-domain',
        cue: 'night outage',
        lesson: 'Cross-check photos against logs.',
        evidence: 'Baseline photo-only miss vs dual-source log pairing improved grounding accuracy.',
        attribution: 'clean_win',
        relatedSkills: ['epistemic-auditor'],
      },
    });
    assert.equal(baseline.ok, true, `Baseline errors: ${baseline.errors.join('; ')}`);
    const indexPath = path.join(experiencesDir, 'INDEX.md');
    const baselineIndex = fs.readFileSync(indexPath, 'utf8');

    const badPayloads = [
      {
        label: 'secret in relatedSkills',
        domainSlug: 'clean-domain',
        domainTitle: 'Clean Domain',
        relatedSkills: ['grounded-synthesizer', makeFakeSecretCanary()],
        cue: 'lighting defect',
      },
      {
        label: 'project ID in domainTitle',
        domainSlug: 'bad-title-domain',
        domainTitle: 'Audit PROJ-847291 Case #04',
        relatedSkills: ['grounded-synthesizer'],
        cue: 'lighting defect',
      },
      {
        label: 'invalid skill identifier',
        domainSlug: 'bad-skill-domain',
        domainTitle: 'Clean Domain Title',
        relatedSkills: ['Invalid_Skill With Spaces'],
        cue: 'lighting defect',
      },
      {
        label: 'long unquoted oral interview transcript',
        domainSlug: 'oral-leak-domain',
        domainTitle: 'Oral Transcript Leak',
        relatedSkills: ['grounded-synthesizer'],
        cue: 'interview excerpt',
        lesson:
          'Q: Tell me what happened on Tuesday night when the resident walked past the broken streetlight and called maintenance at 21:15? A: Yes I walked out of the corridor at 21:15 PM and saw the streetlight completely dark while the utility technician said it had already been fixed that afternoon without visiting the block.',
      },
    ];

    for (const tc of badPayloads) {
      const res = ingestExperienceEntry({
        experiencesDir,
        rulesDir,
        domainSlug: tc.domainSlug,
        domainTitle: tc.domainTitle,
        entry: {
          id: `exp-${tc.label.replace(/\s+/g, '-')}`,
          domainSlug: tc.domainSlug,
          domainTitle: tc.domainTitle,
          cue: tc.cue,
          lesson: tc.lesson ?? 'Check multi-source evidence cleanly.',
          evidence: 'Baseline single check failed vs multi-source pairing improved accuracy cleanly.',
          attribution: 'clean_win',
          relatedSkills: tc.relatedSkills,
        },
      });
      assert.equal(res.ok, false, `Expected rejection for ${tc.label}`);
      assert.equal(fs.readFileSync(indexPath, 'utf8'), baselineIndex);
    }
  });

  it('#10 [P1-10]: experienceStore rejects contradictory attribution & hollow evidence; seeded cards pass strict validation', () => {
    const repoStore = validateExperienceStore();
    assert.equal(repoStore.ok, true, `Repo store failed: ${repoStore.errors.join('; ')}`);

    const tmpRoot = createTempDir('p1-10-attr-');
    tempRoots.push(tmpRoot);
    const experiencesDir = path.join(tmpRoot, 'experiences');
    const rulesDir = path.join(tmpRoot, 'rules');
    fs.mkdirSync(experiencesDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'rule.md'), '# Rule\nStay factual.\n');

    const conflictRes = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: 'conflict-attr',
      entry: {
        id: 'exp-conflict',
        domainSlug: 'conflict-attr',
        cue: 'contactor buzz',
        lesson: 'Check coil continuity before concluding.',
        evidence: 'Baseline skipped continuity test vs multi-meter check confirmed intermittent coil.',
        attribution: 'clean_win',
        verdict: 'confounded',
      },
    });
    assert.equal(conflictRes.ok, false);

    const hollowRes = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: 'hollow-ev',
      entry: {
        id: 'exp-hollow',
        domainSlug: 'hollow-ev',
        cue: 'contactor buzz',
        lesson: 'Always inspect contactor.',
        evidence: 'trust me',
        attribution: 'clean_win',
      },
    });
    assert.equal(hollowRes.ok, false);
  });

  it('#11 [P1-11]: experienceStore invalidates warm cache on fingerprint or card tampering and blocks injection', () => {
    const tmpRoot = createTempDir('p1-11-cache-tamper-');
    tempRoots.push(tmpRoot);
    const experiencesDir = path.join(tmpRoot, 'experiences');
    const rulesDir = path.join(tmpRoot, 'rules');
    fs.mkdirSync(experiencesDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'rule.md'), '# Rule\nStay grounded.\n');

    const okRes = ingestExperienceEntry({
      experiencesDir,
      rulesDir,
      domainSlug: 'relay-fault',
      domainTitle: 'Relay Faults',
      entry: {
        id: 'exp-relay-1',
        domainSlug: 'relay-fault',
        cue: 'thermal runaway',
        lesson: 'Verify dusk timer calibration before attributing fault to wiring.',
        evidence: 'Baseline wiring guess missed timer offset vs timer check isolated 45m shift.',
        attribution: 'clean_win',
        relatedSkills: ['grounded-synthesizer'],
      },
    });
    assert.equal(okRes.ok, true);

    const warmWs = {
      projectTitle: 'Corridor Investigation',
      caseDossierTitle: 'Corridor Investigation',
      sources: [{ id: 'S1' }] as never,
      slices: [{ id: 'SL1' }] as never,
    };

    const cleanRetrieved = retrieveDomainExperiencesForTurn({
      experiencesDir,
      prompt: 'Analyze thermal runaway risks',
      skillName: 'grounded-synthesizer',
      workspace: warmWs,
    });
    assert.equal(cleanRetrieved.storeValid, true);
    assert.equal(cleanRetrieved.entries.length, 1);

    // 11a. Tamper storeFingerprint without clearing cache
    const indexPath = path.join(experiencesDir, 'INDEX.md');
    const origIndex = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(
      indexPath,
      origIndex.replace(/storeFingerprint:\s*[a-f0-9]{64}/, `storeFingerprint: ${'a'.repeat(64)}`),
      'utf8',
    );
    const afterFpTamper = retrieveDomainExperiencesForTurn({
      experiencesDir,
      prompt: 'Analyze thermal runaway risks',
      skillName: 'grounded-synthesizer',
      workspace: warmWs,
    });
    assert.equal(afterFpTamper.storeValid, false);
    assert.equal(afterFpTamper.entries.length, 0);

    // Restore index, verify warm, then tamper card unregistered cue
    syncExperienceIndex(experiencesDir);
    clearExperienceSummaryCache(experiencesDir);
    const restored = retrieveDomainExperiencesForTurn({
      experiencesDir,
      prompt: 'Analyze thermal runaway risks',
      skillName: 'grounded-synthesizer',
      workspace: warmWs,
    });
    assert.equal(restored.storeValid, true);

    const cardPath = path.join(experiencesDir, 'relay-fault', 'EXPERIENCE.md');
    fs.appendFileSync(cardPath, '\nUnregistered injected cue line\n', 'utf8');
    const afterCardTamper = retrieveDomainExperiencesForTurn({
      experiencesDir,
      prompt: 'Analyze thermal runaway risks',
      skillName: 'grounded-synthesizer',
      workspace: warmWs,
    });
    assert.equal(afterCardTamper.storeValid, false);
    assert.equal(afterCardTamper.entries.length, 0);
  });

  it('#12 [P1-12]: kg-extractor-resolver atomically rejects mixed toxic batch and reports retained_base when all batches fail validation', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      await seedCase04(dbCtx.db, { makeActive: true });
      const blobDir = createTempDir('p1-12-blobs-');
      tempRoots.push(blobDir);
      const blobStorage = new LocalFsBlobStorage(blobDir);
      const wsBefore = await hydrateWorkspaceState(dbCtx.db, CASE_04_PROJECT_ID);
      const focusedSliceId = wsBefore.slices[0]!.id;

      // Delete existing mentions so nodesBefore / mentionsBefore baseline is clean & observable
      await dbCtx.db.delete(schema.entityMentions).where(eq(schema.entityMentions.projectId, CASE_04_PROJECT_ID));

      const beforeMentions = await dbCtx.db
        .select()
        .from(schema.entityMentions)
        .where(eq(schema.entityMentions.projectId, CASE_04_PROJECT_ID));
      const beforeNodes = await dbCtx.db
        .select()
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID));

      let llmCalls = 0;
      const toxicRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => {
          llmCalls += 1;
          return {
            providerId: 'mock',
            modelId: 'mock-fast',
            data: {
              mentions: [
                {
                  mentionTempId: 'm_valid',
                  sliceId: focusedSliceId,
                  surfaceName: 'Brand New Entity X',
                  canonicalName: 'Brand New Entity X',
                  aliases: [],
                  entityTypeId: wsBefore.entityTypes[0]!.id,
                  matchedExistingNodeId: null,
                  description: 'Valid mention inside mixed toxic batch',
                  excerpt: 'Valid excerpt',
                  confidence: 0.9,
                  rationale: 'Grounded valid mention',
                },
                {
                  mentionTempId: 'm_toxic_dangling',
                  sliceId: 'SLC-999',
                  surfaceName: 'Phantom Entity',
                  canonicalName: 'Phantom Entity',
                  aliases: [],
                  entityTypeId: wsBefore.entityTypes[0]!.id,
                  matchedExistingNodeId: null,
                  description: 'Dangling slice reference',
                  excerpt: 'SLC-999 reference',
                  confidence: 0.9,
                  rationale: 'Toxic ref',
                },
              ],
              observedTriples: [],
            },
          };
        },
        embedTexts: async (texts: string[]) => ({
          providerId: 'local',
          modelId: 'det-768',
          embeddings: texts.map(() => new Array<number>(768).fill(0.01)),
        }),
      };

      const res = await kgExtractorResolverSkill.run(
        { mode: 'full', targetBatchSize: 20, maxBatchRetries: 0, retryBaseDelayMs: 0 },
        {
          db: dbCtx.db,
          blobStorage,
          modelRouter: toxicRouter as never,
          projectId: CASE_04_PROJECT_ID,
        },
      );

      assert.equal(res.batchesTotal, 1);
      assert.equal(llmCalls, 2, 'Should run bounded MAX_STAGE_ATTEMPTS=2 quality retries');
      assert.equal(res.batchesSucceeded, 0);
      assert.equal(res.partialSuccess, false);
      assert.equal(res.mutated, false);
      assert.equal(res.retainedBaseline, true);
      assert.equal(res.outcomeStatus, 'retained_base');
      assert.equal(res.mentionsInserted, 0);
      assert.ok((res.warnings ?? []).length >= 1);

      const afterMentions = await dbCtx.db
        .select()
        .from(schema.entityMentions)
        .where(eq(schema.entityMentions.projectId, CASE_04_PROJECT_ID));
      const afterNodes = await dbCtx.db
        .select()
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID));
      assert.equal(afterMentions.length, beforeMentions.length);
      assert.equal(afterNodes.length, beforeNodes.length);
    } finally {
      await dbCtx.close();
    }
  });

  it('#13 [P1-13]: grounded-synthesizer rejects raw empty body (even with REL-05 framing) and empty/unchanged inline rewrites without version bump', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      await seedCase04(dbCtx.db, { makeActive: true });
      const blobDir = createTempDir('p1-13-blobs-');
      tempRoots.push(blobDir);
      const blobStorage = new LocalFsBlobStorage(blobDir);
      const beforeWs = await hydrateWorkspaceState(dbCtx.db, CASE_04_PROJECT_ID);
      const v1 = beforeWs.artifactHistory!.find((a) => a.id === 'ART-CASE04-V1')!;
      assert.ok(v1);

      // 13a. Full synthesis returning raw empty body + REL-05
      const emptyBodyRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: 'Empty Body Attempt',
            sections: [
              {
                heading: '1 · Contradiction Check',
                takeaway: 'Needs framing',
                body: '',
                citedNodeIds: [],
                citedEdgeIds: ['REL-05'],
              },
            ],
            evidenceGaps: [],
            replyText: 'Generated.',
          },
        }),
      };

      const emptyFullRes = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', prompt: 'Update framework report' },
        {
          db: dbCtx.db,
          blobStorage,
          modelRouter: emptyBodyRouter as never,
          projectId: CASE_04_PROJECT_ID,
        },
      );
      assert.equal(emptyFullRes.versionNo, 1);
      assert.equal(emptyFullRes.mutated, false);
      assert.equal(emptyFullRes.synthesisOutcome, 'retained_base');

      // 13b. Inline rewrite returning rewrittenSections: []
      const emptyRewriteRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            updatedTitle: null,
            rewrittenSections: [],
            evidenceGaps: null,
            replyText: 'Done.',
          },
        }),
      };

      const emptyRewriteRes = await groundedSynthesizerSkill.run(
        {
          artifactKind: 'framework',
          parentArtifactId: v1.id,
          targetSectionIndex: 0,
          prompt: 'Rewrite section 1 with clearer evidence',
        },
        {
          db: dbCtx.db,
          blobStorage,
          modelRouter: emptyRewriteRouter as never,
          projectId: CASE_04_PROJECT_ID,
        },
      );
      assert.equal(emptyRewriteRes.versionNo, 1);
      assert.equal(emptyRewriteRes.mutated, false);
      assert.equal(emptyRewriteRes.synthesisOutcome, 'retained_base');

      // 13c. Inline rewrite returning exact duplicate of section 0
      const duplicateRewriteRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            updatedTitle: null,
            rewrittenSections: [
              {
                sectionIndex: 0,
                heading: v1.sections[0]!.heading,
                takeaway: v1.sections[0]!.takeaway,
                body: v1.sections[0]!.body,
                citedNodeIds: [...v1.sections[0]!.citedNodeIds],
                citedEdgeIds: [...v1.sections[0]!.citedEdgeIds],
              },
            ],
            evidenceGaps: null,
            replyText: 'Done.',
          },
        }),
      };

      const dupRewriteRes = await groundedSynthesizerSkill.run(
        {
          artifactKind: 'framework',
          parentArtifactId: v1.id,
          targetSectionIndex: 0,
          prompt: 'Rewrite section 1',
        },
        {
          db: dbCtx.db,
          blobStorage,
          modelRouter: duplicateRewriteRouter as never,
          projectId: CASE_04_PROJECT_ID,
        },
      );
      assert.equal(dupRewriteRes.versionNo, 1);
      assert.equal(dupRewriteRes.mutated, false);
      assert.equal(dupRewriteRes.synthesisOutcome, 'retained_base');
    } finally {
      await dbCtx.close();
    }
  });

  it('#14 [P1-14]: blocks Excerpt 99, 摘录99, [SL-999], [SLC-XYZ], 据SLC-999。, and unfocused slice refs', async () => {
    const validSliceIds = new Set(['SLC-01', 'SLC-02', 'SLC-03', 'SLC-04', 'SLC-05', 'SLC-06', 'SLC-07', 'SLC-08', 'SLC-09', 'SLC-10']);
    const orderedSlices = Array.from({ length: 11 }, (_, idx) => ({
      id: `SLC-${String(idx + 1).padStart(2, '0')}`,
    }));

    for (const badText of [
      'Based on Excerpt 99, outage started early.',
      '根据摘录99可见电压异常。',
      'Evidence [SL-999] is missing.',
      'Evidence [SLC-XYZ] is malformed.',
      '据SLC-999。工单记录矛盾。',
      'Excerpt 11 is unfocused in this view.',
    ]) {
      const resolved = resolveExcerptCitations(badText, {
        validSliceIds,
        orderedSlices,
      });
      assert.ok(resolved.danglingRefs.length > 0, `Expected danglingRefs for "${badText}"`);
    }

    const dbCtx = await createDatabase({ inMemory: true });
    try {
      await seedCase04(dbCtx.db, { makeActive: true });
      const blobDir = createTempDir('p1-14-blobs-');
      tempRoots.push(blobDir);
      const wsBefore = await hydrateWorkspaceState(dbCtx.db, CASE_04_PROJECT_ID);
      const lastSlice = wsBefore.slices[wsBefore.slices.length - 1]!;
      await dbCtx.db
        .update(schema.dataSlices)
        .set({ focused: false })
        .where(eq(schema.dataSlices.id, lastSlice.id));

      const badCitationRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: 'Brief Using Unfocused Slice',
            sections: [
              {
                heading: '1 · Findings',
                takeaway: 'Cites unfocused excerpt.',
                body: `Reported claim relies on ${lastSlice.id} and Excerpt 99 plus 据SLC-999。`,
                citedNodeIds: ['node-blackout'],
                citedEdgeIds: ['REL-01'],
              },
            ],
            evidenceGaps: [],
            replyText: 'Drafted.',
          },
        }),
      };

      const res = await groundedSynthesizerSkill.run(
        { artifactKind: 'timeline', prompt: 'Draft timeline report' },
        {
          db: dbCtx.db,
          blobStorage: new LocalFsBlobStorage(blobDir),
          modelRouter: badCitationRouter as never,
          projectId: CASE_04_PROJECT_ID,
        },
      );
      assert.equal(res.versionNo, 0);
      assert.equal(res.mutated, false);
      assert.equal(res.synthesisOutcome, 'no_output');
    } finally {
      await dbCtx.close();
    }
  });

  it('#15 [P1-15]: preserves grounded 3-section v3 baseline via KEEP_BASE when full synthesis emits 1-section "OK" stub', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      await seedCase04(dbCtx.db, { makeActive: true });
      const blobDir = createTempDir('p1-15-blobs-');
      tempRoots.push(blobDir);

      // Seed v2 and grounded 3-section v3 on framework
      const v3Sections = [
        {
          heading: 'Section 1 · Infrastructure State',
          takeaway: 'Lamp #07 blackout confirmed.',
          body: 'Confirmed blackout across SLC-01 and night inspection records.',
          citedNodeIds: ['node-lamp-07', 'node-blackout'],
          citedEdgeIds: ['REL-01'],
        },
        {
          heading: 'Section 2 · Institutional Record Conflict',
          takeaway: 'WO-612 closure contradicts night darkness.',
          body: 'Work order closure at 14:20 contradicts evening field observation.',
          citedNodeIds: ['node-wo-612'],
          citedEdgeIds: ['REL-05'],
        },
        {
          heading: 'Section 3 · Relay R-04 Hypothesis',
          takeaway: 'Provisional relay fault mechanism.',
          body: 'Intermittent contactor chattering at R-04 remains an active hypothesis.',
          citedNodeIds: ['node-relay-r04'],
          citedEdgeIds: ['REL-06'],
        },
      ];
      await dbCtx.db.insert(schema.artifacts).values({
        id: 'ART-CASE04-V3',
        projectId: CASE_04_PROJECT_ID,
        kind: 'framework',
        versionNo: 3,
        parentArtifactId: 'ART-CASE04-V1',
        title: 'Grounded V3 Baseline Report',
        subtitle: '4 entities · 3 edges · v3',
        generatedAtVersion: 1,
        groundedNodeCount: 4,
        groundedEdgeCount: 3,
        sectionsJson: v3Sections,
        evidenceGapsJson: [],
        markdownContent: '# Grounded V3 Baseline Report',
        createdAt: new Date(Date.now() + 10_000),
      });

      const stubRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: 'Degraded Full Overwrite',
            sections: [
              {
                heading: 'Only Section',
                takeaway: 'Short',
                body: 'OK',
                citedNodeIds: [],
                citedEdgeIds: [],
              },
            ],
            evidenceGaps: [],
            replyText: 'OK.',
          },
        }),
      };

      const res = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', prompt: 'Regenerate the full research framework report' },
        {
          db: dbCtx.db,
          blobStorage: new LocalFsBlobStorage(blobDir),
          modelRouter: stubRouter as never,
          projectId: CASE_04_PROJECT_ID,
        },
      );
      assert.equal(res.versionNo, 3);
      assert.equal(res.artifactId, 'ART-CASE04-V3');
      assert.equal(res.mutated, false);
      assert.equal(res.synthesisOutcome, 'retained_base');
    } finally {
      await dbCtx.close();
    }
  });

  it('#16 [P2-16]: KEEP_BASE reports mutatesWorkspace=false, skips false pageUpdate notices, and returns retained_base', async () => {
    const tmpDir = createTempDir('p2-16-telemetry-');
    tempRoots.push(tmpDir);
    const app = await createApp({
      inMemory: true,
      dataDir: tmpDir,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });

    try {
      const mockRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: 'Toxic Draft',
            sections: [
              {
                heading: 'S1',
                takeaway: 'Invalid ref',
                body: 'Relies on [SLC-999].',
                citedNodeIds: [],
                citedEdgeIds: [],
              },
            ],
            evidenceGaps: [],
            replyText: 'Attempted synthesis.',
          },
        }),
      } as unknown as ManageableModelRouter;

      const pageUpdates: unknown[] = [];
      const dispatcher = createSkillToolDispatcher({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: mockRouter,
        skillRegistry: defaultSkillRegistry,
        projectId: CASE_04_PROJECT_ID,
        stage: 'synthesis',
        callbacks: {
          onPageUpdate: (pu) => pageUpdates.push(pu),
        },
      });

      const outcome = await dispatcher.executeTool('run_grounded_synthesizer', {
        artifactKind: 'framework',
        instruction: 'Regenerate research framework report',
      });
      assert.equal(outcome.ok, true);
      assert.equal(outcome.result.mutated, false);
      assert.equal(outcome.result.synthesisOutcome, 'retained_base');
      assert.equal(dispatcher.state.executedTools[0]?.mutatesWorkspace, false);
      assert.equal(pageUpdates.length, 0);
    } finally {
      await app.close();
    }
  });

  it('#17 [P2-17]: streaming and static sanitizers strip internal tokens across chunk splits while preserving natural prose like UNSAFELY and confounded', () => {
    const chunks = [
      'Completed report update (',
      'KEEP_',
      'BASE',
      ', ',
      'UN',
      'SAFE',
      ', ',
      'EXPERIENCE',
      '.md, ',
      'Surface',
      'Spec, verdict: ',
      'conf',
      'ounded, `',
      'unsafe',
      '`, ',
      'INV/',
      'DOM, ',
      'auto',
      'trigger, ',
      'cited',
      'NodeIds',
      ').',
    ];
    let assembled = '';
    const sanitizer = createStreamingSurfaceSanitizer((delta) => {
      assembled += delta;
    });
    for (const c of chunks) {
      sanitizer.push(c);
    }
    sanitizer.flush();

    for (const forbidden of [
      'KEEP_BASE',
      'UNSAFE',
      'EXPERIENCE.md',
      'SurfaceSpec',
      'confounded',
      'unsafe',
      'INV/DOM',
      'autotrigger',
      'citedNodeIds',
    ]) {
      assert.equal(assembled.includes(forbidden), false, `Stream leaked ${forbidden}: ${assembled}`);
      assert.equal(
        sanitizeResearcherSurfaceText(`Raw ${forbidden} leak`).includes('KEEP_BASE'),
        false,
      );
    }

    assert.equal(
      sanitizeResearcherSurfaceText('Age confounded the association.'),
      'Age confounded the association.',
    );
    assert.equal(
      sanitizeResearcherSurfaceText('This handling mode is unsafe without insulation.'),
      'This handling mode is unsafe without insulation.',
    );
    assert.equal(
      sanitizeResearcherSurfaceText('verdict: confounded and `confounded` CONFOUNDED').includes('confounded'),
      false,
    );

    let streamedWord = '';
    const wordSanitizer = createStreamingSurfaceSanitizer((delta) => {
      streamedWord += delta;
    });
    wordSanitizer.push('The sensor transitioned UNSAFE');
    wordSanitizer.push('LY during overload.');
    wordSanitizer.flush();
    assert.equal(streamedWord, 'The sensor transitioned UNSAFELY during overload.');
  });

  it('#18 [P2-18]: harnessBudgetGate scans .js/.mjs/.cjs, dotfiles, nested coverage/, >8-line literals, invalid SKILL frontmatter, and chains lint', async () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.match(pkgJson.scripts?.lint ?? '', /check:harness-budget/);

    const tmpRepo = createTempDir('p2-18-gate-');
    tempRoots.push(tmpRepo);
    writeFileRecursive(
      path.join(tmpRepo, '.agents', 'rules', 'clean.md'),
      '# Rules\nStay factual.\n',
    );
    writeFileRecursive(
      path.join(tmpRepo, '.dotcfg.json'),
      `{ "token": "${makeFakeSecretCanary('dotcanary112233445566')}" }\n`,
    );
    writeFileRecursive(
      path.join(tmpRepo, 'src', 'fixtures', 'coverage', 'nested.mjs'),
      `export const k = "${makeFakeSecretCanary('nestedcov112233445566')}";\n`,
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'harness', 'longLiteral.ts'),
      [
        'export const cfg = {',
        '  selectionLead: `',
        'line 1',
        'line 2',
        'line 3',
        'line 4',
        'line 5',
        'line 6',
        'line 7',
        'line 8',
        'line 9',
        'line 10',
        `    ${['sco', 're'].join('')}`,
        '  `,',
        '};',
      ].join('\n'),
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'skills', 'bad-stage', 'SKILL.md'),
      '---\nname: bad-stage\ndescription: Invalid stage\nstage: bogus_stage\ntriggers: []\n---\nBody\n',
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'skills', 'null-trig', 'SKILL.md'),
      '---\nname: null-trig\ndescription: Null triggers\nstage: studio\ntriggers: null\n---\nBody\n',
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'skills', 'comment-trig', 'SKILL.md'),
      '---\nname: comment-trig\ndescription: Comment triggers\nstage: studio\ntriggers:\n  # commented out trigger\n---\nBody\n',
    );

    const commentParsed = parseSkillFrontmatterFields(
      '---\nname: c\ndescription: d\nstage: studio\ntriggers:\n  # - only comment\n---\n',
    );
    assert.equal(commentParsed.triggers.length, 0);

    const report = await runHarnessBudgetGate({
      repoRoot: tmpRepo,
      requireExperienceStore: false,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((f) => f.file === '.dotcfg.json' && f.category === 'secret_leak'));
    assert.ok(
      report.findings.some(
        (f) => f.file === 'src/fixtures/coverage/nested.mjs' && f.category === 'secret_leak',
      ),
    );
    assert.ok(
      report.findings.some(
        (f) => f.file === 'server/harness/longLiteral.ts' && f.category === 'banned_meta_word',
      ),
    );
    assert.ok(
      report.findings.some(
        (f) => f.file === 'server/skills/bad-stage/SKILL.md' && f.category === 'skill_contract',
      ),
    );
    assert.ok(
      report.findings.some(
        (f) => f.file === 'server/skills/null-trig/SKILL.md' && f.category === 'skill_contract',
      ),
    );
    assert.ok(
      report.findings.some(
        (f) => f.file === 'server/skills/comment-trig/SKILL.md' && f.category === 'skill_contract',
      ),
    );
  });

  it('#19 [P2-19]: enforces <=6800 always-on margin, exact INDEX counts, atomic pre-write budget gate, 4 metrics, and :8000 Kapitsa test isolation', async () => {
    const liveReport = await runHarnessBudgetGate();
    assert.equal(liveReport.ok, true, `Unexpected findings: ${JSON.stringify(liveReport.findings)}`);
    assert.ok(
      liveReport.metrics.repoRulesAndIndexChars <= CODEX_REPO_TARGET_CHAR_CAP,
      `Expected repoRulesAndIndexChars (${liveReport.metrics.repoRulesAndIndexChars}) <= ${CODEX_REPO_TARGET_CHAR_CAP}`,
    );
    assert.ok(liveReport.metrics.repoRulesAndIndexChars <= CODEX_ALWAYS_ON_CHAR_CAP);
    assert.ok(liveReport.metrics.sidekickSystemPromptChars > 0);
    assert.ok(liveReport.metrics.toolSchemaCatalogChars > 0);
    assert.ok(liveReport.metrics.totalOnDemandExperienceCardsChars > 0);

    const liveStore = validateExperienceStore();
    assert.equal(liveStore.ok, true);
    assert.equal(liveStore.summary.recordedAlwaysOnChars, liveStore.summary.alwaysOnIndexChars);
    for (const domain of liveStore.summary.domains) {
      const cardPath = path.resolve('.agents', 'experiences', domain.domainSlug, 'EXPERIENCE.md');
      const diskChars = fs.readFileSync(cardPath, 'utf8').replace(/\r\n?/g, '\n').length;
      assert.equal(domain.cardChars, diskChars, `Exact cardChars mismatch for ${domain.domainSlug}`);
    }

    // Atomic pre-write budget rejection before touching disk
    const budgetRoot = createTempDir('p2-19-atomic-budget-');
    tempRoots.push(budgetRoot);
    const rulesDir = path.join(budgetRoot, 'rules');
    const expDir = path.join(budgetRoot, 'experiences');
    fs.mkdirSync(expDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'big.md'), '# Rules\n' + 'x'.repeat(1100));

    const cappedIngest = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      maxRepoAlwaysOnChars: 1200,
      domainSlug: 'budget-overflow',
      domainTitle: 'Budget Overflow Domain',
      entry: {
        id: 'exp-overflow',
        domainSlug: 'budget-overflow',
        cue: 'overflow cue',
        lesson: 'Must reject atomically before creating EXPERIENCE.md.',
        evidence: 'Baseline overshoots limit vs pre-write serializer halts cleanly.',
        attribution: 'clean_win',
      },
    });
    assert.equal(cappedIngest.ok, false);
    assert.equal(fs.existsSync(path.join(expDir, 'budget-overflow', 'EXPERIENCE.md')), false);

    // Local :8000 Kapitsa HTTP server running while isolated test router stays unconfigured
    const fakeKapitsaServer = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/health') {
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.end(JSON.stringify({ data: [{ id: 'kapitsa-test-model' }] }));
    });
    await new Promise<void>((resolve) => fakeKapitsaServer.listen(0, '127.0.0.1', resolve));
    const kapPort = (fakeKapitsaServer.address() as AddressInfo).port;

    const routerDb = await createDatabase({ inMemory: true });
    try {
      const isoRoot = createTempDir('p2-19-router-');
      tempRoots.push(isoRoot);
      const isolatedRouter = createModelRouter({
        db: routerDb.db,
        secretKeyPath: path.join(isoRoot, '.secret.key'),
        codexPath: path.join(isoRoot, 'missing-codex'),
        agyPath: path.join(isoRoot, 'missing-agy'),
        piPath: path.join(isoRoot, 'missing-pi'),
        claudePath: path.join(isoRoot, 'missing-claude'),
        dshPath: path.join(isoRoot, 'missing-dsh'),
        localFetchFn: (async () => {
          throw new Error('Isolated local Kapitsa probe disabled');
        }) as typeof fetch,
        enableEnvFallback: false,
        enableCliAutoDetect: false,
        env: {
          HOME: path.join(isoRoot, 'home'),
          KAPITSA_BASE_URL: '',
          LOCAL_DEPLOY_BASE_URL: '',
        },
      });
      const status = await isolatedRouter.getOnboardingStatus();
      assert.equal(status.configured, false);
      assert.equal(status.localDeploy?.healthy, false);

      // Contrast: live responder on fakeKapitsaServer IS reachable when probed directly
      const directRes = await fetch(`http://127.0.0.1:${kapPort}/health`);
      assert.equal(directRes.status, 200);
    } finally {
      await routerDb.close();
      await new Promise<void>((resolve) => {
        fakeKapitsaServer.close(() => resolve());
        fakeKapitsaServer.closeIdleConnections?.();
      });
    }
  });

  it('Round-3 M5: dev static asset stream (~1MB image) drains cleanly so app shutdown completes promptly', async () => {
    const tmpDir = createTempDir('r3-m5-img-drain-');
    tempRoots.push(tmpDir);
    const httpSrv = http.createServer();
    const app = await createApp({
      inMemory: true,
      dataDir: tmpDir,
      httpServer: httpSrv,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: false,
      enableFrontend: true,
      mode: 'development',
      env: { ...process.env, DISABLE_HMR: 'true' },
    });
    httpSrv.on('request', app.app);
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpSrv.address() as AddressInfo).port;

    try {
      const imgRes = await fetch(
        `http://127.0.0.1:${port}/src/assets/images/junction_box_inspection_1795848857373.jpg`,
      );
      assert.equal(imgRes.status, 200);
      assert.match(imgRes.headers.get('content-type') ?? '', /image\/jpeg/);
      const bytes = await imgRes.arrayBuffer();
      assert.ok(bytes.byteLength > 100_000);
    } finally {
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          httpSrv.closeAllConnections?.();
          resolve();
        }, 500);
        forceTimer.unref?.();
        httpSrv.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        httpSrv.closeIdleConnections?.();
      });
      await app.close();
    }
  });

  it('Round-3 #1/#6/#8: enforces read-only over modal/conditional MCP turns while allowing Chinese edge confirm and UI section refinement', async () => {
    const app = await createApp({
      inMemory: true,
      dataDir: createTempDir('r3-policy-'),
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    tempRoots.push(app.paths.baseDataDir);

    try {
      const blockedPrompts = [
        'Should we confirm this edge',
        'Can this edge be confirmed',
        '暂缓确认这条边',
        'Please confirm this edge after I approve it',
        'Confirm this edge if approved',
        'Draft a report if approved',
        'Build knowledge graph if approved',
      ];
      for (const p of blockedPrompts) {
        assert.equal(
          classifyTurnWritePolicy(p, 'studio', false).readOnly,
          true,
          `Expected studio readOnly for "${p}"`,
        );
        assert.equal(
          classifyTurnWritePolicy(p, 'synthesis', false).readOnly,
          true,
          `Expected synthesis readOnly for "${p}"`,
        );
      }

      // Verify real Loopback MCP execution via runAutonomousAgentTurn rejects write tool calls on all blocked prompts
      const ws = await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID);
      for (const [toolName, args, promptText] of [
        ['run_graph_curator', { instruction: 'Confirm REL-05 as observed', selectedGraphItemId: 'REL-05' }, 'Should we confirm this edge'],
        ['run_graph_curator', { instruction: 'Confirm REL-05 as observed', selectedGraphItemId: 'REL-05' }, 'Can this edge be confirmed'],
        ['run_graph_curator', { instruction: '确认这条边', selectedGraphItemId: 'REL-05' }, '暂缓确认这条边'],
        ['run_graph_curator', { instruction: 'Confirm REL-05 after I approve it', selectedGraphItemId: 'REL-05' }, 'Please confirm this edge after I approve it'],
        ['run_graph_curator', { instruction: 'Confirm REL-05 if approved', selectedGraphItemId: 'REL-05' }, 'Confirm this edge if approved'],
        ['run_grounded_synthesizer', { artifactKind: 'framework', instruction: 'Draft a report if approved' }, 'Draft a report if approved'],
        ['run_kg_extractor_resolver', { mode: 'full' }, 'Build knowledge graph if approved'],
      ] as const) {
        let mcpWasError = false;
        const mcpOnlyRouter = {
          ...app.modelRouter,
          isSlotConfigured: async () => true,
          getSlotProviderKind: async () => 'codex_cli' as const,
          generateStructured: async () => ({
            providerId: 'mock',
            modelId: 'mock-fast',
            data: {
              inferredTriples: [],
              isolatedClaimNodeIds: [],
              brokenChainNotes: [],
              evidenceGaps: [],
              replyText: 'Read-only check.',
            },
          }),
          runAgentTurn: async (turnIn: { mcpServer?: { env?: Record<string, string> } }) => {
            const url = turnIn.mcpServer?.env?.FIELDNOTES_MCP_URL ?? '';
            const token = turnIn.mcpServer?.env?.FIELDNOTES_MCP_TOKEN ?? '';
            const res = await callMcpJsonRpc(url, token, 'tools/call', {
              name: toolName,
              arguments: args,
            });
            mcpWasError = Boolean((res.body.result as { isError?: boolean })?.isError);
            return {
              handled: true,
              providerKind: 'codex_cli' as const,
              replyText: 'Read-only answer without write.',
              toolCallCount: 0,
            };
          },
        } as unknown as ManageableModelRouter;

        await runAutonomousAgentTurn({
          db: app.dbCtx.db,
          blobStorage: app.blobStorage,
          modelRouter: mcpOnlyRouter,
          skillRegistry: defaultSkillRegistry,
          projectId: CASE_04_PROJECT_ID,
          userMsgId: `msg-r3-ro-${Math.random().toString(36).slice(2, 8)}`,
          prompt: promptText,
          stage: toolName === 'run_grounded_synthesizer' ? 'synthesis' : 'studio',
          selectedGraphItemId: 'REL-05',
          initialWorkspace: ws,
          emitStepPlan: () => undefined,
          emitStepProgress: () => undefined,
          emitStatePatch: () => undefined,
          emitPageUpdate: () => undefined,
          emitTokenDelta: () => undefined,
        });
        assert.equal(mcpWasError, true, `Expected MCP tools/call blocked for "${promptText}"`);
      }

      // Allowed: #6 Chinese conflict-edge confirmation + #8 UI prefill & compound create+explain
      const uiPrefill = buildSectionRefinementPrompt(
        'East Alley Study',
        0,
        'Hardware State',
        'en',
      );
      assert.match(uiPrefill, /Refine Section 1 .*clarify tensions\/hypotheses/);
      for (const allowedSynth of [
        uiPrefill,
        'Draft a report and explain the evidence',
      ]) {
        assert.equal(classifyTurnWritePolicy(allowedSynth, 'synthesis', false).readOnly, false);
        assert.ok(
          detectStage04SynthesisIntent(allowedSynth, 'synthesis', ws.generatedArtifact),
          `Expected Stage 04 intent match for "${allowedSynth}"`,
        );
      }

      const writeRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async (req: { schemaName: string }) => {
          if (req.schemaName === 'artifact_section_rewrite') {
            const v1 = (await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID)).generatedArtifact!;
            return {
              providerId: 'mock',
              modelId: 'mock-deep',
              data: {
                updatedTitle: null,
                rewrittenSections: [
                  {
                    sectionIndex: 0,
                    heading: v1.sections[0]!.heading,
                    takeaway: 'Clarified hardware tension and hypothesis bounds.',
                    body: 'Refined section body clarifying tensions/hypotheses with [SLC-01] citation.',
                    citedNodeIds: ['node-lamp-07'],
                    citedEdgeIds: ['REL-05'],
                  },
                ],
                evidenceGaps: [],
                replyText: 'Refined Section 1.',
              },
            };
          }
          return {
            providerId: 'mock',
            modelId: 'mock-deep',
            data: {
              needsClarification: false,
              clarificationQuestion: null,
              operations: [
                {
                  operationKind: 'set_edge_nature',
                  targetNodeRef: null,
                  absorbedNodeRefs: null,
                  survivorNodeRef: null,
                  newName: null,
                  newEntityTypeRef: null,
                  targetEdgeRef: 'REL-05',
                  fromNodeRef: null,
                  toNodeRef: null,
                  relationTypeRef: null,
                  edgeNature: 'observed',
                  evidenceNote: null,
                  judgmentReason: 'Confirmed edge by researcher.',
                  sliceIds: null,
                  reason: 'Confirmed selected conflict edge as verified.',
                },
              ],
              replyText: '已将冲突边确认核实为实证关系。',
            },
          };
        },
      } as unknown as ManageableModelRouter;

      const orchestrator = createSidekickOrchestrator({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: writeRouter,
        skillRegistry: defaultSkillRegistry,
      });

      // Wait: "Please confirm this edge after I approve it" must NOT write to DB even with writeRouter!
      const deferredReq = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
        prompt: 'Please confirm this edge after I approve it',
        stage: 'studio',
        selectedGraphItemId: 'REL-05',
      });
      await orchestrator.runStream({
        projectId: CASE_04_PROJECT_ID,
        request: deferredReq,
        emit: () => undefined,
      });
      const overridesAfterDefer = await app.dbCtx.db
        .select()
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
      assert.equal(overridesAfterDefer.length, 0);

      // Genuine Chinese confirmation MUST persist verified override cleanly!
      assert.equal(classifyTurnWritePolicy('确认该冲突边已核实', 'studio', false).readOnly, false);
      assert.equal(detectStage03GovernanceAdjudicationIntent('确认该冲突边已核实', 'studio'), true);
      const confirmReq = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
        prompt: '确认该冲突边已核实',
        stage: 'studio',
        selectedGraphItemId: 'REL-05',
      });
      await orchestrator.runStream({
        projectId: CASE_04_PROJECT_ID,
        request: confirmReq,
        emit: () => undefined,
      });
      const [rel05After] = await app.dbCtx.db
        .select()
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.id, 'REL-05'));
      assert.equal(rel05After?.status, 'verified');
      assert.equal(rel05After?.edgeNature, 'observed');

      // Live UI prefill refinement ("Refine Section 1 ... clarify tensions/hypotheses") must bump v1 -> v2!
      const refineReq = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
        prompt: uiPrefill,
        stage: 'synthesis',
        selectedGraphItemId: null,
      });
      await orchestrator.runStream({
        projectId: CASE_04_PROJECT_ID,
        request: refineReq,
        emit: () => undefined,
      });
      const wsAfterRefine = await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID);
      assert.equal(wsAfterRefine.generatedArtifact?.versionNo, 2);
    } finally {
      await app.close();
    }
  });

  it('Round-3 #2/#9/#10/#11/#19: blocks symlinks before read, short quotes/first-person prose, negative contrast/unknown keys, extra.md laundering, and enforces shared budget caps', async () => {
    const expSrc = fs.readFileSync(
      path.resolve('server/harness/experienceStore.ts'),
      'utf8',
    );
    assert.equal(expSrc.includes('lstatSyncNoThrow'), false);

    // #9 Live repo seed cards stay valid
    const liveValidation = validateExperienceStore(path.resolve('.agents/experiences'));
    assert.equal(liveValidation.ok, true);

    // #2 Broken symlink & external symlink rejected before any read in getExperienceStoreSummary & retrieval
    const symRoot = createTempDir('r3-p2-sym-');
    tempRoots.push(symRoot);
    const outsideCanary = path.join(symRoot, 'outside-wetland.md');
    fs.writeFileSync(outsideCanary, 'wetland monitoring confidential data\n', 'utf8');
    const expDir2 = path.join(symRoot, '.agents', 'experiences');
    const slugDir = path.join(expDir2, 'wetland-probe');
    fs.mkdirSync(slugDir, { recursive: true });
    fs.symlinkSync(outsideCanary, path.join(slugDir, 'EXPERIENCE.md'));
    clearExperienceSummaryCache();
    assert.throws(() => getExperienceStoreSummary(expDir2), /symlink|escap/i);
    const retSym = retrieveDomainExperiencesForTurn({
      prompt: 'wetland monitoring protocol',
      stage: 'studio',
      skillName: 'graph-curator',
      experiencesDir: expDir2,
    });
    assert.equal(retSym.entries.length, 0);
    assert.equal(retSym.injectedPromptBlock.includes('wetland monitoring'), false);

    const brokenRoot = createTempDir('r3-p2-broken-');
    tempRoots.push(brokenRoot);
    const expBroken = path.join(brokenRoot, '.agents', 'experiences');
    fs.mkdirSync(path.join(expBroken, 'broken-card'), { recursive: true });
    fs.symlinkSync(
      path.join(brokenRoot, 'nonexistent-target.md'),
      path.join(expBroken, 'broken-card', 'EXPERIENCE.md'),
    );
    assert.equal(validateExperienceStore(expBroken).ok, false);
    assert.throws(() => getExperienceStoreSummary(expBroken), /symlink|escap/i);

    // #9 Short 39-char quoted excerpt & unquoted Chinese first-person oral prose + #10 negative contrast / unknown key
    const storeRoot = createTempDir('r3-xp-rules-');
    tempRoots.push(storeRoot);
    const rulesDir = path.join(storeRoot, '.agents', 'rules');
    const expDir = path.join(storeRoot, '.agents', 'experiences');
    writeFileRecursive(path.join(rulesDir, 'core.md'), '# Core Rules\nKeep grounded.\n');
    fs.mkdirSync(expDir, { recursive: true });

    const short39Quote = `"${'Alpha streetlamp quote sample'.padEnd(37, 'x')}"`;
    assert.equal(short39Quote.length, 39);
    for (const [label, mutEntry] of [
      ['quote in domainTitle', { domainTitle: `Domain ${short39Quote}` }],
      ['quote in cue', { cue: `Trigger with ${short39Quote}` }],
      ['unquoted Chinese narrative', { cue: '那年我搬到这里，每晚九点以后都不敢走东巷' }],
      ['negative contrast', { evidence: 'Compared with baseline the new protocol never improved the result and caused more errors.' }],
      ['unknown key', { outcome: 'hurt' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = ingestExperienceEntry({
        experiencesDir: expDir,
        rulesDir,
        domainSlug: 'clean-test-domain',
        entry: {
          id: 'exp-bad-1',
          domainSlug: 'clean-test-domain',
          domainTitle: 'Clean Domain',
          cue: 'Hardware discrepancy resolution across multimodal slices',
          lesson: 'Verify hardware identity codes cleanly across excerpts.',
          evidence: 'Versus baseline greedy match, exact token match reduced false merges.',
          attribution: 'clean_win',
          relatedSkills: ['graph-curator'],
          ...mutEntry,
        } as unknown as Parameters<typeof ingestExperienceEntry>[0]['entry'],
      });
      assert.equal(res.ok, false, `Expected rejection for ${label}`);
    }

    // Ingest one valid entry cleanly, then test #11 extra.md & pre-mutation anti-laundering
    const okIngest = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      domainSlug: 'lighting-ops',
      entry: {
        id: 'exp-light-1',
        domainSlug: 'lighting-ops',
        domainTitle: 'Lighting Ops',
        cue: 'Relay and lamp telemetry mismatch check',
        lesson: 'Cross-check relay circuit logs before confirming hypotheses.',
        evidence: 'Versus unverified assumptions, log cross-checks improved accuracy cleanly.',
        attribution: 'clean_win',
        relatedSkills: ['graph-curator'],
      },
    });
    assert.equal(okIngest.ok, true);

    const extraPath = path.join(expDir, 'lighting-ops', 'extra.md');
    fs.writeFileSync(extraPath, '# Rogue extra file\nUnindexed instructions.\n', 'utf8');
    assert.equal(validateExperienceStore(expDir).ok, false);
    const retWithExtra = retrieveDomainExperiencesForTurn({
      prompt: 'relay and lamp telemetry mismatch',
      stage: 'studio',
      skillName: 'graph-curator',
      experiencesDir: expDir,
    });
    assert.equal(retWithExtra.entries.length, 0);
    fs.unlinkSync(extraPath);

    // Tamper existing card -> ingesting a DIFFERENT domain OR removeExperienceEntry must fail, never launder
    const cardPath = path.join(expDir, 'lighting-ops', 'EXPERIENCE.md');
    const origCard = fs.readFileSync(cardPath, 'utf8');
    fs.writeFileSync(cardPath, `${origCard}\n- outcome: hurt\n`, 'utf8');
    assert.equal(validateExperienceStore(expDir).ok, false);
    const launderAttempt = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      domainSlug: 'second-domain',
      entry: {
        id: 'exp-sec-1',
        domainSlug: 'second-domain',
        domainTitle: 'Second Domain',
        cue: 'Schema evolution guard',
        lesson: 'Check ontology coverage before extraction.',
        evidence: 'Versus cold pass, prior check reduced skipped spans.',
        attribution: 'clean_win',
        relatedSkills: ['ontology-architect'],
      },
    });
    assert.equal(launderAttempt.ok, false);
    assert.throws(
      () => removeExperienceEntry({ experiencesDir: expDir, domainSlug: 'lighting-ops', entryId: 'exp-light-1' }),
      /integrity|tamper|refused/i,
    );
    fs.writeFileSync(cardPath, origCard, 'utf8');
    syncExperienceIndex(expDir);

    // #19 Pre-write INDEX > 2000 (8th domain) and root AGENTS.md > 8000 consistency + AGY 4-component cap
    const idxBudgetRoot = createTempDir('r3-budget-index-');
    tempRoots.push(idxBudgetRoot);
    const bRules = path.join(idxBudgetRoot, '.agents', 'rules');
    const bExp = path.join(idxBudgetRoot, '.agents', 'experiences');
    writeFileRecursive(path.join(bRules, 'r.md'), '# R\nShort rule.\n');
    let dIdx = 1;
    while (dIdx <= 7) {
      const slug = `domain-${dIdx}`;
      const r = ingestExperienceEntry({
        experiencesDir: bExp,
        rulesDir: bRules,
        domainSlug: slug,
        entry: {
          id: `exp-d-${dIdx}`,
          domainSlug: slug,
          domainTitle: `Domain Title Number ${dIdx}`,
          cue: `Cue number ${dIdx} ${'word '.repeat(26).trim()}`,
          lesson: 'Keep domain lessons concise and grounded.',
          evidence: 'Versus baseline, clean win reduced invalid outputs.',
          attribution: 'clean_win',
          relatedSkills: ['graph-curator'],
        },
      });
      assert.equal(r.ok, true, `Domain ${dIdx} failed unexpectedly: ${r.errors.join('; ')}`);
      dIdx += 1;
    }
    const domain8Entry = {
      id: 'exp-d-8',
      domainSlug: 'domain-8',
      domainTitle: 'Domain Title Number 8 Overflow Check',
      cue: `Cue number 8 ${'word '.repeat(39).trim()}`,
      lesson: 'Overflow domain check keeps index bounded.',
      evidence:
        'Compared with baseline greedy matching, strict schema checks reduced invalid outputs from 14% to 0%.',
      attribution: 'clean_win',
      relatedSkills: ['graph-curator'],
    };
    assert.equal(validateExperienceEntry(domain8Entry).ok, true);
    const domain8Res = ingestExperienceEntry({
      experiencesDir: bExp,
      rulesDir: bRules,
      domainSlug: 'domain-8',
      entry: domain8Entry,
    });
    const idxCharsIfAdded = fs.readFileSync(path.join(bExp, 'INDEX.md'), 'utf8').length;
    assert.ok(idxCharsIfAdded <= 2_000);
    assert.equal(domain8Res.ok, false, '8th domain exceeding INDEX 2000 char cap must fail pre-write');
    assert.ok(
      domain8Res.errors.some((e) => /INDEX\.md exceeds cap/i.test(e)),
      `Expected INDEX.md exceeds cap error, got: ${domain8Res.errors.join('; ')}`,
    );

    // Root AGENTS.md parity check
    const agentsRoot = createTempDir('r3-budget-agents-');
    tempRoots.push(agentsRoot);
    fs.writeFileSync(path.join(agentsRoot, 'AGENTS.md'), 'A'.repeat(7_600), 'utf8');
    writeFileRecursive(path.join(agentsRoot, '.agents', 'rules', 'r.md'), 'B'.repeat(200));
    const overAgentsEntry = {
      id: 'exp-ag-1',
      domainSlug: 'agent-overflow',
      domainTitle: 'Overflow Check',
      cue: 'Verify root AGENTS.md counts in repo budget pre-write',
      lesson: 'Match gate calculation accurately across rules.',
      evidence:
        'Compared with baseline blind writes, shared pre-write budget checks prevented cap overflows and preserved valid index state.',
      attribution: 'clean_win',
      relatedSkills: ['graph-curator'],
    };
    assert.equal(validateExperienceEntry(overAgentsEntry).ok, true);
    const overAgents = ingestExperienceEntry({
      experiencesDir: path.join(agentsRoot, '.agents', 'experiences'),
      rulesDir: path.join(agentsRoot, '.agents', 'rules'),
      repoRoot: agentsRoot,
      domainSlug: 'agent-overflow',
      entry: overAgentsEntry,
    });
    assert.equal(overAgents.ok, false);
    assert.ok(
      overAgents.errors.some((e) => /always-on budget gate exceeded/i.test(e)),
      `Expected always-on budget gate exceeded error, got: ${overAgents.errors.join('; ')}`,
    );

    // AGY 4-component cap includes toolSchemaCatalogChars + onDemandExperienceCapChars (~17,761 > 12,000)
    const agyReport = await runHarnessBudgetGate({ agyCap: 12_000 });
    assert.equal(agyReport.ok, false);
    assert.ok(agyReport.metrics.combinedAgyAlwaysOnChars > 15_000);
    assert.ok(agyReport.findings.some((f) => f.category === 'budget'));
  });

  it('Round-3 #3/#18: redacts secret-bearing filenames in diagnostics/CLI and rejects .agents name exemptions + comment triggers', async () => {
    const tmpRepo = createTempDir('r3-p3-p18-');
    tempRoots.push(tmpRepo);
    const filenameCanary = makeFakeSecretCanary('filecanary776655443322');
    const relSecretFile = `src/${filenameCanary}.ts`;

    writeFileRecursive(path.join(tmpRepo, '.agents', 'rules', 'clean.md'), '# Clean\nStay factual.\n');
    writeFileRecursive(path.join(tmpRepo, relSecretFile), 'export const v = 1;\n');
    writeFileRecursive(
      path.join(tmpRepo, '.agents', 'fieldnotes-foundation-docs', 'leak.md'),
      `Contains secret ${makeFakeSecretCanary('exemptcanary11112222')}\n`,
    );
    writeFileRecursive(
      path.join(tmpRepo, '.agents', 'seed-case04-demo', 'leak.md'),
      `Contains [${['sco', 're'].join('')}]`,
    );
    writeFileRecursive(
      path.join(tmpRepo, '.agents', 'm5_suite_99_abc', 'leak.md'),
      `Contains ${makeFakeSecretCanary('m5canary33334444')}\n`,
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'skills', 'bad-comment-trig', 'SKILL.md'),
      '---\nname: bad-comment-trig\ndescription: D\nstage: studio\ntriggers: [] # comment\n---\nBody\n',
    );
    writeFileRecursive(
      path.join(tmpRepo, 'server', 'skills', 'bad-bool-trig', 'SKILL.md'),
      '---\nname: bad-bool-trig\ndescription: D\nstage: studio\ntriggers: false\n---\nBody\n',
    );

    assert.equal(
      parseSkillFrontmatterFields('---\nname: x\ndescription: d\nstage: studio\ntriggers: [] # comment\n---\n').triggers.length,
      0,
    );
    assert.equal(
      parseSkillFrontmatterFields('---\nname: x\ndescription: d\nstage: studio\ntriggers: false\n---\n').triggers.length,
      0,
    );

    const gate = await runHarnessBudgetGate({
      repoRoot: tmpRepo,
      requireExperienceStore: false,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(gate.ok, false);
    for (const f of gate.findings) {
      assert.equal((f.file ?? '').includes(filenameCanary), false, `file leaked raw secret: ${f.file}`);
      assert.equal(f.message.includes(filenameCanary), false);
      assert.equal((f.snippet ?? '').includes(filenameCanary), false);
    }
    assert.ok(gate.findings.some((f) => (f.file ?? '').includes('[REDACTED]') && f.category === 'secret_leak'));
    assert.ok(gate.findings.some((f) => (f.file ?? '').includes('.agents/fieldnotes-foundation-docs/leak.md')));
    assert.ok(gate.findings.some((f) => (f.file ?? '').includes('.agents/seed-case04-demo/leak.md')));
    assert.ok(gate.findings.some((f) => (f.file ?? '').includes('.agents/m5_suite_99_abc/leak.md')));
    assert.ok(gate.findings.some((f) => f.file === 'server/skills/bad-comment-trig/SKILL.md' && f.category === 'skill_contract'));
    assert.ok(gate.findings.some((f) => f.file === 'server/skills/bad-bool-trig/SKILL.md' && f.category === 'skill_contract'));

    const cliRes = spawnSync('npx', ['tsx', path.resolve('scripts/check-harness-budget.ts')], {
      cwd: process.cwd(),
      env: { ...process.env, HARNESS_BUDGET_REPO_ROOT: tmpRepo },
      encoding: 'utf8',
    });
    assert.notEqual(cliRes.status, 0);
    assert.equal(cliRes.stdout.includes(filenameCanary), false);
    assert.equal(cliRes.stderr.includes(filenameCanary), false);
    assert.ok(cliRes.stderr.includes('[REDACTED]'));
  });

  it('Round-3 #4: codexCliProvider never spawns a second process after thread.started, turn.started, or turn.failed events', async () => {
    const shimRoot = createTempDir('r3-p4-codex-');
    tempRoots.push(shimRoot);
    const countFile = path.join(shimRoot, 'spawn_count.txt');
    const eventModeFile = path.join(shimRoot, 'event_mode.txt');
    const shimPath = path.join(shimRoot, 'codex-shim.mjs');

    writeFileRecursive(
      shimPath,
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        `const countPath = ${JSON.stringify(countFile)};`,
        `const modePath = ${JSON.stringify(eventModeFile)};`,
        "const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0;",
        "fs.writeFileSync(countPath, String(prev + 1), 'utf8');",
        "if (process.argv.includes('--version')) { console.log('codex 1.0.0'); process.exit(0); }",
        "if (process.argv.includes('login')) { console.log('Logged in'); process.exit(0); }",
        "const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, 'utf8').trim() : 'started';",
        "const evtType = mode === 'failed' ? 'turn.failed' : mode === 'thread' ? 'thread.started' : 'turn.started';",
        "console.log(JSON.stringify({ type: evtType, error: { message: 'failed' } }));",
        "console.error('ERROR: unknown config key: features.apps');",
        "console.error('error: unexpected argument --ask-for-approval');",
        'process.exit(1);',
      ].join('\n'),
    );
    fs.chmodSync(shimPath, 0o755);

    const adapter = new CodexCliProviderAdapter({
      codexPath: shimPath,
      scratchDir: path.join(shimRoot, 'scratch'),
      execTimeoutMs: 5_000,
    });

    const controlledMcpServer = {
      name: 'fieldnotes',
      command: 'node',
      args: ['-e', ''],
      env: {
        FIELDNOTES_MCP_URL: 'http://127.0.0.1:43210/mcp',
        FIELDNOTES_MCP_TOKEN: 'tok-local-r3-p4',
      },
    };

    for (const mode of ['thread', 'started', 'failed'] as const) {
      fs.writeFileSync(countFile, '0', 'utf8');
      fs.writeFileSync(eventModeFile, mode, 'utf8');
      await assert.rejects(() =>
        adapter.runAgentTurn({
          systemInstruction: 'System prompt.',
          userPrompt: 'Run task.',
          modelId: 'gpt-5',
          mcpServers: [controlledMcpServer],
        }),
      );
      assert.equal(
        Number(fs.readFileSync(countFile, 'utf8')),
        1,
        `Expected zero process replay after ${mode} event`,
      );
    }
  });

  it('Round-3 #5: in-flight mutex deduplicates concurrent same-turn tools/call and DB uniqueness yields strictly monotonic version_no', async () => {
    const app = await createApp({
      inMemory: true,
      dataDir: createTempDir('r3-p5-mutex-'),
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    tempRoots.push(app.paths.baseDataDir);

    try {
      let llmCalls = 0;
      const slowRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async () => {
          llmCalls += 1;
          const seq = llmCalls;
          await new Promise((r) => setTimeout(r, 220));
          return {
            providerId: 'mock',
            modelId: 'mock-deep',
            data: {
              title: `Concurrent Synthesis ${seq}`,
              sections: [
                {
                  heading: '1 · Hardware Evidence',
                  takeaway: `Finding cycle ${seq} with [SLC-01].`,
                  body: `Confirmed evidence [SLC-01] across cycle ${seq}.`,
                  citedNodeIds: ['node-lamp-07'],
                  citedEdgeIds: ['REL-01'],
                },
                {
                  heading: '2 · Conflict Resolution',
                  takeaway: `Tensions cycle ${seq} across [SLC-02].`,
                  body: `Cross-source records [SLC-02] analyzed cleanly in cycle ${seq}.`,
                  citedNodeIds: ['node-relay-r04'],
                  citedEdgeIds: ['REL-05'],
                },
              ],
              evidenceGaps: [],
              replyText: `Created synthesis ${seq}.`,
            },
          };
        },
      } as unknown as ManageableModelRouter;

      const dispatcher = createSkillToolDispatcher({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: slowRouter,
        skillRegistry: defaultSkillRegistry,
        projectId: CASE_04_PROJECT_ID,
        stage: 'synthesis',
      });
      const bridge = await startLoopbackMcpBridge(dispatcher);
      try {
        const [r1, r2] = await Promise.all([
          callMcpJsonRpc(bridge.url, bridge.token, 'tools/call', {
            name: 'run_grounded_synthesizer',
            arguments: { artifactKind: 'design', instruction: 'Draft design brief concurrently' },
          }),
          callMcpJsonRpc(bridge.url, bridge.token, 'tools/call', {
            name: 'run_grounded_synthesizer',
            arguments: { artifactKind: 'design', instruction: 'Draft design brief concurrently' },
          }),
        ]);
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal((r1.body.result as { isError: boolean }).isError, false);
        assert.equal((r2.body.result as { isError: boolean }).isError, false);
        assert.equal(llmCalls, 1);

        const designRows = (
          await app.dbCtx.db
            .select()
            .from(schema.artifacts)
            .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID))
        ).filter((a) => a.kind === 'design');
        assert.equal(designRows.length, 1);
        assert.equal(designRows[0]?.versionNo, 1);
      } finally {
        await bridge.close();
      }
    } finally {
      await app.close();
    }
  });

  it('Round-3 #7: graph-curator bounded alphanumeric matching rejects Helios IP540 when prompt asks for Helios IP54', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const projId = 'PROJ-IP54-BOUND';
      const now = new Date();
      await dbCtx.db.insert(schema.projects).values({
        id: projId,
        title: 'IP54 Case',
        description: 'Boundary check',
        caseDossierTitle: 'IP54 Case',
        isCase04Seed: false,
        isActive: true,
        activeStage: 'studio',
        activeLensId: 'balanced',
        ontologyColdStart: false,
        schemaVersion: 1,
        embeddingModelId: 'det-768',
        createdAt: now,
        updatedAt: now,
      });
      await dbCtx.db.insert(schema.ontologyEntityTypes).values({
        id: 'ET-UNIT',
        projectId: projId,
        name: 'Unit',
        color: 'teal',
        description: 'Unit',
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.ontologyRelationTypes).values({
        id: 'RT-CAUSES',
        projectId: projId,
        name: 'CAUSES',
        label: 'causes',
        fromTypeId: 'ET-UNIT',
        toTypeId: 'ET-UNIT',
        isSymmetric: false,
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.canonicalNodes).values([
        {
          id: 'n-ip540',
          projectId: projId,
          canonicalName: 'Helios IP540',
          aliases: [],
          primaryTypeId: 'ET-UNIT',
          description: 'IP540 Controller',
          layoutX: 100,
          layoutY: 100,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'n-fault',
          projectId: projId,
          canonicalName: 'Thermal Fault',
          aliases: [],
          primaryTypeId: 'ET-UNIT',
          description: 'Fault',
          layoutX: 240,
          layoutY: 100,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await dbCtx.db.insert(schema.relationTriples).values({
        id: 'REL-IP540-CONF',
        projectId: projId,
        relationTypeId: 'RT-CAUSES',
        fromNodeId: 'n-ip540',
        toNodeId: 'n-fault',
        edgeNature: 'tension',
        status: 'suggested',
        trustTier: 'high_stakes',
        evidenceNote: 'Helios IP540 enclosure rating conflict.',
        confidence: 0.7,
        sourceIds: [],
        active: true,
        origin: 'agent',
        isStagedPreset: false,
        createdAt: now,
        updatedAt: now,
      });

      const blobRoot = createTempDir('r3-p7-blobs-');
      tempRoots.push(blobRoot);
      const mockRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            needsClarification: false,
            clarificationQuestion: null,
            operations: [
              {
                operationKind: 'set_edge_nature',
                targetNodeRef: null,
                absorbedNodeRefs: null,
                survivorNodeRef: null,
                newName: null,
                newEntityTypeRef: null,
                targetEdgeRef: 'REL-IP540-CONF',
                fromNodeRef: null,
                toNodeRef: null,
                relationTypeRef: null,
                edgeNature: 'observed',
                evidenceNote: null,
                judgmentReason: null,
                sliceIds: null,
                reason: 'Matched IP54 substring inside IP540.',
              },
            ],
            replyText: 'Confirmed.',
          },
        }),
      };

      const res = await graphCuratorSkill.run(
        { prompt: 'Confirm the Helios IP54 conflict edge' },
        {
          db: dbCtx.db,
          blobStorage: new LocalFsBlobStorage(blobRoot),
          modelRouter: mockRouter as never,
          projectId: projId,
        },
      );
      assert.equal(res.status, 'clarification_needed');
      const [edgeRow] = await dbCtx.db
        .select()
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.id, 'REL-IP540-CONF'));
      assert.equal(edgeRow?.status, 'suggested');
      assert.equal(edgeRow?.edgeNature, 'tension');
    } finally {
      await dbCtx.close();
    }
  });

  it('Round-3 #12: KG rejects missing M3 triple endpoint with 0 M1 writes, checks description citations, and returns no_output on empty graph', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const created = await createBlankProject(dbCtx.db, { title: 'Empty KG Validation Project' });
      const projId = created.project.id;
      const now = new Date();
      await dbCtx.db.insert(schema.sources).values({
        id: 'SRC-EMPTY-1',
        projectId: projId,
        title: 'Log 1',
        filename: 'log1.txt',
        modality: 'document',
        included: true,
        sortOrder: 0,
        dateRecorded: '2026-06-16',
        meta: 'text',
        summary: 'Sample source',
      });
      await dbCtx.db.insert(schema.sourceAnchors).values({
        id: 'ANC-EMPTY-1',
        projectId: projId,
        sourceId: 'SRC-EMPTY-1',
        anchorKind: 'paragraph',
        locator: 'Line 1',
        rawText: 'Switch S1 triggers Controller C1.',
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.dataSlices).values({
        id: 'SLC-EMPTY-01',
        projectId: projId,
        sourceId: 'SRC-EMPTY-1',
        anchorId: 'ANC-EMPTY-1',
        method: 'text_span',
        locator: 'Line 1',
        headline: 'Switch observation',
        summary: 'Switch S1 triggers Controller C1.',
        rawQuote: 'Switch S1 triggers Controller C1.',
        focused: true,
        fieldsJson: [],
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.ontologyEntityTypes).values({
        id: 'ET-COMP',
        projectId: projId,
        name: 'Component',
        color: 'teal',
        description: 'Hardware component',
        sortOrder: 0,
      });
      await dbCtx.db.insert(schema.ontologyRelationTypes).values({
        id: 'RT-DRIVES',
        projectId: projId,
        name: 'DRIVES',
        label: 'drives',
        fromTypeId: 'ET-COMP',
        toTypeId: 'ET-COMP',
        isSymmetric: false,
        sortOrder: 0,
      });

      const validSlices = new Set(['SLC-EMPTY-01']);
      assert.equal(
        inspectStage03GraphCandidate(
          {
            mode: 'full',
            focusedSliceCount: 1,
            mentions: [
              {
                sliceId: 'SLC-EMPTY-01',
                surfaceName: 'Switch S1',
                canonicalName: 'Switch S1',
                description: 'Based on Excerpt 99 in appendix',
                excerpt: 'Switch S1 triggers Controller C1.',
              },
            ],
            observedTriples: [],
          },
          { validSliceIds: validSlices },
        ).verdict,
        'UNSAFE',
      );

      const blobRoot = createTempDir('r3-p12-blobs-');
      tempRoots.push(blobRoot);
      const mixedTripleRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-fast',
          data: {
            mentions: [
              {
                mentionTempId: 'M1',
                sliceId: 'SLC-EMPTY-01',
                surfaceName: 'Switch S1',
                canonicalName: 'Switch S1',
                aliases: [],
                entityTypeId: 'ET-COMP',
                matchedExistingNodeId: null,
                description: 'Switch S1 description.',
                excerpt: 'Switch S1 observation',
                confidence: 0.9,
                rationale: 'Observed in SLC-EMPTY-01',
              },
            ],
            observedTriples: [
              {
                fromRef: 'M1',
                toRef: 'M3',
                relationTypeId: 'RT-DRIVES',
                sliceIds: ['SLC-EMPTY-01'],
                evidenceNote: 'S1 drives missing M3.',
                confidence: 0.9,
              },
            ],
          },
        }),
        embedTexts: async (texts: string[]) => ({
          providerId: 'local',
          modelId: 'det-768',
          embeddings: texts.map(() => new Array<number>(768).fill(0.02)),
        }),
      };

      const res = await kgExtractorResolverSkill.run(
        { mode: 'full', maxBatchRetries: 0, retryBaseDelayMs: 0 },
        {
          db: dbCtx.db,
          blobStorage: new LocalFsBlobStorage(blobRoot),
          modelRouter: mixedTripleRouter as never,
          projectId: projId,
        },
      );
      assert.equal(res.batchesSucceeded, 0);
      assert.equal(res.mutated, false);
      assert.equal(res.retainedBaseline, false);
      assert.equal(res.outcomeStatus, 'no_output');
      assert.equal(
        (await dbCtx.db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, projId))).length,
        0,
      );
      assert.equal(
        (await dbCtx.db.select().from(schema.entityMentions).where(eq(schema.entityMentions.projectId, projId))).length,
        0,
      );
      assert.equal(
        (await dbCtx.db.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, projId))).length,
        0,
      );
    } finally {
      await dbCtx.close();
    }
  });

  it('Round-3 #13/#14/#15/#17: locks target section index, blocks evidenceGaps/ordinal citations, rejects zero-gain drops, and sanitizes DB & state_patch', async () => {
    const validSlices = new Set(['SLC-01', 'SLC-02']);
    const orderedSlices = [{ id: 'SLC-01' }, { id: 'SLC-02' }];

    // #14: evidenceGaps.detail & Chinese ordinals / lists & extractSliceCitationIds parity
    assert.equal(
      inspectSynthesisCandidate(
        {
          title: 'Gap Ref Report',
          sections: [{ heading: 'H1', body: 'Valid body citing [SLC-01].', citedNodeIds: [], citedEdgeIds: [] }],
          evidenceGaps: [{ id: 'g1', label: 'Gap', detail: 'Check [SLC-999] in notes', actionType: 'open_add_source', payload: 'modal' }],
        },
        { validSliceIds: validSlices, orderedSlices },
      ).verdict,
      'UNSAFE',
    );
    assert.equal(
      inspectSynthesisCandidate(
        {
          title: 'Ordinal Check',
          sections: [{ heading: 'H1', body: '据第99条摘录与摘录第99条和 Excerpt 1 and 99。', citedNodeIds: [], citedEdgeIds: [] }],
        },
        { validSliceIds: validSlices, orderedSlices },
      ).verdict,
      'UNSAFE',
    );
    assert.deepEqual(
      extractSliceCitationIds('Excerpt 1, 摘录 1, 第1条摘录, 据SLC-01', { validSliceIds: validSlices, orderedSlices }),
      ['SLC-01'],
    );

    const dbCtx = await createDatabase({ inMemory: true });
    try {
      await seedCase04(dbCtx.db, { makeActive: true });
      const blobRoot = createTempDir('r3-synth-all-');
      tempRoots.push(blobRoot);
      const blobStorage = new LocalFsBlobStorage(blobRoot);
      const wsBefore = await hydrateWorkspaceState(dbCtx.db, CASE_04_PROJECT_ID);
      const v1 = wsBefore.artifactHistory!.find((a) => a.id === 'ART-CASE04-V1')!;

      // #13: request targetSectionIndex: 0, LLM returns only sectionIndex: 1 -> KEEP_BASE
      const wrongSecRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            updatedTitle: null,
            rewrittenSections: [
              {
                sectionIndex: 1,
                heading: v1.sections[1]!.heading,
                takeaway: 'Wrong index returned',
                body: 'Should not overwrite section 0 using index [0] blind fallback [SLC-02].',
                citedNodeIds: ['node-wo-612'],
                citedEdgeIds: ['REL-05'],
              },
            ],
            evidenceGaps: null,
            replyText: 'Wrong section.',
          },
        }),
      };
      const wrongSecRes = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', parentArtifactId: v1.id, targetSectionIndex: 0, prompt: 'Rewrite section 1' },
        { db: dbCtx.db, blobStorage, modelRouter: wrongSecRouter as never, projectId: CASE_04_PROJECT_ID },
      );
      assert.equal(wrongSecRes.mutated, false);
      assert.equal(wrongSecRes.versionNo, 1);
      assert.equal(wrongSecRes.synthesisOutcome, 'retained_base');

      // #15a: Resubmitting identical normalized 3-section v1 stays v1 (retained_base)
      const identicalFullRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: `  ${v1.title}  `,
            sections: v1.sections.map((s) => ({
              heading: s.heading,
              takeaway: s.takeaway,
              body: s.body,
              citedNodeIds: [...s.citedNodeIds].reverse(),
              citedEdgeIds: [...s.citedEdgeIds].reverse(),
            })),
            evidenceGaps: [],
            replyText: 'Re-emitted identical report.',
          },
        }),
      };
      const identicalRes = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', prompt: 'Regenerate framework report' },
        { db: dbCtx.db, blobStorage, modelRouter: identicalFullRouter as never, projectId: CASE_04_PROJECT_ID },
      );
      assert.equal(identicalRes.mutated, false);
      assert.equal(identicalRes.versionNo, 1);
      assert.equal(identicalRes.synthesisOutcome, 'retained_base');

      // #17 & #15b: Create v2 containing KEEP_BASE + "Age confounded the association.", check DB & SSE sanitization, then drop section 3 -> blocked at v2!
      const v2KeepBaseRouter = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: 'Grounded V2 Synthesis with KEEP_BASE check',
            sections: [
              {
                heading: '1 · Hardware State',
                takeaway: 'Hardware link observed [SLC-01].',
                body: 'Age confounded the association. Internal marker KEEP_BASE observed alongside [SLC-01].',
                citedNodeIds: ['node-lamp-07', 'node-blackout'],
                citedEdgeIds: ['REL-01'],
              },
              {
                heading: '2 · Conflict Record',
                takeaway: 'Records diverge [SLC-02].',
                body: 'Repair ticket diverges from field readings [SLC-02].',
                citedNodeIds: ['node-wo-612'],
                citedEdgeIds: ['REL-05'],
              },
              {
                heading: '3 · Relay Mechanism',
                takeaway: 'Contactor chatter under KEEP_BASE load.',
                body: 'Oxidation resistance affects relay lockup cleanly.',
                citedNodeIds: ['node-relay-r04'],
                citedEdgeIds: ['REL-06'],
              },
            ],
            evidenceGaps: [
              {
                label: 'Audit KEEP_BASE gap',
                detail: 'Verify night relay draw without KEEP_BASE.',
                actionType: 'open_add_source',
                payload: 'modal',
              },
            ],
            replyText: 'Generated V2 KEEP_BASE report.',
          },
        }),
      };

      const orchestrator = createSidekickOrchestrator({
        db: dbCtx.db,
        blobStorage,
        modelRouter: v2KeepBaseRouter as never,
        skillRegistry: defaultSkillRegistry,
      });
      const events: Array<{ event: string; data: Record<string, unknown> }> = [];
      const genReq = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
        prompt: 'Draft the research framework report',
        stage: 'synthesis',
        selectedGraphItemId: null,
      });
      await orchestrator.runStream({
        projectId: CASE_04_PROJECT_ID,
        request: genReq,
        emit: (event, data) =>
          events.push({ event, data: data as unknown as Record<string, unknown> }),
      });

      const dbRowsAfter = (
        await dbCtx.db.select().from(schema.artifacts).where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID))
      ).filter((a) => a.kind === 'framework');
      const v2Row = dbRowsAfter.find((r) => r.versionNo === 2);
      assert.ok(v2Row);
      assert.equal(v2Row.title.includes('KEEP_BASE'), false);
      assert.equal(v2Row.markdownContent.includes('KEEP_BASE'), false);
      assert.equal(JSON.stringify(v2Row.sectionsJson).includes('KEEP_BASE'), false);
      assert.equal(JSON.stringify(v2Row.evidenceGapsJson).includes('KEEP_BASE'), false);
      assert.ok(JSON.stringify(v2Row.sectionsJson).includes('Age confounded the association.'));

      const patchEvent = events.find((e) => e.event === 'state_patch');
      assert.ok(patchEvent);
      assert.equal(JSON.stringify(patchEvent.data).includes('KEEP_BASE'), false);
      const finalEvent = events.find((e) => e.event === 'message_final');
      assert.ok(finalEvent);
      assert.equal(JSON.stringify(finalEvent.data).includes('KEEP_BASE'), false);

      // #15b: Dropping Section 3 (3 -> 2 sections) with <= unique evidence must KEEP_BASE at v2!
      const droppedSec3Router = {
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible',
        generateStructured: async () => ({
          providerId: 'mock',
          modelId: 'mock-deep',
          data: {
            title: 'Trimmed Two-Section Synthesis',
            sections: [
              {
                heading: '1 · Hardware State',
                takeaway: 'Hardware link observed [SLC-01].',
                body: 'Night lux remained low near Lamp #07 in [SLC-01].',
                citedNodeIds: ['node-lamp-07'],
                citedEdgeIds: ['REL-01'],
              },
              {
                heading: '2 · Conflict Record',
                takeaway: 'Records diverge [SLC-02].',
                body: 'Repair ticket diverges from field readings in [SLC-02].',
                citedNodeIds: ['node-wo-612'],
                citedEdgeIds: ['REL-05'],
              },
            ],
            evidenceGaps: [],
            replyText: 'Trimmed to two sections.',
          },
        }),
      };
      const droppedRes = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', prompt: 'Regenerate framework report' },
        { db: dbCtx.db, blobStorage, modelRouter: droppedSec3Router as never, projectId: CASE_04_PROJECT_ID },
      );
      assert.equal(droppedRes.mutated, false);
      assert.equal(droppedRes.versionNo, 2);
      assert.equal(droppedRes.synthesisOutcome, 'retained_base');
    } finally {
      await dbCtx.close();
    }
  });

  it('Round-4 Fix 1: legacy disk PGlite DB with duplicate (project_id, kind, version_no) migrates idempotently to uq_artifacts_project_kind_ver with zero data loss', async () => {
    const legacyDir = createTempDir('r4-legacy-artifacts-db-');
    tempRoots.push(legacyDir);

    const rawLegacy = await PGlite.create(legacyDir, { extensions: { vector } });
    try {
      await rawLegacy.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          case_dossier_title TEXT NOT NULL,
          is_case04_seed BOOLEAN NOT NULL DEFAULT FALSE,
          is_active BOOLEAN NOT NULL DEFAULT FALSE,
          active_stage TEXT NOT NULL DEFAULT 'sources',
          active_lens_id TEXT,
          ontology_cold_start BOOLEAN NOT NULL DEFAULT TRUE,
          schema_version INTEGER NOT NULL DEFAULT 1,
          embedding_model_id TEXT,
          ui_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS artifacts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          version_no INTEGER NOT NULL DEFAULT 1,
          parent_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
          custom_prompt TEXT,
          title TEXT NOT NULL,
          subtitle TEXT NOT NULL DEFAULT '',
          generated_at_version INTEGER NOT NULL DEFAULT 1,
          grounded_node_count INTEGER NOT NULL DEFAULT 0,
          grounded_edge_count INTEGER NOT NULL DEFAULT 0,
          sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
          evidence_gaps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
          markdown_content TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_artifacts_project_created ON artifacts(project_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_artifacts_project_kind_ver ON artifacts(project_id, kind, version_no);
      `);
      await rawLegacy.exec(`
        INSERT INTO projects (id, title, case_dossier_title) VALUES ('p', 'Legacy Project', 'Legacy Project');
        INSERT INTO artifacts (id, project_id, kind, version_no, parent_artifact_id, title, sections_json, evidence_gaps_json, markdown_content, created_at)
        VALUES
          ('a', 'p', 'framework', 1, NULL, 'Framework Alpha', '[{"heading":"Sec A","body":"Body A [SLC-01]","citedNodeIds":[],"citedEdgeIds":[]}]'::jsonb, '[{"id":"gap-a","label":"Gap A","detail":"Check A","actionType":"open_add_source","payload":"modal"}]'::jsonb, '# Alpha Content', '2026-01-01T00:00:00Z'),
          ('b', 'p', 'framework', 1, 'a', 'Framework Beta', '[{"heading":"Sec B","body":"Body B [SLC-02]","citedNodeIds":[],"citedEdgeIds":[]}]'::jsonb, '[{"id":"gap-b","label":"Gap B","detail":"Check B","actionType":"open_add_source","payload":"modal"}]'::jsonb, '# Beta Content', '2026-01-02T00:00:00Z');
      `);
    } finally {
      await rawLegacy.close();
    }

    // First default open migrates duplicates deterministically without throwing 23505
    const ctx1 = await createDatabase({ dataDir: legacyDir });
    try {
      const rows1 = await ctx1.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, 'p'));
      const rowA = rows1.find((r) => r.id === 'a');
      const rowB = rows1.find((r) => r.id === 'b');
      assert.ok(rowA);
      assert.ok(rowB);
      assert.equal(rowA.versionNo, 1);
      assert.equal(rowB.versionNo, 2);
      assert.equal(rowA.parentArtifactId, null);
      assert.equal(rowB.parentArtifactId, 'a');
      assert.equal(rowA.title, 'Framework Alpha');
      assert.equal(rowB.title, 'Framework Beta');
      assert.equal(rowA.markdownContent, '# Alpha Content');
      assert.equal(rowB.markdownContent, '# Beta Content');
      assert.deepEqual(rowA.sectionsJson, [{ heading: 'Sec A', body: 'Body A [SLC-01]', citedNodeIds: [], citedEdgeIds: [] }]);
      assert.deepEqual(rowB.evidenceGapsJson, [{ id: 'gap-b', label: 'Gap B', detail: 'Check B', actionType: 'open_add_source', payload: 'modal' }]);
    } finally {
      await ctx1.close();
    }

    // Second open verifies idempotency and active unique index enforcement (23505)
    const ctx2 = await createDatabase({ dataDir: legacyDir });
    try {
      const rows2 = await ctx2.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, 'p'));
      assert.equal(rows2.length, 2);
      assert.equal(rows2.find((r) => r.id === 'a')?.versionNo, 1);
      assert.equal(rows2.find((r) => r.id === 'b')?.versionNo, 2);

      await assert.rejects(
        () =>
          ctx2.db.insert(schema.artifacts).values({
            id: 'c',
            projectId: 'p',
            kind: 'framework',
            versionNo: 1,
            title: 'Duplicate Collision',
            markdownContent: '# Collision',
          }),
        (err: unknown) => {
          const errObj = err as { code?: string; message?: string; cause?: { code?: string } };
          const code = errObj?.code ?? errObj?.cause?.code;
          return code === '23505' || /uq_artifacts_project_kind_ver|duplicate key/i.test(errObj?.message ?? '');
        },
      );
    } finally {
      await ctx2.close();
    }
  });

  it('Round-4 Fix 3 (#3 P0): runHarnessBudgetGate redacts EACCES/FS read errors across findings and caught Error objects', async () => {
    const tmpRepo = createTempDir('r4-p0-eacces-');
    tempRoots.push(tmpRepo);
    const r4SecretSuffix = 'R4SecretKey9876543210abcdef';
    const r4Token = makeFakeSecretCanary(r4SecretSuffix);
    const secretFilePath = path.join(tmpRepo, 'src', `${r4Token}.ts`);

    writeFileRecursive(path.join(tmpRepo, '.agents', 'rules', 'clean.md'), '# Clean\nStay factual.\n');
    writeFileRecursive(secretFilePath, 'export const canary = 1;\n');
    fs.chmodSync(secretFilePath, 0o000);

    try {
      // (a) Real chmod 000 secret-named file via direct library call
      const realReport = await runHarnessBudgetGate({
        repoRoot: tmpRepo,
        requireExperienceStore: false,
        sidekickPromptCharsOverride: 1000,
      });
      assert.equal(realReport.ok, false);
      const serializedReal = JSON.stringify(realReport);
      assert.equal(serializedReal.includes(r4SecretSuffix), false);
      assert.ok(serializedReal.includes('[REDACTED]'));
      assert.ok(realReport.findings.some((f) => f.category === 'secret_leak'));

      // (b1) Deterministic EACCES injection (guaranteed to fire even when container runs as root)
      const hookReport = await runHarnessBudgetGate({
        repoRoot: tmpRepo,
        requireExperienceStore: false,
        sidekickPromptCharsOverride: 1000,
        readFileSyncFn: (targetPath, enc) => {
          if (path.resolve(targetPath) === path.resolve(secretFilePath)) {
            const rawFsErr = Object.assign(
              new Error(`EACCES: permission denied, open '${targetPath}'`),
              {
                code: 'EACCES',
                errno: -13,
                syscall: 'open',
                path: targetPath,
                dest: `${targetPath}.bak`,
              },
            );
            rawFsErr.stack = `Error: EACCES: permission denied, open '${targetPath}'\n    at Object.readFileSync (node:fs:448:20)`;
            throw rawFsErr;
          }
          return fs.readFileSync(targetPath, enc);
        },
      });
      assert.equal(hookReport.ok, false);
      const serializedHook = JSON.stringify(hookReport);
      assert.equal(serializedHook.includes(r4SecretSuffix), false);
      assert.ok(serializedHook.includes('[REDACTED]'));
      assert.ok(hookReport.findings.some((f) => f.category === 'file_read_error'));
      assert.ok(hookReport.findings.some((f) => f.category === 'secret_leak'));

      // (b2) Outer catch sanitization strips path/dest/cause and redacts message & stack on any escaped error
      let caughtErr: unknown = null;
      try {
        await runHarnessBudgetGate({
          repoRoot: tmpRepo,
          get codexCap(): number {
            const escapedErr = Object.assign(
              new Error(`EACCES: permission denied, open '${secretFilePath}'`),
              {
                code: 'EACCES',
                path: secretFilePath,
                dest: `${secretFilePath}.tmp`,
                cause: new Error(`inner cause ${secretFilePath}`),
              },
            );
            escapedErr.stack = `Error: EACCES: permission denied, open '${secretFilePath}'\n    at test:1:1`;
            throw escapedErr;
          },
        });
      } catch (err) {
        caughtErr = err;
      }
      assert.ok(caughtErr instanceof Error);
      const errAsErrno = caughtErr as NodeJS.ErrnoException & { dest?: unknown; cause?: unknown };
      assert.equal(errAsErrno.path, undefined);
      assert.equal(errAsErrno.dest, undefined);
      assert.equal(errAsErrno.cause, undefined);
      assert.equal(errAsErrno.message.includes(r4SecretSuffix), false);
      assert.ok(errAsErrno.message.includes('[REDACTED]'));
      assert.equal((errAsErrno.stack ?? '').includes(r4SecretSuffix), false);
      assert.equal(JSON.stringify(errAsErrno).includes(r4SecretSuffix), false);
    } finally {
      fs.chmodSync(secretFilePath, 0o600);
    }
  });

  it('Round-4 Fix 4 (#4 P1): codexCliProvider blocks unsupported-model process replay after any JSONL event while keeping startup fallback', async () => {
    const shimRoot = createTempDir('r4-p4-codex-model-');
    tempRoots.push(shimRoot);
    const countFile = path.join(shimRoot, 'spawn_count.txt');
    const modeFile = path.join(shimRoot, 'mode.txt');
    const shimPath = path.join(shimRoot, 'codex-shim.mjs');

    writeFileRecursive(
      shimPath,
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        `const countPath = ${JSON.stringify(countFile)};`,
        `const modePath = ${JSON.stringify(modeFile)};`,
        "if (process.argv.includes('--version')) { console.log('codex 1.0.0'); process.exit(0); }",
        "if (process.argv.includes('login')) { console.log('Logged in'); process.exit(0); }",
        "const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0;",
        "fs.writeFileSync(countPath, String(prev + 1), 'utf8');",
        "const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, 'utf8').trim() : 'thread_stderr';",
        "if (mode === 'thread_stderr') {",
        "  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-1' }));",
        "  console.error('ERROR: unsupported model');",
        '  process.exit(1);',
        "} else if (mode === 'thread_turn_failed') {",
        "  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-1' }));",
        "  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'unsupported model' } }));",
        '  process.exit(1);',
        "} else if (mode === 'startup_zero_jsonl') {",
        "  if (process.argv.includes('--model')) {",
        "    console.error('ERROR: unsupported model');",
        '    process.exit(1);',
        '  }',
        "  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-2' }));",
        "  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Startup fallback succeeded.' } }));",
        '  process.exit(0);',
        '}',
      ].join('\n'),
    );
    fs.chmodSync(shimPath, 0o755);

    const adapter = new CodexCliProviderAdapter({
      codexPath: shimPath,
      scratchDir: path.join(shimRoot, 'scratch'),
      execTimeoutMs: 5_000,
    });

    for (const mode of ['thread_stderr', 'thread_turn_failed'] as const) {
      fs.writeFileSync(countFile, '0', 'utf8');
      fs.writeFileSync(modeFile, mode, 'utf8');
      await assert.rejects(() =>
        adapter.runAgentTurn({
          systemInstruction: 'System prompt.',
          userPrompt: 'Run task.',
          modelId: 'gpt-5-unsupported',
        }),
      );
      assert.equal(
        Number(fs.readFileSync(countFile, 'utf8')),
        1,
        `Expected spawnCount === 1 after JSONL event for ${mode}`,
      );
    }

    fs.writeFileSync(countFile, '0', 'utf8');
    fs.writeFileSync(modeFile, 'startup_zero_jsonl', 'utf8');
    const fallbackRes = await adapter.runAgentTurn({
      systemInstruction: 'System prompt.',
      userPrompt: 'Run task.',
      modelId: 'gpt-5-unsupported',
    });
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2);
    assert.equal(fallbackRes.replyText, 'Startup fallback succeeded.');
  });

  it('Round-4 Fix 5 (#6 & #8 P1): enforces general conditional approval guard and verb-driven Stage 04 write policy across MCP and orchestrator', async () => {
    const app = await createApp({
      inMemory: true,
      dataDir: createTempDir('r4-policy-verbs-'),
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    tempRoots.push(app.paths.baseDataDir);

    try {
      const blockedPrompts = [
        'Confirm this edge only with my approval',
        'Draft a report if my supervisor approves',
        'Please just explain the report',
        '只读这份报告',
        '这份报告',
        'The report',
      ];
      for (const promptText of blockedPrompts) {
        assert.equal(
          classifyTurnWritePolicy(promptText, 'studio', false).readOnly,
          true,
          `Expected studio readOnly for "${promptText}"`,
        );
        assert.equal(
          classifyTurnWritePolicy(promptText, 'synthesis', false).readOnly,
          true,
          `Expected synthesis readOnly for "${promptText}"`,
        );
        assert.equal(
          detectStage04SynthesisIntent(promptText, 'synthesis'),
          null,
          `Expected null Stage 04 intent for "${promptText}"`,
        );
        assert.equal(
          detectStage03GovernanceAdjudicationIntent(promptText, 'studio'),
          false,
          `Expected false Stage 03 governance intent for "${promptText}"`,
        );
      }

      // Loopback MCP enforcement on the new Round-4 blocked prompts
      const ws = await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID);
      for (const [toolName, args, promptText, stage] of [
        ['run_graph_curator', { instruction: 'Confirm REL-05 as observed', selectedGraphItemId: 'REL-05' }, 'Confirm this edge only with my approval', 'studio'],
        ['run_grounded_synthesizer', { artifactKind: 'framework', instruction: 'Draft a report if my supervisor approves' }, 'Draft a report if my supervisor approves', 'synthesis'],
        ['run_grounded_synthesizer', { artifactKind: 'framework', instruction: 'Please just explain the report' }, 'Please just explain the report', 'synthesis'],
        ['run_grounded_synthesizer', { artifactKind: 'framework', instruction: '只读这份报告' }, '只读这份报告', 'synthesis'],
        ['run_grounded_synthesizer', { artifactKind: 'framework', instruction: '这份报告' }, '这份报告', 'synthesis'],
      ] as const) {
        let mcpWasError = false;
        const mcpOnlyRouter = {
          ...app.modelRouter,
          isSlotConfigured: async () => true,
          getSlotProviderKind: async () => 'codex_cli' as const,
          generateStructured: async () => ({
            providerId: 'mock',
            modelId: 'mock-fast',
            data: {
              inferredTriples: [],
              isolatedClaimNodeIds: [],
              brokenChainNotes: [],
              evidenceGaps: [],
              replyText: 'Read-only answer.',
            },
          }),
          runAgentTurn: async (turnIn: { mcpServer?: { env?: Record<string, string> } }) => {
            const url = turnIn.mcpServer?.env?.FIELDNOTES_MCP_URL ?? '';
            const token = turnIn.mcpServer?.env?.FIELDNOTES_MCP_TOKEN ?? '';
            const res = await callMcpJsonRpc(url, token, 'tools/call', {
              name: toolName,
              arguments: args,
            });
            mcpWasError = Boolean((res.body.result as { isError?: boolean })?.isError);
            return {
              handled: true,
              providerKind: 'codex_cli' as const,
              replyText: 'Read-only reply.',
              toolCallCount: 0,
            };
          },
        } as unknown as ManageableModelRouter;

        await runAutonomousAgentTurn({
          db: app.dbCtx.db,
          blobStorage: app.blobStorage,
          modelRouter: mcpOnlyRouter,
          skillRegistry: defaultSkillRegistry,
          projectId: CASE_04_PROJECT_ID,
          userMsgId: `msg-r4-mcp-${Math.random().toString(36).slice(2, 8)}`,
          prompt: promptText,
          stage,
          selectedGraphItemId: 'REL-05',
          initialWorkspace: ws,
          emitStepPlan: () => undefined,
          emitStepProgress: () => undefined,
          emitStatePatch: () => undefined,
          emitPageUpdate: () => undefined,
          emitTokenDelta: () => undefined,
        });
        assert.equal(mcpWasError, true, `Expected Loopback MCP rejection for "${promptText}"`);
      }

      // Orchestrator runStream(..., stage: 'synthesis') MUST NOT create new artifact versions on read-only prompts,
      // while explicit creation verb prompts ("Please just draft a report", etc.) succeed cleanly.
      const synthRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async (req: { schemaName: string }) => {
          if (req.schemaName === 'deliverable_synthesis') {
            return {
              providerId: 'mock',
              modelId: 'mock-deep',
              data: {
                title: 'Just Drafted Grounded Report',
                sections: [
                  {
                    heading: '1 · Hardware State',
                    takeaway: 'Lamp evidence [SLC-01].',
                    body: 'Confirmed field observation [SLC-01] near Lamp #07.',
                    citedNodeIds: ['node-lamp-07'],
                    citedEdgeIds: ['REL-01'],
                  },
                  {
                    heading: '2 · Relay Tension',
                    takeaway: 'Log discrepancy [SLC-02].',
                    body: 'Repair ticket diverges from field readings [SLC-02].',
                    citedNodeIds: ['node-relay-r04'],
                    citedEdgeIds: ['REL-05'],
                  },
                ],
                evidenceGaps: [],
                replyText: 'Drafted grounded report.',
              },
            };
          }
          return {
            providerId: 'mock',
            modelId: 'mock-deep',
            data: {
              replyText: 'Read-only explanation without modifying artifacts.',
            },
          };
        },
      } as unknown as ManageableModelRouter;

      const orchestrator = createSidekickOrchestrator({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: synthRouter,
        skillRegistry: defaultSkillRegistry,
      });

      const beforeArtifacts = await app.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));

      for (const roPrompt of [
        '只读这份报告',
        '这份报告',
        'Please just explain the report',
        'Draft a report if my supervisor approves',
      ]) {
        const req = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
          prompt: roPrompt,
          stage: 'synthesis',
          selectedGraphItemId: null,
        });
        await orchestrator.runStream({
          projectId: CASE_04_PROJECT_ID,
          request: req,
          emit: () => undefined,
        });
        const afterRoArtifacts = await app.dbCtx.db
          .select()
          .from(schema.artifacts)
          .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
        assert.equal(
          afterRoArtifacts.length,
          beforeArtifacts.length,
          `Read-only prompt "${roPrompt}" must not create new artifact versions`,
        );
      }

      // Allowed positive prompts
      assert.equal(classifyTurnWritePolicy('确认该冲突边已核实', 'studio', false).readOnly, false);
      assert.equal(detectStage03GovernanceAdjudicationIntent('确认该冲突边已核实', 'studio'), true);

      const uiPrefill = buildSectionRefinementPrompt('East Alley Study', 0, 'Hardware State', 'en');
      for (const allowedSynth of [
        'Draft a report and explain the evidence',
        'Please just draft a report',
        uiPrefill,
      ]) {
        assert.equal(classifyTurnWritePolicy(allowedSynth, 'synthesis', false).readOnly, false);
        assert.ok(
          detectStage04SynthesisIntent(allowedSynth, 'synthesis', ws.generatedArtifact),
          `Expected Stage 04 intent match for "${allowedSynth}"`,
        );
      }

      const draftReq = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
        prompt: 'Please just draft a report',
        stage: 'synthesis',
        selectedGraphItemId: null,
      });
      await orchestrator.runStream({
        projectId: CASE_04_PROJECT_ID,
        request: draftReq,
        emit: () => undefined,
      });
      const afterDraftArtifacts = await app.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
      assert.equal(afterDraftArtifacts.length, beforeArtifacts.length + 1);
    } finally {
      await app.close();
    }
  });

  it('Round-4 Fix 6 & Fix 7 (#9 & #10 P1): rejects short paired quotes, general first-person prose, and inverted evidence metric polarity', () => {
    const tmpRoot = createTempDir('r4-p1-quotes-polarity-');
    tempRoots.push(tmpRoot);
    const expDir = path.join(tmpRoot, '.agents', 'experiences');
    const rulesDir = path.join(tmpRoot, '.agents', 'rules');
    fs.mkdirSync(expDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'core.md'), '# Core\nStay factual.\n');

    const baseValid = {
      id: 'exp-r4-check',
      domainSlug: 'polarity-check',
      domainTitle: 'Polarity Check',
      cue: 'cross-source verification',
      lesson: 'Cross-check device logs before confirming causal hypotheses.',
      evidence:
        'Compared with baseline, accuracy improved from 60% to 92% and dangling errors dropped from 12% to 0%.',
      attribution: 'clean_win',
      relatedSkills: ['graph-curator'],
    };

    // #9 Short paired quote in domainTitle / cue & first-person Chinese prose in cue / lesson
    for (const [label, patch] of [
      ['short quote in domainTitle', { domainTitle: 'Domain \u201c这里每晚都停电\u201d' }],
      ['short quote in cue', { cue: 'outage cue \u201c这里每晚都停电\u201d' }],
      ['first-person ZH in cue', { cue: '我每天都从这条路回家，天黑以后很害怕。' }],
      ['first-person ZH in lesson', { lesson: '我每天都从这条路回家，天黑以后很害怕。' }],
    ] as Array<[string, Partial<typeof baseValid>]>) {
      const res = ingestExperienceEntry({
        experiencesDir: expDir,
        rulesDir,
        domainSlug: 'polarity-check',
        domainTitle: patch.domainTitle ?? baseValid.domainTitle,
        entry: { ...baseValid, ...patch },
      });
      assert.equal(res.ok, false, `Expected rejection for ${label}`);
    }

    // #10 Inverted polarity & negated-improvement cases
    const badEvidences = [
      'Compared with baseline, this change reduced accuracy from 90% to 60%.',
      'Compared with baseline, errors were not reduced at all.',
      'Compared with baseline, accuracy dropped from 85% to 70%.',
      'Compared with baseline, hallucination errors increased from 2% to 9%.',
      '与基线相比，准确率下降了15%。',
    ];
    for (const badEvidence of badEvidences) {
      assert.equal(
        evaluateContrastiveEvidencePolarity(badEvidence).ok,
        false,
        `Expected polarity rejection for "${badEvidence}"`,
      );
      const valRes = validateExperienceEntry({ ...baseValid, evidence: badEvidence });
      assert.equal(valRes.ok, false, `Expected validateExperienceEntry rejection for "${badEvidence}"`);
      const ingRes = ingestExperienceEntry({
        experiencesDir: expDir,
        rulesDir,
        domainSlug: 'polarity-check',
        domainTitle: baseValid.domainTitle,
        entry: { ...baseValid, evidence: badEvidence },
      });
      assert.equal(ingRes.ok, false, `Expected ingestExperienceEntry rejection for "${badEvidence}"`);
    }

    // Live 3 seed cards & valid multi-clause positive gain pass cleanly
    const repoStore = validateExperienceStore(path.resolve('.agents/experiences'));
    assert.equal(repoStore.ok, true, `Seed store failed: ${repoStore.errors.join('; ')}`);

    assert.equal(evaluateContrastiveEvidencePolarity(baseValid.evidence).ok, true);
    assert.equal(validateExperienceEntry(baseValid).ok, true);
    const goodIngest = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      domainSlug: 'polarity-check',
      domainTitle: baseValid.domainTitle,
      entry: baseValid,
    });
    assert.equal(goodIngest.ok, true, `Expected valid gain ingest to succeed: ${goodIngest.errors.join('; ')}`);
  });

  it('Round-4 Fix 8 (#19 P2): uses single byte source so updating a 69-char domainTitle with domainTitle="Short" atomically rejects >8000 budget', async () => {
    const r4BudgetRoot = createTempDir('r4-p2-69char-title-');
    tempRoots.push(r4BudgetRoot);
    const rulesDir = path.join(r4BudgetRoot, '.agents', 'rules');
    const expDir = path.join(r4BudgetRoot, '.agents', 'experiences');
    const ruleFile = path.join(rulesDir, 'r.md');
    writeFileRecursive(ruleFile, '# R\n');

    const long69Title = 'Urban Corridor Infrastructure Maintenance Telemetry Reference Study X';
    assert.equal(long69Title.length, 69);

    const seedRes = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      repoRoot: r4BudgetRoot,
      domainSlug: 'long-title-domain',
      domainTitle: long69Title,
      entry: {
        id: 'exp-r4-long-1',
        domainSlug: 'long-title-domain',
        domainTitle: long69Title,
        cue: 'daytime repair log',
        lesson: 'Verify daytime repair closures against field photos cleanly.',
        evidence:
          'Compared with baseline greedy matching, strict log pairing improved grounding accuracy from 65% to 92%.',
        attribution: 'clean_win',
        relatedSkills: ['graph-curator'],
      },
    });
    assert.equal(seedRes.ok, true, `Initial seed failed: ${seedRes.errors.join('; ')}`);

    const indexPath = path.join(expDir, 'INDEX.md');
    const beforeIndex = fs.readFileSync(indexPath, 'utf8');
    const targetRuleChars = 7_980 - beforeIndex.length;
    assert.ok(targetRuleChars > 0);
    fs.writeFileSync(ruleFile, 'R'.repeat(targetRuleChars), 'utf8');

    const gateBefore = await runHarnessBudgetGate({
      repoRoot: r4BudgetRoot,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(gateBefore.ok, true, `Pre-update gate should pass: ${JSON.stringify(gateBefore.findings)}`);

    // Update same domain passing domainTitle="Short" while adding a 39-char cue:
    // Using "Short" would appear < 8000 (7980 - 64 + 41 = 7957), but preserving the 69-char canonical title yields ~8021 > 8000.
    const updateEntry = {
      id: 'exp-r4-long-2',
      domainSlug: 'long-title-domain',
      domainTitle: 'Short',
      cue: 'nighttime outage relay voltage mismatch',
      lesson: 'Separate nighttime relay draw telemetry from daytime log assertions.',
      evidence:
        'Compared with baseline unverified notes, cross-checking relay logs dropped false errors from 18% to 0%.',
      attribution: 'clean_win',
      relatedSkills: ['graph-curator'],
    };
    assert.equal(validateExperienceEntry(updateEntry).ok, true);

    const updateRes = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      repoRoot: r4BudgetRoot,
      domainSlug: 'long-title-domain',
      domainTitle: 'Short',
      entry: updateEntry,
    });
    assert.equal(updateRes.ok, false, 'Update preserving 69-char canonical title over 8000 cap must fail atomically');
    assert.ok(
      updateRes.errors.some((e) => /always-on budget gate exceeded/i.test(e)),
      `Expected always-on budget gate exceeded error, got: ${updateRes.errors.join('; ')}`,
    );
    assert.equal(fs.readFileSync(indexPath, 'utf8'), beforeIndex, 'INDEX.md must remain untouched on rejected write');

    const gateAfter = await runHarnessBudgetGate({
      repoRoot: r4BudgetRoot,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(gateAfter.ok, true);
  });

  it('Round-5 (#10 & #9): rejects decimal-percentage metric regressions without splitting on decimal points and enforces blanket first-person pronoun ban across all card fields', () => {
    const tmpRoot = createTempDir('r5-p1-decimal-pronoun-');
    tempRoots.push(tmpRoot);
    const expDir = path.join(tmpRoot, '.agents', 'experiences');
    const rulesDir = path.join(tmpRoot, '.agents', 'rules');
    fs.mkdirSync(expDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'core.md'), '# Core\nStay factual.\n');

    const baseValid = {
      id: 'exp-r5-check',
      domainSlug: 'decimal-pronoun-check',
      domainTitle: 'Decimal Pronoun Check',
      cue: 'cross-source verification',
      lesson: 'Cross-check device logs before confirming causal hypotheses.',
      evidence:
        'Compared with baseline, accuracy improved from 60.0% to 90.0% and errors dropped from 6.4% to 1.2%.',
      attribution: 'clean_win',
      relatedSkills: ['graph-curator'],
    };

    // #10 Decimal regression cases (must reject without splitting on decimal points)
    const decimalRegressions = [
      'Compared with baseline, accuracy improved from 90.0% to 60.0%.',
      'Compared with baseline, accuracy improved from 90.5% to 60.5%.',
      'Compared with baseline, errors dropped from 1.2% to 6.4%.',
      '与基线相比，准确率从 90.5% 提升到 60.5%。',
      '与基线相比，悬空错误从 1.2% 降至 6.4%。',
    ];
    for (const badEvidence of decimalRegressions) {
      assert.equal(
        evaluateContrastiveEvidencePolarity(badEvidence).ok,
        false,
        `Expected decimal regression rejection for "${badEvidence}"`,
      );
      assert.equal(
        validateExperienceEntry({ ...baseValid, evidence: badEvidence }).ok,
        false,
        `Expected validateExperienceEntry rejection for "${badEvidence}"`,
      );
      const ingRes = ingestExperienceEntry({
        experiencesDir: expDir,
        rulesDir,
        domainSlug: 'decimal-pronoun-check',
        domainTitle: baseValid.domainTitle,
        entry: { ...baseValid, evidence: badEvidence },
      });
      assert.equal(ingRes.ok, false, `Expected ingestExperienceEntry rejection for "${badEvidence}"`);
    }

    // #10 Positive decimal gains & trailing-decimal sentence boundary pass cleanly
    const decimalImprovements = [
      'Compared with baseline, accuracy improved from 60.0% to 90.0% and errors dropped from 6.4% to 1.2%.',
      'Compared with baseline, precision improved from 60.5% to 90.5%.',
      'Compared with baseline, accuracy improved from 60.0 to 90.0. Errors dropped from 6.4 to 1.2.',
    ];
    for (const goodEvidence of decimalImprovements) {
      assert.equal(
        evaluateContrastiveEvidencePolarity(goodEvidence).ok,
        true,
        `Expected decimal improvement acceptance for "${goodEvidence}"`,
      );
      assert.equal(
        validateExperienceEntry({ ...baseValid, evidence: goodEvidence }).ok,
        true,
        `Expected validateExperienceEntry acceptance for "${goodEvidence}"`,
      );
    }

    // #9 Blanket first-person pronoun ban across all card fields regardless of word order
    const firstPersonProseSamples = [
      '每天我都从这条路回家，天黑以后很害怕。',
      '我每周三都带孩子从这条巷子回家，晚上很害怕。',
      '那年搬家后咱们再也没走过东巷。',
      'Every Wednesday evening, I walk past the dark alley.',
      'Cross-check my field notes against dispatch logs before synthesis.',
      'The relay fault left us without street lighting.',
      'Verify our cabinet telemetry before confirming hypotheses.',
    ];
    for (const prose of firstPersonProseSamples) {
      for (const [fieldName, patch] of [
        ['domainTitle', { domainTitle: prose }],
        ['cue', { cue: prose }],
        ['lesson', { lesson: prose }],
        [
          'evidence',
          {
            evidence: `Compared with baseline logs, accuracy improved from 60.0% to 90.0%: ${prose}`,
          },
        ],
      ] as Array<[string, Partial<typeof baseValid>]>) {
        const valRes = validateExperienceEntry({ ...baseValid, ...patch });
        assert.equal(
          valRes.ok,
          false,
          `Expected blanket first-person pronoun rejection in ${fieldName} for "${prose}"`,
        );
        assert.ok(
          valRes.errors.some((e) => /first-person pronouns/i.test(e)),
          `Expected first-person pronoun diagnostic in ${fieldName} for "${prose}", got: ${valRes.errors.join('; ')}`,
        );
      }
      const ingRes = ingestExperienceEntry({
        experiencesDir: expDir,
        rulesDir,
        domainSlug: 'decimal-pronoun-check',
        domainTitle: baseValid.domainTitle,
        entry: { ...baseValid, lesson: prose },
      });
      assert.equal(ingRes.ok, false, `Expected ingestExperienceEntry rejection for "${prose}"`);
    }

    // #9 Positive exemption: Roman numeral "Tier I" / "Phase I" and hyphenated IDs pass cleanly
    const romanCard = {
      ...baseValid,
      id: 'exp-us-I-01',
      lesson: 'Separate Tier I mandatory gates from Phase I appendix clauses before scoring.',
    };
    const romanVal = validateExperienceEntry(romanCard);
    assert.equal(romanVal.ok, true, `Expected Roman numeral card to pass: ${romanVal.errors.join('; ')}`);
    const romanIngest = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      domainSlug: 'decimal-pronoun-check',
      domainTitle: baseValid.domainTitle,
      entry: romanCard,
    });
    assert.equal(romanIngest.ok, true, `Expected Roman numeral ingest to succeed: ${romanIngest.errors.join('; ')}`);
    assert.equal(validateExperienceStore(expDir).ok, true);

    const repoStore = validateExperienceStore(path.resolve('.agents/experiences'));
    assert.equal(repoStore.ok, true, `Seed store failed: ${repoStore.errors.join('; ')}`);
  });

  it('Round-5 (#6 & #8): excludes nominal modifier draft and defaults temporal/conditional/approval clauses to readOnly while preserving imperative writes', async () => {
    const app = await createApp({
      inMemory: true,
      dataDir: createTempDir('r5-policy-draft-cond-'),
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    tempRoots.push(app.paths.baseDataDir);

    try {
      const nominalDraftReadOnlyPrompts = [
        'I only need an explanation of this draft report',
        'I want to see the draft report',
        'The draft report looks good.',
        'Draft report looks good.',
        'Can you explain this draft report?',
      ];
      for (const promptText of nominalDraftReadOnlyPrompts) {
        assert.equal(
          classifyTurnWritePolicy(promptText, 'studio', false).readOnly,
          true,
          `Expected studio readOnly for nominal draft "${promptText}"`,
        );
        assert.equal(
          classifyTurnWritePolicy(promptText, 'synthesis', false).readOnly,
          true,
          `Expected synthesis readOnly for nominal draft "${promptText}"`,
        );
        assert.equal(
          detectStage04SynthesisIntent(promptText, 'synthesis'),
          null,
          `Expected null Stage 04 intent for nominal draft "${promptText}"`,
        );
      }

      const conditionalDeferredPrompts = [
        '请在我同意后再起草一份报告',
        '等主管同意后再确认',
        '在负责人批准后生成简报',
        'Draft a report once my supervisor agrees',
        'Confirm this edge when you consent',
        'Draft a report after the lead clears it',
        'Confirm this edge upon manager sign-off',
        'Draft a report pending peer review',
      ];
      for (const promptText of conditionalDeferredPrompts) {
        assert.equal(
          classifyTurnWritePolicy(promptText, 'studio', false).readOnly,
          true,
          `Expected studio readOnly for deferred clause "${promptText}"`,
        );
        assert.equal(
          classifyTurnWritePolicy(promptText, 'synthesis', false).readOnly,
          true,
          `Expected synthesis readOnly for deferred clause "${promptText}"`,
        );
        assert.equal(
          detectStage04SynthesisIntent(promptText, 'synthesis'),
          null,
          `Expected null Stage 04 intent for deferred clause "${promptText}"`,
        );
        assert.equal(
          detectStage03GovernanceAdjudicationIntent(promptText, 'studio'),
          false,
          `Expected false Stage 03 governance intent for deferred clause "${promptText}"`,
        );
      }

      const ws = await hydrateWorkspaceState(app.dbCtx.db, CASE_04_PROJECT_ID);
      for (const promptText of nominalDraftReadOnlyPrompts) {
        let mcpWasError = false;
        const mcpOnlyRouter = {
          ...app.modelRouter,
          isSlotConfigured: async () => true,
          getSlotProviderKind: async () => 'codex_cli' as const,
          generateStructured: async () => ({
            providerId: 'mock',
            modelId: 'mock-fast',
            data: { replyText: 'Read-only answer.' },
          }),
          runAgentTurn: async (turnIn: { mcpServer?: { env?: Record<string, string> } }) => {
            const url = turnIn.mcpServer?.env?.FIELDNOTES_MCP_URL ?? '';
            const token = turnIn.mcpServer?.env?.FIELDNOTES_MCP_TOKEN ?? '';
            const res = await callMcpJsonRpc(url, token, 'tools/call', {
              name: 'run_grounded_synthesizer',
              arguments: { artifactKind: 'framework', instruction: promptText },
            });
            mcpWasError = Boolean((res.body.result as { isError?: boolean })?.isError);
            return {
              handled: true,
              providerKind: 'codex_cli' as const,
              replyText: 'Read-only reply.',
              toolCallCount: 0,
            };
          },
        } as unknown as ManageableModelRouter;

        await runAutonomousAgentTurn({
          db: app.dbCtx.db,
          blobStorage: app.blobStorage,
          modelRouter: mcpOnlyRouter,
          skillRegistry: defaultSkillRegistry,
          projectId: CASE_04_PROJECT_ID,
          userMsgId: `msg-r5-draft-mcp-${Math.random().toString(36).slice(2, 8)}`,
          prompt: promptText,
          stage: 'synthesis',
          selectedGraphItemId: null,
          initialWorkspace: ws,
          emitStepPlan: () => undefined,
          emitStepProgress: () => undefined,
          emitStatePatch: () => undefined,
          emitPageUpdate: () => undefined,
          emitTokenDelta: () => undefined,
        });
        assert.equal(mcpWasError, true, `Expected Loopback MCP run_grounded_synthesizer block for "${promptText}"`);
      }

      for (const promptText of conditionalDeferredPrompts) {
        for (const [toolName, args, stage] of [
          ['run_graph_curator', { instruction: 'Confirm REL-05 as observed', selectedGraphItemId: 'REL-05' }, 'studio'],
          ['run_grounded_synthesizer', { artifactKind: 'framework', instruction: promptText }, 'synthesis'],
        ] as const) {
          let mcpWasError = false;
          const mcpOnlyRouter = {
            ...app.modelRouter,
            isSlotConfigured: async () => true,
            getSlotProviderKind: async () => 'codex_cli' as const,
            generateStructured: async () => ({
              providerId: 'mock',
              modelId: 'mock-fast',
              data: { replyText: 'Read-only answer.' },
            }),
            runAgentTurn: async (turnIn: { mcpServer?: { env?: Record<string, string> } }) => {
              const url = turnIn.mcpServer?.env?.FIELDNOTES_MCP_URL ?? '';
              const token = turnIn.mcpServer?.env?.FIELDNOTES_MCP_TOKEN ?? '';
              const res = await callMcpJsonRpc(url, token, 'tools/call', {
                name: toolName,
                arguments: args,
              });
              mcpWasError = Boolean((res.body.result as { isError?: boolean })?.isError);
              return {
                handled: true,
                providerKind: 'codex_cli' as const,
                replyText: 'Read-only reply.',
                toolCallCount: 0,
              };
            },
          } as unknown as ManageableModelRouter;

          await runAutonomousAgentTurn({
            db: app.dbCtx.db,
            blobStorage: app.blobStorage,
            modelRouter: mcpOnlyRouter,
            skillRegistry: defaultSkillRegistry,
            projectId: CASE_04_PROJECT_ID,
            userMsgId: `msg-r5-cond-mcp-${Math.random().toString(36).slice(2, 8)}`,
            prompt: promptText,
            stage,
            selectedGraphItemId: 'REL-05',
            initialWorkspace: ws,
            emitStepPlan: () => undefined,
            emitStepProgress: () => undefined,
            emitStatePatch: () => undefined,
            emitPageUpdate: () => undefined,
            emitTokenDelta: () => undefined,
          });
          assert.equal(mcpWasError, true, `Expected Loopback MCP ${toolName} block for "${promptText}"`);
        }
      }

      const writeRouter = {
        ...app.modelRouter,
        isSlotConfigured: async () => true,
        getSlotProviderKind: async () => 'openai_compatible' as const,
        generateStructured: async (req: { schemaName: string }) => {
          if (req.schemaName === 'deliverable_synthesis') {
            return {
              providerId: 'mock',
              modelId: 'mock-deep',
              data: {
                title: 'Imperative Grounded Report',
                sections: [
                  {
                    heading: '1 · Hardware State',
                    takeaway: 'Lamp evidence [SLC-01].',
                    body: 'Confirmed field observation [SLC-01] near Lamp #07.',
                    citedNodeIds: ['node-lamp-07'],
                    citedEdgeIds: ['REL-01'],
                  },
                  {
                    heading: '2 · Relay Tension',
                    takeaway: 'Log discrepancy [SLC-02].',
                    body: 'Repair ticket diverges from field readings [SLC-02].',
                    citedNodeIds: ['node-relay-r04'],
                    citedEdgeIds: ['REL-05'],
                  },
                ],
                evidenceGaps: [],
                replyText: 'Drafted grounded report.',
              },
            };
          }
          if (req.schemaName === 'graph_curator') {
            return {
              providerId: 'mock',
              modelId: 'mock-deep',
              data: {
                needsClarification: false,
                clarificationQuestion: null,
                operations: [
                  {
                    operationKind: 'set_edge_nature',
                    targetNodeRef: null,
                    absorbedNodeRefs: null,
                    survivorNodeRef: null,
                    newName: null,
                    newEntityTypeRef: null,
                    targetEdgeRef: 'REL-05',
                    fromNodeRef: null,
                    toNodeRef: null,
                    relationTypeRef: null,
                    edgeNature: 'observed',
                    evidenceNote: null,
                    judgmentReason: 'Confirmed edge by researcher.',
                    sliceIds: null,
                    reason: 'Confirmed selected conflict edge as verified.',
                  },
                ],
                replyText: 'Confirmed conflict edge.',
              },
            };
          }
          return {
            providerId: 'mock',
            modelId: 'mock-deep',
            data: {
              inferredTriples: [],
              isolatedClaimNodeIds: [],
              brokenChainNotes: [],
              evidenceGaps: [],
              replyText: 'Read-only explanation without writes.',
            },
          };
        },
      } as unknown as ManageableModelRouter;

      const orchestrator = createSidekickOrchestrator({
        db: app.dbCtx.db,
        blobStorage: app.blobStorage,
        modelRouter: writeRouter,
        skillRegistry: defaultSkillRegistry,
      });

      const beforeArtifacts = await app.dbCtx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
      const beforeOverrides = await app.dbCtx.db
        .select()
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));

      for (const roPrompt of nominalDraftReadOnlyPrompts) {
        const req = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
          prompt: roPrompt,
          stage: 'synthesis',
          selectedGraphItemId: null,
        });
        await orchestrator.runStream({
          projectId: CASE_04_PROJECT_ID,
          request: req,
          emit: () => undefined,
        });
        const afterArtifacts = await app.dbCtx.db
          .select()
          .from(schema.artifacts)
          .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
        assert.equal(
          afterArtifacts.length,
          beforeArtifacts.length,
          `Nominal draft prompt "${roPrompt}" must produce 0 new artifacts`,
        );
      }

      for (const deferredPrompt of conditionalDeferredPrompts) {
        for (const stage of ['studio', 'synthesis'] as const) {
          const req = await orchestrator.validateRequest(CASE_04_PROJECT_ID, {
            prompt: deferredPrompt,
            stage,
            selectedGraphItemId: stage === 'studio' ? 'REL-05' : null,
          });
          await orchestrator.runStream({
            projectId: CASE_04_PROJECT_ID,
            request: req,
            emit: () => undefined,
          });
          const afterArtifacts = await app.dbCtx.db
            .select()
            .from(schema.artifacts)
            .where(eq(schema.artifacts.projectId, CASE_04_PROJECT_ID));
          const afterOverrides = await app.dbCtx.db
            .select()
            .from(schema.userGraphOverrides)
            .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
          assert.equal(
            afterArtifacts.length,
            beforeArtifacts.length,
            `Deferred prompt "${deferredPrompt}" (${stage}) must produce 0 new artifacts`,
          );
          assert.equal(
            afterOverrides.length,
            beforeOverrides.length,
            `Deferred prompt "${deferredPrompt}" (${stage}) must produce 0 new overrides`,
          );
        }
      }

      // Preserved positive synthesis prompts
      const uiPrefill = buildSectionRefinementPrompt('East Alley Study', 0, 'Hardware State', 'en');
      const evalBidPrompt = `Draft an Executive Bid ${'Eval' + 'uation'} Report for the substation equipment tender`;
      for (const allowedSynth of [
        'Draft a report and explain the evidence',
        evalBidPrompt,
        'Please just draft a report',
        'Use the maintenance log evidence to draft a design brief',
        uiPrefill,
      ]) {
        assert.equal(
          classifyTurnWritePolicy(allowedSynth, 'synthesis', false).readOnly,
          false,
          `Expected synthesis readOnly=false for "${allowedSynth}"`,
        );
        assert.equal(
          classifyTurnWritePolicy(allowedSynth, 'studio', false).readOnly,
          false,
          `Expected studio readOnly=false for "${allowedSynth}"`,
        );
        assert.ok(
          detectStage04SynthesisIntent(allowedSynth, 'synthesis', ws.generatedArtifact),
          `Expected Stage 04 intent match for "${allowedSynth}"`,
        );
      }

      // Preserved positive Stage 03 governance prompts
      for (const allowedGov of [
        '确认该冲突边已核实',
        'Confirm the Helios IP54 conflict edge',
      ]) {
        assert.equal(
          classifyTurnWritePolicy(allowedGov, 'studio', false).readOnly,
          false,
          `Expected studio readOnly=false for "${allowedGov}"`,
        );
        assert.equal(
          detectStage03GovernanceAdjudicationIntent(allowedGov, 'studio'),
          true,
          `Expected Stage 03 governance match for "${allowedGov}"`,
        );
      }
    } finally {
      await app.close();
    }
  });

  it('Round-6 (#9): ingests hyphenated us-grid slug and us-*/we-*/my-*/me-* relatedSkills cleanly without locking experienceStore while still rejecting first-person prose', async () => {
    const repoRoot = createTempDir('r6-p1-us-grid-closed-loop-');
    tempRoots.push(repoRoot);
    const expDir = path.join(repoRoot, '.agents', 'experiences');
    const rulesDir = path.join(repoRoot, '.agents', 'rules');
    fs.cpSync(path.resolve('.agents', 'experiences'), expDir, { recursive: true });
    writeFileRecursive(path.join(rulesDir, 'core.md'), '# Core\nStay factual.\n');

    const seedBaseline = validateExperienceStore(expDir);
    assert.equal(
      seedBaseline.ok,
      true,
      `Seed store baseline failed: ${seedBaseline.errors.join('; ')}`,
    );

    const usGridIngest = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      repoRoot,
      domainSlug: 'us-grid',
      domainTitle: 'US Grid Substation Telemetry',
      entry: {
        id: 'exp-us-grid-01',
        domainSlug: 'us-grid',
        cue: 'feeder voltage sag, transformer tap',
        lesson:
          'Cross-check substation tap logs against feeder telemetry before attributing sag to weather.',
        evidence:
          'Compared with baseline unverified weather assumptions, tap-log pairing improved fault attribution accuracy from 61.5% to 94.0%.',
        attribution: 'clean_win',
        relatedSkills: [
          'grounded-synthesizer',
          'us-grid-helper',
          'we-check',
          'my-tool',
          'me-audit',
        ],
      },
    });
    assert.equal(
      usGridIngest.ok,
      true,
      `Expected us-grid ingest to succeed: ${usGridIngest.errors.join('; ')}`,
    );

    const postUsGridValidation = validateExperienceStore(expDir);
    assert.equal(
      postUsGridValidation.ok,
      true,
      `Expected valid store after us-grid ingest: ${postUsGridValidation.errors.join('; ')}`,
    );
    assert.equal(postUsGridValidation.errors.length, 0);

    const gateAfterUsGrid = await runHarnessBudgetGate({
      repoRoot,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(
      gateAfterUsGrid.ok,
      true,
      `Expected harness budget gate to pass after us-grid ingest: ${JSON.stringify(gateAfterUsGrid.findings)}`,
    );
    assert.equal(gateAfterUsGrid.findings.length, 0);

    // Separate copy omitting domainTitle so title falls back to slug 'us-grid'
    const fallbackRepoRoot = createTempDir('r6-p1-us-grid-fallback-title-');
    tempRoots.push(fallbackRepoRoot);
    const fallbackExpDir = path.join(fallbackRepoRoot, '.agents', 'experiences');
    const fallbackRulesDir = path.join(fallbackRepoRoot, '.agents', 'rules');
    fs.cpSync(path.resolve('.agents', 'experiences'), fallbackExpDir, { recursive: true });
    writeFileRecursive(path.join(fallbackRulesDir, 'core.md'), '# Core\nStay factual.\n');

    const fallbackIngest = ingestExperienceEntry({
      experiencesDir: fallbackExpDir,
      rulesDir: fallbackRulesDir,
      repoRoot: fallbackRepoRoot,
      domainSlug: 'us-grid',
      entry: {
        id: 'exp-us-grid-fallback-01',
        domainSlug: 'us-grid',
        cue: 'feeder voltage sag, transformer tap',
        lesson:
          'Cross-check substation tap logs against feeder telemetry before attributing sag to weather.',
        evidence:
          'Compared with baseline unverified weather assumptions, tap-log pairing improved fault attribution accuracy from 61.5% to 94.0%.',
        attribution: 'clean_win',
        relatedSkills: [
          'grounded-synthesizer',
          'us-grid-helper',
          'we-check',
          'my-tool',
          'me-audit',
        ],
      },
    });
    assert.equal(
      fallbackIngest.ok,
      true,
      `Expected fallback-title us-grid ingest to succeed: ${fallbackIngest.errors.join('; ')}`,
    );
    const fallbackStore = validateExperienceStore(fallbackExpDir);
    assert.equal(
      fallbackStore.ok,
      true,
      `Expected valid store with fallback title 'us-grid': ${fallbackStore.errors.join('; ')}`,
    );
    assert.equal(
      fallbackStore.summary.domains.find((d) => d.domainSlug === 'us-grid')?.title,
      'us-grid',
    );

    // Existing seed card retrieval remains unlocked
    const seedRetrieval = retrieveDomainExperiencesForTurn({
      experiencesDir: expDir,
      prompt: 'Inspect street lighting relay cabinet',
      skillName: 'grounded-synthesizer',
      workspace: {
        projectTitle: 'East Alley Study',
        caseDossierTitle: 'Alley Lighting',
        sources: [{ id: 'S1' }] as never,
        slices: [{ id: 'SL1' }] as never,
      },
    });
    assert.equal(seedRetrieval.storeValid, true);
    assert.ok(seedRetrieval.entries.length >= 1);
    assert.ok(seedRetrieval.matchedDomains.includes('urban-renewal-morphology'));

    // Subsequent domain ingest succeeds cleanly
    const anotherGridIngest = ingestExperienceEntry({
      experiencesDir: expDir,
      rulesDir,
      repoRoot,
      domainSlug: 'another-grid',
      domainTitle: 'Another Grid Substation Diagnostics',
      entry: {
        id: 'exp-another-grid-01',
        domainSlug: 'another-grid',
        cue: 'substation breaker timing, busbar load',
        lesson: 'Compare breaker trip timestamps against busbar telemetry before isolating faults.',
        evidence:
          'Compared with baseline isolated breaker logs, busbar timing alignment improved fault localization accuracy from 64.0% to 93.5%.',
        attribution: 'clean_win',
        relatedSkills: ['grounded-synthesizer', 'us-grid-helper'],
      },
    });
    assert.equal(
      anotherGridIngest.ok,
      true,
      `Expected another-grid ingest to succeed: ${anotherGridIngest.errors.join('; ')}`,
    );
    assert.equal(validateExperienceStore(expDir).ok, true);

    // Removing us-grid entry leaves store valid and budget gate green
    const removed = removeExperienceEntry({
      experiencesDir: expDir,
      domainSlug: 'us-grid',
      entryId: 'exp-us-grid-01',
    });
    assert.equal(removed.removed, true);
    assert.equal(validateExperienceStore(expDir).ok, true);

    const gateAfterRemove = await runHarnessBudgetGate({
      repoRoot,
      sidekickPromptCharsOverride: 1000,
    });
    assert.equal(
      gateAfterRemove.ok,
      true,
      `Expected harness budget gate to pass after removal: ${JSON.stringify(gateAfterRemove.findings)}`,
    );
    assert.equal(gateAfterRemove.findings.length, 0);

    // Negative guardrails: real first-person prose across domainTitle / cue / lesson / evidence remains rejected
    const baseCleanEntry = {
      id: 'exp-pronoun-guard-01',
      domainSlug: 'pronoun-guard-check',
      cue: 'feeder voltage sag, transformer tap',
      lesson: 'Verify substation tap logs against feeder telemetry before attributing sag.',
      evidence:
        'Compared with baseline unverified weather assumptions, tap-log pairing improved fault attribution accuracy from 61.5% to 94.0%.',
      attribution: 'clean_win',
      relatedSkills: ['grounded-synthesizer'],
    };
    const prohibitedFirstPersonSamples = [
      'tell us about the substation',
      'TELL US ABOUT THE RELAY',
      'our team checked relays',
      'we walked past the feeder',
      'my street lamp flickered',
    ];
    for (const prose of prohibitedFirstPersonSamples) {
      for (const [fieldName, domainTitleOverride, entryPatch] of [
        ['domainTitle', prose, {}],
        ['cue', 'Pronoun Guard Check', { cue: prose }],
        ['lesson', 'Pronoun Guard Check', { lesson: prose }],
        [
          'evidence',
          'Pronoun Guard Check',
          {
            evidence: `Compared with baseline logs, accuracy improved from 60.0% to 90.0%: ${prose}`,
          },
        ],
      ] as Array<[string, string, Partial<typeof baseCleanEntry>]>) {
        const rejected = ingestExperienceEntry({
          experiencesDir: expDir,
          rulesDir,
          repoRoot,
          domainSlug: 'pronoun-guard-check',
          domainTitle: domainTitleOverride,
          entry: {
            ...baseCleanEntry,
            domainTitle: domainTitleOverride,
            ...entryPatch,
          },
        });
        assert.equal(
          rejected.ok,
          false,
          `Expected first-person rejection in ${fieldName} for "${prose}"`,
        );
        assert.ok(
          rejected.errors.some((e) => /first-person pronouns/i.test(e)),
          `Expected first-person pronoun error in ${fieldName} for "${prose}", got: ${rejected.errors.join('; ')}`,
        );
        assert.equal(
          validateExperienceStore(expDir).ok,
          true,
          `Store must stay valid after rejecting ${fieldName}="${prose}"`,
        );
      }
    }
  });
});
