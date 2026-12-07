import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Download,
  FolderOpen,
  FolderSync,
  Network,
  Plus,
  Shapes,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  CASE_04_PROJECT_ID,
  CASE_DOSSIER_TITLE,
  type StageId,
} from '../domain/data';
import type { ProjectSummary } from '../domain/apiTypes';
import { CASE_04_EN_PROJECT_TITLE } from '../domain/case04En';
import { getStagesForLocale, useLocale } from '../domain/i18n';

export interface TopNavProps {
  stage: StageId;
  onSelectStage: (stage: StageId) => void;
  onOpenAddSource: () => void;
  modelConfigured?: boolean;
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
}

const STAGE_ICONS: Record<StageId, React.ComponentType<{ className?: string }>> = {
  sources: FolderOpen,
  ontology: Shapes,
  studio: Network,
};

export function TopNav({
  stage,
  onSelectStage,
  onOpenAddSource,
  modelConfigured = true,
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
      <header className="sticky top-0 z-30 lg-header">
        <div className="max-w-[1400px] mx-auto px-5 md:px-10 h-[58px] flex items-center justify-between gap-4 md:gap-8">
          {/* Zone 1: Calm Wordmark + Liquid Glass Project Capsule */}
          <div className="flex items-center gap-2.5 min-w-0">
            <a
              href="#main-stage"
              onClick={(e) => {
                e.preventDefault();
                onSelectStage('sources');
              }}
              className="text-[18px] font-semibold tracking-[-0.025em] text-[var(--ink)] whitespace-nowrap shrink-0"
            >
              FieldNotes
            </a>

            <span
              aria-hidden="true"
              className="h-4 w-px bg-[var(--border)] shrink-0"
            />

            <div ref={menuContainerRef} className="relative min-w-0">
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
                className="lg-btn min-h-[32px] pl-3 pr-2.5 rounded-full inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--ink)] max-w-[156px] sm:max-w-[210px] lg:max-w-[250px] cursor-pointer"
              >
                <span
                  aria-hidden="true"
                  className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] shrink-0"
                />
                <span className="truncate">{resolvedProjectTitle}</span>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0 transition-transform duration-150 ${
                    menuOpen ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {menuOpen && (
                <div
                  role="dialog"
                  aria-label={isEn ? 'Project switcher' : '研究项目切换'}
                  data-testid="project-switcher-menu"
                  className="absolute left-0 top-[calc(100%+8px)] z-50 w-[min(348px,calc(100vw-2rem))] lg-card rounded-[22px] p-2.5 space-y-2.5 fn-reveal"
                >
                  <div className="flex items-center justify-between gap-2 px-1">
                    <span className="lg-eyebrow px-0.5">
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
                          className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <FolderSync
                            className="w-3 h-3 text-[var(--accent)]"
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
                        className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Download
                          className="w-3 h-3 text-[var(--accent)]"
                          aria-hidden="true"
                        />
                        <span>{isEn ? 'Export JSON' : '导出 JSON'}</span>
                      </button>
                    </div>
                  </div>

                  <div
                    role="listbox"
                    aria-label={isEn ? 'Available projects' : '可用研究项目'}
                    className="max-h-[220px] overflow-y-auto space-y-1"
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
                            className={`flex-1 min-w-0 rounded-2xl px-2.5 py-2 text-left flex items-center justify-between gap-2 transition-all cursor-pointer ${
                              isCurrent
                                ? 'lg-pill-active'
                                : 'hover:bg-[var(--subtle)]'
                            }`}
                          >
                            <div className="min-w-0">
                              <p
                                className={`text-[13px] truncate ${
                                  isCurrent
                                    ? 'font-semibold text-[var(--ink)]'
                                    : 'font-medium text-[var(--ink)]'
                                }`}
                              >
                                {proj.title}
                              </p>
                              {countsLabel && (
                                <p className="text-[11px] font-mono text-[var(--ink-muted)] tabular-nums">
                                  {countsLabel}
                                </p>
                              )}
                            </div>
                            {isCurrent && (
                              <Check
                                className="w-3.5 h-3.5 text-[var(--accent)] shrink-0"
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
                              className="h-8 w-8 rounded-full inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[#FF3B30] hover:bg-[var(--subtle)] transition-colors shrink-0 cursor-pointer"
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
                    className="pt-2 border-t border-[var(--border)] flex items-center gap-1.5"
                  >
                    <input
                      type="text"
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      placeholder={isEn ? 'New blank project…' : '新建空白项目…'}
                      aria-label={isEn ? 'New project title' : '新建项目标题'}
                      data-testid="new-project-input"
                      className="flex-1 min-w-0 h-8 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12.5px] text-[var(--ink)]"
                    />
                    <button
                      type="submit"
                      disabled={!newTitle.trim() || projectBusy}
                      data-testid="create-project-btn"
                      className="min-h-[32px] px-3 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 text-white text-[12px] font-medium inline-flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{isEn ? 'Create' : '新建'}</span>
                    </button>
                  </form>
                </div>
              )}
            </div>
          </div>

          {/* Zone 2: 3 Investigation Stages inside Recessed Liquid Glass Track */}
          <nav
            role="tablist"
            aria-label={isEn ? 'Investigation stages' : '研究阶段导航'}
            className="hidden md:inline-flex items-center gap-0.5 p-1 rounded-full lg-track"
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
                  className={`min-h-[32px] px-4 rounded-full inline-flex items-center gap-1.5 text-[13px] whitespace-nowrap shrink-0 transition-all duration-200 cursor-pointer ${
                    active
                      ? 'lg-pill-active font-semibold'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                  }`}
                >
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      active
                        ? 'text-[var(--accent)] font-semibold'
                        : 'opacity-55'
                    }`}
                  >
                    {item.step}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Language Switcher + Unified AI Connect + Source Action */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="language-toggle-btn"
              aria-label={
                isEn ? 'Switch language to Chinese' : '切换界面语言为英文'
              }
              title={isEn ? 'Switch to 中文' : '切换为 English'}
              onClick={toggleLocale}
              className="lg-btn min-h-[34px] px-2.5 rounded-full text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span
                className={
                  !isEn
                    ? 'font-semibold text-[var(--accent)]'
                    : 'text-[var(--ink-muted)]'
                }
              >
                中
              </span>
              <span
                aria-hidden="true"
                className="text-[11px] text-[var(--ink-muted)] opacity-55"
              >
                /
              </span>
              <span
                className={
                  isEn
                    ? 'font-semibold text-[var(--accent)]'
                    : 'text-[var(--ink-muted)]'
                }
              >
                EN
              </span>
            </button>

            {onOpenGoogleDrive && (
              <button
                type="button"
                data-testid="topnav-google-drive-btn"
                aria-label={
                  isEn
                    ? 'Google Drive import & deliverables sync'
                    : 'Google Drive 导入与成果同步'
                }
                title={
                  isEn
                    ? 'Import files from Google Drive or save research deliverables to Drive'
                    : '从 Google Drive 导入研究资料或将简报保存至 Google Drive'
                }
                onClick={onOpenGoogleDrive}
                className="lg-btn min-h-[34px] px-3.5 rounded-full text-[var(--ink)] text-[12.5px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FolderSync
                  className={`w-3.5 h-3.5 ${
                    driveConnected ? 'text-[#34C759]' : 'text-[var(--accent)]'
                  }`}
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">Drive</span>
              </button>
            )}

            {(onOpenPluginConnect || onOpenModelSetup) && (
              <button
                type="button"
                data-testid="topnav-plugin-connect-btn"
                aria-label={
                  isEn
                    ? 'AI Studio Gemini engine & agent connection'
                    : 'AI Studio 内置引擎与 Agent 接入'
                }
                title={
                  isEn
                    ? 'Built-in AI Studio Gemini engine, custom model APIs, or optional local agents'
                    : '切换 AI Studio 内置 Gemini 引擎、自定义模型 API 或本地 Agent'
                }
                onClick={onOpenPluginConnect ?? onOpenModelSetup}
                className="lg-btn min-h-[34px] px-3.5 rounded-full text-[var(--ink)] text-[12.5px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Sparkles
                  className={`w-3.5 h-3.5 ${
                    modelConfigured ? 'text-[var(--accent)]' : 'text-[#D97706]'
                  }`}
                  aria-hidden="true"
                />
                <span>{isEn ? 'AI Connect' : 'AI 接入'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenAddSource}
              className="lg-btn min-h-[34px] px-3.5 rounded-full text-[var(--ink)] text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus
                className="w-3.5 h-3.5 text-[var(--accent)]"
                aria-hidden="true"
              />
              <span>{isEn ? 'Add Source' : '导入素材'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Bottom Liquid Glass Tab Bar */}
      <nav
        aria-label={isEn ? 'Mobile investigation stages' : '移动端研究阶段导航'}
        className="md:hidden fixed bottom-0 inset-x-0 z-30 lg-header border-t border-[var(--glass-edge)] border-b-0 pb-[env(safe-area-inset-bottom)]"
      >
        <div
          role="tablist"
          aria-label={isEn ? 'Investigation stages' : '研究阶段导航'}
          className="grid grid-cols-3 h-[54px]"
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
                  active ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)]'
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
