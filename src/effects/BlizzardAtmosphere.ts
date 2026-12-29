import * as THREE from 'three';

export interface BlizzardAtmosphereController {
  /** Updates camera wrapping, wind, car speed streaking & headlights glow (zero CPU particle loops). */
  update(timeSec: number, cameraPos: THREE.Vector3, carVel: THREE.Vector3, carForward: THREE.Vector3): void;
  setEnabled(enabled: boolean): void;
  setDensity(ratio: number): void;
  dispose(): void;
}

const SNOW_COUNT = 3600;
const BOX_W = 36.0;
const BOX_H = 18.0;
const BOX_D = 36.0;

const BLIZZARD_VERT = /* glsl */ `
  attribute vec3 aSeed; // x=phase, y=size, z=driftSpeed

  uniform float uTime;
  uniform vec3 uCamPos;
  uniform vec3 uWind;
  uniform vec3 uCarVel;
  uniform float uEnabled;
  uniform float uPixelRatio;

  varying float vAlpha;
  varying float vDepthFade;

  void main() {
    if (uEnabled < 0.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      vAlpha = 0.0;
      vDepthFade = 0.0;
      return;
    }

    vec3 boxSize = vec3(${BOX_W.toFixed(1)}, ${BOX_H.toFixed(1)}, ${BOX_D.toFixed(1)});
    vec3 halfBox = boxSize * 0.5;

    // GPU modulo wrap inside a camera-centered 3D storm volume (zero CPU loop!)
    float fallSpeed = 2.6 + aSeed.z * 2.4;
    vec3 drift = vec3(
      uWind.x * uTime + sin(uTime * (0.9 + aSeed.z) + aSeed.x * 12.0) * 1.15,
      -fallSpeed * uTime,
      uWind.z * uTime + cos(uTime * (0.7 + aSeed.z) + aSeed.x * 9.0) * 1.15
    );

    vec3 rel = mod(position + drift - uCamPos + halfBox, boxSize) - halfBox;
    vec3 worldPos = uCamPos + rel;

    vec4 mvPos = viewMatrix * vec4(worldPos, 1.0);
    float dist = max(0.5, -mvPos.z);

    // Fade gently near lens & at storm volume outer edge
    float edgeFade = 1.0 - smoothstep(0.68, 1.0, max(abs(rel.x) / halfBox.x, abs(rel.z) / halfBox.z));
    float nearFade = smoothstep(0.8, 3.2, dist);
    vAlpha = nearFade * edgeFade * (0.42 + aSeed.z * 0.36);
    vDepthFade = 1.0 - smoothstep(4.0, 18.0, dist);

    // Larger soft foreground bokeh flakes + slight speed bloom
    float speedBoost = clamp(length(uCarVel) * 0.025, 0.0, 0.65);
    float basePx = (1.6 + aSeed.y * 3.8 + speedBoost * 1.4) * uPixelRatio;
    gl_PointSize = clamp(basePx * (11.0 / dist), 1.5, 16.0);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const BLIZZARD_FRAG = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  varying float vDepthFade;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r2 = dot(c, c);
    if (r2 > 0.25) discard;
    float soft = pow(max(0.0, 1.0 - r2 * 4.0), 1.65);
    float alpha = soft * vAlpha;
    if (alpha < 0.01) discard;
    // Slight warm/bright core for flakes closer to camera & lights
    vec3 col = mix(uColor, vec3(0.95, 0.98, 1.0), vDepthFade * 0.55);
    gl_FragColor = vec4(col, alpha);
  }
`;

/**
 * RDR2-style GPU-driven Blizzard / Falling Snow Curtain:
 * - Single draw call (1,400 camera-wrapping 3D soft flakes)
 * - Zero CPU per-particle updates
 * - Soft bokeh depth fade + gentle lateral mountain wind + speed energy boost
 */
export function createBlizzardAtmosphere(scene: THREE.Scene, pixelRatio = 1): BlizzardAtmosphereController {
  const positions = new Float32Array(SNOW_COUNT * 3);
  const seeds = new Float32Array(SNOW_COUNT * 3);

  let s = 918273;
  const rand = (): number => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };

  for (let i = 0; i < SNOW_COUNT; i++) {
    positions[i * 3] = (rand() - 0.5) * BOX_W;
    positions[i * 3 + 1] = (rand() - 0.5) * BOX_H;
    positions[i * 3 + 2] = (rand() - 0.5) * BOX_D;
    seeds[i * 3] = rand();
    seeds[i * 3 + 1] = rand();
    seeds[i * 3 + 2] = rand();
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 3));

  const uniforms = {
    uTime: { value: 0 },
    uCamPos: { value: new THREE.Vector3() },
    uWind: { value: new THREE.Vector3(3.6, 0, -1.8) },
    uCarVel: { value: new THREE.Vector3() },
    uEnabled: { value: 1.0 },
    uPixelRatio: { value: Math.min(3, Math.max(1, pixelRatio)) },
    uColor: { value: new THREE.Color(0xdbe8f8) },
  };

  const mat = new THREE.ShaderMaterial({
    vertexShader: BLIZZARD_VERT,
    fragmentShader: BLIZZARD_FRAG,
    uniforms,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });

  const points = new THREE.Points(geo, mat);
  points.name = 'BlizzardSnowCurtain';
  points.frustumCulled = false;
  points.renderOrder = 5;
  scene.add(points);

  return {
    update: (timeSec, cameraPos, carVel, _carForward) => {
      uniforms.uTime.value = timeSec;
      uniforms.uCamPos.value.copy(cameraPos);
      uniforms.uCarVel.value.copy(carVel);
    },
    setEnabled: (enabled) => {
      uniforms.uEnabled.value = enabled ? 1.0 : 0.0;
    },
    setDensity: (ratio) => {
      const clamped = Math.max(0, Math.min(1, ratio));
      geo.setDrawRange(0, Math.round(SNOW_COUNT * clamped));
    },
    dispose: () => {
      points.removeFromParent();
      geo.dispose();
      mat.dispose();
    },
  };
}
