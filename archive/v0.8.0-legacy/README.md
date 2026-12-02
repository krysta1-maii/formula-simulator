# Formula Simulator FS-01 v0.8.0 Legacy Single-File Archive

This directory preserves the pre-cutover `v0.8.0` single-file HTML implementation and its legacy Node/browser test and audit scripts archived during **R5-3** (`v0.8.0` next-gen architecture cutover):

- `src/` — legacy modular vanilla JS (`src/js/*`), `src/index.template.html`, and `src/styles.css`
- `vendor/` — legacy Three.js r149 bundle (`three.min.js`, `three.LICENSE`)
- `index.html` — legacy bundled single-file HTML artifact
- `tools/` — legacy single-file build (`build.mjs`, `check-build.mjs`, `build-car-asset.mjs`, `dev-server.mjs`), legacy docs capture, benchmark, golden exporter, `audit/`, `audit-browser/`, and legacy `test-*.mjs` scripts

## Permanent Golden Physics Baseline

The cross-language golden reference vectors remain permanently locked outside this archive at:

- `crates/fs01-parity-cli/golden/v0.8.0/` (verified via `SHA256SUMS` and `npm run ci:parity`)
