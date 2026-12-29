import * as THREE from 'three';
import { Pass } from 'postprocessing';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';

const BEAM_VERT = /* glsl */ `
  uniform float uBeamLength;
  varying float vAlong;
  varying float vRadialUv;
  varying float vLinearDepth;
  varying vec3 vNormalView;
  varying vec3 vViewDir;

  void main() {
    // Geometry is oriented along +Z from 0.0 (lamp origin) to uBeamLength (far end)
    vAlong = clamp(position.z / uBeamLength, 0.0, 1.0);
    vRadialUv = uv.x;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vLinearDepth = -mvPos.z;
    vNormalView = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const BEAM_FRAG = /* glsl */ `
  #include <packing>

  uniform sampler2D uDepthTexture;
  uniform float uHasDepth;
  uniform vec2 uResolution;
  uniform float uCameraNear;
  uniform float uCameraFar;
  uniform float uBeamLength;
  uniform float uSoftFadeDist;
  uniform float uIntensity;
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uVolumetricLightsEnabled;

  varying float vAlong;
  varying float vRadialUv;
  varying float vLinearDepth;
  varying vec3 vNormalView;
  varying vec3 vViewDir;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  void main() {
    if (uVolumetricLightsEnabled < 0.5) discard;

    // Fresnel cylindrical edge falloff (eliminates hard cone silhouettes)
    float ndv = abs(dot(normalize(vNormalView), normalize(vViewDir)));
    float fresnel = pow(ndv, 2.2);

    // Near-lens ramp + longitudinal inverse-square falloff over 35-50 m
    float nearRamp = smoothstep(0.0, 0.04, vAlong);
    float distM = vAlong * uBeamLength;
    float invSq = 1.0 / (1.0 + 0.011 * distM * distM);
    float endFade = 1.0 - smoothstep(0.68, 1.0, vAlong);

    // Soft depth-buffer intersection fade using detached post-opaque stable DepthTexture
    float depthFade = 1.0;
    if (uHasDepth > 0.5) {
      vec2 screenUv = gl_FragCoord.xy / max(uResolution, vec2(1.0));
      float rawDepth = texture2D(uDepthTexture, screenUv).r;
      float sceneViewZ = perspectiveDepthToViewZ(rawDepth, uCameraNear, uCameraFar);
      float sceneDepth = -sceneViewZ;
      // Occlude cleanly behind walls/snowbanks while fading softly over uSoftFadeDist
      depthFade = clamp((sceneDepth - vLinearDepth) / uSoftFadeDist, 0.0, 1.0);
    }

    // Subtle scrolling 2D noise simulating swirling airborne snow dust inside beams
    vec2 dustUvA = vec2(vRadialUv * 6.0, vAlong * 9.0 - uTime * 0.42);
    vec2 dustUvB = vec2(vRadialUv * 12.0 + uTime * 0.14, vAlong * 15.0 - uTime * 0.85);
    float dust = mix(0.76, 1.24, valueNoise(dustUvA) * 0.6 + valueNoise(dustUvB) * 0.4);

    float alpha = fresnel * nearRamp * invSq * endFade * depthFade * dust * uIntensity;
    if (alpha <= 0.001) discard;

    gl_FragColor = vec4(uColor * alpha, alpha);
  }
`;

const COMPOSITE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const COMPOSITE_FRAG = /* glsl */ `
  uniform sampler2D uBeamMap;
  varying vec2 vUv;
  void main() {
    vec4 beam = texture2D(uBeamMap, vUv);
    if (beam.a <= 0.0005 && dot(beam.rgb, beam.rgb) <= 0.00001) discard;
    gl_FragColor = vec4(beam.rgb, 1.0);
  }
`;

function createBeamConeGeometry(rNear: number, rFar: number, length: number, radialSegments = 20): THREE.CylinderGeometry {
  // CylinderGeometry axis is Y: top (+Y/2) radius = radiusTop, bottom (-Y/2) radius = radiusBottom.
  // Rotating +90 deg around X maps +Y -> +Z and -Y -> -Z, so translate(0, length/2, 0) first.
  const geo = new THREE.CylinderGeometry(rFar, rNear, length, radialSegments, 1, true);
  geo.translate(0, length * 0.5, 0);
  geo.rotateX(Math.PI * 0.5);
  return geo;
}

class VolumetricBeamPass extends Pass {
  readonly beamScene = new THREE.Scene();
  private readonly beamRT: THREE.WebGLRenderTarget;
  private readonly compositeScene = new THREE.Scene();
  private readonly compositeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly compositeGeo: THREE.PlaneGeometry;
  private readonly compositeMat: THREE.ShaderMaterial;
  private readonly beamMaterials: THREE.ShaderMaterial[];
  private readonly anchors: Array<{ source: THREE.Object3D; target: THREE.Mesh; pitchX: number }>;
  private readonly resolution = new THREE.Vector2(1, 1);
  private readonly localPitchQuat = new THREE.Quaternion();
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly worldPos = new THREE.Vector3();
  private readonly worldQuat = new THREE.Quaternion();
  private readonly worldScale = new THREE.Vector3();
  private readonly prevClearColor = new THREE.Color();
  private depthTex: THREE.Texture | null = null;

  constructor(
    camera: THREE.PerspectiveCamera,
    beamMaterials: THREE.ShaderMaterial[],
    anchors: Array<{ source: THREE.Object3D; target: THREE.Mesh; pitchX: number }>,
  ) {
    super('VolumetricHeadlightsPass', undefined, camera);
    this.needsSwap = false;
    this.needsDepthTexture = true;
    this.beamMaterials = beamMaterials;
    this.anchors = anchors;

    for (const a of anchors) {
      this.beamScene.add(a.target);
    }

    // Half-res HDR target without depth attachment so reading EffectComposer's detached
    // stable DepthTexture can NEVER trigger a WebGL2 framebuffer feedback loop.
    this.beamRT = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    });
    this.beamRT.texture.name = 'VolumetricHeadlights.HalfRes';

    this.compositeGeo = new THREE.PlaneGeometry(2, 2);
    this.compositeMat = new THREE.ShaderMaterial({
      vertexShader: COMPOSITE_VERT,
      fragmentShader: COMPOSITE_FRAG,
      uniforms: {
        uBeamMap: { value: this.beamRT.texture },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const quad = new THREE.Mesh(this.compositeGeo, this.compositeMat);
    quad.frustumCulled = false;
    this.compositeScene.add(quad);
  }

  override setDepthTexture(depthTexture: THREE.Texture | null): void {
    this.depthTex = depthTexture;
    for (const m of this.beamMaterials) {
      m.uniforms.uDepthTexture.value = depthTexture;
      m.uniforms.uHasDepth.value = depthTexture ? 1.0 : 0.0;
    }
  }

  override getDepthTexture(): THREE.Texture {
    return this.depthTex as THREE.Texture;
  }

  override setSize(width: number, height: number): void {
    const hw = Math.max(1, Math.floor(width * 0.5));
    const hh = Math.max(1, Math.floor(height * 0.5));
    this.beamRT.setSize(hw, hh);
    this.resolution.set(hw, hh);
    for (const m of this.beamMaterials) {
      m.uniforms.uResolution.value.copy(this.resolution);
    }
  }

  override render(
    renderer: THREE.WebGLRenderer,
    inputBuffer: THREE.WebGLRenderTarget,
  ): void {
    if (ShaderUniformBus.uVolumetricLightsEnabled.value < 0.5) return;

    const cam = this.camera as THREE.PerspectiveCamera;
    for (const m of this.beamMaterials) {
      m.uniforms.uCameraNear.value = cam.near;
      m.uniforms.uCameraFar.value = cam.far;
      m.uniforms.uResolution.value.copy(this.resolution);
    }

    // Sync cones to current world-space car sockets (no scene graph churn, excluded from CSM/planar passes)
    for (let i = 0; i < this.anchors.length; i++) {
      const a = this.anchors[i];
      a.source.updateWorldMatrix(true, false);
      a.source.matrixWorld.decompose(this.worldPos, this.worldQuat, this.worldScale);
      a.target.position.copy(this.worldPos);
      this.localPitchQuat.setFromAxisAngle(this.xAxis, a.pitchX);
      a.target.quaternion.copy(this.worldQuat).multiply(this.localPitchQuat);
      a.target.scale.set(1, 1, 1);
    }

    const prevAutoClear = renderer.autoClear;
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.prevClearColor);

    // 1. Render additive volumetric cones into detached half-res beamRT reading stableDepthTexture
    renderer.autoClear = true;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(this.beamRT);
    renderer.clear(true, false, false);
    renderer.render(this.beamScene, cam);

    // 2. Additively composite half-res beams onto composer inputBuffer (reads beamRT only — no feedback loop)
    renderer.autoClear = false;
    renderer.setRenderTarget(this.renderToScreen ? null : inputBuffer);
    renderer.render(this.compositeScene, this.compositeCamera);

    renderer.setClearColor(this.prevClearColor, prevClearAlpha);
    renderer.autoClear = prevAutoClear;
  }

  override dispose(): void {
    this.beamRT.dispose();
    this.compositeGeo.dispose();
    this.compositeMat.dispose();
  }
}

/**
 * Volumetric Headlight & Roof Lightpod Beams (Phase 2 Step 10).
 * Uses a half-res detached Pass between RenderPass and ToneMapping/Bloom, sampling
 * EffectComposer's stable resolved DepthTexture (zero WebGL2 feedback loop).
 */
export class VolumetricHeadlights {
  readonly pass: Pass;
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(
    camera: THREE.PerspectiveCamera,
    headlightSockets: [THREE.Object3D, THREE.Object3D],
    roofPodSockets: THREE.Object3D[],
  ) {
    const mainGeo = createBeamConeGeometry(0.14, 3.8, 44.0, 20);
    const podGeo = createBeamConeGeometry(0.08, 3.1, 48.0, 16);
    this.disposables.push(mainGeo, podGeo);

    const makeBeamMat = (length: number, color: THREE.Color, intensity: number): THREE.ShaderMaterial => {
      const mat = new THREE.ShaderMaterial({
        vertexShader: BEAM_VERT,
        fragmentShader: BEAM_FRAG,
        uniforms: {
          uDepthTexture: { value: null },
          uHasDepth: { value: 0.0 },
          uResolution: { value: new THREE.Vector2(1, 1) },
          uCameraNear: { value: camera.near },
          uCameraFar: { value: camera.far },
          uBeamLength: { value: length },
          uSoftFadeDist: { value: 3.2 },
          uIntensity: { value: intensity },
          uTime: ShaderUniformBus.uTime,
          uColor: { value: color },
          uVolumetricLightsEnabled: ShaderUniformBus.uVolumetricLightsEnabled,
        },
        transparent: true,
        premultipliedAlpha: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.FrontSide,
      });
      this.disposables.push(mat);
      return mat;
    };

    const mainMat = makeBeamMat(44.0, new THREE.Color(1.0, 0.92, 0.76), 0.34);
    const podMat = makeBeamMat(48.0, new THREE.Color(0.84, 0.92, 1.0), 0.22);

    const anchors: Array<{ source: THREE.Object3D; target: THREE.Mesh; pitchX: number }> = [];

    for (let i = 0; i < 2; i++) {
      const mesh = new THREE.Mesh(mainGeo, mainMat);
      mesh.name = i === 0 ? 'Headlight_Beam_L' : 'Headlight_Beam_R';
      mesh.frustumCulled = false;
      anchors.push({ source: headlightSockets[i], target: mesh, pitchX: 0.045 });
    }

    // Dual outer roof lightpod throw cones when available
    const podIndices = roofPodSockets.length >= 4 ? [0, 3] : roofPodSockets.length >= 2 ? [0, 1] : [];
    for (let i = 0; i < podIndices.length; i++) {
      const sock = roofPodSockets[podIndices[i]];
      const mesh = new THREE.Mesh(podGeo, podMat);
      mesh.name = `RoofPod_Beam_${i}`;
      mesh.frustumCulled = false;
      anchors.push({ source: sock, target: mesh, pitchX: 0.06 });
    }

    this.pass = new VolumetricBeamPass(camera, [mainMat, podMat], anchors);
  }

  dispose(): void {
    this.pass.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
