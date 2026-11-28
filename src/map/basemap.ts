import type maplibregl from "maplibre-gl";

export const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

// Tiles come from the local server's offline cache (server/tilecache.ts), so
// the Carto key no longer rides on tile URLs and never ships to the browser.
// The optional argument is retired — legacy style harnesses still pass a key;
// it is never read.
export function cartoStyle(_apiKey?: string): maplibregl.StyleSpecification {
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

// The key validity check moved server-side (GET /tiles/probe runs the
// two-tile placeholder byte-compare with the server's key — see
// server/tilecache.ts), so the browser just asks the local server.
export async function probeCarto(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl("/tiles/probe");
    return res.ok;
  } catch {
    return false;
  }
}
