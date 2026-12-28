import type { VehicleTelemetry } from '@vehicle/VehicleInterface';
import { SURFACE_TABLE } from '@physics/SurfaceGrid';
import type { SectorDefinition } from '@world/SectorTypes';

export interface GameHudModeInfo {
  mode: 'proving' | 'stage';
  sector: SectorDefinition | null;
  progressS: number; // 0..1
  stageTimeSec: number;
  finished: boolean;
  cameraMode: string;
}

/**
 * Lightweight driving HUD (bottom-right gauges + bottom-center boost bar + top-center sector split).
 * Updates via cached element textContent / style.width mutations to prevent layout thrash.
 */
export class GameHUD {
  private readonly root: HTMLElement;
  private readonly speedEl: HTMLSpanElement;
  private readonly gearEl: HTMLSpanElement;
  private readonly rpmFill: HTMLDivElement;
  private readonly heatFill: HTMLDivElement;
  private readonly heatStateEl: HTMLSpanElement;
  private readonly surfaceEl: HTMLSpanElement;
  private readonly driftEl: HTMLSpanElement;
  private readonly camEl: HTMLSpanElement;

  private readonly topBar: HTMLDivElement;
  private readonly sectorEl: HTMLSpanElement;
  private readonly progressEl: HTMLSpanElement;
  private readonly timerEl: HTMLSpanElement;

  private accumMs = 0;

  constructor(container: HTMLElement) {
    // Top-center compact sector / timer pill
    this.topBar = document.createElement('div');
    this.topBar.className = 'rally-top-bar';
    this.sectorEl = document.createElement('span');
    this.sectorEl.className = 'rally-sector-name';
    this.sectorEl.textContent = 'PROVING GROUND';
    this.progressEl = document.createElement('span');
    this.progressEl.className = 'rally-progress-pill';
    this.progressEl.textContent = '0.00 / 5.00 km';
    this.timerEl = document.createElement('span');
    this.timerEl.className = 'rally-timer';
    this.timerEl.textContent = '00:00.0';
    this.topBar.append(this.sectorEl, this.progressEl, this.timerEl);

    // Bottom-right cluster (speed, gear, RPM, boost heat, surface, drift angle)
    this.root = document.createElement('section');
    this.root.className = 'rally-hud';
    this.root.setAttribute('aria-label', 'Vehicle gauges');

    const mainRow = document.createElement('div');
    mainRow.className = 'rally-speed-row';
    const speedWrap = document.createElement('div');
    this.speedEl = document.createElement('span');
    this.speedEl.className = 'rally-speed';
    this.speedEl.textContent = '0';
    const unit = document.createElement('span');
    unit.className = 'rally-unit';
    unit.textContent = 'KM/H';
    speedWrap.append(this.speedEl, unit);

    this.gearEl = document.createElement('span');
    this.gearEl.className = 'rally-gear';
    this.gearEl.textContent = '1';
    mainRow.append(speedWrap, this.gearEl);

    const rpmTrack = document.createElement('div');
    rpmTrack.className = 'rally-bar-track';
    this.rpmFill = document.createElement('div');
    this.rpmFill.className = 'rally-bar-fill rpm';
    rpmTrack.append(this.rpmFill);

    const heatHeader = document.createElement('div');
    heatHeader.className = 'rally-sub-row';
    const heatLabel = document.createElement('span');
    heatLabel.textContent = 'BOOST HEAT';
    this.heatStateEl = document.createElement('span');
    this.heatStateEl.textContent = '0%';
    heatHeader.append(heatLabel, this.heatStateEl);

    const heatTrack = document.createElement('div');
    heatTrack.className = 'rally-bar-track';
    this.heatFill = document.createElement('div');
    this.heatFill.className = 'rally-bar-fill heat';
    heatTrack.append(this.heatFill);

    const metaRow = document.createElement('div');
    metaRow.className = 'rally-meta-row';
    this.surfaceEl = document.createElement('span');
    this.surfaceEl.textContent = 'PACKED SNOW';
    this.driftEl = document.createElement('span');
    this.driftEl.textContent = '0°';
    this.camEl = document.createElement('span');
    this.camEl.textContent = 'CHASE';
    metaRow.append(this.surfaceEl, this.driftEl, this.camEl);

    this.root.append(mainRow, rpmTrack, heatHeader, heatTrack, metaRow);
    container.append(this.topBar, this.root);
  }

  tick(dtMs: number, v: Readonly<VehicleTelemetry>, info: GameHudModeInfo): void {
    this.accumMs += dtMs;
    if (this.accumMs < 50) return; // 20 Hz crisp gauge updates
    this.accumMs = 0;

    this.speedEl.textContent = `${Math.round(v.speedKmh)}`;
    this.gearEl.textContent = v.gear < 0 ? 'R' : v.gear === 0 ? 'N' : `${v.gear}`;

    const rpmPct = Math.min(100, Math.max(0, (v.rpm / 8800) * 100));
    this.rpmFill.style.width = `${rpmPct.toFixed(1)}%`;

    const heatPct = Math.min(100, Math.max(0, v.heat * 100));
    this.heatFill.style.width = `${heatPct.toFixed(1)}%`;
    if (v.isOverheated) {
      this.heatFill.style.background = '#ef4444';
      this.heatStateEl.textContent = 'BLOWOUT!';
      this.heatStateEl.style.color = '#f87171';
    } else if (v.heat >= 0.8) {
      this.heatFill.style.background = 'linear-gradient(90deg, #f97316, #ef4444)';
      this.heatStateEl.textContent = `${heatPct.toFixed(0)}% REDLINE`;
      this.heatStateEl.style.color = '#fbbf24';
    } else if (v.isBoosting) {
      this.heatFill.style.background = 'linear-gradient(90deg, #38d9ff, #a855f7)';
      this.heatStateEl.textContent = `${heatPct.toFixed(0)}% BOOST`;
      this.heatStateEl.style.color = '#38d9ff';
    } else {
      this.heatFill.style.background = 'linear-gradient(90deg, #34d399, #38d9ff)';
      this.heatStateEl.textContent = `${heatPct.toFixed(0)}%`;
      this.heatStateEl.style.color = '#93a7c2';
    }

    // Dominant wheel surface
    const sid = v.wheels[0]?.surfaceId ?? 0;
    this.surfaceEl.textContent = v.airborne ? 'AIRBORNE' : SURFACE_TABLE[sid].name;
    this.driftEl.textContent = `${Math.abs(Math.round(v.driftAngleDeg))}° DRIFT`;
    this.camEl.textContent = info.cameraMode.toUpperCase();

    if (info.mode === 'proving') {
      this.sectorEl.textContent = 'PROVING GROUND';
      this.progressEl.textContent = '400×400m Arena';
    } else if (info.finished) {
      this.sectorEl.textContent = 'STAGE FINISH!';
      this.progressEl.textContent = '5.00 / 5.00 km';
    } else if (info.sector) {
      this.sectorEl.textContent = `S${info.sector.id} · ${info.sector.name}`;
      this.progressEl.textContent = `${(info.progressS * 5.0).toFixed(2)} / 5.00 km`;
    }

    const mins = Math.floor(info.stageTimeSec / 60);
    const secs = info.stageTimeSec - mins * 60;
    this.timerEl.textContent = `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
  }

  dispose(): void {
    this.topBar.remove();
    this.root.remove();
  }
}
