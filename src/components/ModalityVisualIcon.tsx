import { useId } from 'react';
import { type SourcesSubPageId } from '../domain/data';
import { getModalityMeta, useLocale } from '../domain/i18n';

interface ModalityVisualIconProps {
  kind: SourcesSubPageId;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  decorative?: boolean;
  label?: string;
}

interface GlassPalette {
  topStop: string;
  midStop: string;
  bottomStop: string;
  secondaryTop: string;
  secondaryBottom: string;
  shadowColor: string;
}

const LIQUID_PALETTES: Record<SourcesSubPageId, GlassPalette> = {
  curation: {
    topStop: '#8B95FF',
    midStop: '#5E5CE6',
    bottomStop: '#4338CA',
    secondaryTop: '#C7D2FE',
    secondaryBottom: '#818CF8',
    shadowColor: '#3730A3',
  },
  document: {
    topStop: '#60C5FF',
    midStop: '#007AFF',
    bottomStop: '#0055D4',
    secondaryTop: '#BAE6FD',
    secondaryBottom: '#38BDF8',
    shadowColor: '#0040A8',
  },
  audio: {
    topStop: '#FCD34D',
    midStop: '#FF8A00',
    bottomStop: '#EA580C',
    secondaryTop: '#FDE68A',
    secondaryBottom: '#FB923C',
    shadowColor: '#C2410C',
  },
  image: {
    topStop: '#6EE7A0',
    midStop: '#28C75A',
    bottomStop: '#15803D',
    secondaryTop: '#BBF7D0',
    secondaryBottom: '#4ADE80',
    shadowColor: '#166534',
  },
  video: {
    topStop: '#67E8F9',
    midStop: '#1CA7C9',
    bottomStop: '#0E7490',
    secondaryTop: '#A5F3FC',
    secondaryBottom: '#22D3EE',
    shadowColor: '#0E5E75',
  },
};

const SIZE_CLASSES: Record<NonNullable<ModalityVisualIconProps['size']>, string> = {
  xs: 'w-5 h-5 rounded-[5.5px]',
  sm: 'w-8 h-8 rounded-[8px]',
  md: 'w-11 h-11 rounded-[11px]',
  lg: 'w-14 h-14 rounded-[14px]',
};

export function ModalityVisualIcon({
  kind,
  size = 'md',
  decorative = true,
  label,
}: ModalityVisualIconProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const palette = LIQUID_PALETTES[kind];
  const sizeClass = SIZE_CLASSES[size];

  const primaryGradId = `lg-pri-${uid}`;
  const secondaryGradId = `lg-sec-${uid}`;
  const frostGradId = `lg-frost-${uid}`;
  const rimGradId = `lg-rim-${uid}`;
  const sheenGradId = `lg-sheen-${uid}`;
  const shadowFilterId = `lg-drop-${uid}`;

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
      className={`liquid-glass-icon inline-flex items-center justify-center shrink-0 select-none ${sizeClass}`}
    >
      <svg
        viewBox="0 0 48 48"
        fill="none"
        aria-hidden="true"
        className="w-full h-full block"
      >
        <defs>
          {/* Primary sculpted crystal gradient */}
          <linearGradient id={primaryGradId} x1="14" y1="10" x2="34" y2="38" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={palette.topStop} stopOpacity="0.96" />
            <stop offset="52%" stopColor={palette.midStop} stopOpacity="0.92" />
            <stop offset="100%" stopColor={palette.bottomStop} stopOpacity="0.96" />
          </linearGradient>

          {/* Secondary translucent glass plane gradient (for optical overlap refraction) */}
          <linearGradient id={secondaryGradId} x1="16" y1="12" x2="35" y2="36" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={palette.secondaryTop} stopOpacity="0.65" />
            <stop offset="100%" stopColor={palette.secondaryBottom} stopOpacity="0.42" />
          </linearGradient>

          {/* Luminous frosted white glass detail gradient */}
          <linearGradient id={frostGradId} x1="16" y1="11" x2="32" y2="35" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.96" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.72" />
          </linearGradient>

          {/* Specular glass edge highlight stroke */}
          <linearGradient id={rimGradId} x1="12" y1="10" x2="36" y2="38" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.92" />
            <stop offset="48%" stopColor="#FFFFFF" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.58" />
          </linearGradient>

          {/* Subtle top-left curved refractive glass sheen */}
          <linearGradient id={sheenGradId} x1="6" y1="2" x2="28" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.46" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>

          {/* Soft optical elevation shadow beneath the sculpted glass glyph */}
          <filter id={shadowFilterId} x="-20%" y="-15%" width="140%" height="145%">
            <feDropShadow
              dx="0"
              dy="1.5"
              stdDeviation="1.35"
              floodColor={palette.shadowColor}
              floodOpacity="0.22"
            />
          </filter>
        </defs>

        {/* Subtle curved optical lens reflection across upper glass */}
        <path
          d="M0 0H48V17C35 21.5 16.5 23.5 0 19.5V0Z"
          fill={`url(#${sheenGradId})`}
        />

        {/* Minimalist Apple Liquid Glass Glyphs */}
        <g filter={`url(#${shadowFilterId})`}>
          {kind === 'curation' && (
            <>
              {/* Lower translucent crystal plane */}
              <path
                d="M24 21.2L35.2 27.1C36.4 27.75 36.4 29.45 35.2 30.1L25.7 35.1C24.64 35.66 23.36 35.66 22.3 35.1L12.8 30.1C11.6 29.45 11.6 27.75 12.8 27.1L24 21.2Z"
                fill={`url(#${secondaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.85"
              />
              {/* Upper sculpted crystal plane overlapping lower plane */}
              <path
                d="M24 12.5L35.2 18.4C36.4 19.05 36.4 20.75 35.2 21.4L25.7 26.4C24.64 26.96 23.36 26.96 22.3 26.4L12.8 21.4C11.6 20.75 11.6 19.05 12.8 18.4L24 12.5Z"
                fill={`url(#${primaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.95"
              />
            </>
          )}

          {kind === 'document' && (
            <>
              {/* Sculpted Sapphire glass sheet */}
              <path
                d="M17.8 10.8H26.2L34.4 19V32.8C34.4 35.23 32.43 37.2 30 37.2H17.8C15.37 37.2 13.4 35.23 13.4 32.8V15.2C13.4 12.77 15.37 10.8 17.8 10.8Z"
                fill={`url(#${primaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.95"
                strokeLinejoin="round"
              />
              {/* True closed frosted-glass corner fold flap */}
              <path
                d="M26.2 10.8L34.4 19H29.4C27.63 19 26.2 17.57 26.2 15.8V10.8Z"
                fill={`url(#${frostGradId})`}
                fillOpacity="0.78"
                stroke="#FFFFFF"
                strokeOpacity="0.85"
                strokeWidth="0.8"
                strokeLinejoin="round"
              />
              {/* Two serene frosted glass lines */}
              <rect x="18" y="23.6" width="11.6" height="2.3" rx="1.15" fill={`url(#${frostGradId})`} />
              <rect x="18" y="28.6" width="7.6" height="2.3" rx="1.15" fill={`url(#${frostGradId})`} fillOpacity="0.82" />
            </>
          )}

          {kind === 'video' && (
            <>
              {/* Sculpted Cyan glass cinema frame */}
              <rect
                x="11.6"
                y="13.6"
                width="24.8"
                height="20.8"
                rx="6.2"
                fill={`url(#${primaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.95"
              />
              {/* Frosted play triangle */}
              <path
                d="M21.2 19.2L29.6 24L21.2 28.8V19.2Z"
                fill={`url(#${frostGradId})`}
                stroke="#FFFFFF"
                strokeOpacity="0.85"
                strokeWidth="0.6"
                strokeLinejoin="round"
              />
            </>
          )}

          {kind === 'audio' && (
            <>
              {/* 5 pure sculpted Liquid Glass acoustic capsules */}
              <rect
                x="12"
                y="19.6"
                width="3.5"
                height="8.8"
                rx="1.75"
                fill={`url(#${secondaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.65"
              />
              <rect
                x="17.1"
                y="15.2"
                width="3.6"
                height="17.6"
                rx="1.8"
                fill={`url(#${primaryGradId})`}
                fillOpacity="0.88"
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.75"
              />
              <rect
                x="22.2"
                y="11.2"
                width="3.6"
                height="25.6"
                rx="1.8"
                fill={`url(#${primaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.85"
              />
              <rect
                x="27.3"
                y="16.2"
                width="3.6"
                height="15.6"
                rx="1.8"
                fill={`url(#${primaryGradId})`}
                fillOpacity="0.88"
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.75"
              />
              <rect
                x="32.5"
                y="19.6"
                width="3.5"
                height="8.8"
                rx="1.75"
                fill={`url(#${secondaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.65"
              />
            </>
          )}

          {kind === 'image' && (
            <>
              {/* Sculpted Emerald glass aperture frame */}
              <rect
                x="11.8"
                y="13.2"
                width="24.4"
                height="21.6"
                rx="6.6"
                fill={`url(#${primaryGradId})`}
                stroke={`url(#${rimGradId})`}
                strokeWidth="0.95"
              />
              {/* Frosted optical lens ring */}
              <circle
                cx="24"
                cy="24.2"
                r="6.2"
                fill="#FFFFFF"
                fillOpacity="0.22"
                stroke={`url(#${frostGradId})`}
                strokeWidth="1.45"
              />
              {/* Inner luminous glass pupil */}
              <circle cx="24" cy="24.2" r="2.6" fill={`url(#${frostGradId})`} />
              {/* Specular viewfinder pearl */}
              <circle cx="31.4" cy="17.8" r="1.25" fill="#FFFFFF" fillOpacity="0.92" />
            </>
          )}
        </g>
      </svg>
    </span>
  );
}
