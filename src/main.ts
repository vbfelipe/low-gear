import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import RAPIER from '@dimforge/rapier3d-compat';
import {
  DEFAULT_WATER_LEVEL,
  describeRollingHillsZone,
  generateRollingHillsHeightmap,
} from './terrain/heightmap';
import { loadTerrainTextures, Terrain } from './terrain/Terrain';
import { WaterPlane } from './terrain/WaterPlane';
import { FoliageSystem } from './foliage/FoliageSystem';
import { GrassField } from './foliage/GrassField';
import { loadPajeroModel } from './vehicle/pajeroModel';
import { PajeroVehicle, SurfaceContactQuery } from './vehicle/PajeroVehicle';
import { InputManager } from './controls/InputManager';
import { VehicleCamera } from './camera/VehicleCamera';
import { TireDustSystem } from './effects/TireDustSystem';
import { VehicleAudio } from './audio/VehicleAudio';
import { TuningGui } from './ui/TuningGui';
import { Minimap } from './ui/Minimap';

const FIXED_DT = 1 / 120;
const MAX_SUBSTEPS = 6;
/** SVG tachometer 240° sweep arc length (r=88 -> circumference=552.92 -> 240/360 = 368.61) */
const RPM_ARC_MAX_LEN = 368.61;
const RPM_CIRCUMFERENCE = 552.92;

async function loadHdriEnvironment(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  url: string
): Promise<void> {
  const rgbeLoader = new RGBELoader();
  const hdrTex = await new Promise<THREE.DataTexture>((resolve, reject) => {
    rgbeLoader.load(
      url,
      (tex) => resolve(tex),
      undefined,
      (err) => reject(err)
    );
  });

  hdrTex.mapping = THREE.EquirectangularReflectionMapping;
  scene.background = hdrTex;

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envRT = pmrem.fromEquirectangular(hdrTex);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.76;
  pmrem.dispose();
}

function dominantSurfaceInfo(
  mud: number,
  grass: number,
  trail: number,
  rock: number,
  waterDepth: number
): { label: string; color: string } {
  if (waterDepth > 0.03) return { label: `Puddle (${Math.round(waterDepth * 100)}cm)`, color: '#38bdf8' };
  if (mud >= grass && mud >= trail && mud >= rock && mud > 0.25) return { label: 'Wet Mud', color: '#a16236' };
  if (rock >= grass && rock >= trail) return { label: 'Rocky', color: '#94a3b8' };
  if (trail >= grass) return { label: 'Dirt Trail', color: '#d6b88d' };
  return { label: 'Meadow Grass', color: '#4ade80' };
}

async function bootstrap(): Promise<void> {
  const appEl = document.getElementById('app')!;
  const statusEl = document.getElementById('loading-status')!;
  const fillEl = document.getElementById('loading-fill')!;
  const overlayEl = document.getElementById('loading-overlay')!;

  const setProgress = (pct: number, text: string) => {
    fillEl.style.width = `${pct}%`;
    statusEl.textContent = text;
  };

  // 1. Renderer & Scene Setup (ACES Filmic + Horizon Fog matching citrus_orchard_puresky_2k)
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.35));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.96;
  appEl.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const horizonFogColor = new THREE.Color().setRGB(0.564, 0.602, 0.662, THREE.LinearSRGBColorSpace);
  scene.fog = new THREE.FogExp2(horizonFogColor, 0.00145);

  const hemiLight = new THREE.HemisphereLight(0xdce9f8, 0x575245, 0.35);
  scene.add(hemiLight);

  const sunOffset = new THREE.Vector3(26.0, 52.0, 90.0);
  const sunLight = new THREE.DirectionalLight(0xfff4df, 2.25);
  sunLight.position.copy(sunOffset);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  const shadowExtent = 34;
  sunLight.shadow.camera.left = -shadowExtent;
  sunLight.shadow.camera.right = shadowExtent;
  sunLight.shadow.camera.top = shadowExtent;
  sunLight.shadow.camera.bottom = -shadowExtent;
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = 230;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.025;
  scene.add(sunLight);
  scene.add(sunLight.target);

  // 2. Initialize Rapier WASM + Load HDRI & PBR Textures in parallel
  setProgress(18, 'Loading orchard HDRI sky, PBR textures & Rapier3D...');
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const [, , terrainTextures] = await Promise.all([
    RAPIER.init(),
    loadHdriEnvironment(renderer, scene, '/assets/hdri/citrus_orchard_puresky_2k.hdr').catch(
      (err) => {
        console.warn('HDRI load fallback:', err);
        scene.background = horizonFogColor;
      }
    ),
    loadTerrainTextures(maxAniso),
  ]);

  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;

  // 3. Build Rolling Hills Terrain + Localized Water Puddles + Minimap
  setProgress(42, 'Generating Rolling Hills terrain & minimap...');
  const heightmapData = generateRollingHillsHeightmap({
    waterLevel: DEFAULT_WATER_LEVEL,
  });

  const terrain = new Terrain(world, heightmapData, terrainTextures);
  scene.add(terrain.group);

  const waterPlane = new WaterPlane(
    heightmapData.worldWidth,
    heightmapData.worldDepth,
    terrain.waterLevel
  );
  scene.add(waterPlane.mesh);

  const minimapCanvas = document.getElementById('minimap-canvas') as HTMLCanvasElement;
  const minimap = new Minimap(minimapCanvas, terrain);

  // 4. Load Instanced Trees, Boulders, 3D Grass & Pajero in parallel
  setProgress(58, 'Loading trees, boulders, 3D grass & Pajero 4WD...');
  const [foliageSystem, pajeroModel] = await Promise.all([
    FoliageSystem.create(renderer, world, terrain),
    loadPajeroModel('/models/mitsubishi_pajero.glb', (ratio) => {
      setProgress(62 + Math.round(ratio * 32), 'Loading Mitsubishi Pajero 4WD...');
    }),
  ]);
  scene.add(foliageSystem.group);

  const grassField = new GrassField();
  scene.add(grassField.mesh);

  scene.add(pajeroModel.rootGroup);

  const spawnGroundY = terrain.getHeightAt(0, 0);
  const spawnPos = new THREE.Vector3(0, spawnGroundY + 0.92, 0);
  const vehicle = new PajeroVehicle(world, pajeroModel, spawnPos);
  grassField.forceRefresh(spawnPos, terrain);

  const tireParticles = new TireDustSystem();
  scene.add(tireParticles.mesh);

  // 5. Web Audio Engine, Pause Menu State, Camera, Controls & Hidden-by-default Tuner
  const soundUnlockBadge = document.getElementById('sound-unlock-badge')!;
  const pauseOverlay = document.getElementById('pause-overlay')!;
  const btnResume = document.getElementById('btn-pause-resume')!;
  const btnSettings = document.getElementById('btn-pause-settings')!;
  const btnControls = document.getElementById('btn-pause-controls')!;
  const btnSound = document.getElementById('btn-pause-sound')!;
  const pauseSoundPill = document.getElementById('pause-sound-pill')!;
  const pauseControlsPanel = document.getElementById('pause-controls-panel')!;

  let isPaused = false;
  let tuningGui!: TuningGui;

  const syncSoundButtonUI = () => {
    const isOn = !vehicleAudio.mix.muted;
    pauseSoundPill.textContent = isOn ? 'ON' : 'OFF';
    pauseSoundPill.className = `sound-pill ${isOn ? 'on' : 'off'}`;
  };

  const vehicleAudio = new VehicleAudio(() => {
    soundUnlockBadge.classList.add('hidden');
    syncSoundButtonUI();
  });

  const unlockAudio = () => {
    if (isPaused) return;
    vehicleAudio.unlock();
    syncSoundButtonUI();
  };
  window.addEventListener('pointerdown', unlockAudio);
  soundUnlockBadge.addEventListener('click', unlockAudio);

  const vehicleCamera = new VehicleCamera(
    window.innerWidth / window.innerHeight,
    renderer.domElement
  );
  vehicleCamera.snapBehind(vehicle);

  const camModeLabel = document.getElementById('cam-mode-label')!;

  const teleportTo = (x: number, z: number, yawRad = 0) => {
    const gy = terrain.getHeightAt(x, z);
    vehicle.respawnAt(x, gy, z, yawRad);
    vehicleAudio.resetImpactTracking();
    vehicleCamera.snapBehind(vehicle);
    grassField.forceRefresh(new THREE.Vector3(x, gy, z), terrain);
  };

  let lastTime = performance.now();
  let accumulator = 0;

  const setPaused = (paused: boolean) => {
    if (isPaused === paused) return;
    isPaused = paused;

    document.body.classList.toggle('paused', paused);
    pauseOverlay.classList.toggle('open', paused);
    pauseOverlay.setAttribute('aria-hidden', String(!paused));

    if (paused) {
      inputManager.clearKeys();
      vehicleAudio.setPaused(true);
      pauseControlsPanel.classList.add('hidden');
      btnControls.classList.remove('active');
      btnSettings.classList.toggle('active', tuningGui.isVisible());
    } else {
      tuningGui.setVisible(false);
      pauseControlsPanel.classList.add('hidden');
      btnSettings.classList.remove('active');
      btnControls.classList.remove('active');
      // Reset clock & accumulator so resuming after a long pause causes zero physics jump
      lastTime = performance.now();
      accumulator = 0;
      vehicleAudio.setPaused(false);
    }
  };

  const actionCallbacks = {
    isPaused: () => isPaused,
    onTogglePause: () => setPaused(!isPaused),
    onToggleLowGear: () => {
      vehicle.lowGear = !vehicle.lowGear;
      vehicleAudio.playTransferClunk(vehicle.lowGear);
    },
    onCycleCamera: () => {
      vehicleCamera.cycleMode();
      camModeLabel.textContent = vehicleCamera.getModeLabel();
    },
    onRecoverFlip: () => {
      const p = vehicle.chassisBody.translation();
      vehicle.recoverFlip(terrain.getHeightAt(p.x, p.z));
      vehicleAudio.resetImpactTracking();
    },
    onRespawn: () => {
      teleportTo(0, 0, 0);
    },
    onToggleGui: () => {
      const open = tuningGui.toggle();
      btnSettings.classList.toggle('active', open);
    },
    onToggleMute: () => {
      if (!isPaused) vehicleAudio.unlock();
      vehicleAudio.toggleMute();
      syncSoundButtonUI();
    },
    onUserInteraction: unlockAudio,
  };

  const inputManager = new InputManager(actionCallbacks);

  tuningGui = new TuningGui(
    vehicle,
    terrain,
    waterPlane,
    foliageSystem,
    grassField,
    tireParticles,
    vehicleAudio,
    renderer,
    {
      onTeleport: teleportTo,
      onMuteChanged: syncSoundButtonUI,
    }
  );

  // Pause Menu Button Actions
  btnResume.addEventListener('click', () => {
    setPaused(false);
    vehicleAudio.unlock();
    syncSoundButtonUI();
  });

  btnSettings.addEventListener('click', () => {
    const show = !tuningGui.isVisible();
    tuningGui.setVisible(show);
    btnSettings.classList.toggle('active', show);
    if (show) {
      pauseControlsPanel.classList.add('hidden');
      btnControls.classList.remove('active');
    }
  });

  btnControls.addEventListener('click', () => {
    const opening = pauseControlsPanel.classList.contains('hidden');
    pauseControlsPanel.classList.toggle('hidden', !opening);
    btnControls.classList.toggle('active', opening);
    if (opening) {
      tuningGui.setVisible(false);
      btnSettings.classList.remove('active');
      if (window.innerWidth <= 860) {
        requestAnimationFrame(() => {
          pauseControlsPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      }
    }
  });

  btnSound.addEventListener('click', () => {
    vehicleAudio.toggleMute();
    syncSoundButtonUI();
  });

  // Continuous Responsive Viewport & Corner HUD Scaling
  const updateViewportLayout = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(w, h);
    vehicleCamera.setAspect(w / Math.max(1, h));

    // Smooth unified corner HUD scale by both width and height —
    // keeps the minimap + header and dial locked in exact proportion at every window size.
    const hudScale = THREE.MathUtils.clamp(Math.min(w / 840, h / 600), 0.46, 1.0);
    document.documentElement.style.setProperty('--hud-scale', hudScale.toFixed(3));
  };

  updateViewportLayout();
  window.addEventListener('resize', updateViewportLayout);

  // HUD DOM elements
  const hudFps = document.getElementById('hud-fps')!;
  const hudSpeed = document.getElementById('hud-speed')!;
  const hudRpm = document.getElementById('hud-rpm')!;
  const hudRpmArc = document.getElementById('hud-rpm-arc')!;
  const hudRpmNeedle = document.getElementById('hud-rpm-needle')!;
  const hudRange = document.getElementById('hud-range')!;
  const hudGear = document.getElementById('hud-gear')!;
  const hudSurface = document.getElementById('hud-surface')!;
  const hudSurfaceDot = document.getElementById('hud-surface-dot')!;
  const hudZone = document.getElementById('hud-zone')!;

  const surfaceQuery: SurfaceContactQuery = {
    getSurfaceWeights: (x: number, z: number) => terrain.getSurfaceWeights(x, z),
    get waterLevel() {
      return terrain.waterLevel;
    },
  };

  (window as unknown as Record<string, unknown>).__lowGear = {
    scene,
    world,
    terrain,
    waterPlane,
    foliageSystem,
    grassField,
    vehicle,
    vehicleAudio,
    tireParticles,
    minimap,
    camera: vehicleCamera,
    teleportTo,
    setPaused,
  };

  setProgress(100, 'Ready!');
  overlayEl.classList.add('hidden');
  syncSoundButtonUI();

  // 6. Main Fixed-Timestep Simulation + Render Loop (100% Frozen when Paused!)
  let fpsFrames = 0;
  let fpsTimer = 0;
  const chassisVelVec = new THREE.Vector3();

  const animate = (now: number) => {
    requestAnimationFrame(animate);

    const rawDt = (now - lastTime) / 1000;
    const frameDt = Math.min(0.05, Math.max(0.0005, rawDt));
    lastTime = now;

    // Poll gamepad Start button even while paused
    const inputState = inputManager.sample(actionCallbacks);

    if (isPaused) {
      // Everything frozen: render static frame so live Settings Tuner tweaks remain visible behind blur!
      renderer.render(scene, vehicleCamera.camera);
      return;
    }

    accumulator += frameDt;

    fpsFrames++;
    fpsTimer += rawDt;
    if (fpsTimer >= 0.4) {
      const fps = Math.round(fpsFrames / fpsTimer);
      hudFps.textContent = `${fps} FPS`;
      fpsFrames = 0;
      fpsTimer = 0;
    }

    let substeps = 0;
    while (accumulator >= FIXED_DT && substeps < MAX_SUBSTEPS) {
      vehicle.stepPhysics(FIXED_DT, inputState, surfaceQuery);
      world.step();
      vehicle.capturePostStepPose();
      accumulator -= FIXED_DT;
      substeps++;
    }
    if (substeps === MAX_SUBSTEPS) {
      accumulator = 0;
    }

    const bodyPos = vehicle.chassisBody.translation();
    if (bodyPos.y < terrain.data.minHeight - 25) {
      teleportTo(0, 0, 0);
    }

    const alpha = accumulator / FIXED_DT;
    vehicle.syncVisuals(alpha);
    vehicleCamera.update(frameDt, vehicle, terrain);

    const carVisualPos = pajeroModel.rootGroup.position;
    const carVisualQuat = pajeroModel.rootGroup.quaternion;

    waterPlane.update(frameDt);
    grassField.update(frameDt, carVisualPos, terrain);
    foliageSystem.update(frameDt, vehicleCamera.camera);

    const texelWorld = (shadowExtent * 2) / 1024;
    const snappedX = Math.round(carVisualPos.x / texelWorld) * texelWorld;
    const snappedZ = Math.round(carVisualPos.z / texelWorld) * texelWorld;
    sunLight.target.position.set(snappedX, carVisualPos.y, snappedZ);
    sunLight.position.set(
      snappedX + sunOffset.x,
      carVisualPos.y + sunOffset.y,
      snappedZ + sunOffset.z
    );

    const telemetry = vehicle.getWheelTelemetry();
    const lv = vehicle.chassisBody.linvel();
    chassisVelVec.set(lv.x, lv.y, lv.z);
    tireParticles.update(frameDt, telemetry, carVisualQuat, chassisVelVec, terrain.waterLevel);
    vehicleAudio.update(frameDt, vehicle, inputState, telemetry);

    // Update Forza-inspired Bottom-Right Dial (Speed, RPM Arc + Needle, Gear, 4H/4L)
    hudSpeed.textContent = `${Math.round(vehicle.getSpeedKmh())}`;
    hudRpm.textContent = `${Math.round(vehicleAudio.rpm)} RPM`;

    const rpmFrac = THREE.MathUtils.clamp(vehicleAudio.rpm / 6000, 0, 1);
    hudRpmArc.setAttribute(
      'stroke-dasharray',
      `${(rpmFrac * RPM_ARC_MAX_LEN).toFixed(1)} ${RPM_CIRCUMFERENCE}`
    );
    const needleDeg = -120 + rpmFrac * 240;
    hudRpmNeedle.setAttribute('transform', `rotate(${needleDeg.toFixed(1)} 110 110)`);

    hudRange.textContent = vehicle.lowGear ? '4L' : '4H';
    hudRange.className = `dial-range ${vehicle.lowGear ? 'mode-4l' : 'mode-4h'}`;
    hudGear.textContent = vehicleAudio.gearDisplay;

    // Update Bottom-Left Minimap + Zone + Surface
    minimap.update(carVisualPos, carVisualQuat);
    hudZone.textContent = describeRollingHillsZone(carVisualPos.x, carVisualPos.z, carVisualPos.y);

    let avgMud = 0,
      avgGrass = 0,
      avgTrail = 0,
      avgRock = 0,
      maxWater = 0,
      gCount = 0;

    for (let i = 0; i < 4; i++) {
      const w = telemetry[i];
      if (w.grounded) {
        gCount++;
        avgMud += w.surfaceWeights.mud;
        avgGrass += w.surfaceWeights.grass;
        avgTrail += w.surfaceWeights.trail;
        avgRock += w.surfaceWeights.rock;
        if (w.waterDepth > maxWater) maxWater = w.waterDepth;
      }
    }

    if (gCount > 0) {
      const info = dominantSurfaceInfo(
        avgMud / gCount,
        avgGrass / gCount,
        avgTrail / gCount,
        avgRock / gCount,
        maxWater
      );
      hudSurface.textContent = info.label;
      hudSurfaceDot.style.backgroundColor = info.color;
    } else {
      hudSurface.textContent = 'Airborne';
      hudSurfaceDot.style.backgroundColor = '#e2e8f0';
    }

    renderer.render(scene, vehicleCamera.camera);
  };

  requestAnimationFrame(animate);
}

bootstrap().catch((err) => {
  console.error('LOW-GEAR bootstrap error:', err);
  const statusEl = document.getElementById('loading-status');
  if (statusEl) {
    statusEl.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
    statusEl.style.color = '#f87171';
  }
});
