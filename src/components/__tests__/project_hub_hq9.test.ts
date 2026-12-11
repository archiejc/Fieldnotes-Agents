import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { createApp } from '../../../server/app';
import * as schema from '../../../server/db/schema';
import { CASE_04_PROJECT_ID } from '../../../server/db/seedCase04';
import type {
  BootstrapResponse,
  CreateProjectResponse,
  DeleteProjectResponse,
  HealthResponse,
  ListProjectsResponse,
  ProjectSummary,
  SeedCase04Response,
} from '../../domain/apiTypes';
import {
  CASE_04_EN_PROJECT_DESCRIPTION,
  CASE_04_EN_PROJECT_TITLE,
  localizeProjectsForLocale,
} from '../../domain/case04En';
import { CASE_DOSSIER_TITLE } from '../../domain/data';
import { LocaleProvider } from '../../domain/i18n';
import {
  FIELDNOTES_SESSION_VIEW_KEY,
  KINETIC_COVER_SESSION_KEY,
  markProjectHubEnteredInSession,
  markProjectWorkbenchEnteredInSession,
  resetCoverInSession,
  resolveInitialCoverVisibility,
  resolveInitialPostCoverView,
} from '../../domain/kineticReliefState';
import {
  PROJECT_HUB_TOKENS,
  getAllDesignSystemHexTokens,
  isForbiddenPurpleOklch,
} from '../../lib/designTokens';
import { DeleteProjectConfirmModal } from '../DeleteProjectConfirmModal';
import { ProjectHub, filterHubProjects } from '../ProjectHub';
import { TopNav } from '../TopNav';

const TEST_MASTER_KEY = '0123456789abcdef0123456789abcdef';
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

async function makeTempDirs(prefix: string): Promise<{
  rootDir: string;
  dataDir: string;
  scratchDir: string;
}> {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(rootDir, 'data');
  const scratchDir = path.join(rootDir, 'scratch');
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(scratchDir, { recursive: true });
  return { rootDir, dataDir, scratchDir };
}

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeSampleProject(
  overrides: Partial<ProjectSummary> = {},
): ProjectSummary {
  return {
    id: 'proj-sample-01',
    title: 'Sample Field Investigation',
    description: 'Field notes on distributed telemetry and thermal dissipation.',
    caseDossierTitle: 'DOSSIER SAMPLE',
    isCase04Seed: false,
    isActive: true,
    activeStage: 'sources',
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    sourceCount: 3,
    sliceCount: 8,
    nodeCount: 5,
    edgeCount: 4,
    ...overrides,
  };
}

function renderWithLocale(
  locale: 'zh' | 'en',
  node: React.ReactElement,
): string {
  return renderToStaticMarkup(
    React.createElement(LocaleProvider, { locale, children: node }),
  );
}

describe('hq#9 — Post-Cover ProjectHub, Empty Welcome State, Delete-to-Zero & Confirmation Modal', () => {
  describe('Suite 1 — Backend Contract (Empty Boot, No Auto-Seed, seed-case04, Legacy Preservation & Delete-to-Zero)', () => {
    it('boots cleanly with 0 projects by default, never auto-seeds on GET, supports idempotent POST /api/projects/seed-case04 & delete-to-zero', async (t) => {
      const dirs = await makeTempDirs('fn-hq9-empty-');
      const appInstance = await createApp({
        inMemory: true,
        dataDir: dirs.dataDir,
        scratchDir: dirs.scratchDir,
        masterKey: TEST_MASTER_KEY,
        enableFrontend: false,
        enableCliAutoDetect: false,
        env: {},
      });
      t.after(async () => {
        await appInstance.close();
        await fsp.rm(dirs.rootDir, { recursive: true, force: true });
      });

      // 1. Default empty DB -> no forced Case #04
      const h1 = await request(appInstance.app).get('/api/health').expect(200);
      assert.equal((h1.body as HealthResponse).activeProjectId, null);

      const p1 = await request(appInstance.app).get('/api/projects').expect(200);
      assert.deepEqual((p1.body as ListProjectsResponse).projects, []);
      assert.equal((p1.body as ListProjectsResponse).activeProjectId, null);

      const b1 = await request(appInstance.app).get('/api/bootstrap').expect(200);
      const boot1 = b1.body as BootstrapResponse;
      assert.deepEqual(boot1.projects, []);
      assert.equal(boot1.activeProjectId, null);
      assert.equal(boot1.workspace, null);

      // Re-reading GET routes must never secretly seed Case #04
      const h2 = await request(appInstance.app).get('/api/health').expect(200);
      const p2 = await request(appInstance.app).get('/api/projects').expect(200);
      const b2 = await request(appInstance.app).get('/api/bootstrap').expect(200);
      assert.equal((h2.body as HealthResponse).activeProjectId, null);
      assert.deepEqual((p2.body as ListProjectsResponse).projects, []);
      assert.equal((b2.body as BootstrapResponse).workspace, null);

      // 2. Explicit POST /api/projects/seed-case04 loads Case #04 with 5/11/7/6
      const seed1 = await request(appInstance.app)
        .post('/api/projects/seed-case04')
        .expect(200);
      const seed1Body = seed1.body as SeedCase04Response;
      assert.equal(seed1Body.project.id, CASE_04_PROJECT_ID);
      assert.equal(seed1Body.activeProjectId, CASE_04_PROJECT_ID);
      assert.equal(seed1Body.project.sourceCount, 5);
      assert.equal(seed1Body.project.sliceCount, 11);
      assert.equal(seed1Body.project.nodeCount, 7);
      assert.equal(seed1Body.project.edgeCount, 6);
      assert.equal(seed1Body.workspace.sources.length, 5);
      assert.equal(seed1Body.workspace.slices.length, 11);
      assert.equal(seed1Body.workspace.entityTypes.length, 5);
      assert.equal(seed1Body.workspace.relationTypes.length, 7);

      // Create second project (becomes active), then idempotently call seed-case04 again
      const createdRes = await request(appInstance.app)
        .post('/api/projects')
        .send({ title: 'Second Field Study' })
        .expect(201);
      const createdBody = createdRes.body as CreateProjectResponse;
      assert.ok(createdBody.project.id);

      const seed2 = await request(appInstance.app)
        .post('/api/projects/seed-case04')
        .expect(200);
      const seed2Body = seed2.body as SeedCase04Response;
      assert.equal(seed2Body.project.id, CASE_04_PROJECT_ID);
      assert.equal(seed2Body.activeProjectId, CASE_04_PROJECT_ID);

      const listAfterSeed2 = await request(appInstance.app)
        .get('/api/projects')
        .expect(200);
      assert.equal((listAfterSeed2.body as ListProjectsResponse).projects.length, 2);

      // 3. Delete both projects -> deleting the last remaining project succeeds with HTTP 200 and nulls active state
      await request(appInstance.app)
        .delete(`/api/projects/${createdBody.project.id}`)
        .expect(200);

      const delLastRes = await request(appInstance.app)
        .delete(`/api/projects/${CASE_04_PROJECT_ID}`)
        .expect(200);
      const delLastBody = delLastRes.body as DeleteProjectResponse;
      assert.equal(delLastBody.ok, true);
      assert.equal(delLastBody.activeProjectId, null);
      assert.equal(delLastBody.workspace, null);

      const listZero = await request(appInstance.app)
        .get('/api/projects')
        .expect(200);
      assert.deepEqual((listZero.body as ListProjectsResponse).projects, []);
      assert.equal((listZero.body as ListProjectsResponse).activeProjectId, null);

      const bootZero = await request(appInstance.app)
        .get('/api/bootstrap')
        .expect(200);
      assert.deepEqual((bootZero.body as BootstrapResponse).projects, []);
      assert.equal((bootZero.body as BootstrapResponse).activeProjectId, null);
      assert.equal((bootZero.body as BootstrapResponse).workspace, null);
    });

    it('preserves non-empty persistent database without seeding Case #04 and activates existing project when isActive is cleared', async (t) => {
      const dirs = await makeTempDirs('fn-hq9-persist-');
      t.after(async () => {
        await fsp.rm(dirs.rootDir, { recursive: true, force: true });
      });

      const app1 = await createApp({
        inMemory: false,
        dataDir: dirs.dataDir,
        scratchDir: dirs.scratchDir,
        masterKey: TEST_MASTER_KEY,
        enableFrontend: false,
        enableCliAutoDetect: false,
        env: {},
      });
      let createdId = '';
      try {
        const res = await request(app1.app)
          .post('/api/projects')
          .send({
            title: 'Legacy Paper Corpus',
            description: 'Non-empty legacy workspace',
          })
          .expect(201);
        createdId = (res.body as CreateProjectResponse).project.id;
        // Clear active flag to verify existing non-empty DB recovery activates an existing row rather than seeding Case #04
        await app1.dbCtx.db
          .update(schema.projects)
          .set({ isActive: false });
      } finally {
        await app1.close();
      }

      const app2 = await createApp({
        inMemory: false,
        dataDir: dirs.dataDir,
        scratchDir: dirs.scratchDir,
        masterKey: TEST_MASTER_KEY,
        enableFrontend: false,
        enableCliAutoDetect: false,
        env: {},
      });
      try {
        const bootRes = await request(app2.app).get('/api/bootstrap').expect(200);
        const boot = bootRes.body as BootstrapResponse;
        assert.equal(boot.projects.length, 1);
        assert.equal(boot.projects[0]?.id, createdId);
        assert.equal(boot.projects[0]?.title, 'Legacy Paper Corpus');
        assert.equal(boot.activeProjectId, createdId);
        assert.ok(boot.workspace);
        assert.equal(boot.workspace.projectTitle, 'Legacy Paper Corpus');
      } finally {
        await app2.close();
      }
    });
  });

  describe('Suite 2 — ProjectHub Dual-Mode SSR (empty & list, zh & en), Create Modal & filterHubProjects', () => {
    const noop = () => {};

    it('renders streamlined Welcome Empty State with title + one-line copy, hidden search bar, single-line stage index, and sample/create cards in zh & en', () => {
      for (const locale of ['zh', 'en'] as const) {
        const html = renderWithLocale(
          locale,
          React.createElement(ProjectHub, {
            projects: [],
            activeProjectId: null,
            modelConfigured: true,
            onOpenProject: noop,
            onCreateProject: noop,
            onRequestDeleteProject: noop,
            onExportProject: noop,
            onLoadSampleCase04: noop,
            onOpenModelSetup: noop,
            onReturnToCover: noop,
          }),
        );

        assert.match(html, /data-testid="project-hub-view"/);
        assert.match(html, /data-hub-mode="empty"/);
        assert.match(html, /data-testid="project-hub-topbar"/);
        assert.match(html, /data-testid="hub-brand-cover-btn"/);
        assert.doesNotMatch(html, /data-testid="hub-search-input"/);
        assert.match(html, /data-testid="hub-language-toggle-btn"/);
        assert.match(html, /data-testid="hub-settings-btn"/);
        assert.match(html, /data-testid="hub-settings-status-dot"/);
        assert.match(html, /data-testid="hub-top-create-btn"/);
        assert.match(
          html,
          locale === 'zh' ? /\+ 新建项目/ : /\+ New Project/,
        );

        assert.match(html, /\[FieldNotes\]/);
        assert.match(html, locale === 'zh' ? /\[0 个项目\]/ : /\[0 Projects\]/);
        assert.doesNotMatch(html, /\[FieldNotes Hub\]/);
        assert.doesNotMatch(html, /本地研究项目库|Local Research Hub/);
        assert.match(html, /data-testid="hub-cartographic-hero"/);
        assert.match(html, /data-testid="hub-corner-star-tl"/);
        assert.match(html, /data-testid="hub-corner-star-tr"/);
        assert.match(html, /data-testid="hub-corner-star-bl"/);
        assert.match(html, /data-testid="hub-corner-star-br"/);
        assert.match(
          html,
          locale === 'zh' ? /欢迎使用 FieldNotes/ : /Welcome to FieldNotes/,
        );
        assert.match(html, /data-testid="hub-hero-cobalt-callout"/);
        assert.match(
          html,
          locale === 'zh'
            ? /导入文献与田野线索，沉淀可溯源的知识图谱与研究报告。/
            : /Turn literature and field clues into traceable graphs and reports\./,
        );

        assert.match(html, /data-testid="hub-stage-index-rail"/);
        assert.doesNotMatch(html, /data-testid="hub-stage-index-all"/);
        assert.match(html, /data-testid="hub-stage-index-sources"/);
        assert.match(html, /data-testid="hub-stage-index-ontology"/);
        assert.match(html, /data-testid="hub-stage-index-studio"/);
        assert.match(html, /data-testid="hub-stage-index-synthesis"/);
        assert.match(
          html,
          locale === 'zh' ? /线索整理/ : /Data Curation/,
        );
        assert.match(
          html,
          locale === 'zh' ? /综合成果/ : /Synthesis/,
        );

        assert.match(html, /data-testid="welcome-guide-card"/);
        assert.match(
          html,
          locale === 'zh'
            ? /示例项目：东巷夜间照明审计/
            : /Sample: East Alley Lighting Audit/,
        );
        assert.match(
          html,
          locale === 'zh'
            ? /含多模态现场线索、知识图谱与审计初稿。/
            : /Preloaded multimodal clues, graph, and draft report\./,
        );
        assert.match(html, /data-testid="welcome-load-case04-btn"/);
        assert.match(
          html,
          locale === 'zh' ? /载入示例 Case #04/ : /Load Sample Case #04/,
        );
        assert.match(html, /data-testid="welcome-create-first-project-card"/);
        assert.match(
          html,
          locale === 'zh' ? /创建你的第一个项目/ : /Create Your First Project/,
        );
        assert.match(
          html,
          /0 10px 28px rgba\(17, 19, 24, 0\.08\)|0 10px 28px rgba\(17,19,24,0\.08\)/,
        );

        // Engineering & verbose boilerplate removed cleanly in R2
        assert.doesNotMatch(html, /PGlite \+ Local Blobs/);
        assert.doesNotMatch(html, /空库启动零强塞样本|Zero sample projects forced on boot/);
        assert.doesNotMatch(html, /01 · NEW DOSSIER|EMPTY WORKSPACE|零项目欢迎页/);
        assert.doesNotMatch(html, /多源线索 → 本体 → 图谱|EVIDENCE → ONTOLOGY → GRAPH/);
        assert.doesNotMatch(html, /四阶段研究流|4-Stage Workflow/);
        assert.doesNotMatch(html, /审阅多模态原始素材|Review multimodal field materials/);
        assert.doesNotMatch(html, /0 个项目 · 本地优先|想先浏览完整示例|Want a populated walkthrough/);
      }
    });

    it('renders streamlined Project List mode with visible search bar, concise stage rail, optional 1-line description, enabled delete button, trailing create card, and streamlined create modal', () => {
      const single = makeSampleProject({
        id: 'proj-only-one',
        title: 'Only Remaining Study',
        activeStage: 'studio',
        sourceCount: 5,
        sliceCount: 11,
        nodeCount: 7,
        edgeCount: 6,
      });
      const noDescProject = makeSampleProject({
        id: 'proj-no-desc',
        title: 'Blank Description Project',
        description: '   ',
        isActive: false,
      });

      const listHtml = renderWithLocale(
        'zh',
        React.createElement(ProjectHub, {
          projects: [single],
          activeProjectId: single.id,
          modelConfigured: false,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
      );

      assert.match(listHtml, /data-hub-mode="list"/);
      assert.match(listHtml, /data-testid="hub-search-input"/);
      assert.match(listHtml, /\[FieldNotes\]/);
      assert.match(listHtml, /\[1 个项目\]/);
      assert.match(listHtml, /研究项目/);
      assert.match(listHtml, /点选项目继续研究，或新建空白工作区。/);
      assert.doesNotMatch(listHtml, /按研究阶段筛选|显示 1 \/ 1 个项目/);
      assert.match(listHtml, /data-testid="hub-stage-index-all"/);
      assert.match(listHtml, />全部</);
      assert.match(listHtml, /data-testid="hub-project-card-proj-only-one"/);
      assert.match(listHtml, /line-clamp-1/);
      assert.match(listHtml, /data-testid="hub-open-project-proj-only-one"/);
      assert.match(listHtml, /进入 →/);
      assert.match(listHtml, /data-testid="hub-export-project-proj-only-one"/);
      assert.match(listHtml, /data-testid="hub-jump-stage-proj-only-one-sources"/);
      assert.match(listHtml, /data-testid="hub-jump-stage-proj-only-one-ontology"/);
      assert.match(listHtml, /data-testid="hub-jump-stage-proj-only-one-studio"/);
      assert.match(listHtml, /data-testid="hub-jump-stage-proj-only-one-synthesis"/);
      assert.match(listHtml, /data-testid="hub-create-project-card"/);
      assert.doesNotMatch(listHtml, /\+ NEW PROJECT/);
      assert.match(listHtml, />5</);
      assert.match(listHtml, />11</);
      assert.match(listHtml, />7</);
      assert.match(listHtml, />6</);

      // Even with a single project, the delete button must be rendered and enabled
      const delMatch = listHtml.match(
        /<button[^>]*data-testid="hub-delete-project-proj-only-one"[^>]*>/,
      );
      assert.ok(delMatch, 'Expected delete button for single project');
      assert.doesNotMatch(delMatch[0], /\sdisabled(?:=|\s|>)/);

      // English pluralization + empty description omits description node + open modal skips verbose subtitle
      const enPluralHtml = renderWithLocale(
        'en',
        React.createElement(ProjectHub, {
          projects: [single, noDescProject],
          activeProjectId: single.id,
          defaultCreateModalOpen: true,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
      );

      assert.match(enPluralHtml, /\[2 Projects\]/);
      assert.match(enPluralHtml, /Research Projects/);
      assert.match(
        enPluralHtml,
        /Select a project to continue, or start a new workspace\./,
      );
      assert.match(enPluralHtml, />All</);
      assert.match(enPluralHtml, /Open →/);
      assert.match(enPluralHtml, /Start a New Project/);
      assert.doesNotMatch(enPluralHtml, /Filter by Stage|Showing 2 of 2|\+ NEW PROJECT/);
      assert.match(enPluralHtml, /data-testid="hub-create-project-modal"/);
      assert.match(enPluralHtml, /data-testid="hub-create-project-input"/);
      assert.match(enPluralHtml, /data-testid="hub-create-project-desc"/);
      assert.match(enPluralHtml, /data-testid="hub-create-project-cancel"/);
      assert.match(enPluralHtml, /data-testid="hub-create-project-submit"/);
      assert.doesNotMatch(
        enPluralHtml,
        /Starts cleanly on Stage 01 Sources|项目创建后将自动激活/,
      );

      // Single empty-description project alone should render zero line-clamp-1 description nodes
      const noDescHtml = renderWithLocale(
        'en',
        React.createElement(ProjectHub, {
          projects: [noDescProject],
          activeProjectId: null,
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(noDescHtml, /\[1 Project\]/);
      assert.doesNotMatch(noDescHtml, /line-clamp-1/);
    });

    it('filters projects accurately by activeStage and search query in filterHubProjects', () => {
      const pSources = makeSampleProject({
        id: 'p-1',
        title: 'East Alley Substation',
        description: 'Acoustic telemetry field notes',
        activeStage: 'sources',
      });
      const pStudio = makeSampleProject({
        id: 'p-2',
        title: 'Transformer Audit Graph',
        description: 'Thermal anomalies across six stations',
        caseDossierTitle: 'CASE #04',
        activeStage: 'studio',
      });
      const list = [pSources, pStudio];

      assert.equal(filterHubProjects(list, 'all', '').length, 2);
      assert.deepEqual(
        filterHubProjects(list, 'studio', '').map((p) => p.id),
        ['p-2'],
      );
      assert.deepEqual(
        filterHubProjects(list, 'all', 'ACOUSTIC').map((p) => p.id),
        ['p-1'],
      );
      assert.deepEqual(
        filterHubProjects(list, 'sources', 'transformer'),
        [],
      );
      assert.deepEqual(
        filterHubProjects(list, 'all', 'case #04').map((p) => p.id),
        ['p-2'],
      );
    });
  });

  describe('Suite 3 — DeleteProjectConfirmModal, TopNav Hub Entry, Session View Memory & Case #04 EN', () => {
    it('renders concise DeleteProjectConfirmModal prompt in zh & en for non-last and last projects and returns empty when closed', () => {
      const closedHtml = renderWithLocale(
        'zh',
        React.createElement(DeleteProjectConfirmModal, {
          open: false,
          projectTitle: 'Alpha Study',
          onCancel: () => {},
          onConfirm: () => {},
        }),
      );
      assert.equal(closedHtml, '');

      for (const locale of ['zh', 'en'] as const) {
        const nonLastHtml = renderWithLocale(
          locale,
          React.createElement(DeleteProjectConfirmModal, {
            open: true,
            projectTitle: 'Alpha Study',
            isLastProject: false,
            onCancel: () => {},
            onConfirm: () => {},
          }),
        );
        assert.match(
          nonLastHtml,
          locale === 'zh' ? /删除后无法恢复。/ : /This action cannot be undone\./,
        );
        assert.doesNotMatch(
          nonLastHtml,
          /此操作将永久删除|permanently deletes all sources/,
        );

        const lastHtml = renderWithLocale(
          locale,
          React.createElement(DeleteProjectConfirmModal, {
            open: true,
            projectTitle: 'Case #04 Demo',
            isLastProject: true,
            onCancel: () => {},
            onConfirm: () => {},
          }),
        );

        assert.match(lastHtml, /role="alertdialog"/);
        assert.match(lastHtml, /aria-modal="true"/);
        assert.match(lastHtml, /data-testid="delete-project-confirm-modal"/);
        assert.match(lastHtml, /data-testid="delete-project-cancel-btn"/);
        assert.match(lastHtml, /data-testid="delete-project-confirm-btn"/);
        assert.match(lastHtml, /Case #04 Demo/);
        assert.match(lastHtml, /bg-\[#A63446\]/);
        assert.match(lastHtml, /hover:bg-\[#8E2A3A\]/);
        assert.match(
          lastHtml,
          locale === 'zh'
            ? /删除后无法恢复，并将返回欢迎页。/
            : /This cannot be undone and will return to the welcome page\./,
        );
        assert.doesNotMatch(lastHtml, /backdrop-blur/);
      }
    });

    it('wires topnav-return-hub-btn, project-menu-return-hub-btn, and single-project delete permission in TopNav', () => {
      const single = makeSampleProject({ id: 'case-04-east-alley' });
      const html = renderWithLocale(
        'zh',
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: () => {},
          onOpenAddSource: () => {},
          projects: [single],
          activeProjectId: single.id,
          activeProjectTitle: single.title,
          defaultProjectMenuOpen: true,
          onSelectProject: () => {},
          onCreateProject: () => {},
          onDeleteProject: () => {},
          onExportProject: () => {},
          onReturnToHub: () => {},
          onReturnToCover: () => {},
          onOpenModelSetup: () => {},
          modelConfigured: true,
        }),
      );

      assert.match(html, /data-testid="topnav-return-hub-btn"/);
      assert.match(html, /项目列表/);
      assert.match(html, /data-testid="project-menu-return-hub-btn"/);
      const delMatch = html.match(
        /<button[^>]*data-testid="project-delete-case-04-east-alley"[^>]*>/,
      );
      assert.ok(delMatch, 'Expected delete button for single project in TopNav menu');
      assert.doesNotMatch(delMatch[0], /\sdisabled(?:=|\s|>)/);

      const enHtml = renderWithLocale(
        'en',
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: () => {},
          onOpenAddSource: () => {},
          projects: [single],
          activeProjectId: single.id,
          activeProjectTitle: single.title,
          defaultProjectMenuOpen: true,
          onSelectProject: () => {},
          onCreateProject: () => {},
          onDeleteProject: () => {},
          onExportProject: () => {},
          onReturnToHub: () => {},
          onReturnToCover: () => {},
          onOpenModelSetup: () => {},
          modelConfigured: true,
        }),
      );
      assert.match(enHtml, /data-testid="topnav-return-hub-btn"/);
      assert.match(enHtml, />Projects</);
      assert.match(enHtml, /data-testid="project-menu-return-hub-btn"/);

      const topNavSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'src/components/TopNav.tsx'),
        'utf8',
      );
      assert.match(topNavSrc, /data-testid="project-menu-return-hub-btn"/);
      assert.match(topNavSrc, /const canDeleteProjects = Boolean\(onDeleteProject\);/);
    });

    it('persists cover/hub/workbench transitions across session reloads and supports ?cover=1 / ?cover=always / reset', () => {
      const storage = makeMemoryStorage();

      // Fresh session -> cover shown, default post-cover view is hub
      assert.equal(resolveInitialCoverVisibility({ search: '', storage }), true);
      assert.equal(resolveInitialPostCoverView({ storage }), 'hub');

      // Enter hub from cover -> cover stays hidden on reload and view remains 'hub'
      markProjectHubEnteredInSession(storage);
      assert.equal(storage.getItem(KINETIC_COVER_SESSION_KEY), '1');
      assert.equal(storage.getItem(FIELDNOTES_SESSION_VIEW_KEY), 'hub');
      assert.equal(resolveInitialCoverVisibility({ search: '', storage }), false);
      assert.equal(resolveInitialPostCoverView({ storage }), 'hub');

      // Enter workbench from hub -> reload keeps user inside 'workbench'
      markProjectWorkbenchEnteredInSession(storage);
      assert.equal(storage.getItem(KINETIC_COVER_SESSION_KEY), '1');
      assert.equal(storage.getItem(FIELDNOTES_SESSION_VIEW_KEY), 'workbench');
      assert.equal(resolveInitialCoverVisibility({ search: '', storage }), false);
      assert.equal(resolveInitialPostCoverView({ storage }), 'workbench');

      // Explicit ?cover=1 or ?cover=always opens cover cleanly
      assert.equal(resolveInitialCoverVisibility({ search: '?cover=1', storage }), true);
      assert.equal(
        resolveInitialCoverVisibility({ search: '?cover=always', storage }),
        true,
      );

      // Return to cover resets both keys cleanly
      resetCoverInSession(storage);
      assert.equal(storage.getItem(KINETIC_COVER_SESSION_KEY), null);
      assert.equal(storage.getItem(FIELDNOTES_SESSION_VIEW_KEY), null);
      assert.equal(resolveInitialCoverVisibility({ search: '', storage }), true);
      assert.equal(resolveInitialPostCoverView({ storage }), 'hub');
    });

    it('localizes both title and description for Case #04 in English mode while leaving custom projects untouched', () => {
      const case04 = makeSampleProject({
        id: CASE_04_PROJECT_ID,
        isCase04Seed: true,
        title: CASE_DOSSIER_TITLE,
        description: '案例 #04 · 东巷变电站夜间巡检田野研究',
      });
      const custom = makeSampleProject({
        id: 'proj-custom-xyz',
        title: 'Custom Study',
        description: 'Custom description',
      });

      const enList = localizeProjectsForLocale([case04, custom], 'en');
      assert.equal(enList[0]?.title, CASE_04_EN_PROJECT_TITLE);
      assert.equal(enList[0]?.description, CASE_04_EN_PROJECT_DESCRIPTION);
      assert.equal(enList[1]?.title, 'Custom Study');
      assert.equal(enList[1]?.description, 'Custom description');

      const zhList = localizeProjectsForLocale([case04, custom], 'zh');
      assert.equal(zhList[0]?.title, CASE_DOSSIER_TITLE);
      assert.equal(zhList[0]?.description, '案例 #04 · 东巷变电站夜间巡检田野研究');
    });
  });

  describe('Suite 4 — Design System Redlines (Zero Purple OKLCH, Zero backdrop-blur, Zero External Fonts, Floating Shadows & Reduced Motion)', () => {
    it('enforces zero OKLCH purple across PROJECT_HUB_TOKENS and getAllDesignSystemHexTokens()', () => {
      for (const [key, hex] of Object.entries(PROJECT_HUB_TOKENS)) {
        assert.equal(
          isForbiddenPurpleOklch(hex),
          false,
          `PROJECT_HUB_TOKENS.${key} (${hex}) fell into forbidden OKLCH purple range`,
        );
      }

      const allTokens = getAllDesignSystemHexTokens();
      assert.ok(allTokens.length > 0);
      for (const token of allTokens) {
        assert.equal(
          isForbiddenPurpleOklch(token.hex),
          false,
          `Design token ${token.name} (${token.hex}) fell into forbidden OKLCH purple range`,
        );
      }
    });

    it('verifies zero Tailwind purple/indigo/violet classes, zero backdrop-blur on hub/modal, zero external Google Fonts URLs, and floating shadows + reduced motion CSS', () => {
      const files = [
        'src/components/ProjectHub.tsx',
        'src/components/DeleteProjectConfirmModal.tsx',
        'src/components/TopNav.tsx',
        'src/App.tsx',
        'src/lib/designTokens.ts',
        'src/index.css',
      ];

      for (const rel of files) {
        const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
        assert.doesNotMatch(
          content,
          /\b(?:indigo|violet|purple)-\d{2,3}\b/,
          `${rel} must not use indigo/violet/purple utility classes`,
        );
        assert.doesNotMatch(
          content,
          /fonts\.googleapis\.com|fonts\.gstatic\.com/i,
          `${rel} must not reference external Google Fonts`,
        );
      }

      const hubSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'src/components/ProjectHub.tsx'),
        'utf8',
      );
      const modalSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'src/components/DeleteProjectConfirmModal.tsx'),
        'utf8',
      );
      const cssSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'src/index.css'),
        'utf8',
      );

      assert.doesNotMatch(hubSrc, /backdrop-blur|backdrop-filter/i);
      assert.doesNotMatch(modalSrc, /backdrop-blur|backdrop-filter/i);
      assert.doesNotMatch(cssSrc, /\.fn-hub-[^{]*\{[^}]*backdrop-filter/i);

      assert.match(cssSrc, /\.fn-hub-float-card\s*\{[^}]*box-shadow:\s*0 10px 28px rgba\(17,\s*19,\s*24,\s*0\.08\)/s);
      assert.match(cssSrc, /\.fn-hub-cobalt-card\s*\{[^}]*box-shadow:\s*0 10px 28px rgba\(17,\s*19,\s*24,\s*0\.08\)/s);
      assert.match(
        cssSrc,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.fn-hub-float-card[\s\S]*\.fn-hub-cobalt-card[\s\S]*\}/,
      );
    });
  });
});
