import type maplibregl from "maplibre-gl";
import { loadBasemap, saveBasemap, type BasemapChoice } from "../data/basemap-cfg.js";
import type { StorageLike } from "../data/icon-colors.js";

export const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

// Carto's style uses one id for its source and its single raster layer.
export const CARTO_SOURCE_ID = "carto";

// Raster styles carry no glyphs of their own; text layers need an external
// source. demotiles serves "Noto Sans Regular" (see CRAFT_TEXT_FONT).
const GLYPHS_URL = "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf";

// Tiles come from the local server's offline cache (server/tilecache.ts), so
// the Carto key no longer rides on tile URLs and never ships to the browser.
export function cartoStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: {
      [CARTO_SOURCE_ID]: {
        type: "raster",
        tiles: ["/tiles/{z}/{x}/{y}.png"],
        tileSize: 256,
        attribution: "© OpenStreetMap contributors © CARTO",
      },
    },
    layers: [{ id: CARTO_SOURCE_ID, type: "raster", source: CARTO_SOURCE_ID }],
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
 *
 * Wave 14 §C: a stored gibs/cloudless choice is an explicit user pick and
 * short-circuits the matrix before the probe — the matrix's whole job is
 * picking a dark basemap when the user hasn't chosen; it must never flip or
 * re-persist a satellite value.
 */
export async function resolveBasemap(
  fetchImpl: typeof fetch = fetch,
  storage: StorageLike = localStorage,
): Promise<BasemapChoice> {
  const stored = loadBasemap(storage);
  if (stored === "gibs" || stored === "cloudless") return stored;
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

// --- Satellite basemaps (wave 14 §B/§C) -----------------------------------
//
// Tiles come from the server's source-namespaced local cache routes
// `GET /tiles/{source}[/{date}]/{z}/{x}/{y}.jpg` (server/tilecache.ts), so
// the browser never talks to NASA GIBS or EOX directly (spec R10, offline-
// first). Attribution strings ride on the source, where maplibre's
// AttributionControl renders the active source's credit automatically.

export const SAT_SOURCE_ID = "satellite";
export const SAT_LAYER_ID = "satellite";

export const GIBS_ATTRIBUTION = "NASA GIBS (MODIS/VIIRS True Color, LANCE)";
export const CLOUDLESS_ATTRIBUTION =
  "Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)";

export type SatelliteChoice = "gibs" | "cloudless";

export function gibsTilesUrl(date: string): string {
  return `/tiles/gibs/${date}/{z}/{x}/{y}.jpg`;
}

export function cloudlessTilesUrl(): string {
  return "/tiles/cloudless/{z}/{x}/{y}.jpg";
}

export function satelliteSource(choice: SatelliteChoice, date: string): maplibregl.RasterSourceSpecification {
  return choice === "gibs"
    // GoogleMapsCompatible_Level9: EPSG:3857, 256 px, z ≤ 9 (over-scale, no 404s).
    ? { type: "raster", tiles: [gibsTilesUrl(date)], tileSize: 256, maxzoom: 9, attribution: GIBS_ATTRIBUTION }
    // Sentinel-2 cloudless 2025 annual mosaic: static path, z ≤ 14.
    : { type: "raster", tiles: [cloudlessTilesUrl()], tileSize: 256, maxzoom: 14, attribution: CLOUDLESS_ATTRIBUTION };
}

const satelliteLayer = (opacity?: number): maplibregl.LayerSpecification => ({
  id: SAT_LAYER_ID,
  type: "raster",
  source: SAT_SOURCE_ID,
  ...(opacity === undefined ? {} : { paint: { "raster-opacity": opacity } }),
});

export function gibsStyle(date: string): maplibregl.StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: { [SAT_SOURCE_ID]: satelliteSource("gibs", date) },
    layers: [satelliteLayer()],
  };
}

export function cloudlessStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: { [SAT_SOURCE_ID]: satelliteSource("cloudless", "") },
    layers: [satelliteLayer()],
  };
}

export interface SatelliteStackOpts {
  date: string;
  blend: number; // 0–100 % satellite over the carto base
  cartoAvailable?: boolean; // false → never stack (spec §F4)
}

/**
 * Full inline style for a satellite view. Blend < 100 stacks the satellite
 * raster over a carto base at that raster-opacity (spec §C): the dark map
 * underneath keeps label/contrast context and hides night-side black;
 * blend 100 is pure satellite.
 */
export function satelliteStyle(choice: SatelliteChoice, opts: SatelliteStackOpts): maplibregl.StyleSpecification {
  const base = cartoStyle();
  const beneath = opts.blend < 100 && opts.cartoAvailable !== false;
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: {
      ...(beneath ? base.sources : {}),
      [SAT_SOURCE_ID]: satelliteSource(choice, opts.date),
    },
    layers: [...(beneath ? base.layers ?? [] : []), satelliteLayer(opts.blend / 100)],
  };
}

// Minimal structural view of the map the swap helpers need (test stubs
// satisfy it; maplibregl.Map is structurally assignable).
export interface BasemapOps {
  getSource(id: string): unknown;
  getLayer(id: string): unknown;
  addSource(id: string, source: unknown): void;
  removeSource(id: string): void;
  addLayer(layer: unknown, beforeId?: string): void;
  removeLayer(id: string): void;
  setPaintProperty(layerId: string, name: string, value: unknown): void;
}

// Overlay chain bottom. Every overlay (flight-trail/hotzone/ais-tiles/regions)
// is inserted before craft-icons, and setupStyleLayers inserts the trail
// layers first, then hot zones, AIS tiles and regions — so from bottom to top
// the chain leads with the first id below that exists. Re-inserted basemap
// layers must anchor directly under the LOWEST overlay present: anchoring at
// craft-icons would land the raster ABOVE the overlays (maplibre inserts
// directly below the beforeId anchor), burying them after any in-session
// basemap or satellite-date change.
const BASE_ANCHOR_LAYER_ID = "craft-icons";
const OVERLAY_ANCHOR_IDS = ["flight-trail", "hotzone-fill", "ais-tile-outline", "region-fill"];

// (Repo rule: NO full map.setStyle — swap the raster sources/layers instead,
// and maplibre re-refs the local tile URLs on the source swap.)
function basemapAnchor(map: BasemapOps): string | undefined {
  for (const id of OVERLAY_ANCHOR_IDS) if (map.getLayer(id)) return id;
  // Early swap (no overlays yet): craft-icons, else plain append.
  return map.getLayer(BASE_ANCHOR_LAYER_ID) ? BASE_ANCHOR_LAYER_ID : undefined;
}

/**
 * Effective satellite opacity for the apply path (spec §F4): without carto
 * there is no base to blend against, so a stored blend < 100 must never
 * ghost a satellite raster over whatever else is on the map — the drawer
 * locks its slider at 100 in that state and main.ts clamps identically at
 * every applyBasemap call site.
 */
export function effectiveSatelliteBlend(blend: number, cartoAvailable: boolean): number {
  return cartoAvailable ? blend : 100;
}

/**
 * openfreemap is a browser-side vector style, not a raster layer applyBasemap
 * can add or strip — and nothing removes it once the style booted with it.
 * Fix wave 2026-12-01 ruling: if EITHER side of a basemap change is
 * openfreemap, persist + location.reload(), so switching away no longer
 * lingers its vector base and attribution under the new basemap.
 */
export function needsBasemapReload(from: BasemapChoice, to: BasemapChoice): boolean {
  return from === "openfreemap" || to === "openfreemap";
}

export function applyBasemap(
  map: BasemapOps,
  choice: Exclude<BasemapChoice, "openfreemap">,
  opts: SatelliteStackOpts,
): void {
  for (const id of [SAT_LAYER_ID, CARTO_SOURCE_ID]) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of [SAT_SOURCE_ID, CARTO_SOURCE_ID]) if (map.getSource(id)) map.removeSource(id);
  // Same bottom anchor for every layer the swap adds: the carto blend base
  // lands directly below the satellite layer, both below the overlays.
  const before = basemapAnchor(map);
  const stack =
    choice === "carto"
      ? (cartoStyle() as { sources?: Record<string, unknown>; layers?: Record<string, unknown>[] })
      : (satelliteStyle(choice, opts) as unknown as {
          sources?: Record<string, unknown>;
          layers?: Record<string, unknown>[];
        });
  for (const [id, source] of Object.entries(stack.sources ?? {})) map.addSource(id, source);
  for (const layer of stack.layers ?? []) map.addLayer(layer, before);
}

/**
 * Live blend change on a satellite view: paint opacity on the stable
 * satellite layer id, adding/removing the carto base when the 100 % mark
 * is crossed. Inert on non-satellite views (no satellite layer).
 */
export function setSatelliteBlend(map: BasemapOps, blend: number, cartoAvailable = true): void {
  if (!map.getLayer(SAT_LAYER_ID)) return;
  map.setPaintProperty(SAT_LAYER_ID, "raster-opacity", blend / 100);
  const wantBase = blend < 100 && cartoAvailable;
  const hasBase = map.getSource(CARTO_SOURCE_ID) != null;
  if (wantBase && !hasBase) {
    const base = cartoStyle();
    map.addSource(CARTO_SOURCE_ID, base.sources?.[CARTO_SOURCE_ID]);
    map.addLayer({ id: CARTO_SOURCE_ID, type: "raster", source: CARTO_SOURCE_ID }, SAT_LAYER_ID);
  } else if (!wantBase && hasBase) {
    map.removeLayer(CARTO_SOURCE_ID);
    map.removeSource(CARTO_SOURCE_ID);
  }
}
