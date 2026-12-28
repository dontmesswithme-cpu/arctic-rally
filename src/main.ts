import * as THREE from 'three';
import { Engine } from '@core/Engine';
import { InputManager } from '@core/InputManager';
import { ReplayRecorder } from '@core/ReplayRecorder';
import { JoltManager } from '@physics/JoltManager';
import { SurfaceGrid } from '@physics/SurfaceGrid';
import { Renderer } from '@rendering/Renderer';
import { ShaderUniformBus } from '@rendering/ShaderUniformBus';
import { createEveningHDRI } from '@rendering/EveningHDRI';
import { ShadowCascadeSystem } from '@rendering/ShadowCascadeSystem';
import { PlanarReflectionSystem } from '@rendering/PlanarReflectionSystem';
import { TireTrackSystem } from '@rendering/TireTrackSystem';
import { AmbientOcclusionSystem } from '@rendering/AmbientOcclusionSystem';
import { createRoughnessMapSet, patchMaterialRoughnessToggle } from '@rendering/RoughnessMaps';
import { applySnowSSSShader, createSnowSSSUniforms } from '@rendering/shaders/snowSSS';
import { PostProcessingPipeline } from '@effects/PostProcessingPipeline';
import { ParticleSystem } from '@effects/ParticleSystem';
import { VolumetricHeadlights } from '@effects/VolumetricHeadlights';
import { PlasmaExhaust } from '@effects/PlasmaExhaust';
import { VelocityMotionBlurEffect } from '@effects/VelocityMotionBlur';
import { PathTracedPhotoMode } from '@rendering/PathTracedPhotoMode';
import { Phase3Benchmark } from '@perf/Phase3Benchmark';
import { runFrustumAudit } from '@perf/FrustumAuditor';
import { SectorOcclusion } from '@perf/SectorOcclusion';
import { runBatchManager } from '@perf/BatchManager';
import { LODManager } from '@perf/LODManager';
import { buildSkylineImpostors } from '@perf/SkylineImpostors';
import { applyBakedLightmaps } from '@rendering/BakedLightmaps';
import { TelemetryCollector } from '@perf/TelemetryCollector';
import { TelemetryHUD } from '@ui/TelemetryHUD';
import { DebugPanel } from '@ui/DebugPanel';
import { GameHUD } from '@ui/GameHUD';
import { RallyCar } from '@vehicle/RallyCar';
import { CameraRig } from '@vehicle/CameraRig';
import { buildProvingGround, type WorldEnvironment } from '@world/ProvingGround';
import { buildAlpineStageTerrain, type StageWorld } from '@world/TerrainGenerator';
import { populateAlpineWorld, type PopulatedWorld } from '@world/WorldPopulator';
import { SectorId, SURFACE_IDS } from '@world/SectorTypes';
import { AudioBus } from '@audio/AudioBus';
import { EngineAudio } from '@audio/EngineAudio';
import { MusicSynth } from '@audio/MusicSynth';

// Zero-allocation scratch vectors
const carWorldPos = new THREE.Vector3();

function setLoading(text: string, pct: number): void {
  const statusEl = document.getElementById('loading-status');
  const barEl = document.getElementById('loading-bar');
  if (statusEl) statusEl.textContent = text;
  if (barEl) barEl.style.width = `${pct}%`;
}

function hideLoading(): void {
  const overlay = document.getElementById('loading-overlay');
  if (overlay) overlay.classList.add('is-hidden');
}

async function boot(): Promise<void> {
  const canvas = document.getElementById('app-canvas') as HTMLCanvasElement | null;
  const uiRoot = document.getElementById('ui-root');
  if (!canvas || !uiRoot) throw new Error('Missing required DOM mount elements');

  const params = new URLSearchParams(window.location.search);
  const mode: 'proving' | 'stage' = params.get('mode') === 'proving' ? 'proving' : 'stage';

  setLoading('Loading Jolt Physics WASM…', 18);
  const jolt = await JoltManager.create();

  setLoading('Initializing WebGL2 renderer…', 34);
  const renderer = new Renderer(canvas);
  const postProcessing = new PostProcessingPipeline(renderer.webgl, renderer.scene, renderer.camera);

  const onResizeSync = (): void => {
    postProcessing.setSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener('resize', onResizeSync);

  // Phase 2 Step 5: Procedural Evening HDRI Sky, PMREM IBL & matching FogExp2
  const eveningHdri = createEveningHDRI(renderer.webgl);
  let lastHdriEnabled = ShaderUniformBus.uHDRIEnabled.value >= 0.5;
  eveningHdri.applyToggle(renderer.scene, lastHdriEnabled);

  const hemi = new THREE.HemisphereLight(0xb8d4ff, 0x263549, 0.92);
  const rim = new THREE.DirectionalLight(0x6fb7ff, 0.55);
  rim.position.set(-140, 80, 180);
  renderer.scene.add(hemi, rim);

  // Phase 2 Step 6: 3-tier texel-snapped Cascaded Shadow Maps (2048/1024/1024)
  const csm = new ShadowCascadeSystem(renderer.webgl, renderer.scene, eveningHdri.sunDirection, 0xffcb99);

  // Phase 2 Step 4: Dynamic car contact shadow + static grounding AO skirts
  const aoSystem = new AmbientOcclusionSystem(renderer.scene);

  // Build selected world environment
  const surfaceGrid = new SurfaceGrid();
  let world: WorldEnvironment;
  let stageWorld: StageWorld | null = null;
  let populated: PopulatedWorld | null = null;

  if (mode === 'proving') {
    setLoading('Building 400×400m Proving Ground…', 55);
    world = buildProvingGround(jolt, renderer.scene);
  } else {
    setLoading('Generating 5.0 km alpine terrain & Jolt heightfields…', 52);
    stageWorld = buildAlpineStageTerrain(jolt, renderer.scene);
    world = stageWorld;
    setLoading('Populating tunnels, town, pines & greebles…', 68);
    populated = populateAlpineWorld(jolt, stageWorld, renderer.scene, 42, aoSystem);
  }

  surfaceGrid.setSampler((x, z) => world.sampleSurfaceId(x, z));

  // Phase 2 Step 1, 2 & 8: Tire-Track Normal Maps + PBR Roughness Maps + Fake Snow SSS (zero recompiles)
  const roughnessMaps = createRoughnessMapSet();
  const tireTracks = new TireTrackSystem();
  const sssUniforms = createSnowSSSUniforms();
  for (const mat of world.terrainMaterials) {
    tireTracks.patchTerrainMaterial(mat, roughnessMaps.terrainDetailTex, mode === 'stage');
    applySnowSSSShader(mat, sssUniforms, mode === 'stage');
  }

  // Phase 2 Step 7: Frozen Lake Planar Reflection (strictly Sector 4 gated, 0.5x res)
  const planarReflect =
    mode === 'stage' ? new PlanarReflectionSystem(renderer.scene, roughnessMaps.iceNormalMap) : null;
  const onPlanarResize = (): void => {
    planarReflect?.setSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener('resize', onPlanarResize);
  if (world.surfaceMaterials) {
    const ice = world.surfaceMaterials[SURFACE_IDS.GLARE_ICE];
    if (ice) {
      ice.roughness = 1.0;
      ice.roughnessMap = roughnessMaps.iceRoughnessMap;
      ice.normalMap = roughnessMaps.iceNormalMap;
      ice.normalScale.set(0.45, 0.45);
      patchMaterialRoughnessToggle(ice, 'ice_rough_v1');
    }
    const tarmac = world.surfaceMaterials[SURFACE_IDS.WET_TARMAC];
    if (tarmac) {
      tarmac.roughness = 1.0;
      tarmac.roughnessMap = roughnessMaps.tarmacRoughnessMap;
      tarmac.normalMap = roughnessMaps.tarmacNormalMap;
      tarmac.normalScale.set(0.55, 0.55);
      patchMaterialRoughnessToggle(tarmac, 'tarmac_rough_v1');
    }
  }

  setLoading('Spawning Jolt WASM rally car…', 78);
  const car = new RallyCar(jolt, surfaceGrid, renderer.scene, world.spawnPos, world.spawnYaw);
  for (const rMat of car.rig.rubberMaterials) {
    rMat.roughness = 1.0;
    rMat.roughnessMap = roughnessMaps.rubberRoughnessMap;
    patchMaterialRoughnessToggle(rMat, 'rubber_rough_v1');
  }
  const cameraRig = new CameraRig(renderer.camera);
  cameraRig.snapToCar(car);

  // Physics wireframe chassis hull helper
  const hullWireGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.88, 1.12, 4.35));
  const hullWireMat = new THREE.LineBasicMaterial({ color: 0x34d399 });
  const hullWire = new THREE.LineSegments(hullWireGeo, hullWireMat);
  hullWire.visible = false;
  car.rig.chassisBody.add(hullWire);

  // Procedural Web Audio API synth + adaptive music (unlocked on first gesture)
  const audioBus = new AudioBus();
  const engineAudio = new EngineAudio(audioBus);
  const musicSynth = new MusicSynth(audioBus);

  const unlockAudio = (): void => audioBus.unlock();
  window.addEventListener('pointerdown', unlockAudio, { once: true });
  window.addEventListener('keydown', unlockAudio, { once: true });

  // Phase 2 Step 9: Pooled four-wheel snow plumes, ice chips & HDR sparks
  const particles = new ParticleSystem(renderer.scene);
  const impactVel = new THREE.Vector3();

  // Phase 2 Step 10: Volumetric headlight & roof lightpod beams (half-res detached DepthTexture pass)
  const volumetricHeadlights = new VolumetricHeadlights(
    renderer.camera,
    car.rig.headlightSockets,
    car.rig.roofPodSockets,
  );
  postProcessing.insertPassAfterRender(volumetricHeadlights.pass);

  // Phase 2 Step 11: Multi-shell plasma exhaust, rear PointLight, 4.5 HDR rotors & merged-pass heat shimmer
  const plasmaExhaust = new PlasmaExhaust(car);
  // Phase 2 Step 13: Velocity-based radial/depth-masked motion blur in the same merged EffectPass
  const motionBlur = new VelocityMotionBlurEffect();
  postProcessing.setFinalEffects([plasmaExhaust.heatShimmerEffect, motionBlur]);
  postProcessing.setSize(window.innerWidth, window.innerHeight);

  car.onShiftPop(() => engineAudio.playShiftPop());
  car.onImpact((evt) => {
    cameraRig.addShake(evt.strength * 0.75);
    engineAudio.playImpact(evt.strength, evt.isWallScrape);
    if (evt.isWallScrape || evt.strength > 0.55) {
      car.getWorldPosition(carWorldPos);
      car.getLinearVelocity(impactVel);
      particles.emitSparks(carWorldPos, impactVel, evt.strength);
    }
  });

  // Phase 3 Step 5: Replace heavy 1,536-tri PBR outer skirt with baked skyline billboard impostors
  const skylineReport = buildSkylineImpostors(populated?.group ?? null);

  // Phase 3 Step 3: Draw-call batching (terrain bands, HeroCar chassis, wheel spokes, gantry)
  const batchReport = runBatchManager(
    stageWorld?.splines ?? null,
    stageWorld?.group ?? null,
    populated?.group ?? null,
    car.rig,
  );

  // Phase 3 Step 1: Frustum culling audit (tight InstancedMesh/terrain bounds & spatial clustering)
  const frustumAudit = runFrustumAudit(renderer.scene);

  // Phase 3 Step 4: Distance-bucketed instanced LOD & micro-greeble compaction
  const lodManager = stageWorld ? new LODManager(renderer.scene, car.rig) : null;
  car.getWorldPosition(carWorldPos);
  lodManager?.update(carWorldPos, renderer.camera.position, true);

  // Phase 3 Step 2: 25-cell track-spline PVS & tunnel/town portal occlusion culling
  const sectorOcclusion =
    stageWorld && populated
      ? new SectorOcclusion(stageWorld.splines, [stageWorld.group, populated.group])
      : null;
  sectorOcclusion?.update(0);

  // Phase 3 Step 6: Baked indirect sky/sodium bounce lightmaps & crevice AO on uv1
  const lightmapReport = applyBakedLightmaps(populated?.group ?? null);

  setLoading('Pre-compiling WebGL2 shaders…', 88);
  await renderer.compileAsync();

  const telemetry = new TelemetryCollector();
  await telemetry.loadBuildStats();

  const input = new InputManager();
  const replayRecorder = new ReplayRecorder();
  const hud = new TelemetryHUD(uiRoot, telemetry);
  hud.setBadge(mode === 'proving' ? 'PHASE 3.10 · PROVING' : 'PHASE 3.10 · FINAL');
  const gameHud = new GameHUD(uiRoot);

  const hint = document.createElement('div');
  hint.className = 'phase-hint';
  hint.innerHTML =
    '<strong>WASD/Arrows</strong> Drive · <strong>Space</strong> Handbrake · <strong>Shift</strong> Boost · <strong>C</strong> Cam · <strong>R</strong> Respawn · <strong>F1</strong> Debug';
  uiRoot.append(hint);

  let stageTimeSec = 0;
  let finished = false;
  let currentProgressS = 0;
  let currentSector = stageWorld ? stageWorld.splines.getSectorAtS(0) : null;

  const sampleGroundY = (x: number, z: number): number =>
    stageWorld ? stageWorld.sampleTerrain(x, z).height : 0;

  const warpToS = (s: number): void => {
    if (!stageWorld) return;
    const clamped = THREE.MathUtils.clamp(s, 0.005, 0.99);
    const pt = stageWorld.splines.getPointAtS(clamped);
    const yaw = stageWorld.splines.getYawAtS(clamped);
    car.teleport({ x: pt.x, y: pt.y + 1.8, z: pt.z }, yaw);
    cameraRig.snapToCar(car);
    currentProgressS = clamped;
    currentSector = stageWorld.splines.getSectorAtS(clamped);
  };

  let syntheticBenchInput: { throttle: number; steer: number; boost: boolean; brake: number } | null = null;
  const syntheticSnap = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
    boost: false,
    resetPressed: false,
    cameraPressed: false,
  };
  const benchmark = new Phase3Benchmark({
    warpToS,
    setSyntheticInput: (inp) => {
      syntheticBenchInput = inp;
    },
    getTelemetry: () => telemetry,
    getLatestStats: () => telemetry.getLastFrameStats(),
  });

  const engine = new Engine(jolt, renderer, postProcessing, telemetry, hud, {
    onFixedUpdate: (dt, tick) => {
      const rawSnap = input.poll();
      let snap = rawSnap;
      if (syntheticBenchInput) {
        syntheticSnap.throttle = syntheticBenchInput.throttle;
        syntheticSnap.brake = syntheticBenchInput.brake;
        syntheticSnap.steer = syntheticBenchInput.steer;
        syntheticSnap.boost = syntheticBenchInput.boost;
        snap = syntheticSnap;
      }
      replayRecorder.recordFrame(tick, snap);

      if (snap.cameraPressed) {
        cameraRig.cycleMode();
      }
      if (snap.resetPressed) {
        car.getWorldPosition(carWorldPos);
        const rp = world.getRespawnPoint(carWorldPos.x, carWorldPos.z);
        car.teleport(rp.pos, rp.yaw);
        cameraRig.snapToCar(car);
        if (currentProgressS < 0.02) {
          stageTimeSec = 0;
          finished = false;
        }
      }

      car.setInput(snap);
      car.fixedUpdate(dt);

      // Update stage progress & sector triggers
      if (!finished) {
        stageTimeSec += dt;
      }
      if (stageWorld) {
        car.getWorldPosition(carWorldPos);
        const q = stageWorld.splines.query(carWorldPos.x, carWorldPos.z);
        currentProgressS = q.s;
        currentSector = stageWorld.splines.getSectorAtS(q.s);
        if (q.s >= 0.992 && !finished) {
          finished = true;
        }
      }
    },
    onAfterPhysicsStep: () => {
      car.snapshotPostStep();
    },
    onBeforeRender: () => {
      const hdriOn = ShaderUniformBus.uHDRIEnabled.value >= 0.5;
      if (hdriOn !== lastHdriEnabled) {
        lastHdriEnabled = hdriOn;
        eveningHdri.applyToggle(renderer.scene, hdriOn);
      }
      car.getWorldPosition(carWorldPos);
      sectorOcclusion?.update(currentProgressS);
      lodManager?.update(carWorldPos, renderer.camera.position);
      tireTracks.update(renderer.webgl, car);
      planarReflect?.update(renderer.webgl, renderer.scene, renderer.camera, currentProgressS);
      csm.update(carWorldPos, renderer.camera, ShaderUniformBus.uCSMEnabled.value >= 0.5);
      aoSystem.update(car, sampleGroundY);
    },
    onSyncVisuals: (alpha, frameDt) => {
      car.syncVisuals(alpha);
      plasmaExhaust.update(frameDt, car, renderer.camera);
      particles.update(frameDt, car);
      cameraRig.update(frameDt, car);
      motionBlur.updateFromCar(frameDt, car, renderer.camera);

      const vt = car.getTelemetry();
      engineAudio.update(frameDt, vt);
      musicSynth.update(frameDt, vt.speedKmh, vt.isBoosting, currentSector?.id === SectorId.AlpineTown);

      gameHud.tick(frameDt * 1000, vt, {
        mode,
        sector: currentSector,
        progressS: currentProgressS,
        stageTimeSec,
        finished,
        cameraMode: cameraRig.getMode(),
      });
    },
    onAfterFrame: () => {
      benchmark.onFrame();
    },
  });

  let debugPanelRef: DebugPanel | null = null;
  const photoMode = new PathTracedPhotoMode({
    uiRoot,
    renderer: renderer.webgl,
    scene: renderer.scene,
    camera: renderer.camera,
    envEquirect: eveningHdri.skyTexture,
    getCarPosition: (out) => car.getWorldPosition(out),
    onSuspendGameplay: (suspended) => {
      engine.setPaused(suspended);
      engine.setRenderSuspended(suspended);
    },
    onStatusChange: (active) => {
      debugPanelRef?.setPhotoModeActive(active);
    },
  });

  const debugPanel = new DebugPanel(uiRoot, telemetry, replayRecorder, {
    currentMode: mode,
    onSwitchMode: (nextMode) => {
      window.location.search = nextMode === 'proving' ? '?mode=proving' : '?mode=stage';
    },
    onJumpSector: warpToS,
    onRunBenchmark: (reportContainer) => {
      benchmark.start('Phase 3.10 Final', 'quick', undefined, reportContainer);
    },
    onToggleSteeringAssist: (enabled) => car.setSteeringAssist(enabled),
    onAudioVolume: (ch, val) => audioBus.setVolume(ch, val),
    onAudioMute: (muted) => audioBus.setMuted(muted),
    onTogglePhysicsWireframe: (enabled) => {
      hullWire.visible = enabled;
    },
    onTogglePhotoModeStub: (active) => {
      if (active) {
        void photoMode.enter();
      } else {
        photoMode.exit();
      }
    },
  });
  debugPanelRef = debugPanel;

  setLoading('Ready', 100);
  hideLoading();
  engine.start();

  // Read-only diagnostic hook + sector warp helper
  (window as unknown as Record<string, unknown>).__arcticRally = {
    phase: 3,
    step: 10,
    mode,
    chunks: stageWorld?.chunkCount ?? 1,
    frustumAudit,
    skylineSummary: {
      originalSkirtTris: skylineReport.originalSkirtTris,
      impostorTris: skylineReport.impostorTris,
      trisSaved: skylineReport.trisSaved,
      billboardCards: skylineReport.billboardCards,
    },
    lightmapSummary: {
      meshesPatched: lightmapReport.meshesPatched,
      materialsBound: lightmapReport.materialsBound,
      uv1AttributesAdded: lightmapReport.uv1AttributesAdded,
    },
    batchSummary: {
      terrainChunksBefore: batchReport.terrainChunksBefore,
      terrainBatchesAfter: batchReport.terrainBatchesAfter,
      carMeshesBefore: batchReport.carMeshesBefore,
      carMeshesAfter: batchReport.carMeshesAfter,
      wheelSpokesMerged: batchReport.wheelSpokesMerged,
      gantryMerged: batchReport.gantryMerged,
      totalDrawObjectsEliminated: batchReport.totalDrawObjectsEliminated,
    },
    getOcclusionStats: () => sectorOcclusion?.getStats() ?? null,
    getLODStats: () => lodManager?.getStats() ?? null,
    getParticleCounts: () => particles.getActiveCounts(),
    getCarTelemetry: () => car.getTelemetry(),
    getTelemetry: () => telemetry.computeSnapshot(),
    isLakeReflectionActive: () => planarReflect?.isActive() ?? false,
    isPhotoModeActive: () => photoMode.isActive(),
    runBenchmark: (label = 'Phase 3.10 Final', benchMode: 'quick' | 'full' = 'quick') =>
      benchmark.start(label, benchMode),
    getLastBenchmark: () => benchmark.lastReport,
    warpToS,
    respawn: () => car.reset(),
  };

  window.addEventListener('beforeunload', () => {
    window.removeEventListener('resize', onResizeSync);
    window.removeEventListener('resize', onPlanarResize);
    window.removeEventListener('pointerdown', unlockAudio);
    window.removeEventListener('keydown', unlockAudio);
    photoMode.dispose();
    engine.dispose();
    debugPanel.dispose();
    gameHud.dispose();
    hud.dispose();
    input.dispose();
    engineAudio.dispose();
    audioBus.dispose();
    volumetricHeadlights.dispose();
    plasmaExhaust.dispose();
    particles.dispose();
    lodManager?.dispose();
    batchReport.dispose();
    skylineReport.dispose();
    lightmapReport.dispose();
    car.dispose();
    csm.dispose();
    planarReflect?.dispose();
    aoSystem.dispose();
    tireTracks.dispose();
    roughnessMaps.dispose();
    eveningHdri.dispose();
    populated?.dispose();
    world.dispose();
    hullWireGeo.dispose();
    hullWireMat.dispose();
    postProcessing.dispose();
    renderer.dispose();
    jolt.dispose();
  });
}

boot().catch((err) => {
  console.error('[Arctic Rally Boot Error]', err);
  setLoading(`Boot failed: ${err instanceof Error ? err.message : String(err)}`, 100);
});
