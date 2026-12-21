import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createSkillToolDispatcher, FIELDNOTES_AGENT_TOOLS, READ_ONLY_TOOL_WHITELIST } from '../agent/skillTools';
import { createDatabase, type AppDatabase } from '../db/client';
import { schema } from '../db/client';
import { buildInvariantContractPrompt } from '../harness/invDomContracts';
import { runHarnessBudgetGate } from '../harness/harnessBudgetGate';
import { buildAgentSystemPrompt, runAutonomousAgentTurn } from '../orchestrator/agentHarness';
import { createSidekickOrchestrator } from '../orchestrator/sidekickOrchestrator';
import {
  classifyTurnWritePolicy,
  detectStage01SourceLifecycleIntent,
} from '../orchestrator/stageIntentDetectors';
import { computeBufferSha256 } from '../db/sourceLifecycle';
import type { ManageableModelRouter } from '../providers/modelRouter';
import { defaultSkillRegistry } from '../skills/registry';
import { createBlobStorage, type BlobStorageAdapter } from '../storage/blobStorage';
import type { StudioState } from '../../src/domain/apiTypes';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-hq22-agent-'));
const tmpHome = path.join(tmpRoot, 'home');
const tmpTmp = path.join(tmpRoot, 'tmp');
const tmpData = path.join(tmpRoot, 'data');
const tmpPg = path.join(tmpRoot, 'pgdata');
for (const d of [tmpHome, tmpTmp, tmpData, tmpPg]) fs.mkdirSync(d, { recursive: true });

process.env.HOME = tmpHome;
process.env.TMPDIR = tmpTmp;
process.env.FIELDNOTES_DATA_DIR = tmpData;
process.env.FIELDNOTES_PGDATA_DIR = tmpPg;

function makeWorkspaceStub(): StudioState {
  return {
    projectId: 'PROJ-AGENT-TEST',
    projectTitle: 'Source Lifecycle Test',
    caseDossierTitle: 'Source Lifecycle Test',
    stage: 'sources',
    activeLens: 'default',
    schemaVersion: 1,
    ontologyColdStart: true,
    sources: [],
    slices: [],
    lenses: [],
    entityTypes: [],
    relationTypes: [],
    canonicalNodes: [],
    relations: [],
    artifacts: [],
    latestArtifact: null,
    agentMessages: [],
    sourceFilterId: null,
    highlightedSliceId: null,
    selectedGraphItemId: null,
    graphCanvasFilter: null,
    themes: [],
    sourcesSubPage: 'curation',
    seq: 1,
  } as unknown as StudioState;
}

function makeStubModelRouter(replyText: string, onCall?: (tools: Array<{ name: string; description: string }>) => Promise<void>): ManageableModelRouter {
  return {
    getSlotProviderKind: async () => 'openai_compatible',
    isSlotConfigured: async () => true,
    runAgentTurn: async (params: { tools: Array<{ name: string; description: string }> }) => {
      if (onCall) await onCall(params.tools);
      return {
        handled: true,
        providerKind: 'openai_compatible',
        replyText,
        toolCallCount: 0,
      };
    },
  } as unknown as ManageableModelRouter;
}

describe('Sidekick Source Lifecycle & Honesty Guarantees', () => {
  let db: AppDatabase;
  let blobStorage: BlobStorageAdapter;
  const projectId = 'PROJ-SL-UNIT';
  let closeDb: (() => Promise<void>) | undefined;

  before(async () => {
    const opened = await createDatabase({ dataDir: tmpPg });
    db = opened.db;
    closeDb = opened.close;
    blobStorage = createBlobStorage({ dataDir: tmpData, blobsDir: path.join(tmpData, 'blobs') });
    await db.insert(schema.projects).values({
      id: projectId,
      title: 'Lifecycle Unit Test Project',
      description: 'Isolated test project',
      caseDossierTitle: 'Lifecycle Unit Test Project',
      isCase04Seed: false,
      isActive: true,
      activeStage: 'sources',
      ontologyColdStart: true,
      schemaVersion: 1,
      uiStateJson: { seq: 1 },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    await db.insert(schema.sources).values([
      {
        id: 'SRC-DUP-A',
        projectId,
        title: '东巷夜间访谈记录 Alpha',
        filename: 'east_alley_alpha.txt',
        modality: 'document',
        included: true,
        meta: 'TXT · 1 KB',
        summary: 'Alpha interview notes',
        dateRecorded: '2026-06-16',
        sortOrder: 0,
        createdAt: new Date('2026-06-16T10:00:00.000Z'),
        updatedAt: new Date('2026-06-16T10:00:00.000Z'),
      },
      {
        id: 'SRC-DUP-B',
        projectId,
        title: '东巷夜间访谈记录 Beta',
        filename: 'east_alley_beta.txt',
        modality: 'document',
        included: true,
        meta: 'TXT · 1 KB',
        summary: 'Beta interview notes',
        dateRecorded: '2026-06-17',
        sortOrder: 1,
        createdAt: new Date('2026-06-17T10:00:00.000Z'),
        updatedAt: new Date('2026-06-17T10:00:00.000Z'),
      },
    ]);
  });

  after(async () => {
    try {
      await closeDb?.();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('1. agentHarness never returns "Completed." on empty reply with 0 tools (ZH & EN)', async () => {
    const ws = makeWorkspaceStub();
    const router = makeStubModelRouter('   ');

    const zhOut = await runAutonomousAgentTurn({
      db,
      blobStorage,
      modelRouter: router,
      skillRegistry: defaultSkillRegistry,
      projectId,
      userMsgId: 'MSG-EMPTY-ZH',
      prompt: '聊聊研究想法',
      stage: 'sources',
      selectedGraphItemId: null,
      initialWorkspace: ws,
      emitStepPlan: () => undefined,
      emitStepProgress: () => undefined,
      emitStatePatch: () => undefined,
      emitPageUpdate: () => undefined,
      emitTokenDelta: () => undefined,
    });
    assert.equal(zhOut.handled, true);
    assert.notEqual(zhOut.replyText, 'Completed.');
    assert.match(zhOut.replyText, /未对工作区执行任何改动/);

    const enOut = await runAutonomousAgentTurn({
      db,
      blobStorage,
      modelRouter: router,
      skillRegistry: defaultSkillRegistry,
      projectId,
      userMsgId: 'MSG-EMPTY-EN',
      prompt: 'Discuss my study design',
      stage: 'sources',
      selectedGraphItemId: null,
      initialWorkspace: ws,
      emitStepPlan: () => undefined,
      emitStepProgress: () => undefined,
      emitStatePatch: () => undefined,
      emitPageUpdate: () => undefined,
      emitTokenDelta: () => undefined,
    });
    assert.equal(enOut.handled, true);
    assert.notEqual(enOut.replyText, 'Completed.');
    assert.match(enOut.replyText, /no workspace changes were made/i);

    // All-failed tools + empty reply must report diagnostic clearly without claiming completion
    const allFailRouter: ManageableModelRouter = {
      getSlotProviderKind: async () => 'openai_compatible',
      isSlotConfigured: async () => true,
      runAgentTurn: async (params: { onToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown> }) => {
        await params.onToolCall('delete_source', { sourceId: 'SRC-MISSING' });
        return { handled: true, providerKind: 'openai_compatible', replyText: '', toolCallCount: 1 };
      },
    } as unknown as ManageableModelRouter;
    const allFailOut = await runAutonomousAgentTurn({
      db,
      blobStorage,
      modelRouter: allFailRouter,
      skillRegistry: defaultSkillRegistry,
      projectId,
      userMsgId: 'MSG-ALL-FAIL',
      prompt: 'Please delete SRC-MISSING',
      stage: 'sources',
      selectedGraphItemId: null,
      initialWorkspace: ws,
      emitStepPlan: () => undefined,
      emitStepProgress: () => undefined,
      emitStatePatch: () => undefined,
      emitPageUpdate: () => undefined,
      emitTokenDelta: () => undefined,
    });
    assert.notEqual(allFailOut.replyText, 'Completed.');
    assert.match(allFailOut.replyText, /No workspace changes were committed|failed/i);

    // Mixed ok + failed tools + empty reply must distinguish succeeded vs failed
    const mixedRouter: ManageableModelRouter = {
      getSlotProviderKind: async () => 'openai_compatible',
      isSlotConfigured: async () => true,
      runAgentTurn: async (params: { onToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown> }) => {
        await params.onToolCall('inspect_workspace', {});
        await params.onToolCall('delete_source', { sourceId: 'SRC-MISSING' });
        return { handled: true, providerKind: 'openai_compatible', replyText: '', toolCallCount: 2 };
      },
    } as unknown as ManageableModelRouter;
    const mixedOut = await runAutonomousAgentTurn({
      db,
      blobStorage,
      modelRouter: mixedRouter,
      skillRegistry: defaultSkillRegistry,
      projectId,
      userMsgId: 'MSG-MIXED',
      prompt: 'Inspect workspace then delete SRC-MISSING',
      stage: 'sources',
      selectedGraphItemId: null,
      initialWorkspace: ws,
      emitStepPlan: () => undefined,
      emitStepProgress: () => undefined,
      emitStatePatch: () => undefined,
      emitPageUpdate: () => undefined,
      emitTokenDelta: () => undefined,
    });
    assert.match(mixedOut.replyText, /Inspected workspace/);
    assert.match(mixedOut.replyText, /Failed:/);
  });

  it('2. invDomContracts includes honesty rules, new tools, and passes harness budget gate', async () => {
    const inv = buildInvariantContractPrompt({ stage: 'sources', includeMcpBoundary: true });
    assert.match(inv, /Capability Honesty/);
    assert.match(inv, /No False Completion/);
    assert.match(inv, /find_duplicate_sources/);
    assert.match(inv, /delete_source/);
    assert.match(inv, /restore_source/);

    const agentPrompt = buildAgentSystemPrompt(defaultSkillRegistry, makeWorkspaceStub(), 'sources', null, '帮我删除重复材料');
    assert.match(agentPrompt, /find_duplicate_sources/);
    assert.match(agentPrompt, /delete_source/);
    assert.match(agentPrompt, /restore_source/);
    assert.match(agentPrompt, /Active Turn Routing Override \(Stage 01 Source Lifecycle: delete_duplicates\)/);

    const budget = await runHarnessBudgetGate();
    assert.equal(budget.ok, true, `Budget gate failed: ${JSON.stringify(budget.findings)}`);
    assert.equal(budget.findings.length, 0);
  });

  it('3. stageIntentDetectors detects ZH/EN source lifecycle intents and guards negatives/conditionals/questions/non-source targets', () => {
    // find_duplicates (questions allowed!)
    assert.deepEqual(detectStage01SourceLifecycleIntent('查重'), { kind: 'find_duplicates' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('有没有重复资料？'), { kind: 'find_duplicates' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('Are there duplicate sources?'), { kind: 'find_duplicates' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('check for duplicates'), { kind: 'find_duplicates' });
    assert.equal(detectStage01SourceLifecycleIntent('不要查重'), null);
    assert.equal(detectStage01SourceLifecycleIntent("don't check for duplicates"), null);

    // delete_duplicates
    assert.deepEqual(detectStage01SourceLifecycleIntent('帮我删除重复材料'), { kind: 'delete_duplicates' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删掉重复资料'), { kind: 'delete_duplicates' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('please delete duplicate sources'), { kind: 'delete_duplicates' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('clean up duplicate files'), { kind: 'delete_duplicates' });

    // delete_source
    assert.deepEqual(detectStage01SourceLifecycleIntent('请删除《2026年访谈记录》资料'), {
      kind: 'delete_source',
      targetHint: '2026年访谈记录',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删掉 SRC-01'), { kind: 'delete_source', targetHint: 'SRC-01' });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除资料'), { kind: 'delete_source', targetHint: null });
    assert.deepEqual(detectStage01SourceLifecycleIntent('delete source "Field Notes.pdf"'), {
      kind: 'delete_source',
      targetHint: 'Field Notes.pdf',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('soft delete SRC-02'), {
      kind: 'delete_source',
      targetHint: 'SRC-02',
    });
    // Quoted book title containing graph term should still match delete_source
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除《节点分析》资料'), {
      kind: 'delete_source',
      targetHint: '节点分析',
    });

    // restore_source
    assert.deepEqual(detectStage01SourceLifecycleIntent('请撤销刚才的删除'), {
      kind: 'restore_source',
      sourceIdHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('恢复 SRC-01'), {
      kind: 'restore_source',
      sourceIdHint: 'SRC-01',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('undo last delete'), {
      kind: 'restore_source',
      sourceIdHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('please restore the deleted source'), {
      kind: 'restore_source',
      sourceIdHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('restore SRC-03'), {
      kind: 'restore_source',
      sourceIdHint: 'SRC-03',
    });

    // Strict write policy checks
    const blockedCases = [
      '不要删除重复资料',
      '先别删',
      "don't delete",
      "don't restore SRC-01",
      '审核后再删',
      '等审核完再删 SRC-01',
      'only after checking delete SRC-01',
      '可以删掉这个资料吗？',
      '可以删除这篇资料吗？',
      'should I delete SRC-01?',
    ];
    for (const p of blockedCases) {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null, `Expected null intent for: ${p}`);
      assert.equal(classifyTurnWritePolicy(p, 'sources', false).readOnly, true, `Expected readOnly=true for: ${p}`);
    }

    // Polite imperatives MUST remain writable
    const writableCases = [
      '帮我删除重复材料',
      '请删除《xxx》资料',
      '请撤销刚才的删除',
      'please delete duplicate sources',
      'please restore the deleted source',
    ];
    for (const p of writableCases) {
      assert.equal(classifyTurnWritePolicy(p, 'sources', false).readOnly, false, `Expected readOnly=false for: ${p}`);
    }

    // Duplicate questions stay readOnly=true (handled by read-only find_duplicate_sources)
    assert.equal(classifyTurnWritePolicy('有没有重复资料？', 'sources', false).readOnly, true);
    assert.equal(classifyTurnWritePolicy('Are there duplicate sources?', 'sources', false).readOnly, true);

    // Non-interference with graph edits and slice filtering
    const nonSourceCases = [
      '删除节点 N1',
      '删除连线 REL-01',
      'delete node foo',
      'delete edge between A and B',
      '排除图片切片',
      'filter out audio slices',
      '恢复全部切片',
      'restore all slices',
    ];
    for (const p of nonSourceCases) {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null, `Must not steal non-source prompt: ${p}`);
    }
  });

  it('4. skillTools enforces read-only whitelist and rejects missing/ambiguous delete targets with 0 mutations', async () => {
    assert.equal(READ_ONLY_TOOL_WHITELIST.has('find_duplicate_sources'), true);
    assert.equal(READ_ONLY_TOOL_WHITELIST.has('delete_source'), false);
    assert.equal(READ_ONLY_TOOL_WHITELIST.has('restore_source'), false);

    const toolNames = new Set(FIELDNOTES_AGENT_TOOLS.map((t) => t.name));
    assert.equal(toolNames.has('find_duplicate_sources'), true);
    assert.equal(toolNames.has('delete_source'), true);
    assert.equal(toolNames.has('restore_source'), true);

    const roDispatcher = createSkillToolDispatcher({
      db,
      blobStorage,
      modelRouter: makeStubModelRouter(''),
      skillRegistry: defaultSkillRegistry,
      projectId,
      stage: 'sources',
      readOnlyTurn: true,
      readOnlyReason: 'interrogative_or_diagnostic',
    });

    const delBlocked = await roDispatcher.executeTool('delete_source', { sourceId: 'SRC-DUP-A' });
    assert.equal(delBlocked.ok, false);
    assert.equal(delBlocked.result.blockedReadOnlyTurn, true);
    assert.equal(roDispatcher.hasCommittedWrite(), false);

    const resBlocked = await roDispatcher.executeTool('restore_source', { sourceId: 'SRC-DUP-A' });
    assert.equal(resBlocked.ok, false);
    assert.equal(resBlocked.result.blockedReadOnlyTurn, true);
    assert.equal(roDispatcher.hasCommittedWrite(), false);

    const rwDispatcher = createSkillToolDispatcher({
      db,
      blobStorage,
      modelRouter: makeStubModelRouter(''),
      skillRegistry: defaultSkillRegistry,
      projectId,
      stage: 'sources',
      readOnlyTurn: false,
    });

    const emptyArgs = await rwDispatcher.executeTool('delete_source', {});
    assert.equal(emptyArgs.ok, false);
    assert.equal(emptyArgs.result.ambiguous, true);
    assert.equal(rwDispatcher.hasCommittedWrite(), false);

    const missingId = await rwDispatcher.executeTool('delete_source', { sourceId: 'SRC-NONEXISTENT' });
    assert.equal(missingId.ok, false);
    assert.equal(missingId.result.notFound, true);
    assert.equal(rwDispatcher.hasCommittedWrite(), false);

    const missingQuery = await rwDispatcher.executeTool('delete_source', { query: 'Completely Missing Title' });
    assert.equal(missingQuery.ok, false);
    assert.equal(missingQuery.result.notFound, true);
    assert.equal(rwDispatcher.hasCommittedWrite(), false);

    const ambiguousQuery = await rwDispatcher.executeTool('delete_source', { query: '东巷夜间访谈记录' });
    assert.equal(ambiguousQuery.ok, false);
    assert.equal(ambiguousQuery.result.ambiguous, true);
    assert.ok(Array.isArray(ambiguousQuery.result.candidates));
    assert.equal((ambiguousQuery.result.candidates as unknown[]).length, 2);
    assert.equal(rwDispatcher.hasCommittedWrite(), false);
  });

  it('5. end-to-end Stage 01 ZH/EN dedup/delete/restore closed loop (non-CLI orchestrator + CLI tool path, avoiding curation-scoper & stale restore)', async () => {
    const dupSha = computeBufferSha256('identical duplicate content payload');
    await db.insert(schema.sources).values([
      {
        id: 'SRC-E2E-1',
        projectId,
        title: 'Duplicate Field Note',
        filename: 'dup_note_1.txt',
        modality: 'document',
        included: true,
        contentSha256: dupSha,
        meta: 'TXT',
        summary: 'Original copy',
        dateRecorded: '2026-06-18',
        sortOrder: 10,
        createdAt: new Date('2026-06-18T10:00:00.000Z'),
        updatedAt: new Date('2026-06-18T10:00:00.000Z'),
      },
      {
        id: 'SRC-E2E-2',
        projectId,
        title: 'Duplicate Field Note Copy',
        filename: 'dup_note_2.txt',
        modality: 'document',
        included: true,
        contentSha256: dupSha,
        meta: 'TXT',
        summary: 'Duplicate copy',
        dateRecorded: '2026-06-18',
        sortOrder: 11,
        createdAt: new Date('2026-06-18T11:00:00.000Z'),
        updatedAt: new Date('2026-06-18T11:00:00.000Z'),
      },
    ]);

    const nonCliRouter = {
      isSlotConfigured: async () => false,
      getOnboardingStatus: async () => ({ configured: false, allSlotsConfigured: false }),
      generateStructured: async () => {
        throw new Error('Should not call LLM for deterministic Stage 01 source lifecycle');
      },
      embedTexts: async () => ({ vectors: [], modelId: 'none' }),
    } as unknown as ManageableModelRouter;

    const orch = createSidekickOrchestrator({
      db,
      blobStorage,
      modelRouter: nonCliRouter,
      skillRegistry: defaultSkillRegistry,
    });

    const runTurn = async (prompt: string) => {
      const req = await orch.validateRequest(projectId, { stage: 'sources', prompt });
      const events: Array<{ event: string; data: Record<string, unknown> }> = [];
      await orch.runStream({
        projectId,
        request: req,
        emit: (event, data) => events.push({ event, data: data as unknown as Record<string, unknown> }),
      });
      return events;
    };

    // 5a. ZH read-only duplicate check works without LLM and does NOT invoke curation-scoper
    const scanEvts = await runTurn('帮我查重');
    const scanPlan = scanEvts.find((e) => e.event === 'step_plan');
    assert.ok(!((scanPlan?.data.skillChain as string[] | undefined) ?? []).includes('curation-scoper'));
    const scanFinal = scanEvts.find((e) => e.event === 'message_final');
    assert.ok(scanFinal);
    const scanText = String((scanFinal.data.message as { text: string }).text);
    assert.match(scanText, /Duplicate Field Note/);
    assert.doesNotMatch(scanText, /\*\*/, 'find_duplicates reply must not contain raw ** markdown');
    assert.doesNotMatch(scanText, /`/, 'find_duplicates reply must not contain raw backticks');
    assert.doesNotMatch(scanText, /content_sha256|title_filename/, 'find_duplicates reply must not leak internal matchKind tokens');

    // 5b. ZH delete duplicate materials soft-deletes copy (SRC-E2E-2), keeps earliest (SRC-E2E-1), attaches restore_source chip
    const delDupEvts = await runTurn('删除重复材料');
    const delDupFinal = delDupEvts.find((e) => e.event === 'message_final');
    assert.ok(delDupFinal);
    const delDupMsg = delDupFinal.data.message as { text: string; actions?: Array<{ actionType: string; payload: string }> };
    assert.doesNotMatch(delDupMsg.text, /\*\*/, 'delete_duplicates reply must not contain raw ** markdown');
    assert.doesNotMatch(delDupMsg.text, /`/, 'delete_duplicates reply must not contain raw backticks');
    assert.ok(delDupMsg.actions?.some((a) => a.actionType === 'restore_source' && a.payload === 'SRC-E2E-2'));
    const delDupWs = delDupFinal.data.workspace as StudioState;
    assert.ok(delDupWs.sources.some((s) => s.id === 'SRC-E2E-1'));
    assert.ok(!delDupWs.sources.some((s) => s.id === 'SRC-E2E-2'));

    // 5c. EN undo last delete restores SRC-E2E-2
    const undoEvts = await runTurn('undo last delete');
    const undoFinal = undoEvts.find((e) => e.event === 'message_final');
    assert.ok(undoFinal);
    const undoMsg = undoFinal.data.message as { text: string };
    assert.doesNotMatch(undoMsg.text, /\*\*/, 'restore_source reply must not contain raw ** markdown');
    assert.doesNotMatch(undoMsg.text, /`/, 'restore_source reply must not contain raw backticks');
    const undoWs = undoFinal.data.workspace as StudioState;
    assert.ok(undoWs.sources.some((s) => s.id === 'SRC-E2E-2'));

    // 5c2. Explicit delete_source & restore_source replies contain zero ** or backticks
    const delOneEvts = await runTurn('删掉 SRC-E2E-2');
    const delOneFinal = delOneEvts.find((e) => e.event === 'message_final');
    assert.ok(delOneFinal);
    const delOneText = String((delOneFinal.data.message as { text: string }).text);
    assert.doesNotMatch(delOneText, /\*\*/, 'delete_source reply must not contain raw ** markdown');
    assert.doesNotMatch(delOneText, /`/, 'delete_source reply must not contain raw backticks');

    const resOneEvts = await runTurn('恢复 SRC-E2E-2');
    const resOneFinal = resOneEvts.find((e) => e.event === 'message_final');
    assert.ok(resOneFinal);
    const resOneText = String((resOneFinal.data.message as { text: string }).text);
    assert.doesNotMatch(resOneText, /\*\*/, 'explicit restore_source reply must not contain raw ** markdown');
    assert.doesNotMatch(resOneText, /`/, 'explicit restore_source reply must not contain raw backticks');

    // 5d. Ambiguous delete ("删除资料") makes 0 mutations and returns clarification
    const ambEvts = await runTurn('删除资料');
    const ambFinal = ambEvts.find((e) => e.event === 'message_final');
    assert.ok(ambFinal);
    const ambText = String((ambFinal.data.message as { text: string }).text);
    assert.doesNotMatch(ambText, /\*\*/, 'ambiguous delete_source reply must not contain raw ** markdown');
    assert.doesNotMatch(ambText, /`/, 'ambiguous delete_source reply must not contain raw backticks');
    const ambWs = ambFinal.data.workspace as StudioState;
    assert.equal(ambWs.sources.length, undoWs.sources.length);

    // 5e. CLI tool path: delete_source -> undo chip -> stale explicit restore_source never restores another source
    const cliDispatcher = createSkillToolDispatcher({
      db,
      blobStorage,
      modelRouter: makeStubModelRouter(''),
      skillRegistry: defaultSkillRegistry,
      projectId,
      stage: 'sources',
      readOnlyTurn: false,
    });
    const d1 = await cliDispatcher.executeTool('delete_source', { sourceId: 'SRC-E2E-2' });
    assert.equal(d1.ok, true);
    assert.ok(cliDispatcher.state.collectedActions.some((a) => a.actionType === 'restore_source' && a.payload === 'SRC-E2E-2'));
    // Stale explicit restore for non-existent ID must fail and MUST NOT restore SRC-E2E-2!
    const staleRestore = await cliDispatcher.executeTool('restore_source', { sourceId: 'SRC-PERMANENTLY-GONE' });
    assert.equal(staleRestore.ok, false);
    // SRC-E2E-2 must still be in trash (not accidentally restored)
    const r2 = await cliDispatcher.executeTool('restore_source', { sourceId: 'SRC-E2E-2' });
    assert.equal(r2.ok, true);
  });
});
