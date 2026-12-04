import maplibregl from "maplibre-gl";
import {
  AIR3D_AIR_HIDE_FILTER,
} from "../../../src/map/air3d-wiring.js";
import {
  AIR3D_LAYER_ID,
  createAir3dLayer,
  projectCraftToScreen,
  type Air3dCraft,
} from "../../../src/map/air3d.js";
import { addTrackLayers, setTrailData } from "../../../src/map/trackLayers.js";
import { addHotzoneLayer, setHotzones } from "../../../src/map/hotzone.js";
import { addRegionLayers, setRegionData } from "../../../src/map/regions.js";
import type { Region } from "../../../src/data/regions.js";
import { pumpFrames, readBox, canvasPng } from "./gl-util.js";

// In-page `walls` verify case — executed BY THE BROWSER. Reproduces the
// "section/hot-zone walls occlude craft and trails" bug (tilted globe, user
// report 2026-12-04): the translucent fill-extrusion walls ran their depth-
// only prepass (LEQUAL ReadWrite) at their style-order position BELOW the
// craft layers, so air-3d (3d custom, depth TEST on) and its lifted trail
// depth-failed against the near wall face — craft and trail pixels vanished
// behind the glass. Fix: walls paint at the very TOP of the style (appended,
// no before-id) — they tint over content instead of depth-burying it.
//
// Geometry law (why the case self-searches for a camera): a ray at 45° pitch
// from a high-zoom camera crosses a 50 km wall far above its top, so walls
// only occlude within wall-height/tan(pitch) behind them AND when their band
// is taller than a screen icon — a narrow zoom window. The case sweeps
// zoom × center-lat, projects the section box's south (near) wall face and
// the craft through the app's own projectCraftToScreen, and keeps the first
// config whose band contains both craft (centers ≥ ICON_MARGIN px inside the
// band edges — a depth cut could then not leave even half a cloud). No such
// config ⇒ hard FAIL (a vacuous pass is impossible).
//
// Phases: A = air-3d on (the real enable state: layer added, air-hide filter
// on the flat layer, flat trail hidden), B = air-3d removed (the real
// disable state: flat icons + ground trail). Per phase: both craft icon
// clouds, trail pixels inside the wall band, and both wall bands (section
// cyan / hot-zone magenta) counted from full-canvas readPixels taken at
// end-of-render (map "render" event).
//
// Color plan (every detector is channel-DOMINANCE so 0.5/0.35-alpha blends
// over black stay classified): craft red #ff0000 / green #00ff00, trail
// orange #ff8800 (detector also accepts its cyan-tinted form ≈ (147,116,62)
// — after the walls-last fix the trail rides UNDER the wall tint by design),
// section wall cyan REGION_COLORS.adsb #4fc3f7 (0.5), hot-zone wall magenta
// #ff00ff (0.35). At the chosen camera the magenta band sits below the
// section band: visibly rendered, out of the craft/trail rows.

export type PhaseCounts = {
  redPx: number;
  greenPx: number;
  trailPx: number;
  trailInBandPx: number;
  cyanPx: number;
  magentaPx: number;
  frames: number;
};

export type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  camera: { centerLat: number; zoom: number; pitch: number } | null;
  quad: { x: number; y: number }[] | null;
  craftInQuad: { red: boolean; green: boolean };
  trailVertsInBand: number;
  quadAreaPx: number;
  sweep: string[];
  phaseA: PhaseCounts | null;
  phaseB: PhaseCounts | null;
  pngA?: string;
  pngB?: string;
};

// Section box: near face at lat 30, walls 50 km. The case picks zoom ~9,
// where the band is ~115 px tall (over twice an icon) and 0.28-0.38° behind
// the wall still sits under the wall top at auto-like exaggeration (FL250
// rides ~8 km vs the 50 km top).
const BOX = { s: 30, n: 30.8, w: -4, e: 4 };
// Hot-zone box south of the section wall, sized so its band renders below
// the section band and off the craft/trail rows (visibility check only).
const HZ = { s: 29.85, n: 29.9, w: -0.5, e: -0.3 };
const RED = { lon: -0.6, lat: 30.28 };
const GREEN = { lon: 0.6, lat: 30.38 };
const TRAIL_LAT = 30.25;
const TRAIL_W = 1.2;
const TRAIL_COLOR = "#ff8800";
const EXAG = 1; // auto-like: world lift ≈ real altitude ⇒ craft sit under the wall top
const ALT_FT = 25000;
const WALL_FT = 50000 / 0.3048; // fill-extrusion-height 50 km, in feet
const ICON_MARGIN = 30; // craft centers ≥ this many px inside the band edges (≥ half-icon, so a depth cut cannot leave half a cloud and pass)
const TRAIL_MARGIN = 3;
const SQ = "vx:square"; // white 96×96 (air-3d colors it per-craft)

const whiteSquare = (): ImageData => {
  const d = new ImageData(96, 96);
  for (let i = 0; i < d.data.length; i += 4) {
    d.data[i] = 255;
    d.data[i + 1] = 255;
    d.data[i + 2] = 255;
    d.data[i + 3] = 255;
  }
  return d;
};
const tintedSquare = (r: number, g: number, b: number): ImageData => {
  const d = new ImageData(96, 96);
  for (let y = 16; y < 80; y++)
    for (let x = 16; x < 80; x++) {
      const i = (y * 96 + x) * 4;
      d.data[i] = r;
      d.data[i + 1] = g;
      d.data[i + 2] = b;
      d.data[i + 3] = 255;
    }
  return d;
};

const craft = (id: string, lon: number, lat: number, altFt: number, color: string): Air3dCraft => ({
  id,
  lon,
  lat,
  altFt,
  icon: SQ,
  color,
});

// Channel-dominance detectors over black — a raw wall band never counts as a
// craft. The red floor also accepts the wall-TINTED craft of the fixed state
// (red under the 0.5 cyan wall ≈ (150,50,65)); the trail detector accepts
// raw #ff8800 and its cyan-tinted form. Nothing else reaches these boxes:
// cyan band over black ≈ (40,97,123) (b too high for trail, r too low for
// red), magenta wall (89,0,89) (g floor), region bg (24,72,96).
const isRed = (r: number, g: number, b: number): boolean =>
  r >= 140 && r - g >= 60 && r - b >= 30 && g <= 130 && b <= 130;
const isGreen = (r: number, g: number, b: number): boolean =>
  g >= 140 && g - r >= 45 && g - b >= 45 && r <= 110 && b <= 140;
const isTrail = (r: number, g: number, b: number): boolean =>
  r >= 200 && g >= 90 && g <= 190 && b <= 60 && r - g >= 60
  // Measured tinted trail (full-coverage pixels, wall over trail over fill):
  // air-3d strip ≈ (143,129,85), flat trail ≈ (141,153,126). Signature:
  // r≈g≫b, warm-neutral. Guards: fill+wall ≈ (44,109,138) r too low; red
  // craft/tinted ≈ (150,50,65) g too low and r−g too wide; leaders r−g≥25;
  // green craft ≈ (20,176,62) r too low; terrain+wall r < 110.
  || (r >= 110 && r <= 180 && g >= 105 && g <= 175 && b >= 60 && b <= 145
      && r - g <= 20 && r - g >= -40 && g - b >= 15 && r - b >= 5);
const isCyanBand = (r: number, g: number, b: number): boolean =>
  b >= 110 && b - g >= 15 && b - g <= 70 && g >= 70 && r <= 90;
const isMagentaBand = (r: number, g: number, b: number): boolean =>
  r >= 70 && b >= 70 && g <= 60 && Math.abs(r - b) <= 45;

function inPoly(x: number, y: number, pts: { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [a, b] = [pts[i], pts[j]];
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function polyArea(pts: { x: number; y: number }[]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++)
    a += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
  return Math.abs(a / 2);
}

const emptyCounts = (): PhaseCounts => ({
  redPx: 0,
  greenPx: 0,
  trailPx: 0,
  trailInBandPx: 0,
  cyanPx: 0,
  magentaPx: 0,
  frames: 0,
});

export async function run(): Promise<Evidence> {
  const ev: Evidence = {
    ok: false,
    errors: [],
    consoleWarns: [],
    camera: null,
    quad: null,
    craftInQuad: { red: false, green: false },
    trailVertsInBand: 0,
    quadAreaPx: 0,
    sweep: [],
    phaseA: null,
    phaseB: null,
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
      zoom: 2.5,
      attributionControl: false,
    });
    await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
    await new Promise((r) => requestAnimationFrame(r));

    map.addImage(SQ, whiteSquare(), { pixelRatio: 2 });
    map.addImage("vx:red", tintedSquare(255, 0, 0), { pixelRatio: 2 });
    map.addImage("vx:green", tintedSquare(0, 255, 0), { pixelRatio: 2 });

    // Matrix probe: a no-draw 2D custom layer captures defaultProjectionData
    // .mainMatrix every frame — including phase B, when no 3D layer is left
    // and "2d" keeps the opaque-pass cutoff (and the painter) untouched.
    let mainMatrix: ArrayLike<number> | null = null;
    const probe = {
      id: "vx:matrix-probe",
      type: "custom" as const,
      renderingMode: "2d" as const,
      render: (_gl: WebGL2RenderingContext, options: unknown) => {
        const o = options as { defaultProjectionData?: { mainMatrix?: ArrayLike<number> } };
        if (o?.defaultProjectionData?.mainMatrix) mainMatrix = o.defaultProjectionData.mainMatrix;
      },
    };
    map.addLayer(probe as unknown as maplibregl.CustomLayerInterface);

    // The real chain, the real shipped adders — same insertion order as
    // setupStyleLayers: craft layer first (before-id anchor), then trails,
    // hot zones, regions.
    map.addSource("craft-src", {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: { type: "Point", coordinates: [RED.lon, RED.lat] }, properties: { img: "vx:red", domain: "air" } },
          { type: "Feature", geometry: { type: "Point", coordinates: [GREEN.lon, GREEN.lat] }, properties: { img: "vx:green", domain: "air" } },
        ],
      },
    });
    map.addLayer({
      id: "craft-icons",
      type: "symbol",
      source: "craft-src",
      layout: {
        "icon-image": ["get", "img"],
        "icon-size": 0.6,
        "icon-ignore-placement": true,
        "icon-allow-overlap": true,
      },
    } as never);
    addTrackLayers(map);
    addHotzoneLayer(map);
    addRegionLayers(map);

    const region: Region = { id: "sec", kind: "adsb", b: [[BOX.s, BOX.w], [BOX.n, BOX.e]] };
    setRegionData(map, [region]);
    setHotzones(map, [
      {
        center: { lon: (HZ.w + HZ.e) / 2, lat: (HZ.s + HZ.n) / 2 },
        halfW: (HZ.e - HZ.w) / 2,
        halfH: (HZ.n - HZ.s) / 2,
        count: 1,
        color: "#ff00ff",
      },
    ]);
    const trailPath = [
      { lon: -TRAIL_W, lat: TRAIL_LAT },
      { lon: 0, lat: TRAIL_LAT },
      { lon: TRAIL_W, lat: TRAIL_LAT },
    ];
    setTrailData(map, trailPath, TRAIL_COLOR);
    map.setPaintProperty("flight-trail", "line-width", 10); // harness gain: at 2 px the tinted trail is 1-2 AA pixels

    const layer = createAir3dLayer({
      exag: () => EXAG,
      zoom: () => map.getZoom(),
      trailColor: () => TRAIL_COLOR,
    });
    layer.setCraft([
      craft("red", RED.lon, RED.lat, ALT_FT, "#ff0000"),
      craft("green", GREEN.lon, GREEN.lat, ALT_FT, "#00ff00"),
    ]);
    layer.setTrail(trailPath.map((p) => ({ lon: p.lon, lat: p.lat, altFt: ALT_FT })));

    const dpr = map.getCanvas().width / (map.getContainer().clientWidth || 1);
    const gl = map.getCanvas().getContext("webgl2") as WebGL2RenderingContext | null;
    if (!gl) throw new Error("no WebGL2 context");
    const CW = map.getCanvas().width;
    const CH = map.getCanvas().height;

    // ---- camera sweep: first config with both craft behind the wall band --
    const c2p = (map as unknown as { transform: { clipSpaceToPixelsMatrix: ArrayLike<number> } })
      .transform.clipSpaceToPixelsMatrix;
    const project = (mm: ArrayLike<number>, lon: number, lat: number, altFt: number) => {
      const p = projectCraftToScreen(craft("q", lon, lat, altFt, ""), EXAG, true, mm, c2p);
      return p ? { x: p.x * dpr, y: CH - p.y * dpr } : null; // readPixels (GL bottom-left) space
    };
    const wallQuad = (centerLat: number, zoom: number, pitch: number) => {
      map.jumpTo({ center: [0, centerLat], zoom, pitch, bearing: 0 });
      if (!mainMatrix) return null;
      const mm = mainMatrix;
      const b1 = project(mm, BOX.w, BOX.s, 0);
      const b2 = project(mm, BOX.e, BOX.s, 0);
      const t1 = project(mm, BOX.w, BOX.s, WALL_FT);
      const t2 = project(mm, BOX.e, BOX.s, WALL_FT);
      if (!b1 || !b2 || !t1 || !t2) return null;
      return [b1, b2, t2, t1]; // GL-origin (bottom-left), upright band quad
    };
    const bandOf = (q: { x: number; y: number }[]) => {
      let y0 = Infinity;
      let y1 = -Infinity;
      for (const p of q) {
        y0 = Math.min(y0, p.y);
        y1 = Math.max(y1, p.y);
      }
      return { y0, y1 };
    };

    let chosen: { centerLat: number; zoom: number; pitch: number } | null = null;
    let quad: { x: number; y: number }[] | null = null;
    let band: { y0: number; y1: number } | null = null;
    outer: for (const zoom of [9, 10, 8.5, 9.5]) {
      for (const off of [0.35, 0.5, 0.25, 0.65]) {
        const centerLat = BOX.s - off;
        map.jumpTo({ center: [0, centerLat], zoom, pitch: 45, bearing: 0 });
        await pumpFrames(map, () => false, 120); // let one frame through for the probe
        if (!mainMatrix) break;
        const q = wallQuad(centerLat, zoom, 45);
        if (!q) continue;
        const m2 = mainMatrix;
        const cr = project(m2, RED.lon, RED.lat, ALT_FT);
        const cg = project(m2, GREEN.lon, GREEN.lat, ALT_FT);
        if (!cr || !cg) {
          ev.sweep.push(`z${zoom} off${off}: craft off-globe`);
          continue;
        }
        const e = bandOf(q);
        const deep = (p: { x: number; y: number }) =>
          inPoly(p.x, p.y, q) &&
          p.y > e.y0 + ICON_MARGIN &&
          p.y < e.y1 - ICON_MARGIN &&
          p.x > ICON_MARGIN &&
          p.x < CW - ICON_MARGIN;
        const rIn = deep(cr);
        const gIn = deep(cg);
        const area = polyArea(q);
        ev.sweep.push(`z${zoom} off${off}: red=${rIn} green=${gIn} area=${Math.round(area)}`);
        if (rIn && gIn && area >= 15000) {
          chosen = { centerLat, zoom, pitch: 45 };
          quad = q;
          band = e;
          break outer;
        }
      }
    }
    if (!chosen || !quad || !band) {
      ev.errors.push(`no occluding camera config found; sweep: ${ev.sweep.join(" | ")}`);
      ev.ok = true;
      return ev;
    }
    ev.camera = chosen;
    ev.quad = quad;
    ev.quadAreaPx = polyArea(quad);
    map.jumpTo(chosen);

    // membership for the lifted trail vertices (phase A geometry)
    {
      const pts = await new Promise<{ x: number; y: number }[]>((res) => {
        const once = () => {
          if (!mainMatrix) return res([]);
          res(
            trailPath
              .map((p) => project(mainMatrix!, p.lon, p.lat, ALT_FT))
              .filter((p): p is { x: number; y: number } => p != null),
          );
        };
        map.once("render", once);
        map.triggerRepaint();
      });
      const e = band;
      ev.trailVertsInBand = pts.filter(
        (p) => inPoly(p.x, p.y, quad!) && p.y > e.y0 + TRAIL_MARGIN && p.y < e.y1 - TRAIL_MARGIN,
      ).length;
    }

    // ---- capture machinery -------------------------------------------------
    const capture = (): PhaseCounts => {
      const px = readBox(gl, 0, 0, CW, CH);
      const c = emptyCounts();
      if (!px || !quad || !band) return c;
      const { y0, y1 } = band;
      for (let y = 0; y < CH; y++) {
        for (let x = 0; x < CW; x++) {
          const i = (y * CW + x) * 4;
          const r = px[i], g = px[i + 1], b = px[i + 2];
          if (isRed(r, g, b)) c.redPx++;
          if (isGreen(r, g, b)) c.greenPx++;
          if (isTrail(r, g, b)) {
            c.trailPx++;
            if (inPoly(x, y, quad) && y > y0 + TRAIL_MARGIN && y < y1 - TRAIL_MARGIN)
              c.trailInBandPx++;
          }
          if (isCyanBand(r, g, b)) c.cyanPx++;
          if (isMagentaBand(r, g, b)) c.magentaPx++;
        }
      }
      return c;
    };
    const mergeMax = (into: PhaseCounts, s: PhaseCounts): void => {
      into.redPx = Math.max(into.redPx, s.redPx);
      into.greenPx = Math.max(into.greenPx, s.greenPx);
      into.trailPx = Math.max(into.trailPx, s.trailPx);
      into.trailInBandPx = Math.max(into.trailInBandPx, s.trailInBandPx);
      into.cyanPx = Math.max(into.cyanPx, s.cyanPx);
      into.magentaPx = Math.max(into.magentaPx, s.magentaPx);
      into.frames++;
    };
    const capturePhase = async (): Promise<PhaseCounts> => {
      const agg = emptyCounts();
      await new Promise<void>((res) => {
        const tick = () => {
          mergeMax(agg, capture());
          if (agg.frames >= 12) return res();
          map.once("render", tick);
          map.triggerRepaint();
        };
        map.once("render", tick);
        map.triggerRepaint();
      });
      return agg;
    };

    // ---- phase A: air-3d ON (the wiring state: air-hide filter on the flat
    // layer, flat trail hidden — a faithful copy of createAir3dWiring.sync) --
    map.addLayer(layer as unknown as maplibregl.CustomLayerInterface, "craft-icons");
    map.setFilter("craft-icons", AIR3D_AIR_HIDE_FILTER as unknown as maplibregl.FilterSpecification);
    map.setLayoutProperty("flight-trail", "visibility", "none");
    await pumpFrames(map, () => false, 2500);
    ev.phaseA = await capturePhase();
    ev.pngA = canvasPng(gl, CW, CH) ?? undefined;

    // ---- phase B: air-3d OFF (layer removed, flat layer restored) ---------
    map.removeLayer(AIR3D_LAYER_ID);
    layer.dispose();
    map.setFilter("craft-icons", null);
    map.setLayoutProperty("flight-trail", "visibility", "visible");
    await pumpFrames(map, () => false, 2500);
    ev.phaseB = await capturePhase();
    ev.pngB = canvasPng(gl, CW, CH) ?? undefined;

    // craft-in-band re-check against the settled chosen camera
    if (mainMatrix && band) {
      const mm = mainMatrix;
      const deep = (p: { x: number; y: number } | null) =>
        p != null &&
        inPoly(p.x, p.y, quad!) &&
        p.y > band.y0 + ICON_MARGIN &&
        p.y < band.y1 - ICON_MARGIN;
      ev.craftInQuad = {
        red: deep(project(mm, RED.lon, RED.lat, ALT_FT)),
        green: deep(project(mm, GREEN.lon, GREEN.lat, ALT_FT)),
      };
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
