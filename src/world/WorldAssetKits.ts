import * as THREE from 'three';
import { loadOptimizedGLB } from '@rendering/AssetLoader';

export interface KitPrimitive {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  isCutout: boolean;
  isEmissive: boolean;
}

export interface KitAsset {
  name: string;
  primitives: KitPrimitive[];
}

export interface WorldAssetKits {
  foliage: {
    pineTall: KitAsset | null;
    pineMed: KitAsset | null;
    pineSmall: KitAsset | null;
    snowTall: KitAsset | null;
    snowMed: KitAsset | null;
    snowSmall: KitAsset | null;
    boulderA: KitAsset | null;
    boulderB: KitAsset | null;
    fallenLog: KitAsset | null;
    pineProto: THREE.Group | null;
    boulderProto: THREE.Group | null;
  };
  tunnels: {
    segment: KitAsset | null;
    portal: KitAsset | null;
    lamp: KitAsset | null;
    jetFan: KitAsset | null;
  };
  town: {
    cabinA: KitAsset | null;
    garageB: KitAsset | null;
    warehouseC: KitAsset | null;
  };
  street: {
    lamp: KitAsset | null;
    barrier: KitAsset | null;
    snowFence: KitAsset | null;
    beacon: KitAsset | null;
    finishGantry: KitAsset | null;
  };
  dispose(): void;
}

function tuneMaterial(
  mat: THREE.MeshStandardMaterial,
  maxAniso: number,
): { mat: THREE.MeshStandardMaterial; isCutout: boolean; isEmissive: boolean } {
  const mName = (mat.name || '').toLowerCase();
  const isCutout = mName.includes('needle') || mat.alphaTest > 0.05;
  const isEmissive =
    mName.includes('emissive') ||
    mName.includes('window_glow') ||
    Boolean(mat.emissiveMap) ||
    mat.emissiveIntensity > 0.5;

  // Apply crisp anisotropic filtering on all maps
  for (const tex of [mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap, mat.emissiveMap]) {
    if (tex) {
      tex.anisotropy = maxAniso;
    }
  }

  if (isCutout) {
    mat.alphaTest = 0.42;
    mat.transparent = false;
    mat.depthWrite = true;
    mat.side = THREE.DoubleSide;
    if (mat.roughness < 0.55) mat.roughness = 0.72;
  }

  if (isEmissive) {
    if (mName.includes('flood')) {
      mat.emissiveIntensity = Math.max(mat.emissiveIntensity, 2.8);
    } else if (mName.includes('sodium') || mName.includes('amber')) {
      mat.emissiveIntensity = Math.max(mat.emissiveIntensity, 2.4);
    } else if (mName.includes('timing')) {
      mat.emissiveIntensity = Math.max(mat.emissiveIntensity, 2.2);
    } else if (mName.includes('window_glow') || mName.includes('warm')) {
      mat.emissiveIntensity = Math.max(mat.emissiveIntensity, 1.85);
    }
  }

  if (mName.includes('ice')) {
    mat.roughness = Math.min(mat.roughness, 0.22);
    mat.metalness = 0.0;
    mat.envMapIntensity = 1.3;
  }

  if (mName.includes('snow')) {
    mat.envMapIntensity = 0.9;
  }

  mat.needsUpdate = true;
  return { mat, isCutout, isEmissive };
}

/**
 * Extracts all child Mesh primitives under `node` (excluding named child sub-objects listed in `excludeNames`).
 * Keeps geometry in `node`'s local coordinate space so InstancedMesh matrices place cleanly at ground Y=0.
 */
function extractKitAsset(
  root: THREE.Object3D,
  name: string,
  maxAniso: number,
  excludePrefixes: readonly string[] = [],
  disposables: Array<{ dispose(): void }> = [],
): KitAsset | null {
  const node = root.getObjectByName(name);
  if (!node) return null;

  node.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(node.matrixWorld).invert();
  const relMat = new THREE.Matrix4();
  const primitives: KitPrimitive[] = [];

  node.traverse((obj) => {
    if (obj !== node && excludePrefixes.some((p) => obj.name.startsWith(p))) return;
    if (!(obj instanceof THREE.Mesh)) return;
    if (obj !== node && obj.parent && obj.parent !== node) {
      if (excludePrefixes.some((p) => obj.parent!.name.startsWith(p))) return;
    }

    const srcMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    if (!(srcMat instanceof THREE.MeshStandardMaterial)) return;

    const geo = obj.geometry.clone();
    relMat.multiplyMatrices(invRoot, obj.matrixWorld);
    geo.applyMatrix4(relMat);
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    disposables.push(geo);

    const clonedMat = srcMat.clone();
    const tuned = tuneMaterial(clonedMat, maxAniso);
    disposables.push(tuned.mat);

    primitives.push({
      geometry: geo,
      material: tuned.mat,
      isCutout: tuned.isCutout,
      isEmissive: tuned.isEmissive,
    });
  });

  if (primitives.length === 0) return null;
  return { name, primitives };
}

function buildProtoGroup(assets: Array<KitAsset | null>): THREE.Group | null {
  const g = new THREE.Group();
  let count = 0;
  for (const asset of assets) {
    if (!asset) continue;
    for (const p of asset.primitives) {
      // Unlit-friendly clone for octahedral albedo baking (keeps alphaTest & color maps cleanly)
      const mesh = new THREE.Mesh(p.geometry, p.material);
      g.add(mesh);
      count++;
    }
  }
  return count > 0 ? g : null;
}

/** Instantiates every material primitive of a KitAsset as a single InstancedMesh per primitive. */
export function addKitInstances(
  asset: KitAsset | null,
  matrices: THREE.Matrix4[],
  parent: THREE.Object3D,
  namePrefix: string,
  castShadow: boolean,
  receiveShadow: boolean,
  customDepthForCutout = false,
): THREE.InstancedMesh[] {
  const created: THREE.InstancedMesh[] = [];
  if (!asset || matrices.length === 0) return created;

  for (let pi = 0; pi < asset.primitives.length; pi++) {
    const p = asset.primitives[pi];
    const inst = new THREE.InstancedMesh(p.geometry, p.material, matrices.length);
    inst.name = `${namePrefix}_${pi}`;
    for (let i = 0; i < matrices.length; i++) {
      inst.setMatrixAt(i, matrices[i]);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = p.isEmissive ? false : castShadow;
    inst.receiveShadow = p.isEmissive ? false : receiveShadow;

    if (customDepthForCutout && p.isCutout && p.material.map) {
      inst.customDepthMaterial = new THREE.MeshDepthMaterial({
        depthPacking: THREE.RGBADepthPacking,
        map: p.material.map,
        alphaTest: p.material.alphaTest,
      });
    }

    inst.computeBoundingBox();
    inst.computeBoundingSphere();
    parent.add(inst);
    created.push(inst);
  }
  return created;
}

/**
 * Loads all 4 optimized Blender GLB kits (foliage, tunnels, town, street) in parallel.
 * Returns null entries gracefully for any kit that fails to load so procedural fallbacks remain intact.
 */
export async function loadWorldAssetKits(renderer: THREE.WebGLRenderer): Promise<WorldAssetKits> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const disposables: Array<{ dispose(): void }> = [];

  const safeLoad = async (url: string, label: string): Promise<THREE.Group | null> => {
    try {
      const scene = await loadOptimizedGLB(url, renderer);
      console.info(`[WorldAssetKits] Loaded ${label}`);
      return scene;
    } catch (err) {
      console.warn(`[WorldAssetKits] Failed to load ${label} (${url}), using fallback:`, err);
      return null;
    }
  };

  const [foliageRoot, tunnelsRoot, townRoot, streetRoot] = await Promise.all([
    safeLoad('/assets/models/foliage_kit.glb?v=1', 'foliage_kit.glb'),
    safeLoad('/assets/models/tunnels_kit.glb?v=1', 'tunnels_kit.glb'),
    safeLoad('/assets/models/town_kit.glb?v=1', 'town_kit.glb'),
    safeLoad('/assets/models/street_kit.glb?v=1', 'street_kit.glb'),
  ]);

  const disposeRoot = (root: THREE.Group | null): void => {
    if (!root) return;
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshStandardMaterial) {
            // Do NOT dispose textures since cloned materials reference them; tracked separately below
          }
        }
      }
    });
  };

  const trackedTextures = new Set<THREE.Texture>();
  const collectTextures = (root: THREE.Group | null): void => {
    if (!root) return;
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshStandardMaterial) {
            for (const tex of [m.map, m.normalMap, m.roughnessMap, m.metalnessMap, m.emissiveMap]) {
              if (tex) trackedTextures.add(tex);
            }
          }
        }
      }
    });
  };
  collectTextures(foliageRoot);
  collectTextures(tunnelsRoot);
  collectTextures(townRoot);
  collectTextures(streetRoot);

  const pineTall = foliageRoot ? extractKitAsset(foliageRoot, 'Pine_Tall', maxAniso, ['SnowClump_'], disposables) : null;
  const pineMed = foliageRoot ? extractKitAsset(foliageRoot, 'Pine_Med', maxAniso, ['SnowClump_'], disposables) : null;
  const pineSmall = foliageRoot ? extractKitAsset(foliageRoot, 'Pine_Small', maxAniso, ['SnowClump_'], disposables) : null;
  const snowTall = foliageRoot ? extractKitAsset(foliageRoot, 'SnowClump_Pine_Tall', maxAniso, [], disposables) : null;
  const snowMed = foliageRoot ? extractKitAsset(foliageRoot, 'SnowClump_Pine_Med', maxAniso, [], disposables) : null;
  const snowSmall = foliageRoot ? extractKitAsset(foliageRoot, 'SnowClump_Pine_Small', maxAniso, [], disposables) : null;
  const boulderA = foliageRoot ? extractKitAsset(foliageRoot, 'Boulder_A', maxAniso, [], disposables) : null;
  const boulderB = foliageRoot ? extractKitAsset(foliageRoot, 'Boulder_B', maxAniso, [], disposables) : null;
  const fallenLog = foliageRoot ? extractKitAsset(foliageRoot, 'Fallen_Log', maxAniso, [], disposables) : null;

  const pineProto = buildProtoGroup([pineMed ?? pineTall, snowMed ?? snowTall]);
  const boulderProto = buildProtoGroup([boulderA]);

  const kits: WorldAssetKits = {
    foliage: {
      pineTall,
      pineMed,
      pineSmall,
      snowTall,
      snowMed,
      snowSmall,
      boulderA,
      boulderB,
      fallenLog,
      pineProto,
      boulderProto,
    },
    tunnels: {
      segment: tunnelsRoot ? extractKitAsset(tunnelsRoot, 'Tunnel_Segment', maxAniso, [], disposables) : null,
      portal: tunnelsRoot ? extractKitAsset(tunnelsRoot, 'Tunnel_Portal', maxAniso, [], disposables) : null,
      lamp: tunnelsRoot ? extractKitAsset(tunnelsRoot, 'Tunnel_Lamp', maxAniso, [], disposables) : null,
      jetFan: tunnelsRoot ? extractKitAsset(tunnelsRoot, 'Tunnel_JetFan', maxAniso, [], disposables) : null,
    },
    town: {
      cabinA: townRoot ? extractKitAsset(townRoot, 'Cabin_A', maxAniso, [], disposables) : null,
      garageB: townRoot ? extractKitAsset(townRoot, 'Garage_B', maxAniso, [], disposables) : null,
      warehouseC: townRoot ? extractKitAsset(townRoot, 'Warehouse_C', maxAniso, [], disposables) : null,
    },
    street: {
      lamp: streetRoot ? extractKitAsset(streetRoot, 'Street_Lamp', maxAniso, [], disposables) : null,
      barrier: streetRoot ? extractKitAsset(streetRoot, 'Jersey_Barrier', maxAniso, [], disposables) : null,
      snowFence: streetRoot ? extractKitAsset(streetRoot, 'Snow_Fence', maxAniso, [], disposables) : null,
      beacon: streetRoot ? extractKitAsset(streetRoot, 'Hazard_Beacon', maxAniso, [], disposables) : null,
      finishGantry: streetRoot ? extractKitAsset(streetRoot, 'Finish_Gantry', maxAniso, [], disposables) : null,
    },
    dispose: () => {
      for (const d of disposables) d.dispose();
      for (const t of trackedTextures) t.dispose();
      disposeRoot(foliageRoot);
      disposeRoot(tunnelsRoot);
      disposeRoot(townRoot);
      disposeRoot(streetRoot);
    },
  };

  return kits;
}
