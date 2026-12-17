// Procedural aircraft silhouettes: draws the plan-view rings of a
// shared/airframes.ts spec onto a color-keyed MapLibre image, replacing the
// vendored-pack loader. The wire value for an air craft is `af:<key>`
// (or a legacy `pw:`/`rk:`/`pd:` name or bare family from history
// snapshots — airframeKeyFromIcon strips every spelling to the same key);
// the image registers as `af:<key>@<hex>` at pixelRatio 2, mirroring the
// pack loader's color-keyed contract.
//
// Geometry comes from the wasm kernel when it has bound (loaded at first
// raster need, one console line on failure), else from the JS reference
// generator — bit-identical output either way. Rings are cached per airframe
// key and the raster per key+color, so a kernel `build` (whose loader
// bump-allocates an input row per call) never runs twice for the same spec.
// Generation is synchronous once the kernel resolves, so there is no
// failed-set retry: a key with no spec (or a kernel that cannot build it)
// is a permanent miss, and features.ts falls back to the family raster.
//
// Keys with no spec register NOTHING: the net is features.ts falling back
// to the kind's procedural af:<family> raster, which main.refresh
// pre-registers on every refresh. The family SVGs in src/assets/icons/
// stay on disk as emergency hand-replacement art only.

import { afIconName, airframeKeyFromIcon } from "../../shared/craft.js";
import { airframeFor, type AirframeSpec } from "../../shared/airframes.js";
import { buildAirframe } from "../../shared/airframes-gen.js";
import { fitPlanRings, projectRing } from "../../shared/airframes-plan.js";
import type { AirframesKernel } from "./airframes-kernel.js";

const SIZE = 96;
const PIXEL_RATIO = 2;

export interface AirframeIconLoader {
  /** Register `af:<key>@<hex>` for an air icon value (any spelling).
   *  No-op when already registered; async only on the emergency-net path. */
  ensure(icon: string, hex: string): void;
  /** Raster keys (`af:<key>@<hex>`) registered so far — the same key space
   *  buildFeatureCollection checks. */
  registered(): ReadonlySet<string>;
}

interface KernelModule {
  kernel: AirframesKernel;
  encode: (spec: AirframeSpec) => Float64Array;
}

export interface AirframeIconLoaderDeps {
  /** Override for tests; default dynamically imports the kernel loader and
   *  binds the committed wasm (once per page, shared across loaders). */
  loadKernel?: () => Promise<KernelModule | null>;
  createCanvas?: (size: number) => HTMLCanvasElement;
}

// One kernel promise for the default loader path: the fetch + instantiate
// and its single console line happen at most once per page. Window-guarded —
// the wasm loader is browser machinery, and Node (tests) never triggers it.
let defaultKernel: Promise<KernelModule | null> | null = null;
function loadKernelOnce(): Promise<KernelModule | null> {
  const p =
    defaultKernel ??
    (typeof window === "undefined"
      ? Promise.resolve(null)
      : import("./airframes-kernel.js")
          .then(async (m) => {
            const kernel = await m.loadAirframesKernel();
            return kernel ? { kernel, encode: m.encodeAirframeSpec } : null;
          })
          .catch(() => {
            console.warn("[radar] airframe geometry kernel unavailable — using the JS generator");
            return null;
          }));
  defaultKernel = p;
  return p;
}

function rasterizeRings(rings: Float32Array[], hex: string, canvas: HTMLCanvasElement): ImageData | null {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, SIZE, SIZE);
  ctx.fillStyle = hex;
  const fit = fitPlanRings(rings, SIZE);
  for (const ring of rings) {
    const pts = projectRing(ring, fit);
    ctx.beginPath();
    ctx.moveTo(pts[0], pts[1]);
    for (let i = 2; i + 1 < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
    ctx.closePath();
    ctx.fill();
  }
  return ctx.getImageData(0, 0, SIZE, SIZE);
}

function canvasFactory(): (size: number) => HTMLCanvasElement {
  if (typeof document !== "undefined" && "createElement" in document) {
    return (size) => {
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      return c;
    };
  }
  return () => {
    throw new Error("no canvas implementation in this environment");
  };
}

export function createAirframeIconLoader(
  map: maplibregl.Map,
  deps: AirframeIconLoaderDeps = {},
): AirframeIconLoader {
  const makeCanvas = deps.createCanvas ?? canvasFactory();
  // Kernel reference once the loader settles (null = failed, JS reference
  // forever; undefined = still loading — the first frames use the reference,
  // which is bit-identical, so the bind is invisible).
  let kernelMod: KernelModule | null | undefined = undefined;
  let kernelStarted = false;
  // First raster need fetches the kernel (window-guarded dynamic import,
  // once per page) — loader creation, or a map that never shows air, never
  // touches wasm.
  function startKernel(): void {
    if (kernelStarted) return;
    kernelStarted = true;
    void (deps.loadKernel ?? loadKernelOnce)().then((mod) => {
      kernelMod = mod;
    });
  }
  // Plan rings per airframe key (null = no spec, a permanent miss); the
  // raster per key+color, so a kernel build never runs twice for one spec —
  // the kernel loader bump-allocates its input row on every build().
  const ringCache = new Map<string, Float32Array[] | null>();
  function specRings(key: string): Float32Array[] | null {
    const cached = ringCache.get(key);
    if (cached !== undefined) return cached;
    const spec = airframeFor(key);
    if (!spec) {
      ringCache.set(key, null);
      return null;
    }
    startKernel();
    let rings: Float32Array[] | null = null;
    if (kernelMod) {
      const geom = kernelMod.kernel.build(kernelMod.encode(spec));
      if (geom) rings = geom.plan.rings;
    }
    if (!rings) rings = buildAirframe(spec).plan.rings;
    ringCache.set(key, rings);
    return rings;
  }
  // Rasters keyed by the registration name; the map's image registry is not
  // readable, so style reloads re-add from this cache.
  const images = new Map<string, ImageData>();
  const registered = new Set<string>();

  function register(name: string, data: ImageData): void {
    if (!map.hasImage(name)) map.addImage(name, data, { pixelRatio: PIXEL_RATIO });
    images.set(name, data);
    registered.add(name);
  }

  // Unresolvable keys register nothing: features.ts falls back to the kind's
  // af:<family> raster, which main pre-registers on every refresh.
  function ensure(icon: string, hex: string): void {
    const key = airframeKeyFromIcon(icon);
    const name = afIconName(key);
    const ck = `${name}@${hex}`;
    if (registered.has(ck) || map.hasImage(ck)) {
      registered.add(ck);
      return;
    }
    const rings = specRings(key);
    if (!rings) return;
    let data: ImageData | null = null;
    try {
      data = rasterizeRings(rings, hex, makeCanvas(SIZE));
    } catch {
      return; // rasterization failure: features.ts falls back to the family
    }
    if (data) register(ck, data);
  }

  map.on("style.load", () => {
    for (const [name, data] of images) {
      if (!map.hasImage(name)) map.addImage(name, data, { pixelRatio: PIXEL_RATIO });
    }
  });

  return { ensure, registered: () => registered };
}
