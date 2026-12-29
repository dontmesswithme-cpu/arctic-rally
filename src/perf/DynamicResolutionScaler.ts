const SCALE_LADDER = [1.0, 0.9, 0.8, 0.72] as const;

export interface DynamicResolutionCallbacks {
  /** Called only when scale actually changes (triggers zero shader recompiles). */
  onScaleChanged(scale: number): void;
}

/**
 * Asphalt 8 / Console-Style Auto Dynamic Resolution Scaler (DRS):
 * - Smooths frame time via EMA (ignores tab-switch spikes >150 ms)
 * - Steps backing resolution cleanly across [1.00, 0.90, 0.80, 0.72]
 * - Steps down when sustained FPS < 46 for 1.2s; steps back up when FPS > 57 for 2.8s
 * - Includes cooldown & hysteresis so resolution never pumps/flickers
 */
export class DynamicResolutionScaler {
  private enabled = false;
  private levelIndex = 0; // 0 = 1.00x native locked max
  private emaMs = 16.67;
  private lowAccumSec = 0;
  private highAccumSec = 0;
  private cooldownSec = 2.0; // Let boot shaders settle before adjusting

  constructor(private readonly callbacks: DynamicResolutionCallbacks) {}

  getScale(): number {
    return SCALE_LADDER[this.levelIndex];
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.lowAccumSec = 0;
    this.highAccumSec = 0;
    if (!enabled && this.levelIndex !== 0) {
      this.levelIndex = 0;
      this.callbacks.onScaleChanged(1.0);
    }
  }

  update(dtSec: number): void {
    if (!this.enabled) return;
    if (dtSec <= 0 || dtSec > 0.15) return; // Ignore tab background spikes

    const dtMs = dtSec * 1000;
    this.emaMs += (dtMs - this.emaMs) * 0.10;

    if (this.cooldownSec > 0) {
      this.cooldownSec = Math.max(0, this.cooldownSec - dtSec);
      return;
    }

    const fps = 1000 / Math.max(1, this.emaMs);
    if (fps < 46 && this.levelIndex < SCALE_LADDER.length - 1) {
      this.lowAccumSec += dtSec;
      this.highAccumSec = 0;
      if (this.lowAccumSec >= 1.2) {
        this.levelIndex++;
        this.lowAccumSec = 0;
        this.cooldownSec = 1.6;
        this.callbacks.onScaleChanged(SCALE_LADDER[this.levelIndex]);
      }
    } else if (fps > 57 && this.levelIndex > 0) {
      this.highAccumSec += dtSec;
      this.lowAccumSec = 0;
      if (this.highAccumSec >= 2.8) {
        this.levelIndex--;
        this.highAccumSec = 0;
        this.cooldownSec = 2.2;
        this.callbacks.onScaleChanged(SCALE_LADDER[this.levelIndex]);
      }
    } else {
      this.lowAccumSec = Math.max(0, this.lowAccumSec - dtSec * 0.5);
      this.highAccumSec = Math.max(0, this.highAccumSec - dtSec * 0.5);
    }
  }

  getStatusLabel(): string {
    return `${this.enabled ? 'ON' : 'OFF'} (${Math.round(this.getScale() * 100)}%)`;
  }
}
