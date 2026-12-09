import React, { useEffect, useRef, useState } from 'react';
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
  collapseThreshold = 4,
  rightSlot,
  testId = 'breadcrumb-drill-bar',
}: BreadcrumbDrillBarProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverHostRef = useRef<HTMLDivElement>(null);

  const shouldCollapse = items.length >= collapseThreshold && items.length >= 3;
  const rootNode = items[0] ?? null;
  const tailNode = items.length > 0 ? items[items.length - 1]! : null;
  const collapsedAncestors = shouldCollapse ? items.slice(0, items.length - 1) : [];

  useEffect(() => {
    setPopoverOpen(false);
  }, [items.length, tailNode?.id]);

  useEffect(() => {
    if (!popoverOpen || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        popoverHostRef.current &&
        target &&
        !popoverHostRef.current.contains(target)
      ) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPopoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [popoverOpen]);

  return (
    <div
      data-testid={testId}
      className="px-4 py-3 border-b border-[#ECE7DC] flex flex-wrap items-center justify-between gap-2.5 shrink-0 bg-[#FBFAF7]"
    >
      <nav
        aria-label={isEn ? 'Drill-down breadcrumb' : '面包屑层级路径'}
        className="flex items-center gap-1 min-w-0 flex-1 flex-wrap"
      >
        <span className="h-[24px] px-2 rounded-[7px] bg-[#F3F1EC] border border-[#E5DFD3] font-mono text-[11px] font-semibold text-[#2C5877] inline-flex items-center shrink-0 tabular-nums">
          {stageStep}
        </span>

        {shouldCollapse && rootNode && tailNode ? (
          <>
            <ChevronRight
              className="w-3.5 h-3.5 text-[#6B665E]/55 shrink-0"
              aria-hidden="true"
            />
            {rootNode.onSelect ? (
              <button
                type="button"
                onClick={() => rootNode.onSelect?.()}
                className="px-1.5 py-0.5 rounded-[6px] text-[13.5px] font-medium text-[#6B665E] hover:text-[#1C1B18] hover:bg-[#F3F1EC] transition-colors truncate max-w-[160px] cursor-pointer"
              >
                {rootNode.label}
              </button>
            ) : (
              <span className="px-1.5 py-0.5 text-[13.5px] font-medium text-[#6B665E] truncate max-w-[160px]">
                {rootNode.label}
              </span>
            )}

            <ChevronRight
              className="w-3.5 h-3.5 text-[#6B665E]/55 shrink-0"
              aria-hidden="true"
            />

            <div ref={popoverHostRef} className="relative inline-flex items-center">
              <button
                type="button"
                data-testid="breadcrumb-ellipsis-trigger"
                aria-expanded={popoverOpen}
                aria-haspopup="menu"
                aria-label={
                  isEn
                    ? 'Show collapsed hierarchy levels'
                    : '展开已折叠的上级路径树'
                }
                title={isEn ? 'Quick-jump ancestor tree' : '快速跳转上级层级'}
                onClick={() => setPopoverOpen((prev) => !prev)}
                className="h-[24px] px-2 rounded-full bg-[#F3F1EC] hover:bg-[#E6E2D9] border border-[#E5DFD3] text-[12px] font-semibold tracking-wider text-[#6B665E] hover:text-[#1C1B18] inline-flex items-center justify-center transition-colors cursor-pointer shrink-0"
              >
                ···
              </button>

              {popoverOpen && (
                <div
                  role="menu"
                  data-testid="breadcrumb-tree-popover"
                  aria-label={isEn ? 'Ancestor hierarchy tree' : '路径层级树'}
                  className="absolute left-0 top-[calc(100%+6px)] z-40 min-w-[236px] max-w-[320px] rounded-[12px] bg-[#FBFAF7] border border-[#E5DFD3] shadow-[0_10px_28px_rgba(28,27,24,0.09)] p-2 space-y-0.5 fn-reveal"
                >
                  {collapsedAncestors.map((node, depth) => (
                    <button
                      key={`tree-${node.id}-${depth}`}
                      type="button"
                      role="menuitem"
                      data-testid={`breadcrumb-tree-item-${node.id}`}
                      onClick={() => {
                        setPopoverOpen(false);
                        node.onSelect?.();
                      }}
                      style={{ paddingLeft: `${8 + depth * 14}px` }}
                      className="w-full py-1.5 pr-2.5 rounded-[8px] text-left text-[13px] font-medium text-[#6B665E] hover:text-[#1C1B18] hover:bg-[#F3F1EC] flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      {depth > 0 && (
                        <span
                          aria-hidden="true"
                          className="font-mono text-[11px] text-[#6B665E]/55 shrink-0"
                        >
                          └
                        </span>
                      )}
                      <span className="truncate">{node.label}</span>
                    </button>
                  ))}
                  <div
                    style={{
                      paddingLeft: `${8 + collapsedAncestors.length * 14}px`,
                    }}
                    className="py-1.5 pr-2.5 rounded-[8px] bg-[#F3F1EC]/75 text-[13px] font-semibold text-[#1C1B18] flex items-center gap-1.5"
                  >
                    <span
                      aria-hidden="true"
                      className="font-mono text-[11px] text-[#2C5877] shrink-0"
                    >
                      └
                    </span>
                    <span className="truncate">{tailNode.label}</span>
                  </div>
                </div>
              )}
            </div>

            <ChevronRight
              className="w-3.5 h-3.5 text-[#6B665E]/55 shrink-0"
              aria-hidden="true"
            />

            <span
              key={tailNode.id}
              aria-current="page"
              data-testid="breadcrumb-active-leaf"
              className="fn-breadcrumb-leaf px-1.5 py-0.5 text-[14px] font-semibold text-[#1C1B18] truncate max-w-[280px]"
            >
              {tailNode.label}
            </span>
          </>
        ) : (
          items.map((node, idx) => {
            const isLast = idx === items.length - 1;
            return (
              <React.Fragment key={node.id}>
                <ChevronRight
                  className="w-3.5 h-3.5 text-[#6B665E]/55 shrink-0"
                  aria-hidden="true"
                />
                {isLast ? (
                  <span
                    key={`leaf-${node.id}`}
                    aria-current="page"
                    data-testid="breadcrumb-active-leaf"
                    className="fn-breadcrumb-leaf px-1.5 py-0.5 text-[14px] font-semibold text-[#1C1B18] truncate max-w-[300px]"
                  >
                    {node.label}
                  </span>
                ) : node.onSelect ? (
                  <button
                    type="button"
                    onClick={() => node.onSelect?.()}
                    className="px-1.5 py-0.5 rounded-[6px] text-[13.5px] font-medium text-[#6B665E] hover:text-[#1C1B18] hover:bg-[#F3F1EC] transition-colors truncate max-w-[190px] cursor-pointer"
                  >
                    {node.label}
                  </button>
                ) : (
                  <span className="px-1.5 py-0.5 text-[13.5px] font-medium text-[#6B665E] truncate max-w-[190px]">
                    {node.label}
                  </span>
                )}
              </React.Fragment>
            );
          })
        )}
      </nav>

      {rightSlot && (
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {rightSlot}
        </div>
      )}
    </div>
  );
}
