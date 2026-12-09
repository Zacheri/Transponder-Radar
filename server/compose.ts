import type { Craft } from "../shared/craft.js";
import type { CraftWriter } from "./store.js";

// Composition of redundant ADS-B/AIS sources (spec 2026-12-08 §2): every
// feed writes through its own tagged view; the composite that the store and
// the hub see is, per craft id, the sighting with the greatest receive time
// (newest wins; ties break by source priority). Redundant sources therefore
// act as live redundancy: while a source streams, its freshest sighting
// rides the map; when it stops, the composite falls back or the existing
// store sweep removes the craft exactly as before. Single-source behavior is
// byte-identical to pre-composer (each write is simply a win).

export type FeedId = "opensky" | "aisstream" | "aiscast" | "adsblol" | "adsbfi";

// Tie order on equal receive stamps (and equal-stamp fallback preference):
// the master first, each fill after.
const PRIORITY: FeedId[] = ["opensky", "adsblol", "adsbfi", "aisstream", "aiscast"];

// A source sighting older than this no longer holds a craft alive against
// OpenSky's pruneAir (matches the 3-min AIS-stale ruling; feeds' own cadence
// is far shorter, so this is a generous bound).
const SOURCE_STALE_MS = 3 * 60_000;
// Sightings older than 3x stale are reaped outright (pure memory management:
// removal from the MAP, not from the store — the store sweep owns that).
const REAP_MS = 3 * SOURCE_STALE_MS;

export interface ComposerOpts {
  store: CraftWriter;
  staleMs?: number;
}

export interface Composer {
  /** A feed-shaped writer that composites under the given source id. */
  feed(source: FeedId): CraftWriter;
  /** Periodic pass: re-evaluate sources that went quiet (fallback/retire).
   * Call on the same interval as the store sweep. */
  sweep(now: number): void;
  /** Composite provenance census for status. */
  stats(): { ids: number; bySource: Record<string, number> };
}

export function createComposer(opts: ComposerOpts): Composer {
  const reapMs = opts.staleMs ? opts.staleMs * 3 : REAP_MS;
  // id -> source -> { craft, at }
  const sightings = new Map<string, Map<FeedId, { craft: Craft; at: number }>>();
  // id -> current composite winner's source (provenance, also the src field)
  const composite = new Map<string, FeedId>();

  const better = (a: FeedId, atA: number, b: FeedId, atB: number): boolean =>
    atA > atB || (atA === atB && PRIORITY.indexOf(a) < PRIORITY.indexOf(b));

  const winnerOf = (entry: Map<FeedId, { craft: Craft; at: number }>): FeedId | null => {
    let best: FeedId | null = null;
    let bestAt = -Infinity;
    for (const [src, s] of entry) {
      if (best === null || better(src, s.at, best, bestAt)) {
        best = src;
        bestAt = s.at;
      }
    }
    return best;
  };

  const publish = (id: string, src: FeedId, s: { craft: Craft; at: number }, at: number): void => {
    composite.set(id, src);
    opts.store.upsert({ ...s.craft, src }, at);
  };

  const feed = (source: FeedId): CraftWriter => ({
    upsert(items: Craft | Craft[], at: number) {
      const arr = Array.isArray(items) ? items : [items];
      for (const craft of arr) {
        let entry = sightings.get(craft.id);
        if (!entry) {
          entry = new Map();
          sightings.set(craft.id, entry);
        }
        entry.set(source, { craft, at });
        // Publish exactly when this write is the composite winner.
        if (winnerOf(entry) === source) publish(craft.id, source, { craft, at }, at);
      }
    },
    pruneAir(present: Set<string>, at: number, graceMs: number) {
      if (source !== "opensky") return []; // the global sweep belongs to the air master
      // Craft held by a fresh non-opensky sighting survive the sweep (that
      // source is streaming them); opensky-only craft prune as before.
      const held = new Set(present);
      for (const [id, entry] of sightings) {
        if (held.has(id)) continue;
        let bestSrc: FeedId | null = null;
        let bestAt = -Infinity;
        for (const [src, s] of entry) {
          if (src === "opensky") continue;
          if (bestSrc === null || better(src, s.at, bestSrc, bestAt)) {
            bestSrc = src;
            bestAt = s.at;
          }
        }
        if (bestSrc !== null && at - bestAt <= SOURCE_STALE_MS) held.add(id);
      }
      const removed = opts.store.pruneAir(held, at, graceMs);
      // Master no longer sees these ids: retire its sighting. Craft still
      // held by a fresh fill re-publish composite under that fill (a source
      // switch, not a new position); craft whose every source is too stale
      // to hold are retired from the maps entirely (the store sweep is or
      // was removing them — never resurrect).
      for (const id of [...composite.keys()]) {
        if (present.has(id)) continue;
        const entry = sightings.get(id);
        entry?.delete(source);
        if (composite.get(id) !== source) continue;
        composite.delete(id);
        const winner = entry && entry.size > 0 ? winnerOf(entry) : null;
        if (!winner) continue;
        const w = entry!.get(winner)!;
        if (at - w.at <= SOURCE_STALE_MS) publish(id, winner, w, at);
        else entry!.delete(winner);
      }
      return removed;
    },
    get: (id) => opts.store.get(id),
    all: () => opts.store.all(),
    sweep: (at, staleMs, removeMs) => opts.store.sweep(at, staleMs, removeMs),
    drainDirty: (domain) => opts.store.drainDirty(domain),
    get size() {
      return opts.store.size;
    },
  });

  return {
    feed,
    sweep(at: number) {
      for (const [id, entry] of sightings) {
        for (const [src, s] of entry) {
          if (at - s.at > reapMs) entry.delete(src);
        }
        if (entry.size === 0) {
          sightings.delete(id);
          composite.delete(id);
          continue;
        }
        const winner = winnerOf(entry)!;
        if (composite.get(id) !== winner) {
          // The winning source went quiet (its entries age out) or a fill
          // overtook a reaped master: republish the composite.
          publish(id, winner, entry.get(winner)!, at);
        }
      }
    },
    stats() {
      const bySource: Record<string, number> = {};
      for (const src of composite.values()) bySource[src] = (bySource[src] ?? 0) + 1;
      return { ids: composite.size, bySource };
    },
  };
}
