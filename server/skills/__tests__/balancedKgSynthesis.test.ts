import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import { eq } from 'drizzle-orm';
import type {
  BuildKnowledgeGraphResponse,
  ModelNotConfiguredHttpError,
  SidekickSseEvent,
} from '../../../src/domain/apiTypes';
import type { SourceAnchorKind } from '../../../src/domain/data';
import { deriveKnowledgeGraph } from '../../../src/domain/workspace';
import { createDatabase, type AppDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import {
  computeDeterministicTextEmbedding768,
  DETERMINISTIC_EMBEDDING_SPACE_ID,
} from '../../db/seedCase04';
import {
  createBlankProject,
  hydrateWorkspaceState,
  ProjectNotFoundError,
} from '../../db/workspaceHydrator';
import {
  buildAgentSystemPrompt,
  CLI_HARNESS_RUNTIME_LABELS,
  detectStage03KgBuildIntent,
  isCliHarnessProviderKind,
} from '../../orchestrator/agentHarness';
import { createSidekickOrchestrator } from '../../orchestrator/sidekickOrchestrator';
import { createOntologyAndGraphRouter } from '../../routes/ontologyAndGraph';
import { HttpRequestError } from '../../routes/projects';
import type { BlobPutInput, BlobStorageAdapter } from '../../storage/blobStorage';
import {
  buildSourceCoverageManifest,
  classifySliceModalityBucket,
  orderGraphItemsBalancedAcrossSources,
  partitionBalancedKgBatches,
  sampleSlicesBalancedAcrossSources,
} from '../balancedSampler';
import { groundedSynthesizerSkill } from '../grounded-synthesizer/handler';
import { kgExtractorResolverSkill } from '../kg-extractor-resolver/handler';
import { ontologyArchitectSkill } from '../ontology-architect/handler';
import { createSkillRegistry } from '../registry';
import {
  ModelNotConfiguredError,
  type ModelOnboardingStatus,
  type ModelRouterInterface,
  type SkillExecutionContext,
  type StructuredGenerateInput,
  type TaskModelSlot,
} from '../types';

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
      throw new Error(`Blob not found: ${projectId}/${blobKey}`);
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

type AsyncStructuredResponder = (
  input: StructuredGenerateInput<any>,
  callIndexForSchema: number,
) => unknown | Promise<unknown>;

class ProgrammableMockModelRouter implements ModelRouterInterface {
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
  private readonly schemaCallCounts = new Map<string, number>();
  private readonly handlers = new Map<string, AsyncStructuredResponder>();
  public providerId = 'mock-balanced-provider';
  public modelId = 'mock-balanced-model';

  onSchema(schemaName: string, responder: AsyncStructuredResponder): void {
    this.handlers.set(schemaName, responder);
  }

  resetCallCounts(): void {
    this.structuredCallLog = [];
    this.schemaCallCounts.clear();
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
        summary: 'Compliant API and CLI channels.',
        prohibitedChannelWarning: 'Do not wrap raw consumer OAuth tokens.',
        recommendedChannels: ['Google AI Studio', 'Vertex AI ADC'],
      },
    };
  }

  async generateStructured<T>(
    input: StructuredGenerateInput<T>,
  ): Promise<{ data: T; providerId: string; modelId: string }> {
    if (!this.configuredSlots.has(input.slot)) {
      throw new ModelNotConfiguredError(input.slot);
    }
    const prevCount = this.schemaCallCounts.get(input.schemaName) ?? 0;
    const callIdx = prevCount + 1;
    this.schemaCallCounts.set(input.schemaName, callIdx);

    this.structuredCallLog.push({
      slot: input.slot,
      schemaName: input.schemaName,
      userPrompt: input.userPrompt,
    });

    const responder = this.handlers.get(input.schemaName);
    if (!responder) {
      throw new Error(`No mock handler registered for schema "${input.schemaName}"`);
    }

    const rawCandidate = await responder(input, callIdx);
    const parsed = input.outputSchema.parse(rawCandidate);
    return {
      data: parsed,
      providerId: this.providerId,
      modelId: this.modelId,
    };
  }

  async embedTexts(
    texts: string[],
  ): Promise<{ vectors: number[][]; modelId: string; embeddingSpaceId: string }> {
    return {
      vectors: texts.map((t) => computeDeterministicTextEmbedding768(t)),
      modelId: 'deterministic-hash-768-v1',
      embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
    };
  }
}

const SIX_PAPER_TITLES = [
  'Paper 01: Multi-Agent Retrieval Architectures',
  'Paper 02: Calibration Under Domain Shift',
  'Paper 03: Graph-Grounded Verification Pipelines',
  'Paper 04: Table & Formula Parsing Benchmarks',
  'Paper 05: Epistemic Conflict Detection in Corpora',
  'Paper 06: Human-in-the-Loop Ontology Governance',
] as const;

// Sums to exactly 243 slices across 6 sources (50 + 45 + 40 + 38 + 36 + 34 = 243)
const SIX_PAPER_SLICE_COUNTS = [50, 45, 40, 38, 36, 34] as const;

async function seedSixPaper243SliceProject(db: AppDatabase): Promise<{
  projectId: string;
  sourceIds: string[];
  sliceIds: string[];
}> {
  const created = await createBlankProject(db, {
    title: 'Six-Paper Cross-Source Corpus (243 Slices)',
    description: 'Regression corpus with 6 papers and 243 multi-anchor slices.',
  });
  const projectId = created.project.id;
  const sourceIds: string[] = [];
  const sliceIds: string[] = [];

  const anchorKinds: SourceAnchorKind[] = ['paragraph', 'table', 'formula', 'figure'];

  let globalSliceOrder = 0;
  for (let pIdx = 0; pIdx < SIX_PAPER_TITLES.length; pIdx++) {
    const srcId = `${projectId}-SRC-P${pIdx + 1}`;
    const title = SIX_PAPER_TITLES[pIdx]!;
    const count = SIX_PAPER_SLICE_COUNTS[pIdx]!;
    sourceIds.push(srcId);

    await db.insert(schema.sources).values({
      id: srcId,
      projectId,
      title,
      filename: `paper_0${pIdx + 1}.pdf`,
      modality: 'document',
      included: true,
      isStagedPreset: false,
      meta: `PDF · ${count} slices`,
      summary: `Empirical findings from ${title}.`,
      dateRecorded: '2026-03-01',
      ingestStatus: 'ready',
      sortOrder: pIdx,
    });

    const anchorValues: Array<typeof schema.sourceAnchors.$inferInsert> = [];
    const sliceValues: Array<typeof schema.dataSlices.$inferInsert> = [];

    for (let sIdx = 0; sIdx < count; sIdx++) {
      const kind = anchorKinds[sIdx % anchorKinds.length]!;
      const ancId = `${srcId}-ANC-${sIdx + 1}`;
      const slcId = `${srcId}-SLC-${sIdx + 1}`;
      sliceIds.push(slcId);

      const structuredPayloadJson =
        kind === 'table'
          ? { markdownTable: `| Metric | P${pIdx + 1} |\n| --- | --- |\n| F1 | 0.${80 + (sIdx % 19)} |` }
          : kind === 'formula'
            ? { latex: `\\mathcal{L}_{${pIdx + 1},${sIdx + 1}} = \\sum_i w_i x_i` }
            : kind === 'figure'
              ? { figureCaption: `Figure ${sIdx + 1} in ${title}` }
              : null;

      anchorValues.push({
        id: ancId,
        projectId,
        sourceId: srcId,
        anchorKind: kind,
        pageNo: Math.floor(sIdx / 4) + 1,
        locator: `p.${Math.floor(sIdx / 4) + 1} · ${kind} #${sIdx + 1}`,
        rawText: `[${title}] (${kind}) Empirical claim ${sIdx + 1} linking System_P${pIdx + 1} to Benchmark_B${(pIdx % 3) + 1}.`,
        structuredPayloadJson,
        sortOrder: sIdx,
      });

      sliceValues.push({
        id: slcId,
        projectId,
        sourceId: srcId,
        anchorId: ancId,
        method: 'text_span',
        locator: `p.${Math.floor(sIdx / 4) + 1} · ${kind} #${sIdx + 1}`,
        headline: `P${pIdx + 1} ${kind.toUpperCase()} Claim #${sIdx + 1}`,
        summary: `${title} reports System_P${pIdx + 1} performance on Benchmark_B${(pIdx % 3) + 1}.`,
        rawQuote: `System_P${pIdx + 1} evaluated on Benchmark_B${(pIdx % 3) + 1} (${kind} #${sIdx + 1}).`,
        focused: true,
        isStagedPreset: false,
        embedding: computeDeterministicTextEmbedding768(`${title} ${kind} ${sIdx + 1}`),
        embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
        sortOrder: globalSliceOrder++,
      });
    }

    await db.insert(schema.sourceAnchors).values(anchorValues);
    await db.insert(schema.dataSlices).values(sliceValues);
  }

  return { projectId, sourceIds, sliceIds };
}

function registerStandardSixPaperMockHandlers(router: ProgrammableMockModelRouter): void {
  router.onSchema('ontology_induction', () => ({
    sharedEntityTypes: [
      {
        key: 'method_system',
        name: 'MethodSystem',
        color: 'teal',
        description: 'Proposed model or retrieval architecture across the 6 papers.',
        examples: 'System_P1, System_P6',
      },
      {
        key: 'evaluation_benchmark',
        name: 'EvaluationBenchmark',
        color: 'lapis',
        description: 'Shared evaluation dataset or metric suite.',
        examples: 'Benchmark_B1, Benchmark_B2',
      },
    ],
    sharedRelationTypes: [
      {
        key: 'evaluated_on',
        name: 'EVALUATED_ON',
        label: 'evaluated on',
        fromEntityKey: 'method_system',
        toEntityKey: 'evaluation_benchmark',
        description: 'MethodSystem is evaluated on EvaluationBenchmark.',
        isSymmetric: false,
      },
      {
        key: 'conflicts_on_benchmark',
        name: 'CONFLICTS_ON_BENCHMARK',
        label: 'conflicts on',
        fromEntityKey: 'method_system',
        toEntityKey: 'evaluation_benchmark',
        description: 'Cross-paper tension or conflicting benchmark protocol.',
        isSymmetric: false,
      },
    ],
    lenses: [
      {
        slug: 'architecture-benchmark',
        name: 'Architecture & Benchmark Lens',
        shortLabel: 'ArchBench',
        tagline: 'Compares systems and benchmarks across all 6 papers.',
        description: 'Full cross-paper projection.',
        entityMemberships: [
          { entityKey: 'method_system', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'evaluation_benchmark', overrideName: null, overrideDescription: null, overrideExamples: null },
        ],
        relationMemberships: [
          { relationKey: 'evaluated_on', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'conflicts_on_benchmark', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
      {
        slug: 'empirical-metrics',
        name: 'Empirical Metrics Lens',
        shortLabel: 'Metrics',
        tagline: 'Foregrounds quantitative table and formula evidence.',
        description: 'Focuses on benchmark comparisons.',
        entityMemberships: [
          { entityKey: 'method_system', overrideName: 'Evaluated Model', overrideDescription: null, overrideExamples: null },
          { entityKey: 'evaluation_benchmark', overrideName: null, overrideDescription: null, overrideExamples: null },
        ],
        relationMemberships: [
          { relationKey: 'evaluated_on', overrideName: null, overrideLabel: 'measured on', overrideDescription: null },
          { relationKey: 'conflicts_on_benchmark', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
      {
        slug: 'governance-synthesis',
        name: 'Governance & Synthesis Lens',
        shortLabel: 'Governance',
        tagline: 'Tracks cross-source consistency and verification.',
        description: 'Highlights cross-paper validation links.',
        entityMemberships: [
          { entityKey: 'method_system', overrideName: null, overrideDescription: null, overrideExamples: null },
          { entityKey: 'evaluation_benchmark', overrideName: null, overrideDescription: null, overrideExamples: null },
        ],
        relationMemberships: [
          { relationKey: 'evaluated_on', overrideName: null, overrideLabel: null, overrideDescription: null },
          { relationKey: 'conflicts_on_benchmark', overrideName: null, overrideLabel: null, overrideDescription: null },
        ],
      },
    ],
    recommendedActiveLensSlug: 'architecture-benchmark',
    replyText: 'Induced 3 cross-paper lenses across all 6 sources.',
  }));

  router.onSchema('ontology_evolution', (input) => {
    const etMatch = input.userPrompt.match(/^-\s+\[([^\]]+)\]\s+MethodSystem/m);
    const fromId = etMatch?.[1] ?? 'MethodSystem';
    return {
      newEntityTypes: [
        {
          key: 'failure_mode',
          name: 'FailureMode',
          color: 'crimson',
          description: 'Cross-paper failure or calibration degradation mode.',
          examples: 'Domain shift miscalibration',
        },
      ],
      newRelationTypes: [
        {
          name: 'EXHIBITS_FAILURE',
          label: 'exhibits',
          fromRef: fromId,
          toRef: 'failure_mode',
          description: 'MethodSystem exhibits FailureMode.',
          isSymmetric: false,
        },
      ],
      replyText: 'Added FailureMode dimension.',
    };
  });

  router.onSchema('kg_extraction_batch', (input, batchCallNo) => {
    const sliceMatches = Array.from(
      input.userPrompt.matchAll(/^-\s+Slice\s+\[([^\]]+)\]\s+\(sourceId=([^,]+)/gm),
    );
    const etSection = input.userPrompt.split('Target Relation Types')[0] ?? input.userPrompt;
    const etIds = Array.from(etSection.matchAll(/^-\s+\[([^\]]+)\]\s+/gm)).map((m) => m[1]!);
    const relSection =
      input.userPrompt.split('Target Relation Types')[1]?.split('Existing Surviving Canonical Nodes')[0] ?? '';
    const relIds = Array.from(relSection.matchAll(/^-\s+\[([^\]]+)\]\s+/gm)).map((m) => m[1]!);

    const methodEtId = etIds[0]!;
    const benchEtId = etIds[1] ?? etIds[0]!;
    const relId = relIds[0]!;

    // Extract one MethodSystem + Benchmark mention & observed triple per distinct source represented in this batch
    const seenSources = new Set<string>();
    const mentions: Array<Record<string, unknown>> = [];
    const observedTriples: Array<Record<string, unknown>> = [];

    for (const m of sliceMatches) {
      const sliceId = m[1]!.trim();
      const sourceId = m[2]!.trim();
      if (seenSources.has(sourceId)) continue;
      seenSources.add(sourceId);

      const paperTag = sourceId.split('-').pop() ?? `S${batchCallNo}`;
      const sysTempId = `m_sys_${paperTag}_b${batchCallNo}`;
      const benchTempId = `m_bench_${paperTag}_b${batchCallNo}`;

      mentions.push(
        {
          mentionTempId: sysTempId,
          sliceId,
          surfaceName: `System_${paperTag}`,
          canonicalName: `System_${paperTag}`,
          aliases: [`${paperTag}_Architecture`],
          entityTypeId: methodEtId,
          matchedExistingNodeId: null,
          description: `Primary system proposed in ${paperTag}.`,
          excerpt: `System_${paperTag} evaluated in ${sliceId}.`,
          confidence: 0.94,
          rationale: 'Grounded method mention.',
        },
        {
          mentionTempId: benchTempId,
          sliceId,
          surfaceName: `Benchmark_${paperTag}`,
          canonicalName: `Benchmark_${paperTag}`,
          aliases: [],
          entityTypeId: benchEtId,
          matchedExistingNodeId: null,
          description: `Evaluation suite reported in ${paperTag}.`,
          excerpt: `Benchmark_${paperTag} metrics in ${sliceId}.`,
          confidence: 0.92,
          rationale: 'Grounded benchmark mention.',
        },
      );

      if (relId) {
        observedTriples.push({
          fromRef: sysTempId,
          toRef: benchTempId,
          relationTypeId: relId,
          sliceIds: [sliceId],
          evidenceNote: `System_${paperTag} evaluated on Benchmark_${paperTag} (${sliceId}).`,
          confidence: 0.93,
        });
      }
    }

    return { mentions, observedTriples };
  });

  router.onSchema('epistemic_audit', (input) => {
    const nodeSection =
      input.userPrompt.split('Governed Canonical Nodes')[1]?.split('Available Directed Relation Types')[0] ?? '';
    const nodeLines = Array.from(
      nodeSection.matchAll(/^-\s+\[([^\]]+)\]\s+"([^"]+)"\s+\(type=([^,)]+)/gm),
    );
    const relSection =
      input.userPrompt.split('Available Directed Relation Types')[1]?.split('Existing Governed Edges')[0] ?? '';
    const relMatches = Array.from(
      relSection.matchAll(/^-\s+\[([^\]]+)\]\s+([^\s(]+)\s+\("[^"]+"\):\s+([^\s]+)\s+->\s+([^\s[]+)/gm),
    );
    const conflictRel =
      relMatches.find((m) => /CONFLICT|CONTRADICT|TENSION/i.test(m[2] ?? '')) ?? relMatches[0];
    const sliceSection = input.userPrompt.split('Focused Empirical Slices')[1] ?? '';
    const promptSliceIds = Array.from(sliceSection.matchAll(/^-\s+\[([^\]]+)\]/gm)).map(
      (m) => m[1]!,
    );

    const inferredTriples: Array<Record<string, unknown>> = [];
    if (conflictRel && promptSliceIds.length >= 2) {
      const [, relId, , fromType, toType] = conflictRel;
      const fromNode = nodeLines.find((n) => n[3] === fromType);
      const toNode = nodeLines.find((n) => n[3] === toType && n[1] !== fromNode?.[1]);
      if (fromNode && toNode) {
        inferredTriples.push({
          edgeNature: 'tension',
          fromNodeId: fromNode[1]!,
          toNodeId: toNode[1]!,
          relationTypeId: relId!,
          sliceIds: promptSliceIds.slice(0, 2),
          evidenceNote: `Cross-paper metric discrepancy between ${fromNode[2]} and ${toNode[2]}.`,
          judgmentReason: 'Divergent evaluation protocols across corpora.',
          confidence: 0.81,
        });
      }
    }

    return {
      inferredTriples,
      isolatedClaimNodeIds: [],
      brokenChainNotes: [],
      evidenceGaps: [],
      replyText: 'Audited cross-paper tensions across all 6 sources.',
    };
  });

  router.onSchema('deliverable_synthesis', (input) => {
    const nodeSection = input.userPrompt.split('[SOLID OBSERVED FACTS]')[0] ?? input.userPrompt;
    const nodeIds = Array.from(nodeSection.matchAll(/^-\s+\[([^\]]+)\]\s+"/gm)).map((m) => m[1]!);
    const edgeIds = Array.from(
      input.userPrompt.matchAll(/^-\s+\[(rel-[^\]]+|REL-[^\]]+|TR-[^\]]+)\]/gm),
    ).map((m) => m[1]!);

    return {
      title: 'Six-Paper Balanced Cross-Source Synthesis',
      sections: [
        {
          heading: '1. Cross-Paper Systems & Benchmarks',
          takeaway: 'Synthesizes findings across all 6 papers.',
          body: 'Grounded empirical comparison spanning P1 through P6 with contested cross-source discrepancies.',
          citedNodeIds: nodeIds.slice(0, 6),
          citedEdgeIds: edgeIds.slice(0, 6),
        },
      ],
      evidenceGaps: [],
      replyText: 'Synthesized balanced cross-paper deliverable.',
    };
  });
}

test('1. Stratified round-robin sampling, modality rotation, manifest & adaptive batching across 6 sources / 243 slices', async () => {
  const dbCtx = await createDatabase({ inMemory: true });
  try {
    const { projectId, sourceIds } = await seedSixPaper243SliceProject(dbCtx.db);

    const [sources, anchors, slices] = await Promise.all([
      dbCtx.db.select().from(schema.sources).where(eq(schema.sources.projectId, projectId)),
      dbCtx.db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.projectId, projectId)),
      dbCtx.db.select().from(schema.dataSlices).where(eq(schema.dataSlices.projectId, projectId)),
    ]);
    assert.equal(sources.length, 6);
    assert.equal(slices.length, 243);

    const anchorsById = new Map(anchors.map((a) => [a.id, a]));

    // 1a. sampleSlicesBalancedAcrossSources(maxSlices=48) gives every one of the 6 papers exactly 8 slices
    //     and rotates across all 4 document modalities (text, table, formula, figure) inside each paper!
    const sampled48 = sampleSlicesBalancedAcrossSources({
      slices,
      sources,
      maxSlices: 48,
      anchorsById,
    });
    assert.equal(sampled48.length, 48);

    // First 6 sampled slices MUST cover all 6 distinct sources in round-robin order
    assert.deepEqual(
      sampled48.slice(0, 6).map((s) => s.sourceId),
      sourceIds,
    );

    for (const srcId of sourceIds) {
      const fromSrc = sampled48.filter((s) => s.sourceId === srcId);
      assert.equal(fromSrc.length, 8, `Source ${srcId} must get 8 slices in a 48-slice sample`);
      const buckets = new Set(
        fromSrc.map((sl) =>
          classifySliceModalityBucket(
            sl,
            sources.find((s) => s.id === srcId),
            anchorsById.get(sl.anchorId),
          ),
        ),
      );
      assert.deepEqual(
        Array.from(buckets).sort(),
        ['figure', 'formula', 'table', 'text'],
        `Source ${srcId} sample must rotate across text, table, formula, and figure`,
      );
    }

    // 1b. Guaranteed minimum coverage when maxSlices < activeSourceCount (effectiveLimit = Math.max(maxSlices, activeSourceCount))
    const sampledTiny = sampleSlicesBalancedAcrossSources({
      slices,
      sources,
      maxSlices: 3,
      anchorsById,
    });
    assert.equal(sampledTiny.length, 6);
    assert.equal(new Set(sampledTiny.map((s) => s.sourceId)).size, 6);

    // 1c. Determinism check: identical inputs produce identical slice ordering
    const sampled48Repeat = sampleSlicesBalancedAcrossSources({
      slices,
      sources,
      maxSlices: 48,
      anchorsById,
    });
    assert.deepEqual(
      sampled48.map((s) => s.id),
      sampled48Repeat.map((s) => s.id),
    );

    // 1d. buildSourceCoverageManifest outputs compact 1-line-per-source inventory for 100% of 6 sources
    const manifest = buildSourceCoverageManifest(sources, slices, { anchorsById });
    const manifestLines = manifest.split('\n');
    assert.equal(manifestLines.length, 6);
    for (let i = 0; i < SIX_PAPER_TITLES.length; i++) {
      assert.ok(manifest.includes(sourceIds[i]!));
      assert.ok(manifest.includes(SIX_PAPER_TITLES[i]!));
      assert.ok(manifest.includes(`slices=${SIX_PAPER_SLICE_COUNTS[i]}`));
      assert.match(manifestLines[i]!, /text=\d+, table=\d+, formula=\d+, figure=\d+/);
    }

    // 1e. partitionBalancedKgBatches builds <= 10 cross-source interleaved batches (~28-36 slices/batch) for 243 slices
    const batches = partitionBalancedKgBatches(slices, { sources, anchorsById });
    assert.ok(batches.length <= 10, `Expected <= 10 batches for 243 slices, got ${batches.length}`);
    assert.equal(batches.reduce((acc, b) => acc + b.length, 0), 243);
    const allBatchedIds = new Set(batches.flatMap((b) => b.map((s) => s.id)));
    assert.equal(allBatchedIds.size, 243);

    for (let bIdx = 0; bIdx < batches.length; bIdx++) {
      const b = batches[bIdx]!;
      assert.ok(
        b.length >= 28 && b.length <= 36,
        `Batch ${bIdx + 1} size ${b.length} should be in [28, 36]`,
      );
      const distinctSourcesInBatch = new Set(b.map((s) => s.sourceId));
      assert.equal(
        distinctSourcesInBatch.size,
        6,
        `Batch ${bIdx + 1} must interleave slices across all 6 papers`,
      );
    }
  } finally {
    await dbCtx.close();
  }
});

test('2. ontology-architect & grounded-synthesizer prompts include ALL 6 sources (no earliest-source truncation)', async () => {
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new ProgrammableMockModelRouter();
  registerStandardSixPaperMockHandlers(router);

  try {
    const { projectId, sourceIds } = await seedSixPaper243SliceProject(dbCtx.db);
    const ctx: SkillExecutionContext = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: router,
      projectId,
    };

    // 2a. ontology-architect (induce_lenses) includes all 6 papers in manifest AND sampled slices
    const induced = await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);
    assert.equal(induced.lenses.length, 3);

    const induceCall = router.structuredCallLog.find((c) => c.schemaName === 'ontology_induction');
    assert.ok(induceCall);
    for (let i = 0; i < SIX_PAPER_TITLES.length; i++) {
      assert.ok(
        induceCall.userPrompt.includes(sourceIds[i]!),
        `ontology_induction prompt missing source ID ${sourceIds[i]}`,
      );
      assert.ok(
        induceCall.userPrompt.includes(SIX_PAPER_TITLES[i]!),
        `ontology_induction prompt missing paper title ${SIX_PAPER_TITLES[i]}`,
      );
      // Verify at least 1 slice from each paper (`- [${srcId}-SLC-...`) is present in the sampled slice block
      assert.ok(
        induceCall.userPrompt.includes(`- [${sourceIds[i]}-SLC-`),
        `ontology_induction sampled slices missing slices from ${sourceIds[i]}`,
      );
    }

    // 2b. ontology-architect (evolve_dimension) ALSO includes all 6 papers (no slice(0, 16) first-paper truncation)
    await ontologyArchitectSkill.run(
      { mode: 'evolve_dimension', prompt: 'Add FailureMode dimension across all papers' },
      ctx,
    );
    const evoCall = router.structuredCallLog.find((c) => c.schemaName === 'ontology_evolution');
    assert.ok(evoCall);
    for (let i = 0; i < SIX_PAPER_TITLES.length; i++) {
      assert.ok(
        evoCall.userPrompt.includes(`- [${sourceIds[i]}-SLC-`),
        `ontology_evolution sampled slices missing slices from ${sourceIds[i]}`,
      );
    }

    // 2c. Extract KG across all 6 papers, then run grounded-synthesizer and verify ALL 6 sources appear
    //     in manifest, source clusters, sampled slices, AND balanced node ordering!
    const kgOut = await kgExtractorResolverSkill.run({ mode: 'full' }, ctx);
    assert.ok(kgOut.canonicalNodesCreated >= 12);
    assert.ok(kgOut.observedTriplesInserted >= 6);

    const synthOut = await groundedSynthesizerSkill.run(
      { artifactKind: 'framework', prompt: 'Synthesize cross-paper architecture & benchmark framework' },
      ctx,
    );
    assert.ok(synthOut.artifact.groundedNodeCount > 0);

    const synthCall = router.structuredCallLog.find((c) => c.schemaName === 'deliverable_synthesis');
    assert.ok(synthCall);
    for (let i = 0; i < SIX_PAPER_TITLES.length; i++) {
      assert.ok(
        synthCall.userPrompt.includes(SIX_PAPER_TITLES[i]!),
        `deliverable_synthesis prompt missing paper title ${SIX_PAPER_TITLES[i]}`,
      );
      assert.ok(
        synthCall.userPrompt.includes(`Cluster [${sourceIds[i]}]`),
        `deliverable_synthesis prompt missing KG cluster for ${sourceIds[i]}`,
      );
      assert.ok(
        synthCall.userPrompt.includes(`- [${sourceIds[i]}-SLC-`),
        `deliverable_synthesis sampled slices missing slices from ${sourceIds[i]}`,
      );
    }

    // Verify orderGraphItemsBalancedAcrossSources interleaves across all 6 sources in the first 6 items
    const graph = deriveKnowledgeGraph(kgOut.workspace, true);
    const orderedNodes = orderGraphItemsBalancedAcrossSources(graph.nodes, kgOut.workspace.sources);
    const firstSixNodeSources = new Set(orderedNodes.slice(0, 6).flatMap((n) => n.sourceIds));
    assert.equal(firstSixNodeSources.size, 6);
  } finally {
    await dbCtx.close();
  }
});

test('3. POST /api/projects/:projectId/graph/build deterministically builds KG (including auto cold-start lens induction & error gates)', async () => {
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new ProgrammableMockModelRouter();
  const skillRegistry = createSkillRegistry();
  registerStandardSixPaperMockHandlers(router);

  const app = express();
  app.use('/api', express.json());
  app.use(
    '/api',
    createOntologyAndGraphRouter({
      db: dbCtx.db,
      blobStorage,
      modelRouter: router,
      skillRegistry,
    }),
  );
  app.use(
    '/api',
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof ModelNotConfiguredError) {
        void router.getOnboardingStatus().then((modelStatus) => {
          const payload: ModelNotConfiguredHttpError = {
            errorCode: 'MODEL_NOT_CONFIGURED',
            requiredSlot: err.slot,
            message: err.message,
            modelStatus,
          };
          res.status(428).json(payload);
        });
        return;
      }
      if (err instanceof HttpRequestError || err instanceof ProjectNotFoundError) {
        res.status(err.statusCode).json({
          errorCode: err.code,
          code: err.code,
          error: err.message,
          message: err.message,
        });
        return;
      }
      res.status(500).json({
        errorCode: 'INTERNAL_SERVER_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    },
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 3a. Missing project -> 404 PROJECT_NOT_FOUND
    const res404 = await fetch(`${origin}/api/projects/non-existent-proj/graph/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    });
    assert.equal(res404.status, 404);

    // 3b. Blank project with 0 focused slices -> 400 CURATE_FIRST_GATE
    const blank = await createBlankProject(dbCtx.db, { title: 'Empty Cold-Start Project' });
    const res400Gate = await fetch(`${origin}/api/projects/${blank.project.id}/graph/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    });
    assert.equal(res400Gate.status, 400);
    const gateBody = (await res400Gate.json()) as { errorCode: string };
    assert.equal(gateBody.errorCode, 'CURATE_FIRST_GATE');

    // 3c. Invalid mode -> 400 INVALID_BUILD_MODE
    const { projectId } = await seedSixPaper243SliceProject(dbCtx.db);
    const resInvalidMode = await fetch(`${origin}/api/projects/${projectId}/graph/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'bogus_mode' }),
    });
    assert.equal(resInvalidMode.status, 400);

    // 3d. Unconfigured slot -> 428 MODEL_NOT_CONFIGURED (zero DB mutation)
    router.configuredSlots.delete('fast_extract');
    const res428 = await fetch(`${origin}/api/projects/${projectId}/graph/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    });
    assert.equal(res428.status, 428);
    router.configuredSlots.add('fast_extract');

    // 3e. Cold-start project -> auto-induces lenses, builds KG across all 6 papers, runs epistemic audit, sets stage='studio'
    router.resetCallCounts();
    const resBuild = await fetch(`${origin}/api/projects/${projectId}/graph/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full', runEpistemicAudit: true }),
    });
    assert.equal(resBuild.status, 200);
    const payload = (await resBuild.json()) as BuildKnowledgeGraphResponse;

    assert.equal(payload.mode, 'full');
    assert.equal(payload.workspace.ontologyColdStart, false);
    assert.equal(payload.workspace.stage, 'studio');
    assert.equal((payload.workspace.lenses ?? []).length, 3);
    assert.ok(payload.canonicalNodesCreated >= 12);
    assert.ok(payload.mentionsInserted >= 12);
    assert.ok(payload.observedTriplesInserted >= 6);
    assert.ok((payload.tensionsInferred ?? 0) >= 1);
    assert.ok((payload.batchesTotal ?? 0) <= 10);
    assert.equal(payload.batchesFailed, 0);
    assert.equal(payload.partialSuccess, false);

    const derived = deriveKnowledgeGraph(payload.workspace, true);
    assert.ok(derived.nodes.length >= 12);
    assert.ok(derived.edges.length >= 6);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await dbCtx.close();
  }
});

test('4. kg-extractor-resolver <= 10 batches on 243 slices, transient timeout/503 retry recovery, and partial persistence survival', async () => {
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new ProgrammableMockModelRouter();
  registerStandardSixPaperMockHandlers(router);

  try {
    const { projectId } = await seedSixPaper243SliceProject(dbCtx.db);
    const ctx: SkillExecutionContext = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: router,
      projectId,
    };

    // Induce ontology first so project has entity & relation types
    await ontologyArchitectSkill.run({ mode: 'induce_lenses' }, ctx);

    // Override kg_extraction_batch handler to simulate:
    // - Batch 1: first attempt hangs past batchTimeoutMs (60ms), retry #1 succeeds!
    // - Batch 2: first attempt throws transient 503 Service Unavailable, retry #1 succeeds!
    // - Batch 4: ALL attempts (initial + 2 retries = 3 attempts) fail permanently with 503!
    // - Batches 3, 5..8: succeed immediately!
    const baseHandler = new ProgrammableMockModelRouter();
    registerStandardSixPaperMockHandlers(baseHandler);

    const attemptsByBatchMarker = new Map<string, number>();
    let totalBatchInvocations = 0;

    router.onSchema('kg_extraction_batch', async (input) => {
      totalBatchInvocations += 1;
      const firstSliceId =
        input.userPrompt.match(/^-\s+Slice\s+\[([^\]]+)\]/m)?.[1] ?? `unknown-${totalBatchInvocations}`;
      const attempt = (attemptsByBatchMarker.get(firstSliceId) ?? 0) + 1;
      attemptsByBatchMarker.set(firstSliceId, attempt);
      const distinctBatchNumber = attemptsByBatchMarker.size;

      if (distinctBatchNumber === 1 && attempt === 1) {
        // Simulate hang exceeding batchTimeoutMs (60ms)
        await new Promise<void>((resolve) => setTimeout(resolve, 140));
      }
      if (distinctBatchNumber === 2 && attempt === 1) {
        const err503 = Object.assign(new Error('503 Service Unavailable: upstream overloaded'), {
          status: 503,
        });
        throw err503;
      }
      if (distinctBatchNumber === 4) {
        throw Object.assign(new Error('503 Persistent batch 4 failure'), { status: 503 });
      }

      const delegated = await baseHandler.generateStructured(input);
      return delegated.data;
    });

    const out = await kgExtractorResolverSkill.run(
      {
        mode: 'full',
        batchTimeoutMs: 60,
        maxBatchRetries: 2,
        retryBaseDelayMs: 10,
      },
      ctx,
    );

    assert.ok((out.batchesTotal ?? 0) <= 10, `Expected <= 10 batches, got ${out.batchesTotal}`);
    assert.equal(out.batchesTotal, 8);
    assert.equal(out.batchesSucceeded, 7);
    assert.equal(out.batchesFailed, 1);
    assert.equal(out.partialSuccess, true);
    assert.equal(out.warnings?.length, 1);
    assert.match(out.warnings![0]!, /Batch 4\/8 failed/);

    // Verify retry counts: batch 1 took 2 attempts, batch 2 took 2 attempts, batch 4 took 3 attempts (initial + 2 retries)
    const attemptValues = Array.from(attemptsByBatchMarker.values());
    assert.equal(attemptValues[0], 2, 'Batch 1 should recover on retry #1 after timeout');
    assert.equal(attemptValues[1], 2, 'Batch 2 should recover on retry #1 after 503');
    assert.equal(attemptValues[3], 3, 'Batch 4 should exhaust initial + 2 retries');

    // Verify earlier & subsequent succeeded batches ARE persisted in DB!
    const persistedNodes = await dbCtx.db
      .select()
      .from(schema.canonicalNodes)
      .where(eq(schema.canonicalNodes.projectId, projectId));
    const persistedTriples = await dbCtx.db
      .select()
      .from(schema.relationTriples)
      .where(eq(schema.relationTriples.projectId, projectId));
    assert.ok(persistedNodes.length >= 12, 'Nodes from succeeded batches must survive in DB');
    assert.ok(persistedTriples.length >= 6, 'Triples from succeeded batches must survive in DB');
  } finally {
    await dbCtx.close();
  }
});

test('5. Stage 03 routing & CLI harness support invokes kg-extractor-resolver rather than curation-scoper or read-only epistemic-auditor', async () => {
  // 5a. CLI harness detection & labels cover all 5 CLI harness kinds
  for (const kind of [
    'antigravity_acp',
    'codex_cli',
    'claude_cli',
    'gemini_cli',
    'pi_cli',
  ] as const) {
    assert.equal(isCliHarnessProviderKind(kind), true);
    assert.ok(CLI_HARNESS_RUNTIME_LABELS[kind].length > 0);
  }
  assert.equal(isCliHarnessProviderKind('gemini_api'), false);

  // 5b. detectStage03KgBuildIntent recognizes EN & ZH KG build/extract/rebuild/populate requests
  for (const positivePrompt of [
    'build knowledge graph',
    'extract entities and relations',
    'rebuild graph',
    'one-click build knowledge graph',
    'populate the graph from focused slices',
    '构建知识图谱',
    '一键构建知识图谱',
    '生成知识图谱',
    '提取图谱',
    '重新建图',
    '从当前聚焦切片构建知识图谱',
    '能否帮我一键构建知识图谱？',
  ]) {
    assert.equal(
      detectStage03KgBuildIntent(positivePrompt, 'studio'),
      true,
      `Expected detectStage03KgBuildIntent=true for "${positivePrompt}"`,
    );
  }

  for (const negativePrompt of [
    'do not build the knowledge graph yet',
    '先不要构建知识图谱',
    'what contradictions exist in the graph?',
    '请问图谱里有哪些节点？',
    'filter slices to tables only',
    '只看表格切片',
    'generate contradictions report',
    '生成研究框架',
    'add an observed edge between System_P1 and Benchmark_P1',
  ]) {
    assert.equal(
      detectStage03KgBuildIntent(negativePrompt, 'studio'),
      false,
      `Expected detectStage03KgBuildIntent=false for "${negativePrompt}"`,
    );
  }

  // 5c. buildAgentSystemPrompt explicitly instructs calling run_kg_extractor_resolver and never misrouting to run_curation_scoper
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = new InMemoryBlobStorage();
  const router = new ProgrammableMockModelRouter();
  const skillRegistry = createSkillRegistry();
  registerStandardSixPaperMockHandlers(router);

  try {
    const { projectId } = await seedSixPaper243SliceProject(dbCtx.db);
    const coldWs = await hydrateWorkspaceState(dbCtx.db, projectId);
    const sysPrompt = buildAgentSystemPrompt(
      skillRegistry,
      coldWs,
      'studio',
      null,
      '一键构建知识图谱',
    );
    assert.match(sysPrompt, /run_kg_extractor_resolver/);
    assert.match(sysPrompt, /NEVER misroute KG build requests to `run_curation_scoper`/);
    assert.match(sysPrompt, /Active Turn Routing Override \(KG Build Intent Detected\)/);

    // 5d. Full SidekickOrchestrator Stage 03 turn with "一键构建知识图谱" (cold-start) and "重新建图" / "rebuild graph" (warm)
    //     calls kg-extractor-resolver and NEVER calls curation-scoper!
    const orchestrator = createSidekickOrchestrator({
      db: dbCtx.db,
      blobStorage,
      modelRouter: router,
      skillRegistry,
    });

    const runStage03Turn = async (prompt: string): Promise<SidekickSseEvent[]> => {
      const events: SidekickSseEvent[] = [];
      const validated = await orchestrator.validateRequest(projectId, {
        stage: 'studio',
        prompt,
      });
      await orchestrator.runStream({
        projectId,
        request: validated,
        emit: (event, data) => {
          events.push({ event, data } as SidekickSseEvent);
        },
      });
      return events;
    };

    // Cold-start Stage 03 prompt: "从当前聚焦切片一键构建知识图谱"
    const coldEvents = await runStage03Turn('从当前聚焦切片一键构建知识图谱');
    const coldPlan = coldEvents.find((e) => e.event === 'step_plan');
    assert.ok(coldPlan && coldPlan.event === 'step_plan');
    assert.deepEqual(coldPlan.data.skillChain, [
      'ontology-architect',
      'kg-extractor-resolver',
      'epistemic-auditor',
    ]);
    assert.equal(
      router.structuredCallLog.some((c) => c.schemaName === 'curation_scope_plan'),
      false,
      'curation-scoper must NEVER be invoked on Stage 03 KG build prompt',
    );
    const coldFinal = coldEvents.find((e) => e.event === 'message_final');
    assert.ok(coldFinal && coldFinal.event === 'message_final');
    assert.equal(coldFinal.data.workspace.stage, 'studio');
    assert.ok((coldFinal.data.workspace.canonicalNodes ?? []).length >= 12);

    // Warm Stage 03 prompts: "提取图谱", "重新建图", "rebuild graph"
    for (const warmPrompt of ['提取图谱', '重新建图', 'rebuild graph']) {
      router.resetCallCounts();
      const warmEvents = await runStage03Turn(warmPrompt);
      const warmPlan = warmEvents.find((e) => e.event === 'step_plan');
      assert.ok(warmPlan && warmPlan.event === 'step_plan', `Missing step_plan for "${warmPrompt}"`);
      assert.ok(
        warmPlan.data.skillChain.includes('kg-extractor-resolver'),
        `Expected skillChain for "${warmPrompt}" to include kg-extractor-resolver, got ${JSON.stringify(warmPlan.data.skillChain)}`,
      );
      assert.equal(
        warmPlan.data.skillChain.includes('curation-scoper'),
        false,
        `skillChain for "${warmPrompt}" must not include curation-scoper`,
      );
      assert.ok(
        router.structuredCallLog.some((c) => c.schemaName === 'kg_extraction_batch'),
        `Expected kg_extraction_batch execution for "${warmPrompt}"`,
      );
    }
  } finally {
    await dbCtx.close();
  }
});
