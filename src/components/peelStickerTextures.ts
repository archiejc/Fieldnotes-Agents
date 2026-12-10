import type { AppLocale } from '../domain/i18n';
import {
  STICKER_BASE_HEIGHT,
  STICKER_BASE_WIDTH,
  STICKER_BORDER_WIDTH,
  STICKER_INNER_RADIUS,
  STICKER_OUTER_RADIUS,
  getPeelCoverCopy,
} from '../domain/peelStickerState';
import { PEEL_COVER_TOKENS } from '../lib/designTokens';

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

/**
 * Awaits local @fontsource fonts (Geist, Newsreader, JetBrains Mono) with a safe timeout
 * before rasterizing offscreen Canvas textures for WebGL 2.
 */
export async function waitForStickerFontsReady(
  doc?: Document,
  timeoutMs = 1800,
): Promise<void> {
  const targetDoc =
    doc ?? (typeof document !== 'undefined' ? document : undefined);
  const readyPromise = targetDoc?.fonts?.ready;
  if (!readyPromise) return;
  await Promise.race([
    readyPromise.then(() => undefined).catch(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    }),
  ]);
}

/**
 * Rasterizes the FieldNotes die-cut sticker front face onto a HiDPI offscreen Canvas.
 * Full canvas background is solid #FFFFFF so SDF anti-aliasing never samples dark transparent fringes.
 */
export function drawStickerFrontCanvas(
  canvas: HTMLCanvasElement,
  locale: AppLocale,
  texScale = 2.5,
): void {
  const widthPx = Math.round(STICKER_BASE_WIDTH * texScale);
  const heightPx = Math.round(STICKER_BASE_HEIGHT * texScale);
  canvas.width = widthPx;
  canvas.height = heightPx;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const copy = getPeelCoverCopy(locale);

  ctx.save();
  ctx.scale(texScale, texScale);
  ctx.clearRect(0, 0, STICKER_BASE_WIDTH, STICKER_BASE_HEIGHT);

  // Full solid white die-cut substrate (SDF shader supplies rounded outer silhouette)
  ctx.fillStyle = PEEL_COVER_TOKENS.stickerDieCutBg;
  ctx.fillRect(0, 0, STICKER_BASE_WIDTH, STICKER_BASE_HEIGHT);

  // Crisp cool-gray outer contour hairline along die-cut rim
  traceRoundedRect(
    ctx,
    0.75,
    0.75,
    STICKER_BASE_WIDTH - 1.5,
    STICKER_BASE_HEIGHT - 1.5,
    STICKER_OUTER_RADIUS - 0.75,
  );
  ctx.strokeStyle = PEEL_COVER_TOKENS.stickerDieCutStroke;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Inner matte ink-black badge surface
  const badgeX = STICKER_BORDER_WIDTH;
  const badgeY = STICKER_BORDER_WIDTH;
  const badgeW = STICKER_BASE_WIDTH - STICKER_BORDER_WIDTH * 2;
  const badgeH = STICKER_BASE_HEIGHT - STICKER_BORDER_WIDTH * 2;
  traceRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, STICKER_INNER_RADIUS);
  ctx.fillStyle = PEEL_COVER_TOKENS.stickerBadgeBg;
  ctx.fill();

  // Subtle inset architectural border inside ink-black badge
  traceRoundedRect(
    ctx,
    badgeX + 1.5,
    badgeY + 1.5,
    badgeW - 3,
    badgeH - 3,
    STICKER_INNER_RADIUS - 1.5,
  );
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Top micro-index row (JetBrains Mono 11px)
  ctx.font =
    '500 11px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = PEEL_COVER_TOKENS.stickerAccentDot;
  ctx.beginPath();
  ctx.arc(51, 46.5, 3.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
  ctx.fillText(copy.badgeTopLeft, 62, 50);

  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.54)';
  ctx.fillText(copy.badgeTopRight, 612, 50);

  // Centered primary wordmark: Field (Geist 600) + Notes (Newsreader 500) + Cobalt dot .
  const fieldFont =
    '600 76px "Geist", -apple-system, BlinkMacSystemFont, sans-serif';
  const notesFont = '500 80px "Newsreader", Georgia, serif';

  ctx.font = fieldFont;
  const fieldW = ctx.measureText('Field').width;
  ctx.font = notesFont;
  const notesW = ctx.measureText('Notes').width;

  const dotRadius = 6.5;
  const dotGap = 7;
  const totalW = fieldW + notesW + dotGap + dotRadius * 2;
  const startX = STICKER_BASE_WIDTH * 0.5 - totalW * 0.5;
  const baselineY = 152;

  ctx.textAlign = 'left';
  ctx.fillStyle = PEEL_COVER_TOKENS.stickerWordmarkInk;
  ctx.font = fieldFont;
  ctx.fillText('Field', startX, baselineY);

  ctx.font = notesFont;
  ctx.fillText('Notes', startX + fieldW, baselineY);

  ctx.fillStyle = PEEL_COVER_TOKENS.stickerAccentDot;
  ctx.beginPath();
  ctx.arc(
    startX + fieldW + notesW + dotGap + dotRadius,
    baselineY - dotRadius,
    dotRadius,
    0,
    Math.PI * 2,
  );
  ctx.fill();

  // Bottom hairline + localized subtitle
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(48, 196);
  ctx.lineTo(612, 196);
  ctx.stroke();

  ctx.font =
    '400 12.5px "Geist", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.fillText(copy.badgeSubtitle, STICKER_BASE_WIDTH * 0.5, 221);

  ctx.restore();
}

/**
 * Rasterizes the matte cool-gray sticker backing paper with horizontal pre-reflection
 * so 3D fold reflection over any drag angle keeps diagonal "FieldNotes" watermarks upright.
 */
export function drawStickerBackCanvas(
  canvas: HTMLCanvasElement,
  texScale = 2.5,
): void {
  const widthPx = Math.round(STICKER_BASE_WIDTH * texScale);
  const heightPx = Math.round(STICKER_BASE_HEIGHT * texScale);
  canvas.width = widthPx;
  canvas.height = heightPx;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.scale(texScale, texScale);
  ctx.clearRect(0, 0, STICKER_BASE_WIDTH, STICKER_BASE_HEIGHT);

  // Horizontal pre-reflection so 3D fold reflection produces det = +1 upright text
  ctx.translate(STICKER_BASE_WIDTH, 0);
  ctx.scale(-1, 1);

  // Matte cool backing paper base
  ctx.fillStyle = PEEL_COVER_TOKENS.stickerBackPaper;
  ctx.fillRect(0, 0, STICKER_BASE_WIDTH, STICKER_BASE_HEIGHT);

  // Subtle back-liner contour
  traceRoundedRect(
    ctx,
    1.5,
    1.5,
    STICKER_BASE_WIDTH - 3,
    STICKER_BASE_HEIGHT - 3,
    STICKER_OUTER_RADIUS - 1.5,
  );
  ctx.strokeStyle = PEEL_COVER_TOKENS.stickerBackBorder;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Clip watermark pattern inside sticker bounds
  ctx.save();
  traceRoundedRect(
    ctx,
    2,
    2,
    STICKER_BASE_WIDTH - 4,
    STICKER_BASE_HEIGHT - 4,
    STICKER_OUTER_RADIUS - 2,
  );
  ctx.clip();

  ctx.translate(STICKER_BASE_WIDTH * 0.5, STICKER_BASE_HEIGHT * 0.5);
  ctx.rotate((-24 * Math.PI) / 180);

  const stepX = 138;
  const stepY = 48;
  ctx.globalAlpha = 0.58;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  for (let row = -8; row <= 8; row += 1) {
    const offset = row % 2 === 0 ? 0 : stepX * 0.5;
    for (let col = -6; col <= 6; col += 1) {
      const wx = col * stepX + offset;
      const wy = row * stepY;

      ctx.fillStyle = PEEL_COVER_TOKENS.stickerBackWatermark;
      ctx.font = '600 13.5px "Geist", -apple-system, sans-serif';
      const fw = ctx.measureText('Field').width;
      ctx.fillText('Field', wx, wy);

      ctx.font = '500 14px "Newsreader", Georgia, serif';
      const nw = ctx.measureText('Notes').width;
      ctx.fillText('Notes', wx + fw, wy + 0.5);

      ctx.beginPath();
      ctx.arc(wx + fw + nw + 3.2, wy + 3.2, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
  ctx.restore();
}
