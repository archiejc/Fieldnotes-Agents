import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Folder, FolderInput, FolderOpen, FolderSync, Lock, Plus, Search, Users, X } from 'lucide-react';
import type { ModelOnboardingStatus, ProjectSummary, ProjectVisibility } from '../domain/apiTypes';
import { isCase04ProjectId } from '../domain/case04Ids';
import { CASE_DOSSIER_TITLE, INITIAL_SLICES, INITIAL_SOURCES, type StageId } from '../domain/data';
import { CASE_04_EN_PROJECT_TITLE } from '../domain/case04En';
import { formatShortFolderName, isDesktopProjectFolderAvailable, isWorkspaceDirDisconnected } from '../domain/desktopProjectFolder';
import { formatEditorialProjectDescription, formatEditorialProjectTitle, useLocale } from '../domain/i18n';
import { useCloudAuth } from '../auth/CloudAuthContext';
import { TopBarControls } from './TopBarControls';

export { formatEditorialProjectDescription, formatEditorialProjectTitle };

export type HubSortMode = 'recent' | 'name';

export interface ProjectHubProps {
  projects: ReadonlyArray<ProjectSummary>;
  activeProjectId: string | null;
  offline?: boolean;
  modelConfigured?: boolean;
  modelStatus?: ModelOnboardingStatus | null;
  busy?: boolean;
  defaultCreateModalOpen?: boolean;
  desktopFolderAvailable?: boolean;
  onSelectWorkspaceDirectory?: (defaultPath?: string) => Promise<string | null>;
  onOpenProjectFolder?: (project: ProjectSummary) => void | Promise<void>;
  onScanImportProjectFolder?: (project: ProjectSummary) => void | Promise<void>;
  onRelocateProjectFolder?: (project: ProjectSummary) => void | Promise<void>;
  onOpenProject: (projectId: string, stage?: StageId) => void | Promise<void>;
  onCreateProject: (title: string, description?: string, workspaceDir?: string | null) => void | Promise<boolean | string | void>;
  onRequestDeleteProject: (projectId: string) => void;
  onExportProject: (projectId: string) => void | Promise<void>;
  onToggleProjectVisibility?: (projectId: string, nextVisibility: ProjectVisibility) => void | Promise<void>;
  onLoadSampleCase04: () => void | Promise<void>;
  onOpenModelSetup: () => void;
  onReturnToCover: () => void;
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const MODAL_FIELD_CLS = 'w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--ink)]'
  + ' placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]';
const MODAL_BTN_BASE = 'h-[36px] px-4 rounded-[6px] text-[13px] transition-colors cursor-pointer disabled:bg-[var(--disabled-bg)]'
  + ' disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';
const MODAL_LBL_CLS = 'block text-[12.5px] font-medium text-[var(--ink-body)]';
const isSampleProject = (p: ProjectSummary) => p.isCase04Seed || isCase04ProjectId(p.id);
const stopClick = (fn: () => void) => (e: React.MouseEvent) => {
  e.stopPropagation();
  fn();
};
const HubIconBtn = ({
  testId, cls = 'fn-hub-icon-btn', title, label, disabled, onClick, children,
}: {
  testId: string;
  cls?: string;
  title: string;
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) => (
  <button type="button" data-testid={testId} className={cls} title={title} aria-label={label} disabled={disabled} onClick={stopClick(onClick)}>
    {children}
  </button>);
const plural = (n: number, enOne: string, enMany: string, zhUnit: string, isEn: boolean) =>
  isEn ? (n === 1 ? enOne : enMany) : zhUnit;

export function formatNaturalProjectDate(
  proj: Pick<ProjectSummary, 'createdAt' | 'updatedAt' | 'sourceCount' | 'sliceCount'>,
  isEn: boolean,
): string {
  const isNew = (proj.sourceCount ?? 0) === 0 && (proj.sliceCount ?? 0) === 0 && (!proj.updatedAt || !proj.createdAt || proj.updatedAt === proj.createdAt);
  const iso = isNew ? proj.createdAt || proj.updatedAt : proj.updatedAt || proj.createdAt;
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return isNew ? (isEn ? 'Created recently' : '近期创建') : (isEn ? 'Updated recently' : '近期更新');
  const m = d.getMonth() + 1, day = d.getDate();
  return isEn ? `${isNew ? 'Created' : 'Updated'} ${EN_MONTHS[m - 1] ?? m} ${day}` : `${m}月${day}日${isNew ? '创建' : '更新'}`;
}

export function filterHubProjects(
  projects: ReadonlyArray<ProjectSummary>,
  query: string,
  sortMode: HubSortMode = 'recent',
  isEn = false,
): ProjectSummary[] {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? projects.filter((p) => {
        const sample = isSampleProject(p);
        const hay = [
          p.title, formatEditorialProjectTitle(p.title, isEn, sample),
          p.description ?? '', formatEditorialProjectDescription(p.description, sample), p.caseDossierTitle ?? '',
        ].join(' ').toLowerCase();
        return hay.includes(q);
      })
    : [...projects];

  return filtered.sort((a, b) => {
    if (sortMode === 'name') {
      return formatEditorialProjectTitle(a.title, isEn, isSampleProject(a)).localeCompare(
        formatEditorialProjectTitle(b.title, isEn, isSampleProject(b)),
        isEn ? 'en' : 'zh-Hans-CN',
        { numeric: true, sensitivity: 'base' },);
    }
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    return tb !== ta ? tb - ta : (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0);
  });
}

const PlusIcon = ({ testId }: { testId: string }) => (
  <svg data-testid={testId} width="24" height="24" viewBox="0 0 20 20" aria-hidden="true">
    <path fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" d="M10 4.5v11M4.5 10h11" />
  </svg>);

const StatsPair = ({ srcCount, sliceCount, isEn }: { srcCount: number; sliceCount: number; isEn: boolean }) => (
  <div className="fn-hub-stats">
    <span><strong>{srcCount}</strong> {plural(srcCount, 'source', 'sources', '份资料', isEn)}</span>
    <span className="fn-hub-sep" aria-hidden="true">·</span>
    <span><strong>{sliceCount}</strong> {plural(sliceCount, 'excerpt', 'excerpts', '条摘录', isEn)}</span>
  </div>);

export function ProjectHub({
  projects,
  activeProjectId,
  offline = false,
  modelConfigured = false,
  modelStatus = null,
  busy = false,
  defaultCreateModalOpen = false,
  desktopFolderAvailable,
  onSelectWorkspaceDirectory,
  onOpenProjectFolder,
  onScanImportProjectFolder,
  onRelocateProjectFolder,
  onOpenProject,
  onCreateProject,
  onRequestDeleteProject,
  onExportProject,
  onToggleProjectVisibility,
  onLoadSampleCase04,
  onOpenModelSetup,
  onReturnToCover,
}: ProjectHubProps) {
  const { locale, toggleLocale } = useLocale();
  const isEn = locale === 'en';
  const cloudAuth = useCloudAuth();
  const isEmpty = projects.length === 0;
  const folderUiEnabled = desktopFolderAvailable !== undefined
    ? desktopFolderAvailable && !offline && !cloudAuth.enabled
    : isDesktopProjectFolderAvailable({ offline, cloudAuthEnabled: cloudAuth.enabled });

  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<HubSortMode>('recent');
  const [createModalOpen, setCreateModalOpen] = useState(defaultCreateModalOpen);
  const [newTitle, setNewTitle] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [newDesc, setNewDesc] = useState('');
  const [selectedWorkspaceDir, setSelectedWorkspaceDir] = useState<string | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);
  const closeModal = () => {
    setCreateModalOpen(false);
    setCreateError(null);
    setSelectedWorkspaceDir(null);
  };

  const filteredProjects = useMemo(() => filterHubProjects(projects, searchQuery, sortMode, isEn), [projects, searchQuery, sortMode, isEn]);

  useEffect(() => {
    if (!createModalOpen || typeof document === 'undefined') return;
    createInputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [createModalOpen, busy]);

  const openCreateModal = () => {
    setCreateError(null);
    setSelectedWorkspaceDir(null);
    setCreateModalOpen(true);
  };

  const handlePickWorkspaceDir = async () => {
    if (!onSelectWorkspaceDirectory || pickingFolder || busy) return;
    setPickingFolder(true);
    setCreateError(null);
    try {
      const picked = await onSelectWorkspaceDirectory(selectedWorkspaceDir ?? undefined);
      if (picked) setSelectedWorkspaceDir(picked);
    } finally {
      setPickingFolder(false);
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setCreateError(null);
    const title = newTitle.trim() || (isEn ? 'Untitled Research Project' : '未命名研究项目');
    const result = await onCreateProject(
      title,
      newDesc.trim() || undefined,
      folderUiEnabled ? (selectedWorkspaceDir || undefined) : undefined,
    );
    if (result === false) {
      setCreateError(isEn ? 'Could not create the project. Please try again.' : '未能创建项目，请重试。');
      return;
    }
    if (typeof result === 'string' && result.trim()) {
      setCreateError(result.trim());
      return;
    }
    setNewTitle('');
    setNewDesc('');
    setSelectedWorkspaceDir(null);
    closeModal();
  };

  const metaCountLabel = isEmpty
    ? (isEn ? 'No projects yet' : '暂无项目')
    : isEn ? (projects.length === 1 ? '1 Project' : `${projects.length} Projects`) : `共 ${projects.length} 个项目`;
  const sampleTitle = formatEditorialProjectTitle(isEn ? CASE_04_EN_PROJECT_TITLE : CASE_DOSSIER_TITLE, isEn);

  const renderCreateTile = (welcome: boolean) => (
    <button type="button" data-testid={welcome ? 'welcome-create-first-project-card' : 'hub-create-project-card'} disabled={busy} onClick={openCreateModal}
      className={`fn-hub-cobalt-card ${welcome ? 'fn-hub-cobalt-card--welcome' : ''} disabled:cursor-wait`}>
      <div className="fn-hub-cobalt-top"><PlusIcon testId={welcome ? 'welcome-cobalt-plus-icon' : 'list-cobalt-plus-icon'} /></div>
      <div>
        <h2 className="fn-hub-cobalt-title">{welcome ? (isEn ? 'Create first project' : '创建第一个项目') : (isEn ? 'New project' : '新建项目')}</h2>
        <p className="fn-hub-cobalt-sub">
          {welcome
            ? (isEn ? 'Import papers, interviews, or field notes to build a source-grounded dossier.' : '导入文献、访谈或田野笔记，开始构建溯源档案。')
            : (isEn ? 'Start a blank workspace for papers or field records.' : '新建空白工作区，导入文献或田野记录。')}
        </p>
      </div>
    </button>);

  return (
    <div data-testid="project-hub-view" data-hub-mode={isEmpty ? 'empty' : 'list'} className="fn-hub-root">
      <header data-testid="project-hub-topbar" className="fn-hub-topbar">
        <div className="fn-hub-topbar-inner">
          <button type="button" data-testid="hub-brand-cover-btn" className="fn-hub-brand" onClick={onReturnToCover}
            aria-label={isEn ? 'Return to FieldNotes cover' : '返回 FieldNotes 封面'} title={isEn ? 'Return to FieldNotes cover' : '返回 FieldNotes 封面'}>FieldNotes</button>
          <div className="fn-hub-topbar-right">
            {!isEmpty && (
              <label className="fn-hub-search">
                <Search className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} data-testid="hub-search-input"
                  placeholder={isEn ? 'Search projects...' : '搜索项目...'} aria-label={isEn ? 'Search projects' : '搜索项目'} />
              </label>
            )}
            <TopBarControls locale={locale} onToggleLocale={toggleLocale} offline={offline} modelConfigured={offline ? false : Boolean(modelConfigured)}
              modelStatus={offline ? null : modelStatus} onOpenModelSetup={onOpenModelSetup} langTestId="hub-language-toggle-btn" settingsTestId="hub-settings-btn"
              settingsDotTestId="hub-settings-status-dot" />
          </div>
        </div>
      </header>

      <main className="fn-hub-main">
        <div className="fn-hub-wrap fn-hub-stack">
          <section aria-labelledby={isEmpty ? 'welcome-heading' : 'projects-heading'}>
            <div data-testid="hub-meta-bar" className="fn-hub-meta-bar">
              <span className="fn-hub-meta-tag"><span className="fn-hub-diamond" aria-hidden="true" /><span>{metaCountLabel}</span></span>
              {!isEmpty && (
                <div data-testid="hub-sort-pills" className="fn-hub-sort-pills" role="group" aria-label={isEn ? 'Sort projects' : '排序方式'}>
                  {(['recent', 'name'] as HubSortMode[]).map((mode) => (
                    <button key={mode} type="button" data-testid={`hub-sort-${mode}`} aria-pressed={sortMode === mode} onClick={() => setSortMode(mode)}
                      className={`fn-hub-sort-pill ${sortMode === mode ? 'is-active' : ''}`}>
                      {mode === 'recent' ? (isEn ? 'Recently updated' : '最近更新') : (isEn ? 'Name' : '按名称')}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div data-testid="hub-editorial-header" className="fn-hub-hero-header">
              <h1 id={isEmpty ? 'welcome-heading' : 'projects-heading'} className="fn-hub-hero-line">
                {isEmpty ? (isEn ? 'Research Workspace' : '研究工作区') : (isEn ? 'Projects' : '研究项目')}
              </h1>
              <p className="fn-hub-hero-sub">
                {isEmpty
                  ? (isEn ? 'Turn papers, interviews, and field records into source-grounded research dossiers.' : '将文献、访谈与田野记录沉淀为可逐句溯源的研究档案。')
                  : (isEn ? 'Select a project to open, or start a blank workspace.' : '点选卡片直接打开项目，或新建空白工作区。')}
              </p>
            </div>
          </section>

          {isEmpty ? (
            <section data-testid="hub-welcome-grid" className="fn-hub-cards-welcome" aria-label={isEn ? 'Get started' : '开始使用'}>
              {renderCreateTile(true)}
              <button type="button" data-testid="welcome-sample-card" disabled={busy} onClick={() => void onLoadSampleCase04()}
                className="fn-hub-float-card fn-hub-float-card--welcome disabled:cursor-wait">
                <div>
                  <div className="fn-hub-card-top"><span>{isEn ? 'Sample project' : '示例项目'}</span></div>
                  <div className="fn-hub-card-body fn-hub-card-body--welcome">
                    <h2 className="fn-hub-card-title">{sampleTitle}</h2>
                    <p className="fn-hub-card-desc">{isEn ? 'Preloaded multimodal sources and full report sample.' : '预置多模态资料与完整报告样本。'}</p>
                  </div>
                </div>
                <div className="fn-hub-card-foot">
                  <StatsPair srcCount={INITIAL_SOURCES.length} sliceCount={INITIAL_SLICES.length} isEn={isEn} />
                  <span className="fn-hub-sample-link">{isEn ? 'Explore sample →' : '浏览示例 →'}</span>
                </div>
              </button>
            </section>
          ) : (
            <section data-testid="hub-projects-grid" className="fn-hub-cards-2up" aria-label={isEn ? 'Project list' : '项目列表'}>
              {filteredProjects.length === 0 && (
                <div data-testid="hub-search-empty-card" className="fn-hub-float-card cursor-default">
                  <div>
                    <div className="fn-hub-card-top"><span>{isEn ? 'Search results' : '搜索结果'}</span></div>
                    <div className="fn-hub-card-body">
                      <h2 className="fn-hub-card-title">{isEn ? 'No matching projects' : '未找到匹配项目'}</h2>
                      <p className="fn-hub-card-desc">{isEn ? 'Try a different keyword, or clear the search filter.' : '请尝试其他关键词，或清空搜索条件。'}</p>
                    </div>
                  </div>
                  <div className="fn-hub-card-foot">
                    <button type="button" data-testid="hub-search-reset-btn" onClick={() => setSearchQuery('')} className="fn-hub-ctrl-btn text-[var(--accent-text)] font-semibold">
                      {isEn ? 'Clear search' : '清空搜索'}
                    </button>
                  </div>
                </div>
              )}

              {filteredProjects.map((proj) => {
                const isRecent = activeProjectId ? proj.id === activeProjectId : Boolean(proj.isActive);
                const sample = isSampleProject(proj);
                const title = formatEditorialProjectTitle(proj.title, isEn, sample);
                const desc = formatEditorialProjectDescription(proj.description, sample);
                const dateLabel = formatNaturalProjectDate(proj, isEn);
                const hasContent = (proj.sourceCount ?? 0) > 0 || (proj.sliceCount ?? 0) > 0;
                const isOwner = !proj.ownerUid || proj.ownerUid === cloudAuth.user?.uid;
                const isTeam = proj.visibility === 'team';
                const sampleDate = sample ? `${isEn ? 'Sample project' : '示例项目'} · ${dateLabel}` : dateLabel;
                const boundDir = folderUiEnabled ? (proj.workspaceDir ?? null) : null;
                const folderDisconnected = Boolean(boundDir) && isWorkspaceDirDisconnected(proj.workspaceDirStatus);
                const shortFolder = boundDir ? formatShortFolderName(boundDir) : '';

                return (
                  <article key={proj.id} data-testid={`hub-project-card-${proj.id}`} tabIndex={busy ? -1 : 0} aria-label={isEn ? `Open project ${title}` : `打开项目 ${title}`}
                    className="fn-hub-float-card" onClick={() => !busy && void onOpenProject(proj.id, proj.activeStage)} onKeyDown={(e) => {
                      if (e.target === e.currentTarget && !busy && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        void onOpenProject(proj.id, proj.activeStage);
                      }
                    }}>
                    <div>
                      <div className="fn-hub-card-top">
                        {isRecent ? (
                          <span className="fn-hub-status">
                            <span className="fn-hub-current-tag"><span className="fn-hub-dot-blue" aria-hidden="true" /><span>{isEn ? 'Recently opened' : '最近打开'}</span></span>
                            <span>· {sampleDate}</span>
                          </span>
                        ) : <span className="fn-hub-status">{sampleDate}</span>}
                        <svg data-testid={`hub-card-open-arrow-${proj.id}`} className={`fn-hub-arrow-up-right ${isRecent ? 'is-active' : ''}`} viewBox="0 0 20 20" aria-hidden="true">
                          <path fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" d="M6 14L14 6M8 6h6v6" />
                        </svg>
                      </div>
                      <div className="fn-hub-card-body">
                        <h2 className="fn-hub-card-title">{title}</h2>
                        {desc ? <p data-testid={`hub-project-desc-${proj.id}`} className="fn-hub-card-desc">{desc}</p> : null}
                        {boundDir && (
                          <p data-testid={`hub-project-folder-status-${proj.id}`} title={boundDir}
                            className={`fn-hub-folder-line ${folderDisconnected ? 'is-disconnected' : ''}`}>
                            {folderDisconnected
                              ? <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              : <Folder className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
                            <span className="truncate">
                              {folderDisconnected
                                ? (isEn ? 'Folder disconnected · Relocate' : '文件夹未连接，可重新定位')
                                : shortFolder}
                            </span>
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="fn-hub-card-foot">
                      {hasContent ? <StatsPair srcCount={proj.sourceCount} sliceCount={proj.sliceCount} isEn={isEn} /> : <span className="fn-hub-empty-stat">{isEn ? 'No sources yet' : '暂无资料'}</span>}
                      <div className="fn-hub-tools">
                        {folderUiEnabled && boundDir && !folderDisconnected && (
                          <>
                            <HubIconBtn testId={`hub-open-folder-${proj.id}`} disabled={busy}
                              title={isEn ? 'Open folder' : '打开文件夹'} label={isEn ? `Open folder for ${title}` : `打开 ${title} 文件夹`}
                              onClick={() => void onOpenProjectFolder?.(proj)}>
                              <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                            </HubIconBtn>
                            <HubIconBtn testId={`hub-scan-folder-${proj.id}`} disabled={busy}
                              title={isEn ? 'Scan & import folder' : '扫描并导入文件夹'} label={isEn ? `Scan folder for ${title}` : `扫描导入 ${title} 文件夹`}
                              onClick={() => void onScanImportProjectFolder?.(proj)}>
                              <FolderInput className="w-3.5 h-3.5" aria-hidden="true" />
                            </HubIconBtn>
                            <HubIconBtn testId={`hub-relocate-folder-${proj.id}`} disabled={busy}
                              title={isEn ? 'Change folder' : '更换文件夹'} label={isEn ? `Change folder for ${title}` : `更换 ${title} 文件夹`}
                              onClick={() => void onRelocateProjectFolder?.(proj)}>
                              <FolderSync className="w-3.5 h-3.5" aria-hidden="true" />
                            </HubIconBtn>
                          </>
                        )}
                        {folderUiEnabled && boundDir && folderDisconnected && (
                          <HubIconBtn testId={`hub-relocate-folder-${proj.id}`} cls="fn-hub-icon-btn fn-hub-icon-btn--tension" disabled={busy}
                            title={isEn ? 'Relocate folder' : '重新定位文件夹'} label={isEn ? `Relocate folder for ${title}` : `重新定位 ${title} 文件夹`}
                            onClick={() => void onRelocateProjectFolder?.(proj)}>
                            <FolderSync className="w-3.5 h-3.5" aria-hidden="true" />
                          </HubIconBtn>
                        )}
                        {folderUiEnabled && !boundDir && (
                          <HubIconBtn testId={`hub-relocate-folder-${proj.id}`} disabled={busy}
                            title={isEn ? 'Link local folder' : '关联本地文件夹'} label={isEn ? `Link local folder for ${title}` : `为 ${title} 关联本地文件夹`}
                            onClick={() => void onRelocateProjectFolder?.(proj)}>
                            <Folder className="w-3.5 h-3.5" aria-hidden="true" />
                          </HubIconBtn>
                        )}
                        {cloudAuth.enabled && (isOwner && onToggleProjectVisibility ? (
                          <HubIconBtn testId={`hub-visibility-project-${proj.id}`} disabled={busy} title={isTeam ? (isEn ? 'Shared with team (click to make private)' : '团队共享中（点击改为仅自己可见）')
                              : (isEn ? 'Private to you (click to share with team)' : '仅自己可见（点击共享给团队）')}
                            label={isTeam ? (isEn ? `Make ${title} private` : `将 ${title} 设为私密`) : (isEn ? `Share ${title} with team` : `将 ${title} 共享给团队`)}
                            onClick={() => void onToggleProjectVisibility(proj.id, isTeam ? 'private' : 'team')}>
                            {isTeam ? <Users className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" /> : <Lock className="w-3.5 h-3.5" aria-hidden="true" />}
                          </HubIconBtn>
                        ) : (
                          <span className="inline-flex items-center text-[var(--accent-text)] px-1"
                            title={proj.ownerEmail ? (isEn ? `Shared by ${proj.ownerEmail}` : `由 ${proj.ownerEmail} 共享`) : (isEn ? 'Shared with team' : '团队共享')}>
                            <Users className="w-3.5 h-3.5" aria-hidden="true" />
                          </span>
                        ))}
                        <HubIconBtn testId={`hub-export-project-${proj.id}`} disabled={busy} title={isEn ? 'Export backup' : '导出备份'}
                          label={isEn ? `Export backup for ${title}` : `导出备份 ${title}`} onClick={() => void onExportProject(proj.id)}>
                          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                            <path fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" d="M8 2.5v7.5m0 0l-3-3m3 3l3-3M3 13h10" />
                          </svg>
                        </HubIconBtn>
                        {(!cloudAuth.enabled || isOwner) && (
                          <HubIconBtn testId={`hub-delete-project-${proj.id}`} cls="fn-hub-icon-btn fn-hub-icon-btn--danger" disabled={busy}
                            title={isEn ? 'Delete project' : '删除项目'} label={isEn ? `Delete project ${title}` : `删除项目 ${title}`} onClick={() => onRequestDeleteProject(proj.id)}>
                            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                              <path fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round"
                                d="M3.5 4.5h9M6 4.5V3.2c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3m-5.2 0l.5 8.1c0 .5.4.9.9.9h3.6c.5 0 .9-.4.9-.9l.5-8.1" />
                            </svg>
                          </HubIconBtn>
                        )}
                      </div>
                    </div>
                  </article>);
              })}

              {renderCreateTile(false)}
            </section>
          )}
        </div>
      </main>

      {createModalOpen && (
        <div className="fixed inset-0 z-[55] flex items-center justify-center bg-[var(--scrim)] p-4" onClick={(e) => e.target === e.currentTarget && !busy && closeModal()}>
          <div role="dialog" aria-modal="true" aria-labelledby="hub-create-modal-title" data-testid="hub-create-project-modal"
            className="w-full max-w-[460px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] shadow-[var(--shadow-modal)] p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <h2 id="hub-create-modal-title" className="text-[16px] font-semibold text-[var(--ink)]">{isEn ? 'New research project' : '新建研究项目'}</h2>
              <button type="button" aria-label={isEn ? 'Close dialog' : '关闭弹窗'} disabled={busy} onClick={() => closeModal()}
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink)]
                  hover:bg-[var(--subtle)] transition-colors disabled:text-[var(--disabled-ink)] disabled:cursor-not-allowed">
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateSubmit(e)} className="space-y-3.5">
              {createError && <p role="alert" className="text-sm text-[var(--danger-text)]">{createError}</p>}
              <div className="space-y-1.5">
                <label htmlFor="hub-create-project-input" className={MODAL_LBL_CLS}>{isEn ? 'Project title' : '项目名称'}</label>
                <input ref={createInputRef} id="hub-create-project-input" data-testid="hub-create-project-input" type="text" value={newTitle} onChange={(e) => setNewTitle(e.target.value)}
                  placeholder={isEn ? 'e.g. Urban Microclimate & Street Ventilation Study' : '例如：城市微气候与街谷通风实测'} className={`h-[38px] text-[13.5px] ${MODAL_FIELD_CLS}`} />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="hub-create-project-desc" className={MODAL_LBL_CLS}>{isEn ? 'Summary (optional)' : '研究简介（可选）'}</label>
                <textarea id="hub-create-project-desc" data-testid="hub-create-project-desc" rows={2} value={newDesc} onChange={(e) => setNewDesc(e.target.value)}
                  placeholder={isEn ? 'Brief research question, sources, or field site…' : '简述研究问题、资料范围或田野调查对象…'} className={`py-2 text-[13px] resize-none ${MODAL_FIELD_CLS}`} />
              </div>
              {folderUiEnabled && (
                <div data-testid="hub-create-workspace-dir-section" className="space-y-1.5 pt-1">
                  <span className={MODAL_LBL_CLS}>{isEn ? 'Project folder (optional)' : '本地项目文件夹（可选）'}</span>
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      data-testid="hub-create-workspace-dir-select-btn"
                      disabled={busy || pickingFolder || !onSelectWorkspaceDirectory}
                      onClick={() => void handlePickWorkspaceDir()}
                      className="h-[34px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                      <span>{isEn ? 'Choose folder' : '选择文件夹'}</span>
                    </button>
                    <span
                      data-testid="hub-create-workspace-dir-path"
                      title={selectedWorkspaceDir ?? undefined}
                      className={`flex-1 min-w-0 truncate text-[12.5px] ${selectedWorkspaceDir ? 'text-[var(--ink)]' : 'text-[var(--ink-faint)]'}`}
                    >
                      {selectedWorkspaceDir || (isEn ? 'Not linked' : '未关联')}
                    </span>
                    {selectedWorkspaceDir && (
                      <button
                        type="button"
                        data-testid="hub-create-workspace-dir-clear-btn"
                        disabled={busy}
                        onClick={() => setSelectedWorkspaceDir(null)}
                        className="h-[30px] px-2 rounded-[6px] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] shrink-0 cursor-pointer transition-colors disabled:text-[var(--disabled-ink)] disabled:cursor-not-allowed"
                      >
                        {isEn ? 'Clear' : '清除'}
                      </button>
                    )}
                  </div>
                  <p data-testid="hub-create-workspace-dir-hint" className="text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                    {isEn
                      ? 'Optionally link a local folder to mirror sources and generated reports for easy browsing; core project data stays safely inside FieldNotes.'
                      : '可选绑定一个本地文件夹，自动同步研究资料与生成的报告，方便在系统文件夹中直接查看；项目核心数据仍安全保存在 FieldNotes 中。'}
                  </p>
                </div>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button type="button" data-testid="hub-create-project-cancel" disabled={busy} onClick={() => closeModal()}
                  className={`${MODAL_BTN_BASE} bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] font-medium text-[var(--ink-body)]`}>
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button type="submit" data-testid="hub-create-project-submit" disabled={busy}
                  className={`${MODAL_BTN_BASE} disabled:border bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold inline-flex items-center gap-1.5`}>
                  <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{busy ? (isEn ? 'Creating…' : '创建中…') : (isEn ? 'Create project' : '创建项目')}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>);
}
