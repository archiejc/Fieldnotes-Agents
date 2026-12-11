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
      ? 'bg-[#FAFAFB] border-[#E8EAEE] border-l-2 border-l-[#C27803]'
      : nudge.tone === 'settled'
      ? 'bg-[#FAFAFB] border-[#E8EAEE] border-l-2 border-l-[#16A34A]'
      : 'bg-[#FAFAFB] border-[#E8EAEE] border-l-2 border-l-[#1A4BE0]';

  const iconTone =
    nudge.tone === 'attention'
      ? 'text-[#C27803]'
      : nudge.tone === 'settled'
      ? 'text-[#16A34A]'
      : 'text-[#1A4BE0]';

  return (
    <div
      role="region"
      aria-label={isEn ? 'Stage guidance' : '阶段引导提示'}
      data-testid="stage-nudge-bar"
      className={`rounded-[6px] border px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 transition-colors ${toneStyle}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Sparkles className={`w-3.5 h-3.5 shrink-0 ${iconTone}`} aria-hidden="true" />
        <p className="text-[12.5px] font-medium text-[#111318] truncate">
          {nudge.summary}
        </p>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {nudge.primaryAction && (
          <button
            type="button"
            onClick={() => onTriggerAction(nudge.primaryAction!)}
            className="min-h-[28px] px-3 rounded-[6px] border border-[#D8E5FD] bg-[#EEF3FE] text-[#1A4BE0] hover:bg-[#D8E5FD] text-[11.5px] font-semibold whitespace-nowrap transition-colors cursor-pointer"
          >
            {nudge.primaryAction.label}
          </button>
        )}
        {nudge.secondaryAction && (
          <button
            type="button"
            onClick={() => onTriggerAction(nudge.secondaryAction!)}
            className="min-h-[28px] px-2.5 rounded-[6px] border border-[#E8EAEE] bg-[#FFFFFF] text-[#111318] hover:bg-[#F4F5F7] hover:border-[#CBD0DA] text-[11.5px] font-medium whitespace-nowrap transition-colors cursor-pointer"
          >
            {nudge.secondaryAction.label}
          </button>
        )}
        <button
          type="button"
          onClick={() => onDismiss(nudge.id)}
          aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
          className="h-6 w-6 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] hover:bg-[#EFEFF2] transition-colors cursor-pointer"
        >
          <X className="w-3 h-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
