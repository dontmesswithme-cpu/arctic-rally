import * as THREE from 'three';
import { ShaderUniformBus } from './ShaderUniformBus';

const LAKE_VERT = /* glsl */ `
  uniform mat4 uReflectMatrix;
  varying vec4 vReflectUv;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vReflectUv = uReflectMatrix * wp;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const LAKE_FRAG = /* glsl */ `
  uniform sampler2D uReflectTex;
  uniform sampler2D uIceNormalMap;
  uniform float uPlanarReflectEnabled;
  uniform float uTime;
  varying vec4 vReflectUv;
  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    // Smooth elliptical shoreline fadeout so lake blends seamlessly into snow banks
    vec2 ec = (vUv - 0.5) * 2.0;
    float edgeDist = length(ec);
    float shoreFade = 1.0 - smoothstep(0.62, 0.98, edgeDist);
    if (shoreFade <= 0.005) discard;

    // Sample ice normal perturbation for crisp glacial sheen breakup
    vec3 nSample = texture2D(uIceNormalMap, vWorldPos.xz * 0.055).xyz * 2.0 - 1.0;
    vec2 perturb = nSample.xy * 0.018;

    // Perspective-correct reflection UV
    vec2 projUv = vReflectUv.xy / max(0.001, vReflectUv.w);
    vec2 reflUv = clamp(projUv + perturb, vec2(0.002), vec2(0.998));

    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    vec3 iceNormal = normalize(vec3(nSample.x * 0.06, 1.0, nSample.y * 0.06));
    float cosTheta = max(0.0, dot(viewDir, iceNormal));
    // Schlick Fresnel with F0 = 0.02 (strong mirror reflection at low rally grazing angles)
    float fresnel = 0.02 + 0.98 * pow(1.0 - cosTheta, 4.2);

    vec3 baseIceColor = vec3(0.32, 0.56, 0.78);
    vec3 reflColor = uPlanarReflectEnabled > 0.5
      ? texture2D(uReflectTex, reflUv).rgb
      : baseIceColor;

    vec3 col = mix(baseIceColor, reflColor, clamp(fresnel * 1.15, 0.08, 0.92));
    float alpha = shoreFade * (uPlanarReflectEnabled > 0.5 ? (0.42 + fresnel * 0.52) : 0.32);

    // Gentle twilight sparkle glints on ice ridges
    float spark = smoothstep(0.92, 0.99, sin(vWorldPos.x * 0.9 + uTime * 0.15) * cos(vWorldPos.z * 0.9 - uTime * 0.1));
    col += vec3(0.18, 0.24, 0.32) * spark * uPlanarReflectEnabled;

    gl_FragColor = vec4(col, alpha);
  }
`;

// Pre-allocated scratch math (zero hot-loop allocations)
const reflCamPos = new THREE.Vector3();
const reflLookAt = new THREE.Vector3();
const camDir = new THREE.Vector3();
const clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 235);
const biasMatrix = new THREE.Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 0.5, 0.5,
  0, 0, 0, 1,
);

/**
 * Half-Resolution Oblique/Clipped Planar Reflection System (Phase 2 Step 7).
 * Strictly gated to Sector 4 (Frozen Lake, s in [0.54, 0.82]) — 0 ms and 0 extra draws elsewhere.
 */
export class PlanarReflectionSystem {
  readonly lakeMesh: THREE.Mesh;
  private readonly rt: THREE.WebGLRenderTarget;
  private readonly reflectCam: THREE.PerspectiveCamera;
  private readonly reflectMatrix = new THREE.Matrix4();
  private readonly lakeMat: THREE.ShaderMaterial;
  private readonly lakeGeo: THREE.PlaneGeometry;
  private readonly lakeLevelY: number;
  private activeLastFrame = false;

  constructor(
    scene: THREE.Scene,
    iceNormalMap: THREE.Texture,
    lakeCenter = { x: 1230, y: -234.72, z: 10 },
    lakeSize = { width: 780, length: 340 },
  ) {
    this.lakeLevelY = lakeCenter.y;
    clipPlane.set(new THREE.Vector3(0, 1, 0), -lakeCenter.y);

    const w = Math.max(2, Math.floor(window.innerWidth * 0.5));
    const h = Math.max(2, Math.floor(window.innerHeight * 0.5));
    this.rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });

    this.reflectCam = new THREE.PerspectiveCamera(62, window.innerWidth / Math.max(1, window.innerHeight), 0.5, 7500);

    this.lakeGeo = new THREE.PlaneGeometry(lakeSize.width, lakeSize.length, 1, 1);
    this.lakeGeo.rotateX(-Math.PI / 2);

    this.lakeMat = new THREE.ShaderMaterial({
      vertexShader: LAKE_VERT,
      fragmentShader: LAKE_FRAG,
      uniforms: {
        uReflectTex: { value: this.rt.texture },
        uReflectMatrix: { value: this.reflectMatrix },
        uIceNormalMap: { value: iceNormalMap },
        uPlanarReflectEnabled: ShaderUniformBus.uPlanarReflectEnabled,
        uTime: ShaderUniformBus.uTime,
      },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.lakeMesh = new THREE.Mesh(this.lakeGeo, this.lakeMat);
    this.lakeMesh.name = 'Sector4_FrozenLake_Reflection';
    this.lakeMesh.position.set(lakeCenter.x, lakeCenter.y, lakeCenter.z);
    this.lakeMesh.renderOrder = 2;
    scene.add(this.lakeMesh);
  }

  setSize(width: number, height: number): void {
    this.rt.setSize(Math.max(2, Math.floor(width * 0.5)), Math.max(2, Math.floor(height * 0.5)));
  }

  isActive(): boolean {
    return this.activeLastFrame;
  }

  /**
   * Renders the mirrored half-res reflection buffer ONLY when Sector 4 is active/approaching
   * and uPlanarReflectEnabled >= 0.5.
   */
  update(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    progressS: number,
  ): void {
    const inSector4Range = progressS >= 0.54 && progressS <= 0.82;
    const enabled = ShaderUniformBus.uPlanarReflectEnabled.value >= 0.5;
    if (!inSector4Range || !enabled) {
      this.activeLastFrame = false;
      return;
    }

    this.activeLastFrame = true;

    // Mirror main camera across Y = lakeLevelY
    camera.getWorldDirection(camDir);
    reflCamPos.copy(camera.position);
    reflCamPos.y = 2 * this.lakeLevelY - camera.position.y;

    reflLookAt.copy(camera.position).addScaledVector(camDir, 40);
    reflLookAt.y = 2 * this.lakeLevelY - reflLookAt.y;

    this.reflectCam.fov = camera.fov;
    this.reflectCam.aspect = camera.aspect;
    this.reflectCam.near = camera.near;
    this.reflectCam.far = camera.far;
    this.reflectCam.position.copy(reflCamPos);
    this.reflectCam.up.set(0, 1, 0);
    this.reflectCam.lookAt(reflLookAt);
    this.reflectCam.updateMatrixWorld();
    this.reflectCam.updateProjectionMatrix();

    // Update texture projection matrix for reflection sampling
    this.reflectMatrix
      .copy(biasMatrix)
      .multiply(this.reflectCam.projectionMatrix)
      .multiply(this.reflectCam.matrixWorldInverse);

    // Render reflected scene into 0.5x RT without the lake surface itself
    const prevTarget = renderer.getRenderTarget();
    const prevClipping = renderer.clippingPlanes;
    const prevLocalClip = renderer.localClippingEnabled;
    const prevLakeVis = this.lakeMesh.visible;

    this.lakeMesh.visible = false;
    renderer.clippingPlanes = [clipPlane];
    renderer.localClippingEnabled = true;
    renderer.setRenderTarget(this.rt);
    renderer.clear();
    renderer.render(scene, this.reflectCam);

    // Restore renderer state cleanly
    renderer.setRenderTarget(prevTarget);
    renderer.clippingPlanes = prevClipping;
    renderer.localClippingEnabled = prevLocalClip;
    this.lakeMesh.visible = prevLakeVis;
  }

  dispose(): void {
    this.lakeMesh.removeFromParent();
    this.rt.dispose();
    this.lakeGeo.dispose();
    this.lakeMat.dispose();
  }
}
