// Hot-zone highlight: one plain rect per live zone (densest-cluster boxes,
// R4 broadcast copies) under the craft icons, each filled in its own
// dominant kind's color at 18% with a 1 px same-color outline (companion
// line layer — fill-outline-color cannot take a feature expression), plus a
// 50 km wall ring per zone on a dedicated source (region-walls.ts pattern —
// the footprint must not be extruded, it would slab over the interior).
// Pure defs + data builder, trackLayers.ts style.

import type maplibregl from "maplibre-gl";
import type { LayerSpecification } from "@maplibre/maplibre-gl-style-spec";
import type { LonLat } from "../../shared/geo.js";
import { wallRing, type RegionBox } from "../data/regions.js";

export const HOTZONE_SOURCE = "hotzone";
export const HOTZONE_WALLS_SOURCE = "hotzone-walls-src";
export const HOTZONE_LAYER = "hotzone-fill";
const OUTLINE = "hotzone-outline";
const WALLS = "hotzone-walls";

export function hotzoneDefs(): LayerSpecification[] {
  return [
    {
      id: HOTZONE_LAYER,
      type: "fill",
      source: HOTZONE_SOURCE,
      paint: {
        "fill-color": ["get", "color"],
        "fill-opacity": 0.18,
      },
    },
    {
      id: OUTLINE,
      type: "line",
      source: HOTZONE_SOURCE,
      paint: {
        "line-color": ["get", "color"],
        "line-width": 1,
      },
    },
  ];
}

/**
 * Auto-zone walls: the extrusion of a ring footprint is four open-top
 * walls at the same 50 km as the section walls; the lower opacity keeps
 * auto zones reading subordinate to the sections' 0.5.
 */
export function hotzoneWallsDef(): LayerSpecification {
  return {
    id: WALLS,
    type: "fill-extrusion",
    source: HOTZONE_WALLS_SOURCE,
    paint: {
      "fill-extrusion-height": 50000,
      "fill-extrusion-color": ["get", "color"],
      "fill-extrusion-opacity": 0.35,
    },
  };
}

export function addHotzoneLayer(map: maplibregl.Map): void {
  if (map.getLayer(HOTZONE_LAYER)) return;
  for (const id of [HOTZONE_SOURCE, HOTZONE_WALLS_SOURCE]) {
    if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: emptyFc() });
  }
  const below = (["craft-icons", "craft-labels"] as const).find((id) => map.getLayer(id));
  for (const layer of hotzoneDefs()) map.addLayer(layer, below);
  // Walls paint at the very TOP of the style (appended, no before-id):
  // fill-extrusion writes real depth where it draws, so a wall placed before
  // the craft layers depth-buries air-3d, the icons and the lifted trail
  // behind its near face. Painting last, the marker band only tints over
  // content (and nothing depth-reads after it).
  map.addLayer(hotzoneWallsDef());
}

type ZoneRect = { center: LonLat; halfW: number; halfH: number; count: number; color: string };

type HotzoneFC = {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    geometry: { type: "Polygon"; coordinates: number[][][] };
    properties: Record<string, string | number>;
  }[];
};

const emptyFc = (): HotzoneFC => ({ type: "FeatureCollection", features: [] });

// Server zones clamp lat to ±90 / lon to ±180 at construction (R1), so the
// rings need no client-side clamp. One closed ring per zone (<= 2, dominant-
// kind color per feature); an empty list clears both sources. The footprint
// rides the main source, the wall ring (same footprint, inset hole —
// wallRing) the dedicated walls source.
export function setHotzones(map: maplibregl.Map, zones: ZoneRect[]): void {
  const box = (zone: ZoneRect): RegionBox => [
    [zone.center.lat - zone.halfH, zone.center.lon - zone.halfW],
    [zone.center.lat + zone.halfH, zone.center.lon + zone.halfW],
  ];
  const fc: HotzoneFC = {
    type: "FeatureCollection",
    features: zones.map((zone) => {
      const w = zone.center.lon - zone.halfW;
      const e = zone.center.lon + zone.halfW;
      const s = zone.center.lat - zone.halfH;
      const n = zone.center.lat + zone.halfH;
      return {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [w, s],
              [e, s],
              [e, n],
              [w, n],
              [w, s],
            ],
          ],
        },
        properties: { color: zone.color, count: zone.count },
      };
    }),
  };
  (map.getSource(HOTZONE_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(fc as any);
  const walls: HotzoneFC = {
    type: "FeatureCollection",
    features: zones.map((zone) => ({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: wallRing(box(zone)) },
      properties: { color: zone.color },
    })),
  };
  (map.getSource(HOTZONE_WALLS_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(walls as any);
}
