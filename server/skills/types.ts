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
import type { ProjectMirrorService } from '../storage/projectMirror';

export { ALL_TASK_MODEL_SLOTS };
export type { CodexCliStatus, ModelOnboardingStatus, ProviderKind, TaskModelSlot };

export class ModelNotConfiguredError extends Error {
  constructor(public readonly slot: TaskModelSlot, message?: string) {
    super(message ?? `No active model provider bound to slot "${slot}".`);
    this.name = 'ModelNotConfiguredError';
  }
}

export interface StructuredGenerateInput<T> {
  slot: Exclude<TaskModelSlot, 'embedding'>;
  schemaName: string;
  /** Must use .nullable() (or optional auto-wrapped by zodToStrictJsonSchema). */
  outputSchema: z.ZodType<T>;
  systemInstruction: string;
  userPrompt: string;
  attachments?: Array<{ buffer: Buffer; mimeType: string; filename?: string; localPath?: string }>;
  signal?: AbortSignal;
}

export interface ParserStatusProbeOptions {
  preferredCliHarnessId?: CliHarnessId | null;
  multimodalConfigured?: boolean;
  multimodalProviderLabel?: string | null;
  multimodalIsRemote?: boolean;
  precomputedCliHarnesses?: ReadonlyArray<CliHarnessStatus>;
  precomputedCliHarnessesCheckedAtMs?: number;
  precomputedGeneration?: number;
}

export interface MultimodalPlanContext {
  configured: boolean;
  providerLabel: string | null;
  isRemote: boolean;
}

export interface ModelRouterInterface {
  isSlotConfigured(slot: TaskModelSlot): Promise<boolean>;
  getSlotProviderKind?(slot: TaskModelSlot): Promise<ProviderKind | null>;
  resolveActiveCliHarnessId?(): Promise<CliHarnessId | null>;
  getMultimodalPlanContext?(): Promise<MultimodalPlanContext>;
  getOnboardingStatus(): Promise<ModelOnboardingStatus>;
  generateStructured<T>(
    input: StructuredGenerateInput<T>,
  ): Promise<{ data: T; providerId: string; modelId: string }>;
  embedTexts(
    texts: string[],
    opts?: { isQuery?: boolean; signal?: AbortSignal },
  ): Promise<{ vectors: number[][]; modelId: string; embeddingSpaceId?: string }>;
}

export interface SkillExecutionContext {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ModelRouterInterface;
  modalityParser?: ModalityParserAdapter;
  projectMirror?: ProjectMirrorService;
  projectId: string;
  stage?: StageId;
  signal?: AbortSignal;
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
  'properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas',
]);

function isNullSchemaBranch(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const r = entry as Record<string, unknown>;
  return r.type === 'null' || r.const === null || (Array.isArray(r.type) && r.type.includes('null'));
}

function makeSchemaNullable(propSchema: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...propSchema };
  if ('const' in clone) return clone.const === null ? clone : { anyOf: [clone, { type: 'null' }] };
  if (
    clone.type === 'object' ||
    clone.type === 'array' ||
    ('enum' in clone && Array.isArray(clone.enum) && !clone.enum.includes(null))
  ) {
    return { anyOf: [clone, { type: 'null' }] };
  }
  if (typeof clone.type === 'string') {
    if (clone.type === 'null') return clone;
    clone.type = [clone.type, 'null'];
    if (Array.isArray(clone.enum) && !clone.enum.includes(null)) clone.enum = [...clone.enum, null];
    return clone;
  }
  if (Array.isArray(clone.type)) {
    if (clone.type.includes('null')) return clone;
    if (clone.type.includes('object') || clone.type.includes('array')) {
      return { anyOf: [clone, { type: 'null' }] };
    }
    clone.type = [...clone.type, 'null'];
    if (Array.isArray(clone.enum) && !clone.enum.includes(null)) clone.enum = [...clone.enum, null];
    return clone;
  }
  if (Array.isArray(clone.anyOf)) {
    if (!clone.anyOf.some(isNullSchemaBranch)) clone.anyOf = [...clone.anyOf, { type: 'null' }];
    return clone;
  }
  return { anyOf: [clone, { type: 'null' }] };
}

function sanitizeJsonSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeJsonSchemaNode);
  if (!node || typeof node !== 'object') return node;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === '$schema') continue;
    if (JSON_SCHEMA_MAP_KEYWORDS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      const mapOut: Record<string, unknown> = {};
      for (const [ek, ev] of Object.entries(v as Record<string, unknown>)) {
        mapOut[ek] = sanitizeJsonSchemaNode(ev);
      }
      out[k] = mapOut;
    } else {
      out[k] = sanitizeJsonSchemaNode(v);
    }
  }

  const isObj =
    out.type === 'object' ||
    (Array.isArray(out.type) && out.type.includes('object')) ||
    (out.properties !== undefined && typeof out.properties === 'object' && out.properties !== null);
  if (!isObj) return out;

  const hasRecordSchema =
    out.additionalProperties !== undefined && typeof out.additionalProperties === 'object';
  if (!hasRecordSchema) out.additionalProperties = false;

  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const props = { ...(out.properties as Record<string, Record<string, unknown>>) };
    const req = new Set(
      Array.isArray(out.required) ? out.required.filter((k): k is string => typeof k === 'string') : [],
    );
    const allKeys = Object.keys(props);
    for (const key of allKeys) {
      if (!req.has(key) && props[key] && typeof props[key] === 'object') {
        props[key] = makeSchemaNullable(props[key]);
      }
    }
    out.properties = props;
    out.required = allKeys;
  } else if (!hasRecordSchema) {
    out.properties = {};
    out.required = [];
  }
  return out;
}

/** Converts a Zod v4 schema into strict JSON Schema (inline reused defs, no `$schema`, all object keys required). */
export function zodToStrictJsonSchema(zodSchema: z.ZodType): Record<string, unknown> {
  return sanitizeJsonSchemaNode(
    z.toJSONSchema(zodSchema, { target: 'draft-2020-12', reused: 'inline' }),
  ) as Record<string, unknown>;
}

export const EMBEDDING_DIMENSIONS = 768;

/** Normalizes any embedding vector into a finite L2-unit `vector(768)` (pre-scaled to avoid overflow). */
export function normalizeEmbeddingTo768(vec: ReadonlyArray<number>): number[] {
  const out = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  if (!Array.isArray(vec) || vec.length === 0) return out;

  const copyLen = Math.min(vec.length, EMBEDDING_DIMENSIONS);
  let maxAbs = 0;
  for (let i = 0; i < copyLen; i++) {
    const raw = vec[i];
    const clean = typeof raw === 'number' && Number.isFinite(raw) ? (raw === 0 ? 0 : raw) : 0;
    out[i] = clean;
    const abs = Math.abs(clean);
    if (abs > maxAbs) maxAbs = abs;
  }

  if (maxAbs > 0) {
    const scaled = out.map((v) => v / maxAbs);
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

/** Scans a YAML value respecting single/double quotes and optional flow-sequence splitting. */
function scanYaml(val: string, splitCommas: boolean): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let depth = 0;

  for (let i = 0; i < val.length; i++) {
    const ch = val[i]!;
    if (quote === "'") {
      cur += ch;
      if (ch === "'" && val[i + 1] === "'") {
        cur += "'";
        i++;
      }
      else if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < val.length) {
        cur += val[i + 1]!;
        i++;
      }
      else if (ch === '"') quote = null;
      continue;
    }
    if (!splitCommas && ch === '#' && (i === 0 || /\s/.test(val[i - 1]!))) break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (splitCommas && (ch === '[' || ch === '{')) {
      depth++;
      cur += ch;
      continue;
    }
    if (splitCommas && (ch === ']' || ch === '}')) {
      if (depth > 0) depth--;
      cur += ch;
      continue;
    }
    if (splitCommas && ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const stripInlineYamlComment = (val: string): string => scanYaml(val, false)[0] ?? '';

const YAML_UNESCAPE: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

function parseYamlScalar(rawVal: string): unknown {
  const cleaned = stripInlineYamlComment(rawVal);
  if (cleaned === '' || cleaned === 'null' || cleaned === '~') return null;
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    const inner = cleaned.slice(1, -1);
    return cleaned[0] === '"'
      ? inner.replace(/\\([nrt"\\])/g, (_, esc: string) => YAML_UNESCAPE[esc] ?? esc)
      : inner.replace(/''/g, "'");
  }
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    return inner ? scanYaml(inner, true).map(parseYamlScalar) : [];
  }
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned);
    if (Number.isFinite(num)) return num;
  }
  return cleaned;
}

function formatBlockScalar(style: '|' | '>', chomp: '-' | '+' | undefined, rawLines: string[]): string {
  const lines = [...rawLines];
  let trailing = 0;
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
    trailing++;
  }
  if (lines.length === 0) return chomp === '+' ? '\n'.repeat(trailing) : '';

  let core: string;
  if (style === '|') {
    core = lines.join('\n');
  } else {
    const segs: string[] = [];
    let para: string[] = [];
    let emptyRun = 0;
    for (const bl of lines) {
      if (bl === '') {
        if (para.length > 0) {
          segs.push(para.join(' '));
          para = [];
        }
        emptyRun++;
      } else {
        if (emptyRun > 0 && segs.length > 0) segs.push('\n'.repeat(emptyRun));
        emptyRun = 0;
        para.push(bl.trim());
      }
    }
    if (para.length > 0) segs.push(para.join(' '));
    core = segs.join('');
  }
  return chomp === '-' ? core : chomp === '+' ? `${core}\n${'\n'.repeat(trailing)}` : `${core}\n`;
}

function parseSimpleYamlFrontmatter(yamlBlock: string): SkillFrontmatter {
  const result: SkillFrontmatter = {};
  if (!yamlBlock.trim()) return result;

  const lines = yamlBlock.split('\n');
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!trimmed || trimmed.startsWith('#') || !kv) {
      i++;
      continue;
    }

    const key = kv[1]!;
    const rest = stripInlineYamlComment(kv[2]!);
    const blockMatch = /^([|>])(?:([+-])?\d*|\d+([+-]))$/.exec(rest);
    if (blockMatch) {
      const style = blockMatch[1] as '|' | '>';
      const chomp = (blockMatch[2] ?? blockMatch[3]) as '-' | '+' | undefined;
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      for (i++; i < lines.length; i++) {
        const next = lines[i]!;
        if (next.trim() === '') {
          blockLines.push('');
          continue;
        }
        const indentMatch = /^(\s+)/.exec(next);
        if (!indentMatch) break;
        baseIndent ??= indentMatch[1]!.length;
        if (indentMatch[1]!.length < baseIndent) break;
        blockLines.push(next.slice(baseIndent));
      }
      result[key] = formatBlockScalar(style, chomp, blockLines);
      continue;
    }

    if (rest === '') {
      const listItems: unknown[] = [];
      const nestedMap: Record<string, unknown> = {};
      let mode: 'unknown' | 'list' | 'map' = 'unknown';
      for (i++; i < lines.length; i++) {
        const next = lines[i]!;
        const nt = next.trim();
        if (!nt || nt.startsWith('#')) continue;
        if (!/^\s+/.test(next)) break;
        const item = /^\s+-(?:\s+(.*))?$/.exec(next);
        if (item && mode !== 'map') {
          mode = 'list';
          listItems.push(parseYamlScalar(item[1] ?? ''));
          continue;
        }
        const sub = /^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(next);
        if (sub && mode !== 'list') {
          mode = 'map';
          nestedMap[sub[1]!] = parseYamlScalar(sub[2]!);
          continue;
        }
        break;
      }
      result[key] = mode === 'list' ? listItems : mode === 'map' ? nestedMap : null;
      continue;
    }

    result[key] = parseYamlScalar(kv[2]!);
    i++;
  }
  return result;
}

/** Loads `SKILL.md` from a directory or `.md` path and parses its YAML frontmatter + body. */
export function loadSkillMarkdown(skillDirOrPath: string): SkillMarkdownDocument {
  const resolved = path.resolve(skillDirOrPath);
  const filePath =
    (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) || !resolved.toLowerCase().endsWith('.md')
      ? path.join(resolved, 'SKILL.md')
      : resolved;

  const raw = fs.readFileSync(filePath, 'utf8');
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const fence = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalized);
  return fence
    ? { frontmatter: parseSimpleYamlFrontmatter(fence[1] ?? ''), body: (fence[2] ?? '').trim(), raw, filePath }
    : { frontmatter: {}, body: normalized.trim(), raw, filePath };
}
