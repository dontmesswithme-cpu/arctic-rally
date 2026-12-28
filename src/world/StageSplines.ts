import * as THREE from 'three';
import { SECTOR_DEFAULT_SURFACE } from './sectorHelpers';
import { SectorId, STAGE_SECTORS, SURFACE_IDS, type SectorDefinition, type SurfaceId } from './SectorTypes';

export interface SplineSample {
  x: number;
  y: number;
  z: number;
  tx: number; // unit tangent x
  tz: number; // unit tangent z
  s: number; // normalized progress 0..1 along primary route
  width: number;
  surfaceId: SurfaceId;
  branchId: number; // 0 = main, 1..5 = split branches
}

export interface TrackQueryResult {
  distance: number;
  roadY: number;
  halfWidth: number;
  s: number;
  surfaceId: SurfaceId;
  branchId: number;
  isOutsideCurve: number; // 0..1 for snowbank berm emphasis
}

export interface BranchDefinition {
  id: number;
  name: string;
  sectorId: SectorId;
  startS: number;
  endS: number;
  halfWidth: number;
  surfaceId: SurfaceId;
  curve: THREE.CatmullRomCurve3;
}

const CELL_SIZE = 16;

/**
 * Deterministic 5.0 km multi-route alpine descent spline graph centered around (0, 0, 0).
 * Spans X in [-2100, +2100], Z in [-650, +650], Y from +325 m (Summit) to -325 m (Town Finish).
 */
export class StageSplines {
  readonly mainCurve: THREE.CatmullRomCurve3;
  readonly branches: BranchDefinition[] = [];
  readonly totalLengthM: number;
  readonly samples: SplineSample[] = [];
  private readonly spatialGrid = new Map<string, number[]>();

  constructor() {
    // Primary centerline sweeping across a 5.0 km mountain descent (+325 m -> -325 m)
    const mainPts: THREE.Vector3[] = [
      // Sector 1: Glacier Summit & Knife-Edge Ridge (0.0 - 1.0 km, +325 -> +155)
      new THREE.Vector3(-2050, 325, -120),
      new THREE.Vector3(-1860, 290, -210),
      new THREE.Vector3(-1640, 250, -60),
      new THREE.Vector3(-1420, 205, 110),
      new THREE.Vector3(-1210, 162, 10),
      // Sector 2: Alpine Pine Forest & Switchbacks (1.0 - 2.1 km, +155 -> -85)
      new THREE.Vector3(-990, 115, -240),
      new THREE.Vector3(-790, 62, 180),
      new THREE.Vector3(-580, 8, -220),
      new THREE.Vector3(-390, -40, 130),
      new THREE.Vector3(-210, -82, 40),
      // Sector 3: Blasted Rock Tunnels & Avalanche Sheds (2.1 - 3.0 km, -85 -> -215)
      new THREE.Vector3(20, -112, -30),
      new THREE.Vector3(260, -145, -70),
      new THREE.Vector3(490, -180, -20),
      new THREE.Vector3(690, -212, 30),
      // Sector 4: Frozen Lake Crossing (3.0 - 3.9 km, -215 -> -235 — wide & flat ice basin)
      new THREE.Vector3(900, -230, 80),
      new THREE.Vector3(1130, -235, 110),
      new THREE.Vector3(1360, -235, -30),
      new THREE.Vector3(1560, -235, -90),
      // Sector 5: Snowbound Alpine Industrial Town & Finish (3.9 - 5.0 km, -235 -> -325)
      new THREE.Vector3(1740, -255, -20),
      new THREE.Vector3(1870, -278, 170),
      new THREE.Vector3(2000, -300, 60),
      new THREE.Vector3(2120, -315, -110),
      new THREE.Vector3(2220, -325, -40),
    ];

    this.mainCurve = new THREE.CatmullRomCurve3(mainPts, false, 'centripetal', 0.45);
    this.totalLengthM = this.mainCurve.getLength();

    // Sample main centerline densely for fast spatial queries & carving
    const mainSteps = 460;
    for (let i = 0; i <= mainSteps; i++) {
      const s = i / mainSteps;
      const p = this.mainCurve.getPointAt(s);
      const t = this.mainCurve.getTangentAt(s);
      const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
      const sector = this.getSectorAtS(s);
      const width =
        sector.id === SectorId.FrozenLake
          ? 24
          : sector.id === SectorId.RockTunnels
            ? 10.5
            : sector.id === SectorId.AlpineTown
              ? 12.0
              : 13.5;

      const idx = this.samples.length;
      this.samples.push({
        x: p.x,
        y: p.y,
        z: p.z,
        tx: t.x / lenXZ,
        tz: t.z / lenXZ,
        s,
        width,
        surfaceId: SECTOR_DEFAULT_SURFACE[sector.id],
        branchId: 0,
      });
      this.insertCell(p.x, p.z, idx);
    }

    // Build 5 signature multi-route branch splits diverging & rejoining cleanly
    const makeBranch = (
      id: number,
      name: string,
      sectorId: SectorId,
      startS: number,
      endS: number,
      offsetSign: number,
      maxOffsetM: number,
      yOffsetM: number,
      halfWidth: number,
      surfaceId: SurfaceId,
    ): void => {
      const pts: THREE.Vector3[] = [];
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const s = THREE.MathUtils.lerp(startS, endS, u);
        const p = this.mainCurve.getPointAt(s);
        const t = this.mainCurve.getTangentAt(s);
        const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
        const nx = -t.z / lenXZ;
        const nz = t.x / lenXZ;
        const bulge = Math.sin(u * Math.PI);
        pts.push(
          new THREE.Vector3(
            p.x + nx * offsetSign * maxOffsetM * bulge,
            p.y + yOffsetM * bulge,
            p.z + nz * offsetSign * maxOffsetM * bulge,
          ),
        );
      }
      const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal', 0.4);
      this.branches.push({ id, name, sectorId, startS, endS, halfWidth, surfaceId, curve });

      const bSteps = 75;
      for (let i = 0; i <= bSteps; i++) {
        const u = i / bSteps;
        const p = curve.getPointAt(u);
        const t = curve.getTangentAt(u);
        const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
        const s = THREE.MathUtils.lerp(startS, endS, u);
        const idx = this.samples.length;
        this.samples.push({
          x: p.x,
          y: p.y,
          z: p.z,
          tx: t.x / lenXZ,
          tz: t.z / lenXZ,
          s,
          width: halfWidth,
          surfaceId,
          branchId: id,
        });
        this.insertCell(p.x, p.z, idx);
      }
    };

    // Sector 1: Glare-ice high cliff shelf (main = deep powder basin)
    makeBranch(1, 'Glacier High Ice Shelf', SectorId.GlacierSummit, 0.05, 0.17, 1, 68, 12, 8.5, SURFACE_IDS.GLARE_ICE);
    // Sector 2: Logging shortcut through pines
    makeBranch(2, 'Logging Shortcut', SectorId.PineForest, 0.25, 0.37, -1, 78, 4, 8.5, SURFACE_IDS.DEEP_POWDER);
    // Sector 3: Tighter unlit service rock tunnel bore
    makeBranch(3, 'Service Tunnel Bore', SectorId.RockTunnels, 0.44, 0.56, 1, 44, 0, 7.5, SURFACE_IDS.GLARE_ICE);
    // Sector 4: Safer packed-snow shoreline arc (main = wide frozen lake ice center line)
    makeBranch(4, 'Shoreline Snow Arc', SectorId.FrozenLake, 0.62, 0.75, -1, 86, 2.5, 13.0, SURFACE_IDS.PACKED_SNOW);
    // Sector 5: Elevated industrial scaffolding bypass
    makeBranch(5, 'Scaffolding Bypass', SectorId.AlpineTown, 0.82, 0.94, 1, 56, 6.0, 9.0, SURFACE_IDS.WET_TARMAC);
  }

  private insertCell(x: number, z: number, idx: number): void {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        const key = `${cx + dx},${cz + dz}`;
        let list = this.spatialGrid.get(key);
        if (!list) {
          list = [];
          this.spatialGrid.set(key, list);
        }
        list.push(idx);
      }
    }
  }

  getSectorAtS(s: number): SectorDefinition {
    const cs = THREE.MathUtils.clamp(s, 0, 1);
    for (const sec of STAGE_SECTORS) {
      if (cs >= sec.startS && cs <= sec.endS) return sec;
    }
    return STAGE_SECTORS[STAGE_SECTORS.length - 1];
  }

  getPointAtS(s: number, out = new THREE.Vector3()): THREE.Vector3 {
    return this.mainCurve.getPointAt(THREE.MathUtils.clamp(s, 0, 1), out);
  }

  getYawAtS(s: number): number {
    const t = this.mainCurve.getTangentAt(THREE.MathUtils.clamp(s, 0, 1));
    return Math.atan2(t.x, t.z);
  }

  /** Fast spatial query finding nearest main or split-route spline sample. */
  query(x: number, z: number): TrackQueryResult {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    const bucket = this.spatialGrid.get(`${cx},${cz}`);

    let bestDistSq = Infinity;
    let bestIdx = -1;

    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        const s = this.samples[bucket[i]];
        const dx = x - s.x;
        const dz = z - s.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestIdx = bucket[i];
        }
      }
    }

    if (bestIdx < 0) {
      // Smooth fallback outside 16m fast hash halo (prevents vertical cliff tears at chunk boundaries)
      for (let i = 0; i < this.samples.length; i += 4) {
        const s = this.samples[i];
        const dx = x - s.x;
        const dz = z - s.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestIdx = i;
        }
      }
    }

    if (bestIdx < 0) {
      return {
        distance: 999,
        roadY: this.estimateMacroHeight(x, z),
        halfWidth: 12,
        s: THREE.MathUtils.clamp((x + 2050) / 4270, 0, 1),
        surfaceId: SURFACE_IDS.DEEP_POWDER,
        branchId: 0,
        isOutsideCurve: 0,
      };
    }

    const best = this.samples[bestIdx];
    return {
      distance: Math.sqrt(bestDistSq),
      roadY: best.y,
      halfWidth: best.width,
      s: best.s,
      surfaceId: best.surfaceId,
      branchId: best.branchId,
      isOutsideCurve: 0,
    };
  }

  estimateMacroHeight(x: number, z: number): number {
    const t = THREE.MathUtils.clamp((x + 2050) / 4270, 0, 1);
    const lakeFlatten = Math.exp(-Math.pow((x - 1220) / 360, 2));
    const base = THREE.MathUtils.lerp(325, -325, Math.pow(t, 0.96));
    const valley = Math.abs(z) * 0.14 * (1 - lakeFlatten * 0.9);
    return base + valley;
  }
}
