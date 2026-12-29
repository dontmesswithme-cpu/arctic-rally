import * as THREE from 'three';
import { SURFACE_IDS } from '@world/SectorTypes';
import { ShaderUniformBus } from './ShaderUniformBus';
import type { RallyCar } from '@vehicle/RallyCar';
import type { LayeredSurfaceSet } from './LayeredSurfaceTextures';

const RT_SIZE = 2048;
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

  // Shared uniforms injected into terrain & road materials (zero recompiles on toggle)
  readonly uniforms = {
    uTireTracksEnabled: ShaderUniformBus.uTireTracksEnabled,
    uTrackTex: { value: null as THREE.Texture | null },
    uTrackOrigin: { value: new THREE.Vector2(0, 0) },
    uTrackWorldSpan: { value: WORLD_SPAN },
    uTrackTexel: { value: 1 / RT_SIZE },
    uSunDir: { value: new THREE.Vector3(0.58, 0.22, -0.78).normalize() },
  };

  private bermClipmapMesh: THREE.Mesh | null = null;
  private bermClipmapGeo: THREE.PlaneGeometry | null = null;
  private bermClipmapMat: THREE.ShaderMaterial | null = null;
  private bermSampleHeight: ((x: number, z: number) => number) | null = null;
  private bermSnapX = Number.NaN;
  private bermSnapZ = Number.NaN;
  private readonly bermSpan = 38.0;
  private readonly bermSegs = 112;

  setSunDirection(dir: THREE.Vector3): void {
    this.uniforms.uSunDir.value.copy(dir).normalize();
  }

  /**
   * WebGL2 Adaptive Snow Displacement Clipmap (RDR2 tessellation equivalent):
   * - 112x112 dense grid (~0.34 m spacing over 38 m x 38 m) snapped around the car
   * - Vertex shader reads uTrackTex and physically extrudes piled-up snow berms UP (+0.095 m)
   * - Discards untouched texels (zero Z-fighting with roadbed or terrain)
   */
  attachBermClipmap(scene: THREE.Scene, sampleHeight: (x: number, z: number) => number): void {
    if (this.bermClipmapMesh) return;
    this.bermSampleHeight = sampleHeight;

    const geo = new THREE.PlaneGeometry(this.bermSpan, this.bermSpan, this.bermSegs, this.bermSegs);
    geo.rotateX(-Math.PI / 2);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTireTracksEnabled: this.uniforms.uTireTracksEnabled,
        uTrackTex: this.uniforms.uTrackTex,
        uTrackOrigin: this.uniforms.uTrackOrigin,
        uTrackWorldSpan: this.uniforms.uTrackWorldSpan,
        uTrackTexel: this.uniforms.uTrackTexel,
        uSunDir: this.uniforms.uSunDir,
      },
      vertexShader: /* glsl */ `
        uniform sampler2D uTrackTex;
        uniform vec2 uTrackOrigin;
        uniform float uTrackWorldSpan;
        uniform float uTrackTexel;
        uniform float uTireTracksEnabled;
        varying float vBerm;
        varying float vRut;
        varying vec3 vWorldPos;
        varying vec3 vNormalW;

        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vec2 ttUv = (wp.xz - uTrackOrigin) / uTrackWorldSpan + 0.5;
          float inside = step(0.01, ttUv.x) * step(ttUv.x, 0.99) * step(0.01, ttUv.y) * step(ttUv.y, 0.99);
          vec2 t = (uTireTracksEnabled > 0.5 && inside > 0.5) ? texture2D(uTrackTex, ttUv).rg : vec2(0.0);
          float berm = t.g * inside;
          float rut = t.r * inside;

          // Physical 3D vertex extrusion: piled-up snow berms rise UP +0.095 m beside every tire rut!
          wp.y += berm * 0.095;

          float bL = texture2D(uTrackTex, ttUv - vec2(uTrackTexel, 0.0)).g;
          float bR = texture2D(uTrackTex, ttUv + vec2(uTrackTexel, 0.0)).g;
          float bD = texture2D(uTrackTex, ttUv - vec2(0.0, uTrackTexel)).g;
          float bU = texture2D(uTrackTex, ttUv + vec2(0.0, uTrackTexel)).g;
          vNormalW = normalize(vec3((bL - bR) * 4.2, 1.0, (bD - bU) * 4.2));
          vBerm = berm;
          vRut = rut;
          vWorldPos = wp.xyz;

          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSunDir;
        varying float vBerm;
        varying float vRut;
        varying vec3 vWorldPos;
        varying vec3 vNormalW;

        float bmHash(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }

        void main() {
          if (vBerm < 0.085) discard;
          float alpha = smoothstep(0.085, 0.28, vBerm);
          vec3 N = normalize(vNormalW);
          vec3 L = normalize(uSunDir);
          float ndl = max(0.0, dot(N, L));
          float wrap = max(0.0, (dot(N, L) + 0.42) / 1.42);
          float sp = step(0.990, bmHash(floor(vWorldPos.xz * 18.0)));
          vec3 shadowCol = vec3(0.42, 0.56, 0.74);
          vec3 litCol = vec3(0.92, 0.95, 0.99);
          vec3 col = mix(shadowCol, litCol, wrap * 0.85 + ndl * 0.15) + vec3(0.28, 0.34, 0.42) * sp;
          col *= (1.0 - smoothstep(0.15, 0.85, vRut) * 0.22);
          gl_FragColor = vec4(min(col, vec3(0.99)), alpha * 0.90);
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -6,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'SnowBermDisplacementClipmap';
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    scene.add(mesh);

    this.bermClipmapGeo = geo;
    this.bermClipmapMat = mat;
    this.bermClipmapMesh = mesh;
  }

  private syncBermClipmap(carX: number, carZ: number): void {
    if (!this.bermClipmapGeo || !this.bermClipmapMesh || !this.bermSampleHeight) return;
    const step = this.bermSpan / this.bermSegs;
    const sx = Math.floor(carX / step) * step;
    const sz = Math.floor(carZ / step) * step;
    if (sx === this.bermSnapX && sz === this.bermSnapZ) return;

    this.bermSnapX = sx;
    this.bermSnapZ = sz;
    this.bermClipmapMesh.position.set(sx, 0, sz);

    const pos = this.bermClipmapGeo.getAttribute('position') as THREE.BufferAttribute;
    const sampleH = this.bermSampleHeight;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i);
      const lz = pos.getZ(i);
      // Slight +0.056 m base hugs top of crowned RoadRibbon flush so extruded berms sit cleanly on road & snow
      pos.setY(i, sampleH(sx + lx, sz + lz) + 0.056);
    }
    pos.needsUpdate = true;
  }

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
   * Attaches unified Phase 2 + RDR2 terrain shader hooks (zero recompiles on toggle):
   * - Scrolling tire-track POM parallax, directional sun self-shadowing, normal perturbation, rut AO & glaze
   * - Rotated multi-scale layered PBR snow/ice/rock textures
   */
  patchTerrainMaterial(
    mat: THREE.MeshStandardMaterial,
    roughnessDetailTex?: THREE.Texture,
    useVertexSurfaceAttr = true,
    layered?: LayeredSurfaceSet,
  ): void {
    const cacheTag = layered ? 'layered_v4_pom' : 'proc_v3_pom';
    mat.customProgramCacheKey = () =>
      roughnessDetailTex
        ? useVertexSurfaceAttr
          ? `terrain_${cacheTag}_attr`
          : `terrain_${cacheTag}_flat`
        : `terrain_${cacheTag}_basic`;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTireTracksEnabled = this.uniforms.uTireTracksEnabled;
      shader.uniforms.uRoughnessEnabled = ShaderUniformBus.uRoughnessEnabled;
      shader.uniforms.uTrackTex = this.uniforms.uTrackTex;
      shader.uniforms.uTrackOrigin = this.uniforms.uTrackOrigin;
      shader.uniforms.uTrackWorldSpan = this.uniforms.uTrackWorldSpan;
      shader.uniforms.uTrackTexel = this.uniforms.uTrackTexel;
      shader.uniforms.uSunDir = this.uniforms.uSunDir;
      if (roughnessDetailTex) {
        shader.uniforms.uRoughDetailTex = { value: roughnessDetailTex };
      }
      if (layered) {
        shader.uniforms.uLyrSnowMacroAlb = { value: layered.snowMacroAlbedo };
        shader.uniforms.uLyrSnowMacroNRH = { value: layered.snowMacroNRH };
        shader.uniforms.uLyrSnowMicroNRH = { value: layered.snowMicroNRH };
        shader.uniforms.uLyrRockAlb = { value: layered.rockAlbedo };
        shader.uniforms.uLyrRockNRH = { value: layered.rockNRH };
        shader.uniforms.uLyrIceNRH = { value: layered.iceNRH };
      }

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vTrackWorldPos;
           varying vec3 vTrackWorldNormal;
           ${useVertexSurfaceAttr && roughnessDetailTex ? 'attribute float aSurfaceKind; varying float vSurfaceKind;' : ''}`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
           vec4 trackWp = modelMatrix * vec4(transformed, 1.0);
           vTrackWorldPos = trackWp.xyz;
           vTrackWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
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
           uniform vec3 uSunDir;
           ${roughnessDetailTex ? 'uniform sampler2D uRoughDetailTex;' : ''}
           ${
             layered
               ? `uniform sampler2D uLyrSnowMacroAlb;
                  uniform sampler2D uLyrSnowMacroNRH;
                  uniform sampler2D uLyrSnowMicroNRH;
                  uniform sampler2D uLyrRockAlb;
                  uniform sampler2D uLyrRockNRH;
                  uniform sampler2D uLyrIceNRH;`
               : ''
           }
           ${useVertexSurfaceAttr && roughnessDetailTex ? 'varying float vSurfaceKind;' : ''}
           varying vec3 vTrackWorldPos;
           varying vec3 vTrackWorldNormal;

           const mat2 LYR_ROT37 = mat2(0.7986, -0.6018, 0.6018, 0.7986);
           const mat2 LYR_ROT_M23 = mat2(0.9205, 0.3907, -0.3907, 0.9205);

           float heightBlendFactor(float hA, float hB, float blendMask, float sharpness) {
             float a = hA + (1.0 - blendMask);
             float b = hB + blendMask;
             float ma = max(a, b) - sharpness;
             float wA = max(a - ma, 0.0);
             float wB = max(b - ma, 0.0);
             return wB / max(wA + wB, 0.0001);
           }

           float sampleTrackHeight(vec2 uv) {
             vec2 t = texture2D(uTrackTex, uv).rg;
             return t.g * 0.65 - t.r * 1.0;
           }

           // 12-step Parallax Occlusion Mapping (POM) for ultra-crisp carved tire trenches in snow
           // uTrackTex.r stores depression depth (0 = untouched flat snow, 1 = deepest carved rut)
           vec2 ttPomUv(vec2 baseUv, vec3 worldPos) {
             vec3 vDir = normalize(cameraPosition - worldPos);
             vec2 stepUv = -vDir.xz * (0.0020 / max(0.28, vDir.y + 0.18));
             float layerDepth = 1.0 / 12.0;
             float curDepth = 0.0;
             vec2 curUv = baseUv;
             for (int i = 0; i < 12; i++) {
               float rutDepth = texture2D(uTrackTex, clamp(curUv, 0.002, 0.998)).r;
               if (curDepth >= rutDepth) break;
               curUv += stepUv;
               curDepth += layerDepth;
             }
             return clamp(curUv, 0.002, 0.998);
           }

           // 8-step directional sun self-shadow raymarch inside carved snow ruts
           float ttSunShadow(vec2 uv, float centerRut) {
             vec2 lStep = normalize(uSunDir.xz + vec2(0.0001)) * (uTrackTexel * 1.4);
             float occ = 0.0;
             for (int i = 1; i <= 8; i++) {
               vec2 s = texture2D(uTrackTex, clamp(uv + lStep * float(i), 0.002, 0.998)).rg;
               float ridge = s.g * 0.72 - s.r;
               float curH = -centerRut + float(i) * 0.05;
               occ = max(occ, ridge - curH);
             }
             return clamp(1.0 - occ * 0.86, 0.28, 1.0);
           }

           float alpineHash(vec2 p) {
             p = fract(p * vec2(123.34, 456.21));
             p += dot(p, p + 45.32);
             return fract(p.x * p.y);
           }

           float alpineNoise(vec2 p) {
             vec2 i = floor(p);
             vec2 f = fract(p);
             f = f * f * (3.0 - 2.0 * f);
             float a = alpineHash(i);
             float b = alpineHash(i + vec2(1.0, 0.0));
             float c = alpineHash(i + vec2(0.0, 1.0));
             float d = alpineHash(i + vec2(1.0, 1.0));
             return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
           }`,
        )
        .replace(
          '#include <color_fragment>',
          layered
            ? `#include <color_fragment>
           vec2 wpXZ = vTrackWorldPos.xz;
           vec2 uvMacro = wpXZ * 0.042;
           vec2 uvMacroAlt = (LYR_ROT_M23 * wpXZ) * 0.018 + vec2(0.37, 0.61);
           vec2 uvMicro = (LYR_ROT37 * wpXZ) * 0.21;
           vec2 uvFine = (LYR_ROT_M23 * wpXZ) * 0.54 + vec2(0.19, 0.43);

           vec3 absN = abs(vTrackWorldNormal);
           vec2 uvCliff = absN.x > absN.z
             ? vec2(vTrackWorldPos.z, vTrackWorldPos.y) * 0.085
             : vec2(vTrackWorldPos.x, vTrackWorldPos.y) * 0.085;
           vec2 uvCliffFine = (LYR_ROT37 * uvCliff) * 2.6;

           vec3 snowAlbA = texture2D(uLyrSnowMacroAlb, uvMacro).rgb;
           vec3 snowAlbB = texture2D(uLyrSnowMacroAlb, uvMacroAlt).rgb;
           vec4 snowMacroNRH = mix(
             texture2D(uLyrSnowMacroNRH, uvMacro),
             texture2D(uLyrSnowMacroNRH, uvMacroAlt),
             0.38
           );
           vec4 snowMicroNRH = mix(
             texture2D(uLyrSnowMicroNRH, uvMicro),
             texture2D(uLyrSnowMicroNRH, uvFine),
             0.45
           );
           vec4 iceNRH = texture2D(uLyrIceNRH, uvMicro * 0.72);
           vec3 rockAlb = mix(
             texture2D(uLyrRockAlb, uvCliff).rgb,
             texture2D(uLyrRockAlb, uvCliffFine).rgb,
             0.32
           );
           vec4 rockNRH = mix(
             texture2D(uLyrRockNRH, uvCliff),
             texture2D(uLyrRockNRH, uvCliffFine),
             0.35
           );

           float snowH = snowMacroNRH.a * 0.68 + snowMicroNRH.a * 0.32;
           vec3 snowBaseAlb = mix(snowAlbA, snowAlbB, 0.38);
           snowBaseAlb *= (0.90 + snowMicroNRH.a * 0.16);

           float windCrustMask = smoothstep(0.66, 0.88, snowMacroNRH.a) * smoothstep(0.08, 0.25, 1.0 - vTrackWorldNormal.y + 0.08);
           float crustBlend = heightBlendFactor(snowH, iceNRH.a, windCrustMask * 0.42, 0.16);
           snowBaseAlb = mix(snowBaseAlb, vec3(0.56, 0.72, 0.88), crustBlend * 0.35);

           float alpSlope = 1.0 - clamp(vTrackWorldNormal.y, 0.0, 1.0);
           float cliffBreak = alpineNoise(wpXZ * 0.085) * 0.12 - 0.06;
           float rawCliffMask = smoothstep(0.32, 0.56, alpSlope + cliffBreak);
           ${
             useVertexSurfaceAttr && roughnessDetailTex
               ? 'rawCliffMask *= (1.0 - step(0.5, vSurfaceKind));'
               : ''
           }
           float isRockCliff = rawCliffMask > 0.01
             ? heightBlendFactor(snowH * 0.92, rockNRH.a, rawCliffMask, 0.14)
             : 0.0;
           float wetBand = clamp(rawCliffMask * (1.0 - isRockCliff) * 2.2, 0.0, 0.65);
           vec3 layeredCol = mix(diffuseColor.rgb * snowBaseAlb, rockAlb * 1.15, isRockCliff);
           layeredCol *= (1.0 - wetBand * 0.18);
           diffuseColor.rgb = layeredCol;

           float spA = alpineHash(floor(wpXZ * 10.5));
           float spB = alpineHash(floor(wpXZ * 22.0 + 31.7));
           float facetBoost = step(snowMicroNRH.b, 0.24);
           float sparkleMask = max(max(step(0.991, spA), step(0.994, spB)), facetBoost * 0.75) * (1.0 - isRockCliff);
           diffuseColor.rgb += vec3(0.28, 0.34, 0.42) * sparkleMask * step(0.5, uRoughnessEnabled);

           // RDR2 carved tire tracks with POM depth + real directional sun self-shadowing
           float ttStrength = 0.0;
           float ttRut = 0.0;
           vec2 ttUv = (wpXZ - uTrackOrigin) / uTrackWorldSpan + 0.5;
           if (uTireTracksEnabled > 0.5 && ttUv.x > 0.01 && ttUv.x < 0.99 && ttUv.y > 0.01 && ttUv.y < 0.99) {
             float edge = max(abs(ttUv.x - 0.5), abs(ttUv.y - 0.5));
             float fade = 1.0 - smoothstep(0.42, 0.50, edge);
             vec2 tRaw = texture2D(uTrackTex, ttUv).rg;
             if (max(tRaw.r, tRaw.g) > 0.01) {
               vec2 pomUv = ttPomUv(ttUv, vTrackWorldPos);
               vec2 tSample = texture2D(uTrackTex, pomUv).rg;
               ttRut = tSample.r * fade;
               float ttBerm = tSample.g * fade;
               ttStrength = max(tSample.r, tSample.g) * fade;
               float rutShadow = ttSunShadow(pomUv, ttRut);
               diffuseColor.rgb *= mix(1.0, rutShadow * (1.0 - ttRut * 0.42), fade);
               diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.21, 0.35, 0.53), ttRut * 0.56);
               diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.95, 0.98, 1.02), ttBerm * 0.24);
               ttUv = pomUv;
             }
           }`
            : `#include <color_fragment>
           float alpSlope = 1.0 - clamp(vTrackWorldNormal.y, 0.0, 1.0);
           float rockNoise = alpineNoise(vTrackWorldPos.xz * 0.11);
           float isRockCliff = smoothstep(0.32, 0.52, alpSlope + (rockNoise - 0.5) * 0.10);
           vec3 graniteCol = mix(vec3(0.14, 0.16, 0.20), vec3(0.29, 0.33, 0.39), rockNoise);
           float ttStrength = 0.0;
           float ttRut = 0.0;
           float sparkleMask = 0.0;
           float crustBlend = 0.0;
           vec4 snowMacroNRH = vec4(0.5, 0.5, 0.82, 0.5);
           vec4 snowMicroNRH = vec4(0.5, 0.5, 0.78, 0.5);
           vec4 rockNRH = vec4(0.5, 0.5, 0.82, 0.5);
           vec4 iceNRH = vec4(0.5, 0.5, 0.18, 0.5);
           diffuseColor.rgb = mix(diffuseColor.rgb, graniteCol, isRockCliff * 0.90);
           vec2 ttUv = (vTrackWorldPos.xz - uTrackOrigin) / uTrackWorldSpan + 0.5;
           if (uTireTracksEnabled > 0.5 && ttUv.x > 0.01 && ttUv.x < 0.99 && ttUv.y > 0.01 && ttUv.y < 0.99) {
             float edge = max(abs(ttUv.x - 0.5), abs(ttUv.y - 0.5));
             float fade = 1.0 - smoothstep(0.42, 0.50, edge);
             vec2 tSample = texture2D(uTrackTex, ttUv).rg;
             ttRut = tSample.r * fade;
             ttStrength = max(tSample.r, tSample.g) * fade;
             diffuseColor.rgb *= (1.0 - ttRut * 0.38);
           }`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           ${
             layered
               ? `float lyrSnowRough = mix(snowMacroNRH.b, snowMicroNRH.b, 0.48);
                  lyrSnowRough = mix(lyrSnowRough, iceNRH.b, crustBlend * 0.65);
                  float lyrRough = mix(lyrSnowRough, rockNRH.b, isRockCliff);
                  ${
                    roughnessDetailTex
                      ? `vec3 rSample = texture2D(uRoughDetailTex, wpXZ * 0.22).rgb;
                         ${
                           useVertexSurfaceAttr
                             ? `float iceW = clamp(1.0 - abs(vSurfaceKind - 1.0), 0.0, 1.0);
                                float tarmacW = clamp(vSurfaceKind - 1.0, 0.0, 1.0);
                                lyrRough = mix(lyrRough, mix(rSample.g, iceNRH.b, 0.55), iceW);
                                lyrRough = mix(lyrRough, rSample.b, tarmacW);`
                             : ''
                         }`
                      : ''
                  }
                  roughnessFactor = mix(0.5, lyrRough, step(0.5, uRoughnessEnabled));`
               : roughnessDetailTex
                 ? `vec3 rSample = texture2D(uRoughDetailTex, vTrackWorldPos.xz * 0.22).rgb;
                    roughnessFactor = mix(0.5, rSample.r, step(0.5, uRoughnessEnabled));`
                 : `roughnessFactor = mix(0.5, roughnessFactor, step(0.5, uRoughnessEnabled));`
           }
           roughnessFactor = clamp(roughnessFactor - sparkleMask * 0.42 - ttRut * 0.38, 0.06, 0.96);`,
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           vec2 sMacN = snowMacroNRH.xy * 2.0 - 1.0;
           vec2 sMicN = snowMicroNRH.xy * 2.0 - 1.0;
           vec2 rckN = rockNRH.xy * 2.0 - 1.0;
           vec2 iceN = iceNRH.xy * 2.0 - 1.0;
           vec2 snowComb = sMacN * 0.85 + sMicN * 0.58 + iceN * (crustBlend * 0.45);
           vec2 finalPertXZ = mix(snowComb, rckN * 1.15, isRockCliff);
           vec3 lyrWorldPert = vec3(finalPertXZ.x, 0.0, finalPertXZ.y);
           vec3 lyrViewPert = (viewMatrix * vec4(lyrWorldPert, 0.0)).xyz;
           normal = normalize(normal + lyrViewPert * mix(0.46, 0.72, isRockCliff));

           if (uTireTracksEnabled > 0.5 && ttStrength > 0.002) {
             float hL = sampleTrackHeight(ttUv - vec2(uTrackTexel, 0.0));
             float hR = sampleTrackHeight(ttUv + vec2(uTrackTexel, 0.0));
             float hD = sampleTrackHeight(ttUv - vec2(0.0, uTrackTexel));
             float hU = sampleTrackHeight(ttUv + vec2(0.0, uTrackTexel));
             float edge = max(abs(ttUv.x - 0.5), abs(ttUv.y - 0.5));
             float fade = 1.0 - smoothstep(0.42, 0.50, edge);
             vec3 pertWorld = normalize(vec3((hL - hR) * 10.5 * fade, 1.0, (hD - hU) * 10.5 * fade));
             vec3 pertView = normalize((viewMatrix * vec4(pertWorld, 0.0)).xyz);
             normal = normalize(mix(normal, pertView, clamp(ttStrength * 0.94, 0.0, 0.94)));
           }`,
        );
    };
    mat.needsUpdate = true;
  }

  /** Executes ping-pong shift+fade, 4-wheel stamping, and dense snow-berm clipmap snap. */
  update(renderer: THREE.WebGLRenderer, car: RallyCar): void {
    car.getWorldPosition(tmpWheelPos);
    const carX = tmpWheelPos.x;
    const carZ = tmpWheelPos.z;
    const snappedX = Math.floor(carX / SNAP_STEP) * SNAP_STEP;
    const snappedZ = Math.floor(carZ / SNAP_STEP) * SNAP_STEP;

    this.syncBermClipmap(carX, carZ);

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
              ? 0.85
              : 0.0;

        if (w.grounded && snowWeight > 0.01 && speed > 0.3) {
          wg.getWorldPosition(tmpWheelPos);
          wg.getWorldQuaternion(tmpWheelQuat);
          tmpEuler.setFromQuaternion(tmpWheelQuat, 'YXZ');

          const lx = tmpWheelPos.x - this.originX;
          const lz = tmpWheelPos.z - this.originZ;
          mesh.position.set(lx, lz, 0);
          mesh.rotation.set(0, 0, -tmpEuler.y);
          const slipScale = 1.0 + Math.min(0.65, w.slipRatio * 0.45);
          mesh.scale.set(slipScale, Math.min(1.6, 0.7 + speed * 0.04), 1);

          mat.uniforms.uDepth.value = Math.min(1.0, snowWeight * (0.72 + w.suspensionCompression * 0.28));
          mat.uniforms.uBerm.value = Math.min(1.0, snowWeight * (0.62 + Math.min(0.38, w.slipRatio * 0.42)));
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
    this.bermClipmapMesh?.removeFromParent();
    this.bermClipmapGeo?.dispose();
    this.bermClipmapMat?.dispose();
  }
}
