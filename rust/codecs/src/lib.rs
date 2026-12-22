// WASM codec kernel for patch stitching: jpeg/png decode to RGBA and jpeg
// encode, run server-side (server/patch-codecs.ts binds the committed copy
// at server/patch_codecs.wasm). First kernel with external deps — the pure-
// Rust `image` crate (default-features=false, jpeg+png only; `cargo tree`
// shows zero C-linked crates, the wave-27 ruling).

// ABI (mirrored by server/patch-codecs.ts). Single linear memory; the global
// allocator is a bump arena (explicit reset rewinds it — no dlmalloc), so
// `image`'s internal allocations and the output blocks share one arena that
// reset() frees wholesale:
//   reset()                        rewind arena, clear last-out bookkeeping
//   alloc_n(n) -> ptr              caller staging region (8-aligned, 0 = fail)
//   dec(ptr,len) -> out            0 on failure; block at out:
//                                  [w u32 LE][h u32 LE][w*h*4 RGBA]
//   dec_len() -> u32               byte length of the last dec output block
//   enc(ptr_rgba,len,w,h,q) -> out 0 on failure; JPEG bytes at out, q 1..=100
//   enc_len() -> u32               byte length of the last enc output block
//
// Protocol: reset(), alloc_n(input), write input, call dec/enc, read
// dec_len/enc_len bytes at the returned offset, copy out — all before the
// next reset(). Input regions come from the same bump, so arena allocations
// made during a call always land above the caller's input and never clobber
// it; nothing is read across a reset().
//
// Exports answer 0 on bad pointers/sizes/format and never trap on decode
// failure (image errors become 0). A panic inside `image` (or a refused
// memory growth hitting handle_alloc_error) traps the CALLING export — the
// JS side catches and answers null per the loader contract. The trap is
// transient, not instance poison: a wasm trap only aborts that call, the
// instance stays alive, and the reset-first protocol rewinds the arena, so
// the next call starts clean (nothing is ever read across a trap).
//
// The host (non-wasm32) build of this lib is intentionally empty: the
// gen_fixtures bin consumes `image` directly and must not need wasm
// intrinsics.

#![allow(static_mut_refs)]

#[cfg(target_arch = "wasm32")]
mod kernel {
    use core::alloc::{GlobalAlloc, Layout};
    use core::arch::wasm32::{memory_grow, memory_size};

    /// Dimension-product cap (8192×8192): tiles are 256², this rejects forged
    /// headers before the pixel buffer is ever sized, and keeps every output
    /// length inside u32/i32.
    const MAX_PX: u64 = 64 * 1024 * 1024;

    static mut BUMP: usize = 0;
    static mut INIT: usize = 0;
    /// Last dec/enc output block (valid until the next reset or call).
    static mut LAST_PTR: usize = 0;
    static mut LAST_LEN: usize = 0;

    /// Bump-allocate `size` bytes at `align`, growing memory as needed.
    /// Null on refusal (and zero-fills when `zeroed`).
    unsafe fn bump(align: usize, size: usize, zeroed: bool) -> *mut u8 {
        if INIT == 0 {
            // Bump above the static image + stack: top of the initial memory.
            INIT = memory_size(0) * 65536;
        }
        if BUMP < INIT {
            BUMP = INIT; // after reset(), or first use
        }
        let start = (BUMP + align - 1) & !(align - 1);
        let need = match start.checked_add(size) {
            Some(v) => v,
            None => return core::ptr::null_mut(),
        };
        let have = memory_size(0) * 65536;
        if need > have {
            let pages = (need - have + 65535) / 65536;
            memory_grow(0, pages);
            if memory_size(0) * 65536 < need {
                return core::ptr::null_mut(); // grow refused
            }
        }
        if start > i32::MAX as usize {
            return core::ptr::null_mut(); // offset not expressible as i32
        }
        BUMP = need;
        if zeroed {
            core::ptr::write_bytes(start as *mut u8, 0, size);
        }
        start as *mut u8
    }

    struct BumpAlloc;

    unsafe impl GlobalAlloc for BumpAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            bump(layout.align(), layout.size(), false)
        }
        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            bump(layout.align(), layout.size(), true)
        }
        unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}
        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            if new_size <= layout.size() {
                return ptr; // shrinking reuses (the arena never gives it back)
            }
            let next = self.alloc(Layout::from_size_align_unchecked(new_size, layout.align()));
            if !next.is_null() {
                core::ptr::copy_nonoverlapping(ptr, next, layout.size());
            }
            next
        }
    }

    #[global_allocator]
    static ARENA: BumpAlloc = BumpAlloc;

    /// Rewind the arena and clear the last-output bookkeeping. All pointers
    /// handed out before this are dead; the caller has copied its results out.
    #[no_mangle]
    pub extern "C" fn reset() {
        unsafe {
            BUMP = INIT;
            LAST_PTR = 0;
            LAST_LEN = 0;
        }
    }

    /// Bump-allocate `n` bytes (8-aligned) for caller input staging. Answers
    /// the byte offset, 0 on failure (airframes convention).
    #[no_mangle]
    pub extern "C" fn alloc_n(n: i32) -> i32 {
        if n < 0 {
            return 0;
        }
        if n == 0 {
            return 8; // alloc_n(0) answers a non-zero offset (never used)
        }
        unsafe { bump(8, n as usize, false) as i32 }
    }

    /// True when `[ptr, ptr+len)` lies inside linear memory.
    unsafe fn fits(ptr: i32, len: i32) -> bool {
        if ptr < 0 || len < 0 {
            return false;
        }
        (ptr as usize)
            .checked_add(len as usize)
            .is_some_and(|end| end <= memory_size(0) * 65536)
    }

    fn leak_block(out: Vec<u8>) -> i32 {
        unsafe {
            let p = out.as_ptr() as usize;
            LAST_PTR = p;
            LAST_LEN = out.len();
            core::mem::forget(out);
            p as i32
        }
    }

    /// Decode the jpeg/png body at `[ptr, ptr+len)` (format sniffed from the
    /// bytes) into an RGBA block. 0 = bad args, unknown/corrupt format,
    /// oversize, or allocation failure.
    #[no_mangle]
    pub extern "C" fn dec(ptr: i32, len: i32) -> i32 {
        unsafe {
            let r = dec_inner(ptr, len);
            if r.is_none() {
                LAST_PTR = 0;
                LAST_LEN = 0; // a failed call answers 0 from dec_len, never a stale block
            }
            r.unwrap_or(0)
        }
    }

    unsafe fn dec_inner(ptr: i32, len: i32) -> Option<i32> {
        if !fits(ptr, len) || len == 0 {
            return None;
        }
        let body = core::slice::from_raw_parts(ptr as *const u8, len as usize);
        let img = image::load_from_memory(body).ok()?;
        let (w, h) = (img.width(), img.height());
        if (w as u64) * (h as u64) > MAX_PX || w == 0 || h == 0 {
            return None;
        }
        let rgba = img.to_rgba8();
        let px = w as usize * h as usize * 4;
        let mut out: Vec<u8> = Vec::with_capacity(8 + px);
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        out.extend_from_slice(rgba.as_raw());
        Some(leak_block(out))
    }

    /// Byte length of the last `dec` output block (0 after reset/failure).
    #[no_mangle]
    pub extern "C" fn dec_len() -> u32 {
        unsafe { LAST_LEN as u32 }
    }

    /// Encode the `w`×`h` RGBA image at `[ptr_rgba, +len)` as JPEG at quality
    /// `q` (1..=100, outside = failure). 0 on any failure.
    #[no_mangle]
    pub extern "C" fn enc(ptr_rgba: i32, len: i32, w: i32, h: i32, q: i32) -> i32 {
        unsafe {
            let r = enc_inner(ptr_rgba, len, w, h, q);
            if r.is_none() {
                LAST_PTR = 0;
                LAST_LEN = 0; // a failed call answers 0 from enc_len, never a stale block
            }
            r.unwrap_or(0)
        }
    }

    unsafe fn enc_inner(ptr_rgba: i32, len: i32, w: i32, h: i32, q: i32) -> Option<i32> {
        if w < 1 || h < 1 || q < 1 || q > 100 || !fits(ptr_rgba, len) {
            return None;
        }
        let w = w as u32;
        let h = h as u32;
        let px = (w as u64) * (h as u64);
        if px > MAX_PX || len as u64 != px * 4 {
            return None;
        }
        let rgba = core::slice::from_raw_parts(ptr_rgba as *const u8, len as usize);
        let buf = image::ImageBuffer::<image::Rgba<u8>, &[u8]>::from_raw(w, h, rgba)?;
        let mut out: Vec<u8> = Vec::new();
        {
            let mut e = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, q as u8);
            // The slice `encode` helper only takes L8/Rgb8; encode_image
            // consumes RGBA pixels natively (the same path DynamicImage's
            // jpeg save uses).
            e.encode_image(&buf).ok()?;
        }
        Some(leak_block(out))
    }

    /// Byte length of the last `enc` output block (0 after reset/failure).
    #[no_mangle]
    pub extern "C" fn enc_len() -> u32 {
        unsafe { LAST_LEN as u32 }
    }
}
