import type { EntityColorKey, SourceModality } from '../domain/data';

export interface OklchColor {
  L: number;
  C: number;
  H: number;
}

export const TASTE_SKILL_DEAL = {
  paletteId: 'sheet-and-biro',
  typePairingId: 'newsreader-geist',
  displayFont: 'Newsreader',
  bodyFont: 'Geist',
  monoFont: 'JetBrains Mono',
  radiusScale: 'sharp',
  spacingScalePx: [4, 8, 12, 16, 24, 32, 48] as const,
} as const;

export const WORKBENCH_TOKENS = {
  bg: '#FFFFFF', railBg: '#FAFAFB', paper: '#FFFFFF', topNavBg: '#FFFFFF',
  surfaceMuted: '#F4F5F7', surfaceTile: '#F4F5F7', surfaceActive: '#EEF0F3', userBubble: '#EEF0F3',
  workingCardBg: '#FDFDFD', surface: '#F4F5F7', surfaceHover: '#EEF0F3',
  border: '#E8EAEE', borderSubtle: '#F0F2F5',
  ink: '#111318', inkDeep: '#111318', inkBody: '#1F232A',
  inkSecondary: '#585C64', inkMuted: '#585C64', inkFaint: '#575B63', inkAncestor: '#585C64',
  accent: '#1258DC', accentHover: '#0F53C6', accentTint: '#EAF2FE', accentBorder: '#BFDBFE', accentInk: '#FFFFFF',
  disabledBg: '#F4F5F7', disabledBorder: '#E8EAEE', disabledInk: '#575B63',
  cardBorder: '#E8EAEE', cardDivider: '#F0F2F5',
  matrixGridLine: '#E8EAEE', matrixCalm: '#5282D1', matrixCrest: '#1871FF', matrixCutout: '#EEF7FF',
  scrollbarThumb: '#CBD0DA', scrollbarThumbHover: '#9AA1AE',
  tension: '#C27803', tensionText: '#9A5B02', tensionStroke: '#D97706', tensionTint: '#F4F5F7',
  success: '#16A34A', successText: '#15803D', successTint: '#ECFDF3',
  danger: '#A63446', dangerHover: '#8E2A3A', dangerText: '#A63446', dangerTint: '#FAECEE',
} as const;

export const WORKBENCH_TOKENS_DARK = {
  bg: '#0F1115', railBg: '#15171B', paper: '#0F1115', topNavBg: '#0F1115',
  surfaceMuted: '#22252A', surfaceTile: '#1A1D22', surfaceActive: '#282C32', userBubble: '#22252A',
  workingCardBg: '#1A1D22', surface: '#1A1D22', surfaceHover: '#282C32',
  border: '#26292E', borderSubtle: '#1C2025',
  ink: '#F3F5F8', inkDeep: '#F3F5F8', inkBody: '#D8DCE3',
  inkSecondary: '#9CA0A6', inkMuted: '#9CA0A6', inkFaint: '#9CA0A6', inkAncestor: '#9CA0A6',
  accent: '#1072C3', accentHover: '#0C6CB4', accentText: '#60A5FA', accentTint: '#14233C',
  accentBorder: '#1C3E73', accentInk: '#FFFFFF',
  disabledBg: '#1C2025', disabledBorder: '#26292E', disabledInk: '#9CA0A6',
  cardBorder: '#26292E', cardDivider: '#1C2025',
  matrixGridLine: '#26292E', matrixCalm: '#3B6FD4', matrixCrest: '#1072C3', matrixCutout: '#14233C',
  scrollbarThumb: '#33373D', scrollbarThumbHover: '#484C54',
  tension: '#F59E0B', tensionText: '#FBBF24', tensionStroke: '#FBBF24', tensionTint: '#2A2112',
  success: '#22C55E', successText: '#4ADE80', successTint: '#11281B',
  danger: '#C44C28', dangerHover: '#BA4A26', dangerText: '#F08F42', dangerTint: '#26292E',
} as const;

export const PROJECT_HUB_TOKENS = {
  canvasBg: '#FFFFFF', studioGround: '#FAFAFB', surfaceWhite: '#FFFFFF', surfaceSubtle: '#F4F5F7',
  dividerHairline: '#F0F2F5', borderHairline: '#E8EAEE', borderHover: '#CFD6E2', inlineSeparator: '#D5DAE3',
  cobaltPrimary: '#1258DC', cobaltHover: '#0F53C6', cobaltTintBg: '#EAF2FE', cobaltTintBorder: '#BFDBFE',
  cobaltOnInk: '#FFFFFF', readyGreen: '#16A34A',
  inkPrimary: '#111318', inkBody: '#1F232A', inkMuted: '#585C64', inkFaint: '#575B63',
  dangerPrimary: '#A63446', dangerHover: '#8E2A3A', dangerText: '#A63446', dangerTintBg: '#FDF2F4',
} as const;

export const PROJECT_HUB_TOKENS_DARK = {
  canvasBg: '#0F1115', studioGround: '#15171B', surfaceWhite: '#1A1D22', surfaceSubtle: '#22252A',
  dividerHairline: '#1C2025', borderHairline: '#26292E', borderHover: '#33373D', inlineSeparator: '#33373D',
  cobaltPrimary: '#1072C3', cobaltHover: '#0C6CB4', cobaltTintBg: '#14233C', cobaltTintBorder: '#1C3E73',
  cobaltOnInk: '#FFFFFF', readyGreen: '#22C55E',
  inkPrimary: '#F3F5F8', inkBody: '#D8DCE3', inkMuted: '#9CA0A6', inkFaint: '#9CA0A6',
  dangerPrimary: '#C44C28', dangerHover: '#BA4A26', dangerText: '#F08F42', dangerTintBg: '#26292E',
} as const;

export const KINETIC_RELIEF_TOKENS = {
  paperBg: '#F8F9FB', flatWordInk: '#BCC0C6', flatSeparatorInk: '#CED2D7',
  wordmarkTopInk: '#14161A', keycapLegendInk: '#F3F5F8', focusRing: '#1258DC',
} as const;

export const KINETIC_RELIEF_TOKENS_DARK = {
  paperBg: '#0F1115', flatWordInk: '#3B3B3B', flatSeparatorInk: '#2C2C2C',
  wordmarkTopInk: '#F4F4F4', keycapLegendInk: '#F3F5F8', focusRing: '#1072C3',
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

type SixContourLayers = readonly [
  ContourInkLayer, ContourInkLayer, ContourInkLayer,
  ContourInkLayer, ContourInkLayer, ContourInkLayer,
];

export const SIX_INK_CONTOUR_LAYERS: SixContourLayers = [
  { id: 'cobalt', level: 1, top: '#0E6FA8', front: '#0A598A', side: '#07446B', text: '#FFFFFF', border: 'rgba(14,52,82,0.20)' },
  { id: 'royal', level: 2, top: '#288CC4', front: '#1E73A6', side: '#155C88', text: '#FFFFFF', border: 'rgba(20,66,102,0.16)' },
  { id: 'ice', level: 3, top: '#7CC2DF', front: '#60A9CC', side: '#4990B6', text: '#141618', border: 'rgba(20,66,102,0.16)' },
  { id: 'cream', level: 4, top: '#F3EDE2', front: '#DDD3C2', side: '#C7BCA8', text: '#141618', border: 'rgba(20,22,24,0.17)' },
  { id: 'apricot', level: 5, top: '#EFC28A', front: '#D6A66E', side: '#BE8E58', text: '#141618', border: 'rgba(120,62,32,0.18)' },
  { id: 'vermilion', level: 6, top: '#DF7B38', front: '#C26326', side: '#A4501C', text: '#141618', border: 'rgba(118,48,20,0.20)' },
] as const;

export const SIX_INK_CONTOUR_LAYERS_DARK: SixContourLayers = [
  { id: 'cobalt', level: 1, top: '#1882C2', front: '#10659B', side: '#0B4B75', text: '#FFFFFF', border: 'rgba(255,255,255,0.20)' },
  { id: 'royal', level: 2, top: '#3E9ED4', front: '#2B82B8', side: '#1E6796', text: '#FFFFFF', border: 'rgba(255,255,255,0.22)' },
  { id: 'ice', level: 3, top: '#7EC0DE', front: '#589EC6', side: '#4082AA', text: '#0F1115', border: 'rgba(255,255,255,0.24)' },
  { id: 'cream', level: 4, top: '#E5DED2', front: '#C4BAA8', side: '#9B907E', text: '#141618', border: 'rgba(255,255,255,0.20)' },
  { id: 'apricot', level: 5, top: '#E8BA84', front: '#C99C66', side: '#A87D4B', text: '#141618', border: 'rgba(255,235,220,0.22)' },
  { id: 'vermilion', level: 6, top: '#E2813E', front: '#C4672A', side: '#9B4E1C', text: '#141618', border: 'rgba(255,220,215,0.24)' },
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

const mkEntity = (
  label: string, chip: string, dot: string, fill: string, strokeHex: string, text: string, badgeBg: string,
): EntitySemanticStyle => ({ label, chip, dot, fill, stroke: strokeHex, strokeHex, text, badgeBg });

// Schema enum key 'plum' is preserved for data compatibility; mapped to terracotta-rose (light) / neutral slate (dark).
export const ENTITY_SEMANTIC_COLORS: Record<EntityColorKey, EntitySemanticStyle> = {
  teal: mkEntity('设备与设施', 'bg-[#F4F5F7] text-[#154A45] border-[#E8EAEE]', 'bg-[#1F6A64]', '#E9F3F2', '#1F6A64', '#154A45', '#F4F5F7'),
  lapis: mkEntity('人物与群体', 'bg-[#EAF2FE] text-[#1258DC] border-[#E8EAEE]', 'bg-[#1258DC]', '#EAF2FE', '#1258DC', '#1258DC', '#EAF2FE'),
  amber: mkEntity('异常与风险', 'bg-[#F4F5F7] text-[#9A5B02] border-[#E8EAEE]', 'bg-[#C27803]', '#F4F5F7', '#C27803', '#9A5B02', '#F4F5F7'),
  crimson: mkEntity('冲突与张力', 'bg-[#F4F5F7] text-[#7D2E18] border-[#E8EAEE]', 'bg-[#B0482B]', '#FAEDE8', '#B0482B', '#7D2E18', '#F4F5F7'),
  forest: mkEntity('空间与路段', 'bg-[#F4F5F7] text-[#314A20] border-[#E8EAEE]', 'bg-[#4B6935]', '#ECF3E7', '#4B6935', '#314A20', '#F4F5F7'),
  plum: mkEntity('制度与台账', 'bg-[#F4F5F7] text-[#73212E] border-[#E8EAEE]', 'bg-[#A63446]', '#F9ECEF', '#A63446', '#73212E', '#F4F5F7'),
};

export const ENTITY_SEMANTIC_COLORS_DARK: Record<EntityColorKey, EntitySemanticStyle> = {
  teal: mkEntity('设备与设施', 'bg-[#132D2B] text-[#99F6E4] border-[#26292E]', 'bg-[#2DD4BF]', '#132D2B', '#2DD4BF', '#99F6E4', '#132D2B'),
  lapis: mkEntity('人物与群体', 'bg-[#14233C] text-[#93C5FD] border-[#1C3E73]', 'bg-[#60A5FA]', '#14233C', '#60A5FA', '#93C5FD', '#14233C'),
  amber: mkEntity('异常与风险', 'bg-[#2C2314] text-[#FCD34D] border-[#26292E]', 'bg-[#F59E0B]', '#2C2314', '#F59E0B', '#FCD34D', '#2C2314'),
  crimson: mkEntity('冲突与张力', 'bg-[#26292E] text-[#FDE68A] border-[#33373D]', 'bg-[#F08F42]', '#26292E', '#F08F42', '#FDE68A', '#26292E'),
  forest: mkEntity('空间与路段', 'bg-[#1E2B16] text-[#BEF264] border-[#26292E]', 'bg-[#84CC16]', '#1E2B16', '#84CC16', '#BEF264', '#1E2B16'),
  plum: mkEntity('制度与台账', 'bg-[#26292E] text-[#CBD5E1] border-[#33373D]', 'bg-[#9CA0A6]', '#26292E', '#9CA0A6', '#CBD5E1', '#26292E'),
};

type ModalityColor = { hex: string; tintHex: string; borderHex: string; barClass: string };

export const MODALITY_SEMANTIC_COLORS: Record<SourceModality | 'curation', ModalityColor> = {
  curation: { hex: '#1258DC', tintHex: '#EAF2FE', borderHex: '#E8EAEE', barClass: 'bg-[#1258DC]' },
  document: { hex: '#1258DC', tintHex: '#EAF2FE', borderHex: '#E8EAEE', barClass: 'bg-[#1258DC]' },
  audio: { hex: '#9A5B02', tintHex: '#F4F5F7', borderHex: '#E8EAEE', barClass: 'bg-[#9A5B02]' },
  image: { hex: '#1F6A64', tintHex: '#E9F3F2', borderHex: '#E8EAEE', barClass: 'bg-[#1F6A64]' },
  video: { hex: '#B0482B', tintHex: '#FAEDE8', borderHex: '#E8EAEE', barClass: 'bg-[#B0482B]' },
};

export const MODALITY_SEMANTIC_COLORS_DARK: Record<SourceModality | 'curation', ModalityColor> = {
  curation: { hex: '#60A5FA', tintHex: '#14233C', borderHex: '#1C3E73', barClass: 'bg-[#1072C3]' },
  document: { hex: '#60A5FA', tintHex: '#14233C', borderHex: '#1C3E73', barClass: 'bg-[#1072C3]' },
  audio: { hex: '#F59E0B', tintHex: '#2C2314', borderHex: '#3D3019', barClass: 'bg-[#F59E0B]' },
  image: { hex: '#2DD4BF', tintHex: '#132D2B', borderHex: '#1F4743', barClass: 'bg-[#2DD4BF]' },
  video: { hex: '#F08F42', tintHex: '#26292E', borderHex: '#33373D', barClass: 'bg-[#F08F42]' },
};

export const THEME_DOT_PALETTE_HEX = ['#1258DC', '#1F6A64', '#C27803', '#B0482B', '#4B6935', '#A63446'] as const;

const srgbChannelToLinear = (channel255: number): number => {
  const c = channel255 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

export function hexToOklch(hex: string): OklchColor {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) throw new Error(`Invalid 6-digit hex color: ${hex}`);
  const num = parseInt(clean, 16);
  const r = srgbChannelToLinear((num >> 16) & 0xff);
  const g = srgbChannelToLinear((num >> 8) & 0xff);
  const b = srgbChannelToLinear(num & 0xff);

  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
  const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

  const C = Math.hypot(a, bb);
  let H = (Math.atan2(bb, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L: Number(L.toFixed(4)), C: Number(C.toFixed(4)), H: Number(H.toFixed(2)) };
}

export function isForbiddenPurpleOklch(hex: string): boolean {
  const { C, H } = hexToOklch(hex);
  return C >= 0.015 && H >= 270 && H <= 330;
}

export function getAllDesignSystemHexTokens(): Array<{ name: string; hex: string }> {
  const out: Array<{ name: string; hex: string }> = [];
  const pushFlat = (prefix: string, obj: Record<string, string>) => {
    for (const [k, v] of Object.entries(obj)) out.push({ name: `${prefix}.${k}`, hex: v });
  };
  const pushFields = <T extends object>(prefix: string, map: Record<string, T>, fields: ReadonlyArray<keyof T>) => {
    for (const [k, item] of Object.entries(map)) {
      for (const f of fields) out.push({ name: `${prefix}.${k}.${String(f)}`, hex: String(item[f]) });
    }
  };
  const pushLayers = (prefix: string, layers: SixContourLayers) => {
    for (const layer of layers) {
      for (const f of ['top', 'front', 'side', 'text'] as const) {
        out.push({ name: `${prefix}.${layer.id}.${f}`, hex: layer[f] });
      }
    }
  };

  pushFlat('WORKBENCH_TOKENS', WORKBENCH_TOKENS);
  pushFlat('WORKBENCH_TOKENS_DARK', WORKBENCH_TOKENS_DARK);
  pushFlat('PROJECT_HUB_TOKENS', PROJECT_HUB_TOKENS);
  pushFlat('PROJECT_HUB_TOKENS_DARK', PROJECT_HUB_TOKENS_DARK);
  pushFields('ENTITY_SEMANTIC_COLORS', ENTITY_SEMANTIC_COLORS, ['fill', 'strokeHex', 'text']);
  pushFields('ENTITY_SEMANTIC_COLORS_DARK', ENTITY_SEMANTIC_COLORS_DARK, ['fill', 'strokeHex', 'text']);
  pushFields('MODALITY_SEMANTIC_COLORS', MODALITY_SEMANTIC_COLORS, ['hex', 'tintHex', 'borderHex']);
  pushFields('MODALITY_SEMANTIC_COLORS_DARK', MODALITY_SEMANTIC_COLORS_DARK, ['hex', 'tintHex', 'borderHex']);
  THEME_DOT_PALETTE_HEX.forEach((hex, idx) => out.push({ name: `THEME_DOT_PALETTE_HEX[${idx}]`, hex }));
  pushFlat('KINETIC_RELIEF_TOKENS', KINETIC_RELIEF_TOKENS);
  pushFlat('KINETIC_RELIEF_TOKENS_DARK', KINETIC_RELIEF_TOKENS_DARK);
  pushLayers('SIX_INK_CONTOUR_LAYERS', SIX_INK_CONTOUR_LAYERS);
  pushLayers('SIX_INK_CONTOUR_LAYERS_DARK', SIX_INK_CONTOUR_LAYERS_DARK);
  return out;
}
