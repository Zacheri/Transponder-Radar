import { describe, it, expect } from "vitest";
import {
  OPENFREEMAP_STYLE_URL,
  cartoStyle,
  probeCarto,
  resolveBasemap,
  gibsStyle,
  cloudlessStyle,
  satelliteStyle,
  applyBasemap,
  setSatelliteBlend,
  effectiveSatelliteBlend,
  needsBasemapReload,
  SAT_SOURCE_ID,
  SAT_LAYER_ID,
  CARTO_LABELS_ID,
  ESRI_ROADS_ID,
  gibsTilesUrl,
  tilesUrlFor,
  SAT_PRODUCT_ORDER,
  cloudlessTilesUrl,
  satelliteSource,
  esriTilesUrl,
  usgsTilesUrl,
  makeCachedSatProbe,
  newestCachedRealDate,
  PROBE_TILES,
  SAT_PROBE_TTL_MS,
  probeSatelliteDate,
  newestRealSatelliteDate,
  resolveSatelliteDate,
  healStaleSatelliteDate,
  satelliteBootProvenance,
  viewTileSpec,
  type SatDateProbe,
  capSourceZoom,
  MIN_RENDER_ZOOM,
} from "../src/map/basemap.js";
import type { SatProduct, SatelliteChoice } from "../src/map/basemap.js";
import type { StorageLike } from "../src/data/icon-colors.js";

// Since wave 13 the browser never talks to the Carto CDN: tiles come from the
// local server's offline cache (/tiles/{z}/{x}/{y}.png) and the key check runs
// server-side at /tiles/probe. The placeholder byte-compare detection lives in
// test/tilecache.test.ts; these tests pin the local-URL contract, the
// three-outcome probe, and the sticky-basemap decision matrix (fix wave
// 2026-11-28: an offline reload must replay the last definitively-working
// choice so the tile cache is used instead of a doomed OpenFreeMap fetch).

function res(status: number): Response {
  return { ok: status >= 200 && status < 300, status } as Response;
}

function fetchStatus(status: number): typeof fetch {
  return (async () => res(status)) as unknown as typeof fetch;
}

function throwingFetch(): typeof fetch {
  return (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
}

interface TestStorage extends StorageLike {
  map: Map<string, string>;
  writes: string[];
}

function recordingStorage(initial: Record<string, string> = {}): TestStorage {
  const map = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    map,
    writes,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      writes.push(`${k}=${v}`);
      map.set(k, v);
    },
    removeItem: (k) => void map.delete(k),
  };
}

function throwingStorage(): StorageLike {
  const boom = () => {
    throw new Error("storage blocked");
  };
  return { getItem: boom, setItem: boom, removeItem: boom };
}

describe("probeCarto", () => {
  it("hits the local probe route exactly once and resolves ok on 200", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      urls.push(String(input));
      return res(200);
    }) as unknown as typeof fetch;
    expect(await probeCarto(fetchImpl)).toBe("ok");
    expect(urls).toEqual(["/tiles/probe"]);
  });

  it("resolves placeholder on the definitive 502 (placeholder bytes or no key)", async () => {
    expect(await probeCarto(fetchStatus(502))).toBe("placeholder");
  });

  it("resolves network on 503 (the server could not reach upstream)", async () => {
    expect(await probeCarto(fetchStatus(503))).toBe("network");
  });

  it("resolves network when the fetch itself fails", async () => {
    expect(await probeCarto(throwingFetch())).toBe("network");
  });
});

describe("resolveBasemap — sticky decision matrix (probe outcome × stored pref)", () => {
  it("probe ok → carto, persisted (even when the stored pref was openfreemap)", async () => {
    const storage = recordingStorage({ "radar.basemap": "openfreemap" });
    expect(await resolveBasemap(fetchStatus(200), storage)).toBe("carto");
    expect(storage.map.get("radar.basemap")).toBe("carto");
    expect(storage.writes).toEqual(["radar.basemap=carto"]);
  });

  it("definitive placeholder → openfreemap, persisted (even when the stored pref was carto)", async () => {
    const storage = recordingStorage({ "radar.basemap": "carto" });
    expect(await resolveBasemap(fetchStatus(502), storage)).toBe("openfreemap");
    expect(storage.map.get("radar.basemap")).toBe("openfreemap");
    expect(storage.writes).toEqual(["radar.basemap=openfreemap"]);
  });

  it("network failure + stored carto → carto, persisting nothing (the offline-reload case)", async () => {
    const storage = recordingStorage({ "radar.basemap": "carto" });
    expect(await resolveBasemap(fetchStatus(503), storage)).toBe("carto");
    expect(storage.writes).toEqual([]);
  });

  it("network failure + stored openfreemap → openfreemap, persisting nothing", async () => {
    const storage = recordingStorage({ "radar.basemap": "openfreemap" });
    expect(await resolveBasemap(fetchStatus(503), storage)).toBe("openfreemap");
    expect(storage.writes).toEqual([]);
  });

  it("network failure with no stored pref defaults to carto, persisting nothing", async () => {
    const storage = recordingStorage();
    expect(await resolveBasemap(fetchStatus(503), storage)).toBe("carto");
    expect(storage.writes).toEqual([]);
  });

  it("a failed probe fetch (local server unreachable) is a network failure too", async () => {
    const storage = recordingStorage({ "radar.basemap": "carto" });
    expect(await resolveBasemap(throwingFetch(), storage)).toBe("carto");
    expect(storage.writes).toEqual([]);
  });

  it("a throwing storage does not throw; it yields the carto default", async () => {
    expect(await resolveBasemap(fetchStatus(503), throwingStorage())).toBe("carto");
    expect(await resolveBasemap(fetchStatus(200), throwingStorage())).toBe("carto");
    expect(await resolveBasemap(fetchStatus(502), throwingStorage())).toBe("openfreemap");
  });
});

describe("cartoStyle", () => {
  it("builds a raster style whose tiles come from the local cache, with no key", () => {
    const s = cartoStyle();
    expect(s.version).toBe(8);
    const carto = s.sources?.carto;
    expect(carto?.type).toBe("raster");
    expect((carto as any).tiles).toEqual(["/tiles/{z}/{x}/{y}.png"]);
    expect((carto as any).tileSize).toBe(256);
    expect((carto as any).attribution).toContain("CARTO");
    expect(JSON.stringify(s)).not.toContain("cartocdn");
    expect(JSON.stringify(s)).not.toContain("key=");
    expect(s.layers?.[0]).toEqual({ id: "carto", type: "raster", source: "carto" });
  });

  it("never carries a query string — the key lives server-side only", () => {
    expect(JSON.stringify(cartoStyle())).not.toContain("?");
  });

  it("includes a glyphs source so text layers can render on the raster basemap", () => {
    expect(cartoStyle().glyphs).toContain("{fontstack}/{range}.pbf");
  });

  it("openfreemap fallback is a style URL", () => {
    expect(OPENFREEMAP_STYLE_URL).toBe("https://tiles.openfreemap.org/styles/dark");
  });
});

// Wave 14 §C: gibs/cloudless/esri/usgs are explicit user choices, never probe
// outcomes. The auto matrix above is UNTOUCHED for carto/openfreemap — a
// stored satellite value short-circuits resolveBasemap before any fetch.
describe("resolveBasemap — explicit satellite choices short-circuit the matrix", () => {
  function countingFetch(status = 200): { fetch: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      fetch: (async (input: unknown) => {
        calls.push(String(input));
        return res(status);
      }) as unknown as typeof fetch,
    };
  }

  for (const choice of ["gibs", "cloudless", "esri", "usgs"] as const) {
    it(`stored ${choice} with an explicit date returns immediately: no probe, no persist`, async () => {
      // An explicit satellite date is the user's pick — honored verbatim (even
      // a black/historical day), never re-probed or rewritten.
      const init: Record<string, string> = { "radar.basemap": choice };
      if (choice === "gibs") init["radar.satelliteDate"] = "2026-11-30";
      const storage = recordingStorage(init);
      const f = countingFetch();
      expect(await resolveBasemap(f.fetch, storage)).toBe(choice);
      expect(f.calls).toEqual([]);
      expect(storage.writes).toEqual([]);
    });
    it(`stored ${choice} replays untouched on a network failure`, async () => {
      const storage = recordingStorage({ "radar.basemap": choice });
      expect(await resolveBasemap(throwingFetch(), storage)).toBe(choice);
      // Offline: the date seed never clobbers, so an offline reload replays.
      expect(storage.writes).toEqual([]);
    });
  }

  it("a non-satellite stored value still runs the probe exactly once", async () => {
    const f = countingFetch();
    expect(await resolveBasemap(f.fetch, recordingStorage({ "radar.basemap": "openfreemap" }))).toBe("carto");
    expect(f.calls).toEqual(["/tiles/probe"]);
  });
});

// Fix wave 2026-12-03 ("satellite feed still seems borked"): GIBS publishes a
// recent day as a uniform all-black placeholder tile (byte-identical at every
// coordinate) and 404s while mid-composite, so defaulting the satellite date to
// yesterday boots users into a black globe. These pin the newest-real-day seed.
// Wave 21 (2026-12-07) makes this fixture product-aware: the walk starts at
// TODAY (Aqua/NOAA20 publish same-day) and tries SAT_PRODUCT_ORDER per date.
describe("satellite date resolution — newest non-uniform day (fix wave 2026-12-03)", () => {
  const now = new Date("2026-12-03T14:40:00Z"); // today 12-03, walk starts at today
  const bytes = (...v: number[]): ArrayBuffer => new Uint8Array(v).buffer;
  const tileRes = (status: number, body?: ArrayBuffer): Response =>
    ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => body ?? new ArrayBuffer(0) }) as unknown as Response;
  type Policy = "real" | "uniform" | "missing" | "throw";
  type DatePolicy = Policy | Partial<Record<SatProduct, Policy>>;
  // Per-(product, date) policy: a string applies to every product that date;
  // an object overrides per product (products it omits → "throw" = offline).
  // real → bytes differ per product AND per coordinate, uniform →
  // byte-identical, missing → 502, throw → fetch rejects (offline).
  function policyFetch(pol: Record<string, DatePolicy>): typeof fetch {
    return (async (input: unknown) => {
      const m = String(input).match(/\/tiles\/(gibs|gibs-aqua|gibs-noaa20)\/(\d{4}-\d{2}-\d{2})\/(.+)\.jpg/);
      if (!m) throw new Error(`not a gibs tile: ${String(input)}`);
      const [, product, date, coord] = m as unknown as [string, SatProduct, string, string];
      const entry = pol[date];
      const p = typeof entry === "string" ? entry : entry?.[product] ?? "throw";
      if (p === "throw") throw new Error("offline");
      if (p === "missing") return tileRes(502);
      if (p === "uniform") return tileRes(200, bytes(0xff, 0x00, 0x11));
      return tileRes(200, bytes(...Array.from(`${product}:${coord}`, (c) => c.charCodeAt(0))));
    }) as unknown as typeof fetch;
  }

  it("the probe cache replays verdicts within its TTL and refetches after", async () => {
    let calls = 0;
    const realFetch = policyFetch({ "2026-11-02": "real", "2026-11-03": "real" });
    const counting = (async (input: RequestInfo | URL) => {
      calls++;
      return realFetch(input);
    }) as unknown as typeof fetch;
    // The today gate (2026-12-08) reads this clock: the probed dates must be
    // finished days, so the clock starts two days past them (TTL math below
    // only ever uses the offset, not the epoch).
    let t = Date.parse("2026-11-05T00:00:00Z");
    const session = recordingStorage();
    const probe = makeCachedSatProbe(session, () => t);
    expect(await probe("gibs", "2026-11-02", counting)).toBe("real");
    expect(await probe("gibs", "2026-11-02", counting)).toBe("real");
    expect(calls).toBe(6); // one probe = 5 tiles + 1 confirm ping; the replay added nothing
    // Wave 21: the cache key carries the product — a Terra verdict never
    // shadows an Aqua probe of the same date.
    expect(session.map.has("radar.satProbe.gibs:2026-11-02")).toBe(true);
    expect(await probe("gibs-aqua", "2026-11-02", counting)).toBe("real");
    expect(calls).toBe(12); // a different product re-probes fresh
    expect(session.map.has("radar.satProbe.gibs-aqua:2026-11-02")).toBe(true);
    t += SAT_PROBE_TTL_MS + 1;
    expect(await probe("gibs", "2026-11-02", counting)).toBe("real");
    expect(calls).toBe(18); // TTL expiry forces a fresh probe
    // network verdicts are NEVER cached (a blip must not stick):
    const throwing = throwingFetch();
    expect(await probe("gibs", "2026-11-03", throwing)).toBe("network");
    expect(await probe("gibs", "2026-11-03", counting)).toBe("real");
    expect(calls).toBe(24); // the real probe ran — cache held no "network"
  });

  it("an absent session storage degrades to plain probing", async () => {
    let calls = 0;
    const realFetch = policyFetch({ "2026-11-02": "real", "2026-11-03": "real" });
    const counting = (async (input: RequestInfo | URL) => {
      calls++;
      return realFetch(input);
    }) as unknown as typeof fetch;
    const probe = makeCachedSatProbe(undefined);
    expect(await probe("gibs", "2026-11-02", counting)).toBe("real");
    expect(await probe("gibs", "2026-11-02", counting)).toBe("real");
    expect(calls).toBe(12); // no cache: two full probes (5 tiles + confirm ping each)
  });

  it("boot probes never block longer than the deadline budget", async () => {
    const slowInner = policyFetch({});
    const slow = (async (input: RequestInfo | URL) => {
      await new Promise((r) => setTimeout(r, 300));
      return slowInner(input); // throws "offline"-ish either way; speed is the subject
    }) as unknown as typeof fetch;
    const storage = recordingStorage();
    storage.setItem("radar.satelliteDate", "2026-11-02");
    const heal = await healStaleSatelliteDate(slow, storage, new Date("2026-11-03T12:00:00Z"), undefined, 30);
    expect(heal.state).toBe("network"); // overrun = inconclusive = never act
    expect(heal.healed).toBe(false);
    expect(storage.getItem("radar.satelliteDate")).toBe("2026-11-02"); // untouched
    const picked = await resolveSatelliteDate(slow, storage, new Date("2026-11-03T12:00:00Z"), 30);
    expect(picked).toEqual({ product: "gibs", date: "2026-11-02" }); // default stands on overrun
  });

  it("within the budget the boot paths still heal/seed normally", async () => {
    const storage = recordingStorage();
    storage.setItem("radar.satelliteDate", "2026-11-02");
    storage.setItem("radar.satelliteDateSeeded", ""); // explicit
    const f = policyFetch({ "2026-11-02": "missing", "2026-11-01": "real" });
    const heal = await healStaleSatelliteDate(f, storage, new Date("2026-11-03T12:00:00Z"), undefined, 5000);
    expect(heal.healed).toBe(true);
    expect(heal.date).toBe("2026-11-01");
  });

  it("probeSatelliteDate separates real / uniform / missing / network", async () => {
    // A "real" fetcher keyed only by date can't vary per tile, so the shared
    // policy real-path differs by coordinate; assert all four states here.
    expect(await probeSatelliteDate("gibs", "2026-11-02", policyFetch({ "2026-11-02": "real" }))).toBe("real");
    expect(await probeSatelliteDate("gibs", "2026-11-02", policyFetch({ "2026-11-02": "uniform" }))).toBe("uniform");
    expect(await probeSatelliteDate("gibs", "2026-11-02", policyFetch({ "2026-11-02": "missing" }))).toBe("missing");
    expect(await probeSatelliteDate("gibs", "2026-11-02", throwingFetch())).toBe("network");
  });

  it("probes run on the product's own route (/tiles/<product>/<date>/…)", async () => {
    // Wave 21: the probe just gained a product parameter — the route template
    // is the seam. A Terra "missing" must never share state with Aqua.
    for (const product of SAT_PRODUCT_ORDER) {
      const urls: string[] = [];
      const fetchImpl = (async (input: unknown) => {
        urls.push(String(input));
        return tileRes(200, bytes(...Array.from(`${product}${String(input)}`, (c) => c.charCodeAt(0))));
      }) as unknown as typeof fetch;
      expect(await probeSatelliteDate(product, "2026-11-02", fetchImpl)).toBe("real");
      expect(urls).toHaveLength(5);
      expect(urls.every((u) => u.startsWith(`/tiles/${product}/2026-11-02/`))).toBe(true);
    }
  });

  it("probeSatelliteDate reads the z2/z4 samples (a partial-fill day is not uniform)", async () => {
    // Regression: a mid-composite day can differ at one sample tile while the
    // rest is still the placeholder. Any byte disagreement makes the day a
    // candidate (imagery filling in IS renderable at that zoom); only the
    // all-equal set is uniform by the byte rule. Only 2/0/1 differs here.
    const partial = (async (input: unknown) => {
      const coord = String(input).includes("2/0/1") ? 1 : 2;
      return tileRes(200, coord === 1 ? bytes(0x01, 0x02) : bytes(0xff, 0x00));
    }) as unknown as typeof fetch;
    // 2/0/1 differs from the other two → NOT all-equal → "real". A day with a
    // single real z2 tile IS renderable imagery, so real is correct; the black
    // case is all THREE equal. Confirm all-equal returns uniform:
    const allEqual = (async () => tileRes(200, bytes(0xff, 0x00))) as unknown as typeof fetch;
    expect(await probeSatelliteDate("gibs", "2026-11-02", allEqual)).toBe("uniform");
    expect(await probeSatelliteDate("gibs", "2026-11-02", partial)).toBe("real");
  });

  it("newestRealSatelliteDate walks back past a black/missing recent day", async () => {
    const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "real" });
    // Wave 21: the walk starts at TODAY and returns the winning (product,
    // date) pair — the priority product (aqua) answers first per date.
    expect(await newestRealSatelliteDate(fetchImpl, now)).toEqual({ product: "gibs-aqua", date: "2026-12-01" });
  });

  it("newestRealSatelliteDate returns null when the whole window is unusable", async () => {
    const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "uniform" });
    expect(await newestRealSatelliteDate(fetchImpl, now, 3)).toBeNull();
  });

  it("resolveSatelliteDate seeds the absent default with the newest real day", async () => {
    const storage = recordingStorage();
    const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "real" });
    expect(await resolveSatelliteDate(fetchImpl, storage, now)).toEqual({ product: "gibs-aqua", date: "2026-12-01" });
    expect(storage.writes).toContain("radar.satelliteDate=2026-12-01");
    expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
  });

  it("resolveSatelliteDate honors an explicit pick with no fetch at all", async () => {
    const storage = recordingStorage({ "radar.satelliteDate": "2026-11-15" });
    expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs", date: "2026-11-15" });
    expect(storage.writes).toEqual([]);
  });

  it("resolveSatelliteDate leaves storage untouched offline (replay the cache)", async () => {
    const storage = recordingStorage();
    // The stored-less default is yesterday; offline must not rewrite it.
    expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs", date: "2026-12-02" });
    expect(storage.writes).toEqual([]);
  });

  it("resolveBasemap seeds a stored gibs choice that has no date", async () => {
    const storage = recordingStorage({ "radar.basemap": "gibs" });
    const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "real" });
    // Injected clock (fix 2026-12-09): the walk anchors on TODAY, so an
    // un-injected wall clock rots this test the day after it is written.
    expect(await resolveBasemap(fetchImpl, storage, undefined, new Date("2026-12-03T08:00:00Z"))).toBe("gibs");
    expect(storage.getItem("radar.satelliteDate")).toBe("2026-12-01");
    expect(storage.getItem("radar.satelliteProduct")).toBe("gibs-aqua");
  });

  // Fix wave 2026-12-04 — provenance matrix for the resolver. A seeded date
  // re-resolves every boot (GIBS ages days into validity); an explicit pick
  // (cleared marker) is honored with no fetch at all. Wave 21: the resolver
  // returns/persists the (product, date) pair the seed chose — one marker
  // governs the pair.
  describe("resolveSatelliteDate provenance", () => {
    it("seeds nothing-stored and records the seed marker", async () => {
      const storage = recordingStorage();
      const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "real" });
      expect(await resolveSatelliteDate(fetchImpl, storage, now)).toEqual({ product: "gibs-aqua", date: "2026-12-01" });
      expect(storage.writes).toContain("radar.satelliteDate=2026-12-01");
      expect(storage.writes).toContain("radar.satelliteDateSeeded=2026-12-01");
      expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
    });

    it("seeded-identical re-resolves each boot (a newer real day wins, marker moves)", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-01", "radar.satelliteDateSeeded": "2026-12-01" });
      const fetchImpl = policyFetch({ "2026-12-02": "real" });
      expect(await resolveSatelliteDate(fetchImpl, storage, now)).toEqual({ product: "gibs-aqua", date: "2026-12-02" });
      expect(storage.writes).toContain("radar.satelliteDate=2026-12-02");
      expect(storage.writes).toContain("radar.satelliteDateSeeded=2026-12-02");
      expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
    });

    it("seeded-stale (marker ≠ stored) honors the stored date with no fetch", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-11-20", "radar.satelliteDateSeeded": "2026-12-01" });
      expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs", date: "2026-11-20" });
      expect(storage.writes).toEqual([]);
    });

    it("explicit (cleared marker) honors the pick with no fetch at all", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-11-15", "radar.satelliteDateSeeded": "" });
      expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs", date: "2026-11-15" });
      expect(storage.writes).toEqual([]);
    });

    it("legacy stored date (no marker) is honored here — the stale-date heal owns it", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-11-15" });
      expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs", date: "2026-11-15" });
      expect(storage.writes).toEqual([]);
    });

    it("corrupt marker falls back to honoring the stored date", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-11-15", "radar.satelliteDateSeeded": "banana" });
      expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs", date: "2026-11-15" });
      expect(storage.writes).toEqual([]);
    });

    it("a stored product rides along on honored picks (the pair is the wish)", async () => {
      const storage = recordingStorage({
        "radar.satelliteDate": "2026-11-15",
        "radar.satelliteDateSeeded": "",
        "radar.satelliteProduct": "gibs-noaa20",
      });
      expect(await resolveSatelliteDate(throwingFetch(), storage, now)).toEqual({ product: "gibs-noaa20", date: "2026-11-15" });
      expect(storage.writes).toEqual([]);
    });
  });

  // Fix wave 2026-12-05 — the provenance × state matrix. A MISSING date
  // (404/502 everywhere) is not renderable at all, so it heals regardless of
  // provenance; an explicit wish heals into radar.satelliteDateWanted and the
  // "switched" hint names both days. A UNIFORM (all-black composite) date
  // DOES render, so an explicit pick is kept — with the "placeholder" hint
  // carrying the newest real day for a one-click switch. When nothing in the
  // window is real, the stored date stays under the "no-data" hint.
  describe("healStaleSatelliteDate (provenance × state matrix, fix wave 2026-12-05)", () => {
    it("bad stored date without provenance → re-resolves and seed-marker records", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-03" });
      const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "real" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal).toEqual({
        product: "gibs-aqua",
        date: "2026-12-01",
        state: "missing",
        healed: true,
        hint: { kind: "none" },
      });
      expect(storage.writes).toContain("radar.satelliteDate=2026-12-01");
      expect(storage.writes).toContain("radar.satelliteDateSeeded=2026-12-01");
      expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
      // Never theirs — no wish to remember, no switched label.
      expect(storage.writes).not.toContain("radar.satelliteDateWanted=2026-12-03");
    });

    it("bad seeded date re-resolves too (seeded is not explicit)", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-02", "radar.satelliteDateSeeded": "2026-12-02" });
      const fetchImpl = policyFetch({ "2026-12-02": "uniform", "2026-12-01": "real" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal.date).toBe("2026-12-01");
      expect(heal.product).toBe("gibs-aqua");
      expect(heal.healed).toBe(true);
      expect(heal.hint).toEqual({ kind: "none" });
    });

    it("explicit MISSING date heals too — the wish is remembered, hint switched", async () => {
      // A 404-everywhere day renders NOTHING; honoring it verbatim strands
      // the user on a blank map with a label they'll never connect. The wish
      // survives in radar.satelliteDateWanted; the label names both days.
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-03", "radar.satelliteDateSeeded": "" });
      const fetchImpl = policyFetch({ "2026-12-03": "missing", "2026-12-02": "uniform", "2026-12-01": "real" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal).toEqual({
        product: "gibs-aqua",
        date: "2026-12-01",
        state: "missing",
        healed: true,
        hint: { kind: "switched", wanted: "2026-12-03" },
      });
      expect(storage.writes).toContain("radar.satelliteDate=2026-12-01");
      expect(storage.writes).toContain("radar.satelliteDateSeeded=2026-12-01");
      expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
      expect(storage.writes).toContain("radar.satelliteDateWanted=2026-12-03");
      // The healed day is seeded, so later boots re-validate it.
      expect(storage.map.get("radar.satelliteDateSeeded")).toBe("2026-12-01");
    });

    it("explicit UNIFORM date is kept — placeholder hint offers the newest real day", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-02", "radar.satelliteDateSeeded": "" });
      const fetchImpl = policyFetch({ "2026-12-02": "uniform", "2026-12-01": "real" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal).toEqual({
        product: "gibs",
        date: "2026-12-02",
        state: "uniform",
        healed: false,
        hint: { kind: "placeholder", useDate: "2026-12-01" },
      });
      expect(storage.writes).toEqual([]);
      expect(storage.map.get("radar.satelliteDateSeeded")).toBe("");
    });

    it("real date: pass-through, no writes", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-01" });
      const fetchImpl = policyFetch({ "2026-12-01": "real" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal).toEqual({ product: "gibs", date: "2026-12-01", state: "real", healed: false, hint: { kind: "none" } });
      expect(storage.writes).toEqual([]);
    });

    it("network failure: inconclusive → no swap, no hint, no writes", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-03" });
      const heal = await healStaleSatelliteDate(throwingFetch(), storage, now);
      expect(heal).toEqual({ product: "gibs", date: "2026-12-03", state: "network", healed: false, hint: { kind: "none" } });
      expect(storage.writes).toEqual([]);
    });

    it("bad date with no real day in the window: keep the date, no-data hint", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-03" });
      const fetchImpl = policyFetch({ "2026-12-03": "uniform" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal.date).toBe("2026-12-03");
      expect(heal.product).toBe("gibs");
      expect(heal.healed).toBe(false);
      expect(heal.hint).toEqual({ kind: "no-data" });
      expect(storage.writes).toEqual([]);
    });

    it("explicit bad date with no real day in the window: kept under the no-data hint", async () => {
      const storage = recordingStorage({ "radar.satelliteDate": "2026-12-03", "radar.satelliteDateSeeded": "" });
      const fetchImpl = policyFetch({ "2026-12-03": "missing" });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal.date).toBe("2026-12-03");
      expect(heal.product).toBe("gibs");
      expect(heal.healed).toBe(false);
      expect(heal.hint).toEqual({ kind: "no-data" });
      expect(storage.writes).toEqual([]);
    });

    it("a same-date PRODUCT swap heals too (the Terra ingest-gap state, 2026-12-07)", async () => {
      // Stored pair (gibs, today) is 404 while Aqua serves the SAME day:
      // the date does not move, the product does — healed must be true so
      // the caller rebuilds the source on the new route.
      const storage = recordingStorage({
        "radar.satelliteDate": "2026-12-03",
        "radar.satelliteDateSeeded": "",
        "radar.satelliteProduct": "gibs",
      });
      const fetchImpl = policyFetch({ "2026-12-03": { gibs: "missing", "gibs-aqua": "real" } });
      const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
      expect(heal).toEqual({
        product: "gibs-aqua",
        date: "2026-12-03",
        state: "missing",
        healed: true,
        hint: { kind: "switched", wanted: "2026-12-03" },
      });
      expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
      expect(storage.writes).toContain("radar.satelliteDateWanted=2026-12-03");
    });
  });

  describe("probeSatelliteDate z0 sampling (fix wave 2026-12-04)", () => {
    const dark = (blackFrac: number, distinct = 1000) => async () => ({ blackFrac, distinct });

    it("reads 0/0/0 alongside the z2 set — a real whole-world tile is imagery", async () => {
      const urls: string[] = [];
      const fetchImpl = (async (input: unknown) => {
        urls.push(String(input));
        const coord = String(input).includes("0/0/0") ? "0/0/0" : "z2";
        return tileRes(200, bytes(...Array.from(coord, (c) => c.charCodeAt(0))));
      }) as unknown as typeof fetch;
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl)).toBe("real");
      expect(urls.some((u) => u.includes("/0/0/0."))).toBe(true);
    });

    it("all-black day: z0 rides in the byte-identical set (uniform, not real)", async () => {
      const fetchImpl = (async () => tileRes(200, bytes(0x00, 0x01))) as unknown as typeof fetch;
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl)).toBe("uniform");
    });

    it("a dithered-black z0 disqualifies the day even when its bytes differ (the 2026-12-02 trap)", async () => {
      // z0 ≠ the byte-identical z2 placeholder (JPEG dither noise on black),
      // but 99.5 % black px — the luma check must veto it.
      const fetchImpl = (async (input: unknown) =>
        tileRes(200, String(input).includes("0/0/0") ? bytes(0x01, 0x02) : bytes(0xff, 0x00))) as unknown as typeof fetch;
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl, dark(0.995, 134))).toBe("uniform");
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl, dark(0.38))).toBe("real");
      // A tile that is 99.5 % black but NOISY (a real night side: 12k colors)
      // is imagery, not the placeholder:
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl, dark(0.995, 12_000))).toBe("real");
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl, async () => null)).toBe("real"); // undecodable → bytes-only
    });

    it("a black z0 vetoes the day even with real z2 imagery (the boot renders coarse tiles)", async () => {
      // The mirrored trap z2-only missed: 2/0/1 differs (some child filled)
      // while the whole-world tile the boot view paints is still black.
      const fetchImpl = (async (input: unknown) =>
        tileRes(200, String(input).includes("2/0/1") ? bytes(0x0a, 0x0b) : bytes(0xff, 0x00))) as unknown as typeof fetch;
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl, dark(0.99, 1))).toBe("uniform");
      expect(await probeSatelliteDate("gibs", "2026-11-02", fetchImpl, dark(0.2))).toBe("real");
    });

    it("samples the deep-zoom set — coarse tiles alone cannot prove a day (the 2026-12-05 trap)", async () => {
      // Progressive publication measured live twice: 2026-12-04 answered real
      // z2 tiles while the centre-view z3/z4 tiles were STILL the placeholder,
      // and 2026-12-05 had 12-04 published at z0–z2 (the old probe's whole
      // set) with every z3+ tile 502-ing — the z0–z2 probe called that day
      // real while the user's z3–z7 view was a 502 field. The set reaches z4.
      const urls: string[] = [];
      const fetchImpl = (async (input: unknown) => {
        urls.push(String(input));
        const deep = String(input).includes("/4/");
        return tileRes(200, deep ? bytes(0xff, 0x00) : bytes(0x0a, 0x0b, String(input).length));
      }) as unknown as typeof fetch;
      // z4 samples placeholder-dark → vetoed despite differing coarse tiles:
      expect(await probeSatelliteDate("gibs", "2026-12-04", fetchImpl, dark(0.99, 1))).toBe("uniform");
      expect(urls.some((u) => u.includes("/0/0/0."))).toBe(true);
      expect(urls.some((u) => u.includes("/1/0/0."))).toBe(true);
      expect(urls.some((u) => u.includes("/2/0/1."))).toBe(true);
      expect(urls.some((u) => u.includes("/4/6/4."))).toBe(true);
      expect(urls.some((u) => u.includes("/4/3/6."))).toBe(true);
      // Undecodable → the byte rule alone (degraded, never worse than before).
      expect(await probeSatelliteDate("gibs", "2026-12-04", fetchImpl, async () => null)).toBe("real");
    });
  });
});

// Wave 21 (2026-12-07): single-product pinning was the flaw. Terra ingest gaps
// (measured live: MODIS_Terra 404 for 12-05..12-07 while Aqua/NOAA20 served
// real 13–20 kB tiles for the SAME days) must fall through the publication
// priority per date: gibs-aqua → gibs-noaa20 → gibs. The strict per-(product,
// date) probe rule is UNCHANGED — a fresh day with a straggler placeholder
// tile is vetoed and the walk moves on.
describe("multi-product GIBS resolution (wave 21, 2026-12-07)", () => {
  const now = new Date("2026-12-03T14:40:00Z");
  const bytes = (...v: number[]): ArrayBuffer => new Uint8Array(v).buffer;
  const tileRes = (status: number, body?: ArrayBuffer): Response =>
    ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => body ?? new ArrayBuffer(0) }) as unknown as Response;
  type Policy = "real" | "uniform" | "missing" | "throw";
  type DatePolicy = Policy | Partial<Record<SatProduct, Policy>>;
  // Same product-aware fixture as the wave-2026-12-03 describe above.
  function policyFetch2(pol: Record<string, DatePolicy>): typeof fetch {
    return (async (input: unknown) => {
      const m = String(input).match(/\/tiles\/(gibs|gibs-aqua|gibs-noaa20)\/(\d{4}-\d{2}-\d{2})\/(.+)\.jpg/);
      if (!m) throw new Error(`not a gibs tile: ${String(input)}`);
      const [, product, date, coord] = m as unknown as [string, SatProduct, string, string];
      const entry = pol[date];
      const p = typeof entry === "string" ? entry : entry?.[product] ?? "throw";
      if (p === "throw") throw new Error("offline");
      if (p === "missing") return tileRes(502);
      if (p === "uniform") return tileRes(200, bytes(0xff, 0x00, 0x11));
      return tileRes(200, bytes(...Array.from(`${product}:${coord}`, (c) => c.charCodeAt(0))));
    }) as unknown as typeof fetch;
  }

  it("SAT_PRODUCT_ORDER is Aqua → NOAA20 → Terra (legacy fallback last)", () => {
    expect([...SAT_PRODUCT_ORDER]).toEqual(["gibs-aqua", "gibs-noaa20", "gibs"]);
  });

  it("picks the priority product per date: Aqua missing + NOAA20 real resolves NOAA20", async () => {
    const storage = recordingStorage();
    const fetchImpl = policyFetch2({ "2026-12-03": { "gibs-aqua": "missing", "gibs-noaa20": "real" } });
    expect(await resolveSatelliteDate(fetchImpl, storage, now)).toEqual({ product: "gibs-noaa20", date: "2026-12-03" });
    expect(storage.writes).toContain("radar.satelliteProduct=gibs-noaa20");
  });

  it("same-day publication: TODAY is walked first, not yesterday (Aqua/NOAA20 are NRT)", async () => {
    const storage = recordingStorage();
    const fetchImpl = policyFetch2({ "2026-12-03": { "gibs-aqua": "real" } });
    expect(await resolveSatelliteDate(fetchImpl, storage, now)).toEqual({ product: "gibs-aqua", date: "2026-12-03" });
  });

  it("all products missing today, Aqua real yesterday: today is skipped", async () => {
    const storage = recordingStorage();
    const fetchImpl = policyFetch2({ "2026-12-03": "missing", "2026-12-02": { "gibs-aqua": "real" } });
    expect(await resolveSatelliteDate(fetchImpl, storage, now)).toEqual({ product: "gibs-aqua", date: "2026-12-02" });
  });

  it("a straggler placeholder tile vetoes an otherwise-fresh day (the 2026-12-07 Aqua measurement)", async () => {
    // Measured live 2026-12-07: Aqua 4/6/4 real (18901 B) but 4/3/6 = 1665 B
    // md5 f919d4e9 — the identical NASA all-black placeholder. A day with a
    // dark straggler must NOT be chosen; the walk moves to the next (product,
    // date): here yesterday's fully-clean Aqua day.
    const placeholder = bytes(0x01, 0x02);
    const stragglerFetch = (async (input: unknown) => {
      const u = String(input);
      if (u.startsWith("/tiles/gibs-aqua/2026-12-03/"))
        return u.includes("4/3/6") ? tileRes(200, placeholder) : tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
      if (u.startsWith("/tiles/gibs-aqua/2026-12-02/"))
        return tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
      return tileRes(502); // noaa20/terra: the ingest gap
    }) as unknown as typeof fetch;
    const dark = async (buf: ArrayBuffer) =>
      buf.byteLength === 2 ? { blackFrac: 1, distinct: 1 } : { blackFrac: 0.2, distinct: 900 };
    const probe = (p: SatProduct, d: string, f: typeof fetch) => probeSatelliteDate(p, d, f, dark);
    const storage = recordingStorage();
    expect(await resolveSatelliteDate(stragglerFetch, storage, now, undefined, probe)).toEqual({
      product: "gibs-aqua",
      date: "2026-12-02",
    });
    expect(storage.writes).toContain("radar.satelliteDate=2026-12-02");
    expect(storage.writes).toContain("radar.satelliteProduct=gibs-aqua");
  });

  it("viewport softening threads into the SEED walk: dark straggler + real viewport seeds the fresher day", async () => {
    // m18 (2026-12-23): the seed walked STRICT while heal was softened, so a
    // fresh boot seeded the older day and the 10-min recheck "upgraded" it
    // minutes later. Live shape: 2026-12-22 placeholder-dark 4/6/4 over the
    // Pacific, real over the coast.
    const placeholder = bytes(0x01, 0x02);
    const mk = (viewDark: boolean): typeof fetch =>
      (async (input: unknown) => {
        const u = String(input);
        if (u.startsWith("/tiles/gibs-aqua/2026-12-03/")) {
          if (u.includes("4/6/4") || (viewDark && u.includes("5/7/12"))) return tileRes(200, placeholder);
          return tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
        }
        if (u.startsWith("/tiles/gibs-aqua/2026-12-02/"))
          return tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
        return tileRes(502);
      }) as unknown as typeof fetch;
    const dark = async (buf: ArrayBuffer) =>
      buf.byteLength === 2 ? { blackFrac: 1, distinct: 1 } : { blackFrac: 0.2, distinct: 900 };
    const probe = (p: SatProduct, d: string, f: typeof fetch, viewTile?: string) =>
      probeSatelliteDate(p, d, f, dark, viewTile);
    const open = recordingStorage();
    expect(await resolveSatelliteDate(mk(false), open, now, undefined, probe, "5/7/12")).toEqual({
      product: "gibs-aqua",
      date: "2026-12-03",
    });
    // A dark viewport re-vetoes the same day — the softening is viewport-
    // conditional, never a blanket relax.
    const darkView = recordingStorage();
    expect(await resolveSatelliteDate(mk(true), darkView, now, undefined, probe, "5/7/12")).toEqual({
      product: "gibs-aqua",
      date: "2026-12-02",
    });
  });

  it("hole-rate cap threads into the SEED walk: mostly-dark young day is walked past", async () => {
    // 2026-12-24 shape: young day REAL over one slice, placeholder-dark at
    // most world samples, viewport tile already carrying a slice. Softening
    // must not seed it — the user at world zoom gets a field of holes.
    const placeholder = bytes(0x01, 0x02);
    const youngFetch = (async (input: unknown) => {
      const u = String(input);
      if (u.startsWith("/tiles/gibs-aqua/2026-12-03/")) {
        if (u.includes("0/0/0") || u.includes("4/6/4") || u.includes("4/3/6")) return tileRes(200, placeholder);
        return tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
      }
      if (u.startsWith("/tiles/gibs-aqua/2026-12-02/"))
        return tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
      return tileRes(502);
    }) as unknown as typeof fetch;
    const dark = async (buf: ArrayBuffer) =>
      buf.byteLength === 2 ? { blackFrac: 1, distinct: 1 } : { blackFrac: 0.2, distinct: 900 };
    const probe = (p: SatProduct, d: string, f: typeof fetch, viewTile?: string) =>
      probeSatelliteDate(p, d, f, dark, viewTile);
    const storage = recordingStorage();
    expect(await resolveSatelliteDate(youngFetch, storage, now, undefined, probe, "5/7/12")).toEqual({
      product: "gibs-aqua",
      date: "2026-12-02",
    });
  });

  it("resolveBasemap forwards the boot viewTile to every seed probe call", async () => {
    const storage = recordingStorage({ "radar.basemap": "gibs" });
    const seen: (string | undefined)[] = [];
    const probe = (p: SatProduct, d: string, f: typeof fetch, viewTile?: string): Promise<SatDateProbe> => {
      seen.push(viewTile);
      void p;
      void f;
      return Promise.resolve(d === "2026-12-01" ? "real" : "missing");
    };
    const choice = await resolveBasemap(throwingFetch(), storage, probe, new Date("2026-12-03T08:00:00Z"), "5/7/12");
    expect(choice).toBe("gibs");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((v) => v === "5/7/12")).toBe(true);
    expect(storage.getItem("radar.satelliteDate")).toBe("2026-12-01");
  });

  it("probe cache keys are per-product: a Terra 'missing' never vetoes an Aqua 'real'", async () => {
    const session = recordingStorage();
    const probe = makeCachedSatProbe(session, () => 1000);
    expect(await probe("gibs", "2026-12-03", policyFetch2({ "2026-12-03": { gibs: "missing" } }))).toBe("missing");
    const aquaReal = policyFetch2({ "2026-12-03": { gibs: "missing", "gibs-aqua": "real" } });
    expect(await probe("gibs-aqua", "2026-12-03", aquaReal)).toBe("real");
    expect(session.map.has("radar.satProbe.gibs:2026-12-03")).toBe(true);
    expect(session.map.has("radar.satProbe.gibs-aqua:2026-12-03")).toBe(true);
  });
});

// Fix wave 2026-12-07 (Firefox raster-crash saga): GIBS publication is
// progressive PER ZOOM — coarse zooms publish FIRST — so the probe must reach
// into the deep zooms the user's view actually requests, and the boot budget's
// fallback must prefer a date the probe cache already vouched for over the
// blind yesterday default (which rendered an unpublished day on 2026-12-05).
describe("PROBE_TILES zoom coverage (fix wave 2026-12-07)", () => {
  const bytes = (...v: number[]): ArrayBuffer => new Uint8Array(v).buffer;
  const tileRes = (status: number, body?: ArrayBuffer): Response =>
    ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => body ?? new ArrayBuffer(0) }) as unknown as Response;

  it("is z0 + z1 + z2 + two z4 samples — deep enough to catch half-published days", () => {
    expect([...PROBE_TILES]).toEqual(["0/0/0", "1/0/0", "2/0/1", "4/6/4", "4/3/6"]);
  });

  it("a day whose z4 tiles 502 while every coarse tile answers is MISSING, not real", async () => {
    // The 2026-12-05 live state of 12-04: z0–z2 (the old probe's whole set)
    // published, every z3+ tile 502-ing. The widened set reports missing.
    const fetchImpl = (async (input: unknown) =>
      String(input).includes("/4/")
        ? tileRes(502)
        : tileRes(200, bytes(0x0a, 0x0b, String(input).length))) as unknown as typeof fetch;
    expect(await probeSatelliteDate("gibs", "2026-12-04", fetchImpl)).toBe("missing");
  });

  it("a day whose z4 tiles are byte-identical black while coarse tiles vary is UNIFORM", async () => {
    // The 2026-12-04 live trap: real z0–z2 over still-placeholder z4 (200s,
    // not 502s). Bytes alone cannot see it once the z4 pair differs from the
    // coarse tiles; the placeholder-dark veto on the z4 samples catches it.
    const fetchImpl = (async (input: unknown) => {
      const m = String(input).match(/\/tiles\/(?:gibs|gibs-aqua|gibs-noaa20)\/[\d-]+\/(.+)\.jpg/);
      const coord = m ? m[1] : "x";
      return coord.startsWith("4/")
        ? tileRes(200, bytes(0xff, 0x00))
        : tileRes(200, bytes(...Array.from(coord, (c) => c.charCodeAt(0))));
    }) as unknown as typeof fetch;
    const dark = async (buf: ArrayBuffer) =>
      buf.byteLength === 2 ? { blackFrac: 1, distinct: 1 } : { blackFrac: 0.3, distinct: 500 };
    expect(await probeSatelliteDate("gibs", "2026-12-04", fetchImpl, dark)).toBe("uniform");
  });
});

// The budget-overrun fallback's pure core: scan the probe-cache entries
// makeCachedSatProbe writes (radar.satProbe.<product>:<date>) for a real
// verdict a still-fresh probe vouched for. Render-time preference only —
// never storage. Wave 21: the product is parsed from the key.
describe("newestCachedRealDate — probe-cache scan (fix wave 2026-12-07)", () => {
  const t0 = new Date("2026-12-07T12:00:00Z").getTime();
  const entry = (state: string, at: number): string => JSON.stringify({ state, at });

  it("returns the newest cached REAL verdict within TTL (product from the key)", () => {
    const session = recordingStorage({
      "radar.satProbe.gibs-aqua:2026-12-06": entry("real", t0 - 60_000),
      "radar.satProbe.gibs-aqua:2026-12-05": entry("real", t0 - 60_000),
    });
    expect(newestCachedRealDate(session, t0)).toEqual({ product: "gibs-aqua", date: "2026-12-06" });
  });

  it("same-day ties resolve by publication priority, not key order", () => {
    const session = recordingStorage({
      "radar.satProbe.gibs-noaa20:2026-12-06": entry("real", t0 - 60_000),
      "radar.satProbe.gibs-aqua:2026-12-06": entry("real", t0 - 60_000),
    });
    expect(newestCachedRealDate(session, t0)).toEqual({ product: "gibs-aqua", date: "2026-12-06" });
  });

  it("skips newer dates whose verdict is not real", () => {
    const session = recordingStorage({
      "radar.satProbe.gibs-aqua:2026-12-06": entry("missing", t0 - 60_000),
      "radar.satProbe.gibs-aqua:2026-12-05": entry("uniform", t0 - 60_000),
      "radar.satProbe.gibs-noaa20:2026-12-04": entry("real", t0 - 60_000),
    });
    expect(newestCachedRealDate(session, t0)).toEqual({ product: "gibs-noaa20", date: "2026-12-04" });
  });

  it("respects the TTL (boundary inclusive like the probe cache itself)", () => {
    const session = recordingStorage({
      "radar.satProbe.gibs-aqua:2026-12-06": entry("real", t0 - SAT_PROBE_TTL_MS - 1), // expired
      "radar.satProbe.gibs-aqua:2026-12-05": entry("real", t0 - SAT_PROBE_TTL_MS), // exactly fresh
    });
    expect(newestCachedRealDate(session, t0)).toEqual({ product: "gibs-aqua", date: "2026-12-05" });
    const staleOnly = recordingStorage({ "radar.satProbe.gibs-aqua:2026-12-06": entry("real", t0 - SAT_PROBE_TTL_MS - 1) });
    expect(newestCachedRealDate(staleOnly, t0)).toBeNull();
  });

  it("ignores corrupt, malformed, and pre-product (un-namespaced) entries", () => {
    const session = recordingStorage({
      "radar.satProbe.gibs-aqua:2026-12-06": "{not json",
      "radar.satProbe.gibs-aqua:2026-12-05": JSON.stringify({ at: t0 }), // no state
      "radar.satProbe.gibs-aqua:2026-12-04": JSON.stringify({ state: "real" }), // no at
      "radar.satProbe.gibs-aqua:2026-12-03": JSON.stringify([1, 2, 3]), // not an object
      "radar.satProbe.2026-12-02": entry("real", t0 - 60_000), // legacy key: no product segment
      "radar.satProbe.nosuch:2026-12-01": entry("real", t0 - 60_000), // unknown product
      "radar.satProbe.gibs-aqua:2026-12-02": entry("real", t0 - 60_000),
    });
    expect(newestCachedRealDate(session, t0)).toEqual({ product: "gibs-aqua", date: "2026-12-02" });
  });

  it("never reads older than maxBack days", () => {
    const session = recordingStorage({ "radar.satProbe.gibs-aqua:2026-11-30": entry("real", t0 - 60_000) }); // back 7
    expect(newestCachedRealDate(session, t0)).toEqual({ product: "gibs-aqua", date: "2026-11-30" });
    expect(newestCachedRealDate(session, t0, 6)).toBeNull();
  });

  it("an absent session or throwing storage yields null", () => {
    expect(newestCachedRealDate(undefined, t0)).toBeNull();
    expect(newestCachedRealDate(throwingStorage(), t0)).toBeNull();
  });
});

// The chain itself: on a boot-budget overrun the heal fallback prefers
// cached-real → stored (explicit honored) → the blind default, and never
// rewrites storage — the runtime watchdog stays the backstop. Wave 21: the
// preferred fallback is the cached (product, date) pair.
describe("heal budget-overrun fallback — cached real beats the blind default (fix wave 2026-12-07)", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const t0 = now.getTime();
  const entry = (state: string, at: number): string => JSON.stringify({ state, at });
  const slowFetch = (async () => {
    await new Promise((r) => setTimeout(r, 300)); // overrun the 30 ms deadline
    return { ok: false, status: 502, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as Response;
  }) as unknown as typeof fetch;

  it("overrun picks the newest cached REAL pair over the stored default, writing nothing", async () => {
    const storage = recordingStorage(); // blind default would be 2026-12-06
    const session = recordingStorage({
      "radar.satProbe.gibs-aqua:2026-12-06": entry("missing", t0 - 60_000),
      "radar.satProbe.gibs-noaa20:2026-12-01": entry("real", t0 - 60_000),
    });
    const heal = await healStaleSatelliteDate(slowFetch, storage, now, undefined, 30, undefined, session);
    expect(heal.date).toBe("2026-12-01");
    expect(heal.product).toBe("gibs-noaa20");
    expect(heal.state).toBe("network"); // still inconclusive: healed stays false
    expect(heal.healed).toBe(false);
    expect(heal.hint).toEqual({ kind: "none" });
    expect(storage.writes).toEqual([]); // render-time preference — never a storage rewrite
  });

  it("overrun with no usable cache keeps the stored date (an explicit pick honored)", async () => {
    const storage = recordingStorage({ "radar.satelliteDate": "2026-11-20", "radar.satelliteDateSeeded": "" });
    const session = recordingStorage({ "radar.satProbe.gibs-aqua:2026-12-06": entry("missing", t0 - 60_000) });
    const heal = await healStaleSatelliteDate(slowFetch, storage, now, undefined, 30, undefined, session);
    expect(heal.date).toBe("2026-11-20");
    expect(heal.product).toBe("gibs"); // stored-less pair defaults to the legacy Terra product
    expect(storage.writes).toEqual([]);
  });

  it("no session storage: the overrun behaves exactly as before (the blind default)", async () => {
    const storage = recordingStorage();
    const heal = await healStaleSatelliteDate(slowFetch, storage, now, undefined, 30, undefined, undefined);
    expect(heal.date).toBe("2026-12-06");
    expect(heal.product).toBe("gibs");
  });

  it("a COMPLETED heal is unaffected by cached verdicts — the probe wins", async () => {
    const storage = recordingStorage({ "radar.satelliteDate": "2026-12-05", "radar.satelliteDateSeeded": "" });
    const session = recordingStorage({ "radar.satProbe.gibs-aqua:2026-12-01": entry("real", t0 - 60_000) });
    const realAt = (status: number) =>
      (async (input: unknown) =>
        ({
          ok: status === 200,
          status,
          arrayBuffer: async () => new Uint8Array(Array.from(String(input), (c) => c.charCodeAt(0))),
        }) as unknown as Response) as unknown as typeof fetch;
    const heal = await healStaleSatelliteDate(realAt(200), storage, now, undefined, 5000, undefined, session);
    expect(heal).toEqual({ product: "gibs", date: "2026-12-05", state: "real", healed: false, hint: { kind: "none" } });
    expect(storage.writes).toEqual([]);
  });
});

// Wave 14 §B/§C: satellite styles ride the server's source-namespaced local
// routes (server/tilecache.ts sibling) — relative URLs, keyless, no
// third-party host at runtime (spec R10).
describe("gibsStyle / cloudlessStyle", () => {
  it("gibs carries the date segment and z9 jpg settings", () => {
    const s = gibsStyle("2026-11-30");
    const src = s.sources?.[SAT_SOURCE_ID] as Record<string, unknown>;
    expect(src.type).toBe("raster");
    expect(src.tiles).toEqual(["/tiles/gibs/2026-11-30/{z}/{x}/{y}.jpg"]);
    expect(gibsTilesUrl("2026-01-05")).toBe("/tiles/gibs/2026-01-05/{z}/{x}/{y}.jpg");
    expect(tilesUrlFor("gibs", "2026-01-05")).toBe("/tiles/gibs/2026-01-05/{z}/{x}/{y}.jpg");
    expect(src.maxzoom).toBe(9); // GIBS GoogleMapsCompatible_Level9
    expect(src.tileSize).toBe(256);
    const attr = String(src.attribution);
    expect(attr).toContain("NASA GIBS");
    expect(attr).toContain("Terra"); // multi-product attribution (wave 21)
    expect(attr).toContain("Aqua");
    expect(attr).toContain("VIIRS");
    const layer = s.layers?.[0] as Record<string, unknown>;
    expect(layer.id).toBe(SAT_LAYER_ID);
    expect(layer.type).toBe("raster");
    expect(layer.source).toBe(SAT_SOURCE_ID);
    expect(s.glyphs).toContain("{fontstack}/{range}.pbf");
  });

  it("a GIBS product lands on its own dated route (gibsTilesUrl is the gibs alias)", () => {
    expect(tilesUrlFor("gibs-aqua", "2026-12-07")).toBe("/tiles/gibs-aqua/2026-12-07/{z}/{x}/{y}.jpg");
    expect(tilesUrlFor("gibs-noaa20", "2026-12-07")).toBe("/tiles/gibs-noaa20/2026-12-07/{z}/{x}/{y}.jpg");
    const src = gibsStyle("2026-12-07", "gibs-aqua").sources?.[SAT_SOURCE_ID] as Record<string, unknown>;
    expect(src.tiles).toEqual(["/tiles/gibs-aqua/2026-12-07/{z}/{x}/{y}.jpg"]);
    // Omitted product keeps the legacy Terra route (source id stays "satellite").
    expect((gibsStyle("2026-12-07").sources?.[SAT_SOURCE_ID] as Record<string, unknown>).tiles).toEqual([
      "/tiles/gibs/2026-12-07/{z}/{x}/{y}.jpg",
    ]);
  });

  it("satellite rasters never cross-fade (raster draw-crash class, mitigation 2026-12-07)", () => {
    // maplibre 5.24.1 registers every tile reload into a 300 ms fade set,
    // and a fade member whose load failed (a 502 tile — the satellite
    // failure mode) is still drawn by the cross-fade pass and throws on the
    // texture-less tile (Firefox draw_raster "texture is undefined"; Chrome
    // "reading 'bind' at Object.raster"). Fade registration is gated on
    // `_rasterFadeDuration > 0`, so 0 closes that door. Mitigation only —
    // the coverage/reload path throws too mid-churn; the structural fix is
    // that the watchdog heals by REBUILDING the source (main.ts), never
    // re-serving a poisoned tile cache.
    const fadeOf = (layer: unknown): unknown =>
      (layer as { paint?: Record<string, unknown> }).paint?.["raster-fade-duration"];
    for (const style of [gibsStyle("2026-11-28"), cloudlessStyle()]) {
      expect(fadeOf(style.layers?.[0])).toBe(0);
    }
    const stack = satelliteStyle("gibs", { date: "2026-11-28", blend: 60 });
    for (const layer of stack.layers ?? []) {
      if (layer.type === "raster") expect(fadeOf(layer)).toBe(0);
    }
  });

  it("cloudless is undated, z14, with the verbatim EOX attribution", () => {
    const s = cloudlessStyle();
    const src = s.sources?.[SAT_SOURCE_ID] as Record<string, unknown>;
    expect(src.tiles).toEqual([cloudlessTilesUrl()]);
    expect(cloudlessTilesUrl()).toBe("/tiles/cloudless/{z}/{x}/{y}.jpg");
    expect((src.tiles as string[])[0]).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(src.maxzoom).toBe(14);
    expect(src.tileSize).toBe(256);
    const attr = String(src.attribution);
    expect(attr).toContain("Sentinel-2 cloudless");
    expect(attr).toContain("EOX IT Services GmbH");
    expect(attr).toContain("Contains modified Copernicus Sentinel data 2025");
  });

  // Wave 22 deep-zoom pair. The CLIENT template is the plain local route with
  // positional {x}/{y}: maplibre always substitutes {x} then {y}, and the
  // ArcGIS {z}/{y}/{x} order lives server-side in the source url() builder —
  // never spelled out here.
  it("esri and usgs are undated z19 satellite sources on their local routes", () => {
    const cases = [
      ["esri", "/tiles/esri/{z}/{x}/{y}.jpg", esriTilesUrl()],
      ["usgs", "/tiles/usgs/{z}/{x}/{y}.jpg", usgsTilesUrl()],
    ] as const;
    for (const [choice, url, helper] of cases) {
      const src = satelliteSource(choice, "2026-11-30") as unknown as Record<string, unknown>;
      expect(helper).toBe(url);
      expect(src.type).toBe("raster");
      expect(src.tiles).toEqual([url]);
      expect((src.tiles as string[])[0]).not.toMatch(/\d{4}-\d{2}-\d{2}/); // undated, like cloudless
      expect(src.maxzoom).toBe(19);
      expect(src.tileSize).toBe(256);
    }
    const esri = String((satelliteSource("esri", "") as unknown as Record<string, unknown>).attribution);
    expect(esri).toContain("Esri");
    expect(esri).toContain("Maxar");
    expect(esri).toContain("Earthstar Geographics");
    expect(String((satelliteSource("usgs", "") as unknown as Record<string, unknown>).attribution)).toBe(
      "USGS The National Map",
    );
  });

  it("neither builder reaches a third-party host or carries a key", () => {
    for (const s of [
      gibsStyle("2026-11-30"),
      gibsStyle("2026-11-30", "gibs-aqua"),
      gibsStyle("2026-11-30", "gibs-noaa20"),
      cloudlessStyle(),
      satelliteStyle("esri", { date: "2026-11-30", blend: 100 }),
      satelliteStyle("usgs", { date: "2026-11-30", blend: 100 }),
    ]) {
      const json = JSON.stringify(s);
      expect(json).not.toContain("nasa");
      expect(json).not.toContain("eox");
      expect(json).not.toContain("arcgis");
      expect(json).not.toContain("nationalmap");
      expect(json).not.toContain("http://");
      expect(json).not.toContain("?");
    }
    // Attribution strings may carry display hosts, tile URLs may not:
    const tiles = [gibsStyle("2026-11-30"), cloudlessStyle()].map(
      (s) => (s.sources?.[SAT_SOURCE_ID] as Record<string, unknown>).tiles as string[],
    );
    for (const t of tiles) for (const u of t) expect(u.startsWith("/tiles/")).toBe(true);
  });
});

describe("satelliteStyle — blend stack (wave 22 label overlay)", () => {
  it("blend 100 is pure satellite: no label overlay", () => {
    const s = satelliteStyle("gibs", { date: "2026-11-30", blend: 100 });
    expect(s.sources?.[CARTO_LABELS_ID]).toBeUndefined();
    expect(s.layers?.map((l) => l.id)).toEqual([SAT_LAYER_ID]);
  });

  it("blend < 100 keeps the satellite at full opacity and overlays roads under labels", () => {
    // Every undated satellite choice joins the stack the same way (wave 22;
    // the roads reference joins it wave 27).
    for (const choice of ["cloudless", "esri", "usgs"] as const) {
      const s = satelliteStyle(choice, { date: "2026-11-30", blend: 60 });
      expect(s.layers?.map((l) => l.id)).toEqual([SAT_LAYER_ID, ESRI_ROADS_ID, CARTO_LABELS_ID]);
      const sat = s.layers?.[0] as unknown as Record<string, Record<string, number>>;
      // The whole point of the fix: imagery never alpha-mixes toward a dark base.
      expect(sat.paint["raster-opacity"]).toBeUndefined();
      const roadSrc = s.sources?.[ESRI_ROADS_ID] as Record<string, unknown>;
      expect(roadSrc.tiles).toEqual([`/tiles/${ESRI_ROADS_ID}/{z}/{x}/{y}.png`]);
      expect(roadSrc.tileSize).toBe(256);
      const src = s.sources?.[CARTO_LABELS_ID] as Record<string, unknown>;
      expect(src.tiles).toEqual([`/tiles/${CARTO_LABELS_ID}/{z}/{x}/{y}.png`]);
      expect(src.tileSize).toBe(256); // @2x upstream, same retina spelling as carto
      for (const idx of [1, 2]) {
        const layer = s.layers?.[idx] as unknown as Record<string, Record<string, number>>;
        expect(layer.paint["raster-opacity"]).toBe(0.4); // (100 − blend) %
      }
    }
  });

  it("no label overlay when carto is unavailable — the keyless roads overlay still rides", () => {
    const s = satelliteStyle("gibs", { date: "2026-11-30", blend: 40, cartoAvailable: false });
    expect(s.sources?.[CARTO_LABELS_ID]).toBeUndefined();
    expect(s.sources?.[ESRI_ROADS_ID]).toBeDefined();
    expect(s.layers?.map((l) => l.id)).toEqual([SAT_LAYER_ID, ESRI_ROADS_ID]);
  });

  it("a stack on a GIBS product routes the satellite source through it", () => {
    const s = satelliteStyle("gibs", { date: "2026-12-07", blend: 100, product: "gibs-aqua" });
    const src = s.sources?.[SAT_SOURCE_ID] as Record<string, unknown>;
    expect(src.tiles).toEqual(["/tiles/gibs-aqua/2026-12-07/{z}/{x}/{y}.jpg"]);
    // cloudless ignores the product entirely (its own undated source):
    const c = satelliteStyle("cloudless", { date: "2026-12-07", blend: 100, product: "gibs-aqua" });
    expect((c.sources?.[SAT_SOURCE_ID] as Record<string, unknown>).tiles).toEqual(["/tiles/cloudless/{z}/{x}/{y}.jpg"]);
    // …and so do the wave-22 deep-zoom choices:
    for (const [choice, url] of [
      ["esri", "/tiles/esri/{z}/{x}/{y}.jpg"],
      ["usgs", "/tiles/usgs/{z}/{x}/{y}.jpg"],
    ] as const) {
      const s = satelliteStyle(choice, { date: "2026-12-07", blend: 100, product: "gibs-aqua" });
      expect((s.sources?.[SAT_SOURCE_ID] as Record<string, unknown>).tiles).toEqual([url]);
    }
  });
});

// Wave 27-A render-stage cap: `radar.mapLod` gives up stages of raster
// render detail, materialized as the raster sources' maxzoom — over-zoom
// past maxzoom is maplibre's default over-scale, which IS the cap rendering.
// At cap 0 nothing may change: the cap-0 source shapes are pinned byte-for-
// byte because every existing fixture pins today's shapes.
describe("capSourceZoom — render-stage cap (wave 27)", () => {
  it("MIN_RENDER_ZOOM floors every natural × cap combination", () => {
    expect(MIN_RENDER_ZOOM).toBe(1);
    expect(capSourceZoom(9, 0)).toBe(9);
    expect(capSourceZoom(9, 1)).toBe(8);
    expect(capSourceZoom(9, 6)).toBe(3);
    expect(capSourceZoom(9, 99)).toBe(MIN_RENDER_ZOOM);
    expect(capSourceZoom(19, 0)).toBe(19);
    expect(capSourceZoom(19, 6)).toBe(13);
    expect(capSourceZoom(19, 99)).toBe(MIN_RENDER_ZOOM);
    expect(capSourceZoom(undefined, 0)).toBe(22); // carto's natural ceiling
    expect(capSourceZoom(undefined, 3)).toBe(19);
    expect(capSourceZoom(undefined, 99)).toBe(MIN_RENDER_ZOOM);
    expect(capSourceZoom(9, -2)).toBe(9); // a negative cap reads as no cap
  });

  it("cartoStyle carries maxzoom only while capped: cap 0 stays byte-identical", () => {
    expect(cartoStyle().sources?.carto).not.toHaveProperty("maxzoom");
    expect(cartoStyle(0).sources?.carto).not.toHaveProperty("maxzoom");
    expect(JSON.stringify(cartoStyle(0))).toBe(JSON.stringify(cartoStyle()));
    expect((cartoStyle(2).sources?.carto as Record<string, unknown>).maxzoom).toBe(20);
    expect((cartoStyle(99).sources?.carto as Record<string, unknown>).maxzoom).toBe(MIN_RENDER_ZOOM);
  });

  it("satelliteSource caps every raster branch at capSourceZoom(natural, cap)", () => {
    const naturals = {
      gibs: 9,
      cloudless: 14,
      esri: 19,
      usgs: 19,
      "patch-latest": 9,
      "patch-best": 19,
    } as const;
    for (const choice of Object.keys(naturals) as SatelliteChoice[]) {
      for (const cap of [0, 1, 3, 6]) {
        const src = satelliteSource(choice, "2026-12-21", "gibs", cap) as unknown as Record<string, unknown>;
        expect(src.maxzoom).toBe(capSourceZoom(naturals[choice], cap));
      }
    }
    // An omitted cap reads as 0: the naturals the wave-26 fixtures pin.
    expect((satelliteSource("gibs", "2026-12-21") as unknown as Record<string, unknown>).maxzoom).toBe(9);
  });

  it("satelliteStyle threads lodCap to the satellite source and the label overlay", () => {
    const s = satelliteStyle("gibs", { date: "2026-12-21", blend: 60, lodCap: 4 });
    expect((s.sources?.[SAT_SOURCE_ID] as Record<string, unknown>).maxzoom).toBe(5); // 9 − 4
    expect((s.sources?.[CARTO_LABELS_ID] as Record<string, unknown>).maxzoom).toBe(18); // 22 − 4
    const s0 = satelliteStyle("gibs", { date: "2026-12-21", blend: 60 });
    expect(s0.sources?.[CARTO_LABELS_ID]).not.toHaveProperty("maxzoom"); // cap 0 = today's shape
  });
});

// Live-swap path (plan T2, no full setStyle): remove the basemap layers +
// sources, add the new ones anchored under the lowest overlay layer; a date
// change re-adds the satellite source so maplibre refetches every tile URL.
type StubOp = string;

class MapStub {
  sources = new Map<string, Record<string, unknown>>();
  layers = new Map<string, Record<string, unknown>>();
  ops: StubOp[] = [];
  constructor(initial: Array<[string, "source" | "layer"]> = []) {
    for (const [id, kind] of initial) {
      if (kind === "layer") this.layers.set(id, { id });
      else this.sources.set(id, { id });
    }
  }
  getSource(id: string) {
    return this.sources.get(id);
  }
  getLayer(id: string) {
    return this.layers.get(id);
  }
  addSource(id: string, source: Record<string, unknown>) {
    this.ops.push(`addSource:${id}`);
    this.sources.set(id, source);
  }
  removeSource(id: string) {
    this.ops.push(`removeSource:${id}`);
    this.sources.delete(id);
  }
  addLayer(layer: Record<string, unknown>, beforeId?: string) {
    this.ops.push(`addLayer:${layer.id}${beforeId ? `<${beforeId}` : ""}`);
    this.layers.set(String(layer.id), layer);
  }
  removeLayer(id: string) {
    this.ops.push(`removeLayer:${id}`);
    this.layers.delete(id);
  }
  setPaintProperty(id: string, name: string, value: unknown) {
    this.ops.push(`paint:${id}:${name}=${String(value)}`);
  }
}

describe("applyBasemap — remove+add swap", () => {
  it("carto → gibs swaps the source and anchors at the bottom of the overlay chain", () => {
    const map = new MapStub([
      ["carto", "source"],
      ["carto", "layer"],
      ["flight-trail", "layer"],
      ["hotzone-fill", "layer"],
      ["ais-tile-outline", "layer"],
      ["region-fill", "layer"],
      ["craft-icons", "layer"],
    ]);
    applyBasemap(map, "gibs", { date: "2026-11-30", blend: 100 });
    expect(map.sources.get("carto")).toBeUndefined();
    const src = map.getSource(SAT_SOURCE_ID)!;
    expect((src as Record<string, unknown>).tiles).toEqual(["/tiles/gibs/2026-11-30/{z}/{x}/{y}.jpg"]);
    // F1 (fix wave 2026-12-01): every overlay is inserted before craft-icons,
    // so anchoring there would bury them under the new raster — the basemap
    // anchors below the LOWEST overlay present.
    expect(map.ops).toContain(`addLayer:${SAT_LAYER_ID}<flight-trail`);
    // No blend stack at 100: carto stays gone.
    expect(map.getSource("carto")).toBeUndefined();
  });

  it("a date change removes and re-adds the satellite source with the new date", () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, { tiles: ["/tiles/gibs/2026-11-29/{z}/{x}/{y}.jpg"] });
    applyBasemap(map, "gibs", { date: "2026-11-30", blend: 100 });
    expect(map.ops).toContain(`removeSource:${SAT_SOURCE_ID}`);
    expect((map.getSource(SAT_SOURCE_ID)!).tiles).toEqual(["/tiles/gibs/2026-11-30/{z}/{x}/{y}.jpg"]);
  });

  it("a same-date PRODUCT change re-adds the source on the new route (wave 21)", () => {
    // The Terra ingest-gap heal swaps the product while the date holds: the
    // source must be REBUILT (remove+add), never setTiles'd onto the new route.
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, { tiles: ["/tiles/gibs/2026-12-05/{z}/{x}/{y}.jpg"] });
    applyBasemap(map, "gibs", { date: "2026-12-05", product: "gibs-aqua", blend: 100 });
    expect(map.ops).toContain(`removeSource:${SAT_SOURCE_ID}`);
    expect((map.getSource(SAT_SOURCE_ID)!).tiles).toEqual(["/tiles/gibs-aqua/2026-12-05/{z}/{x}/{y}.jpg"]);
  });

  it("blend < 100 adds the label overlay when carto is available, never when not", () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, {});
    applyBasemap(map, "cloudless", { date: "2026-11-30", blend: 75, cartoAvailable: true });
    expect(map.getSource(CARTO_LABELS_ID)).toBeDefined();
    // The overlay draws ABOVE the satellite (both under the overlays):
    expect(map.ops.indexOf(`addLayer:${CARTO_LABELS_ID}`)).toBeGreaterThan(
      map.ops.findIndex((o) => o === `addLayer:${SAT_LAYER_ID}` || o.startsWith(`addLayer:${SAT_LAYER_ID}<`)),
    );
    const map2 = new MapStub();
    map2.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map2.sources.set(SAT_SOURCE_ID, {});
    applyBasemap(map2, "cloudless", { date: "2026-11-30", blend: 75, cartoAvailable: false });
    expect(map2.getSource(CARTO_LABELS_ID)).toBeUndefined();
  });

  it("an old blend-stack carto base under the satellite is cleared by the swap", () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.layers.set("carto", { id: "carto" }); // pre-wave-22 dark base
    map.sources.set(SAT_SOURCE_ID, {});
    map.sources.set("carto", {});
    applyBasemap(map, "gibs", { date: "2026-11-30", blend: 100 });
    expect(map.getSource("carto")).toBeUndefined();
    expect(map.layers.get("carto")).toBeUndefined();
  });

  it("satellite → carto clears the satellite source", () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, {});
    applyBasemap(map, "carto", { date: "2026-11-30", blend: 50 });
    expect(map.getSource(SAT_SOURCE_ID)).toBeUndefined();
    expect(map.layers.get(SAT_LAYER_ID)).toBeUndefined();
    expect(map.getSource("carto")).toBeDefined();
  });

  it("no anchor layer yet (early swap) still adds, unanchored", () => {
    const map = new MapStub();
    applyBasemap(map, "gibs", { date: "2026-11-30", blend: 100 });
    expect(map.ops).toContain(`addLayer:${SAT_LAYER_ID}`);
  });

  it("early swap with craft layers but no overlays falls back to craft-icons", () => {
    const map = new MapStub([["craft-icons", "layer"], ["craft-labels", "layer"]]);
    applyBasemap(map, "gibs", { date: "2026-11-30", blend: 100 });
    expect(map.ops).toContain(`addLayer:${SAT_LAYER_ID}<craft-icons`);
  });

  it("anchors at the lowest overlay present (setupStyleLayers insert order)", () => {
    const a = new MapStub([
      ["hotzone-fill", "layer"],
      ["ais-tile-outline", "layer"],
      ["region-fill", "layer"],
      ["craft-icons", "layer"],
    ]);
    applyBasemap(a, "carto", { date: "2026-11-30", blend: 100 });
    expect(a.ops).toContain(`addLayer:carto<hotzone-fill`);
    const b = new MapStub([["ais-tile-outline", "layer"], ["region-fill", "layer"], ["craft-icons", "layer"]]);
    applyBasemap(b, "carto", { date: "2026-11-30", blend: 100 });
    expect(b.ops).toContain(`addLayer:carto<ais-tile-outline`);
    const c = new MapStub([["region-fill", "layer"], ["craft-icons", "layer"]]);
    applyBasemap(c, "carto", { date: "2026-11-30", blend: 100 });
    expect(c.ops).toContain(`addLayer:carto<region-fill`);
  });

  it("the blend-stack label overlay anchors at the same bottom overlay, above the satellite layer", () => {
    const map = new MapStub([["flight-trail", "layer"], ["hotzone-fill", "layer"], ["craft-icons", "layer"]]);
    applyBasemap(map, "cloudless", { date: "2026-11-30", blend: 40, cartoAvailable: true });
    expect(map.ops).toContain(`addLayer:${CARTO_LABELS_ID}<flight-trail`);
    expect(map.ops).toContain(`addLayer:${SAT_LAYER_ID}<flight-trail`);
    expect(map.ops.indexOf(`addLayer:${SAT_LAYER_ID}<flight-trail`)).toBeLessThan(
      map.ops.indexOf(`addLayer:${CARTO_LABELS_ID}<flight-trail`),
    );
  });

  it("lodCap rides the swap onto every added source; an omitted cap stays uncapped", () => {
    const a = new MapStub([
      ["carto", "source"],
      ["carto", "layer"],
    ]);
    applyBasemap(a, "carto", { date: "2026-11-30", blend: 100, lodCap: 3 });
    expect(a.getSource("carto")?.maxzoom).toBe(19); // 22 − 3
    const b = new MapStub();
    applyBasemap(b, "gibs", { date: "2026-11-30", blend: 40, lodCap: 2, cartoAvailable: true });
    expect(b.getSource(SAT_SOURCE_ID)?.maxzoom).toBe(7); // 9 − 2
    expect(b.getSource(CARTO_LABELS_ID)?.maxzoom).toBe(20); // 22 − 2
    const c = new MapStub();
    applyBasemap(c, "gibs", { date: "2026-11-30", blend: 40 });
    expect(c.getSource(SAT_SOURCE_ID)?.maxzoom).toBe(9);
    expect(c.getSource(CARTO_LABELS_ID)).not.toHaveProperty("maxzoom");
  });
});

describe("setSatelliteBlend — label overlay opacity path", () => {
  const satMap = () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, {});
    return map;
  };

  it("never touches the satellite layer's opacity — the imagery rides at full brightness", () => {
    const map = satMap();
    setSatelliteBlend(map, 42);
    expect(map.ops.filter((o) => o.startsWith(`paint:${SAT_LAYER_ID}`))).toEqual([]);
    setSatelliteBlend(map, 100);
    expect(map.ops.filter((o) => o.startsWith(`paint:${SAT_LAYER_ID}`))).toEqual([]);
  });

  it("blend < 100 adds the label overlay at (100 − blend) % and rides its opacity", () => {
    const map = satMap();
    setSatelliteBlend(map, 42);
    expect(map.getSource(CARTO_LABELS_ID)).toBeDefined();
    expect(map.ops).toContain(`addLayer:${CARTO_LABELS_ID}`); // above sat, no overlays to anchor under
    map.ops.length = 0;
    setSatelliteBlend(map, 70); // still beneath: no second add, just the new opacity
    expect(map.ops.filter((o) => o === `addSource:${CARTO_LABELS_ID}`)).toEqual([]);
    expect(map.ops).toContain(`paint:${CARTO_LABELS_ID}:raster-opacity=0.3`);
  });

  it("back to 100 removes the overlay; crossing below again re-adds it", () => {
    const map = satMap();
    setSatelliteBlend(map, 80);
    map.ops.length = 0;
    setSatelliteBlend(map, 100);
    expect(map.getSource(CARTO_LABELS_ID)).toBeUndefined();
    expect(map.layers.get(CARTO_LABELS_ID)).toBeUndefined();
    expect(map.ops).toContain(`removeLayer:${CARTO_LABELS_ID}`);
    expect(map.ops).toContain(`removeSource:${CARTO_LABELS_ID}`);
    setSatelliteBlend(map, 55);
    expect(map.getSource(CARTO_LABELS_ID)).toBeDefined();
    expect(map.layers.get(CARTO_LABELS_ID)).toBeDefined();
  });

  it("the re-added overlay anchors under the lowest overlay present, above the satellite", () => {
    const map = satMap();
    map.layers.set("flight-trail", { id: "flight-trail" });
    map.layers.set("craft-icons", { id: "craft-icons" });
    setSatelliteBlend(map, 60);
    expect(map.ops).toContain(`addLayer:${CARTO_LABELS_ID}<flight-trail`);
  });

  it("is a no-op while the satellite layer is absent", () => {
    const map = new MapStub();
    setSatelliteBlend(map, 50);
    expect(map.ops).toEqual([]);
  });

  it("never adds the label overlay when carto is unavailable", () => {
    const map = satMap();
    setSatelliteBlend(map, 30, false);
    expect(map.getSource(CARTO_LABELS_ID)).toBeUndefined();
    expect(map.ops.filter((o) => o.startsWith(`paint:${SAT_LAYER_ID}`))).toEqual([]);
  });

  it("a live re-add re-applies the lodCap to the label source", () => {
    const map = satMap();
    setSatelliteBlend(map, 60, true, 2);
    expect(map.getSource(CARTO_LABELS_ID)?.maxzoom).toBe(20); // 22 − 2
    setSatelliteBlend(map, 100, true, 2); // removes the overlay
    setSatelliteBlend(map, 60, true); // re-added with no cap → today's shape
    expect(map.getSource(CARTO_LABELS_ID)).not.toHaveProperty("maxzoom");
  });

  it("roads join under the labels, ride the same opacity law, and leave at 100", () => {
    const map = satMap();
    setSatelliteBlend(map, 60);
    expect(map.ops).toContain(`addLayer:${ESRI_ROADS_ID}`);
    // Added first, so anchoring at the chain bottom lands it under the labels.
    expect(map.ops.indexOf(`addLayer:${ESRI_ROADS_ID}`)).toBeLessThan(map.ops.indexOf(`addLayer:${CARTO_LABELS_ID}`));
    map.ops.length = 0;
    setSatelliteBlend(map, 20);
    expect(map.ops).toContain(`paint:${ESRI_ROADS_ID}:raster-opacity=0.8`);
    expect(map.ops).toContain(`paint:${CARTO_LABELS_ID}:raster-opacity=0.8`);
    setSatelliteBlend(map, 100);
    expect(map.getSource(ESRI_ROADS_ID)).toBeUndefined();
    expect(map.layers.get(ESRI_ROADS_ID)).toBeUndefined();
  });

  it("keyless roads ride blend < 100 even when carto is unavailable", () => {
    const map = satMap();
    setSatelliteBlend(map, 30, false);
    expect(map.getSource(ESRI_ROADS_ID)).toBeDefined();
    expect(map.getSource(CARTO_LABELS_ID)).toBeUndefined();
    expect(map.ops.filter((o) => o.startsWith(`paint:${SAT_LAYER_ID}`))).toEqual([]);
  });
});

// Fix wave 2026-12-01: the two apply-path decisions main.ts makes per basemap
// change, extracted so they are testable without the DOM module.
describe("effectiveSatelliteBlend — §F4 clamp at the apply seam", () => {
  it("passes blend through when carto is available; forces 100 when not", () => {
    expect(effectiveSatelliteBlend(40, true)).toBe(40);
    expect(effectiveSatelliteBlend(0, true)).toBe(0);
    expect(effectiveSatelliteBlend(40, false)).toBe(100);
    expect(effectiveSatelliteBlend(100, false)).toBe(100);
  });
});

describe("needsBasemapReload — openfreemap is either-side (vector base lingers otherwise)", () => {
  it("reloads whenever either side of the change is openfreemap", () => {
    expect(needsBasemapReload("carto", "openfreemap")).toBe(true);
    expect(needsBasemapReload("openfreemap", "carto")).toBe(true);
    expect(needsBasemapReload("openfreemap", "gibs")).toBe(true);
    expect(needsBasemapReload("gibs", "openfreemap")).toBe(true);
    expect(needsBasemapReload("carto", "gibs")).toBe(false);
    expect(needsBasemapReload("gibs", "cloudless")).toBe(false);
    expect(needsBasemapReload("carto", "carto")).toBe(false);
  });
});

// Boot telemetry word (fix wave 2026-12-05): the three-day stale-page saga was
// debugged blind because the page never said which date it picked or why. One
// greppable info line at boot; this is its honest provenance word.
describe("satelliteBootProvenance — the boot telemetry word", () => {
  it("a heal that swapped the date is 'healed' regardless of provenance", () => {
    expect(satelliteBootProvenance(true, "explicit")).toBe("healed");
    expect(satelliteBootProvenance(true, "none")).toBe("healed");
    expect(satelliteBootProvenance(true, null)).toBe("healed");
  });
  it("an honored explicit pick is 'explicit'", () => {
    expect(satelliteBootProvenance(false, "explicit")).toBe("explicit");
  });
  it("nothing stored before the resolver ran is 'fresh' (this boot seeded it)", () => {
    expect(satelliteBootProvenance(false, "none")).toBe("fresh");
    expect(satelliteBootProvenance(false, null)).toBe("fresh");
  });
  it("a stored app-chosen day — prior seed or legacy unknown — is 'seeded'", () => {
    expect(satelliteBootProvenance(false, "seeded")).toBe("seeded");
    expect(satelliteBootProvenance(false, "unknown")).toBe("seeded");
  });
});

// Confirmed satellite days (2026-12-07, data savings): a PRODUCED "real"
// verdict — the strict five-sample probe saying the (product, date) is fully
// published — is worth certifying to the server, which then stops the 2 h
// immature-TTL revalidation for that day (GET /tiles/confirm/<product>/<date>,
// server/tilecache.ts). Cache replays certify nothing (no fresh knowledge);
// failures of the ping are invisible — the probe verdict is what matters.
describe("makeCachedSatProbe — a produced real verdict certifies the pair to the server", () => {
  const bytes = (...v: number[]): ArrayBuffer => new Uint8Array(v).buffer;
  const tileRes = (status: number, body?: ArrayBuffer): Response =>
    ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => body ?? new ArrayBuffer(0) }) as unknown as Response;
  type Policy = "real" | "uniform" | "missing" | "throw" | "confirm-down";

  // Spy fetch: serves the probe's tile policy and records /tiles/confirm/….
  // "confirm-down" answers the tiles as real but throws on the ping.
  function spyFetch(policy: Policy) {
    const confirms: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      const u = String(input);
      if (u.startsWith("/tiles/confirm/")) {
        confirms.push(u);
        if (policy === "confirm-down") throw new Error("confirm route down");
        return res(200);
      }
      const m = u.match(/\/tiles\/(gibs|gibs-aqua|gibs-noaa20)\/(\d{4}-\d{2}-\d{2})\/(.+)\.jpg/);
      if (!m) throw new Error(`not a gibs tile: ${u}`);
      if (policy === "throw") throw new Error("offline");
      if (policy === "missing") return tileRes(502);
      if (policy === "uniform") return tileRes(200, bytes(0xff, 0x00, 0x11));
      return tileRes(200, bytes(...Array.from(u, (c) => c.charCodeAt(0))));
    }) as unknown as typeof fetch;
    return { fetchImpl, confirms };
  }

  it("fires once per fresh real verdict; the cache replay certifies nothing", async () => {
    let t = Date.parse("2026-11-05T00:00:00Z"); // today gate: 2026-11-02 is a finished day
    const { fetchImpl, confirms } = spyFetch("real");
    const probe = makeCachedSatProbe(recordingStorage(), () => t);
    expect(await probe("gibs", "2026-11-02", fetchImpl)).toBe("real");
    expect(confirms).toEqual(["/tiles/confirm/gibs/2026-11-02"]);
    expect(await probe("gibs", "2026-11-02", fetchImpl)).toBe("real");
    expect(confirms).toHaveLength(1); // a replayed verdict is not new knowledge
    t += SAT_PROBE_TTL_MS + 1;
    expect(await probe("gibs", "2026-11-02", fetchImpl)).toBe("real");
    expect(confirms).toHaveLength(2); // a re-produced verdict re-certifies
  });

  it("the ping carries the probed product and date", async () => {
    const { fetchImpl, confirms } = spyFetch("real");
    expect(await makeCachedSatProbe(recordingStorage())("gibs-noaa20", "2026-12-05", fetchImpl)).toBe("real");
    expect(confirms).toEqual(["/tiles/confirm/gibs-noaa20/2026-12-05"]);
  });

  it("uniform, missing and network verdicts certify nothing", async () => {
    const rows: [Policy, "uniform" | "missing" | "network"][] = [
      ["uniform", "uniform"],
      ["missing", "missing"],
      ["throw", "network"],
    ];
    for (const [policy, verdict] of rows) {
      const { fetchImpl, confirms } = spyFetch(policy);
      expect(await makeCachedSatProbe(recordingStorage())("gibs", "2026-11-02", fetchImpl)).toBe(verdict);
      expect([policy, confirms]).toEqual([policy, []]);
    }
  });

  it("a throwing confirm ping is invisible to the verdict", async () => {
    const { fetchImpl, confirms } = spyFetch("confirm-down");
    expect(await makeCachedSatProbe(recordingStorage())("gibs-aqua", "2026-11-02", fetchImpl)).toBe("real");
    expect(confirms).toEqual(["/tiles/confirm/gibs-aqua/2026-11-02"]);
  });

  it("an absent session storage still certifies", async () => {
    const { fetchImpl, confirms } = spyFetch("real");
    expect(await makeCachedSatProbe(undefined)("gibs", "2026-11-02", fetchImpl)).toBe("real");
    expect(confirms).toEqual(["/tiles/confirm/gibs/2026-11-02"]);
  });
});

// Confirmation is for FINISHED days (2026-12-08): today keeps receiving GIBS
// slices all day, so certifying it "fully published" would be a lie and would
// freeze the young-day revalidation the server just gained (the server also
// refuses today — GET /tiles/confirm). Client symmetry: no ping for today's
// date; the strict verdict itself is unchanged. The gate rides the probe's
// own injected `now` — the same clock that times its TTLs.
describe("makeCachedSatProbe — a real verdict for today certifies nothing", () => {
  const tileRes = (status: number, body?: ArrayBuffer): Response =>
    ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => body ?? new ArrayBuffer(0) }) as unknown as Response;

  // Spy fetch answering every probe tile real (bodies unique per URL — the
  // probe rule reads identical bytes as uniform) and recording confirm pings.
  function spyFetch() {
    const confirms: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      const u = String(input);
      if (u.startsWith("/tiles/confirm/")) {
        confirms.push(u);
        return { ok: true, status: 200 } as unknown as Response;
      }
      return tileRes(200, new Uint8Array([...u].map((c) => c.charCodeAt(0))).buffer);
    }) as unknown as typeof fetch;
    return { fetchImpl, confirms };
  }

  it("today's real verdict returns without a ping; yesterday's still pings", async () => {
    const { fetchImpl, confirms } = spyFetch();
    const probe = makeCachedSatProbe(recordingStorage(), () => Date.parse("2026-12-08T09:00:00Z"));
    expect(await probe("gibs-aqua", "2026-12-08", fetchImpl)).toBe("real");
    expect(confirms).toEqual([]);
    // A different key forces a fresh probe of the finished day (a same-key
    // replay certifies nothing, by existing design).
    expect(await probe("gibs-aqua", "2026-12-07", fetchImpl)).toBe("real");
    expect(confirms).toEqual(["/tiles/confirm/gibs-aqua/2026-12-07"]);
  });

  it("today's verdict still caches like any other (the Update button clears it; the watchdog backstops)", async () => {
    const { fetchImpl } = spyFetch();
    const session = recordingStorage();
    const probe = makeCachedSatProbe(session, () => Date.parse("2026-12-08T09:00:00Z"));
    expect(await probe("gibs-aqua", "2026-12-08", fetchImpl)).toBe("real");
    const raw = session.map.get("radar.satProbe.gibs-aqua:2026-12-08");
    expect(raw).toBeDefined();
    expect(JSON.parse(raw!).state).toBe("real");
  });

  it("the gate is the injected clock, not a wall-clock date", async () => {
    // Same date on both sides: pinged when it is finished, refused on its day.
    const a = spyFetch();
    const past = makeCachedSatProbe(recordingStorage(), () => Date.parse("2026-03-05T12:00:00Z"));
    expect(await past("gibs", "2026-03-04", a.fetchImpl)).toBe("real");
    expect(a.confirms).toEqual(["/tiles/confirm/gibs/2026-03-04"]);
    const b = spyFetch();
    const present = makeCachedSatProbe(recordingStorage(), () => Date.parse("2026-03-04T12:00:00Z"));
    expect(await present("gibs", "2026-03-04", b.fetchImpl)).toBe("real");
    expect(b.confirms).toEqual([]);
  });
});

// --- Wave 22 (2026-12-09): dark-straggler viewport softening -------------
// Live-measured the day NOAA20 was REAL over the east coast but placeholder-
// dark over the Pacific: the strict 5-tile probe vetoed the whole day for an
// east-coast user. A dark strict sample now vetoes only when the VIEWPORT
// sample is dark too; 502s and viewport-dark days stay rejected exactly as
// before (wave 21's half-published-day guards are untouched).
describe("viewport-softened probe (wave 22)", () => {
  const bytes = (...v: number[]): ArrayBuffer => new Uint8Array(v).buffer;
  const tileRes = (status: number, body?: ArrayBuffer): Response =>
    ({ status, ok: status === 200, arrayBuffer: async () => body ?? bytes(0x00) }) as unknown as Response;

  it("viewTileSpec is the z5 Web-Mercator tile for a center (and clamps)", () => {
    expect(viewTileSpec(40, -98, 5)).toBe("5/7/12"); // the app's fixed opening view
    expect(viewTileSpec(0, 0, 5)).toBe("5/16/16");
    expect(viewTileSpec(89, 200, 5)).toBe("5/31/0"); // lat/lon clamp, never OOB
  });

  const coordFetch = (opts: { viewStatus?: number } = {}): typeof fetch =>
    ((async (input: unknown) => {
      const m = /\/tiles\/[a-z0-9-]+\/[0-9-]+\/(.+)\.jpg/.exec(String(input));
      const coord = m?.[1] ?? "?";
      if (coord.startsWith("5/") && opts.viewStatus !== undefined) return tileRes(opts.viewStatus);
      return tileRes(200, bytes(...Array.from(`${coord}`, (c) => c.charCodeAt(0))));
    }) as unknown) as typeof fetch;

  const darknessFor = (
    viewCoord: string,
    opts: { viewDark?: boolean; darkStrict?: string[] } = {},
  ) => async (buf: ArrayBuffer) => {
    const coord = new TextDecoder().decode(buf);
    if (coord === viewCoord) return opts.viewDark ? { blackFrac: 0.99, distinct: 10 } : null;
    // The real events darkened a REGION, and only some of the five world
    // samples fall in it — the 2026-12-09 Pacific gap darkened one sample
    // (and 2026-12-07's Aqua straggler was a single 4/3/6), never the whole
    // probe set. Default: one dark strict straggler.
    if ((opts.darkStrict ?? ["4/3/6"]).includes(coord)) return { blackFrac: 0.99, distinct: 10 };
    return null;
  };

  it("a dark straggler with the viewport tile real → real (regional gap doesn't veto)", async () => {
    const darkness = darknessFor("5/7/12");
    expect(await probeSatelliteDate("gibs-noaa20", "2026-12-09", coordFetch(), darkness, "5/7/12")).toBe("real");
  });

  it("dark strict samples beyond DARK_STRICT_MAX veto even a real viewport (hole-rate cap, 2026-12-24)", async () => {
    // The softened walk once seeded a young day whose viewport was real while
    // most world samples sat on placeholder holes — a world-zoom field of
    // missing patches. Two-plus dark samples is a degraded day; walk on.
    const darkness = darknessFor("5/7/12", { darkStrict: ["0/0/0", "4/6/4", "4/3/6"] });
    expect(await probeSatelliteDate("gibs-aqua", "2026-12-24", coordFetch(), darkness, "5/7/12")).toBe("uniform");
  });

  it("the hole-rate cap never hardens the STRICT rule below its own bar (one dark = uniform)", async () => {
    const darkness = darknessFor("5/7/12");
    expect(await probeSatelliteDate("gibs-aqua", "2026-12-24", coordFetch(), darkness)).toBe("uniform");
  });

  it("the viewport tile dark too → uniform (dark WHERE THE USER IS still vetoes)", async () => {
    const darkness = darknessFor("5/7/12", { viewDark: true });
    expect(await probeSatelliteDate("gibs-aqua", "2026-12-09", coordFetch(), darkness, "5/7/12")).toBe("uniform");
  });

  it("a 502 on the viewport tile → uniform, never real", async () => {
    const darkness = darknessFor("5/7/12");
    expect(await probeSatelliteDate("gibs-noaa20", "2026-12-09", coordFetch({ viewStatus: 502 }), darkness, "5/7/12")).toBe("uniform");
  });

  it("no viewport tile keeps the strict wave-21 rule (dark sample = veto)", async () => {
    const darkness = darknessFor("5/7/12");
    expect(await probeSatelliteDate("gibs-noaa20", "2026-12-09", coordFetch(), darkness)).toBe("uniform");
  });

  it("502 on a strict tile is still 'missing', viewport cannot soften that", async () => {
    const fetchImpl = ((async (input: unknown) =>
      /\/4\/6\/4\.jpg/.test(String(input)) ? tileRes(502) : tileRes(200, bytes(1, 2, 3))) as unknown) as typeof fetch;
    expect(await probeSatelliteDate("gibs-noaa20", "2026-12-09", fetchImpl, async () => null, "5/7/12")).toBe("missing");
  });

  it("explicit uniform day, another product real the same day → product swap, date kept", async () => {
    const writes: string[] = [];
    const storage = {
      getItem: (k: string) =>
        k === "radar.satelliteDate" ? "2026-12-03" : k === "radar.satelliteDateSeeded" ? "" : k === "radar.satelliteProduct" ? "gibs-aqua" : null,
      setItem: (k: string, v: string) => void writes.push(`${k}=${v}`),
    } as unknown as StorageLike;
    const now = new Date("2026-12-09T12:00:00Z");
    const fetchImpl = ((async (input: unknown) => {
      const m = /\/tiles\/(gibs|gibs-aqua|gibs-noaa20)\/([0-9-]+)\/(.+)\.jpg/.exec(String(input));
      const [, product, , coord] = m as unknown as [string, string, string, string];
      if (product === "gibs-aqua") return tileRes(200, bytes(0xff, 0x00, 0x11)); // uniform everywhere
      return tileRes(200, bytes(...Array.from(`${coord}`, (c) => c.charCodeAt(0))));
    }) as unknown) as typeof fetch;
    const heal = await healStaleSatelliteDate(fetchImpl, storage, now);
    expect(heal).toMatchObject({ product: "gibs-noaa20", date: "2026-12-03", healed: true, hint: { kind: "none" } });
    expect(writes).toContain("radar.satelliteProduct=gibs-noaa20");
    expect(writes.some((w) => w.startsWith("radar.satelliteDate="))).toBe(false); // the day wish is untouched
  });
});
