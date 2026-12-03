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
import { loadVehicleModel } from './vehicle/vehicleModel';
import { OffroadVehicle, SurfaceContactQuery } from './vehicle/OffroadVehicle';
import { InputManager } from './controls/InputManager';
import { VehicleCamera } from './camera/VehicleCamera';
import { TireDustSystem } from './effects/TireDustSystem';
import { VehicleAudio } from './audio/VehicleAudio';
import { TuningGui } from './ui/TuningGui';
import { Minimap } from './ui/Minimap';
import { TouchControls } from './ui/TouchControls';
import {
  assetUrl,
  loadPerfOverlayEnabled,
  loadTouchSteeringMode,
  QualityManager,
  QualityPreset,
  savePerfOverlayEnabled,
  saveTouchSteeringMode,
  TouchSteeringMode,
} from './config/QualityManager';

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
  if (waterDepth > 0.03) return { label: `Shallow Creek (${Math.round(waterDepth * 100)}cm)`, color: '#38bdf8' };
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

  // 0. Centralized Mobile Detection & Quality Preset Manager
  const qualityManager = new QualityManager();
  const initialPreset = qualityManager.getPreset();
  document.body.classList.toggle('is-mobile-device', qualityManager.isMobile);

  const FIXED_DT = qualityManager.fixedDt;
  const MAX_SUBSTEPS = qualityManager.maxSubsteps;

  // 1. Renderer & Scene Setup (Skip expensive MSAA on Mobile Low tier)
  const renderer = new THREE.WebGLRenderer({
    antialias: initialPreset.tier !== 'low',
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, initialPreset.maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = initialPreset.shadowMapType;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.96;
  appEl.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const horizonFogColor = new THREE.Color().setRGB(0.564, 0.602, 0.662, THREE.LinearSRGBColorSpace);
  scene.fog = new THREE.FogExp2(horizonFogColor, 0.00095);

  const hemiLight = new THREE.HemisphereLight(0xdce9f8, 0x575245, 0.35);
  scene.add(hemiLight);

  const sunOffset = new THREE.Vector3(26.0, 52.0, 90.0);
  const sunLight = new THREE.DirectionalLight(0xfff4df, 2.25);
  sunLight.position.copy(sunOffset);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(initialPreset.shadowMapSize, initialPreset.shadowMapSize);
  let activeShadowExtent = initialPreset.shadowExtent;
  let activeShadowMapSize = initialPreset.shadowMapSize;
  sunLight.shadow.camera.left = -activeShadowExtent;
  sunLight.shadow.camera.right = activeShadowExtent;
  sunLight.shadow.camera.top = activeShadowExtent;
  sunLight.shadow.camera.bottom = -activeShadowExtent;
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = 230;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.025;
  scene.add(sunLight);
  scene.add(sunLight.target);

  // 2. Initialize Rapier WASM + Load HDRI & PBR Textures in parallel (relative Capacitor-safe URLs)
  setProgress(18, 'Loading orchard HDRI sky, PBR textures & Rapier3D...');
  const maxAniso = Math.min(initialPreset.anisotropyCap, renderer.capabilities.getMaxAnisotropy());

  const [, , terrainTextures] = await Promise.all([
    RAPIER.init(),
    loadHdriEnvironment(renderer, scene, assetUrl('assets/hdri/citrus_orchard_puresky_2k.hdr')).catch(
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
  const minimapToggle = document.getElementById('minimap-toggle')!;
  const fullmapOverlay = document.getElementById('fullmap-overlay')!;
  const fullmapCard = document.getElementById('fullmap-card')!;
  const fullmapCanvas = document.getElementById('fullmap-canvas') as HTMLCanvasElement;
  const btnFullmapClose = document.getElementById('btn-fullmap-close')!;

  const minimap = new Minimap(minimapCanvas, terrain);
  minimap.attachFullMapCanvas(fullmapCanvas);

  // 4. Load Instanced Trees, Boulders, 3D Grass & Trailfox 4x4 in parallel
  setProgress(58, 'Loading trees, boulders, 3D grass & Trailfox 4x4...');
  const [foliageSystem, vehicleModel] = await Promise.all([
    FoliageSystem.create(renderer, world, terrain),
    loadVehicleModel(assetUrl('assets/models/offroad_4x4.glb'), (ratio) => {
      setProgress(62 + Math.round(ratio * 32), 'Loading Trailfox 4x4...');
    }),
  ]);
  scene.add(foliageSystem.group);

  const grassField = new GrassField();
  scene.add(grassField.mesh);

  scene.add(vehicleModel.rootGroup);

  const spawnGroundY = terrain.getHeightAt(0, 0);
  const spawnPos = new THREE.Vector3(0, spawnGroundY + 0.92, 0);
  const vehicle = new OffroadVehicle(world, vehicleModel, spawnPos);
  grassField.forceRefresh(spawnPos, terrain);

  const tireParticles = new TireDustSystem();
  scene.add(tireParticles.mesh);

  // 5. DOM References (HUD, Perf Pill, Pause Menu, Audio, WebGL Loss)
  const soundUnlockBadge = document.getElementById('sound-unlock-badge')!;
  const soundUnlockText = document.getElementById('sound-unlock-text')!;
  if (qualityManager.isMobile) {
    soundUnlockText.textContent = 'Tap anywhere for engine & sound';
  }

  const perfOverlay = document.getElementById('perf-overlay')!;
  const perfFpsEl = document.getElementById('perf-fps')!;
  const perfMsEl = document.getElementById('perf-ms')!;
  const perfCallsEl = document.getElementById('perf-calls')!;
  const perfTrisEl = document.getElementById('perf-tris')!;
  const perfTierEl = document.getElementById('perf-tier')!;

  const pauseOverlay = document.getElementById('pause-overlay')!;
  const btnResume = document.getElementById('btn-pause-resume')!;
  const btnQuality = document.getElementById('btn-pause-quality')!;
  const pauseQualityPill = document.getElementById('pause-quality-pill')!;
  const btnSound = document.getElementById('btn-pause-sound')!;
  const pauseSoundPill = document.getElementById('pause-sound-pill')!;
  const btnTouch = document.getElementById('btn-pause-touch')!;
  const pauseTouchPill = document.getElementById('pause-touch-pill')!;
  const btnSteerMode = document.getElementById('btn-pause-steer-mode')!;
  const pauseSteerPill = document.getElementById('pause-steer-pill')!;
  const btnPerf = document.getElementById('btn-pause-perf')!;
  const pausePerfPill = document.getElementById('pause-perf-pill')!;
  const btnControls = document.getElementById('btn-pause-controls')!;
  const btnSettings = document.getElementById('btn-pause-settings')!;
  const pauseControlsPanel = document.getElementById('pause-controls-panel')!;
  const pausePhysicsHzEl = document.getElementById('pause-physics-hz')!;
  const webglLostOverlay = document.getElementById('webgl-lost-overlay')!;

  pausePhysicsHzEl.textContent = `${qualityManager.physicsHz} Hz`;

  let isPaused = false;
  let isFullMapOpen = false;
  let isBackgrounded = document.hidden;
  let isContextLost = false;
  let isPortraitBlocked = qualityManager.isMobile && window.innerHeight > window.innerWidth;
  let perfOverlayEnabled = loadPerfOverlayEnabled();
  let tuningGui!: TuningGui;
  let touchControls!: TouchControls;

  const isSimulationHalted = () => isPaused || isBackgrounded || isContextLost || isPortraitBlocked;

  const syncSoundButtonUI = () => {
    const isOn = !vehicleAudio.mix.muted;
    pauseSoundPill.textContent = isOn ? 'ON' : 'OFF';
    pauseSoundPill.className = `sound-pill ${isOn ? 'on' : 'off'}`;
  };

  const syncTouchIndicators = () => {
    if (touchControls) {
      touchControls.syncIndicators(
        vehicle.lowGear,
        vehicle.fourWheelDrive,
        vehicleCamera.getModeLabel()
      );
    }
  };

  const syncTouchUI = () => {
    const enabled = touchControls.isEnabled();
    const mode = touchControls.getSteerMode();
    pauseTouchPill.textContent = enabled ? 'ON' : 'OFF';
    pauseTouchPill.className = `sound-pill ${enabled ? 'on' : 'off'}`;
    btnSteerMode.classList.toggle('hidden', !enabled);
    pauseSteerPill.textContent =
      mode === 'analog' ? 'Analog' : mode === 'slider' ? 'Slider' : 'Buttons';
    soundUnlockText.textContent = enabled
      ? 'Tap anywhere for engine & sound'
      : 'Click or press any key for engine & sound';
    tuningGui?.syncExternalState({ touchControls: enabled, touchSteerMode: mode });
  };

  const syncPerfOverlayUI = () => {
    perfOverlay.classList.toggle('hidden', !perfOverlayEnabled);
    pausePerfPill.textContent = perfOverlayEnabled ? 'ON' : 'OFF';
    pausePerfPill.className = `sound-pill ${perfOverlayEnabled ? 'on' : 'off'}`;
    tuningGui?.syncExternalState({ perfOverlay: perfOverlayEnabled });
  };

  const vehicleAudio = new VehicleAudio(() => {
    soundUnlockBadge.classList.add('hidden');
    syncSoundButtonUI();
  });

  const unlockAudio = () => {
    if (isSimulationHalted()) return;
    vehicleAudio.unlock();
    syncSoundButtonUI();
  };
  // Reliable Android Chrome & Capacitor WebView first-touch audio unlock
  window.addEventListener('touchstart', unlockAudio, { passive: true });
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

  const syncAudioPauseState = () => {
    vehicleAudio.setPaused(isSimulationHalted());
  };

  const setFullMapOpen = (open: boolean) => {
    if (isFullMapOpen === open) return;
    isFullMapOpen = open;
    fullmapOverlay.classList.toggle('hidden', !open);
    fullmapOverlay.setAttribute('aria-hidden', String(!open));
    if (open) {
      minimap.renderFullMap(vehicleModel.rootGroup.position, vehicleModel.rootGroup.quaternion);
    }
  };

  minimapToggle.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
  });
  minimapToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isPaused) return;
    setFullMapOpen(!isFullMapOpen);
  });

  fullmapOverlay.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
  });
  fullmapOverlay.addEventListener('click', (e) => {
    // Clicking/tapping outside the square map closes the viewer
    if (e.target === fullmapOverlay) {
      setFullMapOpen(false);
    }
  });
  fullmapCard.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  btnFullmapClose.addEventListener('click', (e) => {
    e.stopPropagation();
    setFullMapOpen(false);
  });

  const setPaused = (paused: boolean) => {
    if (isPaused === paused) return;
    isPaused = paused;
    if (paused && isFullMapOpen) {
      setFullMapOpen(false);
    }

    document.body.classList.toggle('paused', paused);
    pauseOverlay.classList.toggle('open', paused);
    pauseOverlay.setAttribute('aria-hidden', String(!paused));

    if (paused) {
      inputManager.clearKeys();
      syncAudioPauseState();
      pauseControlsPanel.classList.add('hidden');
      btnControls.classList.remove('active');
      btnSettings.classList.toggle('active', tuningGui.isVisible());
    } else {
      tuningGui.setVisible(false);
      pauseControlsPanel.classList.add('hidden');
      btnSettings.classList.remove('active');
      btnControls.classList.remove('active');
      lastTime = performance.now();
      accumulator = 0;
      syncAudioPauseState();
    }
  };

  const actionCallbacks = {
    isPaused: () => isSimulationHalted(),
    onTogglePause: () => {
      if (isFullMapOpen && !isPaused) {
        setFullMapOpen(false);
        return;
      }
      setPaused(!isPaused);
    },
    onToggleLowGear: () => {
      vehicle.lowGear = !vehicle.lowGear;
      // Engaging 4L crawler automatically engages 4WD (authentic transfer case behavior)
      if (vehicle.lowGear) vehicle.fourWheelDrive = true;
      vehicleAudio.playTransferClunk(vehicle.lowGear);
      syncTouchIndicators();
    },
    onToggle4WD: () => {
      vehicle.fourWheelDrive = !vehicle.fourWheelDrive;
      // Disengaging 4WD shifts out of 4L into 2H Rear-Wheel Drive
      if (!vehicle.fourWheelDrive && vehicle.lowGear) {
        vehicle.lowGear = false;
      }
      vehicleAudio.playTransferClunk(vehicle.fourWheelDrive);
      syncTouchIndicators();
    },
    onCycleCamera: () => {
      vehicleCamera.cycleMode();
      camModeLabel.textContent = vehicleCamera.getModeLabel();
      syncTouchIndicators();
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
      if (!isSimulationHalted()) vehicleAudio.unlock();
      vehicleAudio.toggleMute();
      syncSoundButtonUI();
    },
    onUserInteraction: unlockAudio,
  };

  const inputManager = new InputManager(actionCallbacks);

  // Multi-Touch Controls (Auto-enabled on coarse-pointer/touch devices; toggleable on desktop)
  touchControls = new TouchControls(
    {
      onTogglePause: actionCallbacks.onTogglePause,
      onToggleLowGear: actionCallbacks.onToggleLowGear,
      onToggle4WD: actionCallbacks.onToggle4WD,
      onCycleCamera: actionCallbacks.onCycleCamera,
      onRecoverFlip: actionCallbacks.onRecoverFlip,
      onRespawn: actionCallbacks.onRespawn,
      onUserInteraction: unlockAudio,
    },
    qualityManager.isMobile,
    loadTouchSteeringMode()
  );

  inputManager.setTouchSource(
    () => touchControls.getInputSnapshot(),
    () => touchControls.clearAll()
  );

  // Apply Quality Preset live across Renderer, Shadows, Terrain, Foliage, Grass & Dust
  const applyQualityPreset = (preset: QualityPreset) => {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, preset.maxPixelRatio));

    const shadowChanged =
      renderer.shadowMap.type !== preset.shadowMapType ||
      activeShadowMapSize !== preset.shadowMapSize ||
      activeShadowExtent !== preset.shadowExtent;

    activeShadowMapSize = preset.shadowMapSize;
    activeShadowExtent = preset.shadowExtent;

    if (shadowChanged) {
      renderer.shadowMap.type = preset.shadowMapType;
      sunLight.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
      sunLight.shadow.camera.left = -activeShadowExtent;
      sunLight.shadow.camera.right = activeShadowExtent;
      sunLight.shadow.camera.top = activeShadowExtent;
      sunLight.shadow.camera.bottom = -activeShadowExtent;
      sunLight.shadow.camera.updateProjectionMatrix();
      if (sunLight.shadow.map) {
        sunLight.shadow.map.dispose();
        sunLight.shadow.map = null;
      }
      renderer.shadowMap.needsUpdate = true;
    }

    terrain.setSimpleMode(preset.terrainSimpleMode);
    foliageSystem.applyQuality({
      treeDensity: preset.treeDensity,
      treeLodDistance: preset.treeLodDistance,
      treeMaxDist: preset.treeMaxDist,
      treeCastShadow: preset.treeCastShadow,
    });
    grassField.applyQuality(preset.grassDensity, preset.grassRadius);
    tireParticles.setMaxActiveParticles(preset.maxParticles);

    pauseQualityPill.textContent = qualityManager.getDisplayBadge();
    perfTierEl.textContent = preset.tier === 'low' ? 'LOW' : preset.tier === 'medium' ? 'MED' : 'HIGH';
    tuningGui?.syncExternalState({ quality: qualityManager.getPreference() });
  };

  tuningGui = new TuningGui(
    vehicle,
    terrain,
    waterPlane,
    foliageSystem,
    grassField,
    tireParticles,
    vehicleAudio,
    renderer,
    qualityManager,
    {
      onTeleport: teleportTo,
      onMuteChanged: syncSoundButtonUI,
      onTouchControlsToggle: (enabled: boolean) => {
        touchControls.setEnabled(enabled);
        syncTouchUI();
        updateViewportLayout();
      },
      onTouchSteerModeChange: (mode: TouchSteeringMode) => {
        touchControls.setSteerMode(mode);
        saveTouchSteeringMode(mode);
        syncTouchUI();
      },
      onPerfOverlayToggle: (enabled: boolean) => {
        perfOverlayEnabled = enabled;
        savePerfOverlayEnabled(enabled);
        syncPerfOverlayUI();
      },
      getTouchControlsEnabled: () => touchControls.isEnabled(),
      getTouchSteerMode: () => touchControls.getSteerMode(),
      getPerfOverlayEnabled: () => perfOverlayEnabled,
    }
  );

  qualityManager.onChange((preset) => applyQualityPreset(preset));
  applyQualityPreset(initialPreset);

  // Pause Menu Button Actions
  btnResume.addEventListener('click', () => {
    setPaused(false);
    vehicleAudio.unlock();
    syncSoundButtonUI();
  });

  btnQuality.addEventListener('click', () => {
    qualityManager.cyclePreference();
  });

  btnSound.addEventListener('click', () => {
    vehicleAudio.toggleMute();
    syncSoundButtonUI();
  });

  btnTouch.addEventListener('click', () => {
    touchControls.setEnabled(!touchControls.isEnabled());
    syncTouchUI();
    updateViewportLayout();
  });

  btnSteerMode.addEventListener('click', () => {
    const order: TouchSteeringMode[] = ['buttons', 'slider', 'analog'];
    const idx = order.indexOf(touchControls.getSteerMode());
    const next = order[(idx + 1) % order.length];
    touchControls.setSteerMode(next);
    saveTouchSteeringMode(next);
    syncTouchUI();
  });

  btnPerf.addEventListener('click', () => {
    perfOverlayEnabled = !perfOverlayEnabled;
    savePerfOverlayEnabled(perfOverlayEnabled);
    syncPerfOverlayUI();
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

  // Continuous Responsive Viewport, DPR Cap & Mobile/Desktop Corner HUD Scaling
  const updateViewportLayout = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const preset = qualityManager.getPreset();

    renderer.setPixelRatio(Math.min(window.devicePixelRatio, preset.maxPixelRatio));
    renderer.setSize(w, h);
    vehicleCamera.setAspect(w / Math.max(1, h));

    // Desktop corner HUD scale (bottom-left unified minimap & bottom-right Forza dial)
    const hudScale = THREE.MathUtils.clamp(Math.min(w / 840, h / 600), 0.46, 1.0);
    document.documentElement.style.setProperty('--hud-scale', hudScale.toFixed(3));

    // Mobile landscape HUD scale (upper-left minimap & upper-right dial clear of bottom thumbs)
    const mobileHudScale = THREE.MathUtils.clamp(Math.min(w / 1080, h / 650), 0.46, 0.72);
    document.documentElement.style.setProperty('--mobile-hud-scale', mobileHudScale.toFixed(3));

    // Pause simulation cleanly while a mobile device is held in portrait orientation
    const wasBlocked = isPortraitBlocked;
    isPortraitBlocked = qualityManager.isMobile && h > w;
    if (wasBlocked !== isPortraitBlocked) {
      if (isPortraitBlocked) {
        inputManager.clearKeys();
      } else {
        lastTime = performance.now();
        accumulator = 0;
      }
      syncAudioPauseState();
    }
  };

  updateViewportLayout();
  window.addEventListener('resize', updateViewportLayout);
  window.addEventListener('orientationchange', () => {
    setTimeout(updateViewportLayout, 80);
  });

  // Mobile App Lifecycle: Suspend audio & halt render/physics immediately when backgrounded/locked
  const handleBackground = () => {
    isBackgrounded = true;
    inputManager.clearKeys();
    syncAudioPauseState();
  };

  const handleForeground = () => {
    if (document.hidden) return;
    isBackgrounded = false;
    lastTime = performance.now();
    accumulator = 0;
    syncAudioPauseState();
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      handleBackground();
    } else {
      handleForeground();
    }
  });
  window.addEventListener('pagehide', handleBackground);
  window.addEventListener('pageshow', handleForeground);
  window.addEventListener('blur', () => {
    inputManager.clearKeys();
    if (qualityManager.isMobile) {
      handleBackground();
    }
  });
  window.addEventListener('focus', () => {
    if (qualityManager.isMobile) {
      handleForeground();
    }
  });

  // WebGL Context Loss & Restoration Recovery (prevents black screen after Android app-switching)
  renderer.domElement.addEventListener(
    'webglcontextlost',
    (e) => {
      e.preventDefault();
      isContextLost = true;
      inputManager.clearKeys();
      syncAudioPauseState();
      webglLostOverlay.classList.remove('hidden');
    },
    false
  );

  renderer.domElement.addEventListener(
    'webglcontextrestored',
    () => {
      isContextLost = false;
      webglLostOverlay.classList.add('hidden');
      renderer.shadowMap.needsUpdate = true;
      lastTime = performance.now();
      accumulator = 0;
      updateViewportLayout();
      syncAudioPauseState();
    },
    false
  );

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
    touchControls,
    qualityManager,
    camera: vehicleCamera,
    teleportTo,
    setPaused,
  };

  setProgress(100, 'Ready!');
  overlayEl.classList.add('hidden');
  syncSoundButtonUI();
  syncTouchUI();
  syncPerfOverlayUI();
  syncTouchIndicators();

  // 6. Main Fixed-Timestep Simulation + Render Loop
  let fpsFrames = 0;
  let fpsTimer = 0;
  let smoothedFrameMs = 16.6;
  const chassisVelVec = new THREE.Vector3();

  const animate = (now: number) => {
    requestAnimationFrame(animate);

    // Halt completely when app is backgrounded, screen-locked, portrait-blocked, or WebGL context lost
    if (isBackgrounded || isContextLost || isPortraitBlocked) {
      lastTime = now;
      return;
    }

    const rawDt = Math.max(0.0005, (now - lastTime) / 1000);
    // Strict dt clamp (<= 50ms) prevents spiral-of-death or suspension explosions on mobile hitches
    const frameDt = Math.min(0.05, rawDt);
    lastTime = now;
    smoothedFrameMs = THREE.MathUtils.lerp(smoothedFrameMs, rawDt * 1000, 0.12);

    // Poll gamepad Start button even while paused
    const inputState = inputManager.sample(actionCallbacks, frameDt);

    if (isPaused) {
      // Render static frame so live Dev Tuning tweaks preview behind blur
      renderer.render(scene, vehicleCamera.camera);
      return;
    }

    accumulator += frameDt;

    fpsFrames++;
    fpsTimer += rawDt;
    if (fpsTimer >= 0.4) {
      const fps = Math.round(fpsFrames / fpsTimer);
      hudFps.textContent = `${fps} FPS`;
      if (perfOverlayEnabled) {
        perfFpsEl.textContent = `${fps} FPS`;
        perfMsEl.textContent = `${smoothedFrameMs.toFixed(1)}ms`;
        perfCallsEl.textContent = `${renderer.info.render.calls} DC`;
        const trisK = renderer.info.render.triangles / 1000;
        perfTrisEl.textContent = `${trisK >= 100 ? Math.round(trisK) : trisK.toFixed(1)}k \u25B3`;
      }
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

    const carVisualPos = vehicleModel.rootGroup.position;
    const carVisualQuat = vehicleModel.rootGroup.quaternion;

    waterPlane.update(frameDt);
    grassField.update(frameDt, carVisualPos, terrain);
    foliageSystem.update(frameDt, vehicleCamera.camera);

    const texelWorld = (activeShadowExtent * 2) / activeShadowMapSize;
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

    // Update Forza-inspired Dial (Speed, RPM Arc + Needle, Gear, 4H/4L)
    hudSpeed.textContent = `${Math.round(vehicle.getSpeedKmh())}`;
    hudRpm.textContent = `${Math.round(vehicleAudio.rpm)} RPM`;

    const rpmFrac = THREE.MathUtils.clamp(vehicleAudio.rpm / 6000, 0, 1);
    hudRpmArc.setAttribute(
      'stroke-dasharray',
      `${(rpmFrac * RPM_ARC_MAX_LEN).toFixed(1)} ${RPM_CIRCUMFERENCE}`
    );
    const needleDeg = -120 + rpmFrac * 240;
    hudRpmNeedle.setAttribute('transform', `rotate(${needleDeg.toFixed(1)} 110 110)`);

    const rangeLabel = vehicle.getDriveRangeLabel();
    hudRange.textContent = rangeLabel;
    hudRange.className = `dial-range mode-${rangeLabel.toLowerCase()}`;
    hudGear.textContent = vehicleAudio.gearDisplay;

    // Update Unified Minimap + Live Full Map Viewer (when open) + Zone + Surface
    minimap.update(carVisualPos, carVisualQuat);
    if (isFullMapOpen) {
      minimap.renderFullMap(carVisualPos, carVisualQuat);
    }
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
