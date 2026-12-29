export interface AudioBusVolumes {
  master: number;
  sfx: number;
  music: number;
  muted: boolean;
}

/**
 * Native Web Audio API routing bus with independent Master / SFX / Music gain channels
 * unlocked cleanly on first user gesture (Phase 1.4).
 */
export class AudioBus {
  readonly volumes: AudioBusVolumes = {
    master: 0.72,
    sfx: 0.82,
    music: 0.45,
    muted: false,
  };

  ctx: AudioContext | null = null;
  masterGain: GainNode | null = null;
  sfxGain: GainNode | null = null;
  musicGain: GainNode | null = null;
  isUnlocked = false;
  private paused = false;

  unlock(): void {
    if (this.isUnlocked) {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return;
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx();
    this.masterGain = this.ctx.createGain();
    this.sfxGain = this.ctx.createGain();
    this.musicGain = this.ctx.createGain();

    this.sfxGain.connect(this.masterGain);
    this.musicGain.connect(this.masterGain);
    this.masterGain.connect(this.ctx.destination);

    this.applyGains();
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    this.isUnlocked = true;
  }

  setVolume(channel: 'master' | 'sfx' | 'music', value: number): void {
    this.volumes[channel] = Math.max(0, Math.min(1, value));
    this.applyGains();
  }

  setMuted(muted: boolean): void {
    this.volumes.muted = muted;
    this.applyGains();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.applyGains();
  }

  private applyGains(): void {
    if (!this.ctx || !this.masterGain || !this.sfxGain || !this.musicGain) return;
    const t = this.ctx.currentTime;
    const masterVal = this.volumes.muted || this.paused ? 0 : this.volumes.master;
    this.masterGain.gain.setTargetAtTime(masterVal, t, 0.03);
    this.sfxGain.gain.setTargetAtTime(this.volumes.sfx, t, 0.03);
    this.musicGain.gain.setTargetAtTime(this.volumes.music, t, 0.03);
  }

  dispose(): void {
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.masterGain = null;
    this.sfxGain = null;
    this.musicGain = null;
    this.isUnlocked = false;
  }
}
