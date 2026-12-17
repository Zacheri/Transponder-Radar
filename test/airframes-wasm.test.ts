// The wasm geometry kernel: parity of the committed rust/airframes build
// against the JS reference generator (shared/airframes-gen.ts) over every
// family template plus 12 sampled table specs covering every spec feature —
// twin fins (A10), S-duct trijets (DC10, FA7X), rotodome (E3TF), rotorcraft
// (R44) — and the loader's degrade paths (air3d-wasm.test.ts pattern).
//
// Parity bar: bit-identical element-for-element (f64 math, f32 store), over
// the FULL output — mesh positions/normals/indices and plan rings. The port
// mirrors the reference's arithmetic and emission order exactly (including
// its flip-reversal fan, degenerate triangles included), so no relaxation is
// expected; if a future op breaks exactness the diff report below names the
// component and both values. Exactness relies on V8's sin/cos/tan/sqrt/pow
// agreeing bit-for-bit with the wasm libm builtins (node and Chrome: yes);
// a browser engine that disagrees degrades to the byte-identical JS
// generator, so the relaxation bar is a kernel-off, not a wrong number.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AIRFRAME_FAMILIES, airframeFor } from "../shared/airframes.js";
import { buildAirframe } from "../shared/airframes-gen.js";
import { bindAirframesKernel, encodeAirframeSpec, loadAirframesKernel } from "../src/map/airframes-kernel";

const WASM_URL = new URL("../src/map/airframes_kernel.wasm", import.meta.url);
const readWasm = (url: URL): ArrayBuffer => {
  const b = readFileSync(url);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};

const fetchOk = (bytes: ArrayBuffer) => async () => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => bytes,
});
const fetch404 = async () => ({
  ok: false,
  status: 404,
  arrayBuffer: async () => new ArrayBuffer(0),
});

let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const SAMPLES = ["A10", "DC10", "FA7X", "E3TF", "R44", "B738", "A320", "C172", "SR22", "IL76", "F16", "DC3"];
const NAMES = [...AIRFRAME_FAMILIES, ...SAMPLES];

let kernel: Awaited<ReturnType<typeof bindAirframesKernel>>;

beforeEach(async () => {
  kernel = await bindAirframesKernel(readWasm(WASM_URL));
});

let totalElems = 0;
let identicalElems = 0;
const bad: string[] = [];

function compare(label: string, a: ArrayLike<number>, b: ArrayLike<number>): void {
  expect(b.length, `${label}: length`).toBe(a.length);
  for (let i = 0; i < a.length; i++) {
    totalElems++;
    if (Object.is(a[i], b[i])) {
      identicalElems++;
    } else if (bad.length < 8) {
      bad.push(`${label}[${i}]: js ${a[i]} vs wasm ${b[i]} (diff ${Math.abs(a[i] - b[i])})`);
    }
  }
}

function expectParity(name: string): void {
  const spec = airframeFor(name);
  expect(spec, `${name}: airframeFor`).not.toBeNull();
  const js = buildAirframe(spec!);
  const wasm = kernel!.build(encodeAirframeSpec(spec!));
  expect(wasm, `${name}: kernel.build`).not.toBeNull();
  compare(`${name}.positions`, js.mesh.positions, wasm!.mesh.positions);
  compare(`${name}.normals`, js.mesh.normals, wasm!.mesh.normals);
  compare(`${name}.indices`, js.mesh.indices, wasm!.mesh.indices);
  expect(wasm!.plan.rings.length, `${name}: ring count`).toBe(js.plan.rings.length);
  for (let k = 0; k < js.plan.rings.length; k++) {
    compare(`${name}.ring${k}`, js.plan.rings[k], wasm!.plan.rings[k]);
  }
}

describe("wasm geometry kernel parity", () => {
  it("loads the committed artifact", () => {
    expect(kernel).not.toBeNull();
  });

  it("every sampled spec resolves", () => {
    for (const name of NAMES) expect(airframeFor(name), name).not.toBeNull();
  });

  it("matches the JS reference on every family template and sample", () => {
    for (const name of NAMES) expectParity(name);
    expect(bad, "component diffs").toEqual([]);
  });

  it("reuses and regrows its regions across interleaved specs", () => {
    const a = encodeAirframeSpec(airframeFor("B738")!);
    const b = encodeAirframeSpec(airframeFor("R44")!);
    for (let i = 0; i < 3; i++) {
      const wa = kernel!.build(a);
      const wb = kernel!.build(b);
      const ja = buildAirframe(airframeFor("B738")!);
      const jb = buildAirframe(airframeFor("R44")!);
      expect(wa!.mesh.positions.length).toBe(ja.mesh.positions.length);
      expect(Array.from(wa!.mesh.normals)).toEqual(Array.from(ja.mesh.normals));
      expect(wb!.plan.rings.length).toBe(jb.plan.rings.length);
      expect(Array.from(wb!.plan.rings[1])).toEqual(Array.from(jb.plan.rings[1]));
    }
  });

  it("is bit-identical element-for-element on this build (f64 math, f32 store)", () => {
    expect(totalElems).toBeGreaterThan(100000);
    expect(bad, `identical ${identicalElems}/${totalElems}`).toEqual([]);
    expect(identicalElems).toBe(totalElems);
  });
});

describe("wasm geometry kernel loader", () => {
  it("binds real bytes with zero logs and returns null on corrupt bytes", async () => {
    expect(await bindAirframesKernel(readWasm(WASM_URL))).not.toBeNull();
    const junk = new Uint8Array(2048).fill(0x6a);
    junk.set([0x00, 0x61, 0x73, 0x6d], 0); // valid magic, garbage body
    expect(await bindAirframesKernel(junk.buffer as ArrayBuffer)).toBeNull();
    const validHeader = new Uint8Array(readWasm(WASM_URL)).slice(0, 8);
    const truncated = new Uint8Array(validHeader.length + 4096);
    truncated.set(validHeader, 0);
    truncated.fill(0xff, validHeader.length); // real header, 0xFF body
    expect(await bindAirframesKernel(truncated.buffer as ArrayBuffer)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("returns null on a valid module with the wrong export names", async () => {
    // The air3d kernel: memory + alloc_n + bake, no build/mesh_* exports.
    expect(await bindAirframesKernel(readWasm(new URL("../src/map/air3d_kernel.wasm", import.meta.url)))).toBeNull();
  });

  it("logs one info and returns a kernel on success", async () => {
    const k = await loadAirframesKernel(fetchOk(readWasm(WASM_URL)));
    expect(k).not.toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns null with one warn on 404", async () => {
    expect(await loadAirframesKernel(fetch404)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns null with one warn when fetch rejects (missing file)", async () => {
    expect(await loadAirframesKernel(async () => Promise.reject(new TypeError("Failed to fetch")))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns null with one warn when the bytes are corrupt", async () => {
    const junk = new Uint8Array([1, 2, 3, 4]);
    expect(await loadAirframesKernel(fetchOk(junk.buffer as ArrayBuffer))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
