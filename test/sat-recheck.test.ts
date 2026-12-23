import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSatRecheck } from "../src/data/sat-recheck.js";
import { isSatelliteChoice } from "../src/data/basemap-cfg.js";

// Wave 22 young-day dark recheck: periodic fresh heal for the served date
// while it is young (GIBS regresses young days via silent 200 placeholders).

function harness(over: Partial<Parameters<typeof createSatRecheck>[0]> = {}) {
  const calls: number[] = [];
  const opts = {
    intervalMs: 1000,
    maxAgeDays: 3,
    active: () => true,
    effectiveDate: () => "2026-12-08",
    today: () => "2026-12-09",
    check: () => void calls.push(Date.now()),
    log: vi.fn(),
    ...over,
  };
  return { calls, opts, recheck: createSatRecheck(opts) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createSatRecheck", () => {
  it("ticks on the interval and runs the check while the date is young", async () => {
    const { calls, recheck } = harness();
    recheck.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls.length).toBe(2);
    recheck.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.length).toBe(2);
  });

  it("start is idempotent", async () => {
    const { calls, recheck } = harness();
    recheck.start();
    recheck.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length).toBe(1);
    recheck.stop();
  });

  it("skips when inactive or when the served date has matured", async () => {
    let active = false;
    const h1 = harness({ active: () => active });
    h1.recheck.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h1.calls.length).toBe(0);
    active = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(h1.calls.length).toBe(1);
    h1.recheck.stop();

    const h2 = harness({ effectiveDate: () => "2026-12-01", today: () => "2026-12-09" });
    h2.recheck.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h2.calls.length).toBe(0);
    h2.recheck.stop();
  });

  it("boundary: exactly maxAgeDays old still rechecks, one day older does not", async () => {
    const young = harness({ effectiveDate: () => "2026-12-06", today: () => "2026-12-09" });
    young.recheck.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(young.calls.length).toBe(1);
    young.recheck.stop();

    const old = harness({ effectiveDate: () => "2026-12-05", today: () => "2026-12-09" });
    old.recheck.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(old.calls.length).toBe(0);
    old.recheck.stop();
  });

  it("garbage dates never invoke the check", async () => {
    const { calls, recheck } = harness({ effectiveDate: () => "nope" });
    recheck.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length).toBe(0);
    recheck.stop();
  });

  it("a throwing check is logged once and the timer survives", async () => {
    const log = vi.fn();
    const { recheck } = harness({
      log,
      check: () => {
        throw new Error("probe exploded");
      },
    });
    recheck.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toContain("probe exploded");
    recheck.stop();
  });

  it("an in-flight check is never overlapped", async () => {
    let inFlight = 0;
    let overlaps = 0;
    const { recheck } = harness({
      check: async () => {
        inFlight++;
        if (inFlight > 1) overlaps++;
        await new Promise((r) => setTimeout(r, 1500));
        inFlight--;
      },
    });
    recheck.start();
    await vi.advanceTimersByTimeAsync(4000);
    recheck.stop();
    expect(overlaps).toBe(0);
  });
});

// Wave 27-B: main's active() gate is `isSatelliteChoice(basemapChoice) && …`
// — patch views count as satellite-active (they ride GIBS granules and can
// regress to dark stragglers the same way gibs days do). Seam pin: the
// widening lives here, the gibs-only check body stays documented in main.
it("the satellite-family gate main builds active() from counts patch views", () => {
  for (const c of ["gibs", "cloudless", "esri", "usgs", "patch-latest", "patch-best"] as const)
    expect(isSatelliteChoice(c)).toBe(true);
  for (const c of ["carto", "openfreemap", null] as const) expect(isSatelliteChoice(c)).toBe(false);
});
