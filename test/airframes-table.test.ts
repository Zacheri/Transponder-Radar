// The parametric airframe table: family templates and per-type entries must
// every one resolve through airframeFor to a spec that passes the shared
// validator (positive lengths, sane angles, rotor ⟺ heli family, empennage
// inside the airframe). The generator (test/airframes-gen.test.ts) trusts
// this gate — nothing downstream may see a broken spec.
import { describe, expect, it } from "vitest";
import {
  AIRFRAME_FAMILIES,
  AIRFRAME_TABLE,
  FAMILY_TEMPLATES,
  TABLE_ALIASES,
  airframeFor,
  validateAirframeSpec,
  type AirframeSpec,
} from "../shared/airframes.js";
import { AIR_FAMILY_ICONS } from "../server/icons.js";
import { CIVIL_RULES, MILITARY_RULES } from "../server/icon-tables.js";

const HELI_FAMILIES = new Set(["bizheli", "heli", "milheli"]);

const specs = (): Array<[string, AirframeSpec]> => [
  ...AIRFRAME_FAMILIES.map((f) => [f, FAMILY_TEMPLATES[f]] as [string, AirframeSpec]),
  ...Object.keys(AIRFRAME_TABLE).map(
    (k) => [k, airframeFor(k)!] as [string, AirframeSpec],
  ),
];

describe("airframe family registry", () => {
  it("the 13 families live in shared and server re-exports them value-identically", () => {
    expect(AIRFRAME_FAMILIES).toHaveLength(13);
    expect([...AIR_FAMILY_ICONS]).toEqual([...AIRFRAME_FAMILIES]);
  });

  it("every family template exists, names its family, and validates", () => {
    for (const family of AIRFRAME_FAMILIES) {
      const tpl = FAMILY_TEMPLATES[family];
      expect(tpl, `template for ${family}`).toBeDefined();
      expect(tpl.family).toBe(family);
      expect(validateAirframeSpec(tpl), `template ${family}`).toBeNull();
    }
  });

  it("airframeResolves a family name to its template (defensive copy)", () => {
    for (const family of AIRFRAME_FAMILIES) {
      const got = airframeFor(family)!;
      expect(got).toEqual(FAMILY_TEMPLATES[family]);
      expect(got).not.toBe(FAMILY_TEMPLATES[family]);
      expect(got.wing).not.toBe(FAMILY_TEMPLATES[family].wing);
    }
  });

  it("airframeFor resolves unknown names to null", () => {
    expect(airframeFor("NOPE")).toBeNull();
    expect(airframeFor("")).toBeNull();
    expect(airframeFor("b738")).toBeNull(); // keys are exact designators
    expect(airframeFor("pw:B737")).toBeNull(); // pack prefixes are stripped upstream
  });
});

describe("airframe table entries", () => {
  it("seeds at least 24 types, none shadowing a family name", () => {
    const keys = Object.keys(AIRFRAME_TABLE);
    expect(keys.length).toBeGreaterThanOrEqual(24);
    for (const key of keys) {
      expect(key).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect((AIRFRAME_FAMILIES as readonly string[]).includes(key), `${key} shadows a family`).toBe(false);
    }
  });

  it("every entry resolves and validates", () => {
    for (const key of Object.keys(AIRFRAME_TABLE)) {
      const entry = AIRFRAME_TABLE[key]!;
      expect((AIRFRAME_FAMILIES as readonly string[]).includes(entry.family), `${key} family`).toBe(true);
      expect(entry.note.length, `${key} note`).toBeGreaterThan(5);
      const merged = airframeFor(key);
      expect(merged, `airframeFor(${key})`).not.toBeNull();
      expect(validateAirframeSpec(merged!), `${key} merged spec`).toBeNull();
    }
  });

  it("C172 entry pins its published wingspan into the merged spec", () => {
    const merged = airframeFor("C172")!;
    expect(AIRFRAME_TABLE.C172!.spanM).toBe(11.0); // Cessna 172S: 36 ft 1 in
    expect(merged.spanM).toBe(11.0);
    expect(merged.wing.spanM).toBe(11.0);
    expect(merged.lengthM).toBeCloseTo(8.28, 2);
    expect(merged.engines).toEqual({ count: 1, mount: "wing" });
  });

  it("B744 transports the 747-400 upper-deck height", () => {
    const merged = airframeFor("B744")!;
    expect(merged.family).toBe("transport");
    expect(merged.heightM).toBe(19.4);
    expect(merged.engines).toEqual({ count: 4, mount: "wing" });
  });

  it("the DC-10/MD-11 entries are wing twins plus a centerline tail aux", () => {
    for (const k of ["DC10", "MD11"]) {
      const merged = airframeFor(k)!;
      expect(merged.engines, k).toEqual({ count: 2, mount: "wing", tailAux: 1 });
      expect(merged.wing.mount, k).toBe("low");
      expect(merged.tail.tTail, k).toBe(false);
    }
  });

  it("RJ85 is a high-wing T-tail quad in wing pods, no tail aux", () => {
    const merged = airframeFor("RJ85")!;
    expect(merged.engines).toEqual({ count: 4, mount: "wing" });
    expect(merged.wing.mount).toBe("high");
    expect(merged.tail.tTail).toBe(true);
  });

  it("deep merge: an entry inherits untouched nested objects from its template", () => {
    // B77W gives top-level dims + wing + fin — the empennage comes from the widebody template.
    const b77w = airframeFor("B77W")!;
    expect(b77w.lengthM).toBe(73.9);
    expect(b77w.tail).toEqual(FAMILY_TEMPLATES.widebody.tail);
    expect(b77w.wing.spanM).toBe(b77w.spanM);
    // E3TF gives the rotodome and inherits the whole isr empennage.
    const e3 = airframeFor("E3TF")!;
    expect(e3.fin).toEqual(FAMILY_TEMPLATES.isr.fin);
    expect(e3.rotodome!.diameterM).toBeGreaterThan(8);
    expect(e3.tail).toEqual(FAMILY_TEMPLATES.isr.tail);
  });

  it("returned specs are defensive copies, not live table objects", () => {
    const merged = airframeFor("B738")!;
    merged.spanM = 1;
    merged.wing.dihedralDeg = 99;
    expect(airframeFor("B738")!.spanM).toBeCloseTo(35.8, 1);
    expect(validateAirframeSpec(airframeFor("B738")!)).toBeNull();
  });

  it("rotor is present exactly on the heli families", () => {
    for (const [name, spec] of specs()) {
      const heli = HELI_FAMILIES.has(spec.family);
      expect(heli, `${name} family vs rotor`).toBe(spec.rotor !== undefined);
      if (heli) {
        expect(spec.rotor!.diameterM).toBeGreaterThan(0);
        expect(spec.rotor!.count).toBeGreaterThanOrEqual(1);
        expect(spec.wing.spanM, `${name} rotorcraft carries no wing span`).toBe(0);
      }
    }
  });

  it("wing mount follows the ruled posture of each seed type", () => {
    for (const k of ["A320", "B738", "F16", "E145"]) {
      expect(airframeFor(k)!.wing.mount, k).toBe("low");
    }
    for (const k of ["C130H", "DH8D", "C208", "B350"]) {
      expect(airframeFor(k)!.wing.mount, k).toBe("high");
    }
  });

  it("jetliner families resolve to a low wing through the merge", () => {
    for (const k of Object.keys(AIRFRAME_TABLE)) {
      if (!["narrowbody", "widebody", "regionaljet"].includes(AIRFRAME_TABLE[k]!.family)) continue;
      if (k === "RJ85") continue; // the high-wing regional quad is the exception
      if (k === "SGUP" || k === "IL76") continue; // high-wing widebody cargo types, not jetliners
      expect(airframeFor(k)!.wing.mount, k).toBe("low");
    }
  });

  it("engine counts: every batch-B entry names the true count", () => {
    const counts: Record<string, number> = {
      DH8B: 2, DH8C: 2, DH8D: 2, B190: 2, B200: 2, AT45: 2, AT75: 2, TWEN: 2,
      F406: 2, D228: 1, D328: 2, A748: 2, SF34: 2, AN24: 2, AN26: 2, AN28: 2,
      C295: 2, P8: 2, KC2: 2, AN12: 4, IL76: 4, A400: 4, C5: 4, C17: 4,
      P1: 4, P3: 4, E8: 4, B703: 4, SGUP: 4, PC6T: 1, PC9: 1, PC12: 1, U2: 1, Q4: 1,
    };
    for (const [k, n] of Object.entries(counts)) expect.soft(airframeFor(k)!.engines.count, k).toBe(n);
  });

  it("engine counts: every GA piston and light-jet entry names the true count", () => {
    const counts: Record<string, number> = {
      C150: 1, C182: 1, C206: 1, C210: 1, PA22: 1, PA24: 1, P32T: 1, PA46: 1,
      BE36: 1, B35: 1, BL8: 1, ST75: 1, M20: 1, MUSK: 1, SR22: 1, RV9: 1, E300: 1, SONX: 1,
      C310: 2, C402: 2, C441: 2, PA30: 2, PA31: 2, PA44: 2, D55: 2, DC3: 2, DO28: 2, BN2P: 2,
      P68: 2, DA42: 2, AC90: 2,
      SF25: 1,
      C25B: 2, C560: 2, C750: 2, LJ35: 2, GIV: 2, P180: 2, FA7X: 2,
    };
    for (const [k, n] of Object.entries(counts)) expect.soft(airframeFor(k)!.engines.count, k).toBe(n);
    expect(airframeFor("FA7X")!.engines.tailAux).toBe(1); // center S-duct + rear-fuselage pair
  });

  it("tail config and wing posture: each batch C1 entry sits where the airframe sits", () => {
    // T-tail truth per Jane's/SKYbrary: Learjets and Citations are T-tails;
    // the Falcon 7X and P.180 are conventional; the Falke is mid-set
    // conventional.
    const tTail: Record<string, boolean> = {
      LJ35: true, FA7X: false, C750: true, C560: true, C25B: true, GIV: true,
      P180: false, SF25: false, DC3: false,
    };
    for (const [k, t] of Object.entries(tTail)) expect.soft(airframeFor(k)!.tail.tTail, `${k} T-tail`).toBe(t);
    // AC90 (Aero Commander 500/690) is a LOW-wing twin; the Cessna singles
    // and the strut-braced classics are high; the rest of the batch is low.
    const mount: Record<string, string> = {
      PA22: "high", BL8: "high", DO27: "high", DO28: "high", BN2P: "high",
      C150: "high", C182: "high", C206: "high", C210: "high", AC90: "low",
      DC3: "low", B35: "low", BE36: "low", D55: "low", MUSK: "low", M20: "low",
      C310: "low", C402: "low", C441: "low", PA24: "low", PA30: "low",
      PA31: "low", P32T: "low", PA44: "low", PA46: "low", SR22: "low",
      RV9: "low", SONX: "low", E300: "low", ST75: "high", SF25: "low",
      DA42: "low", P68: "low", C25B: "low", C560: "low", C750: "low",
      LJ35: "low", GIV: "low", FA7X: "low", P180: "high",
    };
    for (const [k, w] of Object.entries(mount)) expect.soft(airframeFor(k)!.wing.mount, `${k} wing mount`).toBe(w);
    // Envelopes that must match the published sheets.
    const dims: Record<string, [number, number, number]> = {
      PA22: [10.92, 7.29, 2.03], C210: [10.96, 8.58, 2.94], MUSK: [9.98, 7.82, 2.51],
      C150: [10.01, 6.58, 2.59], B35: [10.21, 7.95, 2.62],
    };
    for (const [k, d] of Object.entries(dims)) {
      const s = airframeFor(k)!;
      expect.soft([s.spanM, s.lengthM, s.heightM], `${k} envelope`).toEqual(d);
    }
    // The 7X's engines are a rear-fuselage pair plus the S-duct, not pods;
    // the Citation 500-family JT15Ds sit on the aft fuselage (clean wing);
    // piston singles take the generator's nose-tractor station.
    const engMount: Record<string, string> = { FA7X: "tail", C560: "fuselage", AC90: "wing", SF25: "wing" };
    for (const [k, m] of Object.entries(engMount)) expect.soft(airframeFor(k)!.engines.mount, `${k} engine mount`).toBe(m);
    // Family and geometry facts the review round chased.
    expect.soft(airframeFor("C441")!.family, "C441 family").toBe("turboprop");
    expect.soft(airframeFor("C560")!.wing.sweepDeg, "C560 sweep").toBe(0);
    // The Cherokee Six is dead resolver data — the Saratoga entry carries it.
    expect.soft(airframeFor("PA32"), "PA32 is not resolver-emitted").toBeNull();
  });

  it("turboprop empennage: the 328 and 1900 are T-tails; the ATRs, Dash 8s and An-24s are conventional", () => {
    for (const k of ["D328", "B190"]) expect(airframeFor(k)!.tail.tTail, k).toBe(true);
    for (const k of ["AT45", "AT75", "DH8B", "DH8C", "A748", "AN24", "B200"]) expect(airframeFor(k)!.tail.tTail, k).toBe(false);
  });

  it("heavy transports stand high-wing T-tailed; C-17 and An-28 are single-fin", () => {
    for (const k of ["C5", "C17", "IL76", "A400"]) {
      const m = airframeFor(k)!;
      expect(m.wing.mount, k).toBe("high");
      expect(m.tail.tTail, k).toBe(true);
    }
    expect(airframeFor("C17")!.fin.count).toBe(1);
    expect(airframeFor("AN28")!.fin.count).toBe(1);
    expect(airframeFor("AN28")!.tail.tTail).toBe(false);
  });

  it("vision-pass posture fixes: the MD-80 family is a T-tail; the Dornier 228's single engine rides the wing", () => {
    expect.soft(airframeFor("MD8")!.tail.tTail, "MD8 T-tail").toBe(true);
    const d228 = airframeFor("D228")!;
    expect.soft(d228.engines.count, "D228 engine count").toBe(1);
    expect.soft(d228.engines.mount, "D228 engine mount").toBe("wing");
  });

  it("mission entries: E-8 rides the 707 dims under a rotodome, Q4 is extreme-aspect", () => {
    expect(airframeFor("E8")!.rotodome!.diameterM).toBeGreaterThan(6);
    expect(airframeFor("E8")!.lengthM).toBe(airframeFor("B703")!.lengthM);
    const q4 = airframeFor("Q4")!;
    expect(q4.spanM / q4.lengthM).toBeGreaterThan(2.5);
    expect(q4.engines.count).toBe(1);
  });

  it("the A-10 carries a mirrored fin pair under a conventional tailplane", () => {
    const a10 = airframeFor("A10")!;
    expect(a10.fin.count).toBe(2);
    expect(a10.tail.tTail).toBe(false);
  });

  it("batch D rotorcraft: rotor present, heli-class family, published rotor diameters", () => {
    const rotors: Record<string, number> = {
      A109: 11.0, A119: 10.83, A139: 13.79, A169: 12.12, AS65: 11.94,
      B214: 15.24, B412: 14.02, EC20: 10.0, EC35: 10.2, EC45: 11.0,
      LYNX: 12.8, MI24: 17.3, NH90: 16.3, S61: 18.9, UH1: 14.63,
    };
    for (const [k, d] of Object.entries(rotors)) {
      const s = airframeFor(k)!;
      expect.soft(s.rotor?.diameterM, `${k} rotor diameter`).toBe(d);
      expect(["bizheli", "heli", "milheli"], `${k} heli-class family`).toContain(s.family);
    }
  });

  it("batch D fixed-wings: true engine counts and mounts", () => {
    const eng: Record<string, [number, string]> = {
      A37: [2, "fuselage"], "B1 fast": [4, "wing"], B29: [4, "wing"], B52: [4, "wing"],
      F15: [2, "fuselage"], F18S: [2, "fuselage"], F22: [2, "fuselage"], F35: [1, "fuselage"],
      F5: [2, "fuselage"], HAWK: [1, "fuselage"], HUNT: [1, "fuselage"], SB39: [1, "fuselage"],
      T38: [2, "fuselage"], "TOR fast": [2, "fuselage"],
    };
    for (const [k, [n, m]] of Object.entries(eng)) {
      expect.soft(airframeFor(k)!.engines.count, `${k} engine count`).toBe(n);
      expect.soft(airframeFor(k)!.engines.mount, `${k} engine mount`).toBe(m);
    }
  });

  it("batch D empennage: T-tail and fin truth per type", () => {
    expect.soft(airframeFor("A37")!.tail.tTail, "A-37 T-tail").toBe(true);
    expect.soft(airframeFor("B1 fast")!.tail.tTail, "B-1B cruciform, not T-tail").toBe(false);
    expect.soft(airframeFor("B1 fast")!.tail.mount, "B-1B high stabilators").toBe("high");
    for (const k of ["B29", "B52", "F15", "F18S", "F22", "F35", "F5", "HAWK", "HUNT", "SB39", "T38", "TOR fast"]) {
      expect.soft(airframeFor(k)!.tail.tTail, `${k} conventional tail`).toBe(false);
    }
    for (const k of ["F15", "F18S", "F22", "F35"]) {
      expect.soft(airframeFor(k)!.fin.count, `${k} canted twin fins`).toBe(2);
    }
    for (const k of ["A37", "B1 fast", "B29", "B52", "F5", "HAWK", "HUNT", "SB39", "T38", "TOR fast"]) {
      expect.soft(airframeFor(k)!.fin.count, `${k} single fin`).toBe(1);
    }
  });

  it("batch D wing posture: bombers and trainers sit where the wing sits", () => {
    const mount: Record<string, string> = {
      B29: "low", B52: "high", "B1 fast": "mid", A37: "low", HAWK: "low", HUNT: "low",
    };
    for (const [k, w] of Object.entries(mount)) {
      expect.soft(airframeFor(k)!.wing.mount, `${k} wing mount`).toBe(w);
    }
  });

  it("batch D envelopes: span/length/height match the published sheets", () => {
    const dims: Record<string, [number, number, number]> = {
      A109: [11.0, 13.04, 3.5], A119: [10.83, 12.92, 3.6], A139: [13.79, 16.66, 4.98],
      A169: [12.12, 14.65, 4.5], AS65: [11.94, 13.73, 4.06], B214: [15.24, 18.35, 3.91],
      B412: [14.02, 17.09, 4.57], EC20: [10.0, 11.52, 3.4], EC35: [10.2, 12.16, 3.51],
      EC45: [11.0, 13.54, 3.45], S61: [18.9, 22.2, 5.32], UH1: [14.63, 17.62, 4.41],
      LYNX: [12.8, 15.24, 3.73], MI24: [17.3, 21.35, 3.97], NH90: [16.3, 19.56, 5.31],
      A37: [10.93, 8.61, 2.7], "B1 fast": [41.76, 44.5, 10.36], B29: [43.05, 30.18, 8.46],
      B52: [56.39, 48.5, 12.4], F15: [13.05, 19.43, 5.64], F18S: [13.62, 18.31, 4.88],
      F22: [13.56, 18.92, 5.08], F35: [10.67, 15.67, 4.39], F5: [8.13, 14.38, 4.08],
      HAWK: [9.94, 12.43, 3.98], HUNT: [10.26, 13.98, 4.01], SB39: [8.4, 14.9, 4.5],
      T38: [7.7, 14.13, 3.92], "TOR fast": [13.91, 16.72, 5.95],
    };
    for (const [k, d] of Object.entries(dims)) {
      const s = airframeFor(k)!;
      expect.soft([s.spanM, s.lengthM, s.heightM], `${k} envelope`).toEqual(d);
    }
  });

  it("every entry note admits its estimated geometry", () => {
    for (const [k, entry] of Object.entries(AIRFRAME_TABLE)) {
      expect(entry.note, k).toMatch(/estimated from photos|approximated/);
    }
    expect(AIRFRAME_TABLE.E3TF!.note).toMatch(/approximated/);
  });

  it("rotodome is the isr family's own marker", () => {
    const e3 = airframeFor("E3TF")!;
    expect(e3.rotodome!.diameterM).toBeCloseTo(9.1, 0);
    expect(e3.fin).toEqual(FAMILY_TEMPLATES.isr.fin);
    expect(e3.tail).toEqual(FAMILY_TEMPLATES.isr.tail);
  });

  it("every merged spec keeps its span, engine and rotor self-consistent", () => {
    for (const [name, spec] of specs()) {
      if (spec.rotor) expect(spec.spanM, `${name} span = rotor diameter`).toBe(spec.rotor.diameterM);
      else expect(spec.wing.spanM, `${name} wing span = span`).toBe(spec.spanM);
      if (spec.engines.count === 1) {
        expect(["wing", "fuselage"], `${name} single-pod mount`).toContain(spec.engines.mount);
      }
    }
  });
});

describe("validateAirframeSpec rejects broken specs", () => {
  const base = (): AirframeSpec => structuredClone(FAMILY_TEMPLATES.narrowbody);

  const rejects = (mutate: (s: AirframeSpec) => void, label: string) => {
    it(label, () => {
      const s = base();
      mutate(s);
      expect(validateAirframeSpec(s)).not.toBeNull();
    });
  };

  rejects((s) => {
    s.spanM = Number.NaN;
  }, "non-finite length");
  rejects((s) => {
    s.lengthM = 0;
  }, "zero length");
  rejects((s) => {
    s.heightM = -1;
  }, "negative height");
  rejects((s) => {
    s.engines.count = 3;
    s.engines.mount = "tail";
  }, "odd pod count off the centerline");
  rejects((s) => {
    s.engines.count = 1;
    s.engines.mount = "tail";
  }, "single pod on the paired tail mount");
  rejects((s) => {
    s.family = "heli";
    s.wing.spanM = 0;
    s.rotor = { diameterM: s.spanM, count: 1 };
    s.engines.tailAux = 1;
  }, "tail aux on a rotorcraft");
  rejects((s) => {
    s.engines.count = 4;
    s.engines.tailAux = 1;
  }, "engine total above 4");
  rejects((s) => {
    s.engines.tailAux = 2;
  }, "two centerline tail-duct engines");
  rejects((s) => {
    s.engines.tailAux = -1;
  }, "negative tail aux");
  rejects((s) => {
    s.engines.tailAux = 1.5;
  }, "fractional tail aux");
  rejects((s) => {
    s.rotor = { diameterM: 12, count: 1 };
  }, "rotor on a fixed-wing family");
  rejects((s) => {
    s.wing.spanM = 0;
  }, "fixed-wing spec without a wing");
  rejects((s) => {
    s.tail.sweepDeg = 45;
    s.tail.chordM = 8;
    s.tail.posAft = 0.95;
  }, "empennage sweeping past the tail tip");
  rejects((s) => {
    s.wing.sweepDeg = 95;
  }, "sweep angle outside the plausible range");
  rejects((s) => {
    (s.wing as { mount?: string }).mount = "upper";
  }, "wing mount outside high|mid|low");
  rejects((s) => {
    (s.tail as { mount?: string }).mount = "top";
  }, "tail mount outside high|mid|low");
  rejects((s) => {
    (s.fin as { count?: number }).count = 3;
  }, "fin count outside 1|2");
  rejects((s) => {
    (s as { rotodome?: unknown }).rotodome = { diameterM: 9 };
  }, "rotodome on a non-isr family");
  rejects((s) => {
    s.family = "milheli";
    s.wing.spanM = 0;
    s.rotor = { diameterM: s.spanM, count: 1 };
    (s as { rotodome?: unknown }).rotodome = { diameterM: 9 };
  }, "rotor and rotodome together");

  it("accepts a rotodome on an isr spec", () => {
    const s = base();
    s.family = "isr";
    s.rotodome = { diameterM: 9.1 };
    expect(validateAirframeSpec(s)).toBeNull();
  });

  it("accepts a trijet: paired wing pods plus one centerline tail aux", () => {
    const s = base();
    s.engines = { count: 2, mount: "wing", tailAux: 1 };
    expect(validateAirframeSpec(s)).toBeNull();
  });

  it("accepts high/mid/low mounts and a twin fin", () => {
    for (const mount of ["high", "mid", "low"] as const) {
      const w = base();
      w.wing.mount = mount;
      expect(validateAirframeSpec(w)).toBeNull();
      const t = base();
      t.tail.mount = mount;
      expect(validateAirframeSpec(t)).toBeNull();
    }
    const twin = base();
    twin.fin.count = 2;
    expect(validateAirframeSpec(twin)).toBeNull();
  });
});

// Every pack name the resolver can emit must resolve through airframeFor
// (entry, alias, or family template). This list carries only the names that
// stay out by ruling: V22 fast (a tiltrotor) and CH47 (a tandem rotor) carry
// planforms no fixed-wing or single-rotor spec can express, and ASK21 (a pure
// sailplane) fails the generator's engine floor — an invented engine would
// misstate the airframe, so the family fallback renders it. DC10, MD11 and
// RJ85 landed with the S-duct tail-aux engine rule.
export const MISSING_BY_DESIGN = new Set<string>(["ASK21", "CH47", "V22 fast"]);

const packNames = (): string[] => {
  const out = new Set<string>();
  for (const rule of [...CIVIL_RULES, ...MILITARY_RULES]) {
    if (rule.pack) out.add(rule.pack.replace(/^(pw|rk|pd):/, ""));
  }
  return [...out];
};

describe("resolver pack-name completeness", () => {
  it("every pack name not in MISSING_BY_DESIGN resolves via airframeFor", () => {
    const uncovered = packNames().filter((n) => !MISSING_BY_DESIGN.has(n) && airframeFor(n) === null);
    expect(uncovered).toEqual([]);
  });

  it("MISSING_BY_DESIGN names nothing already covered (the set only shrinks)", () => {
    const stale = [...MISSING_BY_DESIGN].filter((n) => airframeFor(n) !== null || n in TABLE_ALIASES);
    expect(stale).toEqual([]);
  });

  it("every alias targets a table entry and resolves identically", () => {
    for (const [alias, target] of Object.entries(TABLE_ALIASES)) {
      expect(AIRFRAME_TABLE[target], `alias ${alias} targets ${target}`).toBeDefined();
      expect(airframeFor(alias)).not.toBeNull();
      expect(airframeFor(alias)).toEqual(airframeFor(target));
    }
  });

  it("every rule family is a valid AirframeFamily", () => {
    for (const rule of [...CIVIL_RULES, ...MILITARY_RULES]) {
      expect(AIRFRAME_FAMILIES as readonly string[]).toContain(rule.family);
    }
  });
});
