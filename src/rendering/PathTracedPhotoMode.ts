import * as THREE from 'three';
import type { WebGLPathTracer, PhysicalCamera } from 'three-gpu-pathtracer';
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export interface PhotoModeOptions {
  uiRoot: HTMLElement;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  envEquirect: THREE.Texture;
  getCarPosition: (out: THREE.Vector3) => THREE.Vector3;
  onSuspendGameplay: (suspended: boolean) => void;
  onStatusChange?: (active: boolean) => void;
}

const SNAPSHOT_RADIUS_M = 150;
const SNAPSHOT_RADIUS_SQ = SNAPSHOT_RADIUS_M * SNAPSHOT_RADIUS_M;
const MAX_FLATTENED_INSTANCES = 140;

/**
 * Phase 2 Step 15: Lazy-Loaded Path-Traced Photo Mode (Pause).
 * ZERO static imports of `three-gpu-pathtracer`, `three-mesh-bvh`, or `OrbitControls`:
 * 0 KB initial racing bundle cost, 0 ms live racing overhead.
 */
export class PathTracedPhotoMode {
  private active = false;
  private loading = false;
  private rafId = 0;
  private pathTracer: WebGLPathTracer | null = null;
  private ptCamera: PhysicalCamera | null = null;
  private controls: OrbitControls | null = null;
  private snapshotScene: THREE.Scene | null = null;
  private tempGeometries: THREE.BufferGeometry[] = [];
  private tempMaterials: THREE.Material[] = [];
  private overlayEl: HTMLDivElement | null = null;
  private sampleCounterEl: HTMLSpanElement | null = null;
  private statusEl: HTMLDivElement | null = null;

  private targetSamples = 128;
  private bounces = 4;
  private aperture = 0.0;
  private focusDistance = 7.5;
  private renderScale = 1.0;

  private prevToneMapping: THREE.ToneMapping = THREE.NoToneMapping;
  private prevExposure = 1.0;
  private prevAutoReset = false;

  constructor(private readonly opts: PhotoModeOptions) {}

  isActive(): boolean {
    return this.active || this.loading;
  }

  async toggle(): Promise<void> {
    if (this.active || this.loading) {
      this.exit();
    } else {
      await this.enter();
    }
  }

  async enter(): Promise<void> {
    if (this.active || this.loading) return;
    this.loading = true;
    this.opts.onSuspendGameplay(true);
    this.mountOverlay('Lazy-loading path tracer modules…');

    try {
      // Strictly dynamic imports -> separate async chunks, 0 KB in main racing bundle
      const [{ WebGLPathTracer: PTClass, PhysicalCamera: PhysCam }, { OrbitControls: OrbitCls }] =
        await Promise.all([
          import('three-gpu-pathtracer'),
          import('three/examples/jsm/controls/OrbitControls.js'),
        ]);

      // Bail out if user exited while modules were downloading
      if (!this.loading) return;

      // Save renderer state to restore cleanly on exit
      const { renderer, camera } = this.opts;
      this.prevToneMapping = renderer.toneMapping;
      this.prevExposure = renderer.toneMappingExposure;
      this.prevAutoReset = renderer.info.autoReset;

      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;
      renderer.info.autoReset = true;

      const carPos = this.opts.getCarPosition(new THREE.Vector3());
      this.focusDistance = Math.max(2.0, Math.min(40.0, camera.position.distanceTo(carPos)));

      // Snapshot nearby visible scene geometry (150 m radius) & flatten InstancedMeshes
      this.setStatus('Building BVH snapshot (150 m radius)…');
      const { snapshot, flattenedCount, meshCount } = this.buildSnapshotScene(carPos);
      this.snapshotScene = snapshot;

      const ptCam = new PhysCam(camera.fov, camera.aspect, camera.near, camera.far);
      ptCam.position.copy(camera.position);
      ptCam.quaternion.copy(camera.quaternion);
      ptCam.fStop = this.aperture > 0.001 ? Math.max(0.8, 1.4 / (this.aperture * 12)) : 64;
      ptCam.focusDistance = this.focusDistance;
      ptCam.updateProjectionMatrix();
      this.ptCamera = ptCam;

      const controls = new OrbitCls(ptCam, renderer.domElement);
      controls.target.copy(carPos).add(new THREE.Vector3(0, 0.55, 0));
      controls.enableDamping = false;
      controls.minDistance = 2.2;
      controls.maxDistance = 42;
      controls.update();
      this.controls = controls;

      const pt = new PTClass(renderer);
      pt.bounces = this.bounces;
      pt.renderScale = this.renderScale;
      pt.multipleImportanceSampling = true;
      pt.fadeDuration = 0;
      // three-gpu-pathtracer@0.0.24 calls generator.generate() with onProgress=null, which crashes
      // three-mesh-bvh >= 0.9 unless bvhOptions.onProgress is supplied (spread after onProgress).
      const gen = (pt as unknown as { _generator?: { bvhOptions?: Record<string, unknown> } })._generator;
      if (gen) {
        gen.bvhOptions = {
          ...(gen.bvhOptions ?? {}),
          onProgress: (v: number) => {
            this.setStatus(`Building BVH snapshot (${Math.round(v * 100)}%)…`);
          },
        };
      }
      pt.setScene(snapshot, ptCam);
      this.pathTracer = pt;

      controls.addEventListener('change', () => {
        if (!this.pathTracer || !this.ptCamera) return;
        this.pathTracer.updateCamera();
        this.updateSampleCounter();
      });

      this.loading = false;
      this.active = true;
      this.opts.onStatusChange?.(true);
      this.setStatus(
        `Ready · ${meshCount} meshes (${flattenedCount} flattened instances) · Drag to orbit`,
      );
      this.updateSampleCounter();

      const tick = (): void => {
        if (!this.active || !this.pathTracer) return;
        if (this.pathTracer.samples < this.targetSamples) {
          this.pathTracer.renderSample();
          this.updateSampleCounter();
        }
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[PathTracedPhotoMode]', err);
      this.setStatus(`Path tracer unavailable: ${msg}`);
      this.loading = false;
      this.active = true; // Keep overlay visible so user can inspect error & click Resume
    }
  }

  exit(): void {
    const wasActive = this.active || this.loading;
    this.loading = false;
    this.active = false;

    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }

    if (this.controls) {
      this.controls.dispose();
      this.controls = null;
    }

    if (this.pathTracer) {
      this.pathTracer.dispose();
      this.pathTracer = null;
    }

    // Strict BVH & temporary flattened geometry teardown
    if (this.snapshotScene) {
      this.snapshotScene.clear();
      this.snapshotScene = null;
    }
    for (const geo of this.tempGeometries) {
      (geo as THREE.BufferGeometry & { disposeBoundsTree?: () => void }).disposeBoundsTree?.();
      geo.dispose();
    }
    this.tempGeometries = [];
    for (const mat of this.tempMaterials) {
      mat.dispose();
    }
    this.tempMaterials = [];
    this.ptCamera = null;

    if (this.overlayEl) {
      this.overlayEl.remove();
      this.overlayEl = null;
      this.sampleCounterEl = null;
      this.statusEl = null;
    }

    if (wasActive) {
      const { renderer } = this.opts;
      renderer.toneMapping = this.prevToneMapping;
      renderer.toneMappingExposure = this.prevExposure;
      renderer.info.autoReset = this.prevAutoReset;
      this.opts.onStatusChange?.(false);
      this.opts.onSuspendGameplay(false);
    }
  }

  private buildSnapshotScene(carPos: THREE.Vector3): {
    snapshot: THREE.Scene;
    meshCount: number;
    flattenedCount: number;
  } {
    const snapshot = new THREE.Scene();
    snapshot.name = 'PhotoMode_BVH_Snapshot';
    snapshot.background = this.opts.envEquirect;
    snapshot.environment = this.opts.envEquirect;
    snapshot.environmentIntensity = 0.9;

    const tmpMatrix = new THREE.Matrix4();
    const tmpPos = new THREE.Vector3();
    const tmpBox = new THREE.Box3();
    const tmpCenter = new THREE.Vector3();
    let meshCount = 0;
    let flattenedCount = 0;

    this.opts.scene.updateMatrixWorld(true);

    this.opts.scene.traverse((obj) => {
      if (!obj.visible) return;
      if (obj instanceof THREE.Points || obj instanceof THREE.LineSegments || obj instanceof THREE.Sprite) {
        return;
      }

      if (obj instanceof THREE.InstancedMesh) {
        const srcGeo = obj.geometry;
        const srcMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        if (!srcGeo || !srcMat || srcMat.transparent) return;

        for (let i = 0; i < obj.count && flattenedCount < MAX_FLATTENED_INSTANCES; i++) {
          obj.getMatrixAt(i, tmpMatrix);
          tmpMatrix.premultiply(obj.matrixWorld);
          tmpPos.setFromMatrixPosition(tmpMatrix);
          if (tmpPos.distanceToSquared(carPos) > SNAPSHOT_RADIUS_SQ) continue;

          const cloneGeo = srcGeo.clone();
          cloneGeo.applyMatrix4(tmpMatrix);
          this.tempGeometries.push(cloneGeo);

          const m = new THREE.Mesh(cloneGeo, this.toPathTraceMaterial(srcMat));
          snapshot.add(m);
          flattenedCount++;
          meshCount++;
        }
        return;
      }

      if (obj instanceof THREE.Mesh) {
        // Skip BatchedMesh raw packed buffers (CarBatch_*), transparent decals, boost cones, and additive FX
        if (obj instanceof THREE.BatchedMesh || obj.name.startsWith('CarBatch_')) return;
        const srcMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        if (!srcMat) return;
        if (srcMat.blending === THREE.AdditiveBlending) return;
        if (obj.name.startsWith('Plasma_') || obj.name.startsWith('AO_')) return;

        const srcGeo = obj.geometry;
        if (!srcGeo.boundingSphere) srcGeo.computeBoundingSphere();
        if (!srcGeo.boundingBox) srcGeo.computeBoundingBox();

        // Keep car meshes always; filter terrain/world chunks by 150 m radius around car
        let keep = false;
        if (obj.parent?.name === 'Chassis_Body' || obj.parent?.name.startsWith('Wheel_')) {
          keep = true;
        } else if (srcGeo.boundingBox) {
          tmpBox.copy(srcGeo.boundingBox).applyMatrix4(obj.matrixWorld);
          tmpBox.getCenter(tmpCenter);
          const radius = srcGeo.boundingSphere ? srcGeo.boundingSphere.radius : 10;
          const dist = tmpCenter.distanceTo(carPos) - radius;
          keep = dist <= SNAPSHOT_RADIUS_M;
        }
        if (!keep) return;

        const cloneGeo = srcGeo.clone();
        cloneGeo.applyMatrix4(obj.matrixWorld);
        this.tempGeometries.push(cloneGeo);

        const m = new THREE.Mesh(cloneGeo, this.toPathTraceMaterial(srcMat));
        snapshot.add(m);
        meshCount++;
      }
    });

    // Subtle directional dusk key light matching twilight sun for crisp MIS shadow contrast
    const sunLight = new THREE.DirectionalLight(0xffcb99, 2.2);
    sunLight.position.set(120, 48, -180);
    snapshot.add(sunLight);

    // Real plasma exhaust bounce point light behind car tailpipes
    const plasmaPt = new THREE.PointLight(0x38d9ff, 12, 14, 2);
    plasmaPt.position.copy(carPos).add(new THREE.Vector3(0, 0.45, -2.5));
    snapshot.add(plasmaPt);

    return { snapshot, meshCount, flattenedCount };
  }

  private toPathTraceMaterial(src: THREE.Material): THREE.Material {
    if (src instanceof THREE.MeshPhysicalMaterial) {
      return src;
    }
    if (src instanceof THREE.MeshStandardMaterial) {
      return src;
    }
    // Convert any custom/basic material cleanly to MeshStandardMaterial for BVH path tracing
    const std = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      roughness: 0.72,
      metalness: 0.0,
    });
    this.tempMaterials.push(std);
    return std;
  }

  private updateSampleCounter(): void {
    if (!this.sampleCounterEl) return;
    const s = this.pathTracer ? this.pathTracer.samples : 0;
    this.sampleCounterEl.textContent = `${s} / ${this.targetSamples} spp`;
  }

  private setStatus(msg: string): void {
    if (this.statusEl) this.statusEl.textContent = msg;
  }

  private downloadImage(format: 'png' | 'webp'): void {
    if (this.pathTracer) {
      this.pathTracer.renderSample();
    }
    const canvas = this.opts.renderer.domElement;
    const mime = format === 'png' ? 'image/png' : 'image/webp';
    const dataUrl = canvas.toDataURL(mime, format === 'webp' ? 0.92 : undefined);
    const link = document.createElement('a');
    link.download = `arctic-rally-photo.${format}`;
    link.href = dataUrl;
    document.body.append(link);
    link.click();
    link.remove();
    this.setStatus(`Exported arctic-rally-photo.${format}`);
  }

  private mountOverlay(initialStatus: string): void {
    const panel = document.createElement('div');
    panel.className = 'photo-mode-panel';
    panel.innerHTML = `
      <div class="photo-mode-header">
        <span class="photo-mode-title">PATH-TRACED PHOTO MODE</span>
        <span class="photo-mode-samples" data-role="samples">0 / ${this.targetSamples} spp</span>
      </div>
      <div class="photo-mode-status" data-role="status">${initialStatus}</div>
      <div class="photo-mode-controls">
        <label>
          <span>Bounces <strong data-role="bounces-val">${this.bounces}</strong></span>
          <input type="range" data-role="bounces" min="4" max="6" step="1" value="${this.bounces}" />
        </label>
        <label>
          <span>Aperture (DoF) <strong data-role="aperture-val">${this.aperture.toFixed(2)}</strong></span>
          <input type="range" data-role="aperture" min="0" max="0.15" step="0.01" value="${this.aperture}" />
        </label>
        <label>
          <span>Focus <strong data-role="focus-val">${this.focusDistance.toFixed(1)}m</strong></span>
          <input type="range" data-role="focus" min="2" max="40" step="0.5" value="${this.focusDistance.toFixed(1)}" />
        </label>
        <label>
          <span>Target SPP</span>
          <select data-role="target-spp">
            <option value="64">64</option>
            <option value="128" selected>128</option>
            <option value="256">256</option>
          </select>
        </label>
        <label>
          <span>Scale</span>
          <select data-role="scale">
            <option value="0.5">0.5× Fast</option>
            <option value="1.0" selected>1.0× Full</option>
          </select>
        </label>
      </div>
      <div class="photo-mode-actions">
        <button type="button" class="debug-btn" data-role="dl-png">Download PNG</button>
        <button type="button" class="debug-btn" data-role="dl-webp">Download WebP</button>
        <button type="button" class="debug-btn is-active" data-role="resume">Resume (P)</button>
      </div>
    `;

    this.sampleCounterEl = panel.querySelector('[data-role="samples"]');
    this.statusEl = panel.querySelector('[data-role="status"]');

    const bouncesInput = panel.querySelector<HTMLInputElement>('[data-role="bounces"]');
    const bouncesVal = panel.querySelector<HTMLElement>('[data-role="bounces-val"]');
    bouncesInput?.addEventListener('input', () => {
      this.bounces = Number(bouncesInput.value);
      if (bouncesVal) bouncesVal.textContent = String(this.bounces);
      if (this.pathTracer) {
        this.pathTracer.bounces = this.bounces;
        this.pathTracer.reset();
        this.updateSampleCounter();
      }
    });

    const apInput = panel.querySelector<HTMLInputElement>('[data-role="aperture"]');
    const apVal = panel.querySelector<HTMLElement>('[data-role="aperture-val"]');
    apInput?.addEventListener('input', () => {
      this.aperture = Number(apInput.value);
      if (apVal) apVal.textContent = this.aperture.toFixed(2);
      if (this.ptCamera && this.pathTracer) {
        this.ptCamera.fStop = this.aperture > 0.001 ? Math.max(0.8, 1.4 / (this.aperture * 12)) : 64;
        this.pathTracer.updateCamera();
        this.updateSampleCounter();
      }
    });

    const focInput = panel.querySelector<HTMLInputElement>('[data-role="focus"]');
    const focVal = panel.querySelector<HTMLElement>('[data-role="focus-val"]');
    focInput?.addEventListener('input', () => {
      this.focusDistance = Number(focInput.value);
      if (focVal) focVal.textContent = `${this.focusDistance.toFixed(1)}m`;
      if (this.ptCamera && this.pathTracer) {
        this.ptCamera.focusDistance = this.focusDistance;
        this.pathTracer.updateCamera();
        this.updateSampleCounter();
      }
    });

    const sppSel = panel.querySelector<HTMLSelectElement>('[data-role="target-spp"]');
    sppSel?.addEventListener('change', () => {
      this.targetSamples = Number(sppSel.value);
      this.updateSampleCounter();
    });

    const scaleSel = panel.querySelector<HTMLSelectElement>('[data-role="scale"]');
    scaleSel?.addEventListener('change', () => {
      this.renderScale = Number(scaleSel.value);
      if (this.pathTracer) {
        this.pathTracer.renderScale = this.renderScale;
        this.pathTracer.reset();
        this.updateSampleCounter();
      }
    });

    panel.querySelector('[data-role="dl-png"]')?.addEventListener('click', () => this.downloadImage('png'));
    panel.querySelector('[data-role="dl-webp"]')?.addEventListener('click', () => this.downloadImage('webp'));
    panel.querySelector('[data-role="resume"]')?.addEventListener('click', () => this.exit());

    this.opts.uiRoot.append(panel);
    this.overlayEl = panel;
  }

  dispose(): void {
    this.exit();
  }
}
