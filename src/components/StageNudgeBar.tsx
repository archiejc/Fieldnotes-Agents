import { Sparkles, X } from 'lucide-react';
import type { AgentActionChip } from '../domain/data';
import { useLocale } from '../domain/i18n';
import type { StageNudge } from '../domain/workspace';

interface StageNudgeBarProps {
  nudge: StageNudge | null;
  onTriggerAction: (action: AgentActionChip) => void;
  onDismiss: (nudgeId: string) => void;
}

export function StageNudgeBar({
  nudge,
  onTriggerAction,
  onDismiss,
}: StageNudgeBarProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  if (!nudge) return null;

  const toneStyle =
    nudge.tone === 'attention'
      ? 'bg-[#FF9500]/[0.06] border-[#FF9500]/25'
      : nudge.tone === 'settled'
      ? 'bg-[#34C759]/[0.05] border-[#34C759]/25'
      : 'bg-[var(--surface)] border-[var(--border)]';

  const iconTone =
    nudge.tone === 'attention'
      ? 'text-[#D97706] dark:text-[#FF9F0A]'
      : nudge.tone === 'settled'
      ? 'text-[#15803D] dark:text-[#30D158]'
      : 'text-[var(--accent)]';

  return (
    <div
      role="region"
      aria-label={isEn ? 'Stage guidance' : '阶段引导提示'}
      data-testid="stage-nudge-bar"
      className={`rounded-full border px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 transition-colors ${toneStyle}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Sparkles className={`w-3.5 h-3.5 shrink-0 ${iconTone}`} aria-hidden="true" />
        <p className="text-[12.5px] font-medium text-[var(--ink)] truncate">
          {nudge.summary}
        </p>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {nudge.primaryAction && (
          <button
            type="button"
            onClick={() => onTriggerAction(nudge.primaryAction!)}
            className="min-h-[28px] px-3 rounded-full bg-[var(--ink)] text-[var(--bg)] hover:opacity-85 text-[11.5px] font-medium whitespace-nowrap transition-opacity cursor-pointer"
          >
            {nudge.primaryAction.label}
          </button>
        )}
        {nudge.secondaryAction && (
          <button
            type="button"
            onClick={() => onTriggerAction(nudge.secondaryAction!)}
            className="min-h-[28px] px-2.5 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[var(--ink)] hover:border-[var(--ink-muted)] text-[11.5px] font-medium whitespace-nowrap transition-colors cursor-pointer"
          >
            {nudge.secondaryAction.label}
          </button>
        )}
        <button
          type="button"
          onClick={() => onDismiss(nudge.id)}
          aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
          className="h-6 w-6 rounded-full inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors cursor-pointer"
        >
          <X className="w-3 h-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
