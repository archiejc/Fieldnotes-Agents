import type {
  SidekickErrorPayload,
  SidekickMessageFinalPayload,
  SidekickPageUpdatePayload,
  SidekickSseEvent,
  SidekickSseEventName,
  SidekickStatePatchPayload,
  SidekickStepPlanPayload,
  SidekickStepProgressPayload,
  SidekickStreamRequest,
  SidekickTokenDeltaPayload,
} from './wireTypes';

export interface RecordedSseEvent {
  event: SidekickSseEventName | string;
  rawData: string;
  data: unknown;
  typed: SidekickSseEvent | null;
  elapsedMs: number;
}

export interface StreamSidekickOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  timeoutMs?: number;
  onEvent?: (ev: RecordedSseEvent) => void | Promise<void>;
}

export interface SidekickSseRunResult {
  httpStatus: number;
  contentType: string | null;
  headers: Record<string, string>;
  events: RecordedSseEvent[];
  stepPlan: SidekickStepPlanPayload | null;
  stepProgressList: SidekickStepProgressPayload[];
  tokenDeltas: string[];
  statePatches: SidekickStatePatchPayload[];
  pageUpdates: SidekickPageUpdatePayload[];
  messageFinal: SidekickMessageFinalPayload | null;
  errorEvent: SidekickErrorPayload | null;
  errorBody: unknown;
  aborted: boolean;
  durationMs: number;
}

const KNOWN_SSE_EVENT_NAMES = new Set<string>([
  'step_plan',
  'step_progress',
  'token_delta',
  'state_patch',
  'page_update',
  'message_final',
  'error',
]);

function toTypedSidekickEvent(
  eventName: string,
  parsedData: unknown,
): SidekickSseEvent | null {
  if (!KNOWN_SSE_EVENT_NAMES.has(eventName) || !parsedData || typeof parsedData !== 'object') {
    return null;
  }
  switch (eventName as SidekickSseEventName) {
    case 'step_plan':
      return { event: 'step_plan', data: parsedData as SidekickStepPlanPayload };
    case 'step_progress':
      return { event: 'step_progress', data: parsedData as SidekickStepProgressPayload };
    case 'token_delta':
      return { event: 'token_delta', data: parsedData as SidekickTokenDeltaPayload };
    case 'state_patch':
      return { event: 'state_patch', data: parsedData as SidekickStatePatchPayload };
    case 'page_update':
      return { event: 'page_update', data: parsedData as SidekickPageUpdatePayload };
    case 'message_final':
      return { event: 'message_final', data: parsedData as SidekickMessageFinalPayload };
    case 'error':
      return { event: 'error', data: parsedData as SidekickErrorPayload };
    default:
      return null;
  }
}

export function parseSingleSseBlock(
  rawBlock: string,
  elapsedMs = 0,
): RecordedSseEvent | null {
  const lines = rawBlock.split(/\r?\n/);
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue; // Ignore empty or comment/heartbeat lines
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      eventName = value.trim();
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  const rawData = dataLines.join('\n');
  let parsed: unknown = rawData;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    // Preserve raw string when payload is non-JSON (e.g. [DONE])
  }

  return {
    event: eventName,
    rawData,
    data: parsed,
    typed: toTypedSidekickEvent(eventName, parsed),
    elapsedMs,
  };
}

/**
 * Streams a POST text/event-stream request (e.g. /api/projects/:projectId/sidekick/stream),
 * parsing SSE frames incrementally across arbitrary UTF-8/TCP chunk boundaries.
 */
export async function streamSidekickSse(
  streamUrl: string,
  payload: SidekickStreamRequest | Record<string, unknown> | string,
  options: StreamSidekickOptions = {},
): Promise<SidekickSseRunResult> {
  const startedAt = performance.now();
  const timeoutMs = options.timeoutMs ?? 45_000;
  const internalAbort = new AbortController();

  const onExternalAbort = (): void => {
    internalAbort.abort(options.signal?.reason ?? new Error('Caller aborted SSE stream'));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    internalAbort.abort(new Error(`SSE stream timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const events: RecordedSseEvent[] = [];
  let stepPlan: SidekickStepPlanPayload | null = null;
  const stepProgressList: SidekickStepProgressPayload[] = [];
  const tokenDeltas: string[] = [];
  const statePatches: SidekickStatePatchPayload[] = [];
  const pageUpdates: SidekickPageUpdatePayload[] = [];
  let messageFinal: SidekickMessageFinalPayload | null = null;
  let errorEvent: SidekickErrorPayload | null = null;
  let errorBody: unknown = null;
  let aborted = false;
  let httpStatus = 0;
  let contentType: string | null = null;
  const responseHeaders: Record<string, string> = {};

  const recordParsedEvent = async (ev: RecordedSseEvent): Promise<void> => {
    events.push(ev);
    if (ev.typed) {
      switch (ev.typed.event) {
        case 'step_plan':
          stepPlan = ev.typed.data;
          break;
        case 'step_progress':
          stepProgressList.push(ev.typed.data);
          break;
        case 'token_delta':
          tokenDeltas.push(ev.typed.data.delta);
          break;
        case 'state_patch':
          statePatches.push(ev.typed.data);
          break;
        case 'page_update':
          pageUpdates.push(ev.typed.data);
          break;
        case 'message_final':
          messageFinal = ev.typed.data;
          break;
        case 'error':
          errorEvent = ev.typed.data;
          break;
      }
    }
    if (options.onEvent) {
      await options.onEvent(ev);
    }
  };

  try {
    const bodyText =
      typeof payload === 'string' ? payload : JSON.stringify(payload);
    const res = await fetch(streamUrl, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream, application/json',
        'Content-Type': 'application/json',
        ...options.headers,
      },
      body: bodyText,
      signal: internalAbort.signal,
    });

    httpStatus = res.status;
    contentType = res.headers.get('content-type');
    res.headers.forEach((v, k) => {
      responseHeaders[k.toLowerCase()] = v;
    });

    const isEventStream = (contentType ?? '').toLowerCase().includes('text/event-stream');
    if (!isEventStream || !res.body) {
      const rawText = await res.text();
      try {
        errorBody = rawText ? JSON.parse(rawText) : null;
      } catch {
        errorBody = rawText;
      }
      return {
        httpStatus,
        contentType,
        headers: responseHeaders,
        events,
        stepPlan,
        stepProgressList,
        tokenDeltas,
        statePatches,
        pageUpdates,
        messageFinal,
        errorEvent,
        errorBody,
        aborted,
        durationMs: performance.now() - startedAt,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) {
          break;
        }
        const rawBlock = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSingleSseBlock(
          rawBlock,
          performance.now() - startedAt,
        );
        if (parsed) {
          await recordParsedEvent(parsed);
        }
      }
    }

    if (buffer.trim().length > 0) {
      const parsed = parseSingleSseBlock(buffer, performance.now() - startedAt);
      if (parsed) {
        await recordParsedEvent(parsed);
      }
    }
  } catch (err: unknown) {
    if (
      internalAbort.signal.aborted ||
      options.signal?.aborted ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      aborted = true;
    } else {
      throw err;
    }
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    httpStatus,
    contentType,
    headers: responseHeaders,
    events,
    stepPlan,
    stepProgressList,
    tokenDeltas,
    statePatches,
    pageUpdates,
    messageFinal,
    errorEvent,
    errorBody,
    aborted,
    durationMs: performance.now() - startedAt,
  };
}
