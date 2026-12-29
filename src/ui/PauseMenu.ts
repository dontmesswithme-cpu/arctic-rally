import type { AudioBus } from '@audio/AudioBus';
import type { QualityPresetId } from '@perf/QualityPreset';
import type { TouchSteerMode } from '@ui/TouchControls';

export interface PauseStats {
  sectorLabel: string;
  lap: number;
  lapTimeSec: number;
  bestLapSec: number | null;
  speedKmh: number;
}

export interface PauseMenuCallbacks {
  currentMode: 'proving' | 'stage';
  audioBus: AudioBus;
  getStats: () => PauseStats;
  onPauseChange: (paused: boolean) => void;
  onRestart: () => void;
  onRespawn: () => void;
  onOpenPhotoMode: () => void;
  onSwitchMode: (mode: 'proving' | 'stage') => void;
  allowPhotoMode?: boolean;
  getQualityPreset?: () => QualityPresetId;
  onSelectQualityPreset?: (id: QualityPresetId) => void;
  getTouchSettings?: () => { enabled: boolean; mode: TouchSteerMode; autoAccel: boolean };
  onSetTouchEnabled?: (enabled: boolean) => void;
  onSetTouchMode?: (mode: TouchSteerMode) => void;
  onSetAutoAccel?: (autoAccel: boolean) => void;
  onRecalibrateTilt?: () => void;
  onToggleMobileTelemetry?: () => boolean;
  onToggleMobileDebug?: () => boolean;
}

function formatLapTime(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '--:--.--';
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.floor((rem - whole) * 100);
  return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

/**
 * Frosted-glass Escape / Mobile Pause Menu matching the Arctic Rally twilight motorsport UI.
 * Pauses physics, shader time, and cleanly ducks Web Audio while open.
 */
export class PauseMenu {
  private readonly root: HTMLDivElement;
  private readonly resumeBtn: HTMLButtonElement;
  private readonly photoBtn: HTMLButtonElement;
  private readonly sectorEl: HTMLSpanElement;
  private readonly lapEl: HTMLSpanElement;
  private readonly timeEl: HTMLSpanElement;
  private readonly bestEl: HTMLSpanElement;
  private readonly speedEl: HTMLSpanElement;
  private readonly sliders: Array<{ channel: 'master' | 'sfx' | 'music'; input: HTMLInputElement; pct: HTMLSpanElement }> = [];
  private readonly muteBtn: HTMLButtonElement;
  private readonly qualityButtons: Array<{ id: QualityPresetId; btn: HTMLButtonElement }> = [];
  private readonly qualityNote: HTMLDivElement | null = null;
  private readonly steerButtons: Array<{ mode: TouchSteerMode; btn: HTMLButtonElement }> = [];
  private readonly touchEnableBtn: HTMLButtonElement | null = null;
  private readonly autoAccelBtn: HTMLButtonElement | null = null;
  private readonly recalibTiltBtn: HTMLButtonElement | null = null;
  private open = false;

  constructor(
    container: HTMLElement,
    private readonly callbacks: PauseMenuCallbacks,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'pause-overlay';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', 'Game Paused');
    this.root.hidden = true;

    const backdrop = document.createElement('div');
    backdrop.className = 'pause-backdrop';
    backdrop.addEventListener('click', () => this.setOpen(false));

    const card = document.createElement('div');
    card.className = 'pause-card';

    // Header
    const header = document.createElement('div');
    header.className = 'pause-header';
    const kicker = document.createElement('div');
    kicker.className = 'pause-kicker';
    kicker.textContent = callbacks.currentMode === 'stage' ? 'ALPINE CIRCUIT · 4.68 KM' : 'PROVING GROUND · 400×400 M';
    const title = document.createElement('h2');
    title.className = 'pause-title';
    title.innerHTML = 'PAU<span>SED</span>';
    header.append(kicker, title);

    // Compact live session stats
    const statsGrid = document.createElement('div');
    statsGrid.className = 'pause-stats';
    const makeStat = (label: string): HTMLSpanElement => {
      const box = document.createElement('div');
      box.className = 'pause-stat';
      const lbl = document.createElement('span');
      lbl.className = 'pause-stat-label';
      lbl.textContent = label;
      const val = document.createElement('span');
      val.className = 'pause-stat-value';
      val.textContent = '—';
      box.append(lbl, val);
      statsGrid.append(box);
      return val;
    };
    this.sectorEl = makeStat('SECTOR');
    this.lapEl = makeStat('LAP');
    this.timeEl = makeStat('LAP TIME');
    this.bestEl = makeStat('BEST LAP');
    this.speedEl = makeStat('SPEED');

    // Primary actions
    const actions = document.createElement('div');
    actions.className = 'pause-actions';

    this.resumeBtn = document.createElement('button');
    this.resumeBtn.type = 'button';
    this.resumeBtn.className = 'pause-btn pause-btn-primary';
    this.resumeBtn.innerHTML = '<span>Resume</span><kbd>ESC</kbd>';
    this.resumeBtn.addEventListener('click', () => this.setOpen(false));

    const makeAction = (label: string, keyHint: string, onClick: () => void): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pause-btn';
      btn.innerHTML = `<span>${label}</span>${keyHint ? `<kbd>${keyHint}</kbd>` : ''}`;
      btn.addEventListener('click', onClick);
      return btn;
    };

    const restartBtn = makeAction(
      callbacks.currentMode === 'stage' ? 'Restart Lap' : 'Restart Run',
      '',
      () => {
        this.setOpen(false);
        this.callbacks.onRestart();
      },
    );

    const respawnBtn = makeAction('Respawn on Track', 'R', () => {
      this.setOpen(false);
      this.callbacks.onRespawn();
    });

    this.photoBtn = makeAction('Photo Mode (Path-Traced)', 'P', () => {
      this.setOpen(false);
      this.callbacks.onOpenPhotoMode();
    });
    this.photoBtn.hidden = callbacks.allowPhotoMode === false;

    const nextMode: 'proving' | 'stage' = callbacks.currentMode === 'proving' ? 'stage' : 'proving';
    const switchBtn = makeAction(
      nextMode === 'proving' ? 'Switch to Proving Ground' : 'Switch to Alpine Circuit',
      '',
      () => this.callbacks.onSwitchMode(nextMode),
    );

    actions.append(this.resumeBtn, restartBtn, respawnBtn, this.photoBtn, switchBtn);

    // Optional Graphics Preset switcher
    let qualityGroup: HTMLDivElement | null = null;
    if (callbacks.getQualityPreset && callbacks.onSelectQualityPreset) {
      qualityGroup = document.createElement('div');
      qualityGroup.className = 'pause-mobile-group';
      const qHead = document.createElement('div');
      qHead.className = 'pause-section-head';
      qHead.innerHTML = '<span>GRAPHICS PRESET</span>';
      const seg = document.createElement('div');
      seg.className = 'pause-seg-row';
      const presets: Array<{ id: QualityPresetId; label: string }> = [
        { id: 'mobile', label: 'MOBILE' },
        { id: 'balanced', label: 'BALANCED' },
        { id: 'ultra', label: 'ULTRA' },
      ];
      for (const p of presets) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pause-seg-btn';
        btn.textContent = p.label;
        btn.addEventListener('click', () => {
          this.callbacks.onSelectQualityPreset?.(p.id);
          this.syncSettingsUI();
          if (this.qualityNote) {
            this.qualityNote.textContent = `Applied ${p.label}. Reload to rebuild terrain/MSAA/bloom.`;
          }
        });
        seg.append(btn);
        this.qualityButtons.push({ id: p.id, btn });
      }
      this.qualityNote = document.createElement('div');
      this.qualityNote.className = 'pause-note';
      this.qualityNote.textContent = 'Culling, fog, LOD, shadows & DRS update live.';
      qualityGroup.append(qHead, seg, this.qualityNote);
    }

    // Optional Touch Controls switcher
    let touchGroup: HTMLDivElement | null = null;
    if (callbacks.getTouchSettings && callbacks.onSetTouchMode) {
      touchGroup = document.createElement('div');
      touchGroup.className = 'pause-mobile-group';
      const tHead = document.createElement('div');
      tHead.className = 'pause-section-head';
      tHead.innerHTML = '<span>TOUCH CONTROLS (ASPHALT 8)</span>';

      const seg = document.createElement('div');
      seg.className = 'pause-seg-row';
      const modes: Array<{ mode: TouchSteerMode; label: string }> = [
        { mode: 'tap', label: 'TAP L/R' },
        { mode: 'buttons', label: 'ARROWS' },
        { mode: 'tilt', label: 'TILT' },
      ];
      for (const m of modes) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pause-seg-btn';
        btn.textContent = m.label;
        btn.addEventListener('click', () => {
          this.callbacks.onSetTouchMode?.(m.mode);
          this.syncSettingsUI();
        });
        seg.append(btn);
        this.steerButtons.push({ mode: m.mode, btn });
      }

      const chips = document.createElement('div');
      chips.className = 'pause-chip-row';

      if (callbacks.onSetTouchEnabled) {
        this.touchEnableBtn = document.createElement('button');
        this.touchEnableBtn.type = 'button';
        this.touchEnableBtn.className = 'pause-chip-btn';
        this.touchEnableBtn.addEventListener('click', () => {
          const cur = this.callbacks.getTouchSettings?.().enabled ?? false;
          this.callbacks.onSetTouchEnabled?.(!cur);
          this.syncSettingsUI();
        });
        chips.append(this.touchEnableBtn);
      }

      if (callbacks.onSetAutoAccel) {
        this.autoAccelBtn = document.createElement('button');
        this.autoAccelBtn.type = 'button';
        this.autoAccelBtn.className = 'pause-chip-btn';
        this.autoAccelBtn.addEventListener('click', () => {
          const cur = this.callbacks.getTouchSettings?.().autoAccel ?? true;
          this.callbacks.onSetAutoAccel?.(!cur);
          this.syncSettingsUI();
        });
        chips.append(this.autoAccelBtn);
      }

      if (callbacks.onRecalibrateTilt) {
        this.recalibTiltBtn = document.createElement('button');
        this.recalibTiltBtn.type = 'button';
        this.recalibTiltBtn.className = 'pause-chip-btn';
        this.recalibTiltBtn.textContent = 'ZERO TILT';
        this.recalibTiltBtn.addEventListener('click', () => {
          this.callbacks.onRecalibrateTilt?.();
        });
        chips.append(this.recalibTiltBtn);
      }

      if (callbacks.onToggleMobileTelemetry) {
        const telBtn = document.createElement('button');
        telBtn.type = 'button';
        telBtn.className = 'pause-chip-btn';
        telBtn.textContent = 'STATS';
        telBtn.addEventListener('click', () => {
          const shown = this.callbacks.onToggleMobileTelemetry?.() ?? false;
          telBtn.classList.toggle('is-active', shown);
        });
        chips.append(telBtn);
      }

      if (callbacks.onToggleMobileDebug) {
        const dbgBtn = document.createElement('button');
        dbgBtn.type = 'button';
        dbgBtn.className = 'pause-chip-btn';
        dbgBtn.textContent = 'DEBUG';
        dbgBtn.addEventListener('click', () => {
          const shown = this.callbacks.onToggleMobileDebug?.() ?? false;
          dbgBtn.classList.toggle('is-active', shown);
        });
        chips.append(dbgBtn);
      }

      touchGroup.append(tHead, seg, chips);
    }

    // Quick Audio mixer synced directly with AudioBus
    const audioBox = document.createElement('div');
    audioBox.className = 'pause-audio';
    const audioHeader = document.createElement('div');
    audioHeader.className = 'pause-section-head';
    const audioTitle = document.createElement('span');
    audioTitle.textContent = 'AUDIO';
    this.muteBtn = document.createElement('button');
    this.muteBtn.type = 'button';
    this.muteBtn.className = 'pause-mute-btn';
    this.muteBtn.addEventListener('click', () => {
      const next = !this.callbacks.audioBus.volumes.muted;
      this.callbacks.audioBus.setMuted(next);
      this.syncAudioUI();
    });
    audioHeader.append(audioTitle, this.muteBtn);
    audioBox.append(audioHeader);

    const channels: Array<{ channel: 'master' | 'sfx' | 'music'; label: string }> = [
      { channel: 'master', label: 'Master' },
      { channel: 'sfx', label: 'SFX' },
      { channel: 'music', label: 'Music' },
    ];
    for (const ch of channels) {
      const row = document.createElement('label');
      row.className = 'pause-slider-row';
      const lbl = document.createElement('span');
      lbl.textContent = ch.label;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      const pct = document.createElement('span');
      pct.className = 'pause-slider-pct';
      input.addEventListener('input', () => {
        const val = Number(input.value);
        pct.textContent = `${val}%`;
        this.callbacks.audioBus.setVolume(ch.channel, val / 100);
      });
      row.append(lbl, input, pct);
      audioBox.append(row);
      this.sliders.push({ channel: ch.channel, input, pct });
    }

    // Compact Controls footer (desktop vs touch)
    const controlsDesktop = document.createElement('div');
    controlsDesktop.className = 'pause-controls pause-controls-desktop';
    controlsDesktop.innerHTML =
      '<span><kbd>WASD</kbd> Drive</span>' +
      '<span><kbd>Space</kbd> Drift</span>' +
      '<span><kbd>Shift</kbd> Boost</span>' +
      '<span><kbd>C</kbd> Cam</span>' +
      '<span><kbd>M</kbd> Map</span>' +
      '<span><kbd>F1</kbd> Debug</span>';

    const controlsTouch = document.createElement('div');
    controlsTouch.className = 'pause-controls pause-controls-touch';
    controlsTouch.textContent = 'Tap L/R or Tilt to steer · Hold DRIFT to slide/brake · NITRO for boost';

    card.append(header, statsGrid, actions);
    if (qualityGroup) card.append(qualityGroup);
    if (touchGroup) card.append(touchGroup);
    card.append(audioBox, controlsDesktop, controlsTouch);
    this.root.append(backdrop, card);
    container.append(this.root);
    this.syncAudioUI();
    this.syncSettingsUI();
  }

  private syncAudioUI(): void {
    const vols = this.callbacks.audioBus.volumes;
    for (const s of this.sliders) {
      const pctVal = Math.round(vols[s.channel] * 100);
      s.input.value = String(pctVal);
      s.pct.textContent = `${pctVal}%`;
    }
    this.muteBtn.textContent = vols.muted ? 'MUTED' : 'MUTE';
    this.muteBtn.classList.toggle('is-muted', vols.muted);
  }

  private syncSettingsUI(): void {
    const q = this.callbacks.getQualityPreset?.();
    if (q) {
      for (const item of this.qualityButtons) {
        item.btn.classList.toggle('is-active', item.id === q);
      }
      this.photoBtn.hidden = q === 'mobile';
    }
    const ts = this.callbacks.getTouchSettings?.();
    if (ts) {
      for (const item of this.steerButtons) {
        item.btn.classList.toggle('is-active', item.mode === ts.mode);
      }
      if (this.touchEnableBtn) {
        this.touchEnableBtn.textContent = ts.enabled ? 'TOUCH ON' : 'TOUCH OFF';
        this.touchEnableBtn.classList.toggle('is-active', ts.enabled);
      }
      if (this.autoAccelBtn) {
        this.autoAccelBtn.textContent = ts.autoAccel ? 'AUTO-GAS ON' : 'MANUAL GAS';
        this.autoAccelBtn.classList.toggle('is-active', ts.autoAccel);
      }
      if (this.recalibTiltBtn) {
        this.recalibTiltBtn.hidden = ts.mode !== 'tilt';
      }
    }
  }

  private syncStats(): void {
    const st = this.callbacks.getStats();
    this.sectorEl.textContent = st.sectorLabel;
    this.lapEl.textContent = this.callbacks.currentMode === 'stage' ? String(st.lap) : 'FREE';
    this.timeEl.textContent = formatLapTime(st.lapTimeSec);
    this.bestEl.textContent = formatLapTime(st.bestLapSec);
    this.speedEl.textContent = `${Math.round(Math.abs(st.speedKmh))} km/h`;
  }

  isOpen(): boolean {
    return this.open;
  }

  toggle(): void {
    this.setOpen(!this.open);
  }

  setOpen(open: boolean): void {
    if (this.open === open) return;
    this.open = open;
    this.root.hidden = !open;
    if (open) {
      this.syncStats();
      this.syncAudioUI();
      this.syncSettingsUI();
      this.resumeBtn.focus({ preventScroll: true });
    }
    this.callbacks.onPauseChange(open);
  }

  dispose(): void {
    this.root.remove();
  }
}
