import type { InputManager } from '@core/InputManager';
import type { VehicleTelemetry } from '@vehicle/VehicleInterface';

export type TouchSteerMode = 'tap' | 'buttons' | 'tilt';

export interface TouchControlsSettings {
  enabled: boolean;
  mode: TouchSteerMode;
  autoAccel: boolean;
}

export interface TouchControlsCallbacks {
  input: InputManager;
  isPaused: () => boolean;
  onPause: () => void;
  onCamera: () => void;
  onRespawn: () => void;
  onToggleMute: () => boolean;
  onToggleFullscreen: () => void;
  onFirstGesture?: () => void;
}

const STORAGE_KEY = 'arctic_rally_touch_v1';
const RING_RADIUS = 44;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function vibrateTap(ms = 10): void {
  try {
    if (typeof navigator.vibrate === 'function') navigator.vibrate(ms);
  } catch {
    // Ignore unsupported / blocked vibration
  }
}

function loadSettings(defaultEnabled: boolean): TouchControlsSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<TouchControlsSettings>;
      const mode: TouchSteerMode =
        parsed.mode === 'buttons' || parsed.mode === 'tilt' || parsed.mode === 'tap'
          ? parsed.mode
          : 'tap';
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaultEnabled,
        mode,
        autoAccel: typeof parsed.autoAccel === 'boolean' ? parsed.autoAccel : true,
      };
    }
  } catch {
    // Ignore storage errors
  }
  return { enabled: defaultEnabled, mode: 'tap', autoAccel: true };
}

function saveSettings(settings: TouchControlsSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage errors
  }
}

/**
 * Asphalt 8-style multi-touch driving controls & mobile top utility bar:
 * - Modes: Tap-to-Steer (default), On-Screen Arrows, Tilt-to-Steer (DeviceOrientation)
 * - Auto-Accelerate toggle (ON by default like Asphalt 8; manual GAS pedal when OFF)
 * - Brake / Drift button synced with RallyCar's Brake-to-Drift state machine
 * - Nitro / Boost button with live SVG radial plasma heat ring
 */
export class TouchControls {
  private readonly root: HTMLDivElement;
  private readonly steerZones: HTMLDivElement;
  private readonly zoneLeft: HTMLDivElement;
  private readonly zoneRight: HTMLDivElement;
  private readonly steerButtons: HTMLDivElement;
  private readonly arrowLeft: HTMLButtonElement;
  private readonly arrowRight: HTMLButtonElement;
  private readonly brakeBtn: HTMLButtonElement;
  private readonly nitroBtn: HTMLButtonElement;
  private readonly nitroRingFill: SVGCircleElement;
  private readonly nitroPctEl: HTMLSpanElement;
  private readonly gasBtn: HTMLButtonElement;
  private readonly tiltPill: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly fullscreenBtn: HTMLButtonElement;

  private readonly settings: TouchControlsSettings;

  // Multi-touch pointer ownership sets (separate pools per control prevent stuck .is-active)
  private readonly leftZonePointers = new Set<number>();
  private readonly rightZonePointers = new Set<number>();
  private readonly leftBtnPointers = new Set<number>();
  private readonly rightBtnPointers = new Set<number>();
  private readonly brakePointers = new Set<number>();
  private readonly nitroPointers = new Set<number>();
  private readonly gasPointers = new Set<number>();

  // Tilt state
  private tiltZeroDeg: number | null = null;
  private tiltSteer = 0;
  private tiltActive = false;
  private lastScreenAngle = -1;
  private lastHudSyncMs = 0;

  private getScreenAngle(): number {
    if (typeof screen.orientation?.angle === 'number') {
      return ((screen.orientation.angle % 360) + 360) % 360;
    }
    const legacy = (window as Window & { orientation?: number }).orientation;
    if (typeof legacy === 'number') {
      return ((legacy % 360) + 360) % 360;
    }
    return window.innerWidth >= window.innerHeight ? 90 : 0;
  }

  private readonly onBlurBound = (): void => {
    this.clearPointers();
  };

  private readonly onOrientationChangeBound = (): void => {
    const nextAngle = this.getScreenAngle();
    if (nextAngle !== this.lastScreenAngle) {
      this.lastScreenAngle = nextAngle;
      this.tiltZeroDeg = null;
      this.tiltSteer = 0;
    }
    // Clear held touch pointers across rotate so no thumb gets stuck steering/boosting
    this.clearPointers();
  };

  private readonly onOrientationBound = (e: DeviceOrientationEvent): void => {
    if (!this.settings.enabled || this.settings.mode !== 'tilt') return;
    const angle = this.getScreenAngle();
    if (angle !== this.lastScreenAngle) {
      this.lastScreenAngle = angle;
      this.tiltZeroDeg = null;
      this.tiltSteer = 0;
    }

    const isLandscape = angle === 90 || angle === 270;
    // W3C DeviceOrientation axes:
    // - angle 0   (portrait):          gamma (+right / -left)
    // - angle 180 (portrait inverted): -gamma
    // - angle 90  (landscape CCW):     beta (+right / -left)
    // - angle 270 (landscape CW):      -beta
    const raw = isLandscape ? e.beta : e.gamma;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return;

    if (this.tiltZeroDeg === null) {
      this.tiltZeroDeg = raw;
      this.tiltSteer = 0;
      return;
    }

    // Shortest signed angle difference handles ±180° wrap discontinuities cleanly
    const rawDiff = raw - this.tiltZeroDeg;
    const wrapped = ((((rawDiff + 180) % 360) + 360) % 360) - 180;
    const flip = angle === 180 || angle === 270 ? -1 : 1;
    const delta = wrapped * flip;

    const deadzone = 2.8;
    const maxDeg = 26;
    let target = 0;
    if (Math.abs(delta) > deadzone) {
      const mag = Math.min(1, (Math.abs(delta) - deadzone) / (maxDeg - deadzone));
      // Steering convention: +1 = left, -1 = right
      target = delta > 0 ? -mag : mag;
    }
    // Smooth EMA kills raw accelerometer/gyro jitter
    this.tiltSteer += (target - this.tiltSteer) * 0.28;
    if (Math.abs(this.tiltSteer) < 0.01) this.tiltSteer = 0;
    this.syncInput();
  };

  private readonly onFullscreenChangeBound = (): void => {
    const active = Boolean(document.fullscreenElement);
    this.fullscreenBtn.textContent = active ? '⤡' : '⤢';
    this.fullscreenBtn.classList.toggle('is-active', active);
  };

  constructor(
    container: HTMLElement,
    defaultEnabled: boolean,
    private readonly callbacks: TouchControlsCallbacks,
  ) {
    this.settings = loadSettings(defaultEnabled);

    this.root = document.createElement('div');
    this.root.className = 'touch-controls';
    this.root.hidden = !this.settings.enabled;

    // 1. Top utility buttons (Pause, Cam, Respawn, Mute, Fullscreen)
    const topActions = document.createElement('div');
    topActions.className = 'touch-top-actions';

    const makeUtil = (label: string, ariaLabel: string, onTap: () => void): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'touch-util-btn';
      btn.textContent = label;
      btn.setAttribute('aria-label', ariaLabel);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onFirstGesture?.();
        vibrateTap(8);
        onTap();
      });
      return btn;
    };

    const camBtn = makeUtil('CAM', 'Cycle camera', () => this.callbacks.onCamera());
    const resetBtn = makeUtil('↺', 'Respawn on track', () => this.callbacks.onRespawn());
    this.muteBtn = makeUtil('🔊', 'Toggle mute', () => {
      const muted = this.callbacks.onToggleMute();
      this.setMutedVisual(muted);
    });
    this.fullscreenBtn = makeUtil('⤢', 'Toggle fullscreen', () => this.callbacks.onToggleFullscreen());
    if (!document.fullscreenEnabled) {
      this.fullscreenBtn.hidden = true;
    }
    const pauseBtn = makeUtil('❚❚', 'Pause game', () => this.callbacks.onPause());

    topActions.append(camBtn, resetBtn, this.muteBtn, this.fullscreenBtn, pauseBtn);

    // 2. Asphalt 8 Tap-to-Steer full-height left/right zones
    this.steerZones = document.createElement('div');
    this.steerZones.className = 'touch-steer-zones';

    this.zoneLeft = document.createElement('div');
    this.zoneLeft.className = 'touch-zone touch-zone-left';
    this.zoneLeft.setAttribute('aria-label', 'Steer left');
    const glyphL = document.createElement('span');
    glyphL.className = 'touch-zone-glyph';
    glyphL.textContent = '‹';
    this.zoneLeft.append(glyphL);

    this.zoneRight = document.createElement('div');
    this.zoneRight.className = 'touch-zone touch-zone-right';
    this.zoneRight.setAttribute('aria-label', 'Steer right');
    const glyphR = document.createElement('span');
    glyphR.className = 'touch-zone-glyph';
    glyphR.textContent = '›';
    this.zoneRight.append(glyphR);

    this.steerZones.append(this.zoneLeft, this.zoneRight);

    // 3. On-Screen Arrow Buttons mode
    this.steerButtons = document.createElement('div');
    this.steerButtons.className = 'touch-steer-buttons';
    this.arrowLeft = document.createElement('button');
    this.arrowLeft.type = 'button';
    this.arrowLeft.className = 'touch-arrow-btn';
    this.arrowLeft.setAttribute('aria-label', 'Steer left');
    this.arrowLeft.textContent = '◄';
    this.arrowRight = document.createElement('button');
    this.arrowRight.type = 'button';
    this.arrowRight.className = 'touch-arrow-btn';
    this.arrowRight.setAttribute('aria-label', 'Steer right');
    this.arrowRight.textContent = '►';
    this.steerButtons.append(this.arrowLeft, this.arrowRight);

    // 4. Brake / Drift pedal
    this.brakeBtn = document.createElement('button');
    this.brakeBtn.type = 'button';
    this.brakeBtn.className = 'touch-brake-btn';
    this.brakeBtn.setAttribute('aria-label', 'Drift or brake');
    this.brakeBtn.innerHTML = '<strong>DRIFT</strong><span>BRAKE</span>';

    // 5. Nitro / Boost button with radial plasma heat ring
    this.nitroBtn = document.createElement('button');
    this.nitroBtn.type = 'button';
    this.nitroBtn.className = 'touch-nitro-btn';
    this.nitroBtn.setAttribute('aria-label', 'Nitro boost');

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'touch-nitro-ring');
    svg.setAttribute('viewBox', '0 0 100 100');
    const track = document.createElementNS(svgNS, 'circle');
    track.setAttribute('class', 'ring-track');
    track.setAttribute('cx', '50');
    track.setAttribute('cy', '50');
    track.setAttribute('r', String(RING_RADIUS));
    this.nitroRingFill = document.createElementNS(svgNS, 'circle');
    this.nitroRingFill.setAttribute('class', 'ring-fill');
    this.nitroRingFill.setAttribute('cx', '50');
    this.nitroRingFill.setAttribute('cy', '50');
    this.nitroRingFill.setAttribute('r', String(RING_RADIUS));
    this.nitroRingFill.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
    this.nitroRingFill.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE));
    svg.append(track, this.nitroRingFill);

    const nitroLbl = document.createElement('strong');
    nitroLbl.textContent = 'NITRO';
    this.nitroPctEl = document.createElement('span');
    this.nitroPctEl.className = 'touch-nitro-pct';
    this.nitroPctEl.textContent = '0%';
    this.nitroBtn.append(svg, nitroLbl, this.nitroPctEl);

    // 6. Optional Manual GAS pedal (shown when Auto-Accelerate is OFF)
    this.gasBtn = document.createElement('button');
    this.gasBtn.type = 'button';
    this.gasBtn.className = 'touch-gas-btn';
    this.gasBtn.setAttribute('aria-label', 'Accelerate');
    this.gasBtn.textContent = 'GAS';

    // 7. Tilt status / recalibrate pill
    this.tiltPill = document.createElement('button');
    this.tiltPill.type = 'button';
    this.tiltPill.className = 'touch-tilt-pill';
    this.tiltPill.textContent = 'TILT · TAP TO ZERO';
    this.tiltPill.addEventListener('click', () => {
      void this.enableTiltAndRecalibrate();
    });

    this.root.append(
      this.steerZones,
      this.steerButtons,
      this.brakeBtn,
      this.nitroBtn,
      this.gasBtn,
      this.tiltPill,
      topActions,
    );
    container.append(this.root);

    // Bind multi-touch safe pointer handlers (dedicated Sets per element)
    this.bindHoldTarget(this.zoneLeft, this.leftZonePointers, 8);
    this.bindHoldTarget(this.zoneRight, this.rightZonePointers, 8);
    this.bindHoldTarget(this.arrowLeft, this.leftBtnPointers, 8);
    this.bindHoldTarget(this.arrowRight, this.rightBtnPointers, 8);
    this.bindHoldTarget(this.brakeBtn, this.brakePointers, 12);
    this.bindHoldTarget(this.nitroBtn, this.nitroPointers, 14);
    this.bindHoldTarget(this.gasBtn, this.gasPointers, 8);

    document.addEventListener('fullscreenchange', this.onFullscreenChangeBound);
    window.addEventListener('blur', this.onBlurBound);
    window.addEventListener('orientationchange', this.onOrientationChangeBound);
    screen.orientation?.addEventListener?.('change', this.onOrientationChangeBound);
    this.lastScreenAngle = this.getScreenAngle();
    this.applyModeUI();
  }

  private bindHoldTarget(el: HTMLElement, pool: Set<number>, hapticMs: number): void {
    const start = (e: PointerEvent): void => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onFirstGesture?.();
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure on synthetic events
      }
      if (pool.size === 0) vibrateTap(hapticMs);
      pool.add(e.pointerId);
      el.classList.add('is-active');
      this.syncInput();
    };

    const end = (e: PointerEvent): void => {
      pool.delete(e.pointerId);
      if (pool.size === 0) el.classList.remove('is-active');
      this.syncInput();
    };

    el.addEventListener('pointerdown', start);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private syncInput(): void {
    if (!this.settings.enabled || this.callbacks.isPaused()) {
      this.callbacks.input.clearTouch();
      return;
    }

    const braking = this.brakePointers.size > 0;
    const boosting = this.nitroPointers.size > 0;
    const manualGas = this.gasPointers.size > 0;

    let steer = 0;
    if (this.settings.mode === 'tilt') {
      steer = this.tiltSteer;
    } else if (this.settings.mode === 'buttons') {
      const left = this.leftBtnPointers.size > 0 ? 1 : 0;
      const right = this.rightBtnPointers.size > 0 ? 1 : 0;
      steer = left - right;
    } else {
      const left = this.leftZonePointers.size > 0 ? 1 : 0;
      const right = this.rightZonePointers.size > 0 ? 1 : 0;
      steer = left - right;
    }

    // Asphalt 8 auto-accelerate: stays on unless holding brake/drift or manual gas mode
    const throttle = this.settings.autoAccel ? (braking ? 0 : 1) : manualGas ? 1 : 0;
    // Handbrake + brake triggers Asphalt 8 drift smoothly at speed, or clean brake/reverse when slow
    const brake = braking ? 1 : 0;
    const handbrake = braking && Math.abs(steer) > 0.15;

    this.callbacks.input.setTouchInput(throttle, brake, steer, handbrake, boosting);
  }

  private applyModeUI(): void {
    document.body.classList.toggle('is-touch-ui', this.settings.enabled);
    this.root.hidden = !this.settings.enabled;

    this.steerZones.hidden = this.settings.mode !== 'tap';
    this.steerButtons.hidden = this.settings.mode !== 'buttons';
    this.brakeBtn.classList.toggle('mode-buttons-offset', this.settings.mode === 'buttons');
    this.gasBtn.hidden = this.settings.autoAccel;
    this.tiltPill.hidden = this.settings.mode !== 'tilt';

    if (this.settings.enabled && this.settings.mode === 'tilt') {
      this.attachTiltListener();
    } else {
      this.detachTiltListener();
    }

    this.clearPointers();
  }

  private attachTiltListener(): void {
    if (this.tiltActive) return;
    const DO = window.DeviceOrientationEvent as
      | (typeof DeviceOrientationEvent & { requestPermission?: () => Promise<'granted' | 'denied'> })
      | undefined;
    if (!DO) {
      this.tiltPill.textContent = 'TILT UNSUPPORTED';
      return;
    }
    if (typeof DO.requestPermission === 'function') {
      this.tiltPill.textContent = 'TAP TO ENABLE TILT';
      return;
    }
    window.addEventListener('deviceorientation', this.onOrientationBound);
    this.tiltActive = true;
    this.tiltZeroDeg = null;
    this.tiltPill.textContent = 'TILT · TAP TO ZERO';
  }

  private detachTiltListener(): void {
    if (!this.tiltActive) return;
    window.removeEventListener('deviceorientation', this.onOrientationBound);
    this.tiltActive = false;
    this.tiltSteer = 0;
  }

  async enableTiltAndRecalibrate(): Promise<void> {
    const DO = window.DeviceOrientationEvent as
      | (typeof DeviceOrientationEvent & { requestPermission?: () => Promise<'granted' | 'denied'> })
      | undefined;
    if (!DO) return;
    if (typeof DO.requestPermission === 'function' && !this.tiltActive) {
      try {
        const res = await DO.requestPermission();
        if (res === 'granted') {
          window.addEventListener('deviceorientation', this.onOrientationBound);
          this.tiltActive = true;
          this.tiltZeroDeg = null;
          this.tiltPill.textContent = 'TILT · TAP TO ZERO';
        } else {
          this.tiltPill.textContent = 'TILT DENIED · USE TAP';
        }
      } catch {
        this.tiltPill.textContent = 'TILT BLOCKED';
      }
      return;
    }
    this.tiltZeroDeg = null;
    this.tiltPill.textContent = 'TILT RE-ZEROED ✓';
    window.setTimeout(() => {
      if (this.settings.mode === 'tilt') {
        this.tiltPill.textContent = 'TILT · TAP TO ZERO';
      }
    }, 1000);
  }

  getSettings(): Readonly<TouchControlsSettings> {
    return this.settings;
  }

  setEnabled(enabled: boolean): void {
    this.settings.enabled = enabled;
    saveSettings(this.settings);
    this.applyModeUI();
  }

  setMode(mode: TouchSteerMode): void {
    this.settings.mode = mode;
    saveSettings(this.settings);
    this.applyModeUI();
    if (mode === 'tilt') {
      void this.enableTiltAndRecalibrate();
    }
  }

  setAutoAccel(autoAccel: boolean): void {
    this.settings.autoAccel = autoAccel;
    saveSettings(this.settings);
    this.gasBtn.hidden = autoAccel;
    this.syncInput();
  }

  setMutedVisual(muted: boolean): void {
    this.muteBtn.textContent = muted ? '🔇' : '🔊';
    this.muteBtn.classList.toggle('is-muted', muted);
  }

  clearPointers(): void {
    this.leftZonePointers.clear();
    this.rightZonePointers.clear();
    this.leftBtnPointers.clear();
    this.rightBtnPointers.clear();
    this.brakePointers.clear();
    this.nitroPointers.clear();
    this.gasPointers.clear();
    this.zoneLeft.classList.remove('is-active');
    this.zoneRight.classList.remove('is-active');
    this.arrowLeft.classList.remove('is-active');
    this.arrowRight.classList.remove('is-active');
    this.brakeBtn.classList.remove('is-active');
    this.nitroBtn.classList.remove('is-active');
    this.gasBtn.classList.remove('is-active');
    this.tiltSteer = 0;
    this.callbacks.input.clearTouch();
  }

  /** Keeps auto-accel running cleanly and updates the Nitro SVG radial heat ring at 20 Hz. */
  tick(dtMs: number, v: Readonly<VehicleTelemetry>): void {
    if (!this.settings.enabled) return;
    if (!this.callbacks.isPaused()) {
      this.syncInput();
    }
    this.lastHudSyncMs += dtMs;
    if (this.lastHudSyncMs < 50) return;
    this.lastHudSyncMs = 0;

    const heat = Math.max(0, Math.min(1, v.heat));
    const offset = RING_CIRCUMFERENCE * (1 - heat);
    this.nitroRingFill.setAttribute('stroke-dashoffset', offset.toFixed(1));
    this.nitroPctEl.textContent = v.isOverheated ? 'HOT!' : `${Math.round(heat * 100)}%`;
    this.nitroBtn.classList.toggle('is-boosting', v.isBoosting);
    this.nitroBtn.classList.toggle('is-overheated', v.isOverheated);
  }

  dispose(): void {
    this.detachTiltListener();
    document.removeEventListener('fullscreenchange', this.onFullscreenChangeBound);
    window.removeEventListener('blur', this.onBlurBound);
    window.removeEventListener('orientationchange', this.onOrientationChangeBound);
    screen.orientation?.removeEventListener?.('change', this.onOrientationChangeBound);
    this.clearPointers();
    this.root.remove();
  }
}
