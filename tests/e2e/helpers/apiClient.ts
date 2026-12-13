import http from 'node:http';
import type { MediaFixturePayload, PlaywrightFilePayload } from './mediaFixtures';
import {
  streamSidekickSse,
  type SidekickSseRunResult,
  type StreamSidekickOptions,
} from './sseClient';
import type {
  ActivateProjectResponse,
  AddNoteSourceRequest,
  AddPresetSourceRequest,
  ApiErrorBody,
  BootstrapResponse,
  CodexCliStatus,
  CreateProjectRequest,
  CreateProjectResponse,
  CurationPatchRequest,
  DeleteProjectResponse,
  HealthResponse,
  ListArtifactsResponse,
  ListProjectsResponse,
  ModelNotConfiguredHttpError,
  ModelOnboardingStatus,
  ProjectExportBundle,
  RangeFetchResult,
  SeedCase04Response,
  SidekickStreamRequest,
  SwitchLensResponse,
  TestProviderRequest,
  TestProviderResponse,
  UpdateBindingsRequest,
  UploadSourceResponse,
  UpsertProviderRequest,
  WorkspaceResponse,
} from './wireTypes';

export class ApiHttpError<T = ApiErrorBody> extends Error {
  constructor(
    public readonly status: number,
    public readonly method: string,
    public readonly path: string,
    public readonly body: T,
    public readonly headers: Record<string, string>,
  ) {
    const detail =
      body && typeof body === 'object'
        ? JSON.stringify(body)
        : String(body ?? '');
    super(`HTTP ${status} on ${method} ${path}: ${detail.slice(0, 320)}`);
    this.name = 'ApiHttpError';
  }
}

export interface RawApiResult<T = unknown> {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  contentType: string | null;
  data: T;
  rawText: string;
}

export interface UploadSourceInput {
  file?: MediaFixturePayload | PlaywrightFilePayload | null;
  title?: string;
  extraFields?: Record<string, string>;
}

export interface OpaqueApiClient {
  readonly origin: string;

  // Low-level & negative-testing primitives
  requestJson<T = unknown>(
    method: string,
    routePath: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<RawApiResult<T>>;
  sendMalformedJson(
    method: string,
    routePath: string,
    rawBodyText: string,
  ): Promise<RawApiResult<ApiErrorBody>>;
  rawHttpGet(
    rawRequestTarget: string,
    headers?: Record<string, string>,
  ): Promise<RangeFetchResult>;
  fetchStaticAsset(assetPath: string): Promise<RangeFetchResult>;

  // Core workspace & project lifecycle
  getHealth(): Promise<HealthResponse>;
  getBootstrap(): Promise<BootstrapResponse>;
  listProjects(): Promise<ListProjectsResponse>;
  seedCase04(): Promise<SeedCase04Response>;
  createProject(req: CreateProjectRequest): Promise<CreateProjectResponse>;
  activateProject(projectId: string): Promise<ActivateProjectResponse>;
  deleteProject(projectId: string): Promise<DeleteProjectResponse>;
  getWorkspace(projectId: string): Promise<WorkspaceResponse>;
  exportProject(projectId: string): Promise<ProjectExportBundle>;

  // Stage 01 sources, multipart upload, notes, presets & curation
  uploadSourceRaw(
    projectId: string,
    input: UploadSourceInput,
  ): Promise<RawApiResult<UploadSourceResponse | ModelNotConfiguredHttpError | ApiErrorBody>>;
  uploadSource(
    projectId: string,
    file: MediaFixturePayload | PlaywrightFilePayload,
    opts?: { title?: string },
  ): Promise<UploadSourceResponse>;
  addNoteSource(
    projectId: string,
    req: AddNoteSourceRequest,
  ): Promise<UploadSourceResponse>;
  addPresetSource(
    projectId: string,
    req: AddPresetSourceRequest,
  ): Promise<WorkspaceResponse>;
  patchCuration(
    projectId: string,
    patch: CurationPatchRequest,
  ): Promise<WorkspaceResponse>;

  // Media & Blob HTTP 200 / 206 / 416 Range streaming
  fetchSourceMedia(
    projectId: string,
    sourceId: string,
    rangeHeader?: string,
  ): Promise<RangeFetchResult>;
  headSourceMedia(
    projectId: string,
    sourceId: string,
    rangeHeader?: string,
  ): Promise<RangeFetchResult>;
  fetchProjectBlob(
    projectId: string,
    blobKey: string,
    rangeHeader?: string,
  ): Promise<RangeFetchResult>;

  // Stage 02 ontology lens switching
  switchLens(
    projectId: string,
    lensId: string,
  ): Promise<SwitchLensResponse>;

  // Skill 0 & 4-slot model configuration
  getModelStatus(): Promise<ModelOnboardingStatus>;
  getCodexStatus(): Promise<CodexCliStatus>;
  upsertProvider(req: UpsertProviderRequest): Promise<ModelOnboardingStatus>;
  updateBindings(req: UpdateBindingsRequest): Promise<ModelOnboardingStatus>;
  testProvider(req: TestProviderRequest): Promise<TestProviderResponse>;

  // Artifacts & Markdown export
  listArtifacts(projectId: string): Promise<ListArtifactsResponse>;
  downloadArtifactMarkdown(
    projectId: string,
    artifactId: string,
  ): Promise<{ markdown: string; contentDisposition: string | null; contentType: string | null }>;

  // Sidekick SSE streaming
  streamSidekick(
    projectId: string,
    req: SidekickStreamRequest,
    opts?: StreamSidekickOptions,
  ): Promise<SidekickSseRunResult>;
}

function collectHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export function createApiClient(originInput: string): OpaqueApiClient {
  const origin = originInput.replace(/\/+$/, '');
  const originUrl = new URL(origin);

  const requestJson = async <T = unknown>(
    method: string,
    routePath: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<RawApiResult<T>> => {
    const url = routePath.startsWith('http') ? routePath : `${origin}${routePath}`;
    const reqHeaders: Record<string, string> = {
      Accept: 'application/json',
      ...headers,
    };
    let reqBody: string | undefined;
    if (body !== undefined) {
      reqHeaders['Content-Type'] ??= 'application/json';
      reqBody = JSON.stringify(body);
    }

    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: reqBody,
      redirect: 'manual',
    });

    const headerMap = collectHeaders(res.headers);
    const contentType = res.headers.get('content-type');
    const rawText = await res.text();
    let parsed: unknown = rawText;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    } else {
      parsed = null;
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: headerMap,
      contentType,
      data: parsed as T,
      rawText,
    };
  };

  const expectOk = async <T>(
    method: string,
    routePath: string,
    body?: unknown,
  ): Promise<T> => {
    const res = await requestJson<T>(method, routePath, body);
    if (!res.ok) {
      throw new ApiHttpError(
        res.status,
        method,
        routePath,
        res.data as unknown as ApiErrorBody,
        res.headers,
      );
    }
    return res.data;
  };

  const fetchBinaryOrRange = async (
    method: 'GET' | 'HEAD',
    routePath: string,
    rangeHeader?: string,
  ): Promise<RangeFetchResult> => {
    const headers: Record<string, string> = {};
    if (rangeHeader !== undefined) {
      headers.Range = rangeHeader;
    }
    const res = await fetch(`${origin}${routePath}`, {
      method,
      headers,
      redirect: 'manual',
    });
    const headerMap = collectHeaders(res.headers);
    const ab = method === 'HEAD' ? new ArrayBuffer(0) : await res.arrayBuffer();
    const clRaw = res.headers.get('content-length');
    return {
      status: res.status,
      headers: headerMap,
      acceptRanges: res.headers.get('accept-ranges'),
      contentRange: res.headers.get('content-range'),
      contentType: res.headers.get('content-type'),
      contentLength: clRaw !== null ? Number(clRaw) : null,
      location: res.headers.get('location'),
      body: Buffer.from(ab),
    };
  };

  const rawHttpGet = async (
    rawRequestTarget: string,
    headers: Record<string, string> = {},
  ): Promise<RangeFetchResult> => {
    return new Promise<RangeFetchResult>((resolve, reject) => {
      const req = http.request(
        {
          hostname: originUrl.hostname,
          port: Number(originUrl.port || 80),
          method: 'GET',
          path: rawRequestTarget,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const headerMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') headerMap[k.toLowerCase()] = v;
              else if (Array.isArray(v)) headerMap[k.toLowerCase()] = v.join(', ');
            }
            const cl = headerMap['content-length'];
            resolve({
              status: res.statusCode ?? 0,
              headers: headerMap,
              acceptRanges: headerMap['accept-ranges'] ?? null,
              contentRange: headerMap['content-range'] ?? null,
              contentType: headerMap['content-type'] ?? null,
              contentLength: cl !== undefined ? Number(cl) : null,
              location: headerMap.location ?? null,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      req.once('error', reject);
      req.end();
    });
  };

  const uploadSourceRaw = async (
    projectId: string,
    input: UploadSourceInput,
  ): Promise<RawApiResult<UploadSourceResponse | ModelNotConfiguredHttpError | ApiErrorBody>> => {
    const form = new FormData();
    if (input.file) {
      const bytes = Uint8Array.from(input.file.buffer);
      const blob = new Blob([bytes], { type: input.file.mimeType });
      form.append('file', blob, input.file.name);
    }
    if (input.title !== undefined) {
      form.append('title', input.title);
    }
    if (input.extraFields) {
      for (const [k, v] of Object.entries(input.extraFields)) {
        form.append(k, v);
      }
    }

    const routePath = `/api/projects/${encodeURIComponent(projectId)}/sources/upload`;
    const res = await fetch(`${origin}${routePath}`, {
      method: 'POST',
      body: form,
    });

    const headerMap = collectHeaders(res.headers);
    const rawText = await res.text();
    let parsed: unknown = rawText;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = rawText;
    }

    return {
      status: res.status,
      ok: res.ok,
      headers: headerMap,
      contentType: res.headers.get('content-type'),
      data: parsed as UploadSourceResponse | ModelNotConfiguredHttpError | ApiErrorBody,
      rawText,
    };
  };

  return {
    origin,
    requestJson,
    async sendMalformedJson(method, routePath, rawBodyText) {
      const res = await fetch(`${origin}${routePath}`, {
        method,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: rawBodyText,
      });
      const headerMap = collectHeaders(res.headers);
      const rawText = await res.text();
      let parsed: unknown = rawText;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = rawText;
      }
      return {
        status: res.status,
        ok: res.ok,
        headers: headerMap,
        contentType: res.headers.get('content-type'),
        data: parsed as ApiErrorBody,
        rawText,
      };
    },
    rawHttpGet,
    fetchStaticAsset(assetPath) {
      const normalized = assetPath.startsWith('/') ? assetPath : `/${assetPath}`;
      return fetchBinaryOrRange('GET', normalized);
    },

    getHealth() {
      return expectOk<HealthResponse>('GET', '/api/health');
    },
    getBootstrap() {
      return expectOk<BootstrapResponse>('GET', '/api/bootstrap');
    },
    listProjects() {
      return expectOk<ListProjectsResponse>('GET', '/api/projects');
    },
    seedCase04() {
      return expectOk<SeedCase04Response>('POST', '/api/projects/seed-case04');
    },
    createProject(req) {
      return expectOk<CreateProjectResponse>('POST', '/api/projects', req);
    },
    activateProject(projectId) {
      return expectOk<ActivateProjectResponse>(
        'POST',
        `/api/projects/${encodeURIComponent(projectId)}/activate`,
      );
    },
    deleteProject(projectId) {
      return expectOk<DeleteProjectResponse>(
        'DELETE',
        `/api/projects/${encodeURIComponent(projectId)}`,
      );
    },
    getWorkspace(projectId) {
      return expectOk<WorkspaceResponse>(
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}/workspace`,
      );
    },
    exportProject(projectId) {
      return expectOk<ProjectExportBundle>(
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}/export`,
      );
    },

    uploadSourceRaw,
    async uploadSource(projectId, file, opts = {}) {
      const res = await uploadSourceRaw(projectId, {
        file,
        title: opts.title,
      });
      if (!res.ok) {
        throw new ApiHttpError(
          res.status,
          'POST',
          `/api/projects/${projectId}/sources/upload`,
          res.data as ApiErrorBody,
          res.headers,
        );
      }
      return res.data as UploadSourceResponse;
    },
    addNoteSource(projectId, req) {
      return expectOk<UploadSourceResponse>(
        'POST',
        `/api/projects/${encodeURIComponent(projectId)}/sources/note`,
        req,
      );
    },
    addPresetSource(projectId, req) {
      return expectOk<WorkspaceResponse>(
        'POST',
        `/api/projects/${encodeURIComponent(projectId)}/sources/preset`,
        req,
      );
    },
    patchCuration(projectId, patch) {
      return expectOk<WorkspaceResponse>(
        'PATCH',
        `/api/projects/${encodeURIComponent(projectId)}/curation`,
        patch,
      );
    },

    fetchSourceMedia(projectId, sourceId, rangeHeader) {
      return fetchBinaryOrRange(
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/media`,
        rangeHeader,
      );
    },
    headSourceMedia(projectId, sourceId, rangeHeader) {
      return fetchBinaryOrRange(
        'HEAD',
        `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/media`,
        rangeHeader,
      );
    },
    fetchProjectBlob(projectId, blobKey, rangeHeader) {
      return fetchBinaryOrRange(
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}/blobs/${encodeURIComponent(blobKey)}`,
        rangeHeader,
      );
    },

    switchLens(projectId, lensId) {
      return expectOk<SwitchLensResponse>(
        'POST',
        `/api/projects/${encodeURIComponent(projectId)}/ontology/lens`,
        { lensId },
      );
    },

    getModelStatus() {
      return expectOk<ModelOnboardingStatus>('GET', '/api/models/status');
    },
    getCodexStatus() {
      return expectOk<CodexCliStatus>('GET', '/api/models/codex-status');
    },
    upsertProvider(req) {
      return expectOk<ModelOnboardingStatus>('POST', '/api/models/providers', req);
    },
    updateBindings(req) {
      return expectOk<ModelOnboardingStatus>('POST', '/api/models/bindings', req);
    },
    testProvider(req) {
      return expectOk<TestProviderResponse>('POST', '/api/models/test', req);
    },

    listArtifacts(projectId) {
      return expectOk<ListArtifactsResponse>(
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}/artifacts`,
      );
    },
    async downloadArtifactMarkdown(projectId, artifactId) {
      const routePath = `/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/markdown`;
      const res = await fetch(`${origin}${routePath}`, { method: 'GET' });
      if (!res.ok) {
        const text = await res.text();
        throw new ApiHttpError(
          res.status,
          'GET',
          routePath,
          { message: text },
          collectHeaders(res.headers),
        );
      }
      return {
        markdown: await res.text(),
        contentDisposition: res.headers.get('content-disposition'),
        contentType: res.headers.get('content-type'),
      };
    },

    streamSidekick(projectId, req, opts) {
      return streamSidekickSse(
        `${origin}/api/projects/${encodeURIComponent(projectId)}/sidekick/stream`,
        req,
        opts,
      );
    },
  };
}
