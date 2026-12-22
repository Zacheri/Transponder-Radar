// The wasm codec kernel — contract tests, not pixel parity (no JS codec
// reference exists; the degrade path IS the fallback). Pins per the wave-27
// plan: fixtures decode to pinned dims with nonzero variance; encode(decode(x))
// decodes dims-equal with mean |Δ| < 6 per channel; reset() isolation across
// interleaved calls; format sniff rejects non-jpeg/png bodies; every method
// answers null (never throws) on garbage; the loader degrades to null with
// exactly one console.warn on truncated artifact bytes, wrong exports, or a
// missing file (bindPatchCodecs stays silent so the loader owns the line).
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindPatchCodecs, loadPatchCodecs, type PatchCodecs } from "../server/patch-codecs";

const WASM = new URL("../server/patch_codecs.wasm", import.meta.url);
const JPG = new URL("fixtures/codecs/small.jpg", import.meta.url);
const PNG = new URL("fixtures/codecs/small.png", import.meta.url);
const AIRFRAMES = new URL("../src/map/airframes_kernel.wasm", import.meta.url);

const read = (u: URL): Uint8Array => {
  const b = readFileSync(u);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
};

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;
let tmp: string;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  tmp = mkdtempSync(join(tmpdir(), "patch-codecs-"));
});
afterEach(() => vi.restoreAllMocks());

/** Mean |Δ| per channel (0=r,1=g,2=b) between two same-dims RGBA images. */
function meanAbsDelta(a: Uint8Array, b: Uint8Array, ch: number): number {
  expect(b.length).toBe(a.length);
  let sum = 0;
  for (let i = ch; i < a.length; i += 4) sum += Math.abs(a[i] - b[i]);
  return sum / (a.length / 4);
}

function variance(img: { rgba: Uint8Array }, ch: number): number {
  let mean = 0;
  for (let i = ch; i < img.rgba.length; i += 4) mean += img.rgba[i];
  mean /= img.rgba.length / 4;
  let v = 0;
  for (let i = ch; i < img.rgba.length; i += 4) v += (img.rgba[i] - mean) ** 2;
  return v / (img.rgba.length / 4);
}

describe("codec fixtures", () => {
  it("stay committed at ≤ 5 kB each", () => {
    for (const u of [JPG, PNG]) expect(readFileSync(u).byteLength, u.pathname).toBeLessThanOrEqual(5120);
  });
});

describe("patch-codecs loader", () => {
  it("loads the committed artifact with one info line and no warn", () => {
    const codecs = loadPatchCodecs();
    expect(codecs).not.toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("is sync-instantiable (artifact under the 4 MB sync-compile cap)", () => {
    expect(readFileSync(WASM).byteLength).toBeLessThan(4 * 1024 * 1024);
  });

  it("answers null with exactly one warn on truncated artifact bytes", () => {
    const real = readFileSync(WASM);
    const cases: [string, Uint8Array][] = [
      ["half", real.slice(0, Math.floor(real.byteLength / 2))],
      ["header + 0xff body", (() => {
        const b = new Uint8Array(8 + 4096).fill(0xff);
        b.set(real.slice(0, 8), 0); // real magic+version, garbage rest
        return b;
      })()],
    ];
    for (const [name, bytes] of cases) {
      const file = join(tmp, `trunc-${name}.wasm`);
      writeFileSync(file, bytes);
      expect(loadPatchCodecs(file), name).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(cases.length);
  });

  it("answers null with one warn on the right module with the wrong exports", () => {
    // The airframes kernel: memory + alloc_n, no reset/dec/enc.
    expect(loadPatchCodecs(AIRFRAMES.pathname)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("answers null with one warn on a missing file", () => {
    expect(loadPatchCodecs(join(tmp, "nope.wasm"))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(existsSync(join(tmp, "nope.wasm"))).toBe(false);
  });

  it("bindPatchCodecs answers null silently (the loader owns the warn)", () => {
    const real = readFileSync(WASM);
    expect(bindPatchCodecs(real.slice(0, real.byteLength / 2))).toBeNull();
    expect(bindPatchCodecs(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(bindPatchCodecs(readFileSync(AIRFRAMES))).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    expect(bindPatchCodecs(real)).not.toBeNull();
  });
});

describe("patch-codecs decode", () => {
  let codecs: PatchCodecs;
  beforeEach(() => {
    codecs = bindPatchCodecs(readFileSync(WASM))!;
    expect(codecs).not.toBeNull();
  });

  it("decodes the fixtures to pinned dims with nonzero per-channel variance", () => {
    for (const [name, body] of [["jpg", read(JPG)], ["png", read(PNG)]] as const) {
      const img = codecs.decode(body);
      expect(img, name).not.toBeNull();
      expect({ w: img!.w, h: img!.h }, name).toEqual({ w: 64, h: 64 });
      expect(img!.rgba.length, name).toBe(64 * 64 * 4);
      for (const ch of [0, 1, 2]) expect(variance(img!, ch), `${name} ch${ch}`).toBeGreaterThan(0);
    }
  });

  it("rejects garbage bodies with null and never throws", () => {
    const bodies: [string, Uint8Array][] = [
      ["empty", new Uint8Array(0)],
      ["gif", new Uint8Array([...Buffer.from("GIF89a"), 1, 2, 3, 4, 5])],
      ["jpeg magic + noise", new Uint8Array([0xff, 0xd8, ...Array.from({ length: 200 }, (_, i) => (i * 37) % 251)])],
      ["png magic + noise", new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...Array.from({ length: 200 }, (_, i) => (i * 91) % 253)])],
      ["truncated jpg", read(JPG).slice(0, 6)],
      ["truncated jpg mid-scan", read(JPG).slice(0, Math.floor(read(JPG).length / 2))],
      ["truncated png header", read(PNG).slice(0, 20)],
      ["truncated png mid-data", read(PNG).slice(0, Math.floor(read(PNG).length / 2))],
    ];
    for (const [name, body] of bodies) {
      expect(() => expect(codecs.decode(body), name).toBeNull(), name).not.toThrow();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("round-trips both fixtures: dims equal, mean |Δ| < 6 per channel", () => {
    for (const [name, body] of [["jpg", read(JPG)], ["png", read(PNG)]] as [string, Uint8Array][]) {
      const d1 = codecs.decode(body)!;
      const enc = codecs.encodeRgba(d1, 80);
      expect(enc, name).not.toBeNull();
      const d2 = codecs.decode(enc!);
      expect(d2, name).not.toBeNull();
      expect({ w: d2!.w, h: d2!.h }, name).toEqual({ w: d1.w, h: d1.h });
      for (const ch of [0, 1, 2]) {
        expect(meanAbsDelta(d1.rgba, d2!.rgba, ch), `${name} ch${ch}`).toBeLessThan(6);
      }
    }
  });

  it("wires quality: q30 output is smaller than q90", () => {
    const d = codecs.decode(read(JPG))!;
    const low = codecs.encodeRgba(d, 30)!;
    const high = codecs.encodeRgba(d, 90)!;
    expect(low.length).toBeLessThan(high.length);
  });

  it("clamps quality and validates geometry instead of throwing", () => {
    const d = codecs.decode(read(PNG))!;
    for (const q of [0, 101, 1e9, Number.NaN, -5]) {
      const enc = codecs.encodeRgba({ ...d }, q);
      expect(enc, `q=${q}`).not.toBeNull();
      const back = codecs.decode(enc!);
      expect(back, `q=${q}`).not.toBeNull();
      expect({ w: back!.w, h: back!.h }).toEqual({ w: 64, h: 64 });
    }
    expect(codecs.encodeRgba({ w: 2, h: 2, rgba: new Uint8Array(15) }, 80)).toBeNull();
    expect(codecs.encodeRgba({ w: 0, h: 1, rgba: new Uint8Array(0) }, 80)).toBeNull();
    expect(codecs.encodeRgba({ w: 1.5, h: 1, rgba: new Uint8Array(6) }, 80)).toBeNull();
    expect(codecs.encodeRgba({ w: 1, h: 1, rgba: new Uint8Array(8) }, 80)).toBeNull();
  });

  it("reset() isolates calls: interleaved decodes stay byte-identical", () => {
    const a1 = codecs.decode(read(JPG))!;
    const mid = codecs.decode(read(PNG))!;
    const midEnc = codecs.encodeRgba(mid, 70)!;
    const a2 = codecs.decode(read(JPG))!;
    expect(Buffer.from(a2.rgba)).toEqual(Buffer.from(a1.rgba));
    // The encode in the middle produced real jpeg bytes that still decode.
    expect(codecs.decode(midEnc)).not.toBeNull();
  });

  it("zeroes the last-out bookkeeping on failed calls (dec_len/enc_len read 0 after failure)", () => {
    // Raw-ABI probe: the loader resets before every call, so the hazard is a
    // skipped reset — a failed dec/enc must answer 0 from the *_len getters,
    // never the previous call's block length (lib.rs contract).
    const ex = new WebAssembly.Instance(
      new WebAssembly.Module(readFileSync(WASM)),
      {},
    ).exports as Record<string, unknown> & { memory: WebAssembly.Memory };
    const reset = ex.reset as () => void;
    const alloc = ex.alloc_n as (n: number) => number;
    const dec = ex.dec as (p: number, l: number) => number;
    const decLen = ex.dec_len as () => number;
    const enc = ex.enc as (p: number, l: number, w: number, h: number, q: number) => number;
    const encLen = ex.enc_len as () => number;
    const png = read(PNG);
    reset();
    const p = alloc(png.length);
    expect(p).not.toBe(0);
    new Uint8Array(ex.memory.buffer, p, png.length).set(png);
    expect(dec(p, png.length)).not.toBe(0);
    expect(decLen()).toBeGreaterThan(0);
    // Failed decode, no reset in between: dec_len goes 0, and it never leaks
    // the dec block length through enc_len either (shared bookkeeping).
    const bad = alloc(8);
    new Uint8Array(ex.memory.buffer, bad, 8).set(new Uint8Array([0xff, 0xd8, 1, 2, 3, 4, 5, 6]));
    expect(dec(bad, 8)).toBe(0);
    expect(decLen()).toBe(0);
    expect(encLen()).toBe(0);
    // Same on the encode side: success sets a length, a failed call clears it.
    const px = alloc(4);
    new Uint8Array(ex.memory.buffer, px, 4).set([1, 2, 3, 4]);
    expect(enc(px, 4, 1, 1, 80)).not.toBe(0);
    expect(encLen()).toBeGreaterThan(0);
    expect(enc(px, 4, 1, 1, 0)).toBe(0);
    expect(encLen()).toBe(0);
  });

  it("reset() rewinds the arena: linear memory plateaus across repeated decodes", () => {
    // Raw-ABI probe (not through the loader): without the arena rewind, each
    // call's input + image internals + output block would pile up and memory
    // would climb page after page.
    const ex = new WebAssembly.Instance(
      new WebAssembly.Module(readFileSync(WASM)),
      {},
    ).exports as Record<string, unknown> & { memory: WebAssembly.Memory };
    const reset = ex.reset as () => void;
    const alloc = ex.alloc_n as (n: number) => number;
    const dec = ex.dec as (p: number, l: number) => number;
    const body = read(PNG);
    let plateaued = 0;
    for (let i = 0; i < 40; i++) {
      reset();
      const p = alloc(body.length);
      expect(p).not.toBe(0);
      new Uint8Array(ex.memory.buffer, p, body.length).set(body);
      expect(dec(p, body.length)).not.toBe(0);
      if (i === 5) plateaued = ex.memory.buffer.byteLength;
    }
    expect(plateaued).toBeGreaterThan(0);
    // Settled by iteration 5; nothing grows after that.
    expect(ex.memory.buffer.byteLength).toBe(plateaued);
  });
});
