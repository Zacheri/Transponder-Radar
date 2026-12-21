import type maplibregl from "maplibre-gl";
import type { LayerSpecification } from "@maplibre/maplibre-gl-style-spec";
import type { FeatureCollection } from "../data/features.js";

export const CRAFT_SOURCE_ID = "craft";

// "Noto Sans Regular" is served by both glyph sources: demotiles.maplibre.org
// (used by the Carto raster style) and OpenFreeMap (the vector fallback).
export const CRAFT_TEXT_FONT = ["Noto Sans Regular"] as const;

/** World-lock anchor: the constant world size is chosen so the icon matches
 *  its screen-mode size at this zoom, then screen px double per zoom below
 *  and above it (base-2 interpolation). WORLD_ICON_ANCHOR_MULT is the
 *  screen curve's value at the anchor zoom (0.5 + 8/9 × 0.6 = 31/30). */
export const WORLD_ICON_ANCHOR_ZOOM = 8;
export const WORLD_ICON_ANCHOR_MULT = 31 / 30;

/** Sea icons ride the size curve twice over: the 24 px sea silhouettes draw
 *  at half the 48 px air rasters' reference size, so AIS craft read tiny
 *  beside aircraft at every zoom. The slider stays air-only (the exemption
 *  predates this constant and still holds — sea never carries the scale). */
export const SEA_ICON_SIZE_MULT = 2;

/** The craft-icon size curve (0.5@z0 → 1.1@z9), branched per domain inside
 *  each stop value: sea rides curve × SEA_ICON_SIZE_MULT at every scale, air
 *  rides curve × scale/100 (byte-identical to the bare curve at 100 %).
 *
 *  The per-stop `case` shape is load-bearing: maplibre allows exactly ONE
 *  zoom-based interpolate per expression and forbids wrapping a zoom curve
 *  in a `case`/`*`, so a per-domain curve can only be expressed as stop
 *  values of one top-level zoom interpolate (a domain-wrapped pair fails
 *  style validation; pinned in test/style-validation.test.ts).
 *
 *  World mode: one constant world size — screen px double per zoom, drawn
 *  equal for both domains (world-lock is an opt-in toggle; keeping sea/air
 *  equal there leaves the pinned anchor/band fixtures untouched). maplibre
 *  only allows ["zoom"] inside a TOP-LEVEL interpolate, so the [1, 512] px
 *  device band (measured on the 48 px reference raster, i.e. a factor of
 *  1/48…512/48) is baked in as constant-output plateau stops at the ends,
 *  with one doubling stop per octave between them — exponential
 *  interpolation is exact for any stop span whose value ratio equals
 *  2^(zoom-span), which is what those stops guarantee. */
export function iconSizeExpr(scale: number, mode: "screen" | "world" = "screen"): unknown[] {
  if (mode === "world") {
    const ref = WORLD_ICON_ANCHOR_MULT * (scale / 100);
    const LO = 1 / 48;
    const HI = 512 / 48;
    const OCTAVES = Math.round(Math.log2(HI / LO)); // exactly 9 by construction
    const zLo = Math.min(
      22 - OCTAVES,
      Math.max(0, WORLD_ICON_ANCHOR_ZOOM + Math.log2(LO / ref)),
    );
    const stops: number[] = [];
    if (zLo > 0) stops.push(0, LO);
    for (let k = 0; k <= OCTAVES; k++) stops.push(zLo + k, LO * Math.pow(2, k));
    if (zLo + OCTAVES < 22) stops.push(22, HI);
    return ["interpolate", ["exponential", 2], ["zoom"], ...stops];
  }
  // Float-noise cleanup: 1.1 * 1.5 = 1.6500000000000001, and these stop
  // values ship in style JSON — keep them tidy and deterministic.
  const stop = (base: number, mult: number): number => Math.round(base * mult * 1e9) / 1e9;
  const branch = (base: number): unknown[] => [
    "case",
    ["==", ["get", "domain"], "sea"],
    stop(base, SEA_ICON_SIZE_MULT),
    stop(base, scale / 100),
  ];
  return ["interpolate", ["linear"], ["zoom"], 0, branch(0.5), 9, branch(1.1)];
}

export function craftLayerDefs(filter: any, scale = 100, mode: "screen" | "world" = "screen"): LayerSpecification[] {
  const common = { source: CRAFT_SOURCE_ID, filter, type: "symbol" as const };
  return [
    {
      ...common,
      id: "craft-icons",
      layout: {
        "icon-image": ["get", "icon"],
        "icon-size": iconSizeExpr(scale, mode) as any,
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "icon-rotate": ["get", "heading"],
        "icon-rotation-alignment": "map",
      },
      paint: {
        "icon-opacity": ["case", ["get", "stale"], 0.3, 1],
      },
    },
    {
      ...common,
      id: "craft-labels",
      // minzoom = this layer's own opacity-ramp start: below it the text was
      // invisible anyway, and minzoom (unlike visibility:none or text-opacity)
      // actually skips symbol placement — the globe's dominant CPU cost.
      minzoom: 4,
      layout: {
        "text-field": ["get", "label"],
        "text-font": [...CRAFT_TEXT_FONT],
        "text-size": 11,
        "text-offset": [0, 1.3],
        "text-allow-overlap": false,
        "text-ignore-placement": false,
      },
      paint: {
        "text-color": "#e6e9f0",
        "text-halo-color": "#000000",
        "text-halo-width": 1,
        "text-opacity": ["interpolate", ["linear"], ["zoom"], 4, 0, 6, 1],
      },
    },
    {
      ...common,
      id: "craft-sublabels",
      minzoom: 8, // own ramp start, same placement-skip rule as craft-labels
      layout: {
        "text-field": ["get", "sublabel"],
        "text-font": [...CRAFT_TEXT_FONT],
        "text-size": 10,
        "text-offset": [0, 2.4],
        "text-allow-overlap": false,
        "text-ignore-placement": true,
      },
      paint: {
        "text-color": "#90caf9",
        "text-halo-color": "#000000",
        "text-halo-width": 1,
        "text-opacity": ["interpolate", ["linear"], ["zoom"], 8, 0, 10, 1],
      },
    },
  ];
}

export function addCraftSource(map: maplibregl.Map): void {
  if (map.getSource(CRAFT_SOURCE_ID)) return;
  map.addSource(CRAFT_SOURCE_ID, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
}

export function setCraftData(map: maplibregl.Map, data: FeatureCollection): void {
  const src = map.getSource(CRAFT_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  src?.setData(data as any);
}

export function addCraftLayers(
  map: maplibregl.Map,
  filter: any,
  scale = 100,
  mode: "screen" | "world" = "screen",
): void {
  if (map.getLayer("craft-icons")) return;
  for (const layer of craftLayerDefs(filter, scale, mode)) map.addLayer(layer);
}

// Playback mode: labels stay visible but skip collision (dense frames).
// Sublabels already ignore placement. No-op when the layer is absent.
export function setPlaybackMode(map: maplibregl.Map, on: boolean): void {
  if (map.getLayer("craft-labels")) {
    map.setLayoutProperty("craft-labels", "text-ignore-placement", on);
  }
}
