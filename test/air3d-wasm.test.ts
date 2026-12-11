// The wasm bake kernel pilot: parity against the JS bake over a crafted
// batch (both hemispheres, polar clamps, null/negative altitudes, attitude,
// far-side probe nulls, atlas-culled icons, two exaggerations), plus the
// loader's degrade paths (corrupt bytes, 404, network failure → null, one
// warn, JS bake unaffected) and the app-level fallback.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAir3dBuffers,
  type Air3dBuffers,
  type Air3dBuildOpts,
  type Air3dCraft,
  type AtlasLayout,
} from "../src/map/air3d";
import { bindAir3dKernel, loadAir3dKernel, type Air3dKernel } from "../src/map/air3d-kernel";

const WASM_URL = new URL("../src/map/air3d_kernel.wasm", import.meta.url);
const wasmBytes = (): ArrayBuffer => {
  const b = readFileSync(WASM_URL);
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
afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).fetch;
});

// ---------------------------------------------------------------------------
// crafted batch — deterministic, spans the input space
// ---------------------------------------------------------------------------

let seed = 0x2f6e2b1;
const rnd = (): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

const ICONS = ["narrowbody", "widebody", "piston", "missing"]; // 'missing' = culled
const COLORS = ["#4fc3f7", "#abc", "banana", "#81d4fa"]; // 'banana' parses to black
const ALTS = [null, 0, -500, 1500, 35000, 41000, 45000];
const HEADINGS = [null, 0, 90, 359.5];
const SPEEDS = [null, 0, 240, 480];
const VRATES = [null, 0, 1800, -1800];

const makeCraft = (n: number): Air3dCraft[] => {
  seed = 0x2f6e2b1; // reset: batches are prefixes of each other, order-free
  const list: Air3dCraft[] = [];
  const edgeCoords = [0, 180, -180, 85.0511, -85.0511, 90, -90, 0.1, -0.1];
  for (let i = 0; i < n; i++) {
    list.push({
      id: `c${i}`,
      lon: i < edgeCoords.length ? edgeCoords[i] : (rnd() * 2 - 1) * 181,
      lat: i < edgeCoords.length ? edgeCoords[i] : (rnd() * 2 - 1) * 89.5,
      altFt: ALTS[i % ALTS.length],
      icon: ICONS[i % ICONS.length],
      color: COLORS[(i >> 2) % COLORS.length],
      headingK: HEADINGS[(i >> 2) % HEADINGS.length],
      speedKt: SPEEDS[(i >> 4) % SPEEDS.length],
      vRateFpm: VRATES[(i >> 6) % VRATES.length],
    });
  }
  return list;
};

const makeAtlas = (): Pick<AtlasLayout, "size" | "uv"> => ({
  size: 256,
  uv: new Map([
    ["narrowbody", { x: 0, y: 0, w: 0.2, h: 0.2 }],
    ["widebody", { x: 0.21, y: 0, w: 0.4, h: 0.4 }],
    ["piston", { x: 0.02, y: 0.45, w: 0.09375, h: 0.09375 }],
  ]),
});

const optsProfiles = (): (Air3dBuildOpts | undefined)[] => [
  undefined,
  { metersPerPx: 90 },
  {
    metersPerPx: 90,
    turnBank: (id) => (id.charCodeAt(1) % 31) - 15,
    pitchDeg: (c) => ((c.altFt ?? 0) % 37) - 18,
    // Far-side craft: no base projection AND a null probe (nominal fallback).
    projectBase: (c) => (c.lat > 0 ? null : { x: 1, y: 2 }),
    cameraMetersPerPx: (c, base) => (base === null || c.lat % 1 > 0.5 ? null : 42.5),
  },
];

let kernel: Air3dKernel | null;

beforeEach(async () => {
  kernel = await bindAir3dKernel(wasmBytes());
});

type Key = keyof Air3dBuffers;
const KEYS: Key[] = ["linePositions", "lineColors", "quadPositions", "quadUvs", "quadColors"];

function expectParity(list: Air3dCraft[], exag: number, atlas: Pick<AtlasLayout, "size" | "uv">, opts?: Air3dBuildOpts): void {
  const js = buildAir3dBuffers(list, exag, atlas, opts);
  const wasm = kernel!.bake(list, exag, atlas, opts);
  expect(wasm).not.toBeNull();
  for (const key of KEYS) {
    const a = js[key];
    const b = wasm![key];
    expect(b.length).toBe(a.length); // null/cull mask identical (quad count)
    const bad: string[] = [];
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (Object.is(x, y)) continue; // bit-identical (NaN and ±0 too)
      if (!(Math.abs(x - y) <= 1e-5)) {
        bad.push(`${key}[${i}]: js ${x} vs wasm ${y}`);
        if (bad.length > 4) break;
      }
    }
    expect(bad, key).toEqual([]);
  }
}

describe("wasm bake kernel parity", () => {
  it("loads the committed artifact", () => {
    expect(kernel).not.toBeNull();
  });

  it("matches the JS bake on the crafted batch at two exaggerations", () => {
    const list = makeCraft(480);
    const atlas = makeAtlas();
    for (const opts of optsProfiles()) {
      for (const exag of [1, 12.5]) {
        expectParity(list, exag, atlas, opts);
      }
    }
  });

  it("matches on the manual-exag cap and a sub-1 compression", () => {
    const list = makeCraft(96);
    const atlas = makeAtlas();
    for (const exag of [20, 0.5]) expectParity(list, exag, atlas, optsProfiles()[2]);
  });

  it("is bit-identical element-for-element on this build (f64 math, f32 store)", () => {
    const list = makeCraft(480);
    const atlas = makeAtlas();
    let total = 0;
    let identical = 0;
    for (const opts of optsProfiles()) {
      const js = buildAir3dBuffers(list, 2, atlas, opts);
      const wasm = kernel!.bake(list, 2, atlas, opts)!;
      for (const key of KEYS) {
        for (let i = 0; i < js[key].length; i++) {
          total++;
          if (Object.is(js[key][i], wasm[key][i])) identical++;
        }
      }
    }
    expect(total).toBeGreaterThan(50000);
    expect(identical).toBe(total);
  });

  it("answers empty buffers for an empty craft list", () => {
    const b = kernel!.bake([], 1, makeAtlas());
    expect(b).not.toBeNull();
    for (const key of KEYS) expect(b![key].length).toBe(0);
    expect(kernel!.bake([], 1)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// loader degrade paths
// ---------------------------------------------------------------------------

describe("wasm kernel loader", () => {
  it("binds real bytes with zero logs and returns null on corrupt bytes", async () => {
    const junk = new Uint8Array(2048).fill(0x6a);
    junk.set([0x00, 0x61, 0x73, 0x6d], 0); // valid magic, garbage body
    expect(await bindAir3dKernel(junk.buffer as ArrayBuffer)).toBeNull();
    const validHeader = new Uint8Array(wasmBytes()).slice(0, 8);
    const truncated = new Uint8Array(validHeader.length + 4096);
    truncated.set(validHeader, 0); // real header, 0xFF body: never a valid module
    truncated.fill(0xff, validHeader.length);
    expect(await bindAir3dKernel(truncated.buffer as ArrayBuffer)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("logs one info and returns a kernel on success", async () => {
    const k = await loadAir3dKernel(fetchOk(wasmBytes()));
    expect(k).not.toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns null with one warn on 404", async () => {
    expect(await loadAir3dKernel(fetch404)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns null with one warn when fetch rejects (missing file)", async () => {
    const boom = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await loadAir3dKernel(boom)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns null with one warn when the bytes are corrupt", async () => {
    const junk = new Uint8Array([1, 2, 3, 4]);
    expect(await loadAir3dKernel(fetchOk(junk.buffer as ArrayBuffer))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// app-level fallback: the layer renders through the JS bake when the kernel
// cannot load, and through the kernel when it can
// ---------------------------------------------------------------------------

describe("air3d layer with kernel loading wired in", () => {
  const IDENTITY = new Float64Array(16);

  const stubGl = (calls: string[]): WebGL2RenderingContext =>
    new Proxy(
      {},
      {
        get: (_t, k) => (...args: unknown[]) => {
          calls.push(String(k));
          if (String(k).startsWith("create")) return {};
          if (String(k) === "getShaderParameter" || String(k) === "getProgramParameter") return true;
          if (String(k) === "getShaderInfoLog" || String(k) === "getProgramInfoLog") return "";
          void args;
          return undefined;
        },
      },
    ) as unknown as WebGL2RenderingContext;

  const fakeMap = () => ({
    getImage: (name: string) =>
      name === "missing"
        ? null
        : { width: 96, height: 96, data: new Uint8Array(96 * 96 * 4) },
    transform: { clipSpaceToPixelsMatrix: IDENTITY },
  });

  const renderOptions = () => ({
    shaderData: { variantName: "globe", vertexShaderPrelude: "", define: "" },
    defaultProjectionData: {
      mainMatrix: IDENTITY,
      tileMercatorCoords: new Float64Array([0, 0, 1, 1]),
      clippingPlane: new Float64Array(4),
      projectionTransition: 1,
      fallbackMatrix: IDENTITY,
    },
  });

  const settle = () => new Promise((r) => setTimeout(r, 10));

  it("renders via the JS bake and warns once when the kernel cannot load", async () => {
    vi.resetModules();
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    const { createAir3dLayer } = await import("../src/map/air3d");
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 4 });
    const calls: string[] = [];
    const gl = stubGl(calls);
    layer.onAdd(fakeMap(), gl);
    await settle();
    layer.setCraft(makeCraft(12));
    layer.render(gl, renderOptions());
    expect(warn).toHaveBeenCalledTimes(1); // the one loader line
    expect(String(warn.mock.calls[0][0])).toContain("wasm bake kernel unavailable");
    expect(info).not.toHaveBeenCalled();
    expect(calls.filter((c) => c === "bufferData").length).toBeGreaterThanOrEqual(5);
    expect(calls).toContain("drawArrays");
    layer.dispose();
  });

  it("renders via the wasm bake once the kernel loads", async () => {
    vi.resetModules();
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).fetch = fetchOk(wasmBytes());
    const { createAir3dLayer } = await import("../src/map/air3d");
    const layer = createAir3dLayer({ exag: () => 1, zoom: () => 4 });
    const calls: string[] = [];
    const gl = stubGl(calls);
    layer.onAdd(fakeMap(), gl);
    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    layer.setCraft(makeCraft(12));
    layer.render(gl, renderOptions());
    expect(calls).toContain("drawArrays");
    expect(warn).not.toHaveBeenCalled(); // kernel alive: no disable line
    layer.dispose();
  });
});
