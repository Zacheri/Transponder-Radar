import { describe, expect, it } from "vitest";
import { defaultSources, PATCH_BEST_MAXZOOM, PATCH_LATEST_MAXZOOM } from "../server/tilecache.js";
import {
  tileRanges,
  warmTarget,
  WARM_MAX_RANGES,
  WARM_MAX_TILES_PER_RANGE,
} from "../src/data/tile-warm.js";

// Wave 27-A Task 3 — the pure client half of the tile.warm frame: the
// choice → server-source mapping and the viewport-bounds → per-zoom tile
// range math. The wire-drop table (bounds, 24-tile boundary) is the hub
// validator's own law (test/hub.test.ts); this module only ever aims the
// client, and it drops what it can already see will be refused.

describe("warmTarget — basemap choice → server source", () => {
  it("maps every raster choice to its registry spelling and natural maxzoom", () => {
    expect(warmTarget("carto", "gibs", "2026-11-30")).toEqual({ source: "carto", natural: 19 });
    expect(warmTarget("gibs", "gibs", "2026-11-30")).toEqual({ source: "gibs", date: "2026-11-30", natural: 9 });
    expect(warmTarget("gibs", "gibs-aqua", "2026-11-30")).toEqual({ source: "gibs-aqua", date: "2026-11-30", natural: 9 });
    expect(warmTarget("gibs", "gibs-noaa20", "2026-11-30")).toEqual({ source: "gibs-noaa20", date: "2026-11-30", natural: 9 });
    expect(warmTarget("cloudless", "gibs", "2026-11-30")).toEqual({ source: "cloudless", natural: 14 });
    expect(warmTarget("esri", "gibs", "2026-11-30")).toEqual({ source: "esri", natural: 19 });
    expect(warmTarget("usgs", "gibs", "2026-11-30")).toEqual({ source: "usgs", natural: 19 });
    expect(warmTarget("patch-latest", "gibs", "2026-11-30")).toEqual({ source: "patch-latest", natural: 9 });
    expect(warmTarget("patch-best", "gibs", "2026-11-30")).toEqual({ source: "patch-best", natural: 19 });
  });

  it("the vector basemap has nothing to warm", () => {
    expect(warmTarget("openfreemap", "gibs", "2026-11-30")).toBeNull();
  });
});

describe("tileRanges — viewport → per-zoom tile ranges", () => {
  // A small window around (-90, 0) with exact-known tile math: the z12
  // columns land at 1024–1025 and the row at 2047 with >0.1 tile of margin
  // on every floor.
  const box = { west: -89.99, south: 0.02, east: -89.9, north: 0.05 };

  it("starts one stage above the viewport zoom: ceil(10.2) + 1 = 12", () => {
    expect(tileRanges({ ...box, zoom: 10.2, natural: 19, deep: false })).toEqual([
      { z: 12, x0: 1024, x1: 1025, y0: 2047, y1: 2047 },
    ]);
  });

  it("an integer zoom starts one stage above it (ceil(8) + 1 = 9)", () => {
    expect(tileRanges({ ...box, zoom: 8, natural: 19, deep: false })).toEqual([
      { z: 9, x0: 128, x1: 128, y0: 255, y1: 255 },
    ]);
  });

  it("deep adds exactly the next stage", () => {
    const rs = tileRanges({ ...box, zoom: 10.2, natural: 19, deep: true });
    expect(rs).toEqual([
      { z: 12, x0: 1024, x1: 1025, y0: 2047, y1: 2047 },
      { z: 13, x0: 2048, x1: 2050, y0: 4094, y1: 4095 },
    ]);
    expect(WARM_MAX_RANGES).toBe(2);
  });

  it("the top stage never passes the source's natural maxzoom", () => {
    // z8 + deep would reach z9..z10 — gibs stops at 9.
    expect(tileRanges({ ...box, zoom: 8, natural: 9, deep: true }).map((r) => r.z)).toEqual([9]);
  });

  it("at or above natural re-warms natural (cached hits, never a 404 above the ladder)", () => {
    expect(tileRanges({ ...box, zoom: 12, natural: 9, deep: true }).map((r) => r.z)).toEqual([9]);
  });

  it("a range above the tile budget is dropped whole, not clipped", () => {
    // 10° of longitude ≈ 113 columns at z12: over 24 — no range at all.
    const wide = { west: -95, south: 0.02, east: -85, north: 0.05 };
    expect(tileRanges({ ...wide, zoom: 10.2, natural: 19, deep: false })).toEqual([]);
  });

  it("a range exactly at the budget stays", () => {
    // 6 columns × 4 rows at z12 = 24 tiles, exactly at cap: west sits on
    // the exact -90 boundary (x=1024.0), the other edges keep >0.1 tile of
    // margin off the next floor.
    const at = { west: -90.0, south: 0.02, east: -89.52, north: 0.34 };
    const rs = tileRanges({ ...at, zoom: 10.2, natural: 19, deep: false });
    expect(rs).toEqual([{ z: 12, x0: 1024, x1: 1029, y0: 2044, y1: 2047 }]);
    const r = rs[0];
    expect((r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1)).toBe(WARM_MAX_TILES_PER_RANGE);
  });

  it("world-spanning views yield nothing", () => {
    expect(
      tileRanges({ west: -180, south: -85, east: 180, north: 85, zoom: 2, natural: 19, deep: true }),
    ).toEqual([]);
  });

  it("an inverted bounds pair (antimeridian view) is treated as world-wide", () => {
    expect(
      tileRanges({ west: 170, south: 0.02, east: -170, north: 0.05, zoom: 10.2, natural: 19, deep: false }),
    ).toEqual([]);
  });

  it("east past 180 / west past -180 clamps to the world, never wraps", () => {
    // Wrapping would warm the wrong half of the world; clamping gives the
    // two real columns at the antimeridian.
    expect(
      tileRanges({ west: 179.9, south: 0.02, east: 190.05, north: 0.05, zoom: 10.2, natural: 19, deep: false }),
    ).toEqual([{ z: 12, x0: 4094, x1: 4095, y0: 2047, y1: 2047 }]);
  });
});

describe("warmTarget naturals match the server registry (drift pin)", () => {
  // The natural maxzooms are a THIRD copy of the table (client source
  // builders, server registry, this module). The registry is the pipeline
  // warm actually runs through, so it is the pin's anchor: if a source's
  // ladder moves here, the tile() 404-refusal moves with it — and this test
  // fails until warmTarget moves too. (carto renders z22 client-side but
  // the registry caps at z19 — the pin follows the registry, per review.)
  const CASES: ["carto" | "gibs" | "cloudless" | "esri" | "usgs" | "patch-latest" | "patch-best", "gibs" | "gibs-aqua" | "gibs-noaa20"][] = [
    ["carto", "gibs"],
    ["gibs", "gibs"],
    ["gibs", "gibs-aqua"],
    ["gibs", "gibs-noaa20"],
    ["cloudless", "gibs"],
    ["esri", "gibs"],
    ["usgs", "gibs"],
    ["patch-latest", "gibs"],
    ["patch-best", "gibs"],
  ];

  it("every choice's natural equals its registry maxzoom", () => {
    // The patch routers register inside createTileCache (route order reads
    // instance state), so their registry truth is the exported constants
    // the registration uses.
    const registry = defaultSources("test-key");
    const routerMaxzoom: Record<string, number> = {
      "patch-latest": PATCH_LATEST_MAXZOOM,
      "patch-best": PATCH_BEST_MAXZOOM,
    };
    for (const [choice, product] of CASES) {
      const target = warmTarget(choice, product, "2026-11-30");
      expect(target, choice).not.toBeNull();
      const natural = target!.source in routerMaxzoom
        ? routerMaxzoom[target!.source]
        : registry[target!.source]?.maxzoom;
      expect([choice, product, target!.natural, natural]).toEqual([
        choice,
        product,
        natural,
        natural,
      ]);
    }
  });
});
