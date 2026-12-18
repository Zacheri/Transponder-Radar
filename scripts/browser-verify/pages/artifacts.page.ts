import maplibregl from "maplibre-gl";
import { createAir3dLayer, meshGeometry, weldNormals } from "../../../src/map/air3d.js";
import { createAirframeIconLoader } from "../../../src/map/airframes-icons.js";

// Wave-25 artifact round-2 repro: the user's 2026-12-17 screenshots (high
// zoom, 200% icons, altitude ON, exag 1x, mesh hatch ON) showed five
// artifacts. This page re-renders KNOWN types through the real layer at the
// user's posture and measures per craft:
//   colored  — hue-classified pixels (shading preserves hue: a mesh facet
//              band is still craft color; terrain holes are not)
//   comps    — 4-connected component count of the mask (a solo craft must
//              be ONE component; stacked/offset copies or depth slices are
//              2+ — the stacked-copies and sliver detectors)
//   plateaus — 16-bin luma histogram bins holding ≥4% of the craft px:
//              flat-shaded facets read as a few discrete plates (lattice),
//              smooth shading as a continuous ramp
//   mean     — mean RGB of the craft px (land-vs-sea blend detector)
// Phases: solo-mesh / solo-raster / solo-surface (isolated craft, both LOD
// halves, both placements), cluster-alt (dense pack = the Charlotte shot),
// sealand-alt + sealand-black (same craft over a dark-land and bright-sea
// proxy rect, then over black: a craft whose pixels SHIFT with the backdrop
// is blending with it; a sliced/occluded craft does not).

export type CraftMetric = {
  colored: number;
  bboxW: number;
  bboxH: number;
  fill: number;
  comps: number;
  plateaus: number;
  mean: [number, number, number];
};

export type Evidence = {
  ok: boolean;
  errors: string[];
  frames: number;
  diag: unknown;
  staticsVerdict: "welded" | "raw" | "missing";
  pngs: Record<string, string>;
  stats: Record<string, Record<string, CraftMetric>>;
  audit: Record<string, { uploads: { n: number; half: number; pos: number[] }[]; projected: Record<string, { m: [number, number] | null; b: [number, number] }> }>;
};

// GL audit: record every Float32 upload keyed by the bound buffer, so the
// capture can dump per-group instance rows (n, first-row half/pos).
const glUploads = new Map<WebGLBuffer, Float32Array>();
let glPatched = false;
function patchGl(): void {
  if (glPatched) return;
  glPatched = true;
  const proto = WebGL2RenderingContext.prototype as unknown as {
    bufferData(this: WebGL2RenderingContext, target: number, data: ArrayBufferView | number, usage?: number): void;
  };
  const orig = proto.bufferData;
  proto.bufferData = function (this: WebGL2RenderingContext, target: number, data: ArrayBufferView | number, usage?: number): void {
    const bound = this.getParameter(this.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
    if (bound && data instanceof Float32Array) glUploads.set(bound, data);
    orig.call(this, target, data, usage);
  };
}

const YELLOW = "#ffdd00";
const CYAN = "#4fc3f7";
const MAGENTA = "#ff4fd8";
const ORANGE = "#ff9040";
const RED = "#ef5350";
const GRAY = "#b0b0b0";

const LAND = "#3a3a3a";
const SEA = "#7d98a4";
const LAND_RECT: [number, number][][] = [
  [[-95, 25], [-87, 25], [-87, 45], [-95, 45]],
];
const SEA_RECT: [number, number][][] = [
  [[-87, 25], [-75, 25], [-75, 45], [-87, 45]],
];

type Craft = {
  id: string;
  lon: number;
  lat: number;
  altFt: number;
  icon: string;
  color: string;
  headingK: number;
  speedKt: number;
  vRateFpm: number;
};

const craft = (
  id: string,
  lon: number,
  lat: number,
  altFt: number,
  icon: string,
  color: string,
  headingK = 45,
): Craft => ({ id, lon, lat, altFt, icon, color, headingK, speedKt: 300, vRateFpm: 0 });

const TYPES: Array<[string, string, string]> = [
  ["B738", YELLOW, "B738"],
  ["C172", CYAN, "C172"],
  ["LJ35", MAGENTA, "LJ35"],
  ["R44", ORANGE, "R44"],
  ["A10", RED, "A10"],
  ["E3TF", GRAY, "E3TF"],
];

// maplibre's world is 512 px at zoom 0 (728 px/deg at z9): keep every
// craft inside ±0.4° of the center or the phase screenshots miss them.
const SOLO: Craft[] = [
  craft("mesh-B738", -87.2, 35.05, 9000, `af:B738@${YELLOW}`, YELLOW),
  craft("mesh-C172", -87.0, 35.05, 6000, `af:C172@${CYAN}`, CYAN),
  craft("mesh-LJ35", -86.8, 35.05, 11000, `af:LJ35@${MAGENTA}`, MAGENTA),
  craft("mesh-R44", -87.2, 34.6, 2000, `af:R44@${ORANGE}`, ORANGE),
  craft("mesh-A10", -87.0, 34.6, 4000, `af:A10@${RED}`, RED, 120),
  craft("mesh-E3TF", -86.8, 34.6, 10000, `af:E3TF@${GRAY}`, GRAY, 270),
];

const CLUSTER: Craft[] = Array.from({ length: 14 }, (_, i) => {
  const [key, color] = TYPES[i % TYPES.length];
  return craft(
    `cl-${key}-${i}`,
    -87.09 + (i % 4) * 0.03,
    34.85 + Math.floor(i / 4) * 0.03 + (i % 3) * 0.005,
    (i * 700) % 9000,
    `af:${key}@${color}`,
    color,
    (i * 37) % 360,
  );
});

const SEALEND: Craft[] = (["B738", "C172", "LJ35", "R44"] as const).flatMap((key, i) => {
  const color = TYPES.find((t) => t[0] === key)![1];
  return [
    craft(`${key}-land`, -87.3, 35.1 - i * 0.12, 8000, `af:${key}@${color}`, color),
    craft(`${key}-sea`, -86.7, 35.1 - i * 0.12, 8000, `af:${key}@${color}`, color),
  ];
});

// Wave-25 artifact round-3: the user's 2026-12-18 oblique-altitude shots
// (crumpled stars + parasol rotor discs at working zooms). Known types incl.
// two helis (R44, B407) and a low-wing piston (PA28), spread so each solo
// craft gets its own metrics window.
const OBLIQUE: Craft[] = [
  craft("ob-R44", -87.2, 34.9, 1500, `af:R44@${ORANGE}`, ORANGE, 40),
  craft("ob-B407", -86.95, 34.9, 3000, `af:B407@${YELLOW}`, YELLOW, 130),
  craft("ob-PA28", -86.7, 34.9, 2500, `af:PA28@${MAGENTA}`, MAGENTA, 210),
  craft("ob-C172", -87.2, 34.6, 5000, `af:C172@${CYAN}`, CYAN, 320),
  craft("ob-B738", -86.7, 34.6, 9000, `af:B738@${RED}`, RED, 80),
];
// Wave-25 round 4: the user's 2026-12-18 morning shots — oblique camera,
// BANKED + NOSE-UP attitude (ADS-B climb: vRate gives pitch γ, a heading ramp
// gives bank through the turn smoother), lifted altitude with leader lines,
// over the bright sea proxy (the satellite-like backdrop). Types include the
// offline-detachment failures (CRJ9, C25B, F28, LJ35) and the rotodome E3TF.
const USER_BASE: Craft[] = (
  [
    ["B738", YELLOW],
    ["CRJ9", CYAN],
    ["C25B", MAGENTA],
    ["F28", ORANGE],
    ["LJ35", RED],
    ["E3TF", GRAY],
  ] as Array<[string, string]>
).map(([key, color], i) => ({
  id: `us-${key}`,
  lon: -86.9 + i * 0.35,
  lat: 34.8,
  altFt: 30000,
  icon: `af:${key}@${color}`,
  color,
  headingK: 45,
  speedKt: 300,
  vRateFpm: 25000, // γ ≈ 39° nose-up (clamped ≤45)
}));
const userBanked = (heading: number): Craft[] => USER_BASE.map((c) => ({ ...c, headingK: heading }));

// Low-altitude variant: the floor-clamp zone (a few hundred ft AGL).
const OBLIQUE_LOW: Craft[] = [
  craft("obl-R44", -87.2, 34.9, 400, `af:R44@${ORANGE}`, ORANGE, 40),
  craft("obl-B407", -86.95, 34.9, 900, `af:B407@${YELLOW}`, YELLOW, 130),
  craft("obl-PA28", -86.7, 34.9, 600, `af:PA28@${MAGENTA}`, MAGENTA, 210),
  craft("obl-C172", -87.2, 34.6, 1200, `af:C172@${CYAN}`, CYAN, 320),
  craft("obl-B738", -86.7, 34.6, 2000, `af:B738@${RED}`, RED, 80),
];

// Hue classification with a sat/val gate: multiplicative facet shading keeps
// hue and sat, so shaded mesh faces stay craft-colored; the neutral proxy
// rects and the black backdrop fall outside the gate.
function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rr = r / 255, gg = g / 255, bb = b / 255;
  const max = Math.max(rr, gg, bb), min = Math.min(rr, gg, bb);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === rr) h = ((gg - bb) / d) % 6;
    else if (max === gg) h = (bb - rr) / d + 2;
    else h = (rr - gg) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max === 0 ? 0 : d / max, max];
}

function classify(hex: string, r: number, g: number, b: number): boolean {
  const [h, s, v] = rgbToHsv(r, g, b);
  const target = rgbToHsv(parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16));
  if (target[1] < 0.18) return s < 0.18 && v > 0.35 && v < 0.95; // gray craft on the black solo backdrop
  if (s < 0.35 || v < 0.12) return false; // neutral backdrop / sea proxy (s≈0.23) / shadow
  const dh = Math.abs(h - target[0]);
  return Math.min(dh, 360 - dh) <= 35;
}

function components(mask: boolean[], w: number, h: number, minPx: number): number {
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  let count = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || seen[i]) continue;
    stack.length = 0;
    stack.push(i);
    seen[i] = 1;
    let size = 0;
    while (stack.length) {
      const p = stack.pop()!;
      size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) (seen[p - 1] = 1), stack.push(p - 1);
      if (x < w - 1 && mask[p + 1] && !seen[p + 1]) (seen[p + 1] = 1), stack.push(p + 1);
      if (y > 0 && mask[p - w] && !seen[p - w]) (seen[p - w] = 1), stack.push(p - w);
      if (y < h - 1 && mask[p + w] && !seen[p + w]) (seen[p + w] = 1), stack.push(p + w);
    }
    if (size >= minPx) count++;
  }
  return count;
}

function plateauCount(lumas: number[]): number {
  if (lumas.length === 0) return 0;
  const bins = new Array(16).fill(0);
  for (const l of lumas) bins[Math.min(15, Math.floor(l * 16))]++;
  let n = 0;
  for (const c of bins) if (c >= lumas.length * 0.04) n++;
  return n;
}

function pumpFrames(map: maplibregl.Map, done: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      if (done()) return resolve(true);
      if (performance.now() - t0 > timeoutMs) return resolve(false);
      map.once("render", tick);
      map.triggerRepaint();
    };
    map.once("render", tick);
    map.triggerRepaint();
  });
}

export async function run(): Promise<Evidence> {
  patchGl();
  let exagNow = 1;
  const ev: Evidence = { ok: false, errors: [], frames: 0, diag: null, staticsVerdict: "missing", pngs: {}, stats: {}, audit: {} };
  try {
    const container = document.getElementById("scratch");
    if (!container) throw new Error("scratch container missing");
    const map = new maplibregl.Map({
      container,
      style: {
        version: 8,
        projection: { type: "globe" },
        sources: {
          land: { type: "geojson", data: { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [LAND_RECT[0]] } }] } },
          sea: { type: "geojson", data: { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [SEA_RECT[0]] } }] } },
        },
        layers: [
          { id: "bg", type: "background", paint: { "background-color": "#000000" } },
          { id: "land-fill", type: "fill", source: "land", paint: { "fill-color": LAND } },
          { id: "sea-fill", type: "fill", source: "sea", paint: { "fill-color": SEA } },
        ],
      },
      center: [-87.0, 34.75],
      zoom: 9,
      attributionControl: false,
    });
    await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
    await new Promise((r) => requestAnimationFrame(r));

    const loader = createAirframeIconLoader(map);
    const allIcons = [...SOLO, ...CLUSTER, ...SEALEND, ...OBLIQUE, ...OBLIQUE_LOW];
    // ensure() takes the BASE icon spelling (the app passes airframeIconBase);
    // an `@hex`-suffixed value makes airframeKeyFromIcon miss the spec table.
    for (const c of allIcons) loader.ensure(c.icon.split("@")[0] ?? c.icon, c.color);
    // Rasterization is async (canvas → addImage); wait for registration so
    // the first atlas pass is not the empty one (and the sizes are the real
    // 96px cells, not the 48 fallback).
    const names = [...new Set(allIcons.map((c) => c.icon))];
    const regT0 = performance.now();
    while (performance.now() - regT0 < 3000) {
      if (names.every((n) => map.getImage(n) != null)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const g0 = map.getImage(names[0]) as unknown as Record<string, unknown> | null;
    const d0 = g0?.data as Record<string, unknown> | undefined;
    const u0 = g0?.userImage as Record<string, unknown> | null | undefined;
    ev.diag = {
      registered: [...loader.registered()],
      shape: g0
        ? {
            keys: Object.keys(g0),
            width: g0.width,
            height: g0.height,
            dataType: d0 ? (d0.constructor?.name ?? typeof d0) : null,
            dataKeys: d0 ? Object.keys(d0).slice(0, 8) : null,
            dataWH: d0 ? [d0.width, d0.height] : null,
            userKeys: u0 ? Object.keys(u0).slice(0, 8) : null,
            userWH: u0 ? [u0.width, u0.height] : null,
            pixelRatio: g0.pixelRatio,
          }
        : null,
    };

    const layer = createAir3dLayer({ exag: () => exagNow, zoom: () => map.getZoom() });
    layer.setIconScale(200);

    let frames = 0;
    let captureAt = 0;
    let capturedPhase = "";
    let phaseCraft: Craft[] = SOLO;
    let phase = "";
    const origRender = layer.render;
    type RenderArgs = Parameters<typeof origRender>;
    layer.render = function (gl: WebGL2RenderingContext, options: unknown): void {
      frames++;
      ev.frames = frames;
      origRender.call(layer, gl, options as RenderArgs[1]);
      if (frames === captureAt && capturedPhase !== phase) {
        if (capturePhase(gl, phase, phaseCraft)) capturedPhase = phase;
      }
    };

    function capturePhase(gl: WebGL2RenderingContext, ph: string, list: Craft[]): boolean {
      if (ev.staticsVerdict === "missing") {
        const g738 = meshGeometry("B738");
        if (g738) {
          const want = weldNormals(g738.positions, g738.normals);
          for (const up of glUploads.values()) {
            if (up.length !== g738.positions.length * 2) continue;
            let rawD = 0;
            let weldD = 0;
            for (let v = 0; v < g738.positions.length; v += 3) {
              for (let c = 0; c < 3; c++) {
                rawD += Math.abs(up[v * 2 + 3 + c] - g738.normals[v + c]);
                weldD += Math.abs(up[v * 2 + 3 + c] - want[v + c]);
              }
            }
            ev.staticsVerdict = rawD < weldD ? "raw" : "welded";
            break;
          }
        }
      }
      const w = gl.drawingBufferWidth;
      const h = gl.drawingBufferHeight;
      if (w === 0 || h === 0) return false; // first frames can report a zero buffer
      const px = new Uint8Array(w * h * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const flipped = new ImageData(w, h);
      for (let y = 0; y < h; y++) flipped.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      c.getContext("2d")!.putImageData(flipped, 0, 0);
      ev.pngs[ph] = c.toDataURL("image/png");

      layer.syncProjected();
      const dpr = w / (map.getContainer().clientWidth || 1);
      const stats: Record<string, CraftMetric> = {};
      // Oblique phases draw the mesh LIFTED off the ground point (altitude
      // placement + pitch): window on the projected drawn position, and wide
      // enough for a 200% oblique silhouette.
      const R = ph.startsWith("user") ? 200 : ph.startsWith("oblique") ? 150 : 70;
      for (const cr of list) {
        const pr = layer.getProjected().get(cr.id);
        const proj = pr
          ? { x: pr.x, y: pr.y }
          : map.project(new maplibregl.LngLat(cr.lon, cr.lat));
        if (!proj) continue;
        const cx = Math.round(proj.x * dpr);
        const cy = Math.round(h - proj.y * dpr);
        const x0 = Math.max(0, Math.min(w - 1, cx - R));
        const x1 = Math.max(x0, Math.min(w - 1, cx + R));
        const y0 = Math.max(0, Math.min(h - 1, cy - R));
        const y1 = Math.max(y0, Math.min(h - 1, cy + R));
        if (cx < 0 || cy < 0 || cx >= w || cy >= h) {
          stats[cr.id] = { colored: 0, bboxW: 0, bboxH: 0, fill: 0, comps: 0, plateaus: 0, mean: [0, 0, 0] };
          continue; // off-viewport: no metrics
        }
        const ww = x1 - x0 + 1, hh = y1 - y0 + 1;
        const mask = new Array<boolean>(ww * hh).fill(false);
        const lumas: number[] = [];
        let sr = 0, sg = 0, sb = 0, colored = 0;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let y = y0; y <= y1; y++)
          for (let x = x0; x <= x1; x++) {
            const i = (y * w + x) * 4;
            const r = px[i], g = px[i + 1], b = px[i + 2];
            if (!classify(cr.color, r, g, b)) continue;
            mask[(y - y0) * ww + (x - x0)] = true;
            colored++;
            sr += r; sg += g; sb += b;
            lumas.push((0.299 * r + 0.587 * g + 0.114 * b) / 255);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        stats[cr.id] = {
          colored,
          bboxW: maxX >= minX ? maxX - minX + 1 : 0,
          bboxH: maxY >= minY ? maxY - minY + 1 : 0,
          fill: maxX >= minX && maxY >= minY ? colored / ((maxX - minX + 1) * (maxY - minY + 1)) : 0,
          comps: components(mask, ww, hh, 4),
          plateaus: plateauCount(lumas),
          mean: colored ? [Math.round(sr / colored), Math.round(sg / colored), Math.round(sb / colored)] : [0, 0, 0],
        };
      }
      ev.stats[ph] = stats;
      const uploads = [...glUploads.values()]
        .filter((v) => v.length % 16 === 0 && v.length >= 16 && v.length <= 16 * 20)
        .map((v) => ({ n: v.length / 16, half: Number(v[15].toFixed(3)), pos: [v[0], v[1], v[2]].map((z) => Number(z.toFixed(3))) }));
      const projected: Record<string, { m: [number, number] | null; b: [number, number] }> = {};
      for (const cr of list) {
        const p = layer.getProjected().get(cr.id) as { x?: number; y?: number } | undefined;
        const bp = map.project(new maplibregl.LngLat(cr.lon, cr.lat));
        projected[cr.id] = {
          m: p && p.x != null && p.y != null ? [Math.round(p.x), Math.round(p.y)] : null,
          b: [Math.round(bp.x), Math.round(bp.y)],
        };
      }
      ev.audit[ph] = { uploads, projected };
      return true;
    }

    map.addLayer(layer as unknown as maplibregl.CustomLayerInterface);

    const setCraft = (list: Craft[]) => {
      phaseCraft = list;
      layer.setCraft(list);
    };
    const PROBE: Craft[] = [
  craft("probe-center", -87.0, 34.75, 8000, `af:C172@${CYAN}`, CYAN),
  craft("probe-east", -86.8, 34.75, 8000, `af:C172@${MAGENTA}`, MAGENTA),
  craft("probe-north", -87.0, 34.95, 8000, `af:C172@${YELLOW}`, YELLOW),
];

const phases: Array<[string, () => void | Promise<void>, Craft[]]> = [
      ["probe", () => { layer.setPlacement("altitude"); layer.setMeshes(true); layer.setIconScale(100); exagNow = 1; }, PROBE],
      ["solo-mesh", () => { layer.setPlacement("altitude"); layer.setMeshes(true); layer.setIconScale(200); exagNow = 1; }, SOLO],
      // Posture bisect: which knob kills the fixed-wing types at z9?
      ["solo-e20", () => { exagNow = 20; layer.setIconScale(100); }, SOLO],
      ["solo-e20z9", () => { exagNow = 20; layer.setMeshes(true); layer.setIconScale(200); }, SOLO],
      ["solo-meshoff", () => { exagNow = 1; layer.setMeshes(false); }, SOLO],
      ["solo-e4", () => { layer.setMeshes(true); exagNow = 4; }, SOLO],
      ["solo-surface9", () => { exagNow = 1; layer.setPlacement("surface"); }, SOLO],
      ["solo-z7e1", () => { layer.setPlacement("altitude"); map.setZoom(7); }, SOLO],
      ["solo-s100", () => { exagNow = 1; }, SOLO],
      ["solo-z3", () => { map.setZoom(3); exagNow = 20; }, SOLO],
      ["cluster-alt", () => { map.setZoom(9); exagNow = 1; layer.setIconScale(200); layer.setPlacement("altitude"); layer.setMeshes(true); }, CLUSTER],
      ["sealand-alt", () => { layer.setPlacement("altitude"); layer.setMeshes(true); }, SEALEND],
      ["sealand-black", () => {
        map.setLayoutProperty("land-fill", "visibility", "none");
        map.setLayoutProperty("sea-fill", "visibility", "none");
      }, SEALEND],
      // Wave-25 round 3: oblique ALTITUDE posture (the user's 2026-12-18
      // shots) at both icon sizes, pitch controls, and a low-AGL variant.
      ["oblique-p55-200", () => { map.setZoom(9); map.setPitch(55); map.setBearing(0); exagNow = 1; layer.setPlacement("altitude"); layer.setMeshes(true); layer.setIconScale(200); }, OBLIQUE],
      ["oblique-p55-100", () => { layer.setIconScale(100); }, OBLIQUE],
      ["oblique-p35-200", () => { map.setPitch(35); }, OBLIQUE],
      ["oblique-p0-200", () => { map.setPitch(0); }, OBLIQUE],
      ["oblique-low-200", () => { map.setPitch(55); }, OBLIQUE_LOW],
      ["oblique-low-meshoff", () => { layer.setMeshes(false); }, OBLIQUE_LOW],
      // Round 4: the user's banked nose-up oblique posture. apply may be async
      // (the bank ramp steps the heading through the turn smoother).
      ["user-a", async () => {
        map.jumpTo({ center: [-86.0, 34.8], zoom: 7, pitch: 50, bearing: 0 });
        exagNow = 4;
        layer.setPlacement("altitude");
        layer.setMeshes(true);
        layer.setIconScale(150);
      }, userBanked(45)],
      ["user-b", async () => {
        for (let k = 1; k <= 10; k++) {
          layer.setCraft(userBanked(45 + k * 5));
          await new Promise((r) => setTimeout(r, 40));
        }
        await new Promise((r) => setTimeout(r, 400));
      }, userBanked(95)],
      ["user-b-p0", async () => { map.setPitch(0); }, userBanked(95)],
      ["user-c-e12", async () => { map.setPitch(65); exagNow = 12; }, userBanked(95)],
      ["user-d-meshoff", async () => { map.setPitch(50); exagNow = 4; layer.setMeshes(false); }, userBanked(95)],
      // Large craft (mesh half): the fin bridge must resolve at ≥36 px.
      ["user-e-mesh9", async () => { map.jumpTo({ center: [-86.0, 34.8], zoom: 9, pitch: 50, bearing: 0 }); exagNow = 1; layer.setMeshes(true); layer.setIconScale(200); }, userBanked(95)],
    ];
    let target = 4;
    for (const [ph, apply, list] of phases) {
      phase = ph;
      capturedPhase = "";
      setCraft(list);
      await apply();
      captureAt = Math.max(target, frames + 2);
      const ok = await pumpFrames(map, () => capturedPhase === ph, 25000);
      if (!ok) ev.errors.push(`phase ${ph} never captured (frames=${frames})`);
      target = frames + 6;
    }

    ev.ok = true;
    try {
      map.remove();
    } catch {
      /* already gone */
    }
  } catch (e) {
    ev.errors.push(`${(e as Error)?.message ?? e}`);
  }
  return ev;
}