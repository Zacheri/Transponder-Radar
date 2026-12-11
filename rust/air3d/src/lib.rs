// Air-3d vertex-bake kernel: the per-craft math of the MapLibre 3D altitude
// layer (leader-line vertices + attitude-rotated icon quads), ported 1:1
// from `buildAir3dBuffers` in src/map/air3d.ts so the hot loop runs as wasm.
//
// Data contract (mirrored by src/map/air3d-kernel.ts):
// - Input: `n` records of STRIDE f64 words at the byte offset `input`
//   (field offsets below). f64 inputs matter: JS computes this math in
//   f64 and only rounds when storing, and f32 inputs alone would move
//   high-altitude elevations ~1e-2 m before any kernel math happens.
// - Output: five f32 regions (byte offsets from `alloc_n`), written
//   exactly as JS Float32Array stores would (f64 math, f32 store).
// - The camera meters-per-px probe is NOT ported: its per-craft result
//   arrives baked into each record's `half_m` — the probe stays in JS.
//
// `bake` never traps: bad pointers/counts answer a negative status.

use core::ptr::{read_unaligned, write_unaligned};
use std::f64::consts::PI;

/// f64 words per input record (16 × 8 bytes: every record is 8-aligned).
const STRIDE: usize = 16;

// Constants shared with src/map/air3d.ts — keep in sync.
const FT_TO_M: f64 = 0.3048;
const GLOBE_RADIUS: f64 = 6371008.8;
const LINE_ALPHA: f64 = 0.7;
const MAX_MERC_LAT: f64 = 85.0511287798066;
const MAX_WALL_LAT: f64 = 85.05;

// Input record field offsets (f64 indices).
const IN_LON: usize = 0;
const IN_LAT: usize = 1;
const IN_ALT_FT: usize = 2; // raw altFt (null sent as 0); <=0/non-finite => ground
const IN_R: usize = 3;
const IN_G: usize = 4;
const IN_B: usize = 5;
const IN_HEADING: usize = 6; // deg (null sent as 0)
const IN_PITCH: usize = 7; // deg, smoothed flight-path angle (JS side)
const IN_BANK: usize = 8; // deg, tracker bank (JS side)
const IN_HALF_M: usize = 9; // half icon extent in world meters (probe folded in)
const IN_U0: usize = 10;
const IN_U1: usize = 11;
const IN_V_TOP: usize = 12;
const IN_V_BOTTOM: usize = 13;
const IN_HAS_QUAD: usize = 14; // 1.0 = the record contributes a quad

/// Corner (right, up) signs — two triangles: BL, BR, TR, BL, TR, TL.
const CORNER_SIGNS: [f64; 12] = [
    -1.0, -1.0, 1.0, -1.0, 1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, 1.0,
];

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

fn mercator_x(lon: f64) -> f64 {
    lon / 360.0 + 0.5
}

fn mercator_y(lat: f64) -> f64 {
    let clamped = js_min(MAX_MERC_LAT, js_max(-MAX_MERC_LAT, lat));
    let s = (clamped * PI / 180.0).sin();
    0.5 - ((1.0 + s) / (1.0 - s)).ln() / (4.0 * PI)
}

/// Bump-allocate `n` bytes (8-aligned) from linear memory, growing memory
/// when needed. Answers the byte offset, 0 on failure. Nothing is ever
/// freed: JS allocates its regions once per capacity and re-bakes in place.
#[no_mangle]
pub extern "C" fn alloc_n(n: i32) -> i32 {
    if n < 0 {
        return 0;
    }
    let size = ((n as usize) + 7) & !7;
    if size == 0 {
        return 8; // alloc_n(0) answers a non-zero offset (never used)
    }
    let start = unsafe { (BUMP + 7) & !7 };
    let need = match start.checked_add(size) {
        Some(v) => v,
        None => return 0,
    };
    let have = core::arch::wasm32::memory_size(0) * 65536;
    if need > have {
        let pages = (need - have + 65535) / 65536;
        let before = core::arch::wasm32::memory_size(0);
        core::arch::wasm32::memory_grow(0, pages);
        if core::arch::wasm32::memory_size(0) == before {
            return 0; // grow refused
        }
    }
    if start > i32::MAX as usize {
        return 0;
    }
    unsafe {
        BUMP = need;
    }
    start as i32
}

// The first 8 bytes are reserved so alloc_n can never answer 0 (0 is the
// failure sentinel for the JS loader).
static mut BUMP: usize = 8;

/// Bake one frame. All pointers are byte offsets from `alloc_n` and every
/// region must be sized exactly (a mismatch answers a negative status).
///
/// 0 = ok; -1 = bad argument/region bounds; -2 = quad-flag count mismatch.
///
/// # Safety
/// Pointers/counts are caller promises; every access is bounds-checked
/// against the linear-memory size and read/write unaligned (no aliasing
/// or alignment assumptions on offsets JS controls).
#[no_mangle]
pub unsafe extern "C" fn bake(
    input: i32,
    n: i32,
    n_quad: i32,
    exag: f64,
    line_pos: i32,
    line_col: i32,
    quad_pos: i32,
    quad_uv: i32,
    quad_col: i32,
) -> i32 {
    if n < 0 || n_quad < 0 || n_quad > n {
        return -1;
    }
    let n = n as usize;
    let nq = n_quad as usize;
    let mem = core::arch::wasm32::memory_size(0) * 65536;
    let fits = |ptr: i32, bytes: usize| -> bool {
        if ptr < 0 {
            return false;
        }
        match (ptr as usize).checked_add(bytes) {
            Some(end) => end <= mem,
            None => false,
        }
    };
    let in_bytes = n * STRIDE * 8;
    if !fits(input, in_bytes)
        || !fits(line_pos, n * 6 * 4)
        || !fits(line_col, n * 8 * 4)
        || !fits(quad_pos, nq * 18 * 4)
        || !fits(quad_uv, nq * 12 * 4)
        || !fits(quad_col, nq * 24 * 4)
    {
        return -1;
    }

    let inp = input as usize;
    let lp = line_pos as usize;
    let lc = line_col as usize;
    let qp = quad_pos as usize;
    let qu = quad_uv as usize;
    let qc = quad_col as usize;

    let mut q = 0usize;
    for i in 0..n {
        let rec =
            |k: usize| -> f64 { read_unaligned((inp + i * STRIDE * 8 + k * 8) as *const f64) };
        let lon = rec(IN_LON);
        let lat = rec(IN_LAT);
        let alt = rec(IN_ALT_FT);
        let x = mercator_x(lon);
        let y = mercator_y(lat);
        let z = if alt > 0.0 { alt * FT_TO_M * exag } else { 0.0 };
        let col_r = rec(IN_R);
        let col_g = rec(IN_G);
        let col_b = rec(IN_B);

        // Leader line: ground point -> altitude point, color at LINE_ALPHA.
        put_f32(lp + i * 24, x);
        put_f32(lp + i * 24 + 4, y);
        put_f32(lp + i * 24 + 8, 0.0);
        put_f32(lp + i * 24 + 12, x);
        put_f32(lp + i * 24 + 16, y);
        put_f32(lp + i * 24 + 20, z);
        for v in 0..2 {
            put_f32(lc + i * 32 + v * 16, col_r * LINE_ALPHA);
            put_f32(lc + i * 32 + v * 16 + 4, col_g * LINE_ALPHA);
            put_f32(lc + i * 32 + v * 16 + 8, col_b * LINE_ALPHA);
            put_f32(lc + i * 32 + v * 16 + 12, LINE_ALPHA);
        }

        if rec(IN_HAS_QUAD) == 0.0 {
            continue;
        }
        if q >= nq {
            return -2;
        }

        // Body->local-frame rotation, columns right/nose (attitudeMatrix).
        let yaw = rec(IN_HEADING) * PI / 180.0;
        let pit = rec(IN_PITCH) * PI / 180.0;
        let rol = rec(IN_BANK) * PI / 180.0;
        let (cy, sy) = (yaw.cos(), yaw.sin());
        let (cp, sp) = (pit.cos(), pit.sin());
        let (cr, sr) = (rol.cos(), rol.sin());
        let m0 = cy * cr + sy * sp * sr;
        let m1 = -sy * cr + cy * sp * sr;
        let m2 = -cp * sr;
        let m3 = sy * cp;
        let m4 = cy * cp;
        let m5 = sp;

        // Isotropic mercator scale at this latitude (conformal; poles clamped).
        let lat_rad = js_min(MAX_WALL_LAT, js_max(-MAX_WALL_LAT, lat)) * PI / 180.0;
        let k = 1.0 / (2.0 * PI * GLOBE_RADIUS * js_max(1e-6, lat_rad.cos()));
        let half_m = rec(IN_HALF_M);

        // No UNPACK_FLIP_Y on atlas upload: image-bottom carries the larger v.
        let u0 = rec(IN_U0);
        let u1 = rec(IN_U1);
        let vt = rec(IN_V_TOP);
        let vb = rec(IN_V_BOTTOM);
        let uvs = [u0, vb, u1, vb, u1, vt, u0, vb, u1, vt, u0, vt];

        for v in 0..6 {
            let o_r = CORNER_SIGNS[v * 2] * half_m; // object right (wing) meters
            let o_f = CORNER_SIGNS[v * 2 + 1] * half_m; // object fwd (nose) meters
            let east = m0 * o_r + m3 * o_f;
            let north = m1 * o_r + m4 * o_f;
            let up = m2 * o_r + m5 * o_f;
            let o = q * 72 + v * 12;
            put_f32(qp + o, x + east * k);
            put_f32(qp + o + 4, y - north * k); // mercator y grows south
            put_f32(qp + o + 8, js_max(0.0, z + up)); // ground clip: wings bend up
            put_f32(qu + q * 48 + v * 8, uvs[v * 2]);
            put_f32(qu + q * 48 + v * 8 + 4, uvs[v * 2 + 1]);
            let c = q * 96 + v * 16;
            put_f32(qc + c, col_r);
            put_f32(qc + c + 4, col_g);
            put_f32(qc + c + 8, col_b);
            put_f32(qc + c + 12, 1.0);
        }
        q += 1;
    }
    if q != nq {
        return -2;
    }
    0
}

#[inline]
unsafe fn put_f32(at: usize, v: f64) {
    write_unaligned(at as *mut f32, v as f32);
}
