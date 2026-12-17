import React from 'react';
import { ChevronRight } from 'lucide-react';
import { useLocale } from '../domain/i18n';
import { InlineAcademicText } from './AcademicContent';

export interface BreadcrumbNode {
  id: string;
  label: string;
  onSelect?: () => void;
}

export interface BreadcrumbDrillBarProps {
  stageStep: '01' | '02' | '04';
  items: ReadonlyArray<BreadcrumbNode>;
  collapseThreshold?: number;
  rightSlot?: React.ReactNode;
  testId?: string;
}

export function BreadcrumbDrillBar({
  stageStep,
  items,
  rightSlot,
  testId = 'breadcrumb-drill-bar',
}: BreadcrumbDrillBarProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  // Strictly 2 levels max (root/context + current leaf) — zero artificial intermediate folders or ellipsis popovers
  const visibleItems: ReadonlyArray<BreadcrumbNode> =
    items.length > 2 ? [items[0]!, items[items.length - 1]!] : items;

  return (
    <div
      data-testid={testId}
      className="px-5 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2.5 flex-nowrap shrink-0 bg-[var(--bg)]"
    >
      <nav
        aria-label={isEn ? 'Drill-down breadcrumb' : '面包屑层级路径'}
        className="flex items-center gap-1.5 flex-1 min-w-0 overflow-hidden whitespace-nowrap"
      >
        <span className="w-[26px] h-[26px] rounded-[6px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] text-[11.5px] font-semibold inline-flex items-center justify-center shrink-0 tabular-nums mr-1">
          {stageStep}
        </span>

        {visibleItems.map((node, idx) => {
          const isLast = idx === visibleItems.length - 1;
          return (
            <React.Fragment key={node.id}>
              {idx > 0 && (
                <ChevronRight
                  className="w-3.5 h-3.5 text-[var(--ink-faint)] shrink-0"
                  aria-hidden="true"
                />
              )}
              {isLast ? (
                <span
                  key={`leaf-${node.id}`}
                  aria-current="page"
                  data-testid="breadcrumb-active-leaf"
                  className="fn-breadcrumb-leaf px-1.5 py-0.5 text-[14px] font-semibold text-[var(--ink)] min-w-0 flex-1 truncate max-w-none"
                >
                  <InlineAcademicText text={node.label} />
                </span>
              ) : node.onSelect ? (
                <button
                  type="button"
                  onClick={() => node.onSelect?.()}
                  className="px-1.5 py-0.5 rounded-[6px] text-[13.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors shrink-0 truncate max-w-[180px] cursor-pointer"
                >
                  {node.label}
                </button>
              ) : (
                <span className="px-1.5 py-0.5 text-[13.5px] font-medium text-[var(--ink-secondary)] shrink-0 truncate max-w-[180px]">
                  {node.label}
                </span>
              )}
            </React.Fragment>
          );
        })}
      </nav>

      {rightSlot && (
        <div className="flex items-center gap-1.5 shrink-0 flex-nowrap">
          {rightSlot}
        </div>
      )}
    </div>
  );
}

