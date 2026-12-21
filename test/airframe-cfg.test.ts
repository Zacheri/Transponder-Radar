import { describe, it, expect } from "vitest";
import {
  ICON_SCALE_MAX,
  ICON_SCALE_MIN,
  loadAirMesh3d,
  loadIconScale,
  loadIconSizeMode,
  loadLabelsOnly,
  sanitizeIconScale,
  saveAirMesh3d,
  saveIconScale,
  saveIconSizeMode,
  saveLabelsOnly,
} from "../src/data/airframe-cfg.js";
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

describe("loadIconScale", () => {
  it("defaults to 100 when absent", () => {
    expect(loadIconScale(stubStorage())).toBe(100);
  });

  it("reads a stored value and trims", () => {
    expect(loadIconScale(stubStorage({ "radar.iconScale": "140" }))).toBe(140);
    expect(loadIconScale(stubStorage({ "radar.iconScale": " 140 " }))).toBe(140);
    expect(loadIconScale(stubStorage({ "radar.iconScale": "50" }))).toBe(50);
    expect(loadIconScale(stubStorage({ "radar.iconScale": "200" }))).toBe(200);
  });

  it("quantizes to the 5-step grid (nearest)", () => {
    expect(loadIconScale(stubStorage({ "radar.iconScale": "112" }))).toBe(110);
    expect(loadIconScale(stubStorage({ "radar.iconScale": "113" }))).toBe(115);
    expect(loadIconScale(stubStorage({ "radar.iconScale": "102" }))).toBe(100);
  });

  it("defaults to 100 for corrupt values and anything outside the bounds", () => {
    for (const raw of ["banana", "", "   ", "NaN", "Infinity", "-Infinity", "0", "-5", "9999"]) {
      expect(loadIconScale(stubStorage({ "radar.iconScale": raw }))).toBe(100);
    }
  });

  it("a throwing getItem yields the default, not an exception", () => {
    expect(loadIconScale(throwingStorage())).toBe(100);
  });

  it("no-arg never throws and defaults to 100 when localStorage is absent", () => {
    expect(() => loadIconScale()).not.toThrow();
    if (typeof globalThis.localStorage === "undefined") {
      expect(loadIconScale()).toBe(100);
    }
  });
});

describe("sanitizeIconScale", () => {
  it("defaults outside the bounds and off finite, rounds in-range to step 5", () => {
    expect(sanitizeIconScale(100)).toBe(100);
    expect(sanitizeIconScale(50)).toBe(50);
    expect(sanitizeIconScale(200)).toBe(200);
    expect(sanitizeIconScale(112)).toBe(110);
    expect(sanitizeIconScale(0)).toBe(100);
    expect(sanitizeIconScale(9999)).toBe(100);
    expect(sanitizeIconScale(NaN)).toBe(100);
    expect(sanitizeIconScale(Infinity)).toBe(100);
  });
});

describe("saveIconScale", () => {
  it("writes the step-5 value as a string and round-trips", () => {
    const s = stubStorage();
    saveIconScale(140, s);
    expect(s.map.get("radar.iconScale")).toBe("140");
    expect(loadIconScale(s)).toBe(140);
    saveIconScale(112, s);
    expect(s.map.get("radar.iconScale")).toBe("110");
  });

  it("writes the same sanitized value load answers for garbage", () => {
    const s = stubStorage();
    for (const v of [0, -5, 9999, NaN, Infinity]) {
      saveIconScale(v, s);
      expect(s.map.get("radar.iconScale")).toBe("100");
    }
  });

  it("a throwing setItem is swallowed", () => {
    expect(() => saveIconScale(140, throwingStorage())).not.toThrow();
  });
});

describe("loadAirMesh3d / saveAirMesh3d (mesh hatch, default ON)", () => {
  it("defaults on when absent", () => {
    expect(loadAirMesh3d(stubStorage())).toBe(true);
  });

  it("only the literal \"0\" reads as off", () => {
    expect(loadAirMesh3d(stubStorage({ "radar.airMesh3d": "0" }))).toBe(false);
    for (const raw of ["1", "banana", "", "true", "false"]) {
      expect(loadAirMesh3d(stubStorage({ "radar.airMesh3d": raw }))).toBe(true);
    }
  });

  it("a throwing getItem yields the default (on), not an exception", () => {
    expect(loadAirMesh3d(throwingStorage())).toBe(true);
  });

  it("save writes 1/0 and round-trips", () => {
    const s = stubStorage();
    saveAirMesh3d(true, s);
    expect(s.map.get("radar.airMesh3d")).toBe("1");
    expect(loadAirMesh3d(s)).toBe(true);
    saveAirMesh3d(false, s);
    expect(s.map.get("radar.airMesh3d")).toBe("0");
    expect(loadAirMesh3d(s)).toBe(false);
  });

  it("a throwing setItem is swallowed", () => {
    expect(() => saveAirMesh3d(false, throwingStorage())).not.toThrow();
  });

  it("no-arg never throws (localStorage may be absent)", () => {
    expect(() => loadAirMesh3d()).not.toThrow();
    expect(() => saveAirMesh3d(true)).not.toThrow();
  });
});

describe("loadLabelsOnly / saveLabelsOnly (labels-only mode, default OFF)", () => {
  it("defaults to off when absent", () => {
    expect(loadLabelsOnly(stubStorage())).toBe(false);
  });

  it("only the literal \"1\" reads as on", () => {
    expect(loadLabelsOnly(stubStorage({ "radar.labelsOnly": "1" }))).toBe(true);
    for (const raw of ["0", "banana", "", "true", "false"]) {
      expect(loadLabelsOnly(stubStorage({ "radar.labelsOnly": raw }))).toBe(false);
    }
  });

  it("a throwing getItem yields the default (off), not an exception", () => {
    expect(loadLabelsOnly(throwingStorage())).toBe(false);
  });

  it("save writes 1/0 and round-trips", () => {
    const s = stubStorage();
    saveLabelsOnly(true, s);
    expect(s.map.get("radar.labelsOnly")).toBe("1");
    expect(loadLabelsOnly(s)).toBe(true);
    saveLabelsOnly(false, s);
    expect(s.map.get("radar.labelsOnly")).toBe("0");
    expect(loadLabelsOnly(s)).toBe(false);
  });

  it("a throwing setItem is swallowed; no-arg never throws", () => {
    expect(() => saveLabelsOnly(true, throwingStorage())).not.toThrow();
    expect(() => loadLabelsOnly()).not.toThrow();
    expect(() => saveLabelsOnly(false)).not.toThrow();
  });
});

describe("loadIconSizeMode / saveIconSizeMode (default screen)", () => {
  it("defaults to screen when absent", () => {
    expect(loadIconSizeMode(stubStorage())).toBe("screen");
  });

  it("only the exact string world reads as world", () => {
    expect(loadIconSizeMode(stubStorage({ "radar.iconSizeMode": "world" }))).toBe("world");
    for (const raw of ["", "WORLD", "World", "screen", "banana", "1", "0"]) {
      expect(loadIconSizeMode(stubStorage({ "radar.iconSizeMode": raw }))).toBe("screen");
    }
  });

  it("a throwing getItem yields the default (screen), not an exception", () => {
    expect(loadIconSizeMode(throwingStorage())).toBe("screen");
  });

  it("save writes the exact literal and round-trips", () => {
    const s = stubStorage();
    saveIconSizeMode("world", s);
    expect(s.map.get("radar.iconSizeMode")).toBe("world");
    expect(loadIconSizeMode(s)).toBe("world");
    saveIconSizeMode("screen", s);
    expect(s.map.get("radar.iconSizeMode")).toBe("screen");
    expect(loadIconSizeMode(s)).toBe("screen");
  });

  it("a throwing setItem is swallowed; no-arg never throws", () => {
    expect(() => saveIconSizeMode("world", throwingStorage())).not.toThrow();
    expect(() => loadIconSizeMode()).not.toThrow();
    expect(() => saveIconSizeMode("screen")).not.toThrow();
  });
});

describe("sanitizeIconScale bounds to 500 (wave 25b)", () => {
  it("500 is legal, 501 reads corrupt", () => {
    expect(sanitizeIconScale(500)).toBe(500);
    expect(sanitizeIconScale(501)).toBe(100);
    expect(sanitizeIconScale(505)).toBe(100);
  });

  it("25 is legal, 24 reads corrupt", () => {
    expect(sanitizeIconScale(25)).toBe(25);
    expect(sanitizeIconScale(24)).toBe(100);
    expect(sanitizeIconScale(20)).toBe(100);
  });

  it("the bounds constants read 25/500", () => {
    expect(ICON_SCALE_MIN).toBe(25);
    expect(ICON_SCALE_MAX).toBe(500);
  });
});
