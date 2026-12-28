# Arctic Rally

Browser-based alpine rally racing game built with **Three.js (WebGL2)**, **Jolt Physics WASM**, **pmndrs/postprocessing**, **Vite**, and strict **TypeScript**.

## Run Locally

```bash
npm install
npm run build
npm run preview
```

Open the local URL printed by Vite:
- **5.0 km Alpine Stage (default):** `/?mode=stage`
- **400×400 m Proving Ground:** `/?mode=proving`

For hot-reloading development:
```bash
npm run dev
```

## Controls
- **`WASD` / Arrow Keys** — Drive / Steer / Brake & Reverse
- **`Space`** — Handbrake
- **`Shift`** — Plasma Boost
- **`C`** — Cycle camera (`Chase` / `Hood` / `Bumper`)
- **`R`** — Respawn on track
- **`P`** — Pause / Lazy-loaded Path-Traced Photo Mode (`three-gpu-pathtracer` + `three-mesh-bvh`, 0 KB initial boot)
- **`F1`** — Debug Panel (14 live zero-recompile VFX toggles, sector jumps, audio mixer, 5-sector Phase 3 benchmark)

## Scripts
- `npm run dev` — Vite dev server with COOP/COEP headers
- `npm run build` — `tsc --noEmit`, production Vite build, and bundle-size report (`dist/build-stats.json` & `public/build-stats.json`)
- `npm run build:analyze` — Build with `rollup-plugin-visualizer` treemap at `dist/bundle-stats.html`
- `npm run optimize:assets` — Runs `gltf-transform` (`meshopt`, quantization, KTX2) on any `.glb` files placed in `public/assets/models/`
- `npm run typecheck` — Strict TypeScript check
- `npm run preview` — Serve the production build in `dist/`

## Key Highlights
- **Physics:** Jolt WASM `WheeledVehicleController` (4-surface friction matrix: packed snow, deep powder, glare ice, wet tarmac; 64×64 `HeightFieldShape` corridor tiles).
- **14 Live Phase 2 Visual Effects:** Scrolling tire-track normal maps, PBR roughness maps, upward snow accumulation mask, ambient occlusion, procedural evening HDRI sky & IBL, 3-tier texel-snapped CSM shadows, Sector 4 planar lake reflection, fake snow SSS, pooled snow particles & HDR sparks, volumetric headlight beams (detached resolved `DepthTexture`), multi-shell plasma exhaust + glowing brake rotors + localized heat shimmer, selective HDR bloom, velocity motion blur, and ACES split-tone color grade.
- **Phase 3 Optimizations:** Frustum culling audit & spatial clustering, 25-cell spline/portal occlusion PVS, terrain/chassis/spoke/gantry batching (`116.2` avg / `152` peak draw calls, `51.4K` avg / `100.3K` peak tris), distance-bucketed instanced LOD, baked skyline billboard impostors, procedural `uv1` crevice AO & indirect bounce lightmaps, zero-alloc particle pools, Basis/Meshopt decoders staged in `public/decoders/`, 3 shared PBR trim sheets, and clean vendor/lazy chunk splitting (`0 KB` path tracer in initial boot).
- **Procedural Audio:** Web Audio engine synth, shift pops, surface/wall impacts, and adaptive music.
