import type { AudioBus } from '@audio/AudioBus';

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
 * Frosted-glass Escape Pause Menu matching the Arctic Rally twilight motorsport UI.
 * Pauses physics, shader time, and cleanly ducks Web Audio while open.
 */
export class PauseMenu {
  private readonly root: HTMLDivElement;
  private readonly resumeBtn: HTMLButtonElement;
  private readonly sectorEl: HTMLSpanElement;
  private readonly lapEl: HTMLSpanElement;
  private readonly timeEl: HTMLSpanElement;
  private readonly bestEl: HTMLSpanElement;
  private readonly speedEl: HTMLSpanElement;
  private readonly sliders: Array<{ channel: 'master' | 'sfx' | 'music'; input: HTMLInputElement; pct: HTMLSpanElement }> = [];
  private readonly muteBtn: HTMLButtonElement;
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

    const photoBtn = makeAction('Photo Mode (Path-Traced)', 'P', () => {
      this.setOpen(false);
      this.callbacks.onOpenPhotoMode();
    });

    const nextMode: 'proving' | 'stage' = callbacks.currentMode === 'proving' ? 'stage' : 'proving';
    const switchBtn = makeAction(
      nextMode === 'proving' ? 'Switch to Proving Ground' : 'Switch to Alpine Circuit',
      '',
      () => this.callbacks.onSwitchMode(nextMode),
    );

    actions.append(this.resumeBtn, restartBtn, respawnBtn, photoBtn, switchBtn);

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

    // Compact Controls footer
    const controls = document.createElement('div');
    controls.className = 'pause-controls';
    controls.innerHTML =
      '<span><kbd>WASD</kbd> Drive</span>' +
      '<span><kbd>Space</kbd> Drift</span>' +
      '<span><kbd>Shift</kbd> Boost</span>' +
      '<span><kbd>C</kbd> Cam</span>' +
      '<span><kbd>M</kbd> Map</span>' +
      '<span><kbd>F1</kbd> Debug</span>';

    card.append(header, statsGrid, actions, audioBox, controls);
    this.root.append(backdrop, card);
    container.append(this.root);
    this.syncAudioUI();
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
      this.resumeBtn.focus({ preventScroll: true });
    }
    this.callbacks.onPauseChange(open);
  }

  dispose(): void {
    this.root.remove();
  }
}
