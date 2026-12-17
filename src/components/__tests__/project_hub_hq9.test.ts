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
import {
  ProjectHub,
  filterHubProjects,
  formatEditorialProjectDescription,
  formatEditorialProjectTitle,
  formatNaturalProjectDate,
} from '../ProjectHub';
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

  describe('Suite 2 — ProjectHub Stitch V2 Dual-Mode SSR (welcome & projects, zh & en), Sanitization & filterHubProjects', () => {
    const noop = () => {};

    function assertNoForbiddenEditorialStrings(html: string, context: string) {
      const visibleText = html.replace(/<[^>]+>/g, ' ');
      const forbiddenPatterns: ReadonlyArray<{ label: string; rx: RegExp }> = [
        { label: '[FieldNotes]', rx: /\[FieldNotes(?:\s+Hub)?\]/ },
        { label: '[N Projects]', rx: /\[\d+\s*(?:Projects?|个项目)\]/ },
        { label: '(ALL)/(01)-(04)', rx: /\((?:ALL|0[1-4])\)/ },
        { label: 'Case #', rx: /Case\s*#|案例\s*#/i },
        { label: 'JSON', rx: /\bJSON\b/i },
        { label: 'PGlite', rx: /\bPGlite\b/i },
        { label: 'Local Blobs', rx: /\bLocal Blobs\b/i },
        { label: 'ZH data terms', rx: /节点|切片|实体/ },
        { label: 'EN data terms', rx: /\b(?:nodes|slices|entities)\b/i },
        { label: 'ISO timestamp', rx: /\b\d{4}-\d{2}-\d{2}\b/ },
        { label: 'zero metric dump', rx: /\b0\s*·\s*0\b/ },
        { label: 'monospace font class/name', rx: /font-mono|JetBrains Mono|SF Mono/i },
        {
          label: 'removed R1/R2 chrome',
          rx: /hub-cartographic-hero|hub-corner-star-|border-dashed|hub-stage-index-|hub-jump-stage-|hub-top-create-btn/,
        },
        { label: 'backdrop-filter', rx: /backdrop-blur|backdrop-filter/i },
      ];

      for (const { label, rx } of forbiddenPatterns) {
        assert.doesNotMatch(
          html,
          rx,
          `${context}: raw HTML must not contain ${label}`,
        );
        assert.doesNotMatch(
          visibleText,
          rx,
          `${context}: visible text must not contain ${label}`,
        );
      }
    }

    it('renders Stitch V2 /welcome Empty State with equal-edge container, hidden search, open header, + cobalt CTA, and single-arrow sample card in zh & en', () => {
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

        assertNoForbiddenEditorialStrings(html, `/welcome (${locale})`);

        assert.match(html, /data-testid="project-hub-view"/);
        assert.match(html, /data-hub-mode="empty"/);
        assert.match(html, /class="fn-hub-root"/);
        assert.match(html, /data-testid="project-hub-topbar"/);
        assert.match(html, /class="fn-hub-topbar-inner"/);
        assert.match(html, /data-testid="hub-brand-cover-btn"/);
        assert.doesNotMatch(html, /data-testid="hub-search-input"/);
        assert.match(html, /data-testid="hub-language-toggle-btn"/);
        assert.match(html, />中 \/ EN</);
        assert.match(html, /data-testid="hub-settings-btn"/);
        assert.match(
          html,
          locale === 'zh'
            ? /title="AI 设置 · AI 引擎 · 已就绪"/
            : /title="AI Settings · AI Engine · Ready"/,
        );
        assert.match(
          html,
          /data-testid="hub-settings-status-dot"[^>]*class="fn-hub-dot-ready"/,
        );

        assert.match(html, /data-testid="hub-meta-bar"/);
        assert.match(html, /class="fn-hub-diamond"/);
        assert.match(
          html,
          locale === 'zh' ? /暂无项目/ : /No projects yet/,
        );
        assert.doesNotMatch(html, /data-testid="hub-sort-pills"/);

        assert.match(html, /data-testid="hub-editorial-header"/);
        assert.match(
          html,
          locale === 'zh' ? /研究工作区/ : /Research Workspace/,
        );
        assert.match(
          html,
          locale === 'zh'
            ? /将文献、访谈与田野记录沉淀为可逐句溯源的研究档案。/
            : /Turn papers, interviews, and field records into source-grounded research dossiers\./,
        );

        // Dominant Royal Cobalt creation card uses + icon (NOT ↗)
        assert.match(html, /data-testid="hub-welcome-grid"/);
        assert.match(html, /data-testid="welcome-create-first-project-card"/);
        assert.match(html, /data-testid="welcome-cobalt-plus-icon"/);
        assert.match(html, /d="M10 4\.5v11M4\.5 10h11"/);
        assert.doesNotMatch(html, /M6 14L14 6/);
        assert.match(
          html,
          locale === 'zh' ? /创建第一个项目/ : /Create first project/,
        );
        assert.match(
          html,
          locale === 'zh'
            ? /导入文献、访谈或田野笔记，开始构建溯源档案。/
            : /Import papers, interviews, or field notes to build a source-grounded dossier\./,
        );

        // Right floating white sample card omits duplicate top-right ↗ arrow
        assert.match(html, /data-testid="welcome-sample-card"/);
        assert.match(html, locale === 'zh' ? /示例项目/ : /Sample project/);
        assert.match(
          html,
          locale === 'zh'
            ? /东巷夜间出行与照明审计/
            : /East Alley Nighttime Mobility &amp; Lighting Audit/,
        );
        assert.match(
          html,
          locale === 'zh'
            ? /预置多模态资料与完整报告样本。/
            : /Preloaded multimodal sources and full report sample\./,
        );
        assert.match(html, /<strong>5<\/strong>/);
        assert.match(html, /<strong>11<\/strong>/);
        assert.match(
          html,
          locale === 'zh' ? /浏览示例 →/ : /Explore sample →/,
        );
        assert.doesNotMatch(html, /fn-hub-arrow-up-right/);
      }
    });

    it('renders Stitch V2 /projects list mode with search, sort pills, sanitized cards, empty-desc omission, trailing + card, and clean create modal', () => {
      const activeSample = makeSampleProject({
        id: CASE_04_PROJECT_ID,
        isCase04Seed: true,
        isActive: true,
        title: CASE_DOSSIER_TITLE,
        description:
          'FieldNotes · 案例 #04：东巷夜间行人绕行、#07 号路灯持续熄灭与 R-04 壁挂继电箱故障审计。',
        activeStage: 'studio',
        sourceCount: 5,
        sliceCount: 11,
        createdAt: '2026-12-10T12:00:00.000Z',
        updatedAt: '2026-12-11T12:00:00.000Z',
      });
      const blankNewProject = makeSampleProject({
        id: 'proj-no-desc',
        title: '城市微气候与街谷通风实测',
        description: '   ',
        isActive: false,
        sourceCount: 0,
        sliceCount: 0,
        createdAt: '2026-12-11T12:00:00.000Z',
        updatedAt: '2026-12-11T12:00:00.000Z',
      });

      const listHtml = renderWithLocale(
        'zh',
        React.createElement(ProjectHub, {
          projects: [activeSample, blankNewProject],
          activeProjectId: activeSample.id,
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

      assertNoForbiddenEditorialStrings(listHtml, '/projects (zh)');

      assert.match(listHtml, /data-hub-mode="list"/);
      assert.match(listHtml, /data-testid="hub-search-input"/);
      assert.match(listHtml, /placeholder="搜索项目\.\.\."/);
      assert.match(listHtml, /共 2 个项目/);
      assert.match(listHtml, /data-testid="hub-sort-pills"/);
      assert.match(listHtml, /data-testid="hub-sort-recent"/);
      assert.match(listHtml, /最近更新/);
      assert.match(listHtml, /data-testid="hub-sort-name"/);
      assert.match(listHtml, /按名称/);
      assert.match(listHtml, /研究项目/);
      assert.match(listHtml, /点选卡片直接打开项目，或新建空白工作区。/);

      // Active sample card: recently opened + sample label + natural date + active arrow + sanitized title/desc
      assert.match(listHtml, /data-testid="hub-project-card-case-04-east-alley"/);
      assert.match(listHtml, /最近打开/);
      assert.match(listHtml, /示例项目/);
      assert.match(listHtml, /12月11日更新/);
      assert.match(
        listHtml,
        /data-testid="hub-card-open-arrow-case-04-east-alley" class="fn-hub-arrow-up-right is-active"/,
      );
      assert.match(listHtml, /东巷夜间出行与照明审计/);
      assert.match(listHtml, /#07 号路灯持续熄灭/);
      assert.match(listHtml, /<strong>5<\/strong> 份资料/);
      assert.match(listHtml, /<strong>11<\/strong> 条摘录/);
      assert.match(
        listHtml,
        /data-testid="hub-export-project-case-04-east-alley"[^>]*title="导出备份"/,
      );

      // Blank new project card: natural created date, empty sources copy, and omitted description element
      assert.match(listHtml, /data-testid="hub-project-card-proj-no-desc"/);
      assert.match(listHtml, /12月11日创建/);
      assert.match(listHtml, /暂无资料/);
      assert.doesNotMatch(listHtml, /data-testid="hub-project-desc-proj-no-desc"/);

      // Trailing Royal Cobalt New Project card uses + icon and helper subtitle
      assert.match(listHtml, /data-testid="hub-create-project-card"/);
      assert.match(listHtml, /data-testid="list-cobalt-plus-icon"/);
      assert.match(listHtml, /新建项目/);
      assert.match(listHtml, /新建空白工作区，导入文献或田野记录。/);

      // Single-project state preserves enabled delete button and singular EN/ZH label
      const singleEnHtml = renderWithLocale(
        'en',
        React.createElement(ProjectHub, {
          projects: [blankNewProject],
          activeProjectId: null,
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

      assertNoForbiddenEditorialStrings(singleEnHtml, '/projects single + modal (en)');
      assert.match(singleEnHtml, /1 Project/);
      assert.match(singleEnHtml, /Recently updated/);
      assert.match(singleEnHtml, /placeholder="Search projects\.\.\."/);
      assert.match(singleEnHtml, />Projects</);
      assert.match(
        singleEnHtml,
        /Select a project to open, or start a blank workspace\./,
      );
      assert.match(singleEnHtml, /Created Dec 11/);
      assert.match(singleEnHtml, /No sources yet/);
      assert.doesNotMatch(singleEnHtml, /fn-hub-card-desc/);
      assert.match(singleEnHtml, /New project/);
      assert.match(
        singleEnHtml,
        /Start a blank workspace for papers or field records\./,
      );
      assert.match(singleEnHtml, /data-testid="hub-create-project-modal"/);
      assert.match(singleEnHtml, /data-testid="hub-create-project-input"/);
      assert.match(singleEnHtml, /data-testid="hub-create-project-desc"/);
      assert.match(singleEnHtml, /data-testid="hub-create-project-cancel"/);
      assert.match(singleEnHtml, /data-testid="hub-create-project-submit"/);

      const delMatch = singleEnHtml.match(
        /<button[^>]*data-testid="hub-delete-project-proj-no-desc"[^>]*>/,
      );
      assert.ok(delMatch, 'Expected delete button for single project');
      assert.doesNotMatch(delMatch[0], /\sdisabled(?:=|\s|>)/);
    });

    it('sanitizes editorial titles/descriptions, formats natural dates, and filters/sorts in filterHubProjects', () => {
      assert.equal(
        formatEditorialProjectTitle('案例 #04 · 东巷夜间出行与照明审计', false),
        '东巷夜间出行与照明审计',
      );
      assert.equal(
        formatEditorialProjectTitle(
          'Case #04 · East Alley Nighttime Mobility & Lighting Audit',
          true,
        ),
        'East Alley Nighttime Mobility & Lighting Audit',
      );
      assert.equal(
        formatEditorialProjectTitle('Streetlamp #07 Outage Study', true),
        'Streetlamp #07 Outage Study',
      );
      assert.equal(
        formatEditorialProjectDescription(
          'FieldNotes · Case #04: East Alley nighttime pedestrian detours and unlit Streetlamp #07.',
        ),
        'East Alley nighttime pedestrian detours and unlit Streetlamp #07.',
      );
      assert.equal(formatEditorialProjectDescription('   '), '');

      assert.equal(
        formatNaturalProjectDate(
          {
            createdAt: '2026-12-10T12:00:00.000Z',
            updatedAt: '2026-12-11T12:00:00.000Z',
            sourceCount: 6,
            sliceCount: 252,
          },
          false,
        ),
        '12月11日更新',
      );
      assert.equal(
        formatNaturalProjectDate(
          {
            createdAt: '2026-12-11T12:00:00.000Z',
            updatedAt: '2026-12-11T12:00:00.000Z',
            sourceCount: 0,
            sliceCount: 0,
          },
          true,
        ),
        'Created Dec 11',
      );

      const pOlderAlpha = makeSampleProject({
        id: 'p-1',
        title: 'Alpha Substation',
        description: 'Acoustic telemetry field notes',
        updatedAt: '2026-12-09T12:00:00.000Z',
      });
      const pNewerBeta = makeSampleProject({
        id: 'p-2',
        title: 'Beta Transformer Graph',
        description: 'Thermal anomalies across six stations',
        caseDossierTitle: 'CASE #04',
        updatedAt: '2026-12-11T12:00:00.000Z',
      });
      const list = [pOlderAlpha, pNewerBeta];

      assert.deepEqual(
        filterHubProjects(list, '', 'recent', true).map((p) => p.id),
        ['p-2', 'p-1'],
      );
      assert.deepEqual(
        filterHubProjects(list, '', 'name', true).map((p) => p.id),
        ['p-1', 'p-2'],
      );
      assert.deepEqual(
        filterHubProjects(list, 'ACOUSTIC', 'recent', true).map((p) => p.id),
        ['p-1'],
      );
      assert.deepEqual(
        filterHubProjects(list, 'nonexistent', 'recent', true),
        [],
      );
    });
  });

  describe('Suite 3 — DeleteProjectConfirmModal, TopNav Hub Entry, Session View Memory & Case #04 EN', () => {
    it('renders concise DeleteProjectConfirmModal prompt in zh & en with sanitized title and returns empty when closed', () => {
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
          /此操作将永久删除|permanently deletes all sources|font-mono|JetBrains Mono/i,
        );

        const lastHtml = renderWithLocale(
          locale,
          React.createElement(DeleteProjectConfirmModal, {
            open: true,
            projectTitle:
              locale === 'zh'
                ? '案例 #04 · 东巷夜间出行与照明审计'
                : 'Case #04 · East Alley Nighttime Mobility & Lighting Audit',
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
        assert.doesNotMatch(lastHtml, /Case\s*#|案例\s*#/i);
        assert.match(
          lastHtml,
          locale === 'zh'
            ? /「东巷夜间出行与照明审计」/
            : /(?:&quot;|")East Alley Nighttime Mobility &amp; Lighting Audit(?:&quot;|")/,
        );
        assert.match(lastHtml, /bg-\[var\(--danger\)\]/);
        assert.match(lastHtml, /hover:bg-\[var\(--danger-hover\)\]/);
        assert.match(
          lastHtml,
          locale === 'zh'
            ? /删除后无法恢复，并将返回欢迎页。/
            : /This cannot be undone and will return to the welcome page\./,
        );
        assert.doesNotMatch(lastHtml, /backdrop-blur|font-mono|JetBrains Mono/i);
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

    it('verifies cross-view topbar rail parity (full-width 24px horizontal padding while main content stays max-width 1120px with 48px padding)', () => {
      const cssSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/index.css'), 'utf8');
      assert.match(
        cssSrc,
        /\.fn-hub-topbar-inner\s*\{[^}]*width:\s*100%;[^}]*padding:\s*0\s+24px;[^}]*height:\s*52px;/s,
      );
      assert.match(
        cssSrc,
        /\.fn-hub-wrap\s*\{[^}]*max-width:\s*1120px;[^}]*padding:\s*0\s+48px;/s,
      );
      assert.doesNotMatch(cssSrc, /\.fn-hub-topbar-inner[^}]*max-width:\s*1120px/s);
    });

    it('verifies zero Tailwind purple/indigo/violet classes, zero backdrop-blur on hub/modal, zero monospace on hub/modal, zero external Google Fonts URLs, Stitch V2 layout CSS, and reduced motion CSS', () => {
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
      assert.doesNotMatch(hubSrc, /font-mono|JetBrains Mono|SF Mono/i);
      assert.doesNotMatch(modalSrc, /font-mono|JetBrains Mono|SF Mono/i);
      assert.doesNotMatch(cssSrc, /\.fn-hub-[^{]*\{[^}]*backdrop-filter/i);

      assert.match(cssSrc, /\.fn-hub-wrap\s*\{[^}]*max-width:\s*1120px;[^}]*padding:\s*0 48px;/s);
      assert.match(cssSrc, /\.fn-hub-topbar\s*\{[^}]*height:\s*52px;/s);
      assert.match(cssSrc, /:root\s*\{[\s\S]*--success:\s*#16a34a;/s);
      assert.match(cssSrc, /:root\s*\{[\s\S]*--shadow-card:\s*0 10px 28px rgba\(17,\s*19,\s*24,\s*0\.08\);/s);
      assert.match(cssSrc, /:root\s*\{[\s\S]*--cobalt-card-shadow:\s*0 10px 28px rgba\(17,\s*19,\s*24,\s*0\.14\)/s);
      assert.match(cssSrc, /\.fn-hub-dot-ready\s*\{[^}]*width:\s*7px;[^}]*height:\s*7px;[^}]*background-color:\s*var\(--success\);/s);
      assert.match(cssSrc, /\.fn-hub-float-card\s*\{[^}]*box-shadow:\s*var\(--shadow-card\);/s);
      assert.match(cssSrc, /\.fn-hub-cobalt-card\s*\{[^}]*box-shadow:\s*var\(--cobalt-card-shadow\);/s);
      assert.match(
        cssSrc,
        /@media\s*\(max-width:\s*1023px\)\s*\{[\s\S]*\.fn-hub-topbar-inner[\s\S]*\.fn-hub-brand[\s\S]*\.fn-hub-ctrl-btn/,
      );
      assert.match(
        cssSrc,
        /@media\s*\(max-width:\s*820px\)\s*\{[\s\S]*\.fn-hub-wrap\s*\{\s*padding:\s*0 24px;/,
      );
      assert.match(
        cssSrc,
        /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*\.fn-hub-search\s*\{[\s\S]*width:\s*78px;/,
      );
      assert.match(
        cssSrc,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.fn-hub-float-card[\s\S]*\.fn-hub-cobalt-card[\s\S]*\}/,
      );
      const controlsSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'src/components/TopBarControls.tsx'),
        'utf8',
      );
      assert.doesNotMatch(
        controlsSrc,
        /<span[^>]*hidden lg:inline[^>]*>\s*\{isEn \? 'AI Settings' : 'AI 设置'\}/,
        'AI Settings / AI 设置 text must stay visible on mobile & tablet viewports',
      );
    });
  });

  describe('Suite 5 — Governance Docs & Curated Stitch Skills Sync', () => {
    it('syncs authoritative DESIGN.md, .agents/rules/frontend-layout.md, and strictly the 9 curated Stitch skills without taste-design', () => {
      const designMdPath = path.join(REPO_ROOT, 'DESIGN.md');
      assert.equal(fs.existsSync(designMdPath), true, 'DESIGN.md must exist at repo root');
      const designMd = fs.readFileSync(designMdPath, 'utf8');
      assert.match(designMd, /\*\*Project ID:\*\*\s*7375648118877068122/);
      assert.match(designMd, /Strict Zero Monospace UI Rule/);

      const rulePath = path.join(REPO_ROOT, '.agents', 'rules', 'frontend-layout.md');
      assert.equal(fs.existsSync(rulePath), true, '.agents/rules/frontend-layout.md must exist');
      const ruleMd = fs.readFileSync(rulePath, 'utf8');
      assert.match(ruleMd, /FieldNotes Frontend Layout & UX Rules/);
      assert.match(ruleMd, /`taste-design` is intentionally excluded/);

      const expectedSkills = [
        'code-to-design',
        'design-md',
        'enhance-prompt',
        'extract-design-md',
        'extract-static-html',
        'generate-design',
        'manage-design-system',
        'react-components',
        'upload-to-stitch',
      ];
      const skillsDir = path.join(REPO_ROOT, '.agents', 'skills');
      assert.equal(fs.existsSync(skillsDir), true, '.agents/skills must exist');
      const actualDirs = fs
        .readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      assert.deepEqual(actualDirs, expectedSkills);

      for (const skillName of expectedSkills) {
        const skillMd = path.join(skillsDir, skillName, 'SKILL.md');
        assert.equal(
          fs.existsSync(skillMd),
          true,
          `Missing SKILL.md for synced Stitch skill ${skillName}`,
        );
      }

      assert.equal(
        fs.existsSync(path.join(skillsDir, 'taste-design')),
        false,
        '.agents/skills/taste-design must strictly NOT exist',
      );
    });
  });
});

