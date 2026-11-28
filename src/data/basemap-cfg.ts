import type { StorageLike } from "./icon-colors.js";

// Last DEFINITIVE basemap choice, persisted under radar.basemap
// ("carto" | "openfreemap"). Read only when a probe is inconclusive (the
// server could not reach upstream): an offline reload then replays the
// working choice — carto hits the server's tile cache, openfreemap the
// browser's style cache. Absent/corrupt/throwing storage yield null = no
// stored preference; the caller defaults to carto.

const KEY = "radar.basemap";

export type BasemapChoice = "carto" | "openfreemap";

export function loadBasemap(storage: StorageLike): BasemapChoice | null {
  let raw: string | null;
  try {
    raw = storage.getItem(KEY);
  } catch {
    return null;
  }
  return raw === "carto" || raw === "openfreemap" ? raw : null;
}

export function saveBasemap(choice: BasemapChoice, storage: StorageLike): void {
  try {
    storage.setItem(KEY, choice);
  } catch {
    // storage unavailable
  }
}
