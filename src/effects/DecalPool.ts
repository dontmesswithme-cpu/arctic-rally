import * as THREE from 'three';
import type { ImpactMaterial } from '@physics/JoltManager';

const MAX_SCRAPES = 64;
const MAX_GOUGES = 48;
const MAX_SKIDS = 128;

function makeScrapeTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 128);
  // Dark metallic/charred horizontal scrape streaks fading softly at borders
  for (let i = 0; i < 18; i++) {
    const y = 34 + Math.random() * 60;
    const x0 = 10 + Math.random() * 28;
    const x1 = 92 + Math.random() * 28;
    const h = 1.5 + Math.random() * 4.5;
    const g = ctx.createLinearGradient(x0, y, x1, y);
    g.addColorStop(0, 'rgba(18,16,15,0)');
    g.addColorStop(0.25, `rgba(22,19,17,${(0.45 + Math.random() * 0.4).toFixed(2)})`);
    g.addColorStop(0.75, `rgba(45,42,38,${(0.35 + Math.random() * 0.35).toFixed(2)})`);
    g.addColorStop(1, 'rgba(18,16,15,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x0, y - h * 0.5, x1 - x0, h);
  }
  const rad = ctx.createRadialGradient(64, 64, 12, 64, 64, 54);
  rad.addColorStop(0, 'rgba(15,14,13,0.48)');
  rad.addColorStop(1, 'rgba(15,14,13,0)');
  ctx.fillStyle = rad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeGougeTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 128);
  const rad = ctx.createRadialGradient(64, 64, 8, 64, 64, 48);
  rad.addColorStop(0, 'rgba(160,112,68,0.88)');
  rad.addColorStop(0.55, 'rgba(92,56,30,0.62)');
  rad.addColorStop(1, 'rgba(35,20,10,0)');
  ctx.fillStyle = rad;
  ctx.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 12; i++) {
    ctx.fillStyle = `rgba(205,156,102,${(0.35 + Math.random() * 0.3).toFixed(2)})`;
    ctx.fillRect(28 + Math.random() * 44, 42 + Math.random() * 44, 16 + Math.random() * 24, 2 + Math.random() * 3);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeSkidTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 64, 128);
  // Twin tire tread grooves fading along segment length
  const g = ctx.createLinearGradient(0, 0, 0, 128);
  g.addColorStop(0, 'rgba(14,16,20,0)');
  g.addColorStop(0.18, 'rgba(14,16,20,0.68)');
  g.addColorStop(0.82, 'rgba(14,16,20,0.68)');
  g.addColorStop(1, 'rgba(14,16,20,0)');
  ctx.fillStyle = g;
  ctx.fillRect(8, 0, 14, 128);
  ctx.fillRect(26, 0, 12, 128);
  ctx.fillRect(42, 0, 14, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const tmpBasisX = new THREE.Vector3();
const tmpBasisY = new THREE.Vector3();
const tmpBasisZ = new THREE.Vector3();
const tmpBasisMat = new THREE.Matrix4();
const tmpScale = new THREE.Vector3();
const tmpPos = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpMat = new THREE.Matrix4();
const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Zero-GC Procedural Projected World Decal Pool (no Blender assets needed).
 * Renders at most 3 instanced draw calls total (0 when empty):
 * - Concrete / metal scorch & scrape marks on tunnel walls, barriers & buildings
 * - Wood bark gouges on hit trees
 * - Persistent tire rubber / slush skid marks on wet tarmac & concrete
 */
export class DecalPool {
  private readonly quadGeo: THREE.PlaneGeometry;
  private readonly scrapeMesh: THREE.InstancedMesh;
  private readonly gougeMesh: THREE.InstancedMesh;
  private readonly skidMesh: THREE.InstancedMesh;
  private readonly textures: THREE.CanvasTexture[] = [];
  private readonly materials: THREE.MeshBasicMaterial[] = [];

  private scrapeCursor = 0;
  private gougeCursor = 0;
  private skidCursor = 0;

  constructor(scene: THREE.Scene) {
    this.quadGeo = new THREE.PlaneGeometry(1, 1);

    const scrapeTex = makeScrapeTexture();
    const gougeTex = makeGougeTexture();
    const skidTex = makeSkidTexture();
    this.textures.push(scrapeTex, gougeTex, skidTex);

    const mkMat = (map: THREE.CanvasTexture, opacity: number): THREE.MeshBasicMaterial => {
      const m = new THREE.MeshBasicMaterial({
        map,
        transparent: true,
        opacity,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
        side: THREE.DoubleSide,
      });
      this.materials.push(m);
      return m;
    };

    const mkPool = (mat: THREE.MeshBasicMaterial, max: number, name: string): THREE.InstancedMesh => {
      const im = new THREE.InstancedMesh(this.quadGeo, mat, max);
      im.name = name;
      im.count = 0;
      im.frustumCulled = false;
      im.renderOrder = 3;
      scene.add(im);
      return im;
    };

    this.scrapeMesh = mkPool(mkMat(scrapeTex, 0.85), MAX_SCRAPES, 'DecalPool_Scrapes');
    this.gougeMesh = mkPool(mkMat(gougeTex, 0.82), MAX_GOUGES, 'DecalPool_WoodGouges');
    this.skidMesh = mkPool(mkMat(skidTex, 0.62), MAX_SKIDS, 'DecalPool_SkidMarks');
  }

  private writeAlignedQuad(
    mesh: THREE.InstancedMesh,
    slot: number,
    maxCount: number,
    point: THREE.Vector3,
    normal: THREE.Vector3,
    dirHint: THREE.Vector3,
    width: number,
    height: number,
    offsetMeters: number,
  ): void {
    tmpBasisZ.copy(normal).normalize();
    // Choose stable tangent along dirHint (velocity or scrape direction)
    tmpBasisX.copy(dirHint);
    tmpBasisX.addScaledVector(tmpBasisZ, -tmpBasisX.dot(tmpBasisZ));
    if (tmpBasisX.lengthSq() < 0.0001) {
      tmpBasisX.crossVectors(WORLD_UP, tmpBasisZ);
      if (tmpBasisX.lengthSq() < 0.0001) tmpBasisX.set(1, 0, 0);
    }
    tmpBasisX.normalize();
    tmpBasisY.crossVectors(tmpBasisZ, tmpBasisX).normalize();

    tmpBasisMat.makeBasis(tmpBasisX, tmpBasisY, tmpBasisZ);
    tmpQuat.setFromRotationMatrix(tmpBasisMat);
    tmpPos.copy(point).addScaledVector(tmpBasisZ, offsetMeters);
    tmpScale.set(width, height, 1);
    tmpMat.compose(tmpPos, tmpQuat, tmpScale);

    mesh.setMatrixAt(slot, tmpMat);
    if (mesh.count < maxCount) mesh.count = Math.min(maxCount, slot + 1);
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** Stamps a wall scrape, scorch mark, or bark gouge flush onto the hit obstacle surface. */
  stampImpact(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    carVelocity: THREE.Vector3,
    strength: number,
    material: ImpactMaterial,
  ): void {
    if (material === 'snow') return;
    if (material === 'wood') {
      const slot = this.gougeCursor % MAX_GOUGES;
      this.gougeCursor++;
      const s = 0.42 + strength * 0.45;
      this.writeAlignedQuad(this.gougeMesh, slot, MAX_GOUGES, point, normal, WORLD_UP, s, s * 1.15, 0.035);
      return;
    }
    const slot = this.scrapeCursor % MAX_SCRAPES;
    this.scrapeCursor++;
    const w = 0.75 + strength * 1.15;
    const h = 0.34 + strength * 0.38;
    this.writeAlignedQuad(this.scrapeMesh, slot, MAX_SCRAPES, point, normal, carVelocity, w, h, 0.035);
  }

  /** Stamps a rubber/slush tire skid mark segment onto wet tarmac or concrete roads. */
  stampSkid(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    forwardDir: THREE.Vector3,
    length = 1.15,
    width = 0.36,
  ): void {
    // Skid texture tread & fade run along local Y (V), so pass a perpendicular right vector as X hint!
    const slot = this.skidCursor % MAX_SKIDS;
    this.skidCursor++;
    tmpBasisZ.copy(normal).normalize();
    tmpBasisY.copy(forwardDir);
    tmpBasisY.addScaledVector(tmpBasisZ, -tmpBasisY.dot(tmpBasisZ));
    if (tmpBasisY.lengthSq() < 0.0001) tmpBasisY.set(0, 0, 1);
    tmpBasisY.normalize();
    tmpBasisX.crossVectors(tmpBasisY, tmpBasisZ).normalize();
    tmpBasisMat.makeBasis(tmpBasisX, tmpBasisY, tmpBasisZ);
    tmpQuat.setFromRotationMatrix(tmpBasisMat);
    tmpPos.copy(point).addScaledVector(tmpBasisZ, 0.025);
    tmpScale.set(width, length, 1);
    tmpMat.compose(tmpPos, tmpQuat, tmpScale);
    this.skidMesh.setMatrixAt(slot, tmpMat);
    if (this.skidMesh.count < MAX_SKIDS) this.skidMesh.count = Math.min(MAX_SKIDS, slot + 1);
    this.skidMesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    this.scrapeMesh.count = 0;
    this.gougeMesh.count = 0;
    this.skidMesh.count = 0;
    this.scrapeCursor = 0;
    this.gougeCursor = 0;
    this.skidCursor = 0;
  }

  dispose(): void {
    this.scrapeMesh.removeFromParent();
    this.gougeMesh.removeFromParent();
    this.skidMesh.removeFromParent();
    this.quadGeo.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
  }
}
