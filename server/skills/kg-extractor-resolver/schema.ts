import { z } from 'zod';
import type { StudioState } from '../../../src/domain/workspace';

// --- Skill Module Input & Output Schemas ---

export const KgExtractorInputSchema = z.object({
  mode: z.enum(['full', 'incremental']).optional(),
  resume: z.boolean().optional(),
  entityTypeIds: z.array(z.string()).nullable().optional(),
  relationTypeIds: z.array(z.string()).nullable().optional(),
  sliceIds: z.array(z.string()).nullable().optional(),
  messageId: z.string().nullable().optional(),
  batchTimeoutMs: z.number().int().positive().nullable().optional(),
  maxBatchRetries: z.number().int().min(0).max(5).nullable().optional(),
  retryBaseDelayMs: z.number().int().min(0).nullable().optional(),
  targetBatchSize: z.number().int().positive().nullable().optional(),
});
export type KgExtractorInput = z.infer<typeof KgExtractorInputSchema>;

export const PageUpdateNoticeSchema = z.object({
  stage: z.enum(['sources', 'ontology', 'studio', 'synthesis']),
  summary: z.string(),
});

export const AgentActionChipSchema = z.object({
  id: z.string(),
  label: z.string(),
  actionType: z.enum([
    'focus_theme',
    'apply_lens',
    'goto_stage',
    'inspect_slice',
    'inspect_source',
    'approve_lead',
    'generate_artifact',
    'open_add_source',
    'open_model_setup',
    'induce_lenses',
  ]),
  payload: z.string(),
});

export const KgExtractorOutputSchema = z.object({
  mode: z.enum(['full', 'incremental']),
  canonicalNodesCreated: z.number().int(),
  canonicalNodesMerged: z.number().int(),
  mentionsInserted: z.number().int(),
  insertedMentionCount: z.number().int(),
  observedTriplesInserted: z.number().int(),
  insertedTripleCount: z.number().int(),
  canonicalNodeIds: z.array(z.string()),
  upsertedNodeIds: z.array(z.string()),
  observedTripleIds: z.array(z.string()),
  batchesTotal: z.number().int().nonnegative().optional(),
  batchesSucceeded: z.number().int().nonnegative().optional(),
  batchesFailed: z.number().int().nonnegative().optional(),
  partialSuccess: z.boolean().optional(),
  mutated: z.boolean().optional(),
  retainedBaseline: z.boolean().optional(),
  outcomeStatus: z.enum(['created_or_updated', 'retained_base', 'no_output']).optional(),
  warnings: z.array(z.string()).optional(),
  replyText: z.string(),
  pageUpdate: PageUpdateNoticeSchema,
  actions: z.array(AgentActionChipSchema),
  skillRunId: z.string(),
  workspace: z.custom<StudioState>((v) => Boolean(v && typeof v === 'object')),
});
export type KgExtractorOutput = z.infer<typeof KgExtractorOutputSchema>;

// --- Strict LLM Structured Output Schemas (.nullable() ONLY, ZERO .optional()/.default()) ---

export const LlmExtractedMentionSchema = z.object({
  mentionTempId: z.string(),
  sliceId: z.string(),
  surfaceName: z.string(),
  canonicalName: z.string(),
  aliases: z.array(z.string()),
  entityTypeId: z.string(),
  matchedExistingNodeId: z.string().nullable(),
  description: z.string(),
  excerpt: z.string(),
  confidence: z.number(),
  rationale: z.string(),
});
export type LlmExtractedMention = z.infer<typeof LlmExtractedMentionSchema>;

export const LlmExtractedObservedTripleSchema = z.object({
  fromRef: z.string(),
  toRef: z.string(),
  relationTypeId: z.string(),
  sliceIds: z.array(z.string()),
  evidenceNote: z.string(),
  confidence: z.number(),
});
export type LlmExtractedObservedTriple = z.infer<typeof LlmExtractedObservedTripleSchema>;

export const KgExtractionBatchLlmSchema = z.object({
  mentions: z.array(LlmExtractedMentionSchema),
  observedTriples: z.array(LlmExtractedObservedTripleSchema),
});
export type KgExtractionBatchLlmResult = z.infer<typeof KgExtractionBatchLlmSchema>;
