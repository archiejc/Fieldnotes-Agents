import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  Download,
  FolderOpen,
  FolderSync,
  LayoutGrid,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Shapes,
  Trash2,
} from 'lucide-react';
import {
  CASE_04_PROJECT_ID,
  CASE_DOSSIER_TITLE,
  type StageId,
} from '../domain/data';
import type {
  ModelOnboardingStatus,
  ProjectSummary,
} from '../domain/apiTypes';
import { CASE_04_EN_PROJECT_TITLE } from '../domain/case04En';
import {
  formatEditorialProjectTitle,
  getStagesForLocale,
  useLocale,
} from '../domain/i18n';
import { resolveActiveConversationEngine } from '../domain/aiReadiness';
import { TopBarControls } from './TopBarControls';

export interface TopNavProps {
  stage: StageId;
  onSelectStage: (stage: StageId) => void;
  onOpenAddSource: () => void;
  offline?: boolean;
  modelConfigured?: boolean;
  modelStatus?: ModelOnboardingStatus | null;
  onOpenModelSetup?: () => void;
  onOpenPluginConnect?: () => void;
  driveConnected?: boolean;
  onOpenGoogleDrive?: () => void;
  projects?: ReadonlyArray<ProjectSummary>;
  activeProjectId?: string;
  activeProjectTitle?: string;
  projectBusy?: boolean;
  onSelectProject?: (projectId: string) => void | Promise<boolean | void>;
  onCreateProject?: (title: string, description?: string) => void | Promise<boolean | void>;
  onExportProject?: (projectId: string) => void | Promise<void>;
  onExportReport?: () => void;
  onDeleteProject?: (projectId: string) => void | Promise<void>;
  defaultProjectMenuOpen?: boolean;
  sidekickDockOpen?: boolean;
  onToggleSidekickDock?: () => void;
  onReturnToCover?: () => void;
  onReturnToHub?: () => void;
}

const STAGE_ICONS: Record<StageId, React.ComponentType<{ className?: string }>> = {
  sources: FolderOpen,
  ontology: Shapes,
  studio: Network,
  synthesis: BookOpen,
};

export function getTopNavSettingsInfo(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured: boolean,
  isEn: boolean,
  offline = false,
): { engineLabel: string; isReady: boolean; title: string } {
  if (offline) {
    return {
      engineLabel: isEn ? 'Offline' : '离线模式',
      isReady: false,
      title: isEn ? 'AI Settings · Offline' : 'AI 设置 · 离线模式',
    };
  }
  const locale = isEn ? 'en' : 'zh';
  const resolved = resolveActiveConversationEngine(
    modelStatus,
    modelConfigured,
    locale,
  );
  return {
    engineLabel: resolved.serviceLabel,
    isReady: resolved.isReady,
    title: resolved.title,
  };
}

export function TopNav({
  stage,
  onSelectStage,
  onOpenAddSource,
  offline = false,
  modelConfigured = true,
  modelStatus,
  onOpenModelSetup,
  onOpenPluginConnect,
  driveConnected = false,
  onOpenGoogleDrive,
  projects,
  activeProjectId,
  activeProjectTitle,
  projectBusy = false,
  onSelectProject,
  onCreateProject,
  onExportProject,
  onExportReport,
  onDeleteProject,
  defaultProjectMenuOpen = false,
  sidekickDockOpen = true,
  onToggleSidekickDock,
  onReturnToCover,
  onReturnToHub,
}: TopNavProps) {
  const { locale, toggleLocale } = useLocale();
  const isEn = locale === 'en';
  const stages = getStagesForLocale(locale);
  const compactLabels: Partial<Record<StageId, string>> = isEn
    ? { sources: 'Curation', studio: 'Graph' }
    : {};

  const [menuOpen, setMenuOpen] = useState<boolean>(defaultProjectMenuOpen);
  const [createFailed, setCreateFailed] = useState(false);
  const [newTitle, setNewTitle] = useState<string>('');
  const menuContainerRef = useRef<HTMLDivElement>(null);

  const resolvedProjectId =
    activeProjectId ??
    projects?.find((p) => p.isActive)?.id ??
    projects?.[0]?.id ??
    CASE_04_PROJECT_ID;

  const activeSummary =
    projects?.find((p) => p.id === resolvedProjectId) ?? null;

  const defaultCaseTitle = isEn ? CASE_04_EN_PROJECT_TITLE : CASE_DOSSIER_TITLE;
  const rawResolvedProjectTitle =
    activeProjectTitle ?? activeSummary?.title ?? defaultCaseTitle;
  const resolvedProjectTitle = formatEditorialProjectTitle(
    rawResolvedProjectTitle,
    isEn,
    resolvedProjectId === CASE_04_PROJECT_ID,
  );
  const isSynthesisStage = stage === 'synthesis';

  const projectItems: ReadonlyArray<
    Pick<ProjectSummary, 'id' | 'title'> & Partial<ProjectSummary>
  > =
    projects && projects.length > 0
      ? projects
      : [
          {
            id: resolvedProjectId,
            title: resolvedProjectTitle,
            isActive: true,
            isCase04Seed: resolvedProjectId === CASE_04_PROJECT_ID,
          },
        ];

  const canDeleteProjects = Boolean(onDeleteProject);
  const openSettings = () => (onOpenModelSetup ?? onOpenPluginConnect)?.();

  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        menuContainerRef.current &&
        target &&
        !menuContainerRef.current.contains(target)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (
      e.key === 'ArrowRight' ||
      e.key === 'ArrowLeft' ||
      e.key === 'Home' ||
      e.key === 'End'
    ) {
      e.preventDefault();
      let nextIdx = idx;
      if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = stages.length - 1;
      else {
        nextIdx =
          (idx + (e.key === 'ArrowLeft' ? stages.length - 1 : 1)) %
          stages.length;
      }
      const nextStage = stages[nextIdx].id;
      onSelectStage(nextStage);
      if (typeof document !== 'undefined') {
        document.getElementById(`desktop-stage-${nextStage}`)?.focus();
      }
    }
  };

  const handleCreateProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed || projectBusy) return;
    if (await onCreateProject?.(trimmed) === false) {
      setCreateFailed(true);
      return;
    }
    setCreateFailed(false);
    setNewTitle('');
    setMenuOpen(false);
  };

  const handleExportActiveProject = async () => {
    if (onExportProject) {
      await onExportProject(resolvedProjectId);
      setMenuOpen(false);
      return;
    }
    if (typeof document !== 'undefined') {
      const link = document.createElement('a');
      link.href = `/api/projects/${encodeURIComponent(resolvedProjectId)}/export`;
      link.download = `${resolvedProjectId}-backup.json`;
      link.style.display = 'none';
      document.body?.appendChild(link);
      link.click();
      link.remove();
    }
    setMenuOpen(false);
  };

  return (
    <>
      <header className="sticky top-0 z-30 w-full h-[52px] shrink-0 lg-header bg-[var(--bg)] border-b border-[var(--border)] flex items-center">
        <div className="w-full px-2 sm:px-3 lg:px-6 h-[52px] flex flex-nowrap items-center justify-between gap-1 lg:gap-2 xl:gap-2.5 2xl:gap-4">
          {/* Left: Wordmark + Return to Hub + Project Switcher */}
          <div ref={menuContainerRef} className="relative flex items-center flex-1 min-w-0">
            <div
              data-testid="topnav-left-overflow-box"
              className="flex items-center gap-1 lg:gap-1.5 xl:gap-2 flex-1 min-w-0 overflow-hidden"
            >
              <button
                type="button"
                data-testid="topnav-brand-cover-btn"
                aria-label={
                  isEn
                    ? 'Return to FieldNotes cover'
                    : '返回 FieldNotes 封面'
                }
                title={
                  isEn
                    ? 'Return to FieldNotes cover'
                    : '返回 FieldNotes 封面'
                }
                onClick={() => {
                  if (onReturnToCover) {
                    onReturnToCover();
                  } else {
                    onSelectStage('sources');
                  }
                }}
                className="fn-hub-brand"
              >
                FieldNotes
              </button>

              <span
                aria-hidden="true"
                className="hidden lg:block h-4 w-px bg-[var(--border)] shrink-0"
              />

              <button
                type="button"
                data-testid="topnav-return-hub-btn"
                aria-label={
                  isEn ? 'Return to Projects Hub' : '返回项目列表'
                }
                title={isEn ? 'Projects Hub' : '返回项目列表'}
                onClick={() => onReturnToHub?.()}
                className="inline-flex h-7 w-[26px] lg:h-8 lg:w-8 2xl:w-auto 2xl:px-2.5 rounded-[6px] bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[11.5px] xl:text-[12.5px] font-medium text-[var(--ink-body)] hover:text-[var(--ink)] items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <LayoutGrid
                  className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
                  aria-hidden="true"
                />
                <span className="hidden 2xl:inline">{isEn ? 'Projects' : '项目列表'}</span>
              </button>

              <button
                type="button"
                data-testid="project-switcher-trigger"
                aria-haspopup="dialog"
                aria-expanded={menuOpen}
                aria-label={
                  isEn
                    ? `Active project: ${resolvedProjectTitle}`
                    : `当前项目：${resolvedProjectTitle}`
                }
                title={resolvedProjectTitle}
                onClick={() => setMenuOpen((prev) => !prev)}
                className={`h-7 lg:h-8 px-1.5 lg:px-2 xl:px-2.5 rounded-[6px] bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] inline-flex items-center gap-1 xl:gap-1.5 text-[11.5px] xl:text-[12.5px] font-medium text-[var(--ink-body)] min-w-0 flex-1 shrink cursor-pointer transition-colors ${
                  isEn
                    ? 'max-w-[96px] sm:max-w-[156px] xl:max-w-[228px]'
                    : 'max-w-[96px] sm:max-w-[164px] lg:max-w-[184px] xl:max-w-[200px]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="hidden lg:block w-2 h-2 rounded-full bg-[var(--accent)] shrink-0"
                />
                <span data-testid="project-switcher-title" className="truncate min-w-0">
                  {resolvedProjectTitle}
                </span>
                <ChevronDown
                  className={`hidden lg:block w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 transition-transform duration-150 ${
                    menuOpen ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>
            </div>

            {menuOpen && (
              <div
                role="dialog"
                aria-label={isEn ? 'Project switcher' : '研究项目切换'}
                data-testid="project-switcher-menu"
                className="absolute left-0 top-[calc(100%+8px)] z-50 w-[min(352px,calc(100vw-3rem))] max-h-[calc(100dvh-8rem)] overflow-y-auto overscroll-contain bg-[var(--surface-elevated)] border border-[var(--border)] rounded-[8px] shadow-[var(--shadow-card)] p-3 space-y-2.5 fn-reveal"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="lg-eyebrow text-[var(--ink-secondary)]">
                    {isEn ? 'Projects' : '项目列表'}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {onOpenGoogleDrive && (
                      <button
                        type="button"
                        data-testid="project-drive-btn"
                        onClick={() => {
                          setMenuOpen(false);
                          onOpenGoogleDrive();
                        }}
                        className="h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <FolderSync
                          className={`w-3 h-3 ${
                            driveConnected ? 'text-[var(--success-text)]' : 'text-[var(--accent-text)]'
                          }`}
                          aria-hidden="true"
                        />
                        <span>Drive</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="project-export-btn"
                      aria-label={
                        isEn
                          ? 'Export project backup'
                          : '导出项目备份'
                      }
                      onClick={() => void handleExportActiveProject()}
                      className="h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <Download
                        className="w-3 h-3 text-[var(--accent-text)]"
                        aria-hidden="true"
                      />
                      <span>{isEn ? 'Export backup' : '导出备份'}</span>
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="project-menu-return-hub-btn"
                  onClick={() => {
                    setMenuOpen(false);
                    onReturnToHub?.();
                  }}
                  className="w-full h-[32px] px-2.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 text-[12.5px] font-semibold text-[var(--accent-text)] inline-flex items-center justify-between gap-2 transition-colors cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <LayoutGrid className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{isEn ? 'All Projects Hub' : '返回项目列表'}</span>
                  </span>
                  <ArrowUpRight aria-hidden="true" className="w-3.5 h-3.5" />
                </button>

                <div
                  role="listbox"
                  aria-label={isEn ? 'Available projects' : '可用研究项目'}
                  className="max-h-[220px] overflow-y-auto fn-scroll space-y-1"
                >
                  {projectItems.map((proj) => {
                    const isCurrent = proj.id === resolvedProjectId;
                    const displayProjTitle = formatEditorialProjectTitle(
                      proj.title,
                      isEn,
                      proj.isCase04Seed || proj.id === CASE_04_PROJECT_ID,
                    );
                    const isSample = Boolean(
                      proj.isCase04Seed || proj.id === CASE_04_PROJECT_ID,
                    );
                    const countsLabel =
                      typeof proj.sliceCount === 'number'
                        ? (proj.sourceCount ?? 0) === 0 && proj.sliceCount === 0
                          ? isEn
                            ? 'No sources yet'
                            : '暂无资料'
                          : isEn
                            ? `${proj.sourceCount ?? 0} ${proj.sourceCount === 1 ? 'source' : 'sources'} · ${proj.sliceCount} ${proj.sliceCount === 1 ? 'excerpt' : 'excerpts'}`
                            : `${proj.sourceCount ?? 0} 份资料 · ${proj.sliceCount} 条摘录`
                        : null;

                    return (
                      <div
                        key={proj.id}
                        className="flex items-center gap-1 min-w-0"
                      >
                        <button
                          type="button"
                          role="option"
                          aria-selected={isCurrent}
                          data-testid={`project-item-${proj.id}`}
                          disabled={projectBusy}
                          onClick={() => {
                            void onSelectProject?.(proj.id);
                            setMenuOpen(false);
                          }}
                          className={`flex-1 min-w-0 rounded-[6px] px-2.5 py-2 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            isCurrent
                              ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--ink)]'
                              : 'border border-transparent hover:bg-[var(--subtle)]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <p
                                className={`text-[13px] wrap-anywhere ${
                                  isCurrent ? 'font-semibold text-[var(--accent-text)]' : 'font-medium text-[var(--ink)]'
                                }`}
                              >
                                {displayProjTitle}
                              </p>
                              {isSample && (
                                <span className="px-1.5 py-0.5 rounded-[4px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[10.5px] font-medium text-[var(--accent-text)] shrink-0">
                                  {isEn ? 'Sample project' : '示例项目'}
                                </span>
                              )}
                            </div>
                            {countsLabel && (
                              <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                                {countsLabel}
                              </p>
                            )}
                          </div>
                          {isCurrent && (
                            <Check
                              className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
                              aria-hidden="true"
                            />
                          )}
                        </button>

                        {canDeleteProjects && (
                          <button
                            type="button"
                            data-testid={`project-delete-${proj.id}`}
                            aria-label={
                              isEn
                                ? `Delete project ${displayProjTitle}`
                                : `删除项目 ${displayProjTitle}`
                            }
                            disabled={projectBusy}
                            onClick={() => {
                              setMenuOpen(false);
                              void onDeleteProject?.(proj.id);
                            }}
                            className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--danger-text)] hover:bg-[var(--danger-tint)] transition-colors shrink-0 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                <form
                  onSubmit={(e) => void handleCreateProjectSubmit(e)}
                  className="pt-2 border-t border-[var(--border-subtle)] flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder={isEn ? 'New blank project…' : '新建空白项目…'}
                    aria-label={isEn ? 'New project title' : '新建项目标题'}
                    data-testid="new-project-input"
                    className="flex-1 min-w-0 h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[13px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="submit"
                    disabled={!newTitle.trim() || projectBusy}
                    data-testid="create-project-btn"
                    className="h-8 px-3 rounded-[6px] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)] border border-[var(--accent-border)] text-[var(--accent-text)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isEn ? 'Create' : '新建'}</span>
                  </button>
                </form>
                {createFailed && (
                  <p role="alert" className="px-3 pb-2 text-xs text-[var(--danger-text)]">
                    {isEn ? 'Could not create the project. Please try again.' : '未能创建项目，请重试。'}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Center: 4 Peer Primary Investigation Stage Tabs (single row across 1024px & 1440px) */}
          <nav
            role="tablist"
            aria-label={isEn ? 'Investigation stages' : '研究阶段导航'}
            className="hidden md:inline-flex items-stretch h-full gap-0.5 xl:gap-1 shrink-0"
          >
            {stages.map((item, idx) => {
              const active = stage === item.id;
              return (
                <button
                  key={item.id}
                  id={`desktop-stage-${item.id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls="main-stage"
                  tabIndex={active ? 0 : -1}
                  title={item.label}
                  onClick={() => onSelectStage(item.id)}
                  onKeyDown={(e) => handleKeyDown(e, idx)}
                  className={`relative ${
                    isEn
                      ? 'px-1 lg:px-1.5 xl:px-2.5 min-[90rem]:px-2.5 gap-0.5 xl:gap-1.5 text-[11.5px] xl:text-[13px]'
                      : 'px-1 lg:px-2 xl:px-3 min-[90rem]:px-3.5 gap-1 xl:gap-1.5 text-[11.5px] lg:text-[12px] xl:text-[13px]'
                  } h-full inline-flex items-center whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                    active
                      ? 'border-[var(--accent)] text-[var(--accent-text)] font-semibold'
                      : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                  }`}
                >
                  <span
                    className={`hidden min-[90rem]:inline text-[11.5px] tabular-nums ${
                      active ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-secondary)]'
                    }`}
                  >
                    {item.step}
                  </span>
                  {compactLabels[item.id] ? (
                    <>
                      <span className="xl:hidden">{compactLabels[item.id]}</span>
                      <span className="hidden xl:inline">{item.label}</span>
                    </>
                  ) : (
                    <span>{item.label}</span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right: Single Primary Cobalt CTA + Sidekick Toggle + Identical Trailing Right Anchors */}
          <div
            className="flex items-center gap-1 lg:gap-1.5 xl:gap-2 shrink-0"
          >
            <button
              type="button"
              data-testid="topnav-add-source-btn"
              aria-label={isEn ? 'Add source' : '添加资料'}
              title={isEn ? 'Add source' : '添加资料'}
              onClick={onOpenAddSource}
              className={`h-7 w-[26px] lg:h-8 lg:w-auto lg:px-2 xl:px-2.5 justify-center rounded-[6px] text-[11.5px] xl:text-[12px] inline-flex items-center gap-1 xl:gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                !isSynthesisStage
                  ? 'bg-[var(--accent)] hover:bg-[var(--accent-hover)] border border-[var(--accent)] hover:border-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold'
                  : 'bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[var(--ink-body)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              <Plus aria-hidden="true" className="w-4 h-4 lg:w-3 lg:h-3" />
              <span className="hidden lg:inline">{isEn ? 'Add source' : '添加资料'}</span>
            </button>

            <button
              type="button"
              data-testid="topnav-export-btn"
              aria-label={isEn ? 'Export report' : '导出报告'}
              title={onExportReport
                ? (isEn ? 'Download report as Markdown' : '下载 Markdown 报告')
                : (isEn ? 'Generate a report in Synthesis first' : '请先在综合成果中生成报告')}
              disabled={isSynthesisStage && !onExportReport}
              onClick={onExportReport ?? (() => onSelectStage('synthesis'))}
              className={`h-7 w-[26px] lg:h-8 lg:w-8 2xl:w-auto 2xl:px-2.5 justify-center rounded-[6px] text-[11.5px] xl:text-[12px] hidden md:inline-flex items-center gap-1 xl:gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed ${
                isSynthesisStage
                  ? 'bg-[var(--accent)] hover:bg-[var(--accent-hover)] border border-[var(--accent)] hover:border-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold'
                  : 'bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[var(--ink-body)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden 2xl:inline">
                {isEn ? 'Export' : '导出报告'}
              </span>
            </button>

            {onToggleSidekickDock && (
              <button
                type="button"
                data-testid="sidekick-dock-toggle"
                aria-expanded={sidekickDockOpen}
                aria-label={
                  sidekickDockOpen
                    ? isEn
                      ? 'Collapse Sidekick Dock'
                      : '收起右侧 Sidekick 栏'
                    : isEn
                      ? 'Expand Sidekick Dock'
                      : '展开右侧 Sidekick 栏'
                }
                title={
                  sidekickDockOpen
                    ? isEn
                      ? 'Collapse Sidekick'
                      : '收起 Sidekick'
                    : isEn
                      ? 'Expand Sidekick'
                      : '展开 Sidekick'
                }
                onClick={onToggleSidekickDock}
                className={`h-7 w-[26px] lg:h-8 lg:w-8 2xl:w-auto 2xl:px-2.5 justify-center rounded-[6px] border text-[12px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  sidekickDockOpen
                    ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                    : 'bg-[var(--surface)] border-[var(--border)] text-[var(--ink-body)] hover:bg-[var(--subtle)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                {sidekickDockOpen ? (
                  <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <PanelRightOpen className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span className="hidden 2xl:inline">Sidekick</span>
              </button>
            )}

            <TopBarControls
              locale={locale}
              onToggleLocale={toggleLocale}
              offline={offline}
              modelConfigured={offline ? false : Boolean(modelConfigured)}
              modelStatus={offline ? null : modelStatus}
              onOpenModelSetup={openSettings}
              langTestId="language-toggle-btn"
              settingsTestId="topnav-settings-btn"
              settingsDotTestId="topnav-settings-status-dot"
            />
          </div>
        </div>
      </header>

      {/* Mobile Bottom Solid Tab Bar (4 Stages) */}
      <nav
        aria-label={isEn ? 'Mobile investigation stages' : '移动端研究阶段导航'}
        className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-[var(--bg)] border-t border-[var(--border)] pb-[env(safe-area-inset-bottom)]"
      >
        <div
          role="tablist"
          aria-label={isEn ? 'Investigation stages' : '研究阶段导航'}
          className="grid grid-cols-4 h-[52px]"
        >
          {stages.map((item) => {
            const Icon = STAGE_ICONS[item.id];
            const active = stage === item.id;
            return (
              <button
                key={item.id}
                id={`mobile-stage-${item.id}`}
                aria-label={item.label}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls="main-stage"
                onClick={() => onSelectStage(item.id)}
                className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
                  active ? 'text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'
                }`}
              >
                <Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                <span
                  className={`text-[11px] leading-tight whitespace-nowrap ${
                    active ? 'font-semibold' : 'font-medium'
                  }`}
                >
                  {compactLabels[item.id] ?? item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
}
