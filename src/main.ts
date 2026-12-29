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
import { TireTrackSystem } from '@rendering/TireTrackSystem';
import { AmbientOcclusionSystem } from '@rendering/AmbientOcclusionSystem';
import { createRoughnessMapSet, patchMaterialRoughnessToggle } from '@rendering/RoughnessMaps';
import { createLayeredSurfaceSet } from '@rendering/LayeredSurfaceTextures';
import { applySnowSSSShader, createSnowSSSUniforms } from '@rendering/shaders/snowSSS';
import { PostProcessingPipeline } from '@effects/PostProcessingPipeline';
import { ParticleSystem } from '@effects/ParticleSystem';
import { DecalPool } from '@effects/DecalPool';
import { VolumetricHeadlights } from '@effects/VolumetricHeadlights';
import { PlasmaExhaust } from '@effects/PlasmaExhaust';
import { VelocityMotionBlurEffect } from '@effects/VelocityMotionBlur';
import { AnamorphicSunFlareEffect } from '@effects/AnamorphicSunFlare';
import { createBlizzardAtmosphere } from '@effects/BlizzardAtmosphere';
import { applyCarSnowAccumulation } from '@rendering/CarSnowAccumulation';
import { PathTracedPhotoMode } from '@rendering/PathTracedPhotoMode';
import { Phase3Benchmark } from '@perf/Phase3Benchmark';
import { runFrustumAudit } from '@perf/FrustumAuditor';
import { SectorOcclusion } from '@perf/SectorOcclusion';
import { runBatchManager } from '@perf/BatchManager';
import { LODManager } from '@perf/LODManager';
import { buildSkylineImpostors } from '@perf/SkylineImpostors';
import { buildWorldSpatialBVH } from '@perf/SpatialBVH';
import { OcclusionCuller } from '@perf/OcclusionCuller';
import { DynamicResolutionScaler } from '@perf/DynamicResolutionScaler';
import { batchStaticCarRig } from '@perf/BatchedMeshManager';
import { DebrisPool } from '@perf/DebrisPool';
import { buildOctahedralImpostors } from '@rendering/OctahedralImpostor';
import { buildBillboardStack } from '@rendering/BillboardStack';
import { JobSystem } from '@core/JobSystem';
import { applyBakedLightmaps } from '@rendering/BakedLightmaps';
import { TelemetryCollector } from '@perf/TelemetryCollector';
import { TelemetryHUD } from '@ui/TelemetryHUD';
import { DebugPanel } from '@ui/DebugPanel';
import { GameHUD } from '@ui/GameHUD';
import { MinimapHUD } from '@ui/MinimapHUD';
import { PauseMenu } from '@ui/PauseMenu';
import { TouchControls } from '@ui/TouchControls';
import {
  detectInitialQualityPreset,
  getViewportSize,
  isTouchPrimaryDevice,
  QUALITY_PRESETS,
  saveQualityPreset,
  type QualityPresetId,
} from '@perf/QualityPreset';
import { RallyCar } from '@vehicle/RallyCar';
import { buildHeroCarRigFromGLB, type HeroCarRig } from '@vehicle/HeroCarMesh';
import { loadOptimizedGLB } from '@rendering/AssetLoader';
import { CameraRig } from '@vehicle/CameraRig';
import { buildProvingGround, type WorldEnvironment } from '@world/ProvingGround';
import { buildAlpineStageTerrain, type StageWorld } from '@world/TerrainGenerator';
import { buildRoadRibbon, type RoadRibbonResult } from '@world/RoadRibbon';
import { populateAlpineWorld, type PopulatedWorld } from '@world/WorldPopulator';
import { loadWorldAssetKits, type WorldAssetKits } from '@world/WorldAssetKits';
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
  let activePresetId: QualityPresetId = detectInitialQualityPreset(params);
  let activePreset = QUALITY_PRESETS[activePresetId];
  const defaultTouchEnabled = params.get('touch') === '1' || (params.get('touch') !== '0' && isTouchPrimaryDevice());
  if (defaultTouchEnabled) {
    document.body.classList.add('is-touch-ui');
  }

  setLoading('Loading Jolt Physics WASM…', 18);
  const jolt = await JoltManager.create();

  setLoading('Initializing WebGL2 renderer…', 34);
  const renderer = new Renderer(canvas, {
    maxDpr: activePreset.maxDpr,
    farPlane: activePreset.cameraFar,
  });
  const postProcessing = new PostProcessingPipeline(renderer.webgl, renderer.scene, renderer.camera, {
    multisampling: activePreset.msaaSamples,
    bloomLevels: activePreset.bloomLevels,
  });

  const onResizeSync = (): void => {
    const vp = getViewportSize();
    postProcessing.setSize(vp.width, vp.height);
  };
  window.addEventListener('resize', onResizeSync);
  window.visualViewport?.addEventListener('resize', onResizeSync);

  // Phase 2 Step 5: Procedural Evening HDRI Sky, PMREM IBL & matching FogExp2
  const eveningHdri = createEveningHDRI(renderer.webgl);
  eveningHdri.setFogDensityOverride(activePreset.fogDensity);
  let lastHdriEnabled = ShaderUniformBus.uHDRIEnabled.value >= 0.5;
  eveningHdri.applyToggle(renderer.scene, lastHdriEnabled);

  const hemi = new THREE.HemisphereLight(0xb8d4ff, 0x263549, 0.92);
  const rim = new THREE.DirectionalLight(0x6fb7ff, 0.55);
  rim.position.set(-140, 80, 180);
  renderer.scene.add(hemi, rim);

  // Phase 2 Step 6: 3-tier texel-snapped Cascaded Shadow Maps (2048/1024/1024)
  const csm = new ShadowCascadeSystem(renderer.webgl, renderer.scene, eveningHdri.sunDirection, 0xffcb99);
  csm.setLowSpecMode(activePreset.lowSpecShadows);

  // Phase 2 Step 4: Dynamic car contact shadow + static grounding AO skirts
  const aoSystem = new AmbientOcclusionSystem(renderer.scene);

  // Multi-layer seamless 512x512 PBR surface textures (snow macro/micro, Voronoi gravel/rock, ice, asphalt)
  const maxAniso = Math.min(renderer.webgl.capabilities.getMaxAnisotropy(), activePreset.maxAnisotropy);
  const layeredSurfaces = createLayeredSurfaceSet(maxAniso);

  // RDR2-style scrolling tire-track heightmap + POM + self-shadowing + vertex-displaced snow berm clipmap
  const tireTracks = new TireTrackSystem();
  tireTracks.setSunDirection(eveningHdri.sunDirection);

  // Build selected world environment
  const surfaceGrid = new SurfaceGrid();
  let world: WorldEnvironment;
  let stageWorld: StageWorld | null = null;
  let populated: PopulatedWorld | null = null;
  let roadRibbon: RoadRibbonResult | null = null;
  let worldKits: WorldAssetKits | null = null;

  if (mode === 'proving') {
    setLoading('Building 400×400m Proving Ground…', 55);
    world = buildProvingGround(jolt, renderer.scene);
  } else {
    // Download all 4 Blender GLB kits concurrently while building terrain & Jolt heightfields
    const kitsPromise = loadWorldAssetKits(renderer.webgl);
    setLoading('Generating alpine terrain & Jolt heightfields…', 50);
    stageWorld = buildAlpineStageTerrain(jolt, renderer.scene, activePreset.terrainVisIntervals);
    world = stageWorld;
    setLoading('Sculpting rally roadbed & corner stakes…', 58);
    roadRibbon = buildRoadRibbon(
      stageWorld.splines,
      stageWorld.sampleTerrain,
      maxAniso,
      layeredSurfaces,
      tireTracks,
    );
    renderer.scene.add(roadRibbon.group);
    tireTracks.attachBermClipmap(renderer.scene, (x, z) => stageWorld!.sampleTerrain(x, z).height);
    setLoading('Loading Blender world kits (foliage, tunnels, town, street)…', 66);
    worldKits = await kitsPromise;
    setLoading('Populating tunnels, town, pines & greebles…', 70);
    populated = populateAlpineWorld(jolt, stageWorld, renderer.scene, 42, aoSystem, worldKits);
  }

  surfaceGrid.setSampler((x, z) => world.sampleSurfaceId(x, z));

  // Phase 2 Step 1, 2 & 8: Tire-Track POM + PBR Roughness Maps + Layered Tiling + Fake Snow SSS
  const roughnessMaps = createRoughnessMapSet();
  const sssUniforms = createSnowSSSUniforms();
  for (const mat of world.terrainMaterials) {
    tireTracks.patchTerrainMaterial(mat, roughnessMaps.terrainDetailTex, mode === 'stage', layeredSurfaces);
    applySnowSSSShader(mat, sssUniforms, mode === 'stage');
  }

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

  setLoading('Loading Blender rally car GLB…', 72);
  let heroCarRig: HeroCarRig | undefined;
  try {
    const glbScene = await loadOptimizedGLB('/assets/models/rally_car.glb?v=2', renderer.webgl);
    heroCarRig = buildHeroCarRigFromGLB(glbScene, maxAniso);
    console.info('[Arctic Rally] Loaded custom rally_car.glb (v2) successfully.');
  } catch (err) {
    console.warn('[Arctic Rally] Falling back to procedural rally car mesh:', err);
  }

  setLoading('Spawning Jolt WASM rally car…', 78);
  const car = new RallyCar(jolt, surfaceGrid, renderer.scene, world.spawnPos, world.spawnYaw, heroCarRig);
  for (const rMat of car.rig.rubberMaterials) {
    if (!rMat.roughnessMap) {
      rMat.roughness = 1.0;
      rMat.roughnessMap = roughnessMaps.rubberRoughnessMap;
      patchMaterialRoughnessToggle(rMat, 'rubber_rough_v1');
    }
  }
  const cameraRig = new CameraRig(renderer.camera);
  cameraRig.snapToCar(car);

  // Physics wireframe chassis hull helper (matches shifted 1.88 x 0.88 x 4.30 m Jolt box at Y=+0.30)
  const hullWireGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.88, 0.88, 4.30));
  const hullWireMat = new THREE.LineBasicMaterial({ color: 0x34d399 });
  const hullWire = new THREE.LineSegments(hullWireGeo, hullWireMat);
  hullWire.position.y = 0.30;
  hullWire.visible = false;
  car.rig.chassisBody.add(hullWire);

  // Procedural Web Audio API synth + adaptive music (unlocked on first gesture)
  const audioBus = new AudioBus();
  const engineAudio = new EngineAudio(audioBus);
  const musicSynth = new MusicSynth(audioBus);

  let wakeLockSentinel: { release(): Promise<void> } | null = null;
  const requestWakeLock = (): void => {
    const wl = (navigator as Navigator & {
      wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> };
    }).wakeLock;
    if (!wl || wakeLockSentinel || !document.body.classList.contains('is-touch-ui')) return;
    wl.request('screen')
      .then((s) => {
        wakeLockSentinel = s;
      })
      .catch(() => {});
  };
  const releaseWakeLock = (): void => {
    if (!wakeLockSentinel) return;
    void wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
  };

  const unlockAudio = (): void => {
    audioBus.unlock();
    requestWakeLock();
  };
  window.addEventListener('pointerdown', unlockAudio, { once: true });
  window.addEventListener('touchstart', unlockAudio, { once: true, passive: true });
  window.addEventListener('keydown', unlockAudio, { once: true });

  // RDR2 dynamic frost/snow accumulation on upward-facing body panels & rocker splash zones
  const carSnowAccum = applyCarSnowAccumulation(car.rig.chassisBody);
  const blizzardVelTmp = new THREE.Vector3();
  const blizzardFwdTmp = new THREE.Vector3();
  const blizzard = createBlizzardAtmosphere(renderer.scene, renderer.webgl.getPixelRatio());
  blizzard.setDensity(activePreset.blizzardDensity);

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
  // Asphalt 8 extras: depth-occluded anamorphic sun lens flare merged into the same final EffectPass
  const sunFlare = new AnamorphicSunFlareEffect();
  postProcessing.setFinalEffects([plasmaExhaust.heatShimmerEffect, motionBlur, sunFlare]);
  const initialVp = getViewportSize();
  postProcessing.setSize(initialVp.width, initialVp.height);

  // Asphalt 8 extras: Auto Dynamic Resolution Scaling (0.72x-1.00x backing scale, zero shader recompiles)
  const drs = new DynamicResolutionScaler({
    onScaleChanged: (scale) => {
      renderer.setPixelRatioScale(scale);
      const vp = getViewportSize();
      postProcessing.setSize(vp.width, vp.height);
    },
  });
  drs.setEnabled(activePreset.drsEnabled);

  // Phase 4 Step 5: Zero-allocation instanced snow/ice debris chunk pool + procedural world decals
  const debrisPool = new DebrisPool(renderer.scene);
  const decalPool = new DecalPool(renderer.scene);
  const skidWheelPos = new THREE.Vector3();
  const skidNormalUp = new THREE.Vector3(0, 1, 0);
  const lastSkidPos = [
    new THREE.Vector3(1e9, 0, 1e9),
    new THREE.Vector3(1e9, 0, 1e9),
    new THREE.Vector3(1e9, 0, 1e9),
    new THREE.Vector3(1e9, 0, 1e9),
  ];
  let engineRef: Engine | null = null;

  car.onShiftPop(() => engineAudio.playShiftPop());
  car.onImpact((evt) => {
    // 1. Directional AAA damped-spring camera recoil + trauma^2 shake
    cameraRig.addImpactImpulse(evt.strength, evt.contactNormal, evt.isLanding, evt.isSolidHit);

    // 2. Hitstop (hitlag) strictly on heavy solid impacts (cooldown inside Engine prevents scrape stutter)
    if (evt.isSolidHit && evt.strength > 0.42) {
      engineRef?.triggerHitstop(0.032 + evt.strength * 0.048);
    }

    engineAudio.playImpact(evt.strength, evt.isWallScrape);
    car.getLinearVelocity(impactVel);

    // 3. Exact world-space contact-point sparks, dust clouds & material-matched splinters
    const isHardSurface = evt.material === 'metal' || evt.material === 'concrete' || evt.material === 'rock';
    if ((evt.isWallScrape || evt.isSolidHit) && isHardSurface) {
      particles.emitSparksAtContact(evt.contactPoint, evt.contactNormal, impactVel, evt.strength);
    } else if (evt.isWallScrape && evt.strength > 0.55) {
      particles.emitSparks(evt.contactPoint, impactVel, evt.strength);
    }
    if (evt.isSolidHit || evt.isLanding) {
      particles.emitMaterialBurst(evt.contactPoint, evt.contactNormal, impactVel, evt.strength, evt.material);
    }

    // 4. Projected world decal (wall scrape/scorch on concrete/metal/rock, bark gouge on wood)
    if ((evt.isSolidHit || evt.isWallScrape) && evt.material !== 'snow') {
      decalPool.stampImpact(evt.contactPoint, evt.contactNormal, impactVel, evt.strength, evt.material);
    }

    // 5. Physical ballistic debris chunks bursting from the exact contact point along the outward normal
    const count = Math.min(10, Math.max(2, Math.round(evt.strength * 8)));
    for (let i = 0; i < count; i++) {
      debrisPool.spawn(
        evt.contactPoint.x + evt.contactNormal.x * 0.14 + (Math.random() - 0.5) * 0.5,
        evt.contactPoint.y + evt.contactNormal.y * 0.14 + Math.random() * 0.25,
        evt.contactPoint.z + evt.contactNormal.z * 0.14 + (Math.random() - 0.5) * 0.5,
        impactVel.x * 0.35 + evt.contactNormal.x * (2.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 4.5,
        2.0 + Math.random() * 4.8 * Math.max(0.4, evt.strength),
        impactVel.z * 0.35 + evt.contactNormal.z * (2.5 + Math.random() * 3.5) + (Math.random() - 0.5) * 4.5,
        0.65 + Math.random() * 0.85,
        0.85 + Math.random() * 0.75,
      );
    }
  });

  // Phase 3 Step 5: Replace heavy 1,536-tri PBR outer skirt with baked skyline billboard impostors
  const skylineReport = buildSkylineImpostors(populated?.group ?? null, eveningHdri.sunDirection);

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
  // IMPORTANT: construct LODManager here to snapshot full srcMatrices, but defer initial
  // compaction until AFTER OctahedralImpostor / BillboardStack read full PineHero_* transforms.
  const lodManager = stageWorld ? new LODManager(renderer.scene, car.rig) : null;

  // Phase 3 Step 2: 25-cell track-spline PVS & tunnel/town portal occlusion culling
  const sectorOcclusion =
    stageWorld && populated
      ? new SectorOcclusion(
          stageWorld.splines,
          [stageWorld.group, populated.group, ...(roadRibbon ? [roadRibbon.group] : [])],
          activePreset.pvs,
        )
      : null;

  // Phase 4 Step 3: THREE.BatchedMesh consolidation for custom Car v2 multi-material static sub-meshes
  const carBatchReport = batchStaticCarRig(car.rig);

  // Phase 3 Step 6: Baked indirect sky/sodium bounce lightmaps & crevice AO on uv1
  const lightmapReport = applyBakedLightmaps(populated?.group ?? null);

  // Phase 4 Step 7: True 8x8 Hemi-Octahedral Impostors for distant pine trees & boulders
  const octaImpostors =
    stageWorld && populated
      ? buildOctahedralImpostors(
          renderer.webgl,
          renderer.scene,
          eveningHdri.sunDirection,
          0x2f435e,
          0.000056,
          worldKits?.foliage.pineProto ?? null,
          worldKits?.foliage.boulderProto ?? null,
        )
      : null;
  octaImpostors?.setDistanceRange(activePreset.lod.impostorMinDist, activePreset.lod.impostorMaxDist);
  octaImpostors?.update(renderer.camera.position);

  // Combined Tier 2 (Crossed-Card shrubs) + Tier 3 (Classic Y-rotating far trees & light halos)
  const billboardStack =
    stageWorld && populated
      ? buildBillboardStack(
          renderer.scene,
          stageWorld.splines,
          stageWorld.sampleTerrain,
          0x2f435e,
          0.000056,
          Boolean(worldKits?.foliage.pineSmall),
        )
      : null;
  billboardStack?.setClassicBillboardsEnabled(activePreset.classicTreeBillboards);
  billboardStack?.update(renderer.camera.position);

  // Phase 4 Step 1 & 2: Unified Flat 3D Spatial BVH + Exact Frustum & Conservative Hi-Z Occlusion Culler
  const spatialBVH =
    stageWorld && populated
      ? buildWorldSpatialBVH([stageWorld.group, populated.group, ...(roadRibbon ? [roadRibbon.group] : [])])
      : null;
  const bvhDebug = spatialBVH?.createDebugWireframe(5) ?? null;
  if (bvhDebug) renderer.scene.add(bvhDebug.mesh);
  const occlusionCuller = spatialBVH
    ? new OcclusionCuller(spatialBVH, (obj) => sectorOcclusion?.isObjectVisible(obj) ?? true)
    : null;
  if (occlusionCuller) occlusionCuller.enabled = activePreset.hiZEnabled;
  let getProgressSRef = (): number => 0;

  const applyQualityPreset = (id: QualityPresetId, persist = true): void => {
    const preset = QUALITY_PRESETS[id];
    const isMobile = id === 'mobile';
    activePresetId = id;
    activePreset = preset;
    if (persist) saveQualityPreset(id);

    renderer.setMaxDpr(preset.maxDpr);
    renderer.setFarPlane(preset.cameraFar);
    const vp = getViewportSize();
    postProcessing.setSize(vp.width, vp.height);

    eveningHdri.setFogDensityOverride(preset.fogDensity);
    csm.setLowSpecMode(preset.lowSpecShadows);
    drs.setEnabled(preset.drsEnabled);
    blizzard.setDensity(preset.blizzardDensity);
    if (occlusionCuller) occlusionCuller.enabled = preset.hiZEnabled;

    ShaderUniformBus.uBloomEnabled.value = preset.bloomEnabled ? 1.0 : 0.0;
    ShaderUniformBus.uVolumetricLightsEnabled.value = preset.volumetricLightsEnabled ? 1.0 : 0.0;
    ShaderUniformBus.uMotionBlurEnabled.value = preset.motionBlurEnabled ? 1.0 : 0.0;
    sunFlare.setEnabled(preset.sunFlareEnabled);

    renderer.camera.getWorldDirection(blizzardFwdTmp);
    lodManager?.setConeCull(isMobile);
    lodManager?.applyPreset(preset.lod);
    car.getWorldPosition(carWorldPos);
    lodManager?.update(carWorldPos, renderer.camera.position, true, blizzardFwdTmp);

    sectorOcclusion?.applyPreset(preset.pvs);
    sectorOcclusion?.update(getProgressSRef());

    const fogColorHex = ShaderUniformBus.uHDRIEnabled.value >= 0.5 ? 0x2f435e : 0x20324a;
    octaImpostors?.setConeCull(isMobile);
    octaImpostors?.setDistanceRange(preset.lod.impostorMinDist, preset.lod.impostorMaxDist);
    octaImpostors?.setFog(fogColorHex, preset.fogDensity);
    octaImpostors?.update(renderer.camera.position, blizzardFwdTmp);

    billboardStack?.setMobileMode(isMobile);
    billboardStack?.setClassicBillboardsEnabled(preset.classicTreeBillboards);
    billboardStack?.setFog(fogColorHex, preset.fogDensity);
    billboardStack?.update(renderer.camera.position);
  };
  applyQualityPreset(activePresetId, false);

  // Phase 4 Step 6: Multithreaded Web Worker Job System (SharedArrayBuffer/COOP-COEP + transferable fallback)
  const jobSystem = new JobSystem();

  setLoading('Pre-compiling WebGL2 shaders…', 88);
  await renderer.compileAsync();

  const telemetry = new TelemetryCollector();
  await telemetry.loadBuildStats();

  const input = new InputManager();
  const replayRecorder = new ReplayRecorder();
  const hud = new TelemetryHUD(uiRoot, telemetry);
  hud.setBadge(mode === 'proving' ? 'PHASE 4.0 · PROVING' : 'PHASE 4.0 · OPTIMIZED');
  const gameHud = new GameHUD(uiRoot);
  const minimap = stageWorld ? new MinimapHUD(uiRoot, stageWorld.splines) : null;
  const onMinimapKey = (e: KeyboardEvent): void => {
    if (e.code === 'KeyM' && !e.repeat) {
      minimap?.toggleMode();
    }
  };
  window.addEventListener('keydown', onMinimapKey);

  const hint = document.createElement('div');
  hint.className = 'phase-hint';
  hint.innerHTML =
    '<strong>WASD/Arrows</strong> Drive · <strong>Space</strong> Handbrake · <strong>Shift</strong> Boost · <strong>C</strong> Cam · <strong>M</strong> Map · <strong>R</strong> Respawn · <strong>Esc</strong> Pause · <strong>F1</strong> Debug';
  uiRoot.append(hint);

  const stageLengthKm = stageWorld ? stageWorld.splines.totalLengthM / 1000 : 0.4;
  let stageTimeSec = 0;
  let lapTimeSec = 0;
  let bestLapSec: number | null = null;
  let lap = 1;
  let finished = false;
  let currentProgressS = 0;
  getProgressSRef = () => currentProgressS;
  let currentSector = stageWorld ? stageWorld.splines.getSectorAtS(0) : null;
  const carHeadingFwd = new THREE.Vector3();
  const carHeadingQuat = new THREE.Quaternion();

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

  let touchControlsRef: TouchControls | null = null;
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
        car.getPhysicsPosition(carWorldPos);
        const rp = world.getRespawnPoint(carWorldPos.x, carWorldPos.z);
        car.teleport(rp.pos, rp.yaw);
        cameraRig.snapToCar(car);
        if (currentProgressS < 0.02 && lap === 1) {
          stageTimeSec = 0;
          lapTimeSec = 0;
          finished = false;
        }
      }

      car.setInput(snap);
      car.fixedUpdate(dt);

      // Update closed-loop lap progress & sector triggers
      stageTimeSec += dt;
      lapTimeSec += dt;
      if (stageWorld) {
        car.getPhysicsPosition(carWorldPos);
        const q = stageWorld.splines.query(carWorldPos.x, carWorldPos.z);
        // Clean forward lap wrap check (prevents reversing across Start/Finish from counting a lap)
        if (currentProgressS > 0.85 && q.s < 0.15 && lapTimeSec > 10.0) {
          if (bestLapSec === null || lapTimeSec < bestLapSec) {
            bestLapSec = lapTimeSec;
          }
          lap++;
          lapTimeSec = 0;
        }
        currentProgressS = q.s;
        currentSector = stageWorld.splines.getSectorAtS(q.s);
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
        const fogColorHex = hdriOn ? 0x2f435e : 0x20324a;
        octaImpostors?.setFog(fogColorHex, activePreset.fogDensity);
        billboardStack?.setFog(fogColorHex, activePreset.fogDensity);
      }
      car.getWorldPosition(carWorldPos);
      sectorOcclusion?.update(currentProgressS);
      csm.update(carWorldPos, renderer.camera, ShaderUniformBus.uCSMEnabled.value >= 0.5);
      occlusionCuller?.update(renderer.camera);
      renderer.camera.getWorldDirection(blizzardFwdTmp);
      lodManager?.update(carWorldPos, renderer.camera.position, false, blizzardFwdTmp);
      skylineReport.update(renderer.camera.position);
      octaImpostors?.update(renderer.camera.position, blizzardFwdTmp);
      billboardStack?.update(renderer.camera.position);
      tireTracks.update(renderer.webgl, car);
      aoSystem.update(car, sampleGroundY);
    },
    onSyncVisuals: (alpha, frameDt) => {
      if (engine.isPaused()) return;
      car.syncVisuals(alpha);
      cameraRig.update(frameDt, car, sampleGroundY);
      renderer.camera.updateMatrixWorld();
      plasmaExhaust.update(frameDt, car, renderer.camera);
      particles.update(frameDt, car);
      debrisPool.update(frameDt);
      motionBlur.updateFromCar(frameDt, car, renderer.camera);
      sunFlare.updateFromSun(frameDt, eveningHdri.sunDirection, renderer.camera);
      drs.update(frameDt);

      const vt = car.getTelemetry();
      let powderWheels = 0;
      for (let wi = 0; wi < 4; wi++) {
        const w = vt.wheels[wi];
        if (w.grounded && w.surfaceId === SURFACE_IDS.DEEP_POWDER) powderWheels++;
        // Persistent rubber/slush skid marks on wet tarmac/concrete during hard braking or drifts
        if (w.grounded && w.surfaceId === SURFACE_IDS.WET_TARMAC && w.slipRatio > 0.35 && vt.speedKmh > 18) {
          car.rig.wheels[wi].getWorldPosition(skidWheelPos);
          skidWheelPos.y -= 0.33;
          if (skidWheelPos.distanceToSquared(lastSkidPos[wi]) > 0.85) {
            car.getLinearVelocity(blizzardVelTmp);
            decalPool.stampSkid(skidWheelPos, skidNormalUp, blizzardVelTmp, 1.15, 0.34);
            lastSkidPos[wi].copy(skidWheelPos);
          }
        }
      }
      carSnowAccum.update(frameDt, vt.speedKmh, powderWheels);
      car.getWorldPosition(carWorldPos);
      car.getLinearVelocity(blizzardVelTmp);
      populated?.updateTreeSnowDrops(frameDt, carWorldPos, vt.speedKmh, debrisPool);
      populated?.updateBreakables(frameDt, carWorldPos, blizzardVelTmp, vt.speedKmh, debrisPool, (strength) => {
        cameraRig.addShake(strength * 0.45);
        engineAudio.playImpact(strength, false);
      });
      renderer.camera.getWorldDirection(blizzardFwdTmp);
      blizzard.update(ShaderUniformBus.uTime.value, renderer.camera.position, blizzardVelTmp, blizzardFwdTmp);

      engineAudio.update(frameDt, vt);
      musicSynth.update(frameDt, vt.speedKmh, vt.isBoosting, currentSector?.id === SectorId.AlpineTown);

      if (minimap) {
        car.getWorldPosition(carWorldPos);
        car.getWorldQuaternion(carHeadingQuat);
        carHeadingFwd.set(0, 0, 1).applyQuaternion(carHeadingQuat);
        const screenHeading = Math.atan2(carHeadingFwd.z, carHeadingFwd.x);
        minimap.update(frameDt * 1000, carWorldPos.x, carWorldPos.z, screenHeading, lap, bestLapSec);
      }

      gameHud.tick(frameDt * 1000, vt, {
        mode,
        sector: currentSector,
        progressS: currentProgressS,
        stageLengthKm,
        lap,
        stageTimeSec: lapTimeSec,
        finished,
        cameraMode: cameraRig.getMode(),
      });
      touchControlsRef?.tick(frameDt * 1000, vt);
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
      audioBus.setPaused(suspended);
      input.clear();
    },
    onStatusChange: (active) => {
      debugPanelRef?.setPhotoModeActive(active);
    },
  });

  let pauseMenuRef: PauseMenu | null = null;
  const debugPanel = new DebugPanel(uiRoot, telemetry, replayRecorder, {
    currentMode: mode,
    allowPhotoMode: activePreset.allowPhotoMode,
    onSwitchMode: (nextMode) => {
      window.location.search = nextMode === 'proving' ? '?mode=proving' : '?mode=stage';
    },
    onJumpSector: warpToS,
    onRunBenchmark: (reportContainer) => {
      benchmark.start('Phase 4.0 Optimized', 'quick', undefined, reportContainer);
    },
    onToggleHiZ: (enabled) => {
      if (occlusionCuller) occlusionCuller.enabled = enabled;
      const st = occlusionCuller?.getStats();
      return st
        ? `Hi-Z ${enabled ? 'ON' : 'OFF'} · frustumCulled=${st.frustumCulled} hiZCulled=${st.hiZCulled} visible=${st.visibleItems}/${st.totalItems}`
        : 'Hi-Z unavailable (proving mode).';
    },
    onToggleOctaImpostors: (enabled) => {
      octaImpostors?.setEnabled(enabled);
      lodManager?.setImpostorMode(enabled);
      car.getWorldPosition(carWorldPos);
      lodManager?.update(carWorldPos, renderer.camera.position, true);
      octaImpostors?.update(renderer.camera.position);
      const st = octaImpostors?.getAtlasStats();
      return st
        ? `Tier 1 Octahedral ${enabled ? 'ON' : 'OFF'} · ${st.archetypes}×(${st.grid}×${st.grid}) atlas, active=${st.activeImpostors}`
        : 'Impostors unavailable (proving mode).';
    },
    onToggleCrossedCards: (enabled) => {
      billboardStack?.setCrossedCardsEnabled(enabled);
      const st = billboardStack?.getStats();
      return st
        ? `Tier 2 Crossed Cards ${enabled ? 'ON' : 'OFF'} · shrubs=${st.crossedCardsCount}`
        : 'Crossed cards unavailable.';
    },
    onToggleClassicBillboards: (enabled) => {
      billboardStack?.setClassicBillboardsEnabled(enabled);
      billboardStack?.update(renderer.camera.position);
      const st = billboardStack?.getStats();
      return st
        ? `Tier 3 Classic Billboards ${enabled ? 'ON' : 'OFF'} · trees=${st.classicTreesActive} halos=${st.haloBillboardsCount}`
        : 'Classic billboards unavailable.';
    },
    onToggleBVHDebug: (enabled) => {
      if (bvhDebug) bvhDebug.mesh.visible = enabled;
    },
    onToggleAutoDRS: (enabled) => {
      drs.setEnabled(enabled);
      return `Auto DRS ${drs.getStatusLabel()} · ladder [100/90/80/72%]`;
    },
    onToggleSunFlare: (enabled) => {
      sunFlare.setEnabled(enabled);
      return `Anamorphic Sun Flare ${enabled ? 'ON' : 'OFF'} (depth-occluded, merged pass)`;
    },
    onToggleLowSpecShadows: (enabled) => {
      csm.setLowSpecMode(enabled);
      return `Shadows: ${enabled ? '1-CSM Fast (C0 4096px only)' : '3-CSM Ultra (4096/2048/2048)'} · active=${csm.getActiveCascadeCount()}`;
    },
    getJobSystemStatus: () => {
      const js = jobSystem.getStats();
      return `Workers=${js.workerCount} · SAB=${js.sharedArrayBufferSupported} · Isolated=${js.crossOriginIsolated} · jobs=${js.completedJobs} (${js.lastJobMs.toFixed(2)}ms)`;
    },
    onToggleSteeringAssist: (enabled) => car.setSteeringAssist(enabled),
    onAudioVolume: (ch, val) => audioBus.setVolume(ch, val),
    onAudioMute: (muted) => audioBus.setMuted(muted),
    onTogglePhysicsWireframe: (enabled) => {
      hullWire.visible = enabled;
    },
    onTogglePhotoModeStub: (active) => {
      if (active) {
        pauseMenuRef?.setOpen(false);
        void photoMode.enter();
      } else {
        photoMode.exit();
      }
    },
  });
  debugPanelRef = debugPanel;

  const respawnCar = (): void => {
    car.getWorldPosition(carWorldPos);
    const rp = world.getRespawnPoint(carWorldPos.x, carWorldPos.z);
    car.teleport(rp.pos, rp.yaw);
    cameraRig.snapToCar(car);
  };

  const toggleFullscreen = (): void => {
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
      return;
    }
    const el = document.documentElement;
    if (typeof el.requestFullscreen === 'function') {
      void el.requestFullscreen({ navigationUI: 'hide' }).then(() => {
        const ori = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        void ori?.lock?.('landscape')?.catch(() => {});
      }).catch(() => {});
    }
  };

  const touchControls = new TouchControls(uiRoot, defaultTouchEnabled, {
    input,
    isPaused: () => engine.isPaused(),
    onPause: () => pauseMenuRef?.toggle(),
    onCamera: () => input.triggerCameraCycle(),
    onRespawn: () => respawnCar(),
    onToggleMute: () => {
      const next = !audioBus.volumes.muted;
      audioBus.setMuted(next);
      return next;
    },
    onToggleFullscreen: toggleFullscreen,
    onFirstGesture: unlockAudio,
  });
  touchControlsRef = touchControls;

  const pauseMenu = new PauseMenu(uiRoot, {
    currentMode: mode,
    audioBus,
    allowPhotoMode: activePreset.allowPhotoMode,
    getQualityPreset: () => activePresetId,
    onSelectQualityPreset: (id) => {
      applyQualityPreset(id, true);
    },
    getTouchSettings: () => touchControls.getSettings(),
    onSetTouchEnabled: (enabled) => {
      touchControls.setEnabled(enabled);
      if (enabled) requestWakeLock();
      else releaseWakeLock();
    },
    onSetTouchMode: (nextMode) => {
      touchControls.setMode(nextMode);
    },
    onSetAutoAccel: (autoAccel) => {
      touchControls.setAutoAccel(autoAccel);
    },
    onRecalibrateTilt: () => {
      void touchControls.enableTiltAndRecalibrate();
    },
    onToggleMobileTelemetry: () => {
      return document.body.classList.toggle('show-mobile-telemetry');
    },
    onToggleMobileDebug: () => {
      return document.body.classList.toggle('show-mobile-debug');
    },
    getStats: () => {
      const vt = car.getTelemetry();
      return {
        sectorLabel: currentSector ? `S${currentSector.id}` : 'FREE',
        lap,
        lapTimeSec,
        bestLapSec,
        speedKmh: vt.speedKmh,
      };
    },
    onPauseChange: (paused) => {
      engine.setPaused(paused || rotateOverlayVisible);
      audioBus.setPaused(paused || rotateOverlayVisible);
      input.setPaused(paused || rotateOverlayVisible);
      input.clear();
      touchControls.clearPointers();
      touchControls.setMutedVisual(audioBus.volumes.muted);
    },
    onRestart: () => {
      if (stageWorld) {
        warpToS(0.008);
        stageTimeSec = 0;
        lapTimeSec = 0;
        lap = 1;
        finished = false;
      } else {
        car.reset();
        cameraRig.snapToCar(car);
        stageTimeSec = 0;
        lapTimeSec = 0;
      }
    },
    onRespawn: respawnCar,
    onOpenPhotoMode: () => {
      void photoMode.enter();
    },
    onSwitchMode: (nextMode) => {
      window.location.search = nextMode === 'proving' ? '?mode=proving' : '?mode=stage';
    },
  });
  pauseMenuRef = pauseMenu;

  const onEscapeKey = (e: KeyboardEvent): void => {
    if (e.code !== 'Escape' || e.repeat) return;
    e.preventDefault();
    if (photoMode.isActive()) {
      photoMode.exit();
      return;
    }
    pauseMenu.toggle();
  };
  window.addEventListener('keydown', onEscapeKey);

  // Mobile lifecycle: pause & clear stuck inputs when app/tab goes background
  const onVisibilityChange = (): void => {
    if (document.hidden) {
      input.clear();
      touchControls.clearPointers();
      releaseWakeLock();
      if (!pauseMenu.isOpen() && !photoMode.isActive()) {
        pauseMenu.setOpen(true);
      }
      audioBus.ctx?.suspend().catch(() => {});
    } else {
      if (!pauseMenu.isOpen() && !photoMode.isActive() && !rotateOverlayVisible) {
        audioBus.ctx?.resume().catch(() => {});
      }
      requestWakeLock();
    }
  };
  const onPageHide = (): void => {
    input.clear();
    touchControls.clearPointers();
    releaseWakeLock();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  // WebGL context loss recovery banner (common on mobile OS memory pressure)
  const contextLostBanner = document.getElementById('context-lost-banner');
  const contextReloadBtn = document.getElementById('context-reload-btn');
  const onContextLost = (e: Event): void => {
    e.preventDefault();
    input.clear();
    touchControls.clearPointers();
    engine.setPaused(true);
    engine.setRenderSuspended(true);
    audioBus.setPaused(true);
    if (contextLostBanner) contextLostBanner.hidden = false;
  };
  const onContextRestored = (): void => {
    if (contextLostBanner) contextLostBanner.hidden = true;
    if (photoMode.isActive()) return;
    engine.setRenderSuspended(false);
    const shouldStayPaused = pauseMenu.isOpen() || rotateOverlayVisible;
    engine.setPaused(shouldStayPaused);
    audioBus.setPaused(shouldStayPaused);
  };
  const onContextReloadClick = (): void => window.location.reload();
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);
  contextReloadBtn?.addEventListener('click', onContextReloadClick);

  // Portrait orientation nudge for phones (dismissible so portrait stays playable)
  const rotateOverlay = document.getElementById('rotate-overlay');
  const rotateDismissBtn = document.getElementById('rotate-dismiss-btn');
  let rotateDismissed = false;
  let rotateOverlayVisible = false;
  let rotateSettleTimers: number[] = [];
  const syncRotatePrompt = (): void => {
    if (!rotateOverlay) return;
    const vp = getViewportSize();
    const mqPortrait = window.matchMedia?.('(orientation: portrait)').matches ?? vp.height > vp.width;
    const isPortraitPhone =
      touchControls.getSettings().enabled &&
      mqPortrait &&
      Math.min(vp.width, vp.height) <= 720;
    const shouldShow = !rotateDismissed && isPortraitPhone;
    rotateOverlay.hidden = !shouldShow;
    if (shouldShow !== rotateOverlayVisible) {
      rotateOverlayVisible = shouldShow;
      const shouldPause = shouldShow || pauseMenu.isOpen() || photoMode.isActive();
      engine.setPaused(shouldPause);
      audioBus.setPaused(shouldPause);
      input.setPaused(shouldPause);
      if (shouldPause) {
        input.clear();
        touchControls.clearPointers();
      }
    }
  };
  const onOrientationLayoutSync = (): void => {
    const run = (): void => {
      const vp = getViewportSize();
      renderer.handleResize();
      postProcessing.setSize(vp.width, vp.height);
      syncRotatePrompt();
    };
    run();
    for (const id of rotateSettleTimers) window.clearTimeout(id);
    rotateSettleTimers = [
      window.setTimeout(run, 80),
      window.setTimeout(run, 220),
      window.setTimeout(run, 420),
    ];
  };
  const onRotateDismiss = (): void => {
    rotateDismissed = true;
    if (rotateOverlay) rotateOverlay.hidden = true;
    rotateOverlayVisible = false;
    const shouldPause = pauseMenu.isOpen() || photoMode.isActive();
    engine.setPaused(shouldPause);
    audioBus.setPaused(shouldPause);
    input.setPaused(shouldPause);
    onOrientationLayoutSync();
  };
  rotateDismissBtn?.addEventListener('click', onRotateDismiss);
  window.addEventListener('resize', syncRotatePrompt);
  window.addEventListener('orientationchange', onOrientationLayoutSync);
  screen.orientation?.addEventListener?.('change', onOrientationLayoutSync);
  syncRotatePrompt();

  setLoading('Ready', 100);
  hideLoading();
  engineRef = engine;
  engine.start();

  // Read-only diagnostic hook + sector warp helper
  (window as unknown as Record<string, unknown>).__arcticRally = {
    phase: 4,
    step: 8,
    mode,
    chunks: stageWorld?.chunkCount ?? 1,
    frustumAudit,
    bvhStats: spatialBVH?.stats ?? null,
    carBatchSummary: {
      originalMeshes: carBatchReport.originalMeshes,
      batchedMeshes: carBatchReport.batchedMeshes,
      drawsSaved: carBatchReport.drawsSaved,
    },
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
    getHiZStats: () => occlusionCuller?.getStats() ?? null,
    getImpostorStats: () => octaImpostors?.getAtlasStats() ?? null,
    getBillboardStackStats: () => billboardStack?.getStats() ?? null,
    getJobSystemStats: () => jobSystem.getStats(),
    getDebrisCount: () => debrisPool.getActiveCount(),
    getLODStats: () => lodManager?.getStats() ?? null,
    getParticleCounts: () => particles.getActiveCounts(),
    getCarTelemetry: () => car.getTelemetry(),
    getTelemetry: () => telemetry.computeSnapshot(),
    isPhotoModeActive: () => photoMode.isActive(),
    runBenchmark: (label = 'Phase 4.0 Optimized', benchMode: 'quick' | 'full' = 'quick') =>
      benchmark.start(label, benchMode),
    getLastBenchmark: () => benchmark.lastReport,
    getQualityPreset: () => activePresetId,
    setQualityPreset: (id: QualityPresetId) => applyQualityPreset(id, true),
    getTouchSettings: () => touchControls.getSettings(),
    warpToS,
    respawn: () => car.reset(),
  };

  window.addEventListener('beforeunload', () => {
    window.removeEventListener('resize', onResizeSync);
    window.visualViewport?.removeEventListener('resize', onResizeSync);
    window.removeEventListener('resize', syncRotatePrompt);
    window.removeEventListener('orientationchange', onOrientationLayoutSync);
    screen.orientation?.removeEventListener?.('change', onOrientationLayoutSync);
    for (const id of rotateSettleTimers) window.clearTimeout(id);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    contextReloadBtn?.removeEventListener('click', onContextReloadClick);
    rotateDismissBtn?.removeEventListener('click', onRotateDismiss);
    window.removeEventListener('pointerdown', unlockAudio);
    window.removeEventListener('touchstart', unlockAudio);
    window.removeEventListener('keydown', unlockAudio);
    window.removeEventListener('keydown', onMinimapKey);
    window.removeEventListener('keydown', onEscapeKey);
    releaseWakeLock();
    touchControls.dispose();
    photoMode.dispose();
    engine.dispose();
    jobSystem.dispose();
    pauseMenu.dispose();
    debugPanel.dispose();
    minimap?.dispose();
    gameHud.dispose();
    hud.dispose();
    input.dispose();
    engineAudio.dispose();
    audioBus.dispose();
    volumetricHeadlights.dispose();
    plasmaExhaust.dispose();
    particles.dispose();
    blizzard.dispose();
    debrisPool.dispose();
    decalPool.dispose();
    octaImpostors?.dispose();
    billboardStack?.dispose();
    bvhDebug?.dispose();
    carBatchReport.dispose();
    lodManager?.dispose();
    batchReport.dispose();
    skylineReport.dispose();
    lightmapReport.dispose();
    car.dispose();
    csm.dispose();
    aoSystem.dispose();
    tireTracks.dispose();
    roughnessMaps.dispose();
    layeredSurfaces.dispose();
    eveningHdri.dispose();
    populated?.dispose();
    worldKits?.dispose();
    roadRibbon?.dispose();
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
