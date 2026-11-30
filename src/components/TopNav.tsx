import React from 'react';
import { FolderOpen, Network, Plus, Shapes } from 'lucide-react';
import { STAGES, type StageId } from '../domain/data';

interface TopNavProps {
  stage: StageId;
  onSelectStage: (stage: StageId) => void;
  onOpenAddSource: () => void;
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
      <header className="sticky top-0 z-30 lg-header">
        <div className="max-w-[1400px] mx-auto px-5 md:px-10 h-[58px] flex items-center justify-between gap-4 md:gap-8">
          {/* Zone 1: Calm Wordmark */}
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

          {/* Zone 2: 3 Investigation Stages inside Recessed Liquid Glass Track */}
          <nav
            role="tablist"
            aria-label="Investigation Stages"
            className="hidden md:inline-flex items-center gap-0.5 p-1 rounded-full lg-track"
          >
            {STAGES.map((item, idx) => {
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
                      active ? 'text-[var(--accent)] font-semibold' : 'opacity-55'
                    }`}
                  >
                    {item.step}
                  </span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Tactile Liquid Glass Source Action */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenAddSource}
              className="lg-btn min-h-[34px] px-3.5 rounded-full text-[var(--ink)] text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 text-[var(--accent)]" aria-hidden="true" />
              <span>Source</span>
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Bottom Liquid Glass Tab Bar */}
      <nav
        aria-label="Mobile Investigation Stages"
        className="md:hidden fixed bottom-0 inset-x-0 z-30 lg-header border-t border-[var(--glass-edge)] border-b-0 pb-[env(safe-area-inset-bottom)]"
      >
        <div role="tablist" aria-label="Investigation Stages" className="grid grid-cols-3 h-[54px]">
          {STAGES.map((item) => {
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
