import { z } from 'zod';
import type { StudioState } from '../../../src/domain/workspace';

// --- Skill Module Input & Output Schemas ---

export const EvidenceGapActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string(),
  actionType: z.enum(['ingest_preset', 'open_add_source', 'review_lead']),
  payload: z.string(),
});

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

export const EpistemicAuditorInputSchema = z.object({
  prompt: z.string().nullable().optional(),
  focusItemId: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
  readOnly: z.boolean().optional(),
});
export type EpistemicAuditorInput = z.infer<typeof EpistemicAuditorInputSchema>;

export const EpistemicAuditorOutputSchema = z.object({
  tensionsInferred: z.number().int(),
  tensionCount: z.number().int(),
  hypothesesInferred: z.number().int(),
  hypothesisCount: z.number().int(),
  inferredTripleIds: z.array(z.string()),
  isolatedClaimNodeIds: z.array(z.string()),
  brokenChainNotes: z.array(z.string()),
  evidenceGaps: z.array(EvidenceGapActionSchema),
  replyText: z.string(),
  pageUpdate: PageUpdateNoticeSchema,
  actions: z.array(AgentActionChipSchema),
  skillRunId: z.string(),
  workspace: z.custom<StudioState>((v) => Boolean(v && typeof v === 'object')),
});
export type EpistemicAuditorOutput = z.infer<typeof EpistemicAuditorOutputSchema>;

// --- Strict LLM Structured Output Schemas (.nullable() ONLY, ZERO .optional()/.default()) ---

export const LlmInferredEpistemicTripleSchema = z.object({
  edgeNature: z.enum(['tension', 'hypothesis']),
  fromNodeId: z.string(),
  toNodeId: z.string(),
  relationTypeId: z.string(),
  sliceIds: z.array(z.string()),
  evidenceNote: z.string(),
  judgmentReason: z.string(),
  confidence: z.number(),
});
export type LlmInferredEpistemicTriple = z.infer<typeof LlmInferredEpistemicTripleSchema>;

export const LlmDiagnosedGapSchema = z.object({
  gapKind: z.enum(['isolated_claim', 'broken_chain', 'unreviewed_lead']),
  label: z.string(),
  detail: z.string(),
  actionType: z.enum(['ingest_preset', 'open_add_source', 'review_lead']),
  suggestedPresetId: z.string().nullable(),
  relatedNodeOrEdgeId: z.string().nullable(),
});
export type LlmDiagnosedGap = z.infer<typeof LlmDiagnosedGapSchema>;

export const EpistemicAuditLlmSchema = z.object({
  inferredTriples: z.array(LlmInferredEpistemicTripleSchema),
  isolatedClaimNodeIds: z.array(z.string()),
  brokenChainNotes: z.array(z.string()),
  evidenceGaps: z.array(LlmDiagnosedGapSchema),
  replyText: z.string(),
});
export type EpistemicAuditLlmResult = z.infer<typeof EpistemicAuditLlmSchema>;
