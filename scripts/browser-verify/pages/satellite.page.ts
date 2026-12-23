import maplibregl from "maplibre-gl";
import {
  gibsStyle,
  satelliteStyle,
  SAT_LAYER_ID,
  CARTO_SOURCE_ID,
  CARTO_LABELS_ID,
  ESRI_ROADS_ID,
  type SatProduct,
} from "../../../src/map/basemap.js";
import { readBox, canvasPng, boxStats, type BoxStats } from "./gl-util.js";

// In-page satellite basemap case (bug wave 2026-12-03) — executed BY THE
// BROWSER. Boots real `gibsStyle()`/`satelliteStyle()` styles on globe and
// measures real framebuffer coverage per condition:
//   - opaqueFrac (tile coverage: alpha 0 = gap in the raster mosaic)
//   - brightFrac (non-black fraction of covered pixels: the uniform-black
//     "missing composite" signature is covered-but-black)
// The date AND product are passed in (Node-side per-product sweep, wave 21)
// so an upstream black day cannot masquerade as a client bug. Centered on the
// subsolar point so the sampled box is guaranteed daytime.

export type Condition = {
  name: string;
  zoom: number;
  pitch: number;
  blend: number; // 100 → pure gibsStyle; <100 → satelliteStyle's wave-22
  //   rework stack: satellite at FULL brightness, roads/labels overlays at
  //   (100 − blend) — no carto base source under the imagery at all
};

export type CondResult = {
  name: string;
  rasterOpacity: unknown;
  cartoSource: boolean;
  // Wave-22 rework / wave-27-A overlay evidence (blend cases): the labels and
  // roads overlays ride at (100 − blend)/100; undefined when the layer is
  // absent. `sources` names every source id the applied style carries.
  labelsOpacity?: unknown;
  roadsOpacity?: unknown;
  sources?: string[];
  center: { opaqueFrac: number; brightFrac: number; meanLuma: number };
  upper: { opaqueFrac: number; brightFrac: number; meanLuma: number };
  png?: string;
};

export type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  results: CondResult[];
};

export async function run(arg: unknown): Promise<Evidence> {
  const { conditions, date, product } = arg as {
    conditions: Condition[];
    date: string;
    product?: SatProduct;
  };
  const ev: Evidence = { ok: false, errors: [], consoleWarns: [], results: [] };
  const realWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    ev.consoleWarns.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
    realWarn(...args);
  };
  try {
    const container = document.getElementById("scratch");
    if (!container) throw new Error("scratch container missing");
    // Subsolar-ish point (December declination ≈ -22°): the sampled box is
    // daytime by construction.
    const now = new Date();
    const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
    const subsolarLon = -((utcHours - 12) * 15);

    for (const cond of conditions) {
      const style =
        cond.blend >= 100
          ? { ...gibsStyle(date, product), projection: { type: "globe" as const } }
          : {
              ...satelliteStyle("gibs", { date, product, blend: cond.blend, cartoAvailable: true }),
              projection: { type: "globe" as const },
            };
      const map = new maplibregl.Map({
        container,
        style,
        center: [subsolarLon, -20],
        zoom: cond.zoom,
        pitch: cond.pitch,
        attributionControl: false,
      });
      const renders = { n: 0 };
      map.on("render", () => renders.n++);
      await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));

      // Poll coverage until two consecutive reads agree (tiles arrived and
      // the raster fade finished), then read in the same task as a render.
      const canvas = map.getCanvas();
      const CW = canvas.width;
      const CH = canvas.height;
      // maplibre 5.24.1 exposes no public Map#getContext; the painter holds
      // the real context (painter.context.gl) and the canvas returns the same
      // object (an HTMLCanvasElement hands back its existing webgl2 context).
      const gl =
        (map as unknown as { painter?: { context?: { gl?: WebGL2RenderingContext } } }).painter?.context?.gl ??
        (canvas.getContext("webgl2") as WebGL2RenderingContext | null);
      if (!gl) throw new Error("no WebGL context from map");
      const dpr = CW / (map.getContainer().clientWidth || CW);
      // The globe is a disc of radius ≈ worldSize/π (worldSize = 256·2^z CSS
      // px). At z1 that disc (~326 px) is SMALLER than a fixed 300 px box, so a
      // fixed box pokes into space (opaque 0.809) — correct behaviour, not a
      // gap. Size the box to stay inscribed in the disc at every zoom, and under
      // pitch sample the lower third where the tilted globe is guaranteed to be
      // (the near-horizon band runs off the top of the frame under 45°).
      const discR = (256 * 2 ** cond.zoom) * dpr / Math.PI;
      const BOX = Math.max(80, Math.min(300, (discR * 2) / Math.SQRT2 * 0.62));
      // readPixels on the default framebuffer (preserveDrawingBuffer: false)
      // returns UNDEFINED content outside the frame that drew it — that's the
      // flaky all-black/NaN reads this case hit between runs. So every read
      // runs synchronously inside a `render` callback, and we accept only after
      // `stable` consecutive in-frame reads agree on a non-degenerate frame.
      // reads synchronously at the END of a maplibre render (the same place
      // sizeorder.page reads inside layer.render), gated by a flag so it only
      // runs while polling. A persistent handler is required: once("render")+
      // triggerRepaint resolves the read on the NEXT rAF, after the function
      // has returned — the classic async-read trap that yielded flaky blacks.
      let captured: { center: BoxStats; upper: BoxStats } | null = null;
      // Read through a function: TS control-flow narrows `captured` to `null`
      // across the callback boundary (it can't see the render handler assign
      // it), which would type the poll result as `never`.
      const getCaptured = () => captured;
      let capturing = false;
      let wantPng = false;
      let pngData: string | null = null;
      map.on("render", () => {
        if (!capturing) return;
        const px = readBox(gl!, 0, 0, CW, CH);
        if (!px) return;
        const cx0 = Math.max(0, Math.round((CW - BOX) / 2));
        const cy0 = cond.pitch > 0 ? Math.max(0, Math.round((CH - BOX) / 2) - 80) : Math.max(0, Math.round((CH - BOX) / 2));
        const w = Math.min(BOX, CW);
        const h = Math.min(BOX, CH);
        captured = {
          center: boxStats(px, CW, cx0, cy0, w, h),
          upper: boxStats(px, CW, cx0, Math.min(CH - h, cy0 + h), w, h),
        };
        if (wantPng) pngData = canvasPng(gl!, CW, CH);
      });
      const nextRender = () =>
        new Promise<void>((resolve) => {
          map.once("render", () => resolve());
          map.triggerRepaint();
        });
      let last = { center: { n: 0, opaqueFrac: 0, brightFrac: 0, meanLuma: 0 }, upper: { n: 0, opaqueFrac: 0, brightFrac: 0, meanLuma: 0 } };
      let prevKey = "";
      let stable = 0;
      const t0 = performance.now();
      capturing = true;
      while (performance.now() - t0 < 25_000) {
        captured = null;
        await nextRender(); // exactly one render; the handler fills `captured` sync
        const s = getCaptured();
        if (!s || !Number.isFinite(s.center.meanLuma)) {
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }
        last = s;
        const key = `${s.center.opaqueFrac.toFixed(4)}|${s.center.brightFrac.toFixed(4)}|${s.center.meanLuma.toFixed(1)}`;
        if (key === prevKey && s.center.opaqueFrac > 0.25 && s.center.brightFrac > 0.01) stable++;
        else stable = 0;
        prevKey = key;
        if (stable >= 3) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (cond.name === "z2-p0") {
        wantPng = true;
        await nextRender();
        wantPng = false;
      }
      capturing = false;
      // getPaintProperty throws for an absent layer (gibsStyle carries no
      // overlays) — undefined means "layer not in the applied style".
      const paintOf = (layer: string, prop: string): unknown => {
        try {
          return map.getPaintProperty(layer, prop);
        } catch {
          return undefined;
        }
      };
      const res: CondResult = {
        name: cond.name,
        rasterOpacity: map.getPaintProperty(SAT_LAYER_ID, "raster-opacity"),
        cartoSource: map.getSource(CARTO_SOURCE_ID) != null,
        labelsOpacity: paintOf(CARTO_LABELS_ID, "raster-opacity"),
        roadsOpacity: paintOf(ESRI_ROADS_ID, "raster-opacity"),
        // maplibre's getStyle() normalizes sources to a dict keyed by id.
        sources: Object.keys((map.getStyle().sources ?? {}) as Record<string, unknown>),
        center: last.center,
        upper: last.upper,
      };
      if (cond.name === "z2-p0" && pngData) res.png = pngData;
      ev.results.push(res);
      map.remove();
      await new Promise((r) => setTimeout(r, 120));
    }
    ev.ok = true;
  } catch (e) {
    ev.errors.push(`${(e as Error)?.message ?? e}\n${(e as Error)?.stack ?? ""}`);
  }
  console.warn = realWarn;
  return ev;
}
