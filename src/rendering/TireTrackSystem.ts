import * as THREE from 'three';
import { SURFACE_IDS } from '@world/SectorTypes';
import { ShaderUniformBus } from './ShaderUniformBus';
import type { RallyCar } from '@vehicle/RallyCar';

const RT_SIZE = 1024;
const WORLD_SPAN = 64.0; // 64 m x 64 m window centered on car (6.25 cm / texel)
const SNAP_STEP = WORLD_SPAN / RT_SIZE; // 0.0625 m
const FADE_FACTOR = 0.996;

// Pre-allocated scratch objects (zero hot-loop allocations)
const tmpWheelPos = new THREE.Vector3();
const tmpWheelQuat = new THREE.Quaternion();
const tmpCarVel = new THREE.Vector3();
const tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');

const SHIFT_FADE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const SHIFT_FADE_FRAG = /* glsl */ `
  uniform sampler2D uPrevTex;
  uniform vec2 uShiftUv;
  uniform float uFade;
  varying vec2 vUv;
  void main() {
    vec2 srcUv = vUv + uShiftUv;
    if (srcUv.x < 0.0 || srcUv.x > 1.0 || srcUv.y < 0.0 || srcUv.y > 1.0) {
      gl_FragColor = vec4(0.0);
      return;
    }
    vec4 prev = texture2D(uPrevTex, srcUv);
    gl_FragColor = vec4(prev.r * uFade, prev.g * uFade, 0.0, 1.0);
  }
`;

const STAMP_VERT = /* glsl */ `
  attribute vec2 aWheelPos;
  varying vec2 vLocalUv;
  void main() {
    vLocalUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const STAMP_FRAG = /* glsl */ `
  uniform float uDepth;
  uniform float uBerm;
  varying vec2 vLocalUv;
  void main() {
    // Profile across tire width (u): depressed rut in center (R), displaced snow berms on edges (G)
    float dx = abs(vLocalUv.x - 0.5) * 2.0; // 0 center, 1 edge
    float dy = abs(vLocalUv.y - 0.5) * 2.0; // 0 center, 1 ends
    float endFade = 1.0 - smoothstep(0.35, 1.0, dy);

    float rut = (1.0 - smoothstep(0.28, 0.68, dx)) * uDepth * endFade;
    float berm = smoothstep(0.45, 0.72, dx) * (1.0 - smoothstep(0.76, 1.0, dx)) * uBerm * endFade;
    gl_FragColor = vec4(rut, berm, 0.0, 1.0);
  }
`;

/**
 * Scrolling ping-pong world-space tire-track render target (Phase 2 Step 1):
 * - 1024x1024 over 64m x 64m (6.25 cm/texel), snapped to exact texel increments
 * - Ping-pong shift + melt fade (prevents WebGL2 simultaneous read/write hazard)
 * - 4 oriented wheel quads stamping depth (R) and displaced berm ridges (G)
 * - Shared terrain onBeforeCompile normal perturbation + cavity AO + compaction sheen
 */
export class TireTrackSystem {
  private rtA: THREE.WebGLRenderTarget;
  private rtB: THREE.WebGLRenderTarget;
  private activeIsA = true;

  private readonly shiftScene = new THREE.Scene();
  private readonly shiftCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly shiftMat: THREE.ShaderMaterial;

  private readonly stampScene = new THREE.Scene();
  private readonly stampCam = new THREE.OrthographicCamera(
    -WORLD_SPAN * 0.5,
    WORLD_SPAN * 0.5,
    WORLD_SPAN * 0.5,
    -WORLD_SPAN * 0.5,
    -10,
    10,
  );
  private readonly stampGeo: THREE.PlaneGeometry;
  private readonly stampMeshes: THREE.Mesh[] = [];
  private readonly stampMats: THREE.ShaderMaterial[] = [];

  private originX = 0;
  private originZ = 0;
  private initialized = false;

  // Shared uniforms injected into terrain materials (zero recompiles on toggle)
  readonly uniforms = {
    uTireTracksEnabled: ShaderUniformBus.uTireTracksEnabled,
    uTrackTex: { value: null as THREE.Texture | null },
    uTrackOrigin: { value: new THREE.Vector2(0, 0) },
    uTrackWorldSpan: { value: WORLD_SPAN },
    uTrackTexel: { value: 1 / RT_SIZE },
  };

  constructor() {
    const rtOpts: THREE.RenderTargetOptions = {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.rtA = new THREE.WebGLRenderTarget(RT_SIZE, RT_SIZE, rtOpts);
    this.rtB = new THREE.WebGLRenderTarget(RT_SIZE, RT_SIZE, rtOpts);
    this.uniforms.uTrackTex.value = this.rtA.texture;

    // Shift + fade fullscreen quad
    this.shiftMat = new THREE.ShaderMaterial({
      vertexShader: SHIFT_FADE_VERT,
      fragmentShader: SHIFT_FADE_FRAG,
      uniforms: {
        uPrevTex: { value: this.rtA.texture },
        uShiftUv: { value: new THREE.Vector2(0, 0) },
        uFade: { value: FADE_FACTOR },
      },
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.shiftMat);
    this.shiftScene.add(quad);

    // 4 oriented wheel stamp quads (max-blend accumulation so overlapping ruts stay crisp)
    this.stampGeo = new THREE.PlaneGeometry(0.58, 1.35);
    for (let i = 0; i < 4; i++) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: STAMP_VERT,
        fragmentShader: STAMP_FRAG,
        uniforms: {
          uDepth: { value: 0.0 },
          uBerm: { value: 0.0 },
        },
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
      });
      const mesh = new THREE.Mesh(this.stampGeo, mat);
      mesh.visible = false;
      this.stampScene.add(mesh);
      this.stampMeshes.push(mesh);
      this.stampMats.push(mat);
    }
  }

  /**
   * Attaches unified Phase 2 terrain shader hooks (zero recompiles on toggle):
   * - Step 1: Scrolling tire-track normal perturbation, rut AO, and compaction sheen
   * - Step 2: Per-surface tileable PBR roughness maps gated by uRoughnessEnabled (neutral 0.5 when OFF)
   */
  patchTerrainMaterial(
    mat: THREE.MeshStandardMaterial,
    roughnessDetailTex?: THREE.Texture,
    useVertexSurfaceAttr = true,
  ): void {
    mat.customProgramCacheKey = () =>
      roughnessDetailTex
        ? useVertexSurfaceAttr
          ? 'terrain_phase2_v2_attr'
          : 'terrain_phase2_v2_flat'
        : 'terrain_tire_tracks_v1';
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTireTracksEnabled = this.uniforms.uTireTracksEnabled;
      shader.uniforms.uRoughnessEnabled = ShaderUniformBus.uRoughnessEnabled;
      shader.uniforms.uTrackTex = this.uniforms.uTrackTex;
      shader.uniforms.uTrackOrigin = this.uniforms.uTrackOrigin;
      shader.uniforms.uTrackWorldSpan = this.uniforms.uTrackWorldSpan;
      shader.uniforms.uTrackTexel = this.uniforms.uTrackTexel;
      if (roughnessDetailTex) {
        shader.uniforms.uRoughDetailTex = { value: roughnessDetailTex };
      }

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vTrackWorldPos;
           ${useVertexSurfaceAttr && roughnessDetailTex ? 'attribute float aSurfaceKind; varying float vSurfaceKind;' : ''}`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
           vec4 trackWp = modelMatrix * vec4(transformed, 1.0);
           vTrackWorldPos = trackWp.xyz;
           ${useVertexSurfaceAttr && roughnessDetailTex ? 'vSurfaceKind = aSurfaceKind;' : ''}`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           uniform float uTireTracksEnabled;
           uniform float uRoughnessEnabled;
           uniform sampler2D uTrackTex;
           uniform vec2 uTrackOrigin;
           uniform float uTrackWorldSpan;
           uniform float uTrackTexel;
           ${roughnessDetailTex ? 'uniform sampler2D uRoughDetailTex;' : ''}
           ${useVertexSurfaceAttr && roughnessDetailTex ? 'varying float vSurfaceKind;' : ''}
           varying vec3 vTrackWorldPos;

           float sampleTrackHeight(vec2 uv) {
             vec2 t = texture2D(uTrackTex, uv).rg;
             return t.g * 0.65 - t.r * 1.0;
           }`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           float ttStrength = 0.0;
           float ttRut = 0.0;
           vec2 ttUv = (vTrackWorldPos.xz - uTrackOrigin) / uTrackWorldSpan + 0.5;
           if (uTireTracksEnabled > 0.5 && ttUv.x > 0.0 && ttUv.x < 1.0 && ttUv.y > 0.0 && ttUv.y < 1.0) {
             float edge = max(abs(ttUv.x - 0.5), abs(ttUv.y - 0.5));
             float fade = 1.0 - smoothstep(0.42, 0.50, edge);
             vec2 tSample = texture2D(uTrackTex, ttUv).rg;
             ttRut = tSample.r * fade;
             ttStrength = max(tSample.r, tSample.g) * fade;
             diffuseColor.rgb *= (1.0 - ttRut * 0.14);
             diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.86, 0.93, 1.06), ttRut * 0.45);
           }`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           ${
             roughnessDetailTex
               ? `vec3 rSample = texture2D(uRoughDetailTex, vTrackWorldPos.xz * 0.085).rgb;
                  ${
                    useVertexSurfaceAttr
                      ? `float iceW = clamp(1.0 - abs(vSurfaceKind - 1.0), 0.0, 1.0);
                         float tarmacW = clamp(vSurfaceKind - 1.0, 0.0, 1.0);
                         float mappedRough = mix(rSample.r, rSample.g, iceW);
                         mappedRough = mix(mappedRough, rSample.b, tarmacW);`
                      : `float mappedRough = rSample.r;`
                  }
                  roughnessFactor = mix(0.5, mappedRough, step(0.5, uRoughnessEnabled));`
               : `roughnessFactor = mix(0.5, roughnessFactor, step(0.5, uRoughnessEnabled));`
           }
           roughnessFactor = clamp(roughnessFactor - ttRut * 0.12, 0.05, 1.0);`,
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           if (uTireTracksEnabled > 0.5 && ttStrength > 0.002) {
             float hL = sampleTrackHeight(ttUv - vec2(uTrackTexel, 0.0));
             float hR = sampleTrackHeight(ttUv + vec2(uTrackTexel, 0.0));
             float hD = sampleTrackHeight(ttUv - vec2(0.0, uTrackTexel));
             float hU = sampleTrackHeight(ttUv + vec2(0.0, uTrackTexel));
             float edge = max(abs(ttUv.x - 0.5), abs(ttUv.y - 0.5));
             float fade = 1.0 - smoothstep(0.42, 0.50, edge);
             vec3 pertWorld = normalize(vec3((hL - hR) * 4.2 * fade, 1.0, (hD - hU) * 4.2 * fade));
             vec3 pertView = normalize((viewMatrix * vec4(pertWorld, 0.0)).xyz);
             normal = normalize(mix(normal, pertView, clamp(ttStrength * 0.85, 0.0, 0.85)));
           }`,
        );
    };
    mat.needsUpdate = true;
  }

  /** Executes ping-pong shift+fade and 4-wheel stamping strictly before main opaque pass. */
  update(renderer: THREE.WebGLRenderer, car: RallyCar): void {
    car.getWorldPosition(tmpWheelPos);
    const snappedX = Math.floor(tmpWheelPos.x / SNAP_STEP) * SNAP_STEP;
    const snappedZ = Math.floor(tmpWheelPos.z / SNAP_STEP) * SNAP_STEP;

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;

    if (!this.initialized) {
      this.originX = snappedX;
      this.originZ = snappedZ;
      renderer.setRenderTarget(this.rtA);
      renderer.clearColor();
      renderer.setRenderTarget(this.rtB);
      renderer.clearColor();
      renderer.setRenderTarget(prevTarget);
      this.initialized = true;
    }

    const dxTexels = Math.round((snappedX - this.originX) / SNAP_STEP);
    const dzTexels = Math.round((snappedZ - this.originZ) / SNAP_STEP);
    this.originX = snappedX;
    this.originZ = snappedZ;
    this.uniforms.uTrackOrigin.value.set(this.originX, this.originZ);

    const readRT = this.activeIsA ? this.rtA : this.rtB;
    const writeRT = this.activeIsA ? this.rtB : this.rtA;

    // 1. Ping-pong shift + fade pass
    this.shiftMat.uniforms.uPrevTex.value = readRT.texture;
    // PlaneGeometry Y maps to +Z? Note orthographic camera faces -Z, UV.y goes bottom->top matching -Z->+Z via flip below
    this.shiftMat.uniforms.uShiftUv.value.set(dxTexels / RT_SIZE, dzTexels / RT_SIZE);
    renderer.autoClear = false;
    renderer.setRenderTarget(writeRT);
    renderer.clearColor();
    renderer.render(this.shiftScene, this.shiftCam);

    // 2. Stamp grounded wheels on top of writeRT when effect is enabled
    if (this.uniforms.uTireTracksEnabled.value >= 0.5) {
      const vt = car.getTelemetry();
      car.getLinearVelocity(tmpCarVel);
      const speed = tmpCarVel.length();

      for (let i = 0; i < 4; i++) {
        const w = vt.wheels[i];
        const wg = car.rig.wheels[i];
        const mesh = this.stampMeshes[i];
        const mat = this.stampMats[i];

        const snowWeight =
          w.surfaceId === SURFACE_IDS.DEEP_POWDER
            ? 1.0
            : w.surfaceId === SURFACE_IDS.PACKED_SNOW
              ? 0.72
              : 0.0;

        if (w.grounded && snowWeight > 0.01 && speed > 0.3) {
          wg.getWorldPosition(tmpWheelPos);
          wg.getWorldQuaternion(tmpWheelQuat);
          tmpEuler.setFromQuaternion(tmpWheelQuat, 'YXZ');

          const lx = tmpWheelPos.x - this.originX;
          const lz = tmpWheelPos.z - this.originZ;
          mesh.position.set(lx, lz, 0);
          mesh.rotation.set(0, 0, -tmpEuler.y);
          const slipScale = 1.0 + Math.min(0.6, w.slipRatio * 0.4);
          mesh.scale.set(slipScale, Math.min(1.6, 0.7 + speed * 0.04), 1);

          mat.uniforms.uDepth.value = Math.min(1.0, snowWeight * (0.65 + w.suspensionCompression * 0.35));
          mat.uniforms.uBerm.value = Math.min(1.0, snowWeight * (0.55 + Math.min(0.45, w.slipRatio * 0.4)));
          mesh.visible = true;
        } else {
          mesh.visible = false;
        }
      }
      renderer.render(this.stampScene, this.stampCam);
    }

    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;

    this.activeIsA = !this.activeIsA;
    this.uniforms.uTrackTex.value = writeRT.texture;
  }

  dispose(): void {
    this.rtA.dispose();
    this.rtB.dispose();
    this.shiftMat.dispose();
    this.stampGeo.dispose();
    for (const m of this.stampMats) m.dispose();
  }
}
