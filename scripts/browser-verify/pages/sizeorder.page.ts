import maplibregl from "maplibre-gl";
import {
  createAir3dLayer,
  projectCraftToScreen,
  worldMetersPerPx,
  type Air3dCraft,
} from "../../../src/map/air3d.js";
import { readBox, canvasPng, pumpFrames } from "./gl-util.js";

// In-page size/order verify case (bug wave 2026-12-03) — executed BY THE
// BROWSER. The attitude wave (98ff967) baked icon corner offsets as CONSTANT
// world meters from `worldMetersPerPx` — which is NOT the globe camera's
// px/m (the sphere is scaled worldSize/(2π·cos centerLat), plus the
// latitude error correction) — so icons landed too large and their drawn
// size varied with position/zoom instead of tracking the 2D craft-icons
// curve. Measurements:
//
//  1. SIZE: one craft on a 96×96 OPAQUE square raster: its cloud edge in CSS
//     px must equal the 2D intent (icon-size curve 0.5@z0→1.1@z9 × 48 CSS px)
//     at every zoom.
//  2. MIRROR: the layer's own projection mirror (projectCraftToScreen) must
//     predict the drawn size for a given meter intent — it is the scale the
//     fixed bake will trust, and the check pins that worldMetersPerPx is NOT
//     that scale.
//  3. POSITION: two probes (map center vs far offset) must draw the same
//     size ("random sizes across the map" = the sec-lat spread).
//  4. ASPECT: a tall-bar raster's cloud aspect must match the art.
//  5. ORDER: two overlapping craft (red drawn first, blue second) must show
//     a CLEAN boundary — blue covering red in the overlap, zero interleaved
//     (pepper) pixels: the depth-intersecting-sheets artifact.
//  6. OCCLUSION: a far-side craft must not punch through the globe.

export type SizeRow = {
  zoom: number;
  /** Measured square-cloud edge in CSS px. */
  px: number;
  /** 2D-intended edge in CSS px (icon-size curve × 48). */
  want: number;
  /** px/meter at the craft from the layer's projection mirror (max axis). */
  mirrorPxPerMeter: number;
  /** 1 / mirrorPxPerMeter — the camera's real meters-per-px (the bake scale). */
  cameraMetersPerPx: number;
  /** Nominal 256·2^z span in meters/px — what the pre-fix bake wrongly used. */
  nominalMetersPerPx: number;
  /** cameraMetersPerPx / nominalMetersPerPx — how far the nominal span is off
   * (the bug: ~2.4@z3 → ~3.8@z8, so icons drew that multiple too large). */
  nominalOverestimate: number;
};

export type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  dpr: number;
  sizes: SizeRow[];
  /** Cloud edges at the probe positions (same zoom, same intent). */
  positions: { zoom: number; centerPx: number; offsetPx: number } | null;
  aspect: { w: number; h: number; n: number } | null;
  overlap: {
    redPx: number;
    bluePx: number;
    boundaryAdj: number;
    pepper: number;
    blueOverRed: number;
    rowTransitions: number;
  } | null;
  farSide: { farPurplePx: number };
  canvasPng?: string;
};

const SQ = "verify:square"; // 96×96 opaque white
const ARROW = "verify:arrow"; // 96×96, 12×72 nose-up bar

function squareRaster(): ImageData {
  const d = new ImageData(96, 96);
  for (let i = 0; i < d.data.length; i += 4) {
    d.data[i] = 255;
    d.data[i + 1] = 255;
    d.data[i + 2] = 255;
    d.data[i + 3] = 255;
  }
  return d;
}
function arrowRaster(): ImageData {
  const d = new ImageData(96, 96);
  for (let y = 12; y < 84; y++)
    for (let x = 42; x < 54; x++) {
      const i = (y * 96 + x) * 4;
      d.data[i] = 255;
      d.data[i + 1] = 255;
      d.data[i + 2] = 255;
      d.data[i + 3] = 255;
    }
  return d;
}

// The 2D craft-icons contract (layers.ts): interpolate(zoom, 0→0.5, 9→1.1)
// on a 96 px raster at pixelRatio 2 → 48 CSS px at icon-size 1.
const icon2dPx = (zoom: number): number => 48 * (0.5 + (Math.min(Math.max(zoom, 0), 9) / 9) * 0.6);

/** Cloud box (device px) of one axis channel on the others dark. */
function cloudOf(px: Uint8Array, W: number, axis: 0 | 1 | 2): { n: number; w: number; h: number } | null {
  const o1 = axis === 0 ? 1 : 0;
  const o2 = axis === 2 ? 1 : 2;
  let n = 0;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < px.length; i += 4) {
    const v0 = px[i];
    const v1 = px[i + 1];
    const v2 = px[i + 2];
    const v = [v0, v1, v2][axis];
    if (v < 140 || [v0, v1, v2][o1] > 90 || [v0, v1, v2][o2] > 90) continue;
    n++;
    const p = i / 4;
    const x = p % W;
    const y = Math.floor(p / W);
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!n) return null;
  return { n, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function classifyOverlap(px: Uint8Array, W: number, H: number): Evidence["overlap"] {
  const isR = (x: number, y: number): boolean => {
    const i = (y * W + x) * 4;
    return px[i] > 140 && px[i + 1] < 90 && px[i + 2] < 90;
  };
  const isB = (x: number, y: number): boolean => {
    const i = (y * W + x) * 4;
    return px[i + 2] > 140 && px[i] < 90 && px[i + 1] < 90;
  };
  let redPx = 0;
  let bluePx = 0;
  let boundaryAdj = 0;
  let pepper = 0;
  let blueOverRed = 0; // blue pixel directly over a lone-red column above
  let rowTransitions = 0; // max red↔blue switches along any row
  for (let y = 0; y < H; y++) {
    let rowT = 0;
    let prev: 0 | 1 | 2 = 0;
    for (let x = 0; x < W; x++) {
      const here: 0 | 1 | 2 = isR(x, y) ? 1 : isB(x, y) ? 2 : 0;
      if (here !== 0 && prev !== 0 && here !== prev) rowT++;
      if (here !== 0) prev = here;
      if (isR(x, y)) redPx++;
      if (isB(x, y)) {
        bluePx++;
        // blue over lone red stacked in y = the later craft painted over the
        // earlier one (only happens with a real overlap region).
        for (let yy = y + 1; yy < Math.min(H, y + 40); yy++)
          if (isR(x, yy)) {
            blueOverRed++;
            break;
          } else if (isB(x, yy)) break;
      }
      if (x + 1 < W && ((isR(x, y) && isB(x + 1, y)) || (isB(x, y) && isR(x + 1, y)))) boundaryAdj++;
      if (y + 1 < H && ((isR(x, y) && isB(x, y + 1)) || (isB(x, y) && isR(x, y + 1)))) boundaryAdj++;
      // pepper: a red pixel sandwiched between two blues (interleaving, not
      // a boundary). A clean overlap has none.
      if (x > 0 && x + 1 < W && isR(x, y) && isB(x - 1, y) && isB(x + 1, y)) pepper++;
      if (y > 0 && y + 1 < H && isR(x, y) && isB(x, y - 1) && isB(x, y + 1)) pepper++;
    }
    rowTransitions = Math.max(rowTransitions, rowT);
  }
  return { redPx, bluePx, boundaryAdj, pepper, blueOverRed, rowTransitions };
}

async function settle(map: maplibregl.Map, renders: { n: number }, frames = 5): Promise<void> {
  const start = renders.n;
  const done = await pumpFrames(map, () => renders.n >= start + frames, 20000);
  if (!done) throw new Error("render pump timed out");
}

export async function run(): Promise<Evidence> {
  const ev: Evidence = {
    ok: false,
    errors: [],
    consoleWarns: [],
    dpr: 1,
    sizes: [],
    positions: null,
    aspect: null,
    overlap: null,
    farSide: { farPurplePx: -1 },
  };
  const realWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    ev.consoleWarns.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
    realWarn(...args);
  };

  try {
    const container = document.getElementById("scratch");
    if (!container) throw new Error("scratch container missing");
    const map = new maplibregl.Map({
      container,
      style: {
        version: 8,
        projection: { type: "globe" },
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#000000" } }],
      },
      center: [0, 30],
      zoom: 3,
      attributionControl: false,
    });
    await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
    await new Promise((r) => requestAnimationFrame(r));

    map.addImage(SQ, squareRaster(), { pixelRatio: 2 });
    map.addImage(ARROW, arrowRaster(), { pixelRatio: 2 });

    const renders = { n: 0 };
    const transformAccess = map as unknown as { transform?: { clipSpaceToPixelsMatrix?: ArrayLike<number> } };
    let lastPd: { mainMatrix: ArrayLike<number> } | null = null;
    const layer = createAir3dLayer({ exag: () => 20, zoom: () => map.getZoom() });
    let gl: WebGL2RenderingContext | null = null;
    const origAdd = layer.onAdd;
    layer.onAdd = function (m, context): void {
      gl = context;
      origAdd.call(layer, m, context);
    };
    const origRender = layer.render;
    const variantLog = new Set<string>();
    const renderProbe: string[] = [];
    layer.render = function (g, options): void {
      origRender.call(layer, g, options as never);
      if (renderProbe.length < 3 && renders.n >= 2) {
        // probe INSIDE the frame: anything hot on the surface right now?
        const all = readBox(g, 0, 0, map.getCanvas().width, map.getCanvas().height);
        let hot = 0;
        let op = 0;
        if (all)
          for (let i = 0; i < all.length; i += 4) {
            if (all[i] > 120 && all[i + 1] < 90 && all[i + 2] < 90) hot++;
            if (all[i + 3] >= 250) op++;
          }
        renderProbe.push(`hot=${hot} opaque=${op}`);
      }
      const o = options as unknown as {
        shaderData: { variantName: string };
        defaultProjectionData: { mainMatrix: ArrayLike<number>; projectionTransition: number };
      };
      variantLog.add(
        `${map.getZoom().toFixed(2)}:${o.shaderData.variantName}:t${o.defaultProjectionData.projectionTransition.toFixed(2)}`,
      );
      const pd = o.defaultProjectionData;
      lastPd = { mainMatrix: pd.mainMatrix };
      renders.n++;
    };
    map.addLayer(layer as unknown as maplibregl.CustomLayerInterface);

    const dpr = map.getCanvas().width / (map.getContainer().clientWidth || 1);
    ev.dpr = dpr;
    const canvas = map.getCanvas();
    const CW = canvas.width;
    const CH = canvas.height;
    if (!gl) throw new Error("layer.onAdd never received a GL context");
    const g = gl;

    const craftAt = (id: string, lon: number, icon: string, color: string): Air3dCraft => ({
      id,
      lon,
      lat: 30,
      altFt: 20000,
      icon,
      color,
      headingK: 0,
    });

    // Probes use saturated channel colors (the cloud detector wants a pure
    // channel on dark others — white would fail its own test).
    const cloudEdgeCss = (id: string, axis: 0 | 1 | 2, win = 320): { edge: number; cloud: { n: number; w: number; h: number } } => {
      layer.syncProjected(); // perf wave: the pick mirror is on-demand
      const apex = layer.getProjected().get(id);
      if (!apex) throw new Error(`no projected position for ${id}`);
      const cx = Math.round(apex.x * dpr);
      const cy = Math.round(CH - apex.y * dpr);
      const x0 = Math.max(0, Math.min(CW - win, cx - win / 2));
      const y0 = Math.max(0, Math.min(CH - win, cy - win / 2));
      const box = readBox(g, x0, y0, win, win);
      if (!box) throw new Error("readPixels failed");
      let cloud = cloudOf(box, win, axis);
      if (!cloud) {
        // Diagnostic: is there ANY colored pixel on the whole canvas, and where?
        const all = readBox(g, 0, 0, CW, CH);
        const whole = all ? cloudOf(all, CW, axis) : null;
        const anyRed = all ? [...all].filter((_, i) => i % 4 === 0 && all[i] > 120 && all[i + 1] < 90).length : 0;
        throw new Error(
          `no cloud pixels for ${id} (box ${x0},${y0},${win}, apex ${cx},${cy}); canvas-wide cloud=${JSON.stringify(whole)}, hot-red px ${anyRed}; variants=${[...variantLog].join(" ")}; probe=${renderProbe.join("|")}`,
        );
      }
      return { edge: Math.max(cloud.w, cloud.h) / dpr, cloud };
    };

    // mirror px/m at the craft: sample the quad's axes AND diagonals, keep the
    // max px/meter — the same worst-case scale the fix's cameraMetersPerPx
    // trusts. Comparing against worldMetersPerPx⁻¹ pins that the nominal span
    // is NOT the camera scale.
    const mirrorPxm = (id: string, lon: number): number => {
      if (!lastPd) throw new Error("no projection data yet");
      const dl = 0.0005;
      const c = craftAt(id, lon, SQ, "#ff0000");
      const c2p = transformAccess.transform!.clipSpaceToPixelsMatrix!;
      const mm = lastPd.mainMatrix;
      const latRad = (c.lat * Math.PI) / 180;
      const dEast = dl * (Math.PI / 180) * 6371008.8 * Math.cos(latRad);
      const dNorth = dl * (Math.PI / 180) * 6371008.8;
      const dDiag = Math.hypot(dEast, dNorth);
      const b = projectCraftToScreen(c, 20, true, mm, c2p);
      const step = (dlon: number, dlat: number, m: number): number => {
        const p = projectCraftToScreen({ ...c, lon: c.lon + dlon, lat: c.lat + dlat }, 20, true, mm, c2p);
        if (!p || !b) return 0;
        return Math.hypot(p.x - b.x, p.y - b.y) / m;
      };
      return Math.max(step(dl, 0, dEast), step(0, dl, dNorth), step(dl, dl, dDiag), step(dl, -dl, dDiag));
    };

    // ---- 1/2: size + mirror prediction across zooms ----------------------
    for (const zoom of [3, 1, 5, 8]) {
      map.jumpTo({ zoom });
      layer.setCraft([craftAt("sq", 0, SQ, "#ff0000")]);
      await settle(map, renders);
      const { edge } = cloudEdgeCss("sq", 0);
      const want = icon2dPx(zoom);
      const mPxm = mirrorPxm("sq", 0);
      const camMpp = 1 / mPxm;
      const nomMpp = worldMetersPerPx(zoom);
      ev.sizes.push({
        zoom,
        px: edge,
        want,
        mirrorPxPerMeter: mPxm,
        cameraMetersPerPx: camMpp,
        nominalMetersPerPx: nomMpp,
        nominalOverestimate: nomMpp / camMpp,
      });
    }

    // ---- 3: center vs offset position (z3) --------------------------------
    // Same camera, one craft per frame so the cloud detector measures a single
    // icon (two on screen merge into one bounding box). The pre-fix
    // constant-meter bake drew these wildly different sizes ("random sizes
    // across the map"); the camera-scale fix keeps them on the 2D curve.
    map.jumpTo({ zoom: 3 });
    layer.setCraft([craftAt("c0", 0, SQ, "#ff0000")]);
    await settle(map, renders);
    const centerPx = cloudEdgeCss("c0", 0).edge;
    layer.setCraft([craftAt("c1", 12, SQ, "#ff0000")]);
    await settle(map, renders);
    const offsetPx = cloudEdgeCss("c1", 0).edge;
    ev.positions = { zoom: 3, centerPx, offsetPx };

    // ---- 4: aspect (heading 0 arrow, z3) ----------------------------------
    layer.setCraft([craftAt("arr", 0, ARROW, "#00ff00")]);
    await settle(map, renders);
    {
      const r = cloudEdgeCss("arr", 1);
      ev.aspect = { w: r.cloud.w / dpr, h: r.cloud.h / dpr, n: r.cloud.n };
    }

    // ---- 5: overlap order --------------------------------------------------
    // Two craft at the SAME position/altitude, both level (coplanar quads —
    // the sheet-of-paper Z-fight the orientation wave shipped with per-corner
    // depth WRITE). Blue is drawn later, so a depth-clean bubble (write OFF)
    // paints blue over red with a straight boundary. With depth WRITE both
    // sheets sit at identical depth and the GPU Z-fights → salt-and-pepper.
    {
      map.jumpTo({ zoom: 4 });
      // Blue offset so the two squares overlap about half-way: a clean shared
      // boundary is visible (fully coplanar → blue simply covers red; also
      // correct, but nothing to measure). With per-corner depth WRITE the two
      // same-depth sheets Z-fight → salt-and-pepper; the write-off bubble
      // resolves them by draw order (blue cleanly over red).
      const red: Air3dCraft = { ...craftAt("red", 0, SQ, "#ff0000"), speedKt: 250 };
      const blue: Air3dCraft = { ...craftAt("blue", 0.22, SQ, "#0000ff"), speedKt: 250 };
      layer.setCraft([red, blue]);
      await settle(map, renders);
      layer.syncProjected(); // perf wave: the pick mirror is on-demand
      const a1 = layer.getProjected().get("red");
      const a2 = layer.getProjected().get("blue");
      if (!a1 || !a2) throw new Error("overlap craft not projected");
      const cx = Math.round(((a1.x + a2.x) / 2) * dpr);
      const cy = Math.round(CH - ((a1.y + a2.y) / 2) * dpr);
      const WIN = 160;
      const x0 = Math.max(0, Math.min(CW - WIN, cx - WIN / 2));
      const y0 = Math.max(0, Math.min(CH - WIN, cy - WIN / 2));
      const box = readBox(g, x0, y0, WIN, WIN);
      if (!box) throw new Error("overlap readPixels failed");
      ev.overlap = classifyOverlap(box, WIN, WIN);
    }

    // ---- 6: far-side occlusion ---------------------------------------------
    {
      map.jumpTo({ zoom: 0.8 });
      layer.setCraft([craftAt("far", 178, SQ, "#ff00ff")]);
      await settle(map, renders);
      const box = readBox(g, 0, 0, CW, CH);
      let purple = 0;
      if (box)
        for (let i = 0; i < box.length; i += 4)
          if (box[i] > 140 && box[i + 2] > 140 && box[i + 1] < 90) purple++;
      ev.farSide = { farPurplePx: purple };
      ev.canvasPng = canvasPng(g, CW, CH) ?? undefined;
    }

    ev.ok = true;
    try {
      map.remove();
    } catch {
      /* already gone */
    }
  } catch (e) {
    ev.errors.push(`${(e as Error)?.message ?? e}\n${(e as Error)?.stack ?? ""}`);
  }
  console.warn = realWarn;
  return ev;
}
