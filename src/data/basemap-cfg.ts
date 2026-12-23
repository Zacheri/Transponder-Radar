import type { StorageLike } from "./icon-colors.js";

// Last DEFINITIVE basemap choice, persisted under radar.basemap. Since wave
// 14 the key holds four values: "carto" | "openfreemap" are the probe-matrix
// outcomes, "gibs" | "cloudless" are explicit satellite user choices (spec
// §C) — never a probe outcome, never rewritten by the matrix; wave 22 adds
// the deep-zoom satellite choices "esri" | "usgs" to that family. The carto
// values are read only when a probe is inconclusive (the server could not
// reach upstream): an offline reload then replays the working choice — carto
// hits the server's tile cache, openfreemap the browser's style cache.
// Absent/corrupt/throwing storage yield null = no stored preference; the
// caller defaults to carto.

const KEY = "radar.basemap";
const DATE_KEY = "radar.satelliteDate";
const BLEND_KEY = "radar.satelliteBlend";

export type BasemapChoice =
  | "carto"
  | "openfreemap"
  | "gibs"
  | "cloudless"
  | "esri"
  | "usgs"
  | "patch-latest"
  | "patch-best";

const CHOICES: readonly string[] = [
  "carto",
  "openfreemap",
  "gibs",
  "cloudless",
  "esri",
  "usgs",
  "patch-latest",
  "patch-best",
];

// Satellite family: explicit user picks rendered by satelliteStyle (full
// opacity imagery + label overlay) and short-circuiting the carto probe.
// The date row is GIBS-only — cloudless/esri/usgs are undated sources, and
// the patchwork modes (wave 24) resolve date/product/feed server-side per
// tile, so their pickers stay disabled too.
export type SatelliteChoice = Extract<
  BasemapChoice,
  "gibs" | "cloudless" | "esri" | "usgs" | "patch-latest" | "patch-best"
>;
export const SATELLITE_CHOICES: readonly SatelliteChoice[] = [
  "gibs",
  "cloudless",
  "esri",
  "usgs",
  "patch-latest",
  "patch-best",
];

export function isSatelliteChoice(v: BasemapChoice | null): v is SatelliteChoice {
  return v !== null && (SATELLITE_CHOICES as readonly string[]).includes(v);
}

// The patchwork sub-family: views where the server resolves date/product/
// feed per tile. Owned here (task 8 fix round) so the surfaces that gate on
// it — syncPatchStale in settings/quicksettings — never re-spell the pair.
export type PatchChoice = Extract<BasemapChoice, "patch-latest" | "patch-best">;

export function isPatchChoice(v: BasemapChoice | null): v is PatchChoice {
  return v === "patch-latest" || v === "patch-best";
}

export function isBasemapChoice(v: unknown): v is BasemapChoice {
  return typeof v === "string" && CHOICES.includes(v);
}

export function loadBasemap(storage: StorageLike): BasemapChoice | null {
  let raw: string | null;
  try {
    raw = storage.getItem(KEY);
  } catch {
    return null;
  }
  return isBasemapChoice(raw) ? raw : null;
}

export function saveBasemap(choice: BasemapChoice, storage: StorageLike): void {
  try {
    storage.setItem(KEY, choice);
  } catch {
    // storage unavailable
  }
}

// Satellite date (radar.satelliteDate, spec §C): an ISO YYYY-MM-DD SETTING —
// deliberately not the craft timeline (spec §D), scrubbing traffic must never
// re-fetch a year of tiles. Invalid/absent storage yields today; the arrows
// shift whole days so month/year/leap wraps come out right without Date
// arithmetic leaking DST. "Today" is the UTC calendar day (fix wave
// 2026-12-01): GIBS addresses tiles by UTC date, so a local-day name east of
// UTC would be a day its ingest has not started — every tile 502.
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

const pad = (n: number): string => String(n).padStart(2, "0");

export function isValidIsoDate(s: string): boolean {
  if (!ISO_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function todayIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// Wave 15 ruling: the GIBS "today" composite fills in THROUGH the UTC day —
// live-probed 2026-12-03, 14:40 UTC, every tile of today 404s while every
// tile of yesterday is 200. Defaulting to today meant a satellite user
// booted into holes ("sections not filling in at some or all zooms").
// Yesterday is the newest COMPLETE day; the picker still reaches today.
export function defaultSatelliteDate(now?: Date): string {
  return shiftIsoDate(todayIso(now), -1, now);
}

export function normalizeSatelliteDate(raw: string | null | undefined, now?: Date): string {
  return typeof raw === "string" && isValidIsoDate(raw) ? raw : defaultSatelliteDate(now);
}

export function shiftIsoDate(iso: string, days: number, now?: Date): string {
  if (!isValidIsoDate(iso)) return defaultSatelliteDate(now);
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000);
  const out = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
  // Arrows clamp at max = today (UTC): no future date ever reaches GIBS.
  const max = todayIso(now);
  return out > max ? max : out;
}

export function loadSatelliteDate(storage: StorageLike, now?: Date): string {
  let raw: string | null;
  try {
    raw = storage.getItem(DATE_KEY);
  } catch {
    return defaultSatelliteDate(now);
  }
  return normalizeSatelliteDate(raw, now);
}

export function saveSatelliteDate(iso: string, storage: StorageLike): void {
  if (!isValidIsoDate(iso)) return;
  try {
    storage.setItem(DATE_KEY, iso);
  } catch {
    // storage unavailable
  }
}

// Which GIBS true-color product the stored date belongs to (multi-product
// resolver, 2026-12-07). Absent/corrupt yields "gibs": any date stored before
// this wave was by definition a Terra date. One seed marker governs the
// (product, date) pair.
export type SatelliteProductKey = "gibs" | "gibs-aqua" | "gibs-noaa20";
const PRODUCT_KEY = "radar.satelliteProduct";
const PRODUCT_VALUES = new Set<string>(["gibs", "gibs-aqua", "gibs-noaa20"]);

export function loadSatelliteProduct(storage: StorageLike): SatelliteProductKey {
  try {
    const raw = storage.getItem(PRODUCT_KEY);
    if (raw && PRODUCT_VALUES.has(raw)) return raw as SatelliteProductKey;
  } catch {
    // storage unavailable
  }
  return "gibs";
}

export function saveSatelliteProduct(product: SatelliteProductKey, storage: StorageLike): void {
  if (!PRODUCT_VALUES.has(product)) return;
  try {
    storage.setItem(PRODUCT_KEY, product);
  } catch {
    // storage unavailable
  }
}

// Seeded-date provenance (fix wave 2026-12-04): radar.satelliteDateSeeded
// records the date the BOOT RESOLVER last seeded — or "" once an explicit
// user commit cleared it (clear = sentinel write, so "cleared" stays
// distinguishable from "never existed"). Without it, an old build's default
// or its own earlier seed masquerades as an explicit pick forever (the
// resolver's old hasStoredSatelliteDate gate could never tell them apart).
const SEED_KEY = "radar.satelliteDateSeeded";

export type SatDateProvenance = "none" | "seeded" | "explicit" | "unknown";

export function satelliteDateProvenance(storage: StorageLike): SatDateProvenance {
  try {
    const raw = storage.getItem(DATE_KEY);
    if (!isValidIsoDate(raw ?? "")) return "none";
    const marker = storage.getItem(SEED_KEY);
    if (marker === "") return "explicit";
    if (marker === null) return "unknown"; // legacy stored date, provenance lost
    if (isValidIsoDate(marker) && marker === raw) return "seeded";
    return "unknown"; // stale or corrupt marker: never evidence of intent
  } catch {
    return "unknown";
  }
}

export function saveSatelliteDateSeed(iso: string, storage: StorageLike): void {
  if (!isValidIsoDate(iso)) return;
  try {
    storage.setItem(SEED_KEY, iso);
  } catch {
    // storage unavailable
  }
}

// The explicit-commit marker: the date below is the user's, honored verbatim
// forever after (resolver and heal both stand down).
export function markSatelliteDateExplicit(storage: StorageLike): void {
  try {
    storage.setItem(SEED_KEY, "");
  } catch {
    // storage unavailable
  }
}

// Remembered wish (fix wave 2026-12-05): when the boot heal swaps an EXPLICIT
// date that has no imagery at all (404/502 everywhere — not renderable), the
// picked day is recorded here so the settings date row can name it
// ("2026-12-04 has no imagery — showing 2026-12-02"). An explicit commit at
// the settings seam clears it.
const WANTED_KEY = "radar.satelliteDateWanted";

export function loadSatelliteDateWanted(storage: StorageLike): string | null {
  try {
    const raw = storage.getItem(WANTED_KEY);
    return raw !== null && isValidIsoDate(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function saveSatelliteDateWanted(iso: string, storage: StorageLike): void {
  if (!isValidIsoDate(iso)) return;
  try {
    storage.setItem(WANTED_KEY, iso);
  } catch {
    // storage unavailable
  }
}

export function clearSatelliteDateWanted(storage: StorageLike): void {
  try {
    storage.removeItem(WANTED_KEY);
  } catch {
    // storage unavailable
  }
}

// Boot verdict on the effective satellite date, rendered by the settings date
// row (fix wave 2026-12-05 refines the wave-12-04 boolean):
// - "switched": an explicit day had no imagery at all; the heal swapped in
//   the newest real one and the label names both days.
// - "placeholder": the shown day renders only the uniform all-black
//   composite; useDate is the newest real day, offered at one click.
// - "no-data": nothing in the probe window is usable; the date stays.
export type SatelliteDateHint =
  | { kind: "none" }
  | { kind: "switched"; wanted: string }
  | { kind: "placeholder"; useDate: string }
  | { kind: "no-data" };

// Satellite blend (radar.satelliteBlend, spec §C): integer percent of
// satellite over the carto base; default 100 = pure satellite. Non-numeric
// or absent storage yields the default; finite out-of-range values self-heal
// (round + clamp).
export const BLEND_DEFAULT = 100;

export function clampSatelliteBlend(v: number): number {
  return Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : BLEND_DEFAULT;
}

export function loadSatelliteBlend(storage: StorageLike): number {
  let raw: string | null;
  try {
    raw = storage.getItem(BLEND_KEY);
  } catch {
    return BLEND_DEFAULT;
  }
  if (raw === null || raw.trim() === "") return BLEND_DEFAULT;
  return clampSatelliteBlend(Number(raw));
}

export function saveSatelliteBlend(blend: number, storage: StorageLike): void {
  try {
    storage.setItem(BLEND_KEY, String(clampSatelliteBlend(blend)));
  } catch {
    // storage unavailable
  }
}
