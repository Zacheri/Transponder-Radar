// Flight-context layers: the selected aircraft's past trail (solid, colored
// per craft kind through the feature `color` property), the predicted path
// (dashed teal) and the destination label. Pure defs + data builders live
// here so style-validation tests can check them without a live map.
//
// Insertion order is runtime, not part of the defs: addTrackLayers inserts
// each layer BELOW `craft-icons` (falling back to `craft-labels`, then to
// plain append) so craft symbols and labels always paint on top of tracks.
//
// Longitudes are never renormalized back into ±180: unwrapped longitudes
// (|lon| > 180) must pass through GeoJSON untouched. The flight-trail setter
// unwraps raw ±180 recorded points first (unwrapLongitudes) so a dateline
// crossing does not draw across the whole world; the predicted path arrives
// unwrapped from shared/geo greatCircle already.

import type maplibregl from "maplibre-gl";
import type { LayerSpecification } from "@maplibre/maplibre-gl-style-spec";
import { CRAFT_TEXT_FONT } from "./layers.js";
import type { LonLat } from "../../shared/geo.js";

export const TRACK_SOURCES = ["flight-trail", "flight-predicted", "flight-dest"] as const;

const TRAIL = "flight-trail";
const PREDICTED = "flight-predicted";
const DEST = "flight-dest";

export function trackLayerDefs(): LayerSpecification[] {
  return [
    {
      id: TRAIL,
      type: "line",
      source: TRAIL,
      paint: {
        "line-color": ["get", "color"],
        "line-width": 2,
        "line-opacity": 0.9,
      },
    },
    {
      id: PREDICTED,
      type: "line",
      source: PREDICTED,
      paint: {
        "line-color": "#80cbc4",
        "line-width": 2,
        "line-dasharray": [2, 2],
      },
    },
    {
      id: DEST,
      type: "symbol",
      source: DEST,
      layout: {
        "text-field": ["get", "name"],
        "text-font": [...CRAFT_TEXT_FONT],
        "text-size": 11,
        "text-offset": [0, 1],
      },
      paint: {
        "text-color": "#e0e0e0",
        "text-halo-color": "#000000",
        "text-halo-width": 1,
      },
    },
  ];
}

export function addTrackLayers(map: maplibregl.Map): void {
  if (map.getLayer(TRAIL)) return;
  for (const id of TRACK_SOURCES) {
    if (!map.getSource(id)) {
      map.addSource(id, { type: "geojson", data: emptyFc() });
    }
  }
  const below = (["craft-icons", "craft-labels"] as const).find((id) => map.getLayer(id));
  for (const layer of trackLayerDefs()) map.addLayer(layer, below);
}

type LineFeature = {
  type: "Feature";
  geometry: { type: "LineString"; coordinates: [number, number][] };
  properties: Record<string, string>;
};
type PointFeature = {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: Record<string, string>;
};
type TrackFC = {
  type: "FeatureCollection";
  features: (LineFeature | PointFeature)[];
};

const emptyFc = (): TrackFC => ({ type: "FeatureCollection", features: [] });

// < 2 points cannot form a line; the layer would draw nothing anyway.
function lineFc(points: readonly LonLat[], properties: Record<string, string>): TrackFC {
  if (points.length < 2) return emptyFc();
  const coords = points.map((p) => [p.lon, p.lat] as [number, number]);
  return { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties }] };
}

function setData(map: maplibregl.Map, id: string, data: TrackFC): void {
  const src = map.getSource(id) as maplibregl.GeoJSONSource | undefined;
  src?.setData(data as any);
}

// Recorded trail points carry raw ±180 longitudes, so a dateline crossing
// draws straight across the map. Shift each point by a multiple of 360 to
// keep it within 180° of its predecessor (same algorithm as shared/geo
// greatCircle); the first point is verbatim, so already-unwrapped paths pass
// through untouched. Extra fields (the 3D feed's altFt) ride along.
export function unwrapLongitudes<T extends LonLat>(points: readonly T[]): T[] {
  const out: T[] = [];
  let prevLon: number | undefined;
  for (const p of points) {
    const lon =
      prevLon === undefined ? p.lon : p.lon + 360 * Math.round((prevLon - p.lon) / 360);
    out.push({ ...p, lon });
    prevLon = lon;
  }
  return out;
}

/**
 * Keep only the CURRENT flight: drop everything up to and including the LAST
 * on-ground point (the gate is exactly `onGround === true` — null/undefined/
 * false are no gate). A path that never leaves the ground trims to nothing;
 * a path with no gate passes through unchanged.
 */
export function trimToCurrentFlight<T extends { onGround?: boolean | null }>(
  points: readonly T[],
): T[] {
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].onGround === true) return points.slice(i + 1);
  }
  return [...points];
}

/** A 9-minute hole: no air-traffic feed cadence (45 s…1 h /tracks rows) is
 * that long INSIDE one flight; 24 h of /tracks for a hopped airframe always
 * starts a new flight after a longer hole (the unobserved ground hours). */
const FLIGHT_GAP_MS = 9 * 60_000;
/** 250 km inside 90 s = 10 000 km/h — no aircraft; a different flight or a
 * glitch fix, and everything before it is not the path being flown now. */
const FLIGHT_JUMP_M = 250_000;

/**
 * Return only the CURRENT FLIGHT: the trailing airborne segment of a merged
 * (history ∪ OpenSky) path. trimToCurrentFlight handles observed ground
 * points; this closes what they miss — hops that happened while nothing
 * was recording (24 h /tracks stitches flight 1 to flight 2 with a
 * teleport-straight that is not a flight path). Three cuts, walking back
 * from the tail: trailing on-ground points (taxi-in scribble is a loop at
 * route scale), gaps > 9 min, and > 250 km jumps inside 90 s.
 */
export function lastFlightSegment<
  T extends { t: number; lat: number; lon: number; onGround?: boolean | null },
>(points: readonly T[]): T[] {
  let end = points.length;
  while (end > 0 && points[end - 1].onGround === true) end--;
  if (end === 0) return [];
  for (let i = end - 1; i > 0; i--) {
    const gap = points[i].t - points[i - 1].t;
    if (gap > FLIGHT_GAP_MS) return points.slice(i);
    if (gap <= 90_000 && groundDistanceM(points[i - 1], points[i]) > FLIGHT_JUMP_M) return points.slice(i);
  }
  return points.slice(0, end);
}

function groundDistanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6_371_000;
  const p = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * p) / 2) ** 2 +
    Math.cos(a.lat * p) * Math.cos(b.lat * p) * Math.sin(((b.lon - a.lon) * p) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function setTrailData(map: maplibregl.Map, path: readonly LonLat[], color: string): void {
  setData(map, TRAIL, lineFc(unwrapLongitudes(path), { color }));
}

export function clearTrailData(map: maplibregl.Map): void {
  setData(map, TRAIL, emptyFc());
}

export function setPredictedData(map: maplibregl.Map, coords: readonly LonLat[] | null): void {
  setData(map, PREDICTED, coords ? lineFc(coords, {}) : emptyFc());
}

export function clearPredicted(map: maplibregl.Map): void {
  setData(map, PREDICTED, emptyFc());
}

export function setDestMarker(map: maplibregl.Map, dest: (LonLat & { name: string }) | null): void {
  const fc: TrackFC = dest
    ? {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [dest.lon, dest.lat] },
            properties: { name: dest.name },
          },
        ],
      }
    : emptyFc();
  setData(map, DEST, fc);
}

export function clearDestMarker(map: maplibregl.Map): void {
  setData(map, DEST, emptyFc());
}
