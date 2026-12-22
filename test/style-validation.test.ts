import { describe, it, expect } from "vitest";
import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { cartoStyle, gibsStyle, cloudlessStyle, satelliteStyle } from "../src/map/basemap.js";
import { CRAFT_SOURCE_ID, craftLayerDefs } from "../src/map/layers.js";
import { TRACK_SOURCES, trackLayerDefs } from "../src/map/trackLayers.js";
import { HOTZONE_SOURCE, HOTZONE_WALLS_SOURCE, hotzoneDefs, hotzoneWallsDef } from "../src/map/hotzone.js";
import { AIS_TILE_SOURCE, aisTileDefs } from "../src/map/aisTiles.js";
import { buildIconFilter } from "../src/data/filter.js";
import { AIR_KINDS, SEA_KINDS } from "../shared/craft.js";

// validateStyleMin is the same validator MapLibre's Map#addLayer runs in the
// browser. These tests catch invalid expressions/filters/properties that
// plain structural tests miss (e.g. the legacy "not" keyword, or text layers
// on a style without a glyphs source).

const withBounds = (layers: any[]) =>
  layers.map((l) => ({ minzoom: 0, maxzoom: 22, ...l }));

const craftSource = { type: "geojson", data: { type: "FeatureCollection", features: [] } };
const trackSources = Object.fromEntries(
  [...TRACK_SOURCES, HOTZONE_SOURCE, HOTZONE_WALLS_SOURCE, AIS_TILE_SOURCE].map((id) => [id, craftSource]),
);

const ALL_KINDS = new Set([...AIR_KINDS, ...SEA_KINDS]);

describe("full style validation (Carto raster basemap)", () => {
  it("basemap + craft and track sources + layers validate with zero errors", () => {
    const carto = cartoStyle() as any;
    const style = {
      ...carto,
      sources: { ...carto.sources, [CRAFT_SOURCE_ID]: craftSource, ...trackSources },
      layers: withBounds([
        ...(carto.layers ?? []),
        ...trackLayerDefs(),
        ...hotzoneDefs(),
        hotzoneWallsDef(),
        ...aisTileDefs(),
        ...craftLayerDefs(buildIconFilter(ALL_KINDS)),
      ]),
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });
});

describe("full style validation (vector basemap with glyphs, OpenFreeMap-shaped)", () => {
  it("craft layers validate on a glyphs-bearing vector style", () => {
    const style = {
      version: 8,
      // Shape of the real OpenFreeMap style (URL asserted in basemap.test.ts).
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: {
        basemap: { type: "raster", tiles: ["https://tiles.example/{z}/{x}/{y}.png"] },
        [CRAFT_SOURCE_ID]: craftSource,
        ...trackSources,
      },
      layers: withBounds([
        { id: "basemap", type: "raster", source: "basemap" },
        ...trackLayerDefs(),
        ...hotzoneDefs(),
        hotzoneWallsDef(),
        ...aisTileDefs(),
        ...craftLayerDefs(buildIconFilter(ALL_KINDS)),
      ]),
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });
});

describe("full style validation (filter variants)", () => {
  it("empty visible-set filter validates", () => {
    const carto = cartoStyle() as any;
    const style = {
      ...carto,
      sources: { ...carto.sources, [CRAFT_SOURCE_ID]: craftSource },
      layers: withBounds(craftLayerDefs(buildIconFilter(new Set()))),
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });

  it("world-mode icon-size validates (plateau + doubling stops on an exponential interpolate)", () => {
    const carto = cartoStyle() as any;
    const style = {
      ...carto,
      sources: { ...carto.sources, [CRAFT_SOURCE_ID]: craftSource },
      layers: withBounds(craftLayerDefs(buildIconFilter(ALL_KINDS), 500, "world")),
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });

  it("the per-stop sea x2 icon-size validates at any scale; a domain-WRAPPED zoom pair does not", () => {
    const carto = cartoStyle() as any;
    const icons = craftLayerDefs(buildIconFilter(ALL_KINDS), 150)[0] as any;
    const styleWith = (iconSize: unknown) => ({
      ...carto,
      sources: { ...carto.sources, [CRAFT_SOURCE_ID]: craftSource },
      layers: withBounds([{ ...icons, layout: { ...icons.layout, "icon-size": iconSize } }]),
    });
    expect(validateStyleMin(styleWith(icons.layout["icon-size"]) as any)).toEqual([]);
    // maplibre allows exactly one zoom-based interpolate per expression —
    // pinning the rule iconSizeExpr's per-stop `case` branching exists for.
    const curve = ["interpolate", ["linear"], ["zoom"], 0, 0.5, 9, 1.1];
    const wrapped = ["case", ["==", ["get", "domain"], "sea"], curve, ["*", 1.5, curve]];
    expect(validateStyleMin(styleWith(wrapped) as any).some((e) => /zoom/.test(e.message))).toBe(true);
  });
});

describe("full style validation (globe projection)", () => {
  // The boot path carries projection on the inline style (map.ts) and
  // setProjection writes the same shape; style-spec 24 must accept it
  // with our full layer stack aboard (v5 renders raster/symbol/line/fill
  // on the sphere).
  it("basemap + full layer stack validates with projection globe", () => {
    const carto = cartoStyle() as any;
    const style = {
      ...carto,
      projection: { type: "globe" },
      sources: { ...carto.sources, [CRAFT_SOURCE_ID]: craftSource, ...trackSources },
      layers: withBounds([
        ...(carto.layers ?? []),
        ...trackLayerDefs(),
        ...hotzoneDefs(),
        hotzoneWallsDef(),
        ...aisTileDefs(),
        ...craftLayerDefs(buildIconFilter(ALL_KINDS)),
      ]),
    };
    expect(validateStyleMin(style as any)).toEqual([]);
  });
});

// Wave 14 §E: the satellite basemap styles ride the same inline-style boot
// path as Carto, so they must validate with the same full overlay stack —
// including the relative (local /tiles route) dated tile URLs.
describe("full style validation (satellite basemaps)", () => {
  const withSatellite = (basemap: any) => ({
    ...basemap,
    sources: { ...basemap.sources, [CRAFT_SOURCE_ID]: craftSource, ...trackSources },
    layers: withBounds([
      ...(basemap.layers ?? []),
      ...trackLayerDefs(),
      ...hotzoneDefs(),
      hotzoneWallsDef(),
      ...aisTileDefs(),
      ...craftLayerDefs(buildIconFilter(ALL_KINDS)),
    ]),
  });

  it("gibs (dated local tiles, maxzoom 9) + full layer stack validates", () => {
    expect(validateStyleMin(withSatellite(gibsStyle("2026-11-30") as any) as any)).toEqual([]);
  });

  it("cloudless (undated local tiles, maxzoom 14) + full layer stack validates", () => {
    expect(validateStyleMin(withSatellite(cloudlessStyle() as any) as any)).toEqual([]);
  });

  it("the blend stack (transparent label overlay at raster-opacity) validates", () => {
    const stacked = satelliteStyle("gibs", { date: "2026-11-30", blend: 60 }) as any;
    expect(validateStyleMin(withSatellite(stacked) as any)).toEqual([]);
  });

  it("a capped stack (lodCap 2: cut satellite maxzoom + capped label overlay) validates", () => {
    const capped = satelliteStyle("gibs", { date: "2026-11-30", blend: 60, lodCap: 2 }) as any;
    expect(validateStyleMin(withSatellite(capped) as any)).toEqual([]);
  });
});
