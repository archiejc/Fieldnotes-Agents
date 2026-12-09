import type { EntityColorKey, SourceModality } from '../domain/data';

export interface OklchColor {
  L: number;
  C: number;
  H: number;
}

/**
 * Taste-Skill dealt visual system metadata for the FieldNotes warm-paper academic workbench.
 * Dealt via `taste-skill` (`linen-harbour` + `Host Grotesk` / `JetBrains Mono`, `sharp` radius scale).
 */
export const TASTE_SKILL_DEAL = {
  paletteId: 'linen-harbour',
  typePairingId: 'host',
  displayFont: 'Host Grotesk',
  bodyFont: 'Host Grotesk',
  monoFont: 'JetBrains Mono',
  radiusScale: 'sharp',
  spacingScalePx: [4, 8, 12, 16, 24, 32, 48] as const,
} as const;

/**
 * Core warm-paper academic workbench tokens (90-95% neutral warm paper,
 * warm near-black ink >= 7:1, muted ink >= 4.5:1, single non-purple harbour-blue accent < 3% screen area).
 */
export const WORKBENCH_TOKENS = {
  bg: '#F2F0EB',
  paper: '#FFFFFF',
  topNavBg: '#F8F7F4',
  surfaceMuted: '#F6F5F1',
  surfaceTile: '#F4F3EF',
  userBubble: '#EFECE5',
  workingCardBg: '#FDFDFD',
  surface: '#E6E2D9',
  surfaceHover: '#DDD8CE',
  border: '#D5CFC3',
  borderSubtle: '#E3DED4',
  ink: '#1D2530',
  inkDeep: '#1C1B18',
  inkSecondary: '#4E5663',
  inkMuted: '#525A66',
  inkAncestor: '#6B665E',
  accent: '#2C5877',
  accentHover: '#22455E',
  accentTint: '#EBF1F5',
  accentInk: '#FFFFFF',
  cardBorder: '#E5DFD3',
  cardDivider: '#ECE7DC',
  matrixGridLine: '#DDD7CB',
  matrixCalm: '#5282D1',
  matrixCrest: '#1871FF',
  matrixCutout: '#EEF7FF',
  scrollbarThumb: '#CFC8BA',
  scrollbarThumbHover: '#B5AD9D',
  tension: '#B45309',
  tensionStroke: '#F59E0B',
  tensionTint: '#FEF6E7',
  success: '#1F6A4A',
  successTint: '#EAF4EE',
  danger: '#A63446',
  dangerTint: '#FAECEE',
} as const;

export interface EntitySemanticStyle {
  label: string;
  chip: string;
  dot: string;
  fill: string;
  stroke: string;
  strokeHex: string;
  text: string;
  badgeBg: string;
}

/**
 * Semantic entity palette with strict zero-purple guarantee (OKLCH hue never in 270°..330°).
 * Note: Schema enum key `'plum'` is preserved for zero backend/JSON data contract breakage,
 * while visually mapped to deep terracotta-rose (`#A63446`, OKLCH H ≈ 15.3°) outside 270°..330°.
 */
export const ENTITY_SEMANTIC_COLORS: Record<EntityColorKey, EntitySemanticStyle> = {
  teal: {
    label: '设备与设施',
    chip: 'bg-[#E9F3F2] text-[#154A45] border-[#BBDAD7]',
    dot: 'bg-[#1F6A64]',
    fill: '#E9F3F2',
    stroke: '#1F6A64',
    strokeHex: '#1F6A64',
    text: '#154A45',
    badgeBg: '#E9F3F2',
  },
  lapis: {
    label: '人物与群体',
    chip: 'bg-[#EBF1F8] text-[#1B3F76] border-[#C1D4EB]',
    dot: 'bg-[#2457A6]',
    fill: '#EBF1F8',
    stroke: '#2457A6',
    strokeHex: '#2457A6',
    text: '#1B3F76',
    badgeBg: '#EBF1F8',
  },
  amber: {
    label: '异常与风险',
    chip: 'bg-[#FBF2E4] text-[#6E440E] border-[#E8CEA3]',
    dot: 'bg-[#9C6318]',
    fill: '#FBF2E4',
    stroke: '#9C6318',
    strokeHex: '#9C6318',
    text: '#6E440E',
    badgeBg: '#FBF2E4',
  },
  crimson: {
    label: '冲突与张力',
    chip: 'bg-[#FAEDE8] text-[#7D2E18] border-[#E7C3B6]',
    dot: 'bg-[#B0482B]',
    fill: '#FAEDE8',
    stroke: '#B0482B',
    strokeHex: '#B0482B',
    text: '#7D2E18',
    badgeBg: '#FAEDE8',
  },
  forest: {
    label: '空间与路段',
    chip: 'bg-[#ECF3E7] text-[#314A20] border-[#C5D8B7]',
    dot: 'bg-[#4B6935]',
    fill: '#ECF3E7',
    stroke: '#4B6935',
    strokeHex: '#4B6935',
    text: '#314A20',
    badgeBg: '#ECF3E7',
  },
  plum: {
    label: '制度与台账',
    chip: 'bg-[#F9ECEF] text-[#73212E] border-[#E4BEC5]',
    dot: 'bg-[#A63446]',
    fill: '#F9ECEF',
    stroke: '#A63446',
    strokeHex: '#A63446',
    text: '#73212E',
    badgeBg: '#F9ECEF',
  },
};

export const MODALITY_SEMANTIC_COLORS: Record<SourceModality | 'curation', {
  hex: string;
  tintHex: string;
  borderHex: string;
  barClass: string;
}> = {
  curation: {
    hex: '#2C5877',
    tintHex: '#EBF1F5',
    borderHex: '#C5D5E0',
    barClass: 'bg-[#2C5877]',
  },
  document: {
    hex: '#2457A6',
    tintHex: '#EBF1F8',
    borderHex: '#C1D4EB',
    barClass: 'bg-[#2457A6]',
  },
  audio: {
    hex: '#9C6318',
    tintHex: '#FBF2E4',
    borderHex: '#E8CEA3',
    barClass: 'bg-[#9C6318]',
  },
  image: {
    hex: '#1F6A64',
    tintHex: '#E9F3F2',
    borderHex: '#BBDAD7',
    barClass: 'bg-[#1F6A64]',
  },
  video: {
    hex: '#B0482B',
    tintHex: '#FAEDE8',
    borderHex: '#E7C3B6',
    barClass: 'bg-[#B0482B]',
  },
};

/**
 * Strictly non-purple dot hex palette for dynamic project themes (zero violet/lavender/indigo).
 */
export const THEME_DOT_PALETTE_HEX = [
  '#2C5877', // harbour slate-blue
  '#1F6A64', // deep teal
  '#9C6318', // warm amber-ochre
  '#B0482B', // terracotta clay
  '#4B6935', // olive pine
  '#A63446', // deep rose-crimson
] as const;

function srgbChannelToLinear(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Converts a 6-digit `#RRGGBB` hex color to OKLCH (`L ∈ [0,1]`, `C ≥ 0`, `H ∈ [0,360)`).
 */
export function hexToOklch(hex: string): OklchColor {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid 6-digit hex color: ${hex}`);
  }
  const num = parseInt(clean, 16);
  const r = srgbChannelToLinear((num >> 16) & 0xff);
  const g = srgbChannelToLinear((num >> 8) & 0xff);
  const b = srgbChannelToLinear(num & 0xff);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
  const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

  const C = Math.hypot(a, bb);
  let H = (Math.atan2(bb, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return {
    L: Number(L.toFixed(4)),
    C: Number(C.toFixed(4)),
    H: Number(H.toFixed(2)),
  };
}

/**
 * Returns true if a chromatic hex color falls in the forbidden purple/violet/lavender
 * OKLCH hue range `[270°, 330°]` (with chroma `C >= 0.015`).
 */
export function isForbiddenPurpleOklch(hex: string): boolean {
  const { C, H } = hexToOklch(hex);
  return C >= 0.015 && H >= 270 && H <= 330;
}

/**
 * Collects every registered UI & semantic hex token for automated zero-purple verification.
 */
export function getAllDesignSystemHexTokens(): Array<{ name: string; hex: string }> {
  const out: Array<{ name: string; hex: string }> = [];
  for (const [k, v] of Object.entries(WORKBENCH_TOKENS)) {
    out.push({ name: `WORKBENCH_TOKENS.${k}`, hex: v });
  }
  for (const [k, style] of Object.entries(ENTITY_SEMANTIC_COLORS)) {
    out.push({ name: `ENTITY_SEMANTIC_COLORS.${k}.fill`, hex: style.fill });
    out.push({ name: `ENTITY_SEMANTIC_COLORS.${k}.strokeHex`, hex: style.strokeHex });
    out.push({ name: `ENTITY_SEMANTIC_COLORS.${k}.text`, hex: style.text });
  }
  for (const [k, style] of Object.entries(MODALITY_SEMANTIC_COLORS)) {
    out.push({ name: `MODALITY_SEMANTIC_COLORS.${k}.hex`, hex: style.hex });
    out.push({ name: `MODALITY_SEMANTIC_COLORS.${k}.tintHex`, hex: style.tintHex });
    out.push({ name: `MODALITY_SEMANTIC_COLORS.${k}.borderHex`, hex: style.borderHex });
  }
  THEME_DOT_PALETTE_HEX.forEach((hex, idx) => {
    out.push({ name: `THEME_DOT_PALETTE_HEX[${idx}]`, hex });
  });
  return out;
}
