// Young-day dark recheck (wave 22): GIBS RE-PUBLISHES young dates, and a
// day that probed real at boot can regress to placeholder-dark stragglers
// while the page is open — silently, because placeholder tiles are HTTP 200
// and the tile-error watchdog never sees them. This timer periodically runs
// the (fresh-probing) self-heal for the EFFECTIVE pair while it is young;
// anything older is immutable and needs no recheck. Pure + injected so the
// cadence, the youth gate and the swallow behavior are unit-testable.

export interface SatRecheckOpts {
  intervalMs: number;
  maxAgeDays: number;
  /** Live gate: satellite family active, tab visible, not rewound. */
  active: () => boolean;
  /** Date the map is actually serving (UTC-day string). */
  effectiveDate: () => string;
  /** Current UTC day (string); injectable for tests. */
  today: () => string;
  check: () => Promise<void> | void;
  log?: (msg: string) => void;
}

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createSatRecheck(opts: SatRecheckOpts): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false; // one in-flight check at a time (45 s budgets exist)

  const tick = async (): Promise<void> => {
    if (running) return;
    if (!opts.active()) return;
    const eff = Date.parse(`${opts.effectiveDate()}T00:00:00Z`);
    const today = Date.parse(`${opts.today()}T00:00:00Z`);
    if (!DATE_RE.test(opts.effectiveDate()) || !Number.isFinite(eff) || !Number.isFinite(today)) return;
    if (today - eff > opts.maxAgeDays * DAY_MS) return; // matured: immutable
    running = true;
    try {
      await opts.check();
    } catch (e) {
      opts.log?.(`satellite recheck failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running = false;
    }
  };

  return {
    start() {
      if (timer != null) return;
      timer = setInterval(() => void tick(), opts.intervalMs);
    },
    stop() {
      if (timer != null) clearInterval(timer);
      timer = null;
    },
  };
}
