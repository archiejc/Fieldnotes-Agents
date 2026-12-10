import {
  RELIEF_WORLD_FONT_SIZE,
  computeQuadTextAffineTransform,
  evaluateBlockElevation,
  projectReliefPoint,
  resolveVisibleSideFace,
  sortElevatedBlocksForPainter,
  type BlockElevation,
  type PainterSortableBlock,
  type PointerProbeState,
  type ProjectedPoint,
  type ReliefCamera,
  type ReliefGridBlock,
} from '../domain/kineticReliefState';
import {
  KINETIC_RELIEF_TOKENS,
  SIX_INK_CONTOUR_LAYERS,
} from '../lib/designTokens';

export const RELIEF_FONT_SPEC = `700 ${RELIEF_WORLD_FONT_SIZE}px "Geist", -apple-system, BlinkMacSystemFont, sans-serif`;

export type ReliefCanvas2DLike = Omit<
  Pick<
    CanvasRenderingContext2D,
    | 'fillStyle'
    | 'strokeStyle'
    | 'lineWidth'
    | 'lineJoin'
    | 'font'
    | 'textAlign'
    | 'textBaseline'
    | 'globalAlpha'
    | 'setTransform'
    | 'fillRect'
    | 'beginPath'
    | 'moveTo'
    | 'lineTo'
    | 'closePath'
    | 'fill'
    | 'stroke'
    | 'fillText'
    | 'measureText'
  >,
  'setTransform'
> & {
  setTransform(
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): void;
};

export interface ReliefRenderParams {
  camera: ReliefCamera;
  dpr: number;
  grid: ReadonlyArray<ReliefGridBlock>;
  timeSec: number;
  probe?: PointerProbeState | null;
}

export interface ReliefRenderStats {
  passOrder: ['pass1:flat', 'pass2:shadows', 'pass3:columns'];
  flatCount: number;
  elevatedCount: number;
  sortedColumns: Array<{
    id: string;
    row: number;
    col: number;
    levelCount: number;
    screenCenterX: number;
    sideMode: 'left' | 'right' | 'none';
  }>;
  levelCounts: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, number>;
}

interface PreparedElevatedBlock extends PainterSortableBlock {
  block: ReliefGridBlock;
  elevation: BlockElevation;
}

export async function waitForReliefFontsReady(
  doc?: Document,
  timeoutMs = 1500,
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

export function createTokenWidthMeasurer(
  ctx?: Pick<CanvasRenderingContext2D, 'font' | 'measureText'> | null,
  fontSize = RELIEF_WORLD_FONT_SIZE,
): (token: string) => number {
  const cache = new Map<string, number>();
  const fontSpec = `700 ${fontSize}px "Geist", -apple-system, BlinkMacSystemFont, sans-serif`;

  return (token: string): number => {
    const cached = cache.get(token);
    if (cached !== undefined) {
      return cached;
    }

    let measured: number;
    if (ctx && typeof ctx.measureText === 'function') {
      ctx.font = fontSpec;
      const metrics = ctx.measureText(token);
      measured = Number.isFinite(metrics.width)
        ? metrics.width
        : token.length * fontSize * 0.62;
    } else {
      measured =
        token === '*' ? fontSize * 0.55 : Math.max(12, token.length * fontSize * 0.62);
    }

    cache.set(token, measured);
    return measured;
  };
}

function isQuadPotentiallyVisible(
  pts: ReadonlyArray<ProjectedPoint>,
  vw: number,
  vh: number,
  marginX = 140,
  marginY = 100,
): boolean {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  return !(
    maxX < -marginX ||
    minX > vw + marginX ||
    maxY < -marginY ||
    minY > vh + marginY
  );
}

function fillQuad(
  ctx: ReliefCanvas2DLike,
  p0: ProjectedPoint,
  p1: ProjectedPoint,
  p2: ProjectedPoint,
  p3: ProjectedPoint,
  fillStyle: string,
): void {
  ctx.beginPath();
  ctx.moveTo(p0.x, p0.y);
  ctx.lineTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.lineTo(p3.x, p3.y);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

export function renderKineticReliefFrame(
  ctx: ReliefCanvas2DLike,
  params: ReliefRenderParams,
): ReliefRenderStats {
  const { camera, dpr, grid, timeSec, probe } = params;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;

  // Base paper clear
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = KINETIC_RELIEF_TOKENS.paperBg;
  ctx.fillRect(0, 0, camera.vw, camera.vh);

  const flatBlocks: ReliefGridBlock[] = [];
  const elevatedBlocks: PreparedElevatedBlock[] = [];
  const levelCounts: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, number> = {
    0: 0,
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
    6: 0,
  };

  for (const block of grid) {
    const elevation = evaluateBlockElevation(
      block.wxCenter,
      block.wzCenter,
      timeSec,
      probe,
    );
    levelCounts[elevation.levelCount] += 1;

    if (elevation.levelCount === 0) {
      flatBlocks.push(block);
    } else {
      const screenCenter = projectReliefPoint(
        block.wxCenter,
        elevation.worldH * 0.5,
        block.wzCenter,
        camera,
      );
      elevatedBlocks.push({
        block,
        elevation,
        row: block.row,
        screenCenter,
      });
    }
  }

  // Pass 1: Flat word stream printed into the cool white gallery paper
  ctx.font = RELIEF_FONT_SPEC;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 0.92;

  for (const block of flatBlocks) {
    const tl = projectReliefPoint(block.wx0, 0, block.wz0, camera);
    const tr = projectReliefPoint(block.wx1, 0, block.wz0, camera);
    const br = projectReliefPoint(block.wx1, 0, block.wz1, camera);
    const bl = projectReliefPoint(block.wx0, 0, block.wz1, camera);

    if (!isQuadPotentiallyVisible([tl, tr, br, bl], camera.vw, camera.vh)) {
      continue;
    }

    const mat = computeQuadTextAffineTransform(
      tl,
      tr,
      br,
      bl,
      block.blockW,
      block.blockD,
      safeDpr,
    );
    ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
    ctx.fillStyle = block.isSeparator
      ? KINETIC_RELIEF_TOKENS.flatSeparatorInk
      : KINETIC_RELIEF_TOKENS.flatWordInk;
    ctx.fillText(block.token, 0, 0.8);
  }

  // Pass 2: Directional cast shadows on the white paper surface
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.globalAlpha = 1;

  for (const item of elevatedBlocks) {
    const { block, elevation } = item;
    const sTl = projectReliefPoint(
      block.wx0 + elevation.shadowDx,
      0,
      block.wz0 + elevation.shadowDz,
      camera,
    );
    const sTr = projectReliefPoint(
      block.wx1 + elevation.shadowDx,
      0,
      block.wz0 + elevation.shadowDz,
      camera,
    );
    const sBr = projectReliefPoint(
      block.wx1 + elevation.shadowDx,
      0,
      block.wz1 + elevation.shadowDz,
      camera,
    );
    const sBl = projectReliefPoint(
      block.wx0 + elevation.shadowDx,
      0,
      block.wz1 + elevation.shadowDz,
      camera,
    );

    if (
      !isQuadPotentiallyVisible([sTl, sTr, sBr, sBl], camera.vw, camera.vh)
    ) {
      continue;
    }

    fillQuad(
      ctx,
      sTl,
      sTr,
      sBr,
      sBl,
      `rgba(15, 23, 42, ${elevation.shadowAlpha.toFixed(4)})`,
    );
  }

  // Pass 3: Six-ink contour stepped prisms sorted strictly back-to-front & outer-to-center
  const sorted = sortElevatedBlocksForPainter(elevatedBlocks, camera.cx);
  ctx.font = RELIEF_FONT_SPEC;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  const sortedColumns: ReliefRenderStats['sortedColumns'] = [];

  for (const item of sorted) {
    const { block, elevation } = item;
    const levelCount = elevation.levelCount;
    const sliceH = elevation.worldH / levelCount;
    const sideMode = resolveVisibleSideFace(block.wx0, block.wx1);

    const baseTl = projectReliefPoint(block.wx0, 0, block.wz0, camera);
    const topBr = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz1,
      camera,
    );
    const topTr = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz0,
      camera,
    );
    const baseBl = projectReliefPoint(block.wx0, 0, block.wz1, camera);

    if (
      !isQuadPotentiallyVisible(
        [baseTl, topTr, topBr, baseBl],
        camera.vw,
        camera.vh,
        160,
        140,
      )
    ) {
      continue;
    }

    sortedColumns.push({
      id: block.id,
      row: block.row,
      col: block.col,
      levelCount,
      screenCenterX: item.screenCenter.x,
      sideMode,
    });

    for (let k = 0; k < levelCount; k += 1) {
      const ink = SIX_INK_CONTOUR_LAYERS[k]!;
      const y0 = k === 0 ? 0 : k * sliceH - 0.35;
      const y1 = (k + 1) * sliceH;

      const bFl = projectReliefPoint(block.wx0, y0, block.wz1, camera);
      const bFr = projectReliefPoint(block.wx1, y0, block.wz1, camera);
      const tFr = projectReliefPoint(block.wx1, y1, block.wz1, camera);
      const tFl = projectReliefPoint(block.wx0, y1, block.wz1, camera);

      if (sideMode === 'left') {
        const bBl = projectReliefPoint(block.wx0, y0, block.wz0, camera);
        const tBl = projectReliefPoint(block.wx0, y1, block.wz0, camera);
        fillQuad(ctx, bBl, bFl, tFl, tBl, ink.side);
      } else if (sideMode === 'right') {
        const bBr = projectReliefPoint(block.wx1, y0, block.wz0, camera);
        const tBr = projectReliefPoint(block.wx1, y1, block.wz0, camera);
        fillQuad(ctx, bFr, bBr, tBr, tFr, ink.side);
      }

      fillQuad(ctx, bFl, bFr, tFr, tFl, ink.front);
    }

    // Top contour face + architectural cardstock border + front-crest highlight + affine text
    const topInk = SIX_INK_CONTOUR_LAYERS[levelCount - 1]!;
    const tl = projectReliefPoint(
      block.wx0,
      elevation.worldH,
      block.wz0,
      camera,
    );
    const tr = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz0,
      camera,
    );
    const br = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz1,
      camera,
    );
    const bl = projectReliefPoint(
      block.wx0,
      elevation.worldH,
      block.wz1,
      camera,
    );

    fillQuad(ctx, tl, tr, br, bl, topInk.top);

    ctx.beginPath();
    ctx.moveTo(tl.x, tl.y);
    ctx.lineTo(tr.x, tr.y);
    ctx.lineTo(br.x, br.y);
    ctx.lineTo(bl.x, bl.y);
    ctx.closePath();
    ctx.strokeStyle = topInk.border;
    ctx.lineWidth = 0.7;
    ctx.stroke();

    // Front top-edge micro highlight
    ctx.beginPath();
    ctx.moveTo(bl.x, bl.y);
    ctx.lineTo(br.x, br.y);
    ctx.strokeStyle = 'rgba(255,255,255,0.34)';
    ctx.lineWidth = 0.9;
    ctx.stroke();

    // Affine-mapped uppercase wordmark onto top face
    const mat = computeQuadTextAffineTransform(
      tl,
      tr,
      br,
      bl,
      block.blockW,
      block.blockD,
      safeDpr,
    );
    ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
    ctx.fillStyle = topInk.text;
    ctx.fillText(block.token, 0, 0.8);
    ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  }

  return {
    passOrder: ['pass1:flat', 'pass2:shadows', 'pass3:columns'],
    flatCount: flatBlocks.length,
    elevatedCount: elevatedBlocks.length,
    sortedColumns,
    levelCounts,
  };
}
