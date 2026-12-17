// WASM geometry kernel for the procedural airframes: the buildAirframe mesh
// + plan-ring bake (shared/airframes-gen.ts is the permanent JS reference)
// over a wasm cdylib; ANY failure — fetch, instantiate, export shape,
// build status — answers null and the JS generator runs instead.
//
// Spec row layout — must match rust/airframes/src/lib.rs. Absent-means-default
// fields are resolved by encodeAirframeSpec so the kernel only ever sees
// concrete values: mount as 0 high | 1 mid | 2 low (undefined -> mid),
// fin.count (undefined -> 1), engines.tailAux (undefined -> 0, capped 1 by
// the validator), engine mount 0 wing | 1 fuselage | 2 tail, booleans 0|1,
// and rotor/rotodome absence as diameter 0:
//   0 heli  1 spanM  2 lengthM  3 heightM  4 fuselageWidthM
//   5 wing.spanM  6 wing.posFwd  7 wing.rootChordM  8 wing.tipChordM
//   9 wing.sweepDeg  10 wing.dihedralDeg  11 wing.mount
//  12 tail.spanM  13 tail.chordM  14 tail.sweepDeg  15 tail.posAft
//  16 tail.dihedralDeg  17 tail.tTail  18 tail.mount
//  19 fin.heightM  20 fin.chordM  21 fin.sweepDeg  22 fin.count
//  23 engines.count  24 engines.mount  25 engines.tailAux
//  26 rotorDiameterM  27 rotodomeDiameterM
import { isHeliFamily, type AirframeSpec } from "../../shared/airframes.js";
import type { AirframeMesh, AirframePlan } from "../../shared/airframes-gen.js";

const STRIDE = 28; // f64 words per spec row

const MOUNT_IDX = { high: 0, mid: 1, low: 2 } as const;
const ENGINE_MOUNT_IDX = { wing: 0, fuselage: 1, tail: 2 } as const;

/** Pack a spec into the kernel's fixed f64 row (defaults resolved here). */
export function encodeAirframeSpec(spec: AirframeSpec): Float64Array {
  const r = new Float64Array(STRIDE);
  r[0] = isHeliFamily(spec.family) ? 1 : 0;
  r[1] = spec.spanM;
  r[2] = spec.lengthM;
  r[3] = spec.heightM;
  r[4] = spec.fuselageWidthM;
  r[5] = spec.wing.spanM;
  r[6] = spec.wing.posFwd;
  r[7] = spec.wing.rootChordM;
  r[8] = spec.wing.tipChordM;
  r[9] = spec.wing.sweepDeg;
  r[10] = spec.wing.dihedralDeg;
  r[11] = MOUNT_IDX[spec.wing.mount ?? "mid"];
  r[12] = spec.tail.spanM;
  r[13] = spec.tail.chordM;
  r[14] = spec.tail.sweepDeg;
  r[15] = spec.tail.posAft;
  r[16] = spec.tail.dihedralDeg;
  r[17] = spec.tail.tTail ? 1 : 0;
  r[18] = MOUNT_IDX[spec.tail.mount ?? "mid"];
  r[19] = spec.fin.heightM;
  r[20] = spec.fin.chordM;
  r[21] = spec.fin.sweepDeg;
  r[22] = spec.fin.count ?? 1;
  r[23] = spec.engines.count;
  r[24] = ENGINE_MOUNT_IDX[spec.engines.mount];
  r[25] = Math.min(1, spec.engines.tailAux ?? 0);
  r[26] = spec.rotor?.diameterM ?? 0;
  r[27] = spec.rotodome?.diameterM ?? 0;
  return r;
}

export type AirframesKernel = {
  /** Same output as buildAirframe; null = failed, use JS. */
  build(spec: Float64Array): { mesh: AirframeMesh; plan: AirframePlan } | null;
};

type KernelFetch = (
  input: string | URL,
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Fetch + validate + instantiate the kernel. Never throws; one console
 * line either way. `fetchImpl` is a test seam. */
export async function loadAirframesKernel(
  fetchImpl: KernelFetch = globalThis.fetch,
): Promise<AirframesKernel | null> {
  try {
    const res = await fetchImpl(new URL("./airframes_kernel.wasm", import.meta.url));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = await res.arrayBuffer();
    const kernel = await bindAirframesKernel(bytes);
    if (!kernel) throw new Error("module rejected");
    console.info(`airframes: wasm geometry kernel loaded (${bytes.byteLength} bytes)`);
    return kernel;
  } catch (err) {
    console.warn("airframes: wasm geometry kernel unavailable — using JS generator", err);
    return null;
  }
}

/** Instantiate kernel bytes and bind the region bookkeeping. Null on any
 * validation, instantiation, or export-shape failure (never throws). */
export async function bindAirframesKernel(bytes: ArrayBuffer): Promise<AirframesKernel | null> {
  let instance: WebAssembly.Instance;
  try {
    ({ instance } = await WebAssembly.instantiate(bytes, {}));
  } catch {
    return null;
  }
  const ex = instance.exports as Record<string, unknown>;
  const fns = ["alloc_n", "mesh_verts", "plan_floats", "plan_rings", "build"] as const;
  if (!(ex.memory instanceof WebAssembly.Memory) || fns.some((k) => typeof ex[k] !== "function")) {
    return null;
  }
  return makeKernel(
    ex.memory,
    ex.alloc_n as (n: number) => number,
    ex.mesh_verts as (input: number) => number,
    ex.plan_floats as (input: number) => number,
    ex.plan_rings as (input: number) => number,
    ex.build as unknown as BuildFn,
  );
}

type BuildFn = (
  input: number,
  meshPos: number,
  meshNor: number,
  meshIdx: number,
  planXy: number,
  planOff: number,
  verts: number,
  floats: number,
  rings: number,
) => number;

type Regions = { pos: number; nor: number; idx: number; xy: number; off: number };

function makeKernel(
  memory: WebAssembly.Memory,
  allocN: (n: number) => number,
  meshVerts: (input: number) => number,
  planFloats: (input: number) => number,
  planRingsFn: (input: number) => number,
  buildFn: BuildFn,
): AirframesKernel {
  // The wasm bump heap never frees, so identical output sizes reuse their
  // regions (keyed by the measured verts/floats/rings) instead of growing.
  const cache = new Map<string, Regions>();
  let dead = false;

  function build(spec: Float64Array): { mesh: AirframeMesh; plan: AirframePlan } | null {
    if (dead) return null;
    if (spec.length !== STRIDE) return kill("bad spec row length");
    const inPtr = allocN(STRIDE * 8);
    if (inPtr === 0) return kill("memory growth refused");
    new Float64Array(memory.buffer, inPtr, STRIDE).set(spec);
    const verts = meshVerts(inPtr);
    const floats = planFloats(inPtr);
    const rings = planRingsFn(inPtr);
    if (verts < 0 || floats < 0 || rings < 0) return kill("measure status negative");

    const key = `${verts}/${floats}/${rings}`;
    let r = cache.get(key);
    if (!r) {
      const next = {
        pos: allocN(verts * 12),
        nor: allocN(verts * 12),
        idx: allocN(verts * 2),
        xy: allocN(floats * 4),
        off: allocN(rings * 4),
      };
      if (Object.values(next).some((ptr) => ptr === 0)) return kill("memory growth refused");
      r = next;
      cache.set(key, r);
    }
    const status = buildFn(inPtr, r.pos, r.nor, r.idx, r.xy, r.off, verts, floats, rings);
    if (status !== 0) return kill(`build status ${status}`);
    // Copies out: wasm memory is reused by later builds and can detach on grow.
    const f32 = (at: number, count: number): Float32Array => new Float32Array(memory.buffer, at, count).slice();
    const u16 = (at: number, count: number): Uint16Array => new Uint16Array(memory.buffer, at, count).slice();
    const xy = f32(r.xy, floats);
    const off = f32(r.off, rings);
    const ringsOut: Float32Array[] = [];
    for (let i = 0; i < rings; i++) {
      const start = off[i];
      const end = i + 1 < rings ? off[i + 1] : floats;
      ringsOut.push(xy.slice(start, end));
    }
    return {
      mesh: { positions: f32(r.pos, verts * 3), normals: f32(r.nor, verts * 3), indices: u16(r.idx, verts) },
      plan: { rings: ringsOut },
    };
  }

  function kill(why: string): null {
    dead = true; // one warn per page; the JS generator takes over for good
    console.warn(`airframes: wasm geometry kernel disabled (${why}) — using JS generator`);
    return null;
  }

  return { build };
}
