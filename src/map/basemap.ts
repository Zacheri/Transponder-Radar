import type maplibregl from "maplibre-gl";
import { loadBasemap, saveBasemap, type BasemapChoice } from "../data/basemap-cfg.js";
import type { StorageLike } from "../data/icon-colors.js";

export const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

// Tiles come from the local server's offline cache (server/tilecache.ts), so
// the Carto key no longer rides on tile URLs and never ships to the browser.
export function cartoStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    // Raster styles carry no glyphs of their own; text layers need an external
    // source. demotiles serves "Noto Sans Regular" (see CRAFT_TEXT_FONT).
    glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
    sources: {
      carto: {
        type: "raster",
        tiles: ["/tiles/{z}/{x}/{y}.png"],
        tileSize: 256,
        attribution: "© OpenStreetMap contributors © CARTO",
      },
    },
    layers: [{ id: "carto", type: "raster", source: "carto" }],
  };
}

/**
 * "ok" = real tiles; "placeholder" = definitive (server says the key yields
 * placeholder bytes, or there is no key); "network" = inconclusive — the
 * local server answered 503 (upstream unreachable) or was unreachable itself.
 */
export type CartoProbe = "ok" | "placeholder" | "network";

// The key validity check lives server-side (GET /tiles/probe runs the
// two-tile placeholder byte-compare with the server's key — see
// server/tilecache.ts), so the browser just asks the local server.
export async function probeCarto(fetchImpl: typeof fetch = fetch): Promise<CartoProbe> {
  try {
    const res = await fetchImpl("/tiles/probe");
    if (res.ok) return "ok";
    // 503 is the server shrugging, not answering: the carto tiles may be
    // perfectly fine (offline reload, cached backlog) — replay, don't switch.
    return res.status === 503 ? "network" : "placeholder";
  } catch {
    return "network";
  }
}

/**
 * Sticky-basemap decision matrix (fix wave 2026-11-28): probe ok → carto,
 * persisted; definitive placeholder → openfreemap, persisted; network
 * failure → replay the persisted choice (default carto) and persist
 * nothing, so an offline reload keeps using the tile cache the spec
 * promises instead of fetching a doomed OpenFreeMap style.
 */
export async function resolveBasemap(
  fetchImpl: typeof fetch = fetch,
  storage: StorageLike = localStorage,
): Promise<BasemapChoice> {
  const outcome = await probeCarto(fetchImpl);
  const choice: BasemapChoice =
    outcome === "ok"
      ? "carto"
      : outcome === "placeholder"
        ? "openfreemap"
        : loadBasemap(storage) ?? "carto";
  if (outcome !== "network") saveBasemap(choice, storage);
  return choice;
}
