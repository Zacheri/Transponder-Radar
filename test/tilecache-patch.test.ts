import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTileCache,
  defaultSources,
  type TileCache,
} from "../server/tilecache.js";

// Wave 24 patchwork routers (spec 2026-12-13): patch-latest walks the
// verified GIBS days, patch-best routes feeds by resolution per tile.
// Everything offline: stubbed fetch by URL fragment.

const dirs: string[] = [];

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "radar-patch-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

// A real-size body for dated sources (placeholder class is <= 2048 B).
function body(seed: number, len = 4096): Uint8Array {
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) b[i] = (seed * 31 + i * 7 + 3) & 0xff;
  return b;
}

async function existsFile(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

interface Stub {
  urls: string[];
  fetchImpl: typeof fetch;
}

function stubFetch(answer: (url: string) => { ok: boolean; status?: number; body?: Uint8Array; contentType?: string }): Stub {
  const urls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    const a = answer(url);
    const status = a.status ?? (a.ok ? 200 : 502);
    return {
      ok: a.ok,
      status,
      headers: { get: () => a.contentType ?? "image/jpeg" },
      arrayBuffer: async () => (a.body ?? new Uint8Array()).buffer as ArrayBuffer,
    };
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

// 2026-12-13 in UTC terms for the injected clock (dates walk back from it).
const NOW = Date.UTC(2026, 11, 13, 12);

function makeCache(dir: string, fetchImpl: Stub["fetchImpl"], nowMs = NOW): TileCache {
  return createTileCache({
    dir,
    sources: defaultSources("k"),
    fetchImpl,
    now: () => nowMs,
  });
}

const urlFor = (frag: string): ((url: string) => boolean) => (u) => u.includes(frag);

describe("patch-best routing", () => {
  it("esri answers first; bytes served and stored under BOTH patch and esri keys", async () => {
    const dir = await tmpDir();
    const stub = stubFetch(() => ({ ok: true, body: body(1) }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "5", "10", "10", "jpg");
    expect(r.status).toBe(200);
    // Only esri was asked (first candidate wins).
    expect(stub.urls).toHaveLength(1);
    expect(urlFor("arcgis") (stub.urls[0]) || urlFor("ArcGIS") (stub.urls[0])).toBe(true);
    // Mirrored under the patch key AND the candidate stored its own copy.
    expect(await existsFile(join(dir, "patch-best", "static", "5", "10", "10.jpg"))).toBe(true);
    const esriPath = join(dir, "esri", "static", "5", "10", "10.jpg");
    expect(await existsFile(esriPath)).toBe(true);
    const st = cache.status();
    expect(st.routes).toEqual({ attempts: 1, hits: 1, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 });
  });

  it("a patch-key disk hit never routes again (verified-at-store, serve forever)", async () => {
    const dir = await tmpDir();
    const stub = stubFetch(() => ({ ok: true, body: body(1) }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    await cache.tile("patch-best", undefined, "5", "10", "10", "jpg");
    const r = await cache.tile("patch-best", undefined, "5", "10", "10", "jpg");
    expect(r.status).toBe(200);
    expect(stub.urls.filter(urlFor("arcgis"))).toHaveLength(1); // no second route
  });

  it("walks the ladder: esri 404 -> usgs 404 -> cloudless wins", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) =>
      urlFor("sentinel")(u) || urlFor("cloudless")(u)
        ? { ok: true, body: body(2) }
        : { ok: false, status: 404 },
    );
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "6", "12", "20", "jpg");
    expect(r.status).toBe(200);
    expect(cache.status().routes).toEqual({ attempts: 3, hits: 1, misses: 2, stitched: 0, mirrored: 0, codecFail: 0 });
  });

  it("cloudless is skipped above its maxzoom (no wasted attempt at z15)", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) =>
      urlFor("sentinel")(u) || urlFor("cloudless")(u)
        ? { ok: true, body: body(2) }
        : { ok: false, status: 404 },
    );
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "15", "100", "20", "jpg");
    expect(r.status).toBe(502); // only patch-latest candidates remain, all stubbed off
    expect(stub.urls.some(urlFor("sentinel"))).toBe(false);
  });

  it("all candidates failing answers 502 and stores nothing under the patch key", async () => {
    const dir = await tmpDir();
    const stub = stubFetch(() => ({ ok: false, status: 404 }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "5", "9", "9", "jpg");
    expect(r.status).toBe(502);
    expect(await existsFile(join(dir, "patch-best", "static", "5", "9", "9.jpg"))).toBe(false);
    const st = cache.status();
    expect(st.routes.hits).toBe(0);
    expect(st.routes.attempts).toBeGreaterThan(0);
  });

  it("a dated placeholder body (noStore) counts as a MISS for routing", async () => {
    const dir = await tmpDir();
    // gibs candidates serve NASA-sized placeholders; esri fails too, so the
    // route ends 502 with every gibs attempt refused.
    const stub = stubFetch((u) => (urlFor("gibs") (u) || urlFor("MODIS")(u) || urlFor("VIIRS")(u)
      ? { ok: true, body: body(3, 1665) } // placeholder class
      : { ok: false, status: 404 }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(502);
    // Nothing refused-and-stored under the patch key.
    expect(await existsFile(join(dir, "patch-best", "static", "3", "4", "2.jpg"))).toBe(false);
  });

  it("patch-best recursion through patch-latest fills ocean tiles when only gibs answers", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) =>
      urlFor("MODIS")(u) || urlFor("VIIRS")(u)
        ? { ok: true, body: body(4) }
        : { ok: false, status: 404 },
    );
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(200);
    expect(r.status === 200 && r.contentType).toBe("image/jpeg");
  });
});

describe("patch-latest routing", () => {
  it("walks today first across the product ladder, capped at 6 candidate fetches", async () => {
    const dir = await tmpDir();
    const stub = stubFetch(() => ({ ok: false, status: 404 }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-latest", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(502);
    const dated = stub.urls.filter((u) => /gibs/.test(u));
    expect(dated.length).toBeLessThanOrEqual(6);
    expect(dated.length).toBeGreaterThan(3); // walked past the first day
    const days = [...new Set(dated.map((u) => u.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? ""))];
    expect(days.length).toBeGreaterThanOrEqual(2); // newest-first walk, not one day
  });

  it("prefers the product ladder order (aqua, noaa20, terra) for a fresh day", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) => (urlFor("Aqua")(u) ? { ok: true, body: body(5) } : { ok: false, status: 404 }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-latest", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(200);
    expect(stub.urls[0]).toMatch(/MODIS_Aqua/);
  });

  it("a confirmed (product, date) heads its day's attempts", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) =>
      urlFor("VIIRS")(u) && u.includes("2026-12-12") ? { ok: true, body: body(6) } : { ok: false, status: 404 },
    );
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const certDay = "2026-12-12"; // two days back — confirm refuses today
    await cache.confirm("gibs-noaa20", certDay);
    const r = await cache.tile("patch-latest", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(200);
    // On the certified day the certified product is attempted FIRST (before
    // the default aqua head) and its hit ends the walk.
    const days = stub.urls.filter((u) => u.includes(certDay));
    expect(days).toHaveLength(1);
    expect(days[0]).toMatch(/VIIRS_NOAA20/);
  });

  it("skips to yesterday when today is 404 on every product", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) => (u.includes("2026-12-12") && urlFor("Aqua")(u) ? { ok: true, body: body(7) } : { ok: false, status: 404 }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-latest", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(200);
    expect(stub.urls.some((u) => u.includes("2026-12-12") && u.includes("Aqua"))).toBe(true);
  });

  it("the winning dated tile also exists under its own dated cache key", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) => (urlFor("Aqua")(u) ? { ok: true, body: body(8) } : { ok: false, status: 404 }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-latest", undefined, "3", "4", "2", "jpg");
    expect(r.status).toBe(200);
    expect(await existsFile(join(dir, "patch-latest", "static", "3", "4", "2.jpg"))).toBe(true);
    expect(await existsFile(join(dir, "gibs-aqua", "2026-12-13", "3", "4", "2.jpg"))).toBe(true);
  });
});

describe("router source shape", () => {
  it("router sources reject dates, wrong ext, and above-maxzoom like any source", async () => {
    const dir = await tmpDir();
    const stub = stubFetch(() => ({ ok: true, body: body(9) }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    expect((await cache.tile("patch-best", "2026-12-13", "3", "4", "2", "jpg")).status).toBe(400);
    expect((await cache.tile("patch-best", undefined, "3", "4", "2", "png")).status).toBe(404);
    expect((await cache.tile("patch-latest", undefined, "10", "4", "2", "jpg")).status).toBe(404);
    expect(stub.urls.filter((u) => /patch/.test(u))).toHaveLength(0);
  });

  it("never calls a router source's url() directly (the thrower stays cold)", async () => {
    const dir = await tmpDir();
    const stub = stubFetch(() => ({ ok: true, body: body(10) }));
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    const r = await cache.tile("patch-best", undefined, "2", "1", "1", "jpg");
    expect(r.status).toBe(200); // routed fine, thrower untouched
  });
});

// Wave 27-B task 8: the sidecar lifecycle around the tile — remirror clears
// it when no stitch produced one (no stale truth can outlive its tile), the
// census never counts it, and eviction takes the sibling with the tile.
describe("sidecar lifecycle (plain walk, eviction)", () => {
  it("the plain candidate walk stores no sidecar and clears a stale sibling", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) => (u.includes("MODIS_Aqua") ? { ok: true, body: body(1) } : { ok: false, status: 404 }));
    await mkdir(join(dir, "patch-latest", "static", "4", "15"), { recursive: true });
    await writeFile(join(dir, "patch-latest", "static", "4", "15", "7.patch.json"), "{\"v\":1,\"tile\":[4,15,7]}");
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    expect((await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg")).status).toBe(200);
    expect(await cache.sidecar("patch-latest", "4", "15", "7")).toMatchObject({ status: 404 });
    expect(await existsFile(join(dir, "patch-latest", "static", "4", "15", "7.patch.json"))).toBe(false);
  });

  it("the census never counts a sidecar, and eviction unlinks the sibling", async () => {
    const dir = await tmpDir();
    const stub = stubFetch((u) => (u.includes("MODIS_Aqua") ? { ok: true, body: body(1) } : { ok: false, status: 404 }));
    let tick = 0; // advancing injected clock: LRU order follows request order
    const cache = createTileCache({
      dir,
      sources: defaultSources("k"),
      fetchImpl: stub.fetchImpl,
      now: () => ++tick,
      maxBytes: 14_000,
    });
    await cache.init();
    const a = join(dir, "patch-latest", "static", "4", "15", "7");
    expect((await cache.tile("patch-latest", undefined, "4", "15", "7", "jpg")).status).toBe(200);
    await writeFile(`${a}.patch.json`, "{\"v\":1}");
    expect(cache.status().files).toBe(2); // the gibs candidate + the patch mirror
    expect(cache.status().bytes).toBe(8192); // the .patch.json is invisible to the census
    // Two more mirrors push the footprint over the cap; LRU order is
    // candidate<mirror per request, so A's pair goes first (gibs A, then
    // patch A — the sibling follows the tile).
    expect((await cache.tile("patch-latest", undefined, "4", "15", "6", "jpg")).status).toBe(200);
    expect((await cache.tile("patch-latest", undefined, "4", "15", "5", "jpg")).status).toBe(200);
    expect(await existsFile(`${a}.jpg`)).toBe(false);
    expect(await existsFile(`${a}.patch.json`)).toBe(false);
  });
});

// Task 8 fix round — the read-side pairing law. A sidecar is only the truth
// about the exact bytes it was stitched from, so its `tb` field (tile bytes
// at stitch time, recorded by putSidecar) is paired with the tile's size on
// EVERY read. Swallowed evict-unlinks and store/crash interleavings then
// self-heal to honest 404s instead of answering `{"v":1}` for a coord whose
// tile no longer exists.
describe("sidecar read pairing law (`tb`)", () => {
  const dirOf = (dir: string) => join(dir, "patch-latest", "static", "4", "15");
  const TILE = (dir: string) => join(dirOf(dir), "7.jpg");
  const SC = (dir: string) => join(dirOf(dir), "7.patch.json");

  async function seededCache(dir: string, tile: Uint8Array | null, sidecar: string) {
    await mkdir(dirOf(dir), { recursive: true });
    if (tile !== null) await writeFile(TILE(dir), tile);
    await writeFile(SC(dir), sidecar);
    const stub = stubFetch(() => ({ ok: true, body: body(1) })); // the read never fetches
    const cache = makeCache(dir, stub.fetchImpl);
    await cache.init();
    return { cache, urls: stub.urls };
  }

  it("200 when the tile on disk is exactly the `tb` bytes it was stitched from", async () => {
    const dir = await tmpDir();
    const { cache, urls } = await seededCache(dir, body(1), JSON.stringify({ v: 1, tile: [4, 15, 7], tb: 4096 }));
    const r = await cache.sidecar("patch-latest", "4", "15", "7");
    expect(r.status).toBe(200);
    expect(urls).toHaveLength(0);
  });

  it("404 when the tile is absent — the sidecar alone never certifies provenance", async () => {
    const dir = await tmpDir();
    const { cache } = await seededCache(dir, null, JSON.stringify({ v: 1, tile: [4, 15, 7], tb: 4096 }));
    expect(await cache.sidecar("patch-latest", "4", "15", "7")).toMatchObject({
      status: 404,
      error: "no provenance for this tile",
    });
  });

  it("404 when the tile on disk no longer matches `tb`", async () => {
    const dir = await tmpDir();
    const { cache } = await seededCache(dir, body(1), JSON.stringify({ v: 1, tile: [4, 15, 7], tb: 4096 }));
    await writeFile(TILE(dir), body(2, 2048)); // the tile rewritten, the sidecar untouched
    expect(await cache.sidecar("patch-latest", "4", "15", "7")).toMatchObject({ status: 404 });
  });

  it("404 for a legacy sidecar without `tb` — or one that is not a safe integer", async () => {
    const dir = await tmpDir();
    const { cache } = await seededCache(dir, body(1), JSON.stringify({ v: 1, tile: [4, 15, 7] }));
    expect(await cache.sidecar("patch-latest", "4", "15", "7")).toMatchObject({ status: 404 });
    await writeFile(SC(dir), JSON.stringify({ v: 1, tile: [4, 15, 7], tb: "4096" }));
    expect(await cache.sidecar("patch-latest", "4", "15", "7")).toMatchObject({ status: 404 });
  });
});
