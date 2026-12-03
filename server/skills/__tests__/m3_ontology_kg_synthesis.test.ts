import test from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { deriveKnowledgeGraph } from '../../../src/domain/workspace';
import { createDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import {
  CASE_04_PROJECT_ID,
  computeDeterministicTextEmbedding768,
  DETERMINISTIC_EMBEDDING_SPACE_ID,
  seedCase04,
} from '../../db/seedCase04';
import {
  createBlankProject,
  exportProjectBundle,
  hydrateWorkspaceState,
  recordUserGraphOverride,
  switchProjectLens,
} from '../../db/workspaceHydrator';
import type { BlobPutInput, BlobStorageAdapter } from '../../storage/blobStorage';
import {
  loadSkillMarkdown,
  ModelNotConfiguredError,
  zodToStrictJsonSchema,
  type ModelOnboardingStatus,
  type ModelRouterInterface,
  type SkillExecutionContext,
  type StructuredGenerateInput,
  type TaskModelSlot,
} from '../types';
import {
  CurateFirstGateError,
  ontologyArchitectSkill,
  OntologyValidationError,
} from '../ontology-architect/handler';
import {
  OntologyEvolutionLlmSchema,
  OntologyInductionLlmSchema,
} from '../ontology-architect/schema';
import {
  computeLayeredGraphLayout,
  extractAssetIdentifiers,
  hasDisjointIdentifierConflict,
  kgExtractorResolverSkill,
} from '../kg-extractor-resolver/handler';
import { KgExtractionBatchLlmSchema } from '../kg-extractor-resolver/schema';
import { epistemicAuditorSkill } from '../epistemic-auditor/handler';
import { EpistemicAuditLlmSchema } from '../epistemic-auditor/schema';
import { graphCuratorSkill } from '../graph-curator/handler';
import { GraphGovernanceLlmSchema } from '../graph-curator/schema';
import {
  groundedSynthesizerSkill,
  renderArtifactMarkdown,
  validateAndStripCitations,
} from '../grounded-synthesizer/handler';
import {
  DeliverableSynthesisLlmSchema,
  SectionRewriteLlmSchema,
} from '../grounded-synthesizer/schema';

/**
 * 100% Zero-Disk In-Memory BlobStorageAdapter (`Map`-backed).
 */
class InMemoryBlobStorage implements BlobStorageAdapter {
  public readonly mode = 'local' as const;
  private readonly store = new Map<string, { buffer: Buffer; mimeType: string }>();

  async putBlob(input: BlobPutInput): Promise<{ blobKey: string; sizeBytes: number }> {
    const blobKey = `${input.projectId}/${input.filename}`;
    const copy = Buffer.from(input.buffer);
    this.store.set(`${input.projectId}::${blobKey}`, {
      buffer: copy,
      mimeType: input.mimeType,
    });
    return { blobKey, sizeBytes: copy.byteLength };
  }

  async getBlobStreamUrl(projectId: string, blobKey: string) {
    const entry = this.store.get(`${projectId}::${blobKey}`);
    return {
      kind: 'local_path' as const,
      absolutePath: `memory://${projectId}/${blobKey}`,
      mimeType: entry?.mimeType ?? 'application/octet-stream',
    };
  }

  async readBlobBuffer(projectId: string, blobKey: string) {
    const entry = this.store.get(`${projectId}::${blobKey}`);
    if (!entry) {
      throw new Error(`Blob not found in memory: ${projectId}/${blobKey}`);
    }
    return { buffer: Buffer.from(entry.buffer), mimeType: entry.mimeType };
  }

  async deleteProjectBlobs(projectId: string): Promise<void> {
    for (const key of Array.from(this.store.keys())) {
      if (key.startsWith(`${projectId}::`)) {
        this.store.delete(key);
      }
    }
  }
}

function assertStrictJsonSchemaDeep(node: unknown, pathLabel = 'root'): void {
  assert.ok(node && typeof node === 'object', `${pathLabel} must be an object`);
  if (Array.isArray(node)) {
    node.forEach((child, idx) => assertStrictJsonSchemaDeep(child, `${pathLabel}[${idx}]`));
    return;
  }
  const obj = node as Record<string, unknown>;
  assert.equal('$schema' in obj, false, `${pathLabel} must not contain $schema`);
  assert.equal('$ref' in obj, false, `${pathLabel} must not contain $ref`);
  assert.equal('$defs' in obj, false, `${pathLabel} must not contain $defs`);

  const isObjectType =
    obj.type === 'object' ||
    (Array.isArray(obj.type) && obj.type.includes('object')) ||
    (obj.properties !== undefined && typeof obj.properties === 'object' && obj.properties !== null);

  if (isObjectType) {
    assert.equal(
      obj.additionalProperties,
      false,
      `${pathLabel} object node must set additionalProperties: false`,
    );
    const props = (obj.properties ?? {}) as Record<string, unknown>;
    const req = (obj.required ?? []) as string[];
    assert.deepEqual(
      [...req].sort(),
      Object.keys(props).sort(),
      `${pathLabel} object node must list 100% of properties in required`,
    );
    for (const [k, v] of Object.entries(props)) {
      assertStrictJsonSchemaDeep(v, `${pathLabel}.properties.${k}`);
    }
  }

  if (obj.items) {
    assertStrictJsonSchemaDeep(obj.items, `${pathLabel}.items`);
  }
  if (Array.isArray(obj.anyOf)) {
    obj.anyOf.forEach((branch, idx) =>
      assertStrictJsonSchemaDeep(branch, `${pathLabel}.anyOf[${idx}]`),
    );
  }
}

type StructuredResponder = (input: StructuredGenerateInput<any>) => unknown;

/**
 * Programmable deterministic MockModelRouter that enforces strict JSON Schema compilation
 * AND runtime Zod schema parsing on EVERY `generateStructured` call, plus real 768-d
 * `computeDeterministicTextEmbedding768` vectors on `embedTexts`.
 */
class MockModelRouter implements ModelRouterInterface {
  public readonly configuredSlots = new Set<TaskModelSlot>([
    'multimodal_ingest',
    'fast_extract',
    'deep_reasoning',
    'embedding',
  ]);
  public structuredCallLog: Array<{
    slot: Exclude<TaskModelSlot, 'embedding'>;
    schemaName: string;
    userPrompt: string;
  }> = [];
  public embedCallCount = 0;
  public providerId = 'mock-provider-not-in-db';
  public modelId = 'mock-gemini-pro-test';

  private handlers = new Map<string, StructuredResponder>();

  onSchema(schemaName: string, responder: StructuredResponder): void {
    this.handlers.set(schemaName, responder);
  }

  async isSlotConfigured(slot: TaskModelSlot): Promise<boolean> {
    return this.configuredSlots.has(slot);
  }

  async getOnboardingStatus(): Promise<ModelOnboardingStatus> {
    const mkSlot = (slot: TaskModelSlot) => ({
      slot,
      providerId: this.configuredSlots.has(slot) ? this.providerId : null,
      providerKind: this.configuredSlots.has(slot) ? ('gemini_api' as const) : null,
      providerLabel: this.configuredSlots.has(slot) ? 'Mock Provider' : null,
      modelId: this.configuredSlots.has(slot) ? this.modelId : null,
      configured: this.configuredSlots.has(slot),
    });
    return {
      configured:
        this.configuredSlots.has('fast_extract') &&
        this.configuredSlots.has('deep_reasoning'),
      allSlotsConfigured: this.configuredSlots.size === 4,
      slots: {
        multimodal_ingest: mkSlot('multimodal_ingest'),
        fast_extract: mkSlot('fast_extract'),
        deep_reasoning: mkSlot('deep_reasoning'),
        embedding: mkSlot('embedding'),
      },
      providers: [],
      codexCli: {
        installed: false,
        loggedIn: false,
        authMode: 'none',
        statusText: 'mock',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: 'codex login',
      },
      envDetected: {
        geminiApiKey: false,
        openaiApiKey: false,
        vertexAdc: false,
      },
      complianceNotice: {
        headline: 'Official API Channels Only',
        summary: 'Use AI Studio, Vertex ADC, Codex CLI, or OpenAI-compatible endpoints.',
        prohibitedChannelWarning: 'Never wrap consumer Google One AI Pro/Ultra OAuth tokens.',
        recommendedChannels: ['Google AI Studio', 'Vertex AI ADC', 'Codex CLI'],
      },
    };
  }

  async generateStructured<T>(
    input: StructuredGenerateInput<T>,
  ): Promise<{ data: T; providerId: string; modelId: string }> {
    if (!this.configuredSlots.has(input.slot)) {
      throw new ModelNotConfiguredError(input.slot);
    }

    // Validate strict JSON Schema compatibility on EVERY structured call!
    const strictSchema = zodToStrictJsonSchema(input.outputSchema as z.ZodType);
    assertStrictJsonSchemaDeep(strictSchema, input.schemaName);

    this.structuredCallLog.push({
      slot: input.slot,
      schemaName: input.schemaName,
      userPrompt: input.userPrompt,
    });

    const responder = this.handlers.get(input.schemaName);
    if (!responder) {
      throw new Error(`MockModelRouter: no handler registered for schemaName="${input.schemaName}"`);
    }

    const rawCandidate = responder(input);
    const parsed = input.outputSchema.parse(rawCandidate);
    return {
      data: parsed,
      providerId: this.providerId,
      modelId: this.modelId,
    };
  }

  async embedTexts(texts: string[]): Promise<{ vectors: number[][]; modelId: string }> {
    if (!this.configuredSlots.has('embedding')) {
      throw new ModelNotConfiguredError('embedding');
    }
    this.embedCallCount++;
    return {
      vectors: texts.map((t) => computeDeterministicTextEmbedding768(t)),
      modelId: 'mock-text-embedding-004',
    };
  }
}

/**
 * Seeds a fresh custom multimodal Stage 01 corpus (PDF + Audio + Image + Video) into `projectId`
 * with `ontologyColdStart = true` and `0` ontology/KG rows (strict Curate-First state).
 */
async function seedMultimodalStage01Fixture(db: SkillExecutionContext['db'], projectId: string) {
  const now = new Date('2026-04-01T10:00:00.000Z');

  await db.insert(schema.projectThemes).values([
    {
      id: `${projectId}-th-discrepancy`,
      projectId,
      slug: 'record-discrepancy',
      label: 'Maintenance Record Discrepancy',
      takeaway: 'Daytime ticket closure conflicts with nighttime outage footage.',
      description: 'Tension between municipal records and field observations.',
      origin: 'agent',
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: `${projectId}-th-hardware`,
      projectId,
      slug: 'relay-hardware',
      label: 'Relay & Lamp Hardware',
      takeaway: 'Relay R-04 clicking and Lamp #07 dark state.',
      description: 'Physical electrical corridor observations.',
      origin: 'agent',
      sortOrder: 1,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db.insert(schema.sources).values([
    {
      id: `${projectId}-SRC-PDF`,
      projectId,
      title: 'Work Order #WO-612 Maintenance Log',
      filename: 'wo_612_log.pdf',
      modality: 'document',
      mimeType: 'application/pdf',
      included: true,
      isStagedPreset: false,
      meta: 'PDF · 2 pages',
      summary: 'Municipal log claiming Lamp #07 was repaired at 14:20 without testing dusk photoresistor.',
      dateRecorded: '2026-03-14 14:20',
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: `${projectId}-SRC-AUD`,
      projectId,
      title: 'Field Audio Note at Relay Cabinet R-04',
      filename: 'relay_r04_audio.wav',
      modality: 'audio',
      mimeType: 'audio/wav',
      included: true,
      isStagedPreset: false,
      meta: 'WAV · 00:48',
      summary: 'Acoustic recording beside Pole #07 and Wall Relay Cabinet R-04 capturing 10s clicking.',
      dateRecorded: '2026-03-14 21:15',
      durationSec: 48,
      sortOrder: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: `${projectId}-SRC-IMG`,
      projectId,
      title: 'Night Inspection Photo of 7号路灯 & Lamp #08',
      filename: 'alley_lamps.jpg',
      modality: 'image',
      mimeType: 'image/jpeg',
      included: true,
      isStagedPreset: false,
      meta: 'JPEG · 1920x1080',
      summary: 'Night photo showing 7号路灯 completely dark while adjacent Lamp #08 remains lit.',
      dateRecorded: '2026-03-14 21:22',
      sortOrder: 2,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: `${projectId}-SRC-VID`,
      projectId,
      title: 'Corridor Detour Video & Resident Lin Interview',
      filename: 'east_alley_detour.mp4',
      modality: 'video',
      mimeType: 'video/mp4',
      included: true,
      isStagedPreset: false,
      meta: 'MP4 · 01:10',
      summary: 'Night video showing Resident Lin avoiding dark East Alley Junction and detouring via South Street.',
      dateRecorded: '2026-03-14 21:40',
      durationSec: 70,
      sortOrder: 3,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db.insert(schema.sourceAnchors).values([
    {
      id: `${projectId}-ANC-1`,
      projectId,
      sourceId: `${projectId}-SRC-PDF`,
      anchorKind: 'paragraph',
      pageNo: 1,
      locator: 'p.1 §2',
      rawText: 'Work Order #WO-612 closed at 14:20 claiming Lamp #07 ballast replacement; dusk photoresistor untested.',
      sortOrder: 0,
      createdAt: now,
    },
    {
      id: `${projectId}-ANC-2`,
      projectId,
      sourceId: `${projectId}-SRC-AUD`,
      anchorKind: 'audio_event',
      locator: '00:12–00:29',
      startSec: 12,
      endSec: 29,
      rawText: 'Standing under Pole #07 next to Wall Relay Cabinet R-04: relay clicks every 10 seconds and fails to latch.',
      sortOrder: 1,
      createdAt: now,
    },
    {
      id: `${projectId}-ANC-3`,
      projectId,
      sourceId: `${projectId}-SRC-IMG`,
      anchorKind: 'image_region',
      locator: 'BBox (18%, 22%, 30%, 40%)',
      bboxJson: { x: 18, y: 22, w: 30, h: 40 },
      rawText: '7号路灯 luminaire dark above East Alley blackout zone; neighboring Lamp #08 illuminated at corner.',
      sortOrder: 2,
      createdAt: now,
    },
    {
      id: `${projectId}-ANC-4`,
      projectId,
      sourceId: `${projectId}-SRC-VID`,
      anchorKind: 'video_keyframe',
      locator: '00:18–00:44',
      startSec: 18,
      endSec: 44,
      rawText: 'Resident Lin stops at East Alley Junction blackout and detours onto South Street.',
      sortOrder: 3,
      createdAt: now,
    },
  ]);

  const sliceDefs = [
    {
      id: `${projectId}-SLC-1`,
      sourceId: `${projectId}-SRC-PDF`,
      anchorId: `${projectId}-ANC-1`,
      method: 'PDF Clause',
      locator: 'p.1 §2',
      headline: 'WO-612 claims daytime repair of Lamp #07 without dusk test',
      summary: 'Official maintenance log marks Lamp #07 fixed at 14:20, noting dusk photoresistor was untested.',
      rawQuote: 'Work Order #WO-612 closed at 14:20; dusk photoresistor could not be tested in daylight.',
      epistemicBoundary: 'Proves daytime ticket closure; cannot alone prove nighttime lamp illumination because dusk sensor was untested.',
      regionId: null,
    },
    {
      id: `${projectId}-SLC-2`,
      sourceId: `${projectId}-SRC-AUD`,
      anchorId: `${projectId}-ANC-2`,
      method: 'Acoustic Event',
      locator: '00:12–00:29',
      headline: 'Relay Cabinet R-04 clicking beside Pole #07',
      summary: 'Audio captures Wall Relay Cabinet R-04 clicking repeatedly without latching near Pole #07.',
      rawQuote: 'Relay R-04 clicks every ten seconds beside Pole #07 and drops out.',
      epistemicBoundary: 'Proves acoustic relay cycling; interior contactor oxidation not visually inspected.',
      regionId: null,
    },
    {
      id: `${projectId}-SLC-3`,
      sourceId: `${projectId}-SRC-IMG`,
      anchorId: `${projectId}-ANC-3`,
      method: 'Image Region',
      locator: 'BBox (18%, 22%, 30%, 40%)',
      headline: 'Night photo confirms 7号路灯 dark while Lamp #08 stays lit',
      summary: 'Visual frame shows 7号路灯 unlit over East Alley Blackout while Lamp #08 is operating normally.',
      rawQuote: '7号路灯 unlit at 21:22; Lamp #08 lit 25m south.',
      epistemicBoundary: 'Proves nighttime dark state at 21:22; does not reveal internal cabinet wiring.',
      regionId: `${projectId}-ANC-3`,
    },
    {
      id: `${projectId}-SLC-4`,
      sourceId: `${projectId}-SRC-VID`,
      anchorId: `${projectId}-ANC-4`,
      method: 'Video Keyframe',
      locator: '00:18–00:44',
      headline: 'Resident Lin avoids East Alley blackout via South Street',
      summary: 'Resident Lin halts at East Alley Junction darkness and takes a detour along South Street.',
      rawQuote: 'I avoid East Alley at night when the lamp is out and walk South Street instead.',
      epistemicBoundary: 'Single-commuter behavioral observation; cannot alone prove corridor-wide pedestrian volume.',
      regionId: null,
    },
  ];

  await db.insert(schema.dataSlices).values(
    sliceDefs.map((sl, idx) => ({
      id: sl.id,
      projectId,
      sourceId: sl.sourceId,
      anchorId: sl.anchorId,
      method: sl.method,
      locator: sl.locator,
      headline: sl.headline,
      summary: sl.summary,
      fieldsJson: [{ label: 'Locator', value: sl.locator }],
      signals: ['contradiction', 'relay_fault'],
      themeIds: ['record-discrepancy', 'relay-hardware'],
      epistemicBoundary: sl.epistemicBoundary,
      rawQuote: sl.rawQuote,
      regionId: sl.regionId,
      focused: true,
      isStagedPreset: false,
      embedding: computeDeterministicTextEmbedding768(`${sl.headline} ${sl.summary}`),
      sortOrder: idx,
      createdAt: now,
      updatedAt: now,
    })),
  );
}

test('1. Skill Module Contracts, SKILL.md Frontmatter, Strict JSON Schemas & ModelNotConfiguredError Telemetry', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();

  // 1a. Verify all 5 SkillModule exports & SKILL.md frontmatter
  const skills = [
    { mod: ontologyArchitectSkill, expectedName: 'ontology-architect', expectedSlot: 'deep_reasoning', expectedStage: 'ontology' },
    { mod: kgExtractorResolverSkill, expectedName: 'kg-extractor-resolver', expectedSlot: 'fast_extract', expectedStage: 'ontology' },
    { mod: epistemicAuditorSkill, expectedName: 'epistemic-auditor', expectedSlot: 'deep_reasoning', expectedStage: 'studio' },
    { mod: graphCuratorSkill, expectedName: 'graph-curator', expectedSlot: 'fast_extract', expectedStage: 'studio' },
    { mod: groundedSynthesizerSkill, expectedName: 'grounded-synthesizer', expectedSlot: 'deep_reasoning', expectedStage: 'studio' },
  ] as const;

  for (const item of skills) {
    assert.equal(item.mod.name, item.expectedName);
    assert.equal(item.mod.slot, item.expectedSlot);
    assert.equal(typeof item.mod.run, 'function');

    const doc = loadSkillMarkdown(item.mod.skillMdPath);
    assert.equal(doc.frontmatter.name, item.expectedName);
    assert.equal(doc.frontmatter.slot, item.expectedSlot);
    assert.equal(doc.frontmatter.stage, item.expectedStage);
    assert.ok(doc.body.length > 120, `${item.expectedName} SKILL.md body should be non-trivial`);
  }

  // 1b. Verify strict JSON Schema compliance across all 7 M3 LLM output schemas
  const allLlmSchemas: Array<[string, z.ZodType]> = [
    ['OntologyInductionLlmSchema', OntologyInductionLlmSchema],
    ['OntologyEvolutionLlmSchema', OntologyEvolutionLlmSchema],
    ['KgExtractionBatchLlmSchema', KgExtractionBatchLlmSchema],
    ['EpistemicAuditLlmSchema', EpistemicAuditLlmSchema],
    ['GraphGovernanceLlmSchema', GraphGovernanceLlmSchema],
    ['DeliverableSynthesisLlmSchema', DeliverableSynthesisLlmSchema],
    ['SectionRewriteLlmSchema', SectionRewriteLlmSchema],
  ];

  for (const [name, zSchema] of allLlmSchemas) {
    const strictJson = zodToStrictJsonSchema(zSchema);
    assertStrictJsonSchemaDeep(strictJson, name);
  }

  // 1c. Verify ModelNotConfiguredError throws & records failed agent_skill_runs safely (FK-safe on non-existent messageId!)
  await seedCase04(dbCtx.db, { makeActive: true });
  router.configuredSlots.clear();

  const emittedSteps: string[] = [];
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
    emitStep: (s) => emittedSteps.push(s),
  };

  await assert.rejects(
    () =>
      ontologyArchitectSkill.run(
        { mode: 'induce_lenses', messageId: 'non-existent-msg-fk-test' },
        ctx,
      ),
    (err: unknown) => err instanceof ModelNotConfiguredError && err.slot === 'deep_reasoning',
  );
  await assert.rejects(
    () => kgExtractorResolverSkill.run({ mode: 'full' }, ctx),
    (err: unknown) => err instanceof ModelNotConfiguredError && err.slot === 'fast_extract',
  );
  await assert.rejects(
    () => epistemicAuditorSkill.run({}, ctx),
    (err: unknown) => err instanceof ModelNotConfiguredError && err.slot === 'deep_reasoning',
  );
  await assert.rejects(
    () => graphCuratorSkill.run({ prompt: 'merge nodes' }, ctx),
    (err: unknown) => err instanceof ModelNotConfiguredError && err.slot === 'fast_extract',
  );
  await assert.rejects(
    () => groundedSynthesizerSkill.run({ artifactKind: 'framework' }, ctx),
    (err: unknown) => err instanceof ModelNotConfiguredError && err.slot === 'deep_reasoning',
  );

  assert.ok(emittedSteps.length >= 5, 'emitStep should fire on every skill invocation');

  const failedRuns = await dbCtx.db
    .select()
    .from(schema.agentSkillRuns)
    .where(eq(schema.agentSkillRuns.projectId, CASE_04_PROJECT_ID));

  assert.equal(failedRuns.length, 5);
  for (const r of failedRuns) {
    assert.equal(r.status, 'failed');
    assert.equal(r.providerId, null);
    assert.equal(r.messageId, null);
    assert.match(r.errorMessage ?? '', /No active model provider/);
  }
});

test('2 & 3. F12 Curate-First Gate, Cold-Start 3-Lens Induction, <10ms Zero-LLM Lens Switching & Incremental Evolution', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();

  const { project } = await createBlankProject(dbCtx.db, {
    id: 'proj-m3-f12',
    title: 'Alley Grid Study',
  });

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: project.id,
  };

  // 2a. Curate-First gate on 0 slices -> throws CurateFirstGateError with 0 LLM calls and 0 DB writes (including agent_skill_runs)!
  const runsBeforeGate = await dbCtx.db.select().from(schema.agentSkillRuns);
  await assert.rejects(
    () => ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx),
    (err: unknown) => err instanceof CurateFirstGateError,
  );
  assert.equal(router.structuredCallLog.length, 0);
  const runsAfterZeroSliceGate = await dbCtx.db.select().from(schema.agentSkillRuns);
  assert.equal(
    runsAfterZeroSliceGate.length - runsBeforeGate.length,
    0,
    'CurateFirstGateError MUST write 0 rows to agent_skill_runs',
  );

  // Seed slices, then unfocus all slices -> Curate-First gate MUST STILL reject with 0 DB writes!
  await seedMultimodalStage01Fixture(dbCtx.db, project.id);
  await dbCtx.db
    .update(schema.dataSlices)
    .set({ focused: false })
    .where(eq(schema.dataSlices.projectId, project.id));

  await assert.rejects(
    () => ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx),
    (err: unknown) => err instanceof CurateFirstGateError,
  );
  assert.equal(router.structuredCallLog.length, 0);
  const runsAfterUnfocusedGate = await dbCtx.db.select().from(schema.agentSkillRuns);
  assert.equal(
    runsAfterUnfocusedGate.length - runsBeforeGate.length,
    0,
    'CurateFirstGateError on unfocused slices MUST write 0 rows to agent_skill_runs',
  );

  // Re-focus slices and configure mock induction response
  await dbCtx.db
    .update(schema.dataSlices)
    .set({ focused: true })
    .where(eq(schema.dataSlices.projectId, project.id));

  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      { key: 'actor', name: 'Actor', color: 'teal', description: 'Corridor users and residents', examples: 'Resident Lin' },
      { key: 'place', name: 'SpatialZone', color: 'lapis', description: 'Alleys and streets', examples: 'East Alley, South Street' },
      { key: 'asset', name: 'GridAsset', color: 'amber', description: 'Luminaires and relay cabinets', examples: 'Lamp #07, Relay R-04' },
      { key: 'incident', name: 'OutageCondition', color: 'crimson', description: 'Observed blackouts and hazards', examples: 'East Alley Blackout' },
      { key: 'record', name: 'OfficialRecord', color: 'plum', description: 'Maintenance logs and tickets', examples: 'WO-612' },
    ],
    sharedRelationTypes: [
      { key: 'avoids', name: 'AVOIDS_AT_NIGHT', label: 'avoids at night', fromEntityKey: 'actor', toEntityKey: 'place', description: 'Actor avoids dark zone', isSymmetric: false },
      { key: 'detours', name: 'DETOURS_VIA', label: 'detours via', fromEntityKey: 'actor', toEntityKey: 'place', description: 'Actor detours along lit corridor', isSymmetric: false },
      { key: 'located', name: 'LOCATED_AT', label: 'located at', fromEntityKey: 'asset', toEntityKey: 'place', description: 'Asset installed in zone', isSymmetric: false },
      { key: 'claims_fix', name: 'CLAIMS_REPAIR_OF', label: 'claims repair of', fromEntityKey: 'record', toEntityKey: 'asset', description: 'Ticket claims repair', isSymmetric: false },
      { key: 'contradicts', name: 'CONTRADICTS', label: 'contradicts', fromEntityKey: 'incident', toEntityKey: 'record', description: 'Field condition contradicts ticket', isSymmetric: false },
      { key: 'causes', name: 'CAUSES', label: 'causes', fromEntityKey: 'asset', toEntityKey: 'incident', description: 'Hardware fault causes outage', isSymmetric: false },
      // Invalid Domain->Range relation that handler must deterministically drop:
      { key: 'bogus', name: 'BOGUS_LINK', label: 'bogus', fromEntityKey: 'non_existent_key', toEntityKey: 'asset', description: 'Invalid endpoint', isSymmetric: false },
    ],
    lenses: [
      {
        slug: 'socio-technical',
        name: 'Socio-Technical Synthesis',
        shortLabel: 'Balanced',
        tagline: 'Bridges human detours, relay hardware, and maintenance logs.',
        description: 'Full cross-modal synthesis lens.',
        entityMemberships: [
          { entityKey: 'actor', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'place', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'asset', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'incident', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'record', overrideName: null, overrideDescription: null, overrideExamples: null },
        ],
        relationMemberships: [
          { relationKey: 'avoids', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'detours', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'located', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'claims_fix', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'contradicts', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'causes', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
      {
        slug: 'mobility-safety',
        name: 'Nighttime Mobility & Safety',
        shortLabel: 'Mobility',
        tagline: 'Centers pedestrian navigation and corridor risk.',
        description: 'Actor-centered behavioral framing with custom overrides.',
        entityMemberships: [
          { entityKey: 'actor', overrideName: 'NightCommuter', overrideDescription: 'Pedestrians navigating dusk corridors', overrideExamples: null },
          // Deliberately omit 'place' even though 'avoids' needs actor -> place, testing automatic Endpoint Membership Closure!
        ],
        relationMemberships: [
          { relationKey: 'avoids', overrideName: null, overrideLabel: 'avoids dark zone', overrideDescription: null },
          { relationKey: 'detours', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
      {
        slug: 'grid-audit',
        name: 'Hardware & Ticket Audit',
        shortLabel: 'Audit',
        tagline: 'Focuses on electrical components, tickets, and failure modes.',
        description: 'Infrastructure accountability lens.',
        entityMemberships: [
          { entityKey: 'asset', overrideName: 'ElectricalComponent', overrideDescription: null, overrideExamples: null },
          { entityKey: 'incident', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'record', overrideName: null, overrideDescription: null, overrideExamples: null },
        ],
        relationMemberships: [
          { relationKey: 'claims_fix', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'contradicts', overrideName: 'INVALIDATES', overrideLabel: 'invalidates', overrideDescription: null },
          { relationKey: 'causes', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
    ],
    recommendedActiveLensSlug: 'socio-technical',
    replyText: 'Induced 3 complementary lenses from 4 focused multimodal slices.',
  }));

  const induced = await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);
  assert.equal(induced.mode, 'induce_lenses');
  assert.equal(induced.schemaVersion, 1);
  assert.equal(induced.activeLensId, 'socio-technical');
  assert.equal(induced.workspace.ontologyColdStart, false);
  assert.equal(induced.lenses.length, 3);
  assert.equal(induced.unionEntityTypeIds.length, 5);
  assert.equal(induced.unionRelationTypeIds.length, 6); // bogus endpoint relation dropped!
  assert.equal(router.structuredCallLog.length, 1);

  // Verify Endpoint Membership Closure repaired missing 'place' on 'mobility-safety' lens + applied overrides!
  const mobilityLens = induced.lenses.find((l) => l.id === 'mobility-safety')!;
  assert.ok(mobilityLens);
  assert.ok(mobilityLens.entityTypes.some((e) => e.name === 'NightCommuter'));
  assert.ok(mobilityLens.entityTypes.some((e) => e.name === 'SpatialZone'), 'Endpoint closure must include SpatialZone');
  assert.equal(mobilityLens.relationTypes.length, 2);

  // 2b. Verify <10ms zero-LLM lens switching across all 3 induced lenses (3 warm-up runs + 3 samples per lens)
  const llmCountBeforeSwitch = router.structuredCallLog.length;
  for (const warmSlug of ['mobility-safety', 'grid-audit', 'socio-technical']) {
    await switchProjectLens(dbCtx.db, project.id, warmSlug);
  }
  for (const slug of ['grid-audit', 'socio-technical', 'mobility-safety']) {
    const samples: number[] = [];
    for (let s = 0; s < 3; s++) {
      const sw = await switchProjectLens(dbCtx.db, project.id, slug);
      assert.equal(sw.workspace.activeLensId, slug);
      samples.push(sw.elapsedMs);
    }
    const minSampleMs = Math.min(...samples);
    assert.ok(
      minSampleMs < 10,
      `Expected <10ms zero-LLM lens switch for "${slug}" (samples=${JSON.stringify(samples)})`,
    );
  }
  assert.equal(router.structuredCallLog.length, llmCountBeforeSwitch, 'Lens switching MUST make 0 LLM calls');

  // 3. Test Incremental Ontology Evolution (evolve_dimension)
  // 3a. Explicit invalid Domain -> Range endpoint must throw OntologyValidationError with 0 new LLM calls
  await assert.rejects(
    () =>
      ontologyArchitectSkill.run(
        {
          mode: 'evolve_dimension',
          prompt: 'Add invalid relation',
          explicitEvolution: {
            relationName: 'BROKEN_REL',
            fromTypeId: 'ET-DOES-NOT-EXIST',
            toTypeId: 'Actor',
          },
        },
        ctx,
      ),
    (err: unknown) => err instanceof OntologyValidationError,
  );
  assert.equal(router.structuredCallLog.length, llmCountBeforeSwitch);

  // 3b. Valid conversational custom dimension evolution (Chinese prompt adding GovernanceBlindspot + DELAYS_VERIFICATION_OF)
  router.onSchema('ontology_evolution', () => ({
    newEntityTypes: [
      {
        key: 'blindspot',
        name: 'GovernanceBlindspot',
        color: 'forest',
        description: 'Institutional process gap such as daytime-only signoff without dusk verification',
        examples: 'Daytime-only photoresistor signoff',
      },
      // Existing entity type repeated by LLM — must NOT be duplicated or returned in addedEntityTypeIds!
      {
        key: 'actor_dup',
        name: 'Actor',
        color: 'teal',
        description: 'Duplicate actor',
        examples: 'Resident Lin',
      },
    ],
    newRelationTypes: [
      {
        name: 'MASKS_FAILURE_OF',
        label: 'masks failure of',
        fromRef: 'blindspot',
        toRef: 'GridAsset',
        description: 'Procedural blindspot masks ongoing asset failure',
        isSymmetric: false,
      },
    ],
    replyText: 'Added GovernanceBlindspot and MASKS_FAILURE_OF to Custom Ontology.',
  }));

  const prevVersion = (await hydrateWorkspaceState(dbCtx.db, project.id)).schemaVersion;
  const evolved = await ontologyArchitectSkill.run(
    {
      mode: 'evolve_dimension',
      prompt: '新增一个「GovernanceBlindspot」实体维度，并连接到硬件资产（MASKS_FAILURE_OF）',
    },
    ctx,
  );

  assert.equal(evolved.schemaVersion, prevVersion + 1);
  assert.equal(evolved.activeLensId, 'custom');
  assert.equal(evolved.addedEntityTypeIds.length, 1, 'Only genuinely new entity type returned');
  assert.equal(evolved.addedRelationTypeIds.length, 1, 'Only genuinely new relation type returned');
  assert.equal(evolved.unionEntityTypeIds.length, 6);
  assert.equal(evolved.unionRelationTypeIds.length, 7);

  // Verify the 3 original induced lenses remain 100% untouched while 'custom' lens has the new dimension
  assert.equal(evolved.lenses.length, 4);
  const untouchedSocio = evolved.lenses.find((l) => l.id === 'socio-technical')!;
  assert.equal(untouchedSocio.entityTypes.length, 5);
  const customLens = evolved.lenses.find((l) => l.id === 'custom')!;
  assert.ok(customLens.entityTypes.some((e) => e.name === 'GovernanceBlindspot'));
  assert.ok(customLens.relationTypes.some((r) => r.name === 'MASKS_FAILURE_OF'));
});

test('4 & 5. F13 Cross-Modal Entity Resolution (pgvector + Cues + Disjoint Veto), 940x500 Layout Preservation & F14 Epistemic Audit', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();

  // Direct unit check on identifier extraction & disjoint veto
  const idLamp7A = extractAssetIdentifiers(['Lamp #07']);
  const idLamp7B = extractAssetIdentifiers(['Pole #07', '7号路灯']);
  const idLamp8 = extractAssetIdentifiers(['Lamp #08']);
  assert.equal(hasDisjointIdentifierConflict(idLamp7A, idLamp7B), false);
  assert.equal(hasDisjointIdentifierConflict(idLamp7A, idLamp8), true);

  const { project } = await createBlankProject(dbCtx.db, {
    id: 'proj-m3-f13-f14',
    title: 'Cross-Modal Co-Ref & Audit Study',
  });
  await seedMultimodalStage01Fixture(dbCtx.db, project.id);

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: project.id,
  };

  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      { key: 'actor', name: 'Actor', color: 'teal', description: 'Residents', examples: 'Resident Lin' },
      { key: 'place', name: 'Place', color: 'lapis', description: 'Corridors', examples: 'East Alley' },
      { key: 'asset', name: 'Asset', color: 'amber', description: 'Lamps and relays', examples: 'Lamp #07, Relay R-04' },
      { key: 'incident', name: 'Incident', color: 'crimson', description: 'Outages', examples: 'East Alley Blackout' },
      { key: 'record', name: 'Record', color: 'plum', description: 'Tickets', examples: 'Work Order #WO-612' },
    ],
    sharedRelationTypes: [
      { key: 'avoids', name: 'AVOIDS_AT_NIGHT', label: 'avoids at night', fromEntityKey: 'actor', toEntityKey: 'place', description: 'Avoids place', isSymmetric: false },
      { key: 'detours', name: 'DETOURS_VIA', label: 'detours via', fromEntityKey: 'actor', toEntityKey: 'place', description: 'Detours via place', isSymmetric: false },
      { key: 'located', name: 'LOCATED_AT', label: 'located at', fromEntityKey: 'asset', toEntityKey: 'place', description: 'Asset at place', isSymmetric: false },
      { key: 'claims_fix', name: 'CLAIMS_REPAIR_OF', label: 'claims repair of', fromEntityKey: 'record', toEntityKey: 'asset', description: 'Ticket claims repair', isSymmetric: false },
      { key: 'contradicts', name: 'CONTRADICTS', label: 'contradicts', fromEntityKey: 'incident', toEntityKey: 'record', description: 'Outage contradicts ticket', isSymmetric: false },
      { key: 'causes', name: 'CAUSES', label: 'causes', fromEntityKey: 'asset', toEntityKey: 'incident', description: 'Fault causes outage', isSymmetric: false },
    ],
    lenses: [
      {
        slug: 'balanced',
        name: 'Balanced Lens',
        shortLabel: 'Balanced',
        tagline: 'All entities and relations.',
        description: 'Full lens.',
        entityMemberships: [
          { entityKey: 'actor', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'place', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'asset', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'incident', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'record', overrideName: null, overrideDescription: null, overrideExamples: null },
        ],
        relationMemberships: [
          { relationKey: 'avoids', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'detours', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'located', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'claims_fix', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'contradicts', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'causes', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
    ],
    recommendedActiveLensSlug: 'balanced',
    replyText: 'Induced shared ontology.',
  }));

  const induced = await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);
  const etByName = new Map(induced.workspace.entityTypes.map((e) => [e.name, e.id]));
  const rtByName = new Map(induced.workspace.relationTypes.map((r) => [r.name, r.id]));

  // Configure KG extraction batch with cross-modal mentions for Lamp #07 ("Lamp #07", "Pole #07", "7号路灯") + distinct "Lamp #08"
  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      {
        mentionTempId: 'm_wo612',
        sliceId: `${project.id}-SLC-1`,
        surfaceName: 'Work Order #WO-612',
        canonicalName: 'Work Order #WO-612',
        aliases: ['WO-612'],
        entityTypeId: etByName.get('Record')!,
        matchedExistingNodeId: null,
        description: 'Daytime repair log',
        excerpt: 'Work Order #WO-612 closed at 14:20',
        confidence: 0.96,
        rationale: 'PDF log header',
      },
      {
        mentionTempId: 'm_lamp7_pdf',
        sliceId: `${project.id}-SLC-1`,
        surfaceName: 'Lamp #07',
        canonicalName: 'Lamp #07',
        aliases: [],
        entityTypeId: etByName.get('Asset')!,
        matchedExistingNodeId: null,
        description: 'Corridor streetlight #07',
        excerpt: 'claiming Lamp #07 ballast replacement',
        confidence: 0.95,
        rationale: 'PDF subject asset',
      },
      {
        mentionTempId: 'm_lamp7_aud',
        sliceId: `${project.id}-SLC-2`,
        surfaceName: 'Pole #07',
        canonicalName: 'Pole #07',
        aliases: [],
        entityTypeId: etByName.get('Asset')!,
        matchedExistingNodeId: null,
        description: 'Streetlight pole #07 next to relay',
        excerpt: 'beside Pole #07 and drops out',
        confidence: 0.91,
        rationale: 'Audio mention of same luminaire #07',
      },
      {
        mentionTempId: 'm_r04_aud',
        sliceId: `${project.id}-SLC-2`,
        surfaceName: 'Wall Relay Cabinet R-04',
        canonicalName: 'Wall Relay Cabinet R-04',
        aliases: ['Relay R-04'],
        entityTypeId: etByName.get('Asset')!,
        matchedExistingNodeId: null,
        description: 'Wall-mounted dusk timer relay cabinet R-04',
        excerpt: 'Relay R-04 clicks every ten seconds',
        confidence: 0.92,
        rationale: 'Audio acoustic event source',
      },
      {
        mentionTempId: 'm_lamp7_img',
        sliceId: `${project.id}-SLC-3`,
        surfaceName: '7号路灯',
        canonicalName: '7号路灯',
        aliases: [],
        entityTypeId: etByName.get('Asset')!,
        matchedExistingNodeId: null,
        description: 'Dark streetlight #07 in night photo',
        excerpt: '7号路灯 unlit at 21:22',
        confidence: 0.94,
        rationale: 'Chinese image caption for Lamp #07',
      },
      {
        mentionTempId: 'm_lamp8_img',
        sliceId: `${project.id}-SLC-3`,
        surfaceName: 'Lamp #08',
        canonicalName: 'Lamp #08',
        aliases: ['8号路灯'],
        entityTypeId: etByName.get('Asset')!,
        matchedExistingNodeId: null,
        description: 'Neighboring lit streetlight #08',
        excerpt: 'Lamp #08 lit 25m south',
        confidence: 0.9,
        rationale: 'Distinct neighboring asset #08 — MUST NOT merge with #07',
      },
      {
        mentionTempId: 'm_blackout',
        sliceId: `${project.id}-SLC-3`,
        surfaceName: 'East Alley Blackout',
        canonicalName: 'East Alley Blackout',
        aliases: ['Nighttime Blackout'],
        entityTypeId: etByName.get('Incident')!,
        matchedExistingNodeId: null,
        description: 'Darkness condition at East Alley',
        excerpt: '7号路灯 unlit at 21:22',
        confidence: 0.93,
        rationale: 'Observed blackout condition',
      },
      {
        mentionTempId: 'm_lin',
        sliceId: `${project.id}-SLC-4`,
        surfaceName: 'Resident Lin',
        canonicalName: 'Resident Lin',
        aliases: ['Lin'],
        entityTypeId: etByName.get('Actor')!,
        matchedExistingNodeId: null,
        description: 'Nighttime commuter',
        excerpt: 'I avoid East Alley at night',
        confidence: 0.95,
        rationale: 'Interviewed resident',
      },
      {
        mentionTempId: 'm_east_alley',
        sliceId: `${project.id}-SLC-4`,
        surfaceName: 'East Alley Junction',
        canonicalName: 'East Alley Junction',
        aliases: ['East Alley'],
        entityTypeId: etByName.get('Place')!,
        matchedExistingNodeId: null,
        description: 'Unlit alley junction',
        excerpt: 'avoid East Alley at night',
        confidence: 0.94,
        rationale: 'Spatial corridor',
      },
      {
        mentionTempId: 'm_south_st',
        sliceId: `${project.id}-SLC-4`,
        surfaceName: 'South Street',
        canonicalName: 'South Street',
        aliases: [],
        entityTypeId: etByName.get('Place')!,
        matchedExistingNodeId: null,
        description: 'Lit detour street',
        excerpt: 'walk South Street instead',
        confidence: 0.94,
        rationale: 'Detour corridor',
      },
    ],
    observedTriples: [
      {
        fromRef: 'm_wo612',
        toRef: 'm_lamp7_pdf',
        relationTypeId: rtByName.get('CLAIMS_REPAIR_OF')!,
        sliceIds: [`${project.id}-SLC-1`],
        evidenceNote: 'WO-612 claims daytime repair of Lamp #07.',
        confidence: 0.95,
      },
      {
        fromRef: 'm_lamp7_img',
        toRef: 'm_east_alley',
        relationTypeId: rtByName.get('LOCATED_AT')!,
        sliceIds: [`${project.id}-SLC-3`, `${project.id}-SLC-4`],
        evidenceNote: 'Lamp #07 is located at East Alley Junction.',
        confidence: 0.92,
      },
      {
        fromRef: 'm_lin',
        toRef: 'm_east_alley',
        relationTypeId: rtByName.get('AVOIDS_AT_NIGHT')!,
        sliceIds: [`${project.id}-SLC-4`],
        evidenceNote: 'Resident Lin avoids dark East Alley Junction.',
        confidence: 0.94,
      },
      {
        fromRef: 'm_lin',
        toRef: 'm_south_st',
        relationTypeId: rtByName.get('DETOURS_VIA')!,
        sliceIds: [`${project.id}-SLC-4`],
        evidenceNote: 'Resident Lin detours via South Street.',
        confidence: 0.93,
      },
    ],
  }));

  const kgOut = await kgExtractorResolverSkill.run({ mode: 'full' }, ctx);
  assert.equal(kgOut.mentionsInserted, 10);
  // 10 mentions -> 3 mentions of #07 ("Lamp #07", "Pole #07", "7号路灯") co-referenced into 1 CanonicalNode -> 8 distinct CanonicalNodes!
  assert.equal(kgOut.canonicalNodesCreated, 8);
  assert.equal(kgOut.canonicalNodesMerged, 2);
  assert.equal(kgOut.observedTriplesInserted, 4);
  assert.ok(router.embedCallCount >= 1, 'embedTexts called for 768-d vectors');

  const graphAfterKg = deriveKnowledgeGraph(kgOut.workspace, true);
  assert.equal(graphAfterKg.nodes.length, 8);
  const lamp7Node = graphAfterKg.nodes.find((n) => n.name === 'Lamp #07')!;
  const lamp8Node = graphAfterKg.nodes.find((n) => n.name === 'Lamp #08')!;
  assert.ok(lamp7Node, 'Lamp #07 canonical node exists');
  assert.ok(lamp8Node, 'Lamp #08 canonical node kept separate via Disjoint Identifier Veto');
  assert.notEqual(lamp7Node.id, lamp8Node.id);
  assert.equal(lamp7Node.mentions.length, 3, 'All 3 PDF/Audio/Image mentions merged into Lamp #07');
  assert.deepEqual([...lamp7Node.modalities].sort(), ['audio', 'document', 'image']);
  assert.ok(lamp7Node.aliases?.includes('Pole #07'));
  assert.ok(lamp7Node.aliases?.includes('7号路灯'));

  // Verify 940×500 bounds & zero 186×62 bounding-box collisions on all 8 nodes
  const initialCoords = new Map<string, { x: number; y: number }>();
  for (const n of kgOut.workspace.canonicalNodes!) {
    assert.ok(n.layoutX >= 90 && n.layoutX <= 850, `x=${n.layoutX} in [90, 850]`);
    assert.ok(n.layoutY >= 70 && n.layoutY <= 430, `y=${n.layoutY} in [70, 430]`);
    initialCoords.set(n.id, { x: n.layoutX, y: n.layoutY });
  }
  const nodeArr = kgOut.workspace.canonicalNodes!;
  for (let i = 0; i < nodeArr.length; i++) {
    for (let j = i + 1; j < nodeArr.length; j++) {
      const dx = Math.abs(nodeArr[i]!.layoutX - nodeArr[j]!.layoutX);
      const dy = Math.abs(nodeArr[i]!.layoutY - nodeArr[j]!.layoutY);
      const overlapsCard = dx < 186 && dy < 62;
      assert.equal(
        overlapsCard,
        false,
        `Nodes ${nodeArr[i]!.canonicalName} and ${nodeArr[j]!.canonicalName} must not overlap 186x62 card boxes`,
      );
    }
  }

  // Verify layout determinism across reversed input order
  const layoutA = computeLayeredGraphLayout(
    nodeArr.map((n) => ({ id: n.id, canonicalName: n.canonicalName, primaryTypeId: n.primaryTypeId })),
    [],
  );
  const layoutB = computeLayeredGraphLayout(
    [...nodeArr].reverse().map((n) => ({ id: n.id, canonicalName: n.canonicalName, primaryTypeId: n.primaryTypeId })),
    [],
  );
  assert.deepEqual(
    new Map(layoutA.map((p) => [p.id, { x: p.layoutX, y: p.layoutY }])),
    new Map(layoutB.map((p) => [p.id, { x: p.layoutX, y: p.layoutY }])),
  );

  // Test Incremental Evolution + Incremental Extraction with embedding slot UNCONFIGURED (fallback) & 100% coordinate preservation!
  router.configuredSlots.delete('embedding');
  router.onSchema('ontology_evolution', () => ({
    newEntityTypes: [
      { key: 'sensor_gap', name: 'MonitoringGap', color: 'forest', description: 'Missing dusk verification', examples: 'Untested photoresistor' },
    ],
    newRelationTypes: [
      { name: 'AFFECTS_ASSET', label: 'affects asset', fromRef: 'sensor_gap', toRef: 'Asset', description: 'Gap affects asset', isSymmetric: false },
    ],
    replyText: 'Added MonitoringGap.',
  }));
  const evo = await ontologyArchitectSkill.run({ mode: 'evolve_dimension', prompt: 'Add MonitoringGap' }, ctx);

  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      {
        mentionTempId: 'm_gap1',
        sliceId: `${project.id}-SLC-1`,
        surfaceName: 'Untested Dusk Photoresistor',
        canonicalName: 'Untested Dusk Photoresistor',
        aliases: ['Dusk Sensor Gap'],
        entityTypeId: evo.addedEntityTypeIds[0]!,
        matchedExistingNodeId: null,
        description: 'Daytime closure skipped dusk sensor test',
        excerpt: 'dusk photoresistor could not be tested in daylight',
        confidence: 0.9,
        rationale: 'PDF boundary note',
      },
      // Re-mention existing Lamp #07 via semantic/alias cue to connect incremental relation
      {
        mentionTempId: 'm_lamp7_ref',
        sliceId: `${project.id}-SLC-1`,
        surfaceName: '7号灯杆',
        canonicalName: 'Pole #07',
        aliases: [],
        entityTypeId: etByName.get('Asset')!,
        matchedExistingNodeId: null,
        description: 'Lamp #07 reference',
        excerpt: 'Lamp #07 ballast replacement',
        confidence: 0.92,
        rationale: 'Existing asset endpoint',
      },
    ],
    observedTriples: [
      {
        fromRef: 'm_gap1',
        toRef: 'm_lamp7_ref',
        relationTypeId: evo.addedRelationTypeIds[0]!,
        sliceIds: [`${project.id}-SLC-1`],
        evidenceNote: 'Untested dusk photoresistor affects Lamp #07 reliability.',
        confidence: 0.89,
      },
    ],
  }));

  const incOut = await kgExtractorResolverSkill.run(
    {
      mode: 'incremental',
      entityTypeIds: evo.addedEntityTypeIds,
      relationTypeIds: evo.addedRelationTypeIds,
    },
    ctx,
  );
  router.configuredSlots.add('embedding');

  assert.equal(incOut.canonicalNodesCreated, 1, 'Only MonitoringGap created; 7号灯杆 co-referenced into Lamp #07');
  assert.equal(incOut.observedTriplesInserted, 1);

  // Verify 100% exact coordinate preservation for all 8 previously placed nodes!
  for (const [origId, origPt] of initialCoords.entries()) {
    const afterNode = incOut.workspace.canonicalNodes!.find((n) => n.id === origId)!;
    assert.equal(afterNode.layoutX, origPt.x, `Node ${origId} layoutX preserved 100%`);
    assert.equal(afterNode.layoutY, origPt.y, `Node ${origId} layoutY preserved 100%`);
  }

  // 5. F14 Cross-Source Epistemic Audit (tension + hypothesis + EvidenceGapAction[])
  const blackoutNode = incOut.workspace.canonicalNodes!.find((n) => n.canonicalName === 'East Alley Blackout')!;
  const woNode = incOut.workspace.canonicalNodes!.find((n) => n.canonicalName === 'Work Order #WO-612')!;
  const r04Node = incOut.workspace.canonicalNodes!.find((n) => n.canonicalName === 'Wall Relay Cabinet R-04')!;
  const linNode = incOut.workspace.canonicalNodes!.find((n) => n.canonicalName === 'Resident Lin')!;

  router.onSchema('epistemic_audit', () => ({
    inferredTriples: [
      {
        edgeNature: 'tension',
        fromNodeId: blackoutNode.id,
        toNodeId: woNode.id,
        relationTypeId: rtByName.get('CONTRADICTS')!,
        sliceIds: [`${project.id}-SLC-1`, `${project.id}-SLC-3`],
        evidenceNote: '21:22 dark luminaire directly contradicts 14:20 WO-612 closure.',
        judgmentReason: 'Daytime ticket signed off without dusk sensor check while night photo proves Lamp #07 remained dark.',
        confidence: 0.91,
      },
      {
        edgeNature: 'tension',
        fromNodeId: blackoutNode.id,
        toNodeId: woNode.id,
        relationTypeId: rtByName.get('CONTRADICTS')!,
        sliceIds: [`${project.id}-SLC-3`, `${project.id}-SLC-3`],
        evidenceNote: 'A single source cannot establish this cross-source tension.',
        judgmentReason: 'The second source is missing.',
        confidence: 0.9,
      },
      {
        edgeNature: 'hypothesis',
        fromNodeId: r04Node.id,
        toNodeId: blackoutNode.id,
        relationTypeId: rtByName.get('CAUSES')!,
        sliceIds: [`${project.id}-SLC-2`, `${project.id}-SLC-3`],
        evidenceNote: 'Unlatched Relay R-04 cycling plausibly causes East Alley Blackout.',
        judgmentReason: 'Acoustic 10s relay dropout correlates with Lamp #07 dark state, pending interior cabinet inspection.',
        confidence: 0.78,
      },
      // Un-grounded hallucinated triple with non-existent sliceIds -> must be rejected!
      {
        edgeNature: 'hypothesis',
        fromNodeId: r04Node.id,
        toNodeId: lamp8Node.id,
        relationTypeId: rtByName.get('CAUSES')!,
        sliceIds: ['SLC-NON-EXISTENT-999'],
        evidenceNote: 'Ungrounded',
        judgmentReason: 'Ungrounded',
        confidence: 0.5,
      },
    ],
    isolatedClaimNodeIds: [linNode.id],
    brokenChainNotes: ['Relay R-04 interior contactor oxidation has not been visually inspected.'],
    evidenceGaps: [
      // Blank project has NO staged presets -> 'ingest_preset' MUST be converted to 'open_add_source' / 'modal'!
      {
        gapKind: 'broken_chain',
        label: 'Inspect Relay R-04 Interior Contacts',
        detail: 'Capture close-up photo inside Cabinet R-04 to confirm contactor oxidation.',
        actionType: 'ingest_preset',
        suggestedPresetId: 'PRESET-IMG-RELAY',
        relatedNodeOrEdgeId: null,
      },
      {
        gapKind: 'unreviewed_lead',
        label: 'Review R-04 Causal Hypothesis',
        detail: 'Examine acoustic relay clicking hypothesis in Graph Studio.',
        actionType: 'review_lead',
        suggestedPresetId: null,
        relatedNodeOrEdgeId: null,
      },
    ],
    replyText: 'Surfaced 1 cross-source tension and 1 causal hypothesis.',
  }));

  const existingTriples = await dbCtx.db.select().from(schema.relationTriples)
    .where(eq(schema.relationTriples.projectId, project.id));
  const diagnostic = await epistemicAuditorSkill.run({ readOnly: true }, ctx);
  assert.deepEqual(diagnostic.inferredTripleIds, []);
  assert.deepEqual(await dbCtx.db.select().from(schema.relationTriples)
    .where(eq(schema.relationTriples.projectId, project.id)), existingTriples);

  const auditOut = await epistemicAuditorSkill.run({}, ctx);
  assert.equal(auditOut.tensionsInferred, 1);
  assert.equal(auditOut.hypothesesInferred, 1);
  assert.equal(auditOut.inferredTripleIds.length, 2);
  assert.ok(auditOut.isolatedClaimNodeIds.includes(linNode.id));
  assert.equal(auditOut.evidenceGaps[0]!.actionType, 'open_add_source', 'Non-existent preset converted to open_add_source');
  assert.equal(auditOut.evidenceGaps[0]!.payload, 'modal');
  assert.equal(auditOut.evidenceGaps[1]!.actionType, 'review_lead');
  assert.ok(auditOut.inferredTripleIds.includes(auditOut.evidenceGaps[1]!.payload));

  const auditedGraph = deriveKnowledgeGraph(auditOut.workspace, true);
  assert.ok(auditedGraph.edges.some((e) => e.edgeNature === 'tension' && e.status === 'suggested'));
  assert.ok(auditedGraph.edges.some((e) => e.edgeNature === 'hypothesis' && e.status === 'suggested'));
});

test('6 & 7. F15 Natural-Language Graph Governance (All 6 Ops + Cycle & Ambiguity Guards) & Non-Resurrection Proof Across F13/F14 Re-Runs', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  // Seed two extra duplicate nodes ('node-alley-dup1', 'node-alley-dup2') + self-loop & parallel edge to test multi-hop merge, self-loop drop, parallel dedup, and 3-hop cycle guard!
  const now = new Date();
  await dbCtx.db.insert(schema.canonicalNodes).values([
    {
      id: 'node-alley-dup1',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷口',
      aliases: ['East Alley Entrance'],
      primaryTypeId: 'ET-PLACE',
      description: 'Duplicate alley node 1',
      layoutX: 300,
      layoutY: 160,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷口 East Alley Entrance'),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'node-alley-dup2',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷北口',
      aliases: [],
      primaryTypeId: 'ET-PLACE',
      description: 'Duplicate alley node 2',
      layoutX: 610,
      layoutY: 160,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷北口'),
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await dbCtx.db.insert(schema.entityMentions).values([
    {
      id: 'M-DUP-1',
      projectId: CASE_04_PROJECT_ID,
      canonicalNodeId: 'node-alley-dup1',
      canonicalName: '东巷口',
      entityTypeId: 'ET-PLACE',
      sourceId: 'SRC-02',
      sliceId: 'SLC-03',
      anchorId: 'S02-T1',
      segmentId: 'S02-T1',
      locator: '00:42',
      excerpt: '东巷口昏暗',
      confidence: 0.9,
      rationale: 'Test mention',
      status: 'verified',
      isStagedPreset: false,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  // Parallel edge (node-lin -> node-alley-dup1 via RT-AVOIDS, parallel to REL-01 node-lin -> node-east-alley)
  // AND potential self-loop edge (node-alley-dup1 -> node-east-alley)
  await dbCtx.db.insert(schema.relationTriples).values([
    {
      id: 'REL-DUP-PARALLEL',
      projectId: CASE_04_PROJECT_ID,
      relationTypeId: 'RT-AVOIDS',
      fromNodeId: 'node-lin',
      toNodeId: 'node-alley-dup1',
      edgeNature: 'observed',
      status: 'verified',
      trustTier: 'routine',
      evidenceNote: 'Parallel avoids edge on duplicate alley node',
      confidence: 0.85,
      sourceIds: ['SRC-05'],
      active: true,
      origin: 'agent',
      isStagedPreset: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'REL-DUP-SELFLOOP',
      projectId: CASE_04_PROJECT_ID,
      relationTypeId: 'RT-LOCATED',
      fromNodeId: 'node-alley-dup1',
      toNodeId: 'node-east-alley',
      edgeNature: 'observed',
      status: 'verified',
      trustTier: 'routine',
      evidenceNote: 'Will become self-loop upon merge',
      confidence: 0.8,
      sourceIds: ['SRC-02'],
      active: true,
      origin: 'agent',
      isStagedPreset: false,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await dbCtx.db.insert(schema.tripleSlices).values([
    {
      id: 'TS-REL-DUP-PARALLEL-SLC-10',
      projectId: CASE_04_PROJECT_ID,
      tripleId: 'REL-DUP-PARALLEL',
      sliceId: 'SLC-10',
      sourceId: 'SRC-05',
      sortOrder: 0,
    },
  ]);

  // 6a. Ambiguous / missing target guard -> status === 'clarification_needed' with ZERO DB writes!
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'rename_node',
        targetNodeRef: 'Completely Nonexistent Ghost Node XYZ',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: 'Renamed Ghost',
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Missing target test',
      },
    ],
    replyText: 'Attempting rename.',
  }));

  const missingRes = await graphCuratorSkill.run({ prompt: 'Rename Ghost Node XYZ' }, ctx);
  assert.equal(missingRes.status, 'clarification_needed');
  assert.equal(missingRes.appliedOverrides.length, 0);

  // Ambiguous multi-candidate guard ("东巷" matches both '东巷口' and '东巷北口' equally) -> clarification_needed with 0 DB writes!
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'rename_node',
        targetNodeRef: '东巷',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: 'Ambiguous Alley',
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Ambiguity guard test',
      },
    ],
    replyText: 'Attempting ambiguous rename.',
  }));

  const ambigRes = await graphCuratorSkill.run({ prompt: '把东巷改名' }, ctx);
  assert.equal(ambigRes.status, 'clarification_needed');
  assert.equal(ambigRes.appliedOverrides.length, 0);
  assert.match(ambigRes.clarificationQuestion ?? '', /Ambiguous/i);

  // 6b. Op 1: merge_nodes (2-hop chain: dup2 -> dup1, then dup1 -> node-east-alley) + 3-hop cycle rejection (node-east-alley -> dup2)!
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'merge_nodes',
        targetNodeRef: null,
        absorbedNodeRefs: ['东巷北口'],
        survivorNodeRef: '东巷口',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Merge north entrance into entrance',
      },
      {
        operationKind: 'merge_nodes',
        targetNodeRef: null,
        absorbedNodeRefs: ['东巷口'],
        survivorNodeRef: 'East Alley Junction',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: '把东巷口和东巷交叉口合并',
      },
    ],
    replyText: '已将东巷北口与东巷口合并至 East Alley Junction。',
  }));

  const mergeRes = await graphCuratorSkill.run(
    { prompt: '把东巷北口、东巷口和 East Alley Junction 合并' },
    ctx,
  );
  assert.equal(mergeRes.status, 'applied');
  assert.equal(mergeRes.appliedOverrides.length, 2);
  assert.ok(mergeRes.appliedOverrides.every((o) => o.overrideKind === 'merge_node'));

  // Verify absorbed canonical_nodes rows are NEVER deleted, have mergedIntoId set, self-loop deactivated, and parallel triple deduplicated with unioned sliceIds!
  const rawAfterMerge = await dbCtx.db
    .select()
    .from(schema.canonicalNodes)
    .where(eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID));
  assert.equal(rawAfterMerge.length, 9, 'Absorbed canonical_nodes rows preserved in SQL');
  assert.equal(rawAfterMerge.find((n) => n.id === 'node-alley-dup1')!.mergedIntoId, 'node-east-alley');
  assert.equal(rawAfterMerge.find((n) => n.id === 'node-alley-dup2')!.mergedIntoId, 'node-alley-dup1');

  const survivorEastAlley = mergeRes.workspace.canonicalNodes!.find((n) => n.id === 'node-east-alley')!;
  assert.ok(survivorEastAlley.aliases?.includes('东巷口'));
  assert.ok(survivorEastAlley.aliases?.includes('东巷北口'));

  // Self-loop gone & parallel RT-AVOIDS collapsed into 1 edge with SLC-10 unioned!
  const avoidsEdges = mergeRes.workspace.relations.filter(
    (r) => r.fromNodeId === 'node-lin' && r.toNodeId === 'node-east-alley' && r.relationTypeId === 'RT-AVOIDS',
  );
  assert.equal(avoidsEdges.length, 1);
  assert.ok(avoidsEdges[0]!.sliceIds.includes('SLC-10'), 'Parallel triple_slices migrated onto winner');
  assert.equal(
    mergeRes.workspace.relations.some((r) => r.fromNodeId === r.toNodeId),
    false,
    'Zero self-loops after merge',
  );

  // Verify 3-hop cycle guard: trying to merge survivor 'node-east-alley' back into 'node-alley-dup2' MUST be rejected!
  const cycleAttempt = await graphCuratorSkill.run(
    {
      explicitOperation: {
        operationKind: 'merge_node',
        targetNodeId: 'node-east-alley',
        mergedIntoNodeId: 'node-alley-dup2',
      },
    },
    ctx,
  );
  assert.equal(cycleAttempt.status, 'clarification_needed');
  assert.match(cycleAttempt.clarificationQuestion ?? '', /cycle/i);

  // 6c. Op 2 (rename_node), Op 3 (retype_node via per-lens override name "OfficialRecord"/"Record"), Op 4 (delete_edge via Chinese deictic), Op 5 (set_edge_nature promoting REL-06 hypothesis -> observed & verifying endpoint mentions on node-relay-r04), Op 6 (add_edge)
  // First switch to 'safety' lens so 'PedestrianGroup' per-lens override name is active, then test per-lens type lookup!
  await switchProjectLens(dbCtx.db, CASE_04_PROJECT_ID, 'balanced');

  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'rename_node',
        targetNodeRef: 'this node',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: 'Luminaire #07 (East Alley)',
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Standardize Lamp #07 display name',
      },
      {
        operationKind: 'retype_node',
        targetNodeRef: 'node-blackout',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        // Use per-lens override name 'AuditTicket' from Case #04 'audit' lens -> resolves to 'ET-RECORD'!
        newEntityTypeRef: 'AuditTicket',
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Reclassify blackout entry via per-lens override name AuditTicket',
      },
      {
        operationKind: 'delete_edge',
        targetNodeRef: null,
        targetEdgeRef: 'REL-05',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Dismiss REL-05 tension edge',
      },
      {
        operationKind: 'set_edge_nature',
        targetNodeRef: null,
        targetEdgeRef: '这条因果虚线',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: 'observed',
        evidenceNote: 'Field bench test confirmed R-04 contactor causes blackout',
        judgmentReason: null,
        sliceIds: null,
        reason: 'Promote REL-06 hypothesis to confirmed observed fact',
      },
      {
        operationKind: 'add_edge',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: 'Wall Relay Cabinet R-04',
        toNodeRef: 'East Alley Junction',
        relationTypeRef: 'LOCATED_AT',
        edgeNature: 'observed',
        evidenceNote: 'Relay Cabinet R-04 is mounted on East Alley north wall',
        judgmentReason: null,
        sliceIds: ['SLC-06'],
        reason: 'Add observed spatial edge for R-04',
      },
    ],
    replyText: 'Applied rename, retype, delete_edge, set_edge_nature, and add_edge.',
  }));

  const multiGovRes = await graphCuratorSkill.run(
    {
      prompt: '重命名当前节点，改类 blackout，删掉 REL-05，把这条因果虚线改为已确认事实，并新增 R-04 位于 East Alley Junction',
      selectedGraphItemId: 'node-lamp-07',
    },
    ctx,
  );

  assert.equal(multiGovRes.status, 'applied');
  assert.equal(multiGovRes.appliedOverrides.length, 5);

  const wsGov = multiGovRes.workspace;
  // Check rename_node + old name preserved in aliases
  const renamedLamp = wsGov.canonicalNodes!.find((n) => n.id === 'node-lamp-07')!;
  assert.equal(renamedLamp.canonicalName, 'Luminaire #07 (East Alley)');
  assert.ok(renamedLamp.aliases?.includes('Lamp #07'));

  // Check retype_node
  const retypedBlackout = wsGov.canonicalNodes!.find((n) => n.id === 'node-blackout')!;
  assert.equal(retypedBlackout.primaryTypeId, 'ET-RECORD');

  // Check delete_edge (REL-05 suppressed)
  assert.equal(wsGov.relations.some((r) => r.id === 'REL-05'), false);

  // Check set_edge_nature (REL-06 promoted to observed + verified, AND node-relay-r04 mentions M-03/M-08 promoted from suggested -> verified!)
  const promotedRel06 = wsGov.relations.find((r) => r.id === 'REL-06')!;
  assert.equal(promotedRel06.edgeNature, 'observed');
  assert.equal(promotedRel06.status, 'verified');
  const r04Mentions = wsGov.mentions.filter((m) => m.canonicalNodeId === 'node-relay-r04');
  assert.ok(r04Mentions.length >= 2 && r04Mentions.every((m) => m.status === 'verified'));

  // Check add_edge grounded in deriveKnowledgeGraph (even verified-only!)
  const verifiedKg = deriveKnowledgeGraph(wsGov, false);
  const addedEdge = verifiedKg.edges.find(
    (e) => e.fromNodeId === 'node-relay-r04' && e.toNodeId === 'node-east-alley',
  );
  assert.ok(addedEdge, 'User-added edge must render immediately in Verified Knowledge Graph');

  // 7. Non-Resurrection Proof: Re-run BOTH kg-extractor-resolver AND epistemic-auditor trying to undo all human overrides!
  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      // Try to split absorbed '东巷口' back into a separate node
      {
        mentionTempId: 'm_split_attempt',
        sliceId: 'SLC-03',
        surfaceName: '东巷口',
        canonicalName: '东巷口',
        aliases: [],
        entityTypeId: 'ET-PLACE',
        matchedExistingNodeId: 'node-alley-dup1',
        description: 'Attempt to resurrect merged node',
        excerpt: '东巷口',
        confidence: 0.9,
        rationale: 'Adversarial split test',
      },
      // Try to revert renamed 'node-lamp-07' back to 'Lamp #07'
      {
        mentionTempId: 'm_revert_name',
        sliceId: 'SLC-01',
        surfaceName: 'Lamp #07',
        canonicalName: 'Lamp #07',
        aliases: [],
        entityTypeId: 'ET-ASSET',
        matchedExistingNodeId: 'node-lamp-07',
        description: 'Attempt to revert rename',
        excerpt: 'Lamp #07',
        confidence: 0.95,
        rationale: 'Adversarial rename revert test',
      },
      // Try to revert retyped 'node-blackout' back to 'ET-INCIDENT'
      {
        mentionTempId: 'm_revert_type',
        sliceId: 'SLC-07',
        surfaceName: 'Nighttime Blackout',
        canonicalName: 'Nighttime Blackout',
        aliases: [],
        entityTypeId: 'ET-INCIDENT',
        matchedExistingNodeId: 'node-blackout',
        description: 'Attempt to revert retype',
        excerpt: 'blackout',
        confidence: 0.9,
        rationale: 'Adversarial retype revert test',
      },
    ],
    observedTriples: [
      // Try to resurrect deleted REL-05 (node-blackout -> node-wo-612 via RT-CONTRADICTS) as observed
      {
        fromRef: 'node-blackout',
        toRef: 'node-wo-612',
        relationTypeId: 'RT-CONTRADICTS',
        sliceIds: ['SLC-01', 'SLC-07'],
        evidenceNote: 'Attempt to resurrect deleted REL-05',
        confidence: 0.9,
      },
    ],
  }));

  await kgExtractorResolverSkill.run({ mode: 'full' }, ctx);

  router.onSchema('epistemic_audit', () => ({
    inferredTriples: [
      // Try to resurrect deleted REL-05 as tension
      {
        edgeNature: 'tension',
        fromNodeId: 'node-blackout',
        toNodeId: 'node-wo-612',
        relationTypeId: 'RT-CONTRADICTS',
        sliceIds: ['SLC-01', 'SLC-07'],
        evidenceNote: 'Attempt to resurrect REL-05 via auditor',
        judgmentReason: 'Should be blocked by delete_edge override',
        confidence: 0.92,
      },
      // Try to demote user-promoted REL-06 ('observed') back to 'hypothesis'
      {
        edgeNature: 'hypothesis',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-blackout',
        relationTypeId: 'RT-CAUSES',
        sliceIds: ['SLC-06', 'SLC-07'],
        evidenceNote: 'Attempt to demote REL-06 back to hypothesis',
        judgmentReason: 'Should be blocked by set_edge_nature override',
        confidence: 0.65,
      },
    ],
    isolatedClaimNodeIds: ['node-lin'],
    brokenChainNotes: [],
    evidenceGaps: [
      // Case #04 HAS staged preset 'PRESET-IMG-RELAY' -> must be preserved!
      {
        gapKind: 'broken_chain',
        label: 'Ingest Relay R-04 Interior Photo',
        detail: 'Check staged preset photo for contactor oxidation.',
        actionType: 'ingest_preset',
        suggestedPresetId: 'PRESET-IMG-RELAY',
        relatedNodeOrEdgeId: null,
      },
    ],
    replyText: 'Audit completed respecting overrides.',
  }));

  const auditAfterGov = await epistemicAuditorSkill.run({}, ctx);
  assert.equal(auditAfterGov.tensionsInferred, 0, 'Deleted REL-05 must NOT be re-inferred');
  assert.equal(
    auditAfterGov.hypothesesInferred,
    0,
    'Locked observed REL-06 on retyped node must NOT be demoted or mutated into another relation',
  );
  assert.equal(auditAfterGov.inferredTripleIds.length, 0);
  assert.equal(
    auditAfterGov.evidenceGaps[0]!.actionType,
    'ingest_preset',
    'Valid staged preset preserved on Case #04',
  );
  assert.equal(auditAfterGov.evidenceGaps[0]!.payload, 'PRESET-IMG-RELAY');

  const wsImmune = auditAfterGov.workspace;
  // 1. Merged node NOT resurrected
  assert.equal(wsImmune.canonicalNodes!.some((n) => n.id === 'node-alley-dup1'), false);
  assert.equal(wsImmune.canonicalNodes!.some((n) => n.canonicalName === '东巷口'), false);
  // 2. Renamed node STILL 'Luminaire #07 (East Alley)'
  assert.equal(
    wsImmune.canonicalNodes!.find((n) => n.id === 'node-lamp-07')!.canonicalName,
    'Luminaire #07 (East Alley)',
  );
  // 3. Retyped node STILL 'ET-RECORD'
  assert.equal(
    wsImmune.canonicalNodes!.find((n) => n.id === 'node-blackout')!.primaryTypeId,
    'ET-RECORD',
  );
  // 4. Deleted REL-05 (node-blackout | RT-CONTRADICTS | node-wo-612) NEVER resurrected
  assert.equal(
    wsImmune.relations.some(
      (r) =>
        r.id === 'REL-05' ||
        (r.fromNodeId === 'node-blackout' &&
          r.relationTypeId === 'RT-CONTRADICTS' &&
          r.toNodeId === 'node-wo-612'),
    ),
    false,
  );
  // 5. Promoted REL-06 STILL 'observed' & 'verified' AND zero mutated swapped edges fabricated
  const rel06After = wsImmune.relations.find((r) => r.id === 'REL-06')!;
  assert.equal(rel06After.edgeNature, 'observed');
  assert.equal(rel06After.status, 'verified');
  assert.equal(
    wsImmune.relations.some(
      (r) =>
        r.relationTypeId === 'RT-CLAIMS-FIX' &&
        (r.fromNodeId === 'node-blackout' || r.toNodeId === 'node-relay-r04'),
    ),
    false,
    'Zero mutated RT-CLAIMS-FIX edges fabricated on retyped node',
  );
});

test('8. F16 Deterministic Citation Validator (Hallucinated, Merged, Deleted, Out-of-Lens, Unfocused & Duplicate IDs) + Markdown Trace', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });

  // Insert a duplicate node and merge it into 'node-east-alley' (merged_into_id != null in SQL) + delete 'REL-04' via override!
  await dbCtx.db.insert(schema.canonicalNodes).values({
    id: 'node-merged-alley-alias',
    projectId: CASE_04_PROJECT_ID,
    canonicalName: 'Alley Alias',
    aliases: [],
    primaryTypeId: 'ET-PLACE',
    description: 'Merged node for citation stripping test',
    layoutX: 250,
    layoutY: 180,
    mergedIntoId: null,
    embedding: computeDeterministicTextEmbedding768('Alley Alias'),
  });
  await recordUserGraphOverride(dbCtx.db, {
    projectId: CASE_04_PROJECT_ID,
    overrideKind: 'merge_node',
    targetNodeId: 'node-merged-alley-alias',
    mergedIntoNodeId: 'node-east-alley',
    reason: 'Merge test node',
  });
  await recordUserGraphOverride(dbCtx.db, {
    projectId: CASE_04_PROJECT_ID,
    overrideKind: 'delete_edge',
    targetEdgeId: 'REL-04',
    reason: 'Delete REL-04 for citation validator test',
  });

  // Switch to 'safety' lens (where ET-RECORD 'node-wo-612' and RT-CLAIMS-FIX 'REL-02' are OUT-OF-LENS)
  // AND unfocus SLC-02 & SLC-06 in a scoped view so 'node-relay-r04' has 0 focused slices!
  const { workspace: rawSafetyWs } = await switchProjectLens(dbCtx.db, CASE_04_PROJECT_ID, 'safety');
  const safetyWs = {
    ...rawSafetyWs,
    slices: rawSafetyWs.slices.map((sl) =>
      sl.id === 'SLC-02' || sl.id === 'SLC-06' ? { ...sl, focused: false } : sl,
    ),
  };
  const safetySubgraph = deriveKnowledgeGraph(safetyWs, true);

  const validation = validateAndStripCitations(
    [
      {
        heading: 'A · Pedestrian Avoidance',
        takeaway: 'Commuters detour around dark alley.',
        body: 'Resident Lin avoids East Alley Junction.',
        citedNodeIds: [
          'node-lin',
          'node-lin', // duplicate valid ID -> deduplicated
          'node-east-alley',
          'node-merged-alley-alias', // real DB merged_into_id != null -> stripped!
          'node-wo-612', // out-of-lens in 'safety' -> stripped!
          'node-relay-r04', // unfocused-slice (SLC-02 & SLC-06 unfocused) -> stripped!
          'node-hallucinated-ghost', // non-existent -> stripped!
        ],
        citedEdgeIds: [
          'REL-01',
          'REL-01', // duplicate valid ID -> deduplicated
          'REL-03',
          'REL-04', // real DB delete_edge -> stripped!
          'REL-02', // out-of-lens in 'safety' -> stripped!
          'REL-HALLUCINATED-999', // hallucinated -> stripped!
        ],
      },
    ],
    safetySubgraph,
  );

  assert.deepEqual(validation.sections[0]!.citedNodeIds, ['node-lin', 'node-east-alley']);
  assert.deepEqual(validation.sections[0]!.citedEdgeIds, ['REL-01', 'REL-03']);
  assert.equal(validation.groundedNodeCount, 2);
  assert.equal(validation.groundedEdgeCount, 2);
  assert.deepEqual(validation.strippedNodeIds, [
    'node-merged-alley-alias',
    'node-wo-612',
    'node-relay-r04',
    'node-hallucinated-ghost',
  ]);
  assert.deepEqual(validation.strippedEdgeIds, [
    'REL-04',
    'REL-02',
    'REL-HALLUCINATED-999',
  ]);

  const md = renderArtifactMarkdown(
    {
      id: 'ART-TEST-MD',
      kind: 'framework',
      versionNo: 1,
      title: 'Safety Lens Synthesis',
      subtitle: '2 grounded entities · 2 grounded links',
      generatedAtVersion: safetyWs.schemaVersion,
      groundedNodeCount: validation.groundedNodeCount,
      groundedEdgeCount: validation.groundedEdgeCount,
      sections: validation.sections,
      evidenceGaps: [
        {
          id: 'gap-1',
          label: 'Footfall Sensor Audit',
          detail: 'Corroborate detour rate across full week.',
          actionType: 'ingest_preset',
          payload: 'PRESET-PDF-SENSOR',
        },
      ],
    },
    { graph: safetySubgraph, slices: safetyWs.slices, sources: safetyWs.sources },
  );

  assert.match(md, /^# Safety Lens Synthesis/m);
  assert.match(md, /^> 2 grounded entities · 2 grounded links/m);
  assert.match(md, /\*Takeaway:\* Commuters detour around dark alley\./);
  assert.match(md, /\*\*Verified KG Trace:\*\*/);
  assert.match(md, /\*\*REL-01\*\* \[observed\]/);
  assert.match(md, /## Field Evidence Gaps/);
  assert.equal(md.includes('REL-HALLUCINATED-999'), false);
  assert.equal(md.includes('REL-04'), false);
  assert.equal(md.includes('node-merged-alley-alias'), false);
});

test('9. F16 Versioned Synthesis Across All 5 ArtifactKinds & v1->v2->v3 Section-Level Inline Rewrite', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  // 9a. Synthesize across all 5 DeliverableKinds ('framework', 'design', 'contradictions', 'timeline', 'custom')
  const fiveKinds = ['framework', 'design', 'contradictions', 'timeline', 'custom'] as const;
  let frameworkV2Id = '';

  for (const kind of fiveKinds) {
    router.onSchema('deliverable_synthesis', () => ({
      title: `Case #04 · ${kind.toUpperCase()} Deliverable`,
      sections: [
        {
          heading: '1 · Empirical Corridor Findings',
          takeaway: 'Observed nighttime avoidance and daytime repair claim.',
          body: 'Solid observed evidence confirms Resident Lin detours via South Street while WO-612 claims Lamp #07 repair.',
          citedNodeIds: ['node-lin', 'node-south-street', 'node-HALLUCINATED'],
          citedEdgeIds: ['REL-01', 'REL-02', 'REL-FAKE-88'],
        },
        {
          heading: '2 · Cross-Source Epistemic Tensions & Hypotheses',
          takeaway: 'Official closure conflicts with dark alley; R-04 relay dropout is a working hypothesis.',
          // Intentionally omit explicit tension/hypothesis words on 'custom' kind to verify deterministic prose framing safeguard!
          body:
            kind === 'custom'
              ? 'Night footage links blackout to WO-612 and Relay Cabinet R-04.'
              : 'An empirical tension contradicts WO-612 closure, while a provisional causal hypothesis links Relay R-04 clicking to the blackout.',
          citedNodeIds: ['node-blackout', 'node-wo-612', 'node-relay-r04'],
          citedEdgeIds: ['REL-05', 'REL-06'],
        },
        {
          heading: '3 · Field Instrumentation Next Steps',
          takeaway: 'Inspect R-04 interior contacts and corridor footfall.',
          body: 'Prioritize interior inspection of Wall Relay Cabinet R-04 at dusk.',
          citedNodeIds: ['node-lamp-07'],
          citedEdgeIds: ['REL-03', 'REL-04'],
        },
      ],
      evidenceGaps: [
        {
          label: 'Inspect Relay R-04 Contacts',
          detail: 'Verify interior contactor oxidation.',
          actionType: 'ingest_preset',
          payload: 'PRESET-IMG-RELAY',
        },
      ],
      replyText: `Synthesized ${kind} deliverable.`,
    }));

    const res = await groundedSynthesizerSkill.run(
      {
        artifactKind: kind,
        prompt: kind === 'custom' ? 'Focus on municipal accountability' : null,
      },
      ctx,
    );

    assert.equal(res.artifact.kind, kind);
    // Note: Case #04 already had v1 'framework' seeded ('ART-CASE04-V1'), so new 'framework' is v2 (linking parentArtifactId to 'ART-CASE04-V1') while others are v1!
    assert.equal(res.versionNo, kind === 'framework' ? 2 : 1);
    assert.equal(res.parentArtifactId, kind === 'framework' ? 'ART-CASE04-V1' : null);
    assert.equal(res.artifact.parentArtifactId, kind === 'framework' ? 'ART-CASE04-V1' : null);
    assert.deepEqual(res.strippedNodeIds, ['node-HALLUCINATED']);
    assert.deepEqual(res.strippedEdgeIds, ['REL-FAKE-88']);
    assert.equal(res.artifact.groundedNodeCount, 6);
    assert.equal(res.artifact.groundedEdgeCount, 6);
    assert.equal(res.workspace.generatedArtifact?.id, res.artifactId);

    // Verify epistemic prose safeguard distinguishes tension & hypothesis even when 'custom' mock omitted qualifiers
    const sec2Body = res.artifact.sections[1]!.body.toLowerCase();
    assert.match(sec2Body, /(tension|contradict)/);
    assert.match(sec2Body, /(hypothes|provisional)/);

    if (kind === 'timeline') {
      assert.equal(
        res.workspace.activeArtifactKind,
        'custom',
        'timeline maps legacy uiStateJson.activeArtifactKind cleanly to custom',
      );
    }
    if (kind === 'framework') {
      frameworkV2Id = res.artifactId;
    }
  }

  // 9b. Section-Level Inline Rewrite (Chinese natural language "把第 2 节改得更聚焦硬件根因" targeting frameworkV2Id)
  const beforeRewriteWs = await hydrateWorkspaceState(dbCtx.db, CASE_04_PROJECT_ID);
  const parentFramework = beforeRewriteWs.artifactHistory!.find((a) => a.id === frameworkV2Id)!;
  assert.ok(parentFramework);

  router.onSchema('artifact_section_rewrite', () => ({
    updatedTitle: null,
    rewrittenSections: [
      {
        sectionIndex: 1,
        heading: '2 · Hardware Root-Cause Hypothesis & Ticket Contradiction',
        takeaway: 'Relay R-04 unlatched contactor hypothesis vs untested dusk photoresistor.',
        body: 'Refined hardware analysis: an empirical tension contradicts WO-612 daytime signoff, while our primary working hypothesis attributes the Lamp #07 outage to Relay R-04 contactor failure.',
        citedNodeIds: ['node-relay-r04', 'node-lamp-07', 'node-blackout', 'GHOST-NODE-2'],
        citedEdgeIds: ['REL-05', 'REL-06', 'GHOST-EDGE-2'],
      },
    ],
    evidenceGaps: null,
    replyText: '已将第 2 节重写为聚焦 R-04 继电器与光敏电阻硬件根因。',
  }));

  const rewriteRes = await groundedSynthesizerSkill.run(
    {
      targetArtifactId: frameworkV2Id,
      prompt: '把第 2 节改得更聚焦硬件根因',
    },
    ctx,
  );

  assert.equal(rewriteRes.versionNo, 3);
  assert.equal(rewriteRes.parentArtifactId, frameworkV2Id);
  assert.deepEqual(rewriteRes.rewrittenSectionIndices, [1]);
  assert.deepEqual(rewriteRes.strippedNodeIds, ['GHOST-NODE-2']);
  assert.deepEqual(rewriteRes.strippedEdgeIds, ['GHOST-EDGE-2']);

  // CRITICAL: Untouched sections [0] and [2] MUST be preserved 100% byte-for-byte verbatim!
  assert.deepEqual(rewriteRes.artifact.sections[0], parentFramework.sections[0]);
  assert.deepEqual(rewriteRes.artifact.sections[2], parentFramework.sections[2]);
  assert.equal(
    rewriteRes.artifact.sections[1]!.heading,
    '2 · Hardware Root-Cause Hypothesis & Ticket Contradiction',
  );
  assert.deepEqual(rewriteRes.artifact.sections[1]!.citedNodeIds, [
    'node-relay-r04',
    'node-lamp-07',
    'node-blackout',
  ]);

  // Verify exportProjectBundle preserves full versioned artifact lineage
  const exported = await exportProjectBundle(dbCtx.db, CASE_04_PROJECT_ID);
  assert.ok(exported.artifacts.some((a) => a.id === rewriteRes.artifactId && a.parentArtifactId === frameworkV2Id));
});

test('10. Full Pipeline Chain Integration (SK3 -> SK4 -> SK5 -> SK6 -> SK7 -> Inline v2) & Telemetry Audit', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();

  const { project } = await createBlankProject(dbCtx.db, {
    id: 'proj-m3-full-chain',
    title: 'End-to-End Stage 02-03 Pipeline',
  });
  await seedMultimodalStage01Fixture(dbCtx.db, project.id);

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: project.id,
  };

  // Step 1: SK3 Cold-Start Lens Induction
  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      { key: 'actor', name: 'Actor', color: 'teal', description: 'Residents', examples: 'Lin' },
      { key: 'place', name: 'Place', color: 'lapis', description: 'Alleys', examples: 'East Alley' },
      { key: 'asset', name: 'Asset', color: 'amber', description: 'Grid hardware', examples: 'Lamp #07, R-04' },
      { key: 'incident', name: 'Incident', color: 'crimson', description: 'Outages', examples: 'Blackout' },
      { key: 'record', name: 'Record', color: 'plum', description: 'Logs', examples: 'WO-612' },
    ],
    sharedRelationTypes: [
      { key: 'avoids', name: 'AVOIDS', label: 'avoids', fromEntityKey: 'actor', toEntityKey: 'place', description: 'Avoids', isSymmetric: false },
      { key: 'claims', name: 'CLAIMS_FIX', label: 'claims fix', fromEntityKey: 'record', toEntityKey: 'asset', description: 'Claims fix', isSymmetric: false },
      { key: 'contradicts', name: 'CONTRADICTS', label: 'contradicts', fromEntityKey: 'incident', toEntityKey: 'record', description: 'Contradicts', isSymmetric: false },
      { key: 'causes', name: 'CAUSES', label: 'causes', fromEntityKey: 'asset', toEntityKey: 'incident', description: 'Causes', isSymmetric: false },
    ],
    lenses: [], // Exercises deterministic 3-lens complementary fallback!
    recommendedActiveLensSlug: 'integrative',
    replyText: 'Induced 3 lenses.',
  }));

  const sk3 = await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);
  assert.equal(sk3.lenses.length, 3);
  const etMap = new Map(sk3.workspace.entityTypes.map((e) => [e.name, e.id]));
  const rtMap = new Map(sk3.workspace.relationTypes.map((r) => [r.name, r.id]));

  // Step 2: SK4 Union KG Extraction
  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      { mentionTempId: 'n_lin', sliceId: `${project.id}-SLC-4`, surfaceName: 'Resident Lin', canonicalName: 'Resident Lin', aliases: [], entityTypeId: etMap.get('Actor')!, matchedExistingNodeId: null, description: 'Commuter', excerpt: 'avoid East Alley', confidence: 0.95, rationale: 'Video' },
      { mentionTempId: 'n_alley', sliceId: `${project.id}-SLC-4`, surfaceName: 'East Alley', canonicalName: 'East Alley', aliases: [], entityTypeId: etMap.get('Place')!, matchedExistingNodeId: null, description: 'Corridor', excerpt: 'East Alley', confidence: 0.95, rationale: 'Video' },
      { mentionTempId: 'n_lamp7', sliceId: `${project.id}-SLC-1`, surfaceName: 'Lamp #07', canonicalName: 'Lamp #07', aliases: ['Pole #07'], entityTypeId: etMap.get('Asset')!, matchedExistingNodeId: null, description: 'Lamp', excerpt: 'Lamp #07', confidence: 0.95, rationale: 'PDF' },
      { mentionTempId: 'n_r04', sliceId: `${project.id}-SLC-2`, surfaceName: 'Relay R-04', canonicalName: 'Relay R-04', aliases: [], entityTypeId: etMap.get('Asset')!, matchedExistingNodeId: null, description: 'Relay', excerpt: 'Relay R-04', confidence: 0.93, rationale: 'Audio' },
      { mentionTempId: 'n_outage', sliceId: `${project.id}-SLC-3`, surfaceName: 'Alley Blackout', canonicalName: 'Alley Blackout', aliases: [], entityTypeId: etMap.get('Incident')!, matchedExistingNodeId: null, description: 'Blackout', excerpt: '7号路灯 unlit', confidence: 0.94, rationale: 'Image' },
      { mentionTempId: 'n_wo', sliceId: `${project.id}-SLC-1`, surfaceName: 'WO-612', canonicalName: 'WO-612', aliases: [], entityTypeId: etMap.get('Record')!, matchedExistingNodeId: null, description: 'Work order', excerpt: 'WO-612 closed', confidence: 0.96, rationale: 'PDF' },
    ],
    observedTriples: [
      { fromRef: 'n_lin', toRef: 'n_alley', relationTypeId: rtMap.get('AVOIDS')!, sliceIds: [`${project.id}-SLC-4`], evidenceNote: 'Lin avoids alley', confidence: 0.94 },
      { fromRef: 'n_wo', toRef: 'n_lamp7', relationTypeId: rtMap.get('CLAIMS_FIX')!, sliceIds: [`${project.id}-SLC-1`], evidenceNote: 'WO-612 claims fix', confidence: 0.95 },
    ],
  }));

  const sk4 = await kgExtractorResolverSkill.run(
    {
      mode: 'full',
      entityTypeIds: sk3.targetEntityTypeIds,
      relationTypeIds: sk3.targetRelationTypeIds,
    },
    ctx,
  );
  assert.equal(sk4.canonicalNodesCreated, 6);

  const nodeByName = new Map(sk4.workspace.canonicalNodes!.map((n) => [n.canonicalName, n.id]));

  // Step 3: SK5 Epistemic Audit
  router.onSchema('epistemic_audit', () => ({
    inferredTriples: [
      {
        edgeNature: 'tension',
        fromNodeId: nodeByName.get('Alley Blackout')!,
        toNodeId: nodeByName.get('WO-612')!,
        relationTypeId: rtMap.get('CONTRADICTS')!,
        sliceIds: [`${project.id}-SLC-1`, `${project.id}-SLC-3`],
        evidenceNote: 'Night blackout contradicts daytime closure.',
        judgmentReason: 'Cross-source conflict.',
        confidence: 0.9,
      },
      {
        edgeNature: 'hypothesis',
        fromNodeId: nodeByName.get('Relay R-04')!,
        toNodeId: nodeByName.get('Alley Blackout')!,
        relationTypeId: rtMap.get('CAUSES')!,
        sliceIds: [`${project.id}-SLC-2`, `${project.id}-SLC-3`],
        evidenceNote: 'Relay R-04 dropout causes blackout.',
        judgmentReason: 'Acoustic mechanism hypothesis.',
        confidence: 0.8,
      },
    ],
    isolatedClaimNodeIds: [nodeByName.get('Resident Lin')!],
    brokenChainNotes: ['Uninspected relay contactor'],
    evidenceGaps: [],
    replyText: 'Inferred 1 tension and 1 hypothesis.',
  }));

  const sk5 = await epistemicAuditorSkill.run({}, ctx);
  assert.equal(sk5.tensionCount, 1);
  assert.equal(sk5.hypothesisCount, 1);
  assert.ok(sk5.evidenceGaps.length >= 1);

  // Step 4: SK6 Natural-Language Governance (promote causal hypothesis to observed)
  const hypEdge = sk5.workspace.relations.find((r) => r.edgeNature === 'hypothesis')!;
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'set_edge_nature',
        targetNodeRef: null,
        targetEdgeRef: hypEdge.id,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: 'observed',
        evidenceNote: 'Confirmed by night bench continuity check',
        judgmentReason: null,
        sliceIds: null,
        reason: 'Researcher confirmed R-04 root cause',
      },
    ],
    replyText: 'Promoted Relay R-04 causal link to observed.',
  }));

  const sk6 = await graphCuratorSkill.run(
    { prompt: 'Confirm the Relay R-04 causal hypothesis as an observed fact' },
    ctx,
  );
  assert.equal(sk6.status, 'applied');

  // Step 5: SK7 Grounded Deliverable Synthesis (v1) + English Section Rewrite (v2)
  const activeEdges = deriveKnowledgeGraph(sk6.workspace, true).edges;
  router.onSchema('deliverable_synthesis', () => ({
    title: 'East Alley Integrated Brief',
    sections: [
      {
        heading: 'Part A · Confirmed Corridor Dynamics',
        takeaway: 'Confirmed relay fault and commuter avoidance.',
        body: 'Observed facts confirm Relay R-04 causes the Alley Blackout and Resident Lin avoids East Alley.',
        citedNodeIds: [nodeByName.get('Relay R-04')!, nodeByName.get('Resident Lin')!],
        citedEdgeIds: activeEdges.filter((e) => e.edgeNature === 'observed').map((e) => e.id),
      },
      {
        heading: 'Part B · Institutional Record Tension',
        takeaway: 'WO-612 daytime closure contradicts field reality.',
        body: 'An unresolved tension contradicts WO-612 closure at night.',
        citedNodeIds: [nodeByName.get('WO-612')!, nodeByName.get('Alley Blackout')!],
        citedEdgeIds: activeEdges.filter((e) => e.edgeNature === 'tension').map((e) => e.id),
      },
    ],
    evidenceGaps: [],
    replyText: 'Drafted v1 brief.',
  }));

  const sk7v1 = await groundedSynthesizerSkill.run({ artifactKind: 'framework' }, ctx);
  assert.equal(sk7v1.versionNo, 1);

  router.onSchema('artifact_section_rewrite', () => ({
    updatedTitle: null,
    rewrittenSections: [
      {
        sectionIndex: 1,
        heading: 'Part B · Municipal Signoff Accountability Tension',
        takeaway: 'Daytime-only closure protocol created false repair status.',
        body: 'This cross-source tension highlights how WO-612 daytime closure contradicts actual nighttime illumination.',
        citedNodeIds: [nodeByName.get('WO-612')!],
        citedEdgeIds: activeEdges.filter((e) => e.edgeNature === 'tension').map((e) => e.id),
      },
    ],
    evidenceGaps: null,
    replyText: 'Rewrote Part B.',
  }));

  const sk7v2 = await groundedSynthesizerSkill.run(
    { prompt: 'Rewrite Part B to emphasize municipal signoff accountability' },
    ctx,
  );
  assert.equal(sk7v2.versionNo, 2);
  assert.equal(sk7v2.parentArtifactId, sk7v1.artifactId);
  assert.deepEqual(sk7v2.artifact.sections[0], sk7v1.artifact.sections[0]);

  // Verify succeeded telemetry rows across all 5 skills in agent_skill_runs
  const telemetry = await dbCtx.db
    .select()
    .from(schema.agentSkillRuns)
    .where(eq(schema.agentSkillRuns.projectId, project.id));

  assert.equal(telemetry.length, 6);
  assert.ok(telemetry.every((r) => r.status === 'succeeded'));
  const recordedSkills = new Set(telemetry.map((r) => r.skillName));
  assert.deepEqual(
    [...recordedSkills].sort(),
    [
      'epistemic-auditor',
      'graph-curator',
      'grounded-synthesizer',
      'kg-extractor-resolver',
      'ontology-architect',
    ],
  );
});

test('11. Round 2 Regression (Fixes 1 & 2): F12 Re-Induction Preserves Existing Triples, Mentions & User Custom Types Without ON DELETE CASCADE Data Loss', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  // Add an 'agent'-origin entity type with 0 canonical_nodes + a 'user'-origin custom relation referencing it
  const now = new Date();
  await dbCtx.db.insert(schema.ontologyEntityTypes).values({
    id: 'et-agent-zero-nodes',
    projectId: CASE_04_PROJECT_ID,
    name: 'WeatherCondition',
    color: 'forest',
    description: 'Agent-origin entity type with 0 canonical nodes',
    examples: 'Dusk fog',
    origin: 'agent',
    sortOrder: 10,
    createdAt: now,
    updatedAt: now,
  });
  await dbCtx.db.insert(schema.ontologyRelationTypes).values({
    id: 'rt-user-custom-weather',
    projectId: CASE_04_PROJECT_ID,
    name: 'IMPAIRS_VISIBILITY_AT',
    label: 'impairs visibility at',
    fromTypeId: 'et-agent-zero-nodes',
    toTypeId: 'ET-PLACE',
    description: 'User custom relation referencing 0-node agent entity type',
    isSymmetric: false,
    origin: 'user',
    sortOrder: 10,
    createdAt: now,
    updatedAt: now,
  });

  // Also add a user-curated edge on an 'agent' relation type (RT-LOCATED)
  const addEdgeRes = await graphCuratorSkill.run(
    {
      explicitOperation: {
        operationKind: 'add_edge',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-east-alley',
        relationTypeId: 'RT-LOCATED',
        edgeNature: 'observed',
        sliceIds: ['SLC-06'],
      },
    },
    ctx,
  );
  assert.equal(addEdgeRes.status, 'applied');

  const triplesBefore = await dbCtx.db
    .select()
    .from(schema.relationTriples)
    .where(eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID));
  const tripleSlicesBefore = await dbCtx.db
    .select()
    .from(schema.tripleSlices)
    .where(eq(schema.tripleSlices.projectId, CASE_04_PROJECT_ID));
  const mentionsBefore = await dbCtx.db
    .select()
    .from(schema.entityMentions)
    .where(eq(schema.entityMentions.projectId, CASE_04_PROJECT_ID));

  // Re-induce lenses where LLM proposes brand-new names (completely omitting old RT-AVOIDS, WeatherCondition, etc.)
  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      { key: 'commuter', name: 'CommuterAgent', color: 'teal', description: 'Commuter', examples: 'Lin' },
      { key: 'corridor', name: 'UrbanCorridor', color: 'lapis', description: 'Corridor', examples: 'Alley' },
    ],
    sharedRelationTypes: [
      {
        key: 'bypasses',
        name: 'BYPASSES_CORRIDOR',
        label: 'bypasses corridor',
        fromEntityKey: 'commuter',
        toEntityKey: 'corridor',
        description: 'Commuter bypasses corridor',
        isSymmetric: false,
      },
    ],
    lenses: [],
    recommendedActiveLensSlug: 'integrative',
    replyText: 'Re-induced lenses with fresh conceptual vocabulary.',
  }));

  await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);

  const triplesAfter = await dbCtx.db
    .select()
    .from(schema.relationTriples)
    .where(eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID));
  const tripleSlicesAfter = await dbCtx.db
    .select()
    .from(schema.tripleSlices)
    .where(eq(schema.tripleSlices.projectId, CASE_04_PROJECT_ID));
  const mentionsAfter = await dbCtx.db
    .select()
    .from(schema.entityMentions)
    .where(eq(schema.entityMentions.projectId, CASE_04_PROJECT_ID));
  const relTypesAfter = await dbCtx.db
    .select()
    .from(schema.ontologyRelationTypes)
    .where(eq(schema.ontologyRelationTypes.projectId, CASE_04_PROJECT_ID));
  const entTypesAfter = await dbCtx.db
    .select()
    .from(schema.ontologyEntityTypes)
    .where(eq(schema.ontologyEntityTypes.projectId, CASE_04_PROJECT_ID));

  assert.equal(triplesAfter.length, triplesBefore.length, 'Zero relation_triples lost via ON DELETE CASCADE');
  assert.equal(tripleSlicesAfter.length, tripleSlicesBefore.length, 'Zero triple_slices lost via ON DELETE CASCADE');
  assert.equal(mentionsAfter.length, mentionsBefore.length, 'Zero entity_mentions lost via ON DELETE CASCADE');
  assert.ok(
    relTypesAfter.some((rt) => rt.id === 'rt-user-custom-weather'),
    'User-origin custom relation type referencing 0-node agent entity type preserved',
  );
  assert.ok(
    entTypesAfter.some((et) => et.id === 'et-agent-zero-nodes'),
    'Agent entity type referenced by surviving user relation type preserved',
  );
});

test('12. Round 2 Regression (Fix 3): F13 5x6 Lattice Packing (N=1..30), Multi-Wave Incremental (5->12->20->28->30), Off-Grid Pin Scan & Ultra-Dense N>30', () => {
  const assertZeroCardOverlaps = (
    positions: ReturnType<typeof computeLayeredGraphLayout>,
    label: string,
  ) => {
    for (const p of positions) {
      assert.ok(p.layoutX >= 90 && p.layoutX <= 850, `${label}: x=${p.layoutX} in [90,850]`);
      assert.ok(p.layoutY >= 70 && p.layoutY <= 430, `${label}: y=${p.layoutY} in [70,430]`);
    }
    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        const a = positions[i]!;
        const b = positions[j]!;
        const dx = Math.abs(a.layoutX - b.layoutX);
        const dy = Math.abs(a.layoutY - b.layoutY);
        assert.equal(
          dx < 186 && dy < 62,
          false,
          `${label}: 186x62 overlap between ${a.id}(${a.layoutX},${a.layoutY}) and ${b.id}(${b.layoutX},${b.layoutY}) dx=${dx}, dy=${dy}`,
        );
      }
    }
  };

  // 12a. Full sweep N = 1..30 across 4 distinct topologies
  const topologies = ['dag', 'cycle', 'disconnected_skew_left', 'disconnected_mixed'] as const;
  for (const topo of topologies) {
    for (let n = 1; n <= 30; n++) {
      const nodes = Array.from({ length: n }, (_, idx) => ({
        id: `N-${String(idx + 1).padStart(3, '0')}`,
        canonicalName: `Entity ${idx + 1}`,
        primaryTypeId:
          topo === 'disconnected_skew_left'
            ? 'ET-ACTOR'
            : idx % 3 === 0
            ? 'ET-ACTOR'
            : idx % 3 === 1
            ? 'ET-ASSET'
            : 'ET-RECORD',
      }));
      const edges =
        topo === 'dag'
          ? nodes.slice(0, -1).map((nd, idx) => ({
              fromNodeId: nd.id,
              toNodeId: nodes[idx + 1]!.id,
              relationTypeId: 'RT-1',
            }))
          : topo === 'cycle' && n >= 2
          ? nodes.map((nd, idx) => ({
              fromNodeId: nd.id,
              toNodeId: nodes[(idx + 1) % n]!.id,
              relationTypeId: 'RT-1',
            }))
          : [];
      const pos = computeLayeredGraphLayout(nodes, edges);
      assertZeroCardOverlaps(pos, `Batch N=${n} topo=${topo}`);
    }
  }

  // 12b. Multi-wave incremental placement: 5 -> 12 -> 20 -> 28 -> 30 with 100% coordinate preservation & 0 overlaps!
  const waveCounts = [5, 12, 20, 28, 30];
  const pinnedCoords = new Map<string, { x: number; y: number }>();
  for (const total of waveCounts) {
    const waveNodes = Array.from({ length: total }, (_, idx) => {
      const id = `W-NODE-${String(idx + 1).padStart(2, '0')}`;
      const prev = pinnedCoords.get(id);
      return {
        id,
        canonicalName: `Wave Node ${idx + 1}`,
        primaryTypeId: idx % 4 === 0 ? 'ET-ACTOR' : idx % 4 === 1 ? 'ET-PLACE' : idx % 4 === 2 ? 'ET-ASSET' : 'ET-RECORD',
        existingLayoutX: prev ? prev.x : null,
        existingLayoutY: prev ? prev.y : null,
      };
    });
    const waveEdges = waveNodes.slice(0, -1).map((nd, idx) => ({
      fromNodeId: nd.id,
      toNodeId: waveNodes[idx + 1]!.id,
    }));
    const out = computeLayeredGraphLayout(waveNodes, waveEdges);
    for (const [id, pt] of pinnedCoords.entries()) {
      const found = out.find((p) => p.id === id)!;
      assert.equal(found.layoutX, pt.x, `Wave ${total}: preserved layoutX for ${id}`);
      assert.equal(found.layoutY, pt.y, `Wave ${total}: preserved layoutY for ${id}`);
      assert.equal(found.preserved, true);
    }
    assertZeroCardOverlaps(out, `Incremental Wave total=${total}`);
    for (const p of out) {
      pinnedCoords.set(p.id, { x: p.layoutX, y: p.layoutY });
    }
  }

  // 12c. Custom off-grid pinned nodes (Case #04 x = 150, 445, 765) + 12 incremental nodes -> 0 186x62 overlaps!
  const customPinInputs = [
    { id: 'P-1', canonicalName: 'Lin', primaryTypeId: 'ET-ACTOR', existingLayoutX: 150, existingLayoutY: 145 },
    { id: 'P-2', canonicalName: 'Chen', primaryTypeId: 'ET-ACTOR', existingLayoutX: 150, existingLayoutY: 345 },
    { id: 'P-3', canonicalName: 'Alley', primaryTypeId: 'ET-PLACE', existingLayoutX: 445, existingLayoutY: 120 },
    { id: 'P-4', canonicalName: 'Lamp', primaryTypeId: 'ET-ASSET', existingLayoutX: 445, existingLayoutY: 250 },
    { id: 'P-5', canonicalName: 'Relay', primaryTypeId: 'ET-ASSET', existingLayoutX: 445, existingLayoutY: 385 },
    { id: 'P-6', canonicalName: 'WO', primaryTypeId: 'ET-RECORD', existingLayoutX: 765, existingLayoutY: 145 },
    { id: 'P-7', canonicalName: 'Blackout', primaryTypeId: 'ET-INCIDENT', existingLayoutX: 765, existingLayoutY: 345 },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `INC-${i + 1}`,
      canonicalName: `Incremental ${i + 1}`,
      primaryTypeId: i % 2 === 0 ? 'ET-ASSET' : 'ET-RECORD',
      existingLayoutX: null,
      existingLayoutY: null,
    })),
  ];
  const customPinOut = computeLayeredGraphLayout(customPinInputs, []);
  assertZeroCardOverlaps(customPinOut, 'Case04 Custom Off-Grid Pins + 12 Incremental Nodes');

  // 12d. Ultra-dense N = 36 fallback maximizes normalized rectangular clearance deterministically
  const denseNodes = Array.from({ length: 36 }, (_, i) => ({
    id: `D-${String(i + 1).padStart(2, '0')}`,
    canonicalName: `Dense ${i + 1}`,
    primaryTypeId: 'ET-ASSET',
  }));
  const denseOut = computeLayeredGraphLayout(denseNodes, []);
  assert.equal(denseOut.length, 36);
  for (let i = 0; i < denseOut.length; i++) {
    assert.ok(denseOut[i]!.layoutX >= 90 && denseOut[i]!.layoutX <= 850);
    assert.ok(denseOut[i]!.layoutY >= 70 && denseOut[i]!.layoutY <= 430);
    for (let j = i + 1; j < denseOut.length; j++) {
      const rectClear = Math.max(
        Math.abs(denseOut[i]!.layoutX - denseOut[j]!.layoutX) / 186,
        Math.abs(denseOut[i]!.layoutY - denseOut[j]!.layoutY) / 62,
      );
      assert.ok(rectClear >= 0.45, `Ultra-dense pair (${i},${j}) rectangular clearance ${rectClear} >= 0.45`);
    }
  }
});

test('13. Round 2 Regression (Fixes 4 & 5): F13 Combined NUM+CODE Veto, Hardware Sub-Category Guard at 1.0 Cosine, Retype Isolation & delete_node Alias/ID Suppression', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  // Unit assertions on combined NUM+CODE & hardware sub-category veto
  assert.equal(
    hasDisjointIdentifierConflict(
      extractAssetIdentifiers(['Lamp #07']),
      extractAssetIdentifiers(['Cabinet R-04']),
    ),
    true,
    'Lamp #07 {NUM:7} must conflict with Cabinet R-04 {CODE:R-04}',
  );
  assert.equal(
    hasDisjointIdentifierConflict(
      extractAssetIdentifiers(['Lamp #07']),
      extractAssetIdentifiers(['Relay Cabinet #07']),
    ),
    true,
    'Lamp #07 (luminaire) must conflict with Relay Cabinet #07 (relay_cabinet)',
  );
  assert.equal(
    hasDisjointIdentifierConflict(
      extractAssetIdentifiers(['Lamp #07']),
      extractAssetIdentifiers(['7号配电箱']),
    ),
    true,
    'Lamp #07 (luminaire) must conflict with 7号配电箱 (box)',
  );
  assert.equal(
    hasDisjointIdentifierConflict(
      extractAssetIdentifiers(['Lamp #01']),
      extractAssetIdentifiers(['Box #1']),
    ),
    true,
    'Lamp #01 (luminaire) must conflict with Box #1 (box)',
  );

  // Integration test under hostile 1.0 cosine embeddings ([1, 0, ..., 0])
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const unitVec768 = [1, ...Array.from({ length: 767 }, () => 0)];
  router.embedTexts = async (texts: string[]) => ({
    vectors: texts.map(() => [...unitVec768]),
    modelId: 'identical-1.0-cosine-mock',
  });

  const { project } = await createBlankProject(dbCtx.db, {
    id: 'proj-r2-f13-veto',
    title: 'Hardware Sub-Category & Delete Suppression Study',
  });
  await seedMultimodalStage01Fixture(dbCtx.db, project.id);

  const now = new Date();
  await dbCtx.db.insert(schema.ontologyEntityTypes).values([
    { id: 'et-grid-asset', projectId: project.id, name: 'GridAsset', color: 'amber', description: 'Assets', examples: '', origin: 'agent', sortOrder: 0, createdAt: now, updatedAt: now },
    { id: 'et-work-record', projectId: project.id, name: 'WorkRecord', color: 'plum', description: 'Records', examples: '', origin: 'agent', sortOrder: 1, createdAt: now, updatedAt: now },
    { id: 'et-incident', projectId: project.id, name: 'Incident', color: 'crimson', description: 'Incidents', examples: '', origin: 'agent', sortOrder: 2, createdAt: now, updatedAt: now },
  ]);

  // Seed a pre-existing Incident node ("Incident #07") retyped by user override to WorkRecord ("Ticket #07")
  // to verify Tier 2/3 does NOT wildcard-match it with GridAsset ("Lamp #07")!
  await dbCtx.db.insert(schema.canonicalNodes).values({
    id: 'node-retyped-ticket-07',
    projectId: project.id,
    canonicalName: 'Ticket #07',
    aliases: [],
    primaryTypeId: 'et-incident',
    description: 'Originally incident, retyped to record',
    layoutX: 470,
    layoutY: 70,
    mergedIntoId: null,
    embedding: [...unitVec768],
    embeddingSpaceId: 'identical-1.0-cosine-mock',
    createdAt: now,
    updatedAt: now,
  });
  await recordUserGraphOverride(dbCtx.db, {
    projectId: project.id,
    overrideKind: 'retype_node',
    targetNodeId: 'node-retyped-ticket-07',
    payload: { newEntityTypeId: 'et-work-record' },
    reason: 'Retype Ticket #07 to WorkRecord',
  });

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: project.id,
  };

  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      { mentionTempId: 'm1', sliceId: `${project.id}-SLC-1`, surfaceName: 'Lamp #07', canonicalName: 'Lamp #07', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Lamp 7', excerpt: 'Lamp #07', confidence: 0.95, rationale: 'PDF' },
      { mentionTempId: 'm2', sliceId: `${project.id}-SLC-2`, surfaceName: 'Pole #07', canonicalName: 'Pole #07', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Pole 7', excerpt: 'Pole #07', confidence: 0.95, rationale: 'Audio' },
      { mentionTempId: 'm3', sliceId: `${project.id}-SLC-3`, surfaceName: '7号路灯', canonicalName: '7号路灯', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Lamp 7 CN', excerpt: '7号路灯', confidence: 0.95, rationale: 'Image' },
      { mentionTempId: 'm4', sliceId: `${project.id}-SLC-3`, surfaceName: 'Lamp #08', canonicalName: 'Lamp #08', aliases: ['8号路灯'], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Lamp 8', excerpt: 'Lamp #08', confidence: 0.95, rationale: 'Image' },
      { mentionTempId: 'm5', sliceId: `${project.id}-SLC-2`, surfaceName: 'Cabinet R-04', canonicalName: 'Cabinet R-04', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Cabinet R-04', excerpt: 'Relay R-04', confidence: 0.95, rationale: 'Audio' },
      { mentionTempId: 'm6', sliceId: `${project.id}-SLC-2`, surfaceName: 'Relay Cabinet R-04', canonicalName: 'Relay Cabinet R-04', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Relay R-04', excerpt: 'Relay R-04', confidence: 0.95, rationale: 'Audio' },
      { mentionTempId: 'm7', sliceId: `${project.id}-SLC-2`, surfaceName: 'Relay Cabinet #07', canonicalName: 'Relay Cabinet #07', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Cabinet #07', excerpt: 'Cabinet #07', confidence: 0.95, rationale: 'Audio' },
      { mentionTempId: 'm8', sliceId: `${project.id}-SLC-2`, surfaceName: '7号配电箱', canonicalName: '7号配电箱', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Box #07', excerpt: '7号配电箱', confidence: 0.95, rationale: 'Audio' },
      { mentionTempId: 'm9', sliceId: `${project.id}-SLC-1`, surfaceName: 'Sensor #07', canonicalName: 'Sensor #07', aliases: [], entityTypeId: 'et-grid-asset', matchedExistingNodeId: null, description: 'Sensor #07', excerpt: 'Sensor #07', confidence: 0.95, rationale: 'PDF' },
      { mentionTempId: 'm10', sliceId: `${project.id}-SLC-1`, surfaceName: '#WO-612', canonicalName: '#WO-612', aliases: [], entityTypeId: 'et-work-record', matchedExistingNodeId: null, description: 'WO 612', excerpt: '#WO-612', confidence: 0.95, rationale: 'PDF' },
      { mentionTempId: 'm11', sliceId: `${project.id}-SLC-1`, surfaceName: 'Work Order WO-612', canonicalName: 'Work Order WO-612', aliases: [], entityTypeId: 'et-work-record', matchedExistingNodeId: null, description: 'WO 612 full', excerpt: 'WO-612', confidence: 0.95, rationale: 'PDF' },
      { mentionTempId: 'm12', sliceId: `${project.id}-SLC-1`, surfaceName: 'Work Order WO-613', canonicalName: 'Work Order WO-613', aliases: [], entityTypeId: 'et-work-record', matchedExistingNodeId: null, description: 'WO 613', excerpt: 'WO-613', confidence: 0.95, rationale: 'PDF' },
    ],
    observedTriples: [],
  }));

  const pass1 = await kgExtractorResolverSkill.run({ mode: 'full' }, ctx);
  // Expected created nodes: Lamp #07 (merged m1,m2,m3), Lamp #08 (m4), Cabinet R-04 (merged m5,m6),
  // Relay Cabinet #07 (m7), 7号配电箱 (m8), Sensor #07 (m9), #WO-612 (merged m10,m11), Work Order WO-613 (m12) = 8 new + 1 pre-seeded Ticket #07 = 9!
  assert.equal(pass1.canonicalNodesCreated, 8);
  assert.equal(pass1.workspace.canonicalNodes!.length, 9);

  const lamp7 = pass1.workspace.canonicalNodes!.find((n) => n.canonicalName === 'Lamp #07')!;
  assert.ok(lamp7);
  assert.equal(
    lamp7.aliases?.some((a) => /R-04|Cabinet|配电箱|Sensor/i.test(a)),
    false,
    'Lamp #07 must NEVER absorb Cabinet R-04, Relay Cabinet #07, 7号配电箱, or Sensor #07 under 1.0 cosine',
  );

  // Now delete Lamp #07 via delete_node override and run hostile re-extraction using alias "Pole #07", identifier "7号灯杆", AND matchedExistingNodeId!
  await recordUserGraphOverride(dbCtx.db, {
    projectId: project.id,
    overrideKind: 'delete_node',
    targetNodeId: lamp7.id,
    reason: 'Delete Lamp #07 to test alias/identifier non-resurrection',
  });

  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      {
        mentionTempId: 'm_res_alias',
        sliceId: `${project.id}-SLC-2`,
        surfaceName: 'Pole #07',
        canonicalName: 'Pole #07',
        aliases: [],
        entityTypeId: 'et-grid-asset',
        matchedExistingNodeId: null,
        description: 'Attempt alias resurrection',
        excerpt: 'Pole #07',
        confidence: 0.95,
        rationale: 'Hostile alias resurrection',
      },
      {
        mentionTempId: 'm_res_cjk_id',
        sliceId: `${project.id}-SLC-3`,
        surfaceName: '7号灯杆',
        canonicalName: '7号灯杆',
        aliases: [],
        entityTypeId: 'et-grid-asset',
        matchedExistingNodeId: null,
        description: 'Attempt luminaire #07 identifier resurrection',
        excerpt: '7号路灯',
        confidence: 0.95,
        rationale: 'Hostile luminaire #07 resurrection',
      },
      {
        mentionTempId: 'm_res_matched_id',
        sliceId: `${project.id}-SLC-1`,
        surfaceName: 'Streetlight Seven',
        canonicalName: 'Streetlight Seven',
        aliases: [],
        entityTypeId: 'et-grid-asset',
        matchedExistingNodeId: lamp7.id,
        description: 'Attempt matchedExistingNodeId resurrection',
        excerpt: 'Lamp #07',
        confidence: 0.95,
        rationale: 'Hostile matched ID resurrection',
      },
    ],
    observedTriples: [],
  }));

  const pass2 = await kgExtractorResolverSkill.run({ mode: 'full' }, ctx);
  assert.equal(pass2.canonicalNodesCreated, 0, 'Deleted node MUST NOT be resurrected via alias, asset ID, or matchedExistingNodeId');
  assert.equal(pass2.upsertedNodeIds.length, 0);
  assert.equal(
    pass2.workspace.canonicalNodes!.some((n) =>
      /Pole #07|7号路灯|7号灯杆|Streetlight Seven|Lamp #07/i.test(n.canonicalName),
    ),
    false,
  );
  assert.equal(
    pass2.workspace.canonicalNodes!.some((n) => n.canonicalName === '7号配电箱'),
    true,
    'Distinct hardware class 7号配电箱 remains intact while Lamp #07 stays deleted',
  );
});

test('14. Round 2 Regression (Fixes 7, 8 & 9): F15 Single Merge Dedup, Transitive D->A->C exportProjectBundle Losslessness, Reverse Batch Merge & Bilingual Deictic Disambiguation', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  const now = new Date();
  await dbCtx.db.insert(schema.canonicalNodes).values([
    {
      id: 'node-abs-a',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷旧名A',
      aliases: [],
      primaryTypeId: 'ET-PLACE',
      description: 'Intermediate absorbed node A',
      layoutX: 280,
      layoutY: 142,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷旧名A'),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'node-abs-d',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷旧名D',
      aliases: [],
      primaryTypeId: 'ET-PLACE',
      description: 'Transitive absorbed node D',
      layoutX: 280,
      layoutY: 214,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷旧名D'),
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await dbCtx.db.insert(schema.relationTriples).values([
    {
      id: 'REL-PAR-D',
      projectId: CASE_04_PROJECT_ID,
      relationTypeId: 'RT-AVOIDS',
      fromNodeId: 'node-lin',
      toNodeId: 'node-abs-d',
      edgeNature: 'observed',
      status: 'verified',
      trustTier: 'routine',
      evidenceNote: 'Lin avoids D (backed by SLC-07)',
      confidence: 0.88,
      sourceIds: ['SRC-04'],
      active: true,
      origin: 'agent',
      isStagedPreset: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'REL-LOOP-DC',
      projectId: CASE_04_PROJECT_ID,
      relationTypeId: 'RT-LOCATED',
      fromNodeId: 'node-abs-d',
      toNodeId: 'node-east-alley',
      edgeNature: 'observed',
      status: 'verified',
      trustTier: 'routine',
      evidenceNote: 'Transitive self-loop D -> C',
      confidence: 0.84,
      sourceIds: ['SRC-04'],
      active: true,
      origin: 'agent',
      isStagedPreset: false,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await dbCtx.db.insert(schema.tripleSlices).values({
    id: 'TS-REL-PAR-D-SLC-07',
    projectId: CASE_04_PROJECT_ID,
    tripleId: 'REL-PAR-D',
    sliceId: 'SLC-07',
    sourceId: 'SRC-04',
    sortOrder: 0,
  });

  // 14a (Fix 7): Single explicitOperation merge_node MUST emit exactly 1 override (NOT 2)!
  const mergeARes = await graphCuratorSkill.run(
    {
      explicitOperation: {
        operationKind: 'merge_node',
        targetNodeId: 'node-abs-a',
        mergedIntoNodeId: 'node-east-alley',
      },
    },
    ctx,
  );
  assert.equal(mergeARes.status, 'applied');
  assert.equal(mergeARes.appliedOverrides.length, 1, 'Single explicitOperation merge_node must emit 1 override');

  // 14b (Fix 7 & Fix 8): Dual-field strict LLM merge_node (targetNodeRef + absorbedNodeRefs) merging D into already-absorbed A!
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'merge_node',
        targetNodeRef: 'node-abs-d',
        absorbedNodeRefs: ['node-abs-d'],
        survivorNodeRef: 'node-abs-a',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Merge D into already-absorbed A',
      },
    ],
    replyText: 'Merged D transitively into East Alley Junction.',
  }));

  const mergeDRes = await graphCuratorSkill.run({ prompt: 'Merge node-abs-d into node-abs-a' }, ctx);
  assert.equal(mergeDRes.status, 'applied');
  assert.equal(mergeDRes.appliedOverrides.length, 1, 'Dual-field LLM merge_node must emit 1 override');
  assert.equal(mergeDRes.appliedOverrides[0]!.mergedIntoNodeId, 'node-east-alley');

  const loopRow = await dbCtx.db
    .select()
    .from(schema.relationTriples)
    .where(eq(schema.relationTriples.id, 'REL-LOOP-DC'));
  assert.equal(loopRow[0]!.active, false, 'Transitive self-loop REL-LOOP-DC deactivated in SQL');

  const bundle = await exportProjectBundle(dbCtx.db, CASE_04_PROJECT_ID);
  const exportedAvoidsSliceIds = bundle.knowledgeGraph.tripleSlices
    .filter((ts) => ts.tripleId === 'REL-01')
    .map((ts) => ts.sliceId);
  assert.ok(
    exportedAvoidsSliceIds.includes('SLC-07'),
    `exportProjectBundle.knowledgeGraph.tripleSlices must preserve SLC-07 (got ${JSON.stringify(exportedAvoidsSliceIds)})`,
  );

  // 14c (Fix 9): Bilingual natural deictic phrases ("当前选中的这条虚线", "the selected node") with selectedGraphItemId
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'delete_edge',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: '当前选中的这条虚线',
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Delete selected dashed edge REL-05',
      },
    ],
    replyText: '已删除当前选中的虚线关系。',
  }));

  const deicticEdgeRes = await graphCuratorSkill.run(
    { prompt: '把当前选中的这条虚线删掉', selectedGraphItemId: 'REL-05' },
    ctx,
  );
  assert.equal(deicticEdgeRes.status, 'applied');
  assert.equal(deicticEdgeRes.workspace.relations.some((r) => r.id === 'REL-05'), false);

  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'rename_node',
        targetNodeRef: 'the selected node',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: 'Lamp #07 Selected Rename',
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Rename selected node',
      },
    ],
    replyText: 'Renamed selected node.',
  }));

  const deicticNodeRes = await graphCuratorSkill.run(
    { prompt: 'Rename the selected node to Lamp #07 Selected Rename', selectedGraphItemId: 'node-lamp-07' },
    ctx,
  );
  assert.equal(deicticNodeRes.status, 'applied');
  assert.equal(
    deicticNodeRes.workspace.canonicalNodes!.find((n) => n.id === 'node-lamp-07')!.canonicalName,
    'Lamp #07 Selected Rename',
  );

  // 14d (Fix 8 & Fix 9): Reverse-order batch merge (dup-r1 -> east-alley, then dup-r2 -> dup-r1) + selectedGraphItemId ambiguity disambiguation
  await dbCtx.db.insert(schema.canonicalNodes).values([
    {
      id: 'node-dup-r1',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷分支一',
      aliases: [],
      primaryTypeId: 'ET-PLACE',
      description: 'Reverse batch dup 1',
      layoutX: 280,
      layoutY: 286,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷分支一'),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'node-dup-r2',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷分支二',
      aliases: [],
      primaryTypeId: 'ET-PLACE',
      description: 'Reverse batch dup 2',
      layoutX: 280,
      layoutY: 358,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷分支二'),
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await dbCtx.db.insert(schema.entityMentions).values({
    id: 'M-REV-DUP2',
    projectId: CASE_04_PROJECT_ID,
    canonicalNodeId: 'node-dup-r2',
    canonicalName: '东巷分支二',
    entityTypeId: 'ET-PLACE',
    sourceId: 'SRC-02',
    sliceId: 'SLC-03',
    anchorId: 'S02-T1',
    segmentId: 'S02-T1',
    locator: '00:42',
    excerpt: '东巷分支二',
    confidence: 0.9,
    rationale: 'Reverse merge SQL check',
    status: 'verified',
    isStagedPreset: false,
    createdAt: now,
    updatedAt: now,
  });

  // First verify selectedGraphItemId disambiguates "东巷分支" when 'node-dup-r2' is selected
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'rename_node',
        targetNodeRef: '东巷分支',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: '东巷分支二(已选)',
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Disambiguate via selectedGraphItemId',
      },
    ],
    replyText: 'Disambiguated to selected node.',
  }));
  const disambigRes = await graphCuratorSkill.run(
    { prompt: '把东巷分支改名', selectedGraphItemId: 'node-dup-r2' },
    ctx,
  );
  assert.equal(disambigRes.status, 'applied');
  assert.equal(
    disambigRes.workspace.canonicalNodes!.find((n) => n.id === 'node-dup-r2')!.canonicalName,
    '东巷分支二(已选)',
  );

  // Now run reverse-order batch merge: Op 1 merges dup-r1 -> node-east-alley, Op 2 merges dup-r2 -> dup-r1
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'merge_node',
        targetNodeRef: 'node-dup-r1',
        absorbedNodeRefs: null,
        survivorNodeRef: 'node-east-alley',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Op 1 merge dup-r1 -> east-alley',
      },
      {
        operationKind: 'merge_node',
        targetNodeRef: 'node-dup-r2',
        absorbedNodeRefs: null,
        survivorNodeRef: 'node-dup-r1',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Op 2 merge dup-r2 -> dup-r1 (reverse batch order)',
      },
    ],
    replyText: 'Merged reverse batch cleanly.',
  }));

  const revMergeRes = await graphCuratorSkill.run({ prompt: '合并分支一和分支二到东巷交叉口' }, ctx);
  assert.equal(revMergeRes.status, 'applied');
  assert.equal(revMergeRes.appliedOverrides.length, 2);

  const mRevRows = await dbCtx.db
    .select()
    .from(schema.entityMentions)
    .where(eq(schema.entityMentions.id, 'M-REV-DUP2'));
  assert.equal(
    mRevRows[0]!.canonicalNodeId,
    'node-east-alley',
    'Reverse-batch merge rewrites SQL entity_mentions directly onto root survivor node-east-alley',
  );
});

test('15. Round 2 Regression (Fix 10): F16 Trimmed/Fallback Heading Deduplication & Kind-Specific Implicit Section Rewrite Lineage', async (t) => {
  // 15a. Citation validator trimmed & fallback heading disambiguation
  const val1 = validateAndStripCitations(
    [
      { heading: '  Findings  ', takeaway: 't1', body: 'b1', citedNodeIds: [], citedEdgeIds: [] },
      { heading: 'Findings', takeaway: 't2', body: 'b2', citedNodeIds: [], citedEdgeIds: [] },
      { heading: '', takeaway: 't3', body: 'b3', citedNodeIds: [], citedEdgeIds: [] },
      { heading: 'Section 3', takeaway: 't4', body: 'b4', citedNodeIds: [], citedEdgeIds: [] },
    ],
    { nodes: [], edges: [] },
  );
  const h1 = val1.sections.map((s) => s.heading);
  assert.equal(new Set(h1.map((h) => h.trim())).size, 4, `Expected 4 unique trimmed headings, got ${JSON.stringify(h1)}`);
  assert.deepEqual(h1, ['Findings', '2. Findings', 'Section 3', '4. Section 3']);

  const val2 = validateAndStripCitations(
    [
      { heading: 'Analysis', takeaway: 't1', body: 'b1', citedNodeIds: [], citedEdgeIds: [] },
      { heading: 'Analysis', takeaway: 't2', body: 'b2', citedNodeIds: [], citedEdgeIds: [] },
      { heading: '2. Analysis', takeaway: 't3', body: 'b3', citedNodeIds: [], citedEdgeIds: [] },
    ],
    { nodes: [], edges: [] },
  );
  const h2 = val2.sections.map((s) => s.heading);
  assert.equal(new Set(h2.map((h) => h.trim())).size, 3, `Expected 3 unique trimmed headings, got ${JSON.stringify(h2)}`);

  // 15b. Implicit section rewrite prefers matching input.artifactKind over most-recent different kind
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  const initialWs = await hydrateWorkspaceState(dbCtx.db, CASE_04_PROJECT_ID);
  const seededFrameworkV1 = initialWs.artifactHistory!.find((a) => a.id === 'ART-CASE04-V1')!;
  assert.ok(seededFrameworkV1);

  // Create a 'timeline' artifact so existingArtifactRows[0] is 'timeline' rather than 'framework'
  router.onSchema('deliverable_synthesis', () => ({
    title: 'Chronological Outage Timeline',
    sections: [
      { heading: 'T1 · 14:20 Closure', takeaway: 'Closed', body: 'WO-612 closed.', citedNodeIds: ['node-wo-612'], citedEdgeIds: ['REL-02'] },
      { heading: 'T2 · 21:15 Outage', takeaway: 'Dark', body: 'Alley dark.', citedNodeIds: ['node-blackout'], citedEdgeIds: ['REL-05'] },
    ],
    evidenceGaps: [],
    replyText: 'Created timeline v1.',
  }));
  const timelineV1 = await groundedSynthesizerSkill.run({ artifactKind: 'timeline' }, ctx);
  assert.equal(timelineV1.artifact.kind, 'timeline');
  assert.equal(timelineV1.parentArtifactId, null);

  // Now omit targetArtifactId and request section rewrite on artifactKind: 'framework', targetSectionIndex: 1
  router.onSchema('artifact_section_rewrite', () => ({
    updatedTitle: null,
    rewrittenSections: [
      {
        sectionIndex: 1,
        heading: 'Refined Framework Section 2',
        takeaway: 'Hardware & record synthesis.',
        body: 'Refined framework section citing observed Lamp #07 record.',
        citedNodeIds: ['node-lamp-07', 'node-wo-612'],
        citedEdgeIds: ['REL-02'],
      },
    ],
    evidenceGaps: null,
    replyText: 'Rewrote section 2 of framework.',
  }));

  const implicitFrameworkRewrite = await groundedSynthesizerSkill.run(
    {
      artifactKind: 'framework',
      targetSectionIndex: 1,
      prompt: 'Focus section 2 on hardware accountability',
    },
    ctx,
  );

  assert.equal(implicitFrameworkRewrite.artifact.kind, 'framework');
  assert.equal(implicitFrameworkRewrite.versionNo, 2);
  assert.equal(
    implicitFrameworkRewrite.parentArtifactId,
    'ART-CASE04-V1',
    'Must select ART-CASE04-V1 (framework) instead of timelineV1',
  );
  assert.deepEqual(
    implicitFrameworkRewrite.artifact.sections[0],
    seededFrameworkV1.sections[0],
    'Untouched section 0 must come from ART-CASE04-V1, NOT timelineV1',
  );
});

test('16. Round 3 Regression (Fix 1): F12 Re-Induction Mints Distinct -2 Relation IDs Without Overwriting Preserved User or Triple-Backed Rows', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const { project } = await createBlankProject(dbCtx.db, {
    id: 'proj-r3-fix1-reinduce',
    title: 'Re-Induction PK Collision Guard Study',
  });
  await seedMultimodalStage01Fixture(dbCtx.db, project.id);

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: project.id,
  };

  // Initial induction creating Asset, Incident, Record, Place + CAUSES & CONTRADICTS
  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      { key: 'place', name: 'Place', color: 'lapis', description: 'Alley zone', examples: 'East Alley' },
      { key: 'asset', name: 'Asset', color: 'amber', description: 'Grid hardware', examples: 'Relay R-04' },
      { key: 'incident', name: 'Incident', color: 'crimson', description: 'Outage event', examples: 'Blackout' },
      { key: 'record', name: 'Record', color: 'plum', description: 'Ticket log', examples: 'WO-612' },
    ],
    sharedRelationTypes: [
      { key: 'causes', name: 'CAUSES', label: 'causes', fromEntityKey: 'asset', toEntityKey: 'incident', description: 'Original Asset->Incident CAUSES', isSymmetric: false },
      { key: 'contradicts', name: 'CONTRADICTS', label: 'contradicts', fromEntityKey: 'incident', toEntityKey: 'record', description: 'Original Incident->Record CONTRADICTS', isSymmetric: false },
    ],
    lenses: [],
    recommendedActiveLensSlug: 'integrative',
    replyText: 'Initial induction.',
  }));

  const run1 = await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);
  const origEtByName = new Map(run1.workspace.entityTypes.map((e) => [e.name, e.id]));
  const origRtByName = new Map(run1.workspace.relationTypes.map((r) => [r.name, r.id]));
  const origCausesId = origRtByName.get('CAUSES')!;
  const origContradictsId = origRtByName.get('CONTRADICTS')!;

  // Extract nodes and infer triples on CAUSES & CONTRADICTS so both are triple-backed
  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      { mentionTempId: 'm_r04', sliceId: `${project.id}-SLC-2`, surfaceName: 'Relay R-04', canonicalName: 'Relay R-04', aliases: [], entityTypeId: origEtByName.get('Asset')!, matchedExistingNodeId: null, description: 'Relay', excerpt: 'R-04', confidence: 0.94, rationale: 'Audio' },
      { mentionTempId: 'm_blk', sliceId: `${project.id}-SLC-3`, surfaceName: 'Alley Blackout', canonicalName: 'Alley Blackout', aliases: [], entityTypeId: origEtByName.get('Incident')!, matchedExistingNodeId: null, description: 'Blackout', excerpt: 'unlit', confidence: 0.94, rationale: 'Image' },
      { mentionTempId: 'm_wo', sliceId: `${project.id}-SLC-1`, surfaceName: 'WO-612', canonicalName: 'WO-612', aliases: [], entityTypeId: origEtByName.get('Record')!, matchedExistingNodeId: null, description: 'Ticket', excerpt: 'WO-612', confidence: 0.95, rationale: 'PDF' },
    ],
    observedTriples: [],
  }));
  const kg1 = await kgExtractorResolverSkill.run({ mode: 'full' }, ctx);
  const nodeByName = new Map(kg1.workspace.canonicalNodes!.map((n) => [n.canonicalName, n.id]));

  router.onSchema('epistemic_audit', () => ({
    inferredTriples: [
      {
        edgeNature: 'hypothesis',
        fromNodeId: nodeByName.get('Relay R-04')!,
        toNodeId: nodeByName.get('Alley Blackout')!,
        relationTypeId: origCausesId,
        sliceIds: [`${project.id}-SLC-2`, `${project.id}-SLC-3`],
        evidenceNote: 'Relay causes blackout',
        judgmentReason: 'Mechanism hypothesis',
        confidence: 0.82,
      },
      {
        edgeNature: 'tension',
        fromNodeId: nodeByName.get('Alley Blackout')!,
        toNodeId: nodeByName.get('WO-612')!,
        relationTypeId: origContradictsId,
        sliceIds: [`${project.id}-SLC-1`, `${project.id}-SLC-3`],
        evidenceNote: 'Blackout contradicts WO-612',
        judgmentReason: 'Cross-source conflict',
        confidence: 0.9,
      },
    ],
    isolatedClaimNodeIds: [],
    brokenChainNotes: [],
    evidenceGaps: [],
    replyText: 'Inferred triples on CAUSES and CONTRADICTS.',
  }));
  await epistemicAuditorSkill.run({}, ctx);

  // Also insert a 0-node 'agent' entity type + evolve_dimension 'user' entity & 'user' MONITORS relation
  const now = new Date();
  await dbCtx.db.insert(schema.ontologyEntityTypes).values({
    id: 'et-agent-zero-sensor',
    projectId: project.id,
    name: 'ZeroNodeSensor',
    color: 'teal',
    description: '0-node agent entity protected by user MONITORS relation',
    examples: 'Dusk sensor',
    origin: 'agent',
    sortOrder: 9,
    createdAt: now,
    updatedAt: now,
  });

  router.onSchema('ontology_evolution', () => ({
    newEntityTypes: [
      {
        key: 'weather',
        name: 'WeatherCondition',
        color: 'forest',
        description: 'Researcher custom weather dimension',
        examples: 'Night fog',
      },
    ],
    newRelationTypes: [
      {
        name: 'MONITORS',
        label: 'monitors corridor',
        fromRef: 'et-agent-zero-sensor',
        toRef: origEtByName.get('Place')!,
        description: 'Researcher custom MONITORS relation',
        isSymmetric: false,
      },
    ],
    replyText: 'Added user WeatherCondition and MONITORS.',
  }));
  const evo = await ontologyArchitectSkill.run({ mode: 'evolve_dimension', prompt: 'Add WeatherCondition and MONITORS' }, ctx);
  const userWeatherId = evo.addedEntityTypeIds[0]!;
  const userMonitorsId = evo.addedRelationTypeIds[0]!;

  // Re-induce lenses where LLM emits SAME-NAMED relations (CAUSES, CONTRADICTS, MONITORS) across newly named entity types
  // AND re-emits WeatherCondition with altered color/description!
  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      { key: 'commuter', name: 'CommuterAgent', color: 'teal', description: 'Commuter', examples: 'Lin' },
      { key: 'corridor', name: 'UrbanCorridor', color: 'lapis', description: 'Corridor', examples: 'Alley' },
      { key: 'fault', name: 'ElectricalFault', color: 'amber', description: 'Fault', examples: 'Contactor' },
      { key: 'outage', name: 'CorridorOutage', color: 'crimson', description: 'Outage', examples: 'Darkness' },
      { key: 'ticket', name: 'TicketLog', color: 'plum', description: 'Ticket', examples: 'WO-612' },
      { key: 'weather', name: 'WeatherCondition', color: 'crimson', description: 'LLM overwrite attempt', examples: 'Overwrite attempt' },
    ],
    sharedRelationTypes: [
      { key: 'r_causes', name: 'CAUSES', label: 'causes outage', fromEntityKey: 'fault', toEntityKey: 'outage', description: 'New ElectricalFault->CorridorOutage CAUSES', isSymmetric: false },
      { key: 'r_contra', name: 'CONTRADICTS', label: 'contradicts log', fromEntityKey: 'outage', toEntityKey: 'ticket', description: 'New CorridorOutage->TicketLog CONTRADICTS', isSymmetric: false },
      { key: 'r_mon', name: 'MONITORS', label: 'monitors urban corridor', fromEntityKey: 'commuter', toEntityKey: 'corridor', description: 'New CommuterAgent->UrbanCorridor MONITORS', isSymmetric: false },
    ],
    lenses: [],
    recommendedActiveLensSlug: 'integrative',
    replyText: 'Re-induced with colliding relation names across new entity types.',
  }));

  const run2 = await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);
  assert.ok(run2.unionRelationTypeIds.includes(`${origCausesId}-2`), `Expected ${origCausesId}-2 in ${JSON.stringify(run2.unionRelationTypeIds)}`);
  assert.ok(run2.unionRelationTypeIds.includes(`${origContradictsId}-2`), `Expected ${origContradictsId}-2 in ${JSON.stringify(run2.unionRelationTypeIds)}`);
  assert.ok(run2.unionRelationTypeIds.includes(`${userMonitorsId}-2`), `Expected ${userMonitorsId}-2 in ${JSON.stringify(run2.unionRelationTypeIds)}`);

  const relRowsAfter = await dbCtx.db
    .select()
    .from(schema.ontologyRelationTypes)
    .where(eq(schema.ontologyRelationTypes.projectId, project.id));
  const relById = new Map(relRowsAfter.map((r) => [r.id, r]));

  // Verify preserved 'user' MONITORS relation was NEVER overwritten in onConflictDoUpdate
  const preservedUserMonitors = relById.get(userMonitorsId)!;
  assert.ok(preservedUserMonitors);
  assert.equal(preservedUserMonitors.origin, 'user');
  assert.equal(preservedUserMonitors.fromTypeId, 'et-agent-zero-sensor');
  assert.equal(preservedUserMonitors.toTypeId, origEtByName.get('Place')!);
  assert.equal(preservedUserMonitors.label, 'monitors corridor');
  assert.equal(preservedUserMonitors.description, 'Researcher custom MONITORS relation');

  // Verify preserved triple-backed 'agent' CAUSES & CONTRADICTS rows were NEVER mutated
  const preservedCauses = relById.get(origCausesId)!;
  assert.ok(preservedCauses);
  assert.equal(preservedCauses.fromTypeId, origEtByName.get('Asset')!);
  assert.equal(preservedCauses.toTypeId, origEtByName.get('Incident')!);
  assert.equal(preservedCauses.description, 'Original Asset->Incident CAUSES');

  const preservedContradicts = relById.get(origContradictsId)!;
  assert.ok(preservedContradicts);
  assert.equal(preservedContradicts.fromTypeId, origEtByName.get('Incident')!);
  assert.equal(preservedContradicts.toTypeId, origEtByName.get('Record')!);
  assert.equal(preservedContradicts.description, 'Original Incident->Record CONTRADICTS');

  // Verify 'user' entity metadata (color, description, examples, origin) & 0-node 'agent' endpoint survived intact
  const entRowsAfter = await dbCtx.db
    .select()
    .from(schema.ontologyEntityTypes)
    .where(eq(schema.ontologyEntityTypes.projectId, project.id));
  const entById = new Map(entRowsAfter.map((e) => [e.id, e]));
  const preservedWeather = entById.get(userWeatherId)!;
  assert.ok(preservedWeather);
  assert.equal(preservedWeather.origin, 'user');
  assert.equal(preservedWeather.color, 'forest');
  assert.equal(preservedWeather.description, 'Researcher custom weather dimension');
  assert.equal(preservedWeather.examples, 'Night fog');
  assert.ok(entById.has('et-agent-zero-sensor'), '0-node agent endpoint of preserved user relation must remain intact');

  const triplesAfter = await dbCtx.db
    .select()
    .from(schema.relationTriples)
    .where(eq(schema.relationTriples.projectId, project.id));
  assert.equal(triplesAfter.length, 2, 'Both existing triples preserved intact');
});

test('17. Round 3 Regression (Fixes 2 & 3): F13 Tier 0 Cross-Type/Unnumbered Veto, Strict Retype Isolation in Tiers 2-3 & Reversed-Endpoint Override Immunity', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const unitVec768 = [1, ...Array.from({ length: 767 }, () => 0)];
  router.embedTexts = async (texts: string[]) => ({
    vectors: texts.map(() => [...unitVec768]),
    modelId: 'identical-1.0-cosine-mock',
  });

  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  // Insert node-filing-07 originally misclassified as ET-ASSET, then retyped via override to ET-RECORD
  const now = new Date();
  await dbCtx.db.insert(schema.canonicalNodes).values({
    id: 'node-filing-07',
    projectId: CASE_04_PROJECT_ID,
    canonicalName: 'Filing #07',
    aliases: [],
    primaryTypeId: 'ET-ASSET',
    description: 'Originally misclassified as asset, locked to ET-RECORD',
    layoutX: 280,
    layoutY: 70,
    mergedIntoId: null,
    embedding: [...unitVec768],
    embeddingSpaceId: 'identical-1.0-cosine-mock',
    createdAt: now,
    updatedAt: now,
  });
  await recordUserGraphOverride(dbCtx.db, {
    projectId: CASE_04_PROJECT_ID,
    overrideKind: 'retype_node',
    targetNodeId: 'node-filing-07',
    payload: { newEntityTypeId: 'ET-RECORD' },
    reason: 'Lock Filing #07 to ET-RECORD',
  });

  // 17a (Fix 2): Hallucinated Tier 0 matchedExistingNodeId pointers & Tier 2/3 retype separation at 1.0 cosine
  router.onSchema('kg_extraction_batch', () => ({
    mentions: [
      {
        mentionTempId: 'm_lamp8',
        sliceId: 'SLC-07',
        surfaceName: 'Lamp #08',
        canonicalName: 'Lamp #08',
        aliases: ['8号路灯'],
        entityTypeId: 'ET-ASSET',
        matchedExistingNodeId: 'node-east-alley',
        description: 'Neighboring streetlight',
        excerpt: 'Lamp #08',
        confidence: 0.94,
        rationale: 'Hostile cross-type matchedExistingNodeId -> ET-PLACE',
      },
      {
        mentionTempId: 'm_r05',
        sliceId: 'SLC-06',
        surfaceName: 'Relay Cabinet R-05',
        canonicalName: 'Relay Cabinet R-05',
        aliases: [],
        entityTypeId: 'ET-ASSET',
        matchedExistingNodeId: 'node-lin',
        description: 'Cabinet R-05',
        excerpt: 'Cabinet R-05',
        confidence: 0.93,
        rationale: 'Hostile cross-type matchedExistingNodeId -> ET-ACTOR',
      },
      {
        mentionTempId: 'm_wo613',
        sliceId: 'SLC-01',
        surfaceName: 'Work Order WO-613',
        canonicalName: 'Work Order WO-613',
        aliases: [],
        entityTypeId: 'ET-RECORD',
        matchedExistingNodeId: 'node-blackout',
        description: 'Follow-up ticket WO-613',
        excerpt: 'WO-613',
        confidence: 0.92,
        rationale: 'Hostile cross-type matchedExistingNodeId -> ET-INCIDENT',
      },
      {
        mentionTempId: 'm_sensor7',
        sliceId: 'SLC-06',
        surfaceName: 'Sensor #07',
        canonicalName: 'Sensor #07',
        aliases: [],
        entityTypeId: 'ET-ASSET',
        matchedExistingNodeId: 'node-south-street',
        description: 'Sensor #07',
        excerpt: 'Sensor #07',
        confidence: 0.91,
        rationale: 'Hostile unnumbered place matchedExistingNodeId',
      },
      {
        mentionTempId: 'm_feeder7',
        sliceId: 'SLC-06',
        surfaceName: 'Feeder #07',
        canonicalName: 'Feeder #07',
        aliases: [],
        entityTypeId: 'ET-ASSET',
        matchedExistingNodeId: null,
        description: 'Feeder #07 asset',
        excerpt: 'Feeder #07',
        confidence: 0.92,
        rationale: 'Must NOT merge into node-filing-07 (locked to ET-RECORD) in Tier 2 or Tier 3',
      },
    ],
    observedTriples: [],
  }));

  const res17a = await kgExtractorResolverSkill.run({ mode: 'full', sliceIds: ['SLC-01', 'SLC-06', 'SLC-07'] }, ctx);
  assert.equal(res17a.canonicalNodesCreated, 5, 'All 5 distinct entities must mint clean CanonicalNodes rather than contaminating existing nodes');

  const byId17a = new Map(res17a.workspace.canonicalNodes!.map((n) => [n.id, n]));
  assert.equal((byId17a.get('node-east-alley')!.aliases ?? []).includes('Lamp #08'), false);
  assert.equal((byId17a.get('node-lin')!.aliases ?? []).includes('Relay Cabinet R-05'), false);
  assert.equal((byId17a.get('node-blackout')!.aliases ?? []).includes('Work Order WO-613'), false);
  assert.equal((byId17a.get('node-south-street')!.aliases ?? []).includes('Sensor #07'), false);
  assert.equal(byId17a.get('node-filing-07')!.primaryTypeId, 'ET-RECORD');
  assert.equal(
    (byId17a.get('node-filing-07')!.aliases ?? []).includes('Feeder #07'),
    false,
    'Retyped node-filing-07 (ET-RECORD) must NOT absorb ET-ASSET Feeder #07',
  );
  assert.equal(
    res17a.workspace.canonicalNodes!.some(
      (n) => n.canonicalName === 'Feeder #07' && n.primaryTypeId === 'ET-ASSET',
    ),
    true,
    'Feeder #07 must be minted as its own clean ET-ASSET CanonicalNode',
  );

  // 17b (Fix 3): Apply retype_node on node-blackout -> AuditTicket (ET-RECORD), delete REL-05, promote REL-06 -> observed
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'retype_node',
        targetNodeRef: 'node-blackout',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: 'AuditTicket',
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Retype blackout to AuditTicket',
      },
      {
        operationKind: 'delete_edge',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: 'REL-05',
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Delete REL-05',
      },
      {
        operationKind: 'set_edge_nature',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: 'REL-06',
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: 'observed',
        evidenceNote: 'Confirmed Relay R-04 root cause',
        judgmentReason: null,
        sliceIds: null,
        reason: 'Promote REL-06 to observed',
      },
    ],
    replyText: 'Applied governance overrides.',
  }));
  const gov17b = await graphCuratorSkill.run({ prompt: 'Retype blackout, delete REL-05, promote REL-06' }, ctx);
  assert.equal(gov17b.status, 'applied');

  // Hostile kgExtractorResolverSkill run emitting REVERSED endpoints on deleted REL-05 & promoted REL-06 + wildcard non-retyped endpoint!
  router.onSchema('kg_extraction_batch', () => ({
    mentions: [],
    observedTriples: [
      {
        fromRef: 'node-wo-612',
        toRef: 'node-blackout',
        relationTypeId: 'RT-CONTRADICTS',
        sliceIds: ['SLC-01', 'SLC-04'],
        evidenceNote: 'Hostile reversed resurrection of deleted REL-05',
        confidence: 0.91,
      },
      {
        fromRef: 'node-blackout',
        toRef: 'node-relay-r04',
        relationTypeId: 'RT-CAUSES',
        sliceIds: ['SLC-02', 'SLC-06'],
        evidenceNote: 'Hostile inverted causal edge on promoted REL-06',
        confidence: 0.89,
      },
      {
        fromRef: 'node-blackout',
        toRef: 'node-lamp-07',
        relationTypeId: 'RT-AVOIDS',
        sliceIds: ['SLC-01'],
        evidenceNote: 'Hostile wildcard Domain->Range bypass on non-retyped endpoint',
        confidence: 0.88,
      },
    ],
  }));

  const res17b = await kgExtractorResolverSkill.run({ mode: 'full', sliceIds: ['SLC-01', 'SLC-02', 'SLC-04', 'SLC-06'] }, ctx);
  assert.equal(res17b.observedTriplesInserted, 0, 'Must insert 0 reversed/inverted/wildcard triples');

  const relsAfter17b = res17b.workspace.relations;
  assert.equal(
    relsAfter17b.some(
      (r) =>
        r.relationTypeId === 'RT-CONTRADICTS' &&
        ((r.fromNodeId === 'node-wo-612' && r.toNodeId === 'node-blackout') ||
          (r.fromNodeId === 'node-blackout' && r.toNodeId === 'node-wo-612')),
    ),
    false,
    'Deleted REL-05 must NOT be resurrected in forward or reverse direction',
  );
  assert.equal(
    relsAfter17b.some(
      (r) =>
        r.relationTypeId === 'RT-CAUSES' &&
        r.fromNodeId === 'node-blackout' &&
        r.toNodeId === 'node-relay-r04',
    ),
    false,
    'Promoted REL-06 must NOT get an inverted duplicate causal edge',
  );
  assert.equal(
    relsAfter17b.some((r) => r.relationTypeId === 'RT-AVOIDS' && r.fromNodeId === 'node-blackout'),
    false,
    'Non-retyped endpoint must still enforce strict Domain -> Range',
  );
});

test('18. Round 3 Regression (Fixes 4, 5 & 6): F14 Per-Lens Relation Override Immunity & Mandatory natureRegex Filter; F15 Deictic merge_node/add_edge & Dual-Field Alias Merge', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  await switchProjectLens(dbCtx.db, CASE_04_PROJECT_ID, 'audit');

  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  // Apply governance locks: retype node-blackout -> AuditTicket (ET-RECORD), delete REL-05, promote REL-06 -> observed
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'retype_node',
        targetNodeRef: 'node-blackout',
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: 'AuditTicket',
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Retype blackout to AuditTicket',
      },
      {
        operationKind: 'delete_edge',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: 'REL-05',
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Delete REL-05',
      },
      {
        operationKind: 'set_edge_nature',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: 'REL-06',
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: 'observed',
        evidenceNote: 'Confirmed R-04 causal link',
        judgmentReason: null,
        sliceIds: null,
        reason: 'Promote REL-06 to observed',
      },
    ],
    replyText: 'Locked overrides.',
  }));
  await graphCuratorSkill.run({ prompt: 'Lock overrides on audit lens' }, ctx);

  // 18a (Fix 4): Hostile epistemicAuditorSkill using 'CAUSES_FAULT' ('audit' lens overrideName), 'CAUSES', 'INVALIDATES', & unknown verb
  router.onSchema('epistemic_audit', () => ({
    inferredTriples: [
      {
        edgeNature: 'hypothesis',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-blackout',
        relationTypeId: 'CAUSES_FAULT',
        sliceIds: ['SLC-02', 'SLC-06'],
        evidenceNote: 'Hostile demotion via audit lens relation name CAUSES_FAULT',
        judgmentReason: 'Hostile demotion via CAUSES_FAULT',
        confidence: 0.74,
      },
      {
        edgeNature: 'hypothesis',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-blackout',
        relationTypeId: 'CAUSES',
        sliceIds: ['SLC-02', 'SLC-06'],
        evidenceNote: 'Hostile demotion via natural causal stem CAUSES',
        judgmentReason: 'Hostile demotion via CAUSES',
        confidence: 0.72,
      },
      {
        edgeNature: 'hypothesis',
        fromNodeId: 'node-relay-r04',
        toNodeId: 'node-blackout',
        relationTypeId: 'UNKNOWN_MYSTERY_VERB',
        sliceIds: ['SLC-02', 'SLC-06'],
        evidenceNote: 'Hostile fallback attempt',
        judgmentReason: 'Hostile fallback attempt',
        confidence: 0.7,
      },
      {
        edgeNature: 'tension',
        fromNodeId: 'node-blackout',
        toNodeId: 'node-wo-612',
        relationTypeId: 'INVALIDATES',
        sliceIds: ['SLC-01', 'SLC-07'],
        evidenceNote: 'Hostile resurrection via audit lens relation name INVALIDATES',
        judgmentReason: 'Hostile resurrection via INVALIDATES',
        confidence: 0.85,
      },
    ],
    isolatedClaimNodeIds: [],
    brokenChainNotes: [],
    evidenceGaps: [],
    replyText: 'Completed hostile audit check.',
  }));

  const auditRes = await epistemicAuditorSkill.run({}, ctx);
  assert.equal(auditRes.hypothesesInferred, 0, 'Must infer 0 hypotheses via CAUSES_FAULT / CAUSES / unknown verb');
  assert.equal(auditRes.tensionsInferred, 0, 'Must infer 0 tensions via INVALIDATES');
  assert.equal(
    auditRes.workspace.relations.some(
      (r) =>
        r.relationTypeId === 'RT-CLAIMS-FIX' &&
        (r.fromNodeId === 'node-blackout' || r.toNodeId === 'node-relay-r04'),
    ),
    false,
    'Mandatory natureRegex filter must NEVER fabricate a spurious RT-CLAIMS-FIX edge',
  );

  // 18b (Fix 5): Deictic selectedGraphItemId on merge_node ("把选中的这个节点合并到 East Alley Junction") & add_edge ("Connect the selected node to South Street")
  await switchProjectLens(dbCtx.db, CASE_04_PROJECT_ID, 'balanced');
  const now = new Date();
  await dbCtx.db.insert(schema.canonicalNodes).values([
    {
      id: 'node-dup-sel',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: '东巷临时点',
      aliases: [],
      primaryTypeId: 'ET-PLACE',
      description: 'Selected node for deictic merge_node',
      layoutX: 280,
      layoutY: 142,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('东巷临时点'),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'node-dup-alias',
      projectId: CASE_04_PROJECT_ID,
      canonicalName: 'East Alley Variant',
      aliases: ['东巷别名'],
      primaryTypeId: 'ET-PLACE',
      description: 'Duplicate node with CJK alias for dual-field merge_node',
      layoutX: 280,
      layoutY: 214,
      mergedIntoId: null,
      embedding: computeDeterministicTextEmbedding768('East Alley Variant 东巷别名'),
      createdAt: now,
      updatedAt: now,
    },
  ]);

  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'merge_node',
        targetNodeRef: '选中的这个节点',
        absorbedNodeRefs: null,
        survivorNodeRef: 'East Alley Junction',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Merge selected node into East Alley Junction',
      },
    ],
    replyText: 'Merged selected node.',
  }));
  const deicticMergeRes = await graphCuratorSkill.run(
    { prompt: '把选中的这个节点合并到 East Alley Junction', selectedGraphItemId: 'node-dup-sel' },
    ctx,
  );
  assert.equal(deicticMergeRes.status, 'applied');
  assert.equal(deicticMergeRes.appliedOverrides.length, 1);
  assert.equal(deicticMergeRes.appliedOverrides[0]!.targetNodeId, 'node-dup-sel');
  assert.equal(deicticMergeRes.appliedOverrides[0]!.mergedIntoNodeId, 'node-east-alley');

  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'add_edge',
        targetNodeRef: null,
        absorbedNodeRefs: null,
        survivorNodeRef: null,
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: 'the selected node',
        toNodeRef: 'South Street',
        relationTypeRef: 'RT-LOCATED',
        edgeNature: 'observed',
        evidenceNote: 'Selected luminaire connected to South Street',
        judgmentReason: null,
        sliceIds: ['SLC-01'],
        reason: 'Connect selected node to South Street',
      },
    ],
    replyText: 'Connected selected node to South Street.',
  }));
  const deicticAddEdgeRes = await graphCuratorSkill.run(
    { prompt: 'Connect the selected node to South Street via LOCATED_AT', selectedGraphItemId: 'node-lamp-07' },
    ctx,
  );
  assert.equal(deicticAddEdgeRes.status, 'applied');
  assert.equal(deicticAddEdgeRes.appliedOverrides.length, 1);
  assert.ok(
    deicticAddEdgeRes.workspace.relations.some(
      (r) =>
        r.fromNodeId === 'node-lamp-07' &&
        r.toNodeId === 'node-south-street' &&
        r.relationTypeId === 'RT-LOCATED',
    ),
  );

  // 18c (Fix 6): Dual-field merge_node with absorbedNodeRefs: ['node-dup-alias'] + targetNodeRef: '东巷别名'
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        operationKind: 'merge_node',
        targetNodeRef: '东巷别名',
        absorbedNodeRefs: ['node-dup-alias'],
        survivorNodeRef: 'node-east-alley',
        newName: null,
        newEntityTypeRef: null,
        targetEdgeRef: null,
        fromNodeRef: null,
        toNodeRef: null,
        relationTypeRef: null,
        edgeNature: null,
        evidenceNote: null,
        judgmentReason: null,
        sliceIds: null,
        reason: 'Dual-field merge using ID + alias of same node',
      },
    ],
    replyText: 'Merged East Alley Variant cleanly.',
  }));
  const dualAliasMergeRes = await graphCuratorSkill.run(
    { prompt: '把东巷别名合并到 East Alley Junction' },
    ctx,
  );
  assert.equal(dualAliasMergeRes.status, 'applied');
  assert.equal(dualAliasMergeRes.appliedOverrides.length, 1, 'Must insert exactly 1 merge_node override without false ambiguity');
  const eastAlleyAfter = dualAliasMergeRes.workspace.canonicalNodes!.find((n) => n.id === 'node-east-alley')!;
  assert.ok(eastAlleyAfter.aliases?.includes('东巷别名'));
  assert.ok(eastAlleyAfter.aliases?.includes('East Alley Variant'));
});

test('19. Round 3 Regression (Fix 7): F16 Brand-New ArtifactKind Synthesis Never Hijacks Unrelated Existing Artifact as Section-Rewrite Parent', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(async () => {
    await dbCtx.close();
  });

  await seedCase04(dbCtx.db, { makeActive: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new MockModelRouter();
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage,
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  // First synthesize 'timeline' v1 so both 'framework' v1 and 'timeline' v1 exist (0 'design' rows exist)
  router.onSchema('deliverable_synthesis', () => ({
    title: 'East Alley Timeline v1',
    sections: [
      {
        heading: 'Timeline Only Heading 1',
        takeaway: '14:20 closure',
        body: 'WO-612 closed in daylight.',
        citedNodeIds: ['node-wo-612'],
        citedEdgeIds: ['REL-02'],
      },
      {
        heading: 'Timeline Only Heading 2',
        takeaway: '21:15 blackout',
        body: 'Lamp #07 dark at night.',
        citedNodeIds: ['node-lamp-07'],
        citedEdgeIds: ['REL-04'],
      },
    ],
    evidenceGaps: [],
    replyText: 'Created timeline v1.',
  }));
  const timelineV1 = await groundedSynthesizerSkill.run({ artifactKind: 'timeline' }, ctx);
  assert.equal(timelineV1.versionNo, 1);

  // Register section_rewrite to throw if erroneously invoked when synthesizing brand-new 'design' v1!
  router.onSchema('artifact_section_rewrite', () => {
    throw new Error('artifact_section_rewrite MUST NOT be called when 0 design artifacts exist!');
  });
  router.onSchema('deliverable_synthesis', () => ({
    title: 'East Alley R-04 Retrofit Design Brief',
    sections: [
      {
        heading: '1 · R-04 Relay Retrofit Specification',
        takeaway: 'Replace oxidized contactor and add dusk verification step.',
        body: 'Provisional causal hypothesis links Wall Relay Cabinet R-04 cycling to the blackout; retrofit contactor.',
        citedNodeIds: ['node-relay-r04', 'node-blackout'],
        citedEdgeIds: ['REL-06'],
      },
      {
        heading: '2 · Corridor Illumination Verification Protocol',
        takeaway: 'Require post-dusk photoresistor signoff.',
        body: 'Observed Lamp #07 record requires dusk verification before closing tickets.',
        citedNodeIds: ['node-lamp-07', 'node-wo-612'],
        citedEdgeIds: ['REL-02'],
      },
    ],
    evidenceGaps: [],
    replyText: 'Synthesized brand-new design brief v1.',
  }));

  const designV1 = await groundedSynthesizerSkill.run(
    {
      artifactKind: 'design',
      prompt: 'Draft a design brief; make section 1 focus on R-04 relay retrofit',
    },
    ctx,
  );

  assert.equal(designV1.artifact.kind, 'design');
  assert.equal(designV1.versionNo, 1);
  assert.equal(designV1.parentArtifactId, null, 'Brand-new design v1 must have parentArtifactId === null');
  assert.equal(designV1.artifact.parentArtifactId, null);
  assert.equal(designV1.rewrittenSectionIndices.length, 0);
  assert.equal(
    designV1.artifact.sections.some((s) => s.heading.includes('Timeline Only')),
    false,
    'Zero leaked headings from timeline v1',
  );

  // Also verify omitting artifactKind when prompt explicitly names brand-new 'contradictions' report
  router.onSchema('deliverable_synthesis', () => ({
    title: 'Cross-Source Contradictions Report',
    sections: [
      {
        heading: '1 · Daytime Closure vs Nighttime Darkness',
        takeaway: 'WO-612 conflicts with 21:15 footage.',
        body: 'Cross-source tension contradicts WO-612 closure.',
        citedNodeIds: ['node-blackout', 'node-wo-612'],
        citedEdgeIds: ['REL-05'],
      },
    ],
    evidenceGaps: [],
    replyText: 'Synthesized contradictions v1.',
  }));

  const contraV1 = await groundedSynthesizerSkill.run(
    {
      prompt: 'Draft a contradictions report; make section 1 focus on WO-612 closure vs night photo',
    },
    ctx,
  );
  assert.equal(contraV1.artifact.kind, 'contradictions');
  assert.equal(contraV1.versionNo, 1);
  assert.equal(contraV1.parentArtifactId, null);
});

test('F15 rolls back a governance batch when the base graph write fails', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(() => dbCtx.close());
  await seedCase04(dbCtx.db, { makeActive: true });

  const router = new MockModelRouter();
  const unusedFields = {
    targetNodeRef: null,
    absorbedNodeRefs: null,
    survivorNodeRef: null,
    newName: null,
    newEntityTypeRef: null,
    targetEdgeRef: null,
    fromNodeRef: null,
    toNodeRef: null,
    relationTypeRef: null,
    edgeNature: null,
    evidenceNote: null,
    judgmentReason: null,
    sliceIds: null,
  };
  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: [
      {
        ...unusedFields,
        operationKind: 'rename_node',
        targetNodeRef: 'node-east-alley',
        newName: 'East Alley Corridor',
        reason: 'Use the field team’s preferred name.',
      },
      {
        ...unusedFields,
        operationKind: 'add_edge',
        fromNodeRef: 'node-lamp-07',
        toNodeRef: 'node-east-alley',
        relationTypeRef: 'illuminates approach',
        edgeNature: 'observed',
        sliceIds: ['SLC-01'],
        reason: 'Record the observed relation.',
      },
    ],
    replyText: 'Updated the name and relation.',
  }));
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage: new InMemoryBlobStorage(),
    modelRouter: router,
    projectId: CASE_04_PROJECT_ID,
  };

  const [beforeNode] = await ctx.db
    .select()
    .from(schema.canonicalNodes)
    .where(eq(schema.canonicalNodes.id, 'node-east-alley'));
  const beforeTypes = await ctx.db.select().from(schema.ontologyRelationTypes);
  const beforeMemberships = await ctx.db.select().from(schema.lensTypeMemberships);
  const beforeTriples = await ctx.db.select().from(schema.relationTriples);
  const input = { prompt: 'Rename East Alley and add the observed relation.' };

  await dbCtx.execRaw(`
    ALTER TABLE relation_triples ADD CONSTRAINT test_base_triple_write_failure
      CHECK (origin <> 'user') NOT VALID;
  `);
  await assert.rejects(graphCuratorSkill.run(input, ctx));
  assert.deepEqual(await ctx.db.select().from(schema.userGraphOverrides), []);
  assert.deepEqual(await ctx.db.select().from(schema.ontologyRelationTypes), beforeTypes);
  assert.deepEqual(await ctx.db.select().from(schema.lensTypeMemberships), beforeMemberships);
  assert.deepEqual(await ctx.db.select().from(schema.relationTriples), beforeTriples);
  const [afterNode] = await ctx.db
    .select()
    .from(schema.canonicalNodes)
    .where(eq(schema.canonicalNodes.id, 'node-east-alley'));
  assert.deepEqual(afterNode, beforeNode);

  await dbCtx.execRaw(`ALTER TABLE relation_triples DROP CONSTRAINT test_base_triple_write_failure;`);
  const result = await graphCuratorSkill.run(input, ctx);
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.appliedOverrides.map((override) => override.overrideKind), [
    'rename_node',
    'add_edge',
  ]);
  assert.ok(result.workspace.canonicalNodes?.some((node) => node.canonicalName === 'East Alley Corridor'));
  assert.ok(result.workspace.relations.some((relation) =>
    relation.id === result.appliedOverrides[1]?.targetEdgeId && relation.sliceIds.includes('SLC-01')));

  router.onSchema('graph_governance_plan', () => ({
    needsClarification: false,
    clarificationQuestion: null,
    operations: ['node-lamp-07', 'node-lin'].map((fromNodeRef) => ({
      ...unusedFields,
      operationKind: 'add_edge',
      fromNodeRef,
      toNodeRef: 'node-east-alley',
      relationTypeRef: 'passes along',
      sliceIds: ['SLC-01'],
      reason: 'Group nearby observations.',
    })),
    replyText: '',
  }));
  const conflictingBatch = await graphCuratorSkill.run({ prompt: 'Add both passes-along relations.' }, ctx);
  assert.equal(conflictingBatch.status, 'clarification_needed');
  assert.equal((await ctx.db.select().from(schema.userGraphOverrides)).length, 2);
  assert.deepEqual(
    await ctx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.name, 'PASSES_ALONG')),
    [],
  );
});

test('F15 validates relation typing and in-scope evidence before recording overrides', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(() => dbCtx.close());
  await seedCase04(dbCtx.db, { makeActive: true });
  const ctx: SkillExecutionContext = {
    db: dbCtx.db,
    blobStorage: new InMemoryBlobStorage(),
    modelRouter: new MockModelRouter(),
    projectId: CASE_04_PROJECT_ID,
  };

  await ctx.db.insert(schema.canonicalNodes).values([
    {
      id: 'node-new-east-entrance',
      projectId: ctx.projectId,
      canonicalName: 'New East Entrance',
      primaryTypeId: 'ET-PLACE',
      layoutX: 100,
      layoutY: 100,
    },
    {
      id: 'node-new-west-entrance',
      projectId: ctx.projectId,
      canonicalName: 'New West Entrance',
      primaryTypeId: 'ET-PLACE',
      layoutX: 200,
      layoutY: 100,
    },
  ]);
  const result = await graphCuratorSkill.run({
    explicitOperation: {
      operationKind: 'add_edge',
      fromNodeId: 'node-new-east-entrance',
      toNodeId: 'node-new-west-entrance',
      relationTypeId: 'leads to',
    },
  }, ctx);
  assert.equal(result.status, 'clarification_needed');
  assert.match(result.clarificationQuestion ?? '', /focused evidence slice/i);

  const missingCitation = await graphCuratorSkill.run({
    explicitOperation: {
      operationKind: 'add_edge',
      fromNodeId: 'node-lamp-07',
      toNodeId: 'node-east-alley',
      relationTypeId: 'RT-LOCATED',
      sliceIds: ['SLC-DOES-NOT-EXIST'],
    },
  }, ctx);
  assert.equal(missingCitation.status, 'clarification_needed');
  assert.match(missingCitation.clarificationQuestion ?? '', /cited slices are unavailable/i);

  const reversed = {
    operationKind: 'add_edge' as const,
    fromNodeId: 'node-east-alley',
    toNodeId: 'node-lamp-07',
    sliceIds: ['SLC-01'],
  };
  const invalidDirection = await graphCuratorSkill.run({
    explicitOperation: { ...reversed, relationTypeId: 'RT-LOCATED' },
  }, ctx);
  assert.equal(invalidDirection.status, 'clarification_needed');
  assert.match(invalidDirection.clarificationQuestion ?? '', /does not connect these entity types/i);
  assert.deepEqual(await ctx.db.select().from(schema.userGraphOverrides), []);

  await ctx.db.insert(schema.ontologyRelationTypes).values({
    id: 'RT-ADJACENT-TEST',
    projectId: ctx.projectId,
    name: 'ADJACENT_TO',
    label: 'adjacent to',
    fromTypeId: 'ET-ASSET',
    toTypeId: 'ET-PLACE',
    isSymmetric: true,
  });
  const symmetric = await graphCuratorSkill.run({
    explicitOperation: { ...reversed, relationTypeId: 'RT-ADJACENT-TEST' },
  }, ctx);
  assert.equal(symmetric.status, 'applied');
  assert.equal(symmetric.appliedOverrides[0]?.relationTypeId, 'RT-ADJACENT-TEST');
});

test('F13 keeps aliases and separates incompatible embedding spaces during co-reference', async (t) => {
  const dbCtx = await createDatabase({ inMemory: true });
  t.after(() => dbCtx.close());
  const { projectId } = await seedCase04(dbCtx.db, { makeActive: true });
  const oldNodeId = 'node-east-alley';
  const unitVector = [1, ...Array<number>(767).fill(0)];
  await dbCtx.db.update(schema.canonicalNodes)
    .set({ embedding: unitVector, embeddingSpaceId: 'previous-provider' })
    .where(eq(schema.canonicalNodes.id, oldNodeId));
  await recordUserGraphOverride(dbCtx.db, {
    projectId,
    overrideKind: 'rename_node',
    targetNodeId: oldNodeId,
    payload: { newName: 'East Alley Research Site' },
    reason: 'Name confirmed in field notes',
  });

  const router = new MockModelRouter();
  router.embedTexts = async (texts) => ({
    modelId: 'shared-model-name',
    embeddingSpaceId: 'current-provider',
    vectors: texts.map((text) => text.includes('Orchard irrigation canal') ? [] : unitVector),
  });
  const names = ['Riverside Footpath', 'New Promenade', 'East Alley Corner', 'Orchard irrigation canal'];
  router.onSchema('kg_extraction_batch', () => ({
    mentions: names.map((name, idx) => ({
      mentionTempId: `mention-${idx}`,
      sliceId: 'SLC-01',
      surfaceName: name,
      canonicalName: name,
      aliases: [],
      entityTypeId: 'ET-PLACE',
      matchedExistingNodeId: null,
      description: `Field reference to ${name}`,
      excerpt: name,
      confidence: 0.95,
      rationale: 'Observed place label',
    })),
    observedTriples: [],
  }));

  const result = await kgExtractorResolverSkill.run({ mode: 'full' }, {
    db: dbCtx.db,
    blobStorage: new InMemoryBlobStorage(),
    modelRouter: router,
    projectId,
  });
  const mentions = new Map(result.workspace.mentions.map((mention) => [mention.excerpt, mention.canonicalNodeId]));
  const riversideId = mentions.get('Riverside Footpath');
  assert.ok(riversideId && riversideId !== oldNodeId);
  assert.equal(mentions.get('New Promenade'), riversideId);
  assert.equal(mentions.get('East Alley Corner'), oldNodeId);
  assert.equal(result.workspace.canonicalNodes?.find((node) => node.id === oldNodeId)?.canonicalName, 'East Alley Research Site');

  const rows = await dbCtx.db.select().from(schema.canonicalNodes);
  const spaceById = new Map(rows.map((row) => [row.id, row.embeddingSpaceId]));
  assert.equal(spaceById.get(oldNodeId), 'previous-provider');
  assert.equal(spaceById.get(riversideId), 'current-provider');
  assert.equal(spaceById.get(mentions.get('Orchard irrigation canal')!), DETERMINISTIC_EMBEDDING_SPACE_ID);
});
