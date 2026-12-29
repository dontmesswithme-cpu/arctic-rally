import * as THREE from 'three';
import { getViewportSize } from '@perf/QualityPreset';

export interface RendererOptions {
  maxDpr?: number;
  farPlane?: number;
}

export class Renderer {
  readonly webgl: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  private readonly canvas: HTMLCanvasElement;
  private readonly onResizeBound = (): void => this.handleResize();
  private readonly resizeObserver: ResizeObserver | null;
  private settleTimers: number[] = [];
  private pixelRatioScale = 1.0;
  private maxDpr: number;

  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    this.canvas = canvas;
    this.maxDpr = options.maxDpr ?? 3.0;
    const { width, height } = this.measureSize();

    this.webgl = new THREE.WebGLRenderer({
      canvas,
      antialias: false, // Handled by pmndrs/postprocessing when enabled
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
    });
    this.webgl.setPixelRatio(this.computeEffectiveDpr());
    this.webgl.setSize(width, height, false);
    this.webgl.outputColorSpace = THREE.SRGBColorSpace;
    this.webgl.toneMapping = THREE.NoToneMapping; // Delegated to ToneMappingEffect in EffectComposer
    this.webgl.shadowMap.enabled = false; // Enabled in Phase 2.6 CSM
    this.webgl.info.autoReset = false;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0f1a2a);
    this.scene.fog = new THREE.Fog(0x0f1a2a, 300, 1300);

    this.camera = new THREE.PerspectiveCamera(
      62,
      width / Math.max(1, height),
      0.35,
      options.farPlane ?? 60000,
    );
    this.camera.position.set(5.5, 4.2, 8.5);
    this.camera.lookAt(0, 1.0, 0);

    window.addEventListener('resize', this.onResizeBound);
    window.addEventListener('orientationchange', this.onOrientationChangeBound);
    window.visualViewport?.addEventListener('resize', this.onResizeBound);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(canvas);
    } else {
      this.resizeObserver = null;
    }
  }

  private readonly onOrientationChangeBound = (): void => {
    this.handleResize();
    this.clearSettleTimers();
    this.settleTimers.push(
      window.setTimeout(() => this.handleResize(), 80),
      window.setTimeout(() => this.handleResize(), 220),
      window.setTimeout(() => this.handleResize(), 420),
    );
  };

  private clearSettleTimers(): void {
    for (const id of this.settleTimers) window.clearTimeout(id);
    this.settleTimers = [];
  }

  private measureSize(): { width: number; height: number } {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width > 1 && rect.height > 1) {
      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    }
    return getViewportSize();
  }

  private computeEffectiveDpr(): number {
    return Math.min(window.devicePixelRatio || 1, this.maxDpr) * this.pixelRatioScale;
  }

  async compileAsync(): Promise<void> {
    if (typeof this.webgl.compileAsync === 'function') {
      await this.webgl.compileAsync(this.scene, this.camera);
    } else {
      this.webgl.compile(this.scene, this.camera);
    }
  }

  getSize(): { width: number; height: number } {
    return this.measureSize();
  }

  setMaxDpr(maxDpr: number): void {
    this.maxDpr = Math.max(1, maxDpr);
    this.handleResize();
  }

  setFarPlane(far: number): void {
    this.camera.far = Math.max(200, far);
    this.camera.updateProjectionMatrix();
  }

  setPixelRatioScale(scale: number): void {
    this.pixelRatioScale = scale;
    const { width, height } = this.measureSize();
    this.webgl.setPixelRatio(this.computeEffectiveDpr());
    this.webgl.setSize(width, height, false);
  }

  handleResize(): void {
    const { width, height } = this.measureSize();
    const aspect = width / Math.max(1, height);
    if (this.camera.aspect !== aspect) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }
    this.webgl.setPixelRatio(this.computeEffectiveDpr());
    this.webgl.setSize(width, height, false);
  }

  dispose(): void {
    this.clearSettleTimers();
    this.resizeObserver?.disconnect();
    window.removeEventListener('resize', this.onResizeBound);
    window.removeEventListener('orientationchange', this.onOrientationChangeBound);
    window.visualViewport?.removeEventListener('resize', this.onResizeBound);
    this.webgl.dispose();
  }
}
