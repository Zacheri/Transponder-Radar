import type { StorageLike } from "./icon-colors.js";

// 3D altitude-view settings (wave 15), persisted under radar.air3d and
// radar.air3dExag. Motion-cfg posture: own try/catch, a throwing or
// unreadable storage yields the default; save always writes (no
// removeItem-on-default). Defaults: 3D off, exaggeration auto.

const KEY = "radar.air3d";
const EXAG_KEY = "radar.air3dExag";

export const EXAG_MIN = 1;
export const EXAG_MAX = 20;

const clampExag = (v: number): number => Math.min(EXAG_MAX, Math.max(EXAG_MIN, v));

const resolve = (storage?: StorageLike): StorageLike => storage ?? globalThis.localStorage;

export function loadAir3dEnabled(storage?: StorageLike): boolean {
  try {
    return resolve(storage).getItem(KEY) === "1";
  } catch {
    return false; // storage unavailable or blocked — feature stays off
  }
}

export function saveAir3dEnabled(on: boolean, storage?: StorageLike): void {
  try {
    resolve(storage).setItem(KEY, on ? "1" : "0");
  } catch {
    // storage unavailable
  }
}

/** `radar.air3dExag`: "auto" (default) or a number clamped to [1, 20]. */
export function loadAir3dExag(storage?: StorageLike): "auto" | number {
  try {
    const raw = resolve(storage).getItem(EXAG_KEY);
    if (raw === null) return "auto";
    const text = raw.trim();
    if (text === "") return "auto";
    const v = Number(text);
    return Number.isFinite(v) ? clampExag(v) : "auto"; // corrupt ("banana", NaN, ±Infinity) → default
  } catch {
    return "auto";
  }
}

export function saveAir3dExag(v: "auto" | number, storage?: StorageLike): void {
  try {
    const value = typeof v === "number" && Number.isFinite(v) ? String(clampExag(v)) : "auto";
    resolve(storage).setItem(EXAG_KEY, value);
  } catch {
    // storage unavailable
  }
}
