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

// addCraftLayers creates all three craft layers together, all filtered by
// the same kind filter (layers.ts) — the fake mirrors that coupling.
const CRAFT_LAYER_IDS = ["craft-icons", "craft-labels", "craft-sublabels"];

function fakeWiringMap(opts: { withCraftIcons?: boolean; withTrailLayer?: boolean; filter?: unknown } = {}) {
  const layers = new Set<string>();
  const boxes = new Map<string, { value: unknown }>();
  if (opts.withCraftIcons !== false) for (const id of CRAFT_LAYER_IDS) layers.add(id);
  for (const id of CRAFT_LAYER_IDS) boxes.set(id, { value: opts.filter === undefined ? KIND_FILTER : opts.filter });
  const currentFilter = boxes.get("craft-icons")!;
  const labelFilter = boxes.get("craft-labels")!;
  const sublabelFilter = boxes.get("craft-sublabels")!;
  const withTrail = opts.withTrailLayer !== false;
  if (withTrail) layers.add("flight-trail");
  const trailVisibility: { value: unknown } = { value: "visible" };
  const added: Array<{ id: string; before?: string }> = [];
  const addLayer = vi.fn((layer: { id: string }, before?: string) => {
    layers.add(layer.id);
    added.push({ id: layer.id, before });
  });
  const removeLayer = vi.fn((id: string) => layers.delete(id));
  const setFilter = vi.fn((id: string, f: unknown) => {
    const box = boxes.get(id);
    if (box && layers.has(id)) box.value = f;
  });
  const setLayoutProperty = vi.fn((id: string, prop: string, value: unknown) => {
    if (id === "flight-trail" && prop === "visibility" && layers.has(id)) trailVisibility.value = value;
  });
  const map: Air3dWiringMap = {
    getLayer: (id) => (layers.has(id) ? { id } : undefined),
    addLayer,
    removeLayer,
    getFilter: (id) => (layers.has(id) ? boxes.get(id)?.value : undefined),
    setFilter,
    setLayoutProperty,
  };
  return {
    map,
    layers,
    currentFilter,
    labelFilter,
    sublabelFilter,
    trailVisibility,
    added,
    addLayer,
    removeLayer,
    setFilter,
    setLayoutProperty,
  };
}

function fakeLayer(projected: ReadonlyMap<string, ProjectedCraft> = new Map()) {
  const fed: Air3dCraft[][] = [];
  const trails: unknown[][] = [];
  // Records the pick-seam call order: a fresh pick must sync before reading.
  const pickOrder: string[] = [];
  // Wave 25 state a test can read back: last-applied placement/meshes/scale.
  const state = {
    placement: "altitude" as string,
    meshes: false,
    iconScale: 100,
    iconSizeMode: "screen" as "screen" | "world",
  };
  const layer = {
    id: AIR3D_LAYER_ID,
    onAdd: () => {},
    onRemove: () => {},
    render: () => {},
    setCraft: vi.fn((list: readonly Air3dCraft[]) => fed.push([...list])),
    setTrail: vi.fn((points: readonly unknown[]) => trails.push([...points])),
    getProjected: () => {
      pickOrder.push("read");
      return projected;
    },
    notePointer: vi.fn(() => pickOrder.push("note")),
    syncProjected: vi.fn(() => pickOrder.push("sync")),
    setPlacement: vi.fn((p: string) => (state.placement = p)),
    setMeshes: vi.fn((on: boolean) => (state.meshes = on)),
    setIconScale: vi.fn((pct: number) => (state.iconScale = pct)),
    setIconSizeMode: vi.fn((mode: "screen" | "world") => (state.iconSizeMode = mode)),
    getPickRadiusPx: vi.fn(() => 24 * (state.iconScale / 100)),
    meshStats: vi.fn(() => ({ types: 0, instances: 0, rasterCraft: 0 })),
    dispose: vi.fn(),
  };
  return {
    layer: layer as unknown as Air3dLayer & {
      setCraft: ReturnType<typeof vi.fn>;
      setTrail: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
    },
    state,
    fed,
    trails,
    pickOrder,
    // Wiring hands createLayer the self-disable handler it wants the engine
    // to fire when a render throws; tests invoke it to play that death.
    selfDisable: null as (() => void) | null,
  };
}

function setup(opts: {
  globe?: boolean;
  map?: ReturnType<typeof fakeWiringMap>;
  projected?: ReadonlyMap<string, ProjectedCraft>;
  rewound?: boolean;
  hasReplayFrame?: boolean;
  meshEnabledInitial?: boolean;
  iconScaleInitial?: number;
  labelsOnly?: boolean;
  sizeMode?: "screen" | "world";
} = {}) {
  const m = opts.map ?? fakeWiringMap();
  const made: ReturnType<typeof fakeLayer>[] = [];
  let globe = opts.globe ?? true;
  const isGlobe = vi.fn(() => globe);
  const colorFor = vi.fn((kind: string) => (kind === "military" ? "#ff1122" : "#4fc3f7"));
  const isRewound = vi.fn(() => opts.rewound ?? false);
  const hasReplayFrame = vi.fn(() => opts.hasReplayFrame ?? false);
  const seedLive = vi.fn();
  const seedReplay = vi.fn();
  const seedTrail = vi.fn();
  const onSelfDisabled = vi.fn();
  const wiring = createAir3dWiring({
    map: m.map,
    isGlobe,
    colorFor,
    meshEnabledInitial: () => opts.meshEnabledInitial ?? false,
    labelsOnlyInitial: () => opts.labelsOnly ?? false,
    iconSizeModeInitial: () => opts.sizeMode ?? "screen",
    ...(opts.iconScaleInitial === undefined ? {} : { iconScaleInitial: () => opts.iconScaleInitial! }),
    isRewound,
    hasReplayFrame,
    seedLive,
    seedReplay,
    seedTrail,
    onSelfDisabled,
    createLayer: (onSelfDisable) => {
      const f = fakeLayer(opts.projected);
      f.selfDisable = onSelfDisable;
      made.push(f);
      return f.layer;
    },
  });
  return {
    m,
    wiring,
    made,
    isGlobe,
    colorFor,
    onSelfDisabled,
    seedLive,
    seedReplay,
    seedTrail,
    setGlobe: (v: boolean) => {
      globe = v;
    },
  };
}

const airFeature = (
  id: string,
  lon: number,
  lat: number,
  altFt: number | null,
  extra: { icon?: string; kind?: string; heading?: number | null; speed?: number | null; verticalRate?: number | null } = {},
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
    speed: extra.speed ?? null,
    altitude: altFt,
    heading: extra.heading ?? null,
    verticalRate: extra.verticalRate ?? null,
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
    expect(m.setFilter).toHaveBeenCalledTimes(3); // one per craft layer, once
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
    expect(m.setFilter).toHaveBeenCalledTimes(6); // hide + restore × 3 layers, nothing more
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
    // Full setStyle: both layers gone, the three craft layers re-created by
    // addCraftLayers with the plain kind filter — nothing asked the wiring first.
    map.layers.delete(AIR3D_LAYER_ID);
    map.currentFilter.value = KIND_FILTER;
    map.labelFilter.value = KIND_FILTER;
    map.sublabelFilter.value = KIND_FILTER;
    wiring.sync();
    expect(made.length).toBe(2);
    expect(map.layers.has(AIR3D_LAYER_ID)).toBe(true);
    expect(map.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    expect(map.labelFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    expect(map.sublabelFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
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
      isRewound: () => false,
      hasReplayFrame: () => false,
      seedLive: () => {},
      seedReplay: () => {},
      seedTrail: () => {},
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

describe("setKindFilter (single writer for all three craft layers)", () => {
  it("while active, composes the new base; the flat path forwards raw", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    const next = ["all", ["in", ["get", "kind"], ["literal", ["cargo"]]]];
    wiring.setKindFilter(next);
    expect(m.currentFilter.value).toEqual(["all", next, ["!=", ["get", "domain"], "air"]]);
    // The air-hide stays composed across filter edits.
    wiring.apply(false);
    wiring.setKindFilter(KIND_FILTER);
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });

  it("before the style exists, records without touching the map", () => {
    const map = fakeWiringMap({ withCraftIcons: false });
    const { m, wiring } = setup({ map });
    wiring.setKindFilter(KIND_FILTER);
    expect(m.setFilter).not.toHaveBeenCalled();
    map.layers.add("craft-icons");
    map.currentFilter.value = KIND_FILTER;
    wiring.apply(true);
    // The recorded base — not the style's stale filter — gets composed.
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });
});

describe("label layers hide the air subset with the icons (final review M-2)", () => {
  it("enable composes the air-hide filter on all three craft layers", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    expect(m.labelFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    expect(m.sublabelFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });

  it("disable restores each label base filter by reference", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    wiring.apply(false);
    expect(m.labelFilter.value).toBe(KIND_FILTER);
    expect(m.sublabelFilter.value).toBe(KIND_FILTER);
  });

  it("a kind-filter edit during 3D re-composes all three and never reveals", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    const next = ["all", ["in", ["get", "kind"], ["literal", ["general"]]]];
    wiring.setKindFilter(next);
    const composed = ["all", next, ["!=", ["get", "domain"], "air"]];
    expect(m.currentFilter.value).toEqual(composed);
    expect(m.labelFilter.value).toEqual(composed);
    expect(m.sublabelFilter.value).toEqual(composed);
  });

  it("while 3D is off, edits forward the raw filter to all three (drawer path)", () => {
    const { m, wiring } = setup();
    const next = ["all", ["in", ["get", "kind"], ["literal", ["cargo"]]]];
    wiring.setKindFilter(next);
    expect(m.currentFilter.value).toBe(next);
    expect(m.labelFilter.value).toBe(next);
    expect(m.sublabelFilter.value).toBe(next);
  });

  it("layers absent from the style are skipped, not written", () => {
    const map = fakeWiringMap();
    map.layers.delete("craft-labels");
    map.layers.delete("craft-sublabels");
    const { m, wiring } = setup({ map });
    wiring.apply(true);
    const ids = m.setFilter.mock.calls.map((c) => c[0]);
    expect(ids).not.toContain("craft-labels");
    expect(ids).not.toContain("craft-sublabels");
    wiring.apply(false);
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });
});

describe("data feed", () => {
  it("maps air-only features: motion-rewritten coords, feet pass-through, null alt kept, kind color", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.feed(
      fc(
        airFeature("a", 10.5, 20.25, 35000, { kind: "military", heading: 93, speed: 461, verticalRate: 1500 }),
        seaFeature("s"),
        airFeature("b", -1.5, 2.5, null), // null altitude stays null
      ),
    );
    expect(made[0].fed.length).toBe(1);
    expect(made[0].fed[0]).toEqual([
      // attitude sources pass straight through (orientation wave): null
      // heading/speed/vrate fields are OMITTED, so legacy-shape craft stay legacy-shape.
      { id: "a", lon: 10.5, lat: 20.25, altFt: 35000, icon: "pw:B737@#4fc3f7", color: "#ff1122", headingK: 93, speedKt: 461, vRateFpm: 1500 },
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

// Fix wave 2026-12-04: while 3D is live the layer IS the aircraft display,
// so the kind filter must gate the lifted feed too — a filter edit that only
// rewrote the (air-hidden) flat filters left every aircraft on screen.
describe("kind filter gates the lifted feed (2026-12-04 filter regression)", () => {
  it("setKindFilter's kinds drop hidden-kind craft from the lifted feed", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.setKindFilter(KIND_FILTER, new Set(["commercial"]));
    wiring.feed(
      fc(
        airFeature("a", 0, 0, 1000, { kind: "commercial" }),
        airFeature("b", 1, 1, 1000, { kind: "general" }),
        seaFeature("s"),
      ),
    );
    expect(made[0].fed.at(-1)!.map((c: { id: string }) => c.id)).toEqual(["a"]);
  });

  it("no kinds recorded → everything lifts (boot before any filter edit)", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.feed(fc(airFeature("a", 0, 0, 1000, { kind: "commercial" }), airFeature("c", 2, 2, 900, { kind: "military" })));
    expect(made[0].fed.at(-1)!.map((c: { id: string }) => c.id)).toEqual(["a", "c"]);
  });

  it("re-including a kind restores it; later feeds honor the latest set", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.setKindFilter(KIND_FILTER, new Set(["general"]));
    wiring.feed(fc(airFeature("a", 0, 0, 1000, { kind: "commercial" }), airFeature("b", 1, 1, 1000, { kind: "general" })));
    expect(made[0].fed.at(-1)!.map((c: { id: string }) => c.id)).toEqual(["b"]);
    const next = ["all", ["in", ["get", "kind"], ["literal", ["commercial", "general"]]]];
    wiring.setKindFilter(next, new Set(["commercial", "general"]));
    wiring.feed(fc(airFeature("a", 0, 0, 1000, { kind: "commercial" }), airFeature("b", 1, 1, 1000, { kind: "general" })));
    expect(made[0].fed.at(-1)!.map((c: { id: string }) => c.id)).toEqual(["a", "b"]);
  });

  it("an empty kind set lifts nothing", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.setKindFilter([], new Set());
    wiring.feed(fc(airFeature("a", 0, 0, 1000)));
    expect(made[0].fed.at(-1)).toEqual([]);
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
      isRewound: () => false,
      hasReplayFrame: () => false,
      seedLive: () => {},
      seedReplay: () => {},
      seedTrail: () => {},
      createLayer: () => fakeLayer(projected).layer,
    });
    wiring.apply(true);
    expect(wiring.hitTest(101, 99)).toBe("a");
    expect(wiring.hitTest(100, 108)).toBe("b"); // exact on b
    expect(wiring.hitTest(500, 500)).toBeNull(); // miss → caller runs the flat path
  });

  it("a pick marks pointer activity and syncs the mirror BEFORE reading it", () => {
    const m = fakeWiringMap();
    let f: ReturnType<typeof fakeLayer> | null = null;
    const wiring = createAir3dWiring({
      map: m.map,
      isGlobe: () => true,
      colorFor: () => "#fff",
      isRewound: () => false,
      hasReplayFrame: () => false,
      seedLive: () => {},
      seedReplay: () => {},
      seedTrail: () => {},
      createLayer: () => ((f = fakeLayer(projected)), f.layer),
    });
    wiring.apply(true);
    wiring.hitTest(101, 99);
    expect(f!.pickOrder).toEqual(["note", "sync", "read"]); // never reads a stale mirror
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
    expect(m.labelFilter.value).toBe(KIND_FILTER); // …on all three craft layers
    expect(m.sublabelFilter.value).toBe(KIND_FILTER);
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
      isRewound: () => false,
      hasReplayFrame: () => false,
      seedLive: () => {},
      seedReplay: () => {},
      seedTrail: () => {},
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

describe("seeding a freshly created layer (final review I-1)", () => {
  it("live enable seeds a live refresh, never the replay seed", () => {
    const { wiring, seedLive, seedReplay } = setup();
    wiring.apply(true);
    expect(seedLive).toHaveBeenCalledTimes(1);
    expect(seedReplay).not.toHaveBeenCalled();
  });

  it("enable while rewound seeds from the replay frame — the live store stays out", () => {
    const { wiring, seedLive, seedReplay } = setup({ rewound: true, hasReplayFrame: true });
    wiring.apply(true);
    expect(seedReplay).toHaveBeenCalledTimes(1);
    expect(seedLive).not.toHaveBeenCalled();
  });

  it("rewind with no replay frame yet seeds nothing (silence until the next frame)", () => {
    const { wiring, seedLive, seedReplay } = setup({ rewound: true, hasReplayFrame: false });
    wiring.apply(true);
    expect(seedLive).not.toHaveBeenCalled();
    expect(seedReplay).not.toHaveBeenCalled();
  });

  it("a projection-change re-add re-seeds the fresh layer", () => {
    const { wiring, setGlobe, seedLive } = setup({ globe: false });
    wiring.apply(true);
    expect(seedLive).not.toHaveBeenCalled(); // flat: layer never created
    setGlobe(true);
    wiring.sync();
    expect(seedLive).toHaveBeenCalledTimes(1);
  });

  it("disable then re-enable seeds again (seeding is a create-event)", () => {
    const { wiring, seedLive } = setup();
    wiring.apply(true);
    wiring.apply(false);
    wiring.apply(true);
    expect(seedLive).toHaveBeenCalledTimes(2);
  });
});

describe("lifted trail feed", () => {
  const trailPts = [
    { lon: 0, lat: 0, altFt: 1000 },
    { lon: 1, lat: 1, altFt: null },
  ];

  it("feedTrail passes points straight to the live layer", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.feedTrail(trailPts);
    expect(made[0].trails.length).toBe(1);
    expect(made[0].trails[0]).toEqual(trailPts);
  });

  it("clearTrail feeds an empty list (the engine clears the pass)", () => {
    const { wiring, made } = setup();
    wiring.apply(true);
    wiring.feedTrail(trailPts);
    wiring.clearTrail();
    expect(made[0].trails.length).toBe(2);
    expect(made[0].trails[1]).toEqual([]);
  });

  it("no layer → feedTrail/clearTrail are zero-cost no-ops (3D off)", () => {
    const { wiring, made } = setup();
    wiring.feedTrail(trailPts);
    wiring.clearTrail();
    expect(made.length).toBe(0); // no layer created, nothing thrown
    wiring.apply(true);
    wiring.apply(false);
    made.length = 0;
    wiring.feedTrail(trailPts); // disabled again: still a no-op
    expect(made.length).toBe(0);
  });
});

describe("native trail visibility handshake", () => {
  it("enable hides flight-trail; disable restores it", () => {
    const { m, wiring } = setup();
    wiring.apply(true);
    expect(m.setLayoutProperty).toHaveBeenCalledWith("flight-trail", "visibility", "none");
    expect(m.trailVisibility.value).toBe("none");
    wiring.apply(false);
    expect(m.trailVisibility.value).toBe("visible");
  });

  it("no flight-trail layer in the style → no visibility writes", () => {
    const map = fakeWiringMap({ withTrailLayer: false });
    const { m, wiring } = setup({ map });
    wiring.apply(true);
    expect(m.setLayoutProperty).not.toHaveBeenCalled();
    wiring.apply(false);
    expect(m.setLayoutProperty).not.toHaveBeenCalled();
  });

  it("a style rebuild re-hides the freshly re-added trail (create-event handshake)", () => {
    const map = fakeWiringMap();
    const { wiring, m } = setup({ map });
    wiring.apply(true);
    expect(m.trailVisibility.value).toBe("none");
    // Full setStyle: the custom layer is gone; addTrackLayers re-created
    // flight-trail at its default visibility without asking the wiring.
    map.layers.delete(AIR3D_LAYER_ID);
    m.trailVisibility.value = "visible";
    wiring.sync();
    expect(m.trailVisibility.value).toBe("none");
  });

  it("seedTrail fires on every layer creation (the fresh layer re-seeds its trail)", () => {
    const { wiring, seedTrail } = setup();
    wiring.apply(true);
    expect(seedTrail).toHaveBeenCalledTimes(1);
    wiring.apply(false);
    expect(seedTrail).toHaveBeenCalledTimes(1); // teardown never re-seeds
    wiring.apply(true);
    expect(seedTrail).toHaveBeenCalledTimes(2);
  });

  it("the trail seed runs alongside the craft seeds (live and rewind policy)", () => {
    const { wiring, seedTrail, seedLive } = setup();
    wiring.apply(true);
    expect(seedTrail).toHaveBeenCalledTimes(1);
    expect(seedLive).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// wave 25 — the mesh layer: the globe's air display without the altitude mode
// ---------------------------------------------------------------------------

describe("wave 25 — mesh layer (radar.airMesh3d) on the globe", () => {
  it("hatch alone keeps the layer alive: surface placement, air hidden, native trail visible", () => {
    const { m, wiring, made } = setup({ meshEnabledInitial: true });
    wiring.sync(); // the mesh-only boot posture (altitude never applied)
    expect(wiring.active()).toBe(true);
    expect(made.length).toBe(1);
    expect(made[0].state.placement).toBe("surface");
    expect(made[0].state.meshes).toBe(true);
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    expect(m.trailVisibility.value).toBe("visible"); // surface never lifts the trail
  });

  it("altitude flips a live mesh layer IN PLACE: same instance, no dispose, trail yields both ways", () => {
    const { m, wiring, made } = setup({ meshEnabledInitial: true });
    wiring.sync();
    wiring.apply(true);
    expect(made.length).toBe(1); // NOT rebuilt
    expect(made[0].layer.dispose).not.toHaveBeenCalled();
    expect(made[0].state.placement).toBe("altitude");
    expect(m.trailVisibility.value).toBe("none");
    wiring.apply(false);
    expect(made.length).toBe(1);
    expect(made[0].state.placement).toBe("surface");
    expect(m.trailVisibility.value).toBe("visible");
  });

  it("hatch OFF with altitude OFF tears down and restores the base filters; back ON builds fresh", () => {
    const { m, wiring, made } = setup({ meshEnabledInitial: true });
    wiring.sync();
    wiring.setMeshEnabled(false);
    expect(wiring.active()).toBe(false);
    expect(m.layers.has(AIR3D_LAYER_ID)).toBe(false);
    expect(m.currentFilter.value).toBe(KIND_FILTER); // restored by reference
    expect(m.trailVisibility.value).toBe("visible");
    wiring.setMeshEnabled(true);
    expect(made.length).toBe(2);
    expect(made[1].state.placement).toBe("surface");
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });

  it("projection flip while live: globe→flat disposes and restores verbatim; flat→globe rebuilds", () => {
    const { m, wiring, made, setGlobe } = setup({ meshEnabledInitial: true });
    wiring.sync();
    setGlobe(false);
    wiring.sync();
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
    expect(m.layers.has(AIR3D_LAYER_ID)).toBe(false);
    expect(m.currentFilter.value).toBe(KIND_FILTER); // NO air-hide filter left on flat
    expect(m.labelFilter.value).toBe(KIND_FILTER);
    expect(m.sublabelFilter.value).toBe(KIND_FILTER);
    setGlobe(true);
    wiring.sync();
    expect(made.length).toBe(2); // a fresh instance (dispose is terminal)
    expect(made[1].state.placement).toBe("surface");
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });

  it("self-disable on the surface placement reports the placement and restores flat", () => {
    const { m, wiring, made, onSelfDisabled } = setup({ meshEnabledInitial: true });
    wiring.sync();
    made[0].selfDisable!();
    expect(onSelfDisabled).toHaveBeenCalledWith("surface");
    expect(wiring.active()).toBe(false);
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
    expect(m.currentFilter.value).toBe(KIND_FILTER);
    expect(wiring.hitTest(101, 99)).toBeNull();
  });

  it("pick radius follows the UI icon scale", () => {
    const projected = new Map<string, ProjectedCraft>([
      ["far", { x: 100, y: 132, altFt: null }],
    ]);
    const { wiring, made } = setup({ meshEnabledInitial: true, projected });
    wiring.sync();
    expect(wiring.hitTest(100, 100)).toBeNull(); // 32 px away, default radius 24
    wiring.setIconScale(200);
    expect(made[0].state.iconScale).toBe(200); // forwarded to the live layer
    expect(wiring.hitTest(100, 100)).toBe("far"); // radius now 48
  });

  it("kind-filter edits while surface-placed still compose the air hide on all three layers", () => {
    const { m, wiring } = setup({ meshEnabledInitial: true });
    wiring.sync();
    const OTHER = ["all", ["in", ["get", "kind"], ["literal", ["military"]]]];
    wiring.setKindFilter(OTHER, new Set(["military"]));
    for (const box of [m.currentFilter, m.labelFilter, m.sublabelFilter]) {
      expect(box.value).toEqual(composeAirHiddenFilter(OTHER));
    }
  });

  it("the feed still carries air through in surface placement (icons ride the mesh pipeline)", () => {
    const { wiring, made } = setup({ meshEnabledInitial: true });
    wiring.sync();
    wiring.feed(fc(airFeature("a", 0, 0, null, { icon: "af:B738@#4fc3f7" })));
    expect(made[0].fed[0][0]!.icon).toBe("af:B738@#4fc3f7");
  });
});

describe("wave 25 review fix — self-disable rebuilds the survivor (C1)", () => {
  it("altitude death with mesh on: dead instance disposed, survivor re-syncs from a FRESH engine", () => {
    const { m, wiring, made, onSelfDisabled } = setup({ meshEnabledInitial: true });
    wiring.apply(true); // altitude + mesh both on
    expect(made.length).toBe(1);
    made[0].selfDisable!(); // the altitude placement throws
    expect(onSelfDisabled).toHaveBeenCalledWith("altitude");
    // The terminal engine must not stay mounted: disposed + removed.
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
    expect(wiring.active()).toBe(true);
    expect(made.length).toBe(2); // rebuilt, not reused
    expect(made[1]).not.toBe(made[0]);
    expect(made[1].layer.setCraft).toBeDefined();
    // Survivor = the still-wished mesh: surface placement on the new engine.
    expect(made[1].state.placement).toBe("surface");
    // Air stays hidden from the flat layers (the mesh renders it) — no ghost.
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
  });

  it("survivor death next: flat air RESTORED, wiring inactive, no ghost picks (default-on state)", () => {
    const { m, wiring, made, onSelfDisabled } = setup({ meshEnabledInitial: true });
    wiring.apply(true);
    made[0].selfDisable!(); // altitude dies → mesh survivor rebuilds
    expect(made.length).toBe(2);
    made[1].selfDisable!(); // and the rebuilt mesh engine dies too
    expect(onSelfDisabled).toHaveBeenLastCalledWith("surface");
    expect(made[1].layer.dispose).toHaveBeenCalledTimes(1);
    expect(wiring.active()).toBe(false);
    expect(m.layers.has(AIR3D_LAYER_ID)).toBe(false);
    expect(m.currentFilter.value).toBe(KIND_FILTER); // flat air back
    expect(m.labelFilter.value).toBe(KIND_FILTER);
    expect(m.sublabelFilter.value).toBe(KIND_FILTER);
    expect(wiring.hitTest(101, 99)).toBeNull(); // picks fall through to the flat path
  });

  it("surface-only death (mesh-only boot) tears down and restores without a rebuild loop", () => {
    const { m, wiring, made } = setup({ meshEnabledInitial: true });
    wiring.sync(); // mesh-only (surface) boot
    made[0].selfDisable!();
    expect(wiring.active()).toBe(false);
    expect(made.length).toBe(1); // nothing left to rebuild into
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });
});

describe("labels-only mode gate", () => {
  it("an altitude enable while labels-only is on never adds the layer", () => {
    const { m, wiring } = setup({ labelsOnly: true });
    wiring.apply(true);
    expect(wiring.active()).toBe(false);
    expect(m.addLayer).not.toHaveBeenCalled();
    expect(m.setFilter).not.toHaveBeenCalled();
    expect(m.currentFilter.value).toBe(KIND_FILTER);
  });

  it("the mesh-only posture is gated too (both modes wished)", () => {
    const { m, wiring } = setup({ meshEnabledInitial: true, labelsOnly: true });
    wiring.sync();
    expect(m.addLayer).not.toHaveBeenCalled();
  });

  it("turning labels-only on tears the live layer down and restores the bases (air labels survive)", () => {
    const { m, wiring, made } = setup();
    wiring.apply(true);
    expect(made.length).toBe(1);
    wiring.setLabelsOnly(true);
    expect(wiring.active()).toBe(false);
    expect(m.removeLayer).toHaveBeenCalledWith(AIR3D_LAYER_ID);
    expect(made[0].layer.dispose).toHaveBeenCalledTimes(1);
    expect(m.currentFilter.value).toBe(KIND_FILTER); // air subset visible again
    expect(m.labelFilter.value).toBe(KIND_FILTER);
    expect(m.sublabelFilter.value).toBe(KIND_FILTER);
  });

  it("turning labels-only back on re-adds with the air subset hidden again", () => {
    const { m, wiring, made } = setup({ labelsOnly: true });
    wiring.apply(true);
    expect(made.length).toBe(0);
    wiring.setLabelsOnly(false);
    expect(made.length).toBe(1);
    expect(m.currentFilter.value).toEqual(composeAirHiddenFilter(KIND_FILTER));
    expect(wiring.active()).toBe(true);
  });

  it("a kind-filter edit while labels-only stays un-composed (no hidden air subset)", () => {
    const { m, wiring } = setup({ labelsOnly: true });
    wiring.apply(true);
    const OTHER = ["all", ["in", ["get", "kind"], ["literal", ["military"]]]];
    wiring.setKindFilter(OTHER);
    expect(m.currentFilter.value).toBe(OTHER);
    expect(m.labelFilter.value).toBe(OTHER);
    expect(m.sublabelFilter.value).toBe(OTHER);
  });

  it("boot-on labels-only keeps a re-enable (style rebuild) silent", () => {
    const map = fakeWiringMap({ withCraftIcons: false });
    const { wiring, m } = setup({ map, labelsOnly: true });
    wiring.apply(true);
    map.layers.add("craft-icons");
    map.currentFilter.value = KIND_FILTER;
    wiring.sync(); // the post-style-build re-apply every style rebuild runs
    expect(m.addLayer).not.toHaveBeenCalled();
  });
});

describe("icon size mode forward", () => {
  it("the boot value lands on the created layer; runtime flips forward live", () => {
    const { wiring, made } = setup({ meshEnabledInitial: true, sizeMode: "world" });
    wiring.sync();
    expect(made[0].state.iconSizeMode).toBe("world"); // creation seed
    wiring.setIconSizeMode("screen");
    expect(made[0].state.iconSizeMode).toBe("screen");
  });
});
