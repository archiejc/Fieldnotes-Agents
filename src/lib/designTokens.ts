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
 * cool neutral #F4F5F7/#EFEFF2 weak surfaces, #111318 primary ink, restrained #1A4BE0 blue accent, zero purple).
 */
export const WORKBENCH_TOKENS = {
  bg: '#FFFFFF',
  railBg: '#FAFAFB',
  paper: '#FFFFFF',
  topNavBg: '#FFFFFF',
  surfaceMuted: '#F4F5F7',
  surfaceTile: '#F4F5F7',
  surfaceActive: '#EFEFF2',
  userBubble: '#EFEFF2',
  workingCardBg: '#FDFDFD',
  surface: '#F4F5F7',
  surfaceHover: '#EFEFF2',
  border: '#E8EAEE',
  borderSubtle: '#F0F2F5',
  ink: '#111318',
  inkDeep: '#111318',
  inkBody: '#232730',
  inkSecondary: '#5A606D',
  inkMuted: '#5A606D',
  inkFaint: '#8A919E',
  inkAncestor: '#5A606D',
  accent: '#1A4BE0',
  accentHover: '#153DB8',
  accentTint: '#EEF3FE',
  accentBorder: '#D8E5FD',
  accentInk: '#FFFFFF',
  disabledBg: '#F4F5F7',
  disabledBorder: '#E8EAEE',
  disabledInk: '#8A919E',
  cardBorder: '#E8EAEE',
  cardDivider: '#F0F2F5',
  matrixGridLine: '#E8EAEE',
  matrixCalm: '#5282D1',
  matrixCrest: '#1871FF',
  matrixCutout: '#EEF7FF',
  scrollbarThumb: '#CBD0DA',
  scrollbarThumbHover: '#9AA1AE',
  tension: '#C27803',
  tensionStroke: '#D97706',
  tensionTint: '#F4F5F7',
  success: '#16A34A',
  successTint: '#ECFDF3',
  danger: '#A63446',
  dangerHover: '#8E2A3A',
  dangerTint: '#FAECEE',
} as const;

/**
 * Post-cover Project Hub & Empty-State Welcome Page tokens (pure #FFFFFF editorial canvas,
 * zero-purple calibrated Royal Cobalt #1A4BE0, and elevated floating cards).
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
  cobaltPrimary: '#1A4BE0',
  cobaltHover: '#153DB8',
  cobaltTintBg: '#EEF3FE',
  cobaltTintBorder: '#D8E5FD',
  cobaltOnInk: '#FFFFFF',
  readyGreen: '#16A34A',
  inkPrimary: '#111318',
  inkBody: '#232730',
  inkMuted: '#5A606D',
  inkFaint: '#8A919E',
  dangerPrimary: '#A63446',
  dangerHover: '#8E2A3A',
  dangerTintBg: '#FDF2F4',
} as const;

/**
 * White-Gallery 6-Ink Contour Relief Cover tokens (#F8F9FB cool gallery paper,
 * #141922 sculpted wordmark matte ink, #F3F5F8 double-shot keycap legend, zero dock, zero purple).
 */
export const KINETIC_RELIEF_TOKENS = {
  paperBg: '#F8F9FB',
  flatWordInk: '#BBC3D0',
  flatSeparatorInk: '#CDD4DE',
  wordmarkTopInk: '#141922',
  keycapLegendInk: '#F3F5F8',
  focusRing: '#1A4BE0',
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
    top: '#244A9E',
    front: '#1A387C',
    side: '#142C63',
    text: '#FFFFFF',
    border: 'rgba(20,44,98,0.20)',
  },
  {
    id: 'royal',
    level: 2,
    top: '#5278C4',
    front: '#3D62AE',
    side: '#305091',
    text: '#FFFFFF',
    border: 'rgba(30,58,120,0.16)',
  },
  {
    id: 'ice',
    level: 3,
    top: '#A2BCE5',
    front: '#82A2D6',
    side: '#6B8DC4',
    text: '#0F172A',
    border: 'rgba(30,58,120,0.16)',
  },
  {
    id: 'cream',
    level: 4,
    top: '#F3EDE2',
    front: '#DDD3C2',
    side: '#C7BCA8',
    text: '#111827',
    border: 'rgba(15,23,42,0.17)',
  },
  {
    id: 'apricot',
    level: 5,
    top: '#EEA98E',
    front: '#D68B6E',
    side: '#BE7458',
    text: '#111827',
    border: 'rgba(120,53,35,0.18)',
  },
  {
    id: 'vermilion',
    level: 6,
    top: '#E05246',
    front: '#C23C31',
    side: '#A42E24',
    text: '#111827',
    border: 'rgba(120,25,20,0.20)',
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
 * while visually mapped to deep terracotta-rose (`#A63446`, OKLCH H ≈ 15.3°) outside 270°..330°.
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
    chip: 'bg-[#EEF3FE] text-[#1B3F9E] border-[#E8EAEE]',
    dot: 'bg-[#1A4BE0]',
    fill: '#EEF3FE',
    stroke: '#1A4BE0',
    strokeHex: '#1A4BE0',
    text: '#1B3F9E',
    badgeBg: '#EEF3FE',
  },
  amber: {
    label: '异常与风险',
    chip: 'bg-[#F4F5F7] text-[#9C6318] border-[#E8EAEE]',
    dot: 'bg-[#C27803]',
    fill: '#F4F5F7',
    stroke: '#C27803',
    strokeHex: '#C27803',
    text: '#9C6318',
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

export const MODALITY_SEMANTIC_COLORS: Record<SourceModality | 'curation', {
  hex: string;
  tintHex: string;
  borderHex: string;
  barClass: string;
}> = {
  curation: {
    hex: '#1A4BE0',
    tintHex: '#EEF3FE',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#1A4BE0]',
  },
  document: {
    hex: '#1A4BE0',
    tintHex: '#EEF3FE',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#1A4BE0]',
  },
  audio: {
    hex: '#C27803',
    tintHex: '#F4F5F7',
    borderHex: '#E8EAEE',
    barClass: 'bg-[#C27803]',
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

/**
 * Strictly non-purple dot hex palette for dynamic project themes (zero violet/lavender/indigo).
 */
export const THEME_DOT_PALETTE_HEX = [
  '#1A4BE0', // biro ink blue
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
  for (const [k, v] of Object.entries(PROJECT_HUB_TOKENS)) {
    out.push({ name: `PROJECT_HUB_TOKENS.${k}`, hex: v });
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
  for (const [k, v] of Object.entries(KINETIC_RELIEF_TOKENS)) {
    out.push({ name: `KINETIC_RELIEF_TOKENS.${k}`, hex: v });
  }
  for (const layer of SIX_INK_CONTOUR_LAYERS) {
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.top`, hex: layer.top });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.front`, hex: layer.front });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.side`, hex: layer.side });
    out.push({ name: `SIX_INK_CONTOUR_LAYERS.${layer.id}.text`, hex: layer.text });
  }
  return out;
}
