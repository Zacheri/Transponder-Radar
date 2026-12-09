import "dotenv/config";
import { RAM_CACHE_GB_DEFAULT } from "../shared/limits.js";
import { TILE_CACHE_MAX_BYTES_DEFAULT } from "./tilecache.js";

function int(name: string, def: number): number {
  const v = process.env[name];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : def;
}

export const config = {
  PORT: int("PORT", 2001),
  OPENSKY_POLL_MS: int("OPENSKY_POLL_MS", 90000),
  OPENSKY_CLIENT_ID: process.env.OPENSKY_CLIENT_ID ?? "",
  OPENSKY_CLIENT_SECRET: process.env.OPENSKY_CLIENT_SECRET ?? "",
  BATCH_MS: int("BATCH_MS", 1000),
  STALE_MS: int("STALE_MS", 120000),
  REMOVE_MS: int("REMOVE_MS", 600000),
  HISTORY_SNAPSHOT_MS: int("HISTORY_SNAPSHOT_MS", 60000),
  HISTORY_MAX_BYTES: int("HISTORY_MAX_BYTES", 10_737_418_240),
  HISTORY_RAM_CACHE_GB: int("HISTORY_RAM_CACHE_GB", RAM_CACHE_GB_DEFAULT),
  // Carto basemap key, now server-side (wave 13 tile cache): every tile and
  // the probe flow through GET /tiles/*, so VITE_CARTO_API_KEY is retired and
  // still honored for installs that predate the move. `||`, not `??`: a bare
  // `CARTO_API_KEY=` line gives dotenv "" and must fall through too.
  CARTO_API_KEY: process.env.CARTO_API_KEY || process.env.VITE_CARTO_API_KEY || "",
  TILE_CACHE_MAX_BYTES: int("TILE_CACHE_MAX_BYTES", TILE_CACHE_MAX_BYTES_DEFAULT),
  RAW_JOURNAL_MAX_BYTES: int("RAW_JOURNAL_MAX_BYTES", 2_147_483_648),
  FAA_REFRESH_MS: int("FAA_REFRESH_MS", 14400000),
  AISSTREAM_API_KEY: process.env.AISSTREAM_API_KEY ?? "",
  AISCAST_API_KEY: process.env.AISCAST_API_KEY ?? "",
  ADSBLOL_API_KEY: process.env.ADSBLOL_API_KEY ?? "",
  ADSBFI_ENABLED: (process.env.ADSBFI_ENABLED ?? "1") !== "0",
  ADSBFILL_POLL_MS: int("ADSBFILL_POLL_MS", 10000),
};
