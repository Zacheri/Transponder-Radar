// Server-side WASM codec kernel for patch stitching: jpeg/png decode to
// RGBA and jpeg encode via rust/codecs (the committed artifact lives beside
// this file as patch_codecs.wasm, refreshed by scripts/build-wasm.sh). There
// is no JS codec reference (no npm deps rule) — the degrade path IS the
// fallback: loadPatchCodecs answers null and the stitcher mirrors whole
// tiles instead. Sync by design (boot-time Node, readFileSync + sync
// instantiate); every method answers null on any failure and never throws.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type RgbaImage = { w: number; h: number; rgba: Uint8Array };

export type PatchCodecs = {
  /** Jpeg/png body → RGBA pixels; null on any other format or failure. */
  decode(body: Uint8Array): RgbaImage | null;
  /** RGBA → jpeg bytes, quality 1–100 (clamped, default 80); null on failure. */
  encodeRgba(img: RgbaImage, q?: number): Uint8Array | null;
};

const EXPORTS = ["reset", "alloc_n", "dec", "dec_len", "enc", "enc_len"] as const;

const isJpeg = (b: Uint8Array): boolean => b.length >= 2 && b[0] === 0xff && b[1] === 0xd8;
const isPng = (b: Uint8Array): boolean =>
  b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/** Instantiate + validate + bind. Null silently on any failure (the caller
 * owns the single warn line, airframes-kernel convention). */
export function bindPatchCodecs(bytes: Uint8Array<ArrayBuffer>): PatchCodecs | null {
  let instance: WebAssembly.Instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  } catch {
    return null;
  }
  const ex = instance.exports as Record<string, unknown>;
  if (
    !(ex.memory instanceof WebAssembly.Memory) ||
    EXPORTS.some((k) => typeof ex[k] !== "function")
  ) {
    return null;
  }
  const memory = ex.memory;
  const reset = ex.reset as () => void;
  const allocN = ex.alloc_n as (n: number) => number;
  const dec = ex.dec as (ptr: number, len: number) => number;
  const decLen = ex.dec_len as () => number;
  const enc = ex.enc as (ptr: number, len: number, w: number, h: number, q: number) => number;
  const encLen = ex.enc_len as () => number;

  function decode(body: Uint8Array): RgbaImage | null {
    try {
      if (!isJpeg(body) && !isPng(body)) return null;
      reset();
      const ptr = allocN(body.length);
      if (ptr === 0) return null;
      new Uint8Array(memory.buffer, ptr, body.length).set(body);
      const out = dec(ptr, body.length);
      if (out === 0) return null;
      const len = decLen();
      if (len < 8) return null;
      const view = new Uint8Array(memory.buffer, out, len); // fresh after any grow
      const head = new DataView(view.buffer, view.byteOffset, 8);
      const w = head.getUint32(0, true);
      const h = head.getUint32(4, true);
      if (view.length !== 8 + w * h * 4 || w < 1 || h < 1) return null;
      return { w, h, rgba: view.subarray(8).slice() }; // copy out before the next call
    } catch {
      return null;
    }
  }

  function encodeRgba(img: RgbaImage, q = 80): Uint8Array | null {
    try {
      const { w, h, rgba } = img;
      if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) return null;
      if (!(rgba instanceof Uint8Array) || rgba.length !== w * h * 4) return null;
      const quality = Math.min(100, Math.max(1, Math.round(Number.isFinite(q) ? q : 80)));
      reset();
      const ptr = allocN(rgba.length);
      if (ptr === 0) return null;
      new Uint8Array(memory.buffer, ptr, rgba.length).set(rgba);
      const out = enc(ptr, rgba.length, w, h, quality);
      if (out === 0) return null;
      const len = encLen();
      if (len < 1) return null;
      return new Uint8Array(memory.buffer, out, len).slice();
    } catch {
      return null;
    }
  }

  return { decode, encodeRgba };
}

/** Read + bind the committed artifact. Never throws; one console line either
 * way. `wasmPath` is a test seam; the default sits beside this module. */
export function loadPatchCodecs(wasmPath?: string): PatchCodecs | null {
  try {
    const file = wasmPath ?? fileURLToPath(new URL("./patch_codecs.wasm", import.meta.url));
    const bytes = readFileSync(file);
    const codecs = bindPatchCodecs(bytes);
    if (!codecs) throw new Error("module rejected");
    console.info(`patch-codecs: wasm codec kernel loaded (${bytes.byteLength} bytes)`);
    return codecs;
  } catch (err) {
    console.warn("patch-codecs: wasm codecs unavailable — stitcher mirrors whole tiles", err);
    return null;
  }
}
