// Wave 27-B masked stitch compositor. The SHARP EDGE first: the plan decides
// pixel-block coverage planar/unwrap-style (a dateline straddler unwraps east
// into [minLon, minLon+360), block centers unwrap with it) with TRUE MERCATOR
// latitudes, while the paint transforms the strip polygon via
// stripToTileLocal + clipPolygon — coverage and paint MUST never diverge.
// The e2e below walks every pixel-block of both tiles adjacent to ±180 with
// a straddler fixture over a stitched (non-uniform) plan before any
// happy-path test is believed. After that: uniform plans mirror the PLAN
// WINNER's body and composite-level plans the candidate's, byte-for-byte
// (the wave's regression-safety promise — no codec runs), degrade is total
// (mirror or "none", never a throw, never a hole), and the sidecar follows
// the plan format (v:1, cells, polys, cellOf).
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bindPatchCodecs, type PatchCodecs } from "../server/patch-codecs";
import {
  buildSidecar,
  rasterize,
  type CellVerdict,
  stitchTile,
  stripToTileLocal,
  type StitchDeps,
  type StitchResult,
} from "../server/patch-composite";
import { planTile, pointInPolygon, type SensorDay } from "../server/patch-stitch";
import type { Granule, GranuleIndex, GranuleSensor } from "../server/gibs-granules.js";

const WASM = new URL("../server/patch_codecs.wasm", import.meta.url);
const codecs = (): PatchCodecs => bindPatchCodecs(readFileSync(WASM))!;

// Narrow a served outcome (mirror|stitched); throws honestly on null/none so
// a wrong-expectation test fails with a message, not a TypeError.
const win = (r: StitchResult | null): Extract<StitchResult, { body: Uint8Array }> => {
  if (r === null || r.kind === "none") throw new Error(`expected a served tile, got ${r === null ? "null" : r.kind}`);
  return r;
};

// Fixed clock: 2026-12-20 18:00 UTC (rolling window opens 2026-12-19T18:00Z).
const NOW = Date.parse("2026-12-20T18:00:00.000Z");
const DAY = "2026-12-20";
const PREV2 = "2026-12-18";
const HOUR = 3_600_000;

const g = (id: string, startMs: number, polygon: number[]): Granule => ({
  id,
  startMs,
  stopMs: startMs + 300_000,
  polygon,
});

/** Closed lon/lat ring (Granule's flat [lon,lat,…] closed form). */
const box = (w: number, e: number, s: number, n: number): number[] => [w, s, e, s, e, n, w, n, w, s];

const day = (
  source: GranuleSensor,
  date: string,
  tier: "hr" | "lr",
  granules: Granule[] | null,
  usable = true,
): SensorDay => ({ source, date, tier, usable, granules });

// ───────────────────────── SHARP EDGE: dateline e2e ─────────────────────────

// A CMR ring crossing ±180: lons stored 170…-175 (raw span 345 > 180 ⇒ the
// straddler rule unwraps it east to [170,185]). Fresher than the cover-all.
const STRADDLER = g("STR", NOW - 3 * HOUR, box(170, -175, -5, 10));
// An older LR cover-all (two granules, so neither ring wraps ±179 and trips
// the straddler rule itself): the plan's second region, so the tile STITCHES
// (a one-region plan would mirror — correct behavior, but it could not
// witness the paint).
const COVER_E = g("ALL-E", NOW - 20 * HOUR, box(90, 179.9, -85, 85));
const COVER_W = g("ALL-W", NOW - 20 * HOUR, box(-179.9, -90, -85, 85));

// The two tiles adjacent to the dateline (z2): x3 = lon [90,180], x0 = lon
// [-180,-90], both y1 = lat [40.98, 0] (mercator). Cell arithmetic (16×16,
// cell = 5.625° lon):
//   x3 cols 14-15 centers 171.56°/177.19° ∈ [170,185] → STR
//   x0 col 0 center -177.19° → +360 = 182.81° ∈ [170,185] → STR
//     (col 1 center -171.56° → 188.44° is OUTSIDE the 185° edge)
//   rows 14-15 centers ≈ 8.45°/2.83° ∈ [-5,10]; nothing else.
const T_E = { z: 2, x: 3, y: 1 };
const T_W = { z: 2, x: 0, y: 1 };
const covered = (x: number, c: number, r: number): boolean =>
  r >= 14 && (x === 3 ? c >= 14 : c === 0);

const planFor = (tile: { z: number; x: number; y: number }) =>
  planTile({
    view: "patch-latest",
    now: NOW,
    tile,
    todays: [
      day("gibs-aqua", DAY, "hr", [STRADDLER]),
      day("gibs-noaa20", DAY, "lr", [COVER_E, COVER_W]),
    ],
    prevDay: [],
  });

describe("dateline sharp edge: planar coverage ≡ tile-local paint", () => {
  it("the plan covers exactly the computed cells with STR on BOTH tiles", () => {
    for (const tile of [T_E, T_W]) {
      const plan = planFor(tile);
      for (let r = 0; r < 16; r++) {
        for (let c = 0; c < 16; c++) {
          const cell = plan.cells[r * 16 + c];
          expect(cell?.granuleId === "STR", `${tile.x}:${r},${c}`).toBe(covered(tile.x, c, r));
        }
      }
      expect(plan.stale).toBe(false);
      expect(plan.fallback).toBeNull();
    }
  });

  it("stripToTileLocal shifts the straddler into EACH tile's lon window (west-shift for x0), mercator y", () => {
    const east = stripToTileLocal(STRADDLER.polygon, T_E);
    const west = stripToTileLocal(STRADDLER.polygon, T_W);
    expect(east).not.toBeNull();
    expect(west).not.toBeNull();
    const xs = (p: number[]): number[] => p.filter((_, i) => i % 2 === 0);
    const ys = (p: number[]): number[] => p.filter((_, i) => i % 2 === 1);
    // x3: the strip [170,185] hugs the tile's east edge (runs off-tile at
    // px 270 — clip cuts it); x0: the SAME strip, shifted −360 to
    // [-190,-175], hugs that tile's west edge. A naive transform (no window
    // shift) would put x0's strip ~740 px off-tile — the divergence pinned.
    expect(Math.min(...xs(east!))).toBeCloseTo((170 - 90) / 90 * 256, 1); // 227.6
    expect(Math.max(...xs(east!))).toBeCloseTo((185 - 90) / 90 * 256, 1); // 270.2
    expect(Math.min(...xs(west!))).toBeCloseTo((-190 + 180) / 90 * 256, 1); // -28.4
    expect(Math.max(...xs(west!))).toBeCloseTo((-175 + 180) / 90 * 256, 1); // 14.2
    // Mercator (NOT linear): lat 10° → t=(1−asinh(tan10°)/π)/2 → py=227.4 on
    // y1/z2; a linear mapping would put it at 211 — 16 px of silent drift.
    expect(Math.min(...ys(west!))).toBeCloseTo(227.4, 1); // lat +10
    expect(Math.max(...ys(west!))).toBeGreaterThan(256); // lat −5 sits below the tile
  });

  it("stitchTile paints the straddler on BOTH tiles; every pixel-block's paint agrees with its plan cell", async () => {
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [STRADDLER] },
        { sensor: "gibs-noaa20", date: DAY, granules: [COVER_E, COVER_W] },
      ],
      composites: { "gibs-aqua:2026-12-20": RED, "gibs-noaa20:2026-12-20": BLUE },
    });
    for (const tile of [T_E, T_W]) {
      const res = await f.stitch("patch-latest", tile.z, tile.x, tile.y);
      expect(res, `${tile.x}`).not.toBeNull();
      expect(win(res).kind, `${tile.x}`).toBe("stitched");
      const back = codecs().decode(win(res).body)!;
      expect({ w: back.w, h: back.h }, `${tile.x}`).toEqual({ w: 256, h: 256 });
      const plan = planFor(tile);
      // Coverage ≡ paint at every pixel-block CENTER: STR cell ⟺ center px
      // came from RED. (Pixels outside the centers follow real swath
      // geometry — mask fidelity, not a divergence.)
      for (let r = 0; r < 16; r++) {
        for (let c = 0; c < 16; c++) {
          const i = ((r * 16 + 8) * 256 + (c * 16 + 8)) * 4;
          const red = back.rgba[i] > 128 && back.rgba[i + 2] < 128;
          const blue = back.rgba[i + 2] > 128 && back.rgba[i] < 128;
          expect(red || blue, `tile ${tile.x} cell ${r},${c} painted at all`).toBe(true);
          expect(red, `tile ${tile.x} cell ${r},${c}`).toBe(
            plan.cells[r * 16 + c]?.granuleId === "STR",
          );
        }
      }
      // Exact-edge pins (strip lon window → px): the unwrapped 170° boundary
      // is px 227.6 on x3; on x0 the shifted −170° boundary is px 14.2.
      const probe = (px: number, py: number): boolean => back.rgba[(py * 256 + px) * 4] > 128;
      expect(probe(232, 240)).toBe(tile.x === 3); // inside [227.6,270) only on x3
      expect(probe(8, 240)).toBe(tile.x === 0); // inside [-28.4,14.2] only on x0
      expect(probe(24, 240)).toBe(false); // x0 col 1 center (188.44°) outside
      expect(probe(216, 240)).toBe(false); // x3 col 13 center (165.9°) outside
      expect(probe(232, 208)).toBe(false); // row 13 center (lat 13.9°) outside
    }
  });

  it("pixel-center coverage agrees with the rasterized strip across ±180 at 10k points", async () => {
    // Independent-of-plan paint check: for random PIXEL CENTERS in both
    // tiles, "inside the straddler polygon (unwrapped into its own window —
    // the plan's rule)" must equal "that tile px came from the strip
    // composite". Centers, not exact points: the scanline fill's contract is
    // pixel(px) ⟺ center(px) ∈ polygon, and comparing an off-center point
    // would manufacture ≤0.5 px edge disagreements that are not bugs.
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [STRADDLER] },
        { sensor: "gibs-noaa20", date: DAY, granules: [COVER_E, COVER_W] },
      ],
      composites: { "gibs-aqua:2026-12-20": RED, "gibs-noaa20:2026-12-20": BLUE },
    });
    const ring = STRADDLER.polygon.map((v, j) => (j % 2 === 0 && v < 0 ? v + 360 : v));
    const latOf = (t: number): number => (Math.atan(Math.sinh(Math.PI * (1 - 2 * t))) * 180) / Math.PI;
    let seed = 0x9e3779b9;
    const rnd = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    };
    const dec = new Map<number, { w: number; h: number; rgba: Uint8Array }>();
    const body = new Map<number, Uint8Array>();
    for (const tile of [T_E, T_W]) {
      body.set(tile.x, win(await f.stitch("patch-latest", tile.z, tile.x, tile.y)).body);
    }
    let hits = 0;
    for (let i = 0; i < 10_000; i++) {
      const x = rnd() < 0.5 ? 3 : 0;
      const tile = x === 3 ? T_E : T_W;
      const px = Math.floor(rnd() * 256);
      const py = Math.floor(rnd() * 256);
      if (!dec.has(x)) dec.set(x, codecs().decode(body.get(x)!)!);
      const n = 2 ** tile.z;
      const lon = ((tile.x + (px + 0.5) / 256) / n) * 360 - 180;
      const lat = latOf((tile.y + (py + 0.5) / 256) / n);
      // JPEG chroma bleed at a hard RED→BLUE edge spans roughly a DCT
      // block (8 px): points whose centers sit within 8 px of the strip's
      // own px-space edges are codec territory, not coverage territory —
      // skip them (the cell-center pins in the test above own the exact-edge
      // claims).
      const rect = stripToTileLocal(STRADDLER.polygon, tile)!;
      const rxs = rect.filter((_, i) => i % 2 === 0);
      const rys = rect.filter((_, i) => i % 2 === 1);
      const cx = px + 0.5;
      const cy = py + 0.5;
      const margin = Math.min(
        Math.abs(cx - Math.min(...rxs)), Math.abs(cx - Math.max(...rxs)),
        Math.abs(cy - Math.min(...rys)), Math.abs(cy - Math.max(...rys)),
      );
      const inside = pointInPolygon(170 + (((lon - 170) % 360) + 360) % 360, lat, ring);
      if (inside) hits++;
      if (margin <= 8) continue;
      const d = dec.get(x)!;
      const red = d.rgba[(py * 256 + px) * 4] > 128;
      expect(red, `x${x} px ${px},${py} lon ${lon.toFixed(3)} lat ${lat.toFixed(3)}`).toBe(inside);
    }
    expect(hits).toBeGreaterThan(10); // the fixture actually got sampled
  });
});

// ───────────────────────── stitch harness ─────────────────────────

interface LadderEntry {
  sensor: GranuleSensor;
  date: string;
  granules: Granule[] | null;
  /** false = placeholder-refused pair: the mirror walk still tries it,
   * the plan must never paint it (default true). */
  usable?: boolean;
}

interface StitchFixture {
  ladder: LadderEntry[];
  /** The staleLadder input: the CONFIRMED-only fallback walk. Entries here
   * never go through the granule index (stale picks are day-level). */
  stale?: LadderEntry[];
  composites: Record<string, Uint8Array | null>; // "sensor:date" → body (null = 502)
  mosaics?: Record<string, Uint8Array | null>;
  codecsOn?: boolean;
  now?: number;
}

function makeStitch(fx: StitchFixture) {
  const calls: { source: string; date?: string }[] = [];
  const stats = { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 };
  const granulesBy = new Map<string, Granule[] | null>();
  for (const e of fx.ladder) granulesBy.set(`${e.sensor}:${e.date}`, e.granules);
  const deps: StitchDeps = {
    gibsLadder: () => fx.ladder.map((e) => ({ sensor: e.sensor, date: e.date, usable: e.usable !== false })),
    staleLadder: () => (fx.stale ?? []).map((e) => ({ sensor: e.sensor, date: e.date })),
    mosaicLadder: () => (fx.mosaics ? Object.keys(fx.mosaics) : []),
    fetchCandidate: async (source, date) => {
      calls.push({ source, date });
      if (date === undefined) return fx.mosaics?.[source] ?? null;
      return fx.composites[`${source}:${date}`] ?? null;
    },
    granules: {
      day: async (sensor, date) => {
        const key = `${sensor}:${date}`;
        if (!granulesBy.has(key)) throw new Error(`fixture: no granule entry for ${key}`);
        return granulesBy.get(key) ?? null;
      },
      invalidate: () => {},
      stats: () => ({ days: 0, lastError: null }),
    } satisfies GranuleIndex,
    codecs: () => (fx.codecsOn === false ? null : codecs()),
    stats,
    now: () => fx.now ?? NOW,
    log: () => {},
  };
  const stitch = (view: "patch-latest" | "patch-best", z: number, x: number, y: number): Promise<StitchResult | null> =>
    stitchTile(view, z, x, y, deps);
  return { stitch, calls, stats };
}

// Solid-color 256² jpeg composites (real codec bytes, deterministic colors),
// padded past the 2048 B placeholder class so tile()-sourced fixtures clear
// the intra-day placeholder guard (the codec decoders stop at EOI, so the
// trailing pad is inert).
const solid = (r: number, gg: number, b: number): Uint8Array => {
  const rgba = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = gg;
    rgba[i + 2] = b;
    rgba[i + 3] = 255;
  }
  const jpg = codecs().encodeRgba({ w: 256, h: 256, rgba }, 92)!;
  const out = new Uint8Array(Math.max(jpg.length, 4096));
  out.set(jpg);
  for (let i = jpg.length; i < out.length; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
};
const RED = solid(220, 30, 30);
const BLUE = solid(30, 30, 220);
const GREEN = solid(30, 200, 60);

// Right half pure black, left half noisy red — the half-published composite
// shape (real bytes one side of the swath boundary, flat black the other).
const toneRgba = (px: (x: number, y: number) => [number, number, number]): Uint8Array => {
  const rgba = new Uint8Array(256 * 256 * 4);
  for (let y = 0; y < 256; y++)
    for (let x = 0; x < 256; x++) {
      const [r, g, b] = px(x, y);
      const v = r + g + b === 0 ? 0 : ((x * 31 + y * 17) % 5) * 4;
      const i = (y * 256 + x) * 4;
      rgba[i] = Math.min(255, r + v);
      rgba[i + 1] = Math.min(255, g + v);
      rgba[i + 2] = Math.min(255, b + v);
      rgba[i + 3] = 255;
    }
  const jpg = codecs().encodeRgba({ w: 256, h: 256, rgba }, 92)!;
  const out = new Uint8Array(Math.max(jpg.length, 4096));
  out.set(jpg);
  for (let i = jpg.length; i < out.length; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
};
const HALF_BLACK = toneRgba((x) => (x < 128 ? [200, 40, 40] : [0, 0, 0]));
// Right half: 1 of every 4 rows teal, the rest pure black (black fraction
// ≈ 0.75 < 0.9) — dark-but-REAL (a twilight side, not placeholder-dark) →
// the per-cell law must still paint it.
const NIGHT_EAST = toneRgba((x, y) => {
  if (x < 128) return [180, 45, 45];
  return y % 4 === 0 ? [40, 200, 140] : [0, 0, 0];
});

const pxAt = (img: Uint8Array, px: number, py: number): [number, number, number] => {
  const d = codecs().decode(img)!;
  const i = (py * 256 + px) * 4;
  return [d.rgba[i], d.rgba[i + 1], d.rgba[i + 2]];
};
const isRed = (p: [number, number, number]): boolean => p[0] > 128 && p[2] < 128;
const isBlue = (p: [number, number, number]): boolean => p[2] > 128 && p[0] < 128;
const isGreen = (p: [number, number, number]): boolean => p[1] > 128 && p[0] < 128 && p[2] < 128;

// The strip-scenario tile from task 5: z4 x15 y7 → lon [157.5,180]. Two
// strips split at lon 168.75° = px 128.0 = the cell col 8 boundary. (Rows:
// both strips span the whole tile latitude, every row center lands in
// [-30,40], so column arithmetic is all that matters.)
const TILE = { z: 4, x: 15, y: 7 };
const WEST_STRIP = g("W", NOW - 2 * HOUR, box(150, 168.75, -30, 40)); // HR, cols 0..7
const EAST_STRIP = g("E", NOW - 5 * HOUR, box(168.75, 182, -30, 40)); // HR, cols 8..15
const FRESH_WEST_LR = g("L", NOW - 1 * HOUR, box(150, 168.75, -30, 40)); // LR, freshest, west half

// ───────────────────────── happy-path stitch ─────────────────────────

describe("stitchTile happy path", () => {
  it("two HR strips of one sensor-day stitch into one jpeg (one composite fetch)", async () => {
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] }],
      composites: { "gibs-aqua:2026-12-20": RED },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(res).not.toBeNull();
    expect(win(res).kind).toBe("stitched");
    expect(win(res).body.length).toBeGreaterThan(2048);
    expect(f.stats.stitched).toBe(1);
    expect(f.calls).toEqual([{ source: "gibs-aqua", date: DAY }]); // one body, two strips
  });

  it("per-sensor composites: HR wins everywhere in patch-best (fresher LR never fetched)", async () => {
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [FRESH_WEST_LR] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-noaa20:2026-12-20": BLUE,
      },
    });
    const res = await f.stitch("patch-best", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    // best: HR phase first → both halves RED despite the newer LR strip.
    expect(isRed(pxAt(win(res).body, 64, 128))).toBe(true);
    expect(isRed(pxAt(win(res).body, 192, 128))).toBe(true);
    expect(f.calls).toEqual([{ source: "gibs-aqua", date: DAY }]); // LR never needed
  });

  it("patch-latest obeys absolute newest: the fresher LR paints its half, the HR strip elsewhere survives", async () => {
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [FRESH_WEST_LR] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-noaa20:2026-12-20": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    // west half: L (LR, 1 h) freshest → BLUE; east half: only E covers → RED.
    expect(isBlue(pxAt(win(res).body, 64, 128))).toBe(true);
    expect(isRed(pxAt(win(res).body, 192, 128))).toBe(true);
    expect(f.stats.stitched).toBe(1);
  });

  it("no downgrade-overwrite at the seam: the interior refine never lets L spill east of its polygon", async () => {
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [FRESH_WEST_LR] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-noaa20:2026-12-20": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    // L paints AFTER E (startMs order) yet never crosses its 168.75° edge:
    expect(isBlue(pxAt(win(res).body, 120, 128))).toBe(true); // px 120 < 128: inside L
    expect(isRed(pxAt(win(res).body, 136, 128))).toBe(true); // px 136 > 128: E's, not L's
  });
});

// ───────────────────────── mirror shortcut (byte identity) ─────────────────────────

describe("mirror shortcut: byte-identity is the wave's promise", () => {
  it("one granule covering the whole tile mirrors the composite body UNTOUCHED (no codec run)", async () => {
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85));
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WHOLE] }],
      composites: { "gibs-aqua:2026-12-20": RED },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(RED)); // byte-for-byte
    expect(f.stats).toMatchObject({ mirrored: 1, stitched: 0, codecFail: 0 });
  });

  it("a composite-level candidate (index unavailable) mirrors — today's single-source path, unchanged", async () => {
    const f = makeStitch({
      ladder: [{ sensor: "gibs-noaa20", date: DAY, granules: null }],
      composites: { "gibs-noaa20:2026-12-20": BLUE },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(BLUE));
    expect(f.stats).toMatchObject({ mirrored: 1, codecFail: 0 });
  });

  it("patch-best probes the mosaic ladder FIRST and mirrors a real mosaic untouched", async () => {
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] }],
      composites: { "gibs-aqua:2026-12-20": RED },
      mosaics: { esri: null, usgs: GREEN },
    });
    const res = await f.stitch("patch-best", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(GREEN));
    expect(f.calls.slice(0, 2)).toEqual([
      { source: "esri", date: undefined },
      { source: "usgs", date: undefined },
    ]);
    expect(f.calls.some((c) => c.date !== undefined)).toBe(false); // GIBS never asked
    expect(f.stats.mirrored).toBe(1);
  });

  it("when patch-best's mosaics all fail the GIBS mask still stitches", async () => {
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] }],
      composites: { "gibs-aqua:2026-12-20": RED },
      mosaics: { esri: null, usgs: null },
    });
    const res = await f.stitch("patch-best", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
  });
});

// ───────────────────────── uniform mirror = the PLAN WINNER (finding 1) ─────────────────────────

describe("uniform mirror: the plan's winner ships, not the ladder head", () => {
  // A fresher noaa20 strip covers EVERY cell; the ladder head is aqua. The
  // spec's newest-strip policy decides per pixel-block even for a uniform
  // plan, so the mirror is the WINNER's composite. The wave-24 ladder walk
  // survives as the degrade only (next test).
  it("uniform plan won by the second ladder entry mirrors the WINNER's body (head never fetched)", async () => {
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85)); // fresher than COVER
    const COVER = g("CVR", NOW - 10 * HOUR, box(150, 185, -80, 85));
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [COVER] },
        { sensor: "gibs-noaa20", date: DAY, granules: [WHOLE] },
      ],
      composites: { "gibs-aqua:2026-12-20": RED, "gibs-noaa20:2026-12-20": BLUE },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(BLUE)); // the winner, untouched
    expect(f.calls).toEqual([{ source: "gibs-noaa20", date: DAY }]); // head never asked
    expect(f.stats).toMatchObject({ mirrored: 1, stitched: 0, codecFail: 0 });
  });

  it("uniform plan whose winner fetch fails → the wave-24 ladder mirror still serves (degrade)", async () => {
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85));
    const COVER = g("CVR", NOW - 10 * HOUR, box(150, 185, -80, 85));
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [COVER] },
        { sensor: "gibs-noaa20", date: DAY, granules: [WHOLE] },
      ],
      composites: { "gibs-aqua:2026-12-20": RED, "gibs-noaa20:2026-12-20": null }, // winner 502s
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(RED)); // head via the walk
    expect(f.calls).toEqual([
      { source: "gibs-noaa20", date: DAY }, // the winner, tried and failed
      { source: "gibs-aqua", date: DAY }, // dead-set + first-hit: the walk never re-asks the winner
    ]);
    expect(f.stats).toMatchObject({ mirrored: 1, misses: 1 });
  });

  // Finding 2: SensorDay assembly order IS patch-stitch's documented tie
  // order (publication priority gibs-aqua, gibs, gibs-noaa20 — HR tier
  // first). Exact tie at TILE z4 x15 y7: A (west half) is aqua's, B (east
  // half) exists on BOTH gibs and noaa20 at the same startMs. planTile
  // breaks the tie by array order, so gibs must win the east half — a
  // [aqua, noaa20, gibs] assembly would give the LR strip the tie.
  it("exact startMs tie: gibs beats gibs-noaa20 in patch-latest (tier-first assembly order)", async () => {
    const A_TIE = g("A", NOW - 4 * HOUR, box(150, 168.75, -30, 40));
    const B_TIE = g("B", NOW - 4 * HOUR, box(168.75, 182, -30, 40));
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [A_TIE] },
        { sensor: "gibs", date: DAY, granules: [B_TIE] },
        { sensor: "gibs-noaa20", date: DAY, granules: [B_TIE] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs:2026-12-20": GREEN,
        "gibs-noaa20:2026-12-20": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched"); // two regions (A|B), tie resolved not merged
    expect(isRed(pxAt(win(res).body, 64, 128))).toBe(true); // west half: A
    expect(isGreen(pxAt(win(res).body, 192, 128))).toBe(true); // east half: gibs's B, not noaa20's
    expect(f.calls.some((c) => c.source === "gibs-noaa20")).toBe(false);
  });

  it("a refused (usable: false) ladder pair never paints a cell (the winner is the usable pair)", async () => {
    // Finding 6: confirmation truth rides the ladder entry. The head is
    // placeholder-refused → planTile must skip it, so the single usable
    // entry covers everything (uniform) and its body mirrors.
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85));
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WHOLE], usable: false },
        { sensor: "gibs-noaa20", date: DAY, granules: [WHOLE] },
      ],
      composites: { "gibs-aqua:2026-12-20": RED, "gibs-noaa20:2026-12-20": BLUE },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(BLUE)); // no refused pair in the plan
  });

  it("a refused pair still rides the mirror walk (wave-24 proof-blind walk semantics)", async () => {
    // All pairs refused → no winner → degrade walk, which never consults
    // `usable`: the refused head answers, exactly as the wave-24 route did.
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85));
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WHOLE], usable: false },
        { sensor: "gibs-noaa20", date: DAY, granules: [WHOLE], usable: false },
      ],
      composites: { "gibs-aqua:2026-12-20": RED, "gibs-noaa20:2026-12-20": BLUE },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(RED));
    expect(f.calls).toEqual([{ source: "gibs-aqua", date: DAY }]);
  });
});

// ───────────────────────── total degrade ─────────────────────────

describe("degrade is total: never a throw, never a hole", () => {
  it("no codecs → mirror the ladder (codecFail tallied, no throw)", async () => {
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] }],
      composites: { "gibs-aqua:2026-12-20": RED },
      codecsOn: false,
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(f.stats).toMatchObject({ stitched: 0, codecFail: 1, mirrored: 1 });
  });

  it("a required composite answering null falls back to the whole-tile mirror, never a half-tile", async () => {
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [EAST_STRIP] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-noaa20:2026-12-20": null, // the LR composite is a placeholder/502
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    // The first answering ladder entry wins whole-tile (today's routeTile
    // semantics); plan said split, reality says mirror — honest, no hole.
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(RED));
  });

  it("a tile-refused composite re-plans without that day instead of mirroring (coord-local usable law, 2026-12-24)", async () => {
    // The degraded-young-day shape the stitch exists for: the newest HR day
    // paints a strip, a second window day is placeholder-refused AT THIS
    // TILE, and an older confirmed day fills the rest. Old behavior: the
    // named-composite abort mirrored the ladder winner whole-tile — the raw
    // newest-day bytes, holes and all (the user saw gibs-view holes inside
    // the patch views). New: the refused day is banned coordinate-locally
    // and the tile still STITCHES — freshest per cell + confirmed fallback.
    const farWest = g("NW", NOW - HOUR, box(150, 162, -30, 40)); // cols 0..2
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [farWest] },
        { sensor: "gibs-noaa20", date: DAY, granules: [EAST_STRIP] },
      ],
      stale: [{ sensor: "gibs-aqua", date: PREV2, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-noaa20:2026-12-20": null, // placeholder-refused at this tile
        "gibs-aqua:2026-12-18": BLUE, // confirmed day fills what survives
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    expect(win(res).stale).toBe(true);
    expect(win(res).staleDate).toBe(PREV2);
    expect(isRed(pxAt(win(res).body, 16, 128))).toBe(true); // cols 0..2: freshest
    expect(isBlue(pxAt(win(res).body, 192, 128))).toBe(true); // refused region → fallback
    expect(f.stats.stitched).toBe(1);
    expect(f.stats.mirrored).toBe(0);
    // The refused pair was asked once — the ban never re-fetches a dead key.
    expect(f.calls.filter((c) => c.source === "gibs-noaa20")).toHaveLength(1);
  });

  it("re-plan cannot ship a hole: if the re-plan leaves no fallback, the ladder mirror still answers", async () => {
    // Same refused newest day, but NO confirmed fallback day: after the ban
    // the uncovered cells have nothing behind them, so rasterize refuses and
    // the degrade walk serves the first answering ladder body whole-tile —
    // the exact wave-24 byte for this tile (the refused head is skipped
    // dead-on-arrival, never re-fetched).
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [EAST_STRIP] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": null, // refused
        "gibs-noaa20:2026-12-20": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(BLUE));
    expect(f.calls.filter((c) => c.source === "gibs-aqua")).toHaveLength(1);
  });

  it("undecodable composite bytes → codecFail + mirror the first answering candidate, no throw", async () => {
    const garbage = new Uint8Array([0xff, 0xd8, 1, 2, 3, 4, 5, 6]);
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [EAST_STRIP] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": garbage,
        "gibs-noaa20:2026-12-20": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(garbage)); // routeTile would serve this too
    expect(f.stats.codecFail).toBe(1);
  });

  it("the whole ladder failing answers 'none' (caller 502s) and never throws", async () => {
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [EAST_STRIP] },
      ],
      composites: { "gibs-aqua:2026-12-20": null, "gibs-noaa20:2026-12-20": null },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(res).toEqual({ kind: "none" });
    expect(f.stats.misses).toBe(2);
  });

  it("dead young days cannot starve the confirmed fallback behind the fetch cap (the black-column class, 2026-12-25)", async () => {
    // The Christmas black-column shape: every young rung is dead AT THIS
    // COORD (re-plan rounds name them one by one, the degrade walk re-walks
    // the rest), so the wave-24 STITCH_FETCH_CAP is spent before the walk
    // reaches the confirmed stale day — the tile answered 502 while its
    // neighbors painted. Exactly one fetch beyond the cap is reserved for
    // the proven day: an honest stale tile beats a hole. (No stale entry →
    // 'none' above proves the reserve never conjures a day that does not
    // exist.)
    const prev = "2026-12-19";
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: null },
        { sensor: "gibs-noaa20", date: DAY, granules: null },
        { sensor: "gibs", date: DAY, granules: null },
        { sensor: "gibs-aqua", date: prev, granules: null },
        { sensor: "gibs-noaa20", date: prev, granules: null },
        { sensor: "gibs", date: prev, granules: null },
      ],
      stale: [{ sensor: "gibs-aqua", date: PREV2, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": null,
        "gibs-noaa20:2026-12-20": null,
        "gibs:2026-12-20": null,
        "gibs-aqua:2026-12-19": null,
        "gibs-noaa20:2026-12-19": null,
        "gibs:2026-12-19": null,
        "gibs-aqua:2026-12-18": BLUE, // confirmed, only reachable past the cap
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(win(res).stale).toBe(true);
    expect(win(res).staleDate).toBe(PREV2);
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(BLUE));
    expect(f.stats.attempts).toBe(7); // 6 cap + the one reserved fetch
  });

  it("a granules index that THROWS degrades to composite-level (null), not a failure", async () => {
    const deps: StitchDeps = {
      gibsLadder: () => [{ sensor: "gibs-aqua", date: DAY, usable: true }],
      staleLadder: () => [],
      mosaicLadder: () => [],
      fetchCandidate: async () => RED,
      granules: {
        day: async () => {
          throw new Error("cmr down");
        },
        invalidate: () => {},
        stats: () => ({ days: 0, lastError: "cmr down" }),
      },
      codecs: () => codecs(),
      stats: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
      now: () => NOW,
      log: () => {},
    };
    const res = await stitchTile("patch-latest", TILE.z, TILE.x, TILE.y, deps);
    expect(win(res).kind).toBe("mirror");
  });

  it("a throwing fetchCandidate never propagates", async () => {
    const deps: StitchDeps = {
      gibsLadder: () => [{ sensor: "gibs-aqua", date: DAY, usable: true }],
      staleLadder: () => [],
      mosaicLadder: () => [],
      fetchCandidate: async () => {
        throw new Error("socket died");
      },
      granules: { day: async () => null, invalidate: () => {}, stats: () => ({ days: 0, lastError: null }) },
      codecs: () => codecs(),
      stats: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
      now: () => NOW,
      log: () => {},
    };
    await expect(stitchTile("patch-latest", TILE.z, TILE.x, TILE.y, deps)).resolves.toEqual({ kind: "none" });
  });
});

// ───────────────────────── fallback + staleness ─────────────────────────

describe("stale fallback", () => {
  it("cells outside every window day paint the fallback composite and flip stale + staleDate", async () => {
    const farWest = g("NW", NOW - HOUR, box(150, 162, -30, 40)); // covers cols 0..2 only
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [farWest] }],
      stale: [{ sensor: "gibs-aqua", date: PREV2, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-aqua:2026-12-18": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    expect(win(res).stale).toBe(true);
    expect(win(res).staleDate).toBe(PREV2);
    expect(isRed(pxAt(win(res).body, 16, 128))).toBe(true); // covered by NW
    expect(isBlue(pxAt(win(res).body, 112, 128))).toBe(true); // col 7 uncovered → fallback
    expect(isBlue(pxAt(win(res).body, 192, 128))).toBe(true);
  });

  it("a failing fallback composite → whole-tile mirror (M2 closed: no hole ships)", async () => {
    const farWest = g("NW", NOW - HOUR, box(150, 162, -30, 40));
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [farWest] }],
      stale: [{ sensor: "gibs-aqua", date: PREV2, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-aqua:2026-12-18": null, // stale day 502s
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(RED));
  });

  it("stale set: a CONFIRMED day-5 composite is reachable; unconfirmed day-2 is not (findings 3+6)", async () => {
    // The same tile+strip geometry as the stale test above: farWest covers
    // cols 0..2, the rest needs the fallback. The mirror ladder (wave-24's
    // d0..d3) carries NO confirmed day-5 pair — the stale set is reached
    // through its own ≤7 d confirmed-only walk, not through the ladder.
    // Day-2 (prev-1) joins the mirror ladder UNCONFIRMED (it is neither
    // today nor yesterday, and unconfirmed → the ladder excludes it — the
    // wave-24 proof law); if it leaked into the stale set it would beat
    // day-5 on freshness and this tile would 502 the fallback (RED).
    const farWest = g("NW", NOW - HOUR, box(150, 162, -30, 40));
    const D5 = "2026-12-15"; // 5 days back, probe-confirmed
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [farWest] }],
      stale: [{ sensor: "gibs-aqua", date: D5, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": RED,
        "gibs-aqua:2026-12-15": GREEN,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    expect(win(res).stale).toBe(true);
    expect(win(res).staleDate).toBe(D5);
    expect(isGreen(pxAt(win(res).body, 192, 128))).toBe(true); // day-5 fallback paints
    // The unconfirmed day-2 was never even fetched (absent from the stale
    // walk by construction; RED-2 guards the boundary at tilecache level).
    expect(f.calls.some((c) => c.date === "2026-12-19" && c.source === "gibs-aqua")).toBe(false);
  });
});

// ───────────────────────── provenance sidecar ─────────────────────────

describe("buildSidecar (plan format v:1)", () => {
  const plan2 = planTile({
    view: "patch-latest",
    now: NOW,
    tile: TILE,
    todays: [day("gibs-aqua", DAY, "hr", [WEST_STRIP, EAST_STRIP])],
    prevDay: [],
  });
  const regions = [
    ...plan2.cells.filter((c): c is NonNullable<typeof c> => c !== null),
  ];
  const uniq = new Map<string, (typeof regions)[number]>();
  for (const p of regions) uniq.set(`${p.source}|${p.date}|${p.granuleId ?? ""}`, p);
  const regionList = [...uniq.values()];
  const polys = () =>
    new Map([
      ["W", WEST_STRIP.polygon],
      ["E", EAST_STRIP.polygon],
    ]);

  it("v:1, tile, regions with granuleId+startMs, normalized polys, cellOf per 16×16 block", () => {
    const doc = JSON.parse(
      buildSidecar({ tile: TILE,
        view: "patch-latest",
        z: TILE.z,
        x: TILE.x,
        y: TILE.y,
        plan: plan2,
        regions: regionList,
        granulePolys: polys(),
      }),
    );
    expect(doc.v).toBe(1);
    expect(doc.view).toBe("patch-latest");
    expect(doc.tile).toEqual([4, 15, 7]);
    expect(doc.stale).toBe(false);
    expect(doc.cells.length).toBe(2);
    expect(doc.cells.map((c: { granuleId: string }) => c.granuleId).sort()).toEqual(["E", "W"]);
    expect(doc.cells[0].source).toBe("gibs-aqua");
    expect(doc.cells[0].date).toBe(DAY);
    expect(doc.cells[0].startMs).toBe(WEST_STRIP.startMs);
    // cellOf: one entry per 16×16 planning block, region index or -1.
    expect(doc.cellOf.length).toBe(256);
    expect([...new Set(doc.cellOf)].sort()).toEqual([0, 1]);
    // The W|E seam is the col-8 edge of EVERY row (row-major cells).
    for (let r = 0; r < 16; r++) {
      expect(doc.cellOf[r * 16 + 7]).toBe(0); // W owns cols 0..7
      expect(doc.cellOf[r * 16 + 8]).toBe(1); // E owns cols 8..15
    }
    expect(doc.polys.length).toBe(2);
    for (const poly of doc.polys) {
      expect(poly.length % 2).toBe(0);
      // Normalized tile-local px/256, UNCUT: a swath taller than the tile
      // legitimately reaches far outside [0,1] (clip happens at paint).
      for (const v of poly) expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("holes map to -1 when there is no fallback, and to the fallback region when there is", () => {
    const tiny = g("T", NOW - 10 * HOUR, box(157.5, 158.7, -30, 40)); // col 0-ish only
    const bare = planTile({
      view: "patch-latest",
      now: NOW,
      tile: TILE,
      todays: [day("gibs-aqua", DAY, "hr", [tiny])],
      prevDay: [],
    });
    const rT = bare.cells.find((c) => c !== null)!;
    const docBare = JSON.parse(
      buildSidecar({ tile: TILE,
        view: "patch-latest",
        z: 4,
        x: 15,
        y: 7,
        plan: bare,
        regions: [rT],
        granulePolys: new Map([["T", tiny.polygon]]),
      }),
    );
    expect(docBare.cellOf.filter((v: number) => v === -1).length).toBeGreaterThan(200);
    expect(docBare.cellOf.some((v: number) => v === 0)).toBe(true);
  });

  it("hard-caps: polys drop first, then cells/cellOf — v, tile, stale survive", () => {
    const doc = JSON.parse(
      buildSidecar({ tile: TILE,
        view: "patch-latest",
        z: 4,
        x: 15,
        y: 7,
        plan: plan2,
        regions: regionList,
        granulePolys: polys(),
        maxBytes: 300,
      }),
    );
    expect(doc.v).toBe(1);
    expect(doc.polys).toEqual([]); // geometry dropped first
    expect(doc.cells).toBeNull();
    expect(doc.cellOf).toBeNull();
    expect(JSON.stringify(doc).length).toBeLessThanOrEqual(300);
    expect(doc.tile).toEqual([4, 15, 7]);
  });
});

// ───────────────────────── router wiring (createTileCache + setStitchDeps) ─────────────────────────

import { createTileCache, defaultSources, type TileCache } from "../server/tilecache.js";

describe("router wiring: routeTile stitches when deps are wired", () => {
  const wireDirs: string[] = [];
  afterEach(async () => {
    while (wireDirs.length > 0) await rm(wireDirs.pop()!, { recursive: true, force: true });
  });
  async function wiringCache(stubUrl: (url: string) => { ok: boolean; body?: Uint8Array; status?: number }) {
    const dir = await mkdtemp(join(tmpdir(), "radar-stitch-wire-"));
    wireDirs.push(dir);
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      const u = String(input);
      urls.push(u);
      const a = stubUrl(u);
      return {
        ok: a.ok,
        status: a.status ?? (a.ok ? 200 : 502),
        headers: { get: () => "image/jpeg" },
        arrayBuffer: async () => (a.body ?? new Uint8Array()).buffer as ArrayBuffer,
      };
    }) as unknown as typeof fetch;
    const cache: TileCache = createTileCache({
      dir,
      sources: defaultSources("k"),
      fetchImpl,
      maxBytes: 8_000_000,
      now: () => NOW,
    });
    await cache.init();
    return { cache, urls, dir };
  }
  const granuleStub = (lists: Record<string, Granule[] | null>): GranuleIndex => ({
    day: async (sensor, date) => {
      const key = `${sensor}:${date}`;
      if (!(key in lists)) throw new Error(`fixture: no entry for ${key}`);
      return lists[key] ?? null;
    },
    invalidate: () => {},
    stats: () => ({ days: 0, lastError: null }),
  });
  const wire = (cache: TileCache, lists: Record<string, Granule[] | null>) =>
    cache.setStitchDeps({ granules: granuleStub(lists), codecs: () => codecs() });

  it("stitches: patch-latest answers a fresh composed body and stores it under the patch key", async () => {
    const { cache, urls } = await wiringCache((u) =>
      u.includes("MODIS_Aqua") ? { ok: true, body: RED } : { ok: false, status: 404 },
    );
    wire(cache, {
      "gibs-aqua:2026-12-20": [WEST_STRIP, EAST_STRIP],
      "gibs-noaa20:2026-12-20": [],
      "gibs:2026-12-20": [],
      "gibs-aqua:2026-12-19": null,
      "gibs-noaa20:2026-12-19": null,
      "gibs:2026-12-19": null,
    });
    const r = await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    expect(r.status).toBe(200);
    const body = (r as { body: Buffer }).body;
    // Fresh composition: the candidate's exact bytes are NOT what ships…
    expect(Buffer.compare(body, Buffer.from(RED))).not.toBe(0);
    // …but it decodes to a real 256² tile, and the candidate was fetched once.
    expect(codecs().decode(new Uint8Array(body))!.w).toBe(256);
    expect(urls.filter((u) => u.includes("MODIS_Aqua"))).toHaveLength(1);
    expect(cache.status().routes.stitched).toBe(1);
    // Stored under the patch key: a second request is a disk hit (no fetch).
    const r2 = await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    expect(r2.status).toBe(200);
    expect(Buffer.compare((r2 as { body: Buffer }).body, body)).toBe(0);
    expect(urls.filter((u) => u.includes("MODIS_Aqua"))).toHaveLength(1);
  });

  it("mirror byte-identity end-to-end: stitched-dep cache and plain cache ship the SAME patch bytes", async () => {
    // Uniform plan (one granule covering everything) — the wave's promise:
    // with stitching wired, the patch tile is byte-identical to the exact
    // body the pre-wave-27 route ships.
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85));
    const lists: Record<string, Granule[] | null> = {
      "gibs-aqua:2026-12-20": [WHOLE],
      "gibs-noaa20:2026-12-20": null,
      "gibs:2026-12-20": null,
      "gibs-aqua:2026-12-19": null,
      "gibs-noaa20:2026-12-19": null,
      "gibs:2026-12-19": null,
    };
    const stub = (u: string) => (u.includes("MODIS_Aqua") ? { ok: true, body: RED } : { ok: false, status: 404 });
    const wired = await wiringCache(stub);
    wire(wired.cache, lists);
    const plain = await wiringCache(stub); // never setStitchDeps: wave-24 route
    const a = await wired.cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    const b = await plain.cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(Buffer.compare((a as { body: Buffer }).body, (b as { body: Buffer }).body)).toBe(0);
    expect(Buffer.compare((a as { body: Buffer }).body, Buffer.from(RED))).toBe(0); // untouched
    expect(wired.cache.status().routes).toMatchObject({ mirrored: 1, stitched: 0, codecFail: 0 });
  });

  it("a stitch persists its provenance sidecar next to the tile (task 8)", async () => {
    const { cache, dir } = await wiringCache((u) =>
      u.includes("MODIS_Aqua") ? { ok: true, body: RED } : { ok: false, status: 404 },
    );
    wire(cache, {
      "gibs-aqua:2026-12-20": [WEST_STRIP, EAST_STRIP],
      "gibs-noaa20:2026-12-20": [],
      "gibs:2026-12-20": [],
      "gibs-aqua:2026-12-19": null,
      "gibs-noaa20:2026-12-19": null,
      "gibs:2026-12-19": null,
    });
    expect((await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg")).status).toBe(200);
    // On-disk shape: `<y>.patch.json` sits beside `<y>.jpg` — YFILE_RE can
    // never index it, and the patchmap route answers it verbatim.
    const doc = JSON.parse(await readFile(join(dir, "patch-latest", "static", "4", "15", "7.patch.json"), "utf8"));
    expect(doc.v).toBe(1);
    expect(doc.tile).toEqual([4, 15, 7]);
    expect(doc.cellOf).toHaveLength(256); // 16×16 cell grid
    // Persistence seam records the mirrored tile's size: the read side pairs
    // tile and sidecar by `tb` (the pairing law).
    expect(doc.tb).toBe((await stat(join(dir, "patch-latest", "static", "4", "15", "7.jpg"))).size);
    const sc = await cache.sidecar("patch-latest", "4", "15", "7");
    expect(sc.status).toBe(200);
    expect(JSON.parse((sc as { body: string }).body).tile).toEqual([4, 15, 7]);
  });

  it("a uniform mirror carries no sidecar and clears the coord's stale one", async () => {
    const WHOLE = g("ALL", NOW - HOUR, box(150, 185, -80, 85));
    const { cache, dir } = await wiringCache((u) =>
      u.includes("MODIS_Aqua") ? { ok: true, body: RED } : { ok: false, status: 404 },
    );
    wire(cache, {
      "gibs-aqua:2026-12-20": [WHOLE],
      "gibs-noaa20:2026-12-20": null,
      "gibs:2026-12-20": null,
      "gibs-aqua:2026-12-19": null,
      "gibs-noaa20:2026-12-19": null,
      "gibs:2026-12-19": null,
    });
    // Overwrite-on-remirror: an earlier stitch's truth must not outlive the
    // tile it described — the mirror path stores and clears in one breath.
    await mkdir(join(dir, "patch-latest", "static", "4", "15"), { recursive: true });
    await writeFile(join(dir, "patch-latest", "static", "4", "15", "7.patch.json"), "{\"v\":1,\"tile\":[4,15,7]}");
    expect((await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg")).status).toBe(200);
    expect((await cache.sidecar("patch-latest", "4", "15", "7")).status).toBe(404);
    await expect(readFile(join(dir, "patch-latest", "static", "4", "15", "7.patch.json"), "utf8")).rejects.toThrow();
  });

  it("patch-best above z9 skips the stitcher (the mosaic world is plain route territory)", async () => {
    const { cache, urls } = await wiringCache((u) =>
      u.includes("arcgis") ? { ok: true, body: GREEN } : { ok: false, status: 404 },
    );
    wire(cache, {
      "gibs-aqua:2026-12-20": [WEST_STRIP, EAST_STRIP],
      "gibs-noaa20:2026-12-20": [],
      "gibs:2026-12-20": [],
      "gibs-aqua:2026-12-19": null,
      "gibs-noaa20:2026-12-19": null,
      "gibs:2026-12-19": null,
    });
    const r = await cache.tile("patch-best", undefined, "10", "600", "280", "jpg");
    expect(r.status).toBe(200);
    expect(Buffer.compare((r as { body: Buffer }).body, Buffer.from(GREEN))).toBe(0);
    expect(urls.every((u) => !u.includes("gibs.earthdata"))).toBe(true); // GIBS never touched at z10
    // The plain wave-24 walk tallies only attempts/hits/misses; the
    // stitcher's stitched/mirrored/codecFail stay at zero.
    expect(cache.status().routes).toMatchObject({ attempts: 1, hits: 1, stitched: 0, mirrored: 0, codecFail: 0 });
  });

  it("no deps wired (the escape hatch): the plain candidate walk ships today's exact bytes", async () => {
    const { cache } = await wiringCache((u) =>
      u.includes("MODIS_Aqua") ? { ok: true, body: RED } : { ok: false, status: 404 },
    );
    // setStitchDeps never called.
    const r = await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    expect(r.status).toBe(200);
    expect(Buffer.compare((r as { body: Buffer }).body, Buffer.from(RED))).toBe(0);
    expect(cache.status().routes).toMatchObject({ stitched: 0, mirrored: 0, codecFail: 0 });
  });

  it("codecs null (artifact missing): stitch mirrors — the exact pre-wave-27 body", async () => {
    const { cache } = await wiringCache((u) =>
      u.includes("MODIS_Aqua") ? { ok: true, body: RED } : { ok: false, status: 404 },
    );
    cache.setStitchDeps({
      granules: granuleStub({
        "gibs-aqua:2026-12-20": [WEST_STRIP, EAST_STRIP],
        "gibs-noaa20:2026-12-20": [],
        "gibs:2026-12-20": [],
        "gibs-aqua:2026-12-19": null,
        "gibs-noaa20:2026-12-19": null,
        "gibs:2026-12-19": null,
      }),
      codecs: () => null,
    });
    const r = await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    expect(r.status).toBe(200);
    expect(Buffer.compare((r as { body: Buffer }).body, Buffer.from(RED))).toBe(0);
    expect(cache.status().routes).toMatchObject({ stitched: 0, mirrored: 1, codecFail: 1 });
  });

  it("stale walk: a confirmed day-4 pair is stale-reachable; an unconfirmed day-2 pair never joins (findings 3+6)", async () => {
    // NOW = 2026-12-20, so D4 is 4 days back — BEYOND the wave-24 mirror
    // ladder's d0..d3 reach. Confirmed, so the separate ≤7 d stale walk
    // must find it; D2 (2 days back) carries REAL bytes but no
    // confirmation, so neither walk may ever fetch it.
    const D4 = "2026-12-16";
    const D2 = "2026-12-18";
    const { cache, urls } = await wiringCache((u) =>
      u.includes("VIIRS_NOAA20") && u.includes(D4)
        ? { ok: true, body: GREEN }
        : u.includes("VIIRS_NOAA20") && u.includes(D2)
          ? { ok: true, body: RED } // forbidden fruit: real, unconfirmed
          : { ok: false, status: 404 },
    );
    expect((await cache.confirm("gibs-noaa20", D4)).status).toBe(200);
    wire(cache, {
      "gibs-aqua:2026-12-20": [],
      "gibs-noaa20:2026-12-20": [],
      "gibs:2026-12-20": [],
      "gibs-aqua:2026-12-19": [],
      "gibs-noaa20:2026-12-19": [],
      "gibs:2026-12-19": [],
    });
    const r = await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg");
    expect(r.status).toBe(200); // before the fix: 502 — the stale set died at d3
    expect(Buffer.compare((r as { body: Buffer }).body, Buffer.from(GREEN))).toBe(0); // stale uniform → the day-4 body mirrors untouched
    expect(cache.status().patch.staleDate).toBe(D4);
    expect(urls.some((u) => u.includes(D2))).toBe(false);
  });

  it("status().patch.staleDate: set by a stale answer, cleared by a fresh stitch, set again (plan step 7)", async () => {
    const D4 = "2026-12-16";
    const { cache } = await wiringCache((u) =>
      u.includes("VIIRS_NOAA20") && u.includes(D4)
        ? { ok: true, body: GREEN }
        : u.includes("MODIS_Aqua") && u.includes("2026-12-20")
          ? { ok: true, body: RED }
          : { ok: false, status: 404 },
    );
    expect((await cache.confirm("gibs-noaa20", D4)).status).toBe(200);
    // A: an Atlantic tile nothing covers → the stale fallback answers → SET.
    wire(cache, {
      "gibs-aqua:2026-12-20": [],
      "gibs-noaa20:2026-12-20": [],
      "gibs:2026-12-20": [],
      "gibs-aqua:2026-12-19": [],
      "gibs-noaa20:2026-12-19": [],
      "gibs:2026-12-19": [],
    });
    expect((await cache.tile("patch-latest", undefined, "3", "4", "4", "jpg")).status).toBe(200);
    expect(cache.status().patch.staleDate).toBe(D4);
    // B: the W|E strip fixture fully covers z4 x15 y7 → fresh stitch →
    // CLEARED (fixture note: x15 y7 is the one tile the strips span
    // completely — every other coordinate leaves holes and would go stale).
    wire(cache, {
      "gibs-aqua:2026-12-20": [WEST_STRIP, EAST_STRIP],
      "gibs-noaa20:2026-12-20": [],
      "gibs:2026-12-20": [],
      "gibs-aqua:2026-12-19": [],
      "gibs-noaa20:2026-12-19": [],
      "gibs:2026-12-19": [],
    });
    expect((await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg")).status).toBe(200);
    expect(cache.status().patch.staleDate).toBeNull();
    // C: another uncovered tile (lon [-180,-135]) → stale again → SET.
    expect((await cache.tile("patch-latest", undefined, "3", "0", "4", "jpg")).status).toBe(200);
    expect(cache.status().patch.staleDate).toBe(D4);
  });
});

// ───────────────────────── rasterize internals ─────────────────────────

describe("rasterize", () => {
  it("answers null on a hole with no fallback (a gap never ships)", () => {
    const tiny = g("T", NOW - HOUR, box(157.5, 158.7, -30, 40));
    const out = rasterize({
      plan: planTile({
        view: "patch-latest",
        now: NOW,
        tile: TILE,
        todays: [day("gibs-aqua", DAY, "hr", [tiny])],
        prevDay: [],
        stale: [],
      }),
      composites: new Map([["gibs-aqua:2026-12-20", codecs().decode(RED)!]]),
      granulePolys: new Map([["T", tiny.polygon]]),
      tile: TILE,
      encode: (img, q) => codecs().encodeRgba(img, q),
      quality: 80,
    });
    expect(out).toBeNull();
  });
});

// ──────────────── per-cell publication truth (the 2026-12-26 wedges) ────────────────
// Granule metadata certifies COVERAGE, not published BYTES: a young
// composite's pixels inside a certified granule polygon can still be flat
// black (TODAY's composite fills through the day; morning granules acquired
// in darkness; yesterday's composite is still mid-fill at 07:00Z). The
// whole-tile pixel law (tilecache DARK_*) cannot see it — a half-published
// tile is under the 0.9/256 knife edge by definition. The stitch measures
// what it is ABOUT to paint, per cell, with the same rule; a placeholder-dark
// painted region does not paint — its cells fall through to the base, and
// the tile is stale until NASA publishes the bytes.

describe("per-cell publication truth (the 2026-12-26 wedges)", () => {
  it("a strip painting flat black falls through to the stale base; the rest of the tile keeps its fresher cells", async () => {
    // AQUA owns the whole tile through two granules whose composite is only
    // HALF published (east half flat black). The plan names the east cells
    // for the black strip; the law must veto that region and underlay the
    // confirmed stale day instead of shipping the wedge.
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] }],
      stale: [{ sensor: "gibs-noaa20", date: PREV2, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": HALF_BLACK,
        "gibs-noaa20:2026-12-18": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    expect(win(res).stale).toBe(true);
    expect(win(res).staleDate).toBe(PREV2);
    const back = codecs().decode(win(res).body)!;
    // Base-fill guarantee + honesty per pixel-block: every cell center is
    // either the published west half (red) or the stale base (blue) — never
    // a black hole, never a vetoed strip pixel.
    for (let r = 0; r < 16; r++) {
      for (let c = 0; c < 16; c++) {
        const i = ((r * 16 + 8) * 256 + (c * 16 + 8)) * 4;
        const p: [number, number, number] = [back.rgba[i], back.rgba[i + 1], back.rgba[i + 2]];
        const luma = 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];
        expect(luma < 8, `cell ${r},${c} ships placeholder-black`).toBe(false);
        if (c < 8) expect(isRed(p), `west cell ${r},${c}`).toBe(true);
        else expect(isBlue(p), `east cell ${r},${c}`).toBe(true);
      }
    }
    // Sidecar honesty: cells[] lists only what painted; the vetoed strip is
    // not a region, and its planning blocks map to the fallback region.
    const sc = JSON.parse(win(res).sidecar!);
    expect(sc.stale).toBe(true);
    expect(sc.cells.some((x: { granuleId?: string }) => x.granuleId === "E")).toBe(false);
    const fbIdx = sc.cells.findIndex((x: { date: string; granuleId?: string }) => x.date === PREV2 && x.granuleId === undefined);
    expect(fbIdx).toBeGreaterThanOrEqual(0);
    for (let r = 0; r < 16; r++) {
      for (let c = 8; c < 16; c++) expect(sc.cellOf[r * 16 + c], `east cellOf ${r},${c}`).toBe(fbIdx);
    }
  });

  it("a dark-but-real night-side strip still paints (259-color clause at cell scale)", async () => {
    // NIGHT_EAST's east half is ~0.75 black — under the 0.9 knife edge, so
    // the region is REAL (a twilight side) and must paint normally: no
    // stale flip, no base fetch, the night pixels survive in the body.
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [WEST_STRIP, EAST_STRIP] }],
      stale: [{ sensor: "gibs-noaa20", date: PREV2, granules: null }],
      composites: {
        "gibs-aqua:2026-12-20": NIGHT_EAST,
        "gibs-noaa20:2026-12-18": BLUE,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("stitched");
    expect(win(res).stale).toBeUndefined();
    expect(f.calls.some((c) => c.date === PREV2)).toBe(false); // no base fetch
    const lit = pxAt(win(res).body, 200, 128); // y=128: the teal lit row
    expect(lit[1]).toBeGreaterThan(150); // only NIGHT_EAST carries a green channel
    expect(lit[0]).toBeLessThan(100);
    const d = pxAt(win(res).body, 200, 129);
    expect(0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2]).toBeLessThan(8); // dark row painted THROUGH
    expect(isBlue(d)).toBe(false);
  });

  it("veto with no base re-plans past the unpublishable day (no stale flag, no black)", async () => {
    // No stale day exists at all: the vetoed day is banned for the tile and
    // the re-plan lands every cell on the older-but-published cover — a
    // fresh (non-stale) mirror, never a black wedge, never a stale lie.
    const coverAll = g("ALL", NOW - 20 * HOUR, box(150, 179.9, -30, 40));
    const f = makeStitch({
      ladder: [
        { sensor: "gibs-aqua", date: DAY, granules: [EAST_STRIP] },
        { sensor: "gibs-noaa20", date: DAY, granules: [coverAll] },
      ],
      composites: {
        "gibs-aqua:2026-12-20": HALF_BLACK,
        "gibs-noaa20:2026-12-20": GREEN,
      },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror"); // uniform after the ban
    expect(win(res).stale).toBeUndefined();
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(GREEN));
    expect(isGreen(pxAt(win(res).body, 200, 128))).toBe(true); // east is real cover now
    expect(f.calls.filter((c) => c.source === "gibs-aqua")).toHaveLength(1); // no re-fetch after veto
  });

  it("a UNIFORM plan still mirrors byte-identically even with black slices (the law is the stitch's, not the mirror's)", async () => {
    // One granule, one region → the uniform mirror contract ships NASA's
    // raw body untouched, half-black slices and all (that is the wave-24
    // byte-identity promise; the raw view's own placeholder law + client
    // watchdog own that shape).
    const coverAll = g("ALL", NOW - 2 * HOUR, box(150, 179.9, -30, 40));
    const f = makeStitch({
      ladder: [{ sensor: "gibs-aqua", date: DAY, granules: [coverAll] }],
      composites: { "gibs-aqua:2026-12-20": HALF_BLACK },
    });
    const res = await f.stitch("patch-latest", TILE.z, TILE.x, TILE.y);
    expect(win(res).kind).toBe("mirror");
    expect(Buffer.from(win(res).body)).toEqual(Buffer.from(HALF_BLACK));
  });

  it("rasterize answers a publication verdict per painted region (dark law at cell scale)", () => {
    const plan = planTile({
      view: "patch-latest",
      now: NOW,
      tile: TILE,
      todays: [day("gibs-aqua", DAY, "hr", [WEST_STRIP, EAST_STRIP])],
      prevDay: [],
    });
    const polys = new Map([
      ["W", WEST_STRIP.polygon],
      ["E", EAST_STRIP.polygon],
    ]);
    const verdicts: CellVerdict[] = [];
    const out = rasterize({
      plan,
      composites: new Map([["gibs-aqua:2026-12-20", codecs().decode(HALF_BLACK)!]]),
      granulePolys: polys,
      tile: TILE,
      encode: (img, q) => codecs().encodeRgba(img, q),
      quality: 80,
      verdicts,
    });
    expect(out).not.toBeNull();
    const e = verdicts.find((v) => v.key.endsWith("|E"))!;
    const w = verdicts.find((v) => v.key.endsWith("|W"))!;
    expect(e.px).toBeGreaterThan(20_000); // the whole east half got painted
    expect(e.blackFrac).toBeGreaterThanOrEqual(0.9);
    expect(e.dark).toBe(true);
    expect(e.day).toBe("gibs-aqua:2026-12-20");
    expect(w.dark).toBe(false); // the published red half reads real
    // Night fixture: same geometry, dark-but-real → dark stays false.
    const v2: CellVerdict[] = [];
    rasterize({
      plan,
      composites: new Map([["gibs-aqua:2026-12-20", codecs().decode(NIGHT_EAST)!]]),
      granulePolys: polys,
      tile: TILE,
      encode: (img, q) => codecs().encodeRgba(img, q),
      quality: 80,
      verdicts: v2,
    });
    const e2 = v2.find((v) => v.key.endsWith("|E"))!;
    expect(e2.blackFrac).toBeGreaterThan(0.5); // genuinely dark-looking…
    expect(e2.dark).toBe(false); // …but under the knife edge → REAL
  });
});
