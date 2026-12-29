/** Deterministic zero-allocation input snapshot shared across Engine and ReplayRecorder. */
export interface InputSnapshot {
  throttle: number;
  brake: number;
  steer: number;
  handbrake: boolean;
  boost: boolean;
  resetPressed: boolean;
  cameraPressed: boolean;
}

export interface TouchInputState {
  active: boolean;
  throttle: number;
  brake: number;
  steer: number; // +1 = left, -1 = right
  handbrake: boolean;
  boost: boolean;
}

export class InputManager {
  private readonly keys = new Set<string>();
  private resetLatched = false;
  private cameraLatched = false;
  private readonly touch: TouchInputState = {
    active: false,
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
    boost: false,
  };
  private readonly snapshot: InputSnapshot = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
    boost: false,
    resetPressed: false,
    cameraPressed: false,
  };

  private paused = false;

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.keys.clear();
      this.clearTouch();
    }
    this.resetLatched = false;
    this.cameraLatched = false;
  }

  private isInteractiveTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SUMMARY';
  }

  private readonly onKeyDownBound = (e: KeyboardEvent): void => {
    if (this.paused || this.isInteractiveTarget(e.target)) return;
    const code = e.code;
    if (
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'Space'
    ) {
      e.preventDefault();
    }
    if (!this.keys.has(code)) {
      if (code === 'KeyR') this.resetLatched = true;
      if (code === 'KeyC') this.cameraLatched = true;
    }
    this.keys.add(code);
  };

  private readonly onKeyUpBound = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private readonly onBlurBound = (): void => {
    this.keys.clear();
    this.clearTouch();
  };

  constructor() {
    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('keyup', this.onKeyUpBound);
    window.addEventListener('blur', this.onBlurBound);
  }

  /** Updates live touch input state without allocations. */
  setTouchInput(
    throttle: number,
    brake: number,
    steer: number,
    handbrake: boolean,
    boost: boolean,
  ): void {
    this.touch.active = true;
    this.touch.throttle = Math.max(0, Math.min(1, throttle));
    this.touch.brake = Math.max(0, Math.min(1, brake));
    this.touch.steer = Math.max(-1, Math.min(1, steer));
    this.touch.handbrake = handbrake;
    this.touch.boost = boost;
  }

  triggerReset(): void {
    this.resetLatched = true;
  }

  triggerCameraCycle(): void {
    this.cameraLatched = true;
  }

  clearTouch(): void {
    this.touch.active = false;
    this.touch.throttle = 0;
    this.touch.brake = 0;
    this.touch.steer = 0;
    this.touch.handbrake = false;
    this.touch.boost = false;
  }

  /** Polls keyboard + optional Gamepad + touch into a pre-allocated snapshot (zero GC). */
  poll(): Readonly<InputSnapshot> {
    const s = this.snapshot;
    let throttle = this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0;
    let brake = this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0;
    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0;
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0;
    let steer = left - right; // +1 = left (+yaw in +Y up / +Z forward), -1 = right
    let handbrake = this.keys.has('Space');
    let boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') || this.keys.has('KeyB');

    // Merge touch controls (yield touch auto-accel if keyboard brake is pressed on hybrid devices)
    if (this.touch.active) {
      if (brake <= 0 && this.touch.throttle > throttle) throttle = this.touch.throttle;
      if (this.touch.brake > brake) brake = this.touch.brake;
      if (Math.abs(this.touch.steer) > Math.abs(steer)) steer = this.touch.steer;
      if (this.touch.handbrake) handbrake = true;
      if (this.touch.boost) boost = true;
    }

    // Optional first connected gamepad (zero allocations: index access only)
    let gamepads: (Gamepad | null)[] | null = null;
    try {
      gamepads = navigator.getGamepads ? navigator.getGamepads() : null;
    } catch {
      gamepads = null;
    }
    if (gamepads) {
      const gp = gamepads[0];
      if (gp && gp.connected) {
        const ax0 = gp.axes[0] ?? 0;
        const clampedAx = -Math.max(-1, Math.min(1, ax0));
        if (Math.abs(ax0) > 0.08 && Math.abs(clampedAx) > Math.abs(steer)) {
          steer = clampedAx;
        }
        const rt = gp.buttons[7]?.value ?? 0;
        const lt = gp.buttons[6]?.value ?? 0;
        if (rt > throttle) throttle = rt;
        if (lt > brake) brake = lt;
        if (gp.buttons[0]?.pressed) handbrake = true;
        if (gp.buttons[1]?.pressed || gp.buttons[5]?.pressed) boost = true;
      }
    }

    s.throttle = throttle;
    s.brake = brake;
    s.steer = steer;
    s.handbrake = handbrake;
    s.boost = boost;
    s.resetPressed = this.resetLatched;
    s.cameraPressed = this.cameraLatched;
    this.resetLatched = false;
    this.cameraLatched = false;
    return s;
  }

  clear(): void {
    this.keys.clear();
    this.clearTouch();
    this.resetLatched = false;
    this.cameraLatched = false;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('keyup', this.onKeyUpBound);
    window.removeEventListener('blur', this.onBlurBound);
    this.keys.clear();
    this.clearTouch();
  }
}
