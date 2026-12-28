import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { visualizer } from 'rollup-plugin-visualizer';

const rootDir = import.meta.dirname;
const analyze = process.env.ANALYZE === '1';

export default defineConfig({
  resolve: {
    alias: {
      '@core': resolve(rootDir, 'src/core'),
      '@physics': resolve(rootDir, 'src/physics'),
      '@vehicle': resolve(rootDir, 'src/vehicle'),
      '@world': resolve(rootDir, 'src/world'),
      '@rendering': resolve(rootDir, 'src/rendering'),
      '@effects': resolve(rootDir, 'src/effects'),
      '@audio': resolve(rootDir, 'src/audio'),
      '@perf': resolve(rootDir, 'src/perf'),
      '@ui': resolve(rootDir, 'src/ui'),
    },
  },
  optimizeDeps: {
    exclude: ['jolt-physics'],
  },
  assetsInclude: ['**/*.wasm', '**/*.ktx2', '**/*.hdr'],
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three/build/')) return 'three-core';
          if (id.includes('node_modules/postprocessing/')) return 'postprocessing';
          if (id.includes('node_modules/jolt-physics/')) return 'jolt-wasm';
          return undefined;
        },
      },
    },
  },
  plugins: [
    ...(analyze
      ? [
          visualizer({
            filename: 'dist/bundle-stats.html',
            gzipSize: true,
            open: false,
          }),
        ]
      : []),
  ],
  server: {
    port: 5173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  },
});
