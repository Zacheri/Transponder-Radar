import maplibregl from "maplibre-gl";
import { createAir3dLayer } from "../../../src/map/air3d.js";

// In-page orientation verify case — executed BY THE BROWSER via Vite's live
// transform. Three craft share ONE tall-arrow raster but differ in color and
// attitude: heading 0 (red), heading 90 (green), heading 0 with a +40° pitch
// at altitude 0 (blue). The check is a pure canvas readback: each craft's
// colored pixel cloud must have the aspect its attitude implies (red taller
// than wide, green wider than tall), and the pitched ground craft must have
// NO cloud pixel below its own ground anchor (the elevation clamp keeps the
// wings above the surface). Under the old clip-space billboard every cloud
// was screen-aligned — both aspect checks were RED by construction.

export type Cloud = { n: number; w: number; h: number; x0: number; x1: number; y0: number; y1: number };

export type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  frames: number;
  clouds: Record<string, Cloud | null>;
  anchors: Record<string, { x: number; y: number } | null>;
  ground: { gy: number; cloudMaxY: number; cloud: number } | null;
  canvasPng?: string;
};

const ICON = "verify:arrow";

// TALL arrow raster (nose up): a 96-wide frame with an opaque vertical bar.
// Aspect at icon size ≈ 28 px tall × 8 px wide → the cloud's bounding box
// says which way the aircraft points.
function testRaster(): ImageData {
  const d = new ImageData(96, 96);
  for (let y = 12; y < 84; y++) {
    for (let x = 42; x < 54; x++) {
      const i = (y * 96 + x) * 4;
      d.data[i] = 255;
      d.data[i + 1] = 255;
      d.data[i + 2] = 255;
      d.data[i + 3] = 255;
    }
  }
  return d;
}

// vRateFpm for ≈ +40° at 450 kt: tan(40°)·231.5 m/s → 38.2k fpm (inside the
// ±45° clamp, so the clamp is not what makes this craft special — the ground
// clamp is what keeps its tail out of the sphere).
const AIR = [
  { id: "north", lon: 0, lat: 30, altFt: 20000, icon: ICON, color: "#ff0000", headingK: 0 },
  { id: "east", lon: 10, lat: 30, altFt: 20000, icon: ICON, color: "#00ff00", headingK: 90 },
  {
    id: "ground", lon: -10, lat: 30, altFt: 0, icon: ICON, color: "#0000ff",
    headingK: 0, speedKt: 450, vRateFpm: 38200,
  },
];
const PRIMARY: Record<string, 0 | 1 | 2> = { north: 0, east: 1, ground: 2 };

function readBox(gl: WebGL2RenderingContext, x: number, y: number, w: number, h: number): Uint8Array | null {
  const px = new Uint8Array(w * h * 4);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  } catch {
    return null;
  }
  return px;
}

function cloudOf(px: Uint8Array, axis: 0 | 1 | 2): Cloud | null {
  const other = [0, 1, 2].filter((c) => c !== axis) as [number, number];
  let n = 0;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  const W = Math.round(Math.sqrt(px.length / 4));
  for (let i = 0; i < px.length; i += 4) {
    const v = [px[i], px[i + 1], px[i + 2]];
    if (v[axis] < 200 || v[other[0]] > 110 || v[other[1]] > 110) continue; // icon body only (0.7 leader lines stay below 200)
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
  return { n, w: x1 - x0 + 1, h: y1 - y0 + 1, x0, x1, y0, y1 };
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
  const ev: Evidence = {
    ok: false,
    errors: [],
    consoleWarns: [],
    frames: 0,
    clouds: {},
    anchors: {},
    ground: null,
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

    map.addImage(ICON, testRaster(), { pixelRatio: 2 });

    const layer = createAir3dLayer({
      exag: () => 20,
      zoom: () => map.getZoom(),
    });

    // The painter hands its real context to onAdd — capture it for readPixels
    // (canvas.getContext on maplibre's canvas can return null on attribute
    // mismatch, the context argument is the honest one).
    let gl: WebGL2RenderingContext | null = null;
    const origAdd = layer.onAdd;
    layer.onAdd = function (m, context): void {
      gl = context;
      origAdd.call(layer, m, context);
    };
    const origRender = layer.render;
    layer.render = function (g, options): void {
      origRender.call(layer, g, options as never);
      ev.frames++;
    };

    layer.setCraft(AIR);
    map.addLayer(layer as unknown as maplibregl.CustomLayerInterface);
    await pumpFrames(map, () => ev.frames >= 6, 25000);
    layer.syncProjected(); // perf wave: the pick mirror is on-demand

    const dpr = map.getCanvas().width / (map.getContainer().clientWidth || 1);
    const H = map.getCanvas().height;
    const WIN = 160;
    if (!gl) throw new Error("layer.onAdd never received a GL context");
    for (const c of AIR) {
      const apex = layer.getProjected().get(c.id) ?? null;
      if (!apex) {
        ev.clouds[c.id] = null;
        ev.anchors[c.id] = null;
        continue;
      }
      ev.anchors[c.id] = { x: apex.x, y: apex.y };
      const cx = Math.round(apex.x * dpr);
      const cy = Math.round(H - apex.y * dpr); // readPixels origin is bottom-left
      const x0 = Math.max(0, Math.min(map.getCanvas().width - WIN, cx - WIN / 2));
      const y0 = Math.max(0, Math.min(H - WIN, cy - WIN / 2));
      const box = readBox(gl, x0, y0, WIN, WIN);
      ev.clouds[c.id] = box ? cloudOf(box, PRIMARY[c.id]) : null;
      if (c.id === "ground") {
        // Cloud bottom (readPixels y up) vs the craft's own ground-point y:
        // everything drawn BELOW the ground point (larger screen y-down, i.e.
        // smaller readPixels y here) is a wing clipping through the surface.
        const ground = map.project(new maplibregl.LngLat(c.lon, c.lat));
        const gy = Math.round(H - ground.y * dpr);
        const cloud = ev.clouds[c.id];
        ev.ground = {
          gy,
          cloudMaxY: cloud ? H - (y0 + cloud.y0) : -1, // screen-down-most cloud px
          cloud: cloud?.n ?? 0,
        };
      }
    }

    // Eyeball artifact.
    {
      const px = readBox(gl, 0, 0, map.getCanvas().width, map.getCanvas().height);
      if (px) {
        const w = map.getCanvas().width;
        const h = map.getCanvas().height;
        const cnv = document.createElement("canvas");
        cnv.width = w;
        cnv.height = h;
        const img = new Uint8ClampedArray(px.buffer.slice(px.byteOffset, px.byteOffset + px.byteLength));
        const flipped = new ImageData(img as Uint8ClampedArray<ArrayBuffer>, w, h);
        const back = new ImageData(w, h);
        for (let y = 0; y < h; y++) back.data.set(flipped.data.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
        cnv.getContext("2d")!.putImageData(back, 0, 0);
        ev.canvasPng = cnv.toDataURL("image/png");
      }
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
