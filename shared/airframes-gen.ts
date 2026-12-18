// Parametric airframe generator: one AirframeSpec in, a triangle mesh and
// orthographic plan-view rings out. The JS reference implementation — the
// WASM port must be byte-identical, and the icon rasterizer fills the plan rings on a
// canvas in the pinned part order (wings, fuselage, nacelles, tail, one fin
// ring per fin, mast, disc). Conventions: nose +y, up +z, meters, origin at
// the fuselage mid-length at shear-center height. Pure, Node-testable, no
// DOM.

import { isHeliFamily, type AirframeSpec } from "./airframes.js";

export interface AirframeMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
}

export interface AirframePlan {
  rings: Float32Array[]; // closed rings; x = span (east), y = length (nose +y), meters
}

const DEG = Math.PI / 180;
// 24 sides: at 8 the fuselage tube bands into a visible 8-band ladder once a
// facet strip is a couple of screen px (200% icon scale at z7+ — the
// 2026-12-17 lattice report). 24 keeps the facet shade steps under the
// pixel grid at every map zoom; the wasm kernel mirrors this constant.
const FUSELAGE_SIDES = 24;
const NOSE_T = 0.22;
const TAIL_T = 0.72;

// Wing/tailplane root stations as fractions of the fuselage half-height:
// "high" rides the top, "low" the underside, "mid" (default) the origin.
// The half-height is the FUSELAGE half-height (min(H·0.34, W)/2, as in
// addFuselage) — scaling by H/2 instead put high/low surfaces clear of the
// hull, and oblique attitudes read them as detached fragments.
const MOUNT_Z = { high: 0.8, mid: 0, low: -0.6 } as const;
const surfaceZ = (mount: "high" | "mid" | "low" | undefined, heightM: number, widthM: number): number =>
  ((Math.min(heightM * 0.34, widthM) / 2) * MOUNT_Z[mount ?? "mid"]);

const rFus = (t: number): number => {
  if (t < NOSE_T) return 1 - (1 - t / NOSE_T) ** 2;
  if (t > TAIL_T) return 0.5 * (1 - 0.92 * ((t - TAIL_T) / (1 - TAIL_T)) ** 2);
  return 1;
};

type Vec3 = [number, number, number];

class Mesh {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];

  // One flat-shaded convex polygon. ref is a point strictly inside the
  // shape; it fixes the outward normal so winding order can't matter.
  face(pts: Vec3[], ref: Vec3): void {
    const [ax, ay, az] = pts[0];
    const [bx, by, bz] = pts[1];
    const [cx, cy, cz] = pts[2];
    let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    let gx = 0;
    let gy = 0;
    let gz = 0;
    for (const p of pts) {
      gx += p[0];
      gy += p[1];
      gz += p[2];
    }
    gx = gx / pts.length - ref[0];
    gy = gy / pts.length - ref[1];
    gz = gz / pts.length - ref[2];
    const flip = nx * gx + ny * gy + nz * gz < 0;
    const order = [...pts.keys()];
    if (flip) order.reverse();
    // Fan anchored at order[0]: after a reversal the first vertex of the
    // winding is order[0], not pts[0] — anchoring at 0 emitted a degenerate
    // (v0, v1, v0) sliver and DROPPED the (v0, v3, v2) half of every flipped
    // quad (rotor discs, tails, wings): radial gaps = the starburst/parasol
    // artifacts at oblique altitude angles (2026-12-18).
    for (let i = 1; i + 1 < order.length; i++) {
      for (const k of [order[0], order[i], order[i + 1]]) {
        this.pos.push(pts[k][0], pts[k][1], pts[k][2]);
        this.nor.push(flip ? -nx : nx, flip ? -ny : ny, flip ? -nz : nz);
      }
    }
  }

  into(): AirframeMesh {
    const n = this.pos.length / 3;
    const indices = new Uint16Array(n);
    for (let i = 0; i < n; i++) indices[i] = i;
    return {
      positions: Float32Array.from(this.pos),
      normals: Float32Array.from(this.nor),
      indices,
    };
  }
}

// Fuselage: elliptical-section loft, nose and tail tapered by rFus.
function addFuselage(m: Mesh, L: number, widthM: number, heightM: number): void {
  const half = (v: number): number => v / 2;
  const y = (t: number): number => half(L) - t * L;
  const rHalfW = half(widthM);
  const fusH = Math.min(heightM * 0.34, widthM);
  const rHalfZ = half(fusH);
  const station = (t: number, k: number): Vec3 => {
    const a = (k * 2 * Math.PI) / FUSELAGE_SIDES;
    const f = rFus(t);
    return [rHalfW * f * Math.sin(a), y(t), rHalfZ * f * Math.cos(a)];
  };
  const edges = [0, 0.09, 0.3, 0.51, 0.73, 0.94, 1];
  const [t0, t1] = [edges[1], edges[edges.length - 2]];
  const apex = (t: number): Vec3 => [0, y(t), 0];
  for (let i = 0; i < FUSELAGE_SIDES; i++) {
    const j = (i + 1) % FUSELAGE_SIDES;
    for (let e = 1; e + 1 < edges.length; e++) {
      const [ta, tb] = [edges[e], edges[e + 1]];
      m.face([station(ta, i), station(ta, j), station(tb, j), station(tb, i)], [0, y((ta + tb) / 2), 0]);
    }
    m.face([apex(0), station(t0, i), station(t0, j)], [0, y(t0 / 2), 0]);
    m.face([apex(1), station(t1, j), station(t1, i)], [0, y((1 + t1) / 2), 0]);
  }
}

// Lofted tapered, swept, dihedral'd prism: one wing / tailplane half each
// for side = ±1 (the fin uses its own builder — vertical, not a side pair).
function addLiftSurface(
  m: Mesh,
  xHalf: number,
  yQ: number,
  cRoot: number,
  cTip: number,
  sweepDeg: number,
  dihedralDeg: number,
  zBase: number,
): void {
  const tanS = Math.tan(sweepDeg * DEG);
  const tanD = Math.tan(dihedralDeg * DEG);
  const chordAt = (f: number): number => cRoot + (cTip - cRoot) * f;
  const thk = (f: number): number => 0.12 * chordAt(f);
  for (const side of [-1, 1]) {
    const corner = (edge: "le" | "te", top: boolean, f: number): Vec3 => {
      const c = chordAt(f);
      const y = yQ + (edge === "le" ? 0.75 : -0.25) * c - tanS * f * xHalf;
      return [side * f * xHalf, y, zBase + tanD * f * xHalf + (top ? 1 : -1) * thk(f) / 2];
    };
    const ref: Vec3 = [(side * xHalf) / 2, yQ - (tanS * xHalf) / 2, zBase + (tanD * xHalf) / 2];
    m.face([corner("le", true, 0), corner("te", true, 0), corner("te", true, 1), corner("le", true, 1)], [ref[0], ref[1], ref[2] + 1]); // top
    m.face([corner("le", false, 0), corner("te", false, 0), corner("te", false, 1), corner("le", false, 1)], [ref[0], ref[1], ref[2] - 1]); // bottom
    m.face([corner("le", true, 0), corner("le", false, 0), corner("le", false, 1), corner("le", true, 1)], [ref[0], ref[1] + 1, ref[2]]); // leading edge
    m.face([corner("te", true, 0), corner("te", false, 0), corner("te", false, 1), corner("te", true, 1)], [ref[0], ref[1] - 1, ref[2]]); // trailing edge
    m.face([corner("le", true, 1), corner("le", false, 1), corner("te", false, 1), corner("te", true, 1)], [ref[0] + side, ref[1], ref[2]]); // tip
  }
}

function addNacelle(m: Mesh, xC: number, yC: number, zC: number, dia: number, len: number): void {
  const r = dia / 2;
  const ring = (end: number, k: number): Vec3 => {
    const a = (k * 2 * Math.PI) / 10;
    return [xC + r * Math.sin(a), yC + end * len * 0.5, zC + r * Math.cos(a)];
  };
  const ref: Vec3 = [xC, yC, zC];
  for (let k = 0; k < 10; k++) {
    const j = (k + 1) % 10;
    m.face([ring(1, k), ring(1, j), ring(-1, j), ring(-1, k)], ref);
    m.face([ring(1, k), ring(1, j), [xC, yC + len * 0.5, zC]], ref);
    m.face([ring(-1, j), ring(-1, k), [xC, yC - len * 0.5, zC]], ref);
  }
}

// Rotorcraft: mast + thin disc ring at the hub, small tail-rotor disc.
function addRotor(m: Mesh, spec: AirframeSpec, yH: number): void {
  const d = spec.rotor!.diameterM;
  const hubZ = spec.heightM * 0.72;
  const mast = spec.fuselageWidthM * 0.18;
  const top = hubZ + 0.04 * d;
  const base = Math.min(spec.heightM * 0.34, spec.fuselageWidthM) * 0.5;
  const box: Vec3[] = [
    [-mast, yH - mast, base],
    [mast, yH - mast, base],
    [mast, yH + mast, base],
    [-mast, yH + mast, base],
  ];
  const ref: Vec3 = [0, yH, (base + top) / 2];
  for (let k = 0; k < 4; k++) {
    const j = (k + 1) % 4;
    m.face([box[k], box[j], [box[j][0], box[j][1], top], [box[k][0], box[k][1], top]], ref);
  }
  m.face(box.map((p) => [p[0], p[1], top] as Vec3), ref);
  const seg = 24;
  const rO = d / 2;
  const rI = d * 0.12;
  for (let k = 0; k < seg; k++) {
    const a = (k * 2 * Math.PI) / seg;
    const b = ((k + 1) * 2 * Math.PI) / seg;
    m.face(
      [
        [rO * Math.sin(a), yH + rO * Math.cos(a), hubZ],
        [rO * Math.sin(b), yH + rO * Math.cos(b), hubZ],
        [rI * Math.sin(b), yH + rI * Math.cos(b), hubZ],
        [rI * Math.sin(a), yH + rI * Math.cos(a), hubZ],
      ],
      [0, yH, hubZ - 1],
    );
  }
  const trZ = spec.heightM * 0.22;
  const trY = -spec.lengthM / 2 + spec.rotor!.diameterM * 0.34;
  const trO = d * 0.16;
  const trI = d * 0.06;
  for (let k = 0; k < 8; k++) {
    const a = (k * 2 * Math.PI) / 8;
    const b = ((k + 1) * 2 * Math.PI) / 8;
    m.face(
      [
        [0, trY + trO * Math.sin(a), trZ + trO * Math.cos(a)],
        [0, trY + trO * Math.sin(b), trZ + trO * Math.cos(b)],
        [0, trY + trI * Math.sin(b), trZ + trI * Math.cos(b)],
        [0, trY + trI * Math.sin(a), trZ + trI * Math.cos(a)],
      ],
      [-1, trY, trZ],
    );
  }
}

const closedRing = (pts: number[][]): Float32Array => {
  const flat = pts.flat();
  flat.push(pts[0][0], pts[0][1]);
  return Float32Array.from(flat);
};

const wingPlanRing = (yQ: number, span: number, cRoot: number, cTip: number, sweepDeg: number): Float32Array => {
  const tanS = Math.tan(sweepDeg * DEG);
  const xT = span / 2;
  const rLE = yQ + 0.75 * cRoot;
  const tLE = yQ - tanS * xT + 0.75 * cTip;
  return closedRing([
    [0, rLE],
    [xT, tLE],
    [xT, tLE - cTip],
    [0, rLE - cRoot],
    [-xT, tLE - cTip],
    [-xT, tLE],
  ]);
};

const rectPlanRing = (xC: number, yC: number, halfW: number, halfL: number): Float32Array =>
  closedRing([
    [xC - halfW, yC - halfL],
    [xC + halfW, yC - halfL],
    [xC + halfW, yC + halfL],
    [xC - halfW, yC + halfL],
  ]);

const ellipsePlanRing = (widthM: number, lengthM: number): Float32Array => {
  const pts: number[][] = [];
  for (let k = 0; k < 24; k++) {
    const a = (k * 2 * Math.PI) / 24;
    pts.push([(widthM / 2) * Math.sin(a), (lengthM / 2) * Math.cos(a)]);
  }
  return closedRing(pts);
};

const finGeom = (spec: AirframeSpec, heli: boolean) => {
  const L = spec.lengthM;
  const fusH = Math.min(spec.heightM * 0.34, spec.fuselageWidthM);
  const zBase = (fusH / 2) * rFus(1) * 0.8;
  // fin.heightM is the fin's own vertical extent: the plan-form sweep run,
  // and (on fixed wings, where the root runs deep into the fuselage) the
  // mesh rise scaled to reach the published overall height.
  const zTop = heli ? zBase + spec.fin.heightM : Math.min(zBase + spec.fin.heightM * 1.5, spec.heightM * 0.98);
  const cRoot = spec.fin.chordM;
  const cTip = cRoot * 0.45;
  let yRootLE = -L / 2 + cRoot * 1.25;
  let yTipLE = yRootLE - Math.tan(spec.fin.sweepDeg * DEG) * spec.fin.heightM;
  const nudge = Math.max(0, -L / 2 - Math.min(yRootLE - cRoot, yTipLE - cTip));
  yRootLE += nudge;
  yTipLE += nudge;
  return { yRootLE, yTipLE, cRoot, cTip, zBase, zTop };
};

// One placement per nacelle, shared by the mesh and the plan rings; the
// single tractor pod (prop) sits on the centerline at the spinner station,
// and tailAux pods are centerline S-duct engines at the fin root, with the
// intake at the fin leading-edge station and the barrel mid-fuselage height.
const nacellePlacements = (
  spec: AirframeSpec,
): Array<{ x: number; y: number; z: number; dia: number; len: number }> => {
  const n = spec.engines.count;
  const aux = spec.engines.tailAux ?? 0;
  if (n === 0 && aux === 0) return [];
  const L = spec.lengthM;
  const fusH = Math.min(spec.heightM * 0.34, spec.fuselageWidthM);
  const out: Array<{ x: number; y: number; z: number; dia: number; len: number }> = [];
  if (n === 1) {
    out.push(
      spec.engines.mount === "wing"
        ? { x: 0, y: L * 0.36, z: 0, dia: spec.fuselageWidthM * 0.42, len: L * 0.13 }
        : { x: 0, y: -L * 0.12, z: 0, dia: spec.fuselageWidthM * 0.5, len: L * 0.25 },
    );
  } else if (n > 1) {
    const dia = n === 4 ? Math.max(fusH * 0.36, spec.fuselageWidthM * 0.18) : Math.max(fusH * 0.44, spec.fuselageWidthM * 0.18);
    const len = n === 4 ? dia * 1.5 : dia * 1.25;
    if (spec.engines.mount === "wing") {
      const wingZ = surfaceZ(spec.wing.mount, spec.heightM, spec.fuselageWidthM);
      const fr = n === 2 ? [0.3] : [0.27, 0.55];
      for (const f of fr) {
        for (const side of [-1, 1]) {
          const x = side * f * (spec.wing.spanM / 2);
          const y = (0.5 - spec.wing.posFwd) * L - Math.tan(spec.wing.sweepDeg * DEG) * Math.abs(x);
          const z = wingZ + Math.tan(spec.wing.dihedralDeg * DEG) * Math.abs(x);
          out.push({ x, y, z: z - dia * 0.62, dia, len });
        }
      }
    } else {
      // Side pods sit ON the aft-fuselage ellipse (ring center on the
      // surface, half embedded): the old outboard centers (0.75/0.6 · W)
      // floated the pods clear of the hull — detached-empennage fragments
      // and stray slivers in the 2026-12-18 oblique shots. Ellipse radii at
      // the station are (W/2)·rFus and (fusH/2)·rFus, as in addFuselage.
      const tailMount = spec.engines.mount === "tail";
      const t = tailMount ? 0.8 : 0.78;
      const [sa, ca] = tailMount ? [0.8, 0.6] : [0.85, 0.53];
      const rx = (spec.fuselageWidthM / 2) * rFus(t);
      const rz = (fusH / 2) * rFus(t);
      for (const side of [-1, 1])
        out.push({
          x: side * rx * sa,
          y: tailMount ? -L * 0.3 : -L * 0.28,
          z: rz * ca,
          dia,
          len,
        });
    }
  }
  if (aux > 0) {
    const finY = finGeom(spec, false).yRootLE;
    const dia = Math.max(fusH * 0.5, spec.fuselageWidthM * 0.24);
    for (let i = 0; i < aux; i++) out.push({ x: 0, y: finY, z: fusH * 0.4, dia, len: dia * 1.5 });
  }
  return out;
};

// Twin fins (A-10) stand mirrored at the fuselage shoulders, outboard of
// the aft-fuselage pods; every other airframe has the single center fin.
const finXs = (spec: AirframeSpec): number[] =>
  spec.fin.count === 2 ? [-spec.fuselageWidthM, spec.fuselageWidthM] : [0];

// Rotodome disc center as a fraction of lengthM (over the aft fuselage).
const ROTODOME_Y = -0.32;

// isr rotodome: mast + horizontal disc above the aft fuselage, same
// primitives as the rotorcraft mast and disc.
function addRotodome(m: Mesh, spec: AirframeSpec, yC: number): void {
  const d = spec.rotodome!.diameterM;
  const hubZ = spec.heightM - d * 0.12;
  const mast = spec.fuselageWidthM * 0.18;
  // Mast root at the fuselage centerline, not tangent on top: a tangent root
  // split the silhouette at oblique attitudes (rotodome read as a detached
  // chunk in the 2026-12-18 shots).
  const base = 0;
  const box: Vec3[] = [
    [-mast, yC - mast, base],
    [mast, yC - mast, base],
    [mast, yC + mast, base],
    [-mast, yC + mast, base],
  ];
  const ref: Vec3 = [0, yC, (base + hubZ) / 2];
  for (let k = 0; k < 4; k++) {
    const j = (k + 1) % 4;
    m.face([box[k], box[j], [box[j][0], box[j][1], hubZ], [box[k][0], box[k][1], hubZ]], ref);
  }
  m.face(box.map((p) => [p[0], p[1], hubZ] as Vec3), ref);
  const seg = 24;
  const rO = d / 2;
  const rI = d * 0.12;
  for (let k = 0; k < seg; k++) {
    const a = (k * 2 * Math.PI) / seg;
    const b = ((k + 1) * 2 * Math.PI) / seg;
    m.face(
      [
        [rO * Math.sin(a), yC + rO * Math.cos(a), hubZ],
        [rO * Math.sin(b), yC + rO * Math.cos(b), hubZ],
        [rI * Math.sin(b), yC + rI * Math.cos(b), hubZ],
        [rI * Math.sin(a), yC + rI * Math.cos(a), hubZ],
      ],
      [0, yC, hubZ - 1],
    );
  }
}

const buildMesh = (spec: AirframeSpec, heli: boolean): Mesh => {
  const m = new Mesh();
  const L = spec.lengthM;
  addFuselage(m, L, spec.fuselageWidthM, spec.heightM);

  const fin = finGeom(spec, heli);
  for (const xC of finXs(spec)) {
    addFinPrism(m, xC, fin.yRootLE, fin.yTipLE, fin.cRoot, fin.cTip, fin.zBase, fin.zTop);
  }

  if (!heli) {
    addLiftSurface(
      m,
      spec.wing.spanM / 2,
      (0.5 - spec.wing.posFwd) * L,
      spec.wing.rootChordM,
      spec.wing.tipChordM,
      spec.wing.sweepDeg,
      spec.wing.dihedralDeg,
      surfaceZ(spec.wing.mount, spec.heightM, spec.fuselageWidthM),
    );
    addLiftSurface(
      m,
      spec.tail.spanM / 2,
      (0.5 - spec.tail.posAft) * L,
      spec.tail.chordM,
      spec.tail.chordM * 0.5,
      spec.tail.sweepDeg,
      spec.tail.dihedralDeg,
      spec.tail.tTail ? fin.zTop : surfaceZ(spec.tail.mount, spec.heightM, spec.fuselageWidthM),
    );
    for (const g of nacellePlacements(spec)) {
      addNacelle(m, g.x, g.y, g.z, g.dia, g.len);
    }
  } else if (spec.rotor) {
    addRotor(m, spec, L * 0.02); // hub near mid-length: the disc stays inside the envelope
  }
  if (!heli && spec.rotodome) addRotodome(m, spec, ROTODOME_Y * L);
  return m;
};

function addFinPrism(
  m: Mesh,
  xC: number,
  yRootLE: number,
  yTipLE: number,
  cRoot: number,
  cTip: number,
  zBase: number,
  zTop: number,
): void {
  // Fin plate thickness: ~22% of chord, not 14%. Edge-on at oblique
  // attitudes a 14%-chord plate projects under a pixel at icon scale and
  // the T-tail tailplane reads as a fragment detached from the fuselage
  // (2026-12-18 user crops). Mirrors rust.
  const tR = cRoot * 0.11;
  const tT = cTip * 0.11;
  const corner = (side: number, top: boolean, le: boolean): Vec3 => {
    const t = top ? tT : tR;
    const y = top ? (le ? yTipLE : yTipLE - cTip) : le ? yRootLE : yRootLE - cRoot;
    return [xC + side * t, y, top ? zTop : zBase];
  };
  const ref: Vec3 = [xC, yRootLE - cRoot / 2, (zBase + zTop) / 2];
  for (const side of [-1, 1]) {
    m.face(
      [corner(side, false, true), corner(side, false, false), corner(side, true, false), corner(side, true, true)],
      [xC + side, ref[1], ref[2]],
    ); // side face
  }
  m.face([corner(-1, false, true), corner(1, false, true), corner(1, true, true), corner(-1, true, true)], [xC, yRootLE + 1, ref[2]]); // leading edge
  m.face([corner(-1, false, false), corner(1, false, false), corner(1, true, false), corner(-1, true, false)], [xC, yRootLE - cRoot - 1, ref[2]]); // trailing edge
  m.face([corner(-1, true, true), corner(1, true, true), corner(1, true, false), corner(-1, true, false)], ref); // tip cap
}

export function buildAirframe(spec: AirframeSpec): { mesh: AirframeMesh; plan: AirframePlan } {
  const heli = isHeliFamily(spec.family);
  const L = spec.lengthM;
  const mesh = buildMesh(spec, heli).into();

  const rings: Float32Array[] = [];
  if (!heli) {
    rings.push(
      wingPlanRing((0.5 - spec.wing.posFwd) * L, spec.wing.spanM, spec.wing.rootChordM, spec.wing.tipChordM, spec.wing.sweepDeg),
    );
  }
  rings.push(ellipsePlanRing(spec.fuselageWidthM, L));
  if (!heli) {
    for (const g of nacellePlacements(spec)) {
      rings.push(rectPlanRing(g.x, g.y, g.dia / 2, g.len / 2));
    }
    rings.push(
      wingPlanRing((0.5 - spec.tail.posAft) * L, spec.tail.spanM, spec.tail.chordM, spec.tail.chordM * 0.5, spec.tail.sweepDeg),
    );
  }
  const fin = finGeom(spec, heli);
  const tX = fin.cRoot * 0.07;
  const barTE = Math.min(fin.yRootLE - fin.cRoot, fin.yTipLE - fin.cTip);
  for (const xC of finXs(spec)) {
    rings.push(rectPlanRing(xC, (fin.yRootLE + barTE) / 2, tX, (fin.yRootLE - barTE) / 2));
  }
  if (spec.rotodome) {
    const yC = ROTODOME_Y * L;
    rings.push(rectPlanRing(0, yC, spec.fuselageWidthM * 0.18, spec.fuselageWidthM * 0.18));
    const r = spec.rotodome.diameterM / 2;
    const disc: number[][] = [];
    for (let k = 0; k < 24; k++) {
      const a = (k * 2 * Math.PI) / 24;
      disc.push([r * Math.sin(a), yC + r * Math.cos(a)]);
    }
    rings.push(closedRing(disc));
  }
  if (heli && spec.rotor) {
    const yH = L * 0.02;
    rings.push(rectPlanRing(0, yH, spec.fuselageWidthM * 0.18, spec.fuselageWidthM * 0.18));
    const r = spec.rotor.diameterM / 2;
    const disc: number[][] = [];
    for (let k = 0; k < 24; k++) {
      const a = (k * 2 * Math.PI) / 24;
      disc.push([r * Math.sin(a), yH + r * Math.cos(a)]);
    }
    rings.push(closedRing(disc));
  }
  return { mesh, plan: { rings } };
}
