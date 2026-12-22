import { describe, expect, it } from "vitest";
import {
  clipPolygon,
  DAY_MS,
  HR_SENSORS,
  planTile,
  pointInPolygon,
  tileLonLat,
  type Paint,
  type SensorDay,
} from "../server/patch-stitch.js";
import type { Granule, GranuleSensor } from "../server/gibs-granules.js";

// Fixed clock: 2026-12-20 18:00 UTC → the rolling-24h window opens
// 2026-12-19T18:00Z. DAY is the current UTC day, PREV the previous one.
const NOW = Date.parse("2026-12-20T18:00:00.000Z");
const DAY = "2026-12-20";
const PREV = "2026-12-19";
const DAY_START = Date.parse(`${DAY}T00:00:00.000Z`);
const PREV_START = Date.parse(`${PREV}T00:00:00.000Z`);
const HOUR = 3_600_000;
// The whole-composite proxy time the policy assigns an index-down sensor-day:
// the date's 23:59 UTC.
const PROXY_AT = DAY_START + DAY_MS - 60_000;
const PREV_PROXY_AT = PREV_START + DAY_MS - 60_000;

const g = (id: string, startMs: number, polygon: number[]): Granule => ({
  id,
  startMs,
  stopMs: startMs + 300_000,
  polygon,
});

/** Closed lon/lat ring (matches Granule's flat [lon,lat,…] closed form). */
const box = (w: number, e: number, s: number, n: number): number[] => [
  w, s, e, s, e, n, w, n, w, s,
];

const day = (
  source: GranuleSensor,
  date: string,
  tier: "hr" | "lr",
  granules: Granule[] | null,
  usable = true,
): SensorDay => ({ source, date, tier, usable, granules });

// The strip-scenario tile: z4 x15 y7 → lon [157.5, 180], lat [0, ~21.95].
const TILE = { z: 4, x: 15, y: 7 };
const CELL = 22.5 / 16; // lon degrees per planning cell
const lonAt = (c: number) => 157.5 + (c + 0.5) * CELL;
/** Full-lat band covering cells [c0, c1] inclusive. */
const band = (c0: number, c1: number): number[] =>
  box(157.5 + c0 * CELL, 157.5 + (c1 + 1) * CELL, -1, 30);

const paintOf = (id: string, startMs: number, source: GranuleSensor = "gibs-aqua"): Paint => ({
  source,
  date: DAY,
  granuleId: id,
  startMs,
});

/** Cell-by-cell winner-id expectation, "null" for holes. */
const expectRow = (
  cells: (Paint | null)[],
  row: number,
  want: (string | null)[],
): void => {
  expect(cells.slice(row * 16, row * 16 + 16).map((c) => c?.granuleId ?? null)).toEqual(want);
};

describe("patch-stitch exports", () => {
  it("publishes the HR sensor list and day constant per plan", () => {
    expect(HR_SENSORS).toEqual(["gibs", "gibs-aqua"]);
    expect(DAY_MS).toBe(86_400_000);
  });
});

describe("planTile — patch-best strip scenario", () => {
  // A (HR, newest) covers cells 0–7, B (HR, older) covers 5–11,
  // C (LR, freshest) covers 6–15. The LR fills the HR hole (12–15) and stays
  // out of the HR-covered regions no matter how fresh it is.
  const A = g("A", NOW - 2 * HOUR, band(0, 7));
  const B = g("B", NOW - 5 * HOUR, band(5, 11));
  const C = g("C", NOW - 1 * HOUR, band(6, 15));
  const todays = [
    day("gibs-aqua", DAY, "hr", [A]),
    day("gibs", DAY, "hr", [B]),
    day("gibs-noaa20", DAY, "lr", [C]),
  ];

  it("newest HR wins the overlap, LR fills only the hole", () => {
    const plan = planTile({ view: "patch-best", now: NOW, tile: TILE, todays, prevDay: [] });
    expect(plan.SUBGRID).toBe(16);
    expect(plan.cells).toHaveLength(256);
    const best = (c: number) => (c <= 7 ? "A" : c <= 11 ? "B" : "C");
    for (const cells of [plan.cells]) {
      for (let r = 0; r < 16; r++) {
        expectRow(cells, r, Array.from({ length: 16 }, (_, c) => best(c)));
      }
    }
  });

  it("paints carry source/date/granuleId/startMs verbatim from the winning granule", () => {
    const plan = planTile({ view: "patch-best", now: NOW, tile: TILE, todays, prevDay: [] });
    expect(plan.cells[0]).toEqual(paintOf("A", NOW - 2 * HOUR, "gibs-aqua"));
    expect(plan.cells[10]).toEqual(paintOf("B", NOW - 5 * HOUR, "gibs"));
    expect(plan.cells[14]).toEqual(paintOf("C", NOW - 1 * HOUR, "gibs-noaa20"));
    expect(plan.fallback).toBeNull();
    expect(plan.stale).toBe(false);
  });

  it("patch-latest ignores tier: the freshest candidate wins even over HR", () => {
    const plan = planTile({ view: "patch-latest", now: NOW, tile: TILE, todays, prevDay: [] });
    for (let r = 0; r < 16; r++) {
      expectRow(plan.cells, r, Array.from({ length: 16 }, (_, c) => (c <= 5 ? "A" : "C")));
    }
    expect(plan.stale).toBe(false);
  });

  it("breaks startMs ties by array order (caller controls publication priority)", () => {
    const t = NOW - 3 * HOUR;
    const todaysTied = [
      day("gibs-aqua", DAY, "hr", [g("first", t, band(0, 15))]),
      day("gibs", DAY, "hr", [g("second", t, band(0, 15))]),
    ];
    for (const view of ["patch-best", "patch-latest"] as const) {
      const plan = planTile({ view, now: NOW, tile: TILE, todays: todaysTied, prevDay: [] });
      expect(plan.cells.every((c) => c?.granuleId === "first")).toBe(true);
    }
  });
});

describe("planTile — 24h window boundary", () => {
  const cover = (id: string, startMs: number) => [
    day("gibs-aqua", DAY, "hr", [g(id, startMs, band(0, 15))]),
  ];

  it("is inclusive at exactly now − 24h", () => {
    const plan = planTile({ view: "patch-best", now: NOW, tile: TILE, todays: cover("edge", NOW - DAY_MS), prevDay: [] });
    expect(plan.cells.every((c) => c?.granuleId === "edge")).toBe(true);
    expect(plan.stale).toBe(false);
  });

  it("drops a candidate 1 ms past the window", () => {
    const plan = planTile({ view: "patch-best", now: NOW, tile: TILE, todays: cover("stale-edge", NOW - DAY_MS - 1), prevDay: [] });
    expect(plan.cells.every((c) => c === null)).toBe(true);
    expect(plan.fallback).toBeNull();
    expect(plan.stale).toBe(false);
  });

  it("is inclusive at exactly now and never lets clock skew win", () => {
    const ok = planTile({ view: "patch-best", now: NOW, tile: TILE, todays: cover("now", NOW), prevDay: [] });
    expect(ok.cells.every((c) => c?.granuleId === "now")).toBe(true);

    const skew = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: cover("future", NOW + 1),
      prevDay: [],
      stale: [day("gibs-noaa20", PREV, "lr", [])],
    });
    expect(skew.cells.every((c) => c === null)).toBe(true);
    expect(skew.fallback?.granuleId).toBeUndefined(); // stale day-level pick, never the skew granule
    expect(skew.fallback?.source).toBe("gibs-noaa20");
  });
});

describe("planTile — prevDay fallback", () => {
  // Window strips cover cells 0–7 only; PREV (a whole-tile index-null proxy
  // whose nominal 23:59 is NEWER than the window candidates) covers all.
  const W = g("w", NOW - 20 * HOUR, band(0, 7)); // 2026-12-19 22:00 — in window
  const todays = [day("gibs-aqua", DAY, "hr", [W])];
  const prevDay = [day("gibs", PREV, "hr", null)];

  it("fills only the cells the window leaves empty, even when the prevDay candidate is nominally newer", () => {
    const plan = planTile({ view: "patch-latest", now: NOW, tile: TILE, todays, prevDay });
    for (let c = 0; c <= 7; c++) {
      expect(plan.cells[c]).toEqual(paintOf("w", NOW - 20 * HOUR, "gibs-aqua"));
    }
    for (let c = 8; c < 16; c++) {
      expect(plan.cells[c]).toEqual({ source: "gibs", date: PREV, startMs: PREV_PROXY_AT });
    }
    expect(plan.stale).toBe(false);
    expect(plan.fallback).toBeNull();
  });

  it("keeps the tier order unchanged inside prevDay (HR before LR)", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [],
      prevDay: [
        day("gibs-noaa20", PREV, "lr", [g("plr", PREV_START + 20 * HOUR, band(0, 15))]),
        day("gibs", PREV, "hr", [g("phr", PREV_START + 2 * HOUR, band(0, 7))]),
      ],
    });
    for (let r = 0; r < 16; r++) {
      expectRow(plan.cells, r, Array.from({ length: 16 }, (_, c) => (c <= 7 ? "phr" : "plr")));
    }
  });

  it("prefers a window LR over a prevDay HR in patch-best (phase order IS the comparator)", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [day("gibs-noaa20", DAY, "lr", [g("wlr", NOW - HOUR, band(0, 15))])],
      prevDay: [day("gibs", PREV, "hr", [g("phr", PREV_START + HOUR, band(0, 15))])],
    });
    expect(plan.cells.every((c) => c?.granuleId === "wlr")).toBe(true);
  });

  it("applies the skew ceiling in prevDay too", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [],
      prevDay: [day("gibs", PREV, "hr", [g("future-prev", NOW + 5_000, band(0, 15))])],
    });
    expect(plan.cells.every((c) => c === null)).toBe(true);
  });
});

describe("planTile — stale set", () => {
  const hole = [day("gibs-aqua", DAY, "hr", [g("half", NOW - HOUR, band(0, 7))])];

  it("supplies the whole-tile fallback when the set leaves holes, marking stale", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: hole,
      prevDay: [],
      stale: [day("gibs", "2026-12-17", "lr", [])],
    });
    expectRow(plan.cells, 0, [...Array(8).fill("half"), ...Array(8).fill(null)]);
    expect(plan.stale).toBe(true);
    expect(plan.fallback).toEqual({
      source: "gibs",
      date: "2026-12-17",
      startMs: Date.parse("2026-12-17T00:00:00.000Z") + DAY_MS - 60_000,
    });
  });

  it("picks by (tier desc, latest day), not freshness of view", () => {
    const stale = [
      day("gibs-noaa20", "2026-12-18", "lr", []),
      day("gibs-aqua", "2026-12-16", "hr", []),
    ];
    for (const view of ["patch-best", "patch-latest"] as const) {
      const plan = planTile({ view, now: NOW, tile: TILE, todays: [], prevDay: [], stale });
      expect(plan.fallback).toEqual({
        source: "gibs-aqua",
        date: "2026-12-16",
        startMs: Date.parse("2026-12-16T00:00:00.000Z") + DAY_MS - 60_000,
      });
    }
  });

  it("breaks stale day ties by array order and ignores unusable/garbage entries", () => {
    const stale = [
      day("gibs", "2026-12-16", "hr", []),
      day("gibs-aqua", "2026-12-16", "hr", []),
      day("gibs-noaa20", "2026-12-15", "lr", [], false),
      day("gibs", "not-a-date", "hr", []),
    ];
    const plan = planTile({ view: "patch-latest", now: NOW, tile: TILE, todays: [], prevDay: [], stale });
    expect(plan.fallback?.source).toBe("gibs");
    expect(plan.fallback?.date).toBe("2026-12-16");
  });

  it("never invents staleness: an empty set leaves honest nulls and stale=false", () => {
    const plan = planTile({ view: "patch-best", now: NOW, tile: TILE, todays: hole, prevDay: [] });
    expect(plan.fallback).toBeNull();
    expect(plan.stale).toBe(false);
    expect(plan.cells.filter((c) => c === null)).toHaveLength(128);
  });

  it("ignores the stale set entirely on a fully-covered tile", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [day("gibs-aqua", DAY, "hr", [g("all", NOW - HOUR, band(0, 15))])],
      prevDay: [],
      stale: [day("gibs", "2026-12-15", "lr", [])],
    });
    expect(plan.stale).toBe(false);
    expect(plan.fallback).toBeNull();
  });
});

describe("planTile — whole-composite proxy (index down)", () => {
  it("treats a usable index-null sensor-day as covering everything at 23:59", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [day("gibs", DAY, "hr", null)],
      prevDay: [],
    });
    expect(plan.cells.every((c) => c?.source === "gibs" && c.date === DAY && c.startMs === PROXY_AT)).toBe(true);
    expect(plan.cells.every((c) => !("granuleId" in (c as Paint)))).toBe(true);
    expect(plan.stale).toBe(false);
  });

  it("beats same-day real granules by its nominal 23:59 (composite rides the whole day)", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [
        day("gibs-aqua", DAY, "hr", [g("real", NOW - HOUR, band(0, 7))]),
        day("gibs", DAY, "hr", null),
      ],
      prevDay: [],
    });
    expect(plan.cells.every((c) => c?.source === "gibs" && c.startMs === PROXY_AT)).toBe(true);
  });

  it("loses to real HR in patch-best but fills the HR hole in patch-latest", () => {
    const todays = [
      day("gibs-aqua", DAY, "hr", [g("hr-half", NOW - HOUR, band(0, 7))]),
      day("gibs-noaa20", DAY, "lr", null),
    ];
    const best = planTile({ view: "patch-best", now: NOW, tile: TILE, todays, prevDay: [] });
    expectRow(best.cells, 0, [...Array(8).fill("hr-half"), ...Array(8).fill(null)]);
    // The LR proxy fills 8–15 (it covers everything; the HR phase failed there).
    for (let c = 8; c < 16; c++) {
      expect(best.cells[c]).toEqual({ source: "gibs-noaa20", date: DAY, startMs: PROXY_AT });
    }
    const latest = planTile({ view: "patch-latest", now: NOW, tile: TILE, todays, prevDay: [] });
    // Proxy nominal 23:59 beats the 17:00 HR granule everywhere.
    expect(latest.cells.every((c) => c?.source === "gibs-noaa20")).toBe(true);
  });

  it("honours the window floor for stale-dated proxies and the usable flag everywhere", () => {
    const oldProxy = planTile({
      view: "patch-latest",
      now: NOW,
      tile: TILE,
      todays: [day("gibs", "2026-12-18", "hr", null)],
      prevDay: [],
    });
    expect(oldProxy.cells.every((c) => c === null)).toBe(true);

    const unusable = planTile({
      view: "patch-latest",
      now: NOW,
      tile: TILE,
      todays: [
        day("gibs", DAY, "hr", [g("covered", NOW - HOUR, band(0, 15))], false),
        day("gibs-aqua", DAY, "hr", null, false),
      ],
      prevDay: [],
    });
    expect(unusable.cells.every((c) => c === null)).toBe(true);
    expect(unusable.stale).toBe(false);
  });

  it("refuses a future-dated proxy day in both passes (skew ceiling)", () => {
    // now = 2026-12-20 18:00Z: its nominal 23:59 is ahead of the clock AND
    // its day starts after now — future-dated garbage must win 0 cells.
    const FUTURE = "2026-12-21";
    const win = planTile({
      view: "patch-latest",
      now: NOW,
      tile: TILE,
      todays: [day("gibs-aqua", FUTURE, "hr", null)],
      prevDay: [],
    });
    expect(win.cells.every((c) => c === null)).toBe(true);
    expect(win.stale).toBe(false);

    // prevDay pass (no window floor there): a future-day proxy must not even
    // fill the hole the window granules leave.
    const prior = planTile({
      view: "patch-best",
      now: NOW,
      tile: TILE,
      todays: [day("gibs-aqua", DAY, "hr", [g("w", NOW - HOUR, band(0, 7))])],
      prevDay: [day("gibs", FUTURE, "hr", null)],
    });
    expectRow(prior.cells, 0, [...Array(8).fill("w"), ...Array(8).fill(null)]);
    expect(prior.stale).toBe(false);
  });
});

describe("planTile — dateline ruling", () => {
  // Ruling: a granule polygon stored across ±180 (raw longitudes on both
  // sides) is unwrapped east over the dateline before testing; block centers
  // are then unwrapped into the polygon's longitude window. This covers both
  // a tile abutting 180 and a wrapped tile whose centers exceed 180.
  const HR_START = NOW - 3 * HOUR;

  it("covers the far cells of the x15 tile from a straddler stored on both sides", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: { z: 4, x: 15, y: 7 },
      todays: [
        day("gibs-noaa20", DAY, "lr", [
          g("straddle", HR_START, box(178, -178, -1, 30)), // 178°E → 178°W across 180
        ]),
      ],
      prevDay: [],
    });
    // Cell centers > 178: only column 15 (center 179.297).
    for (let r = 0; r < 16; r++) {
      expectRow(plan.cells, r, [...Array(15).fill(null), "straddle"]);
    }
    expect(plan.fallback).toBeNull();
  });

  it("covers the wrapped x16 tile (centers beyond 180) from a polygon stored west of it", () => {
    const plan = planTile({
      view: "patch-best",
      now: NOW,
      tile: { z: 4, x: 16, y: 7 }, // lon [180, 202.5] unwrapped
      todays: [
        day("gibs-noaa20", DAY, "lr", [g("west-side", HR_START, box(-179.5, -175, -1, 30))]),
      ],
      prevDay: [],
    });
    // Unwrapped: [180.5, 185] → columns 0–3 (centers 180.70…184.92).
    for (let r = 0; r < 16; r++) {
      expectRow(plan.cells, r, [...Array(4).fill("west-side"), ...Array(12).fill(null)]);
    }
  });
});

describe("planTile — invariants on the randomized 4×4 grid", () => {
  // Deterministic PRNG (mulberry32) with a fixed seed — the randomized case
  // must reproduce cell-for-cell on every run.
  const SEED = 0x5eed_27b9;
  const mulberry32 = (seed: number) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // Hand-checked truth: the tile splits into 4×4 quadrants, one granule each;
  // every plan cell (16×16) sits wholly inside one quadrant, so the expected
  // winner is quadrant (c >> 2, r >> 2).
  const latAt = (t: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * t))) * 180) / Math.PI;
  const tFrac = (f: number) => (1 + f) / 4; // z2 y1 → global Mercator fraction
  const quadrantBox = (qc: number, qr: number) =>
    box(-90 + qc * 22.5, -90 + (qc + 1) * 22.5, latAt(tFrac(qr / 4)), latAt(tFrac((qr + 1) / 4)));

  const quadGranules = Array.from({ length: 16 }, (_, i) => {
    const qc = i % 4;
    const qr = (i / 4) | 0;
    return g(`q${qc}${qr}`, NOW - (i + 1) * 60_000, quadrantBox(qc, qr));
  });
  const quadPlan = planTile({
    view: "patch-best",
    now: NOW,
    tile: { z: 2, x: 1, y: 1 },
    todays: [day("gibs-aqua", DAY, "hr", quadGranules)],
    prevDay: [],
  });
  const expectedId = (r: number, c: number) => `q${c >> 2}${r >> 2}`;

  it("fills every cell with its quadrant winner", () => {
    for (let r = 0; r < 16; r++) {
      expectRow(quadPlan.cells, r, Array.from({ length: 16 }, (_, c) => expectedId(r, c)));
    }
    expect(quadPlan.stale).toBe(false);
  });

  it("keeps every one of 10k seeded random points inside its winning region", () => {
    const rnd = mulberry32(SEED);
    for (let i = 0; i < 10_000; i++) {
      const lon = -90 + rnd() * 90;
      const f = rnd(); // Mercator fraction [0,1) — uniform per cell row
      const lat = latAt(tFrac(f));
      const c = Math.min(15, Math.floor(((lon + 90) / 90) * 16));
      const r = Math.min(15, Math.floor(f * 16));
      const cell = quadPlan.cells[r * 16 + c];
      expect(cell?.granuleId).toBe(expectedId(r, c));
      const qc = c >> 2;
      const qr = r >> 2;
      expect(pointInPolygon(lon, lat, quadrantBox(qc, qr))).toBe(true);
    }
  });

  it("never downgrade-overwrites: an HR candidate always beats every LR, the winner is the freshest in its winning class", () => {
    const A = g("A", NOW - 2 * HOUR, band(0, 7)); // HR
    const B = g("B", NOW - 5 * HOUR, band(5, 11)); // HR
    const C = g("C", NOW - 1 * HOUR, band(6, 15)); // LR, freshest overall
    const todays = [
      day("gibs-aqua", DAY, "hr", [A]),
      day("gibs", DAY, "hr", [B]),
      day("gibs-noaa20", DAY, "lr", [C]),
    ];
    const plan = planTile({ view: "patch-best", now: NOW, tile: TILE, todays, prevDay: [] });
    for (let c = 0; c < 16; c++) {
      const lon = lonAt(c); // lat 10 sits inside the tile and every band
      const hr = [A, B].filter((s) => pointInPolygon(lon, 10, s.polygon));
      const winner = plan.cells[c];
      expect(winner).not.toBeNull();
      if (hr.length > 0) {
        // No LR (however fresh) overwrites a section an HR covers…
        expect(winner?.source === "gibs" || winner?.source === "gibs-aqua").toBe(true);
        // …and the HR winner is the freshest covering HR candidate.
        expect(winner?.startMs).toBe(Math.max(...hr.map((s) => s.startMs)));
      } else {
        expect(winner?.granuleId).toBe("C");
      }
    }
  });
});

describe("pointInPolygon", () => {
  const square = box(0, 1, 0, 1);
  const squareOpen = [0, 0, 1, 0, 1, 1, 0, 1];

  it("is inclusive on edges and vertices", () => {
    expect(pointInPolygon(0.5, 0.5, square)).toBe(true);
    expect(pointInPolygon(0.5, 0, square)).toBe(true); // edge
    expect(pointInPolygon(0, 0, square)).toBe(true); // vertex
    expect(pointInPolygon(1, 1, square)).toBe(true); // vertex
    expect(pointInPolygon(0.5, 0.5, squareOpen)).toBe(true); // closed and open agree
  });

  it("rejects outside and degenerate inputs", () => {
    expect(pointInPolygon(-1e-4, 0.5, square)).toBe(false);
    expect(pointInPolygon(1.5, 0.5, square)).toBe(false);
    expect(pointInPolygon(0.5, 2, square)).toBe(false);
    expect(pointInPolygon(0.5, 0.5, [])).toBe(false);
    expect(pointInPolygon(0.5, 0.5, [1, 1])).toBe(false);
    expect(pointInPolygon(0.5, 0.5, [1, 1, 2, 2])).toBe(false);
    expect(pointInPolygon(0.5, 0.5, [1, 2, 3])).toBe(false); // odd length
  });

  it("handles a triangle with a vertex on the scan line", () => {
    const tri = [0, 0, 2, 0, 1, 1.5, 0, 0];
    expect(pointInPolygon(1, 0.5, tri)).toBe(true);
    expect(pointInPolygon(0.1, 1.4, tri)).toBe(false);
    expect(pointInPolygon(1, 1.5, tri)).toBe(true); // vertex itself
  });

  it("is pure planar — a raw straddler reads as a whole-world box (the coverage pass unwraps first)", () => {
    // This is the documented raw behaviour: planTile's coverage path never
    // hands this shape to pointInPolygon unnormalized.
    expect(pointInPolygon(0, 0, box(178, -178, -5, 5))).toBe(true);
  });
});

describe("tileLonLat", () => {
  it("matches the standard slippy XYZ formulas", () => {
    const z0 = tileLonLat(0, 0, 0);
    expect(z0.west).toBe(-180);
    expect(z0.east).toBe(180);
    expect(z0.north).toBeCloseTo(85.0511287798, 6);
    expect(z0.south).toBeCloseTo(-85.0511287798, 6);

    const a = tileLonLat(2, 1, 1);
    expect(a.west).toBe(-90);
    expect(a.east).toBe(0);
    expect(a.north).toBeCloseTo(66.51326044, 6);
    expect(a.south).toBeCloseTo(0, 6);

    const b = tileLonLat(4, 15, 7);
    expect(b.west).toBeCloseTo(157.5, 9);
    expect(b.east).toBeCloseTo(180, 9);
    expect(b.south).toBe(0);
  });

  it("does not wrap x — wrapped tiles carry lon beyond 180 (the dateline ruling's input)", () => {
    const w = tileLonLat(4, 16, 8);
    expect(w.west).toBeCloseTo(180, 9);
    expect(w.east).toBeCloseTo(202.5, 9);
  });
});

describe("clipPolygon (Sutherland–Hodgman, tile-local coords)", () => {
  const clip = (poly: number[]) => clipPolygon(poly, 0, 0, 1, 1);

  const area = (poly: number[]): number => {
    let sum = 0;
    const n = poly.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      sum += poly[2 * i] * poly[2 * j + 1] - poly[2 * j] * poly[2 * i + 1];
    }
    return Math.abs(sum) / 2;
  };

  it("returns [] for empty intersections, garbage polygons and degenerate rects", () => {
    expect(clip(box(2, 3, 2, 3))).toEqual([]);
    expect(clip([])).toEqual([]);
    expect(clip([1, 2, 3])).toEqual([]); // odd length
    expect(clip([1, 2, 3, 4])).toEqual([]); // 2 points — not a polygon
    expect(clip(box(0.25, 0.75, 0.25, 0.75).slice(0, 2))).toEqual([]); // 1 point
    expect(clipPolygon(box(0, 1, 0, 1), 1, 0, 0, 1)).toEqual([]); // minX > maxX
  });

  it("passes a contained polygon through unchanged and a container down to the rect", () => {
    const inner = box(0.25, 0.75, 0.25, 0.75);
    expect(area(clip(inner))).toBeCloseTo(0.25, 9);
    expect(clip(inner)).toHaveLength(8); // 4 vertices, unclosed output
    const container = box(-1, 2, -1, 2);
    expect(area(clip(container))).toBeCloseTo(1, 9);
  });

  it("clips partial overlaps exactly (convex clip is exact)", () => {
    expect(area(clip(box(0.5, 1.5, 0.5, 1.5)))).toBeCloseTo(0.25, 9);
    expect(area(clip(box(-0.5, 0.5, -0.5, 0.5)))).toBeCloseTo(0.25, 9);
    // Triangle (0,0)(1.5,0)(0,1.5): unit square minus the 0.5×0.5 corner cut.
    expect(area(clip([0, 0, 1.5, 0, 0, 1.5]))).toBeCloseTo(0.875, 9);
  });

  it("treats edge-touching as a zero-area clip, never garbage", () => {
    expect(area(clip(box(1, 3, 0, 1)))).toBeCloseTo(0, 9);
  });

  it("survives degenerate (line/point-on-loop) inputs", () => {
    const line = clip([0, 0, 2, 0, 0, 0]); // closed zero-height "polygon"
    expect(line.length % 2).toBe(0);
    expect(line.length).toBeLessThanOrEqual(4);
    expect(area(line)).toBeCloseTo(0, 9);
  });

  it("ignores ring closure and emits no duplicate-adjacent or closing vertex", () => {
    const closed = clip(box(0.2, 0.8, 0.2, 0.8));
    const open = clip([0.2, 0.2, 0.8, 0.2, 0.8, 0.8, 0.2, 0.8]);
    expect(open).toEqual(closed);
    for (let i = 0; i < closed.length / 2; i++) {
      const j = (i + 1) % (closed.length / 2);
      expect([closed[2 * i], closed[2 * i + 1]]).not.toEqual([closed[2 * j], closed[2 * j + 1]]);
    }
  });
});
