import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, BookOpen, Check, ChevronDown, Download, Folder, FolderInput, FolderOpen, FolderSync, LayoutGrid, Network, PanelRightClose, PanelRightOpen, Plus, Shapes, Trash2, Unlink } from 'lucide-react';
import { CASE_04_PROJECT_ID, CASE_DOSSIER_TITLE, type StageId } from '../domain/data';
import type { ModelOnboardingStatus, ProjectSummary, ProjectWorkspaceDirStatus } from '../domain/apiTypes';
import { isCase04ProjectId } from '../domain/case04Ids';
import { CASE_04_EN_PROJECT_TITLE } from '../domain/case04En';
import { formatShortFolderName, isWorkspaceDirDisconnected } from '../domain/desktopProjectFolder';
import { formatEditorialProjectTitle, getStagesForLocale, useLocale } from '../domain/i18n';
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
  onCreateProject?: (title: string, description?: string, workspaceDir?: string | null) => void | Promise<boolean | string | void>;
  onExportProject?: (projectId: string) => void | Promise<void>;
  onExportReport?: () => void;
  onDeleteProject?: (projectId: string) => void | Promise<void>;
  desktopFolderAvailable?: boolean;
  activeWorkspaceDir?: string | null;
  activeWorkspaceDirStatus?: ProjectWorkspaceDirStatus;
  onOpenActiveProjectFolder?: () => void | Promise<void>;
  onScanImportActiveProjectFolder?: () => void | Promise<void>;
  onRelocateActiveProjectFolder?: () => void | Promise<void>;
  onUnbindActiveProjectFolder?: () => void | Promise<void>;
  defaultProjectMenuOpen?: boolean;
  sidekickDockOpen?: boolean;
  onToggleSidekickDock?: () => void;
  onReturnToCover?: () => void;
  onReturnToHub?: () => void;
}

const STAGE_ICONS: Record<StageId, React.ComponentType<{ className?: string }>> = {
  sources: FolderOpen, ontology: Shapes, studio: Network, synthesis: BookOpen,
};
const CTA_PRIMARY = 'bg-[var(--accent)] hover:bg-[var(--accent-hover)] border border-[var(--accent)] hover:border-[var(--accent-hover)] text-[var(--accent-ink)] font-semibold';
const CTA_SECONDARY = 'bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[var(--ink-body)] hover:text-[var(--ink)] font-medium';
const MENU_UTIL_BTN = 'h-[26px] px-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)]'
  + ' text-[12px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1 cursor-pointer transition-colors';
const TOP_ACT_BTN = 'h-7 lg:h-8 justify-center rounded-[6px] text-[11.5px] xl:text-[12px] items-center gap-1 xl:gap-1.5 whitespace-nowrap shrink-0 cursor-pointer';
const MENU_PANEL_CLS = 'absolute left-0 top-[calc(100%+8px)] z-50 w-[min(352px,calc(100vw-3rem))] max-h-[calc(100dvh-8rem)]'
  + ' overflow-y-auto overscroll-contain bg-[var(--surface-elevated)] border border-[var(--border)] rounded-[8px] shadow-[var(--shadow-card)] p-3 space-y-2.5 fn-reveal';
const MENU_HUB_BTN = 'w-full h-[32px] px-2.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)]'
  + ' hover:bg-[var(--accent-border)]/70 text-[12.5px] font-semibold text-[var(--accent-text)] inline-flex items-center justify-between gap-2 cursor-pointer';
const DISABLED_CLS = 'disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';

export function getTopNavSettingsInfo(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured: boolean,
  isEn: boolean,
  offline = false,
): { engineLabel: string; isReady: boolean; title: string } {
  if (offline) return { engineLabel: isEn ? 'Offline' : '离线模式', isReady: false, title: isEn ? 'AI Settings · Offline' : 'AI 设置 · 离线模式' };
  const r = resolveActiveConversationEngine(modelStatus, modelConfigured, isEn ? 'en' : 'zh');
  return { engineLabel: r.serviceLabel, isReady: r.isReady, title: r.title };
}

export function TopNav({
  stage, onSelectStage, onOpenAddSource, offline = false, modelConfigured = true, modelStatus,
  onOpenModelSetup, onOpenPluginConnect, driveConnected = false, onOpenGoogleDrive, projects,
  activeProjectId, activeProjectTitle, projectBusy = false, onSelectProject, onCreateProject,
  onExportProject, onExportReport, onDeleteProject,
  desktopFolderAvailable = false, activeWorkspaceDir, activeWorkspaceDirStatus,
  onOpenActiveProjectFolder, onScanImportActiveProjectFolder,
  onRelocateActiveProjectFolder, onUnbindActiveProjectFolder,
  defaultProjectMenuOpen = false,
  sidekickDockOpen = true, onToggleSidekickDock, onReturnToCover, onReturnToHub,
}: TopNavProps) {
  const { locale, toggleLocale } = useLocale();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const stages = getStagesForLocale(locale);
  const compactLabels: Partial<Record<StageId, string>> = isEn ? { sources: 'Curation', studio: 'Graph' } : {};

  const [menuOpen, setMenuOpen] = useState(defaultProjectMenuOpen);
  const [createFailed, setCreateFailed] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const menuContainerRef = useRef<HTMLDivElement>(null);

  const resolvedProjectId = activeProjectId ?? projects?.find((p) => p.isActive)?.id ?? projects?.[0]?.id ?? CASE_04_PROJECT_ID;
  const activeSummary = projects?.find((p) => p.id === resolvedProjectId) ?? null;
  const isResolvedSample = activeSummary?.isCase04Seed ?? isCase04ProjectId(resolvedProjectId);
  const resolvedWorkspaceDir = activeWorkspaceDir !== undefined ? activeWorkspaceDir : (activeSummary?.workspaceDir ?? null);
  const resolvedWorkspaceDirStatus = activeWorkspaceDirStatus ?? activeSummary?.workspaceDirStatus;
  const activeFolderDisconnected = Boolean(resolvedWorkspaceDir) && isWorkspaceDirDisconnected(resolvedWorkspaceDirStatus);
  const resolvedFolderName = formatShortFolderName(resolvedWorkspaceDir);
  const resolvedProjectTitle = formatEditorialProjectTitle(
    activeProjectTitle ?? activeSummary?.title ?? t(CASE_DOSSIER_TITLE, CASE_04_EN_PROJECT_TITLE),
    isEn, isResolvedSample,);
  const isSynthesisStage = stage === 'synthesis';
  const projectItems: ReadonlyArray<Pick<ProjectSummary, 'id' | 'title'> & Partial<ProjectSummary>> = projects && projects.length > 0
      ? projects
      : [{ id: resolvedProjectId, title: resolvedProjectTitle, isActive: true, isCase04Seed: isResolvedSample }];
  const canDeleteProjects = Boolean(onDeleteProject);
  const openSettings = () => (onOpenModelSetup ?? onOpenPluginConnect)?.();

  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuContainerRef.current && e.target instanceof Node && !menuContainerRef.current.contains(e.target)) setMenuOpen(false);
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

  const handleStageKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const nextIdx = e.key === 'Home' ? 0 : e.key === 'End' ? stages.length - 1 : (idx + (e.key === 'ArrowLeft' ? stages.length - 1 : 1)) % stages.length;
    const nextStage = stages[nextIdx]!.id;
    onSelectStage(nextStage);
    if (typeof document !== 'undefined') document.getElementById(`desktop-stage-${nextStage}`)?.focus();
  };

  const handleCreateProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed || projectBusy) return;
    const res = await onCreateProject?.(trimmed);
    if (res === false || (typeof res === 'string' && res.trim().length > 0)) return setCreateFailed(true);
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

  const closeAnd = (fn?: () => void) => {
    setMenuOpen(false);
    fn?.();
  };
  const countLabel = (proj: Partial<ProjectSummary>) => {
    if (typeof proj.sliceCount !== 'number') return null;
    const s = proj.sourceCount ?? 0;
    if (s === 0 && proj.sliceCount === 0) return t('暂无资料', 'No sources yet');
    return isEn ? `${s} ${s === 1 ? 'source' : 'sources'} · ${proj.sliceCount} ${proj.sliceCount === 1 ? 'excerpt' : 'excerpts'}` : `${s} 份资料 · ${proj.sliceCount} 条摘录`;
  };

  return (
    <>
      <header className="sticky top-0 z-30 w-full h-[52px] shrink-0 lg-header bg-[var(--bg)] border-b border-[var(--border)] flex items-center">
        <div className="w-full px-2 sm:px-3 lg:px-6 h-[52px] flex flex-nowrap items-center justify-between gap-1 lg:gap-2 xl:gap-2.5 2xl:gap-4">
          <div ref={menuContainerRef} className="relative flex items-center flex-1 min-w-0">
            <div data-testid="topnav-left-overflow-box" className="flex items-center gap-1 lg:gap-1.5 xl:gap-2 flex-1 min-w-0 overflow-hidden">
              <button type="button" data-testid="topnav-brand-cover-btn" className="fn-hub-brand"
                aria-label={t('返回 FieldNotes 封面', 'Return to FieldNotes cover')} title={t('返回 FieldNotes 封面', 'Return to FieldNotes cover')}
                onClick={() => (onReturnToCover ? onReturnToCover() : onSelectStage('sources'))}>
                FieldNotes
              </button>
              <span aria-hidden="true" className="hidden lg:block h-4 w-px bg-[var(--border)] shrink-0" />
              <button type="button" data-testid="topnav-return-hub-btn" onClick={() => onReturnToHub?.()}
                aria-label={t('返回项目列表', 'Return to Projects Hub')} title={t('返回项目列表', 'Projects Hub')}
                className={`${TOP_ACT_BTN} inline-flex w-[26px] lg:w-8 2xl:w-auto 2xl:px-2.5 ${CTA_SECONDARY} transition-colors`}>
                <LayoutGrid className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                <span className="hidden 2xl:inline">{t('项目列表', 'Projects')}</span>
              </button>
              <button type="button" data-testid="project-switcher-trigger" aria-haspopup="dialog" aria-expanded={menuOpen}
                aria-label={t(`当前项目：${resolvedProjectTitle}`, `Active project: ${resolvedProjectTitle}`)} title={resolvedProjectTitle} onClick={() => setMenuOpen((prev) => !prev)}
                className={`h-7 lg:h-8 px-1.5 lg:px-2 xl:px-2.5 rounded-[6px] ${CTA_SECONDARY} inline-flex items-center gap-1 xl:gap-1.5 text-[11.5px] xl:text-[12.5px] min-w-0 flex-1 shrink cursor-pointer ${
                  isEn ? 'max-w-[96px] sm:max-w-[156px] xl:max-w-[228px]' : 'max-w-[96px] sm:max-w-[164px] lg:max-w-[184px] xl:max-w-[200px]'
                }`}>
                <span aria-hidden="true" className="hidden lg:block w-2 h-2 rounded-full bg-[var(--accent)] shrink-0" />
                <span data-testid="project-switcher-title" className="truncate min-w-0">{resolvedProjectTitle}</span>
                <ChevronDown className={`hidden lg:block w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0 transition-transform duration-150 ${menuOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
            </div>

            {menuOpen && (
              <div role="dialog" aria-label={t('研究项目切换', 'Project switcher')} data-testid="project-switcher-menu" className={MENU_PANEL_CLS}>
                <div className="flex items-center justify-between gap-2">
                  <span className="lg-eyebrow text-[var(--ink-secondary)]">{t('项目列表', 'Projects')}</span>
                  <div className="flex items-center gap-1.5">
                    {onOpenGoogleDrive && (
                      <button type="button" data-testid="project-drive-btn" className={MENU_UTIL_BTN} onClick={() => closeAnd(onOpenGoogleDrive)}>
                        <FolderSync className={`w-3 h-3 ${driveConnected ? 'text-[var(--success-text)]' : 'text-[var(--accent-text)]'}`} aria-hidden="true" />
                        <span>Drive</span>
                      </button>
                    )}
                    <button type="button" data-testid="project-export-btn" aria-label={t('导出项目备份', 'Export project backup')}
                      onClick={() => void handleExportActiveProject()} className={MENU_UTIL_BTN}>
                      <Download className="w-3 h-3 text-[var(--accent-text)]" aria-hidden="true" />
                      <span>{t('导出备份', 'Export backup')}</span>
                    </button>
                  </div>
                </div>

                <button type="button" data-testid="project-menu-return-hub-btn" onClick={() => closeAnd(onReturnToHub)} className={MENU_HUB_BTN}>
                  <span className="inline-flex items-center gap-1.5">
                    <LayoutGrid className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('返回项目列表', 'All Projects Hub')}</span>
                  </span>
                  <ArrowUpRight aria-hidden="true" className="w-3.5 h-3.5" />
                </button>

                <div role="listbox" aria-label={t('可用研究项目', 'Available projects')} className="max-h-[220px] overflow-y-auto fn-scroll space-y-1">
                  {projectItems.map((proj) => {
                    const isCurrent = proj.id === resolvedProjectId;
                    const isSample = Boolean(proj.isCase04Seed || isCase04ProjectId(proj.id));
                    const displayTitle = formatEditorialProjectTitle(proj.title, isEn, isSample);
                    const counts = countLabel(proj);
                    return (
                      <div key={proj.id} className="flex items-center gap-1 min-w-0">
                        <button type="button" role="option" aria-selected={isCurrent} data-testid={`project-item-${proj.id}`} disabled={projectBusy} onClick={() => {
                            void onSelectProject?.(proj.id);
                            setMenuOpen(false);
                          }}
                          className={`flex-1 min-w-0 rounded-[6px] px-2.5 py-2 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            isCurrent ? 'bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--ink)]' : 'border border-transparent hover:bg-[var(--subtle)]'
                          }`}>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <p className={`text-[13px] wrap-anywhere ${isCurrent ? 'font-semibold text-[var(--accent-text)]' : 'font-medium text-[var(--ink)]'}`}>{displayTitle}</p>
                              {isSample && (
                                <span className="px-1.5 py-0.5 rounded-[4px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[10.5px] font-medium text-[var(--accent-text)] shrink-0">
                                  {t('示例项目', 'Sample project')}
                                </span>
                              )}
                            </div>
                            {counts && <p className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">{counts}</p>}
                          </div>
                          {isCurrent && <Check className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />}
                        </button>
                        {canDeleteProjects && (
                          <button type="button" data-testid={`project-delete-${proj.id}`} disabled={projectBusy} aria-label={t(`删除项目 ${displayTitle}`, `Delete project ${displayTitle}`)}
                            onClick={() => closeAnd(() => void onDeleteProject?.(proj.id))} className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer
                              text-[var(--ink-secondary)] hover:text-[var(--danger-text)] hover:bg-[var(--danger-tint)]">
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>);
                  })}
                </div>

                {desktopFolderAvailable && (
                  <section
                    data-testid="project-folder-section"
                    aria-label={t('本地项目文件夹', 'Local project folder')}
                    className="pt-2 border-t border-[var(--border-subtle)] space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-[11.5px] font-medium text-[var(--ink-secondary)] shrink-0">
                        {t('本地文件夹', 'Project folder')}
                      </span>
                      {resolvedWorkspaceDir && (
                        <span
                          title={resolvedWorkspaceDir}
                          className={`text-[11.5px] truncate ${activeFolderDisconnected ? 'text-[var(--tension-text)] font-medium' : 'text-[var(--ink)]'}`}
                        >
                          {resolvedFolderName}
                        </span>
                      )}
                    </div>

                    {resolvedWorkspaceDir ? (
                      <>
                        {activeFolderDisconnected && (
                          <div className="rounded-[6px] bg-[var(--tension-tint)] border border-[var(--tension)] px-2.5 py-2 flex items-start gap-1.5 text-[11.5px] leading-snug text-[var(--tension-text)]">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                            <span>
                              {t(
                                '文件夹未连接，项目编辑与分析不受影响',
                                'Folder disconnected — project work is unaffected',
                              )}
                            </span>
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-1.5">
                          {!activeFolderDisconnected && (
                            <>
                              <button
                                type="button"
                                data-testid="project-folder-open-btn"
                                onClick={() => closeAnd(() => void onOpenActiveProjectFolder?.())}
                                className={MENU_UTIL_BTN}
                              >
                                <FolderOpen className="w-3 h-3 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                                <span>{t('打开文件夹', 'Open folder')}</span>
                              </button>
                              <button
                                type="button"
                                data-testid="project-folder-scan-btn"
                                onClick={() => closeAnd(() => void onScanImportActiveProjectFolder?.())}
                                className={MENU_UTIL_BTN}
                              >
                                <FolderInput className="w-3 h-3 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                                <span>{t('扫描导入', 'Scan & import')}</span>
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            data-testid="project-folder-relocate-btn"
                            onClick={() => closeAnd(() => void onRelocateActiveProjectFolder?.())}
                            className={MENU_UTIL_BTN}
                          >
                            <FolderSync className={`w-3 h-3 shrink-0 ${activeFolderDisconnected ? 'text-[var(--tension-text)]' : 'text-[var(--ink-secondary)]'}`} aria-hidden="true" />
                            <span>{activeFolderDisconnected ? t('重新定位', 'Relocate folder') : t('更换位置', 'Change folder')}</span>
                          </button>
                          <button
                            type="button"
                            data-testid="project-folder-unbind-btn"
                            onClick={() => closeAnd(() => void onUnbindActiveProjectFolder?.())}
                            className={MENU_UTIL_BTN}
                          >
                            <Unlink className="w-3 h-3 text-[var(--ink-secondary)] shrink-0" aria-hidden="true" />
                            <span>{t('解除关联', 'Unlink')}</span>
                          </button>
                        </div>
                      </>
                    ) : (
                      <button
                        type="button"
                        data-testid="project-folder-relocate-btn"
                        onClick={() => closeAnd(() => void onRelocateActiveProjectFolder?.())}
                        className={MENU_UTIL_BTN}
                      >
                        <Folder className="w-3 h-3 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                        <span>{t('关联本地文件夹', 'Link local folder')}</span>
                      </button>
                    )}
                  </section>
                )}

                <form onSubmit={(e) => void handleCreateProjectSubmit(e)} className="pt-2 border-t border-[var(--border-subtle)] flex items-center gap-1.5">
                  <input type="text" value={newTitle} onChange={(e) => setNewTitle(e.target.value)}
                    placeholder={t('新建空白项目…', 'New blank project…')} aria-label={t('新建项目标题', 'New project title')} data-testid="new-project-input"
                    className="flex-1 min-w-0 h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[13px]
                      text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]" />
                  <button type="submit" disabled={!newTitle.trim() || projectBusy} data-testid="create-project-btn"
                    className={`h-8 px-3 rounded-[6px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)]
                      ${DISABLED_CLS} text-[12.5px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer`}>
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('新建', 'Create')}</span>
                  </button>
                </form>
                {createFailed && <p role="alert" className="px-3 pb-2 text-xs text-[var(--danger-text)]">{t('未能创建项目，请重试。', 'Could not create the project. Please try again.')}</p>}
              </div>
            )}
          </div>

          <nav role="tablist" aria-label={t('研究阶段导航', 'Investigation stages')} className="hidden md:inline-flex items-stretch h-full gap-0.5 xl:gap-1 shrink-0">
            {stages.map((item, idx) => {
              const active = stage === item.id;
              const padCls = isEn
                ? 'px-1 lg:px-1.5 xl:px-2.5 gap-0.5 xl:gap-1.5 text-[11.5px] xl:text-[13px]'
                : 'px-1 lg:px-2 xl:px-3 min-[90rem]:px-3.5 gap-1 xl:gap-1.5 text-[11.5px] lg:text-[12px] xl:text-[13px]';
              return (
                <button key={item.id} id={`desktop-stage-${item.id}`} type="button" role="tab" aria-selected={active} aria-controls="main-stage"
                  tabIndex={active ? 0 : -1} title={item.label} onClick={() => onSelectStage(item.id)} onKeyDown={(e) => handleStageKeyDown(e, idx)}
                  className={`relative ${padCls} h-full inline-flex items-center whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                    active ? 'border-[var(--accent)] text-[var(--accent-text)] font-semibold' : 'border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                  }`}>
                  <span className={`hidden min-[90rem]:inline text-[11.5px] tabular-nums ${active ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-secondary)]'}`}>{item.step}</span>
                  {compactLabels[item.id] ? <><span className="xl:hidden">{compactLabels[item.id]}</span><span className="hidden xl:inline">{item.label}</span></> : <span>{item.label}</span>}
                </button>);
            })}
          </nav>

          <div className="flex items-center gap-1 lg:gap-1.5 xl:gap-2 shrink-0">
            <button type="button" data-testid="topnav-add-source-btn" aria-label={t('添加资料', 'Add source')} title={t('添加资料', 'Add source')} onClick={onOpenAddSource}
              className={`${TOP_ACT_BTN} inline-flex w-[26px] lg:w-auto lg:px-2 xl:px-2.5 ${!isSynthesisStage ? CTA_PRIMARY : CTA_SECONDARY}`}>
              <Plus aria-hidden="true" className="w-4 h-4 lg:w-3 lg:h-3" />
              <span className="hidden lg:inline">{t('添加资料', 'Add source')}</span>
            </button>

            <button type="button" data-testid="topnav-export-btn" aria-label={t('导出报告', 'Export report')}
              title={onExportReport ? t('下载 Markdown 报告', 'Download report as Markdown') : t('请先在综合成果中生成报告', 'Generate a report in Synthesis first')}
              disabled={isSynthesisStage && !onExportReport} onClick={onExportReport ?? (() => onSelectStage('synthesis'))}
              className={`${TOP_ACT_BTN} w-[26px] lg:w-8 2xl:w-auto 2xl:px-2.5 hidden md:inline-flex ${DISABLED_CLS} ${isSynthesisStage ? CTA_PRIMARY : CTA_SECONDARY}`}>
              <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden 2xl:inline">{t('导出报告', 'Export')}</span>
            </button>

            {onToggleSidekickDock && (
              <button type="button" data-testid="sidekick-dock-toggle" aria-expanded={sidekickDockOpen}
                aria-label={sidekickDockOpen ? t('收起右侧 Sidekick 栏', 'Collapse Sidekick Dock') : t('展开右侧 Sidekick 栏', 'Expand Sidekick Dock')}
                title={sidekickDockOpen ? t('收起 Sidekick', 'Collapse Sidekick') : t('展开 Sidekick', 'Expand Sidekick')} onClick={onToggleSidekickDock}
                className={`${TOP_ACT_BTN} inline-flex w-[26px] lg:w-8 2xl:w-auto 2xl:px-2.5 border text-[12px] ${
                  sidekickDockOpen ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold' : CTA_SECONDARY
                }`}>
                {sidekickDockOpen ? <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" /> : <PanelRightOpen className="w-3.5 h-3.5" aria-hidden="true" />}
                <span className="hidden 2xl:inline">Sidekick</span>
              </button>
            )}

            <TopBarControls locale={locale} onToggleLocale={toggleLocale} offline={offline}
              modelConfigured={offline ? false : Boolean(modelConfigured)} modelStatus={offline ? null : modelStatus} onOpenModelSetup={openSettings} langTestId="language-toggle-btn"
              settingsTestId="topnav-settings-btn" settingsDotTestId="topnav-settings-status-dot" />
          </div>
        </div>
      </header>

      <nav aria-label={t('移动端研究阶段导航', 'Mobile investigation stages')}
        className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-[var(--bg)] border-t border-[var(--border)] pb-[env(safe-area-inset-bottom)]">
        <div role="tablist" aria-label={t('研究阶段导航', 'Investigation stages')} className="grid grid-cols-4 h-[52px]">
          {stages.map((item) => {
            const Icon = STAGE_ICONS[item.id];
            const active = stage === item.id;
            return (
              <button key={item.id} id={`mobile-stage-${item.id}`} aria-label={item.label} type="button" role="tab"
                aria-selected={active} aria-controls="main-stage" onClick={() => onSelectStage(item.id)}
                className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${active ? 'text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'}`}>
                <Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                <span className={`text-[11px] leading-tight whitespace-nowrap ${active ? 'font-semibold' : 'font-medium'}`}>{compactLabels[item.id] ?? item.label}</span>
              </button>);
          })}
        </div>
      </nav>
    </>);
}
