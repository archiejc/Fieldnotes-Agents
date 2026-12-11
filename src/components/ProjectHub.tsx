import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Download,
  FolderPlus,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ModelOnboardingStatus,
  ProjectSummary,
} from '../domain/apiTypes';
import type { StageId } from '../domain/data';
import { getStagesForLocale, useLocale } from '../domain/i18n';
import { getTopNavSettingsInfo } from './TopNav';

export type HubStageFilter = 'all' | StageId;

export interface ProjectHubProps {
  projects: ReadonlyArray<ProjectSummary>;
  activeProjectId: string | null;
  modelConfigured?: boolean;
  modelStatus?: ModelOnboardingStatus | null;
  busy?: boolean;
  defaultCreateModalOpen?: boolean;
  onOpenProject: (projectId: string, stage?: StageId) => void | Promise<void>;
  onCreateProject: (title: string, description?: string) => void | Promise<void>;
  onRequestDeleteProject: (projectId: string) => void;
  onExportProject: (projectId: string) => void | Promise<void>;
  onLoadSampleCase04: () => void | Promise<void>;
  onOpenModelSetup: () => void;
  onReturnToCover: () => void;
}

export function filterHubProjects(
  projects: ReadonlyArray<ProjectSummary>,
  stageFilter: HubStageFilter,
  query: string,
): ProjectSummary[] {
  const cleanQuery = query.trim().toLowerCase();
  return projects.filter((proj) => {
    if (stageFilter !== 'all' && proj.activeStage !== stageFilter) {
      return false;
    }
    if (!cleanQuery) return true;
    const hay = `${proj.title} ${proj.description ?? ''} ${proj.caseDossierTitle ?? ''}`.toLowerCase();
    return hay.includes(cleanQuery);
  });
}

function CornerStar({ testId, className }: { testId: string; className: string }) {
  return (
    <svg
      data-testid={testId}
      aria-hidden="true"
      viewBox="0 0 14 14"
      className={`w-[14px] h-[14px] text-[#1A4BE0] pointer-events-none select-none ${className}`}
      fill="currentColor"
    >
      <path d="M7 0L8.85 5.15L14 7L8.85 8.85L7 14L5.15 8.85L0 7L5.15 5.15L7 0Z" />
    </svg>
  );
}

function formatUpdatedDate(iso: string, isEn: boolean): string {
  if (!iso) return isEn ? 'Recently' : '刚刚更新';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return isEn ? 'Recently' : '刚刚更新';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function ProjectHub({
  projects,
  activeProjectId,
  modelConfigured = true,
  modelStatus,
  busy = false,
  defaultCreateModalOpen = false,
  onOpenProject,
  onCreateProject,
  onRequestDeleteProject,
  onExportProject,
  onLoadSampleCase04,
  onOpenModelSetup,
  onReturnToCover,
}: ProjectHubProps) {
  const { locale, toggleLocale } = useLocale();
  const isEn = locale === 'en';
  const stages = getStagesForLocale(locale);
  const isEmpty = projects.length === 0;

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [stageFilter, setStageFilter] = useState<HubStageFilter>('all');
  const [createModalOpen, setCreateModalOpen] = useState<boolean>(defaultCreateModalOpen);
  const [newTitle, setNewTitle] = useState<string>('');
  const [newDesc, setNewDesc] = useState<string>('');

  const createInputRef = useRef<HTMLInputElement>(null);
  const settingsInfo = getTopNavSettingsInfo(modelStatus, modelConfigured, isEn);

  const stageCounts = useMemo(() => {
    const counts: Record<StageId, number> = {
      sources: 0,
      ontology: 0,
      studio: 0,
      synthesis: 0,
    };
    for (const p of projects) {
      counts[p.activeStage] = (counts[p.activeStage] ?? 0) + 1;
    }
    return counts;
  }, [projects]);

  const filteredProjects = useMemo(
    () => filterHubProjects(projects, stageFilter, searchQuery),
    [projects, stageFilter, searchQuery],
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
    setCreateModalOpen(true);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const resolvedTitle =
      newTitle.trim() ||
      (isEn ? 'Untitled Research Project' : '未命名研究项目');
    const resolvedDesc = newDesc.trim() || undefined;
    await onCreateProject(resolvedTitle, resolvedDesc);
    setNewTitle('');
    setNewDesc('');
    setCreateModalOpen(false);
  };

  const heroRightBadge = isEn
    ? `[${projects.length} ${projects.length === 1 ? 'Project' : 'Projects'}]`
    : `[${projects.length} 个项目]`;

  return (
    <div
      data-testid="project-hub-view"
      data-hub-mode={isEmpty ? 'empty' : 'list'}
      className="min-h-dvh w-full overflow-x-hidden bg-[#FAFAFB] text-[#111318]"
    >
      <div className="max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-4 lg:py-6 flex flex-col gap-5 lg:gap-6 min-w-0">
        {/* 1. Floating Top Navigation Bar */}
        <header
          data-testid="project-hub-topbar"
          className="fn-hub-topbar bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] shadow-[0_10px_28px_rgba(17,19,24,0.06)] px-3.5 lg:px-5 py-2.5 flex flex-wrap md:flex-nowrap items-center justify-between gap-2.5 lg:gap-4 min-w-0"
        >
          {/* Left: Brand Wordmark returning to #8 Kinetic Cover */}
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              data-testid="hub-brand-cover-btn"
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
              onClick={onReturnToCover}
              className="px-1.5 -mx-1.5 py-1 rounded-[5px] text-[16px] lg:text-[17px] font-semibold tracking-[-0.03em] text-[#111318] hover:text-[#1A4BE0] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              FieldNotes
            </button>
          </div>

          {/* Right: Optional Search (List Mode Only) + Language Toggle + Single-Gear Settings + Cobalt CTA */}
          <div className="flex flex-wrap sm:flex-nowrap items-center justify-end gap-1.5 lg:gap-2 min-w-0">
            {!isEmpty && (
              <div className="relative flex items-center shrink-0">
                <Search
                  className="w-3.5 h-3.5 text-[#8A919E] absolute left-2.5 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="hub-search-input"
                  aria-label={
                    isEn
                      ? 'Filter projects by title or description'
                      : '按项目标题或描述搜索'
                  }
                  placeholder={
                    isEn ? 'Search projects…' : '搜索项目…'
                  }
                  className="h-[34px] w-[156px] sm:w-[196px] lg:w-[228px] pl-8 pr-3 rounded-[6px] border border-[#E8EAEE] bg-[#FAFAFB] focus:bg-[#FFFFFF] focus:border-[#1A4BE0] focus:outline-none text-[12.5px] text-[#111318] placeholder:text-[#8A919E] transition-colors"
                />
              </div>
            )}
            <button
              type="button"
              data-testid="hub-language-toggle-btn"
              aria-label={
                isEn
                  ? 'Switch language to Chinese'
                  : '切换界面语言为英文'
              }
              title={isEn ? 'Switch to 中文' : '切换为 English'}
              onClick={toggleLocale}
              className="h-[34px] px-2.5 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[12px] font-medium text-[#232730] inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <span
                className={
                  !isEn ? 'font-semibold text-[#111318]' : 'text-[#5A606D]'
                }
              >
                中
              </span>
              <span aria-hidden="true" className="text-[11px] text-[#5A606D]">
                /
              </span>
              <span
                className={
                  isEn ? 'font-semibold text-[#111318]' : 'text-[#5A606D]'
                }
              >
                EN
              </span>
            </button>

            <button
              type="button"
              data-testid="hub-settings-btn"
              aria-label={settingsInfo.title}
              title={settingsInfo.title}
              onClick={onOpenModelSetup}
              className="h-[34px] px-2.5 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[#232730] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Settings className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span
                data-testid="hub-settings-status-dot"
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{
                  backgroundColor: settingsInfo.isReady ? '#16A34A' : '#9AA1AE',
                }}
                title={settingsInfo.title}
                aria-label={settingsInfo.title}
              />
            </button>

            <button
              type="button"
              data-testid="hub-top-create-btn"
              disabled={busy}
              onClick={openCreateModal}
              className="h-[34px] px-3 lg:px-3.5 rounded-[6px] bg-[#1A4BE0] hover:bg-[#153DB8] text-[#FFFFFF] text-[12.5px] font-semibold inline-flex items-center whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50"
            >
              <span>{isEn ? '+ New Project' : '+ 新建项目'}</span>
            </button>
          </div>
        </header>

        {/* 2. Cartographic Dashed Hero Frame with Four #1A4BE0 Corner Stars */}
        <section
          aria-label={
            isEn ? 'FieldNotes Overview' : 'FieldNotes 概览'
          }
          className="min-w-0"
        >
          <div className="font-mono text-[12px] text-[#5A606D] flex flex-wrap items-center justify-between gap-2 mb-2 px-0.5">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="text-[#1A4BE0]">
                ◆
              </span>
              <span>[FieldNotes]</span>
            </span>
            <span className="truncate">{heroRightBadge}</span>
          </div>

          <div
            data-testid="hub-cartographic-hero"
            className="relative border border-dashed border-[#CBD0DA] bg-[#FFFFFF] px-5 py-5 sm:px-7 sm:py-6 lg:px-9 lg:py-7"
          >
            <CornerStar
              testId="hub-corner-star-tl"
              className="absolute -top-[7px] -left-[7px]"
            />
            <CornerStar
              testId="hub-corner-star-tr"
              className="absolute -top-[7px] -right-[7px]"
            />
            <CornerStar
              testId="hub-corner-star-bl"
              className="absolute -bottom-[7px] -left-[7px]"
            />
            <CornerStar
              testId="hub-corner-star-br"
              className="absolute -bottom-[7px] -right-[7px]"
            />

            <h1
              className="font-semibold text-[#111318] tracking-[-0.03em] leading-[1.14]"
              style={{ fontSize: 'clamp(28px, 3.2vw, 44px)' }}
            >
              {isEmpty
                ? isEn
                  ? 'Welcome to FieldNotes'
                  : '欢迎使用 FieldNotes'
                : isEn
                  ? 'Research Projects'
                  : '研究项目'}
            </h1>

            <div className="mt-4">
              <div
                data-testid="hub-hero-cobalt-callout"
                className="inline-block bg-[#1A4BE0] text-[#FFFFFF] rounded-[6px] px-3.5 py-2.5 max-w-[660px] text-[13.5px] leading-relaxed"
              >
                <p>
                  {isEmpty
                    ? isEn
                      ? 'Turn literature and field clues into traceable graphs and reports.'
                      : '导入文献与田野线索，沉淀可溯源的知识图谱与研究报告。'
                    : isEn
                      ? 'Select a project to continue, or start a new workspace.'
                      : '点选项目继续研究，或新建空白工作区。'}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 3. Asymmetric Split: Left Hairline Stage Index Rail + Right Floating Shadow Cards */}
        <section className="grid grid-cols-1 md:grid-cols-[228px_minmax(0,1fr)] lg:grid-cols-[260px_minmax(0,1fr)] gap-5 lg:gap-8 items-start min-w-0">
          {/* Left Narrow Column: 1px Hairline Divided Single-Line Stage Index */}
          <aside
            data-testid="hub-stage-index-rail"
            aria-label={isEn ? 'Stage index' : '研究阶段索引'}
            className="min-w-0"
          >
            <div className="border-t border-[#E8EAEE]">
              {!isEmpty && (
                <button
                  type="button"
                  data-testid="hub-stage-index-all"
                  aria-pressed={stageFilter === 'all'}
                  onClick={() => setStageFilter('all')}
                  className={`w-full py-2.5 px-2 border-b border-[#E8EAEE] flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                    stageFilter === 'all'
                      ? 'bg-[#EEF3FE] text-[#1A4BE0] font-semibold'
                      : 'text-[#232730] hover:bg-[#FFFFFF]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <span className="font-mono text-[11.5px] tabular-nums shrink-0">
                      (ALL)
                    </span>
                    <span className="text-[13px] truncate">
                      {isEn ? 'All' : '全部'}
                    </span>
                  </span>
                  <span className="font-mono text-[11.5px] tabular-nums shrink-0">
                    {projects.length}
                  </span>
                </button>
              )}

              {stages.map((st) => {
                const active = !isEmpty && stageFilter === st.id;
                const count = stageCounts[st.id] ?? 0;

                if (isEmpty) {
                  return (
                    <div
                      key={st.id}
                      data-testid={`hub-stage-index-${st.id}`}
                      className="py-2.5 px-2 border-b border-[#E8EAEE] flex items-center justify-between gap-2"
                    >
                      <span className="font-mono text-[12px] text-[#1A4BE0] font-semibold tabular-nums shrink-0">
                        ({st.step})
                      </span>
                      <span className="text-[13px] font-medium text-[#111318] truncate">
                        {st.label}
                      </span>
                    </div>
                  );
                }

                return (
                  <button
                    key={st.id}
                    type="button"
                    data-testid={`hub-stage-index-${st.id}`}
                    aria-pressed={active}
                    onClick={() => setStageFilter(st.id)}
                    className={`w-full py-2.5 px-2 border-b border-[#E8EAEE] flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#EEF3FE] text-[#1A4BE0] font-semibold'
                        : 'text-[#232730] hover:bg-[#FFFFFF]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <span
                        className={`font-mono text-[11.5px] tabular-nums shrink-0 ${
                          active ? 'text-[#1A4BE0]' : 'text-[#5A606D]'
                        }`}
                      >
                        ({st.step})
                      </span>
                      <span className="text-[13px] truncate">{st.label}</span>
                    </span>
                    <span className="font-mono text-[11.5px] tabular-nums shrink-0">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Right Wide Column: Floating Shadow Cards Grid */}
          <main className="min-w-0">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 lg:gap-5 min-w-0">
              {isEmpty ? (
                <>
                  {/* Empty State Card 1: Floating Sample Preview White Card */}
                  <article
                    data-testid="welcome-guide-card"
                    style={{
                      boxShadow: '0 10px 28px rgba(17, 19, 24, 0.08)',
                    }}
                    className="fn-hub-float-card bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] p-6 flex flex-col justify-between gap-5 min-h-[248px] motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                  >
                    <div className="space-y-2">
                      <h2 className="text-[19px] font-semibold text-[#111318] tracking-[-0.02em]">
                        {isEn
                          ? 'Sample: East Alley Lighting Audit'
                          : '示例项目：东巷夜间照明审计'}
                      </h2>

                      <p className="text-[13.5px] leading-relaxed text-[#5A606D]">
                        {isEn
                          ? 'Preloaded multimodal clues, graph, and draft report.'
                          : '含多模态现场线索、知识图谱与审计初稿。'}
                      </p>
                    </div>

                    <div className="pt-3 border-t border-[#F0F2F5] flex items-center justify-end">
                      <button
                        type="button"
                        data-testid="welcome-load-case04-btn"
                        disabled={busy}
                        onClick={() => void onLoadSampleCase04()}
                        className="h-[34px] px-3 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] hover:border-[#CBD0DA] text-[12.5px] font-medium text-[#232730] inline-flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
                      >
                        <FolderPlus
                          className="w-3.5 h-3.5 text-[#1A4BE0]"
                          aria-hidden="true"
                        />
                        <span>
                          {isEn
                            ? 'Load Sample Case #04'
                            : '载入示例 Case #04'}
                        </span>
                      </button>
                    </div>
                  </article>

                  {/* Empty State Card 2: Solid Cobalt #1A4BE0 "Create Your First Project ↗" Square-Proportioned Action Card */}
                  <button
                    type="button"
                    data-testid="welcome-create-first-project-card"
                    disabled={busy}
                    onClick={openCreateModal}
                    style={{
                      boxShadow: '0 10px 28px rgba(17, 19, 24, 0.08)',
                    }}
                    className="fn-hub-cobalt-card bg-[#1A4BE0] hover:bg-[#153DB8] border border-[#1A4BE0] hover:border-[#153DB8] rounded-[8px] p-6 text-left text-[#FFFFFF] flex flex-col justify-between gap-6 min-h-[248px] cursor-pointer disabled:opacity-60 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                  >
                    <div className="w-full flex items-start justify-end">
                      <ArrowUpRight
                        className="w-7 h-7 text-[#FFFFFF] shrink-0"
                        aria-hidden="true"
                      />
                    </div>

                    <p className="text-[22px] lg:text-[24px] font-semibold leading-tight tracking-[-0.02em] text-[#FFFFFF]">
                      {isEn ? 'Create Your First Project' : '创建你的第一个项目'}
                    </p>
                  </button>
                </>
              ) : (
                <>
                  {filteredProjects.length === 0 && (
                    <div
                      style={{
                        boxShadow: '0 10px 28px rgba(17, 19, 24, 0.08)',
                      }}
                      className="fn-hub-float-card bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] p-6 flex flex-col justify-between gap-4 min-h-[220px]"
                    >
                      <p className="text-[16px] font-semibold text-[#111318]">
                        {isEn ? 'No matching projects' : '无匹配项目'}
                      </p>
                      <div>
                        <button
                          type="button"
                          onClick={() => {
                            setStageFilter('all');
                            setSearchQuery('');
                          }}
                          className="h-[34px] px-3 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[12.5px] font-medium text-[#1A4BE0] cursor-pointer transition-colors"
                        >
                          {isEn ? 'Reset Filter' : '重置筛选'}
                        </button>
                      </div>
                    </div>
                  )}

                  {filteredProjects.map((proj) => {
                    const isActive = proj.id === activeProjectId;
                    const trimmedDesc = proj.description?.trim() ?? '';
                    return (
                      <article
                        key={proj.id}
                        data-testid={`hub-project-card-${proj.id}`}
                        style={{
                          boxShadow: '0 10px 28px rgba(17, 19, 24, 0.08)',
                        }}
                        className="fn-hub-float-card bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] p-5 flex flex-col justify-between gap-4 min-w-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                      >
                        <div className="space-y-3 min-w-0">
                          <div
                            className={`flex items-center gap-2 min-w-0 ${
                              isActive ? 'justify-between' : 'justify-end'
                            }`}
                          >
                            {isActive && (
                              <span className="px-1.5 py-0.5 rounded-[4px] bg-[#F4F5F7] text-[#111318] font-mono text-[10.5px] font-semibold shrink-0">
                                {isEn ? 'ACTIVE' : '当前'}
                              </span>
                            )}
                            <span className="font-mono text-[11px] text-[#8A919E] tabular-nums truncate">
                              {formatUpdatedDate(proj.updatedAt, isEn)}
                            </span>
                          </div>

                          <div className="space-y-1 min-w-0">
                            <h2 className="text-[17px] font-semibold text-[#111318] leading-snug tracking-[-0.015em] line-clamp-2 break-words">
                              {proj.title}
                            </h2>
                            {trimmedDesc ? (
                              <p className="text-[12.5px] text-[#5A606D] leading-snug line-clamp-1">
                                {trimmedDesc}
                              </p>
                            ) : null}
                          </div>

                          {/* 4 Live Metrics */}
                          <div className="grid grid-cols-4 gap-2 pt-1">
                            {[
                              {
                                label: isEn ? 'Sources' : '文献',
                                value: proj.sourceCount,
                              },
                              {
                                label: isEn ? 'Slices' : '切片',
                                value: proj.sliceCount,
                              },
                              {
                                label: isEn ? 'Entities' : '实体',
                                value: proj.nodeCount,
                              },
                              {
                                label: isEn ? 'Relations' : '关系',
                                value: proj.edgeCount,
                              },
                            ].map((stat) => (
                              <div
                                key={stat.label}
                                className="rounded-[6px] bg-[#FAFAFB] border border-[#E8EAEE] px-2 py-1.5 min-w-0"
                              >
                                <p className="font-mono text-[14px] font-semibold text-[#111318] tabular-nums">
                                  {stat.value}
                                </p>
                                <p className="text-[11px] text-[#5A606D] truncate">
                                  {stat.label}
                                </p>
                              </div>
                            ))}
                          </div>

                          {/* Quick Stage Jump Pills */}
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            {stages.map((st) => {
                              const currentStage = st.id === proj.activeStage;
                              return (
                                <button
                                  key={st.id}
                                  type="button"
                                  data-testid={`hub-jump-stage-${proj.id}-${st.id}`}
                                  disabled={busy}
                                  onClick={() =>
                                    void onOpenProject(proj.id, st.id)
                                  }
                                  className={`h-[24px] px-2 rounded-[4px] font-mono text-[11px] transition-colors cursor-pointer ${
                                    currentStage
                                      ? 'bg-[#EEF3FE] border border-[#D8E5FD] text-[#1A4BE0] font-semibold'
                                      : 'bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[#5A606D] hover:text-[#111318]'
                                  }`}
                                >
                                  {st.step}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="pt-3 border-t border-[#F0F2F5] flex items-center justify-between gap-2">
                          <button
                            type="button"
                            data-testid={`hub-open-project-${proj.id}`}
                            disabled={busy}
                            onClick={() =>
                              void onOpenProject(proj.id, proj.activeStage)
                            }
                            className="h-[34px] px-3 rounded-[6px] bg-[#111318] hover:bg-[#232730] text-[#FFFFFF] text-[12.5px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                          >
                            <span>{isEn ? 'Open →' : '进入 →'}</span>
                          </button>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              data-testid={`hub-export-project-${proj.id}`}
                              aria-label={
                                isEn
                                  ? `Export ${proj.title} JSON`
                                  : `导出 ${proj.title} JSON`
                              }
                              title={isEn ? 'Export JSON' : '导出 JSON'}
                              disabled={busy}
                              onClick={() => void onExportProject(proj.id)}
                              className="h-[34px] px-2.5 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[12px] font-medium text-[#232730] inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                            >
                              <Download
                                className="w-3.5 h-3.5 text-[#1A4BE0]"
                                aria-hidden="true"
                              />
                              <span className="hidden sm:inline">JSON</span>
                            </button>

                            <button
                              type="button"
                              data-testid={`hub-delete-project-${proj.id}`}
                              aria-label={
                                isEn
                                  ? `Delete project ${proj.title}`
                                  : `删除项目 ${proj.title}`
                              }
                              title={isEn ? 'Delete project' : '删除项目'}
                              disabled={busy}
                              onClick={() => onRequestDeleteProject(proj.id)}
                              className="h-[34px] w-[34px] rounded-[6px] bg-[#FFFFFF] hover:bg-[#FAECEE] border border-[#E8EAEE] text-[#5A606D] hover:text-[#A63446] inline-flex items-center justify-center cursor-pointer transition-colors disabled:opacity-50"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}

                  {/* Trailing Cobalt #1A4BE0 "New Project ↗" Floating Action Card */}
                  <button
                    type="button"
                    data-testid="hub-create-project-card"
                    disabled={busy}
                    onClick={openCreateModal}
                    style={{
                      boxShadow: '0 10px 28px rgba(17, 19, 24, 0.08)',
                    }}
                    className="fn-hub-cobalt-card bg-[#1A4BE0] hover:bg-[#153DB8] border border-[#1A4BE0] hover:border-[#153DB8] rounded-[8px] p-6 text-left text-[#FFFFFF] flex flex-col justify-between gap-6 min-h-[248px] cursor-pointer disabled:opacity-60 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
                  >
                    <div className="w-full flex items-start justify-end">
                      <ArrowUpRight
                        className="w-7 h-7 text-[#FFFFFF] shrink-0"
                        aria-hidden="true"
                      />
                    </div>

                    <p className="text-[22px] lg:text-[24px] font-semibold leading-tight tracking-[-0.02em] text-[#FFFFFF]">
                      {isEn ? 'Start a New Project' : '新建项目'}
                    </p>
                  </button>
                </>
              )}
            </div>
          </main>
        </section>
      </div>

      {/* Create Project Modal (solid dark scrim, floating white card) */}
      {createModalOpen && (
        <div
          className="fixed inset-0 z-[55] flex items-center justify-center bg-[#111318]/35 p-4"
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
            className="w-full max-w-[460px] bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] shadow-[0_16px_40px_rgba(17,19,24,0.14)] p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-3">
              <h2
                id="hub-create-modal-title"
                className="text-[16px] font-semibold text-[#111318]"
              >
                {isEn ? 'Create New Research Project' : '新建研究项目'}
              </h2>
              <button
                type="button"
                aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
                disabled={busy}
                onClick={() => setCreateModalOpen(false)}
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] hover:bg-[#F4F5F7] transition-colors shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleCreateSubmit(e)}
              className="space-y-3.5"
            >
              <div className="space-y-1.5">
                <label
                  htmlFor="hub-create-project-input"
                  className="block text-[12.5px] font-medium text-[#232730]"
                >
                  {isEn ? 'Project Title' : '项目名称'}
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
                      ? 'e.g. Urban Grid Resilience Study'
                      : '例如：城市电网夜间巡检与韧性审计'
                  }
                  className="w-full h-[38px] rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] px-3 text-[13.5px] text-[#111318] placeholder:text-[#8A919E] focus:outline-none focus:border-[#1A4BE0]"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="hub-create-project-desc"
                  className="block text-[12.5px] font-medium text-[#232730]"
                >
                  {isEn ? 'Description (optional)' : '研究简介（可选）'}
                </label>
                <textarea
                  id="hub-create-project-desc"
                  data-testid="hub-create-project-desc"
                  rows={2}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder={
                    isEn
                      ? 'Research questions, corpus scope, or field location…'
                      : '简述研究问题、文献范围或田野调查对象…'
                  }
                  className="w-full rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] px-3 py-2 text-[13px] text-[#111318] placeholder:text-[#8A919E] focus:outline-none focus:border-[#1A4BE0] resize-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="hub-create-project-cancel"
                  disabled={busy}
                  onClick={() => setCreateModalOpen(false)}
                  className="h-[36px] px-4 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[13px] font-medium text-[#232730] transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  data-testid="hub-create-project-submit"
                  disabled={busy}
                  className="h-[36px] px-4 rounded-[6px] bg-[#1A4BE0] hover:bg-[#153DB8] text-[#FFFFFF] text-[13px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {busy
                      ? isEn
                        ? 'Creating…'
                        : '创建中…'
                      : isEn
                        ? 'Create & Open'
                        : '创建并进入'}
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
