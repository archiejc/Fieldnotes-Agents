import React from 'react';
import { FolderOpen, Network, Shapes, Tag } from 'lucide-react';
import { STAGES, type StageId } from '../domain/data';

interface TopNavProps {
  stage: StageId;
  onSelectStage: (stage: StageId) => void;
  onOpenAddSource: () => void;
}

const STAGE_ICONS: Record<StageId, React.ComponentType<{ className?: string }>> = {
  sources: FolderOpen,
  ontology: Shapes,
  labeling: Tag,
  studio: Network,
};

export function TopNav({ stage, onSelectStage, onOpenAddSource }: TopNavProps) {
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
        <div className="max-w-[1400px] mx-auto px-5 md:px-10 py-4 md:py-5 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <a
            href="#main-stage"
            onClick={(e) => {
              e.preventDefault();
              onSelectStage('sources');
            }}
            className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--ink)] whitespace-nowrap shrink-0"
          >
            FieldNotes
          </a>

          {/* Zone 2: 4 concise single-line workflow stage links */}
          <nav
            role="tablist"
            aria-label="Investigation Stages"
            className="hidden md:flex items-center gap-8"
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
                  className={`relative py-1 inline-flex items-center gap-1 text-[13.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'text-[var(--ink)] font-semibold'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                  }`}
                >
                  <span className="tabular-nums">{item.step}.</span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 primary pill action */}
          <button
            type="button"
            onClick={onOpenAddSource}
            className="min-h-[38px] px-5 py-2 rounded-full bg-[var(--ink)] text-[var(--bg)] hover:opacity-85 text-[13.5px] font-medium inline-flex items-center justify-center whitespace-nowrap shrink-0 transition-opacity cursor-pointer"
          >
            Add Source
          </button>
        </div>
      </header>

      {/* Mobile Bottom Tab Bar (Thumb Zone, <15% total sticky cap) */}
      <nav
        aria-label="Mobile Investigation Stages"
        className="md:hidden fixed bottom-0 inset-x-0 z-30 backdrop-blur-[20px] bg-[var(--surface)] border-t border-[var(--border)] pb-[env(safe-area-inset-bottom)]"
      >
        <div role="tablist" aria-label="Investigation Stages" className="grid grid-cols-4 h-[56px]">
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
                <span className={`text-[11px] leading-tight whitespace-nowrap ${active ? 'font-semibold' : 'font-medium'}`}>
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
