//! Fixed-layout frame storage shared by native tests and the future WASM API.
//!
//! No browser bindings or WASM-only tools are required to compile and test this
//! crate. Transport ownership and simulation exports are deliberately absent
//! from this initial boundary.

mod frame;

pub use frame::{
    FrameExtensionBuffer, FrameTransportBuffer, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT,
    EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES,
};
