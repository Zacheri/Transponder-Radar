// The JS reference generator: mesh and plan-view rings from one spec.
// Pins the shared contract with the planned WASM port — coordinate frame
// (nose +y, up +z, meters, origin at fuselage mid-length), mirror symmetry,
// triangle budget, and the fixed plan part order task 5 fills
// (wings, fuselage, nacelles, tail, fin, mast, disc).
import { describe, expect, it } from "vitest";
import {
  AIRFRAME_FAMILIES,
  AIRFRAME_TABLE,
  FAMILY_TEMPLATES,
  airframeFor,
  isHeliFamily,
  type AirframeSpec,
} from "../shared/airframes.js";
import { buildAirframe, type AirframeMesh, type AirframePlan } from "../shared/airframes-gen.js";

const SPECS: Array<[string, AirframeSpec]> = [
  ...AIRFRAME_FAMILIES.map((f) => [f, FAMILY_TEMPLATES[f]] as [string, AirframeSpec]),
  ...Object.keys(AIRFRAME_TABLE).map((k) => [k, airframeFor(k)!] as [string, AirframeSpec]),
];

const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === "object") Object.values(v).forEach(deepFreeze);
  return Object.freeze(v);
};

const ringMaxAbsX = (ring: Float32Array): number => {
  let m = 0;
  for (let i = 0; i < ring.length; i += 2) m = Math.max(m, Math.abs(ring[i]));
  return m;
};

const ringAbsXRange = (ring: Float32Array): [number, number] => {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    lo = Math.min(lo, ring[i]);
    hi = Math.max(hi, ring[i]);
  }
  return [lo, hi];
};

const ringAbsYRange = (ring: Float32Array): [number, number] => {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 1; i < ring.length; i += 2) {
    lo = Math.min(lo, ring[i]);
    hi = Math.max(hi, ring[i]);
  }
  return [lo, hi];
};

const forEachVertex = (mesh: AirframeMesh, fn: (x: number, y: number, z: number) => void): void => {
  for (let i = 0; i < mesh.positions.length; i += 3) {
    fn(mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]);
  }
};

const forEachRing = (plan: AirframePlan, fn: (ring: Float32Array) => void): void => {
  for (const ring of plan.rings) fn(ring);
};

const mirrorSymmetric = (mesh: AirframeMesh): boolean => {
  const n = mesh.positions.length / 3;
  for (let i = 0; i < n; i++) {
    const x = mesh.positions[i * 3];
    const y = mesh.positions[i * 3 + 1];
    const z = mesh.positions[i * 3 + 2];
    let found = false;
    for (let j = 0; j < n; j++) {
      if (
        Math.abs(mesh.positions[j * 3] + x) < 1e-6 &&
        Math.abs(mesh.positions[j * 3 + 1] - y) < 1e-6 &&
        Math.abs(mesh.positions[j * 3 + 2] - z) < 1e-6
      ) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
};

describe("buildAirframe invariants (every template and table entry)", () => {
  it("covers every family template and every table entry", () => {
    expect(SPECS.length).toBe(AIRFRAME_FAMILIES.length + Object.keys(AIRFRAME_TABLE).length);
  });

  for (const [name, spec] of SPECS) {
    describe(name, () => {
      const { mesh, plan } = buildAirframe(spec);
      const heli = isHeliFamily(spec.family);

      it("emits whole triangles with matching normals and u16-safe indices", () => {
        expect(mesh.indices.length % 3).toBe(0);
        expect(mesh.normals.length).toBe(mesh.positions.length);
        const triCount = mesh.indices.length / 3;
        expect(triCount).toBeGreaterThanOrEqual(150);
        // Budget guard, not a design limit: the 24-facet fuselage tube (the
        // 8-facet tube banded into a visible ladder at 200% icons — the
        // 2026-12-17 lattice report) puts the heaviest type at 556 tris
        // (E3TF/E8 rotodome four-ents). Still a few thousand tris across the
        // whole instanced set; the cap only catches accidental geometry
        // blowups.
        expect(triCount).toBeLessThanOrEqual(600);
        let maxIndex = 0;
        for (const idx of mesh.indices) maxIndex = Math.max(maxIndex, idx);
        expect(maxIndex).toBe(mesh.positions.length / 3 - 1);
        for (let i = 0; i < mesh.normals.length; i += 3) {
          const len = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
          expect(len, "unit normal").toBeCloseTo(1, 4);
        }
      });

      it("keeps every vertex finite and inside the envelope", () => {
        const r = (Math.max(spec.spanM, spec.lengthM) / 2) * 1.02;
        forEachVertex(mesh, (x, y, z) => {
          expect([x, y, z].every(Number.isFinite)).toBe(true);
          expect(Math.max(Math.abs(x), Math.abs(y))).toBeLessThanOrEqual(r);
          expect(Math.abs(z)).toBeLessThanOrEqual(spec.heightM * 1.02);
        });
      });

      it("is mirror-symmetric about x", () => {
        expect(mirrorSymmetric(mesh)).toBe(true);
      });

      it("emits no degenerate (zero-area) triangles", () => {
        // The fan-anchor bug (2026-12-18) emitted (v0, v1, v0) slivers for
        // every flipped quad and dropped the other half: zero-area tris in
        // the soup, lost area on discs/tails/wings.
        const p = mesh.positions;
        for (let t = 0; t < p.length; t += 9) {
          const ux = p[t + 3] - p[t];
          const uy = p[t + 4] - p[t + 1];
          const uz = p[t + 5] - p[t + 2];
          const vx = p[t + 6] - p[t];
          const vy = p[t + 7] - p[t + 1];
          const vz = p[t + 8] - p[t + 2];
          const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
          expect(area2, "triangle area").toBeGreaterThan(1e-9);
        }
      });

      if (spec.rotor) {
        it("covers the rotor disc annulus with no radial gaps", () => {
          // Sample the mid-annulus ring at the disc plane: every angle must
          // land inside a disc triangle (the starburst was uncovered wedges
          // at each 15° boundary).
          const p = mesh.positions;
          const byZ = new Map<number, Array<[[number, number], [number, number], [number, number]]>>();
          for (let t = 0; t < p.length; t += 9) {
            const z = p[t + 2];
            if (Math.abs(p[t + 5] - z) > 1e-9 || Math.abs(p[t + 8] - z) > 1e-9) continue;
            const list = byZ.get(z) ?? [];
            list.push([[p[t], p[t + 1]], [p[t + 3], p[t + 4]], [p[t + 6], p[t + 7]]]);
            byZ.set(z, list);
          }
          let discZ = 0;
          let best = 0;
          for (const [z, tris] of byZ) {
            if (tris.length > best) {
              best = tris.length;
              discZ = z;
            }
          }
          const tris = byZ.get(discZ)!;
          expect(tris.length).toBe(48);
          let cx = 0;
          let cy = 0;
          const pts: Array<[number, number]> = [];
          for (const tri of tris) {
            for (const pt of tri) {
              cx += pt[0] / (tris.length * 3);
              cy += pt[1] / (tris.length * 3);
              pts.push(pt);
            }
          }
          let rHi = 0;
          let rLo = Infinity;
          for (const [x, y] of pts) {
            const r = Math.hypot(x - cx, y - cy);
            rHi = Math.max(rHi, r);
            rLo = Math.min(rLo, r);
          }
          const rm = (rHi + rLo) / 2;
          const inside = (x: number, y: number): boolean =>
            tris.some(([a, b, c]) => {
              const d0 = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
              const d1 = (c[0] - b[0]) * (y - b[1]) - (c[1] - b[1]) * (x - b[0]);
              const d2 = (a[0] - c[0]) * (y - c[1]) - (a[1] - c[1]) * (x - c[0]);
              return !((d0 < 0 || d1 < 0 || d2 < 0) && (d0 > 0 || d1 > 0 || d2 > 0));
            });
          for (let deg = 0; deg < 360; deg += 1) {
            // +0.37°: never sample exactly on a wedge boundary ray (a
            // measure-zero float artifact, not a gap).
            const a = ((deg + 0.37) * Math.PI) / 180;
            expect(inside(cx + rm * Math.sin(a), cy + rm * Math.cos(a)), `angle ${deg}`).toBe(true);
          }
        });
      }

      it("has the nose at +y and the tail at -y", () => {
        let yLo = Infinity;
        let yHi = -Infinity;
        forEachVertex(mesh, (_x, y) => {
          yLo = Math.min(yLo, y);
          yHi = Math.max(yHi, y);
        });
        expect(yHi).toBeGreaterThan(0);
        expect(yHi).toBeCloseTo(spec.lengthM / 2, -1);
        expect(yLo).toBeCloseTo(-spec.lengthM / 2, -1);
      });

      it("agrees between mesh and plan on the span", () => {
        let meshX = 0;
        forEachVertex(mesh, (x) => (meshX = Math.max(meshX, Math.abs(x))));
        let planX = 0;
        forEachRing(plan, (ring) => (planX = Math.max(planX, ringMaxAbsX(ring))));
        expect(planX).toBeGreaterThan(0);
        expect(Math.abs(meshX - planX)).toBeLessThanOrEqual(0.02 * spec.spanM);
      });

      it("emits closed rings", () => {
        expect(plan.rings.length).toBeGreaterThan(0);
        forEachRing(plan, (ring) => {
          expect(ring.length % 2).toBe(0);
          expect(ring.length).toBeGreaterThanOrEqual(8);
          expect([ring[0], ring[1]]).toEqual([ring[ring.length - 2], ring[ring.length - 1]]);
        });
      });

      if (heli) {
        it("rotorcraft part order: fuselage, fin, mast, disc", () => {
          expect(plan.rings.length).toBe(4);
          const [fus, finR, mast, disc] = plan.rings;
          expect(ringAbsYRange(fus)[1]).toBeCloseTo(spec.lengthM / 2, -1); // fuselage carries the nose
          expect(ringMaxAbsX(finR)).toBeLessThan(ringMaxAbsX(fus)); // fin is the thin one
          expect(ringMaxAbsX(mast)).toBeLessThan(ringMaxAbsX(fus)); // mast sits under the disc
          const d = spec.rotor!.diameterM;
          expect(ringMaxAbsX(disc)).toBeCloseTo(d / 2, 1);
        });

        it("disc plan ring is a full circle at the rotor radius", () => {
          const disc = plan.rings[plan.rings.length - 1];
          const d = spec.rotor!.diameterM;
          let cy = 0;
          const n = (disc.length - 2) / 2;
          for (let i = 1; i < disc.length - 2; i += 2) cy += disc[i];
          cy /= n;
          for (let i = 0; i < disc.length - 2; i += 2) {
            expect(Math.hypot(disc[i], disc[i + 1] - cy)).toBeCloseTo(d / 2, 1);
          }
        });
      } else {
        it("fixed-wing part order: wings, fuselage, nacelles…, tail, fin(s)[, mast, disc]", () => {
          const finCount = spec.fin.count ?? 1;
          const dome = spec.rotodome ? 2 : 0;
          const pods = spec.engines.count + (spec.engines.tailAux ?? 0);
          expect(plan.rings.length).toBe(3 + pods + finCount + dome);
          const [wings, fus, ...rest] = plan.rings;
          expect(ringMaxAbsX(wings)).toBeCloseTo(spec.spanM / 2, 1);
          expect(ringAbsYRange(fus)[1]).toBeCloseTo(spec.lengthM / 2, -1);
          expect(ringAbsYRange(fus)[0]).toBeCloseTo(-spec.lengthM / 2, -1);
          expect(ringMaxAbsX(wings)).toBeGreaterThan(ringMaxAbsX(fus));
          const tailRing = plan.rings[plan.rings.length - 1 - finCount - dome];
          const finRings = plan.rings.slice(plan.rings.length - finCount - dome, plan.rings.length - dome);
          for (const finRing of finRings) {
            expect(ringMaxAbsX(finRing)).toBeLessThan(ringMaxAbsX(wings));
          }
          const nacelles = rest;
          expect(nacelles.length).toBe(pods + 1 + finCount + dome);
          for (const nac of nacelles.slice(0, pods)) {
            const [lo, hi] = ringAbsXRange(nac);
            expect(Math.abs(lo)).toBeLessThan(spec.spanM / 2);
            expect(Math.abs(hi)).toBeLessThan(spec.spanM / 2);
          }
          expect(ringMaxAbsX(tailRing)).toBeCloseTo(spec.tail.spanM / 2, 5);
        });
      }
    });
  }

  it("never mutates the spec (deep-frozen inputs)", () => {
    for (const [, spec] of SPECS) {
      const frozen = deepFreeze(structuredClone(spec));
      expect(() => buildAirframe(frozen)).not.toThrow();
    }
  });
});

describe("buildAirframe shapes follow the configuration", () => {
  it("rotor diameter reaches the widest plan point on rotorcraft", () => {
    const { plan } = buildAirframe(FAMILY_TEMPLATES.milheli);
    let max = 0;
    forEachRing(plan, (ring) => (max = Math.max(max, ringMaxAbsX(ring))));
    expect(max).toBeCloseTo(FAMILY_TEMPLATES.milheli.rotor!.diameterM / 2, 1);
  });

  it("the E-3 rotodome reads as a wide disc over the aft fuselage", () => {
    const e3 = airframeFor("E3TF")!;
    const { plan } = buildAirframe(e3);
    const finRings = plan.rings.slice(3 + e3.engines.count, plan.rings.length - 2);
    expect(finRings.length).toBe(1);
    expect(ringMaxAbsX(finRings[0]), "fin stays a thin slab").toBeLessThan(1);
    const mast = plan.rings[plan.rings.length - 2];
    const disc = plan.rings[plan.rings.length - 1];
    let cy = 0;
    const n = (disc.length - 2) / 2;
    for (let i = 1; i < disc.length - 2; i += 2) cy += disc[i];
    cy /= n;
    expect(cy, "disc centered aft").toBeLessThan(0);
    const d = e3.rotodome!.diameterM;
    expect(ringMaxAbsX(disc)).toBeCloseTo(d / 2, 1);
    for (let i = 0; i < disc.length - 2; i += 2) {
      expect(Math.hypot(disc[i], disc[i + 1] - cy)).toBeCloseTo(d / 2, 1);
    }
    expect(ringMaxAbsX(mast)).toBeLessThan(ringMaxAbsX(finRings[0]) + 1);
  });

  it("a T-tail lifts the tailplane onto the fin top", () => {
    const crj = airframeFor("CRJ9")!;
    expect(crj.tail.tTail).toBe(true);
    const { mesh } = buildAirframe(crj);
    let maxZ = 0;
    const tipZs: number[] = [];
    forEachVertex(mesh, (x, _y, z) => {
      maxZ = Math.max(maxZ, z);
      if (Math.abs(Math.abs(x) - crj.tail.spanM / 2) < 1e-3) tipZs.push(z);
    });
    expect(tipZs.length).toBeGreaterThan(0);
    for (const z of tipZs) expect(z).toBeGreaterThan(maxZ * 0.85);
  });

  it("a conventional tailplane stays low on the fuselage", () => {
    const b738 = FAMILY_TEMPLATES.narrowbody;
    const { mesh } = buildAirframe(b738);
    let maxZ = 0;
    const tipZs: number[] = [];
    forEachVertex(mesh, (x, _y, z) => {
      maxZ = Math.max(maxZ, z);
      if (Math.abs(Math.abs(x) - b738.tail.spanM / 2) < 1e-3) tipZs.push(z);
    });
    expect(tipZs.length).toBeGreaterThan(0);
    for (const z of tipZs) expect(z).toBeLessThan(maxZ * 0.6);
  });

  it("rear-mounted nacelles sit at the aft fuselage, behind the wing TE", () => {
    const wingTeY = (spec: AirframeSpec, x: number): number => {
      const f = Math.abs(x) / (spec.wing.spanM / 2);
      const c = spec.wing.rootChordM + (spec.wing.tipChordM - spec.wing.rootChordM) * f;
      const q = (0.5 - spec.wing.posFwd) * spec.lengthM - Math.tan((spec.wing.sweepDeg * Math.PI) / 180) * Math.abs(x);
      return q - 0.25 * c;
    };
    const cases: Array<[string, number]> = [
      ["CRJ9", -0.3],
      ["E145", -0.3],
      ["A10", -0.3],
      ["C510", -0.28],
      ["GLEX", -0.28],
      ["GLF6", -0.28],
    ];
    for (const [k, station] of cases) {
      const spec = airframeFor(k)!;
      const { plan } = buildAirframe(spec);
      const nac = plan.rings[2];
      let yLo = Infinity;
      let yHi = -Infinity;
      for (let i = 1; i < nac.length - 2; i += 2) {
        yLo = Math.min(yLo, nac[i]);
        yHi = Math.max(yHi, nac[i]);
      }
      expect((yLo + yHi) / 2, `${k} station`).toBeCloseTo(station * spec.lengthM, 0);
      expect(yHi, `${k} behind the wing TE`).toBeLessThan(wingTeY(spec, (ringAbsXRange(nac)[0] + ringAbsXRange(nac)[1]) / 2));
    }
  });

  it("wing-engine nacelles sit inside the semispan, port and starboard", () => {
    const { plan } = buildAirframe(FAMILY_TEMPLATES.narrowbody);
    const nacelles = [plan.rings[2], plan.rings[3]];
    const hi = Math.max(...nacelles.map((n) => ringAbsXRange(n)[1]));
    const lo = Math.min(...nacelles.map((n) => ringAbsXRange(n)[0]));
    expect(hi).toBeLessThan(FAMILY_TEMPLATES.narrowbody.spanM / 2);
    expect(hi).toBeGreaterThan(0);
    expect(lo).toBeGreaterThan(-FAMILY_TEMPLATES.narrowbody.spanM / 2);
    expect(lo).toBeLessThan(0);
  });

  it("a trijet draws two wing pods and one centerline tail pod", () => {
    for (const k of ["DC10", "MD11"]) {
      const spec = airframeFor(k)!;
      expect(spec.engines.tailAux, k).toBe(1);
      const { mesh, plan } = buildAirframe(spec);
      const [port, stbd, aux] = plan.rings.slice(2, 5);
      const cx = (ring: Float32Array): number => (ringAbsXRange(ring)[0] + ringAbsXRange(ring)[1]) / 2;
      expect(cx(aux), `${k} aux pod on the centerline`).toBeCloseTo(0, 6);
      expect(cx(port) + cx(stbd), `${k} wing pods mirrored`).toBeCloseTo(0, 6);
      const [yLo, yHi] = ringAbsYRange(aux);
      expect(yLo, `${k} aux pod inside the tail`).toBeGreaterThan(-spec.lengthM / 2);
      expect(yHi, `${k} aux pod on the aft fuselage`).toBeLessThan(0);
      const twin = structuredClone(spec);
      delete twin.engines.tailAux;
      const delta = mesh.indices.length / 3 - buildAirframe(twin).mesh.indices.length / 3;
      expect(delta, `${k} aux pod drawn as one more nacelle`).toBe(40);
      expect(mirrorSymmetric(mesh), `${k} mirror symmetry with a centerline pod`).toBe(true);
    }
  });

  it("twin fins are a mirrored pair off the centerline", () => {
    const a10 = airframeFor("A10")!;
    const { plan } = buildAirframe(a10);
    const [left, right] = plan.rings.slice(plan.rings.length - 2);
    const cx = (ring: Float32Array): number => {
      let s = 0;
      for (let i = 0; i < ring.length - 2; i += 2) s += ring[i];
      return s / ((ring.length - 2) / 2);
    };
    expect(cx(right)).toBeGreaterThan(0);
    expect(cx(left)).toBeCloseTo(-cx(right), 6);
  });

  it("high and low wing mounts lift and drop the wing on the fuselage", () => {
    const tpl = FAMILY_TEMPLATES.piston;
    const fusHalf = Math.min(tpl.heightM * 0.34, tpl.fuselageWidthM) / 2;
    const withMount = (mount: "high" | "mid" | "low"): AirframeSpec => ({
      ...structuredClone(tpl),
      wing: { ...tpl.wing, mount },
    });
    const bandZ = (spec: AirframeSpec): [number, number] => {
      const { mesh } = buildAirframe(spec);
      const xOut = spec.fuselageWidthM / 2 + 1e-6;
      let lo = Infinity;
      let hi = -Infinity;
      forEachVertex(mesh, (x, y, z) => {
        if (Math.abs(y) < spec.lengthM * 0.25 && Math.abs(x) > xOut) {
          lo = Math.min(lo, z);
          hi = Math.max(hi, z);
        }
      });
      return [lo, hi];
    };
    // Mounts ride ON the fuselage shell (MOUNT_Z fractions of the fuselage
    // half-height): every band must stay embedded in the hull — a band fully
    // outside ±fusHalf is a wing floating clear of the airframe.
    const mid = bandZ(withMount("mid"));
    expect(mid[1]).toBeLessThan(fusHalf);
    const high = bandZ(withMount("high"));
    expect(high[1]).toBeGreaterThan(0);
    expect(high[0]).toBeLessThan(fusHalf);
    const low = bandZ(withMount("low"));
    expect(low[0]).toBeLessThan(0);
    expect(low[1]).toBeGreaterThan(-fusHalf);
  });

  it("wing-engine nacelles ride the mounted wing", () => {
    const dh8 = airframeFor("DH8D")!;
    const nacelleTopZ = (spec: AirframeSpec): number => {
      const { mesh } = buildAirframe(spec);
      // Outside the hull width: the fuselage top would otherwise dominate
      // the band at every mount.
      const xOut = spec.fuselageWidthM / 2 + 1e-6;
      let hi = -Infinity;
      forEachVertex(mesh, (x, y, z) => {
        if (Math.abs(y) < spec.lengthM * 0.15 && Math.abs(x) > xOut) hi = Math.max(hi, z);
      });
      return hi;
    };
    // Nacelles ride the wing station: the pod top tracks the mount height.
    const top = (mount: "high" | "mid" | "low"): number => {
      const spec = structuredClone(dh8);
      spec.wing.mount = mount;
      return nacelleTopZ(spec);
    };
    expect(top("high")).toBeGreaterThan(top("mid"));
    expect(top("mid")).toBeGreaterThan(top("low"));
  });
});
