import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGranuleIndex, type Granule, type GranuleSensor } from "../server/gibs-granules.js";

// Wave 27-B — GIBS granule index over CMR. All offline: stubbed fetchImpl,
// injected clock, tmp dir. The two fixture pages are recorded real CMR
// responses (2026-12-20 UTC day, one page per collection, trimmed to the
// newest-first 40 items of 146/161 — see test/fixtures/cmr/README.md; never
// casually re-record). Rules under test: defensive per-item parse (skip THAT
// granule, never the day), the day-rolled cache (young refetch interval vs
// immutable mature days), stale-on-failure, total failure → null, invalidate
// across all sensors, and the generation guard that keeps a mid-fetch
// invalidate from re-parking the day.

// ESM-idiomatic fixture load (same pattern as test/tracks.test.ts).
const VJ109 = readFileSync(new URL("./fixtures/cmr/vj109-2026-12-20.json", import.meta.url), "utf8");
const MYD09 = readFileSync(new URL("./fixtures/cmr/myd09-2026-12-20.json", import.meta.url), "utf8");

const DAY = "2026-12-20"; // young against CLOCK (ends 12-21T00Z, 12 h old)
const MATURE = "2026-12-15"; // ends 12-16T00Z — 5.5 d old → immutable
const CLOCK = Date.UTC(2026, 11, 21, 12, 0, 0); // 2026-12-21T12:00:00Z
const HOUR = 3_600_000;

const dirs: string[] = [];

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "radar-granules-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

type ResponderResult = { ok: boolean; status?: number; text?: string };
type Responder = (url: string) => ResponderResult | Promise<ResponderResult>;

interface Harness {
  urls: string[];
  counts: number[];
  journaled: { source: string; text: string }[];
  logs: string[];
  setResponder(r: Responder): void;
  failFetch(err: Error): void;
  setClock(t: number): void;
}

function makeIndex(dir: string, responder: Responder, opts: { refreshMs?: number } = {}) {
  const h: Harness & { index: ReturnType<typeof createGranuleIndex> } = {
    urls: [],
    counts: [],
    journaled: [],
    logs: [],
    index: null as never,
    setResponder: () => {},
    failFetch: () => {},
    setClock: () => {},
  };
  let current = responder;
  let thrower: Error | null = null;
  let clock = CLOCK;
  h.setResponder = (r) => {
    current = r;
    thrower = null;
  };
  h.failFetch = (err) => {
    thrower = err;
  };
  h.setClock = (t) => {
    clock = t;
  };
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    h.urls.push(url);
    if (thrower) throw thrower;
    const r = await current(url); // a Promise responder holds the fetch in flight
    if (!r.ok) return { ok: false, status: r.status ?? 500 } as unknown as Response;
    const text = r.text ?? "";
    return { ok: true, status: 200, text: async () => text } as unknown as Response;
  }) as unknown as typeof fetch;
  h.index = createGranuleIndex({
    dir,
    fetchImpl,
    refreshMs: opts.refreshMs,
    now: () => clock,
    log: (m) => h.logs.push(m),
    traffic: { count: (_dir, bytes) => h.counts.push(bytes) },
    journal: { write: (source, text) => h.journaled.push({ source, text }) },
  });
  return h;
}

const okText = (text: string): Responder => () => ({ ok: true, text });

describe("granule index (wave 27-B)", () => {
  it("parses the recorded VJ109 fixture into granules with sane times and closed rings", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText(VJ109));
    const gs = await h.index.day("gibs-noaa20", DAY);
    expect(gs).not.toBeNull();
    expect(gs!).toHaveLength(40); // trimmed page: newest-first 40 of 146

    const url = h.urls[0];
    expect(url).toContain("cmr.earthdata.nasa.gov/search/granules.umm_json");
    expect(url).toContain("short_name=VJ109_NRT");
    expect(url).toContain("version=2");
    expect(url).not.toContain("version_id"); // CMR rejects version_id outright
    expect(url).toContain(`temporal=${DAY}T00:00:00Z,2026-12-21T00:00:00Z`);
    expect(url).toContain("page_size=2000");
    expect(url).toContain("sort_key%5B%5D=-start_date");

    for (const g of gs!) {
      expect(g.id.length).toBeGreaterThan(0);
      // The recorded day spans 12-19T23:54 .. 12-21T00:06 (range-intersect
      // inclusive at both ends); anything outside means bad time math.
      expect(g.startMs).toBeGreaterThanOrEqual(Date.UTC(2026, 11, 19));
      expect(g.stopMs).toBeLessThanOrEqual(Date.UTC(2026, 11, 21) + HOUR);
      expect(g.stopMs).toBeGreaterThanOrEqual(g.startMs);
      expect(g.polygon.length % 2).toBe(0);
      expect(g.polygon.length).toBeGreaterThanOrEqual(6);
      expect(g.polygon[0]).toBe(g.polygon[g.polygon.length - 2]); // closed ring
      expect(g.polygon[1]).toBe(g.polygon[g.polygon.length - 1]);
      for (let i = 0; i < g.polygon.length; i += 2) {
        expect(g.polygon[i]).toBeGreaterThanOrEqual(-180);
        expect(g.polygon[i]).toBeLessThanOrEqual(180);
        expect(g.polygon[i + 1]).toBeGreaterThanOrEqual(-90);
        expect(g.polygon[i + 1]).toBeLessThanOrEqual(90);
      }
    }
    // hits 146 > 40 items → the first-page-kept rule is logged (stats keep).
    expect(h.logs.some((m) => m.includes("first page"))).toBe(true);
    expect(h.index.stats()).toEqual({ days: 1, lastError: null });
  });

  it("parses the recorded MYD09 fixture via gibs-aqua; gibs maps MOD09/6.1NRT", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText(MYD09));
    const gs = await h.index.day("gibs-aqua", DAY);
    expect(gs).toHaveLength(40);
    // Straddler: the newest granule of the 12-20 page starts exactly at the
    // query's right end (2026-12-21T00:00:00Z — CMR temporal is inclusive)
    // and is kept verbatim, not trimmed.
    expect(gs![0].startMs).toBe(Date.UTC(2026, 11, 21, 0, 0, 0));
    expect(h.urls[0]).toContain("short_name=MYD09");
    expect(h.urls[0]).toContain("version=6.1NRT");
    for (const g of gs!) {
      expect(g.polygon[0]).toBe(g.polygon[g.polygon.length - 2]);
      expect(g.polygon[1]).toBe(g.polygon[g.polygon.length - 1]);
    }
    h.setResponder(okText('{"hits":0,"took":1,"items":[]}'));
    const terra = await h.index.day("gibs", DAY);
    expect(h.urls[1]).toContain("short_name=MOD09");
    expect(h.urls[1]).toContain("version=6.1NRT");
    expect(terra).toEqual([]); // an empty day is usable, not null
  });

  it("defensive parse: malformed items are skipped, never the day", async () => {
    const dir = await tmpDir();
    const closed = { Longitude: 0, Latitude: 0 };
    const poly = (close: boolean) => ({
      SpatialExtent: {
        HorizontalSpatialDomain: {
          Geometry: {
            GPolygons: [
              {
                Boundary: {
                  Points: [
                    closed,
                    { Longitude: 10, Latitude: 0 },
                    { Longitude: 10, Latitude: 10 },
                    { Longitude: 0, Latitude: 10 },
                    ...(close ? [closed] : []),
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const times = {
      TemporalExtent: {
        RangeDateTime: { BeginningDateTime: "2026-12-20T01:00:00.000Z", EndingDateTime: "2026-12-20T01:05:00.000Z" },
      },
    };
    const items = [
      { umm: { GranuleUR: "ok1", ...times, ...poly(true) } },
      { umm: { GranuleUR: "ok2-closed", ...times, ...poly(false) } }, // opener appends the first point
      {
        umm: {
          GranuleUR: "ok3-rect",
          ...times,
          // Real UMM-JSON BoundingRectangle shape (CMR-verified 2026-12-21):
          // West/East are *BoundingCoordinate LONGITUDES, South/North latitudes.
          SpatialExtent: {
            HorizontalSpatialDomain: {
              Geometry: {
                BoundingRectangles: [
                  { WestBoundingCoordinate: -30, SouthBoundingCoordinate: 10, EastBoundingCoordinate: -10, NorthBoundingCoordinate: 20 },
                ],
              },
            },
          },
        },
      },
      { umm: { ...times, ...poly(true) } }, // no GranuleUR
      { umm: { GranuleUR: "no-times", ...poly(true) } },
      { umm: { GranuleUR: "no-geometry", ...times } },
      { umm: { GranuleUR: "bad-lon", ...times, SpatialExtent: { HorizontalSpatialDomain: { Geometry: { GPolygons: [{ Boundary: { Points: [{ Longitude: "x", Latitude: 0 }, closed, closed] } }] } } } } },
      { umm: { GranuleUR: "inverted", TemporalExtent: { RangeDateTime: { BeginningDateTime: "2026-12-20T05:00:00.000Z", EndingDateTime: "2026-12-20T04:00:00.000Z" } } }, ...poly(true) },
      "junk",
    ];
    const h = makeIndex(dir, okText(JSON.stringify({ hits: items.length, took: 1, items })));
    const gs = await h.index.day("gibs-noaa20", DAY);
    expect(gs!.map((g) => g.id)).toEqual(["ok1", "ok2-closed", "ok3-rect"]);
    const closed10 = (g: Granule) => {
      expect(g.polygon.length).toBeGreaterThanOrEqual(6);
      expect(g.polygon.slice(0, 2)).toEqual(g.polygon.slice(-2));
    };
    closed10(gs![0]);
    closed10(gs![1]);
    // BoundingRectangle → closed [lon,lat] ring: W,S → E,S → E,N → W,N → close.
    expect(gs![2].polygon).toEqual([-30, 10, -10, 10, -10, 20, -30, 20, -30, 10]);
  });

  it("young days refetch once refreshMs elapses; fresh entries never refetch", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'), { refreshMs: 600_000 });
    await h.index.day("gibs-noaa20", DAY);
    expect(h.urls).toHaveLength(1);
    h.setClock(CLOCK + 600_000 - 1);
    await h.index.day("gibs-noaa20", DAY);
    expect(h.urls).toHaveLength(1); // still fresh — no network
    h.setClock(CLOCK + 600_000);
    await h.index.day("gibs-noaa20", DAY);
    expect(h.urls).toHaveLength(2); // young and stale → refetched
  });

  it("mature days never refetch — the file is immutable (read once)", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'), { refreshMs: 60_000 });
    await h.index.day("gibs-noaa20", MATURE);
    expect(h.urls).toHaveLength(1);
    h.setClock(CLOCK + 30 * 24 * HOUR);
    await h.index.day("gibs-noaa20", MATURE);
    expect(h.urls).toHaveLength(1);
    // A second index on the same dir serves the mature file with zero fetches.
    const b = makeIndex(dir, () => {
      throw new Error("network must not be touched");
    });
    expect(await b.index.day("gibs-noaa20", MATURE)).toEqual([]);
    expect(b.urls).toHaveLength(0);
    expect(b.counts).toHaveLength(0); // disk reads count no traffic
  });

  it("restart on a young day: a disk entry older than refreshMs refetches", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'), { refreshMs: 600_000 });
    await h.index.day("gibs-noaa20", DAY); // leaves {at: CLOCK} on disk
    // Fresh index (restart), clock past refreshMs: young day + old file →
    // refetch, and the rewritten file carries the new at.
    const b = makeIndex(dir, okText(VJ109), { refreshMs: 600_000 });
    b.setClock(CLOCK + 600_000);
    expect(await b.index.day("gibs-noaa20", DAY)).toHaveLength(40);
    expect(b.urls).toHaveLength(1);
    const raw = JSON.parse(await readFile(join(dir, "gibs-noaa20", `${DAY}.json`), "utf8"));
    expect(raw.at).toBe(CLOCK + 600_000);
  });

  it("caches to data/granules/<sensor>/<date>.json as {at, granules}", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText(VJ109));
    const gs = await h.index.day("gibs-noaa20", DAY);
    const raw = JSON.parse(await readFile(join(dir, "gibs-noaa20", `${DAY}.json`), "utf8"));
    expect(raw.at).toBe(CLOCK);
    expect(raw.granules).toEqual(gs);
  });

  it("fetch failure on a cached day serves the stale entry and records lastError", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'));
    const gs = await h.index.day("gibs-noaa20", DAY);
    h.setClock(CLOCK + 10 * HOUR); // well past any refresh interval
    h.failFetch(new Error("socket hang up"));
    expect(await h.index.day("gibs-noaa20", DAY)).toEqual(gs);
    expect(h.index.stats().lastError).toContain("socket hang up");
    h.setResponder(() => ({ ok: false, status: 500 }));
    expect(await h.index.day("gibs-noaa20", DAY)).toEqual(gs);
    expect(h.index.stats().lastError).toContain("500");
    h.setClock(CLOCK + 20 * HOUR);
    expect(await h.index.day("gibs-aqua", DAY)).toBeNull(); // other sensor: nothing on disk
  });

  it("total failure (nothing on disk) → null; garbage payload → null, never a throw", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, () => ({ ok: false, status: 502 }));
    expect(await h.index.day("gibs-noaa20", DAY)).toBeNull();
    expect(h.index.stats().lastError).toContain("502");
    h.setResponder(okText("not json at all"));
    expect(await h.index.day("gibs-aqua", DAY)).toBeNull();
    expect(h.index.stats().lastError).not.toBeNull();
    h.setResponder(okText('{"hits":5,"took":1}')); // items missing entirely
    expect(await h.index.day("gibs", DAY)).toBeNull();
  });

  it("invalidate(date) drops every sensor's day (memory + disk) and forces refetch", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'));
    await h.index.day("gibs-noaa20", DAY);
    await h.index.day("gibs-aqua", DAY);
    await h.index.day("gibs", DAY);
    expect(h.index.stats().days).toBe(3);
    h.index.invalidate(DAY);
    expect(h.index.stats().days).toBe(0);
    for (const sensor of ["gibs", "gibs-aqua", "gibs-noaa20"]) {
      await expect(readFile(join(dir, sensor, `${DAY}.json`), "utf8")).rejects.toThrow();
    }
    await h.index.day("gibs-noaa20", DAY);
    await h.index.day("gibs-aqua", DAY);
    await h.index.day("gibs", DAY);
    expect(h.urls).toHaveLength(6); // all three sensors went back to CMR
    expect(() => h.index.invalidate("not-a-date")).not.toThrow();
    expect(() => h.index.invalidate("../../../etc/passwd")).not.toThrow();
  });

  it("invalidate mid-fetch never re-parks the day (generation guard); the waiting caller still resolves", async () => {
    const dir = await tmpDir();
    let release!: (r: ResponderResult) => void;
    const h = makeIndex(dir, () => new Promise<ResponderResult>((res) => (release = res)));
    const pending = h.index.day("gibs-noaa20", DAY);
    for (let i = 0; h.urls.length === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 0));
    expect(h.urls).toHaveLength(1); // fetch in flight
    h.index.invalidate(DAY); // generation bumps mid-flight
    release({ ok: true, text: VJ109 });
    expect(await pending).toHaveLength(40); // the waiting caller still gets its data
    expect(h.index.stats().days).toBe(0); // never re-parked in memory
    await expect(readFile(join(dir, "gibs-noaa20", `${DAY}.json`), "utf8")).rejects.toThrow(); // nor written to disk
  });

  it("traffic counts every CMR body and the journal records it verbatim as cmr", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText(VJ109));
    await h.index.day("gibs-noaa20", DAY);
    expect(h.counts).toEqual([Buffer.byteLength(VJ109)]);
    expect(h.journaled).toEqual([{ source: "cmr", text: VJ109 }]);
    h.setResponder(() => ({ ok: false, status: 500 })); // no body on failure
    await h.index.day("gibs-aqua", DAY);
    expect(h.counts).toHaveLength(1);
    expect(h.journaled).toHaveLength(1);
  });

  it("stats counts distinct (sensor, date) entries", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'));
    await h.index.day("gibs-noaa20", DAY);
    await h.index.day("gibs-aqua", DAY);
    await h.index.day("gibs-noaa20", MATURE);
    expect(h.index.stats()).toEqual({ days: 3, lastError: null });
  });

  it("unknown sensors and malformed dates answer null without touching the network", async () => {
    const dir = await tmpDir();
    const h = makeIndex(dir, okText('{"hits":0,"took":1,"items":[]}'));
    expect(await h.index.day("nope" as GranuleSensor, DAY)).toBeNull();
    expect(await h.index.day("gibs", "2026-13-45")).toBeNull();
    expect(await h.index.day("gibs", "../../secrets")).toBeNull();
    expect(h.urls).toHaveLength(0);
  });
});
