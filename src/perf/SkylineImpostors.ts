import * as THREE from 'three';

export interface SkylineImpostorReport {
  originalSkirtTris: number;
  impostorTris: number;
  trisSaved: number;
  billboardCards: number;
  dispose(): void;
}

/**
 * Generates an offscreen-baked alpine ridge + distant conifer skyline texture
 * tinted for evening twilight fog matching EveningHDRI (#3b4e68 horizon).
 */
function bakeRidgeSilhouetteTexture(): THREE.CanvasTexture {
  const w = 512;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.CanvasTexture(canvas);
    return fallback;
  }

  ctx.clearRect(0, 0, w, h);

  // Build crisp jagged alpine mountain ridge profile (seamlessly tileable horizontally)
  const ridgeY = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const t = (x / w) * Math.PI * 2;
    const hNorm =
      0.42 +
      Math.sin(t * 2.0 + 0.3) * 0.16 +
      Math.sin(t * 5.0 - 1.1) * 0.11 +
      Math.sin(t * 11.0 + 0.7) * 0.065 +
      Math.abs(Math.cos(t * 17.0)) * 0.045;
    ridgeY[x] = h * (1.0 - Math.min(0.92, Math.max(0.2, hNorm)));
  }

  // Main twilight slate-blue mountain body gradient
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0.0, 'rgba(148, 174, 204, 1.0)'); // frosted snow-capped peak rim
  grad.addColorStop(0.32, 'rgba(92, 118, 148, 1.0)'); // cool twilight face
  grad.addColorStop(0.75, 'rgba(59, 78, 104, 1.0)'); // matches EveningHDRI fog (#3b4e68)
  grad.addColorStop(1.0, 'rgba(46, 63, 86, 1.0)');

  ctx.beginPath();
  ctx.moveTo(0, h);
  for (let x = 0; x < w; x++) ctx.lineTo(x, ridgeY[x]);
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // Subtle sunlit amber-rose snow edge highlight along peak ridges
  ctx.strokeStyle = 'rgba(226, 204, 192, 0.55)';
  ctx.lineWidth = 2.0;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    if (x === 0) ctx.moveTo(x, ridgeY[x]);
    else ctx.lineTo(x, ridgeY[x]);
  }
  ctx.stroke();

  // Distant dark conifer silhouette band near lower skirt edge
  ctx.fillStyle = 'rgba(38, 52, 70, 0.85)';
  ctx.beginPath();
  ctx.moveTo(0, h);
  for (let x = 0; x < w; x += 2) {
    const t = (x / w) * Math.PI * 2;
    const pineH = 14 + Math.abs(Math.sin(t * 48.0)) * 10 + (x % 4 === 0 ? 5 : 0);
    ctx.lineTo(x, h - pineH);
  }
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Phase 3 Step 5: Skyline Billboard Impostors.
 * Replaces the heavy 1,536-triangle PBR-shaded OuterMountainSkirt with:
 * 1) A lightweight unlit fog-blended horizon safety collar (96 tris, zero PBR/IBL shading).
 * 2) A single-draw cylindrical alpha-cutout alpine ridge impostor ring (24 quads = 48 tris,
 *    baked twilight peak silhouette + distant conifer band).
 * Keeps total skyline draw calls minimal while eliminating ~90% of distant triangles and PBR cost.
 */
export function buildSkylineImpostors(populatedGroup: THREE.Group | null): SkylineImpostorReport {
  const disposables: Array<{ dispose(): void }> = [];
  const report: SkylineImpostorReport = {
    originalSkirtTris: 0,
    impostorTris: 0,
    trisSaved: 0,
    billboardCards: 0,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };

  if (!populatedGroup) return report;

  const oldSkirt = populatedGroup.getObjectByName('OuterMountainSkirt');
  if (oldSkirt instanceof THREE.Mesh) {
    const idx = oldSkirt.geometry.index;
    report.originalSkirtTris = idx
      ? idx.count / 3
      : (oldSkirt.geometry.attributes.position?.count ?? 0) / 3;
    oldSkirt.removeFromParent();
  }

  // 1. Minimal unlit horizon floor collar (48 segments × 1 ring = 96 tris, fog-blended MeshBasicMaterial)
  const collarSegs = 48;
  const collarVerts: number[] = [];
  const collarIdx: number[] = [];
  for (let ir = 0; ir <= 1; ir++) {
    const rt = ir;
    const rxScale = THREE.MathUtils.lerp(2480, 5600, rt);
    const rzScale = THREE.MathUtils.lerp(1320, 3600, rt);
    for (let ia = 0; ia <= collarSegs; ia++) {
      const a = ia === collarSegs ? 0 : (ia / collarSegs) * Math.PI * 2;
      const rx = Math.cos(a) * rxScale;
      const rz = Math.sin(a) * rzScale;
      const baseMacro = -280 + THREE.MathUtils.clamp(-rx / 2600, -0.5, 1.0) * 260;
      const ry = baseMacro - (1 - rt) * 220;
      collarVerts.push(rx, ry, rz);
    }
  }
  const stride = collarSegs + 1;
  for (let ia = 0; ia < collarSegs; ia++) {
    const a = ia;
    const b = a + 1;
    const c = a + stride;
    const d = c + 1;
    collarIdx.push(a, b, c, b, d, c);
  }
  const collarGeo = new THREE.BufferGeometry();
  collarGeo.setAttribute('position', new THREE.Float32BufferAttribute(collarVerts, 3));
  collarGeo.setIndex(collarIdx);
  collarGeo.computeBoundingBox();
  collarGeo.computeBoundingSphere();
  disposables.push(collarGeo);

  const collarMat = new THREE.MeshBasicMaterial({
    color: 0x3b4e68,
    side: THREE.DoubleSide,
    fog: true,
  });
  disposables.push(collarMat);

  const collarMesh = new THREE.Mesh(collarGeo, collarMat);
  collarMesh.name = 'OuterMountainSkirt'; // Preserves always-visible PVS rule in SectorOcclusion
  collarMesh.frustumCulled = false;
  populatedGroup.add(collarMesh);

  // 2. Cylindrical-locked alpine skyline billboard impostor ring (24 quads = 48 tris, 1 draw call)
  const cardCount = 24;
  const ridgeTex = bakeRidgeSilhouetteTexture();
  disposables.push(ridgeTex);

  const cardGeo = new THREE.CylinderGeometry(1.0, 1.0, 1.0, cardCount, 1, true);
  // Scale elliptical XZ horizon perimeter around the 5.0 km stage
  const posAttr = cardGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i) * 4100;
    const z = posAttr.getZ(i) * 2750;
    const y = posAttr.getY(i) * 860 + 10;
    posAttr.setXYZ(i, x, y, z);
  }
  posAttr.needsUpdate = true;
  // Tile ridge silhouette 4× around the horizon
  const uvAttr = cardGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < uvAttr.count; i++) {
    uvAttr.setX(i, uvAttr.getX(i) * 4.0);
  }
  uvAttr.needsUpdate = true;
  cardGeo.computeBoundingBox();
  cardGeo.computeBoundingSphere();
  disposables.push(cardGeo);

  const cardMat = new THREE.MeshBasicMaterial({
    map: ridgeTex,
    alphaTest: 0.4,
    side: THREE.BackSide,
    fog: true,
    transparent: false,
  });
  disposables.push(cardMat);

  const impostorRing = new THREE.Mesh(cardGeo, cardMat);
  impostorRing.name = 'OuterMountainSkirt_Impostors';
  impostorRing.frustumCulled = false;
  populatedGroup.add(impostorRing);

  const collarTris = collarIdx.length / 3;
  const ringTris = (cardGeo.index?.count ?? 0) / 3;
  report.billboardCards = cardCount;
  report.impostorTris = collarTris + ringTris;
  report.trisSaved = Math.max(0, report.originalSkirtTris - report.impostorTris);

  console.log('[SkylineImpostors]', {
    originalSkirtTris: report.originalSkirtTris,
    impostorTris: report.impostorTris,
    trisSaved: report.trisSaved,
    billboardCards: report.billboardCards,
  });

  return report;
}
