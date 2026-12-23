import maplibregl from "maplibre-gl";
import { satelliteStyle, type SatelliteChoice } from "../../../src/map/basemap.js";
import { readBox, boxStats, type BoxStats } from "./gl-util.js";

// In-page patchwork render case (wave 27-B) — executed BY THE BROWSER. Boots
// the real `satelliteStyle()` for a patch router choice on globe and measures
// raster coverage per condition, the satellite.page read discipline:
// readPixels only runs synchronously at the END of a maplibre render (the
// default framebuffer is undefined content outside its drawing frame), and a
// result is accepted only after consecutive in-frame reads agree.
//
// Unlike the satellite page there is NO brightness gate: patch tiles may land
// on the night side (candidates are fixed geography, not the subsolar point),
// and dark real imagery is the data — coverage (opaqueFrac) is the contract.
// The tiles under the box are cached by the Node leg of the case (same
// coords), so this leg renders stitched/mirrored bytes already on disk.

export type PatchCondition = {
  name: string;
  choice: string; // "patch-latest" | "patch-best" (a SatelliteChoice)
  center: [number, number];
  zoom: number;
};

export type PatchResult = {
  name: string;
  opaqueFrac: number;
  brightFrac: number;
  meanLuma: number;
};

export type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  results: PatchResult[];
};

export async function run(arg: unknown): Promise<Evidence> {
  const { conditions } = arg as { conditions: PatchCondition[] };
  const ev: Evidence = { ok: false, errors: [], consoleWarns: [], results: [] };
  const realWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    ev.consoleWarns.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
    realWarn(...args);
  };
  try {
    const container = document.getElementById("scratch");
    if (!container) throw new Error("scratch container missing");

    for (const cond of conditions) {
      const style = {
        ...satelliteStyle(cond.choice as SatelliteChoice, { date: "", blend: 100, cartoAvailable: false }),
        projection: { type: "globe" as const },
      };
      const map = new maplibregl.Map({
        container,
        style,
        center: cond.center,
        zoom: cond.zoom,
        attributionControl: false,
      });
      await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));

      const canvas = map.getCanvas();
      const CW = canvas.width;
      const CH = canvas.height;
      // maplibre 5.24.1 exposes no public Map#getContext; the painter holds
      // the real context (satellite.page idiom).
      const gl =
        (map as unknown as { painter?: { context?: { gl?: WebGL2RenderingContext } } }).painter?.context?.gl ??
        (canvas.getContext("webgl2") as WebGL2RenderingContext | null);
      if (!gl) throw new Error("no WebGL context from map");
      const dpr = CW / (map.getContainer().clientWidth || CW);
      // Box inscribed in the globe disc (satellite.page lesson: a fixed box
      // pokes into space at low zooms and that is NOT a raster gap).
      const discR = (256 * 2 ** cond.zoom) * dpr / Math.PI;
      const BOX = Math.max(80, Math.min(300, (discR * 2) * 0.62));
      let captured: BoxStats | null = null;
      const getCaptured = () => captured; // narrow-across-callback guard (satellite.page)
      let capturing = false;
      map.on("render", () => {
        if (!capturing) return;
        const px = readBox(gl!, 0, 0, CW, CH);
        if (!px) return;
        const x0 = Math.max(0, Math.round((CW - BOX) / 2));
        const y0 = Math.max(0, Math.round((CH - BOX) / 2));
        captured = boxStats(px, CW, x0, y0, Math.min(BOX, CW), Math.min(BOX, CH));
      });
      const nextRender = () =>
        new Promise<void>((resolve) => {
          map.once("render", () => resolve());
          map.triggerRepaint();
        });
      // Stable = same coverage reading twice while a real mosaic is on screen
      // (opaque > 0.5: no raster at all reads ~0, so stability alone is not
      // enough; a night-side tile is dark but fully opaque).
      let last: BoxStats = { n: 0, opaqueFrac: 0, brightFrac: 0, meanLuma: 0 };
      let prevKey = "";
      let stable = 0;
      const t0 = performance.now();
      capturing = true;
      while (performance.now() - t0 < 20_000) {
        captured = null;
        await nextRender();
        const s = getCaptured();
        if (!s || !Number.isFinite(s.meanLuma)) {
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }
        last = s;
        const key = `${s.opaqueFrac.toFixed(4)}|${s.meanLuma.toFixed(1)}`;
        if (key === prevKey && s.opaqueFrac > 0.5) stable++;
        else stable = 0;
        prevKey = key;
        if (stable >= 3) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      capturing = false;
      ev.results.push({ name: cond.name, opaqueFrac: last.opaqueFrac, brightFrac: last.brightFrac, meanLuma: last.meanLuma });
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
