import type { AudioBus } from './AudioBus';

const BASS_NOTES = [55.0, 55.0, 65.41, 55.0, 73.42, 65.41, 49.0, 55.0]; // Cold A-minor arctic groove

/**
 * Lightweight adaptive step-sequenced Web Audio music synth (Phase 1.4).
 * Intensity scales smoothly with speed, active boost, and Sector 5 town sprint.
 */
export class MusicSynth {
  private stepAccum = 0;
  private stepIndex = 0;

  constructor(private readonly bus: AudioBus) {}

  update(dt: number, speedKmh: number, isBoosting: boolean, isTownSprint: boolean): void {
    if (!this.bus.isUnlocked || !this.bus.ctx || !this.bus.musicGain || this.bus.volumes.muted) return;

    const bpm = 118 + Math.min(28, speedKmh * 0.1) + (isBoosting ? 12 : 0) + (isTownSprint ? 8 : 0);
    const stepDur = 60 / bpm / 2; // 8th-note steps

    this.stepAccum += dt;
    if (this.stepAccum < stepDur) return;
    this.stepAccum -= stepDur;

    const ctx = this.bus.ctx;
    const t = ctx.currentTime;
    const idx = this.stepIndex % BASS_NOTES.length;
    const freq = BASS_NOTES[idx];

    // Driving bass pulse
    const osc = ctx.createOscillator();
    osc.type = isBoosting ? 'sawtooth' : 'triangle';
    osc.frequency.setValueAtTime(freq, t);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(280 + speedKmh * 5 + (isBoosting ? 600 : 0), t);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.11, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + stepDur * 0.85);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.bus.musicGain);
    osc.start(t);
    osc.stop(t + stepDur * 0.9);

    // Subtle icy shimmer pad on downbeats
    if (idx % 4 === 0 && speedKmh > 25) {
      const pad = ctx.createOscillator();
      pad.type = 'sine';
      pad.frequency.setValueAtTime(freq * 4, t);
      const pg = ctx.createGain();
      pg.gain.setValueAtTime(0.035, t);
      pg.gain.exponentialRampToValueAtTime(0.001, t + stepDur * 3.5);
      pad.connect(pg);
      pg.connect(this.bus.musicGain);
      pad.start(t);
      pad.stop(t + stepDur * 3.6);
    }

    this.stepIndex++;
  }
}
