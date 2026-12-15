import type maplibregl from "maplibre-gl";
import type { LayerSpecification } from "@maplibre/maplibre-gl-style-spec";
import type { FeatureCollection } from "../data/features.js";

export const CRAFT_SOURCE_ID = "craft";

// "Noto Sans Regular" is served by both glyph sources: demotiles.maplibre.org
// (used by the Carto raster style) and OpenFreeMap (the vector fallback).
export const CRAFT_TEXT_FONT = ["Noto Sans Regular"] as const;

/** The craft-icons size curve (0.5@z0 → 1.1@z9) scaled by a percent. 100
 * returns the bare curve, so the default style is untouched; otherwise a
 * case keeps sea craft on the bare curve and multiplies only air. */
export function iconSizeExpr(scale: number): unknown[] {
  const curve = ["interpolate", ["linear"], ["zoom"], 0, 0.5, 9, 1.1];
  if (scale === 100) return curve;
  return ["case", ["==", ["get", "domain"], "sea"], curve, ["*", scale / 100, curve]];
}

export function craftLayerDefs(filter: any, scale = 100): LayerSpecification[] {
  const common = { source: CRAFT_SOURCE_ID, filter, type: "symbol" as const };
  return [
    {
      ...common,
      id: "craft-icons",
      layout: {
        "icon-image": ["get", "icon"],
        "icon-size": iconSizeExpr(scale) as any,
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

export function addCraftLayers(map: maplibregl.Map, filter: any, scale = 100): void {
  if (map.getLayer("craft-icons")) return;
  for (const layer of craftLayerDefs(filter, scale)) map.addLayer(layer);
}

// Playback mode: labels stay visible but skip collision (dense frames).
// Sublabels already ignore placement. No-op when the layer is absent.
export function setPlaybackMode(map: maplibregl.Map, on: boolean): void {
  if (map.getLayer("craft-labels")) {
    map.setLayoutProperty("craft-labels", "text-ignore-placement", on);
  }
}
