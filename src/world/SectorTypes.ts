export type SurfaceId = 0 | 1 | 2 | 3;

export const SURFACE_IDS = {
  PACKED_SNOW: 0 as SurfaceId,
  DEEP_POWDER: 1 as SurfaceId,
  GLARE_ICE: 2 as SurfaceId,
  WET_TARMAC: 3 as SurfaceId,
} as const;

export const SURFACE_NAMES: Record<SurfaceId, string> = {
  0: 'PACKED_SNOW',
  1: 'DEEP_POWDER',
  2: 'GLARE_ICE',
  3: 'WET_TARMAC',
};

export const enum SectorId {
  GlacierSummit = 1,
  PineForest = 2,
  RockTunnels = 3,
  FrozenLake = 4,
  AlpineTown = 5,
}

export interface SectorDefinition {
  id: SectorId;
  name: string;
  startS: number;
  endS: number;
  startElevationM: number;
  endElevationM: number;
  startDistanceKm: number;
  endDistanceKm: number;
}

export const STAGE_SECTORS: readonly SectorDefinition[] = [
  {
    id: SectorId.GlacierSummit,
    name: 'Glacier Summit & Knife-Edge Ridge',
    startS: 0.0,
    endS: 0.2,
    startElevationM: 1450,
    endElevationM: 1280,
    startDistanceKm: 0.0,
    endDistanceKm: 1.0,
  },
  {
    id: SectorId.PineForest,
    name: 'Alpine Pine Forest & Switchbacks',
    startS: 0.2,
    endS: 0.42,
    startElevationM: 1280,
    endElevationM: 1040,
    startDistanceKm: 1.0,
    endDistanceKm: 2.1,
  },
  {
    id: SectorId.RockTunnels,
    name: 'Blasted Rock Tunnels & Avalanche Sheds',
    startS: 0.42,
    endS: 0.6,
    startElevationM: 1040,
    endElevationM: 910,
    startDistanceKm: 2.1,
    endDistanceKm: 3.0,
  },
  {
    id: SectorId.FrozenLake,
    name: 'Frozen Lake Crossing',
    startS: 0.6,
    endS: 0.78,
    startElevationM: 910,
    endElevationM: 890,
    startDistanceKm: 3.0,
    endDistanceKm: 3.9,
  },
  {
    id: SectorId.AlpineTown,
    name: 'Snowbound Alpine Industrial Town & Finish',
    startS: 0.78,
    endS: 1.0,
    startElevationM: 890,
    endElevationM: 800,
    startDistanceKm: 3.9,
    endDistanceKm: 5.0,
  },
];
