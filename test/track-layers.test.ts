import { describe, it, expect } from "vitest";
import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import type maplibregl from "maplibre-gl";
import {
  TRACK_SOURCES,
  trackLayerDefs,
  setTrailData,
  clearTrailData,
  setPredictedData,
  clearPredicted,
  setDestMarker,
  clearDestMarker,
  unwrapLongitudes,
  trimToCurrentFlight,
  lastFlightSegment,
  dropTrailSpikes,
  destMatchesFlight,
  trailBearingDeg,
} from "../src/map/trackLayers.js";
import { initialBearingDeg } from "../shared/geo.js";
import { CRAFT_SOURCE_ID, CRAFT_TEXT_FONT, craftLayerDefs } from "../src/map/layers.js";
import { buildIconFilter } from "../src/data/filter.js";

// Pure-def + data-builder coverage only: layer registration and line
// rendering need a live map (no WebGL in node) and are browser-verified.

const def = (id: string) => trackLayerDefs().find((l) => l.id === id) as any;

const emptyFcSource = () => ({ type: "geojson", data: { type: "FeatureCollection", features: [] } });

describe("trackLayerDefs", () => {
  it("defines the three track layers in TRACK_SOURCES order, source id === layer id", () => {
    const defs = trackLayerDefs();
    expect(defs.map((l) => l.id)).toEqual([...TRACK_SOURCES]);
    for (const l of defs) expect((l as { source?: unknown }).source).toBe(l.id);
    expect(defs.map((l) => l.type)).toEqual(["line", "line", "symbol"]);
  });

  it("flight-trail paints a solid line in the feature color", () => {
    const paint = def("flight-trail").paint;
    expect(paint["line-color"]).toEqual(["get", "color"]);
    expect(paint["line-width"]).toBe(2);
    expect(paint["line-opacity"]).toBe(0.9);
  });

  it("flight-predicted paints a dashed teal line", () => {
    const paint = def("flight-predicted").paint;
    expect(paint["line-color"]).toBe("#80cbc4");
    expect(paint["line-dasharray"]).toEqual([2, 2]);
    expect(paint["line-width"]).toBe(2);
  });

  it("flight-dest labels the feature name with the shared text font", () => {
    const layer = def("flight-dest");
    expect(layer.layout["text-field"]).toEqual(["get", "name"]);
    expect(layer.layout["text-font"]).toEqual([...CRAFT_TEXT_FONT]);
    expect(layer.layout["text-offset"]).toEqual([0, 1]);
    expect(layer.paint["text-color"]).toBe("#e0e0e0");
  });
});

describe("track layers style validation", () => {
  const trackSources = Object.fromEntries(TRACK_SOURCES.map((id) => [id, emptyFcSource()]));

  it("track sources + layers validate on a glyphs-bearing style", () => {
    const style = {
      version: 8,
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: {
        basemap: { type: "raster", tiles: ["https://tiles.example/{z}/{x}/{y}.png"] },
        ...trackSources,
      },
      layers: [
        { id: "basemap", type: "raster", source: "basemap" },
        ...trackLayerDefs(),
      ],
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });

  it("track layers validate alongside the craft layers", () => {
    const style = {
      version: 8,
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: {
        basemap: { type: "raster", tiles: ["https://tiles.example/{z}/{x}/{y}.png"] },
        [CRAFT_SOURCE_ID]: emptyFcSource(),
        ...trackSources,
      },
      layers: [
        { id: "basemap", type: "raster", source: "basemap" },
        ...trackLayerDefs(),
        ...craftLayerDefs(buildIconFilter(new Set())),
      ],
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });
});

// The setters only touch getSource(id).setData; a stub captures the writes.
function mockMap() {
  const written: Record<string, any> = {};
  const map = {
    getSource: (id: string) => ({ setData: (d: any) => (written[id] = d) }),
  } as unknown as maplibregl.Map;
  return { map, written };
}

describe("setTrailData / clearTrailData", () => {
  it("writes a single LineString feature carrying the color property", () => {
    const { map, written } = mockMap();
    setTrailData(map, [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }], "#4fc3f7");
    const fc = written["flight-trail"];
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].properties).toEqual({ color: "#4fc3f7" });
    expect(fc.features[0].geometry.coordinates).toEqual([[2, 1], [4, 3]]);
  });

  it("passes unwrapped longitudes (|lon| > 180) through untouched", () => {
    const { map, written } = mockMap();
    setTrailData(map, [{ lat: 52, lon: 185 }, { lat: 55, lon: 190 }], "#fff");
    expect(written["flight-trail"].features[0].geometry.coordinates).toEqual([[185, 52], [190, 55]]);
  });

  it("unwraps a dateline-crossing recorded trail at the setter", () => {
    const { map, written } = mockMap();
    setTrailData(map, [{ lat: 34, lon: 170 }, { lat: 36, lon: -179 }], "#fff");
    expect(written["flight-trail"].features[0].geometry.coordinates).toEqual([[170, 34], [181, 36]]);
  });

  it("fewer than two points or clearing writes an empty collection", () => {
    const { map, written } = mockMap();
    setTrailData(map, [{ lat: 1, lon: 2 }], "#fff");
    expect(written["flight-trail"].features).toEqual([]);
    setTrailData(map, [], "#fff");
    expect(written["flight-trail"].features).toEqual([]);
    clearTrailData(map);
    expect(written["flight-trail"]).toEqual({ type: "FeatureCollection", features: [] });
  });
});

describe("unwrapLongitudes", () => {
  it("passes empty and single-point paths through", () => {
    expect(unwrapLongitudes([])).toEqual([]);
    expect(unwrapLongitudes([{ lat: 1, lon: 2 }])).toEqual([{ lat: 1, lon: 2 }]);
  });
  it("eastbound trans-Pacific crossing runs monotonic past +180", () => {
    const lon = unwrapLongitudes([
      { lat: 34, lon: 170 },
      { lat: 35, lon: 179 },
      { lat: 36, lon: -179 },
      { lat: 37, lon: -170 },
    ]).map((p) => p.lon);
    expect(lon).toEqual([170, 179, 181, 190]);
  });
  it("westbound crossing runs monotonic past −180", () => {
    const lon = unwrapLongitudes([
      { lat: 37, lon: -170 },
      { lat: 36, lon: -179 },
      { lat: 35, lon: 179 },
      { lat: 34, lon: 170 },
    ]).map((p) => p.lon);
    expect(lon).toEqual([-170, -179, -181, -190]);
  });
  it("dateline jitter stays continuous instead of zigzagging", () => {
    const lon = unwrapLongitudes([
      { lat: 0, lon: 179.5 },
      { lat: 0, lon: -179.5 },
      { lat: 0, lon: 179.25 },
      { lat: 0, lon: -179.25 },
    ]).map((p) => p.lon);
    expect(lon).toEqual([179.5, 180.5, 179.25, 180.75]);
  });
  it("is a no-op on domestic paths, lats included", () => {
    const pts = [
      { lat: 37.7, lon: -122.4 },
      { lat: 39.8, lon: -116.6 },
      { lat: 40.7, lon: -111.9 },
    ];
    expect(unwrapLongitudes(pts)).toEqual(pts);
  });
  it("keeps extra point fields (the lifted trail carries altFt through the unwrap)", () => {
    const out = unwrapLongitudes([
      { lat: 34, lon: 170, altFt: 1000 },
      { lat: 36, lon: -179, altFt: null },
      { lat: 37, lon: -170, altFt: 35000 },
    ]);
    expect(out).toEqual([
      { lat: 34, lon: 170, altFt: 1000 },
      { lat: 36, lon: 181, altFt: null },
      { lat: 37, lon: 190, altFt: 35000 },
    ]);
  });
});

describe("trimToCurrentFlight", () => {
  const pt = (id: string, onGround?: boolean | null) => ({ id, onGround });

  it("drops everything up to and including the LAST on-ground point", () => {
    const path = [pt("a", true), pt("b", false), pt("c", true), pt("d", false), pt("e", false)];
    expect(trimToCurrentFlight(path).map((p) => p.id)).toEqual(["d", "e"]);
  });

  it("onGround null/undefined/false are not gates — the whole path survives", () => {
    const path = [pt("a", null), pt("b", undefined), pt("c", false), pt("d")];
    expect(trimToCurrentFlight(path)).toEqual(path);
  });

  it("all-ground → empty", () => {
    const path = [pt("a", true), pt("b", true), pt("c", true)];
    expect(trimToCurrentFlight(path)).toEqual([]);
  });

  it("a trailing on-ground point empties the trail (just landed)", () => {
    const path = [pt("a", false), pt("b", false), pt("c", true)];
    expect(trimToCurrentFlight(path)).toEqual([]);
  });

  it("no on-ground point at all → unchanged", () => {
    const path = [pt("a", false), pt("b", null), pt("c", false)];
    expect(trimToCurrentFlight(path)).toEqual(path);
  });

  it("empty → empty", () => {
    expect(trimToCurrentFlight([])).toEqual([]);
  });
});

describe("setPredictedData / clearPredicted", () => {
  it("writes a LineString, unwrapped longitudes untouched; null or clearing empties it", () => {
    const { map, written } = mockMap();
    setPredictedData(map, [{ lat: 52, lon: 185 }, { lat: 55, lon: 190 }]);
    const fc = written["flight-predicted"];
    expect(fc.features[0].geometry.type).toBe("LineString");
    expect(fc.features[0].geometry.coordinates).toEqual([[185, 52], [190, 55]]);
    setPredictedData(map, null);
    expect(written["flight-predicted"].features).toEqual([]);
    clearPredicted(map);
    expect(written["flight-predicted"].features).toEqual([]);
  });
});

describe("setDestMarker / clearDestMarker", () => {
  it("writes a labeled point; null or clearing empties it", () => {
    const { map, written } = mockMap();
    setDestMarker(map, { name: "HND", lat: 35.55, lon: 139.78 });
    const fc = written["flight-dest"];
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].geometry).toEqual({ type: "Point", coordinates: [139.78, 35.55] });
    expect(fc.features[0].properties).toEqual({ name: "HND" });
    setDestMarker(map, null);
    expect(written["flight-dest"].features).toEqual([]);
    clearDestMarker(map);
    expect(written["flight-dest"].features).toEqual([]);
  });
});

describe("lastFlightSegment (trail stitching artifacts — 2026-12-03)", () => {
  const S = 1000;
  const pt = (id: string, t: number, lat: number, lon: number, onGround?: boolean | null) =>
    ({ id, t: t * S, lat, lon, onGround });

  it("keeps the tail segment when a time gap marks a previous flight (hop teleport)", () => {
    // Hop 1 lands 09:00; hop 2 starts 12:00 (the unobserved ground hours).
    const path = [
      pt("a", 8 * 3600, 33, -117), pt("b", 9 * 3600, 34, -118),
      pt("c", 12 * 3600, 36, -115), pt("d", 12 * 3600 + 90, 37, -114),
    ];
    expect(lastFlightSegment(path).map((p) => p.id)).toEqual(["c", "d"]);
  });

  it("a gap larger than the flight-gap horizon cuts even with no on-ground flag", () => {
    const path = [pt("a", 0, 33, -117), pt("b", 10 * 60, 33.1, -117.1), pt("c", 10 * 60 + 120, 33.2, -117.2)];
    // cut AT the 10-minute hole; everything after it is the current flight
    expect(lastFlightSegment(path).map((p) => p.id)).toEqual(["b", "c"]);
  });

  it("normal spacing (≤ poll cadence) keeps the whole path", () => {
    const path = [0, 90, 180, 270].map((t, i) => pt(`p${i}`, t, 33 + i * 0.05, -117));
    expect(lastFlightSegment(path)).toHaveLength(4);
  });

  it("drops trailing on-ground points (taxi/roll-out) after the last airborne fix", () => {
    const path = [
      pt("a", 0, 33, -117), pt("b", 90, 33.1, -117),
      pt("c", 180, 33.9, -118, true), pt("d", 270, 33.901, -118, true),
    ];
    expect(lastFlightSegment(path).map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("all on-ground → empty (no trail for a parked aircraft)", () => {
    const path = [pt("a", 0, 33, -117, true), pt("b", 90, 33, -117, true)];
    expect(lastFlightSegment(path)).toEqual([]);
  });

  it("onGround null/undefined mid-flight are NOT cuts (unobserved ground state)", () => {
    const path = [pt("a", 0, 33, -117), pt("b", 90, 33.1, -117, null), pt("c", 180, 33.2, -117, undefined)];
    expect(lastFlightSegment(path)).toHaveLength(3);
  });

  it("impossible distance jump inside the cadence cuts (glitch position)", () => {
    const path = [pt("a", 0, 33, -117), pt("b", 90, 45, -100), pt("c", 180, 45.1, -100)];
    expect(lastFlightSegment(path).map((p) => p.id)).toEqual(["b", "c"]);
  });

  it("empty input → empty; single point passes through", () => {
    expect(lastFlightSegment([])).toEqual([]);
    expect(lastFlightSegment([pt("a", 0, 33, -117)])).toHaveLength(1);
  });
});

// wave 22 — spike filter and destination sanity
// ---------------------------------------------------------------------------

const ll = (lon: number, lat: number) => ({ lon, lat });

describe("dropTrailSpikes", () => {
  it("drops an isolated fix that detours from both close neighbors", () => {
    // ~0.25° hop east ≈ 24 km; a fix ~1° north of the middle is a spike.
    const pts = [ll(-117, 33), ll(-116.75, 33), ll(-116.75, 34), ll(-116.5, 33), ll(-116.25, 33)];
    const out = dropTrailSpikes(pts);
    expect(out).toHaveLength(4);
    expect(out[2]).toEqual(ll(-116.5, 33));
  });

  it("keeps a real corner: the chord past a turn is not a detour", () => {
    // 0.25° hops (≈24 km): the turn's chord is 1.41× a hop, and the spike
    // rule only fires when the chord is under ¼ of the through-distance.
    const pts = [ll(-117, 33), ll(-116.75, 33), ll(-116.5, 33), ll(-116.5, 33.25), ll(-116.5, 33.5)];
    expect(dropTrailSpikes(pts)).toHaveLength(5);
  });

  it("endpoints and short paths pass through", () => {
    const spiky = [ll(-117, 33), ll(-110, 40)];
    expect(dropTrailSpikes(spiky)).toEqual(spiky);
    expect(dropTrailSpikes([])).toEqual([]);
  });

  it("sub-threshold jitter is never dropped", () => {
    const pts = [ll(0, 0), ll(0.001, 0.001), ll(0.002, 0)];
    expect(dropTrailSpikes(pts)).toHaveLength(3);
  });
});

describe("destMatchesFlight", () => {
  const here = ll(-117, 33); // San Diego
  const lax = ll(-118.4, 33.95); // ~175 km NW
  it("no evidence keeps the route (honest default)", () => {
    expect(destMatchesFlight(here, ll(0, 0), null)).toBe(true);
    expect(destMatchesFlight(here, ll(0, 0), NaN)).toBe(true);
  });
  it("near the airport any heading keeps it (on approach, holding)", () => {
    expect(destMatchesFlight(ll(-118.41, 33.94), ll(-118.4, 33.95), 90)).toBe(true);
  });
  it("inside the cone keeps it; flying away rejects it", () => {
    const toward = initialBearingDeg(here, lax);
    expect(destMatchesFlight(here, lax, toward)).toBe(true);
    expect(destMatchesFlight(here, lax, (toward + 180) % 360)).toBe(false);
    expect(destMatchesFlight(here, lax, toward + 95)).toBe(true); // dogleg room
    expect(destMatchesFlight(here, lax, toward + 130)).toBe(false);
  });
  it("bearing wrap does not fake a mismatch", () => {
    const a = ll(-179, 0);
    const b = ll(179, 0); // ~222 km WEST across the dateline, past the keep-near radius
    expect(destMatchesFlight(a, b, 270)).toBe(true);
    expect(destMatchesFlight(a, b, 90)).toBe(false);
  });
});

describe("trailBearingDeg", () => {
  it("null when nothing is separated enough to steer", () => {
    expect(trailBearingDeg([])).toBeNull();
    expect(trailBearingDeg([ll(0, 0), ll(0.001, 0)])).toBeNull();
  });
  it("uses the last well-separated pair", () => {
    const east = trailBearingDeg([ll(0, 0), ll(1, 0), ll(1.0001, 0)]);
    expect(east).toBeCloseTo(90, 0);
    const north = trailBearingDeg([ll(1, 0), ll(1.0001, 0), ll(1.0001, 0.1)]);
    expect(north).toBeCloseTo(0, 0);
  });
});
