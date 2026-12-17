import type { EntityColorKey, SourceModality } from '../domain/data';

export interface OklchColor {
  L: number;
  C: number;
  H: number;
}

/**
 * Taste-Skill dealt visual system metadata for the FieldNotes Sheet & Biro academic workbench.
 * Dealt via `taste-skill` (`sheet-and-biro` + `Newsreader` / `Geist` / `JetBrains Mono`, `sharp` radius scale).
 */
export const TASTE_SKILL_DEAL = {
  paletteId: 'sheet-and-biro',
  typePairingId: 'newsreader-geist',
  displayFont: 'Newsreader',
  bodyFont: 'Geist',
  monoFont: 'JetBrains Mono',
  radiusScale: 'sharp',
  spacingScalePx: [4, 8, 12, 16, 24, 32, 48] as const,
} as const;

/**
 * Core Sheet & Biro workbench tokens (pure #FFFFFF center paper, #FAFAFB hairline rails,
 * cool neutral #F4F5F7/#EEF0F3 weak surfaces, #111318 primary ink, zero-purple #1258DC blue accent).
 */
export const WORKBENCH_TOKENS = {
  bg: '#FFFFFF',
  railBg: '#FAFAFB',
  paper: '#FFFFFF',
  topNavBg: '#FFFFFF',
  surfaceMuted: '#F4F5F7',
  surfaceTile: '#F4F5F7',
  surfaceActive: '#EEF0F3',
  userBubble: '#EEF0F3',
  workingCardBg: '#FDFDFD',
  surface: '#F4F5F7',
  surfaceHover: '#EEF0F3',
  border: '#E8EAEE',
  borderSubtle: '#F0F2F5',
  ink: '#111318',
  inkDeep: '#111318',
  inkBody: '#1F232A',
  inkSecondary: '#585C64',
  inkMuted: '#585C64',
  inkFaint: '#575B63',
  inkAncestor: '#585C64',
  accent: '#1258DC',
  accentHover: '#0F53C6',
  accentTint: '#EAF2FE',
  accentBorder: '#BFDBFE',
  accentInk: '#FFFFFF',
  disabledBg: '#F4F5F7',
  disabledBorder: '#E8EAEE',
  disabledInk: '#575B63',
  cardBorder: '#E8EAEE',
  cardDivider: '#F0F2F5',
  matrixGridLine: '#E8EAEE',
  matrixCalm: '#5282D1',
  matrixCrest: '#1871FF',
  matrixCutout: '#EEF7FF',
  scrollbarThumb: '#CBD0DA',
  scrollbarThumbHover: '#9AA1AE',
  tension: '#C27803',
  tensionText: '#9A5B02',
  tensionStroke: '#D97706',
  tensionTint: '#F4F5F7',
  success: '#16A34A',
  successText: '#15803D',
  successTint: '#ECFDF3',
  danger: '#A63446',
  dangerHover: '#8E2A3A',
  dangerText: '#A63446',
  dangerTint: '#FAECEE',
} as const;

/**
 * Dark-mode Sheet & Biro workbench tokens (obsidian #0F1115 ground, #15171B rails,
 * #1A1D22 surfaces, #F3F5F8 ink, calibrated pure blue #1072C3 / #60A5FA accent, zero purple).
 */
export const WORKBENCH_TOKENS_DARK = {
  bg: '#0F1115',
  railBg: '#15171B',
  paper: '#0F1115',
  topNavBg: '#0F1115',
  surfaceMuted: '#22252A',
  surfaceTile: '#1A1D22',
  surfaceActive: '#282C32',
  userBubble: '#22252A',
  workingCardBg: '#1A1D22',
  surface: '#1A1D22',
  surfaceHover: '#282C32',
  border: '#26292E',
  borderSubtle: '#1C2025',
  ink: '#F3F5F8',
  inkDeep: '#F3F5F8',
  inkBody: '#D8DCE3',
  inkSecondary: '#9CA0A6',
  inkMuted: '#9CA0A6',
  inkFaint: '#9CA0A6',
  inkAncestor: '#9CA0A6',
  accent: '#1072C3',
  accentHover: '#0C6CB4',
  accentText: '#60A5FA',
  accentTint: '#14233C',
  accentBorder: '#1C3E73',
  accentInk: '#FFFFFF',
  disabledBg: '#1C2025',
  disabledBorder: '#26292E',
  disabledInk: '#9CA0A6',
  cardBorder: '#26292E',
  cardDivider: '#1C2025',
  matrixGridLine: '#26292E',
  matrixCalm: '#3B6FD4',
  matrixCrest: '#1072C3',
  matrixCutout: '#14233C',
  scrollbarThumb: '#33373D',
  scrollbarThumbHover: '#484C54',
  tension: '#F59E0B',
  tensionText: '#FBBF24',
  tensionStroke: '#FBBF24',
  tensionTint: '#2A2112',
  success: '#22C55E',
  successText: '#4ADE80',
  successTint: '#11281B',
  danger: '#C44C28',
  dangerHover: '#BA4A26',
  dangerText: '#F08F42',
  dangerTint: '#26292E',
} as const;

/**
 * Post-cover Project Hub & Empty-State Welcome Page tokens (pure #FFFFFF editorial canvas,
 * zero-purple calibrated Royal Cobalt #1258DC, and elevated floating cards).
 */
export const PROJECT_HUB_TOKENS = {
  canvasBg: '#FFFFFF',
  studioGround: '#FAFAFB',
  surfaceWhite: '#FFFFFF',
  surfaceSubtle: '#F4F5F7',
  dividerHairline: '#F0F2F5',
  borderHairline: '#E8EAEE',
  borderHover: '#CFD6E2',
  inlineSeparator: '#D5DAE3',
  cobaltPrimary: '#1258DC',
  cobaltHover: '#0F53C6',
  cobaltTintBg: '#EAF2FE',
  cobaltTintBorder: '#BFDBFE',
  cobaltOnInk: '#FFFFFF',
  readyGreen: '#16A34A',
  inkPrimary: '#111318',
  inkBody: '#1F232A',
  inkMuted: '#585C64',
  inkFaint: '#575B63',
  dangerPrimary: '#A63446',
  dangerHover: '#8E2A3A',
  dangerText: '#A63446',
  dangerTintBg: '#FDF2F4',
} as const;

export const PROJECT_HUB_TOKENS_DARK = {
  canvasBg: '#0F1115',
  studioGround: '#15171B',
  surfaceWhite: '#1A1D22',
  surfaceSubtle: '#22252A',
  dividerHairline: '#1C2025',
  borderHairline: '#26292E',
  borderHover: '#33373D',
  inlineSeparator: '#33373D',
  cobaltPrimary: '#1072C3',
  cobaltHover: '#0C6CB4',
  cobaltTintBg: '#14233C',
  cobaltTintBorder: '#1C3E73',
  cobaltOnInk: '#FFFFFF',
  readyGreen: '#22C55E',
  inkPrimary: '#F3F5F8',
  inkBody: '#D8DCE3',
  inkMuted: '#9CA0A6',
  inkFaint: '#9CA0A6',
  dangerPrimary: '#C44C28',
  dangerHover: '#BA4A26',
  dangerText: '#F08F42',
  dangerTintBg: '#26292E',
} as const;

/**
 * White-Gallery 6-Ink Contour Relief Cover tokens (#F8F9FB cool gallery paper,
 * #14161A sculpted wordmark matte ink, #F3F5F8 double-shot keycap legend, zero dock, zero purple).
 */
export const KINETIC_RELIEF_TOKENS = {
  paperBg: '#F8F9FB',
  flatWordInk: '#BCC0C6',
  flatSeparatorInk: '#CED2D7',
  wordmarkTopInk: '#14161A',
  keycapLegendInk: '#F3F5F8',
  focusRing: '#1258DC',
} as const;

/**
 * Obsidian-Gallery 6-Ink Contour Relief Cover tokens for dark mode (#0F1115 obsidian ground,
 * #F4F5F6 brushed titanium wordmark top face, zero purple).
 */
export const KINETIC_RELIEF_TOKENS_DARK = {
  paperBg: '#0F1115',
  flatWordInk: '#3B3B3B',
  flatSeparatorInk: '#2C2C2C',
  wordmarkTopInk: '#F4F4F4',
  keycapLegendInk: '#F3F5F8',
  focusRing: '#1072C3',
} as const;

export interface ContourInkLayer {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  top: string;
  front: string;
  side: string;
  text: string;
  border: string;
}

/**
 * Calibrated Six-Ink contour elevation layers from bottom (level 1) to peak (level 6),
 * with strict zero-purple OKLCH compliance.
 */
export const SIX_INK_CONTOUR_LAYERS: readonly [
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
] = [
  {
    id: 'cobalt',
    level: 1,
    top: '#0E6FA8',
    front: '#0A598A',
    side: '#07446B',
    text: '#FFFFFF',
    border: 'rgba(14,52,82,0.20)',
  },
  {
    id: 'royal',
    level: 2,
    top: '#288CC4',
    front: '#1E73A6',
    side: '#155C88',
    text: '#FFFFFF',
    border: 'rgba(20,66,102,0.16)',
  },
  {
    id: 'ice',
    level: 3,
    top: '#7CC2DF',
    front: '#60A9CC',
    side: '#4990B6',
    text: '#141618',
    border: 'rgba(20,66,102,0.16)',
  },
  {
    id: 'cream',
    level: 4,
    top: '#F3EDE2',
    front: '#DDD3C2',
    side: '#C7BCA8',
    text: '#141618',
    border: 'rgba(20,22,24,0.17)',
  },
  {
    id: 'apricot',
    level: 5,
    top: '#EFC28A',
    front: '#D6A66E',
    side: '#BE8E58',
    text: '#141618',
    border: 'rgba(120,62,32,0.18)',
  },
  {
    id: 'vermilion',
    level: 6,
    top: '#DF7B38',
    front: '#C26326',
    side: '#A4501C',
    text: '#141618',
    border: 'rgba(118,48,20,0.20)',
  },
] as const;

export const SIX_INK_CONTOUR_LAYERS_DARK: readonly [
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
  ContourInkLayer,
] = [
  {
    id: 'cobalt',
    level: 1,
    top: '#1882C2',
    front: '#10659B',
    side: '#0B4B75',
    text: '#FFFFFF',
    border: 'rgba(255,255,255,0.20)',
  },
  {
    id: 'royal',
    level: 2,
    top: '#3E9ED4',
    front: '#2B82B8',
    side: '#1E6796',
    text: '#FFFFFF',
    border: 'rgba(255,255,255,0.22)',
  },
  {
    id: 'ice',
    level: 3,
    top: '#7EC0DE',
    front: '#589EC6',
    side: '#4082AA',
    text: '#0F1115',
    border: 'rgba(255,255,255,0.24)',
  },
  {
    id: 'cream',
    level: 4,
    top: '#E5DED2',
    front: '#C4BAA8',
    side: '#9B907E',
    text: '#141618',
    border: 'rgba(255,255,255,0.20)',
  },
  {
    id: 'apricot',
    level: 5,
    top: '#E8BA84',
    front: '#C99C66',
    side: '#A87D4B',
    text: '#141618',
    border: 'rgba(255,235,220,0.22)',
  },
  {
    id: 'vermilion',
    level: 6,
    top: '#E2813E',
    front: '#C4672A',
    side: '#9B4E1C',
    text: '#141618',
    border: 'rgba(255,220,215,0.24)',
  },
] as const;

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
 * Semantic entity palette with strict zero-purple guarantee (OKLCH hue never in 270°..330°)
 * and zero warm beige/yellow HTML box fills.
 * Note: Schema enum key `'plum'` is preserved for zero backend/JSON data contract breakage,
 * while visually mapped to deep terracotta-rose (`#A63446`) in light mode and neutral slate (`#9CA0A6`/`#26292E`) in dark mode.
 */
export const ENTITY_SEMANTIC_COLORS: Record<EntityColorKey, EntitySemanticStyle> = {
  teal: {
    label: '设备与设施',
    chip: 'bg-[#F4F5F7] text-[#154A45] border-[#E8EAEE]',
    dot: 'bg-[#1F6A64]',
    fill: '#E9F3F2',
    stroke: '#1F6A64',
    strokeHex: '#1F6A64',
    text: '#154A45',
    badgeBg: '#F4F5F7',
  },
  lapis: {
    label: '人物与群体',
    chip: 'bg-[#EAF2FE] text-[#1258DC] border-[#E8EAEE]',
    dot: 'bg-[#1258DC]',
    fill: '#EAF2FE',
    stroke: '#1258DC',
    strokeHex: '#1258DC',
    text: '#1258DC',
    badgeBg: '#EAF2FE',
  },
  amber: {
    label: '异常与风险',
    chip: 'bg-[#F4F5F7] text-[#9A5B02] border-[#E8EAEE]',
    dot: 'bg-[#C27803]',
    fill: '#F4F5F7',
    stroke: '#C27803',
    strokeHex: '#C27803',
    text: '#9A5B02',
    badgeBg: '#F4F5F7',
  },
  crimson: {
    label: '冲突与张力',
    chip: 'bg-[#F4F5F7] text-[#7D2E18] border-[#E8EAEE]',
    dot: 'bg-[#B0482B]',
    fill: '#FAEDE8',
    stroke: '#B0482B',
    strokeHex: '#B0482B',
    text: '#7D2E18',
    badgeBg: '#F4F5F7',
  },
  forest: {
    label: '空间与路段',
    chip: 'bg-[#F4F5F7] text-[#314A20] border-[#E8EAEE]',
    dot: 'bg-[#4B6935]',
    fill: '#ECF3E7',
    stroke: '#4B6935',
    strokeHex: '#4B6935',
    text: '#314A20',
    badgeBg: '#F4F5F7',
  },
  plum: {
    label: '制度与台账',
    chip: 'bg-[#F4F5F7] text-[#73212E] border-[#E8EAEE]',
    dot: 'bg-[#A63446]',
    fill: '#F9ECEF',
    stroke: '#A63446',
    strokeHex: '#A63446',
    text: '#73212E',
    badgeBg: '#F4F5F7',
  },
};

export const ENTITY_SEMANTIC_COLORS_DARK: Record<EntityColorKey, EntitySemanticStyle> = {
  teal: {
    label: '设备与设施',
    chip: 'bg-[#132D2B] text-[#99F6E4] border-[#26292E]',
    dot: 'bg-[#2DD4BF]',
    fill: '#132D2B',
    stroke: '#2DD4BF',
    strokeHex: '#2DD4BF',
    text: '#99F6E4',
    badgeBg: '#132D2B',
  },
  lapis: {
    label: '人物与群体',
    chip: 'bg-[#14233C] text-[#93C5FD] border-[#1C3E73]',
    dot: 'bg-[#60A5FA]',
    fill: '#14233C',
    stroke: '#60A5FA',
    strokeHex: '#60A5FA',
    text: '#93C5FD',
    badgeBg: '#14233C',
  },
  amber: {
    label: '异常与风险',
    chip: 'bg-[#2C2314] text-[#FCD34D] border-[#26292E]',
    dot: 'bg-[#F59E0B]',
    fill: '#2C2314',
    stroke: '#F59E0B',
    strokeHex: '#F59E0B',
    text: '#FCD34D',
    badgeBg: '#2C2314',
  },
  crimson: {
    label: '冲突与张力',
    chip: 'bg-[#26292E] text-[#FDE68A] border-[#33373D]',
    dot: 'bg-[#F08F42]',
    fill: '#26292E',
    stroke: '#F08F42',
    strokeHex: '#F08F42',
    text: '#FDE68A',
    badgeBg: '#26292E',
  },
  forest: {
    label: '空间与路段',
    chip: 'bg-[#1E2B16] text-[#BEF264] border-[#26292E]',
    dot: 'bg-[#84CC16]',
    fill: '#1E2B16',
    stroke: '#84CC16',
    strokeHex: '#84CC16',
    text: '#BEF264',
    badgeBg: '#1E2B16',
  },
  plum: {
    label: '制度与台账',
    chip: 'bg-[#26292E] text-[#CBD5E1] border-[#33373D]',
    dot: 'bg-[#9CA0A6]',
    fill: '#26292E',
    stroke: '#9CA0A6',
    strokeHex: '#9CA0A6',
    text: '#CBD5E1',
    badgeBg: '#26292E',
  },
};

export const MODALITY_SEMANTIC_COLORS: Record<SourceModality | 'curation', {
  hex: string;
  tintHex: string;
  borderHex: string;
  barClass: string;
}> = {
  curation: {
    hex: '#1258DC',
    tintHex: '#EAF2FE',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#1258DC]',
  },
  document: {
    hex: '#1258DC',
    tintHex: '#EAF2FE',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#1258DC]',
  },
  audio: {
    hex: '#9A5B02',
    tintHex: '#F4F5F7',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#9A5B02]',
  },
  image: {
    hex: '#1F6A64',
    tintHex: '#E9F3F2',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#1F6A64]',
  },
  video: {
    hex: '#B0482B',
    tintHex: '#FAEDE8',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#B0482B]',
  },
};

export const MODALITY_SEMANTIC_COLORS_DARK: Record<SourceModality | 'curation', {
  hex: string;
  tintHex: string;
  borderHex: string;
  barClass: string;
}> = {
  curation: {
    hex: '#60A5FA',
    tintHex: '#14233C',
    borderHex: '#1C3E73',
    barClass: 'bg-[#1072C3]',
  },
  document: {
    hex: '#60A5FA',
    tintHex: '#14233C',
    borderHex: '#1C3E73',
    barClass: 'bg-[#1072C3]',
  },
  audio: {
    hex: '#F59E0B',
    tintHex: '#2C2314',
    borderHex: '#3D3019',
    barClass: 'bg-[#F59E0B]',
  },
  image: {
    hex: '#2DD4BF',
    tintHex: '#132D2B',
    borderHex: '#1F4743',
    barClass: 'bg-[#2DD4BF]',
  },
  video: {
    hex: '#F08F42',
    tintHex: '#26292E',
    borderHex: '#33373D',
    barClass: 'bg-[#F08F42]',
  },
};

/**
 * Strictly non-purple dot hex palette for dynamic project themes (zero violet/lavender/indigo).
 */
export const THEME_DOT_PALETTE_HEX = [
  '#1258DC', // biro ink blue
  '#1F6A64', // deep teal
  '#C27803', // warm amber-ochre stroke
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
  for (const [k, v] of Object.entries(WORKBENCH_TOKENS_DARK)) {
    out.push({ name: `WORKBENCH_TOKENS_DARK.${k}`, hex: v });
  }
  for (const [k, v] of Object.entries(PROJECT_HUB_TOKENS)) {
    out.push({ name: `PROJECT_HUB_TOKENS.${k}`, hex: v });
  }
  for (const [k, v] of Object.entries(PROJECT_HUB_TOKENS_DARK)) {
    out.push({ name: `PROJECT_HUB_TOKENS_DARK.${k}`, hex: v });
  }
  for (const [k, style] of Object.entries(ENTITY_SEMANTIC_COLORS)) {
    out.push({ name: `ENTITY_SEMANTIC_COLORS.${k}.fill`, hex: style.fill });
    out.push({ name: `ENTITY_SEMANTIC_COLORS.${k}.strokeHex`, hex: style.strokeHex });
    out.push({ name: `ENTITY_SEMANTIC_COLORS.${k}.text`, hex: style.text });
  }
  for (const [k, style] of Object.entries(ENTITY_SEMANTIC_COLORS_DARK)) {
    out.push({ name: `ENTITY_SEMANTIC_COLORS_DARK.${k}.fill`, hex: style.fill });
    out.push({ name: `ENTITY_SEMANTIC_COLORS_DARK.${k}.strokeHex`, hex: style.strokeHex });
    out.push({ name: `ENTITY_SEMANTIC_COLORS_DARK.${k}.text`, hex: style.text });
  }
  for (const [k, style] of Object.entries(MODALITY_SEMANTIC_COLORS)) {
    out.push({ name: `MODALITY_SEMANTIC_COLORS.${k}.hex`, hex: style.hex });
    out.push({ name: `MODALITY_SEMANTIC_COLORS.${k}.tintHex`, hex: style.tintHex });
    out.push({ name: `MODALITY_SEMANTIC_COLORS.${k}.borderHex`, hex: style.borderHex });
  }
  for (const [k, style] of Object.entries(MODALITY_SEMANTIC_COLORS_DARK)) {
    out.push({ name: `MODALITY_SEMANTIC_COLORS_DARK.${k}.hex`, hex: style.hex });
    out.push({ name: `MODALITY_SEMANTIC_COLORS_DARK.${k}.tintHex`, hex: style.tintHex });
    out.push({ name: `MODALITY_SEMANTIC_COLORS_DARK.${k}.borderHex`, hex: style.borderHex });
  }
  THEME_DOT_PALETTE_HEX.forEach((hex, idx) => {
    out.push({ name: `THEME_DOT_PALETTE_HEX[${idx}]`, hex });
  });
  for (const [k, v] of Object.entries(KINETIC_RELIEF_TOKENS)) {
    out.push({ name: `KINETIC_RELIEF_TOKENS.${k}`, hex: v });
  }
  for (const [k, v] of Object.entries(KINETIC_RELIEF_TOKENS_DARK)) {
    out.push({ name: `KINETIC_RELIEF_TOKENS_DARK.${k}`, hex: v });
  }
  for (const layer of SIX_INK_CONTOUR_LAYERS) {
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.top`, hex: layer.top });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.front`, hex: layer.front });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.side`, hex: layer.side });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.text`, hex: layer.text });
  }
  for (const layer of SIX_INK_CONTOUR_LAYERS_DARK) {
    out.push({ name: `SIX_INK_CONTOUR_LAYERS_DARK.${layer.id}.top`, hex: layer.top });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS_DARK.${layer.id}.front`, hex: layer.front });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS_DARK.${layer.id}.side`, hex: layer.side });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS_DARK.${layer.id}.text`, hex: layer.text });
  }
  return out;
}
