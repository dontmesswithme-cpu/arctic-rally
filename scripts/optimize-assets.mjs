import { existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, extname } from 'node:path';

const rootDir = import.meta.dirname ? join(import.meta.dirname, '..') : process.cwd();
const modelsDir = join(rootDir, 'public', 'assets', 'models');
const decodersBasis = join(rootDir, 'public', 'decoders', 'basis', 'basis_transcoder.wasm');
const decodersMeshopt = join(rootDir, 'public', 'decoders', 'meshopt', 'meshopt_decoder.module.js');

console.log('=== Arctic Rally Asset Optimization Pipeline (Phase 3 Step 8) ===');
console.log(`Basis transcoder WASM: ${existsSync(decodersBasis) ? 'OK' : 'MISSING'}`);
console.log(`Meshopt decoder JS:    ${existsSync(decodersMeshopt) ? 'OK' : 'MISSING'}`);

if (!existsSync(modelsDir)) {
  console.log('No public/assets/models directory found — procedural geometry active.');
  process.exit(0);
}

const glbFiles = readdirSync(modelsDir).filter(
  (f) => extname(f).toLowerCase() === '.glb' && !f.endsWith('.opt.glb'),
);

if (glbFiles.length === 0) {
  console.log(
    'No raw .glb kits found in public/assets/models/ (procedural kits active; 0 files skipped).',
  );
  console.log(
    'When Blender MCP .glb kits are added, run this script to apply:',
  );
  console.log('  1) KHR_mesh_quantization (16-bit pos, 8-bit normal, 12-bit UV)');
  console.log('  2) EXT_meshopt_compression + vertex cache/overdraw reorder');
  console.log('  3) KTX2 / Basis Universal (UASTC normal/trim, ETC1S diffuse/ORM)');
  process.exit(0);
}

// Execute gltf-transform if installed globally or in node_modules/.bin
for (const file of glbFiles) {
  const src = join(modelsDir, file);
  const out = join(modelsDir, file.replace(/\.glb$/i, '.opt.glb'));
  const beforeBytes = statSync(src).size;
  console.log(`\nOptimizing ${file} (${(beforeBytes / 1024).toFixed(1)} KB)...`);

  execFileSync(
    'npx',
    [
      '--yes',
      '@gltf-transform/cli',
      'optimize',
      src,
      out,
      '--compress',
      'meshopt',
      '--texture-compress',
      'ktx2',
    ],
    { stdio: 'inherit' },
  );

  // Additional explicit quantization pass matching Phase 3 Step 8 spec
  execFileSync(
    'npx',
    [
      '--yes',
      '@gltf-transform/cli',
      'quantize',
      out,
      out,
      '--quantize-position',
      '16',
      '--quantize-normal',
      '8',
      '--quantize-texcoord',
      '12',
    ],
    { stdio: 'inherit' },
  );

  const afterBytes = statSync(out).size;
  const pct = (((beforeBytes - afterBytes) / Math.max(1, beforeBytes)) * 100).toFixed(1);
  console.log(`  -> ${out} (${(afterBytes / 1024).toFixed(1)} KB, ${pct}% smaller)`);
}
