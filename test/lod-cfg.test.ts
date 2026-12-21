import { describe, it, expect } from "vitest";
import {
  MAP_LOD_MAX,
  loadLodDeep,
  loadLodStream,
  loadMapLod,
  saveLodDeep,
  saveLodStream,
  saveMapLod,
} from "../src/data/lod-cfg.js";
import type { StorageLike } from "../src/data/icon-colors.js";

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

describe("loadMapLod / saveMapLod (radar.mapLod, default 0)", () => {
  it("defaults to 0 (Full detail) when absent", () => {
    expect(loadMapLod(stubStorage())).toBe(0);
  });

  it("reads stored integers 0–6 and trims", () => {
    for (const n of [0, 1, 3, 6]) {
      expect(loadMapLod(stubStorage({ "radar.mapLod": `${n}` }))).toBe(n);
    }
    expect(loadMapLod(stubStorage({ "radar.mapLod": " 4 " }))).toBe(4);
  });

  it("defaults to 0 for corrupt values and anything outside the bounds (sanitize-not-clamp)", () => {
    for (const raw of ["abc", "", "   ", "-3", "7", "2.5", "NaN", "Infinity", "-Infinity", "99"]) {
      expect(loadMapLod(stubStorage({ "radar.mapLod": raw }))).toBe(0);
    }
  });

  it("MAP_LOD_MAX is 6 and 6 reads legal", () => {
    expect(MAP_LOD_MAX).toBe(6);
    expect(loadMapLod(stubStorage({ "radar.mapLod": "6" }))).toBe(6);
  });

  it("a throwing getItem yields the default, not an exception", () => {
    expect(loadMapLod(throwingStorage())).toBe(0);
  });

  it("no-arg never throws and defaults to 0 when localStorage is absent", () => {
    expect(() => loadMapLod()).not.toThrow();
    if (typeof globalThis.localStorage === "undefined") {
      expect(loadMapLod()).toBe(0);
    }
  });

  it("save writes the sanitized value as a string and round-trips", () => {
    const s = stubStorage();
    saveMapLod(s, 4);
    expect(s.map.get("radar.mapLod")).toBe("4");
    expect(loadMapLod(s)).toBe(4);
  });

  it("save writes 0 for anything a load would read corrupt", () => {
    const s = stubStorage();
    for (const v of [-3, 7, 2.5, NaN, Infinity]) {
      saveMapLod(s, v);
      expect(s.map.get("radar.mapLod")).toBe("0");
    }
  });

  it("a throwing setItem is swallowed", () => {
    expect(() => saveMapLod(throwingStorage(), 3)).not.toThrow();
  });
});

describe("loadLodStream / saveLodStream (radar.mapLodStreaming, default ON)", () => {
  it("defaults on when absent", () => {
    expect(loadLodStream(stubStorage())).toBe(true);
  });

  it("only the literal \"0\" reads as off", () => {
    expect(loadLodStream(stubStorage({ "radar.mapLodStreaming": "0" }))).toBe(false);
    for (const raw of ["1", "banana", "", "true", "false"]) {
      expect(loadLodStream(stubStorage({ "radar.mapLodStreaming": raw }))).toBe(true);
    }
  });

  it("a throwing getItem yields the default (on), not an exception", () => {
    expect(loadLodStream(throwingStorage())).toBe(true);
  });

  it("save writes 1/0 and round-trips", () => {
    const s = stubStorage();
    saveLodStream(s, true);
    expect(s.map.get("radar.mapLodStreaming")).toBe("1");
    expect(loadLodStream(s)).toBe(true);
    saveLodStream(s, false);
    expect(s.map.get("radar.mapLodStreaming")).toBe("0");
    expect(loadLodStream(s)).toBe(false);
  });

  it("a throwing setItem is swallowed; no-arg never throws", () => {
    expect(() => saveLodStream(throwingStorage(), false)).not.toThrow();
    expect(() => loadLodStream()).not.toThrow();
    expect(() => saveLodStream(undefined, true)).not.toThrow();
  });
});

describe("loadLodDeep / saveLodDeep (radar.mapLodDeepWarm, default OFF)", () => {
  it("defaults to off when absent", () => {
    expect(loadLodDeep(stubStorage())).toBe(false);
  });

  it("only the literal \"1\" reads as on", () => {
    expect(loadLodDeep(stubStorage({ "radar.mapLodDeepWarm": "1" }))).toBe(true);
    for (const raw of ["0", "banana", "", "true", "TRUE"]) {
      expect(loadLodDeep(stubStorage({ "radar.mapLodDeepWarm": raw }))).toBe(false);
    }
  });

  it("a throwing getItem yields the default (off), not an exception", () => {
    expect(loadLodDeep(throwingStorage())).toBe(false);
  });

  it("save writes 1/0 and round-trips", () => {
    const s = stubStorage();
    saveLodDeep(s, true);
    expect(s.map.get("radar.mapLodDeepWarm")).toBe("1");
    expect(loadLodDeep(s)).toBe(true);
    saveLodDeep(s, false);
    expect(s.map.get("radar.mapLodDeepWarm")).toBe("0");
    expect(loadLodDeep(s)).toBe(false);
  });

  it("a throwing setItem is swallowed; no-arg never throws", () => {
    expect(() => saveLodDeep(throwingStorage(), true)).not.toThrow();
    expect(() => loadLodDeep()).not.toThrow();
    expect(() => saveLodDeep(undefined, false)).not.toThrow();
  });
});
