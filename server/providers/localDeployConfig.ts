import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestProviderErrorKind } from '../../src/domain/apiTypes';

export interface LocalDeployAutoConfig {
  found: boolean;
  configSource: 'pi_config' | 'none';
  providerName: string | null;
  serviceName: string | null;
  baseUrl: string | null;
  defaultModel: string | null;
  configuredModels: string[];
}

export const DEFAULT_LOCAL_DEPLOY_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_KAPITSA_PRIMARY_BASE_URL = DEFAULT_LOCAL_DEPLOY_BASE_URL;
export const DEFAULT_KAPITSA_ALT_BASE_URL = 'http://127.0.0.1:18012/v1';

/**
 * Kapitsa-first default endpoints:
 * - Primary default prefill: `http://127.0.0.1:8000/v1` (Mac Studio Kapitsa, `/v1/models` & `/health` -> 200 OK)
 * - Secondary Kapitsa endpoint: `http://127.0.0.1:18012/v1` (`/v1/models` -> 404, `/health` -> 200 OK)
 * Ollama (`11434`) and LM Studio (`1234`) remain optional compatible presets in UI.
 */
export const DEFAULT_KAPITSA_CANDIDATE_URLS: ReadonlyArray<string> = [
  DEFAULT_LOCAL_DEPLOY_BASE_URL,
  DEFAULT_KAPITSA_ALT_BASE_URL,
];

export interface LocalDeployProbeOptions {
  baseUrl: string;
  apiKey?: string | null;
  configuredModels?: ReadonlyArray<string>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface LocalDeployProbeResult {
  ok: boolean;
  reachable: boolean;
  healthy: boolean;
  probeKind: 'openai_models' | 'health_endpoint' | 'none';
  latencyMs: number;
  detectedModels: string[];
  statusText: string;
  httpStatus?: number;
  errorKind?: TestProviderErrorKind;
  timeoutSec?: number;
}

export const DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC = 60;
export const MIN_LOCAL_DEPLOY_TIMEOUT_SEC = 5;
export const MAX_LOCAL_DEPLOY_TIMEOUT_SEC = 600;
export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC * 1000;

export function normalizeLocalTimeoutSec(
  raw: unknown,
  fallback = DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
): number {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const rounded = Math.round(num);
  return Math.min(
    MAX_LOCAL_DEPLOY_TIMEOUT_SEC,
    Math.max(MIN_LOCAL_DEPLOY_TIMEOUT_SEC, rounded),
  );
}

export function inferLocalServiceName(
  baseUrl: string | null | undefined,
  providerName?: string | null,
): string | null {
  const cleanProvider = (providerName ?? '').trim();
  const cleanUrl = (baseUrl ?? '').trim();
  let port = '';
  if (cleanUrl) {
    try {
      port = new URL(cleanUrl).port;
    } catch {
      port = '';
    }
  }
  if (/kapitsa/i.test(cleanProvider)) {
    return 'Kapitsa';
  }
  if (port === '8000') {
    return cleanProvider && !/^mtplx$/i.test(cleanProvider) ? cleanProvider : 'Kapitsa';
  }
  if (port === '18012') {
    return cleanProvider && !/^mtplx$/i.test(cleanProvider) ? cleanProvider : 'Kapitsa';
  }
  if (port === '11434') {
    return cleanProvider || 'Ollama';
  }
  if (port === '1234') {
    return cleanProvider || 'LM Studio';
  }
  if (cleanProvider) {
    return /^mtplx$/i.test(cleanProvider) ? 'Kapitsa' : cleanProvider;
  }
  return cleanUrl ? 'Local OpenAI-Compatible' : null;
}

export function normalizeOrigin(rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeLocalBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function deriveHealthEndpointUrl(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.origin}/health`;
  } catch {
    return null;
  }
}

export function scrubSecretFromMessage(
  message: string,
  secret?: string | null,
): string {
  let out = message;
  const trimmed = (secret ?? '').trim();
  if (trimmed.length >= 4) {
    out = out.split(trimmed).join('[REDACTED]');
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]{6,}/gi, 'Bearer [REDACTED]');
}

export function resolvePiAgentDir(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string {
  const source = env ?? process.env;
  const explicit = source.PI_CODING_AGENT_DIR?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const homeDir = source.HOME?.trim() || os.homedir();
  return path.join(homeDir, '.pi', 'agent');
}

function extractModelIdsFromProviderEntry(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const obj = entry as Record<string, unknown>;
  const rawModels = obj.models;
  if (!Array.isArray(rawModels)) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawModels) {
    let id = '';
    if (typeof item === 'string') {
      id = item.trim();
    } else if (item && typeof item === 'object') {
      const m = item as Record<string, unknown>;
      if (typeof m.id === 'string' && m.id.trim()) {
        id = m.id.trim();
      } else if (typeof m.name === 'string' && m.name.trim()) {
        id = m.name.trim();
      }
    }
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Reads host local deployment configuration from `~/.pi/agent/settings.json` and
 * `~/.pi/agent/models.json` (respecting `PI_CODING_AGENT_DIR` / `HOME`).
 *
 * SECURITY INVARIANT: Never reads, returns, or logs any `apiKey` or credential value
 * from `models.json` or `settings.json`.
 */
export function readLocalDeployAutoConfig(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): LocalDeployAutoConfig {
  const agentDir = resolvePiAgentDir(env);
  const settingsPath = path.join(agentDir, 'settings.json');
  const modelsPath = path.join(agentDir, 'models.json');

  let defaultProvider: string | null = null;
  let defaultModel: string | null = null;

  try {
    if (fsSync.existsSync(settingsPath)) {
      const raw = fsSync.readFileSync(settingsPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.defaultProvider === 'string' && obj.defaultProvider.trim()) {
          defaultProvider = obj.defaultProvider.trim();
        }
        if (typeof obj.defaultModel === 'string' && obj.defaultModel.trim()) {
          defaultModel = obj.defaultModel.trim();
        }
      }
    }
  } catch {
    // Ignore malformed or unreadable settings.json
  }

  let selectedProviderName: string | null = defaultProvider;
  let baseUrl: string | null = null;
  let configuredModels: string[] = [];

  try {
    if (fsSync.existsSync(modelsPath)) {
      const raw = fsSync.readFileSync(modelsPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const root = parsed as Record<string, unknown>;
        const providers =
          root.providers &&
          typeof root.providers === 'object' &&
          !Array.isArray(root.providers)
            ? (root.providers as Record<string, unknown>)
            : null;

        if (providers) {
          let chosenKey: string | null = null;
          if (defaultProvider && Object.prototype.hasOwnProperty.call(providers, defaultProvider)) {
            chosenKey = defaultProvider;
          } else {
            for (const [key, val] of Object.entries(providers)) {
              if (
                val &&
                typeof val === 'object' &&
                !Array.isArray(val) &&
                normalizeLocalBaseUrl((val as Record<string, unknown>).baseUrl as string)
              ) {
                chosenKey = key;
                break;
              }
            }
          }

          if (chosenKey) {
            selectedProviderName = chosenKey;
            const entry = providers[chosenKey] as Record<string, unknown> | undefined;
            if (entry && typeof entry === 'object') {
              baseUrl = normalizeLocalBaseUrl(
                typeof entry.baseUrl === 'string' ? entry.baseUrl : null,
              );
              configuredModels = extractModelIdsFromProviderEntry(entry);
            }
          }
        }
      }
    }
  } catch {
    // Ignore malformed or unreadable models.json
  }

  if (defaultModel && !configuredModels.includes(defaultModel)) {
    configuredModels = [defaultModel, ...configuredModels];
  } else if (!defaultModel && configuredModels.length > 0) {
    defaultModel = configuredModels[0] ?? null;
  }

  const found = Boolean(baseUrl || configuredModels.length > 0);
  const serviceName = found
    ? inferLocalServiceName(baseUrl, selectedProviderName)
    : null;
  return {
    found,
    configSource: found ? 'pi_config' : 'none',
    providerName: selectedProviderName,
    serviceName,
    baseUrl,
    defaultModel,
    configuredModels,
  };
}

function parseModelsPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    let id = '';
    if (typeof item === 'string') {
      id = item.trim();
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === 'string' && rec.id.trim()) {
        id = rec.id.trim();
      } else if (typeof rec.name === 'string' && rec.name.trim()) {
        id = rec.name.trim();
      }
    }
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function mergeUniqueModels(
  primary: ReadonlyArray<string>,
  secondary: ReadonlyArray<string>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...primary, ...secondary]) {
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Live probes a local OpenAI-compatible inference server (Kapitsa :18012, vLLM-MLX :8000,
 * Ollama :11434, LM Studio :1234, etc.):
 * 1. Tries `GET <baseUrl>/models` (works for vLLM-MLX, Ollama, LM Studio, OpenAI).
 * 2. When `/models` returns 404/405/501 (e.g. Kapitsa on 18012), falls back to
 *    `GET <origin>/health` (expecting HTTP 2xx) and surfaces declared local models.
 * 3. NEVER sends an Authorization header when `apiKey` is empty/omitted, and NEVER echoes
 *    `apiKey` in status text or errors.
 */
export async function probeLocalDeployEndpoint(
  opts: LocalDeployProbeOptions,
): Promise<LocalDeployProbeResult> {
  const started = Date.now();
  const normalizedBase = normalizeLocalBaseUrl(opts.baseUrl);
  const configuredModels = mergeUniqueModels(opts.configuredModels ?? [], []);

  if (!normalizedBase) {
    return {
      ok: false,
      reachable: false,
      healthy: false,
      probeKind: 'none',
      latencyMs: Math.max(1, Date.now() - started),
      detectedModels: configuredModels,
      errorKind: 'invalid_url',
      statusText:
        'Invalid Base URL (expected http:// or https://, e.g. http://127.0.0.1:8000/v1).',
    };
  }

  const fetchImpl = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const cleanApiKey = (opts.apiKey ?? '').trim();

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (cleanApiKey.length > 0) {
      headers.Authorization = `Bearer ${cleanApiKey}`;
    }
    return headers;
  };

  const fetchWithTimeout = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const err = new Error(`Local endpoint probe timed out after ${timeoutMs}ms.`);
        err.name = 'AbortError';
        reject(err);
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        fetchImpl(url, {
          method: 'GET',
          headers: buildHeaders(),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const modelsUrl = `${normalizedBase}/models`;
  try {
    const res = await fetchWithTimeout(modelsUrl);
    const latencyMs = Math.max(1, Date.now() - started);

    if (res.ok) {
      let liveModels: string[] = [];
      try {
        const json = (await res.json()) as unknown;
        liveModels = parseModelsPayload(json);
      } catch {
        liveModels = [];
      }
      const detectedModels = mergeUniqueModels(liveModels, configuredModels);
      const svc = inferLocalServiceName(normalizedBase);
      return {
        ok: true,
        reachable: true,
        healthy: true,
        probeKind: 'openai_models',
        latencyMs,
        detectedModels,
        httpStatus: res.status,
        statusText:
          detectedModels.length > 0
            ? `${svc || 'Local endpoint'} connected (${detectedModels.length} model${detectedModels.length === 1 ? '' : 's'} detected via /models).`
            : `${svc || 'Local endpoint'} connected via /models.`,
      };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        reachable: true,
        healthy: false,
        probeKind: 'openai_models',
        latencyMs,
        detectedModels: configuredModels,
        httpStatus: res.status,
        errorKind: 'auth_failed',
        statusText: `Authentication failed (HTTP ${res.status}): the endpoint rejected the credentials. Verify the API Key or server auth settings.`,
      };
    }

    if (res.status >= 500) {
      return {
        ok: false,
        reachable: true,
        healthy: false,
        probeKind: 'openai_models',
        latencyMs,
        detectedModels: configuredModels,
        httpStatus: res.status,
        errorKind: 'server_error',
        statusText: `Local inference server internal error (HTTP ${res.status}) at ${modelsUrl}.`,
      };
    }

    // Kapitsa (18012) returns 404 on GET /v1/models while serving GET /health -> 200 {"status":"ok"}
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      const healthUrl = deriveHealthEndpointUrl(normalizedBase);
      if (healthUrl) {
        try {
          const healthRes = await fetchWithTimeout(healthUrl);
          const totalLatencyMs = Math.max(1, Date.now() - started);
          if (healthRes.ok) {
            let healthModels: string[] = [];
            try {
              const healthJson = (await healthRes.json()) as unknown;
              healthModels = parseModelsPayload(healthJson);
            } catch {
              healthModels = [];
            }
            const detectedModels = mergeUniqueModels(healthModels, configuredModels);
            const svc = inferLocalServiceName(normalizedBase);
            return {
              ok: true,
              reachable: true,
              healthy: true,
              probeKind: 'health_endpoint',
              latencyMs: totalLatencyMs,
              detectedModels,
              httpStatus: healthRes.status,
              statusText:
                detectedModels.length > 0
                  ? `${svc || 'Local endpoint'} connected via /health (${detectedModels.length} configured model${detectedModels.length === 1 ? '' : 's'}).`
                  : `${svc || 'Local endpoint'} connected via /health.`,
            };
          }
          if (healthRes.status === 401 || healthRes.status === 403) {
            return {
              ok: false,
              reachable: true,
              healthy: false,
              probeKind: 'health_endpoint',
              latencyMs: totalLatencyMs,
              detectedModels: configuredModels,
              httpStatus: healthRes.status,
              errorKind: 'auth_failed',
              statusText: `Authentication failed (HTTP ${healthRes.status}) on /health: the endpoint rejected the credentials. Verify the API Key or server auth settings.`,
            };
          }
          if (healthRes.status >= 500) {
            return {
              ok: false,
              reachable: true,
              healthy: false,
              probeKind: 'health_endpoint',
              latencyMs: totalLatencyMs,
              detectedModels: configuredModels,
              httpStatus: healthRes.status,
              errorKind: 'server_error',
              statusText: `Local inference server internal error (HTTP ${healthRes.status}) on /health.`,
            };
          }
          return {
            ok: false,
            reachable: true,
            healthy: false,
            probeKind: 'health_endpoint',
            latencyMs: totalLatencyMs,
            detectedModels: configuredModels,
            httpStatus: healthRes.status,
            errorKind: 'endpoint_not_found',
            statusText: `Endpoint not found (HTTP ${res.status} on /models and HTTP ${healthRes.status} on /health). Verify the Base URL path (e.g. /v1).`,
          };
        } catch (healthErr) {
          const totalLatencyMs = Math.max(1, Date.now() - started);
          const isHealthAbort =
            healthErr instanceof Error &&
            (healthErr.name === 'AbortError' ||
              healthErr.name === 'TimeoutError' ||
              /aborted|timeout|ETIMEDOUT/i.test(healthErr.message));
          const effectiveTimeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
          return {
            ok: false,
            reachable: false,
            healthy: false,
            probeKind: 'health_endpoint',
            latencyMs: totalLatencyMs,
            detectedModels: configuredModels,
            errorKind: isHealthAbort ? 'timeout' : 'network_unreachable',
            ...(isHealthAbort ? { timeoutSec: effectiveTimeoutSec } : {}),
            statusText: scrubSecretFromMessage(
              isHealthAbort
                ? `Network timeout: no response after ${effectiveTimeoutSec}s (${timeoutMs}ms) probing ${healthUrl}. Check local service load or network latency (not an authentication error).`
                : `Network unreachable while probing ${healthUrl}: ${
                    healthErr instanceof Error ? healthErr.message : String(healthErr)
                  }`,
              cleanApiKey,
            ),
          };
        }
      }
    }

    return {
      ok: false,
      reachable: true,
      healthy: false,
      probeKind: 'openai_models',
      latencyMs,
      detectedModels: configuredModels,
      httpStatus: res.status,
      errorKind: res.status >= 500 ? 'server_error' : 'endpoint_not_found',
      statusText: `Local endpoint returned HTTP ${res.status} on /models. Check Base URL path and server status.`,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - started);
    const errObj = err as {
      name?: string;
      message?: string;
      code?: string;
      cause?: { code?: string; message?: string };
    } | null;
    const causeCode = errObj?.cause?.code ?? errObj?.code ?? '';
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' ||
        err.name === 'TimeoutError' ||
        causeCode === 'ETIMEDOUT' ||
        /aborted|timeout|ETIMEDOUT/i.test(err.message));
    const effectiveTimeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
    let errorKind: TestProviderErrorKind = 'network_unreachable';
    let rawMsg: string;
    if (isAbort) {
      errorKind = 'timeout';
      rawMsg = `Network timeout: no response after ${effectiveTimeoutSec}s (${timeoutMs}ms) at ${normalizedBase}. Check local service load or network latency (not an authentication error).`;
    } else if (causeCode === 'ECONNREFUSED' || /ECONNREFUSED/i.test(errObj?.message ?? '')) {
      errorKind = 'network_unreachable';
      rawMsg = `Network unreachable: connection refused (ECONNREFUSED) at ${normalizedBase}. Check that Kapitsa or the target local port is running.`;
    } else if (causeCode === 'ENOTFOUND' || /ENOTFOUND/i.test(errObj?.message ?? '')) {
      errorKind = 'network_unreachable';
      rawMsg = `Network unreachable: host not found (ENOTFOUND) for ${normalizedBase}. Check the Base URL hostname.`;
    } else if (
      causeCode === 'EHOSTUNREACH' ||
      causeCode === 'ECONNRESET' ||
      /EHOSTUNREACH|ECONNRESET/i.test(errObj?.message ?? '')
    ) {
      errorKind = 'network_unreachable';
      rawMsg = `Network unreachable (${causeCode || 'connection reset'}) at ${normalizedBase}. Check local service network connectivity and target port.`;
    } else {
      errorKind = 'network_unreachable';
      const detail = errObj?.cause?.message || errObj?.message || String(err);
      rawMsg = `Network unreachable at ${normalizedBase} (${detail}). Check that Kapitsa or the local inference server is running.`;
    }
    return {
      ok: false,
      reachable: false,
      healthy: false,
      probeKind: 'none',
      latencyMs,
      detectedModels: configuredModels,
      errorKind,
      ...(isAbort ? { timeoutSec: effectiveTimeoutSec } : {}),
      statusText: scrubSecretFromMessage(rawMsg, cleanApiKey),
    };
  }
}

export interface ResolveLocalDeployOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  overrideBaseUrl?: string | null;
  overrideModel?: string | null;
  apiKey?: string | null;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Default candidates when neither override nor host pi config specifies a Base URL */
  fallbackCandidateUrls?: ReadonlyArray<string>;
}

export interface ResolvedLocalDeployProbe {
  serviceName: string | null;
  baseUrl: string | null;
  autoDetectedBaseUrl: string | null;
  isCustomBaseUrl: boolean;
  defaultModel: string | null;
  autoDetectedModel: string | null;
  availableModels: string[];
  reachable: boolean;
  healthy: boolean;
  probeKind: 'openai_models' | 'health_endpoint' | 'none';
  configSource: 'override' | 'pi_config' | 'kapitsa_default' | 'none';
  statusText: string;
  checkedAt: string;
  probeState: 'online' | 'timeout' | 'offline';
  latencyMs: number;
  error: string | null;
}

/**
 * Resolves and probes the Local Deploy endpoint:
 * 1. If user saved a custom `overrideBaseUrl`, probes and uses it directly.
 * 2. Otherwise defaults to `http://127.0.0.1:8000/v1` (Mac Studio Kapitsa default) while also
 *    reading `~/.pi/agent/{settings,models}.json` to expose host-detected Base URL & models.
 *    If `8000/v1` is healthy, uses `8000/v1`; otherwise if host config Base URL (e.g. `18012/v1`)
 *    is healthy (including `/models` 404 -> `/health` 200 fallback), uses it seamlessly;
 *    otherwise returns `http://127.0.0.1:8000/v1` as the initial default Base URL.
 */
export async function resolveAndProbeLocalDeploy(
  opts?: ResolveLocalDeployOptions,
): Promise<ResolvedLocalDeployProbe> {
  const autoConfig = readLocalDeployAutoConfig(opts?.env);
  const customUrl = normalizeLocalBaseUrl(opts?.overrideBaseUrl);
  const timeoutMs = opts?.timeoutMs ?? 1_500;
  const defaultPrimary =
    normalizeLocalBaseUrl(opts?.fallbackCandidateUrls?.[0]) ??
    DEFAULT_LOCAL_DEPLOY_BASE_URL;

  if (customUrl) {
    const isSameAsAuto = customUrl === autoConfig.baseUrl;
    const isSameAsDefault = customUrl === defaultPrimary;
    const configuredModels = isSameAsAuto ? autoConfig.configuredModels : [];
    const probe = await probeLocalDeployEndpoint({
      baseUrl: customUrl,
      apiKey: opts?.apiKey,
      configuredModels,
      timeoutMs,
      fetchFn: opts?.fetchFn,
    });
    const serviceName = inferLocalServiceName(
      customUrl,
      isSameAsAuto ? autoConfig.providerName : null,
    );
    const availableModels = mergeUniqueModels(probe.detectedModels, configuredModels);
    return {
      serviceName,
      baseUrl: customUrl,
      autoDetectedBaseUrl: autoConfig.baseUrl ?? defaultPrimary,
      isCustomBaseUrl: !isSameAsDefault && !isSameAsAuto,
      defaultModel:
        opts?.overrideModel?.trim() ||
        (isSameAsAuto ? autoConfig.defaultModel : null) ||
        availableModels[0] ||
        null,
      autoDetectedModel: autoConfig.defaultModel,
      availableModels,
      reachable: probe.reachable,
      healthy: probe.healthy,
      probeKind: probe.probeKind,
      configSource: isSameAsAuto ? 'pi_config' : 'override',
      statusText: probe.statusText,
      checkedAt: new Date().toISOString(),
      probeState: probe.ok
        ? 'online'
        : probe.errorKind === 'timeout'
          ? 'timeout'
          : 'offline',
      latencyMs: probe.latencyMs,
      error: probe.ok ? null : probe.statusText,
    };
  }

  // No user override: probe default primary (`http://127.0.0.1:8000/v1`) first
  const primaryConfiguredModels =
    autoConfig.baseUrl === defaultPrimary ? autoConfig.configuredModels : [];
  const primaryProbe = await probeLocalDeployEndpoint({
    baseUrl: defaultPrimary,
    apiKey: opts?.apiKey,
    configuredModels: primaryConfiguredModels,
    timeoutMs: Math.min(timeoutMs, 1_200),
    fetchFn: opts?.fetchFn,
  });

  if (primaryProbe.ok) {
    const availableModels = mergeUniqueModels(
      primaryProbe.detectedModels,
      autoConfig.configuredModels,
    );
    return {
      serviceName: inferLocalServiceName(defaultPrimary, 'Kapitsa'),
      baseUrl: defaultPrimary,
      autoDetectedBaseUrl: autoConfig.baseUrl ?? defaultPrimary,
      isCustomBaseUrl: false,
      defaultModel:
        opts?.overrideModel?.trim() ||
        primaryProbe.detectedModels[0] ||
        autoConfig.defaultModel ||
        availableModels[0] ||
        null,
      autoDetectedModel: autoConfig.defaultModel ?? primaryProbe.detectedModels[0] ?? null,
      availableModels,
      reachable: true,
      healthy: true,
      probeKind: primaryProbe.probeKind,
      configSource:
        autoConfig.baseUrl === defaultPrimary ? 'pi_config' : 'kapitsa_default',
      statusText: primaryProbe.statusText,
      checkedAt: new Date().toISOString(),
      probeState: 'online',
      latencyMs: primaryProbe.latencyMs,
      error: null,
    };
  }

  // Secondary check: host `~/.pi/agent/models.json` Base URL (e.g. Kapitsa 18012/v1)
  let autoProbeError: LocalDeployProbeResult | null = null;
  if (autoConfig.baseUrl && autoConfig.baseUrl !== defaultPrimary) {
    const autoConfiguredModels = autoConfig.configuredModels;
    const autoProbe = await probeLocalDeployEndpoint({
      baseUrl: autoConfig.baseUrl,
      apiKey: opts?.apiKey,
      configuredModels: autoConfiguredModels,
      timeoutMs: Math.min(timeoutMs, 1_200),
      fetchFn: opts?.fetchFn,
    });
    if (autoProbe.ok) {
      const availableModels = mergeUniqueModels(
        autoProbe.detectedModels,
        autoConfiguredModels,
      );
      return {
        serviceName:
          autoConfig.serviceName ??
          inferLocalServiceName(autoConfig.baseUrl, autoConfig.providerName),
        baseUrl: autoConfig.baseUrl,
        autoDetectedBaseUrl: autoConfig.baseUrl,
        isCustomBaseUrl: false,
        defaultModel:
          opts?.overrideModel?.trim() ||
          autoConfig.defaultModel ||
          availableModels[0] ||
          null,
        autoDetectedModel: autoConfig.defaultModel,
        availableModels,
        reachable: true,
        healthy: true,
        probeKind: autoProbe.probeKind,
        configSource: 'pi_config',
        statusText: autoProbe.statusText,
        checkedAt: new Date().toISOString(),
        probeState: 'online',
        latencyMs: autoProbe.latencyMs,
        error: null,
      };
    }
    autoProbeError = autoProbe;
  }

  // Tertiary check: remaining Kapitsa fallback candidates (e.g. 18012/v1 if not already checked)
  const candidates =
    opts?.fallbackCandidateUrls && opts.fallbackCandidateUrls.length > 0
      ? opts.fallbackCandidateUrls
      : DEFAULT_KAPITSA_CANDIDATE_URLS;
  const fallbackTimeoutMs = Math.min(timeoutMs, 800);

  for (const candidate of candidates) {
    const normalized = normalizeLocalBaseUrl(candidate);
    if (!normalized || normalized === defaultPrimary || normalized === autoConfig.baseUrl) {
      continue;
    }
    const probe = await probeLocalDeployEndpoint({
      baseUrl: normalized,
      apiKey: opts?.apiKey,
      configuredModels: [],
      timeoutMs: fallbackTimeoutMs,
      fetchFn: opts?.fetchFn,
    });
    if (probe.ok) {
      const serviceName = inferLocalServiceName(normalized, 'Kapitsa');
      const availableModels = mergeUniqueModels(
        probe.detectedModels,
        autoConfig.configuredModels,
      );
      return {
        serviceName,
        baseUrl: normalized,
        autoDetectedBaseUrl: autoConfig.baseUrl ?? normalized,
        isCustomBaseUrl: false,
        defaultModel:
          opts?.overrideModel?.trim() ||
          availableModels[0] ||
          autoConfig.defaultModel ||
          null,
        autoDetectedModel: autoConfig.defaultModel ?? availableModels[0] ?? null,
        availableModels,
        reachable: true,
        healthy: true,
        probeKind: probe.probeKind,
        configSource: 'kapitsa_default',
        statusText: probe.statusText,
        checkedAt: new Date().toISOString(),
        probeState: 'online',
        latencyMs: probe.latencyMs,
        error: null,
      };
    }
  }

  // Default offline state: prefill `http://127.0.0.1:8000/v1`, while exposing auto-detected config
  // Surface non-trivial probe failures (timeout, auth failure, 5xx, or configured ~/.pi/agent URL failure)
  const failingProbe = autoProbeError ?? primaryProbe;
  const isNonTrivialFailure =
    failingProbe.errorKind === 'timeout' ||
    failingProbe.errorKind === 'auth_failed' ||
    failingProbe.errorKind === 'server_error' ||
    failingProbe.errorKind === 'invalid_url' ||
    Boolean(autoProbeError);
  return {
    serviceName: 'Kapitsa',
    baseUrl: defaultPrimary,
    autoDetectedBaseUrl: autoConfig.baseUrl ?? defaultPrimary,
    isCustomBaseUrl: false,
    defaultModel:
      opts?.overrideModel?.trim() || autoConfig.defaultModel || null,
    autoDetectedModel: autoConfig.defaultModel,
    availableModels: [...autoConfig.configuredModels],
    reachable: failingProbe.reachable,
    healthy: false,
    probeKind: 'none',
    configSource: 'kapitsa_default',
    statusText: isNonTrivialFailure
      ? failingProbe.statusText
      : `Kapitsa local service not detected at ${defaultPrimary}.`,
    checkedAt: new Date().toISOString(),
    probeState: failingProbe.errorKind === 'timeout' ? 'timeout' : 'offline',
    latencyMs: failingProbe.latencyMs,
    error: isNonTrivialFailure ? failingProbe.statusText : null,
  };
}

