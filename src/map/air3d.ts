// Wave 15 — 3D aircraft engine: one MapLibre custom layer (`air-3d`,
// renderingMode "3d") drawing leader lines + atlas icon quads lifted off the
// globe surface by altitude. The pure core (buffers, atlas, projection, hit
// test) is Node-testable; the GL shell is stub-tested only (sphere placement,
// occlusion and pick feel are browser-verified per spec §E).
//
// Contract anchors (docs/superpowers/plans/2026-12-02-aircraft-3d.md +
// ML_Docs/research/w15-contracts.md, all bundle-verified against the
// installed maplibre-gl 5.24.1):
// - render(gl, options) receives {farZ, nearZ, fov, modelViewProjectionMatrix,
//   projectionMatrix, shaderData, defaultProjectionData} and nothing else.
// - The custom shader carries its own `#version 300 es` + precision; the
//   provided vertexShaderPrelude defines projectTileFor3D as GLSL.
// - Coords are world mercator 0..1 (tileMercatorCoords [0,0,1,1]); elevation
//   through projectTileFor3D is meters on globe (radial lift by
//   spherePos × (1 + elevation / GLOBE_RADIUS)).
// - No image-registration events exist: the atlas diff happens at the
//   settled setCraft seam (R2).

export const AIR3D_LAYER_ID = "air-3d";
export const FT_TO_M = 0.3048;
/** Same constant the globe shader prelude defines (GLOBE_RADIUS). */
export const GLOBE_RADIUS = 6371008.8;

/** One air craft as the 3D layer consumes it. altFt is FEET end-to-end (R6). */
export type Air3dCraft = {
  id: string;
  lon: number;
  lat: number;
  altFt: number | null;
  icon: string;
  color: string;
};

// ---------------------------------------------------------------------------
// auto exaggeration (R7)
// ---------------------------------------------------------------------------

const FL350_FT = 35000;
const TARGET_PX = 40;

/**
 * Exaggeration that draws FL350 at ≈40 screen px at `zoom`, clamped [1, 20].
 * World-space math: at zoom z the sphere circumference (2π·GLOBE_RADIUS m)
 * spans 2^(z+8) px at the equator, so pxPerMeter = 2^(z+8) / (2πR) — the
 * spherical-mercator metersPerPixel (156543.03392·cos(lat)/2^zoom) at lat 0
 * with the globe radius substituted for WGS84's. Foreshortening away from the
 * equator/center is honestly ignored: this sets a scale, not a measurement.
 */
export function autoExaggeration(zoom: number): number {
  const pxPerMeter = 2 ** (zoom + 8) / (2 * Math.PI * GLOBE_RADIUS);
  const truePx = FL350_FT * FT_TO_M * pxPerMeter;
  return Math.min(20, Math.max(1, TARGET_PX / truePx));
}

// ---------------------------------------------------------------------------
// atlas layout (R2 source)
// ---------------------------------------------------------------------------

export type ImageLike = {
  width: number;
  height: number;
  data?: Uint8Array | Uint8ClampedArray;
};

/**
 * What map.getImage() can hand back. The BROWSER never returns a bare
 * ImageLike: Style#addImage wraps every registration in a StyleImage entry
 * ({data: raster with dims, pixelRatio, version, userImage: <registered
 * object>}) and getImage returns that entry — no top-level width/height
 * (bundle-verified 5.24.1). Treating only the raw shape as valid silently
 * emptied the atlas in the browser (planes vanished, leader lines stayed).
 */
export type MaybeImage = {
  width?: number;
  height?: number;
  data?: unknown;
  userImage?: MaybeImage | null;
} | null | undefined;

/** Resolve any known map.getImage() shape to pixel-addressable dimensions,
 * or null when nothing resolvable is there (honest drop, never guess). */
export function resolveImageLike(img: MaybeImage): ImageLike | null {
  if (!img) return null;
  if ((img.width ?? 0) > 0 && (img.height ?? 0) > 0) return img as ImageLike;
  const u = img.userImage;
  if (u && (u.width ?? 0) > 0 && (u.height ?? 0) > 0) return u as ImageLike;
  const d = img.data as MaybeImage;
  if (d && typeof d === "object" && (d.width ?? 0) > 0 && (d.height ?? 0) > 0) return d as ImageLike;
  return null;
}

export type AtlasCellUv = { x: number; y: number; w: number; h: number };

/** One packed atlas cell in PIXELS (placement + size, for texSubImage2D). */
export type AtlasImage = {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  source: ImageLike;
};

export type AtlasLayout = {
  size: number;
  uv: Map<string, AtlasCellUv>;
  images: AtlasImage[];
};

const MIN_ATLAS = 64;
const MAX_ATLAS = 2048;
/** 1 px gutters between cells: LINEAR filtering would bleed neighbours. */
const ATLAS_GAP = 1;

/**
 * Shelf-pack the rasters (mixed 48/96 px @ pixelRatio 2) into the smallest
 * power-of-two atlas with a 1 px gutter. Height-descending shelf order is
 * pinned by tests (and by the layout being deterministic across rebuilds).
 * A name getImage cannot resolve, or a cell no atlas can ever hold, is simply
 * omitted — its quads are dropped downstream, never approximated.
 */
export function layoutAtlas(
  names: readonly string[],
  getImage: (name: string) => MaybeImage,
): AtlasLayout {
  const cells: { name: string; pw: number; ph: number; source: ImageLike }[] = [];
  for (const name of new Set(names)) {
    const img = resolveImageLike(getImage(name));
    if (img && img.width > 0 && img.height > 0) {
      cells.push({ name, pw: img.width, ph: img.height, source: img });
    }
  }
  cells.sort((a, b) => b.ph - a.ph || b.pw - a.pw || a.name.localeCompare(b.name));

  const packable = cells.filter((c) => c.pw <= MAX_ATLAS && c.ph <= MAX_ATLAS);
  let size = MIN_ATLAS;
  let placed: { name: string; px: number; py: number }[] = [];
  while (true) {
    placed = shelfPack(packable, size);
    if (placed.length >= packable.length || size >= MAX_ATLAS) break;
    size *= 2;
  }

  const uv = new Map<string, AtlasCellUv>();
  const images: AtlasImage[] = [];
  const byName = new Map(packable.map((c) => [c.name, c]));
  for (const p of placed) {
    const c = byName.get(p.name)!;
    uv.set(p.name, { x: p.px / size, y: p.py / size, w: c.pw / size, h: c.ph / size });
    images.push({ name: p.name, x: p.px, y: p.py, width: c.pw, height: c.ph, source: c.source });
  }
  return { size, uv, images };
}

function shelfPack(
  cells: readonly { name: string; pw: number; ph: number }[],
  size: number,
): { name: string; px: number; py: number }[] {
  const placed: { name: string; px: number; py: number }[] = [];
  let x = 0;
  let rowY = 0;
  let rowH = 0;
  for (const c of cells) {
    if (x > 0 && x + ATLAS_GAP + c.pw > size) {
      x = 0;
      rowY += rowH + ATLAS_GAP;
      rowH = 0;
    }
    if (c.pw > size - x || c.ph > size - rowY) continue;
    placed.push({ name: c.name, px: x, py: rowY });
    x += c.pw + ATLAS_GAP;
    rowH = Math.max(rowH, c.ph);
  }
  return placed;
}

// ---------------------------------------------------------------------------
// buffer builder
// ---------------------------------------------------------------------------

export type Air3dBuffers = {
  linePositions: Float32Array; // (x, y, elevation m) × 2 per craft
  lineColors: Float32Array; // premultiplied rgba × 2 per craft (70 % domain color)
  quadPositions: Float32Array; // (x, y, elevation m) × 6 per quad
  quadUvs: Float32Array; // (u, v) × 6 per quad
  quadColors: Float32Array; // rgba × 6 per quad
  quadSizes: Float32Array; // raster CSS half-size (px) × 6 per quad
};

const LINE_ALPHA = 0.7;
// Matches the native flight-trail layer's line-opacity (trackLayers.ts).
const TRAIL_ALPHA = 0.9;
/** Registered rasters are all addImage({pixelRatio: 2}) — half of that is CSS px. */
const RASTER_PIXEL_RATIO = 2;

// corner order per quad (2 triangles): BL, BR, TR, BL, TR, TL.
export const QUAD_CORNERS = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);

/** Corner vertices for `quadCount` triangle vertices: one QUAD_CORNERS copy
 *  per quad. a_corner is read per vertex like the other quad attributes, so
 *  a single shared 6-corner table passes a no-bounds-check fake GL but runs
 *  past the buffer in real WebGL the moment two craft render — and the
 *  resulting INVALID_OPERATION rejects the whole icon draw, not just the
 *  overflowing vertices (browser-verified: one craft fine, two craft = zero
 *  icons, leader lines unaffected). Upload it with rebuildData, not once. */
export function quadCornerData(quadCount: number): Float32Array {
  const out = new Float32Array(Math.max(quadCount, 0) * 2);
  for (let v = 0; v + 6 <= quadCount; v += 6) out.set(QUAD_CORNERS, v * 2);
  return out;
}

/** "#rgb"/"#rrggbb" → [r,g,b] 0..1; garbage → black (visible, never invisible). */
function parseHex(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!m) return [0, 0, 0];
  let s = m[1];
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const n = parseInt(s, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const elevationM = (altFt: number | null, exag: number): number =>
  altFt != null && altFt > 0 ? altFt * FT_TO_M * exag : 0;

// Spherical-mercator y, matching maplibre MercatorCoordinate (clamped poles).
const MAX_MERC_LAT = 85.0511287798066;
export function mercatorY(lat: number): number {
  const clamped = Math.min(MAX_MERC_LAT, Math.max(-MAX_MERC_LAT, lat));
  const s = Math.sin((clamped * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}
export function mercatorX(lon: number): number {
  return lon / 360 + 0.5;
}

/**
 * Craft list + exaggeration → typed-array draw data. World 0..1 mercator xy,
 * elevation in FEET-converted meters already scaled by `exag` (R6: the
 * feet→meters conversion happens only here and in the hit-test mirror).
 * A null altitude is a ground craft: 0-length stub, quad at elevation 0,
 * never skipped. `atlas` omitted → no quads (lines only); an icon name with
 * no atlas cell drops its quad but keeps its line.
 */
export function buildAir3dBuffers(
  list: readonly Air3dCraft[],
  exag: number,
  atlas?: Pick<AtlasLayout, "size" | "uv">,
): Air3dBuffers {
  const linePositions = new Float32Array(list.length * 6);
  const lineColors = new Float32Array(list.length * 8);
  const quaded = atlas ? list.filter((c) => atlas.uv.has(c.icon)) : [];
  const quadPositions = new Float32Array(quaded.length * 18);
  const quadUvs = new Float32Array(quaded.length * 12);
  const quadColors = new Float32Array(quaded.length * 24);
  const quadSizes = new Float32Array(quaded.length * 6);

  let lp = 0;
  let lc = 0;
  for (const c of list) {
    const x = mercatorX(c.lon);
    const y = mercatorY(c.lat);
    const z = elevationM(c.altFt, exag);
    linePositions[lp++] = x;
    linePositions[lp++] = y;
    linePositions[lp++] = 0;
    linePositions[lp++] = x;
    linePositions[lp++] = y;
    linePositions[lp++] = z;
    const [r, g, b] = parseHex(c.color);
    for (let v = 0; v < 2; v++) {
      lineColors[lc++] = r * LINE_ALPHA;
      lineColors[lc++] = g * LINE_ALPHA;
      lineColors[lc++] = b * LINE_ALPHA;
      lineColors[lc++] = LINE_ALPHA;
    }
  }

  let qp = 0;
  let qu = 0;
  let qc = 0;
  let qs = 0;
  for (const c of quaded) {
    const uv = atlas!.uv.get(c.icon)!;
    const x = mercatorX(c.lon);
    const y = mercatorY(c.lat);
    const z = elevationM(c.altFt, exag);
    // No UNPACK_FLIP_Y on atlas upload: image-bottom carries the larger v.
    const u0 = uv.x;
    const u1 = uv.x + uv.w;
    const vTop = uv.y;
    const vBottom = uv.y + uv.h;
    const uvs = [u0, vBottom, u1, vBottom, u1, vTop, u0, vBottom, u1, vTop, u0, vTop];
    const [r, g, b] = parseHex(c.color);
    const halfSize = (uv.w * atlas!.size) / RASTER_PIXEL_RATIO / 2;
    for (let v = 0; v < 6; v++) {
      quadPositions[qp++] = x;
      quadPositions[qp++] = y;
      quadPositions[qp++] = z;
      quadUvs[qu++] = uvs[v * 2];
      quadUvs[qu++] = uvs[v * 2 + 1];
      quadColors[qc++] = r;
      quadColors[qc++] = g;
      quadColors[qc++] = b;
      quadColors[qc++] = 1;
      quadSizes[qs++] = halfSize; // per-quad constant, filled 6×
    }
  }
  return { linePositions, lineColors, quadPositions, quadUvs, quadColors, quadSizes };
}

/** One trail vertex source: lon/lat + altitude in FEET (null → ground). */
export type Air3dTrailPoint = { lon: number; lat: number; altFt: number | null };

export type TrailBuffers = {
  trailPositions: Float32Array; // (x, y, elevation m) per point (LINE_STRIP)
  trailColors: Float32Array; // premultiplied rgba per point (native 0.9 opacity)
};

/**
 * Trail points + exaggeration + color → line-program buffers. Feet→meters ×
 * exag rides through the same elevationM as craft (R6); null/negative
 * altitudes sit on the ground. One vertex per point — the pass draws
 * LINE_STRIP (a < 2-point list draws nothing; the caller's guard).
 */
export function buildTrailBuffers(
  points: readonly Air3dTrailPoint[],
  exag: number,
  color: string,
): TrailBuffers {
  const trailPositions = new Float32Array(points.length * 3);
  const trailColors = new Float32Array(points.length * 4);
  const [r, g, b] = parseHex(color);
  points.forEach((p, i) => {
    trailPositions[i * 3] = mercatorX(p.lon);
    trailPositions[i * 3 + 1] = mercatorY(p.lat);
    trailPositions[i * 3 + 2] = elevationM(p.altFt, exag);
    trailColors[i * 4] = r * TRAIL_ALPHA;
    trailColors[i * 4 + 1] = g * TRAIL_ALPHA;
    trailColors[i * 4 + 2] = b * TRAIL_ALPHA;
    trailColors[i * 4 + 3] = TRAIL_ALPHA;
  });
  return { trailPositions, trailColors };
}

// ---------------------------------------------------------------------------
// screen projection (hit-test CPU mirror of the shader prelude)
// ---------------------------------------------------------------------------

export type ProjectedCraft = {
  x: number;
  y: number;
  altFt: number | null;
  /** Internal: last-frame stamp for the live cache's mark-and-sweep reuse. */
  frame?: number;
};

function transformVec4(m: ArrayLike<number>, x: number, y: number, z: number, w: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

/**
 * CPU mirror of the vertex prelude for the hit test (never GL round-trips,
 * R6): lng/lat → mercator 0..1 → (globe: unit-sphere pos via the quoted
 * projectToSphere math) → radial lift by elevation·exag/GLOBE_RADIUS →
 * defaultProjectionData.mainMatrix → clipSpaceToPixelsMatrix. Null behind
 * the camera (w ≤ 0) or on non-finite input. Mercator is the flat path:
 * elevation rides z through the matrix (matching projectTileFor3D there).
 *
 * Honesty note (wave 15 review): this mirrors the PURE-globe shader path,
 * NOT the morph blend. While a globe↔fallback morph runs the bundle shades
 * a blend of the two projections (`u_projection_transition` ≤ 0.999), so
 * hit positions can diverge from drawn positions for the ~300 ms of the
 * transition. Accepted: the divergence is transient, and the layer is
 * globe-only — the mirror implements exactly the settled-globe contract.
 */
export function projectCraftToScreen(
  c: Air3dCraft,
  exag: number,
  isGlobe: boolean,
  mainMatrix: ArrayLike<number>,
  clipSpaceToPixels: ArrayLike<number>,
): { x: number; y: number } | null {
  const x = mercatorX(c.lon);
  const y = mercatorY(c.lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const elevation = elevationM(c.altFt, exag);
  let clip: [number, number, number, number];
  if (isGlobe) {
    // Verbatim from the globe shaderPreludeCode (bundle, contracts §1.2).
    const sx = x * Math.PI * 2 + Math.PI;
    const sy = 2 * Math.atan(Math.exp(Math.PI - y * Math.PI * 2)) - Math.PI * 0.5;
    const len = Math.cos(sy);
    const f = 1 + elevation / GLOBE_RADIUS;
    clip = transformVec4(mainMatrix, Math.sin(sx) * len * f, Math.sin(sy) * f, Math.cos(sx) * len * f, 1);
  } else {
    clip = transformVec4(mainMatrix, x, y, elevation, 1);
  }
  const p = transformVec4(clipSpaceToPixels, clip[0], clip[1], clip[2], clip[3]);
  if (!(p[3] > 0)) return null;
  const px = p[0] / p[3];
  const py = p[1] / p[3];
  return Number.isFinite(px) && Number.isFinite(py) ? { x: px, y: py } : null;
}

/**
 * Nearest projected altitude point within radiusPx (inclusive), ground
 * position breaking distance ties (null altitude = ground). Insertion order
 * breaks full ties. Empty cache (pre-first-render) → null.
 */
export function hitTestAir3d(
  px: number,
  py: number,
  projected: ReadonlyMap<string, ProjectedCraft>,
  radiusPx = 24,
): string | null {
  let best: string | null = null;
  let bestD2 = Infinity;
  let bestAlt = 0;
  const r2 = radiusPx * radiusPx;
  for (const [id, p] of projected) {
    const dx = p.x - px;
    const dy = p.y - py;
    const d2 = dx * dx + dy * dy;
    if (d2 > r2) continue;
    const alt = p.altFt ?? 0;
    if (d2 < bestD2 || (d2 === bestD2 && alt < bestAlt)) {
      best = id;
      bestD2 = d2;
      bestAlt = alt;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// GL shell
// ---------------------------------------------------------------------------

/** The map surface the layer touches (maplibre Map satisfies it). */
export type Air3dMap = {
  getImage(name: string): MaybeImage;
  transform?: { clipSpaceToPixelsMatrix?: ArrayLike<number> } & Record<string, unknown>;
};

type ShaderData = { variantName: string; vertexShaderPrelude: string; define: string };
type ProjectionDataLike = {
  mainMatrix: ArrayLike<number>;
  tileMercatorCoords: ArrayLike<number>;
  clippingPlane: ArrayLike<number>;
  projectionTransition: number;
  fallbackMatrix: ArrayLike<number>;
};
type RenderOptions = {
  shaderData: ShaderData;
  defaultProjectionData: ProjectionDataLike;
};

export type Air3dLayer = {
  readonly id: string;
  readonly type: "custom";
  readonly renderingMode: "3d";
  onAdd(map: Air3dMap, gl: WebGL2RenderingContext): void;
  render(gl: WebGL2RenderingContext, options: RenderOptions): void;
  onRemove(map: Air3dMap | null, gl: WebGL2RenderingContext): void;
  setCraft(list: readonly Air3dCraft[]): void;
  /** The selected flight's trail, lifted to its real altitudes. Empty clears. */
  setTrail(points: readonly Air3dTrailPoint[]): void;
  getProjected(): ReadonlyMap<string, ProjectedCraft>;
  dispose(): void;
};

// WebGL2 constants via a numeric enum-free spelling keeps the module honest
// about which values it needs; the painter hands us its own context.
const GL = {
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  DYNAMIC_DRAW: 0x88e8,
  FLOAT: 0x1406,
  LINES: 1,
  LINE_STRIP: 3,
  TRIANGLES: 4,
  TEXTURE0: 0x84c0,
  TEXTURE_2D: 0x0de1,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
} as const;

type ProgramKind = "line" | "quad";
/** Two programs, three VAOs: the lifted trail reuses the line program with
 * its own buffer bindings, so it needs its own VAO. */
type VaoKind = ProgramKind | "trail";

function vertexSource(kind: ProgramKind, shader: ShaderData): string {
  // Explicit attrib locations: the per-kind VAO is built once but its pair
  // must bind correctly under EVERY variant's program — implicit locations are
  // implementation-chosen, layout() qualifiers make them stable by declaration.
  const attrs =
    kind === "line"
      ? "layout(location=0) in vec3 a_pos;\nlayout(location=1) in vec4 a_color;\nout vec4 v_color;\n"
      : "uniform float u_pixel_ratio;\nuniform float u_icon_scale;\nuniform vec2 u_viewport;\n" +
        "layout(location=0) in vec3 a_pos;\nlayout(location=1) in vec2 a_corner;\n" +
        "layout(location=2) in vec2 a_uv;\nlayout(location=3) in vec4 a_color;\nlayout(location=4) in float a_size;\n" +
        "out vec2 v_uv;\nout vec4 v_color;\n";
  const body =
    kind === "line"
      ? "  gl_Position = projectTileFor3D(a_pos.xy, a_pos.z);\n  v_color = a_color;\n"
      : "  vec4 clip = projectTileFor3D(a_pos.xy, a_pos.z);\n" +
        // Billboard in clip space: px offset → NDC needs ×2/viewport, pre-w-div needs ×w.
        "  vec2 offset_px = a_corner * (a_size * u_pixel_ratio * u_icon_scale);\n" +
        "  clip.xy += offset_px * (2.0 / u_viewport) * clip.w;\n" +
        "  gl_Position = clip;\n  v_uv = a_uv;\n  v_color = a_color;\n";
  // The prelude carries no version header (maplibre's is private) — ours, first line.
  return `#version 300 es\n${shader.vertexShaderPrelude}\n${shader.define}\n${attrs}void main() {\n${body}}\n`;
}

function fragmentSource(kind: ProgramKind): string {
  return kind === "line"
    ? "#version 300 es\nprecision mediump float;\nin vec4 v_color;\nout vec4 fragColor;\nvoid main() {\n  fragColor = v_color;\n}\n"
    : "#version 300 es\nprecision mediump float;\nuniform sampler2D u_atlas;\nin vec2 v_uv;\nin vec4 v_color;\nout vec4 fragColor;\nvoid main() {\n  vec4 t = texture(u_atlas, v_uv);\n  float a = t.a * v_color.a;\n  fragColor = vec4(t.rgb * v_color.rgb * a, a);\n}\n";
}

type Program = {
  program: WebGLProgram;
  uniforms: Map<string, WebGLUniformLocation | null>;
  attribs: Map<string, number>;
};

/**
 * The air-3d custom layer. All GL resources are created lazily (first render
 * / onAdd), deleted by onRemove/dispose, and a throwing render self-disables
 * the whole layer with one console.warn (R5 — the motion-tick posture).
 */
export function createAir3dLayer(deps: {
  exag: () => "auto" | number;
  zoom: () => number;
  pixelRatio?: () => number;
  /** The selected trail's color (the kind color — same source as the native
   * flight-trail's feature `color`). Read at rebuild; a trail re-feed always
   * follows a selection change, so a color flip alone can never stale. */
  trailColor?: () => string;
  /** R5 restore hook: fired exactly once from the first throwing render,
   * right after the one log line — the owner tears the layer down. */
  onSelfDisable?: () => void;
}): Air3dLayer {
  let map: Air3dMap | null = null;
  let disposed = false;
  let disabled = false;

  let craft: readonly Air3dCraft[] = [];
  let dataDirty = true;
  let lastExag = Number.NaN;

  // Lifted trail (line program, own VAO): rebuilt only when setTrail moved
  // the data or the exaggeration flipped — the same dirty-flag posture as
  // craft, camera moves cost nothing.
  let trail: readonly Air3dTrailPoint[] = [];
  let trailDirty = false;
  let trailCount = 0;

  // Atlas: rebuilt only at the settled setCraft seam when the referenced
  // name set changed or a previously-missing name has since registered (R2).
  let layout: AtlasLayout | null = null;
  let atlasAttempted: ReadonlySet<string> | null = null;
  let atlasMissing: ReadonlySet<string> = new Set();
  let atlasCheckNeeded = false;
  let atlasDirty = true; // buffers' UVs depend on the atlas
  let emptyWarned = false;

  // Per-variant program cache (R1: morphs flip variantName; every pair is
  // compiled at its variant's first render, never re-shaded after).
  const programs = new Map<string, { line: Program; quad: Program }>();

  let gl: WebGL2RenderingContext | null = null;
  let texture: WebGLTexture | null = null;
  const buffers = new Map<string, WebGLBuffer>();
  const vaos = new Map<VaoKind, WebGLVertexArrayObject>();
  // The hit-test cache is a LIVE map reused across frames (20k craft × 5 Hz
  // must not allocate a Map + an object per craft every frame): entries are
  // mutated in place and a per-entry `frame` stamp marks the survivors;
  // unswept ids (removed craft, points that fell behind the camera) are
  // deleted after each pass. getProjected() hands out this same map.
  let projected = new Map<string, ProjectedCraft>();
  let frame = 0;

  // Spec-exact uniform arrays (Float32List only): Chrome here also accepts
  // Float64Array by value (texture probe, 2026-12-03), so this is insurance
  // against strict-binding browsers/drivers, not a bug fix. Never drop it
  // blindly — maplibre hands fallbackMatrix as Float64Array.
  const f32 = (v: ArrayLike<number>): Float32Array =>
    v instanceof Float32Array ? v : Float32Array.from(v);

  function requireBuffer(name: string): WebGLBuffer {
    let b = buffers.get(name);
    if (!b) {
      b = gl!.createBuffer();
      if (!b) throw new Error(`air3d: createBuffer(${name})`);
      buffers.set(name, b);
    }
    return b;
  }

  function requireVao(kind: VaoKind): WebGLVertexArrayObject {
    let v = vaos.get(kind);
    if (!v) {
      v = gl!.createVertexArray();
      if (!v) throw new Error("air3d: createVertexArray");
      vaos.set(kind, v);
    }
    return v;
  }

  function compile(kind: ProgramKind, shader: ShaderData): Program {
    const g = gl!;
    const vs = g.createShader(GL.VERTEX_SHADER)!;
    g.shaderSource(vs, vertexSource(kind, shader));
    g.compileShader(vs);
    if (!g.getShaderParameter(vs, GL.COMPILE_STATUS)) {
      const log = g.getShaderInfoLog(vs);
      g.deleteShader(vs);
      throw new Error(`air3d vertex shader (${kind}/${shader.variantName}): ${log}`);
    }
    const fs = g.createShader(GL.FRAGMENT_SHADER)!;
    g.shaderSource(fs, fragmentSource(kind));
    g.compileShader(fs);
    if (!g.getShaderParameter(fs, GL.COMPILE_STATUS)) {
      const log = g.getShaderInfoLog(fs);
      g.deleteShader(vs);
      g.deleteShader(fs);
      throw new Error(`air3d fragment shader (${kind}): ${log}`);
    }
    const program = g.createProgram()!;
    g.attachShader(program, vs);
    g.attachShader(program, fs);
    g.linkProgram(program);
    g.deleteShader(vs);
    g.deleteShader(fs);
    if (!g.getProgramParameter(program, GL.LINK_STATUS)) {
      const log = g.getProgramInfoLog(program);
      g.deleteProgram(program);
      throw new Error(`air3d program link (${kind}/${shader.variantName}): ${log}`);
    }
    const uniforms = new Map<string, WebGLUniformLocation | null>();
    for (const name of ["u_projection_matrix", "u_projection_tile_mercator_coords", "u_projection_clipping_plane", "u_projection_transition", "u_projection_fallback_matrix", "u_atlas", "u_pixel_ratio", "u_icon_scale", "u_viewport"]) {
      uniforms.set(name, g.getUniformLocation(program, name));
    }
    const attribs = new Map<string, number>();
    for (const name of ["a_pos", "a_corner", "a_uv", "a_color", "a_size"]) {
      attribs.set(name, g.getAttribLocation(program, name));
    }
    return { program, uniforms, attribs };
  }

  const LINE_ATTRS: [string, number, string][] = [
    ["a_pos", 3, "linePositions"],
    ["a_color", 4, "lineColors"],
  ];
  const TRAIL_ATTRS: [string, number, string][] = [
    ["a_pos", 3, "trailPositions"],
    ["a_color", 4, "trailColors"],
  ];
  const QUAD_ATTRS: [string, number, string][] = [
    ["a_pos", 3, "quadPositions"],
    ["a_corner", 2, "corners"],
    ["a_uv", 2, "quadUvs"],
    ["a_color", 4, "quadColors"],
    ["a_size", 1, "quadSizes"],
  ];

  let lineCount = 0;
  let quadCount = 0;

  function bindAttribs(kind: VaoKind, prog: Program): void {
    const g = gl!;
    g.bindVertexArray(requireVao(kind));
    const attrs = kind === "line" ? LINE_ATTRS : kind === "trail" ? TRAIL_ATTRS : QUAD_ATTRS;
    for (const [attr, size, buf] of attrs) {
      const loc = prog.attribs.get(attr) ?? -1;
      if (loc < 0) continue;
      g.bindBuffer(GL.ARRAY_BUFFER, requireBuffer(buf));
      g.enableVertexAttribArray(loc);
      g.vertexAttribPointer(loc, size, GL.FLOAT, false, 0, 0);
    }
    g.bindVertexArray(null);
  }

  function upload(name: string, values: Float32Array): void {
    const g = gl!;
    g.bindBuffer(GL.ARRAY_BUFFER, requireBuffer(name));
    g.bufferData(GL.ARRAY_BUFFER, values, GL.DYNAMIC_DRAW);
  }

  function rebuildData(exag: number): void {
    const built = buildAir3dBuffers(craft, exag, layout ?? undefined);
    upload("linePositions", built.linePositions);
    upload("lineColors", built.lineColors);
    upload("quadPositions", built.quadPositions);
    upload("quadUvs", built.quadUvs);
    upload("quadColors", built.quadColors);
    upload("quadSizes", built.quadSizes);
    lineCount = built.linePositions.length / 3;
    quadCount = built.quadPositions.length / 3;
    upload("corners", quadCornerData(quadCount));
    dataDirty = false;
    atlasDirty = false;
  }

  function rebuildTrail(exag: number): void {
    const built = buildTrailBuffers(trail, exag, deps.trailColor?.() ?? "#4fc3f7");
    upload("trailPositions", built.trailPositions);
    upload("trailColors", built.trailColors);
    trailCount = built.trailPositions.length / 3;
    trailDirty = false;
  }

  function currentExag(): number {
    const e = deps.exag();
    return e === "auto" ? autoExaggeration(deps.zoom()) : e;
  }

  function ensureAtlas(): void {
    const referenced = new Set(craft.map((c) => c.icon));
    const same =
      atlasAttempted !== null &&
      referenced.size === atlasAttempted.size &&
      [...referenced].every((n) => atlasAttempted!.has(n));
    if (layout && same && atlasMissing.size === 0) return; // settled
    if (layout && same) {
      // Retry only once a missing name has actually registered (cheap probe;
      // registration has no event — the settled seam does).
      const stillMissing = new Set([...atlasMissing].filter((n) => !resolveImageLike(map!.getImage(n))));
      if (stillMissing.size === atlasMissing.size) return;
    }
    layout = layoutAtlas([...referenced], (n) => map!.getImage(n));
    atlasAttempted = referenced;
    atlasMissing = new Set([...referenced].filter((n) => !layout!.uv.has(n)));
    atlasDirty = true;
    // Silent degradation is banned: nothing resolving is a contract break,
    // say it once (the browser once lost every silhouette this way quietly).
    if (referenced.size > 0 && layout.images.length === 0) {
      if (!emptyWarned) {
        emptyWarned = true;
        console.warn(`air3d: icon atlas resolved no rasters for ${referenced.size} icon names — silhouettes hidden`);
      }
    } else {
      emptyWarned = false;
    }
    uploadAtlas();
  }

  function uploadAtlas(): void {
    const g = gl!;
    if (!texture) return;
    g.bindTexture(GL.TEXTURE_2D, texture);
    g.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false); // UV math flips v ourselves
    g.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); // shader premultiplies
    g.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, layout!.size, layout!.size, 0, GL.RGBA, GL.UNSIGNED_BYTE, null);
    for (const img of layout!.images) {
      if (!img.source.data) continue;
      g.texSubImage2D(GL.TEXTURE_2D, 0, img.x, img.y, img.width, img.height, GL.RGBA, GL.UNSIGNED_BYTE, img.source.data as Uint8Array);
    }
  }

  function bindProjection(prog: Program, pd: ProjectionDataLike): void {
    const g = gl!;
    const bind = (name: string, fn: (loc: WebGLUniformLocation | null) => void) => {
      const loc = prog.uniforms.get(name);
      if (loc) fn(loc);
    };
    // Float32Array conversion: the spec admits only Float32List and 5.24.1
    // hands fallbackMatrix as Float64Array (see the f32() note). Chrome
    // tolerates it by value; the copy is spec-exactness insurance.
    bind("u_projection_matrix", (l) => g.uniformMatrix4fv(l, false, f32(pd.mainMatrix)));
    bind("u_projection_fallback_matrix", (l) => g.uniformMatrix4fv(l, false, f32(pd.fallbackMatrix)));
    bind("u_projection_tile_mercator_coords", (l) => g.uniform4fv(l, f32(pd.tileMercatorCoords)));
    bind("u_projection_clipping_plane", (l) => g.uniform4fv(l, f32(pd.clippingPlane)));
    bind("u_projection_transition", (l) => g.uniform1f(l, pd.projectionTransition));
  }

  function iconScaleAt(zoom: number): number {
    // Mirrors craft-icons' icon-size interpolation 0.5@z0 → 1.1@z9 (layers.ts).
    return 0.5 + (Math.min(Math.max(zoom, 0), 9) / 9) * 0.6;
  }

  function doRender(g: WebGL2RenderingContext, options: RenderOptions): void {
    const variant = options.shaderData.variantName;
    let pair = programs.get(variant);
    if (!pair) {
      pair = { line: compile("line", options.shaderData), quad: compile("quad", options.shaderData) };
      programs.set(variant, pair);
      bindAttribs("line", pair.line);
      bindAttribs("trail", pair.line); // the lifted trail rides the line program
      bindAttribs("quad", pair.quad);
    }
    const exag = currentExag();
    if (!layout || atlasCheckNeeded) ensureAtlas();
    atlasCheckNeeded = false;
    if (dataDirty || atlasDirty || exag !== lastExag) rebuildData(exag);
    if (trailDirty || (trail.length > 0 && exag !== lastExag)) rebuildTrail(exag);
    lastExag = exag;
    const pd = options.defaultProjectionData;

    g.activeTexture(GL.TEXTURE0);
    g.bindTexture(GL.TEXTURE_2D, texture);

    // Icons atop leader lines (user ruling 2026-12-02): under the painter's
    // 3D depth the leader lines would WRITE depth, so every icon drawn
    // after a nearer line fails LEQUAL and gets cut by the line — own-
    // endpoint speckle and foreground lines slicing background silhouettes.
    // Lines still depth-TEST (the globe prepass and walls keep occluding
    // them); they just never occlude the icons. The mask is restored even
    // when the draw throws — the painter caches depth state, so a leaked
    // false would silently disable depth for every later layer.
    g.depthMask(false);
    try {
      g.useProgram(pair.line.program);
      bindProjection(pair.line, pd);
      g.lineWidth(1.5);
      g.bindVertexArray(vaos.get("line") ?? null);
      if (lineCount > 0) g.drawArrays(GL.LINES, 0, lineCount);
      // Lifted trail after the leader lines, before the icons: same depth
      // rule (depth-TEST, never WRITE) so it can occlude nothing either.
      if (trailCount >= 2) {
        g.bindVertexArray(vaos.get("trail") ?? null);
        g.drawArrays(GL.LINE_STRIP, 0, trailCount);
      }
    } finally {
      g.depthMask(true);
    }

    g.useProgram(pair.quad.program);
    bindProjection(pair.quad, pd);
    const u = pair.quad.uniforms;
    if (u.get("u_atlas")) g.uniform1i(u.get("u_atlas")!, 0);
    if (u.get("u_pixel_ratio")) g.uniform1f(u.get("u_pixel_ratio")!, deps.pixelRatio?.() ?? 1);
    if (u.get("u_icon_scale")) g.uniform1f(u.get("u_icon_scale")!, iconScaleAt(deps.zoom()));
    if (u.get("u_viewport")) g.uniform2f(u.get("u_viewport")!, g.drawingBufferWidth, g.drawingBufferHeight);
    g.bindVertexArray(vaos.get("quad") ?? null);
    if (quadCount > 0) g.drawArrays(GL.TRIANGLES, 0, quadCount);
    g.bindVertexArray(null);

    rebuildProjected(variant, pd, exag);
  }

  function rebuildProjected(variant: string, pd: ProjectionDataLike, exag: number): void {
    // Pure-globe CPU mirror per projectCraftToScreen's honesty note: during
    // the globe↔fallback morph the drawn positions blend, so these can
    // transiently diverge (~300 ms, accepted).
    frame++;
    const c2p = map?.transform?.clipSpaceToPixelsMatrix;
    if (!c2p) {
      projected.clear();
      return;
    }
    const isGlobe = variant === "globe";
    for (const c of craft) {
      const p = projectCraftToScreen(c, exag, isGlobe, pd.mainMatrix, c2p);
      if (!p) continue;
      let e = projected.get(c.id);
      if (e) {
        e.x = p.x;
        e.y = p.y;
        e.altFt = c.altFt;
      } else {
        e = { x: p.x, y: p.y, altFt: c.altFt };
        projected.set(c.id, e);
      }
      e.frame = frame;
    }
    for (const [id, e] of projected) if (e.frame !== frame) projected.delete(id);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (!gl) return;
    for (const pair of programs.values()) {
      gl.deleteProgram(pair.line.program);
      gl.deleteProgram(pair.quad.program);
    }
    programs.clear();
    for (const b of buffers.values()) gl.deleteBuffer(b);
    buffers.clear();
    for (const v of vaos.values()) gl.deleteVertexArray(v);
    vaos.clear();
    if (texture) gl.deleteTexture(texture);
    texture = null;
    projected.clear();
  }

  return {
    id: AIR3D_LAYER_ID,
    type: "custom",
    renderingMode: "3d",

    onAdd(m: Air3dMap, context: WebGL2RenderingContext): void {
      map = m;
      gl = context;
      // Objects only — no shaders, no uploads, no dep reads until first render.
      texture = context.createTexture();
      context.bindTexture(GL.TEXTURE_2D, texture);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.LINEAR);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE);
      for (const name of ["linePositions", "lineColors", "trailPositions", "trailColors", "quadPositions", "quadUvs", "quadColors", "quadSizes", "corners"]) {
        requireBuffer(name);
      }
      requireVao("line");
      requireVao("trail");
      requireVao("quad");
    },

    render(context: WebGL2RenderingContext, options: RenderOptions): void {
      if (disposed || disabled) return;
      try {
        doRender(context, options);
      } catch (err) {
        disabled = true; // R5: one log, then a silent nothing-layer
        console.warn("air-3d: render failed, 3D altitude view disabled", err);
        deps.onSelfDisable?.(); // once: `disabled` short-circuits every later frame
      }
    },

    onRemove(): void {
      dispose();
    },

    setCraft(list: readonly Air3dCraft[]): void {
      craft = list;
      dataDirty = true;
      atlasCheckNeeded = true;
    },

    setTrail(points: readonly Air3dTrailPoint[]): void {
      trail = points;
      trailDirty = true;
    },

    getProjected(): ReadonlyMap<string, ProjectedCraft> {
      return projected;
    },

    dispose,
  };
}
