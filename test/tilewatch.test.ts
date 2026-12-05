import { describe, it, expect } from "vitest";
import { createTileWatch, TILE_WATCH_REARM_MS } from "../src/data/tilewatch.js";

// Pure error-rate tripper for one tile source (fix wave 2026-12-05: GIBS can
// re-publish a live date into a 404 field WHILE a page is open — the boot heal
// cannot touch an open page, so a runtime watchdog counts satellite tile
// errors and re-runs the heal). These tests pin the firing/window/one-shot
// contract and the cooldown-gated re-arm that keeps heal (probe traffic) from
// thrashing under a persistent failure.

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function harness(threshold = 3, windowMs = 10_000, rearmMs = TILE_WATCH_REARM_MS) {
  const c = clock();
  const fired: number[] = [];
  const w = createTileWatch({
    threshold,
    windowMs,
    rearmMs,
    now: c.now,
    onTrigger: () => fired.push(c.now()),
  });
  return { c, fired, w };
}

describe("createTileWatch", () => {
  it("fires once when threshold errors land inside the window", () => {
    const { c, fired, w } = harness(3);
    w.error();
    c.advance(1000);
    w.error();
    expect(fired).toEqual([]);
    c.advance(1000);
    w.error();
    expect(fired).toHaveLength(1);
  });

  it("does not fire when fewer than threshold errors sit inside any window", () => {
    const { c, fired, w } = harness(3, 10_000);
    w.error(); // t=0
    c.advance(6000);
    w.error(); // window holds 2
    c.advance(6000); // t=12000: the first error aged out
    w.error(); // window holds 2 again
    c.advance(6000);
    w.error();
    expect(fired).toEqual([]);
  });

  it("fires ONCE per episode: a continuing error stream does not re-trigger", () => {
    const { c, fired, w } = harness(3);
    for (let i = 0; i < 30; i++) {
      w.error();
      c.advance(10);
    }
    expect(fired).toHaveLength(1);
  });

  it("success does not re-arm before the cooldown has elapsed", () => {
    const { c, fired, w } = harness(3, 10_000, 60_000);
    w.error();
    w.error();
    w.error();
    expect(fired).toHaveLength(1);
    w.success();
    c.advance(30_000);
    w.success();
    for (let i = 0; i < 3; i++) w.error();
    expect(fired).toHaveLength(1); // still armed-off
  });

  it("a success after the cooldown re-arms, and a new episode fires", () => {
    const { c, fired, w } = harness(3, 10_000, 60_000);
    w.error();
    w.error();
    w.error();
    expect(fired).toHaveLength(1);
    c.advance(60_000);
    w.success();
    w.error();
    w.error();
    w.error();
    expect(fired).toHaveLength(2);
  });

  it("errors after the cooldown re-arm WITHOUT a success (idle maps emit none)", () => {
    const { c, fired, w } = harness(3, 10_000, 60_000);
    w.error();
    w.error();
    w.error();
    expect(fired).toHaveLength(1);
    c.advance(60_000);
    w.error();
    w.error();
    w.error();
    expect(fired).toHaveLength(2);
  });

  it("a success clears the window count", () => {
    const { c, fired, w } = harness(3, 10_000);
    w.error();
    c.advance(100);
    w.error();
    w.success();
    c.advance(100);
    w.error();
    c.advance(100);
    w.error();
    expect(fired).toEqual([]);
    w.error();
    expect(fired).toHaveLength(1);
  });

  it("the cooldown rate-limits re-arms: default is five minutes", () => {
    expect(TILE_WATCH_REARM_MS).toBe(300_000);
    const { c, fired, w } = harness(2, 10_000, TILE_WATCH_REARM_MS);
    w.error();
    w.error();
    expect(fired).toHaveLength(1);
    c.advance(TILE_WATCH_REARM_MS - 1000);
    for (let i = 0; i < 10; i++) w.error();
    expect(fired).toHaveLength(1);
    c.advance(2000);
    w.error();
    w.error();
    expect(fired).toHaveLength(2);
  });

  it("works with the default clock", () => {
    const fired: number[] = [];
    const w = createTileWatch({ threshold: 2, windowMs: 60_000, onTrigger: () => fired.push(1) });
    w.error();
    w.error();
    expect(fired).toHaveLength(1);
    w.error(); // armed-off: no second fire
    expect(fired).toHaveLength(1);
  });
});
