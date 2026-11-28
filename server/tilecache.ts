import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { TrafficCounter } from "./traffic.js";

// Wave 13 §B — offline basemap tile cache. The browser never talks to the
// Carto CDN: GET /tiles/{z}/{x}/{y}.png streams through this cache
// (data/tiles/{z}/{x}/{y}.png), so once a viewport has loaded it reloads
// without internet, and the API key never ships to the client. Eviction is
// byte-cap LRU adapted from HistoryRecorder.evict — atime touch-on-hit,
// delete-oldest to fit.

const UPSTREAM = "https://basemaps.cartocdn.com/dark_all";
// Two zoom levels, different content: the "API KEY REQUIRED" placeholder is
// byte-identical at every coordinate, real tiles are not (probe compares).
const PROBE_COORDS = ["0/0/0", "5/17/11"];
const MAX_Z = 19;
export const TILE_CACHE_MAX_BYTES_DEFAULT = 524_288_000; // 500 MB
const CACHE_CONTROL = "public, max-age=86400";
const COORD_RE = /^\d+$/; // no signs, decimals or traversal

export type TileCacheState = "ready" | "downloading" | "failed" | "off";

export interface TileCacheStatus {
  state: TileCacheState; // off = no key; failed = last fetch/scan failed
  bytes: number; // cache footprint (index sum)
  files: number;
}

export type TileResult =
  | { status: 200; body: Buffer }
  | { status: 400 | 502 | 503; error: string };

/**
 * Probe outcomes (fix wave 2026-11-28): "placeholder" is definitive — the
 * upstream answered and the key does not yield real tiles (or there is no
 * key), so the client switches to OpenFreeMap for good. "network" is not
 * definitive — the upstream could not be reached, so the client must replay
 * its persisted basemap choice instead of falling back (offline reloads can
 * still use the tile cache).
 */
export type ProbeOutcome = "ok" | "placeholder" | "network";

export interface TileCache {
  /** Scan the cache dir into the LRU index, then evict a backlog to cap. Never throws. */
  init(): Promise<void>;
  /** Validation order: shape → key → cache → upstream. Never throws. */
  tile(zRaw: string, xRaw: string, yRaw: string): Promise<TileResult>;
  /** Two-tile byte-compare upstream key check (placeholder detection). */
  probe(): Promise<ProbeOutcome>;
  /** Never throws. */
  status(): TileCacheStatus;
}

export interface TileCacheOpts {
  dir: string;
  fetchImpl?: typeof fetch;
  key?: string;
  maxBytes?: number;
  log?: (msg: string) => void;
  now?: () => number;
  traffic?: TrafficCounter;
}

// Strict integer check; digits-only strings cannot be negative, fractional or
// traversal, and 2^19 fits comfortably in a safe integer.
function parseTile(zRaw: string, xRaw: string, yRaw: string): { z: number; x: number; y: number } | null {
  if (!COORD_RE.test(zRaw) || !COORD_RE.test(xRaw) || !COORD_RE.test(yRaw)) return null;
  const z = Number(zRaw);
  const x = Number(xRaw);
  const y = Number(yRaw);
  if (!Number.isSafeInteger(z) || z > MAX_Z) return null;
  if (!Number.isSafeInteger(x) || x >= 2 ** z) return null;
  if (!Number.isSafeInteger(y) || y >= 2 ** z) return null;
  return { z, x, y };
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createTileCache(opts: TileCacheOpts): TileCache {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const key = opts.key ?? "";
  const maxBytes = opts.maxBytes ?? TILE_CACHE_MAX_BYTES_DEFAULT;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});

  // id "z/x/y" → footprint + last-access clock, the LRU index (HistoryRecorder
  // pattern: authoritative in memory, rebuilt from disk by init()).
  const index = new Map<string, { size: number; atime: number }>();
  let inflight = 0;
  let lastFailed = false;
  let scanFailed = false;

  const totalBytes = (): number => {
    let t = 0;
    for (const e of index.values()) t += e.size;
    return t;
  };

  // Files can be evicted between readdir and stat; anything unreadable is
  // skipped rather than failing the scan.
  async function scanFile(id: string): Promise<void> {
    try {
      const st = await stat(join(opts.dir, `${id}.png`));
      index.set(id, { size: st.size, atime: st.atimeMs || st.mtimeMs || 0 });
    } catch {
      /* raced eviction or unreadable — skip */
    }
  }

  // A raced-away (ENOENT) directory is an empty directory; anything else is a
  // real failure and lands in status(). Per-directory so one unreadable z- or
  // x-dir never aborts the whole scan: a partial index would under-count the
  // footprint and let the byte cap be busted.
  function markScanFailure(e: unknown): void {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    scanFailed = true;
    log(`tiles: scan failed — ${errText(e)}`);
  }

  async function init(): Promise<void> {
    index.clear();
    scanFailed = false;
    let zdirs;
    try {
      zdirs = await readdir(opts.dir, { withFileTypes: true });
    } catch (e) {
      // A missing dir is an empty cache; anything else is a real failure.
      markScanFailure(e);
      return;
    }
    for (const zd of zdirs) {
      if (!zd.isDirectory() || !COORD_RE.test(zd.name)) continue;
      const z = Number(zd.name);
      if (!Number.isSafeInteger(z) || z > MAX_Z) continue;
      let xdirs;
      try {
        xdirs = await readdir(join(opts.dir, zd.name), { withFileTypes: true });
      } catch (e) {
        markScanFailure(e);
        continue;
      }
      for (const xd of xdirs) {
        if (!xd.isDirectory() || !COORD_RE.test(xd.name)) continue;
        let yfiles;
        try {
          yfiles = await readdir(join(opts.dir, zd.name, xd.name));
        } catch (e) {
          markScanFailure(e);
          continue;
        }
        for (const yf of yfiles) {
          if (!yf.endsWith(".png")) continue;
          const y = yf.slice(0, -4);
          if (!COORD_RE.test(y)) continue;
          await scanFile(`${z}/${xd.name}/${y}`);
        }
      }
    }
    // The scanned backlog can already exceed the cap (e.g. the env cap was
    // lowered between runs) — evict to fit now, not lazily on first fetch.
    await evict();
  }

  /**
   * Delete the least-recently-used entries until the footprint fits (copied
   * from HistoryRecorder.evict: total recomputed from the LIVE index every
   * iteration, keep-newest invariant — a lone tile is never evicted).
   */
  async function evict(): Promise<void> {
    for (;;) {
      const total = totalBytes();
      if (total <= maxBytes || index.size <= 1) break;
      let oldestId: string | null = null;
      let oldestAtime = Infinity;
      for (const [id, e] of index) {
        if (e.atime < oldestAtime) {
          oldestAtime = e.atime;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      index.delete(oldestId);
      // The file may already be gone — ignore the error.
      await unlink(join(opts.dir, `${oldestId}.png`)).catch(() => {});
    }
  }

  // tmp + rename so concurrent fetches of the same tile never interleave.
  // The tmp name is unique per call: a shared `${p}.tmp` lets two stores
  // race — the loser's rename ENOENTs (the winner already promoted it) and
  // interleaved writes can even promote torn bytes forever.
  let storeSeq = 0;
  async function store(id: string, body: Buffer): Promise<boolean> {
    const p = join(opts.dir, `${id}.png`);
    const tmp = `${p}.tmp-${process.pid}-${++storeSeq}`;
    try {
      await mkdir(dirname(p), { recursive: true });
      await writeFile(tmp, body);
      await rename(tmp, p);
      return true;
    } catch (e) {
      // A failed store must not leave an unscannable residue behind: tmp
      // names end in .tmp-<pid>-<n>, which the index scan never lists, so a
      // stray here would be permanent uncounted bytes.
      await unlink(tmp).catch(() => {});
      log(`tiles: store failed for ${id} — ${errText(e)}`);
      return false;
    }
  }

  async function tile(zRaw: string, xRaw: string, yRaw: string): Promise<TileResult> {
    const c = parseTile(zRaw, xRaw, yRaw);
    if (!c) return { status: 400, error: "invalid tile" };
    if (!key) return { status: 503, error: "no carto key" };
    const id = `${c.z}/${c.x}/${c.y}`;

    try {
      const body = await readFile(join(opts.dir, `${id}.png`));
      // A zero-byte read is never a real tile (crash residue, or macOS
      // happily "reading" a stray directory) — treat it as a miss and let
      // the store below overwrite or fail honestly instead of serving an
      // empty 200 forever.
      if (body.length > 0) {
        index.set(id, { size: body.length, atime: now() }); // touch-on-hit
        return { status: 200, body };
      }
    } catch {
      /* miss */
    }

    inflight++;
    try {
      const res = await fetchImpl(`${UPSTREAM}/${c.z}/${c.x}/${c.y}@2x.png?key=${key}`);
      if (!res.ok) {
        lastFailed = true;
        log(`tiles: upstream ${res.status} for ${id}`);
        return { status: 502, error: "upstream failed" };
      }
      const ctype = res.headers.get("content-type") ?? "";
      const body = Buffer.from(await res.arrayBuffer());
      opts.traffic?.count("in", body.length);
      if (!ctype.startsWith("image/png")) {
        lastFailed = true;
        log(`tiles: upstream served ${ctype || "unknown type"} for ${id}`);
        return { status: 502, error: "upstream failed" };
      }
      if (await store(id, body)) {
        index.set(id, { size: body.length, atime: now() });
        lastFailed = false;
        await evict();
      }
      // Even when the store failed the bytes are valid — serve them.
      return { status: 200, body };
    } catch (e) {
      lastFailed = true;
      log(`tiles: ${id} fetch failed — ${errText(e)}`);
      return { status: 502, error: "upstream failed" };
    } finally {
      inflight--;
    }
  }

  async function probe(): Promise<ProbeOutcome> {
    // No key is definitive: carto can never work here, so the client should
    // switch to OpenFreeMap and remember it.
    if (!key) return "placeholder";
    try {
      const [resA, resB] = await Promise.all(
        PROBE_COORDS.map((c) => fetchImpl(`${UPSTREAM}/${c}.png?key=${key}`)),
      );
      // A non-2xx upstream means the outcome is unknown (rate-limited, down,
      // ...), not that the key is bad — the client replays its sticky choice.
      if (!resA.ok || !resB.ok) return "network";
      const a = Buffer.from(await resA.arrayBuffer());
      const b = Buffer.from(await resB.arrayBuffer());
      opts.traffic?.count("in", a.length);
      opts.traffic?.count("in", b.length);
      return a.equals(b) ? "placeholder" : "ok";
    } catch {
      return "network";
    }
  }

  function status(): TileCacheStatus {
    let state: TileCacheState = "ready";
    if (!key) state = "off";
    else if (inflight > 0) state = "downloading";
    else if (lastFailed || scanFailed) state = "failed";
    return { state, bytes: totalBytes(), files: index.size };
  }

  return { init, tile, probe, status };
}

/**
 * Routes for the tile cache — register before the fastifyStatic fallback
 * (same order rule as /icons/*) so GET /tiles/* is always answered by the API.
 */
export function registerTileRoutes(app: FastifyInstance, tiles: TileCache): void {
  // Server-side key probe. 200 = real tiles. 502 = definitive placeholder or
  // no key (client switches to OpenFreeMap and persists it). 503 = network
  // failure — nothing was proven about the key, so the client replays its
  // persisted basemap choice instead of falling back (offline-reload fix).
  app.get("/tiles/probe", async (_req, reply) => {
    const outcome = await tiles.probe();
    if (outcome === "ok") return reply.code(200).send({ ok: true });
    if (outcome === "network") return reply.code(503).send({ ok: false, network: true });
    return reply.code(502).send({ ok: false });
  });

  app.get("/tiles/:z/:x/:y.png", async (req, reply) => {
    const p = req.params as { z: string; x: string; y: string };
    const r = await tiles.tile(p.z, p.x, p.y);
    if (r.status !== 200) return reply.code(r.status).send({ error: r.error });
    reply.header("Cache-Control", CACHE_CONTROL);
    return reply.type("image/png").send(r.body);
  });
}
