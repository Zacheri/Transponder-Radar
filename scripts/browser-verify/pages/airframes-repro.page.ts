import maplibregl from "maplibre-gl";
import { createAir3dLayer } from "../../../src/map/air3d.js";
import { createAirframeIconLoader } from "../../../src/map/airframes-icons.js";

// Wave-25 stick/sliver repro: feeds KNOWN synthetic craft through the real
// air-3d layer (real GL via headless Chrome + SwiftShader) and screenshots
// the canvas per settings phase, so the mesh-LOD half and the raster-quad
// half can be LOOKED at side by side. Phases:
//   surface  — altitude off, mesh hatch on (the wave-25 default posture)
//   altitude — altitude on (exag 20), mesh hatch on
//   raster   — altitude off, mesh hatch OFF (control: raster path only)
// Craft: B738 (mesh spec, yellow), C172 with NO vertical-rate/heading
// (mesh spec, cyan — the NaN/missing-attitude path), and a spec-less icon
// with a manually registered block raster (green — the raster half).
// Per-craft pixel stats around the projected position separate a FILLED
// silhouette from a stick/sliver (fill ratio + both-extents bbox).

export type CraftStats = { colored: number; bboxW: number; bboxH: number; fill: number; mask?: string };

/** GL audit: record every Float32 bufferData upload (keyed by the bound
 *  buffer), then read GPU memory back and diff against the JS-side truth. */
const glUploads = new Map<WebGLBuffer, Float32Array>();
const glDraws: { vertCount: number; instances: number }[] = [];
let glPatched = false;
function patchGl(): void {
  if (glPatched) return;
  glPatched = true;
  const proto = WebGL2RenderingContext.prototype as unknown as {
    bufferData(this: WebGL2RenderingContext, target: number, data: ArrayBufferView | number, usage?: number): void;
    drawArraysInstanced(this: WebGL2RenderingContext, mode: number, first: number, count: number, primcount: number): void;
  };
  const orig = proto.bufferData;
  proto.bufferData = function (this: WebGL2RenderingContext, target: number, data: ArrayBufferView | number, usage?: number): void {
    const bound = this.getParameter(this.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
    if (bound && data instanceof Float32Array) glUploads.set(bound, data);
    orig.call(this, target, data, usage);
  };
  const origInst = proto.drawArraysInstanced;
  proto.drawArraysInstanced = function (this: WebGL2RenderingContext, mode: number, first: number, count: number, primcount: number): void {
    glDraws.push({ vertCount: count, instances: primcount });
    origInst.call(this, mode, first, count, primcount);
  };
  const protoAny = WebGL2RenderingContext.prototype as unknown as Record<string, (...a: number[]) => void>;
  const origArrays = protoAny.drawArrays;
  protoAny.drawArrays = function (this: WebGL2RenderingContext, mode: number, first: number, count: number): void {
    glDraws.push({ vertCount: count, instances: 1 });
    origArrays.call(this, mode, first, count);
  };
}

export type Evidence = {
  ok: boolean;
  errors: string[];
  consoleWarns: string[];
  frames: number;
  pngs: Record<string, string>;
  stats: Record<string, Record<string, CraftStats>>;
  audit?: Record<string, unknown>;
};

const MAP_CENTER: [number, number] = [0, 30];
const ZOOM = 3;
const YELLOW = "#ffdd00";
const CYAN = "#4fc3f7";
const GREEN = "#00ff00";

const CRAFT = [
  { id: "mesh-b738", lon: -14, lat: 32, altFt: 35000, icon: `af:B738@${YELLOW}`, color: YELLOW, headingK: 45, speedKt: 450, vRateFpm: 0 },
  { id: "mesh-b738-h0", lon: -22, lat: 38, altFt: 35000, icon: `af:B738@${YELLOW}`, color: YELLOW },
  { id: "mesh-c172-novrate", lon: 22, lat: 32, altFt: 20000, icon: `af:C172@${CYAN}`, color: CYAN },
  // Cross-placement bisect: does the artifact follow the TYPE or the SLOT?
  { id: "mesh-c172-hi", lon: 0, lat: 38, altFt: 35000, icon: `af:C172@${CYAN}`, color: CYAN },
  { id: "mesh-b738-right", lon: 10, lat: 32, altFt: 20000, icon: `af:B738@${YELLOW}`, color: YELLOW },
  { id: "raster-block", lon: 0, lat: 24, altFt: 10000, icon: `af:nospec@${GREEN}`, color: GREEN },
];

// Solid 96×96 block inside a transparent frame — the raster-half control art.
function blockRaster(): ImageData {
  const d = new ImageData(96, 96);
  for (let y = 16; y < 80; y++)
    for (let x = 16; x < 80; x++) {
      const i = (y * 96 + x) * 4;
      d.data[i] = d.data[i + 1] = d.data[i + 2] = 255;
      d.data[i + 3] = 255;
    }
  return d;
}

// Any lit pixel counts (background is pure black; no terrain on the scratch
// style) — shaded mesh faces stay below a per-hue threshold and would
// undercount a filled silhouette.
function classify(_hex: string, r: number, g: number, b: number): boolean {
  return Math.max(r, g, b) > 40;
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
  const ev: Evidence = { ok: false, errors: [], consoleWarns: [], frames: 0, pngs: {}, stats: {} };
  patchGl();
  const realWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    ev.consoleWarns.push(args.map(String).join(" "));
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
      center: MAP_CENTER,
      zoom: ZOOM,
      attributionControl: false,
    });
    await new Promise<void>((r) => (map.loaded() ? r() : map.once("load", () => r())));
    await new Promise((r) => requestAnimationFrame(r));

    const loader = createAirframeIconLoader(map);
    for (const c of CRAFT) loader.ensure(c.icon, c.color);
    map.addImage(`af:nospec@${GREEN}`, blockRaster(), { pixelRatio: 2 });

    const layer = createAir3dLayer({ exag: () => 20, zoom: () => map.getZoom() });

    let frames = 0;
    let captureAt = 0;
    let phase = "";
    const origRender = layer.render;
    type RenderArgs = Parameters<typeof origRender>;
    layer.render = function (gl: WebGL2RenderingContext, options: unknown): void {
      frames++;
      ev.frames = frames;
      origRender.call(layer, gl, options as RenderArgs[1]);
      if (frames === captureAt) capturePhase(gl, phase);
    };

    function capturePhase(gl: WebGL2RenderingContext, ph: string): void {
      ev.audit = {
        ...(ev.audit ?? {}),
        [ph]: {
          zoom: map.getZoom(),
          center: [map.getCenter().lng, map.getCenter().lat],
          frames,
          draws: glDraws.length,
          lastDraws: glDraws.slice(-4),
          instRows: [...glUploads.values()]
            .filter((v) => v.length % 16 === 0 && v.length >= 16 && v.length <= 16 * 8)
            .map((v) => ({
              n: v.length / 16,
              first: {
                pos: [v[0], v[1], v[2]].map((z) => Number(z.toFixed(3))),
                half: Number(v[15].toFixed(3)),
              },
            })),
        },
      };
      const w = gl.drawingBufferWidth;
      const h = gl.drawingBufferHeight;
      const px = new Uint8Array(w * h * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Full-canvas PNG (flipped to top-down).
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const flipped = new ImageData(w, h);
      for (let y = 0; y < h; y++) flipped.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      c.getContext("2d")!.putImageData(flipped, 0, 0);
      ev.pngs[ph] = c.toDataURL("image/png");
      // Per-craft stats in a ±45 px box around the projected position.
      layer.syncProjected();
      const dpr = w / (map.getContainer().clientWidth || 1);
      const stats: Record<string, CraftStats> = {};
      for (const cr of CRAFT) {
        const proj = ph === "altitude" ? layer.getProjected().get(cr.id) : map.project(new maplibregl.LngLat(cr.lon, cr.lat));
        if (!proj) continue;
        const cx = Math.round(proj.x * dpr);
        const cy = Math.round(h - proj.y * dpr);
        let colored = 0;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let y = cy - 45; y <= cy + 45; y++)
          for (let x = cx - 45; x <= cx + 45; x++) {
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            const i = (y * w + x) * 4;
            if (!classify(cr.color, px[i], px[i + 1], px[i + 2])) continue;
            colored++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        const bw = maxX >= minX ? maxX - minX + 1 : 0;
        const bh = maxY >= minY ? maxY - minY + 1 : 0;
        stats[cr.id] = { colored, bboxW: bw, bboxH: bh, fill: bw * bh > 0 ? colored / (bw * bh) : 0 };
      }
      ev.stats[ph] = stats;
    }

    layer.setCraft(CRAFT);
    map.addLayer(layer as unknown as maplibregl.CustomLayerInterface);

    const phases: [string, () => void][] = [
      ["surface", () => { layer.setPlacement("surface"); layer.setMeshes(true); }],
      ["altitude", () => { layer.setPlacement("altitude"); layer.setMeshes(true); }],
      ["raster", () => { layer.setPlacement("surface"); layer.setMeshes(false); }],
    ];
    // NOTE: a zoom-15 surface phase was tried here and REMOVED: in this bare
    // synthetic style the mesh draws are issued (instanced draw calls logged
    // with fresh instance rows, i_half ≈ 126 m) yet the captured canvas is
    // black — an unresolved harness-scope anomaly (depth-precision and
    // clamp-floor theories both tested negative). See the progress note; the
    // user-facing bug lives at globe zooms, covered by the phases below.
    let target = 4;
    for (const [ph, apply] of phases) {
      phase = ph;
      apply();
      captureAt = target;
      await pumpFrames(map, () => frames >= target, 25000);
      target += 6;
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
  console.warn = realWarn;
  return ev;
}