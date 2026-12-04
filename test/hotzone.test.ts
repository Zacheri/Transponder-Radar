import { describe, it, expect } from "vitest";
import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import {
  HOTZONE_SOURCE,
  HOTZONE_WALLS_SOURCE,
  HOTZONE_LAYER,
  hotzoneDefs,
  hotzoneWallsDef,
  addHotzoneLayer,
  setHotzones,
} from "../src/map/hotzone.js";

// Pure-def + data-builder coverage like track-layers.test.ts; the actual
// rect on the live map is browser-verified (no WebGL in node).

const def = (id: string) =>
  [...hotzoneDefs(), hotzoneWallsDef()].find((l) => l.id === id) as any;

describe("hotzoneDefs", () => {
  it("defines fill then outline, both on the shared source", () => {
    const defs = hotzoneDefs();
    expect(defs.map((l) => l.id)).toEqual([HOTZONE_LAYER, "hotzone-outline"]);
    for (const l of defs) expect((l as { source?: unknown }).source).toBe(HOTZONE_SOURCE);
    expect(defs.map((l) => l.type)).toEqual(["fill", "line"]);
  });

  it("fill paints the feature color at 18% opacity; outline strokes 1px in it", () => {
    expect(def(HOTZONE_LAYER).paint["fill-color"]).toEqual(["get", "color"]);
    expect(def(HOTZONE_LAYER).paint["fill-opacity"]).toBe(0.18);
    expect(def("hotzone-outline").paint["line-color"]).toEqual(["get", "color"]);
    expect(def("hotzone-outline").paint["line-width"]).toBe(1);
  });

  it("walls: fill-extrusion on the dedicated walls source, 50 km + per-feature color", () => {
    const walls = hotzoneWallsDef();
    expect(walls.id).toBe("hotzone-walls");
    expect(walls.type).toBe("fill-extrusion");
    expect((walls as { source?: unknown }).source).toBe(HOTZONE_WALLS_SOURCE);
    expect(def("hotzone-walls").paint["fill-extrusion-height"]).toBe(50000);
    expect(def("hotzone-walls").paint["fill-extrusion-color"]).toEqual(["get", "color"]);
    // Subordinate to the section walls' 0.5 so auto zones read lighter.
    expect(def("hotzone-walls").paint["fill-extrusion-opacity"]).toBeLessThan(0.5);
    expect(def("hotzone-walls").paint["fill-extrusion-opacity"]).toBe(0.35);
  });

  it("validates on a glyphs-bearing style (validateStyleMin)", () => {
    const style = {
      version: 8,
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: {
        [HOTZONE_SOURCE]: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
        [HOTZONE_WALLS_SOURCE]: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
      },
      layers: [...hotzoneDefs(), hotzoneWallsDef()].map((l) => ({ minzoom: 0, maxzoom: 22, ...l })),
    };
    expect(validateStyleMin(style as never)).toEqual([]);
  });
});

function fakeMap(existingLayers: string[]) {
  const layers = new Set(existingLayers);
  const setDatas: Record<string, unknown[]> = {};
  const added: Array<{ id: string; before?: string }> = [];
  const sources = new Map<string, { setData: (d: unknown) => void }>();
  const map = {
    getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, _spec: unknown) => {
      setDatas[id] = [];
      sources.set(id, { setData: (d) => setDatas[id].push(d) });
    },
    addLayer: (layer: { id: string }, before?: string) => {
      layers.add(layer.id);
      added.push({ id: layer.id, before });
    },
  };
  return { map: map as never, layers, setDatas, added, sources };
}

describe("addHotzoneLayer", () => {
  it("adds both sources; fill/outline below craft-icons, walls appended at the style top", () => {
    const { map, added, sources } = fakeMap(["craft-icons", "craft-labels"]);
    addHotzoneLayer(map);
    expect(added).toEqual([
      { id: HOTZONE_LAYER, before: "craft-icons" },
      { id: "hotzone-outline", before: "craft-icons" },
      // Walls carry NO before-id (see region-layers.test.ts): they paint after
      // every craft/trail/label layer, so their extrusion depth can never
      // depth-bury them.
      { id: "hotzone-walls", before: undefined },
    ]);
    expect(sources.has(HOTZONE_SOURCE)).toBe(true);
    expect(sources.has(HOTZONE_WALLS_SOURCE)).toBe(true);
  });

  it("falls back to craft-labels, then to plain append", () => {
    const a = fakeMap(["craft-labels"]);
    addHotzoneLayer(a.map);
    expect(a.added.slice(0, 2).every((l) => l.before === "craft-labels")).toBe(true);
    const b = fakeMap([]);
    addHotzoneLayer(b.map);
    expect(b.added.every((l) => l.before === undefined)).toBe(true);
  });

  it("is idempotent", () => {
    const { map, added, sources } = fakeMap(["craft-icons"]);
    addHotzoneLayer(map);
    addHotzoneLayer(map);
    expect(added).toHaveLength(3);
    expect(sources.size).toBe(2);
  });
});

describe("setHotzones", () => {
  const zone = { center: { lon: -74, lat: 40 }, halfW: 2.5, halfH: 2, count: 7 };
  const zone2 = { center: { lon: 10, lat: -40 }, halfW: 1, halfH: 1, count: 3 };

  it("one zone: a closed 5-point ring from center ± half, with color and count", () => {
    const { map, setDatas } = fakeMap(["craft-icons"]);
    addHotzoneLayer(map);
    setHotzones(map, [{ ...zone, color: "#ef5350" }]);
    const writes = setDatas[HOTZONE_SOURCE];
    expect(writes).toHaveLength(1);
    const fc = writes[0] as {
      type: string;
      features: { geometry: { type: string; coordinates: [number, number][] }; properties: Record<string, unknown> }[];
    };
    expect(fc.type).toBe("FeatureCollection");
    expect(fc.features).toHaveLength(1);
    const f = fc.features[0];
    expect(f.geometry.type).toBe("Polygon");
    expect(f.geometry.coordinates).toEqual([
      [
        [-76.5, 38],
        [-71.5, 38],
        [-71.5, 42],
        [-76.5, 42],
        [-76.5, 38],
      ],
    ]);
    expect(f.properties.color).toBe("#ef5350");
    expect(f.properties.count).toBe(7);
  });

  it("two zones: one feature each, per-feature color (dominant kind per rect)", () => {
    const { map, setDatas } = fakeMap(["craft-icons"]);
    addHotzoneLayer(map);
    setHotzones(map, [
      { ...zone, color: "#ef5350" },
      { ...zone2, color: "#4fc3f7" },
    ]);
    const fc = setDatas[HOTZONE_SOURCE][0] as {
      features: { geometry: { coordinates: [number, number][][] }; properties: Record<string, unknown> }[];
    };
    expect(fc.features).toHaveLength(2);
    expect(fc.features[1].geometry.coordinates[0][0]).toEqual([9, -41]);
    expect(fc.features[1].properties.color).toBe("#4fc3f7");
    expect(fc.features[1].properties.count).toBe(3);
  });

  it("emits wall rings on the dedicated walls source; the footprint source stays hole-free", () => {
    const { map, setDatas } = fakeMap(["craft-icons"]);
    addHotzoneLayer(map);
    setHotzones(map, [{ ...zone, color: "#ef5350" }]);
    const fc = setDatas[HOTZONE_WALLS_SOURCE][0] as any;
    expect(fc.features).toHaveLength(1);
    // 5°×4° box → outer footprint + reversed 0.08°-inset hole (wallRing's
    // own matrix in regions.test.ts pins the exact numbers).
    const [outer, hole] = fc.features[0].geometry.coordinates;
    expect(fc.features[0].geometry.coordinates).toHaveLength(2);
    expect(outer).toEqual([
      [-76.5, 38],
      [-71.5, 38],
      [-71.5, 42],
      [-76.5, 42],
      [-76.5, 38],
    ]);
    expect(hole).toHaveLength(5);
    expect(fc.features[0].properties).toEqual({ color: "#ef5350" });
    expect((setDatas[HOTZONE_SOURCE][0] as any).features[0].geometry.coordinates).toHaveLength(1);
  });

  it("two zones: one wall feature each, per-feature color", () => {
    const { map, setDatas } = fakeMap(["craft-icons"]);
    addHotzoneLayer(map);
    setHotzones(map, [
      { ...zone, color: "#ef5350" },
      { ...zone2, color: "#4fc3f7" },
    ]);
    const fc = setDatas[HOTZONE_WALLS_SOURCE][0] as any;
    expect(fc.features).toHaveLength(2);
    expect(fc.features[1].geometry.coordinates[0][0]).toEqual([9, -41]);
    expect(fc.features[1].properties.color).toBe("#4fc3f7");
  });

  it("empty list clears both sources to empty FeatureCollections", () => {
    const { map, setDatas } = fakeMap(["craft-icons"]);
    addHotzoneLayer(map);
    setHotzones(map, [{ ...zone, color: "#ef5350" }]);
    setHotzones(map, []);
    const fc = setDatas[HOTZONE_SOURCE].at(-1) as { features: unknown[] };
    expect(fc.features).toEqual([]);
    const walls = setDatas[HOTZONE_WALLS_SOURCE].at(-1) as { features: unknown[] };
    expect(walls.features).toEqual([]);
  });

  it("is safe before the source exists (no map.load race)", () => {
    const { map } = fakeMap([]);
    expect(() => setHotzones(map, [{ ...zone, color: "#fff" }])).not.toThrow();
  });
});
