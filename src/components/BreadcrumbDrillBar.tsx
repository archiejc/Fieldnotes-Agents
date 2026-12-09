import React from 'react';
import { ChevronRight } from 'lucide-react';
import { useLocale } from '../domain/i18n';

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
      className="px-5 py-3.5 border-b border-[rgba(29,37,48,0.08)] flex flex-wrap items-center justify-between gap-3 shrink-0 bg-[#FFFFFF]"
    >
      <nav
        aria-label={isEn ? 'Drill-down breadcrumb' : '面包屑层级路径'}
        className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap"
      >
        <span className="w-[28px] h-[28px] rounded-[8px] bg-[#1D2530] text-[#FFFFFF] font-mono text-[11.5px] font-semibold inline-flex items-center justify-center shrink-0 tabular-nums mr-1">
          {stageStep}
        </span>

        {visibleItems.map((node, idx) => {
          const isLast = idx === visibleItems.length - 1;
          return (
            <React.Fragment key={node.id}>
              {idx > 0 && (
                <ChevronRight
                  className="w-3.5 h-3.5 text-[#525A66] shrink-0"
                  aria-hidden="true"
                />
              )}
              {isLast ? (
                <span
                  key={`leaf-${node.id}`}
                  aria-current="page"
                  data-testid="breadcrumb-active-leaf"
                  className="fn-breadcrumb-leaf px-1.5 py-0.5 text-[14px] font-semibold text-[#1D2530] truncate max-w-[340px]"
                >
                  {node.label}
                </span>
              ) : node.onSelect ? (
                <button
                  type="button"
                  onClick={() => node.onSelect?.()}
                  className="px-1.5 py-0.5 rounded-[6px] text-[13.5px] font-medium text-[#4E5663] hover:text-[#1D2530] hover:bg-[#F6F5F1] transition-colors truncate max-w-[240px] cursor-pointer"
                >
                  {node.label}
                </button>
              ) : (
                <span className="px-1.5 py-0.5 text-[13.5px] font-medium text-[#4E5663] truncate max-w-[240px]">
                  {node.label}
                </span>
              )}
            </React.Fragment>
          );
        })}
      </nav>

      {rightSlot && (
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {rightSlot}
        </div>
      )}
    </div>
  );
}

