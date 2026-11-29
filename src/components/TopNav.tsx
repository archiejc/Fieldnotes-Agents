import React from 'react';
import { Bot, FolderOpen, Network, Shapes } from 'lucide-react';
import { STAGES, type StageId } from '../domain/data';

interface TopNavProps {
  stage: StageId;
  pendingLeadCount: number;
  onSelectStage: (stage: StageId) => void;
  onOpenAgent: () => void;
  onOpenAddSource: () => void;
}

const STAGE_ICONS: Record<StageId, React.ComponentType<{ className?: string }>> = {
  sources: FolderOpen,
  ontology: Shapes,
  studio: Network,
};

export function TopNav({
  stage,
  pendingLeadCount,
  onSelectStage,
  onOpenAgent,
  onOpenAddSource,
}: TopNavProps) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      let nextIdx = idx;
      if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = STAGES.length - 1;
      else nextIdx = (idx + (e.key === 'ArrowLeft' ? STAGES.length - 1 : 1)) % STAGES.length;
      const nextStage = STAGES[nextIdx].id;
      onSelectStage(nextStage);
      document.getElementById(`desktop-stage-${nextStage}`)?.focus();
    }
  };

  return (
    <>
      <header className="sticky top-0 z-30 backdrop-blur-[20px] bg-[var(--surface)] border-b border-[var(--border)]">
        <div className="max-w-[1400px] mx-auto px-5 md:px-10 py-3.5 md:py-4 flex items-center justify-between gap-4 md:gap-8">
          {/* Zone 1: Minimal Wordmark */}
          <a
            href="#main-stage"
            onClick={(e) => {
              e.preventDefault();
              onSelectStage('sources');
            }}
            className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)] whitespace-nowrap shrink-0"
          >
            FieldNotes
          </a>

          {/* Zone 2: 3 Calm Investigation Stages inside Distinct Segmented Track */}
          <nav
            role="tablist"
            aria-label="Investigation Stages"
            className="hidden md:inline-flex items-center gap-1 p-1 rounded-full bg-[var(--subtle)] border border-[var(--border)]"
          >
            {STAGES.map((item, idx) => {
              const Icon = STAGE_ICONS[item.id];
              const active = stage === item.id;
              const showLeadBadge = item.id === 'studio' && pendingLeadCount > 0;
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
                  className={`min-h-[34px] px-3.5 rounded-full inline-flex items-center gap-1.5 text-[13px] whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                    active
                      ? 'bg-[var(--surface-solid)] text-[var(--ink)] font-semibold shadow-xs border border-[var(--border)]'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium border border-transparent'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-[var(--accent)]' : 'opacity-70'}`}
                    aria-hidden="true"
                  />
                  <span className="font-mono text-[11px] tabular-nums opacity-65">
                    {item.step}
                  </span>
                  <span>{item.label}</span>
                  {showLeadBadge && (
                    <span
                      title={`${pendingLeadCount} high-stakes leads need your call`}
                      className="ml-0.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-[#D97706] text-white font-mono text-[10.5px] font-bold tabular-nums"
                    >
                      {pendingLeadCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Always-available Co-Investigator + Add Source */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenAgent}
              aria-label="Open Co-Investigator Agent"
              className="min-h-[38px] px-3.5 sm:px-4 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[var(--accent)] hover:border-[var(--accent)]/50 text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
            >
              <Bot className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Co-Investigator</span>
            </button>

            <button
              type="button"
              onClick={onOpenAddSource}
              className="min-h-[38px] px-4 sm:px-5 py-2 rounded-full bg-[var(--ink)] text-[var(--bg)] hover:opacity-85 text-[13px] font-medium inline-flex items-center justify-center whitespace-nowrap shrink-0 transition-opacity cursor-pointer"
            >
              Add Source
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Bottom Tab Bar (3 clean stages) */}
      <nav
        aria-label="Mobile Investigation Stages"
        className="md:hidden fixed bottom-0 inset-x-0 z-30 backdrop-blur-[20px] bg-[var(--surface)] border-t border-[var(--border)] pb-[env(safe-area-inset-bottom)]"
      >
        <div role="tablist" aria-label="Investigation Stages" className="grid grid-cols-3 h-[56px]">
          {STAGES.map((item) => {
            const Icon = STAGE_ICONS[item.id];
            const active = stage === item.id;
            const showLeadBadge = item.id === 'studio' && pendingLeadCount > 0;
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
                <span className="relative inline-flex">
                  <Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                  {showLeadBadge && (
                    <span className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-0.5 rounded-full bg-[#FF9500] text-white font-mono text-[9px] font-bold flex items-center justify-center">
                      {pendingLeadCount}
                    </span>
                  )}
                </span>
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
