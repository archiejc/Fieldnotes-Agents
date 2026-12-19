import type { z } from 'zod';
import type { StageId } from '../../src/domain/data';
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
import type {
  ModelOnboardingInput,
  ModelOnboardingOutput,
} from './model-onboarding/schema';
import type { ModalityParserAdapter } from '../parsers/modalityParser';
import { multimodalSlicerSkill } from './multimodal-slicer/handler';
import type {
  MultimodalSlicerInput,
  MultimodalSlicerOutput,
} from './multimodal-slicer/schema';
import { curationScoperSkill } from './curation-scoper/handler';
import type {
  CurationScoperInput,
  CurationScoperOutput,
} from './curation-scoper/schema';
import { ontologyArchitectSkill } from './ontology-architect/handler';
import type {
  OntologyArchitectInput,
  OntologyArchitectOutput,
} from './ontology-architect/schema';
import { kgExtractorResolverSkill } from './kg-extractor-resolver/handler';
import type {
  KgExtractorInput,
  KgExtractorOutput,
} from './kg-extractor-resolver/schema';
import { epistemicAuditorSkill } from './epistemic-auditor/handler';
import type {
  EpistemicAuditorInput,
  EpistemicAuditorOutput,
} from './epistemic-auditor/schema';
import { graphCuratorSkill } from './graph-curator/handler';
import type {
  GraphCuratorInput,
  GraphCuratorOutput,
} from './graph-curator/schema';
import { groundedSynthesizerSkill } from './grounded-synthesizer/handler';
import type {
  GroundedSynthesizerInput,
  GroundedSynthesizerOutput,
} from './grounded-synthesizer/schema';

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

function isSkillName(value: string): value is SkillName {
  return (SKILL_NAMES as ReadonlyArray<string>).includes(value);
}

function normalizeStage(value: unknown, fallback: StageId | 'all'): StageId | 'all' {
  if (
    value === 'sources' ||
    value === 'ontology' ||
    value === 'studio' ||
    value === 'synthesis' ||
    value === 'all'
  ) {
    return value;
  }
  return fallback;
}

function defaultStageForSkill(name: SkillName): StageId | 'all' {
  switch (name) {
    case 'model-onboarding':
      return 'all';
    case 'multimodal-slicer':
    case 'curation-scoper':
      return 'sources';
    case 'ontology-architect':
    case 'kg-extractor-resolver':
      return 'ontology';
    case 'epistemic-auditor':
    case 'graph-curator':
    case 'grounded-synthesizer':
      return 'studio';
  }
}

function wrapSkillModule<TIn, TOut>(
  name: SkillName,
  mod: SkillModule<TIn, TOut>,
  resolvedSkillMdPath: string,
): RegisteredSkillModule {
  return {
    name,
    slot: mod.slot,
    skillMdPath: resolvedSkillMdPath,
    inputSchema: mod.inputSchema,
    outputSchema: mod.outputSchema,
    async run(input: unknown, ctx: SkillExecutionContext): Promise<unknown> {
      const parsed = mod.inputSchema.parse(input);
      return mod.run(parsed, ctx);
    },
  };
}

function buildSkillEntry<TIn, TOut>(
  index: number,
  name: SkillName,
  mod: SkillModule<TIn, TOut>,
): RegisteredSkillEntry {
  const effectiveSkillMdPath = resolveSkillMarkdownPathWithFallback(
    mod.skillMdPath,
    name,
  );
  const markdown = loadSkillMarkdown(effectiveSkillMdPath);
  const fm = markdown.frontmatter;
  const requiredSlots: ReadonlyArray<TaskModelSlot> =
    mod.slot === 'none' ? [] : [mod.slot];
  const rawTriggers = Array.isArray(fm.triggers)
    ? fm.triggers.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];

  const metadata: SkillMetadata = {
    index,
    name,
    slot: mod.slot,
    requiredSlots,
    stage: normalizeStage(fm.stage, defaultStageForSkill(name)),
    description:
      typeof fm.description === 'string' && fm.description.trim().length > 0
        ? fm.description.trim()
        : `${name} skill module`,
    version:
      typeof fm.version === 'string' && fm.version.trim().length > 0
        ? fm.version.trim()
        : typeof fm.version === 'number'
          ? String(fm.version)
          : '1.0.0',
    triggers: rawTriggers,
    frontmatter: fm,
    body: markdown.body,
    filePath: markdown.filePath,
  };

  return {
    index,
    name,
    module: wrapSkillModule(name, mod, effectiveSkillMdPath),
    markdown,
    metadata,
  };
}

export function createSkillRegistry(
  overrides?: Partial<SkillModuleMap>,
): SkillRegistry {
  const modules: SkillModuleMap = {
    'model-onboarding': overrides?.['model-onboarding'] ?? modelOnboardingSkill,
    'multimodal-slicer': overrides?.['multimodal-slicer'] ?? multimodalSlicerSkill,
    'curation-scoper': overrides?.['curation-scoper'] ?? curationScoperSkill,
    'ontology-architect': overrides?.['ontology-architect'] ?? ontologyArchitectSkill,
    'kg-extractor-resolver': overrides?.['kg-extractor-resolver'] ?? kgExtractorResolverSkill,
    'epistemic-auditor': overrides?.['epistemic-auditor'] ?? epistemicAuditorSkill,
    'graph-curator': overrides?.['graph-curator'] ?? graphCuratorSkill,
    'grounded-synthesizer': overrides?.['grounded-synthesizer'] ?? groundedSynthesizerSkill,
  };

  const entries: ReadonlyArray<RegisteredSkillEntry> = [
    buildSkillEntry(0, 'model-onboarding', modules['model-onboarding']),
    buildSkillEntry(1, 'multimodal-slicer', modules['multimodal-slicer']),
    buildSkillEntry(2, 'curation-scoper', modules['curation-scoper']),
    buildSkillEntry(3, 'ontology-architect', modules['ontology-architect']),
    buildSkillEntry(4, 'kg-extractor-resolver', modules['kg-extractor-resolver']),
    buildSkillEntry(5, 'epistemic-auditor', modules['epistemic-auditor']),
    buildSkillEntry(6, 'graph-curator', modules['graph-curator']),
    buildSkillEntry(7, 'grounded-synthesizer', modules['grounded-synthesizer']),
  ];

  const entryByName = new Map<SkillName, RegisteredSkillEntry>(
    entries.map((entry) => [entry.name, entry]),
  );

  function getSkillImpl<K extends SkillName>(name: K): SkillModuleMap[K];
  function getSkillImpl(name: string): RegisteredSkillModule | undefined;
  function getSkillImpl(
    name: string,
  ): SkillModuleMap[SkillName] | RegisteredSkillModule | undefined {
    if (isSkillName(name)) {
      return modules[name];
    }
    return undefined;
  }

  return {
    modules,
    hasSkill: isSkillName,
    getSkill: getSkillImpl,
    getEntry(name: SkillName | string): RegisteredSkillEntry | undefined {
      if (!isSkillName(name)) return undefined;
      return entryByName.get(name);
    },
    getByIndex(index: number): RegisteredSkillEntry | undefined {
      if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
        return undefined;
      }
      return entries[index];
    },
    listSkills(): ReadonlyArray<RegisteredSkillEntry> {
      return entries;
    },
    getSkillMetadata(name: SkillName | string): SkillMetadata | undefined {
      if (!isSkillName(name)) return undefined;
      return entryByName.get(name)?.metadata;
    },
    listSkillMetadata(): ReadonlyArray<SkillMetadata> {
      return entries.map((e) => e.metadata);
    },
  };
}

/**
 * Returns a registry view in which the DEFAULT multimodal slicer parses with the given
 * application parser (carried through the execution context). The shared registry is
 * never mutated, and a slicer the caller created with its own `parser` (or any custom
 * module) is left exactly as provided.
 */
export function withAppModalityParser(
  registry: SkillRegistry,
  parser: ModalityParserAdapter,
): SkillRegistry {
  const original = registry.modules['multimodal-slicer'];
  if (original !== multimodalSlicerSkill) return registry;

  const inject = (ctx: SkillExecutionContext): SkillExecutionContext =>
    ctx.modalityParser ? ctx : { ...ctx, modalityParser: parser };
  const wrappedModule: SkillModuleMap['multimodal-slicer'] = {
    ...original,
    run: (input, ctx) => original.run(input, inject(ctx)),
  };
  const wrapRegistered = (m: RegisteredSkillModule): RegisteredSkillModule =>
    m.name === 'multimodal-slicer'
      ? { ...m, run: (input, ctx) => m.run(input, inject(ctx)) }
      : m;
  const wrapEntry = (e: RegisteredSkillEntry): RegisteredSkillEntry =>
    e.name === 'multimodal-slicer' ? { ...e, module: wrapRegistered(e.module) } : e;

  function getSkillImpl<K extends SkillName>(name: K): SkillModuleMap[K];
  function getSkillImpl(name: string): RegisteredSkillModule | undefined;
  function getSkillImpl(
    name: string,
  ): SkillModuleMap[SkillName] | RegisteredSkillModule | undefined {
    if (name === 'multimodal-slicer') return wrappedModule;
    return registry.getSkill(name);
  }

  return {
    modules: { ...registry.modules, 'multimodal-slicer': wrappedModule },
    hasSkill: (name: string): name is SkillName => registry.hasSkill(name),
    getSkill: getSkillImpl,
    getEntry: (name) => {
      const e = registry.getEntry(name);
      return e ? wrapEntry(e) : e;
    },
    getByIndex: (index) => {
      const e = registry.getByIndex(index);
      return e ? wrapEntry(e) : e;
    },
    listSkills: () => registry.listSkills().map(wrapEntry),
    getSkillMetadata: (name) => registry.getSkillMetadata(name),
    listSkillMetadata: () => registry.listSkillMetadata(),
  };
}

export const defaultSkillRegistry: SkillRegistry = createSkillRegistry();

export function getSkill<K extends SkillName>(name: K): SkillModuleMap[K];
export function getSkill(name: string): RegisteredSkillModule | undefined;
export function getSkill(
  name: string,
): SkillModuleMap[SkillName] | RegisteredSkillModule | undefined {
  if (defaultSkillRegistry.hasSkill(name)) {
    return defaultSkillRegistry.getSkill(name);
  }
  return undefined;
}

export function listSkills(): ReadonlyArray<RegisteredSkillEntry> {
  return defaultSkillRegistry.listSkills();
}

export function getSkillMetadata(name: SkillName | string): SkillMetadata | undefined {
  return defaultSkillRegistry.getSkillMetadata(name);
}
