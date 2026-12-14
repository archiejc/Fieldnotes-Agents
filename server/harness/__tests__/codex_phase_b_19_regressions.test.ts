import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type { StageId } from '../../../src/domain/apiTypes';
import { resolveExcerptCitations } from '../../../src/domain/reportHelpers';
import { createApp } from '../../app';
import { createDatabase, schema } from '../../db/client';
import { CASE_04_PROJECT_ID, seedCase04 } from '../../db/seedCase04';
import { hydrateWorkspaceState } from '../../db/workspaceHydrator';
import { createSkillToolDispatcher } from '../../agent/skillTools';
import { startLoopbackMcpBridge } from '../../mcp/mcpLoopbackBridge';
import {
  buildAgentSystemPrompt,
  runAutonomousAgentTurn,
} from '../../orchestrator/agentHarness';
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
  ingestExperienceEntry,
  removeExperienceEntry,
  retrieveDomainExperiencesForTurn,
  syncExperienceIndex,
  validateDomainSlugStrict,
  validateExperienceStore,
} from '../experienceStore';
import {
  CODEX_ALWAYS_ON_CHAR_CAP,
  CODEX_REPO_TARGET_CHAR_CAP,
  parseSkillFrontmatterFields,
  runHarnessBudgetGate,
} from '../harnessBudgetGate';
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

    const siblingNote = path.join(experiencesDir, 'alpha-beta', 'unrelated-notes.txt');
    fs.writeFileSync(siblingNote, 'researcher scratch note', 'utf8');

    const removed = removeExperienceEntry({
      experiencesDir,
      domainSlug: 'alpha-beta',
      entryId: 'exp-alpha-1',
    });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(path.join(experiencesDir, 'alpha-beta', 'EXPERIENCE.md')), false);
    assert.equal(fs.existsSync(siblingNote), true);
    assert.equal(fs.readFileSync(siblingNote, 'utf8'), 'researcher scratch note');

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

  it('#17 [P2-17]: streaming and static sanitizers strip internal tokens even across arbitrary chunk splits', () => {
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
      'Spec, ',
      'conf',
      'ounded, ',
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
      'INV/DOM',
      'autotrigger',
      'citedNodeIds',
    ]) {
      assert.equal(assembled.includes(forbidden), false, `Stream leaked ${forbidden}: ${assembled}`);
      assert.equal(
        sanitizeResearcherSurfaceText(`Raw ${forbidden} leak`).includes(forbidden),
        false,
      );
    }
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
});
