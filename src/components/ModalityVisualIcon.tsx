import {
  FileText,
  Film,
  Image as ImageIcon,
  Layers,
  Mic,
} from 'lucide-react';
import { type SourcesSubPageId } from '../domain/data';
import { getModalityMeta, useLocale } from '../domain/i18n';
import { MODALITY_SEMANTIC_COLORS } from '../lib/designTokens';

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
  xs: 'w-3 h-3',
  sm: 'w-3.5 h-3.5',
  md: 'w-4 h-4',
  lg: 'w-5 h-5',
};

export function ModalityVisualIcon({
  kind,
  size = 'md',
  decorative = true,
  label,
}: ModalityVisualIconProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const palette = MODALITY_SEMANTIC_COLORS[kind];
  const sizeClass = SIZE_CLASSES[size];
  const iconClass = ICON_CLASSES[size];

  const accessibleLabel =
    label ??
    (kind === 'curation'
      ? isEn
        ? 'Data Curation icon'
        : '线索整理图标'
      : isEn
        ? `${getModalityMeta(kind, locale).pageTitle} icon`
        : `${getModalityMeta(kind, locale).pageTitle}图标`);

  return (
    <span
      data-kind={kind}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : accessibleLabel}
      aria-hidden={decorative ? 'true' : undefined}
      style={{
        backgroundColor: palette.tintHex,
        borderColor: palette.borderHex,
        color: palette.hex,
      }}
      className={`liquid-glass-icon inline-flex items-center justify-center shrink-0 select-none border ${sizeClass}`}
    >
      {kind === 'curation' && <Layers className={iconClass} strokeWidth={1.9} aria-hidden="true" />}
      {kind === 'document' && <FileText className={iconClass} strokeWidth={1.9} aria-hidden="true" />}
      {kind === 'audio' && <Mic className={iconClass} strokeWidth={1.9} aria-hidden="true" />}
      {kind === 'image' && <ImageIcon className={iconClass} strokeWidth={1.9} aria-hidden="true" />}
      {kind === 'video' && <Film className={iconClass} strokeWidth={1.9} aria-hidden="true" />}
    </span>
  );
}
