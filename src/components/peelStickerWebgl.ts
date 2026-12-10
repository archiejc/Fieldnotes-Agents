import {
  STICKER_BASE_HEIGHT,
  STICKER_BASE_WIDTH,
  STICKER_OUTER_RADIUS,
  type Vec2,
} from '../domain/peelStickerState';

export const VERTEX_SHADER_SOURCE = `#version 300 es
precision highp float;

const vec2 POSITIONS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);

void main() {
  gl_Position = vec4(POSITIONS[gl_VertexID], 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

uniform sampler2D u_frontTex;
uniform sampler2D u_backTex;
uniform vec2 u_viewportPx;
uniform float u_dpr;
uniform vec2 u_stickerCenterCss;
uniform float u_stickerScale;
uniform vec2 u_flyOffsetCss;
uniform vec2 u_peelNormal;
uniform float u_peelProgress;
uniform float u_curlRadius;
uniform vec2 u_pointerLocal;
uniform float u_hoverAmount;
uniform float u_stickerOpacity;

out vec4 fragColor;

const float STICKER_W = ${STICKER_BASE_WIDTH.toFixed(1)};
const float STICKER_H = ${STICKER_BASE_HEIGHT.toFixed(1)};
const float STICKER_R = ${STICKER_OUTER_RADIUS.toFixed(1)};
const float PI = 3.14159265359;

float sdRoundedBox(vec2 p, vec2 halfSize, float radius) {
  vec2 q = abs(p) - halfSize + vec2(radius);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - radius;
}

vec2 toStickerUv(vec2 localPos) {
  return vec2(
    localPos.x / STICKER_W + 0.5,
    localPos.y / STICKER_H + 0.5
  );
}

vec4 premul(vec3 rgb, float a) {
  float ca = clamp(a, 0.0, 1.0);
  return vec4(rgb * ca, ca);
}

vec4 over(vec4 topLayer, vec4 bottomLayer) {
  return topLayer + bottomLayer * (1.0 - topLayer.a);
}

vec3 applyHalftoneAndSheen(vec3 baseRgb, vec2 pLocal) {
  if (u_hoverAmount <= 0.001) {
    return baseRgb;
  }

  float ptrDist = length(pLocal - u_pointerLocal);
  float ptrMask = exp(-(ptrDist * ptrDist) / (2.0 * 145.0 * 145.0)) * u_hoverAmount;

  // Rotated 22.5 deg cool halftone dot screen
  float ang = 0.392699;
  float ca = cos(ang);
  float sa = sin(ang);
  vec2 rotP = mat2(ca, -sa, sa, ca) * pLocal;
  float pitch = 7.5;
  vec2 cell = fract(rotP / pitch) - 0.5;
  float dotDist = length(cell) * pitch;

  float dotRadius = mix(0.65, 2.35, ptrMask);
  float dotScreen = 1.0 - smoothstep(dotRadius - 0.55, dotRadius + 0.55, dotDist);

  // Subtle diagonal specular sheen
  float diag = dot(normalize(vec2(0.86, 0.51)), pLocal - u_pointerLocal);
  float sheenBand = exp(-(diag * diag) / (2.0 * 72.0 * 72.0)) * ptrMask;

  float lum = dot(baseRgb, vec3(0.299, 0.587, 0.114));
  vec3 coolHighlight = vec3(0.93, 0.955, 1.0);
  vec3 cobaltTint = vec3(0.102, 0.294, 0.878);

  vec3 withHalftone = mix(
    baseRgb,
    mix(coolHighlight, cobaltTint, 0.16),
    dotScreen * ptrMask * mix(0.10, 0.22, 1.0 - lum)
  );

  return mix(withHalftone, coolHighlight, sheenBand * 0.16);
}

float evalIdleDeskShadow(vec2 q, vec2 halfSize) {
  float sd1 = sdRoundedBox(q - vec2(0.0, 3.0), halfSize, STICKER_R);
  float sd2 = sdRoundedBox(q - vec2(0.0, 14.0), halfSize, STICKER_R);
  float a1 = (1.0 - smoothstep(-2.0, 10.0, sd1)) * 0.065;
  float a2 = (1.0 - smoothstep(-4.0, 34.0, sd2)) * 0.085;
  return clamp(a1 + a2, 0.0, 0.16);
}

void main() {
  vec2 screenCss = vec2(gl_FragCoord.x, u_viewportPx.y - gl_FragCoord.y) / max(u_dpr, 1.0);
  vec2 q = (screenCss - u_stickerCenterCss - u_flyOffsetCss) / max(u_stickerScale, 0.1);
  vec2 halfSize = vec2(STICKER_W * 0.5, STICKER_H * 0.5);
  vec3 shadowRgb = vec3(0.067, 0.075, 0.094);

  if (u_peelProgress <= 0.001) {
    float sdFlat = sdRoundedBox(q, halfSize, STICKER_R);
    float aa = max(0.75, fwidth(sdFlat));
    float alpha = 1.0 - smoothstep(-aa, aa, sdFlat);
    float deskShadow = evalIdleDeskShadow(q, halfSize);

    vec4 acc = premul(shadowRgb, deskShadow);
    if (alpha > 0.001) {
      vec3 frontRgb = texture(u_frontTex, clamp(toStickerUv(q), 0.0, 1.0)).rgb;
      frontRgb = applyHalftoneAndSheen(frontRgb, q);
      acc = over(premul(frontRgb, alpha), acc);
    }
    fragColor = acc * u_stickerOpacity;
    return;
  }

  vec2 n = normalize(u_peelNormal);
  vec2 t = vec2(-n.y, n.x);
  float span = abs(n.x) * STICKER_W + abs(n.y) * STICKER_H;
  float sMin = -0.5 * span;
  float sFold = sMin + u_peelProgress * span;

  float sigma = dot(q, n) - sFold;
  float tau = dot(q, t);
  float R = max(u_curlRadius / max(u_stickerScale, 0.1), 1.0);
  float horizonMask = smoothstep(-R - 1.0, -R + 1.0, sigma);

  // Step 1: Dual-layer desk ground shadow masked to unpeeled region
  float deskShadow = evalIdleDeskShadow(q, halfSize) * smoothstep(-R - 8.0, -R + 6.0, sigma);
  vec4 acc = premul(shadowRgb, deskShadow);

  // Step 2: Layer B — Adhered front & lower cylinder curve (sigma >= -R)
  float sdBot = 999.0;
  float alphaB = 0.0;
  vec3 rgbB = vec3(1.0);

  if (sigma >= -R - 1.5) {
    float uBot = sigma;
    float curlShade = 1.0;
    if (sigma < 0.0) {
      float ratio = clamp(-sigma / R, 0.0, 1.0);
      float phiBot = asin(ratio);
      uBot = -R * phiBot;
      float nz = cos(phiBot);
      curlShade = 0.86 + 0.14 * nz;
    }

    vec2 pBot = (sFold + uBot) * n + tau * t;
    sdBot = sdRoundedBox(pBot, halfSize, STICKER_R);
    float aaBot = max(0.75, fwidth(sdBot));
    alphaB = (1.0 - smoothstep(-aaBot, aaBot, sdBot)) * horizonMask;

    if (alphaB > 0.001) {
      vec3 sampledFront = texture(u_frontTex, clamp(toStickerUv(pBot), 0.0, 1.0)).rgb;
      rgbB = applyHalftoneAndSheen(sampledFront, pBot) * curlShade;
    }
  }

  acc = over(premul(rgbB, alphaB), acc);

  // Step 3: Elevated flap & crease cast shadow onto adhered sticker and desk
  vec2 shOffset = vec2(3.0, 11.0) + 0.14 * R * n;
  vec2 qSh = q - shOffset;
  float sigmaSh = dot(qSh, n) - sFold;
  float tauSh = dot(qSh, t);
  float flapCastShadow = 0.0;

  if (sigmaSh >= -R - 24.0) {
    float clampedSigmaSh = max(sigmaSh, -R);
    float uTopSh;
    if (clampedSigmaSh >= 0.0) {
      uTopSh = -(PI * R + clampedSigmaSh);
    } else {
      float phiSh = PI - asin(clamp(-clampedSigmaSh / R, 0.0, 1.0));
      uTopSh = -R * phiSh;
    }
    vec2 pTopSh = (sFold + uTopSh) * n + tauSh * t;
    float sdSh = sdRoundedBox(pTopSh, halfSize, STICKER_R);
    float blurSh = 18.0 + 0.32 * R;
    float edgeSoft = 1.0 - smoothstep(-4.0, blurSh, sdSh);
    float curlHorizonSoft = smoothstep(-R - blurSh * 0.55, -R + 8.0, sigmaSh);
    flapCastShadow = edgeSoft * curlHorizonSoft * 0.15 * smoothstep(0.0, 0.08, u_peelProgress);
  }

  // Tight ambient crease occlusion right ahead of the cylinder roll
  float creaseProfile = exp(-pow((sigma - 0.18 * R) / max(R * 0.55, 4.0), 2.0));
  float creaseScope = (1.0 - smoothstep(-4.0, 14.0, sdBot)) * smoothstep(-R * 0.5, 0.0, sigma);
  float creaseAo = creaseProfile * creaseScope * 0.14 * smoothstep(0.0, 0.08, u_peelProgress);

  float totalFlapShadow = clamp(flapCastShadow + creaseAo, 0.0, 0.28);
  acc = over(premul(shadowRgb, totalFlapShadow), acc);

  // Step 4: Layer A — Upper cylinder half & folded-over back flap (sigma >= -R)
  if (sigma >= -R - 1.5) {
    float uTop;
    vec3 normTop;
    float paperGrad = 1.0;

    if (sigma >= 0.0) {
      uTop = -(PI * R + sigma);
      normTop = vec3(0.0, 0.0, 1.0);
      paperGrad = 0.97 + 0.03 * smoothstep(0.0, 26.0, sigma);
    } else {
      float ratio = clamp(-sigma / R, 0.0, 1.0);
      float phiTop = PI - asin(ratio);
      uTop = -R * phiTop;
      normTop = normalize(vec3(sin(phiTop) * n.x, sin(phiTop) * n.y, -cos(phiTop)));
    }

    vec2 pTop = (sFold + uTop) * n + tau * t;
    float sdTop = sdRoundedBox(pTop, halfSize, STICKER_R);
    float aaTop = max(0.75, fwidth(sdTop));
    float alphaA = (1.0 - smoothstep(-aaTop, aaTop, sdTop)) * horizonMask;

    if (alphaA > 0.001) {
      vec3 backRgb = texture(u_backTex, clamp(toStickerUv(pTop), 0.0, 1.0)).rgb;

      // 3D cylindrical studio lighting + roll spine specular highlight
      vec3 lightDir = normalize(vec3(-0.35, -0.45, 0.82));
      vec3 viewDir = vec3(0.0, 0.0, 1.0);
      vec3 halfVec = normalize(lightDir + viewDir);

      float diff = max(dot(normTop, lightDir), 0.0);
      float spineSpec = pow(max(dot(normTop, halfVec), 0.0), 22.0) * (sigma < 0.0 ? 0.14 : 0.03);
      float edgeRoll = sigma < 0.0 ? (0.85 + 0.18 * diff) : (0.94 + 0.07 * diff) * paperGrad;

      vec3 litBack = backRgb * edgeRoll + vec3(0.95, 0.97, 1.0) * spineSpec;
      acc = over(premul(litBack, alphaA), acc);
    }
  }

  fragColor = acc * u_stickerOpacity;
}
`;

export interface PeelWebglRenderParams {
  viewportWidthCss: number;
  viewportHeightCss: number;
  dpr: number;
  stickerCenterCss: Vec2;
  stickerScale: number;
  flyOffsetCss: Vec2;
  peelNormal: Vec2;
  peelProgress: number;
  curlRadiusCss: number;
  pointerLocal: Vec2;
  hoverAmount: number;
  stickerOpacity: number;
}

export interface PeelWebgl2Renderer {
  uploadTextures: (
    frontCanvas: HTMLCanvasElement,
    backCanvas: HTMLCanvasElement,
  ) => void;
  render: (params: PeelWebglRenderParams) => void;
  dispose: () => void;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function uploadCanvasTexture(
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
  canvas: HTMLCanvasElement,
): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
}

/**
 * Creates a native WebGL 2 cylindrical peel shader renderer.
 * Always configures `preserveDrawingBuffer: true` and `premultipliedAlpha: true` for deterministic captures.
 * Returns `null` cleanly if WebGL 2 or shader compilation is unavailable.
 */
export function createPeelWebgl2Renderer(
  canvas: HTMLCanvasElement,
): PeelWebgl2Renderer | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    });
  } catch {
    return null;
  }
  if (!gl) return null;

  const vert = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert);
    if (frag) gl.deleteShader(frag);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }

  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }

  const vao = gl.createVertexArray();
  const frontTex = gl.createTexture();
  const backTex = gl.createTexture();
  if (!vao || !frontTex || !backTex) {
    if (vao) gl.deleteVertexArray(vao);
    if (frontTex) gl.deleteTexture(frontTex);
    if (backTex) gl.deleteTexture(backTex);
    gl.deleteProgram(program);
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }

  const locs = {
    frontTex: gl.getUniformLocation(program, 'u_frontTex'),
    backTex: gl.getUniformLocation(program, 'u_backTex'),
    viewportPx: gl.getUniformLocation(program, 'u_viewportPx'),
    dpr: gl.getUniformLocation(program, 'u_dpr'),
    stickerCenterCss: gl.getUniformLocation(program, 'u_stickerCenterCss'),
    stickerScale: gl.getUniformLocation(program, 'u_stickerScale'),
    flyOffsetCss: gl.getUniformLocation(program, 'u_flyOffsetCss'),
    peelNormal: gl.getUniformLocation(program, 'u_peelNormal'),
    peelProgress: gl.getUniformLocation(program, 'u_peelProgress'),
    curlRadius: gl.getUniformLocation(program, 'u_curlRadius'),
    pointerLocal: gl.getUniformLocation(program, 'u_pointerLocal'),
    hoverAmount: gl.getUniformLocation(program, 'u_hoverAmount'),
    stickerOpacity: gl.getUniformLocation(program, 'u_stickerOpacity'),
  };

  let disposed = false;

  return {
    uploadTextures(frontCanvas, backCanvas) {
      if (disposed || !gl) return;
      uploadCanvasTexture(gl, frontTex, frontCanvas);
      uploadCanvasTexture(gl, backTex, backCanvas);
    },
    render(params) {
      if (disposed || !gl) return;
      const dpr = Math.max(1, params.dpr || 1);
      const widthPx = Math.max(1, Math.round(params.viewportWidthCss * dpr));
      const heightPx = Math.max(1, Math.round(params.viewportHeightCss * dpr));

      if (canvas.width !== widthPx || canvas.height !== heightPx) {
        canvas.width = widthPx;
        canvas.height = heightPx;
      }

      gl.viewport(0, 0, widthPx, heightPx);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      gl.useProgram(program);
      gl.bindVertexArray(vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, frontTex);
      if (locs.frontTex) gl.uniform1i(locs.frontTex, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, backTex);
      if (locs.backTex) gl.uniform1i(locs.backTex, 1);

      if (locs.viewportPx) gl.uniform2f(locs.viewportPx, widthPx, heightPx);
      if (locs.dpr) gl.uniform1f(locs.dpr, dpr);
      if (locs.stickerCenterCss) {
        gl.uniform2f(
          locs.stickerCenterCss,
          params.stickerCenterCss.x,
          params.stickerCenterCss.y,
        );
      }
      if (locs.stickerScale) gl.uniform1f(locs.stickerScale, params.stickerScale);
      if (locs.flyOffsetCss) {
        gl.uniform2f(locs.flyOffsetCss, params.flyOffsetCss.x, params.flyOffsetCss.y);
      }
      if (locs.peelNormal) {
        gl.uniform2f(locs.peelNormal, params.peelNormal.x, params.peelNormal.y);
      }
      if (locs.peelProgress) gl.uniform1f(locs.peelProgress, params.peelProgress);
      if (locs.curlRadius) gl.uniform1f(locs.curlRadius, params.curlRadiusCss);
      if (locs.pointerLocal) {
        gl.uniform2f(locs.pointerLocal, params.pointerLocal.x, params.pointerLocal.y);
      }
      if (locs.hoverAmount) gl.uniform1f(locs.hoverAmount, params.hoverAmount);
      if (locs.stickerOpacity) {
        gl.uniform1f(locs.stickerOpacity, params.stickerOpacity);
      }

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      if (disposed || !gl) return;
      disposed = true;
      gl.deleteTexture(frontTex);
      gl.deleteTexture(backTex);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
      gl.deleteShader(vert);
      gl.deleteShader(frag);
    },
  };
}
