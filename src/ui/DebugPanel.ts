import {
  getEffectToggleSnapshot,
  PHASE_2_EFFECT_TOGGLES,
  setEffectToggle,
  ShaderUniformBus,
} from '@rendering/ShaderUniformBus';
import type { TelemetryCollector } from '@perf/TelemetryCollector';
import type { ReplayRecorder } from '@core/ReplayRecorder';

export interface DebugPanelCallbacks {
  onTogglePhysicsWireframe: (enabled: boolean) => void;
  onTogglePhotoModeStub: (active: boolean) => void;
  onSwitchMode?: (mode: 'proving' | 'stage') => void;
  onToggleSteeringAssist?: (enabled: boolean) => void;
  onAudioVolume?: (channel: 'master' | 'sfx' | 'music', value: number) => void;
  onAudioMute?: (muted: boolean) => void;
  onJumpSector?: (progressS: number) => void;
  onRunBenchmark?: (reportContainer: HTMLElement) => void;
  onToggleHiZ?: (enabled: boolean) => string;
  onToggleOctaImpostors?: (enabled: boolean) => string;
  onToggleCrossedCards?: (enabled: boolean) => string;
  onToggleClassicBillboards?: (enabled: boolean) => string;
  onToggleBVHDebug?: (enabled: boolean) => void;
  onToggleAutoDRS?: (enabled: boolean) => string;
  onToggleSunFlare?: (enabled: boolean) => string;
  onToggleLowSpecShadows?: (enabled: boolean) => string;
  getJobSystemStatus?: () => string;
  currentMode?: 'proving' | 'stage';
  allowPhotoMode?: boolean;
}

/**
 * Collapsible top-right Debug Panel built on native <details> (collapsed by default),
 * toggled by clicking header or pressing F1. Uses native <input type="checkbox" switch>
 * with styled fallback class on browsers without native switch support.
 */
export class DebugPanel {
  private readonly details: HTMLDetailsElement;
  private readonly statusNote: HTMLDivElement;
  private readonly wireframeBtn: HTMLButtonElement;
  private readonly photoModeBtn: HTMLButtonElement;
  private readonly replayBtn: HTMLButtonElement;
  private wireframeEnabled = false;
  private photoModeActive = false;
  private steerAssistEnabled = true;
  private audioMuted = false;

  private readonly onKeyDownBound = (e: KeyboardEvent): void => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'F1') {
      e.preventDefault();
      this.details.open = !this.details.open;
    } else if (e.code === 'KeyP') {
      if (this.callbacks.allowPhotoMode === false) return;
      e.preventDefault();
      this.togglePhotoMode();
    }
  };

  constructor(
    container: HTMLElement,
    private readonly collector: TelemetryCollector,
    private readonly replayRecorder: ReplayRecorder,
    private readonly callbacks: DebugPanelCallbacks,
  ) {
    const supportsNativeSwitch = 'switch' in HTMLInputElement.prototype;

    this.details = document.createElement('details');
    this.details.className = 'debug-panel';
    this.details.open = false; // Collapsed by default

    const summary = document.createElement('summary');
    const title = document.createElement('span');
    title.textContent = 'Debug & VFX (F1)';
    const chev = document.createElement('span');
    chev.className = 'debug-chevron';
    chev.textContent = '▼';
    summary.append(title, chev);

    const body = document.createElement('div');
    body.className = 'debug-body';

    // Section 0: Phase 1 Drive Mode & Audio Mixer
    if (this.callbacks.onSwitchMode) {
      const p1Header = document.createElement('div');
      p1Header.className = 'debug-section-title';
      p1Header.textContent = 'Phase 1 Controls';
      body.append(p1Header);

      const modeActions = document.createElement('div');
      modeActions.className = 'debug-actions';

      const targetMode = this.callbacks.currentMode === 'proving' ? 'stage' : 'proving';
      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'debug-btn';
      switchBtn.textContent =
        targetMode === 'proving'
          ? 'Switch to Proving Ground (400×400m)'
          : 'Switch to 5.0 km Alpine Stage';
      switchBtn.addEventListener('click', () => this.callbacks.onSwitchMode?.(targetMode));
      modeActions.append(switchBtn);

      if (this.callbacks.onJumpSector && this.callbacks.currentMode === 'stage') {
        const jumpRow = document.createElement('div');
        jumpRow.className = 'debug-sector-row';
        const jumps: Array<{ label: string; s: number }> = [
          { label: 'S1', s: 0.008 },
          { label: 'S3', s: 0.435 },
          { label: 'S4 Lake', s: 0.67 },
          { label: 'S5 Town', s: 0.84 },
        ];
        for (const j of jumps) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'debug-btn';
          btn.textContent = j.label;
          btn.style.textAlign = 'center';
          btn.style.padding = '5px 4px';
          btn.addEventListener('click', () => {
            this.callbacks.onJumpSector?.(j.s);
            this.flashStatus(`Warped to ${j.label} (s=${j.s})`);
          });
          jumpRow.append(btn);
        }
        modeActions.append(jumpRow);
      }

      if (this.callbacks.onToggleSteeringAssist) {
        const assistBtn = document.createElement('button');
        assistBtn.type = 'button';
        assistBtn.className = 'debug-btn is-active';
        assistBtn.textContent = 'Drift Steering Assist: ON';
        assistBtn.addEventListener('click', () => {
          this.steerAssistEnabled = !this.steerAssistEnabled;
          assistBtn.textContent = `Drift Steering Assist: ${this.steerAssistEnabled ? 'ON' : 'OFF'}`;
          assistBtn.classList.toggle('is-active', this.steerAssistEnabled);
          this.callbacks.onToggleSteeringAssist?.(this.steerAssistEnabled);
        });
        modeActions.append(assistBtn);
      }

      if (this.callbacks.onAudioMute) {
        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'debug-btn';
        muteBtn.textContent = 'Audio Mute: OFF';
        muteBtn.addEventListener('click', () => {
          this.audioMuted = !this.audioMuted;
          muteBtn.textContent = `Audio Mute: ${this.audioMuted ? 'ON' : 'OFF'}`;
          muteBtn.classList.toggle('is-active', this.audioMuted);
          this.callbacks.onAudioMute?.(this.audioMuted);
        });
        modeActions.append(muteBtn);
      }

      body.append(modeActions);

      if (this.callbacks.onAudioVolume) {
        const channels: Array<{ key: 'master' | 'sfx' | 'music'; label: string; init: number }> = [
          { key: 'master', label: 'Master', init: 72 },
          { key: 'sfx', label: 'SFX', init: 82 },
          { key: 'music', label: 'Music', init: 45 },
        ];
        for (const ch of channels) {
          const row = document.createElement('label');
          row.className = 'debug-slider-row';
          const lbl = document.createElement('span');
          lbl.textContent = ch.label;
          const slider = document.createElement('input');
          slider.type = 'range';
          slider.min = '0';
          slider.max = '100';
          slider.value = String(ch.init);
          const pct = document.createElement('span');
          pct.textContent = `${ch.init}%`;
          slider.addEventListener('input', () => {
            const val = Number(slider.value);
            pct.textContent = `${val}%`;
            this.callbacks.onAudioVolume?.(ch.key, val / 100);
          });
          row.append(lbl, slider, pct);
          body.append(row);
        }
      }
    }

    // Section 1: 14 Phase 2 effect toggles bound directly to ShaderUniformBus
    const fxHeader = document.createElement('div');
    fxHeader.className = 'debug-section-title';
    fxHeader.textContent = 'Phase 2 VFX Uniform Toggles (14)';
    body.append(fxHeader);

    const toggleList = document.createElement('div');
    toggleList.className = 'debug-toggle-list';

    for (const desc of PHASE_2_EFFECT_TOGGLES) {
      const row = document.createElement('label');
      row.className = 'debug-toggle-row';
      row.htmlFor = `fx-${desc.key}`;

      const labelWrap = document.createElement('span');
      labelWrap.className = 'debug-toggle-label';
      const nameEl = document.createElement('span');
      nameEl.textContent = desc.label;
      const tagEl = document.createElement('span');
      tagEl.className = 'debug-toggle-tag';
      tagEl.textContent = `${desc.phaseNote} · ${desc.key}`;
      labelWrap.append(nameEl, tagEl);

      const input = document.createElement('input');
      input.id = `fx-${desc.key}`;
      input.type = 'checkbox';
      input.setAttribute('switch', '');
      if (!supportsNativeSwitch) {
        input.classList.add('switch-fallback');
        input.setAttribute('role', 'switch');
      }
      input.checked = ShaderUniformBus[desc.key].value >= 0.5;
      input.addEventListener('change', () => {
        setEffectToggle(desc.key, input.checked);
        this.flashStatus(`${desc.key} = ${input.checked ? '1.0' : '0.0'}`);
      });

      row.append(labelWrap, input);
      toggleList.append(row);
    }
    body.append(toggleList);

    // Section 2: Development actions
    const actHeader = document.createElement('div');
    actHeader.className = 'debug-section-title';
    actHeader.textContent = 'Dev Actions';
    body.append(actHeader);

    const actions = document.createElement('div');
    actions.className = 'debug-actions';

    this.photoModeBtn = document.createElement('button');
    this.photoModeBtn.type = 'button';
    this.photoModeBtn.className = 'debug-btn';
    this.photoModeBtn.textContent = 'Pause / Photo Mode (P)';
    this.photoModeBtn.addEventListener('click', () => this.togglePhotoMode());

    this.wireframeBtn = document.createElement('button');
    this.wireframeBtn.type = 'button';
    this.wireframeBtn.className = 'debug-btn';
    this.wireframeBtn.textContent = 'Physics Wireframe Debug: OFF';
    this.wireframeBtn.addEventListener('click', () => {
      this.wireframeEnabled = !this.wireframeEnabled;
      this.wireframeBtn.textContent = `Physics Wireframe Debug: ${this.wireframeEnabled ? 'ON' : 'OFF'}`;
      this.wireframeBtn.classList.toggle('is-active', this.wireframeEnabled);
      this.callbacks.onTogglePhysicsWireframe(this.wireframeEnabled);
    });

    this.replayBtn = document.createElement('button');
    this.replayBtn.type = 'button';
    this.replayBtn.className = 'debug-btn';
    this.replayBtn.textContent = 'Replay Benchmark (Stub): Idle';
    this.replayBtn.addEventListener('click', () => {
      if (this.replayRecorder.mode === 'idle') {
        this.replayRecorder.startRecording();
        this.replayBtn.textContent = 'Replay Benchmark: Recording… (click to stop)';
        this.replayBtn.classList.add('is-active');
        this.flashStatus('Replay recorder active (Phase 3 benchmark stub).');
      } else {
        const count = this.replayRecorder.getFrameCount();
        this.replayRecorder.stop();
        this.replayBtn.textContent = `Replay Benchmark (Stub): Idle (${count}f)`;
        this.replayBtn.classList.remove('is-active');
        this.flashStatus(`Replay stopped (${count} captured frames).`);
      }
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'debug-btn';
    copyBtn.textContent = 'Copy Telemetry Snapshot (JSON)';
    copyBtn.addEventListener('click', () => {
      const json = this.collector.exportJson({
        effectToggles: getEffectToggleSnapshot(),
        wireframeDebug: this.wireframeEnabled,
        photoModeStub: this.photoModeActive,
      });
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
          .writeText(json)
          .then(() => this.flashStatus('Copied JSON snapshot to clipboard.'))
          .catch(() => this.flashStatus('Snapshot ready (clipboard blocked).'));
      } else {
        console.log('[TelemetrySnapshot]', json);
        this.flashStatus('Logged JSON snapshot to console.');
      }
    });

    const benchBtn = document.createElement('button');
    benchBtn.type = 'button';
    benchBtn.className = 'debug-btn';
    benchBtn.textContent = 'Run 5-Sector Benchmark (Phase 3)';
    const benchOut = document.createElement('div');
    benchBtn.addEventListener('click', () => {
      if (this.callbacks.onRunBenchmark) {
        this.callbacks.onRunBenchmark(benchOut);
        this.flashStatus('Running locked 5-sector Phase 3 benchmark…');
      }
    });

    actions.append(this.photoModeBtn, this.wireframeBtn, this.replayBtn, benchBtn, copyBtn);

    if (
      this.callbacks.onToggleHiZ ||
      this.callbacks.onToggleOctaImpostors ||
      this.callbacks.onToggleBVHDebug ||
      this.callbacks.onToggleAutoDRS ||
      this.callbacks.onToggleSunFlare ||
      this.callbacks.onToggleLowSpecShadows
    ) {
      const p4Header = document.createElement('div');
      p4Header.className = 'debug-section-title';
      p4Header.textContent = 'Phase 4 Engine Systems';
      body.append(p4Header);

      const p4Actions = document.createElement('div');
      p4Actions.className = 'debug-actions';

      if (this.callbacks.onToggleHiZ) {
        let hizOn = true;
        const hizBtn = document.createElement('button');
        hizBtn.type = 'button';
        hizBtn.className = 'debug-btn is-active';
        hizBtn.textContent = 'Hi-Z + Frustum Occlusion: ON';
        hizBtn.addEventListener('click', () => {
          hizOn = !hizOn;
          const info = this.callbacks.onToggleHiZ?.(hizOn) ?? '';
          hizBtn.textContent = `Hi-Z + Frustum Occlusion: ${hizOn ? 'ON' : 'OFF'}`;
          hizBtn.classList.toggle('is-active', hizOn);
          this.flashStatus(info || `Hi-Z occlusion ${hizOn ? 'enabled' : 'disabled'}.`);
        });
        p4Actions.append(hizBtn);
      }

      if (this.callbacks.onToggleOctaImpostors) {
        let impOn = true;
        const impBtn = document.createElement('button');
        impBtn.type = 'button';
        impBtn.className = 'debug-btn is-active';
        impBtn.textContent = 'Tier 1 · Octahedral Impostors (8×8): ON';
        impBtn.addEventListener('click', () => {
          impOn = !impOn;
          const info = this.callbacks.onToggleOctaImpostors?.(impOn) ?? '';
          impBtn.textContent = `Tier 1 · Octahedral Impostors (8×8): ${impOn ? 'ON' : 'OFF'}`;
          impBtn.classList.toggle('is-active', impOn);
          this.flashStatus(info || `Octahedral impostors ${impOn ? 'enabled' : 'disabled'}.`);
        });
        p4Actions.append(impBtn);
      }

      if (this.callbacks.onToggleCrossedCards) {
        let crossOn = true;
        const crossBtn = document.createElement('button');
        crossBtn.type = 'button';
        crossBtn.className = 'debug-btn is-active';
        crossBtn.textContent = 'Tier 2 · Crossed-Card Shrubs: ON';
        crossBtn.addEventListener('click', () => {
          crossOn = !crossOn;
          const info = this.callbacks.onToggleCrossedCards?.(crossOn) ?? '';
          crossBtn.textContent = `Tier 2 · Crossed-Card Shrubs: ${crossOn ? 'ON' : 'OFF'}`;
          crossBtn.classList.toggle('is-active', crossOn);
          this.flashStatus(info || `Crossed-card shrubs ${crossOn ? 'enabled' : 'disabled'}.`);
        });
        p4Actions.append(crossBtn);
      }

      if (this.callbacks.onToggleClassicBillboards) {
        let classicOn = true;
        const classicBtn = document.createElement('button');
        classicBtn.type = 'button';
        classicBtn.className = 'debug-btn is-active';
        classicBtn.textContent = 'Tier 3 · Classic Billboards & Halos: ON';
        classicBtn.addEventListener('click', () => {
          classicOn = !classicOn;
          const info = this.callbacks.onToggleClassicBillboards?.(classicOn) ?? '';
          classicBtn.textContent = `Tier 3 · Classic Billboards & Halos: ${classicOn ? 'ON' : 'OFF'}`;
          classicBtn.classList.toggle('is-active', classicOn);
          this.flashStatus(info || `Classic billboards ${classicOn ? 'enabled' : 'disabled'}.`);
        });
        p4Actions.append(classicBtn);
      }

      if (this.callbacks.onToggleBVHDebug) {
        let bvhOn = false;
        const bvhBtn = document.createElement('button');
        bvhBtn.type = 'button';
        bvhBtn.className = 'debug-btn';
        bvhBtn.textContent = 'Spatial BVH Wireframe: OFF';
        bvhBtn.addEventListener('click', () => {
          bvhOn = !bvhOn;
          bvhBtn.textContent = `Spatial BVH Wireframe: ${bvhOn ? 'ON' : 'OFF'}`;
          bvhBtn.classList.toggle('is-active', bvhOn);
          this.callbacks.onToggleBVHDebug?.(bvhOn);
          this.flashStatus(`Spatial BVH wireframe ${bvhOn ? 'visible' : 'hidden'}.`);
        });
        p4Actions.append(bvhBtn);
      }

      if (this.callbacks.onToggleAutoDRS) {
        let drsOn = false;
        const drsBtn = document.createElement('button');
        drsBtn.type = 'button';
        drsBtn.className = 'debug-btn';
        drsBtn.textContent = 'Auto Dynamic Res: OFF';
        drsBtn.addEventListener('click', () => {
          drsOn = !drsOn;
          const info = this.callbacks.onToggleAutoDRS?.(drsOn) ?? '';
          drsBtn.textContent = `Auto Dynamic Res: ${drsOn ? 'ON' : 'OFF'}`;
          drsBtn.classList.toggle('is-active', drsOn);
          this.flashStatus(info || `Auto DRS ${drsOn ? 'enabled' : 'disabled (100%)'}.`);
        });
        p4Actions.append(drsBtn);
      }

      if (this.callbacks.onToggleSunFlare) {
        let flareOn = true;
        const flareBtn = document.createElement('button');
        flareBtn.type = 'button';
        flareBtn.className = 'debug-btn is-active';
        flareBtn.textContent = 'Anamorphic Sun Flare: ON';
        flareBtn.addEventListener('click', () => {
          flareOn = !flareOn;
          const info = this.callbacks.onToggleSunFlare?.(flareOn) ?? '';
          flareBtn.textContent = `Anamorphic Sun Flare: ${flareOn ? 'ON' : 'OFF'}`;
          flareBtn.classList.toggle('is-active', flareOn);
          this.flashStatus(info || `Anamorphic sun flare ${flareOn ? 'enabled' : 'disabled'}.`);
        });
        p4Actions.append(flareBtn);
      }

      if (this.callbacks.onToggleLowSpecShadows) {
        let fastShadows = false;
        const shBtn = document.createElement('button');
        shBtn.type = 'button';
        shBtn.className = 'debug-btn';
        shBtn.textContent = 'Shadow Mode: 3-CSM Full';
        shBtn.addEventListener('click', () => {
          fastShadows = !fastShadows;
          const info = this.callbacks.onToggleLowSpecShadows?.(fastShadows) ?? '';
          shBtn.textContent = `Shadow Mode: ${fastShadows ? '1-CSM Fast' : '3-CSM Full'}`;
          shBtn.classList.toggle('is-active', fastShadows);
          this.flashStatus(info || `Shadows switched to ${fastShadows ? '1-CSM Fast' : '3-CSM Full'}.`);
        });
        p4Actions.append(shBtn);
      }

      if (this.callbacks.getJobSystemStatus) {
        const jsBtn = document.createElement('button');
        jsBtn.type = 'button';
        jsBtn.className = 'debug-btn';
        jsBtn.textContent = 'Inspect Worker Job System';
        jsBtn.addEventListener('click', () => {
          const msg = this.callbacks.getJobSystemStatus?.() ?? '';
          this.flashStatus(msg);
        });
        p4Actions.append(jsBtn);
      }

      body.append(p4Actions);
    }

    body.append(actions, benchOut);

    this.statusNote = document.createElement('div');
    this.statusNote.className = 'debug-status-note';
    this.statusNote.setAttribute('aria-live', 'polite');
    body.append(this.statusNote);

    this.details.append(summary, body);
    container.append(this.details);
    window.addEventListener('keydown', this.onKeyDownBound);
  }

  private togglePhotoMode(): void {
    const next = !this.photoModeActive;
    this.setPhotoModeActive(next);
    this.callbacks.onTogglePhotoModeStub(next);
  }

  setPhotoModeActive(active: boolean): void {
    this.photoModeActive = active;
    this.photoModeBtn.textContent = active
      ? 'Resume from Photo Mode (P)'
      : 'Pause / Photo Mode (P)';
    this.photoModeBtn.classList.toggle('is-active', active);
    this.flashStatus(active ? 'Path-Traced Photo Mode active (simulation paused).' : 'Simulation resumed.');
  }

  private flashStatus(message: string): void {
    this.statusNote.textContent = message;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    this.details.remove();
  }
}
