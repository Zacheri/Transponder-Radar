// Tile-failure watchdog (fix wave 2026-12-05): a pure error-rate tripper for
// one tile source. GIBS re-publishes dated composites under the same URLs, so
// a date that booted real can go 404-field WHILE the page sits open — and the
// boot heal cannot touch an open page. The consumer feeds tile errors and
// successes; this counts errors in a sliding window and calls onTrigger ONCE
// per episode. Re-arm is cooldown-gated (a successful tile after the cooldown,
// or the errors themselves — a settled healthy map emits no successes, so a
// success-only gate would starve the next episode) so a persistent failure
// retries the heal at most once per cooldown instead of thrashing probes.
// No DOM, no clock: injectable for tests.

export const TILE_WATCH_REARM_MS = 300_000;

export interface TileWatchOpts {
  /** Errors within windowMs that trigger. */
  threshold: number;
  /** Sliding error-count window. */
  windowMs: number;
  /** Minimum interval between triggers (default 5 min). */
  rearmMs?: number;
  /** Injectable clock (ms). */
  now?: () => number;
  onTrigger: () => void;
}

export interface TileWatch {
  /** A satellite tile fetch failed. */
  error(): void;
  /** A satellite tile fetched successfully. */
  success(): void;
}

export function createTileWatch(opts: TileWatchOpts): TileWatch {
  const now = opts.now ?? (() => Date.now());
  const rearmMs = opts.rearmMs ?? TILE_WATCH_REARM_MS;
  let errors: number[] = [];
  let armed = true;
  let firedAt = Number.NEGATIVE_INFINITY;

  const tryRearm = (t: number): void => {
    if (armed || t - firedAt < rearmMs) return;
    armed = true;
    errors = [];
  };

  return {
    error() {
      const t = now();
      tryRearm(t);
      if (!armed) return;
      errors = errors.filter((e) => t - e <= opts.windowMs);
      errors.push(t);
      if (errors.length >= opts.threshold) {
        armed = false;
        firedAt = t;
        errors = [];
        opts.onTrigger();
      }
    },
    success() {
      const t = now();
      errors = [];
      tryRearm(t);
    },
  };
}
