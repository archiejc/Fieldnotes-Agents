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
  getCliHarnessCompactLabel,
  getStagesForLocale,
  isSupportedSidekickCliId,
  useLocale,
} from '../domain/i18n';

export interface TopNavProps {
  stage: StageId;
  onSelectStage: (stage: StageId) => void;
  onOpenAddSource: () => void;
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
): { engineLabel: string; isReady: boolean; title: string } {
  const locale = isEn ? 'en' : 'zh';
  if (!modelStatus) {
    const isReady = Boolean(modelConfigured);
    const engineLabel = isEn ? 'AI Engine' : 'AI 引擎';
    const statusText = isReady
      ? isEn
        ? 'Ready'
        : '已就绪'
      : isEn
        ? 'Disconnected'
        : '未连接';
    return {
      engineLabel,
      isReady,
      title: isEn
        ? `AI Engine Settings · ${engineLabel} · ${statusText}`
        : `AI 引擎设置 · ${engineLabel} · ${statusText}`,
    };
  }

  const slot = modelStatus.slots?.deep_reasoning?.configured
    ? modelStatus.slots.deep_reasoning
    : modelStatus.slots?.fast_extract?.configured
      ? modelStatus.slots.fast_extract
      : modelStatus.slots?.deep_reasoning ?? modelStatus.slots?.fast_extract ?? null;

  let engineLabel = isEn ? 'Unconfigured' : '未配置';
  if (
    modelStatus.activeCliHarnessId &&
    isSupportedSidekickCliId(modelStatus.activeCliHarnessId)
  ) {
    engineLabel =
      modelStatus.activeCliHarnessId === 'dsh'
        ? 'Dsh'
        : getCliHarnessCompactLabel(modelStatus.activeCliHarnessId, locale);
  } else if (slot) {
    const kind = slot.providerKind ?? '';
    const pid = slot.providerId ?? '';
    const plabel = slot.providerLabel ?? '';
    if (kind === 'codex_cli' || pid === 'prov-host-codex' || pid === 'prov-host-codex-key') {
      engineLabel = 'Codex';
    } else if (
      kind === 'antigravity_acp' ||
      pid === 'prov-host-agy' ||
      pid === 'prov-host-agy-gemini'
    ) {
      engineLabel = 'Antigravity';
    } else if (kind === 'pi_cli' || pid === 'cli:pi' || pid.startsWith('prov-pi-cli')) {
      engineLabel = isEn ? 'Local Deploy' : '本地部署';
    } else if (kind === 'claude_cli' || pid === 'prov-host-claude' || /claude/i.test(plabel)) {
      engineLabel = 'Claude Code';
    } else if (kind === 'dsh_cli' || pid === 'cli:dsh') {
      engineLabel = 'Dsh';
    } else if (pid === 'prov-host-deepseek' || /deepseek/i.test(plabel)) {
      engineLabel = 'DeepSeek';
    } else if (kind === 'gemini_api') {
      engineLabel = 'Gemini';
    } else if (kind === 'vertex_adc') {
      engineLabel = 'Vertex AI';
    } else if (plabel) {
      engineLabel = plabel;
    }
  }

  let isReady = Boolean(modelStatus.configured);
  if (
    isReady &&
    modelStatus.activeCliHarnessId &&
    Array.isArray(modelStatus.cliHarnesses) &&
    modelStatus.cliHarnesses.length > 0
  ) {
    const activeHarness = modelStatus.cliHarnesses.find(
      (h) => h.id === modelStatus.activeCliHarnessId,
    );
    if (activeHarness) {
      isReady =
        Boolean(activeHarness.ready) ||
        (activeHarness.id === 'pi' && Boolean(modelStatus.localDeploy?.healthy));
    }
  }

  const statusText = isReady
    ? isEn
      ? 'Ready'
      : '已就绪'
    : isEn
      ? 'Disconnected'
      : '未连接';
  return {
    engineLabel,
    isReady,
    title: isEn
      ? `AI Engine Settings · ${engineLabel} · ${statusText}`
      : `AI 引擎设置 · ${engineLabel} · ${statusText}`,
  };
}

export function TopNav({
  stage,
  onSelectStage,
  onOpenAddSource,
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
  const settingsInfo = getTopNavSettingsInfo(modelStatus, modelConfigured, isEn);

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
      <header className="sticky top-0 z-30 w-full h-[52px] shrink-0 lg-header bg-[#FFFFFF] border-b border-[#E8EAEE] flex items-center">
        <div className="w-full px-6 max-[24rem]:px-2 h-[52px] flex flex-nowrap items-center justify-between gap-1 sm:gap-2 min-[90rem]:gap-4">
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
                className="hidden lg:block h-4 w-px bg-[#E8EAEE] shrink-0"
              />

              <button
                type="button"
                data-testid="topnav-return-hub-btn"
                aria-label={
                  isEn ? 'Return to Projects Hub' : '返回项目列表'
                }
                title={isEn ? 'Projects Hub' : '返回项目列表'}
                onClick={() => onReturnToHub?.()}
                className="h-8 w-8 lg:w-auto lg:px-1.5 xl:px-2.5 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[11.5px] xl:text-[12.5px] font-medium text-[#232730] hover:text-[#111318] inline-flex items-center justify-center gap-1 xl:gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <LayoutGrid
                  className="w-3.5 h-3.5 text-[#1A4BE0] shrink-0"
                  aria-hidden="true"
                />
                <span className="hidden lg:inline">{isEn ? 'Projects' : '项目列表'}</span>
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
                className={`h-[32px] px-1 sm:px-2 xl:px-2.5 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] inline-flex items-center gap-1 xl:gap-1.5 text-[11.5px] xl:text-[12.5px] font-medium text-[#232730] min-w-0 shrink cursor-pointer transition-colors ${
                  isEn
                    ? 'max-w-[148px] sm:max-w-[156px] xl:max-w-[228px]'
                    : 'max-w-[132px] sm:max-w-[164px] lg:max-w-[184px] xl:max-w-[200px]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="hidden sm:block w-2 h-2 rounded-full bg-[#1A4BE0] shrink-0"
                />
                <span data-testid="project-switcher-title" className="truncate min-w-0">
                  {resolvedProjectTitle}
                </span>
                <ChevronDown
                  className={`max-[22rem]:hidden w-3.5 h-3.5 text-[#5A606D] shrink-0 transition-transform duration-150 ${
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
                className="absolute left-0 top-[calc(100%+8px)] z-50 w-[min(352px,calc(100vw-3rem))] max-h-[calc(100dvh-8rem)] overflow-y-auto overscroll-contain bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] shadow-[0_10px_28px_rgba(17,19,24,0.08)] p-3 space-y-2.5 fn-reveal"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="lg-eyebrow text-[#5A606D]">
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
                        className="h-[26px] px-2 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12px] font-medium text-[#232730] inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <FolderSync
                          className={`w-3 h-3 ${
                            driveConnected ? 'text-[#16A34A]' : 'text-[#1A4BE0]'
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
                      className="h-[26px] px-2 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] hover:bg-[#F4F5F7] text-[12px] font-medium text-[#232730] inline-flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <Download
                        className="w-3 h-3 text-[#1A4BE0]"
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
                  className="w-full h-[32px] px-2.5 rounded-[6px] border border-[#D8E5FD] bg-[#EEF3FE] hover:bg-[#D8E5FD]/70 text-[12.5px] font-semibold text-[#1A4BE0] inline-flex items-center justify-between gap-2 transition-colors cursor-pointer"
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
                              ? 'bg-[#EEF3FE] border border-[#D8E5FD] text-[#111318]'
                              : 'border border-transparent hover:bg-[#F4F5F7]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <p
                                className={`text-[13px] wrap-anywhere ${
                                  isCurrent ? 'font-semibold text-[#1A4BE0]' : 'font-medium text-[#111318]'
                                }`}
                              >
                                {displayProjTitle}
                              </p>
                              {isSample && (
                                <span className="px-1.5 py-0.5 rounded-[4px] bg-[#EEF3FE] border border-[#D8E5FD] text-[10.5px] font-medium text-[#1A4BE0] shrink-0">
                                  {isEn ? 'Sample project' : '示例项目'}
                                </span>
                              )}
                            </div>
                            {countsLabel && (
                              <p className="text-[11.5px] text-[#5A606D] tabular-nums">
                                {countsLabel}
                              </p>
                            )}
                          </div>
                          {isCurrent && (
                            <Check
                              className="w-3.5 h-3.5 text-[#1A4BE0] shrink-0"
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
                            className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#A63446] hover:bg-[#FAECEE] transition-colors shrink-0 cursor-pointer"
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
                  className="pt-2 border-t border-[#F0F2F5] flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder={isEn ? 'New blank project…' : '新建空白项目…'}
                    aria-label={isEn ? 'New project title' : '新建项目标题'}
                    data-testid="new-project-input"
                    className="flex-1 min-w-0 h-8 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] px-2.5 text-[13px] text-[#111318] focus:outline-none focus:border-[#1A4BE0]"
                  />
                  <button
                    type="submit"
                    disabled={!newTitle.trim() || projectBusy}
                    data-testid="create-project-btn"
                    className="h-8 px-3 rounded-[6px] bg-[#EEF3FE] hover:bg-[#D8E5FD] border border-[#D8E5FD] text-[#1A4BE0] disabled:bg-[#F4F5F7] disabled:border-[#E8EAEE] disabled:text-[#8A919E] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isEn ? 'Create' : '新建'}</span>
                  </button>
                </form>
                {createFailed && (
                  <p role="alert" className="px-3 pb-2 text-xs text-[#AD2C22]">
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
                      ? 'px-1.5 xl:px-2.5 min-[90rem]:px-3.5 gap-0.5 xl:gap-1.5 text-[11.5px] xl:text-[13px]'
                      : 'px-1.5 lg:px-2 xl:px-3.5 gap-1 xl:gap-1.5 text-[11.5px] lg:text-[12px] xl:text-[13px]'
                  } h-full inline-flex items-center whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                    active
                      ? 'border-[#1A4BE0] text-[#1A4BE0] font-semibold'
                      : 'border-transparent text-[#5A606D] hover:text-[#111318] font-medium'
                  }`}
                >
                  <span
                    className={`hidden lg:inline text-[11px] xl:text-[11.5px] tabular-nums ${
                      active ? 'text-[#1A4BE0] font-semibold' : 'text-[#5A606D]'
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
            className={`flex items-center ${
              isEn ? 'gap-1 xl:gap-2' : 'gap-1 lg:gap-1.5 xl:gap-2'
            } shrink-0`}
          >
            <button
              type="button"
              data-testid="topnav-add-source-btn"
              aria-label={isEn ? 'Add source' : '添加资料'}
              title={isEn ? 'Add source' : '添加资料'}
              onClick={onOpenAddSource}
              className={`h-8 w-8 lg:w-auto lg:px-2 xl:px-3 justify-center rounded-[6px] text-[11.5px] xl:text-[12px] inline-flex items-center gap-1 xl:gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                !isSynthesisStage
                  ? 'bg-[#1A4BE0] hover:bg-[#153DB8] border border-[#1A4BE0] hover:border-[#153DB8] text-[#FFFFFF] font-semibold'
                  : 'bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[#232730] hover:text-[#111318] font-medium'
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
              className={`h-8 w-8 lg:w-auto lg:px-2 xl:px-3 justify-center rounded-[6px] text-[11.5px] xl:text-[12px] hidden md:inline-flex items-center gap-1 xl:gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                isSynthesisStage
                  ? 'bg-[#1A4BE0] hover:bg-[#153DB8] border border-[#1A4BE0] hover:border-[#153DB8] text-[#FFFFFF] font-semibold'
                  : 'bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[#232730] hover:text-[#111318] font-medium'
              }`}
            >
              <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {isEn ? (
                <>
                  <span className="hidden lg:inline min-[90rem]:hidden">Export</span>
                  <span className="hidden min-[90rem]:inline">Export report</span>
                </>
              ) : (
                <span className="hidden lg:inline">导出报告</span>
              )}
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
                className={`h-8 w-8 min-[90rem]:w-auto min-[90rem]:px-2.5 justify-center rounded-[6px] border text-[12px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  sidekickDockOpen
                    ? 'bg-[#EEF3FE] border-[#D8E5FD] text-[#1A4BE0] font-semibold'
                    : 'bg-[#FFFFFF] border-[#E8EAEE] text-[#232730] hover:bg-[#F4F5F7] hover:text-[#111318] font-medium'
                }`}
              >
                {sidekickDockOpen ? (
                  <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <PanelRightOpen className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span className="hidden min-[90rem]:inline">Sidekick</span>
              </button>
            )}

            <div className="inline-flex items-center gap-1 sm:gap-2 shrink-0 max-sm:*:w-8 max-sm:*:px-0! max-sm:*:gap-1! max-sm:*:justify-center">
              <button
                type="button"
                data-testid="language-toggle-btn"
                aria-label={
                  isEn ? 'Switch language to Chinese' : '切换界面语言为英文'
                }
                title={isEn ? 'Switch to 中文' : '切换为 English'}
                onClick={toggleLocale}
                className="fn-hub-ctrl-btn"
              >
                <span className="sm:hidden">{isEn ? '中' : 'EN'}</span>
                <span className="hidden sm:inline">中 / EN</span>
              </button>

              <button
                type="button"
                data-testid="topnav-settings-btn"
                aria-label={settingsInfo.title}
                title={settingsInfo.title}
                onClick={() => (onOpenModelSetup ?? onOpenPluginConnect)?.()}
                className="fn-hub-ctrl-btn"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <circle
                    cx="8"
                    cy="8"
                    r="2.2"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                  />
                  <path
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"
                  />
                </svg>
                <span
                  data-testid="topnav-settings-status-dot"
                  className="w-[7px] h-[7px] rounded-full shrink-0"
                  style={{
                    backgroundColor: settingsInfo.isReady ? '#16A34A' : '#9AA1AE',
                  }}
                  title={settingsInfo.title}
                  aria-label={settingsInfo.title}
                />
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Mobile Bottom Solid Tab Bar (4 Stages) */}
      <nav
        aria-label={isEn ? 'Mobile investigation stages' : '移动端研究阶段导航'}
        className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-[#FFFFFF] border-t border-[#E8EAEE] pb-[env(safe-area-inset-bottom)]"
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
                  active ? 'text-[#1A4BE0]' : 'text-[#5A606D]'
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
