import * as THREE from 'three';

export class Renderer {
  readonly webgl: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  private readonly canvas: HTMLCanvasElement;
  private readonly onResizeBound = (): void => this.handleResize();
  private pixelRatioScale = 1.0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.webgl = new THREE.WebGLRenderer({
      canvas,
      antialias: false, // Handled by pmndrs/postprocessing multisampling: 4
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
    });
    this.webgl.setPixelRatio(Math.min(window.devicePixelRatio || 1, 3) * this.pixelRatioScale);
    this.webgl.setSize(window.innerWidth, window.innerHeight, false);
    this.webgl.outputColorSpace = THREE.SRGBColorSpace;
    this.webgl.toneMapping = THREE.NoToneMapping; // Delegated to ToneMappingEffect in EffectComposer
    this.webgl.shadowMap.enabled = false; // Enabled in Phase 2.6 CSM
    this.webgl.info.autoReset = false;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0f1a2a);
    this.scene.fog = new THREE.Fog(0x0f1a2a, 300, 1300);

    this.camera = new THREE.PerspectiveCamera(
      62,
      window.innerWidth / Math.max(1, window.innerHeight),
      0.35,
      60000,
    );
    this.camera.position.set(5.5, 4.2, 8.5);
    this.camera.lookAt(0, 1.0, 0);

    window.addEventListener('resize', this.onResizeBound);
  }

  async compileAsync(): Promise<void> {
    if (typeof this.webgl.compileAsync === 'function') {
      await this.webgl.compileAsync(this.scene, this.camera);
    } else {
      this.webgl.compile(this.scene, this.camera);
    }
  }

  getSize(): { width: number; height: number } {
    return {
      width: this.canvas.clientWidth || window.innerWidth,
      height: this.canvas.clientHeight || window.innerHeight,
    };
  }

  setPixelRatioScale(scale: number): void {
    this.pixelRatioScale = scale;
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    this.webgl.setPixelRatio(Math.min(window.devicePixelRatio || 1, 3) * this.pixelRatioScale);
    this.webgl.setSize(w, h, false);
  }

  handleResize(): void {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.webgl.setPixelRatio(Math.min(window.devicePixelRatio || 1, 3) * this.pixelRatioScale);
    this.webgl.setSize(w, h, false);
  }

  dispose(): void {
    window.removeEventListener('resize', this.onResizeBound);
    this.webgl.dispose();
  }
}
