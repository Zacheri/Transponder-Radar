// WASM bake kernel for the air-3d layer (pilot: rust/air3d +
// docs/superpowers/specs/2026-12-11-rust-wasm-pilot-findings.md). Exposes
// the same per-frame bake sub-step as buildAir3dBuffers in air3d.ts over a
// wasm cdylib; ANY failure — fetch, instantiate, export shape, bake status
// — answers null and the JS loop runs instead.
//
// This module imports from air3d.ts (callbacks, hex parsing) but air3d.ts
// imports it only via dynamic import + type import, so the static module
// graph has no cycle.
import {
  flightPathAngle,
  parseHex,
  RASTER_PIXEL_RATIO,
  type Air3dBuffers,
  type Air3dBuildOpts,
  type Air3dCraft,
  type AtlasLayout,
} from "./air3d";

// Input record layout — must match rust/air3d/src/lib.rs.
const STRIDE = 16; // f64 words per craft
const FLOATS_PER = { linePos: 6, lineCol: 8, quadPos: 18, quadUv: 12, quadCol: 24 };
const EMPTY: Air3dBuffers = {
  linePositions: new Float32Array(0),
  lineColors: new Float32Array(0),
  quadPositions: new Float32Array(0),
  quadUvs: new Float32Array(0),
  quadColors: new Float32Array(0),
};

export type Air3dKernel = {
  /** Same bake sub-step as buildAir3dBuffers; null = failed, use JS. */
  bake(
    list: readonly Air3dCraft[],
    exag: number,
    atlas?: Pick<AtlasLayout, "size" | "uv">,
    opts?: Air3dBuildOpts,
  ): Air3dBuffers | null;
};

type KernelFetch = (
  input: string | URL,
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Fetch + validate + instantiate the kernel. Never throws; one console
 * line either way. `fetchImpl` is a test seam. */
export async function loadAir3dKernel(fetchImpl: KernelFetch = globalThis.fetch): Promise<Air3dKernel | null> {
  try {
    const res = await fetchImpl(new URL("./air3d_kernel.wasm", import.meta.url));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = await res.arrayBuffer();
    const kernel = await bindAir3dKernel(bytes);
    if (!kernel) throw new Error("module rejected");
    console.info(`air3d: wasm bake kernel loaded (${bytes.byteLength} bytes)`);
    return kernel;
  } catch (err) {
    console.warn("air3d: wasm bake kernel unavailable — using JS bake", err);
    return null;
  }
}

/** Instantiate kernel bytes and bind the region bookkeeping. Null on any
 * validation, instantiation, or export-shape failure (never throws). */
export async function bindAir3dKernel(bytes: ArrayBuffer): Promise<Air3dKernel | null> {
  let instance: WebAssembly.Instance;
  try {
    ({ instance } = await WebAssembly.instantiate(bytes, {}));
  } catch {
    return null;
  }
  const ex = instance.exports as Record<string, unknown>;
  if (
    !(ex.memory instanceof WebAssembly.Memory) ||
    typeof ex.alloc_n !== "function" ||
    typeof ex.bake !== "function"
  ) {
    return null;
  }
  return makeKernel(ex.memory, ex.alloc_n as (n: number) => number, ex.bake as BakeFn);
}

type BakeFn = (
  input: number,
  n: number,
  nQuad: number,
  exag: number,
  linePos: number,
  lineCol: number,
  quadPos: number,
  quadUv: number,
  quadCol: number,
) => number;

function makeKernel(
  memory: WebAssembly.Memory,
  allocN: (n: number) => number,
  bakeFn: BakeFn,
): Air3dKernel {
  // Regions are allocated once per capacity and re-baked in place; the wasm
  // bump heap never frees, so growth (doubling) is the only memory growth.
  let lineCap = 0;
  let quadCap = 0;
  let p = { in: 0, linePos: 0, lineCol: 0, quadPos: 0, quadUv: 0, quadCol: 0 };
  let dead = false;

  function ensure(n: number, nQuad: number): boolean {
    if (n <= lineCap && nQuad <= quadCap) return true;
    const nCap = Math.max(n, 2 * lineCap, 256);
    const qCap = Math.max(nQuad, 2 * quadCap, 256);
    const next = {
      in: allocN(nCap * STRIDE * 8),
      linePos: allocN(nCap * FLOATS_PER.linePos * 4),
      lineCol: allocN(nCap * FLOATS_PER.lineCol * 4),
      quadPos: allocN(qCap * FLOATS_PER.quadPos * 4),
      quadUv: allocN(qCap * FLOATS_PER.quadUv * 4),
      quadCol: allocN(qCap * FLOATS_PER.quadCol * 4),
    };
    if (Object.values(next).some((ptr) => ptr === 0)) return false;
    p = next;
    lineCap = nCap;
    quadCap = qCap;
    return true;
  }

  function bake(
    list: readonly Air3dCraft[],
    exag: number,
    atlas?: Pick<AtlasLayout, "size" | "uv">,
    opts?: Air3dBuildOpts,
  ): Air3dBuffers | null {
    if (dead) return null;
    const n = list.length;
    if (n === 0) return EMPTY;
    const quaded = atlas ? list.filter((c) => atlas.uv.has(c.icon)) : [];
    if (!ensure(n, quaded.length)) return kill("memory growth refused");
    const recs = new Float64Array(memory.buffer, p.in, n * STRIDE);
    // Pack: identical per-craft value math to the JS loop (callbacks once
    // per quad craft, same order), so both paths see identical inputs.
    const mpp = opts?.metersPerPx ?? 0;
    let qi = 0;
    for (let i = 0; i < n; i++) {
      const c = list[i];
      const o = i * STRIDE;
      let hasQuad = 0;
      let heading = 0;
      let gamma = 0;
      let bank = 0;
      let halfM = 0;
      let u0 = 0;
      let u1 = 0;
      let vTop = 0;
      let vBottom = 0;
      if (atlas && qi < quaded.length && quaded[qi] === c) {
        qi++;
        hasQuad = 1;
        const uv = atlas.uv.get(c.icon)!;
        u0 = uv.x;
        u1 = uv.x + uv.w;
        vTop = uv.y;
        vBottom = uv.y + uv.h;
        const base = opts?.projectBase ? opts.projectBase(c) : undefined;
        gamma = opts?.pitchDeg ? opts.pitchDeg(c) : flightPathAngle(c.vRateFpm, c.speedKt);
        bank = opts?.turnBank?.(c.id) ?? 0;
        heading = c.headingK ?? 0;
        const cMpp = opts?.cameraMetersPerPx ? opts.cameraMetersPerPx(c, base) ?? mpp : mpp;
        halfM = ((uv.w * atlas.size) / RASTER_PIXEL_RATIO / 2) * cMpp;
      }
      const [r, g, b] = parseHex(c.color);
      recs[o] = c.lon;
      recs[o + 1] = c.lat;
      recs[o + 2] = c.altFt ?? 0;
      recs[o + 3] = r;
      recs[o + 4] = g;
      recs[o + 5] = b;
      recs[o + 6] = heading;
      recs[o + 7] = gamma;
      recs[o + 8] = bank;
      recs[o + 9] = halfM;
      recs[o + 10] = u0;
      recs[o + 11] = u1;
      recs[o + 12] = vTop;
      recs[o + 13] = vBottom;
      recs[o + 14] = hasQuad;
    }
    const status = bakeFn(p.in, n, quaded.length, exag, p.linePos, p.lineCol, p.quadPos, p.quadUv, p.quadCol);
    if (status !== 0) return kill(`bake status ${status}`);
    // Copies out: wasm memory is reused every frame and can detach on grow.
    const f32 = (at: number, count: number): Float32Array => new Float32Array(memory.buffer, at, count).slice();
    return {
      linePositions: f32(p.linePos, n * FLOATS_PER.linePos),
      lineColors: f32(p.lineCol, n * FLOATS_PER.lineCol),
      quadPositions: f32(p.quadPos, quaded.length * FLOATS_PER.quadPos),
      quadUvs: f32(p.quadUv, quaded.length * FLOATS_PER.quadUv),
      quadColors: f32(p.quadCol, quaded.length * FLOATS_PER.quadCol),
    };
  }

  function kill(why: string): null {
    dead = true; // one warn per page; the JS bake takes over for good
    console.warn(`air3d: wasm bake kernel disabled (${why}) — using JS bake`);
    return null;
  }

  return { bake };
}
