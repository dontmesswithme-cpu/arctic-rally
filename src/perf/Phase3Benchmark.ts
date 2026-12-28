import type { TelemetryCollector } from './TelemetryCollector';

export interface SectorBenchSlice {
  sectorId: string;
  label: string;
  progressS: number;
  frames: number;
  avgDraws: number;
  peakDraws: number;
  avgTris: number;
  peakTris: number;
  avgFrameMs: number;
  p99FrameMs: number;
  avgPhysMs: number;
  geometries: number;
  textures: number;
}

export interface Phase3BenchmarkReport {
  label: string;
  mode: 'quick' | 'full';
  timestampIso: string;
  buildStatsLabel: string;
  avgFps: number;
  avgFrameMs: number;
  p99FrameMs: number;
  avgDraws: number;
  peakDraws: number;
  avgTris: number;
  peakTris: number;
  avgPhysMs: number;
  geometries: number;
  textures: number;
  sectors: SectorBenchSlice[];
}

export interface BenchmarkDriver {
  warpToS: (s: number) => void;
  setSyntheticInput: (input: { throttle: number; steer: number; boost: boolean; brake: number } | null) => void;
  getTelemetry: () => TelemetryCollector;
  getLatestStats: () => {
    drawCalls: number;
    triangles: number;
    frameMs: number;
    physMs: number;
    geometries: number;
    textures: number;
  };
}

export const PHASE3_SECTORS: ReadonlyArray<{
  sectorId: string;
  label: string;
  progressS: number;
  throttle: number;
  steer: number;
  boost: boolean;
}> = [
  { sectorId: 'S1', label: 'Glacier Summit', progressS: 0.03, throttle: 1.0, steer: 0.0, boost: false },
  { sectorId: 'S2', label: 'Pine Forest', progressS: 0.25, throttle: 1.0, steer: 0.3, boost: false },
  { sectorId: 'S3', label: 'Rock Tunnels', progressS: 0.435, throttle: 1.0, steer: 0.0, boost: true },
  { sectorId: 'S4', label: 'Frozen Lake', progressS: 0.65, throttle: 1.0, steer: -0.3, boost: false },
  { sectorId: 'S5', label: 'Industrial Town', progressS: 0.88, throttle: 1.0, steer: 0.0, boost: false },
];

/**
 * Locked deterministic 5-sector benchmark harness for Phase 3 Keep/Undo gates.
 * Supports `quick` (4 frames/sector — ideal for SwiftShader CI verification)
 * and `full` (12s fixed slices across all 5 sectors = 60s on hardware 60 FPS GPU).
 */
export class Phase3Benchmark {
  private running = false;
  private mode: 'quick' | 'full' = 'quick';
  private label = 'Baseline';
  private sectorIdx = -1;
  private warmupRemaining = 0;
  private framesInSlice = 0;
  private targetFramesPerSlice = 4;
  private sliceStartMs = 0;
  private sectorFramesMs: number[] = [];
  private sectorPhysMs: number[] = [];
  private sectorDraws: number[] = [];
  private sectorTris: number[] = [];
  private slices: SectorBenchSlice[] = [];
  private onComplete: ((report: Phase3BenchmarkReport) => void) | null = null;
  private reportEl: HTMLPreElement | null = null;

  lastReport: Phase3BenchmarkReport | null = null;

  constructor(private readonly driver: BenchmarkDriver) {}

  isRunning(): boolean {
    return this.running;
  }

  start(
    label: string,
    mode: 'quick' | 'full' = 'quick',
    onComplete?: (report: Phase3BenchmarkReport) => void,
    reportContainer?: HTMLElement,
  ): void {
    if (this.running) return;
    this.running = true;
    this.label = label;
    this.mode = mode;
    this.sectorIdx = -1;
    this.slices = [];
    this.targetFramesPerSlice = mode === 'quick' ? 4 : 720;
    this.onComplete = onComplete ?? null;

    if (reportContainer) {
      if (!this.reportEl) {
        this.reportEl = document.createElement('pre');
        this.reportEl.id = 'phase3-bench-report';
        this.reportEl.className = 'debug-bench-report';
        reportContainer.append(this.reportEl);
      }
      this.reportEl.textContent = `Running Phase 3 benchmark (${label}, ${mode})…`;
    }

    this.advanceSector();
  }

  private advanceSector(): void {
    this.sectorIdx++;
    if (this.sectorIdx >= PHASE3_SECTORS.length) {
      this.finish();
      return;
    }
    const spec = PHASE3_SECTORS[this.sectorIdx];
    this.driver.warpToS(spec.progressS);
    this.driver.setSyntheticInput({
      throttle: spec.throttle,
      steer: spec.steer,
      boost: spec.boost,
      brake: 0,
    });
    // Skip 2 frames after warp so CSM, Planar Reflection, and TireTracks settle
    this.warmupRemaining = 2;
    this.framesInSlice = 0;
    this.sectorFramesMs = [];
    this.sectorPhysMs = [];
    this.sectorDraws = [];
    this.sectorTris = [];
    this.sliceStartMs = performance.now();
  }

  /** Called once per rendered frame after telemetry.recordFrame(). */
  onFrame(): void {
    if (!this.running) return;
    if (this.warmupRemaining > 0) {
      this.warmupRemaining--;
      this.sliceStartMs = performance.now();
      return;
    }

    const stats = this.driver.getLatestStats();
    this.sectorFramesMs.push(stats.frameMs);
    this.sectorPhysMs.push(stats.physMs);
    this.sectorDraws.push(stats.drawCalls);
    this.sectorTris.push(stats.triangles);
    this.framesInSlice++;

    const fullElapsed = this.mode === 'full' && performance.now() - this.sliceStartMs >= 12000;
    if (this.framesInSlice >= this.targetFramesPerSlice || fullElapsed) {
      const spec = PHASE3_SECTORS[this.sectorIdx];
      const sortedMs = [...this.sectorFramesMs].sort((a, b) => a - b);
      const p99 = sortedMs[Math.min(sortedMs.length - 1, Math.floor(sortedMs.length * 0.99))] ?? 0;
      const sum = (arr: number[]): number => arr.reduce((a, b) => a + b, 0);
      const n = Math.max(1, this.framesInSlice);

      this.slices.push({
        sectorId: spec.sectorId,
        label: spec.label,
        progressS: spec.progressS,
        frames: n,
        avgDraws: Math.round((sum(this.sectorDraws) / n) * 10) / 10,
        peakDraws: Math.max(...this.sectorDraws),
        avgTris: Math.round(sum(this.sectorTris) / n),
        peakTris: Math.max(...this.sectorTris),
        avgFrameMs: Math.round((sum(this.sectorFramesMs) / n) * 100) / 100,
        p99FrameMs: Math.round(p99 * 100) / 100,
        avgPhysMs: Math.round((sum(this.sectorPhysMs) / n) * 100) / 100,
        geometries: stats.geometries,
        textures: stats.textures,
      });
      this.advanceSector();
    }
  }

  private finish(): void {
    this.running = false;
    this.driver.setSyntheticInput(null);
    const n = Math.max(1, this.slices.length);
    const avg = (fn: (s: SectorBenchSlice) => number): number =>
      this.slices.reduce((acc, s) => acc + fn(s), 0) / n;

    const avgFrameMs = Math.round(avg((s) => s.avgFrameMs) * 100) / 100;
    const peakP99 = Math.round(Math.max(...this.slices.map((s) => s.p99FrameMs)) * 100) / 100;
    const lastSlice = this.slices[this.slices.length - 1];

    const report: Phase3BenchmarkReport = {
      label: this.label,
      mode: this.mode,
      timestampIso: new Date().toISOString(),
      buildStatsLabel: this.driver.getTelemetry().buildStatsLabel,
      avgFps: avgFrameMs > 0 ? Math.round((1000 / avgFrameMs) * 10) / 10 : 0,
      avgFrameMs,
      p99FrameMs: peakP99,
      avgDraws: Math.round(avg((s) => s.avgDraws) * 10) / 10,
      peakDraws: Math.max(...this.slices.map((s) => s.peakDraws)),
      avgTris: Math.round(avg((s) => s.avgTris)),
      peakTris: Math.max(...this.slices.map((s) => s.peakTris)),
      avgPhysMs: Math.round(avg((s) => s.avgPhysMs) * 100) / 100,
      geometries: lastSlice?.geometries ?? 0,
      textures: lastSlice?.textures ?? 0,
      sectors: this.slices,
    };

    this.lastReport = report;
    const lines = [
      `[${report.label}] avgDraws=${report.avgDraws} peakDraws=${report.peakDraws} avgTris=${(report.avgTris / 1000).toFixed(1)}K peakTris=${(report.peakTris / 1000).toFixed(1)}K phys=${report.avgPhysMs}ms frame=${report.avgFrameMs}ms p99=${report.p99FrameMs}ms geo=${report.geometries} tex=${report.textures}`,
      ...report.sectors.map(
        (s) =>
          `  ${s.sectorId} (${s.label}): draws=${s.avgDraws}/${s.peakDraws} tris=${(s.avgTris / 1000).toFixed(1)}K/${(s.peakTris / 1000).toFixed(1)}K frame=${s.avgFrameMs}ms phys=${s.avgPhysMs}ms`,
      ),
    ];
    const summaryText = lines.join('\n');
    console.log('[Phase3Benchmark]', summaryText);
    if (this.reportEl) {
      this.reportEl.textContent = summaryText;
    }
    this.onComplete?.(report);
  }
}
