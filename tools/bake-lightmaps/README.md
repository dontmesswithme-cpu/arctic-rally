# Offline Lightmap & Crevice AO Bake Pipeline (`tools/bake-lightmaps/`)

When **Blender MCP / Cycles** (or headless `three-gpu-pathtracer`) is available in the artist toolchain:

1. Bake **indirect sky bounce + emissive tunnel lamp glow ONLY** (never bake the directional evening sun, which stays dynamic via 3-tier CSM so modular pieces remain rotation-invariant along procedural splines).
2. Unwrap non-overlapping `UV2` (Three.js r152+ `uv1` attribute) per modular kit:
   - `tunnels_kit.glb` (Sector 3 rock arch interior + avalanche shed underside)
   - `town_kit.glb` (Sector 5 building walls, plinths, and industrial roofs)
   - `greebles_kit.glb` (HVAC units, vents, ducts)
3. Pack indirect bounce RGBM + multi-bounce crevice AO into KTX2 atlases under `public/lightmaps/`.

Until external Blender `.glb` kits are dropped in, `src/rendering/BakedLightmaps.ts` synthesizes matching `256×256` crevice AO (`aoMap`) and indirect bounce (`lightMap`) textures bound on `uv1` (`channel = 1`) for Sector 3 tunnels, Sector 5 buildings/HVAC, and the Finish Gantry at zero runtime ray cost.
