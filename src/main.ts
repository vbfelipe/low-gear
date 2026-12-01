import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import RAPIER from '@dimforge/rapier3d-compat';
import {
  describePlaygroundZone,
  generateProceduralHeightmap,
  loadHeightmapFromImageUrl,
} from './terrain/heightmap';
import { Terrain } from './terrain/Terrain';
import { loadPajeroModel } from './vehicle/pajeroModel';
import { PajeroVehicle } from './vehicle/PajeroVehicle';
import { InputManager } from './controls/InputManager';
import { VehicleCamera } from './camera/VehicleCamera';
import { TuningGui } from './ui/TuningGui';

const FIXED_DT = 1 / 120; // 120 Hz physics for crisp off-road suspension stability
const MAX_SUBSTEPS = 6;

function createSkyDome(): THREE.Mesh {
  const skyGeo = new THREE.SphereGeometry(520, 32, 20);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uTopColor: { value: new THREE.Color(0x52759c) },
      uHorizonColor: { value: new THREE.Color(0xc8ced6) },
      uGroundColor: { value: new THREE.Color(0x4b4a48) },
    },
    vertexShader: `
      varying vec3 vWorldPosition;
      void main() {
        vec4 worldPosition = modelMatrix * vec4(position, 1.0);
        vWorldPosition = worldPosition.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 uTopColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uGroundColor;
      varying vec3 vWorldPosition;
      void main() {
        float h = normalize(vWorldPosition).y;
        vec3 col = h >= 0.0
          ? mix(uHorizonColor, uTopColor, pow(clamp(h, 0.0, 1.0), 0.55))
          : mix(uHorizonColor, uGroundColor, pow(clamp(-h * 3.0, 0.0, 1.0), 0.7));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const dome = new THREE.Mesh(skyGeo, skyMat);
  dome.name = 'GrayboxSkyDome';
  return dome;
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

  // 1. Renderer & Scene Setup
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  appEl.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xbcc3cc, 0.0026);

  // Subtle studio/sky PMREM reflection so the Pajero's paint & glass read naturally
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.55;
  pmrem.dispose();

  const skyDome = createSkyDome();
  scene.add(skyDome);

  // Hemisphere + Car-following Directional Sun for sharp tire/arch contact shadows
  const hemiLight = new THREE.HemisphereLight(0xdce8f7, 0x5c5750, 0.85);
  scene.add(hemiLight);

  const sunOffset = new THREE.Vector3(48, 76, 36);
  const sunLight = new THREE.DirectionalLight(0xfff4e4, 2.2);
  sunLight.position.copy(sunOffset);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  const shadowExtent = 42;
  sunLight.shadow.camera.left = -shadowExtent;
  sunLight.shadow.camera.right = shadowExtent;
  sunLight.shadow.camera.top = shadowExtent;
  sunLight.shadow.camera.bottom = -shadowExtent;
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = 210;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.025;
  scene.add(sunLight);
  scene.add(sunLight.target);

  // 2. Initialize Rapier WASM Physics
  setProgress(25, 'Initializing Rapier3D physics world...');
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = FIXED_DT;

  // 3. Load Heightmap (/heightmaps/offroad_graybox.png) with procedural fallback
  setProgress(45, 'Loading off-road heightmap & building collider...');
  let heightmapData;
  try {
    heightmapData = await loadHeightmapFromImageUrl('/heightmaps/offroad_graybox.png');
  } catch (err) {
    console.warn('Falling back to procedural heightmap:', err);
    heightmapData = generateProceduralHeightmap({ preset: 'playground', seed: 42 });
  }
  const terrain = new Terrain(world, heightmapData);
  scene.add(terrain.group);

  // 4. Load & Split Mitsubishi Pajero 4WD GLB
  setProgress(65, 'Loading /models/mitsubishi_pajero.glb...');
  const pajeroModel = await loadPajeroModel('/models/mitsubishi_pajero.glb', (ratio) => {
    setProgress(65 + Math.round(ratio * 30), 'Loading Mitsubishi Pajero 4WD...');
  });
  scene.add(pajeroModel.rootGroup);

  const spawnGroundY = terrain.getHeightAt(0, 0);
  const vehicle = new PajeroVehicle(
    world,
    pajeroModel,
    new THREE.Vector3(0, spawnGroundY + 0.92, 0)
  );

  // 5. Camera, Controls & Live Tuning GUI
  const vehicleCamera = new VehicleCamera(
    window.innerWidth / window.innerHeight,
    renderer.domElement
  );
  vehicleCamera.snapBehind(vehicle);

  const fileInput = document.getElementById('heightmap-file-input') as HTMLInputElement;
  const camModeLabel = document.getElementById('cam-mode-label')!;

  const teleportTo = (x: number, z: number, yawRad = 0) => {
    const gy = terrain.getHeightAt(x, z);
    vehicle.respawnAt(x, gy, z, yawRad);
    vehicleCamera.snapBehind(vehicle);
  };

  let tuningGui!: TuningGui;

  const actionCallbacks = {
    onToggleLowGear: () => {
      vehicle.lowGear = !vehicle.lowGear;
    },
    onCycleCamera: () => {
      vehicleCamera.cycleMode();
      camModeLabel.textContent = vehicleCamera.getModeLabel();
    },
    onRecoverFlip: () => {
      const p = vehicle.chassisBody.translation();
      vehicle.recoverFlip(terrain.getHeightAt(p.x, p.z));
    },
    onRespawn: () => {
      teleportTo(0, 0, 0);
    },
    onToggleGui: () => {
      tuningGui?.toggle();
    },
    onOpenHeightmapPicker: () => {
      fileInput.click();
    },
  };

  const inputManager = new InputManager(actionCallbacks);

  tuningGui = new TuningGui(vehicle, terrain, {
    onTeleport: teleportTo,
    onTerrainRebuilt: () => {
      const p = vehicle.chassisBody.translation();
      teleportTo(p.x, p.z, 0);
    },
    onOpenFilePicker: () => fileInput.click(),
  });

  // Handle custom user-uploaded heightmap PNG/JPG
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    try {
      const hm = await loadHeightmapFromImageUrl(blobUrl, { label: file.name });
      terrain.rebuild(hm);
      teleportTo(0, 0, 0);
    } finally {
      URL.revokeObjectURL(blobUrl);
      fileInput.value = '';
    }
  });

  window.addEventListener('resize', () => {
    vehicleCamera.camera.aspect = window.innerWidth / window.innerHeight;
    vehicleCamera.camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // HUD DOM elements
  const hudSpeed = document.getElementById('hud-speed')!;
  const hudRange = document.getElementById('hud-range')!;
  const hudGear = document.getElementById('hud-gear')!;
  const hudPitch = document.getElementById('hud-pitch')!;
  const hudRoll = document.getElementById('hud-roll')!;
  const hudZone = document.getElementById('hud-zone')!;
  const suspBars = [
    document.getElementById('susp-fl')!,
    document.getElementById('susp-fr')!,
    document.getElementById('susp-rl')!,
    document.getElementById('susp-rr')!,
  ];

  // Expose clean runtime handle for inspection & automated tests
  (window as unknown as Record<string, unknown>).__lowGear = {
    scene,
    world,
    terrain,
    vehicle,
    camera: vehicleCamera,
    teleportTo,
  };

  setProgress(100, 'Ready!');
  overlayEl.classList.add('hidden');

  // 6. Main Fixed-Timestep Simulation + Render Loop
  let lastTime = performance.now();
  let accumulator = 0;

  const animate = (now: number) => {
    requestAnimationFrame(animate);

    const frameDt = Math.min(0.05, Math.max(0.0005, (now - lastTime) / 1000));
    lastTime = now;
    accumulator += frameDt;

    const inputState = inputManager.sample(actionCallbacks);

    let substeps = 0;
    while (accumulator >= FIXED_DT && substeps < MAX_SUBSTEPS) {
      vehicle.stepPhysics(FIXED_DT, inputState);
      world.step();
      vehicle.capturePostStepPose();
      accumulator -= FIXED_DT;
      substeps++;
    }
    if (substeps === MAX_SUBSTEPS) {
      accumulator = 0;
    }

    // Auto-recover if car somehow leaves map bounds
    const bodyPos = vehicle.chassisBody.translation();
    if (bodyPos.y < terrain.data.minHeight - 25) {
      teleportTo(0, 0, 0);
    }

    const alpha = accumulator / FIXED_DT;
    vehicle.syncVisuals(alpha);
    vehicleCamera.update(frameDt, vehicle, terrain);

    // Keep skyDome & texel-snapped directional shadow frustum centered on car
    const carVisualPos = pajeroModel.rootGroup.position;
    skyDome.position.set(carVisualPos.x, 0, carVisualPos.z);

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

    // Update Telemetry HUD
    hudSpeed.textContent = `${Math.round(vehicle.getSpeedKmh())}`;
    hudRange.textContent = vehicle.lowGear ? '4L' : '4H';
    hudRange.className = `range-pill ${vehicle.lowGear ? 'mode-4l' : 'mode-4h'}`;
    hudGear.textContent = vehicle.gearLabel;

    const { pitch, roll } = vehicle.getPitchRollDeg();
    hudPitch.innerHTML = `${Math.round(pitch)}&deg;`;
    hudRoll.innerHTML = `${Math.round(roll)}&deg;`;
    hudZone.textContent = describePlaygroundZone(carVisualPos.x, carVisualPos.z);

    for (let i = 0; i < 4; i++) {
      const w = telemetry[i];
      const bar = suspBars[i];
      if (!w.grounded) {
        bar.style.height = '6%';
        bar.style.backgroundColor = '#64748b';
      } else {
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
