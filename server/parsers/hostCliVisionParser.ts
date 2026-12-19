import fs from 'node:fs/promises';
import type { CliHarnessId, CliHarnessStatus } from '../../src/domain/apiTypes';
import { AntigravityAcpProviderAdapter } from '../providers/antigravityAcpProvider';
import {
  VISION_CLI_HARNESS_PRIORITY,
  detectVisionCliHarnesses,
  normalizeHarnessId,
  visionHarnessesFromStatuses,
  runClaudeVisionTurn,
  runDshVisionTurn,
  runPiVisionTurn,
  type CliHarnessOptions,
  type VisionCliHarnessInfo,
  type VisionCliProtocol,
} from '../providers/cliHarnessRegistry';
import { CodexCliProviderAdapter } from '../providers/codexCliProvider';
import type { ModalityParseInput, ModalityParserContext } from './modalityParser';
import {
  detectAvailablePdfRenderers,
  renderPdfPagesToPng,
  type PdfRenderBackend,
  type PdfRendererAvailability,
  type RenderedPdfPage,
} from './pdfPageRenderer';
import type { PPStructureLayoutBlock } from './ppStructureV3Parser';
import {
  VISION_EXTRACTION_SYSTEM_INSTRUCTION,
  buildVisionPageExtractionPrompt,
  parseVisionExtractionToBlocks,
} from './visionExtractionContract';

export const DEFAULT_HOST_CLI_VISION_CONCURRENCY = 2;
export const DEFAULT_AGY_VISION_CONCURRENCY = 3;
export const MAX_HOST_CLI_VISION_CONCURRENCY = 6;
export const MAX_HOST_CLI_VISION_BATCH_PAGES = 4;
export const DEFAULT_HOST_CLI_VISION_TIMEOUT_MS = 90_000;

export interface HostCliVisionStatus {
  available: boolean;
  ready: boolean;
  disabled: boolean;
  selectedHarness: CliHarnessId | null;
  selectedProtocol: VisionCliProtocol | null;
  pinnedHarness: CliHarnessId | null;
  harnesses: VisionCliHarnessInfo[];
  renderers: PdfRendererAvailability;
  defaultBatchPages?: number;
  defaultConcurrency?: number;
  statusText: string;
}

export interface HostCliVisionParseOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  harnessOptions?: CliHarnessOptions;
  harnessId?: CliHarnessId;
  /**
   * Soft preference (hq#18): usually the CLI currently selected in Sidekick
   * (`activeCliHarnessId`). Unlike `harnessId` (a hard pin that FAILS when the
   * harness is not ready), a missing/not-ready soft preference falls back
   * smoothly to `FIELDNOTES_CLI_HARNESS` and then `VISION_CLI_HARNESS_PRIORITY`.
   */
  preferredHarnessId?: CliHarnessId | null;
  allowPureJsFallback?: boolean;
  maxPages?: number;
  dpi?: number;
  concurrency?: number;
  batchPages?: number;
  timeoutMs?: number;
  modelId?: string;
  signal?: AbortSignal;
  forceRenderBackend?: PdfRenderBackend;
}

export type HostCliVisionParseResult =
  | {
      ok: true;
      blocks: PPStructureLayoutBlock[];
      numPages: number;
      harnessId: CliHarnessId;
      protocol: VisionCliProtocol;
      elapsedMs: number;
      provenance: 'host_cli_vision';
      renderBackend: PdfRenderBackend;
    }
  | {
      ok: false;
      reason: string;
      harnessId: CliHarnessId | null;
      elapsedMs: number;
    };

function isDisabledHarnessValue(raw: string | undefined): boolean {
  const clean = (raw ?? '').trim().toLowerCase();
  return clean === 'disabled' || clean === 'none' || clean === 'false' || clean === 'off';
}

function clampInt(
  raw: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const num =
    typeof raw === 'number'
      ? raw
      : raw !== undefined && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function selectVisionHarness(
  harnesses: ReadonlyArray<VisionCliHarnessInfo>,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  explicitHarnessId?: CliHarnessId,
  preferredHarnessId?: CliHarnessId | null,
): {
  disabled: boolean;
  pinnedHarness: CliHarnessId | null;
  selected: VisionCliHarnessInfo | null;
  reason?: string;
} {
  const rawVisionPin = env.FIELDNOTES_VISION_CLI_HARNESS;
  if (!explicitHarnessId && isDisabledHarnessValue(rawVisionPin)) {
    return {
      disabled: true,
      pinnedHarness: null,
      selected: null,
      reason: 'Host CLI vision disabled via FIELDNOTES_VISION_CLI_HARNESS.',
    };
  }

  // Level 1-2 (hard pins): explicit harnessId wins over the env pin; a pinned
  // harness that is not ready fails instead of falling back.
  const pinned = explicitHarnessId ?? normalizeHarnessId(rawVisionPin);
  if (pinned) {
    const match = harnesses.find((h) => h.id === pinned);
    if (match && match.ready) {
      return { disabled: false, pinnedHarness: pinned, selected: match };
    }
    return {
      disabled: false,
      pinnedHarness: pinned,
      selected: null,
      reason: `Pinned vision CLI harness "${pinned}" is not ready (${match?.statusText || 'not installed'}).`,
    };
  }

  const readyList = harnesses.filter((h) => h.ready);
  if (readyList.length === 0) {
    return {
      disabled: false,
      pinnedHarness: null,
      selected: null,
      reason: 'No ready host CLI vision harness (codex/agy/local/claude/dsh) detected.',
    };
  }

  // Level 3 (soft preference, hq#18): the CLI currently selected in Sidekick.
  // Normalized + valid + ready -> selected; otherwise fall through smoothly.
  const softPreferred = normalizeHarnessId(preferredHarnessId);
  if (softPreferred) {
    const softMatch = readyList.find((h) => h.id === softPreferred);
    if (softMatch) {
      return { disabled: false, pinnedHarness: null, selected: softMatch };
    }
  }

  // Level 4 (soft general pin): FIELDNOTES_CLI_HARNESS
  const preferredGeneral = normalizeHarnessId(env.FIELDNOTES_CLI_HARNESS);
  if (preferredGeneral) {
    const prefMatch = readyList.find((h) => h.id === preferredGeneral);
    if (prefMatch) {
      return { disabled: false, pinnedHarness: null, selected: prefMatch };
    }
  }

  for (const id of VISION_CLI_HARNESS_PRIORITY) {
    const match = readyList.find((h) => h.id === id);
    if (match) {
      return { disabled: false, pinnedHarness: null, selected: match };
    }
  }

  return { disabled: false, pinnedHarness: null, selected: readyList[0] ?? null };
}

/**
 * Default pages-per-batch for each host CLI vision harness.
 * Empirically, `agy` achieves peak throughput (~3.13x) at p1/c3 (1 page per turn × 3 concurrent workers).
 */
export function defaultBatchSizeForHarness(_harnessId: CliHarnessId): number {
  return 1;
}

/**
 * Default concurrent worker count for each host CLI vision harness.
 * `agy` defaults to 3 parallel single-page workers (p1/c3); other harnesses default to 2.
 */
export function defaultConcurrencyForHarness(harnessId: CliHarnessId): number {
  return harnessId === 'agy'
    ? DEFAULT_AGY_VISION_CONCURRENCY
    : DEFAULT_HOST_CLI_VISION_CONCURRENCY;
}

async function runWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) break;
      results[current] = await worker(items[current]!, current);
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/** Raw (preference-independent) probe result: what is installed/ready and which rasterizers exist. */
export interface HostCliVisionRawProbe {
  harnesses: VisionCliHarnessInfo[];
  renderers: PdfRendererAvailability;
}

export interface HostCliVisionStatusExtras {
  /** Explicit hard pin (wins over every env pin, never falls back). */
  harnessId?: CliHarnessId;
  /**
   * Already-probed CLI harness statuses from the SAME probe round (e.g. the model
   * router). When given, no CLI is probed again.
   */
  precomputedHarnesses?: ReadonlyArray<CliHarnessStatus>;
  /** Reuse an already-probed renderer availability instead of probing PDF rasterizers again. */
  precomputedRenderers?: PdfRendererAvailability;
}

/** Probes harnesses + PDF renderers without applying any selection policy. */
export async function probeHostCliVisionRaw(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  opts?: CliHarnessOptions,
  extras?: Pick<HostCliVisionStatusExtras, 'precomputedHarnesses' | 'precomputedRenderers'>,
): Promise<HostCliVisionRawProbe> {
  const sourceEnv = env ?? opts?.env ?? process.env;
  const mergedCliOpts: CliHarnessOptions = {
    ...opts,
    env: sourceEnv,
  };
  const [harnesses, renderers] = await Promise.all([
    extras?.precomputedHarnesses
      ? Promise.resolve(visionHarnessesFromStatuses(extras.precomputedHarnesses, sourceEnv))
      : detectVisionCliHarnesses(mergedCliOpts),
    extras?.precomputedRenderers
      ? Promise.resolve(extras.precomputedRenderers)
      : detectAvailablePdfRenderers(sourceEnv),
  ]);
  return { harnesses, renderers };
}

/**
 * Pure selection policy over a raw probe: explicit hard pin > env hard pin >
 * soft preference (Sidekick-selected CLI) > `FIELDNOTES_CLI_HARNESS` > priority list.
 */
export function deriveHostCliVisionStatus(
  raw: HostCliVisionRawProbe,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  preferredHarnessId?: CliHarnessId | null,
  explicitHarnessId?: CliHarnessId,
): HostCliVisionStatus {
  const { harnesses, renderers } = raw;
  const sourceEnv = env;
  const selection = selectVisionHarness(
    harnesses,
    sourceEnv,
    explicitHarnessId,
    preferredHarnessId,
  );
  const hasNativeRenderer = renderers.preferredBackend !== 'pure_js_fallback';
  const available = Boolean(selection.selected);
  const ready = Boolean(selection.selected && hasNativeRenderer);
  const selectedId = selection.selected?.id ?? null;
  const defaultBatchPages = selectedId
    ? clampInt(
        sourceEnv.FIELDNOTES_VISION_BATCH_PAGES,
        defaultBatchSizeForHarness(selectedId),
        1,
        MAX_HOST_CLI_VISION_BATCH_PAGES,
      )
    : undefined;
  const defaultConcurrency = selectedId
    ? clampInt(
        sourceEnv.FIELDNOTES_VISION_CONCURRENCY,
        defaultConcurrencyForHarness(selectedId),
        1,
        MAX_HOST_CLI_VISION_CONCURRENCY,
      )
    : undefined;

  let statusText: string;
  if (selection.disabled) {
    statusText = selection.reason || 'Host CLI vision disabled.';
  } else if (!selection.selected) {
    statusText = selection.reason || 'No ready host CLI vision harness detected.';
  } else if (!hasNativeRenderer) {
    statusText = `Host CLI vision harness "${selection.selected.id}" (${selection.selected.protocol}) is ready, but no native PDF rasterizer (pdftoppm/pymupdf/gs) was found.`;
  } else {
    statusText = `Host CLI vision ready via ${selection.selected.id} (${selection.selected.protocol}) + ${renderers.preferredBackend}.`;
  }

  return {
    available,
    ready,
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

/**
 * Probes host CLI harnesses (`codex`, `agy`, local deploy, `claude`, `dsh`) and PDF renderers
 * to determine whether host CLI vision acceleration is ready.
 */
export async function getHostCliVisionStatus(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  opts?: CliHarnessOptions,
  preferredHarnessId?: CliHarnessId | null,
  extras?: HostCliVisionStatusExtras,
): Promise<HostCliVisionStatus> {
  const sourceEnv = env ?? opts?.env ?? process.env;
  const raw = await probeHostCliVisionRaw(sourceEnv, opts, extras);
  return deriveHostCliVisionStatus(raw, sourceEnv, preferredHarnessId, extras?.harnessId);
}

/**
 * Parses a PDF document by rasterizing pages into isolated temporary PNG files (`keepFiles: true`),
 * dispatching batched vision requests to the selected host CLI harness (`agy`, `codex`, `gemini`, `pi`, `claude`),
 * and ALWAYS cleaning up all temporary PNG files in `finally`.
 */
export async function parsePdfWithHostCliVision(
  input: Pick<ModalityParseInput, 'buffer' | 'filename' | 'title' | 'localPath'>,
  ctx?: Partial<ModalityParserContext>,
  opts?: HostCliVisionParseOptions,
): Promise<HostCliVisionParseResult> {
  const startedAt = Date.now();
  const sourceEnv = opts?.env ?? opts?.harnessOptions?.env ?? process.env;

  let pdfBuffer = input.buffer;
  if ((!pdfBuffer || pdfBuffer.byteLength === 0) && input.localPath) {
    try {
      pdfBuffer = await fs.readFile(input.localPath);
    } catch (err) {
      return {
        ok: false,
        reason: `Failed to read PDF file: ${err instanceof Error ? err.message : String(err)}`,
        harnessId: null,
        elapsedMs: Math.max(1, Date.now() - startedAt),
      };
    }
  }

  if (!pdfBuffer || pdfBuffer.byteLength === 0) {
    return {
      ok: false,
      reason: 'Missing PDF buffer for host CLI vision parsing.',
      harnessId: null,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const timeoutMs = clampInt(
    opts?.timeoutMs ?? sourceEnv.FIELDNOTES_VISION_TIMEOUT_MS,
    DEFAULT_HOST_CLI_VISION_TIMEOUT_MS,
    100,
    600_000,
  );
  const cliOpts: CliHarnessOptions = {
    ...opts?.harnessOptions,
    execTimeoutMs: timeoutMs,
    env: sourceEnv,
  };

  const harnesses = await detectVisionCliHarnesses(cliOpts);
  const selection = selectVisionHarness(
    harnesses,
    sourceEnv,
    opts?.harnessId,
    opts?.preferredHarnessId,
  );
  if (!selection.selected) {
    return {
      ok: false,
      reason: selection.reason || 'No ready host CLI vision harness available.',
      harnessId: selection.pinnedHarness,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const chosen = selection.selected;
  const concurrency = clampInt(
    opts?.concurrency ?? sourceEnv.FIELDNOTES_VISION_CONCURRENCY,
    defaultConcurrencyForHarness(chosen.id),
    1,
    MAX_HOST_CLI_VISION_CONCURRENCY,
  );
  const batchPages = clampInt(
    opts?.batchPages ?? sourceEnv.FIELDNOTES_VISION_BATCH_PAGES,
    defaultBatchSizeForHarness(chosen.id),
    1,
    MAX_HOST_CLI_VISION_BATCH_PAGES,
  );

  ctx?.emitStep?.(`Rasterizing PDF pages for ${chosen.id} (${chosen.protocol}) vision`);

  let rendered: Awaited<ReturnType<typeof renderPdfPagesToPng>>;
  try {
    rendered = await renderPdfPagesToPng(pdfBuffer, {
      maxPages: opts?.maxPages,
      dpi: opts?.dpi,
      env: sourceEnv,
      keepFiles: true,
      forceBackend: opts?.forceRenderBackend,
    });
  } catch (err) {
    return {
      ok: false,
      reason: `PDF rasterization failed: ${err instanceof Error ? err.message : String(err)}`,
      harnessId: chosen.id,
      elapsedMs: Math.max(1, Date.now() - startedAt),
    };
  }

  try {
    if (rendered.backend === 'pure_js_fallback' && !opts?.allowPureJsFallback) {
      return {
        ok: false,
        reason:
          'No native PDF rasterizer (pdftoppm/pymupdf/gs) available for host CLI vision.',
        harnessId: chosen.id,
        elapsedMs: Math.max(1, Date.now() - startedAt),
      };
    }

    const batches: RenderedPdfPage[][] = [];
    for (let i = 0; i < rendered.pages.length; i += batchPages) {
      batches.push(rendered.pages.slice(i, i + batchPages));
    }

    const filename = input.filename || input.title || 'document.pdf';

    const dispatchBatch = async (
      batch: ReadonlyArray<RenderedPdfPage>,
    ): Promise<string> => {
      const pageNumbers = batch.map((p) => p.pageNo);
      const userPrompt = buildVisionPageExtractionPrompt({
        filename,
        pageNumbers,
        totalPages: rendered.totalPages,
      });

      switch (chosen.id) {
        case 'agy': {
          const adapter = new AntigravityAcpProviderAdapter({
            agyPath: cliOpts.agyPath,
            scratchDir: cliOpts.scratchDir,
            execTimeoutMs: timeoutMs,
            env: sourceEnv as NodeJS.ProcessEnv,
          });
          const res = await adapter.runVisionPrompt({
            systemInstruction: VISION_EXTRACTION_SYSTEM_INSTRUCTION,
            userPrompt,
            images: batch.map((p) => ({
              data: p.pngBuffer.toString('base64'),
              mimeType: 'image/png',
            })),
            modelId: opts?.modelId,
            preferFastVision: true,
            signal: opts?.signal,
          });
          return res.replyText;
        }
        case 'codex': {
          const adapter = new CodexCliProviderAdapter({
            codexPath: cliOpts.codexPath,
            scratchDir: cliOpts.scratchDir,
            execTimeoutMs: timeoutMs,
            env: sourceEnv as NodeJS.ProcessEnv,
          });
          const res = await adapter.runVisionExec({
            systemInstruction: VISION_EXTRACTION_SYSTEM_INSTRUCTION,
            userPrompt,
            imagePaths: batch.map((p) => p.pngPath),
            modelId: opts?.modelId,
            timeoutMs,
            signal: opts?.signal,
          });
          return res.replyText;
        }
        case 'pi': {
          const res = await runPiVisionTurn(
            {
              systemInstruction: VISION_EXTRACTION_SYSTEM_INSTRUCTION,
              userPrompt,
              imagePaths: batch.map((p) => p.pngPath),
              modelId: opts?.modelId,
              timeoutMs,
              signal: opts?.signal,
            },
            cliOpts,
          );
          return res.replyText;
        }
        case 'claude': {
          const res = await runClaudeVisionTurn(
            {
              systemInstruction: VISION_EXTRACTION_SYSTEM_INSTRUCTION,
              userPrompt,
              imagePaths: batch.map((p) => p.pngPath),
              modelId: opts?.modelId,
              timeoutMs,
              signal: opts?.signal,
            },
            cliOpts,
          );
          return res.replyText;
        }
        case 'dsh': {
          const res = await runDshVisionTurn(
            {
              systemInstruction: VISION_EXTRACTION_SYSTEM_INSTRUCTION,
              userPrompt,
              imagePaths: batch.map((p) => p.pngPath),
              modelId: opts?.modelId,
              timeoutMs,
              signal: opts?.signal,
            },
            cliOpts,
          );
          return res.replyText;
        }
      }
    };

    const batchOutcomes = await runWithConcurrency(
      batches,
      concurrency,
      async (
        batch,
      ): Promise<{ ok: true; blocks: PPStructureLayoutBlock[] } | { ok: false; error: string }> => {
        const pageNumbers = batch.map((p) => p.pageNo);
        try {
          const replyText = await dispatchBatch(batch);
          if (!replyText.trim()) {
            return {
              ok: false,
              error: `Host CLI "${chosen.id}" returned empty vision output on pages [${pageNumbers.join(',')}].`,
            };
          }
          const blocks = parseVisionExtractionToBlocks(replyText, pageNumbers, {
            provenance: 'host_cli_vision',
            parserMode: 'host_cli_vision',
            accelerator: `host_cli_vision:${chosen.id}`,
          });
          if (blocks.length === 0) {
            return {
              ok: false,
              error: `Host CLI "${chosen.id}" returned unparseable or empty JSON blocks on pages [${pageNumbers.join(',')}].`,
            };
          }
          return { ok: true, blocks };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    );

    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const allBlocks: PPStructureLayoutBlock[] = [];
    const errors: string[] = [];

    for (const outcome of batchOutcomes) {
      if (outcome.ok) {
        for (const blk of outcome.blocks) {
          allBlocks.push({
            ...blk,
            structuredPayload: {
              ...(blk.structuredPayload ?? {}),
              parserProvenance: 'host_cli_vision',
              parserMode: 'host_cli_vision',
              accelerator: `host_cli_vision:${chosen.id}`,
              elapsedMs,
            },
          });
        }
      } else {
        errors.push(outcome.error);
      }
    }

    if (allBlocks.length === 0) {
      return {
        ok: false,
        reason:
          errors[0] ||
          `Host CLI vision (${chosen.id}) returned no extractable document blocks.`,
        harnessId: chosen.id,
        elapsedMs,
      };
    }

    return {
      ok: true,
      blocks: allBlocks,
      numPages: rendered.totalPages,
      harnessId: chosen.id,
      protocol: chosen.protocol,
      elapsedMs,
      provenance: 'host_cli_vision',
      renderBackend: rendered.backend,
    };
  } finally {
    await rendered.cleanup();
  }
}
