import * as THREE from 'three';

export interface BakedLightmapReport {
  meshesPatched: number;
  materialsBound: number;
  uv1AttributesAdded: number;
  dispose(): void;
}

/**
 * Generates a tileable 256×256 multi-bounce crevice AO map (darker near base/corners,
 * open sky brightness across upper faces) matching modular tunnel & building UVs.
 */
function createCreviceAOTexture(): THREE.DataTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / (size - 1);
    // Vertical grounding curve: grounded dark plinth (v -> 0), open upper walls (v -> 1)
    const verticalAO = 0.42 + 0.58 * Math.pow(v, 0.55);
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      // Subtle edge/corner seam darkening + soft horizontal ribbing for concrete/rock crevices
      const edgeDist = Math.min(u, 1 - u) * 2.0;
      const edgeAO = 0.72 + 0.28 * Math.min(1.0, edgeDist / 0.22);
      const rib = 0.94 + 0.06 * Math.sin(u * Math.PI * 16.0);
      const micro = 0.96 + 0.04 * Math.sin(v * Math.PI * 10.0 + u * Math.PI * 6.0);
      const ao = Math.max(0.28, Math.min(1.0, verticalAO * edgeAO * rib * micro));
      const c = Math.round(ao * 255);
      const idx = (y * size + x) * 4;
      data[idx] = c;
      data[idx + 1] = c;
      data[idx + 2] = c;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a 256×256 rotation-invariant indirect bounce lightmap:
 * - Tunnel arches/roofs: subtle warm sodium lamp glow near ceiling + cool rock fill near road.
 * - Town buildings/HVAC: cool alpine twilight sky bounce on upper faces + grounded neutral lower fill.
 * Keeps the directional evening sun strictly dynamic via CSM.
 */
function createIndirectBounceTexture(kind: 'tunnel' | 'town'): THREE.DataTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / (size - 1);
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      let r: number;
      let g: number;
      let b: number;
      if (kind === 'tunnel') {
        // Warm overhead sodium strip bounce + cool damp asphalt bounce near floor
        const strip = Math.pow(0.5 + 0.5 * Math.cos((u - 0.5) * Math.PI * 2.0), 4.0);
        const ceilGlow = Math.pow(v, 1.4) * (0.45 + 0.55 * strip);
        r = 0.16 + 0.72 * ceilGlow;
        g = 0.18 + 0.50 * ceilGlow;
        b = 0.24 + 0.22 * ceilGlow;
      } else {
        // Cool alpine twilight sky bounce on upper walls/roofs + faint amber window/street bounce below
        const sky = Math.pow(v, 0.9);
        const streetWarm = (1.0 - v) * 0.22 * (0.6 + 0.4 * Math.sin(u * Math.PI * 8.0));
        r = 0.14 + 0.26 * sky + streetWarm * 1.1;
        g = 0.18 + 0.34 * sky + streetWarm * 0.72;
        b = 0.26 + 0.48 * sky + streetWarm * 0.32;
      }
      const idx = (y * size + x) * 4;
      data[idx] = Math.round(Math.min(1, r) * 255);
      data[idx + 1] = Math.round(Math.min(1, g) * 255);
      data[idx + 2] = Math.round(Math.min(1, b) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

const TUNNEL_PREFIXES = ['TunnelArches', 'TunnelRoofs'];
const TOWN_PREFIXES = ['TownBuildingsWall', 'TownBuildingsAccent', 'TownHVAC', 'FinishGantry'];

/**
 * Phase 3 Step 6: Baked Path-Traced Indirect Bounce & Crevice AO (UV2 / `uv1`).
 * Procedural fallback until offline Cycles/pathtracer KTX2 atlases are baked in Blender MCP.
 * Leaves directional evening sun strictly dynamic via CSM so modular pieces rotate cleanly.
 */
export function applyBakedLightmaps(populatedGroup: THREE.Group | null): BakedLightmapReport {
  const disposables: Array<{ dispose(): void }> = [];
  const report: BakedLightmapReport = {
    meshesPatched: 0,
    materialsBound: 0,
    uv1AttributesAdded: 0,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
  if (!populatedGroup) return report;

  const aoTex = createCreviceAOTexture();
  const tunnelLM = createIndirectBounceTexture('tunnel');
  const townLM = createIndirectBounceTexture('town');
  disposables.push(aoTex, tunnelLM, townLM);

  const patchedMats = new Set<THREE.Material>();
  const patchedGeos = new Set<THREE.BufferGeometry>();

  populatedGroup.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const name = obj.name || obj.parent?.name || '';
    const isTunnel = TUNNEL_PREFIXES.some((p) => name.startsWith(p));
    const isTown = TOWN_PREFIXES.some((p) => name.startsWith(p));
    if (!isTunnel && !isTown) return;

    const geo = obj.geometry;
    if (geo && geo.attributes.uv && !geo.attributes.uv1 && !patchedGeos.has(geo)) {
      geo.setAttribute('uv1', geo.attributes.uv.clone());
      patchedGeos.add(geo);
      report.uv1AttributesAdded++;
    }

    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    if (mat instanceof THREE.MeshStandardMaterial && !patchedMats.has(mat)) {
      aoTex.channel = 1;
      const lm = isTunnel ? tunnelLM : townLM;
      lm.channel = 1;
      mat.aoMap = aoTex;
      mat.aoMapIntensity = isTunnel ? 0.72 : 0.62;
      mat.lightMap = lm;
      mat.lightMapIntensity = isTunnel ? 0.68 : 0.42;
      mat.needsUpdate = true;
      patchedMats.add(mat);
      report.materialsBound++;
    }
    report.meshesPatched++;
  });

  console.log('[BakedLightmaps]', {
    meshesPatched: report.meshesPatched,
    materialsBound: report.materialsBound,
    uv1AttributesAdded: report.uv1AttributesAdded,
  });

  return report;
}
