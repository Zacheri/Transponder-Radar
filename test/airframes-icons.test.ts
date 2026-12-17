import type maplibregl from "maplibre-gl";
// Procedural flat-map art (wave 25): the shared name helpers, the pure
// plan-ring → raster-space math, the server-side catalog renderer (Node
// covers the whole SVG path because the rings come from the JS reference),
// the features.ts routing that keeps LEGACY snapshot icon values rendering
// (Review Focus 1), the resolver's `af:` namespace, and the loader's
// registration contract against a fake map/canvas.
import { describe, it, expect, vi } from "vitest";
import {
  AF_PREFIX,
  afIconName,
  airframeKeyFromIcon,
  isAirframeIconName,
  colorKey,
  AIR_KINDS,
  KIND_FALLBACK_ICON,
  type AirKind,
  type Craft,
} from "../shared/craft.js";
import { AIRFRAME_FAMILIES, AIRFRAME_TABLE, TABLE_ALIASES, airframeFor } from "../shared/airframes.js";
import { buildAirframe } from "../shared/airframes-gen.js";
import { fitPlanRings, projectRing, ringPathD } from "../shared/airframes-plan.js";
import { airframeColor, catalogSvg, renderCatalog } from "../server/icons-catalog.js";
import { airframeIconBase, buildFeatureCollection } from "../src/data/features.js";
import { createAirframeIconLoader } from "../src/map/airframes-icons.js";
import { resolveAirIcon } from "../server/icons.js";

// ── shared name helpers ───────────────────────────────────────────────────

describe("airframe icon name helpers", () => {
  it("airframeKeyFromIcon strips every namespace to the same key", () => {
    expect(AF_PREFIX).toBe("af:");
    expect(airframeKeyFromIcon("pw:B737")).toBe("B737");
    expect(airframeKeyFromIcon("af:B737")).toBe("B737");
    expect(airframeKeyFromIcon("B737")).toBe("B737");
    expect(airframeKeyFromIcon("rk:C130")).toBe("C130");
    expect(airframeKeyFromIcon("pd:E3")).toBe("E3");
    expect(airframeKeyFromIcon("narrowbody")).toBe("narrowbody");
    expect(airframeKeyFromIcon("pw:B737")).toBe(airframeKeyFromIcon("af:B737"));
  });

  it("afIconName namespaces once; isAirframeIconName reads the prefix", () => {
    expect(afIconName("B737")).toBe("af:B737");
    expect(afIconName("af:B737")).toBe("af:B737");
    expect(isAirframeIconName("af:B737")).toBe(true);
    expect(isAirframeIconName("pw:B737")).toBe(false);
    expect(isAirframeIconName("narrowbody")).toBe(false);
  });
});

// ── plan-ring fit / project / path math ───────────────────────────────────

describe("plan-ring render math", () => {
  const square = Float32Array.from([-1, -1, 1, -1, 1, 1, -1, 1]);

  it("fits the ring bbox into the padded box, y-flipped (nose up)", () => {
    const fit = fitPlanRings([square], 100);
    const pts = projectRing(square, fit);
    // inner box = 92 px on a 100 px canvas with the 4 % default pad
    expect(fit.scale).toBeCloseTo(46, 6);
    // every projected vertex inside [4, 96]
    for (let i = 0; i < pts.length; i += 2) {
      expect(pts[i]).toBeGreaterThanOrEqual(4 - 1e-9);
      expect(pts[i]).toBeLessThanOrEqual(96 + 1e-9);
      expect(pts[i + 1]).toBeGreaterThanOrEqual(4 - 1e-9);
      expect(pts[i + 1]).toBeLessThanOrEqual(96 + 1e-9);
    }
    // model max-y (the nose) lands on the SMALLEST screen y
    expect(pts[5]).toBeCloseTo(4, 6); // vertex (1, 1)
    expect(pts[1]).toBeCloseTo(96, 6); // vertex (1, -1)
    expect(pts[5]).toBeLessThan(pts[1]);
  });

  it("bbox-centers, and degenerate input fits at scale 1", () => {
    const fit = fitPlanRings([Float32Array.from([10, 10, 12, 10, 12, 12])], 100);
    const xs = [10, 12, 12].map((x) => fit.ox + x * fit.scale);
    expect(Math.min(...xs) + Math.max(...xs)).toBeCloseTo(100, 6);
    expect(fitPlanRings([], 100).scale).toBe(1);
  });

  it("ringPathD emits a closed path with one vertex per point", () => {
    const fit = fitPlanRings([square], 100);
    const d = ringPathD(projectRing(square, fit));
    expect(d.startsWith("M ")).toBe(true);
    expect(d.endsWith(" Z")).toBe(true);
    expect(d.split(" L ").length).toBe(4);
  });
});

// ── catalog renderer (server-side, JS reference rings) ────────────────────

describe("catalogSvg", () => {
  const allKeys = [...Object.keys(AIRFRAME_TABLE), ...AIRFRAME_FAMILIES];

  it("renders one closed path per ring, in part order, for every key", () => {
    for (const key of allKeys) {
      const svg = catalogSvg(key);
      expect(svg, key).not.toBeNull();
      const spec = airframeFor(key)!;
      const js = buildAirframe(spec);
      const ringCount = js.plan.rings.length;
      expect(svg!.startsWith("<svg"), key).toBe(true);
      expect(svg!.endsWith("</svg>"), key).toBe(true);
      expect(svg!.match(/<svg/g)!.length, key).toBe(1);
      expect(svg!.match(/<path/g)!.length, key).toBe(ringCount);
      expect(svg, key).toContain(`<title>${key}</title>`);
      const paths = svg!.match(/<path d="([^"]+)"/g)!.map((p) => p.slice(9, -1));
      const fit = fitPlanRings(js.plan.rings, 84);
      paths.forEach((d, i) => {
        expect(d.startsWith("M "), `${key} ring ${i}`).toBe(true);
        expect(d.endsWith(" Z"), `${key} ring ${i}`).toBe(true);
        // part order: the i-th path is the i-th ring, first vertex included
        const first = projectRing(js.plan.rings[i], fit);
        expect(d.startsWith(`M ${first[0].toFixed(3)} ${first[1].toFixed(3)}`), `${key} ring ${i}`).toBe(true);
      });
    }
  });

  it("returns null for an unknown key", () => {
    expect(catalogSvg("NOT_A_TYPE")).toBeNull();
  });

  it("colors military shape families red and everything else civil blue", () => {
    expect(airframeColor("F16")).toBe("#ef5350");
    expect(airframeColor("milheli")).toBe("#ef5350");
    expect(airframeColor("B738")).toBe("#4fc3f7");
    expect(airframeColor("narrowbody")).toBe("#4fc3f7");
    expect(catalogSvg("F16")).toContain('fill="#ef5350"');
    expect(catalogSvg("B738")).toContain('fill="#4fc3f7"');
  });
});

describe("renderCatalog", () => {
  const html = renderCatalog();

  it("shows every table key and family template once", () => {
    for (const key of Object.keys(AIRFRAME_TABLE)) expect(html, key).toContain(`<div class="k">${key}</div>`);
    for (const fam of AIRFRAME_FAMILIES) expect(html, fam).toContain(`<div class="k">${fam}</div>`);
    expect(html.match(/<svg /g)!.length).toBe(Object.keys(AIRFRAME_TABLE).length + AIRFRAME_FAMILIES.length);
  });

  it("notes aliases under their target", () => {
    expect(html).toContain("KC10");
    expect(html).toContain("DC10"); // KC10 is an alias of DC10
  });

  it("never renders a broken cell for a table entry or alias target", () => {
    expect(html).not.toContain("no spec");
    for (const target of Object.values(TABLE_ALIASES)) expect(airframeFor(target), target).not.toBeNull();
  });
});

// ── features.ts routing (legacy snapshot values — Review Focus 1) ─────────

const civ = "#4fc3f7";
const air = (over: Partial<Craft>): Craft =>
  ({ id: "a1", domain: "air", kind: "commercial", lat: 0, lon: 0, updatedAt: 0, stale: false, ...over }) as Craft;
const sea = (over: Partial<Craft>): Craft =>
  ({ id: "s1", domain: "sea", kind: "cargo", lat: 0, lon: 0, updatedAt: 0, stale: false, ...over }) as Craft;
const iconOf = (c: Craft, opts?: Parameters<typeof buildFeatureCollection>[1]) =>
  buildFeatureCollection([c], opts).features[0].properties.icon;

describe("features iconFor — af: routing and legacy fallbacks", () => {

  it("legacy pack names, bare families, af: names and absent icons all normalize", () => {
    const registered = new Set([colorKey("af:B737", civ), colorKey("af:narrowbody", civ)]);
    const opts = { iconRegistered: registered, colorFor: () => civ };
    for (const icon of ["pw:B737", "rk:B737", "pd:B737", "af:B737", "B737"]) {
      expect(iconOf(air({ icon }), opts), icon).toBe(colorKey("af:B737", civ));
    }
    expect(iconOf(air({ icon: "narrowbody" }), opts)).toBe(colorKey("af:narrowbody", civ));
    expect(iconOf(air({}), opts)).toBe(colorKey("af:narrowbody", civ));
  });

  it("an unregistered airframe key falls back to the family raster, never blank", () => {
    const opts = { iconRegistered: new Set<string>(), colorFor: () => civ };
    expect(iconOf(air({ icon: "pw:B737" }), opts)).toBe(colorKey("af:narrowbody", civ));
    for (const kind of AIR_KINDS as AirKind[]) {
      const c = air({ kind, icon: "rk:NOPE_NOT_IN_TABLE" });
      expect(iconOf(c, opts), kind).toBe(colorKey(afIconName(KIND_FALLBACK_ICON[kind]), civ));
    }
  });

  it("military snapshot craft keep the red family fallback", () => {
    const red = "#ef5350";
    const opts = { iconRegistered: new Set<string>(), colorFor: () => red };
    expect(iconOf(air({ kind: "military", icon: "rk:E3" }), opts)).toBe(colorKey("af:fighter", red));
    expect(iconOf(air({ kind: "military" }), opts)).toBe(colorKey("af:fighter", red));
  });

  it("sea craft are untouched by the af: routing", () => {
    expect(iconOf(sea({ icon: "cargo" }))).toBe("cargo");
    expect(iconOf(sea({}), { colorFor: () => "#ffb74d" })).toBe(colorKey("cargo", "#ffb74d"));
    const opts = { iconRegistered: new Set(["af:cargo@#ffb74d"]), colorFor: () => "#ffb74d" };
    expect(iconOf(sea({}), opts)).toBe(colorKey("cargo", "#ffb74d"));
  });

  it("no registered set keeps pass-through (af: names ride straight through)", () => {
    expect(iconOf(air({ icon: "pw:B737" }))).toBe("af:B737");
    expect(iconOf(air({ icon: "af:B738" }))).toBe("af:B738");
  });

  it("airframeIconBase matches the registered-set base name", () => {
    expect(airframeIconBase(air({ icon: "pw:B737" }))).toBe("af:B737");
    expect(airframeIconBase(air({}))).toBe("af:narrowbody");
    expect(airframeIconBase(air({ kind: "military" }))).toBe("af:fighter");
  });
});

// ── resolver namespace ────────────────────────────────────────────────────

describe("resolveAirIcon emits af: names", () => {
  it("pack hits become af:<type key> and resolve through the airframe table", () => {
    const icon = resolveAirIcon({ kind: "commercial", faaModel: "737-8DR", faaMfr: "BOEING" });
    expect(icon).toBe("af:B738");
    expect(airframeFor(airframeKeyFromIcon(icon))).not.toBeNull();
    expect(resolveAirIcon({ kind: "military", callsign: "C130" })).toBe("af:C130");
  });

  it("kind and callsign fallbacks come out af:-namespaced", () => {
    expect(resolveAirIcon({ kind: "general" })).toBe("af:piston");
    expect(resolveAirIcon({ kind: "business" })).toBe("af:bizjet");
    expect(resolveAirIcon({ kind: "commercial" })).toBe("af:narrowbody");
    expect(resolveAirIcon({ kind: "military" })).toBe("af:fighter");
    expect(resolveAirIcon({ kind: "military", callsign: "EAGLE" })).toBe("af:fighter");
  });

  it("a pack name with no airframe spec degrades to its rule family (af:)", () => {
    // CH47 / V22 / ASK21 are the curated pack names the spec table lacks.
    expect(resolveAirIcon({ kind: "general", faaModel: "CH47", faaMfr: "BOEING" })).toBe("af:milheli");
    expect(resolveAirIcon({ kind: "military", callsign: "V22" })).toBe("af:transport");
    expect(resolveAirIcon({ kind: "general", faaModel: "ASK21", faaMfr: "SCHLEICHER" })).toBe("af:piston");
  });
});

// ── the loader, against a fake map + canvas ───────────────────────────────

interface FakeMap {
  images: Map<string, { data: unknown; opts: unknown }>;
  addImage: ReturnType<typeof vi.fn>;
  hasImage: (name: string) => boolean;
  on: (ev: string, fn: () => void) => void;
  fire: (ev: string) => void;
  styleLoad: () => void;
}

function fakeMap(): FakeMap {
  const images = new Map<string, { data: unknown; opts: unknown }>();
  const handlers: Record<string, (() => void)[]> = {};
  const m: FakeMap = {
    images,
    addImage: vi.fn((name: string, data: unknown, opts: unknown) => images.set(name, { data, opts })),
    hasImage: (name) => images.has(name),
    on: (ev, fn) => (handlers[ev] ??= []).push(fn),
    fire: (ev) => handlers[ev]?.forEach((f) => f()),
    styleLoad: () => handlers["style.load"]?.forEach((f) => f()),
  };
  return m;
}

let fillCalls = 0;

function fakeCanvas(): HTMLCanvasElement {
  const ctx = {
    clearRect: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    closePath: () => {},
    fill: () => {
      fillCalls++;
    },
    getImageData: (_x: number, _y: number, w: number, h: number) =>
      ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) as unknown as ImageData,
    set fillStyle(_v: string) {},
    get fillStyle() {
      return "";
    },
  };
  return { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
}

const noKernel = async () => null;
const makeLoader = (map: FakeMap) =>
  createAirframeIconLoader(map as unknown as maplibregl.Map, {
    loadKernel: noKernel,
    createCanvas: () => fakeCanvas(),
  });

describe("createAirframeIconLoader", () => {
  it("registers af:<key>@<hex> at pixelRatio 2 and reports it", () => {
    const map = fakeMap();
    const loader = makeLoader(map);
    fillCalls = 0;
    loader.ensure("af:B738", civ);
    const name = colorKey("af:B738", civ);
    expect(map.images.has(name)).toBe(true);
    expect(loader.registered()).toContain(name);
    expect(map.addImage).toHaveBeenCalledWith(name, expect.anything(), { pixelRatio: 2 });
    expect(fillCalls).toBe(buildAirframe(airframeFor("B738")!).plan.rings.length);
  });

  it("is idempotent per key+color; two colors are two images", () => {
    const map = fakeMap();
    const loader = makeLoader(map);
    loader.ensure("af:B738", civ);
    loader.ensure("af:B738", civ);
    expect(map.addImage).toHaveBeenCalledTimes(1);
    loader.ensure("af:B738", "#ef5350");
    expect(map.addImage).toHaveBeenCalledTimes(2);
    expect(loader.registered().size).toBe(2);
  });

  it("legacy spellings land on the same registration", () => {
    const map = fakeMap();
    const loader = makeLoader(map);
    loader.ensure("rk:C130", civ);
    expect(loader.registered()).toContain(colorKey("af:C130", civ));
    loader.ensure("C130", civ);
    expect(map.addImage).toHaveBeenCalledTimes(1);
  });

  it("builds each spec once: the ring cache survives a second color", async () => {
    const map = fakeMap();
    const rings = [Float32Array.from([0, 0, 1, 0, 1, 1])];
    let loads = 0;
    const loader = createAirframeIconLoader(map as unknown as maplibregl.Map, {
      loadKernel: async () => {
        loads++;
        return {
          kernel: { build: () => ({ mesh: { positions: new Float32Array(), normals: new Float32Array(), indices: new Float32Array() }, plan: { rings } }) },
          encode: () => new Float64Array(28),
        } as never;
      },
      createCanvas: () => fakeCanvas(),
    });
    loader.ensure("af:B738", civ); // first raster need: fires + settles the load
    await Promise.resolve();
    await Promise.resolve();
    loader.ensure("af:B738", "#ef5350"); // ring cache hit: nothing rebuilds
    expect(loads).toBe(1); // loadKernel fires once per loader
    expect(map.addImage).toHaveBeenCalledTimes(2);
  });

  it("creation alone never loads the kernel; first raster need fires it once", async () => {
    const map = fakeMap();
    let loads = 0;
    const loader = createAirframeIconLoader(map as unknown as maplibregl.Map, {
      loadKernel: async () => {
        loads++;
        return null;
      },
      createCanvas: () => fakeCanvas(),
    });
    expect(loads).toBe(0);
    loader.ensure("af:NOT_A_TYPE", civ); // a pure miss rasterizes nothing
    expect(loads).toBe(0);
    loader.ensure("af:B738", civ);
    expect(loads).toBe(1);
    loader.ensure("af:B738", "#ef5350");
    loader.ensure("af:C130", civ);
    expect(loads).toBe(1);
    await Promise.resolve();
  });

  it("an unknown key registers nothing and never throws", () => {
    const map = fakeMap();
    const loader = makeLoader(map);
    expect(() => loader.ensure("af:NOT_A_TYPE", civ)).not.toThrow();
    expect(loader.registered().size).toBe(0);
    expect(map.addImage).not.toHaveBeenCalled();
  });

  it("a throwing canvas degrades to a miss, not a crash", () => {
    const map = fakeMap();
    const loader = createAirframeIconLoader(map as unknown as maplibregl.Map, {
      loadKernel: noKernel,
      createCanvas: () => {
        throw new Error("no canvas");
      },
    });
    expect(() => loader.ensure("af:B738", civ)).not.toThrow();
    expect(loader.registered().size).toBe(0);
  });

  it("style reload re-adds every raster that went missing", () => {
    const map = fakeMap();
    const loader = makeLoader(map);
    loader.ensure("af:B738", civ);
    const name = colorKey("af:B738", civ);
    map.images.delete(name); // simulate the image being lost
    map.styleLoad();
    expect(map.hasImage(name)).toBe(true);
    expect(map.addImage).toHaveBeenCalledTimes(2);
  });

  it("without an injected kernel the default path stays JS-referenced in Node", () => {
    const map = fakeMap();
    const loader = createAirframeIconLoader(map as unknown as maplibregl.Map, {
      createCanvas: () => fakeCanvas(),
    });
    loader.ensure("af:B738", civ);
    expect(loader.registered()).toContain(colorKey("af:B738", civ));
  });
});
