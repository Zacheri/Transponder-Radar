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

import type { Air3dKernel } from "./air3d-kernel";
import { WORLD_ICON_ANCHOR_MULT, WORLD_ICON_ANCHOR_ZOOM } from "./layers.js";
import { airframeFor } from "../../shared/airframes.js";
import { buildAirframe, type AirframeMesh } from "../../shared/airframes-gen.js";
import { airframeKeyFromIcon } from "../../shared/craft.js";

export const AIR3D_LAYER_ID = "air-3d";
export const FT_TO_M = 0.3048;
/** Same constant the globe shader prelude defines (GLOBE_RADIUS). */
export const GLOBE_RADIUS = 6371008.8;
/** Knots → m/s and ft/min → m/s (attitude math is SI; ADS-B feeds knots/fpm). */
const KT_TO_MS = 0.514444;
const FPM_TO_MS = 0.00508;
const G_STD = 9.80665;
/** Attitude clamps (ADS-B noise guard, orientation wave). */
export const MAX_BANK_DEG = 60;
export const MAX_PITCH_DEG = 45;

/** One air craft as the 3D layer consumes it. altFt is FEET end-to-end (R6). */
export type Air3dCraft = {
  id: string;
  lon: number;
  lat: number;
  altFt: number | null;
  icon: string;
  color: string;
  /**
   * Attitude sources (orientation wave) — all OPTIONAL so legacy callers and
   * 5-field fixtures compile and render exactly nose-up as before.
   * headingK = true track (deg, ADS-B true_track), speedKt = ground speed
   * (knots), vRateFpm = vertical rate (ft/min). ADS-B carries no roll: bank
   * comes from the layer's turn tracker.
   */
  headingK?: number | null;
  speedKt?: number | null;
  vRateFpm?: number | null;
};

// ---------------------------------------------------------------------------
// auto exaggeration (R7)
// ---------------------------------------------------------------------------

const FL350_FT = 35000;
const TARGET_PX = 40;

/**
 * Exaggeration that draws FL350 at ≈40 screen px at `zoom`, capped at 20×.
 * World-space math: at zoom z the sphere circumference (2π·GLOBE_RADIUS m)
 * spans 2^(z+8) px at the equator, so pxPerMeter = 2^(z+8) / (2πR) — the
 * spherical-mercator metersPerPixel (156543.03392·cos(lat)/2^zoom) at lat 0
 * with the globe radius substituted for WGS84's. Foreshortening away from the
 * equator/center is honestly ignored: this sets a scale, not a measurement.
 *
 * Fix wave 22: the floor was 1, so past the zoom where true FL350 scale
 * exceeds 40 px (~z9.2) the drawn lift grew as 2^zoom with no cap — zooming
 * on an aircraft sent its leader line and icon thousands of px off the top of
 * the screen (the exact "raises the line off-screen" report). Auto now rides
 * BELOW 1 there (an altitude *compression*, the mirror of the low-zoom
 * stretch): the lift keeps targeting ≈40 px at every zoom. The 20× cap stays
 * to bound low-zoom distortion. Manual mode keeps its literal 1–20 wish.
 */
export function autoExaggeration(zoom: number): number {
  const pxPerMeter = 2 ** (zoom + 8) / (2 * Math.PI * GLOBE_RADIUS);
  const truePx = FL350_FT * FT_TO_M * pxPerMeter;
  return Math.min(20, TARGET_PX / truePx);
}

// ---------------------------------------------------------------------------
// attitude (orientation wave): yaw = ADS-B heading, pitch = flight-path
// angle, roll = coordinated-turn bank from the layer's turn tracker.
// ---------------------------------------------------------------------------

const clampDeg = (v: number, limit: number): number => Math.min(limit, Math.max(-limit, v));

/**
 * Body→local-frame rotation as a 3×3 in column-major order (array index
 * c*3+a = world component a of object axis c): column 0 = right wing
 * (object +X), column 1 = nose (object +Y, also the icon's object-up),
 * column 2 = aircraft up. Local frame: x = east, y = north, z = up.
 * Applied yaw (clockwise from north about up) → pitch (nose-up about the
 * body's right axis) → roll (right wing down about the body's nose axis):
 * the nose column is the closed-form flight vector (cosγ·sinψ, cosγ·cosψ,
 * sinγ) and zero attitude maps (±1,±1) exactly onto (±east, ±north) —
 * the legacy nose-up quad, unchanged.
 */
export function attitudeMatrix(yawDeg: number, pitchDeg: number, rollDeg: number): Float64Array {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const r = (rollDeg * Math.PI) / 180;
  const [cy, sy] = [Math.cos(y), Math.sin(y)];
  const [cp, sp] = [Math.cos(p), Math.sin(p)];
  const [cr, sr] = [Math.cos(r), Math.sin(r)];
  // Rz(yaw)·Rx(pitch)·Ry(roll) expanded, columns = images of (right, nose, up).
  return new Float64Array([
    cy * cr + sy * sp * sr, -sy * cr + cy * sp * sr, -cp * sr,
    sy * cp, cy * cp, sp,
    cy * sr - sy * sp * cr, -sy * sr - cy * sp * cr, cp * cr,
  ]);
}

/**
 * Flight-path angle γ (deg) from vertical rate (ft/min) and ground speed
 * (knots): γ = atan2(vs, v). Clamped ±45° — ADS-B vertical-rate noise on
 * level flight is common and a wild γ reads as a nose-diving silhouette.
 * Absent/stalled (speed ≤ 0) or non-finite → 0 (nose-up fallback).
 */
export function flightPathAngle(vRateFpm: number | null | undefined, speedKt: number | null | undefined): number {
  if (vRateFpm == null || speedKt == null) return 0;
  if (!Number.isFinite(vRateFpm) || !Number.isFinite(speedKt) || speedKt <= 0) return 0;
  const gamma = (Math.atan2(vRateFpm * FPM_TO_MS, speedKt * KT_TO_MS) * 180) / Math.PI;
  return clampDeg(gamma, MAX_PITCH_DEG);
}

/**
 * Coordinated-turn bank φ (deg) from turn rate ω (deg/s) and ground speed
 * (knots): φ = atan(ω·v/g). Clamped ±60°. Standard-rate turn (3°/s) at
 * 120 kt → 18.2° (hand-checked against atan(ωv/g) and the FAA rule of thumb).
 * Any missing/non-finite sample → 0 (wings level).
 */
export function bankFromTurnRate(turnDegPerSec: number, speedKt: number | null | undefined, dtMs: number | null | undefined): number {
  if (speedKt == null || dtMs == null) return 0;
  if (!Number.isFinite(turnDegPerSec) || !Number.isFinite(speedKt) || !Number.isFinite(dtMs) || speedKt <= 0 || dtMs <= 0) return 0;
  const omega = (turnDegPerSec * Math.PI) / 180; // rad/s
  const bank = (Math.atan((omega * speedKt * KT_TO_MS) / G_STD) * 180) / Math.PI;
  return clampDeg(bank, MAX_BANK_DEG);
}

const TURN_STALE_MS = 60_000; // entries older than this are forgotten
const TURN_DECAY_MS = 30_000; // bank half-lives toward 0 while updates stop
const TURN_GLITCH_DEG = 90; // |Δheading| beyond this between frames = glitch
// EMA weight on the NEW sample for the orientation-spam fix: 0.3 lets a
// sustained turn/climb converge in ~5 frames while damping per-frame sign
// flips (the raw Δheading / vertical-rate jitter that flickered bank & pitch).
export const BANK_RATE_EMA_ALPHA = 0.3;
export const PITCH_EMA_ALPHA = 0.3;

export type TurnTracker = {
  /** Record one frame's heading (deg). Absent/non-finite heading leaves the
   * entry untouched (its decay clock still runs via bankDeg). */
  update(id: string, headingDeg: number | null | undefined, speedKt: number | null | undefined, nowMs: number): void;
  /** Current bank (deg) for `id` at `nowMs`, decayed for staleness; entries
   * older than ~60 s answer 0 and are dropped on the next sweep. */
  bankDeg(id: string, nowMs?: number): number;
  /** Drop entries stale at `nowMs` (the layer sweeps the ids it lost). */
  prune(nowMs: number, liveIds: Iterable<string>): void;
  size(): number;
};

/**
 * Per-craft turn-rate history for bank estimation. The layer owns one
 * instance (reset on dispose): bank needs Δheading/Δt across successive
 * setCraft frames, which the poller does not carry. Glitch policy: a frame
 * gap over 15 s or a |Δheading| over 90° resets the entry to a first
 * sighting (never trust a heading teleport as a turn).
 */
export function createTurnTracker(): TurnTracker {
  type Entry = { h: number | null; tMs: number; rateDps: number; speedKt: number | null };
  const entries = new Map<string, Entry>();

  function update(id: string, headingDeg: number | null | undefined, speedKt: number | null | undefined, nowMs: number): void {
    if (headingDeg == null || !Number.isFinite(headingDeg)) return;
    const h = ((headingDeg % 360) + 360) % 360;
    const e = entries.get(id);
    if (!e || e.h == null || nowMs - e.tMs > 15_000) {
      entries.set(id, { h, tMs: nowMs, rateDps: 0, speedKt: speedKt ?? null });
      return;
    }
    let d = h - e.h;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    const dt = nowMs - e.tMs;
    if (dt <= 0) return; // same-frame duplicate (rebuild churn): keep history
    e.h = h;
    e.tMs = nowMs;
    e.speedKt = speedKt ?? null;
    if (Math.abs(d) > TURN_GLITCH_DEG) {
      // Glitch (heading teleport): history resets to a first sighting —
      // bank answers 0 until a NEW turn is measured from here.
      e.h = null;
      e.rateDps = 0;
      return;
    }
    // EMA on the measured turn rate (orientation-spam fix): a per-frame
    // Δheading from noisy ADS-B track flips sign frame to frame, and the raw
    // rate drove a flickering bank. Smoothing the rate (not the heading, which
    // stays true track) damps the sign flips while letting a real sustained
    // turn converge within a few samples. The wrap above keeps 359→1 a +2°.
    const measured = d / (dt / 1000);
    e.rateDps += BANK_RATE_EMA_ALPHA * (measured - e.rateDps);
  }

  function bankDeg(id: string, nowMs: number = Date.now()): number {
    const e = entries.get(id);
    if (!e || e.rateDps === 0 || e.speedKt == null) return 0;
    const age = nowMs - e.tMs;
    if (age > TURN_STALE_MS) return 0;
    const bank = bankFromTurnRate(e.rateDps, e.speedKt, 1000);
    // Exponential decay: a craft that stops reporting straightens out.
    return bank * Math.exp(-Math.max(0, age) / TURN_DECAY_MS);
  }

  function prune(nowMs: number, liveIds: Iterable<string>): void {
    const live = new Set(liveIds);
    for (const id of [...entries.keys()]) {
      const e = entries.get(id)!;
      if (!live.has(id) || nowMs - e.tMs > TURN_STALE_MS) entries.delete(id);
    }
  }

  return { update, bankDeg, prune, size: () => entries.size };
}

/**
 * Per-craft pitch smoother (orientation-spam fix). Vertical rate is one of
 * the noisiest ADS-B fields — on level flight it flickers ±hundreds of ft/min,
 * and the raw flight-path angle read that as a silhouette nodding nose-up/
 * down every frame. This EMAs the per-craft pitch across successive setCraft
 * frames (alpha PITCH_EMA_ALPHA), so a real sustained climb converges in a few
 * samples while flicker is damped. First sighting seeds at the raw value (no
 * slew-in from 0). Heading is NOT here — it stays true track, pass-through.
 */
export type PitchSmoother = {
  /** Feed one frame's raw flight-path angle; returns the smoothed value. */
  smooth(id: string, rawDeg: number): number;
  /** Forget every craft no longer on the map (call once per rebuild frame). */
  prune(live: Iterable<string>): void;
  reset(): void;
  size(): number;
};

export function createPitchSmoother(): PitchSmoother {
  const smoothed = new Map<string, number>();
  function smooth(id: string, rawDeg: number): number {
    if (!Number.isFinite(rawDeg)) return 0;
    const prev = smoothed.get(id);
    const next = prev === undefined ? rawDeg : prev + PITCH_EMA_ALPHA * (rawDeg - prev);
    smoothed.set(id, next);
    return next;
  }
  function prune(live: Iterable<string>): void {
    const keep = live instanceof Set ? (live as Set<string>) : new Set(live);
    for (const k of smoothed.keys()) if (!keep.has(k)) smoothed.delete(k);
  }
  return { smooth, prune, reset: () => smoothed.clear(), size: () => smoothed.size };
}

/**
 * World meters per CSS px at `zoom` on a sphere of GLOBE_RADIUS (the globe's
 * own scale, not WGS84 mercator): the world is 2πR meters over 256·2^z CSS
 * px. Corner meters = CSS-px size × this, so an icon keeps its intended
 * on-screen size at every zoom and DPR (device pixels only sample more of it).
 * The CPU mirror of the shader's world span.
 */
export function worldMetersPerPx(zoom: number): number {
  return (2 * Math.PI * GLOBE_RADIUS) / (256 * 2 ** zoom);
}

// ---------------------------------------------------------------------------
// wave 25 — placement, LOD, mesh geometry (globe mesh pass)
// ---------------------------------------------------------------------------

/** Where the layer places air: on the globe surface (top-down, pitch/roll
 *  identity) or lifted by altitude (the wave-15 mode). The wiring is the sole
 *  writer; every consumer inside the layer reads the effective value. */
export type Air3dPlacement = "surface" | "altitude";

/** Screen size (CSS px, after the icon-size curve AND the UI icon scale)
 *  below which the mesh pass hands a craft to the raster-quad path — at
 *  silhouette sizes a mesh and its raster read identically, and the raster
 *  is the cheaper draw. Boundary is inclusive to MESH (>= reads "mesh"). */
// Mesh only above ~36 screen px: below that the fin/bridge plates project
// under ~1.5 px at oblique attitudes and the empennage reads as fragments
// detached from the fuselage (2026-12-18 user crops). The raster plan-art
// half is one connected 2D silhouette — connected under ANY projection.
export const MESH_LOD_PX = 36;

/** LOD decision (pure): "mesh" at or above the threshold, "raster" below. */
export function airMeshLOD(iconPx: number): "mesh" | "raster" {
  return iconPx >= MESH_LOD_PX ? "mesh" : "raster";
}

/** The airframe-table key a mesh icon value names: strips the color keying
 *  (`@hex`) and every namespace (`af:`, legacy `pw:`/…), so one mesh serves
 *  every color — color travels per instance. */
export function meshKeyFor(icon: string): string {
  return airframeKeyFromIcon(icon.split("@")[0]);
}

/** Per-airframe mesh geometry (flat-shaded triangle soup: positions, unit
 *  normals, identity indices — meters, nose +Y, up +Z): the airframe table
 *  entry drives construction and a missing spec caches as a permanent miss
 *  (that craft draws on the raster path). The GPU copy is normalized to a
 *  unit max half-extent and scaled per instance; module-level because the
 *  generator is pure and page-stable. */
const meshGeomCache = new Map<string, AirframeMesh | null>();
export function meshGeometry(key: string): AirframeMesh | null {
  const cached = meshGeomCache.get(key);
  if (cached !== undefined) return cached;
  const spec = airframeFor(key);
  const geom = spec ? buildAirframe(spec).mesh : null;
  meshGeomCache.set(key, geom);
  return geom;
}

/** Floats per instance row: position(3) + attitude basis (9, column-major)
 *  + color rgb(3) + world half-span in meters (1). */
export const MESH_INSTANCE_ROWS = 16;

/** Compose one instance row: [x, y, z, m0..m8, r, g, b, halfM] with
 *  (x, y) mercator 0..1, z the placed elevation in meters and m the
 *  body→local-ENU basis (attitudeMatrix). */
export function meshInstanceRow(
  out: Float32Array,
  offset: number,
  x: number,
  y: number,
  z: number,
  m: ArrayLike<number>,
  rgb: readonly [number, number, number],
  halfMeters: number,
): void {
  out[offset] = x;
  out[offset + 1] = y;
  out[offset + 2] = z;
  for (let i = 0; i < 9; i++) out[offset + 3 + i] = m[i];
  out[offset + 12] = rgb[0];
  out[offset + 13] = rgb[1];
  out[offset + 14] = rgb[2];
  out[offset + 15] = halfMeters;
}

/** Interleave + normalize one airframe mesh for the GPU: per-VERTEX
 *  [pos×3, normal×3] at the MESH_STATIC_ATTRS stride (24 B), positions
 *  scaled so the longest half-extent is 1 (the instance's i_half then IS
 *  the world half-span, matching the raster quad's extent at the same
 *  size). Triangle soup (indices is the identity); normals are welded-smooth
 *  at render time (weldNormals) so flat facets do not band at magnification
 *  — the vertex program rotates normals with the attitude basis. The pre-fix
 *  component-wise interleave made the VAO read (px, nx, py) per vertex:
 *  the length axis landed on the up axis and every face collapsed to a
 *  line in top-down view — the stick/sliver artifacts (2026-12-17). */
export function meshStaticData(geom: AirframeMesh): Float32Array {
  const p = geom.positions;
  const n = geom.normals;
  let maxHalf = 0;
  for (let i = 0; i < p.length; i++) maxHalf = Math.max(maxHalf, Math.abs(p[i]));
  const s = maxHalf > 0 ? 1 / maxHalf : 1;
  // Smooth shading from flat face normals: the generator emits a triangle
  // soup with one normal per face, so an 8-facet fuselage tube bands into
  // lattice lines once a facet strip is a couple of screen px (200% icon
  // scale at z7+). Welding coincident vertices and averaging their face
  // normals in the renderer (NOT the generator — the wasm parity suite
  // compares generator output bit-exact) turns the tube into a continuous
  // gradient without touching positions or the parity contract.
  const smooth = weldNormals(p, n);
  const out = new Float32Array(p.length * 2);
  for (let v = 0; v < p.length; v += 3) {
    const o = v * 2;
    out[o] = p[v] * s;
    out[o + 1] = p[v + 1] * s;
    out[o + 2] = p[v + 2] * s;
    out[o + 3] = smooth[v];
    out[o + 4] = smooth[v + 1];
    out[o + 5] = smooth[v + 2];
  }
  return out;
}

/** Per-vertex averaged normals for coincident soup vertices (weld key =
 *  position rounded to 1e-6 m). A degenerate average (hard-edge vertex
 *  whose neighbours cancel) falls back to its own face normal. */
export function weldNormals(
  positions: Float32Array | number[],
  normals: Float32Array | number[],
): Float32Array {
  const count = positions.length / 3;
  const sums = new Map<string, [number, number, number]>();
  const keyOf = (v: number): string => {
    const x = Math.round(positions[v * 3] * 1e6);
    const y = Math.round(positions[v * 3 + 1] * 1e6);
    const z = Math.round(positions[v * 3 + 2] * 1e6);
    return `${x},${y},${z}`;
  };
  for (let v = 0; v < count; v++) {
    const k = keyOf(v);
    const acc = sums.get(k);
    if (acc) {
      acc[0] += normals[v * 3];
      acc[1] += normals[v * 3 + 1];
      acc[2] += normals[v * 3 + 2];
    } else {
      sums.set(k, [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]]);
    }
  }
  const out = new Float32Array(positions.length);
  for (let v = 0; v < count; v++) {
    const acc = sums.get(keyOf(v))!;
    const len = Math.hypot(acc[0], acc[1], acc[2]);
    if (len > 1e-9) {
      out[v * 3] = acc[0] / len;
      out[v * 3 + 1] = acc[1] / len;
      out[v * 3 + 2] = acc[2] / len;
    } else {
      out[v * 3] = normals[v * 3];
      out[v * 3 + 1] = normals[v * 3 + 1];
      out[v * 3 + 2] = normals[v * 3 + 2];
    }
  }
  return out;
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
  quadPositions: Float32Array; // (x, y, elevation m) × 6 per quad — PER-CORNER, attitude-oriented
  quadUvs: Float32Array; // (u, v) × 6 per quad
  quadColors: Float32Array; // rgba × 6 per quad
};

const LINE_ALPHA = 0.7;
// Matches the native flight-trail layer's line-opacity (trackLayers.ts).
const TRAIL_ALPHA = 0.9;
/** Registered rasters are all addImage({pixelRatio: 2}) — half of that is CSS px. */
export const RASTER_PIXEL_RATIO = 2;

/** "#rgb"/"#rrggbb" → [r,g,b] 0..1; garbage → black (visible, never invisible). */
export function parseHex(hex: string): [number, number, number] {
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
 * Corner (sx, sy) signs per quad vertex (2 triangles): BL, BR, TR, BL, TR, TL
 * in (right, object-up). Object axes: +X right wing, +Y nose (the art's
 * nose-up = object-up), +Z aircraft up.
 */
const CORNER_SIGNS = [-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1];

export type Air3dBuildOpts = {
  /** World meters per CSS px (nominal span — the fallback). Absent → 0:
   * zero corner spread — the legacy billboard-era bake where every vertex
   * sat at the craft center (attitude-free unit fixtures pin this). */
  metersPerPx?: number;
  /** The globe camera's REAL meters-per-px at a craft (cameraMetersPerPx).
   * When present it wins per craft, so an icon keeps its intended on-screen
   * size at any zoom/latitude/DPR; falls back to `metersPerPx` when it
   * projects off-screen. This is what the constant-`metersPerPx` bake got
   * wrong — the perspective globe is not the nominal 256·2^z span. Receives
   * the bake's pre-computed base projection (`projectBase`): null means the
   * craft does not project at all (far side) and the probe must skip. */
  cameraMetersPerPx?: (c: Air3dCraft, base?: { x: number; y: number } | null) => number | null;
  /** Base screen projection of the craft position (the shader mirror), run
   * FIRST per craft so a far-side (w ≤ 0) craft skips the probe extras — it
   * could only have returned null, i.e. the nominal fallback, anyway.
   * Omitted → the probe projects its own base and nothing is culled. */
  projectBase?: (c: Air3dCraft) => { x: number; y: number } | null;
  /** The layer's turn tracker (bank, deg, for this craft id). Absent → 0. */
  turnBank?: (id: string) => number;
  /** Smoothed pitch (deg) for a craft — the layer's EMA store over the raw
   * flight-path angle (orientation-spam fix). Absent → `flightPathAngle(c)`. */
  pitchDeg?: (c: Air3dCraft) => number;
};

/**
 * Craft list + exaggeration → typed-array draw data. World 0..1 mercator xy,
 * elevation in FEET-converted meters already scaled by `exag` (R6: the
 * feet→meters conversion happens only here and in the hit-test mirror).
 * A null altitude is a ground craft: 0-length stub, quad at elevation 0,
 * never skipped. `atlas` omitted → no quads (lines only); an icon name with
 * no atlas cell drops its quad but keeps its line.
 *
 * Orientation wave: quad corners are PER-CORNER world positions, rotated
 * into the local ENU frame at the craft by attitudeMatrix(yaw, pitch, roll)
 * — no clip-space billboard. The mercator sphere is conformal, so the local
 * east/north meter→mercator scale is isotropic (sec lat / 2πR) and object
 * rotations survive the projection angle-true; the y sign mirrors (mercator
 * y grows south). Each corner's elevation is the frame-computed value clamped
 * to ≥ 0: at low altitude a pitched/rolled wing would otherwise sink through
 * the ground — with the clamp, wings bend UP at the surface instead. The
 * float32 positions bake world-absolute corners, so corner offsets shrink
 * under the float32 ulp (~1 px screen) only past zoom ~20 — noted, accepted
 * (leader lines and the trail bake the same layout).
 */
export function buildAir3dBuffers(
  list: readonly Air3dCraft[],
  exag: number,
  atlas?: Pick<AtlasLayout, "size" | "uv">,
  opts?: Air3dBuildOpts,
): Air3dBuffers {
  const linePositions = new Float32Array(list.length * 6);
  const lineColors = new Float32Array(list.length * 8);
  const quaded = atlas ? list.filter((c) => atlas.uv.has(c.icon)) : [];
  const quadPositions = new Float32Array(quaded.length * 18);
  const quadUvs = new Float32Array(quaded.length * 12);
  const quadColors = new Float32Array(quaded.length * 24);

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

  const mpp = opts?.metersPerPx ?? 0;
  let qp = 0;
  let qu = 0;
  let qc = 0;
  for (const c of quaded) {
    const uv = atlas!.uv.get(c.icon)!;
    const x = mercatorX(c.lon);
    const y = mercatorY(c.lat);
    const z = elevationM(c.altFt, exag);
    // Perf wave: the base projection runs FIRST — a craft that does not
    // project (far side, w ≤ 0) could only probe to null, i.e. the nominal
    // fallback, so it hands the null to the probe (which counts the cull)
    // and skips the probe extras.
    const base = opts?.projectBase ? opts.projectBase(c) : undefined;
    // Attitude: yaw = true track (absent → 0, nose-up = the legacy quad),
    // pitch = flight-path angle (smoothed by the layer's store when present),
    // roll = tracker bank (0 without history).
    const gamma = opts?.pitchDeg ? opts.pitchDeg(c) : flightPathAngle(c.vRateFpm, c.speedKt);
    const bank = opts?.turnBank?.(c.id) ?? 0;
    const m = attitudeMatrix(c.headingK ?? 0, gamma, bank);
    // Isotropic mercator scale at this latitude (conformal; poles clamped).
    const latRad = (Math.min(85.05, Math.max(-85.05, c.lat)) * Math.PI) / 180;
    const k = 1 / (2 * Math.PI * GLOBE_RADIUS * Math.max(1e-6, Math.cos(latRad)));
    // Per-craft camera scale (true on-screen size) or the nominal fallback.
    const cMpp = opts?.cameraMetersPerPx ? opts.cameraMetersPerPx(c, base) ?? mpp : mpp;
    const halfM = ((uv.w * atlas!.size) / RASTER_PIXEL_RATIO / 2) * cMpp;
    // No UNPACK_FLIP_Y on atlas upload: image-bottom carries the larger v.
    const u0 = uv.x;
    const u1 = uv.x + uv.w;
    const vTop = uv.y;
    const vBottom = uv.y + uv.h;
    const uvs = [u0, vBottom, u1, vBottom, u1, vTop, u0, vBottom, u1, vTop, u0, vTop];
    const [r, g, b] = parseHex(c.color);
    for (let v = 0; v < 6; v++) {
      const oR = CORNER_SIGNS[v * 2] * halfM; // object right (wing) meters
      const oF = CORNER_SIGNS[v * 2 + 1] * halfM; // object fwd (nose) meters
      const east = m[0] * oR + m[3] * oF;
      const north = m[1] * oR + m[4] * oF;
      const up = m[2] * oR + m[5] * oF;
      quadPositions[qp++] = x + east * k;
      quadPositions[qp++] = y - north * k; // mercator y grows south
      quadPositions[qp++] = Math.max(0, z + up); // ground clip: wings bend up
      quadUvs[qu++] = uvs[v * 2];
      quadUvs[qu++] = uvs[v * 2 + 1];
      quadColors[qc++] = r;
      quadColors[qc++] = g;
      quadColors[qc++] = b;
      quadColors[qc++] = 1;
    }
  }
  return { linePositions, lineColors, quadPositions, quadUvs, quadColors };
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
 * The globe camera's REAL world meters per screen CSS px at a craft — the
 * ground truth for baking a constant-on-screen-size icon. `worldMetersPerPx`
 * (the nominal 2πR / 256·2^z span) is NOT it: the perspective globe renders
 * the sphere larger than that span, and grows it further with zoom, so baking
 * from the nominal span draws icons 2.4×-3.8× too large and zoom-dependent
 * (the "random sizes, most too large, different than 2D" symptom). This
 * measures the actual span by projecting a hair of longitude through the SAME
 * matrices the shader uses and dividing by the ground arc it spans — so the
 * icon matches the 2D craft-icons curve at every zoom, latitude and DPR, and
 * never scales with the altitude exaggeration. Null when the craft or its
 * probe projects off-screen/behind the camera (caller falls back to nominal).
 */
export function cameraMetersPerPx(
  c: Air3dCraft,
  exag: number,
  isGlobe: boolean,
  mainMatrix: ArrayLike<number>,
  clipSpaceToPixels: ArrayLike<number>,
  /** Pre-computed base projection (the bake shares its cull projection with
   * the probe). Absent → project here, as before. */
  base?: { x: number; y: number } | null,
): number | null {
  if (!Number.isFinite(c.lon) || !Number.isFinite(c.lat)) return null;
  const latRad = (Math.min(85.05, Math.max(-85.05, c.lat)) * Math.PI) / 180;
  const dl = 0.0005; // deg — sub-pixel at every zoom, but a stable ground arc
  const dEast = dl * (Math.PI / 180) * GLOBE_RADIUS * Math.cos(latRad); // arc along the parallel
  const dNorth = dl * (Math.PI / 180) * GLOBE_RADIUS; // arc along the meridian
  const origin = base !== undefined ? base : projectCraftToScreen(c, exag, isGlobe, mainMatrix, clipSpaceToPixels);
  if (!origin) return null;
  // Sample the icon quad's four axis directions (wing fwd/aft, nose/tail) AND
  // its two diagonals — a heading-0 square's corners are the ±east/±north
  // combinations, and near the globe limb the corner (not the pure axis) is
  // the worst-case on-screen extent. The bake scales the whole quad by the
  // inverse of the LARGEST px/meter it sees, so no corner exceeds the intended
  // on-screen size anywhere on the map.
  const pxm = (dlon: number, dlat: number, meters: number): number | null => {
    const p = projectCraftToScreen({ ...c, lon: c.lon + dlon, lat: c.lat + dlat }, exag, isGlobe, mainMatrix, clipSpaceToPixels);
    if (!p) return null;
    const px = Math.hypot(p.x - origin.x, p.y - origin.y);
    return px > 1e-9 ? px / meters : null;
  };
  const dDiag = Math.hypot(dEast, dNorth); // corner offset magnitude
  const samples: (number | null)[] = [
    pxm(dl, 0, dEast),
    pxm(0, dl, dNorth),
    pxm(dl, dl, dDiag), // NE corner
    pxm(dl, -dl, dDiag), // SE corner
  ];
  let maxPxPerMeter = 0;
  let seen = 0;
  for (const s of samples) {
    if (s == null) continue;
    seen++;
    if (s > maxPxPerMeter) maxPxPerMeter = s;
  }
  if (seen < samples.length || !(maxPxPerMeter > 0)) return null;
  return 1 / maxPxPerMeter;
}

/**
 * Probe-cache bucket key: ~0.25° cells (probe scale varies slowly in ground
 * distance; sub-bucket drift is the accepted budget — findings doc #1).
 * Clamped so the key is injective over valid coords, integer-cheap and
 * allocation-free.
 */
const PROBE_BUCKET_DEG = 0.25;
const PROBE_LON_STEPS = 1449; // lon buckets span [4,1444] after the offset
function probeBucketKey(lat: number, lon: number): number {
  const latB = Math.round(Math.min(85.05, Math.max(-85.05, lat)) / PROBE_BUCKET_DEG) + 341;
  const lonB = Math.round(Math.min(180, Math.max(-180, lon)) / PROBE_BUCKET_DEG) + 724;
  return latB * PROBE_LON_STEPS + lonB;
}

/** Exact element equality against a stored copy (camera-generation test). */
function sameMatrix(a: readonly number[], b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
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
  /** Pick seam: stamp pointer activity so render frames keep the projected
   * mirror current (idle frames skip the pass; see `syncProjected`). */
  notePointer(): void;
  /** Bring the projected mirror up to date with the LAST RENDERED camera —
   * no-op while fresh. Call before every pick; a click after idle then picks
   * against fresh positions, never a stale cache. */
  syncProjected(): void;
  /** Cumulative probe-cache counters (diagnostics/tests). */
  probeStats(): { hits: number; misses: number; culled: number };
  /** Craft ids currently in the turn-rate store (diagnostics/tests). */
  trackedCount(): number;
  /** "surface" draws top-down on the globe (wave 25); "altitude" is the
   *  wave-15 lifted mode. Sole writer: the wiring (placement derivation). */
  setPlacement(p: Air3dPlacement): void;
  /** Escape hatch: false forces the raster-quad path for every craft even
   *  on the surface placement (never meshes). Default false — the wiring
   *  enables it from radar.airMesh3d. */
  setMeshes(on: boolean): void;
  /** UI icon-size percent (radar.iconScale, 50–500): multiplies the mesh
   *  world span, the LOD size decision and the pick radius. */
  setIconScale(pct: number): void;
  /** "world" locks the baked icons to a constant world size (grows with
   *  zoom) instead of normalizing to the camera's screen size; the LOD
   *  decision keeps riding the screen-px curve. Default "screen". */
  setIconSizeMode(mode: "screen" | "world"): void;
  /** Pick radius in CSS px for hitTestAir3d (24 × iconScale/100) — the
   *  wiring picks with this so the hit target tracks the drawn size. */
  getPickRadiusPx(): number;
  /** Mesh-pass census (diagnostics/tests): per-type buffer groups, total
   *  instances, and the raster-quad craft count for the last bake. */
  meshStats(): { types: number; instances: number; rasterCraft: number };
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

type ProgramKind = "line" | "quad" | "mesh";
/** Three programs, four VAO kinds: the lifted trail reuses the line program with
 *  its own buffer bindings (own VAO); mesh types get one VAO each (per-type
 *  static geometry + per-type instance buffer — see the mesh pass below). */
type VaoKind = ProgramKind | "trail";

function vertexSource(kind: ProgramKind, shader: ShaderData): string {
  // Explicit attrib locations: the per-kind VAO is built once but its pair
  // must bind correctly under EVERY variant's program — implicit locations are
  // implementation-chosen, layout() qualifiers make them stable by declaration.
  if (kind === "mesh") {
    // Wave 25 instanced mesh: a_vert/a_norm are per-vertex geometry (unit max
    // half-extent, nose +Y, up +Z); i_* are per-instance rows (16 floats:
    // pos, attitude basis columns, color, world half-span in meters). The CPU
    // bake composes attitudeMatrix (yaw→pitch→roll) into the basis; the
    // surface placement feeds the identity. The ENU offset is warped by the
    // mercator-stretch factor k (dy/d-lat at the craft's latitude), exactly
    // like cameraMetersPerPx's denominator, so a wingspan laid east–west
    // measures the same px the flat raster does (sizeorder parity); north is
    // −y mercator. z rides projectTileFor3D's meters lift. Flat shading with
    // a fixed sun: normals rotate with the basis, so banking rolls the
    // shading — the silhouette-quad path has no such signal.
    const attrs =
      "layout(location=0) in vec3 a_vert;\nlayout(location=1) in vec3 a_norm;\n" +
      "layout(location=2) in vec3 i_pos;\nlayout(location=3) in vec3 i_m0;\n" +
      "layout(location=4) in vec3 i_m1;\nlayout(location=5) in vec3 i_m2;\n" +
      "layout(location=6) in vec3 i_color;\nlayout(location=7) in float i_half;\n" +
      "out vec3 v_color;\n";
    const body =
      "  const float PI = 3.141592653589793;\n" +
      "  const float R = 6371008.8;\n" +
      "  vec3 obj = a_vert * i_half;\n" +
      "  vec3 enu = i_m0 * obj.x + i_m1 * obj.y + i_m2 * obj.z;\n" +
      "  vec3 nrm = i_m0 * a_norm.x + i_m1 * a_norm.y + i_m2 * a_norm.z;\n" +
      "  float k = cosh(PI * (1.0 - 2.0 * i_pos.y)) / (2.0 * PI * R);\n" +
      "  vec3 world = vec3(i_pos.x + enu.x * k, i_pos.y - enu.y * k,\n" +
      // Ground floor: surface placement sits the mesh ON the sphere, so
      // negative-object-z geometry (low wings, belly) would bury itself
      // hundreds of km inside the globe at globe-view world scale (i_half
      // is ~800 km at z3 — the stick/sliver artifacts). Floor buried
      // vertices at a hair above the sphere instead: 2% of the half-span
      // clears it at every zoom while staying sub-pixel off-axis.
      "                    max(i_pos.z + enu.z, i_half * 0.02));\n" +
      "  gl_Position = projectTileFor3D(world.xy, world.z);\n" +
      "  vec3 sun = normalize(vec3(0.35, 0.3, 0.88));\n" +
      "  float shade = 0.55 + 0.45 * max(dot(normalize(nrm), sun), 0.0);\n" +
      "  v_color = i_color * shade;\n";
    return `#version 300 es\n${shader.vertexShaderPrelude}\n${shader.define}\n${attrs}void main() {\n${body}}\n`;
  }
  const attrs =
    kind === "line"
      ? "layout(location=0) in vec3 a_pos;\nlayout(location=1) in vec4 a_color;\nout vec4 v_color;\n"
      : "layout(location=0) in vec3 a_pos;\nlayout(location=1) in vec2 a_uv;\nlayout(location=2) in vec4 a_color;\n" +
        "out vec2 v_uv;\nout vec4 v_color;\n";
  const body =
    kind === "line"
      ? "  gl_Position = projectTileFor3D(a_pos.xy, a_pos.z);\n  v_color = a_color;\n"
      : // Orientation wave: corners arrive PER-CORNER already rotated into
        // world space (attitude baked CPU-side) — the vertex program is the
        // line projection plus UVs. The old clip-space billboard made every
        // icon screen-aligned (nose-up at all times, low craft clipping the
        // ground); there is no screen offset to add anymore.
        "  gl_Position = projectTileFor3D(a_pos.xy, a_pos.z);\n  v_uv = a_uv;\n  v_color = a_color;\n";
  // The prelude carries no version header (maplibre's is private) — ours, first line.
  return `#version 300 es\n${shader.vertexShaderPrelude}\n${shader.define}\n${attrs}void main() {\n${body}}\n`;
}

function fragmentSource(kind: ProgramKind): string {
  if (kind === "line") {
    return "#version 300 es\nprecision mediump float;\nin vec4 v_color;\nout vec4 fragColor;\nvoid main() {\n  fragColor = v_color;\n}\n";
  }
  if (kind === "mesh") {
    return "#version 300 es\nprecision mediump float;\nin vec3 v_color;\nout vec4 fragColor;\nvoid main() {\n  fragColor = vec4(v_color, 1.0);\n}\n";
  }
  return "#version 300 es\nprecision mediump float;\nuniform sampler2D u_atlas;\nin vec2 v_uv;\nin vec4 v_color;\nout vec4 fragColor;\nvoid main() {\n  vec4 t = texture(u_atlas, v_uv);\n  float a = t.a * v_color.a;\n  fragColor = vec4(t.rgb * v_color.rgb * a, a);\n}\n";
}

type Program = {
  program: WebGLProgram;
  uniforms: Map<string, WebGLUniformLocation | null>;
  attribs: Map<string, number>;
};

// The wasm bake kernel (pilot: rust/air3d + the 2026-12-11 wasm pilot
// findings doc): undefined until the load settles, then a kernel or null —
// null keeps the JS bake byte-identical to before. Dynamic import so the
// kernel module + wasm fetch ride only on an actual air-3d layer add; the
// window guard keeps Node unit tests out of the loader path entirely.
let wasmKernel: Air3dKernel | null | undefined;
let kernelAttempted = false;

function tryLoadWasmKernel(): void {
  if (kernelAttempted || typeof window === "undefined") return;
  kernelAttempted = true;
  import("./air3d-kernel")
    .then((m) => m.loadAir3dKernel())
    .then((k) => {
      wasmKernel = k;
    })
    .catch(() => {
      wasmKernel = null;
    });
}

/**
 * The air-3d custom layer. All GL resources are created lazily (first render
 * / onAdd), deleted by onRemove/dispose, and a throwing render self-disables
 * the whole layer with one console.warn (R5 — the motion-tick posture).
 */
export function createAir3dLayer(deps: {
  exag: () => "auto" | number;
  zoom: () => number;
  /** Clock for the turn-rate store (test seam; defaults to Date.now()). */
  now?: () => number;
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
  // Orientation wave: the world-meter size of a CSS px at the last bake —
  // corners are baked world-absolute, so a zoom change re-bakes (bank comes
  // from the tracker below, sampled at the same seam).
  let lastMpp = Number.NaN;
  // Turn-rate history lives HERE (not the poller): bank needs Δheading/Δt
  // across successive setCraft frames. Reset on dispose; swept when it stops
  // tracking the craft list or passes the staleness horizon.
  const turns = createTurnTracker();
  const pitches = createPitchSmoother(); // orientation-spam: EMA on pitch (bank EMA lives in turns)
  const nowMs = () => deps.now?.() ?? Date.now();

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

  // Wave 25 — mesh pass. Placement defaults to the wave-15 altitude mode and
  // meshes are OFF until the wiring enables them (radar.airMesh3d); both are
  // set at layer creation and on every settings flip. One static geometry
  // VBO + one instance buffer + one VAO per airframe type: n craft of a type
  // is ONE instanced draw, and craft never move between type groups.
  type MeshTypeBuffers = {
    geom: AirframeMesh | null; // null = permanent miss (no airframe spec)
    statics: WebGLBuffer | null;
    inst: WebGLBuffer | null;
    vao: WebGLVertexArrayObject | null;
    vertCount: number;
    count: number; // instances in `inst` right now
  };
  const meshTypes = new Map<string, MeshTypeBuffers>();
  let placement: Air3dPlacement = "altitude";
  let meshEnabled = false;
  let uiIconScale = 100;
  let uiSizeMode: "screen" | "world" = "screen";
  let lastMeshCount = 0;
  let lastRasterCount = 0;

  // Per-variant program cache (R1: morphs flip variantName; every pair is
  // compiled at its variant's first render, never re-shaded after). The mesh
  // program compiles lazily at the first instanced draw of its variant.
  const programs = new Map<string, { line: Program; quad: Program; mesh: Program | null }>();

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

  // Perf wave (docs/superpowers/specs/2026-12-08-globe-perf-findings.md #1):
  // the per-craft camera probe is pure f(0.25° bucket, camera) — cache it
  // across bakes per camera generation, dropped when the matrices or the
  // exaggeration change (pan/zoom frames re-probe exactly as pre-cache).
  const probeCache = new Map<number, number>();
  let probeCam: { mm: number[]; c2p: number[]; exag: number } | null = null;
  const probeStats = { hits: 0, misses: 0, culled: 0 };

  // Perf wave (#3): the hit mirror exists only for picking, and picking
  // follows the pointer. While the pointer is idle render frames skip the
  // pass and only keep the camera snapshot syncProjected() rebuilds from —
  // matching the last RENDERED frame is the mirror's whole contract.
  const MIRROR_WARM_MS = 1000;
  let lastPointerAt = 0;
  let mirrorStale = true;
  let mirrorCam: { variant: string; exag: number; mm: number[]; c2p: number[] } | null = null;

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
    for (const name of ["u_projection_matrix", "u_projection_tile_mercator_coords", "u_projection_clipping_plane", "u_projection_transition", "u_projection_fallback_matrix", "u_atlas"]) {
      uniforms.set(name, g.getUniformLocation(program, name));
    }
    const attribs = new Map<string, number>();
    for (const name of [
      "a_pos", "a_uv", "a_color",
      "a_vert", "a_norm", "i_pos", "i_m0", "i_m1", "i_m2", "i_color", "i_half",
    ]) {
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
    ["a_uv", 2, "quadUvs"],
    ["a_color", 4, "quadColors"],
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

  // -- Wave 25 mesh pass ----------------------------------------------------

  /** Interleave + normalize one airframe mesh for the GPU: per-vertex
   *  [pos×3, normal×3], positions scaled so the longest half-extent is 1
   *  (the instance's i_half then IS the world half-span, matching the
   *  raster quad's extent at the same size). Triangle soup (indices is the
   *  identity), flat normals — the vertex program rotates normals with the
   *  attitude basis. */
  // Mesh attrib table: static = interleaved pos/nor (stride 24), instance =
  // the 64-byte row (pos, 3 basis columns, rgb, half). Explicit layout()
  // locations make the bindings variant-stable, so one VAO per type serves
  // every variant.
  const MESH_STATIC_ATTRS: [string, number, number, number][] = [
    ["a_vert", 3, 24, 0],
    ["a_norm", 3, 24, 12],
  ];
  const MESH_INST_ATTRS: [string, number, number, number][] = [
    ["i_pos", 3, 64, 0],
    ["i_m0", 3, 64, 12],
    ["i_m1", 3, 64, 24],
    ["i_m2", 3, 64, 36],
    ["i_color", 3, 64, 48],
    ["i_half", 1, 64, 60],
  ];

  function ensureMeshType(key: string): MeshTypeBuffers {
    let t = meshTypes.get(key);
    if (t) return t;
    const geom = meshGeometry(key);
    t = { geom, statics: null, inst: null, vao: null, vertCount: 0, count: 0 };
    if (geom && gl) {
      // Geometry is per-type-permanent (upload once; the VAO is built lazily
      // at first draw when both buffers exist).
      t.vertCount = geom.positions.length / 3;
      t.statics = gl.createBuffer();
      if (!t.statics) throw new Error(`air3d: createBuffer(mesh ${key})`);
      gl.bindBuffer(GL.ARRAY_BUFFER, t.statics);
      gl.bufferData(GL.ARRAY_BUFFER, meshStaticData(geom), GL.STATIC_DRAW);
    }
    meshTypes.set(key, t);
    return t;
  }

  /** Intended on-screen CSS size of an icon: atlas cell pixel width /
   *  pixelRatio, or the nominal 48 when the icon has no atlas entry (a mesh
   *  needs no raster; only the LOD size decision consults this). Cached
   *  per layout — the pixel table survives rebuilds by identity. */
  let cellPx: Map<string, number> | null = null;
  let cellPxLayout: AtlasLayout | null = null;
  function meshSizeCss(icon: string): number {
    if (cellPxLayout !== layout) {
      cellPxLayout = layout;
      cellPx = new Map((layout?.images ?? []).map((i) => [i.name, i.width]));
    }
    return (cellPx?.get(icon) ?? 48 * RASTER_PIXEL_RATIO) / RASTER_PIXEL_RATIO;
  }

  /** The every-frame PARTITION: mesh set vs raster-quad set, disjoint and
   *  total (no vanish, no double-draw). Off below the LOD threshold or for
   *  keys with no airframe spec. null when the hatch is off (never meshes). */
  function partitionForMesh(): { mesh: Air3dCraft[]; raster: Air3dCraft[] } | null {
    if (!meshEnabled) return null;
    const scale = iconScaleAt(deps.zoom()) * (uiIconScale / 100);
    const mesh: Air3dCraft[] = [];
    const raster: Air3dCraft[] = [];
    for (const c of craft) {
      const px = meshSizeCss(c.icon) * scale;
      if (airMeshLOD(px) === "mesh" && meshGeometry(meshKeyFor(c.icon))) mesh.push(c);
      else raster.push(c);
    }
    return { mesh, raster };
  }

  /** Per-type instance rows + uploads (called from the rebuildData seam).
   *  One attitude basis per craft: surface placement forces pitch/roll to
   *  zero (top-down), altitude placement rides the full smoothed attitude —
   *  same yaw/pitch/bank sources the quad path uses. */
  function bakeMeshes(
    exag: number,
    mpp: number,
    mesh: readonly Air3dCraft[],
    opts: Air3dBuildOpts,
  ): void {
    const g = gl!;
    for (const t of meshTypes.values()) t.count = 0;
    const groups = new Map<string, Air3dCraft[]>();
    for (const c of mesh) {
      const key = meshKeyFor(c.icon);
      const list = groups.get(key);
      if (list) list.push(c);
      else groups.set(key, [c]);
    }
    const flat = placement === "surface";
    for (const [key, list] of groups) {
      const t = ensureMeshType(key);
      if (!t.geom) continue; // permanent miss: the partition keeps these on the raster path
      const rows = new Float32Array(list.length * MESH_INSTANCE_ROWS);
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        // Tint is per-instance (rows 12-14): one table key can serve several
        // domain colors (e.g. a military type riding a shared civil key).
        const rgb = parseHex(c.color);
        const base = opts.projectBase?.(c);
        const mppC = opts.cameraMetersPerPx ? opts.cameraMetersPerPx(c, base) ?? mpp : mpp;
        const halfM = (meshSizeCss(c.icon) * mppC) / 2;
        const m = attitudeMatrix(
          c.headingK ?? 0,
          flat ? 0 : opts.pitchDeg ? opts.pitchDeg(c) : 0,
          flat || !opts.turnBank ? 0 : opts.turnBank(c.id),
        );
        meshInstanceRow(
          rows,
          i * MESH_INSTANCE_ROWS,
          mercatorX(c.lon),
          mercatorY(c.lat),
          elevationM(c.altFt, exag),
          m,
          rgb,
          halfM,
        );
      }
      if (!t.inst) {
        t.inst = g.createBuffer();
        if (!t.inst) throw new Error(`air3d: createBuffer(mesh-inst ${key})`);
      }
      g.bindBuffer(GL.ARRAY_BUFFER, t.inst);
      g.bufferData(GL.ARRAY_BUFFER, rows, GL.DYNAMIC_DRAW);
      t.count = list.length;
    }
  }

  function bindMeshVao(t: MeshTypeBuffers, prog: Program): void {
    const g = gl!;
    if (!t.vao) {
      t.vao = g.createVertexArray();
      if (!t.vao) throw new Error("air3d: createVertexArray(mesh)");
    }
    g.bindVertexArray(t.vao);
    g.bindBuffer(GL.ARRAY_BUFFER, t.statics!);
    for (const [name, size, stride, offset] of MESH_STATIC_ATTRS) {
      const loc = prog.attribs.get(name) ?? -1;
      if (loc < 0) continue;
      g.enableVertexAttribArray(loc);
      g.vertexAttribPointer(loc, size, GL.FLOAT, false, stride, offset);
      g.vertexAttribDivisor(loc, 0);
    }
    g.bindBuffer(GL.ARRAY_BUFFER, t.inst!);
    for (const [name, size, stride, offset] of MESH_INST_ATTRS) {
      const loc = prog.attribs.get(name) ?? -1;
      if (loc < 0) continue;
      g.enableVertexAttribArray(loc);
      g.vertexAttribPointer(loc, size, GL.FLOAT, false, stride, offset);
      g.vertexAttribDivisor(loc, 1);
    }
    g.bindVertexArray(null);
  }

  /** One instanced draw per airframe type; the mesh program compiles lazily
   *  (a map with no mesh craft never pays the shader). */
  function drawMeshes(pair: { mesh: Program | null }, pd: ProjectionDataLike, shader: ShaderData): void {
    const g = gl!;
    let any = false;
    for (const t of meshTypes.values()) {
      if (t.count > 0) {
        any = true;
        break;
      }
    }
    if (!any) return;
    if (!pair.mesh) pair.mesh = compile("mesh", shader);
    g.useProgram(pair.mesh.program);
    bindProjection(pair.mesh, pd);
    for (const t of meshTypes.values()) {
      if (t.count === 0) continue;
      if (!t.vao) bindMeshVao(t, pair.mesh);
      g.bindVertexArray(t.vao);
      g.drawArraysInstanced(GL.TRIANGLES, 0, t.vertCount, t.count);
    }
    g.bindVertexArray(null);
  }

  function rebuildData(
    exag: number,
    mpp: number,
    bakeOpts?: {
      cameraMetersPerPx?: (c: Air3dCraft, base?: { x: number; y: number } | null) => number | null;
      projectBase?: (c: Air3dCraft) => { x: number; y: number } | null;
      pitchDeg?: (c: Air3dCraft) => number;
    },
  ): void {
    // Sample the turn history at the same seam as the bake: one heading per
    // craft per changed frame (same-heading duplicates are rate-neutral).
    const now = nowMs();
    for (const c of craft) turns.update(c.id, c.headingK, c.speedKt, now);
    turns.prune(now, craft.map((c) => c.id));
    // Pitch smoothing ticks on the same data-change seam (≈ poll cadence),
    // damping vertical-rate flicker without a per-animation-frame slew.
    const live = new Set(craft.map((c) => c.id));
    pitches.prune(live);
    const bakeBuildOpts: Air3dBuildOpts = {
      metersPerPx: mpp,
      turnBank: (id) => turns.bankDeg(id, now),
      cameraMetersPerPx: bakeOpts?.cameraMetersPerPx,
      projectBase: bakeOpts?.projectBase,
      pitchDeg: bakeOpts?.pitchDeg
        ? (c) => pitches.smooth(c.id, bakeOpts.pitchDeg!(c))
        : undefined,
    };
    const bake = (
      list: readonly Air3dCraft[],
      e: number,
      lay: AtlasLayout | undefined,
      o: Air3dBuildOpts,
    ): Air3dBuffers =>
      wasmKernel?.bake(list, e, lay, o) ?? buildAir3dBuffers(list, e, lay, o);
    // Wave 25 partition: mesh craft skip the quad bake; leader lines always
    // bake from the FULL list (every craft gets its line in altitude mode).
    const part = partitionForMesh();
    if (part && part.mesh.length > 0) {
      const lines = bake(craft, exag, layout ?? undefined, bakeBuildOpts);
      const quads = bake(part.raster, exag, layout ?? undefined, bakeBuildOpts);
      upload("linePositions", lines.linePositions);
      upload("lineColors", lines.lineColors);
      upload("quadPositions", quads.quadPositions);
      upload("quadUvs", quads.quadUvs);
      upload("quadColors", quads.quadColors);
      lineCount = lines.linePositions.length / 3;
      quadCount = quads.quadPositions.length / 3;
      bakeMeshes(exag, mpp, part.mesh, bakeBuildOpts);
      lastMeshCount = part.mesh.length;
      lastRasterCount = part.raster.length;
    } else {
      const built = bake(craft, exag, layout ?? undefined, bakeBuildOpts);
      upload("linePositions", built.linePositions);
      upload("lineColors", built.lineColors);
      upload("quadPositions", built.quadPositions);
      upload("quadUvs", built.quadUvs);
      upload("quadColors", built.quadColors);
      lineCount = built.linePositions.length / 3;
      quadCount = built.quadPositions.length / 3;
      for (const t of meshTypes.values()) t.count = 0;
      lastMeshCount = 0;
      lastRasterCount = craft.length;
    }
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
    // Orientation wave: screen-space sizing is gone (corners bake world-meter
    // sizes) — kept only as the reference the CPU bake uses for the icon's
    // intended on-screen size at the current zoom.
    return 0.5 + (Math.min(Math.max(zoom, 0), 9) / 9) * 0.6;
  }

  function doRender(g: WebGL2RenderingContext, options: RenderOptions): void {
    const variant = options.shaderData.variantName;
    let pair = programs.get(variant);
    if (!pair) {
      pair = { line: compile("line", options.shaderData), quad: compile("quad", options.shaderData), mesh: null };
      programs.set(variant, pair);
      bindAttribs("line", pair.line);
      bindAttribs("trail", pair.line); // the lifted trail rides the line program
      bindAttribs("quad", pair.quad);
    }
    // Surface placement (wave 25): the exaggeration is zero, so the SAME
    // elevationM path the altitude mode uses places craft on the surface —
    // leader lines collapse to nothing for free and the pick mirror lands on
    // the ground position.
    const exag = placement === "surface" ? 0 : currentExag();
    // Corner meter size = intended on-screen CSS px × the camera's REAL
    // meters-per-px at that craft (cameraMetersPerPx). The nominal
    // worldMetersPerPx span (pre-fix) drew 2.4×-3.8× too large and grew with
    // zoom because the perspective globe is not that span — icon size is NOT
    // exaggerated. The nominal span stays as the icon-size reference (it maps
    // the 2D craft-icons curve) and as the off-screen bake fallback.
    // World-lock: one constant world size — the screen-mode meters at the
    // anchor zoom — so baked vertices never change with zoom and the globe's
    // own projection makes them double per zoom; the camera normalization
    // (whose whole job is screen-constancy) is skipped. The LOD decision and
    // pick radius below stay on the screen-px curve untouched.
    const uiScaleFrac = uiIconScale / 100;
    const nominalMpp = uiSizeMode === "world"
      ? worldMetersPerPx(WORLD_ICON_ANCHOR_ZOOM) * WORLD_ICON_ANCHOR_MULT * uiScaleFrac
      : worldMetersPerPx(deps.zoom()) * iconScaleAt(deps.zoom()) * uiScaleFrac;
    const pd = options.defaultProjectionData;
    const isGlobe = variant === "globe";
    const c2p = map?.transform?.clipSpaceToPixelsMatrix as ArrayLike<number> | undefined;
    // Camera meters-per-px, scaled by the icon-size curve exactly like the
    // nominal fallback (nominalMpp folds in iconScaleAt; the bake's per-craft
    // override must, or the icon loses its 0.5@z0→1.1@z9 sizing).
    const iconScale = iconScaleAt(deps.zoom());
    // Perf wave (#1): camera generation — matrices/exag compared by value
    // every frame; any move drops the probe cache before this frame's bake.
    if (isGlobe && c2p && (!probeCam || probeCam.exag !== exag || !sameMatrix(probeCam.mm, pd.mainMatrix) || !sameMatrix(probeCam.c2p, c2p))) {
      probeCache.clear();
      probeCam = { mm: Array.from(pd.mainMatrix), c2p: Array.from(c2p), exag };
    }
    const cameraMppAt =
      isGlobe && c2p && uiSizeMode === "screen"
        ? (c: Air3dCraft, base?: { x: number; y: number } | null): number | null => {
            if (base === null) {
              probeStats.culled++; // far side: the probe could only answer null → nominal
              return null;
            }
            const bucketable = base !== undefined && Number.isFinite(c.lat) && Number.isFinite(c.lon);
            const key = bucketable ? probeBucketKey(c.lat, c.lon) : Number.NaN;
            if (bucketable) {
              const hit = probeCache.get(key);
              if (hit !== undefined) {
                probeStats.hits++;
                return hit * iconScale * (uiIconScale / 100);
              }
            }
            const m = cameraMetersPerPx(c, exag, true, pd.mainMatrix, c2p, base);
            if (bucketable && m !== null) probeCache.set(key, m);
            probeStats.misses++;
            return m === null ? null : m * iconScale * (uiIconScale / 100);
          }
        : undefined;
    // Bake seam (#2): the base projection runs before the probe and hands it
    // over, so a far-side craft never touches the probe extras.
    const projectBaseAt =
      isGlobe && c2p
        ? (c: Air3dCraft) => projectCraftToScreen(c, exag, isGlobe, pd.mainMatrix, c2p)
        : undefined;
    if (!layout || atlasCheckNeeded) ensureAtlas();
    atlasCheckNeeded = false;
    const bakeOpts = {
      cameraMetersPerPx: cameraMppAt,
      projectBase: projectBaseAt,
      pitchDeg: (c: Air3dCraft) => flightPathAngle(c.vRateFpm, c.speedKt),
    };
    if (dataDirty || atlasDirty || exag !== lastExag || nominalMpp !== lastMpp) rebuildData(exag, nominalMpp, bakeOpts);
    if (trailDirty || (trail.length > 0 && exag !== lastExag)) rebuildTrail(exag);
    lastExag = exag;
    lastMpp = nominalMpp;

    g.activeTexture(GL.TEXTURE0);
    g.bindTexture(GL.TEXTURE_2D, texture);

    // Depth-clean bubble (render-through fix): the whole air-3d pass —
    // leader lines, lifted trail AND the icon quads — draws with depth WRITE
    // OFF and depth TEST still ON.
    //
    //  • TEST ON (the globe prepass + walls + trails wrote depth): far-side
    //    craft stay occluded by the sphere and terrain — exactly what a
    //    "disable TEST" bubble would have destroyed (a far-side plane punching
    //    through the globe).
    //  • WRITE OFF: the orientation wave baked each quad with PER-CORNER
    //    elevation + depth WRITE, so two craft at a similar altitude are
    //    coplanar sheets that Z-FIGHT into salt-and-pepper where they overlap
    //    ("spazzing through each other while rendering through one another").
    //    With no write they resolve by draw order instead — the later craft
    //    cleanly over the earlier (stable enough for altitude-placed silhouettes)
    //    — while leader lines/trails/walls still occlude them as terrain.
    //
    // The mask is restored even when a draw throws — the painter caches depth
    // state, so a leaked false would silently disable depth for every later
    // translucent layer.
    g.depthMask(false);
    try {
      g.useProgram(pair.line.program);
      bindProjection(pair.line, pd);
      g.lineWidth(1.5);
      g.bindVertexArray(vaos.get("line") ?? null);
      if (lineCount > 0) g.drawArrays(GL.LINES, 0, lineCount);
      // Lifted trail after the leader lines, before the icons. The trail
      // ride is an altitude-mode feature: surface placement leaves the trail
      // to the native flat layer (the wiring keeps that one visible there).
      if (placement === "altitude" && trailCount >= 2) {
        g.bindVertexArray(vaos.get("trail") ?? null);
        g.drawArrays(GL.LINE_STRIP, 0, trailCount);
      }
      // Icons last: atop their own leader lines, and no depth write means no
      // coplanar Z-fighting between craft (painter order within the bubble).
      g.useProgram(pair.quad.program);
      bindProjection(pair.quad, pd);
      const u = pair.quad.uniforms;
      if (u.get("u_atlas")) g.uniform1i(u.get("u_atlas")!, 0);
      g.bindVertexArray(vaos.get("quad") ?? null);
      if (quadCount > 0) g.drawArrays(GL.TRIANGLES, 0, quadCount);
      g.bindVertexArray(null);
      // Meshes after the quads: both are depth-tested silhouettes, and the
      // mesh set never overlaps the raster set (the partition is a split).
      drawMeshes(pair, pd, options.shaderData);
    } finally {
      g.depthMask(true);
    }

    // Perf wave (#3): the mirror pass only exists for picking — run it per
    // frame while the pointer is warm; while idle, keep just the camera
    // snapshot (cheap) and let syncProjected() rebuild on demand.
    if (nowMs() - lastPointerAt < MIRROR_WARM_MS) {
      rebuildProjected(variant, pd.mainMatrix, c2p, exag);
      mirrorStale = false;
    } else {
      mirrorStale = true;
      mirrorCam = c2p ? { variant, exag, mm: Array.from(pd.mainMatrix), c2p: Array.from(c2p) } : null;
    }
  }

  function rebuildProjected(
    variant: string,
    mainMatrix: ArrayLike<number>,
    c2p: ArrayLike<number> | undefined,
    exag: number,
  ): void {
    // Pure-globe CPU mirror per projectCraftToScreen's honesty note: during
    // the globe↔fallback morph the drawn positions blend, so these can
    // transiently diverge (~300 ms, accepted).
    frame++;
    if (!c2p) {
      projected.clear();
      return;
    }
    const isGlobe = variant === "globe";
    for (const c of craft) {
      const p = projectCraftToScreen(c, exag, isGlobe, mainMatrix, c2p);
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
      if (pair.mesh) gl.deleteProgram(pair.mesh.program);
    }
    programs.clear();
    for (const b of buffers.values()) gl.deleteBuffer(b);
    buffers.clear();
    for (const v of vaos.values()) gl.deleteVertexArray(v);
    vaos.clear();
    // Mesh buffers live per type (not in `buffers`): every GPU object the
    // mesh pass made is deleted here — a projection flip or self-disable
    // must never leak a statics/instance buffer or a VAO.
    for (const t of meshTypes.values()) {
      if (t.statics) gl.deleteBuffer(t.statics);
      if (t.inst) gl.deleteBuffer(t.inst);
      if (t.vao) gl.deleteVertexArray(t.vao);
    }
    meshTypes.clear();
    if (texture) gl.deleteTexture(texture);
    texture = null;
    projected.clear();
    turns.prune(nowMs(), []); // orientation store resets with the layer
  }

  return {
    id: AIR3D_LAYER_ID,
    type: "custom",
    renderingMode: "3d",

    onAdd(m: Air3dMap, context: WebGL2RenderingContext): void {
      map = m;
      gl = context;
      tryLoadWasmKernel();
      // Objects only — no shaders, no uploads, no dep reads until first render.
      texture = context.createTexture();
      context.bindTexture(GL.TEXTURE_2D, texture);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.LINEAR);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE);
      context.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE);
      for (const name of ["linePositions", "lineColors", "trailPositions", "trailColors", "quadPositions", "quadUvs", "quadColors"]) {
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
      mirrorStale = true; // a pick after idle must see the new list
    },

    setTrail(points: readonly Air3dTrailPoint[]): void {
      trail = points;
      trailDirty = true;
    },

    getProjected(): ReadonlyMap<string, ProjectedCraft> {
      return projected;
    },

    notePointer(): void {
      lastPointerAt = nowMs();
    },

    syncProjected(): void {
      // Fresh while warm (the last render frame rebuilt it); after idle or a
      // data change, rebuild now from the last RENDERED camera — the camera
      // the on-screen pixels were drawn with, so picks match what is visible.
      if (!mirrorStale || mirrorCam === null) return;
      rebuildProjected(mirrorCam.variant, mirrorCam.mm, mirrorCam.c2p, mirrorCam.exag);
      mirrorStale = false;
    },

    probeStats(): { hits: number; misses: number; culled: number } {
      return { ...probeStats };
    },

    trackedCount(): number {
      return turns.size();
    },

    setPlacement(p: Air3dPlacement): void {
      if (p === placement) return;
      placement = p;
      dataDirty = true; // z + attitude composition follow the placement
    },

    setMeshes(on: boolean): void {
      if (on === meshEnabled) return;
      meshEnabled = on;
      dataDirty = true;
    },

    setIconScale(pct: number): void {
      if (!Number.isFinite(pct) || pct <= 0 || pct === uiIconScale) return;
      uiIconScale = pct;
      dataDirty = true; // span, LOD boundary and pick radius all move
    },

    setIconSizeMode(mode: "screen" | "world"): void {
      if (mode === uiSizeMode) return;
      uiSizeMode = mode;
      dataDirty = true; // the whole bake switches meters reference
    },

    getPickRadiusPx(): number {
      return 24 * (uiIconScale / 100);
    },

    meshStats(): { types: number; instances: number; rasterCraft: number } {
      let types = 0;
      for (const t of meshTypes.values()) if (t.geom) types++;
      return { types, instances: lastMeshCount, rasterCraft: lastRasterCount };
    },

    dispose,
  };
}
