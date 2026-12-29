import type { JoltManager } from '@physics/JoltManager';
import type { Renderer } from '@rendering/Renderer';
import type { PostProcessingPipeline } from '@effects/PostProcessingPipeline';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import type { TelemetryCollector } from '@perf/TelemetryCollector';
import type { TelemetryHUD } from '@ui/TelemetryHUD';

export const FIXED_DT = 1 / 60;
export const MAX_FRAME_DT = 0.05;
export const MAX_SUBSTEPS = 4;

export interface EngineCallbacks {
  onFixedUpdate?: (dt: number, tick: number) => void;
  onAfterPhysicsStep?: () => void;
  onSyncVisuals?: (alpha: number, frameDt: number) => void;
  onBeforeRender?: () => void;
  onAfterFrame?: () => void;
}

/**
 * Decoupled fixed-timestep simulation loop with render interpolation.
 * Enforces zero heap allocations inside the hot requestAnimationFrame tick.
 */
export class Engine {
  private rafId = 0;
  private running = false;
  private paused = false;
  private renderSuspended = false;
  private lastTimeMs = 0;
  private accumulator = 0;
  private tickCount = 0;
  private lastPhysicsMs = 0;
  private hitstopTimerSec = 0;
  private hitstopCooldownSec = 0;

  private readonly tickBound = (nowMs: number): void => this.loop(nowMs);

  constructor(
    private readonly jolt: JoltManager,
    private readonly renderer: Renderer,
    private readonly postProcessing: PostProcessingPipeline,
    private readonly telemetry: TelemetryCollector,
    private readonly hud: TelemetryHUD,
    private readonly callbacks: EngineCallbacks = {},
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTimeMs = performance.now();
    this.rafId = requestAnimationFrame(this.tickBound);
  }

  /**
   * Freezes physics & world time briefly on heavy solid impacts while keeping camera shake & VFX live.
   * Built-in cooldown prevents stuttering during continuous wall scrapes.
   */
  triggerHitstop(durationSec: number): void {
    if (this.paused || this.hitstopCooldownSec > 0) return;
    const clamped = Math.min(0.095, Math.max(0.025, durationSec));
    if (clamped > this.hitstopTimerSec) {
      this.hitstopTimerSec = clamped;
      this.hitstopCooldownSec = 0.55;
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) {
      this.lastTimeMs = performance.now();
      this.accumulator = 0;
    } else {
      this.hitstopTimerSec = 0;
    }
  }

  /** Suspends raster rendering so Path-Traced Photo Mode owns the WebGL2 canvas cleanly. */
  setRenderSuspended(suspended: boolean): void {
    this.renderSuspended = suspended;
    if (!suspended) {
      this.lastTimeMs = performance.now();
      this.accumulator = 0;
    }
  }

  isPaused(): boolean {
    return this.paused;
  }

  getTickCount(): number {
    return this.tickCount;
  }

  private loop(nowMs: number): void {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.tickBound);

    const rawDtMs = nowMs - this.lastTimeMs;
    this.lastTimeMs = nowMs;
    const rawDtSec = Math.max(0, rawDtMs * 0.001);
    const clampedDtSec = rawDtSec > MAX_FRAME_DT ? MAX_FRAME_DT : rawDtSec;

    if (!this.paused) {
      if (this.hitstopCooldownSec > 0) {
        this.hitstopCooldownSec = Math.max(0, this.hitstopCooldownSec - clampedDtSec);
      }
      if (this.hitstopTimerSec > 0) {
        this.hitstopTimerSec = Math.max(0, this.hitstopTimerSec - clampedDtSec);
        this.lastPhysicsMs = 0;
      } else {
        this.accumulator += clampedDtSec;
        const physStart = performance.now();
        let substeps = 0;
        while (this.accumulator >= FIXED_DT && substeps < MAX_SUBSTEPS) {
          if (this.callbacks.onFixedUpdate) {
            this.callbacks.onFixedUpdate(FIXED_DT, this.tickCount);
          }
          this.jolt.step(FIXED_DT, 2);
          if (this.callbacks.onAfterPhysicsStep) {
            this.callbacks.onAfterPhysicsStep();
          }
          this.accumulator -= FIXED_DT;
          this.tickCount++;
          substeps++;
        }
        if (substeps === MAX_SUBSTEPS) {
          this.accumulator = 0;
        }
        this.lastPhysicsMs = performance.now() - physStart;
        ShaderUniformBus.uTime.value += clampedDtSec;
      }
    } else {
      this.lastPhysicsMs = 0;
    }

    if (this.renderSuspended) {
      return;
    }

    const alpha = this.accumulator / FIXED_DT;
    if (this.callbacks.onSyncVisuals) {
      this.callbacks.onSyncVisuals(alpha, clampedDtSec);
    }

    this.renderer.webgl.info.reset();
    if (this.callbacks.onBeforeRender && !this.paused) {
      this.callbacks.onBeforeRender();
    }
    this.postProcessing.render(clampedDtSec);

    this.telemetry.recordFrame(
      rawDtMs > 0 ? rawDtMs : 16.6667,
      this.lastPhysicsMs,
      this.renderer.webgl,
      this.jolt.getFreeMemoryBytes(),
      this.jolt.getTotalMemoryBytes(),
    );
    this.hud.tick(rawDtMs > 0 ? rawDtMs : 16.6667);
    if (this.callbacks.onAfterFrame) {
      this.callbacks.onAfterFrame();
    }
  }

  dispose(): void {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }
}
