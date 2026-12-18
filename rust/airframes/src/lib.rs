#![allow(static_mut_refs)]

// Airframe geometry kernel: the procedural-aircraft mesh and plan-view rings
// of `buildAirframe` (shared/airframes-gen.ts), ported 1:1 so type icons and
// globe meshes come off a wasm cdylib. The JS generator stays the permanent
// reference; this port mirrors its arithmetic, operation order, part emission
// order, and its flip-reversal fan (anchored at the first vertex of the
// winding — see face()), so outputs are bit-identical.
//
// Data contract (mirrored by src/map/airframes-kernel.ts):
// - Input: one row of STRIDE f64 words at byte offset `input`:
//     0 heli (0|1, family resolved caller-side)  14 tail.sweepDeg
//     1 spanM (carried, unused)                  15 tail.posAft
//     2 lengthM                                  16 tail.dihedralDeg
//     3 heightM                                  17 tail.tTail (0|1)
//     4 fuselageWidthM                           18 tail.mount   (0 high 1 mid 2 low)
//     5 wing.spanM                               19 fin.heightM
//     6 wing.posFwd                              20 fin.chordM
//     7 wing.rootChordM                          21 fin.sweepDeg
//     8 wing.tipChordM                           22 fin.count    (1|2)
//     9 wing.sweepDeg                            23 engines.count  (0..4)
//    10 wing.dihedralDeg                         24 engines.mount (0 wing 1 fuselage 2 tail)
//    11 wing.mount   (0 high 1 mid 2 low)        25 engines.tailAux (0|1)
//    12 tail.spanM                               26 rotorDiameterM    (0 = none)
//    13 tail.chordM                              27 rotodomeDiameterM (0 = none)
//   Absent-means-default fields (mount -> mid, fin.count -> 1, tailAux -> 0)
//   are resolved caller-side; rotor/rotodome absence is diameter 0. Values
//   outside those domains follow IEEE only; the kernel never traps.
// - Math.hypot(x, y, z) is the ECMAScript implementation-approximated
//   result; sqrt(x*x + y*y + z*z) matches bit-for-bit over this generator's
//   well-scaled cross products (bounded by the parity test).
// - Output: `build` writes f32 mesh positions/normals, u16 indices (the same
//   0..n-1 sequence a JS Uint16Array yields, wrapping identically), the plan
//   ring floats as f32, and each ring's float start offset as f32. The
//   measure exports (mesh_verts, plan_floats, plan_rings) run the identical
//   generation and answer the exact region sizes `build` demands.
// - Nothing allocates inside wasm (a count pass, then a write pass), so the
//   bump allocator stays clear of the linked libm tables: alloc_n starts
//   bumping at the top of the initial memory, above the static image.
//
// Exports never trap: bad pointers/sizes answer negative statuses.

use core::arch::wasm32::{memory_grow, memory_size};
use core::ptr::{read_unaligned, write_unaligned};

const PI: f64 = std::f64::consts::PI;

/// f64 words per spec row (row bytes always 8-aligned).
const STRIDE: usize = 28;

// Constants shared with shared/airframes-gen.ts — keep in sync.
const DEG: f64 = PI / 180.0;
const FUSELAGE_SIDES: usize = 24;
const NOSE_T: f64 = 0.22;
const TAIL_T: f64 = 0.72;
const ROTODOME_Y: f64 = -0.32;

// Input row field offsets (f64 indices).
const IN_HELI: usize = 0;
const IN_LENGTH: usize = 2;
const IN_HEIGHT: usize = 3;
const IN_FUS_W: usize = 4;
const IN_W_SPAN: usize = 5;
const IN_W_POS: usize = 6;
const IN_W_ROOT: usize = 7;
const IN_W_TIP: usize = 8;
const IN_W_SWEEP: usize = 9;
const IN_W_DIHED: usize = 10;
const IN_W_MOUNT: usize = 11;
const IN_T_SPAN: usize = 12;
const IN_T_CHORD: usize = 13;
const IN_T_SWEEP: usize = 14;
const IN_T_POS: usize = 15;
const IN_T_DIHED: usize = 16;
const IN_T_TTAIL: usize = 17;
const IN_T_MOUNT: usize = 18;
const IN_F_HEIGHT: usize = 19;
const IN_F_CHORD: usize = 20;
const IN_F_SWEEP: usize = 21;
const IN_F_COUNT: usize = 22;
const IN_E_COUNT: usize = 23;
const IN_E_MOUNT: usize = 24;
const IN_E_AUX: usize = 25;
const IN_ROTOR_D: usize = 26;
const IN_ROTODOME_D: usize = 27;

/// JS Math.min/max answer NaN when either input is NaN; f64::min/max do
/// not. Port the JS semantics so garbage maps to the same NaN outputs.
#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

#[inline]
fn surface_z(mount: f64, height_m: f64, width_m: f64) -> f64 {
    let k = match mount {
        0.0 => 0.8,  // high
        1.0 => 0.0,  // mid
        2.0 => -0.6, // low
        _ => f64::NAN,
    };
    // The FUSELAGE half-height (min(H·0.34, W)/2, as in add_fuselage) — H/2
    // put high/low surfaces clear of the hull. Mirrors JS verbatim.
    (js_min(height_m * 0.34, width_m) / 2.0) * k
}

fn r_fus(t: f64) -> f64 {
    if t < NOSE_T {
        let u = 1.0 - t / NOSE_T;
        1.0 - u * u
    } else if t > TAIL_T {
        let v = (t - TAIL_T) / (1.0 - TAIL_T);
        0.5 * (1.0 - 0.92 * (v * v))
    } else {
        1.0
    }
}

#[derive(Clone, Copy)]
struct Spec {
    heli: bool,
    length_m: f64,
    height_m: f64,
    fus_w: f64,
    w_span: f64,
    w_pos: f64,
    w_root: f64,
    w_tip: f64,
    w_sweep: f64,
    w_dihed: f64,
    w_mount: f64,
    t_span: f64,
    t_chord: f64,
    t_sweep: f64,
    t_pos: f64,
    t_dihed: f64,
    t_tt: bool,
    t_mount: f64,
    f_height: f64,
    f_chord: f64,
    f_sweep: f64,
    f_two: bool,
    e_count: f64,
    e_mount: f64,
    e_aux: f64,
    rotor_d: f64,
    rotodome_d: f64,
}

#[derive(Default)]
struct Counter {
    verts: usize,
    rings: usize,
    floats: usize,
}

trait VertSink {
    fn vert(&mut self, x: f64, y: f64, z: f64, nx: f64, ny: f64, nz: f64);
}

trait RingSink {
    fn start_ring(&mut self);
    fn point(&mut self, x: f64, y: f64);
}

impl VertSink for Counter {
    fn vert(&mut self, _x: f64, _y: f64, _z: f64, _nx: f64, _ny: f64, _nz: f64) {
        self.verts += 1;
    }
}

impl RingSink for Counter {
    fn start_ring(&mut self) {
        self.rings += 1;
    }
    fn point(&mut self, _x: f64, _y: f64) {
        self.floats += 2;
    }
}

struct MeshWriter {
    pos: usize,
    nor: usize,
    cur: usize, // f32 index
}

impl VertSink for MeshWriter {
    fn vert(&mut self, x: f64, y: f64, z: f64, nx: f64, ny: f64, nz: f64) {
        unsafe {
            let c = self.cur;
            let pos = self.pos as *mut f32;
            let nor = self.nor as *mut f32;
            write_unaligned(pos.add(c), x as f32);
            write_unaligned(pos.add(c + 1), y as f32);
            write_unaligned(pos.add(c + 2), z as f32);
            write_unaligned(nor.add(c), nx as f32);
            write_unaligned(nor.add(c + 1), ny as f32);
            write_unaligned(nor.add(c + 2), nz as f32);
        }
        self.cur += 3;
    }
}

struct PlanWriter {
    xy: usize,
    off: usize,
    cur: usize, // f32 index
    ring: usize,
}

impl RingSink for PlanWriter {
    fn start_ring(&mut self) {
        unsafe {
            write_unaligned((self.off as *mut f32).add(self.ring), self.cur as f32);
        }
        self.ring += 1;
    }
    fn point(&mut self, x: f64, y: f64) {
        unsafe {
            let xy = self.xy as *mut f32;
            write_unaligned(xy.add(self.cur), x as f32);
            write_unaligned(xy.add(self.cur + 1), y as f32);
        }
        self.cur += 2;
    }
}

/// One flat-shaded convex polygon — JS Mesh.face verbatim, fan anchored at the
/// first vertex of the (possibly reversed) winding (see header).
fn face<S: VertSink + ?Sized>(sink: &mut S, pts: &[[f64; 3]], refp: [f64; 3]) {
    let (ax, ay, az) = (pts[0][0], pts[0][1], pts[0][2]);
    let (bx, by, bz) = (pts[1][0], pts[1][1], pts[1][2]);
    let (cx, cy, cz) = (pts[2][0], pts[2][1], pts[2][2]);
    let mut nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    let mut ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    let mut nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    let mut len = (nx * nx + ny * ny + nz * nz).sqrt();
    if len == 0.0 || len.is_nan() {
        len = 1.0; // JS `|| 1`
    }
    nx /= len;
    ny /= len;
    nz /= len;
    let mut gx = 0.0;
    let mut gy = 0.0;
    let mut gz = 0.0;
    for p in pts {
        gx += p[0];
        gy += p[1];
        gz += p[2];
    }
    let n = pts.len();
    gx = gx / n as f64 - refp[0];
    gy = gy / n as f64 - refp[1];
    gz = gz / n as f64 - refp[2];
    let flip = nx * gx + ny * gy + nz * gz < 0.0;
    let (snx, sny, snz) = if flip { (-nx, -ny, -nz) } else { (nx, ny, nz) };
    let mut i = 1usize;
    // Fan anchored at the first vertex of the (possibly reversed) winding —
    // mirroring the JS fix: a literal 0 anchor emitted a degenerate sliver
    // and dropped one half of every flipped quad.
    let k0 = if flip { n - 1 } else { 0 };
    while i + 1 < n {
        let ki = if flip { n - 1 - i } else { i };
        let kj = if flip { n - 1 - (i + 1) } else { i + 1 };
        for k in [k0, ki, kj] {
            sink.vert(pts[k][0], pts[k][1], pts[k][2], snx, sny, snz);
        }
        i += 1;
    }
}

fn add_fuselage<S: VertSink + ?Sized>(sink: &mut S, l: f64, width_m: f64, height_m: f64) {
    let yy = |t: f64| l / 2.0 - t * l;
    let r_half_w = width_m / 2.0;
    let fus_h = js_min(height_m * 0.34, width_m);
    let r_half_z = fus_h / 2.0;
    let station = |t: f64, k: usize| -> [f64; 3] {
        let a = (k as f64 * 2.0 * PI) / FUSELAGE_SIDES as f64;
        let f = r_fus(t);
        [r_half_w * f * a.sin(), yy(t), r_half_z * f * a.cos()]
    };
    let edges = [0.0f64, 0.09, 0.3, 0.51, 0.73, 0.94, 1.0];
    let (t0, t1) = (edges[1], edges[edges.len() - 2]);
    let apex = |t: f64| -> [f64; 3] { [0.0, yy(t), 0.0] };
    for i in 0..FUSELAGE_SIDES {
        let j = (i + 1) % FUSELAGE_SIDES;
        for e in 1..edges.len() - 1 {
            let (ta, tb) = (edges[e], edges[e + 1]);
            face(
                sink,
                &[station(ta, i), station(ta, j), station(tb, j), station(tb, i)],
                [0.0, yy((ta + tb) / 2.0), 0.0],
            );
        }
        face(
            sink,
            &[apex(0.0), station(t0, i), station(t0, j)],
            [0.0, yy(t0 / 2.0), 0.0],
        );
        face(
            sink,
            &[apex(1.0), station(t1, j), station(t1, i)],
            [0.0, yy((1.0 + t1) / 2.0), 0.0],
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn add_lift_surface<S: VertSink + ?Sized>(
    sink: &mut S,
    x_half: f64,
    y_q: f64,
    c_root: f64,
    c_tip: f64,
    sweep_deg: f64,
    dihedral_deg: f64,
    z_base: f64,
) {
    let tan_s = (sweep_deg * DEG).tan();
    let tan_d = (dihedral_deg * DEG).tan();
    for side in [-1.0f64, 1.0] {
        let corner = |edge_le: bool, top: bool, f: f64| -> [f64; 3] {
            let c = c_root + (c_tip - c_root) * f;
            let thk = 0.12 * (c_root + (c_tip - c_root) * f);
            let y = y_q + (if edge_le { 0.75 } else { -0.25 }) * c - tan_s * f * x_half;
            [
                side * f * x_half,
                y,
                z_base + tan_d * f * x_half + (if top { 1.0 } else { -1.0 }) * thk / 2.0,
            ]
        };
        let r0 = (side * x_half) / 2.0;
        let r1 = y_q - (tan_s * x_half) / 2.0;
        let r2 = z_base + (tan_d * x_half) / 2.0;
        face(
            sink,
            &[corner(true, true, 0.0), corner(false, true, 0.0), corner(false, true, 1.0), corner(true, true, 1.0)],
            [r0, r1, r2 + 1.0], // top
        );
        face(
            sink,
            &[corner(true, false, 0.0), corner(false, false, 0.0), corner(false, false, 1.0), corner(true, false, 1.0)],
            [r0, r1, r2 - 1.0], // bottom
        );
        face(
            sink,
            &[corner(true, true, 0.0), corner(true, false, 0.0), corner(true, false, 1.0), corner(true, true, 1.0)],
            [r0, r1 + 1.0, r2], // leading edge
        );
        face(
            sink,
            &[corner(false, true, 0.0), corner(false, false, 0.0), corner(false, false, 1.0), corner(false, true, 1.0)],
            [r0, r1 - 1.0, r2], // trailing edge
        );
        face(
            sink,
            &[corner(true, true, 1.0), corner(true, false, 1.0), corner(false, false, 1.0), corner(false, true, 1.0)],
            [r0 + side, r1, r2], // tip
        );
    }
}

fn add_nacelle<S: VertSink + ?Sized>(sink: &mut S, x_c: f64, y_c: f64, z_c: f64, dia: f64, len: f64) {
    let r = dia / 2.0;
    let ring = |end: f64, k: usize| -> [f64; 3] {
        let a = (k as f64 * 2.0 * PI) / 10.0;
        [x_c + r * a.sin(), y_c + end * len * 0.5, z_c + r * a.cos()]
    };
    let ref_ = [x_c, y_c, z_c];
    for k in 0..10usize {
        let j = (k + 1) % 10;
        face(
            sink,
            &[ring(1.0, k), ring(1.0, j), ring(-1.0, j), ring(-1.0, k)],
            ref_,
        );
        face(
            sink,
            &[ring(1.0, k), ring(1.0, j), [x_c, y_c + len * 0.5, z_c]],
            ref_,
        );
        face(
            sink,
            &[ring(-1.0, j), ring(-1.0, k), [x_c, y_c - len * 0.5, z_c]],
            ref_,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn add_fin_prism<S: VertSink + ?Sized>(
    sink: &mut S,
    x_c: f64,
    y_root_le: f64,
    y_tip_le: f64,
    c_root: f64,
    c_tip: f64,
    z_base: f64,
    z_top: f64,
) {
    // Fin plate thickness ~22% of chord (was 14%): edge-on at oblique
    // attitudes a thinner plate projects under a pixel at icon scale and the
    // T-tail tailplane reads detached from the fuselage. Mirrors JS.
    let t_r = c_root * 0.11;
    let t_t = c_tip * 0.11;
    let corner = |side: f64, top: bool, le: bool| -> [f64; 3] {
        let t = if top { t_t } else { t_r };
        let y = if top {
            if le {
                y_tip_le
            } else {
                y_tip_le - c_tip
            }
        } else if le {
            y_root_le
        } else {
            y_root_le - c_root
        };
        [x_c + side * t, y, if top { z_top } else { z_base }]
    };
    let ref_ = [x_c, y_root_le - c_root / 2.0, (z_base + z_top) / 2.0];
    for side in [-1.0f64, 1.0] {
        face(
            sink,
            &[corner(side, false, true), corner(side, false, false), corner(side, true, false), corner(side, true, true)],
            [x_c + side, ref_[1], ref_[2]], // side face
        );
    }
    face(
        sink,
        &[corner(-1.0, false, true), corner(1.0, false, true), corner(1.0, true, true), corner(-1.0, true, true)],
        [x_c, y_root_le + 1.0, ref_[2]], // leading edge
    );
    face(
        sink,
        &[corner(-1.0, false, false), corner(1.0, false, false), corner(1.0, true, false), corner(-1.0, true, false)],
        [x_c, y_root_le - c_root - 1.0, ref_[2]], // trailing edge
    );
    face(
        sink,
        &[corner(-1.0, true, true), corner(1.0, true, true), corner(1.0, true, false), corner(-1.0, true, false)],
        ref_, // tip cap
    );
}

fn disc24(radius: f64, y_c: f64) -> [[f64; 2]; 24] {
    let mut pts = [[0.0f64; 2]; 24];
    for k in 0..24usize {
        let a = (k as f64 * 2.0 * PI) / 24.0;
        pts[k] = [radius * a.sin(), y_c + radius * a.cos()];
    }
    pts
}

fn mast_box(y_c: f64, mast: f64, base: f64) -> [[f64; 3]; 4] {
    [
        [-mast, y_c - mast, base],
        [mast, y_c - mast, base],
        [mast, y_c + mast, base],
        [-mast, y_c + mast, base],
    ]
}

fn add_rotor<S: VertSink + ?Sized>(sink: &mut S, s: &Spec, y_h: f64) {
    let d = s.rotor_d;
    let hub_z = s.height_m * 0.72;
    let mast = s.fus_w * 0.18;
    let top = hub_z + 0.04 * d;
    let base = js_min(s.height_m * 0.34, s.fus_w) * 0.5;
    let box_ = mast_box(y_h, mast, base);
    let ref_ = [0.0, y_h, (base + top) / 2.0];
    for k in 0..4usize {
        let j = (k + 1) % 4;
        face(
            sink,
            &[box_[k], box_[j], [box_[j][0], box_[j][1], top], [box_[k][0], box_[k][1], top]],
            ref_,
        );
    }
    face(
        sink,
        &[
            [box_[0][0], box_[0][1], top],
            [box_[1][0], box_[1][1], top],
            [box_[2][0], box_[2][1], top],
            [box_[3][0], box_[3][1], top],
        ],
        ref_,
    );
    let seg = 24usize;
    let r_o = d / 2.0;
    let r_i = d * 0.12;
    for k in 0..seg {
        let a = (k as f64 * 2.0 * PI) / seg as f64;
        let b = (((k + 1) as f64) * 2.0 * PI) / seg as f64;
        face(
            sink,
            &[
                [r_o * a.sin(), y_h + r_o * a.cos(), hub_z],
                [r_o * b.sin(), y_h + r_o * b.cos(), hub_z],
                [r_i * b.sin(), y_h + r_i * b.cos(), hub_z],
                [r_i * a.sin(), y_h + r_i * a.cos(), hub_z],
            ],
            [0.0, y_h, hub_z - 1.0],
        );
    }
    let tr_z = s.height_m * 0.22;
    let tr_y = -s.length_m / 2.0 + d * 0.34;
    let tr_o = d * 0.16;
    let tr_i = d * 0.06;
    for k in 0..8usize {
        let a = (k as f64 * 2.0 * PI) / 8.0;
        let b = (((k + 1) as f64) * 2.0 * PI) / 8.0;
        face(
            sink,
            &[
                [0.0, tr_y + tr_o * a.sin(), tr_z + tr_o * a.cos()],
                [0.0, tr_y + tr_o * b.sin(), tr_z + tr_o * b.cos()],
                [0.0, tr_y + tr_i * b.sin(), tr_z + tr_i * b.cos()],
                [0.0, tr_y + tr_i * a.sin(), tr_z + tr_i * a.cos()],
            ],
            [-1.0, tr_y, tr_z],
        );
    }
}

fn add_rotodome<S: VertSink + ?Sized>(sink: &mut S, s: &Spec, y_c: f64) {
    let d = s.rotodome_d;
    let hub_z = s.height_m - d * 0.12;
    let mast = s.fus_w * 0.18;
    // Mast root at the fuselage centerline, not tangent on top: a tangent root
    // split the silhouette at oblique attitudes (rotodome read as a detached
    // chunk in the 2026-12-18 shots). Mirrors JS.
    let base = 0.0;
    let box_ = mast_box(y_c, mast, base);
    let ref_ = [0.0, y_c, (base + hub_z) / 2.0];
    for k in 0..4usize {
        let j = (k + 1) % 4;
        face(
            sink,
            &[box_[k], box_[j], [box_[j][0], box_[j][1], hub_z], [box_[k][0], box_[k][1], hub_z]],
            ref_,
        );
    }
    face(
        sink,
        &[
            [box_[0][0], box_[0][1], hub_z],
            [box_[1][0], box_[1][1], hub_z],
            [box_[2][0], box_[2][1], hub_z],
            [box_[3][0], box_[3][1], hub_z],
        ],
        ref_,
    );
    let seg = 24usize;
    let r_o = d / 2.0;
    let r_i = d * 0.12;
    for k in 0..seg {
        let a = (k as f64 * 2.0 * PI) / seg as f64;
        let b = (((k + 1) as f64) * 2.0 * PI) / seg as f64;
        face(
            sink,
            &[
                [r_o * a.sin(), y_c + r_o * a.cos(), hub_z],
                [r_o * b.sin(), y_c + r_o * b.cos(), hub_z],
                [r_i * b.sin(), y_c + r_i * b.cos(), hub_z],
                [r_i * a.sin(), y_c + r_i * a.cos(), hub_z],
            ],
            [0.0, y_c, hub_z - 1.0],
        );
    }
}

struct FinGeom {
    y_root_le: f64,
    y_tip_le: f64,
    c_root: f64,
    c_tip: f64,
    z_base: f64,
    z_top: f64,
}

fn fin_geom(s: &Spec, heli: bool) -> FinGeom {
    let l = s.length_m;
    let fus_h = js_min(s.height_m * 0.34, s.fus_w);
    let z_base = (fus_h / 2.0) * r_fus(1.0) * 0.8;
    let z_top = if heli {
        z_base + s.f_height
    } else {
        js_min(z_base + s.f_height * 1.5, s.height_m * 0.98)
    };
    let c_root = s.f_chord;
    let c_tip = c_root * 0.45;
    let mut y_root_le = -l / 2.0 + c_root * 1.25;
    let mut y_tip_le = y_root_le - (s.f_sweep * DEG).tan() * s.f_height;
    let nudge = js_max(0.0, -l / 2.0 - js_min(y_root_le - c_root, y_tip_le - c_tip));
    y_root_le += nudge;
    y_tip_le += nudge;
    FinGeom {
        y_root_le,
        y_tip_le,
        c_root,
        c_tip,
        z_base,
        z_top,
    }
}

#[derive(Clone, Copy)]
struct Pod {
    x: f64,
    y: f64,
    z: f64,
    dia: f64,
    len: f64,
}

fn nacelles(s: &Spec) -> ([Pod; 5], usize) {
    let mut out = [Pod { x: 0.0, y: 0.0, z: 0.0, dia: 0.0, len: 0.0 }; 5];
    let mut c = 0usize;
    let n = s.e_count;
    let aux = if s.e_aux.is_finite() { (s.e_aux as i32).clamp(0, 1) } else { 0 };
    if n == 0.0 && aux == 0 {
        return (out, 0);
    }
    let l = s.length_m;
    let fus_h = js_min(s.height_m * 0.34, s.fus_w);
    if n == 1.0 {
        out[c] = if s.e_mount == 0.0 {
            Pod { x: 0.0, y: l * 0.36, z: 0.0, dia: s.fus_w * 0.42, len: l * 0.13 }
        } else {
            Pod { x: 0.0, y: -l * 0.12, z: 0.0, dia: s.fus_w * 0.5, len: l * 0.25 }
        };
        c += 1;
    } else if n > 1.0 {
        let dia = if n == 4.0 {
            js_max(fus_h * 0.36, s.fus_w * 0.18)
        } else {
            js_max(fus_h * 0.44, s.fus_w * 0.18)
        };
        let len = if n == 4.0 { dia * 1.5 } else { dia * 1.25 };
        if s.e_mount == 0.0 {
            let wing_z = surface_z(s.w_mount, s.height_m, s.fus_w);
            let n_fr = if n == 2.0 { 1 } else { 2 };
            for fi in 0..n_fr {
                let f = if n_fr == 1 { 0.3 } else if fi == 0 { 0.27 } else { 0.55 };
                for side in [-1.0f64, 1.0] {
                    let x = side * f * (s.w_span / 2.0);
                    let y = (0.5 - s.w_pos) * l - (s.w_sweep * DEG).tan() * x.abs();
                    let z = wing_z + (s.w_dihed * DEG).tan() * x.abs();
                    out[c] = Pod { x, y, z: z - dia * 0.62, dia, len };
                    c += 1;
                }
            }
        } else {
            // Side pods sit ON the aft-fuselage ellipse (ring center on the
            // surface, half embedded): the old outboard centers (0.75/0.6 · W)
            // floated the pods clear of the hull — detached-empennage fragments
            // and stray slivers in the 2026-12-18 oblique shots. Mirrors JS.
            let tail_mount = s.e_mount == 2.0;
            let t = if tail_mount { 0.8 } else { 0.78 };
            let (sa, ca) = if tail_mount { (0.8, 0.6) } else { (0.85, 0.53) };
            let rx = (s.fus_w / 2.0) * r_fus(t);
            let rz = (fus_h / 2.0) * r_fus(t);
            for side in [-1.0f64, 1.0] {
                out[c] = Pod {
                    x: side * rx * sa,
                    y: if tail_mount { -l * 0.3 } else { -l * 0.28 },
                    z: rz * ca,
                    dia,
                    len,
                };
                c += 1;
            }
        }
    }
    for _ in 0..aux {
        let fin_y = fin_geom(s, false).y_root_le;
        let dia = js_max(fus_h * 0.5, s.fus_w * 0.24);
        out[c] = Pod { x: 0.0, y: fin_y, z: fus_h * 0.4, dia, len: dia * 1.5 };
        c += 1;
    }
    (out, c)
}

fn fin_xs(s: &Spec) -> ([f64; 2], usize) {
    if s.f_two {
        ([-s.fus_w, s.fus_w], 2)
    } else {
        ([0.0, 0.0], 1)
    }
}

fn build_mesh<S: VertSink + ?Sized>(sink: &mut S, s: &Spec) {
    let l = s.length_m;
    add_fuselage(sink, l, s.fus_w, s.height_m);

    let fin = fin_geom(s, s.heli);
    let (xs, n_fin) = fin_xs(s);
    for i in 0..n_fin {
        add_fin_prism(sink, xs[i], fin.y_root_le, fin.y_tip_le, fin.c_root, fin.c_tip, fin.z_base, fin.z_top);
    }

    if !s.heli {
        add_lift_surface(
            sink,
            s.w_span / 2.0,
            (0.5 - s.w_pos) * l,
            s.w_root,
            s.w_tip,
            s.w_sweep,
            s.w_dihed,
            surface_z(s.w_mount, s.height_m, s.fus_w),
        );
        add_lift_surface(
            sink,
            s.t_span / 2.0,
            (0.5 - s.t_pos) * l,
            s.t_chord,
            s.t_chord * 0.5,
            s.t_sweep,
            s.t_dihed,
            if s.t_tt { fin.z_top } else { surface_z(s.t_mount, s.height_m, s.fus_w) },
        );
        let (pods, n_pods) = nacelles(s);
        for i in 0..n_pods {
            let g = pods[i];
            add_nacelle(sink, g.x, g.y, g.z, g.dia, g.len);
        }
    } else if s.rotor_d != 0.0 {
        add_rotor(sink, s, l * 0.02); // hub near mid-length: the disc stays inside the envelope
    }
    if !s.heli && s.rotodome_d != 0.0 {
        add_rotodome(sink, s, ROTODOME_Y * l);
    }
}

fn closed_ring<S: RingSink + ?Sized>(sink: &mut S, pts: &[[f64; 2]]) {
    sink.start_ring();
    for p in pts {
        sink.point(p[0], p[1]);
    }
    sink.point(pts[0][0], pts[0][1]);
}

fn wing_plan_ring<S: RingSink + ?Sized>(sink: &mut S, y_q: f64, span: f64, c_root: f64, c_tip: f64, sweep_deg: f64) {
    let tan_s = (sweep_deg * DEG).tan();
    let x_t = span / 2.0;
    let r_le = y_q + 0.75 * c_root;
    let t_le = y_q - tan_s * x_t + 0.75 * c_tip;
    closed_ring(
        sink,
        &[
            [0.0, r_le],
            [x_t, t_le],
            [x_t, t_le - c_tip],
            [0.0, r_le - c_root],
            [-x_t, t_le - c_tip],
            [-x_t, t_le],
        ],
    );
}

fn rect_plan_ring<S: RingSink + ?Sized>(sink: &mut S, x_c: f64, y_c: f64, half_w: f64, half_l: f64) {
    closed_ring(
        sink,
        &[
            [x_c - half_w, y_c - half_l],
            [x_c + half_w, y_c - half_l],
            [x_c + half_w, y_c + half_l],
            [x_c - half_w, y_c + half_l],
        ],
    );
}

fn ellipse_plan_ring<S: RingSink + ?Sized>(sink: &mut S, width_m: f64, length_m: f64) {
    let mut pts = [[0.0f64; 2]; 24];
    for k in 0..24usize {
        let a = (k as f64 * 2.0 * PI) / 24.0;
        pts[k] = [(width_m / 2.0) * a.sin(), (length_m / 2.0) * a.cos()];
    }
    closed_ring(sink, &pts);
}

fn build_plan<S: RingSink + ?Sized>(sink: &mut S, s: &Spec) {
    let l = s.length_m;
    if !s.heli {
        wing_plan_ring(sink, (0.5 - s.w_pos) * l, s.w_span, s.w_root, s.w_tip, s.w_sweep);
    }
    ellipse_plan_ring(sink, s.fus_w, l);
    if !s.heli {
        let (pods, n_pods) = nacelles(s);
        for i in 0..n_pods {
            let g = pods[i];
            rect_plan_ring(sink, g.x, g.y, g.dia / 2.0, g.len / 2.0);
        }
        wing_plan_ring(sink, (0.5 - s.t_pos) * l, s.t_span, s.t_chord, s.t_chord * 0.5, s.t_sweep);
    }
    let fin = fin_geom(s, s.heli);
    let t_x = fin.c_root * 0.07;
    let bar_te = js_min(fin.y_root_le - fin.c_root, fin.y_tip_le - fin.c_tip);
    let (xs, n_fin) = fin_xs(s);
    for i in 0..n_fin {
        rect_plan_ring(sink, xs[i], (fin.y_root_le + bar_te) / 2.0, t_x, (fin.y_root_le - bar_te) / 2.0);
    }
    if s.rotodome_d != 0.0 {
        let y_c = ROTODOME_Y * l;
        rect_plan_ring(sink, 0.0, y_c, s.fus_w * 0.18, s.fus_w * 0.18);
        let d = disc24(s.rotodome_d / 2.0, y_c);
        closed_ring(sink, &d);
    }
    if s.heli && s.rotor_d != 0.0 {
        let y_h = l * 0.02;
        rect_plan_ring(sink, 0.0, y_h, s.fus_w * 0.18, s.fus_w * 0.18);
        let d = disc24(s.rotor_d / 2.0, y_h);
        closed_ring(sink, &d);
    }
}

unsafe fn fits(ptr: i32, bytes: usize) -> bool {
    if ptr < 0 {
        return false;
    }
    match (ptr as usize).checked_add(bytes) {
        Some(end) => end <= memory_size(0) * 65536,
        None => false,
    }
}

unsafe fn parse(input: i32) -> Spec {
    let rec = |k: usize| -> f64 { read_unaligned((input as usize + k * 8) as *const f64) };
    Spec {
        heli: rec(IN_HELI) != 0.0,
        length_m: rec(IN_LENGTH),
        height_m: rec(IN_HEIGHT),
        fus_w: rec(IN_FUS_W),
        w_span: rec(IN_W_SPAN),
        w_pos: rec(IN_W_POS),
        w_root: rec(IN_W_ROOT),
        w_tip: rec(IN_W_TIP),
        w_sweep: rec(IN_W_SWEEP),
        w_dihed: rec(IN_W_DIHED),
        w_mount: rec(IN_W_MOUNT),
        t_span: rec(IN_T_SPAN),
        t_chord: rec(IN_T_CHORD),
        t_sweep: rec(IN_T_SWEEP),
        t_pos: rec(IN_T_POS),
        t_dihed: rec(IN_T_DIHED),
        t_tt: rec(IN_T_TTAIL) != 0.0,
        t_mount: rec(IN_T_MOUNT),
        f_height: rec(IN_F_HEIGHT),
        f_chord: rec(IN_F_CHORD),
        f_sweep: rec(IN_F_SWEEP),
        f_two: rec(IN_F_COUNT) == 2.0,
        e_count: rec(IN_E_COUNT),
        e_mount: rec(IN_E_MOUNT),
        e_aux: rec(IN_E_AUX),
        rotor_d: rec(IN_ROTOR_D),
        rotodome_d: rec(IN_ROTODOME_D),
    }
}

unsafe fn count_all(s: &Spec) -> Counter {
    let mut c = Counter::default();
    build_mesh(&mut c, s);
    build_plan(&mut c, s);
    c
}

/// Bump-allocate `n` bytes (8-aligned) from linear memory, growing memory
/// when needed. Answers the byte offset, 0 on failure. Nothing is ever
/// freed. The bump starts at the top of the initial memory — above the
/// linked libm tables and the stack — so a std allocation can never land
/// under a live region.
#[no_mangle]
pub extern "C" fn alloc_n(n: i32) -> i32 {
    if n < 0 {
        return 0;
    }
    unsafe {
        if BUMP == 0 {
            BUMP = memory_size(0) * 65536;
        }
        let size = ((n as usize) + 7) & !7;
        if size == 0 {
            return 8; // alloc_n(0) answers a non-zero offset (never used)
        }
        let start = (BUMP + 7) & !7;
        let need = match start.checked_add(size) {
            Some(v) => v,
            None => return 0,
        };
        let have = memory_size(0) * 65536;
        if need > have {
            let pages = (need - have + 65535) / 65536;
            let before = memory_size(0);
            memory_grow(0, pages);
            if memory_size(0) == before {
                return 0; // grow refused
            }
        }
        if start > i32::MAX as usize {
            return 0;
        }
        BUMP = need;
        start as i32
    }
}

static mut BUMP: usize = 0;

/// Answer the exact vertex count (index count and positions/normals per-vertex
/// counts follow) for the spec row at `input`. Negative = bad pointer.
#[no_mangle]
pub extern "C" fn mesh_verts(input: i32) -> i32 {
    unsafe {
        if !fits(input, STRIDE * 8) {
            return -1;
        }
        let s = parse(input);
        count_all(&s).verts as i32
    }
}

/// Answer the exact plan ring count. Negative = bad pointer.
#[no_mangle]
pub extern "C" fn plan_rings(input: i32) -> i32 {
    unsafe {
        if !fits(input, STRIDE * 8) {
            return -1;
        }
        let s = parse(input);
        count_all(&s).rings as i32
    }
}

/// Answer the exact plan ring float count. Negative = bad pointer.
#[no_mangle]
pub extern "C" fn plan_floats(input: i32) -> i32 {
    unsafe {
        if !fits(input, STRIDE * 8) {
            return -1;
        }
        let s = parse(input);
        count_all(&s).floats as i32
    }
}

/// Build the airframe for the spec row at `input` into the caller's regions,
/// which must be sized exactly as the measure exports answered (a mismatch
/// means the regions were measured from a different row).
///
/// 0 = ok; -1 = bad argument/region bounds; -2 = size/count mismatch
/// (count-pass vs write-pass divergence — an internal ABI drift).
///
/// # Safety
/// Pointers/counts are caller promises; every access is bounds-checked
/// against the linear-memory size and read/write unaligned.
#[no_mangle]
pub unsafe extern "C" fn build(
    input: i32,
    mesh_pos: i32,
    mesh_nor: i32,
    mesh_idx: i32,
    plan_xy: i32,
    plan_off: i32,
    verts: i32,
    floats: i32,
    rings: i32,
) -> i32 {
    if !fits(input, STRIDE * 8) || verts < 0 || floats < 0 || rings < 0 {
        return -1;
    }
    let s = parse(input);
    let c = count_all(&s);
    if c.verts as i32 != verts || c.floats as i32 != floats || c.rings as i32 != rings {
        return -2;
    }
    if !fits(mesh_pos, c.verts * 12)
        || !fits(mesh_nor, c.verts * 12)
        || !fits(mesh_idx, c.verts * 2)
        || !fits(plan_xy, c.floats * 4)
        || !fits(plan_off, c.rings * 4)
    {
        return -1;
    }
    for i in 0..c.verts {
        write_unaligned((mesh_idx as usize + i * 2) as *mut u16, i as u16);
    }
    let mut w = MeshWriter {
        pos: mesh_pos as usize,
        nor: mesh_nor as usize,
        cur: 0,
    };
    build_mesh(&mut w, &s);
    let mut p = PlanWriter {
        xy: plan_xy as usize,
        off: plan_off as usize,
        cur: 0,
        ring: 0,
    };
    build_plan(&mut p, &s);
    if w.cur != c.verts * 3 || p.cur != c.floats || p.ring != c.rings {
        return -2;
    }
    0
}
