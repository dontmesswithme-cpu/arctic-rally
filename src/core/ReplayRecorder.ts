import type { InputSnapshot } from './InputManager';

export type ReplayMode = 'idle' | 'recording' | 'playing';

export interface ReplayFrame {
  tick: number;
  throttle: number;
  brake: number;
  steer: number;
  handbrake: number;
  boost: number;
}

/**
 * Deterministic replay recorder/player harness stub for Phase 3 benchmarking.
 */
export class ReplayRecorder {
  mode: ReplayMode = 'idle';
  private frames: ReplayFrame[] = [];
  private cursor = 0;

  startRecording(): void {
    this.frames = [];
    this.cursor = 0;
    this.mode = 'recording';
  }

  startPlayback(): boolean {
    if (this.frames.length === 0) return false;
    this.cursor = 0;
    this.mode = 'playing';
    return true;
  }

  stop(): void {
    this.mode = 'idle';
    this.cursor = 0;
  }

  recordFrame(tick: number, input: Readonly<InputSnapshot>): void {
    if (this.mode !== 'recording') return;
    this.frames.push({
      tick,
      throttle: input.throttle,
      brake: input.brake,
      steer: input.steer,
      handbrake: input.handbrake ? 1 : 0,
      boost: input.boost ? 1 : 0,
    });
  }

  samplePlayback(): ReplayFrame | null {
    if (this.mode !== 'playing') return null;
    if (this.cursor >= this.frames.length) {
      this.mode = 'idle';
      return null;
    }
    return this.frames[this.cursor++];
  }

  getFrameCount(): number {
    return this.frames.length;
  }
}
