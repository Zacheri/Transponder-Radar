import { describe, it, test, expect } from "vitest";
import { FAMILY_SVG_URLS, ICON_URLS, ICON_NAMES } from "../src/map/icon-urls.js";
import { AF_PREFIX, KINDS, KIND_FALLBACK_ICON, SEA_KINDS } from "../shared/craft.js";
import { resolveAirIcon, AIR_FAMILY_ICONS } from "../server/icons.js";
import { airframeFor } from "../shared/airframes.js";

describe("icon registry", () => {
  it("eager registry has exactly one icon per sea kind (10)", () => {
    expect(ICON_NAMES).toHaveLength(10);
    for (const name of SEA_KINDS) {
      expect(ICON_NAMES, `missing icon for ${name}`).toContain(name);
      expect(typeof ICON_URLS[name], `url for ${name}`).toBe("string");
      expect(ICON_URLS[name].length, `url for ${name}`).toBeGreaterThan(0);
    }
  });

  it("the family SVG emergency net covers all 13 air families", () => {
    expect(Object.keys(FAMILY_SVG_URLS)).toHaveLength(13);
    for (const fam of AIR_FAMILY_ICONS) {
      expect(typeof FAMILY_SVG_URLS[fam], `net svg for ${fam}`).toBe("string");
      expect(FAMILY_SVG_URLS[fam].length, `net url for ${fam}`).toBeGreaterThan(0);
    }
  });

  it("no image-name collision between air families and sea kinds", () => {
    const sea = new Set<string>(SEA_KINDS);
    for (const fam of AIR_FAMILY_ICONS) {
      expect(sea.has(fam), `${fam} collides with a sea kind`).toBe(false);
    }
  });

  it("every KIND_FALLBACK_ICON value has an emergency-net raster", () => {
    for (const v of Object.values(KIND_FALLBACK_ICON)) {
      expect(FAMILY_SVG_URLS, `fallback ${v} not in the net`).toHaveProperty(v);
    }
  });

  it("every KINDS[k].icon resolves through the registries (sea eager, air via the net)", () => {
    for (const k of Object.keys(KINDS) as (keyof typeof KINDS)[]) {
      const name = KINDS[k].icon;
      expect(ICON_URLS[name] ?? FAMILY_SVG_URLS[name], `KINDS[${k}].icon ${name} unregistered`).toBeTruthy();
    }
  });

  it("KINDS air icons equal their KIND_FALLBACK_ICON family", () => {
    for (const k of ["commercial", "business", "military", "general"] as const) {
      expect(KINDS[k].icon, `KINDS[${k}].icon`).toBe(KIND_FALLBACK_ICON[k]);
    }
  });

  it("old air-kind icon names are gone", () => {
    for (const old of ["commercial", "business", "military", "general"]) {
      expect(ICON_NAMES).not.toContain(old);
    }
  });
});

describe("resolver emits af: names", () => {
  test("military token emits af:<airframe key>, no pack set needed", () => {
    expect(resolveAirIcon({ kind: "military", callsign: "C130", faaModel: null, faaMfr: null })).toBe("af:C130");
    expect(resolveAirIcon({ kind: "military", callsign: "UH60A", faaModel: null, faaMfr: null })).toBe("af:H60");
    // E-3 Sentry: the table keys the TF33 variant (the old rk art name)
    expect(resolveAirIcon({ kind: "military", callsign: "E3", faaModel: null, faaMfr: null })).toBe("af:E3TF");
    expect(resolveAirIcon({ kind: "military", callsign: "AWACS", faaModel: null, faaMfr: null })).toBe("af:E3TF");
    expect(resolveAirIcon({ kind: "military", callsign: "AH64", faaModel: null, faaMfr: null })).toBe("af:H64");
  });

  test("military without callsign → af:fighter", () => {
    expect(resolveAirIcon({ kind: "military", callsign: null, faaModel: null, faaMfr: null })).toBe("af:fighter");
  });

  test("every emitted name is af:-namespaced and renders (spec or net family)", () => {
    const probes: Parameters<typeof resolveAirIcon>[0][] = [
      { kind: "commercial" },
      { kind: "business" },
      { kind: "general" },
      { kind: "military" },
      { kind: "military", callsign: "TACAMO" },
      { kind: "military", callsign: "C130" },
      { kind: "general", faaModel: "737-8DR", faaMfr: "BOEING" },
      { kind: "general", faaModel: "CH47", faaMfr: "BOEING" },
    ];
    for (const p of probes) {
      const icon = resolveAirIcon(p);
      expect(icon.startsWith(AF_PREFIX), JSON.stringify(p)).toBe(true);
      const key = icon.slice(AF_PREFIX.length);
      expect(airframeFor(key) ?? FAMILY_SVG_URLS[key] ?? null, `${icon} renders`).not.toBeNull();
    }
  });
});

describe("military table curation wiring (gap curation 2026-11-06, af: re-lock wave 25)", () => {
  const rows: Array<[callsign: string, expected: string]> = [
    // re-wired existing tokens
    // 2026-11-18 audit: CH53/MQ9 vetoes stay locked on family (no usable art)
    ["CH53", "af:milheli"],
    ["CH53E", "af:milheli"],
    ["REAPER", "af:isr"],
    ["MQ9", "af:isr"],
    ["TACAMO", "af:B703"], // E-6 = 707-300 airframe (707 top view; the rotodome is not drawable at icon size)
    ["KCTC", "af:R135"], // USN KC-135 variant — RC-135 art (same C-135 airframe)
    ["C21", "af:B737"], // C-21A = 737-700 derivative
    ["C40", "af:B737"], // C-40 = 737-based
    ["VC25", "af:B748"], // VC-25A = 747-8F airframe
    ["EP3E", "af:P3"], // EP-3E = P-3C airframe
    // new tokens
    ["B1", "af:B1 fast"],
    ["B1B", "af:B1 fast"],
    ["F5E", "af:F5"],
    ["T38", "af:T38"],
    ["LYNX", "af:LYNX"],
    ["HAWK", "af:HAWK"],
    ["TOR", "af:TOR fast"],
    ["TORNADO", "af:TOR fast"],
  ];

  for (const [cs, exp] of rows) {
    it(`${cs} → ${exp}`, () => {
      expect(resolveAirIcon({ kind: "military", callsign: cs, faaModel: null, faaMfr: null })).toBe(exp);
    });
  }

  it("vetoed/no-art tokens stay locked on their af: family", () => {
    expect(resolveAirIcon({ kind: "military", callsign: "CH53", faaModel: null, faaMfr: null })).toBe("af:milheli");
    expect(resolveAirIcon({ kind: "military", callsign: "REAPER", faaModel: null, faaMfr: null })).toBe("af:isr");
  });


  it("strict tokens: F5 has no rule, HAWKER ≠ HAWK (different airframe), TORCH ≠ TOR", () => {
    expect(resolveAirIcon({ kind: "military", callsign: "F5", faaModel: null, faaMfr: null })).toBe("af:fighter");
    expect(resolveAirIcon({ kind: "military", callsign: "HAWKER", faaModel: null, faaMfr: null })).toBe("af:fighter");
    expect(resolveAirIcon({ kind: "military", callsign: "TORCH", faaModel: null, faaMfr: null })).toBe("af:fighter");
  });
});

describe("civil resolver af: emission (curation lock)", () => {
  // [model, mfr, expected] — real FAA ACFTREF model strings (normalizeModel
  // applies: uppercase, spaces/hyphens stripped). expected = af:<airframe
  // key> for rules whose pack name the airframe table carries, af:<family>
  // for the no-spec controls. This table is the regression lock for the
  // routing of CIVIL_RULES against drift.
  const rows: Array<[model: string, mfr: string, expected: string]> = [
    // widebody
    ["777-233LR", "BOEING", "af:B77L"],
    ["777-35RER", "BOEING", "af:B77W"],
    ["DC10", "AIRCRAFT BUILDERS ASSOC LLC", "af:DC10"],
    ["MD-11", "MCDONNELL DOUGLAS", "af:MD11"],
    ["IL 78", "ILYUSHIN", "af:IL76"],
    ["377SGT", "AERO SPACELINES", "af:SGUP"],
    // narrowbody (incl. MAX/neo detection and CRJ/Challenger codes)
    ["737-8JM", "BOEING", "af:B38M"], // MAX 8 — M in suffix
    ["737-8200", "BOEING", "af:B38M"], // MAX 200
    ["A321-253NY", "AIRBUS", "af:A21N"], // neo — digits + N
    ["CL-600-2B19", "BOMBARDIER INC", "af:CRJ7"],
    ["CL-600-2E25", "BOMBARDIER INC", "af:CRJX"],
    ["RJ85A", "BAE SYSTEMS", "af:RJ85"],
    ["F.28 2000", "FOKKER", "af:F28"],
    // bizjet
    ["GVI (G650)", "GULFSTREAM AEROSPACE", "af:GLF6"],
    // Global Express family (2026-11-09): roman-numeral and parenthetical
    // codes resolve the generic Global silhouette; G280 codes carry IAI mfr
    ["G-IV", "GULFSTREAM AEROSPACE", "af:GIV"], // was pw:GLEX — the Global art, wrong airframe (G-IV = Gulfstream IV)
    ["G-V", "GULFSTREAM AEROSPACE", "af:GLEX"],
    ["GV-SP(G550)", "GULFSTREAM AEROSPACE CORP", "af:GLEX"],
    ["GVII(G500)", "GULFSTREAM AEROSPACE CORP", "af:GLEX"],
    ["GVII(G600)", "GULFSTREAM AEROSPACE CORP", "af:GLEX"],
    ["GVIII(G700)", "GULFSTREAM AEROSPACE CORP", "af:GLEX"],
    ["G200", "GULFSTREAM", "af:GLEX"],
    ["G280", "IAI LTD", "af:bizjet"], // family until dedicated art (OmittedModels)
    ["P-180", "PIAGGIO", "af:P180"],
    ["560XL", "CESSNA AIRCRAFT CO", "af:C560"],
    // helis
    ["CH-47D", "MCDONNELL DOUGLAS", "af:milheli"], // gap fill curated 2026-11-06
    ["UH-60A", "AAR AIRLIFT GROUP INC", "af:H60"],
    ["212", "BELL", "af:UH1"],
    ["206", "BELL", "af:B06"],
    ["SA365N", "AEROSPATIALE", "af:AS65"],
    ["BK117A-4", "KAWASAKI", "af:EC45"],
    ["AGUSTA A109", "AGUSTA SPA", "af:A109"],
    // Bell 407/429 (2026-11-09): bare "407"/"429" codes exist in the
    // registry (984/175 ac) and bypassed the B-prefixed rule
    ["407", "BELL", "af:bizheli"],
    ["407", "BELL HELICOPTER TEXTRON CANADA", "af:bizheli"],
    ["429", "BELL", "af:bizheli"],
    ["525", "BELL", "af:heli"], // 525 was falling to the fixed-wing family icon
    // turboprop
    ["HS.748 SERIES 2A", "HAWKER SIDDELEY", "af:A748"],
    // Antonov An-12/28 (2026-11-09): 1/0 US ACFTREF codes — the rules wire
    // the existing pack art so a registration, if one ever appears, resolves
    ["AN-12", "ANTONOV", "af:AN12"],
    ["AN-28", "ANTONOV", "af:AN28"],
    ["ATR42-500", "AEROSPATIALE", "af:AT45"],
    ["DHC-8-300", "DEHAVILLAND", "af:DH8C"],
    ["208B", "CESSNA", "af:F406"],
    ["1900D", "BEECH", "af:B190D"],
    ["B-350", "BEECH", "af:B350"],
    ["328JET", "DORNIER", "af:D328"],
    ["690A", "ROCKWELL INTERNATIONAL", "af:AC90"],
    ["840", "GULFSTREAM TURBO COMMANDER", "af:AC90"],
    // Cessna prefix extension (2026-11-09): R/T/P/F-prefixed codes resolve
    // their type; the mfr guard keeps non-Cessna "206/210" records (BELL/
    // AGUSTA helis, AIRBUS A210) on their own rules or the family layer
    ["R172G", "CESSNA", "af:C172"],
    ["F172H", "CESSNA", "af:C172"],
    ["P172D", "CESSNA", "af:C172"],
    ["R182", "CESSNA", "af:C182"],
    ["T182T", "CESSNA", "af:C182"],
    ["T206", "CESSNA", "af:C206"],
    ["U206D", "CESSNA", "af:C206"],
    ["P206C", "CESSNA", "af:C206"],
    ["P210N", "CESSNA", "af:C210"],
    ["T210M", "CESSNA", "af:C210"],
    ["2105", "CESSNA", "af:piston"], // registry 205 mislabeled 2105 — not a 210
    ["A210-322", "AIRBUS INDUSTRIE", "af:piston"], // mfr guard: not the Cessna 210
    // piston / light
    ["C-47", "DOUGLAS", "af:DC3"],
    ["75-L-3", "STEARMAN AIRCRAFT", "af:ST75"],
    ["PA-32-300", "PIPER", "af:P32T"],
    ["441", "CESSNA", "af:C441"],
    ["BN-2B-21", "PILATUS BRITTEN NORMAN", "af:BN2P"],
    ["8GCBC", "BELLANCA", "af:BL8"],
    ["EMB-820", "EMBRAER", "af:PA31"],
    // light-GA fleet curation 2026-11-11 (pd: from Commons, rect-cropped;
    // PA-28 top view drawn nose-down → rot 180 in the manifest)
    ["PA-28-181", "PIPER", "af:PA28"],
    ["PA-28-140FL", "PIPER", "af:PA28"],
    ["PA-28R-201T", "PIPER", "af:PA28"],
    ["150", "CESSNA", "af:C150"],
    ["150F", "CESSNA", "af:C150"],
    ["150M", "CESSNA", "af:C150"],
    ["M20C", "MOONEY", "af:M20"],
    ["M20", "MOONEY AIRCRAFT CORP.", "af:M20"],
    ["M-20G", "MOONEY INTERNATIONAL CORP", "af:M20"],
    // light-GA fleet curation, block 2 (2026-11-11)
    ["PA-24-180", "PIPER", "af:PA24"], // Comanche top view nose-down → rot 180
    ["PA-24-260", "PIPER", "af:PA24"],
    ["177", "CESSNA", "af:piston"], // 2026-11-18 veto: banner text inside the only top view
    ["177R", "CESSNA", "af:piston"],
    ["177RG", "CESSNA", "af:piston"],
    ["310", "CESSNA", "af:C310"], // L-27A (C-310 military) art, nose-down → rot 180
    ["310L", "CESSNA", "af:C310"],
    ["310Q", "CESSNA", "af:C310"],
    ["L27A", "CESSNA", "af:C310"],
    ["G-IV", "GULFSTREAM", "af:GIV"], // G-IV/IV-SP (52'8" span, verified on-sheet)
    ["G-IV SP", "GULFSTREAM", "af:GIV"],
    ["G-IV (G400)", "GULFSTREAM", "af:GIV"],
    ["G550", "GULFSTREAM", "af:bizjet"], // no dedicated art (thin-line SVG only — OmittedModels)
    // E33 art serves the classic 33/35 V-tail family (same airframe)
    ["E33", "BEECH", "af:B35"],
    ["G35", "BEECHCRAFT", "af:B35"],
    ["V35B", "BEECH", "af:B35"],
    ["35", "BEECH", "af:B35"],
    ["33", "BEECH", "af:B35"],
    ["35-A33", "BEECH", "af:B35"],
    ["A-37", "CESSNA", "af:A37"], // A-37 = C-37 Airmaster airframe
    ["C-37", "CESSNA", "af:A37"],
    ["A37A", "CESSNA", "af:A37"],
    ["D55", "BEECHCRAFT", "af:D55"], // Baron 55/58 (58P, 95-B55 codes)
    ["58", "BEECH", "af:D55"],
    ["58P", "BEECH", "af:D55"],
    ["152", "CESSNA", "af:piston"], // 152 ≠ 150 — its own code
    // wave 3 (2026-11-19): big light-GA fleets from the registry sweep
    ["PA-22", "PIPER", "af:PA22"], // Colt/Pacer family (military L-14/L-18/L-20 codes too)
    ["PA-22-150", "PIPER", "af:PA22"],
    ["PA22S-135", "PIPER", "af:PA22"],
    ["PA-30", "PIPER", "af:PA30"], // Twin Comanche
    ["PA-30B-160", "PIPER", "af:PA30"],
    ["C23", "BEECH", "af:MUSK"], // Musketeer/Sierra Maine family (A24R art)
    ["23", "BEECH", "af:MUSK"],
    ["19", "BEECH", "af:MUSK"],
    ["A23-24", "BEECH", "af:MUSK"],
    ["A24R", "BEECHCRAFT", "af:MUSK"],
    ["1900C", "BEECH", "af:B190"], // 1900 airliner (rk art), not a Musketeer 19
    ["1901", "BEECH", "af:piston"], // unknown code: the (?!\d) guard must NOT drag it onto Musketeer art
    ["A75N1", "BOEING", "af:ST75"], // Kaydet/PT-17/N2S = Stearman 75 airframes (mfr "BOEING", 1k ac)
    ["A75N1(PT17)", "BOEING", "af:ST75"],
    ["N2S-3", "BOEING", "af:ST75"],
    ["PT-17", "BOEING", "af:ST75"],
    ["757-231", "BOEING", "af:B752"], // (?!\d) guard: the 757 must NOT catch ^75
    // gap fills curated 2026-11-06 (pd: from Commons, rect-cropped)
    ["737-600", "BOEING", "af:737C"], // 737 Classic silhouette (same family as the 600)
    ["737-66N", "BOEING", "af:737C"],
    // ATR-72-200/212 → the ATR-72-500 airframe art (same fuselage family;
    // the pd:ATR72 scan was unusable — gray line art on a dark background)
    ["ATR-72-212", "AEROSPATIALE", "af:AT75"],
    ["ATR-72-201", "AEROSPATIALE", "af:AT75"],
    ["MD-88", "MCDONNELL DOUGLAS", "af:MD8"],
    ["DC-9-82(MD-82)", "MCDONNELL DOUGLAS", "af:MD8"], // real registry code form
    ["MD-90-30", "BOEING", "af:MD8"],
    ["B200", "BEECHCRAFT CORP", "af:B200"], // King Air 200
    ["B300", "BEECH", "af:B200"], // King Air 300 — same airframe art
    ["C-295", "AIRBUS DEFENSE AND SPACE S A", "af:C295"],
    // Bombardier Global/Challenger (2026-11-09 wave): BD-100 = Global Express
    // family (generic Global silhouette); BD-700 = Challenger 300/350 — the
    // pre-wave rules pointed at Global art, wrong airframe (family until
    // Challenger art is curated; OmittedModels)
    ["BD-100-1A10", "BOMBARDIER INC", "af:GLEX"],
    ["BD-700-1A10", "BOMBARDIER INC", "af:narrowbody"],
    ["BD-700-2A12", "BOMBARDIER INC", "af:narrowbody"],
    // Bonanza/Baron: A36 art exists; classic 33/35 (E33 art) and Baron 55/58
    // (D55 art) curated 2026-11-11
    ["A36", "BEECHCRAFT", "af:BE36"],
    ["A36", "RAYTHEON AIRCRAFT COMPANY", "af:BE36"], // 445 ac registered under the parent co
    ["A36A", "NORTH AMERICAN", "af:piston"], // vintage NA-36 Navy 36 — not a Bonanza
    ["V35A", "BEECH", "af:B35"],
    ["S35", "BEECH", "af:B35"],
    ["P35", "BEECH", "af:B35"],
    ["35-B33", "BEECH", "af:B35"],
    ["F33A", "BEECH", "af:B35"],
    ["95-B55", "BEECH", "af:D55"],
    ["B350", "BEECH", "af:B350"], // King Air 350 — must not fall to the Bonanza 35 rule
    // no-art controls (family layer must stay put)
    ["CL-600-2B16", "BOMBARDIER INC", "af:bizjet"], // Challenger 600 — no art (OmittedModels)
    ["DC-9-30", "MCDONNELL DOUGLAS", "af:narrowbody"], // true DC-9 series — no top-view art (OmittedModels)
    ["B206", "BELL", "af:heli"], // custom B-prefixed name
    // wrong-family routing fixes (2026-11-19 fleet sweep)
    ["45", "LEARJET INC", "af:bizjet"], // Learjet 23/24/25/28/31/36/40/45/55/60/70/75/142 bare codes
    ["60 XR", "LEARJET INC", "af:bizjet"],
    ["55", "GATES LEARJET CORP", "af:bizjet"],
    ["31A", "LEARJET INC", "af:bizjet"],
    ["25D", "GATES LEAR JET", "af:bizjet"],
    ["24F-A", "GATES LEAR JET", "af:bizjet"],
    ["40", "BOMBARDIER AEROSPACE", "af:bizjet"], // Learjet 40 under parent-co mfr string
    ["C-21A", "LEARJET INC", "af:bizjet"], // civil-registered ex-military jets
    ["35A", "LEARJET INC", "af:LJ35"], // art rule precedes the bare-code catch
    ["45", "PIPER", "af:piston"], // mfr guard: Piper 45 is not a jet
    ["501", "CESSNA", "af:bizjet"], // Citation I/SP
    ["510", "CESSNA AIRCRAFT CO", "af:bizjet"], // Mustang
    ["526", "CESSNA", "af:bizjet"], // CJ family type code
    ["650", "CESSNA", "af:bizjet"], // Citation Excel
    ["680", "CESSNA AIRCRAFT INC", "af:bizjet"], // Citation Sovereign
    ["680A", "TEXTRON AVIATION INC", "af:bizjet"],
    ["65", "CESSNA", "af:piston"], // ^650 must not swallow bare 65
    ["EMB-500", "EMBRAER EXECUTIVE AIRCRAFT INC", "af:bizjet"], // Phenom 100
    ["EMB-505", "EMBRAER S A", "af:bizjet"], // Phenom 300 (was on the E-Jet catch)
    ["EMB-145", "EMBRAER", "af:E35L"], // E-Jet art precedence
  ];

  for (const [model, mfr, expected] of rows) {
    it(`${model} (${mfr}) → ${expected}`, () => {
      expect(resolveAirIcon({ kind: "general", callsign: null, faaModel: model, faaMfr: mfr })).toBe(expected);
    });
  }
});
