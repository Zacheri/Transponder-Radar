import type maplibregl from "maplibre-gl";
import {
  loadBasemap,
  saveBasemap,
  loadSatelliteDate,
  loadSatelliteProduct,
  saveSatelliteDate,
  saveSatelliteProduct,
  satelliteDateProvenance,
  saveSatelliteDateSeed,
  saveSatelliteDateWanted,
  shiftIsoDate,
  todayIso,
  isSatelliteChoice,
  type BasemapChoice,
  type SatDateProvenance,
  type SatelliteChoice,
  type SatelliteDateHint,
} from "../data/basemap-cfg.js";
import type { StorageLike } from "../data/icon-colors.js";

export const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

// Carto's style uses one id for its source and its single raster layer.
export const CARTO_SOURCE_ID = "carto";

// Raster styles carry no glyphs of their own; text layers need an external
// source. demotiles serves "Noto Sans Regular" (see CRAFT_TEXT_FONT).
const GLYPHS_URL = "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf";

// Tiles come from the local server's offline cache (server/tilecache.ts), so
// the Carto key no longer rides on tile URLs and never ships to the browser.

// --- Render-stage cap (wave 27-A) ------------------------------------------
// `radar.mapLod` gives up stages of raster render detail; the cap is
// materialized as the raster sources' maxzoom — over-zoom past maxzoom is
// maplibre's default over-scale, which is exactly the cap rendering. Zooming
// never rebuilds: the cap is decided when the source is built.
export const MIN_RENDER_ZOOM = 1;

/** cap = stages of detail given up; 0 = today. undefined natural = z22 (carto). */
export function capSourceZoom(natural: number | undefined, cap: number): number {
  return Math.max(MIN_RENDER_ZOOM, (natural ?? 22) - Math.max(0, cap | 0));
}

export function cartoStyle(lodCap = 0): maplibregl.StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: {
      [CARTO_SOURCE_ID]: {
        type: "raster",
        tiles: ["/tiles/{z}/{x}/{y}.png"],
        tileSize: 256,
        // Cap 0 adds NO maxzoom key — the uncapped source shape is pinned
        // byte-identical by the existing fixtures.
        ...(lodCap > 0 ? { maxzoom: capSourceZoom(undefined, lodCap) } : {}),
        attribution: "© OpenStreetMap contributors © CARTO",
      },
    },
    layers: [{ id: CARTO_SOURCE_ID, type: "raster", source: CARTO_SOURCE_ID }],
  };
}

/**
 * "ok" = real tiles; "placeholder" = definitive (server says the key yields
 * placeholder bytes, or there is no key); "network" = inconclusive — the
 * local server answered 503 (upstream unreachable) or was unreachable itself.
 */
export type CartoProbe = "ok" | "placeholder" | "network";

// The key validity check lives server-side (GET /tiles/probe runs the
// two-tile placeholder byte-compare with the server's key — see
// server/tilecache.ts), so the browser just asks the local server.
export async function probeCarto(fetchImpl: typeof fetch = fetch): Promise<CartoProbe> {
  try {
    const res = await fetchImpl("/tiles/probe");
    if (res.ok) return "ok";
    // 503 is the server shrugging, not answering: the carto tiles may be
    // perfectly fine (offline reload, cached backlog) — replay, don't switch.
    return res.status === 503 ? "network" : "placeholder";
  } catch {
    return "network";
  }
}

/**
 * Sticky-basemap decision matrix (fix wave 2026-11-28): probe ok → carto,
 * persisted; definitive placeholder → openfreemap, persisted; network
 * failure → replay the persisted choice (default carto) and persist
 * nothing, so an offline reload keeps using the tile cache the spec
 * promises instead of fetching a doomed OpenFreeMap style.
 *
 * Wave 14 §C: a stored satellite-family choice (gibs/cloudless/esri/usgs) is
 * an explicit user pick and short-circuits the matrix before the probe — the
 * matrix's whole job is picking a dark basemap when the user hasn't chosen;
 * it must never flip or re-persist a satellite value.
 */
export async function resolveBasemap(
  fetchImpl: typeof fetch = fetch,
  storage: StorageLike = localStorage,
  satProbe?: SatProbeFn,
  now?: Date,
  viewTile?: string,
): Promise<BasemapChoice> {
  const stored = loadBasemap(storage);
  if (isSatelliteChoice(stored)) {
    // Explicit satellite pick, but the DATE may still be the absent default.
    // GIBS publishes a recent day as a uniform all-black composite for hours
    // after midnight UTC (the newest complete day is regularly all-black —
    // proven 2026-12-03), so blindly defaulting to yesterday boots satellite
    // users into a black globe ("satellite feed still seems borked"). Seed the
    // newest non-uniform day — only when none was explicitly chosen, so this
    // never overrides a deliberate pick, and never touches the basemap choice.
    // `viewTile` threads the wave-22 viewport softening into the SEED walk —
    // without it a fresh boot seeded a strict-rule day while heal used the
    // softened rule, and the recheck then "upgraded" the day minutes later.
    if (stored === "gibs")
      await resolveSatelliteDate(fetchImpl, storage, now, undefined, satProbe, viewTile);
    return stored;
  }
  const outcome = await probeCarto(fetchImpl);
  const choice: BasemapChoice =
    outcome === "ok"
      ? "carto"
      : outcome === "placeholder"
        ? "openfreemap"
        : loadBasemap(storage) ?? "carto";
  if (outcome !== "network") saveBasemap(choice, storage);
  return choice;
}

// --- Satellite date resolution (fix wave 2026-12-03) ----------------------
//
// GIBS's MODIS true-color composite is published per UTC calendar day, but a
// recent day rides as a UNIFORM all-black placeholder tile (byte-identical at
// every coordinate) until ingest/fill catches up, and 404s entirely while the
// day is mid-composite (the server maps that to 502). Only older days carry
// real imagery. The two-tile byte-compare the Carto probe already uses
// distinguishes the placeholder the same way. resolveSatelliteDate walks back
// from the newest complete day to the most recent one that actually has
// non-uniform tiles, so a satellite boot never lands on a black globe.

export type SatDateProbe = "real" | "uniform" | "missing" | "network";

// Multi-product true color (2026-12-07): single-product pinning was the flaw.
// A live-measured Terra ingest gap (2026-12-05..07: MODIS_Terra 404 for every
// recent day while MODIS_Aqua and VIIRS_NOAA20 served REAL tiles for the SAME
// days) means the resolver must try, per date, in publication priority:
// Aqua (250 m, most reliable NRT publisher) → NOAA20 VIIRS (750 m) → the
// legacy Terra route. Even a fresh day can carry straggler placeholder tiles
// (measured 12-07: Aqua 4/6/4 real 18901 B, 4/3/6 = the identical 1665 B
// all-black placeholder), so the strict per-(product, date) probe rule is
// UNCHANGED — a day with a dark straggler is vetoed, never chosen.
export type SatProduct = "gibs" | "gibs-aqua" | "gibs-noaa20";
export const SAT_PRODUCT_ORDER: SatProduct[] = ["gibs-aqua", "gibs-noaa20", "gibs"];

/** A (product, date) pair — what the resolver picks and storage persists. */
export type SatDay = { product: SatProduct; date: string };

// A sample tile counts as placeholder-black at ≥ this black-pixel fraction…
export const DARK_TILE_BLACK_FRAC = 0.9;
// …combined with ≤ this many distinct colors. The AND is what separates the
// placeholder (1 pure color, or NASA's dithered black at 134 colors on
// 99.5 % black) from a REAL night-side tile: true-color night looks black
// but carries JPEG noise — hundreds-to-thousands of distinct colors.
export const DARK_TILE_DISTINCT = 256;

/** Max placeholder-dark strict samples a day may carry and still be softened
 * by a real viewport tile (2026-12-24). A regional publication gap darkens at
 * most one of the five PROBE_TILES world samples; two or more is a degraded
 * day whose viewport sample cannot vouch for the rest of the globe. */
export const DARK_STRICT_MAX = 1;

/** Darkness profile of a tile: black-pixel fraction + distinct-color count
 * (capped), or null = cannot decode. */
export type TileDarkness = (buf: ArrayBuffer) => Promise<{ blackFrac: number; distinct: number } | null>;

// Browser default: decode the JPEG through createImageBitmap + a 2-D canvas.
// Absent (Node/vitest) yields null = the probe degrades to bytes-only rules.
const browserTileDarkness: TileDarkness = async (buf) => {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") return null;
  try {
    const bmp = await createImageBitmap(new Blob([buf], { type: "image/jpeg" }));
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let black = 0;
    const colors = new Set<number>();
    for (let i = 0; i < d.length; i += 4) {
      if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 8) black++;
      // Stop adding one PAST the cap — an exact count above it is
      // meaningless, but "capped at 258" must stay distinguishable from
      // "truly 1 color" (the placeholder) vs noisy real tiles.
      if (colors.size <= DARK_TILE_DISTINCT + 2) colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    }
    return { blackFrac: black / (d.length / 4), distinct: colors.size };
  } catch {
    return null;
  }
};

/**
 * The tiles the probe samples: the coarse set the BOOT VIEW renders (zoom
 * ~1.5 → z0/z1 + a z2) PLUS two z4 samples (4/6/4 = Europe/Africa, 4/3/6 =
 * the centre view over North America). Real JPEGs of different hemispheres
 * are never byte-identical; the all-black placeholder is (1665 identical
 * bytes at every coordinate on the user's 2026-12-02 day). Byte equality
 * alone is not enough (fix waves 2026-12-04 and 2026-12-07, every trap
 * measured live): publication is PROGRESSIVE PER ZOOM — 2026-12-04 measured
 * real z2 tiles with the centre-view z3/z4 tiles STILL placeholder
 * (opaque-but-black globe), and 2026-12-05 measured a day (12-04) publishing
 * z0–z2 while every z3+ tile 502'd — a z0–z2-only probe called it real and
 * the user's z3–z7 view was a 502 field the watchdog then oscillated on. So
 * the set reaches z4, any fetch throw is network, any non-200 is missing, any
 * byte disagreement across the set makes the day a candidate, and the
 * candidate is real only if NO sample decodes as placeholder-dark (≥ 90 %
 * black px AND ≤ 256 distinct colors — a real night tile has JPEG noise,
 * hundreds of colors+). Undecodable samples degrade to the byte rule.
 */
export const PROBE_TILES = ["0/0/0", "1/0/0", "2/0/1", "4/6/4", "4/3/6"] as const;

// Boot probes are budgeted and cached: the day-walk runs on the CRITICAL
// PATH before the map is created, and a slow upstream must not gate the boot
// (harness caught a 20 s canvas-less boot on 2026-12-05). Overrun reports
// "network" — inconclusive, never acts — and the runtime tile-error watchdog
// covers whatever the budget could not answer. Verdicts cached in
// sessionStorage (survives the page reloads that are the expensive case);
// "network" is never cached. No in-memory mirror: without session storage
// (Node) the cache is a no-op and behavior is pre-cache exactly.
export const SAT_PROBE_TTL_MS = 600_000;
export const BOOT_PROBE_BUDGET_MS = 6000;
const PROBE_CACHE_PREFIX = "radar.satProbe.";
const SAT_PROBE_STATES = new Set<SatDateProbe>(["real", "uniform", "missing"]);

export type SatProbeFn = (
  product: SatProduct,
  date: string,
  fetchImpl: typeof fetch,
  viewTile?: string,
) => Promise<SatDateProbe>;

// Web-Mercator tile spec for a viewport center (probe softening, wave 22):
// a (product, date) that is dark ONLY where nobody is looking should not
// veto the day for everyone. z5 keeps the sample at the detail level where
// partial publication is visible (coarse zooms publish first — wave 21).
export function viewTileSpec(lat: number, lon: number, z = 5): string {
  const n = 2 ** z;
  const x = Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180;
  const y = Math.min(n - 1, Math.max(0, Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n)));
  return `${z}/${x}/${y}`;
}

export function makeCachedSatProbe(
  session: StorageLike | undefined,
  now: () => number = Date.now,
  darkness: TileDarkness = browserTileDarkness,
): SatProbeFn {
  return async (product, date, fetchImpl, viewTile) => {
    // Per-product keys (wave 21): a Terra "missing" must never veto an Aqua
    // "real" for the same date. Viewport-softened verdicts (wave 22) cache
    // per viewport tile — the east coast's "real" must not certify a day
    // the Pacific vetoed, nor vice versa.
    const key = PROBE_CACHE_PREFIX + `${product}:${date}` + (viewTile ? `@${viewTile}` : "");
    if (session) {
      try {
        const hit = JSON.parse(session.getItem(key) ?? "null") as { state: SatDateProbe; at: number } | null;
        if (hit && SAT_PROBE_STATES.has(hit.state) && now() - hit.at <= SAT_PROBE_TTL_MS) return hit.state;
      } catch {
        /* corrupt entry: probe fresh */
      }
    }
    const state = await probeSatelliteDate(product, date, fetchImpl, darkness, viewTile);
    if (state === "real" && !viewTile && date < todayIso(new Date(now()))) {
      // Confirmed pair (2026-12-07, data savings): certify this (product,
      // date) to the server so tiles stop revalidating a day the strict
      // probe just proved fully published (GET /tiles/confirm — see
      // server/tilecache.ts). Fire-and-forget, errors swallowed: the probe
      // verdict is what the caller needs; the ping is only an optimization.
      // 2026-12-08 symmetry: today is never certified — it keeps receiving
      // slices all UTC day (the server refuses it too), and its verdict is
      // a snapshot the TTL, the watchdog and the Update button keep fresh.
      try {
        void fetchImpl(`/tiles/confirm/${product}/${date}`).catch(() => {});
      } catch {
        /* a synchronous throw from the fetch impl is equally invisible */
      }
    }
    if (session && SAT_PROBE_STATES.has(state)) {
      try {
        session.setItem(key, JSON.stringify({ state, at: now() }));
      } catch {
        /* storage full: cache-off is fine */
      }
    }
    return state;
  };
}

export const plainSatProbe: SatProbeFn = (product, date, fetchImpl, viewTile) =>
  probeSatelliteDate(product, date, fetchImpl, browserTileDarkness, viewTile);

// Explicit sessionStorage accessor for call sites that need the probe cache —
// never an implicit default (Node's global sessionStorage leaked verdicts
// across unit tests once; see the makeCachedSatProbe call-site rule).
export function browserSessionStorage(): StorageLike | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : (sessionStorage as unknown as StorageLike);
  } catch {
    return undefined;
  }
}

/**
 * Newest (product, date) whose probe-cache entry (radar.satProbe.<product>:
 * <date>, written by makeCachedSatProbe) still holds a `real` verdict inside
 * its TTL; same-day ties break by publication priority. The boot budget-
 * overrun fallback uses this to prefer a pair the probes already vouched for
 * over loadSatelliteDate's blind default (fix wave 2026-12-07: an overrun
 * rendered the unpublished "yesterday", which was a 502 field).
 * A render-time preference only — never a storage write; the runtime tile-
 * error watchdog stays the backstop. Corrupt/expired/legacy (un-namespaced)
 * entries are ignored; absent or throwing storage yields null.
 */
export function newestCachedRealDate(
  session: StorageLike | undefined,
  now = Date.now(),
  maxBack = 7,
): SatDay | null {
  if (!session) return null;
  try {
    const today = new Date(now);
    for (let back = 1; back <= maxBack; back++) {
      const d = shiftIsoDate(todayIso(today), -back, today);
      for (const product of SAT_PRODUCT_ORDER) {
        let hit: unknown;
        try {
          hit = JSON.parse(session.getItem(PROBE_CACHE_PREFIX + `${product}:${d}`) ?? "null");
        } catch {
          continue; // corrupt entry: not evidence
        }
        if (typeof hit !== "object" || hit === null) continue;
        const { state, at } = hit as { state?: unknown; at?: unknown };
        if (state !== "real" || typeof at !== "number") continue;
        if (now - at > SAT_PROBE_TTL_MS) continue;
        return { product, date: d };
      }
    }
  } catch {
    /* storage blocked: no preference */
  }
  return null;
}

// The browser boot/watchdog probe: sessionStorage-cached (page reloads are
// the expensive case). Explicitly injected at every call site — never an
// implicit default — so unit tests stay hermetic (Node's global
// sessionStorage would silently share verdicts across tests otherwise).
let bootProbeSingleton: SatProbeFn | null = null;
export function browserSatProbe(): SatProbeFn {
  if (!bootProbeSingleton) bootProbeSingleton = makeCachedSatProbe(browserSessionStorage());
  return bootProbeSingleton;
}

// Race a probe chain against a wall-clock budget. The losing chain is not
// aborted (fetches finish harmlessly); a late resolveSatelliteDate write that
// lands after the fallback is benign and helps the next boot.
function withinBudget<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  if (!(ms > 0) || !Number.isFinite(ms)) return work;
  return Promise.race([work, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
}

export async function probeSatelliteDate(
  product: SatProduct,
  date: string,
  fetchImpl: typeof fetch = fetch,
  darkness: TileDarkness = browserTileDarkness,
  viewTile?: string,
): Promise<SatDateProbe> {
  const get = async (tile: string): Promise<{ status: number; buf: ArrayBuffer | null } | null> => {
    try {
      const res = await fetchImpl(`/tiles/${product}/${date}/${tile}.jpg`);
      return { status: res.status, buf: res.ok ? await res.arrayBuffer() : null };
    } catch {
      return null; // fetch threw → network
    }
  };
  const tiles = await Promise.all(PROBE_TILES.map((t) => get(t)));
  if (tiles.some((t) => !t)) return "network";
  const got = tiles as { status: number; buf: ArrayBuffer | null }[];
  if (got.some((t) => t.status !== 200 || !t.buf)) return "missing";
  const bytes = got.map((t) => new Uint8Array(t.buf!));
  const same = (x: Uint8Array, y: Uint8Array): boolean => {
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  };
  if (bytes.every((b) => same(b, bytes[0]))) return "uniform";
  const isDark = async (buf: ArrayBuffer): Promise<boolean> => {
    const d = await darkness(buf);
    return d !== null && d.blackFrac >= DARK_TILE_BLACK_FRAC && d.distinct <= DARK_TILE_DISTINCT;
  };
  // Viewport softening (wave 22, 2026-12-09: NOAA20 12-09 was REAL over the
  // east coast but dark over the Pacific, and the strict rule vetoed it for
  // a east-coast user). A dark strict-tile sample vetoes only when the
  // viewport tile is dark/missing too; 502s on strict tiles above are still
  // "missing" and a missing viewport tile is a veto (never "real").
  //
  // The softening is capped (2026-12-24): the softened walk chose a young
  // day whose viewport was real while most of the world's probe samples sat
  // on placeholder-dark holes — the user at world zoom saw a field of
  // missing patches. A regional gap darkens AT MOST DARK_STRICT_MAX of the
  // five world samples (the 12-09 Pacific event darkened one); more is a
  // degraded day, and no viewport tile can vouch for the rest of the globe.
  let strictDark = 0;
  for (const t of got) {
    if (await isDark(t.buf!)) strictDark++;
  }
  if (strictDark === 0) return "real";
  if (!viewTile) return "uniform";
  if (strictDark > DARK_STRICT_MAX) return "uniform";
  const view = await get(viewTile);
  if (!view) return "network";
  if (view.status !== 200 || !view.buf) return "uniform"; // cannot see that region
  if (await isDark(view.buf)) return "uniform"; // dark WHERE THE USER IS
  return "real";
}

// The newest (product, date) with real tiles, at most `maxBack` days old,
// else null. The walk STARTS AT TODAY: Aqua/NOAA20 publish same-day (NRT) —
// mid-composite-today is caught by the uniform/missing verdicts and walks on.
export async function newestRealSatelliteDate(
  fetchImpl: typeof fetch = fetch,
  now = new Date(),
  maxBack = 7,
  darkness: TileDarkness = browserTileDarkness,
): Promise<SatDay | null> {
  for (let back = 0; back <= maxBack; back++) {
    const d = shiftIsoDate(todayIso(now), -back, now);
    for (const product of SAT_PRODUCT_ORDER) {
      if ((await probeSatelliteDate(product, d, fetchImpl, darkness)) === "real") return { product, date: d };
    }
  }
  return null;
}

// Seeds radar.satelliteDate/Product with the newest real (product, date) pair
// — whenever the stored date was not an explicit user pick: nothing stored,
// or a stored value the resolver itself seeded (marker match — re-resolves
// EVERY boot, so GIBS days that age into validity are picked up). An explicit
// pick (marker cleared by a settings commit) is honored verbatim forever, and
// a legacy stored date whose provenance was lost (marker absent/stale) is
// honored here too — the boot heal owns that trap. The seed marker governs
// the whole pair: it stores the date, and the pair is only complete with the
// product the seed chose. On network failure storage is left untouched, so an
// offline reload replays the cache. Returns the effective pair to render.
export async function resolveSatelliteDate(
  fetchImpl: typeof fetch = fetch,
  storage: StorageLike = localStorage,
  now = new Date(),
  deadlineMs = BOOT_PROBE_BUDGET_MS,
  probeOpt?: SatProbeFn,
  viewTile?: string,
): Promise<SatDay> {
  const prov = satelliteDateProvenance(storage);
  if (prov !== "none" && prov !== "seeded")
    return { product: loadSatelliteProduct(storage), date: loadSatelliteDate(storage, now) };
  const probe: SatProbeFn = probeOpt ?? plainSatProbe;
  const walk = (async (): Promise<SatDay | null> => {
    for (let back = 0; back <= 7; back++) {
      const d = shiftIsoDate(todayIso(now), -back, now);
      for (const product of SAT_PRODUCT_ORDER) {
        if ((await probe(product, d, fetchImpl, viewTile)) === "real") return { product, date: d };
      }
    }
    return null;
  })();
  const real = await withinBudget(deadlineMs, walk, null);
  // All-missing, offline, or budget overrun: replay the stored pair.
  if (!real) return { product: loadSatelliteProduct(storage), date: loadSatelliteDate(storage, now) };
  saveSatelliteDate(real.date, storage);
  saveSatelliteProduct(real.product, storage);
  saveSatelliteDateSeed(real.date, storage);
  return real;
}

/**
 * Stale-page heal (fix wave 2026-12-04, matrix revised 2026-12-05): probe the
 * EFFECTIVE date at boot and act on state × provenance. A MISSING date
 * (404/502 everywhere) renders nothing, so it re-resolves to the newest real
 * day REGARDLESS of provenance — an explicit wish that cannot render is not
 * honored verbatim, it is remembered (radar.satelliteDateWanted) and the
 * "switched" hint names both days. A UNIFORM date does render (the all-black
 * composite), so an explicit pick stays — but the "placeholder" hint carries
 * the newest real day for a one-click way out. When nothing in the window is
 * real, the date stays under the "no-data" hint; a silently 404-ing globe is
 * never an option. Inconclusive probes (network) never act.
 */
export type SatelliteDateHeal = {
  /** The product to render (possibly swapped by a product-aware heal). */
  product: SatProduct;
  /** The date to render (possibly re-seeded). */
  date: string;
  /** What the probe said about the EFFECTIVE (product, date) before a heal. */
  state: SatDateProbe;
  healed: boolean;
  /** The settings date row's verdict (see SatelliteDateHint). */
  hint: SatelliteDateHint;
};

/**
 * The boot telemetry's provenance word (fix wave 2026-12-05: a three-day
 * stale-page saga debugged blind — the page never said which date it picked
 * or why). `stored` is the radar.satelliteDate provenance read BEFORE the
 * resolver ran (null = non-gibs context). A heal that swapped the day wins
 * the word; an honored explicit pick is "explicit"; nothing stored before
 * the resolver seeded is "fresh"; a stored app-chosen day — a prior boot's
 * seed or a legacy unknown — is "seeded" (app-managed, never a user wish).
 */
export function satelliteBootProvenance(
  healed: boolean,
  stored: SatDateProvenance | null,
): "healed" | "explicit" | "seeded" | "fresh" {
  if (healed) return "healed";
  if (stored === "explicit") return "explicit";
  if (stored === "none" || stored === null) return "fresh";
  return "seeded";
}

export async function healStaleSatelliteDate(
  fetchImpl: typeof fetch = fetch,
  storage: StorageLike = localStorage,
  now = new Date(),
  darkness: TileDarkness = browserTileDarkness,
  deadlineMs = BOOT_PROBE_BUDGET_MS,
  probe?: SatProbeFn,
  session?: StorageLike,
  viewTile?: string,
): Promise<SatelliteDateHeal> {
  const date = loadSatelliteDate(storage, now);
  const storedProduct = loadSatelliteProduct(storage);
  // Budget-overrun fallback chain (fix wave 2026-12-07): a cached REAL
  // verdict beats the stored/blind default — on 2026-12-05 an overrun fell
  // back to loadSatelliteDate's yesterday default, which was unpublished,
  // and the page rendered a 502 field until the watchdog caught it. Render-
  // time preference only (no storage write); a stored explicit pick still
  // beats the default, and the watchdog stays the backstop.
  const fallback = newestCachedRealDate(session, now.getTime()) ?? { product: storedProduct, date };
  return withinBudget(deadlineMs, healStaleSatelliteInner(fetchImpl, storage, now, darkness, probe, viewTile), {
    product: fallback.product,
    date: fallback.date,
    state: "network", // budget overrun is inconclusive: act on nothing
    healed: false,
    hint: { kind: "none" },
  });
}

async function healStaleSatelliteInner(
  fetchImpl: typeof fetch,
  storage: StorageLike,
  now: Date,
  darkness: TileDarkness,
  probeOpt?: SatProbeFn,
  viewTile?: string,
): Promise<SatelliteDateHeal> {
  const probe: SatProbeFn =
    probeOpt ?? ((p, d, f, vt) => probeSatelliteDate(p, d, f, darkness, vt ?? viewTile));
  const walkReal = async (): Promise<SatDay | null> => {
    for (let back = 0; back <= 7; back++) {
      const d = shiftIsoDate(todayIso(now), -back, now);
      for (const product of SAT_PRODUCT_ORDER) {
        if ((await probe(product, d, fetchImpl, viewTile)) === "real") return { product, date: d };
      }
    }
    return null;
  };
  const date = loadSatelliteDate(storage, now);
  const product = loadSatelliteProduct(storage);
  const state = await probe(product, date, fetchImpl, viewTile);
  if (state === "real" || state === "network") return { product, date, state, healed: false, hint: { kind: "none" } };
  const explicit = satelliteDateProvenance(storage) === "explicit";
  // Uniform imagery renders (a black globe), so an explicit pick stands —
  // UNLESS the very same day is real under a different product (wave 22,
  // 2026-12-09: an explicit Aqua day dark over the east coast while NOAA20
  // served it fine is a PRODUCT gap, not a day gap; the date wish survives
  // untouched, only the route changes). No real product for the day → the
  // actionable hint offers the newest real pair, as before.
  if (explicit && state === "uniform") {
    for (const p of SAT_PRODUCT_ORDER) {
      if (p === product) continue;
      if ((await probe(p, date, fetchImpl, viewTile)) === "real") {
        saveSatelliteProduct(p, storage);
        return { product: p, date, state, healed: true, hint: { kind: "none" } };
      }
    }
    const real = await walkReal();
    const hint: SatelliteDateHint = real ? { kind: "placeholder", useDate: real.date } : { kind: "no-data" };
    return { product, date, state, healed: false, hint };
  }
  const real = await walkReal();
  if (!real) return { product, date, state, healed: false, hint: { kind: "no-data" } };
  saveSatelliteDate(real.date, storage);
  saveSatelliteProduct(real.product, storage);
  saveSatelliteDateSeed(real.date, storage);
  // A same-date product swap IS a heal: the source must be rebuilt on the new
  // route (the Terra ingest-gap state — same day, different product works).
  const healed = real.date !== date || real.product !== product;
  if (explicit) {
    // The wish survives the heal; the row says whose day was swapped.
    saveSatelliteDateWanted(date, storage);
    return { product: real.product, date: real.date, state, healed, hint: { kind: "switched", wanted: date } };
  }
  // Never the user's day (seeded/unknown/absent) — swapped silently, as ever.
  return { product: real.product, date: real.date, state, healed, hint: { kind: "none" } };
}

// --- Satellite basemaps (wave 14 §B/§C) -----------------------------------
//
// Tiles come from the server's source-namespaced local cache routes
// `GET /tiles/{source}[/{date}]/{z}/{x}/{y}.jpg` (server/tilecache.ts), so
// the browser never talks to NASA GIBS or EOX directly (spec R10, offline-
// first). Attribution strings ride on the source, where maplibre's
// AttributionControl renders the active source's credit automatically.

export const SAT_SOURCE_ID = "satellite";
export const SAT_LAYER_ID = "satellite";

export const GIBS_ATTRIBUTION = "NASA GIBS Terra/Aqua/VIIRS True Color (LANCE)";
export const CLOUDLESS_ATTRIBUTION =
  "Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)";
// Deep-zoom satellite choices (wave 22): required attribution strings,
// verbatim from the providers' terms (Esri demands credit; USGS is public
// domain and names itself here).
export const ESRI_ATTRIBUTION = "Imagery © Esri, Maxar, Earthstar Geographics";
export const USGS_ATTRIBUTION = "USGS The National Map";
// Honest union: a patchwork tile comes from whichever feed won that tile.
export const PATCH_ATTRIBUTION =
  "Patchwork — © Esri, Maxar, Earthstar · NASA GIBS · USGS · EOX (CC BY-NC-SA)";

export type { SatelliteChoice };

export function tilesUrlFor(product: SatProduct, date: string): string {
  return `/tiles/${product}/${date}/{z}/{x}/{y}.jpg`;
}

export function gibsTilesUrl(date: string): string {
  return tilesUrlFor("gibs", date);
}

export function cloudlessTilesUrl(): string {
  return "/tiles/cloudless/{z}/{x}/{y}.jpg";
}

export function esriTilesUrl(): string {
  return "/tiles/esri/{z}/{x}/{y}.jpg";
}

export function usgsTilesUrl(): string {
  return "/tiles/usgs/{z}/{x}/{y}.jpg";
}

export function satelliteSource(
  choice: SatelliteChoice,
  date: string,
  product: SatProduct = "gibs",
  lodCap = 0,
): maplibregl.RasterSourceSpecification {
  if (choice === "gibs") {
    // GoogleMapsCompatible_Level9: EPSG:3857, 256 px, z ≤ 9 (over-scale, no 404s).
    return {
      type: "raster",
      tiles: [tilesUrlFor(product, date)],
      tileSize: 256,
      maxzoom: capSourceZoom(9, lodCap),
      attribution: GIBS_ATTRIBUTION,
    };
  }
  // Undated family: the client template is always the LOCAL
  // /tiles/:source/{z}/{x}/{y} route — any y/x swap lives server-side in the
  // source url() builder (maplibre substitutes {x} then {y} positionally).
  // The patchwork modes (wave 24) are undated client-side by design: which
  // (feed, date) answers a tile is decided per tile by the server router.
  // capSourceZoom(·, 0) is the byte-identity: each branch keeps its natural.
  const undated =
    choice === "cloudless"
      ? { tiles: [cloudlessTilesUrl()], maxzoom: capSourceZoom(14, lodCap), attribution: CLOUDLESS_ATTRIBUTION } // Sentinel-2 cloudless 2025 annual mosaic
      : choice === "esri"
        ? { tiles: [esriTilesUrl()], maxzoom: capSourceZoom(19, lodCap), attribution: ESRI_ATTRIBUTION } // Esri World Imagery, street level
        : choice === "usgs"
          ? { tiles: [usgsTilesUrl()], maxzoom: capSourceZoom(19, lodCap), attribution: USGS_ATTRIBUTION } // USGS National Map, US-only
          : choice === "patch-latest"
            ? { tiles: [`/tiles/patch-latest/{z}/{x}/{y}.jpg`], maxzoom: capSourceZoom(9, lodCap), attribution: PATCH_ATTRIBUTION } // freshest verified GIBS day per tile
            : { tiles: [`/tiles/patch-best/{z}/{x}/{y}.jpg`], maxzoom: capSourceZoom(19, lodCap), attribution: PATCH_ATTRIBUTION }; // highest-res feed per tile
  return { type: "raster", tileSize: 256, ...undated };
}

// No raster cross-fade in satellite styles (fix wave 2026-12-07): maplibre
// 5.24.1's fade set keeps tiles across their reload, and a fade member whose
// load failed (502 — the satellite failure mode) is still drawn by the
// cross-fade pass and throws `tile.texture.bind` on undefined (Firefox
// draw_raster "texture is undefined" every frame, Chrome "reading 'bind' at
// Object.raster"). Fade registration is gated on `_rasterFadeDuration > 0`,
// so 0 keeps tiles out of the fade path entirely. Visual cost: tile swaps
// snap instead of a 300 ms cross-fade.
const NO_FADE_PAINT = { "raster-fade-duration": 0 } as const;

const satelliteLayer = (): maplibregl.LayerSpecification => ({
  id: SAT_LAYER_ID,
  type: "raster",
  source: SAT_SOURCE_ID,
  paint: { ...NO_FADE_PAINT },
});

// Transparent CARTO label overlay (fix wave 22): alpha-blending a satellite
// raster over a dark carto base DARKENED the imagery, and 5.24.1 has no layer
// blend modes (they land in v6.18 as raster-layer-blend). So the blend draws
// the imagery at FULL opacity and stacks the server-proxied
// `dark_only_labels` tiles (white text on transparency, same key, same route
// family) ABOVE it at (100 − blend) % — a label overlay cannot darken.
export const CARTO_LABELS_ID = "carto-labels";
export const CARTO_LABELS_ATTRIBUTION = "© OpenStreetMap contributors © CARTO";

// Transparent Esri roads reference overlay (user report 2026-12-22): blend
// restored place NAMES (carto-labels) but not roads/boundaries, which had
// lived in the dark base the blend no longer shows. Server-proxied under the
// same route family; unlike the labels it needs no key, so it rides any
// blend < 100. Drawn BELOW the labels — road names there would compete with
// the label layer's, but the line network is what was missing.
export const ESRI_ROADS_ID = "esri-roads";
export const ESRI_ROADS_ATTRIBUTION = "Roads © Esri";

function labelsSource(lodCap = 0): maplibregl.RasterSourceSpecification {
  return {
    type: "raster",
    tiles: [`/tiles/${CARTO_LABELS_ID}/{z}/{x}/{y}.png`],
    tileSize: 256, // @2x upstream images, same retina spelling as carto
    // Wave 27-A: the label overlay rides the same cap as the imagery under
    // it (fine text over coarse tiles is the artifact the cap avoids). Cap 0
    // carries no maxzoom key — today's shape.
    ...(lodCap > 0 ? { maxzoom: capSourceZoom(undefined, lodCap) } : {}),
    attribution: CARTO_LABELS_ATTRIBUTION,
  };
}

function labelsLayer(opacity: number): maplibregl.LayerSpecification {
  return {
    id: CARTO_LABELS_ID,
    type: "raster",
    source: CARTO_LABELS_ID,
    paint: { ...NO_FADE_PAINT, "raster-opacity": opacity },
  };
}

function roadsSource(lodCap = 0): maplibregl.RasterSourceSpecification {
  return {
    type: "raster",
    tiles: [`/tiles/${ESRI_ROADS_ID}/{z}/{x}/{y}.png`],
    tileSize: 256,
    // Same cap discipline as the labels (fine lines over coarse imagery is
    // the artifact the cap avoids); cap 0 carries no maxzoom key.
    ...(lodCap > 0 ? { maxzoom: capSourceZoom(undefined, lodCap) } : {}),
    attribution: ESRI_ROADS_ATTRIBUTION,
  };
}

function roadsLayer(opacity: number): maplibregl.LayerSpecification {
  return {
    id: ESRI_ROADS_ID,
    type: "raster",
    source: ESRI_ROADS_ID,
    paint: { ...NO_FADE_PAINT, "raster-opacity": opacity },
  };
}

export function gibsStyle(date: string, product: SatProduct = "gibs"): maplibregl.StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: { [SAT_SOURCE_ID]: satelliteSource("gibs", date, product) },
    layers: [satelliteLayer()],
  };
}

export function cloudlessStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: { [SAT_SOURCE_ID]: satelliteSource("cloudless", "") },
    layers: [satelliteLayer()],
  };
}

export interface SatelliteStackOpts {
  date: string;
  blend: number; // 100 = pure satellite; < 100 overlays labels at (100 − blend) %
  cartoAvailable?: boolean; // false → no label overlay (spec §F4)
  /** GIBS true-color product; ignored by the undated sources. Defaults to "gibs". */
  product?: SatProduct;
  /** Render-detail cap in stages (wave 27-A); undefined ≡ 0 = full detail. */
  lodCap?: number;
}

/**
 * Full inline style for a satellite view. The satellite raster always draws at
 * FULL opacity (it can never be darkened by the base again); blend < 100
 * stacks the transparent CARTO label tiles over it at (100 − blend) % so
 * roads/place names mix in without graying the imagery. blend 100 is pure
 * satellite, and without a working carto key there are no labels to overlay —
 * the roads reference (keyless) still rides blend < 100 under them.
 */
export function satelliteStyle(choice: SatelliteChoice, opts: SatelliteStackOpts): maplibregl.StyleSpecification {
  const overlay = opts.blend < 100 && opts.cartoAvailable !== false;
  const roads = opts.blend < 100;
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: {
      [SAT_SOURCE_ID]: satelliteSource(choice, opts.date, opts.product, opts.lodCap),
      ...(roads ? { [ESRI_ROADS_ID]: roadsSource(opts.lodCap) } : {}),
      ...(overlay ? { [CARTO_LABELS_ID]: labelsSource(opts.lodCap) } : {}),
    },
    layers: [
      satelliteLayer(),
      ...(roads ? [roadsLayer((100 - opts.blend) / 100)] : []),
      ...(overlay ? [labelsLayer((100 - opts.blend) / 100)] : []),
    ],
  };
}

// Minimal structural view of the map the swap helpers need (test stubs
// satisfy it; maplibregl.Map is structurally assignable).
export interface BasemapOps {
  getSource(id: string): unknown;
  getLayer(id: string): unknown;
  addSource(id: string, source: unknown): void;
  removeSource(id: string): void;
  addLayer(layer: unknown, beforeId?: string): void;
  removeLayer(id: string): void;
  setPaintProperty(layerId: string, name: string, value: unknown): void;
}

// Overlay chain bottom. Every overlay (flight-trail/hotzone/ais-tiles/regions)
// is inserted before craft-icons, and setupStyleLayers inserts the trail
// layers first, then hot zones, AIS tiles and regions — so from bottom to top
// the chain leads with the first id below that exists. Re-inserted basemap
// layers must anchor directly under the LOWEST overlay present: anchoring at
// craft-icons would land the raster ABOVE the overlays (maplibre inserts
// directly below the beforeId anchor), burying them after any in-session
// basemap or satellite-date change.
const BASE_ANCHOR_LAYER_ID = "craft-icons";
const OVERLAY_ANCHOR_IDS = ["flight-trail", "hotzone-fill", "ais-tile-outline", "region-fill"];

// (Repo rule: NO full map.setStyle — swap the raster sources/layers instead,
// and maplibre re-refs the local tile URLs on the source swap.)
function basemapAnchor(map: BasemapOps): string | undefined {
  for (const id of OVERLAY_ANCHOR_IDS) if (map.getLayer(id)) return id;
  // Early swap (no overlays yet): craft-icons, else plain append.
  return map.getLayer(BASE_ANCHOR_LAYER_ID) ? BASE_ANCHOR_LAYER_ID : undefined;
}

/**
 * Effective satellite blend for the apply path (spec §F4): without carto
 * there are no label tiles to overlay, so a stored blend < 100 must never
 * pretend otherwise — the settings row locks its slider at 100 in that state
 * and main.ts clamps identically at every applyBasemap call site.
 */
export function effectiveSatelliteBlend(blend: number, cartoAvailable: boolean): number {
  return cartoAvailable ? blend : 100;
}

/**
 * openfreemap is a browser-side vector style, not a raster layer applyBasemap
 * can add or strip — and nothing removes it once the style booted with it.
 * Fix wave 2026-12-01 ruling: if EITHER side of a basemap change is
 * openfreemap, persist + location.reload(), so switching away no longer
 * lingers its vector base and attribution under the new basemap.
 */
export function needsBasemapReload(from: BasemapChoice, to: BasemapChoice): boolean {
  return from === "openfreemap" || to === "openfreemap";
}

export function applyBasemap(
  map: BasemapOps,
  choice: Exclude<BasemapChoice, "openfreemap">,
  opts: SatelliteStackOpts,
): void {
  const ids = [SAT_LAYER_ID, CARTO_LABELS_ID, ESRI_ROADS_ID, CARTO_SOURCE_ID];
  for (const id of ids) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of ids) if (map.getSource(id)) map.removeSource(id);
  // Same bottom anchor for every layer the swap adds: the satellite draws at
  // full opacity and the label overlay stacks on top of it (both below the
  // overlays), so the imagery is never darkened by a base.
  const before = basemapAnchor(map);
  const stack =
    choice === "carto"
      ? (cartoStyle(opts.lodCap) as { sources?: Record<string, unknown>; layers?: Record<string, unknown>[] })
      : (satelliteStyle(choice, opts) as unknown as {
          sources?: Record<string, unknown>;
          layers?: Record<string, unknown>[];
        });
  for (const [id, source] of Object.entries(stack.sources ?? {})) map.addSource(id, source);
  for (const layer of stack.layers ?? []) map.addLayer(layer, before);
}

/**
 * Live blend change on a satellite view: the satellite layer always keeps
 * full opacity, and the transparent overlays (Esri roads under CARTO labels)
 * ride at (100 − blend) % — adding/removing them when the 100 % mark is
 * crossed. Labels also require a working carto key; roads are keyless.
 * Inert on non-satellite views (no satellite layer).
 */
export function setSatelliteBlend(map: BasemapOps, blend: number, cartoAvailable = true, lodCap = 0): void {
  if (!map.getLayer(SAT_LAYER_ID)) return;
  const opacity = (100 - blend) / 100;
  // Roads first so an add lands them under the labels (each add anchors at
  // the overlay-chain bottom, directly above the satellite).
  const overlays: [string, boolean, () => maplibregl.RasterSourceSpecification, (o: number) => maplibregl.LayerSpecification][] = [
    [ESRI_ROADS_ID, blend < 100, () => roadsSource(lodCap), roadsLayer],
    [CARTO_LABELS_ID, blend < 100 && cartoAvailable, () => labelsSource(lodCap), labelsLayer],
  ];
  for (const [id, want, src, layer] of overlays) {
    const has = map.getSource(id) != null;
    if (want && has) map.setPaintProperty(id, "raster-opacity", opacity);
    else if (want) {
      // Anchor at the bottom of the overlay chain: the re-added overlay lands
      // above the satellite layer and below every map overlay.
      map.addSource(id, src());
      map.addLayer(layer(opacity), basemapAnchor(map));
    } else if (has) {
      map.removeLayer(id);
      map.removeSource(id);
    }
  }
}
