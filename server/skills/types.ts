import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ModalityParserAdapter } from '../parsers/modalityParser';
import type { StageId } from '../../src/domain/data';
import {
  ALL_TASK_MODEL_SLOTS,
  type CliHarnessId,
  type CliHarnessStatus,
  type CodexCliStatus,
  type ModelOnboardingStatus,
  type ProviderKind,
  type TaskModelSlot,
} from '../../src/domain/apiTypes';
import type { AppDatabase } from '../db/client';
import type { BlobStorageAdapter } from '../storage/blobStorage';

export { ALL_TASK_MODEL_SLOTS };
export type { CodexCliStatus, ModelOnboardingStatus, ProviderKind, TaskModelSlot };

export class ModelNotConfiguredError extends Error {
  constructor(
    public readonly slot: TaskModelSlot,
    message?: string,
  ) {
    super(message ?? `No active model provider bound to slot "${slot}".`);
    this.name = 'ModelNotConfiguredError';
  }
}

export interface StructuredGenerateInput<T> {
  slot: Exclude<TaskModelSlot, 'embedding'>;
  schemaName: string;
  /** Must use .nullable() (or optional auto-wrapped by zodToStrictJsonSchema) for strict JSON Schema compatibility */
  outputSchema: z.ZodType<T>;
  systemInstruction: string;
  userPrompt: string;
  attachments?: Array<{
    buffer: Buffer;
    mimeType: string;
    filename?: string;
    localPath?: string;
  }>;
}

/**
 * hq#18: inputs of one parser status probe. `preferredCliHarnessId` is the live
 * Sidekick CLI (an explicit `null` means "none selected" and is honoured verbatim);
 * `multimodalConfigured` is the state of the multimodal_ingest slot; and
 * `precomputedCliHarnesses` are CLI statuses of the SAME probe round so the probe
 * never re-probes every CLI.
 */
export interface ParserStatusProbeOptions {
  preferredCliHarnessId?: CliHarnessId | null;
  multimodalConfigured?: boolean;
  /** Metadata of the same multimodal_ingest slot, shared by every status surface. */
  multimodalProviderLabel?: string | null;
  multimodalIsRemote?: boolean;
  precomputedCliHarnesses?: ReadonlyArray<CliHarnessStatus>;
  /**
   * hq#18 R3 P1-2: the REAL sampling moment (`Date.now()` basis) of
   * `precomputedCliHarnesses`. The host-CLI-vision cache lifetime always counts from
   * this timestamp; a list older than the vision TTL is never reused as a fresh
   * probe round and never renews the cached expiry.
   */
  precomputedCliHarnessesCheckedAtMs?: number;
  /**
   * Host-CLI-vision cache generation observed when `precomputedCliHarnesses` was
   * captured. A list from an older generation (a binding changed meanwhile) is ignored
   * instead of being published into the newer cache.
   */
  precomputedGeneration?: number;
}

/**
 * Plan metadata of the multimodal_ingest slot. Every surface that computes
 * `plannedRoute` must use this same triple.
 */
export interface MultimodalPlanContext {
  configured: boolean;
  providerLabel: string | null;
  isRemote: boolean;
}

export interface ModelRouterInterface {
  isSlotConfigured(slot: TaskModelSlot): Promise<boolean>;
  getSlotProviderKind?(slot: TaskModelSlot): Promise<ProviderKind | null>;
  /**
   * hq#18: resolves the CLI harness currently selected in Sidekick
   * (`activeCliHarnessId`), following the strict `deep_reasoning ->
   * fast_extract` rule for BOTH auto-bound and manually bound slots.
   * Returns `null` when no CLI provider kind is active. Implementations MUST
   * never call the parser status probe (no recursion).
   */
  resolveActiveCliHarnessId?(): Promise<CliHarnessId | null>;
  /** Same multimodal slot metadata the onboarding status uses for `plannedRoute`. */
  getMultimodalPlanContext?(): Promise<MultimodalPlanContext>;
  getOnboardingStatus(): Promise<ModelOnboardingStatus>;
  generateStructured<T>(
    input: StructuredGenerateInput<T>,
  ): Promise<{ data: T; providerId: string; modelId: string }>;
  embedTexts(
    texts: string[],
    opts?: { isQuery?: boolean },
  ): Promise<{ vectors: number[][]; modelId: string; embeddingSpaceId?: string }>;
}

export interface SkillExecutionContext {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ModelRouterInterface;
  /**
   * Application-level default PDF/modality parser. The built-in multimodal slicer
   * uses it when no explicit `parser` was given to `createMultimodalSlicerSkill`, so
   * a shared/default skill registry still parses with the app's CLI environment.
   */
  modalityParser?: ModalityParserAdapter;
  projectId: string;
  stage?: StageId;
  emitStep?: (stepLabel: string) => void;
  emitTokenDelta?: (delta: string) => void;
}

export interface SkillModule<TInput = unknown, TOutput = unknown> {
  name: string;
  slot: TaskModelSlot | 'none';
  skillMdPath: string;
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  run(input: TInput, ctx: SkillExecutionContext): Promise<TOutput>;
}

const JSON_SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
]);

function makeSchemaNullable(propSchema: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...propSchema };

  if ('const' in clone) {
    if (clone.const === null) return clone;
    return {
      anyOf: [clone, { type: 'null' }],
    };
  }

  if (
    clone.type === 'object' ||
    clone.type === 'array' ||
    ('enum' in clone && Array.isArray(clone.enum) && !clone.enum.includes(null))
  ) {
    return {
      anyOf: [clone, { type: 'null' }],
    };
  }

  if (typeof clone.type === 'string') {
    if (clone.type === 'null') return clone;
    clone.type = [clone.type, 'null'];
    if (Array.isArray(clone.enum) && !clone.enum.includes(null)) {
      clone.enum = [...clone.enum, null];
    }
    return clone;
  }

  if (Array.isArray(clone.type)) {
    if (clone.type.includes('object') || clone.type.includes('array')) {
      if (clone.type.includes('null')) return clone;
      return {
        anyOf: [clone, { type: 'null' }],
      };
    }
    if (!clone.type.includes('null')) {
      clone.type = [...clone.type, 'null'];
    }
    if (Array.isArray(clone.enum) && !clone.enum.includes(null)) {
      clone.enum = [...clone.enum, null];
    }
    return clone;
  }

  if (Array.isArray(clone.anyOf)) {
    const hasNull = clone.anyOf.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        ((entry as Record<string, unknown>).type === 'null' ||
          (entry as Record<string, unknown>).const === null ||
          (Array.isArray((entry as Record<string, unknown>).type) &&
            ((entry as Record<string, unknown>).type as unknown[]).includes('null'))),
    );
    if (!hasNull) {
      clone.anyOf = [...clone.anyOf, { type: 'null' }];
    }
    return clone;
  }

  return {
    anyOf: [clone, { type: 'null' }],
  };
}

function sanitizeJsonSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchemaNode(item));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }

  const raw = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(raw)) {
    if (k === '$schema') continue;
    if (JSON_SCHEMA_MAP_KEYWORDS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      const mapOut: Record<string, unknown> = {};
      for (const [entryKey, entryVal] of Object.entries(v as Record<string, unknown>)) {
        mapOut[entryKey] = sanitizeJsonSchemaNode(entryVal);
      }
      out[k] = mapOut;
      continue;
    }
    out[k] = sanitizeJsonSchemaNode(v);
  }

  const isObjectSchema =
    out.type === 'object' ||
    (Array.isArray(out.type) && out.type.includes('object')) ||
    (out.properties !== undefined && typeof out.properties === 'object' && out.properties !== null);

  if (isObjectSchema) {
    const hasExplicitRecordValueSchema =
      out.additionalProperties !== undefined && typeof out.additionalProperties === 'object';

    if (!hasExplicitRecordValueSchema) {
      out.additionalProperties = false;
    }

    if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
      const props = { ...(out.properties as Record<string, Record<string, unknown>>) };
      const existingRequired = new Set<string>(
        Array.isArray(out.required)
          ? out.required.filter((k): k is string => typeof k === 'string')
          : [],
      );
      const allKeys = Object.keys(props);
      for (const key of allKeys) {
        if (!existingRequired.has(key) && props[key] && typeof props[key] === 'object') {
          props[key] = makeSchemaNullable(props[key]);
        }
      }
      out.properties = props;
      out.required = allKeys;
    } else if (!hasExplicitRecordValueSchema) {
      out.properties = {};
      out.required = [];
    }
  }

  return out;
}

/**
 * Converts a Zod v4 schema into a strict JSON Schema compatible with
 * Gemini `responseJsonSchema`, OpenAI `strict: true`, and `codex exec --output-schema`:
 * - Inlines reused sub-schemas (`reused: 'inline'`)
 * - Strips `$schema` at root and nested nodes
 * - Guarantees `additionalProperties: false` and `required: Object.keys(properties)` on all object nodes
 */
export function zodToStrictJsonSchema(zodSchema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(zodSchema, {
    target: 'draft-2020-12',
    reused: 'inline',
  });
  return sanitizeJsonSchemaNode(generated) as Record<string, unknown>;
}

export const EMBEDDING_DIMENSIONS = 768;

/**
 * Normalizes any provider embedding vector (`384`, `768`, `1536`, `3072`, etc.)
 * into an IEEE-754 finite L2-unit `vector(768)`:
 * - Slices prefix `0..767` when `> 768` (MRL truncation)
 * - Zero-pads tail when `< 768`
 * - Replaces `NaN` / `±Infinity` / `-0` with `0`
 * - Pre-scales by `maxAbs` before `Math.hypot` so extreme finite `float64` values near `Number.MAX_VALUE`
 *   never overflow to `Infinity` and always normalize cleanly into `float4`-safe `[-1, 1]` unit vectors.
 */
export function normalizeEmbeddingTo768(vec: ReadonlyArray<number>): number[] {
  const out = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  if (!Array.isArray(vec) || vec.length === 0) {
    return out;
  }

  const copyLen = Math.min(vec.length, EMBEDDING_DIMENSIONS);
  let maxAbs = 0;
  for (let i = 0; i < copyLen; i++) {
    const raw = vec[i];
    const clean = typeof raw === 'number' && Number.isFinite(raw) ? (raw === 0 ? 0 : raw) : 0;
    out[i] = clean;
    const abs = Math.abs(clean);
    if (abs > maxAbs) {
      maxAbs = abs;
    }
  }

  if (maxAbs > 0) {
    const scaled = new Array<number>(EMBEDDING_DIMENSIONS);
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      scaled[i] = out[i]! / maxAbs;
    }
    const norm = Math.hypot(...scaled);
    if (norm > 0 && Number.isFinite(norm)) {
      for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
        const unit = scaled[i]! / norm;
        out[i] = unit === 0 ? 0 : unit;
      }
    }
  }

  return out;
}

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  slot?: TaskModelSlot | 'none';
  stage?: StageId | 'all';
  version?: string | number;
  triggers?: string[];
  [key: string]: unknown;
}

export interface SkillMarkdownDocument {
  frontmatter: SkillFrontmatter;
  body: string;
  raw: string;
  filePath: string;
}

function stripInlineYamlComment(val: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (val[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < val.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(val[i - 1]!))) {
      return val.slice(0, i).trim();
    }
  }
  return val.trim();
}

function splitInlineYamlFlowSequence(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += "'";
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '\\' && i + 1 < inner.length) {
        current += inner[i + 1]!;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      bracketDepth++;
      current += ch;
      continue;
    }
    if (ch === ']' || ch === '}') {
      if (bracketDepth > 0) bracketDepth--;
      current += ch;
      continue;
    }
    if (ch === ',' && bracketDepth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        items.push(trimmed);
      }
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    items.push(tail);
  }
  return items;
}

function parseYamlScalar(rawVal: string): unknown {
  const cleaned = stripInlineYamlComment(rawVal);
  if (cleaned === '' || cleaned === 'null' || cleaned === '~') return null;
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;

  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    const quote = cleaned[0];
    const inner = cleaned.slice(1, -1);
    if (quote === '"') {
      return inner.replace(/\\([nrt"\\])/g, (_match, esc: string) => {
        switch (esc) {
          case 'n':
            return '\n';
          case 'r':
            return '\r';
          case 't':
            return '\t';
          case '"':
            return '"';
          case '\\':
            return '\\';
          default:
            return esc;
        }
      });
    }
    return inner.replace(/''/g, "'");
  }

  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    return splitInlineYamlFlowSequence(inner).map((item) => parseYamlScalar(item));
  }

  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned);
    if (Number.isFinite(num)) return num;
  }

  return cleaned;
}

function formatBlockScalar(
  style: '|' | '>',
  chomp: '-' | '+' | undefined,
  rawBlockLines: string[],
): string {
  const blockLines = [...rawBlockLines];
  let trailingEmptyCount = 0;
  while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
    blockLines.pop();
    trailingEmptyCount++;
  }

  if (blockLines.length === 0) {
    return chomp === '+' ? '\n'.repeat(trailingEmptyCount) : '';
  }

  let core: string;
  if (style === '|') {
    core = blockLines.join('\n');
  } else {
    const segments: string[] = [];
    let currentPara: string[] = [];
    let emptyRun = 0;

    for (const bl of blockLines) {
      if (bl === '') {
        if (currentPara.length > 0) {
          segments.push(currentPara.join(' '));
          currentPara = [];
        }
        emptyRun++;
      } else {
        if (emptyRun > 0 && segments.length > 0) {
          segments.push('\n'.repeat(emptyRun));
        }
        emptyRun = 0;
        currentPara.push(bl.trim());
      }
    }
    if (currentPara.length > 0) {
      segments.push(currentPara.join(' '));
    }

    let folded = '';
    for (const seg of segments) {
      folded += seg;
    }
    core = folded;
  }

  if (chomp === '-') {
    return core;
  }
  if (chomp === '+') {
    return `${core}\n${'\n'.repeat(trailingEmptyCount)}`;
  }
  return `${core}\n`;
}

function parseSimpleYamlFrontmatter(yamlBlock: string): SkillFrontmatter {
  const result: SkillFrontmatter = {};
  if (!yamlBlock.trim()) {
    return result;
  }

  const lines = yamlBlock.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) {
      i++;
      continue;
    }

    const key = kvMatch[1]!;
    const rest = stripInlineYamlComment(kvMatch[2]!);

    const blockHeaderMatch = /^([|>])(?:([+-])?\d*|\d+([+-]))$/.exec(rest);
    if (blockHeaderMatch) {
      const style = blockHeaderMatch[1] as '|' | '>';
      const chomp = (blockHeaderMatch[2] ?? blockHeaderMatch[3]) as '-' | '+' | undefined;
      const blockLines: string[] = [];
      i++;
      let baseIndent: number | null = null;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (nextLine.trim() === '') {
          blockLines.push('');
          i++;
          continue;
        }
        const indentMatch = /^(\s+)/.exec(nextLine);
        if (!indentMatch) break;
        const indent = indentMatch[1]!.length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i++;
      }
      result[key] = formatBlockScalar(style, chomp, blockLines);
      continue;
    }

    if (rest === '') {
      i++;
      const listItems: unknown[] = [];
      const nestedMap: Record<string, unknown> = {};
      let mode: 'unknown' | 'list' | 'map' = 'unknown';

      while (i < lines.length) {
        const nextLine = lines[i]!;
        const nextTrimmed = nextLine.trim();
        if (!nextTrimmed || nextTrimmed.startsWith('#')) {
          i++;
          continue;
        }
        if (!/^\s+/.test(nextLine)) {
          break;
        }
        const itemMatch = /^\s+-(?:\s+(.*))?$/.exec(nextLine);
        if (itemMatch && (mode === 'unknown' || mode === 'list')) {
          mode = 'list';
          listItems.push(parseYamlScalar(itemMatch[1] ?? ''));
          i++;
          continue;
        }
        const subKvMatch = /^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(nextLine);
        if (subKvMatch && (mode === 'unknown' || mode === 'map')) {
          mode = 'map';
          nestedMap[subKvMatch[1]!] = parseYamlScalar(subKvMatch[2]!);
          i++;
          continue;
        }
        break;
      }

      if (mode === 'list') {
        result[key] = listItems;
      } else if (mode === 'map') {
        result[key] = nestedMap;
      } else {
        result[key] = null;
      }
      continue;
    }

    result[key] = parseYamlScalar(kvMatch[2]!);
    i++;
  }

  return result;
}

/**
 * Loads `SKILL.md` from a skill directory or explicit `.md` file path,
 * parsing YAML frontmatter + Markdown instruction body.
 */
export function loadSkillMarkdown(skillDirOrPath: string): SkillMarkdownDocument {
  const resolved = path.resolve(skillDirOrPath);
  let filePath = resolved;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    filePath = path.join(resolved, 'SKILL.md');
  } else if (!resolved.toLowerCase().endsWith('.md')) {
    filePath = path.join(resolved, 'SKILL.md');
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  const fenceMatch = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!fenceMatch) {
    return {
      frontmatter: {},
      body: normalized.trim(),
      raw,
      filePath,
    };
  }

  const [, yamlText = '', markdownBody = ''] = fenceMatch;
  return {
    frontmatter: parseSimpleYamlFrontmatter(yamlText),
    body: markdownBody.trim(),
    raw,
    filePath,
  };
}
