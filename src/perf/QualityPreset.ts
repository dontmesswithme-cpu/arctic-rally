export type QualityPresetId = 'mobile' | 'balanced' | 'ultra';

export interface LODDistanceConfig {
  maxPropDist: number;
  pineLod0Dist: number;
  pineLod1Dist: number;
  pineHeroMaxDist: number;
  vehicleMicroDist: number;
  impostorMinDist: number;
  impostorMaxDist: number;
}

export interface PVSConfig {
  tunnelSameDist: number;
  tunnelOtherDist: number;
  townDist: number;
  openDist: number;
  tunnelDeltaS: number;
  townDeltaS: number;
  openDeltaS: number;
}

export interface QualityPresetConfig {
  id: QualityPresetId;
  label: string;
  maxDpr: number;
  msaaSamples: number;
  bloomLevels: number;
  bloomEnabled: boolean;
  cameraFar: number;
  fogDensity: number;
  maxAnisotropy: number;
  terrainVisIntervals: number;
  classicTreeBillboards: boolean;
  lowSpecShadows: boolean;
  drsEnabled: boolean;
  hiZEnabled: boolean;
  volumetricLightsEnabled: boolean;
  motionBlurEnabled: boolean;
  sunFlareEnabled: boolean;
  blizzardDensity: number;
  allowPhotoMode: boolean;
  lod: LODDistanceConfig;
  pvs: PVSConfig;
}

const STORAGE_KEY = 'arctic_rally_quality_v1';

export const QUALITY_PRESETS: Record<QualityPresetId, QualityPresetConfig> = {
  mobile: {
    id: 'mobile',
    label: 'Mobile',
    maxDpr: 2.0, // Keep crisp high-res sharpness; DRS steps down dynamically if needed
    msaaSamples: 0,
    bloomLevels: 3,
    bloomEnabled: false,
    cameraFar: 1600,
    fogDensity: 0.00085,
    maxAnisotropy: 16, // Keep crisp high-quality textures on mobile
    terrainVisIntervals: 21, // Exact divisor of 63 -> 6.0 m grid aligned to Jolt 64x64 physics (~89% fewer tris)
    classicTreeBillboards: false, // Cull 1.2-3.8 km far cards behind mobile fog
    lowSpecShadows: true,
    drsEnabled: true,
    hiZEnabled: true, // High culling (PVS + frustum + Hi-Z)
    volumetricLightsEnabled: false,
    motionBlurEnabled: false,
    sunFlareEnabled: false,
    blizzardDensity: 0.28,
    allowPhotoMode: false,
    lod: {
      maxPropDist: 165,
      pineLod0Dist: 44,
      pineLod1Dist: 96,
      pineHeroMaxDist: 44, // High-poly GLB pines within 44 m; 2-tri baked impostors overlap from 28-300 m
      vehicleMicroDist: 22,
      impostorMinDist: 28,
      impostorMaxDist: 300,
    },
    pvs: {
      tunnelSameDist: 220,
      tunnelOtherDist: 150,
      townDist: 260,
      openDist: 320,
      tunnelDeltaS: 0.07,
      townDeltaS: 0.09,
      openDeltaS: 0.11,
    },
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    maxDpr: 2.0,
    msaaSamples: 4,
    bloomLevels: 5,
    bloomEnabled: true,
    cameraFar: 12000,
    fogDensity: 0.00022,
    maxAnisotropy: 8,
    terrainVisIntervals: 63,
    classicTreeBillboards: true,
    lowSpecShadows: false,
    drsEnabled: true,
    hiZEnabled: true,
    volumetricLightsEnabled: true,
    motionBlurEnabled: true,
    sunFlareEnabled: true,
    blizzardDensity: 0.6,
    allowPhotoMode: true,
    lod: {
      maxPropDist: 900,
      pineLod0Dist: 320,
      pineLod1Dist: 1100,
      pineHeroMaxDist: 6000,
      vehicleMicroDist: 120,
      impostorMinDist: 280,
      impostorMaxDist: 1320, // Overlaps BillboardStack start (1250 m) — zero bald gap
    },
    pvs: {
      tunnelSameDist: 850,
      tunnelOtherDist: 520,
      townDist: 1100,
      openDist: 1600,
      tunnelDeltaS: 0.13,
      townDeltaS: 0.17,
      openDeltaS: 0.22,
    },
  },
  ultra: {
    id: 'ultra',
    label: 'Ultra',
    maxDpr: 3.0,
    msaaSamples: 8,
    bloomLevels: 8,
    bloomEnabled: true,
    cameraFar: 60000,
    fogDensity: 0.000056,
    maxAnisotropy: 16,
    terrainVisIntervals: 63,
    classicTreeBillboards: true,
    lowSpecShadows: false,
    drsEnabled: false,
    hiZEnabled: true,
    volumetricLightsEnabled: true,
    motionBlurEnabled: true,
    sunFlareEnabled: true,
    blizzardDensity: 1.0,
    allowPhotoMode: true,
    lod: {
      maxPropDist: 6000,
      pineLod0Dist: 2500,
      pineLod1Dist: 6000,
      pineHeroMaxDist: 6000,
      vehicleMicroDist: 1000,
      impostorMinDist: 350,
      impostorMaxDist: 1450,
    },
    pvs: {
      tunnelSameDist: 1800,
      tunnelOtherDist: 1100,
      townDist: 2200,
      openDist: 3200,
      tunnelDeltaS: 0.18,
      townDeltaS: 0.24,
      openDeltaS: 0.30,
    },
  },
};

export function isTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const noHover = window.matchMedia?.('(hover: none)').matches ?? false;
  const touchPoints = navigator.maxTouchPoints > 0;
  return coarse || (noHover && touchPoints);
}

export function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  const shortest = Math.min(window.innerWidth, window.innerHeight);
  const longest = Math.max(window.innerWidth, window.innerHeight);
  return isTouchPrimaryDevice() && (shortest <= 560 || longest <= 960);
}

function isValidPresetId(value: string | null | undefined): value is QualityPresetId {
  return value === 'mobile' || value === 'balanced' || value === 'ultra';
}

export function detectInitialQualityPreset(searchParams?: URLSearchParams): QualityPresetId {
  const fromQuery = searchParams?.get('quality');
  if (isValidPresetId(fromQuery)) {
    return fromQuery;
  }
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isValidPresetId(saved)) {
      return saved;
    }
  } catch {
    // Ignore storage access errors in private mode / iframes
  }
  if (isMobileViewport() || isTouchPrimaryDevice()) {
    return 'mobile';
  }
  return 'ultra';
}

export function saveQualityPreset(id: QualityPresetId): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Ignore storage access errors
  }
}

export function getViewportSize(): { width: number; height: number } {
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  if (vv && vv.width > 0 && vv.height > 0) {
    return { width: Math.round(vv.width), height: Math.round(vv.height) };
  }
  return {
    width: Math.max(1, window.innerWidth),
    height: Math.max(1, window.innerHeight),
  };
}
