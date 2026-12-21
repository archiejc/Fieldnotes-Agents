import { z } from 'zod';
import type { AgentMessage, DataSlice, PageUpdateNotice, ProjectSource, ProjectThemeItem } from '../../../src/domain/data';
import type { StudioState } from '../../../src/domain/workspace';
import {
  AgentMessageSchema, DataSliceSchema, PageUpdateNoticeSchema, ProjectSourceSchema,
  ProjectThemeItemSchema, SourceModalitySchema, StudioStateSchema,
} from '../model-onboarding/schema';

export const LlmProposedThemeSchema = z.object({
  slug: z.string(), label: z.string(), takeaway: z.string(), description: z.string(),
});
export const LlmSliceFieldSchema = z.object({ label: z.string(), value: z.string() });
export const LlmProposedSliceSchema = z.object({
  anchorId: z.string(),
  method: z.string(),
  headline: z.string(),
  summary: z.string(),
  fields: z.array(LlmSliceFieldSchema),
  signals: z.array(z.string()),
  themeSlugs: z.array(z.string()),
  epistemicBoundary: z.string(),
  rawQuote: z.string().nullable(),
  highlightSpan: z.string().nullable(),
});
export const LlmSliceSynthesisSchema = z.object({
  newThemes: z.array(LlmProposedThemeSchema),
  slices: z.array(LlmProposedSliceSchema),
});
export type LlmSliceSynthesisPayload = z.infer<typeof LlmSliceSynthesisSchema>;

export const MultimodalSlicerInputSchema = z.object({
  sourceId: z.string().nullish(), title: z.string().nullish(), filename: z.string().nullish(),
  mimeType: z.string().nullish(), modality: SourceModalitySchema.nullish(), blobKey: z.string().nullish(),
  fileBase64: z.string().nullish(), content: z.string().nullish(),
  dateRecorded: z.string().nullish(), persistMessage: z.boolean().nullish(),
  contentSha256: z.string().nullish(),
  duplicatePolicy: z.enum(['reject', 'replace', 'keep_both']).nullish(),
});
export type MultimodalSlicerInput = z.infer<typeof MultimodalSlicerInputSchema>;

export interface MultimodalSlicerOutput {
  source: ProjectSource;
  slices: DataSlice[];
  createdThemes: ProjectThemeItem[];
  anchorCount: number;
  embeddedSliceCount: number;
  pageUpdate: PageUpdateNotice;
  assistantMessage: AgentMessage;
  workspace: StudioState;
}
export const MultimodalSlicerOutputSchema: z.ZodType<MultimodalSlicerOutput> = z.object({
  source: ProjectSourceSchema,
  slices: z.array(DataSliceSchema),
  createdThemes: z.array(ProjectThemeItemSchema),
  anchorCount: z.number().int(),
  embeddedSliceCount: z.number().int(),
  pageUpdate: PageUpdateNoticeSchema,
  assistantMessage: AgentMessageSchema,
  workspace: StudioStateSchema,
}) as unknown as z.ZodType<MultimodalSlicerOutput>;
