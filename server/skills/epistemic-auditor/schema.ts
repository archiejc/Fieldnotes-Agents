import { z } from 'zod';
import type { StudioState } from '../../../src/domain/workspace';
import { AgentActionChipSchema, EvidenceGapActionSchema, PageUpdateNoticeSchema } from '../shared';

export { AgentActionChipSchema, EvidenceGapActionSchema, PageUpdateNoticeSchema };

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

// Strict LLM schemas: .nullable() ONLY, zero .optional()/.default()
export const LlmInferredEpistemicTripleSchema = z.object({
  edgeNature: z.enum(['tension', 'hypothesis']),
  fromNodeId: z.string(), toNodeId: z.string(), relationTypeId: z.string(),
  sliceIds: z.array(z.string()), evidenceNote: z.string(), judgmentReason: z.string(), confidence: z.number(),
});
export type LlmInferredEpistemicTriple = z.infer<typeof LlmInferredEpistemicTripleSchema>;

export const LlmDiagnosedGapSchema = z.object({
  gapKind: z.enum(['isolated_claim', 'broken_chain', 'unreviewed_lead']),
  label: z.string(), detail: z.string(),
  actionType: z.enum(['ingest_preset', 'open_add_source', 'review_lead']),
  suggestedPresetId: z.string().nullable(), relatedNodeOrEdgeId: z.string().nullable(),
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
