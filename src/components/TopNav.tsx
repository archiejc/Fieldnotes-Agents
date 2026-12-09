import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  Download,
  FolderOpen,
  FolderSync,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Shapes,
  Terminal,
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
import { getCliHarnessCompactLabel, getStagesForLocale, useLocale } from '../domain/i18n';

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
  onSelectProject?: (projectId: string) => void | Promise<void>;
  onCreateProject?: (title: string, description?: string) => void | Promise<void>;
  onExportProject?: (projectId: string) => void | Promise<void>;
  onDeleteProject?: (projectId: string) => void | Promise<void>;
  defaultProjectMenuOpen?: boolean;
  sidekickDockOpen?: boolean;
  onToggleSidekickDock?: () => void;
}

const STAGE_ICONS: Record<StageId, React.ComponentType<{ className?: string }>> = {
  sources: FolderOpen,
  ontology: Shapes,
  studio: Network,
  synthesis: BookOpen,
};

function formatTopNavEngineBadge(
  modelStatus: ModelOnboardingStatus | null | undefined,
  modelConfigured: boolean,
  isEn: boolean,
): { label: string; title: string; healthy: boolean } {
  const activeHarness =
    modelStatus?.activeCliHarnessId ??
    modelStatus?.cliHarnesses?.find((h) => h.ready)?.id ??
    null;
  const activeHarnessLabel = activeHarness
    ? getCliHarnessCompactLabel(activeHarness, isEn ? 'en' : 'zh')
    : null;
  const parser = modelStatus?.parserService;

  let parserShort = '';
  if (parser?.activeAccelerator === 'pp_structure_gpu' || parser?.mode === 'pp_structure_v3_gpu') {
    parserShort = 'PP-GPU';
  } else if (
    parser?.activeAccelerator === 'pp_structure_remote' ||
    parser?.mode === 'pp_structure_v3_remote'
  ) {
    parserShort = 'PP-Remote';
  } else if (parser?.activeAccelerator === 'local_vlm' || parser?.mode === 'local_vlm_openai') {
    parserShort = 'Local VLM';
  } else if (
    parser?.activeAccelerator === 'host_cli_vision' ||
    parser?.mode === 'host_cli_vision'
  ) {
    const rawH = parser.channels?.hostCliVision?.selectedHarness ?? activeHarness ?? '';
    const h = rawH
      ? getCliHarnessCompactLabel(rawH, isEn ? 'en' : 'zh')
      : 'CLI';
    const b = parser.channels?.hostCliVision?.defaultBatchPages ?? parser.recommendedBatchSize;
    const c = parser.channels?.hostCliVision?.defaultConcurrency ?? parser.maxConcurrency;
    parserShort = b && c ? `${h} p${b}/c${c}` : `${h} vision`;
  } else if (parser?.healthy && parser.mode === 'pp_structure_v3_docker') {
    parserShort = 'PP-CPU';
  } else if (parser) {
    parserShort = isEn ? 'Local' : '本地解析';
  }

  if (activeHarnessLabel && parserShort) {
    const label = parserShort.startsWith(activeHarnessLabel)
      ? parserShort
      : `${activeHarnessLabel} · ${parserShort}`;
    return {
      label,
      title: isEn
        ? `Host CLI Harness: ${activeHarnessLabel} | Parser: ${parser?.statusText || parserShort}`
        : `宿主机 CLI：${activeHarnessLabel}｜解析加速：${parser?.statusText || parserShort}`,
      healthy: true,
    };
  }
  if (activeHarnessLabel) {
    return {
      label: activeHarnessLabel,
      title: isEn
        ? `Active Host CLI Harness: ${activeHarnessLabel}`
        : `当前宿主机 CLI：${activeHarnessLabel}`,
      healthy: true,
    };
  }
  if (parserShort) {
    return {
      label: parserShort,
      title: parser?.statusText || parserShort,
      healthy: modelConfigured,
    };
  }
  return {
    label: isEn ? 'AI Connect' : 'AI 接入',
    title: isEn
      ? 'Host CLI Harness & parser acceleration status'
      : '宿主机 CLI Harness 与解析加速状态',
    healthy: modelConfigured,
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
  onDeleteProject,
  defaultProjectMenuOpen = false,
  sidekickDockOpen = true,
  onToggleSidekickDock,
}: TopNavProps) {
  const { locale, toggleLocale } = useLocale();
  const isEn = locale === 'en';
  const stages = getStagesForLocale(locale);

  const [menuOpen, setMenuOpen] = useState<boolean>(defaultProjectMenuOpen);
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
  const resolvedProjectTitle =
    activeProjectTitle ?? activeSummary?.title ?? defaultCaseTitle;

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

  const canDeleteProjects = projectItems.length > 1 && Boolean(onDeleteProject);
  const engineBadge = formatTopNavEngineBadge(modelStatus, modelConfigured, isEn);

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
    await onCreateProject?.(trimmed);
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
      <header className="sticky top-0 z-30 md:h-[56px] shrink-0 lg-header bg-[#F8F7F4] border-b border-[rgba(29,37,48,0.11)]">
        <div className="w-full px-3 lg:px-3.5 xl:px-6 h-[56px] md:h-full flex flex-nowrap items-center justify-between gap-2 xl:gap-5">
          {/* Left: Wordmark + Project Switcher */}
          <div ref={menuContainerRef} className="relative flex items-center flex-1 min-w-0">
            <div className="flex items-center gap-2 xl:gap-2.5 flex-1 min-w-0 overflow-hidden">
              <a
                href="#main-stage"
                onClick={(e) => {
                  e.preventDefault();
                  onSelectStage('sources');
                }}
                className="text-[16.5px] xl:text-[17px] font-semibold tracking-[-0.03em] text-[#1D2530] whitespace-nowrap shrink-0"
              >
                FieldNotes
              </a>

              <span
                aria-hidden="true"
                className="h-4 w-px bg-[rgba(29,37,48,0.14)] shrink-0"
              />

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
                className="lg-btn h-[32px] px-2 xl:px-2.5 rounded-[8px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] inline-flex items-center gap-1.5 text-[12.5px] xl:text-[13px] font-medium text-[#1D2530] max-w-[116px] lg:max-w-[132px] xl:max-w-[220px] min-w-0 cursor-pointer"
              >
                <span
                  aria-hidden="true"
                  className="w-2 h-2 rounded-full bg-[#2C5877] shrink-0"
                />
                <span className="truncate">{resolvedProjectTitle}</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-[#525A66] shrink-0 transition-transform duration-150 ${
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
                className="absolute left-0 top-[calc(100%+8px)] z-50 w-[min(352px,calc(100vw-2rem))] bg-[#FFFFFF] border border-[rgba(29,37,48,0.12)] rounded-[16px] shadow-[0_10px_28px_rgba(29,37,48,0.09)] p-3 space-y-2.5 fn-reveal"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="lg-eyebrow text-[#4E5663]">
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
                        className="lg-btn h-[26px] px-2 rounded-[6px] text-[12px] font-medium text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <FolderSync
                          className={`w-3 h-3 ${
                            driveConnected ? 'text-[#1F6A4A]' : 'text-[#2C5877]'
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
                          ? 'Export project JSON backup'
                          : '导出项目 JSON 备份'
                      }
                      onClick={() => void handleExportActiveProject()}
                      className="lg-btn h-[26px] px-2 rounded-[6px] text-[12px] font-medium text-[#1D2530] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Download
                        className="w-3 h-3 text-[#2C5877]"
                        aria-hidden="true"
                      />
                      <span>{isEn ? 'Export JSON' : '导出 JSON'}</span>
                    </button>
                  </div>
                </div>

                <div
                  role="listbox"
                  aria-label={isEn ? 'Available projects' : '可用研究项目'}
                  className="max-h-[220px] overflow-y-auto fn-scroll space-y-1"
                >
                  {projectItems.map((proj) => {
                    const isCurrent = proj.id === resolvedProjectId;
                    const countsLabel =
                      typeof proj.sliceCount === 'number'
                        ? isEn
                          ? `${proj.sourceCount ?? 0} sources · ${proj.sliceCount} slices`
                          : `${proj.sourceCount ?? 0} 份素材 · ${proj.sliceCount} 条切片`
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
                          className={`flex-1 min-w-0 rounded-[10px] px-2.5 py-2 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            isCurrent
                              ? 'bg-[#F6F5F1] border border-[rgba(29,37,48,0.12)] text-[#1D2530]'
                              : 'border border-transparent hover:bg-[#F6F5F1]'
                          }`}
                        >
                          <div className="min-w-0">
                            <p
                              className={`text-[13px] truncate ${
                                isCurrent ? 'font-semibold' : 'font-medium'
                              } text-[#1D2530]`}
                            >
                              {proj.title}
                            </p>
                            {countsLabel && (
                              <p className="text-[11.5px] font-mono text-[#525A66] tabular-nums">
                                {countsLabel}
                              </p>
                            )}
                          </div>
                          {isCurrent && (
                            <Check
                              className="w-3.5 h-3.5 text-[#1D2530] shrink-0"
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
                                ? `Delete project ${proj.title}`
                                : `删除项目 ${proj.title}`
                            }
                            disabled={projectBusy}
                            onClick={() => void onDeleteProject?.(proj.id)}
                            className="h-8 w-8 rounded-[6px] inline-flex items-center justify-center text-[#525A66] hover:text-[#A63446] hover:bg-[#FAECEE] transition-colors shrink-0 cursor-pointer"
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
                  className="pt-2 border-t border-[rgba(29,37,48,0.08)] flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder={isEn ? 'New blank project…' : '新建空白项目…'}
                    aria-label={isEn ? 'New project title' : '新建项目标题'}
                    data-testid="new-project-input"
                    className="flex-1 min-w-0 h-8 rounded-[8px] border border-[rgba(29,37,48,0.12)] bg-[#FFFFFF] px-2.5 text-[13px] text-[#1D2530]"
                  />
                  <button
                    type="submit"
                    disabled={!newTitle.trim() || projectBusy}
                    data-testid="create-project-btn"
                    className="h-8 px-3 rounded-[8px] bg-[#1D2530] hover:bg-[#2A3442] text-[#FFFFFF] disabled:opacity-40 text-[12.5px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isEn ? 'Create' : '新建'}</span>
                  </button>
                </form>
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
                  onClick={() => onSelectStage(item.id)}
                  onKeyDown={(e) => handleKeyDown(e, idx)}
                  className={`relative px-2 lg:px-2.5 xl:px-3.5 h-full inline-flex items-center gap-1 xl:gap-1.5 text-[12.5px] xl:text-[13.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                    active
                      ? 'border-[#1D2530] text-[#1D2530] font-semibold'
                      : 'border-transparent text-[#525A66] hover:text-[#1D2530] font-medium'
                  }`}
                >
                  <span
                    className={`font-mono text-[11px] xl:text-[11.5px] tabular-nums ${
                      active ? 'text-[#1D2530] font-semibold' : 'text-[#525A66]'
                    }`}
                  >
                    {item.step}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Right: Host CLI Harness & Parser Status + Import / Export + Language + Sidekick Dock Toggle */}
          <div className="flex items-center gap-1 xl:gap-2 shrink-0">
            {(onOpenPluginConnect || onOpenModelSetup) && (
              <button
                type="button"
                data-testid="topnav-plugin-connect-btn"
                aria-label={engineBadge.title}
                title={engineBadge.title}
                onClick={onOpenPluginConnect ?? onOpenModelSetup}
                className="lg-btn h-[34px] px-2 xl:px-2.5 rounded-[8px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] text-[#1D2530] text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer max-w-[96px] xl:max-w-[164px]"
              >
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    engineBadge.healthy ? 'bg-[#1F6A4A]' : 'bg-[#B45309]'
                  }`}
                />
                <Terminal
                  className="w-3.5 h-3.5 text-[#2C5877] shrink-0"
                  aria-hidden="true"
                />
                <span className="font-mono text-[11.5px] truncate hidden sm:inline">
                  {engineBadge.label}
                </span>
              </button>
            )}

            <button
              type="button"
              data-testid="topnav-add-source-btn"
              onClick={onOpenAddSource}
              className="h-[34px] px-2.5 lg:px-3 xl:px-3.5 rounded-[10px] bg-[#1D2530] hover:bg-[#2A3442] text-[#FFFFFF] text-[12px] xl:text-[12.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{isEn ? 'Add Source' : '导入素材'}</span>
            </button>

            <button
              type="button"
              data-testid="topnav-export-btn"
              aria-label={isEn ? 'Export project' : '导出项目'}
              title={isEn ? 'Export project backup JSON' : '导出项目数据 JSON'}
              onClick={() => void handleExportActiveProject()}
              className="lg-btn h-[34px] px-2 xl:px-2.5 rounded-[8px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] text-[#1D2530] text-[12.5px] font-medium hidden lg:inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[#525A66]" aria-hidden="true" />
              <span className="hidden xl:inline">{isEn ? 'Export' : '导出'}</span>
            </button>

            <button
              type="button"
              data-testid="language-toggle-btn"
              aria-label={
                isEn ? 'Switch language to Chinese' : '切换界面语言为英文'
              }
              title={isEn ? 'Switch to 中文' : '切换为 English'}
              onClick={toggleLocale}
              className="lg-btn h-[34px] px-2 rounded-[8px] bg-[#FFFFFF] border border-[rgba(29,37,48,0.11)] text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span className={!isEn ? 'font-semibold text-[#1D2530]' : 'text-[#525A66]'}>
                中
              </span>
              <span aria-hidden="true" className="text-[11px] text-[#525A66]">
                /
              </span>
              <span className={isEn ? 'font-semibold text-[#1D2530]' : 'text-[#525A66]'}>
                EN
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
                className={`h-[34px] px-2 xl:px-2.5 rounded-[10px] border text-[12.5px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  sidekickDockOpen
                    ? 'bg-[#FFFFFF] border-[rgba(29,37,48,0.20)] text-[#1D2530] font-semibold'
                    : 'bg-[#FFFFFF] border-[rgba(29,37,48,0.11)] text-[#4E5663] hover:text-[#1D2530] font-medium'
                }`}
              >
                {sidekickDockOpen ? (
                  <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <PanelRightOpen className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span className="hidden xl:inline">Sidekick</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Mobile Bottom Solid Tab Bar (4 Stages) */}
      <nav
        aria-label={isEn ? 'Mobile investigation stages' : '移动端研究阶段导航'}
        className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-[#F8F7F4] border-t border-[rgba(29,37,48,0.11)] pb-[env(safe-area-inset-bottom)]"
      >
        <div
          role="tablist"
          aria-label={isEn ? 'Investigation stages' : '研究阶段导航'}
          className="grid grid-cols-4 h-[54px]"
        >
          {stages.map((item) => {
            const Icon = STAGE_ICONS[item.id];
            const active = stage === item.id;
            return (
              <button
                key={item.id}
                id={`mobile-stage-${item.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls="main-stage"
                onClick={() => onSelectStage(item.id)}
                className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
                  active ? 'text-[#1D2530]' : 'text-[#525A66]'
                }`}
              >
                <Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                <span
                  className={`text-[11px] leading-tight whitespace-nowrap ${
                    active ? 'font-semibold' : 'font-medium'
                  }`}
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
}
