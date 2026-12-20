import type { z } from 'zod';
import type { StageId } from '../../src/domain/data';
import type { ModalityParserAdapter } from '../parsers/modalityParser';
import { resolveSkillMarkdownPathWithFallback } from '../runtimePaths';
import {
  loadSkillMarkdown,
  type SkillExecutionContext,
  type SkillFrontmatter,
  type SkillMarkdownDocument,
  type SkillModule,
  type TaskModelSlot,
} from './types';
import { modelOnboardingSkill } from './model-onboarding/handler';
import type { ModelOnboardingInput, ModelOnboardingOutput } from './model-onboarding/schema';
import { multimodalSlicerSkill } from './multimodal-slicer/handler';
import type { MultimodalSlicerInput, MultimodalSlicerOutput } from './multimodal-slicer/schema';
import { curationScoperSkill } from './curation-scoper/handler';
import type { CurationScoperInput, CurationScoperOutput } from './curation-scoper/schema';
import { ontologyArchitectSkill } from './ontology-architect/handler';
import type { OntologyArchitectInput, OntologyArchitectOutput } from './ontology-architect/schema';
import { kgExtractorResolverSkill } from './kg-extractor-resolver/handler';
import type { KgExtractorInput, KgExtractorOutput } from './kg-extractor-resolver/schema';
import { epistemicAuditorSkill } from './epistemic-auditor/handler';
import type { EpistemicAuditorInput, EpistemicAuditorOutput } from './epistemic-auditor/schema';
import { graphCuratorSkill } from './graph-curator/handler';
import type { GraphCuratorInput, GraphCuratorOutput } from './graph-curator/schema';
import { groundedSynthesizerSkill } from './grounded-synthesizer/handler';
import type { GroundedSynthesizerInput, GroundedSynthesizerOutput } from './grounded-synthesizer/schema';

export const SKILL_NAMES = [
  'model-onboarding',
  'multimodal-slicer',
  'curation-scoper',
  'ontology-architect',
  'kg-extractor-resolver',
  'epistemic-auditor',
  'graph-curator',
  'grounded-synthesizer',
] as const;

export type SkillName = (typeof SKILL_NAMES)[number];

export interface SkillModuleMap {
  'model-onboarding': SkillModule<ModelOnboardingInput, ModelOnboardingOutput>;
  'multimodal-slicer': SkillModule<MultimodalSlicerInput, MultimodalSlicerOutput>;
  'curation-scoper': SkillModule<CurationScoperInput, CurationScoperOutput>;
  'ontology-architect': SkillModule<OntologyArchitectInput, OntologyArchitectOutput>;
  'kg-extractor-resolver': SkillModule<KgExtractorInput, KgExtractorOutput>;
  'epistemic-auditor': SkillModule<EpistemicAuditorInput, EpistemicAuditorOutput>;
  'graph-curator': SkillModule<GraphCuratorInput, GraphCuratorOutput>;
  'grounded-synthesizer': SkillModule<GroundedSynthesizerInput, GroundedSynthesizerOutput>;
}

export interface SkillMetadata {
  index: number;
  name: SkillName;
  slot: TaskModelSlot | 'none';
  requiredSlots: ReadonlyArray<TaskModelSlot>;
  stage: StageId | 'all';
  description: string;
  version: string;
  triggers: ReadonlyArray<string>;
  frontmatter: SkillFrontmatter;
  body: string;
  filePath: string;
}

export interface RegisteredSkillModule {
  name: SkillName;
  slot: TaskModelSlot | 'none';
  skillMdPath: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  run(input: unknown, ctx: SkillExecutionContext): Promise<unknown>;
}

export interface RegisteredSkillEntry {
  index: number;
  name: SkillName;
  module: RegisteredSkillModule;
  markdown: SkillMarkdownDocument;
  metadata: SkillMetadata;
}

export interface SkillRegistry {
  readonly modules: Readonly<SkillModuleMap>;
  hasSkill(name: string): name is SkillName;
  getSkill<K extends SkillName>(name: K): SkillModuleMap[K];
  getSkill(name: string): RegisteredSkillModule | undefined;
  getEntry(name: SkillName | string): RegisteredSkillEntry | undefined;
  getByIndex(index: number): RegisteredSkillEntry | undefined;
  listSkills(): ReadonlyArray<RegisteredSkillEntry>;
  getSkillMetadata(name: SkillName | string): SkillMetadata | undefined;
  listSkillMetadata(): ReadonlyArray<SkillMetadata>;
}

const DEFAULT_MODULES: SkillModuleMap = {
  'model-onboarding': modelOnboardingSkill,
  'multimodal-slicer': multimodalSlicerSkill,
  'curation-scoper': curationScoperSkill,
  'ontology-architect': ontologyArchitectSkill,
  'kg-extractor-resolver': kgExtractorResolverSkill,
  'epistemic-auditor': epistemicAuditorSkill,
  'graph-curator': graphCuratorSkill,
  'grounded-synthesizer': groundedSynthesizerSkill,
};

const DEFAULT_STAGES: Record<SkillName, StageId | 'all'> = {
  'model-onboarding': 'all',
  'multimodal-slicer': 'sources',
  'curation-scoper': 'sources',
  'ontology-architect': 'ontology',
  'kg-extractor-resolver': 'ontology',
  'epistemic-auditor': 'studio',
  'graph-curator': 'studio',
  'grounded-synthesizer': 'studio',
};

const VALID_STAGES = new Set<string>(['sources', 'ontology', 'studio', 'synthesis', 'all']);
const isSkillName = (value: string): value is SkillName => (SKILL_NAMES as ReadonlyArray<string>).includes(value);

function buildSkillEntry<TIn, TOut>(index: number, name: SkillName, mod: SkillModule<TIn, TOut>): RegisteredSkillEntry {
  const effectivePath = resolveSkillMarkdownPathWithFallback(mod.skillMdPath, name);
  const markdown = loadSkillMarkdown(effectivePath);
  const fm = markdown.frontmatter;
  const stage = typeof fm.stage === 'string' && VALID_STAGES.has(fm.stage) ? (fm.stage as StageId | 'all') : DEFAULT_STAGES[name];
  const version = typeof fm.version === 'string' && fm.version.trim()
    ? fm.version.trim()
    : typeof fm.version === 'number' ? String(fm.version) : '1.0.0';

  return {
    index,
    name,
    module: {
      name,
      slot: mod.slot,
      skillMdPath: effectivePath,
      inputSchema: mod.inputSchema,
      outputSchema: mod.outputSchema,
      async run(input, ctx) {
        return mod.run(mod.inputSchema.parse(input), ctx);
      },
    },
    markdown,
    metadata: {
      index,
      name,
      slot: mod.slot,
      requiredSlots: mod.slot === 'none' ? [] : [mod.slot],
      stage,
      description: typeof fm.description === 'string' && fm.description.trim() ? fm.description.trim() : `${name} skill module`,
      version,
      triggers: Array.isArray(fm.triggers) ? fm.triggers.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())) : [],
      frontmatter: fm,
      body: markdown.body,
      filePath: markdown.filePath,
    },
  };
}

export function createSkillRegistry(overrides?: Partial<SkillModuleMap>): SkillRegistry {
  const modules: SkillModuleMap = { ...DEFAULT_MODULES, ...overrides };
  const entries = SKILL_NAMES.map((name, idx) =>
    buildSkillEntry(idx, name, modules[name] as SkillModule<unknown, unknown>),
  );
  const entryByName = new Map(entries.map((e) => [e.name, e]));

  function getSkillImpl<K extends SkillName>(name: K): SkillModuleMap[K];
  function getSkillImpl(name: string): RegisteredSkillModule | undefined;
  function getSkillImpl(name: string): SkillModuleMap[SkillName] | RegisteredSkillModule | undefined {
    return isSkillName(name) ? modules[name] : undefined;
  }

  return {
    modules,
    hasSkill: isSkillName,
    getSkill: getSkillImpl,
    getEntry: (name) => (isSkillName(name) ? entryByName.get(name) : undefined),
    getByIndex: (index) => (Number.isInteger(index) && index >= 0 && index < entries.length ? entries[index] : undefined),
    listSkills: () => entries,
    getSkillMetadata: (name) => (isSkillName(name) ? entryByName.get(name)?.metadata : undefined),
    listSkillMetadata: () => entries.map((e) => e.metadata),
  };
}

/** Returns a registry view where the default multimodal slicer injects the given app parser. */
export function withAppModalityParser(registry: SkillRegistry, parser: ModalityParserAdapter): SkillRegistry {
  const original = registry.modules['multimodal-slicer'];
  if (original !== multimodalSlicerSkill) return registry;

  const inject = (ctx: SkillExecutionContext): SkillExecutionContext =>
    ctx.modalityParser ? ctx : { ...ctx, modalityParser: parser };
  const wrapped: SkillModuleMap['multimodal-slicer'] = {
    ...original,
    run: (input, ctx) => original.run(input, inject(ctx)),
  };
  const wrapEntry = (e: RegisteredSkillEntry | undefined) =>
    e?.name === 'multimodal-slicer'
      ? { ...e, module: { ...e.module, run: (input: unknown, ctx: SkillExecutionContext) => e.module.run(input, inject(ctx)) } }
      : e;

  function getSkillImpl<K extends SkillName>(name: K): SkillModuleMap[K];
  function getSkillImpl(name: string): RegisteredSkillModule | undefined;
  function getSkillImpl(name: string): SkillModuleMap[SkillName] | RegisteredSkillModule | undefined {
    return name === 'multimodal-slicer' ? wrapped : registry.getSkill(name);
  }

  return {
    ...registry,
    modules: { ...registry.modules, 'multimodal-slicer': wrapped },
    getSkill: getSkillImpl,
    getEntry: (name) => wrapEntry(registry.getEntry(name)),
    getByIndex: (index) => wrapEntry(registry.getByIndex(index)),
    listSkills: () => registry.listSkills().map((e) => wrapEntry(e)!),
  };
}

export const defaultSkillRegistry: SkillRegistry = createSkillRegistry();

export function getSkill<K extends SkillName>(name: K): SkillModuleMap[K];
export function getSkill(name: string): RegisteredSkillModule | undefined;
export function getSkill(name: string): SkillModuleMap[SkillName] | RegisteredSkillModule | undefined {
  return defaultSkillRegistry.hasSkill(name) ? defaultSkillRegistry.getSkill(name) : undefined;
}

export const listSkills = (): ReadonlyArray<RegisteredSkillEntry> => defaultSkillRegistry.listSkills();
export const getSkillMetadata = (name: SkillName | string): SkillMetadata | undefined => defaultSkillRegistry.getSkillMetadata(name);
