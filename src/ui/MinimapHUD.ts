import type { StageSplines } from '@world/StageSplines';
import { SectorId, STAGE_SECTORS, SURFACE_IDS } from '@world/SectorTypes';

const CSS_W = 204;
const CSS_H = 152;
const PAD = 18;

/**
 * Crisp bottom-left closed-loop circuit minimap (<canvas> 2D, DPR-scaled).
 * - Pre-renders static North-Up circuit base once at boot (zero per-frame polyline rebuild)
 * - Shows surface color coding (snow / wet tarmac / glare ice), dashed alternate branches,
 *   sector split ticks, checkered Start/Finish line, and live rotating car arrow
 * - Click or press M to toggle between North-Up (full circuit) and Car-Up (rotating GPS)
 */
export class MinimapHUD {
  private readonly root: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly baseCanvas: HTMLCanvasElement;
  private readonly modeBtn: HTMLButtonElement;
  private readonly lapLabel: HTMLSpanElement;

  private readonly minX: number;
  private readonly maxX: number;
  private readonly minZ: number;
  private readonly maxZ: number;
  private readonly scale: number;
  private readonly offsetX: number;
  private readonly offsetY: number;
  private readonly dpr: number;

  private readonly splines: StageSplines;
  private carUp = false;
  private accumMs = 0;

  constructor(container: HTMLElement, splines: StageSplines) {
    this.splines = splines;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    // Compute world XZ bounding box across main circuit + branches
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of splines.samples) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minZ = minZ;
    this.maxZ = maxZ;

    const spanX = Math.max(1, this.maxX - this.minX);
    const spanZ = Math.max(1, this.maxZ - this.minZ);
    this.scale = Math.min((CSS_W - PAD * 2) / spanX, (CSS_H - PAD * 2) / spanZ);
    this.offsetX = (CSS_W - spanX * this.scale) * 0.5;
    this.offsetY = (CSS_H - spanZ * this.scale) * 0.5;

    // Container positioned bottom-left directly above .phase-hint
    this.root = document.createElement('section');
    this.root.className = 'minimap-hud';
    this.root.setAttribute('aria-label', 'Circuit minimap');

    const header = document.createElement('div');
    header.className = 'minimap-header';
    this.lapLabel = document.createElement('span');
    this.lapLabel.className = 'minimap-lap';
    this.lapLabel.textContent = 'LAP 1';

    this.modeBtn = document.createElement('button');
    this.modeBtn.type = 'button';
    this.modeBtn.className = 'minimap-mode-btn';
    this.modeBtn.title = 'Toggle North-Up / Car-Up (M)';
    this.modeBtn.textContent = 'N ↑';
    this.modeBtn.addEventListener('click', () => this.toggleMode());
    header.append(this.lapLabel, this.modeBtn);

    this.canvas = document.createElement('canvas');
    this.canvas.width = Math.round(CSS_W * this.dpr);
    this.canvas.height = Math.round(CSS_H * this.dpr);
    this.canvas.style.width = `${CSS_W}px`;
    this.canvas.style.height = `${CSS_H}px`;
    this.canvas.className = 'minimap-canvas';
    this.canvas.addEventListener('click', () => this.toggleMode());

    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create 2D minimap context');
    this.ctx = ctx;

    this.baseCanvas = document.createElement('canvas');
    this.baseCanvas.width = this.canvas.width;
    this.baseCanvas.height = this.canvas.height;
    this.renderStaticBase();

    this.root.append(header, this.canvas);
    container.appendChild(this.root);
  }

  private toX(wx: number): number {
    return this.offsetX + (wx - this.minX) * this.scale;
  }

  private toY(wz: number): number {
    return this.offsetY + (wz - this.minZ) * this.scale;
  }

  private renderStaticBase(): void {
    const bctx = this.baseCanvas.getContext('2d');
    if (!bctx) return;
    bctx.save();
    bctx.scale(this.dpr, this.dpr);
    bctx.clearRect(0, 0, CSS_W, CSS_H);
    this.drawCircuitGeometry(bctx);
    bctx.restore();
  }

  private drawCircuitGeometry(ctx: CanvasRenderingContext2D): void {
    const samples = this.splines.samples;

    // 1. Alternate branch shortcuts (subtle dashed lines)
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 2.0;
    for (const br of this.splines.branches) {
      ctx.beginPath();
      const steps = 32;
      for (let i = 0; i <= steps; i++) {
        const p = br.curve.getPointAt(i / steps);
        const mx = this.toX(p.x);
        const my = this.toY(p.z);
        if (i === 0) ctx.moveTo(mx, my);
        else ctx.lineTo(mx, my);
      }
      ctx.strokeStyle =
        br.surfaceId === SURFACE_IDS.GLARE_ICE
          ? 'rgba(56, 217, 255, 0.55)'
          : br.surfaceId === SURFACE_IDS.DEEP_POWDER
            ? 'rgba(251, 191, 36, 0.55)'
            : 'rgba(148, 163, 184, 0.55)';
      ctx.stroke();
    }
    ctx.restore();

    // 2. Dark outer track casing for high contrast
    const mainCount = 920;
    ctx.beginPath();
    for (let i = 0; i <= mainCount; i++) {
      const s = samples[i % mainCount];
      const mx = this.toX(s.x);
      const my = this.toY(s.z);
      if (i === 0) ctx.moveTo(mx, my);
      else ctx.lineTo(mx, my);
    }
    ctx.strokeStyle = 'rgba(4, 9, 18, 0.9)';
    ctx.lineWidth = 7.0;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    // 3. Surface/sector colored main circuit ribbon
    for (const sec of STAGE_SECTORS) {
      const startIdx = Math.floor(sec.startS * mainCount);
      const endIdx = Math.min(mainCount, Math.ceil(sec.endS * mainCount));
      ctx.beginPath();
      for (let i = startIdx; i <= endIdx; i++) {
        const s = samples[i % mainCount];
        const mx = this.toX(s.x);
        const my = this.toY(s.z);
        if (i === startIdx) ctx.moveTo(mx, my);
        else ctx.lineTo(mx, my);
      }
      ctx.lineWidth = 3.6;
      ctx.strokeStyle =
        sec.id === SectorId.FrozenLake
          ? '#38d9ff' // Cyan glare ice
          : sec.id === SectorId.RockTunnels || sec.id === SectorId.AlpineTown
            ? '#94a3b8' // Slate wet tarmac
            : '#e2eeff'; // Crisp snow
      ctx.stroke();
    }

    // 4. Sector divider ticks
    ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
    for (let i = 1; i < STAGE_SECTORS.length; i++) {
      const p = this.splines.getPointAtS(STAGE_SECTORS[i].startS);
      ctx.beginPath();
      ctx.arc(this.toX(p.x), this.toY(p.z), 2.0, 0, Math.PI * 2);
      ctx.fill();
    }

    // 5. Checkered Start / Finish line bar at s = 0
    const sp = this.splines.getPointAtS(0);
    const st = this.splines.mainCurve.getTangentAt(0);
    const ang = Math.atan2(st.z, st.x);
    ctx.save();
    ctx.translate(this.toX(sp.x), this.toY(sp.z));
    ctx.rotate(ang);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(-1.5, -6, 3, 12);
    ctx.fillStyle = '#ef4444';
    ctx.fillRect(-1.5, -6, 3, 3);
    ctx.fillRect(-1.5, 0, 3, 3);
    ctx.restore();
  }

  toggleMode(): void {
    this.carUp = !this.carUp;
    this.modeBtn.textContent = this.carUp ? 'CAR ↑' : 'N ↑';
  }

  update(dtMs: number, carX: number, carZ: number, carYawRad: number, lap: number, bestLapSec: number | null): void {
    this.accumMs += dtMs;
    if (this.accumMs < 50) return; // 20 Hz crisp minimap updates
    this.accumMs = 0;

    if (bestLapSec !== null) {
      const totalTenths = Math.round(Math.max(0, bestLapSec) * 10);
      const bm = Math.floor(totalTenths / 600);
      const rem = totalTenths - bm * 600;
      const bs = Math.floor(rem / 10);
      const bt = rem % 10;
      this.lapLabel.textContent = `LAP ${lap} · BEST ${String(bm).padStart(2, '0')}:${String(bs).padStart(2, '0')}.${bt}`;
    } else {
      this.lapLabel.textContent = `LAP ${lap}`;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    if (!this.carUp) {
      // North-Up: fast blit of pre-rendered base + crisp rotating player arrow
      ctx.drawImage(this.baseCanvas, 0, 0);
      ctx.scale(this.dpr, this.dpr);

      const cx = this.toX(carX);
      const cy = this.toY(carZ);
      this.drawCarArrow(ctx, cx, cy, carYawRad);
    } else {
      // Car-Up rotating GPS view centered on player (rotates car heading straight UP: -PI/2)
      ctx.scale(this.dpr, this.dpr);
      ctx.translate(CSS_W * 0.5, CSS_H * 0.60);
      ctx.rotate(-Math.PI * 0.5 - carYawRad);
      const zoom = 1.95;
      ctx.scale(zoom, zoom);
      ctx.translate(-this.toX(carX), -this.toY(carZ));
      this.drawCircuitGeometry(ctx);
      ctx.restore();

      // Draw upright centered player chevron in screen space
      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      this.drawCarArrow(ctx, CSS_W * 0.5, CSS_H * 0.60, -Math.PI * 0.5);
    }

    ctx.restore();
  }

  private drawCarArrow(ctx: CanvasRenderingContext2D, x: number, y: number, screenAngle: number): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(screenAngle);

    // Subtle cyan halo
    ctx.beginPath();
    ctx.arc(0, 0, 7.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(56, 217, 255, 0.24)';
    ctx.fill();

    // Directional chevron
    ctx.beginPath();
    ctx.moveTo(7.0, 0);
    ctx.lineTo(-4.8, -4.6);
    ctx.lineTo(-2.4, 0);
    ctx.lineTo(-4.8, 4.6);
    ctx.closePath();
    ctx.fillStyle = '#ff4d4d';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    ctx.restore();
  }

  dispose(): void {
    this.root.remove();
  }
}
