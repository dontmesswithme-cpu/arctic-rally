import { SectorId, SURFACE_IDS, type SurfaceId } from './SectorTypes';

export const SECTOR_DEFAULT_SURFACE: Record<SectorId, SurfaceId> = {
  [SectorId.GlacierSummit]: SURFACE_IDS.PACKED_SNOW,
  [SectorId.PineForest]: SURFACE_IDS.PACKED_SNOW,
  [SectorId.RockTunnels]: SURFACE_IDS.WET_TARMAC,
  [SectorId.FrozenLake]: SURFACE_IDS.GLARE_ICE,
  [SectorId.AlpineTown]: SURFACE_IDS.WET_TARMAC,
};
