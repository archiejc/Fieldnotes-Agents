import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ProjectSummary,
  WorkspaceDirScanImportResponse,
} from '../../domain/apiTypes';
import {
  retainProjectFolder,
  formatShortFolderName,
  getDesktopProjectFolderBridge,
  isDesktopProjectFolderAvailable,
  isWorkspaceDirDisconnected,
  type DesktopProjectFolderBridge,
} from '../../domain/desktopProjectFolder';
import { LocaleProvider, type AppLocale } from '../../domain/i18n';
import { ThemeProvider } from '../../domain/theme';
import { ProjectHub } from '../ProjectHub';
import { TopNav } from '../TopNav';
import { WorkspaceDirScanModal } from '../WorkspaceDirScanModal';

const noop = () => {};
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'proj-ws-01',
    title: 'Harbor Acoustics Study',
    description: 'Nighttime field recordings and harbor lighting observations.',
    caseDossierTitle: 'HARBOR ACOUSTICS',
    isCase04Seed: false,
    isActive: true,
    activeStage: 'sources',
    sourceCount: 3,
    sliceCount: 9,
    nodeCount: 4,
    edgeCount: 3,
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    ...overrides,
  };
}

function makeScanResponse(
  overrides: Partial<WorkspaceDirScanImportResponse> = {},
): WorkspaceDirScanImportResponse {
  return {
    mode: 'preview',
    projectId: 'proj-ws-01',
    workspaceDir: '/Users/researcher/Documents/HarborStudy',
    workspaceDirStatus: {
      state: 'connected',
      path: '/Users/researcher/Documents/HarborStudy',
      accessible: true,
      writable: true,
      lastSyncedAt: '2026-12-11T10:00:00.000Z',
      error: null,
    },
    candidates: [
      {
        relativePath: 'interviews/dock_manager.md',
        filename: 'dock_manager.md',
        sizeBytes: 4096,
        modality: 'document',
        status: 'new',
      },
      {
        relativePath: 'photos/pier_lamp.png',
        filename: 'pier_lamp.png',
        sizeBytes: 245760,
        modality: 'image',
        status: 'new',
      },
      {
        relativePath: 'sources/existing_note.md',
        filename: 'existing_note.md',
        sizeBytes: 1024,
        modality: 'document',
        status: 'duplicate',
      },
      {
        relativePath: 'misc/temp.exe',
        filename: 'temp.exe',
        sizeBytes: 2048,
        modality: null,
        status: 'unsupported',
      },
    ],
    counts: {
      newCount: 2,
      duplicateCount: 1,
      skippedCount: 1,
      excludedSelfMirrorCount: 2,
    },
    ...overrides,
  };
}

function renderWithProviders(locale: AppLocale, node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(ThemeProvider, {
      initialMode: 'light',
      initialSystemDark: false,
      children: React.createElement(LocaleProvider, {
        locale,
        setLocale: noop,
        children: node,
      }),
    }),
  );
}

describe('hq23 — Project Workspace Dir Mirror UI & Desktop Gating', () => {
  it('1. desktopProjectFolder helpers validate bridge shape, gating flags, and short folder names', () => {
    const validBridge: DesktopProjectFolderBridge = {
      selectDirectory: async () => ({ canceled: true, path: null }),
      openDirectory: async () => ({ ok: true }),
    };

    assert.equal(getDesktopProjectFolderBridge(null), null);
    assert.equal(getDesktopProjectFolderBridge({}), null);
    assert.equal(
      getDesktopProjectFolderBridge({ fieldnotesDesktop: { isDesktop: false, projectFolder: validBridge } }),
      null,
    );
    assert.equal(
      getDesktopProjectFolderBridge({
        fieldnotesDesktop: { isDesktop: true, projectFolder: { selectDirectory: validBridge.selectDirectory } },
      }),
      null,
    );
    const desktopWin = { fieldnotesDesktop: { isDesktop: true, projectFolder: validBridge } };
    assert.equal(getDesktopProjectFolderBridge(desktopWin), validBridge);

    assert.equal(isDesktopProjectFolderAvailable({ win: {} }), false);
    assert.equal(isDesktopProjectFolderAvailable({ win: desktopWin }), true);
    assert.equal(isDesktopProjectFolderAvailable({ win: desktopWin, offline: true }), false);
    assert.equal(isDesktopProjectFolderAvailable({ win: desktopWin, cloudAuthEnabled: true }), false);

    assert.equal(formatShortFolderName('/Users/alice/FieldNotes/HarborStudy/'), 'HarborStudy');
    assert.equal(formatShortFolderName('C:\\Users\\alice\\Research\\SiteA\\'), 'SiteA');
    assert.equal(formatShortFolderName(null), '');
    assert.equal(formatShortFolderName('   '), '');

    assert.equal(isWorkspaceDirDisconnected({ state: 'missing' }), true);
    assert.equal(isWorkspaceDirDisconnected({ state: 'unwritable' }), true);
    assert.equal(isWorkspaceDirDisconnected({ state: 'connected' }), false);
    assert.equal(isWorkspaceDirDisconnected({ state: 'unbound' }), false);
    assert.equal(isWorkspaceDirDisconnected(undefined), false);
  });

  it('2. Web/Cloud mode renders ZERO folder paths, ZERO folder buttons, and ZERO workspace-dir testids', () => {
    const boundProj = makeProject({
      workspaceDir: '/Users/researcher/SecretLocalFolder/HarborStudy',
      workspaceDirStatus: {
        state: 'missing',
        path: '/Users/researcher/SecretLocalFolder/HarborStudy',
        accessible: false,
        writable: false,
        lastSyncedAt: '2026-12-10T08:00:00.000Z',
        error: 'Directory not found',
      },
    });

    const hubHtml = renderWithProviders(
      'en',
      React.createElement(ProjectHub, {
        projects: [boundProj],
        activeProjectId: boundProj.id,
        defaultCreateModalOpen: true,
        desktopFolderAvailable: false,
        onOpenProject: noop,
        onCreateProject: noop,
        onRequestDeleteProject: noop,
        onExportProject: noop,
        onLoadSampleCase04: noop,
        onOpenModelSetup: noop,
        onReturnToCover: noop,
      }),
    );

    assert.doesNotMatch(hubHtml, /hub-create-workspace-dir-/);
    assert.doesNotMatch(hubHtml, /hub-project-folder-status-/);
    assert.doesNotMatch(hubHtml, /hub-open-folder-/);
    assert.doesNotMatch(hubHtml, /hub-scan-folder-/);
    assert.doesNotMatch(hubHtml, /hub-relocate-folder-/);
    assert.doesNotMatch(hubHtml, /SecretLocalFolder/);

    const topNavHtml = renderWithProviders(
      'zh',
      React.createElement(TopNav, {
        stage: 'sources',
        projects: [boundProj],
        activeProjectId: boundProj.id,
        activeProjectTitle: boundProj.title,
        activeWorkspaceDir: boundProj.workspaceDir,
        activeWorkspaceDirStatus: boundProj.workspaceDirStatus,
        desktopFolderAvailable: false,
        defaultProjectMenuOpen: true,
        onSelectStage: noop,
        onOpenAddSource: noop,
        onOpenModelSetup: noop,
        onReturnToHub: noop,
        onReturnToCover: noop,
      }),
    );

    assert.doesNotMatch(topNavHtml, /project-folder-section/);
    assert.doesNotMatch(topNavHtml, /project-folder-/);
    assert.doesNotMatch(topNavHtml, /SecretLocalFolder/);
  });

  it('3. Desktop mode renders Create Modal folder section & hint cleanly in ZH & EN', () => {
    for (const locale of ['zh', 'en'] as const) {
      const html = renderWithProviders(
        locale,
        React.createElement(ProjectHub, {
          projects: [makeProject()],
          activeProjectId: 'proj-ws-01',
          defaultCreateModalOpen: true,
          desktopFolderAvailable: true,
          onSelectWorkspaceDirectory: async () => '/Users/alice/Research',
          onOpenProject: noop,
          onCreateProject: noop,
          onRequestDeleteProject: noop,
          onExportProject: noop,
          onLoadSampleCase04: noop,
          onOpenModelSetup: noop,
          onReturnToCover: noop,
        }),
      );

      assert.match(html, /data-testid="hub-create-workspace-dir-section"/);
      assert.match(html, /data-testid="hub-create-workspace-dir-select-btn"/);
      assert.match(html, /data-testid="hub-create-workspace-dir-path"/);
      assert.match(html, /data-testid="hub-create-workspace-dir-hint"/);
      assert.ok(
        html.includes(
          locale === 'en'
            ? 'Project folder (optional)'
            : '本地项目文件夹（可选）',
        ),
      );
      assert.ok(
        html.includes(
          locale === 'en'
            ? 'core project data stays safely inside FieldNotes.'
            : '项目核心数据仍安全保存在 FieldNotes 中。',
        ),
      );
      assert.doesNotMatch(html, /font-mono|PGlite|\bJSON\b|SHA-256|manifest/i);
    }
  });

  it('4. Desktop mode renders connected & disconnected card states with quiet footer icons and no nested bordered boxes', () => {
    const connected = makeProject({
      id: 'proj-conn',
      title: 'Connected Study',
      workspaceDir: '/Users/alice/FieldNotes/ConnectedStudy',
      workspaceDirStatus: {
        state: 'connected',
        path: '/Users/alice/FieldNotes/ConnectedStudy',
        accessible: true,
        writable: true,
        lastSyncedAt: '2026-12-11T10:00:00.000Z',
        error: null,
      },
    });
    const missing = makeProject({
      id: 'proj-miss',
      title: 'Missing Folder Study',
      workspaceDir: '/Users/alice/FieldNotes/MovedFolder',
      workspaceDirStatus: {
        state: 'missing',
        path: '/Users/alice/FieldNotes/MovedFolder',
        accessible: false,
        writable: false,
        lastSyncedAt: '2026-12-10T10:00:00.000Z',
        error: 'Folder missing',
      },
    });
    const unbound = makeProject({
      id: 'proj-unbound',
      title: 'Unbound Study',
      workspaceDir: null,
      workspaceDirStatus: {
        state: 'unbound',
        path: null,
        accessible: false,
        writable: false,
        lastSyncedAt: null,
        error: null,
      },
    });

    const zhHtml = renderWithProviders(
      'zh',
      React.createElement(ProjectHub, {
        projects: [connected, missing, unbound],
        activeProjectId: connected.id,
        desktopFolderAvailable: true,
        onOpenProject: noop,
        onCreateProject: noop,
        onRequestDeleteProject: noop,
        onExportProject: noop,
        onLoadSampleCase04: noop,
        onOpenModelSetup: noop,
        onReturnToCover: noop,
      }),
    );

    assert.match(zhHtml, /data-testid="hub-project-folder-status-proj-conn"/);
    assert.ok(zhHtml.includes('ConnectedStudy'));
    assert.match(zhHtml, /data-testid="hub-open-folder-proj-conn"/);
    assert.match(zhHtml, /data-testid="hub-scan-folder-proj-conn"/);
    assert.match(zhHtml, /data-testid="hub-relocate-folder-proj-conn"/);

    assert.match(zhHtml, /data-testid="hub-project-folder-status-proj-miss"/);
    assert.ok(zhHtml.includes('文件夹未连接，可重新定位'));
    assert.match(zhHtml, /fn-hub-folder-line is-disconnected/);
    assert.doesNotMatch(zhHtml, /data-testid="hub-open-folder-proj-miss"/);
    assert.doesNotMatch(zhHtml, /data-testid="hub-scan-folder-proj-miss"/);
    assert.match(zhHtml, /data-testid="hub-relocate-folder-proj-miss"[^>]*fn-hub-icon-btn--tension/);

    assert.doesNotMatch(zhHtml, /data-testid="hub-project-folder-status-proj-unbound"/);
    assert.match(zhHtml, /data-testid="hub-relocate-folder-proj-unbound"/);
    assert.doesNotMatch(zhHtml, /font-mono|backdrop-blur|rounded-full/);
  });

  it('5. TopNav project switcher menu renders desktop folder actions while preserving 52px bar and single solid CTA', () => {
    const connected = makeProject({
      workspaceDir: '/Users/alice/Documents/HarborStudy',
      workspaceDirStatus: {
        state: 'connected',
        path: '/Users/alice/Documents/HarborStudy',
        accessible: true,
        writable: true,
        lastSyncedAt: '2026-12-11T10:00:00.000Z',
        error: null,
      },
    });
    const disconnected = makeProject({
      workspaceDir: '/Users/alice/Documents/OldHarborStudy',
      workspaceDirStatus: {
        state: 'missing',
        path: '/Users/alice/Documents/OldHarborStudy',
        accessible: false,
        writable: false,
        lastSyncedAt: null,
        error: 'missing',
      },
    });

    const connHtml = renderWithProviders(
      'zh',
      React.createElement(TopNav, {
        stage: 'sources',
        projects: [connected],
        activeProjectId: connected.id,
        activeProjectTitle: connected.title,
        desktopFolderAvailable: true,
        defaultProjectMenuOpen: true,
        onSelectStage: noop,
        onOpenAddSource: noop,
        onOpenModelSetup: noop,
        onReturnToHub: noop,
        onReturnToCover: noop,
      }),
    );

    assert.match(connHtml, /h-\[52px\]/);
    assert.match(connHtml, /data-testid="project-folder-section"/);
    assert.match(connHtml, /data-testid="project-folder-open-btn"/);
    assert.match(connHtml, /data-testid="project-folder-scan-btn"/);
    assert.match(connHtml, /data-testid="project-folder-relocate-btn"/);
    assert.match(connHtml, /data-testid="project-folder-unbind-btn"/);
    assert.equal((connHtml.match(/<button[^>]*bg-\[var\(--accent\)\]/g) ?? []).length, 1);

    const discHtml = renderWithProviders(
      'en',
      React.createElement(TopNav, {
        stage: 'sources',
        projects: [disconnected],
        activeProjectId: disconnected.id,
        activeProjectTitle: disconnected.title,
        desktopFolderAvailable: true,
        defaultProjectMenuOpen: true,
        onSelectStage: noop,
        onOpenAddSource: noop,
        onOpenModelSetup: noop,
        onReturnToHub: noop,
        onReturnToCover: noop,
      }),
    );

    assert.match(discHtml, /data-testid="project-folder-section"/);
    assert.ok(discHtml.includes('Folder disconnected'));
    assert.doesNotMatch(discHtml, /data-testid="project-folder-open-btn"/);
    assert.match(discHtml, /data-testid="project-folder-relocate-btn"/);
    assert.match(discHtml, /data-testid="project-folder-unbind-btn"/);
    assert.equal((discHtml.match(/<button[^>]*bg-\[var\(--accent\)\]/g) ?? []).length, 1);
  });

  it('6. WorkspaceDirScanModal renders new candidates, duplicate copy, and neutral disabled state when 0 selected', () => {
    const scanResult = makeScanResponse();

    const htmlSelected = renderWithProviders(
      'en',
      React.createElement(WorkspaceDirScanModal, {
        open: true,
        locale: 'en',
        projectId: 'proj-ws-01',
        projectTitle: 'Harbor Study',
        workspaceDir: scanResult.workspaceDir,
        scanResult,
        onClose: noop,
        onConfirmImport: noop,
      }),
    );

    assert.match(htmlSelected, /data-testid="workspace-dir-scan-modal"/);
    assert.match(htmlSelected, /data-testid="workspace-dir-scan-summary"/);
    assert.equal((htmlSelected.match(/data-testid="workspace-dir-scan-item"/g) ?? []).length, 2);
    assert.ok(htmlSelected.includes('dock_manager.md'));
    assert.ok(htmlSelected.includes('pier_lamp.png'));
    assert.match(htmlSelected, /data-testid="workspace-dir-scan-duplicate"/);
    assert.ok(htmlSelected.includes('Already in project'));
    assert.ok(htmlSelected.includes('Import selected (2)'));
    assert.equal((htmlSelected.match(/bg-\[var\(--accent\)\]/g) ?? []).length, 1);

    const htmlZero = renderWithProviders(
      'zh',
      React.createElement(WorkspaceDirScanModal, {
        open: true,
        locale: 'zh',
        projectId: 'proj-ws-01',
        workspaceDir: scanResult.workspaceDir,
        scanResult,
        initialSelectedPaths: [],
        onClose: noop,
        onConfirmImport: noop,
      }),
    );

    assert.ok(htmlZero.includes('已导入相同内容'));
    const importBtnMatch = htmlZero.match(
      /<button[^>]*data-testid="workspace-dir-scan-import-btn"[^>]*>/,
    );
    assert.ok(importBtnMatch, 'Expected import button');
    assert.match(importBtnMatch[0], /\sdisabled=""/);
    assert.match(importBtnMatch[0], /disabled:bg-\[var\(--disabled-bg\)\]/);
    assert.match(importBtnMatch[0], /disabled:opacity-100/);
    assert.doesNotMatch(htmlZero, /font-mono|backdrop-blur|rounded-full/);
  });

  it('7. DESIGN.md static audit on hq23 UI files: zero purple, zero font-mono, zero backdrop-filter, zero rounded-full buttons, zero external fonts', () => {
    const files = [
      'src/domain/desktopProjectFolder.ts',
      'src/components/ProjectHub.tsx',
      'src/components/TopNav.tsx',
      'src/components/WorkspaceDirScanModal.tsx',
      'src/App.tsx',
    ];

    for (const rel of files) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /\b(?:indigo|violet|purple)-\d{2,3}\b/, `${rel}: forbidden purple class`);
      assert.doesNotMatch(src, /\bfont-mono\b/, `${rel}: forbidden font-mono`);
      assert.doesNotMatch(src, /backdrop-(?:filter|blur)/i, `${rel}: forbidden backdrop-filter`);
      assert.doesNotMatch(src, /fonts\.googleapis\.com|fonts\.gstatic\.com/i, `${rel}: external font link`);
      assert.doesNotMatch(src, /disabled:opacity-(?!100\b)\d+/, `${rel}: low disabled opacity`);
      assert.doesNotMatch(src, /text-\[var\(--(?:success|danger|tension)\)\]/, `${rel}: non-text semantic token`);
    }

    const scanModalSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/WorkspaceDirScanModal.tsx'),
      'utf8',
    );
    assert.doesNotMatch(scanModalSrc, /\brounded-full\b/, 'WorkspaceDirScanModal must not use rounded-full');
  });
});

it('keeps the current folder across partial workspace updates but respects unlink and project changes', () => {
  const prev = { projectId: 'a', workspaceDir: '/study', workspaceDirStatus: {
    state: 'connected' as const, accessible: true, writable: true, path: '/study', lastSyncedAt: null,
  } };
  assert.deepEqual(retainProjectFolder(prev, { projectId: 'a' }), prev);
  const unlinked = { projectId: 'a', workspaceDir: null };
  assert.deepEqual(retainProjectFolder(prev, unlinked), unlinked);
  assert.deepEqual(retainProjectFolder(prev, { projectId: 'b' }), { projectId: 'b' });
});
