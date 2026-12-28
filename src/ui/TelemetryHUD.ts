import type { TelemetryCollector } from '@perf/TelemetryCollector';

function applyStatus(el: HTMLSpanElement, level: 'ok' | 'warn' | 'crit'): void {
  const cls = level === 'crit' ? 'telemetry-value status-crit' : level === 'warn' ? 'telemetry-value status-warn' : 'telemetry-value status-ok';
  if (el.className !== cls) el.className = cls;
}

/**
 * Lightweight permanent DOM Telemetry HUD updating cached <span> nodes at 4 Hz (250 ms)
 * and memory counters at 2 Hz (500 ms) using tabular-nums to prevent layout reflow.
 */
export class TelemetryHUD {
  private readonly root: HTMLElement;
  private readonly fpsEl: HTMLSpanElement;
  private readonly frameMsEl: HTMLSpanElement;
  private readonly physicsMsEl: HTMLSpanElement;
  private readonly drawsEl: HTMLSpanElement;
  private readonly trisEl: HTMLSpanElement;
  private readonly memEl: HTMLSpanElement;
  private readonly joltHeapEl: HTMLSpanElement;
  private readonly bundleEl: HTMLSpanElement;
  private readonly badgeEl: HTMLSpanElement;

  private fastAccumMs = 0;
  private memAccumMs = 0;

  constructor(container: HTMLElement, private readonly collector: TelemetryCollector) {
    this.root = document.createElement('section');
    this.root.className = 'telemetry-hud';
    this.root.setAttribute('aria-label', 'Live performance telemetry');

    const header = document.createElement('div');
    header.className = 'telemetry-header';
    const title = document.createElement('span');
    title.textContent = 'Telemetry';
    this.badgeEl = document.createElement('span');
    this.badgeEl.className = 'telemetry-badge';
    this.badgeEl.textContent = 'PHASE 0';
    header.append(title, this.badgeEl);

    const grid = document.createElement('div');
    grid.className = 'telemetry-grid';

    const addRow = (label: string, initial: string): HTMLSpanElement => {
      const l = document.createElement('span');
      l.className = 'telemetry-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'telemetry-value';
      v.textContent = initial;
      grid.append(l, v);
      return v;
    };

    const addDivider = (): void => {
      const d = document.createElement('div');
      d.className = 'telemetry-divider';
      grid.append(d);
    };

    this.fpsEl = addRow('FPS (Avg / 1%)', '— / —');
    this.frameMsEl = addRow('Frame (Avg / P99)', '— / — ms');
    this.physicsMsEl = addRow('Physics (Jolt)', '— ms');
    addDivider();
    this.drawsEl = addRow('Draw Calls', '—');
    this.trisEl = addRow('Triangles', '—');
    this.memEl = addRow('Geo / Tex', '— / —');
    this.joltHeapEl = addRow('Jolt Free Heap', '—');
    addDivider();
    this.bundleEl = addRow('Bundle (JS+WASM)', collector.buildStatsLabel);

    this.root.append(header, grid);
    container.append(this.root);
  }

  setBadge(text: string): void {
    this.badgeEl.textContent = text;
  }

  /** Called every render frame; only mutates DOM textContent at 4 Hz / 2 Hz. */
  tick(dtMs: number): void {
    this.fastAccumMs += dtMs;
    this.memAccumMs += dtMs;

    if (this.fastAccumMs >= 250) {
      this.fastAccumMs = 0;
      const s = this.collector.computeSnapshot();
      if (s.sampleCount > 0) {
        this.fpsEl.textContent = `${s.avgFps.toFixed(0)} / ${s.low1Fps.toFixed(0)}`;
        applyStatus(this.fpsEl, s.avgFps < 50 ? 'crit' : s.avgFps < 58 ? 'warn' : 'ok');

        this.frameMsEl.textContent = `${s.avgFrameMs.toFixed(2)} / ${s.p99FrameMs.toFixed(2)} ms`;
        applyStatus(this.frameMsEl, s.avgFrameMs > 16.6 ? 'crit' : s.avgFrameMs > 15.0 ? 'warn' : 'ok');

        this.physicsMsEl.textContent = `${s.physicsMs.toFixed(2)} ms`;
        applyStatus(this.physicsMsEl, s.physicsMs > 3.5 ? 'crit' : s.physicsMs > 2.5 ? 'warn' : 'ok');

        this.drawsEl.textContent = `${s.drawCalls}`;
        applyStatus(this.drawsEl, s.drawCalls > 180 ? 'crit' : s.drawCalls > 150 ? 'warn' : 'ok');

        this.trisEl.textContent = s.triangles >= 1000 ? `${(s.triangles / 1000).toFixed(1)}K` : `${s.triangles}`;
        applyStatus(this.trisEl, s.triangles > 600_000 ? 'crit' : s.triangles > 450_000 ? 'warn' : 'ok');
      }
      if (this.bundleEl.textContent !== this.collector.buildStatsLabel) {
        this.bundleEl.textContent = this.collector.buildStatsLabel;
      }
    }

    if (this.memAccumMs >= 500) {
      this.memAccumMs = 0;
      const s = this.collector.latest;
      this.memEl.textContent = `${s.geometries} / ${s.textures}`;
      if (s.joltTotalBytes > 0) {
        const freeMb = (s.joltFreeBytes / (1024 * 1024)).toFixed(2);
        const totalMb = (s.joltTotalBytes / (1024 * 1024)).toFixed(0);
        this.joltHeapEl.textContent = `${freeMb} / ${totalMb} MB`;
      } else {
        this.joltHeapEl.textContent = `${(s.joltFreeBytes / (1024 * 1024)).toFixed(2)} MB`;
      }
    }
  }

  dispose(): void {
    this.root.remove();
  }
}
