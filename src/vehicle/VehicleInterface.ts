import type { SurfaceId } from '@world/SectorTypes';

export interface WheelTelemetry {
  grounded: boolean;
  surfaceId: SurfaceId;
  slipRatio: number;
  suspensionCompression: number;
  brakeTorque: number;
}

export interface VehicleTelemetry {
  speedKmh: number;
  rpm: number;
  gear: number;
  throttle: number;
  brake: number;
  steer: number;
  heat: number;
  isBoosting: boolean;
  isOverheated: boolean;
  airborne: boolean;
  driftAngleDeg: number;
  wheels: readonly WheelTelemetry[];
}

export interface VehicleInterface {
  fixedUpdate(dt: number): void;
  syncVisuals(alpha: number): void;
  getTelemetry(): VehicleTelemetry;
  reset(): void;
  dispose(): void;
}
