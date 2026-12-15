// Parametric airframe data: one family registry, one typical-dimensions
// template per family, and a per-type table of real published dimensions.
// All lengths in meters. Conventions (shared with the geometry kernel):
// nose +y, up +z, origin at the fuselage mid-length at shear-center height.
// posFwd/posAft are fractions of lengthM measured from the NOSE to the
// surface's quarter-chord line; sweepDeg is quarter-chord sweep.

export const AIRFRAME_FAMILIES = [
  "narrowbody",
  "widebody",
  "turboprop",
  "bizjet",
  "bizheli",
  "piston",
  "heli",
  "fighter",
  "attack",
  "transport",
  "tanker_air",
  "isr",
  "milheli",
] as const;

export type AirframeFamily = (typeof AIRFRAME_FAMILIES)[number];

export interface AirframeSpec {
  family: AirframeFamily;
  spanM: number;
  lengthM: number;
  heightM: number;
  fuselageWidthM: number;
  wing: {
    spanM: number;
    posFwd: number;
    rootChordM: number;
    tipChordM: number;
    sweepDeg: number;
    dihedralDeg: number;
    mount?: "high" | "mid" | "low"; // root on the fuselage; default mid
  };
  tail: {
    spanM: number;
    chordM: number;
    sweepDeg: number;
    posAft: number;
    dihedralDeg: number;
    tTail: boolean;
    mount?: "high" | "mid" | "low"; // ignored when tTail (the fin top is the station)
  };
  fin: { heightM: number; chordM: number; sweepDeg: number; count?: 1 | 2 };
  engines: { count: number; mount: "wing" | "fuselage" | "tail" };
  rotor?: { diameterM: number; count: number }; // present ⟹ rotorcraft (wing.spanM = 0)
  rotodome?: { diameterM: number }; // present ⟹ isr; horizontal disc above the aft fuselage
}

export type AirframeTableEntry = Partial<Omit<AirframeSpec, "family" | "wing" | "tail" | "fin" | "engines">> & {
  family: AirframeFamily;
  note: string;
  wing?: Partial<AirframeSpec["wing"]>;
  tail?: Partial<AirframeSpec["tail"]>;
  fin?: Partial<AirframeSpec["fin"]>;
  engines?: Partial<AirframeSpec["engines"]>;
  rotodome?: Partial<AirframeSpec["rotodome"]>;
};

const HELI_FAMILIES: ReadonlySet<string> = new Set(["bizheli", "heli", "milheli"]);
export const isHeliFamily = (family: AirframeFamily): boolean => HELI_FAMILIES.has(family);

// Templates carry one representative type's published numbers.
export const FAMILY_TEMPLATES: Record<AirframeFamily, AirframeSpec> = {
  narrowbody: {
    family: "narrowbody",
    spanM: 35.8,
    lengthM: 39.5,
    heightM: 12.5,
    fuselageWidthM: 3.8,
    wing: { spanM: 35.8, posFwd: 0.33, rootChordM: 5.4, tipChordM: 1.9, sweepDeg: 25, dihedralDeg: 6, mount: "low" },
    tail: { spanM: 13.0, chordM: 3.0, sweepDeg: 35, posAft: 0.8, dihedralDeg: 7, tTail: false },
    fin: { heightM: 5.6, chordM: 5.2, sweepDeg: 35 },
    engines: { count: 2, mount: "wing" },
  },
  widebody: {
    family: "widebody",
    spanM: 64.8,
    lengthM: 73.9,
    heightM: 18.5,
    fuselageWidthM: 6.2,
    wing: { spanM: 64.8, posFwd: 0.3, rootChordM: 8.4, tipChordM: 2.9, sweepDeg: 32, dihedralDeg: 1, mount: "low" },
    tail: { spanM: 20.0, chordM: 4.6, sweepDeg: 32, posAft: 0.83, dihedralDeg: 8, tTail: false },
    fin: { heightM: 9.0, chordM: 8.4, sweepDeg: 40 },
    engines: { count: 2, mount: "wing" },
  },
  turboprop: {
    family: "turboprop",
    spanM: 28.4,
    lengthM: 32.8,
    heightM: 8.4,
    fuselageWidthM: 2.6,
    wing: { spanM: 28.4, posFwd: 0.42, rootChordM: 3.6, tipChordM: 1.6, sweepDeg: 15, dihedralDeg: 0 },
    tail: { spanM: 8.2, chordM: 1.9, sweepDeg: 30, posAft: 0.88, dihedralDeg: 5, tTail: false },
    fin: { heightM: 4.2, chordM: 2.7, sweepDeg: 35 },
    engines: { count: 2, mount: "wing" },
  },
  bizjet: {
    family: "bizjet",
    spanM: 19.8,
    lengthM: 20.8,
    heightM: 5.6,
    fuselageWidthM: 2.0,
    wing: { spanM: 19.8, posFwd: 0.36, rootChordM: 2.3, tipChordM: 1.0, sweepDeg: 25, dihedralDeg: 0, mount: "low" },
    tail: { spanM: 6.6, chordM: 1.6, sweepDeg: 30, posAft: 0.86, dihedralDeg: 0, tTail: true },
    fin: { heightM: 2.8, chordM: 2.4, sweepDeg: 35 },
    engines: { count: 2, mount: "fuselage" },
  },
  bizheli: {
    family: "bizheli",
    spanM: 10.34,
    lengthM: 12.1,
    heightM: 3.6,
    fuselageWidthM: 1.4,
    wing: { spanM: 0, posFwd: 0.4, rootChordM: 1.0, tipChordM: 0.6, sweepDeg: 0, dihedralDeg: 0 },
    tail: { spanM: 1.6, chordM: 0.9, sweepDeg: 0, posAft: 0.8, dihedralDeg: 0, tTail: false },
    fin: { heightM: 1.3, chordM: 1.0, sweepDeg: 25 },
    engines: { count: 0, mount: "fuselage" },
    rotor: { diameterM: 10.34, count: 1 },
  },
  heli: {
    family: "heli",
    spanM: 10.16,
    lengthM: 10.9,
    heightM: 2.9,
    fuselageWidthM: 1.3,
    wing: { spanM: 0, posFwd: 0.4, rootChordM: 1.0, tipChordM: 0.6, sweepDeg: 0, dihedralDeg: 0 },
    tail: { spanM: 1.5, chordM: 0.8, sweepDeg: 0, posAft: 0.8, dihedralDeg: 0, tTail: false },
    fin: { heightM: 1.2, chordM: 0.9, sweepDeg: 25 },
    engines: { count: 0, mount: "fuselage" },
    rotor: { diameterM: 10.16, count: 1 },
  },
  piston: {
    family: "piston",
    spanM: 11.0,
    lengthM: 8.28,
    heightM: 2.72,
    fuselageWidthM: 1.0,
    wing: { spanM: 11.0, posFwd: 0.4, rootChordM: 1.8, tipChordM: 1.15, sweepDeg: 0, dihedralDeg: 1.5 },
    tail: { spanM: 3.5, chordM: 1.2, sweepDeg: 25, posAft: 0.84, dihedralDeg: 0, tTail: false },
    fin: { heightM: 1.25, chordM: 1.3, sweepDeg: 25 },
    engines: { count: 1, mount: "wing" },
  },
  fighter: {
    family: "fighter",
    spanM: 9.96,
    lengthM: 15.06,
    heightM: 5.09,
    fuselageWidthM: 1.3,
    wing: { spanM: 9.96, posFwd: 0.36, rootChordM: 3.6, tipChordM: 0.6, sweepDeg: 40, dihedralDeg: 0 },
    tail: { spanM: 4.7, chordM: 1.0, sweepDeg: 40, posAft: 0.84, dihedralDeg: 0, tTail: false },
    fin: { heightM: 3.6, chordM: 4.0, sweepDeg: 40 },
    engines: { count: 1, mount: "fuselage" },
  },
  attack: {
    family: "attack",
    spanM: 17.5,
    lengthM: 16.3,
    heightM: 4.5,
    fuselageWidthM: 2.4,
    wing: { spanM: 17.5, posFwd: 0.44, rootChordM: 3.4, tipChordM: 2.2, sweepDeg: 0, dihedralDeg: 2.6, mount: "low" },
    tail: { spanM: 6.5, chordM: 1.8, sweepDeg: 25, posAft: 0.84, dihedralDeg: 0, tTail: false },
    fin: { heightM: 3.4, chordM: 1.6, sweepDeg: 25, count: 2 },
    engines: { count: 2, mount: "tail" },
  },
  transport: {
    family: "transport",
    spanM: 64.4,
    lengthM: 76.3,
    heightM: 19.4,
    fuselageWidthM: 6.6,
    wing: { spanM: 64.4, posFwd: 0.28, rootChordM: 9.0, tipChordM: 2.6, sweepDeg: 35, dihedralDeg: 7 },
    tail: { spanM: 20.7, chordM: 4.6, sweepDeg: 33, posAft: 0.85, dihedralDeg: 10, tTail: false },
    fin: { heightM: 9.6, chordM: 7.8, sweepDeg: 35 },
    engines: { count: 4, mount: "wing" },
  },
  tanker_air: {
    family: "tanker_air",
    spanM: 39.9,
    lengthM: 41.5,
    heightM: 12.7,
    fuselageWidthM: 4.0,
    wing: { spanM: 39.9, posFwd: 0.35, rootChordM: 6.1, tipChordM: 1.8, sweepDeg: 35, dihedralDeg: 3 },
    tail: { spanM: 13.2, chordM: 2.8, sweepDeg: 35, posAft: 0.82, dihedralDeg: 7, tTail: false },
    fin: { heightM: 5.0, chordM: 5.2, sweepDeg: 35 },
    engines: { count: 4, mount: "wing" },
  },
  isr: {
    family: "isr",
    spanM: 44.4,
    lengthM: 46.6,
    heightM: 14.0,
    fuselageWidthM: 4.1,
    wing: { spanM: 44.4, posFwd: 0.34, rootChordM: 6.9, tipChordM: 2.0, sweepDeg: 35, dihedralDeg: 0 },
    tail: { spanM: 14.6, chordM: 3.0, sweepDeg: 35, posAft: 0.82, dihedralDeg: 7, tTail: false },
    fin: { heightM: 4.9, chordM: 3.0, sweepDeg: 35 },
    engines: { count: 4, mount: "wing" },
  },
  milheli: {
    family: "milheli",
    spanM: 16.36,
    lengthM: 19.76,
    heightM: 5.1,
    fuselageWidthM: 2.0,
    wing: { spanM: 0, posFwd: 0.4, rootChordM: 1.0, tipChordM: 0.6, sweepDeg: 0, dihedralDeg: 0 },
    tail: { spanM: 3.0, chordM: 1.2, sweepDeg: 0, posAft: 0.82, dihedralDeg: 0, tTail: false },
    fin: { heightM: 1.5, chordM: 1.2, sweepDeg: 25 },
    engines: { count: 0, mount: "fuselage" },
    rotor: { diameterM: 16.36, count: 1 },
  },
};

// Keys are pack-era type names minus the pw:/rk:/pd: prefix; overrides deep
// merge over the named family template. `note` names the dimension source.
export const AIRFRAME_TABLE: Record<string, AirframeTableEntry> = {
  B738: {
    family: "narrowbody",
    spanM: 35.8,
    lengthM: 39.5,
    heightM: 12.5,
    fuselageWidthM: 3.76,
    note: "Boeing 737-800 airport data page; chords/sweep/stations estimated from photos",
  },
  A320: {
    family: "narrowbody",
    spanM: 35.8,
    lengthM: 37.57,
    heightM: 11.76,
    fuselageWidthM: 3.95,
    wing: { spanM: 35.8, posFwd: 0.35, rootChordM: 4.9, tipChordM: 1.5, sweepDeg: 25, dihedralDeg: 15, mount: "low" },
    tail: { spanM: 12.4, chordM: 2.6, sweepDeg: 33, posAft: 0.81, dihedralDeg: 7, tTail: false },
    fin: { heightM: 4.9, chordM: 4.9, sweepDeg: 35 },
    note: "Airbus A320-200 airport data page; chords/sweep/stations estimated from photos",
  },
  B77W: {
    family: "widebody",
    spanM: 64.8,
    lengthM: 73.9,
    heightM: 18.5,
    fuselageWidthM: 6.2,
    wing: { spanM: 64.8, posFwd: 0.29, rootChordM: 8.5, tipChordM: 2.8, sweepDeg: 32, dihedralDeg: 1 },
    note: "Boeing 777-300ER airport data page; chords/sweep/stations estimated from photos",
  },
  B763: {
    family: "widebody",
    spanM: 47.6,
    lengthM: 54.9,
    heightM: 15.9,
    fuselageWidthM: 5.4,
    wing: { spanM: 47.6, posFwd: 0.31, rootChordM: 6.4, tipChordM: 2.1, sweepDeg: 31, dihedralDeg: 1 },
    note: "Boeing 767-300ER airport data page; chords/sweep/stations estimated from photos",
  },
  B744: {
    family: "transport",
    spanM: 64.4,
    lengthM: 76.3,
    heightM: 19.4,
    fuselageWidthM: 6.6,
    wing: { spanM: 64.4, posFwd: 0.27, rootChordM: 9.0, tipChordM: 2.5, sweepDeg: 35, dihedralDeg: 7, mount: "low" },
    note: "Boeing 747-400 airport data page (upper deck in heightM); chords/sweep/stations estimated from photos",
  },
  KC135: {
    family: "tanker_air",
    spanM: 39.9,
    lengthM: 41.5,
    heightM: 12.7,
    fuselageWidthM: 4.0,
    wing: { mount: "low" },
    note: "USAF KC-135R fact sheet; chords/sweep/stations estimated from photos",
  },
  C130H: {
    family: "transport",
    spanM: 40.4,
    lengthM: 29.8,
    heightM: 11.7,
    fuselageWidthM: 3.35,
    wing: { spanM: 40.4, posFwd: 0.47, rootChordM: 4.1, tipChordM: 1.6, sweepDeg: 0, dihedralDeg: 3, mount: "high" },
    tail: { spanM: 13.5, chordM: 2.6, sweepDeg: 20, posAft: 0.86, dihedralDeg: 5, tTail: false },
    fin: { heightM: 8.0, chordM: 3.9, sweepDeg: 30 },
    engines: { count: 4, mount: "wing" },
    note: "Lockheed C-130H fact sheet; chords/sweep/stations estimated from photos",
  },
  E3TF: {
    family: "isr",
    spanM: 44.4,
    lengthM: 46.6,
    heightM: 14.0,
    fuselageWidthM: 4.1,
    wing: { mount: "low" },
    rotodome: { diameterM: 9.1 },
    note: "Boeing E-3D Sentry fact sheet; chords/sweep/stations estimated from photos; rotodome modeled as a horizontal disc on a mast and heightM approximated",
  },
  F16: {
    family: "fighter",
    spanM: 9.96,
    lengthM: 15.06,
    heightM: 5.09,
    fuselageWidthM: 1.3,
    wing: { mount: "low" },
    note: "USAF F-16C fact sheet; chords/sweep/stations estimated from photos",
  },
  A10: {
    family: "attack",
    spanM: 17.5,
    lengthM: 16.3,
    heightM: 4.5,
    fuselageWidthM: 2.4,
    tail: { tTail: false },
    fin: { count: 2 },
    note: "USAF A-10C fact sheet; twin fins, high-set conventional tailplane; chords/sweep/stations estimated from photos",
  },
  CRJ9: {
    family: "narrowbody",
    spanM: 24.9,
    lengthM: 36.4,
    heightM: 7.4,
    fuselageWidthM: 2.6,
    wing: { spanM: 24.9, posFwd: 0.37, rootChordM: 3.3, tipChordM: 1.2, sweepDeg: 35, dihedralDeg: 6 },
    tail: { spanM: 8.1, chordM: 1.7, sweepDeg: 35, posAft: 0.88, dihedralDeg: 0, tTail: true },
    fin: { heightM: 3.6, chordM: 2.7, sweepDeg: 40 },
    engines: { count: 2, mount: "tail" },
    note: "Bombardier CRJ-900 airport data page; chords/sweep/stations estimated from photos",
  },
  E145: {
    family: "narrowbody",
    spanM: 20.0,
    lengthM: 26.3,
    heightM: 6.8,
    fuselageWidthM: 2.6,
    wing: { spanM: 20.0, posFwd: 0.39, rootChordM: 2.7, tipChordM: 1.0, sweepDeg: 27, dihedralDeg: 5, mount: "low" },
    tail: { spanM: 6.7, chordM: 1.5, sweepDeg: 28, posAft: 0.88, dihedralDeg: 4, tTail: false },
    fin: { heightM: 2.9, chordM: 2.2, sweepDeg: 38 },
    engines: { count: 2, mount: "tail" },
    note: "Embraer ERJ-145 airport data page; chords/sweep/stations estimated from photos",
  },
  DH8D: {
    family: "turboprop",
    spanM: 28.4,
    lengthM: 32.8,
    heightM: 8.4,
    fuselageWidthM: 2.6,
    note: "De Havilland Canada Dash 8-400 aircraft characteristics page; chords/sweep/stations estimated from photos",
    wing: { mount: "high" },
    engines: { count: 2, mount: "wing" },
  },
  C208: {
    family: "turboprop",
    spanM: 15.9,
    lengthM: 12.7,
    heightM: 4.7,
    fuselageWidthM: 1.5,
    wing: { spanM: 15.9, posFwd: 0.4, rootChordM: 1.8, tipChordM: 1.2, sweepDeg: 0, dihedralDeg: 0, mount: "high" },
    tail: { spanM: 4.9, chordM: 1.2, sweepDeg: 25, posAft: 0.85, dihedralDeg: 0, tTail: false },
    fin: { heightM: 2.1, chordM: 1.7, sweepDeg: 30 },
    engines: { count: 1, mount: "wing" },
    note: "Cessna 208B Grand Caravan EX spec sheet; chords/sweep/stations estimated from photos",
  },
  B350: {
    family: "turboprop",
    spanM: 17.6,
    lengthM: 14.2,
    heightM: 4.4,
    fuselageWidthM: 1.7,
    wing: { spanM: 17.6, posFwd: 0.42, rootChordM: 2.0, tipChordM: 1.1, sweepDeg: 6, dihedralDeg: 0, mount: "high" },
    tail: { spanM: 5.4, chordM: 1.5, sweepDeg: 25, posAft: 0.86, dihedralDeg: 0, tTail: false },
    fin: { heightM: 2.0, chordM: 1.7, sweepDeg: 30 },
    engines: { count: 2, mount: "wing" },
    note: "Beechcraft King Air 350 airport data page; chords/sweep/stations estimated from photos",
  },
  C510: {
    family: "bizjet",
    spanM: 13.16,
    lengthM: 12.37,
    heightM: 4.09,
    fuselageWidthM: 1.46,
    wing: { spanM: 13.16, posFwd: 0.38, rootChordM: 1.4, tipChordM: 0.8, sweepDeg: 0, dihedralDeg: 0 },
    tail: { spanM: 5.1, chordM: 1.05, sweepDeg: 28, posAft: 0.85, dihedralDeg: 0, tTail: true },
    fin: { heightM: 1.45, chordM: 1.35, sweepDeg: 30 },
    note: "Cessna Citation Mustang (Model 510) type data; T-tail; chords/sweep/stations estimated from photos",
  },
  GLEX: {
    family: "bizjet",
    spanM: 28.5,
    lengthM: 29.4,
    heightM: 7.87,
    fuselageWidthM: 2.6,
    wing: { spanM: 28.5, posFwd: 0.37, rootChordM: 3.3, tipChordM: 1.3, sweepDeg: 28, dihedralDeg: 0 },
    tail: { spanM: 8.0, chordM: 2.0, sweepDeg: 32, posAft: 0.87, dihedralDeg: 0, tTail: true },
    fin: { heightM: 3.3, chordM: 2.8, sweepDeg: 35 },
    note: "Gulfstream G550 airport data page; chords/sweep/stations estimated from photos",
  },
  GLF6: {
    family: "bizjet",
    spanM: 30.4,
    lengthM: 30.4,
    heightM: 7.8,
    fuselageWidthM: 2.7,
    wing: { spanM: 30.4, posFwd: 0.37, rootChordM: 3.5, tipChordM: 1.4, sweepDeg: 28, dihedralDeg: 0 },
    tail: { spanM: 8.3, chordM: 2.1, sweepDeg: 32, posAft: 0.87, dihedralDeg: 0, tTail: true },
    fin: { heightM: 3.4, chordM: 2.9, sweepDeg: 35 },
    note: "Gulfstream G650ER airport data page; chords/sweep/stations estimated from photos",
  },
  C172: {
    family: "piston",
    spanM: 11.0,
    lengthM: 8.28,
    heightM: 2.72,
    fuselageWidthM: 1.0,
    wing: { mount: "high" },
    note: "Cessna 172S POH; chords/sweep/stations estimated from photos",
  },
  PA28: {
    family: "piston",
    spanM: 10.7,
    lengthM: 7.3,
    heightM: 2.2,
    fuselageWidthM: 1.1,
    wing: { spanM: 10.7, posFwd: 0.38, rootChordM: 1.6, tipChordM: 1.2, sweepDeg: 0, dihedralDeg: 0, mount: "low" },
    tail: { spanM: 3.4, chordM: 1.1, sweepDeg: 25, posAft: 0.84, dihedralDeg: 0, tTail: false },
    fin: { heightM: 1.5, chordM: 1.25, sweepDeg: 30 },
    note: "Piper PA-28-181 POH; chords/sweep/stations estimated from photos",
  },
  R44: {
    family: "bizheli",
    spanM: 10.06,
    lengthM: 12.0,
    heightM: 3.1,
    fuselageWidthM: 1.3,
    rotor: { diameterM: 10.06, count: 1 },
    note: "Robinson R44 POH; fin geometry estimated from photos",
  },
  B407: {
    family: "bizheli",
    spanM: 10.67,
    lengthM: 12.7,
    heightM: 3.56,
    fuselageWidthM: 1.4,
    rotor: { diameterM: 10.67, count: 1 },
    note: "Bell 407 type certificate data sheet; fin geometry estimated from photos",
  },
  B06: {
    family: "heli",
    spanM: 10.16,
    lengthM: 12.0,
    heightM: 2.9,
    fuselageWidthM: 1.3,
    rotor: { diameterM: 10.16, count: 1 },
    note: "Bell 206B POH; fin geometry estimated from photos",
  },
  H60: {
    family: "milheli",
    spanM: 16.36,
    lengthM: 19.76,
    heightM: 5.1,
    fuselageWidthM: 2.0,
    rotor: { diameterM: 16.36, count: 1 },
    note: "USAF UH-60M fact sheet; fin geometry estimated from photos",
  },
  H64: {
    family: "milheli",
    spanM: 14.63,
    lengthM: 17.7,
    heightM: 3.87,
    fuselageWidthM: 1.6,
    rotor: { diameterM: 14.63, count: 1 },
    note: "US Army AH-64D fact sheet; fin geometry estimated from photos",
  },
};

const pos = (v: number): boolean => Number.isFinite(v) && v > 0;
const deg = (v: number, lo: number, hi: number): boolean => Number.isFinite(v) && v >= lo && v <= hi;

// Structural validation of a fully merged spec: lengths, angles, mount/rotor
// consistency, and an empennage that stays inside the airframe. Returns a
// human-readable reason, or null when the spec is sound.
export function validateAirframeSpec(spec: AirframeSpec): string | null {
  const { spanM, lengthM, heightM, fuselageWidthM, wing, tail, fin, engines } = spec;
  if (![spanM, lengthM, heightM, fuselageWidthM].every(pos)) return "non-positive or non-finite top-level dimension";
  if (!deg(wing.sweepDeg, -10, 60) || !deg(wing.dihedralDeg, -15, 20)) return "wing angle outside plausible range";
  if (!deg(tail.sweepDeg, 0, 60) || !deg(tail.dihedralDeg, -15, 20) || !deg(fin.sweepDeg, 0, 60)) {
    return "empennage angle outside plausible range";
  }
  if (!pos(wing.rootChordM) || !pos(wing.tipChordM) || !pos(tail.spanM) || !pos(tail.chordM)) {
    return "non-positive surface chord or span";
  }
  if (!pos(fin.heightM) || !pos(fin.chordM)) return "non-positive fin";
  if (wing.rootChordM < wing.tipChordM) return "wing tip chord exceeds root chord";
  if (!deg(wing.posFwd, 0, 1) || !deg(tail.posAft, 0, 1)) return "surface station outside the fuselage";
  const mounts = ["high", "mid", "low"] as const;
  if (wing.mount !== undefined && !mounts.includes(wing.mount)) return "wing mount outside high|mid|low";
  if (tail.mount !== undefined && !mounts.includes(tail.mount)) return "tail mount outside high|mid|low";
  if (fin.count !== undefined && fin.count !== 1 && fin.count !== 2) return "fin count outside 1|2";

  if (!Number.isInteger(engines.count) || engines.count < 0 || engines.count > 4) return "bad engine count";
  if (engines.count % 2 === 1 && (engines.count !== 1 || engines.mount === "tail")) {
    return "odd engine count off the centerline";
  }

  const heli = isHeliFamily(spec.family);
  if (spec.rotodome !== undefined) {
    if (!pos(spec.rotodome.diameterM)) return "bad rotodome diameter";
    if (spec.rotor) return "rotor and rotodome are mutually exclusive";
    if (spec.family !== "isr") return "rotodome is legal only on the isr family";
  }
  if (heli !== (spec.rotor !== undefined)) return "rotor must be present exactly on heli families";
  if (heli) {
    if (!pos(spec.rotor!.diameterM) || ![1, 2].includes(spec.rotor!.count)) return "bad rotor";
    if (wing.spanM !== 0) return "rotorcraft carries wing span";
    if (spanM !== spec.rotor!.diameterM) return "rotorcraft span must equal rotor diameter";
  } else {
    if (wing.spanM !== spanM || wing.spanM <= 0) return "fixed-wing span mismatch";
  }

  const tailTipY = (tail.posAft - 0.5) * lengthM + Math.tan((tail.sweepDeg * Math.PI) / 180) * (tail.spanM / 2) + 0.75 * tail.chordM;
  if (tailTipY > lengthM / 2 + 0.5) return "tailplane sweeps past the tail tip";

  return null;
}

const mergeSpec = (tpl: AirframeSpec, entry: AirframeTableEntry): AirframeSpec => {
  const merged = structuredClone(tpl);
  for (const key of ["spanM", "lengthM", "heightM", "fuselageWidthM"] as const) {
    if (entry[key] !== undefined) merged[key] = entry[key]!;
  }
  for (const key of ["wing", "tail", "fin", "engines"] as const) {
    if (entry[key]) Object.assign(merged[key], entry[key]);
  }
  if (entry.rotor) merged.rotor = { ...merged.rotor, ...entry.rotor };
  if (entry.rotodome) merged.rotodome = { ...merged.rotodome, ...entry.rotodome };
  return merged;
};

// Table entry (deep-merged over its family template) or family name →
// template; a defensive copy either way. Unknown → null.
export function airframeFor(name: string): AirframeSpec | null {
  const entry = AIRFRAME_TABLE[name];
  if (entry) return mergeSpec(FAMILY_TEMPLATES[entry.family], entry);
  const tpl = (FAMILY_TEMPLATES as Record<string, AirframeSpec | undefined>)[name];
  return tpl ? structuredClone(tpl) : null;
}
