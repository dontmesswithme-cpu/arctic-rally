export interface BoostState {
  heat: number;
  isBoosting: boolean;
  isOverheated: boolean;
  isRedline: boolean;
  lockoutTimer: number;
  torqueMultiplier: number;
  rpmCeilingMultiplier: number;
  throttleCap: number;
  blowoutJustTriggered: boolean;
}

const HEAT_CLIMB_RATE = 0.22; // +0.22 / s while boosting on neutral cooling
const COOLING_BASE_RATE = 0.1; // -0.10 / s * avgCoolingMultiplier when off boost
const LOCKOUT_DURATION = 2.5; // s
const OVERHEAT_RECOVERY_HEAT = 0.45;
const REDLINE_THRESHOLD = 0.8;
const BOOST_TORQUE_MULT = 1.55;
const BOOST_RPM_CEILING_MULT = 1.12;
const OVERHEAT_THROTTLE_CAP = 0.4;

/**
 * MotorStorm-inspired Boost & Heat state machine (Phase 1 Spec §2.4).
 * Deep powder snow (2.2x cooling) doubles cooling rate and cuts net boost heat climb by ~45%.
 */
export class BoostController {
  readonly state: BoostState = {
    heat: 0,
    isBoosting: false,
    isOverheated: false,
    isRedline: false,
    lockoutTimer: 0,
    torqueMultiplier: 1.0,
    rpmCeilingMultiplier: 1.0,
    throttleCap: 1.0,
    blowoutJustTriggered: false,
  };

  reset(): void {
    const s = this.state;
    s.heat = 0;
    s.isBoosting = false;
    s.isOverheated = false;
    s.isRedline = false;
    s.lockoutTimer = 0;
    s.torqueMultiplier = 1.0;
    s.rpmCeilingMultiplier = 1.0;
    s.throttleCap = 1.0;
    s.blowoutJustTriggered = false;
  }

  update(dt: number, boostInput: boolean, throttleInput: number, avgWheelCoolingMult: number, deepPowderWheels: number): Readonly<BoostState> {
    const s = this.state;
    s.blowoutJustTriggered = false;

    const inDeepPowderBonus = deepPowderWheels >= 2;
    const effectiveCooling = inDeepPowderBonus ? Math.max(avgWheelCoolingMult, 2.2) : avgWheelCoolingMult;

    if (s.isOverheated) {
      s.isBoosting = false;
      s.lockoutTimer = Math.max(0, s.lockoutTimer - dt);
      s.heat = Math.max(0, s.heat - COOLING_BASE_RATE * effectiveCooling * dt * 1.45);
      s.torqueMultiplier = 1.0;
      s.rpmCeilingMultiplier = 1.0;
      s.throttleCap = OVERHEAT_THROTTLE_CAP;
      s.isRedline = true;

      if (s.lockoutTimer <= 0 && s.heat < OVERHEAT_RECOVERY_HEAT) {
        s.isOverheated = false;
        s.throttleCap = 1.0;
      }
      return s;
    }

    const wantsBoost = boostInput && throttleInput > 0.1;
    s.isBoosting = wantsBoost;

    if (wantsBoost) {
      // Deep powder (2+ wheels) slows net heat climb by 45%
      const climbScale = inDeepPowderBonus ? 0.55 : 1.0;
      s.heat = Math.min(1.0, s.heat + HEAT_CLIMB_RATE * climbScale * dt);
      s.torqueMultiplier = BOOST_TORQUE_MULT;
      s.rpmCeilingMultiplier = BOOST_RPM_CEILING_MULT;
      s.throttleCap = 1.0;

      if (s.heat >= 1.0) {
        s.isOverheated = true;
        s.isBoosting = false;
        s.lockoutTimer = LOCKOUT_DURATION;
        s.torqueMultiplier = 1.0;
        s.rpmCeilingMultiplier = 1.0;
        s.throttleCap = OVERHEAT_THROTTLE_CAP;
        s.blowoutJustTriggered = true;
      }
    } else {
      s.heat = Math.max(0, s.heat - COOLING_BASE_RATE * effectiveCooling * dt);
      s.torqueMultiplier = 1.0;
      s.rpmCeilingMultiplier = 1.0;
      s.throttleCap = 1.0;
    }

    s.isRedline = s.heat >= REDLINE_THRESHOLD;
    return s;
  }
}
