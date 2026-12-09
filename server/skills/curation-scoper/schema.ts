import { z } from 'zod';
import type {
  AgentMessage,
  PageUpdateNotice,
  SourceModality,
} from '../../../src/domain/data';
import type { StudioState } from '../../../src/domain/workspace';
import {
  AgentMessageSchema,
  PageUpdateNoticeSchema,
  SourceModalitySchema,
  StudioStateSchema,
} from '../model-onboarding/schema';

export { SourceModalitySchema };

export const CompiledCurationPlanSchema = z.object({
  mode: z.enum(['filter', 'reset_all']),
  modalities: z.array(SourceModalitySchema).nullable(),
  sourceIds: z.array(z.string()).nullable(),
  excludeSourceIds: z.array(z.string()).nullable(),
  includeSourceIds: z.array(z.string()).nullable(),
  themeSlugs: z.array(z.string()).nullable(),
  signals: z.array(z.string()).nullable(),
  keywords: z.array(z.string()).nullable(),
  semanticQuery: z.string().nullable(),
  minSimilarity: z.number().nullable(),
  topK: z.number().int().nullable(),
  rationale: z.string(),
});

export type CompiledCurationPlan = z.infer<typeof CompiledCurationPlanSchema>;

export const ExplicitCurationFiltersSchema = z.object({
  mode: z.enum(['filter', 'reset_all']).nullish(),
  modalities: z.array(SourceModalitySchema).nullish(),
  sourceIds: z.array(z.string()).nullish(),
  excludeSourceIds: z.array(z.string()).nullish(),
  includeSourceIds: z.array(z.string()).nullish(),
  themeSlugs: z.array(z.string()).nullish(),
  themeIds: z.array(z.string()).nullish(),
  signals: z.array(z.string()).nullish(),
  keywords: z.array(z.string()).nullish(),
  semanticQuery: z.string().nullish(),
  minSimilarity: z.number().nullish(),
  topK: z.number().int().nullish(),
});

export type ExplicitCurationFilters = z.infer<typeof ExplicitCurationFiltersSchema>;

export const CurationScoperInputSchema = z.object({
  prompt: z.string().nullish(),
  explicitFilters: ExplicitCurationFiltersSchema.nullish(),
  persistMessage: z.boolean().nullish(),
});

export type CurationScoperInput = z.infer<typeof CurationScoperInputSchema>;

export interface CurationScoperOutput {
  mode: 'filter' | 'reset_all';
  compiledPlan: CompiledCurationPlan;
  matchedSliceIds: string[];
  focusedSliceCount: number;
  totalSliceCount: number;
  usedSemanticVector: boolean;
  zeroMatchSafeguard: boolean;
  pageUpdate: PageUpdateNotice;
  assistantMessage: AgentMessage;
  workspace: StudioState;
}

export const CurationScoperOutputSchema: z.ZodType<CurationScoperOutput> = z.object({
  mode: z.enum(['filter', 'reset_all']),
  compiledPlan: CompiledCurationPlanSchema,
  matchedSliceIds: z.array(z.string()),
  focusedSliceCount: z.number().int(),
  totalSliceCount: z.number().int(),
  usedSemanticVector: z.boolean(),
  zeroMatchSafeguard: z.boolean(),
  pageUpdate: PageUpdateNoticeSchema,
  assistantMessage: AgentMessageSchema,
  workspace: StudioStateSchema,
}) as unknown as z.ZodType<CurationScoperOutput>;

export function slugifySignalFilterId(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-|-$/g, '');
  return `sig-${slug}`;
}

export type { SourceModality };
