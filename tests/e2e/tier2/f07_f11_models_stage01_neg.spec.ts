import fs from 'node:fs';
import path from 'node:path';
import {
  CASE_04_EXPECTED,
  allocateFreePort,
  createCorruptedFixture,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  createZeroByteFixture,
  expect,
  test,
} from '../helpers/fixtures';

function directoryContainsSecretBytes(rootDir: string, secretAscii: string): boolean {
  if (!fs.existsSync(rootDir)) {
    return false;
  }
  const needle = Buffer.from(secretAscii, 'utf-8');
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const raw = fs.readFileSync(fullPath);
        if (raw.includes(needle)) {
          return true;
        }
      }
    }
  }
  return false;
}

test.describe('Tier 2 · F07–F11 Model Router Fallbacks, Onboarding Guards & Stage 01 Negatives', () => {
  // ==========================================================================
  // F07: Encrypted 4-Slot ModelRouter & Provider Adapters (6 Boundary Specs)
  // ==========================================================================

  test('[F07] openai_compatible adapter automatically falls back from Tier 1 json_schema to Tier 2 json_object when upstream returns 400', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Tier 2 JSON Object Fallback' });
    mockLlm.clearRequests();
    mockLlm.setMode({ structuredTier: 'force_tier2' });

    const uploaded = await api.uploadSource(proj.project.id, createPdfFixture());
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);
    expect(uploaded.slices[0].boundary.trim().length).toBeGreaterThan(0);

    const chatCalls = mockLlm
      .getRequests()
      .filter((r) => r.kind === 'chat_completions');
    expect(
      chatCalls.some(
        (r) => r.responseFormatType === 'json_schema' && r.statusCode === 400,
      ),
    ).toBe(true);
    expect(
      chatCalls.some(
        (r) => r.responseFormatType === 'json_object' && r.statusCode === 200,
      ),
    ).toBe(true);
  });

  test('[F07] openai_compatible adapter automatically falls back to Tier 3 markdown-fenced JSON extraction when response_format is unsupported', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Tier 3 Markdown Fence Fallback' });
    mockLlm.clearRequests();
    mockLlm.setMode({ structuredTier: 'force_tier3' });

    const uploaded = await api.uploadSource(proj.project.id, createPngFixture());
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);
    expect(uploaded.slices[0].headline.trim().length).toBeGreaterThan(0);

    const chatCalls = mockLlm
      .getRequests()
      .filter((r) => r.kind === 'chat_completions');
    expect(
      chatCalls.some((r) => r.responseFormatType !== null && r.statusCode === 400),
    ).toBe(true);
    expect(
      chatCalls.some((r) => r.responseFormatType === null && r.statusCode === 200),
    ).toBe(true);
  });

  test('[F07] embedding slot zero-pads 384-dim vectors and prefix-truncates 1536-dim vectors into PGlite vector(768) without dimension error', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Cross-Dimension Embedding Normalization' });
    const pid = proj.project.id;

    mockLlm.setMode({ fixedEmbeddingDims: 384 });
    const pdf384 = await api.uploadSource(
      pid,
      createPdfFixture({ filename: 'relay_384d.pdf' }),
    );
    expect(pdf384.slices.length).toBeGreaterThanOrEqual(1);

    mockLlm.setMode({ fixedEmbeddingDims: 1536 });
    const wav1536 = await api.uploadSource(
      pid,
      createWavFixture({ filename: 'relay_1536d.wav', durationSec: 4 }),
    );
    expect(wav1536.slices.length).toBeGreaterThanOrEqual(1);

    // Run pgvector cosine similarity query across mixed-source normalized 768-d vectors
    const sse = await api.streamSidekick(pid, {
      prompt: 'Focus hardware relay contactor slices',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.errorEvent).toBeNull();
    expect(sse.messageFinal).not.toBeNull();
  });

  test('[F07] embedding adapter retries cleanly without dimensions parameter when upstream endpoint rejects dimensions', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Reject Dimensions Param Retry' });
    mockLlm.clearRequests();
    mockLlm.setMode({
      rejectDimensionsParam: true,
      fixedEmbeddingDims: 384,
    });

    const uploaded = await api.uploadSource(
      proj.project.id,
      createPdfFixture({ filename: 'no_dimensions_param.pdf' }),
    );
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);

    const embedCalls = mockLlm
      .getRequests()
      .filter((r) => r.kind === 'embeddings');
    expect(embedCalls.length).toBeGreaterThanOrEqual(1);
    expect(
      embedCalls.some((r) => r.statusCode === 200 && r.dimensionsParam === null),
    ).toBe(true);
  });

  test('[F07] upstream LLM 401 unauthorized and 500 internal errors are surfaced cleanly without crashing the server', async ({
    api,
    mockLlm,
  }) => {
    const { project } = await api.createProject({ title: 'Upstream Error Handling' });
    mockLlm.setMode({ simulateErrorStatus: 500 });
    const err500 = await api.uploadSourceRaw(project.id, {
      file: createPdfFixture({ filename: 'upstream_500.pdf' }),
    });
    expect(err500.ok).toBe(false);
    expect(err500.status).toBe(500);
    expect(mockLlm.getRequests()).toContainEqual(
      expect.objectContaining({ model: 'mock-multimodal-v1', statusCode: 500 }),
    );
    expect((await api.getHealth()).ok).toBe(true);

    mockLlm.resetMode();
    await api.upsertProvider({
      kind: 'openai_compatible',
      label: 'Bad Key OpenAI Provider',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-invalid-key-401-probe',
      defaultModel: 'mock-fast-v1',
      enabled: true,
      bindSlots: {
        multimodal_ingest: 'mock-multimodal-v1',
        fast_extract: 'mock-fast-v1',
        deep_reasoning: 'mock-deep-v1',
        embedding: 'mock-embed-768',
      },
    });

    const err401 = await api.uploadSourceRaw(project.id, {
      file: createPngFixture({ filename: 'upstream_401.png' }),
    });
    expect(err401.ok).toBe(false);
    expect(err401.status).toBe(401);
    expect((await api.getHealth()).ok).toBe(true);
    expect((await api.getWorkspace(project.id)).workspace.sources).toHaveLength(0);
  });

  test('[F07] encrypted provider keys never appear in plaintext on disk or API responses and key rotation across restart never crashes boot', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({
      masterKey: '11'.repeat(32),
    });
    const secretKey = 'sk-ultra-confidential-e2e-key-8842';
    const status = await srv.configureWithMockLlm(mockLlm, {
      apiKey: secretKey,
      label: 'Encrypted Vault Provider',
    });

    expect(JSON.stringify(status)).not.toContain(secretKey);
    expect(status.providers[0].hasApiKey).toBe(true);
    expect(status.providers[0].maskedApiKey).toContain('••••');
    expect(directoryContainsSecretBytes(srv.dataDir, secretKey)).toBe(false);

    // Rotate master key on restart: server must still boot cleanly without crash loop
    await srv.restart({
      FIELDNOTES_MASTER_KEY: '22'.repeat(32),
    });
    const healthAfterRotation = await srv.api.getHealth();
    expect(healthAfterRotation.ok).toBe(true);

    const statusAfterRotation = await srv.api.getModelStatus();
    expect(JSON.stringify(statusAfterRotation)).not.toContain(secretKey);
  });

  // ==========================================================================
  // F08: Skill 0: model-onboarding (6 Guardrail & Negative Specs)
  // ==========================================================================

  test('[F08] POST /api/models/providers rejects binding codex_cli to multimodal_ingest or embedding with HTTP 400', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer();

    const badMultimodal = await srv.api.requestJson('POST', '/api/models/providers', {
      kind: 'codex_cli',
      label: 'Codex Invalid Multimodal Bind',
      enabled: true,
      bindSlots: {
        multimodal_ingest: 'gpt-5-codex',
      },
    });
    expect(badMultimodal.status).toBe(400);

    const badEmbedding = await srv.api.requestJson('POST', '/api/models/providers', {
      kind: 'codex_cli',
      label: 'Codex Invalid Embedding Bind',
      enabled: true,
      bindSlots: {
        embedding: 'gpt-5-codex',
      },
    });
    expect(badEmbedding.status).toBe(400);
  });

  test('[F08] POST /api/models/bindings rejects assigning a codex_cli provider profile to multimodal_ingest or embedding with HTTP 400', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer();

    const upserted = await srv.api.upsertProvider({
      kind: 'codex_cli',
      label: 'Official Codex CLI Text Provider',
      defaultModel: 'gpt-5-codex',
      enabled: true,
      bindSlots: {
        fast_extract: 'gpt-5-codex',
        deep_reasoning: 'gpt-5-codex',
      },
    });

    const codexProfile = upserted.providers.find((p) => p.kind === 'codex_cli');
    expect(codexProfile).toBeDefined();
    expect(codexProfile!.eligibleSlots).toEqual(
      expect.arrayContaining(['fast_extract', 'deep_reasoning']),
    );
    expect(codexProfile!.eligibleSlots).not.toContain('multimodal_ingest');
    expect(codexProfile!.eligibleSlots).not.toContain('embedding');

    const bindMultimodal = await srv.api.requestJson('POST', '/api/models/bindings', {
      bindings: [
        {
          slot: 'multimodal_ingest',
          providerId: codexProfile!.id,
          modelId: 'gpt-5-codex',
        },
      ],
    });
    expect(bindMultimodal.status).toBe(400);

    const bindEmbedding = await srv.api.requestJson('POST', '/api/models/bindings', {
      bindings: [
        {
          slot: 'embedding',
          providerId: codexProfile!.id,
          modelId: 'gpt-5-codex',
        },
      ],
    });
    expect(bindEmbedding.status).toBe(400);
  });

  test('[F08] GET /api/models/codex-status handles missing codex binary on PATH cleanly with installed: false and zero 500 errors', async ({
    spawnIsolatedServer,
    mockCodex,
  }) => {
    mockCodex.setState({ installed: false });
    const srv = await spawnIsolatedServer({ omitCodexFromPath: true });

    const codexStatus = await srv.api.getCodexStatus();
    expect(codexStatus.installed).toBe(false);
    expect(codexStatus.loggedIn).toBe(false);
    expect(codexStatus.loginHint.trim().length).toBeGreaterThan(0);

    const fullStatus = await srv.api.getModelStatus();
    expect(fullStatus.codexCli.installed).toBe(false);
  });

  test('[F08] GET /api/models/codex-status handles logged-out codex CLI exit code 1 cleanly with installed: true and loggedIn: false', async ({
    api,
    mockCodex,
  }) => {
    mockCodex.setState({ installed: true, loggedIn: false });

    const codexStatus = await api.getCodexStatus();
    expect(codexStatus.installed).toBe(true);
    expect(codexStatus.loggedIn).toBe(false);
    expect(['none', 'unknown']).toContain(codexStatus.authMode);
    expect(codexStatus.statusText.trim().length).toBeGreaterThan(0);
  });

  test('[F08] POST /api/models/test against unreachable TCP port and 401 unauthorized key returns ok: false without throwing 500', async ({
    api,
    mockLlm,
  }) => {
    const deadPort = await allocateFreePort();
    const deadResult = await api.testProvider({
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${deadPort}/v1`,
      apiKey: 'sk-any-key',
      modelId: 'mock-fast-v1',
    });
    expect(deadResult.ok).toBe(false);
    expect(deadResult.latencyMs).toBeGreaterThanOrEqual(0);
    expect(deadResult.message.trim().length).toBeGreaterThan(0);

    const unauthResult = await api.testProvider({
      kind: 'openai_compatible',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-unauthorized-bad-key',
      modelId: 'mock-fast-v1',
    });
    expect(unauthResult.ok).toBe(false);
    expect(unauthResult.message.trim().length).toBeGreaterThan(0);
  });

  test('[F08] POST /api/models/bindings rejects unknown or disabled provider profiles cleanly', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer();

    const unknownBind = await srv.api.requestJson('POST', '/api/models/bindings', {
      bindings: [
        {
          slot: 'fast_extract',
          providerId: 'provider-does-not-exist-999',
          modelId: 'mock-fast-v1',
        },
      ],
    });
    expect([400, 404]).toContain(unknownBind.status);

    const disabledStatus = await srv.api.upsertProvider({
      kind: 'openai_compatible',
      label: 'Disabled Endpoint',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-disabled-key',
      defaultModel: 'mock-fast-v1',
      enabled: false,
    });
    const disabledProvider = disabledStatus.providers[0];
    expect(disabledProvider.enabled).toBe(false);

    const bindDisabled = await srv.api.requestJson('POST', '/api/models/bindings', {
      bindings: [
        {
          slot: 'fast_extract',
          providerId: disabledProvider.id,
          modelId: 'mock-fast-v1',
        },
      ],
    });
    if (bindDisabled.ok) {
      const latest = await srv.api.getModelStatus();
      expect(latest.slots.fast_extract.configured).toBe(false);
    } else {
      expect(bindDisabled.status).toBe(400);
    }
  });

  // ==========================================================================
  // F09: Pluggable ModalityParserAdapter (6 Input Validation & Zero-LLM Specs)
  // ==========================================================================

  test('[F09] zero-byte binary upload is rejected with 4xx without creating empty source or slice rows', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Zero Byte Upload Guard' });
    const res = await api.uploadSourceRaw(proj.project.id, {
      file: createZeroByteFixture('Empty_Zero_Bytes.pdf', 'application/pdf'),
    });

    expect([400, 415, 422]).toContain(res.status);
    const ws = await api.getWorkspace(proj.project.id);
    expect(ws.workspace.sources).toHaveLength(0);
    expect(ws.workspace.slices).toHaveLength(0);
  });

  test('[F09] unsupported executable binary .exe (application/x-msdownload) is rejected with 400, 415, or 422', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Unsupported Exe Upload Guard' });
    const res = await api.uploadSourceRaw(proj.project.id, {
      file: createCorruptedFixture('exe'),
    });

    expect([400, 415, 422]).toContain(res.status);
    const ws = await api.getWorkspace(proj.project.id);
    expect(ws.workspace.sources).toHaveLength(0);
  });

  test('[F09] multipart POST /sources/upload without file field is rejected with HTTP 400', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Missing File Guard' });
    const res = await api.uploadSourceRaw(project.id, {
      file: null,
      title: 'Upload Without File Binary',
    });

    expect(res.status).toBe(400);
    expect(res.data).toMatchObject({ errorCode: 'MISSING_FILE' });
    const ws = await api.getWorkspace(project.id);
    expect(ws.workspace.sources).toHaveLength(0);
    expect(ws.workspace.slices).toHaveLength(0);
  });

  test('[F09] POST /sources/note rejects empty or whitespace-only title and content with HTTP 400', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Note Validation Guard' });
    const pid = project.id;

    const emptyBoth = await api.requestJson(
      'POST',
      `/api/projects/${pid}/sources/note`,
      { title: '', content: '' },
    );
    expect(emptyBoth.status).toBe(400);
    expect(emptyBoth.data).toMatchObject({ errorCode: 'INVALID_NOTE_TITLE' });

    const whitespaceContent = await api.requestJson(
      'POST',
      `/api/projects/${pid}/sources/note`,
      { title: 'Valid Note Title', content: '   \t\n   ' },
    );
    expect(whitespaceContent.status).toBe(400);
    expect(whitespaceContent.data).toMatchObject({ errorCode: 'INVALID_NOTE_CONTENT' });

    const whitespaceTitle = await api.requestJson(
      'POST',
      `/api/projects/${pid}/sources/note`,
      { title: '    ', content: 'Non-empty field transcript observation.' },
    );
    expect(whitespaceTitle.status).toBe(400);
    expect(whitespaceTitle.data).toMatchObject({ errorCode: 'INVALID_NOTE_TITLE' });
    expect((await api.getWorkspace(pid)).workspace.sources).toHaveLength(0);
  });

  test('[F09] deterministic text note parser ingests speaker turns and paragraphs on a zero-model server without any LLM configured', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({ omitCodexFromPath: true });
    const modelStatus = await srv.api.getModelStatus();
    expect(modelStatus.configured).toBe(false);
    expect(modelStatus.allSlotsConfigured).toBe(false);

    const proj = await srv.api.createProject({ title: 'Zero Model Deterministic Note' });
    const added = await srv.api.addNoteSource(proj.project.id, {
      title: 'Dusk Walkthrough Field Transcript',
      modality: 'document',
      content:
        'Researcher: Lamp #07 remains unlit at 22:20 despite daytime closure #WO-612.\n\nResident Lin: Commuters avoid East Alley Junction after 21:00 and detour to South Street.\n\nThe walk ended at South Street.',
    });

    expect(added.source.modality).toBe('document');
    expect(added.slices.length).toBeGreaterThanOrEqual(1);
    expect(added.slices[0].boundary.trim().length).toBeGreaterThan(0);

    const bundle = await srv.api.exportProject(proj.project.id);
    expect(bundle.sourceAnchors).toMatchObject([
      { anchorKind: 'speaker_turn', speaker: 'Researcher' },
      { anchorKind: 'speaker_turn', speaker: 'Resident Lin' },
      { anchorKind: 'paragraph', rawText: 'The walk ended at South Street.' },
    ]);
  });

  test('[F09] corrupted binary payload rejected during parsing leaves zero orphan slices and subsequent valid upload succeeds', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Corrupted Media Recovery' });
    mockLlm.setMode({ simulateErrorStatus: 422, simulateErrorCount: 1 });

    const badUpload = await api.uploadSourceRaw(proj.project.id, {
      file: createCorruptedFixture('png'),
    });
    expect(badUpload.ok).toBe(false);

    mockLlm.resetMode();
    const bundleAfterFailure = await api.exportProject(proj.project.id);
    const validSourceIds = new Set(bundleAfterFailure.sources.map((s) => s.id));
    expect(
      bundleAfterFailure.slices.every((sl) => validSourceIds.has(sl.sourceId)),
    ).toBe(true);

    const goodUpload = await api.uploadSource(proj.project.id, createPngFixture());
    expect(goodUpload.slices.length).toBeGreaterThanOrEqual(1);
  });

  // ==========================================================================
  // F10: Skill 1: multimodal-slicer (6 Local Fallback & Curate-First Gate Specs)
  // ==========================================================================

  test('[F10] uploading binary PDF and WAV without any LLM produces local page and waveform anchors', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({
      omitCodexFromPath: true,
      envOverrides: { FIELDNOTES_PARSER_ACCELERATOR: 'builtin' },
    });
    const status = await srv.api.getModelStatus();
    expect(status.configured).toBe(false);
    expect(status.slots.fast_extract.configured).toBe(false);
    expect(status.slots.multimodal_ingest.configured).toBe(false);

    const { project } = await srv.api.createProject({ title: 'Local Document and Audio' });
    const pdf = await srv.api.uploadSource(project.id, createPdfFixture());
    const wav = await srv.api.uploadSource(project.id, createWavFixture({ durationSec: 3 }));
    expect(pdf.source.modality).toBe('document');
    expect(wav.source.modality).toBe('audio');
    expect(pdf.slices.length).toBeGreaterThan(0);
    expect(wav.slices.length).toBeGreaterThan(0);

    const { sourceAnchors } = await srv.api.exportProject(project.id);
    expect(sourceAnchors).toContainEqual(
      expect.objectContaining({ sourceId: pdf.source.id, pageNo: 1 }),
    );
    expect(sourceAnchors).toContainEqual(
      expect.objectContaining({
        sourceId: wav.source.id, anchorKind: 'audio_segment', startSec: 0, endSec: 3,
      }),
    );
    expect(sourceAnchors.every((a) => a.structuredPayload?.parserProvenance === 'builtin_local')).toBe(true);
  });

  test('[F10] uploading binary PNG and MP4 with only text slots bound produces local image and keyframe anchors', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({
      envOverrides: { FIELDNOTES_PP_STRUCTURE_URL: 'disabled' },
    });
    await srv.api.upsertProvider({
      kind: 'codex_cli',
      label: 'Codex Text-Only Provider',
      defaultModel: 'gpt-5-codex',
      enabled: true,
      bindSlots: {
        fast_extract: 'gpt-5-codex',
        deep_reasoning: 'gpt-5-codex',
      },
    });

    const status = await srv.api.getModelStatus();
    expect(status.configured).toBe(true);
    expect(status.slots.multimodal_ingest.configured).toBe(false);

    const { project } = await srv.api.createProject({ title: 'Local Image and Video' });
    const png = await srv.api.uploadSource(project.id, createPngFixture());
    const mp4 = await srv.api.uploadSource(project.id, createMp4Fixture({ durationSec: 2 }));
    expect(png.source.modality).toBe('image');
    expect(mp4.source.modality).toBe('video');
    expect(png.slices.length).toBeGreaterThan(0);
    expect(mp4.slices.length).toBeGreaterThan(0);

    const { sourceAnchors } = await srv.api.exportProject(project.id);
    expect(sourceAnchors).toContainEqual(
      expect.objectContaining({
        sourceId: png.source.id, anchorKind: 'image_region', bbox: { x: 0, y: 0, w: 100, h: 100 },
      }),
    );
    expect(sourceAnchors).toContainEqual(
      expect.objectContaining({ sourceId: mp4.source.id, anchorKind: 'video_keyframe', startSec: 0 }),
    );
    expect(sourceAnchors.every((a) => a.structuredPayload?.parserProvenance === 'builtin_local')).toBe(true);
  });

  test('[F10] strict Curate-First gate ensures sequential PDF, WAV, PNG, and MP4 uploads create zero ontology or KG rows', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Strict Curate-First Multimodal Gate' });
    const pid = proj.project.id;
    mockLlm.clearRequests();

    await api.uploadSource(pid, createPdfFixture());
    await api.uploadSource(pid, createWavFixture({ durationSec: 4 }));
    await api.uploadSource(pid, createPngFixture());
    await api.uploadSource(pid, createMp4Fixture({ durationSec: 4 }));

    const bundle = await api.exportProject(pid);
    expect(bundle.sources).toHaveLength(4);
    expect(bundle.slices.length).toBeGreaterThanOrEqual(4);

    // Curate-First invariant: Stage 01 uploads MUST NEVER induce lenses or extract KG nodes/edges
    expect(bundle.project.ontologyColdStart).toBe(true);
    expect(bundle.ontologyPool.entityTypes).toHaveLength(0);
    expect(bundle.ontologyPool.relationTypes).toHaveLength(0);
    expect(bundle.ontologyPool.lenses).toHaveLength(0);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(0);
    expect(bundle.knowledgeGraph.mentions).toHaveLength(0);
    expect(bundle.knowledgeGraph.relations).toHaveLength(0);

    const llmCalls = mockLlm.getRequests();
    expect(
      llmCalls.some((c) =>
        /ontology|extractor|auditor/i.test(c.schemaName ?? ''),
      ),
    ).toBe(false);
  });

  test('[F10] Unicode CJK titles and field note transcripts preserve exact UTF-8 fidelity across anchors, slices, and export', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: '东巷夜间照明多模态语料库' });
    const pid = proj.project.id;

    const noteTitle = '东巷口7号路灯与配电箱R-04夜间巡检笔录';
    const noteBody =
      '调查员陈工：22:15 东巷交叉口照度仅 0.4 lux，配电箱 R-04 下部接触器触点氧化并伴有咔嗒声。';

    const noteRes = await api.addNoteSource(pid, {
      title: noteTitle,
      modality: 'document',
      content: noteBody,
    });
    expect(noteRes.source.title).toBe(noteTitle);

    const pngUpload = await api.uploadSource(pid, createPngFixture(), {
      title: '配电箱R-04夜间现场框选图',
    });
    expect(pngUpload.source.title).toBe('配电箱R-04夜间现场框选图');

    const bundle = await api.exportProject(pid);
    const serialized = JSON.stringify(bundle);
    expect(serialized).toContain(noteTitle);
    expect(serialized).toContain('配电箱 R-04');
    expect(serialized).not.toContain('\ufffd');
  });

  test('[F10] concurrent back-to-back multimodal uploads generate collision-free source, anchor, and slice IDs', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Concurrent Upload ID Uniqueness' });
    const pid = proj.project.id;

    await Promise.all([
      api.uploadSource(pid, createPdfFixture({ filename: 'concurrent_a.pdf' })),
      api.uploadSource(pid, createWavFixture({ filename: 'concurrent_b.wav', durationSec: 3 })),
      api.uploadSource(pid, createPngFixture({ filename: 'concurrent_c.png' })),
    ]);

    const bundle = await api.exportProject(pid);
    expect(bundle.sources).toHaveLength(3);

    const sourceIds = bundle.sources.map((s) => s.id);
    const anchorIds = bundle.sourceAnchors.map((a) => a.id);
    const sliceIds = bundle.slices.map((sl) => sl.id);

    expect(new Set(sourceIds).size).toBe(sourceIds.length);
    expect(new Set(anchorIds).size).toBe(anchorIds.length);
    expect(new Set(sliceIds).size).toBe(sliceIds.length);
  });

  test('[F10] upstream LLM 503 failure during multimodal upload leaves database consistent without zombie slices', async ({
    api,
    mockLlm,
  }) => {
    const proj = await api.createProject({ title: 'Atomic Upload Failure Consistency' });
    const pid = proj.project.id;

    const baseline = await api.addNoteSource(pid, {
      title: 'Baseline Field Note',
      modality: 'document',
      content: 'Baseline note recorded prior to simulated 503 failure.',
    });
    const baselineSliceCount = baseline.workspace.slices.length;

    mockLlm.setMode({ simulateErrorStatus: 503 });
    const failed = await api.uploadSourceRaw(pid, {
      file: createPdfFixture({ filename: 'transient_503.pdf' }),
    });
    expect(failed.ok).toBe(false);

    mockLlm.resetMode();
    const bundle = await api.exportProject(pid);
    const sourceIds = new Set(bundle.sources.map((s) => s.id));
    expect(bundle.slices.every((sl) => sourceIds.has(sl.sourceId))).toBe(true);
    expect(bundle.slices.filter((sl) => sl.sourceId === baseline.source.id)).toHaveLength(
      baselineSliceCount,
    );
  });

  // ==========================================================================
  // F11: Skill 2: curation-scoper (6 Zero-Match & Empty-Focus Boundary Specs)
  // ==========================================================================

  test('[F11] zero-match scoping query (__E2E_ZERO_MATCH__) completes without 500 error and preserves slice pool with recovery guidance', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Filter slices matching __E2E_ZERO_MATCH__',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.errorEvent).toBeNull();
    expect(sse.messageFinal).not.toBeNull();
    expect(sse.messageFinal!.message.text.trim().length).toBeGreaterThan(0);

    const ws = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(ws.workspace.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
  });

  test('[F11] PATCH /curation with focusOnlySliceIds: [] unfocuses all slices and syncs all sources to included: false', async ({
    api,
  }) => {
    await api.seedCase04();
    const patched = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      focusOnlySliceIds: [],
    });

    expect(patched.workspace.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(patched.workspace.slices.every((sl) => sl.focused === false)).toBe(true);
    expect(patched.workspace.sources.every((src) => src.included === false)).toBe(true);
  });

  test('[F11] running curation-scoper on a blank project with 0 slices returns graceful guidance without crashing', async ({
    api,
  }) => {
    const blank = await api.createProject({ title: 'Zero Slice Scoper Boundary' });
    const sse = await api.streamSidekick(blank.project.id, {
      prompt: 'Scope audio slices related to Relay Cabinet R-04',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.errorEvent).toBeNull();
    expect(sse.messageFinal).not.toBeNull();
    expect(sse.messageFinal!.workspace.slices).toHaveLength(0);
  });

  test('[F11] PATCH /curation with unknown sliceId or sourceId handles invalid identifiers safely without corrupting slices', async ({
    api,
  }) => {
    await api.seedCase04();
    const res = await api.requestJson(
      'PATCH',
      `/api/projects/${CASE_04_EXPECTED.projectId}/curation`,
      {
        toggleSliceId: 'SLC-DOES-NOT-EXIST-999',
        toggleSourceId: 'SRC-DOES-NOT-EXIST-999',
      },
    );
    expect(res.status).toBe(200);

    const ws = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(ws.workspace.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(ws.workspace.slices.map((s) => s.id)).toEqual([
      ...CASE_04_EXPECTED.sliceIds,
    ]);
  });

  test('[F11] setSourceIncluded toggles focus exclusively on target source slices while preserving sibling sources', async ({
    api,
  }) => {
    await api.seedCase04();
    const excludeAudio = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      setSourceIncluded: { sourceId: 'SRC-03', included: false },
    });

    const src03 = excludeAudio.workspace.sources.find((s) => s.id === 'SRC-03')!;
    expect(src03.included).toBe(false);

    const src03Slices = excludeAudio.workspace.slices.filter(
      (sl) => sl.sourceId === 'SRC-03',
    );
    const otherSlices = excludeAudio.workspace.slices.filter(
      (sl) => sl.sourceId !== 'SRC-03',
    );
    expect(src03Slices.map((sl) => sl.id)).toEqual(['SLC-05', 'SLC-06', 'SLC-07']);
    expect(otherSlices).toHaveLength(CASE_04_EXPECTED.counts.slices - src03Slices.length);
    expect(src03Slices.every((sl) => sl.focused === false)).toBe(true);
    expect(otherSlices.every((sl) => sl.focused === true)).toBe(true);

    const reincludeAudio = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      setSourceIncluded: { sourceId: 'SRC-03', included: true },
    });
    expect(
      reincludeAudio.workspace.slices
        .filter((sl) => sl.sourceId === 'SRC-03')
        .every((sl) => sl.focused === true),
    ).toBe(true);
  });

  test('[F11] compounding narrow Stage 01 filters then invoking resetFilters and focusAll restores all 11 focused slices', async ({
    api,
  }) => {
    await api.seedCase04();
    const narrowed = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      focusOnlySliceIds: ['SLC-06'],
      modalityFilter: 'audio',
      signalFilterId: 'sig-r-04-继电箱',
      themeFilter: 'hardware',
    });
    expect(narrowed.workspace.slices.filter((s) => s.focused).map((s) => s.id)).toEqual(['SLC-06']);

    const restoredViaSse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Restore all slices and reset filters',
      stage: 'sources',
    });
    expect(restoredViaSse.httpStatus).toBe(200);

    const finalPatch = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      resetFilters: true,
      focusAll: true,
    });
    expect(finalPatch.workspace.slices.filter((s) => s.focused)).toHaveLength(
      CASE_04_EXPECTED.counts.slices,
    );
    expect(finalPatch.workspace.sources.every((s) => s.included)).toBe(true);
    expect(finalPatch.workspace.curateModalityFilter).toBeNull();
    expect(finalPatch.workspace.curateSignalFilterId).toBeNull();
    expect(finalPatch.workspace.activeSliceTheme).toBe('all');
  });
});
