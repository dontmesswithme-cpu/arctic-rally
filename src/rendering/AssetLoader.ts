import type * as THREE from 'three';

/**
 * Phase 3 Step 8: Lazy-loaded GLTF + KTX2/Basis Universal + Meshopt asset loader.
 * Explicitly sets KTX2Loader transcoder path to `/decoders/basis/` (hosted under public/decoders/)
 * so runtime transcoding never 404s in dev or production builds.
 * Zero static imports so initial racing bundle stays lean while procedural kits are active.
 */
export async function loadOptimizedGLB(
  url: string,
  renderer: THREE.WebGLRenderer,
): Promise<THREE.Group> {
  const [{ GLTFLoader }, { KTX2Loader }, { MeshoptDecoder }] = await Promise.all([
    import('three/examples/jsm/loaders/GLTFLoader.js'),
    import('three/examples/jsm/loaders/KTX2Loader.js'),
    import('three/examples/jsm/libs/meshopt_decoder.module.js'),
  ]);

  const ktx2Loader = new KTX2Loader();
  ktx2Loader.setTranscoderPath('/decoders/basis/');
  ktx2Loader.detectSupport(renderer);

  const gltfLoader = new GLTFLoader();
  gltfLoader.setKTX2Loader(ktx2Loader);
  await MeshoptDecoder.ready;
  gltfLoader.setMeshoptDecoder(MeshoptDecoder);

  try {
    const gltf = await gltfLoader.loadAsync(url);
    return gltf.scene;
  } finally {
    ktx2Loader.dispose();
  }
}
