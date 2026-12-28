import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = process.cwd();
const DIST_DIR = join(ROOT, 'dist');
const PUBLIC_DIR = join(ROOT, 'public');

function walkFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function parseInitialBootPaths() {
  const htmlPath = join(DIST_DIR, 'index.html');
  const set = new Set();
  if (!existsSync(htmlPath)) return set;
  const html = readFileSync(htmlPath, 'utf8');
  const matches = html.matchAll(/(?:src|href)="\/([^"]+)"/g);
  for (const m of matches) {
    set.add(m[1]);
  }
  return set;
}

function run() {
  const initialSet = parseInitialBootPaths();
  const files = walkFiles(DIST_DIR)
    .filter((f) => !f.endsWith('build-stats.json') && !f.endsWith('bundle-stats.html'))
    .sort();

  const buckets = {
    js: { rawBytes: 0, gzipBytes: 0, files: [] },
    css: { rawBytes: 0, gzipBytes: 0, files: [] },
    wasm: { rawBytes: 0, gzipBytes: 0, files: [] },
    other: { rawBytes: 0, gzipBytes: 0, files: [] },
  };

  let initialBootRawBytes = 0;
  let initialBootGzipBytes = 0;
  let lazyRawBytes = 0;
  let lazyGzipBytes = 0;
  let lazyPathTracerBytes = 0;
  let initialContainsPathTracer = false;

  const entries = [];
  for (const filePath of files) {
    const buf = readFileSync(filePath);
    const rawBytes = statSync(filePath).size;
    const gzipBytes = gzipSync(buf, { level: 9 }).length;
    const rel = relative(DIST_DIR, filePath).replaceAll('\\', '/');
    const ext = extname(filePath).toLowerCase();

    const kind =
      ext === '.js' || ext === '.mjs'
        ? 'js'
        : ext === '.css'
          ? 'css'
          : ext === '.wasm'
            ? 'wasm'
            : 'other';

    // Initial boot = files referenced in index.html + primary Jolt WASM binary
    const isInitial =
      initialSet.has(rel) ||
      rel === 'index.html' ||
      (kind === 'wasm' && rel.includes('jolt-physics'));

    const isLazyPT = rel.includes('pathtracer-lazy') || (kind === 'js' && buf.includes('PhysicalPathTracingMaterial'));
    if (isLazyPT && !isInitial) lazyPathTracerBytes += rawBytes;

    if (isInitial) {
      initialBootRawBytes += rawBytes;
      initialBootGzipBytes += gzipBytes;
      if (kind === 'js') {
        const text = buf.toString('utf8');
        if (
          text.includes('PhysicalPathTracingMaterial') ||
          text.includes('PathTracingSceneGenerator') ||
          text.includes('MeshBVHUniformStruct')
        ) {
          initialContainsPathTracer = true;
        }
      }
    } else {
      lazyRawBytes += rawBytes;
      lazyGzipBytes += gzipBytes;
    }

    buckets[kind].rawBytes += rawBytes;
    buckets[kind].gzipBytes += gzipBytes;
    buckets[kind].files.push({ path: rel, rawBytes, gzipBytes });
    entries.push({ path: rel, kind, rawBytes, gzipBytes, tier: isInitial ? 'initial' : 'lazy' });
  }

  const totalRawBytes = buckets.js.rawBytes + buckets.css.rawBytes + buckets.wasm.rawBytes + buckets.other.rawBytes;
  const totalGzipBytes = buckets.js.gzipBytes + buckets.css.gzipBytes + buckets.wasm.gzipBytes + buckets.other.gzipBytes;

  const stats = {
    generatedAt: new Date().toISOString(),
    totals: {
      rawBytes: totalRawBytes,
      gzipBytes: totalGzipBytes,
      jsWasmRawBytes: buckets.js.rawBytes + buckets.wasm.rawBytes,
      jsWasmGzipBytes: buckets.js.gzipBytes + buckets.wasm.gzipBytes,
      initialBootRawBytes,
      initialBootGzipBytes,
      lazyRawBytes,
      lazyGzipBytes,
      lazyPathTracerBytes,
      initialContainsPathTracer,
    },
    categories: {
      js: { rawBytes: buckets.js.rawBytes, gzipBytes: buckets.js.gzipBytes, count: buckets.js.files.length },
      css: { rawBytes: buckets.css.rawBytes, gzipBytes: buckets.css.gzipBytes, count: buckets.css.files.length },
      wasm: { rawBytes: buckets.wasm.rawBytes, gzipBytes: buckets.wasm.gzipBytes, count: buckets.wasm.files.length },
      other: { rawBytes: buckets.other.rawBytes, gzipBytes: buckets.other.gzipBytes, count: buckets.other.files.length },
    },
    files: entries,
  };

  mkdirSync(PUBLIC_DIR, { recursive: true });
  const json = JSON.stringify(stats, null, 2);
  writeFileSync(join(DIST_DIR, 'build-stats.json'), json);
  writeFileSync(join(PUBLIC_DIR, 'build-stats.json'), json);

  console.log('\n=== Arctic Rally Production Bundle Report ===');
  console.log('Tier'.padEnd(16), 'Raw'.padStart(12), 'Gzip'.padStart(12));
  console.log('-'.repeat(42));
  console.log('INITIAL BOOT'.padEnd(16), fmtBytes(initialBootRawBytes).padStart(12), fmtBytes(initialBootGzipBytes).padStart(12));
  console.log('LAZY / DECODERS'.padEnd(16), fmtBytes(lazyRawBytes).padStart(12), fmtBytes(lazyGzipBytes).padStart(12));
  console.log('TOTAL DIST'.padEnd(16), fmtBytes(totalRawBytes).padStart(12), fmtBytes(totalGzipBytes).padStart(12));
  console.log('-'.repeat(42));
  console.log(
    `PathTracer in initial boot: ${initialContainsPathTracer ? 'FAIL (LEAKED!)' : 'PASS (0 KB)'}`,
  );
  console.log('\nChunk breakdown:');
  for (const item of entries) {
    const tag = item.tier === 'initial' ? 'INIT' : 'LAZY';
    console.log(
      `  [${tag} ${item.kind.toUpperCase().padEnd(4)}] ${item.path.padEnd(46)} ${fmtBytes(item.rawBytes).padStart(10)} raw  | ${fmtBytes(item.gzipBytes).padStart(10)} gzip`,
    );
  }
  console.log('\nWrote dist/build-stats.json and public/build-stats.json\n');
}

run();
