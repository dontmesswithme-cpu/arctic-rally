export interface JobSystemStats {
  workerCount: number;
  sharedArrayBufferSupported: boolean;
  crossOriginIsolated: boolean;
  completedJobs: number;
  lastJobMs: number;
}

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/**
 * Phase 4 Step 6: Multithreaded Web Worker Job System.
 * - Detects `crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined'`
 *   (enabled in production by COOP/COEP headers in server.mjs).
 * - Automatically falls back to Transferable ArrayBuffers when unisolated.
 * - Dispatches spatial culling & off-thread work cleanly without blocking frame submission.
 */
export class JobSystem {
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, PendingJob>();
  private nextJobId = 1;
  private rrCursor = 0;
  private completedJobs = 0;
  private lastJobMs = 0;
  readonly sharedArrayBufferSupported: boolean;
  readonly isIsolated: boolean;
  enabled = true;

  constructor(workerCount?: number) {
    this.isIsolated = typeof globalThis.crossOriginIsolated === 'boolean' && globalThis.crossOriginIsolated;
    this.sharedArrayBufferSupported = this.isIsolated && typeof SharedArrayBuffer !== 'undefined';

    const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 2;
    const count = Math.max(1, Math.min(4, workerCount ?? Math.max(2, hw - 1)));

    if (typeof Worker !== 'undefined') {
      for (let i = 0; i < count; i++) {
        try {
          const w = new Worker(new URL('../workers/culling.worker.ts', import.meta.url), {
            type: 'module',
            name: `ArcticRallyWorker-${i}`,
          });
          w.onmessage = (evt: MessageEvent<{ id: number; elapsedMs?: number }>) => {
            const data = evt.data;
            const job = this.pending.get(data.id);
            if (!job) return;
            this.pending.delete(data.id);
            this.completedJobs++;
            if (typeof data.elapsedMs === 'number') this.lastJobMs = data.elapsedMs;
            job.resolve(data);
          };
          w.onerror = (err) => {
            console.warn(`[JobSystem] Worker-${i} error:`, err.message);
          };
          this.workers.push(w);
        } catch (err) {
          console.warn('[JobSystem] Worker spawn failed, running single-threaded fallback:', err);
          break;
        }
      }
    }
  }

  /** Dispatches an off-thread distance-cull job and resolves with compacted visible indices. */
  dispatchDistanceCull(
    positions: Float32Array,
    camX: number,
    camY: number,
    camZ: number,
    minDistSq: number,
    maxDistSq: number,
  ): Promise<{ indices: Int32Array; count: number; elapsedMs: number }> {
    if (!this.enabled || this.workers.length === 0) {
      // Zero-crash synchronous fallback
      const t0 = performance.now();
      const n = Math.floor(positions.length / 3);
      const out = new Int32Array(n);
      let count = 0;
      for (let i = 0; i < n; i++) {
        const i3 = i * 3;
        const dx = positions[i3] - camX;
        const dy = positions[i3 + 1] - camY;
        const dz = positions[i3 + 2] - camZ;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq >= minDistSq && dSq <= maxDistSq) out[count++] = i;
      }
      const elapsedMs = performance.now() - t0;
      this.completedJobs++;
      this.lastJobMs = elapsedMs;
      return Promise.resolve({ indices: out.subarray(0, count), count, elapsedMs });
    }

    const id = this.nextJobId++;
    const worker = this.workers[this.rrCursor % this.workers.length];
    this.rrCursor++;

    // Clone slice so caller's persistent source buffer stays intact across zero-copy transfer
    const copy = positions.slice();
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      worker.postMessage(
        { id, type: 'distance_cull', positions: copy, camX, camY, camZ, minDistSq, maxDistSq },
        [copy.buffer],
      );
    });
  }

  getStats(): JobSystemStats {
    return {
      workerCount: this.workers.length,
      sharedArrayBufferSupported: this.sharedArrayBufferSupported,
      crossOriginIsolated: this.isIsolated,
      completedJobs: this.completedJobs,
      lastJobMs: this.lastJobMs,
    };
  }

  dispose(): void {
    for (const p of this.pending.values()) {
      p.reject(new Error('JobSystem disposed'));
    }
    this.pending.clear();
    for (const w of this.workers) {
      w.terminate();
    }
    this.workers.length = 0;
  }
}
