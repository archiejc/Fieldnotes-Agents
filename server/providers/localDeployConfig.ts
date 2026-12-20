import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestProviderErrorKind } from '../../src/domain/apiTypes';
import { extractUniqueIds, getNetworkErrorCode, isAbortOrTimeoutError, mergeUniqueStrings } from './providerShared';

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
export const DEFAULT_KAPITSA_CANDIDATE_URLS: ReadonlyArray<string> = [DEFAULT_LOCAL_DEPLOY_BASE_URL, DEFAULT_KAPITSA_ALT_BASE_URL];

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

export function normalizeLocalTimeoutSec(raw: unknown, fallback = DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_LOCAL_DEPLOY_TIMEOUT_SEC, Math.max(MIN_LOCAL_DEPLOY_TIMEOUT_SEC, Math.round(num)));
}

const PORT_SERVICE_NAMES: Record<string, { name: string; ignoreMtplx?: boolean }> = {
  '8000': { name: 'Kapitsa', ignoreMtplx: true },
  '18012': { name: 'Kapitsa', ignoreMtplx: true },
  '11434': { name: 'Ollama' },
  '1234': { name: 'LM Studio' },
};

export function inferLocalServiceName(baseUrl: string | null | undefined, providerName?: string | null): string | null {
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
  if (/kapitsa/i.test(cleanProvider)) return 'Kapitsa';
  const portEntry = PORT_SERVICE_NAMES[port];
  if (portEntry) {
    if (portEntry.ignoreMtplx) return cleanProvider && !/^mtplx$/i.test(cleanProvider) ? cleanProvider : portEntry.name;
    return cleanProvider || portEntry.name;
  }
  if (cleanProvider) return /^mtplx$/i.test(cleanProvider) ? 'Kapitsa' : cleanProvider;
  return cleanUrl ? 'Local OpenAI-Compatible' : null;
}

function parseHttpUrl(raw: string | null | undefined): URL | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeOrigin(rawUrl: string | null | undefined): string | null {
  return parseHttpUrl(rawUrl)?.origin.toLowerCase() ?? null;
}

export function normalizeLocalBaseUrl(raw: string | null | undefined): string | null {
  const parsed = parseHttpUrl(raw);
  return parsed ? raw!.trim().replace(/\/+$/, '') : null;
}

export function deriveHealthEndpointUrl(baseUrl: string): string | null {
  try {
    return `${new URL(baseUrl).origin}/health`;
  } catch {
    return null;
  }
}

export function scrubSecretFromMessage(message: string, secret?: string | null): string {
  const trimmed = (secret ?? '').trim();
  const out = trimmed.length >= 4 ? message.split(trimmed).join('[REDACTED]') : message;
  return out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]{6,}/gi, 'Bearer [REDACTED]');
}

export function resolvePiAgentDir(env?: NodeJS.ProcessEnv | Record<string, string | undefined>): string {
  const source = env ?? process.env;
  const explicit = source.PI_CODING_AGENT_DIR?.trim();
  return explicit ? path.resolve(explicit) : path.join(source.HOME?.trim() || os.homedir(), '.pi', 'agent');
}

function readJsonObjectSync(filePath: string): Record<string, unknown> | null {
  try {
    if (!fsSync.existsSync(filePath)) return null;
    const parsed = JSON.parse(fsSync.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Reads `~/.pi/agent/{settings,models}.json`. SECURITY: never reads or returns any `apiKey`. */
export function readLocalDeployAutoConfig(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): LocalDeployAutoConfig {
  const agentDir = resolvePiAgentDir(env);
  const settings = readJsonObjectSync(path.join(agentDir, 'settings.json'));
  const defaultProvider = typeof settings?.defaultProvider === 'string' ? settings.defaultProvider.trim() || null : null;
  let defaultModel = typeof settings?.defaultModel === 'string' ? settings.defaultModel.trim() || null : null;

  let selectedProviderName = defaultProvider;
  let baseUrl: string | null = null;
  let configuredModels: string[] = [];

  const modelsRoot = readJsonObjectSync(path.join(agentDir, 'models.json'));
  const providers =
    modelsRoot?.providers && typeof modelsRoot.providers === 'object' && !Array.isArray(modelsRoot.providers)
      ? (modelsRoot.providers as Record<string, unknown>)
      : null;
  if (providers) {
    const chosenKey =
      defaultProvider && Object.prototype.hasOwnProperty.call(providers, defaultProvider)
        ? defaultProvider
        : Object.entries(providers).find(
            ([, val]) =>
              val &&
              typeof val === 'object' &&
              !Array.isArray(val) &&
              normalizeLocalBaseUrl((val as Record<string, unknown>).baseUrl as string),
          )?.[0] ?? null;
    if (chosenKey) {
      selectedProviderName = chosenKey;
      const entry = providers[chosenKey] as Record<string, unknown> | undefined;
      if (entry && typeof entry === 'object') {
        baseUrl = normalizeLocalBaseUrl(typeof entry.baseUrl === 'string' ? entry.baseUrl : null);
        configuredModels = extractUniqueIds(entry.models);
      }
    }
  }

  if (defaultModel && !configuredModels.includes(defaultModel)) {
    configuredModels = [defaultModel, ...configuredModels];
  } else if (!defaultModel && configuredModels.length > 0) {
    defaultModel = configuredModels[0] ?? null;
  }

  const found = Boolean(baseUrl || configuredModels.length > 0);
  return {
    found,
    configSource: found ? 'pi_config' : 'none',
    providerName: selectedProviderName,
    serviceName: found ? inferLocalServiceName(baseUrl, selectedProviderName) : null,
    baseUrl,
    defaultModel,
    configuredModels,
  };
}

function parseModelsPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  return extractUniqueIds(Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : []);
}

async function readResponseModels(res: Response): Promise<string[]> {
  try {
    return parseModelsPayload(await res.json());
  } catch {
    return [];
  }
}

/**
 * Probes `<baseUrl>/models`, falling back to `<origin>/health` on 404/405/501.
 * Never sends `Authorization` when `apiKey` is empty, and redacts optional keys from messages.
 */
export async function probeLocalDeployEndpoint(opts: LocalDeployProbeOptions): Promise<LocalDeployProbeResult> {
  const started = Date.now();
  const normalizedBase = normalizeLocalBaseUrl(opts.baseUrl);
  const configuredModels = mergeUniqueStrings(opts.configuredModels ?? []);
  const cleanApiKey = (opts.apiKey ?? '').trim();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));

  const fail = (
    probeKind: LocalDeployProbeResult['probeKind'],
    errorKind: TestProviderErrorKind,
    statusText: string,
    extra?: { reachable?: boolean; httpStatus?: number; timeoutSec?: number },
  ): LocalDeployProbeResult => ({
    ok: false,
    reachable: extra?.reachable ?? false,
    healthy: false,
    probeKind,
    latencyMs: Math.max(1, Date.now() - started),
    detectedModels: configuredModels,
    errorKind,
    ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
    ...(extra?.timeoutSec !== undefined ? { timeoutSec: extra.timeoutSec } : {}),
    statusText: scrubSecretFromMessage(statusText, cleanApiKey),
  });

  if (!normalizedBase) {
    return fail(
      'none',
      'invalid_url',
      'Invalid Base URL (expected http:// or https://, e.g. http://127.0.0.1:8000/v1).',
    );
  }

  const fetchImpl = opts.fetchFn ?? globalThis.fetch;
  const svc = inferLocalServiceName(normalizedBase) || 'Local endpoint';
  const networkMsg = (code: string, errMsg: string, detail: string) =>
    code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(errMsg)
      ? `Network unreachable: connection refused (ECONNREFUSED) at ${normalizedBase}. Check that Kapitsa or the target local port is running.`
      : code === 'ENOTFOUND' || /ENOTFOUND/i.test(errMsg)
        ? `Network unreachable: host not found (ENOTFOUND) for ${normalizedBase}. Check the Base URL hostname.`
        : /EHOSTUNREACH|ECONNRESET/.test(code) || /EHOSTUNREACH|ECONNRESET/i.test(errMsg)
          ? `Network unreachable (${code || 'connection reset'}) at ${normalizedBase}. Check local service network connectivity and target port.`
          : `Network unreachable at ${normalizedBase} (${detail}). Check that Kapitsa or the local inference server is running.`;
  const headers: Record<string, string> = { Accept: 'application/json', ...(cleanApiKey ? { Authorization: `Bearer ${cleanApiKey}` } : {}) };
  const fetchWithTimeout = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error(`Local endpoint probe timed out after ${timeoutMs}ms.`), { name: 'AbortError' }));
      }, timeoutMs);
    });
    try { return await Promise.race([fetchImpl(url, { method: 'GET', headers, signal: controller.signal }), timeoutPromise]); }
    finally { if (timer) clearTimeout(timer); }
  };

  const classifyHttpFailure = (
    probeKind: 'openai_models' | 'health_endpoint',
    status: number,
    targetLabel: string,
  ): LocalDeployProbeResult => {
    if (status === 401 || status === 403) {
      return fail(
        probeKind,
        'auth_failed',
        `Authentication failed (HTTP ${status})${probeKind === 'health_endpoint' ? ' on /health' : ''}: the endpoint rejected the credentials. Verify the API Key or server auth settings.`,
        { reachable: true, httpStatus: status },
      );
    }
    if (status >= 500) {
      return fail(probeKind, 'server_error', `Local inference server internal error (HTTP ${status}) ${targetLabel}.`, {
        reachable: true,
        httpStatus: status,
      });
    }
    return fail(
      probeKind,
      'endpoint_not_found',
      `Local endpoint returned HTTP ${status} ${targetLabel}. Check Base URL path and server status.`,
      { reachable: true, httpStatus: status },
    );
  };

    const buildStatus = (
      kind: 'openai_models' | 'health_endpoint', status: number, models: string[],
    ): LocalDeployProbeResult => {
      const detectedModels = mergeUniqueStrings(models, configuredModels);
      const count = detectedModels.length;
      const tail = kind === 'openai_models'
        ? count > 0 ? ` (${count} model${count === 1 ? '' : 's'} detected via /models).` : ' via /models.'
        : count > 0 ? ` via /health (${count} configured model${count === 1 ? '' : 's'}).` : ' via /health.';
      return {
        ok: true, reachable: true, healthy: true, probeKind: kind,
        latencyMs: Math.max(1, Date.now() - started), detectedModels, httpStatus: status,
        statusText: `${svc} connected${tail}`,
      };
    };

    const modelsUrl = `${normalizedBase}/models`;
    try {
      const res = await fetchWithTimeout(modelsUrl);
      if (res.ok) return buildStatus('openai_models', res.status, await readResponseModels(res));
      if (res.status === 401 || res.status === 403 || res.status >= 500) return classifyHttpFailure('openai_models', res.status, `at ${modelsUrl}`);
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        const healthUrl = deriveHealthEndpointUrl(normalizedBase);
        if (healthUrl) {
          try {
            const hRes = await fetchWithTimeout(healthUrl);
            if (hRes.ok) return buildStatus('health_endpoint', hRes.status, await readResponseModels(hRes));
            if (hRes.status === 401 || hRes.status === 403 || hRes.status >= 500) {
              return classifyHttpFailure('health_endpoint', hRes.status, 'on /health');
            }
            return fail(
              'health_endpoint',
              'endpoint_not_found',
              `Endpoint not found (HTTP ${res.status} on /models and HTTP ${hRes.status} on /health). Verify the Base URL path (e.g. /v1).`,
              { reachable: true, httpStatus: hRes.status },
            );
          } catch (healthErr) {
            const isAbort = isAbortOrTimeoutError(healthErr);
            const msg = isAbort
              ? `Network timeout: no response after ${timeoutSec}s (${timeoutMs}ms) probing ${healthUrl}. Check local service load or network latency (not an authentication error).`
              : `Network unreachable while probing ${healthUrl}: ${healthErr instanceof Error ? healthErr.message : String(healthErr)}`;
            return fail('health_endpoint', isAbort ? 'timeout' : 'network_unreachable', msg, { ...(isAbort ? { timeoutSec } : {}) });
          }
        }
      }
      return classifyHttpFailure('openai_models', res.status, 'on /models');
    } catch (err) {
    const isAbort = isAbortOrTimeoutError(err);
    const errMsg = err instanceof Error ? err.message : String(err);
    const rawMsg = isAbort
      ? `Network timeout: no response after ${timeoutSec}s (${timeoutMs}ms) at ${normalizedBase}. Check local service load or network latency (not an authentication error).`
      : networkMsg(getNetworkErrorCode(err), errMsg, (err as { cause?: { message?: string } } | null)?.cause?.message || errMsg);
    return fail('none', isAbort ? 'timeout' : 'network_unreachable', rawMsg, { ...(isAbort ? { timeoutSec } : {}) });
  }
}

export interface ResolveLocalDeployOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  overrideBaseUrl?: string | null;
  overrideModel?: string | null;
  apiKey?: string | null;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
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

/** Resolves and probes override -> default primary (`8000/v1`) -> `~/.pi/agent` URL -> remaining candidates. */
export async function resolveAndProbeLocalDeploy(
  opts?: ResolveLocalDeployOptions,
): Promise<ResolvedLocalDeployProbe> {
  const autoConfig = readLocalDeployAutoConfig(opts?.env);
  const customUrl = normalizeLocalBaseUrl(opts?.overrideBaseUrl);
  const timeoutMs = opts?.timeoutMs ?? 1_500;
  const defaultPrimary = normalizeLocalBaseUrl(opts?.fallbackCandidateUrls?.[0]) ?? DEFAULT_LOCAL_DEPLOY_BASE_URL;
  const overrideModel = opts?.overrideModel?.trim() || null;

  const toResolved = (p: {
    probe: LocalDeployProbeResult; baseUrl: string; serviceName: string | null; isCustomBaseUrl: boolean;
    configSource: ResolvedLocalDeployProbe['configSource']; availableModels: string[];
    defaultModel: string | null; autoDetectedModel: string | null; autoDetectedBaseUrl: string | null;
    statusText?: string; error?: string | null;
  }): ResolvedLocalDeployProbe => ({
    serviceName: p.serviceName, baseUrl: p.baseUrl, autoDetectedBaseUrl: p.autoDetectedBaseUrl,
    isCustomBaseUrl: p.isCustomBaseUrl, defaultModel: p.defaultModel, autoDetectedModel: p.autoDetectedModel,
    availableModels: p.availableModels, reachable: p.probe.reachable, healthy: p.probe.healthy,
    probeKind: p.probe.probeKind, configSource: p.configSource, statusText: p.statusText ?? p.probe.statusText,
    checkedAt: new Date().toISOString(),
    probeState: p.probe.ok ? 'online' : p.probe.errorKind === 'timeout' ? 'timeout' : 'offline',
    latencyMs: p.probe.latencyMs,
    error: p.error !== undefined ? p.error : p.probe.ok ? null : p.probe.statusText,
  });

  if (customUrl) {
    const isSameAsAuto = customUrl === autoConfig.baseUrl;
    const configuredModels = isSameAsAuto ? autoConfig.configuredModels : [];
    const probe = await probeLocalDeployEndpoint({ baseUrl: customUrl, apiKey: opts?.apiKey, configuredModels, timeoutMs, fetchFn: opts?.fetchFn });
    const availableModels = mergeUniqueStrings(probe.detectedModels, configuredModels);
    return toResolved({
      probe, baseUrl: customUrl, serviceName: inferLocalServiceName(customUrl, isSameAsAuto ? autoConfig.providerName : null),
      isCustomBaseUrl: customUrl !== defaultPrimary && !isSameAsAuto, configSource: isSameAsAuto ? 'pi_config' : 'override',
      availableModels, defaultModel: overrideModel || (isSameAsAuto ? autoConfig.defaultModel : null) || availableModels[0] || null,
      autoDetectedModel: autoConfig.defaultModel, autoDetectedBaseUrl: autoConfig.baseUrl ?? defaultPrimary,
    });
  }

  const candidates: Array<{ baseUrl: string; configuredModels: ReadonlyArray<string>; timeoutCap: number; kind: 'primary' | 'auto' | 'fallback' }> = [
    { baseUrl: defaultPrimary, configuredModels: autoConfig.baseUrl === defaultPrimary ? autoConfig.configuredModels : [], timeoutCap: Math.min(timeoutMs, 1_200), kind: 'primary' },
  ];
  if (autoConfig.baseUrl && autoConfig.baseUrl !== defaultPrimary) {
    candidates.push({ baseUrl: autoConfig.baseUrl, configuredModels: autoConfig.configuredModels, timeoutCap: Math.min(timeoutMs, 1_200), kind: 'auto' });
  }
  const extraUrls = opts?.fallbackCandidateUrls?.length ? opts.fallbackCandidateUrls : DEFAULT_KAPITSA_CANDIDATE_URLS;
  for (const raw of extraUrls) {
    const normalized = normalizeLocalBaseUrl(raw);
    if (normalized && normalized !== defaultPrimary && normalized !== autoConfig.baseUrl) {
      candidates.push({ baseUrl: normalized, configuredModels: [], timeoutCap: Math.min(timeoutMs, 800), kind: 'fallback' });
    }
  }

  let primaryProbe!: LocalDeployProbeResult;
  let autoProbeError: LocalDeployProbeResult | null = null;
  for (const c of candidates) {
    const probe = await probeLocalDeployEndpoint({ baseUrl: c.baseUrl, apiKey: opts?.apiKey, configuredModels: c.configuredModels, timeoutMs: c.timeoutCap, fetchFn: opts?.fetchFn });
    if (probe.ok) {
      const availableModels = mergeUniqueStrings(probe.detectedModels, autoConfig.configuredModels);
      const isAuto = c.kind === 'auto';
      const isPrimary = c.kind === 'primary';
      return toResolved({
        probe, baseUrl: c.baseUrl,
        serviceName: isAuto ? (autoConfig.serviceName ?? inferLocalServiceName(c.baseUrl, autoConfig.providerName)) : inferLocalServiceName(c.baseUrl, 'Kapitsa'),
        isCustomBaseUrl: false,
        configSource: isAuto || (isPrimary && autoConfig.baseUrl === defaultPrimary) ? 'pi_config' : 'kapitsa_default',
        availableModels,
        defaultModel:
          overrideModel
          || (isAuto ? autoConfig.defaultModel : isPrimary ? probe.detectedModels[0] || autoConfig.defaultModel : availableModels[0])
          || availableModels[0] || autoConfig.defaultModel || null,
        autoDetectedModel: isAuto ? autoConfig.defaultModel : autoConfig.defaultModel ?? (isPrimary ? probe.detectedModels[0] : availableModels[0]) ?? null,
        autoDetectedBaseUrl: isAuto ? c.baseUrl : autoConfig.baseUrl ?? c.baseUrl,
      });
    }
    if (c.kind === 'primary') primaryProbe = probe;
    else if (c.kind === 'auto') autoProbeError = probe;
  }

  const failing = autoProbeError ?? primaryProbe;
  const nonTrivial =
    Boolean(autoProbeError) || failing.errorKind === 'timeout' || failing.errorKind === 'auth_failed' ||
    failing.errorKind === 'server_error' || failing.errorKind === 'invalid_url';
  return toResolved({
    probe: { ...failing, healthy: false, probeKind: 'none' }, baseUrl: defaultPrimary, serviceName: 'Kapitsa',
    isCustomBaseUrl: false, configSource: 'kapitsa_default', availableModels: [...autoConfig.configuredModels],
    defaultModel: overrideModel || autoConfig.defaultModel || null, autoDetectedModel: autoConfig.defaultModel,
    autoDetectedBaseUrl: autoConfig.baseUrl ?? defaultPrimary,
    statusText: nonTrivial ? failing.statusText : `Kapitsa local service not detected at ${defaultPrimary}.`,
    error: nonTrivial ? failing.statusText : null,
  });
}
