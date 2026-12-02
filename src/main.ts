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

const FIXED_DT = 1 / 120; // 120 Hz physics for crisp off-road suspension stability
const MAX_SUBSTEPS = 6;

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

function dominantSurfaceLabel(
  mud: number,
  grass: number,
  trail: number,
  rock: number,
  waterDepth: number
): string {
  if (waterDepth > 0.03) return `Puddle (${Math.round(waterDepth * 100)}cm)`;
  if (mud >= grass && mud >= trail && mud >= rock && mud > 0.25) return 'Wet Mud';
  if (rock >= grass && rock >= trail) return 'Rocky';
  if (trail >= grass) return 'Dirt Trail';
  return 'Meadow Grass';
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

  // Directional Sun aligned with HDRI bright solar azimuth (+X: 0.275, +Z: 0.953)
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

  // 3. Build Rolling Hills Terrain + Water Table Puddles
  setProgress(42, 'Generating Rolling Hills terrain & water puddles...');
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

  // 4. Load Instanced Trees (+ Bake LOD Impostors), Boulders, 3D Grass & Pajero in parallel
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

  // 5. Web Audio Engine + Camera, Controls & Live Tuning GUI
  const soundUnlockBadge = document.getElementById('sound-unlock-badge')!;
  const audioStateLabel = document.getElementById('audio-state-label')!;

  const updateAudioLabel = () => {
    if (!vehicleAudio.unlocked) {
      audioStateLabel.textContent = 'Standby';
    } else {
      audioStateLabel.textContent = vehicleAudio.mix.muted ? 'Muted' : 'On';
    }
  };

  const vehicleAudio = new VehicleAudio(() => {
    soundUnlockBadge.classList.add('hidden');
    updateAudioLabel();
  });

  const unlockAudio = () => {
    vehicleAudio.unlock();
    updateAudioLabel();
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

  let tuningGui!: TuningGui;

  const actionCallbacks = {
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
      tuningGui?.toggle();
    },
    onToggleMute: () => {
      vehicleAudio.unlock();
      vehicleAudio.toggleMute();
      updateAudioLabel();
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
    }
  );

  window.addEventListener('resize', () => {
    vehicleCamera.camera.aspect = window.innerWidth / window.innerHeight;
    vehicleCamera.camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // HUD DOM elements
  const hudFps = document.getElementById('hud-fps')!;
  const hudSpeed = document.getElementById('hud-speed')!;
  const hudRpm = document.getElementById('hud-rpm')!;
  const hudRpmBar = document.getElementById('hud-rpm-bar')!;
  const hudRange = document.getElementById('hud-range')!;
  const hudGear = document.getElementById('hud-gear')!;
  const hudPitch = document.getElementById('hud-pitch')!;
  const hudRoll = document.getElementById('hud-roll')!;
  const hudSurface = document.getElementById('hud-surface')!;
  const hudZone = document.getElementById('hud-zone')!;
  const suspBars = [
    document.getElementById('susp-fl')!,
    document.getElementById('susp-fr')!,
    document.getElementById('susp-rl')!,
    document.getElementById('susp-rr')!,
  ];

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
    camera: vehicleCamera,
    teleportTo,
  };

  setProgress(100, 'Ready!');
  overlayEl.classList.add('hidden');

  // 6. Main Fixed-Timestep Simulation + Render Loop
  let lastTime = performance.now();
  let accumulator = 0;
  let fpsFrames = 0;
  let fpsTimer = 0;
  const chassisVelVec = new THREE.Vector3();

  const animate = (now: number) => {
    requestAnimationFrame(animate);

    const rawDt = (now - lastTime) / 1000;
    const frameDt = Math.min(0.05, Math.max(0.0005, rawDt));
    lastTime = now;
    accumulator += frameDt;

    fpsFrames++;
    fpsTimer += rawDt;
    if (fpsTimer >= 0.4) {
      const fps = Math.round(fpsFrames / fpsTimer);
      hudFps.textContent = `${fps} FPS`;
      hudFps.style.color = fps >= 54 ? '#86efac' : fps >= 38 ? '#fbbf24' : '#f87171';
      fpsFrames = 0;
      fpsTimer = 0;
    }

    const inputState = inputManager.sample(actionCallbacks);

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
    waterPlane.update(frameDt);
    grassField.update(frameDt, carVisualPos, terrain);
    foliageSystem.update(frameDt, vehicleCamera.camera);

    // Keep texel-snapped directional shadow frustum centered on the Pajero
    const texelWorld = (shadowExtent * 2) / 2048;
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
    tireParticles.update(
      frameDt,
      telemetry,
      pajeroModel.rootGroup.quaternion,
      chassisVelVec,
      terrain.waterLevel
    );
    vehicleAudio.update(frameDt, vehicle, inputState, telemetry);

    // Update Telemetry HUD
    hudSpeed.textContent = `${Math.round(vehicle.getSpeedKmh())}`;
    hudRpm.textContent = `${Math.round(vehicleAudio.rpm)} RPM`;
    hudRpmBar.style.width = `${Math.round(6 + vehicleAudio.rpmNormalized * 94)}%`;
    hudRange.textContent = vehicle.lowGear ? '4L' : '4H';
    hudRange.className = `range-pill ${vehicle.lowGear ? 'mode-4l' : 'mode-4h'}`;
    hudGear.textContent = vehicleAudio.gearDisplay;

    const { pitch, roll } = vehicle.getPitchRollDeg();
    hudPitch.innerHTML = `${Math.round(pitch)}&deg;`;
    hudRoll.innerHTML = `${Math.round(roll)}&deg;`;
    hudZone.textContent = describeRollingHillsZone(carVisualPos.x, carVisualPos.z, carVisualPos.y);

    let avgMud = 0,
      avgGrass = 0,
      avgTrail = 0,
      avgRock = 0,
      maxWater = 0,
      gCount = 0;
    for (let i = 0; i < 4; i++) {
      const w = telemetry[i];
      const bar = suspBars[i];
      if (!w.grounded) {
        bar.style.height = '6%';
        bar.style.backgroundColor = '#64748b';
      } else {
        gCount++;
        avgMud += w.surfaceWeights.mud;
        avgGrass += w.surfaceWeights.grass;
        avgTrail += w.surfaceWeights.trail;
        avgRock += w.surfaceWeights.rock;
        if (w.waterDepth > maxWater) maxWater = w.waterDepth;

        const pct = Math.round(8 + w.compressionRatio * 92);
        bar.style.height = `${pct}%`;
        bar.style.backgroundColor =
          w.compressionRatio > 0.82
            ? '#f87171'
            : w.compressionRatio > 0.58
              ? '#fbbf24'
              : '#4ade80';
      }
    }

    if (gCount > 0) {
      hudSurface.textContent = dominantSurfaceLabel(
        avgMud / gCount,
        avgGrass / gCount,
        avgTrail / gCount,
        avgRock / gCount,
        maxWater
      );
    } else {
      hudSurface.textContent = 'Airborne';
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
