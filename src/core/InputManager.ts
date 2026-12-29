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

export class InputManager {
  private readonly keys = new Set<string>();
  private resetLatched = false;
  private cameraLatched = false;
  private readonly snapshot: InputSnapshot = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
    boost: false,
    resetPressed: false,
    cameraPressed: false,
  };

  private readonly onKeyDownBound = (e: KeyboardEvent): void => {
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
  };

  constructor() {
    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('keyup', this.onKeyUpBound);
    window.addEventListener('blur', this.onBlurBound);
  }

  /** Polls keyboard + optional Gamepad into a pre-allocated snapshot (zero GC). */
  poll(): Readonly<InputSnapshot> {
    const s = this.snapshot;
    let throttle = this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0;
    let brake = this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0;
    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0;
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0;
    let steer = left - right; // +1 = left (+yaw in +Y up / +Z forward), -1 = right
    let handbrake = this.keys.has('Space');
    let boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') || this.keys.has('KeyB');

    // Optional first connected gamepad (zero allocations: index access only)
    const gamepads = navigator.getGamepads ? navigator.getGamepads() : null;
    if (gamepads) {
      const gp = gamepads[0];
      if (gp && gp.connected) {
        const ax0 = gp.axes[0] ?? 0;
        if (Math.abs(ax0) > 0.08) {
          steer = -Math.max(-1, Math.min(1, ax0));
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
    this.resetLatched = false;
    this.cameraLatched = false;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('keyup', this.onKeyUpBound);
    window.removeEventListener('blur', this.onBlurBound);
    this.keys.clear();
  }
}
