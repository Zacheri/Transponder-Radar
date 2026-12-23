import { describe, it, expect } from "vitest";
import {
  loadBasemap,
  saveBasemap,
  isValidIsoDate,
  normalizeSatelliteDate,
  shiftIsoDate,
  todayIso,
  loadSatelliteDate,
  saveSatelliteDate,
  loadSatelliteProduct,
  saveSatelliteProduct,
  loadSatelliteBlend,
  saveSatelliteBlend,
  satelliteDateProvenance,
  saveSatelliteDateSeed,
  markSatelliteDateExplicit,
  loadSatelliteDateWanted,
  saveSatelliteDateWanted,
  clearSatelliteDateWanted,
  isPatchChoice,
} from "../src/data/basemap-cfg.js";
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
  // Wave 14 §C: the key grew from the two probe-matrix values to four; the
  // satellite values are explicit user choices, and wave 22 grew it to six
  // with the esri/usgs deep-zoom pair. Old stored values stay valid (migration
  // = the parser simply accepts more), corrupt stays null.
  it("all six choices parse; absent/corrupt yield null", () => {
    expect(loadBasemap(stubStorage())).toBeNull();
    for (const v of ["carto", "openfreemap", "gibs", "cloudless", "esri", "usgs"]) {
      expect(loadBasemap(stubStorage({ "radar.basemap": v }))).toBe(v);
    }
    for (const raw of ["", "CARTO", "carto ", "Carto", "banana", "{}", "null", "GIBS", "satellite"]) {
      expect(loadBasemap(stubStorage({ "radar.basemap": raw }))).toBeNull();
    }
  });
  it("a throwing storage yields null", () => {
    expect(loadBasemap(throwingStorage())).toBeNull();
  });
});

describe("saveBasemap", () => {
  it("round-trips all six values under radar.basemap", () => {
    const s = stubStorage();
    for (const v of ["carto", "openfreemap", "gibs", "cloudless", "esri", "usgs"] as const) {
      saveBasemap(v, s);
      expect(s.map.get("radar.basemap")).toBe(v);
      expect(loadBasemap(s)).toBe(v);
    }
  });
  it("a throwing storage does not throw", () => {
    expect(() => saveBasemap("carto", throwingStorage())).not.toThrow();
  });
});

// Wave 14 §C: radar.satelliteDate (ISO YYYY-MM-DD, corrupt → today) and
// radar.satelliteBlend (int 0–100, default 100). The date is a SETTING, not
// the craft timeline (spec §D — deliberately not coupled).
describe("satellite date", () => {
  const now = new Date(2026, 10, 30); // local Nov 30 2026

  it("todayIso formats the calendar date, zero-padded", () => {
    expect(todayIso(now)).toBe("2026-11-30");
    expect(todayIso(new Date(2026, 0, 5))).toBe("2026-01-05");
  });

  it("todayIso is the UTC calendar day, not the local one (GIBS dates are UTC)", () => {
    // 00:30 UTC is still yesterday west of UTC; naming the local day would
    // point GIBS at a UTC day its ingest has not started → all tiles 502.
    expect(todayIso(new Date("2026-12-01T00:30:00Z"))).toBe("2026-12-01");
    expect(todayIso(new Date("2026-11-30T23:30:00Z"))).toBe("2026-11-30");
  });

  it("isValidIsoDate takes real dates only", () => {
    expect(isValidIsoDate("2026-11-30")).toBe(true);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    for (const bad of ["", "  ", "2026-11-3", "26-11-30", "2026-11-31", "2026-02-30", "banana", "2026-11-30T00:00"]) {
      expect(isValidIsoDate(bad)).toBe(false);
    }
  });

  it("shiftIsoDate walks days across month, year and leap boundaries", () => {
    expect(shiftIsoDate("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftIsoDate("2026-01-01", -1)).toBe("2025-12-31");
    // Pinned now: the today-clamp must not swallow the year wrap.
    expect(shiftIsoDate("2026-12-31", 1, new Date("2027-01-15T12:00:00Z"))).toBe("2027-01-01");
    expect(shiftIsoDate("2024-02-28", 1)).toBe("2024-02-29");
    expect(shiftIsoDate("2024-02-29", 1)).toBe("2024-03-01");
    expect(shiftIsoDate("2026-04-30", 1)).toBe("2026-05-01");
    expect(shiftIsoDate("2026-11-30", -30)).toBe("2026-10-31");
    // Corrupt input self-heals to the default (yesterday) rather than throwing.
    expect(shiftIsoDate("garbage", 1, now)).toBe("2026-11-29");
  });

  it("shiftIsoDate clamps at today: the arrows never name a day GIBS lacks", () => {
    const utcToday = new Date("2026-11-30T12:00:00Z");
    expect(shiftIsoDate("2026-11-30", 1, utcToday)).toBe("2026-11-30");
    expect(shiftIsoDate("2026-11-30", 365, utcToday)).toBe("2026-11-30");
    expect(shiftIsoDate("2026-11-28", 30, utcToday)).toBe("2026-11-30");
    expect(shiftIsoDate("2026-11-29", 1, utcToday)).toBe("2026-11-30"); // exactly max stays
    expect(shiftIsoDate("2026-11-30", -1, utcToday)).toBe("2026-11-29"); // past stays past
  });

  it("normalizeSatelliteDate passes valid dates and heals the rest to today", () => {
    expect(normalizeSatelliteDate("2026-11-30", now)).toBe("2026-11-30");
    for (const bad of ["", "banana", "2026-13-01", "2026-2-3", null, undefined]) {
      expect(normalizeSatelliteDate(bad, now)).toBe("2026-11-29"); // default = yesterday (see wave 15 ruling)
    }
  });

  it("load/save round-trips; absent or corrupt yields the default (yesterday)", () => {
    const s = stubStorage({ "radar.satelliteDate": "2026-11-02" });
    expect(loadSatelliteDate(s, now)).toBe("2026-11-02");
    saveSatelliteDate("2026-11-03", s);
    expect(s.map.get("radar.satelliteDate")).toBe("2026-11-03");
    expect(loadSatelliteDate(stubStorage(), now)).toBe("2026-11-29");
    expect(loadSatelliteDate(stubStorage({ "radar.satelliteDate": "not-a-date" }), now)).toBe("2026-11-29");
    expect(() => saveSatelliteDate("2026-11-03", throwingStorage())).not.toThrow();
    expect(loadSatelliteDate(throwingStorage(), now)).toBe("2026-11-29");
  });
});

describe("satellite blend", () => {
  it("absent/corrupt yields the 100 default; finite values round and clamp", () => {
    expect(loadSatelliteBlend(stubStorage())).toBe(100);
    expect(loadSatelliteBlend(stubStorage({ "radar.satelliteBlend": "42" }))).toBe(42);
    expect(loadSatelliteBlend(stubStorage({ "radar.satelliteBlend": "0" }))).toBe(0);
    expect(loadSatelliteBlend(stubStorage({ "radar.satelliteBlend": "42.6" }))).toBe(43);
    expect(loadSatelliteBlend(stubStorage({ "radar.satelliteBlend": "150" }))).toBe(100);
    expect(loadSatelliteBlend(stubStorage({ "radar.satelliteBlend": "-5" }))).toBe(0);
    for (const raw of ["", " ", "abc", "{}"]) {
      expect(loadSatelliteBlend(stubStorage({ "radar.satelliteBlend": raw }))).toBe(100);
    }
  });
  it("save round-trips under radar.satelliteBlend and survives a throwing storage", () => {
    const s = stubStorage();
    saveSatelliteBlend(65, s);
    expect(s.map.get("radar.satelliteBlend")).toBe("65");
    expect(loadSatelliteBlend(s)).toBe(65);
    expect(() => saveSatelliteBlend(50, throwingStorage())).not.toThrow();
  });
});

// Fix wave 2026-12-04 — seeded-date provenance. radar.satelliteDateSeeded
// stores the value the boot resolver seeded (or "" once an explicit user
// commit cleared it), so an old build's default can never masquerade as an
// explicit pick forever.
describe("satellite-date provenance (radar.satelliteDateSeeded)", () => {
  it("none: no valid stored date (marker alone does not count)", () => {
    expect(satelliteDateProvenance(stubStorage())).toBe("none");
    expect(satelliteDateProvenance(stubStorage({ "radar.satelliteDate": "banana" }))).toBe("none");
    expect(satelliteDateProvenance(stubStorage({ "radar.satelliteDateSeeded": "2026-12-01" }))).toBe("none");
  });
  it("seeded: the marker equals the stored date", () => {
    expect(
      satelliteDateProvenance(stubStorage({ "radar.satelliteDate": "2026-12-01", "radar.satelliteDateSeeded": "2026-12-01" })),
    ).toBe("seeded");
  });
  it("explicit: the cleared (empty-string) marker sentinel", () => {
    expect(
      satelliteDateProvenance(stubStorage({ "radar.satelliteDate": "2026-11-15", "radar.satelliteDateSeeded": "" })),
    ).toBe("explicit");
  });
  it("unknown: legacy stored date, stale marker, or corrupt marker", () => {
    expect(satelliteDateProvenance(stubStorage({ "radar.satelliteDate": "2026-11-15" }))).toBe("unknown");
    expect(
      satelliteDateProvenance(stubStorage({ "radar.satelliteDate": "2026-11-20", "radar.satelliteDateSeeded": "2026-12-01" })),
    ).toBe("unknown");
    expect(
      satelliteDateProvenance(stubStorage({ "radar.satelliteDate": "2026-11-20", "radar.satelliteDateSeeded": "banana" })),
    ).toBe("unknown");
  });
  it("unknown: a throwing storage (never defaults to explicit)", () => {
    expect(satelliteDateProvenance(throwingStorage())).toBe("unknown");
  });
  it("saveSatelliteDateSeed records the day; invalid values never land", () => {
    const s = stubStorage();
    saveSatelliteDateSeed("2026-12-01", s);
    expect(s.map.get("radar.satelliteDateSeeded")).toBe("2026-12-01");
    saveSatelliteDateSeed("nope", s);
    expect(s.map.get("radar.satelliteDateSeeded")).toBe("2026-12-01");
    expect(() => saveSatelliteDateSeed("2026-12-01", throwingStorage())).not.toThrow();
  });
  it("markSatelliteDateExplicit writes the sentinel and leaves the date alone", () => {
    const s = stubStorage({ "radar.satelliteDate": "2026-11-15", "radar.satelliteDateSeeded": "2026-12-01" });
    markSatelliteDateExplicit(s);
    expect(s.map.get("radar.satelliteDateSeeded")).toBe("");
    expect(s.map.get("radar.satelliteDate")).toBe("2026-11-15");
    expect(satelliteDateProvenance(s)).toBe("explicit");
  });
});

// Fix wave 2026-12-05 — remembered wish. When the boot heal swaps an EXPLICIT
// date that has no imagery at all (404/502 everywhere — not renderable), the
// picked day is remembered here so the settings date row can name it
// ("2026-12-04 has no imagery — showing 2026-12-02"). An explicit commit at
// the settings seam clears it.
describe("satellite-date wanted marker (radar.satelliteDateWanted)", () => {
  it("load: the stored ISO day; absent/corrupt/throwing yield null", () => {
    expect(loadSatelliteDateWanted(stubStorage({ "radar.satelliteDateWanted": "2026-12-04" }))).toBe("2026-12-04");
    expect(loadSatelliteDateWanted(stubStorage())).toBeNull();
    expect(loadSatelliteDateWanted(stubStorage({ "radar.satelliteDateWanted": "banana" }))).toBeNull();
    expect(loadSatelliteDateWanted(throwingStorage())).toBeNull();
  });
  it("save records the day; invalid values never land; throwing storage survives", () => {
    const s = stubStorage();
    saveSatelliteDateWanted("2026-12-04", s);
    expect(s.map.get("radar.satelliteDateWanted")).toBe("2026-12-04");
    saveSatelliteDateWanted("nope", s);
    expect(s.map.get("radar.satelliteDateWanted")).toBe("2026-12-04");
    expect(() => saveSatelliteDateWanted("2026-12-04", throwingStorage())).not.toThrow();
  });
  it("clear removes only the marker (the explicit-commit path)", () => {
    const s = stubStorage({ "radar.satelliteDateWanted": "2026-12-04", "radar.satelliteDate": "2026-12-02" });
    clearSatelliteDateWanted(s);
    expect(s.map.has("radar.satelliteDateWanted")).toBe(false);
    expect(s.map.get("radar.satelliteDate")).toBe("2026-12-02");
    expect(() => clearSatelliteDateWanted(throwingStorage())).not.toThrow();
  });
});

// Multi-product GIBS resolver (2026-12-07): radar.satelliteProduct records
// WHICH true-color product the stored date belongs to — one seed marker
// governs the date+product pair. Absent/corrupt yields "gibs": a date stored
// before this wave was by definition a Terra date.
describe("satellite product (radar.satelliteProduct)", () => {
  it("loads a stored product; absent/corrupt/throwing yield the terra default", () => {
    expect(loadSatelliteProduct(stubStorage({ "radar.satelliteProduct": "gibs-aqua" }))).toBe("gibs-aqua");
    expect(loadSatelliteProduct(stubStorage({ "radar.satelliteProduct": "gibs-noaa20" }))).toBe("gibs-noaa20");
    expect(loadSatelliteProduct(stubStorage({ "radar.satelliteProduct": "gibs" }))).toBe("gibs");
    expect(loadSatelliteProduct(stubStorage({ "radar.satelliteProduct": "cloudless" }))).toBe("gibs");
    expect(loadSatelliteProduct(stubStorage())).toBe("gibs");
    expect(loadSatelliteProduct(throwingStorage())).toBe("gibs");
  });
  it("save writes only known products; throwing storage survives", () => {
    const s = stubStorage();
    saveSatelliteProduct("gibs-aqua", s);
    expect(s.map.get("radar.satelliteProduct")).toBe("gibs-aqua");
    saveSatelliteProduct("banana" as never, s);
    expect(s.map.get("radar.satelliteProduct")).toBe("gibs-aqua");
    expect(() => saveSatelliteProduct("gibs-noaa20", throwingStorage())).not.toThrow();
  });
});

// The patchwork family, owned by basemap-cfg (task 8 fix round): the surfaces
// that gate on it (settings/quicksettings syncPatchStale) consult this
// predicate instead of re-spelling the pair inline.
describe("isPatchChoice", () => {
  it("covers the two patch views and nothing else", () => {
    for (const c of ["patch-latest", "patch-best"] as const) expect(isPatchChoice(c)).toBe(true);
    for (const c of ["carto", "openfreemap", "gibs", "cloudless", "esri", "usgs", null] as const) {
      expect(isPatchChoice(c)).toBe(false);
    }
  });
});
