import type { StorageLike } from "./icon-colors.js";

// Icon-size setting (flat map icon scale, percent). Motion-cfg posture: own
// try/catch, a throwing or unreadable storage yields the default; save always
// writes (no removeItem-on-default). A stored value outside the bounds or
// off the 5-step grid is corrupt: it defaults rather than clamps.

const KEY = "radar.iconScale";

export const ICON_SCALE_MIN = 25;
export const ICON_SCALE_MAX = 500;
export const ICON_SCALE_STEP = 5;
const DEFAULT_SCALE = 100;

const resolve = (storage?: StorageLike): StorageLike => storage ?? globalThis.localStorage;

/** Bounds + step grid: corrupt or out-of-range → 100. */
export function sanitizeIconScale(v: number): number {
  if (!Number.isFinite(v) || v < ICON_SCALE_MIN || v > ICON_SCALE_MAX) return DEFAULT_SCALE;
  return Math.round(v / ICON_SCALE_STEP) * ICON_SCALE_STEP;
}

/** `radar.iconScale`: 25–500, step 5; corrupt or out-of-range → 100. */
export function loadIconScale(storage?: StorageLike): number {
  try {
    const raw = resolve(storage).getItem(KEY);
    if (raw === null) return DEFAULT_SCALE;
    const text = raw.trim();
    if (text === "") return DEFAULT_SCALE;
    return sanitizeIconScale(Number(text));
  } catch {
    return DEFAULT_SCALE;
  }
}

export function saveIconScale(v: number, storage?: StorageLike): void {
  try {
    resolve(storage).setItem(KEY, String(sanitizeIconScale(v)));
  } catch {
    // storage unavailable
  }
}

// Globe mesh hatch ("Aircraft 3D models"): default ON — the globe draws
// procedural meshes; off forces the raster-quad path there. Anything but
// the literal "0" reads as on ("1", corrupt, absent, blocked storage all
// yield the default-on truth).

const MESH_KEY = "radar.airMesh3d";
const LABELS_KEY = "radar.labelsOnly";

export function loadLabelsOnly(storage?: StorageLike): boolean {
  try {
    return resolve(storage).getItem(LABELS_KEY) === "1";
  } catch {
    return false; // storage unavailable or blocked — icons stay visible
  }
}

export function saveLabelsOnly(on: boolean, storage?: StorageLike): void {
  try {
    resolve(storage).setItem(LABELS_KEY, on ? "1" : "0");
  } catch {
    // storage unavailable
  }
}

// Icon-size mode (radar.iconSizeMode): "screen" (today's constant-on-screen
// size curve) or "world" (icons fixed in the world, growing with zoom).
// Only the exact string "world" reads as world; everything else is screen.

export type IconSizeMode = "screen" | "world";

const SIZE_MODE_KEY = "radar.iconSizeMode";

export function loadIconSizeMode(storage?: StorageLike): IconSizeMode {
  try {
    return resolve(storage).getItem(SIZE_MODE_KEY) === "world" ? "world" : "screen";
  } catch {
    return "screen"; // storage unavailable or blocked — the known-good curve
  }
}

export function saveIconSizeMode(mode: IconSizeMode, storage?: StorageLike): void {
  try {
    resolve(storage).setItem(SIZE_MODE_KEY, mode === "world" ? "world" : "screen");
  } catch {
    // storage unavailable
  }
}

export function loadAirMesh3d(storage?: StorageLike): boolean {
  try {
    return resolve(storage).getItem(MESH_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveAirMesh3d(on: boolean, storage?: StorageLike): void {
  try {
    resolve(storage).setItem(MESH_KEY, on ? "1" : "0");
  } catch {
    // storage unavailable
  }
}
