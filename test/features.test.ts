import { describe, it, expect } from "vitest";
import { buildFeatureCollection, cullingBox } from "../src/data/features.js";
import { buildIconFilter } from "../src/data/filter.js";
import type { Craft, CraftKind } from "../shared/craft.js";
import { KINDS, colorKey } from "../shared/craft.js";

function air(over: Partial<Craft> = {}): Craft {
  return {
    id: "ac4963", domain: "air", kind: "commercial", lat: 40.6, lon: -73.7,
    speed: 486, heading: 90, callsign: "DAL539", altitude: 33000, updatedAt: 0, stale: false, ...over,
  };
}
function sea(over: Partial<Craft> = {}): Craft {
  return {
    id: "368207620", domain: "sea", kind: "cargo", lat: 51.5, lon: -0.1,
    speed: 12.5, heading: 90, shipName: "EXAMPLE", updatedAt: 0, stale: false, ...over,
  };
}

describe("buildFeatureCollection", () => {
  it("emits [lon, lat] points with label + sublabel", () => {
    const fc = buildFeatureCollection([air(), sea()]);
    expect(fc.type).toBe("FeatureCollection");
    expect(fc.features).toHaveLength(2);
    const [a, s] = fc.features;
    expect(a.geometry.coordinates).toEqual([-73.7, 40.6]);
    expect(a.properties.label).toBe("DAL539");
    expect(a.properties.kind).toBe("commercial");
    expect(a.properties.sublabel).toContain("kn");
    expect(a.properties.sublabel).toContain("ft");
    expect(s.geometry.coordinates).toEqual([-0.1, 51.5]);
    expect(s.properties.label).toBe("EXAMPLE");
    expect(s.properties.sublabel).not.toContain("ft"); // sea has no altitude
  });

  it("falls back to id when no callsign/shipName", () => {
    const fc = buildFeatureCollection([air({ callsign: undefined }), sea({ shipName: undefined })]);
    expect(fc.features[0].properties.label).toBe("ac4963");
    expect(fc.features[1].properties.label).toBe("368207620");
  });

  it("carries the attitude sources (orientation wave): heading/speed/verticalRate raw, null when absent", () => {
    const fc = buildFeatureCollection([air({ verticalRate: 1500 }), air({ id: "x", verticalRate: null }), sea()]);
    expect(fc.features[0].properties.verticalRate).toBe(1500);
    expect(fc.features[1].properties.verticalRate).toBeNull();
    expect(fc.features[2].properties.verticalRate).toBeNull();
    expect(fc.features[0].properties.heading).toBe(90);
    expect(fc.features[0].properties.speed).toBe(486);
  });
});

describe("buildIconFilter", () => {
  it("includes the user kind list and a zoom-based tiny-craft clause", () => {
    const f: any = buildIconFilter(new Set(["commercial", "cargo"]));
    expect(f[0]).toBe("all");
    // user kind membership
    expect(JSON.stringify(f[1])).toContain("commercial");
    expect(JSON.stringify(f[1])).toContain("cargo");
    // zoom clause present
    expect(JSON.stringify(f[2])).toContain("zoom");
  });
});

describe("icon property", () => {
  it("uses the server-set icon when present", () => {
    const fc = buildFeatureCollection([air({ icon: "widebody" }), sea({ icon: "passenger" })]);
    expect(fc.features[0].properties.icon).toBe("af:widebody");
    expect(fc.features[1].properties.icon).toBe("passenger");
  });

  it("falls back per kind when icon is absent (air → family, sea → kind)", () => {
    const fc = buildFeatureCollection([air(), air({ kind: "business" }), sea({ kind: "sailing" })]);
    expect(fc.features[0].properties.icon).toBe("af:narrowbody"); // air family fallback, af:-namespaced
    expect(fc.features[1].properties.icon).toBe("af:bizjet");
    expect(fc.features[2].properties.icon).toBe("sailing");
  });
});

describe("icon property with iconRegistered (procedural loader)", () => {
  it("airframe icon registered → passes through (any spelling)", () => {
    const fc = buildFeatureCollection([air({ icon: "rk:C130" })], { iconRegistered: new Set(["af:C130"]) });
    expect(fc.features[0].properties.icon).toBe("af:C130");
  });

  it("unregistered airframe → af: family fallback (Review Focus #4)", () => {
    const fc = buildFeatureCollection([air({ icon: "rk:C130", kind: "military" })], { iconRegistered: new Set() });
    expect(fc.features[0].properties.icon).toBe("af:fighter");
  });

  it("opt omitted → pack names pass through (back-compat)", () => {
    const fc = buildFeatureCollection([air({ icon: "pw:B737" })]);
    expect(fc.features[0].properties.icon).toBe("af:B737"); // namespaced, legacy spelling normalized
  });

  it("bare family names and sea craft survive the opt", () => {
    const fc = buildFeatureCollection(
      [air({ icon: "narrowbody" }), air({ kind: "business", icon: undefined }), sea({ icon: "cargo" })],
      { iconRegistered: new Set() },
    );
    expect(fc.features[0].properties.icon).toBe("af:narrowbody"); // family name, namespaced
    expect(fc.features[1].properties.icon).toBe("af:bizjet"); // air kind fallback
    expect(fc.features[2].properties.icon).toBe("cargo"); // sea kind passes
  });
});

describe("icon property with colorFor (per-category color picker)", () => {
  const colorFor = (kind: CraftKind): string => KINDS[kind].color;

  it("keys every icon name by the kind's color (air + sea)", () => {
    const fc = buildFeatureCollection([air(), sea({ kind: "cargo" })], { colorFor });
    expect(fc.features[0].properties.icon).toBe(colorKey("af:narrowbody", "#ffd500"));
    expect(fc.features[1].properties.icon).toBe(colorKey("cargo", "#ffb74d"));
  });

  it("server-set airframe icons are keyed too; registered set is checked by af: key", () => {
    const key = colorKey("af:C130", "#ef5350");
    const ok = buildFeatureCollection([air({ icon: "rk:C130", kind: "military" })], { iconRegistered: new Set([key]), colorFor });
    expect(ok.features[0].properties.icon).toBe(key);
    const miss = buildFeatureCollection([air({ icon: "rk:C130", kind: "military" })], { iconRegistered: new Set(), colorFor });
    expect(miss.features[0].properties.icon).toBe(colorKey("af:fighter", "#ef5350")); // family fallback, keyed
  });

  it("a user override changes the key without changing the base", () => {
    const custom = (k: CraftKind): string => (k === "commercial" ? "#00ff00" : KINDS[k].color);
    const fc = buildFeatureCollection([air({ icon: "widebody" })], { colorFor: custom });
    expect(fc.features[0].properties.icon).toBe(colorKey("af:widebody", "#00ff00"));
  });
});

describe("motion option (live-frame dead reckoning)", () => {
  const NOW = 60_000; // fixtures sit at updatedAt 0 → 60 s of extrapolation

  it("moves an eastbound air craft east off its stored lon; nothing else changes", () => {
    const fc = buildFeatureCollection([air()], { motion: { nowMs: NOW } });
    const [lon, lat] = fc.features[0].geometry.coordinates;
    expect(lon).toBeGreaterThan(-73.7); // heading 90 ⇒ east
    expect(lat).toBeCloseTo(40.6, 3); // great circle ≠ rhumb: latitude drifts a little
    expect(fc.features[0].properties.heading).toBe(90); // raw heading, untouched
    expect(fc.features[0].properties.sublabel).toContain("486kn");
  });

  it("never displaces a vessel, even with the motion opt", () => {
    const fc = buildFeatureCollection([sea()], { motion: { nowMs: NOW } });
    expect(fc.features[0].geometry.coordinates).toEqual([-0.1, 51.5]);
  });

  it("off / undefined motion / empty opts are identical to a bare build (byte-identical)", () => {
    const crafts = [air(), sea(), air({ onGround: true })];
    const bare = buildFeatureCollection(crafts);
    expect(buildFeatureCollection(crafts, {})).toEqual(bare);
    expect(buildFeatureCollection(crafts, { motion: undefined })).toEqual(bare);
    expect(buildFeatureCollection(crafts, { iconRegistered: undefined, colorFor: undefined, motion: undefined })).toEqual(bare);
  });

  it("exclusions under an ON motion opt stay byte-identical too", () => {
    const crafts = [sea(), air({ onGround: true }), air({ speed: null }), air({ heading: null })];
    expect(buildFeatureCollection(crafts, { motion: { nowMs: NOW } })).toEqual(buildFeatureCollection(crafts));
  });

  it("R2: motion on changes coordinates only — feature keys and properties identical", () => {
    const crafts = [air(), sea()];
    const off = buildFeatureCollection(crafts);
    const on = buildFeatureCollection(crafts, { motion: { nowMs: NOW } });
    expect(on.features).toHaveLength(off.features.length);
    for (let i = 0; i < on.features.length; i++) {
      expect(on.features[i].id).toBe(off.features[i].id);
      expect(Object.keys(on.features[i])).toEqual(Object.keys(off.features[i]));
      expect(Object.keys(on.features[i].geometry)).toEqual(Object.keys(off.features[i].geometry));
      expect(on.features[i].properties).toEqual(off.features[i].properties);
      const moved = JSON.stringify(on.features[i].geometry) !== JSON.stringify(off.features[i].geometry);
      expect(moved).toBe(i === 0); // only the air craft's coordinates differ
    }
  });
});

describe("viewport culling (wave 23)", () => {
  const at = (id: string, lat: number, lon: number): Craft =>
    air({ id, lat, lon, callsign: id });

  it("bake keeps only in-box craft when a viewport is given", () => {
    const crafts = [at("in", 40, -100), at("out-lat", 80, -100), at("out-lon", 40, 20)];
    const fc = buildFeatureCollection(crafts, { viewport: { west: -110, south: 30, east: -90, north: 50 } });
    expect(fc.features.map((f) => f.id)).toEqual(["in"]);
    const all = buildFeatureCollection(crafts);
    expect(all.features).toHaveLength(3);
  });

  it("antimeridian boxes keep both hemispheric wings", () => {
    const crafts = [at("west", 0, 175), at("east", 0, -175), at("mid", 0, 0)];
    const fc = buildFeatureCollection(crafts, { viewport: { west: 170, south: -10, east: -170, north: 10 } });
    expect(fc.features.map((f) => f.id)).toEqual(["west", "east"]);
  });

  it("cullingBox: whole-globe views cull nothing", () => {
    expect(cullingBox(-180, -85, 180, 85)).toBeNull();
  });

  it("cullingBox: globe-overview bounds (full lon, partial lat) never collapse (boot trap)", () => {
    const box = cullingBox(-180, -37.1, 180, 90);
    expect(box).not.toBeNull();
    expect(box!.box.west).toBe(-180);
    expect(box!.box.east).toBe(180);
    // And the bake keeps everything through the full-lon path.
    const crafts = [at("a", 0, 0), at("b", -30, 120), at("c", 45, -120)];
    const fc = buildFeatureCollection(crafts, { viewport: box!.box });
    expect(fc.features).toHaveLength(3);
  });

  it("cullingBox: wide-but-local views stay local", () => {
    const near = cullingBox(-100, 30, -80, 45);
    expect(near!.box.west).toBeGreaterThan(-180);
    const wide = cullingBox(-170, 30, 80, 45); // 250° span + pad > 360
    expect(wide!.box.west).toBe(-180);
    expect(wide!.box.east).toBe(180);
  });

  it("cullingBox: quantizes for pan hysteresis — small pans keep the key", () => {
    const a = cullingBox(-100, 39, -98, 41);
    const b = cullingBox(-99.5, 39.4, -97.5, 41.4);
    const far = cullingBox(-80, 39, -78, 41);
    expect(a && b && a.key === b.key).toBe(true);
    expect(a && far && a.key !== far.key).toBe(true);
  });

  it("cullingBox: pads beyond the view and clamps latitude", () => {
    const box = cullingBox(-100, 39, -98, 41);
    expect(box).not.toBeNull();
    expect(box!.box.west).toBeLessThan(-100);
    expect(box!.box.east).toBeGreaterThan(-98);
    expect(box!.box.south).toBeGreaterThanOrEqual(-90);
    const nearPole = cullingBox(0, 80, 2, 89);
    expect(nearPole!.box.north).toBeLessThanOrEqual(90);
  });

  it("cullingBox: non-finite bounds cull nothing", () => {
    expect(cullingBox(Number.NaN, 0, 1, 1)).toBeNull();
  });
});
