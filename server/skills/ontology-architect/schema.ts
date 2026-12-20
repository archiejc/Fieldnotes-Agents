import { z } from 'zod';
import type { OntologyLensConfig } from '../../../src/domain/data';
import type { StudioState } from '../../../src/domain/workspace';
import { AgentActionChipSchema, EntityColorKeySchema, PageUpdateNoticeSchema, VALID_ENTITY_COLORS } from '../shared';
export { AgentActionChipSchema, EntityColorKeySchema, PageUpdateNoticeSchema, VALID_ENTITY_COLORS };

export const ExplicitEvolutionHintSchema = z.object({
  entityName: z.string().nullable().optional(),
  color: EntityColorKeySchema.nullable().optional(),
  description: z.string().nullable().optional(),
  examples: z.string().nullable().optional(),
  relationName: z.string().nullable().optional(),
  relationLabel: z.string().nullable().optional(),
  fromTypeId: z.string().nullable().optional(),
  toTypeId: z.string().nullable().optional(),
  isSymmetric: z.boolean().nullable().optional(),
});
export type ExplicitEvolutionHint = z.infer<typeof ExplicitEvolutionHintSchema>;

export const OntologyArchitectInputSchema = z.object({
  mode: z.enum(['induce_lenses', 'evolve_dimension']),
  prompt: z.string().nullable().optional(),
  targetLensId: z.string().nullable().optional(),
  explicitEvolution: ExplicitEvolutionHintSchema.nullable().optional(),
  messageId: z.string().nullable().optional(),
});
export type OntologyArchitectInput = z.infer<typeof OntologyArchitectInputSchema>;

export const OntologyArchitectOutputSchema = z.object({
  mode: z.enum(['induce_lenses', 'evolve_dimension']),
  schemaVersion: z.number().int(), activeLensId: z.string(),
  lenses: z.array(z.custom<OntologyLensConfig>((v) => Boolean(v && typeof v === 'object'))),
  unionEntityTypeIds: z.array(z.string()), unionRelationTypeIds: z.array(z.string()),
  targetEntityTypeIds: z.array(z.string()), targetRelationTypeIds: z.array(z.string()),
  addedEntityTypeIds: z.array(z.string()), addedRelationTypeIds: z.array(z.string()),
  replyText: z.string(), pageUpdate: PageUpdateNoticeSchema, actions: z.array(AgentActionChipSchema),
  skillRunId: z.string(), workspace: z.custom<StudioState>((v) => Boolean(v && typeof v === 'object')),
});
export type OntologyArchitectOutput = z.infer<typeof OntologyArchitectOutputSchema>;

// Strict LLM schemas: .nullable() ONLY, zero .optional()/.default()
export const LlmPoolEntityTypeSchema = z.object({
  key: z.string(), name: z.string(), color: EntityColorKeySchema, description: z.string(), examples: z.string(),
});
export type LlmPoolEntityType = z.infer<typeof LlmPoolEntityTypeSchema>;

export const LlmPoolRelationTypeSchema = z.object({
  key: z.string(), name: z.string(), label: z.string(),
  fromEntityKey: z.string(), toEntityKey: z.string(), description: z.string(), isSymmetric: z.boolean(),
});
export type LlmPoolRelationType = z.infer<typeof LlmPoolRelationTypeSchema>;

export const LlmLensEntityMembershipSchema = z.object({
  entityKey: z.string(), overrideName: z.string().nullable(),
  overrideDescription: z.string().nullable(), overrideExamples: z.string().nullable(),
});
export type LlmLensEntityMembership = z.infer<typeof LlmLensEntityMembershipSchema>;

export const LlmLensRelationMembershipSchema = z.object({
  relationKey: z.string(), overrideName: z.string().nullable(),
  overrideLabel: z.string().nullable(), overrideDescription: z.string().nullable(),
});
export type LlmLensRelationMembership = z.infer<typeof LlmLensRelationMembershipSchema>;

export const LlmInducedLensSchema = z.object({
  slug: z.string(), name: z.string(), shortLabel: z.string(), tagline: z.string(), description: z.string(),
  entityMemberships: z.array(LlmLensEntityMembershipSchema),
  relationMemberships: z.array(LlmLensRelationMembershipSchema),
});
export type LlmInducedLens = z.infer<typeof LlmInducedLensSchema>;

export const OntologyInductionLlmSchema = z.object({
  sharedEntityTypes: z.array(LlmPoolEntityTypeSchema),
  sharedRelationTypes: z.array(LlmPoolRelationTypeSchema),
  lenses: z.array(LlmInducedLensSchema),
  recommendedActiveLensSlug: z.string(),
  replyText: z.string(),
});
export type OntologyInductionLlmResult = z.infer<typeof OntologyInductionLlmSchema>;

export const LlmEvolvedRelationTypeSchema = z.object({
  name: z.string(), label: z.string(), fromRef: z.string(), toRef: z.string(), description: z.string(), isSymmetric: z.boolean(),
});
export type LlmEvolvedRelationType = z.infer<typeof LlmEvolvedRelationTypeSchema>;

export const OntologyEvolutionLlmSchema = z.object({
  newEntityTypes: z.array(LlmPoolEntityTypeSchema),
  newRelationTypes: z.array(LlmEvolvedRelationTypeSchema),
  replyText: z.string(),
});
export type OntologyEvolutionLlmResult = z.infer<typeof OntologyEvolutionLlmSchema>;
