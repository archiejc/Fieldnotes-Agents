import { z } from 'zod';
import type { UserGraphOverrideRecord } from '../../../src/domain/apiTypes';
import type { StudioState } from '../../../src/domain/workspace';

export const GovernanceOperationKindSchema = z.enum([
  'merge_nodes',
  'merge_node',
  'rename_node',
  'retype_node',
  'delete_node',
  'delete_edge',
  'set_edge_nature',
  'add_edge',
]);
export type GovernanceOperationKind = z.infer<typeof GovernanceOperationKindSchema>;

// --- Skill Module Input & Output Schemas ---

export const ExplicitGovernanceOperationSchema = z.object({
  operationKind: GovernanceOperationKindSchema,
  targetNodeId: z.string().nullable().optional(),
  absorbedNodeIds: z.array(z.string()).nullable().optional(),
  mergedIntoNodeId: z.string().nullable().optional(),
  newName: z.string().nullable().optional(),
  newEntityTypeId: z.string().nullable().optional(),
  targetEdgeId: z.string().nullable().optional(),
  fromNodeId: z.string().nullable().optional(),
  toNodeId: z.string().nullable().optional(),
  relationTypeId: z.string().nullable().optional(),
  edgeNature: z.enum(['observed', 'tension', 'hypothesis']).nullable().optional(),
  evidenceNote: z.string().nullable().optional(),
  judgmentReason: z.string().nullable().optional(),
  sliceIds: z.array(z.string()).nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type ExplicitGovernanceOperation = z.infer<typeof ExplicitGovernanceOperationSchema>;

export const GraphCuratorInputSchema = z.object({
  prompt: z.string().optional(),
  selectedGraphItemId: z.string().nullable().optional(),
  explicitOperation: ExplicitGovernanceOperationSchema.nullable().optional(),
  messageId: z.string().nullable().optional(),
});
export type GraphCuratorInput = z.infer<typeof GraphCuratorInputSchema>;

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

export const GraphCuratorOutputSchema = z.object({
  status: z.enum(['applied', 'clarification_needed']),
  appliedOverrides: z.array(
    z.custom<UserGraphOverrideRecord>((v) => Boolean(v && typeof v === 'object')),
  ),
  clarificationQuestion: z.string().nullable(),
  replyText: z.string(),
  pageUpdate: PageUpdateNoticeSchema.nullable(),
  actions: z.array(AgentActionChipSchema),
  skillRunId: z.string(),
  workspace: z.custom<StudioState>((v) => Boolean(v && typeof v === 'object')),
});
export type GraphCuratorOutput = z.infer<typeof GraphCuratorOutputSchema>;

// --- Strict LLM Structured Output Schemas (.nullable() ONLY, ZERO .optional()/.default()) ---

export const LlmGovernanceOperationSchema = z.object({
  operationKind: GovernanceOperationKindSchema,
  targetNodeRef: z.string().nullable(),
  absorbedNodeRefs: z.array(z.string()).nullable(),
  survivorNodeRef: z.string().nullable(),
  newName: z.string().nullable(),
  newEntityTypeRef: z.string().nullable(),
  targetEdgeRef: z.string().nullable(),
  fromNodeRef: z.string().nullable(),
  toNodeRef: z.string().nullable(),
  relationTypeRef: z.string().nullable(),
  edgeNature: z.enum(['observed', 'tension', 'hypothesis']).nullable(),
  evidenceNote: z.string().nullable(),
  judgmentReason: z.string().nullable(),
  sliceIds: z.array(z.string()).nullable(),
  reason: z.string(),
});
export type LlmGovernanceOperation = z.infer<typeof LlmGovernanceOperationSchema>;

export const GraphGovernanceLlmSchema = z.object({
  needsClarification: z.boolean(),
  clarificationQuestion: z.string().nullable(),
  operations: z.array(LlmGovernanceOperationSchema),
  replyText: z.string(),
});
export type GraphGovernanceLlmResult = z.infer<typeof GraphGovernanceLlmSchema>;
