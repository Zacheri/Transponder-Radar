import { describe, it, expect } from "vitest";
import { OPENFREEMAP_STYLE_URL, cartoStyle, probeCarto, resolveBasemap } from "../src/map/basemap.js";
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
