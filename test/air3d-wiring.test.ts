import { describe, expect, it, vi } from "vitest";
import {
  AIR3D_AIR_HIDE_FILTER,
  composeAirHiddenFilter,
  createAir3dWiring,
  type Air3dWiringMap,
} from "../src/map/air3d-wiring.js";
import { AIR3D_LAYER_ID, type Air3dCraft, type Air3dLayer, type ProjectedCraft } from "../src/map/air3d.js";
import type { CraftFeature, FeatureCollection } from "../src/data/features.js";

// Wave 15 T2 pins for the air-3d glue. Node env: no WebGL, no real Map —
// the map surface is the fakeMap idiom (region-layers.test.ts), the layer
// module boundary is injected as a fake Air3dLayer, and the real
// hitTestAir3d is exercised through a projected cache.

// The kind filter buildIconFilter produces (shape-insensitive stand-in; the
// wiring must capture/restore it BY REFERENCE, never rebuild it).
const KIND_FILTER = ["all", ["in", ["get", "kind"], ["literal", ["commercial", "cargo"]]]];

function fakeWiringMap(opts: { withCraftIcons?: boolean; filter?: unknown } = {}) {
  const layers = new Set<string>();
  if (opts.withCraftIcons !== false) layers.add("craft-icons");
  const currentFilter: { value: unknown } = { value: opts.filter === undefined ? KIND_FILTER : opts.filter };
  const added: Array<{ id: string; before?: string }> = [];
  const addLayer = vi.fn((layer: { id: string }, before?: string) => {
    layers.add(layer.id);
    added.push({ id: layer.id, before });
  });
  const removeLayer = vi.fn((id: string) => layers.delete(id));
  const setFilter = vi.fn((id: string, f: unknown) => {
    if (id === "craft-icons") currentFilter.value = f;
  });
  const map: Air3dWiringMap = {
    getLayer: (id) => (layers.has(id) ? { id } : undefined),
    addLayer,
    removeLayer,
    getFilter: (id) => (id === "craft-icons" ? currentFilter.value : undefined),
    setFilter,
  };
  return { map, layers, currentFilter, added, addLayer, removeLayer, setFilter };
}

function fakeLayer(projected: ReadonlyMap<string, ProjectedCraft> = new Map()) {
  const fed: Air3dCraft[][] = [];
  const layer = {
    id: AIR3D_LAYER_ID,
    onAdd: () => {},
    onRemove: () => {},
    render: () => {},
    setCraft: vi.fn((list: readonly Air3dCraft[]) => fed.push([...list])),
    getProjected: () => projected,
    dispose: vi.fn(),
  };
  return {
    layer: layer as unknown as Air3dLayer & { setCraft: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> },
    fed,
    // Wiring hands createLayer the self-disable handler it wants the engine
    // to fire when a render throws; tests invoke it to play that death.
    selfDisable: null as (() => void) | null,
  };
}

function setup(opts: { globe?: boolean; map?: ReturnType<typeof fakeWiringMap>; projected?: ReadonlyMap<string, ProjectedCraft> } = {}) {
  const m = opts.map ?? fakeWiringMap();
  const made: ReturnType<typeof fakeLayer>[] = [];
  const isGlobe = vi.fn(() => opts.globe ?? true);
  const colorFor = vi.fn((kind: string) => (kind === "military" ? "#ff1122" : "#4fc3f7"));
  const wiring = createAir3dWiring({
    map: m.map,
    isGlobe,
    colorFor,
    createLayer: (onSelfDisable) => {
      const f = fakeLayer(opts.projected);
      f.selfDisable = onSelfDisable;
      made.push(f);
      return f.layer;
    },
  });
  return { m, wiring, made, isGlobe, colorFor };
}

const airFeature = (
  id: string,
  lon: number,
  lat: number,
  altFt: number | null,
  extra: { icon?: string; kind?: string } = {},
): CraftFeature => ({
  type: "Feature",
  id,
  geometry: { type: "Point", coordinates: [lon, lat] },
  properties: {
    id,
    domain: "air",
    kind: extra.kind ?? "commercial",
    icon: extra.icon ?? "pw:B737@#4fc3f7",
    stale: false,
    label: id,
    sublabel: "",
    speed: null,
    altitude: altFt,
    heading: null,
  },
});

const seaFeature = (id: string): CraftFeature => ({
  ...airFeature(id, 0, 0, null),
  properties: { ...airFeature(id, 0, 0, null).properties, domain: "sea", kind: "cargo", icon: "cargo" },
});

const fc = (...features: CraftFeature[]): FeatureCollection => ({ type: "FeatureCollection", features });

describe("composeAirHiddenFilter", () => {
  it("air-hide predicate keys on domain, not an air property", () => {
    expect(AIR3D_AIR_HIDE_FILTER).toEqual(["!=", ["get", "domain"], "air"]);
  });

  it("composes on top of the captured base with all, and stands alone at null", () => {
    expect(composeAirHiddenFilter(KIND_FILTER)).toEqual(["all", KIND_FILTER, ["!=", ["get", "domain"], "air"]]);
    expect(composeAirHiddenFilter(null)).toEqual(["!=", ["get", "domain"], "air"]);
  });
});

describe("apply on/off", () => {
  it("enable inserts below craft-icons and hides the air subset", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    expect(wiring.active()).toBe(true);
    expect(m.added).toEqual([{ id: AIR3D_LAYER_ID, before: "craft-icons" }]);
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });

  it("apply(true) is idempotent: double-add guarded, one insert, no refilter", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    wiring.apply(true);
    expect(m.addLayer).toHaveBeenCalledTimes(1);
    expect(m.setFilter).toHaveBeenCalledTimes(1);
    expect(m.layers.has(AIR3D_LAYER_ID)).toBe(true);
  });

  it("disable removes the layer and restores the captured filter by reference", () => {
    const { m, wiring, made } = setup();
    wiring.apply(true);
    wiring.apply(false);
    expect(wiring.active()).toBe(false);
    expect(m.removeLayer).toHaveBeenCalledWith(AIR3D_LAYER_ID);
    expect(m.currentFilter.value).toBe(KIND_FILTER); // identity: captured, not rebuilt
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
    wiring.apply(false); // off-when-off: nothing further happens
    expect(m.removeLayer).toHaveBeenCalledTimes(1);
    expect(m.setFilter).toHaveBeenCalledTimes(2); // hide + restore, nothing more
  });

  it("re-enable builds a fresh instance (a disposed one is never re-added)", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.apply(false);
    wiring.apply(true);
    expect(made.length).toBe(2);
    expect(wiring.active()).toBe(true);
  });

  it("enable before the style exists defers; the post-build sync adds it", () => {
    const map = fakeWiringMap({ withCraftIcons: false });
    const { wiring, m } = setup({ map });
    wiring.apply(true);
    expect(m.addLayer).not.toHaveBeenCalled();
    expect(m.setFilter).not.toHaveBeenCalled();
    // Style build lands (addCraftLayers creates craft-icons): re-sync.
    map.layers.add("craft-icons");
    map.currentFilter.value = KIND_FILTER;
    wiring.sync();
    expect(m.addLayer).toHaveBeenCalledTimes(1);
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });

  it("a style rebuild that dropped the custom layer re-adds a fresh instance", () => {
    const map = fakeWiringMap();
    const { wiring, made } = setup({ map });
    wiring.apply(true);
    // Full setStyle: both layers gone, craft-icons re-created with the
    // plain kind filter — nothing asked the wiring first.
    map.layers.delete(AIR3D_LAYER_ID);
    map.currentFilter.value = KIND_FILTER;
    wiring.sync();
    expect(made.length).toBe(2);
    expect(map.layers.has(AIR3D_LAYER_ID)).toBe(true);
    expect(map.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("mercator posture (R3)", () => {
  it("while mercator, enable keeps the layer out and the filter untouched", () => {
    const { m, wiring } = setup({ globe: false });
    wiring.apply(true);
    expect(wiring.active()).toBe(false);
    expect(m.addLayer).not.toHaveBeenCalled();
    expect(m.setFilter).not.toHaveBeenCalled();
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });

  it("returning to globe re-applies without another apply() call", () => {
    let globe = false;
    const m = fakeWiringMap();
    const isGlobe = () => globe;
    const made: ReturnType<typeof fakeLayer>[] = [];
    const wiring = createAir3dWiring({
      map: m.map,
      isGlobe,
      colorFor: () => "#fff",
      createLayer: () => {
        const f = fakeLayer();
        made.push(f);
        return f.layer;
      },
    });
    wiring.apply(true); // mercator: stays off
    expect(made.length).toBe(0);
    globe = true;
    wiring.sync(); // the projectiontransition path
    expect(made.length).toBe(1);
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    globe = false;
    wiring.sync();
    expect(wiring.active()).toBe(false);
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });

  it("toggle off under mercator lands nothing (layer was never in)", () => {
    const { m, wiring } = setup({ globe: false });
    wiring.apply(true);
    wiring.apply(false);
    expect(m.removeLayer).not.toHaveBeenCalled();
    expect(m.setFilter).not.toHaveBeenCalled();
  });
});

describe("setIconFilter (single writer)", () => {
  it("while active, composes the new base; the flat path forwards raw", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    const next = ["all", ["in", ["get", "kind"], ["literal", ["cargo"]]]];
    wiring.setIconFilter(next);
    expect(m.currentFilter.value).toEqual(["all", next, ["!=", ["get", "domain"], "air"]]);
    // The air-hide stays composed across filter edits.
    wiring.apply(false);
    wiring.setIconFilter(KIND_FILTER);
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });

  it("before the style exists, records without touching the map", () => {
    const map = fakeWiringMap({ withCraftIcons: false });
    const { m, wiring } = setup({ map });
    wiring.setIconFilter(KIND_FILTER);
    expect(m.setFilter).not.toHaveBeenCalled();
    map.layers.add("craft-icons");
    map.currentFilter.value = KIND_FILTER;
    wiring.apply(true);
    // The recorded base — not the style's stale filter — gets composed.
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });
});

describe("data feed", () => {
  it("maps air-only features: motion-rewritten coords, feet pass-through, null alt kept, kind color", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.feed(
      fc(
        airFeature("a", 10.5, 20.25, 35000, { kind: "military" }),
        seaFeature("s"),
        airFeature("b", -1.5, 2.5, null), // null altitude stays null
      ),
    );
    expect(made[0].fed.length).toBe(1);
    expect(made[0].fed[0]).toEqual([
      { id: "a", lon: 10.5, lat: 20.25, altFt: 35000, icon: "pw:B737@#4fc3f7", color: "#ff1122" },
      { id: "b", lon: -1.5, lat: 2.5, altFt: null, icon: "pw:B737@#4fc3f7", color: "#4fc3f7" },
    ]);
    // altFt is raw feet — no metre conversion anywhere (R6).
    expect(made[0].fed[0][0].altFt).toBe(35000);
  });

  it("skips the mapping cost while the layer is absent", () => {
    const { wiring, made } = setup();
    wiring.feed(fc(airFeature("a", 0, 0, 1000)));
    expect(made.length).toBe(0);
    wiring.apply(true);
    wiring.apply(false);
    made.length = 0;
    wiring.feed(fc(airFeature("a", 0, 0, 1000)));
    expect(made.length).toBe(0); // off stays off — no layer to feed
  });
});

describe("hit-test routing", () => {
  const projected = new Map<string, ProjectedCraft>([
    ["a", { x: 100, y: 100, altFt: 35000 }],
    ["b", { x: 100, y: 108, altFt: null }],
  ]);

  it("active layer: hit returns the craft id (click path selects), miss returns null (fall through)", () => {
    const m = fakeWiringMap();
    const wiring = createAir3dWiring({
      map: m.map,
      isGlobe: () => true,
      colorFor: () => "#fff",
      createLayer: () => fakeLayer(projected).layer,
    });
    wiring.apply(true);
    expect(wiring.hitTest(101, 99)).toBe("a");
    expect(wiring.hitTest(100, 108)).toBe("b"); // exact on b
    expect(wiring.hitTest(500, 500)).toBeNull(); // miss → caller runs the flat path
  });

  it("inactive layer: hitTest answers null without consulting any layer", () => {
    const { wiring } = setup();
    expect(wiring.hitTest(101, 99)).toBeNull();
    wiring.apply(true);
    wiring.apply(false);
    expect(wiring.hitTest(101, 99)).toBeNull();
  });
});

describe("self-disable restore (R5)", () => {
  it("the handler wired into the engine tears down like a disable: inactive, filter restored, hit test inert", () => {
    const { m, wiring, made } = setup();
    wiring.apply(true);
    expect(typeof made[0].selfDisable).toBe("function");
    made[0].selfDisable!();
    expect(wiring.active()).toBe(false);
    expect(m.removeLayer).toHaveBeenCalledWith(AIR3D_LAYER_ID);
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
    expect(m.currentFilter.value).toBe(KIND_FILTER); // captured base restored by reference
    expect(wiring.hitTest(101, 99)).toBeNull(); // the dead projected cache is unreachable
  });

  it("notifies the host once; stays down across syncs until the user re-enables", () => {
    const onSelfDisabled = vi.fn();
    const m = fakeWiringMap();
    const made: ReturnType<typeof fakeLayer>[] = [];
    const wiring = createAir3dWiring({
      map: m.map,
      isGlobe: () => true,
      colorFor: () => "#fff",
      createLayer: (onSelfDisable) => {
        const f = fakeLayer();
        f.selfDisable = onSelfDisable;
        made.push(f);
        return f.layer;
      },
      onSelfDisabled,
    });
    wiring.apply(true);
    made[0].selfDisable!();
    expect(onSelfDisabled).toHaveBeenCalledTimes(1);
    wiring.sync(); // projection/style churn must not resurrect the dead layer
    expect(wiring.active()).toBe(false);
    expect(made.length).toBe(1);
    wiring.apply(true); // the user's one click: fresh instance, air hidden again
    expect(wiring.active()).toBe(true);
    expect(made.length).toBe(2);
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });
});
