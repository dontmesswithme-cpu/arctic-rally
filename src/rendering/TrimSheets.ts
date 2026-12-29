import * as THREE from 'three';

export interface TrimSheetSet {
  streetMat: THREE.MeshStandardMaterial;
  tunnelMat: THREE.MeshStandardMaterial;
  townMat: THREE.MeshStandardMaterial;
  dispose(): void;
}

export interface TrimSheetReport {
  sheetsCreated: number;
  texturesCreated: number;
  materialsConsolidated: number;
  uvBandsRemapped: number;
}

/**
 * Generates a paired Albedo + ORM (R=AO, G=Roughness, B=Metalness) + Normal DataTexture trio
 * for a horizontal PBR trim sheet (512×512 procedural master, upgradeable to 2048×2048 KTX2).
 */
function createTrimCanvasPair(
  size: number,
  drawFn: (
    albedo: CanvasRenderingContext2D,
    orm: CanvasRenderingContext2D,
    heightData: Float32Array,
  ) => void,
): {
  albedoTex: THREE.CanvasTexture;
  ormTex: THREE.CanvasTexture;
  normalTex: THREE.DataTexture;
} {
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;

  const ormCanvas = document.createElement('canvas');
  ormCanvas.width = size;
  ormCanvas.height = size;
  const oCtx = ormCanvas.getContext('2d')!;

  const heightData = new Float32Array(size * size);
  drawFn(aCtx, oCtx, heightData);

  // Derive tangent-space normal map from procedural heightfield
  const normalBytes = new Uint8Array(size * size * 4);
  const strength = 2.6;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heightData[y * size + xp] - heightData[y * size + xm]) * strength;
      const dy = (heightData[yp * size + x] - heightData[ym * size + x]) * strength;
      const invLen = 1.0 / Math.hypot(dx, dy, 1.0);
      const idx = (y * size + x) * 4;
      normalBytes[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      normalBytes[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      normalBytes[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      normalBytes[idx + 3] = 255;
    }
  }

  const albedoTex = new THREE.CanvasTexture(albedoCanvas);
  albedoTex.colorSpace = THREE.SRGBColorSpace;
  albedoTex.wrapS = THREE.RepeatWrapping;
  albedoTex.wrapT = THREE.ClampToEdgeWrapping;
  albedoTex.anisotropy = 16;

  const ormTex = new THREE.CanvasTexture(ormCanvas);
  ormTex.colorSpace = THREE.NoColorSpace;
  ormTex.wrapS = THREE.RepeatWrapping;
  ormTex.wrapT = THREE.ClampToEdgeWrapping;

  const normalTex = new THREE.DataTexture(normalBytes, size, size, THREE.RGBAFormat);
  normalTex.colorSpace = THREE.NoColorSpace;
  normalTex.wrapS = THREE.RepeatWrapping;
  normalTex.wrapT = THREE.ClampToEdgeWrapping;
  normalTex.magFilter = THREE.LinearFilter;
  normalTex.minFilter = THREE.LinearMipmapLinearFilter;
  normalTex.generateMipmaps = true;
  normalTex.needsUpdate = true;

  return { albedoTex, ormTex, normalTex };
}

/** Remaps a geometry's primary UV V-coordinate into a specific horizontal trim band [vMin, vMax]. */
export function remapGeometryUVBand(
  geo: THREE.BufferGeometry,
  vMin: number,
  vMax: number,
  uRepeat = 1.0,
): THREE.BufferGeometry {
  const uv = geo.attributes.uv as THREE.BufferAttribute | undefined;
  if (!uv) return geo;
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i) * uRepeat;
    const v = vMin + uv.getY(i) * (vMax - vMin);
    uv.setXY(i, u, v);
  }
  uv.needsUpdate = true;
  return geo;
}

/**
 * Phase 3 Step 9: Three master shared PBR trim sheets (albedo + packed ORM + normal).
 * 1) Street & Road Trim Sheet (snow-encrusted guardrails, orange drift fences, hazard strips)
 * 2) Tunnel & Concrete Trim Sheet (blasted alpine rock bands, poured concrete, warning chevrons)
 * 3) Industrial Town & Greeble Trim Sheet (corrugated siding, shuttered windows, HVAC louvres, steel)
 */
export function createSharedTrimSheets(): TrimSheetSet {
  const size = 512;
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  // 1. Street & Road Trim Sheet
  // v [0.00..0.50]: weathered concrete Jersey barrier + slush grime
  // v [0.50..1.00]: high-vis orange slatted snow fence
  const street = createTrimCanvasPair(size, (a, o, h) => {
    // Concrete barrier band
    a.fillStyle = '#7c8798';
    a.fillRect(0, size * 0.5, size, size * 0.5);
    o.fillStyle = 'rgb(215, 224, 18)'; // high roughness, low metal
    o.fillRect(0, size * 0.5, size, size * 0.5);

    // Subtle slush & wear stripes near bottom
    a.fillStyle = 'rgba(42, 52, 66, 0.35)';
    a.fillRect(0, size * 0.88, size, size * 0.12);

    // Expansion seams
    a.fillStyle = 'rgba(30, 38, 48, 0.45)';
    for (let x = 0; x < size; x += 64) {
      a.fillRect(x, size * 0.5, 4, size * 0.5);
    }

    // Orange snow fence band (top half of canvas -> v 0.5..1.0)
    a.fillStyle = '#3b2c1d';
    a.fillRect(0, 0, size, size * 0.5);
    o.fillStyle = 'rgb(190, 205, 10)';
    o.fillRect(0, 0, size, size * 0.5);
    a.fillStyle = '#d97706';
    for (let x = 0; x < size; x += 32) {
      a.fillRect(x + 4, 10, 20, size * 0.5 - 20);
      for (let y = 0; y < size * 0.5; y++) {
        for (let dx = 4; dx < 24 && x + dx < size; dx++) {
          h[(size - 1 - y) * size + (x + dx)] = 0.75;
        }
      }
    }
    // Horizontal cross rails
    a.fillStyle = '#9a5410';
    a.fillRect(0, size * 0.12, size, 12);
    a.fillRect(0, size * 0.36, size, 12);

    // Concrete micro height ribbing
    for (let y = size * 0.5; y < size; y++) {
      const row = size - 1 - y;
      for (let x = 0; x < size; x++) {
        const rib = ((x % 64) < 4) ? 0.1 : 0.55 + Math.sin(x * 0.18 + y * 0.11) * 0.12;
        h[row * size + x] = rib;
      }
    }
  });
  track(street.albedoTex);
  track(street.ormTex);
  track(street.normalTex);

  // 2. Tunnel & Concrete Trim Sheet
  // v [0.00..0.55]: blasted alpine dark rock bands + warning chevrons
  // v [0.55..1.00]: poured concrete avalanche shed roof liner + steel ribs
  const tunnel = createTrimCanvasPair(size, (a, o, h) => {
    // Concrete roof band (canvas top half -> v 0.55..1.0)
    a.fillStyle = '#64748b';
    a.fillRect(0, 0, size, size * 0.45);
    o.fillStyle = 'rgb(210, 208, 28)';
    o.fillRect(0, 0, size, size * 0.45);
    a.fillStyle = '#475569';
    for (let x = 0; x < size; x += 64) {
      a.fillRect(x, 0, 10, size * 0.45);
    }

    // Blasted rock interior band (canvas lower 0.55 -> v 0..0.55)
    a.fillStyle = '#3b4250';
    a.fillRect(0, size * 0.45, size, size * 0.55);
    o.fillStyle = 'rgb(185, 232, 12)';
    o.fillRect(0, size * 0.45, size, size * 0.55);
    for (let y = Math.floor(size * 0.45); y < size; y += 22) {
      const shade = 48 + ((y * 7) % 24);
      a.fillStyle = `rgb(${shade}, ${shade + 7}, ${shade + 18})`;
      a.fillRect(0, y, size, 18);
    }

    // Hazard chevron stripe near tunnel mouth base
    const cy = Math.floor(size * 0.88);
    for (let x = -size; x < size * 2; x += 36) {
      a.fillStyle = (Math.floor(x / 36) & 1) === 0 ? '#eab308' : '#1e293b';
      a.beginPath();
      a.moveTo(x, cy);
      a.lineTo(x + 22, cy);
      a.lineTo(x + 4, size);
      a.lineTo(x - 18, size);
      a.closePath();
      a.fill();
    }

    for (let y = 0; y < size; y++) {
      const row = size - 1 - y;
      const isRoof = y < size * 0.45;
      for (let x = 0; x < size; x++) {
        if (isRoof) {
          h[row * size + x] = (x % 64) < 10 ? 0.85 : 0.45;
        } else {
          h[row * size + x] =
            0.5 + Math.sin(x * 0.09 + y * 0.14) * 0.25 + Math.cos(x * 0.21 - y * 0.08) * 0.15;
        }
      }
    }
  });
  track(tunnel.albedoTex);
  track(tunnel.ormTex);
  track(tunnel.normalTex);

  // 3. Industrial Town & Greeble Trim Sheet
  // v [0.00..0.50] (canvas y 0.50..1.00): corrugated slate siding + shuttered windows
  // v [0.50..0.72] (canvas y 0.28..0.50): weathered timber/rust industrial facade
  // v [0.72..0.88] (canvas y 0.12..0.28): HVAC louvres, vents & hazard plates
  // v [0.88..1.00] (canvas y 0.00..0.12): galvanized dark industrial steel (poles)
  const town = createTrimCanvasPair(size, (a, o, h) => {
    // Pole steel (canvas y 0..0.12)
    a.fillStyle = '#1e293b';
    a.fillRect(0, 0, size, size * 0.12);
    o.fillStyle = 'rgb(200, 130, 185)'; // metallic
    o.fillRect(0, 0, size, size * 0.12);

    // HVAC louvres & vents (canvas y 0.12..0.28)
    a.fillStyle = '#334155';
    a.fillRect(0, size * 0.12, size, size * 0.16);
    o.fillStyle = 'rgb(195, 148, 140)';
    o.fillRect(0, size * 0.12, size, size * 0.16);
    a.fillStyle = '#0f172a';
    for (let y = Math.floor(size * 0.14); y < size * 0.26; y += 8) {
      a.fillRect(10, y, size * 0.45, 4);
    }
    a.fillStyle = '#f59e0b';
    a.fillRect(size * 0.62, size * 0.16, 48, 14);

    // Weathered timber/rust accent facade (canvas y 0.28..0.50)
    a.fillStyle = '#7c3f1d';
    a.fillRect(0, size * 0.28, size, size * 0.22);
    o.fillStyle = 'rgb(210, 215, 25)';
    o.fillRect(0, size * 0.28, size, size * 0.22);
    a.fillStyle = '#5c2d13';
    for (let x = 0; x < size; x += 24) {
      a.fillRect(x, size * 0.28, 3, size * 0.22);
    }

    // Corrugated siding + warm lit/shuttered windows (canvas y 0.50..1.00)
    a.fillStyle = '#475569';
    a.fillRect(0, size * 0.5, size, size * 0.5);
    o.fillStyle = 'rgb(220, 200, 58)';
    o.fillRect(0, size * 0.5, size, size * 0.5);
    for (let x = 0; x < size; x += 16) {
      a.fillStyle = (x / 16) % 2 === 0 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.08)';
      a.fillRect(x, size * 0.5, 8, size * 0.5);
    }
    for (let wy = Math.floor(size * 0.56); wy < size * 0.92; wy += 56) {
      for (let wx = 22; wx < size - 24; wx += 64) {
        const lit = ((wx + wy * 3) % 5) === 0;
        a.fillStyle = lit ? '#e5b869' : '#1e293b';
        a.fillRect(wx, wy, 26, 32);
        a.strokeStyle = '#94a3b8';
        a.lineWidth = 2;
        a.strokeRect(wx, wy, 26, 32);
      }
    }

    for (let y = 0; y < size; y++) {
      const row = size - 1 - y;
      for (let x = 0; x < size; x++) {
        if (y >= size * 0.5) {
          h[row * size + x] = 0.5 + Math.sin(x * 0.39) * 0.35;
        } else if (y >= size * 0.12 && y < size * 0.28) {
          h[row * size + x] = (y % 8) < 4 ? 0.2 : 0.78;
        } else {
          h[row * size + x] = 0.5 + Math.sin(x * 0.26) * 0.12;
        }
      }
    }
  });
  track(town.albedoTex);
  track(town.ormTex);
  track(town.normalTex);

  const streetMat = track(
    new THREE.MeshStandardMaterial({
      name: 'Trim_Street',
      map: street.albedoTex,
      normalMap: street.normalTex,
      normalScale: new THREE.Vector2(0.75, 0.75),
      aoMap: street.ormTex,
      roughnessMap: street.ormTex,
      metalnessMap: street.ormTex,
      aoMapIntensity: 0.55,
      roughness: 1.0,
      metalness: 1.0,
    }),
  );

  const tunnelMat = track(
    new THREE.MeshStandardMaterial({
      name: 'Trim_Tunnel',
      map: tunnel.albedoTex,
      normalMap: tunnel.normalTex,
      normalScale: new THREE.Vector2(0.95, 0.95),
      aoMap: tunnel.ormTex,
      roughnessMap: tunnel.ormTex,
      metalnessMap: tunnel.ormTex,
      aoMapIntensity: 0.65,
      roughness: 1.0,
      metalness: 1.0,
      side: THREE.DoubleSide,
    }),
  );

  const townMat = track(
    new THREE.MeshStandardMaterial({
      name: 'Trim_Town',
      map: town.albedoTex,
      normalMap: town.normalTex,
      normalScale: new THREE.Vector2(0.7, 0.7),
      aoMap: town.ormTex,
      roughnessMap: town.ormTex,
      metalnessMap: town.ormTex,
      aoMapIntensity: 0.6,
      roughness: 1.0,
      metalness: 1.0,
    }),
  );

  return {
    streetMat,
    tunnelMat,
    townMat,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}
