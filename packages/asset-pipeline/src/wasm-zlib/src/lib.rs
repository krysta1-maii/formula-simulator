use std::alloc::{alloc as rust_alloc, dealloc as rust_dealloc, Layout};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicUsize, Ordering};

use flate2::read::GzDecoder;
use flate2::{Compression, GzBuilder};

static LAST_LEN: AtomicUsize = AtomicUsize::new(0);

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return 1 as *mut u8;
    }
    let layout = match Layout::from_size_align(len, 1) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    // SAFETY: layout has non-zero size and alignment 1.
    unsafe { rust_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        // SAFETY: ptr was allocated by `alloc` with identical (len, 1) layout.
        unsafe { rust_dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn last_len() -> usize {
    LAST_LEN.load(Ordering::Relaxed)
}

fn copy_to_wasm_buf(bytes: &[u8]) -> *mut u8 {
    LAST_LEN.store(bytes.len(), Ordering::Relaxed);
    if bytes.is_empty() {
        return 1 as *mut u8;
    }
    let out_ptr = alloc(bytes.len());
    if out_ptr.is_null() {
        LAST_LEN.store(0, Ordering::Relaxed);
        return std::ptr::null_mut();
    }
    // SAFETY: out_ptr was just allocated with bytes.len() bytes and does not overlap `bytes`.
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, bytes.len());
    }
    out_ptr
}

#[no_mangle]
pub extern "C" fn gzip9_compress(in_ptr: *const u8, in_len: usize) -> *mut u8 {
    let input: &[u8] = if in_len == 0 {
        &[]
    } else if in_ptr.is_null() {
        LAST_LEN.store(0, Ordering::Relaxed);
        return std::ptr::null_mut();
    } else {
        // SAFETY: caller allocated in_ptr with at least in_len valid bytes.
        unsafe { std::slice::from_raw_parts(in_ptr, in_len) }
    };

    // Fixed RFC 1952 gzip: level = 9 (best), mtime = 0, OS = 3 (Unix).
    let mut encoder = GzBuilder::new()
        .mtime(0)
        .operating_system(3)
        .write(Vec::new(), Compression::new(9));
    if encoder.write_all(input).is_err() {
        LAST_LEN.store(0, Ordering::Relaxed);
        return std::ptr::null_mut();
    }
    let compressed = match encoder.finish() {
        Ok(buf) => buf,
        Err(_) => {
            LAST_LEN.store(0, Ordering::Relaxed);
            return std::ptr::null_mut();
        }
    };
    copy_to_wasm_buf(&compressed)
}

const MAX_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;

#[no_mangle]
pub extern "C" fn gunzip_decompress(in_ptr: *const u8, in_len: usize) -> *mut u8 {
    if in_len == 0 || in_ptr.is_null() {
        LAST_LEN.store(0, Ordering::Relaxed);
        return std::ptr::null_mut();
    }
    // SAFETY: caller allocated in_ptr with at least in_len valid bytes.
    let input = unsafe { std::slice::from_raw_parts(in_ptr, in_len) };
    let decoder = GzDecoder::new(input);
    let mut limited = decoder.take((MAX_DECOMPRESSED_BYTES as u64) + 1);
    let mut output = Vec::new();
    if limited.read_to_end(&mut output).is_err() || output.len() > MAX_DECOMPRESSED_BYTES {
        LAST_LEN.store(0, Ordering::Relaxed);
        return std::ptr::null_mut();
    }
    copy_to_wasm_buf(&output)
}
