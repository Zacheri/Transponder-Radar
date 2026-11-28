import { describe, it, expect } from "vitest";
import { buildAisSections, buildZonesConfig, ZONES_MAX_SECTIONS } from "../src/data/zones-assembly.js";
import { AIS_SECTIONS_MAX } from "../src/data/ws.js";
import type { Region, RegionBox } from "../src/data/regions.js";
import type { ZonesCfg } from "../src/ui/zones-cfg.js";

const box = (d = 0): RegionBox => [
  [d, d],
  [d + 1, d + 1],
];

const CFG: ZonesCfg = {
  kinds: ["military"],
  boostMs: 30000,
  auto: { enabled: true, createMin: 3, standdownAt: 1 },
};

const boosted = (id: string, over: Partial<Region> = {}): Region => ({
  id,
  kind: "adsb",
  b: box(),
  boost: { enabled: true, kinds: ["military"], boostMs: 20000 },
  ...over,
});

describe("buildZonesConfig", () => {
  it("passes the auto knobs through verbatim; empty regions ship no sections", () => {
    const wire = buildZonesConfig([], CFG);
    expect(wire).toEqual({ kinds: ["military"], boostMs: 30000, auto: CFG.auto, sections: [] });
  });

  it("ships only enabled boosted ADS-B sections", () => {
    const regions: Region[] = [
      { id: "plain", kind: "adsb", b: box() },
      { id: "off", kind: "adsb", b: box(), boost: { enabled: false, kinds: ["military"], boostMs: 20000 } },
      // AIS is a push feed — no poll to fund, never on the wire.
      boosted("ais", { kind: "ais" }),
      boosted("keep"),
    ];
    expect(buildZonesConfig(regions, CFG).sections).toEqual([
      { id: "keep", kinds: ["military"], boostMs: 20000, b: box() },
    ]);
  });

  it("caps sections at 6, keeping array (id-stable) order", () => {
    const regions = Array.from({ length: 8 }, (_, i) => boosted(`r${i}`));
    const { sections } = buildZonesConfig(regions, CFG);
    expect(sections).toHaveLength(ZONES_MAX_SECTIONS);
    expect(sections.map((s) => s.id)).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
  });

  it("skips invalid boxes without consuming a cap slot", () => {
    const insane: RegionBox = [
      [80, 0],
      [95, 1],
    ];
    const regions = [boosted("r0"), boosted("bad", { b: insane }), ...Array.from({ length: 6 }, (_, i) => boosted(`r${i + 1}`))];
    const { sections } = buildZonesConfig(regions, CFG);
    expect(sections.map((s) => s.id)).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
  });

  it("clamps each section's boostMs to [10000, 120000] (non-finite → default)", () => {
    const regions: Region[] = [
      boosted("lo", { boost: { enabled: true, kinds: [], boostMs: 5000 } }),
      boosted("hi", { boost: { enabled: true, kinds: [], boostMs: 999999 } }),
      boosted("nan", { boost: { enabled: true, kinds: [], boostMs: NaN } }),
    ];
    expect(buildZonesConfig(regions, CFG).sections.map((s) => s.boostMs)).toEqual([10000, 120000, 30000]);
  });

  it("a section carries exactly id, kinds, boostMs, b", () => {
    const [section] = buildZonesConfig([boosted("r0")], CFG).sections;
    expect(Object.keys(section).sort()).toEqual(["b", "boostMs", "id", "kinds"]);
  });
});

// ais.sections assembly (fix wave 2026-11-28): largest-area-first so the cap
// keeps the boxes the aiscast home slot actually wants (spec §C gives the
// home slot to the largest section); ties keep creation order.
const aisBox = (d: number, span: number): RegionBox => [
  [d, d],
  [d + span, d + span],
];
const aisRegion = (id: string, b: RegionBox): Region => ({ id, kind: "ais", b });

describe("buildAisSections", () => {
  it("ships only valid AIS boxes (ADS-B and insane boxes never touch the AIS feed)", () => {
    const keep = aisBox(0, 1);
    const insane: RegionBox = [
      [80, 0],
      [95, 1],
    ];
    const regions: Region[] = [
      { id: "adsb", kind: "adsb", b: aisBox(0, 2) },
      aisRegion("keep", keep),
      aisRegion("bad", insane),
    ];
    expect(buildAisSections(regions)).toEqual([keep]);
  });

  it("sorts largest-area-first (the aiscast home slot wants the biggest section)", () => {
    const big = aisBox(0, 10);
    const mid = aisBox(20, 3);
    const small = aisBox(40, 1);
    expect(buildAisSections([aisRegion("s", small), aisRegion("m", mid), aisRegion("b", big)])).toEqual([
      big,
      mid,
      small,
    ]);
  });

  it("equal areas keep creation order (stable)", () => {
    const a = aisBox(0, 2);
    const b = aisBox(10, 2);
    const c = aisBox(-30, 2);
    expect(buildAisSections([aisRegion("a", a), aisRegion("b", b), aisRegion("c", c)])).toEqual([a, b, c]);
  });

  it("caps at the wire maximum and the dropped tail is the smallest", () => {
    // Ascending areas: r0 smallest → r8 largest; cap keeps the six largest.
    const regions = Array.from({ length: AIS_SECTIONS_MAX + 3 }, (_, i) => aisRegion(`r${i}`, aisBox(0, i + 1)));
    const out = buildAisSections(regions);
    expect(out).toHaveLength(AIS_SECTIONS_MAX);
    expect(out[0]).toEqual(aisBox(0, AIS_SECTIONS_MAX + 3));
    expect(out[out.length - 1]).toEqual(aisBox(0, 4));
  });

  it("invalid boxes never consume a cap slot", () => {
    const insane: RegionBox = [
      [80, 0],
      [95, 1],
    ];
    const many = Array.from({ length: AIS_SECTIONS_MAX }, (_, i) => aisRegion(`r${i}`, aisBox(0, 1)));
    const out = buildAisSections([aisRegion("bad", insane), ...many]);
    expect(out).toHaveLength(AIS_SECTIONS_MAX);
  });
});
