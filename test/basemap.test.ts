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
  gibsTilesUrl,
  cloudlessTilesUrl,
} from "../src/map/basemap.js";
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

// Wave 14 §C: gibs/cloudless are explicit user choices, never probe outcomes.
// The auto matrix above is UNTOUCHED for carto/openfreemap — a stored
// satellite value short-circuits resolveBasemap before any fetch.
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

  for (const choice of ["gibs", "cloudless"] as const) {
    it(`stored ${choice} returns immediately: no probe, no persist, even on probe-ok`, async () => {
      const storage = recordingStorage({ "radar.basemap": choice });
      const f = countingFetch();
      expect(await resolveBasemap(f.fetch, storage)).toBe(choice);
      expect(f.calls).toEqual([]);
      expect(storage.writes).toEqual([]);
    });
    it(`stored ${choice} replays untouched on a network failure`, async () => {
      const storage = recordingStorage({ "radar.basemap": choice });
      expect(await resolveBasemap(throwingFetch(), storage)).toBe(choice);
      expect(storage.writes).toEqual([]);
    });
  }

  it("a non-satellite stored value still runs the probe exactly once", async () => {
    const f = countingFetch();
    expect(await resolveBasemap(f.fetch, recordingStorage({ "radar.basemap": "openfreemap" }))).toBe("carto");
    expect(f.calls).toEqual(["/tiles/probe"]);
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
    expect(src.maxzoom).toBe(9); // GIBS GoogleMapsCompatible_Level9
    expect(src.tileSize).toBe(256);
    expect(String(src.attribution)).toContain("NASA GIBS");
    const layer = s.layers?.[0] as Record<string, unknown>;
    expect(layer.id).toBe(SAT_LAYER_ID);
    expect(layer.type).toBe("raster");
    expect(layer.source).toBe(SAT_SOURCE_ID);
    expect(s.glyphs).toContain("{fontstack}/{range}.pbf");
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

  it("neither builder reaches a third-party host or carries a key", () => {
    for (const s of [gibsStyle("2026-11-30"), cloudlessStyle()]) {
      const json = JSON.stringify(s);
      expect(json).not.toContain("nasa");
      expect(json).not.toContain("eox");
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

describe("satelliteStyle — blend stack (spec §C)", () => {
  it("blend 100 is pure satellite: no carto beneath", () => {
    const s = satelliteStyle("gibs", { date: "2026-11-30", blend: 100 });
    expect(s.sources?.carto).toBeUndefined();
    expect(s.layers?.map((l) => l.id)).toEqual([SAT_LAYER_ID]);
  });

  it("blend < 100 stacks the satellite over a carto base at raster-opacity", () => {
    const s = satelliteStyle("cloudless", { date: "2026-11-30", blend: 60 });
    expect(s.layers?.map((l) => l.id)).toEqual(["carto", SAT_LAYER_ID]);
    expect(s.sources?.carto).toEqual(cartoStyle().sources?.carto);
    const layer = s.layers?.[1] as unknown as Record<string, Record<string, number>>;
    expect(layer.paint["raster-opacity"]).toBe(0.6);
  });

  it("no carto beneath when carto is unavailable", () => {
    const s = satelliteStyle("gibs", { date: "2026-11-30", blend: 40, cartoAvailable: false });
    expect(s.sources?.carto).toBeUndefined();
    expect(s.layers?.map((l) => l.id)).toEqual([SAT_LAYER_ID]);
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

  it("blend < 100 re-adds carto beneath when available, never when not", () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, {});
    applyBasemap(map, "cloudless", { date: "2026-11-30", blend: 75, cartoAvailable: true });
    expect(map.getSource("carto")).toBeDefined();
    expect(map.ops.indexOf("addLayer:carto") ).toBeLessThan(
      map.ops.findIndex((o) => o === `addLayer:${SAT_LAYER_ID}` || o.startsWith(`addLayer:${SAT_LAYER_ID}<`)),
    );
    const map2 = new MapStub();
    map2.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map2.sources.set(SAT_SOURCE_ID, {});
    applyBasemap(map2, "cloudless", { date: "2026-11-30", blend: 75, cartoAvailable: false });
    expect(map2.getSource("carto")).toBeUndefined();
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

  it("the blend-stack carto base anchors at the same bottom overlay, below the satellite layer", () => {
    const map = new MapStub([["flight-trail", "layer"], ["hotzone-fill", "layer"], ["craft-icons", "layer"]]);
    applyBasemap(map, "cloudless", { date: "2026-11-30", blend: 40, cartoAvailable: true });
    expect(map.ops).toContain("addLayer:carto<flight-trail");
    expect(map.ops).toContain(`addLayer:${SAT_LAYER_ID}<flight-trail`);
    expect(map.ops.indexOf("addLayer:carto<flight-trail")).toBeLessThan(
      map.ops.indexOf(`addLayer:${SAT_LAYER_ID}<flight-trail`),
    );
  });
});

describe("setSatelliteBlend — opacity setter path", () => {
  const satMap = () => {
    const map = new MapStub();
    map.layers.set(SAT_LAYER_ID, { id: SAT_LAYER_ID });
    map.sources.set(SAT_SOURCE_ID, {});
    return map;
  };

  it("drives raster-opacity on the stable satellite layer id", () => {
    const map = satMap();
    setSatelliteBlend(map, 42);
    expect(map.ops).toContain(`paint:${SAT_LAYER_ID}:raster-opacity=0.42`);
    setSatelliteBlend(map, 100);
    expect(map.ops).toContain(`paint:${SAT_LAYER_ID}:raster-opacity=1`);
  });

  it("is a no-op while the satellite layer is absent", () => {
    const map = new MapStub();
    setSatelliteBlend(map, 50);
    expect(map.ops).toEqual([]);
  });

  it("crossing below 100 adds carto beneath once; back to 100 removes it", () => {
    const map = satMap();
    setSatelliteBlend(map, 80);
    expect(map.getSource("carto")).toBeDefined();
    map.ops.length = 0;
    setSatelliteBlend(map, 70); // still beneath: no second add
    expect(map.ops.filter((o) => o === "addSource:carto")).toEqual([]);
    setSatelliteBlend(map, 100);
    expect(map.getSource("carto")).toBeUndefined();
    expect(map.layers.get("carto")).toBeUndefined();
  });

  it("never adds the carto base when carto is unavailable", () => {
    const map = satMap();
    setSatelliteBlend(map, 30, false);
    expect(map.getSource("carto")).toBeUndefined();
    expect(map.ops).toContain(`paint:${SAT_LAYER_ID}:raster-opacity=0.3`);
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
