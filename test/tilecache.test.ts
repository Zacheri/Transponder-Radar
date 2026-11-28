import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import {
  createTileCache,
  registerTileRoutes,
  type TileCache,
  type TileCacheOpts,
} from "../server/tilecache.js";
import { waitFor } from "./util.js";

// Wave 13 §B route matrix: shape → key → cache → upstream validation order,
// store-only-200-image/png, atime-LRU evict-to-cap, and the two-tile
// byte-compare probe (the placeholder detection moved from the browser).
// Everything offline: the upstream CDN is always the stubbed fetchImpl.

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

// Stub upstream: records every requested URL, answers with canned responses.
function upstream(responder: (url: string) => StubRes | Promise<StubRes>) {
  const urls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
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
  return { fetchImpl, urls };
}

function throwingFetch(): typeof fetch {
  return (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
}

let tick = 0; // injected `now`: a strict counter makes atime order explicit

function makeCache(opts: Partial<TileCacheOpts> & { dir: string }): TileCache {
  tick = 0;
  return createTileCache({ key: "test-key", now: () => ++tick, ...opts });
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
    expect(new Uint8Array(await readFile(join(dir, "3", "4", "2.png")))).toEqual(png(1));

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

    const [a, b] = await Promise.all([cache.tile("3", "1", "1"), cache.tile("3", "1", "1")]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(logs.join("\n")).not.toContain("store failed"); // no ENOENT loser

    // The promoted file is one of the two bodies whole, never a tear of both.
    const disk = await readFile(join(dir, "3", "1", "1.png"));
    const intact = Buffer.compare(disk, Buffer.from(png(1, 40))) === 0 || Buffer.compare(disk, Buffer.from(png(2, 60))) === 0;
    expect(intact).toBe(true);

    const files = await readdir(join(dir, "3", "1"));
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
    expect(await existsFile(join(dir, "2", "1", "0.png"))).toBe(false);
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
    expect(await existsFile(join(dir, "2", "0", "1.png"))).toBe(false);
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
    expect(await existsFile(join(dir, "2", "2", "2.png"))).toBe(false);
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
    expect(await existsFile(join(dir, "1", "0", "1.png"))).toBe(false);
    expect(await existsFile(join(dir, "1", "0", "0.png"))).toBe(true);

    expect((await get(COORDS[4])).statusCode).toBe(200); // evicts 1/1/0 next
    expect(cache.status()).toMatchObject({ bytes: 120, files: 3 });
    expect(await existsFile(join(dir, "1", "1", "0.png"))).toBe(false);
    expect(await existsFile(join(dir, "1", "0", "0.png"))).toBe(true);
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
    expect(await existsFile(join(dir, "0", "0", "0.png"))).toBe(true);
    await app.close();
  });

  it("rebuilds the footprint from disk on init and evicts the scanned backlog to cap", async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, "4", "0"), { recursive: true });
    await mkdir(join(dir, "4", "1"), { recursive: true });
    await writeFile(join(dir, "4", "0", "0.png"), png(1)); // older atime
    await writeFile(join(dir, "4", "1", "0.png"), png(2)); // newer atime
    const base = new Date(Date.now() - 60_000).getTime();
    const { utimes } = await import("node:fs/promises");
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
    expect(createTileCache({ dir }).status()).toEqual({ state: "off", bytes: 0, files: 0 });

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
    expect(cache.status()).toEqual({ state: "ready", bytes: 0, files: 0 });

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
    await mkdir(join(dir, "3", "1", "1.png"), { recursive: true });
    const res = await cache.tile("3", "1", "1");
    // A failed store still serves the freshly fetched bytes...
    expect(res.status).toBe(200);
    expect(logs.some((l) => l.includes("store failed"))).toBe(true);
    // ...but must not leave the unique tmp behind.
    const left = await readdir(join(dir, "3", "1"));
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
    await mkdir(join(dir, "4", "2"), { recursive: true });
    await writeFile(join(dir, "4", "2", "3.png"), Buffer.alloc(0)); // crash residue
    await cache.init();
    const res = await cache.tile("4", "2", "3");
    expect(res.status).toBe(200);
    expect(calls).toBe(1); // refetched, not served empty
    if (res.status === 200) expect(res.body.length).toBeGreaterThan(0);
  });
});
