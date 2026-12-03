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
} from "../src/map/trackLayers.js";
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
