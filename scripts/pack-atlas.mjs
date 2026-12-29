import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const rootDir = import.meta.dirname ? join(import.meta.dirname, '..') : process.cwd();
const glbPath = join(rootDir, 'public', 'assets', 'models', 'rally_car.glb');
const basisPath = join(rootDir, 'public', 'decoders', 'basis', 'basis_transcoder.wasm');
const meshoptPath = join(rootDir, 'public', 'decoders', 'meshopt', 'meshopt_decoder.module.js');

console.log('=== Arctic Rally Phase 4 Texture Atlas & VRAM Audit ===');
console.log(`Basis transcoder WASM: ${existsSync(basisPath) ? 'OK' : 'MISSING'}`);
console.log(`Meshopt decoder JS:    ${existsSync(meshoptPath) ? 'OK' : 'MISSING'}`);

if (!existsSync(glbPath)) {
  console.log('No public/assets/models/rally_car.glb found.');
  process.exit(0);
}

const raw = readFileSync(glbPath);
const jsonLen = raw.readUInt32LE(12);
const gltf = JSON.parse(raw.subarray(20, 20 + jsonLen).toString('utf8'));
const fileBytes = statSync(glbPath).size;
const images = gltf.images || [];
const materials = gltf.materials || [];
const extUsed = gltf.extensionsUsed || [];

// Estimate GPU uncompressed RGBA8 VRAM vs KTX2 UASTC/ETC1S target (assumes 1024x1024 mipmapped ~5.33 MB each)
const estUncompressedVramMB = images.length * ((1024 * 1024 * 4 * 1.333) / (1024 * 1024));
const estKtx2VramMB = images.length * 0.85; // ~0.65-1.1 MB per 1K KTX2 ETC1S/UASTC map with mips

console.log(`Model:                 public/assets/models/rally_car.glb (${(fileBytes / 1024 / 1024).toFixed(2)} MB on disk)`);
console.log(`Extensions:            ${extUsed.join(', ') || '(none)'}`);
console.log(`Materials / Images:    ${materials.length} / ${images.length}`);
console.log(`Est. GPU VRAM (WebP):  ~${estUncompressedVramMB.toFixed(1)} MB (decoded RGBA8 + mips)`);
console.log(`Target VRAM (KTX2):    ~${estKtx2VramMB.toFixed(1)} MB (BC7/ASTC/ETC2 block compressed)`);
console.log('\nTo convert rally_car.glb to KTX2 + Meshopt when @gltf-transform/cli & toktx are installed:');
console.log('  npm run optimize:assets');
