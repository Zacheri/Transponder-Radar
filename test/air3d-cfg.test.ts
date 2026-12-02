import { describe, it, expect } from "vitest";
import {
  loadAir3dEnabled,
  saveAir3dEnabled,
  loadAir3dExag,
  saveAir3dExag,
} from "../src/data/air3d-cfg.js";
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

describe("loadAir3dEnabled", () => {
  it("defaults to off — only '1' is on (default-off posture)", () => {
    expect(loadAir3dEnabled(stubStorage())).toBe(false);
    for (const raw of ["", "0", "true", "yes", "banana"]) {
      expect(loadAir3dEnabled(stubStorage({ "radar.air3d": raw }))).toBe(false);
    }
    expect(loadAir3dEnabled(stubStorage({ "radar.air3d": "1" }))).toBe(true);
  });

  it("a throwing getItem yields the default, not an exception", () => {
    expect(loadAir3dEnabled(throwingStorage())).toBe(false);
  });

  it("no-arg reads global localStorage and never throws (node: absent key → default)", () => {
    expect(() => loadAir3dEnabled()).not.toThrow();
    if (typeof globalThis.localStorage === "undefined") {
      expect(loadAir3dEnabled()).toBe(false);
    }
  });
});

describe("saveAir3dEnabled", () => {
  it("stores '1'/'0' and round-trips through loadAir3dEnabled", () => {
    const s = stubStorage();
    saveAir3dEnabled(true, s);
    expect(s.map.get("radar.air3d")).toBe("1");
    expect(loadAir3dEnabled(s)).toBe(true);
    saveAir3dEnabled(false, s);
    expect(s.map.get("radar.air3d")).toBe("0");
    expect(loadAir3dEnabled(s)).toBe(false);
  });

  it("a throwing setItem is swallowed", () => {
    expect(() => saveAir3dEnabled(true, throwingStorage())).not.toThrow();
  });
});

describe("loadAir3dExag", () => {
  it("defaults to 'auto' when absent, corrupt, or storage throws", () => {
    expect(loadAir3dExag(stubStorage())).toBe("auto");
    for (const raw of ["auto", "banana", "", "   ", "NaN", "Infinity", "-Infinity"]) {
      expect(loadAir3dExag(stubStorage({ "radar.air3dExag": raw }))).toBe("auto");
    }
    expect(loadAir3dExag(throwingStorage())).toBe("auto");
  });

  it("parses numeric strings and clamps to [1, 20]", () => {
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": "5" }))).toBe(5);
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": " 7.5 " }))).toBe(7.5);
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": "0.5" }))).toBe(1);
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": "0" }))).toBe(1);
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": "-3" }))).toBe(1);
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": "50" }))).toBe(20);
    expect(loadAir3dExag(stubStorage({ "radar.air3dExag": "1e3" }))).toBe(20);
  });

  it("no-arg never throws and defaults to 'auto' when localStorage is absent", () => {
    expect(() => loadAir3dExag()).not.toThrow();
    if (typeof globalThis.localStorage === "undefined") {
      expect(loadAir3dExag()).toBe("auto");
    }
  });
});

describe("saveAir3dExag", () => {
  it("writes 'auto' for auto, clamped numeric strings otherwise", () => {
    const s = stubStorage();
    saveAir3dExag("auto", s);
    expect(s.map.get("radar.air3dExag")).toBe("auto");
    saveAir3dExag(5, s);
    expect(s.map.get("radar.air3dExag")).toBe("5");
    saveAir3dExag(0.5, s);
    expect(s.map.get("radar.air3dExag")).toBe("1");
    saveAir3dExag(99, s);
    expect(s.map.get("radar.air3dExag")).toBe("20");
  });

  it("round-trips every legal value through loadAir3dExag", () => {
    const s = stubStorage();
    for (const v of ["auto", 1, 3.7, 20] as const) {
      saveAir3dExag(v, s);
      expect(loadAir3dExag(s)).toBe(v);
    }
  });

  it("a throwing setItem is swallowed", () => {
    expect(() => saveAir3dExag(5, throwingStorage())).not.toThrow();
  });
});
