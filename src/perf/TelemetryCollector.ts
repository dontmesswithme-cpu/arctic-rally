import type * as THREE from 'three';

export interface BuildStatsPayload {
  generatedAt: string;
  totals: {
    rawBytes: number;
    gzipBytes: number;
    jsWasmRawBytes: number;
    jsWasmGzipBytes: number;
  };
  categories: {
    js: { rawBytes: number; gzipBytes: number; count: number };
    css: { rawBytes: number; gzipBytes: number; count: number };
    wasm: { rawBytes: number; gzipBytes: number; count: number };
    other: { rawBytes: number; gzipBytes: number; count: number };
  };
}

export interface TelemetrySnapshot {
  avgFps: number;
  low1Fps: number;
  avgFrameMs: number;
  p99FrameMs: number;
  physicsMs: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  joltFreeBytes: number;
  joltTotalBytes: number;
  sampleCount: number;
  buildStatsLabel: string;
  timestampIso: string;
}

const RING_SIZE = 120;

export class TelemetryCollector {
  private readonly frameTimes = new Float64Array(RING_SIZE);
  private readonly sortScratch = new Float64Array(RING_SIZE);
  private readonly physicsTimes = new Float64Array(RING_SIZE);
  private writeIndex = 0;
  private filledCount = 0;

  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastGeometries = 0;
  private lastTextures = 0;
  private lastJoltFree = 0;
  private lastJoltTotal = 0;

  buildStats: BuildStatsPayload | null = null;
  buildStatsLabel = 'Dev Mode — Run npm run build';

  readonly latest: TelemetrySnapshot = {
    avgFps: 0,
    low1Fps: 0,
    avgFrameMs: 0,
    p99FrameMs: 0,
    physicsMs: 0,
    drawCalls: 0,
    triangles: 0,
    geometries: 0,
    textures: 0,
    joltFreeBytes: 0,
    joltTotalBytes: 0,
    sampleCount: 0,
    buildStatsLabel: this.buildStatsLabel,
    timestampIso: '',
  };

  async loadBuildStats(): Promise<void> {
    try {
      const res = await fetch('/build-stats.json', { cache: 'no-store' });
      if (!res.ok) return;
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('json')) return;
      const data = (await res.json()) as BuildStatsPayload;
      if (data && data.totals) {
        this.buildStats = data;
        const rawMb = (data.totals.jsWasmRawBytes / 1024).toFixed(0);
        const gzKb = (data.totals.jsWasmGzipBytes / 1024).toFixed(0);
        this.buildStatsLabel = `${rawMb} KB raw / ${gzKb} KB gz`;
        this.latest.buildStatsLabel = this.buildStatsLabel;
      }
    } catch {
      // Dev mode fallback remains active.
    }
  }

  /** Zero-allocation per-frame telemetry push. */
  recordFrame(
    frameMs: number,
    physicsMs: number,
    renderer: THREE.WebGLRenderer,
    joltFreeBytes: number,
    joltTotalBytes: number,
  ): void {
    this.frameTimes[this.writeIndex] = frameMs;
    this.physicsTimes[this.writeIndex] = physicsMs;
    this.writeIndex = (this.writeIndex + 1) % RING_SIZE;
    if (this.filledCount < RING_SIZE) this.filledCount++;

    const info = renderer.info;
    this.lastDrawCalls = info.render.calls;
    this.lastTriangles = info.render.triangles;
    this.lastGeometries = info.memory.geometries;
    this.lastTextures = info.memory.textures;
    this.lastJoltFree = joltFreeBytes;
    this.lastJoltTotal = joltTotalBytes;
  }

  /** Compute rolling statistics using pre-allocated scratch buffer (called at 4 Hz). */
  computeSnapshot(): Readonly<TelemetrySnapshot> {
    const n = this.filledCount;
    const out = this.latest;
    if (n === 0) return out;

    let sumFrame = 0;
    let sumPhys = 0;
    for (let i = 0; i < n; i++) {
      const f = this.frameTimes[i];
      sumFrame += f;
      sumPhys += this.physicsTimes[i];
      this.sortScratch[i] = f;
    }

    // Insertion sort on <= 120 elements (zero heap allocations)
    for (let i = 1; i < n; i++) {
      const key = this.sortScratch[i];
      let j = i - 1;
      while (j >= 0 && this.sortScratch[j] > key) {
        this.sortScratch[j + 1] = this.sortScratch[j];
        j--;
      }
      this.sortScratch[j + 1] = key;
    }

    const avgMs = sumFrame / n;
    const p99Idx = Math.min(n - 1, Math.floor(n * 0.99));
    const p99Ms = this.sortScratch[p99Idx];

    // 1% low FPS = inverse of slowest ~1% frame average
    const lowCount = Math.max(1, Math.ceil(n * 0.01));
    let lowSum = 0;
    for (let i = n - lowCount; i < n; i++) {
      lowSum += this.sortScratch[i];
    }
    const lowAvgMs = lowSum / lowCount;

    out.avgFrameMs = avgMs;
    out.p99FrameMs = p99Ms;
    out.avgFps = avgMs > 0 ? 1000 / avgMs : 0;
    out.low1Fps = lowAvgMs > 0 ? 1000 / lowAvgMs : 0;
    out.physicsMs = sumPhys / n;
    out.drawCalls = this.lastDrawCalls;
    out.triangles = this.lastTriangles;
    out.geometries = this.lastGeometries;
    out.textures = this.lastTextures;
    out.joltFreeBytes = this.lastJoltFree;
    out.joltTotalBytes = this.lastJoltTotal;
    out.sampleCount = n;
    out.buildStatsLabel = this.buildStatsLabel;
    return out;
  }

  getLastFrameStats(): {
    drawCalls: number;
    triangles: number;
    frameMs: number;
    physMs: number;
    geometries: number;
    textures: number;
  } {
    const idx = (this.writeIndex - 1 + RING_SIZE) % RING_SIZE;
    return {
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      frameMs: this.filledCount > 0 ? this.frameTimes[idx] : 0,
      physMs: this.filledCount > 0 ? this.physicsTimes[idx] : 0,
      geometries: this.lastGeometries,
      textures: this.lastTextures,
    };
  }

  exportJson(extra?: Record<string, unknown>): string {
    const snap = this.computeSnapshot();
    const payload = {
      ...snap,
      timestampIso: new Date().toISOString(),
      buildStats: this.buildStats,
      ...extra,
    };
    return JSON.stringify(payload, null, 2);
  }
}
