import { describe, it, expect } from "vitest";
import { loadBasemap, saveBasemap } from "../src/data/basemap-cfg.js";
import type { StorageLike } from "../src/data/icon-colors.js";

// radar.basemap (fix wave 2026-11-28): the last DEFINITIVE basemap choice,
// replayed on network-failure probes so an offline reload can use the tile
// cache. Corrupt/absent/throwing storage yield null = no stored preference.

function stubStorage(initial: Record<string, string> = {}): StorageLike & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function throwingStorage(): StorageLike {
  const boom = () => {
    throw new Error("storage blocked");
  };
  return { getItem: boom, setItem: boom, removeItem: boom };
}

describe("loadBasemap", () => {
  it("only the two choices parse; absent/corrupt yield null", () => {
    expect(loadBasemap(stubStorage())).toBeNull();
    expect(loadBasemap(stubStorage({ "radar.basemap": "carto" }))).toBe("carto");
    expect(loadBasemap(stubStorage({ "radar.basemap": "openfreemap" }))).toBe("openfreemap");
    for (const raw of ["", "CARTO", "carto ", "Carto", "banana", "{}", "null"]) {
      expect(loadBasemap(stubStorage({ "radar.basemap": raw }))).toBeNull();
    }
  });
  it("a throwing storage yields null", () => {
    expect(loadBasemap(throwingStorage())).toBeNull();
  });
});

describe("saveBasemap", () => {
  it("round-trips both values under radar.basemap", () => {
    const s = stubStorage();
    saveBasemap("carto", s);
    expect(s.map.get("radar.basemap")).toBe("carto");
    expect(loadBasemap(s)).toBe("carto");
    saveBasemap("openfreemap", s);
    expect(s.map.get("radar.basemap")).toBe("openfreemap");
    expect(loadBasemap(s)).toBe("openfreemap");
  });
  it("a throwing storage does not throw", () => {
    expect(() => saveBasemap("carto", throwingStorage())).not.toThrow();
  });
});
