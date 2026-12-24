import type { CliHarnessId, CliHarnessStatus } from '../../src/domain/apiTypes';
import { AntigravityAcpProviderAdapter } from '../providers/antigravityAcpProvider';
import {
  VISION_CLI_HARNESS_PRIORITY,
  detectVisionCliHarnesses,
  normalizeHarnessId,
  runClaudeVisionTurn,
  runDshVisionTurn,
  runPiVisionTurn,
  visionHarnessesFromStatuses,
  type CliHarnessOptions,
  type VisionCliHarnessInfo,
  type VisionCliProtocol,
} from '../providers/cliHarnessRegistry';
import { CodexCliProviderAdapter } from '../providers/codexCliProvider';
import type { ModalityParseInput, ModalityParserContext, PdfExtractionStats } from './modalityParser';
import { clampInt, isDisabledFlagValue } from './parserShared';
import {
  detectAvailablePdfRenderers,
  type PdfRenderBackend,
  type PdfRendererAvailability,
  type RenderedPdfPage,
} from './pdfPageRenderer';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';
import {
  VISION_EXTRACTION_SYSTEM_INSTRUCTION,
  runVisionPdfPipeline,
} from './visionExtractionContract';

export const DEFAULT_HOST_CLI_VISION_CONCURRENCY = 2;
export const DEFAULT_AGY_VISION_CONCURRENCY = 3;
export const MAX_HOST_CLI_VISION_CONCURRENCY = 6;
export const MAX_HOST_CLI_VISION_BATCH_PAGES = 4;
export const DEFAULT_HOST_CLI_VISION_TIMEOUT_MS = 90_000;

export interface HostCliVisionStatus {
  available: boolean; ready: boolean; disabled: boolean; selectedHarness: CliHarnessId | null;
  selectedProtocol: VisionCliProtocol | null; pinnedHarness: CliHarnessId | null;
  harnesses: VisionCliHarnessInfo[]; renderers: PdfRendererAvailability;
  defaultBatchPages?: number; defaultConcurrency?: number; statusText: string;
}
export interface HostCliVisionParseOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>; harnessOptions?: CliHarnessOptions;
  harnessId?: CliHarnessId; preferredHarnessId?: CliHarnessId | null; allowPureJsFallback?: boolean;
  maxPages?: number; dpi?: number; concurrency?: number; batchPages?: number;
  timeoutMs?: number; modelId?: string; signal?: AbortSignal; forceRenderBackend?: PdfRenderBackend;
}
export type HostCliVisionParseResult =
  | { ok: true; blocks: PPStructureLayoutBlock[]; numPages: number; harnessId: CliHarnessId; protocol: VisionCliProtocol; elapsedMs: number; provenance: 'host_cli_vision'; renderBackend: PdfRenderBackend; pdfExtractionStats?: PdfExtractionStats }
  | { ok: false; reason: string; harnessId: CliHarnessId | null; elapsedMs: number };
export interface HostCliVisionRawProbe { harnesses: VisionCliHarnessInfo[]; renderers: PdfRendererAvailability }
export interface HostCliVisionStatusExtras { harnessId?: CliHarnessId; precomputedHarnesses?: ReadonlyArray<CliHarnessStatus>; precomputedRenderers?: PdfRendererAvailability }

function selectVisionHarness(
  harnesses: ReadonlyArray<VisionCliHarnessInfo>,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  explicitHarnessId?: CliHarnessId,
  preferredHarnessId?: CliHarnessId | null,
): { disabled: boolean; pinnedHarness: CliHarnessId | null; selected: VisionCliHarnessInfo | null; reason?: string } {
  const rawVisionPin = env.FIELDNOTES_VISION_CLI_HARNESS;
  if (!explicitHarnessId && rawVisionPin && isDisabledFlagValue(rawVisionPin)) {
    return { disabled: true, pinnedHarness: null, selected: null, reason: 'Host CLI vision disabled via FIELDNOTES_VISION_CLI_HARNESS.' };
  }
  const pinned = explicitHarnessId ?? normalizeHarnessId(rawVisionPin);
  if (pinned) {
    const match = harnesses.find((h) => h.id === pinned);
    return match?.ready
      ? { disabled: false, pinnedHarness: pinned, selected: match }
      : { disabled: false, pinnedHarness: pinned, selected: null, reason: `Pinned vision CLI harness "${pinned}" is not ready (${match?.statusText || 'not installed'}).` };
  }
  const readyList = harnesses.filter((h) => h.ready);
  if (readyList.length === 0) {
    return { disabled: false, pinnedHarness: null, selected: null, reason: 'No ready host CLI vision harness (codex/agy/local/claude/dsh) detected.' };
  }
  for (const candidateId of [normalizeHarnessId(preferredHarnessId), normalizeHarnessId(env.FIELDNOTES_CLI_HARNESS), ...VISION_CLI_HARNESS_PRIORITY]) {
    if (!candidateId) continue;
    const match = readyList.find((h) => h.id === candidateId);
    if (match) return { disabled: false, pinnedHarness: null, selected: match };
  }
  return { disabled: false, pinnedHarness: null, selected: readyList[0] ?? null };
}

export function defaultBatchSizeForHarness(_harnessId: CliHarnessId): number {
  return 1;
}

export function defaultConcurrencyForHarness(harnessId: CliHarnessId): number {
  return harnessId === 'agy' ? DEFAULT_AGY_VISION_CONCURRENCY : DEFAULT_HOST_CLI_VISION_CONCURRENCY;
}

export async function probeHostCliVisionRaw(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  opts?: CliHarnessOptions,
  extras?: Pick<HostCliVisionStatusExtras, 'precomputedHarnesses' | 'precomputedRenderers'>,
): Promise<HostCliVisionRawProbe> {
  const sourceEnv = env ?? opts?.env ?? process.env;
  const [harnesses, renderers] = await Promise.all([
    extras?.precomputedHarnesses
      ? Promise.resolve(visionHarnessesFromStatuses(extras.precomputedHarnesses, sourceEnv))
      : detectVisionCliHarnesses({ ...opts, env: sourceEnv }),
    extras?.precomputedRenderers ? Promise.resolve(extras.precomputedRenderers) : detectAvailablePdfRenderers(sourceEnv),
  ]);
  return { harnesses, renderers };
}

/** Pure selection policy over a raw probe: hard pins > Sidekick preference > `FIELDNOTES_CLI_HARNESS` > priority list. */
export function deriveHostCliVisionStatus(
  raw: HostCliVisionRawProbe,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  preferredHarnessId?: CliHarnessId | null,
  explicitHarnessId?: CliHarnessId,
): HostCliVisionStatus {
  const { harnesses, renderers } = raw;
  const selection = selectVisionHarness(harnesses, env, explicitHarnessId, preferredHarnessId);
  const hasNativeRenderer = renderers.preferredBackend !== 'pure_js_fallback';
  const selectedId = selection.selected?.id ?? null;
  const defaultBatchPages = selectedId
    ? clampInt(env.FIELDNOTES_VISION_BATCH_PAGES, defaultBatchSizeForHarness(selectedId), 1, MAX_HOST_CLI_VISION_BATCH_PAGES)
    : undefined;
  const defaultConcurrency = selectedId
    ? clampInt(env.FIELDNOTES_VISION_CONCURRENCY, defaultConcurrencyForHarness(selectedId), 1, MAX_HOST_CLI_VISION_CONCURRENCY)
    : undefined;

  const statusText = selection.disabled
    ? selection.reason || 'Host CLI vision disabled.'
    : !selection.selected
      ? selection.reason || 'No ready host CLI vision harness detected.'
      : !hasNativeRenderer
        ? `Host CLI vision harness "${selection.selected.id}" (${selection.selected.protocol}) is ready, but no native PDF rasterizer (pdftoppm/pymupdf/gs) was found.`
        : `Host CLI vision ready via ${selection.selected.id} (${selection.selected.protocol}) + ${renderers.preferredBackend}.`;

  return {
    available: Boolean(selection.selected),
    ready: Boolean(selection.selected && hasNativeRenderer),
    disabled: selection.disabled,
    selectedHarness: selectedId,
    selectedProtocol: selection.selected?.protocol ?? null,
    pinnedHarness: selection.pinnedHarness,
    harnesses,
    renderers,
    ...(defaultBatchPages !== undefined ? { defaultBatchPages } : {}),
    ...(defaultConcurrency !== undefined ? { defaultConcurrency } : {}),
    statusText,
  };
}

export async function getHostCliVisionStatus(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  opts?: CliHarnessOptions,
  preferredHarnessId?: CliHarnessId | null,
  extras?: HostCliVisionStatusExtras,
): Promise<HostCliVisionStatus> {
  const sourceEnv = env ?? opts?.env ?? process.env;
  return deriveHostCliVisionStatus(await probeHostCliVisionRaw(sourceEnv, opts, extras), sourceEnv, preferredHarnessId, extras?.harnessId);
}

const IMAGE_PATH_TURN_RUNNERS = {
  pi: runPiVisionTurn,
  claude: runClaudeVisionTurn,
  dsh: runDshVisionTurn,
} as const;

function throwIfHostCliAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error && signal.reason.name === 'AbortError') throw signal.reason;
  const err = new Error('Host CLI vision parsing cancelled by caller AbortSignal.');
  err.name = 'AbortError';
  throw err;
}

/** Rasterizes PDF pages to temp PNGs, dispatches to the selected host CLI harness, and always cleans up temp files. */
export async function parsePdfWithHostCliVision(
  input: Pick<ModalityParseInput, 'buffer' | 'filename' | 'title' | 'localPath'>,
  ctx?: Partial<ModalityParserContext>,
  opts?: HostCliVisionParseOptions,
): Promise<HostCliVisionParseResult> {
  const signal = opts?.signal ?? ctx?.signal;
  throwIfHostCliAborted(signal);
  const startedAt = Date.now();
  const sourceEnv = opts?.env ?? opts?.harnessOptions?.env ?? process.env;
  const timeoutMs = clampInt(opts?.timeoutMs ?? sourceEnv.FIELDNOTES_VISION_TIMEOUT_MS, DEFAULT_HOST_CLI_VISION_TIMEOUT_MS, 100, 600_000);
  const cliOpts: CliHarnessOptions = { ...opts?.harnessOptions, execTimeoutMs: timeoutMs, env: sourceEnv };

  const harnesses = await detectVisionCliHarnesses(cliOpts);
  throwIfHostCliAborted(signal);
  const selection = selectVisionHarness(harnesses, sourceEnv, opts?.harnessId, opts?.preferredHarnessId);
  if (!selection.selected) {
    return {
      ok: false,
      reason: selection.reason || 'No ready host CLI vision harness available.',
      harnessId: selection.pinnedHarness,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }
  const chosen = selection.selected;
  const concurrency = clampInt(opts?.concurrency ?? sourceEnv.FIELDNOTES_VISION_CONCURRENCY, defaultConcurrencyForHarness(chosen.id), 1, MAX_HOST_CLI_VISION_CONCURRENCY);
  const batchPages = clampInt(opts?.batchPages ?? sourceEnv.FIELDNOTES_VISION_BATCH_PAGES, defaultBatchSizeForHarness(chosen.id), 1, MAX_HOST_CLI_VISION_BATCH_PAGES);

  const dispatchBatch = async (batch: RenderedPdfPage[], userPrompt: string): Promise<string> => {
    throwIfHostCliAborted(signal);
    const turnBase = { systemInstruction: VISION_EXTRACTION_SYSTEM_INSTRUCTION, userPrompt, modelId: opts?.modelId, signal };
    if (chosen.id === 'agy') {
      const adapter = new AntigravityAcpProviderAdapter({ agyPath: cliOpts.agyPath, scratchDir: cliOpts.scratchDir, execTimeoutMs: timeoutMs, env: sourceEnv as NodeJS.ProcessEnv });
      return (await adapter.runVisionPrompt({ ...turnBase, images: batch.map((p) => ({ data: p.pngBuffer.toString('base64'), mimeType: 'image/png' })), preferFastVision: true })).replyText;
    }
    const imagePaths = batch.map((p) => p.pngPath);
    if (chosen.id === 'codex') {
      const adapter = new CodexCliProviderAdapter({ codexPath: cliOpts.codexPath, scratchDir: cliOpts.scratchDir, execTimeoutMs: timeoutMs, env: sourceEnv as NodeJS.ProcessEnv });
      return (await adapter.runVisionExec({ ...turnBase, imagePaths, timeoutMs })).replyText;
    }
    return (await IMAGE_PATH_TURN_RUNNERS[chosen.id]({ ...turnBase, imagePaths, timeoutMs }, cliOpts)).replyText;
  };

  const res = await runVisionPdfPipeline({
    input, ctx, signal, startedAt, env: sourceEnv, keepFiles: true, allowPureJsFallback: opts?.allowPureJsFallback,
    maxPages: opts?.maxPages, dpi: opts?.dpi, forceRenderBackend: opts?.forceRenderBackend, concurrency, batchPages,
    provenance: 'host_cli_vision', parserMode: 'host_cli_vision', accelerator: `host_cli_vision:${chosen.id}`,
    emitStepMessage: `Rasterizing PDF pages for ${chosen.id} (${chosen.protocol}) vision`,
    missingBufferError: 'Missing PDF buffer for host CLI vision parsing.',
    noNativeRasterizerError: 'No native PDF rasterizer (pdftoppm/pymupdf/gs) available for host CLI vision.',
    emptyOutputError: (p) => `Host CLI "${chosen.id}" returned empty vision output on pages [${p.join(',')}].`,
    emptyBlocksError: (p) => `Host CLI "${chosen.id}" returned unparseable or empty JSON blocks on pages [${p.join(',')}].`,
    defaultFailureReason: `Host CLI vision (${chosen.id}) returned no extractable document blocks.`,
    dispatchBatch: (batch, prompt) => dispatchBatch(batch, prompt),
  });
  throwIfHostCliAborted(signal);
  return res.ok
    ? { ...res, harnessId: chosen.id, protocol: chosen.protocol, provenance: 'host_cli_vision' }
    : { ...res, harnessId: chosen.id };
}
