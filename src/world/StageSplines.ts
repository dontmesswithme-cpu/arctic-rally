import * as THREE from 'three';
import { SECTOR_DEFAULT_SURFACE } from './sectorHelpers';
import { SectorId, STAGE_SECTORS, SURFACE_IDS, type SectorDefinition, type SurfaceId } from './SectorTypes';

export interface SplineSample {
  x: number;
  y: number;
  z: number;
  tx: number; // unit tangent x
  tz: number; // unit tangent z
  s: number; // normalized progress 0..1 along closed circuit loop
  width: number;
  surfaceId: SurfaceId;
  branchId: number; // 0 = main, 1..5 = split branches
  bankRad: number; // subtle signed inward corner camber (radians)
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

function wrapS(s: number): number {
  const m = s % 1;
  return m < 0 ? m + 1 : m;
}

/**
 * Deterministic Closed-Loop Alpine Rally Circuit (~4.7 km per lap).
 * Centered around (0, 0) spanning X in [-865, +760] (1,625 m) x Z in [-505, +490] (995 m),
 * with natural rolling elevation Y in [-32 m, +50 m] (dead-flat 0% Frozen Lake basin,
 * realistic 2%-10% grades, 147 m minimum non-adjacent track clearance, and subtle corner banking).
 */
export class StageSplines {
  readonly mainCurve: THREE.CatmullRomCurve3;
  readonly branches: BranchDefinition[] = [];
  readonly totalLengthM: number;
  readonly isClosed = true;
  readonly samples: SplineSample[] = [];
  private readonly segments: Array<{ a: number; b: number }> = [];
  private readonly spatialGrid = new Map<string, number[]>();

  constructor() {
    // 20-station clockwise closed alpine circuit (Start/Finish on NW Glacier Summit ridge)
    const mainPts: THREE.Vector3[] = [
      // Sector 1 (0.00 - 0.20): Glacier Summit & Ridge Sweepers
      new THREE.Vector3(-780, 46, -340), // 0 Start/Finish straight heading ENE
      new THREE.Vector3(-560, 50, -455), // 1 Fast climbing crest left
      new THREE.Vector3(-300, 44, -490), // 2 Ridge sweeper
      new THREE.Vector3(-70, 34, -390), // 3 Flowing right into pines
      // Sector 2 (0.20 - 0.42): Alpine Pine Forest S-Curves & Wide Hairpin
      new THREE.Vector3(165, 24, -490), // 4 Forest left
      new THREE.Vector3(425, 14, -505), // 5 Fast pine straight
      new THREE.Vector3(665, 4, -380), // 6 Sweeping right entry
      new THREE.Vector3(760, -4, -180), // 7 Outer hairpin arc
      new THREE.Vector3(565, -12, -65), // 8 Hairpin exit curving west
      new THREE.Vector3(700, -20, 105), // 9 Technical chicane into rock canyon
      // Sector 3 (0.42 - 0.60): Blasted Rock Tunnels & Avalanche Sheds
      new THREE.Vector3(685, -28, 295), // 10 Tunnel entry
      new THREE.Vector3(500, -32, 430), // 11 Tunnel bore gentle right
      new THREE.Vector3(280, -32, 475), // 12 Shed exit toward lake
      // Sector 4 (0.60 - 0.78): Frozen Lake Wide Ice Basin (dead flat 0% grade)
      new THREE.Vector3(30, -32, 490), // 13 Lake entry wide arc
      new THREE.Vector3(-240, -32, 460), // 14 Mid-lake flat drift curve
      new THREE.Vector3(-495, -32, 365), // 15 Lake far-shore exit
      // Sector 5 (0.78 - 1.00): Snowbound Alpine Town & Climbing Return to Start/Finish
      new THREE.Vector3(-695, -20, 220), // 16 Town entry climb
      new THREE.Vector3(-835, -4, 75), // 17 Village wide right
      new THREE.Vector3(-740, 12, -85), // 18 Mid-town sweep
      new THREE.Vector3(-865, 30, -220), // 19 Final sweeping left onto Start/Finish
    ];

    this.mainCurve = new THREE.CatmullRomCurve3(mainPts, true, 'centripetal', 0.45);
    this.totalLengthM = this.mainCurve.getLength();

    // Sample main closed loop densely (~5.1 m spacing)
    const mainSteps = 920;
    const tangents: Array<{ tx: number; tz: number }> = [];
    for (let i = 0; i < mainSteps; i++) {
      const s = i / mainSteps;
      const t = this.mainCurve.getTangentAt(s);
      const lenXZ = Math.max(0.001, Math.hypot(t.x, t.z));
      tangents.push({ tx: t.x / lenXZ, tz: t.z / lenXZ });
    }

    for (let i = 0; i < mainSteps; i++) {
      const s = i / mainSteps;
      const p = this.mainCurve.getPointAt(s);
      const { tx, tz } = tangents[i];
      const sector = this.getSectorAtS(s);

      // Compute smooth signed corner curvature for subtle inward road banking (max ~4.0 deg)
      const prevT = tangents[(i - 4 + mainSteps) % mainSteps];
      const nextT = tangents[(i + 4) % mainSteps];
      const crossY = prevT.tx * nextT.tz - prevT.tz * nextT.tx;
      const bankRad = THREE.MathUtils.clamp(crossY * 0.24, -0.07, 0.07);

      const width =
        sector.id === SectorId.FrozenLake
          ? 12.0
          : sector.id === SectorId.RockTunnels
            ? 5.6
            : sector.id === SectorId.AlpineTown
              ? 6.4
              : 7.0;

      const idx = this.samples.length;
      this.samples.push({
        x: p.x,
        y: p.y,
        z: p.z,
        tx,
        tz,
        s,
        width,
        surfaceId: SECTOR_DEFAULT_SURFACE[sector.id],
        branchId: 0,
        bankRad,
      });

      if (i > 0) {
        const segIdx = this.segments.length;
        this.segments.push({ a: idx - 1, b: idx });
        const pa = this.samples[idx - 1];
        this.insertCell((pa.x + p.x) * 0.5, (pa.z + p.z) * 0.5, segIdx);
      }
    }

    // Close the loop seamlessly between final sample (mainSteps - 1) and sample 0
    const lastIdx = mainSteps - 1;
    const closeSegIdx = this.segments.length;
    this.segments.push({ a: lastIdx, b: 0 });
    const pLast = this.samples[lastIdx];
    const pFirst = this.samples[0];
    this.insertCell((pLast.x + pFirst.x) * 0.5, (pLast.z + pFirst.z) * 0.5, closeSegIdx);

    // 5 signature multi-route branch splits kept comfortably inside the 147 m inter-segment clearance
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
        const p = this.mainCurve.getPointAt(wrapS(s));
        const t = this.mainCurve.getTangentAt(wrapS(s));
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

      const bSteps = 120;
      let prevIdx = -1;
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
          bankRad: 0,
        });
        if (prevIdx >= 0) {
          const segIdx = this.segments.length;
          this.segments.push({ a: prevIdx, b: idx });
          const pa = this.samples[prevIdx];
          this.insertCell((pa.x + p.x) * 0.5, (pa.z + p.z) * 0.5, segIdx);
        }
        prevIdx = idx;
      }
    };

    // Sector 1: Outer glare-ice ridge shelf
    makeBranch(1, 'Glacier High Ice Shelf', SectorId.GlacierSummit, 0.05, 0.16, -1, 52, 5, 5.6, SURFACE_IDS.GLARE_ICE);
    // Sector 2: Logging shortcut through pines (inside bend)
    makeBranch(2, 'Logging Shortcut', SectorId.PineForest, 0.23, 0.34, 1, 54, 2, 5.5, SURFACE_IDS.DEEP_POWDER);
    // Sector 3: Tighter service rock tunnel bore (splits ahead of enclosed portal at s = 0.445)
    makeBranch(3, 'Service Tunnel Bore', SectorId.RockTunnels, 0.405, 0.56, -1, 46, 0, 5.0, SURFACE_IDS.GLARE_ICE);
    // Sector 4: Outer packed-snow shoreline arc across frozen lake
    makeBranch(4, 'Shoreline Snow Arc', SectorId.FrozenLake, 0.62, 0.75, 1, 58, 1.5, 7.5, SURFACE_IDS.PACKED_SNOW);
    // Sector 5: Elevated industrial bypass
    makeBranch(5, 'Scaffolding Bypass', SectorId.AlpineTown, 0.81, 0.91, -1, 46, 4.0, 5.8, SURFACE_IDS.WET_TARMAC);
  }

  private insertCell(x: number, z: number, segIdx: number): void {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        const key = `${cx + dx},${cz + dz}`;
        let list = this.spatialGrid.get(key);
        if (!list) {
          list = [];
          this.spatialGrid.set(key, list);
        }
        list.push(segIdx);
      }
    }
  }

  getSectorAtS(s: number): SectorDefinition {
    const cs = wrapS(s);
    for (const sec of STAGE_SECTORS) {
      if (cs >= sec.startS && cs <= sec.endS) return sec;
    }
    return STAGE_SECTORS[STAGE_SECTORS.length - 1];
  }

  getPointAtS(s: number, out = new THREE.Vector3()): THREE.Vector3 {
    return this.mainCurve.getPointAt(wrapS(s), out);
  }

  getYawAtS(s: number): number {
    const t = this.mainCurve.getTangentAt(wrapS(s));
    return Math.atan2(t.x, t.z);
  }

  /**
   * Smooth segment-projected spatial query with genuine IN-CAMBER corner banking
   * and seamless s=0.999 -> s=0.000 wrap interpolation across Start/Finish.
   */
  query(x: number, z: number): TrackQueryResult {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    const bucket = this.spatialGrid.get(`${cx},${cz}`);

    let bestDistSq = Infinity;
    let bestSegIdx = -1;
    let bestT = 0;

    const evalSeg = (segIdx: number): void => {
      const seg = this.segments[segIdx];
      const a = this.samples[seg.a];
      const b = this.samples[seg.b];
      const abx = b.x - a.x;
      const abz = b.z - a.z;
      const lenSq = abx * abx + abz * abz;
      const t = lenSq > 1e-6 ? THREE.MathUtils.clamp(((x - a.x) * abx + (z - a.z) * abz) / lenSq, 0, 1) : 0;
      const dx = x - (a.x + abx * t);
      const dz = z - (a.z + abz * t);
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestSegIdx = segIdx;
        bestT = t;
      }
    };

    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        evalSeg(bucket[i]);
      }
    }

    if (bestSegIdx < 0) {
      for (let i = 0; i < this.segments.length; i++) {
        evalSeg(i);
      }
    }

    if (bestSegIdx < 0) {
      return {
        distance: 999,
        roadY: this.estimateMacroHeight(x, z),
        halfWidth: 7.0,
        s: 0,
        surfaceId: SURFACE_IDS.DEEP_POWDER,
        branchId: 0,
        isOutsideCurve: 0,
      };
    }

    const seg = this.segments[bestSegIdx];
    const a = this.samples[seg.a];
    const b = this.samples[seg.b];
    const nearest = bestT < 0.5 ? a : b;
    const dist = Math.sqrt(bestDistSq);

    // Proper inward corner banking (camber):
    // n = (-tz, tx) points toward the INSIDE of a right turn (crossY > 0 -> bankAngle > 0),
    // so negating signedLat raises the OUTSIDE edge and drops the INSIDE edge!
    const px = a.x + (b.x - a.x) * bestT;
    const pz = a.z + (b.z - a.z) * bestT;
    const nx = -a.tz;
    const nz = a.tx;
    const signedLat = (x - px) * nx + (z - pz) * nz;
    const bankAngle = a.bankRad + (b.bankRad - a.bankRad) * bestT;
    const hw = a.width + (b.width - a.width) * bestT;
    const clampedLat = THREE.MathUtils.clamp(signedLat, -hw * 1.15, hw * 1.15);
    const bankOffsetY = -clampedLat * Math.sin(bankAngle);

    // Wrap-safe interpolation of progress s across the Start/Finish seam (e.g. 0.998 -> 0.000)
    let ds = b.s - a.s;
    if (ds < -0.5) ds += 1.0;
    else if (ds > 0.5) ds -= 1.0;
    const sInterp = wrapS(a.s + ds * bestT);

    return {
      distance: dist,
      roadY: a.y + (b.y - a.y) * bestT + bankOffsetY,
      halfWidth: hw,
      s: sInterp,
      surfaceId: nearest.surfaceId,
      branchId: nearest.branchId,
      isOutsideCurve: THREE.MathUtils.clamp(-Math.sign(bankAngle) * (signedLat / Math.max(1, hw)), 0, 1),
    };
  }

  estimateMacroHeight(x: number, z: number): number {
    // Bowl-shaped alpine valley: low frozen lake to the south (+Z), higher ridge to the north (-Z)
    const ridgeY = THREE.MathUtils.clamp((-z + 200) / 700, 0, 1) * 78 - 32;
    const radial = Math.hypot(x, z);
    const rimRise = Math.max(0, radial - 780) * 0.08;
    return ridgeY + rimRise;
  }
}
