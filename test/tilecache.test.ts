import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { bindPatchCodecs, type PatchCodecs } from "../server/patch-codecs.js";
import {
  cartoSource,
  cartoLabelsSource,
  cloudlessSource,
  createTileCache,
  defaultSources,
  esriSource,
  esriRoadsSource,
  gibsAquaSource,
  gibsNoaa20Source,
  gibsSource,
  registerTileRoutes,
  usgsSource,
  type TileCache,
  type TileCacheOpts,
} from "../server/tilecache.js";
import { waitFor } from "./util.js";

// Wave 13 §B route matrix (shape → key → cache → upstream validation order,
// store-only-200 image bytes, atime-LRU evict-to-cap, the two-tile
// byte-compare probe) — plus wave 14 §A/§B: the source registry (carto/gibs/
// cloudless), the namespaced route `GET /tiles/<source>/[<date>/]<z>/<x>/<y>.
// <ext>` with the legacy flat route intact, per-source probe semantics, and
// legacy flat-file adoption (index-level alias, no on-disk migration).
// Everything offline: upstreams are always the stubbed fetchImpl.

const dirs: string[] = [];

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "radar-tiles-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

function png(seed: number, len = 40): Uint8Array {
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) b[i] = (seed * 31 + i * 7 + 3) & 0xff;
  return b;
}

// A dated-source body that reads as a real composite tile: NASA's all-black
// placeholder measures exactly 1665 B while every real composite ever measured
// is ≥ 5.9 kB, so dated tests that expect caching must answer at least this
// size — anything smaller is treated as transient and served uncached (see the
// intra-day suite).
const BIG = 4096;

async function existsFile(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

interface StubRes {
  ok: boolean;
  status?: number;
  contentType?: string;
  body: Uint8Array;
}

// Stub upstream: records every requested URL and User-Agent header, answers
// with canned responses.
function upstream(responder: (url: string) => StubRes | Promise<StubRes>) {
  const urls: string[] = [];
  const userAgents: (string | undefined)[] = [];
  const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    urls.push(url);
    userAgents.push(init?.headers?.["User-Agent"]);
    const r = await responder(url);
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 500),
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "content-type" ? (r.contentType ?? "image/png") : null,
      },
      arrayBuffer: async () => r.body.buffer as ArrayBuffer,
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, urls, userAgents };
}

function throwingFetch(): typeof fetch {
  return (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
}

let tick = 0; // injected `now`: a strict counter makes atime order explicit

function makeCache(opts: Partial<Omit<TileCacheOpts, "sources">> & { dir: string; key?: string }): TileCache {
  tick = 0;
  const { key = "test-key", ...rest } = opts;
  return createTileCache({ sources: defaultSources(key), now: () => ++tick, ...rest });
}

async function serve(cache: TileCache): Promise<FastifyInstance> {
  const app = Fastify();
  registerTileRoutes(app, cache);
  await app.ready();
  return app;
}

describe("GET /tiles/:z/:x/:y.png — hit, miss, store", () => {
  it("fetches a miss from upstream, stores it, then serves it as a hit", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/3/4/2.png" });
    expect(res.statusCode).toBe(200);
    expect(new Uint8Array(res.rawPayload)).toEqual(png(1));
    expect(res.headers["cache-control"]).toBe("public, max-age=86400");
    expect(res.headers["content-type"]).toContain("image/png");
    expect(urls).toEqual(["https://basemaps.cartocdn.com/dark_all/3/4/2@2x.png?key=test-key"]);
    expect(new Uint8Array(await readFile(join(dir, "carto", "static", "3", "4", "2.png")))).toEqual(png(1));

    const again = await app.inject({ method: "GET", url: "/tiles/3/4/2.png" });
    expect(again.statusCode).toBe(200);
    expect(urls).toHaveLength(1); // the hit never re-fetches
    await app.close();
  });

  it("serves a pre-seeded tile from disk without touching upstream", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "5", "17"), { recursive: true });
    await writeFile(join(dir, "5", "17", "11.png"), png(2));
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(9) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/5/17/11.png" });
    expect(res.statusCode).toBe(200);
    expect(new Uint8Array(res.rawPayload)).toEqual(png(2));
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("counts upstream bytes at the traffic edge", async () => {
    const dir = await tmpDir();
    const count = vi.fn();
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(3) }));
    const cache = makeCache({ dir, fetchImpl, traffic: { count } });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/1/0/1.png" })).statusCode).toBe(200);
    expect(count).toHaveBeenCalledWith("in", png(3).length);
    await app.close();
  });

  it("counts nothing on a cache hit — no upstream bytes were moved", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "5", "17"), { recursive: true });
    await writeFile(join(dir, "5", "17", "11.png"), png(2));
    const count = vi.fn();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(9) }));
    const cache = makeCache({ dir, fetchImpl, traffic: { count } });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/5/17/11.png" })).statusCode).toBe(200);
    expect(count).not.toHaveBeenCalled();
    expect(urls).toHaveLength(0);
    await app.close();
  });
});

describe("concurrent stores of the same tile (unique tmp names)", () => {
  it("two interleaved fetches of one missing tile both serve 200 and cache intact bytes", async () => {
    const dir = await tmpDir();
    const logs: string[] = [];
    // Release both responses on the same tick so the two stores interleave
    // write-for-write — the exact race a shared `${p}.tmp` loses.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const fetchImpl = (async () => {
      const body = png(++calls === 1 ? 1 : 2, calls === 1 ? 40 : 60);
      if (calls === 2) release();
      await gate;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "image/png" },
        arrayBuffer: async () => body.buffer as ArrayBuffer,
      };
    }) as unknown as typeof fetch;
    const cache = makeCache({ dir, fetchImpl, log: (m) => logs.push(m) });
    await cache.init();

    const [a, b] = await Promise.all([
      cache.tile("carto", undefined, "3", "1", "1", "png"),
      cache.tile("carto", undefined, "3", "1", "1", "png"),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(logs.join("\n")).not.toContain("store failed"); // no ENOENT loser

    // The promoted file is one of the two bodies whole, never a tear of both.
    const disk = await readFile(join(dir, "carto", "static", "3", "1", "1.png"));
    const intact = Buffer.compare(disk, Buffer.from(png(1, 40))) === 0 || Buffer.compare(disk, Buffer.from(png(2, 60))) === 0;
    expect(intact).toBe(true);

    const files = await readdir(join(dir, "carto", "static", "3", "1"));
    expect(files.filter((f) => f !== "1.png")).toEqual([]); // no tmp strays
  });
});

describe("GET /tiles/:z/:x/:y.png — validation (shape before key before cache)", () => {
  const bad = [
    "/tiles/a/0/0.png",
    "/tiles/1/b/0.png",
    "/tiles/1/0/c.png",
    "/tiles/-1/0/0.png",
    "/tiles/1/-1/0.png",
    "/tiles/1.5/0/0.png",
    "/tiles/20/0/0.png", // z > 19
    "/tiles/99/0/0.png",
    "/tiles/0/1/0.png", // z=0 → x,y < 1
    "/tiles/1/2/0.png", // z=1 → x,y < 2
    "/tiles/1/0/2.png",
  ];
  it.each(bad)("rejects %s with 400 and no upstream fetch", async (url) => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(400);
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("accepts the z=19 edge with x,y up to 2^19-1", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: `/tiles/19/524287/524287.png` });
    expect(res.statusCode).toBe(200);
    expect(urls).toHaveLength(1);
    await app.close();
  });

  it("rejects traversal attempts without touching upstream", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    for (const url of [
      "/tiles/..%2F..%2F..%2Fetc%2Fpasswd.png",
      "/tiles/../../secret.png",
      "/tiles/%2e%2e/0/0.png",
      "/tiles/../.././etc/passwd.png",
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect([400, 404]).toContain(res.statusCode);
    }
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("answers 503 without a key — even for tiles already on disk — and 400 still wins on shape", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "0", "0"), { recursive: true });
    await writeFile(join(dir, "0", "0", "0.png"), png(4));
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl, key: "" });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/0/0/0.png" });
    expect(res.statusCode).toBe(503); // key check precedes the cache read
    const bad = await app.inject({ method: "GET", url: "/tiles/20/0/0.png" });
    expect(bad.statusCode).toBe(400); // shape check precedes the key check
    expect(urls).toHaveLength(0);
    await app.close();
  });
});

describe("GET /tiles/:z/:x/:y.png — upstream failures", () => {
  it("502s when upstream throws, storing nothing", async () => {
    const dir = await tmpDir();
    const cache = makeCache({ dir, fetchImpl: throwingFetch() });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/2/1/0.png" });
    expect(res.statusCode).toBe(502);
    expect(await existsFile(join(dir, "carto", "static", "2", "1", "0.png"))).toBe(false);
    await app.close();
  });

  it("502s on a non-ok upstream status, storing nothing", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: false, status: 404, body: new Uint8Array() }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/2/0/1.png" });
    expect(res.statusCode).toBe(502);
    expect(await existsFile(join(dir, "carto", "static", "2", "0", "1.png"))).toBe(false);
    await app.close();
  });

  it("stores only 200 image/png bytes: a non-image 200 is a 502 and uncached", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({
      ok: true,
      contentType: "text/html",
      body: new TextEncoder().encode("<html>nope</html>"),
    }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/2/2/2.png" });
    expect(res.statusCode).toBe(502);
    expect(await existsFile(join(dir, "carto", "static", "2", "2", "2.png"))).toBe(false);
    await app.close();
  });
});

describe("atime-LRU eviction", () => {
  const COORDS = ["1/0/0", "1/0/1", "1/1/0", "1/1/1", "2/0/0", "2/0/1"];

  it("evicts the least-recently-used tiles to fit the cap, touching on hit", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream((url) => ({ ok: true, body: png(url.length) }));
    // 40-byte tiles under a 120-byte cap.
    const cache = makeCache({ dir, fetchImpl, maxBytes: 120 });
    await cache.init();
    const app = await serve(cache);
    const get = (c: string) => app.inject({ method: "GET", url: `/tiles/${c}.png` });

    for (const c of COORDS.slice(0, 3)) expect((await get(c)).statusCode).toBe(200);
    expect(cache.status()).toMatchObject({ bytes: 120, files: 3 });

    await get(COORDS[0]); // touch-on-hit: 1/0/0 becomes the most recent
    expect((await get(COORDS[3])).statusCode).toBe(200); // 4th tile evicts 1/0/1
    expect(cache.status()).toMatchObject({ bytes: 120, files: 3 });
    expect(await existsFile(join(dir, "carto", "static", "1", "0", "1.png"))).toBe(false);
    expect(await existsFile(join(dir, "carto", "static", "1", "0", "0.png"))).toBe(true);

    expect((await get(COORDS[4])).statusCode).toBe(200); // evicts 1/1/0 next
    expect(cache.status()).toMatchObject({ bytes: 120, files: 3 });
    expect(await existsFile(join(dir, "carto", "static", "1", "1", "0.png"))).toBe(false);
    expect(await existsFile(join(dir, "carto", "static", "1", "0", "0.png"))).toBe(true);
    await app.close();
  });

  it("never evicts the lone over-cap tile (keep-newest invariant)", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl, maxBytes: 10 });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/0/0/0.png" })).statusCode).toBe(200);
    expect(cache.status()).toMatchObject({ bytes: 40, files: 1 });
    expect(await existsFile(join(dir, "carto", "static", "0", "0", "0.png"))).toBe(true);
    await app.close();
  });

  it("rebuilds the footprint from disk on init and evicts the scanned backlog to cap", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "4", "0"), { recursive: true });
    await mkdir(join(dir, "4", "1"), { recursive: true });
    await writeFile(join(dir, "4", "0", "0.png"), png(1)); // older atime
    await writeFile(join(dir, "4", "1", "0.png"), png(2)); // newer atime
    const base = Math.floor((Date.now() - 60_000) / 1000); // utimes takes SECONDS
    await utimes(join(dir, "4", "0", "0.png"), base, base);
    await utimes(join(dir, "4", "1", "0.png"), base + 1, base + 1);
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(9) }));
    const cache = makeCache({ dir, fetchImpl, maxBytes: 60 }); // two scanned tiles = 80
    await cache.init();
    // The backlog already busts the cap — init evicts to fit immediately
    // (oldest atime first), not lazily on the next upstream fetch.
    const st = cache.status();
    expect(st.bytes).toBeLessThanOrEqual(60);
    expect(st.files).toBe(1);
    expect(await existsFile(join(dir, "4", "0", "0.png"))).toBe(false);
    expect(await existsFile(join(dir, "4", "1", "0.png"))).toBe(true);

    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/0/0/0.png" })).statusCode).toBe(200);
    expect(cache.status().bytes).toBeLessThanOrEqual(60);
    await app.close();
  });

  it("one unreadable zoom dir does not abort the whole scan (partial index would bust the cap)", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "4", "0"), { recursive: true });
    await writeFile(join(dir, "4", "0", "0.png"), png(1));
    const blocked = join(dir, "5");
    await mkdir(join(blocked, "0"), { recursive: true });
    await writeFile(join(blocked, "0", "0.png"), png(2));
    await mkdir(join(dir, "6", "0"), { recursive: true });
    await writeFile(join(dir, "6", "0", "0.png"), png(3));
    await chmod(blocked, 0o000);
    try {
      const cache = makeCache({ dir, fetchImpl: throwingFetch() });
      await cache.init(); // never throws, whatever the scan hits
      const st = cache.status();
      // Both readable z-dirs are still indexed — the scan did not stop at 5.
      expect(st.files).toBe(2);
      expect(st.bytes).toBe(80);
      expect(st.state).toBe("failed"); // a real scan failure still lands in status
    } finally {
      await chmod(blocked, 0o755); // let afterEach rm -rf through
    }
  });
});

describe("status()", () => {
  it("is off with no key, ready with one, and tracks the footprint", async () => {
    const dir = await tmpDir();
    expect(createTileCache({ dir }).status()).toEqual({
      state: "off",
      bytes: 0,
      files: 0,
      confirmedDates: 0,
      placeholdersRefused: 0,
      placeholdersPurged: 0,
    routes: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
    patch: { staleDate: null },
    warms: { fetched: 0, cached: 0, refused: 0, today: 0 },
    });

    const { fetchImpl } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    expect(cache.status().state).toBe("ready");
    const app = await serve(cache);
    await app.inject({ method: "GET", url: "/tiles/0/0/0.png" });
    await app.inject({ method: "GET", url: "/tiles/1/0/1.png" });
    expect(cache.status()).toMatchObject({ state: "ready", bytes: 80, files: 2 });
    await app.close();
  });

  it("reports downloading while an upstream fetch is in flight", async () => {
    const dir = await tmpDir();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { fetchImpl, urls } = upstream(async () => {
      await gate;
      return { ok: true, body: png(1) };
    });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const pending = app.inject({ method: "GET", url: "/tiles/4/4/4.png" });
    await waitFor(() => urls.length > 0);
    expect(cache.status().state).toBe("downloading");
    release();
    expect((await pending).statusCode).toBe(200);
    expect(cache.status().state).toBe("ready");
    await app.close();
  });

  it("flips to failed after an upstream failure and back after a success", async () => {
    const dir = await tmpDir();
    let online = false;
    const { fetchImpl } = upstream(() => {
      if (!online) throw new Error("offline");
      return { ok: true, body: png(1) };
    });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    expect((await app.inject({ method: "GET", url: "/tiles/1/0/0.png" })).statusCode).toBe(502);
    expect(cache.status().state).toBe("failed");
    online = true;
    expect((await app.inject({ method: "GET", url: "/tiles/1/0/1.png" })).statusCode).toBe(200);
    expect(cache.status().state).toBe("ready");
    await app.close();
  });

  it("never throws before init, on a missing dir, or when the dir is not a directory", async () => {
    const dir = await tmpDir();
    const missing = join(dir, "nope");
    const cache = makeCache({ dir: missing });
    expect(() => cache.status()).not.toThrow();
    await cache.init(); // missing dir is empty, not a failure
    expect(cache.status()).toEqual({
      state: "ready",
      bytes: 0,
      files: 0,
      confirmedDates: 0,
      placeholdersRefused: 0,
      placeholdersPurged: 0,
    routes: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
    patch: { staleDate: null },
    warms: { fetched: 0, cached: 0, refused: 0, today: 0 },
    });

    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a directory");
    const bad = makeCache({ dir: blocker });
    await bad.init(); // scan failure lands in the state, never throws
    expect(bad.status().state).toBe("failed");
  });
});

describe("GET /tiles/probe — server-side two-tile byte compare", () => {
  function probeUpstream(zero: StubRes, five: StubRes) {
    return upstream((url) => (url.includes("/0/0/0") ? zero : five));
  }

  it("200s when the two tiles differ, fetching both zoom levels with the server key", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = probeUpstream({ ok: true, body: png(1) }, { ok: true, body: png(2) });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/probe" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(urls).toContain("https://basemaps.cartocdn.com/dark_all/0/0/0.png?key=test-key");
    expect(urls).toContain("https://basemaps.cartocdn.com/dark_all/5/17/11.png?key=test-key");
    await app.close();
  });

  it("502s when both tiles are identical (the definitive placeholder) — body {ok:false}", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = probeUpstream({ ok: true, body: png(7) }, { ok: true, body: png(7) });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ ok: false });
    await app.close();
  });

  it("503s network:true when a probe tile is not ok — reachable but not definitive", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = probeUpstream({ ok: false, status: 403, body: new Uint8Array() }, { ok: true, body: png(2) });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, network: true });
    await app.close();
  });

  it("503s network:true on network failure — the client must replay its sticky choice", async () => {
    const dir = await tmpDir();
    const cache = makeCache({ dir, fetchImpl: throwingFetch() });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, network: true });
    await app.close();
  });

  it("502s without a key (definitive: no carto here) and fetches nothing", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = probeUpstream({ ok: true, body: png(1) }, { ok: true, body: png(2) });
    const cache = makeCache({ dir, fetchImpl, key: "" });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ ok: false });
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("never touches the cache footprint", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = probeUpstream({ ok: true, body: png(1) }, { ok: true, body: png(2) });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    await app.inject({ method: "GET", url: "/tiles/probe" });
    expect(cache.status()).toMatchObject({ bytes: 0, files: 0 });
    expect(await existsFile(join(dir, "0"))).toBe(false);
    await app.close();
  });
});

describe("failed stores leave no tmp strays", () => {
  it("rename failure (destination is a directory) unlinks the unique tmp", async () => {
    const dir = await tmpDir();
    const logs: string[] = [];
    const fetchImpl = (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "image/png" },
      arrayBuffer: async () => png(7, 70).buffer as ArrayBuffer,
    })) as unknown as typeof fetch;
    const cache = makeCache({ dir, fetchImpl, log: (m) => logs.push(m) });
    await cache.init();
    // A directory sitting at the cache path makes every rename into it fail.
    await mkdir(join(dir, "carto", "static", "3", "1", "1.png"), { recursive: true });
    const res = await cache.tile("carto", undefined, "3", "1", "1", "png");
    // A failed store still serves the freshly fetched bytes...
    expect(res.status).toBe(200);
    expect(logs.some((l) => l.includes("store failed"))).toBe(true);
    // ...but must not leave the unique tmp behind.
    const left = await readdir(join(dir, "carto", "static", "3", "1"));
    expect(left).toEqual(["1.png"]); // no *.tmp-* residue
  });
});

describe("zero-byte cache entries are misses", () => {
  it("a truncated file on disk is refetched, not served as an empty 200", async () => {
    const dir = await tmpDir();
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "image/png" },
        arrayBuffer: async () => png(9, 90).buffer as ArrayBuffer,
      };
    }) as unknown as typeof fetch;
    const cache = makeCache({ dir, fetchImpl, log: () => {} });
    await mkdir(join(dir, "carto", "static", "4", "2"), { recursive: true });
    await writeFile(join(dir, "carto", "static", "4", "2", "3.png"), Buffer.alloc(0)); // crash residue
    await cache.init();
    const res = await cache.tile("carto", undefined, "4", "2", "3", "png");
    expect(res.status).toBe(200);
    expect(calls).toBe(1); // refetched, not served empty
    if (res.status === 200) expect(res.body.length).toBeGreaterThan(0);
  });
});

describe("GET /tiles/:source/... — the source registry", () => {
  it("serves carto through the namespaced route with the legacy upstream URL and layout", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/carto/3/4/2.png" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("image/png");
    expect(urls).toEqual(["https://basemaps.cartocdn.com/dark_all/3/4/2@2x.png?key=test-key"]);
    expect(new Uint8Array(await readFile(join(dir, "carto", "static", "3", "4", "2.png")))).toEqual(png(1));
    await app.close();
  });

  it("the legacy and namespaced spellings share one cache entry", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    expect((await app.inject({ method: "GET", url: "/tiles/3/4/2.png" })).statusCode).toBe(200);
    const again = await app.inject({ method: "GET", url: "/tiles/carto/3/4/2.png" });
    expect(again.statusCode).toBe(200);
    expect(urls).toHaveLength(1); // the namespaced hit found the carto entry
    expect(cache.status().files).toBe(1);
    await app.close();
  });

  it("404s an unknown source (dated or undated) without fetching", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    for (const url of ["/tiles/nosuch/1/0/0.jpg", "/tiles/nosuch/2026-11-30/1/0/0.jpg"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(404);
    }
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("shape 400 still beats the unknown-source 404", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/nosuch/a/0/0.jpg" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("404s a wrong extension — never sniffed, upstream never asked", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    for (const url of [
      "/tiles/gibs/2026-11-30/1/0/0.png", // gibs is jpg
      "/tiles/carto/0/0/0.jpg", // carto is png
      "/tiles/cloudless/1/0/0.png", // cloudless is jpg
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(404);
    }
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("400s an extensionless or malformed yfile segment", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    for (const url of ["/tiles/carto/1/0/0", "/tiles/carto/1/0/x.png", "/tiles/carto/1/0/0."]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(400);
    }
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("the key gate is per source: a keyless carto still answers gibs and cloudless", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(1) }));
    const cache = makeCache({ dir, fetchImpl, key: "" });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/carto/0/0/0.png" })).statusCode).toBe(503);
    expect((await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/1/0/0.jpg" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/tiles/cloudless/1/0/0.jpg" })).statusCode).toBe(200);
    await app.close();
  });
});

describe("GET /tiles/gibs/:date/... — dated true color", () => {
  const URL_TODAY = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Terra_CorrectedReflectance_TrueColor/default/2026-11-30/GoogleMapsCompatible_Level9";

  it("builds the researched epsg3857 URL with row before col (TMS order)", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5, BIG) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    // z=2, x=1, y=0 → the template's {row}/{col} is 0/1 — a swapped pair here
    // would silently fetch the wrong tile forever.
    const res = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/2/1/0.jpg" });
    expect(res.statusCode).toBe(200);
    expect(urls).toEqual([`${URL_TODAY}/2/0/1.jpg`]);
    expect(res.headers["content-type"]).toContain("image/jpeg");
    expect(new Uint8Array(await readFile(join(dir, "gibs", "2026-11-30", "2", "1", "0.jpg")))).toEqual(png(5, BIG));
    await app.close();
  });

  it("serves jpg tiles back with the source content-type and cache headers", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5, BIG) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/1/0/0.jpg" });
    // Young under the injected clock (a few ms past epoch): dated sources
    // answer no-cache until the day ages past the maturity window.
    expect(res.headers["cache-control"]).toBe("no-cache");
    const again = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/1/0/0.jpg" });
    expect(new Uint8Array(again.rawPayload)).toEqual(png(5, BIG));
    await app.close();
  });

  it("502s and stores nothing when a jpg source answers a non-jpeg type", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/png", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/1/0/0.jpg" });
    expect(res.statusCode).toBe(502);
    expect(await existsFile(join(dir, "gibs", "2026-11-30", "1", "0", "0.jpg"))).toBe(false);
    await app.close();
  });

  it("enforces z<=9 server-side: z9 answers, z10+ 404s without an upstream hit", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/9/0/0.jpg" })).statusCode).toBe(200);
    for (const url of ["/tiles/gibs/2026-11-30/10/0/0.jpg", "/tiles/gibs/2026-11-30/19/0/0.jpg"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(404);
    }
    expect(urls).toHaveLength(1); // the maxzoom 404s never reached upstream
    await app.close();
  });

  const badDates = [
    "/tiles/gibs/1/0/0.jpg", // dated source, no date segment
    "/tiles/gibs/31-11-2026/1/0/0.jpg",
    "/tiles/gibs/2026-2-30/1/0/0.jpg",
    "/tiles/gibs/2026-02-30/1/0/0.jpg", // regex-shaped but not a real date
    "/tiles/gibs/today/1/0/0.jpg",
    "/tiles/gibs/2026-11-30T00:00:00Z/1/0/0.jpg", // daily layers only
  ];
  it.each(badDates)("rejects %s with 400 and no upstream fetch", async (url) => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(400);
    expect(urls).toHaveLength(0);
    await app.close();
  });
});

describe("GET /tiles/cloudless/... — static Sentinel-2 mosaic", () => {
  it("builds the researched EOX s2cloudless-2025 URL with row before col", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(6) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/cloudless/2/1/0.jpg" });
    expect(res.statusCode).toBe(200);
    expect(urls).toEqual(["https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/2/0/1.jpg"]);
    expect(new Uint8Array(await readFile(join(dir, "cloudless", "static", "2", "1", "0.jpg")))).toEqual(png(6));
    await app.close();
  });

  it("enforces z<=14 server-side (z14 answers, z15 404s without an upstream hit)", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(6) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/cloudless/14/0/0.jpg" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/tiles/cloudless/15/0/0.jpg" })).statusCode).toBe(404);
    expect(urls).toHaveLength(1);
    await app.close();
  });

  it("400s a date segment on a static source", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(6) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/cloudless/2026-11-30/1/0/0.jpg" });
    expect(res.statusCode).toBe(400);
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("400s a date segment on carto", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/carto/2026-11-30/0/0/0.png" });
    expect(res.statusCode).toBe(400);
    expect(urls).toHaveLength(0);
    await app.close();
  });
});

// Wave 22 deep-zoom pair: Esri World Imagery + USGS The National Map. Both
// ArcGIS MapServer paths take ROW before COLUMN — the swap lives here in the
// source url() builder, never in the client template (maplibre substitutes
// {x} then {y} positionally into the local /tiles/:source/{z}/{x}/{y} route).
describe("GET /tiles/{esri,usgs}/... — deep-zoom ArcGIS pair", () => {
  const UP: Record<"esri" | "usgs", string> = {
    esri: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile",
    usgs: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile",
  };

  for (const source of ["esri", "usgs"] as const) {
    it(`${source} builds the {z}/{y}/{x} URL, caches it under static, and re-answers from disk`, async () => {
      const dir = await tmpDir();
      const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(6) }));
      const cache = makeCache({ dir, fetchImpl });
      await cache.init();
      const app = await serve(cache);

      const res = await app.inject({ method: "GET", url: `/tiles/${source}/12/3477/1581.jpg` });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("image/jpeg");
      expect(urls).toEqual([`${UP[source]}/12/1581/3477`]); // z12 x3477 y1581 → row 1581, col 3477
      expect(new Uint8Array(await readFile(join(dir, source, "static", "12", "3477", "1581.jpg")))).toEqual(png(6));
      await app.inject({ method: "GET", url: `/tiles/${source}/12/3477/1581.jpg` });
      expect(urls).toHaveLength(1); // the hit never re-fetches
      await app.close();
    });

    it(`${source} 400s a date segment and 404s the wrong ext without an upstream hit`, async () => {
      const dir = await tmpDir();
      const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(6) }));
      const cache = makeCache({ dir, fetchImpl });
      await cache.init();
      const app = await serve(cache);
      expect((await app.inject({ method: "GET", url: `/tiles/${source}/2026-12-08/1/0/0.jpg` })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: `/tiles/${source}/1/0/0.png` })).statusCode).toBe(404);
      expect(urls).toHaveLength(0);
      await app.close();
    });
  }

  it("only the usgs upstream request carries the browser UA; carto fetches headerless", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls, userAgents } = upstream((url) => ({
      ok: true,
      contentType: url.includes("/MapServer/tile/") ? "image/jpeg" : "image/png", // ArcGIS paths carry no extension
      body: png(1),
    }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/3/4/2.png" })).statusCode).toBe(200); // carto
    expect((await app.inject({ method: "GET", url: "/tiles/usgs/12/3477/1581.jpg" })).statusCode).toBe(200);
    expect(urls).toHaveLength(2);
    expect(userAgents[0]).toBeUndefined(); // default UA for every other source
    expect(userAgents[1]).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
    await app.close();
  });

  // USGS is US-only: outside the coverage the upstream 404s, and that lands
  // on the existing 502 path (nothing stored, honest no-imagery rendering).
  it("usgs maps an upstream 404 to a 502 and caches nothing", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: false, status: 404, body: new Uint8Array(0) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/usgs/12/3477/1581.jpg" });
    expect(res.statusCode).toBe(502);
    expect(await existsFile(join(dir, "usgs", "static", "12", "3477", "1581.jpg"))).toBe(false);
    await app.close();
  });
});

describe("cache isolation across sources and dates", () => {
  it("the same z/x/y in three spellings is three files, three entries, three bodies", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream((url) => {
      const jpg = url.endsWith(".jpg"); // the two gibs dates in this test
      return {
        ok: true,
        contentType: jpg ? "image/jpeg" : "image/png",
        body: png(url.includes("2026-11-29") ? 13 : url.includes("2026-11-30") ? 12 : 11, jpg ? BIG : 40),
      };
    });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const carto = await app.inject({ method: "GET", url: "/tiles/7/1/1.png" });
    const today = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/7/1/1.jpg" });
    const older = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-29/7/1/1.jpg" });
    expect(new Uint8Array(carto.rawPayload)).toEqual(png(11));
    expect(new Uint8Array(today.rawPayload)).toEqual(png(12, BIG));
    expect(new Uint8Array(older.rawPayload)).toEqual(png(13, BIG));
    expect(cache.status()).toMatchObject({ files: 3, bytes: 40 + 2 * BIG });
    expect(await existsFile(join(dir, "carto", "static", "7", "1", "1.png"))).toBe(true);
    expect(await existsFile(join(dir, "gibs", "2026-11-30", "7", "1", "1.jpg"))).toBe(true);
    expect(await existsFile(join(dir, "gibs", "2026-11-29", "7", "1", "1.jpg"))).toBe(true);

    // Re-hits are cross-contaminated by neither source nor date.
    expect(new Uint8Array((await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-29/7/1/1.jpg" })).rawPayload)).toEqual(png(13, BIG));
    expect(new Uint8Array((await app.inject({ method: "GET", url: "/tiles/7/1/1.png" })).rawPayload)).toEqual(png(11));
    expect(urls).toHaveLength(3);
    await app.close();
  });

  it("all sources share one byte cap", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream((url) => ({
      ok: true,
      contentType: url.endsWith(".jpg") ? "image/jpeg" : "image/png",
      body: png(url.length, BIG),
    }));
    const cache = makeCache({ dir, fetchImpl, maxBytes: 2 * BIG }); // two BIG-byte tiles
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/1/0/0.png" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/1/0/0.jpg" })).statusCode).toBe(200);
    expect(cache.status()).toMatchObject({ bytes: 2 * BIG, files: 2 });
    expect((await app.inject({ method: "GET", url: "/tiles/cloudless/1/0/1.jpg" })).statusCode).toBe(200);
    expect(cache.status()).toMatchObject({ bytes: 2 * BIG, files: 2 }); // the oldest (carto) made room
    await app.close();
  });
});

describe("legacy flat-file adoption (pre-wave-14 cache dirs)", () => {
  it("serves init-adopted flat files through both the legacy and namespaced route", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "3", "1"), { recursive: true });
    await writeFile(join(dir, "3", "1", "1.png"), png(1));
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(9) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    expect(cache.status()).toMatchObject({ files: 1, bytes: 40 });
    const app = await serve(cache);

    const viaLegacy = await app.inject({ method: "GET", url: "/tiles/3/1/1.png" });
    expect(new Uint8Array(viaLegacy.rawPayload)).toEqual(png(1));
    const viaNamespaced = await app.inject({ method: "GET", url: "/tiles/carto/3/1/1.png" });
    expect(new Uint8Array(viaNamespaced.rawPayload)).toEqual(png(1));
    expect(urls).toHaveLength(0); // both spellings hit the adopted file
    await app.close();
  });

  it("counts adopted files toward the cap and evicts them from their flat path", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "4", "0"), { recursive: true });
    await writeFile(join(dir, "4", "0", "0.png"), png(1));
    const base = Math.floor((Date.now() - 60_000) / 1000); // utimes takes SECONDS
    await utimes(join(dir, "4", "0", "0.png"), base, base);
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(2) }));
    // Wall clock here: the adopted file's atime is a real timestamp, and a
    // tick-counter `now` would make it look the newest tile on disk.
    const cache = makeCache({ dir, fetchImpl, maxBytes: 60, now: () => Date.now() }); // adopted 40 + new 40 = 80
    await cache.init();
    expect(cache.status()).toMatchObject({ files: 1, bytes: 40 });
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/1/1/1.png" })).statusCode).toBe(200);
    expect(cache.status()).toMatchObject({ files: 1, bytes: 40 }); // the adopted tile was evicted
    expect(await existsFile(join(dir, "4", "0", "0.png"))).toBe(false);
    expect(await existsFile(join(dir, "carto", "static", "1", "1", "1.png"))).toBe(true);
    await app.close();
  });

  it("new fetches land in the namespaced layout, never the flat root", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/9/1/0.png" })).statusCode).toBe(200);
    expect(await existsFile(join(dir, "9", "1", "0.png"))).toBe(false);
    expect(await existsFile(join(dir, "carto", "static", "9", "1", "0.png"))).toBe(true);
    await app.close();
  });

  it("scans the namespaced tree too (adoption does not replace the real scan)", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "gibs", "2026-11-30", "2", "1"), { recursive: true });
    await writeFile(join(dir, "gibs", "2026-11-30", "2", "1", "0.jpg"), png(3, BIG));
    await mkdir(join(dir, "4", "0"), { recursive: true }); // legacy, same tree
    await writeFile(join(dir, "4", "0", "0.png"), png(1));
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(9) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    expect(cache.status()).toMatchObject({ files: 2, bytes: 40 + BIG });
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/2/1/0.jpg" });
    expect(new Uint8Array(res.rawPayload)).toEqual(png(3, BIG));
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("retires the adopted legacy spelling once a canonical store lands (orphan leak)", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "4", "0"), { recursive: true });
    await writeFile(join(dir, "4", "0", "0.png"), new Uint8Array(0)); // crash residue: adopted, unservable
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(9) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    expect(cache.status()).toMatchObject({ files: 1, bytes: 0 });
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/4/0/0.png" });
    expect(res.statusCode).toBe(200);
    expect(new Uint8Array(res.rawPayload)).toEqual(png(9));
    // Both spellings briefly existed; the refetched canonical file replaces
    // the adopted one, and the legacy residue must not linger uncounted.
    expect(await existsFile(join(dir, "4", "0", "0.png"))).toBe(false);
    expect(await existsFile(join(dir, "carto", "static", "4", "0", "0.png"))).toBe(true);
    expect(cache.status()).toMatchObject({ files: 1, bytes: 40 });
    await app.inject({ method: "GET", url: "/tiles/4/0/0.png" });
    expect(urls).toHaveLength(1); // second request serves the canonical file
    await app.close();
  });

  it("the scan ignores foreign-extension files: a stray is never served as the source's type", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "carto", "static", "2", "1"), { recursive: true });
    await writeFile(join(dir, "carto", "static", "2", "1", "1.png"), png(1));
    await writeFile(join(dir, "carto", "static", "2", "1", "0.jpg"), png(2)); // jpeg under a png source
    await mkdir(join(dir, "gibs", "2026-11-30", "2", "1"), { recursive: true });
    await writeFile(join(dir, "gibs", "2026-11-30", "2", "1", "0.png"), png(3)); // png under a jpg source
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(7) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    expect(cache.status()).toMatchObject({ files: 1, bytes: 40 }); // only the real carto png
    const app = await serve(cache);
    // The gibs jpg must come from upstream, never from the stray png bytes.
    const res = await app.inject({ method: "GET", url: "/tiles/gibs/2026-11-30/2/1/0.jpg" });
    expect(new Uint8Array(res.rawPayload)).toEqual(png(7));
    expect(urls.some((u) => u.includes("/2/0/1.jpg"))).toBe(true); // gibs is row-before-col
    await app.close();
  });

  it("skips garbage directories and files without failing the scan", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "unnoted", "0", "0"), { recursive: true });
    await writeFile(join(dir, "unnoted", "0", "0", "0.png"), png(1));
    await mkdir(join(dir, "carto", "static", "0", "0"), { recursive: true });
    await writeFile(join(dir, "carto", "static", "0", "0", "0.png"), png(2));
    await writeFile(join(dir, "carto", "static", "0", "stray.png"), png(3)); // not a dir
    await mkdir(join(dir, "gibs", "not-a-date", "0", "0"), { recursive: true });
    await writeFile(join(dir, "gibs", "not-a-date", "0", "0", "0.jpg"), png(4));
    const cache = makeCache({ dir, fetchImpl: throwingFetch() });
    await cache.init();
    expect(cache.status()).toEqual({
      state: "ready",
      files: 1,
      bytes: 40,
      confirmedDates: 0,
      placeholdersRefused: 0,
      placeholdersPurged: 0,
    routes: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
    patch: { staleDate: null },
    warms: { fetched: 0, cached: 0, refused: 0, today: 0 },
    });
  });
});

describe("GET /tiles/probe/:source — per-source health probe", () => {
  it("200s for a reachable keyless source with one date-stamped sample tile, storing nothing", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);

    const res = await app.inject({ method: "GET", url: "/tiles/probe/gibs" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(
      /^https:\/\/gibs\.earthdata\.nasa\.gov\/wmts\/epsg3857\/best\/MODIS_Terra_CorrectedReflectance_TrueColor\/default\/\d{4}-\d{2}-\d{2}\/GoogleMapsCompatible_Level9\/1\/0\/0\.jpg$/,
    );
    expect(cache.status()).toMatchObject({ bytes: 0, files: 0 }); // probes never store
    await app.close();
  });

  it("never calls a reachable keyless source a placeholder (identical bytes are fine)", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(7) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe/cloudless" });
    expect(res.statusCode).toBe(200); // cloudless answers the same bytes everywhere
    await app.close();
  });

  it("builds the cloudless sample from the researched URL", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/probe/cloudless" })).statusCode).toBe(200);
    expect(urls).toEqual(["https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/1/0/0.jpg"]);
    await app.close();
  });

  it("503s network:true when the sample is not ok or the fetch throws", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: false, status: 404, body: new Uint8Array() }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe/gibs" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, network: true });
    await app.close();

    const dir2 = await tmpDir();
    const cache2 = makeCache({ dir: dir2, fetchImpl: throwingFetch() });
    await cache2.init();
    const app2 = await serve(cache2);
    expect((await app2.inject({ method: "GET", url: "/tiles/probe/gibs" })).statusCode).toBe(503);
    await app2.close();
  });

  it("counts probe bytes at the traffic edge", async () => {
    const dir = await tmpDir();
    const count = vi.fn();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl, traffic: { count } });
    await cache.init();
    const app = await serve(cache);
    await app.inject({ method: "GET", url: "/tiles/probe/cloudless" });
    expect(count).toHaveBeenCalledWith("in", png(5).length);
    await app.close();
  });

  it("probe/carto reproduces the legacy two-tile byte compare (key required)", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream((url) => ({
      ok: true,
      body: png(url.includes("/0/0/0") ? 1 : 2),
    }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe/carto" });
    expect(res.statusCode).toBe(200);
    expect(urls).toContain("https://basemaps.cartocdn.com/dark_all/0/0/0.png?key=test-key");
    expect(urls).toContain("https://basemaps.cartocdn.com/dark_all/5/17/11.png?key=test-key");

    const dir2 = await tmpDir();
    const cache2 = makeCache({ dir: dir2, fetchImpl: throwingFetch(), key: "" });
    await cache2.init();
    const app2 = await serve(cache2);
    const nope = await app2.inject({ method: "GET", url: "/tiles/probe/carto" });
    expect(nope.statusCode).toBe(502); // no key stays definitive for carto
    await app.close();
    await app2.close();
  });

  it("an empty carto key does not disable keyless sources' probes", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl, key: "" });
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: "/tiles/probe/gibs" })).statusCode).toBe(200);
    await app.close();
  });

  it("404s an unknown source", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: "/tiles/probe/nosuch" });
    expect(res.statusCode).toBe(404);
    expect(urls).toHaveLength(0);
    await app.close();
  });
});

describe("source registry wiring", () => {
  it("defaultSources carries the wave-14 sources plus the wave-21 GIBS products", () => {
    const src = defaultSources("k");
    expect(Object.keys(src)).toEqual([
      "carto",
      "carto-labels",
      "gibs",
      "gibs-aqua",
      "gibs-noaa20",
      "cloudless",
      "esri",
      "esri-roads",
      "usgs",
    ]);
    expect(src.carto).toMatchObject({ ext: "png", maxzoom: 19, key: "k" });
    expect(src.carto.cacheDates).toBeUndefined();
    // Wave 22 label overlay: same key, same png/z19 contract as carto, and
    // a keyless source is gated 503 like its dark_all sibling.
    expect(src["carto-labels"]).toMatchObject({ ext: "png", maxzoom: 19, key: "k" });
    expect(src["carto-labels"].cacheDates).toBeUndefined();
    expect(src.gibs).toMatchObject({ ext: "jpg", maxzoom: 9, cacheDates: true });
    expect("key" in src.gibs).toBe(false); // keyless: never gated, never placeholder-probed
    // The two newer true-color products clone the Terra contract exactly:
    // same grid, same jpg, same z≤9 ladder, dated caching, single-sample probe.
    for (const key of ["gibs-aqua", "gibs-noaa20"] as const) {
      expect(src[key]).toMatchObject({ ext: "jpg", maxzoom: 9, cacheDates: true });
      expect("key" in src[key]).toBe(false);
      expect(src[key].probeUrls?.("2026-12-07")).toHaveLength(1); // one sample like gibs
    }
    expect(src.cloudless).toMatchObject({ ext: "jpg", maxzoom: 14 });
    expect(src.cloudless.cacheDates).toBeUndefined();
    // Wave 22 deep-zoom pair: jpg, z19, keyless, undated, single-sample probe.
    for (const key of ["esri", "usgs"] as const) {
      expect(src[key]).toMatchObject({ ext: "jpg", maxzoom: 19 });
      expect(src[key].cacheDates).toBeUndefined();
      expect("key" in src[key]).toBe(false);
      expect(src[key].probeUrls?.("2026-12-08")).toHaveLength(1);
    }
    // The wave-27 roads reference: png (transparent RGBA), z19, keyless.
    expect(src["esri-roads"]).toMatchObject({ ext: "png", maxzoom: 19 });
    expect(src["esri-roads"].cacheDates).toBeUndefined();
    expect("key" in src["esri-roads"]).toBe(false);
    expect(src["esri-roads"].probeUrls?.("2026-12-22")).toHaveLength(1);
    // Only usgs refuses non-browser User-Agents upstream; nobody else opts in.
    expect(src.usgs.ua).toBe("browser");
    for (const key of ["carto", "carto-labels", "gibs", "gibs-aqua", "gibs-noaa20", "cloudless", "esri", "esri-roads"] as const)
      expect(src[key].ua).toBeUndefined();
  });

  it("the source url builders match the researched templates", () => {
    expect(cartoSource("k").url(3, 4, 2)).toBe("https://basemaps.cartocdn.com/dark_all/3/4/2@2x.png?key=k");
    expect(cartoLabelsSource("k").url(3, 4, 2)).toBe(
      "https://basemaps.cartocdn.com/dark_only_labels/3/4/2@2x.png?key=k",
    );
    expect(gibsSource.url(2, 1, 0, "2026-11-30")).toBe(
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Terra_CorrectedReflectance_TrueColor/default/2026-11-30/GoogleMapsCompatible_Level9/2/0/1.jpg",
    );
    // Row-before-col (TMS) holds for every product — swapped pairs would
    // silently fetch the wrong tile forever.
    expect(gibsAquaSource.url(2, 1, 0, "2026-12-07")).toBe(
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Aqua_CorrectedReflectance_TrueColor/default/2026-12-07/GoogleMapsCompatible_Level9/2/0/1.jpg",
    );
    expect(gibsNoaa20Source.url(2, 1, 0, "2026-12-07")).toBe(
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/2026-12-07/GoogleMapsCompatible_Level9/2/0/1.jpg",
    );
    expect(gibsAquaSource.probeUrls?.("2026-12-07")).toEqual([
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Aqua_CorrectedReflectance_TrueColor/default/2026-12-07/GoogleMapsCompatible_Level9/1/0/0.jpg",
    ]);
    expect(gibsNoaa20Source.probeUrls?.("2026-12-07")).toEqual([
      "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/2026-12-07/GoogleMapsCompatible_Level9/1/0/0.jpg",
    ]);
    expect(cloudlessSource.url(2, 1, 0)).toBe(
      "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/2/0/1.jpg",
    );
    // ArcGIS MapServer order is {z}/{y}/{x} — row before column, for both.
    expect(esriSource.url(12, 3477, 1581)).toBe(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/12/1581/3477",
    );
    expect(usgsSource.url(12, 3477, 1581)).toBe(
      "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/12/1581/3477",
    );
    // The roads reference is the same ArcGIS row-before-col shape.
    expect(esriRoadsSource.url(12, 3477, 1581)).toBe(
      "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/12/1581/3477",
    );
  });
});

// Multi-product GIBS resolver (2026-12-07): Terra ingest gaps leave recent
// days 404 while Aqua/NOAA20 publish the same day (measured 12-05..12-07:
// Terra 404, Aqua/NOAA20 real 13–20 kB tiles). The dated route must answer
// for the two new registry segments exactly like it does for "gibs" — same
// z≤9 cap, same date validation, same dated disk cache, same young-date
// maturity headers.
describe("GET /tiles/{gibs-aqua,gibs-noaa20}/:date/... — dated product routes", () => {
  const PRODUCTS = [
    ["gibs-aqua", "MODIS_Aqua_CorrectedReflectance_TrueColor"],
    ["gibs-noaa20", "VIIRS_NOAA20_CorrectedReflectance_TrueColor"],
  ] as const;

  for (const [segment, product] of PRODUCTS) {
    const UP = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${product}/default`;
    const URL_TODAY = `${UP}/2026-11-30/GoogleMapsCompatible_Level9`;

    it(`${segment} builds the epsg3857 URL (row before col), caches it dated, and re-answers from disk`, async () => {
      const dir = await tmpDir();
      const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5, BIG) }));
      const cache = makeCache({ dir, fetchImpl });
      await cache.init();
      const app = await serve(cache);
      const res = await app.inject({ method: "GET", url: `/tiles/${segment}/2026-11-30/2/1/0.jpg` });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("image/jpeg");
      // Young under the injected epoch clock: dated sources answer no-cache.
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(urls).toEqual([`${URL_TODAY}/2/0/1.jpg`]); // z2 x1 y0 → row/col 0/1
      expect(new Uint8Array(await readFile(join(dir, segment, "2026-11-30", "2", "1", "0.jpg")))).toEqual(png(5, BIG));
      await app.inject({ method: "GET", url: `/tiles/${segment}/2026-11-30/2/1/0.jpg` });
      expect(urls).toHaveLength(1); // second hit served from the dated cache
      await app.close();
    });

    it(`${segment} enforces z<=9 and rejects bad dates without an upstream hit`, async () => {
      const dir = await tmpDir();
      const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
      const cache = makeCache({ dir, fetchImpl });
      await cache.init();
      const app = await serve(cache);
      expect((await app.inject({ method: "GET", url: `/tiles/${segment}/2026-11-30/9/0/0.jpg` })).statusCode).toBe(200);
      for (const url of [`/tiles/${segment}/2026-11-30/10/0/0.jpg`, `/tiles/${segment}/2026-11-30/19/0/0.jpg`]) {
        expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
      }
      for (const url of [
        `/tiles/${segment}/1/0/0.jpg`, // no date segment
        `/tiles/${segment}/2026-02-30/1/0/0.jpg`, // regex-shaped but not real
        `/tiles/${segment}/today/1/0/0.jpg`,
      ]) {
        expect((await app.inject({ method: "GET", url })).statusCode).toBe(400);
      }
      expect(urls).toHaveLength(1); // the 404s/400s never reached upstream
      await app.close();
    });

    it(`${segment} probes one date-stamped sample tile on its own product path`, async () => {
      const dir = await tmpDir();
      const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
      const cache = makeCache({ dir, fetchImpl });
      await cache.init();
      const app = await serve(cache);
      const res = await app.inject({ method: "GET", url: `/tiles/probe/${segment}` });
      expect(res.statusCode).toBe(200);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toMatch(new RegExp(`^https:\\/\\/gibs\\.earthdata\\.nasa\\.gov\\/wmts\\/epsg3857\\/best\\/${product}\\/default\\/\\d{4}-\\d{2}-\\d{2}\\/GoogleMapsCompatible_Level9\\/1\\/0\\/0\\.jpg$`));
      await app.close();
    });
  }
});

describe("date and source segments cannot traverse", () => {
  const nasty = [
    "/tiles/gibs/..%2F..%2Fetc/1/0/0.jpg",
    "/tiles/gibs/%2e%2e/1/0/0.jpg",
    "/tiles/%2e%2e/1/0/0.png",
    "/tiles/gibs/2026-11-30/..%2F..%2F9/0.jpg",
  ];
  it.each(nasty)("rejects %s with 400/404 and no upstream fetch", async (url) => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url });
    expect([400, 404]).toContain(res.statusCode);
    expect(urls).toHaveLength(0);
    await app.close();
  });
});

describe("dated-source maturity — GIBS re-publish trap (2026-12-05)", () => {
  // GIBS re-publishes tiles for a YOUNG date (placeholder -> partial -> real
  // imagery under the same URL). The disk cache must not freeze those bytes
  // forever: dates newer than `now - 3 days` get a 2 h TTL and a stale-serve
  // fallback, and their responses tell the browser to revalidate. Older days
  // are immutable and cache exactly as before.
  const DAY = 86_400_000;
  const TTL = 7_200_000;
  const base = Date.UTC(2026, 11, 5, 12); // 2026-12-05T12:00Z
  let clockMs: number;

  type Body = { ok: boolean; contentType: string; body: Uint8Array };
  function makeAged(dir: string, bodies: (call: number) => Body[]) {
    let calls = 0;
    const fetchImpl = (async () => {
      const seq = bodies(calls);
      const r = seq[Math.min(calls++, seq.length - 1)];
      return {
        ok: r.ok,
        status: r.ok ? 200 : 404,
        headers: { get: (k: string) => (k === "content-type" ? r.contentType : null) },
        arrayBuffer: async () => r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength) as ArrayBuffer,
      };
    }) as unknown as typeof fetch;
    clockMs = base;
    const cache = createTileCache({
      sources: defaultSources("test-key"),
      dir,
      fetchImpl,
      now: () => clockMs,
      log: () => {},
    });
    return { cache, calls: () => calls };
  }
  const real = (n: number) => ({ ok: true, contentType: "image/jpeg", body: png(n, BIG) });
  const gone = { ok: false, contentType: "", body: new Uint8Array() };
  const url = (d: string) => `/tiles/gibs/${d}/1/0/0.jpg`;
  const YOUNG = "2026-12-05"; // = clock day -> immature
  const OLD = "2026-12-01"; // 4 days old -> mature

  it("young dates revalidate after the TTL and adopt re-published bytes", async () => {
    const dir = await tmpDir();
    const { cache, calls } = makeAged(dir, () => [real(5), real(9)]);
    await cache.init();
    const app = await serve(cache);
    const a = await app.inject({ method: "GET", url: url(YOUNG) });
    expect(a.statusCode).toBe(200);
    expect(a.headers["cache-control"]).toBe("no-cache");
    clockMs += TTL - 60_000; // still young-of-age, still within TTL
    const b = await app.inject({ method: "GET", url: url(YOUNG) });
    expect(new Uint8Array(b.rawPayload)).toEqual(png(5, BIG));
    expect(calls()).toBe(1);
    clockMs += TTL; // past the TTL -> refetch and adopt the new bytes
    const c = await app.inject({ method: "GET", url: url(YOUNG) });
    expect(new Uint8Array(c.rawPayload)).toEqual(png(9, BIG));
    expect(calls()).toBe(2);
    await app.close();
  });

  it("when the refresh fails a young tile serves stale rather than 502", async () => {
    const dir = await tmpDir();
    const { cache, calls } = makeAged(dir, () => [real(5), gone]);
    await cache.init();
    const app = await serve(cache);
    await app.inject({ method: "GET", url: url(YOUNG) });
    clockMs += TTL + 1;
    const stale = await app.inject({ method: "GET", url: url(YOUNG) });
    expect(stale.statusCode).toBe(200);
    expect(new Uint8Array(stale.rawPayload)).toEqual(png(5, BIG));
    expect(stale.headers["cache-control"]).toBe("no-cache");
    expect(calls()).toBe(2); // the refresh was genuinely attempted
    await app.close();
  });

  it("mature dates stay immutable: one fetch, full cache headers, forever", async () => {
    const dir = await tmpDir();
    const { cache, calls } = makeAged(dir, () => [real(5)]);
    await cache.init();
    const app = await serve(cache);
    const a = await app.inject({ method: "GET", url: url(OLD) });
    expect(a.headers["cache-control"]).toBe("public, max-age=86400");
    clockMs += 100 * DAY;
    const b = await app.inject({ method: "GET", url: url(OLD) });
    expect(new Uint8Array(b.rawPayload)).toEqual(png(5, BIG));
    expect(b.headers["cache-control"]).toBe("public, max-age=86400");
    expect(calls()).toBe(1);
    await app.close();
  });
});

// Confirmed satellite days (2026-12-07, data savings): the client's strict
// probe (five samples, all 200, non-uniform, non-placeholder-dark — a rule
// that already vetoes straggler-placeholder days) certifies a (product, date)
// as fully published. Certifying the pair at GET /tiles/confirm/<source>/<date>
// skips that day's 2 h immature-TTL revalidation — the app's only repeated
// WAN cost — and tiles serve from disk forever with full max-age headers like
// mature days. The certification survives restarts as a 0-byte `.confirmed`
// sentinel per dated dir: the init scan reads it, and the LRU never counts it
// and no tile route can ever serve it.
describe("GET /tiles/confirm — confirmed days skip young-date revalidation", () => {
  const DAY = 86_400_000;
  const TTL = 7_200_000;
  const MAX_AGE = "public, max-age=86400";
  const YOUNG = "2026-12-05"; // 2 days old under the injected clock → immature

  type Body = { ok: boolean; contentType: string; body: Uint8Array };
  interface Aged {
    cache: TileCache;
    calls: () => number;
    advance: (ms: number) => void;
  }
  // The same injected-clock shape as the maturity suite above (its clock is
  // describe-scoped, so the confirm tests get their own).
  function makeAged(dir: string, bodies: (call: number) => Body[]): Aged {
    let calls = 0;
    let clockMs = Date.UTC(2026, 11, 7, 12); // 2026-12-07T12:00Z
    const fetchImpl = (async () => {
      const seq = bodies(calls);
      const r = seq[Math.min(calls++, seq.length - 1)];
      return {
        ok: r.ok,
        status: r.ok ? 200 : 404,
        headers: { get: (k: string) => (k === "content-type" ? r.contentType : null) },
        arrayBuffer: async () => r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength) as ArrayBuffer,
      };
    }) as unknown as typeof fetch;
    const cache = createTileCache({
      sources: defaultSources("test-key"),
      dir,
      fetchImpl,
      now: () => clockMs,
      log: () => {},
    });
    return { cache, calls: () => calls, advance: (ms) => void (clockMs += ms) };
  }
  const real = (n: number): Body => ({ ok: true, contentType: "image/jpeg", body: png(n, BIG) });
  const tileUrl = (product = "gibs", d = YOUNG) => `/tiles/${product}/${d}/1/0/0.jpg`;
  const confirmUrl = (product = "gibs", d = YOUNG) => `/tiles/confirm/${product}/${d}`;
  const sentinel = (dir: string, product = "gibs", d = YOUNG) => join(dir, product, d, ".confirmed");

  it("confirms idempotently with a 0-byte sentinel; unknown sources 404 and bad dates 400 without touching disk", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    // Real clock: the today gate (2026-12-08) reads the server clock, and the
    // tick counter's epoch "today" (1970) would refuse every fixture date.
    const cache = makeCache({ dir, fetchImpl, now: () => Date.UTC(2026, 11, 7, 12) });
    await cache.init();
    const app = await serve(cache);

    const matrix: [string, number][] = [
      ["/tiles/confirm/nosuch/2026-12-05", 404], // not in the registry
      ["/tiles/confirm/carto/2026-12-05", 404], // not a dated source: nothing to certify
      ["/tiles/confirm/cloudless/2026-12-05", 404],
      ["/tiles/confirm/gibs/not-a-date", 400],
      ["/tiles/confirm/gibs/2026-02-30", 400], // regex-shaped but not real
      ["/tiles/confirm/gibs/2026-2-5", 400],
    ];
    for (const [url, code] of matrix) {
      const res = await app.inject({ method: "GET", url });
      expect([url, res.statusCode]).toEqual([url, code]);
    }
    expect(await existsFile(join(dir, "carto"))).toBe(false); // rejected confirms create nothing
    expect(await existsFile(join(dir, "nosuch"))).toBe(false);

    for (const url of [confirmUrl("gibs"), confirmUrl("gibs"), confirmUrl("gibs-aqua")]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200); // idempotent
      expect(res.json()).toEqual({ confirmed: true });
    }
    expect((await stat(sentinel(dir))).size).toBe(0); // the sentinel is empty
    expect(cache.status()).toMatchObject({ confirmedDates: 2 });
    expect(urls).toHaveLength(0); // confirming never fetches
    await app.close();
  });

  it("confirmed young dates serve from disk forever with full max-age — no revalidation, ever", async () => {
    const dir = await tmpDir();
    const { cache, calls, advance } = makeAged(dir, () => [real(5), real(9)]);
    await cache.init();
    const app = await serve(cache);
    const first = await app.inject({ method: "GET", url: tileUrl() });
    expect(first.headers["cache-control"]).toBe("no-cache"); // not yet confirmed
    expect((await app.inject({ method: "GET", url: confirmUrl() })).statusCode).toBe(200);

    const after = await app.inject({ method: "GET", url: tileUrl() });
    expect(after.headers["cache-control"]).toBe(MAX_AGE); // confirmed: mature treatment at once
    advance(TTL + 100 * DAY); // way past the 2 h TTL, way past the 3 d window
    const later = await app.inject({ method: "GET", url: tileUrl() });
    expect(new Uint8Array(later.rawPayload)).toEqual(png(5, BIG)); // re-published bytes never demanded
    expect(later.headers["cache-control"]).toBe(MAX_AGE);
    expect(calls()).toBe(1); // the one fetch that seeded the cache
    await app.close();
  });

  it("confirmation fabricates nothing: a missing tile on a confirmed date fetches once, then serves forever", async () => {
    const dir = await tmpDir();
    const { cache, calls, advance } = makeAged(dir, () => [real(5)]);
    await cache.init();
    const app = await serve(cache);
    expect((await app.inject({ method: "GET", url: confirmUrl() })).statusCode).toBe(200);

    const miss = await app.inject({ method: "GET", url: tileUrl() });
    expect(miss.statusCode).toBe(200);
    expect(new Uint8Array(miss.rawPayload)).toEqual(png(5, BIG));
    expect(miss.headers["cache-control"]).toBe(MAX_AGE);
    advance(100 * DAY);
    const hit = await app.inject({ method: "GET", url: tileUrl() });
    expect(new Uint8Array(hit.rawPayload)).toEqual(png(5, BIG));
    expect(calls()).toBe(1);
    await app.close();
  });

  it("the sentinel survives re-init: the scan confirms the pair without ever indexing the dotfile", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "gibs", YOUNG, "1", "0"), { recursive: true });
    await writeFile(join(dir, "gibs", YOUNG, "1", "0", "0.jpg"), png(5, BIG));
    await writeFile(sentinel(dir), Buffer.alloc(0)); // as the confirm route leaves it
    const { cache, calls } = makeAged(dir, () => [real(9)]);
    await cache.init();

    const st = cache.status();
    expect(st.confirmedDates).toBe(1);
    expect(st.files).toBe(1); // the tile only — the sentinel is never counted as a tile
    expect(st.bytes).toBe(BIG);

    const app = await serve(cache);
    const res = await app.inject({ method: "GET", url: tileUrl() });
    expect(new Uint8Array(res.rawPayload)).toEqual(png(5, BIG));
    expect(res.headers["cache-control"]).toBe(MAX_AGE);
    expect(calls()).toBe(0); // scanned tile, confirmed day: served with zero upstream traffic
    await app.close();
  });

  it("the sentinel dotfile can never become a cacheable id: no route serves it", async () => {
    const dir = await tmpDir();
    const { fetchImpl } = upstream(() => ({ ok: true, contentType: "image/jpeg", body: png(5) }));
    const cache = makeCache({ dir, fetchImpl, now: () => Date.UTC(2026, 11, 7, 12) }); // clock ≥ fixtures (today gate)
    await cache.init();
    const app = await serve(cache);
    await app.inject({ method: "GET", url: confirmUrl() });
    for (const url of [
      `/tiles/gibs/.confirmed/1/0/0.jpg`, // as the date segment
      `/tiles/gibs/${YOUNG}/.confirmed/0/0.jpg`, // as the z segment
      `/tiles/gibs/${YOUNG}/1/.confirmed/0.jpg`, // as the x segment
      `/tiles/.confirmed/1/0/0.jpg`, // as a source
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect([url, [400, 404].includes(res.statusCode)]).toEqual([url, true]);
    }
    await app.close();
  });
});

// Intra-day slices (2026-12-08): GIBS publishes TODAY throughout the UTC day,
// and NASA's all-black placeholder plus the early-slice composites arrive as
// perfectly normal 200 image responses — measured through this very server:
// the all-black composite is exactly 1665 B (pure and dithered variants),
// today's growing z0 slices measured 1834/2041 B, and every real composite
// measured is ≥ 5.9 kB (11.5–22 kB on 2026-12-07). Cached, those bytes are
// black forever; refused, the placeholder→real transition self-heals on the
// next request no matter what the confirmation state says. Companions: today
// is never probe-CONFIRMED (it is still growing), and GET /tiles/refresh/
// <source>/<date> drops a day from the cache so the user's Update button can
// fetch the newest slices.
describe("intra-day slices — placeholder bytes never cached, refresh re-fetches", () => {
  const TODAY = "2026-12-08";
  const YESTERDAY = "2026-12-07";
  const DAY_START = Date.UTC(2026, 11, 8, 12); // the injected clock's UTC day
  const PLACEHOLDER = new Uint8Array(1665).fill(0x40);
  const placeholderRes = (): StubRes => ({ ok: true, contentType: "image/jpeg", body: PLACEHOLDER });
  const realRes = (seed: number): StubRes => ({ ok: true, contentType: "image/jpeg", body: png(seed, BIG) });
  const tileAt = (product: string, d: string, y = 0) => `/tiles/${product}/${d}/1/0/${y}.jpg`;

  function makeDated(dir: string, responder: (url: string) => StubRes) {
    const logs: string[] = [];
    const { fetchImpl, urls } = upstream(responder);
    const cache = createTileCache({
      sources: defaultSources("test-key"),
      dir,
      fetchImpl,
      now: () => DAY_START,
      log: (m) => void logs.push(m),
    });
    return { cache, urls, logs };
  }

  it("serves a placeholder-sized dated response 200 with no-store and stores nothing — the next request hits upstream again", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => placeholderRes());
    await f.cache.init();
    const app = await serve(f.cache);
    const a = await app.inject({ method: "GET", url: tileAt("gibs-aqua", TODAY) });
    expect(a.statusCode).toBe(200);
    expect(new Uint8Array(a.rawPayload)).toEqual(PLACEHOLDER);
    expect(a.headers["cache-control"]).toBe("no-store"); // never any cache
    expect(await existsFile(join(dir, "gibs-aqua", TODAY, "1", "0", "0.jpg"))).toBe(false);
    expect(f.cache.status()).toMatchObject({ files: 0, bytes: 0, placeholdersRefused: 1 });
    const b = await app.inject({ method: "GET", url: tileAt("gibs-aqua", TODAY) });
    expect(new Uint8Array(b.rawPayload)).toEqual(PLACEHOLDER); // the viewer still sees the pass-through
    expect(f.urls).toHaveLength(2); // never stored → always re-asked, so slices arrive the moment they do
    expect(f.cache.status().placeholdersRefused).toBe(2);
    await app.close();
  });

  it("logs the refusal once per (source, date), not once per tile", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => placeholderRes());
    await f.cache.init();
    const app = await serve(f.cache);
    for (const url of [tileAt("gibs-aqua", TODAY), tileAt("gibs-aqua", TODAY, 1), tileAt("gibs-aqua", YESTERDAY)]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    }
    const lines = f.logs.filter((m) => m.includes("placeholder"));
    expect(lines).toHaveLength(2); // one per pair, re-fetches stay quiet
    expect(lines.join("\n")).toContain(TODAY);
    expect(lines.join("\n")).toContain("slices arrive later");
    await app.close();
  });

  it("undated sources still store small bytes — the placeholder rule is dated-only", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, (url) => ({
      ok: true,
      contentType: url.endsWith(".jpg") ? "image/jpeg" : "image/png",
      body: png(1), // 40 B: placeholder-sized for a dated source, ordinary for these
    }));
    await f.cache.init();
    const app = await serve(f.cache);
    expect((await app.inject({ method: "GET", url: "/tiles/carto/1/0/0.png" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/tiles/cloudless/1/0/0.jpg" })).statusCode).toBe(200);
    expect(await existsFile(join(dir, "carto", "static", "1", "0", "0.png"))).toBe(true);
    expect(await existsFile(join(dir, "cloudless", "static", "1", "0", "0.jpg"))).toBe(true);
    expect(f.cache.status()).toMatchObject({ files: 2, placeholdersRefused: 0 });
    await app.close();
  });

  it("real-sized dated bodies store normally — the refusal never fires above the threshold", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => realRes(5));
    await f.cache.init();
    const app = await serve(f.cache);
    const res = await app.inject({ method: "GET", url: tileAt("gibs-aqua", TODAY) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-cache"); // young: revalidate, but stored
    expect(f.cache.status()).toMatchObject({ files: 1, placeholdersRefused: 0 });
    await app.inject({ method: "GET", url: tileAt("gibs-aqua", TODAY) });
    expect(f.urls).toHaveLength(1);
    await app.close();
  });

  it("init purges placeholder-sized files from dated dirs — confirmed dirs included, sentinels spared", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "gibs", YESTERDAY, "1", "0"), { recursive: true });
    await writeFile(join(dir, "gibs", YESTERDAY, "1", "0", "0.jpg"), PLACEHOLDER); // frozen black: gone
    await writeFile(join(dir, "gibs", YESTERDAY, "1", "0", "1.jpg"), png(5, 6000)); // real: kept
    await writeFile(join(dir, "gibs", YESTERDAY, ".confirmed"), Buffer.alloc(0)); // survives its purge
    await mkdir(join(dir, "gibs", "2026-12-06", "0", "0"), { recursive: true });
    await writeFile(join(dir, "gibs", "2026-12-06", "0", "0", "0.jpg"), PLACEHOLDER);
    await mkdir(join(dir, "carto", "static", "1", "0"), { recursive: true });
    await writeFile(join(dir, "carto", "static", "1", "0", "0.png"), png(1)); // small but undated: kept
    const f = makeDated(dir, () => realRes(7));
    await f.cache.init();
    expect(await existsFile(join(dir, "gibs", YESTERDAY, "1", "0", "0.jpg"))).toBe(false);
    expect(await existsFile(join(dir, "gibs", "2026-12-06", "0", "0", "0.jpg"))).toBe(false);
    expect(await existsFile(join(dir, "gibs", YESTERDAY, ".confirmed"))).toBe(true);
    expect(f.cache.status()).toMatchObject({
      files: 2, // the 6000 B tile + the carto png
      bytes: 6000 + 40,
      confirmedDates: 1,
      placeholdersPurged: 2,
    routes: { attempts: 0, hits: 0, misses: 0, stitched: 0, mirrored: 0, codecFail: 0 },
    patch: { staleDate: null },
    warms: { fetched: 0, cached: 0, refused: 0, today: 0 },
    });
    // The purged tile is a miss again — refetched, and this time it caches.
    const app = await serve(f.cache);
    const res = await app.inject({ method: "GET", url: tileAt("gibs", YESTERDAY) });
    expect(new Uint8Array(res.rawPayload)).toEqual(png(7, BIG));
    expect(f.urls).toHaveLength(1);
    await app.close();
  });

  it("confirms yesterday but refuses today with 200 {confirmed:false, reason:'today'} — no sentinel ever written", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => realRes(5));
    await f.cache.init();
    const app = await serve(f.cache);
    for (const url of [`/tiles/confirm/gibs-aqua/${TODAY}`, `/tiles/confirm/gibs-aqua/${TODAY}`]) {
      const res = await app.inject({ method: "GET", url }); // idempotent-friendly 200
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ confirmed: false, reason: "today" });
    }
    expect(await existsFile(join(dir, "gibs-aqua", TODAY))).toBe(false); // not even the dir
    expect(f.cache.status().confirmedDates).toBe(0);
    const ok = await app.inject({ method: "GET", url: `/tiles/confirm/gibs-aqua/${YESTERDAY}` });
    expect(ok.json()).toEqual({ confirmed: true });
    expect((await stat(join(dir, "gibs-aqua", YESTERDAY, ".confirmed"))).size).toBe(0);
    expect(f.cache.status().confirmedDates).toBe(1);
    await app.close();
  });

  it("the today gate runs after source and date validation, like confirm always has", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => realRes(5));
    await f.cache.init();
    const app = await serve(f.cache);
    const matrix: [string, number][] = [
      [`/tiles/confirm/nosuch/${TODAY}`, 404], // unknown source beats the today gate
      [`/tiles/confirm/carto/${TODAY}`, 404], // and so does not-dated
      [`/tiles/confirm/gibs/2027-02-30`, 400], // regex-shaped future garbage is still a 400
      [`/tiles/confirm/gibs/2026-2-5`, 400],
      [`/tiles/confirm/gibs/2027-01-15`, 200], // a future valid day is refused as "today"
    ];
    for (const [url, code] of matrix) {
      const res = await app.inject({ method: "GET", url });
      expect([url, res.statusCode]).toEqual([url, code]);
    }
    const future = await app.inject({ method: "GET", url: `/tiles/confirm/gibs/2027-01-15` });
    expect(future.json()).toEqual({ confirmed: false, reason: "today" });
    await app.close();
  });

  it("refresh drops exactly its (source, date): index, disk, writtenAt and confirmation — the next tile re-fetches", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => realRes(5));
    await f.cache.init();
    const app = await serve(f.cache);
    for (const url of [tileAt("gibs", YESTERDAY), tileAt("gibs", YESTERDAY, 1), tileAt("gibs", "2026-12-06")]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: "GET", url: `/tiles/confirm/gibs/${YESTERDAY}` })).statusCode).toBe(200);
    expect(f.cache.status()).toMatchObject({ files: 3, confirmedDates: 1 });

    const res = await app.inject({ method: "GET", url: `/tiles/refresh/gibs/${YESTERDAY}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dropped: 2 }); // the two index entries for that pair
    expect(f.cache.status()).toMatchObject({ files: 1, confirmedDates: 0 });
    expect(await existsFile(join(dir, "gibs", YESTERDAY))).toBe(false); // dir (with sentinel) gone
    expect(await existsFile(join(dir, "gibs", "2026-12-06", "1", "0", "0.jpg"))).toBe(true); // other day intact

    const staleHit = await app.inject({ method: "GET", url: tileAt("gibs", YESTERDAY) });
    expect(staleHit.statusCode).toBe(200);
    expect(f.urls).toHaveLength(4); // dropped ⇒ the next view re-fetches the newest slices
    await app.inject({ method: "GET", url: tileAt("gibs", "2026-12-06") });
    expect(f.urls).toHaveLength(4); // intact day served from disk
    await app.close();
  });

  it("refresh validation mirrors confirm, and today is refreshable — that is the Update button's whole point", async () => {
    const dir = await tmpDir();
    const f = makeDated(dir, () => realRes(5));
    await f.cache.init();
    const app = await serve(f.cache);
    expect((await app.inject({ method: "GET", url: tileAt("gibs", YESTERDAY) })).statusCode).toBe(200);
    const matrix: [string, number][] = [
      ["/tiles/refresh/nosuch/2026-12-07", 404],
      ["/tiles/refresh/carto/2026-12-07", 404], // not dated: nothing to refresh
      ["/tiles/refresh/cloudless/2026-12-07", 404],
      ["/tiles/refresh/gibs/not-a-date", 400],
      ["/tiles/refresh/gibs/2026-02-30", 400],
      ["/tiles/refresh/gibs/2026-2-5", 400],
      [`/tiles/refresh/gibs-aqua/${TODAY}`, 200], // nothing cached for the pair: dropped 0
    ];
    for (const [url, code] of matrix) {
      const res = await app.inject({ method: "GET", url });
      expect([url, res.statusCode]).toEqual([url, code]);
    }
    const nasty = await app.inject({ method: "GET", url: "/tiles/refresh/gibs/..%2F..%2Fetc" });
    expect([400, 404]).toContain(nasty.statusCode); // traversal never reaches disk
    expect((await app.inject({ method: "GET", url: `/tiles/refresh/gibs-aqua/${TODAY}` })).json()).toEqual({ dropped: 0 });
    expect(await existsFile(join(dir, "gibs", YESTERDAY, "1", "0", "0.jpg"))).toBe(true); // a rejected refresh touches nothing
    await app.close();
  });
});

describe("warm() — eager high-res queue (wave 27-A)", () => {
  // Warm runs the FULL tile() pipeline at concurrency 2, so the same
  // guardrails apply and must be pinned: traffic counts once, placeholders
  // refuse-not-store, 404s above a source's ladder are refused, and the
  // UTC-day cap skips coords (adsb-fill budget idiom, injectable for tests).
  const JPG = { contentType: "image/jpeg" };

  it("fetches every coord once, then the second warm reports cached", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();

    const t1 = await cache.warm("carto", undefined, [{ z: 3, x0: 4, x1: 5, y0: 2, y1: 2 }]);
    expect(t1).toEqual({ fetched: 2, cached: 0, refused: 0 });
    expect(urls).toHaveLength(2);

    const t2 = await cache.warm("carto", undefined, [{ z: 3, x0: 4, x1: 5, y0: 2, y1: 2 }]);
    expect(t2).toEqual({ fetched: 0, cached: 2, refused: 0 });
    expect(urls).toHaveLength(2); // hits never re-fetch

    const st = cache.status();
    expect(st.warms).toEqual({ fetched: 2, cached: 2, refused: 0, today: 4 });
  });

  it("never exceeds 2 concurrent upstream fetches", async () => {
    const dir = await tmpDir();
    let inflight = 0;
    let peak = 0;
    const { fetchImpl } = upstream(async () => {
      inflight++;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      return { ok: true, body: png(1) };
    });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const t = await cache.warm("carto", undefined, [{ z: 2, x0: 0, x1: 3, y0: 0, y1: 1 }]); // 8 tiles
    expect(t.fetched).toBe(8);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("counts upstream bytes exactly once per warm fetch (rides tile())", async () => {
    const dir = await tmpDir();
    const count = vi.fn();
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(3) }));
    const cache = makeCache({ dir, fetchImpl, traffic: { count } });
    await cache.init();
    await cache.warm("carto", undefined, [{ z: 3, x0: 4, x1: 5, y0: 2, y1: 2 }]); // 2 tiles
    expect(count).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledWith("in", png(3).length);
  });

  it("refuses what tile() refuses: unknown source, past-ladder zoom, placeholder bodies", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, ...JPG, body: png(2, 4096) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();

    expect(await cache.warm("nosuch", undefined, [{ z: 1, x0: 0, x1: 0, y0: 0, y1: 0 }])).toEqual({
      fetched: 0,
      cached: 0,
      refused: 1,
    });
    // z10 > the GIBS natural 9: 404 above the source's ladder, upstream
    // untouched — a warm range the source does not carry simply refuses.
    expect(await cache.warm("gibs-aqua", "2026-11-30", [{ z: 10, x0: 0, x1: 0, y0: 0, y1: 0 }])).toEqual({
      fetched: 0,
      cached: 0,
      refused: 1,
    });
    expect(urls).toHaveLength(0);

    // Dated source: the real composite body (4 kB) stores; NASA's
    // provisional placeholder (1665 B) is served but never stored — the
    // intra-day rule rides warm unchanged. GIBS URLs are row-before-col,
    // so /2/1/1.jpg is (z2,x1,y1) and /2/1/2.jpg is (z2,x2,y1).
    const mixed = upstream((url) => ({
      ok: true,
      ...JPG,
      body: url.endsWith("/2/1/2.jpg") ? png(1, 1665) : png(2, 4096),
    }));
    const cache2 = makeCache({ dir: await tmpDir(), fetchImpl: mixed.fetchImpl });
    await cache2.init();
    const range = [{ z: 2, x0: 1, x1: 2, y0: 1, y1: 1 }];
    expect(await cache2.warm("gibs", "2026-11-30", range)).toEqual({ fetched: 1, cached: 0, refused: 1 });
    expect(await cache2.warm("gibs", "2026-11-30", range)).toEqual({
      fetched: 0,
      cached: 1, // the stored real tile is a disk hit
      refused: 1, // the placeholder re-fetches and refuses again — that is the rule
    });
    expect(cache2.status().files).toBe(1); // only the real tile is on disk
  });

  it("upstream failures refuse the coord and never throw", async () => {
    const dir = await tmpDir();
    const cache = makeCache({ dir, fetchImpl: throwingFetch() });
    await cache.init();
    expect(await cache.warm("carto", undefined, [{ z: 1, x0: 0, x1: 1, y0: 0, y1: 0 }])).toEqual({
      fetched: 0,
      cached: 0,
      refused: 2,
    });
  });

  it("warmDayCap skips coords past the cap until the UTC day rolls", async () => {
    const dir = await tmpDir();
    let clockMs = Date.UTC(2026, 10, 30, 12);
    const { fetchImpl } = upstream(() => ({ ok: true, body: png(1) }));
    const cache = createTileCache({
      sources: defaultSources("test-key"),
      dir,
      fetchImpl,
      now: () => clockMs,
      warmDayCap: 3,
    });
    await cache.init();

    const t1 = await cache.warm("carto", undefined, [{ z: 2, x0: 0, x1: 3, y0: 0, y1: 1 }]); // 8 coords
    expect(t1).toEqual({ fetched: 3, cached: 0, refused: 5 });
    expect(cache.status().warms).toEqual({ fetched: 3, cached: 0, refused: 5, today: 3 });

    // Still refused today (the day count is per processed coord, cap-first).
    expect(await cache.warm("carto", undefined, [{ z: 2, x0: 0, x1: 0, y0: 0, y1: 0 }])).toEqual({
      fetched: 0,
      cached: 0,
      refused: 1,
    });

    clockMs += 86_400_000; // UTC tomorrow: budget refilled, counters roll
    const t3 = await cache.warm("carto", undefined, [{ z: 2, x0: 0, x1: 0, y0: 0, y1: 0 }]);
    expect(t3).toEqual({ fetched: 0, cached: 1, refused: 0 }); // cached from t1's first coords
    expect(cache.status().warms).toEqual({ fetched: 3, cached: 1, refused: 6, today: 1 });
  });

  it("router sources warm through the candidate pipeline (patch mirrors the win)", async () => {
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, ...JPG, body: png(5, 4096) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();

    const t = await cache.warm("patch-latest", undefined, [{ z: 1, x0: 0, x1: 0, y0: 0, y1: 0 }]);
    expect(t).toEqual({ fetched: 1, cached: 0, refused: 0 });
    expect(urls.some((u) => u.includes("gibs.earthdata.nasa.gov"))).toBe(true); // rode a GIBS candidate
    expect(cache.status().routes.attempts).toBeGreaterThan(0);

    // The candidate's bytes were mirrored under the patch key: a follow-up
    // warm is a disk hit, upstream untouched.
    const t2 = await cache.warm("patch-latest", undefined, [{ z: 1, x0: 0, x1: 0, y0: 0, y1: 0 }]);
    expect(t2).toEqual({ fetched: 0, cached: 1, refused: 0 });
    expect(urls).toHaveLength(1);
  });

  it("status() carries the zeroed warms tally before any warm", async () => {
    const dir = await tmpDir();
    const cache = makeCache({ dir, fetchImpl: throwingFetch() });
    await cache.init();
    expect(cache.status().warms).toEqual({ fetched: 0, cached: 0, refused: 0, today: 0 });
  });

  it("concurrency is GLOBAL: two overlapping warm() calls never exceed 2 in flight", async () => {
    // I1 fix round 1: per-call concurrency let a pan during a draining warm
    // stack a second concurrency-2 queue on top of the first. warm() calls
    // serialize on one promise-chain tail, so the in-flight ceiling holds
    // across frames; the second frame's coords simply queue behind.
    const dir = await tmpDir();
    let active = 0;
    let peak = 0;
    const { fetchImpl } = upstream(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return { ok: true, body: png(4, 4096) };
    });
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    // Two frames, deliberately overlapping: 4 coords each, neither awaited
    // between the calls (per-call concurrency would peak at 4).
    const p1 = cache.warm("carto", undefined, [{ z: 5, x0: 8, x1: 9, y0: 8, y1: 9 }]);
    const p2 = cache.warm("carto", undefined, [{ z: 6, x0: 33, x1: 34, y0: 33, y1: 34 }]);
    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toEqual({ fetched: 4, cached: 0, refused: 0 });
    expect(t2).toEqual({ fetched: 4, cached: 0, refused: 0 });
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("hostile ranges are skipped in the flatten, never looped over (C1 mirror)", async () => {
    // The hub refuses these; a direct cache.warm call must not hang either:
    // 2**54 would spin the flatten loop forever (x++ rounds onto itself),
    // and negatives/2**z overruns would queue coords tile() can never serve.
    const dir = await tmpDir();
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(7) }));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const t = await cache.warm("carto", undefined, [
      { z: 0, x0: 2 ** 54, x1: 2 ** 54, y0: 0, y1: 0 },
      { z: 12, x0: -1, x1: 1, y0: 0, y1: 0 },
      { z: 1, x0: 0, x1: 2, y0: 0, y1: 0 },
      { z: 2 ** 40, x0: 0, x1: 0, y0: 0, y1: 0 },
    ]);
    expect(t).toEqual({ fetched: 0, cached: 0, refused: 0 }); // skipped, not refused: hostile coords are never queued
    expect(urls).toHaveLength(0);
  });
});

describe("GET /tiles/patchmap/:source/:z/:x/:y.json — stitch provenance (wave 27-B)", () => {
  // The route is READ-ONLY: it answers sidecar bytes a past stitch already
  // stored, so every test stubs a fetch that must never be called. `tb` =
  // the tile's byteLength at stitch time — the read-side pairing law (task
  // 8 fix round) answers a sidecar only while its tile is exactly those
  // bytes on disk.
  const sidecarDoc = (tb: number): string =>
    JSON.stringify({ v: 1, tile: [2, 1, 1], cells: [], polys: [], cellOf: [], tb });

  async function sidecarCache(dir: string, withSidecar = true) {
    const { fetchImpl, urls } = upstream(() => ({ ok: true, body: png(9) }));
    await mkdir(join(dir, "patch-best", "static", "2", "1"), { recursive: true });
    const tile = Buffer.from(png(3, BIG));
    await writeFile(join(dir, "patch-best", "static", "2", "1", "1.jpg"), tile);
    if (withSidecar) await writeFile(join(dir, "patch-best", "static", "2", "1", "1.patch.json"), sidecarDoc(tile.length));
    const cache = makeCache({ dir, fetchImpl });
    await cache.init();
    const app = await serve(cache);
    return { cache, app, urls };
  }

  it("answers the stored sidecar as JSON and fetches nothing", async () => {
    const dir = await tmpDir();
    const { app, urls } = await sidecarCache(dir);
    const r = await app.inject({ method: "GET", url: "/tiles/patchmap/patch-best/2/1/1.json" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("application/json");
    expect(r.json()).toEqual(JSON.parse(sidecarDoc(BIG)));
    expect(urls).toHaveLength(0);
    await app.close();
  });

  it("404 for an absent sidecar, a garbage one and a non-patch source; never fetches", async () => {
    const dir = await tmpDir();
    const { app, urls } = await sidecarCache(dir);
    const miss = await app.inject({ method: "GET", url: "/tiles/patchmap/patch-best/2/1/0.json" });
    expect(miss.statusCode).toBe(404);
    const gibs = await app.inject({ method: "GET", url: "/tiles/patchmap/gibs/2026-11-28/2/1/1.json" });
    expect(gibs.statusCode).toBe(404); // route template never matches dates — injects as source=gibs shape below
    const esri = await app.inject({ method: "GET", url: "/tiles/patchmap/esri/2/1/1.json" });
    expect(esri.statusCode).toBe(404);
    const trashDir = await tmpDir();
    const t = await sidecarCache(trashDir, false);
    await writeFile(join(trashDir, "patch-best", "static", "2", "1", "1.patch.json"), "{not json");
    const garbage = await t.app.inject({ method: "GET", url: "/tiles/patchmap/patch-best/2/1/1.json" });
    expect(garbage.statusCode).toBe(404);
    expect(urls).toHaveLength(0);
    await app.close();
    await t.app.close();
  });

  it("404 once the paired tile leaves the disk — the sidecar alone must not answer", async () => {
    const dir = await tmpDir();
    const { app } = await sidecarCache(dir);
    expect((await app.inject({ method: "GET", url: "/tiles/patchmap/patch-best/2/1/1.json" })).statusCode).toBe(200);
    await rm(join(dir, "patch-best", "static", "2", "1", "1.jpg"), { force: true });
    const r = await app.inject({ method: "GET", url: "/tiles/patchmap/patch-best/2/1/1.json" });
    expect(r.statusCode).toBe(404);
    await app.close();
  });

  it("400 class mirrors the tile routes: bad coords, bad suffix, z past the cap", async () => {
    const dir = await tmpDir();
    const { app } = await sidecarCache(dir);
    for (const url of [
      "/tiles/patchmap/patch-best/abc/1/1.json", // z not numeric
      "/tiles/patchmap/patch-best/2/-1/1.json", // negative coord (COORD_RE)
      "/tiles/patchmap/patch-best/20/0/0.json", // z above the global cap
      "/tiles/patchmap/patch-best/2/99999/1.json", // x off the ladder
      "/tiles/patchmap/patch-best/2/1/1.jpg", // wrong suffix
      "/tiles/patchmap/patch-best/2/1/1.json.json", // double suffix must never reach the join
      "/tiles/patchmap/patch-latest/2/1/1.jpg.json", // the other patch view neither
    ]) {
      const r = await app.inject({ method: "GET", url });
      expect(r.statusCode).toBe(400);
    }
    await app.close();
  });

  it("the sidecar is invisible to the LRU census and never addressable as a tile", async () => {
    const dir = await tmpDir();
    const { cache } = await sidecarCache(dir);
    expect(cache.status().files).toBe(1); // only the .jpg is indexed
    const asTile = await cache.tile("patch-best", undefined, "2", "1", "1.patch.json".slice(2, 5), "json");
    expect(asTile.status).toBeGreaterThanOrEqual(400); // no route spelling reaches it
  });
});

// ── Pixel darkness law (2026-12-25) ──────────────────────────────────────────
// NASA re-publishes young-day black WITH fresh JPEG noise: live-measured at
// 2065–2462 B (gibs-aqua 12-23/12-24 stragglers over Central America), ABOVE
// PLACEHOLDER_MAX_BYTES — so the 2026-12-08 size law passes it: those bytes
// get stored (frozen under confirmed dates), mirrored under patch keys, and
// painted by the stitch as the black swath bands of the Christmas report. A
// dated body that DECODES placeholder-dark is refused exactly like a small
// placeholder, regardless of size. The darkness rule mirrors the client probe
// verbatim (src/map/basemap.ts DARK_TILE_BLACK_FRAC / DARK_TILE_DISTINCT):
// ≥90 % black pixels (luma < 8) AND ≤256 distinct colors. The AND is the
// night-side survival clause — true-color night reads black but carries JPEG
// noise (hundreds+ of colors; the 2026-12-25 disk census measured 16k+ real
// tiles: every dark-but-real one carried 259+ colors). Decode failure or no
// codecs bound → size-only law, byte-identical to pre-fix behavior (never
// worse than 2026-12-08).
describe("pixel darkness law — placeholder-DARK dated bodies are refused regardless of size", () => {
  const CODEC_WASM = new URL("../server/patch_codecs.wasm", import.meta.url);
  const bind = (): PatchCodecs => bindPatchCodecs(readFileSync(CODEC_WASM))!;
  const asOk = <T extends { status: number }>(r: T): Extract<T, { status: 200 }> => {
    if (r.status !== 200) throw new Error(`expected a 200, got ${r.status}`);
    return r as Extract<T, { status: 200 }>;
  };
  // Deterministic dither-black JPEGs from ONE generator at two compression
  // points (calibrated live): q75 → ~2.9 kB, ~100 % black, ~39 colors =
  // NASA's noise-recompressed black placeholder; q95 → ~17 kB, ~100 % black,
  // 259 colors = a REAL night side. The meta test below re-asserts both
  // classifications so a codec change can never silently drift a fixture.
  const grainJpg = (q: number): Uint8Array => {
    const rgba = new Uint8Array(256 * 256 * 4);
    let s = 4242;
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let p = 0; p < 256 * 256; p++) {
      rgba[p * 4] = Math.floor(rnd() * 9);
      rgba[p * 4 + 1] = Math.floor(rnd() * 9);
      rgba[p * 4 + 2] = Math.floor(rnd() * 9);
      rgba[p * 4 + 3] = 255;
    }
    return bind().encodeRgba({ w: 256, h: 256, rgba }, q)!;
  };
  const darkOf = (jpg: Uint8Array): { blackFrac: number; distinct: number } => {
    const img = bind().decode(jpg)!;
    let black = 0;
    const colors = new Set<number>();
    const d = img.rgba;
    for (let i = 0; i < d.length; i += 4) {
      if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 8) black++;
      if (colors.size <= 258) colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    }
    return { blackFrac: black / (d.length / 4), distinct: colors.size };
  };

  const TODAY = "2026-12-08";
  const DAY_START = Date.UTC(2026, 11, 8, 12);

  function pixelCache(dir: string, body: Uint8Array, withCodecs = true) {
    const { fetchImpl, urls } = upstream(() => ({
      ok: true,
      contentType: "image/jpeg",
      body,
    }));
    const opts: TileCacheOpts = {
      sources: defaultSources("test-key"),
      dir,
      fetchImpl,
      now: () => DAY_START,
    };
    if (withCodecs) opts.codecs = () => bind();
    return { cache: createTileCache(opts), urls };
  }

  it("the fixtures straddle the law exactly (DARK > 2048 B placeholder-dark; NIGHT > 2048 B, ≥ 90 % black, > 256 colors)", () => {
    const dark = grainJpg(75);
    const night = grainJpg(95);
    expect(dark.length).toBeGreaterThan(2048);
    expect(night.length).toBeGreaterThan(2048);
    const dm = darkOf(dark);
    expect(dm.blackFrac).toBeGreaterThanOrEqual(0.9);
    expect(dm.distinct).toBeLessThanOrEqual(256);
    const nm = darkOf(night);
    expect(nm.blackFrac).toBeGreaterThanOrEqual(0.9); // ≥ 90 % black yet REAL
    expect(nm.distinct).toBeGreaterThan(256);
  });

  it("a > 2048 B placeholder-dark dated body is refused like a small placeholder — served, stored nowhere, counted", async () => {
    const dir = await tmpDir();
    const { cache, urls } = pixelCache(dir, grainJpg(75));
    await cache.init();
    const a = await cache.tile("gibs-aqua", TODAY, "1", "0", "0", "jpg");
    expect(a.status).toBe(200);
    expect(asOk(a).noStore).toBe(true); // pass-through only
    expect(await existsFile(join(dir, "gibs-aqua", TODAY, "1", "0", "0.jpg"))).toBe(false);
    expect(cache.status()).toMatchObject({ files: 0, placeholdersRefused: 1 });
    const b = await cache.tile("gibs-aqua", TODAY, "1", "0", "0", "jpg");
    expect(asOk(b).noStore).toBe(true);
    expect(urls).toHaveLength(2); // never stored → re-asked, self-heals when slices land
    expect(cache.status().placeholdersRefused).toBe(2);
  });

  it("a real night side survives: ≥ 90 % black but > 256 distinct colors stores normally", async () => {
    const dir = await tmpDir();
    const { cache, urls } = pixelCache(dir, grainJpg(95));
    await cache.init();
    const a = await cache.tile("gibs-aqua", TODAY, "1", "0", "0", "jpg");
    expect(a.status).toBe(200);
    expect(asOk(a).noStore).toBeUndefined();
    expect(await existsFile(join(dir, "gibs-aqua", TODAY, "1", "0", "0.jpg"))).toBe(true);
    expect(cache.status()).toMatchObject({ files: 1, placeholdersRefused: 0 });
    await cache.tile("gibs-aqua", TODAY, "1", "0", "0", "jpg");
    expect(urls).toHaveLength(1); // served from disk
  });

  it("undecodable bytes above the size cap store as usual — decode failure is real, never worse", async () => {
    const dir = await tmpDir();
    const { cache } = pixelCache(dir, png(9, 5000)); // pseudo-random, not a JPEG
    await cache.init();
    const r = await cache.tile("gibs-aqua", TODAY, "1", "0", "0", "jpg");
    expect(r.status).toBe(200);
    expect(asOk(r).noStore).toBeUndefined();
    expect(cache.status()).toMatchObject({ files: 1, placeholdersRefused: 0 });
  });

  it("with no codecs bound the law degrades to size-only — a DARK body above the cap stores (2026-12-08 behavior)", async () => {
    const dir = await tmpDir();
    const { cache } = pixelCache(dir, grainJpg(75), false);
    await cache.init();
    const r = await cache.tile("gibs-aqua", TODAY, "1", "0", "0", "jpg");
    expect(r.status).toBe(200);
    expect(asOk(r).noStore).toBeUndefined();
    expect(await existsFile(join(dir, "gibs-aqua", TODAY, "1", "0", "0.jpg"))).toBe(true);
    expect(cache.status()).toMatchObject({ files: 1, placeholdersRefused: 0 });
  });
});
