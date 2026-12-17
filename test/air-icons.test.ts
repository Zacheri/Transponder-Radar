import { describe, it, expect } from "vitest";
import { resolveAirIcon, normalizeModel } from "../server/icons.js";
import { isPackIconName, type AirKind } from "../shared/craft.js";
import { airframeFor } from "../shared/airframes.js";

const air = (
  kind: AirKind,
  over: { callsign?: string; faaModel?: string | null; faaMfr?: string | null } = {},
) => resolveAirIcon({ kind, ...over });

describe("resolveAirIcon — military callsign table", () => {
  const mil = (callsign?: string) => air("military", { callsign });

  it.each([
    ["KC135", "af:R135"], ["KC10", "af:KC10"], ["KC46", "af:KC46"], ["KCTC", "af:R135"],
    ["CH47", "af:milheli"], ["CH53", "af:milheli"], ["UH60", "af:H60"], ["UH6", "af:H60"],
    ["MH60", "af:H60"], ["SH60", "af:H60"], ["H60", "af:H60"], ["AH64", "af:H64"],
    ["BLACKHAWK", "af:H60"],
    ["A10", "af:A10"],
    ["C130", "af:C130"], ["C17", "af:C17"], ["C5", "af:C5"], ["C21", "af:B737"],
    ["A400M", "af:A400"], ["VC25", "af:B748"], ["C40", "af:B737"],
    ["RC135", "af:R135"], ["EP3", "af:P3"], ["E3", "af:E3TF"], ["P3", "af:P3"], ["U2", "af:U2"],
    ["TACAMO", "af:B703"], ["AWACS", "af:E3TF"], ["GRIFIN", "af:isr"], ["REAPER", "af:isr"],
    ["MQ9", "af:isr"], ["RQ4", "af:Q4"],
    ["F15", "af:F15"], ["F16", "af:F16"], ["F18", "af:F18S"], ["F22", "af:F22"], ["F35", "af:F35"],
  ])("callsign %s → %s", (callsign, icon) => {
    expect(mil(callsign)).toBe(icon);
  });

  it("prefix tokens: E3G → isr, P3C → isr, U2S → isr", () => {
    expect(mil("E3G")).toBe("af:E3TF");
    expect(mil("P3C")).toBe("af:P3");
    expect(mil("U2S")).toBe("af:U2");
  });

  it("word anchors: C172, C550, F162 do not match their prefixes", () => {
    expect(mil("C172")).toBe("af:fighter"); // C17 anchor fails → fallback
    expect(mil("C550")).toBe("af:fighter"); // C5 anchor fails → fallback
    expect(mil("F162")).toBe("af:F16"); // F162 DOES match the F16 rule (\bF16\w*\b) → that rule's designator
  });

  it("squadron names do not map: EAGLE, RAPTOR, TIGER, BANDIT → fighter fallback", () => {
    for (const cs of ["EAGLE", "RAPTOR", "TIGER", "BANDIT"]) expect(mil(cs)).toBe("af:fighter");
  });

  it("no callsign / SPI → fighter fallback", () => {
    expect(mil()).toBe("af:fighter");
    expect(mil("")).toBe("af:fighter");
  });

  it("military kind ignores FAA data", () => {
    expect(air("military", { callsign: "F16", faaModel: "737-8DR", faaMfr: "BOEING" })).toBe("af:F16");
  });
});

describe("resolveAirIcon — FAA model table (minimum coverage)", () => {
  const civ = (model: string, mfr?: string, kind: "commercial" | "business" | "general" = "general") =>
    air(kind, { faaModel: model, faaMfr: mfr ?? null });

  it("normalizes model text (case, spaces, hyphens)", () => {
    expect(normalizeModel("737-8DR")).toBe("7378DR");
    expect(normalizeModel("ATR 72-212A")).toBe("ATR72212A");
    expect(normalizeModel("FALCON XP")).toBe("FALCONXP");
    expect(normalizeModel(null)).toBe("");
  });

  it.each([
    // narrowbody
    ["737-8DR", "BOEING", "af:B738"],
    ["737-9", "BOEING", "af:B739"],
    ["737-8200", "BOEING", "af:B38M"],
    ["757-300", "BOEING", "af:B753"],
    ["B717-200", "BOEING", "af:narrowbody"],
    ["A320-214", "AIRBUS", "af:A320"],
    ["A321-271NX", "AIRBUS", "af:A21N"],
    ["A319-112", "AIRBUS INDUSTRIE", "af:A319"],
    ["E175", "EMBRAER", "af:E170"],
    ["E190", "EMBRAER", "af:E190"],
    ["EMB-145LR", "EMBRAER", "af:E35L"],
    ["EMB-190", "EMBRAER", "af:E190"],
    ["CRJ700", "BOMBARDIER INC", "af:narrowbody"],
    ["MD-88", "MCDONNELL DOUGLAS CORPORATION", "af:MD8"],
    ["MD-90-30", "MCDONNELL DOUGLAS", "af:MD8"],
    ["DC9-15", "DOUGLAS", "af:narrowbody"],
    ["146-200", "BRITISH AEROSPACE", "af:narrowbody"],
    ["F100", "FOKKER", "af:narrowbody"],
    ["F70", "FOKKER", "af:narrowbody"],
    ["F28F", "FOKKER", "af:F28"],
    ["SAAB 340B", "SAAB AB", "af:SF34"],
    // widebody
    ["747-428", "BOEING", "af:B744"],
    ["747-8ZV", "BOEING", "af:B748"],
    ["767-300F", "BOEING", "af:B763"],
    ["777-35RER", "BOEING", "af:B77W"],
    ["787-8", "BOEING", "af:B788"],
    ["A330-941", "AIRBUS", "af:A339"],
    ["A330-302", "AIRBUS", "af:A333"],
    ["A380-841", "AIRBUS S A S", "af:A388"],
    ["MD-11F", "MCDONNELL DOUGLAS", "af:MD11"],
    ["IL-96-300", "ILYUSHIN", "af:widebody"],
    // turboprop
    ["ATR72-212A", "AEROSPATIALE", "af:AT75"],
    ["ATR 72-212", "ATR", "af:AT75"],
    ["ATR42-500", "AEROSPATIALE/ATR", "af:AT45"],
    ["DHC-8-400", "DEHAVILLAND", "af:DH8D"],
    ["DHC-6-300", "VIKING AIR", "af:TWEN"],
    ["TWIN OTTER", "HANGAR 9", "af:turboprop"],
    ["208B", "CESSNA", "af:F406"],
    ["PC-12/47E", "PILATUS AIRCRAFT LTD", "af:PC12"],
    ["SAAB 2000", "SAAB-SCANIA AB", "af:turboprop"],
    ["B200GT", "BEECH", "af:B200"],
    ["B350", "BEECH", "af:B350"],
    ["F27", "FOKKER", "af:turboprop"],
    ["F27M", "FAIRCHILD", "af:turboprop"],
    // bizjet
    ["G150", "GULFSTREAM AEROSPACE", "af:bizjet"],
    ["G650", "GULFSTREAM AEROSPACE", "af:GLF6"],
    ["G280", "GULFSTREAM", "af:bizjet"],
    ["C550", "CESSNA", "af:bizjet"],
    ["C680", "CESSNA", "af:bizjet"],
    ["CJ1", null, "af:bizjet"],
    ["CJ-6A", null, "af:bizjet"],
    ["CL600-1A11", "CANADAIR LTD", "af:bizjet"],
    ["FALCON XP", "DASSAULT AVIATION", "af:bizjet"],
    ["FALCON 50", "DASSAULT", "af:bizjet"],
    ["F50", "DASSAULT", "af:bizjet"],
    ["F7X", "DASSAULT", "af:FA7X"],
    ["F70", "DASSAULT AVIATION", "af:bizjet"],
    ["MD-311", "DASSAULT", "af:bizjet"],
    ["L420", "LEARJET INC", "af:bizjet"],
    ["LJ-200-1A10", "LEARJET INC", "af:bizjet"],
    ["P28A", "PIPER", "af:bizjet"],
    ["HAWKER 800XP", "HAWKER BEECHCRAFT CORP", "af:bizjet"],
    ["HAWKER 900XP", "RAYTHEON", "af:bizjet"],
    ["HAWK 800XP", "HAWKER BEECHCRAFT CORP", "af:bizjet"],
    // heli
    ["R44", "ROBINSON HELICOPTER", "af:R44"],
    ["R44 II", "ROBINSON HELICOPTER COMPANY", "af:R44"],
    ["R22", "ROBINSON", "af:heli"],
    ["K120", null, "af:heli"],
    ["B206", "BELL", "af:heli"],
    ["EC130", "AIRBUS HELICOPTERS", "af:heli"],
    ["H135", "AIRBUS HELICOPTERS SAS", "af:EC35"],
    ["280FX", "ENSTROM", "af:heli"],
    ["F28F", "ENSTROM HELICOPTER CORP", "af:heli"],
    // bizheli
    ["R66", "ROBINSON HELICOPTER CO", "af:bizheli"],
    ["B407", "BELL", "af:bizheli"],
    ["AW139", "AGUSTA", "af:A139"],
    ["S76", "SIKORSKY", "af:bizheli"],
    ["S202", "SIKORSKY", "af:bizheli"],
    ["S300", "SIKORSKY", "af:bizheli"],
    // piston
    ["172S", "CESSNA", "af:C172"],
    ["172", "CESSNA", "af:C172"],
    ["182T", "CESSNA", "af:C182"],
    ["206", "CESSNA", "af:C206"],
    ["310", "CESSNA", "af:C310"],
    ["B35", "BEECH", "af:B35"],
    ["B58", "BEECH", "af:piston"],
    ["PA-28-181", "PIPER", "af:PA28"],
    ["DA40 D", "DIAMOND AIRCRAFT IND GMBH", "af:piston"],
    ["SR22", null, "af:SR22"],
    ["SR22T", null, "af:SR22"],
    ["L410", "LET", "af:piston"],
    ["ASK 21", "SCHLEICHER", "af:piston"],
    ["S7", "RANS", "af:piston"],
    ["Q200", "QUICKSILVER", "af:piston"],
  ])("%s (%s) → %s", (model, mfr, icon) => {
    expect(civ(model, mfr ?? undefined)).toBe(icon);
  });

  it("military heli models resolve by model only (operator MFRs in real data)", () => {
    expect(civ("UH-60A", "AAR AIRLIFT GROUP INC")).toBe("af:H60");
    expect(civ("CH-47D", "MCDONNELL DOUGLAS")).toBe("af:milheli");
    expect(civ("AH-64", "BOEING")).toBe("af:H64");
  });
});

describe("resolveAirIcon — disambiguation traps", () => {
  const civ = (model: string, mfr?: string) =>
    resolveAirIcon({ kind: "general", faaModel: model, faaMfr: mfr ?? null });
  const biz = (model: string, mfr?: string) =>
    resolveAirIcon({ kind: "business", faaModel: model, faaMfr: mfr ?? null });

  it("F70: DASSAULT → bizjet, FOKKER → narrowbody, no mfr → bizjet", () => {
    expect(civ("F70", "DASSAULT")).toBe("af:bizjet");
    expect(civ("F70", "FOKKER")).toBe("af:narrowbody");
    expect(civ("F70")).toBe("af:bizjet");
  });

  it("S-prefix: mfr decides; no mfr → kind fallback", () => {
    expect(civ("S202", "SIKORSKY")).toBe("af:bizheli");
    expect(civ("S200", "SAAB")).toBe("af:turboprop");
    expect(civ("S200", "SIPA")).toBe("af:turboprop");
    expect(civ("S7", "RANS")).toBe("af:piston");
    expect(civ("S7")).toBe("af:piston"); // general kind fallback
    expect(biz("S7")).toBe("af:bizjet"); // business kind fallback
  });

  it("F28F: FOKKER → narrowbody (jet), ENSTROM → heli (Enstrom 28F)", () => {
    expect(civ("F28F", "FOKKER")).toBe("af:F28");
    expect(civ("F28F", "ENSTROM HELICOPTER CORP")).toBe("af:heli");
  });

  it("FALCON: DASSAULT → bizjet; FALCONAR (no DASSAULT mfr) → kind fallback", () => {
    expect(civ("FALCON XP", "DASSAULT AVIATION")).toBe("af:bizjet");
    expect(civ("FALCONAR F-12")).toBe("af:piston");
    expect(biz("FALCONAR F-12")).toBe("af:bizjet");
  });

  it("HAWK: HAWKER BEECHCRAFT/RAYTHEON → bizjet; CGS AVIATION glider → fallback", () => {
    expect(civ("HAWKER 800XP", "HAWKER BEECHCRAFT CORP")).toBe("af:bizjet");
    expect(civ("HAWKER 900XP", "RAYTHEON")).toBe("af:bizjet");
    expect(civ("HAWK ARROW II", "CGS AVIATION")).toBe("af:piston");
    expect(biz("HAWK", "CGS AVIATION")).toBe("af:bizjet");
  });

  it("L410 → piston; L420/LJ (LEARJET mfr) → bizjet; LJ with person mfr → fallback", () => {
    expect(civ("L410", "LET")).toBe("af:piston");
    expect(biz("L420", "LEARJET INC")).toBe("af:bizjet");
    expect(civ("LJ-3", "DART ROBERT G")).toBe("af:piston");
  });

  it("B35 (Bonanza) → piston; B350 (King Air) → turboprop", () => {
    expect(civ("B35", "BEECH")).toBe("af:B35");
    expect(civ("B350", "BEECH")).toBe("af:B350");
  });

  it("Cessna numbers without C prefix: 172S → piston, 208B → turboprop, CJ1 → bizjet", () => {
    expect(civ("172S", "CESSNA")).toBe("af:C172");
    expect(civ("208B", "CESSNA")).toBe("af:F406");
    expect(civ("CJ1")).toBe("af:bizjet");
  });

  it("K120 → heli; K1200 (KIWI) → no match → kind fallback", () => {
    expect(civ("K120", "KAISER")).toBe("af:heli");
    expect(civ("K1200", "KIWI TECHNOLOGIES INC")).toBe("af:piston");
    expect(biz("K1200", "KIWI TECHNOLOGIES INC")).toBe("af:bizjet");
  });
});

describe("resolveAirIcon — fallbacks and output shape", () => {
  it("unknown model → kind fallback", () => {
    expect(resolveAirIcon({ kind: "commercial", faaModel: "XYZZY", faaMfr: "ACME" })).toBe("af:narrowbody");
    expect(resolveAirIcon({ kind: "business", faaModel: "XYZZY" })).toBe("af:bizjet");
    expect(resolveAirIcon({ kind: "general", faaModel: "XYZZY" })).toBe("af:piston");
    expect(resolveAirIcon({ kind: "military", faaModel: "XYZZY" })).toBe("af:fighter");
  });

  it("no model at all → kind fallback", () => {
    expect(resolveAirIcon({ kind: "commercial", callsign: "DAL539" })).toBe("af:narrowbody");
    expect(resolveAirIcon({ kind: "general" })).toBe("af:piston");
  });

  it("never emits a name the procedural renderer cannot draw", () => {
    for (const kind of ["commercial", "business", "military", "general"] as const) {
      for (const model of [null, "", "XYZZY", "F70", "S7", "K1200"]) {
        for (const mfr of [null, "BOEING", "FOKKER"]) {
          const icon = resolveAirIcon({ kind, faaModel: model, faaMfr: mfr });
          expect(icon.startsWith("af:"), icon).toBe(true);
          expect(airframeFor(icon.slice(3)), icon).not.toBeNull();
        }
      }
    }
  });
});

describe("isPackIconName (legacy pack name registry, shared/craft.ts)", () => {
  it.each(["pw:B737", "rk:C130", "pd:E3"])("pack name %s → true", (name) => {
    expect(isPackIconName(name)).toBe(true);
  });

  it.each([
    "af:B737", // procedural name is not a pack name
    "narrowbody", // air family name
    "fighter", // air family name
    "cargo", // sea kind name
    "C130", // bare designator — no prefix
    "pw", // prefix without the colon
  ])("non-pack name %s → false", (name) => {
    expect(isPackIconName(name)).toBe(false);
  });
});
