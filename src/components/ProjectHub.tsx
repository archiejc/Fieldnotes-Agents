import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Lock, Plus, Search, Users, X } from 'lucide-react';
import type {
  ModelOnboardingStatus,
  ProjectSummary,
  ProjectVisibility,
} from '../domain/apiTypes';
import {
  CASE_04_PROJECT_ID,
  CASE_DOSSIER_TITLE,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  type StageId,
} from '../domain/data';
import { CASE_04_EN_PROJECT_TITLE } from '../domain/case04En';
import {
  formatEditorialProjectDescription,
  formatEditorialProjectTitle,
  useLocale,
} from '../domain/i18n';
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
  onOpenProject: (projectId: string, stage?: StageId) => void | Promise<void>;
  onCreateProject: (title: string, description?: string) => void | Promise<boolean | void>;
  onRequestDeleteProject: (projectId: string) => void;
  onExportProject: (projectId: string) => void | Promise<void>;
  onToggleProjectVisibility?: (
    projectId: string,
    nextVisibility: ProjectVisibility,
  ) => void | Promise<void>;
  onLoadSampleCase04: () => void | Promise<void>;
  onOpenModelSetup: () => void;
  onReturnToCover: () => void;
}

const EN_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatNaturalProjectDate(
  proj: Pick<
    ProjectSummary,
    'createdAt' | 'updatedAt' | 'sourceCount' | 'sliceCount'
  >,
  isEn: boolean,
): string {
  const isNewlyCreated =
    (proj.sourceCount ?? 0) === 0 &&
    (proj.sliceCount ?? 0) === 0 &&
    (!proj.updatedAt || !proj.createdAt || proj.updatedAt === proj.createdAt);
  const iso = isNewlyCreated
    ? proj.createdAt || proj.updatedAt
    : proj.updatedAt || proj.createdAt;
  if (!iso) {
    return isNewlyCreated
      ? isEn
        ? 'Created recently'
        : '近期创建'
      : isEn
        ? 'Updated recently'
        : '近期更新';
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return isNewlyCreated
      ? isEn
        ? 'Created recently'
        : '近期创建'
      : isEn
        ? 'Updated recently'
        : '近期更新';
  }
  const month = d.getMonth() + 1;
  const day = d.getDate();
  if (isEn) {
    const monthName = EN_MONTHS[month - 1] ?? String(month);
    return isNewlyCreated
      ? `Created ${monthName} ${day}`
      : `Updated ${monthName} ${day}`;
  }
  return isNewlyCreated ? `${month}月${day}日创建` : `${month}月${day}日更新`;
}

function isSampleProject(project: ProjectSummary): boolean {
  return project.isCase04Seed || project.id === CASE_04_PROJECT_ID;
}

export function filterHubProjects(
  projects: ReadonlyArray<ProjectSummary>,
  query: string,
  sortMode: HubSortMode = 'recent',
  isEn = false,
): ProjectSummary[] {
  const cleanQuery = query.trim().toLowerCase();
  const filtered = projects.filter((proj) => {
    if (!cleanQuery) return true;
    const isSample = isSampleProject(proj);
    const editorialTitle = formatEditorialProjectTitle(proj.title, isEn, isSample);
    const editorialDesc = formatEditorialProjectDescription(proj.description, isSample);
    const hay =
      `${proj.title} ${editorialTitle} ${proj.description ?? ''} ${editorialDesc} ${proj.caseDossierTitle ?? ''}`.toLowerCase();
    return hay.includes(cleanQuery);
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (sortMode === 'name') {
      const titleA = formatEditorialProjectTitle(a.title, isEn, isSampleProject(a));
      const titleB = formatEditorialProjectTitle(b.title, isEn, isSampleProject(b));
      return titleA.localeCompare(titleB, isEn ? 'en' : 'zh-Hans-CN', {
        numeric: true,
        sensitivity: 'base',
      });
    }

    const timeA = Date.parse(a.updatedAt || a.createdAt || '');
    const timeB = Date.parse(b.updatedAt || b.createdAt || '');
    const safeA = Number.isFinite(timeA) ? timeA : 0;
    const safeB = Number.isFinite(timeB) ? timeB : 0;
    if (safeB !== safeA) {
      return safeB - safeA;
    }
    return (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0);
  });

  return sorted;
}

export function ProjectHub({
  projects,
  activeProjectId,
  offline = false,
  modelConfigured = false,
  modelStatus = null,
  busy = false,
  defaultCreateModalOpen = false,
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

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortMode, setSortMode] = useState<HubSortMode>('recent');
  const [createModalOpen, setCreateModalOpen] = useState<boolean>(
    defaultCreateModalOpen,
  );
  const [newTitle, setNewTitle] = useState<string>('');
  const [createFailed, setCreateFailed] = useState(false);
  const [newDesc, setNewDesc] = useState<string>('');

  const createInputRef = useRef<HTMLInputElement>(null);

  const filteredProjects = useMemo(
    () => filterHubProjects(projects, searchQuery, sortMode, isEn),
    [projects, searchQuery, sortMode, isEn],
  );

  useEffect(() => {
    if (!createModalOpen || typeof document === 'undefined') return;
    createInputRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        setCreateModalOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [createModalOpen, busy]);

  const openCreateModal = () => {
    setCreateFailed(false);
    setCreateModalOpen(true);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const resolvedTitle =
      newTitle.trim() ||
      (isEn ? 'Untitled Research Project' : '未命名研究项目');
    const resolvedDesc = newDesc.trim() || undefined;
    setCreateFailed(false);
    if (await onCreateProject(resolvedTitle, resolvedDesc) === false) {
      setCreateFailed(true);
      return;
    }
    setNewTitle('');
    setNewDesc('');
    setCreateModalOpen(false);
  };

  const metaCountLabel = isEmpty
    ? isEn
      ? 'No projects yet'
      : '暂无项目'
    : isEn
      ? projects.length === 1
        ? '1 Project'
        : `${projects.length} Projects`
      : `共 ${projects.length} 个项目`;

  const sampleTitle = formatEditorialProjectTitle(
    isEn ? CASE_04_EN_PROJECT_TITLE : CASE_DOSSIER_TITLE,
    isEn,
  );
  const sampleSourceCount = INITIAL_SOURCES.length;
  const sampleExcerptCount = INITIAL_SLICES.length;

  return (
    <div
      data-testid="project-hub-view"
      data-hub-mode={isEmpty ? 'empty' : 'list'}
      className="fn-hub-root"
    >
      {/* Unified 52px Top Bar matching downstream Workbench TopNav */}
      <header data-testid="project-hub-topbar" className="fn-hub-topbar">
        <div className="fn-hub-topbar-inner">
          <button
            type="button"
            data-testid="hub-brand-cover-btn"
            className="fn-hub-brand"
            aria-label={
              isEn ? 'Return to FieldNotes cover' : '返回 FieldNotes 封面'
            }
            title={
              isEn ? 'Return to FieldNotes cover' : '返回 FieldNotes 封面'
            }
            onClick={onReturnToCover}
          >
            FieldNotes
          </button>

          <div className="fn-hub-topbar-right">
            {!isEmpty && (
              <label className="fn-hub-search">
                <Search className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="hub-search-input"
                  placeholder={isEn ? 'Search projects...' : '搜索项目...'}
                  aria-label={isEn ? 'Search projects' : '搜索项目'}
                />
              </label>
            )}

            <TopBarControls
              locale={locale}
              onToggleLocale={toggleLocale}
              offline={offline}
              modelConfigured={offline ? false : Boolean(modelConfigured)}
              modelStatus={offline ? null : modelStatus}
              onOpenModelSetup={onOpenModelSetup}
              langTestId="hub-language-toggle-btn"
              settingsTestId="hub-settings-btn"
              settingsDotTestId="hub-settings-status-dot"
            />
          </div>
        </div>
      </header>

      <main className="fn-hub-main">
        <div className="fn-hub-wrap fn-hub-stack">
          <section aria-labelledby={isEmpty ? 'welcome-heading' : 'projects-heading'}>
            <div data-testid="hub-meta-bar" className="fn-hub-meta-bar">
              <span className="fn-hub-meta-tag">
                <span className="fn-hub-diamond" aria-hidden="true" />
                <span>{metaCountLabel}</span>
              </span>

              {!isEmpty && (
                <div
                  data-testid="hub-sort-pills"
                  className="fn-hub-sort-pills"
                  role="group"
                  aria-label={isEn ? 'Sort projects' : '排序方式'}
                >
                  <button
                    type="button"
                    data-testid="hub-sort-recent"
                    className={`fn-hub-sort-pill ${sortMode === 'recent' ? 'is-active' : ''}`}
                    aria-pressed={sortMode === 'recent'}
                    onClick={() => setSortMode('recent')}
                  >
                    {isEn ? 'Recently updated' : '最近更新'}
                  </button>
                  <button
                    type="button"
                    data-testid="hub-sort-name"
                    className={`fn-hub-sort-pill ${sortMode === 'name' ? 'is-active' : ''}`}
                    aria-pressed={sortMode === 'name'}
                    onClick={() => setSortMode('name')}
                  >
                    {isEn ? 'Name' : '按名称'}
                  </button>
                </div>
              )}
            </div>

            <div data-testid="hub-editorial-header" className="fn-hub-hero-header">
              <h1
                id={isEmpty ? 'welcome-heading' : 'projects-heading'}
                className="fn-hub-hero-line"
              >
                {isEmpty
                  ? isEn
                    ? 'Research Workspace'
                    : '研究工作区'
                  : isEn
                    ? 'Projects'
                    : '研究项目'}
              </h1>
              <p className="fn-hub-hero-sub">
                {isEmpty
                  ? isEn
                    ? 'Turn papers, interviews, and field records into source-grounded research dossiers.'
                    : '将文献、访谈与田野记录沉淀为可逐句溯源的研究档案。'
                  : isEn
                    ? 'Select a project to open, or start a blank workspace.'
                    : '点选卡片直接打开项目，或新建空白工作区。'}
              </p>
            </div>
          </section>

          {isEmpty ? (
            <section
              data-testid="hub-welcome-grid"
              className="fn-hub-cards-welcome"
              aria-label={isEn ? 'Get started' : '开始使用'}
            >
              <button
                type="button"
                data-testid="welcome-create-first-project-card"
                disabled={busy}
                onClick={openCreateModal}
                className="fn-hub-cobalt-card fn-hub-cobalt-card--welcome disabled:cursor-wait"
              >
                <div className="fn-hub-cobalt-top">
                  <svg
                    data-testid="welcome-cobalt-plus-icon"
                    width="24"
                    height="24"
                    viewBox="0 0 20 20"
                    aria-hidden="true"
                  >
                    <path
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      d="M10 4.5v11M4.5 10h11"
                    />
                  </svg>
                </div>
                <div>
                  <h2 className="fn-hub-cobalt-title">
                    {isEn ? 'Create first project' : '创建第一个项目'}
                  </h2>
                  <p className="fn-hub-cobalt-sub">
                    {isEn
                      ? 'Import papers, interviews, or field notes to build a source-grounded dossier.'
                      : '导入文献、访谈或田野笔记，开始构建溯源档案。'}
                  </p>
                </div>
              </button>

              <button
                type="button"
                data-testid="welcome-sample-card"
                disabled={busy}
                onClick={() => void onLoadSampleCase04()}
                className="fn-hub-float-card fn-hub-float-card--welcome disabled:cursor-wait"
              >
                <div>
                  <div className="fn-hub-card-top">
                    <span>{isEn ? 'Sample project' : '示例项目'}</span>
                  </div>
                  <div className="fn-hub-card-body fn-hub-card-body--welcome">
                    <h2 className="fn-hub-card-title">{sampleTitle}</h2>
                    <p className="fn-hub-card-desc">
                      {isEn
                        ? 'Preloaded multimodal sources and full report sample.'
                        : '预置多模态资料与完整报告样本。'}
                    </p>
                  </div>
                </div>
                <div className="fn-hub-card-foot">
                  <div className="fn-hub-stats">
                    <span>
                      <strong>{sampleSourceCount}</strong>{' '}
                      {isEn
                        ? sampleSourceCount === 1
                          ? 'source'
                          : 'sources'
                        : '份资料'}
                    </span>
                    <span className="fn-hub-sep" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      <strong>{sampleExcerptCount}</strong>{' '}
                      {isEn
                        ? sampleExcerptCount === 1
                          ? 'excerpt'
                          : 'excerpts'
                        : '条摘录'}
                    </span>
                  </div>
                  <span className="fn-hub-sample-link">
                    {isEn ? 'Explore sample →' : '浏览示例 →'}
                  </span>
                </div>
              </button>
            </section>
          ) : (
            <section
              data-testid="hub-projects-grid"
              className="fn-hub-cards-2up"
              aria-label={isEn ? 'Project list' : '项目列表'}
            >
              {filteredProjects.length === 0 && (
                <div
                  data-testid="hub-search-empty-card"
                  className="fn-hub-float-card cursor-default"
                >
                  <div>
                    <div className="fn-hub-card-top">
                      <span>{isEn ? 'Search results' : '搜索结果'}</span>
                    </div>
                    <div className="fn-hub-card-body">
                      <h2 className="fn-hub-card-title">
                        {isEn ? 'No matching projects' : '未找到匹配项目'}
                      </h2>
                      <p className="fn-hub-card-desc">
                        {isEn
                          ? 'Try a different keyword, or clear the search filter.'
                          : '请尝试其他关键词，或清空搜索条件。'}
                      </p>
                    </div>
                  </div>
                  <div className="fn-hub-card-foot">
                    <button
                      type="button"
                      data-testid="hub-search-reset-btn"
                      onClick={() => setSearchQuery('')}
                      className="fn-hub-ctrl-btn text-[var(--accent-text)] font-semibold"
                    >
                      {isEn ? 'Clear search' : '清空搜索'}
                    </button>
                  </div>
                </div>
              )}

              {filteredProjects.map((proj) => {
                const isRecentlyOpened = activeProjectId
                  ? proj.id === activeProjectId
                  : Boolean(proj.isActive);
                const isSample = isSampleProject(proj);
                const displayTitle = formatEditorialProjectTitle(
                  proj.title,
                  isEn,
                  isSample,
                );
                const displayDesc = formatEditorialProjectDescription(
                  proj.description,
                  isSample,
                );
                const dateLabel = formatNaturalProjectDate(proj, isEn);
                const hasContent =
                  (proj.sourceCount ?? 0) > 0 || (proj.sliceCount ?? 0) > 0;

                return (
                  <article
                    key={proj.id}
                    data-testid={`hub-project-card-${proj.id}`}
                    tabIndex={busy ? -1 : 0}
                    aria-label={
                      isEn
                        ? `Open project ${displayTitle}`
                        : `打开项目 ${displayTitle}`
                    }
                    className="fn-hub-float-card"
                    onClick={() => {
                      if (!busy) {
                        void onOpenProject(proj.id, proj.activeStage);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || busy) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void onOpenProject(proj.id, proj.activeStage);
                      }
                    }}
                  >
                    <div>
                      <div className="fn-hub-card-top">
                        {isRecentlyOpened ? (
                          <span className="fn-hub-status">
                            <span className="fn-hub-current-tag">
                              <span
                                className="fn-hub-dot-blue"
                                aria-hidden="true"
                              />
                              <span>
                                {isEn ? 'Recently opened' : '最近打开'}
                              </span>
                            </span>
                            <span>
                              {isSample
                                ? `· ${isEn ? 'Sample project' : '示例项目'} · ${dateLabel}`
                                : `· ${dateLabel}`}
                            </span>
                          </span>
                        ) : (
                          <span className="fn-hub-status">
                            {isSample
                              ? `${isEn ? 'Sample project' : '示例项目'} · ${dateLabel}`
                              : dateLabel}
                          </span>
                        )}

                        <svg
                          data-testid={`hub-card-open-arrow-${proj.id}`}
                          className={`fn-hub-arrow-up-right ${isRecentlyOpened ? 'is-active' : ''}`}
                          viewBox="0 0 20 20"
                          aria-hidden="true"
                        >
                          <path
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M6 14L14 6M8 6h6v6"
                          />
                        </svg>
                      </div>

                      <div className="fn-hub-card-body">
                        <h2 className="fn-hub-card-title">{displayTitle}</h2>
                        {displayDesc ? (
                          <p
                            data-testid={`hub-project-desc-${proj.id}`}
                            className="fn-hub-card-desc"
                          >
                            {displayDesc}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    <div className="fn-hub-card-foot">
                      {hasContent ? (
                        <div className="fn-hub-stats">
                          <span>
                            <strong>{proj.sourceCount}</strong>{' '}
                            {isEn
                              ? proj.sourceCount === 1
                                ? 'source'
                                : 'sources'
                              : '份资料'}
                          </span>
                          <span className="fn-hub-sep" aria-hidden="true">
                            ·
                          </span>
                          <span>
                            <strong>{proj.sliceCount}</strong>{' '}
                            {isEn
                              ? proj.sliceCount === 1
                                ? 'excerpt'
                                : 'excerpts'
                              : '条摘录'}
                          </span>
                        </div>
                      ) : (
                        <span className="fn-hub-empty-stat">
                          {isEn ? 'No sources yet' : '暂无资料'}
                        </span>
                      )}

                      <div className="fn-hub-tools">
                        {cloudAuth.enabled && (() => {
                          const isTeam = proj.visibility === 'team';
                          const isOwner =
                            !proj.ownerUid || proj.ownerUid === cloudAuth.user?.uid;
                          if (isOwner && onToggleProjectVisibility) {
                            return (
                              <button
                                type="button"
                                data-testid={`hub-visibility-project-${proj.id}`}
                                className="fn-hub-icon-btn"
                                title={
                                  isTeam
                                    ? isEn
                                      ? 'Shared with team (click to make private)'
                                      : '团队共享中（点击改为仅自己可见）'
                                    : isEn
                                      ? 'Private to you (click to share with team)'
                                      : '仅自己可见（点击共享给团队）'
                                }
                                aria-label={
                                  isTeam
                                    ? isEn
                                      ? `Make ${displayTitle} private`
                                      : `将 ${displayTitle} 设为私密`
                                    : isEn
                                      ? `Share ${displayTitle} with team`
                                      : `将 ${displayTitle} 共享给团队`
                                }
                                disabled={busy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void onToggleProjectVisibility(
                                    proj.id,
                                    isTeam ? 'private' : 'team',
                                  );
                                }}
                              >
                                {isTeam ? (
                                  <Users className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" />
                                ) : (
                                  <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                              </button>
                            );
                          }
                          return (
                            <span
                              className="inline-flex items-center text-[var(--accent-text)] px-1"
                              title={
                                proj.ownerEmail
                                  ? isEn
                                    ? `Shared by ${proj.ownerEmail}`
                                    : `由 ${proj.ownerEmail} 共享`
                                  : isEn
                                    ? 'Shared with team'
                                    : '团队共享'
                              }
                            >
                              <Users className="w-3.5 h-3.5" aria-hidden="true" />
                            </span>
                          );
                        })()}

                        <button
                          type="button"
                          data-testid={`hub-export-project-${proj.id}`}
                          className="fn-hub-icon-btn"
                          title={isEn ? 'Export backup' : '导出备份'}
                          aria-label={
                            isEn
                              ? `Export backup for ${displayTitle}`
                              : `导出备份 ${displayTitle}`
                          }
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onExportProject(proj.id);
                          }}
                        >
                          <svg
                            width="15"
                            height="15"
                            viewBox="0 0 16 16"
                            aria-hidden="true"
                          >
                            <path
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              d="M8 2.5v7.5m0 0l-3-3m3 3l3-3M3 13h10"
                            />
                          </svg>
                        </button>

                        {(!cloudAuth.enabled ||
                          !proj.ownerUid ||
                          proj.ownerUid === cloudAuth.user?.uid) && (
                          <button
                            type="button"
                            data-testid={`hub-delete-project-${proj.id}`}
                            className="fn-hub-icon-btn fn-hub-icon-btn--danger"
                            title={isEn ? 'Delete project' : '删除项目'}
                            aria-label={
                              isEn
                                ? `Delete project ${displayTitle}`
                                : `删除项目 ${displayTitle}`
                            }
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              onRequestDeleteProject(proj.id);
                            }}
                          >
                            <svg
                              width="15"
                              height="15"
                              viewBox="0 0 16 16"
                              aria-hidden="true"
                            >
                              <path
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.45"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M3.5 4.5h9M6 4.5V3.2c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3m-5.2 0l.5 8.1c0 .5.4.9.9.9h3.6c.5 0 .9-.4.9-.9l.5-8.1"
                              />
                            </svg>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}

              <button
                type="button"
                data-testid="hub-create-project-card"
                disabled={busy}
                onClick={openCreateModal}
                className="fn-hub-cobalt-card disabled:cursor-wait"
              >
                <div className="fn-hub-cobalt-top">
                  <svg
                    data-testid="list-cobalt-plus-icon"
                    width="24"
                    height="24"
                    viewBox="0 0 20 20"
                    aria-hidden="true"
                  >
                    <path
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      d="M10 4.5v11M4.5 10h11"
                    />
                  </svg>
                </div>
                <div>
                  <h2 className="fn-hub-cobalt-title">
                    {isEn ? 'New project' : '新建项目'}
                  </h2>
                  <p className="fn-hub-cobalt-sub">
                    {isEn
                      ? 'Start a blank workspace for papers or field records.'
                      : '新建空白工作区，导入文献或田野记录。'}
                  </p>
                </div>
              </button>
            </section>
          )}
        </div>
      </main>

      {createModalOpen && (
        <div
          className="fixed inset-0 z-[55] flex items-center justify-center bg-[var(--scrim)] p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) {
              setCreateModalOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="hub-create-modal-title"
            data-testid="hub-create-project-modal"
            className="w-full max-w-[460px] bg-[var(--surface)] border border-[var(--border)] rounded-[8px] shadow-[var(--shadow-modal)] p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-3">
              <h2
                id="hub-create-modal-title"
                className="text-[16px] font-semibold text-[var(--ink)]"
              >
                {isEn ? 'New research project' : '新建研究项目'}
              </h2>
              <button
                type="button"
                aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
                disabled={busy}
                onClick={() => setCreateModalOpen(false)}
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors shrink-0 cursor-pointer disabled:text-[var(--disabled-ink)] disabled:cursor-not-allowed"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleCreateSubmit(e)}
              className="space-y-3.5"
            >
              {createFailed && (
                <p role="alert" className="text-sm text-[var(--danger-text)]">
                  {isEn ? 'Could not create the project. Please try again.' : '未能创建项目，请重试。'}
                </p>
              )}
              <div className="space-y-1.5">
                <label
                  htmlFor="hub-create-project-input"
                  className="block text-[12.5px] font-medium text-[var(--ink-body)]"
                >
                  {isEn ? 'Project title' : '项目名称'}
                </label>
                <input
                  ref={createInputRef}
                  id="hub-create-project-input"
                  data-testid="hub-create-project-input"
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder={
                    isEn
                      ? 'e.g. Urban Microclimate & Street Ventilation Study'
                      : '例如：城市微气候与街谷通风实测'
                  }
                  className="w-full h-[38px] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="hub-create-project-desc"
                  className="block text-[12.5px] font-medium text-[var(--ink-body)]"
                >
                  {isEn ? 'Summary (optional)' : '研究简介（可选）'}
                </label>
                <textarea
                  id="hub-create-project-desc"
                  data-testid="hub-create-project-desc"
                  rows={2}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder={
                    isEn
                      ? 'Brief research question, sources, or field site…'
                      : '简述研究问题、资料范围或田野调查对象…'
                  }
                  className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[13px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)] resize-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="hub-create-project-cancel"
                  disabled={busy}
                  onClick={() => setCreateModalOpen(false)}
                  className="h-[36px] px-4 rounded-[6px] bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[13px] font-medium text-[var(--ink-body)] transition-colors cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                >
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  data-testid="hub-create-project-submit"
                  disabled={busy}
                  className="h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-[13px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                >
                  <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {busy
                      ? isEn
                        ? 'Creating…'
                        : '创建中…'
                      : isEn
                        ? 'Create project'
                        : '创建项目'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
