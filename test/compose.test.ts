import { describe, it, expect } from "vitest";
import { CraftStore } from "../server/store.js";
import { createComposer } from "../server/compose.js";
import type { Craft } from "../shared/craft.js";

// Multi-source composition (spec 2026-12-08 §2): newest wins, ties by
// priority, redundant sources hold craft against the OpenSky sweep.

const craft = (id: string, over: Partial<Craft> = {}): Craft =>
  ({
    id,
    domain: id.startsWith("m:") ? "sea" : "air",
    kind: id.startsWith("m:") ? "cargo" : "commercial",
    lat: 33,
    lon: -117,
    speed: 450,
    heading: 90,
    updatedAt: 0,
    ...over,
  }) as Craft;

describe("composer", () => {
  it("single source passes through, stamped with provenance", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert(craft("a00001"), 1000);
    expect(store.get("a00001")?.src).toBe("opensky");
    expect(store.size).toBe(1);
  });

  it("newest wins: a fill overwriting an older master position rides the map", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert(craft("a1", { lat: 10 }), 1000);
    c.feed("adsblol").upsert(craft("a1", { lat: 20 }), 2000);
    expect(store.get("a1")?.lat).toBe(20);
    expect(store.get("a1")?.src).toBe("adsblol");
    // A late-arriving OLDER master fix must not regress the composite.
    c.feed("opensky").upsert(craft("a1", { lat: 11 }), 1500);
    expect(store.get("a1")?.lat).toBe(20);
  });

  it("equal stamps break by source priority (master first)", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("adsblol").upsert(craft("a1", { lat: 20 }), 2000);
    c.feed("opensky").upsert(craft("a1", { lat: 10 }), 2000);
    expect(store.get("a1")?.src).toBe("opensky");
    // The lower-priority source writing again at the same stamp stays put.
    c.feed("adsbfi").upsert(craft("a1", { lat: 21 }), 2000);
    expect(store.get("a1")?.src).toBe("opensky");
  });

  it("sea pair: aisstream outranks aiscast on equal stamps", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("aiscast").upsert(craft("m:111"), 5000);
    c.feed("aisstream").upsert(craft("m:111"), 5000);
    expect(store.get("m:111")?.src).toBe("aisstream");
  });

  it("pruneAir: a fresh fill sighting holds the craft; a stale one does not", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert([craft("a1"), craft("a2")], 1000);
    c.feed("adsblol").upsert(craft("a2"), 3 * 60_000); // fresh fill
    const removed = c.feed("opensky").pruneAir(new Set(["a1"]), 3 * 60_000, 30_000);
    expect(removed).toEqual([]); // a2 held; a1 present
    expect(store.get("a2")?.src).toBe("adsblol");
    // Fill sighting ages past the 3-min hold window: the sweep stands.
    const removed2 = c.feed("opensky").pruneAir(new Set(["a1"]), 10 * 60_000, 0);
    expect(removed2).toContain("a2");
  });

  it("pruneAir from a non-master feed is inert", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert(craft("a1"), 1000);
    expect(c.feed("aisstream").pruneAir(new Set(), 2000, 0)).toEqual([]);
    expect(store.get("a1")).toBeDefined();
  });

  it("pruneAir retires the master sighting and switches composite to the fill", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert(craft("a1", { lat: 10 }), 1000);
    c.feed("adsblol").upsert(craft("a1", { lat: 20 }), 500); // older fill
    c.feed("opensky").pruneAir(new Set(), 60_000, 0); // gone from the sky view
    expect(store.get("a1")?.lat).toBe(20); // held, re-provenanced immediately
    expect(store.get("a1")?.src).toBe("adsblol");
    c.sweep(61_000); // and the composite already agrees — sweep is inert
    expect(store.get("a1")?.src).toBe("adsblol");
  });

  it("sweep reaps every-source-quiet ids; a live source keeps its composite", () => {
    const store = new CraftStore();
    const c = createComposer({ store, staleMs: 60_000 }); // reap at 180 s
    c.feed("opensky").upsert(craft("a1", { lat: 10 }), 1000);
    for (let t = 3000; t <= 200_000; t += 30_000) c.feed("adsbfi").upsert(craft("a1", { lat: 21 }), t);
    // Newest-wins: the live fill holds the composite while it streams.
    expect(store.get("a1")?.src).toBe("adsbfi");
    c.sweep(400_000); // everything older than 180 s reaps; a1 fully quiet
    expect(c.stats().ids).toBe(0);
  });

  it("stats reports the composite provenance census", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert([craft("a1"), craft("a2")], 1000);
    c.feed("adsblol").upsert(craft("a1"), 2000);
    c.feed("aisstream").upsert(craft("m:9"), 2000);
    expect(c.stats()).toEqual({ ids: 3, bySource: { opensky: 1, adsblol: 1, aisstream: 1 } });
  });

  it("reads delegate to the composite store", () => {
    const store = new CraftStore();
    const c = createComposer({ store });
    c.feed("opensky").upsert(craft("a1"), 1000);
    const view = c.feed("adsbfi");
    expect(view.get("a1")).toBeDefined();
    expect(view.all()).toHaveLength(1);
    expect(view.size).toBe(1);
  });
});
