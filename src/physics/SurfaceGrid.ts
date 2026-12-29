import { SURFACE_IDS, type SurfaceId } from '@world/SectorTypes';

export interface SurfaceProperties {
  readonly id: SurfaceId;
  readonly name: string;
  readonly longGrip: number;
  readonly latGrip: number;
  readonly rollingDrag: number;
  readonly coolingMult: number;
  readonly colorHex: number;
}

/** Per-surface physics matrix calibrated for WRC 7mm tungsten-studded tires on 1,380 kg AWD chassis. */
export const SURFACE_TABLE: readonly SurfaceProperties[] = [
  {
    id: SURFACE_IDS.PACKED_SNOW,
    name: 'PACKED SNOW',
    longGrip: 1.02,
    latGrip: 0.96,
    rollingDrag: 1.05,
    coolingMult: 1.1,
    colorHex: 0xdbe7f3,
  },
  {
    id: SURFACE_IDS.DEEP_POWDER,
    name: 'DEEP POWDER',
    longGrip: 0.72,
    latGrip: 0.68,
    rollingDrag: 1.45,
    coolingMult: 2.2,
    colorHex: 0xeef5fc,
  },
  {
    id: SURFACE_IDS.GLARE_ICE,
    name: 'GLARE ICE',
    longGrip: 0.58,
    latGrip: 0.52,
    rollingDrag: 0.85,
    coolingMult: 1.4,
    colorHex: 0x7cb9e8,
  },
  {
    id: SURFACE_IDS.WET_TARMAC,
    name: 'WET TARMAC',
    longGrip: 1.24,
    latGrip: 1.18,
    rollingDrag: 1.0,
    coolingMult: 0.9,
    colorHex: 0x3b4452,
  },
];

export type SurfaceSampler = (x: number, z: number) => SurfaceId;

/**
 * Deterministic world-space surface material lookup queried per wheel each physics step.
 */
export class SurfaceGrid {
  private sampler: SurfaceSampler = () => SURFACE_IDS.PACKED_SNOW;

  setSampler(sampler: SurfaceSampler): void {
    this.sampler = sampler;
  }

  sampleSurfaceId(x: number, z: number): SurfaceId {
    return this.sampler(x, z);
  }

  sample(x: number, z: number): SurfaceProperties {
    return SURFACE_TABLE[this.sampler(x, z)];
  }
}
