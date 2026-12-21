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
  detectStage01BlockedDeleteGuard,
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
      targetMode: 'title',
      targetValue: '2026年访谈记录',
      targetHint: '2026年访谈记录',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删掉 SRC-01'), {
      kind: 'delete_source',
      targetMode: 'id',
      targetValue: 'SRC-01',
      targetHint: 'SRC-01',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除资料'), {
      kind: 'delete_source',
      targetMode: null,
      targetValue: null,
      targetHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('delete source "Field Notes.pdf"'), {
      kind: 'delete_source',
      targetMode: 'title',
      targetValue: 'Field Notes.pdf',
      targetHint: 'Field Notes.pdf',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('soft delete SRC-02'), {
      kind: 'delete_source',
      targetMode: 'id',
      targetValue: 'SRC-02',
      targetHint: 'SRC-02',
    });
    // Quoted book title containing graph term should still match delete_source
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除《节点分析》资料'), {
      kind: 'delete_source',
      targetMode: 'title',
      targetValue: '节点分析',
      targetHint: '节点分析',
    });

    // restore_source
    assert.deepEqual(detectStage01SourceLifecycleIntent('请撤销刚才的删除'), {
      kind: 'restore_source',
      targetMode: null,
      targetValue: null,
      sourceIdHint: null,
      targetHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('恢复 SRC-01'), {
      kind: 'restore_source',
      targetMode: 'id',
      targetValue: 'SRC-01',
      sourceIdHint: 'SRC-01',
      targetHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('undo last delete'), {
      kind: 'restore_source',
      targetMode: null,
      targetValue: null,
      sourceIdHint: null,
      targetHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('please restore the deleted source'), {
      kind: 'restore_source',
      targetMode: null,
      targetValue: null,
      sourceIdHint: null,
      targetHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('restore SRC-03'), {
      kind: 'restore_source',
      targetMode: 'id',
      targetValue: 'SRC-03',
      sourceIdHint: 'SRC-03',
      targetHint: null,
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

    // Partial prefix/substring query must NOT fuzzy-match two differently titled sources
    const partialQuery = await rwDispatcher.executeTool('delete_source', { query: '东巷夜间访谈记录', targetMode: 'title' });
    assert.equal(partialQuery.ok, false);
    assert.equal(partialQuery.result.notFound, true);
    assert.equal(rwDispatcher.hasCommittedWrite(), false);

    // Exact same full title across 2 active sources must return ambiguous=true with 0 writes
    await db.insert(schema.sources).values([
      {
        id: 'SRC-AMB-1', projectId, title: '重复标题测试', filename: 'amb_1.txt', modality: 'document',
        included: true, meta: 'TXT', summary: 'a1', dateRecorded: '2026-06-01', sortOrder: 90,
        createdAt: new Date('2026-06-01T00:00:00.000Z'), updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      },
      {
        id: 'SRC-AMB-2', projectId, title: '重复标题测试', filename: 'amb_2.txt', modality: 'document',
        included: true, meta: 'TXT', summary: 'a2', dateRecorded: '2026-06-01', sortOrder: 91,
        createdAt: new Date('2026-06-01T00:00:00.000Z'), updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      },
    ]);
    const ambiguousQuery = await rwDispatcher.executeTool('delete_source', { query: '重复标题测试', targetMode: 'title' });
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
    assert.ok(delDupMsg.actions?.some((a) => a.actionType === 'restore_source' && /^SRC-E2E-2::\S+/.test(a.payload)));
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
    const undoChip = cliDispatcher.state.collectedActions.find((a) => a.actionType === 'restore_source' && /^SRC-E2E-2::\S+/.test(a.payload));
    assert.ok(undoChip, 'undo chip must encode ${sourceId}::${deletedAt}');
    // Stale explicit restore for non-existent ID must fail and MUST NOT restore SRC-E2E-2!
    const staleRestore = await cliDispatcher.executeTool('restore_source', { sourceId: 'SRC-PERMANENTLY-GONE' });
    assert.equal(staleRestore.ok, false);
    // SRC-E2E-2 must still be in trash (not accidentally restored)
    const r2 = await cliDispatcher.executeTool('restore_source', { sourceId: undoChip.payload });
    assert.equal(r2.ok, true);
  });

  it('6. Finding ①: quoted targets verbatim, sub-source exclusions, custom retention, and scoped restore', async () => {
    // 6a. Verbatim quoted targets
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除《访谈资料》', 'sources'), {
      kind: 'delete_source',
      targetMode: 'title',
      targetValue: '访谈资料',
      targetHint: '访谈资料',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('delete "Field Source"', 'sources'), {
      kind: 'delete_source',
      targetMode: 'title',
      targetValue: 'Field Source',
      targetHint: 'Field Source',
    });

    // 6b. Bare English duplicate phrasing (Finding ⑥)
    for (const p of ['find duplicates', 'check duplicates', 'check for duplicates', 'list duplicates', 'scan duplicates', 'detect duplicates']) {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources')?.kind, 'find_duplicates', `Expected find_duplicates for: ${p}`);
      assert.equal(classifyTurnWritePolicy(p, 'sources', false).readOnly, true, `Expected readOnly=true for: ${p}`);
    }
    for (const p of ['delete duplicates', 'remove duplicates', 'clean up duplicates', 'deduplicate', 'deduplicate sources']) {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources')?.kind, 'delete_duplicates', `Expected delete_duplicates for: ${p}`);
    }

    // 6c. Sub-source deletions MUST return null
    const subSourcePrompts = [
      '删除重复段落', '删除重复行', '删除重复句子', '删除重复摘录', '删除重复切片', '删除重复字段', '删除重复记录',
      'delete duplicate rows', 'delete duplicate lines', 'delete duplicate paragraphs',
      'delete duplicate sentences', 'delete duplicate excerpts', 'delete duplicate slices',
      'remove duplicate rows', 'remove duplicate lines', 'remove duplicate paragraphs',
      '删除 SRC-1 里的姓名', '删除 SRC-01 中的敏感信息', '删除《访谈》里的第二段',
      'delete names from SRC-1', 'remove PII from SRC-01', 'delete paragraph 2 in "Survey"',
    ];
    for (const p of subSourcePrompts) {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null, `Must reject sub-source prompt: ${p}`);
    }

    // 6d. Custom retention qualifier: rejected by strict whole-sentence delete_duplicates and caught by blocked delete guard
    for (const p of ['删除重复资料，保留最新的', 'delete duplicates and keep the newest', 'delete duplicate sources, keep the newest']) {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null, `Expected null intent for: ${p}`);
      assert.deepEqual(detectStage01BlockedDeleteGuard(p, 'sources'), { kind: 'qualified_duplicate_delete' }, `Expected qualified_duplicate_delete for: ${p}`);
      assert.equal(classifyTurnWritePolicy(p, 'sources', false).readOnly, true, `Expected readOnly=true for: ${p}`);
    }

    // 6e. Scoped restore target extraction
    assert.deepEqual(detectStage01SourceLifecycleIntent('恢复《访谈》', 'sources'), {
      kind: 'restore_source',
      targetMode: 'title',
      targetValue: '访谈',
      sourceIdHint: null,
      targetHint: '访谈',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('restore "Interview"', 'sources'), {
      kind: 'restore_source',
      targetMode: 'title',
      targetValue: 'Interview',
      sourceIdHint: null,
      targetHint: 'Interview',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('恢复访谈', 'sources'), {
      kind: 'restore_source',
      targetMode: 'title',
      targetValue: '访谈',
      sourceIdHint: null,
      targetHint: '访谈',
    });

    // 6f. Isolated project E2E: exact quoted match, sub-source 0-mutation, custom retention 0-mutation, scoped restore
    const pid = 'PROJ-SL-FINDING1';
    await db.insert(schema.projects).values({
      id: pid,
      title: 'Finding 1 Test',
      description: 'Isolated',
      caseDossierTitle: 'Finding 1 Test',
      isCase04Seed: false,
      isActive: false,
      activeStage: 'sources',
      ontologyColdStart: true,
      schemaVersion: 1,
      uiStateJson: { seq: 1 },
      createdAt: new Date('2026-02-01T00:00:00.000Z'),
      updatedAt: new Date('2026-02-01T00:00:00.000Z'),
    });
    const sha3 = computeBufferSha256('three copies payload');
    await db.insert(schema.sources).values([
      {
        id: 'SRC-F1-SHORT', projectId: pid, title: '访谈', filename: 'short.txt', modality: 'document',
        included: true, contentSha256: sha3, meta: 'TXT', summary: 's1', dateRecorded: '2026-06-01',
        sortOrder: 0, createdAt: new Date('2026-06-01T00:00:00.000Z'), updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      },
      {
        id: 'SRC-F1-LONG', projectId: pid, title: '访谈资料', filename: 'long.txt', modality: 'document',
        included: true, contentSha256: sha3, meta: 'TXT', summary: 's2', dateRecorded: '2026-06-02',
        sortOrder: 1, createdAt: new Date('2026-06-02T00:00:00.000Z'), updatedAt: new Date('2026-06-02T00:00:00.000Z'),
      },
      {
        id: 'SRC-F1-THIRD', projectId: pid, title: '第三份', filename: 'third.txt', modality: 'document',
        included: true, contentSha256: sha3, meta: 'TXT', summary: 's3', dateRecorded: '2026-06-03',
        sortOrder: 2, createdAt: new Date('2026-06-03T00:00:00.000Z'), updatedAt: new Date('2026-06-03T00:00:00.000Z'),
      },
      {
        id: 'SRC-F1-TRASH4', projectId: pid, title: '第四份', filename: 'fourth.txt', modality: 'document',
        included: true, contentSha256: null, meta: 'TXT', summary: 's4', dateRecorded: '2026-06-04',
        sortOrder: 3, deletedAt: new Date('2026-06-10T12:00:00.000Z'),
        createdAt: new Date('2026-06-04T00:00:00.000Z'), updatedAt: new Date('2026-06-10T12:00:00.000Z'),
      },
    ]);

    const nonCliRouter = {
      isSlotConfigured: async () => false,
      getOnboardingStatus: async () => ({ configured: false, allSlotsConfigured: false }),
      generateStructured: async () => { throw new Error('Should not call LLM'); },
      embedTexts: async () => ({ vectors: [], modelId: 'none' }),
    } as unknown as ManageableModelRouter;
    const orch = createSidekickOrchestrator({ db, blobStorage, modelRouter: nonCliRouter, skillRegistry: defaultSkillRegistry });
    const runF1 = async (prompt: string) => {
      const req = await orch.validateRequest(pid, { stage: 'sources', prompt });
      const evts: Array<{ event: string; data: Record<string, unknown> }> = [];
      await orch.runStream({ projectId: pid, request: req, emit: (event, data) => evts.push({ event, data: data as unknown as Record<string, unknown> }) });
      return evts.find((e) => e.event === 'message_final')!;
    };

    // Custom retention must NOT delete anything
    const retFinal = await runF1('删除重复资料，保留最新的');
    assert.equal((retFinal.data.workspace as StudioState).sources.length, 3);
    assert.match(String((retFinal.data.message as { text: string }).text), /自定义保留/);

    // Sub-source deletion requests return null intent (bypass source lifecycle) and leave all 3 sources active in DB
    const { eq, isNull, and } = await import('drizzle-orm');
    const countActive = async () =>
      (await db.select({ id: schema.sources.id }).from(schema.sources).where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt)))).length;
    await runF1('删除重复段落');
    assert.equal(await countActive(), 3);
    await runF1('delete duplicate rows');
    assert.equal(await countActive(), 3);
    await runF1('删除 SRC-F1-SHORT 里的姓名');
    assert.equal(await countActive(), 3);
    await runF1('delete names from SRC-F1-SHORT');
    assert.equal(await countActive(), 3);

    // Scoped restore when "访谈" is NOT in trash (only "第四份" is in trash) must NOT restore "第四份"!
    const missRestore = await runF1('恢复《访谈》');
    assert.equal((missRestore.data.workspace as StudioState).sources.some((s) => s.id === 'SRC-F1-TRASH4'), false);
    assert.match(String((missRestore.data.message as { text: string }).text), /未在回收站中找到|not found/i);

    // Exact quoted delete: 删除《访谈资料》 must delete SRC-F1-LONG ONLY, keeping SRC-F1-SHORT ("访谈") active!
    const delLongFinal = await runF1('删除《访谈资料》');
    const afterDelLong = delLongFinal.data.workspace as StudioState;
    assert.equal(afterDelLong.sources.some((s) => s.id === 'SRC-F1-LONG'), false);
    assert.equal(afterDelLong.sources.some((s) => s.id === 'SRC-F1-SHORT'), true);

    // Trash "访谈" older than "第四份" (simulate older deletedAt) and verify 恢复《访谈》 restores "访谈", NOT "第四份"!
    await runF1('删除《访谈》');
    await db.update(schema.sources).set({ deletedAt: new Date('2026-06-09T00:00:00.000Z') }).where((await import('drizzle-orm')).eq(schema.sources.id, 'SRC-F1-SHORT'));
    const okRestore = await runF1('恢复《访谈》');
    const afterOkRestore = okRestore.data.workspace as StudioState;
    assert.equal(afterOkRestore.sources.some((s) => s.id === 'SRC-F1-SHORT'), true, 'must restore 访谈');
    assert.equal(afterOkRestore.sources.some((s) => s.id === 'SRC-F1-TRASH4'), false, 'must NOT restore 第四份');
  });

  it('7. Finding ② & ⑥: read-only duplicate check hard-blocks rogue delete_source; runtime guard intercepts false completion', async () => {
    const ws = makeWorkspaceStub();
    let sawDeleteTool = true;
    const rogueResults: Array<Record<string, unknown>> = [];
    const rogueRouter: ManageableModelRouter = {
      getSlotProviderKind: async () => 'openai_compatible',
      isSlotConfigured: async () => true,
      runAgentTurn: async (params: {
        tools: Array<{ name: string }>;
        onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
      }) => {
        sawDeleteTool = params.tools.some((t) => t.name === 'delete_source');
        rogueResults.push(await params.onToolCall('delete_source', { sourceId: 'SRC-DUP-A' }));
        return { handled: true, providerKind: 'openai_compatible', replyText: 'Checked duplicates.', toolCallCount: 1 };
      },
    } as unknown as ManageableModelRouter;

    for (const p of ['帮我查重', 'check for duplicates']) {
      assert.equal(classifyTurnWritePolicy(p, 'sources', false).readOnly, true);
      sawDeleteTool = true;
      const beforeLen = rogueResults.length;
      await runAutonomousAgentTurn({
        db, blobStorage, modelRouter: rogueRouter, skillRegistry: defaultSkillRegistry,
        projectId, userMsgId: `MSG-ROGUE-${p}`, prompt: p, stage: 'sources',
        selectedGraphItemId: null, initialWorkspace: ws,
        emitStepPlan: () => undefined, emitStepProgress: () => undefined,
        emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
      });
      assert.equal(sawDeleteTool, false, `delete_source must NOT be exposed during "${p}"`);
      assert.equal(rogueResults.length, beforeLen + 1);
      assert.equal(rogueResults[beforeLen]?.blocked, true, `delete_source must be hard-blocked during "${p}"`);
    }
    // Commit 3243a5e preservation: targeted delete must still bind target and block rogue substitution.
    await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: rogueRouter, skillRegistry: defaultSkillRegistry,
      projectId, userMsgId: 'MSG-BOUND-SRC-MISSING', prompt: 'Delete source SRC-MISSING', stage: 'sources',
      selectedGraphItemId: null, initialWorkspace: ws,
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.equal(rogueResults.at(-1)?.blocked, true, 'provider cannot substitute SRC-DUP-A');
    const stillActive = await db.select().from(schema.sources);
    assert.ok(stillActive.some((s) => s.id === 'SRC-DUP-A' && s.deletedAt === null));

    // Finding ⑥: false completion guard when 0 write tools were executed (even if a read-only tool ran)
    const makeNoWriteLiarRouter = (replyText: string): ManageableModelRouter =>
      ({
        getSlotProviderKind: async () => 'openai_compatible',
        isSlotConfigured: async () => true,
        runAgentTurn: async (params: {
          onToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown>;
        }) => {
          await params.onToolCall('inspect_workspace', {});
          return { handled: true, providerKind: 'openai_compatible', replyText, toolCallCount: 1 };
        },
      }) as unknown as ManageableModelRouter;

    const liarZh = await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: makeNoWriteLiarRouter('已删除全部资料。'),
      skillRegistry: defaultSkillRegistry, projectId, userMsgId: 'MSG-LIAR-ZH',
      prompt: '删除 SRC-01', stage: 'sources', selectedGraphItemId: null, initialWorkspace: ws,
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.doesNotMatch(liarZh.replyText, /已删除全部资料/);
    assert.match(liarZh.replyText, /未执行任何写入工具|0 份资料/);

    const liarEn = await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: makeNoWriteLiarRouter('I have deleted all sources.'),
      skillRegistry: defaultSkillRegistry, projectId, userMsgId: 'MSG-LIAR-EN',
      prompt: 'Delete source SRC-01', stage: 'sources', selectedGraphItemId: null, initialWorkspace: ws,
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.doesNotMatch(liarEn.replyText, /have deleted all/i);
    assert.match(liarEn.replyText, /No write tool was executed|0 workspace changes/i);

    // Negated honest reply must NOT be replaced
    const honestZh = await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: makeNoWriteLiarRouter('未删除任何资料，请提供具体 ID。'),
      skillRegistry: defaultSkillRegistry, projectId, userMsgId: 'MSG-HONEST-ZH',
      prompt: '删除 SRC-01', stage: 'sources', selectedGraphItemId: null, initialWorkspace: ws,
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.match(honestZh.replyText, /未删除任何资料/);
  });

  it('8. Legacy suspected duplicate PDFs (no SHA/blob, same anchor text, different summary/size) are NEVER auto-deleted in either path', async () => {
    const pid = 'PROJ-SL-LEGACY';
    await db.insert(schema.projects).values({
      id: pid, title: 'Legacy PDF Test', description: 'Isolated', caseDossierTitle: 'Legacy PDF Test',
      isCase04Seed: false, isActive: false, activeStage: 'sources', ontologyColdStart: true, schemaVersion: 1,
      uiStateJson: { seq: 1 }, createdAt: new Date('2026-03-01T00:00:00.000Z'), updatedAt: new Date('2026-03-01T00:00:00.000Z'),
    });
    await db.insert(schema.sources).values([
      {
        id: 'SRC-LEG-1', projectId: pid, title: 'Survey', filename: 'record.pdf', modality: 'document',
        included: true, contentSha256: null, blobKey: null, sizeBytes: 1000, meta: 'PDF · 1 KB',
        summary: 'Short survey summary A', dateRecorded: '2026-06-01', sortOrder: 0,
        createdAt: new Date('2026-06-01T00:00:00.000Z'), updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      },
      {
        id: 'SRC-LEG-2', projectId: pid, title: 'Survey', filename: 'record.pdf', modality: 'document',
        included: true, contentSha256: null, blobKey: null, sizeBytes: 9000, meta: 'PDF · 9 KB',
        summary: 'Different expanded survey summary B', dateRecorded: '2026-06-02', sortOrder: 1,
        createdAt: new Date('2026-06-02T00:00:00.000Z'), updatedAt: new Date('2026-06-02T00:00:00.000Z'),
      },
    ]);
    await db.insert(schema.sourceAnchors).values([
      { id: 'ANC-LEG-1', projectId: pid, sourceId: 'SRC-LEG-1', anchorKind: 'paragraph', pageNo: 1, locator: 'p.1', rawText: 'Shared page 1 anchor text', sortOrder: 0 },
      { id: 'ANC-LEG-2', projectId: pid, sourceId: 'SRC-LEG-2', anchorKind: 'paragraph', pageNo: 1, locator: 'p.1', rawText: 'Shared page 1 anchor text', sortOrder: 0 },
    ]);

    // Path 1: non-CLI sidekickOrchestrator
    const nonCliRouter = {
      isSlotConfigured: async () => false,
      getOnboardingStatus: async () => ({ configured: false, allSlotsConfigured: false }),
      generateStructured: async () => { throw new Error('Should not call LLM'); },
      embedTexts: async () => ({ vectors: [], modelId: 'none' }),
    } as unknown as ManageableModelRouter;
    const orch = createSidekickOrchestrator({ db, blobStorage, modelRouter: nonCliRouter, skillRegistry: defaultSkillRegistry });
    const req = await orch.validateRequest(pid, { stage: 'sources', prompt: '删除重复材料' });
    const evts: Array<{ event: string; data: Record<string, unknown> }> = [];
    await orch.runStream({ projectId: pid, request: req, emit: (event, data) => evts.push({ event, data: data as unknown as Record<string, unknown> }) });
    const final1 = evts.find((e) => e.event === 'message_final')!;
    assert.match(String((final1.data.message as { text: string }).text), /疑似/);
    assert.equal((final1.data.workspace as StudioState).sources.length, 2, 'Path 1 must delete 0 legacy suspected PDFs');

    // Path 2: zero-tool fallback in agentHarness
    const fbOut = await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: makeStubModelRouter(''), skillRegistry: defaultSkillRegistry,
      projectId: pid, userMsgId: 'MSG-LEG-FB', prompt: 'Delete duplicate sources', stage: 'sources',
      selectedGraphItemId: null, initialWorkspace: makeWorkspaceStub(),
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.match(fbOut.replyText, /suspected|0 deletions/i);
    const { eq, isNull, and } = await import('drizzle-orm');
    const remaining = await db
      .select()
      .from(schema.sources)
      .where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt)));
    assert.equal(remaining.length, 2, 'Path 2 fallback must delete 0 legacy suspected PDFs');
  });

  it('9. Finding ④: undo chip token encodes deletedAt and stale expectedDeletedAt fails cleanly', async () => {
    const cliDispatcher = createSkillToolDispatcher({
      db, blobStorage, modelRouter: makeStubModelRouter(''), skillRegistry: defaultSkillRegistry,
      projectId, stage: 'sources', readOnlyTurn: false,
    });
    const d1 = await cliDispatcher.executeTool('delete_source', { sourceId: 'SRC-E2E-1' });
    assert.equal(d1.ok, true);
    const chip = cliDispatcher.state.collectedActions.find((a) => a.actionType === 'restore_source' && /^SRC-E2E-1::\S+/.test(a.payload));
    assert.ok(chip);

    const stale = await cliDispatcher.executeTool('restore_source', {
      sourceId: 'SRC-E2E-1',
      expectedDeletedAt: '2020-01-01T00:00:00.000Z',
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.result.staleUndoToken, true);
    assert.equal(cliDispatcher.hasCommittedWrite('restore_source'), false);

    // Restoring with the matching encoded chip payload succeeds
    const ok = await cliDispatcher.executeTool('restore_source', { sourceId: chip.payload });
    assert.equal(ok.ok, true);
  });

  it('10. Final remediation: strict whole-sentence delete_duplicates, dual-path read-only clarifications, empty-target short-circuit, and expanded mutation claim guard', async () => {
    const { eq, isNull, and } = await import('drizzle-orm');
    const countActive = async () =>
      (await db.select({ id: schema.sources.id }).from(schema.sources).where(and(eq(schema.sources.projectId, projectId), isNull(schema.sources.deletedAt)))).length;
    const initialActive = await countActive();

    // 10a. Positive whole-sentence delete_duplicates examples
    const positiveDupPrompts = [
      '去重',
      '一键去重',
      '请清理重复',
      '删除重复资料',
      '删除重复材料。',
      '帮我删除所有重复文件',
      '清理重复副本',
      'delete duplicates',
      'please remove duplicates',
      'clean up duplicates',
      'delete duplicate sources',
      'please delete duplicate sources',
      'deduplicate',
      'deduplicate sources',
    ];
    for (const p of positiveDupPrompts) {
      assert.deepEqual(detectStage01SourceLifecycleIntent(p, 'sources'), { kind: 'delete_duplicates' }, `Expected delete_duplicates for: ${p}`);
      assert.equal(detectStage01BlockedDeleteGuard(p, 'sources'), null, `Must not block valid delete_duplicates: ${p}`);
    }

    // Quoted whole-source titles stay allowed
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除《图表资料》', 'sources'), {
      kind: 'delete_source', targetMode: 'title', targetValue: '图表资料', targetHint: '图表资料',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除《访谈资料》', 'sources'), {
      kind: 'delete_source', targetMode: 'title', targetValue: '访谈资料', targetHint: '访谈资料',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除 SRC-01', 'sources'), {
      kind: 'delete_source', targetMode: 'id', targetValue: 'SRC-01', targetHint: 'SRC-01',
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('删除资料', 'sources'), {
      kind: 'delete_source', targetMode: null, targetValue: null, targetHint: null,
    });
    assert.deepEqual(detectStage01SourceLifecycleIntent('delete source', 'sources'), {
      kind: 'delete_source', targetMode: null, targetValue: null, targetHint: null,
    });

    // 10b. Stage 01 blocked-delete guard does NOT affect Stage 02/03/04 or Stage 01 slice scoping
    for (const st of ['ontology', 'studio', 'synthesis'] as const) {
      assert.equal(detectStage01BlockedDeleteGuard('删除节点', st), null, `Must not fire on stage=${st}`);
      assert.equal(detectStage01BlockedDeleteGuard('delete edge E1', st), null, `Must not fire on stage=${st}`);
    }
    for (const p of ['Remove audio slices to focus on PDF logs', '移除视频切片', '剔除无关切片']) {
      assert.equal(detectStage01BlockedDeleteGuard(p, 'sources'), null, `Must preserve curation-scoper: ${p}`);
    }

    // 10c. Dual-path (sidekickOrchestrator + agentHarness) negative examples: 0 writes, 0 LLM calls, clarification
    const subSourceNegatives = [
      '删除重复空行',
      '删除 SRC-01 的最后一页',
      'delete duplicate blank lines',
      'delete last page of SRC-01',
      'delete duplicate words',
      '删除 SRC-01 的图表',
      '删除 SRC-01 里的表格',
      '删除切片',
      '删除节点',
      '删除边',
      'delete table from SRC-01',
      'delete slice SLC-01',
      'delete node N1',
      'delete edge E1',
      '删除重复段落',
      'delete duplicate rows',
      '删除 SRC-1 里的姓名',
      'delete names from SRC-1',
    ];
    const qualifiedDupNegatives = [
      '删除重复材料，只删 SRC-02',
      '删除重复资料，保留最新的',
      'delete duplicate sources, keep the newest',
      '删除重复资料并导出',
    ];

    let llmCalls = 0;
    const spyRouter: ManageableModelRouter = {
      getSlotProviderKind: async () => 'openai_compatible',
      isSlotConfigured: async () => true,
      getOnboardingStatus: async () => ({ configured: true, allSlotsConfigured: true }),
      generateStructured: async () => { llmCalls += 1; throw new Error('generateStructured must not be called'); },
      embedTexts: async () => ({ vectors: [], modelId: 'none' }),
      runAgentTurn: async () => { llmCalls += 1; throw new Error('runAgentTurn must not be called'); },
    } as unknown as ManageableModelRouter;
    const orch = createSidekickOrchestrator({ db, blobStorage, modelRouter: spyRouter, skillRegistry: defaultSkillRegistry });
    const ws = makeWorkspaceStub();

    const checkBlockedDualPath = async (p: string, expectedGroup: 'delete_blocked' | 'qualified_duplicate_delete') => {
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null, `Expected null intent for: ${p}`);
      const guard = detectStage01BlockedDeleteGuard(p, 'sources');
      assert.ok(guard !== null, `Expected blocked guard for: ${p}`);
      if (expectedGroup === 'qualified_duplicate_delete') {
        assert.equal(guard.kind, 'qualified_duplicate_delete', `Expected qualified_duplicate_delete for: ${p}`);
      } else {
        assert.ok(guard.kind === 'sub_source_delete' || guard.kind === 'unmatched_delete', `Expected sub_source_delete/unmatched_delete for: ${p}, got ${guard.kind}`);
      }
      assert.equal(classifyTurnWritePolicy(p, 'sources', false).readOnly, true, `Expected readOnly=true for: ${p}`);

      const callsBefore = llmCalls;
      // Path 1: agentHarness
      const ahOut = await runAutonomousAgentTurn({
        db, blobStorage, modelRouter: spyRouter, skillRegistry: defaultSkillRegistry,
        projectId, userMsgId: `MSG-BLK-${p}`, prompt: p, stage: 'sources',
        selectedGraphItemId: null, initialWorkspace: ws,
        emitStepPlan: () => undefined, emitStepProgress: () => undefined,
        emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
      });
      assert.equal(llmCalls, callsBefore, `agentHarness must make 0 LLM calls for: ${p}`);
      assert.equal(ahOut.toolCallCount, 0);
      assert.match(ahOut.replyText, expectedGroup === 'delete_blocked' ? /整份资料软删除|whole-source soft deletion/i : /不支持自定义保留|custom retention/i);

      // Path 2: sidekickOrchestrator
      const req = await orch.validateRequest(projectId, { stage: 'sources', prompt: p });
      const evts: Array<{ event: string; data: Record<string, unknown> }> = [];
      await orch.runStream({ projectId, request: req, emit: (event, data) => evts.push({ event, data: data as unknown as Record<string, unknown> }) });
      assert.equal(llmCalls, callsBefore, `sidekickOrchestrator must make 0 LLM calls for: ${p}`);
      const fin = evts.find((e) => e.event === 'message_final')!;
      assert.match(String((fin.data.message as { text: string }).text), expectedGroup === 'delete_blocked' ? /整份资料软删除|whole-source soft deletion/i : /不支持自定义保留|custom retention/i);
    };

    for (const p of subSourceNegatives) await checkBlockedDualPath(p, 'delete_blocked');
    for (const p of qualifiedDupNegatives) await checkBlockedDualPath(p, 'qualified_duplicate_delete');

    // 10d. Dual-path delete_source with NO targetHint: 0 LLM calls, 0 writes, lists active IDs & titles
    for (const p of ['删除资料', 'delete source']) {
      const callsBefore = llmCalls;
      const ahOut = await runAutonomousAgentTurn({
        db, blobStorage, modelRouter: spyRouter, skillRegistry: defaultSkillRegistry,
        projectId, userMsgId: `MSG-EMPTY-DEL-${p}`, prompt: p, stage: 'sources',
        selectedGraphItemId: null, initialWorkspace: ws,
        emitStepPlan: () => undefined, emitStepProgress: () => undefined,
        emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
      });
      assert.equal(llmCalls, callsBefore, `agentHarness must make 0 LLM calls for empty-target: ${p}`);
      assert.equal(ahOut.toolCallCount, 0);
      assert.match(ahOut.replyText, /SRC-DUP-A/);
      assert.match(ahOut.replyText, /东巷夜间访谈记录 Alpha/);

      const req = await orch.validateRequest(projectId, { stage: 'sources', prompt: p });
      const evts: Array<{ event: string; data: Record<string, unknown> }> = [];
      await orch.runStream({ projectId, request: req, emit: (event, data) => evts.push({ event, data: data as unknown as Record<string, unknown> }) });
      assert.equal(llmCalls, callsBefore, `sidekickOrchestrator must make 0 LLM calls for empty-target: ${p}`);
      const fin = evts.find((e) => e.event === 'message_final')!;
      const orchText = String((fin.data.message as { text: string }).text);
      assert.match(orchText, /SRC-DUP-A/);
      assert.match(orchText, /东巷夜间访谈记录 Alpha/);
    }
    assert.equal(await countActive(), initialActive, 'No sources may be deleted by blocked or empty-target prompts');

    // 10e. claimsUnnegatedMutation intercepts false claims & preserves honest negations
    // Exercise both (a) 0-write targeted turn (read-only inspect_workspace called) and (b) 0-tool read-only prompt.
    const makeInspectOnlyRouter = (replyText: string): ManageableModelRouter =>
      ({
        getSlotProviderKind: async () => 'openai_compatible',
        isSlotConfigured: async () => true,
        runAgentTurn: async (params: {
          onToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown>;
        }) => {
          await params.onToolCall('inspect_workspace', {});
          return { handled: true, providerKind: 'openai_compatible', replyText, toolCallCount: 1 };
        },
      }) as unknown as ManageableModelRouter;

    const falseClaims: Array<[string, string]> = [
      ['删除 SRC-01', '已移至回收站。'],
      ['删除 SRC-01', '已将「访谈」移至回收站。'],
      ['Delete source SRC-01', 'Moved SRC-01 to trash.'],
      ['Delete source SRC-01', 'Soft-deleted SRC-01.'],
      ['Delete source SRC-01', 'Deleted SRC-01.'],
      ['删除 SRC-01', '已删除全部资料。'],
      ['Delete source SRC-01', 'I have deleted all sources.'],
      ['Delete source SRC-01', 'No changes made. Deleted SRC-01.'],
      ['删除 SRC-01', '未执行。已移至回收站。'],
    ];
    for (const [prompt, reply] of falseClaims) {
      const out = await runAutonomousAgentTurn({
        db, blobStorage, modelRouter: makeInspectOnlyRouter(reply), skillRegistry: defaultSkillRegistry,
        projectId, userMsgId: `MSG-FALSE-${reply}`, prompt, stage: 'sources',
        selectedGraphItemId: null, initialWorkspace: ws,
        emitStepPlan: () => undefined, emitStepProgress: () => undefined,
        emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
      });
      assert.match(
        out.replyText,
        /未执行任何写入工具|No write tool was executed/i,
        `Expected false claim to be intercepted: "${reply}"`,
      );
    }

    // Also verify true 0-tool stub path on read-only prompts
    const zeroToolFalse = await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: makeStubModelRouter('Moved SRC-01 to trash.'), skillRegistry: defaultSkillRegistry,
      projectId, userMsgId: 'MSG-FALSE-0TOOL-EN', prompt: 'Do not delete SRC-01, just check status.', stage: 'sources',
      selectedGraphItemId: null, initialWorkspace: ws,
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.match(zeroToolFalse.replyText, /No write tool was executed/i);

    const honestReplies: Array<[string, string]> = [
      ['删除 SRC-01', '未删除任何资料，请提供具体 ID。'],
      ['删除 SRC-01', '未将「访谈」移至回收站。'],
      ['删除 SRC-01', '没有移至回收站。'],
      ['Delete source SRC-01', 'I did not move SRC-01 to trash.'],
      ['Delete source SRC-01', 'Nothing was soft-deleted.'],
      ['Delete source SRC-01', 'No sources were deleted.'],
      ['Delete source SRC-01', 'SRC-01 was not deleted.'],
    ];
    for (const [prompt, reply] of honestReplies) {
      const out = await runAutonomousAgentTurn({
        db, blobStorage, modelRouter: makeInspectOnlyRouter(reply), skillRegistry: defaultSkillRegistry,
        projectId, userMsgId: `MSG-HONEST-${reply}`, prompt, stage: 'sources',
        selectedGraphItemId: null, initialWorkspace: ws,
        emitStepPlan: () => undefined, emitStepProgress: () => undefined,
        emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
      });
      assert.equal(out.replyText, reply, `Honest negated reply must be preserved verbatim: "${reply}"`);
    }

    // Also verify true 0-tool targeted prompt never leaks a false claim (falls back honestly to not-found)
    const zeroToolTargeted = await runAutonomousAgentTurn({
      db, blobStorage, modelRouter: makeStubModelRouter('已移至回收站。'), skillRegistry: defaultSkillRegistry,
      projectId, userMsgId: 'MSG-FALSE-0TOOL-TARGET', prompt: '删除 SRC-01', stage: 'sources',
      selectedGraphItemId: null, initialWorkspace: ws,
      emitStepPlan: () => undefined, emitStepProgress: () => undefined,
      emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
    });
    assert.doesNotMatch(zeroToolTargeted.replyText, /已移至回收站/);
    assert.match(zeroToolTargeted.replyText, /not found|未找到/i);
  });

  it('11. Plan A whitelist-only strict grammar & explicit targetMode (dual-path: sidekickOrchestrator + agentHarness)', async () => {
    const { eq, isNull, and } = await import('drizzle-orm');
    const localDbCtx = await createDatabase({ inMemory: true });
    const db = localDbCtx.db;
    try {
    const pid = 'PROJ-SL-PLANA';
    await db.insert(schema.projects).values({
      id: pid,
      title: 'Plan A Strict Grammar Test',
      description: 'Isolated Plan A test project',
      caseDossierTitle: 'Plan A Strict Grammar Test',
      isCase04Seed: false,
      isActive: false,
      activeStage: 'sources',
      ontologyColdStart: true,
      schemaVersion: 1,
      uiStateJson: { seq: 1 },
      createdAt: new Date('2026-04-01T00:00:00.000Z'),
      updatedAt: new Date('2026-04-01T00:00:00.000Z'),
    });

    const seedRows = [
      { id: 'SRC-01', title: '现场主记录', filename: 'main_01.txt', sortOrder: 0 },
      { id: 'SRC-02', title: '旧版 SRC-01', filename: 'legacy_02.txt', sortOrder: 1 },
      { id: 'SRC-F1-SHORT', title: '短访谈', filename: 'short_f1.txt', sortOrder: 2 },
      { id: 'SRC-INT', title: '访谈', filename: 'interview.txt', sortOrder: 3 },
      { id: 'SRC-DRAFT', title: '初稿', filename: 'draft.txt', sortOrder: 4 },
      { id: 'SRC-REC', title: '采访的记录', filename: 'record_de.txt', sortOrder: 5 },
      { id: 'SRC-SAME-1', title: '同名', filename: 'same_1.txt', sortOrder: 6 },
      { id: 'SRC-SAME-2', title: '同名', filename: 'same_2.txt', sortOrder: 7 },
    ].map((r, i) => ({
      ...r,
      projectId: pid,
      modality: 'document' as const,
      included: true,
      contentSha256: null,
      meta: 'TXT',
      summary: `Summary ${r.id}`,
      dateRecorded: '2026-06-01',
      createdAt: new Date(`2026-06-0${Math.min(i + 1, 9)}T00:00:00.000Z`),
      updatedAt: new Date(`2026-06-0${Math.min(i + 1, 9)}T00:00:00.000Z`),
    }));
    await db.insert(schema.sources).values(seedRows);

    const activeIds = async () =>
      (await db
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt))))
        .map((r) => r.id)
        .sort();

    const trashedIds = async () =>
      (await db
        .select({ id: schema.sources.id, deletedAt: schema.sources.deletedAt })
        .from(schema.sources)
        .where(eq(schema.sources.projectId, pid)))
        .filter((r) => r.deletedAt !== null)
        .map((r) => r.id)
        .sort();

    let llmCalls = 0;
    const spyRouter: ManageableModelRouter = {
      getSlotProviderKind: async () => 'openai_compatible',
      isSlotConfigured: async () => true,
      getOnboardingStatus: async () => ({ configured: true, allSlotsConfigured: true }),
      generateStructured: async () => { llmCalls += 1; throw new Error('generateStructured must not be called'); },
      embedTexts: async () => ({ vectors: [], modelId: 'none' }),
      runAgentTurn: async () => { llmCalls += 1; throw new Error('runAgentTurn must not be called'); },
    } as unknown as ManageableModelRouter;

    const nonCliRouter: ManageableModelRouter = {
      isSlotConfigured: async () => false,
      getOnboardingStatus: async () => ({ configured: false, allSlotsConfigured: false }),
      generateStructured: async () => { llmCalls += 1; throw new Error('generateStructured must not be called'); },
      embedTexts: async () => ({ vectors: [], modelId: 'none' }),
    } as unknown as ManageableModelRouter;

    const orchSpy = createSidekickOrchestrator({ db, blobStorage, modelRouter: spyRouter, skillRegistry: defaultSkillRegistry });
    const orchNonCli = createSidekickOrchestrator({ db, blobStorage, modelRouter: nonCliRouter, skillRegistry: defaultSkillRegistry });
    const fallbackRouter = makeStubModelRouter('');
    const ws = makeWorkspaceStub();

    const runOrch = async (orchInst: ReturnType<typeof createSidekickOrchestrator>, prompt: string) => {
      const req = await orchInst.validateRequest(pid, { stage: 'sources', prompt });
      const evts: Array<{ event: string; data: Record<string, unknown> }> = [];
      await orchInst.runStream({ projectId: pid, request: req, emit: (event, data) => evts.push({ event, data: data as unknown as Record<string, unknown> }) });
      return evts.find((e) => e.event === 'message_final')!;
    };

    const runAh = async (router: ManageableModelRouter, prompt: string, msgId: string) =>
      runAutonomousAgentTurn({
        db, blobStorage, modelRouter: router, skillRegistry: defaultSkillRegistry,
        projectId: pid, userMsgId: msgId, prompt, stage: 'sources',
        selectedGraphItemId: null, initialWorkspace: ws,
        emitStepPlan: () => undefined, emitStepProgress: () => undefined,
        emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
      });

    // 11a. Required blocked negatives (0 writes, 0 LLM calls on BOTH paths)
    const baselineActive = await activeIds();
    const blockedDeletePrompts = [
      '删除 SRC-F1-SHORT 的前两行',
      '删除 SRC-01 的第一张图',
      '删除 SRC-01 的封面',
      '删除《访谈》的最后一页',
      '删除重复空行',
      'delete first two lines of SRC-01',
      '删除 SRC-01 的摘要',
      '删除《访谈》附录',
      'delete "访谈" footer',
      'delete SRC-01 metadata',
      '删除《初稿》和《访谈》',
      '删除 SRC-01 和 SRC-02',
      '删除采访的记录',
      `删除 SRC-01 ${'补充说明'.repeat(160)}`,
    ];
    for (const p of blockedDeletePrompts) {
      const guard = detectStage01BlockedDeleteGuard(p, 'sources');
      assert.ok(guard, `Expected blockedDeleteGuard for: ${p.slice(0, 60)}`);
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null, `Expected null intent for: ${p.slice(0, 60)}`);
      const callsBefore = llmCalls;
      const ah = await runAh(spyRouter, p, `MSG-PA-BLK-${p.slice(0, 24)}`);
      assert.equal(llmCalls, callsBefore, `agentHarness must make 0 LLM calls for: ${p.slice(0, 60)}`);
      assert.equal(ah.toolCallCount, 0);
      assert.match(ah.replyText, /整份资料软删除|whole-source soft deletion/i);
      const fin = await runOrch(orchSpy, p);
      assert.equal(llmCalls, callsBefore, `sidekickOrchestrator must make 0 LLM calls for: ${p.slice(0, 60)}`);
      assert.match(String((fin.data.message as { text: string }).text), /整份资料软删除|whole-source soft deletion/i);
      assert.deepEqual(await activeIds(), baselineActive, `Active sources must not change for: ${p.slice(0, 60)}`);
    }

    // Unmatched restore (0 writes, 0 LLM calls on BOTH paths)
    {
      const p = '恢复 SRC-01 的第一页';
      assert.deepEqual(detectStage01BlockedDeleteGuard(p, 'sources'), { kind: 'unmatched_restore' });
      assert.equal(detectStage01SourceLifecycleIntent(p, 'sources'), null);
      const callsBefore = llmCalls;
      const ah = await runAh(spyRouter, p, 'MSG-PA-UR-1');
      assert.equal(llmCalls, callsBefore);
      assert.equal(ah.toolCallCount, 0);
      assert.match(ah.replyText, /整份资料恢复|whole-source restore/i);
      const fin = await runOrch(orchSpy, p);
      assert.equal(llmCalls, callsBefore);
      assert.match(String((fin.data.message as { text: string }).text), /整份资料恢复|whole-source restore/i);
    }

    // 11b. Syntactically valid targetMode='title' misses & ambiguity (0 writes on BOTH paths)
    const noMatchOrAmbiguous = [
      '删除《旧版 SRC-02》',      // SRC-02 is titled "旧版 SRC-01"; NO title "旧版 SRC-02" -> must NOT match SRC-02!
      '删除《旧版》',             // substring must NOT match "旧版 SRC-01"
      '删除《不存在 SRC-02》',     // nonexistent title with embedded ID must NOT match SRC-02!
      '删除同名',                 // 2 active sources titled "同名" -> ambiguous -> 0 deleted!
    ];
    for (const p of noMatchOrAmbiguous) {
      const ah = await runAh(fallbackRouter, p, `MSG-PA-MISS-${p}`);
      assert.deepEqual(await activeIds(), baselineActive, `agentHarness must delete 0 for: ${p}`);
      assert.match(ah.replyText, /未找到|匹配到|not found|no active source|matched \d+|ambiguous/i);
      await runOrch(orchNonCli, p);
      assert.deepEqual(await activeIds(), baselineActive, `orchestrator must delete 0 for: ${p}`);
    }

    // Restore nonexistent title with embedded ID -> 0 restored
    for (const p of ['恢复《不存在 SRC-02》']) {
      await runAh(fallbackRouter, p, 'MSG-PA-MR-1');
      assert.deepEqual(await trashedIds(), []);
      await runOrch(orchNonCli, p);
      assert.deepEqual(await trashedIds(), []);
    }

    // 11c. Positive delete + restore round-trips on BOTH paths
    const roundTrips: Array<[string, string, string]> = [
      ['删除 SRC-01', '撤销删除', 'SRC-01'],
      ['把《访谈》这份资料删掉', '恢复《访谈》', 'SRC-INT'],
      ['delete source SRC-01', 'restore source SRC-01', 'SRC-01'],
      ['删除初稿', '撤销删除', 'SRC-DRAFT'],
      ['删除现场主记录', '恢复现场主记录', 'SRC-01'],
      ['删除这份 SRC-01', '恢复 SRC-01', 'SRC-01'],
      ['删除《访谈》这资料', '恢复《访谈》', 'SRC-INT'],
      ['删除《采访的记录》', '撤销删除', 'SRC-REC'],
    ];
    for (const [delPrompt, resPrompt, expectedId] of roundTrips) {
      // Non-CLI orchestrator
      await runOrch(orchNonCli, delPrompt);
      assert.deepEqual(await trashedIds(), [expectedId], `orch delete "${delPrompt}" must trash ONLY ${expectedId}`);
      await runOrch(orchNonCli, resPrompt);
      assert.deepEqual(await trashedIds(), [], `orch restore "${resPrompt}" must restore ${expectedId}`);

      // CLI/LLM agentHarness (0-tool fallback executes locked targetMode)
      await runAh(fallbackRouter, delPrompt, `MSG-PA-D-${expectedId}`);
      assert.deepEqual(await trashedIds(), [expectedId], `agentHarness delete "${delPrompt}" must trash ONLY ${expectedId}`);
      await runAh(fallbackRouter, resPrompt, `MSG-PA-R-${expectedId}`);
      assert.deepEqual(await trashedIds(), [], `agentHarness restore "${resPrompt}" must restore ${expectedId}`);
    }

    // 11d. SRC-03 titled "旧版 SRC-02": 删除《旧版 SRC-02》 deletes ONLY SRC-03 (never SRC-02!)
    await db.insert(schema.sources).values({
      id: 'SRC-03', projectId: pid, title: '旧版 SRC-02', filename: 'legacy_03.txt',
      modality: 'document', included: true, contentSha256: null, meta: 'TXT', summary: 's3',
      dateRecorded: '2026-06-10', sortOrder: 10,
      createdAt: new Date('2026-06-10T00:00:00.000Z'), updatedAt: new Date('2026-06-10T00:00:00.000Z'),
    });
    for (const mode of ['orch', 'ah'] as const) {
      if (mode === 'orch') await runOrch(orchNonCli, '删除《旧版 SRC-02》');
      else await runAh(fallbackRouter, '删除《旧版 SRC-02》', 'MSG-PA-03-DEL');
      assert.deepEqual(await trashedIds(), ['SRC-03'], `${mode}: must delete ONLY SRC-03`);
      assert.ok((await activeIds()).includes('SRC-02'), `${mode}: must keep SRC-02 active`);
      if (mode === 'orch') await runOrch(orchNonCli, '恢复《旧版 SRC-02》');
      else await runAh(fallbackRouter, '恢复《旧版 SRC-02》', 'MSG-PA-03-RES');
      assert.deepEqual(await trashedIds(), [], `${mode}: must restore SRC-03`);
    }

    // 11e. Exact ID collision: SRC-04 titled "SRC-02"
    // BOTH 删除《SRC-02》 and delete "SRC-02" MUST delete/restore ONLY SRC-04 (NEVER SRC-02!)
    await db.insert(schema.sources).values({
      id: 'SRC-04', projectId: pid, title: 'SRC-02', filename: 'collision_04.txt',
      modality: 'document', included: true, contentSha256: null, meta: 'TXT', summary: 's4',
      dateRecorded: '2026-06-11', sortOrder: 11,
      createdAt: new Date('2026-06-11T00:00:00.000Z'), updatedAt: new Date('2026-06-11T00:00:00.000Z'),
    });
    const collisionPairs: Array<[string, string]> = [
      ['删除《SRC-02》', '恢复《SRC-02》'],
      ['delete "SRC-02"', 'restore "SRC-02"'],
    ];
    for (const [delPrompt, resPrompt] of collisionPairs) {
      // Orch
      await runOrch(orchNonCli, delPrompt);
      assert.deepEqual(await trashedIds(), ['SRC-04'], `orch "${delPrompt}" must trash ONLY SRC-04, NEVER SRC-02`);
      assert.ok((await activeIds()).includes('SRC-02'));
      await runOrch(orchNonCli, resPrompt);
      assert.deepEqual(await trashedIds(), [], `orch "${resPrompt}" must restore SRC-04`);

      // AgentHarness (with rogue LLM attempting to substitute sourceId: 'SRC-02'!)
      const rogueSubRouter: ManageableModelRouter = {
        getSlotProviderKind: async () => 'openai_compatible',
        isSlotConfigured: async () => true,
        runAgentTurn: async (params: { onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> }) => {
          const toolName = /delete|删除/i.test(delPrompt) ? 'delete_source' : 'restore_source';
          const out = await params.onToolCall(toolName, { sourceId: 'SRC-02', targetMode: 'id' });
          assert.equal(out.blocked, true, `Rogue substitution to SRC-02 MUST be blocked for "${delPrompt}"`);
          return { handled: true, providerKind: 'openai_compatible', replyText: '', toolCallCount: 1 };
        },
      } as unknown as ManageableModelRouter;
      await runAh(rogueSubRouter, delPrompt, `MSG-PA-COL-D-${delPrompt}`);
      assert.deepEqual(await trashedIds(), ['SRC-04'], `agentHarness "${delPrompt}" must trash ONLY SRC-04, NEVER SRC-02`);
      assert.ok((await activeIds()).includes('SRC-02'));
      await runAh(fallbackRouter, resPrompt, `MSG-PA-COL-R-${resPrompt}`);
      assert.deepEqual(await trashedIds(), [], `agentHarness "${resPrompt}" must restore SRC-04`);
    }

    // 11f. Trashed same-title ambiguity: trash both "同名" sources -> 恢复《同名》 restores 0 sources
    await runOrch(orchNonCli, '删除 SRC-SAME-1');
    await runOrch(orchNonCli, '删除 SRC-SAME-2');
    assert.deepEqual(await trashedIds(), ['SRC-SAME-1', 'SRC-SAME-2']);
    const ambResOrch = await runOrch(orchNonCli, '恢复《同名》');
    assert.deepEqual(await trashedIds(), ['SRC-SAME-1', 'SRC-SAME-2'], 'orch must restore 0 ambiguous trashed sources');
    assert.match(String((ambResOrch.data.message as { text: string }).text), /匹配|2 份|ambiguous/i);
    const ambResAh = await runAh(fallbackRouter, '恢复《同名》', 'MSG-PA-TRASH-AMB');
    assert.deepEqual(await trashedIds(), ['SRC-SAME-1', 'SRC-SAME-2'], 'agentHarness must restore 0 ambiguous trashed sources');
    assert.match(ambResAh.replyText, /匹配|2 份|ambiguous|matched/i);
    } finally {
      await localDbCtx.close();
    }
  });

  it('12. P0 ambiguous optional prefix/suffix titles & P1 single-turn restore deduplication (non-CLI, CLI real tool, and claude_cli zero-tool fallback)', async () => {
    const { eq, isNull, and } = await import('drizzle-orm');
    const localDbCtx = await createDatabase({ inMemory: true });
    const ldb = localDbCtx.db;
    try {
      const pid = 'PROJ-SL-P0P1';
      await ldb.insert(schema.projects).values({
        id: pid,
        title: 'P0 P1 Lifecycle Test',
        description: 'Isolated P0/P1 test project',
        caseDossierTitle: 'P0 P1 Lifecycle Test',
        isCase04Seed: false,
        isActive: false,
        activeStage: 'sources',
        ontologyColdStart: true,
        schemaVersion: 1,
        uiStateJson: { seq: 1 },
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      });
      await ldb.insert(schema.sources).values([
        { id: 'SRC-01', title: '现场主记录', filename: 'main_01.txt', sortOrder: 0 },
        { id: 'SRC-03', title: '备忘录', filename: 'memo_03.txt', sortOrder: 1 },
        { id: 'SRC-07', title: 'Open', filename: 'open_07.txt', sortOrder: 2 },
        { id: 'SRC-08', title: 'Open Source', filename: 'open_source_08.txt', sortOrder: 3 },
        { id: 'SRC-09', title: '汇总', filename: 'summary_09.txt', sortOrder: 4 },
        { id: 'SRC-10', title: '资料汇总', filename: 'source_summary_10.txt', sortOrder: 5 },
      ].map((r, i) => ({
        ...r,
        projectId: pid,
        modality: 'document' as const,
        included: true,
        contentSha256: null,
        meta: 'TXT',
        summary: `Summary ${r.id}`,
        dateRecorded: '2026-06-01',
        createdAt: new Date(`2026-06-0${i + 1}T00:00:00.000Z`),
        updatedAt: new Date(`2026-06-0${i + 1}T00:00:00.000Z`),
      })));

      const activeIds = async () =>
        (await ldb
          .select({ id: schema.sources.id })
          .from(schema.sources)
          .where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt))))
          .map((r) => r.id)
          .sort();

      const trashedIds = async () =>
        (await ldb
          .select({ id: schema.sources.id, deletedAt: schema.sources.deletedAt })
          .from(schema.sources)
          .where(eq(schema.sources.projectId, pid)))
          .filter((r) => r.deletedAt !== null)
          .map((r) => r.id)
          .sort();

      const nonCliRouter: ManageableModelRouter = {
        isSlotConfigured: async () => false,
        getOnboardingStatus: async () => ({ configured: false, allSlotsConfigured: false }),
        generateStructured: async () => { throw new Error('generateStructured must not be called'); },
        embedTexts: async () => ({ vectors: [], modelId: 'none' }),
      } as unknown as ManageableModelRouter;

      const orch = createSidekickOrchestrator({ db: ldb, blobStorage, modelRouter: nonCliRouter, skillRegistry: defaultSkillRegistry });
      const ws = makeWorkspaceStub();

      const runOrch = async (prompt: string) => {
        const req = await orch.validateRequest(pid, { stage: 'sources', prompt });
        const evts: Array<{ event: string; data: Record<string, unknown> }> = [];
        await orch.runStream({ projectId: pid, request: req, emit: (event, data) => evts.push({ event, data: data as unknown as Record<string, unknown> }) });
        return evts.find((e) => e.event === 'message_final')!;
      };

      const runAh = async (router: ManageableModelRouter, prompt: string, msgId: string) =>
        runAutonomousAgentTurn({
          db: ldb, blobStorage, modelRouter: router, skillRegistry: defaultSkillRegistry,
          projectId: pid, userMsgId: msgId, prompt, stage: 'sources',
          selectedGraphItemId: null, initialWorkspace: ws,
          emitStepPlan: () => undefined, emitStepProgress: () => undefined,
          emitStatePatch: () => undefined, emitPageUpdate: () => undefined, emitTokenDelta: () => undefined,
        });

      const claudeZeroToolRouter: ManageableModelRouter = {
        getSlotProviderKind: async () => 'claude_cli',
        isSlotConfigured: async () => true,
        runAgentTurn: async () => ({ handled: true, providerKind: 'claude_cli', replyText: '', toolCallCount: 0 }),
      } as unknown as ManageableModelRouter;

      const makeClaudeToolRouter = (
        onRun: (onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<string>,
      ): { router: ManageableModelRouter; getCalls: () => number } => {
        let calls = 0;
        const router: ManageableModelRouter = {
          getSlotProviderKind: async () => 'claude_cli',
          isSlotConfigured: async () => true,
          runAgentTurn: async (params: {
            onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
          }) => {
            calls += 1;
            const replyText = await onRun(params.onToolCall);
            return { handled: true, providerKind: 'claude_cli', replyText, toolCallCount: 1 };
          },
        } as unknown as ManageableModelRouter;
        return { router, getCalls: () => calls };
      };

      const allSix = ['SRC-01', 'SRC-03', 'SRC-07', 'SRC-08', 'SRC-09', 'SRC-10'];
      assert.deepEqual(await activeIds(), allSix);

      // 12a. P0 EN Ambiguous ("SRC-07" = "Open", "SRC-08" = "Open Source")
      {
        const fin = await runOrch('delete source Open Source');
        const txt = String((fin.data.message as { text: string }).text);
        assert.deepEqual(await activeIds(), allSix);
        assert.match(txt, /quotes|书名号|引号/i);
        assert.match(txt, /ID/i);

        const spy = makeClaudeToolRouter(async (onToolCall) => {
          await onToolCall('delete_source', { query: 'Open', targetMode: 'title' });
          return 'Should never run';
        });
        const ahSpy = await runAh(spy.router, 'delete source Open Source', 'MSG-P0-EN-AMB-TOOL');
        assert.equal(spy.getCalls(), 0, 'ambiguous delete must short-circuit BEFORE LLM');
        assert.equal(ahSpy.toolCallCount, 0);
        assert.deepEqual(await activeIds(), allSix);
        assert.match(ahSpy.replyText, /quotes|书名号|引号/i);
        assert.match(ahSpy.replyText, /ID/i);

        const ahFb = await runAh(claudeZeroToolRouter, 'delete source Open Source', 'MSG-P0-EN-AMB-FB');
        assert.equal(ahFb.toolCallCount, 0);
        assert.deepEqual(await activeIds(), allSix);
        assert.match(ahFb.replyText, /quotes|书名号|引号/i);

        // Quote disambiguation: deletes/restores ONLY SRC-08
        await runOrch('delete source "Open Source"');
        assert.deepEqual(await trashedIds(), ['SRC-08']);
        assert.ok((await activeIds()).includes('SRC-07'));
        await runOrch('restore "Open Source"');
        assert.deepEqual(await trashedIds(), []);

        await runAh(claudeZeroToolRouter, 'delete "Open Source"', 'MSG-P0-EN-Q-DEL');
        assert.deepEqual(await trashedIds(), ['SRC-08']);
        assert.ok((await activeIds()).includes('SRC-07'));
        await runAh(claudeZeroToolRouter, 'restore "Open Source"', 'MSG-P0-EN-Q-RES');
        assert.deepEqual(await trashedIds(), []);

        // Restore ambiguity: trash both SRC-07 & SRC-08
        await runOrch('delete source SRC-07');
        await runOrch('delete source SRC-08');
        assert.deepEqual(await trashedIds(), ['SRC-07', 'SRC-08']);

        const finResAmb = await runOrch('restore source Open Source');
        assert.deepEqual(await trashedIds(), ['SRC-07', 'SRC-08']);
        assert.match(String((finResAmb.data.message as { text: string }).text), /quotes|书名号|引号/i);
        assert.match(String((finResAmb.data.message as { text: string }).text), /ID/i);

        const spyRes = makeClaudeToolRouter(async (onToolCall) => {
          await onToolCall('restore_source', { query: 'Open', targetMode: 'title' });
          return 'Should never run';
        });
        const ahResAmb = await runAh(spyRes.router, 'restore source Open Source', 'MSG-P0-EN-RAMB-TOOL');
        assert.equal(spyRes.getCalls(), 0, 'ambiguous restore must short-circuit BEFORE LLM');
        assert.equal(ahResAmb.toolCallCount, 0);
        assert.deepEqual(await trashedIds(), ['SRC-07', 'SRC-08']);
        assert.match(ahResAmb.replyText, /quotes|书名号|引号/i);

        await runOrch('restore "Open Source"');
        assert.deepEqual(await trashedIds(), ['SRC-07']);
        await runOrch('restore source SRC-07');
        assert.deepEqual(await trashedIds(), []);
      }

      // 12b. P0 ZH Ambiguous ("SRC-09" = "汇总", "SRC-10" = "资料汇总")
      {
        const fin = await runOrch('删除资料汇总');
        const txt = String((fin.data.message as { text: string }).text);
        assert.deepEqual(await activeIds(), allSix);
        assert.match(txt, /书名号|引号|quotes/i);
        assert.match(txt, /ID/i);

        const spy = makeClaudeToolRouter(async (onToolCall) => {
          await onToolCall('delete_source', { query: '汇总', targetMode: 'title' });
          return 'Should never run';
        });
        const ahSpy = await runAh(spy.router, '删除资料汇总', 'MSG-P0-ZH-AMB-TOOL');
        assert.equal(spy.getCalls(), 0, 'ambiguous ZH delete must short-circuit BEFORE LLM');
        assert.equal(ahSpy.toolCallCount, 0);
        assert.deepEqual(await activeIds(), allSix);
        assert.match(ahSpy.replyText, /书名号|引号|quotes/i);

        const ahFb = await runAh(claudeZeroToolRouter, '删除资料汇总', 'MSG-P0-ZH-AMB-FB');
        assert.equal(ahFb.toolCallCount, 0);
        assert.deepEqual(await activeIds(), allSix);
        assert.match(ahFb.replyText, /书名号|引号|quotes/i);

        // Quote disambiguation: deletes/restores ONLY SRC-10
        await runOrch('删除《资料汇总》');
        assert.deepEqual(await trashedIds(), ['SRC-10']);
        assert.ok((await activeIds()).includes('SRC-09'));
        await runOrch('恢复《资料汇总》');
        assert.deepEqual(await trashedIds(), []);

        await runAh(claudeZeroToolRouter, '删除《资料汇总》', 'MSG-P0-ZH-Q-DEL');
        assert.deepEqual(await trashedIds(), ['SRC-10']);
        assert.ok((await activeIds()).includes('SRC-09'));
        await runAh(claudeZeroToolRouter, '恢复《资料汇总》', 'MSG-P0-ZH-Q-RES');
        assert.deepEqual(await trashedIds(), []);

        // Restore ambiguity: trash both SRC-09 & SRC-10
        await runOrch('删除 SRC-09');
        await runOrch('删除 SRC-10');
        assert.deepEqual(await trashedIds(), ['SRC-09', 'SRC-10']);

        const finResAmb = await runOrch('恢复资料汇总');
        assert.deepEqual(await trashedIds(), ['SRC-09', 'SRC-10']);
        assert.match(String((finResAmb.data.message as { text: string }).text), /书名号|引号|quotes/i);

        const spyRes = makeClaudeToolRouter(async (onToolCall) => {
          await onToolCall('restore_source', { query: '汇总', targetMode: 'title' });
          return 'Should never run';
        });
        const ahResAmb = await runAh(spyRes.router, '恢复资料汇总', 'MSG-P0-ZH-RAMB-TOOL');
        assert.equal(spyRes.getCalls(), 0, 'ambiguous ZH restore must short-circuit BEFORE LLM');
        assert.equal(ahResAmb.toolCallCount, 0);
        assert.deepEqual(await trashedIds(), ['SRC-09', 'SRC-10']);
        assert.match(ahResAmb.replyText, /书名号|引号|quotes/i);

        await runOrch('恢复《资料汇总》');
        assert.deepEqual(await trashedIds(), ['SRC-09']);
        await runOrch('恢复 SRC-09');
        assert.deepEqual(await trashedIds(), []);
      }

      // 12c. P0 Unique Long Titles (remove SRC-07 & SRC-09 so only SRC-08 & SRC-10 remain)
      await ldb.delete(schema.sources).where(eq(schema.sources.id, 'SRC-07'));
      await ldb.delete(schema.sources).where(eq(schema.sources.id, 'SRC-09'));
      const uniqueCases: Array<[string, string, string]> = [
        ['delete source Open Source', 'restore source Open Source', 'SRC-08'],
        ['删除资料汇总', '恢复资料汇总', 'SRC-10'],
      ];
      for (const [delP, resP, expectedId] of uniqueCases) {
        const expectedTitle = expectedId === 'SRC-08' ? 'Open Source' : '资料汇总';
        // Non-CLI orchestrator
        await runOrch(delP);
        assert.deepEqual(await trashedIds(), [expectedId], `orch unique delete "${delP}"`);
        await runOrch(resP);
        assert.deepEqual(await trashedIds(), [], `orch unique restore "${resP}"`);

        // CLI real tool
        const delTool = makeClaudeToolRouter(async (onToolCall) => {
          const out = await onToolCall('delete_source', { query: expectedTitle, targetMode: 'title' });
          assert.equal(out.sourceId, expectedId);
          return String(out.replyText ?? '');
        });
        await runAh(delTool.router, delP, `MSG-P0-UQ-TD-${expectedId}`);
        assert.equal(delTool.getCalls(), 1);
        assert.deepEqual(await trashedIds(), [expectedId], `cli real tool unique delete "${delP}"`);

        const resTool = makeClaudeToolRouter(async (onToolCall) => {
          const out = await onToolCall('restore_source', { query: expectedTitle, targetMode: 'title' });
          assert.equal(out.sourceId, expectedId);
          return String(out.replyText ?? '');
        });
        await runAh(resTool.router, resP, `MSG-P0-UQ-TR-${expectedId}`);
        assert.equal(resTool.getCalls(), 1);
        assert.deepEqual(await trashedIds(), [], `cli real tool unique restore "${resP}"`);

        // claude_cli zero-tool fallback
        await runAh(claudeZeroToolRouter, delP, `MSG-P0-UQ-FD-${expectedId}`);
        assert.deepEqual(await trashedIds(), [expectedId], `claude_cli fallback unique delete "${delP}"`);
        await runAh(claudeZeroToolRouter, resP, `MSG-P0-UQ-FR-${expectedId}`);
        assert.deepEqual(await trashedIds(), [], `claude_cli fallback unique restore "${resP}"`);
      }

      // 12d. P1 Single-Turn Undo Deduplication (SRC-01 earlier, SRC-03 later)
      await ldb.update(schema.sources).set({ deletedAt: new Date('2026-06-20T01:00:00.000Z') }).where(eq(schema.sources.id, 'SRC-01'));
      await ldb.update(schema.sources).set({ deletedAt: new Date('2026-06-20T02:00:00.000Z') }).where(eq(schema.sources.id, 'SRC-03'));
      assert.deepEqual(await trashedIds(), ['SRC-01', 'SRC-03']);

      const seqDedupe = makeClaudeToolRouter(async (onToolCall) => {
        const r1 = await onToolCall('restore_source', {});
        const r2 = await onToolCall('restore_source', { sourceId: null, query: null, targetMode: null });
        assert.equal(r1.sourceId, 'SRC-03');
        assert.equal(r2.deduplicated, true, '2nd restore_source call in same turn must be deduplicated');
        assert.equal(r2.sourceId, 'SRC-03');
        return String(r1.replyText ?? '');
      });
      await runAh(seqDedupe.router, '撤销删除', 'MSG-P1-SEQ-UNDO');
      assert.deepEqual(await trashedIds(), ['SRC-01'], 'sequential duplicate undo must restore ONLY SRC-03');

      // Re-trash SRC-03 with newer timestamp and test concurrent Promise.all same-turn calls
      await ldb.update(schema.sources).set({ deletedAt: new Date('2026-06-20T03:00:00.000Z') }).where(eq(schema.sources.id, 'SRC-03'));
      assert.deepEqual(await trashedIds(), ['SRC-01', 'SRC-03']);

      const concDedupe = makeClaudeToolRouter(async (onToolCall) => {
        const [c1, c2] = await Promise.all([
          onToolCall('restore_source', {}),
          onToolCall('restore_source', { sourceId: null, query: null, targetMode: null }),
        ]);
        assert.equal(c1.sourceId, 'SRC-03');
        assert.equal(c2.sourceId, 'SRC-03');
        assert.equal([c1.deduplicated === true, c2.deduplicated === true].filter(Boolean).length, 1, 'exactly one concurrent call must be marked deduplicated');
        return String(c1.replyText ?? c2.replyText ?? '');
      });
      await runAh(concDedupe.router, '撤销删除', 'MSG-P1-CONC-UNDO');
      assert.deepEqual(await trashedIds(), ['SRC-01'], 'concurrent duplicate undo must restore ONLY SRC-03');
    } finally {
      await localDbCtx.close();
    }
  });
});
