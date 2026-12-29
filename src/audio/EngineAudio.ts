import type { VehicleTelemetry } from '@vehicle/VehicleInterface';
import { SURFACE_IDS } from '@world/SectorTypes';
import type { AudioBus } from './AudioBus';
import { VoicePool } from './VoicePool';

function makeSoftClipCurve(samples = 256): Float32Array<ArrayBuffer> {
  const buf = new ArrayBuffer(samples * 4);
  const curve = new Float32Array(buf);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    curve[i] = Math.tanh(x * 2.4);
  }
  return curve;
}

function makeNoiseBuffer(ctx: AudioContext, seconds = 2): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    // Slightly pink-tinted noise for richer snow/exhaust texture
    last = (last + 0.08 * white) / 1.08;
    data[i] = last * 2.2;
  }
  return buffer;
}

/**
 * Procedural Rally Engine Synth, Turbo/Anti-Lag, Plasma Boost Roar, Surface Tire Scrub & Impacts (Phase 1.4).
 */
export class EngineAudio {
  private initialized = false;
  private oscA: OscillatorNode | null = null;
  private oscB: OscillatorNode | null = null;
  private subOsc: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  private turboOsc: OscillatorNode | null = null;
  private turboGain: GainNode | null = null;

  private boostNoiseGain: GainNode | null = null;
  private boostFilter: BiquadFilterNode | null = null;

  private scrubFilter: BiquadFilterNode | null = null;
  private scrubGain: GainNode | null = null;

  private alarmAccum = 0;
  private noiseBuffer: AudioBuffer | null = null;

  constructor(private readonly bus: AudioBus) {}

  private ensureInit(): void {
    if (this.initialized || !this.bus.ctx || !this.bus.sfxGain) return;
    const ctx = this.bus.ctx;
    this.noiseBuffer = makeNoiseBuffer(ctx, 2.0);

    // Engine formant synth
    this.oscA = ctx.createOscillator();
    this.oscA.type = 'sawtooth';
    this.oscB = ctx.createOscillator();
    this.oscB.type = 'triangle';
    this.subOsc = ctx.createOscillator();
    this.subOsc.type = 'sine';

    const shaper = ctx.createWaveShaper();
    shaper.curve = makeSoftClipCurve();

    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = 'bandpass';
    this.engineFilter.Q.value = 1.6;
    this.engineFilter.frequency.value = 280;

    this.engineGain = ctx.createGain();
    this.engineGain.gain.value = 0.0;

    this.oscA.connect(shaper);
    this.oscB.connect(shaper);
    this.subOsc.connect(shaper);
    shaper.connect(this.engineFilter);
    this.engineFilter.connect(this.engineGain);
    this.engineGain.connect(this.bus.sfxGain);

    // Turbo whistle
    this.turboOsc = ctx.createOscillator();
    this.turboOsc.type = 'sine';
    this.turboOsc.frequency.value = 1600;
    this.turboGain = ctx.createGain();
    this.turboGain.gain.value = 0.0;
    this.turboOsc.connect(this.turboGain);
    this.turboGain.connect(this.bus.sfxGain);

    // Plasma boost roar (looped noise -> bandpass)
    const boostSrc = ctx.createBufferSource();
    boostSrc.buffer = this.noiseBuffer;
    boostSrc.loop = true;
    this.boostFilter = ctx.createBiquadFilter();
    this.boostFilter.type = 'bandpass';
    this.boostFilter.Q.value = 2.0;
    this.boostFilter.frequency.value = 420;
    this.boostNoiseGain = ctx.createGain();
    this.boostNoiseGain.gain.value = 0;
    boostSrc.connect(this.boostFilter);
    this.boostFilter.connect(this.boostNoiseGain);
    this.boostNoiseGain.connect(this.bus.sfxGain);

    // Surface tire scrub (looped noise -> dynamic surface filter)
    const scrubSrc = ctx.createBufferSource();
    scrubSrc.buffer = this.noiseBuffer;
    scrubSrc.loop = true;
    this.scrubFilter = ctx.createBiquadFilter();
    this.scrubFilter.type = 'bandpass';
    this.scrubFilter.Q.value = 1.3;
    this.scrubFilter.frequency.value = 800;
    this.scrubGain = ctx.createGain();
    this.scrubGain.gain.value = 0;
    scrubSrc.connect(this.scrubFilter);
    this.scrubFilter.connect(this.scrubGain);
    this.scrubGain.connect(this.bus.sfxGain);

    this.oscA.start();
    this.oscB.start();
    this.subOsc.start();
    this.turboOsc.start();
    boostSrc.start();
    scrubSrc.start();

    this.initialized = true;
  }

  update(dt: number, v: Readonly<VehicleTelemetry>): void {
    if (!this.bus.isUnlocked) return;
    this.ensureInit();
    if (!this.initialized || !this.bus.ctx) return;

    const ctx = this.bus.ctx;
    const t = ctx.currentTime;

    const rpmNorm = Math.max(0, Math.min(1.2, (v.rpm - 1000) / 6800));
    const baseFreq = 58 + rpmNorm * 185;
    this.oscA!.frequency.setTargetAtTime(baseFreq, t, 0.03);
    this.oscB!.frequency.setTargetAtTime(baseFreq * 1.015, t, 0.03);
    this.subOsc!.frequency.setTargetAtTime(baseFreq * 0.5, t, 0.03);

    const engVol = 0.08 + v.throttle * 0.14 + rpmNorm * 0.09;
    this.engineGain!.gain.setTargetAtTime(engVol, t, 0.04);
    this.engineFilter!.frequency.setTargetAtTime(220 + rpmNorm * 950 + v.throttle * 380, t, 0.04);

    // Turbo whistle tracks boost + high RPM
    const turboVol = Math.max(0, (rpmNorm - 0.35) * 0.028 + (v.isBoosting ? 0.032 : 0));
    this.turboOsc!.frequency.setTargetAtTime(1400 + rpmNorm * 2400 + v.heat * 850, t, 0.05);
    this.turboGain!.gain.setTargetAtTime(turboVol, t, 0.05);

    // Plasma boost roar
    const boostVol = v.isBoosting ? 0.18 + v.heat * 0.16 : 0;
    this.boostFilter!.frequency.setTargetAtTime(320 + v.heat * 1100, t, 0.05);
    this.boostNoiseGain!.gain.setTargetAtTime(boostVol, t, 0.05);

    // Tire scrub per dominant surface
    let maxSlip = 0;
    let dominantSurface = SURFACE_IDS.PACKED_SNOW;
    for (let i = 0; i < v.wheels.length; i++) {
      const w = v.wheels[i];
      if (w.grounded && w.slipRatio > maxSlip) {
        maxSlip = w.slipRatio;
        dominantSurface = w.surfaceId;
      }
    }
    const scrubCenter =
      dominantSurface === SURFACE_IDS.GLARE_ICE
        ? 3800
        : dominantSurface === SURFACE_IDS.WET_TARMAC
          ? 1850
          : 780;
    this.scrubFilter!.frequency.setTargetAtTime(scrubCenter, t, 0.06);
    const scrubVol = v.airborne ? 0 : Math.min(0.18, maxSlip * 0.14 * Math.min(1, v.speedKmh / 35));
    this.scrubGain!.gain.setTargetAtTime(scrubVol, t, 0.05);

    // Cockpit overheat alarm above 85% heat
    if (v.heat >= 0.85 && !v.isOverheated) {
      this.alarmAccum += dt;
      if (this.alarmAccum >= 0.18) {
        this.alarmAccum = 0;
        this.playBeep(1180 + v.heat * 380, 0.06, 0.08);
      }
    } else {
      this.alarmAccum = 0;
    }
  }

  private readonly voicePool = new VoicePool(8);

  playShiftPop(): void {
    if (!this.bus.ctx || !this.bus.sfxGain || !this.noiseBuffer) return;
    const ctx = this.bus.ctx;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const slot = this.voicePool.acquire(0.11, 1, () => src.stop());
    if (!slot) return;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 1100;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.28, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.bus.sfxGain);
    src.start(t);
    src.stop(t + 0.1);
  }

  playImpact(strength: number, metallic: boolean): void {
    if (!this.bus.ctx || !this.bus.sfxGain) return;
    const ctx = this.bus.ctx;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const slot = this.voicePool.acquire(0.25, 2, () => osc.stop());
    if (!slot) return;
    osc.type = metallic ? 'sawtooth' : 'sine';
    osc.frequency.setValueAtTime(metallic ? 240 : 95, t);
    osc.frequency.exponentialRampToValueAtTime(metallic ? 90 : 32, t + 0.18);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.24 * Math.min(1, strength), t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
    osc.connect(gain);
    gain.connect(this.bus.sfxGain);
    osc.start(t);
    osc.stop(t + 0.24);
  }

  private playBeep(freq: number, dur: number, vol: number): void {
    if (!this.bus.ctx || !this.bus.sfxGain) return;
    const ctx = this.bus.ctx;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(freq, t);
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(g);
    g.connect(this.bus.sfxGain);
    osc.start(t);
    osc.stop(t + dur + 0.01);
  }

  dispose(): void {
    this.voicePool.stopAll();
    this.oscA?.stop();
    this.oscB?.stop();
    this.subOsc?.stop();
    this.turboOsc?.stop();
    this.initialized = false;
  }
}
