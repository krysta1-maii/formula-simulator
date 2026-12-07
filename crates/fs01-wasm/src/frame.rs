//! Re-export of the single-source `174-f64` frame packer owned by `fs01-physics`.

pub use fs01_physics::frame_pack::{
    write_frame, write_frame_into, write_frame_pair_words_into, write_frame_words_into,
    FrameExtensionBuffer, FramePair, FrameTransportBuffer, CORE_FRAME_BYTES,
    CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES,
    FRAME_PAIR_SCALAR_COUNT,
};

#[cfg(test)]
mod tests {
    use fs01_physics::{config::RigConfigV3, dynamics::Sim, replay::RevisionToken};

    use super::{
        write_frame, write_frame_words_into, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT,
        EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES,
    };

    #[test]
    fn reexport_matches_single_source_frame_packer() {
        assert_eq!(CORE_FRAME_SCALAR_COUNT, 144);
        assert_eq!(EXTENSION_FRAME_SCALAR_COUNT, 30);
        assert_eq!(CORE_FRAME_BYTES, 1152);
        assert_eq!(EXTENSION_FRAME_BYTES, 240);
        assert_eq!(FRAME_PAIR_BYTES, 1392);

        let mut sim = Sim::new(RigConfigV3::default().to_flat_v08());
        let eval = sim.capture_committed();
        let pair = write_frame(&sim, &eval, 1, RevisionToken::default(), false);
        let mut cw = [0.0; CORE_FRAME_SCALAR_COUNT];
        let mut ew = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        write_frame_words_into(
            &sim,
            &eval,
            1,
            RevisionToken::default(),
            false,
            &mut cw,
            &mut ew,
        );
        assert_eq!(cw[0], 1.0);
        assert_eq!(cw.as_slice(), pair.core.to_words().as_slice());
        assert_eq!(ew.as_slice(), pair.extension.to_words().as_slice());
    }
}
