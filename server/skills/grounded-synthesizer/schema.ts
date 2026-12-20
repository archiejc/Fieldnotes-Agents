import { z } from 'zod';
import type { GeneratedArtifact } from '../../../src/domain/data';
import type { StudioState } from '../../../src/domain/workspace';
import { AgentActionChipSchema, DeliverableKindSchema, PageUpdateNoticeSchema } from '../shared';

export { AgentActionChipSchema, DeliverableKindSchema, PageUpdateNoticeSchema };

export const GroundedSynthesizerInputSchema = z.object({
  artifactKind: DeliverableKindSchema.nullable().optional(),
  prompt: z.string().nullable().optional(),
  parentArtifactId: z.string().nullable().optional(),
  targetArtifactId: z.string().nullable().optional(),
  targetSectionIndex: z.number().int().min(0).nullable().optional(),
  sectionId: z.string().nullable().optional(),
  targetSectionHeading: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
});
export type GroundedSynthesizerInput = z.infer<typeof GroundedSynthesizerInputSchema>;

export const GroundedSynthesizerOutputSchema = z.object({
  artifact: z.custom<GeneratedArtifact>((v) => Boolean(v && typeof v === 'object')),
  artifactId: z.string(),
  artifactMarkdown: z.string(),
  versionNo: z.number().int(),
  parentArtifactId: z.string().nullable(),
  rewrittenSectionIndices: z.array(z.number().int()),
  strippedNodeIds: z.array(z.string()),
  strippedEdgeIds: z.array(z.string()),
  strippedCitationCount: z.number().int(),
  mutated: z.boolean().optional(),
  synthesisOutcome: z.enum(['created_or_updated', 'retained_base', 'no_output']).optional(),
  replyText: z.string(),
  pageUpdate: PageUpdateNoticeSchema,
  actions: z.array(AgentActionChipSchema),
  skillRunId: z.string(),
  workspace: z.custom<StudioState>((v) => Boolean(v && typeof v === 'object')),
});
export type GroundedSynthesizerOutput = z.infer<typeof GroundedSynthesizerOutputSchema>;

// Strict LLM output schemas (.nullable() only; zero .optional()/.default())
export const LlmArtifactSectionSchema = z.object({
  heading: z.string(), takeaway: z.string(), body: z.string(),
  citedNodeIds: z.array(z.string()), citedEdgeIds: z.array(z.string()),
});
export type LlmArtifactSection = z.infer<typeof LlmArtifactSectionSchema>;

export const LlmEvidenceGapSchema = z.object({
  label: z.string(), detail: z.string(),
  actionType: z.enum(['ingest_preset', 'open_add_source', 'review_lead']),
  payload: z.string().nullable(),
});
export type LlmEvidenceGap = z.infer<typeof LlmEvidenceGapSchema>;

export const DeliverableSynthesisLlmSchema = z.object({
  title: z.string(), sections: z.array(LlmArtifactSectionSchema),
  evidenceGaps: z.array(LlmEvidenceGapSchema), replyText: z.string(),
});
export type DeliverableSynthesisLlmResult = z.infer<typeof DeliverableSynthesisLlmSchema>;

export const LlmRewrittenSectionItemSchema = LlmArtifactSectionSchema.extend({ sectionIndex: z.number().int() });
export type LlmRewrittenSectionItem = z.infer<typeof LlmRewrittenSectionItemSchema>;

export const SectionRewriteLlmSchema = z.object({
  updatedTitle: z.string().nullable(),
  rewrittenSections: z.array(LlmRewrittenSectionItemSchema),
  evidenceGaps: z.array(LlmEvidenceGapSchema).nullable(),
  replyText: z.string(),
});
export type SectionRewriteLlmResult = z.infer<typeof SectionRewriteLlmSchema>;
