// Warm-aim math for the tile.warm frame (wave 27-A). When streaming is off,
// the map renders the raster source capped at MIN_RENDER_ZOOM + mapLod
// stages coarse; a warm asks the SERVER to pre-fetch the deeper zoom stages
// so the first zoom-in reads from disk. This module owns the aim: which
// registry source a basemap choice names (and its natural maxzoom), and
// which per-zoom tile ranges a viewport wants pre-fetched. Pure — no map,
// no socket, no storage.

import type { BasemapChoice, SatelliteProductKey } from "./basemap-cfg.js";

// Mirrors server/hub.ts (the validator that refuses what we send).
export const WARM_MAX_RANGES = 2;
export const WARM_MAX_TILES_PER_RANGE = 24;

export interface WarmRange {
  z: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface WarmTarget {
  source: string;
  /** Set only for dated sources (the gibs products); the frame omits it otherwise. */
  date?: string;
  /** The source's natural ceiling (pre-LOD-cap): the stage math lives here. */
  natural: number;
}

// Natural maxzooms mirror the client source builders in src/map/basemap.ts
// and server/tilecache.ts (gibs family 9, cloudless 14, esri/usgs/patch-best
// 19, patch-latest 9, carto 19). openfreemap is a vector style: no raster
// ladder to pre-fetch.
export function warmTarget(
  choice: BasemapChoice,
  product: SatelliteProductKey,
  date: string,
): WarmTarget | null {
  switch (choice) {
    case "carto":
      return { source: "carto", natural: 19 };
    case "gibs":
      return { source: product, date, natural: 9 };
    case "cloudless":
      return { source: "cloudless", natural: 14 };
    case "esri":
      return { source: "esri", natural: 19 };
    case "usgs":
      return { source: "usgs", natural: 19 };
    case "patch-latest":
      return { source: "patch-latest", natural: 9 };
    case "patch-best":
      return { source: "patch-best", natural: 19 };
    case "openfreemap":
      return null;
  }
}

export interface TileRangeInput {
  west: number;
  south: number;
  east: number;
  north: number;
  /** Current map zoom (map.getZoom()). */
  zoom: number;
  natural: number;
  deep: boolean;
}

// Web-mercator tile bounds. Inputs outside [-180,180]/[-85.06,85.06] clamp
// (globe panning pushes bounds past the antimeridian); an east not east of
// west — an antimeridian view's getBounds pair — is treated as world-wide.
function rangeAt(z: number, west: number, south: number, east: number, north: number): WarmRange | null {
  const n = 2 ** z;
  const lon = (v: number): number => Math.min(180, Math.max(-180, v));
  const lat = (v: number): number => Math.min(85.06, Math.max(-85.06, v));
  const w = lon(west);
  const e = lon(east);
  if (!(e > w)) return null; // inverted / equal: world-wide
  const s = lat(south);
  const nt = lat(north);
  if (!(nt > s)) return null;
  let x0 = Math.floor(((w + 180) / 360) * n);
  let x1 = Math.floor(((e + 180) / 360) * n);
  const yAt = (phi: number): number => {
    const f = (phi * Math.PI) / 180;
    return (1 - Math.atanh(Math.sin(f)) / Math.PI) / 2;
  };
  let y0 = Math.floor(yAt(nt) * n);
  let y1 = Math.floor(yAt(s) * n);
  x0 = Math.min(n - 1, Math.max(0, x0));
  x1 = Math.min(n - 1, Math.max(0, x1));
  y0 = Math.min(n - 1, Math.max(0, y0));
  y1 = Math.min(n - 1, Math.max(0, y1));
  if (x1 - x0 + 1 >= n || y1 - y0 + 1 >= n) return null; // full axis: over the budget
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > WARM_MAX_TILES_PER_RANGE) return null; // drop, never clip
  return { z, x0, x1, y0, y1 };
}

/**
 * The stages to pre-fetch for a viewport: the FIRST stage above the current
 * zoom (`ceil(zoom) + 1`), plus one more with `deep`, clamped to the source's
 * natural maxzoom (a range above it would only 404-refuse server-side, and
 * maplibre never renders past the cap either). Over-budget ranges drop whole
 * — the next moveend retries; nothing here clips a range to squeeze in.
 */
export function tileRanges(input: TileRangeInput): WarmRange[] {
  const lo = Math.min(input.natural, Math.ceil(input.zoom) + 1);
  const hi = Math.min(input.natural, lo + (input.deep ? 1 : 0));
  const out: WarmRange[] = [];
  for (let z = lo; z <= hi && out.length < WARM_MAX_RANGES; z++) {
    const r = rangeAt(z, input.west, input.south, input.east, input.north);
    if (r) out.push(r);
  }
  return out;
}
