import { FileText, Film, Image as ImageIcon, Layers, Mic } from 'lucide-react';
import { type SourcesSubPageId } from '../domain/data';
import { getModalityMeta, useLocale } from '../domain/i18n';

interface ModalityVisualIconProps {
  kind: SourcesSubPageId;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  decorative?: boolean;
  label?: string;
}

const SIZE_CLASSES: Record<NonNullable<ModalityVisualIconProps['size']>, string> = {
  xs: 'w-5 h-5 rounded-[4px]',
  sm: 'w-7 h-7 rounded-[5px]',
  md: 'w-9 h-9 rounded-[6px]',
  lg: 'w-11 h-11 rounded-[8px]',
};
const ICON_CLASSES: Record<NonNullable<ModalityVisualIconProps['size']>, string> = {
  xs: 'w-3 h-3', sm: 'w-3.5 h-3.5', md: 'w-4 h-4', lg: 'w-5 h-5',
};
const ICONS: Record<SourcesSubPageId, typeof Layers> = {
  curation: Layers, document: FileText, audio: Mic, image: ImageIcon, video: Film,
};

export function ModalityVisualIcon({ kind, size = 'md', decorative = true, label }: ModalityVisualIconProps) {
  const { locale } = useLocale();
  const Icon = ICONS[kind];
  const baseLabel = kind === 'curation' ? (locale === 'en' ? 'Data Curation' : '线索整理') : getModalityMeta(kind, locale).pageTitle;
  const accessibleLabel = label ?? (locale === 'en' ? `${baseLabel} icon` : `${baseLabel}图标`);

  return (
    <span
      data-kind={kind}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : accessibleLabel}
      aria-hidden={decorative ? 'true' : undefined}
      className={`liquid-glass-icon inline-flex items-center justify-center shrink-0 select-none border ${SIZE_CLASSES[size]}`}
    >
      <Icon className={ICON_CLASSES[size]} strokeWidth={1.9} aria-hidden="true" />
    </span>
  );
}
