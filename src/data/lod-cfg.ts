import type { StorageLike } from "./icon-colors.js";

// Map-detail (LOD) settings (wave 27): how many stages of raster render
// detail to give up (0 = full detail), whether to stream tiles only at that
// detail, and whether the eager warm reaches one zoom deeper. airframe-cfg
// posture: own try/catch per read/write, a throwing or unreadable storage
// yields the default; save always writes (no removeItem-on-default). A
// stored detail count outside the bounds or off the integer grid is corrupt:
// it defaults rather than clamps (sanitize-not-clamp, the icon-scale idiom).

const LOD_KEY = "radar.mapLod";
const STREAM_KEY = "radar.mapLodStreaming";
const DEEP_KEY = "radar.mapLodDeepWarm";

export const MAP_LOD_MAX = 6;

const resolve = (storage?: StorageLike): StorageLike => storage ?? globalThis.localStorage;

/** Bounds + integers: corrupt or out-of-range → 0 (sanitize, not clamp). */
const sanitizeLod = (v: number): number =>
  Number.isInteger(v) && v >= 0 && v <= MAP_LOD_MAX ? v : 0;

/** `radar.mapLod`: integers 0–6; corrupt or out-of-range → 0 (Full detail). */
export function loadMapLod(storage?: StorageLike): number {
  try {
    const raw = resolve(storage).getItem(LOD_KEY);
    if (raw === null) return 0;
    const text = raw.trim();
    if (text === "") return 0;
    return sanitizeLod(Number(text));
  } catch {
    return 0;
  }
}

export function saveMapLod(storage: StorageLike | undefined, n: number): void {
  try {
    resolve(storage).setItem(LOD_KEY, String(sanitizeLod(n)));
  } catch {
    // storage unavailable
  }
}

// Streaming switch: default ON — the basemap streams only up to the detail
// cap; anything but the literal "0" reads as on ("1", corrupt, absent,
// blocked storage all yield the default-on truth).

export function loadLodStream(storage?: StorageLike): boolean {
  try {
    return resolve(storage).getItem(STREAM_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveLodStream(storage: StorageLike | undefined, on: boolean): void {
  try {
    resolve(storage).setItem(STREAM_KEY, on ? "1" : "0");
  } catch {
    // storage unavailable
  }
}

// Eager deep-warm: default OFF — only the literal "1" reads as on. It
// reaches one zoom deeper in the warm queue, which only exists while
// streaming is off.

export function loadLodDeep(storage?: StorageLike): boolean {
  try {
    return resolve(storage).getItem(DEEP_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveLodDeep(storage: StorageLike | undefined, on: boolean): void {
  try {
    resolve(storage).setItem(DEEP_KEY, on ? "1" : "0");
  } catch {
    // storage unavailable
  }
}
